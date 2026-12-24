/**
 * The Codex resident-session adapter, driven by a fake `codex app-server`.
 *
 * The fake speaks JSON-RPC over stdio: initialize/initialized, thread/start and
 * thread/resume, turn/start → turn/completed, and a child thread id in a
 * `collabAgentToolCall` item.
 *
 * Run with: node --test
 */

import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { rmSyncSafe, writeFakeCli } from "../helpers/cross-platform.mjs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";

import {
  CAPABILITY_REASON,
  RESUME_VERDICT,
  invokeResumeRejected,
  invokeSupplement,
  invokeTerminalObserved,
} from "../../src/orchestrator/adapter-capabilities.mjs";
import {
  createCodexPool,
  skillDeveloperInstructions,
  threadResumeParams,
  threadStartParams,
  turnStartParams,
} from "../../src/orchestrator/actor-kinds/codex.mjs";

const FAKE = `#!/usr/bin/env node
import { appendFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { createInterface } from "node:readline";

const base = dirname(process.argv[1]);
appendFileSync(join(base, "pids"), process.pid + "\\n");
appendFileSync(join(base, "argv.jsonl"), JSON.stringify(process.argv.slice(2)) + "\\n");
appendFileSync(join(base, "env.jsonl"), JSON.stringify({ pid: process.pid, kind: process.env.TASKCTL_ACTOR_KIND, agent: process.env.TASKCTL_AGENT, lane: process.env.TASKCTL_LANE }) + "\\n");

let nextThread = 1;
let threadCwd = process.cwd();
const turns = new Map();
const send = (value) => process.stdout.write(JSON.stringify(value) + "\\n");
const rl = createInterface({ input: process.stdin });
rl.on("line", (line) => {
  const msg = JSON.parse(line);
  if (msg.method === "initialize") {
    send({ jsonrpc: "2.0", id: msg.id, result: { userAgent: "fake", codexHome: base, platformFamily: "unix", platformOs: "test" } });
    return;
  }
  if (msg.method === "initialized") return;
  if (msg.method === "thread/start" || msg.method === "thread/resume") {
    appendFileSync(join(base, "threads.jsonl"), JSON.stringify({ method: msg.method, params: msg.params }) + "\\n");
    if (typeof msg.params?.cwd === "string" && msg.params.cwd !== "") threadCwd = msg.params.cwd;
    const id = msg.params?.threadId ?? "th-" + nextThread++;
    send({ jsonrpc: "2.0", id: msg.id, result: { thread: { id, sessionId: id, model: "gpt-5.1-codex", cwd: msg.params?.cwd ?? null } } });
    return;
  }
  if (msg.method === "turn/start") {
    const turnId = "turn-" + (turns.size + 1);
    turns.set(turnId, msg.params);
    send({ jsonrpc: "2.0", id: msg.id, result: { turn: { id: turnId, status: "inProgress" } } });
    send({ jsonrpc: "2.0", method: "turn/started", params: { threadId: msg.params.threadId, turn: { id: turnId, status: "inProgress" } } });
    send({ jsonrpc: "2.0", method: "item/started", params: {
      threadId: msg.params.threadId,
      item: { type: "userMessage", id: "u-1", content: [] },
    } });
    const text = String(msg.params?.input?.[0]?.text ?? "");
    if (text.includes("SPAWN")) {
      send({ jsonrpc: "2.0", method: "item/started", params: {
        threadId: msg.params.threadId,
        item: { type: "collabAgentToolCall", id: "c-1", receiverThreadIds: ["child-1", "child-2"] },
      } });
    }
    if (text.includes("SKILLS")) {
      const item = (id, command, status, exitCode) => ({
        type: "commandExecution",
        id,
        command,
        cwd: threadCwd,
        status,
        exitCode,
        commandActions: [],
      });
      const completed = (value) => send({ jsonrpc: "2.0", method: "item/completed", params: {
        threadId: msg.params.threadId, turnId, completedAtMs: 1, item: value,
      } });
      // started is not authoritative: one completed cat is one load.
      send({ jsonrpc: "2.0", method: "item/started", params: {
        threadId: msg.params.threadId, item: item("cmd-1", "cat .codex/skills/linus/SKILL.md", "inProgress", null),
      } });
      completed(item("cmd-1", "cat .codex/skills/linus/SKILL.md", "completed", 0));
      // A failed reader and a grep that only names the path read nothing.
      completed(item("cmd-2", "cat .codex/skills/failed/SKILL.md", "failed", 1));
      completed(item("cmd-3", "grep name .codex/skills/linus/SKILL.md", "completed", 0));
    }
    if (text.includes("HANG")) return;
    // TP-0418 — two cumulative notifications for one turn: total already
    // includes everything before it, so the consumer must keep the last, never
    // sum the two (plan §4.2.1).
    if (text.includes("USAGE")) {
      send({ jsonrpc: "2.0", method: "thread/tokenUsage/updated", params: {
        threadId: msg.params.threadId,
        turnId,
        tokenUsage: {
          last: { inputTokens: 100, cachedInputTokens: 10, outputTokens: 40, reasoningOutputTokens: 5, cacheWriteInputTokens: 0, totalTokens: 150 },
          total: { inputTokens: 100, cachedInputTokens: 10, outputTokens: 40, reasoningOutputTokens: 5, cacheWriteInputTokens: 0, totalTokens: 150 },
          modelContextWindow: 272000,
        },
      } });
      send({ jsonrpc: "2.0", method: "thread/tokenUsage/updated", params: {
        threadId: msg.params.threadId,
        turnId,
        tokenUsage: {
          last: { inputTokens: 50, cachedInputTokens: 10, outputTokens: 35, reasoningOutputTokens: 4, cacheWriteInputTokens: 0, totalTokens: 95 },
          total: { inputTokens: 150, cachedInputTokens: 20, outputTokens: 75, reasoningOutputTokens: 9, cacheWriteInputTokens: 0, totalTokens: 245 },
          modelContextWindow: 272000,
        },
      } });
    }
    send({ jsonrpc: "2.0", method: "item/agentMessage/delta", params: {
      threadId: msg.params.threadId, turnId, itemId: "a-1", delta: "done",
    } });
    send({ jsonrpc: "2.0", method: "turn/completed", params: {
      threadId: msg.params.threadId,
      turn: {
        id: turnId,
        status: "completed",
        items: [],
        error: null,
        // Optional per the protocol; the hello turn stays without it.
        ...(text.includes("USAGE") ? { durationMs: 4200 } : {}),
      },
    } });
    return;
  }
  if (msg.method === "turn/interrupt") {
    send({ jsonrpc: "2.0", id: msg.id, result: {} });
    for (const [turnId, params] of turns) {
      send({ jsonrpc: "2.0", method: "turn/completed", params: {
        threadId: params.threadId,
        turn: { id: turnId, status: "failed", items: [], error: { message: "interrupted" } },
      } });
    }
    return;
  }
  if (msg.id !== undefined) send({ jsonrpc: "2.0", id: msg.id, result: {} });
});
`;

