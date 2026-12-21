/**
 * Projects — the board's grouping of tasks.
 *
 * A project carries no directory: which local checkout it corresponds to is an
 * agent-side question (the skill's `projects.json`), not a board column. This
 * layer therefore stores a name, a label set, free-form meta and the identifier
 * counter — nothing path-shaped.
 *
 * `allocateIdentifier` lives here because identifier allocation is a property of
 * the project row (`next_task_number`): taking it and using it must happen in
 * one transaction, or two concurrent creates hand out the same number.
 */

import { PROJECT_STATUS, PROJECT_STATUSES } from "../../../foundation/board-vocabulary.mjs";
import { PROJECT_ACTIVITY_WINDOW_DAYS, SSE_NOISE_EVENTS } from "../../../foundation/constants.mjs";
import { DomainError, ERROR_CODE } from "../../../foundation/errors.mjs";
import { newId, projectPrefix } from "../../../foundation/ids.mjs";
import { identifierForPrefix, assertIsoMillis } from "../../domain/task.mjs";
import { mapSqliteError } from "../sqlite-errors.mjs";
import { transaction } from "../unit-of-work.mjs";

const CAMEL = {
  id: "id",
  name: "name",
  next_task_number: "nextTaskNumber",
  labels: "labels",
  meta_json: "meta",
  readme: "readme",
  status: "status",
  archived_at: "archivedAt",
  created_at: "createdAt",
  updated_at: "updatedAt",
};

/** @param {object} row */
export function projectFromRow(row) {
  if (row === null || row === undefined) return null;
  const out = {};
  for (const [column, field] of Object.entries(CAMEL)) {
    out[field] = row[column] === undefined ? null : row[column];
  }
  out.labels = decodeJson(row.labels, []);
  out.meta = decodeJson(row.meta_json, {});
  return out;
}

function decodeJson(value, fallback) {
  if (value === null || value === undefined || value === "") return fallback;
  try {
    return JSON.parse(value);
  } catch {
    return fallback;
  }
}

