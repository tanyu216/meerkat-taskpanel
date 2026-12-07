/**
 * Which failed turns are transient.
 *
 * A card turn has no wall-clock bound, so the only transient failure left is the
 * clean exit an interrupted turn leaves behind (code 0, no signal): the same
 * card can be retried without spending its delivery budget. Everything else
 * (`spawn error`, a non-zero exit, `boom`) stays a real failure, and the attempt
 * bound keeps its existing meaning.
 *
 * The classifier is deliberately one predicate in one file: the queue, the hold
 * path and the session pool must agree on what "transient" means, and the
 * adapters' error strings are the only input they share.
 *
 * Node builtins only; no I/O.
 */

/**
 * A turn whose child exited cleanly (code 0, no signal) after an interrupt.
 * The adapter names the kind in the phrase; the surrounding text is free.
 */
const CLEAN_EXIT = /(?:^|\s)(?:claude|codex(?: app-server)?|pi|antigravity(?: acp)?) exited \(code=0, signal=null\)(?:$|\s)/;

/**
 * @param {unknown} error the error text or Error a failed turn produced
 * @returns {boolean} true when the failure can be retried without the attempt bound
 */
export function isTransientTurnError(error) {
  if (error === null || error === undefined) return false;
  const text = String(error).trim();
  if (text === "") return false;
  return CLEAN_EXIT.test(text);
}