function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), "tp-codex-session-"));
  t.after(() => rmSyncSafe(dir));
  const app = join(dir, "app");
  const api = join(dir, "api");
  mkdirSync(app, { recursive: true });
  mkdirSync(api, { recursive: true });
  const bin = writeFakeCli(dir, "fake-codex.mjs", FAKE);
  return {
    dir,
    app,
    api,
    bin,
    pids: join(dir, "pids"),
    threads: join(dir, "threads.jsonl"),
    envFile: join(dir, "env.jsonl"),
    log: () => {},
  };
}

function readLines(path) {
  return readFileSync(path, "utf8").trim().split("\n").filter(Boolean).map((line) => JSON.parse(line));
}

/**
 * A host shell may carry its own `TASKCTL_AGENT`; the pool env under test must
 * not, so an assertion proves injection rather than inheritance.
 */
function withoutAmbientAgent(env) {
  const copy = { ...env };
  delete copy.TASKCTL_AGENT;
  delete copy.TASKCTL_LANE;
  return copy;
}

describe("codex session params", () => {
  it("runs unattended with the full-access sandbox", () => {
    assert.deepEqual(threadStartParams({ opts: {}, cwd: "/work/app" }), {
      cwd: "/work/app",
      approvalPolicy: "never",
      sandbox: "danger-full-access",
    });
  });

  it("resumes by thread id with the same posture", () => {
    assert.deepEqual(threadResumeParams({ opts: {}, threadId: "th-9" }), {
      threadId: "th-9",
      approvalPolicy: "never",
      sandbox: "danger-full-access",
    });
  });

  it("sends the prompt as one text input", () => {
    assert.deepEqual(turnStartParams({ threadId: "th-1", prompt: "hello" }), {
      threadId: "th-1",
      input: [{ type: "text", text: "hello" }],
    });
  });

  it("carries the role skill as developer instructions, with its directory", (t) => {
    const dir = mkdtempSync(join(tmpdir(), "tp-codex-skill-"));
    t.after(() => rmSyncSafe(dir));
    const skill = join(dir, "SKILL.md");
    writeFileSync(skill, "---\nname: jobs\n---\n\nYou are Jobs.\n", "utf8");
    const instructions = skillDeveloperInstructions(skill);
    assert.match(instructions, new RegExp(`Skill directory: ${dir.replace(/[/\\]/g, "\\$&")}`));
    assert.match(instructions, /You are Jobs/);
    assert.equal(skillDeveloperInstructions(join(dir, "missing.md")), null);
    assert.equal(skillDeveloperInstructions(null), null);

    assert.equal(
      threadStartParams({ opts: {}, cwd: "/work/app", developerInstructions: instructions })
        .developerInstructions,
      instructions,
    );
    assert.equal(
      threadResumeParams({ opts: {}, threadId: "th-9", developerInstructions: instructions })
        .developerInstructions,
      instructions,
    );
    assert.equal(
      "developerInstructions" in threadStartParams({ opts: {}, cwd: "/work/app" }),
      false,
      "no skill means no field",
    );
  });

  it("appends the card system prompt after the role skill, and alone when there is no skill", (t) => {
    const dir = mkdtempSync(join(tmpdir(), "tp-codex-skill-"));
    t.after(() => rmSyncSafe(dir));
    const skill = join(dir, "SKILL.md");
    writeFileSync(skill, "---\nname: jobs\n---\n\nYou are Jobs.\n", "utf8");
    const instructions = skillDeveloperInstructions(skill, "CARD CONTEXT");
    assert.match(instructions, /You are Jobs[\s\S]*CARD CONTEXT/);
    assert.equal(
      skillDeveloperInstructions(null, "CARD CONTEXT"),
      "CARD CONTEXT",
      "a role-less card session still carries the runtime context",
    );
    assert.equal(skillDeveloperInstructions(null, null), null);
  });

  it("passes the system prompt in the thread/start developer instructions", async (t) => {
    const f = fixture(t);
    const pool = createCodexPool({ opts: {}, bin: f.bin, log: f.log });
    t.after(() => pool.close());
    const session = pool.openSession({ cwd: f.app, role: "worker", systemPrompt: "CARD CONTEXT" });
    const outcome = await session.send("hello", { timeoutMs: 5000 });
    assert.equal(outcome.ok, true, outcome.error);
    const [thread] = readLines(f.threads);
    assert.equal(thread.method, "thread/start");
    assert.match(thread.params.developerInstructions, /CARD CONTEXT/);
    await session.close();
  });
});

