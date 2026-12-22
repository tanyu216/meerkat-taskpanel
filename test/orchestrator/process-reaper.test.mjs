import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";

import { SESSION_TOKEN_ENV } from "../../src/foundation/constants.mjs";
import { createClaudePool } from "../../src/orchestrator/actor-kinds/claude.mjs";
import { terminateChildProcess } from "../../src/orchestrator/kind-session.mjs";
import {
  detectOrphanedChildren,
  extractEnvValueFromNullDelimited,
  extractEnvValueFromPsLine,
  findProcessesByEnvTokens,
  isSharedAgentServerCommand,
  listDescendantPids,
  reapProcessesByEnvTokens,
  reapVerifiedPids,
} from "../../src/orchestrator/process-reaper.mjs";

function isPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 1) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err?.code === "EPERM";
  }
}

async function waitUntil(predicate, timeoutMs = 4_000, stepMs = 25) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return true;
    await new Promise((done) => setTimeout(done, stepMs));
  }
  return predicate();
}

describe("orchestrator/process-reaper — TP-0843 process-group reaping & orphan detection", () => {
  it("reapVerifiedPids signals POSIX process group (-pid), guards unsafe PIDs, falls back to single pid on ESRCH, and stays single-pid on win32", async () => {
    // 1. POSIX: targets -pid first and filters unsafe PIDs (<= 1 and process.pid).
    const posixSignals = [];
    const alivePosix = new Set([41001]);
    const posixRes = await reapVerifiedPids([-5, 0, 1, process.pid, 41001], {
      platform: "darwin",
      termGraceMs: 20,
      killGraceMs: 20,
      isAlive: (pid) => alivePosix.has(pid),
      kill: (target, sig) => {
        posixSignals.push({ target, sig });
        if (target === -41001 && sig === "SIGKILL") alivePosix.delete(41001);
      },
    });
    assert.deepEqual(posixSignals, [
      { target: -41001, sig: "SIGTERM" },
      { target: -41001, sig: "SIGKILL" },
    ]);
    assert.deepEqual(posixRes, { reaped: [41001], killed: [41001], survivors: [] });

    // 2. POSIX fallback: when -pid throws ESRCH (not a process-group leader), falls back to single pid.
    const fallbackSignals = [];
    const aliveFallback = new Set([41002]);
    const fallbackRes = await reapVerifiedPids([41002], {
      platform: "linux",
      termGraceMs: 20,
      killGraceMs: 20,
      isAlive: (pid) => aliveFallback.has(pid),
      kill: (target, sig) => {
        fallbackSignals.push({ target, sig });
        if (target < 0) {
          const err = new Error("ESRCH");
          err.code = "ESRCH";
          throw err;
        }
        if (target === 41002 && sig === "SIGTERM") aliveFallback.delete(41002);
      },
    });
    assert.deepEqual(fallbackSignals, [
      { target: -41002, sig: "SIGTERM" },
      { target: 41002, sig: "SIGTERM" },
    ]);
    assert.deepEqual(fallbackRes, { reaped: [41002], killed: [], survivors: [] });

    // 3. POSIX group-survivor escalation: leader dies on SIGTERM, grandchild keeps group alive -> escalates SIGKILL to -pid.
    const groupSignals = [];
    let leaderAlive = true;
    let groupAlive = true;
    const groupRes = await reapVerifiedPids([41003], {
      platform: "linux",
      termGraceMs: 20,
      killGraceMs: 20,
      isAlive: (pid) => pid === 41003 && leaderAlive,
      isGroupAlive: (pid) => pid === 41003 && groupAlive,
      kill: (target, sig) => {
        groupSignals.push({ target, sig });
        if (target === -41003 && sig === "SIGTERM") leaderAlive = false;
        if (target === -41003 && sig === "SIGKILL") groupAlive = false;
      },
    });
    assert.deepEqual(groupSignals, [
      { target: -41003, sig: "SIGTERM" },
      { target: -41003, sig: "SIGKILL" },
    ]);
    assert.deepEqual(groupRes, { reaped: [41003], killed: [41003], survivors: [] });

    // 4. Windows: never sends negative PIDs; uses single-pid termination.
    const winSignals = [];
    const aliveWin = new Set([41004]);
    const winRes = await reapVerifiedPids([41004], {
      platform: "win32",
      termGraceMs: 20,
      killGraceMs: 20,
      isAlive: (pid) => aliveWin.has(pid),
      kill: (target, sig) => {
        winSignals.push({ target, sig });
        if (target === 41004 && sig === "SIGTERM") aliveWin.delete(41004);
      },
    });
    assert.deepEqual(winSignals, [{ target: 41004, sig: "SIGTERM" }]);
    assert.deepEqual(winRes, { reaped: [41004], killed: [], survivors: [] });
  });

  it("reapVerifiedPids terminates a real detached POSIX child AND its SIGTERM-ignoring MCP grandchild without escape", async (t) => {
    if (process.platform === "win32") {
      t.skip("POSIX detached process groups are not supported on win32");
      return;
    }
    const dir = mkdtempSync(join(tmpdir(), "tp-reaper-pgid-"));
    t.after(() => rmSync(dir, { recursive: true, force: true }));

    const grandchildFile = join(dir, "mcp-grandchild.mjs");
    const parentFile = join(dir, "claude-parent.mjs");
    const gcPidFile = join(dir, "grandchild.pid");

    writeFileSync(
      grandchildFile,
      [
        'import { writeFileSync } from "node:fs";',
        'process.on("SIGTERM", () => {});',
        `writeFileSync(${JSON.stringify(gcPidFile)}, String(process.pid));`,
        "setInterval(() => {}, 1000);",
      ].join("\n"),
    );
    writeFileSync(
      parentFile,
      [
        'import { spawn } from "node:child_process";',
        `spawn(process.execPath, [${JSON.stringify(grandchildFile)}], { stdio: "ignore" });`,
        // Parent exits promptly on SIGTERM while grandchild ignores SIGTERM.
        'process.on("SIGTERM", () => process.exit(0));',
        "setInterval(() => {}, 1000);",
      ].join("\n"),
    );

    const child = spawn(process.execPath, [parentFile], {
      detached: true,
      stdio: "ignore",
    });
    let gcPid = null;
    t.after(() => {
      try {
        if (child.pid) process.kill(-child.pid, "SIGKILL");
      } catch {
        // Already exited.
      }
      try {
        if (gcPid) process.kill(gcPid, "SIGKILL");
      } catch {
        // Already exited.
      }
    });

    const ready = await waitUntil(() => {
      try {
        const raw = readFileSync(gcPidFile, "utf8").trim();
        if (/^\d+$/.test(raw)) {
          gcPid = Number(raw);
          return isPidAlive(gcPid);
        }
      } catch {
        // Not written yet.
      }
      return false;
    }, 3_000);
    assert.equal(ready, true, "simulated MCP grandchild should start");
    assert.equal(isPidAlive(child.pid), true);
    assert.equal(isPidAlive(gcPid), true);

    const res = await reapVerifiedPids([child.pid], {
      termGraceMs: 80,
      killGraceMs: 1_500,
    });
    assert.deepEqual(res.survivors, []);
    assert.deepEqual(res.reaped, [child.pid]);
    assert.equal(
      await waitUntil(() => !isPidAlive(child.pid) && !isPidAlive(gcPid), 2_000),
      true,
      "both detached parent and SIGTERM-ignoring MCP grandchild must be terminated",
    );
  });

  it("detectOrphanedChildren refuses to let managedPids hide detached per-session children while preserving shared servers and surfacing excess PID details", () => {
    assert.equal(isSharedAgentServerCommand("codex app-server --listen stdio://"), true);
    assert.equal(isSharedAgentServerCommand("agy acp --stdio"), true);
    assert.equal(isSharedAgentServerCommand("claude -p --input-format stream-json --output-format stream-json"), false);
    assert.equal(isSharedAgentServerCommand("pi --mode rpc --approve"), false);

    const detected = detectOrphanedChildren({
      poolPid: 4000,
      poolLive: true,
      managedPids: [5001, 5002, 5003, 5004],
      projects: {
        "worker:T-1:r1": {
          kind: "worker-session",
          actorKind: "claude",
          card: "T-1",
          pid: 5001,
          pidStart: "tok-5001",
          status: "running",
          closedAt: null,
        },
        "worker:T-2:r1": {
          kind: "worker-session",
          actorKind: "claude",
          card: "T-2",
          pid: 5002,
          pidStart: "tok-5002",
          status: "idle",
          closedAt: null,
        },
      },
      isAlive: (pid) => [4000, 5001, 5002, 5003, 5004].includes(pid),
      startToken: (pid) => `tok-${pid}`,
      listChildren: (ppid) =>
        ppid === 4000
          ? [
              { pid: 5001, ppid: 4000, command: "claude -p --input-format stream-json --output-format stream-json" },
              { pid: 5002, ppid: 4000, command: "claude -p --input-format stream-json --output-format stream-json" },
              // Detached claude child present ONLY in managedPids (no projects record) -> MUST be flagged untracked!
              { pid: 5003, ppid: 4000, command: "claude -p --input-format stream-json --output-format stream-json --resume stale" },
              // Idle shared JSON-RPC server in managedPids -> legitimately tracked (NOT untracked).
              { pid: 5004, ppid: 4000, command: "codex app-server --listen stdio://" },
            ]
          : [],
    });

    assert.equal(detected.total, 1, "detached per-session claude child in managedPids must be flagged untracked");
    assert.equal(detected.untracked.length, 1);
    assert.equal(detected.untracked[0].pid, 5003);
    assert.equal(detected.untracked[0].ppid, 4000);
    assert.match(detected.untracked[0].command, /claude -p/);
    assert.equal(detected.live_children, 4);
    assert.equal(detected.running_sessions, 1);
    assert.equal(detected.excess_children, 3);
    assert.ok(Array.isArray(detected.excess), "detectOrphanedChildren must return excess PID details");
    const excessPids = detected.excess.map((item) => item.pid).sort((a, b) => a - b);
    assert.deepEqual(excessPids, [5002, 5003, 5004], "excess must name every non-running child PID");
    const idleDetail = detected.excess.find((item) => item.pid === 5002);
    assert.equal(idleDetail.ppid, 4000);
    assert.match(idleDetail.command, /claude -p/);
  });

  it("listDescendantPids & reapVerifiedPids collect recursive POSIX descendants fail-closed without touching <=1, process.pid, ancestors, self pgid, or pidStart-mismatched PIDs (TP-0847)", async () => {
    const selfPid = process.pid;
    const selfPgid = selfPid;
    const rows = [
      { pid: 1, ppid: 0, pgid: 1, pidStart: "t-1" },
      { pid: 900, ppid: 1, pgid: 900, pidStart: "t-900" }, // ancestor of self
      { pid: selfPid, ppid: 900, pgid: selfPgid, pidStart: "t-self" },
      // Root parent 60000 (detached pgid 60000)
      { pid: 60000, ppid: selfPid, pgid: 60000, pidStart: "t-60000" },
      // Same-group child 60001
      { pid: 60001, ppid: 60000, pgid: 60000, pidStart: "t-60001" },
      // Detached (setsid) grandchild 60002 (own pgid 60002)
      { pid: 60002, ppid: 60001, pgid: 60002, pidStart: "t-60002" },
      // Great-grandchild inside 60002's group
      { pid: 60003, ppid: 60002, pgid: 60002, pidStart: "t-60003" },
      // Pathological entry sharing selfPgid: must never receive -selfPgid!
      { pid: 60004, ppid: 60000, pgid: selfPgid, pidStart: "t-60004" },
      // Unrelated sibling process
      { pid: 70000, ppid: selfPid, pgid: 70000, pidStart: "t-70000" },
    ];

    const descendants = listDescendantPids([60000], {
      platform: "darwin",
      listProcessTable: () => rows,
    });
    assert.deepEqual(
      descendants.map((d) => d.pid).sort((a, b) => a - b),
      [60001, 60002, 60003, 60004],
    );
    assert.equal(descendants.some((d) => d.pid === selfPid || d.pid === 900 || d.pid <= 1 || d.pid === 70000), false);

    // Simulate reapVerifiedPids where 60000 exits on SIGTERM, 60002 ignores SIGTERM (detached!),
    // and 60003's PID gets reused with a different pidStart before SIGKILL -> 60003 must NOT get SIGKILL.
    const alive = new Set([60000, 60001, 60002, 60003, 60004, 70000]);
    const tokens = new Map([
      [60000, "t-60000"],
      [60001, "t-60001"],
      [60002, "t-60002"],
      [60003, "t-60003"],
      [60004, "t-60004"],
      [70000, "t-70000"],
    ]);
    const sent = [];
    const res = await reapVerifiedPids([60000], {
      platform: "darwin",
      termGraceMs: 25,
      killGraceMs: 25,
      listProcessTable: () => rows,
      isAlive: (pid) => alive.has(pid),
      startToken: (pid) => tokens.get(pid) ?? null,
      kill: (target, sig) => {
        assert.notEqual(target, -selfPgid, "must never signal self process group");
        assert.notEqual(Math.abs(target), selfPid, "must never signal self PID");
        assert.notEqual(Math.abs(target), 900, "must never signal ancestor PID");
        assert.notEqual(Math.abs(target), 70000, "must never signal unrelated process");
        sent.push({ target, sig });
        if (target === -60000 && sig === "SIGTERM") {
          alive.delete(60000);
          alive.delete(60001);
        } else if (target === 60004 && sig === "SIGTERM") {
          alive.delete(60004);
        } else if (target === -60002 && sig === "SIGTERM") {
          // 60002 ignores SIGTERM; 60003 exits and its PID is immediately reused by another process!
          tokens.set(60003, "reused-other-proc");
        } else if (target === -60002 && sig === "SIGKILL") {
          alive.delete(60002);
        }
      },
    });
    assert.deepEqual(res, { reaped: [60000], killed: [60000], survivors: [] });
    assert.ok(
      sent.some((s) => s.target === -60002 && s.sig === "SIGKILL"),
      "detached grandchild group -60002 must receive SIGKILL",
    );
    assert.equal(
      sent.some((s) => s.target === 60003 && s.sig === "SIGKILL"),
      false,
      "reused PID 60003 with mismatched pidStart must NOT receive SIGKILL",
    );
    assert.equal(alive.has(70000), true, "unrelated process must stay alive");
  });

  it("reapVerifiedPids fails closed when active startToken provider yields null pidStart for a descendant (PID reuse protection, TP-0847 R2)", async () => {
    const selfPid = process.pid;
    const rows = [
      { pid: 1, ppid: 0, pgid: 1, pidStart: null },
      { pid: selfPid, ppid: 1, pgid: selfPid, pidStart: null },
      { pid: 61000, ppid: selfPid, pgid: 61000, pidStart: null },
      // Descendant whose pidStart could NOT be read at snapshot time (e.g. short-lived exit/ps failure),
      // then OS reused PID 61001 for an unrelated process with a brand-new token!
      { pid: 61001, ppid: 61000, pgid: 61001, pidStart: null },
    ];

    const alive = new Set([61000, 61001]);
    let tokenCalls = 0;
    const sent = [];
    const res = await reapVerifiedPids([61000], {
      platform: "darwin",
      termGraceMs: 25,
      killGraceMs: 25,
      listProcessTable: () => rows,
      isAlive: (pid) => alive.has(pid),
      isGroupAlive: (pid) => alive.has(pid),
      startToken: (pid) => {
        if (pid === 61001) {
          tokenCalls += 1;
          // At snapshot capture time (first call), descendant exited/ps failed -> null.
          // Later, OS reused PID 61001 with a new unrelated process token.
          return tokenCalls === 1 ? null : "reused-unrelated-tok";
        }
        return `tok-${pid}`;
      },
      kill: (target, sig) => {
        sent.push({ target, sig });
        if (target === -61000 && sig === "SIGTERM") {
          alive.delete(61000);
        }
      },
    });

    assert.deepEqual(res, { reaped: [61000], killed: [], survivors: [] });
    assert.equal(
      sent.some((s) => Math.abs(s.target) === 61001),
      false,
      "descendant with null pidStart under active startToken provider must NEVER receive -pid or pid signals",
    );
    assert.equal(alive.has(61001), true, "reused unrelated PID 61001 must remain untouched");
  });

  it("reapVerifiedPids terminates a real POSIX parent PLUS both same-group and detached (setsid) SIGTERM-ignoring grandchildren (TP-0847 Layer 4)", async (t) => {
    if (process.platform === "win32") {
      t.skip("POSIX detached process groups are not supported on win32");
      return;
    }
    const dir = mkdtempSync(join(tmpdir(), "tp-reaper-detached-gc-"));
    t.after(() => rmSync(dir, { recursive: true, force: true }));

    const gcSamePidFile = join(dir, "gc-same.pid");
    const gcDetachedPidFile = join(dir, "gc-detached.pid");
    const gcScript = join(dir, "stubborn-gc.mjs");
    const parentScript = join(dir, "parent.mjs");

    writeFileSync(
      gcScript,
      [
        'import { writeFileSync } from "node:fs";',
        'process.on("SIGTERM", () => {});',
        'writeFileSync(process.argv[2], String(process.pid));',
        "setInterval(() => {}, 1000);",
      ].join("\n"),
    );
    writeFileSync(
      parentScript,
      [
        'import { spawn } from "node:child_process";',
        // Grandchild 1: same process group as parent, ignores SIGTERM.
        `spawn(process.execPath, [${JSON.stringify(gcScript)}, ${JSON.stringify(gcSamePidFile)}], { stdio: "ignore" });`,
        // Grandchild 2: detached (setsid / own pgid), ALSO ignores SIGTERM!
        `const detachedGc = spawn(process.execPath, [${JSON.stringify(gcScript)}, ${JSON.stringify(gcDetachedPidFile)}], { detached: true, stdio: "ignore" });`,
        "detachedGc.unref();",
        // Parent exits promptly on SIGTERM while both grandchildren resist.
        'process.on("SIGTERM", () => process.exit(0));',
        "setInterval(() => {}, 1000);",
      ].join("\n"),
    );

    const parent = spawn(process.execPath, [parentScript], {
      detached: true,
      stdio: "ignore",
    });
    let gcSamePid = null;
    let gcDetachedPid = null;
    t.after(() => {
      for (const pid of [parent.pid, gcSamePid, gcDetachedPid]) {
        if (!Number.isInteger(pid) || pid <= 1) continue;
        try {
          process.kill(-pid, "SIGKILL");
        } catch {
          // Already exited.
        }
        try {
          process.kill(pid, "SIGKILL");
        } catch {
          // Already exited.
        }
      }
    });

    const readPidFile = (file) => {
      try {
        const raw = readFileSync(file, "utf8").trim();
        return /^\d+$/.test(raw) ? Number(raw) : null;
      } catch {
        return null;
      }
    };

    const ready = await waitUntil(() => {
      gcSamePid = readPidFile(gcSamePidFile);
      gcDetachedPid = readPidFile(gcDetachedPidFile);
      return (
        Number.isInteger(gcSamePid) &&
        isPidAlive(gcSamePid) &&
        Number.isInteger(gcDetachedPid) &&
        isPidAlive(gcDetachedPid)
      );
    }, 4_000);
    assert.equal(ready, true, "both same-group and detached grandchildren should start");

    const res = await reapVerifiedPids([parent.pid], {
      termGraceMs: 80,
      killGraceMs: 1_500,
    });
    assert.deepEqual(res.survivors, []);
    assert.deepEqual(res.reaped, [parent.pid]);
    assert.deepEqual(res.killed, [parent.pid]);
    assert.equal(
      await waitUntil(() => !isPidAlive(parent.pid) && !isPidAlive(gcSamePid) && !isPidAlive(gcDetachedPid), 2_000),
      true,
      "parent, same-group grandchild, and detached (setsid) grandchild must all exit (ESRCH)",
    );
  });
});

