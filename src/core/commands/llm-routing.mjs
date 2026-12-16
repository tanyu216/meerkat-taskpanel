/**
 * LLM routing rules, per-platform model catalog, and one-click bootstrap
 * use-cases (0017 / 0018 / ADR 0055 / TP-0751).
 *
 * Every mutation validates before opening the SQLite transaction and appends
 * its audit activity row(s) inside the same transaction so the SSE cursor
 * advances atomically and connected clients/supervisors observe the update.
 */

import {
  LLM_ROUTING_BOOTSTRAP_STATUS,
  LLM_ROUTING_LIMITS,
  assertValidModelActorKind,
  groupModelsByKind,
  normalizeBootstrapFailureReason,
  normalizeBootstrapLang,
  normalizeBootstrapStatus,
  normalizeKindModelsSync,
  normalizeRoutingRules,
} from "../domain/llm-routing.mjs";
import { ACTIVITY_EVENT } from "../../foundation/board-vocabulary.mjs";
import { DomainError, ERROR_CODE } from "../../foundation/errors.mjs";
import { transaction } from "../storage/unit-of-work.mjs";
import { BOARD_ACTOR, actorOf } from "./context.mjs";

/**
 * Read the current ordered routing rules, per-platform model catalog,
 * published limits, and most recent bootstrap request state.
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
  const bootstrap = ctx.repos.llmRouting.getLatestBootstrap();
  return {
    rules,
    models,
    modelsByKind: groupModelsByKind(models),
    limits: LLM_ROUTING_LIMITS,
    bootstrap,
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
      const bootstrap = ctx.repos.llmRouting.getLatestBootstrap();
      return {
        rules,
        models,
        modelsByKind: groupModelsByKind(models),
        limits: LLM_ROUTING_LIMITS,
        bootstrap,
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
      const bootstrap = ctx.repos.llmRouting.getLatestBootstrap();
      return {
        changed,
        actorKinds: normalized.actorKinds,
        rules,
        models,
        modelsByKind: groupModelsByKind(models),
        limits: LLM_ROUTING_LIMITS,
        bootstrap,
      };
    },
    { op: "llmRouting.syncModels" },
  );
}

/**
 * Trigger a one-click routing bootstrap request when `llm_routing_rules` is
 * empty (0018 / TP-0751).
 *
 *   - Refuses `409 ROUTING_RULES_NOT_EMPTY` when any rule already exists.
 *   - Single-flight: when a `pending` request already exists, returns it
 *     idempotently (`created: false`) without emitting a duplicate activity.
 *   - Otherwise inserts a new `pending` request and appends both
 *     `llm_routing_bootstrap_requested` (waking the supervisor) and
 *     `llm_routing.updated` (refreshing connected SSE tabs) in one transaction.
 *
 * @param {object} ctx
 * @param {{lang?: unknown, actor?: object}} [input]
 */
export function createLlmRoutingBootstrap(ctx, input = {}) {
  const actor = actorOf(input.actor ?? BOARD_ACTOR);
  const lang = normalizeBootstrapLang(input.lang);
  const now = ctx.now();

  return transaction(
    ctx.db,
    () => {
      if (ctx.repos.llmRouting.listRules().length > 0) {
        throw new DomainError(ERROR_CODE.ROUTING_RULES_NOT_EMPTY, {
          message: "routing rules already exist; one-click bootstrap only runs when rules are empty",
          details: { field: "rules" },
        });
      }

      const existing = ctx.repos.llmRouting.findPendingBootstrap();
      if (existing !== null) {
        return { bootstrap: existing, created: false };
      }

      const bootstrap = ctx.repos.llmRouting.insertBootstrap({
        id: ctx.newId(),
        lang,
        createdBy: actor.id,
        createdKind: actor.kind,
        now,
      });

      ctx.repos.activities.append({
        taskId: null,
        actorKind: actor.kind,
        actorId: actor.id,
        event: ACTIVITY_EVENT.LLM_ROUTING_BOOTSTRAP_REQUESTED,
        changes: { bootstrap_id: bootstrap.id, lang: bootstrap.lang },
        createdAt: now,
      });
      ctx.repos.activities.append({
        taskId: null,
        actorKind: actor.kind,
        actorId: actor.id,
        event: ACTIVITY_EVENT.LLM_ROUTING_UPDATED,
        changes: {
          scope: "bootstrap",
          status: LLM_ROUTING_BOOTSTRAP_STATUS.PENDING,
          bootstrap_id: bootstrap.id,
        },
        createdAt: now,
      });

      return { bootstrap, created: true };
    },
    { op: "llmRouting.createBootstrap" },
  );
}

