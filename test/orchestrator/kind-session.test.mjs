/**
 * Seam 1 tests for the deepened resident-session harness (`src/orchestrator/kind-session.mjs`).
 *
 * Exercises both topology factories (`createPerSessionAdapter` and `createJsonRpcAdapter`)
 * through local-substitutable fake CLI Node scripts: single-flight turn guards, opener
 * timeouts, stdin EPIPE safety, structured `cleanExit` classification, resume mismatch,
 * per-agent JSON-RPC server pooling, inline role-skill composition, and TP-0419 skill
 * evidence correlation.
 */

import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, it } from "node:test";

import { rmSyncSafe, writeFakeCli } from "../helpers/cross-platform.mjs";

import { SESSION_TOKEN_ENV } from "../../src/foundation/constants.mjs";
import {
  MAX_RETIRED_SESSION_TOKENS,
  RETIRED_SESSION_TOKEN_TTL_MS,
  RESUME_VERDICT,
  agentEnvKey,
  clearRetiredSessionTokens,
  composeRoleSystemPrompt,
  createJsonRpcAdapter,
  createPerSessionAdapter,
  extractNpmCmdTarget,
  interruptWithSignal,
  isProcessGroupAlive,
  listActiveSessionTokens,
  listRetiredSessionTokens,
  prepareSpawn,
  pruneRetiredSessionTokens,
  retireSessionToken,
  signalProcessTarget,
  terminateChildProcess,
} from "../../src/orchestrator/kind-session.mjs";
import { ERROR_CODE, isDomainError } from "../../src/foundation/errors.mjs";
import { skipOnWindows } from "../helpers/cross-platform.mjs";
import {
  classifyTurnError,
  FAILURE_REASON,
  isTransientTurnError,
} from "../../src/orchestrator/turn-errors.mjs";
import { RESUME_REJECTED } from "../../src/orchestrator/resume-lifecycle.mjs";

const temps = [];
function makeTempDir() {
  const dir = mkdtempSync(join(tmpdir(), "meerkat-kind-session-"));
  temps.push(dir);
  return dir;
}

function makeFakeCli(dir, name, body) {
  return writeFakeCli(dir, name, body);
}

after(() => {
  for (const dir of temps) rmSyncSafe(dir);
});

