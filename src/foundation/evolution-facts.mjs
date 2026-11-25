/**
 * The evolution card's observable facts (TP-0233, ADR 0027 §6.3, G8).
 *
 * `doctor`, `console` and the SLA patrol all have to answer the same four
 * questions about an evolution: **which round, which criteria are unmet, what
 * the last evaluation said, and why it stopped.** Each used to be a different
 * ad-hoc read of `meta`; this module is the one pure derivation, so a surface
 * cannot disagree with another about the round, the hold or the digest.
 *
 * It reads what the card already carries — `delivery_round`, `meta.checkpoint`,
 * `meta.checkpoint_round`, `meta.loop_hold_code` / `meta.loop_hold_at`,
 * `meta.round_digest`, `meta.round_plan`, the frozen `evolution` brief — plus
 * whatever the caller has already read (the attached increment, the archived
 * history, the latest review report). A hold code is a **current** hold only
 * while no later move released it: `status_changed_at > loop_hold_at` is the
 * person's new epoch, so the code is reported as audit (`released`) rather than
 * held, the same clock `assessClose` and the workflow phase read. It performs
 * no I/O and takes no clock of its own.
 *
 * Node builtins only; this file must not import from `src/orchestrator` or
 * `src/core`.
 */

import {
  EVOLUTION_HOLD_CODES,
  EVOLUTION_MAX_ROUNDS_DEFAULT,
  EVOLUTION_SLICE_ROUNDS_DEFAULT,
} from "./constants.mjs";

export { EVOLUTION_HOLD_CODES };

/**
 * The two terminal statuses, spelled here so this module does not import
 * `sla-patrol.mjs` — the patrol imports these facts for its evidence, and a
 * cycle between the two would make load order load-bearing.
 */
const TERMINAL_STATUSES = Object.freeze(["done", "canceled"]);

/** Historical children one `doctor` read asks for; a count, never a budget. */
export const EVOLUTION_HISTORY_LIMIT = 500;

function intOrNull(value) {
  const number = typeof value === "number" ? value : Number.parseInt(String(value ?? "").trim(), 10);
  return Number.isInteger(number) ? number : null;
}

function nonEmpty(value) {
  return typeof value === "string" && value.trim() !== "" ? value.trim() : null;
}

