/**
 * The evolution kind's Web projection (ADR 0027, TP-0235).
 *
 * An evolution card is a container: it is not claimable and not hand-moved, and
 * its scalars live partly on the card (`delivery_round`, `kind`) and partly in
 * the frozen `evolution` object the wire carries (`goal`, `criteria`,
 * `evaluation`, `slice_rounds`, `max_rounds`, `frozen_by`, `frozen_at`).
 *
 * This module is the one place those facts are turned into the numbers and rows
 * the board card and the drawer render. It is pure — no `node:` specifiers, no
 * DOM, no clock — so the projections can be asserted without a browser.
 *
 * **Progress is read, never invented.** `delivery_round` is the evolution round,
 * `slice_rounds` / `max_rounds` are the frozen budget, the increment is the
 * current round's children, and the criteria ledger is the card's frozen
 * acceptance joined to the latest report's verdicts by the core's own matching
 * rule (`lib/acceptance.js`). No epoch counter is derived here.
 *
 * **What the board list cannot prove.** The task list carries no report
 * verdicts, so a board card cannot count `met` criteria without one report read
 * per evolution card — an unbounded N+1 on the board's hot path. The card
 * therefore states the round (and carries the total/increment as data hooks);
 * the drawer, which already reads reports, states `met / total`.
 */

import { acceptanceKey, acceptanceRowsFor, PENDING_STATUS } from "./acceptance.js";
import { ACCEPTANCE_STATUS, EVOLUTION_EVALUATION_REVIEW, TASK_KIND } from "./board-enums.js";

/** The frozen brief's bounds and defaults, mirrored from `src/core/domain/evolution.mjs`. */
export const EVOLUTION_SLICE_ROUNDS_DEFAULT = 12;
export const EVOLUTION_SLICE_ROUNDS_MAX = 12;
export const EVOLUTION_MAX_ROUNDS_DEFAULT = 12;
export const EVOLUTION_MAX_ROUNDS_CAP = 64;
/** The most criteria one evolution may freeze. */
export const EVOLUTION_CRITERIA_MAX = 128;

/** The ledger's closed status vocabulary (`data-evo-status`, BLOCKS.md §B09). */
export const EVOLUTION_LEDGER_STATUSES = Object.freeze([
  ACCEPTANCE_STATUS.MET,
  ACCEPTANCE_STATUS.PARTIAL,
  ACCEPTANCE_STATUS.NOT_MET,
  PENDING_STATUS,
]);

/**
 * The card's kind as every web surface reads it.
 *
 * `task` is the default word: an absent or unknown kind reads as `task`, so a
 * card written before `data-kind` existed is never made to vanish by a filter.
 * `review` is a stored kind and keeps its own word; it is deliberately not a
 * Kind filter row (ADR 0014's switch governs reviews), so it matches only `all`.
 *
 * @param {{kind?: string}|null|undefined} task
 * @returns {"task"|"epic"|"review"|"evolution"}
 */
export function cardKind(task) {
  const kind = task?.kind;
  return kind === TASK_KIND.EPIC || kind === TASK_KIND.REVIEW || kind === TASK_KIND.EVOLUTION ? kind : TASK_KIND.TASK;
}

/** Is this card the evolution container? @param {{kind?: string}|null|undefined} task */
export function isEvolution(task) {
  return cardKind(task) === TASK_KIND.EVOLUTION;
}

/**
 * The frozen brief, or `{}` for a card without one.
 *
 * `evolutionFromJson` on the server already decodes a malformed value to `{}`;
 * this guard only protects the browser from a legacy/partial row.
 *
 * @param {{evolution?: unknown}|null|undefined} task
 * @returns {object}
 */
export function evolutionOf(task) {
  const value = task?.evolution;
  return value !== null && typeof value === "object" && !Array.isArray(value) ? value : {};
}

/** A positive integer, else the fallback. */
function positiveInt(value, fallback) {
  const parsed = typeof value === "number" ? value : Number(value);
  return Number.isInteger(parsed) && parsed > 0 ? parsed : fallback;
}

/**
 * The criteria the ledger renders: the brief's frozen `criteria` (the key list
 * its `evaluation` map is keyed by, and the list the core's verdict gate answers
 * — `src/core/domain/evolution.mjs`). The service writes the same strings into
 * `acceptance` at creation, but the baseline is the **coverage authority and may
 * be appended to** afterwards; an appended entry is not a criterion, so it never
 * joins the ledger or its count. A legacy/partial row with no brief list falls
 * back to its baseline (TP-0368).
 *
 * @param {object} task
 * @returns {string[]}
 */
