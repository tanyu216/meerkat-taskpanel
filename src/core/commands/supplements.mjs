/**
 * Run steering (BM-12 / ADR 0056) use-cases:
 *   - `createSupplement` — validate identity, live run, capability, quota and
 *     idempotency inside one SQLite write transaction, persist `run_supplements`
 *     and emit lightweight `supplement_requested` activity.
 *   - `listSupplements` — read supplements for a card plus `activeRun` metadata.
 *   - `getSupplement` — read one supplement by id (used by Pool mailbox hydration).
 *   - `recordSupplementReceipt` — Board-only CAS receipt update (`delivered` /
 *     `retryable` / `failed`) emitting `supplement_receipt`.
 */

import {
  ACTIVITY_EVENT,
  SUPPLEMENT_STATUS,
  SUPPLEMENT_STATUSES,
} from "../../foundation/board-vocabulary.mjs";
import { DomainError, ERROR_CODE } from "../../foundation/errors.mjs";
import {
  STEERABLE_TASK_STATUSES,
  assertCanRecordReceipt,
  assertCanSteer,
  normalizeMaxSupplementsPerRun,
  sessionCanSupplement,
  totalSubmissionCapFor,
  validateReceiptTransition,
  validateSupplementBody,
  validateSupplementIdem,
} from "../domain/supplement.mjs";
import { transaction } from "../storage/unit-of-work.mjs";
import { isSessionLive } from "./agent-sessions.mjs";
import { actorOf } from "./context.mjs";
import { resolveActorId } from "./dictionary.mjs";

function liveRunningSession(repos, task, options = {}) {
  if (!STEERABLE_TASK_STATUSES.includes(task.status)) return null;
  const rows = repos.sessions.listRunningByTasks([task.id]);
  for (const row of rows) {
    if (isSessionLive(row, options)) return row;
  }
  return null;
}

/**
 * Create a mid-run steering supplement targeting the card's active live run.
 *
 * @param {object} ctx
 * @param {{
 *   taskId: string,
 *   body: string,
 *   idem?: string|null,
 *   expectedSessionId?: string|null,
 *   expectedDispatchGen?: number|null,
 *   actor: {kind: string, id: string},
 *   requestSessionId?: string|null,
 *   isAlive?: (pid: number) => boolean,
 * }} input
 */
