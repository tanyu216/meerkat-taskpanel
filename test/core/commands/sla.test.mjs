/**
 * The SLA read's **scope** (`commands/sla.mjs#slaSnapshot`).
 *
 * The six rows decide over a board set, and a capped board page cannot prove
 * the two negative predicates ("no fix card", "no review card"): the cap is the
 * storage order `sort_order, created_at ASC`, so it drops the *newest* cards —
 * exactly the live work the rows exist for. TP-0211 makes the read the set the
 * rules need instead: every non-terminal card, every card that can close a
 * negative (a bug-labelled fix card, a review card), and the recent terminal
 * history the leader clock needs.
 *
 * The scale fixtures below reproduce the old failure: 520 done rows sit before
 * the live cards in the board's order, so a 500-row read never sees them.
 */

import assert from "node:assert/strict";
import { after, describe, it } from "node:test";

import { createCommands, createContext } from "../../../src/core/commands/index.mjs";
import { createRepositories } from "../../../src/core/storage/repositories/index.mjs";
import { cleanupTempDirs, insertComment, insertTask, withBoard } from "../../helpers/sqlite-fixture.mjs";

after(cleanupTempDirs);

const NOW = "2026-11-16T04:00:00.000Z";
/** Older than the default 7-day leader lookback: reachable only by scope, not history. */
const OLD = "2026-10-01T00:00:00.000Z";
const HUMAN = { kind: "human", id: "Terry" };
const WORKER = { kind: "agent", id: "linus" };

const DELIVERY = {
  conclusion: "The thing is done.",
  acceptance: [{ text: "the thing works", status: "met", note: "ran it (evidence[1])" }],
  evidence: [{ kind: "commit", sha: "abc1234" }],
  author: WORKER,
};

function board(fn) {
  return withBoard(({ db }) => {
    const repos = createRepositories(db);
    const ctx = createContext({ db, repos, clock: () => NOW });
    const commands = createCommands(ctx);
    commands.createProject({ id: "proj", name: "Project", actor: HUMAN });
    return fn({ db, repos, ctx, commands });
  });
}

/**
 * Move a card's clock back *and* after the noise in the board's storage order
 * (`sort_order, created_at`). The old capped read took the first 500 rows, so a
 * live card promoted past the noise is exactly what it dropped.
 */
function age(db, id, at) {
  db.prepare("UPDATE tasks SET sort_order = 500, created_at = ?, status_changed_at = ? WHERE id = ?").run(at, at, id);
}

/** Move only a card's clock: it keeps its place in the board's storage order. */
function stamp(db, id, at) {
  db.prepare("UPDATE tasks SET created_at = ?, status_changed_at = ? WHERE id = ?").run(at, at, id);
}

/** 520 terminal rows, before the live cards in the board's storage order. */
function seedNoise(db) {
  for (let i = 0; i < 520; i += 1) {
    insertTask(db, {
      id: `noise-${i}`,
      identifier: `PROJ-${9000 + i}`,
      status: "done",
      created_at: OLD,
      status_changed_at: OLD,
    });
  }
}

