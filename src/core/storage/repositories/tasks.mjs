/**
 * Tasks — reads, and every write as a compare-and-swap.
 *
 * There is no `save(task)`: a blind write would race. Every mutation states the
 * version it expects, and a 0-row result is turned into the *reason* it lost
 * (version conflict vs. claim lost vs. gone) by re-reading inside the same
 * transaction. That is I1/I3/D4 in one place.
 *
 * **Internal contract** (R3). These methods are the storage half of a use-case,
 * not a public API: the domain decision that says *whether* a write is allowed
 * lives in `src/core/domain/**`, the audit row that records it lives in
 * `src/core/commands/**`, and a caller that invokes a `*Cas` directly gets the
 * CAS without either. So nothing outside `src/core` may import this module —
 * `src/cli/**` and `src/server/**` reach writes through `board.commands`, the
 * layer that wraps them in one transaction with their domain checks and their
 * activity row — and the `*Cas` methods are called only from
 * `src/core/commands/**`. Both directions are asserted, not documented:
 * `test/concurrency/repository-boundary.test.mjs`.
 */

import { DomainError, ERROR_CODE } from "../../../foundation/errors.mjs";
import { ACCEPTANCE_MODE, PROJECT_STATUS } from "../../../foundation/board-vocabulary.mjs";
import {
  HEARTBEAT_FRESH_MS,
  HEARTBEAT_WAITING_META_KEY,
  HEARTBEAT_WAITING_REASON_META_KEY,
  HEARTBEAT_WAITING_SINCE_META_KEY,
  HUMAN_KIND,
  TASK_LIST_DEFAULT_LIMIT,
} from "../../../foundation/constants.mjs";
import { holderLabel, isUnownedContainer } from "../../domain/claim.mjs";
import { TERMINAL_STATUSES, holdsClaim } from "../../domain/status.mjs";
import { STATUS } from "../../domain/enums.mjs";
import { TASK_COLUMNS, taskFromRow, taskToRow } from "../../domain/task.mjs";
import { mapSqliteError } from "../sqlite-errors.mjs";
import { transaction } from "../unit-of-work.mjs";

/** Columns a caller may patch through `updateCas` (camelCase). */
const HEARTBEAT_WAITING_META_KEYS = Object.freeze([
  HEARTBEAT_WAITING_META_KEY,
  HEARTBEAT_WAITING_SINCE_META_KEY,
  HEARTBEAT_WAITING_REASON_META_KEY,
]);

/**
 * Remove the three explicit hold-while-waiting markers from a metadata object
 * (TP-0862). Returns `{ stripped: false }` when none were present so normal
 * cards pay no extra `meta_json` write.
 *
 * @param {unknown} rawMeta
 * @returns {{stripped: boolean, next: object}}
 */
function stripHeartbeatWaitingMeta(rawMeta) {
  let obj = null;
  if (typeof rawMeta === "string" && rawMeta.trim() !== "") {
    try {
      const parsed = JSON.parse(rawMeta);
      if (parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)) obj = parsed;
    } catch {
      obj = null;
    }
  } else if (rawMeta !== null && typeof rawMeta === "object" && !Array.isArray(rawMeta)) {
    obj = rawMeta;
  }
  if (obj === null) return { stripped: false, next: {} };
  const hasAny = HEARTBEAT_WAITING_META_KEYS.some((key) => Object.hasOwn(obj, key));
  if (!hasAny) return { stripped: false, next: obj };
  const next = { ...obj };
  for (const key of HEARTBEAT_WAITING_META_KEYS) delete next[key];
  return { stripped: true, next };
}

const PATCHABLE = [
  "title",
  "description",
  "priority",
  "kind",
  "labels",
  "sortOrder",
  "assigneeId",
  // 0023 — the kind travelling with each reference. A caller that patches the
  // reference patches the kind in the same write, because the two are one fact:
  // an assignment whose kind stayed behind would name a person the card is no
  // longer about.
  "assigneeKind",
  "reporterId",
  "reporterKind",
  "agentSession",
  "threadId",
  "threadSource",
  "sourceHash",
  "meta",
  // 0016 — carried onto the row by a re-import (`md/import.mjs#patchFrom`), so
  // a card whose reason changed is corrected rather than silently skipped.
  "blockedReason",
  // ADR 0027 — the evolution brief. The command layer builds the next object;
  // the repository maps it to `evolution_json` like every other JSON column.
  "evolution",
];

const SELECT_LIST = TASK_COLUMNS.join(", ");

