/**
 * TP-0231 — the evolution evaluation gate (ADR 0027 §6.1, P3).
 *
 * `evolution-container.test.mjs` proves what the container rolls up;
 * `evolution-shape.test.mjs` proves what the brief stores. This file proves the
 * three rules an APPROVE over a frozen evolution adds, all through the service
 * layer so the refusal is the one a reviewer actually receives:
 *
 *   * a frozen criterion is never `not_applicable` — a cancelled child is not
 *     proof (`details.reason = "evolution_criterion_na"`);
 *   * a `command:<cmd>` criterion is met only by a report command anchor with
 *     that command (normalised) and `exit_code: 0`; a failed run is not evidence
 *     (`details.reason = "evolution_evaluation_missing"`);
 *   * APPROVE requires every criterion `met`, and a metric is an optional
 *     observation — no gate reads it, so an APPROVE without one passes.
 *
 * The 128-criterion ceiling is also measured against the review card a 192-item
 * baseline here: the frozen list plus the generic review checklist must fit, or
 * a criterion is silently dropped.
 *
 * Every refusal is `ACCEPTANCE_INCOMPLETE`, the code the web error mapper turns
 * into a sentence (`test/web/error-text.test.mjs`).
 */

import assert from "node:assert/strict";
import test, { after, describe, it } from "node:test";

import { createCommands, createContext } from "../../src/core/commands/index.mjs";
import { createRepositories } from "../../src/core/storage/repositories/index.mjs";
import { planWorkflowTick } from "../../src/core/domain/workflow.mjs";
import { cleanupTempDirs, withBoard } from "../helpers/sqlite-fixture.mjs";

after(cleanupTempDirs);

const AGENT = { kind: "agent", id: "linus" };
const HUMAN = { kind: "human", id: "Terry" };
const CRITERIA = ["the suite passes", "a person signs the goal off"];
const COMMAND = "node --test test/x.test.mjs";
const EVOLUTION_REVIEW_CHECKLIST = 7;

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
    criterion: CRITERIA,
    criterionCommands: [`${CRITERIA[0]}=${COMMAND}`],
    // `auto` is the mode an independent synthesis review serves; `off` has no
    // reviewer and declares its own criterion rows.
    acceptanceMode: "auto",
    actor: HUMAN,
    ...overrides,
  });

/** Deliver one child to `done`, which rolls the evolution up into `in_review`. */
function incrementDone(commands, evolution) {
  const child = commands.createTask({
    projectId: "proj",
    title: "the increment",
    acceptanceMode: "off",
    meta: { evolution_of: evolution.identifier, plan_round: "1" },
    actor: HUMAN,
  });
  commands.addRelation({ type: "parent", source: evolution.id, target: child.id, actor: HUMAN });
  commands.claim({ id: child.id, actor: AGENT });
  commands.deliver({
    taskId: child.id,
    to: "done",
    report: {
      conclusion: "the increment landed.",
      acceptance: [{ text: "the child's work", status: "met", note: "evidence[1] — the commit" }],
      evidence: [{ kind: "commit", sha: "aa84948a" }],
      author: AGENT,
    },
    actor: AGENT,
  });
  return commands.getTask({ id: evolution.id });
}

/** The review card the loop would dispatch, claimed and ready to answer. */
function openReview(commands, evolution) {
  const review = commands.createTask({
    projectId: "proj",
    title: `Review ${evolution.identifier}`,
    reviewOf: evolution.identifier,
    reviewRound: evolution.deliveryRound,
    acceptance: CRITERIA,
    actor: AGENT,
  });
  commands.claim({ id: review.id, actor: AGENT });
  return review;
}

/** A synthesis-review report: the frozen criteria answered, with anchors. */
const synthesisReport = (overrides = {}) => ({
  conclusion: "VERDICT: APPROVE\n\nThe increment is judged against the frozen criteria.",
  acceptance: [
    { text: CRITERIA[0], status: "met", note: "evidence[1] — the reviewer ran the frozen command" },
    { text: CRITERIA[1], status: "met", note: "evidence[2] — the rollup and the child's report" },
  ],
  evidence: [
    { kind: "command", cmd: COMMAND, exit_code: 0 },
    { kind: "commit", sha: "aa84948a" },
  ],
  author: AGENT,
  ...overrides,
});

/** Board → evolution in review → open review card. */
function inReview(commands) {
  const evolution = createEvolution(commands);
  const rolled = incrementDone(commands, evolution);
  assert.equal(rolled.status, "in_review", "the last child's delivery rolls the evolution up");
  return { evolution: rolled, review: openReview(commands, rolled) };
}