export function createSupplement(ctx, input) {
  const actor = actorOf(input.actor);
  const body = validateSupplementBody(input.body);
  const idem = validateSupplementIdem(input.idem);
  const expectedSessionId =
    typeof input.expectedSessionId === "string" && input.expectedSessionId.trim() !== ""
      ? input.expectedSessionId.trim()
      : null;
  let expectedDispatchGen = null;
  if (input.expectedDispatchGen !== undefined && input.expectedDispatchGen !== null) {
    const parsed = Number(input.expectedDispatchGen);
    if (!Number.isInteger(parsed) || parsed < 1) {
      throw new DomainError(ERROR_CODE.VALIDATION_FAILED, {
        message: "expected_dispatch_gen must be a positive integer",
        details: { field: "expected_dispatch_gen", received: input.expectedDispatchGen },
      });
    }
    expectedDispatchGen = parsed;
  }

  const now = ctx.now();
  const limit = normalizeMaxSupplementsPerRun(ctx.maxSupplementsPerRun?.());
  const totalCap = totalSubmissionCapFor(limit);

  return transaction(
    ctx.db,
    () => {
      const task = ctx.repos.tasks.requireAnyRef(input.taskId);
      const running = ctx.repos.sessions.listRunningByTasks([task.id])[0] ?? null;

      // R4: enforce author whitelist and anti-self-steer before leaking run state.
      assertCanSteer(actor, running, { requestSessionId: input.requestSessionId });

      const live = liveRunningSession(ctx.repos, task, {
        ...(typeof input.isAlive === "function" ? { isAlive: input.isAlive } : {}),
      });
      if (live === null) {
        throw new DomainError(ERROR_CODE.NO_INFLIGHT_RUN, {
          message: `card ${task.identifier} has no live in-flight run to steer`,
          details: { taskId: task.id, identifier: task.identifier, status: task.status },
        });
      }
      if (expectedSessionId !== null && live.id !== expectedSessionId) {
        throw new DomainError(ERROR_CODE.NO_INFLIGHT_RUN, {
          message: `expected session ${expectedSessionId} is no longer the active run on ${task.identifier}`,
          details: {
            taskId: task.id,
            expectedSessionId,
            activeSessionId: live.id,
          },
        });
      }
      if (expectedDispatchGen !== null && Number(live.dispatchGen) !== expectedDispatchGen) {
        throw new DomainError(ERROR_CODE.NO_INFLIGHT_RUN, {
          message: `expected dispatch generation ${expectedDispatchGen} is no longer active (current: ${live.dispatchGen})`,
          details: {
            taskId: task.id,
            sessionId: live.id,
            expectedDispatchGen,
            activeDispatchGen: live.dispatchGen,
          },
        });
      }

      // E5: idempotent replay within `(session_id, dispatch_gen, idem)`.
      if (idem !== null) {
        const existing = ctx.repos.supplements.getByIdem(live.id, live.dispatchGen, idem);
        if (existing !== null) {
          const stats = ctx.repos.supplements.runStats(live.id, live.dispatchGen);
          return {
            supplement: existing,
            idempotent: true,
            runCap: { used: stats.effectiveCount, limit },
          };
        }
      }

      // D5: preflight capability check when session explicitly declared `can_supplement=false`.
      if (sessionCanSupplement(live) === false) {
        throw new DomainError(ERROR_CODE.SUPPLEMENT_UNSUPPORTED, {
          message: `active ${live.ownerKind} session on ${task.identifier} does not support mid-run steering`,
          details: {
            taskId: task.id,
            sessionId: live.id,
            ownerKind: live.ownerKind,
          },
        });
      }

      // R5: per-run effective cap (`status != 'failed'`) and total submission bound.
      const stats = ctx.repos.supplements.runStats(live.id, live.dispatchGen);
      if (stats.effectiveCount >= limit || stats.totalCount >= totalCap) {
        throw new DomainError(ERROR_CODE.SUPPLEMENT_CAP_REACHED, {
          message: `run ${live.id}#${live.dispatchGen} has reached its supplement cap (${stats.effectiveCount}/${limit})`,
          details: {
            taskId: task.id,
            sessionId: live.id,
            dispatchGen: live.dispatchGen,
            used: stats.effectiveCount,
            limit,
            total: stats.totalCount,
            totalCap,
          },
        });
      }

      const authorId = resolveActorId({ repos: ctx.repos, now }, { name: actor.id, actorKind: actor.kind });
      let stored;
      try {
        stored = ctx.repos.supplements.insert({
          id: ctx.newId(),
          taskId: task.id,
          sessionId: live.id,
          dispatchGen: live.dispatchGen,
          seq: stats.nextSeq,
          idem,
          body,
          authorKind: actor.kind,
          authorId,
          status: SUPPLEMENT_STATUS.PENDING,
          attempts: 0,
          failureReason: null,
          errorDetail: null,
          createdAt: now,
          updatedAt: now,
          deliveredAt: null,
        });
      } catch (err) {
        // Racing duplicate idem: converge cleanly onto the winner.
        if (err?.code === ERROR_CODE.IDEM_EXISTS && idem !== null) {
          const winner = ctx.repos.supplements.getByIdem(live.id, live.dispatchGen, idem);
          if (winner !== null) {
            const latest = ctx.repos.supplements.runStats(live.id, live.dispatchGen);
            return {
              supplement: winner,
              idempotent: true,
              runCap: { used: latest.effectiveCount, limit },
            };
          }
        }
        throw err;
      }

      const loopId =
        typeof live.meta?.loop === "string" && live.meta.loop.trim() !== ""
          ? live.meta.loop.trim()
          : null;
      ctx.repos.activities.append({
        taskId: task.id,
        actorKind: actor.kind,
        actorId: actor.id,
        event: ACTIVITY_EVENT.SUPPLEMENT_REQUESTED,
        changes: {
          supplement_id: stored.id,
          session_id: stored.sessionId,
          dispatch_gen: stored.dispatchGen,
          seq: stored.seq,
          loop_id: loopId,
          project_id: task.projectId,
        },
        createdAt: now,
      });

      return {
        supplement: stored,
        idempotent: false,
        runCap: { used: stats.effectiveCount + 1, limit },
      };
    },
    { op: "supplements.create" },
  );
}

/**
 * List supplements for a card together with its `activeRun` projection.
 *
 * @param {object} ctx
 * @param {{
 *   taskId: string,
 *   sessionId?: string,
 *   dispatchGen?: number,
 *   status?: string,
 *   limit?: number,
 *   isAlive?: (pid: number) => boolean,
 * }} input
 */