describe("codex resident session", () => {
  it("serves two project cwds from one app-server process", async (t) => {
    const f = fixture(t);
    const pool = createCodexPool({ opts: {}, bin: f.bin, log: f.log });
    t.after(() => pool.close());
    const app = pool.openSession({ cwd: f.app, role: "project" });
    const api = pool.openSession({ cwd: f.api, role: "project" });
    assert.equal((await app.send("one", { timeoutMs: 5000 })).ok, true);
    assert.equal((await api.send("two", { timeoutMs: 5000 })).ok, true);
    assert.equal(new Set(readFileSync(f.pids, "utf8").trim().split("\n")).size, 1, "one app-server process");
    const threads = readLines(f.threads);
    assert.deepEqual(threads.map((row) => row.params.cwd).sort(), [f.app, f.api].sort());
    assert.ok(threads.every((row) => row.method === "thread/start"));
  });

  // TP-0567 — the app-server is the only codex process a lane's writes flow
  // through (`thread/start` has no per-thread env), so the row's agent must be
  // on the server's env, beside the pinned kind.
  it("pins the lane's agent on the app-server it spawns", async (t) => {
    const f = fixture(t);
    const pool = createCodexPool({
      opts: {},
      bin: f.bin,
      log: f.log,
      env: withoutAmbientAgent({ ...process.env, TASKCTL_ACTOR_KIND: "codex" }),
    });
    t.after(() => pool.close());
    const session = pool.openSession({
      cwd: f.app,
      role: "reviewer",
      agentEnv: { TASKCTL_AGENT: "Reviewer" },
    });
    assert.equal((await session.send("one", { timeoutMs: 5000 })).ok, true);
    const [env] = readLines(f.envFile);
    assert.equal(env.agent, "Reviewer", "the lane writes as the row's agent");
    assert.equal(env.kind, "codex", "the kind stays pinned beside the agent");
    await session.close();
  });

  it("spawns one app-server per distinct agent and reuses it for the same agent", async (t) => {
    const f = fixture(t);
    const pool = createCodexPool({
      opts: {},
      bin: f.bin,
      log: f.log,
      env: withoutAmbientAgent({ ...process.env, TASKCTL_ACTOR_KIND: "codex" }),
    });
    t.after(() => pool.close());
    const reviewer = pool.openSession({
      cwd: f.app,
      role: "reviewer",
      agentEnv: { TASKCTL_AGENT: "Reviewer" },
    });
    const worker = pool.openSession({
      cwd: f.api,
      role: "worker",
      agentEnv: { TASKCTL_AGENT: "Linus" },
    });
    const again = pool.openSession({
      cwd: f.app,
      role: "reviewer",
      agentEnv: { TASKCTL_AGENT: "Reviewer" },
    });
    for (const session of [reviewer, worker, again]) {
      assert.equal((await session.send("hello", { timeoutMs: 5000 })).ok, true);
    }
    const envs = readLines(f.envFile);
    assert.deepEqual(
      envs.map((row) => row.agent).sort(),
      ["Linus", "Reviewer"],
      "one server env per distinct agent",
    );
    assert.equal(new Set(readFileSync(f.pids, "utf8").trim().split("\n")).size, 2, "two processes");
    assert.equal(pool.size, 3, "three live sessions across the two servers");
    for (const session of [reviewer, worker, again]) await session.close();
  });

  it("spawns no agent env when the open options carry none", async (t) => {
    const f = fixture(t);
    const pool = createCodexPool({
      opts: {},
      bin: f.bin,
      log: f.log,
      env: withoutAmbientAgent({ ...process.env, TASKCTL_ACTOR_KIND: "codex" }),
    });
    t.after(() => pool.close());
    const session = pool.openSession({ cwd: f.app, role: "worker" });
    assert.equal((await session.send("hello", { timeoutMs: 5000 })).ok, true);
    const [env] = readLines(f.envFile);
    assert.equal(env.agent, undefined, "no agentEnv, no TASKCTL_AGENT on the server");
    await session.close();
  });

  it("isolates a director lane from an unpinned session opened first (no fail-open bypass)", async (t) => {
    // TP-0594 R3 — Case 1: unpinned worker opens first (key ""), then director
    // opens with agentEnv: { TASKCTL_LANE: "director" }. They must NOT share one
    // app-server, or the director runs without TASKCTL_LANE and bypasses the gate.
    const f = fixture(t);
    const pool = createCodexPool({
      opts: {},
      bin: f.bin,
      log: f.log,
      env: withoutAmbientAgent({ ...process.env, TASKCTL_ACTOR_KIND: "codex" }),
    });
    t.after(() => pool.close());

    const unpinned = pool.openSession({ cwd: f.app, role: "worker" });
    const director1 = pool.openSession({
      cwd: f.api,
      role: "director",
      agentEnv: { TASKCTL_LANE: "director" },
    });
    const director2 = pool.openSession({
      cwd: f.app,
      role: "director",
      agentEnv: { TASKCTL_LANE: "director" },
    });
    for (const session of [unpinned, director1, director2]) {
      assert.equal((await session.send("hello", { timeoutMs: 5000 })).ok, true);
    }

    const envs = readLines(f.envFile);
    assert.equal(envs.length, 2, "two distinct app-servers: unpinned and director");
    assert.equal(new Set(readFileSync(f.pids, "utf8").trim().split("\n")).size, 2, "two processes");
    const unpinnedEnv = envs.find((row) => row.lane === undefined);
    const directorEnv = envs.find((row) => row.lane === "director");
    assert.ok(unpinnedEnv, "unpinned server keeps TASKCTL_LANE unset");
    assert.ok(directorEnv, "director server carries TASKCTL_LANE=director");
    assert.notEqual(unpinnedEnv.pid, directorEnv.pid, "distinct server PIDs");
    assert.equal(pool.pid, unpinnedEnv.pid, "pool.pid stays bound to the unpinned slot");
    assert.equal(pool.size, 3, "second director session reuses the director server");
    for (const session of [unpinned, director1, director2]) await session.close();
  });

  it("isolates an unpinned session from a director lane opened first (no cross-lane contamination)", async (t) => {
    // TP-0594 R3 — Case 2: director opens first with TASKCTL_LANE=director, then
    // an unpinned worker/reviewer opens without agentEnv. The worker must NOT
    // inherit TASKCTL_LANE=director from the director's app-server.
    const f = fixture(t);
    const pool = createCodexPool({
      opts: {},
      bin: f.bin,
      log: f.log,
      env: withoutAmbientAgent({ ...process.env, TASKCTL_ACTOR_KIND: "codex" }),
    });
    t.after(() => pool.close());

    const director = pool.openSession({
      cwd: f.api,
      role: "director",
      agentEnv: { TASKCTL_LANE: "director" },
    });
    assert.equal((await director.send("hello", { timeoutMs: 5000 })).ok, true);
    assert.equal(pool.pid, null, "pool.pid is null before any unpinned session opens");

    const unpinned = pool.openSession({ cwd: f.app, role: "reviewer" });
    assert.equal((await unpinned.send("hello", { timeoutMs: 5000 })).ok, true);

    const envs = readLines(f.envFile);
    assert.equal(envs.length, 2, "two distinct app-servers: director then unpinned");
    assert.equal(new Set(readFileSync(f.pids, "utf8").trim().split("\n")).size, 2, "two processes");
    assert.equal(envs[0].lane, "director", "first server is the director lane");
    assert.equal(envs[1].lane, undefined, "second server is unpinned without TASKCTL_LANE");
    assert.equal(pool.pid, envs[1].pid, "pool.pid resolves to the unpinned server");
    await director.close();
    await unpinned.close();
  });

  it("keeps one thread across turns", async (t) => {
    const f = fixture(t);
    const pool = createCodexPool({ opts: {}, bin: f.bin, log: f.log });
    t.after(() => pool.close());
    const session = pool.openSession({ cwd: f.app, role: "project" });
    assert.equal((await session.send("first", { timeoutMs: 5000 })).ok, true);
    const second = await session.send("SPAWN second", { timeoutMs: 5000 });
    assert.equal(second.ok, true);
    assert.equal(second.sessionId, "th-1");
    assert.equal(readLines(f.threads).length, 1, "one thread for two turns");
  });

  it("resumes a stored thread id", async (t) => {
    const f = fixture(t);
    const pool = createCodexPool({ opts: {}, bin: f.bin, log: f.log });
    t.after(() => pool.close());
    const session = pool.openSession({ cwd: f.app, sessionId: "th-old", role: "project" });
    const outcome = await session.send("hello", { timeoutMs: 5000 });
    assert.equal(outcome.ok, true);
    assert.equal(outcome.sessionId, "th-old");
    const [row] = readLines(f.threads);
    assert.equal(row.method, "thread/resume");
    assert.equal(row.params.threadId, "th-old");
  });

  it("times a hung turn out and interrupts it", async (t) => {
    const f = fixture(t);
    const pool = createCodexPool({ opts: {}, bin: f.bin, log: f.log });
    t.after(() => pool.close());
    const session = pool.openSession({ cwd: f.app, role: "project" });
    const outcome = await session.send("HANG", { timeoutMs: 150 });
    assert.equal(outcome.ok, false);
    assert.match(outcome.error, /timed out/);
  });

  it("reports a missing agent binary instead of hanging", async (t) => {
    const f = fixture(t);
    const pool = createCodexPool({ opts: {}, bin: join(f.dir, "missing"), log: f.log });
    t.after(() => pool.close());
    const session = pool.openSession({ cwd: f.app, role: "project" });
    const outcome = await session.send("hello", { timeoutMs: 500 });
    assert.equal(outcome.ok, false);
    assert.match(outcome.error, /spawn error|exited|initialize failed|closed/i);
  });

  it("marks a rejected thread/resume as a resume failure", async (t) => {
    const f = fixture(t);
    const failBin = writeFakeCli(
      f.dir,
      "fail-codex.mjs",
      `import { createInterface } from "node:readline";
const send = (value) => process.stdout.write(JSON.stringify(value) + "\\n");
const rl = createInterface({ input: process.stdin });
rl.on("line", (line) => {
  const msg = JSON.parse(line);
  if (msg.method === "initialize") {
    send({ jsonrpc: "2.0", id: msg.id, result: { userAgent: "fake", codexHome: ".", platformFamily: "unix", platformOs: "test" } });
    return;
  }
  if (msg.method === "initialized") return;
  if (msg.method === "thread/resume") {
    send({ jsonrpc: "2.0", id: msg.id, error: { code: -32602, message: "thread not found" } });
    return;
  }
  if (msg.method === "thread/start") {
    send({ jsonrpc: "2.0", id: msg.id, result: { thread: { id: "th-new", sessionId: "th-new" } } });
    return;
  }
  if (msg.method === "turn/start") {
    send({ jsonrpc: "2.0", id: msg.id, result: { turn: { id: "turn-1", status: "inProgress" } } });
    send({ jsonrpc: "2.0", method: "turn/completed", params: { threadId: msg.params.threadId, turn: { id: "turn-1", status: "completed", error: null } } });
    return;
  }
  if (msg.id !== undefined) send({ jsonrpc: "2.0", id: msg.id, result: {} });
});`,
    );
    const pool = createCodexPool({ opts: {}, bin: failBin, log: f.log });
    t.after(() => pool.close());
    const resumed = pool.openSession({ cwd: f.app, sessionId: "th-old", role: "worker" });
    const failed = await resumed.send("resume", { timeoutMs: 5000 });
    assert.equal(failed.ok, false);
    assert.equal(failed.resumeFailed, true);
  });
});