describe("composeRoleSystemPrompt", () => {
  it("combines the skill directory preamble, skill body, and card system prompt", () => {
    const dir = makeTempDir();
    const skillFile = join(dir, "SKILL.md");
    writeFileSync(skillFile, "# Worker Role\n", "utf8");

    const composed = composeRoleSystemPrompt({
      skillPath: skillFile,
      systemPrompt: "Card context here.",
    });
    assert.match(composed.directoryNote, new RegExp(`Skill directory: ${dir.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}`));
    assert.match(composed.inlineText, /# Worker Role/);
    assert.match(composed.inlineText, /Card context here\./);
  });

  it("ignores a missing skill file while preserving the card system prompt", () => {
    const composed = composeRoleSystemPrompt({
      skillPath: "/nonexistent/path/SKILL.md",
      systemPrompt: "Only card prompt",
    });
    assert.equal(composed.inlineText, "Only card prompt");
  });
});

describe("createPerSessionAdapter — lifecycle, EPIPE, cleanExit, and TP-0419 skill tracking", () => {
  const createEchoPool = createPerSessionAdapter({
    actorKind: "echo",
    defaultBin: "echo",
    args: () => [],
    send(prompt, ctx) {
      ctx.writeJson({ prompt });
    },
    onLine(msg, ctx) {
      if (msg.sessionId) ctx.learnSessionId(msg.sessionId);
      if (msg.type === "tool_start") {
        ctx.skills.beginTool(msg.id, msg.obs);
        return;
      }
      if (msg.type === "tool_end") {
        ctx.skills.completeTool(msg.id, { ok: msg.ok });
        return;
      }
      if (msg.type === "done") {
        ctx.finish({ ok: true, terminal: true, result: msg.result });
      }
    },
  });

  it("enforces single-flight turns, opener timeout, and resets stale pendingTools across turns", async () => {
    const dir = makeTempDir();
    const events = [];
    const bin = makeFakeCli(
      dir,
      "fake-per-session.mjs",
      `
      import readline from "node:readline";
      const rl = readline.createInterface({ input: process.stdin });
      rl.on("line", (line) => {
        const { prompt } = JSON.parse(line);
        if (prompt === "hang") {
          console.log(JSON.stringify({ type: "tool_start", id: "t-stale", obs: { kind: "file-read", path: "/skills/a/SKILL.md" } }));
          return;
        }
        if (prompt === "complete-stale") {
          console.log(JSON.stringify({ type: "tool_end", id: "t-stale", ok: true }));
          console.log(JSON.stringify({ type: "tool_start", id: "t-live", obs: { kind: "file-read", path: "/skills/b/SKILL.md", partial: true } }));
          console.log(JSON.stringify({ type: "tool_end", id: "t-live", ok: true }));
          console.log(JSON.stringify({ type: "done", sessionId: "s-1", result: "ok" }));
          return;
        }
        if (prompt === "slow") {
          setTimeout(() => console.log(JSON.stringify({ type: "done", sessionId: "s-1", result: "slow-done" })), 250);
        }
      });
      process.on("SIGINT", () => {});
      `,
    );

    const pool = createEchoPool({ opts: {}, log: () => {}, bin, onEvent: (e) => events.push(e) });
    const session = pool.openSession({ cwd: dir });

    // Single-flight guard: second send while first is in flight fails immediately.
    const slowP = session.send("slow");
    const dup = await session.send("dup");
    assert.equal(dup.ok, false);
    assert.match(dup.error, /already in flight/);
    const slowRes = await slowP;
    assert.equal(slowRes.ok, true);
    assert.equal(slowRes.sessionId, "s-1");

    // Opener timeout settles with timedOut: true.
    const timed = await session.send("hang", { timeoutMs: 80 });
    assert.equal(timed.ok, false);
    assert.equal(timed.timedOut, true);

    // Next turn clears stale pendingTools from the timed-out turn.
    const next = await session.send("complete-stale");
    assert.equal(next.ok, true);
    const skillEvents = events.filter((e) => e.type === "skill");
    assert.equal(skillEvents.length, 1);
    assert.equal(skillEvents[0].path, "/skills/b/SKILL.md");
    assert.equal(skillEvents[0].partial, true);

    await pool.close();
  });

  it("emits structured cleanExit=true on code=0 exit and cleanExit=false on non-zero exit", async () => {
    const dir = makeTempDir();
    const binClean = makeFakeCli(dir, "exit-clean.mjs", `process.stdin.once("data", () => process.exit(0));`);
    const binFail = makeFakeCli(dir, "exit-fail.mjs", `process.stdin.once("data", () => process.exit(2));`);

    const p1 = createEchoPool({ opts: {}, log: () => {}, bin: binClean });
    const s1 = p1.openSession({ cwd: dir });
    const r1 = await s1.send("go");
    assert.equal(r1.ok, false);
    assert.equal(r1.cleanExit, true);
    assert.equal(isTransientTurnError(r1), true);
    await p1.close();

    const p2 = createEchoPool({ opts: {}, log: () => {}, bin: binFail });
    const s2 = p2.openSession({ cwd: dir });
    const r2 = await s2.send("go");
    assert.equal(r2.ok, false);
    assert.equal(r2.cleanExit, false);
    assert.equal(isTransientTurnError(r2), false);
    await p2.close();
  });

  it("marks resumeFailed when runtime returns a mismatched sessionId", async () => {
    const dir = makeTempDir();
    const events = [];
    const bin = makeFakeCli(
      dir,
      "mismatch.mjs",
      `
      process.stdin.once("data", () => {
        console.log(JSON.stringify({ type: "done", sessionId: "other-id", result: "hi" }));
      });
      `,
    );
    const pool = createEchoPool({ opts: {}, log: () => {}, bin, onEvent: (e) => events.push(e) });
    const session = pool.openSession({ cwd: dir, sessionId: "expected-id" });
    assert.equal(session.resumeId, "expected-id", "handle exposes the requested resumeId before send");
    assert.equal(session.resumeMismatch, false);
    const res = await session.send("go");
    assert.equal(res.resumeFailed, true);
    assert.equal(res.resumeMismatch, true);
    assert.equal(res.resumeRejected, RESUME_REJECTED.REJECTED);
    assert.equal(res.sessionId, "other-id");
    assert.equal(session.resumeId, "expected-id", "handle preserves original resumeId after mismatch");
    assert.equal(session.resumeMismatch, true, "handle exposes resumeMismatch=true after mismatch");
    assert.equal(
      events.filter((e) => e.type === "session_id").length,
      0,
      "mismatch must not emit session_id pin event for the mismatched new id",
    );
    await pool.close();
  });

  it("emits early session_id event, counts toolsObserved per turn, and reports tri-state resumeRejected", async () => {
    const dir = makeTempDir();
    const events = [];
    const bin = makeFakeCli(
      dir,
      "bm09-harness.mjs",
      `
      import readline from "node:readline";
      const rl = readline.createInterface({ input: process.stdin });
      rl.on("line", (line) => {
        const { prompt } = JSON.parse(line);
        if (prompt === "with-tools") {
          console.log(JSON.stringify({ type: "tool_start", sessionId: "early-sid-1", id: "t-1", obs: { kind: "file-read", path: "/skills/a/SKILL.md" } }));
          console.log(JSON.stringify({ type: "tool_end", id: "t-1", ok: true }));
          console.log(JSON.stringify({ type: "done", result: "ran-tool" }));
          return;
        }
        if (prompt === "no-tools") {
          console.log(JSON.stringify({ type: "done", result: "clean" }));
          return;
        }
        if (prompt === "crash-1") {
          process.exit(1);
        }
        if (prompt === "crash-0") {
          process.exit(0);
        }
      });
      `,
    );

    const pool = createEchoPool({ opts: {}, log: () => {}, bin, onEvent: (e) => events.push(e) });
    const s = pool.openSession({ cwd: dir });
    const r1 = await s.send("with-tools");
    assert.equal(r1.ok, true);
    assert.equal(r1.toolsObserved, 1);
    assert.equal(r1.resumeRejected, RESUME_REJECTED.NOT_REJECTED);
    const sidEvents = events.filter((e) => e.type === "session_id");
    assert.equal(sidEvents.length, 1, "learnSessionId emits session_id immediately on first id");
    assert.equal(sidEvents[0].sessionId, "early-sid-1");

    const r2 = await s.send("no-tools");
    assert.equal(r2.ok, true);
    assert.equal(r2.toolsObserved, 0, "toolsObserved resets to 0 on next turn");
    await pool.close();

    // Opaque non-zero exit on resume -> fail-closed unknown (not rejected, not not_rejected).
    const pUnknown = createEchoPool({ opts: {}, log: () => {}, bin });
    const sUnknown = pUnknown.openSession({ cwd: dir, sessionId: "sid-resumed" });
    const rUnknown = await sUnknown.send("crash-1");
    assert.equal(rUnknown.ok, false);
    assert.equal(rUnknown.resumeFailed, true);
    assert.equal(rUnknown.resumeRejected, RESUME_REJECTED.UNKNOWN);
    assert.equal(rUnknown.toolsObserved, 0);
    await pUnknown.close();

    // Clean exit on resume -> checked not_rejected.
    const pClean = createEchoPool({ opts: {}, log: () => {}, bin });
    const sClean = pClean.openSession({ cwd: dir, sessionId: "sid-resumed" });
    const rClean = await sClean.send("crash-0");
    assert.equal(rClean.ok, false);
    assert.equal(rClean.cleanExit, true);
    assert.equal(rClean.resumeRejected, RESUME_REJECTED.NOT_REJECTED);
    await pClean.close();
  });
});

describe("createJsonRpcAdapter — per-agent server pooling, handshake, error.code, and cleanExit", () => {
  const createRpcPool = createJsonRpcAdapter({
    actorKind: "rpc-mock",
    defaultBin: "rpc-mock",
    exitLabel: "rpc-mock server",
    serverArgs: () => [],
    async handshake(rpc) {
      const res = await rpc.requestRaw("initialize", {});
      return { runtimeVersion: res.version ?? null };
    },
    onServerRequest: () => ({ approved: true }),
    routeKey: (_method, params) => params?.sid,
    async open({ cwd, sessionId }, ctx) {
      const res = await ctx.rpc.request("open", { cwd, sessionId });
      ctx.setRouteId(res.sid);
      ctx.learnSessionId(res.sid, { strict: true });
      ctx.emit({ type: "init", cwd, runtimeVersion: ctx.serverMeta.runtimeVersion });
    },
    send(prompt, ctx) {
      ctx.rpc
        .request("prompt", { sid: ctx.sessionId, prompt })
        .then((res) => ctx.finish({ ok: true, terminal: true, result: res.text }))
        .catch((err) => ctx.finish({ ok: false, error: err.message, cleanExit: err.cleanExit }));
    },
    onNotification() {},
  });

  it("reuses one server per TASKCTL_AGENT, isolates distinct agents, and propagates cleanExit on server exit", async () => {
    const dir = makeTempDir();
    const bin = makeFakeCli(
      dir,
      "fake-rpc.mjs",
      `
      import readline from "node:readline";
      const rl = readline.createInterface({ input: process.stdin });
      let seq = 1;
      rl.on("line", (line) => {
        const msg = JSON.parse(line);
        if (msg.method === "initialize") {
          console.log(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { version: "9.9.9" } }));
        } else if (msg.method === "open") {
          console.log(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { sid: "sid-" + (seq++) } }));
        } else if (msg.method === "prompt") {
          if (msg.params.prompt === "exit-clean") {
            process.exit(0);
          }
          console.log(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { text: process.env.TASKCTL_AGENT + ":" + process.pid } }));
        }
      });
      `,
    );

    const pool = createRpcPool({ opts: {}, log: () => {}, bin });
    const a1 = pool.openSession({ cwd: dir, agentEnv: { TASKCTL_AGENT: "linus" } });
    const a2 = pool.openSession({ cwd: dir, agentEnv: { TASKCTL_AGENT: "linus" } });
    const b1 = pool.openSession({ cwd: dir, agentEnv: { TASKCTL_AGENT: "turing" } });

    const rA1 = await a1.send("hi");
    const rA2 = await a2.send("hi");
    const rB1 = await b1.send("hi");

    assert.equal(rA1.ok, true);
    assert.equal(rA1.result, rA2.result, "same agent shares one server process");
    assert.notEqual(rA1.result, rB1.result, "distinct agents get isolated server processes");

    const crash = await b1.send("exit-clean");
    assert.equal(crash.ok, false);
    assert.equal(crash.cleanExit, true);
    assert.equal(isTransientTurnError(crash), true);

    await pool.close();
  });

  it("canonicalizes agentEnv into order-independent, lane-safe server pool keys", () => {
    assert.equal(agentEnvKey(undefined), "");
    assert.equal(agentEnvKey(null), "");
    assert.equal(agentEnvKey({}), "");
    assert.equal(agentEnvKey({ TASKCTL_AGENT: "", TASKCTL_LANE: undefined }), "");
    assert.notEqual(agentEnvKey({ TASKCTL_LANE: "director" }), "");
    assert.notEqual(
      agentEnvKey({ TASKCTL_LANE: "director" }),
      agentEnvKey({ TASKCTL_AGENT: "director" }),
    );
    assert.equal(
      agentEnvKey({ TASKCTL_AGENT: "Linus", TASKCTL_LANE: "director" }),
      agentEnvKey({ TASKCTL_LANE: "director", TASKCTL_AGENT: "Linus" }),
    );
    assert.notEqual(
      agentEnvKey({ A: "1=2", B: "3" }),
      agentEnvKey({ A: "1", "2,B": "3" }),
    );
  });

  it("isolates unpinned and TASKCTL_LANE=director servers in both open orders", async () => {
    const dir = makeTempDir();
    const bin = makeFakeCli(
      dir,
      "fake-rpc-lane.mjs",
      `
      import readline from "node:readline";
      const rl = readline.createInterface({ input: process.stdin });
      let seq = 1;
      rl.on("line", (line) => {
        const msg = JSON.parse(line);
        if (msg.method === "initialize") {
          console.log(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { version: "1.0.0" } }));
        } else if (msg.method === "open") {
          console.log(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { sid: "sid-" + (seq++) } }));
        } else if (msg.method === "prompt") {
          console.log(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { text: JSON.stringify({ pid: process.pid, lane: process.env.TASKCTL_LANE ?? null }) } }));
        }
      });
      `,
    );

    const baseEnv = { ...process.env };
    delete baseEnv.TASKCTL_AGENT;
    delete baseEnv.TASKCTL_LANE;

    // Order 1: unpinned first, then director
    const pool1 = createRpcPool({ opts: {}, log: () => {}, bin, env: baseEnv });
    const w1 = pool1.openSession({ cwd: dir });
    const d1 = pool1.openSession({ cwd: dir, agentEnv: { TASKCTL_LANE: "director" } });
    const rW1 = JSON.parse((await w1.send("hi")).result);
    const rD1 = JSON.parse((await d1.send("hi")).result);
    assert.equal(rW1.lane, null);
    assert.equal(rD1.lane, "director");
    assert.notEqual(rW1.pid, rD1.pid);
    await pool1.close();

    // Order 2: director first, then unpinned
    const pool2 = createRpcPool({ opts: {}, log: () => {}, bin, env: baseEnv });
    const d2 = pool2.openSession({ cwd: dir, agentEnv: { TASKCTL_LANE: "director" } });
    const w2 = pool2.openSession({ cwd: dir });
    const rD2 = JSON.parse((await d2.send("hi")).result);
    const rW2 = JSON.parse((await w2.send("hi")).result);
    assert.equal(rD2.lane, "director");
    assert.equal(rW2.lane, null);
    assert.notEqual(rD2.pid, rW2.pid);
    await pool2.close();
  });
});

describe("semantic turn watchdog integration (BM-10) — per-session & JSON-RPC", () => {
  const createWatchdogPerSessionPool = createPerSessionAdapter({
    actorKind: "wd-echo",
    defaultBin: "wd-echo",
    args: () => [],
    send(prompt, ctx) {
      ctx.writeJson({ prompt });
    },
    onLine(msg, ctx) {
      if (msg.sessionId) ctx.learnSessionId(msg.sessionId);
      if (msg.type === "progress") {
        ctx.activity("chunk");
        return;
      }
      if (msg.type === "tool_start") {
        ctx.toolStart(msg.id, msg.name);
        return;
      }
      if (msg.type === "tool_end") {
        ctx.toolEnd(msg.id);
        return;
      }
      if (msg.type === "terminal_seen") {
        ctx.observeTerminal();
        return;
      }
      if (msg.type === "done") {
        ctx.finish({ ok: true, terminal: true, result: msg.result });
      }
    },
  });

  const createWatchdogRpcPool = createJsonRpcAdapter({
    actorKind: "wd-rpc",
    defaultBin: "wd-rpc",
    exitLabel: "wd-rpc server",
    serverArgs: () => [],
    async handshake(rpc) {
      await rpc.requestRaw("initialize", {});
      return {};
    },
    onServerRequest: () => ({}),
    routeKey: (_method, params) => params?.sid,
    async open({ cwd }, ctx) {
      const res = await ctx.rpc.request("open", { cwd });
      ctx.setRouteId(res.sid);
      ctx.learnSessionId(res.sid, { strict: true });
    },
    send(prompt, ctx) {
      return ctx.rpc.request("prompt", { sid: ctx.sessionId, prompt }).then((res) => {
        if (res?.deferred === true) return;
        ctx.observeTerminal();
        ctx.finish({ ok: true, terminal: true, result: res?.text ?? "" });
      });
    },
    onNotification(method, params, ctx) {
      if (method === "tool/start") ctx.toolStart(params.id, params.name);
      else if (method === "tool/end") ctx.toolEnd(params.id);
      else if (method === "turn/terminal_observed") ctx.observeTerminal();
      else if (method === "turn/done") ctx.finish({ ok: true, terminal: true, result: params.text });
      else ctx.activity(method);
    },
  });

  it("suppresses idle budget while a tool call is in flight, converges hung tools and true idle hangs, and exempts TerminalObserved", async () => {
    const dir = makeTempDir();
    const bin = makeFakeCli(
      dir,
      "fake-wd-per-session.mjs",
      `
      import readline from "node:readline";
      const rl = readline.createInterface({ input: process.stdin });
      let interrupted = false;
      process.on("SIGINT", () => { interrupted = true; });
      rl.on("line", (line) => {
        const { prompt } = JSON.parse(line);
        if (prompt === "warmup") {
          console.log(JSON.stringify({ type: "done", sessionId: "s-wd", result: "ready" }));
          return;
        }
        if (prompt === "long-tool") {
          console.log(JSON.stringify({ type: "tool_start", id: "t-1", name: "Bash" }));
          setTimeout(() => {
            console.log(JSON.stringify({ type: "tool_end", id: "t-1" }));
            console.log(JSON.stringify({ type: "done", sessionId: "s-wd", result: "tool-ok" }));
          }, 260);
          return;
        }
        if (prompt === "hung-tool") {
          console.log(JSON.stringify({ type: "tool_start", id: "t-hang", name: "Bash" }));
          return;
        }
        if (prompt === "steady-progress") {
          let n = 0;
          const iv = setInterval(() => {
            n += 1;
            console.log(JSON.stringify({ type: "progress", n }));
            if (n >= 6) {
              clearInterval(iv);
              console.log(JSON.stringify({ type: "done", sessionId: "s-wd", result: "no-wall-clock" }));
            }
          }, 50);
          return;
        }
        if (prompt === "terminal-then-slow-settle") {
          interrupted = false;
          console.log(JSON.stringify({ type: "terminal_seen" }));
          setTimeout(() => {
            console.log(JSON.stringify({ type: "done", sessionId: "s-wd", result: interrupted ? "was-interrupted" : "terminal-exempt" }));
          }, 260);
          return;
        }
        if (prompt === "true-hang") {
          return;
        }
      });
      `,
    );

    const pool = createWatchdogPerSessionPool({ opts: {}, log: () => {}, bin });
    try {
      const session = pool.openSession({ cwd: dir });
      // Wait for child Node startup before testing tight sub-second watchdog windows.
      assert.equal((await session.send("warmup")).ok, true);

      // 1. Tool in flight outlives idleTimeoutMs (120ms) without timing out; finishes cleanly within toolTimeoutMs (800ms).
      const toolOk = await session.send("long-tool", {
        idleTimeoutMs: 120,
        toolTimeoutMs: 800,
        watchdogTickMs: 20,
      });
      assert.equal(toolOk.ok, true, toolOk.error);
      assert.equal(toolOk.result, "tool-ok");

      // 2. Continuous semantic progress outlives idleTimeoutMs (no default wall clock).
      const steady = await session.send("steady-progress", {
        idleTimeoutMs: 140,
        toolTimeoutMs: 800,
        watchdogTickMs: 20,
      });
      assert.equal(steady.ok, true, steady.error);
      assert.equal(steady.result, "no-wall-clock");

      // 3. TerminalObserved exempts the turn from idle hang even when final settle arrives >2x idleTimeoutMs later.
      const exempt = await session.send("terminal-then-slow-settle", {
        idleTimeoutMs: 120,
        toolTimeoutMs: 800,
        watchdogTickMs: 20,
      });
      assert.equal(exempt.ok, true, exempt.error);
      assert.equal(exempt.result, "terminal-exempt");

      // 4. True idle hang converges after idleTimeoutMs as retryable TURN_TIMEOUT.
      const idleHang = await session.send("true-hang", {
        idleTimeoutMs: 120,
        toolTimeoutMs: 800,
        watchdogTickMs: 20,
      });
      assert.equal(idleHang.ok, false);
      assert.equal(idleHang.timedOut, true);
      assert.equal(idleHang.timeoutKind, "idle");
      assert.equal(classifyTurnError(idleHang), FAILURE_REASON.TURN_TIMEOUT);

      // 5. Hung tool converges after toolTimeoutMs (not idleTimeoutMs).
      const started = Date.now();
      const toolHang = await session.send("hung-tool", {
        idleTimeoutMs: 80,
        toolTimeoutMs: 260,
        watchdogTickMs: 20,
      });
      const elapsed = Date.now() - started;
      assert.equal(toolHang.ok, false);
      assert.equal(toolHang.timedOut, true);
      assert.equal(toolHang.timeoutKind, "tool");
      assert.ok(elapsed >= 200, `hung tool waited for tool budget (~260ms), not idle (80ms); got ${elapsed}ms`);
      assert.equal(classifyTurnError(toolHang), FAILURE_REASON.TURN_TIMEOUT);
    } finally {
      await pool.close();
    }
  });

  it("applies the same tool-aware and TerminalObserved semantics on JSON-RPC adapters", async () => {
    const dir = makeTempDir();
    const bin = makeFakeCli(
      dir,
      "fake-wd-rpc.mjs",
      `
      import readline from "node:readline";
      const rl = readline.createInterface({ input: process.stdin });
      let seq = 1;
      rl.on("line", (line) => {
        const msg = JSON.parse(line);
        if (msg.method === "initialize") {
          console.log(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: {} }));
        } else if (msg.method === "open") {
          console.log(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { sid: "rpc-" + (seq++) } }));
        } else if (msg.method === "prompt") {
          const { sid, prompt } = msg.params;
          console.log(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { deferred: true } }));
          if (prompt === "long-tool") {
            console.log(JSON.stringify({ jsonrpc: "2.0", method: "tool/start", params: { sid, id: "rpc-t1", name: "exec" } }));
            setTimeout(() => {
              console.log(JSON.stringify({ jsonrpc: "2.0", method: "tool/end", params: { sid, id: "rpc-t1" } }));
              console.log(JSON.stringify({ jsonrpc: "2.0", method: "turn/done", params: { sid, text: "rpc-tool-ok" } }));
            }, 220);
          } else if (prompt === "terminal-exempt") {
            console.log(JSON.stringify({ jsonrpc: "2.0", method: "turn/terminal_observed", params: { sid } }));
            setTimeout(() => {
              console.log(JSON.stringify({ jsonrpc: "2.0", method: "turn/done", params: { sid, text: "rpc-exempt-ok" } }));
            }, 220);
          }
          // "true-hang" sends nothing further.
        }
      });
      `,
    );

    const pool = createWatchdogRpcPool({ opts: {}, log: () => {}, bin });
    try {
      const session = pool.openSession({ cwd: dir });

      const toolOk = await session.send("long-tool", {
        idleTimeoutMs: 90,
        toolTimeoutMs: 600,
        watchdogTickMs: 20,
      });
      assert.equal(toolOk.ok, true, toolOk.error);
      assert.equal(toolOk.result, "rpc-tool-ok");

      const exempt = await session.send("terminal-exempt", {
        idleTimeoutMs: 90,
        toolTimeoutMs: 600,
        watchdogTickMs: 20,
      });
      assert.equal(exempt.ok, true, exempt.error);
      assert.equal(exempt.result, "rpc-exempt-ok");

      const hang = await session.send("true-hang", {
        idleTimeoutMs: 90,
        toolTimeoutMs: 600,
        watchdogTickMs: 20,
      });
      assert.equal(hang.ok, false);
      assert.equal(hang.timedOut, true);
      assert.equal(hang.timeoutKind, "idle");
    } finally {
      await pool.close();
    }
  });

  it("escalates to SIGTERM after watchdog timeout when a per-session child ignores SIGINT (BM-10)", async () => {
    const dir = makeTempDir();
    const bin = makeFakeCli(
      dir,
      "fake-sigint-ignore.mjs",
      `
      import readline from "node:readline";
      const rl = readline.createInterface({ input: process.stdin });
      process.on("SIGINT", () => {});
      rl.on("line", (line) => {
        const { prompt } = JSON.parse(line);
        if (prompt === "warmup") {
          console.log(JSON.stringify({ type: "done", sessionId: "s-sig", result: "ready" }));
        }
        // "hang" intentionally emits nothing and ignores SIGINT.
      });
      `,
    );

    const createSigPool = createPerSessionAdapter({
      actorKind: "test-wd-sig",
      defaultBin: "node",
      args: () => [],
      interrupt: interruptWithSignal,
      send(prompt, ctx) {
        ctx.writeJson({ prompt });
      },
      onLine(event, ctx) {
        if (event.type === "done") {
          ctx.observeTerminal();
          ctx.finish({ ok: true, terminal: true, result: event.result });
        }
      },
    });

    const pool = createSigPool({ opts: { interruptGraceMs: 120 }, log: () => {}, bin });
    try {
      const session = pool.openSession({ cwd: dir });
      assert.equal((await session.send("warmup")).ok, true);
      const pid = session.pid;
      assert.equal(typeof pid, "number");

      const hang = await session.send("hang", {
        idleTimeoutMs: 90,
        toolTimeoutMs: 600,
        watchdogTickMs: 20,
      });
      assert.equal(hang.ok, false);
      assert.equal(hang.timedOut, true);
      assert.equal(hang.timeoutKind, "idle");

      // Wait for SIGINT -> grace -> SIGTERM escalation to terminate the hung child.
      const deadline = Date.now() + 2000;
      while (!session.closed && Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 25));
      }
      assert.equal(session.closed, true, "hung child ignoring SIGINT must be terminated via SIGTERM");
      let alive = true;
      try {
        process.kill(pid, 0);
      } catch {
        alive = false;
      }
      assert.equal(alive, false, "child process pid must no longer be alive");
    } finally {
      await pool.close();
    }
  });

  it("ignores late send() promise rejections from a timed-out turn so the next turn is not hijacked (BM-10)", async () => {
    const dir = makeTempDir();
    const bin = makeFakeCli(
      dir,
      "fake-late-reject-rpc.mjs",
      `
      import readline from "node:readline";
      const rl = readline.createInterface({ input: process.stdin });
      let seq = 1;
      rl.on("line", (line) => {
        const msg = JSON.parse(line);
        if (msg.method === "initialize") {
          console.log(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: {} }));
        } else if (msg.method === "open") {
          console.log(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { sid: "rpc-late-" + (seq++) } }));
        } else if (msg.method === "prompt") {
          const { prompt } = msg.params;
          if (prompt === "turn1-late-error") {
            setTimeout(() => {
              console.log(JSON.stringify({ jsonrpc: "2.0", id: msg.id, error: { code: -32000, message: "late turn1 cancelled" } }));
            }, 220);
          } else if (prompt === "turn2-ok") {
            setTimeout(() => {
              console.log(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { text: "turn2-clean" } }));
            }, 260);
          }
        }
      });
      `,
    );

    const pool = createWatchdogRpcPool({ opts: {}, log: () => {}, bin });
    try {
      const session = pool.openSession({ cwd: dir });
      const t1 = await session.send("turn1-late-error", {
        idleTimeoutMs: 90,
        toolTimeoutMs: 600,
        watchdogTickMs: 20,
      });
      assert.equal(t1.ok, false);
      assert.equal(t1.timedOut, true);
      assert.equal(t1.timeoutKind, "idle");

      // Turn 2 runs while Turn 1's delayed RPC error arrives mid-flight.
      const t2 = await session.send("turn2-ok", {
        idleTimeoutMs: 800,
        toolTimeoutMs: 1200,
        watchdogTickMs: 20,
      });
      assert.equal(t2.ok, true, `turn 2 must not be killed by late turn 1 error: ${t2.error}`);
      assert.equal(t2.result, "turn2-clean");
    } finally {
      await pool.close();
    }
  });
});

