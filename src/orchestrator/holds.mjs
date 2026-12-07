/**
 * The execution hold: the one board write that stops a card the loop cannot
 * advance. A card that reaches a retry bound is parked for a human, never
 * cancelled and never silently dropped (ADR 0009). The card's holder is not
 * asked to move it again: the bound is the loop's own decision.
 *
 * Two lanes park cards (a worker session that cannot be restored, a handoff
 * turn whose attempt budget is exhausted), so the write lives here once.
 */

import { BOARD_ACTOR_ID, SYSTEM_KIND } from "../foundation/constants.mjs";

import { DISPATCH_REJECT_REASON } from "../foundation/loop-state.mjs";
import { BLOCKED_REASON } from "../foundation/board-vocabulary.mjs";
import { runCli } from "./runtime.mjs";

/**
 * @param {object} opts
 * @param {(line: string, meta?: object) => void} log
 * @param {string} ref card identifier
 * @param {{code?: string, reason?: string, blockedReason?: string, body?: string|null,
 *   now?: () => string}} [options]
 * @returns {{ok: boolean, dryRun?: boolean, error?: string|null}}
 */
export function holdCard(opts, log, ref, options = {}) {
  const card = String(ref ?? "");
  if (card === "") return { ok: false, error: "no card to hold" };
  if (opts?.dryRun) return { ok: true, dryRun: true };
  const code =
    typeof options.code === "string" && options.code !== ""
      ? options.code
      : DISPATCH_REJECT_REASON.DISPATCH_FAILED;
  const blockedReason =
    typeof options.blockedReason === "string" && options.blockedReason !== ""
      ? options.blockedReason
      : BLOCKED_REASON.RESOURCE;
  const now = typeof options.now === "function" ? options.now : () => new Date().toISOString();
  const body =
    typeof options.body === "string" && options.body !== ""
      ? options.body
      : [
          `The loop stopped dispatching this card after repeated \`${code}\` failures.`,
          "",
          String(options.reason ?? "").slice(0, 500),
          "",
          "It will not be retried automatically. Fix the cause, then move this card back to `todo` (or `in_progress`).",
        ].join("\n");
  const held = runCli(
    opts,
    BOARD_ACTOR_ID,
    [
      "issue",
      "hold",
      card,
      "--code",
      code,
      "--blocked-reason",
      blockedReason,
      "--reason",
      "the loop stopped dispatching after repeated failures",
      "--hold-at",
      now(),
      "--file",
      "-",
    ],
    { actorKind: SYSTEM_KIND, input: body },
  );
  if (held.ok !== true) {
    log(`hold ${card}: failed: ${held.error ?? "unknown error"}`, { level: "warn" });
    return { ok: false, error: held.error ?? "unknown error" };
  }
  return { ok: true };
}

/**
 * Release a card the loop gave up on a **transient** failure.
 *
 * Atomically returns the card to `todo` and appends a `note` comment in one
 * Board transaction.
 *
 * @param {object} opts
 * @param {(line: string, meta?: object) => void} log
 * @param {string} ref card identifier
 * @param {{reason?: string, body?: string|null}} [options]
 * @returns {{ok: boolean, dryRun?: boolean, error?: string|null}}
 */
export function releaseCard(opts, log, ref, options = {}) {
  const card = String(ref ?? "");
  if (card === "") return { ok: false, error: "no card to release" };
  if (opts?.dryRun) return { ok: true, dryRun: true };
  const reason =
    typeof options.reason === "string" && options.reason !== ""
      ? options.reason
      : "transient failure; returned to the queue";
  const body =
    typeof options.body === "string" && options.body !== ""
      ? options.body
      : [
          reason,
          "",
          "The loop stopped this turn on a transient failure. The card will be dispatched again on a later poll.",
        ].join("\n");
  const released = runCli(
    opts,
    BOARD_ACTOR_ID,
    ["issue", "release", card, "--reason", reason, "--file", "-"],
    { actorKind: SYSTEM_KIND, input: body },
  );
  if (released.ok !== true) {
    log(`release ${card}: failed: ${released.error ?? "unknown error"}`, { level: "warn" });
    return { ok: false, error: released.error ?? "unknown error" };
  }
  return { ok: true };
}
