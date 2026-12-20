/**
 * The actor dictionary — upsert and read.
 *
 * Since `0019` there is **one** table, `actors`, keyed by `UNIQUE(normalized_name)`.
 * `assignee`/`reporter` survive only as **roles** — the name of the `tasks`
 * column a task fills (`assignee_id` / `reporter_id`) — so both role names map to
 * the same table. The role a caller names still selects *which column the delete
 * guard and `refCount` check*, which is why the reference column is keyed by role
 * (kind) rather than by table: the table can no longer tell them apart.
 *
 * `remove` exists for the reference-protection trigger to be testable and is
 * deliberately *not* wired into any command: there is no management surface
 * (§4.4). Nothing else here is exported upward.
 */

import { DICTIONARY_KIND } from "../../../foundation/board-vocabulary.mjs";
import { DomainError, ERROR_CODE } from "../../../foundation/errors.mjs";
import { newId } from "../../../foundation/ids.mjs";
import { dictionaryEntryFromRow } from "../../domain/dictionary.mjs";
import { mapSqliteError } from "../sqlite-errors.mjs";

/**
 * name → table. Every role lives in `actors` now; the whitelist stays because the
 * table name cannot be a bound parameter and an unknown name must still be
 * refused rather than silently mapped. `actor`/`actors` name the role-less read —
 * the whole dictionary, which is what the merged `GET /api/v1/actors` asks for.
 */
export const DICTIONARY_TABLES = Object.freeze({
  actor: "actors",
  actors: "actors",
  assignee: "actors",
  reporter: "actors",
  assignees: "actors",
  reporters: "actors",
});

/**
 * An actor's kind, as the **registry read** reports it: aggregated from the
 * references that recorded one.
 *
 * `0023` took the kind off the actor row, because an actor is one row per person
 * and a kind is a fact about an act — one row cannot hold "worked from `claude`
 * on Tuesday, from `codex` on Friday". But a registry read still has to answer
 * "is this a person", which is what the agent roster, the sidebar and the
 * assignee pickers ask. So it is derived rather than stored:
 *
 *   * **the latest wins**, ordered by the reference's own timestamp —
 *     `claimed_at` for a claim (falling back to `updated_at`, since a claim made
 *     before `0023` back-fills no `claimed_at` of its own), `created_at` for a
 *     comment or a report, `updated_at` for a task's assignee/reporter;
 *   * ties break on the kind's own text, so the answer is deterministic rather
 *     than "whichever row the planner reached first";
 *   * **an actor nothing has ever named has no kind**: `NULL`, which is a real
 *     answer ("not recorded") and a different statement from `human`.
 *
 * This is a read-time derivation, not a stored copy: nothing to keep in step, and
 * nothing that goes stale the way the old `actors.kind` did.
 */
const AGGREGATED_KIND = `(
        SELECT ref.kind FROM (
          -- The union is wrapped in its own SELECT because SQLite will only order a
          -- compound select by its *result columns*: the tie-break below is an
          -- expression, so it needs a plain subquery to sort.
          SELECT * FROM (
            SELECT assignee_kind AS kind, updated_at AS ts FROM tasks
             WHERE assignee_id = a.id AND assignee_kind IS NOT NULL
            UNION ALL
            SELECT reporter_kind, updated_at FROM tasks
             WHERE reporter_id = a.id AND reporter_kind IS NOT NULL
            UNION ALL
            SELECT claimed_kind, MAX(COALESCE(claimed_at, ''), COALESCE(heartbeat_at, ''), COALESCE(updated_at, '')) FROM tasks
             WHERE claimed_by = a.id AND claimed_kind IS NOT NULL
            UNION ALL
            SELECT author_kind, created_at FROM comments WHERE author_id = a.id
            UNION ALL
            SELECT author_kind, created_at FROM task_reports WHERE author_id = a.id
          )
          -- On a tie -- one task records both an assignee and a creator, so the
          -- same updated_at -- 'human' wins. That is the repo's recorded prior
          -- ("a misread handle is the cheaper error") and the asymmetry is real:
          -- reading a person as an agent opens the agent-only affordances, where
          -- reading an agent as a person only costs a badge.
          -- Next, concrete agent platforms beat the generic 'agent' routing marker
          -- (ADR 0052) so an active claim's platform is not shadowed by assignee_kind='agent'.
          ORDER BY ts DESC, (kind = 'human') DESC, CASE kind WHEN 'agent' THEN 1 ELSE 0 END ASC, kind ASC
          LIMIT 1
        ) AS ref
      ) AS kind`;

/** @param {unknown} kind */
export function dictionaryTable(kind) {
  const table = DICTIONARY_TABLES[/** @type {string} */ (kind)];
  if (table === undefined) {
    throw new DomainError(ERROR_CODE.VALIDATION_FAILED, {
      message: `unknown dictionary kind ${JSON.stringify(kind)}`,
      details: {
        field: "kind",
        received: kind,
        allowed: [DICTIONARY_KIND.ASSIGNEE, DICTIONARY_KIND.REPORTER, "actor"],
      },
    });
  }
  return table;
}

/**
 * Which `tasks` column references this **role** (kind). Keyed by role, not by
 * table, because one table now answers both columns — `actors` cannot say which
 * of `assignee_id` / `reporter_id` to look at.
 */
const REFERENCE_COLUMN = { assignee: "assignee_id", reporter: "reporter_id", assignees: "assignee_id", reporters: "reporter_id" };

