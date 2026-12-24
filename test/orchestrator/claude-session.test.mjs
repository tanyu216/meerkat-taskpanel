/**
 * The Claude resident-session adapter, driven by a fake CLI.
 *
 * The fake speaks the same stream-json shape: an init event, one `result` per
 * user message, and a tool result carrying `agentId:` for the ledger.
 *
 * Run with: node --test
 */

import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { mergeEnv, prependPath, rmSyncSafe, splitPathEnv, writeFakeCli } from "../helpers/cross-platform.mjs";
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
import { createClaudePool, sessionArgs, usageFromResult } from "../../src/orchestrator/actor-kinds/claude.mjs";

const FAKE = `#!/usr/bin/env node
import { appendFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { createInterface } from "node:readline";

const base = dirname(process.argv[1]);
const args = process.argv.slice(2);
const resume = args.indexOf("--resume");
let sid = resume === -1 ? "sid-fake-1" : args[resume + 1];
appendFileSync(join(base, "pids"), process.pid + "\\n");
appendFileSync(join(base, "argv.jsonl"), JSON.stringify(args) + "\\n");
appendFileSync(join(base, "cwd"), process.cwd() + "\\n");
appendFileSync(join(base, "env.jsonl"), JSON.stringify({ kind: process.env.TASKCTL_ACTOR_KIND, agent: process.env.TASKCTL_AGENT, path: process.env.PATH }) + "\\n");

process.stdout.write(JSON.stringify({ type: "system", subtype: "init", session_id: sid, model: "deepseek-flash", claude_code_version: "2.1.292" }) + "\\n");
const rl = createInterface({ input: process.stdin });
rl.on("line", (line) => {
  const message = JSON.parse(line);
  const text = String(message.message?.content ?? "");
  process.stdout.write(JSON.stringify({
    type: "assistant",
    session_id: sid,
    message: { content: [{ type: "text", text: "working" }] },
  }) + "\\n");
  if (text.includes("SPAWN")) {
    process.stdout.write(JSON.stringify({
      type: "user",
      session_id: sid,
      message: { content: [{ type: "tool_result", content: "agentId: a-fake-1" }] },
    }) + "\\n");
  }
  if (text.includes("SKILLS")) {
    const emit = (value) => process.stdout.write(JSON.stringify(value) + "\\n");
    const assistant = (blocks, extra = {}) =>
      emit({ type: "assistant", session_id: sid, ...extra, message: { content: blocks } });
    const user = (blocks, extra = {}) =>
      emit({ type: "user", session_id: sid, ...extra, message: { content: blocks } });
    // Prose names a skill and the tool list carries the string: neither is a call.
    assistant([{ type: "text", text: "I will load \\"meerkat\\"; the tool list says \\"name\\":\\"Skill\\"." }]);
    assistant([
      { type: "tool_use", id: "t1", name: "Skill", input: { skill: "meerkat-cli" } },
      { type: "tool_use", id: "t2", name: "Read", input: { file_path: "/skills/pdf/SKILL.md", limit: 20 } },
      { type: "tool_use", id: "t3", name: "Read", input: { file_path: "/skills/failed/SKILL.md" } },
      { type: "tool_use", id: "t4", name: "Bash", input: { command: "cat /skills/tdd/SKILL.md" } },
      { type: "tool_use", id: "t5", name: "Grep", input: { pattern: "x", path: "/skills/grep/SKILL.md" } },
      { type: "tool_use", id: "t6", name: "Skill", input: { skill: "ghost" } },
      { type: "tool_use", id: "t7", name: "Read", input: { file_path: "/skills/full/SKILL.md" } },
      { type: "tool_use", id: "t8", name: "Glob", input: { pattern: "**/SKILL.md" } },
    ]);
    user([
      { type: "tool_result", tool_use_id: "t1", is_error: false },
      { type: "tool_result", tool_use_id: "t2", is_error: false },
      { type: "tool_result", tool_use_id: "t3", is_error: true },
      { type: "tool_result", tool_use_id: "t4", is_error: false },
      { type: "tool_result", tool_use_id: "t5", is_error: false },
      { type: "tool_result", tool_use_id: "t6", is_error: true },
      { type: "tool_result", tool_use_id: "t7", is_error: false },
      { type: "tool_result", tool_use_id: "t8", is_error: false },
    ]);
    // One command, two markers: one slash event.
    user([{ type: "text", text: "<command-name>/meerkat-cli</command-name>" }], {
      toolUseResult: { commandName: "/meerkat-cli" },
    });
    // A built-in command is emitted; the pool's catalog decides it is no skill.
    user([{ type: "text", text: "<command-name>/help</command-name>" }]);
    // A subagent's Skill call is evidence of its own.
    assistant([{ type: "tool_use", id: "s1", name: "Skill", input: { skill: "superpowers" } }], {
      parent_tool_use_id: "sub-1",
    });
    user([{ type: "tool_result", tool_use_id: "s1", is_error: false }], {
      parent_tool_use_id: "sub-1",
    });
  }
  if (text.includes("TOOL_NO_ID")) {
    process.stdout.write(JSON.stringify({
      type: "assistant",
      session_id: sid,
      message: { content: [{ type: "tool_use", name: "Bash", input: { command: "echo hi" } }] },
    }) + "\\n");
  }
  if (text.includes("HANG")) return;
  if (text.includes("ERR_SUCCESS_SUBTYPE")) {
    process.stdout.write(JSON.stringify({
      type: "result", subtype: "success", is_error: true, session_id: sid,
      result: "API Error: 402 Insufficient Balance",
      // An error result may still carry counters; the adapter publishes them and
      // the pool's all-zero guard decides whether they are credible (TP-0480).
      modelUsage: {
        "deepseek-flash": { inputTokens: 9, outputTokens: 0, cacheReadInputTokens: 0, cacheCreationInputTokens: 0, costUSD: 0 },
      },
      total_cost_usd: 0,
    }) + "\\n");
    return;
  }
  if (text.includes("ERR_NAMED_SUBTYPE")) {
    process.stdout.write(JSON.stringify({
      type: "result", subtype: "error_during_execution", is_error: true, session_id: sid, result: "",
      modelUsage: {
        "deepseek-flash": { inputTokens: 9, outputTokens: 0, cacheReadInputTokens: 0, cacheCreationInputTokens: 0, costUSD: 0 },
      },
      total_cost_usd: 0,
    }) + "\\n");
    return;
  }
  if (text.includes("ERR_NO_SUBTYPE")) {
    process.stdout.write(JSON.stringify({
      type: "result", is_error: true, session_id: sid, result: "",
    }) + "\\n");
    return;
  }
  if (text.includes("INTERRUPTED")) {
    // Measured on 2026-11-25: the loop's claim-cycle exit SIGINTs a finishing
    // turn, and the CLI still writes a terminal error result whose cumulative
    // reading is real for the whole conversation.
    process.stdout.write(JSON.stringify({
      type: "result", subtype: "error_during_execution", is_error: true, session_id: sid,
      result: "",
      total_cost_usd: 0.1059,
      modelUsage: {
        "deepseek-flash": { inputTokens: 20605, outputTokens: 118, cacheReadInputTokens: 0, cacheCreationInputTokens: 0 },
      },
    }) + "\\n");
    return;
  }
  if (text.includes("USAGE_TWO_MODELS")) {
    // Cumulative, two models: the primary is the largest output share, and the
    // top-level total is the SDK's own figure (not the sum of anything we saw).
    process.stdout.write(JSON.stringify({
      type: "result", subtype: "success", is_error: false, session_id: sid, result: "done",
      modelUsage: {
        "gpt-4o-mini": { inputTokens: 100, outputTokens: 10, cacheReadInputTokens: 0, cacheCreationInputTokens: 0, costUSD: 0.02 },
        "deepseek-flash": { inputTokens: 29_765, outputTokens: 26, cacheReadInputTokens: 1_000, cacheCreationInputTokens: 500, costUSD: 0.13 },
      },
      total_cost_usd: 0.15,
    }) + "\\n");
    return;
  }
  if (text.includes("USAGE_ZERO")) {
    // A resume whose transcript totals came back zeroed: a success result with
    // no counter and no cost. The pool must not overwrite a known-good value.
    process.stdout.write(JSON.stringify({
      type: "result", subtype: "success", is_error: false, session_id: sid, result: "done",
      modelUsage: {
        "deepseek-flash": { inputTokens: 0, outputTokens: 0, cacheReadInputTokens: 0, cacheCreationInputTokens: 0, costUSD: 0 },
      },
      total_cost_usd: 0,
    }) + "\\n");
    return;
  }
  if (text.includes("USAGE_RESUME")) {
    process.stdout.write(JSON.stringify({
      type: "result", subtype: "success", is_error: false, session_id: sid, result: "done",
      modelUsage: {
        "deepseek-flash": { inputTokens: 500, outputTokens: 100, cacheReadInputTokens: 50, cacheCreationInputTokens: 0, costUSD: 0.01 },
      },
      total_cost_usd: 0.01,
    }) + "\\n");
    return;
  }
  process.stdout.write(JSON.stringify({
    type: "result", subtype: "success", is_error: false, session_id: sid, result: "done",
  }) + "\\n");
});
`;