describe("commands/slaSnapshot — the board read is the rule set, not a capped page", () => {
  it("keeps deciding the fix-card negative past the old 500-row cap", async () => {
    await board(({ db, commands }) => {
      seedNoise(db);

      const withFix = commands.createTask({
        projectId: "proj",
        title: "Defect with a fix",
        status: "blocked",
        blockedReason: "clarify",
        actor: WORKER,
      });
      const withoutFix = commands.createTask({
        projectId: "proj",
        title: "Defect without a fix",
        status: "blocked",
        blockedReason: "clarify",
        actor: WORKER,
      });
      age(db, withFix.id, OLD);
      age(db, withoutFix.id, OLD);
      for (const [id, task] of [["c-defect-1", withFix], ["c-defect-2", withoutFix]]) {
        insertComment(db, {
          id,
          task_id: task.id,
          kind: "defect",
          author_kind: "agent",
          author_id: "linus",
          created_at: OLD,
        });
      }
      // Done *and* older than the leader lookback: only the scope's bug-label
      // clause can keep this row visible to the negative predicate. A read that
      // dropped it would report the wait as open, or as undecidable.
      insertTask(db, {
        id: "fix-card",
        identifier: "PROJ-0800",
        status: "done",
        labels: '["category:bug"]',
        meta_json: JSON.stringify({ fixes: withFix.identifier }),
        sort_order: 500,
        created_at: OLD,
        status_changed_at: OLD,
      });

      const result = commands.slaSnapshot({ now: NOW });

      const defectRows = result.alerts.filter((alert) => alert.sla_row === "defect_card_creation");
      assert.deepEqual(
        defectRows.map((alert) => alert.card_id),
        [withoutFix.identifier],
        "the fixed defect is closed; the open one is reported",
      );
      assert.equal(defectRows[0].evidence.open_predicate, "no_fix_card");
      assert.equal(defectRows[0].confidence, "high");
      assert.equal(result.board_truncated, false);
      for (const alert of result.alerts) {
        assert.doesNotMatch(
          String(alert.evidence?.open_predicate ?? ""),
          /undecidable/,
          `${alert.card_id}/${alert.sla_row} must be decided, not marked undecidable`,
        );
      }
    });
  });

  it("keeps deciding the review-card negative past the old 500-row cap", async () => {
    await board(({ db, commands }) => {
      seedNoise(db);

      const delivered = (title) => {
        const task = commands.createTask({
          projectId: "proj",
          title,
          assignee: "linus",
          acceptanceMode: "auto",
          actor: HUMAN,
        });
        commands.moveStatus({ id: task.id, to: "in_progress", actor: WORKER });
        commands.deliver({ taskId: task.id, report: DELIVERY, actor: WORKER });
        age(db, task.id, OLD);
        return task;
      };
      const reviewed = delivered("Reviewed delivery");
      const unreviewed = delivered("Unreviewed delivery");

      const review = commands.createTask({
        projectId: "proj",
        title: "Review of a delivery",
        assignee: "jobs",
        reviewOf: reviewed.identifier,
        reviewRound: commands.getTask({ id: reviewed.id }).deliveryRound,
        actor: HUMAN,
      });
      commands.moveStatus({ id: review.id, to: "in_progress", actor: { kind: "agent", id: "jobs" } });
      commands.deliver({
        taskId: review.id,
        report: {
          conclusion: "VERDICT: APPROVE",
          acceptance: [{ text: "the evidence matches", status: "met", note: "evidence[2]" }],
          evidence: [{ kind: "path", path: "src/thing.mjs" }],
          author: { kind: "agent", id: "jobs" },
        },
        actor: { kind: "agent", id: "jobs" },
      });
      // A *done* review still proves the round was reviewed — the negative must
      // see it, so the scope keeps review cards whatever their status.
      commands.moveStatus({ id: review.id, to: "done", actor: HUMAN });
      age(db, review.id, OLD);

      const result = commands.slaSnapshot({ now: NOW });

      const acceptanceRows = result.alerts.filter((alert) => alert.sla_row === "acceptance_card_creation");
      assert.deepEqual(
        acceptanceRows.map((alert) => alert.card_id),
        [unreviewed.identifier],
        "the done review closes its original's wait; the unreviewed delivery stays open",
      );
      assert.equal(acceptanceRows[0].evidence.open_predicate, "no_review_card");
      assert.equal(acceptanceRows[0].confidence, "high");
      assert.equal(result.board_truncated, false);
    });
  });

  it("sees a leader's done transition on a large board, so the clock is not falsely stalled", async () => {
    await board(({ db, commands }) => {
      seedNoise(db);

      const blocked = commands.createTask({
        projectId: "proj",
        title: "Waiting on the leader",
        status: "blocked",
        blockedReason: "clarify",
        actor: WORKER,
      });
      // The blocked card sorts *before* the noise, so the old capped read saw
      // the pending leader work; the accepted row sorts after it, so the same
      // read never saw the leader's newest act. That is the false stall.
      stamp(db, blocked.id, "2026-09-30T00:00:00.000Z");
      // A terminal row the per-card rows never read, but the leader clock does:
      // `done` is the leader's act, and it is 30 minutes old, inside the 60-min
      // stall bound.
      insertTask(db, {
        id: "accepted",
        identifier: "PROJ-0700",
        status: "done",
        sort_order: 500,
        created_at: OLD,
        status_changed_at: "2026-11-16T03:30:00.000Z",
      });

      const result = commands.slaSnapshot({ now: NOW });
      assert.equal(
        result.alerts.some((alert) => alert.sla_row === "leader_stalled"),
        false,
        JSON.stringify(result.alerts.map((alert) => alert.sla_row)),
      );
    });
  });
});

