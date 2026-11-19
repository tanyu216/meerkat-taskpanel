/**
 * Contract: the evolution card's shape (ADR 0027, P1).
 *
 * Everything here is driven straight into SQL — no service layer — so the
 * database is proven to be the guarantee, not a second implementation that
 * happens to agree with the command layer today:
 *
 *   * `kind='evolution'` carries a well-formed brief; every other kind carries
 *     `'{}'`;
 *   * every criterion is in the acceptance baseline (the service writes both
 *     from one string);
 *   * after `frozen_at`, the criteria list only grows;
 *   * an evolution with a non-terminal child cannot be `canceled`;
 *   * `awaiting` follows the standard state machine — no evolution-only rule;
 *   * the container `todo → in_review` delivery edge owes a current-round
 *     report, exactly as the epic's does.
 */

import assert from "node:assert/strict";
import test, { after, describe, it } from "node:test";

import {
  TS,
  cleanupTempDirs,
  createTempBoard,
  insertProject,
  insertTask,
  insertReport,
  reasonCode,
} from "../helpers/sqlite-fixture.mjs";

after(cleanupTempDirs);

const CRITERION = "criterion";
const CRITERION_2 = "criterion 2";

/** A complete, legal brief. */
const brief = (overrides = {}) => ({
  goal: "the goal",
  criteria: [CRITERION],
  evaluation: { [CRITERION]: "review" },
  slice_rounds: 12,
  max_rounds: 12,
  frozen_by: "Terry",
  frozen_at: TS,
  ...overrides,
});

/** Seed one evolution card whose brief and baseline agree. */
function seedEvolution(db, { evolution = brief(), acceptance = [CRITERION], status = "todo" } = {}) {
  insertProject(db);
  insertTask(db, {
    id: "evo",
    identifier: "PROJ-EVO",
    kind: "evolution",
    status,
    evolution_json: JSON.stringify(evolution),
    acceptance_json: JSON.stringify(acceptance),
    acceptance_revision: 1,
  });
}

/** Insert an evolution's brief raw, reporting its reason code. */
function setBrief(db, id, evolution, extra = {}) {
  const sets = ["evolution_json = ?"];
  const values = [JSON.stringify(evolution)];
  if (extra.acceptance !== undefined) {
    sets.push("acceptance_json = ?", "acceptance_revision = acceptance_revision + 1");
    values.push(JSON.stringify(extra.acceptance));
  }
  return reasonCode(() =>
    db.prepare(`UPDATE tasks SET ${sets.join(", ")} WHERE id = ?`).run(...values, id),
  );
}

