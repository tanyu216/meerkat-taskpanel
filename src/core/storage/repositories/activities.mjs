/**
 * `task_activities` — the audit trail every write command leaves behind.
 *
 * Each row carries the global revision its own insert produced (see
 * `unit-of-work.mjs#recordActivity`), so the stream's cursor is a plain
 * `revision > ?` range. A command may write more than one row (`updateTask` can
 * record a review override, an acceptance change and the patch's own
 * `task_updated`), and each is a separate increment.
 */

import { recordActivity } from "../unit-of-work.mjs";

const CAMEL = {
  id: "id",
  task_id: "taskId",
  actor_kind: "actorKind",
  actor_id: "actorId",
  event: "event",
  changes_json: "changes",
  revision: "revision",
  created_at: "createdAt",
};

/** @param {object} row */
export function activityFromRow(row) {
  if (row === null || row === undefined) return null;
  const out = {};
  for (const [column, field] of Object.entries(CAMEL)) {
    out[field] = row[column] === undefined ? null : row[column];
  }
  out.changes = decode(row.changes_json);
  return out;
}

function decode(value) {
  if (typeof value !== "string" || value === "") return {};
  try {
    return JSON.parse(value);
  } catch {
    return { raw: value };
  }
}

/** @param {import('node:sqlite').DatabaseSync} db */
export function createActivitiesRepository(db) {
  return {
    /** @param {object} activity see `unit-of-work.mjs#recordActivity` */
    append(activity) {
      const id = recordActivity(db, activity);
      return activityFromRow(db.prepare("SELECT * FROM task_activities WHERE id = ?").get(id));
    },

    /**
     * @param {{taskId?: string, projectId?: string, afterRevision?: number, limit?: number, order?: "asc"|"desc"|"revision"}} [filter]
     *
     * `projectId` joins the log to the task row (`task_activities.task_id →
     * tasks.project_id`) because the log itself names no project. The join is a
     * subquery so the cursor read keeps the plain `task_activities` range scan
     * the `ix_activities_revision` index serves without a sort. A project scope
     * drops task-less rows by construction — a project's own events (and a
     * historical row with no task) belong to no project.
     *
     * `order: "desc"` is the drawer's read (newest first, paired with `limit` so
     * the newest N are returned). `order: "revision"` orders by the cursor
     * column itself (`revision ASC, id ASC`) — the SSE stream's read, which the
     * `ix_activities_revision` index satisfies without a sort. The default is
     * `id ASC`, matching the per-task route.
     */
    list(filter = {}) {
      const clauses = [];
      const values = [];
      if (filter.taskId !== undefined) {
        clauses.push("task_id = ?");
        values.push(filter.taskId);
      }
      if (filter.projectId !== undefined) {
        clauses.push("task_id IN (SELECT id FROM tasks WHERE project_id = ?)");
        values.push(filter.projectId);
      }
      if (filter.afterRevision !== undefined) {
        clauses.push("revision > ?");
        values.push(filter.afterRevision);
      }
      const limit = Number.isInteger(filter.limit) ? filter.limit : 500;
      const direction =
        filter.order === "desc" ? "id DESC" : filter.order === "revision" ? "revision ASC, id ASC" : "id ASC";
      const sql = `SELECT * FROM task_activities
                   ${clauses.length > 0 ? `WHERE ${clauses.join(" AND ")}` : ""}
                   ORDER BY ${direction} LIMIT ?`;
      return db.prepare(sql).all(...values, limit).map(activityFromRow);
    },

    /**
     * The newest revision in the whole log after `afterRevision`, matching or
     * not — or `null` when there is none.
     *
     * A project-filtered stream needs it: a page of no matching rows normally
     * means the cursor should not move, which would make every poll re-scan
     * every unrelated row since the last match. Reading this *before* the
     * filtered page makes the advance safe: any row committed afterwards has a
     * strictly greater revision, so it can never be skipped.
     *
     * @param {number} afterRevision
     * @returns {number|null}
     */
    latestRevision(afterRevision) {
      const row = db.prepare("SELECT MAX(revision) AS revision FROM task_activities WHERE revision > ?").get(afterRevision);
      return Number.isInteger(row?.revision) ? row.revision : null;
    },
  };
}
