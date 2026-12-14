/**
 * Pure domain rules for Run Steering mid-run supplements (BM-12 / ADR 0056).
 *
 * Mirrors the six SQLite triggers in `0019_run_supplements.sql` in pure JS:
 *   - No Node builtins (`test/core/domain/purity.test.mjs`).
 *   - Author authorization: only `human` or `system:Director`, and never the
 *     target session's owner (no self-steering).
 *   - Active-run eligibility: task in `in_progress`/`in_review` + live `running`
 *     session + matching `dispatch_gen` + `meta.can_supplement !== "false"`.
 *   - Per-run quota: effective cap `1..10` (counting `status !== "failed"`),
 *     total submission cap `max(6, cap * 2)`, hard ceiling `10`.
 *   - One-way receipt state machine (`pending|retryable -> delivered|retryable|failed`).
 *   - Receipt write authorization: strictly `system:Board`.
 */

import {
  SUPPLEMENT_AUTHOR_KIND,
  SUPPLEMENT_AUTHOR_KINDS,
  SUPPLEMENT_FAILURE_REASON,
  SUPPLEMENT_FAILURE_REASONS,
  SUPPLEMENT_STATUS,
  SUPPLEMENT_STATUSES,
} from "../../foundation/board-vocabulary.mjs";
import {
  BOARD_ACTOR_ID,
  DIRECTOR_ACTOR_ID,
  HUMAN_KIND,
  MAX_SUPPLEMENTS_PER_RUN_DEFAULT,
  MAX_SUPPLEMENTS_PER_RUN_MAX,
  MAX_SUPPLEMENTS_PER_RUN_MIN,
  SYSTEM_KIND,
} from "../../foundation/constants.mjs";
import { DomainError, ERROR_CODE } from "../../foundation/errors.mjs";
import { norm } from "../../foundation/norm.mjs";
import { STATUS } from "./enums.mjs";

export {
  SUPPLEMENT_AUTHOR_KIND,
  SUPPLEMENT_AUTHOR_KINDS,
  SUPPLEMENT_FAILURE_REASON,
  SUPPLEMENT_FAILURE_REASONS,
  SUPPLEMENT_STATUS,
  SUPPLEMENT_STATUSES,
};

/** Maximum characters allowed in a single supplement body (matches SQLite CHECK). */
export const SUPPLEMENT_BODY_MAX_CHARS = 4000;

/** Maximum characters allowed in an idempotency key. */
export const SUPPLEMENT_IDEM_MAX_CHARS = 128;

/** Maximum characters stored in `error_detail`. */
export const SUPPLEMENT_ERROR_DETAIL_MAX_CHARS = 1000;

/** Hard ceiling enforced by `tr_supplements_run_cap` in SQLite. */
export const SUPPLEMENT_DB_HARD_CAP = MAX_SUPPLEMENTS_PER_RUN_MAX;

/** Task statuses that may host a steerable in-flight run (Worker or Reviewer). */
export const STEERABLE_TASK_STATUSES = Object.freeze([
  STATUS.IN_PROGRESS,
  STATUS.IN_REVIEW,
]);

/** Terminal receipt statuses: once reached, no further update is permitted. */
export const TERMINAL_SUPPLEMENT_STATUSES = Object.freeze([
  SUPPLEMENT_STATUS.DELIVERED,
  SUPPLEMENT_STATUS.FAILED,
]);

/** Non-terminal receipt statuses awaiting or retrying delivery. */
export const OPEN_SUPPLEMENT_STATUSES = Object.freeze([
  SUPPLEMENT_STATUS.PENDING,
  SUPPLEMENT_STATUS.RETRYABLE,
]);

/** Valid receipt target statuses accepted by `POST /supplements/:id/receipt`. */
export const RECEIPT_TARGET_STATUSES = Object.freeze([
  SUPPLEMENT_STATUS.DELIVERED,
  SUPPLEMENT_STATUS.RETRYABLE,
  SUPPLEMENT_STATUS.FAILED,
]);

/** Columns of `run_supplements` in canonical SELECT/INSERT order. */
export const SUPPLEMENT_COLUMNS = Object.freeze([
  "id",
  "task_id",
  "session_id",
  "dispatch_gen",
  "seq",
  "idem",
  "body",
  "author_kind",
  "author_id",
  "status",
  "attempts",
  "failure_reason",
  "error_detail",
  "created_at",
  "updated_at",
  "delivered_at",
]);

const CAMEL = Object.freeze({
  id: "id",
  task_id: "taskId",
  session_id: "sessionId",
  dispatch_gen: "dispatchGen",
  seq: "seq",
  idem: "idem",
  body: "body",
  author_kind: "authorKind",
  author_id: "authorId",
  status: "status",
  attempts: "attempts",
  failure_reason: "failureReason",
  error_detail: "errorDetail",
  created_at: "createdAt",
  updated_at: "updatedAt",
  delivered_at: "deliveredAt",
});

