/**
 * Contract & core tests for Run Steering (BM-12 · migration 0019 · ADR 0056).
 *
 * Covers:
 *   1. Bidirectional SQL `CASE` parity against foundation vocabularies.
 *   2. All six SQLite triggers enforced even under direct SQL writes.
 *   3. Core command invariants (`createSupplement`, `listSupplements`,
 *      `getSupplement`, `recordSupplementReceipt`), `idem` idempotency,
 *      per-run quota (effective vs total), `can_supplement=false` preflight,
 *      and atomic settlement on `closeSession` / `reapDeadSessions`.
 */

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, it } from "node:test";

import { openBoard } from "../../src/core/index.mjs";
import { mapSqliteError } from "../../src/core/storage/sqlite-errors.mjs";
import {
  ACTIVITY_EVENT,
  SESSION_STATUS,
  SUPPLEMENT_AUTHOR_KIND,
  SUPPLEMENT_AUTHOR_KINDS,
  SUPPLEMENT_FAILURE_REASON,
  SUPPLEMENT_FAILURE_REASONS,
  SUPPLEMENT_STATUS,
  SUPPLEMENT_STATUSES,
} from "../../src/foundation/board-vocabulary.mjs";
import { BOARD_ACTOR_ID, DIRECTOR_ACTOR_ID, HUMAN_KIND, SYSTEM_KIND } from "../../src/foundation/constants.mjs";
import { ERROR_CODE } from "../../src/foundation/errors.mjs";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const MIGRATION_0019 = readFileSync(
  resolve(ROOT, "src/core/storage/migrations/0019_run_supplements.sql"),
  "utf8",
);

function extractCaseLiterals(sql, column) {
  const re = new RegExp(`CASE\\s+${column}([\\s\\S]*?)\\bEND\\b`, "i");
  const match = re.exec(sql);
  assert.ok(match, `missing CASE ${column} block in 0019_run_supplements.sql`);
  return [...match[1].matchAll(/WHEN\s+'([^']+)'\s+THEN\s+1/g)].map((m) => m[1]);
}

