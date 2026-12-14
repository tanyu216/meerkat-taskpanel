/**
 * Run supplements repository — persistence for BM-12 mid-run steering (0019).
 *
 * Every write maps SQLite constraint / trigger errors onto `DomainError` via
 * `mapSqliteError`. Deletions are intentionally omitted (and blocked by SQLite
 * trigger `tr_supplements_no_delete`).
 */

import {
  SUPPLEMENT_FAILURE_REASON,
  SUPPLEMENT_STATUS,
} from "../../../foundation/board-vocabulary.mjs";
import { DomainError, ERROR_CODE } from "../../../foundation/errors.mjs";
import {
  SUPPLEMENT_COLUMNS,
  supplementFromRow,
  supplementToRow,
} from "../../domain/supplement.mjs";
import { mapSqliteError } from "../sqlite-errors.mjs";

const SELECT_LIST = SUPPLEMENT_COLUMNS.join(", ");

/** @param {import('node:sqlite').DatabaseSync} db */
export function createSupplementsRepository(db) {
  return {
    /**
     * Insert one pending supplement row.
     * @param {object} supplement camelCase DTO
     */
    insert(supplement) {
      const row = supplementToRow(supplement);
      try {
        db.prepare(
          `INSERT INTO run_supplements (${SUPPLEMENT_COLUMNS.join(", ")})
           VALUES (${SUPPLEMENT_COLUMNS.map(() => "?").join(", ")})`,
        ).run(...SUPPLEMENT_COLUMNS.map((col) => row[col] ?? null));
      } catch (err) {
        throw mapSqliteError(err, { op: "supplements.insert", table: "run_supplements" });
      }
      return supplementFromRow(
        db.prepare(`SELECT ${SELECT_LIST} FROM run_supplements WHERE id = ?`).get(supplement.id),
      );
    },

    /** @param {string} id */
    get(id) {
      return supplementFromRow(
        db.prepare(`SELECT ${SELECT_LIST} FROM run_supplements WHERE id = ?`).get(id),
      );
    },

    /**
     * Look up an existing supplement by `(sessionId, dispatchGen, idem)` for
     * idempotent submission.
     *
     * @param {string} sessionId
     * @param {number} dispatchGen
     * @param {string} idem
     */
    getByIdem(sessionId, dispatchGen, idem) {
      return supplementFromRow(
        db
          .prepare(
            `SELECT ${SELECT_LIST} FROM run_supplements
              WHERE session_id = ? AND dispatch_gen = ? AND idem = ?`,
          )
          .get(sessionId, Number(dispatchGen), idem),
      );
    },

    /**
     * Quota counts and next sequence number for one run `(sessionId, dispatchGen)`.
     *
     * @param {string} sessionId
     * @param {number} dispatchGen
     * @returns {{effectiveCount: number, totalCount: number, nextSeq: number}}
     */
    runStats(sessionId, dispatchGen) {
      const row = db
        .prepare(
          `SELECT
             COUNT(*) AS total_count,
             SUM(CASE WHEN status <> ? THEN 1 ELSE 0 END) AS effective_count,
             COALESCE(MAX(seq), 0) AS max_seq
           FROM run_supplements
           WHERE session_id = ? AND dispatch_gen = ?`,
        )
        .get(SUPPLEMENT_STATUS.FAILED, sessionId, Number(dispatchGen));
      return {
        totalCount: Number(row?.total_count ?? 0),
        effectiveCount: Number(row?.effective_count ?? 0),
        nextSeq: Number(row?.max_seq ?? 0) + 1,
      };
    },

    /**
     * List supplements for a task, optionally filtered by `sessionId`,
     * `dispatchGen`, `status`, and bounded by `limit`.
     *
     * Ordered newest run first (`created_at ASC, seq ASC` within a task so
     * chronological order matches `seq` inside each run).
     *
     * @param {{taskId: string, sessionId?: string, dispatchGen?: number, status?: string, limit?: number}} filter
     */
    listByTask(filter) {
      const clauses = ["task_id = ?"];
      const values = [filter.taskId];
      if (filter.sessionId !== undefined && filter.sessionId !== "") {
        clauses.push("session_id = ?");
        values.push(filter.sessionId);
      }
      if (filter.dispatchGen !== undefined && filter.dispatchGen !== null) {
        clauses.push("dispatch_gen = ?");
        values.push(Number(filter.dispatchGen));
      }
      if (filter.status !== undefined && filter.status !== "") {
        clauses.push("status = ?");
        values.push(filter.status);
      }
      const limit = Number.isInteger(filter.limit) && filter.limit > 0 ? Math.min(filter.limit, 200) : 100;
      const sql = `SELECT ${SELECT_LIST} FROM run_supplements
                   WHERE ${clauses.join(" AND ")}
                   ORDER BY created_at ASC, seq ASC
                   LIMIT ?`;
      return db
        .prepare(sql)
        .all(...values, limit)
        .map(supplementFromRow);
    },

    /**
     * CAS receipt update: moves a `pending` or `retryable` row at the matching
     * `dispatch_gen` to `delivered`, `retryable`, or `failed`.
     *
     * @param {{
     *   id: string,
     *   dispatchGen: number,
     *   status: string,
     *   failureReason: string|null,
     *   errorDetail: string|null,
     *   attempted: boolean,
     *   now: string,
     * }} input
     * @returns {{updated: boolean, supplement: object}}
     */
    updateReceiptCas(input) {
      const deliveredAt = input.status === SUPPLEMENT_STATUS.DELIVERED ? input.now : null;
      const attemptInc = input.attempted === false ? 0 : 1;
      let res;
      try {
        res = db
          .prepare(
            `UPDATE run_supplements
                SET status = ?,
                    attempts = attempts + ?,
                    failure_reason = ?,
                    error_detail = ?,
                    updated_at = ?,
                    delivered_at = ?
              WHERE id = ?
                AND dispatch_gen = ?
                AND status IN (?, ?)`,
          )
          .run(
            input.status,
            attemptInc,
            input.failureReason ?? null,
            input.errorDetail ?? null,
            input.now,
            deliveredAt,
            input.id,
            Number(input.dispatchGen),
            SUPPLEMENT_STATUS.PENDING,
            SUPPLEMENT_STATUS.RETRYABLE,
          );
      } catch (err) {
        throw mapSqliteError(err, { op: "supplements.updateReceiptCas", table: "run_supplements" });
      }
      const current = supplementFromRow(
        db.prepare(`SELECT ${SELECT_LIST} FROM run_supplements WHERE id = ?`).get(input.id),
      );
      if (current === null) {
        throw new DomainError(ERROR_CODE.NOT_FOUND, {
          message: `no supplement ${input.id}`,
          details: { id: input.id },
        });
      }
      if (Number(res.changes ?? 0) === 0) {
        if (Number(current.dispatchGen) !== Number(input.dispatchGen)) {
          throw new DomainError(ERROR_CODE.SESSION_STALE_DISPATCH, {
            message: `supplement ${input.id} belongs to dispatch generation ${current.dispatchGen}, not ${input.dispatchGen}`,
            details: {
              id: input.id,
              currentDispatchGen: current.dispatchGen,
              expectedDispatchGen: Number(input.dispatchGen),
            },
          });
        }
        throw new DomainError(ERROR_CODE.INVALID_TRANSITION, {
          message: `supplement ${input.id} is already ${current.status} and cannot transition to ${input.status}`,
          details: { id: input.id, from: current.status, to: input.status },
        });
      }
      return { updated: true, supplement: current };
    },

    /**
     * Settle all open (`pending` / `retryable`) supplements for one run
     * `(sessionId, dispatchGen)` as `failed (run_ended)` without incrementing
     * `attempts`. Called inside `closeSession`'s transaction so session close
     * and dead-session reaping close open supplements atomically.
     *
     * @param {{sessionId: string, dispatchGen: number, now: string}} input
     * @returns {object[]} the settled supplement DTOs (for `supplement_receipt` activity emission)
     */
    failOpenForRun(input) {
      const openRows = db
        .prepare(
          `SELECT id FROM run_supplements
            WHERE session_id = ?
              AND dispatch_gen = ?
              AND status IN (?, ?)
            ORDER BY seq ASC`,
        )
        .all(
          input.sessionId,
          Number(input.dispatchGen),
          SUPPLEMENT_STATUS.PENDING,
          SUPPLEMENT_STATUS.RETRYABLE,
        );
      if (openRows.length === 0) return [];
      const ids = openRows.map((r) => r.id);
      try {
        db.prepare(
          `UPDATE run_supplements
              SET status = ?,
                  failure_reason = ?,
                  error_detail = COALESCE(error_detail, ?),
                  updated_at = ?,
                  delivered_at = NULL
            WHERE session_id = ?
              AND dispatch_gen = ?
              AND status IN (?, ?)`,
        ).run(
          SUPPLEMENT_STATUS.FAILED,
          SUPPLEMENT_FAILURE_REASON.RUN_ENDED,
          "session closed before supplement was delivered",
          input.now,
          input.sessionId,
          Number(input.dispatchGen),
          SUPPLEMENT_STATUS.PENDING,
          SUPPLEMENT_STATUS.RETRYABLE,
        );
      } catch (err) {
        throw mapSqliteError(err, { op: "supplements.failOpenForRun", table: "run_supplements" });
      }
      const placeholders = ids.map(() => "?").join(", ");
      return db
        .prepare(`SELECT ${SELECT_LIST} FROM run_supplements WHERE id IN (${placeholders}) ORDER BY seq ASC`)
        .all(...ids)
        .map(supplementFromRow);
    },
  };
}