describe("orchestrator/process-reaper — TP-0850 fail-closed session-token env probing & escaped-grandchild reaping", () => {
  it("parses Linux NUL-delimited environ and macOS ps eww lines with exact key/value matching", () => {
    const tokA = "11111111-2222-4333-8444-555555555555";
    const tokB = "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee";

    assert.equal(
      extractEnvValueFromNullDelimited(
        `PATH=/usr/bin\0${SESSION_TOKEN_ENV}=${tokA}\0HOME=/tmp\0`,
        SESSION_TOKEN_ENV,
      ),
      tokA,
    );
    assert.equal(
      extractEnvValueFromNullDelimited(
        `OTHER_${SESSION_TOKEN_ENV}=${tokA}\0${SESSION_TOKEN_ENV}_EXTRA=${tokA}\0`,
        SESSION_TOKEN_ENV,
      ),
      null,
      "must not match prefix/suffix env key names",
    );
    assert.equal(
      extractEnvValueFromNullDelimited(`PATH=/usr/bin\0${SESSION_TOKEN_ENV}=\0`, SESSION_TOKEN_ENV),
      null,
      "empty token value must fail closed",
    );

    assert.equal(
      extractEnvValueFromPsLine(
        `/usr/bin/node worker.mjs PATH=/usr/bin ${SESSION_TOKEN_ENV}=${tokB} HOME=/tmp`,
        SESSION_TOKEN_ENV,
      ),
      tokB,
    );
    assert.equal(
      extractEnvValueFromPsLine(
        `/usr/bin/node worker.mjs OTHER_${SESSION_TOKEN_ENV}=${tokB} HOME=/tmp`,
        SESSION_TOKEN_ENV,
      ),
      null,
    );
    // When token appears in args and again in env tail, last occurrence (env) wins.
    assert.equal(
      extractEnvValueFromPsLine(
        `node -e "${SESSION_TOKEN_ENV}=${tokA}" PATH=/usr/bin ${SESSION_TOKEN_ENV}=${tokB}`,
        SESSION_TOKEN_ENV,
      ),
      tokB,
    );
  });

  it("findProcessesByEnvTokens enforces fail-closed Linux /proc, macOS ps eww, Windows degradation, and buildSelfProtection", () => {
    const retiredTok = "12345678-1234-4123-8123-1234567890ab";
    const activeTok = "abcdefab-1234-4123-8123-abcdefabcdef";
    const ancestorPid = 70001;
    const selfPgid = 70000;

    // 1. Windows always degrades gracefully to [].
    assert.deepEqual(
      findProcessesByEnvTokens([retiredTok], {
        platform: "win32",
        execFileSync: () => {
          throw new Error("must not invoke external tools on win32");
        },
      }),
      [],
    );

    // 2. Empty retired set (or retired token shadowed by activeTokens) returns [] with zero OS calls.
    assert.deepEqual(
      findProcessesByEnvTokens([activeTok], {
        platform: "linux",
        activeTokens: [activeTok],
        readdirSync: () => {
          throw new Error("must not scan /proc when no retired tokens remain");
        },
      }),
      [],
    );

    // 3. Linux /proc/<pid>/{stat,environ}: enforces self-protection, skips unreadable environ,
    //    excludes active token, excludes excludePids, and returns only exact retired-token escapees.
    const linuxProc = new Map([
      // Self + ancestor + same-pgid process — ALL must be protected even if carrying retiredTok!
      [ancestorPid, { stat: `${ancestorPid} (sh) S 1 ${ancestorPid} 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 100`, env: `${SESSION_TOKEN_ENV}=${retiredTok}\0` }],
      [process.pid, { stat: `${process.pid} (node) S ${ancestorPid} ${selfPgid} 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 200`, env: `${SESSION_TOKEN_ENV}=${retiredTok}\0` }],
      [70002, { stat: `70002 (helper) S ${process.pid} ${selfPgid} 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 300`, env: `${SESSION_TOKEN_ENV}=${retiredTok}\0` }],
      // Unreadable environ (EACCES) — must be skipped fail-closed.
      [70003, { stat: `70003 (rootd) S 1 70003 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 400`, envError: true }],
      // Active token process — must never be matched.
      [70004, { stat: `70004 (mcp) S 1 70004 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 500`, env: `${SESSION_TOKEN_ENV}=${activeTok}\0` }],
      // Unrelated process with no token — must never be matched.
      [70005, { stat: `70005 (chrome) S 1 70005 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 600`, env: "HOME=/tmp\0" }],
      // Excluded PID — must never be matched.
      [70006, { stat: `70006 (excluded) S 1 70006 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 700`, env: `${SESSION_TOKEN_ENV}=${retiredTok}\0` }],
      // Escaped detached grandchild carrying retiredTok — MUST be matched!
      [70007, { stat: `70007 (mcp-escaped) S 1 70007 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 800`, env: `PATH=/usr/bin\0${SESSION_TOKEN_ENV}=${retiredTok}\0` }],
    ]);

    const linuxHits = findProcessesByEnvTokens([retiredTok], {
      platform: "linux",
      activeTokens: [activeTok],
      excludePids: [70006],
      readdirSync: () => [...linuxProc.keys()].map(String),
      readFileSync: (path) => {
        const m = /^\/proc\/(\d+)\/(stat|environ)$/.exec(String(path));
        if (!m) throw new Error("ENOENT");
        const rec = linuxProc.get(Number(m[1]));
        if (!rec) throw new Error("ENOENT");
        if (m[2] === "stat") return rec.stat;
        if (rec.envError) throw Object.assign(new Error("EACCES"), { code: "EACCES" });
        return rec.env;
      },
    });
    assert.deepEqual(linuxHits, [
      { pid: 70007, ppid: 1, pgid: 70007, pidStart: "800", token: retiredTok },
    ]);

    // 4. macOS ps eww: parses lines, enforces self-protection, skips null pidStart fail-closed.
    const psOut = [
      `1 0 1 /sbin/launchd`,
      `${ancestorPid} 1 ${ancestorPid} /bin/zsh ${SESSION_TOKEN_ENV}=${retiredTok}`,
      `${process.pid} ${ancestorPid} ${selfPgid} node test ${SESSION_TOKEN_ENV}=${retiredTok}`,
      `71001 ${process.pid} ${selfPgid} node same-pgid ${SESSION_TOKEN_ENV}=${retiredTok}`,
      `71002 1 71002 node active-gc ${SESSION_TOKEN_ENV}=${activeTok}`,
      `71003 1 71003 node unrelated HOME=/tmp`,
      `71004 1 71004 node missing-start ${SESSION_TOKEN_ENV}=${retiredTok}`,
      `71005 1 71005 node escaped-gc PATH=/usr/bin ${SESSION_TOKEN_ENV}=${retiredTok}`,
    ].join("\n");

    const darwinHits = findProcessesByEnvTokens([retiredTok], {
      platform: "darwin",
      activeTokens: [activeTok],
      execFileSync: (cmd, args) => {
        assert.equal(cmd, "ps");
        assert.ok(args.includes("eww"));
        return psOut;
      },
      startToken: (pid) => (pid === 71004 ? null : `mac-start-${pid}`),
    });
    assert.deepEqual(darwinHits, [
      { pid: 71005, ppid: 1, pgid: 71005, pidStart: "mac-start-71005", token: retiredTok },
    ]);
  });

  it("reapProcessesByEnvTokens kills ONLY a real detached POSIX process with a retired token and spares active-token and unrelated processes", async (t) => {
    if (process.platform === "win32") {
      t.skip("POSIX env-token reaping is not supported on win32");
      return;
    }
    const retiredTok = "99999999-1111-4222-8333-444444444444";
    const activeTok = "88888888-1111-4222-8333-444444444444";
    const dir = mkdtempSync(join(tmpdir(), "tp-reaper-env-tok-"));
    t.after(() => rmSync(dir, { recursive: true, force: true }));

    const sleeper = join(dir, "sleeper.mjs");
    writeFileSync(
      sleeper,
      [
        'process.on("SIGTERM", () => {});',
        "setInterval(() => {}, 1000);",
      ].join("\n"),
    );

    const retiredChild = spawn(process.execPath, [sleeper], {
      detached: true,
      stdio: "ignore",
      env: { ...process.env, [SESSION_TOKEN_ENV]: retiredTok },
    });
    const activeChild = spawn(process.execPath, [sleeper], {
      detached: true,
      stdio: "ignore",
      env: { ...process.env, [SESSION_TOKEN_ENV]: activeTok },
    });
    const cleanEnv = { ...process.env };
    delete cleanEnv[SESSION_TOKEN_ENV];
    const unrelatedChild = spawn(process.execPath, [sleeper], {
      detached: true,
      stdio: "ignore",
      env: cleanEnv,
    });
    retiredChild.unref();
    activeChild.unref();
    unrelatedChild.unref();

    t.after(() => {
      for (const child of [retiredChild, activeChild, unrelatedChild]) {
        if (!Number.isInteger(child.pid) || child.pid <= 1) continue;
        try { process.kill(-child.pid, "SIGKILL"); } catch {}
        try { process.kill(child.pid, "SIGKILL"); } catch {}
      }
    });

    assert.equal(
      await waitUntil(
        () => isPidAlive(retiredChild.pid) && isPidAlive(activeChild.pid) && isPidAlive(unrelatedChild.pid),
        3_000,
      ),
      true,
      "all three real processes should be alive",
    );

    const res = await reapProcessesByEnvTokens([retiredTok], {
      activeTokens: [activeTok],
      termGraceMs: 80,
      killGraceMs: 1_500,
    });
    assert.deepEqual(res.reaped, [retiredChild.pid], "only the retired-token process must be reaped");
    assert.deepEqual(res.survivors, []);
    assert.equal(await waitUntil(() => !isPidAlive(retiredChild.pid), 2_000), true, "retired-token process must exit");
    assert.equal(isPidAlive(activeChild.pid), true, "active-token process must stay alive");
    assert.equal(isPidAlive(unrelatedChild.pid), true, "unrelated no-token process must stay alive");
  });

  it("detectOrphanedChildren covers non-claude descendants via ppid tree and retired session tokens with process_name and started_at (TP-0854 A4)", () => {
    const retiredTok = "aaaa1111-2222-4333-8444-555555555555";
    const activeTok = "bbbb1111-2222-4333-8444-555555555555";
    const startedA = "2026-12-22T08:10:00.000Z";
    const startedB = "2026-12-22T08:12:00.000Z";

    const detected = detectOrphanedChildren({
      poolPid: 4000,
      poolLive: true,
      projects: {
        "worker:TP-854:r1": {
          kind: "worker-session",
          actorKind: "claude",
          card: "TP-854",
          pid: 5100,
          pidStart: "Mon Dec 22 08:05:00 2026",
          leaked: true,
          leakedAt: "2026-12-22T08:20:00.000Z",
          closedAt: "2026-12-22T08:20:00.000Z",
        },
        "worker:TP-999:r1": {
          kind: "worker-session",
          actorKind: "claude",
          card: "TP-999",
          pid: 5200,
          pidStart: "Mon Dec 22 08:15:00 2026",
          status: "running",
          closedAt: null,
        },
      },
      retiredTokens: [
        { token: retiredTok, key: "worker:TP-854:r1", card: "TP-854", pid: 5100 },
      ],
      activeTokens: [activeTok],
      isAlive: (pid) => [4000, 5100, 5101, 5102, 5200, 5201].includes(pid),
      startToken: (pid) => {
        if (pid === 5100) return "Mon Dec 22 08:05:00 2026";
        if (pid === 5101) return startedA;
        if (pid === 5102) return startedB;
        if (pid === 5200) return "Mon Dec 22 08:15:00 2026";
        return null;
      },
      listChildren: (ppid) =>
        ppid === 4000
          ? [{ pid: 5200, ppid: 4000, command: "claude -p --input-format stream-json --output-format stream-json" }]
          : [],
      listProcessTable: () => [
        { pid: 1, ppid: 0, pgid: 1, pidStart: null, command: "/sbin/launchd" },
        { pid: 5100, ppid: 4000, pgid: 5100, pidStart: "Mon Dec 22 08:05:00 2026", command: "claude -p --input-format stream-json --output-format stream-json" },
        // Non-claude child under leaked claude PID 5100 (found via ppid_tree)
        { pid: 5101, ppid: 5100, pgid: 5101, pidStart: startedA, command: "/usr/bin/pytest -q tests/" },
        // Double-forked non-claude descendant reparented to PID 1 (found via session_token)
        { pid: 5102, ppid: 1, pgid: 5102, pidStart: startedB, command: "/usr/local/bin/docker buildx build ." },
        // Active session's own child — must NOT be flagged
        { pid: 5200, ppid: 4000, pgid: 5200, pidStart: "Mon Dec 22 08:15:00 2026", command: "claude -p --input-format stream-json --output-format stream-json" },
        { pid: 5201, ppid: 5200, pgid: 5200, pidStart: startedB, command: "/usr/bin/node build.mjs" },
      ],
      readProcessEnv: (pid) => {
        if (pid === 5102) return retiredTok;
        if (pid === 5201) return activeTok;
        return null;
      },
    });

    assert.equal(detected.leaked.length, 1);
    assert.equal(detected.untracked.length, 0);
    assert.equal(detected.descendants.length, 2, "must cover both ppid-tree and reparented session-token non-claude descendants");
    assert.equal(detected.total, 3, "total includes leaked + descendants");
    assert.equal(detected.leaked_processes, 3);

    const byPid = new Map(detected.descendants.map((d) => [d.pid, d]));
    const pytestDesc = byPid.get(5101);
    assert.ok(pytestDesc);
    assert.equal(pytestDesc.proof, "ppid_tree");
    assert.equal(pytestDesc.process_name, "pytest");
    assert.equal(pytestDesc.started_at, startedA);
    assert.equal(pytestDesc.card, "TP-854");

    const dockerDesc = byPid.get(5102);
    assert.ok(dockerDesc);
    assert.equal(dockerDesc.proof, "session_token");
    assert.equal(dockerDesc.process_name, "docker");
    assert.equal(dockerDesc.started_at, startedB);
    assert.equal(dockerDesc.card, "TP-854");
  });

  it("closing a claude session reaps both process-group children and detached (setsid/reparented) descendants without leftovers (TP-0854 A4)", async (t) => {
    if (process.platform === "win32") {
      t.skip("POSIX process-group/session-token reaping is not supported on win32");
      return;
    }
    const dir = mkdtempSync(join(tmpdir(), "tp-claude-close-reap-"));
    t.after(() => rmSync(dir, { recursive: true, force: true }));

    const sameGroupPidFile = join(dir, "same-group.pid");
    const detachedPidFile = join(dir, "detached.pid");
    const sleeperScript = join(dir, "stubborn-worker.mjs");
    const fakeClaudeScript = join(dir, "fake-claude.mjs");

    writeFileSync(
      sleeperScript,
      [
        'import { writeFileSync } from "node:fs";',
        'process.on("SIGTERM", () => {});',
        "writeFileSync(process.argv[2], String(process.pid));",
        "setInterval(() => {}, 1000);",
      ].join("\n"),
    );
    writeFileSync(
      fakeClaudeScript,
      [
        "#!/usr/bin/env node",
        'import { spawn } from "node:child_process";',
        'import { createInterface } from "node:readline";',
        // Spawn a same-group child AND a detached/setsid grandchild (inheriting MEERKAT_SESSION_TOKEN)
        `spawn(process.execPath, [${JSON.stringify(sleeperScript)}, ${JSON.stringify(sameGroupPidFile)}], { stdio: "ignore" });`,
        `const detached = spawn(process.execPath, [${JSON.stringify(sleeperScript)}, ${JSON.stringify(detachedPidFile)}], { detached: true, stdio: "ignore" });`,
        "detached.unref();",
        // Emit a valid claude stream-json result on each turn, then exit cleanly on stdin EOF
        // while both descendants stay alive and ignore SIGTERM!
        "const rl = createInterface({ input: process.stdin });",
        "rl.on('line', () => {",
        "  process.stdout.write(JSON.stringify({ type: 'system', subtype: 'init', session_id: 'sid-reap-1' }) + '\\n');",
        "  process.stdout.write(JSON.stringify({ type: 'result', subtype: 'success', session_id: 'sid-reap-1', result: 'ok' }) + '\\n');",
        "});",
        "rl.on('close', () => process.exit(0));",
      ].join("\n"),
    );
    chmodSync(fakeClaudeScript, 0o755);

    const pool = createClaudePool({
      bin: fakeClaudeScript,
      opts: {
        closeStdinGraceMs: 120,
        closeTermGraceMs: 120,
        closeKillGraceMs: 1_500,
      },
    });
    const session = pool.openSession({ cwd: dir, label: "tp-0854-close-test" });
    let samePid = null;
    let detachedPid = null;
    t.after(() => {
      for (const pid of [session.pid, samePid, detachedPid]) {
        if (!Number.isInteger(pid) || pid <= 1) continue;
        try { process.kill(-pid, "SIGKILL"); } catch {}
        try { process.kill(pid, "SIGKILL"); } catch {}
      }
    });

    const res = await session.send("run background task");
    assert.equal(res.ok, true);

    const readPid = (file) => {
      try {
        const raw = readFileSync(file, "utf8").trim();
        return /^\d+$/.test(raw) ? Number(raw) : null;
      } catch {
        return null;
      }
    };
    const started = await waitUntil(() => {
      samePid = readPid(sameGroupPidFile);
      detachedPid = readPid(detachedPidFile);
      return Number.isInteger(samePid) && isPidAlive(samePid) && Number.isInteger(detachedPid) && isPidAlive(detachedPid);
    }, 4_000);
    assert.equal(started, true, "both same-group and detached descendants should be alive before close()");

    await session.close();

    assert.equal(
      await waitUntil(() => !isPidAlive(samePid) && !isPidAlive(detachedPid), 2_000),
      true,
      "session.close() must reap both process-group child and detached grandchild leaving zero survivors",
    );
  });

  it("findProcessesByEnvTokens(includeDetails: true) on darwin NEVER leaks ps eww environment secrets into command or processName (TP-0854 R2 Security)", async (t) => {
    const retiredTok = "cafe1111-2222-4333-8444-555555555555";
    const apiSecret = "sk-ant-FAKE-SECRET-123456";
    const boardSecret = "tok-FAKE-BOARD-SECRET";

    // 1. Mocked darwin path: ps eww carries secrets, clean ps -o command= -p <pid> returns argv only.
    const psCalls = [];
    const mocked = findProcessesByEnvTokens([retiredTok], {
      platform: "darwin",
      includeDetails: true,
      execFileSync: (cmd, args) => {
        psCalls.push([cmd, args]);
        if (args.includes("eww")) {
          return [
            `1 0 1 /sbin/launchd`,
            `72001 1 72001 /usr/local/bin/node worker.mjs ANTHROPIC_API_KEY=${apiSecret} TASKD_TOKEN=${boardSecret} ${SESSION_TOKEN_ENV}=${retiredTok}`,
            `72002 1 72002 /usr/local/bin/docker buildx build . ANTHROPIC_API_KEY=${apiSecret} ${SESSION_TOKEN_ENV}=${retiredTok}`,
          ].join("\n");
        }
        assert.equal(args.includes("eww"), false, "detail lookup must never pass 'e' flag to ps");
        if (args.includes("72001")) return "/usr/local/bin/node worker.mjs\n";
        // Simulate clean ps failing for 72002: must fail closed to command=null without leaking env.
        throw new Error("ps failed");
      },
      startToken: (pid) => `Mon Dec 22 08:10:00 2026`,
    });
    assert.equal(mocked.length, 2);
    const hit1 = mocked.find((m) => m.pid === 72001);
    const hit2 = mocked.find((m) => m.pid === 72002);
    assert.equal(hit1.command, "/usr/local/bin/node worker.mjs");
    assert.equal(hit1.processName, "node");
    assert.equal(hit2.command, null, "failed clean ps lookup must fail closed to null rather than slicing ps eww");
    assert.equal(hit2.processName, "docker");
    for (const hit of mocked) {
      const serialized = JSON.stringify(hit);
      assert.equal(serialized.includes(apiSecret), false, "API key secret must never appear in details");
      assert.equal(serialized.includes(boardSecret), false, "board token secret must never appear in details");
      assert.equal(serialized.includes("ANTHROPIC_API_KEY"), false);
      assert.equal(serialized.includes("TASKD_TOKEN"), false);
    }

    // 2. Live macOS verification against a real detached child carrying env secrets.
    if (process.platform !== "darwin") return;
    const liveTok = "babe1111-2222-4333-8444-555555555555";
    const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 5000)"], {
      detached: true,
      stdio: "ignore",
      env: {
        ...process.env,
        ANTHROPIC_API_KEY: apiSecret,
        TASKD_TOKEN: boardSecret,
        [SESSION_TOKEN_ENV]: liveTok,
      },
    });
    child.unref();
    t.after(() => {
      try { process.kill(-child.pid, "SIGKILL"); } catch {}
      try { process.kill(child.pid, "SIGKILL"); } catch {}
    });
    assert.equal(await waitUntil(() => isPidAlive(child.pid), 2_000), true);

    const liveHits = findProcessesByEnvTokens([liveTok], { includeDetails: true });
    const liveHit = liveHits.find((m) => m.pid === child.pid);
    assert.ok(liveHit, "real macOS child carrying retired token should be matched");
    assert.equal(liveHit.processName, "node");
    assert.ok(typeof liveHit.command === "string" && liveHit.command.includes("setInterval"));
    assert.equal(liveHit.command.includes(apiSecret), false, "live darwin command must not contain ANTHROPIC_API_KEY value");
    assert.equal(liveHit.command.includes(boardSecret), false, "live darwin command must not contain TASKD_TOKEN value");
    assert.equal(liveHit.command.includes("ANTHROPIC_API_KEY"), false);
    assert.equal(liveHit.command.includes("TASKD_TOKEN"), false);
    assert.equal(liveHit.command.includes(SESSION_TOKEN_ENV), false);
  });

  it("terminateChildProcess does NOT short-circuit after SIGTERM when refreshDescendants discovers a newly spawned descendant (TP-0854 R2)", async () => {
    if (process.platform === "win32") return;
    const tok = "f00d1111-2222-4333-8444-555555555555";
    let mainExited = false;
    let descSpawned = false;
    let descAlive = true;
    const sent = [];

    const proc = {
      pid: 75000,
      detached: true,
      sessionToken: tok,
      get exited() { return mainExited; },
      get groupAlive() { return false; },
      sigtermSent: false,
      sigkillSent: false,
      markTerminating() {},
      endStdin() {},
      kill(sig) {
        sent.push({ target: proc.pid, sig });
        if (sig === "SIGTERM") {
          proc.sigtermSent = true;
          // Main process exits cleanly on SIGTERM, right after spawning a detached descendant!
          mainExited = true;
          descSpawned = true;
        }
        if (sig === "SIGKILL") {
          proc.sigkillSent = true;
        }
      },
    };

    const res = await terminateChildProcess(proc, {
      label: "tp-0854-sigterm-desc",
      skipEndStdin: true,
      termGraceMs: 40,
      killGraceMs: 100,
      listDescendants: () => [],
      findProcessesByEnvTokens: () =>
        descSpawned
          ? [{ pid: 75001, ppid: 1, pgid: 75001, pidStart: "tok-75001", token: tok }]
          : [],
      isAlive: (pid) => pid === 75001 && descAlive,
      isGroupAlive: () => false,
      startToken: (pid) => (pid === 75001 ? "tok-75001" : null),
      killProcess: (target, sig) => {
        sent.push({ target, sig });
        if (target === -75001 && sig === "SIGKILL") {
          descAlive = false;
        }
      },
    });

    assert.equal(res.ok, true);
    assert.equal(res.method, "sigkill", "must escalate to SIGKILL instead of short-circuiting to sigterm");
    assert.equal(descAlive, false, "descendant discovered after SIGTERM must be killed");
    assert.ok(
      sent.some((s) => s.target === -75001 && s.sig === "SIGKILL"),
      "post-SIGTERM descendant must receive SIGKILL",
    );
  });
});
