/**
 * The Antigravity resident-session adapter (`agy acp`), driven by a fake ACP server.
 *
 * The fake speaks ACP JSON-RPC 2.0 over LF-delimited stdio: initialize,
 * session/new, session/resume (and session/load fallback), session/prompt with
 * streamed session/update notifications, session/request_permission,
 * session/cancel, and session/close.
 *
 * Run with: node --test test/orchestrator/antigravity-session.test.mjs
 */

import assert from "node:assert/strict";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";

import {
  acpServerArgs,
  createAntigravityPool,
  permissionReply,
  promptParams,
  sessionNewParams,
  sessionResumeParams,
  skillSystemPrompt,
  usageFromPayload,
} from "../../src/orchestrator/actor-kinds/antigravity.mjs";

const FAKE = `#!/usr/bin/env node
import { appendFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { createInterface } from "node:readline";

const base = dirname(process.argv[1]);
appendFileSync(join(base, "pids"), process.pid + "\\n");
appendFileSync(join(base, "argv.jsonl"), JSON.stringify(process.argv.slice(2)) + "\\n");
appendFileSync(join(base, "env.jsonl"), JSON.stringify({ kind: process.env.TASKCTL_ACTOR_KIND, agent: process.env.TASKCTL_AGENT }) + "\\n");

const noResume = process.env.FAKE_NO_RESUME === "1";
const mismatchResume = process.env.FAKE_MISMATCH_RESUME === "1";

let nextSession = 1;
const sessions = new Map();
const pendingPrompts = new Map();
let nextServerReq = 1000;
const serverReqs = new Map();

const send = (value) => process.stdout.write(JSON.stringify(value) + "\\n");
const rl = createInterface({ input: process.stdin });

rl.on("line", (line) => {
  const msg = JSON.parse(line);
  // Response from client to a server-initiated request (e.g. session/request_permission)
  if (msg.id !== undefined && msg.method === undefined) {
    const cb = serverReqs.get(msg.id);
    if (cb !== undefined) {
      serverReqs.delete(msg.id);
      cb(msg.result);
    }
    return;
  }

  if (msg.method === "initialize") {
    appendFileSync(join(base, "init.jsonl"), JSON.stringify(msg.params) + "\\n");
    send({
      jsonrpc: "2.0",
      id: msg.id,
      result: {
        protocolVersion: 1,
        agentInfo: { name: "Antigravity ACP Server", version: "1.5.23" },
        agentCapabilities: {
          loadSession: true,
          sessionCapabilities: { resume: {}, close: {}, load: {} },
          _meta: { antigravity: { systemPrompt: { append: true } } },
        },
      },
    });
    return;
  }

  if (msg.method === "session/new") {
    appendFileSync(join(base, "sessions.jsonl"), JSON.stringify({ method: msg.method, params: msg.params }) + "\\n");
    const sid = "agy-" + nextSession++;
    sessions.set(sid, { cwd: msg.params?.cwd ?? process.cwd() });
    send({
      jsonrpc: "2.0",
      id: msg.id,
      result: { sessionId: sid, models: { currentModelId: "gemini-3-pro" } },
    });
    return;
  }

  if (msg.method === "session/resume") {
    appendFileSync(join(base, "sessions.jsonl"), JSON.stringify({ method: msg.method, params: msg.params }) + "\\n");
    if (noResume) {
      send({ jsonrpc: "2.0", id: msg.id, error: { code: -32601, message: "Method not found" } });
      return;
    }
    const sid = mismatchResume ? "agy-different" : String(msg.params?.sessionId ?? "agy-" + nextSession++);
    sessions.set(sid, { cwd: msg.params?.cwd ?? process.cwd() });
    send({
      jsonrpc: "2.0",
      id: msg.id,
      result: { sessionId: sid, models: { currentModelId: "gemini-3-pro" } },
    });
    return;
  }

  if (msg.method === "session/load") {
    appendFileSync(join(base, "sessions.jsonl"), JSON.stringify({ method: msg.method, params: msg.params }) + "\\n");
    const sid = String(msg.params?.sessionId ?? "agy-" + nextSession++);
    sessions.set(sid, { cwd: msg.params?.cwd ?? process.cwd() });
    send({
      jsonrpc: "2.0",
      id: msg.id,
      result: { sessionId: sid, models: { currentModelId: "gemini-3-pro" } },
    });
    return;
  }

  if (msg.method === "session/close") {
    appendFileSync(join(base, "closed.jsonl"), JSON.stringify(msg.params) + "\\n");
    sessions.delete(msg.params?.sessionId);
    send({ jsonrpc: "2.0", id: msg.id, result: {} });
    return;
  }

  if (msg.method === "session/cancel") {
    appendFileSync(join(base, "cancelled.jsonl"), JSON.stringify(msg.params) + "\\n");
    const pendingId = pendingPrompts.get(msg.params?.sessionId);
    if (pendingId !== undefined) {
      pendingPrompts.delete(msg.params?.sessionId);
      send({ jsonrpc: "2.0", id: pendingId, result: { stopReason: "cancelled" } });
    }
    return;
  }

  if (msg.method === "session/prompt") {
    const sid = msg.params?.sessionId;
    const text = String(msg.params?.prompt?.[0]?.text ?? "");
    const finishPrompt = () => {
      if (text.includes("HANG")) {
        pendingPrompts.set(sid, msg.id);
        return;
      }
      if (text.includes("SKILLS")) {
        // 1) Successful read_file of SKILL.md (partial)
        send({
          jsonrpc: "2.0",
          method: "session/update",
          params: {
            sessionId: sid,
            update: {
              sessionUpdate: "tool_call",
              toolCallId: "tc-1",
              toolName: "read_file",
              kind: "read",
              status: "in_progress",
              rawInput: { Path: ".gemini/config/skills/linus/SKILL.md", StartLine: 1, EndLine: 40 },
            },
          },
        });
        send({
          jsonrpc: "2.0",
          method: "session/update",
          params: {
            sessionId: sid,
            update: { sessionUpdate: "tool_call_update", toolCallId: "tc-1", status: "completed" },
          },
        });
        // 2) Successful run_command cat SKILL.md
        send({
          jsonrpc: "2.0",
          method: "session/update",
          params: {
            sessionId: sid,
            update: {
              sessionUpdate: "tool_call",
              toolCallId: "tc-2",
              toolName: "run_command",
              kind: "execute",
              status: "completed",
              rawInput: { CommandLine: "cat .agents/skills/meerkat-cli/SKILL.md" },
            },
          },
        });
        // 3) Failed read_file — must not be counted
        send({
          jsonrpc: "2.0",
          method: "session/update",
          params: {
            sessionId: sid,
            update: {
              sessionUpdate: "tool_call",
              toolCallId: "tc-3",
              toolName: "read_file",
              kind: "read",
              status: "in_progress",
              rawInput: { Path: ".gemini/config/skills/broken/SKILL.md" },
            },
          },
        });
        send({
          jsonrpc: "2.0",
          method: "session/update",
          params: {
            sessionId: sid,
            update: { sessionUpdate: "tool_call_update", toolCallId: "tc-3", status: "failed" },
          },
        });
        // 4) Non-reader shell command (grep) — must not be counted
        send({
          jsonrpc: "2.0",
          method: "session/update",
          params: {
            sessionId: sid,
            update: {
              sessionUpdate: "tool_call",
              toolCallId: "tc-4",
              toolName: "run_command",
              kind: "execute",
              status: "completed",
              rawInput: { CommandLine: "grep name .agents/skills/meerkat-cli/SKILL.md" },
            },
          },
        });
      }
      if (text.includes("USAGE")) {
        send({
          jsonrpc: "2.0",
          method: "session/update",
          params: {
            sessionId: sid,
            update: {
              sessionUpdate: "usage_update",
              usage: { inputTokens: 120, outputTokens: 45, cachedReadTokens: 30, cachedWriteTokens: 5, cost: { amount: 0.012 } },
            },
          },
        });
      }
      send({
        jsonrpc: "2.0",
        method: "session/update",
        params: {
          sessionId: sid,
          update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "hello " } },
        },
      });
      send({
        jsonrpc: "2.0",
        method: "session/update",
        params: {
          sessionId: sid,
          update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "world" } },
        },
      });
      if (text.includes("REFUSE")) {
        send({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "refusal" } });
        return;
      }
      send({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn" } });
    };

    if (text.includes("PERMISSION")) {
      const reqId = nextServerReq++;
      serverReqs.set(reqId, (reply) => {
        appendFileSync(join(base, "permissions.jsonl"), JSON.stringify(reply) + "\\n");
        finishPrompt();
      });
      send({
        jsonrpc: "2.0",
        id: reqId,
        method: "session/request_permission",
        params: {
          sessionId: sid,
          options: [
            { optionId: "deny-1", kind: "reject_once", name: "Deny" },
            { optionId: "allow-once-1", kind: "allow_once", name: "Allow once" },
            { optionId: "allow-always-1", kind: "allow_always", name: "Allow always" },
          ],
        },
      });
      return;
    }

    finishPrompt();
  }
});
`;

