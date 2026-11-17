/**
 * Contract: the parent matrix (ADR 0027).
 *
 * A `parent` edge's source is a **container**, and the rule is a widening of
 * the epic one (ADR 0027):
 *
 *   epic      → task | epic | evolution   (epic's children are unchanged)
 *   evolution → task                      (no nested containers)
 *
 * The domain half is `assertParentIsContainer` (a read, checked by
 * `relation.mjs`); the guarantee is `tr_rel_parent_container` (0009, replacing
 * the epic-only 0010 trigger). This file drives the rule straight into SQL — no
 * service layer — so the two halves are proven to be the same rule, not merely
 * two implementations that happen to agree today:
 *
 *   * `task → *` is refused with `VALIDATION_FAILED`, the same code
 *     `assertParentIsContainer` raises;
 *   * an evolution's child must be a `task`: `evolution → epic` and
 *     `evolution → evolution` are refused;
 *   * dropping the trigger lets a refused write through (the red half of the
 *     red→green counter-proof);
 *   * `epic → task|epic|evolution` and `evolution → task` pass;
 *   * the guard stays disjoint from the 0002 guards (self-reference, cross-
 *     project, missing endpoints).
 */

import assert from "node:assert/strict";
import test, { after, describe, it } from "node:test";

import {
  TS,
  cleanupTempDirs,
  countRows,
  createTempBoard,
  insertProject,
  insertTask,
  reasonCode,
} from "../helpers/sqlite-fixture.mjs";

after(cleanupTempDirs);

/** Insert a raw `parent` edge and report its reason code. */
const addParent = (db, source, target) =>
  reasonCode(() =>
    db
      .prepare(
        "INSERT INTO task_relations(relation_type, source_task_id, target_task_id, created_at) VALUES ('parent', ?, ?, ?)",
      )
      .run(source, target, TS),
  );

/** Seed one card per kind under a fresh project, returning the ids. */
function kinds(db) {
  insertProject(db);
  insertTask(db, { id: "task", identifier: "PROJ-TASK" });
  insertTask(db, { id: "epic", identifier: "PROJ-EPIC", kind: "epic" });
  insertTask(db, { id: "evolution", identifier: "PROJ-EVO", kind: "evolution" });
  insertTask(db, { id: "evolution2", identifier: "PROJ-EVO2", kind: "evolution" });
  insertTask(db, { id: "epic2", identifier: "PROJ-EPIC2", kind: "epic" });
  insertTask(db, { id: "task2", identifier: "PROJ-TASK2" });
}

describe("contract/parent-epic — the container parent matrix (0009)", () => {
  it("installs a BEFORE INSERT trigger on task_relations", async () => {
    const board = await createTempBoard();
    try {
      const trigger = board.db
        .prepare("SELECT sql FROM sqlite_master WHERE type = 'trigger' AND name = 'tr_rel_parent_container'")
        .get();
      assert.ok(trigger, "tr_rel_parent_container must exist");
      assert.match(trigger.sql, /BEFORE INSERT ON task_relations/);
      assert.match(trigger.sql, /kind/i);
      assert.equal(
        board.db
          .prepare("SELECT sql FROM sqlite_master WHERE type = 'trigger' AND name = 'tr_rel_parent_epic'")
          .get(),
        undefined,
        "the epic-only trigger is replaced, not duplicated",
      );
    } finally {
      board.close();
    }
  });

  it("refuses a task → task parent edge with the domain's VALIDATION_FAILED", async () => {
    const board = await createTempBoard();
    try {
      kinds(board.db);
      assert.equal(addParent(board.db, "task", "task2"), "VALIDATION_FAILED");
      assert.equal(countRows(board.db, "task_relations"), 0, "nothing was written");
    } finally {
      board.close();
    }
  });

  it("is the thing that blocks it: with the trigger dropped, the same write succeeds (red)", async () => {
    const board = await createTempBoard();
    try {
      kinds(board.db);
      assert.equal(addParent(board.db, "task", "task2"), "VALIDATION_FAILED", "green: the guard fires");
      board.db.prepare("DROP TRIGGER tr_rel_parent_container").run();
      assert.equal(addParent(board.db, "task", "task2"), "NO_ERROR", "red: without 0009 the schema allows it");
      assert.equal(countRows(board.db, "task_relations"), 1);
    } finally {
      board.close();
    }
  });

  it("allows epic → task|epic|evolution and evolution → task", async () => {
    const board = await createTempBoard();
    try {
      kinds(board.db);
      assert.equal(addParent(board.db, "epic", "task"), "NO_ERROR");
      assert.equal(addParent(board.db, "epic", "evolution"), "NO_ERROR");
      assert.equal(addParent(board.db, "evolution", "task2"), "NO_ERROR");
      assert.equal(addParent(board.db, "epic2", "epic"), "NO_ERROR", "nested epics are unchanged");
      assert.equal(countRows(board.db, "task_relations"), 4);
    } finally {
      board.close();
    }
  });

  it("refuses the rest of the matrix — an evolution's child is a task only", async () => {
    const board = await createTempBoard();
    try {
      kinds(board.db);
      assert.equal(addParent(board.db, "evolution", "epic2"), "VALIDATION_FAILED", "evolution → epic");
      assert.equal(addParent(board.db, "evolution", "evolution2"), "VALIDATION_FAILED", "evolution → evolution");
      assert.equal(addParent(board.db, "task", "evolution"), "VALIDATION_FAILED", "a task is never a parent");
      assert.equal(countRows(board.db, "task_relations"), 0);
    } finally {
      board.close();
    }
  });

  it("stays disjoint from the 0002 guards", async () => {
    const board = await createTempBoard();
    try {
      kinds(board.db);
      insertProject(board.db, { id: "other" });
      insertTask(board.db, { id: "z", identifier: "OTHER-Z", project_id: "other" });

      assert.equal(addParent(board.db, "epic", "epic"), "SELF_REFERENCE");
      assert.equal(addParent(board.db, "epic", "z"), "CROSS_PROJECT_RELATION");
      assert.equal(addParent(board.db, "epic", "missing"), "NOT_FOUND", "missing target is a foreign-key problem");
      assert.equal(addParent(board.db, "missing", "epic"), "NOT_FOUND", "missing parent is a foreign-key problem");
      assert.equal(addParent(board.db, "ghost1", "ghost2"), "NOT_FOUND", "a pair of missing ids is still NOT_FOUND");
    } finally {
      board.close();
    }
  });
});