/** Deliver the review report and return the refusal, or fail when it passes. */
function refusalOf(commands, review, report) {
  try {
    commands.deliver({ taskId: review.id, report, actor: AGENT });
    assert.fail("expected the evolution verdict gate to refuse the APPROVE");
  } catch (err) {
    return err;
  }
}

describe("contract/evolution-gate — a criterion is never not_applicable", () => {
  it("refuses an APPROVE that answers a frozen criterion not_applicable", async () => {
    await board(({ commands }) => {
      const { review } = inReview(commands);
      const report = synthesisReport();
      report.acceptance[0] = {
        text: CRITERIA[0],
        status: "not_applicable",
        note: "the child that would prove it was cancelled",
      };
      const err = refusalOf(commands, review, report);
      assert.equal(err.code, "ACCEPTANCE_INCOMPLETE");
      assert.equal(err.details.reason, "evolution_criterion_na");
      assert.deepEqual(err.details.notApplicable, [CRITERIA[0]]);
    });
  });
});

describe("contract/evolution-gate — a repeated answer merges by its worst status", () => {
  // The board reads a report's duplicate lines through one canonical merge
  // (`domain/acceptance.mjs#mergeReportItems`): the worst status wins, so a
  // `met` line followed by `not_applicable` answers the criterion
  // not_applicable. The verdict gate must read the same merge, or the refusal
  // depends on which line the reviewer happened to write first.
  it("refuses met followed by not_applicable", async () => {
    await board(({ commands }) => {
      const { review } = inReview(commands);
      const report = synthesisReport();
      report.acceptance.splice(1, 0, {
        text: CRITERIA[0],
        status: "not_applicable",
        note: "the child that would prove it was cancelled",
      });
      const err = refusalOf(commands, review, report);
      assert.equal(err.code, "ACCEPTANCE_INCOMPLETE");
      assert.equal(err.details.reason, "evolution_criterion_na");
      assert.deepEqual(err.details.notApplicable, [CRITERIA[0]]);
    });
  });

  it("refuses not_applicable followed by met — the verdict is not line-order dependent", async () => {
    await board(({ commands }) => {
      const { review } = inReview(commands);
      const report = synthesisReport();
      report.acceptance.splice(0, 0, {
        text: CRITERIA[0],
        status: "not_applicable",
        note: "the child that would prove it was cancelled",
      });
      const err = refusalOf(commands, review, report);
      assert.equal(err.code, "ACCEPTANCE_INCOMPLETE");
      assert.equal(err.details.reason, "evolution_criterion_na");
      assert.deepEqual(err.details.notApplicable, [CRITERIA[0]]);
    });
  });

  it("still passes when the repeated answer is met both times", async () => {
    await board(({ commands }) => {
      const { review } = inReview(commands);
      const report = synthesisReport();
      report.acceptance.splice(1, 0, {
        text: CRITERIA[0],
        status: "met",
        note: "evidence[1] — the same run, restated",
      });
      commands.deliver({ taskId: review.id, report, actor: AGENT });
      assert.equal(commands.getTask({ id: review.id }).status, "in_review");
    });
  });
});

describe("contract/evolution-gate — a command criterion needs a successful run", () => {
  it("refuses a command criterion with no command anchor", async () => {
    await board(({ commands }) => {
      const { review } = inReview(commands);
      const err = refusalOf(
        commands,
        review,
        synthesisReport({ evidence: [{ kind: "commit", sha: "aa84948a" }] }),
      );
      assert.equal(err.code, "ACCEPTANCE_INCOMPLETE");
      assert.equal(err.details.reason, "evolution_evaluation_missing");
      assert.deepEqual(
        err.details.missingCommand.map((item) => item.command),
        [COMMAND],
      );
      // The reviewer can repair this in the same round: the refusal carries the
      // run-the-command hint, not the "this delivery can never be accepted"
      // wrapper a broken producer rollup gets.
      assert.equal(err.details.blockedApproval, undefined);
      assert.match(err.hint.fix, /run each frozen command/);
    });
  });

  it("normalises the recorded command before matching it", async () => {
    await board(({ commands }) => {
      const { review } = inReview(commands);
      // White-space and NFKC differences do not hide the run; the command's own
      // case is preserved (a shell string is compared, not a criterion).
      const report = synthesisReport();
      report.evidence[0] = { kind: "command", cmd: `  node   --test  test/x.test.mjs `, exit_code: 0 };
      commands.deliver({ taskId: review.id, report, actor: AGENT });
      assert.equal(commands.getTask({ id: review.id }).status, "in_review");
    });
  });

  it("refuses a failed run: an exit code of 1 in the anchors is not evidence", async () => {
    await board(({ commands }) => {
      const { review } = inReview(commands);
      const report = synthesisReport();
      report.evidence[0] = { kind: "command", cmd: COMMAND, exit_code: 1 };
      const err = refusalOf(commands, review, report);
      assert.equal(err.code, "ACCEPTANCE_INCOMPLETE");
      assert.equal(err.details.reason, "evolution_evaluation_missing");
      assert.deepEqual(
        err.details.failedCommand.map((item) => item.exitCodes),
        [[1]],
      );
    });
  });

  it("refuses an APPROVE that answers a criterion partial", async () => {
    await board(({ commands }) => {
      const { review } = inReview(commands);
      const report = synthesisReport({
        // A partial answer obliges the report to say what is left; without it
        // the report is refused for its shape before the verdict gate reads it.
        leftovers: "the person's sign-off is still pending",
      });
      report.acceptance[1] = { text: CRITERIA[1], status: "partial", note: "the sign-off is pending" };
      const err = refusalOf(commands, review, report);
      assert.equal(err.code, "ACCEPTANCE_INCOMPLETE");
      assert.deepEqual(
        err.details.unmet.map((item) => item.text),
        [CRITERIA[1]],
      );
    });
  });
});

