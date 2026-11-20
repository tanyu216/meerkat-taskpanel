/**
 * The evolution card through the service layer (ADR 0027, P1).
 *
 * The database proves the shape (`test/contract/evolution-shape.test.mjs`).
 * This file proves the *decisions* the schema cannot see: the goal, the
 * evaluation commands and the safety cap are human-only, the director may
 * append a criterion (ADR 0037), the create and update vocabularies differ, an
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
    goal: "the goal is reached",
    criterion: ["first criterion", "second criterion"],
    actor: HUMAN,
    ...overrides,
  });

/** A delivery report that covers the helper's two criteria. */
const report = (overrides = {}) => ({
  conclusion: "the evolution shape is in place.",
  acceptance: [
    { text: "first criterion", status: "met", note: "evidence[1] — the shape test" },
    { text: "second criterion", status: "met", note: "evidence[1] — the shape test" },
  ],
  evidence: [{ kind: "commit", sha: "aa84948a" }],
  author: AGENT,
  ...overrides,
});

describe("core/commands/evolution — create", () => {
  it("freezes the brief and writes the criteria as the acceptance baseline", async () => {
    await board(({ commands, repos }) => {
      const created = createEvolution(commands);
      const task = repos.tasks.get(created.id);
      assert.equal(task.kind, "evolution");
      assert.equal(task.status, "todo");
      assert.equal(task.evolution.goal, "the goal is reached");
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
      for (const field of [{ goal: "an agent's goal" }, { criterion: ["c"] }, { maxRounds: 3 }]) {
        assert.throws(() => createEvolution(commands, { ...field, actor: AGENT }), {
          code: "VALIDATION_FAILED",
        });
      }
    });
  });

  it("refuses an evolution with no goal and a goal on a plain task", async () => {
    await board(({ commands }) => {
      assert.throws(
        () => createEvolution(commands, { goal: undefined }),
        { code: "VALIDATION_FAILED" },
      );
      assert.throws(
        () => commands.createTask({ projectId: "proj", title: "plain", goal: "x", actor: HUMAN }),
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

describe("core/commands/evolution — the intake draft and the freeze", () => {
  const draftInput = (overrides = {}) => ({
    projectId: "proj",
    title: "An outcome from intake",
    kind: "evolution",
    status: "backlog",
    meta: { intake_request: "IN-1" },
    goal: "the outcome the person asked for",
    criterion: ["the person's own criterion"],
    actor: AGENT,
    ...overrides,
  });

  it("lets an agent file an unfrozen backlog draft from an intake request", async () => {
    await board(({ commands, repos }) => {
      const draft = commands.createTask(draftInput());
      assert.equal(draft.kind, "evolution");
      assert.equal(draft.status, "backlog");
      assert.equal(draft.meta.intake_request, "IN-1");
      assert.equal(draft.evolution.frozen_at, undefined, "nothing is frozen before a person confirms");
      assert.equal(draft.evolution.frozen_by, undefined);
      assert.deepEqual(draft.acceptance, ["the person's own criterion"]);
      assert.equal(repos.tasks.get(draft.id).status, "backlog");
    });
  });

  it("refuses every agent path that would skip the person's freeze", async () => {
    await board(({ commands }) => {
      // A card that can run: an agent may not create one.
      assert.throws(
        () => commands.createTask(draftInput({ status: "todo", meta: {} })),
        { code: "VALIDATION_FAILED" },
      );
      // A draft outside intake is not a proposal to anybody.
      assert.throws(
        () => commands.createTask(draftInput({ meta: {} })),
        { code: "VALIDATION_FAILED" },
      );
      // The safety cap is the person's; a draft cannot propose it.
      assert.throws(
        () => commands.createTask(draftInput({ maxRounds: 40 })),
        { code: "VALIDATION_FAILED" },
      );
    });
  });

  it("refuses the move to todo until the criteria are frozen", async () => {
    await board(({ commands }) => {
      const draft = commands.createTask(draftInput());
      assert.throws(
        () => commands.moveStatus({ id: draft.id, to: "todo", actor: AGENT }),
        { code: "VALIDATION_FAILED" },
      );
    });
  });

  it("freezes an intake draft only after a human confirms, then releases it", async () => {
    await board(({ commands, repos }) => {
      const draft = commands.createTask(draftInput());
      commands.addComment({
        taskId: draft.id,
        kind: "confirm_request",
        body: "please confirm these criteria",
        actor: AGENT,
      });
      // A confirm_request is not a confirmation.
      assert.throws(
        () => commands.updateTask({ id: draft.id, evolutionFreeze: true, actor: AGENT }),
        { code: "VALIDATION_FAILED" },
      );

      commands.addComment({
        taskId: draft.id,
        kind: "confirm",
        body: "confirmed",
        actor: HUMAN,
      });
      const frozen = commands.updateTask({ id: draft.id, evolutionFreeze: true, actor: AGENT });
      assert.equal(frozen.evolution.frozen_by, HUMAN.id, "the person's decision is recorded");
      assert.ok(typeof frozen.evolution.frozen_at === "string" && frozen.evolution.frozen_at !== "");

      const released = commands.moveStatus({
        id: draft.id,
        to: "todo",
        actor: AGENT,
        ifVersion: frozen.version,
      });
      assert.equal(released.status, "todo");
      assert.equal(repos.tasks.get(draft.id).evolution.frozen_at, frozen.evolution.frozen_at);

      // Freezing is a one-time decision.
      assert.throws(
        () => commands.updateTask({ id: draft.id, evolutionFreeze: true, actor: HUMAN }),
        { code: "VALIDATION_FAILED" },
      );
    });
  });

  it("lets a human freeze a draft directly, without a separate confirmation", async () => {
    await board(({ commands }) => {
      const draft = commands.createTask(draftInput({ actor: HUMAN }));
      const frozen = commands.updateTask({ id: draft.id, evolutionFreeze: true, actor: HUMAN });
      assert.equal(frozen.evolution.frozen_by, HUMAN.id);
      assert.equal(
        commands.moveStatus({ id: draft.id, to: "todo", actor: HUMAN, ifVersion: frozen.version }).status,
        "todo",
      );
    });
  });

  it("refuses a freeze with no confirm_request to answer", async () => {
    await board(({ commands }) => {
      const draft = commands.createTask(draftInput());
      commands.addComment({ taskId: draft.id, kind: "confirm", body: "ok", actor: HUMAN });
      assert.throws(
        () => commands.updateTask({ id: draft.id, evolutionFreeze: true, actor: AGENT }),
        { code: "VALIDATION_FAILED" },
      );
    });
  });
});

describe("core/commands/evolution — the safety cap", () => {
  it("lets a human raise the cap on a frozen card — the escalation path", async () => {
    await board(({ commands, repos }) => {
      const created = createEvolution(commands);
      assert.equal(created.evolution.max_rounds, 12);
      const raised = commands.updateTask({
        id: created.id,
        maxRounds: 40,
        actor: HUMAN,
        ifVersion: created.version,
      });
      assert.equal(raised.evolution.max_rounds, 40);
      assert.equal(repos.tasks.get(created.id).evolution.max_rounds, 40);
      // The write is audited like every other update.
      const audit = repos.activities.list({ taskId: created.id }).at(-1);
      assert.equal(audit.event, "task_updated");
      assert.deepEqual(audit.changes.fields, ["evolution"]);
    });
  });

  it("refuses an agent, out-of-range values and a stale version", async () => {
    await board(({ commands }) => {
      const created = createEvolution(commands);
      assert.throws(
        () => commands.updateTask({ id: created.id, maxRounds: 40, actor: AGENT }),
        { code: "VALIDATION_FAILED" },
      );
      assert.throws(
        () => commands.updateTask({ id: created.id, maxRounds: 65, actor: HUMAN }),
        { code: "VALIDATION_FAILED" },
      );
      assert.throws(
        () =>
          commands.updateTask({
            id: created.id,
            maxRounds: 40,
            actor: HUMAN,
            ifVersion: created.version + 1,
          }),
        { code: "VERSION_CONFLICT" },
      );
    });
  });

  it("refuses a cap edit on a non-evolution card", async () => {
    await board(({ commands }) => {
      const task = commands.createTask({ projectId: "proj", title: "plain", actor: AGENT });
      assert.throws(
        () => commands.updateTask({ id: task.id, maxRounds: 40, actor: HUMAN }),
        { code: "VALIDATION_FAILED" },
      );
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

  it("refuses a criterion append while the acceptance baseline is locked", async () => {
    const lockedAppend = (commands, id) =>
      assert.throws(
        () => commands.updateTask({ id, criterion: ["a late criterion"], actor: HUMAN }),
        { code: "ACCEPTANCE_LOCKED" },
      );

    // `in_review` and `done` are seeded through the repository: this test is
    // about the append lock, and a childless container cannot roll up by design
    // (a real evolution reaches review through its increment's rollup).
    const seedStatus = async (overrides, path) =>
      board(({ commands, repos }) => {
        const created = createEvolution(commands, overrides);
        repos.reports.insert({
          taskId: created.id,
          round: 1,
          conclusion: "seeded",
          acceptance: [],
          evidence: [],
          isRollup: true,
          authorKind: "human",
          authorId: created.reporterId,
          createdAt: TS,
        });
        for (const to of path) repos.tasks.moveCas({ id: created.id, to, now: TS });
        lockedAppend(commands, created.id);
      });

    // in_review — the delivered card's baseline is frozen for the round.
    await seedStatus({}, ["in_review"]);

    // done — terminal re-opens only through a rework.
    await seedStatus({ acceptanceMode: "off" }, ["in_progress", "done"]);

    // canceled — same lock, same repair.
    await board(({ commands }) => {
      const created = createEvolution(commands);
      commands.moveStatus({ id: created.id, to: "canceled", actor: HUMAN });
      lockedAppend(commands, created.id);
    });
  });

  it("applies --acceptance and --criterion in one update", async () => {
    await board(({ commands }) => {
      const created = createEvolution(commands);
      const updated = commands.updateTask({
        id: created.id,
        acceptance: ["a human-added criterion"],
        criterion: ["third criterion"],
        actor: HUMAN,
        ifVersion: created.version,
      });
      assert.deepEqual(updated.evolution.criteria, [
        "first criterion",
        "second criterion",
        "third criterion",
      ]);
      assert.deepEqual(updated.acceptance, [
        "first criterion",
        "second criterion",
        "a human-added criterion",
        "third criterion",
      ]);
      assert.equal(updated.acceptanceRevision, 3, "each append bumped the baseline once");
    });
  });

  it("writes a criterion that --acceptance already added only once", async () => {
    await board(({ commands }) => {
      const created = createEvolution(commands);
      const updated = commands.updateTask({
        id: created.id,
        acceptance: ["third criterion"],
        criterion: ["third criterion"],
        actor: HUMAN,
        ifVersion: created.version,
      });
      assert.deepEqual(updated.evolution.criteria, [
        "first criterion",
        "second criterion",
        "third criterion",
      ]);
      assert.deepEqual(updated.acceptance, [
        "first criterion",
        "second criterion",
        "third criterion",
      ]);
      assert.equal(updated.acceptanceRevision, 2, "one append, not two");
    });
  });

  it("lets a director record the checkpoint cadence, but not touch the goal", async () => {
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
        () => commands.updateTask({ id: created.id, goal: "a new goal", actor: AGENT }),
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

  it("refuses a 129th criterion", async () => {
    await board(({ commands }) => {
      const criteria = Array.from({ length: 128 }, (_, i) => `criterion ${i}`);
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

describe("core/commands/evolution — the director's criterion append (ADR 0037)", () => {
  // The identity is the actor id, never the kind: the scheduling lane writes as
  // `--agent Director --actor-kind <platform>`, so a platform kind must pass.
  const DIRECTOR = { kind: "claude", id: "Director" };

  const eventsFor = (repos, id, actorId) =>
    repos.activities.list({ taskId: id }).filter((row) => row.actorId === actorId);

  it("lets the director append one criterion to both the brief and the baseline", async () => {
    await board(({ commands, repos }) => {
      const created = createEvolution(commands);
      const updated = commands.updateTask({
        id: created.id,
        criterion: ["third criterion"],
        actor: DIRECTOR,
        ifVersion: created.version,
      });
      assert.deepEqual(updated.evolution.criteria, [
        "first criterion",
        "second criterion",
        "third criterion",
      ]);
      assert.deepEqual(updated.acceptance, updated.evolution.criteria, "both places, same strings");
      assert.equal(updated.acceptanceRevision, 2, "the baseline grew once");
      assert.equal(
        updated.evolution.evaluation["third criterion"],
        "review",
        "an agent's append is evaluated by the review, never by a command",
      );
    });
  });

  it("audits the append: the activity rows name the Director", async () => {
    await board(({ commands, repos }) => {
      const created = createEvolution(commands);
      commands.updateTask({
        id: created.id,
        criterion: ["third criterion"],
        actor: DIRECTOR,
        ifVersion: created.version,
      });
      const rows = eventsFor(repos, created.id, "Director");
      const changed = rows.find((row) => row.event === "acceptance_changed");
      assert.ok(changed, "the baseline append leaves an activity row");
      assert.deepEqual(changed.changes.added, ["third criterion"]);
      const patched = rows.find((row) => row.event === "task_updated");
      assert.ok(patched, "the brief edit leaves its own activity row");
      assert.deepEqual(patched.changes.fields, ["evolution"]);
    });
  });

  it("lets the director append three criteria in one update", async () => {
    await board(({ commands }) => {
      const created = createEvolution(commands);
      const updated = commands.updateTask({
        id: created.id,
        criterion: ["third criterion", "fourth criterion", "fifth criterion"],
        actor: DIRECTOR,
        ifVersion: created.version,
      });
      assert.equal(updated.evolution.criteria.length, 5);
      assert.equal(updated.acceptance.length, 5);
    });
  });

  it("refuses a fourth criterion in one director update, naming the field", async () => {
    await board(({ commands, repos }) => {
      const created = createEvolution(commands);
      const before = repos.tasks.get(created.id);
      assert.throws(
        () =>
          commands.updateTask({
            id: created.id,
            criterion: ["third criterion", "fourth criterion", "fifth criterion", "sixth criterion"],
            actor: DIRECTOR,
            ifVersion: created.version,
          }),
        (error) => {
          assert.equal(error.code, "VALIDATION_FAILED");
          assert.equal(error.details.field, "criterion");
          assert.equal(error.details.max, 3);
          assert.equal(error.details.received, 4);
          return true;
        },
      );
      // The refusal leaves the brief and the baseline untouched.
      assert.deepEqual(repos.tasks.get(created.id).evolution.criteria, before.evolution.criteria);
      assert.deepEqual(repos.tasks.get(created.id).acceptance, before.acceptance);
    });
  });

  it("refuses a non-director agent's append, naming the field", async () => {
    await board(({ commands }) => {
      const created = createEvolution(commands);
      assert.throws(
        () => commands.updateTask({ id: created.id, criterion: ["third criterion"], actor: AGENT }),
        (error) => {
          assert.equal(error.code, "VALIDATION_FAILED");
          assert.equal(error.details.field, "criterion");
          assert.equal(error.details.actorId, AGENT.id);
          return true;
        },
      );
    });
  });

  it("keeps the evaluation commands human-only for every agent, the director included", async () => {
    const command = "node --test test/x.test.mjs";
    await board(({ commands }) => {
      const created = createEvolution(commands);
      for (const actor of [DIRECTOR, AGENT]) {
        assert.throws(
          () =>
            commands.updateTask({
              id: created.id,
              criterionCommands: [`first criterion=${command}`],
              actor,
            }),
          (error) => {
            assert.equal(error.code, "VALIDATION_FAILED");
            assert.equal(error.details.field, "criterion_command");
            assert.equal(error.details.actorId, actor.id);
            return true;
          },
        );
      }
    });
  });

  it("keeps the goal and the safety cap human-only for every agent, the director included", async () => {
    await board(({ commands }) => {
      const created = createEvolution(commands);
      for (const actor of [DIRECTOR, AGENT]) {
        assert.throws(
          () => commands.updateTask({ id: created.id, goal: "a new goal", actor }),
          (error) => {
            assert.equal(error.code, "VALIDATION_FAILED");
            assert.equal(error.details.field, "goal");
            return true;
          },
        );
        assert.throws(
          () => commands.updateTask({ id: created.id, maxRounds: 40, actor }),
          (error) => {
            assert.equal(error.code, "VALIDATION_FAILED");
            assert.equal(error.details.field, "max_rounds");
            return true;
          },
        );
      }
    });
  });

  it("refuses the director's append while the acceptance baseline is locked", async () => {
    // `in_review` and `done` are seeded through the repository, as in the
    // human-path lock test: a childless container cannot roll up by design.
    const seedStatus = async (overrides, path) =>
      board(({ commands, repos }) => {
        const created = createEvolution(commands, overrides);
        repos.reports.insert({
          taskId: created.id,
          round: 1,
          conclusion: "seeded",
          acceptance: [],
          evidence: [],
          isRollup: true,
          authorKind: "human",
          authorId: created.reporterId,
          createdAt: TS,
        });
        for (const to of path) repos.tasks.moveCas({ id: created.id, to, now: TS });
        assert.throws(
          () => commands.updateTask({ id: created.id, criterion: ["a late criterion"], actor: DIRECTOR }),
          { code: "ACCEPTANCE_LOCKED" },
        );
      });

    await seedStatus({}, ["in_review"]);
    await seedStatus({ acceptanceMode: "off" }, ["in_progress", "done"]);
  });

  it("keeps the 128 total cap for the director's append", async () => {
    await board(({ commands }) => {
      const criteria = Array.from({ length: 125 }, (_, i) => `criterion ${i}`);
      const created = createEvolution(commands, { criterion: criteria });
      const filled = commands.updateTask({
        id: created.id,
        criterion: ["criterion 125", "criterion 126", "criterion 127"],
        actor: DIRECTOR,
        ifVersion: created.version,
      });
      assert.equal(filled.evolution.criteria.length, 128);
      assert.throws(
        () =>
          commands.updateTask({
            id: filled.id,
            criterion: ["one too many"],
            actor: DIRECTOR,
            ifVersion: filled.version,
          }),
        (error) => {
          assert.equal(error.code, "VALIDATION_FAILED");
          assert.equal(error.details.field, "criterion");
          return true;
        },
      );
    });
  });
});

describe("core/commands/evolution — the evaluation commands (ADR 0027 §6.1)", () => {
  const command = "node --test test/x.test.mjs";

  it("lets a human freeze one criterion as a command at creation", async () => {
    await board(({ commands, repos }) => {
      const created = createEvolution(commands, {
        criterionCommands: [`first criterion=${command}`],
      });
      assert.deepEqual(created.evolution.evaluation, {
        "first criterion": `command:${command}`,
        "second criterion": "review",
      });
      assert.deepEqual(repos.tasks.get(created.id).evolution.evaluation, created.evolution.evaluation);
    });
  });

  it("refuses an agent that writes a command — including through an intake draft", async () => {
    await board(({ commands }) => {
      assert.throws(
        () => createEvolution(commands, { actor: AGENT, criterionCommands: [`first criterion=${command}`] }),
        { code: "VALIDATION_FAILED" },
      );
      // The intake draft lets an agent quote the person's goal and criteria; a
      // command is not a quote, so it stays the person's even there.
      assert.throws(
        () =>
          commands.createTask({
            projectId: "proj",
            title: "An outcome from intake",
            kind: "evolution",
            status: "backlog",
            meta: { intake_request: "IN-1" },
            goal: "the outcome",
            criterion: ["the person's own criterion"],
            criterionCommands: [`the person's own criterion=${command}`],
            actor: AGENT,
          }),
        { code: "VALIDATION_FAILED" },
      );
    });
  });

  it("lets a human set a command on an existing criterion, and refuses an unknown one", async () => {
    await board(({ commands }) => {
      const created = createEvolution(commands);
      const updated = commands.updateTask({
        id: created.id,
        criterionCommands: [`second criterion=${command}`],
        actor: HUMAN,
        ifVersion: created.version,
      });
      assert.equal(updated.evolution.evaluation["second criterion"], `command:${command}`);
      assert.equal(updated.evolution.evaluation["first criterion"], "review", "the others are untouched");
      assert.throws(
        () =>
          commands.updateTask({
            id: created.id,
            criterionCommands: [`a criterion the brief does not carry=${command}`],
            actor: HUMAN,
          }),
        { code: "VALIDATION_FAILED" },
      );
    });
  });

  it("applies an append and its command in one update", async () => {
    await board(({ commands }) => {
      const created = createEvolution(commands);
      const updated = commands.updateTask({
        id: created.id,
        criterion: ["third criterion"],
        criterionCommands: [`third criterion=${command}`],
        actor: HUMAN,
        ifVersion: created.version,
      });
      assert.deepEqual(updated.evolution.criteria, [
        "first criterion",
        "second criterion",
        "third criterion",
      ]);
      assert.equal(updated.evolution.evaluation["third criterion"], `command:${command}`);
    });
  });

  it("refuses an agent, a non-evolution card and a locked round", async () => {
    await board(({ commands, repos }) => {
      const created = createEvolution(commands);
      assert.throws(
        () => commands.updateTask({ id: created.id, criterionCommands: [`first criterion=${command}`], actor: AGENT }),
        { code: "VALIDATION_FAILED" },
      );
      const task = commands.createTask({ projectId: "proj", title: "plain", actor: AGENT });
      assert.throws(
        () => commands.updateTask({ id: task.id, criterionCommands: [`x=${command}`], actor: HUMAN }),
        { code: "VALIDATION_FAILED" },
      );

      // The verdict is written over the report a reviewer read; the evaluation
      // must not change under it.
      repos.reports.insert({
        taskId: created.id,
        round: 1,
        conclusion: "seeded",
        acceptance: [],
        evidence: [],
        isRollup: true,
        authorKind: "human",
        authorId: created.reporterId,
        createdAt: TS,
      });
      repos.tasks.moveCas({ id: created.id, to: "in_review", now: TS });
      assert.throws(
        () => commands.updateTask({ id: created.id, criterionCommands: [`first criterion=${command}`], actor: HUMAN }),
        { code: "ACCEPTANCE_LOCKED" },
      );
    });
  });
});

describe("core/commands/evolution — the epoch a release or reopen writes", () => {
  /** Put the card at a delivery round without walking the whole state machine. */
  const atRound = (db, id, round) =>
    db.prepare("UPDATE tasks SET delivery_round = ? WHERE id = ?").run(round, id);

  it("writes the new slice baseline in the release's own move", async () => {
    await board(({ commands, repos, db }) => {
      const created = createEvolution(commands, { maxRounds: 40 });
      atRound(db, created.id, 5);
      // A held epoch: marker, a spent slice, and the director's last decision.
      const held = repos.tasks.get(created.id);
      commands.updateTask({
        id: created.id,
        patch: {
          meta: {
            ...held.meta,
            loop_hold_code: "no_progress",
            loop_hold_round: "5",
            loop_hold_at: "2026-11-18T00:00:00.000Z",
            checkpoint_round: "2",
            checkpoint: JSON.stringify({ round: 5, decision: "stop" }),
          },
        },
        actor: HUMAN,
        ifVersion: held.version,
      });
      commands.moveStatus({ id: created.id, to: "blocked", actor: HUMAN, blockedReason: "decision" });

      commands.moveStatus({ id: created.id, to: "todo", actor: HUMAN });

      const released = repos.tasks.get(created.id);
      assert.equal(released.status, "todo");
      assert.equal(released.meta.checkpoint_round, "4", "the new slice starts at this epoch");
      assert.equal(released.meta.loop_hold_round, "5", "the epoch's starting round is the audit");
      assert.equal(
        released.meta.loop_hold_code,
        "no_progress",
        "the stop reason stays on the trail",
      );
      assert.equal(released.meta.checkpoint, "", "the previous epoch's decision no longer binds");
      assert.equal(released.evolution.max_rounds, 40, "the safety cap is absolute");
    });
  });

  it("starts a new epoch on a terminal reopen, and the reopen bumps the round", async () => {
    await board(({ commands, repos, db }) => {
      const created = createEvolution(commands, { maxRounds: 40 });
      commands.moveStatus({ id: created.id, to: "canceled", actor: HUMAN });
      atRound(db, created.id, 3);

      const reopened = commands.moveStatus({
        id: created.id,
        to: "todo",
        actor: HUMAN,
        reason: "keep evolving after all",
      });

      assert.equal(reopened.deliveryRound, 4, "a reopen starts a new delivery round");
      const task = repos.tasks.get(created.id);
      assert.equal(task.meta.checkpoint_round, "3");
      assert.equal(task.meta.loop_hold_round, "4");
      assert.equal(task.evolution.max_rounds, 40, "the safety cap is not reset by a reopen");
    });
  });

  it("leaves a plain card's metadata alone on a release or reopen", async () => {
    await board(({ commands, repos }) => {
      const task = commands.createTask({
        projectId: "proj",
        title: "plain",
        actor: AGENT,
        meta: { team: "panel" },
      });
      commands.moveStatus({ id: task.id, to: "blocked", actor: AGENT, blockedReason: "external" });
      commands.moveStatus({ id: task.id, to: "todo", actor: AGENT });
      assert.deepEqual(repos.tasks.get(task.id).meta, { team: "panel" });

      commands.moveStatus({ id: task.id, to: "canceled", actor: AGENT });
      commands.moveStatus({ id: task.id, to: "todo", actor: AGENT, reason: "still wanted" });
      const reopened = repos.tasks.get(task.id);
      assert.deepEqual(reopened.meta, { team: "panel" });
      assert.equal(reopened.meta.checkpoint_round, undefined);
    });
  });
});

describe("core/commands/evolution — detach and archive retention", () => {
  it("keeps a detached child queryable by meta.evolution_of, archived or not", async () => {
    await board(({ commands, repos }) => {
      const evolution = createEvolution(commands);
      const child = commands.createTask({
        projectId: "proj",
        title: "the first increment",
        acceptanceMode: "off",
        meta: { evolution_of: evolution.identifier, plan_round: "1" },
        actor: HUMAN,
      });
      const relation = commands.addRelation({
        type: "parent",
        source: evolution.id,
        target: child.id,
        actor: HUMAN,
      });
      // Detach: the parent edge goes, the card does not.
      commands.removeRelation({ relationId: relation.id, actor: HUMAN });
      assert.ok(commands.getTask({ id: child.id }), "detach never deletes the card");

      const byMeta = (includeArchived) =>
        repos.tasks.list({
          metaEquals: [{ key: "evolution_of", value: evolution.identifier }],
          includeArchived,
          limit: null,
        });

      assert.deepEqual(
        byMeta(false).map((task) => task.identifier),
        [child.identifier],
        "the detached child is still the evolution's history",
      );

      // Archive is a person's act and only for a finished card; afterwards the
      // same meta query (with --include-archived) still finds it.
      commands.moveStatus({ id: child.id, to: "canceled", actor: HUMAN });
      commands.archive({ id: child.id, actor: HUMAN, days: 0 });
      assert.deepEqual(byMeta(false), [], "an archived card is out of the default scope");
      assert.deepEqual(
        byMeta(true).map((task) => task.identifier),
        [child.identifier],
        "the archived child is still found by meta",
      );
    });
  });
});