describe("contract/evolution-shape — the brief's shape", () => {
  it("lets a non-evolution card carry only '{}'", async () => {
    const board = await createTempBoard();
    try {
      insertProject(board.db);
      assert.equal(
        reasonCode(() =>
          insertTask(board.db, {
            id: "t",
            identifier: "PROJ-T",
            evolution_json: JSON.stringify(brief()),
          }),
        ),
        "VALIDATION_FAILED",
      );
      assert.equal(
        reasonCode(() => insertTask(board.db, { id: "t", identifier: "PROJ-T" })),
        "NO_ERROR",
      );
    } finally {
      board.close();
    }
  });

  it("refuses an evolution with an empty brief or a missing goal", async () => {
    const board = await createTempBoard();
    try {
      insertProject(board.db);
      assert.equal(
        reasonCode(() =>
          insertTask(board.db, { id: "e1", identifier: "PROJ-E1", kind: "evolution" }),
        ),
        "NO_ERROR",
        "the fixture's default brief is legal",
      );
      for (const [id, evolution] of [
        ["e2", brief({ goal: "" })],
        ["e3", brief({ goal: null })],
      ]) {
        assert.equal(
          reasonCode(() =>
            insertTask(board.db, {
              id,
              identifier: `PROJ-${id.toUpperCase()}`,
              kind: "evolution",
              evolution_json: JSON.stringify(evolution),
              acceptance_json: JSON.stringify([CRITERION]),
            }),
          ),
          "VALIDATION_FAILED",
          id,
        );
      }
    } finally {
      board.close();
    }
  });

  it("refuses the retired `aim` key: the brief speaks `goal`", async () => {
    const board = await createTempBoard();
    try {
      insertProject(board.db);
      const { goal: _goal, ...rest } = brief();
      assert.equal(
        reasonCode(() =>
          insertTask(board.db, {
            id: "old-key",
            identifier: "PROJ-OLDKEY",
            kind: "evolution",
            evolution_json: JSON.stringify({ aim: "the old spelling", ...rest }),
            acceptance_json: JSON.stringify([CRITERION]),
          }),
        ),
        "VALIDATION_FAILED",
        "0012's trigger reads $.goal only",
      );
    } finally {
      board.close();
    }
  });

  it("bounds criteria at 128 and requires an evaluation for each", async () => {
    const board = await createTempBoard();
    try {
      const many = Array.from({ length: 129 }, (_, i) => `criterion ${i + 1}`);
      const evaluation = Object.fromEntries(many.map((c) => [c, "review"]));
      insertProject(board.db);
      assert.equal(
        reasonCode(() =>
          insertTask(board.db, {
            id: "too-many",
            identifier: "PROJ-MANY",
            kind: "evolution",
            evolution_json: JSON.stringify(brief({ criteria: many, evaluation })),
            acceptance_json: JSON.stringify(many),
          }),
        ),
        "VALIDATION_FAILED",
      );
      assert.equal(
        reasonCode(() =>
          insertTask(board.db, {
            id: "no-eval",
            identifier: "PROJ-NOEVAL",
            kind: "evolution",
            evolution_json: JSON.stringify(brief({ evaluation: {} })),
            acceptance_json: JSON.stringify([CRITERION]),
          }),
        ),
        "VALIDATION_FAILED",
      );
      assert.equal(
        reasonCode(() =>
          insertTask(board.db, {
            id: "many-ok",
            identifier: "PROJ-MANYOK",
            kind: "evolution",
            evolution_json: JSON.stringify(
              brief({ criteria: many.slice(0, 128), evaluation }),
            ),
            acceptance_json: JSON.stringify(many.slice(0, 128)),
          }),
        ),
        "NO_ERROR",
        "128 is inside the ceiling",
      );
    } finally {
      board.close();
    }
  });

  it("bounds slice_rounds and max_rounds", async () => {
    const board = await createTempBoard();
    try {
      insertProject(board.db);
      for (const [id, evolution] of [
        ["s0", brief({ slice_rounds: 0 })],
        ["s13", brief({ slice_rounds: 13 })],
        ["m0", brief({ max_rounds: 0 })],
        ["m65", brief({ max_rounds: 65 })],
      ]) {
        assert.equal(
          reasonCode(() =>
            insertTask(board.db, {
              id,
              identifier: `PROJ-${id.toUpperCase()}`,
              kind: "evolution",
              evolution_json: JSON.stringify(evolution),
              acceptance_json: JSON.stringify([CRITERION]),
            }),
          ),
          "VALIDATION_FAILED",
          id,
        );
      }
    } finally {
      board.close();
    }
  });

  it("keeps every criterion in the acceptance baseline", async () => {
    const board = await createTempBoard();
    try {
      insertProject(board.db);
      assert.equal(
        reasonCode(() =>
          insertTask(board.db, {
            id: "evo",
            identifier: "PROJ-EVO",
            kind: "evolution",
            acceptance_json: "[]",
          }),
        ),
        "VALIDATION_FAILED",
        "an evolution's criteria must be its baseline from the first write",
      );

      seedEvolution(board.db);
      const next = brief({
        criteria: [CRITERION, CRITERION_2],
        evaluation: { [CRITERION]: "review", [CRITERION_2]: "review" },
      });
      assert.equal(
        setBrief(board.db, "evo", next),
        "VALIDATION_FAILED",
        "a criterion absent from the baseline is refused",
      );
      assert.equal(
        setBrief(board.db, "evo", next, { acceptance: [CRITERION, CRITERION_2] }),
        "NO_ERROR",
        "writing both in one statement is the service's shape",
      );
    } finally {
      board.close();
    }
  });
});

