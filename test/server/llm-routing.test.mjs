/**
 * HTTP + SSE tests for `/api/v1/llm-routing` and `agent_sessions` routing
 * provenance passthrough (0017 / ADR 0055, TP-0748).
 */

import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { after, before, describe, it } from "node:test";
import { rmSyncSafe } from "../helpers/cross-platform.mjs";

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
  for (const dir of tempDirs) rmSyncSafe(dir);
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

  let pending = null;

  const next = async (predicate, timeoutMs = 4_000) => {
    const deadline = Date.now() + timeoutMs;
    while (!frames.some(predicate)) {
      const remaining = deadline - Date.now();
      if (remaining <= 0) throw new Error(`timed out waiting for SSE event; saw ${JSON.stringify(frames)}`);
      pending ??= reader.read();
      const chunk = await Promise.race([
        pending,
        new Promise((resolve) => setTimeout(() => resolve(null), Math.min(remaining, 50))),
      ]);
      if (chunk === null) continue;
      pending = null;
      const { value, done } = chunk;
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

  return {
    frames,
    next,
    close: () => {
      pending?.catch(() => {});
      controller.abort();
    },
  };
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
            match_labels: ["Security", "security", "  perf "],
            condition_prompt: "SQLite trigger or concurrency bug",
            target_actor_kind: "claude",
            target_model: "claude-opus-4-6",
          },
          {
            id: "r-label-only",
            enabled: true,
            name: "Docs only",
            match_labels: ["docs"],
            target_actor_kind: "auto",
            target_model: "claude-sonnet-4-6",
          },
        ],
      });
      assert.equal(saved.status, 200);
      assert.deepEqual(
        saved.json.data.rules.map((r) => [r.id, r.rank, r.match_labels, r.target_actor_kind, r.target_model]),
        [
          ["r-review", 0, [], "codex", "o3"],
          ["r-complex", 1, ["Security", "perf"], "claude", "claude-opus-4-6"],
          ["r-label-only", 2, ["docs"], "auto", "claude-sonnet-4-6"],
        ],
      );

      const frame = await stream.next(
        (event) => event.event === ACTIVITY_EVENT.LLM_ROUTING_UPDATED && event.changes?.scope === "rules",
      );
      assert.equal(frame.task_id, null);
      assert.equal(frame.changes.count, 3);

      // Bad rule (hyphen model / empty condition) is refused with 400 and leaves stored rules intact
      const badModel = await api("PUT", "/api/v1/llm-routing", {
        rules: [{ match_kinds: ["task"], target_model: "--flag" }],
      });
      assert.equal(badModel.status, 400);
      assert.equal(badModel.json.error.code, ERROR_CODE.VALIDATION_FAILED);

      const emptyCond = await api("PUT", "/api/v1/llm-routing", {
        rules: [{ condition_prompt: "   ", match_roles: [], match_kinds: [], match_labels: [], target_model: "opus" }],
      });
      assert.equal(emptyCond.status, 400);
      assert.equal(emptyCond.json.error.code, ERROR_CODE.VALIDATION_FAILED);

      const badLabels = await api("PUT", "/api/v1/llm-routing", {
        rules: [{ match_labels: ["  "], target_model: "opus" }],
      });
      assert.equal(badLabels.status, 400);
      assert.equal(badLabels.json.error.code, ERROR_CODE.VALIDATION_FAILED);

      const stillThere = await api("GET", "/api/v1/llm-routing");
      assert.equal(stillThere.json.data.rules.length, 3);
      assert.deepEqual(stillThere.json.data.rules[2].match_labels, ["docs"]);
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

  it("supports empty-table bootstrap create, list, cancel, fail, CAS complete, and SSE broadcasts (0018)", async () => {
    // Clear rules first so bootstrap can run on an empty table
    const cleared = await api("PUT", "/api/v1/llm-routing", { rules: [] });
    assert.equal(cleared.status, 200);

    const stream = await subscribeEvents();
    try {

      // 1. Trigger bootstrap (single-flight)
      const created = await api("POST", "/api/v1/llm-routing/bootstrap", { lang: "zh" });
      assert.equal(created.status, 200);
      assert.equal(created.json.data.created, true);
      const bootId = created.json.data.bootstrap.id;
      assert.equal(created.json.data.bootstrap.status, "pending");
      assert.equal(created.json.data.bootstrap.lang, "zh");

      // Idempotent second POST returns the exact same pending row
      const dup = await api("POST", "/api/v1/llm-routing/bootstrap", { lang: "en" });
      assert.equal(dup.status, 200);
      assert.equal(dup.json.data.created, false);
      assert.equal(dup.json.data.bootstrap.id, bootId);

      // Wake activity + SSE update emitted
      const wake = await stream.next(
        (event) => event.event === ACTIVITY_EVENT.LLM_ROUTING_BOOTSTRAP_REQUESTED,
      );
      assert.equal(wake.changes.bootstrap_id, bootId);

      const pendingList = await api("GET", "/api/v1/llm-routing/bootstraps?status=pending");
      assert.equal(pendingList.status, 200);
      assert.equal(pendingList.json.data.bootstraps.length, 1);
      assert.equal(pendingList.json.data.bootstraps[0].id, bootId);

      // GET /api/v1/llm-routing carries latest bootstrap status
      const snap = await api("GET", "/api/v1/llm-routing");
      assert.equal(snap.json.data.bootstrap.id, bootId);
      assert.equal(snap.json.data.bootstrap.status, "pending");

      // 2. Cancel returns to canceled
      const canceled = await api("POST", `/api/v1/llm-routing/bootstrap/${bootId}/cancel`);
      assert.equal(canceled.status, 200);
      assert.equal(canceled.json.data.bootstrap.status, "canceled");

      // 3. Create another pending request and test CAS refusal when rules appear concurrently
      const second = await api("POST", "/api/v1/llm-routing/bootstrap", { lang: "en" });
      const secondId = second.json.data.bootstrap.id;
      await api("PUT", "/api/v1/llm-routing", {
        rules: [{ id: "manual-keep", match_kinds: ["task"], target_actor_kind: "claude", target_model: "claude-opus-4-6" }],
      });
      const casRejected = await api("POST", `/api/v1/llm-routing/bootstrap/${secondId}/complete`, {
        rules: [{ id: "boot-overwrite", match_kinds: ["review"], target_actor_kind: "codex", target_model: "o3" }],
      });
      assert.equal(casRejected.status, 409);
      assert.equal(casRejected.json.error.code, ERROR_CODE.ROUTING_RULES_NOT_EMPTY);

      // Mark second as failed
      const failed = await api("POST", `/api/v1/llm-routing/bootstrap/${secondId}/fail`, {
        reason: "Rules already exist",
      });
      assert.equal(failed.status, 200);
      assert.equal(failed.json.data.bootstrap.status, "failed");
      assert.equal(failed.json.data.bootstrap.last_error, "Rules already exist");

      // Triggering while non-empty returns 409
      const refused = await api("POST", "/api/v1/llm-routing/bootstrap", { lang: "en" });
      assert.equal(refused.status, 409);
      assert.equal(refused.json.error.code, ERROR_CODE.ROUTING_RULES_NOT_EMPTY);

      // 4. Clear rules, trigger, and complete atomically
      await api("PUT", "/api/v1/llm-routing", { rules: [] });
      const third = await api("POST", "/api/v1/llm-routing/bootstrap", { lang: "zh" });
      const thirdId = third.json.data.bootstrap.id;
      const done = await api("POST", `/api/v1/llm-routing/bootstrap/${thirdId}/complete`, {
        rules: [
          { id: "boot_01", name: "Review", match_kinds: ["review"], target_actor_kind: "codex", target_model: "o3" },
        ],
      });
      assert.equal(done.status, 200);
      assert.equal(done.json.data.bootstrap.status, "completed");
      assert.equal(done.json.data.rules.length, 1);
      assert.equal(done.json.data.rules[0].id, "boot_01");

      const completedFrame = await stream.next(
        (event) =>
          event.event === ACTIVITY_EVENT.LLM_ROUTING_UPDATED &&
          event.changes?.scope === "bootstrap" &&
          event.changes?.status === "completed",
      );
      assert.equal(completedFrame.changes.bootstrap_id, thirdId);
    } finally {
      stream.close();
    }
  });
});