/**
 * Read one routing bootstrap request by id, or throw `ROUTING_BOOTSTRAP_NOT_FOUND`.
 *
 * @param {object} ctx
 * @param {{id: string}} input
 */
export function getLlmRoutingBootstrap(ctx, input) {
  const row = ctx.repos.llmRouting.getBootstrap(input.id);
  if (row === null) {
    throw new DomainError(ERROR_CODE.ROUTING_BOOTSTRAP_NOT_FOUND, {
      message: `no routing bootstrap request ${JSON.stringify(input.id)}`,
      details: { bootstrapId: input.id },
    });
  }
  return row;
}

/**
 * List routing bootstrap requests (oldest-first for `pending`, newest-first otherwise).
 *
 * @param {object} ctx
 * @param {{status?: string|null, limit?: number}} [filter]
 */
export function listLlmRoutingBootstraps(ctx, filter = {}) {
  const status = normalizeBootstrapStatus(filter.status);
  return ctx.repos.llmRouting.listBootstraps({
    status,
    limit: filter.limit,
  });
}

/**
 * Atomically settle `pending → completed` and write the generated routing rules
 * into `llm_routing_rules` in a single transaction, enforcing CAS empty-table
 * non-overwrite (0018 / TP-0751).
 *
 * @param {object} ctx
 * @param {{id: string, rules: unknown, actor?: object}} input
 */
export function completeLlmRoutingBootstrap(ctx, input) {
  const actor = actorOf(input.actor ?? BOARD_ACTOR);
  const now = ctx.now();
  const normalized = normalizeRoutingRules(input.rules, { idFactory: ctx.newId });
  if (normalized.length === 0) {
    throw new DomainError(ERROR_CODE.VALIDATION_FAILED, {
      message: "completing a routing bootstrap requires at least one valid rule",
      details: { field: "rules" },
    });
  }

  getLlmRoutingBootstrap(ctx, input);

  return transaction(
    ctx.db,
    () => {
      const current = ctx.repos.llmRouting.getBootstrap(input.id);
      if (current === null) {
        throw new DomainError(ERROR_CODE.ROUTING_BOOTSTRAP_NOT_FOUND, {
          message: `no routing bootstrap request ${JSON.stringify(input.id)}`,
          details: { bootstrapId: input.id },
        });
      }

      if (current.status === LLM_ROUTING_BOOTSTRAP_STATUS.COMPLETED) {
        const rules = ctx.repos.llmRouting.listRules();
        const models = ctx.repos.llmRouting.listModels();
        return {
          bootstrap: current,
          rules,
          models,
          modelsByKind: groupModelsByKind(models),
          limits: LLM_ROUTING_LIMITS,
        };
      }

      if (current.status !== LLM_ROUTING_BOOTSTRAP_STATUS.PENDING) {
        throw new DomainError(ERROR_CODE.INVALID_TRANSITION, {
          message: `routing bootstrap ${current.id} is ${current.status}; it cannot be completed`,
          details: {
            bootstrapId: current.id,
            from: current.status,
            to: LLM_ROUTING_BOOTSTRAP_STATUS.COMPLETED,
          },
        });
      }

      // CAS check: never overwrite user-saved rules created while bootstrap was pending.
      if (ctx.repos.llmRouting.listRules().length > 0) {
        throw new DomainError(ERROR_CODE.ROUTING_RULES_NOT_EMPTY, {
          message: "routing rules were added before bootstrap settled; refusing to overwrite",
          details: { bootstrapId: current.id, field: "rules" },
        });
      }

      const generatedRules = normalized.map((rule, rank) => ({
        ...rule,
        rank,
        createdAt: now,
        updatedAt: now,
      }));

      // Settle the bootstrap row BEFORE inserting rules so SQLite's
      // `tr_llm_routing_bootstrap_cas_empty` trigger also enforces empty-table CAS.
      const { row, changed } = ctx.repos.llmRouting.completeBootstrap(current.id, {
        generatedRules,
        settledBy: actor.id,
        settledByKind: actor.kind,
        now,
      });
      if (!changed || row === null) {
        throw new DomainError(ERROR_CODE.INVALID_TRANSITION, {
          message: `routing bootstrap ${current.id} could not be settled`,
          details: { bootstrapId: current.id },
        });
      }

      const rules = ctx.repos.llmRouting.replaceRules(normalized, { now });
      ctx.repos.activities.append({
        taskId: null,
        actorKind: actor.kind,
        actorId: actor.id,
        event: ACTIVITY_EVENT.LLM_ROUTING_UPDATED,
        changes: {
          scope: "bootstrap",
          status: LLM_ROUTING_BOOTSTRAP_STATUS.COMPLETED,
          bootstrap_id: row.id,
          count: rules.length,
        },
        createdAt: now,
      });

      const models = ctx.repos.llmRouting.listModels();
      return {
        bootstrap: row,
        rules,
        models,
        modelsByKind: groupModelsByKind(models),
        limits: LLM_ROUTING_LIMITS,
      };
    },
    { op: "llmRouting.completeBootstrap" },
  );
}

