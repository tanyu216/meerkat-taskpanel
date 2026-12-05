/**
 * The board's workflow tick (`commands/workflow.mjs`): the snapshot assembly
 * around the pure decision module. The decisions themselves are covered by
 * `test/core/domain/workflow.test.mjs`; here the seam is the use-case — does it
 * read the board's cards and reports, map them to the planner's wire shape, and
 * return the plan the loop executes?
 */

import assert from "node:assert/strict";
import { after, describe, it } from "node:test";

import { createCommands, createContext } from "../../../src/core/commands/index.mjs";
import { ACCEPTANCE_MAX_ITEMS } from "../../../src/foundation/constants.mjs";
import { formatRejectRecordLine } from "../../../src/foundation/reject-record.mjs";
import { createRepositories } from "../../../src/core/storage/repositories/index.mjs";
import { cleanupTempDirs, insertReport, insertTask, withBoard } from "../../helpers/sqlite-fixture.mjs";

after(cleanupTempDirs);

const HUMAN = { kind: "human", id: "Terry" };
const WORKER = { kind: "agent", id: "linus" };
const REVIEWER = { kind: "agent", id: "jobs" };

const DELIVERY = {
  conclusion: "The thing is done.",
  acceptance: [{ text: "the thing works", status: "met", note: "ran it (evidence[1])" }],
  evidence: [{ kind: "commit", sha: "abc1234" }],
  author: WORKER,
};

const VERDICT = {
  conclusion: "VERDICT: APPROVE",
  acceptance: [{ text: "the evidence matches", status: "met", note: "evidence[2] — the run" }],
  evidence: [
    { kind: "path", path: "src/thing.mjs" },
    { kind: "command", cmd: "node --test test/thing.test.mjs", exit_code: 0 },
  ],
  author: REVIEWER,
};

/**
 * A delivered original parked on a landing conflict, plus one finished
 * (`attempt=1`) resolution card for it. `archived` archives that card through
 * the production command, so the fixture also proves the terminal gate took it.
 */
function landingConflictWithAttempt(commands, db, { archived = false } = {}) {
  const original = commands.createTask({
    projectId: "proj",
    title: "Lands on a conflict",
    assignee: "linus",
    acceptanceMode: "auto",
    actor: HUMAN,
  });
  commands.moveStatus({ id: original.id, to: "in_progress", actor: WORKER });
  commands.deliver({ taskId: original.id, report: DELIVERY, actor: WORKER });
  commands.updateTask({
    id: original.id,
    patch: {
      meta: {
        landing_state: "conflict",
        landing_round: "1",
        landing_lane: "lane/PROJ-0001",
        landing_project_dir: "/proj",
        landing_target: "dev",
        landing_conflicts: JSON.stringify(["docs/tech-spec.md"]),
      },
    },
    actor: WORKER,
  });

  insertTask(db, {
    id: "resolution-1",
    identifier: "PROJ-9001",
    status: "done",
    title: "Resolve the landing conflict for PROJ-0001",
    meta_json: JSON.stringify({
      landing_resolution_of: original.identifier,
      landing_resolution_round: "1",
      landing_resolution_attempt: "1",
      landing_resolution_tier: "assignee",
      no_land: "1",
    }),
  });
  if (archived) commands.archive({ id: "resolution-1", actor: HUMAN, days: 0 });
  return original;
}

function board(fn) {
  return withBoard(({ db }) => {
    const repos = createRepositories(db);
    const ctx = createContext({ db, repos });
    const commands = createCommands(ctx);
    commands.createProject({ id: "proj", name: "Project", actor: HUMAN });
    return fn({ db, repos, ctx, commands });
  });
}

/** A delivered card and a review card carrying an APPROVE verdict for it. */
function seed(commands) {
  const original = commands.createTask({
    projectId: "proj",
    title: "Do the thing",
    assignee: "linus",
    // 0038 — the project defaults to `auto`, so a creator must say what this
    // card needs. This fixture is the reviewed path.
    acceptanceMode: "auto",
    actor: HUMAN,
  });
  commands.moveStatus({ id: original.id, to: "in_progress", actor: WORKER });
  commands.deliver({ taskId: original.id, report: DELIVERY, actor: WORKER });

  const review = commands.createTask({
    projectId: "proj",
    title: "Review Do the thing",
    assignee: "jobs",
    reviewOf: original.identifier,
    reviewRound: 1,
    meta: { flow: "B" },
    actor: HUMAN,
  });
  commands.moveStatus({ id: review.id, to: "in_progress", actor: REVIEWER });
  commands.deliver({ taskId: review.id, report: VERDICT, actor: REVIEWER });

  return { original, review };
}