export function evolutionCriteriaOf(task) {
  const criteria = evolutionOf(task).criteria;
  if (Array.isArray(criteria)) {
    const frozen = criteria.filter((text) => typeof text === "string");
    if (frozen.length > 0) return frozen;
  }
  return Array.isArray(task?.acceptance) ? task.acceptance : [];
}

/**
 * The evaluation form of one criterion. P1 stores `review` only (P3 adds
 * `command`); a missing or unknown value reads as `review`, which is the P1
 * normal form. The Web must not *display* a frozen `command` ledger before P3,
 * so callers render the word only when the value is literally `review`.
 *
 * @param {object} task
 * @param {string} text
 * @returns {string}
 */
export function evolutionEvaluationOf(task, text) {
  const evaluation = evolutionOf(task).evaluation;
  const value = evaluation !== null && typeof evaluation === "object" ? evaluation[text] : undefined;
  return typeof value === "string" && value !== "" ? value : EVOLUTION_EVALUATION_REVIEW;
}

/**
 * Map a report verdict to the ledger's closed vocabulary.
 *
 * `not_applicable` is a legal report answer for an ordinary card, but an
 * evolution criterion may not be answered that way (P3's gate). Until then a
 * stored N/A is conservatively "not met": the criterion has no evidence, and
 * calling it `pending` would claim it was never evaluated.
 *
 * @param {string} status
 * @returns {"met"|"partial"|"not_met"|"pending"}
 */
function ledgerStatus(status) {
  return EVOLUTION_LEDGER_STATUSES.includes(status) ? status : ACCEPTANCE_STATUS.NOT_MET;
}

/**
 * The criteria ledger: one row per frozen criterion, in the card's order,
 * carrying the latest report's verdict (or `pending`), the evaluation word and
 * the round that answered it.
 *
 * Verdicts that answer no criterion (`extra` rows from a changed baseline) are
 * not part of the frozen ledger and are dropped: the evolution's criteria are
 * immutable, so such a row is not a criterion of this evolution.
 *
 * `options.round` re-stamps the answered rows. A review report is stamped with
 * the review card's own delivery round, but its answers belong to the
 * evolution's round it audited — the caller passes that round so the ledger
 * never credits the wrong one (TP-0352).
 *
 * @param {object} task
 * @param {{acceptance?: unknown[], round?: number}|null|undefined} report
 * @param {{round?: number}} [options]
 * @returns {{id: string, text: string, status: string, evaluation: string, round: number|null, note: string}[]}
 */
export function evolutionCriteriaRows(task, report, options = {}) {
  const rows = acceptanceRowsFor(evolutionCriteriaOf(task), report?.acceptance ?? []);
  const round = Number.isInteger(options.round)
    ? options.round
    : Number.isInteger(report?.round)
      ? report.round
      : null;
  return rows
    .filter((row) => !row.extra)
    .map((row) => ({
      id: row.id,
      text: row.text,
      status: ledgerStatus(row.status),
      evaluation: evolutionEvaluationOf(task, row.text),
      round: row.paired ? round : null,
      note: row.note ?? "",
    }));
}

/** The two numbers one row set states. */
function tally(rows) {
  return { met: rows.filter((row) => row.status === ACCEPTANCE_STATUS.MET).length, total: rows.length };
}

/**
 * The ledger the drawer states for one evolution (TP-0352).
 *
 * **The review is the verdict authority.** ADR 0027 §6.1 makes an APPROVE
 * answer every frozen criterion `met`, so the review report is what closed the
 * card; the producer's delivery report is a self-assessment and can disagree
 * with it on the same frozen baseline (TP-0331: 0/6 delivered, 6/6 approved).
 * The surface must state the review's rows, and when the two counts differ it
 * must keep both numbers: hiding one half is how a `done` card came to read
 * "0 of 6 criteria met".
 *
 * The review is used only when this round's review **report** exists; with no
 * review card or no report the delivery report is the honest fallback. The two
 * numbers are stated side by side only when both reports exist and differ: an
 * absent delivery report is not a self-assessment of 0, so it is never shown as
 * one half of a disagreement.
 *
 * @param {object} task
 * @param {{deliveryReport?: object|null, reviewReport?: object|null}} [reports]
 * @returns {{source: "review"|"delivery",
 *   rows: {id: string, text: string, status: string, evaluation: string, round: number|null, note: string}[],
 *   met: number, total: number,
 *   delivery: {met: number, total: number}|null,
 *   review: {met: number, total: number}|null,
 *   split: boolean}}
 */