describe("BM-09 + BM-11 resumeVerdict / resumeRejected consistency in kind-session", () => {
  const createCapRpcPool = createJsonRpcAdapter({
    actorKind: "cap-rpc",
    defaultBin: "cap-rpc",
    serverArgs: () => [],
    capabilities: {
      terminalObserved: true,
      resumeRejected: true,
    },
    async handshake({ requestRaw }) {
      await requestRaw("initialize", {});
    },
    routeKey: (_m, p) => p?.sid,
    async open({ cwd, sessionId: resumeId }, ctx) {
      let res;
      try {
        res = await ctx.rpc.request(resumeId === null ? "open" : "resume", { cwd, sessionId: resumeId });
      } catch (err) {
        if (resumeId !== null && err?.fromServer === true && err?.rpcMethod === "resume") {
          ctx.recordResumeVerdict(RESUME_VERDICT.REJECTED, "resume_rpc_rejected");
        }
        throw err;
      }
      ctx.setRouteId(res.sid);
      ctx.learnSessionId(res.sid, { strict: true });
      if (resumeId !== null) {
        ctx.recordResumeVerdict(RESUME_VERDICT.NOT_REJECTED, "resume_confirmed");
      }
      return { ok: true };
    },
    send(prompt, ctx) {
      return ctx.rpc
        .request("prompt", { sid: ctx.sessionId, prompt })
        .then((res) => ctx.finish({ ok: true, terminal: true, result: res.text }));
    },
    onNotification() {},
  });

  it("folds checked BM-11 rejected and not_rejected verdicts into outcome.resumeRejected", async () => {
    const dir = makeTempDir();
    const bin = makeFakeCli(
      dir,
      "fake-cap-rpc.mjs",
      `
      import readline from "node:readline";
      const rl = readline.createInterface({ input: process.stdin });
      rl.on("line", (line) => {
        const msg = JSON.parse(line);
        if (msg.method === "initialize") {
          console.log(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: {} }));
        } else if (msg.method === "resume") {
          if (msg.params.sessionId === "dead-sid") {
            console.log(JSON.stringify({ jsonrpc: "2.0", id: msg.id, error: { code: -32000, message: "session not found" } }));
            return;
          }
          console.log(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { sid: msg.params.sessionId } }));
        } else if (msg.method === "prompt") {
          if (msg.params.prompt === "CRASH_AFTER_CONFIRM") {
            process.exit(1);
          }
          console.log(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { text: "ok" } }));
        }
      });
      `,
    );

    const pool = createCapRpcPool({ opts: {}, log: () => {}, bin });
    try {
      // 1. Server JSON-RPC resume rejection -> both resumeVerdict and resumeRejected are "rejected".
      const rejectedHandle = pool.openSession({ cwd: dir, sessionId: "dead-sid" });
      const rejectedOut = await rejectedHandle.send("hello");
      assert.equal(rejectedOut.ok, false);
      assert.equal(rejectedOut.resumeVerdict, RESUME_VERDICT.REJECTED);
      assert.equal(rejectedOut.resumeRejected, RESUME_REJECTED.REJECTED);
      assert.equal(rejectedOut.toolsObserved, 0);

      // 2. Confirmed resume followed by mid-turn crash -> both resumeVerdict and resumeRejected are "not_rejected".
      const confirmedHandle = pool.openSession({ cwd: dir, sessionId: "healthy-sid" });
      const crashedOut = await confirmedHandle.send("CRASH_AFTER_CONFIRM");
      assert.equal(crashedOut.ok, false);
      assert.equal(crashedOut.resumeVerdict, RESUME_VERDICT.NOT_REJECTED);
      assert.equal(crashedOut.resumeRejected, RESUME_REJECTED.NOT_REJECTED);
    } finally {
      await pool.close();
    }
  });
});

describe("cross-platform spawn preparation (Windows .cmd/.bat)", () => {
  it("leaves POSIX spawn commands untouched", () => {
    const spec = prepareSpawn("claude", ["--print"], { platform: "linux" });
    assert.deepEqual(spec, { command: "claude", args: ["--print"], options: {} });
  });

  it("unwraps npm .cmd shims to invoke node directly so multi-line prompts survive on win32", () => {
    const cmdPath = "C:\\Users\\tester\\AppData\\Roaming\\npm\\claude.cmd";
    const jsPath = "C:\\Users\\tester\\AppData\\Roaming\\npm\\node_modules\\@anthropic-ai\\claude-code\\cli.js";
    const npmShim = [
      "@ECHO off",
      'endLocal & goto #_undefined_# 2>NUL || title %COMSPEC% & "%_prog%"  "%dp0%\\node_modules\\@anthropic-ai\\claude-code\\cli.js" %*',
    ].join("\r\n");

    const extracted = extractNpmCmdTarget(cmdPath, {
      platform: "win32",
      readFile: () => npmShim,
      exists: (p) => p === jsPath,
    });
    assert.equal(extracted, jsPath);

    const spec = prepareSpawn("claude", ["--append-system-prompt", "line1\nline2"], {
      platform: "win32",
      env: { Path: "C:\\Users\\tester\\AppData\\Roaming\\npm" },
      nodeExecPath: "C:\\Program Files\\nodejs\\node.exe",
      resolveBin: () => cmdPath,
      readFile: () => npmShim,
      exists: (p) => p === jsPath,
    });
    assert.equal(spec.command, "C:\\Program Files\\nodejs\\node.exe");
    assert.deepEqual(spec.args, [jsPath, "--append-system-prompt", "line1\nline2"]);
    assert.deepEqual(spec.options, { windowsHide: true });
  });

  it("falls back to safe ComSpec /d /s /c with BatBadBut double-escaping for generic .bat/.cmd wrappers on win32", () => {
    const spec = prepareSpawn("custom", ["--flag", "a & b", 'a"&calc.exe"'], {
      platform: "win32",
      env: { ComSpec: "C:\\Windows\\System32\\cmd.exe" },
      resolveBin: () => "C:\\tools\\custom.bat",
      readFile: () => "@echo off\r\nmytool.exe %*\r\n",
      exists: () => false,
    });
    assert.equal(spec.command, "C:\\Windows\\System32\\cmd.exe");
    assert.deepEqual(spec.args.slice(0, 3), ["/d", "/s", "/c"]);
    assert.match(spec.args[3], /"C:\\tools\\custom\.bat"/);
    assert.match(spec.args[3], /\^\^\^"a \^\^\^& b\^\^\^"/);
    assert.match(spec.args[3], /\^\^\^"a\\\^\^\^"\^\^\^&calc\.exe\\\^\^\^"\^\^\^"/);
    assert.deepEqual(spec.options, { windowsVerbatimArguments: true, windowsHide: true });
  });

  it("spawns resolved .exe binaries directly with windowsHide: true on win32", () => {
    const spec = prepareSpawn("codex", ["app-server"], {
      platform: "win32",
      resolveBin: () => "C:\\Program Files\\Codex\\codex.exe",
    });
    assert.equal(spec.command, "C:\\Program Files\\Codex\\codex.exe");
    assert.deepEqual(spec.args, ["app-server"]);
    assert.deepEqual(spec.options, { windowsHide: true });
  });

  it("interruptWithSignal on win32 closes stdin first and waits for exit after escalation", async () => {
    // Cooperative child exits cleanly on stdin EOF without requiring force-kill.
    const cooperativeCalls = [];
    const cooperativeCtx = {
      closed: false,
      exited: false,
      inFlight: true,
      endStdin() {
        cooperativeCalls.push("endStdin");
        setTimeout(() => {
          cooperativeCtx.inFlight = false;
          cooperativeCtx.exited = true;
        }, 15);
      },
      kill(sig) {
        cooperativeCalls.push(`kill:${sig}`);
      },
    };
    await interruptWithSignal(cooperativeCtx, { platform: "win32", graceMs: 150 });
    assert.deepEqual(cooperativeCalls, ["endStdin"]);
    assert.equal(cooperativeCtx.exited, true);

    // Uncooperative child ignores stdin EOF -> escalates to SIGTERM and waits for exit before resolving.
    const hungCalls = [];
    const hungCtx = {
      closed: false,
      exited: false,
      inFlight: true,
      endStdin() {
        hungCalls.push("endStdin");
      },
      kill(sig) {
        hungCalls.push(`kill:${sig}`);
        setTimeout(() => {
          hungCtx.exited = true;
          hungCtx.closed = true;
        }, 30);
      },
    };
    await interruptWithSignal(hungCtx, { platform: "win32", graceMs: 30, exitWaitMs: 300 });
    assert.deepEqual(hungCalls, ["endStdin", "kill:SIGTERM"]);
    assert.equal(hungCtx.exited, true, "interruptWithSignal must wait for child exit after win32 kill");
  });
});

