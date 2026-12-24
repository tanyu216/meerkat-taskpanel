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
import { UNKNOWN_VALUE } from "../foundation/constants.mjs";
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
 * Structured sub-classifications for `agent_no_delivery` (TP-0862).
 *
 * Splits the previously opaque `agent_no_delivery` bucket so cards and logs
 * distinguish an agent stopping idle from a killed session or an upstream
 * provider error, while keeping `FAILURE_REASON.AGENT_NO_DELIVERY` as the
 * stable top-level failure reason (ADR 0050).
 */
export const NO_DELIVERY_SUBREASON = Object.freeze({
  /** The turn completed normally without delivering, asking, or hitting an error/kill. */
  TURN_ENDED_IDLE: "turn_ended_idle",
  /** The session process or its last tool was terminated (signal / non-zero exit / exited prematurely). */
  SESSION_KILLED: "session_killed",
  /** An upstream model/provider error (rate limit, 5xx/529, overload, auth/network failure) ended the turn. */
  PROVIDER_ERROR: "provider_error",
});

const PROVIDER_ERROR_RE =
  /(?:\b(?:rate[_ -]?limit(?:ed|s)?|overloaded(?:_error)?|api_error|provider_error|upstream[_ -]?error|authentication_error|billing_error|quota[_ -]?exceeded|service[_ -]?unavailable|internal[_ -]?server[_ -]?error|ECONNRESET|ETIMEDOUT|EAI_AGAIN|fetch failed|credit balance is too low)\b|\b(?:http|status|api\s+error:?)\s*(?:429|500|502|503|504|529)\b)/i;

