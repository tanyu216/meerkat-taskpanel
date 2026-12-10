/**
 * Core command & repository tests for LLM routing rules, per-platform model
 * catalog sync, and `agent_sessions` routing provenance passthrough (0017 / ADR 0055).
 */

import assert from "node:assert/strict";
import test, { after, describe, it } from "node:test";

import { createCommands, createContext, createRepositories } from "../../../src/core/index.mjs";
import { ACTIVITY_EVENT } from "../../../src/foundation/board-vocabulary.mjs";
import { ERROR_CODE } from "../../../src/foundation/errors.mjs";
import { cleanupTempDirs, withBoard } from "../../helpers/sqlite-fixture.mjs";

after(cleanupTempDirs);

const HUMAN = { kind: "human", id: "terry" };
const AGENT = { kind: "claude", id: "Linus" };

function buildCommands(db, times) {
  let idx = 0;
  let seq = 0;
  const repos = createRepositories(db);
  const ctx = createContext({
    db,
    repos,
    clock: () => times[Math.min(idx++, times.length - 1)],
    idFactory: () => `rule-${++seq}`,
  });
  return { commands: createCommands(ctx), repos };
}

describe("core/commands/llm-routing — rules and model catalog", () => {
  it("returns empty rules, empty 4-platform catalog, and limits by default", async () => {
    await withBoard(({ db }) => {
      const { commands } = buildCommands(db, ["2026-12-10T21:00:00.000Z"]);
      const snapshot = commands.getLlmRouting();
      assert.deepEqual(snapshot.rules, []);
      assert.deepEqual(snapshot.models, []);
      assert.deepEqual(Object.keys(snapshot.modelsByKind), ["claude", "codex", "pi", "antigravity"]);
      assert.deepEqual(snapshot.limits, { max_rules: 64, max_condition_chars: 1000 });
    });
  });

  it("atomically replaces rules with rank 0..N-1, preserves created_at for kept ids, and logs activity", async () => {
    await withBoard(({ db }) => {
      const t1 = "2026-12-10T21:00:00.000Z";
      const t2 = "2026-12-10T21:05:00.000Z";
      const { commands, repos } = buildCommands(db, [t1, t2]);

      const first = commands.setLlmRoutingRules({
        actor: HUMAN,
        rules: [
          {
            id: "r-review",
            name: "Cross-platform review",
            match_kinds: ["review"],
            target_actor_kind: "codex",
            target_model: "o3",
          },
          {
            name: "Complex engineering",
            match_roles: ["Linus"],
            condition_prompt: "SQLite trigger or concurrency lock",
            target_actor_kind: "claude",
            target_model: "claude-opus-4-6",
          },
        ],
      });

      assert.equal(first.rules.length, 2);
      assert.equal(first.rules[0].id, "r-review");
      assert.equal(first.rules[0].rank, 0);
      assert.equal(first.rules[0].createdAt, t1);
      assert.equal(first.rules[1].id, "rule-1");
      assert.equal(first.rules[1].rank, 1);

      // Reorder + update: existing id keeps original created_at while updated_at advances
      const second = commands.setLlmRoutingRules({
        actor: HUMAN,
        rules: [
          {
            id: "rule-1",
            enabled: false,
            match_roles: ["Linus"],
            condition_prompt: "Architecture or migrations",
            target_actor_kind: "claude",
            target_model: "claude-opus-4-6",
          },
          {
            id: "r-review",
            match_kinds: ["review"],
            target_actor_kind: "codex",
            target_model: "gpt-5.3-codex",
          },
        ],
      });

      assert.deepEqual(second.rules.map((r) => [r.id, r.rank, r.enabled]), [
        ["rule-1", 0, false],
        ["r-review", 1, true],
      ]);
      assert.equal(second.rules[0].createdAt, t1);
      assert.equal(second.rules[0].updatedAt, t2);
      assert.equal(second.rules[1].targetModel, "gpt-5.3-codex");

      // Invalid payload is refused atomically without disturbing stored rows
      assert.throws(
        () =>
          commands.setLlmRoutingRules({
            actor: HUMAN,
            rules: [{ id: "bad", target_model: "-evil", match_kinds: ["task"] }],
          }),
        (err) => err.code === ERROR_CODE.VALIDATION_FAILED,
      );
      assert.equal(commands.getLlmRouting().rules.length, 2);

      const events = repos.activities.list().filter((a) => a.event === ACTIVITY_EVENT.LLM_ROUTING_UPDATED);
      assert.equal(events.length, 2);
      assert.equal(events[0].taskId, null);
      assert.deepEqual(events[0].changes, { scope: "rules", count: 2 });
    });
  });

  it("syncs per-platform models idempotently and removes stale models per synced kind", async () => {
    await withBoard(({ db }) => {
      const t1 = "2026-12-10T21:00:00.000Z";
      const t2 = "2026-12-10T21:01:00.000Z";
      const t3 = "2026-12-10T21:02:00.000Z";
      const { commands, repos } = buildCommands(db, [t1, t2, t3]);

      const first = commands.syncLlmKindModels({
        actor: AGENT,
        actorKind: "codex",
        models: [
          { model_id: "o3", display_name: "OpenAI o3", is_default: true, source: "cli_probe" },
          { model_id: "o4-mini", source: "cli_probe" },
        ],
      });
      assert.equal(first.changed, true);
      assert.equal(first.modelsByKind.codex.length, 2);
      assert.equal(first.modelsByKind.codex[0].modelId, "o3");
      assert.equal(first.modelsByKind.codex[0].updatedAt, t1);

      // Identical repeat sync is a no-op (idempotent): changed=false, updatedAt unchanged, no extra activity
      const repeat = commands.syncLlmKindModels({
        actor: AGENT,
        actorKind: "codex",
        models: [
          { model_id: "o4-mini", source: "cli_probe" },
          { model_id: "o3", display_name: "OpenAI o3", is_default: true, source: "cli_probe" },
        ],
      });
      assert.equal(repeat.changed, false);
      assert.equal(repeat.modelsByKind.codex[0].updatedAt, t1);

      // Syncing a new list for codex removes stale `o4-mini` without affecting other platforms
      commands.syncLlmKindModels({
        actor: AGENT,
        actorKind: "claude",
        models: [{ model_id: "claude-opus-4-6", is_default: true, source: "config" }],
      });
      const updated = commands.syncLlmKindModels({
        actor: AGENT,
        actorKind: "codex",
        models: [{ model_id: "gpt-5.3-codex", is_default: true, source: "cli_probe" }],
      });
      assert.equal(updated.changed, true);
      assert.deepEqual(updated.modelsByKind.codex.map((m) => m.modelId), ["gpt-5.3-codex"]);
      assert.deepEqual(updated.modelsByKind.claude.map((m) => m.modelId), ["claude-opus-4-6"]);

      // Scoped read returns only the requested platform
      const codexOnly = commands.getLlmRouting({ actorKind: "codex" });
      assert.deepEqual(codexOnly.models.map((m) => m.modelId), ["gpt-5.3-codex"]);
      assert.deepEqual(codexOnly.modelsByKind.claude, []);

      const events = repos.activities.list().filter((a) => a.event === ACTIVITY_EVENT.LLM_ROUTING_UPDATED);
      assert.equal(events.length, 3);
    });
  });

  it("persists and preserves agent_sessions routing provenance separately from runtime telemetry.model", async () => {
    await withBoard(({ db }) => {
      const { commands } = buildCommands(db, [
        "2026-12-10T21:00:00.000Z",
        "2026-12-10T21:01:00.000Z",
        "2026-12-10T21:02:00.000Z",
        "2026-12-10T21:03:00.000Z",
        "2026-12-10T21:04:00.000Z",
      ]);
      commands.createProject({ id: "tp", name: "TaskPanel", actor: HUMAN });
      const task = commands.createTask({ projectId: "tp", title: "Route test", actor: HUMAN });

      const registered = commands.registerSession({
        taskId: task.id,
        seg: "worker",
        owner: "Linus",
        ownerKind: "claude",
        sessionId: "sid-1",
        requestedModel: "claude-opus-4-6",
        routingRuleId: "r-complex",
        routingReason: "Matched rule r-complex (SQLite migration)",
        actor: AGENT,
      });
      assert.equal(registered.requestedModel, "claude-opus-4-6");
      assert.equal(registered.routingRuleId, "r-complex");
      assert.equal(registered.routingReason, "Matched rule r-complex (SQLite migration)");
      assert.equal(registered.model, null, "runtime telemetry.model remains untouched");

      // Re-register with telemetry only (omitting routing provenance) preserves routing provenance
      const refreshed = commands.registerSession({
        taskId: task.id,
        seg: "worker",
        owner: "Linus",
        ownerKind: "claude",
        sessionId: "sid-1",
        telemetry: { model: "claude-opus-4-6-20260101" },
        actor: AGENT,
      });
      assert.equal(refreshed.requestedModel, "claude-opus-4-6");
      assert.equal(refreshed.routingRuleId, "r-complex");
      assert.equal(refreshed.model, "claude-opus-4-6-20260101");

      // Leading-hyphen requested_model is rejected before touching DB
      assert.throws(
        () =>
          commands.registerSession({
            taskId: task.id,
            seg: "worker",
            owner: "Linus",
            ownerKind: "claude",
            sessionId: "sid-1",
            requestedModel: "--inject",
            actor: AGENT,
          }),
        (err) => err.code === ERROR_CODE.VALIDATION_FAILED,
      );
    });
  });
});
