/**
 * The Pi resident-session adapter, driven by a fake `pi --mode rpc`.
 *
 * The fake speaks JSONL: a `response` per command, `agent_start` /
 * `message_end` progress, and `agent_settled` as the turn-finished signal.
 *
 * Run with: node --test
 */

import assert from "node:assert/strict";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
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
import { createPiPool, sessionArgs } from "../../src/orchestrator/actor-kinds/pi.mjs";

const FAKE = `#!/usr/bin/env node
import { appendFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { createInterface } from "node:readline";

const base = dirname(process.argv[1]);
const args = process.argv.slice(2);
const at = args.indexOf("--session-id");
const sid = at === -1 ? "pi-sid-1" : args[at + 1];
appendFileSync(join(base, "pids"), process.pid + "\\n");
appendFileSync(join(base, "argv.jsonl"), JSON.stringify(args) + "\\n");
appendFileSync(join(base, "cwd"), process.cwd() + "\\n");
appendFileSync(join(base, "env.jsonl"), JSON.stringify({ kind: process.env.TASKCTL_ACTOR_KIND, agent: process.env.TASKCTL_AGENT, path: process.env.PATH }) + "\\n");
const send = (value) => process.stdout.write(JSON.stringify(value) + "\\n");

const rl = createInterface({ input: process.stdin });
rl.on("line", (line) => {
  const msg = JSON.parse(line);
  if (msg.type === "get_state") {
    send({ id: msg.id, type: "response", command: "get_state", success: true, data: { sessionId: sid } });
    return;
  }
  if (msg.type === "prompt") {
    const text = String(msg.message ?? "");
    send({ id: msg.id, type: "response", command: "prompt", success: true, data: { disposition: "started" } });
    send({ type: "agent_start" });
    send({ type: "turn_start" });
    if (text.includes("SPAWN")) {
      send({ type: "tool_result", toolName: "subagent", result: { agentId: "pi-child-1" } });
    }
    if (text.includes("SKILLS")) {
      // A user /skill: command is a load; the system prompt availability
      // listing is not. Tool calls correlate start to end by id.
      send({ type: "message_end", message: { role: "user", content: "/skill:pdf extract report.pdf" } });
      send({ type: "tool_execution_start", toolCallId: "r1", toolName: "read", args: { path: ".agents/skills/pdf/SKILL.md", limit: 10 } });
      send({ type: "tool_execution_end", toolCallId: "r1", toolName: "read", args: { path: ".agents/skills/pdf/SKILL.md", limit: 10 }, isError: false });
      send({ type: "tool_execution_start", toolCallId: "r2", toolName: "read", args: { path: ".agents/skills/failed/SKILL.md" } });
      send({ type: "tool_execution_end", toolCallId: "r2", toolName: "read", args: { path: ".agents/skills/failed/SKILL.md" }, isError: true });
      send({ type: "tool_execution_start", toolCallId: "b1", toolName: "bash", args: { command: "head -n 20 .agents/skills/meerkat-cli/SKILL.md" } });
      send({ type: "tool_execution_end", toolCallId: "b1", toolName: "bash", args: { command: "head -n 20 .agents/skills/meerkat-cli/SKILL.md" }, isError: false });
      send({ type: "tool_execution_start", toolCallId: "b2", toolName: "bash", args: { command: "grep name .agents/skills/grep/SKILL.md" } });
      send({ type: "tool_execution_end", toolCallId: "b2", toolName: "bash", args: { command: "grep name .agents/skills/grep/SKILL.md" }, isError: false });
      send({ type: "message_end", message: { role: "system", content: "Available skills: pdf, meerkat." } });
    }
    if (text.includes("HANG")) return;
    if (text.includes("USAGE")) {
      // TP-0418 — two finalized assistant messages, each carrying its own
      // per-message usage; the consumer accumulates them (plan §4.3).
      send({ type: "message_end", message: {
        role: "assistant", model: "gpt-5.1-codex", provider: "openai",
        content: [{ type: "text", text: "one" }],
        responseId: "resp-1",
        usage: { input: 100, output: 40, cacheRead: 10, cacheWrite: 0, totalTokens: 150, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0.02 } },
      } });
      send({ type: "message_end", message: {
        role: "assistant", model: "gpt-5.1-codex", provider: "openai",
        content: [{ type: "text", text: "two" }],
        responseId: "resp-2",
        usage: { input: 50, output: 35, cacheRead: 20, cacheWrite: 0, totalTokens: 105, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0.01 } },
      } });
      send({ type: "turn_end" });
      send({ type: "agent_end" });
      send({ type: "agent_settled" });
      return;
    }
    if (text.includes("DUP")) {
      const message = {
        role: "assistant", model: "gpt-5.1-codex", content: [{ type: "text", text: "once" }],
        responseId: "resp-dup",
        usage: { input: 7, output: 3, cacheRead: 0, cacheWrite: 0, totalTokens: 10, cost: { total: 0 } },
      };
      send({ type: "message_end", message });
      send({ type: "message_end", message });
      send({ type: "turn_end" });
      send({ type: "agent_end" });
      send({ type: "agent_settled" });
      return;
    }
    if (text.includes("SKILLS")) {
      // The system prompt's availability listing: names skills, carries no
      // usage and is not a load (plan §3.5, §4.3).
      send({ type: "message_end", message: {
        role: "system",
        content: [{ type: "text", text: "Available skills: linus, meerkat, pdf" }],
      } });
      send({ type: "message_end", message: { role: "assistant", model: "gpt-5.1-codex", content: [{ type: "text", text: "done" }] } });
      send({ type: "turn_end" });
      send({ type: "agent_end" });
      send({ type: "agent_settled" });
      return;
    }
    send({ type: "message_end", message: { role: "assistant", model: "gpt-5.1-codex", content: [{ type: "text", text: "done" }] } });
    send({ type: "turn_end" });
    send({ type: "agent_end" });
    send({ type: "agent_settled" });
    return;
  }
  if (msg.type === "abort") {
    send({ id: msg.id, type: "response", command: "abort", success: true, data: {} });
    send({ type: "agent_settled" });
    return;
  }
  if (msg.id !== undefined) send({ id: msg.id, type: "response", command: msg.type, success: true, data: {} });
});
`;