describe("contract/evolution-shape — the parent matrix", () => {
  /** Add one parent edge, reporting its reason code. */
  const addParent = (db, source, target) =>
    reasonCode(() =>
      db
        .prepare(
          "INSERT INTO task_relations(relation_type, source_task_id, target_task_id, created_at) VALUES ('parent', ?, ?, ?)",
        )
        .run(source, target, TS),
    );

  /** One card per role in the matrix under a fresh project. */
  function kinds(db) {
    insertProject(db);
    insertTask(db, { id: "task", identifier: "PROJ-TASK" });
    insertTask(db, { id: "task2", identifier: "PROJ-TASK2" });
    insertTask(db, { id: "epic", identifier: "PROJ-EPIC", kind: "epic" });
    insertTask(db, { id: "evo", identifier: "PROJ-EVO", kind: "evolution" });
    insertTask(db, { id: "evo2", identifier: "PROJ-EVO2", kind: "evolution" });
  }

  it("allows epic → task|evolution and evolution → task", async () => {
    const board = await createTempBoard();
    try {
      kinds(board.db);
      assert.equal(addParent(board.db, "epic", "task"), "NO_ERROR");
      assert.equal(addParent(board.db, "epic", "evo"), "NO_ERROR");
      assert.equal(addParent(board.db, "evo", "task2"), "NO_ERROR");
    } finally {
      board.close();
    }
  });

  it("refuses a task parent, a nested evolution and an evolution parent above", async () => {
    const board = await createTempBoard();
    try {
      kinds(board.db);
      assert.equal(addParent(board.db, "task", "task2"), "VALIDATION_FAILED", "task → task");
      assert.equal(addParent(board.db, "task", "evo"), "VALIDATION_FAILED", "task → evolution");
      assert.equal(addParent(board.db, "evo", "evo2"), "VALIDATION_FAILED", "evolution → evolution");
      assert.equal(addParent(board.db, "evo", "epic"), "VALIDATION_FAILED", "evolution → epic");
      assert.equal(board.db.prepare("SELECT COUNT(*) FROM task_relations").get()["COUNT(*)"], 0);
    } finally {
      board.close();
    }
  });

  it("keeps a review card out of both ends", async () => {
    const board = await createTempBoard();
    try {
      kinds(board.db);
      insertTask(board.db, {
        id: "review",
        identifier: "PROJ-REVIEW",
        review_of_id: "task",
        acceptance_mode: "off",
      });
      assert.equal(addParent(board.db, "review", "task2"), "VALIDATION_FAILED", "a review is no parent");
      assert.equal(addParent(board.db, "epic", "review"), "VALIDATION_FAILED", "and no child");
    } finally {
      board.close();
    }
  });
});

describe("contract/evolution-shape — an unfrozen draft never leaves backlog", () => {
  /** The same legal brief, with no person's freeze stamp. */
  const draft = (overrides = {}) => {
    const { frozen_by: _by, frozen_at: _at, ...rest } = brief(overrides);
    return rest;
  };

  /** Insert the draft raw; `insertTask` would otherwise fill a frozen default. */
  const seedDraft = (db, { id = "draft", status = "backlog" } = {}) =>
    insertTask(db, {
      id,
      identifier: `PROJ-${id.toUpperCase()}`,
      kind: "evolution",
      status,
      evolution_json: JSON.stringify(draft()),
      acceptance_json: JSON.stringify([CRITERION]),
    });

  it("accepts a backlog draft and refuses a draft that would run", async () => {
    const board = await createTempBoard();
    try {
      insertProject(board.db);
      assert.equal(
        reasonCode(() => seedDraft(board.db)),
        "NO_ERROR",
        "backlog is the draft state",
      );
      assert.equal(
        reasonCode(() => seedDraft(board.db, { id: "running", status: "todo" })),
        "VALIDATION_FAILED",
        "an execution status needs the person's freeze",
      );
      assert.equal(
        reasonCode(() => seedDraft(board.db, { id: "abandoned", status: "canceled" })),
        "NO_ERROR",
        "a draft may still be abandoned",
      );
    } finally {
      board.close();
    }
  });

  it("refuses releasing the draft until frozen_at is written", async () => {
    const board = await createTempBoard();
    try {
      insertProject(board.db);
      seedDraft(board.db);
      const move = (to) =>
        reasonCode(() =>
          board.db.prepare("UPDATE tasks SET status = ? WHERE id = 'draft'").run(to),
        );
      assert.equal(move("todo"), "VALIDATION_FAILED");
      assert.equal(move("canceled"), "NO_ERROR");

      // Freezing is an ordinary brief update; the release then follows.
      assert.equal(
        reasonCode(() =>
          board.db
            .prepare("UPDATE tasks SET evolution_json = ? WHERE id = 'draft'")
            .run(JSON.stringify(brief())),
        ),
        "NO_ERROR",
      );
      assert.equal(move("todo"), "NO_ERROR");
    } finally {
      board.close();
    }
  });

  it("refuses clearing the freeze on a card that is no longer a draft", async () => {
    const board = await createTempBoard();
    try {
      seedEvolution(board.db);
      assert.equal(
        reasonCode(() =>
          board.db
            .prepare("UPDATE tasks SET evolution_json = ? WHERE id = 'evo'")
            .run(JSON.stringify(draft())),
        ),
        "VALIDATION_FAILED",
      );
    } finally {
      board.close();
    }
  });
});

