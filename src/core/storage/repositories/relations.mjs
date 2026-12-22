/**
 * Relations — add, remove, and the graph walks.
 *
 * Direction is normalised by `domain/relation.mjs` before anything reaches
 * here, and the invariants (single parent, no cycles, chain/fan-in caps,
 * cross-project, immutability) are triggers. This repository therefore never
 * re-implements a rule; it just reads and writes edges.
 */

import { normalizeRelation } from "../../domain/relation.mjs";
import { STATUS } from "../../domain/enums.mjs";
import { mapSqliteError } from "../sqlite-errors.mjs";

const CAMEL = {
  id: "id",
  relation_type: "type",
  source_task_id: "source",
  target_task_id: "target",
  origin: "origin",
  created_at: "createdAt",
};

/** @param {object} row */
export function relationFromRow(row) {
  if (row === null || row === undefined) return null;
  const out = {};
  for (const [column, field] of Object.entries(CAMEL)) {
    out[field] = row[column] === undefined ? null : row[column];
  }
  return out;
}

/** @param {import('node:sqlite').DatabaseSync} db */
export function createRelationsRepository(db) {
  return {
    /**
     * @param {{type: string, source: string, target: string, origin?: string, now: string}} input
     * @returns {object} the stored relation, with the direction it was stored in
     */
    insert(input) {
      const edge = normalizeRelation({ type: input.type, source: input.source, target: input.target });
      try {
        const info = db
          .prepare(
            "INSERT INTO task_relations(relation_type, source_task_id, target_task_id, origin, created_at) VALUES (?, ?, ?, ?, ?)",
          )
          .run(edge.type, edge.source, edge.target, input.origin ?? null, input.now);
        return relationFromRow(
          db.prepare("SELECT * FROM task_relations WHERE id = ?").get(Number(info.lastInsertRowid)),
        );
      } catch (err) {
        throw mapSqliteError(err, { op: "relations.insert", table: "task_relations" });
      }
    },

    /** @param {number} id */
    get(id) {
      return relationFromRow(db.prepare("SELECT * FROM task_relations WHERE id = ?").get(id));
    },

    /** @param {{type: string, source: string, target: string}} edge */
    find(edge) {
      const normalized = normalizeRelation(edge);
      return relationFromRow(
        db
          .prepare(
            "SELECT * FROM task_relations WHERE relation_type = ? AND source_task_id = ? AND target_task_id = ?",
          )
          .get(normalized.type, normalized.source, normalized.target),
      );
    },

    /** @param {number} id @returns {boolean} */
    remove(id) {
      const info = db.prepare("DELETE FROM task_relations WHERE id = ?").run(id);
      return Number(info.changes) === 1;
    },

    /** @param {string} taskId */
    listByTask(taskId) {
      return db
        .prepare(
          "SELECT * FROM task_relations WHERE source_task_id = ? OR target_task_id = ? ORDER BY id",
        )
        .all(taskId, taskId)
        .map(relationFromRow);
    },

    /**
     * Children of `parentId` — `parent` edges pointing away from it.
     * @param {string} parentId
     */
    listChildren(parentId) {
      return db
        .prepare("SELECT * FROM task_relations WHERE relation_type = 'parent' AND source_task_id = ? ORDER BY id")
        .all(parentId)
        .map(relationFromRow);
    },

    /**
     * The single parent of `childId`, if it has one.
     * @param {string} childId
     */
    getParent(childId) {
      return relationFromRow(
        db
          .prepare("SELECT * FROM task_relations WHERE relation_type = 'parent' AND target_task_id = ?")
          .get(childId),
      );
    },

    /**
     * Ancestors via a recursive CTE — the same walk the cycle guard uses, so a
     * service-level answer matches the trigger's.
     * @param {string} taskId
     */
    listAncestors(taskId) {
      return db
        .prepare(
          `WITH RECURSIVE anc(id, relation_id, depth) AS (
             SELECT t.id, NULL, 0 FROM tasks t WHERE t.id = ?
             UNION ALL
             SELECT r.source_task_id, r.id, anc.depth + 1
               FROM task_relations r JOIN anc ON r.target_task_id = anc.id
              WHERE r.relation_type = 'parent' AND anc.depth < 64
           )
           SELECT t.* FROM anc JOIN tasks t ON t.id = anc.id WHERE anc.depth > 0 ORDER BY anc.depth`,
        )
        .all(taskId)
        .map((row) => ({
          id: String(row.id),
          identifier: String(row.identifier),
          title: String(row.title),
          status: String(row.status),
          kind: String(row.kind),
        }));
    },

    /**
     * Descendants of `taskId` through the `parent` edges — the mirror of
     * `listAncestors`, nearest level first.
     *
     * A card has at most one parent but may have many children, so the walk
     * cannot be the single `byChild` lookup the ancestor read uses: it is the
     * same recursive CTE run in the other direction (source → target), bounded
     * at the same depth as `ancestorsOf`/`listAncestors`. Within one depth the
     * board's own card order (`sort_order`, then the identifier for a stable
     * tie-break) decides, so an epic's drawer lists its children the way every
     * other card list does.
     *
     * The row shape is `listAncestors`'s — `{id, identifier, title, status,
     * kind}` — because the caller renders a card row, not an edge. Archived
     * cards are included, exactly as the ancestor walk includes them.
     *
     * @param {string} taskId
     */
    listDescendants(taskId) {
      return db
        .prepare(
          `WITH RECURSIVE desc(id, depth) AS (
             SELECT t.id, 0 FROM tasks t WHERE t.id = ?
             UNION ALL
             SELECT r.target_task_id, desc.depth + 1
               FROM task_relations r JOIN desc ON r.source_task_id = desc.id
              WHERE r.relation_type = 'parent' AND desc.depth < 64
           )
           SELECT t.* FROM desc JOIN tasks t ON t.id = desc.id
            WHERE desc.depth > 0
            ORDER BY desc.depth, t.sort_order, t.identifier`,
        )
        .all(taskId)
        .map((row) => ({
          id: String(row.id),
          identifier: String(row.identifier),
          title: String(row.title),
          status: String(row.status),
          kind: String(row.kind),
        }));
    },

    /**
     * Who blocks `taskId` directly.
     * @param {string} taskId
     */
    listBlockerOf(taskId) {
      return db
        .prepare("SELECT * FROM task_relations WHERE relation_type = 'blocks' AND target_task_id = ? ORDER BY id")
        .all(taskId)
        .map(relationFromRow);
    },

    /** Everything `taskId` blocks. @param {string} taskId */
    listBlockedBy(taskId) {
      return db
        .prepare("SELECT * FROM task_relations WHERE relation_type = 'blocks' AND source_task_id = ? ORDER BY id")
        .all(taskId)
        .map(relationFromRow);
    },

    /**
     * The batched form of `listBlockedBy` / `listBlockerOf` over a whole scope.
     *
     * The weight order needs, per card, how many open `blocks` edges point *at*
     * it (does a dependency still hold it up?) and how many point *away* from it
     * (how much does finishing it unlock?). Asking card by card is an N+1 — one
     * query per candidate, on every poll — so this reads every edge touching the
     * scope in **one** statement and joins both endpoints' status, letting the
     * caller count without a second read.
     *
     * "Open" means the other end is not `done`: a finished card neither blocks
     * nor is worth unlocking. A missing row in the result means "no edges", so a
     * caller defaults to `{blockersOpen: 0, unblocksOpen: 0}` — never `undefined`,
     * which would flow into the score as a `NaN`.
     *
     * @param {string[]} taskIds
     * @returns {Map<string, {blockersOpen: number, unblocksOpen: number}>}
     */
    openEdgeCounts(taskIds) {
      const ids = [...new Set((taskIds ?? []).filter((id) => typeof id === "string" && id !== ""))];
      const counts = new Map(ids.map((id) => [id, { blockersOpen: 0, unblocksOpen: 0 }]));
      if (ids.length === 0) return counts;

      const marks = ids.map(() => "?").join(", ");
      const rows = db
        .prepare(
          `SELECT r.source_task_id AS source, r.target_task_id AS target,
                  src.status AS source_status, dst.status AS target_status
             FROM task_relations r
             JOIN tasks src ON src.id = r.source_task_id
             JOIN tasks dst ON dst.id = r.target_task_id
            WHERE r.relation_type = 'blocks'
              AND (r.source_task_id IN (${marks}) OR r.target_task_id IN (${marks}))`,
        )
        .all(...ids, ...ids);

      for (const row of rows) {
        if (row.target_status !== STATUS.DONE) {
          const source = counts.get(row.source);
          if (source !== undefined) source.unblocksOpen += 1;
        }
        if (row.source_status !== STATUS.DONE) {
          const target = counts.get(row.target);
          if (target !== undefined) target.blockersOpen += 1;
        }
      }
      return counts;
    },

    /**
     * The batched **child progress** of a page: per parent, how many direct
     * children it has and how each one ended.
     *
     * The board renders a card's `N subtasks · M done` line from the list read
     * alone. Deriving it client-side from the loaded cards is a page-bound
     * guess once the board pages by status: a child in another column may not
     * be loaded at all. This is the same batched shape as `openEdgeCounts` —
     * one statement for the whole page, joined to the children's status — so
     * the card can state a number the page cannot contradict.
     *
     * `done` counts `done`; `canceled` is separate because the epic card closes
     * on `done + canceled` while the generic subtask meter counts `done` only.
     * A missing id in the map means "no children", so a caller defaults to
     * zeros rather than `undefined`.
     *
     * @param {string[]} taskIds
     * @returns {Map<string, {total: number, done: number, canceled: number}>}
     */
    childStatusCounts(taskIds) {
      const ids = [...new Set((taskIds ?? []).filter((id) => typeof id === "string" && id !== ""))];
      const counts = new Map(ids.map((id) => [id, { total: 0, done: 0, canceled: 0 }]));
      if (ids.length === 0) return counts;

      const marks = ids.map(() => "?").join(", ");
      const rows = db
        .prepare(
          `SELECT r.source_task_id AS parent, child.status AS status
             FROM task_relations r
             JOIN tasks child ON child.id = r.target_task_id
            WHERE r.relation_type = 'parent'
              AND child.archived_at IS NULL
              AND r.source_task_id IN (${marks})`,
        )
        .all(...ids);

      for (const row of rows) {
        const entry = counts.get(row.parent);
        if (entry === undefined) continue;
        entry.total += 1;
        if (row.status === STATUS.DONE) entry.done += 1;
        else if (row.status === STATUS.CANCELED) entry.canceled += 1;
      }
      return counts;
    },

    /**
     * The parent of each named card, as `target → source` (child → parent).
     *
     * The list route fills `parent_id` for a page; scoping the read to the page's
     * own ids is one index lookup, where `listParentEdges(projectId)` reads the
     * whole project's edge set on every request. The board now issues one read
     * per column, so that difference is paid seven times.
     *
     * @param {string[]} taskIds
     * @returns {Map<string, string>}
     */
    parentIdsOf(taskIds) {
      const ids = [...new Set((taskIds ?? []).filter((id) => typeof id === "string" && id !== ""))];
      if (ids.length === 0) return new Map();
      const marks = ids.map(() => "?").join(", ");
      const rows = db
        .prepare(
          `SELECT source_task_id AS source, target_task_id AS target
             FROM task_relations
            WHERE relation_type = 'parent' AND target_task_id IN (${marks})`,
        )
        .all(...ids);
      return new Map(rows.map((row) => [row.target, row.source]));
    },

    /** @param {string} [projectId] all `parent` edges (for the pure validators) */
    listParentEdges(projectId) {
      const sql =
        projectId === undefined
          ? "SELECT * FROM task_relations WHERE relation_type = 'parent' ORDER BY id"
          : `SELECT r.* FROM task_relations r JOIN tasks t ON t.id = r.source_task_id
             WHERE r.relation_type = 'parent' AND t.project_id = ? ORDER BY r.id`;
      const rows = projectId === undefined ? db.prepare(sql).all() : db.prepare(sql).all(projectId);
      return rows.map(relationFromRow).map(({ source, target }) => ({ source, target }));
    },

    /**
     * Every `blocks` edge, as `{source, target}` pairs (source = the blocker).
     *
     * The dependency graph is a DAG — `README.md` §3 says so and a cycle is a
     * scheduling deadlock — and this is the read the pure cycle check walks
     * (`domain/relation.mjs#wouldCreateBlockCycle`). It is deliberately the whole
     * table rather than a per-task read: a cycle is a property of the graph, so
     * the check needs the graph, exactly as `listParentEdges` does for the parent
     * one.
     */
    listBlockEdges() {
      return db
        .prepare("SELECT * FROM task_relations WHERE relation_type = 'blocks' ORDER BY id")
        .all()
        .map(relationFromRow)
        .map(({ source, target }) => ({ source, target }));
    },

    /**
     * The `blocks` predecessors of one card that are not `done` yet.
     *
     * `openEdgeCounts` answers "how many" for a whole page; this answers "which"
     * for one card, which is what a refusal has to name. Same direction: the
     * edge's *source* blocks its *target*.
     *
     * @param {string} taskId
     * @returns {{id: string, identifier: string, status: string}[]}
     */
    listOpenBlockers(taskId) {
      return db
        .prepare(
          `SELECT src.id, src.identifier, src.status
             FROM task_relations r
             JOIN tasks src ON src.id = r.source_task_id
            WHERE r.relation_type = 'blocks'
              AND r.target_task_id = ?
              AND src.status <> 'done'
            ORDER BY src.created_at ASC, src.identifier ASC`,
        )
        .all(taskId)
        .map((row) => ({ id: row.id, identifier: row.identifier, status: row.status }));
    },

    /**
     * Non-terminal cards directly blocked by `taskId` (`source = taskId`).
     *
     * Mirrors `listOpenBlockers`: when `taskId` moves to `canceled`, these
     * dependents remain permanently withheld until the `blocks` edge is
     * removed, `taskId` is reopened, or the dependent itself is canceled.
     *
     * @param {string} taskId
     * @returns {{relationId: number, id: string, identifier: string, status: string}[]}
     */
    listOpenDependents(taskId) {
      return db
        .prepare(
          `SELECT r.id AS relation_id, dst.id, dst.identifier, dst.status
             FROM task_relations r
             JOIN tasks dst ON dst.id = r.target_task_id
            WHERE r.relation_type = 'blocks'
              AND r.source_task_id = ?
              AND dst.status NOT IN ('done', 'canceled')
            ORDER BY dst.created_at ASC, dst.identifier ASC`,
        )
        .all(taskId)
        .map((row) => ({
          relationId: Number(row.relation_id),
          id: String(row.id),
          identifier: String(row.identifier),
          status: String(row.status),
        }));
    },

    /**
     * Relation counts per task, for the board rollup.
     * @param {string} taskId
     */
    countByTask(taskId) {
      const row = db
        .prepare(
          `SELECT
             (SELECT COUNT(*) FROM task_relations WHERE relation_type = 'parent' AND source_task_id = ?) AS children,
             (SELECT COUNT(*) FROM task_relations WHERE relation_type = 'blocks' AND target_task_id = ?) AS blockers`,
        )
        .get(taskId, taskId);
      return { children: Number(row.children), blockers: Number(row.blockers) };
    },
  };
}