/**
 * The same protocol, but it holds the `get_state` answer until the prompt arrives
 * and then delivers every line in **one write**. A real pipe coalesces writes
 * under load, so this pins the adapter's own ordering requirement: the id must be
 * learned from the response line itself, not from a microtask that runs after
 * `agent_settled` has already settled the turn.
 */
const BATCHED = `#!/usr/bin/env node
import { createInterface } from "node:readline";

let stateId = null;
const send = (value) => JSON.stringify(value);
const rl = createInterface({ input: process.stdin });
rl.on("line", (line) => {
  const msg = JSON.parse(line);
  if (msg.type === "get_state") {
    stateId = msg.id;
    return;
  }
  if (msg.type === "prompt") {
    process.stdout.write(
      [
        send({ id: stateId, type: "response", command: "get_state", success: true, data: { sessionId: "pi-sid-batched" } }),
        send({ id: msg.id, type: "response", command: "prompt", success: true, data: { disposition: "started" } }),
        send({ type: "agent_start" }),
        send({ type: "agent_settled" }),
      ].join("\\n") + "\\n",
    );
    return;
  }
  if (msg.id !== undefined) process.stdout.write(send({ id: msg.id, type: "response", command: msg.type, success: true, data: {} }) + "\\n");
});
`;

function fixture(t, source = FAKE) {
  const dir = mkdtempSync(join(tmpdir(), "tp-pi-session-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const project = join(dir, "project");
  mkdirSync(project, { recursive: true });
  const bin = join(dir, "fake-pi.mjs");
  writeFileSync(bin, source, "utf8");
  chmodSync(bin, 0o755);
  return {
    dir,
    project,
    bin,
    pids: join(dir, "pids"),
    argv: join(dir, "argv.jsonl"),
    cwd: join(dir, "cwd"),
    envFile: join(dir, "env.jsonl"),
    log: () => {},
  };
}

/**
 * A host shell may carry its own `TASKCTL_AGENT`; the pool env under test must
 * not, so an assertion proves injection rather than inheritance.
 */
function withoutAmbientAgent(env) {
  const copy = { ...env };
  delete copy.TASKCTL_AGENT;
  return copy;
}

describe("pi session args", () => {
  it("runs rpc mode, resumes by --session-id, and trusts project files", () => {
    const args = sessionArgs({ opts: {}, role: "worker", sessionId: "sid-1" });
    assert.deepEqual(args.slice(0, 2), ["--mode", "rpc"]);
    assert.equal(args[args.indexOf("--session-id") + 1], "sid-1");
    assert.ok(args.includes("--approve"));
    assert.equal(args.includes("--tools"), false, "a full lane passes no allow list");
    assert.equal(args.includes("--exclude-tools"), false);
  });

  it("excludes the read-only lanes' write tools", () => {
    for (const role of ["director", "reviewer"]) {
      const args = sessionArgs({ opts: {}, role });
      assert.ok(args.includes("--approve"));
      assert.equal(args[args.indexOf("--exclude-tools") + 1], "edit,write", `${role} may not write`);
      assert.equal(args.includes("--tools"), false);
    }
    assert.equal(
      sessionArgs({ opts: {}, role: "worker" }).includes("--exclude-tools"),
      false,
      "the worker keeps every tool",
    );
  });

  it("appends the role skill file and its directory to the system prompt", (t) => {
    const dir = mkdtempSync(join(tmpdir(), "tp-pi-skill-"));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const skill = join(dir, "SKILL.md");
    writeFileSync(skill, "---\nname: jobs\n---\n\nYou are Jobs.\n", "utf8");
    const args = sessionArgs({ opts: {}, role: "worker", skillPath: skill });
    const appended = args.flatMap((arg, index) =>
      arg === "--append-system-prompt" ? [args[index + 1]] : [],
    );
    assert.equal(appended.length, 2, "the directory note and the skill file");
    assert.match(appended[0], new RegExp(`Skill directory: ${dir.replace(/[/\\]/g, "\\$&")}`));
    assert.equal(appended[1], skill);

    const missing = sessionArgs({ opts: {}, role: "worker", skillPath: join(dir, "missing.md") });
    assert.equal(missing.includes("--append-system-prompt"), false);
  });

  it("appends the card system prompt as one more system prompt", (t) => {
    const dir = mkdtempSync(join(tmpdir(), "tp-pi-skill-"));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const skill = join(dir, "SKILL.md");
    writeFileSync(skill, "# Jobs\n", "utf8");
    const args = sessionArgs({ opts: {}, role: "worker", skillPath: skill, systemPrompt: "CARD CONTEXT" });
    const appended = args.flatMap((arg, index) =>
      arg === "--append-system-prompt" ? [args[index + 1]] : [],
    );
    assert.equal(appended.at(-1), "CARD CONTEXT");
    assert.equal(
      sessionArgs({ opts: {}, role: "worker", skillPath: skill }).includes("CARD CONTEXT"),
      false,
    );
  });
});

describe("pi resident session", () => {
  // TP-0567 — the lane's agent identity rides the open options and lands in the
  // spawned process's env, beside the pinned kind.
  it("pins the row's agent beside the kind on the session process", async (t) => {
    const f = fixture(t);
    const pool = createPiPool({
      opts: {},
      bin: f.bin,
      log: f.log,
      env: withoutAmbientAgent({ ...process.env, TASKCTL_ACTOR_KIND: "pi" }),
    });
    t.after(() => pool.close());
    const session = pool.openSession({
      cwd: f.project,
      role: "reviewer",
      agentEnv: { TASKCTL_AGENT: "Reviewer" },
    });
    const first = await session.send("one", { timeoutMs: 5000 });
    assert.equal(first.ok, true, first.error);
    const env = JSON.parse(readFileSync(f.envFile, "utf8").trim());
    assert.equal(env.agent, "Reviewer", "the lane writes as the row's agent");
    assert.equal(env.kind, "pi", "the kind stays pinned beside the agent");
    await session.close();
  });

  it("injects no agent when the open options carry none", async (t) => {
    const f = fixture(t);
    const pool = createPiPool({
      opts: {},
      bin: f.bin,
      log: f.log,
      env: withoutAmbientAgent({ ...process.env, TASKCTL_ACTOR_KIND: "pi" }),
    });
    t.after(() => pool.close());
    const session = pool.openSession({ cwd: f.project, role: "worker" });
    const first = await session.send("one", { timeoutMs: 5000 });
    assert.equal(first.ok, true, first.error);
    const env = JSON.parse(readFileSync(f.envFile, "utf8").trim());
    assert.equal(env.agent, undefined, "no agentEnv, no TASKCTL_AGENT on the child");
    await session.close();
  });

  it("keeps one process across two turns", async (t) => {
    const f = fixture(t);
    const pool = createPiPool({ opts: {}, bin: f.bin, log: f.log });
    t.after(() => pool.close());
    const session = pool.openSession({ cwd: f.project, role: "project" });
    const first = await session.send("one", { timeoutMs: 5000 });
    const second = await session.send("SPAWN two", { timeoutMs: 5000 });
    assert.equal(first.ok, true, first.error);
    assert.equal(second.ok, true, second.error);
    assert.equal(new Set(readFileSync(f.pids, "utf8").trim().split("\n")).size, 1);
    assert.equal(realpathSync(readFileSync(f.cwd, "utf8").trim()), realpathSync(f.project));
    await session.close();
  });

  it("resumes a stored session id", async (t) => {
    const f = fixture(t);
    const pool = createPiPool({ opts: {}, bin: f.bin, log: f.log });
    t.after(() => pool.close());
    const session = pool.openSession({ cwd: f.project, sessionId: "sid-old", role: "project" });
    const outcome = await session.send("hello", { timeoutMs: 5000 });
    assert.equal(outcome.ok, true);
    assert.equal(outcome.sessionId, "sid-old");
    const argv = JSON.parse(readFileSync(f.argv, "utf8").trim().split("\n")[0]);
    assert.equal(argv[argv.indexOf("--session-id") + 1], "sid-old");
    await session.close();
  });

  it("learns the id Pi created when none was stored", async (t) => {
    const f = fixture(t);
    const pool = createPiPool({ opts: {}, bin: f.bin, log: f.log });
    t.after(() => pool.close());
    const session = pool.openSession({ cwd: f.project, role: "project" });
    const outcome = await session.send("hello", { timeoutMs: 5000 });
    assert.equal(outcome.sessionId, "pi-sid-1");
    await session.close();
  });

  it("learns the id even when the response and the settle share one chunk", async (t) => {
    const f = fixture(t, BATCHED);
    const pool = createPiPool({ opts: {}, bin: f.bin, log: f.log });
    t.after(() => pool.close());
    const session = pool.openSession({ cwd: f.project, role: "project" });
    const outcome = await session.send("hello", { timeoutMs: 5000 });
    assert.equal(outcome.sessionId, "pi-sid-batched");
    await session.close();
  });

  it("times a hung turn out and aborts it", async (t) => {
    const f = fixture(t);
    const pool = createPiPool({ opts: {}, bin: f.bin, log: f.log });
    t.after(() => pool.close());
    const session = pool.openSession({ cwd: f.project, role: "project" });
    const outcome = await session.send("HANG", { timeoutMs: 150 });
    assert.equal(outcome.ok, false);
    assert.match(outcome.error, /timed out/);
    await session.close();
  });

  it("marks a resumed turn that exits before settling", async (t) => {
    const f = fixture(t);
    const bin = join(f.dir, "fail-pi.mjs");
    writeFileSync(
      bin,
      `#!/usr/bin/env node
import { createInterface } from "node:readline";
const args = process.argv.slice(2);
const at = args.indexOf("--session-id");
const sid = at === -1 ? "pi-fresh" : args[at + 1];
const send = (value) => process.stdout.write(JSON.stringify(value) + "\\n");
const rl = createInterface({ input: process.stdin });
rl.on("line", (line) => {
  const msg = JSON.parse(line);
  if (msg.type === "get_state") {
    send({ id: msg.id, type: "response", command: "get_state", success: true, data: { sessionId: sid } });
    return;
  }
  if (msg.type === "prompt") {
    send({ id: msg.id, type: "response", command: "prompt", success: true, data: {} });
    process.exit(1);
  }
});
`,
      "utf8",
    );
    chmodSync(bin, 0o755);
    const pool = createPiPool({ opts: {}, bin, log: () => {}, home: f.dir });
    t.after(() => pool.close());
    const resumed = pool.openSession({ cwd: f.project, sessionId: "pi-old", role: "worker" });
    const failed = await resumed.send("resume", { timeoutMs: 5000 });
    assert.equal(failed.ok, false);
    assert.equal(failed.resumeFailed, true);
    await resumed.close();
  });
});

describe("pi session telemetry — the model", () => {
  it("announces the model on the first finalized message, once", async (t) => {
    const f = fixture(t);
    const events = [];
    const pool = createPiPool({ opts: {}, bin: f.bin, log: f.log, onEvent: (event) => events.push(event) });
    t.after(() => pool.close());
    const handle = pool.openSession({ cwd: f.project, role: "worker" });
    const outcome = await handle.send("hello", { timeoutMs: 5000 });
    assert.equal(outcome.ok, true, outcome.error);
    const models = events.filter((event) => event.type === "model");
    assert.equal(models.length, 1, `expected one model event: ${JSON.stringify(events)}`);
    assert.equal(models[0].model, "gpt-5.1-codex");
    await handle.close();
  });
});

describe("pi session telemetry — the tokens (TP-0418)", () => {
  it("reports each finalized message's usage once, uncumulative, with its model and cost", async (t) => {
    const f = fixture(t);
    const events = [];
    const pool = createPiPool({ opts: {}, bin: f.bin, log: f.log, onEvent: (event) => events.push(event) });
    t.after(() => pool.close());
    const handle = pool.openSession({ cwd: f.project, role: "worker" });
    const outcome = await handle.send("USAGE", { timeoutMs: 5000 });
    assert.equal(outcome.ok, true, outcome.error);

    const usages = events.filter((event) => event.type === "usage");
    assert.equal(usages.length, 2, `one event per finalized message: ${JSON.stringify(events)}`);
    assert.deepEqual(usages.map((event) => event.cumulative), [false, false], "Pi reports per message");
    assert.deepEqual(usages[0].tokens, { input: 100, output: 40, cacheRead: 10, cacheWrite: 0 });
    assert.equal(usages[0].costUsd, 0.02);
    assert.deepEqual(usages[1].tokens, { input: 50, output: 35, cacheRead: 20, cacheWrite: 0 });
    assert.equal(usages[1].costUsd, 0.01);
    assert.deepEqual(usages[1].models, ["gpt-5.1-codex"], "message.model is the LLM; the message also names its provider");
    assert.equal(usages[1].tokenSource, "runtime-report");
    assert.equal(usages[1].sessionId, "pi-sid-1");
    await handle.close();
  });

  it("drops a repeated finalized message id", async (t) => {
    const f = fixture(t);
    const events = [];
    const pool = createPiPool({ opts: {}, bin: f.bin, log: f.log, onEvent: (event) => events.push(event) });
    t.after(() => pool.close());
    const handle = pool.openSession({ cwd: f.project, role: "worker" });
    const outcome = await handle.send("DUP", { timeoutMs: 5000 });
    assert.equal(outcome.ok, true, outcome.error);
    const usages = events.filter((event) => event.type === "usage");
    assert.equal(usages.length, 1, `a repeated responseId counts once: ${JSON.stringify(events)}`);
    assert.deepEqual(usages[0].tokens, { input: 7, output: 3, cacheRead: 0, cacheWrite: 0 });
    assert.equal(usages[0].costUsd, 0, "a reported 0 is a real value, not unknown");
    await handle.close();
  });

  it("ignores the system prompt's available-skill listing", async (t) => {
    const f = fixture(t);
    const events = [];
    const pool = createPiPool({ opts: {}, bin: f.bin, log: f.log, onEvent: (event) => events.push(event) });
    t.after(() => pool.close());
    const handle = pool.openSession({ cwd: f.project, role: "worker" });
    const outcome = await handle.send("SKILLS", { timeoutMs: 5000 });
    assert.equal(outcome.ok, true, outcome.error);
    assert.equal(events.filter((event) => event.type === "usage").length, 0, "a system message carries no usage");
    assert.equal(events.filter((event) => event.type === "model").length, 1, "only the assistant message names the model");
    assert.equal(outcome.result, "done", "the listing's prose never becomes assistant text");
    await handle.close();
  });
});

describe("pi session telemetry — the skill evidence (TP-0419)", () => {
  it("counts the /skill: command and successful SKILL.md reads, never the availability listing", async (t) => {
    const f = fixture(t);
    const events = [];
    const pool = createPiPool({ opts: {}, bin: f.bin, log: f.log, onEvent: (event) => events.push(event) });
    t.after(() => pool.close());
    const handle = pool.openSession({ cwd: f.project, role: "worker" });
    const outcome = await handle.send("SKILLS", { timeoutMs: 5000 });
    assert.equal(outcome.ok, true, outcome.error);
    await handle.close();

    const evidence = events
      .filter((event) => event.type === "skill")
      .map((event) => `${event.source}:${event.name ?? event.path}${event.partial === true ? "(partial)" : ""}`)
      .sort();
    assert.deepEqual(evidence, [
      "file-read:.agents/skills/meerkat-cli/SKILL.md",
      "file-read:.agents/skills/pdf/SKILL.md(partial)",
      "slash:pdf",
    ]);
  });
});

describe("pi session — BM-10 tool-aware semantic watchdog", () => {
  it("suppresses idle budget between tool_execution_start and tool_execution_end and converges true idle hangs", async (t) => {
    const f = fixture(t);
    const bin = join(f.dir, "fake-pi-watchdog");
    writeFileSync(
      bin,
      `#!/usr/bin/env node
      import { createInterface } from "node:readline";
      const rl = createInterface({ input: process.stdin });
      const send = (obj) => console.log(JSON.stringify(obj));
      rl.on("line", (line) => {
        const msg = JSON.parse(line);
        if (msg.type === "get_state") return send({ type: "response", id: msg.id, success: true, data: { sessionId: "pi-wd" } });
        if (msg.type === "abort") return send({ type: "response", id: msg.id, success: true, data: {} });
        if (msg.type === "prompt") {
          send({ type: "response", id: msg.id, success: true, data: {} });
          if (msg.message === "WARMUP") {
            send({ type: "agent_settled" });
            return;
          }
          if (msg.message === "LONG_TOOL") {
            send({ type: "tool_execution_start", toolCallId: "pi-t1", toolName: "bash", args: { command: "sleep 1" } });
            setTimeout(() => {
              send({ type: "tool_execution_end", toolCallId: "pi-t1", toolName: "bash", isError: false });
              send({ type: "message_end", message: { role: "assistant", content: "pi-tool-ok" } });
              send({ type: "agent_settled" });
            }, 260);
          }
        }
      });
      `,
      "utf8",
    );
    chmodSync(bin, 0o755);

    const pool = createPiPool({ opts: {}, bin, log: f.log });
    t.after(() => pool.close());
    const handle = pool.openSession({ cwd: f.project, role: "worker" });
    assert.equal((await handle.send("WARMUP")).ok, true);

    const toolRes = await handle.send("LONG_TOOL", {
      idleTimeoutMs: 120,
      toolTimeoutMs: 800,
      watchdogTickMs: 20,
    });
    assert.equal(toolRes.ok, true, toolRes.error);
    assert.equal(toolRes.result, "pi-tool-ok");

    const hangRes = await handle.send("HANG", {
      idleTimeoutMs: 120,
      toolTimeoutMs: 800,
      watchdogTickMs: 20,
    });
    assert.equal(hangRes.ok, false);
    assert.equal(hangRes.timedOut, true);
    assert.equal(hangRes.timeoutKind, "idle");
  });
});

describe("pi session capabilities — BM-11 opt-in undetectable resumeRejected and terminalObserved", () => {
  it("stays fail-closed unknown for resumeRejected (opt-in undetectable) while observing agent_settled", async (t) => {
    const f = fixture(t);
    const pool = createPiPool({ opts: {}, bin: f.bin, log: f.log });
    t.after(() => pool.close());

    assert.equal(pool.declaredCapabilities.resumeRejectionUndetectable, true);
    assert.equal(pool.declaredCapabilities.resumeRejected, false);
    assert.equal(pool.declaredCapabilities.terminalObserved, true);
    assert.equal(pool.declaredCapabilities.supplement, false);

    const handle = pool.openSession({ cwd: f.project, sessionId: "pi-saved-1", role: "worker" });
    assert.equal(handle.capabilities.resumeRejected, null);
    assert.equal(handle.capabilities.supplement, null);
    assert.equal((await invokeSupplement(handle, { text: "steer" })).supported, false);

    const outcome = await handle.send("hello", { timeoutMs: 5000 });
    assert.equal(outcome.ok, true, outcome.error);
    assert.equal(outcome.terminalObserved, true);
    assert.equal(invokeTerminalObserved(handle).observed, true);
    assert.equal(outcome.resumeVerdict, RESUME_VERDICT.UNKNOWN);

    // Even after a resumed turn completes, pi stays fail-closed unknown (never optimistic not_rejected).
    const verdict = invokeResumeRejected(handle);
    assert.equal(verdict.verdict, RESUME_VERDICT.UNKNOWN);
    assert.equal(verdict.checked, false);
    assert.equal(verdict.rejected, false);
    assert.equal(verdict.supported, false);
    assert.equal(verdict.optInUndetectable, true);
    assert.equal(verdict.reason, CAPABILITY_REASON.BACKEND_UNDETECTABLE_OPT_IN);

    const hung = await handle.send("HANG", { timeoutMs: 120 });
    assert.equal(hung.timedOut, true);
    assert.equal(hung.terminalObserved, false);
    assert.equal(invokeTerminalObserved(handle).observed, false);
  });

  it("injects --model on session open when a valid model id is requested and rejects flags (ADR 0055)", async (t) => {
    const argsWithModel = sessionArgs({ role: "worker", model: "anthropic/claude-sonnet-4-6" });
    assert.equal(argsWithModel[argsWithModel.indexOf("--model") + 1], "anthropic/claude-sonnet-4-6");
    assert.equal(sessionArgs({ role: "worker", model: "-bad" }).includes("--model"), false);

    const f = fixture(t);
    const pool = createPiPool({ opts: {}, bin: f.bin, log: f.log });
    t.after(() => pool.close());
    const handle = pool.openSession({ cwd: f.project, role: "worker", model: "anthropic/claude-sonnet-4-6" });
    const res = await handle.send("hello", { timeoutMs: 5000 });
    assert.equal(res.ok, true);
    const argv = JSON.parse(readFileSync(join(f.dir, "argv.jsonl"), "utf8").trim().split("\n")[0]);
    assert.equal(argv[argv.indexOf("--model") + 1], "anthropic/claude-sonnet-4-6");
  });
});