export function evolutionLedgerOf(task, reports = {}) {
  const deliveryRows = evolutionCriteriaRows(task, reports.deliveryReport ?? null);
  const answeredRound = Math.max(0, Math.trunc(Number(task?.delivery_round) || 0));
  const reviewRows = reports.reviewReport == null
    ? null
    : evolutionCriteriaRows(task, reports.reviewReport, { round: answeredRound });
  // No delivery report → no delivery count. `deliveryRows` still carries the
  // frozen criteria (all `pending`) for the fallback reading.
  const delivery = reports.deliveryReport == null ? null : tally(deliveryRows);
  const review = reviewRows === null ? null : tally(reviewRows);
  const chosen = review ?? delivery ?? tally(deliveryRows);
  return {
    source: review === null ? "delivery" : "review",
    rows: reviewRows ?? deliveryRows,
    met: chosen.met,
    total: chosen.total,
    delivery,
    review,
    split:
      delivery !== null &&
      review !== null &&
      (review.met !== delivery.met || review.total !== delivery.total),
  };
}

/**
 * The Acceptance tab's one list for an evolution (TP-0368).
 *
 * The prototype states the frozen criteria exactly once, in the Acceptance tab,
 * with each row's evaluation form and the round that answered it; the Details
 * section keeps the goal, the progress and the budget. This projection is that
 * list: the ledger's criterion rows first (in the card's order, review-first and
 * stamped with the round the answers belong to), then the baseline entries that
 * are **not** criteria — an entry appended to `acceptance` after creation — as
 * ordinary acceptance rows (status, text, note; no method chip, no met-round).
 *
 * Report verdicts that answer nothing in this card's baseline are not appended.
 * On an evolution the extra verdicts are the review card's own checklist, which
 * belongs to the review card's baseline, not to this one.
 *
 * @param {object} task
 * @param {{deliveryReport?: object|null, reviewReport?: object|null}} [reports]
 * @returns {{ledger: ReturnType<typeof evolutionLedgerOf>, rows: {
 *   id: string, text: string, status: string, criterion: boolean,
 *   evaluation: string|null, round: number|null, note: string, paired: boolean}[]}}
 */
export function evolutionAcceptanceRowsOf(task, reports = {}) {
  const ledger = evolutionLedgerOf(task, reports);
  const criteriaKeys = new Set(evolutionCriteriaOf(task).map((text) => acceptanceKey(text)));
  const baseline = Array.isArray(task?.acceptance) ? task.acceptance : [];
  const nonCriteria = acceptanceRowsFor(baseline, []).filter(
    (row) => !criteriaKeys.has(acceptanceKey(row.text)),
  );
  // One verdict authority for the whole tab: the criteria's (review first, the
  // delivery report as the fallback — TP-0352).
  const chosen = reports.reviewReport ?? reports.deliveryReport ?? null;
  const otherRows = acceptanceRowsFor(
    nonCriteria.map((row) => row.text),
    chosen?.acceptance ?? [],
  ).filter((row) => !row.extra);
  return {
    ledger,
    rows: [
      ...ledger.rows.map((row) => ({
        id: `evo-${row.id}`,
        text: row.text,
        status: row.status,
        criterion: true,
        evaluation: row.evaluation,
        round: row.round,
        note: row.note,
        paired: row.round !== null,
      })),
      ...otherRows.map((row) => ({
        id: `baseline-${row.id}`,
        text: row.text,
        status: row.status,
        criterion: false,
        evaluation: null,
        round: null,
        note: row.note,
        paired: row.paired,
      })),
    ],
  };
}

/**
 * The card's and the drawer's shared numbers.
 *
 * The criteria half is `evolutionLedgerOf`'s: this round's review report when
 * it exists, the delivery report otherwise (TP-0352).
 *
 * @param {object} task
 * @param {{report?: object|null, reviewReport?: object|null, children?: object[], childCount?: number|null}} [context]
 *   `children` is the current increment — the cards whose `parent_id` is this
 *   evolution's id in the loaded reading. `childCount` is the server's batched
 *   direct-child total, which the board summary carries; when present it wins,
 *   because the board pages by status and the loaded array may not hold every
 *   child.
 * @returns {{round: number, maxRounds: number, sliceRounds: number, total: number, met: number, increment: number}}
 */