/** @param {import('node:sqlite').DatabaseSync} db */
export function createProjectsRepository(db) {
  const selectById = db.prepare("SELECT * FROM projects WHERE id = ?");

  return {
    /** @param {{id?: string, name: string, labels?: unknown, meta?: object, readme?: string|null, status?: string, now: string}} input */
    create(input) {
      const now = input.now;
      assertIsoMillis(now, "now");
      const id = input.id ?? newId();
      if (typeof input.name !== "string" || input.name.trim() === "") {
        throw new DomainError(ERROR_CODE.VALIDATION_FAILED, { message: "project name is required", details: { field: "name" } });
      }
      const status = input.status ?? PROJECT_STATUS.ACTIVE;
      if (typeof status !== "string" || !PROJECT_STATUSES.includes(status)) {
        throw new DomainError(ERROR_CODE.VALIDATION_FAILED, {
          message: `invalid project status ${JSON.stringify(status)}`,
          details: { field: "status", received: status, allowed: [...PROJECT_STATUSES] },
        });
      }
      const archivedAt = status === PROJECT_STATUS.ARCHIVED ? now : null;
      try {
        db.prepare(
          `INSERT INTO projects(id, name, next_task_number, labels, meta_json, readme, status, archived_at, created_at, updated_at)
           VALUES (?, ?, 1, ?, ?, ?, ?, ?, ?, ?)`,
        ).run(
          id,
          input.name.trim(),
          JSON.stringify(input.labels ?? []),
          JSON.stringify(input.meta ?? {}),
          input.readme ?? null,
          status,
          archivedAt,
          now,
          now,
        );
      } catch (err) {
        throw mapSqliteError(err, { op: "projects.create", table: "projects" });
      }
      return projectFromRow(selectById.get(id));
    },

    /** @param {string} id */
    get(id) {
      return projectFromRow(selectById.get(id));
    },

    /** @param {{includeArchived?: boolean, status?: string|string[]}} [options] */
    list(options = {}) {
      if (options.status !== undefined) {
        const statuses = Array.isArray(options.status) ? options.status : [options.status];
        if (statuses.length === 0) return [];
        const marks = statuses.map(() => "?").join(", ");
        return db
          .prepare(`SELECT * FROM projects WHERE status IN (${marks}) ORDER BY name`)
          .all(...statuses)
          .map(projectFromRow);
      }
      const sql = options.includeArchived
        ? "SELECT * FROM projects ORDER BY name"
        : "SELECT * FROM projects WHERE archived_at IS NULL ORDER BY name";
      return db.prepare(sql).all().map(projectFromRow);
    },

    /**
     * @param {string} id
     * @param {{name?: string, labels?: unknown, meta?: object, readme?: string|null, status?: string, now: string}} patch
     */
    update(id, patch) {
      assertIsoMillis(patch.now, "now");
      const sets = [];
      const values = [];
      if (patch.name !== undefined) {
        sets.push("name = ?");
        values.push(patch.name);
      }
      if (patch.labels !== undefined) {
        sets.push("labels = ?");
        values.push(JSON.stringify(patch.labels));
      }
      if (patch.meta !== undefined) {
        sets.push("meta_json = ?");
        values.push(JSON.stringify(patch.meta));
      }
      if (patch.readme !== undefined) {
        sets.push("readme = ?");
        values.push(patch.readme);
      }
      if (patch.status !== undefined) {
        if (typeof patch.status !== "string" || !PROJECT_STATUSES.includes(patch.status)) {
          throw new DomainError(ERROR_CODE.VALIDATION_FAILED, {
            message: `invalid project status ${JSON.stringify(patch.status)}`,
            details: { field: "status", received: patch.status, allowed: [...PROJECT_STATUSES] },
          });
        }
        sets.push("status = ?");
        values.push(patch.status);
        if (patch.status === PROJECT_STATUS.ARCHIVED) {
          sets.push("archived_at = COALESCE(archived_at, ?)");
          values.push(patch.now);
        } else {
          sets.push("archived_at = NULL");
        }
      }
      if (sets.length === 0) {
        throw new DomainError(ERROR_CODE.VALIDATION_FAILED, { message: "project patch is empty" });
      }
      sets.push("updated_at = ?");
      values.push(patch.now, id);
      try {
        const info = db.prepare(`UPDATE projects SET ${sets.join(", ")} WHERE id = ?`).run(...values);
        if (Number(info.changes) === 0) {
          throw new DomainError(ERROR_CODE.NOT_FOUND, { message: `no project ${id}`, details: { projectId: id } });
        }
      } catch (err) {
        throw mapSqliteError(err, { op: "projects.update", table: "projects" });
      }
      return projectFromRow(selectById.get(id));
    },

    /**
     * Reserve the next human-readable identifier. Must run inside the caller's
     * transaction (savepoint-aware) — the counter read and bump are two
     * statements.
     *
     * The prefix is read off the **project row**, not derived from the argument
     * (C-PREFIX-1 M3): a project created with an explicit prefix numbers its
     * cards with it, and a project without one falls back to
     * `identifierPrefix(id)` — the behaviour every card on the board was minted
     * under. The row is read in the same statement that bumps the counter, so
     * the prefix and the number cannot come from two different versions of it.
     *
     * @param {string} projectId
     * @returns {{serial: number, identifier: string}}
     */
    allocateIdentifier(projectId) {
      return transaction(
        db,
        () => {
          const row = db.prepare("SELECT next_task_number, id, meta_json FROM projects WHERE id = ?").get(projectId);
          if (row === undefined) {
            throw new DomainError(ERROR_CODE.NOT_FOUND, { message: `no project ${projectId}`, details: { projectId } });
          }
          const serial = Number(row.next_task_number);
          const prefix = projectPrefix({ id: row.id, meta: decodeJson(row.meta_json, {}) });
          db.prepare("UPDATE projects SET next_task_number = next_task_number + 1 WHERE id = ?").run(projectId);
          return { serial, identifier: identifierForPrefix(prefix, serial, projectId) };
        },
        { op: "projects.allocateIdentifier" },
      );
    },

    /**
     * @param {string} projectId
     * @returns {Record<string, number>} status → count, archived tasks included
     */
    countByStatus(projectId) {
      const rows = db
        .prepare("SELECT status, COUNT(*) AS n FROM tasks WHERE project_id = ? GROUP BY status")
        .all(projectId);
      return Object.fromEntries(rows.map((row) => [String(row.status), Number(row.n)]));
    },

    /**
     * Per-project **task counts** — what the sidebar badge prints.
     *
     * This is deliberately *not* a ranking input and deliberately not the
     * activity count below: DESIGN.md §20 orders by trailing-window activity,
     * while the badge is the project's **total** number of tasks (every status,
     * archived included). A project with no tasks is simply absent from the
     * map — the caller defaults it to `0` rather than inventing a row here.
     *
     * @param {string} [projectId] restrict to one project (the single-project route)
     * @returns {Map<string, number>} project id → task count
     */
    taskCountByProject(projectId) {
      const where = projectId === undefined ? "" : " WHERE project_id = ?";
      const rows = db
        .prepare(`SELECT project_id, COUNT(*) AS n FROM tasks${where} GROUP BY project_id`)
        .all(...(projectId === undefined ? [] : [projectId]));

      const out = new Map();
      for (const row of rows) out.set(row.project_id, Number(row.n ?? 0));
      return out;
    },

    /**
     * Per-project activity in the two DESIGN.md §20 windows.
     *
     * "Activity" is the reproducible definition the architecture fixes: the
     * number of `task_activities` rows in the window that belong to a task of
     * the project, **excluding pure heartbeats** (they bump the revision but
     * change no board state). Timestamps are ISO-8601 UTC, so a lexicographic
     * `>=` is a chronological one and no date parsing is needed.
     *
     * Rows with no task (`project_created`, the label GC's own entries) do not
     * belong to any project and are correctly absent from the join.
     *
     * @param {{now?: Date}} [options]
     * @returns {Map<string, {a7: number, a30: number, lastActivityAt: string|null}>}
     */
    activityByProject(options = {}) {
      const now = options.now ?? new Date();
      const since = (days) => new Date(now.getTime() - days * 24 * 60 * 60 * 1000).toISOString();
      const noise = SSE_NOISE_EVENTS.map(() => "?").join(", ");
      const rows = db
        .prepare(
          `SELECT t.project_id AS project_id,
                  SUM(CASE WHEN a.created_at >= ? THEN 1 ELSE 0 END) AS a7,
                  COUNT(*) AS a30,
                  MAX(a.created_at) AS last_activity
             FROM task_activities a
             JOIN tasks t ON t.id = a.task_id
            WHERE a.event NOT IN (${noise}) AND a.created_at >= ?
            GROUP BY t.project_id`,
        )
        .all(since(PROJECT_ACTIVITY_WINDOW_DAYS.a7), ...SSE_NOISE_EVENTS, since(PROJECT_ACTIVITY_WINDOW_DAYS.a30));

      const out = new Map();
      for (const row of rows) {
        out.set(row.project_id, {
          a7: Number(row.a7 ?? 0),
          a30: Number(row.a30 ?? 0),
          lastActivityAt: row.last_activity ?? null,
        });
      }
      return out;
    },
  };
}
