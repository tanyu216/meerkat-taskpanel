/**
 * TP-0230 — the evolution container's behaviour (ADR 0027, P2).
 *
 * `test/contract/evolution-shape.test.mjs` proves the stored brief; this file
 * proves the container rules an evolution shares with an epic, and the two
 * places it does not:
 *
 *   * a container (`epic` | `evolution`) is never claimable and never offered
 *     by the poll;
 *   * the board starts it along the parent chain (task → evolution → epic) and
 *     rolls it up when its last child lands;
 *   * an evolution rollup answers one line per child **and** one per frozen
 *     criterion, the second group carrying no `ref`; `off` declares `met`,
 *     `auto`/`human` hand the verdict to the reviewer (`partial`);
 *   * an increment whose children are all terminal but none `done` is held
 *     (`no_progress`), never delivered to review;
 *   * an evolution that is `in_review` or terminal refuses a new child, while an
 *     epic keeps today's behaviour;
 *   * detaching a finished increment keeps the old cards, reports and reviews
 *     queryable, and leaves room under the 32-child fan-in for the next one.
 *
 * The database guards are driven through raw SQL where the guarantee lives in a
 * trigger; the lifecycle is driven through the service layer because start,
 * rollup and the workflow hold are decisions, not storage rules.
 */

import assert from "node:assert/strict";
import test, { after, describe, it } from "node:test";

import { createCommands, createContext } from "../../src/core/commands/index.mjs";
import { createRepositories } from "../../src/core/storage/repositories/index.mjs";
import { AUTO_CLAIM_EXCLUDED_KINDS, isAutoClaimableKind, isUnownedContainer } from "../../src/core/domain/claim.mjs";
import { isContainerKind } from "../../src/core/domain/enums.mjs";
import { isContainer } from "../../src/foundation/task-kind.mjs";
import { TS, cleanupTempDirs, insertProject, insertReport, insertTask, reasonCode, withBoard } from "../helpers/sqlite-fixture.mjs";

after(cleanupTempDirs);

const AGENT = { kind: "agent", id: "linus" };
const HUMAN = { kind: "human", id: "Terry" };
const CRITERIA = ["criterion one", "criterion two"];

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

/** An evolution with the two helper criteria, created by a person. */
function createEvolution(commands, overrides = {}) {
  return commands.createTask({
    projectId: "proj",
    title: "Reach the goal",
    kind: "evolution",
    goal: "the goal is reached",
    criterion: CRITERIA,
    actor: HUMAN,
    ...overrides,
  });
}

/** A child task under a container. */
function createChild(commands, container, title, extra = {}) {
  const child = commands.createTask({
    projectId: "proj",
    title,
    // `off` so the increment can be delivered straight to `done`; the container
    // rules are what this file measures, not the review dispatch.
    acceptanceMode: "off",
    meta: { evolution_of: container.identifier, plan_round: "1" },
    actor: HUMAN,
    ...extra,
  });
  commands.addRelation({ type: "parent", source: container.id, target: child.id, actor: HUMAN });
  return child;
}

/** A delivery report with one representative anchor. */
const childReport = (overrides = {}) => ({
  conclusion: "the child landed.",
  acceptance: [{ text: "the child's work", status: "met", note: "evidence[1] — the commit" }],
  evidence: [{ kind: "commit", sha: "aa84948a" }],
  author: AGENT,
  ...overrides,
});

/** Deliver one child to `done` under `off` mode, which closes its container. */
function deliverChildDone(commands, child) {
  commands.claim({ id: child.id, actor: AGENT });
  return commands.deliver({ taskId: child.id, to: "done", report: childReport(), actor: AGENT });
}

/** The container's current-round rollup row. */
function currentRollup(repos, task) {
  const report = repos.reports
    .listByTask(task.id)
    .find((candidate) => candidate.round === task.deliveryRound && candidate.isRollup === true);
  assert.ok(report, `${task.identifier} has a current-round rollup`);
  return report;
}