/**
 * The single-card read (`sla get <ref>`) is the loop's pre-emit re-check
 * (§9.6). It must decide the **same** negatives the board does: a one-card set
 * can never prove "no fix card" or "no review card", so the read scopes to the
 * rule set first and filters the alerts to the target afterwards (TP-0213).
 */
describe("commands/slaSnapshot — the single-card read decides the same negatives as the board", () => {
  /** The rows a card carries, in a comparable shape; the board-level row has no per-card answer. */
  const cardRows = (result, identifier) =>
    result.alerts
      .filter((alert) => alert.card_id === identifier && alert.sla_row !== "leader_stalled")
      .map((alert) => `${alert.sla_row}:${alert.severity}:${alert.action}`)
      .sort();

  it("closes defect_card_creation on `sla get` when a done fix card is on the board", async () => {
    await board(({ db, commands }) => {
      const create = (title) =>
        commands.createTask({
          projectId: "proj",
          title,
          status: "blocked",
          blockedReason: "clarify",
          actor: WORKER,
          allowDup: true,
        });
      const fixed = create("Defect with a fix");
      const open = create("Defect without a fix");
      // Old enough for a trail-derived row to be read on the **board** too
      // (`trailReadCandidates` skips a card inside its lead), so the two faces
      // are comparing the same rule, not a capped read.
      for (const task of [fixed, open]) stamp(db, task.id, OLD);
      for (const [id, task] of [["c-defect-1", fixed], ["c-defect-2", open]]) {
        insertComment(db, {
          id,
          task_id: task.id,
          kind: "defect",
          author_kind: "agent",
          author_id: "linus",
          created_at: OLD,
        });
      }
      insertTask(db, {
        id: "fix-card",
        identifier: "PROJ-0800",
        status: "done",
        labels: JSON.stringify(["category:bug"]),
        meta_json: JSON.stringify({ fixes: fixed.identifier }),
        created_at: OLD,
        status_changed_at: OLD,
      });

      const one = commands.slaSnapshot({ now: NOW, card: fixed.identifier });
      assert.deepEqual(
        one.alerts.filter((alert) => alert.sla_row === "defect_card_creation"),
        [],
        "the fix card closes the wait on `sla get` too",
      );
      assert.deepEqual(cardRows(one, fixed.identifier), cardRows(commands.slaSnapshot({ now: NOW }), fixed.identifier));

      // The target's own open row still comes through, at the board's verdict.
      const openOne = commands.slaSnapshot({ now: NOW, card: open.identifier });
      const defectRows = openOne.alerts.filter((alert) => alert.sla_row === "defect_card_creation");
      assert.deepEqual(defectRows.map((alert) => alert.card_id), [open.identifier]);
      assert.equal(defectRows[0].evidence.open_predicate, "no_fix_card");
      assert.equal(defectRows[0].confidence, "high");
      assert.deepEqual(cardRows(openOne, open.identifier), cardRows(commands.slaSnapshot({ now: NOW }), open.identifier));

      // The single-card surface stays scoped: only the target card's rows.
      const targets = new Set([fixed.identifier, open.identifier]);
      for (const alert of [...one.alerts, ...openOne.alerts]) {
        assert.ok(
          targets.has(alert.card_id),
          `${alert.card_id}/${alert.sla_row} is not the queried card`,
        );
      }
    });
  });

  it("closes acceptance_card_creation on `sla get` when this round has an open review card", async () => {
    await board(({ db, commands }) => {
      const delivered = (title) => {
        const task = commands.createTask({
          projectId: "proj",
          title,
          assignee: "linus",
          acceptanceMode: "auto",
          actor: HUMAN,
          allowDup: true,
        });
        commands.moveStatus({ id: task.id, to: "in_progress", actor: WORKER });
        commands.deliver({ taskId: task.id, report: DELIVERY, actor: WORKER });
        age(db, task.id, OLD);
        return task;
      };
      const reviewed = delivered("Reviewed delivery");
      const unreviewed = delivered("Unreviewed delivery");
      // An **open** review card of the same round: the negative predicate is
      // closed the moment it exists, which is exactly the window the loop's
      // pre-emit re-read has to see.
      commands.createTask({
        projectId: "proj",
        title: "Review of a delivery",
        assignee: "jobs",
        reviewOf: reviewed.identifier,
        reviewRound: commands.getTask({ id: reviewed.id }).deliveryRound,
        actor: HUMAN,
      });

      const one = commands.slaSnapshot({ now: NOW, card: reviewed.identifier });
      assert.deepEqual(
        one.alerts.filter((alert) => alert.sla_row === "acceptance_card_creation"),
        [],
        "the open review card closes the wait on `sla get` too",
      );
      assert.deepEqual(cardRows(one, reviewed.identifier), cardRows(commands.slaSnapshot({ now: NOW }), reviewed.identifier));

      const openOne = commands.slaSnapshot({ now: NOW, card: unreviewed.identifier });
      const acceptanceRows = openOne.alerts.filter((alert) => alert.sla_row === "acceptance_card_creation");
      assert.deepEqual(acceptanceRows.map((alert) => alert.card_id), [unreviewed.identifier]);
      assert.equal(acceptanceRows[0].evidence.open_predicate, "no_review_card");
      assert.equal(acceptanceRows[0].confidence, "high");
      assert.deepEqual(
        cardRows(openOne, unreviewed.identifier),
        cardRows(commands.slaSnapshot({ now: NOW }), unreviewed.identifier),
      );
    });
  });

  it("still answers a terminal card the scoped snapshot excludes, so `sla get` keeps its old surface", async () => {
    await board(({ db, commands }) => {
      // A canceled card older than the leader lookback, with no bug label and no
      // review marker: the board's scope drops it, so the single-card read must
      // union it back in. Before TP-0213 this was decided from the one-card set;
      // reading the board set must not silently turn `sla get <terminal>` into
      // "no rows".
      const card = commands.createTask({
        projectId: "proj",
        title: "Canceled defect",
        actor: WORKER,
        allowDup: true,
      });
      commands.moveStatus({ id: card.id, to: "canceled", actor: HUMAN });
      stamp(db, card.id, OLD);
      insertComment(db, {
        id: "c-canceled-defect",
        task_id: card.id,
        kind: "defect",
        author_kind: "agent",
        author_id: "linus",
        created_at: OLD,
      });

      const one = commands.slaSnapshot({ now: NOW, card: card.identifier });
      const rows = one.alerts.filter((alert) => alert.sla_row === "defect_card_creation");
      assert.deepEqual(
        rows.map((alert) => alert.card_id),
        [card.identifier],
        "the target is unioned into the read set when the scope excludes it",
      );
      assert.equal(rows[0].evidence.open_predicate, "no_fix_card");
    });
  });
});
