/**
 * Resume and session pointer lifecycle policy (BM-09).
 *
 * Pure decision module (zero I/O) owning the four invariants of session
 * lifecycle management:
 *   1. `RESUME_REJECTED` tri-state (`rejected` | `not_rejected` | `unknown`):
 *      distinguishes positive rejection evidence from checked non-rejection
 *      and fail-closed indeterminate failures. Adapter-specific probing is an
 *      optional injected hook (BM-11's contract surface), not implemented here.
 *   2. Positive-evidence poison classification (`evaluateSessionPoison`):
 *      a session is retired only on positive evidence — `RESUME_REJECTED.REJECTED`
 *      or a poisonous BM-03 `FAILURE_REASON` (`turn_timeout`, `stream_broken`,
 *      `session_died`, `agent_turn_error`). Unknown/non-rejection failures
 *      never poison a session.
 *   3. In-place fresh rerun gate (`canInPlaceFreshRerun`):
 *      permits at most ONE in-place fresh session rerun, and ONLY when
 *      `wasResume && resumeRejected === "rejected" && toolsObserved === 0`.
 *   4. Retry session inheritance (`decideRetrySessionInheritance`):
 *      retry rows inherit `session_id` only when the session is clean and not
 *      already retired; toxic failures drop `session_id` and retire it.
 *
 * Node builtins only; no I/O.
 */

import { UNKNOWN_VALUE } from "../foundation/constants.mjs";
import { FAILURE_REASON, classifyTurnError } from "./turn-errors.mjs";

/**
 * Tri-state classification of whether a failed resumed turn was rejected by the
 * runtime's session/resume mechanism.
 */
export const RESUME_REJECTED = Object.freeze({
  /** Positive evidence that the runtime rejected the stored session id. */
  REJECTED: "rejected",
  /** Checked and confirmed that the failure was NOT a resume rejection. */
  NOT_REJECTED: "not_rejected",
  /** Indeterminate (no positive evidence either way) — fail-closed. */
  UNKNOWN: UNKNOWN_VALUE,
});

export const RESUME_REJECTED_STATES = Object.freeze(Object.values(RESUME_REJECTED));
const RESUME_REJECTED_SET = new Set(RESUME_REJECTED_STATES);

/** @param {unknown} value @returns {boolean} */
export function isResumeRejectedState(value) {
  return typeof value === "string" && RESUME_REJECTED_SET.has(value);
}

/**
 * BM-03 failure reasons that are positively NOT a resume rejection: the turn
 * failed due to a known infrastructure/config/agent cause rather than a
 * rejected session pointer.
 */
const NON_REJECTION_FAILURE_REASONS = Object.freeze(
  new Set([
    FAILURE_REASON.CLEAN_EXIT,
    FAILURE_REASON.TURN_TIMEOUT,
    FAILURE_REASON.STREAM_BROKEN,
    FAILURE_REASON.TURN_IN_FLIGHT,
    FAILURE_REASON.SPAWN_FAILED,
    FAILURE_REASON.AGENT_TURN_ERROR,
    FAILURE_REASON.AGENT_NO_DELIVERY,
  ]),
);

/**
 * BM-03 failure reasons that constitute positive evidence that the native
 * conversation state is poisoned and must be retired rather than inherited on
 * retry. `clean_exit`, `turn_in_flight`, `spawn_failed`, `agent_no_delivery`,
 * and `unknown` are deliberately excluded.
 */
export const POISONOUS_FAILURE_REASONS = Object.freeze(
  new Set([
    FAILURE_REASON.TURN_TIMEOUT,
    FAILURE_REASON.STREAM_BROKEN,
    FAILURE_REASON.SESSION_DIED,
    FAILURE_REASON.AGENT_TURN_ERROR,
  ]),
);

/** Bounded per-card history of retired poisoned native session ids. */
export const POISONED_SESSION_HISTORY_LIMIT = 20;

/** @param {unknown} value @returns {string|null} */
function nonEmptyString(value) {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return trimmed === "" ? null : trimmed;
}

/**
 * Resolve the tri-state `RESUME_REJECTED` verdict for a settled turn.
 *
 * Resolution order:
 *   1. Non-resume turns -> `not_rejected`.
 *   2. Successful turns (without mismatch/explicit rejection) -> `not_rejected`.
 *   3. Optional adapter `probe(outcome)` callback (BM-11 hook) — throws or
 *      invalid values fail closed to `unknown`.
 *   4. Explicit `outcome.resumeRejected` tri-state value.
 *   5. Harness-observed `outcome.resumeMismatch === true` -> `rejected`.
 *   6. Known non-rejection BM-03 `FAILURE_REASON` -> `not_rejected`.
 *   7. Legacy explicit boolean `outcome.resumeFailed === true` (only when
 *      `outcome.resumeRejected` is absent) -> `rejected`; `false` -> `not_rejected`.
 *   8. Otherwise -> `unknown` (fail-closed).
 *
 * @param {object|null|undefined} outcome
 * @param {{wasResume?: boolean, probe?: ((outcome: unknown) => unknown)|null}} [options]
 * @returns {"rejected"|"not_rejected"|"unknown"}
 */