async function setupBoard(env = {}) {
  const dir = mkdtempSync(join(tmpdir(), "tp-supplements-"));
  const board = await openBoard({
    dataDir: dir,
    pointer: false,
    env: { ...process.env, ...env },
  });
  const project = board.commands.createProject({
    id: "TP",
    name: "Test",
    actor: { kind: HUMAN_KIND, id: "Terry" },
  });
  const created = board.commands.createTask({
    projectId: project.id,
    title: "Steerable task",
    assignee: "Developer",
    actor: { kind: HUMAN_KIND, id: "Terry" },
  });
  const task = created.task ?? created;
  board.commands.claim({
    id: task.id,
    actor: { kind: "claude", id: "Developer" },
  });
  const session = board.commands.registerSession({
    taskId: task.id,
    seg: "worker",
    owner: "Developer",
    ownerKind: "claude",
    sessionId: "sess-dev-1",
    phase: "worker",
    pid: process.pid,
    status: SESSION_STATUS.RUNNING,
    meta: { loop: "loop-host-a", can_supplement: "true", native_session_id: "native-1" },
    actor: { kind: SYSTEM_KIND, id: BOARD_ACTOR_ID },
  });
  return {
    dir,
    board,
    task,
    session,
    cleanup() {
      board.close();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

describe("contract/supplements — SQL CASE parity", () => {
  it("matches SUPPLEMENT_AUTHOR_KINDS, SUPPLEMENT_STATUSES, and SUPPLEMENT_FAILURE_REASONS", () => {
    assert.deepEqual(extractCaseLiterals(MIGRATION_0019, "author_kind"), [...SUPPLEMENT_AUTHOR_KINDS]);
    assert.deepEqual(extractCaseLiterals(MIGRATION_0019, "status"), [...SUPPLEMENT_STATUSES]);
    assert.deepEqual(
      extractCaseLiterals(MIGRATION_0019, "failure_reason"),
      [...SUPPLEMENT_FAILURE_REASONS],
    );
  });
});

describe("contract/supplements — database triggers (direct SQL)", () => {
  it("blocks agent author, non-Director system author, and self-steering owner", async () => {
    const { board, task, session, cleanup } = await setupBoard();
    try {
      const now = board.ctx.now();
      const devActor = board.repos.dictionary.upsert({
        kind: "assignee",
        normalizedName: "developer",
        displayName: "Developer",
        now,
      }).entry;
      const boardActor = board.repos.dictionary.upsert({
        kind: "assignee",
        normalizedName: "board",
        displayName: "Board",
        now,
      }).entry;
      const directorActor = board.repos.dictionary.upsert({
        kind: "assignee",
        normalizedName: "director",
        displayName: "Director",
        now,
      }).entry;

      const rawInsert = (id, seq, authorKind, authorId) => {
        try {
          board.db
            .prepare(
              `INSERT INTO run_supplements
                (id, task_id, session_id, dispatch_gen, seq, body, author_kind, author_id, status, attempts, created_at, updated_at)
               VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'pending', 0, ?, ?)`,
            )
            .run(id, task.id, session.id, session.dispatchGen, seq, "focus on tests", authorKind, authorId, now, now);
        } catch (err) {
          throw mapSqliteError(err, { table: "run_supplements" });
        }
      };

      assert.throws(
        () => rawInsert("s-agent", 1, "claude", devActor.id),
        (err) => err.code === ERROR_CODE.SUPPLEMENT_SELF_STEER_FORBIDDEN,
      );
      assert.throws(
        () => rawInsert("s-board", 1, SUPPLEMENT_AUTHOR_KIND.SYSTEM, boardActor.id),
        (err) => err.code === ERROR_CODE.SUPPLEMENT_SELF_STEER_FORBIDDEN,
      );
      assert.throws(
        () => rawInsert("s-self-human", 1, SUPPLEMENT_AUTHOR_KIND.HUMAN, devActor.id),
        (err) => err.code === ERROR_CODE.SUPPLEMENT_SELF_STEER_FORBIDDEN,
      );
      // Director steering Developer succeeds.
      rawInsert("s-dir-ok", 1, SUPPLEMENT_AUTHOR_KIND.SYSTEM, directorActor.id);
      assert.equal(board.repos.supplements.get("s-dir-ok").status, SUPPLEMENT_STATUS.PENDING);
    } finally {
      cleanup();
    }
  });

  it("enforces running session + dispatch_gen, 10-row hard cap, immutability, CAS receipt, and no delete", async () => {
    const { board, task, session, cleanup } = await setupBoard();
    try {
      const now = board.ctx.now();
      const humanActor = board.repos.dictionary.upsert({
        kind: "reporter",
        normalizedName: "terry",
        displayName: "Terry",
        now,
      }).entry;

      const rawInsert = (id, seq, dispatchGen = session.dispatchGen) => {
        try {
          board.db
            .prepare(
              `INSERT INTO run_supplements
                (id, task_id, session_id, dispatch_gen, seq, body, author_kind, author_id, status, attempts, created_at, updated_at)
               VALUES (?, ?, ?, ?, ?, ?, 'human', ?, 'pending', 0, ?, ?)`,
            )
            .run(id, task.id, session.id, dispatchGen, seq, `steer ${seq}`, humanActor.id, now, now);
        } catch (err) {
          throw mapSqliteError(err, { table: "run_supplements" });
        }
      };

      // Wrong dispatch_gen refused by tr_supplements_require_running.
      assert.throws(
        () => rawInsert("s-wrong-gen", 1, session.dispatchGen + 1),
        (err) => err.code === ERROR_CODE.NO_INFLIGHT_RUN,
      );

      // Insert up to hard ceiling (10); 11th refused by tr_supplements_run_cap.
      for (let seq = 1; seq <= 10; seq += 1) {
        rawInsert(`s-${seq}`, seq);
      }
      assert.throws(
        () => rawInsert("s-11", 11),
        (err) => err.code === ERROR_CODE.SUPPLEMENT_CAP_REACHED,
      );

      // Immutable body refused by tr_supplements_immutable_fields.
      assert.throws(
        () => {
          try {
            board.db.prepare("UPDATE run_supplements SET body = 'tampered' WHERE id = 's-1'").run();
          } catch (err) {
            throw mapSqliteError(err);
          }
        },
        (err) => err.code === ERROR_CODE.IMMUTABLE_RECORD,
      );

      // Delete refused by tr_supplements_no_delete.
      assert.throws(
        () => {
          try {
            board.db.prepare("DELETE FROM run_supplements WHERE id = 's-1'").run();
          } catch (err) {
            throw mapSqliteError(err);
          }
        },
        (err) => err.code === ERROR_CODE.IMMUTABLE_RECORD,
      );

      // Valid pending -> delivered, then terminal update refused by tr_supplements_receipt_transition.
      board.db
        .prepare(
          "UPDATE run_supplements SET status = 'delivered', attempts = 1, delivered_at = ?, updated_at = ? WHERE id = 's-1'",
        )
        .run(now, now);
      assert.throws(
        () => {
          try {
            board.db
              .prepare(
                "UPDATE run_supplements SET status = 'failed', failure_reason = 'timeout', delivered_at = NULL, updated_at = ? WHERE id = 's-1'",
              )
              .run(now);
          } catch (err) {
            throw mapSqliteError(err);
          }
        },
        (err) => err.code === ERROR_CODE.INVALID_TRANSITION,
      );
    } finally {
      cleanup();
    }
  });
});

describe("core/commands/supplements — full lifecycle & invariants", () => {
  it("supports human & Director create, idem replay, quota cap, receipt CAS, and atomic closeSession settlement", async () => {
    const { board, task, session, cleanup } = await setupBoard({
      MEERKAT_TASKPANEL_MAX_SUPPLEMENTS_PER_RUN: "2",
    });
    try {
      // Agent self-steer refused.
      assert.throws(
        () =>
          board.commands.createSupplement({
            taskId: task.id,
            body: "self steer",
            actor: { kind: "claude", id: "Developer" },
          }),
        (err) => err.code === ERROR_CODE.SUPPLEMENT_SELF_STEER_FORBIDDEN,
      );

      // Request carrying target session's own X-Taskctl-Session refused even as human.
      assert.throws(
        () =>
          board.commands.createSupplement({
            taskId: task.id,
            body: "spoofed self steer",
            actor: { kind: HUMAN_KIND, id: "Terry" },
            requestSessionId: "native-1",
          }),
        (err) => err.code === ERROR_CODE.SUPPLEMENT_SELF_STEER_FORBIDDEN,
      );

      // Human creates #1 with idem.
      const first = board.commands.createSupplement({
        taskId: task.id,
        body: "Please also check edge case X",
        idem: "idem-1",
        actor: { kind: HUMAN_KIND, id: "Terry" },
      });
      assert.equal(first.idempotent, false);
      assert.equal(first.supplement.seq, 1);
      assert.deepEqual(first.runCap, { used: 1, limit: 2 });

      // Idempotent retry returns same row without bumping seq or quota.
      const replay = board.commands.createSupplement({
        taskId: task.id,
        body: "Please also check edge case X",
        idem: "idem-1",
        actor: { kind: HUMAN_KIND, id: "Terry" },
      });
      assert.equal(replay.idempotent, true);
      assert.equal(replay.supplement.id, first.supplement.id);
      assert.deepEqual(replay.runCap, { used: 1, limit: 2 });

      // Director creates #2.
      const second = board.commands.createSupplement({
        taskId: task.id,
        body: "Director guidance: keep API additive",
        actor: { kind: SYSTEM_KIND, id: DIRECTOR_ACTOR_ID },
      });
      assert.equal(second.supplement.seq, 2);
      assert.deepEqual(second.runCap, { used: 2, limit: 2 });

      // Cap reached at 2/2.
      assert.throws(
        () =>
          board.commands.createSupplement({
            taskId: task.id,
            body: "Third guidance blocked",
            actor: { kind: HUMAN_KIND, id: "Terry" },
          }),
        (err) => err.code === ERROR_CODE.SUPPLEMENT_CAP_REACHED,
      );

      // Non-Board actor cannot write receipt.
      assert.throws(
        () =>
          board.commands.recordSupplementReceipt({
            id: first.supplement.id,
            status: SUPPLEMENT_STATUS.DELIVERED,
            dispatchGen: session.dispatchGen,
            actor: { kind: HUMAN_KIND, id: "Terry" },
          }),
        (err) => err.code === ERROR_CODE.SUPPLEMENT_SELF_STEER_FORBIDDEN,
      );

      // Board moves #1 pending -> retryable -> failed; failed frees effective quota!
      const retried = board.commands.recordSupplementReceipt({
        id: first.supplement.id,
        status: SUPPLEMENT_STATUS.RETRYABLE,
        dispatchGen: session.dispatchGen,
        reason: SUPPLEMENT_FAILURE_REASON.TURN_NOT_READY,
        actor: { kind: SYSTEM_KIND, id: BOARD_ACTOR_ID },
      });
      assert.equal(retried.status, SUPPLEMENT_STATUS.RETRYABLE);
      assert.equal(retried.attempts, 1);

      const failed = board.commands.recordSupplementReceipt({
        id: first.supplement.id,
        status: SUPPLEMENT_STATUS.FAILED,
        dispatchGen: session.dispatchGen,
        reason: SUPPLEMENT_FAILURE_REASON.TIMEOUT,
        error: "adapter timed out",
        actor: { kind: SYSTEM_KIND, id: BOARD_ACTOR_ID },
      });
      assert.equal(failed.status, SUPPLEMENT_STATUS.FAILED);
      assert.equal(failed.attempts, 2);

      // Now effective count is 1/2, so #3 succeeds.
      const third = board.commands.createSupplement({
        taskId: task.id,
        body: "Replacement guidance after failure",
        actor: { kind: HUMAN_KIND, id: "Terry" },
      });
      assert.equal(third.supplement.seq, 3);
      assert.deepEqual(third.runCap, { used: 2, limit: 2 });

      // listSupplements returns activeRun with canSupplement=true and used=2, limit=2.
      const listed = board.commands.listSupplements({ taskId: task.id });
      assert.equal(listed.supplements.length, 3);
      assert.equal(listed.activeRun.sessionId, session.id);
      assert.equal(listed.activeRun.canSupplement, true);
      assert.equal(listed.activeRun.used, 2);
      assert.equal(listed.activeRun.limit, 2);

      // closeSession atomically settles open #2 and #3 to failed(run_ended) with attempts=0
      // and emits supplement_receipt activities for each.
      board.commands.closeSession({
        sessionId: session.id,
        status: SESSION_STATUS.CLOSED,
        actor: { kind: SYSTEM_KIND, id: BOARD_ACTOR_ID },
      });

      const s2 = board.commands.getSupplement({ id: second.supplement.id });
      const s3 = board.commands.getSupplement({ id: third.supplement.id });
      assert.equal(s2.status, SUPPLEMENT_STATUS.FAILED);
      assert.equal(s2.failureReason, SUPPLEMENT_FAILURE_REASON.RUN_ENDED);
      assert.equal(s2.attempts, 0);
      assert.equal(s3.status, SUPPLEMENT_STATUS.FAILED);
      assert.equal(s3.failureReason, SUPPLEMENT_FAILURE_REASON.RUN_ENDED);

      const activities = board.repos.activities.list({ taskId: task.id });
      const receiptEvents = activities.filter((a) => a.event === ACTIVITY_EVENT.SUPPLEMENT_RECEIPT);
      const settledIds = receiptEvents
        .filter((a) => a.changes.failure_reason === SUPPLEMENT_FAILURE_REASON.RUN_ENDED)
        .map((a) => a.changes.supplement_id);
      assert.deepEqual(settledIds, [second.supplement.id, third.supplement.id]);
    } finally {
      cleanup();
    }
  });

  it("refuses createSupplement with 422 SUPPLEMENT_UNSUPPORTED when can_supplement=false and 409 NO_INFLIGHT_RUN on dead pid", async () => {
    const { board, task, cleanup } = await setupBoard();
    try {
      // Update session meta to can_supplement="false".
      board.commands.registerSession({
        taskId: task.id,
        seg: "worker",
        owner: "Developer",
        ownerKind: "claude",
        sessionId: "sess-dev-1",
        pid: process.pid,
        status: SESSION_STATUS.RUNNING,
        meta: { can_supplement: "false" },
        actor: { kind: SYSTEM_KIND, id: BOARD_ACTOR_ID },
      });

      assert.throws(
        () =>
          board.commands.createSupplement({
            taskId: task.id,
            body: "should fail preflight",
            actor: { kind: HUMAN_KIND, id: "Terry" },
          }),
        (err) => err.code === ERROR_CODE.SUPPLEMENT_UNSUPPORTED,
      );

      // Dead pid fails with NO_INFLIGHT_RUN via isSessionLive.
      assert.throws(
        () =>
          board.commands.createSupplement({
            taskId: task.id,
            body: "dead pid",
            actor: { kind: HUMAN_KIND, id: "Terry" },
            isAlive: () => false,
          }),
        (err) => err.code === ERROR_CODE.NO_INFLIGHT_RUN,
      );
    } finally {
      cleanup();
    }
  });
});
