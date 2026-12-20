import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";

import {
  detectOrphanedChildren,
  isSharedAgentServerCommand,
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
});