export function resolveResumeRejected(outcome, options = {}) {
  if (options.wasResume !== true) return RESUME_REJECTED.NOT_REJECTED;
  if (
    outcome?.ok === true &&
    outcome?.resumeMismatch !== true &&
    outcome?.resumeRejected !== RESUME_REJECTED.REJECTED &&
    outcome?.resumeVerdict !== RESUME_REJECTED.REJECTED
  ) {
    return RESUME_REJECTED.NOT_REJECTED;
  }
  if (typeof options.probe === "function") {
    try {
      const probed = options.probe(outcome);
      return isResumeRejectedState(probed) ? probed : RESUME_REJECTED.UNKNOWN;
    } catch {
      return RESUME_REJECTED.UNKNOWN;
    }
  }
  if (
    outcome?.resumeRejected === RESUME_REJECTED.REJECTED ||
    outcome?.resumeVerdict === RESUME_REJECTED.REJECTED ||
    outcome?.resumeMismatch === true
  ) {
    return RESUME_REJECTED.REJECTED;
  }
  if (
    outcome?.resumeRejected === RESUME_REJECTED.NOT_REJECTED ||
    outcome?.resumeVerdict === RESUME_REJECTED.NOT_REJECTED
  ) {
    return RESUME_REJECTED.NOT_REJECTED;
  }
  if (outcome?.resumeRejected === RESUME_REJECTED.UNKNOWN) {
    return RESUME_REJECTED.UNKNOWN;
  }
  const failureReason = classifyTurnError(outcome);
  if (NON_REJECTION_FAILURE_REASONS.has(failureReason)) {
    return RESUME_REJECTED.NOT_REJECTED;
  }
  if (outcome?.resumeFailed === true) {
    return RESUME_REJECTED.REJECTED;
  }
  if (outcome?.resumeFailed === false) {
    return RESUME_REJECTED.NOT_REJECTED;
  }
  return RESUME_REJECTED.UNKNOWN;
}

/**
 * Positive-evidence poison verdict for a session.
 *
 * Only `RESUME_REJECTED.REJECTED` or a poisonous BM-03 `FAILURE_REASON` marks a
 * session as poisoned. `unknown` and non-rejection states never poison on their
 * own.
 *
 * @param {{failureReason?: string|null, resumeRejected?: string|null}} [input]
 * @returns {{poisoned: boolean, reason: string|null}}
 */
export function evaluateSessionPoison(input = {}) {
  if (input.resumeRejected === RESUME_REJECTED.REJECTED) {
    return { poisoned: true, reason: "resume_rejected" };
  }
  const failureReason = nonEmptyString(input.failureReason);
  if (failureReason !== null && POISONOUS_FAILURE_REASONS.has(failureReason)) {
    return { poisoned: true, reason: failureReason };
  }
  return { poisoned: false, reason: null };
}

/**
 * Normalize a persisted poisoned-session list into deduplicated bounded records.
 *
 * @param {unknown} list
 * @returns {Array<{sessionId: string, reason: string, retiredAt: string|null}>}
 */
export function normalizePoisonedSessions(list) {
  if (!Array.isArray(list)) return [];
  const seen = new Set();
  const normalized = [];
  for (const item of list) {
    const sid =
      typeof item === "string"
        ? nonEmptyString(item)
        : nonEmptyString(item?.sessionId ?? item?.session_id);
    if (sid === null || seen.has(sid)) continue;
    seen.add(sid);
    normalized.push({
      sessionId: sid,
      reason: nonEmptyString(item?.reason) ?? "poisoned",
      retiredAt: nonEmptyString(item?.retiredAt ?? item?.retired_at),
    });
  }
  return normalized.length > POISONED_SESSION_HISTORY_LIMIT
    ? normalized.slice(-POISONED_SESSION_HISTORY_LIMIT)
    : normalized;
}

/**
 * Whether `sessionId` has already been retired as poisoned in `list`.
 *
 * @param {unknown} list
 * @param {unknown} sessionId
 * @returns {boolean}
 */