describe("TP-0799 — close(), spec.closeSession, and pool.close() SIGKILL escalation and exit verification", () => {
  function isPidAlive(pid) {
    if (!Number.isInteger(pid) || pid <= 1) return false;
    try {
      process.kill(pid, 0);
      return true;
    } catch (err) {
      return err?.code === "EPERM";
    }
  }

  it("per-session close() escalates endStdin -> SIGTERM -> SIGKILL when child ignores SIGTERM", async (t) => {
    if (skipOnWindows(t, "Windows lacks cooperative SIGTERM trapping")) return;
    const dir = makeTempDir();
    const logs = [];
    const bin = makeFakeCli(
      dir,
      "ignore-sigterm-per-session.mjs",
      `
      import readline from "node:readline";
      process.on("SIGTERM", () => {});
      process.on("SIGINT", () => {});
      const rl = readline.createInterface({ input: process.stdin });
      rl.on("line", () => {
        console.log(JSON.stringify({ type: "done", sessionId: "s-stubborn", result: "ready" }));
      });
      setInterval(() => {}, 1000);
      `,
    );
    const createStubbornPool = createPerSessionAdapter({
      actorKind: "stubborn",
      defaultBin: "stubborn",
      args: () => [],
      send(prompt, ctx) {
        ctx.writeJson({ prompt });
      },
      onLine(msg, ctx) {
        if (msg.sessionId) ctx.learnSessionId(msg.sessionId);
        if (msg.type === "done") ctx.finish({ ok: true, terminal: true, result: msg.result });
      },
    });

    const pool = createStubbornPool({
      opts: { closeStdinGraceMs: 40, closeTermGraceMs: 60, closeKillGraceMs: 1000 },
      log: (line, meta) => logs.push({ line, meta }),
      bin,
    });
    const session = pool.openSession({ cwd: dir });
    const turn = await session.send("hi");
    assert.equal(turn.ok, true);
    const pid = session.pid;
    assert.ok(Number.isInteger(pid) && pid > 1);

    const closed = await session.close();
    assert.equal(closed.method, "sigkill");
    assert.equal(session.exited, true);
    assert.equal(isPidAlive(pid), false, "SIGTERM-ignoring child must be dead after SIGKILL");
    assert.ok(logs.some((e) => e.meta?.level === "warn" && e.meta?.event === "session_close_sigterm"));
    assert.ok(logs.some((e) => e.meta?.level === "warn" && e.meta?.event === "session_close_sigkill"));
  });

  it("spec.closeSession calling markClosed() before SIGTERM still verifies real OS exit and escalates to SIGKILL", async (t) => {
    if (skipOnWindows(t, "Windows lacks cooperative SIGTERM trapping")) return;
    const dir = makeTempDir();
    const logs = [];
    const bin = makeFakeCli(
      dir,
      "ignore-sigterm-pi-like.mjs",
      `
      import readline from "node:readline";
      process.on("SIGTERM", () => {});
      const rl = readline.createInterface({ input: process.stdin });
      rl.on("line", () => {
        console.log(JSON.stringify({ type: "done", result: "ok" }));
      });
      setInterval(() => {}, 1000);
      `,
    );
    const createHookPool = createPerSessionAdapter({
      actorKind: "pi-like",
      defaultBin: "pi-like",
      args: () => [],
      send(prompt, ctx) {
        ctx.writeJson({ prompt });
      },
      onLine(msg, ctx) {
        if (msg.type === "done") ctx.finish({ ok: true, terminal: true, result: msg.result });
      },
      async closeSession(ctx) {
        // Mirrors pi.mjs: logical markClosed() happens before kill("SIGTERM").
        ctx.markClosed({ error: "session is closed", resumeFailed: false });
        ctx.endStdin();
        ctx.kill("SIGTERM");
      },
    });

    const pool = createHookPool({
      opts: { closeStdinGraceMs: 40, closeTermGraceMs: 60, closeKillGraceMs: 1000 },
      log: (line, meta) => logs.push({ line, meta }),
      bin,
    });
    const session = pool.openSession({ cwd: dir });
    assert.equal((await session.send("ping")).ok, true);
    const pid = session.pid;

    const closed = await session.close();
    assert.equal(closed.method, "sigkill");
    assert.equal(session.exited, true);
    assert.equal(isPidAlive(pid), false, "spec.closeSession must not skip real exit check / SIGKILL");
    assert.ok(logs.some((e) => e.meta?.event === "session_close_sigkill"));
  });

  it("pool.close() escalates to SIGKILL on both per-session and JSON-RPC servers that ignore SIGTERM", async (t) => {
    if (skipOnWindows(t, "Windows lacks cooperative SIGTERM trapping")) return;
    const dir = makeTempDir();
    const rpcBin = makeFakeCli(
      dir,
      "ignore-sigterm-rpc-server.mjs",
      `
      import readline from "node:readline";
      process.on("SIGTERM", () => {});
      const rl = readline.createInterface({ input: process.stdin });
      rl.on("line", (line) => {
        const msg = JSON.parse(line);
        if (msg.method === "initialize") {
          console.log(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: {} }));
        } else if (msg.method === "open") {
          console.log(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { sid: "rpc-1" } }));
        } else if (msg.method === "prompt") {
          console.log(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { text: "ok" } }));
        }
      });
      setInterval(() => {}, 1000);
      `,
    );
    const createStubbornRpcPool = createJsonRpcAdapter({
      actorKind: "stubborn-rpc",
      defaultBin: "stubborn-rpc",
      serverArgs: () => [],
      async handshake({ requestRaw }) {
        await requestRaw("initialize", {});
      },
      routeKey: (_m, p) => p?.sid,
      async open({ cwd }, ctx) {
        const res = await ctx.rpc.request("open", { cwd });
        ctx.setRouteId(res.sid);
        ctx.learnSessionId(res.sid);
        return { ok: true };
      },
      send(prompt, ctx) {
        return ctx.rpc
          .request("prompt", { sid: ctx.sessionId, prompt })
          .then((res) => ctx.finish({ ok: true, terminal: true, result: res.text }));
      },
      onNotification() {},
    });

    const logs = [];
    const pool = createStubbornRpcPool({
      opts: { closeStdinGraceMs: 40, closeTermGraceMs: 60, closeKillGraceMs: 1000 },
      log: (line, meta) => logs.push({ line, meta }),
      bin: rpcBin,
    });
    const session = pool.openSession({ cwd: dir });
    assert.equal((await session.send("hi")).ok, true);
    const serverPid = pool.pid;
    assert.ok(Number.isInteger(serverPid) && serverPid > 1);
    assert.deepEqual(pool.pids, [serverPid]);

    await pool.close();
    assert.equal(isPidAlive(serverPid), false, "JSON-RPC server ignoring SIGTERM must die via SIGKILL on pool.close()");
    assert.ok(logs.some((e) => e.meta?.event === "session_close_sigkill"));
  });

  it("logs error and throws DomainError(SESSION_CLOSE_FAILED) when child remains alive after SIGKILL", async () => {
    const signals = [];
    const logs = [];
    const unkillableProc = {
      pid: 999999,
      exited: false,
      sigtermSent: false,
      sigkillSent: false,
      endStdin() {
        signals.push("endStdin");
      },
      kill(sig) {
        signals.push(sig);
        if (sig === "SIGTERM") this.sigtermSent = true;
        if (sig === "SIGKILL") this.sigkillSent = true;
      },
    };

    await assert.rejects(
      () =>
        terminateChildProcess(unkillableProc, {
          label: "claude[/tmp]",
          log: (line, meta) => logs.push({ line, meta }),
          stdinGraceMs: 20,
          termGraceMs: 20,
          killGraceMs: 20,
        }),
      (err) => {
        assert.equal(isDomainError(err), true, "must throw a DomainError, never a bare Error");
        assert.equal(err.code, ERROR_CODE.SESSION_CLOSE_FAILED);
        assert.equal(err.details.pid, 999999);
        assert.equal(err.details.method, "leaked");
        return true;
      },
    );
    assert.deepEqual(signals, ["endStdin", "SIGTERM", "SIGKILL"]);
    assert.ok(logs.some((e) => e.meta?.level === "error" && e.meta?.event === "session_close_failed"));
  });

  it("createPerSessionAdapter close() marks closed and removes leaked handle from pool.pids/size even on SESSION_CLOSE_FAILED", async (t) => {
    if (skipOnWindows(t, "Windows lacks cooperative SIGTERM trapping")) return;
    const dir = makeTempDir();
    const bin = makeFakeCli(
      dir,
      "ignore-sigterm-fail-grace.mjs",
      `
      import readline from "node:readline";
      process.on("SIGTERM", () => {});
      const rl = readline.createInterface({ input: process.stdin });
      rl.on("line", () => {
        console.log(JSON.stringify({ type: "done", result: "ok" }));
      });
      setInterval(() => {}, 1000);
      `,
    );
    const createStubbornPool = createPerSessionAdapter({
      actorKind: "stubborn-leak",
      defaultBin: "stubborn-leak",
      args: () => [],
      send(prompt, ctx) {
        ctx.writeJson({ prompt });
      },
      onLine(msg, ctx) {
        if (msg.type === "done") ctx.finish({ ok: true, terminal: true, result: msg.result });
      },
    });
    const pool = createStubbornPool({
      // closeKillGraceMs=0 deterministically triggers SESSION_CLOSE_FAILED before libuv reaps SIGKILL exit.
      opts: { closeStdinGraceMs: 20, closeTermGraceMs: 20, closeKillGraceMs: 0 },
      log: () => {},
      bin,
    });
    const session = pool.openSession({ cwd: dir });
    assert.equal((await session.send("hi")).ok, true);
    const pid = session.pid;
    t.after(() => {
      try {
        if (pid) process.kill(pid, "SIGKILL");
      } catch {
        // Already exited.
      }
    });
    assert.deepEqual(pool.pids, [pid]);
    assert.equal(pool.size, 1);

    await assert.rejects(
      () => session.close(),
      (err) => isDomainError(err) && err.code === ERROR_CODE.SESSION_CLOSE_FAILED,
    );
    assert.equal(session.closed, true, "driver.markClosed() must still run in finally on SESSION_CLOSE_FAILED");
    assert.equal(pool.size, 0, "leaked handle must be removed from per-session pool sessions set");
    assert.deepEqual(pool.pids, [], "leaked pid must not remain in kindPool.pids and block scanOrphans()");
  });

  it("spec.closeSession throwing still executes terminateChildProcess (SIGKILL) on both per-session and JSON-RPC pools", async (t) => {
    if (skipOnWindows(t, "Windows lacks cooperative SIGTERM trapping")) return;
    const dir = makeTempDir();
    const logs = [];
    const perBin = makeFakeCli(
      dir,
      "ignore-sigterm-throwing-hook.mjs",
      `
      import readline from "node:readline";
      process.on("SIGTERM", () => {});
      const rl = readline.createInterface({ input: process.stdin });
      rl.on("line", () => {
        console.log(JSON.stringify({ type: "done", result: "ok" }));
      });
      setInterval(() => {}, 1000);
      `,
    );
    const createThrowingPerPool = createPerSessionAdapter({
      actorKind: "hook-throws",
      defaultBin: "hook-throws",
      args: () => [],
      send(prompt, ctx) {
        ctx.writeJson({ prompt });
      },
      onLine(msg, ctx) {
        if (msg.type === "done") ctx.finish({ ok: true, terminal: true, result: msg.result });
      },
      async closeSession() {
        throw new Error("per-session hook boom");
      },
    });
    const perPool = createThrowingPerPool({
      opts: { closeStdinGraceMs: 20, closeTermGraceMs: 40, closeKillGraceMs: 1000 },
      log: (line, meta) => logs.push({ line, meta }),
      bin: perBin,
    });
    const perSession = perPool.openSession({ cwd: dir });
    assert.equal((await perSession.send("hi")).ok, true);
    const perPid = perSession.pid;
    t.after(() => {
      try {
        if (perPid) process.kill(perPid, "SIGKILL");
      } catch {
        // Already exited.
      }
    });
    const perClosed = await perSession.close();
    assert.equal(perClosed.method, "sigkill");
    assert.equal(perSession.exited, true);
    assert.equal(perPool.size, 0);
    assert.equal(isPidAlive(perPid), false);

    const rpcBin = makeFakeCli(
      dir,
      "ignore-sigterm-rpc-throwing-hook.mjs",
      `
      import readline from "node:readline";
      process.on("SIGTERM", () => {});
      const rl = readline.createInterface({ input: process.stdin });
      rl.on("line", (line) => {
        const msg = JSON.parse(line);
        if (msg.method === "initialize") {
          console.log(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: {} }));
        } else if (msg.method === "open") {
          console.log(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { sid: "rpc-hook" } }));
        } else if (msg.method === "prompt") {
          console.log(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { text: "ok" } }));
        }
      });
      setInterval(() => {}, 1000);
      `,
    );
    const createThrowingRpcPool = createJsonRpcAdapter({
      actorKind: "rpc-hook-throws",
      defaultBin: "rpc-hook-throws",
      serverArgs: () => [],
      async handshake({ requestRaw }) {
        await requestRaw("initialize", {});
      },
      routeKey: (_m, p) => p?.sid,
      async open({ cwd }, ctx) {
        const res = await ctx.rpc.request("open", { cwd });
        ctx.setRouteId(res.sid);
        ctx.learnSessionId(res.sid);
        return { ok: true };
      },
      send(prompt, ctx) {
        return ctx.rpc
          .request("prompt", { sid: ctx.sessionId, prompt })
          .then((res) => ctx.finish({ ok: true, terminal: true, result: res.text }));
      },
      onNotification() {},
      async closeSession() {
        throw new Error("rpc hook boom");
      },
    });
    const rpcPool = createThrowingRpcPool({
      opts: { closeStdinGraceMs: 20, closeTermGraceMs: 40, closeKillGraceMs: 1000 },
      log: (line, meta) => logs.push({ line, meta }),
      bin: rpcBin,
    });
    const rpcSession = rpcPool.openSession({ cwd: dir });
    assert.equal((await rpcSession.send("hi")).ok, true);
    const rpcPid = rpcPool.pid;
    t.after(() => {
      try {
        if (rpcPid) process.kill(rpcPid, "SIGKILL");
      } catch {
        // Already exited.
      }
    });
    await rpcPool.close();
    assert.equal(isPidAlive(rpcPid), false, "JSON-RPC server must still be terminated even when spec.closeSession throws");
    assert.equal(logs.filter((e) => e.meta?.event === "session_close_hook_failed").length >= 2, true);
  });
});