/** @param {object|null|undefined} row */
export function supplementFromRow(row) {
  if (row === null || row === undefined) return null;
  const out = {};
  for (const [column, field] of Object.entries(CAMEL)) {
    out[field] = row[column] === undefined ? null : row[column];
  }
  return out;
}

/** @param {object} dto */
export function supplementToRow(dto) {
  const row = {};
  for (const [column, field] of Object.entries(CAMEL)) {
    row[column] = dto[field] === undefined ? null : dto[field];
  }
  return row;
}

/** Whether a status is terminal (`delivered` or `failed`). */
export function isTerminalSupplementStatus(status) {
  return TERMINAL_SUPPLEMENT_STATUSES.includes(/** @type {string} */ (status));
}

/**
 * Normalize the configured effective cap per run into `1..10`, falling back to
 * `MAX_SUPPLEMENTS_PER_RUN_DEFAULT` (3) when absent.
 *
 * @param {unknown} raw
 * @returns {number}
 */
export function normalizeMaxSupplementsPerRun(raw) {
  if (raw === undefined || raw === null || raw === "") return MAX_SUPPLEMENTS_PER_RUN_DEFAULT;
  const n = typeof raw === "number" ? raw : Number.parseInt(String(raw).trim(), 10);
  if (!Number.isInteger(n)) return MAX_SUPPLEMENTS_PER_RUN_DEFAULT;
  return Math.min(MAX_SUPPLEMENTS_PER_RUN_MAX, Math.max(MAX_SUPPLEMENTS_PER_RUN_MIN, n));
}

/**
 * Total row ceiling per `(session_id, dispatch_gen)` including failed rows:
 * `min(10, max(6, cap * 2))` so transient failures do not eat effective quota
 * while spam stays bounded below the DB trigger ceiling (`10`).
 *
 * @param {number} effectiveCap
 * @returns {number}
 */
export function totalSubmissionCapFor(effectiveCap) {
  const cap = normalizeMaxSupplementsPerRun(effectiveCap);
  return Math.min(SUPPLEMENT_DB_HARD_CAP, Math.max(6, cap * 2));
}

/**
 * Parse the session's flat `meta.can_supplement` capability snapshot.
 *
 * Returns `true` for `"true"`/`true`, `false` for `"false"`/`false`, and `null`
 * when the session did not report a capability snapshot (fail-open at preflight,
 * fail-closed at the Pool adapter boundary).
 *
 * @param {object|null|undefined} session
 * @returns {boolean|null}
 */
export function sessionCanSupplement(session) {
  const raw = session?.meta?.can_supplement;
  if (raw === true || raw === "true") return true;
  if (raw === false || raw === "false") return false;
  return null;
}

/**
 * Validate and normalize a supplement body.
 *
 * @param {unknown} raw
 * @returns {string}
 */
export function validateSupplementBody(raw) {
  if (typeof raw !== "string") {
    throw new DomainError(ERROR_CODE.VALIDATION_FAILED, {
      message: "supplement body must be a non-empty string",
      details: { field: "body" },
    });
  }
  if (raw.trim() === "") {
    throw new DomainError(ERROR_CODE.VALIDATION_FAILED, {
      message: "supplement body must not be blank",
      details: { field: "body" },
    });
  }
  if (raw.length > SUPPLEMENT_BODY_MAX_CHARS) {
    throw new DomainError(ERROR_CODE.VALIDATION_FAILED, {
      message: `supplement body exceeds ${SUPPLEMENT_BODY_MAX_CHARS} characters`,
      details: { field: "body", length: raw.length, max: SUPPLEMENT_BODY_MAX_CHARS },
    });
  }
  return raw;
}

/**
 * Validate an optional idempotency key.
 *
 * @param {unknown} raw
 * @returns {string|null}
 */
export function validateSupplementIdem(raw) {
  if (raw === undefined || raw === null) return null;
  if (typeof raw !== "string") {
    throw new DomainError(ERROR_CODE.VALIDATION_FAILED, {
      message: "idem must be a string",
      details: { field: "idem" },
    });
  }
  const trimmed = raw.trim();
  if (trimmed === "") return null;
  if (trimmed.length > SUPPLEMENT_IDEM_MAX_CHARS) {
    throw new DomainError(ERROR_CODE.VALIDATION_FAILED, {
      message: `idem exceeds ${SUPPLEMENT_IDEM_MAX_CHARS} characters`,
      details: { field: "idem", length: trimmed.length, max: SUPPLEMENT_IDEM_MAX_CHARS },
    });
  }
  return trimmed;
}

/**
 * Enforce R4 (agents never steer themselves; only `human` or `system:Director`
 * steering a session owned by someone else).
 *
 * @param {{kind: string, id: string}} actor
 * @param {{owner?: string|null, id?: string|null, sessionId?: string|null, meta?: object}|null} session
 * @param {{requestSessionId?: string|null}} [options]
 */