export function isPoisonedSession(list, sessionId) {
  const sid = nonEmptyString(sessionId);
  if (sid === null || !Array.isArray(list) || list.length === 0) return false;
  return list.some((item) => {
    const candidate =
      typeof item === "string"
        ? nonEmptyString(item)
        : nonEmptyString(item?.sessionId ?? item?.session_id);
    return candidate === sid;
  });
}

/**
 * Record one poisoned `sessionId` into a bounded, deduplicated retirement list.
 *
 * @param {unknown} list
 * @param {unknown} sessionId
 * @param {{reason?: string|null, at?: string|null}} [options]
 * @returns {{list: Array<{sessionId: string, reason: string, retiredAt: string|null}>, added: boolean, entry: object|null}}
 */
export function retirePoisonedSession(list, sessionId, options = {}) {
  const current = normalizePoisonedSessions(list);
  const sid = nonEmptyString(sessionId);
  if (sid === null) return { list: current, added: false, entry: null };
  const existing = current.find((item) => item.sessionId === sid);
  if (existing !== undefined) {
    return { list: current, added: false, entry: existing };
  }
  const entry = {
    sessionId: sid,
    reason: nonEmptyString(options.reason) ?? "poisoned",
    retiredAt: nonEmptyString(options.at) ?? new Date().toISOString(),
  };
  const next = [...current, entry];
  if (next.length > POISONED_SESSION_HISTORY_LIMIT) {
    next.splice(0, next.length - POISONED_SESSION_HISTORY_LIMIT);
  }
  return { list: next, added: true, entry };
}

/**
 * Merge multiple poisoned-session lists preserving first-seen retirement facts.
 *
 * @param {...unknown} lists
 * @returns {Array<{sessionId: string, reason: string, retiredAt: string|null}>}
 */
export function mergePoisonedSessions(...lists) {
  const combined = [];
  for (const list of lists) {
    if (Array.isArray(list)) combined.push(...list);
  }
  return normalizePoisonedSessions(combined);
}

/**
 * In-place fresh-session rerun gate.
 *
 * Permitted ONLY when:
 *   - this turn was a `resume` attempt,
 *   - no in-place rerun has occurred yet in this dispatch,
 *   - `resumeRejected === RESUME_REJECTED.REJECTED` (positive evidence), and
 *   - `toolsObserved === 0` (no tool side effects observed; unknown/non-integer fails closed).
 *
 * @param {{wasResume?: boolean, resumeRejected?: string|null, toolsObserved?: unknown, alreadyReran?: boolean}} [input]
 * @returns {{allowed: boolean, reason: string}}
 */
export function canInPlaceFreshRerun(input = {}) {
  if (input.wasResume !== true) {
    return { allowed: false, reason: "not_a_resume_turn" };
  }
  if (input.alreadyReran === true) {
    return { allowed: false, reason: "already_reran_once" };
  }
  if (input.resumeRejected !== RESUME_REJECTED.REJECTED) {
    return {
      allowed: false,
      reason:
        input.resumeRejected === RESUME_REJECTED.NOT_REJECTED
          ? "resume_not_rejected"
          : "resume_rejection_unknown",
    };
  }
  if (typeof input.toolsObserved !== "number" || !Number.isInteger(input.toolsObserved) || input.toolsObserved < 0) {
    return { allowed: false, reason: "tools_count_unknown" };
  }
  if (input.toolsObserved > 0) {
    return { allowed: false, reason: "tools_observed" };
  }
  return { allowed: true, reason: "resume_rejected_no_side_effects" };
}

/**
 * Decide whether a retry row inherits the failed attempt's pinned `session_id`.
 *
 * Toxic failures (or an already-retired id) drop `session_id` so the retry
 * opens a fresh conversation; clean failures inherit `session_id`.
 *
 * @param {{sessionId?: string|null, failureReason?: string|null, resumeRejected?: string|null, poisonedSessions?: unknown}} [input]
 * @returns {{inherit: boolean, sessionId: string|null, poisoned: boolean, reason: string}}
 */
export function decideRetrySessionInheritance(input = {}) {
  const sid = nonEmptyString(input.sessionId);
  if (sid === null) {
    return { inherit: false, sessionId: null, poisoned: false, reason: "no_session_id" };
  }
  if (isPoisonedSession(input.poisonedSessions, sid)) {
    return { inherit: false, sessionId: null, poisoned: true, reason: "already_poisoned" };
  }
  const poison = evaluateSessionPoison({
    failureReason: input.failureReason,
    resumeRejected: input.resumeRejected,
  });
  if (poison.poisoned) {
    return { inherit: false, sessionId: null, poisoned: true, reason: poison.reason };
  }
  return { inherit: true, sessionId: sid, poisoned: false, reason: "session_clean" };
}
