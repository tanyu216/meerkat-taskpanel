/**
 * The evolution card through the service layer (ADR 0027, P1).
 *
 * The database proves the shape (`test/contract/evolution-shape.test.mjs`).
 * This file proves the *decisions* the schema cannot see: the aim, criteria and
 * safety cap are human-only, the create and update vocabularies differ, an
 * update's criterion append keeps the acceptance baseline in step, and every
 * write rides the caller's `ifVersion`.
 */

import assert from "node:assert/strict";
import test, { after, describe, it } from "node:test";

import { createCommands, createContext } from "../../../src/core/commands/index.mjs";
import { createRepositories } from "../../../src/core/storage/repositories/index.mjs";
import {
  TS,
  cleanupTempDirs,
  withBoard,
} from "../../helpers/sqlite-fixture.mjs";

after(cleanupTempDirs);

const AGENT = { kind: "agent", id: "linus" };
const HUMAN = { kind: "human", id: "Terry" };

/** A board with repositories, commands and one project. */
async function board(fn) {
  return withBoard(({ db }) => {
    const repos = createRepositories(db);
    const ctx = createContext({ db, repos });
    const commands = createCommands(ctx);
    commands.createProject({ id: "proj", name: "Project", actor: HUMAN });
    return fn({ db, repos, ctx, commands });
  });
}

const createEvolution = (commands, overrides = {}) =>
  commands.createTask({
    projectId: "proj",
    title: "Reach the goal",
    kind: "evolution",
    aim: "the goal is reached",
    criterion: ["first criterion", "second criterion"],
    actor: HUMAN,
    ...overrides,
  });

describe("core/commands/evolution — create", () => {
  it("freezes the brief and writes the criteria as the acceptance baseline", async () => {
    await board(({ commands, repos }) => {
      const created = createEvolution(commands);
      const task = repos.tasks.get(created.id);
      assert.equal(task.kind, "evolution");
      assert.equal(task.status, "todo");
      assert.equal(task.evolution.aim, "the goal is reached");
      assert.deepEqual(task.evolution.criteria, ["first criterion", "second criterion"]);
      assert.deepEqual(task.evolution.evaluation, {
        "first criterion": "review",
        "second criterion": "review",
      });
      assert.equal(task.evolution.slice_rounds, 12);
      assert.equal(task.evolution.max_rounds, 12);
      assert.equal(task.evolution.frozen_by, "Terry");
      assert.ok(typeof task.evolution.frozen_at === "string" && task.evolution.frozen_at.length > 0);
      assert.deepEqual(task.acceptance, task.evolution.criteria);
      assert.deepEqual(task.evolution, commands.getTask({ id: created.id }).evolution, "reads back");
    });
  });

  it("de-dupes criteria by acceptance key and honours an explicit safety cap", async () => {
    await board(({ commands, repos }) => {
      const created = createEvolution(commands, {
        criterion: ["one", " ONE ", "two"],
        maxRounds: 20,
      });
      const task = repos.tasks.get(created.id);
      assert.deepEqual(task.evolution.criteria, ["one", "two"]);
      assert.equal(task.evolution.max_rounds, 20);
    });
  });

  it("refuses an agent that writes the human's decision", async () => {
    await board(({ commands }) => {
      for (const field of [{ aim: "an agent's goal" }, { criterion: ["c"] }, { maxRounds: 3 }]) {
        assert.throws(() => createEvolution(commands, { ...field, actor: AGENT }), {
          code: "VALIDATION_FAILED",
        });
      }
    });
  });

  it("refuses an evolution with no aim and an aim on a plain task", async () => {
    await board(({ commands }) => {
      assert.throws(
        () => createEvolution(commands, { aim: undefined }),
        { code: "VALIDATION_FAILED" },
      );
      assert.throws(
        () => commands.createTask({ projectId: "proj", title: "plain", aim: "x", actor: HUMAN }),
        { code: "VALIDATION_FAILED" },
      );
    });
  });

  it("refuses the hard safety cap", async () => {
    await board(({ commands }) => {
      assert.throws(() => createEvolution(commands, { maxRounds: 65 }), { code: "VALIDATION_FAILED" });
    });
  });
});