describe("contract/evolution-shape — the criteria only grow after the freeze", () => {
  it("refuses removing a frozen criterion, and allows appending one", async () => {
    const board = await createTempBoard();
    try {
      seedEvolution(board.db, {
        evolution: brief({ criteria: [CRITERION, CRITERION_2], evaluation: { [CRITERION]: "review", [CRITERION_2]: "review" } }),
        acceptance: [CRITERION, CRITERION_2],
      });

      // Drop one criterion but keep a legal brief — only the append-only rule
      // is left to speak.
      const shrunk = brief();
      assert.equal(
        setBrief(board.db, "evo", shrunk, { acceptance: [CRITERION] }),
        "ACCEPTANCE_SNAPSHOT_IMMUTABLE",
      );

      const grown = brief({
        criteria: [CRITERION, CRITERION_2],
        evaluation: { [CRITERION]: "review", [CRITERION_2]: "review" },
      });
      assert.equal(setBrief(board.db, "evo", grown, { acceptance: [CRITERION, CRITERION_2] }), "NO_ERROR");
    } finally {
      board.close();
    }
  });

});

describe("contract/evolution-shape — cancel and the standard state machine", () => {
  it("refuses canceling an evolution with a non-terminal child", async () => {
    const board = await createTempBoard();
    try {
      seedEvolution(board.db);
      insertTask(board.db, { id: "child", identifier: "PROJ-CHILD" });
      board.db
        .prepare("INSERT INTO task_relations(relation_type, source_task_id, target_task_id, created_at) VALUES ('parent', ?, ?, ?)")
        .run("evo", "child", TS);

      assert.equal(
        reasonCode(() => board.db.prepare("UPDATE tasks SET status = 'canceled' WHERE id = 'evo'").run()),
        "CHILDREN_OPEN",
      );
      board.db.prepare("UPDATE tasks SET status = 'canceled' WHERE id = 'child'").run();
      assert.equal(
        reasonCode(() => board.db.prepare("UPDATE tasks SET status = 'canceled' WHERE id = 'evo'").run()),
        "NO_ERROR",
      );
    } finally {
      board.close();
    }
  });

  it("follows the standard awaiting rules — neither forced nor forbidden", async () => {
    const board = await createTempBoard();
    try {
      seedEvolution(board.db, { status: "in_progress" });
      assert.equal(
        reasonCode(() => board.db.prepare("UPDATE tasks SET status = 'awaiting' WHERE id = 'evo'").run()),
        "NO_ERROR",
      );
      assert.equal(
        reasonCode(() => board.db.prepare("UPDATE tasks SET status = 'in_review' WHERE id = 'evo'").run()),
        "INVALID_TRANSITION",
        "awaiting → in_review is the delivery-gate bypass, for every kind",
      );
    } finally {
      board.close();
    }
  });

  it("opens the container todo → in_review only with a current-round report", async () => {
    const board = await createTempBoard();
    try {
      seedEvolution(board.db);
      const move = () =>
        reasonCode(() => board.db.prepare("UPDATE tasks SET status = 'in_review' WHERE id = 'evo'").run());
      assert.equal(move(), "REPORT_REQUIRED");
      insertReport(board.db, { task_id: "evo", round: 1 });
      assert.equal(move(), "NO_ERROR");
    } finally {
      board.close();
    }
  });
});