export function assertCanSteer(actor, session, options = {}) {
  const kind = String(actor?.kind ?? "");
  const id = String(actor?.id ?? "").trim();

  if (kind !== HUMAN_KIND && !(kind === SYSTEM_KIND && norm(id) === norm(DIRECTOR_ACTOR_ID))) {
    throw new DomainError(ERROR_CODE.SUPPLEMENT_SELF_STEER_FORBIDDEN, {
      message: `actor ${kind}:${id || "(unknown)"} is not permitted to steer an in-flight run`,
      details: { actorKind: kind, actorId: id },
      hint: { fix: "run `taskctl steer <ref> <message> --as-human` or `--as-director`" },
    });
  }

  const owner = typeof session?.owner === "string" ? session.owner.trim() : "";
  if (owner !== "" && id !== "" && norm(id) === norm(owner)) {
    throw new DomainError(ERROR_CODE.SUPPLEMENT_SELF_STEER_FORBIDDEN, {
      message: `actor ${id} may not steer its own running session (${owner})`,
      details: { actorKind: kind, actorId: id, sessionOwner: owner },
    });
  }

  const reqSession =
    typeof options.requestSessionId === "string" ? options.requestSessionId.trim() : "";
  if (reqSession !== "" && session !== null && session !== undefined) {
    const nativeId =
      typeof session.meta?.native_session_id === "string" ? session.meta.native_session_id.trim() : "";
    if (
      reqSession === String(session.id ?? "") ||
      reqSession === String(session.sessionId ?? "") ||
      (nativeId !== "" && reqSession === nativeId)
    ) {
      throw new DomainError(ERROR_CODE.SUPPLEMENT_SELF_STEER_FORBIDDEN, {
        message: "a running session may not steer itself",
        details: { requestSessionId: reqSession, sessionId: session.id ?? null },
      });
    }
  }
}

/**
 * Enforce that only the Board system identity (`system:Board`) may write
 * delivery receipts.
 *
 * @param {{kind: string, id: string}} actor
 */
export function assertCanRecordReceipt(actor) {
  const kind = String(actor?.kind ?? "");
  const id = String(actor?.id ?? "").trim();
  if (kind !== SYSTEM_KIND || id !== BOARD_ACTOR_ID) {
    throw new DomainError(ERROR_CODE.SUPPLEMENT_SELF_STEER_FORBIDDEN, {
      message: `only ${SYSTEM_KIND}:${BOARD_ACTOR_ID} may record supplement delivery receipts`,
      details: { actorKind: kind, actorId: id },
    });
  }
}

/**
 * Validate a receipt transition against the one-way CAS state machine.
 *
 * @param {string} fromStatus
 * @param {{status: unknown, reason?: unknown, error?: unknown, attempted?: unknown}} input
 * @returns {{status: string, failureReason: string|null, errorDetail: string|null, attempted: boolean}}
 */
export function validateReceiptTransition(fromStatus, input) {
  const status = input?.status;
  if (!RECEIPT_TARGET_STATUSES.includes(/** @type {string} */ (status))) {
    throw new DomainError(ERROR_CODE.VALIDATION_FAILED, {
      message: `invalid supplement receipt status ${JSON.stringify(status)}`,
      details: { field: "status", received: status, allowed: RECEIPT_TARGET_STATUSES },
    });
  }
  if (isTerminalSupplementStatus(fromStatus)) {
    throw new DomainError(ERROR_CODE.INVALID_TRANSITION, {
      message: `supplement receipt is already terminal (${fromStatus}) and cannot move to ${status}`,
      details: { from: fromStatus, to: status },
    });
  }

  let failureReason = null;
  if (status === SUPPLEMENT_STATUS.DELIVERED) {
    if (input?.reason !== undefined && input?.reason !== null && input?.reason !== "") {
      throw new DomainError(ERROR_CODE.VALIDATION_FAILED, {
        message: "delivered receipt must not carry failure_reason",
        details: { field: "reason", received: input.reason },
      });
    }
  } else {
    const reason = input?.reason;
    if (
      typeof reason !== "string" ||
      !SUPPLEMENT_FAILURE_REASONS.includes(reason)
    ) {
      throw new DomainError(ERROR_CODE.VALIDATION_FAILED, {
        message: `receipt status ${status} requires a valid failure reason`,
        details: { field: "reason", received: reason ?? null, allowed: SUPPLEMENT_FAILURE_REASONS },
      });
    }
    failureReason = reason;
  }

  let errorDetail = null;
  if (input?.error !== undefined && input?.error !== null && String(input.error).trim() !== "") {
    errorDetail = String(input.error).trim().slice(0, SUPPLEMENT_ERROR_DETAIL_MAX_CHARS);
  }

  const attempted = input?.attempted !== false;
  return { status, failureReason, errorDetail, attempted };
}