describe("TP-0800 — process-group kill, sessions Set cleanup, and JSON-RPC server eviction/rebuild", () => {
  function isPidAlive(pid) {
    if (!Number.isInteger(pid) || pid <= 1) return false;
    try {
      process.kill(pid, 0);
      return true;
    } catch (err) {
      return err?.code === "EPERM";
    }
  }

  async function waitUntil(predicate, timeoutMs = 3_000, stepMs = 20) {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      if (predicate()) return true;
      await new Promise((r) => setTimeout(r, stepMs));
    }
    return predicate();
  }

  it("signalProcessTarget and isProcessGroupAlive target -pid on POSIX, stay child-only on win32, and guard against killing pool itself", () => {
    // POSIX detached -> signals negative pid (process group).
    const posixCalls = [];
    signalProcessTarget({
      pid: 43210,
      signal: "SIGKILL",
      detached: true,
      platform: "linux",
      killProcess: (target, sig) => posixCalls.push(["killProcess", target, sig]),
      killChild: (sig) => posixCalls.push(["killChild", sig]),
    });
    assert.deepEqual(posixCalls, [["killProcess", -43210, "SIGKILL"]]);

    // POSIX detached with ESRCH fallback -> falls back to direct child kill.
    const fallbackCalls = [];
    signalProcessTarget({
      pid: 43210,
      signal: "SIGTERM",
      detached: true,
      platform: "darwin",
      killProcess: (target, sig) => {
        fallbackCalls.push(["killProcess", target, sig]);
        const err = new Error("ESRCH");
        err.code = "ESRCH";
        throw err;
      },
      killChild: (sig) => fallbackCalls.push(["killChild", sig]),
    });
    assert.deepEqual(fallbackCalls, [
      ["killProcess", -43210, "SIGTERM"],
      ["killChild", "SIGTERM"],
    ]);

    // Windows -> never sends negative PID; uses child.kill only.
    const winCalls = [];
    signalProcessTarget({
      pid: 43210,
      signal: "SIGKILL",
      detached: true,
      platform: "win32",
      killProcess: (target, sig) => winCalls.push(["killProcess", target, sig]),
      killChild: (sig) => winCalls.push(["killChild", sig]),
    });
    assert.deepEqual(winCalls, [["killChild", "SIGKILL"]]);
    assert.equal(
      isProcessGroupAlive(43210, {
        detached: true,
        platform: "win32",
        killProcess: () => {
          throw new Error("must not probe -pid on win32");
        },
      }),
      false,
    );

    // Unsafe PIDs (0, 1, negative, null, process.pid) must NEVER invoke process.kill(-pid).
    for (const badPid of [0, 1, -10, null, undefined, NaN, process.pid]) {
      const badCalls = [];
      signalProcessTarget({
        pid: badPid,
        signal: "SIGKILL",
        detached: true,
        platform: "linux",
        killProcess: (target, sig) => badCalls.push(["killProcess", target, sig]),
        killChild: (sig) => badCalls.push(["killChild", sig]),
      });
      assert.equal(
        badCalls.some(([fn]) => fn === "killProcess"),
        false,
        `must never call killProcess for unsafe pid=${String(badPid)}`,
      );
      if (badPid === process.pid) {
        assert.deepEqual(badCalls, [], "must never signal pool's own process.pid");
      }
      assert.equal(
        isProcessGroupAlive(badPid, {
          detached: true,
          platform: "linux",
          killProcess: () => {
            throw new Error(`must not probe unsafe pid=${String(badPid)}`);
          },
        }),
        false,
      );
    }

    // isProcessGroupAlive on POSIX: alive on success or EPERM, dead on ESRCH.
    assert.equal(
      isProcessGroupAlive(43210, {
        detached: true,
        platform: "linux",
        killProcess: (target, sig) => {
          assert.equal(target, -43210);
          assert.equal(sig, 0);
        },
      }),
      true,
    );
    assert.equal(
      isProcessGroupAlive(43210, {
        detached: true,
        platform: "linux",
        killProcess: () => {
          const err = new Error("EPERM");
          err.code = "EPERM";
          throw err;
        },
      }),
      true,
    );
    assert.equal(
      isProcessGroupAlive(43210, {
        detached: true,
        platform: "linux",
        killProcess: () => {
          const err = new Error("ESRCH");
          err.code = "ESRCH";
          throw err;
        },
      }),
      false,
    );
  });

  it("cleans up grandchildren in independent process group on POSIX (both stubborn parent and clean-exit parent)", async (t) => {
    if (skipOnWindows(t, "POSIX process-group kill semantics")) return;
    const dir = makeTempDir();
    const bin = makeFakeCli(
      dir,
      "spawn-grandchild.mjs",
      `
      import { spawn } from "node:child_process";
      import readline from "node:readline";
      const mode = process.env.PARENT_MODE || "stubborn";
      if (mode === "stubborn") {
        process.on("SIGTERM", () => {});
        process.on("SIGINT", () => {});
      }
      let gc = null;
      const rl = readline.createInterface({ input: process.stdin });
      rl.on("line", (line) => {
        const { prompt } = JSON.parse(line);
        if (prompt === "spawn") {
          gc = spawn(process.execPath, ["-e", 'process.on("SIGTERM", () => {}); setInterval(() => {}, 1000);'], {
            stdio: "ignore",
          });
          console.log(JSON.stringify({ type: "done", result: String(gc.pid) }));
          return;
        }
        if (prompt === "crash") {
          process.exit(1);
        }
      });
      if (mode === "stubborn") setInterval(() => {}, 1000);
      `,
    );

    const createGcPool = createPerSessionAdapter({
      actorKind: "gc-test",
      defaultBin: "gc-test",
      args: () => [],
      send(prompt, ctx) {
        ctx.writeJson({ prompt });
      },
      onLine(msg, ctx) {
        if (msg.type === "done") ctx.finish({ ok: true, terminal: true, result: msg.result });
      },
    });

    // Case 1: Parent ignores SIGTERM, grandchild ignores SIGTERM -> session.close() kills entire process group.
    {
      const pool = createGcPool({
        opts: { closeStdinGraceMs: 40, closeTermGraceMs: 60, closeKillGraceMs: 1000 },
        env: { ...process.env, PARENT_MODE: "stubborn" },
        log: () => {},
        bin,
      });
      const session = pool.openSession({ cwd: dir });
      const res = await session.send("spawn");
      assert.equal(res.ok, true);
      const childPid = session.pid;
      const gcPid = Number(res.result);
      assert.ok(Number.isInteger(gcPid) && gcPid > 1);
      t.after(() => {
        for (const p of [childPid, gcPid]) {
          try {
            if (p) process.kill(p, "SIGKILL");
          } catch {}
        }
      });
      assert.equal(isPidAlive(gcPid), true, "grandchild should be alive before close");

      const closed = await session.close();
      assert.equal(closed.method, "sigkill");
      assert.equal(isPidAlive(childPid), false, "child must be dead after close");
      assert.equal(isPidAlive(gcPid), false, "SIGTERM-ignoring grandchild must be killed via process group, not escape to PID 1");
    }

    // Case 2: Parent exits cleanly on stdin EOF while grandchild ignores SIGTERM -> close() still kills process group.
    {
      const pool = createGcPool({
        opts: { closeStdinGraceMs: 100, closeTermGraceMs: 60, closeKillGraceMs: 1000 },
        env: { ...process.env, PARENT_MODE: "clean" },
        log: () => {},
        bin,
      });
      const session = pool.openSession({ cwd: dir });
      const res = await session.send("spawn");
      assert.equal(res.ok, true);
      const childPid = session.pid;
      const gcPid = Number(res.result);
      t.after(() => {
        for (const p of [childPid, gcPid]) {
          try {
            if (p) process.kill(p, "SIGKILL");
          } catch {}
        }
      });
      assert.equal(isPidAlive(gcPid), true);

      const closed = await session.close();
      assert.equal(closed.method, "sigkill");
      assert.equal(isPidAlive(childPid), false);
      assert.equal(isPidAlive(gcPid), false, "lingering grandchild after parent clean exit must still be reaped");
    }

    // Case 3: Parent crashes unexpectedly (onExit without close()) -> orphan grandchild in process group is reaped.
    {
      const pool = createGcPool({
        opts: { closeStdinGraceMs: 40, closeTermGraceMs: 60, closeKillGraceMs: 1000 },
        env: { ...process.env, PARENT_MODE: "clean" },
        log: () => {},
        bin,
      });
      const session = pool.openSession({ cwd: dir });
      const res = await session.send("spawn");
      assert.equal(res.ok, true);
      const childPid = session.pid;
      const gcPid = Number(res.result);
      t.after(() => {
        for (const p of [childPid, gcPid]) {
          try {
            if (p) process.kill(p, "SIGKILL");
          } catch {}
        }
      });
      const crashRes = await session.send("crash");
      assert.equal(crashRes.ok, false);
      const gcDead = await waitUntil(() => !isPidAlive(gcPid), 2_000);
      assert.equal(gcDead, true, "grandchild must not escape to PID 1 when parent crashes unexpectedly");
      assert.equal(pool.size, 0, "crashed per-session handle must be removed from sessions Set on onExit");
    }
  });

  it("createPerSessionAdapter removes sessions on onExit, onSpawnError, and close() without double-closing on pool.close()", async () => {
    const dir = makeTempDir();
    const closeHookCalls = [];
    const bin = makeFakeCli(
      dir,
      "per-session-leak-check.mjs",
      `
      import readline from "node:readline";
      const rl = readline.createInterface({ input: process.stdin });
      rl.on("line", (line) => {
        const { prompt } = JSON.parse(line);
        if (prompt === "die") process.exit(2);
        console.log(JSON.stringify({ type: "done", result: "ok" }));
      });
      `,
    );

    const createTrackPool = createPerSessionAdapter({
      actorKind: "track-per",
      defaultBin: "track-per",
      args: () => [],
      send(prompt, ctx) {
        ctx.writeJson({ prompt });
      },
      onLine(msg, ctx) {
        if (msg.type === "done") ctx.finish({ ok: true, terminal: true, result: msg.result });
      },
      closeSession(ctx) {
        closeHookCalls.push(ctx.pid);
        ctx.endStdin();
      },
    });

    const pool = createTrackPool({ opts: {}, log: () => {}, bin });
    const s1 = pool.openSession({ cwd: dir });
    const s2 = pool.openSession({ cwd: dir });
    assert.equal(pool.size, 2);

    assert.equal((await s1.send("hi")).ok, true);
    await s1.close();
    assert.equal(pool.size, 1, "pool.size must drop after session.close()");

    // s2 exits unexpectedly without session.close() -> onExit must delete it from sessions.
    const died = await s2.send("die");
    assert.equal(died.ok, false);
    assert.equal(pool.size, 0, "pool.size must drop to 0 on child onExit");

    const closeCallsBeforePoolClose = closeHookCalls.length;
    await pool.close();
    assert.equal(
      closeHookCalls.length,
      closeCallsBeforePoolClose,
      "pool.close() must not re-invoke close() on already removed historical sessions",
    );

    // Spawn error -> onSpawnError must delete handle from sessions.
    const badPool = createTrackPool({ opts: {}, log: () => {}, bin: join(dir, "does-not-exist-bin") });
    const sBad = badPool.openSession({ cwd: dir });
    const badRes = await sBad.send("hi");
    assert.equal(badRes.ok, false);
    assert.equal(badPool.size, 0, "pool.size must drop to 0 on onSpawnError");
    await badPool.close();
  });

  it("createJsonRpcAdapter deletes closed sessions, stops routing notifications to them, evicts idle servers, and rebuilds after crash/spawn error", async (t) => {
    const dir = makeTempDir();
    const routedTo = [];
    const rpcBin = makeFakeCli(
      dir,
      "rpc-lifecycle.mjs",
      `
      import { spawn } from "node:child_process";
      import readline from "node:readline";
      const rl = readline.createInterface({ input: process.stdin });
      let seq = 1;
      rl.on("line", (line) => {
        const msg = JSON.parse(line);
        if (msg.method === "initialize") {
          console.log(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { pid: process.pid } }));
          return;
        }
        if (msg.method === "open") {
          console.log(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { sid: "s-" + (seq++) } }));
          return;
        }
        if (msg.method === "prompt") {
          const text = msg.params.prompt;
          if (text === "broadcast") {
            console.log(JSON.stringify({ jsonrpc: "2.0", method: "ping", params: { note: "all" } }));
            console.log(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { text: "pid=" + process.pid } }));
            return;
          }
          if (text === "crash") {
            process.exit(1);
          }
          if (text === "spawn-gc") {
            const gc = spawn(process.execPath, ["-e", 'process.on("SIGTERM", () => {}); setInterval(() => {}, 1000);'], {
              stdio: "ignore",
            });
            console.log(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { text: String(gc.pid) } }));
            return;
          }
          console.log(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { text: "pid=" + process.pid } }));
        }
      });
      `,
    );

    const createLifecyclePool = createJsonRpcAdapter({
      actorKind: "rpc-life",
      defaultBin: "rpc-life",
      serverArgs: () => [],
      async handshake({ requestRaw }) {
        await requestRaw("initialize", {});
      },
      routeKey: (_m, params) => params?.sid,
      async open({ cwd }, ctx) {
        const res = await ctx.rpc.request("open", { cwd });
        ctx.setRouteId(res.sid);
        ctx.learnSessionId(res.sid);
        return { ok: true };
      },
      send(prompt, ctx) {
        return ctx.rpc
          .request("prompt", { sid: ctx.sessionId, prompt })
          .then((res) => ctx.finish({ ok: true, terminal: true, result: res.text }));
      },
      onNotification(_method, _params, ctx) {
        routedTo.push(ctx.sessionId);
      },
    });

    // 1. Multi-session sharing, sessions.delete on close, notification routing isolation, and idle server eviction.
    const pool = createLifecyclePool({
      opts: { closeStdinGraceMs: 80, closeTermGraceMs: 80, closeKillGraceMs: 1000 },
      log: () => {},
      bin: rpcBin,
    });
    t.after(() => pool.close());

    const s1 = pool.openSession({ cwd: dir, agentEnv: { TASKCTL_AGENT: "alpha" } });
    const s2 = pool.openSession({ cwd: dir, agentEnv: { TASKCTL_AGENT: "alpha" } });
    assert.equal(pool.size, 2);
    assert.equal((await s1.send("hi")).ok, true);
    assert.equal((await s2.send("hi")).ok, true);
    const serverPid1 = s1.pid;
    assert.equal(s2.pid, serverPid1);
    assert.deepEqual(pool.pids, [serverPid1]);

    // Close s1 -> pool.size drops to 1; server stays alive because s2 is still open.
    await s1.close();
    assert.equal(pool.size, 1);
    assert.deepEqual(pool.pids, [serverPid1]);
    assert.equal(isPidAlive(serverPid1), true);

    // Broadcast notification must NOT be delivered to closed s1.
    routedTo.length = 0;
    const bcast = await s2.send("broadcast");
    assert.equal(bcast.ok, true);
    assert.deepEqual(routedTo, [s2.sessionId], "closed session must not receive notifications");

    // On POSIX, spawn a stubborn grandchild under the server before closing the last session.
    let gcPid = null;
    if (process.platform !== "win32") {
      const gcRes = await s2.send("spawn-gc");
      assert.equal(gcRes.ok, true);
      gcPid = Number(gcRes.result);
      assert.equal(isPidAlive(gcPid), true);
      t.after(() => {
        try {
          if (gcPid) process.kill(gcPid, "SIGKILL");
        } catch {}
      });
    }

    // Close s2 (last session) -> pool.size drops to 0 and idle server (plus grandchild) is evicted & terminated.
    await s2.close();
    assert.equal(pool.size, 0);
    assert.deepEqual(pool.pids, []);
    assert.equal(isPidAlive(serverPid1), false, "idle JSON-RPC server must be evicted and terminated when size reaches 0");
    if (gcPid !== null) {
      assert.equal(isPidAlive(gcPid), false, "grandchild spawned by evicted JSON-RPC server must also be terminated");
    }

    // 2. Opening a session again after eviction spawns a fresh healthy server, then crashing it allows immediate rebuild.
    const s3 = pool.openSession({ cwd: dir, agentEnv: { TASKCTL_AGENT: "alpha" } });
    const r3 = await s3.send("hi");
    assert.equal(r3.ok, true);
    const serverPid2 = s3.pid;
    assert.notEqual(serverPid2, serverPid1);

    const crashed = await s3.send("crash");
    assert.equal(crashed.ok, false);
    assert.equal(pool.size, 0, "pool.size must drop to 0 on server crash");
    assert.deepEqual(pool.pids, [], "dead server must be removed from servers Map on crash");

    const s4 = pool.openSession({ cwd: dir, agentEnv: { TASKCTL_AGENT: "alpha" } });
    const r4 = await s4.send("hi");
    assert.equal(r4.ok, true, `same agentEnv must rebuild a fresh healthy server after crash: ${r4.error}`);
    assert.notEqual(s4.pid, serverPid2);
    await s4.close();
    assert.equal(pool.size, 0);
    assert.deepEqual(pool.pids, []);

    // 3. Spawn error removes dead server entry from servers Map.
    const badPool = createLifecyclePool({ opts: {}, log: () => {}, bin: join(dir, "missing-rpc-bin") });
    const badSession = badPool.openSession({ cwd: dir });
    const badOut = await badSession.send("hi");
    assert.equal(badOut.ok, false);
    assert.equal(badPool.size, 0);
    assert.deepEqual(badPool.pids, []);
    await badPool.close();

    // 4. Configurable bounded serverIdleGraceMs reuses warm server within grace and evicts once expired.
    const gracePool = createLifecyclePool({
      opts: { serverIdleGraceMs: 120, closeStdinGraceMs: 80, closeTermGraceMs: 80, closeKillGraceMs: 1000 },
      log: () => {},
      bin: rpcBin,
    });
    t.after(() => gracePool.close());
    const g1 = gracePool.openSession({ cwd: dir, agentEnv: { TASKCTL_AGENT: "warm" } });
    assert.equal((await g1.send("hi")).ok, true);
    const warmPid = g1.pid;
    await g1.close();
    assert.equal(gracePool.size, 0);
    assert.deepEqual(gracePool.pids, [warmPid], "server stays warm during bounded serverIdleGraceMs");

    // Reopen within grace window -> cancels idle timer and reuses warmPid.
    const g2 = gracePool.openSession({ cwd: dir, agentEnv: { TASKCTL_AGENT: "warm" } });
    assert.equal((await g2.send("hi")).ok, true);
    assert.equal(g2.pid, warmPid, "reopening within serverIdleGraceMs must reuse the warm server");
    await g2.close();
    assert.equal(gracePool.size, 0);

    // Wait past grace window -> server is evicted and terminated.
    const evicted = await waitUntil(() => gracePool.pids.length === 0 && !isPidAlive(warmPid), 2_000);
    assert.equal(evicted, true, "server must be evicted after serverIdleGraceMs expires");

    // 5. Eviction failure (SESSION_CLOSE_FAILED) propagates cleanly on session.close() without unhandledRejection.
    if (process.platform !== "win32") {
      const stubbornRpcBin = makeFakeCli(
        dir,
        "stubborn-evict-rpc.mjs",
        `
        import readline from "node:readline";
        process.on("SIGTERM", () => {});
        const rl = readline.createInterface({ input: process.stdin });
        rl.on("line", (line) => {
          const msg = JSON.parse(line);
          if (msg.method === "initialize") console.log(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: {} }));
          else if (msg.method === "open") console.log(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { sid: "st-1" } }));
          else if (msg.method === "prompt") console.log(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { text: "ok" } }));
        });
        setInterval(() => {}, 1000);
        `,
      );
      const unhandled = [];
      const onUnhandled = (reason) => unhandled.push(reason);
      process.on("unhandledRejection", onUnhandled);
      t.after(() => process.off("unhandledRejection", onUnhandled));
      const failPool = createLifecyclePool({
        opts: { closeStdinGraceMs: 20, closeTermGraceMs: 20, closeKillGraceMs: 0 },
        log: () => {},
        bin: stubbornRpcBin,
      });
      const st = failPool.openSession({ cwd: dir });
      assert.equal((await st.send("hi")).ok, true);
      const stPid = st.pid;
      t.after(() => {
        try {
          if (stPid) process.kill(stPid, "SIGKILL");
        } catch {}
      });
      await assert.rejects(
        () => st.close(),
        (err) => isDomainError(err) && err.code === ERROR_CODE.SESSION_CLOSE_FAILED,
      );
      await new Promise((r) => setTimeout(r, 30));
      assert.equal(unhandled.length, 0, "idle eviction rejection must not emit unhandledRejection");
      await failPool.close();
    }
  });

  it("createJsonRpcAdapter evicts and terminates live server when initialize handshake fails and on serverFor replacement", async (t) => {
    const dir = makeTempDir();
    const unhandled = [];
    const onUnhandled = (reason) => unhandled.push(reason);
    process.on("unhandledRejection", onUnhandled);
    t.after(() => process.off("unhandledRejection", onUnhandled));

    const counterPath = join(dir, "init-count.txt");
    const initFailThenOkBin = makeFakeCli(
      dir,
      "rpc-init-fail-alive.mjs",
      `
      import { existsSync, readFileSync, writeFileSync } from "node:fs";
      import readline from "node:readline";
      const counterPath = process.env.INIT_COUNTER_FILE;
      let count = 0;
      if (counterPath && existsSync(counterPath)) {
        count = Number(readFileSync(counterPath, "utf8").trim()) || 0;
      }
      count += 1;
      if (counterPath) writeFileSync(counterPath, String(count));
      const failInit = process.env.ALWAYS_FAIL_INIT === "1" || count === 1;
      const rl = readline.createInterface({ input: process.stdin });
      rl.on("line", (line) => {
        const msg = JSON.parse(line);
        if (msg.method === "initialize") {
          if (failInit) {
            console.log(JSON.stringify({ jsonrpc: "2.0", id: msg.id, error: { code: -32600, message: "init refused" } }));
          } else {
            console.log(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { pid: process.pid } }));
          }
          return;
        }
        if (msg.method === "open") {
          console.log(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { sid: "ok-" + process.pid } }));
          return;
        }
        if (msg.method === "prompt") {
          console.log(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { text: "pid=" + process.pid } }));
        }
      });
      // Keep the process alive even after initialize error or stdin EOF until signalled.
      setInterval(() => {}, 1000);
      `,
    );

    const createInitTestPool = createJsonRpcAdapter({
      actorKind: "rpc-init-fail",
      defaultBin: "rpc-init-fail",
      serverArgs: () => [],
      async handshake({ requestRaw }) {
        await requestRaw("initialize", {});
      },
      routeKey: (_m, params) => params?.sid,
      async open({ cwd }, ctx) {
        const res = await ctx.rpc.request("open", { cwd });
        ctx.setRouteId(res.sid);
        ctx.learnSessionId(res.sid);
        return { ok: true };
      },
      send(prompt, ctx) {
        return ctx.rpc
          .request("prompt", { sid: ctx.sessionId, prompt })
          .then((res) => ctx.finish({ ok: true, terminal: true, result: res.text }));
      },
      onNotification() {},
    });

    // 1. Default (serverIdleGraceMs = 0): initialize error with live server evicts & kills p1, then rebuilds p2.
    {
      const pool = createInitTestPool({
        opts: { closeStdinGraceMs: 40, closeTermGraceMs: 60, closeKillGraceMs: 1000 },
        env: { ...process.env, INIT_COUNTER_FILE: counterPath },
        log: () => {},
        bin: initFailThenOkBin,
      });
      const pidsToReap = [];
      t.after(async () => {
        await pool.close().catch(() => {});
        for (const p of pidsToReap) {
          try {
            if (p) process.kill(p, "SIGKILL");
          } catch {}
        }
      });

      const s1 = pool.openSession({ cwd: dir, agentEnv: { TASKCTL_AGENT: "a" } });
      const p1 = s1.pid;
      pidsToReap.push(p1);
      const r1 = await s1.send("hi");
      assert.equal(r1.ok, false);
      assert.equal(pool.size, 0, "pool.size must drop to 0 after initialize failure");
      assert.deepEqual(pool.pids, [], "live handshake-failed server must be evicted from pool.pids");
      assert.equal(isPidAlive(p1), false, "live server whose initialize failed must be terminated immediately");

      const s2 = pool.openSession({ cwd: dir, agentEnv: { TASKCTL_AGENT: "a" } });
      const p2 = s2.pid;
      pidsToReap.push(p2);
      assert.notEqual(p2, p1, "reopened session must spawn a fresh server process");
      const r2 = await s2.send("hi");
      assert.equal(r2.ok, true, `rebuilt server should succeed: ${r2.error}`);
      await s2.close();
      await pool.close();
      assert.equal(isPidAlive(p1), false);
      assert.equal(isPidAlive(p2), false);
      assert.equal(pool.size, 0);
      assert.deepEqual(pool.pids, []);
    }

    // 2. Bounded serverIdleGraceMs > 0: init-failed server is unusable and must be evicted immediately without waiting for grace.
    {
      const pool = createInitTestPool({
        opts: { serverIdleGraceMs: 5_000, closeStdinGraceMs: 40, closeTermGraceMs: 60, closeKillGraceMs: 1000 },
        env: { ...process.env, ALWAYS_FAIL_INIT: "1" },
        log: () => {},
        bin: initFailThenOkBin,
      });
      const pidsToReap = [];
      t.after(async () => {
        await pool.close().catch(() => {});
        for (const p of pidsToReap) {
          try {
            if (p) process.kill(p, "SIGKILL");
          } catch {}
        }
      });

      const s1 = pool.openSession({ cwd: dir, agentEnv: { TASKCTL_AGENT: "grace-init-fail" } });
      const p1 = s1.pid;
      pidsToReap.push(p1);
      const r1 = await s1.send("hi");
      assert.equal(r1.ok, false);
      assert.equal(pool.size, 0);
      assert.deepEqual(pool.pids, []);
      assert.equal(isPidAlive(p1), false, "init-failed server must not linger during serverIdleGraceMs");
      await pool.close();
    }

    // 3. serverFor replacing a dead-but-alive (initFailed) server must evict & terminate p1 rather than dropping it.
    {
      const createLazyOpenPool = createJsonRpcAdapter({
        actorKind: "rpc-lazy-open",
        defaultBin: "rpc-lazy-open",
        serverArgs: () => [],
        async handshake({ requestRaw }) {
          await requestRaw("initialize", {});
        },
        routeKey: (_m, params) => params?.sid,
        async open(_opts, ctx) {
          // Intentionally does not await handshake during open(); handshake fails while session stays open.
          ctx.setRouteId("lazy");
          ctx.learnSessionId("lazy");
          return { ok: true };
        },
        send(prompt, ctx) {
          return ctx.rpc
            .request("prompt", { sid: ctx.sessionId, prompt })
            .then((res) => ctx.finish({ ok: true, terminal: true, result: res.text }));
        },
        onNotification() {},
      });

      const pool = createLazyOpenPool({
        opts: { closeStdinGraceMs: 40, closeTermGraceMs: 60, closeKillGraceMs: 1000 },
        env: { ...process.env, ALWAYS_FAIL_INIT: "1" },
        log: () => {},
        bin: initFailThenOkBin,
      });
      const pidsToReap = [];
      t.after(async () => {
        await pool.close().catch(() => {});
        for (const p of pidsToReap) {
          try {
            if (p) process.kill(p, "SIGKILL");
          } catch {}
        }
      });

      const s1 = pool.openSession({ cwd: dir, agentEnv: { TASKCTL_AGENT: "lazy" } });
      const p1 = s1.pid;
      pidsToReap.push(p1);
      // Wait for handshake to fail via s1.send() while s1 remains tracked and p1 stays alive.
      const r1 = await s1.send("hi");
      assert.equal(r1.ok, false);
      assert.equal(isPidAlive(p1), true);

      // Opening s2 hits serverFor() with server.dead === true && !server.exited -> must evict p1, not abandon it.
      const s2 = pool.openSession({ cwd: dir, agentEnv: { TASKCTL_AGENT: "lazy" } });
      const p2 = s2.pid;
      pidsToReap.push(p2);
      assert.notEqual(p2, p1);
      const p1Dead = await waitUntil(() => !isPidAlive(p1), 2_000);
      assert.equal(p1Dead, true, "serverFor replacement of dead-but-alive server must terminate old server p1");

      await s2.close();
      await pool.close();
      assert.equal(isPidAlive(p1), false);
      assert.equal(isPidAlive(p2), false);
      assert.equal(pool.size, 0);
      assert.deepEqual(pool.pids, []);
    }

    await new Promise((r) => setTimeout(r, 30));
    assert.equal(unhandled.length, 0, "initialize failure eviction and replacement must not emit unhandledRejection");
  });

  it("createJsonRpcAdapter preserves leaked server PID in pool.pids on SESSION_CLOSE_FAILED during open-failure or timer eviction until exit", async (t) => {
    if (skipOnWindows(t, "Windows lacks cooperative SIGTERM trapping")) return;
    const dir = makeTempDir();
    const unhandled = [];
    const onUnhandled = (reason) => unhandled.push(reason);
    process.on("unhandledRejection", onUnhandled);
    t.after(() => process.off("unhandledRejection", onUnhandled));

    const stubbornBin = makeFakeCli(
      dir,
      "rpc-stubborn-evict-visibility.mjs",
      `
      import readline from "node:readline";
      process.on("SIGTERM", () => {});
      const failInit = process.env.FAIL_INIT === "1";
      const rl = readline.createInterface({ input: process.stdin });
      rl.on("line", (line) => {
        const msg = JSON.parse(line);
        if (msg.method === "initialize") {
          if (failInit) {
            console.log(JSON.stringify({ jsonrpc: "2.0", id: msg.id, error: { code: -32600, message: "init refused" } }));
          } else {
            console.log(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: {} }));
          }
          return;
        }
        if (msg.method === "open") {
          console.log(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { sid: "st-vis" } }));
          return;
        }
        if (msg.method === "prompt") {
          console.log(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { text: "ok" } }));
        }
      });
      setInterval(() => {}, 1000);
      `,
    );

    const createVisPool = createJsonRpcAdapter({
      actorKind: "rpc-vis",
      defaultBin: "rpc-vis",
      serverArgs: () => [],
      async handshake({ requestRaw }) {
        await requestRaw("initialize", {});
      },
      routeKey: (_m, params) => params?.sid,
      async open({ cwd }, ctx) {
        const res = await ctx.rpc.request("open", { cwd });
        ctx.setRouteId(res.sid);
        ctx.learnSessionId(res.sid);
        return { ok: true };
      },
      send(prompt, ctx) {
        return ctx.rpc
          .request("prompt", { sid: ctx.sessionId, prompt })
          .then((res) => ctx.finish({ ok: true, terminal: true, result: res.text }));
      },
      onNotification() {},
    });

    // 1. maybeEvictAfterOpenFailure swallows SESSION_CLOSE_FAILED -> leaked server PID stays visible in pool.pids until exit.
    {
      const failPool = createVisPool({
        opts: { closeStdinGraceMs: 20, closeTermGraceMs: 20, closeKillGraceMs: 0 },
        env: { ...process.env, FAIL_INIT: "1" },
        log: () => {},
        bin: stubbornBin,
      });
      const s1 = failPool.openSession({ cwd: dir, agentEnv: { TASKCTL_AGENT: "open-fail-leak" } });
      const p1 = s1.pid;
      t.after(async () => {
        try {
          if (p1) process.kill(p1, "SIGKILL");
        } catch {}
        await failPool.close().catch(() => {});
      });

      const res = await s1.send("hi");
      assert.equal(res.ok, false);
      assert.equal(failPool.size, 0);
      // Immediately after SESSION_CLOSE_FAILED (closeKillGraceMs=0), before libuv reaps SIGKILL exit,
      // s1.exited is still false and p1 must stay visible in failPool.pids for TP-0799 leaked:server tracking.
      assert.equal(s1.exited, false);
      assert.deepEqual(
        failPool.pids,
        [p1],
        "leaked server after open-failure SESSION_CLOSE_FAILED must stay visible in pool.pids while !exited",
      );

      const clearedAfterExit = await waitUntil(() => !isPidAlive(p1) && failPool.pids.length === 0, 2_000);
      assert.equal(clearedAfterExit, true, "leaked server PID must clear from pool.pids once process actually exits");
      await failPool.close();
    }

    // 2. serverIdleGraceMs > 0 background timer eviction hits SESSION_CLOSE_FAILED -> stays visible in pool.pids until exit.
    {
      let sawCloseFailed = false;
      let pidsRightAfterTimerFailure = null;
      let gracePool = null;
      gracePool = createVisPool({
        opts: { serverIdleGraceMs: 40, closeStdinGraceMs: 20, closeTermGraceMs: 20, closeKillGraceMs: 0 },
        env: { ...process.env, FAIL_INIT: "0" },
        log: (_line, meta) => {
          if (meta?.event === "session_close_failed") {
            sawCloseFailed = true;
            // Observe after evictServer's rejection handler settles, still before libuv I/O poll reaps SIGCHLD.
            Promise.resolve()
              .then(() => Promise.resolve())
              .then(() => {
                pidsRightAfterTimerFailure = [...gracePool.pids];
              });
          }
        },
        bin: stubbornBin,
      });
      const g1 = gracePool.openSession({ cwd: dir, agentEnv: { TASKCTL_AGENT: "timer-leak" } });
      assert.equal((await g1.send("hi")).ok, true);
      const warmPid = g1.pid;
      t.after(async () => {
        try {
          if (warmPid) process.kill(warmPid, "SIGKILL");
        } catch {}
        await gracePool.close().catch(() => {});
      });

      await g1.close();
      assert.equal(gracePool.size, 0);
      assert.deepEqual(gracePool.pids, [warmPid]);

      const sawFail = await waitUntil(() => sawCloseFailed && pidsRightAfterTimerFailure !== null, 2_000);
      assert.equal(sawFail, true, "background idle eviction should log session_close_failed");
      assert.deepEqual(
        pidsRightAfterTimerFailure,
        [warmPid],
        "leaked server after background timer SESSION_CLOSE_FAILED must stay visible in pool.pids while !exited",
      );

      const clearedAfterExit = await waitUntil(() => !isPidAlive(warmPid) && gracePool.pids.length === 0, 2_000);
      assert.equal(clearedAfterExit, true, "leaked server PID must clear from pool.pids once process actually exits");
      await gracePool.close();
    }

    await new Promise((r) => setTimeout(r, 30));
    assert.equal(unhandled.length, 0, "failed background eviction must not emit unhandledRejection");
  });
});

