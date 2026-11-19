/**
 * The evolution kind's Web projection (ADR 0027, TP-0235).
 *
 * An evolution card is a container: it is not claimable and not hand-moved, and
 * its scalars live partly on the card (`delivery_round`, `kind`) and partly in
 * the frozen `evolution` object the wire carries (`aim`, `criteria`,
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

import { acceptanceRowsFor } from "./acceptance.js";

/** The frozen brief's bounds and defaults, mirrored from `src/core/domain/evolution.mjs`. */
export const EVOLUTION_SLICE_ROUNDS_DEFAULT = 12;
export const EVOLUTION_SLICE_ROUNDS_MAX = 12;
export const EVOLUTION_MAX_ROUNDS_DEFAULT = 12;
export const EVOLUTION_MAX_ROUNDS_CAP = 64;
/** The most criteria one evolution may freeze. */
export const EVOLUTION_CRITERIA_MAX = 20;

/** The ledger's closed status vocabulary (`data-evo-status`, BLOCKS.md §B09). */
export const EVOLUTION_LEDGER_STATUSES = Object.freeze(["met", "partial", "not_met", "pending"]);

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
  return kind === "epic" || kind === "review" || kind === "evolution" ? kind : "task";
}

/** Is this card the evolution container? @param {{kind?: string}|null|undefined} task */
export function isEvolution(task) {
  return cardKind(task) === "evolution";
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
 * The criteria the ledger renders: the frozen baseline (`acceptance`) when it
 * exists, else the brief's own list. The service writes one string to both.
 *
 * @param {object} task
 * @returns {string[]}
 */
export function evolutionCriteriaOf(task) {
  const acceptance = Array.isArray(task?.acceptance) ? task.acceptance : [];
  if (acceptance.length > 0) return acceptance;
  const criteria = evolutionOf(task).criteria;
  return Array.isArray(criteria) ? criteria.filter((text) => typeof text === "string") : [];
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
  return typeof value === "string" && value !== "" ? value : "review";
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
  return EVOLUTION_LEDGER_STATUSES.includes(status) ? status : "not_met";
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
 * @param {object} task
 * @param {{acceptance?: unknown[], round?: number}|null|undefined} report
 * @returns {{id: string, text: string, status: string, evaluation: string, round: number|null, note: string}[]}
 */
export function evolutionCriteriaRows(task, report) {
  const rows = acceptanceRowsFor(evolutionCriteriaOf(task), report?.acceptance ?? []);
  const round = Number.isInteger(report?.round) ? report.round : null;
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

/**
 * The card's and the drawer's shared numbers.
 *
 * @param {object} task
 * @param {{report?: object|null, children?: object[]}} [context]
 *   `children` is the current increment — the cards whose `parent_id` is this
 *   evolution's id in the loaded reading.
 * @returns {{round: number, maxRounds: number, sliceRounds: number, total: number, met: number, increment: number}}
 */
export function evolutionProgressOf(task, context = {}) {
  const evolution = evolutionOf(task);
  const rows = evolutionCriteriaRows(task, context.report);
  const children = Array.isArray(context.children) ? context.children : [];
  return {
    round: Math.max(0, Math.trunc(Number(task?.delivery_round) || 0)),
    maxRounds: positiveInt(evolution.max_rounds, EVOLUTION_MAX_ROUNDS_DEFAULT),
    sliceRounds: positiveInt(evolution.slice_rounds, EVOLUTION_SLICE_ROUNDS_DEFAULT),
    total: rows.length,
    met: rows.filter((row) => row.status === "met").length,
    increment: children.length,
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
  return evaluation === "review";
}