describe("commands/workflowTick — the board's plan", () => {
  it("returns the approve plan for a reviewed delivery", async () => {
    await board(({ commands }) => {
      const { original, review } = seed(commands);
      const result = commands.workflowTick({ assignee: "jobs" });

      assert.equal(result.workflow.actions.length, 1);
      assert.equal(result.workflow.actions[0].type, "approve");
      assert.equal(result.workflow.actions[0].originalRef, original.identifier);
      assert.equal(result.workflow.actions[0].reviewRef, review.identifier);
      assert.equal(result.workflow.actions[0].acceptedBy, "loop-review");
      assert.equal(result.workflow.summary.approved, 1);
    });
  });

  it("reads a delivered verdict from an in_progress review card", async () => {
    await board(({ commands, db }) => {
      const { original, review } = seed(commands);
      // The crash shape behind QT-0136: the report is delivered for the card's
      // own round, but the process died before the move out of in_progress. The
      // status trigger bumps `delivery_round`, so the second write restores the
      // round the report was stamped with.
      db.prepare("UPDATE tasks SET status = 'in_progress' WHERE id = ?").run(review.id);
      db.prepare("UPDATE tasks SET delivery_round = 1 WHERE id = ?").run(review.id);
      const result = commands.workflowTick({ assignee: "jobs" });
      const approve = result.workflow.actions.find((action) => action.type === "approve");
      assert.ok(approve, "the readable verdict is applied");
      assert.equal(approve.originalRef, original.identifier);
    });
  });

  it("applies a verdict on a review that audits a later delivery round", async () => {
    await board(({ commands }) => {
      const original = commands.createTask({
        projectId: "proj",
        title: "Do the thing again",
        assignee: "linus",
        acceptanceMode: "auto",
        actor: HUMAN,
      });
      commands.moveStatus({ id: original.id, to: "in_progress", actor: WORKER });
      commands.deliver({ taskId: original.id, report: DELIVERY, actor: WORKER });
      // A rework leaves in_review for in_progress, which starts round 2.
      commands.moveStatus({ id: original.id, to: "in_progress", actor: WORKER });
      commands.deliver({ taskId: original.id, report: DELIVERY, actor: WORKER });

      const review = commands.createTask({
        projectId: "proj",
        title: "Review round 2",
        assignee: "jobs",
        reviewOf: original.identifier,
        reviewRound: 2,
        meta: { flow: "B" },
        actor: HUMAN,
      });
      commands.moveStatus({ id: review.id, to: "in_progress", actor: REVIEWER });
      commands.deliver({ taskId: review.id, report: VERDICT, actor: REVIEWER });

      // The review card's own round is 1; the round it audits is 2. The
      // verdict report is stamped with the card's own round.
      assert.equal(commands.getTask({ id: review.id }).deliveryRound, 1);
      assert.equal(commands.listReports({ taskId: review.id })[0].round, 1);

      const result = commands.workflowTick({ assignee: "jobs" });
      assert.deepEqual(result.workflow.alerts, []);
      assert.equal(result.workflow.actions[0]?.type, "approve");
      assert.equal(result.workflow.summary.approved, 1);
    });
  });

  it("reads the card's acceptance mode, not a loop-supplied policy", async () => {
    await board(({ commands }) => {
      const { original } = seed(commands);
      const result = commands.workflowTick({ assignee: "jobs" });
      assert.equal(result.workflow.actions[0].type, "approve");
      assert.equal(commands.getTask({ id: original.id }).acceptanceMode, "auto");
      assert.equal(result.workflow.summary.held, 0);
    });
  });

  it("returns a plan with no actions when nobody delivered", async () => {
    await board(({ commands }) => {
      commands.createTask({ projectId: "proj", title: "Not started", actor: HUMAN });
      const result = commands.workflowTick({ assignee: "jobs" });
      assert.deepEqual(result.workflow.actions, []);
      assert.equal(result.workflow.summary.actions, 0);
    });
  });

  it("plans on a board whose history is larger than the old read cap", async () => {
    await board(({ commands, db }) => {
      // 500 terminal cards sit *before* the seeded pair in the board's order
      // (sort_order, then created_at). The old 500-row snapshot cap therefore
      // dropped the newest cards — the delivered card and its review — and the
      // fail-safe skipped every action on the board.
      for (let i = 0; i < 500; i += 1) {
        insertTask(db, {
          id: `noise-${i}`,
          identifier: `PROJ-${9000 + i}`,
          status: "done",
          created_at: "2026-10-08T00:00:00.000Z",
          updated_at: "2026-10-08T00:00:00.000Z",
        });
      }
      const { original, review } = seed(commands);

      const result = commands.workflowTick({ assignee: "jobs" });
      const approve = result.workflow.actions.find((action) => action.type === "approve");
      assert.ok(approve, JSON.stringify(result.workflow));
      assert.equal(approve.originalRef, original.identifier);
      assert.equal(approve.reviewRef, review.identifier);
      assert.ok(
        !result.workflow.alerts.some((alert) => alert.reason === "board_truncated"),
        JSON.stringify(result.workflow.alerts),
      );
    });
  });

  it("plans instead of throwing when a live delta review's resolution left the snapshot (TP-0271)", async () => {
    await board(({ commands, db }) => {
      // The QT-0386 → QT-0374 shape: the original landed and its resolution is
      // done, so `landing_resolution_of` no longer pulls the resolution in. Only
      // the delta review is live, and it names its target by meta; reading its
      // status crashed the whole tick for every card on the board.
      insertTask(db, { id: "original-1", identifier: "PROJ-9001", status: "done", title: "Landed" });
      insertTask(db, {
        id: "resolution-1",
        identifier: "PROJ-9002",
        status: "done",
        title: "Resolve the landing conflict for PROJ-9001",
        meta_json: JSON.stringify({
          landing_resolution_of: "PROJ-9001",
          landing_resolution_round: "1",
          landing_resolution_attempt: "1",
          no_land: "1",
        }),
      });
      insertTask(db, {
        id: "delta-review",
        identifier: "PROJ-9003",
        status: "in_review",
        title: "Review the landing resolution of PROJ-9001",
        review_of_id: "original-1",
        review_round: 1,
        acceptance_mode: "off",
        meta_json: JSON.stringify({
          review_scope: "merge_resolution",
          review_of: "PROJ-9001",
          review_round: 1,
          landing_resolution_ref: "PROJ-9002",
          landing_resolution_round: "1",
        }),
      });
      insertReport(db, {
        task_id: "delta-review",
        round: 1,
        conclusion: "VERDICT: APPROVE",
        acceptance_json: "[]",
        evidence_json: JSON.stringify([{ kind: "command", cmd: "node --test test/x.test.mjs", exit_code: 0 }]),
        author_id: "jobs",
      });

      const result = commands.workflowTick({ assignee: "jobs" });
      const close = result.workflow.actions.find((action) => action.type === "close_review");
      assert.ok(close, JSON.stringify(result.workflow));
      assert.equal(close.reviewRef, "PROJ-9003");
      assert.equal(close.reason, "resolution_missing");
      assert.ok(
        result.workflow.alerts.some((alert) => alert.type === "landing_resolution_missing"),
        JSON.stringify(result.workflow.alerts),
      );
    });
  });

  it("counts a done resolution card when planning the next landing attempt", async () => {
    await board(({ commands, db }) => {
      const original = landingConflictWithAttempt(commands, db);

      const result = commands.workflowTick({ assignee: "jobs" });
      const create = result.workflow.actions.find((action) => action.type === "create_resolution");
      assert.ok(create, JSON.stringify(result.workflow));
      assert.equal(create.attempt, 2);
      assert.equal(create.idem, `landing-resolution|${original.identifier}|r1|a2`);
      assert.equal(create.target, `landing-resolution:${original.identifier}:r1:a2`);
    });
  });

  it("counts an archived done resolution card when planning the next landing attempt (TP-0221)", async () => {
    await board(({ commands, db }) => {
      const original = landingConflictWithAttempt(commands, db, { archived: true });
      // The card is really archived: the regression is a lost board-history
      // read, not a missing status.
      assert.notEqual(commands.getTask({ id: "resolution-1" }).archivedAt, null);

      // The attempt counter is history, not live work. Dropping the archived
      // done attempt resets the count and reuses a finished attempt's idem and
      // target — the delta review identity of the archived round.
      const result = commands.workflowTick({ assignee: "jobs" });
      const create = result.workflow.actions.find((action) => action.type === "create_resolution");
      assert.ok(create, JSON.stringify(result.workflow));
      assert.equal(create.attempt, 2);
      assert.equal(create.idem, `landing-resolution|${original.identifier}|r1|a2`);
      assert.equal(create.target, `landing-resolution:${original.identifier}:r1:a2`);
    });
  });
});

