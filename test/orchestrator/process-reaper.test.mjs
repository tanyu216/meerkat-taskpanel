import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";

import {
  detectOrphanedChildren,
  isSharedAgentServerCommand,
  listDescendantPids,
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