function makeFake() {
  const dir = mkdtempSync(join(tmpdir(), "tp-agy-fake-"));
  const bin = join(dir, "agy");
  writeFileSync(bin, FAKE);
  chmodSync(bin, 0o755);
  return { dir, bin };
}

describe("antigravity adapter — pure helpers", () => {
  it("builds ACP server argv with stdio and dangerously-skip-permissions", () => {
    assert.deepEqual(acpServerArgs(), ["acp", "--stdio", "--dangerously-skip-permissions"]);
  });

  it("assembles skillSystemPrompt from SKILL.md and card systemPrompt", () => {
    const dir = mkdtempSync(join(tmpdir(), "tp-agy-skill-"));
    try {
      const skillPath = join(dir, "SKILL.md");
      writeFileSync(skillPath, "# Role Skill\nFollow the board.\n");
      const combined = skillSystemPrompt(skillPath, "Card context.");
      assert.ok(combined.includes(`Skill directory: ${dir}.`));
      assert.ok(combined.includes("# Role Skill"));
      assert.ok(combined.endsWith("Card context."));
      assert.equal(skillSystemPrompt(null, null), null);
      assert.equal(skillSystemPrompt("/nonexistent/SKILL.md", "Only card"), "Only card");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("attaches _meta.antigravity.systemPrompt.append on session/new and session/resume", () => {
    const fresh = sessionNewParams({ cwd: "/work/a", systemPrompt: "Role instructions" });
    assert.deepEqual(fresh, {
      cwd: "/work/a",
      mcpServers: [],
      _meta: { antigravity: { systemPrompt: { append: "Role instructions" } } },
    });
    const plain = sessionNewParams({ cwd: "/work/a" });
    assert.deepEqual(plain, { cwd: "/work/a", mcpServers: [] });

    const resumed = sessionResumeParams({ sessionId: "agy-7", cwd: "/work/a", systemPrompt: "Role" });
    assert.equal(resumed.sessionId, "agy-7");
    assert.equal(resumed._meta.antigravity.systemPrompt.append, "Role");
  });

  it("formats session/prompt text content blocks", () => {
    assert.deepEqual(promptParams({ sessionId: "agy-1", prompt: "do work" }), {
      sessionId: "agy-1",
      prompt: [{ type: "text", text: "do work" }],
    });
  });

  it("auto-selects allow_always over allow_once in permissionReply", () => {
    assert.deepEqual(
      permissionReply({
        options: [
          { optionId: "deny", kind: "reject_once" },
          { optionId: "once", kind: "allow_once" },
          { optionId: "always", kind: "allow_always" },
        ],
      }),
      { outcome: { outcome: "selected", optionId: "always" } },
    );
    assert.deepEqual(
      permissionReply({ options: [{ optionId: "once", kind: "allow_once" }] }),
      { outcome: { outcome: "selected", optionId: "once" } },
    );
    assert.deepEqual(permissionReply({ options: [] }), { outcome: { outcome: "cancelled" } });
  });

  it("normalizes ACP token usage payloads", () => {
    assert.deepEqual(
      usageFromPayload({
        inputTokens: 100,
        outputTokens: 50,
        cachedReadTokens: 20,
        cachedWriteTokens: 5,
        cost: { amount: 0.05 },
      }),
      { tokens: { input: 100, output: 50, cacheRead: 20, cacheWrite: 5 }, costUsd: 0.05 },
    );
    assert.equal(usageFromPayload({}), null);
    assert.equal(usageFromPayload(null), null);
  });
});

describe("antigravity adapter — ACP session lifecycle", () => {
  it("opens a fresh session with inline skill prompt, streams text, reports init/usage/skills, and closes cleanly", async () => {
    const fake = makeFake();
    const skillDir = join(fake.dir, "role");
    mkdirSync(skillDir, { recursive: true });
    const skillPath = join(skillDir, "SKILL.md");
    writeFileSync(skillPath, "# Linus\nReview carefully.\n");

    const events = [];
    const pool = createAntigravityPool({
      bin: fake.bin,
      log: () => {},
      onEvent: (event) => events.push(event),
    });
    try {
      const session = pool.openSession({
        cwd: fake.dir,
        role: "worker",
        skillPath,
        systemPrompt: "Card TP-1",
      });
      const res = await session.send("SKILLS USAGE PERMISSION");
      assert.equal(res.ok, true);
      assert.equal(res.result, "hello world");
      assert.equal(res.sessionId, "agy-1");

      // Init event includes runtimeVersion and model
      const init = events.find((e) => e.type === "init");
      assert.equal(init.sessionId, "agy-1");
      assert.equal(init.model, "gemini-3-pro");
      assert.equal(init.runtimeVersion, "1.5.23");

      // Usage event emitted
      const usage = events.find((e) => e.type === "usage");
      assert.deepEqual(usage.tokens, { input: 120, output: 45, cacheRead: 30, cacheWrite: 5 });
      assert.equal(usage.costUsd, 0.012);
      assert.equal(usage.cumulative, true);
      assert.equal(usage.runtimeVersion, "1.5.23");

      // Structured skill evidence: read_file (partial) + run_command cat; failed & grep excluded
      const skills = events.filter((e) => e.type === "skill");
      assert.equal(skills.length, 2);
      assert.equal(skills[0].partial, true);
      assert.ok(skills[0].path.endsWith("/.gemini/config/skills/linus/SKILL.md"));
      assert.ok(skills[1].path.endsWith("/.agents/skills/meerkat-cli/SKILL.md"));

      // Permission request was auto-approved with allow_always
      const perms = JSON.parse(readFileSync(join(fake.dir, "permissions.jsonl"), "utf8").trim());
      assert.deepEqual(perms, { outcome: { outcome: "selected", optionId: "allow-always-1" } });

      // session/new carried _meta.antigravity.systemPrompt.append
      const opened = JSON.parse(readFileSync(join(fake.dir, "sessions.jsonl"), "utf8").trim());
      assert.equal(opened.method, "session/new");
      assert.ok(opened.params._meta.antigravity.systemPrompt.append.includes("# Linus"));
      assert.ok(opened.params._meta.antigravity.systemPrompt.append.includes("Card TP-1"));

      await session.close();
      const closed = JSON.parse(readFileSync(join(fake.dir, "closed.jsonl"), "utf8").trim());
      assert.equal(closed.sessionId, "agy-1");
    } finally {
      await pool.close();
      rmSync(fake.dir, { recursive: true, force: true });
    }
  });

  it("resumes via session/resume and falls back to session/load when session/resume is absent", async () => {
    const fake = makeFake();
    const pool = createAntigravityPool({
      bin: fake.bin,
      env: { ...process.env, FAKE_NO_RESUME: "1" },
      log: () => {},
    });
    try {
      const session = pool.openSession({ cwd: fake.dir, sessionId: "agy-saved-42" });
      const res = await session.send("continue");
      assert.equal(res.ok, true);
      assert.equal(res.sessionId, "agy-saved-42");
      const calls = readFileSync(join(fake.dir, "sessions.jsonl"), "utf8")
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line).method);
      assert.deepEqual(calls, ["session/resume", "session/load"]);
    } finally {
      await pool.close();
      rmSync(fake.dir, { recursive: true, force: true });
    }
  });

  it("marks resumeFailed when the server returns a mismatched sessionId", async () => {
    const fake = makeFake();
    const pool = createAntigravityPool({
      bin: fake.bin,
      env: { ...process.env, FAKE_MISMATCH_RESUME: "1" },
      log: () => {},
    });
    try {
      const session = pool.openSession({ cwd: fake.dir, sessionId: "agy-expected" });
      const res = await session.send("continue");
      assert.equal(res.ok, false);
      assert.equal(res.resumeFailed, true);
    } finally {
      await pool.close();
      rmSync(fake.dir, { recursive: true, force: true });
    }
  });

  it("sends session/cancel on interrupt and timeout", async () => {
    const fake = makeFake();
    const pool = createAntigravityPool({ bin: fake.bin, log: () => {} });
    try {
      const session = pool.openSession({ cwd: fake.dir });
      const res = await session.send("HANG", { timeoutMs: 80 });
      assert.equal(res.ok, false);
      assert.equal(res.timedOut, true);
      // Wait briefly for the cancel notification to be logged by the fake
      await new Promise((r) => setTimeout(r, 80));
      const cancelled = JSON.parse(readFileSync(join(fake.dir, "cancelled.jsonl"), "utf8").trim());
      assert.equal(cancelled.sessionId, "agy-1");
    } finally {
      await pool.close();
      rmSync(fake.dir, { recursive: true, force: true });
    }
  });

  it("spawns one ACP server per distinct TASKCTL_AGENT lane identity (TP-0567)", async () => {
    const fake = makeFake();
    const pool = createAntigravityPool({ bin: fake.bin, log: () => {} });
    try {
      const s1 = pool.openSession({ cwd: fake.dir, agentEnv: { TASKCTL_AGENT: "Worker", TASKCTL_ACTOR_KIND: "antigravity" } });
      const s2 = pool.openSession({ cwd: fake.dir, agentEnv: { TASKCTL_AGENT: "Worker", TASKCTL_ACTOR_KIND: "antigravity" } });
      const s3 = pool.openSession({ cwd: fake.dir, agentEnv: { TASKCTL_AGENT: "Reviewer", TASKCTL_ACTOR_KIND: "antigravity" } });
      await Promise.all([s1.send("a"), s2.send("b"), s3.send("c")]);

      const pids = readFileSync(join(fake.dir, "pids"), "utf8").trim().split("\n");
      assert.equal(pids.length, 2, "two distinct agents spawn two ACP server processes");
      assert.equal(s1.pid, s2.pid);
      assert.notEqual(s1.pid, s3.pid);
    } finally {
      await pool.close();
      rmSync(fake.dir, { recursive: true, force: true });
    }
  });

  it("reports refusal stopReason as a failed turn", async () => {
    const fake = makeFake();
    const pool = createAntigravityPool({ bin: fake.bin, log: () => {} });
    try {
      const session = pool.openSession({ cwd: fake.dir });
      const res = await session.send("REFUSE");
      assert.equal(res.ok, false);
      assert.match(res.error, /refusal/);
    } finally {
      await pool.close();
      rmSync(fake.dir, { recursive: true, force: true });
    }
  });
});