describe("TP-0837 — drain-on-config-change recycling in per-session and JSON-RPC pools", () => {
  function isPidAlive(pid) {
    try {
      process.kill(pid, 0);
      return true;
    } catch {
      return false;
    }
  }
  async function waitUntil(pred, timeoutMs = 2_000, stepMs = 15) {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      if (pred()) return true;
      await new Promise((r) => setTimeout(r, stepMs));
    }
    return pred();
  }

  it("per-session pool.invalidate() immediately closes idle workers and drains busy workers after turn completion without interrupting", async (t) => {
    const dir = mkdtempSync(join(tmpdir(), "tp-kind-invalidate-per-"));
    t.after(() => rmSyncSafe(dir));

    const bin = writeFakeCli(
      dir,
      "fake-per-drain",
      `
import { createInterface } from "node:readline";
const rl = createInterface({ input: process.stdin });
rl.on("line", (line) => {
  const msg = JSON.parse(line);
  if (msg.delayMs) {
    setTimeout(() => {
      process.stdout.write(JSON.stringify({ type: "done", pid: process.pid, text: "slow:" + msg.prompt }) + "\\n");
    }, msg.delayMs);
    return;
  }
  process.stdout.write(JSON.stringify({ type: "done", pid: process.pid, text: "fast:" + msg.prompt }) + "\\n");
});
`,
    );

    const createAdapterPool = createPerSessionAdapter({
      actorKind: "claude",
      defaultBin: "claude",
      args: () => [],
      send(prompt, ctx) {
        const delayMs = prompt === "slow-turn" ? 250 : 0;
        ctx.writeJson({ prompt, delayMs });
      },
      onLine(msg, ctx) {
        if (msg.type === "done") {
          ctx.finish({ ok: true, terminal: true, result: msg.text });
        }
      },
    });

    const pool = createAdapterPool({
      bin,
      opts: { closeStdinGraceMs: 300, closeTermGraceMs: 200, closeKillGraceMs: 200 },
    });
    t.after(() => pool.close().catch(() => {}));

    const idleSession = pool.openSession({ cwd: dir });
    const busySession = pool.openSession({ cwd: dir });
    const idlePid = idleSession.pid;
    const busyPid = busySession.pid;
    assert.ok(idlePid && busyPid && idlePid !== busyPid);

    // Complete one fast turn on idleSession so it is warm & idle.
    const fastRes = await idleSession.send("warmup");
    assert.equal(fastRes.ok, true);
    assert.equal(idleSession.inFlight, false);

    // Start a slow turn on busySession.
    const slowTurnPromise = busySession.send("slow-turn");
    assert.equal(busySession.inFlight, true);

    // Invalidate pool while one worker is idle and one is mid-turn.
    const inv = await pool.invalidate({ reason: "llm_config_changed" });
    assert.equal(inv.ok, true);
    assert.equal(inv.closed, 1, "idle worker closed immediately");
    assert.equal(inv.draining, 1, "busy worker marked draining without killing");
    assert.equal(idleSession.closed, true);
    assert.equal(busySession.closed, false, "in-flight worker stays alive");
    assert.equal(busySession.draining, true);
    assert.equal(isPidAlive(idlePid), false, "idle worker process exited");

    // In-flight turn completes normally and then auto-closes the draining worker.
    const slowRes = await slowTurnPromise;
    assert.equal(slowRes.ok, true);
    assert.equal(slowRes.result, "slow:slow-turn");

    const drainedClosed = await waitUntil(() => busySession.closed && !isPidAlive(busyPid) && pool.size === 0, 2_000);
    assert.equal(drainedClosed, true, "busy worker auto-closed right after turn completion");
  });

  it("JSON-RPC pool.invalidate() immediately closes idle servers, detaches busy servers so new turns spawn fresh servers, and evicts draining servers when their last turn closes", async (t) => {
    const dir = mkdtempSync(join(tmpdir(), "tp-kind-invalidate-rpc-"));
    t.after(() => rmSyncSafe(dir));

    const bin = writeFakeCli(
      dir,
      "fake-rpc-drain",
      `
import { createInterface } from "node:readline";
const rl = createInterface({ input: process.stdin });
let seq = 0;
rl.on("line", (line) => {
  const msg = JSON.parse(line);
  if (msg.method === "initialize") {
    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { pid: process.pid } }) + "\\n");
    return;
  }
  if (msg.method === "open") {
    const id = "t-" + process.pid + "-" + (++seq);
    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { id } }) + "\\n");
    return;
  }
  if (msg.method === "turn") {
    const delayMs = msg.params.prompt === "slow" ? 250 : 5;
    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { ok: true } }) + "\\n");
    setTimeout(() => {
      process.stdout.write(JSON.stringify({
        jsonrpc: "2.0",
        method: "done",
        params: { id: msg.params.id, text: "pid:" + process.pid + ":" + msg.params.prompt },
      }) + "\\n");
    }, delayMs);
    return;
  }
  if (msg.method === "close") {
    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { ok: true } }) + "\\n");
  }
});
`,
    );

    const createRpcPool = createJsonRpcAdapter({
      actorKind: "codex",
      defaultBin: "codex",
      serverArgs: () => [],
      initState: () => ({ id: null }),
      async handshake({ requestRaw }) {
        await requestRaw("initialize", {});
      },
      routeKey: (_m, params) => params?.id,
      async open(_input, ctx) {
        const res = await ctx.rpc.request("open", {});
        ctx.state.id = res.id;
        ctx.setRouteId(res.id);
        ctx.learnSessionId(res.id);
        return { ok: true };
      },
      send(prompt, ctx) {
        return ctx.rpc.request("turn", { id: ctx.state.id, prompt });
      },
      onNotification(method, params, ctx) {
        if (method === "done") ctx.finish({ ok: true, terminal: true, result: params.text });
      },
      async closeSession(ctx, sid) {
        if (sid) await ctx.rpc.request("close", { id: sid }).catch(() => {});
      },
    });

    // Use a long serverIdleGraceMs to prove invalidate() bypasses idle grace and closes immediately.
    const pool = createRpcPool({
      bin,
      opts: { serverIdleGraceMs: 60_000, closeStdinGraceMs: 300, closeTermGraceMs: 200, closeKillGraceMs: 200 },
    });
    t.after(() => pool.close().catch(() => {}));

    // 1. Idle server (0 sessions, sitting in 60s idle grace) is closed immediately by invalidate().
    const sWarm = pool.openSession({ cwd: dir, agentEnv: { TASKCTL_AGENT: "idle-agent" } });
    assert.equal((await sWarm.send("hi")).ok, true);
    const idleServerPid = sWarm.pid;
    await sWarm.close();
    assert.equal(pool.size, 0);
    assert.deepEqual(pool.pids, [idleServerPid], "server still alive in idleGraceMs");

    const invIdle = await pool.invalidate({ reason: "llm_config_changed" });
    assert.equal(invIdle.serversClosed, 1);
    assert.equal(invIdle.serversDraining, 0);
    assert.equal(await waitUntil(() => !isPidAlive(idleServerPid) && pool.pids.length === 0, 2_000), true);

    // 2. Busy server with 1 in-flight session + 1 idle session:
    //    invalidate() closes idle session, keeps busy turn running, lets new openSession spawn a fresh server,
    //    and auto-evicts the old draining server when the busy turn completes.
    const sBusy = pool.openSession({ cwd: dir, agentEnv: { TASKCTL_AGENT: "dev" } });
    const sAlsoIdle = pool.openSession({ cwd: dir, agentEnv: { TASKCTL_AGENT: "dev" } });
    assert.equal((await sAlsoIdle.send("ping")).ok, true);
    const oldServerPid = sBusy.pid;
    assert.equal(sAlsoIdle.pid, oldServerPid, "same agentEnv shares JSON-RPC server");

    const busyPromise = sBusy.send("slow");
    await waitUntil(() => sBusy.inFlight, 500);

    const invBusy = await pool.invalidate({ reason: "llm_config_changed" });
    assert.equal(invBusy.closed, 1, "idle session on busy server closed");
    assert.equal(invBusy.draining, 1, "busy session marked draining");
    assert.equal(invBusy.serversDraining, 1, "busy server moved to drainingServers");
    assert.equal(sAlsoIdle.closed, true);
    assert.equal(sBusy.closed, false);
    assert.ok(pool.pids.includes(oldServerPid), "draining server PID remains tracked in pool.pids");

    // A new session for the SAME agentEnv immediately spawns a fresh JSON-RPC server!
    const sFresh = pool.openSession({ cwd: dir, agentEnv: { TASKCTL_AGENT: "dev" } });
    const freshServerPid = sFresh.pid;
    assert.ok(freshServerPid && freshServerPid !== oldServerPid, "new session gets a fresh JSON-RPC server");
    const freshRes = await sFresh.send("fast");
    assert.equal(freshRes.ok, true);
    assert.equal(freshRes.result, `pid:${freshServerPid}:fast`);

    // Meanwhile the old in-flight turn completes cleanly and auto-evicts the old server!
    const busyRes = await busyPromise;
    assert.equal(busyRes.ok, true);
    assert.equal(busyRes.result, `pid:${oldServerPid}:slow`);

    const oldEvicted = await waitUntil(() => !isPidAlive(oldServerPid) && !pool.pids.includes(oldServerPid), 2_000);
    assert.equal(oldEvicted, true, "old draining JSON-RPC server evicted automatically after last turn finished");
    assert.deepEqual(pool.pids, [freshServerPid], "only the fresh server remains live");
    await pool.close();
  });
});