function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), "tp-claude-session-"));
  t.after(() => rmSyncSafe(dir));
  const project = join(dir, "project");
  mkdirSync(project, { recursive: true });
  const bin = writeFakeCli(dir, "fake-claude.mjs", FAKE);
  return {
    dir,
    project,
    bin,
    record: join(dir, "pids"),
    argvFile: join(dir, "argv.jsonl"),
    cwdFile: join(dir, "cwd"),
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

describe("claude session environment", () => {
  it("spawns with the session's own kind environment, not the supervisor's", async (t) => {
    const f = fixture(t);
    const pool = createClaudePool({
      opts: {},
      log: f.log,
      bin: f.bin,
      env: mergeEnv(process.env, { TASKCTL_ACTOR_KIND: "codex", PATH: prependPath("/role/bin") }),
    });
    t.after(() => pool.close());
    const handle = pool.openSession({ cwd: f.project, role: "worker" });
    await handle.send("hello");
    await handle.close();
    const env = JSON.parse(readFileSync(f.envFile, "utf8").trim());
    assert.equal(env.kind, "codex", "the session writes as its own kind");
    assert.equal(splitPathEnv(env.path)[0], "/role/bin", "the kind's shim directory leads PATH");
  });

  // TP-0567 — the lane's agent identity rides the open options and lands in the
  // spawned process's env, beside the pinned kind: the shim's `--agent` fallback
  // then resolves to the row's agent even when the model omits the flag.
  it("pins the row's agent beside the kind on the session process", async (t) => {
    const f = fixture(t);
    const pool = createClaudePool({
      opts: {},
      log: f.log,
      bin: f.bin,
      env: withoutAmbientAgent({ ...process.env, TASKCTL_ACTOR_KIND: "claude" }),
    });
    t.after(() => pool.close());
    const handle = pool.openSession({
      cwd: f.project,
      role: "reviewer",
      agentEnv: { TASKCTL_AGENT: "Reviewer" },
    });
    await handle.send("hello");
    await handle.close();
    const env = JSON.parse(readFileSync(f.envFile, "utf8").trim());
    assert.equal(env.agent, "Reviewer", "the lane writes as the row's agent");
    assert.equal(env.kind, "claude", "the kind stays pinned beside the agent");
  });

  it("injects no agent when the open options carry none", async (t) => {
    const f = fixture(t);
    const pool = createClaudePool({
      opts: {},
      log: f.log,
      bin: f.bin,
      // Production pool env carries no TASKCTL_AGENT (kindEnvironment pins only
      // the kind); the session env must not invent one.
      env: withoutAmbientAgent({ ...process.env, TASKCTL_ACTOR_KIND: "claude" }),
    });
    t.after(() => pool.close());
    const handle = pool.openSession({ cwd: f.project, role: "worker" });
    await handle.send("hello");
    await handle.close();
    const env = JSON.parse(readFileSync(f.envFile, "utf8").trim());
    assert.equal(env.agent, undefined, "no agentEnv, no TASKCTL_AGENT on the child");
  });
});

describe("claude session args", () => {
  it("uses stream-json, never --bare, and resumes by id", () => {
    const args = sessionArgs({ opts: {}, role: "worker", sessionId: "sid-1" });
    assert.ok(args.includes("--input-format"));
    assert.ok(args.includes("stream-json"));
    assert.ok(args.includes("--output-format"));
    assert.ok(args.includes("--verbose"));
    assert.ok(args.includes("--resume"));
    assert.equal(args[args.indexOf("--resume") + 1], "sid-1");
    assert.equal(args.includes("--bare"), false);
    assert.equal(args[args.indexOf("--permission-mode") + 1], "bypassPermissions");
    assert.equal(args.includes("--allowedTools"), false);
    assert.equal(args.includes("--disallowedTools"), false, "a full lane passes no deny list");
  });

  it("appends the card system prompt when one is given, and leaves the argv alone otherwise", () => {
    const args = sessionArgs({ opts: {}, role: "worker", systemPrompt: "CARD CONTEXT" });
    const at = args.indexOf("--append-system-prompt");
    assert.ok(at !== -1, "the system prompt reaches the CLI");
    assert.equal(args[at + 1], "CARD CONTEXT");
    assert.equal(
      sessionArgs({ opts: {}, role: "worker" }).includes("--append-system-prompt"),
      false,
    );
  });

  it("loads the role skill into the appended system prompt, ahead of the card context", (t) => {
    const f = fixture(t);
    const skillDir = join(f.dir, "roles", "linus");
    mkdirSync(skillDir, { recursive: true });
    const skillPath = join(skillDir, "SKILL.md");
    writeFileSync(skillPath, "---\nname: linus\n---\n\n# Linus role\n", "utf8");
    const args = sessionArgs({
      opts: {},
      role: "worker",
      skillPath,
      systemPrompt: "CARD CONTEXT",
    });
    assert.equal(
      args.filter((value) => value === "--append-system-prompt").length,
      1,
      "the CLI documents one <prompt> value, so skill and card context share it",
    );
    const text = args[args.indexOf("--append-system-prompt") + 1];
    assert.ok(text.includes(`Skill directory: ${skillDir}.`), text);
    assert.match(text, /Relative paths in this skill resolve against that directory/);
    assert.match(text, /# Linus role/);
    assert.ok(
      text.indexOf("# Linus role") < text.indexOf("CARD CONTEXT"),
      "the skill comes first; the card context follows it",
    );
  });

  it("contributes no skill text when the skill file is missing", () => {
    const args = sessionArgs({
      opts: {},
      role: "worker",
      skillPath: "/no/such/role/SKILL.md",
      systemPrompt: "CARD CONTEXT",
    });
    assert.equal(args[args.indexOf("--append-system-prompt") + 1], "CARD CONTEXT");
  });

  it("runs every lane with permissions bypassed by default", () => {
    for (const role of ["director", "worker", "reviewer"]) {
      const args = sessionArgs({ opts: {}, role });
      assert.equal(
        args[args.indexOf("--permission-mode") + 1],
        "bypassPermissions",
        `${role} runs unattended with the full tool set`,
      );
      assert.equal(args.includes("--allowedTools"), false, "no lane carries an allow list");
    }
  });

  it("denies the read-only lanes' write tools", () => {
    for (const role of ["director", "reviewer"]) {
      const args = sessionArgs({ opts: {}, role });
      assert.equal(
        args[args.indexOf("--disallowedTools") + 1],
        "Edit,Write,NotebookEdit",
        `${role} may not write`,
      );
    }
    assert.equal(
      sessionArgs({ opts: {}, role: "worker" }).includes("--disallowedTools"),
      false,
      "the worker keeps every tool",
    );
  });

  it("leaves the subagent tool available to every lane", () => {
    // ADR 0020: a card session may spawn subagents. A read-only lane's deny
    // list removes only the write tools, so `Agent` survives there too.
    for (const role of ["director", "reviewer"]) {
      const args = sessionArgs({ opts: {}, role });
      assert.doesNotMatch(args[args.indexOf("--disallowedTools") + 1], /\bAgent\b/);
    }
    for (const role of ["director", "worker", "reviewer"]) {
      assert.equal(
        sessionArgs({ opts: {}, role }).includes("--allowedTools"),
        false,
        "no lane enumerates tools, so nothing can omit Agent",
      );
    }
  });
});

describe("claude resident session", () => {
  it("keeps one process across two turns and reuses the session id", async (t) => {
    const f = fixture(t);
    const events = [];
    const pool = createClaudePool({
      opts: {},
      bin: f.bin,
      log: f.log,
      onEvent: (event) => events.push(event),
    });
    t.after(() => pool.close());
    const session = pool.openSession({ cwd: f.project, role: "worker" });
    const first = await session.send("first", { timeoutMs: 5000 });
    const second = await session.send("SPAWN second", { timeoutMs: 5000 });
    assert.equal(first.ok, true, first.error);
    assert.equal(second.ok, true, second.error);
    assert.equal(first.sessionId, "sid-fake-1");
    assert.equal(second.sessionId, first.sessionId);

    const pids = readFileSync(f.record, "utf8").trim().split("\n");
    assert.equal(new Set(pids).size, 1, "two turns must share one process");
    const argv = JSON.parse(readFileSync(f.argvFile, "utf8").trim().split("\n")[0]);
    assert.ok(argv.includes("--input-format"));
    assert.ok(argv.includes("stream-json"));
    assert.equal(argv.includes("--bare"), false);
    assert.equal(realpathSync(readFileSync(f.cwdFile, "utf8").trim()), realpathSync(f.project));
    await session.close();
  });

  it("passes the formatted card system prompt to the spawn at open time", async (t) => {
    const f = fixture(t);
    const pool = createClaudePool({ opts: {}, bin: f.bin, log: f.log });
    t.after(() => pool.close());
    const session = pool.openSession({ cwd: f.project, role: "worker", systemPrompt: "CARD CONTEXT" });
    const outcome = await session.send("hello", { timeoutMs: 5000 });
    assert.equal(outcome.ok, true, outcome.error);
    const argv = JSON.parse(readFileSync(f.argvFile, "utf8").trim().split("\n")[0]);
    assert.equal(argv[argv.indexOf("--append-system-prompt") + 1], "CARD CONTEXT");
    await session.close();
  });

  it("passes the role skill to the spawn at open time", async (t) => {
    const f = fixture(t);
    const skillDir = join(f.dir, "roles", "reviewer");
    mkdirSync(skillDir, { recursive: true });
    const skillPath = join(skillDir, "SKILL.md");
    writeFileSync(skillPath, "---\nname: reviewer\n---\n\n# Reviewer role\n", "utf8");
    const pool = createClaudePool({ opts: {}, bin: f.bin, log: f.log });
    t.after(() => pool.close());
    const session = pool.openSession({ cwd: f.project, role: "reviewer", skillPath });
    const outcome = await session.send("hello", { timeoutMs: 5000 });
    assert.equal(outcome.ok, true, outcome.error);
    const argv = JSON.parse(readFileSync(f.argvFile, "utf8").trim().split("\n")[0]);
    const text = argv[argv.indexOf("--append-system-prompt") + 1];
    assert.ok(text.includes(`Skill directory: ${skillDir}.`), text);
    assert.match(text, /# Reviewer role/);
    await session.close();
  });

  it("passes the stored session id back as --resume", async (t) => {
    const f = fixture(t);
    const pool = createClaudePool({ opts: {}, bin: f.bin, log: f.log });
    t.after(() => pool.close());
    const session = pool.openSession({ cwd: f.project, sessionId: "sid-old", role: "worker" });
    const outcome = await session.send("hello", { timeoutMs: 5000 });
    assert.equal(outcome.ok, true, outcome.error);
    assert.equal(outcome.sessionId, "sid-old");
    const argv = JSON.parse(readFileSync(f.argvFile, "utf8").trim().split("\n")[0]);
    assert.equal(argv[argv.indexOf("--resume") + 1], "sid-old");
    await session.close();
  });

  it("names the contradictory is_error + subtype=success result instead of echoing \"success\"", async (t) => {
    // The CLI reports an API-level failure as `is_error: true` with
    // `subtype: "success"`. Taking the subtype at face value wrote the literal
    // `success` into every failure line (TP-0291 leftovers L2).
    const f = fixture(t);
    const pool = createClaudePool({ opts: {}, bin: f.bin, log: f.log });
    t.after(() => pool.close());
    const session = pool.openSession({ cwd: f.project, role: "worker" });
    const outcome = await session.send("ERR_SUCCESS_SUBTYPE", { timeoutMs: 5000 });
    assert.equal(outcome.ok, false, "is_error still fails the turn");
    assert.notEqual(outcome.error, "success", "the subtype named no error; it must not be echoed");
    assert.equal(outcome.error, "is_error with subtype success");
    await session.close();
  });

  it("keeps a named error subtype as the error text", async (t) => {
    const f = fixture(t);
    const pool = createClaudePool({ opts: {}, bin: f.bin, log: f.log });
    t.after(() => pool.close());
    const session = pool.openSession({ cwd: f.project, role: "worker" });
    const outcome = await session.send("ERR_NAMED_SUBTYPE", { timeoutMs: 5000 });
    assert.equal(outcome.ok, false);
    assert.equal(outcome.error, "error_during_execution");
    await session.close();
  });

  it("falls back to a generic error name when the result has no subtype", async (t) => {
    const f = fixture(t);
    const pool = createClaudePool({ opts: {}, bin: f.bin, log: f.log });
    t.after(() => pool.close());
    const session = pool.openSession({ cwd: f.project, role: "worker" });
    const outcome = await session.send("ERR_NO_SUBTYPE", { timeoutMs: 5000 });
    assert.equal(outcome.ok, false);
    assert.equal(outcome.error, "error");
    await session.close();
  });

  it("times a hung turn out and interrupts it", async (t) => {
    const f = fixture(t);
    const pool = createClaudePool({ opts: {}, bin: f.bin, log: f.log });
    t.after(() => pool.close());
    const session = pool.openSession({ cwd: f.project, role: "worker" });
    const outcome = await session.send("HANG", { timeoutMs: 150 });
    assert.equal(outcome.ok, false);
    assert.match(outcome.error, /timed out/);
    await session.close();
  });

  it("reports a missing agent binary instead of hanging", async (t) => {
    const f = fixture(t);
    const pool = createClaudePool({ opts: {}, bin: join(f.dir, "missing"), log: f.log });
    t.after(() => pool.close());
    const session = pool.openSession({ cwd: f.project, role: "worker" });
    const outcome = await session.send("hello", { timeoutMs: 500 });
    assert.equal(outcome.ok, false);
    assert.match(outcome.error, /spawn error|closed/);
    await session.close();
  });

  it("marks a resume that exits before its result, and not a fresh spawn", async (t) => {
    const f = fixture(t);
    const bin = writeFakeCli(
      f.dir,
      "fail-claude.mjs",
      `import { createInterface } from "node:readline";
const rl = createInterface({ input: process.stdin });
rl.on("line", () => process.exit(1));`,
    );
    const pool = createClaudePool({ opts: {}, bin, log: () => {} });
    t.after(() => pool.close());
    const resumed = pool.openSession({ cwd: f.project, sessionId: "sid-old", role: "worker" });
    const failed = await resumed.send("resume", { timeoutMs: 5000 });
    assert.equal(failed.ok, false);
    assert.equal(failed.resumeFailed, true, "a resume id that exits before a result is a resume failure");
    await resumed.close();

    const freshPool = createClaudePool({ opts: {}, bin, log: () => {} });
    t.after(() => freshPool.close());
    const fresh = freshPool.openSession({ cwd: f.project, role: "worker" });
    const freshOutcome = await fresh.send("start", { timeoutMs: 5000 });
    assert.equal(freshOutcome.ok, false);
    assert.equal(freshOutcome.resumeFailed, false, "a fresh spawn failure is not a resume failure");
    await fresh.close();
  });
});

describe("claude session telemetry — the model", () => {
  it("publishes the runtime-reported model on the init event, never the harness kind", async (t) => {
    const f = fixture(t);
    const events = [];
    const pool = createClaudePool({
      opts: {},
      log: f.log,
      bin: f.bin,
      onEvent: (event) => events.push(event),
    });
    t.after(() => pool.close());
    const handle = pool.openSession({ cwd: f.project, role: "worker" });
    await handle.send("hello");
    await handle.close();
    const init = events.find((event) => event.type === "init");
    assert.ok(init, `no init event: ${JSON.stringify(events)}`);
    assert.equal(init.sessionId, "sid-fake-1");
    assert.equal(init.model, "deepseek-flash", "the LLM the runtime ran, not `claude`");
    assert.equal(init.runtimeVersion, "2.1.292", "the build rides init, so the board can record it at once");
  });
});

describe("claude session telemetry — cumulative tokens (TP-0417 · P2)", () => {
  /** Run one prompt and return the events the adapter published. */
  async function run(t, prompt, { sessionId = null } = {}) {
    const f = fixture(t);
    const events = [];
    const pool = createClaudePool({
      opts: {},
      log: f.log,
      bin: f.bin,
      onEvent: (event) => events.push(event),
    });
    t.after(() => pool.close());
    const handle = pool.openSession({ cwd: f.project, role: "worker", ...(sessionId === null ? {} : { sessionId }) });
    const outcome = await handle.send(prompt, { timeoutMs: 5000 });
    await handle.close();
    return { events, outcome };
  }

  it("reads the result's cumulative modelUsage and total_cost_usd, never a sum of assistant usage", async (t) => {
    const { events } = await run(t, "USAGE_TWO_MODELS");
    const usage = events.filter((event) => event.type === "usage");
    assert.equal(usage.length, 1, `expected one usage reading, got ${JSON.stringify(usage)}`);
    assert.deepEqual(usage[0].tokens, { input: 29_865, output: 36, cacheRead: 1_000, cacheWrite: 500 });
    assert.equal(usage[0].costUsd, 0.15, "the SDK's total_cost_usd, not a re-sum");
    assert.deepEqual(usage[0].models, ["deepseek-flash", "gpt-4o-mini"], "ordered by output-token share");
    assert.equal(usage[0].cumulative, true);
    assert.equal(usage[0].tokenSource, "runtime-report");
    assert.equal(usage[0].runtimeVersion, "2.1.292", "the init build rides the reading");
    assert.equal(usage[0].sessionId, "sid-fake-1");
  });

  it("publishes the reading an error result carries — a failed turn is still a measurement", async (t) => {
    const { events } = await run(t, "INTERRUPTED");
    const usage = events.filter((event) => event.type === "usage");
    assert.equal(usage.length, 1, `expected one usage reading, got ${JSON.stringify(events)}`);
    assert.deepEqual(usage[0].tokens, { input: 20_605, output: 118, cacheRead: 0, cacheWrite: 0 });
    assert.equal(usage[0].costUsd, 0.1059, "the cumulative SDK total the error result still carries");
    assert.deepEqual(usage[0].models, ["deepseek-flash"]);
    assert.equal(usage[0].runtimeVersion, "2.1.292", "the init build rides the reading");
  });

  it("publishes an error result's zeroed snapshot too — the pool's guard decides credibility", async (t) => {
    for (const prompt of ["ERR_SUCCESS_SUBTYPE", "ERR_NAMED_SUBTYPE"]) {
      const { events, outcome } = await run(t, prompt);
      assert.equal(outcome.ok, false, `${prompt} still fails the turn`);
      const usage = events.find((event) => event.type === "usage");
      assert.ok(usage, `${prompt} carried modelUsage but published no reading`);
      assert.deepEqual(usage.tokens, { input: 9, output: 0, cacheRead: 0, cacheWrite: 0 });
    }
    // A result with no `modelUsage` at all is not a reading.
    const { events } = await run(t, "ERR_NO_SUBTYPE");
    assert.equal(
      events.some((event) => event.type === "usage"),
      false,
      `a result with no modelUsage published a reading: ${JSON.stringify(events)}`,
    );
  });

  it("publishes a zeroed success result as-is — refusing it needs the previous value, so the pool decides", async (t) => {
    const { events } = await run(t, "USAGE_ZERO");
    const usage = events.find((event) => event.type === "usage");
    assert.ok(usage, "the adapter hands the reading over");
    assert.deepEqual(usage.tokens, { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 });
    assert.equal(usage.costUsd, 0);
  });

  it("reports a resumed conversation's cumulative totals, never adding them to a previous turn", async (t) => {
    const { events } = await run(t, "USAGE_RESUME", { sessionId: "sid-old" });
    const usage = events.find((event) => event.type === "usage");
    assert.ok(usage);
    assert.equal(usage.sessionId, "sid-old");
    assert.deepEqual(usage.tokens, { input: 500, output: 100, cacheRead: 50, cacheWrite: 0 });
    assert.equal(usage.costUsd, 0.01);
  });

  it("rejects only structurally: a non-result, or a result with no usable modelUsage", () => {
    assert.equal(usageFromResult({ type: "assistant" }), null);
    assert.equal(usageFromResult({ type: "result", subtype: "success" }), null);
    assert.equal(usageFromResult({ type: "result", subtype: "success", modelUsage: [] }), null);
    assert.equal(usageFromResult({ type: "result", modelUsage: "oops" }), null);
    // `is_error` and a non-success subtype answer "did the turn succeed", not
    // "is this a reading"; the pool's zero guard decides credibility.
    const stopped = usageFromResult({
      type: "result",
      subtype: "error_during_execution",
      is_error: true,
      modelUsage: { m: { inputTokens: 1 } },
    });
    assert.deepEqual(stopped.tokens, { input: 1, output: 0, cacheRead: 0, cacheWrite: 0 });
  });

  it("falls back to the per-model cost sum, and reports an unknown cost as null", () => {
    const summed = usageFromResult({
      type: "result",
      subtype: "success",
      modelUsage: {
        a: { inputTokens: 1, outputTokens: 1, cacheReadInputTokens: 0, cacheCreationInputTokens: 0, costUSD: 0.2 },
        b: { inputTokens: 1, outputTokens: 2, cacheReadInputTokens: 0, cacheCreationInputTokens: 0, costUSD: 0.3 },
      },
    });
    assert.equal(summed.costUsd, 0.5);
    assert.deepEqual(summed.models, ["b", "a"], "larger output share first");
    const unknown = usageFromResult({
      type: "result",
      subtype: "success",
      modelUsage: { a: { inputTokens: 1, outputTokens: 1 } },
    });
    assert.equal(unknown.costUsd, null, "an unknown cost is not a free one");
  });
});

describe("claude session telemetry — the skill evidence (TP-0419)", () => {
  it("emits only correlated, structured loads and drops failures and path-only mentions", async (t) => {
    const f = fixture(t);
    const events = [];
    const pool = createClaudePool({
      opts: {},
      log: f.log,
      bin: f.bin,
      onEvent: (event) => events.push(event),
    });
    t.after(() => pool.close());
    const handle = pool.openSession({ cwd: f.project, role: "worker" });
    const outcome = await handle.send("SKILLS", { timeoutMs: 5000 });
    assert.equal(outcome.ok, true, outcome.error);
    await handle.close();

    const evidence = events
      .filter((event) => event.type === "skill")
      .map((event) => `${event.source}:${event.name ?? event.path}${event.partial === true ? "(partial)" : ""}${event.via === "subagent" ? "@subagent" : ""}`)
      .sort();
    assert.deepEqual(evidence, [
      "file-read:/skills/full/SKILL.md",
      "file-read:/skills/pdf/SKILL.md(partial)",
      "file-read:/skills/tdd/SKILL.md",
      "skill-tool:meerkat-cli",
      "skill-tool:superpowers@subagent",
      "slash:help",
      "slash:meerkat-cli",
    ]);
  });

  it("counts tool_use blocks in toolsObserved even when block.id is missing (BM-09)", async (t) => {
    const f = fixture(t);
    const pool = createClaudePool({ opts: {}, log: f.log, bin: f.bin });
    t.after(() => pool.close());
    const handle = pool.openSession({ cwd: f.project, role: "worker" });
    const outcome = await handle.send("TOOL_NO_ID", { timeoutMs: 5000 });
    assert.equal(outcome.ok, true, outcome.error);
    assert.equal(outcome.toolsObserved, 1, "tool_use without string id must still be counted");
    await handle.close();
  });
});

describe("claude session — BM-10 tool-aware semantic watchdog", () => {
  it("suppresses idle budget while any tool_use is in flight and converges true idle hangs", async (t) => {
    const f = fixture(t);
    const bin = writeFakeCli(
      f.dir,
      "fake-claude-watchdog",
      `import { createInterface } from "node:readline";
      const rl = createInterface({ input: process.stdin });
      process.on("SIGINT", () => {});
      rl.on("line", (line) => {
        const msg = JSON.parse(line);
        const prompt = String(msg?.message?.content ?? "");
        if (prompt === "WARMUP") {
          console.log(JSON.stringify({ type: "system", subtype: "init", session_id: "c-wd-1" }));
          console.log(JSON.stringify({ type: "result", subtype: "success", is_error: false, session_id: "c-wd-1", result: "ready" }));
          return;
        }
        if (prompt === "LONG_TOOL") {
          console.log(JSON.stringify({
            type: "assistant",
            session_id: "c-wd-1",
            message: { role: "assistant", content: [{ type: "tool_use", id: "tu-edit-1", name: "Edit", input: { file_path: "a.js" } }] },
          }));
          setTimeout(() => {
            console.log(JSON.stringify({
              type: "user",
              session_id: "c-wd-1",
              message: { role: "user", content: [{ type: "tool_result", tool_use_id: "tu-edit-1", content: "ok" }] },
            }));
            console.log(JSON.stringify({ type: "result", subtype: "success", is_error: false, session_id: "c-wd-1", result: "edited" }));
          }, 260);
          return;
        }
        // HANG emits nothing.
      });`,
    );

    const pool = createClaudePool({ opts: {}, log: f.log, bin });
    t.after(() => pool.close());
    const handle = pool.openSession({ cwd: f.project, role: "worker" });
    assert.equal((await handle.send("WARMUP")).ok, true);

    const toolRes = await handle.send("LONG_TOOL", {
      idleTimeoutMs: 120,
      toolTimeoutMs: 800,
      watchdogTickMs: 20,
    });
    assert.equal(toolRes.ok, true, toolRes.error);
    assert.equal(toolRes.result, "edited");

    const hangRes = await handle.send("HANG", {
      idleTimeoutMs: 120,
      toolTimeoutMs: 800,
      watchdogTickMs: 20,
    });
    assert.equal(hangRes.ok, false);
    assert.equal(hangRes.timedOut, true);
    assert.equal(hangRes.timeoutKind, "idle");
  });

  it("escalates to SIGTERM on idle watchdog timeout when the Claude child ignores SIGINT and marks TerminalObserved on result", async (t) => {
    const f = fixture(t);
    const bin = writeFakeCli(
      f.dir,
      "fake-claude-sigterm",
      `import { createInterface } from "node:readline";
      const rl = createInterface({ input: process.stdin });
      process.on("SIGINT", () => {});
      rl.on("line", (line) => {
        const msg = JSON.parse(line);
        const prompt = String(msg?.message?.content ?? "");
        if (prompt === "RESULT_OK") {
          console.log(JSON.stringify({ type: "system", subtype: "init", session_id: "c-sig-1" }));
          console.log(JSON.stringify({ type: "result", subtype: "success", is_error: false, session_id: "c-sig-1", result: "terminal-ok" }));
          return;
        }
        // HANG ignores SIGINT and never emits result.
      });`,
    );

    const pool = createClaudePool({ opts: { interruptGraceMs: 120 }, log: f.log, bin });
    t.after(() => pool.close());
    const handle = pool.openSession({ cwd: f.project, role: "worker" });

    const okRes = await handle.send("RESULT_OK");
    assert.equal(okRes.ok, true, okRes.error);
    assert.equal(okRes.terminalObserved, true, "real result frame sets TerminalObserved");
    assert.equal(invokeTerminalObserved(handle).observed, true);

    const pid = handle.pid;
    assert.equal(typeof pid, "number");
    const hangRes = await handle.send("HANG", {
      idleTimeoutMs: 100,
      toolTimeoutMs: 800,
      watchdogTickMs: 20,
    });
    assert.equal(hangRes.ok, false);
    assert.equal(hangRes.timedOut, true);
    assert.equal(hangRes.timeoutKind, "idle");
    assert.equal(hangRes.terminalObserved, false);

    const deadline = Date.now() + 2000;
    while (!handle.closed && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 25));
    }
    assert.equal(handle.closed, true, "SIGINT-ignoring hung Claude process must be terminated via SIGTERM");
    let alive = true;
    try {
      process.kill(pid, 0);
    } catch {
      alive = false;
    }
    assert.equal(alive, false, "hung Claude child pid must exit after SIGTERM escalation");
  });
});

describe("claude session capabilities — BM-11 fail-closed contract and tri-state resumeRejected", () => {
  it("distinguishes not_rejected (matching session_id), unknown (pre-init exit), and rejected (mismatched session_id)", async (t) => {
    const f = fixture(t);

    // 1. Checked & not rejected + terminalObserved
    const poolOk = createClaudePool({ opts: {}, bin: f.bin, log: f.log });
    t.after(() => poolOk.close());
    const resumedOk = poolOk.openSession({ cwd: f.project, sessionId: "sid-same", role: "worker" });
    assert.equal(typeof resumedOk.capabilities.supplement, "function");
    const idleSup = await invokeSupplement(resumedOk, { text: "steer" });
    assert.equal(idleSup.ok, false);
    assert.equal(idleSup.supported, true);
    assert.equal(idleSup.reason, "session_closed");

    const okOutcome = await resumedOk.send("hello", { timeoutMs: 5000 });
    assert.equal(okOutcome.ok, true, okOutcome.error);
    assert.equal(okOutcome.terminalObserved, true);
    assert.equal(invokeTerminalObserved(resumedOk).observed, true);
    const vOk = invokeResumeRejected(resumedOk);
    assert.equal(vOk.verdict, RESUME_VERDICT.NOT_REJECTED);
    assert.equal(vOk.checked, true);
    assert.equal(vOk.rejected, false);
    assert.equal(vOk.optInUndetectable, false);

    // Timeout before result => terminalObserved resets to false while resume stays not_rejected
    const hung = await resumedOk.send("HANG", { timeoutMs: 120 });
    assert.equal(hung.timedOut, true);
    assert.equal(hung.terminalObserved, false);
    assert.equal(invokeResumeRejected(resumedOk).verdict, RESUME_VERDICT.NOT_REJECTED);

    // 2. Unable to determine (unknown): exits 1 before emitting any session_id (no prose guessing)
    const exitBin = writeFakeCli(
      f.dir,
      "exit-no-init-claude.mjs",
      `import { createInterface } from "node:readline";
const rl = createInterface({ input: process.stdin });
rl.on("line", () => process.exit(1));`,
    );
    const poolExit = createClaudePool({ opts: {}, bin: exitBin, log: () => {} });
    t.after(() => poolExit.close());
    const resumedUnknown = poolExit.openSession({ cwd: f.project, sessionId: "sid-same", role: "worker" });
    const exitOutcome = await resumedUnknown.send("hello", { timeoutMs: 5000 });
    assert.equal(exitOutcome.ok, false);
    assert.equal(exitOutcome.terminalObserved, false);
    const vUnknown = invokeResumeRejected(resumedUnknown);
    assert.equal(vUnknown.verdict, RESUME_VERDICT.UNKNOWN);
    assert.equal(vUnknown.checked, false);
    assert.equal(vUnknown.rejected, false);
    assert.equal(vUnknown.supported, true);
    assert.notEqual(vUnknown.verdict, vOk.verdict);
    assert.notEqual(vUnknown.checked, vOk.checked);

    // 3. Positively rejected: runtime emits a different session_id
    const mismatchBin = writeFakeCli(
      f.dir,
      "mismatch-claude.mjs",
      `import { createInterface } from "node:readline";
const rl = createInterface({ input: process.stdin });
rl.on("line", () => {
  process.stdout.write(JSON.stringify({ type: "system", subtype: "init", session_id: "sid-other" }) + "\\n");
  process.stdout.write(JSON.stringify({ type: "result", subtype: "success", is_error: false, session_id: "sid-other", result: "ok" }) + "\\n");
});`,
    );
    const poolMis = createClaudePool({ opts: {}, bin: mismatchBin, log: () => {} });
    t.after(() => poolMis.close());
    const resumedMis = poolMis.openSession({ cwd: f.project, sessionId: "sid-expected", role: "worker" });
    const misOutcome = await resumedMis.send("hello", { timeoutMs: 5000 });
    assert.equal(misOutcome.resumeFailed, true);
    assert.equal(misOutcome.resumeVerdict, RESUME_VERDICT.REJECTED);
    const vRej = invokeResumeRejected(resumedMis);
    assert.equal(vRej.verdict, RESUME_VERDICT.REJECTED);
    assert.equal(vRej.checked, true);
    assert.equal(vRej.rejected, true);
    assert.equal(vRej.reason, CAPABILITY_REASON.RESUME_SESSION_ID_MISMATCH);
    assert.equal(misOutcome.resumeRejected, RESUME_VERDICT.REJECTED);

    // 4. Confirmed resume (matching session_id) followed by non-zero crash ->
    //    resumeRejected must stay consistent with resumeVerdict ("not_rejected"), not "unknown".
    const crashAfterConfirmBin = writeFakeCli(
      f.dir,
      "crash-after-confirm-claude.mjs",
      `import { createInterface } from "node:readline";
const rl = createInterface({ input: process.stdin });
rl.on("line", () => {
  process.stdout.write(JSON.stringify({ type: "system", subtype: "init", session_id: "sid-confirmed" }) + "\\n");
  setTimeout(() => process.exit(1), 20);
});`,
    );
    const poolCrashConfirmed = createClaudePool({ opts: {}, bin: crashAfterConfirmBin, log: () => {} });
    t.after(() => poolCrashConfirmed.close());
    const resumedConfirmed = poolCrashConfirmed.openSession({
      cwd: f.project,
      sessionId: "sid-confirmed",
      role: "worker",
    });
    const crashConfirmedOut = await resumedConfirmed.send("hello", { timeoutMs: 5000 });
    assert.equal(crashConfirmedOut.ok, false);
    assert.equal(crashConfirmedOut.resumeVerdict, RESUME_VERDICT.NOT_REJECTED);
    assert.equal(
      crashConfirmedOut.resumeRejected,
      RESUME_VERDICT.NOT_REJECTED,
      "confirmed resume crash must report resumeRejected === not_rejected consistently with resumeVerdict",
    );
  });

  it("injects --model on session open when a valid model id is requested and rejects flag-like values (ADR 0055)", async (t) => {
    const argsWithModel = sessionArgs({ role: "worker", model: "claude-opus-4-6" });
    assert.equal(argsWithModel[argsWithModel.indexOf("--model") + 1], "claude-opus-4-6");
    assert.equal(sessionArgs({ role: "worker", model: "--inject" }).includes("--model"), false);

    const f = fixture(t);
    const pool = createClaudePool({ opts: {}, bin: f.bin, log: () => {} });
    t.after(() => pool.close());
    const handle = pool.openSession({ cwd: f.project, role: "worker", model: "claude-opus-4-6" });
    const res = await handle.send("hello", { timeoutMs: 5000 });
    assert.equal(res.ok, true);
    const argv = JSON.parse(readFileSync(join(f.dir, "argv.jsonl"), "utf8").trim().split("\n")[0]);
    assert.equal(argv[argv.indexOf("--model") + 1], "claude-opus-4-6");
  });

  it("tracks run_in_background tasks and full lastAssistantText on TurnOutcome (TP-0854)", async (t) => {
    const f = fixture(t);
    const bgBin = writeFakeCli(
      f.dir,
      "bg-task-claude.mjs",
      `import { createInterface } from "node:readline";
const rl = createInterface({ input: process.stdin });
let turn = 0;
rl.on("line", () => {
  turn += 1;
  process.stdout.write(JSON.stringify({ type: "system", subtype: "init", session_id: "sid-bg-1" }) + "\\n");
  if (turn === 1) {
    process.stdout.write(JSON.stringify({
      type: "assistant",
      message: {
        content: [
          { type: "tool_use", id: "tu-bg-1", name: "Bash", input: { command: "docker buildx build .", run_in_background: true } },
          { type: "text", text: "Started background docker build; waiting for completion notification." },
        ],
      },
    }) + "\\n");
    process.stdout.write(JSON.stringify({
      type: "user",
      toolUseResult: { backgroundTaskId: "shell-bg-1", status: "running" },
      message: { content: [{ type: "tool_result", tool_use_id: "tu-bg-1", content: "running in background" }] },
    }) + "\\n");
    process.stdout.write(JSON.stringify({ type: "result", is_error: false, result: "waiting" }) + "\\n");
  } else {
    process.stdout.write(JSON.stringify({
      type: "assistant",
      message: {
        content: [
          { type: "tool_use", id: "tu-bg-2", name: "Bash", input: { command: "sleep 1", run_in_background: true } },
        ],
      },
    }) + "\\n");
    process.stdout.write(JSON.stringify({
      type: "user",
      toolUseResult: { backgroundTaskId: "shell-bg-2", status: "running" },
      message: { content: [{ type: "tool_result", tool_use_id: "tu-bg-2", content: "running" }] },
    }) + "\\n");
    process.stdout.write(JSON.stringify({
      type: "system",
      subtype: "task_notification",
      task_id: "shell-bg-2",
      status: "completed",
    }) + "\\n");
    process.stdout.write(JSON.stringify({
      type: "assistant",
      message: { content: [{ type: "text", text: "All background tasks completed." }] },
    }) + "\\n");
    process.stdout.write(JSON.stringify({ type: "result", is_error: false, result: "done" }) + "\\n");
  }
});`,
    );
    const pool = createClaudePool({ opts: {}, bin: bgBin, log: () => {} });
    t.after(() => pool.close());
    const handle = pool.openSession({ cwd: f.project, role: "worker" });

    const first = await handle.send("build image", { timeoutMs: 5000 });
    assert.equal(first.ok, true);
    assert.equal(first.pendingWork, true);
    assert.equal(first.pendingBackgroundTasks.length, 1);
    assert.equal(first.pendingBackgroundTasks[0].name, "Bash");
    assert.match(first.pendingBackgroundTasks[0].command, /docker buildx build/);
    assert.equal(
      first.lastAssistantText,
      "Started background docker build; waiting for completion notification.",
    );

    const second = await handle.send("finish up", { timeoutMs: 5000 });
    assert.equal(second.ok, true);
    assert.equal(second.pendingWork ?? false, false);
    assert.equal(second.lastAssistantText, "All background tasks completed.");
  });

  it("captures lastTool (name, command, exitCode) and sessionExit on TurnOutcome (TP-0862)", async (t) => {
    const f = fixture(t);
    const diagBin = writeFakeCli(
      f.dir,
      "fake-claude-diag.mjs",
      `import { createInterface } from "node:readline";
const rl = createInterface({ input: process.stdin });
rl.on("line", () => {
  process.stdout.write(JSON.stringify({ type: "system", subtype: "init", session_id: "sid-diag-1" }) + "\\n");
  process.stdout.write(JSON.stringify({
    type: "assistant",
    message: {
      content: [
        { type: "tool_use", id: "tu-bash-1", name: "Bash", input: { command: "npm run verify:docker" } },
      ],
    },
  }) + "\\n");
  process.stdout.write(JSON.stringify({
    type: "user",
    toolUseResult: { stdout: "", stderr: "terminated" },
    message: {
      content: [
        { type: "tool_result", tool_use_id: "tu-bash-1", is_error: true, content: "Exit code 143\\nSIGTERM" },
      ],
    },
  }) + "\\n");
  process.stdout.write(JSON.stringify({
    type: "assistant",
    message: { content: [{ type: "text", text: "Command exited with 143." }] },
  }) + "\\n");
  process.stdout.write(JSON.stringify({ type: "result", is_error: false, result: "Command exited with 143." }) + "\\n");
});`,
    );
    const pool = createClaudePool({ opts: {}, bin: diagBin, log: () => {} });
    t.after(() => pool.close());
    const handle = pool.openSession({ cwd: f.project, role: "worker" });

    const out = await handle.send("run verify", { timeoutMs: 5000 });
    assert.equal(out.ok, true);
    assert.equal(out.sessionExit, "alive");
    assert.ok(out.lastTool, "TurnOutcome must capture lastTool");
    assert.equal(out.lastTool.name, "Bash");
    assert.equal(out.lastTool.command, "npm run verify:docker");
    assert.equal(out.lastTool.exitCode, 143);
    assert.equal(out.lastTool.isError, true);
    assert.equal(out.lastTool.completed, true);
    assert.ok(typeof out.turnDurationMs === "number" && out.turnDurationMs >= 0);
  });
});
