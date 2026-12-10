/**
 * B09 · the drawer's relation-area projections (TP-0075).
 *
 * The Relations section used to be three read-only kind groups plus a
 * multi-chip `depends_on` control. It is now explicit groups — Reviews (the
 * audited card, TP-0339), Parent, Children, Depends on, Blocks (the cards this
 * one holds up, TP-0388), Related — each one row per card (identifier + title).
 * The card's whole descendant tree arrives from the server
 * (`GET /tasks/:ref/relations` → `descendants`), because the browser's roster is
 * one page and the drawer must not page it to find a grandchild. The data, not
 * the card's kind, decides whether the Children group renders.
 *
 * The projections live here, pure and Vue-free, for the same reason
 * `lib/acceptance.js` and `lib/attachments.js` do: the ordering, the fallbacks
 * and the empty predicate are decisions worth asserting without a browser. The
 * **walk** stays on the server — `descendantRows` preserves the order the route
 * answered and never re-walks a graph the client cannot see.
 */

import { RELATION_TYPE, STATUS, TASK_KIND } from "./board-enums.js";

/**
 * Action-priority rank for relation card rows: attention-needed and active
 * stages lead, terminal stages sink to the bottom, and an unknown / absent
 * status follows after known stages so live cards always sort ahead of
 * off-page fallbacks.
 */
const RELATION_STATUS_RANK = Object.freeze({
  [STATUS.BLOCKED]: 0,
  [STATUS.AWAITING]: 1,
  [STATUS.IN_REVIEW]: 2,
  [STATUS.IN_PROGRESS]: 3,
  [STATUS.TODO]: 4,
  [STATUS.BACKLOG]: 5,
  [STATUS.DONE]: 6,
  [STATUS.CANCELED]: 7,
});
const UNKNOWN_STATUS_RANK = Object.keys(RELATION_STATUS_RANK).length;

function statusRank(status) {
  return Object.prototype.hasOwnProperty.call(RELATION_STATUS_RANK, status)
    ? RELATION_STATUS_RANK[status]
    : UNKNOWN_STATUS_RANK;
}

/** Natural numeric-aware identifier comparison (so TD-2 sorts before TD-10). */
function compareIdentifier(left, right) {
  return String(left ?? "").localeCompare(String(right ?? ""), undefined, {
    numeric: true,
    sensitivity: "base",
  });
}

/**
 * Sort relation card rows by action priority (active/blocked before terminal),
 * breaking ties by natural identifier and then raw id. Returns a new array.
 *
 * @template {{id?: string, identifier?: string, status?: string}} T
 * @param {T[]|unknown} rows
 * @returns {T[]}
 */
export function sortRelationRows(rows) {
  if (!Array.isArray(rows)) return [];
  return [...rows].sort((a, b) => {
    const rankDiff = statusRank(a?.status) - statusRank(b?.status);
    if (rankDiff !== 0) return rankDiff;
    const idDiff = compareIdentifier(a?.identifier, b?.identifier);
    if (idDiff !== 0) return idDiff;
    return String(a?.id ?? "").localeCompare(String(b?.id ?? ""));
  });
}

/**
 * Sort Reviewed-by rows newest round first, keeping unnumbered rounds at the
 * end and breaking ties by natural identifier. Matches evolution increments'
 * newest-first reading while leaving the Acceptance tab's ascending list intact.
 *
 * @template {{id?: string, identifier?: string, round?: number|null}} T
 * @param {T[]|unknown} rows
 * @returns {T[]}
 */
export function sortReviewedByRows(rows) {
  if (!Array.isArray(rows)) return [];
  return [...rows].sort((a, b) => {
    const aRound = typeof a?.round === "number" && Number.isFinite(a.round) ? a.round : -Infinity;
    const bRound = typeof b?.round === "number" && Number.isFinite(b.round) ? b.round : -Infinity;
    if (aRound !== bRound) return bRound - aRound;
    const idDiff = compareIdentifier(a?.identifier, b?.identifier);
    if (idDiff !== 0) return idDiff;
    return String(a?.id ?? "").localeCompare(String(b?.id ?? ""));
  });
}

/**
 * The card's kind as the badge's vocabulary: the stored `kind` itself — `task`,
 * `epic`, `review` (ADR 0014 made a review card its own kind, not a `task`
 * carrying a marker) or `evolution` (ADR 0027's container). An absent or unknown
 * kind reads as the default, like the column's own.
 *
 * @param {unknown} kind
 * @returns {"epic"|"task"|"review"|"evolution"}
 */
export function detailKind(kind) {
  return kind === TASK_KIND.EPIC || kind === TASK_KIND.REVIEW || kind === TASK_KIND.EVOLUTION ? kind : TASK_KIND.TASK;
}

/** One card as the relation rows render it, with the raw id as the identifier fallback. */
function cardRow(id, lookup) {
  const card = typeof lookup === "function" ? lookup(id) : null;
  return {
    id: String(id ?? ""),
    identifier: String(card?.identifier ?? id ?? ""),
    title: String(card?.title ?? ""),
    status: String(card?.status ?? ""),
  };
}