describe("core/commands/evolution — update", () => {
  it("lets a human append a criterion to both the brief and the baseline", async () => {
    await board(({ commands, repos }) => {
      const created = createEvolution(commands);
      const updated = commands.updateTask({
        id: created.id,
        criterion: ["third criterion"],
        actor: HUMAN,
        ifVersion: created.version,
      });
      assert.deepEqual(updated.evolution.criteria, [
        "first criterion",
        "second criterion",
        "third criterion",
      ]);
      assert.deepEqual(updated.acceptance, updated.evolution.criteria);
      assert.equal(updated.acceptanceRevision, 2, "the baseline grew once");
      assert.equal(repos.tasks.get(created.id).evolution.criteria.length, 3);
    });
  });

  it("lets a director record the checkpoint cadence, but not touch the aim", async () => {
    await board(({ commands }) => {
      const created = createEvolution(commands);
      const sliced = commands.updateTask({
        id: created.id,
        sliceRounds: 6,
        actor: AGENT,
        ifVersion: created.version,
      });
      assert.equal(sliced.evolution.slice_rounds, 6);
      assert.throws(
        () => commands.updateTask({ id: created.id, aim: "a new goal", actor: AGENT }),
        { code: "VALIDATION_FAILED" },
      );
    });
  });

  it("refuses evolution edits on a non-evolution card", async () => {
    await board(({ commands }) => {
      const task = commands.createTask({ projectId: "proj", title: "plain", actor: AGENT });
      assert.throws(
        () => commands.updateTask({ id: task.id, sliceRounds: 3, actor: AGENT }),
        { code: "VALIDATION_FAILED" },
      );
    });
  });

  it("guards the brief with the caller's ifVersion", async () => {
    await board(({ commands }) => {
      const created = createEvolution(commands);
      assert.throws(
        () => commands.updateTask({ id: created.id, sliceRounds: 6, actor: AGENT, ifVersion: created.version + 1 }),
        { code: "VERSION_CONFLICT" },
      );
    });
  });

  it("never moves a card into or out of the evolution kind", async () => {
    await board(({ commands }) => {
      const evolution = createEvolution(commands);
      assert.throws(
        () =>
          commands.updateTask({
            id: evolution.id,
            patch: { kind: "task" },
            actor: HUMAN,
            ifVersion: evolution.version,
          }),
        { code: "VALIDATION_FAILED" },
      );
      const task = commands.createTask({ projectId: "proj", title: "plain", actor: AGENT });
      assert.throws(
        () => commands.updateTask({ id: task.id, patch: { kind: "evolution" }, actor: HUMAN }),
        { code: "VALIDATION_FAILED" },
      );
    });
  });

  it("refuses a 21st criterion", async () => {
    await board(({ commands }) => {
      const criteria = Array.from({ length: 20 }, (_, i) => `criterion ${i}`);
      const created = createEvolution(commands, { criterion: criteria });
      assert.throws(
        () => commands.updateTask({ id: created.id, criterion: ["one too many"], actor: HUMAN }),
        { code: "VALIDATION_FAILED" },
      );
    });
  });

  it("refuses promoting an evolution's child into an epic (service details)", async () => {
    await board(({ commands }) => {
      const evolution = createEvolution(commands);
      const child = commands.createTask({ projectId: "proj", title: "first increment", actor: HUMAN });
      commands.addRelation({ type: "parent", source: evolution.id, target: child.id, actor: HUMAN });
      assert.throws(
        () => commands.updateTask({ id: child.id, patch: { kind: "epic" }, actor: HUMAN }),
        { code: "VALIDATION_FAILED" },
      );
    });
  });

  it("refuses canceling an evolution with a non-terminal child (service details)", async () => {
    await board(({ commands }) => {
      const evolution = createEvolution(commands);
      const child = commands.createTask({ projectId: "proj", title: "first increment", actor: HUMAN });
      commands.addRelation({ type: "parent", source: evolution.id, target: child.id, actor: HUMAN });
      assert.throws(
        () => commands.moveStatus({ id: evolution.id, to: "canceled", actor: HUMAN }),
        { code: "CHILDREN_OPEN" },
      );
    });
  });
});