describe("contract/evolution-gate — an APPROVE over every met criterion", () => {
  it("passes with no metric, and the evolution can then be closed", async () => {
    await board(({ commands }) => {
      const { evolution, review } = inReview(commands);
      commands.deliver({ taskId: review.id, report: synthesisReport(), actor: AGENT });
      assert.equal(commands.getTask({ id: review.id }).status, "in_review");

      commands.moveStatus({ id: review.id, to: "done", actor: HUMAN });
      const closed = commands.moveStatus({ id: evolution.id, to: "done", actor: HUMAN });
      assert.equal(closed.status, "done");
    });
  });

  it("also passes when the review card carries the optional metric observation", async () => {
    await board(({ commands }) => {
      const { review } = inReview(commands);
      commands.updateTask({
        id: review.id,
        patch: {
          meta: {
            metric: "0.82",
            metric_command: COMMAND,
            metric_round: "1",
          },
        },
        actor: AGENT,
      });
      // The gate reads none of these: a metric is an observation the replan
      // copies into `round_digest`, never a condition of the verdict.
      commands.deliver({ taskId: review.id, report: synthesisReport(), actor: AGENT });
      assert.equal(commands.getTask({ id: review.id }).status, "in_review");
    });
  });
});

describe("contract/evolution-gate — the criterion ceiling fits the review baseline", () => {
  it("keeps all 128 frozen criteria beside the generic review checklist (≤ 192)", async () => {
    const criteria = Array.from({ length: 128 }, (_, index) => `criterion ${index + 1}`);
    const plan = planWorkflowTick({
      tasks: [
        {
          id: "T-1",
          identifier: "PROJ-0001",
          project_id: "proj",
          title: "An evolution",
          status: "in_review",
          kind: "evolution",
          acceptance_mode: "auto",
          delivery_round: 1,
          meta: {},
          acceptance: criteria,
          evolution: {
            goal: "the goal",
            criteria,
            evaluation: Object.fromEntries(criteria.map((text) => [text, "review"])),
          },
          assignee: { id: "linus", display_name: "linus", kind: "agent" },
          status_changed_at: "2026-11-17T00:00:00.000Z",
          created_at: "2026-11-17T00:00:00.000Z",
        },
      ],
      verdicts: {},
      reportsByRef: {},
      config: { assignee: "jobs", maxActions: 20, reviewAgingMs: 60 * 60_000 },
      now: "2026-11-17T00:05:00.000Z",
    });
    const dispatch = plan.actions.find((action) => action.type === "create_review");
    assert.ok(dispatch, "the in-review evolution is dispatched for a synthesis review");
    assert.equal(dispatch.acceptance.length, 128 + EVOLUTION_REVIEW_CHECKLIST);
    assert.ok(dispatch.acceptance.length <= 192, "the review baseline stays inside the board's cap");
    assert.deepEqual(dispatch.acceptance.slice(0, 128), criteria, "no criterion is truncated away");
    // The dispatched card states the protocol it needs: a synthesis at the
    // evolution's height, run from the project directory.
    assert.match(dispatch.description, /SYNTHESIS review/);
    assert.match(dispatch.description, /PROJECT directory/);
    assert.match(dispatch.description, /not_applicable/);
    assert.match(dispatch.description, /meta\.metric/);
  });

  it("refuses a 129th criterion at the writer", async () => {
    await board(({ commands }) => {
      assert.throws(
        () =>
          createEvolution(commands, {
            criterion: Array.from({ length: 129 }, (_, index) => `criterion ${index + 1}`),
            criterionCommands: [],
          }),
        { code: "VALIDATION_FAILED" },
      );
    });
  });
});