// ---------------------------------------------------------------------------
// 0031 — the review-card assignee and auto-accept in the board snapshot
// ---------------------------------------------------------------------------

describe("commands/workflowTick — 0031", () => {
  function deliverPlain(commands, projectId = "proj", acceptanceMode = "off") {
    const task = commands.createTask({
      projectId,
      title: "Do the thing",
      assignee: "linus",
      acceptanceMode,
      actor: HUMAN,
    });
    commands.moveStatus({ id: task.id, to: "in_progress", actor: WORKER });
    commands.deliver({ taskId: task.id, report: DELIVERY, actor: WORKER });
    return task;
  }

  it("dispatches the review card to the reconcile assignee", async () => {
    await board(({ commands }) => {
      commands.createProject({ id: "p2", name: "P2", actor: HUMAN });
      const task = commands.createTask({
        projectId: "p2",
        title: "Needs review",
        assignee: "linus",
        actor: HUMAN,
      });
      assert.equal(task.acceptanceMode, "auto");
      commands.moveStatus({ id: task.id, to: "in_progress", actor: WORKER });
      commands.deliver({ taskId: task.id, report: DELIVERY, actor: WORKER });

      const result = commands.workflowTick({ assignee: "jobs" });
      const dispatch = result.workflow.actions.find((action) => action.type === "create_review");
      assert.ok(dispatch, "the required card is dispatched");
      assert.equal(dispatch.reviewer, "jobs");
    });
  });

  it("gives the review card requirement, plan and omission items, within the acceptance cap", async () => {
    await board(({ commands }) => {
      commands.createProject({ id: "p2", name: "P2", actor: HUMAN });
      const items = Array.from({ length: 60 }, (_, index) => `criterion ${index}`);
      const task = commands.createTask({
        projectId: "p2",
        title: "Needs review",
        assignee: "linus",
        meta: { acceptance: items },
        actor: HUMAN,
      });
      commands.moveStatus({ id: task.id, to: "in_progress", actor: WORKER });
      commands.deliver({
        taskId: task.id,
        report: {
          conclusion: "done",
          acceptance: items.map((text) => ({ text, status: "met", note: "ran it (evidence[1])" })),
          evidence: [{ kind: "commit", sha: "abc1234" }],
          author: WORKER,
        },
        actor: WORKER,
      });

      const dispatch = commands
        .workflowTick({ assignee: "jobs" })
        .workflow.actions.find((action) => action.type === "create_review");
      assert.ok(dispatch, "the required card is dispatched");
      assert.match(dispatch.description, /Reference material/);
      assert.match(dispatch.description, /Omission check/);
      assert.match(dispatch.description, /\.meerkat\/[^/]+\//);
      assert.match(dispatch.description, /plan\.md \(the worker's plan\)/);
      assert.match(dispatch.description, /absence alone is not a reject/);
      assert.ok(
        dispatch.acceptance.length <= ACCEPTANCE_MAX_ITEMS,
        "the review card stays inside the acceptance cap",
      );
      assert.deepEqual(dispatch.acceptance.slice(0, 60), items, "the original baseline is copied whole");
      assert.ok(
        dispatch.acceptance.includes("The delivery report is consistent with its evidence anchors"),
      );
      assert.ok(
        dispatch.acceptance.some((text) => /Every requirement in the original description/.test(text)),
      );
      assert.ok(dispatch.acceptance.some((text) => /plan\.md/.test(text)));
    });
  });

  it("carries a rejection's must-fix items into the next round's baseline and review card", async () => {
    await board(({ commands }) => {
      const original = commands.createTask({
        projectId: "proj",
        title: "Do the thing",
        assignee: "linus",
        acceptanceMode: "auto",
        meta: { acceptance: ["the thing works"] },
        actor: HUMAN,
      });
      commands.moveStatus({ id: original.id, to: "in_progress", actor: WORKER });
      commands.deliver({
        taskId: original.id,
        report: {
          ...DELIVERY,
          acceptance: [{ text: "the thing works", status: "met", note: "evidence[1] — ran it" }],
        },
        actor: WORKER,
      });

      const review = commands.createTask({
        projectId: "proj",
        title: "Review Do the thing",
        assignee: "jobs",
        reviewOf: original.identifier,
        reviewRound: 1,
        meta: { flow: "B" },
        actor: HUMAN,
      });
      commands.moveStatus({ id: review.id, to: "in_progress", actor: REVIEWER });
      commands.deliver({
        taskId: review.id,
        report: {
          conclusion: "VERDICT: REJECT\n\n1. add the e2e case for a canceled child",
          acceptance: [{ text: "the evidence matches", status: "not_met" }],
          evidence: [{ kind: "path", path: "src/thing.mjs" }],
          leftovers: "the e2e case for a canceled child is missing",
          author: REVIEWER,
        },
        actor: REVIEWER,
      });

      const rejected = commands
        .workflowTick({ assignee: "jobs" })
        .workflow.actions.find((action) => action.type === "reject_task");
      assert.ok(rejected, "the delivery is rejected");
      assert.deepEqual(rejected.mustFix, ["add the e2e case for a canceled child"]);

      // The executor's writes: the round bump unlocks the baseline, then the
      // must-fix items land, then the card is released to the pool.
      commands.moveStatus({ id: original.id, to: "in_progress", actor: WORKER });
      commands.updateTask({ id: original.id, acceptance: rejected.mustFix, actor: { kind: "system", id: "Board" } });
      commands.moveStatus({ id: original.id, to: "todo", actor: WORKER });
      // The executor closes the review card last; without it the next tick
      // would still treat this original as handled by the outcome.
      commands.moveStatus({ id: review.id, to: "done", actor: { kind: "system", id: "Board" } });
      assert.deepEqual(commands.getTask({ id: original.id }).acceptance, [
        "the thing works",
        "add the e2e case for a canceled child",
      ]);

      commands.claim({ id: original.id, actor: WORKER });
      commands.deliver({
        taskId: original.id,
        report: {
          ...DELIVERY,
          acceptance: [
            { text: "the thing works", status: "met", note: "evidence[1] — ran it" },
            { text: "add the e2e case for a canceled child", status: "met", note: "evidence[2] — the new test" },
          ],
          evidence: [
            { kind: "commit", sha: "abc1234" },
            { kind: "command", cmd: "node --test test/thing.test.mjs", exit_code: 0 },
          ],
        },
        actor: WORKER,
      });

      const dispatch = commands
        .workflowTick({ assignee: "jobs" })
        .workflow.actions.find((action) => action.type === "create_review");
      assert.ok(dispatch, "round 2 is dispatched for review");
      assert.ok(
        dispatch.acceptance.includes("add the e2e case for a canceled child"),
        "the next review card owes an answer to the last round's finding",
      );

      // And an APPROVE that ignores it is refused at acceptance, not merely
      // noted: the carried item is an ordinary criterion of both baselines.
      const finding = "add the e2e case for a canceled child";
      const review2 = commands.createTask({
        projectId: "proj",
        title: "Review round 2",
        assignee: "jobs",
        reviewOf: original.identifier,
        reviewRound: 2,
        meta: { flow: "B", acceptance: dispatch.acceptance },
        actor: HUMAN,
      });
      commands.moveStatus({ id: review2.id, to: "in_progress", actor: REVIEWER });
      commands.deliver({
        taskId: review2.id,
        report: {
          conclusion: "VERDICT: APPROVE\n\nEverything else checks out.",
          acceptance: dispatch.acceptance
            .filter((text) => text !== finding)
            .map((text) => ({ text, status: "met", note: "evidence[2] — the run" })),
          evidence: [
            { kind: "commit", sha: "abc1234" },
            { kind: "command", cmd: "node --test test/thing.test.mjs", exit_code: 0 },
          ],
          author: REVIEWER,
        },
        actor: REVIEWER,
      });
      assert.throws(
        () => commands.moveStatus({ id: original.id, to: "done", actor: { kind: "system", id: "Board" } }),
        (err) =>
          err.code === "ACCEPTANCE_INCOMPLETE" &&
          err.details.missing.some((item) => item.text === finding),
        "an APPROVE that drops the last round's finding does not accept the card",
      );
    });
  });

  it("keeps an archived project's review gate — its in-flight cards still dispatch", async () => {
    await board(({ db, commands }) => {
      commands.createProject({
        id: "p2",
        name: "P2",
        meta: { review_gate: "npm run check" },
        actor: HUMAN,
      });
      const task = commands.createTask({
        projectId: "p2",
        title: "Needs review",
        assignee: "linus",
        actor: HUMAN,
      });
      // Archive the project after the card exists: the board must still read
      // its gate, or the review card is created without the declared check.
      db.prepare("UPDATE projects SET archived_at = ? WHERE id = ?").run(
        "2026-10-19T10:00:00.000Z",
        "p2",
      );
      commands.moveStatus({ id: task.id, to: "in_progress", actor: WORKER });
      commands.deliver({ taskId: task.id, report: DELIVERY, actor: WORKER });

      const result = commands.workflowTick({ assignee: "jobs" });
      const dispatch = result.workflow.actions.find((action) => action.type === "create_review");
      assert.ok(dispatch);
      assert.match(dispatch.description, /Declared gate: npm run check/);
    });
  });

  it("plans an auto_accept for a delivered card that needs no review", async () => {
    await board(({ commands }) => {
      const task = deliverPlain(commands);
      const result = commands.workflowTick({ assignee: "jobs" });
      const action = result.workflow.actions.find((item) => item.type === "auto_accept");
      assert.ok(action);
      assert.equal(action.originalRef, task.identifier);
      assert.equal(action.acceptedBy, "loop-auto");
      assert.equal(result.workflow.summary.autoAccepted, 1);
    });
  });

  it("leaves a human-accepted card for the human", async () => {
    await board(({ commands }) => {
      const task = deliverPlain(commands, "proj", "human");
      const result = commands.workflowTick({ assignee: "jobs" });
      assert.equal(result.workflow.actions.some((item) => item.type === "auto_accept"), false);
      assert.equal(
        result.workflow.alerts.some((alert) => alert.type === "auto_accept_skipped"),
        false,
      );
      assert.equal(commands.getTask({ id: task.id }).acceptanceMode, "human");
      // Round 2 — review is not gated by the mode: the human card is dispatched.
      const dispatch = result.workflow.actions.find((item) => item.type === "create_review");
      assert.ok(dispatch, JSON.stringify(result.workflow));
      assert.equal(dispatch.originalRef, task.identifier);
    });
  });
});

describe("commands/workflowTick — containers are reviewed too (round 2)", () => {
  /**
   * A done child, then an epic attached to it afterwards. The child's own move
   * cannot close the container (no edge yet), so the next `workflowTick` is what
   * rolls the epic up — the one-pass reconcile-then-snapshot path.
   */
  function doneChild(commands, title) {
    const child = commands.createTask({
      projectId: "proj",
      title,
      assignee: "linus",
      acceptanceMode: "off",
      actor: HUMAN,
    });
    commands.claim({ id: child.id, actor: WORKER });
    commands.deliver({ taskId: child.id, report: DELIVERY, actor: WORKER });
    commands.moveStatus({ id: child.id, to: "done", actor: WORKER });
    return child;
  }

  function lateEpic(commands, child, extra = {}) {
    const epic = commands.createTask({
      projectId: "proj",
      title: "Container",
      kind: "epic",
      actor: HUMAN,
      ...extra,
    });
    commands.addRelation({ type: "parent", source: epic.id, target: child.id, actor: HUMAN });
    return epic;
  }

  it("rolls a finished epic up and dispatches its review in the same tick", async () => {
    await board(({ commands }) => {
      const child = doneChild(commands, "Child");
      const epic = lateEpic(commands, child);
      assert.equal(commands.getTask({ id: epic.id }).acceptanceMode, "auto");

      const result = commands.workflowTick({ assignee: "jobs" });

      assert.equal(commands.getTask({ id: epic.id }).status, "in_review");
      const dispatch = result.workflow.actions.find(
        (item) => item.type === "create_review" && item.originalRef === epic.identifier,
      );
      assert.ok(dispatch, `a finished epic must be dispatched in the same pass: ${JSON.stringify(result.workflow)}`);
      assert.equal(dispatch.round, 1);
      assert.equal(
        result.workflow.actions.some((item) => item.type === "auto_accept" && item.originalRef === epic.identifier),
        false,
        "an unmarked epic is reviewed, not auto-accepted",
      );
    });
  });

  it("keeps an explicit off epic on the auto-accept path", async () => {
    await board(({ commands }) => {
      const child = doneChild(commands, "Child");
      const epic = lateEpic(commands, child, { acceptanceMode: "off" });

      const result = commands.workflowTick({ assignee: "jobs" });

      assert.equal(commands.getTask({ id: epic.id }).status, "in_review");
      const action = result.workflow.actions.find(
        (item) => item.type === "auto_accept" && item.originalRef === epic.identifier,
      );
      assert.ok(action, JSON.stringify(result.workflow));
      assert.equal(
        result.workflow.actions.some(
          (item) => item.type === "create_review" && item.originalRef === epic.identifier,
        ),
        false,
      );
    });
  });
});

// ---------------------------------------------------------------------------
// TP-0233 — the loop's evolution defaults reach the planner through the board
// ---------------------------------------------------------------------------

describe("commands/workflowTick — the loop's evolution defaults", () => {
  /**
   * A hand-written / legacy evolution: its brief predates the two budget keys,
   * so only the loop default can decide its cap and its slice. The board's
   * shape trigger refuses such a row from the service, so the fixture drops it
   * for this one insert — this is exactly the card the default exists for.
   */
  function legacyEvolution(fn) {
    return board(({ db, commands }) => {
      db.prepare("DROP TRIGGER tr_tasks_evolution_shape_ins").run();
      const id = insertTask(db, {
        id: "evolution-legacy",
        identifier: "PROJ-0100",
        kind: "evolution",
        status: "todo",
        title: "A hand-written evolution",
        acceptance_json: JSON.stringify(["criterion"]),
        evolution_json: JSON.stringify({
          goal: "the goal",
          criteria: ["criterion"],
          evaluation: { criterion: "review" },
          frozen_by: "Terry",
          frozen_at: "2026-11-17T00:00:00.000Z",
        }),
      });
      return fn({ db, commands, id });
    });
  }

  const actionOf = (result, type) => result.workflow.actions.find((item) => item.type === type);

  it("caps a legacy card at the code default: the fill may tighten, never relax", async () => {
    await legacyEvolution(({ db, commands, id }) => {
      db.prepare("UPDATE tasks SET delivery_round = 13 WHERE id = ?").run(id);

      // No loop value: the code default of 12 is the only cap.
      assert.equal(actionOf(commands.workflowTick({}), "hold_card")?.code, "evolution_cap");

      // Breakers are constitution (TP-0595): a raised fill cannot unfreeze the
      // cap — 13..64 is a person's freeze on the card, never configuration. The
      // hold carries TP-0601's parking marker (ADR 0046) for the crash-replay read.
      const raised = commands.workflowTick({ evolutionMaxRounds: 30 });
      const parked = actionOf(raised, "hold_card");
      assert.ok(
        parked,
        `the raised fill must not unhold: ${JSON.stringify(raised.workflow.actions)}`,
      );
      assert.equal(parked.code, "evolution_cap");
      assert.equal(parked.marker.loop_hold_code, "evolution_cap");

      // The fill still reaches the planner through the board (ADR 0027): a
      // tightened cap holds a round the code default would let plan.
      db.prepare("UPDATE tasks SET delivery_round = 8 WHERE id = ?").run(id);
      assert.ok(
        actionOf(commands.workflowTick({}), "dispatch_evolution_plan"),
        "round 8 plans at the default 12",
      );
      const tightened = commands.workflowTick({ evolutionMaxRounds: 6 });
      assert.equal(
        actionOf(tightened, "hold_card")?.code,
        "evolution_cap",
        JSON.stringify(tightened.workflow.actions),
      );
    });
  });

  it("checkpoints on the loop's slice, not the code default", async () => {
    await legacyEvolution(({ db, commands, id }) => {
      db.prepare("UPDATE tasks SET delivery_round = 5 WHERE id = ?").run(id);

      // Default slice 12: round 5 is an ordinary replan.
      assert.equal(actionOf(commands.workflowTick({}), "dispatch_evolution_plan")?.decision, "replan");

      // A loop slice of 4 is spent at round 5: the director is asked.
      const sliced = commands.workflowTick({ evolutionSliceRounds: 4 });
      assert.equal(
        actionOf(sliced, "dispatch_evolution_plan")?.decision,
        "checkpoint",
        JSON.stringify(sliced.workflow.actions),
      );
    });
  });
});

describe("commands/workflowTick — the guard reads the record rows (TP-0597)", () => {
  /**
   * A card back in `todo` after one reviewed round — the shape the loop's
   * two-hop reject leaves behind — plus `count` applied-rejection record
   * comments and a stale mirror value in `meta.review_rejects`.
   */
  function reworkedCard(commands) {
    const original = commands.createTask({
      projectId: "proj",
      title: "Keeps coming back",
      assignee: "linus",
      acceptanceMode: "auto",
      actor: HUMAN,
    });
    commands.moveStatus({ id: original.id, to: "in_progress", actor: WORKER });
    commands.deliver({ taskId: original.id, report: DELIVERY, actor: WORKER });
    // The loop's two-hop reject: in_review → in_progress (the round bump) → todo.
    commands.moveStatus({ id: original.id, to: "in_progress", actor: WORKER });
    commands.moveStatus({ id: original.id, to: "todo", actor: WORKER });
    return original;
  }

  function seedRejections(commands, task, count) {
    for (let index = 1; index <= count; index += 1) {
      commands.addComment({
        taskId: task.id,
        body: `${formatRejectRecordLine({ reviewRef: "TP-0500", round: index })}\n\n1. fix it`,
        kind: "change",
        actor: WORKER,
      });
    }
  }

  it("parks on the record count when the mirror is stale", async () => {
    await board(({ db, repos, commands }) => {
      const original = reworkedCard(commands);
      seedRejections(commands, original, 4);
      // The legacy shape: the mirror started mid-life and says zero rejections.
      db.prepare("UPDATE tasks SET meta_json = JSON_SET(meta_json, '$.review_rejects', '0') WHERE id = ?").run(
        original.id,
      );

      const result = commands.workflowTick({});
      const hold = result.workflow.actions.find((action) => action.type === "hold_card");
      assert.ok(hold, "the record rows are the guard's source, whatever the mirror says");
      assert.equal(hold.code, "rework_cap");
      assert.equal(hold.marker.loop_hold_retry_base, "4", "the hold parks at the record count");
    });
  });

  it("plans the same hold while both sources agree (dual-source period)", async () => {
    await board(({ db, repos, commands }) => {
      const original = reworkedCard(commands);
      seedRejections(commands, original, 4);
      // What the executor writes alongside the fourth record comment.
      db.prepare("UPDATE tasks SET meta_json = JSON_SET(meta_json, '$.review_rejects', '4') WHERE id = ?").run(
        original.id,
      );

      const agreed = commands.workflowTick({});
      const hold = agreed.workflow.actions.find((action) => action.type === "hold_card");
      assert.ok(hold, "the bound fires from either source");
      assert.equal(hold.marker.loop_hold_retry_base, "4");

      // And a card whose mirror alone reaches the bound keeps holding when the
      // caller supplies no record read (the fallback the unit tests use).
      // `loop_hold_at` is the tick's clock and differs between the two runs,
      // so the comparison is on everything the decision carries.
      const fallback = commands.workflowTick({});
      const stampless = (actions) =>
        actions.map((action) =>
          action.marker === undefined
            ? action
            : { ...action, marker: { ...action.marker, loop_hold_at: "<clock>" } },
        );
      assert.deepEqual(stampless(fallback.workflow.actions), stampless(agreed.workflow.actions));
    });
  });
});