const SESSION_KILLED_TEXT_RE =
  /(?:\b(?:SIGKILL|SIGTERM|SIGINT|SIGHUP|SIGABRT|killed|session_killed|exited_before_resume)\b|\bsignal=(?:SIG[A-Z0-9]+|[1-9]\d*)\b|\b(?:exit|exited)\s*\(\s*code=[1-9]\d*\b|\bcode=[1-9]\d*\b)/i;

const KILLED_TOOL_EXIT_CODES = new Set([130, 137, 143]);

/**
 * Classify an `agent_no_delivery` turn into one `NO_DELIVERY_SUBREASON`.
 *
 * Pure and deterministic: prefers explicit structured exit/signal/provider
 * facts over text patterns, and defaults to `turn_ended_idle`.
 *
 * @param {{
 *   outcome?: object|null,
 *   error?: string|null,
 *   sessionExit?: string|null,
 *   exitInfo?: {code?: number|null, signal?: string|null, cleanExit?: boolean}|null,
 *   lastTool?: {name?: string|null, command?: string|null, exitCode?: number|null, isError?: boolean}|null,
 *   lastAssistantText?: string|null,
 *   exited?: boolean,
 *   closed?: boolean,
 *   resumeRefusedClosed?: boolean,
 * }} [input]
 * @returns {"turn_ended_idle"|"session_killed"|"provider_error"}
 */
export function classifyNoDeliverySubreason(input = {}) {
  const outcome = input?.outcome && typeof input.outcome === "object" ? input.outcome : null;
  const exitInfo =
    input?.exitInfo && typeof input.exitInfo === "object"
      ? input.exitInfo
      : outcome?.exitInfo && typeof outcome.exitInfo === "object"
        ? outcome.exitInfo
        : null;
  const lastTool =
    input?.lastTool && typeof input.lastTool === "object"
      ? input.lastTool
      : outcome?.lastTool && typeof outcome.lastTool === "object"
        ? outcome.lastTool
        : null;
  const sessionExit =
    typeof input?.sessionExit === "string" && input.sessionExit.trim() !== ""
      ? input.sessionExit.trim()
      : typeof outcome?.sessionExit === "string" && outcome.sessionExit.trim() !== ""
        ? outcome.sessionExit.trim()
        : "";
  const errorText = [
    typeof input?.error === "string" ? input.error : "",
    typeof outcome?.error === "string" ? outcome.error : "",
  ]
    .filter(Boolean)
    .join(" ");
  const assistantText = [
    typeof input?.lastAssistantText === "string" ? input.lastAssistantText : "",
    typeof outcome?.lastAssistantText === "string" ? outcome.lastAssistantText : "",
    typeof outcome?.result === "string" ? outcome.result : "",
  ]
    .filter(Boolean)
    .join("\n");

  // 1. Explicit process/session termination takes priority when a signal or
  //    non-zero process exit killed the session (or the process exited before
  //    a same-session resume could even start).
  const hasSignal = typeof exitInfo?.signal === "string" && exitInfo.signal.trim() !== "";
  const hasNonZeroExit =
    typeof exitInfo?.code === "number" && Number.isFinite(exitInfo.code) && exitInfo.code !== 0;
  if (
    outcome?.killed === true ||
    hasSignal ||
    hasNonZeroExit ||
    input?.resumeRefusedClosed === true ||
    SESSION_KILLED_TEXT_RE.test(sessionExit) ||
    SESSION_KILLED_TEXT_RE.test(errorText) ||
    (input?.exited === true && exitInfo?.cleanExit === false)
  ) {
    return NO_DELIVERY_SUBREASON.SESSION_KILLED;
  }

  // 2. Upstream provider / model API errors surfaced in outcome or final text.
  if (
    outcome?.providerError === true ||
    PROVIDER_ERROR_RE.test(errorText) ||
    PROVIDER_ERROR_RE.test(sessionExit) ||
    PROVIDER_ERROR_RE.test(assistantText)
  ) {
    return NO_DELIVERY_SUBREASON.PROVIDER_ERROR;
  }

  // 3. A last tool killed by SIGTERM (143) / SIGKILL (137) / SIGINT (130)
  //    indicates resource-pressure / external termination rather than normal idle.
  const toolExit = Number(lastTool?.exitCode);
  if (Number.isInteger(toolExit) && KILLED_TOOL_EXIT_CODES.has(toolExit)) {
    return NO_DELIVERY_SUBREASON.SESSION_KILLED;
  }

  return NO_DELIVERY_SUBREASON.TURN_ENDED_IDLE;
}

/**
 * Format the last observed tool call as a compact single-line token, e.g.
 * `Bash(cmd=npm test, exit=143)` or `none`.
 *
 * @param {{name?: string|null, command?: string|null, exitCode?: number|null, isError?: boolean, completed?: boolean}|null|undefined} lastTool
 * @returns {string}
 */
export function formatLastToolSummary(lastTool) {
  if (!lastTool || typeof lastTool !== "object") return "none";
  const name = typeof lastTool.name === "string" ? lastTool.name.trim() : "";
  if (name === "") return "none";
  const parts = [];
  if (typeof lastTool.command === "string" && lastTool.command.trim() !== "") {
    const compactCmd = lastTool.command.replace(/\s+/g, " ").trim().slice(0, 120);
    parts.push(`cmd=${compactCmd}`);
  }
  const exitCode = lastTool.exitCode;
  if (typeof exitCode === "number" && Number.isFinite(exitCode)) {
    parts.push(`exit=${exitCode}`);
  } else if (lastTool.completed === false) {
    parts.push("exit=in_flight");
  } else if (lastTool.isError === true) {
    parts.push("exit=error");
  }
  return parts.length > 0 ? `${name}(${parts.join(", ")})` : name;
}

/**
 * Build a structured `turn_end` diagnostic line for card hold comments and logs
 * (TP-0862).
 *
 * @param {{
 *   reason?: string|null,
 *   subreason?: string|null,
 *   lastTool?: object|null,
 *   sessionExit?: string|null,
 *   durationMs?: number|null,
 *   delivered?: boolean,
 * }} [input]
 * @returns {string}
 */
export function formatTurnEndDiagnostic(input = {}) {
  const reason =
    typeof input.reason === "string" && input.reason.trim() !== ""
      ? input.reason.trim()
      : FAILURE_REASON.UNKNOWN;
  const subreason =
    typeof input.subreason === "string" && input.subreason.trim() !== ""
      ? input.subreason.trim()
      : null;
  const delivered = input.delivered === true ? "true" : "false";
  const durationNum = Number(input.durationMs);
  const duration = Number.isFinite(durationNum) && durationNum >= 0 ? `${Math.round(durationNum)}ms` : UNKNOWN_VALUE;
  const sessionExit =
    typeof input.sessionExit === "string" && input.sessionExit.trim() !== ""
      ? input.sessionExit.replace(/\s+/g, " ").trim().slice(0, 120)
      : UNKNOWN_VALUE;
  const lastTool = formatLastToolSummary(input.lastTool);
  const head = subreason !== null ? `reason=${reason} subreason=${subreason}` : `reason=${reason}`;
  return `turn_end: ${head} | delivered=${delivered} | duration=${duration} | session_exit=${sessionExit} | last_tool=${lastTool}`;
}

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