describe("contract/evolution-container — the container predicate", () => {
  it("reads both container kinds through one predicate", () => {
    for (const kind of ["epic", "evolution"]) {
      assert.equal(isContainerKind(kind), true);
      assert.equal(isContainer({ kind }), true);
    }
    for (const kind of ["task", "review", undefined]) {
      assert.equal(isContainerKind(kind), false);
      assert.equal(isContainer({ kind }), false);
    }
    assert.deepEqual(AUTO_CLAIM_EXCLUDED_KINDS, ["epic", "evolution"]);
    assert.equal(isAutoClaimableKind("evolution"), false);
    assert.equal(
      isUnownedContainer({ kind: "evolution", status: "in_progress", claimedBy: null }),
      true,
      "the board's unowned auto-start state is designed for an evolution too",
    );
  });

  it("never offers an evolution to the claim path or the poll", async () => {
    await board(({ commands }) => {
      const evolution = createEvolution(commands, { assignee: "linus", assigneeKind: "agent" });
      assert.equal(evolution.kind, "evolution");

      assert.throws(
        () => commands.claim({ id: evolution.id, actor: AGENT }),
        (err) => {
          assert.equal(err.code, "not_claimable");
          return true;
        },
        "an evolution is a container, never a worker's card",
      );
      assert.deepEqual(
        commands.listCandidates({ assignee: "linus" }),
        [],
        "the poll withholds the container",
      );

      // A claimable task is still offered, so the assertion above is not vacuous.
      const task = commands.createTask({
        projectId: "proj",
        title: "real work",
        assignee: "linus",
        assigneeKind: "agent",
        actor: AGENT,
      });
      assert.deepEqual(
        commands.listCandidates({ assignee: "linus" }).map((card) => card.identifier),
        [task.identifier],
      );
    });
  });
});

describe("contract/evolution-container — the rollup answers children and criteria", () => {
  for (const [mode, expectedStatus, noteFragment] of [
    ["off", "met", "declared met by the deliverer"],
    ["auto", "partial", "evidence[1]"],
  ]) {
    it(`writes one ref-less criterion line per criterion (${mode})`, async () => {
      await board(({ commands, repos }) => {
        const evolution = createEvolution(commands, { acceptanceMode: mode });
        const child = createChild(commands, evolution, "increment child");
        deliverChildDone(commands, child);

        const closed = commands.getTask({ id: evolution.id });
        assert.equal(closed.status, "in_review", "the last child's delivery rolls the evolution up");

        const rollup = currentRollup(repos, closed);
        const childLines = rollup.acceptance.filter((item) => typeof item.ref === "string");
        const criterionLines = rollup.acceptance.filter((item) => item.ref === undefined);
        assert.deepEqual(
          childLines.map((item) => item.ref),
          [child.identifier],
          "one line per child of the current increment",
        );
        assert.equal(childLines[0].status, "met");
        assert.deepEqual(
          criterionLines.map((item) => item.text),
          CRITERIA,
          "one line per frozen criterion",
        );
        for (const line of criterionLines) {
          assert.equal(line.status, expectedStatus, `${mode}: ${line.text}`);
          assert.ok(
            line.note.includes(noteFragment),
            `${mode}: ${line.text} carries its pointer (${line.note})`,
          );
        }
        if (mode === "off") {
          assert.equal(rollup.leftovers, null);
        } else {
          assert.match(rollup.leftovers, /reviewer/i, "a partial line says what is unfinished");
        }
      });
    });
  }

  it("refuses an off rollup whose criterion line is not met", async () => {
    await board(({ commands, repos }) => {
      const evolution = createEvolution(commands, { acceptanceMode: "off" });
      repos.reports.insert({
        taskId: evolution.id,
        round: evolution.deliveryRound,
        conclusion: "manual rollup",
        acceptance: [
          { text: CRITERIA[0], status: "partial", note: "not yet" },
          { text: CRITERIA[1], status: "met", note: "declared met" },
        ],
        evidence: [{ kind: "commit", sha: "aa84948a" }],
        isRollup: true,
        authorKind: "human",
        authorId: evolution.reporterId,
        createdAt: TS,
      });
      assert.throws(
        () =>
          commands.writeReport({
            taskId: evolution.id,
            actor: HUMAN,
            report: {
              conclusion: "manual rollup",
              acceptance: [
                { text: CRITERIA[0], status: "partial", note: "not yet" },
                { text: CRITERIA[1], status: "met", note: "declared met" },
              ],
              evidence: [{ kind: "commit", sha: "aa84948a" }],
              leftovers: "the first criterion is still partial",
            },
          }),
        (err) => {
          assert.equal(err.code, "ROLLUP_STALE");
          assert.deepEqual(err.details.criterionStatusMismatches.map((item) => item.text), [CRITERIA[0]]);
          return true;
        },
      );
    });
  });
});