export function evolutionProgressOf(task, context = {}) {
  const evolution = evolutionOf(task);
  // TP-0475 — a board card comes from the list, which carries the cadence as
  // `evolution_cadence` and not the whole brief. The drawer's item read still
  // carries `evolution`; read whichever the caller was handed.
  const cadence = task?.evolution_cadence ?? {};
  const ledger = evolutionLedgerOf(task, {
    deliveryReport: context.report ?? null,
    reviewReport: context.reviewReport ?? null,
  });
  // A summary card carries no brief and no baseline, so the ledger is empty;
  // `acceptance_count` is the baseline's length — the same fallback the ledger
  // takes when a brief has no criteria list — and keeps the round line's total.
  const criteria = evolutionCriteriaOf(task);
  const total =
    criteria.length > 0
      ? ledger.total
      : Number.isInteger(task?.acceptance_count)
        ? task.acceptance_count
        : ledger.total;
  const children = Array.isArray(context.children) ? context.children : [];
  // The server's count is the honest one when the board pages: a round's child
  // can sit in a column whose page is not loaded. The array stays as the
  // fallback for a caller that holds the whole reading (the drawer) or a test.
  const increment = Number.isInteger(context.childCount) ? context.childCount : children.length;
  return {
    round: Math.max(0, Math.trunc(Number(task?.delivery_round) || 0)),
    maxRounds: positiveInt(cadence.max_rounds ?? evolution.max_rounds, EVOLUTION_MAX_ROUNDS_DEFAULT),
    sliceRounds: positiveInt(cadence.slice_rounds ?? evolution.slice_rounds, EVOLUTION_SLICE_ROUNDS_DEFAULT),
    total,
    met: ledger.met,
    increment,
  };
}

/**
 * Earlier increments, grouped by the round that planned them.
 *
 * The epic's rule: history is found through `meta.evolution_of` +
 * `meta.plan_round`, never through the parent edge — a replan detaches the
 * previous increment's children, so the edge is gone but the cards remain.
 * Rows without a `plan_round`, or from the current round, are not history.
 *
 * @param {object} task
 * @param {object[]} tasks the loaded board reading
 * @returns {{round: number, cards: {id: string, identifier: string, title: string, status: string}[]}[]}
 */
export function evolutionHistoryOf(task, tasks) {
  const identifier = task?.identifier;
  const id = task?.id;
  if (typeof identifier !== "string" && typeof id !== "string") return [];
  const current = Math.max(0, Math.trunc(Number(task?.delivery_round) || 0));
  /** @type {Map<number, {id: string, identifier: string, title: string, status: string}[]>} */
  const byRound = new Map();
  for (const other of Array.isArray(tasks) ? tasks : []) {
    if (other === null || typeof other !== "object") continue;
    if (other.id === id) continue;
    const source = other.meta?.evolution_of;
    if (source !== identifier && source !== id) continue;
    const round = Number(other.meta?.plan_round);
    if (!Number.isInteger(round) || round >= current) continue;
    const cards = byRound.get(round) ?? [];
    cards.push({
      id: String(other.id ?? ""),
      identifier: String(other.identifier ?? ""),
      title: String(other.title ?? ""),
      status: String(other.status ?? ""),
    });
    byRound.set(round, cards);
  }
  return [...byRound.entries()]
    .sort((left, right) => left[0] - right[0])
    .map(([round, cards]) => ({ round, cards }));
}

/**
 * The Relations area's child groups for one evolution.
 *
 * An evolution's children carry a dimension an epic's do not: the **round**
 * that planned them. The current increment is the cards whose parent edge is
 * this container (the server's `descendants`); every earlier increment was
 * detached by its replan and is found through `meta.evolution_of` +
 * `meta.plan_round`. Both are the same row shape — `id`, `identifier`, `title`,
 * `status` — so the Relations list states them with one renderer.
 *
 * The current round leads (it is the list a reader acts on), then earlier
 * rounds newest-first. A round with no cards is not a group: the list states
 * what the reading can prove.
 *
 * @param {object} task
 * @param {object[]} children the current increment (the server's `descendants` rows)
 * @param {object[]} tasks the loaded board reading
 * @returns {{round: number, cards: {id: string, identifier: string, title: string, status: string}[]}[]}
 */
export function evolutionChildGroupsOf(task, children, tasks) {
  const currentRound = Math.max(0, Math.trunc(Number(task?.delivery_round) || 0));
  const groups = [];
  const rows = (Array.isArray(children) ? children : []).filter(
    (row) => row !== null && typeof row === "object",
  );
  if (rows.length > 0) groups.push({ round: currentRound, cards: rows });
  const history = evolutionHistoryOf(task, tasks);
  for (let index = history.length - 1; index >= 0; index -= 1) {
    if (history[index].cards.length > 0) groups.push(history[index]);
  }
  return groups;
}

/**
 * Is this criterion's evaluation word safe to show? P1 stores `review` only;
 * a `command` evaluation is P3's, and the Web must not render a frozen command
 * ledger before the service can store one.
 *
 * @param {string} evaluation
 */
export function isReviewEvaluation(evaluation) {
  return evaluation === EVOLUTION_EVALUATION_REVIEW;
}