/** @param {import('node:sqlite').DatabaseSync} db */
export function createTasksRepository(db) {
  const selectById = db.prepare(`SELECT ${SELECT_LIST} FROM tasks WHERE id = ?`);
  const selectByIdentifier = db.prepare(
    `SELECT ${SELECT_LIST} FROM tasks WHERE project_id = ? AND identifier = ?`,
  );
  // The idempotency guard's read. Mirrors the partial index's predicate exactly
  // (non-terminal only) so a key released by `done`/`canceled` is not reused
  // here — the same rule in two places, deliberately (0009_task_idem.sql).
  const selectByIdemActive = db.prepare(
    `SELECT ${SELECT_LIST} FROM tasks
      WHERE idem = ? AND status NOT IN ('done','canceled')
      ORDER BY created_at ASC LIMIT 1`,
  );
  // 0025 — the review cards of one original. `review_of_id` is an internal id,
  // so this read never depends on how a caller spells a reference.
  const selectReviewsOf = db.prepare(
    `SELECT ${SELECT_LIST} FROM tasks WHERE review_of_id = ? ORDER BY created_at ASC, identifier ASC`,
  );
  const selectReviewCardsByProject = db.prepare(
    `SELECT ${SELECT_LIST} FROM tasks
      WHERE review_of_id IS NOT NULL AND project_id = ?
      ORDER BY created_at ASC, identifier ASC`,
  );
  const selectReviewCards = db.prepare(
    `SELECT ${SELECT_LIST} FROM tasks
      WHERE review_of_id IS NOT NULL
      ORDER BY created_at ASC, identifier ASC`,
  );
  // The workflow tick's decision snapshot. It must be complete, so it is not
  // capped like a lane read; the predicate instead keeps it bounded by live
  // work, never by board history:
  //
  //   * every non-terminal card — those are what the decisions act on;
  //   * every review of a live original, whatever its status — dispatch and
  //     auto-accept must be able to prove this round already has a review;
  //   * the original of a live review — a review whose original was canceled
  //     is cleanup the planner decides from both rows;
  //   * every child of a live container (`epic` or `evolution`) — a
  //     container's rollup must describe all of its children, including the
  //     done ones.
  //
  // Archived rows stay out, exactly as `list` keeps them out — with two
  // exceptions, both resolution cards, archived or not:
  //
  //   * every resolution card of a live original. The landing attempt counter
  //     is history, so the done attempts are what make the next one `a2`;
  //     dropping an archived one resets the count and reuses a finished
  //     attempt's idem/target (TP-0221).
  //   * every card a live review names through `meta.landing_resolution_ref`
  //     (TP-0271) — the reverse of the edge above. The delta review audits its
  //     resolution by meta, so when the original went terminal first, the
  //     resolution card is exactly the one the planner must still read. Without
  //     it the card is outside the snapshot and `planReviewOutcomes` sees an
  //     absent resolution; the row is terminal, so this changes the ledger, not
  //     the action.
  //
  // A resolution card of a terminal original that no live review names is never
  // planned again, so its archived history stays out. The terminal pair mirrors
  // the idempotency read above and the domain's status set.
  const selectWorkflowSnapshot = db.prepare(`SELECT ${SELECT_LIST} FROM tasks
    WHERE (
        archived_at IS NULL
        AND (
          status NOT IN ('done', 'canceled')
          OR review_of_id IN (
            SELECT id FROM tasks
             WHERE archived_at IS NULL AND status NOT IN ('done', 'canceled')
          )
          OR id IN (
            SELECT review_of_id FROM tasks
             WHERE archived_at IS NULL AND review_of_id IS NOT NULL
               AND status NOT IN ('done', 'canceled')
          )
          OR id IN (
            SELECT rel.target_task_id FROM task_relations rel
              JOIN tasks parent ON parent.id = rel.source_task_id
             WHERE rel.relation_type = 'parent'
               AND parent.kind IN ('epic', 'evolution')
               AND parent.archived_at IS NULL
               AND parent.status NOT IN ('done', 'canceled')
          )
        )
      )
      OR (
        json_valid(meta_json)
        AND trim(CAST(json_extract(meta_json, '$.landing_resolution_of') AS TEXT)) IN (
          SELECT identifier FROM tasks
           WHERE archived_at IS NULL AND status NOT IN ('done', 'canceled')
        )
      )
      OR identifier IN (
        SELECT trim(CAST(json_extract(r.meta_json, '$.landing_resolution_ref') AS TEXT))
          FROM tasks r
         WHERE r.archived_at IS NULL
           AND r.review_of_id IS NOT NULL
           AND r.status NOT IN ('done', 'canceled')
           AND json_valid(r.meta_json)
           AND trim(CAST(json_extract(r.meta_json, '$.landing_resolution_ref') AS TEXT)) <> ''
      )
    ORDER BY sort_order ASC, created_at ASC, project_id ASC, identifier ASC`);

  // The SLA read's snapshot (`commands/sla.mjs`). Every row here is one a
  // detector can decide, or one that can *close* a negative predicate — and a
  // capped page cannot prove an absence, so this read is not capped. The
  // predicate bounds it by what the rules need, never by board history:
  //
  //   * every non-terminal card — the per-card rows' triggers, and the only
  //     cards whose trail the pass reads (`trailReadCandidates` skips terminal);
  //   * every review card, whatever its status — "this round has no review" is
  //     decidable only when a done review is visible too (a done review still
  //     proves the round was reviewed);
  //   * every bug-labelled card, whatever its status — a done fix card still
  //     closes the defect wait. `(^|:)bug$` is matched exactly in JS; the SQL
  //     LIKE is a deliberate superset (it also matches "debug"), and the
  //     detector's own `hasBugLabel` narrows it;
  //   * terminal cards inside the leader lookback window (`since`) — the
  //     leader clock's created/done events. An older event can only lower
  //     `leader_stalled`'s confidence, but dropping an in-window one would
  //     report a leader who just accepted a card as stalled;
  //   * the `meta.depends_on` targets a live card names — the `deps_satisfied`
  //     hint on a `blocked` card reads the dependency's terminal status, so the
  //     ref must be in the set whatever its age (a hint never suppresses the
  //     wait, but the read must not silently lose it). The string form
  //     (`dependsOnOf` accepts one) holds identifiers, so it is matched by
  //     substring on the identifier — its written form; the array form, which
  //     may also hold an id, is matched exactly.
  //
  // `since === null` is an unreadable clock: the window opens to the whole
  // board rather than narrowing, because an unreadable clock must never be
  // able to suppress a row. Archived rows stay out, as every board read keeps
  // them out.
  const selectSlaSnapshot = db.prepare(`SELECT ${SELECT_LIST} FROM tasks
    WHERE archived_at IS NULL
      AND (
        status NOT IN ('done', 'canceled')
        OR review_of_id IS NOT NULL
        OR (json_valid(meta_json) AND json_extract(meta_json, '$.review_of') IS NOT NULL)
        OR (json_valid(tasks.labels)
            AND EXISTS (SELECT 1 FROM json_each(tasks.labels)
                         WHERE lower(json_each.value) LIKE '%bug'))
        OR ? IS NULL
        OR created_at >= ?
        OR status_changed_at >= ?
        OR EXISTS (
          SELECT 1 FROM tasks blocker
           WHERE blocker.archived_at IS NULL
             AND blocker.status NOT IN ('done', 'canceled')
             AND json_valid(blocker.meta_json)
             AND instr(blocker.meta_json, 'depends_on') > 0
             AND (
               EXISTS (SELECT 1 FROM json_each(blocker.meta_json, '$.depends_on') dep
                        WHERE dep.value = tasks.identifier OR dep.value = tasks.id)
               OR (json_type(blocker.meta_json, '$.depends_on') = 'text'
                   AND instr(json_extract(blocker.meta_json, '$.depends_on'), tasks.identifier) > 0)
             )
        )
      )
    ORDER BY sort_order ASC, created_at ASC, project_id ASC, identifier ASC`);

  /** Identifier across projects — an ambiguous one is refused, never guessed. */
  const findAnyByIdentifier = (identifier) => {
    const rows = db
      .prepare(`SELECT ${SELECT_LIST} FROM tasks WHERE identifier = ? ORDER BY created_at ASC, project_id ASC LIMIT 2`)
      .all(identifier);
    if (rows.length > 1) {
      throw new DomainError(ERROR_CODE.VALIDATION_FAILED, {
        message: `identifier ${identifier} exists in more than one project — pass the project id`,
        details: { identifier, candidates: rows.length },
      });
    }
    return taskFromRow(rows[0]);
  };

  /** @param {string} ref a row id or an identifier */
  const byAnyRef = (ref) => taskFromRow(selectById.get(ref)) ?? findAnyByIdentifier(ref);

  /** @param {string} id */
  const requireTask = (id) => {
    const task = taskFromRow(selectById.get(id));
    if (task === null) {
      throw new DomainError(ERROR_CODE.NOT_FOUND, { message: `no task ${id}`, details: { taskId: id } });
    }
    return task;
  };

  return {
    /** @param {object} task a Task DTO */
    insert(task) {
      const row = taskToRow(task);
      try {
        db.prepare(
          `INSERT INTO tasks(${TASK_COLUMNS.join(", ")})
           VALUES (${TASK_COLUMNS.map(() => "?").join(", ")})`,
        ).run(...TASK_COLUMNS.map((column) => row[column] ?? null));
      } catch (err) {
        throw mapSqliteError(err, { op: "tasks.insert", table: "tasks" });
      }
      return requireTask(task.id);
    },

    get(id) {
      return taskFromRow(selectById.get(id));
    },

    /**
     * A card by either spelling a caller has: its row id, or its identifier.
     *
     * `PROJ-0007` and a UUID are the two things a CLI argument or a URL segment
     * can carry, and no caller should have to ask which one it was handed. A
     * miss is `null`; `requireAnyRef` is the throwing half.
     *
     * @param {string} ref
     */
    getByAnyRef(ref) {
      return byAnyRef(ref);
    },

    /**
     * `getByAnyRef`, refusing a miss with the one `NOT_FOUND` shape every
     * id-or-identifier caller shares.
     *
     * @param {string} ref
     */
    requireAnyRef(ref) {
      const task = byAnyRef(ref);
      if (task === null) {
        throw new DomainError(ERROR_CODE.NOT_FOUND, { message: `no task ${ref}`, details: { taskRef: ref } });
      }
      return task;
    },

    getByIdentifier(projectId, identifier) {
      return taskFromRow(selectByIdentifier.get(projectId, identifier));
    },

    /**
     * The readable review target of each named card, batched.
     *
     * A review card carries `review_of_id` (authority) and a `meta.review_of`
     * mirror. The board now pages by status, so reading the target out of the
     * loaded cards would lose it whenever the reviewed card sits in a column
     * whose page is not loaded. This is one join for the page: the review row's
     * id keys the target's `{id, identifier, title, status}`.
     *
     * A non-review card and a review whose target row is gone simply have no
     * entry, so a caller defaults to `null`.
     *
     * @param {string[]} taskIds
     * @returns {Map<string, {id: string, identifier: string, title: string, status: string}>}
     */
    reviewTargetsOf(taskIds) {
      const ids = [...new Set((taskIds ?? []).filter((id) => typeof id === "string" && id !== ""))];
      if (ids.length === 0) return new Map();
      const marks = ids.map(() => "?").join(", ");
      const rows = db
        .prepare(
          `SELECT reviewer.id AS review_id,
                  target.id AS id, target.identifier AS identifier,
                  target.title AS title, target.status AS status
             FROM tasks reviewer
             JOIN tasks target ON target.id = reviewer.review_of_id
            WHERE reviewer.id IN (${marks})`,
        )
        .all(...ids);
      return new Map(
        rows.map((row) => [
          row.review_id,
          {
            id: String(row.id),
            identifier: String(row.identifier),
            title: String(row.title),
            status: String(row.status),
          },
        ]),
      );
    },

    /**
     * The non-terminal task holding `idem`, or `null`. This is the read half of
     * the creation guard; the partial unique index is the write half, and the
     * two must agree on "non-terminal only".
     * @param {string} idem
     */
    findByIdemActive(idem) {
      return taskFromRow(selectByIdemActive.get(idem));
    },

    /**
     * Identifier across projects — what an agent has in hand when it types
     * `taskctl issue get PROJ-0007`. Identifiers are only unique per project, so
     * an ambiguous one is refused rather than guessed.
     * @param {string} identifier
     */
    findByIdentifierAnyProject(identifier) {
      return findAnyByIdentifier(identifier);
    },

    /**
     * The cards that audit `originalId` (0025's structural read).
     * @param {string} originalId
     */
    listReviewsOf(originalId) {
      return selectReviewsOf.all(originalId).map(taskFromRow);
    },

    /**
     * Every review card — optionally one project's. Used by the read surfaces
     * that need the whole marker set (the board's waiting projection does its
     * own derivation client-side; this is for server/tests).
     * @param {string} [projectId]
     */
    listReviewCards(projectId) {
      return (projectId === undefined ? selectReviewCards : selectReviewCardsByProject)
        .all(...(projectId === undefined ? [] : [projectId]))
        .map(taskFromRow);
    },

    /** Either id or identifier — whichever the caller has. */
    resolve(projectId, idOrIdentifier) {
      return (
        taskFromRow(selectById.get(idOrIdentifier)) ??
        taskFromRow(selectByIdentifier.get(projectId, idOrIdentifier))
      );
    },

    /**
     * The board read.
     *
     * `assigneeId` accepts an array as well as a value, and `unassignedOnly`
     * selects the open pool — both exist so a caller can push a whole *scope*
     * into SQL instead of filtering a page in JS (R16: the candidate read used to
     * do `list({status:"todo"})` — capped at 200 — and only then filter by
     * assignee, i.e. truncate-before-filter).
     *
     * `limit: null` asks for **no `LIMIT` clause at all**. It is the honest way to
     * say "I need the whole scoped set", which is what an order computed in JS
     * needs before it paginates: sorting a page and slicing it is how you get a
     * beautifully ordered wrong page.
     *
     * `reviewOfId` is the structural half of 0025's review marker: the cards
     * whose `review_of_id` points at that row (the review cards, not the card
     * being reviewed). The partial index `ix_tasks_review_of` serves it.
     *
     * `parentId`, `labels`, `target` and `metaEquals` are the CLI's `issue list`
     * filters, pushed here (never read into JS and filtered there) so they hold
     * under `LIMIT`/`OFFSET` as well. `labels` matches the **exact display name**
     * stored in the JSON column; `target` reads `meta.target`; `metaEquals` is a
     * list of `{key, value}` compared as text. `json_valid` guards a meta column
     * that a hand-edited row left malformed, so the read degrades to no match
     * rather than raising.
     *
     * `priority`, `q` and `assigneeKind` are the web list's server-side filters
     * (TP-0094). `q` is an exact case-insensitive substring over identifier,
     * title and labels — `instr`, not `LIKE`, so a `%` the caller typed is a
     * literal. `assigneeKind` is the board's two-valued category, not the stored
     * column: an unassigned card is neither side, `human` is the reserved value,
     * and every other kind (a platform such as `claude`) is an agent.
     *
     * `kind` is the stored card type (ADR 0014), read literally.
     *
     * @param {{projectId?: string, kind?: string, status?: string|string[], activeOnly?: boolean, identifier?: string|string[], assigneeId?: string|string[], assigneeKind?: "human"|"agent", unassignedOnly?: boolean, priority?: string, q?: string, reviewOfId?: string, parentId?: string, labels?: string[], target?: string, metaEquals?: {key: string, value: string}[], includeArchived?: boolean, limit?: number|null, offset?: number}} [filter]
     */
    list(filter = {}) {
      const clauses = [];
      const values = [];
      if (filter.projectId !== undefined) {
        clauses.push("project_id = ?");
        values.push(filter.projectId);
      }
      if (filter.activeProjectOnly === true) {
        clauses.push("project_id IN (SELECT id FROM projects WHERE status = ?)");
        values.push(PROJECT_STATUS.ACTIVE);
      }
      // `kind` is the stored card type (ADR 0014): the list filter reads it
      // literally, and the container reconciler uses the same filter for its
      // non-terminal epic scope (commands/rollup.mjs).
      if (filter.kind !== undefined) {
        clauses.push("kind = ?");
        values.push(filter.kind);
      }
      if (filter.status !== undefined) {
        const statuses = Array.isArray(filter.status) ? filter.status : [filter.status];
        clauses.push(`status IN (${statuses.map(() => "?").join(", ")})`);
        values.push(...statuses);
      }
      // `activeOnly` is the non-terminal scope, not a second spelling of
      // `status`: the terminal pair is one fact ({@link TERMINAL_STATUSES}) and a
      // caller asking for "the live half" must not enumerate the statuses that
      // exist today. It composes with `status`, so the two are AND-ed.
      if (filter.activeOnly === true) {
        clauses.push(`status NOT IN (${TERMINAL_STATUSES.map(() => "?").join(", ")})`);
        values.push(...TERMINAL_STATUSES);
      }
      // `identifier` (a list) is the batched read of refs a caller already holds
      // — the loop's own files name cards by identifier, and asking for each one
      // separately would be one board call per local row.
      if (filter.identifier !== undefined) {
        const identifiers = Array.isArray(filter.identifier) ? filter.identifier : [filter.identifier];
        if (identifiers.length === 0) {
          clauses.push("1 = 0");
        } else {
          clauses.push(`identifier IN (${identifiers.map(() => "?").join(", ")})`);
          values.push(...identifiers);
        }
      }
      if (filter.priority !== undefined) {
        clauses.push("priority = ?");
        values.push(filter.priority);
      }
      // Exact, case-insensitive substring over the three searchable fields. The
      // client used to join identifier + title + labels and search the join; the
      // only difference here is that a phrase spanning two fields no longer
      // matches (recorded in the card's plan).
      if (filter.q !== undefined) {
        clauses.push(
          `(instr(lower(identifier), lower(?)) > 0
            OR instr(lower(title), lower(?)) > 0
            OR EXISTS (SELECT 1 FROM json_each(tasks.labels)
                        WHERE instr(lower(json_each.value), lower(?)) > 0))`,
        );
        values.push(filter.q, filter.q, filter.q);
      }
      if (filter.assigneeKind !== undefined) {
        // The board's `kindLabel` category (`web/src/lib/actor-kind.js`): an
        // unassigned card belongs to neither side; `human` is the one reserved
        // value; a platform kind is an agent.
        clauses.push("(assignee_id IS NOT NULL AND assignee_id <> '')");
        if (filter.assigneeKind === HUMAN_KIND) {
          clauses.push("(assignee_kind IS NULL OR assignee_kind = '' OR assignee_kind = 'human')");
        } else {
          clauses.push("assignee_kind IS NOT NULL AND assignee_kind <> '' AND assignee_kind <> 'human'");
        }
      }
      if (filter.assigneeId !== undefined) {
        const ids = Array.isArray(filter.assigneeId) ? filter.assigneeId : [filter.assigneeId];
        if (ids.length === 0) {
          clauses.push("1 = 0");
        } else {
          clauses.push(`assignee_id IN (${ids.map(() => "?").join(", ")})`);
          values.push(...ids);
        }
      }
      if (filter.unassignedOnly === true) {
        clauses.push("(assignee_id IS NULL OR assignee_id = '')");
      }
      if (filter.reviewOfId !== undefined) {
        clauses.push("review_of_id = ?");
        values.push(filter.reviewOfId);
      }
      // `--parent`: the parent edge points from the parent (source) at the child
      // (target) — `repositories/relations.mjs` normalises it that way.
      if (filter.parentId !== undefined) {
        clauses.push(
          `EXISTS (SELECT 1 FROM task_relations r
                    WHERE r.relation_type = 'parent'
                      AND r.target_task_id = tasks.id
                      AND r.source_task_id = ?)`,
        );
        values.push(filter.parentId);
      }
      // `tasks.labels` is a JSON array of display names (`domain/task.mjs`), not
      // a join table; each requested label is one more AND-ed EXISTS.
      for (const label of filter.labels ?? []) {
        clauses.push("EXISTS (SELECT 1 FROM json_each(tasks.labels) WHERE json_each.value = ?)");
        values.push(label);
      }
      // `target` lives in the card's opaque meta (`meta.target`), so it is read
      // out of the JSON column and compared as text — a card that wrote it as a
      // number still matches the string the caller typed.
      if (filter.target !== undefined) {
        clauses.push(`json_valid(tasks.meta_json) AND CAST(json_extract(tasks.meta_json, '$.target') AS TEXT) = ?`);
        values.push(filter.target);
      }
      // `--meta k=v`, repeated; every pair must hold (AND). The path is a bound
      // parameter, never interpolated — the caller's key whitelist keeps it a
      // well-formed top-level path.
      for (const { key, value } of filter.metaEquals ?? []) {
        clauses.push("json_valid(tasks.meta_json) AND CAST(json_extract(tasks.meta_json, ?) AS TEXT) = ?");
        values.push(`$."${key}"`, value);
      }
      if (!filter.includeArchived) clauses.push("archived_at IS NULL");

      const unbounded = filter.limit === null;
      const limit = Number.isInteger(filter.limit) ? filter.limit : TASK_LIST_DEFAULT_LIMIT;
      const offset = Number.isInteger(filter.offset) ? filter.offset : 0;
      const sql = `SELECT ${SELECT_LIST} FROM tasks
                   ${clauses.length > 0 ? `WHERE ${clauses.join(" AND ")}` : ""}
                   -- Deterministic: two tasks created in the same millisecond
                   -- must not come back in a random order (exports depend on it).
                   ORDER BY sort_order ASC, created_at ASC, project_id ASC, identifier ASC
                   ${unbounded ? "" : "LIMIT ? OFFSET ?"}`;
      return (unbounded ? db.prepare(sql).all(...values) : db.prepare(sql).all(...values, limit, offset)).map(
        taskFromRow,
      );
    },

    /**
     * The workflow tick's decision snapshot: every card its decisions can act
     * on, and nothing else. **Not capped** — a capped snapshot cannot prove
     * "this round has no open review", which is the proof dispatch and
     * auto-accept rest on. The predicate bounds it by live work instead of
     * board history (see `selectWorkflowSnapshot`).
     *
     * @returns {object[]} the Task DTOs the workflow decisions read
     */
    listWorkflowSnapshot() {
      return selectWorkflowSnapshot.all().map(taskFromRow);
    },

    /**
     * The SLA patrol's board snapshot: live work, every card that can close a
     * negative predicate, and the leader clock's recent history. **Not
     * capped** — a capped page cannot prove "no fix card" or "no review card",
     * which is what the rows rest on (see `selectSlaSnapshot`).
     *
     * @param {{since?: string|null}} [input] the leader lookback cutoff;
     *   `null` means the clock was unreadable and no window applies
     * @returns {object[]} the Task DTOs the SLA pass reads
     */
    listSlaSnapshot(input = {}) {
      const since = typeof input.since === "string" && input.since !== "" ? input.since : null;
      return selectSlaSnapshot.all(since, since, since).map(taskFromRow);
    },

    /**
     * Patch a task if it is still at `ifVersion`.
     *
     * @param {{id: string, ifVersion?: number, patch: object, now: string}} input
     * @returns {object} the updated Task DTO
     */
    updateCas(input) {
      const { id, ifVersion, patch, now } = input;
      const unknown = Object.keys(patch).filter((field) => !PATCHABLE.includes(field));
      if (unknown.length > 0) {
        throw new DomainError(ERROR_CODE.VALIDATION_FAILED, {
          message: `not patchable: ${unknown.join(", ")}`,
          details: { fields: unknown, allowed: PATCHABLE },
        });
      }

      return transaction(
        db,
        () => {
          const row = taskToRow(patch, Object.keys(patch));
          const sets = Object.keys(row).map((column) => `${column} = ?`);
          const values = Object.values(row);
          sets.push("version = version + 1", "updated_at = ?");
          values.push(now);

          const where = ["id = ?"];
          const whereValues = [id];
          if (ifVersion !== undefined) {
            where.push("version = ?");
            whereValues.push(ifVersion);
          }

          let info;
          try {
            info = db.prepare(`UPDATE tasks SET ${sets.join(", ")} WHERE ${where.join(" AND ")}`).run(...values, ...whereValues);
          } catch (err) {
            throw mapSqliteError(err, { op: "tasks.updateCas", table: "tasks" });
          }
          if (Number(info.changes) === 0) throw lostUpdate(db, id, ifVersion);
          return requireTask(id);
        },
        { op: "tasks.updateCas" },
      );
    },

    /**
     * Rewrite the single acceptance decision (0038). Kept out of `PATCHABLE`
     * on purpose: the generic update path must not be able to change an
     * acceptance-relevant decision without the command layer's audit
     * (`acceptance_override`).
     *
     * @param {{id: string, value: "off"|"auto"|"human", ifVersion?: number, now: string}} input
     * @returns {object} the updated Task DTO
     */
    setAcceptanceMode(input) {
      const { id, value, ifVersion, now } = input;
      if (![ACCEPTANCE_MODE.OFF, ACCEPTANCE_MODE.AUTO, ACCEPTANCE_MODE.HUMAN].includes(value)) {
        throw new DomainError(ERROR_CODE.VALIDATION_FAILED, {
          message: `unknown acceptance mode ${JSON.stringify(value)}`,
          details: {
            field: "acceptance_mode",
            received: value,
            allowed: [ACCEPTANCE_MODE.OFF, ACCEPTANCE_MODE.AUTO, ACCEPTANCE_MODE.HUMAN],
          },
        });
      }
      const where = ["id = ?"];
      const whereValues = [id];
      if (ifVersion !== undefined) {
        where.push("version = ?");
        whereValues.push(ifVersion);
      }

      return transaction(
        db,
        () => {
          let info;
          try {
            info = db
              .prepare(
                `UPDATE tasks SET acceptance_mode = ?, ` +
                  `version = version + 1, updated_at = ? WHERE ${where.join(" AND ")}`,
              )
              .run(value, now, ...whereValues);
          } catch (err) {
            throw mapSqliteError(err, { op: "tasks.setAcceptanceMode", table: "tasks" });
          }
          if (Number(info.changes) === 0) throw lostUpdate(db, id, ifVersion);
          return requireTask(id);
        },
        { op: "tasks.setAcceptanceMode" },
      );
    },

    /**
     * Claim a `todo` task. Returns `{claimed: false}` when the CAS found nothing
     * — the caller decides why, via `domain/claim.mjs#explainLostClaim`.
     *
     * @param {{id: string, ifVersion?: number, actor: string, now: string}} input
     * @returns {{claimed: boolean, task: object|null}}
     */
    claimCas(input) {
      const { id, ifVersion, actor, claimedKind = null, now } = input;
      const where = ["id = ?", "status = 'todo'"];
      const values = [id];
      if (ifVersion !== undefined) {
        where.push("version = ?");
        values.push(ifVersion);
      }

      return transaction(
        db,
        () => {
          let info;
          try {
            info = db
              .prepare(
                // An unassigned card is the public pool: taking it also records
                // the route, so a claimed card is never left without an owner.
                // A card already routed elsewhere keeps its assignee — the claim
                // records the executor, not a new owner.
                `UPDATE tasks
                    SET status = 'in_progress', claimed_by = ?, claimed_kind = ?, claimed_at = ?, heartbeat_at = ?,
                        assignee_id = COALESCE(assignee_id, ?), assignee_kind = COALESCE(assignee_kind, ?),
                        status_changed_at = ?, version = version + 1, updated_at = ?
                  WHERE ${where.join(" AND ")}`,
              )
              .run(actor, claimedKind, now, now, actor, claimedKind ?? "agent", now, now, ...values);
          } catch (err) {
            throw mapSqliteError(err, { op: "tasks.claimCas", table: "tasks" });
          }
          if (Number(info.changes) === 0) return { claimed: false, task: taskFromRow(selectById.get(id)) };
          return { claimed: true, task: requireTask(id) };
        },
        { op: "tasks.claimCas" },
      );
    },

    /**
     * Move a task's status. The delivery gate and the round bump are triggers,
     * so this method passes no policy — only the CAS.
     *
     * `waiver` (F-B1) stamps the three `report_waiver_*` columns in the *same*
     * UPDATE as the status change. That is what makes the trigger's waiver
     * branch see them, and what keeps a waived delivery to one revision.
     *
     * `awaitingReason` (M1) does the same job for the `awaiting` entry category:
     * entering `awaiting` stamps `E1..E5`, and **leaving** it clears the column
     * in the same UPDATE. Clearing is not tidiness — a resumed or canceled card
     * that kept a stale reason would make `issue get` claim it is still waiting
     * on somebody, and the revision trigger would report a change that did not
     * happen. The column is therefore written on every move, derived from the
     * destination status, never left to the caller.
     *
     * `blockedReason` (0016) is the same shape for the `blocked` card's class:
     * written on entry, cleared by every exit. It is the deliberate opposite of
     * `blocked_at` just below — that one is *kept* on the way out, because it
     * dates the last blockage — whereas the reason describes the *current*
     * block, so a card that has moved on must not keep claiming it is waiting on
     * something. Both stay inside this one UPDATE, so status, timestamps and
     * reasons can never disagree.
     *
     * The **execution claim** (`claimed_by`/`claimed_at`/`heartbeat_at`) follows
     * the same "derive it from the destination" rule
     * (T-20261014-152924), keyed on `status.mjs#holdsClaim`: the lock is held
     * while the card is in the work cycle and released by the one UPDATE that
     * takes it out. Releasing it *here*, in the same write, is what makes the
     * schema's `CHECK (claimed_by IS NULL OR status <> 'backlog')` unreachable
     * from the service: `in_progress → todo` used to leave `claimed_by` behind,
     * and the legal `todo → backlog` then tripped the CHECK — surfacing to the
     * board as a raw `CHECK constraint failed: …`. See
     * `domain/status.mjs#CLAIM_HOLDING_STATUSES` for why `in_review`/`blocked`
     * count as *inside* the cycle.
     *
     * A `reopen` move (terminal → `todo`) also clears the two columns the
     * finished row released: `idem` (so the row does not re-enter
     * `ux_tasks_idem_active` and collide) and `archived_at` (so the card is back
     * on the board's default reads). Both are written in this same UPDATE, not
     * by a second one: one move, one row revision.
     *
     * @param {{id: string, ifVersion?: number, to: string, now: string, reportLatestId?: number|null, waiver?: {round: number, reason: string}|null, awaitingReason?: string|null, blockedReason?: string|null, reopen?: boolean, meta?: object}} input
     *   `meta` is the already-merged metadata object to write in the same
     *   UPDATE (an evolution release/reopen's epoch markers); omitted means the
     *   `meta_json` column is left untouched.
     */
    moveCas(input) {
      const { id, ifVersion, to, now, reportLatestId, waiver, awaitingReason, blockedReason, reopen, meta } = input;
      return transaction(
        db,
        () => {
          const sets = ["status = ?", "status_changed_at = ?", "version = version + 1", "updated_at = ?"];
          const values = [to, now, now];
          // ADR 0027 / TP-0233 — the epoch markers a release/reopen writes land in
          // the move's own UPDATE: the move and its epoch are one fact, and a
          // crash between two writes would leave a card in a new epoch with the
          // old slice baseline. `meta` is the already-merged object (the caller
          // read the current meta and patched it), encoded like `taskToRow`.
          // TP-0862 — leaving `in_progress` (via moveStatus, deliverReport
          // normal/waived, holdTask, releaseTask, settleReview, etc.) always
          // strips `heartbeat_waiting*` in the SAME UPDATE so waiting markers
          // can never leak into a later status or delivery round.
          let effectiveMeta = meta;
          if (to !== STATUS.IN_PROGRESS) {
            if (effectiveMeta !== undefined) {
              effectiveMeta = stripHeartbeatWaitingMeta(effectiveMeta).next;
            } else {
              const currentRow = selectById.get(id);
              const cleaned = stripHeartbeatWaitingMeta(currentRow?.meta_json);
              if (cleaned.stripped) effectiveMeta = cleaned.next;
            }
          }
          if (effectiveMeta !== undefined) {
            sets.push("meta_json = ?");
            values.push(JSON.stringify(effectiveMeta));
          }
          // M1 — the reason column follows the status: set on entry, cleared on
          // every exit (including a move that never touches `awaiting`).
          sets.push("awaiting_reason = ?");
          values.push(to === STATUS.AWAITING ? (awaitingReason ?? null) : null);
          // 0016 — the block's class, written the same way and for the same
          // reason: an unset reason is NULL (never ""), and every exit clears it.
          sets.push("blocked_reason = ?");
          values.push(to === STATUS.BLOCKED ? (blockedReason ?? null) : null);
          if (to === STATUS.BLOCKED) {
            sets.push("blocked_at = ?");
            values.push(now);
          }
          // The execution lock follows the work cycle: leaving it (a move to
          // `todo`, `backlog`, `done` or `canceled`) releases the claim in this
          // same UPDATE, so no reader can ever see a card carrying a claim it
          // no longer owns — and the backlog CHECK cannot be reached from here.
          if (!holdsClaim(to)) {
            sets.push("claimed_by = NULL", "claimed_kind = NULL", "claimed_at = NULL", "heartbeat_at = NULL");
          }
          if (reopen === true) {
            sets.push("archived_at = NULL", "idem = NULL");
          }
          if (reportLatestId !== undefined) {
            sets.push("report_latest_id = ?");
            values.push(reportLatestId);
          }
          if (waiver !== undefined && waiver !== null) {
            sets.push("report_waiver_round = ?", "report_waiver_reason = ?", "report_waived_at = ?");
            values.push(waiver.round, waiver.reason, waiver.at ?? now);
          }
          const where = ["id = ?"];
          const whereValues = [id];
          if (ifVersion !== undefined) {
            where.push("version = ?");
            whereValues.push(ifVersion);
          }

          let info;
          try {
            info = db.prepare(`UPDATE tasks SET ${sets.join(", ")} WHERE ${where.join(" AND ")}`).run(...values, ...whereValues);
          } catch (err) {
            throw mapSqliteError(err, { op: "tasks.moveCas", table: "tasks" });
          }
          if (Number(info.changes) === 0) throw lostUpdate(db, id, ifVersion);
          return requireTask(id);
        },
        { op: "tasks.moveCas" },
      );
    },

    /**
     * Take over a task that is `in_progress` but whose claim went stale — the
     * one deliberate exception to "claims only start from todo".
     *
     * **The staleness predicate lives here** (R3). It used to live only in the
     * command layer (`domain/claim.mjs`), which meant this bare method would
     * happily steal a claim that had just been taken: two direct calls —
     * `claimCas` then `stealStaleClaim` — wrote the row twice, and two
     * `stealStaleClaim` calls stole from each other in sequence. Neither is
     * reachable from the CLI or the HTTP surface, but "the only thing between a
     * correct caller and a double write is etiquette" is not a guarantee.
     *
     * So the write states its own precondition, and it **clamps it**:
     *
     *   * `staleBefore` is mandatory — the instant before which a heartbeat
     *     counts as stale. A caller that omits it gets a `VALIDATION_FAILED`,
     *     not a permissive default.
     *   * the effective bound is `min(staleBefore, now − HEARTBEAT_FRESH_MS)`.
     *     That floor is the repository's own: a claim whose heartbeat is fresher
     *     than the *fresh* window is never stealable, by anyone, however loose a
     *     bound the caller passes. A caller may ask for something stricter; it
     *     cannot ask for something looser. Without the clamp, a caller passing
     *     `staleBefore = now` would make the guard vacuous again.
     *
     * The comparison goes through `julianday()` so it is an *instant* comparison
     * rather than a string one — two ISO renderings of the same moment
     * (`…:00Z` and `…:00.000Z`) must not order differently. It also means an
     * unparseable timestamp yields `NULL`, the predicate is false, and the steal
     * is refused: garbage is not evidence of staleness.
     *
     * After a takeover the heartbeat is `now`, so a second, unfreshened steal
     * matches nothing and loses the CAS.
     *
     * @param {{id: string, ifVersion?: number, actor: string, now: string, staleBefore: string}} input
     */
    stealStaleClaim(input) {
      const { id, ifVersion, actor, claimedKind = null, now, staleBefore } = input;
      const bound = stealBound({ now, staleBefore });
      return transaction(
        db,
        () => {
          const where = [
            "id = ?",
            "status = 'in_progress'",
            "(heartbeat_at IS NULL OR julianday(heartbeat_at) <= julianday(?))",
          ];
          const values = [id, bound];
          if (ifVersion !== undefined) {
            where.push("version = ?");
            values.push(ifVersion);
          }
          // TP-0862 — a stale claim takeover starts fresh ownership and must
          // clear any expired `heartbeat_waiting*` markers rather than resetting
          // the 30-minute waiting clock on a silent card.
          const currentRow = selectById.get(id);
          const cleanedWaiting = stripHeartbeatWaitingMeta(currentRow?.meta_json);
          const metaSetSql = cleanedWaiting.stripped ? ", meta_json = ?" : "";
          const metaParams = cleanedWaiting.stripped ? [JSON.stringify(cleanedWaiting.next)] : [];
          const info = db
            .prepare(
              // Same rule as `claimCas`: an unowned row is adopted, a routed row
              // keeps its owner across the change of executor.
              `UPDATE tasks
                  SET claimed_by = ?, claimed_kind = ?, claimed_at = ?, heartbeat_at = ?,
                      assignee_id = COALESCE(assignee_id, ?), assignee_kind = COALESCE(assignee_kind, ?),
                      version = version + 1, updated_at = ?${metaSetSql}
                WHERE ${where.join(" AND ")}`,
            )
            .run(actor, claimedKind, now, now, actor, claimedKind ?? "agent", now, ...metaParams, ...values);
          if (Number(info.changes) === 0) throw lostUpdate(db, id, ifVersion);
          return requireTask(id);
        },
        { op: "tasks.stealStaleClaim" },
      );
    },

    /**
     * Refresh the heartbeat. Does not touch `status` or `claimed_by`, so it can
     * never resurrect a task somebody else moved.
     *
     * A 0-row result is explained from the re-read row, and the three ways to
     * match nothing are three different answers: the card is no longer being
     * executed (there is nothing to pulse — `INVALID_TRANSITION`), it is being
     * executed by somebody else (`EXECUTION_ACTIVE`), or it is `in_progress`
     * with no holder at all, which is the corrupt state I2 names
     * (`EXECUTION_STATE_CORRUPT`). The last two used to share one branch, so an
     * unclaimed card reported itself as "held by null".
     *
     * `describeHolder` is the same injected resolver `decideClaim` takes: since
     * `0020` `claimed_by` is an actor **id**, and the `EXECUTION_ACTIVE` message
     * should name the holder rather than print a uuid. The command layer supplies
     * it (this repository has no dictionary); with no resolver the id stands in.
     * The `details.claimedBy` payload stays the **id** — it is the stable
     * machine-readable value a client keys on, and the message is the prose.
     *
     * @param {{id: string, actor: string, now: string, describeHolder?: ((id: string) => string|null|undefined)}} input
     */
    setHeartbeat(input) {
      const { id, actor, now, meta, describeHolder } = input;
      try {
        const info =
          meta === undefined
            ? db
                .prepare(
                  `UPDATE tasks SET heartbeat_at = ?, version = version + 1, updated_at = ?
                    WHERE id = ? AND status = 'in_progress' AND claimed_by = ?`,
                )
                .run(now, now, id, actor)
            : db
                .prepare(
                  `UPDATE tasks SET heartbeat_at = ?, meta_json = ?, version = version + 1, updated_at = ?
                    WHERE id = ? AND status = 'in_progress' AND claimed_by = ?`,
                )
                .run(now, JSON.stringify(meta), now, id, actor);
        if (Number(info.changes) === 0) {
          const current = taskFromRow(selectById.get(id));
          if (current === null) {
            throw new DomainError(ERROR_CODE.NOT_FOUND, { message: `no task ${id}`, details: { taskId: id } });
          }
          const details = { taskId: id, status: current.status, claimedBy: current.claimedBy, actor };
          if (current.status !== STATUS.IN_PROGRESS) {
            throw new DomainError(ERROR_CODE.INVALID_TRANSITION, {
              message: `task ${current.identifier} is ${current.status}, not in_progress — nothing to pulse`,
              details,
            });
          }
          if (current.claimedBy === null || current.claimedBy === "") {
            // An epic in `in_progress` with no holder is the container
            // auto-start, by design — not the I2 corruption of a work card
            // that lost its holder (T-20261018-060214).
            if (isUnownedContainer(current)) {
              throw new DomainError(ERROR_CODE.INVALID_TRANSITION, {
                message: `task ${current.identifier} is a ${current.kind}; a container carries no claim — nothing to pulse`,
                details,
              });
            }
            throw new DomainError(ERROR_CODE.EXECUTION_STATE_CORRUPT, {
              message: `task ${current.identifier} is in_progress but nobody claims it`,
              details,
            });
          }
          throw new DomainError(ERROR_CODE.EXECUTION_ACTIVE, {
            message: `task ${current.identifier} is held by ${holderLabel(current.claimedBy, describeHolder)}`,
            details,
          });
        }
      } catch (err) {
        throw mapSqliteError(err, { op: "tasks.setHeartbeat", table: "tasks" });
      }
      return requireTask(id);
    },

    /**
     * Point `report_latest_id` at a report. The "it belongs to this task" rule
     * is a trigger (`tr_latest_report_belongs`) — not repeated here.
     *
     * `updated_at` is deliberately untouched: pointing at a report is
     * bookkeeping, not an edit of the card, and bumping the timestamp would
     * make a pure export/import round trip look like a modification.
     * @param {{id: string, reportId: number}} input
     */
    setReportLatest(input) {
      try {
        const info = db
          .prepare("UPDATE tasks SET report_latest_id = ? WHERE id = ?")
          .run(input.reportId, input.id);
        if (Number(info.changes) === 0) {
          throw new DomainError(ERROR_CODE.NOT_FOUND, { message: `no task ${input.id}`, details: { taskId: input.id } });
        }
      } catch (err) {
        throw mapSqliteError(err, { op: "tasks.setReportLatest", table: "tasks" });
      }
      return requireTask(input.id);
    },

    /**
     * Seed the acceptance baseline if it is still empty (0032).
     *
     * The snapshot is written once, from the card's meta/legacy list at
     * creation or from the baseline the worker derived at claim. A later call
     * with a different list is a no-op: the baseline is frozen, and the append
     * path is `setAcceptance`.
     *
     * The `version` bump matters: a claim that seeded the baseline must re-read
     * the row before its CAS, or the claim would lose to its own seed.
     *
     * @param {{id: string, acceptance: string[], now: string}} input
     */
    seedAcceptance(input) {
      const json = JSON.stringify(input.acceptance ?? []);
      try {
        db.prepare(
          `UPDATE tasks
              SET acceptance_json = ?,
                  acceptance_revision = acceptance_revision + 1,
                  version = version + 1,
                  updated_at = ?
            WHERE id = ? AND json_array_length(acceptance_json) = 0`,
        ).run(json, input.now, input.id);
      } catch (err) {
        throw mapSqliteError(err, { op: "tasks.seedAcceptance", table: "tasks" });
      }
      return requireTask(input.id);
    },

    /**
     * Write a new acceptance baseline with an optimistic lock on its revision.
     *
     * The caller is responsible for taking the ordered list (append merged by
     * the command layer) and for writing the `acceptance_pruned` audit row when
     * the write removes an old item; 0032's triggers enforce both.
     *
     * @param {{id: string, acceptance: string[], expectedRevision: number, now: string}} input
     */
    setAcceptance(input) {
      try {
        const info = db
          .prepare(
            `UPDATE tasks
                SET acceptance_json = ?,
                    acceptance_revision = acceptance_revision + 1,
                    version = version + 1,
                    updated_at = ?
              WHERE id = ? AND acceptance_revision = ?`,
          )
          .run(
            JSON.stringify(input.acceptance ?? []),
            input.now,
            input.id,
            input.expectedRevision,
          );
        if (Number(info.changes) === 0) {
          throw new DomainError(ERROR_CODE.ACCEPTANCE_STALE_REVISION, {
            message: `acceptance revision changed for ${input.id}; re-read the card and retry`,
            details: { taskId: input.id, expectedRevision: input.expectedRevision },
          });
        }
      } catch (err) {
        throw mapSqliteError(err, { op: "tasks.setAcceptance", table: "tasks" });
      }
      return requireTask(input.id);
    },

    /**
     * Archive a finished task. Status is never touched (I6) — the trigger
     * refuses anything non-terminal, and the waiting period is policy applied by
     * the caller.
     * @param {{id: string, ifVersion?: number, now: string}} input
     */
    archive(input) {
      const { id, ifVersion, now } = input;
      return transaction(
        db,
        () => {
          const where = ["id = ?"];
          const values = [id];
          if (ifVersion !== undefined) {
            where.push("version = ?");
            values.push(ifVersion);
          }
          let info;
          try {
            info = db
              .prepare(`UPDATE tasks SET archived_at = ?, version = version + 1, updated_at = ? WHERE ${where.join(" AND ")}`)
              .run(now, now, ...values);
          } catch (err) {
            throw mapSqliteError(err, { op: "tasks.archive", table: "tasks" });
          }
          if (Number(info.changes) === 0) throw lostUpdate(db, id, ifVersion);
          return requireTask(id);
        },
        { op: "tasks.archive" },
      );
    },
  };
}