describe("codex session telemetry — the model", () => {
  it("publishes the thread's model on the init event", async (t) => {
    const f = fixture(t);
    const events = [];
    const pool = createCodexPool({ opts: {}, bin: f.bin, log: f.log, onEvent: (event) => events.push(event) });
    t.after(() => pool.close());
    const session = pool.openSession({ cwd: f.app, role: "worker" });
    const outcome = await session.send("hello", { timeoutMs: 5000 });
    assert.equal(outcome.ok, true, outcome.error);
    const init = events.find((event) => event.type === "init");
    assert.ok(init, `no init event: ${JSON.stringify(events)}`);
    assert.equal(init.model, "gpt-5.1-codex", "Thread.model is the one model fact the app-server reports");
    await session.close();
  });
});

describe("codex session telemetry — the tokens (TP-0418)", () => {
  it("reports each cumulative total as-is, never the sum of the notifications", async (t) => {
    const f = fixture(t);
    const events = [];
    const pool = createCodexPool({ opts: {}, bin: f.bin, log: f.log, onEvent: (event) => events.push(event) });
    t.after(() => pool.close());
    const session = pool.openSession({ cwd: f.app, role: "worker" });
    const outcome = await session.send("USAGE", { timeoutMs: 5000 });
    assert.equal(outcome.ok, true, outcome.error);

    const usages = events.filter((event) => event.type === "usage");
    assert.equal(usages.length, 2, `expected one event per notification: ${JSON.stringify(events)}`);
    assert.deepEqual(usages[0].tokens, { input: 100, output: 40, cacheRead: 10, cacheWrite: 0 }, "the first total");
    const final = usages.at(-1);
    assert.equal(final.cumulative, true, "the notification is cumulative for the thread");
    assert.equal(final.tokenSource, "runtime-report");
    assert.deepEqual(final.models, ["gpt-5.1-codex"], "Thread.model rides the usage event");
    assert.deepEqual(final.tokens, { input: 150, output: 75, cacheRead: 20, cacheWrite: 0 },
      "the last total; summing 150+245 would double count");
    assert.equal(final.costUsd, null, "Codex estimates no cost");
    assert.equal(final.sessionId, "th-1");
    await session.close();
  });

  it("carries the optional Turn.durationMs when the runtime sends it", async (t) => {
    const f = fixture(t);
    const pool = createCodexPool({ opts: {}, bin: f.bin, log: f.log });
    t.after(() => pool.close());
    const session = pool.openSession({ cwd: f.app, role: "worker" });
    const outcome = await session.send("USAGE", { timeoutMs: 5000 });
    assert.equal(outcome.ok, true, outcome.error);
    assert.equal(outcome.runtimeDurationMs, 4200);
    await session.close();

    const plain = pool.openSession({ cwd: f.app, role: "worker" });
    const without = await plain.send("hello", { timeoutMs: 5000 });
    assert.equal(without.ok, true, without.error);
    assert.equal(without.runtimeDurationMs, undefined, "a turn without durationMs carries none");
    await plain.close();
  });
});