/**
 * A card's descendant rows, projected with live roster status when available
 * and sorted by action priority (active/blocked before terminal) then natural
 * identifier.
 *
 * @param {unknown} rows the `descendants` half of the relations read
 * @param {(id: string) => {status?: string}|undefined} [lookup] the board roster
 * @returns {{id: string, identifier: string, title: string, status: string}[]}
 */
export function descendantRows(rows, lookup) {
  return sortRelationRows(
    (Array.isArray(rows) ? rows : []).map((row) => {
      const id = String(row?.id ?? "");
      const card = typeof lookup === "function" ? lookup(id) : null;
      return {
        id,
        identifier: String(row?.identifier ?? row?.id ?? ""),
        title: String(row?.title ?? ""),
        status: String(card?.status ?? row?.status ?? ""),
      };
    }),
  );
}

/**
 * The card's one parent, from the `parent` edges pointing **at** it (source =
 * parent, target = this card). A `parent` edge in the other direction is this
 * card's child and belongs to the descendants group, not here.
 *
 * @param {unknown} relations the `relations` half of the read
 * @param {string} taskId
 * @param {(id: string) => {identifier?: string, title?: string, status?: string}|undefined} lookup
 * @returns {{id: string, identifier: string, title: string, status: string}|null}
 */
export function parentRowOf(relations, taskId, lookup) {
  const edge = (Array.isArray(relations) ? relations : []).find(
    (row) => row?.type === RELATION_TYPE.PARENT && row.target === taskId && row.source,
  );
  return edge ? cardRow(edge.source, lookup) : null;
}

/**
 * The card's `related` edges, either end, as id + title rows sorted by natural
 * identifier. `key` is the relation id, so the renderer has a stable key for a
 * label that is not unique.
 *
 * @param {unknown} relations
 * @param {string} taskId
 * @param {(id: string) => {identifier?: string, title?: string, status?: string}|undefined} lookup
 * @returns {{key: unknown, id: string, identifier: string, title: string, status: string}[]}
 */
export function relatedRowsOf(relations, taskId, lookup) {
  return (Array.isArray(relations) ? relations : [])
    .filter((row) => row?.type === RELATION_TYPE.RELATED && (row.source === taskId || row.target === taskId))
    .map((row) => ({
      key: row.id,
      ...cardRow(row.source === taskId ? row.target : row.source, lookup),
    }))
    .sort((a, b) => compareIdentifier(a.identifier, b.identifier));
}

/**
 * The cards this one holds up — the `blocks` half of the read (source = this
 * card, target = the card waiting), sorted by action priority then natural
 * identifier. The other direction is the Depends group's, so the filter keeps
 * the two lists from ever sharing an edge.
 *
 * @param {unknown} rows the `blocks` half of the relations read
 * @param {string} taskId
 * @param {(id: string) => {identifier?: string, title?: string, status?: string}|undefined} lookup
 * @returns {{key: unknown, id: string, identifier: string, title: string, status: string}[]}
 */
export function blocksRowsOf(rows, taskId, lookup) {
  return sortRelationRows(
    (Array.isArray(rows) ? rows : [])
      .filter((row) => row?.type === RELATION_TYPE.BLOCKS && row.source === taskId && row.target)
      .map((row) => {
        const card = typeof lookup === "function" ? lookup(row.target) : null;
        return {
          key: row.id,
          id: String(row.target),
          identifier: String(card?.identifier ?? row.target),
          title: String(card?.title ?? ""),
          status: String(card?.status ?? ""),
        };
      }),
  );
}

/**
 * Is the whole Relations area empty? True only when there is no parent, no
 * descendant, no dependency, no downstream card, no related edge and no review
 * target — the groups' data, not their containers. The Depends-on group always
 * renders (it owns the add box), so the predicate is about what the card has,
 * never what is on screen.
 *
 * The review target joined the list in TP-0339: a review card with no edge of
 * its own still names the card it audits, so saying "no relations" beside that
 * row was the defect. The downstream group joined in TP-0388 for the mirror
 * reason: a card whose only edge points away from it is not relation-less.
 * The reviewing group (TP-0390) is the review target's reverse: a card that no
 * edge touches still lists the review cards auditing it.
 *
 * @param {{parent?: object|null, children?: unknown[], depends?: unknown[], blocks?: unknown[],
 *   related?: unknown[], reviewOf?: object|null, reviewedBy?: unknown[]}} [groups]
 * @returns {boolean}
 */
export function relationsEmptyOf(groups = {}) {
  const {
    parent = null,
    children = [],
    depends = [],
    blocks = [],
    related = [],
    reviewOf = null,
    reviewedBy = [],
  } = groups;
  return (
    parent === null &&
    children.length === 0 &&
    depends.length === 0 &&
    blocks.length === 0 &&
    related.length === 0 &&
    reviewOf === null &&
    reviewedBy.length === 0
  );
}