export function listSupplements(ctx, input) {
  if (input.status !== undefined && input.status !== "") {
    if (!SUPPLEMENT_STATUSES.includes(input.status)) {
      throw new DomainError(ERROR_CODE.VALIDATION_FAILED, {
        message: `invalid supplement status filter ${JSON.stringify(input.status)}`,
        details: { field: "status", received: input.status, allowed: SUPPLEMENT_STATUSES },
      });
    }
  }
  if (input.dispatchGen !== undefined && input.dispatchGen !== null) {
    const parsed = Number(input.dispatchGen);
    if (!Number.isInteger(parsed) || parsed < 1) {
      throw new DomainError(ERROR_CODE.VALIDATION_FAILED, {
        message: "dispatch_gen must be a positive integer",
        details: { field: "dispatch_gen", received: input.dispatchGen },
      });
    }
  }
  if (input.limit !== undefined && input.limit !== null) {
    const parsed = Number(input.limit);
    if (!Number.isInteger(parsed) || parsed < 1) {
      throw new DomainError(ERROR_CODE.VALIDATION_FAILED, {
        message: "limit must be a positive integer",
        details: { field: "limit", received: input.limit },
      });
    }
  }

  const task = ctx.repos.tasks.requireAnyRef(input.taskId);
  const supplements = ctx.repos.supplements.listByTask({
    taskId: task.id,
    sessionId: input.sessionId,
    dispatchGen: input.dispatchGen,
    status: input.status,
    limit: input.limit,
  });

  const live = liveRunningSession(ctx.repos, task, {
    ...(typeof input.isAlive === "function" ? { isAlive: input.isAlive } : {}),
  });
  let activeRun = null;
  if (live !== null) {
    const limit = normalizeMaxSupplementsPerRun(ctx.maxSupplementsPerRun?.());
    const stats = ctx.repos.supplements.runStats(live.id, live.dispatchGen);
    activeRun = {
      sessionId: live.id,
      dispatchGen: live.dispatchGen,
      owner: live.owner,
      ownerKind: live.ownerKind,
      seg: live.seg,
      canSupplement: sessionCanSupplement(live),
      used: stats.effectiveCount,
      limit,
    };
  }

  return { task, supplements, activeRun };
}

/**
 * Fetch one supplement by id.
 *
 * @param {object} ctx
 * @param {{id: string}} input
 */
export function getSupplement(ctx, input) {
  const id = typeof input?.id === "string" ? input.id.trim() : "";
  if (id === "") {
    throw new DomainError(ERROR_CODE.VALIDATION_FAILED, {
      message: "supplement id is required",
      details: { field: "id" },
    });
  }
  const supplement = ctx.repos.supplements.get(id);
  if (supplement === null) {
    throw new DomainError(ERROR_CODE.NOT_FOUND, {
      message: `no supplement ${id}`,
      details: { id },
    });
  }
  return supplement;
}

/**
 * Record one delivery receipt transition (`delivered` / `retryable` / `failed`).
 * Strictly limited to `system:Board` (the supervisor pool).
 *
 * @param {object} ctx
 * @param {{
 *   id: string,
 *   status: string,
 *   dispatchGen: number,
 *   reason?: string|null,
 *   error?: string|null,
 *   attempted?: boolean,
 *   actor: {kind: string, id: string},
 * }} input
 */
export function recordSupplementReceipt(ctx, input) {
  const actor = actorOf(input.actor);
  assertCanRecordReceipt(actor);

  const id = typeof input?.id === "string" ? input.id.trim() : "";
  if (id === "") {
    throw new DomainError(ERROR_CODE.VALIDATION_FAILED, {
      message: "supplement id is required",
      details: { field: "id" },
    });
  }
  const dispatchGen = Number(input?.dispatchGen);
  if (!Number.isInteger(dispatchGen) || dispatchGen < 1) {
    throw new DomainError(ERROR_CODE.VALIDATION_FAILED, {
      message: "dispatch_gen must be a positive integer",
      details: { field: "dispatch_gen", received: input?.dispatchGen },
    });
  }

  const now = ctx.now();
  return transaction(
    ctx.db,
    () => {
      const current = ctx.repos.supplements.get(id);
      if (current === null) {
        throw new DomainError(ERROR_CODE.NOT_FOUND, {
          message: `no supplement ${id}`,
          details: { id },
        });
      }
      if (Number(current.dispatchGen) !== dispatchGen) {
        throw new DomainError(ERROR_CODE.SESSION_STALE_DISPATCH, {
          message: `supplement ${id} belongs to dispatch generation ${current.dispatchGen}, not ${dispatchGen}`,
          details: {
            id,
            currentDispatchGen: current.dispatchGen,
            expectedDispatchGen: dispatchGen,
          },
        });
      }
      const transition = validateReceiptTransition(current.status, {
        status: input.status,
        reason: input.reason,
        error: input.error,
        attempted: input.attempted,
      });
      const { supplement } = ctx.repos.supplements.updateReceiptCas({
        id: current.id,
        dispatchGen,
        status: transition.status,
        failureReason: transition.failureReason,
        errorDetail: transition.errorDetail,
        attempted: transition.attempted,
        now,
      });

      ctx.repos.activities.append({
        taskId: supplement.taskId,
        actorKind: actor.kind,
        actorId: actor.id,
        event: ACTIVITY_EVENT.SUPPLEMENT_RECEIPT,
        changes: {
          supplement_id: supplement.id,
          session_id: supplement.sessionId,
          dispatch_gen: supplement.dispatchGen,
          seq: supplement.seq,
          status: supplement.status,
          attempts: supplement.attempts,
          failure_reason: supplement.failureReason,
        },
        createdAt: now,
      });

      return supplement;
    },
    { op: "supplements.receipt" },
  );
}