describe("codex session telemetry — the skill evidence (TP-0419)", () => {
  it("counts a successful command that reads SKILL.md, once, with catalog:false", async (t) => {
    const f = fixture(t);
    const events = [];
    const pool = createCodexPool({ opts: {}, bin: f.bin, log: f.log, onEvent: (event) => events.push(event) });
    t.after(() => pool.close());
    const session = pool.openSession({ cwd: f.app, role: "worker" });
    const outcome = await session.send("SKILLS", { timeoutMs: 5000 });
    assert.equal(outcome.ok, true, outcome.error);
    await session.close();

    const evidence = events.filter((event) => event.type === "skill");
    assert.equal(evidence.length, 1, `only the completed cat is a load: ${JSON.stringify(evidence)}`);
    assert.equal(evidence[0].source, "file-read");
    assert.equal(evidence[0].catalog, false, "Codex has no skill discovery root");
    assert.equal(evidence[0].path, join(f.app, ".codex", "skills", "linus", "SKILL.md"));
  });
});

describe("codex session — BM-10 tool-aware semantic watchdog", () => {
  it("suppresses idle budget while a commandExecution item is in flight and converges true idle hangs", async (t) => {
    const f = fixture(t);
    const bin = writeFakeCli(
      f.dir,
      "fake-codex-watchdog",
      `import { createInterface } from "node:readline";
      const rl = createInterface({ input: process.stdin });
      const send = (obj) => console.log(JSON.stringify(obj));
      rl.on("line", (line) => {
        const msg = JSON.parse(line);
        if (msg.method === "initialize") return send({ jsonrpc: "2.0", id: msg.id, result: {} });
        if (msg.method === "thread/start") return send({ jsonrpc: "2.0", id: msg.id, result: { thread: { id: "th-wd", sessionId: "th-wd" } } });
        if (msg.method === "turn/start") {
          const text = String(msg.params?.input?.[0]?.text ?? "");
          send({ jsonrpc: "2.0", id: msg.id, result: { turn: { id: "turn-wd", status: "inProgress" } } });
          if (text === "LONG_TOOL") {
            send({ jsonrpc: "2.0", method: "item/started", params: { threadId: "th-wd", item: { id: "cmd-1", type: "commandExecution", command: "sleep 1" } } });
            setTimeout(() => {
              send({ jsonrpc: "2.0", method: "item/completed", params: { threadId: "th-wd", item: { id: "cmd-1", type: "commandExecution", status: "completed", exitCode: 0, command: "sleep 1" } } });
              send({ jsonrpc: "2.0", method: "item/agentMessage/delta", params: { threadId: "th-wd", delta: "codex-tool-ok" } });
              send({ jsonrpc: "2.0", method: "turn/completed", params: { threadId: "th-wd", turn: { id: "turn-wd", status: "completed" } } });
            }, 260);
          }
          return;
        }
        if (msg.id !== undefined) send({ jsonrpc: "2.0", id: msg.id, result: {} });
      });`,
    );

    const pool = createCodexPool({ opts: {}, bin, log: f.log });
    t.after(() => pool.close());
    const session = pool.openSession({ cwd: f.app, role: "worker" });

    const toolRes = await session.send("LONG_TOOL", {
      idleTimeoutMs: 120,
      toolTimeoutMs: 800,
      watchdogTickMs: 20,
    });
    assert.equal(toolRes.ok, true, toolRes.error);
    assert.equal(toolRes.result, "codex-tool-ok");

    const hangRes = await session.send("HANG", {
      idleTimeoutMs: 120,
      toolTimeoutMs: 800,
      watchdogTickMs: 20,
    });
    assert.equal(hangRes.ok, false);
    assert.equal(hangRes.timedOut, true);
    assert.equal(hangRes.timeoutKind, "idle");
  });
});

