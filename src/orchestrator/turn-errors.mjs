/**
 * Turn-failure classification (BM-03): one stable `failure_reason` per failure,
 * and the narrow auto-retry whitelist that reads it.
 *
 * A retry is re-spending money on an agent turn, so only infrastructure-class
 * failures auto-retry (timeout, offline, broken stream); an agent-class failure
 * — a turn that ran and produced a bad outcome (model error, no delivery) —
 * never does, and neither does a config failure (a missing binary) or an
 * unknown one. Denying the unknown by default is what keeps the whitelist
 * narrow.
 *
 * The classifier is deliberately one table in one file: the queue, the hold
 * path and the session pool must agree on what a failure means. For a settled
 * `TurnOutcome` from `kind-session.mjs`, the classifier prefers the structured
 * `cleanExit` boolean over prose regex matching, and otherwise classifies
 * `outcome.error` (or a raw string / `Error`, e.g. persisted queue text) using
 * the adapters' own emitted strings matched like the original clean-exit regex
 * (embedded, so a wrapped `… resume/replay failed: <inner>` classifies by the
 * inner phrase); arbitrary text is never reverse-parsed — it is `unknown`,
 * and `unknown` is not retried.
 *
 * Node builtins only; no I/O.
 */

import { BLOCKED_REASON } from "../foundation/board-vocabulary.mjs";
import { DISPATCH_REJECT_REASON } from "../foundation/loop-state.mjs";

/** The stable failure reasons a turn failure can carry. */
export const FAILURE_REASON = Object.freeze({
  /** The child exited cleanly (code 0, no signal) after an interrupt — a crash, not a delivery failure. */
  CLEAN_EXIT: "clean_exit",
  /** The turn hit its timeout. */
  TURN_TIMEOUT: "turn_timeout",
  /** The session's stdin pipe broke mid-turn. */
  STREAM_BROKEN: "stream_broken",
  /** The session or its app-server died: closed handle, non-zero exit, unopenable thread. */
  SESSION_DIED: "session_died",
  /** The pool refused a send because a turn is still in flight — no turn ran. */
  TURN_IN_FLIGHT: "turn_in_flight",
  /** The child could not be spawned at all — a config problem a retry cannot fix. */
  SPAWN_FAILED: "spawn_failed",
  /** The turn ran and the agent ended it in error (model error, max turns, refusal). */
  AGENT_TURN_ERROR: "agent_turn_error",
  /** The turn ran and ended without delivering its move. */
  AGENT_NO_DELIVERY: "agent_no_delivery",
  /** No enumerated phrase matched — denied by default. */
  UNKNOWN: "unknown",
});

/**
 * The reasons an automatic retry may spend a turn on. `clean_exit` rides the
 * crash-recovery lane (no attempt spent); the rest ride the attempt bound.
 * Agent, config and unknown reasons are absent on purpose.
 */
export const RETRYABLE_FAILURE_REASONS = Object.freeze(
  new Set([
    FAILURE_REASON.CLEAN_EXIT,
    FAILURE_REASON.TURN_TIMEOUT,
    FAILURE_REASON.STREAM_BROKEN,
    FAILURE_REASON.SESSION_DIED,
    FAILURE_REASON.TURN_IN_FLIGHT,
  ]),
);

/**
 * Map a turn `failure_reason` to the board hold classification (`blockedReason`
 * + `holdCode`) used when the loop parks a card (TP-0854).
 *
 * `agent_no_delivery` gets its own `worker_no_delivery` blocked reason and
 * `WORKER_NO_DELIVERY` hold code rather than mislabeling a non-delivering turn
 * as a `resource` / `HANDOFF_FAILED` infrastructure failure.
 *
 * @param {string} reason a `FAILURE_REASON` value
 * @returns {{blockedReason: string, holdCode: string}}
 */
export function holdPolicyForFailureReason(reason) {
  if (reason === FAILURE_REASON.AGENT_NO_DELIVERY) {
    return {
      blockedReason: BLOCKED_REASON.WORKER_NO_DELIVERY,
      holdCode: DISPATCH_REJECT_REASON.WORKER_NO_DELIVERY,
    };
  }
  return {
    blockedReason: BLOCKED_REASON.RESOURCE,
    holdCode: "HANDOFF_FAILED",
  };
}

/** @param {string} reason a `classifyTurnError` result @returns {boolean} */
export function isRetryableFailureReason(reason) {
  return RETRYABLE_FAILURE_REASONS.has(reason);
}