/** @param {import('node:sqlite').DatabaseSync} db */
export function createDictionaryRepository(db) {
  return {
    /**
     * Insert-or-touch. The same normalised name never creates a second row, and
     * a repeat visit only moves `last_seen_at`/`use_count` — the display name
     * the dictionary already agreed on is kept.
     *
     * `kind` is the **role** (assignee vs reporter) and only decides which
     * `tasks` column a later `refCount`/delete-guard reads. The row itself is one
     * per `normalized_name`, whichever role asked for it — so a repeat visit
     * through the *other* role touches the same row rather than creating a twin.
     *
     * **The row holds no actor kind** (since `0023`): a kind describes an act, and
     * this table is one row per person. The caller records the kind on the
     * reference it is making — `tasks.assignee_kind`, `comments.author_kind`, …
     *
     * @param {{kind: "assignee"|"reporter", normalizedName: string, displayName: string, now: string, id?: string}} input
     * @returns {{action: "created"|"reused", entry: object}}
     */
    upsert(input) {
      const table = dictionaryTable(input.kind);
      const id = input.id ?? newId();
      try {
        const existing = db
          .prepare(`SELECT * FROM ${table} WHERE normalized_name = ?`)
          .get(input.normalizedName);

        if (existing === undefined) {
          db.prepare(
            `INSERT INTO ${table}(id, display_name, normalized_name, first_seen_at, last_seen_at, use_count)
             VALUES (?, ?, ?, ?, ?, 1)`,
          ).run(id, input.displayName, input.normalizedName, input.now, input.now);
          return {
            action: "created",
            entry: dictionaryEntryFromRow(db.prepare(`SELECT * FROM ${table} WHERE id = ?`).get(id)),
          };
        }

        db.prepare(
          `UPDATE ${table} SET last_seen_at = ?, use_count = use_count + 1 WHERE id = ?`,
        ).run(input.now, existing.id);
        return {
          action: "reused",
          entry: dictionaryEntryFromRow(db.prepare(`SELECT * FROM ${table} WHERE id = ?`).get(existing.id)),
        };
      } catch (err) {
        throw mapSqliteError(err, { op: "dictionary.upsert", table });
      }
    },

    /** @param {"assignee"|"reporter"} kind @param {string} id */
    getById(kind, id) {
      const table = dictionaryTable(kind);
      return dictionaryEntryFromRow(db.prepare(`SELECT * FROM ${table} WHERE id = ?`).get(id));
    },

    /**
     * Substring search, for autocomplete (§4.4).
     *
     * The name defaults to the role-less read (`"actor"`): since both roles are
     * one table, the query is the same whichever name is given, and the merged
     * `GET /api/v1/actors` asks for the whole dictionary.
     *
     * @param {"assignee"|"reporter"|"actor"} [kind]
     * @param {{q?: string, limit?: number}} [options]
     */
    search(kind = "actor", options = {}) {
      const table = dictionaryTable(kind);
      const q = typeof options.q === "string" ? options.q.trim().toLowerCase() : "";
      const limit = Number.isInteger(options.limit) ? options.limit : 20;
      // The registry read is the one place that asks "is this actor a person",
      // and since `0023` the row cannot answer: a kind describes an *act*, and
      // this table is one row per person. So it is aggregated from the references
      // that recorded one — see `AGGREGATED_KIND`.
      const sql = q === ""
        ? `SELECT a.*, ${AGGREGATED_KIND} FROM ${table} AS a ORDER BY use_count DESC, display_name ASC LIMIT ?`
        : `SELECT a.*, ${AGGREGATED_KIND} FROM ${table} AS a WHERE normalized_name LIKE ? OR display_name LIKE ? ORDER BY use_count DESC, display_name ASC LIMIT ?`;
      const rows = q === ""
        ? db.prepare(sql).all(limit)
        : db.prepare(sql).all(`%${q}%`, `%${options.q.trim()}%`, limit);
      return rows.map(dictionaryEntryFromRow);
    },

    /**
     * Every entry — what the resolver matches against. Role-agnostic (see
     * `search`): one table, one list.
     * @param {"assignee"|"reporter"|"actor"} [kind]
     */
    list(kind = "actor") {
      const table = dictionaryTable(kind);
      return db.prepare(`SELECT * FROM ${table} ORDER BY display_name ASC`).all().map(dictionaryEntryFromRow);
    },

    /**
     * How many tasks point at this entry (0 means it is safe to delete).
     * @param {"assignee"|"reporter"} kind @param {string} id
     */
    refCount(kind, id) {
      dictionaryTable(kind); // validate the role, then read its column
      const column = REFERENCE_COLUMN[kind];
      return Number(db.prepare(`SELECT COUNT(*) AS n FROM tasks WHERE ${column} = ?`).get(id).n);
    },

    /**
     * Delete an entry. Refused by the database while a task references it
     * (`tr_dict_actors_delete` → DICTIONARY_ENTRY_IN_USE). Not exposed as a command.
     * @param {"assignee"|"reporter"} kind @param {string} id
     */
    remove(kind, id) {
      const table = dictionaryTable(kind);
      try {
        return Number(db.prepare(`DELETE FROM ${table} WHERE id = ?`).run(id).changes) === 1;
      } catch (err) {
        throw mapSqliteError(err, { op: "dictionary.remove", table });
      }
    },
  };
}