describe("TP-0847 — JSON-RPC invalidate leak reporting & POSIX detached grandchild tree cleanup (Layer 3 & Layer 4)", () => {
  const isPidAlive = (pid) => {
    if (!Number.isInteger(pid) || pid <= 1) return false;
    try {
      process.kill(pid, 0);
      return true;
    } catch (err) {
      return err?.code === "EPERM";
    }
  };
  const waitUntil = async (predicate, timeoutMs = 4_000, stepMs = 25) => {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      if (predicate()) return true;
      await new Promise((done) => setTimeout(done, stepMs));
    }
    return predicate();
  };

  it("JSON-RPC pool.invalidate() invokes onServerLeaked and returns leakedServers when server close fails", async (t) => {
    if (skipOnWindows(t, "Windows lacks POSIX SIGTERM trapping")) return;
    const dir = mkdtempSync(join(tmpdir(), "tp-kind-inv-leak-"));
    t.after(() => rmSyncSafe(dir));

    const bin = writeFakeCli(
      dir,
      "fake-rpc-stubborn-inv.mjs",
      `
      import readline from "node:readline";
      process.on("SIGTERM", () => {});
      const rl = readline.createInterface({ input: process.stdin });
      rl.on("line", (line) => {
        const msg = JSON.parse(line);
        if (msg.method === "initialize") {
          console.log(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { ok: true } }));
        } else if (msg.method === "open") {
          console.log(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "sid-inv-1" } }));
        } else if (msg.method === "send") {
          console.log(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { ok: true, text: "done" } }));
        }
      });
      setInterval(() => {}, 1000);
      `,
    );

    const createTestRpc = createJsonRpcAdapter({
      actorKind: "codex",
      defaultBin: "codex",
      serverArgs: () => [],
      async handshake({ requestRaw }) {
        await requestRaw("initialize", {});
      },
      open: async (_opts, ctx) => {
        const res = await ctx.rpc.request("open", {});
        ctx.learnSessionId(res.sessionId);
        ctx.setRouteId(res.sessionId);
        return { ok: true };
      },
      send: async (prompt, turn) => {
        const res = await turn.rpc.request("send", { prompt });
        turn.finish({ ok: true, terminal: true, result: res.text });
      },
    });

    const leakCallbacks = [];
    const pool = createTestRpc({
      bin,
      opts: {
        serverIdleGraceMs: 60_000,
        closeStdinGraceMs: 20,
        closeTermGraceMs: 20,
        // 0ms kill grace triggers SESSION_CLOSE_FAILED before async kernel reap completes.
        closeKillGraceMs: 0,
      },
      onServerLeaked: (info) => leakCallbacks.push(info),
    });

    const s1 = pool.openSession({ cwd: dir, agentEnv: { TASKCTL_AGENT: "dev" } });
    assert.equal((await s1.send("hi")).ok, true);
    const serverPid = s1.pid;
    assert.ok(Number.isInteger(serverPid) && serverPid > 1);
    t.after(() => {
      try {
        process.kill(-serverPid, "SIGKILL");
      } catch {
        // Already exited.
      }
      return pool.close().catch(() => {});
    });

    // Close logical session so server sits idle in idleGraceMs, then invalidate() fails close.
    await s1.close();
    const inv = await pool.invalidate({ reason: "llm_config_changed" });
    assert.equal(inv.ok, true);
    assert.ok(
      Array.isArray(inv.leakedServers) && inv.leakedServers.length === 1,
      `expected invalidate() to report leakedServers, got ${JSON.stringify(inv)}`,
    );
    assert.equal(inv.leakedServers[0].actorKind, "codex");
    assert.equal(inv.leakedServers[0].pid, serverPid);
    assert.ok(
      leakCallbacks.some((c) => c.actorKind === "codex" && c.pid === serverPid),
      "onServerLeaked callback must fire immediately on invalidate close failure",
    );
  });

  it("Layer 4 real OS subtree: per-session and JSON-RPC adapters reap both same-group AND detached (setsid) SIGTERM-ignoring grandchildren on close", async (t) => {
    if (skipOnWindows(t, "Windows lacks POSIX detached process groups")) return;
    const dir = mkdtempSync(join(tmpdir(), "tp-kind-detached-gc-"));
    t.after(() => rmSyncSafe(dir));

    const gcScript = join(dir, "stubborn-grandchild.mjs");
    writeFileSync(
      gcScript,
      [
        'import { writeFileSync } from "node:fs";',
        'process.on("SIGTERM", () => {});',
        "writeFileSync(process.argv[2], String(process.pid));",
        "setInterval(() => {}, 1000);",
      ].join("\n"),
    );

    const readPid = (file) => {
      try {
        const raw = readFileSync(file, "utf8").trim();
        return /^\d+$/.test(raw) ? Number(raw) : null;
      } catch {
        return null;
      }
    };

    // 1. Per-session adapter (`createPerSessionAdapter`): parent exits cleanly on stdin close
    //    while same-group AND detached grandchildren ignore SIGTERM!
    const perSameFile = join(dir, "per-same.pid");
    const perDetachedFile = join(dir, "per-detached.pid");
    const perBin = writeFakeCli(
      dir,
      "fake-per-detached-gc.mjs",
      `
      import { spawn } from "node:child_process";
      import readline from "node:readline";
      spawn(process.execPath, [${JSON.stringify(gcScript)}, ${JSON.stringify(perSameFile)}], { stdio: "ignore" });
      const d = spawn(process.execPath, [${JSON.stringify(gcScript)}, ${JSON.stringify(perDetachedFile)}], { detached: true, stdio: "ignore" });
      d.unref();
      const rl = readline.createInterface({ input: process.stdin });
      rl.on("line", () => console.log(JSON.stringify({ type: "done" })));
      rl.on("close", () => process.exit(0));
      setInterval(() => {}, 1000);
      `,
    );

    const createPerTest = createPerSessionAdapter({
      actorKind: "claude",
      defaultBin: "claude",
      args: () => [],
      send: (_prompt, ctx) => ctx.writeJson({ go: true }),
      onLine: (_msg, ctx) => ctx.finish({ ok: true, result: "ok" }),
    });
    const perPool = createPerTest({
      bin: perBin,
      opts: { closeStdinGraceMs: 40, closeTermGraceMs: 80, closeKillGraceMs: 1_500 },
    });

    const perHandle = perPool.openSession({ cwd: dir, role: "worker" });
    assert.equal((await perHandle.send("hi")).ok, true);
    const perParentPid = perHandle.pid;
    let perSamePid = null;
    let perDetachedPid = null;
    t.after(() => {
      for (const p of [perParentPid, perSamePid, perDetachedPid]) {
        if (!Number.isInteger(p) || p <= 1) continue;
        try { process.kill(-p, "SIGKILL"); } catch {}
        try { process.kill(p, "SIGKILL"); } catch {}
      }
    });
    assert.equal(
      await waitUntil(() => {
        perSamePid = readPid(perSameFile);
        perDetachedPid = readPid(perDetachedFile);
        return (
          Number.isInteger(perSamePid) &&
          isPidAlive(perSamePid) &&
          Number.isInteger(perDetachedPid) &&
          isPidAlive(perDetachedPid)
        );
      }, 4_000),
      true,
      "per-session same-group and detached grandchildren should start",
    );

    const perClose = await perHandle.close();
    assert.equal(perClose.ok, true);
    assert.equal(perClose.method, "sigkill");
    assert.equal(
      await waitUntil(
        () => !isPidAlive(perParentPid) && !isPidAlive(perSamePid) && !isPidAlive(perDetachedPid),
        2_000,
      ),
      true,
      "per-session close() must terminate parent, same-group grandchild, and detached grandchild (ESRCH)",
    );

    // 2. Shared JSON-RPC adapter (`createJsonRpcAdapter`): server spawns same-group + detached grandchildren.
    const rpcSameFile = join(dir, "rpc-same.pid");
    const rpcDetachedFile = join(dir, "rpc-detached.pid");
    const rpcBin = writeFakeCli(
      dir,
      "fake-rpc-detached-gc.mjs",
      `
      import { spawn } from "node:child_process";
      import readline from "node:readline";
      spawn(process.execPath, [${JSON.stringify(gcScript)}, ${JSON.stringify(rpcSameFile)}], { stdio: "ignore" });
      const d = spawn(process.execPath, [${JSON.stringify(gcScript)}, ${JSON.stringify(rpcDetachedFile)}], { detached: true, stdio: "ignore" });
      d.unref();
      process.on("SIGTERM", () => process.exit(0));
      const rl = readline.createInterface({ input: process.stdin });
      rl.on("line", (line) => {
        const msg = JSON.parse(line);
        if (msg.method === "initialize") {
          console.log(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { ok: true } }));
        } else if (msg.method === "open") {
          console.log(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "sid-rpc-gc" } }));
        } else if (msg.method === "send") {
          console.log(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { ok: true, text: "ok" } }));
        }
      });
      setInterval(() => {}, 1000);
      `,
    );

    const createRpcTest = createJsonRpcAdapter({
      actorKind: "codex",
      defaultBin: "codex",
      serverArgs: () => [],
      async handshake({ requestRaw }) {
        await requestRaw("initialize", {});
      },
      open: async (_opts, ctx) => {
        const res = await ctx.rpc.request("open", {});
        ctx.learnSessionId(res.sessionId);
        ctx.setRouteId(res.sessionId);
        return { ok: true };
      },
      send: async (prompt, turn) => {
        const res = await turn.rpc.request("send", { prompt });
        turn.finish({ ok: true, terminal: true, result: res.text });
      },
    });
    const rpcPool = createRpcTest({
      bin: rpcBin,
      opts: { serverIdleGraceMs: 60_000, closeStdinGraceMs: 40, closeTermGraceMs: 80, closeKillGraceMs: 1_500 },
    });

    const rpcHandle = rpcPool.openSession({ cwd: dir, agentEnv: { TASKCTL_AGENT: "dev" } });
    assert.equal((await rpcHandle.send("hi")).ok, true);
    const rpcParentPid = rpcHandle.pid;
    let rpcSamePid = null;
    let rpcDetachedPid = null;
    t.after(() => {
      for (const p of [rpcParentPid, rpcSamePid, rpcDetachedPid]) {
        if (!Number.isInteger(p) || p <= 1) continue;
        try { process.kill(-p, "SIGKILL"); } catch {}
        try { process.kill(p, "SIGKILL"); } catch {}
      }
    });
    assert.equal(
      await waitUntil(() => {
        rpcSamePid = readPid(rpcSameFile);
        rpcDetachedPid = readPid(rpcDetachedFile);
        return (
          Number.isInteger(rpcSamePid) &&
          isPidAlive(rpcSamePid) &&
          Number.isInteger(rpcDetachedPid) &&
          isPidAlive(rpcDetachedPid)
        );
      }, 4_000),
      true,
      "JSON-RPC server same-group and detached grandchildren should start",
    );

    await rpcPool.close();
    assert.equal(
      await waitUntil(
        () => !isPidAlive(rpcParentPid) && !isPidAlive(rpcSamePid) && !isPidAlive(rpcDetachedPid),
        2_000,
      ),
      true,
      "JSON-RPC pool.close() must terminate server, same-group grandchild, and detached grandchild (ESRCH)",
    );
  });

  it("terminateChildProcess fails closed when a detached descendant lacks pidStart while still reaping verified descendants (TP-0847 R2)", async (t) => {
    if (skipOnWindows(t, "POSIX detached process groups are not supported on win32")) return;
    const sent = [];
    const alive = new Set([62001, 62002]);
    let procExited = false;
    const fakeProc = {
      pid: 62000,
      detached: true,
      get exited() {
        return procExited;
      },
      get groupAlive() {
        return false;
      },
      sigtermSent: false,
      sigkillSent: false,
      markTerminating() {},
      endStdin() {
        procExited = true;
      },
      kill(sig) {
        sent.push({ target: 62000, sig });
        procExited = true;
      },
    };
    const res = await terminateChildProcess(fakeProc, {
      stdinGraceMs: 25,
      termGraceMs: 25,
      killGraceMs: 25,
      listDescendants: () => [
        // Missing pidStart (null) -> must be dropped / fail closed and NEVER signaled!
        { pid: 62001, ppid: 62000, pgid: 62001, pidStart: null, rootPid: 62000 },
        // Verified detached descendant with valid pidStart -> MUST be signaled!
        { pid: 62002, ppid: 62000, pgid: 62002, pidStart: "tok-62002", rootPid: 62000 },
      ],
      isAlive: (pid) => alive.has(pid),
      isGroupAlive: (pid) => alive.has(pid),
      startToken: (pid) => (pid === 62001 ? "reused-unrelated-tok" : `tok-${pid}`),
      killProcess: (target, sig) => {
        sent.push({ target, sig });
        if (target === -62002 && sig === "SIGTERM") {
          alive.delete(62002);
        }
      },
    });
    assert.equal(res.ok, true);
    assert.equal(res.method, "sigterm");
    assert.equal(
      sent.some((s) => Math.abs(s.target) === 62001),
      false,
      "terminateChildProcess must NEVER signal a detached descendant missing pidStart",
    );
    assert.ok(
      sent.some((s) => s.target === -62002 && s.sig === "SIGTERM"),
      "terminateChildProcess must still signal a verified detached descendant with valid pidStart",
    );
    assert.equal(alive.has(62001), true, "reused unrelated PID 62001 must remain untouched");
    assert.equal(alive.has(62002), false, "verified detached descendant 62002 must be reaped");
  });
});

