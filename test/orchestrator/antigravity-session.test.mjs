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
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { writeFakeCli } from "../helpers/cross-platform.mjs";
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
  acpServerArgs,
  createAntigravityPool,
  permissionReply,
  promptParams,
  sessionNewParams,
  sessionResumeParams,
  skillSystemPrompt,
  usageFromPayload,
} from "../../src/orchestrator/actor-kinds/antigravity.mjs";
import { RESIDENT_KINDS, createKindPool } from "../../src/orchestrator/kind-session.mjs";
import { availableKinds, isKindAvailable } from "../../src/orchestrator/platforms.mjs";

const FAKE = `#!/usr/bin/env node
import { appendFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { createInterface } from "node:readline";

const base = dirname(process.argv[1]);
appendFileSync(join(base, "pids"), process.pid + "\\n");
appendFileSync(join(base, "argv.jsonl"), JSON.stringify(process.argv.slice(2)) + "\\n");
appendFileSync(join(base, "env.jsonl"), JSON.stringify({ pid: process.pid, kind: process.env.TASKCTL_ACTOR_KIND, agent: process.env.TASKCTL_AGENT, lane: process.env.TASKCTL_LANE }) + "\\n");

const noResume = process.env.FAKE_NO_RESUME === "1";
const failResume = process.env.FAKE_FAIL_RESUME === "1";
const failInit = process.env.FAKE_FAIL_INIT === "1";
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
    if (failInit) {
      send({ jsonrpc: "2.0", id: msg.id, error: { code: -32000, message: "auth required" } });
      return;
    }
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
    if (failResume) {
      send({ jsonrpc: "2.0", id: msg.id, error: { code: -32002, message: "session not found" } });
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

  if (msg.method === "session/set_model") {
    appendFileSync(join(base, "set-model.jsonl"), JSON.stringify(msg.params) + "\\n");
    send({
      jsonrpc: "2.0",
      id: msg.id,
      result: { models: { currentModelId: msg.params?.modelId ?? "gemini-3-pro" } },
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
      if (text.includes("CRASH")) {
        process.stderr.write("ERROR: fatal internal crash\\n");
        process.exit(1);
      }
      if (text.includes("NOISE")) {
        process.stdout.write("not-json-banner\\n");
        process.stderr.write("WARN: transient retry\\n");
        send({
          jsonrpc: "2.0",
          method: "session/update",
          params: {
            sessionId: sid,
            update: { sessionUpdate: "session_info_update", model: "gemini-3-flash" },
          },
        });
        send({
          jsonrpc: "2.0",
          method: "session/update",
          params: {
            sessionId: sid,
            update: { sessionUpdate: "agent_message", content: [{ type: "text", text: "from-array " }] },
          },
        });
        send({
          jsonrpc: "2.0",
          method: "session/update",
          params: {
            sessionId: sid,
            update: { sessionUpdate: "agent_message_chunk", content: "and-string" },
          },
        });
        const reqId = nextServerReq++;
        serverReqs.set(reqId, (reply) => {
          appendFileSync(join(base, "unknown-req.jsonl"), JSON.stringify(reply) + "\\n");
          send({
            jsonrpc: "2.0",
            id: msg.id,
            result: {
              stopReason: "end_turn",
              usage: { input_tokens: 10, output_tokens: 5, cached_read_tokens: 2, cached_write_tokens: 0, cost_usd: 0.001 },
            },
          });
        });
        send({ jsonrpc: "2.0", id: reqId, method: "custom/ping", params: {} });
        return;
      }
      if (text.includes("LONG_USAGE")) {
        pendingPrompts.set(sid, msg.id);
        send({
          jsonrpc: "2.0",
          method: "session/update",
          params: {
            sessionId: sid,
            update: {
              sessionUpdate: "usage_update",
              usage: { inputTokens: 200, outputTokens: 50, cachedReadTokens: 10, cachedWriteTokens: 0 },
              cost: { amount: 0.02 },
            },
          },
        });
        setTimeout(() => {
          send({
            jsonrpc: "2.0",
            method: "session/update",
            params: {
              sessionId: sid,
              update: {
                sessionUpdate: "usage_update",
                usage: { inputTokens: 600, outputTokens: 180, cachedReadTokens: 40, cachedWriteTokens: 5 },
                cost: { amount: 0.06 },
              },
            },
          });
          setTimeout(() => {
            pendingPrompts.delete(sid);
            send({
              jsonrpc: "2.0",
              id: msg.id,
              result: {
                stopReason: "end_turn",
                usage: { inputTokens: 650, outputTokens: 200, cachedReadTokens: 40, cachedWriteTokens: 5 },
                cost: { amount: 0.065 },
              },
            });
          }, 40);
        }, 40);
        return;
      }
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
  const bin = writeFakeCli(dir, "agy", FAKE);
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
      assert.ok(skills[0].path.replace(/\\/g, "/").endsWith("/.gemini/config/skills/linus/SKILL.md"));
      assert.ok(skills[1].path.replace(/\\/g, "/").endsWith("/.agents/skills/meerkat-cli/SKILL.md"));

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

  it("resumes directly via session/resume and does not fall back on non-32601 errors", async () => {
    const fake = makeFake();
    const poolOk = createAntigravityPool({ bin: fake.bin, log: () => {} });
    try {
      const s = poolOk.openSession({ cwd: fake.dir, sessionId: "agy-direct-9" });
      const res = await s.send("ok");
      assert.equal(res.ok, true);
      assert.equal(res.sessionId, "agy-direct-9");
      const calls = readFileSync(join(fake.dir, "sessions.jsonl"), "utf8")
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line).method);
      assert.deepEqual(calls, ["session/resume"]);
    } finally {
      await poolOk.close();
    }

    const poolFail = createAntigravityPool({
      bin: fake.bin,
      env: { ...process.env, FAKE_FAIL_RESUME: "1" },
      log: () => {},
    });
    try {
      const s = poolFail.openSession({ cwd: fake.dir, sessionId: "agy-missing" });
      const res = await s.send("ok");
      assert.equal(res.ok, false);
      assert.equal(res.resumeFailed, true);
      assert.match(res.error, /session not found/);
    } finally {
      await poolFail.close();
      rmSync(fake.dir, { recursive: true, force: true });
    }
  });

  it("handles spawn failure (missing binary) and initialize errors without hanging", async () => {
    const logs = [];
    const poolMissing = createAntigravityPool({
      bin: "/nonexistent/agy-binary-xyz",
      log: (line, meta) => logs.push({ line, meta }),
    });
    try {
      const s = poolMissing.openSession({ cwd: tmpdir() });
      const res = await s.send("hi");
      assert.equal(res.ok, false);
      assert.match(res.error, /spawn error/);
      assert.ok(logs.some((l) => l.meta?.event === "turn_spawn_failed"));
    } finally {
      await poolMissing.close();
    }

    const fake = makeFake();
    const poolInitFail = createAntigravityPool({
      bin: fake.bin,
      env: { ...process.env, FAKE_FAIL_INIT: "1" },
      log: () => {},
    });
    try {
      const s = poolInitFail.openSession({ cwd: fake.dir });
      const res = await s.send("hi");
      assert.equal(res.ok, false);
      assert.match(res.error, /auth required/);
    } finally {
      await poolInitFail.close();
      rmSync(fake.dir, { recursive: true, force: true });
    }
  });

  it("settles in-flight turn on unexpected server crash and enforces closed/concurrent guards", async () => {
    const fake = makeFake();
    const logs = [];
    const pool = createAntigravityPool({ bin: fake.bin, log: (line) => logs.push(line) });
    try {
      const s1 = pool.openSession({ cwd: fake.dir });
      assert.equal(pool.size, 1);
      assert.equal(typeof pool.pid, "number");
      await s1.ready;

      // Concurrent send guard while HANG is in flight
      const p1 = s1.send("HANG");
      await new Promise((r) => setTimeout(r, 50));
      const overlap = await s1.send("second");
      assert.equal(overlap.ok, false);
      assert.match(overlap.error, /already in flight/);
      await s1.interrupt();
      const cancelled = await p1;
      assert.equal(cancelled.ok, false);

      // Unexpected crash settles in-flight turn and marks session closed
      const crashed = await s1.send("CRASH");
      assert.equal(crashed.ok, false);
      assert.match(crashed.error, /antigravity acp exited \(code=1, signal=null\)/);
      assert.ok(logs.some((l) => l.includes("fatal internal crash")));

      // Sending on a closed session fails immediately
      const afterClose = await s1.send("after");
      assert.equal(afterClose.ok, false);
      assert.match(afterClose.error, /session is closed/);
    } finally {
      await pool.close();
      assert.equal(pool.size, 0);
      rmSync(fake.dir, { recursive: true, force: true });
    }
  });

  it("handles non-JSON output, stderr warnings, model updates, result.usage, and unknown server requests", async () => {
    const fake = makeFake();
    const logs = [];
    const events = [];
    const pool = createAntigravityPool({
      bin: fake.bin,
      log: (line) => logs.push(line),
      onEvent: (event) => events.push(event),
    });
    try {
      const s = pool.openSession({ cwd: fake.dir });
      const res = await s.send("NOISE");
      assert.equal(res.ok, true);
      assert.equal(res.result, "from-array and-string");
      assert.ok(logs.some((l) => l.includes("non-JSON output")));
      assert.ok(logs.some((l) => l.includes("transient retry")));
      assert.ok(events.some((e) => e.type === "model" && e.model === "gemini-3-flash"));
      const usage = events.find((e) => e.type === "usage");
      assert.deepEqual(usage.tokens, { input: 10, output: 5, cacheRead: 2, cacheWrite: 0 });
      assert.equal(usage.costUsd, 0.001);
      const reply = JSON.parse(readFileSync(join(fake.dir, "unknown-req.jsonl"), "utf8").trim());
      assert.deepEqual(reply, {});
    } finally {
      await pool.close();
      rmSync(fake.dir, { recursive: true, force: true });
    }
  });

  it("streams mid-turn usage_update events with top-level cost before session/prompt settles (TP-0666)", async () => {
    const fake = makeFake();
    const usageEvents = [];
    let settled = false;
    const pool = createAntigravityPool({
      bin: fake.bin,
      log: () => {},
      onEvent: (event) => {
        if (event.type === "usage") usageEvents.push({ ...event, settled });
      },
    });
    try {
      const s = pool.openSession({ cwd: fake.dir });
      const res = await s.send("LONG_USAGE");
      settled = true;
      assert.equal(res.ok, true);
      assert.equal(usageEvents.length, 3);
      assert.equal(usageEvents[0].settled, false);
      assert.deepEqual(usageEvents[0].tokens, { input: 200, output: 50, cacheRead: 10, cacheWrite: 0 });
      assert.equal(usageEvents[0].costUsd, 0.02);
      assert.deepEqual(usageEvents[1].tokens, { input: 600, output: 180, cacheRead: 40, cacheWrite: 5 });
      assert.equal(usageEvents[1].costUsd, 0.06);
      assert.deepEqual(usageEvents[2].tokens, { input: 650, output: 200, cacheRead: 40, cacheWrite: 5 });
      assert.equal(usageEvents[2].costUsd, 0.065);
    } finally {
      await pool.close();
      rmSync(fake.dir, { recursive: true, force: true });
    }
  });
});

describe("antigravity integration — platforms & kind-session registry", () => {
  it("resolves agy via platforms.mjs and dispatches via createKindPool", async () => {
    const fake = makeFake();
    try {
      assert.equal(isKindAvailable("antigravity", { env: { PATH: fake.dir } }), true);
      assert.equal(availableKinds({ env: { PATH: fake.dir } }).has("antigravity"), true);
      assert.equal(isKindAvailable("antigravity", { env: { PATH: "" } }), false);
      assert.equal(RESIDENT_KINDS.antigravity, createAntigravityPool);

      const pool = createKindPool({ actorKind: "antigravity", bin: fake.bin, log: () => {} });
      assert.equal(pool.actorKind, "antigravity");
      const s = pool.openSession({ cwd: fake.dir });
      const res = await s.send("hello");
      assert.equal(res.ok, true);
      await pool.close();
    } finally {
      rmSync(fake.dir, { recursive: true, force: true });
    }
  });

  it("isolates director TASKCTL_LANE servers from unpinned sessions on antigravity", async () => {
    const fake = makeFake();
    const baseEnv = { ...process.env, TASKCTL_ACTOR_KIND: "antigravity" };
    delete baseEnv.TASKCTL_AGENT;
    delete baseEnv.TASKCTL_LANE;
    const pool = createAntigravityPool({ bin: fake.bin, log: () => {}, env: baseEnv });
    try {
      const director = pool.openSession({
        cwd: fake.dir,
        role: "director",
        agentEnv: { TASKCTL_LANE: "director" },
      });
      const worker = pool.openSession({ cwd: fake.dir, role: "worker" });
      assert.equal((await director.send("hello")).ok, true);
      assert.equal((await worker.send("hello")).ok, true);
      const envs = readFileSync(join(fake.dir, "env.jsonl"), "utf8")
        .trim()
        .split("\n")
        .map((l) => JSON.parse(l));
      assert.equal(envs.length, 2);
      const directorEnv = envs.find((row) => row.lane === "director");
      const workerEnv = envs.find((row) => row.lane === undefined);
      assert.ok(directorEnv, "director server carries TASKCTL_LANE=director");
      assert.ok(workerEnv, "worker server keeps TASKCTL_LANE unset");
      assert.notEqual(directorEnv.pid, workerEnv.pid);
    } finally {
      await pool.close();
      rmSync(fake.dir, { recursive: true, force: true });
    }
  });

  it("suppresses idle budget while an ACP tool_call is in flight and converges true idle hangs (BM-10)", async () => {
    const dir = mkdtempSync(join(tmpdir(), "tp-agy-wd-"));
    const bin = writeFakeCli(
      dir,
      "fake-agy-wd",
      `import { createInterface } from "node:readline";
      const rl = createInterface({ input: process.stdin });
      const send = (obj) => console.log(JSON.stringify(obj));
      rl.on("line", (line) => {
        const msg = JSON.parse(line);
        if (msg.method === "initialize") return send({ jsonrpc: "2.0", id: msg.id, result: { agentInfo: { version: "1.5.23" } } });
        if (msg.method === "session/new") return send({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "agy-wd" } });
        if (msg.method === "session/prompt") {
          const text = String(msg.params?.prompt?.[0]?.text ?? "");
          if (text === "LONG_TOOL") {
            send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "agy-wd", update: { sessionUpdate: "tool_call", toolCallId: "tc-1", toolName: "run_command", kind: "execute", status: "in_progress" } } });
            setTimeout(() => {
              send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "agy-wd", update: { sessionUpdate: "tool_call_update", toolCallId: "tc-1", status: "completed" } } });
              send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "agy-wd", update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "agy-tool-ok" } } } });
              send({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn" } });
            }, 260);
          }
          return;
        }
        if (msg.id !== undefined) send({ jsonrpc: "2.0", id: msg.id, result: {} });
      });`,
    );

    const pool = createAntigravityPool({ bin, log: () => {} });
    try {
      const session = pool.openSession({ cwd: dir, role: "worker" });
      const toolRes = await session.send("LONG_TOOL", {
        idleTimeoutMs: 120,
        toolTimeoutMs: 800,
        watchdogTickMs: 20,
      });
      assert.equal(toolRes.ok, true, toolRes.error);
      assert.equal(toolRes.result, "agy-tool-ok");

      const hangRes = await session.send("HANG", {
        idleTimeoutMs: 120,
        toolTimeoutMs: 800,
        watchdogTickMs: 20,
      });
      assert.equal(hangRes.ok, false);
      assert.equal(hangRes.timedOut, true);
      assert.equal(hangRes.timeoutKind, "idle");
    } finally {
      await pool.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("ignores delayed cancelled session/prompt RPC response from a timed-out turn so the next turn is not hijacked (BM-10)", async () => {
    const dir = mkdtempSync(join(tmpdir(), "tp-agy-late-"));
    const bin = writeFakeCli(
      dir,
      "fake-agy-late",
      `import { createInterface } from "node:readline";
      const rl = createInterface({ input: process.stdin });
      const send = (obj) => console.log(JSON.stringify(obj));
      let pendingHangId = null;
      rl.on("line", (line) => {
        const msg = JSON.parse(line);
        if (msg.method === "initialize") return send({ jsonrpc: "2.0", id: msg.id, result: { agentInfo: { version: "1.5.23" } } });
        if (msg.method === "session/new") return send({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "agy-late" } });
        if (msg.method === "session/cancel") {
          const hangId = pendingHangId;
          pendingHangId = null;
          if (hangId !== null) {
            // Delayed cancelled response arrives while turn 2 is already in flight.
            setTimeout(() => {
              send({ jsonrpc: "2.0", id: hangId, result: { stopReason: "cancelled", usage: { inputTokens: 999, outputTokens: 1 } } });
            }, 140);
          }
          return;
        }
        if (msg.method === "session/prompt") {
          const text = String(msg.params?.prompt?.[0]?.text ?? "");
          if (text === "TURN1_HANG") {
            pendingHangId = msg.id;
            return;
          }
          if (text === "TURN2_OK") {
            setTimeout(() => {
              send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "agy-late", update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "turn-2-ok" } } } });
              send({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn" } });
            }, 280);
            return;
          }
        }
        if (msg.id !== undefined) send({ jsonrpc: "2.0", id: msg.id, result: {} });
      });`,
    );

    const events = [];
    const pool = createAntigravityPool({ bin, log: () => {}, onEvent: (e) => events.push(e) });
    try {
      const session = pool.openSession({ cwd: dir, role: "worker" });
      const t1 = await session.send("TURN1_HANG", {
        idleTimeoutMs: 100,
        toolTimeoutMs: 800,
        watchdogTickMs: 20,
      });
      assert.equal(t1.ok, false);
      assert.equal(t1.timedOut, true);
      assert.equal(t1.timeoutKind, "idle");

      // Immediately start turn 2 on the same handle; turn 1's cancelled RPC response arrives mid-turn-2.
      const t2 = await session.send("TURN2_OK", {
        idleTimeoutMs: 1000,
        toolTimeoutMs: 2000,
        watchdogTickMs: 20,
      });
      assert.equal(t2.ok, true, `turn 2 must not be hijacked by turn 1 cancelled response: ${t2.error}`);
      assert.equal(t2.result, "turn-2-ok");
      assert.equal(t2.terminalObserved, true);
      const staleUsage = events.filter((e) => e.type === "usage" && e.tokens?.input === 999);
      assert.equal(staleUsage.length, 0, "stale turn 1 usage must not be emitted into turn 2");
    } finally {
      await pool.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("enforces BM-11 tri-state resumeRejected, terminalObserved, and fail-closed supplement", async () => {
    const fake = makeFake();
    const poolOk = createAntigravityPool({ bin: fake.bin, log: () => {} });
    const poolMissing = createAntigravityPool({ bin: "/nonexistent/agy-bin", log: () => {} });
    const poolFail = createAntigravityPool({
      bin: fake.bin,
      env: { ...process.env, FAKE_FAIL_RESUME: "1" },
      log: () => {},
    });
    const poolMismatch = createAntigravityPool({
      bin: fake.bin,
      env: { ...process.env, FAKE_MISMATCH_RESUME: "1" },
      log: () => {},
    });
    try {
      // 1. Checked & not rejected + terminalObserved
      const sOk = poolOk.openSession({ cwd: fake.dir, sessionId: "agy-ok-1" });
      assert.equal(sOk.capabilities.supplement, null);
      assert.equal((await invokeSupplement(sOk, { text: "steer" })).supported, false);

      const resOk = await sOk.send("ok");
      assert.equal(resOk.ok, true);
      assert.equal(resOk.terminalObserved, true);
      assert.equal(invokeTerminalObserved(sOk).observed, true);
      const vOk = invokeResumeRejected(sOk);
      assert.equal(vOk.verdict, RESUME_VERDICT.NOT_REJECTED);
      assert.equal(vOk.checked, true);
      assert.equal(vOk.rejected, false);
      assert.equal(vOk.optInUndetectable, false);

      // Timeout before response => terminalObserved resets to false, resumeVerdict stays not_rejected
      const resHang = await sOk.send("HANG", { timeoutMs: 80 });
      assert.equal(resHang.timedOut, true);
      assert.equal(resHang.terminalObserved, false);
      assert.equal(invokeResumeRejected(sOk).verdict, RESUME_VERDICT.NOT_REJECTED);

      // 2. Unable to determine (unknown): spawn failure before session/resume
      const sMissing = poolMissing.openSession({ cwd: fake.dir, sessionId: "agy-ok-1" });
      const resMissing = await sMissing.send("ok");
      assert.equal(resMissing.ok, false);
      const vUnknown = invokeResumeRejected(sMissing);
      assert.equal(vUnknown.verdict, RESUME_VERDICT.UNKNOWN);
      assert.equal(vUnknown.checked, false);
      assert.equal(vUnknown.rejected, false);
      assert.equal(vUnknown.supported, true);
      assert.notEqual(vUnknown.verdict, vOk.verdict);
      assert.notEqual(vUnknown.checked, vOk.checked);

      // 3. Positively rejected: RPC error & mismatched sessionId
      const sFail = poolFail.openSession({ cwd: fake.dir, sessionId: "agy-gone" });
      const resFail = await sFail.send("ok");
      assert.equal(resFail.ok, false);
      assert.equal(resFail.resumeVerdict, RESUME_VERDICT.REJECTED);
      assert.equal(
        resFail.resumeRejected,
        RESUME_VERDICT.REJECTED,
        "ACP RPC resume rejection must surface resumeRejected === rejected on TurnOutcome",
      );
      assert.equal(resFail.toolsObserved, 0);
      const vFail = invokeResumeRejected(sFail);
      assert.equal(vFail.verdict, RESUME_VERDICT.REJECTED);
      assert.equal(vFail.checked, true);
      assert.equal(vFail.rejected, true);
      assert.equal(vFail.reason, CAPABILITY_REASON.RESUME_RPC_REJECTED);

      const sMis = poolMismatch.openSession({ cwd: fake.dir, sessionId: "agy-expected" });
      const resMis = await sMis.send("ok");
      assert.equal(resMis.ok, false);
      assert.equal(resMis.resumeVerdict, RESUME_VERDICT.REJECTED);
      assert.equal(resMis.resumeRejected, RESUME_VERDICT.REJECTED);
      const vMis = invokeResumeRejected(sMis);
      assert.equal(vMis.verdict, RESUME_VERDICT.REJECTED);
      assert.equal(vMis.checked, true);
      assert.equal(vMis.rejected, true);
      assert.equal(vMis.reason, CAPABILITY_REASON.RESUME_SESSION_ID_MISMATCH);
    } finally {
      await Promise.all([poolOk.close(), poolMissing.close(), poolFail.close(), poolMismatch.close()]);
      rmSync(fake.dir, { recursive: true, force: true });
    }
  });

  it("calls session/set_model after open only when requested model differs from currentModelId (ADR 0055)", async () => {
    const fake = makeFake();
    const events = [];
    const pool = createAntigravityPool({
      bin: fake.bin,
      log: () => {},
      onEvent: (ev) => events.push(ev),
    });
    try {
      // 1. Different model requested -> invokes session/set_model
      const s1 = pool.openSession({ cwd: fake.dir, model: "gemini-3-flash" });
      assert.equal((await s1.send("hello")).ok, true);
      const setModelCalls = readFileSync(join(fake.dir, "set-model.jsonl"), "utf8")
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line));
      assert.equal(setModelCalls.length, 1);
      assert.equal(setModelCalls[0].modelId, "gemini-3-flash");
      assert.equal(events.find((e) => e.type === "init" && e.sessionId === s1.sessionId)?.model, "gemini-3-flash");

      // 2. Same model as currentModelId ("gemini-3-pro") -> skips session/set_model
      const s2 = pool.openSession({ cwd: fake.dir, model: "gemini-3-pro" });
      assert.equal((await s2.send("hello")).ok, true);
      const afterSecond = readFileSync(join(fake.dir, "set-model.jsonl"), "utf8")
        .trim()
        .split("\n");
      assert.equal(afterSecond.length, 1, "must not call session/set_model when currentModelId already matches");
    } finally {
      await pool.close();
      rmSync(fake.dir, { recursive: true, force: true });
    }
  });
});

describe("antigravity adapter — TP-0800 sessions cleanup, idle server eviction, crash rebuild, and grandchild reaping", () => {
  function isPidAlive(pid) {
    if (!Number.isInteger(pid) || pid <= 1) return false;
    try {
      process.kill(pid, 0);
      return true;
    } catch (err) {
      return err?.code === "EPERM";
    }
  }

  it("drops pool.size on session.close(), keeps shared ACP server alive until last session closes, and evicts idle server", async () => {
    const fake = makeFake();
    const pool = createAntigravityPool({
      opts: { closeStdinGraceMs: 80, closeTermGraceMs: 80, closeKillGraceMs: 1000 },
      bin: fake.bin,
      log: () => {},
    });
    try {
      const s1 = pool.openSession({ cwd: fake.dir, agentEnv: { TASKCTL_AGENT: "Worker" } });
      const s2 = pool.openSession({ cwd: fake.dir, agentEnv: { TASKCTL_AGENT: "Worker" } });
      assert.equal((await s1.send("hello")).ok, true);
      assert.equal((await s2.send("hello")).ok, true);
      const serverPid = s1.pid;
      assert.equal(s2.pid, serverPid);
      assert.equal(pool.size, 2);
      assert.deepEqual(pool.pids, [serverPid]);

      await s1.close();
      assert.equal(pool.size, 1);
      assert.deepEqual(pool.pids, [serverPid]);
      assert.equal(isPidAlive(serverPid), true);
      assert.equal((await s2.send("still working")).ok, true);

      await s2.close();
      assert.equal(pool.size, 0);
      assert.deepEqual(pool.pids, []);
      assert.equal(isPidAlive(serverPid), false, "idle ACP server must be evicted and terminated when last session closes");
    } finally {
      await pool.close();
      rmSync(fake.dir, { recursive: true, force: true });
    }
  });

  it("removes crashed ACP server from cache so the same agentEnv rebuilds cleanly and reaps grandchildren on POSIX", async (t) => {
    const dir = mkdtempSync(join(tmpdir(), "tp-agy-tp0800-"));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const bin = writeFakeCli(
      dir,
      "agy-tp0800",
      `import { spawn } from "node:child_process";