describe("contract/evolution-container — auto-start and nested rollup", () => {
  it("starts task → evolution → epic and rolls the chain up bottom-up", async () => {
    await board(({ db, commands, repos }) => {
      const epic = commands.createTask({ projectId: "proj", title: "the phase", kind: "epic", actor: HUMAN });
      const evolution = createEvolution(commands, { acceptanceMode: "off" });
      commands.addRelation({ type: "parent", source: epic.id, target: evolution.id, actor: HUMAN });
      const child = createChild(commands, evolution, "the increment");

      commands.claim({ id: child.id, actor: AGENT });
      assert.equal(commands.getTask({ id: evolution.id }).status, "in_progress", "the evolution started");
      assert.equal(commands.getTask({ id: epic.id }).status, "in_progress", "the start propagated upward");
      // The frozen event name predates the fourth kind; it is the container's
      // start, so an evolution writes it too (the vocabulary has no second word).
      const startedEvents = db
        .prepare("SELECT event FROM task_activities WHERE task_id = ? ORDER BY id")
        .all(evolution.id)
        .map((row) => row.event);
      assert.ok(startedEvents.includes("epic_auto_start"), "the container start is audited for an evolution");

      commands.deliver({ taskId: child.id, to: "done", report: childReport(), actor: AGENT });
      assert.equal(commands.getTask({ id: evolution.id }).status, "in_review", "the evolution rolled up");
      assert.equal(commands.getTask({ id: epic.id }).status, "in_progress", "the evolution is not done yet");

      commands.moveStatus({ id: evolution.id, to: "done", actor: HUMAN });
      const closedEpic = commands.getTask({ id: epic.id });
      assert.equal(closedEpic.status, "in_review", "the epic rolls up when its evolution lands");
      const rollup = currentRollup(repos, closedEpic);
      assert.deepEqual(
        rollup.acceptance.filter((item) => typeof item.ref === "string").map((item) => item.ref),
        [evolution.identifier],
        "the epic's rollup names its evolution child",
      );
    });
  });
});

describe("contract/evolution-container — an empty increment is held, not reviewed", () => {
  it("plans hold(no_progress) and leaves the evolution out of in_review", async () => {
    await board(({ commands }) => {
      const evolution = createEvolution(commands);
      const first = createChild(commands, evolution, "abandoned one");
      const second = createChild(commands, evolution, "abandoned two");
      commands.moveStatus({ id: first.id, to: "canceled", actor: HUMAN });
      commands.moveStatus({ id: second.id, to: "canceled", actor: HUMAN });

      const reconcile = commands.reconcileContainers({ dryRun: true });
      const verdict = reconcile.actions.find((action) => action.epic === evolution.identifier);
      assert.equal(verdict.action, "none");
      assert.equal(verdict.reason, "no_child_done");

      assert.notEqual(commands.getTask({ id: evolution.id }).status, "in_review");

      const tick = commands.workflowTick({});
      const hold = tick.workflow.actions.find(
        (action) => action.type === "hold_card" && action.original_ref === evolution.identifier,
      );
      assert.ok(hold, "the tick plans the stop signal");
      assert.equal(hold.code, "no_progress");
      assert.equal(hold.blocked_reason, "decision");
      assert.equal(hold.marker.loop_hold_code, "no_progress");
    });
  });
});

