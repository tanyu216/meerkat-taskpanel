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
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, it } from "node:test";

import {
  agentEnvKey,
  composeRoleSystemPrompt,
  createJsonRpcAdapter,
  createPerSessionAdapter,
} from "../../src/orchestrator/kind-session.mjs";
import { isTransientTurnError } from "../../src/orchestrator/turn-errors.mjs";
import { RESUME_REJECTED } from "../../src/orchestrator/resume-lifecycle.mjs";

const temps = [];
function makeTempDir() {
  const dir = mkdtempSync(join(tmpdir(), "meerkat-kind-session-"));
  temps.push(dir);
  return dir;
}

function makeFakeCli(dir, name, body) {
  const file = join(dir, name);
  writeFileSync(file, `#!/usr/bin/env node\n${body}\n`, "utf8");
  chmodSync(file, 0o755);
  return file;
}

after(() => {
  for (const dir of temps) rmSync(dir, { recursive: true, force: true });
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
