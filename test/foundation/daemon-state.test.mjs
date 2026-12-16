/**
 * The host-state primitives both the event hub and the loop keep their state with.
 *
 * These are small but load-bearing: an atomic publish is what makes a half-written
 * `sessions.state.json` impossible, `O_EXCL` is the one-writer rule, and the stale
 * check is how a crashed owner stops wedging the next start.
 */

import assert from "node:assert/strict";
import {
  chmodSync,
  existsSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { after, describe, it } from "node:test";

import {
  LOCK_STALE_MS,
  acquireLock,
  ensurePrivateDir,
  lockIsStale,
  pidAlive,
  pidMatches,
  processStartToken,
  readJsonFile,
  readStartToken,
  releaseLock,
  removeFile,
  stopProcessCommand,
  writeJsonFile,
} from "../../src/foundation/daemon-state.mjs";
import { boardAlreadyRunningFix } from "../../src/foundation/errors.mjs";
import {
  requestGracefulShutdown,
  requestGracefulShutdownSync,
  shutdownControlPath,
  watchShutdownControl,
  writeShutdownRequest,
} from "../../src/foundation/shutdown-control.mjs";

import {
  assertPosixMode,
  chmodPosix,
  IS_POSIX,
} from "../helpers/cross-platform.mjs";

const dirs = [];
function tempDir() {
  const dir = mkdtempSync(join(tmpdir(), "meerkat-taskpanel-daemon-"));
  dirs.push(dir);
  return dir;
}
after(() => {
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
});

describe("daemon-state — files", () => {
  it("creates an owner-only directory and skips chmodSync on win32", () => {
    const dir = join(tempDir(), "nested", "private");
    ensurePrivateDir(dir);
    assertPosixMode(dir, 0o700);

    chmodPosix(dir, 0o755);
    ensurePrivateDir(dir, { platform: "win32" });
    if (IS_POSIX) {
      assertPosixMode(dir, 0o755, "win32 skips chmodSync on existing dir");
    }

    ensurePrivateDir(dir, { platform: "linux" });
    assertPosixMode(dir, 0o700, "POSIX tightens dir to 0o700");
  });

  it("writes JSON atomically and reads it back", () => {
    const file = join(tempDir(), "state.json");
    writeJsonFile(file, { pid: 7, list: [1, 2] });
    assert.deepEqual(readJsonFile(file), { pid: 7, list: [1, 2] });
    assertPosixMode(file, 0o600);
    assert.deepEqual(
      readJsonFile(join(tempDir(), "missing.json")),
      null,
      "a missing file is null, never a throw",
    );
    writeFileSync(file, "{ not json");
    assert.equal(readJsonFile(file), null, "a corrupt file is null too");
  });

  it("removes a file idempotently", () => {
    const file = join(tempDir(), "gone");
    writeFileSync(file, "x");
    removeFile(file);
    removeFile(file);
    assert.equal(existsSync(file), false);
  });
});

describe("daemon-state — pids and locks", () => {
  it("knows this process is alive and a dead pid is not", () => {
    assert.equal(pidAlive(process.pid), true);
    assert.equal(pidAlive(2147483646), false);
    assert.equal(pidAlive(0), false);
    assert.equal(pidAlive("12"), false);
  });

  it("grants the lock once and reports a second owner", () => {
    const file = join(tempDir(), "writer.lock");
    assert.deepEqual(acquireLock(file), { ok: true });
    assert.deepEqual(acquireLock(file), { ok: false });
    const held = JSON.parse(readFileSync(file, "utf8"));
    assert.equal(held.pid, process.pid);
    assert.equal(typeof held.startedAt, "number");

    releaseLock(file);
    assert.equal(existsSync(file), false);
    assert.deepEqual(acquireLock(file), { ok: true }, "released locks can be re-acquired");
  });

  it("calls a dead owner, an old lock and a missing lock stale", () => {
    const file = join(tempDir(), "stale.lock");
    writeJsonFile(file, { pid: 2147483646, startedAt: Date.now() });
    assert.equal(lockIsStale(file), true, "the owner is gone");

    writeJsonFile(file, { pid: process.pid, startedAt: Date.now() - LOCK_STALE_MS - 1 });
    assert.equal(lockIsStale(file), true, "the start outlived the bound");

    writeJsonFile(file, { pid: process.pid, startedAt: Date.now() });
    assert.equal(lockIsStale(file), false);

    // A live pid is not proof on its own: the OS can reuse a pid for a
    // different process. When the stored start token differs, the owner is dead.
    if (processStartToken(process.pid) !== null) {
      writeJsonFile(file, { pid: process.pid, pidStart: "another-process", startedAt: Date.now() });
      assert.equal(lockIsStale(file), true, "the pid was reused by another process");
    }

    assert.equal(lockIsStale(join(tempDir(), "absent.lock")), true);
  });

  it("writes the owner's start token into a new lock", () => {
    const file = join(tempDir(), "writer.lock");
    assert.equal(acquireLock(file).ok, true);
    const held = JSON.parse(readFileSync(file, "utf8"));
    assert.equal(Object.hasOwn(held, "pidStart"), true, "the record carries the token field");
    releaseLock(file);
  });
});

describe("daemon-state — durable publish", () => {
  it("fsyncs the temp file before the rename publishes it", () => {
    const file = join(tempDir(), "state.json");
    const calls = [];
    writeJsonFile(file, { round: 1 }, {
      fsyncSync: () => calls.push("fsync"),
      renameSync: (from, to) => {
        calls.push("rename");
        renameSync(from, to);
      },
    });
    assert.deepEqual(calls, ["fsync", "rename"], "data reaches the disk before it is visible");
    assert.deepEqual(readJsonFile(file), { round: 1 });
  });

  it("keeps the previous value readable when the publish fails", () => {
    const file = join(tempDir(), "state.json");
    writeJsonFile(file, { round: 1 });
    assert.throws(
      () =>
        writeJsonFile(file, { round: 2 }, {
          renameSync: () => {
            throw Object.assign(new Error("injected publish failure"), { code: "EIO" });
          },
        }),
      /injected publish failure/,
    );
    assert.deepEqual(readJsonFile(file), { round: 1 }, "the published value was never replaced");
  });

  it("retries transient EBUSY rename failures on win32 and succeeds", () => {
    const file = join(tempDir(), "retry.json");
    let attempts = 0;
    const sleeps = [];
    writeJsonFile(file, { ok: true }, {
      platform: "win32",
      sleepSync: (ms) => sleeps.push(ms),
      renameSync: (from, to) => {
        attempts += 1;
        if (attempts < 3) {
          const err = new Error("locked");
          err.code = "EBUSY";
          throw err;
        }
        renameSync(from, to);
      },
    });
    assert.equal(attempts, 3);
    assert.equal(sleeps.length, 2);
    assert.deepEqual(readJsonFile(file), { ok: true });
  });
});

describe("daemon-state — process start tokens", () => {
  it("reads a stable token for a live pid and nothing for a dead one", () => {
    const token = processStartToken(process.pid);
    if (token === null) {
      // A platform without /proc or ps degrades to pid-only liveness; there is
      // no token behaviour to assert.
      return;
    }
    assert.equal(typeof token, "string");
    assert.notEqual(token, "");
    assert.equal(processStartToken(process.pid), token, "a live process keeps its token");
    assert.equal(processStartToken(2147483646), null, "a dead pid has no token");
    assert.equal(processStartToken(0), null);
  });

  it("treats a live pid with a mismatched token as dead", () => {
    const token = processStartToken(process.pid);
    if (token === null) return;
    assert.equal(pidMatches(process.pid, token), true);
    assert.equal(pidMatches(process.pid, `${token}-other`), false, "the pid was reused");
    assert.equal(pidMatches(process.pid, null), true, "no stored token degrades to pid-only");
    assert.equal(pidMatches(process.pid, ""), true);
    assert.equal(pidMatches(2147483646, token), false, "a dead pid stays dead");
  });

  it("reads Windows process StartTime FileTimeUtc via PowerShell and rejects malformed/missing output", () => {
    const calls = [];
    const token = readStartToken(4242, {
      platform: "win32",
      execFileSync: (command, args, opts) => {
        calls.push({ command, args, opts });
        return "133800123456789012\r\n";
      },
    });
    assert.equal(token, "133800123456789012");
    assert.equal(calls.length, 1);
    assert.equal(calls[0].command, "powershell.exe");
    assert.ok(calls[0].args.includes("-NoProfile"));
    assert.ok(calls[0].args.includes("-NonInteractive"));
    assert.match(calls[0].args.at(-1), /Get-Process -Id 4242.*StartTime\.ToFileTimeUtc\(\)/);
    assert.equal(calls[0].opts.windowsHide, true);

    assert.equal(
      readStartToken(4242, {
        platform: "win32",
        execFileSync: () => "not-a-timestamp\r\n",
      }),
      null,
      "malformed output degrades to null",
    );
    assert.equal(
      readStartToken(4242, {
        platform: "win32",
        execFileSync: () => {
          throw new Error("Cannot find a process with the process identifier 4242");
        },
      }),
      null,
      "exited process or missing PowerShell degrades to null",
    );

    // PID reuse detection works identically on Windows once readStartToken returns a fingerprint.
    const startToken = (pid) =>
      readStartToken(pid, {
        platform: "win32",
        execFileSync: () => "133800123456789012\r\n",
      });
    assert.equal(pidMatches(4242, "133800123456789012", { isAlive: () => true, startToken }), true);
    assert.equal(pidMatches(4242, "133800000000000001", { isAlive: () => true, startToken }), false);
  });

  it("formats platform-specific kill / taskkill hints", () => {
    assert.equal(stopProcessCommand(4242, { platform: "darwin" }), "kill 4242");
    assert.equal(stopProcessCommand(4242, { platform: "linux", force: true }), "kill -9 4242");
    assert.equal(stopProcessCommand(4242, { platform: "win32" }), "taskkill /PID 4242 /F");
    assert.equal(stopProcessCommand(4242, { platform: "win32", force: true }), "taskkill /PID 4242 /F");
    assert.match(boardAlreadyRunningFix("darwin"), /SIGTERM/);
    assert.match(boardAlreadyRunningFix("win32"), /taskkill \/PID <pid> \/F/);
  });
});

describe("shutdown-control — cross-platform graceful shutdown channel", () => {
  it("triggers watcher once on matching pid + pidStart and ignores foreign/stale requests", async () => {
    const dir = tempDir();
    const controlFile = shutdownControlPath(dir, "taskd");
    // Pre-existing stale file for another PID is cleaned up on watch startup.
    writeShutdownRequest(controlFile, { pid: 999_999, pidStart: "old", reason: "stale" });

    const seen = [];
    const watcher = watchShutdownControl({
      dir,
      name: "taskd",
      pid: 4242,
      pidStart: "tok-4242",
      pollMs: 15,
      onShutdown: (reason) => seen.push(reason),
    });
    try {
      assert.equal(existsSync(controlFile), false, "stale request for another PID is removed on arm");

      // Mismatched pidStart is ignored.
      writeShutdownRequest(controlFile, { pid: 4242, pidStart: "wrong-tok", reason: "reused" });
      await new Promise((r) => setTimeout(r, 45));
      assert.deepEqual(seen, []);

      // Matching pid + pidStart triggers graceful shutdown and removes the control file.
      writeShutdownRequest(controlFile, { pid: 4242, pidStart: "tok-4242", reason: "win32_stop" });
      await new Promise((r) => setTimeout(r, 60));
      assert.deepEqual(seen, ["win32_stop"]);
      assert.equal(existsSync(controlFile), false, "consumed control file is cleaned up");
    } finally {
      watcher.stop();
    }
  });

  it("uses control file on win32 and escalates to force-kill only after timeout", async () => {
    const dir = tempDir();
    let alive = true;
    const signals = [];
    const watcher = watchShutdownControl({
      dir,
      name: "session",
      pid: 4242,
      pidStart: null,
      pollMs: 15,
      onShutdown: () => {
        alive = false;
      },
    });
    try {
      const graceful = await requestGracefulShutdown({
        dir,
        name: "session",
        pid: 4242,
        platform: "win32",
        timeoutMs: 500,
        pollMs: 15,
        isAlive: () => alive,
        kill: (pid, sig) => signals.push([pid, sig]),
      });
      assert.equal(graceful.ok, true);
      assert.equal(graceful.method, "control-file");
      assert.deepEqual(signals, [], "graceful win32 stop never sends force-kill");
    } finally {
      watcher.stop();
    }

    // Hung process on win32 ignores control file -> escalates to force-kill after timeout.
    let hungAlive = true;
    const hungSignals = [];
    const forced = await requestGracefulShutdown({
      dir,
      name: "session",
      pid: 4343,
      platform: "win32",
      timeoutMs: 40,
      killTimeoutMs: 200,
      pollMs: 10,
      isAlive: () => hungAlive,
      kill: (pid, sig) => {
        hungSignals.push([pid, sig]);
        hungAlive = false;
      },
    });
    assert.equal(forced.ok, true);
    assert.equal(forced.method, "force-kill");
    assert.deepEqual(hungSignals, [[4343, "SIGTERM"]]);
    assert.equal(existsSync(shutdownControlPath(dir, "session")), false, "control file cleaned up after escalation");
  });

  it("uses SIGTERM then SIGKILL on POSIX", async () => {
    let alive = true;
    const signals = [];
    const res = await requestGracefulShutdown({
      pid: 5151,
      platform: "linux",
      timeoutMs: 40,
      killTimeoutMs: 200,
      pollMs: 10,
      isAlive: () => alive,
      kill: (pid, sig) => {
        signals.push([pid, sig]);
        if (sig === "SIGKILL") alive = false;
      },
    });
    assert.equal(res.ok, true);
    assert.equal(res.method, "force-kill");
    assert.deepEqual(signals, [
      [5151, "SIGTERM"],
      [5151, "SIGKILL"],
    ]);
  });

  it("supports synchronous graceful shutdown on win32 with control file and optional escalation", () => {
    const dir = tempDir();
    // Invalid PID and already-gone branches.
    assert.equal(requestGracefulShutdownSync({ pid: 0, platform: "win32" }).ok, false);
    assert.equal(
      requestGracefulShutdownSync({ pid: 6161, platform: "win32", isAlive: () => false }).already,
      true,
    );

    // Cooperative win32 stop via control file: observes the written file and exits without kill.
    let alive = true;
    let clock = 0;
    let observedRecord = null;
    const signals = [];
    const controlFile = shutdownControlPath(dir, "session");
    const graceful = requestGracefulShutdownSync({
      dir,
      name: "session",
      pid: 6262,
      pidStart: "tok-6262",
      reason: "schtasks_disable",
      platform: "win32",
      timeoutMs: 200,
      pollMs: 25,
      escalate: false,
      isAlive: () => alive,
      startToken: () => "tok-6262",
      kill: (pid, sig) => signals.push([pid, sig]),
      now: () => clock,
      wait: (ms) => {
        clock += ms;
        if (existsSync(controlFile)) {
          observedRecord = JSON.parse(readFileSync(controlFile, "utf8"));
          alive = false;
        }
      },
    });
    assert.equal(graceful.ok, true);
    assert.equal(graceful.already, false);
    assert.equal(graceful.method, "control-file");
    assert.equal(observedRecord?.pid, 6262);
    assert.equal(observedRecord?.pidStart, "tok-6262");
    assert.equal(observedRecord?.reason, "schtasks_disable");
    assert.deepEqual(signals, [], "graceful win32 stop never force-kills");
    assert.equal(existsSync(controlFile), false, "control file is removed after stop");

    // Hung process with escalate=false returns ok=false so caller can fall back to schtasks /End.
    let hungClock = 0;
    const noEscalate = requestGracefulShutdownSync({
      dir,
      name: "subscribe",
      pid: 6363,
      platform: "win32",
      timeoutMs: 50,
      pollMs: 25,
      escalate: false,
      isAlive: () => true,
      kill: (pid, sig) => signals.push([pid, sig]),
      now: () => hungClock,
      wait: (ms) => {
        hungClock += ms;
      },
    });
    assert.equal(noEscalate.ok, false);
    assert.equal(noEscalate.method, "control-file");
    assert.deepEqual(signals, [], "escalate=false does not force-kill directly");
    assert.equal(existsSync(shutdownControlPath(dir, "subscribe")), false);

    // Hung process with escalate=true escalates to SIGTERM on win32.
    let escClock = 0;
    let escAlive = true;
    const escalated = requestGracefulShutdownSync({
      dir,
      name: "subscribe",
      pid: 6464,
      platform: "win32",
      timeoutMs: 50,
      killTimeoutMs: 50,
      pollMs: 25,
      escalate: true,
      isAlive: () => escAlive,
      kill: (pid, sig) => {
        signals.push([pid, sig]);
        escAlive = false;
      },
      now: () => escClock,
      wait: (ms) => {
        escClock += ms;
      },
    });
    assert.equal(escalated.ok, true);
    assert.equal(escalated.method, "force-kill");
    assert.deepEqual(signals, [[6464, "SIGTERM"]]);

    // POSIX sync path: SIGTERM then SIGKILL.
    let posixClock = 0;
    let posixAlive = true;
    const posixSignals = [];
    const posixRes = requestGracefulShutdownSync({
      pid: 6565,
      platform: "linux",
      timeoutMs: 40,
      killTimeoutMs: 40,
      pollMs: 20,
      isAlive: () => posixAlive,
      kill: (pid, sig) => {
        posixSignals.push([pid, sig]);
        if (sig === "SIGKILL") posixAlive = false;
      },
      now: () => posixClock,
      wait: (ms) => {
        posixClock += ms;
      },
    });
    assert.equal(posixRes.ok, true);
    assert.equal(posixRes.method, "force-kill");
    assert.deepEqual(posixSignals, [
      [6565, "SIGTERM"],
      [6565, "SIGKILL"],
    ]);
  });
});