/**
 * Settle `pending → failed`, recording a clear human-readable `last_error`.
 *
 * @param {object} ctx
 * @param {{id: string, reason: unknown, actor?: object}} input
 */
export function failLlmRoutingBootstrap(ctx, input) {
  const actor = actorOf(input.actor ?? BOARD_ACTOR);
  const reason = normalizeBootstrapFailureReason(input.reason);
  const now = ctx.now();
  getLlmRoutingBootstrap(ctx, input);

  return transaction(
    ctx.db,
    () => {
      const { row, changed } = ctx.repos.llmRouting.failBootstrap(input.id, {
        reason,
        settledBy: actor.id,
        settledByKind: actor.kind,
        now,
      });
      if (row === null) {
        throw new DomainError(ERROR_CODE.ROUTING_BOOTSTRAP_NOT_FOUND, {
          message: `no routing bootstrap request ${JSON.stringify(input.id)}`,
          details: { bootstrapId: input.id },
        });
      }
      if (!changed) {
        if (row.status === LLM_ROUTING_BOOTSTRAP_STATUS.FAILED) return { bootstrap: row };
        throw new DomainError(ERROR_CODE.INVALID_TRANSITION, {
          message: `routing bootstrap ${row.id} is ${row.status}; it cannot be failed`,
          details: {
            bootstrapId: row.id,
            from: row.status,
            to: LLM_ROUTING_BOOTSTRAP_STATUS.FAILED,
          },
        });
      }
      ctx.repos.activities.append({
        taskId: null,
        actorKind: actor.kind,
        actorId: actor.id,
        event: ACTIVITY_EVENT.LLM_ROUTING_UPDATED,
        changes: {
          scope: "bootstrap",
          status: LLM_ROUTING_BOOTSTRAP_STATUS.FAILED,
          bootstrap_id: row.id,
          reason,
        },
        createdAt: now,
      });
      return { bootstrap: row };
    },
    { op: "llmRouting.failBootstrap" },
  );
}

/**
 * Settle `pending → canceled` so a user can fall back to manual rule creation
 * (for example when no local supervisor is running).
 *
 * @param {object} ctx
 * @param {{id: string, actor?: object}} input
 */
export function cancelLlmRoutingBootstrap(ctx, input) {
  const actor = actorOf(input.actor ?? BOARD_ACTOR);
  const now = ctx.now();
  getLlmRoutingBootstrap(ctx, input);

  return transaction(
    ctx.db,
    () => {
      const { row, changed } = ctx.repos.llmRouting.cancelBootstrap(input.id, {
        settledBy: actor.id,
        settledByKind: actor.kind,
        now,
      });
      if (row === null) {
        throw new DomainError(ERROR_CODE.ROUTING_BOOTSTRAP_NOT_FOUND, {
          message: `no routing bootstrap request ${JSON.stringify(input.id)}`,
          details: { bootstrapId: input.id },
        });
      }
      if (!changed) {
        if (row.status === LLM_ROUTING_BOOTSTRAP_STATUS.CANCELED) return { bootstrap: row };
        throw new DomainError(ERROR_CODE.INVALID_TRANSITION, {
          message: `routing bootstrap ${row.id} is ${row.status}; it cannot be canceled`,
          details: {
            bootstrapId: row.id,
            from: row.status,
            to: LLM_ROUTING_BOOTSTRAP_STATUS.CANCELED,
          },
        });
      }
      ctx.repos.activities.append({
        taskId: null,
        actorKind: actor.kind,
        actorId: actor.id,
        event: ACTIVITY_EVENT.LLM_ROUTING_UPDATED,
        changes: {
          scope: "bootstrap",
          status: LLM_ROUTING_BOOTSTRAP_STATUS.CANCELED,
          bootstrap_id: row.id,
        },
        createdAt: now,
      });
      return { bootstrap: row };
    },
    { op: "llmRouting.cancelBootstrap" },
  );
}