describe("contract/evolution-container — the parent guard is evolution-only", () => {
  it("refuses a new child on an evolution in review or terminal, and allows it on an epic", async () => {
    await withBoard(({ db }) => {
      insertProject(db);
      insertTask(db, {
        id: "evo",
        identifier: "PROJ-EVO",
        kind: "evolution",
        status: "in_review",
        acceptance_mode: "off",
      });
      insertTask(db, { id: "epic", identifier: "PROJ-EPIC", kind: "epic", status: "in_review" });
      insertTask(db, { id: "c1", identifier: "PROJ-C1", status: "todo" });
      insertTask(db, { id: "c2", identifier: "PROJ-C2", status: "todo" });

      const addParent = (source, target) =>
        reasonCode(() =>
          db
            .prepare(
              "INSERT INTO task_relations(relation_type, source_task_id, target_task_id, created_at) VALUES ('parent', ?, ?, ?)",
            )
            .run(source, target, TS),
        );

      assert.equal(addParent("evo", "c1"), "INVALID_TRANSITION", "an evolution in review closes its increment");
      assert.equal(addParent("epic", "c2"), "NO_ERROR", "an in_review epic still takes a child (rework path)");

      db.prepare("UPDATE tasks SET status = 'canceled' WHERE id = 'evo'").run();
      assert.equal(addParent("evo", "c2"), "INVALID_TRANSITION", "so does a terminal evolution");
    });
  });

  it("lets a rollup report belong to an evolution, and still refuses one on a task", async () => {
    await withBoard(({ db }) => {
      insertProject(db);
      insertTask(db, { id: "evo", identifier: "PROJ-EVO", kind: "evolution", status: "in_review" });
      insertTask(db, { id: "task", identifier: "PROJ-T", status: "todo" });
      assert.equal(
        reasonCode(() => insertReport(db, { task_id: "evo", round: 1, is_rollup: 1 })),
        "NO_ERROR",
      );
      assert.equal(
        reasonCode(() => insertReport(db, { task_id: "task", round: 1, is_rollup: 1 })),
        "ROLLUP_INVALID",
      );
    });
  });

  it("refuses an evolution done without a current-round rollup", async () => {
    await withBoard(({ db }) => {
      insertProject(db);
      insertTask(db, {
        id: "evo",
        identifier: "PROJ-EVO",
        kind: "evolution",
        status: "in_review",
        acceptance_mode: "off",
      });
      assert.equal(
        reasonCode(() => db.prepare("UPDATE tasks SET status = 'done' WHERE id = 'evo'").run()),
        "ROLLUP_REQUIRED",
      );
      insertReport(db, { task_id: "evo", round: 1, is_rollup: 1 });
      assert.equal(
        reasonCode(() => db.prepare("UPDATE tasks SET status = 'done' WHERE id = 'evo'").run()),
        "NO_ERROR",
      );
    });
  });
});

describe("contract/evolution-container — detach keeps history and the fan-in", () => {
  it("detaches a finished increment without deleting cards, and the next 32 fit", async () => {
    await board(({ commands, repos }) => {
      const evolution = createEvolution(commands, { acceptanceMode: "off" });
      const firstIncrement = [];
      for (let index = 1; index <= 32; index += 1) {
        const child = createChild(commands, evolution, `increment 1 · ${index}`);
        commands.moveStatus({ id: child.id, to: "canceled", actor: HUMAN });
        firstIncrement.push(child);
      }
      // One old child keeps a report and is archived: the history is queryable
      // on both counts, and detaching changes neither.
      const keeper = firstIncrement[0];
      repos.reports.insert({
        taskId: keeper.id,
        round: keeper.deliveryRound,
        conclusion: "kept",
        acceptance: [],
        evidence: [],
        isRollup: false,
        authorKind: "agent",
        authorId: keeper.reporterId,
        createdAt: TS,
      });
      commands.archive({ id: firstIncrement[1].id, actor: HUMAN, days: 0 });

      for (const edge of repos.relations.listChildren(evolution.id)) {
        commands.removeRelation({ relationId: edge.id, actor: HUMAN });
      }
      assert.deepEqual(repos.relations.listChildren(evolution.id), [], "the increment is detached");

      const history = commands.listTasks({
        metaEquals: [{ key: "evolution_of", value: evolution.identifier }],
        includeArchived: true,
      });
      assert.equal(history.length, 32, "every old card is still queryable, archived included");
      assert.ok(
        history.some((card) => card.archivedAt !== null),
        "the archived old card is part of the history",
      );
      assert.equal(
        commands.listReports({ taskId: keeper.id }).length,
        1,
        "the old card's report survived the detach",
      );

      // The next increment fits under the 32-child fan-in because the old edges
      // are gone; the old cards themselves are what history reads.
      for (let index = 1; index <= 32; index += 1) {
        createChild(commands, evolution, `increment 2 · ${index}`, {
          meta: { evolution_of: evolution.identifier, plan_round: "2" },
        });
      }
      assert.equal(repos.relations.listChildren(evolution.id).length, 32, "the next increment attached");
    });
  });
});

