/**
 * TP-0242 — `acceptance_ready` is the board's own close judgement, on the wire.
 *
 * The bug this pins: the Web drawer and the loop console each derived "a human
 * may accept this now" from the board reading, and the derivation disagreed with
 * the board itself in two states (`no review card yet`, `review canceled`). The
 * card then offered an Accept the server refused with `REVIEW_REQUIRED`.
 *
 * The fix is one source of truth: `task.acceptance_ready` on the wire, computed
 * by the same predicate `moveStatus(→ done)` enforces. This test is the contract
 * between the two — every state below asserts **both** halves, so a change to
 * either the projection or the gate that makes them disagree is red.
 *
 * The states are the ones the card names:
 *
 *   * no review card for the round        → false, `REVIEW_REQUIRED`
 *   * the review is still open            → false, `REVIEW_PENDING`
 *   * the review was canceled             → false, `REVIEW_REQUIRED`
 *   * the review recorded a REJECT        → false, `REVIEW_REQUIRED`
 *   * APPROVE, and the review card closed → true,  the move succeeds
 *
 * A review card and a card outside `in_review` are both `false`: the field
 * answers "would `in_review → done` pass", and neither is that act.
 */

import assert from "node:assert/strict";
import test, { after, describe, it } from "node:test";

import { createCommands, createContext } from "../../src/core/commands/index.mjs";
import { createRepositories } from "../../src/core/storage/repositories/index.mjs";
import { taskPayload } from "../../src/server/task-view.mjs";
import { cleanupTempDirs, withBoard } from "../helpers/sqlite-fixture.mjs";

after(cleanupTempDirs);

const AGENT = { kind: "agent", id: "linus" };
const HUMAN = { kind: "human", id: "Terry" };
const BASELINE = ["the acceptance item under test"];

/** A board with repositories, commands and one project. */
async function board(fn) {
  return withBoard(({ db }) => {
    const repos = createRepositories(db);
    const ctx = createContext({ db, repos });
    const commands = createCommands(ctx);
    commands.createProject({ id: "proj", name: "Project", actor: HUMAN });
    return fn({ repos, ctx, commands });
  });
}

/** A report that answers `BASELINE` with one anchored `met`. */
const report = (overrides = {}) => ({
  conclusion: "M1 core is done.",
  acceptance: [{ text: BASELINE[0], status: "met", note: "evidence[1] — the run" }],
  evidence: [{ kind: "commit", sha: "dcd7d15" }],
  author: AGENT,
  ...overrides,
});

/** A `human` card delivered to review, with the baseline frozen. */
function deliveredHumanCard(commands) {
  const original = commands.createTask({
    projectId: "proj",
    title: "a person closes this",
    meta: { acceptance: BASELINE },
    acceptanceMode: "human",
    actor: HUMAN,
  });
  commands.claim({ id: original.id, actor: AGENT });
  commands.deliver({ taskId: original.id, report: report(), actor: AGENT });
  return commands.getTask({ id: original.id });
}

/** A claimed review card auditing `original`'s current round. */
function openReview(commands, original) {
  const review = commands.createTask({
    projectId: "proj",
    title: `Review ${original.identifier}`,
    allowDup: true,
    reviewOf: original.identifier,
    reviewRound: original.deliveryRound,
    actor: AGENT,
  });
  commands.claim({ id: review.id, actor: AGENT });
  return commands.getTask({ id: review.id });
}

/** The wire value the server actually serves for this card. */
const wireOf = (repos, task) => taskPayload(repos, task).task.acceptance_ready;

/** The board's own answer to `in_review → done` for a person. */
function closeAttempt(commands, task) {
  try {
    commands.moveStatus({ id: task.id, to: "done", actor: HUMAN });
    return null;
  } catch (err) {
    return err.code ?? "UNKNOWN";
  }
}

describe("acceptance_ready — the wire field and the close gate agree", () => {
  it("is false before a review card exists, and the close is refused", async () => {
    await board(({ repos, commands }) => {
      const original = deliveredHumanCard(commands);
      assert.equal(wireOf(repos, original), false, "a card with no review card yet is not ready");
      assert.equal(closeAttempt(commands, original), "REVIEW_REQUIRED");
    });
  });

  it("is false while the review is open, and the close is refused", async () => {
    await board(({ repos, commands }) => {
      const original = deliveredHumanCard(commands);
      openReview(commands, original);
      assert.equal(wireOf(repos, commands.getTask({ id: original.id })), false);
      assert.equal(closeAttempt(commands, commands.getTask({ id: original.id })), "REVIEW_PENDING");
    });
  });

  it("is false when the review was canceled, and the close is refused", async () => {
    await board(({ repos, commands }) => {
      const original = deliveredHumanCard(commands);
      const review = openReview(commands, original);
      commands.moveStatus({ id: review.id, to: "canceled", actor: AGENT });
      assert.equal(wireOf(repos, commands.getTask({ id: original.id })), false, "canceled is not an approval");
      assert.equal(closeAttempt(commands, commands.getTask({ id: original.id })), "REVIEW_REQUIRED");
    });
  });

  it("is false when the review recorded a REJECT, and the close is refused", async () => {
    await board(({ repos, commands }) => {
      const original = deliveredHumanCard(commands);
      const review = openReview(commands, original);
      commands.deliver({
        taskId: review.id,
        report: report({ conclusion: "VERDICT: REJECT\n\nThe second criterion is unmet." }),
        actor: AGENT,
      });
      commands.moveStatus({ id: review.id, to: "done", actor: HUMAN });
      assert.equal(wireOf(repos, commands.getTask({ id: original.id })), false);
      assert.equal(closeAttempt(commands, commands.getTask({ id: original.id })), "REVIEW_REQUIRED");
    });
  });

  it("is true once the round is APPROVE'd and the review card is closed, and the close lands", async () => {
    await board(({ repos, commands }) => {
      const original = deliveredHumanCard(commands);
      const review = openReview(commands, original);
      commands.deliver({
        taskId: review.id,
        report: report({
          conclusion: "VERDICT: APPROVE\nLooks right.",
          evidence: [
            { kind: "commit", sha: "dcd7d15" },
            { kind: "command", cmd: "node --test test/contract/acceptance-ready.test.mjs", exit_code: 0 },
          ],
        }),
        actor: AGENT,
      });
      commands.moveStatus({ id: review.id, to: "done", actor: HUMAN });

      assert.equal(wireOf(repos, commands.getTask({ id: original.id })), true);
      assert.equal(closeAttempt(commands, commands.getTask({ id: original.id })), null);
      assert.equal(commands.getTask({ id: original.id }).status, "done");
    });
  });

  it("is false for a card that is not in review and for a review card itself", async () => {
    await board(({ repos, commands }) => {
      const todo = commands.createTask({ projectId: "proj", title: "not delivered", actor: HUMAN });
      assert.equal(wireOf(repos, todo), false, "there is no in_review → done act to be ready for");

      const original = deliveredHumanCard(commands);
      const review = openReview(commands, original);
      assert.equal(wireOf(repos, review), false, "a review card is bookkeeping, not an acceptance");
    });
  });
});
