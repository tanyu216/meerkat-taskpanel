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

  it("manages single-flight routing bootstrap lifecycle, wake activities, and CAS non-overwrite (0018)", async () => {
    await withBoard(({ db }) => {
      const { commands, repos } = buildCommands(db, [
        "2026-12-11T01:00:00.000Z",
        "2026-12-11T01:01:00.000Z",
        "2026-12-11T01:02:00.000Z",
        "2026-12-11T01:03:00.000Z",
        "2026-12-11T01:04:00.000Z",
        "2026-12-11T01:05:00.000Z",
        "2026-12-11T01:06:00.000Z",
        "2026-12-11T01:07:00.000Z",
      ]);

      // Initially bootstrap is null
      assert.equal(commands.getLlmRouting().bootstrap, null);

      // First trigger creates pending row + appends wake & SSE activities
      const first = commands.createLlmRoutingBootstrap({ lang: "zh", actor: HUMAN });
      assert.equal(first.created, true);
      assert.equal(first.bootstrap.status, "pending");
      assert.equal(first.bootstrap.lang, "zh");
      assert.equal(commands.getLlmRouting().bootstrap.id, first.bootstrap.id);

      // Concurrent trigger returns the same pending row idempotently
      const second = commands.createLlmRoutingBootstrap({ lang: "en", actor: HUMAN });
      assert.equal(second.created, false);
      assert.equal(second.bootstrap.id, first.bootstrap.id);

      const wakeEvents = repos.activities
        .list()
        .filter((a) => a.event === ACTIVITY_EVENT.LLM_ROUTING_BOOTSTRAP_REQUESTED);
      assert.equal(wakeEvents.length, 1);

      // Cancel frees single-flight slot
      const canceled = commands.cancelLlmRoutingBootstrap({ id: first.bootstrap.id, actor: HUMAN });
      assert.equal(canceled.bootstrap.status, "canceled");
      // Repeat cancel is idempotent
      assert.equal(
        commands.cancelLlmRoutingBootstrap({ id: first.bootstrap.id, actor: HUMAN }).bootstrap.status,
        "canceled",
      );
      // Completing a canceled request throws INVALID_TRANSITION
      assert.throws(
        () =>
          commands.completeLlmRoutingBootstrap({
            id: first.bootstrap.id,
            rules: [{ match_kinds: ["review"], target_actor_kind: "codex", target_model: "o3" }],
            actor: AGENT,
          }),
        (err) => err.code === ERROR_CODE.INVALID_TRANSITION,
      );

      // CAS non-overwrite: start a new pending request, save a rule manually, then attempt complete -> 409
      const casReq = commands.createLlmRoutingBootstrap({ lang: "en", actor: HUMAN });
      assert.equal(casReq.created, true);
      commands.setLlmRoutingRules({
        rules: [{ id: "manual-1", match_kinds: ["task"], target_actor_kind: "claude", target_model: "claude-opus-4-6" }],
        actor: HUMAN,
      });
      assert.throws(
        () =>
          commands.completeLlmRoutingBootstrap({
            id: casReq.bootstrap.id,
            rules: [{ id: "boot-1", match_kinds: ["review"], target_actor_kind: "codex", target_model: "o3" }],
            actor: AGENT,
          }),
        (err) => err.code === ERROR_CODE.ROUTING_RULES_NOT_EMPTY && err.http === 409,
      );
      // Manual rule was NOT overwritten
      assert.deepEqual(commands.getLlmRouting().rules.map((r) => r.id), ["manual-1"]);

      // Fail settles the pending request cleanly
      const failed = commands.failLlmRoutingBootstrap({
        id: casReq.bootstrap.id,
        reason: "Routing rules already exist",
        actor: AGENT,
      });
      assert.equal(failed.bootstrap.status, "failed");
      assert.equal(failed.bootstrap.lastError, "Routing rules already exist");

      // Creating a new bootstrap while rules are non-empty refuses 409
      assert.throws(
        () => commands.createLlmRoutingBootstrap({ lang: "en", actor: HUMAN }),
        (err) => err.code === ERROR_CODE.ROUTING_RULES_NOT_EMPTY && err.http === 409,
      );

      // Clear rules, trigger bootstrap, complete atomically
      commands.setLlmRoutingRules({ rules: [], actor: HUMAN });
      const okReq = commands.createLlmRoutingBootstrap({ lang: "zh", actor: HUMAN });
      const completed = commands.completeLlmRoutingBootstrap({
        id: okReq.bootstrap.id,
        rules: [
          { id: "boot-1", name: "评审", match_kinds: ["review"], target_actor_kind: "codex", target_model: "o3" },
          { id: "boot-2", name: "架构", condition_prompt: "复杂架构迁移", target_actor_kind: "claude", target_model: "claude-opus-4-6" },
        ],
        actor: AGENT,
      });
      assert.equal(completed.bootstrap.status, "completed");
      assert.equal(completed.rules.length, 2);
      assert.equal(completed.bootstrap.generatedRules.length, 2);
      assert.equal(commands.getLlmRouting().rules.length, 2);
      assert.equal(commands.getLlmRouting().bootstrap.status, "completed");

      // Idempotent repeat complete, cross-terminal INVALID_TRANSITION, empty rules refusal, and listing filters
      const repeatDone = commands.completeLlmRoutingBootstrap({
        id: okReq.bootstrap.id,
        rules: [{ id: "boot-1", match_kinds: ["review"], target_actor_kind: "codex", target_model: "o3" }],
        actor: AGENT,
      });
      assert.equal(repeatDone.bootstrap.status, "completed");
      assert.throws(
        () => commands.failLlmRoutingBootstrap({ id: okReq.bootstrap.id, reason: "late", actor: AGENT }),
        (err) => err.code === ERROR_CODE.INVALID_TRANSITION,
      );
      assert.throws(
        () => commands.cancelLlmRoutingBootstrap({ id: okReq.bootstrap.id, actor: HUMAN }),
        (err) => err.code === ERROR_CODE.INVALID_TRANSITION,
      );
      assert.equal(
        commands.failLlmRoutingBootstrap({ id: casReq.bootstrap.id, reason: "again", actor: AGENT }).bootstrap.status,
        "failed",
      );
      assert.throws(
        () => commands.completeLlmRoutingBootstrap({ id: okReq.bootstrap.id, rules: [], actor: AGENT }),
        (err) => err.code === ERROR_CODE.VALIDATION_FAILED,
      );
      assert.equal(commands.listLlmRoutingBootstraps({ limit: 10 }).length, 3);
      assert.equal(commands.listLlmRoutingBootstraps({ status: "completed" }).length, 1);
      assert.equal(commands.listLlmRoutingBootstraps({ status: "pending" }).length, 0);
    });
  });
});
