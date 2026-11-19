/**
 * B09 · the drawer's relation-area projections (TP-0075).
 *
 * The Relations section used to be three read-only kind groups plus a
 * multi-chip `depends_on` control. It is now explicit groups — Reviews (the
 * audited card, TP-0339), Parent, Children, Depends on, Related — each one row
 * per card (identifier + title).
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
  return kind === "epic" || kind === "review" || kind === "evolution" ? kind : "task";
}

/** One card as the relation rows render it, with the raw id as the identifier fallback. */
function cardRow(id, lookup) {
  const card = typeof lookup === "function" ? lookup(id) : null;
  return {
    id: String(id ?? ""),
    identifier: String(card?.identifier ?? id ?? ""),
    title: String(card?.title ?? ""),
  };
}

/**
 * A card's descendant rows, in the server's breadth-first order (both children
 * before a grandchild). A row the server sent without an identifier falls back
 * to its id; a missing title is `""` — the identifier still names the card,
 * which is the half that never disappears.
 *
 * **The status is read from the live roster when it knows the card.** The
 * relations read is the drawer's snapshot, refetched only for relation events;
 * a child's own `task_moved` patches `board.tasks` instead, so the roster's row
 * is the fresh half and the server's row the fallback for an off-page
 * descendant. Identity and title stay the server's — the status is the one
 * field the board keeps current.
 *
 * @param {unknown} rows the `descendants` half of the relations read
 * @param {(id: string) => {status?: string}|undefined} [lookup] the board roster
 * @returns {{id: string, identifier: string, title: string, status: string}[]}
 */
export function descendantRows(rows, lookup) {
  return (Array.isArray(rows) ? rows : []).map((row) => {
    const id = String(row?.id ?? "");
    const card = typeof lookup === "function" ? lookup(id) : null;
    return {
      id,
      identifier: String(row?.identifier ?? row?.id ?? ""),
      title: String(row?.title ?? ""),
      status: String(card?.status ?? row?.status ?? ""),
    };
  });
}

/**
 * The card's one parent, from the `parent` edges pointing **at** it (source =
 * parent, target = this card). A `parent` edge in the other direction is this
 * card's child and belongs to the descendants group, not here.
 *
 * @param {unknown} relations the `relations` half of the read
 * @param {string} taskId
 * @param {(id: string) => {identifier?: string, title?: string}|undefined} lookup
 * @returns {{id: string, identifier: string, title: string}|null}
 */
export function parentRowOf(relations, taskId, lookup) {
  const edge = (Array.isArray(relations) ? relations : []).find(
    (row) => row?.type === "parent" && row.target === taskId && row.source,
  );
  return edge ? cardRow(edge.source, lookup) : null;
}

/**
 * The card's `related` edges, either end, as id + title rows. `key` is the
 * relation id, so the renderer has a stable key for a label that is not unique.
 *
 * @param {unknown} relations
 * @param {string} taskId
 * @param {(id: string) => {identifier?: string, title?: string}|undefined} lookup
 * @returns {{key: unknown, id: string, identifier: string, title: string}[]}
 */
export function relatedRowsOf(relations, taskId, lookup) {
  return (Array.isArray(relations) ? relations : [])
    .filter((row) => row?.type === "related")
    .map((row) => ({
      key: row.id,
      ...cardRow(row.source === taskId ? row.target : row.source, lookup),
    }));
}

/**
 * Is the whole Relations area empty? True only when there is no parent, no
 * descendant, no dependency, no related edge and no review target — the groups'
 * data, not their containers. The Depends-on group always renders (it owns the
 * add box), so the predicate is about what the card has, never what is on
 * screen.
 *
 * The review target joined the list in TP-0339: a review card with no edge of
 * its own still names the card it audits, so saying "no relations" beside that
 * row was the defect.
 *
 * @param {{parent?: object|null, children?: unknown[], depends?: unknown[], related?: unknown[],
 *   reviewOf?: object|null}} [groups]
 * @returns {boolean}
 */
export function relationsEmptyOf(groups = {}) {
  const { parent = null, children = [], depends = [], related = [], reviewOf = null } = groups;
  return (
    parent === null &&
    children.length === 0 &&
    depends.length === 0 &&
    related.length === 0 &&
    reviewOf === null
  );
}