describe("codex session capabilities — BM-11 fail-closed contract and tri-state resumeRejected", () => {
  it("distinguishes not_rejected, unknown (spawn/init/crash), and rejected (RPC error) and tracks terminalObserved", async (t) => {
    const f = fixture(t);

    // 1. Checked & not rejected (even if turn/start later fails or succeeds) + terminalObserved
    const poolOk = createCodexPool({ opts: {}, bin: f.bin, log: f.log });
    t.after(() => poolOk.close());
    const resumedOk = poolOk.openSession({ cwd: f.app, sessionId: "th-existing", role: "worker" });
    assert.equal(typeof resumedOk.capabilities.supplement, "function");
    // Before any turn is in flight, supplement fails closed as session_closed.
    const idleSup = await invokeSupplement(resumedOk, { text: "steer" });
    assert.equal(idleSup.ok, false);
    assert.equal(idleSup.supported, true);
    assert.equal(idleSup.reason, "session_closed");

    const okOutcome = await resumedOk.send("hello", { timeoutMs: 5000 });
    assert.equal(okOutcome.ok, true, okOutcome.error);
    assert.equal(okOutcome.terminalObserved, true);
    assert.equal(invokeTerminalObserved(resumedOk).observed, true);
    assert.equal(okOutcome.resumeVerdict, RESUME_VERDICT.NOT_REJECTED);
    const vOk = invokeResumeRejected(resumedOk);
    assert.equal(vOk.verdict, RESUME_VERDICT.NOT_REJECTED);
    assert.equal(vOk.checked, true);
    assert.equal(vOk.rejected, false);
    assert.equal(vOk.optInUndetectable, false);

    // Timed-out turn on the same resumed handle resets terminalObserved to false
    // while preserving resumeVerdict as not_rejected (resume already succeeded).
    const hung = await resumedOk.send("HANG", { timeoutMs: 120 });
    assert.equal(hung.ok, false);
    assert.equal(hung.timedOut, true);
    assert.equal(hung.terminalObserved, false);
    assert.equal(invokeTerminalObserved(resumedOk).observed, false);
    assert.equal(invokeResumeRejected(resumedOk).verdict, RESUME_VERDICT.NOT_REJECTED);

    // 2. Unable to determine (unknown): spawn failure before thread/resume
    const poolMissing = createCodexPool({ opts: {}, bin: "/nonexistent/codex-bin", log: f.log });
    t.after(() => poolMissing.close());
    const resumedMissing = poolMissing.openSession({ cwd: f.app, sessionId: "th-existing", role: "worker" });
    const missingOutcome = await resumedMissing.send("hello", { timeoutMs: 5000 });
    assert.equal(missingOutcome.ok, false);
    assert.equal(missingOutcome.terminalObserved, false);
    assert.equal(missingOutcome.resumeRejected, RESUME_VERDICT.UNKNOWN);
    const vUnknown = invokeResumeRejected(resumedMissing);
    assert.equal(vUnknown.verdict, RESUME_VERDICT.UNKNOWN);
    assert.equal(vUnknown.checked, false);
    assert.equal(vUnknown.rejected, false);
    assert.equal(vUnknown.supported, true);
    assert.equal(vUnknown.optInUndetectable, false);
    assert.notEqual(vUnknown.verdict, vOk.verdict);
    assert.notEqual(vUnknown.checked, vOk.checked);

    // 3. Unable to determine (unknown): initialize RPC error (not thread/resume!)
    const initFailBin = writeFakeCli(
      f.dir,
      "init-fail-codex.mjs",
      `import { createInterface } from "node:readline";
const rl = createInterface({ input: process.stdin });
rl.on("line", (line) => {
  const msg = JSON.parse(line);
  if (msg.method === "initialize") {
    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, error: { code: -32000, message: "init refused" } }) + "\\n");
  }
});`,
    );
    const poolInitFail = createCodexPool({ opts: {}, bin: initFailBin, log: f.log });
    t.after(() => poolInitFail.close());
    const resumedInitFail = poolInitFail.openSession({ cwd: f.app, sessionId: "th-existing", role: "worker" });
    const initFailOutcome = await resumedInitFail.send("hello", { timeoutMs: 5000 });
    assert.equal(initFailOutcome.ok, false);
    assert.equal(initFailOutcome.resumeRejected, RESUME_VERDICT.UNKNOWN);
    const vInitFail = invokeResumeRejected(resumedInitFail);
    assert.equal(vInitFail.verdict, RESUME_VERDICT.UNKNOWN);
    assert.equal(vInitFail.checked, false);

    // 4. Positively rejected: thread/resume returns server JSON-RPC error
    const rejectBin = writeFakeCli(
      f.dir,
      "reject-codex.mjs",
      `import { createInterface } from "node:readline";
const rl = createInterface({ input: process.stdin });
rl.on("line", (line) => {
  const msg = JSON.parse(line);
  if (msg.method === "initialize") {
    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { userAgent: "fake" } }) + "\\n");
  } else if (msg.method === "thread/resume") {
    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, error: { code: -32000, message: "thread not found" } }) + "\\n");
  }
});`,
    );
    const poolReject = createCodexPool({ opts: {}, bin: rejectBin, log: f.log });
    t.after(() => poolReject.close());
    const resumedReject = poolReject.openSession({ cwd: f.app, sessionId: "th-gone", role: "worker" });
    const rejectOutcome = await resumedReject.send("hello", { timeoutMs: 5000 });
    assert.equal(rejectOutcome.ok, false);
    assert.equal(rejectOutcome.resumeVerdict, RESUME_VERDICT.REJECTED);
    assert.equal(rejectOutcome.resumeRejected, RESUME_VERDICT.REJECTED);
    assert.equal(rejectOutcome.toolsObserved, 0);
    const vRej = invokeResumeRejected(resumedReject);
    assert.equal(vRej.verdict, RESUME_VERDICT.REJECTED);
    assert.equal(vRej.checked, true);
    assert.equal(vRej.rejected, true);
    assert.equal(vRej.reason, CAPABILITY_REASON.RESUME_RPC_REJECTED);
  });

  it("injects model into thread/start and thread/resume params and drops invalid ids (ADR 0055)", async (t) => {
    assert.equal(threadStartParams({ cwd: "/app", model: "o3" }).model, "o3");
    assert.equal(threadResumeParams({ cwd: "/app", threadId: "th-1", model: "gpt-5.3-codex" }).model, "gpt-5.3-codex");
    assert.equal(Object.hasOwn(threadStartParams({ cwd: "/app", model: "--bad" }), "model"), false);

    const f = fixture(t);
    const pool = createCodexPool({ opts: {}, bin: f.bin, log: f.log });
    t.after(() => pool.close());
    const fresh = pool.openSession({ cwd: f.app, role: "worker", model: "o3" });
    assert.equal((await fresh.send("hello", { timeoutMs: 5000 })).ok, true);
    const resumed = pool.openSession({ cwd: f.app, sessionId: fresh.sessionId, role: "worker", model: "gpt-5.3-codex" });
    assert.equal((await resumed.send("again", { timeoutMs: 5000 })).ok, true);

    const calls = readFileSync(f.threads, "utf8")
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line));
    const startCall = calls.find((c) => c.method === "thread/start");
    const resumeCall = calls.find((c) => c.method === "thread/resume");
    assert.equal(startCall?.params?.model, "o3");
    assert.equal(resumeCall?.params?.model, "gpt-5.3-codex");
  });
});

