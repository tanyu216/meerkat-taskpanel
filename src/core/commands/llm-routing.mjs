/**
 * LLM routing rules & per-platform model catalog use-cases (0017 / ADR 0055).
 *
 * Every mutation validates before opening the SQLite transaction and appends
 * one `llm_routing.updated` activity row inside the same transaction so the
 * SSE cursor advances once and connected clients observe the update.
 */

import {
  LLM_ROUTING_LIMITS,
  assertValidModelActorKind,
  groupModelsByKind,
  normalizeKindModelsSync,
  normalizeRoutingRules,
} from "../domain/llm-routing.mjs";
import { ACTIVITY_EVENT } from "../../foundation/board-vocabulary.mjs";
import { transaction } from "../storage/unit-of-work.mjs";
import { BOARD_ACTOR, actorOf } from "./context.mjs";

/**
 * Read the current ordered routing rules, per-platform model catalog, and
 * published limits. Optional `actorKind` narrows the flat `models` list while
 * keeping `modelsByKind` shaped across all four loop platforms.
 *
 * @param {object} ctx
 * @param {{actorKind?: string}} [input]
 */
export function getLlmRouting(ctx, input = {}) {
  const actorKind =
    input.actorKind === undefined || input.actorKind === null || input.actorKind === ""
      ? undefined
      : assertValidModelActorKind(input.actorKind, "actor_kind");
  const rules = ctx.repos.llmRouting.listRules();
  const models = ctx.repos.llmRouting.listModels(actorKind === undefined ? {} : { actorKind });
  return {
    rules,
    models,
    modelsByKind: groupModelsByKind(models),
    limits: LLM_ROUTING_LIMITS,
  };
}

/**
 * Atomically replace the ordered routing rule table (`rank 0..N-1`) in one
 * transaction and broadcast `llm_routing.updated`.
 *
 * @param {object} ctx
 * @param {{rules: unknown, actor?: object}} input
 */
export function setLlmRoutingRules(ctx, input) {
  const actor = actorOf(input.actor ?? BOARD_ACTOR);
  const now = ctx.now();
  const normalized = normalizeRoutingRules(input.rules, { idFactory: ctx.newId });

  return transaction(
    ctx.db,
    () => {
      const rules = ctx.repos.llmRouting.replaceRules(normalized, { now });
      ctx.repos.activities.append({
        taskId: null,
        actorKind: actor.kind,
        actorId: actor.id,
        event: ACTIVITY_EVENT.LLM_ROUTING_UPDATED,
        changes: { scope: "rules", count: rules.length },
        createdAt: now,
      });
      const models = ctx.repos.llmRouting.listModels();
      return {
        rules,
        models,
        modelsByKind: groupModelsByKind(models),
        limits: LLM_ROUTING_LIMITS,
      };
    },
    { op: "llmRouting.setRules" },
  );
}

/**
 * Idempotently sync per-platform model catalog rows and broadcast
 * `llm_routing.updated` whenever the stored snapshot changes.
 *
 * @param {object} ctx
 * @param {{actorKind?: string, actor_kind?: string, models: unknown, actor?: object}} input
 */
export function syncLlmKindModels(ctx, input) {
  const actor = actorOf(input.actor ?? BOARD_ACTOR);
  const now = ctx.now();
  const normalized = normalizeKindModelsSync({
    actorKind: input.actorKind ?? input.actor_kind,
    models: input.models,
  });

  return transaction(
    ctx.db,
    () => {
      const { changed, models } = ctx.repos.llmRouting.syncModels(normalized.entries, {
        actorKinds: normalized.actorKinds,
        now,
      });
      if (changed) {
        ctx.repos.activities.append({
          taskId: null,
          actorKind: actor.kind,
          actorId: actor.id,
          event: ACTIVITY_EVENT.LLM_ROUTING_UPDATED,
          changes: {
            scope: "models",
            actor_kinds: normalized.actorKinds,
            count: normalized.entries.length,
          },
          createdAt: now,
        });
      }
      const rules = ctx.repos.llmRouting.listRules();
      return {
        changed,
        actorKinds: normalized.actorKinds,
        rules,
        models,
        modelsByKind: groupModelsByKind(models),
        limits: LLM_ROUTING_LIMITS,
      };
    },
    { op: "llmRouting.syncModels" },
  );
}
