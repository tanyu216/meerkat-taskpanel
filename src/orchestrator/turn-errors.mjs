/**
 * Which failed turns are transient.
 *
 * A card turn has no wall-clock bound, so the only transient failure left is the
 * clean exit an interrupted turn leaves behind (code 0, no signal): the same
 * card can be retried without spending its delivery budget. Everything else
 * (`spawn error`, a non-zero exit, `boom`) stays a real failure, and the attempt
 * bound keeps its existing meaning.
 *
 * The classifier prefers the structured `cleanExit` boolean carried on a settled
 * `TurnOutcome` from `kind-session.mjs`, and falls back to the legacy clean-exit
 * regex only when given a raw string or `Error` (e.g., persisted queue text).
 *
 * Node builtins only; no I/O.
 */

/**
 * Legacy fallback for raw error text produced by a clean exit (code 0, no signal).
 */
const CLEAN_EXIT = /(?:^|\s)(?:claude|codex(?: app-server)?|pi|antigravity(?: acp)?) exited \(code=0, signal=null\)(?:$|\s)/;

/**
 * @param {unknown} outcomeOrError a settled TurnOutcome, Error, or raw error text
 * @returns {boolean} true when the failure can be retried without the attempt bound
 */
export function isTransientTurnError(outcomeOrError) {
  if (outcomeOrError === null || outcomeOrError === undefined) return false;
  if (typeof outcomeOrError === "object") {
    if (typeof outcomeOrError.cleanExit === "boolean") return outcomeOrError.cleanExit;
    if (!(outcomeOrError instanceof Error)) return isTransientTurnError(outcomeOrError.error);
  }
  const text = String(outcomeOrError).trim();
  if (text === "") return false;
  return CLEAN_EXIT.test(text);
}