import { createInterface } from "node:readline";
const rl = createInterface({ input: process.stdin });
const send = (obj) => process.stdout.write(JSON.stringify(obj) + "\\n");
let seq = 1;
rl.on("line", (line) => {
  const msg = JSON.parse(line);
  if (msg.method === "initialize") {
    return send({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1, agentInfo: { version: "1.5.23" } } });
  }
  if (msg.method === "session/new") {
    return send({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "agy-" + (seq++) } });
  }
  if (msg.method === "session/close") {
    return send({ jsonrpc: "2.0", id: msg.id, result: {} });
  }
  if (msg.method === "session/prompt") {
    const sid = msg.params?.sessionId;
    const text = String(msg.params?.prompt?.[0]?.text ?? "");
    if (text === "CRASH") process.exit(1);
    let reply = "pid:" + process.pid;
    if (text === "SPAWN_GC") {
      const gc = spawn(process.execPath, ["-e", 'process.on("SIGTERM", () => {}); setInterval(() => {}, 1000);'], {
        stdio: "ignore",
      });
      reply = String(gc.pid);
    }
    send({
      jsonrpc: "2.0",
      method: "session/update",
      params: { sessionId: sid, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: reply } } },
    });
    return send({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn" } });
  }
  if (msg.id !== undefined) send({ jsonrpc: "2.0", id: msg.id, result: {} });
});`,
    );

    const pool = createAntigravityPool({
      opts: { closeStdinGraceMs: 80, closeTermGraceMs: 80, closeKillGraceMs: 1000 },
      bin,
      log: () => {},
    });
    t.after(() => pool.close());

    const s1 = pool.openSession({ cwd: dir, agentEnv: { TASKCTL_AGENT: "Reviewer" } });
    const r1 = await s1.send("hello");
    assert.equal(r1.ok, true);
    const oldPid = s1.pid;

    // Crash ACP server -> sessions cleared and dead server removed from servers Map.
    const crashed = await s1.send("CRASH");
    assert.equal(crashed.ok, false);
    assert.equal(pool.size, 0);
    assert.deepEqual(pool.pids, []);

    // Same agentEnv immediately spawns a fresh healthy ACP server.
    const s2 = pool.openSession({ cwd: dir, agentEnv: { TASKCTL_AGENT: "Reviewer" } });
    const r2 = await s2.send("hello");
    assert.equal(r2.ok, true, `rebuilt ACP server should succeed: ${r2.error}`);
    const newPid = s2.pid;
    assert.notEqual(newPid, oldPid);
    assert.equal(r2.result, `pid:${newPid}`);

    // On POSIX, stubborn grandchild spawned under ACP server is killed when idle server is evicted.
    let gcPid = null;
    if (process.platform !== "win32") {
      const gcOut = await s2.send("SPAWN_GC");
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
      assert.equal(isPidAlive(gcPid), false, "grandchild spawned by ACP server must not escape to PID 1");
    }
  });
});