describe("codex session — TP-0800 sessions cleanup, idle server eviction, crash rebuild, and grandchild reaping", () => {
  function isPidAlive(pid) {
    if (!Number.isInteger(pid) || pid <= 1) return false;
    try {
      process.kill(pid, 0);
      return true;
    } catch (err) {
      return err?.code === "EPERM";
    }
  }

  it("drops pool.size on session.close() and evicts only the idle app-server per agentEnv", async (t) => {
    const f = fixture(t);
    const pool = createCodexPool({
      opts: { closeStdinGraceMs: 80, closeTermGraceMs: 80, closeKillGraceMs: 1000 },
      bin: f.bin,
      log: f.log,
      env: withoutAmbientAgent({ ...process.env, TASKCTL_ACTOR_KIND: "codex" }),
    });
    t.after(() => pool.close());

    const rev1 = pool.openSession({ cwd: f.app, role: "reviewer", agentEnv: { TASKCTL_AGENT: "Reviewer" } });
    const rev2 = pool.openSession({ cwd: f.api, role: "reviewer", agentEnv: { TASKCTL_AGENT: "Reviewer" } });
    const dev1 = pool.openSession({ cwd: f.app, role: "worker", agentEnv: { TASKCTL_AGENT: "Developer" } });
    for (const s of [rev1, rev2, dev1]) {
      assert.equal((await s.send("hello", { timeoutMs: 5000 })).ok, true);
    }

    const revPid = rev1.pid;
    const devPid = dev1.pid;
    assert.equal(rev2.pid, revPid);
    assert.notEqual(revPid, devPid);
    assert.equal(pool.size, 3);
    assert.deepEqual([...pool.pids].sort((a, b) => a - b), [revPid, devPid].sort((a, b) => a - b));

    // Close one of two Reviewer sessions -> Reviewer server stays alive.
    await rev1.close();
    assert.equal(pool.size, 2);
    assert.equal(isPidAlive(revPid), true);
    assert.equal((await rev2.send("still alive", { timeoutMs: 5000 })).ok, true);

    // Close Developer's only session -> Developer server is evicted while Reviewer server remains alive.
    await dev1.close();
    assert.equal(pool.size, 1);
    assert.deepEqual(pool.pids, [revPid]);
    assert.equal(isPidAlive(devPid), false, "idle Developer app-server must be evicted and terminated");
    assert.equal(isPidAlive(revPid), true, "active Reviewer app-server must stay alive");

    // Close last Reviewer session -> Reviewer server is evicted too.
    await rev2.close();
    assert.equal(pool.size, 0);
    assert.deepEqual(pool.pids, []);
    assert.equal(isPidAlive(revPid), false, "idle Reviewer app-server must be evicted when its last session closes");
  });

  it("removes crashed app-server from cache so the same agentEnv rebuilds cleanly and reaps grandchildren on POSIX", async (t) => {
    const f = fixture(t);
    const crashBin = writeFakeCli(
      f.dir,
      "crash-codex.mjs",
      `import { spawn } from "node:child_process";
import { createInterface } from "node:readline";
const send = (obj) => process.stdout.write(JSON.stringify(obj) + "\\n");
const rl = createInterface({ input: process.stdin });
let seq = 1;
rl.on("line", (line) => {
  const msg = JSON.parse(line);
  if (msg.method === "initialize") {
    return send({ jsonrpc: "2.0", id: msg.id, result: { userAgent: "fake" } });
  }
  if (msg.method === "thread/start") {
    const id = "th-" + (seq++);
    return send({ jsonrpc: "2.0", id: msg.id, result: { thread: { id, sessionId: id } } });
  }
  if (msg.method === "turn/start") {
    const threadId = msg.params.threadId;
    const text = String(msg.params?.input?.[0]?.text ?? "");
    send({ jsonrpc: "2.0", id: msg.id, result: { turn: { id: "turn-1", status: "inProgress" } } });
    if (text === "CRASH") {
      process.exit(1);
    }
    let delta = "pid:" + process.pid;
    if (text === "SPAWN_GC") {
      const gc = spawn(process.execPath, ["-e", 'process.on("SIGTERM", () => {}); setInterval(() => {}, 1000);'], {
        stdio: "ignore",
      });
      delta = String(gc.pid);
    }
    send({ jsonrpc: "2.0", method: "item/agentMessage/delta", params: { threadId, turnId: "turn-1", delta } });
    send({ jsonrpc: "2.0", method: "turn/completed", params: { threadId, turn: { id: "turn-1", status: "completed", error: null } } });
    return;
  }
  if (msg.id !== undefined) send({ jsonrpc: "2.0", id: msg.id, result: {} });
});`,
    );

    const pool = createCodexPool({
      opts: { closeStdinGraceMs: 80, closeTermGraceMs: 80, closeKillGraceMs: 1000 },
      bin: crashBin,
      log: f.log,
    });
    t.after(() => pool.close());

    const s1 = pool.openSession({ cwd: f.app, role: "worker", agentEnv: { TASKCTL_AGENT: "Developer" } });
    const ok1 = await s1.send("hello", { timeoutMs: 5000 });
    assert.equal(ok1.ok, true);
    const oldPid = s1.pid;

    // Crash app-server -> dead entry removed from servers Map and sessions cleared.
    const crashed = await s1.send("CRASH", { timeoutMs: 5000 });
    assert.equal(crashed.ok, false);
    assert.equal(pool.size, 0);
    assert.deepEqual(pool.pids, []);

    // Next openSession with identical agentEnv must spawn a fresh healthy app-server.
    const s2 = pool.openSession({ cwd: f.app, role: "worker", agentEnv: { TASKCTL_AGENT: "Developer" } });
    const ok2 = await s2.send("hello", { timeoutMs: 5000 });
    assert.equal(ok2.ok, true, `rebuilt codex app-server should succeed: ${ok2.error}`);
    const newPid = s2.pid;
    assert.notEqual(newPid, oldPid);
    assert.equal(ok2.result, `pid:${newPid}`);

    // On POSIX, a stubborn grandchild spawned by the app-server must be reaped on idle server eviction.
    let gcPid = null;
    if (process.platform !== "win32") {
      const gcOut = await s2.send("SPAWN_GC", { timeoutMs: 5000 });
      assert.equal(gcOut.ok, true);
      gcPid = Number(gcOut.result);
      assert.equal(isPidAlive(gcPid), true);
      t.after(() => {
        try {
          if (gcPid) process.kill(gcPid, "SIGKILL");
        } catch {}
      });
    }

    await s2.close();
    assert.equal(pool.size, 0);
    assert.deepEqual(pool.pids, []);
    assert.equal(isPidAlive(newPid), false);
    if (gcPid !== null) {
      assert.equal(isPidAlive(gcPid), false, "grandchild spawned by codex app-server must not escape to PID 1");
    }
  });

  it("does not coerce null or empty-string item.exitCode to 0 on commandExecution completion (TP-0862 R2)", async (t) => {
    const f = fixture(t);
    const nullExitBin = writeFakeCli(
      f.dir,
      "null-exit-codex.mjs",
      `import { createInterface } from "node:readline";
const send = (obj) => process.stdout.write(JSON.stringify(obj) + "\\n");
const rl = createInterface({ input: process.stdin });
rl.on("line", (line) => {
  const msg = JSON.parse(line);
  if (msg.method === "initialize") {
    return send({ jsonrpc: "2.0", id: msg.id, result: { userAgent: "fake" } });
  }
  if (msg.method === "thread/start") {
    return send({ jsonrpc: "2.0", id: msg.id, result: { thread: { id: "th-null", sessionId: "th-null" } } });
  }
  if (msg.method === "turn/start") {
    const threadId = msg.params.threadId;
    const text = String(msg.params?.input?.[0]?.text ?? "");
    const exitCode = text === "EMPTY" ? "" : null;
    send({ jsonrpc: "2.0", id: msg.id, result: { turn: { id: "turn-1", status: "inProgress" } } });
    send({
      jsonrpc: "2.0",
      method: "item/started",
      params: { threadId, turnId: "turn-1", item: { id: "cmd-1", type: "commandExecution", command: "npm test" } },
    });
    send({
      jsonrpc: "2.0",
      method: "item/completed",
      params: {
        threadId,
        turnId: "turn-1",
        item: { id: "cmd-1", type: "commandExecution", command: "npm test", status: "completed", exitCode },
      },
    });
    send({ jsonrpc: "2.0", method: "turn/completed", params: { threadId, turn: { id: "turn-1", status: "completed", error: null } } });
    return;
  }
  if (msg.id !== undefined) send({ jsonrpc: "2.0", id: msg.id, result: {} });
});`,
    );

    const pool = createCodexPool({ opts: {}, bin: nullExitBin, log: f.log });
    t.after(() => pool.close());
    const session = pool.openSession({ cwd: f.app, role: "worker" });

    const outNull = await session.send("NULL", { timeoutMs: 5000 });
    assert.equal(outNull.ok, true);
    assert.equal(outNull.lastTool?.name, "commandExecution");
    assert.equal(outNull.lastTool?.exitCode, null, "null exitCode must stay null, never coerce to 0");

    const outEmpty = await session.send("EMPTY", { timeoutMs: 5000 });
    assert.equal(outEmpty.ok, true);
    assert.equal(outEmpty.lastTool?.name, "commandExecution");
    assert.equal(outEmpty.lastTool?.exitCode, null, "empty-string exitCode must stay null, never coerce to 0");
    await session.close();
  });
});