describe("contract/evolution-container — a held evolution is not reconciled back to review", () => {
  it("reports the hold and leaves the card blocked even with every child terminal", async () => {
    // The pre-P5 hole: `blocked` is a closeable container status, so a sweep in
    // the same tick as the hold would roll the evolution into `in_review` and the
    // person would never see the stop. Every evolution hold code is skipped.
    await withBoard(({ db }) => {
      insertProject(db);
      for (const code of ["evolution_cap", "no_progress", "no_plan", "escalation"]) {
        const id = `evo-${code}`;
        const childId = `child-${code}`;
        insertTask(db, {
          id,
          identifier: `PROJ-EVO-${code.toUpperCase()}`,
          kind: "evolution",
          status: "blocked",
          acceptance_mode: "off",
          meta_json: JSON.stringify({ loop_hold_code: code, loop_hold_round: "13" }),
        });
        insertTask(db, {
          id: childId,
          identifier: `PROJ-C-${code.toUpperCase()}`,
          status: "done",
          parent_id: id,
        });
        db.prepare(
          "INSERT INTO task_relations(relation_type, source_task_id, target_task_id, created_at) VALUES ('parent', ?, ?, ?)",
        ).run(id, childId, TS);
      }
      const repos = createRepositories(db);
      const ctx = createContext({ db, repos });
      const commands = createCommands(ctx);

      const reconcile = commands.reconcileContainers({ dryRun: true });
      for (const code of ["evolution_cap", "no_progress", "no_plan", "escalation"]) {
        const verdict = reconcile.actions.find(
          (action) => action.epic === `PROJ-EVO-${code.toUpperCase()}`,
        );
        assert.equal(verdict.action, "none", `${code}: the sweep never closes a held card`);
        assert.equal(verdict.reason, "held", `${code}: the refusal names the hold`);
      }
      assert.equal(commands.getTask({ id: "evo-evolution_cap" }).status, "blocked");
    });
  });

  it("does not treat a released card's stale hold code as a hold", async () => {
    // The release keeps `loop_hold_code` as audit (`evolutionEpochMeta`), so a
    // `todo` card with a code but a move newer than `loop_hold_at` is released:
    // it must be closeable again, or the code would freeze the card forever.
    await withBoard(({ db }) => {
      insertProject(db);
      insertTask(db, {
        id: "evo",
        identifier: "PROJ-EVO",
        kind: "evolution",
        status: "todo",
        acceptance_mode: "off",
        meta_json: JSON.stringify({
          loop_hold_code: "evolution_cap",
          loop_hold_round: "13",
          loop_hold_at: "2026-10-01T00:00:00.000Z",
        }),
        status_changed_at: TS,
      });
      insertTask(db, { id: "child", identifier: "PROJ-C", status: "done", parent_id: "evo" });
      db.prepare(
        "INSERT INTO task_relations(relation_type, source_task_id, target_task_id, created_at) VALUES ('parent', 'evo', 'child', ?)",
      ).run(TS);
      const repos = createRepositories(db);
      const ctx = createContext({ db, repos });
      const commands = createCommands(ctx);
      const reconcile = commands.reconcileContainers({ dryRun: true });
      const verdict = reconcile.actions.find((action) => action.epic === "PROJ-EVO");
      assert.notEqual(verdict.reason, "held", "a released card is not held");
    });
  });

  it("keeps the crash window held: a marker with no move after it", async () => {
    // The hold's executor writes the marker first and moves to `blocked` after;
    // a crash between the two leaves a `todo` card with the marker and an old
    // `status_changed_at`. That is not a release, so the rollup must not rescue
    // the card into `in_review` before the hold lands.
    await withBoard(({ db }) => {
      insertProject(db);
      insertTask(db, {
        id: "evo",
        identifier: "PROJ-EVO",
        kind: "evolution",
        status: "todo",
        acceptance_mode: "off",
        meta_json: JSON.stringify({
          loop_hold_code: "no_progress",
          loop_hold_round: "1",
          loop_hold_at: "2026-10-08T00:00:00.000Z",
        }),
        status_changed_at: "2026-10-07T00:00:00.000Z",
      });
      insertTask(db, { id: "child", identifier: "PROJ-C", status: "done", parent_id: "evo" });
      db.prepare(
        "INSERT INTO task_relations(relation_type, source_task_id, target_task_id, created_at) VALUES ('parent', 'evo', 'child', ?)",
      ).run(TS);
      const repos = createRepositories(db);
      const ctx = createContext({ db, repos });
      const commands = createCommands(ctx);
      const reconcile = commands.reconcileContainers({ dryRun: true });
      const verdict = reconcile.actions.find((action) => action.epic === "PROJ-EVO");
      assert.equal(verdict.reason, "held");
    });
  });
});
