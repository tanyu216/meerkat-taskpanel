/**
 * Agent-session state machine and dispatch generation rules (BM-08, migration 0015).
 *
 * Pure domain module — imports no Node builtins. Mirrors the two SQLite triggers
 * in `0015_session_cas_dispatch_gen.sql` (`tr_sessions_transition` and
 * `tr_sessions_dispatch_gen`):
 *
 *   * `running -> closed | failed` (same `dispatch_gen`)
 *   * `running -> running` (same-generation annotation / telemetry refresh)
 *   * `closed | failed -> running` (new dispatch: `dispatch_gen` strictly advances)
 *   * `closed -> failed` and `failed -> closed` are **forbidden** (`INVALID_TRANSITION`)
 *
 * Every repository write pairs this domain check with a single guarded CAS
 * `UPDATE ... WHERE id = ? AND status ... [AND dispatch_gen = ?] [AND dispatched_at = ?]`.
 */

import { SESSION_STATUS } from "../../foundation/board-vocabulary.mjs";
import { DomainError, ERROR_CODE } from "../../foundation/errors.mjs";

/** Terminal run statuses (`agent_sessions.status`). */
export const TERMINAL_SESSION_STATUSES = Object.freeze([
  SESSION_STATUS.CLOSED,
  SESSION_STATUS.FAILED,
]);

/** Allowed `from -> to` transitions on `agent_sessions.status` (excluding no-op `x -> x`). */
export const SESSION_ALLOWED_TRANSITIONS = Object.freeze({
  [SESSION_STATUS.RUNNING]: Object.freeze([SESSION_STATUS.CLOSED, SESSION_STATUS.FAILED]),
  [SESSION_STATUS.CLOSED]: Object.freeze([SESSION_STATUS.RUNNING]),
  [SESSION_STATUS.FAILED]: Object.freeze([SESSION_STATUS.RUNNING]),
});

/** @param {string} status */
export function isTerminalSessionStatus(status) {
  return TERMINAL_SESSION_STATUSES.includes(status);
}

/**
 * Whether changing `from -> to` is legal on `agent_sessions.status`.
 * Mirrors `tr_sessions_transition` (0015): `closed <-> failed` is forbidden.
 *
 * @param {string} from
 * @param {string} to
 * @returns {boolean}
 */
export function canTransitionSession(from, to) {
  if (from === to) return true;
  const targets = SESSION_ALLOWED_TRANSITIONS[from];
  return Array.isArray(targets) && targets.includes(to);
}

/**
 * Assert that a session state + generation move obeys both 0015 triggers.
 *
 * @param {{from: string, to: string, prevGen: number, nextGen: number}} move
 */
export function assertSessionTransition({ from, to, prevGen, nextGen }) {
  if (!canTransitionSession(from, to)) {
    throw new DomainError(ERROR_CODE.INVALID_TRANSITION, {
      message: `cannot transition agent session from ${from} to ${to}`,
      details: { from, to },
    });
  }
  const fromTerminal = isTerminalSessionStatus(from);
  const toTerminal = isTerminalSessionStatus(to);
  if (
    nextGen < prevGen ||
    (fromTerminal && to === SESSION_STATUS.RUNNING && nextGen <= prevGen) ||
    (from === SESSION_STATUS.RUNNING && toTerminal && nextGen !== prevGen) ||
    (fromTerminal && from === to && nextGen !== prevGen)
  ) {
    throw new DomainError(ERROR_CODE.SESSION_STALE_DISPATCH, {
      message: `invalid dispatch generation transition (${prevGen} -> ${nextGen}) for ${from} -> ${to}`,
      details: { from, to, prevGen, nextGen },
    });
  }
}