/**
 * The phrase table, most specific first. Every regex is one adapter-emitted
 * string; the adapters build these texts, so the match never infers meaning
 * from free prose. The clean exit is checked before the general exit phrase —
 * `exited (code=…)` with any code or signal is a dead session.
 */
const PHRASES = [
  // The clean exit an interrupted turn leaves behind (code 0, no signal).
  { reason: FAILURE_REASON.CLEAN_EXIT, re: /(?:^|\s)(?:claude|codex(?: app-server)?|pi|antigravity(?: acp)?) exited \(code=0, signal=null\)(?:$|\s)/ },
  { reason: FAILURE_REASON.TURN_TIMEOUT, re: /(?:^|\s)turn timed out after \d+ms(?:$|\s)/ },
  { reason: FAILURE_REASON.STREAM_BROKEN, re: /(?:^|\s)session stdin closed: / },
  { reason: FAILURE_REASON.SESSION_DIED, re: /(?:^|\s)session is closed(?:$|[:\s])/ },
  { reason: FAILURE_REASON.SESSION_DIED, re: /(?:^|\s)(?:claude|codex(?: app-server)?|pi|antigravity(?: acp)?) exited \(code=/ },
  { reason: FAILURE_REASON.SESSION_DIED, re: /(?:^|\s)thread could not be opened(?:$|\s)/ },
  { reason: FAILURE_REASON.SESSION_DIED, re: /(?:^|\s)initialize failed: / },
  { reason: FAILURE_REASON.TURN_IN_FLIGHT, re: /(?:^|\s)a turn is already in flight(?:$|\s)/ },
  { reason: FAILURE_REASON.SPAWN_FAILED, re: /(?:^|\s)spawn error: / },
  // The claude CLI's own error names for a `result` it marked `is_error`.
  { reason: FAILURE_REASON.AGENT_TURN_ERROR, re: /(?:^|\s)error_max_turns(?:$|\s)/ },
  { reason: FAILURE_REASON.AGENT_TURN_ERROR, re: /(?:^|\s)error_during_execution(?:$|\s)/ },
  { reason: FAILURE_REASON.AGENT_TURN_ERROR, re: /(?:^|\s)is_error with subtype success(?:$|\s)/ },
  { reason: FAILURE_REASON.AGENT_NO_DELIVERY, re: /(?:^|\s)worker turn ended without delivering or asking(?:$|\s)/ },
  { reason: FAILURE_REASON.AGENT_NO_DELIVERY, re: /(?:^|\s)review turn ended without delivering a verdict(?:$|\s)/ },
];

/**
 * @param {unknown} outcomeOrError a settled TurnOutcome, Error, or raw error text
 * @returns {string} one `FAILURE_REASON` value; `unknown` when nothing matches
 */
export function classifyTurnError(outcomeOrError) {
  if (outcomeOrError === null || outcomeOrError === undefined) return FAILURE_REASON.UNKNOWN;
  let cleanExitOverride = null;
  let source = outcomeOrError;
  if (typeof outcomeOrError === "object" && !(outcomeOrError instanceof Error)) {
    if (outcomeOrError.cleanExit === true) return FAILURE_REASON.CLEAN_EXIT;
    if (outcomeOrError.timedOut === true) return FAILURE_REASON.TURN_TIMEOUT;
    if (outcomeOrError.cleanExit === false) cleanExitOverride = false;
    source = outcomeOrError.error;
    if (source === null || source === undefined) return FAILURE_REASON.UNKNOWN;
  }
  const text = String(source).trim();
  if (text === "") return FAILURE_REASON.UNKNOWN;
  for (const phrase of PHRASES) {
    if (cleanExitOverride === false && phrase.reason === FAILURE_REASON.CLEAN_EXIT) continue;
    if (phrase.re.test(text)) return phrase.reason;
  }
  return FAILURE_REASON.UNKNOWN;
}

/**
 * A turn whose child exited cleanly (code 0, no signal) after an interrupt —
 * the same card can be retried without spending its delivery budget. Kept as
 * the boolean seam the crash-recovery lane reads; the classification is the
 * one table above.
 *
 * @param {unknown} outcomeOrError a settled TurnOutcome, Error, or raw error text
 * @returns {boolean} true when the failure can be retried without the attempt bound
 */
export function isTransientTurnError(outcomeOrError) {
  return classifyTurnError(outcomeOrError) === FAILURE_REASON.CLEAN_EXIT;
}
