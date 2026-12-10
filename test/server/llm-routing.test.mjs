/**
 * HTTP + SSE tests for `/api/v1/llm-routing` and `agent_sessions` routing
 * provenance passthrough (0017 / ADR 0055, TP-0748).
 */

import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { after, before, describe, it } from "node:test";

import { createTaskd } from "../../src/server/index.mjs";
import { ACTIVITY_EVENT } from "../../src/foundation/board-vocabulary.mjs";
import { ERROR_CODE } from "../../src/foundation/errors.mjs";

const tempDirs = [];
let taskd;
let base;

before(async () => {
  const dir = mkdtempSync(join(tmpdir(), "meerkat-taskpanel-llm-routing-"));
  tempDirs.push(dir);
  taskd = await createTaskd({
    dataDir: dir,
    host: "127.0.0.1",
    port: 0,
    env: {},
    eventsPollMs: 10,
    eventsHeartbeatMs: 50,
  });
  base = taskd.url;
  taskd.board.commands.createProject({
    id: "tp",
    name: "TaskPanel",
    actor: { kind: "human", id: "terry" },
  });
});

after(async () => {
  if (taskd) await taskd.close();
  for (const dir of tempDirs) rmSync(dir, { recursive: true, force: true });
});

async function api(method, path, body, extraHeaders = {}) {
  const headers = {
    ...(body === undefined ? {} : { "content-type": "application/json" }),
    ...(taskd.token ? { authorization: `Bearer ${taskd.token}` } : {}),
    ...extraHeaders,
  };
  const res = await fetch(`${base}${path}`, {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  return { status: res.status, json: await res.json() };
}

async function subscribeEvents() {
  const controller = new AbortController();
  const response = await fetch(`${base}/api/v1/events`, {
    signal: controller.signal,
    headers: {
      accept: "text/event-stream",
      ...(taskd.token ? { authorization: `Bearer ${taskd.token}` } : {}),
    },
  });
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  const frames = [];

  const next = async (predicate, timeoutMs = 4_000) => {
    const deadline = Date.now() + timeoutMs;
    while (!frames.some(predicate)) {
      const remaining = deadline - Date.now();
      if (remaining <= 0) throw new Error(`timed out waiting for SSE event; saw ${JSON.stringify(frames)}`);
      const { value, done } = await Promise.race([
        reader.read(),
        new Promise((resolve) => setTimeout(() => resolve({ value: undefined, done: false }), Math.min(remaining, 50))),
      ]);
      if (done) break;
      if (value === undefined) continue;
      buffer += decoder.decode(value, { stream: true });
      let split;
      while ((split = buffer.indexOf("\n\n")) !== -1) {
        const raw = buffer.slice(0, split);
        buffer = buffer.slice(split + 2);
        if (raw.startsWith(":")) continue;
        const dataLine = raw.split("\n").find((line) => line.startsWith("data: "));
        if (dataLine !== undefined) frames.push(JSON.parse(dataLine.slice("data: ".length)));
      }
    }
    return frames.find(predicate);
  };

  return { frames, next, close: () => controller.abort() };
}

describe("server/llm-routing — GET / PUT / POST and SSE broadcast", () => {
  it("serves empty rules, 4-platform models_by_kind, and limits, and validates ?actor_kind", async () => {
    const res = await api("GET", "/api/v1/llm-routing");
    assert.equal(res.status, 200);
    assert.equal(res.json.ok, true);
    assert.deepEqual(res.json.data.rules, []);
    assert.deepEqual(res.json.data.models_by_kind, {
      claude: [],
      codex: [],
      pi: [],
      antigravity: [],
    });
    assert.deepEqual(res.json.data.limits, { max_rules: 64, max_condition_chars: 1000 });

    const bad = await api("GET", "/api/v1/llm-routing?actor_kind=openclaw");
    assert.equal(bad.status, 400);
    assert.equal(bad.json.error.code, ERROR_CODE.VALIDATION_FAILED);
  });

  it("syncs models idempotently via POST /api/v1/llm-routing/models and broadcasts SSE llm_routing.updated", async () => {
    const stream = await subscribeEvents();
    try {
      const first = await api("POST", "/api/v1/llm-routing/models", {
        actor_kind: "codex",
        models: [
          { model_id: "o3", display_name: "OpenAI o3", is_default: true, source: "cli_probe", available: true },
          { model_id: "gpt-5.3-codex", source: "cli_probe" },
        ],
      });
      assert.equal(first.status, 200);
      assert.equal(first.json.data.changed, true);
      assert.equal(first.json.data.models_by_kind.codex.length, 2);

      const frame = await stream.next(
        (event) => event.event === ACTIVITY_EVENT.LLM_ROUTING_UPDATED && event.changes?.scope === "models",
      );
      assert.equal(frame.task_id, null);
      assert.deepEqual(frame.changes.actor_kinds, ["codex"]);
      assert.equal(frame.changes.count, 2);

      // Identical repeat is idempotent (`changed: false`)
      const repeat = await api("POST", "/api/v1/llm-routing/models", {
        actor_kind: "codex",
        models: [
          { model_id: "gpt-5.3-codex", source: "cli_probe" },
          { model_id: "o3", display_name: "OpenAI o3", is_default: true, source: "cli_probe", available: true },
        ],
      });
      assert.equal(repeat.status, 200);
      assert.equal(repeat.json.data.changed, false);

      // Scoped GET returns only codex models
      const scoped = await api("GET", "/api/v1/llm-routing?actor_kind=codex");
      assert.equal(scoped.status, 200);
      assert.equal(scoped.json.data.models_by_kind.codex.length, 2);
      assert.deepEqual(scoped.json.data.models_by_kind.claude, []);
    } finally {
      stream.close();
    }
  });

  it("atomically saves ordered rules via PUT /api/v1/llm-routing, broadcasts SSE, and refuses invalid rules", async () => {
    const stream = await subscribeEvents();
    try {
      const saved = await api("PUT", "/api/v1/llm-routing", {
        rules: [
          {
            id: "r-review",
            enabled: true,
            name: "Review on codex",
            match_kinds: ["review"],
            target_actor_kind: "codex",
            target_model: "o3",
          },
          {
            id: "r-complex",
            enabled: true,
            name: "Complex engineering",
            match_roles: ["Linus"],
            condition_prompt: "SQLite trigger or concurrency bug",
            target_actor_kind: "claude",
            target_model: "claude-opus-4-6",
          },
        ],
      });
      assert.equal(saved.status, 200);
      assert.deepEqual(
        saved.json.data.rules.map((r) => [r.id, r.rank, r.target_actor_kind, r.target_model]),
        [
          ["r-review", 0, "codex", "o3"],
          ["r-complex", 1, "claude", "claude-opus-4-6"],
        ],
      );

      const frame = await stream.next(
        (event) => event.event === ACTIVITY_EVENT.LLM_ROUTING_UPDATED && event.changes?.scope === "rules",
      );
      assert.equal(frame.task_id, null);
      assert.equal(frame.changes.count, 2);

      // Bad rule (hyphen model / empty condition) is refused with 400 and leaves stored rules intact
      const badModel = await api("PUT", "/api/v1/llm-routing", {
        rules: [{ match_kinds: ["task"], target_model: "--flag" }],
      });
      assert.equal(badModel.status, 400);
      assert.equal(badModel.json.error.code, ERROR_CODE.VALIDATION_FAILED);

      const emptyCond = await api("PUT", "/api/v1/llm-routing", {
        rules: [{ condition_prompt: "   ", match_roles: [], match_kinds: [], target_model: "opus" }],
      });
      assert.equal(emptyCond.status, 400);
      assert.equal(emptyCond.json.error.code, ERROR_CODE.VALIDATION_FAILED);

      const stillThere = await api("GET", "/api/v1/llm-routing");
      assert.equal(stillThere.json.data.rules.length, 2);
    } finally {
      stream.close();
    }
  });

  it("passes requested_model, routing_rule_id, and routing_reason through POST/GET task sessions", async () => {
    const created = await api("POST", "/api/v1/tasks", { project_id: "tp", title: "Session routing provenance" });
    assert.equal(created.status, 200);
    const ref = created.json.data.task.identifier;

    const reg = await api("POST", `/api/v1/tasks/${ref}/sessions`, {
      seg: "worker",
      owner: "Linus",
      owner_kind: "claude",
      session_id: "sid-prov-1",
      requested_model: "claude-opus-4-6",
      routing_rule_id: "r-complex",
      routing_reason: "Matched SQLite trigger rule",
      telemetry: { model: "claude-opus-4-6-20260101" },
    });
    assert.equal(reg.status, 200);
    assert.equal(reg.json.data.session.requested_model, "claude-opus-4-6");
    assert.equal(reg.json.data.session.routing_rule_id, "r-complex");
    assert.equal(reg.json.data.session.routing_reason, "Matched SQLite trigger rule");
    assert.equal(reg.json.data.session.telemetry.model, "claude-opus-4-6-20260101");

    const listed = await api("GET", `/api/v1/tasks/${ref}/sessions`);
    assert.equal(listed.status, 200);
    assert.equal(listed.json.data.sessions[0].requested_model, "claude-opus-4-6");
    assert.equal(listed.json.data.sessions[0].routing_rule_id, "r-complex");
    assert.equal(listed.json.data.sessions[0].routing_reason, "Matched SQLite trigger rule");
  });
});