/**
 * The instant a heartbeat must be at or before for a steal to be allowed (R3).
 *
 * `staleBefore` is the caller's stated bound and is mandatory; the *fresh*
 * window is the repository's own floor and clamps it. A caller can be stricter
 * than the floor, never looser.
 *
 * @param {{now: string, staleBefore: string}} input
 * @returns {string} a canonical ISO instant for `julianday()`
 */
function stealBound({ now, staleBefore }) {
  if (typeof staleBefore !== "string" || staleBefore.trim() === "") {
    throw new DomainError(ERROR_CODE.VALIDATION_FAILED, {
      message: "stealStaleClaim: staleBefore is required — a steal must state the staleness bound it enforces",
      details: { field: "staleBefore", op: "tasks.stealStaleClaim" },
      hint: { fix: "pass the ISO instant before which a heartbeat counts as stale" },
    });
  }
  const stated = new Date(staleBefore).getTime();
  const at = new Date(now).getTime();
  if (!Number.isFinite(stated) || !Number.isFinite(at)) {
    throw new DomainError(ERROR_CODE.VALIDATION_FAILED, {
      message: "stealStaleClaim: now and staleBefore must be parseable timestamps",
      details: { field: Number.isFinite(at) ? "staleBefore" : "now", now: String(now), staleBefore: String(staleBefore) },
    });
  }
  return new Date(Math.min(stated, at - HEARTBEAT_FRESH_MS)).toISOString();
}

/**
 * A CAS that matched nothing: say why, from inside the same transaction so the
 * answer cannot itself be stale.
 * @param {import('node:sqlite').DatabaseSync} db
 * @param {string} id
 * @param {number|undefined} ifVersion
 */
function lostUpdate(db, id, ifVersion) {
  const current = db.prepare("SELECT id, version FROM tasks WHERE id = ?").get(id);
  if (current === undefined) {
    return new DomainError(ERROR_CODE.NOT_FOUND, { message: `no task ${id}`, details: { taskId: id } });
  }
  if (ifVersion !== undefined && Number(current.version) !== ifVersion) {
    return new DomainError(ERROR_CODE.VERSION_CONFLICT, {
      message: `task ${id} is at version ${current.version}, expected ${ifVersion} — re-read and retry once`,
      details: { taskId: id, currentVersion: Number(current.version), expectedVersion: ifVersion },
    });
  }
  return new DomainError(ERROR_CODE.VALIDATION_FAILED, {
    message: `task ${id} could not be updated`,
    details: { taskId: id, expectedVersion: ifVersion ?? null, currentVersion: Number(current.version) },
  });
}