describe("TP-0850 — session-token injection, bounded retired-token window, and crash-escaped detached grandchild reaping", () => {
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
      await new Promise((r) => setTimeout(r, stepMs));
    }
    return predicate();
  }

  it("bounds retired session tokens by TTL and max capacity without unbounded memory growth", () => {
    const baseNow = Date.parse("2026-12-20T05:00:00.000Z");
    const created = [];
    for (let i = 0; i < MAX_RETIRED_SESSION_TOKENS + 10; i += 1) {
      const tok = `tp0850-cap-${String(i).padStart(4, "0")}`;
      created.push(tok);
      retireSessionToken(tok, { nowMs: baseNow + i });
    }
    const listed = listRetiredSessionTokens(baseNow + MAX_RETIRED_SESSION_TOKENS + 10);
    assert.ok(listed.length <= MAX_RETIRED_SESSION_TOKENS, "retired token map must respect max capacity");
    assert.equal(listed.includes(created[0]), false, "oldest retired tokens must be evicted first");
    assert.equal(listed.includes(created.at(-1)), true, "newest retired tokens must be kept");

    // TTL expiry prunes old tokens cleanly.
    pruneRetiredSessionTokens(baseNow + RETIRED_SESSION_TOKEN_TTL_MS + MAX_RETIRED_SESSION_TOKENS + 100);
    const afterTtl = listRetiredSessionTokens(
      baseNow + RETIRED_SESSION_TOKEN_TTL_MS + MAX_RETIRED_SESSION_TOKENS + 100,
    );
    for (const tok of created) {
      assert.equal(afterTtl.includes(tok), false, `expired token ${tok} must be pruned`);
    }
    clearRetiredSessionTokens(created);
  });

  it("injects unique MEERKAT_SESSION_TOKEN per child and reaps a real detached grandchild when parent crashes (process.exit(1)), sparing active and unrelated processes", async (t) => {
    if (skipOnWindows(t, "POSIX detached process groups and env-token reaping are not supported on win32")) return;
    const { spawn } = await import("node:child_process");
    const dir = makeTempDir();
    const gcPidFile = join(dir, "escaped-gc.pid");
    const tokenLogFile = join(dir, "tokens.log");
    const gcScript = join(dir, "detached-gc.mjs");
    writeFileSync(
      gcScript,
      [
        'import { writeFileSync } from "node:fs";',
        'process.on("SIGTERM", () => {});',
        'writeFileSync(process.argv[2], String(process.pid));',
        "setInterval(() => {}, 1000);",
      ].join("\n"),
    );

    const cliBin = makeFakeCli(
      dir,
      "crash-with-detached-gc.mjs",
      `
      import { spawn } from "node:child_process";
      import { appendFileSync } from "node:fs";
      import readline from "node:readline";
      const token = process.env[${JSON.stringify(SESSION_TOKEN_ENV)}] || "";
      appendFileSync(${JSON.stringify(tokenLogFile)}, token + "\\n");
      const rl = readline.createInterface({ input: process.stdin });
      rl.on("line", (line) => {
        const msg = JSON.parse(line);
        if (msg.prompt === "crash") {
          const gc = spawn(process.execPath, [${JSON.stringify(gcScript)}, ${JSON.stringify(gcPidFile)}], {
            detached: true,
            stdio: "ignore",
          });
          gc.unref();
          setTimeout(() => process.exit(1), 150);
          return;
        }
        console.log(JSON.stringify({ type: "done", result: token }));
      });
      `,
    );

    const createTestPool = createPerSessionAdapter({
      actorKind: "token-crash-test",
      defaultBin: "token-crash-test",
      args: () => [],
      send(prompt, ctx) {
        ctx.writeJson({ prompt });
      },
      onLine(msg, ctx) {
        if (msg.type === "done") ctx.finish({ ok: true, terminal: true, result: msg.result });
      },
    });
    const pool = createTestPool({ bin: cliBin, opts: { closeStdinGraceMs: 40, closeTermGraceMs: 80, closeKillGraceMs: 1_000 } });

    // Start an unrelated process without MEERKAT_SESSION_TOKEN.
    const cleanEnv = { ...process.env };
    delete cleanEnv[SESSION_TOKEN_ENV];
    const unrelated = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], {
      detached: true,
      stdio: "ignore",
      env: cleanEnv,
    });
    unrelated.unref();

    // Open two sessions: sibling stays healthy (active token), crashingSession spawns detached grandchild and crashes.
    const sibling = pool.openSession({ cwd: dir });
    const siblingRes = await sibling.send("hello");
    assert.equal(siblingRes.ok, true);
    const siblingToken = siblingRes.result;
    assert.ok(typeof siblingToken === "string" && siblingToken.length >= 16, "sibling must receive unique session token");
    assert.ok(listActiveSessionTokens().includes(siblingToken), "live sibling token must be active");

    const crashing = pool.openSession({ cwd: dir });
    const crashingReady = await crashing.send("ready");
    assert.equal(crashingReady.ok, true);
    const crashingToken = crashingReady.result;
    assert.ok(typeof crashingToken === "string" && crashingToken.length >= 16);
    assert.notEqual(crashingToken, siblingToken, "each spawned child must receive a distinct MEERKAT_SESSION_TOKEN");

    let gcPid = null;
    t.after(async () => {
      clearRetiredSessionTokens([crashingToken, siblingToken]);
      await pool.close().catch(() => {});
      for (const p of [gcPid, unrelated.pid]) {
        if (!Number.isInteger(p) || p <= 1) continue;
        try { process.kill(-p, "SIGKILL"); } catch {}
        try { process.kill(p, "SIGKILL"); } catch {}
      }
    });

    // Trigger crash: parent spawns detached SIGTERM-ignoring grandchild and exits(1).
    const crashOutcome = await crashing.send("crash");
    assert.equal(crashOutcome.ok, false);

    // Wait for grandchild PID file to appear (grandchild started before parent exit(1)).
    const sawGc = await waitUntil(() => {
      try {
        const raw = readFileSync(gcPidFile, "utf8").trim();
        if (/^\d+$/.test(raw)) {
          gcPid = Number(raw);
          return true;
        }
      } catch {}
      return false;
    }, 3_000);
    assert.equal(sawGc, true, "detached grandchild should have started before parent crashed");
    assert.equal(listActiveSessionTokens().includes(crashingToken), false, "crashed token must leave active set");

    // Escaped detached grandchild must be reaped via retired-token fallback even though it escaped -pgid!
    const gcReaped = await waitUntil(() => !isPidAlive(gcPid), 5_000);
    assert.equal(gcReaped, true, `escaped detached grandchild pid=${gcPid} must be reaped after parent crash`);

    // Active sibling session and unrelated no-token process must remain completely untouched!
    assert.equal(isPidAlive(sibling.pid), true, "active sibling session must stay alive");
    assert.equal(isPidAlive(unrelated.pid), true, "unrelated no-token process must stay alive");
  });
});