/** The JSON object a marker column carries, or `{}`. */
function objectOf(value) {
  if (value === null || value === undefined || value === "") return {};
  if (typeof value === "object" && !Array.isArray(value)) return value;
  if (typeof value !== "string") return {};
  try {
    const parsed = JSON.parse(value);
    return parsed !== null && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

function isTerminal(status) {
  return TERMINAL_STATUSES.includes(String(status ?? ""));
}

/**
 * One evolution's derived facts.
 *
 * @param {object} card a wire task
 * @param {{children?: object[], history?: object[]|null, reviewReport?: object|null}} [input]
 *   `children` are the current increment's attached children; `history` is the
 *   `meta.evolution_of=<ref>` list (archived included), or `null` when the caller
 *   could not read it; `reviewReport` is the evolution's newest review report.
 * @returns {object}
 */
export function evolutionFactsOf(card, input = {}) {
  const meta = card?.meta ?? {};
  const brief = card?.evolution ?? {};
  // TP-0475 — a list card carries the brief's cadence as `evolution_cadence`
  // (the item read still carries the whole brief). Read whichever the caller
  // was handed, so facts derived from a list read cannot silently fall back to
  // the domain defaults and disagree with the drawer.
  const cadence = card?.evolution_cadence ?? {};
  const round = intOrNull(card?.delivery_round) ?? 0;
  const sliceRounds =
    intOrNull(cadence.slice_rounds) ??
    intOrNull(brief.slice_rounds) ??
    EVOLUTION_SLICE_ROUNDS_DEFAULT;
  const maxRounds =
    intOrNull(cadence.max_rounds) ?? intOrNull(brief.max_rounds) ?? EVOLUTION_MAX_ROUNDS_DEFAULT;

  const checkpointRaw = objectOf(meta.checkpoint);
  const checkpoint =
    intOrNull(checkpointRaw.round) === null
      ? null
      : {
          round: intOrNull(checkpointRaw.round),
          decision: nonEmpty(checkpointRaw.decision),
          slice_rounds: intOrNull(checkpointRaw.slice_rounds),
          metric:
            typeof checkpointRaw.metric === "number" && Number.isFinite(checkpointRaw.metric)
              ? checkpointRaw.metric
              : null,
          rationale: nonEmpty(checkpointRaw.rationale),
        };

  const holdCode = nonEmpty(meta.loop_hold_code);
  const hold =
    holdCode === null
      ? null
      : {
          code: holdCode,
          round: intOrNull(meta.loop_hold_round),
          at: nonEmpty(meta.loop_hold_at),
          e_code: nonEmpty(meta.loop_hold_e_code),
        };

  const digestRaw = objectOf(meta.round_digest);
  const digest =
    intOrNull(digestRaw.round) === null
      ? null
      : {
          round: intOrNull(digestRaw.round),
          met: intOrNull(digestRaw.met) ?? 0,
          partial: intOrNull(digestRaw.partial) ?? 0,
          not_met: intOrNull(digestRaw.not_met) ?? 0,
          metric:
            typeof digestRaw.metric === "number" && Number.isFinite(digestRaw.metric)
              ? digestRaw.metric
              : null,
          // The plan the reviewed increment carried, so the no-progress guard
          // and the decision packet read the same hash.
          plan_hash: nonEmpty(digestRaw.plan_hash),
          must_fix: Array.isArray(digestRaw.must_fix)
            ? digestRaw.must_fix.filter((item) => nonEmpty(item) !== null)
            : [],
        };

  // `meta.round_plan` is the current round's plan record (`{round, refs}`);
  // `round_digest` is the evaluated round. A marker without a round describes
  // nothing, so it reads as absent rather than as an empty plan.
  const planRaw = objectOf(meta.round_plan);
  const planRound = intOrNull(planRaw.round);
  const lastPlan =
    planRound === null
      ? null
      : {
          round: planRound,
          refs: Array.isArray(planRaw.refs)
            ? planRaw.refs.map((ref) => nonEmpty(ref)).filter((ref) => ref !== null)
            : [],
        };

  const acceptance = Array.isArray(input.reviewReport?.acceptance)
    ? input.reviewReport.acceptance
    : [];
  const lastReview =
    acceptance.length === 0 && nonEmpty(input.reviewReport?.conclusion) === null
      ? null
      : {
          round: intOrNull(input.reviewReport?.round),
          conclusion: nonEmpty(input.reviewReport?.conclusion),
          met: acceptance.filter((item) => item?.status === "met").length,
          partial: acceptance.filter((item) => item?.status === "partial").length,
          not_met: acceptance.filter((item) => item?.status === "not_met").length,
        };
  // "Which criteria are unmet": every non-`met` line of the newest report. The
  // text is the frozen criterion's own wording, so a reader never has to open
  // the report.
  const unmet = [];
  for (const item of acceptance) {
    if (item?.status === "met") continue;
    const text = nonEmpty(item?.text);
    if (text !== null) unmet.push(text);
  }

  const children = Array.isArray(input.children) ? input.children : [];
  const attachedIds = new Set(children.map((child) => child?.id).filter((id) => id !== undefined));
  const increment = {
    attached: children.length,
    done: children.filter((child) => child?.status === "done").length,
    canceled: children.filter((child) => child?.status === "canceled").length,
    terminal: children.filter((child) => isTerminal(child?.status)).length,
    open: children.filter((child) => !isTerminal(child?.status)).length,
  };

  // `history` is null when the caller's read failed: an unknown count is said
  // as unknown, never papered over with the attached rows.
  let history = null;
  const orphans = [];
  if (Array.isArray(input.history)) {
    const rows = input.history.filter(
      (row) => row !== null && typeof row === "object" && !attachedIds.has(row.id),
    );
    history = {
      total: rows.length,
      done: rows.filter((row) => row?.status === "done").length,
      canceled: rows.filter((row) => row?.status === "canceled").length,
      open: rows.filter((row) => !isTerminal(row?.status)).length,
    };
    // A detached child that is still live has escaped the container's
    // lifecycle: nobody will roll it up and nobody owns its round. It is the
    // "orphaned child" the cancel guard's refusal points a person at.
    for (const row of rows) {
      if (isTerminal(row?.status)) continue;
      orphans.push({
        ref: nonEmpty(row.identifier),
        status: row.status ?? null,
        round: intOrNull(row?.meta?.plan_round),
      });
    }
  }

  const stopped =
    checkpoint !== null && checkpoint.round === round && checkpoint.decision === "stop";
  // The marker survives a release as audit, so a code alone is not "held". The
  // release clock is the one `assessClose` and `planEvolutionPhase` read: a
  // non-blocked card whose move is newer than `loop_hold_at` started a new
  // epoch. A `blocked` card is held whatever the clocks say (the loop never
  // releases one itself), and a marker without a readable stamp is the hold's
  // crash window, not a release.
  const evolutionHold = hold !== null && EVOLUTION_HOLD_CODES.includes(hold.code);
  const heldAt = Date.parse(String(meta.loop_hold_at ?? ""));
  const changedAt = Date.parse(String(card?.status_changed_at ?? ""));
  const released =
    evolutionHold &&
    card?.status !== "blocked" &&
    Number.isFinite(heldAt) &&
    Number.isFinite(changedAt) &&
    changedAt > heldAt;
  const held = evolutionHold && !released;

  return {
    ref: nonEmpty(card?.identifier),
    title: card?.title ?? null,
    status: card?.status ?? null,
    round,
    slice_rounds: sliceRounds,
    max_rounds: maxRounds,
    remaining: Math.max(0, maxRounds - round),
    checkpoint_round: intOrNull(meta.checkpoint_round),
    checkpoint,
    hold,
    digest,
    last_plan: lastPlan,
    last_review: lastReview,
    unmet,
    increment,
    history,
    orphans,
    draft: card?.status === "backlog",
    held,
    released,
    stopped,
    escalated: held && hold.code === "escalation",
    // Every attached child is finished but none achieved: the no-progress
    // signature the loop holds on, shown even if the move has not landed yet.
    no_done: increment.attached > 0 && increment.open === 0 && increment.done === 0,
  };
}
