/**
 * The stall watchdog: one decision per non-terminal card, one card notice.
 *
 * The detector is pure (foundation); the writer is the loop's (orchestrator).
 * What only this file can assert is the pair: the reason taxonomy over a board
 * snapshot, and the "one note per (card, round, reason)" rule across ticks.
 *
 * Run with: node --test
 */

import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, it } from "node:test";

import {
  BLOCKED_STALL_REASONS,
  dependencyNextAction,
  planStalls,
  REVIEW_UNAPPLIED_MS,
  STALL_NO_PROGRESS_MS,
  STALL_REASONS,
  stallOf,
} from "../../src/foundation/stall-watch.mjs";
import { BLOCKED_REASONS } from "../../src/core/domain/enums.mjs";
import { announceStalls, readStallLedger } from "../../src/orchestrator/stall-notify.mjs";

const NOW = Date.parse("2026-11-24T12:00:00.000Z");
const ago = (ms) => new Date(NOW - ms).toISOString();

function task(overrides = {}) {
  return {
    identifier: "P-1",
    status: "in_progress",
    delivery_round: 1,
    live_session: false,
    status_changed_at: ago(120 * 60_000),
    updated_at: ago(120 * 60_000),
    heartbeat_at: null,
    claimed_at: null,
    blocked_at: null,
    blocked_reason: null,
    review_of: null,
    report_latest_id: null,
    meta: {},
    ...overrides,
  };
}

function plan(tasks, extra = {}) {
  return planStalls({ tasks, now: NOW, ...extra });
}

describe("planStalls — the reason taxonomy", () => {
  it("reports an active landing hold with its paths and the human's next action", () => {
    const [record] = plan([task({ status: "in_review" })], {
      landingHolds: [
        {
          identifier: "P-1",
          round: 1,
          kind: "dirty",
          code: "WORKSPACE_TARGET_BUSY",
          project_dir: "/p",
          dirty: [" M README.md"],
          first_at: ago(3 * 60 * 60_000),
          last_at: ago(60_000),
          count: 4,
        },
      ],
    });
    assert.equal(record.reason, "landing_hold");
    assert.deepEqual(record.paths, [" M README.md"]);
    assert.equal(record.since, ago(3 * 60 * 60_000));
    assert.equal(record.project_dir, "/p");
    assert.equal(record.hold_code, "WORKSPACE_TARGET_BUSY");
    assert.equal(record.count, 4);
    assert.equal(record.needs_human, true);
    assert.match(record.next_action, /commit, stash or clean/i);
  });

  it("distinguishes human-intervention stalls from self-healing merge conflicts", () => {
    const conflictHold = {
      identifier: "P-1",
      round: 1,
      kind: "conflict",
      code: "WORKSPACE_MERGE_CONFLICT",
      project_dir: "/repo/app",
      conflicts: ["src/index.mjs"],
      first_at: ago(10 * 60_000),
      last_at: ago(60_000),
      count: 1,
    };
    const original = task({ identifier: "P-1", status: "in_review" });
    const activeResolution = task({
      identifier: "P-9",
      status: "in_progress",
      live_session: true,
      meta: { landing_resolution_of: "P-1" },
    });
    const [autoResolving] = plan([original, activeResolution], { landingHolds: [conflictHold] });
    assert.equal(autoResolving.reason, "landing_hold");
    assert.equal(autoResolving.project_dir, "/repo/app");
    assert.equal(autoResolving.hold_code, "WORKSPACE_MERGE_CONFLICT");
    assert.equal(autoResolving.count, 1);
    assert.equal(autoResolving.needs_human, false, "active conflict resolution card marks the stall as system-handled");
    assert.deepEqual(autoResolving.paths, ["src/index.mjs"]);

    const doneResolution = task({
      identifier: "P-9",
      status: "done",
      meta: { landing_resolution_of: "P-1" },
    });
    const [withoutActiveResolution] = plan([original, doneResolution], { landingHolds: [conflictHold] });
    assert.equal(
      withoutActiveResolution.needs_human,
      true,
      "a conflict hold with no active resolution card needs human attention",
    );

    const [awaiting] = plan([task({ status: "awaiting" })]);
    assert.equal(awaiting.needs_human, true);
    const [decision] = plan([task({ status: "blocked", blocked_reason: "decision", blocked_at: ago(4 * 60 * 60_000) })]);
    assert.equal(decision.needs_human, true);
  });

  it("names a delivered-but-unapplied review past its own bound, and only then", () => {
    const review = (ageMs) =>
      task({
        identifier: "P-2",
        status: "in_review",
        review_of: "P-1",
        report_latest_id: 7,
        status_changed_at: ago(ageMs),
        updated_at: ago(ageMs),
      });
    assert.equal(plan([review(REVIEW_UNAPPLIED_MS + 60_000)])[0].reason, "review_unapplied");
    assert.deepEqual(plan([review(REVIEW_UNAPPLIED_MS - 60_000)]), [], "inside the bound, silence");
  });

  it("names an unanswered question and a blocked card in the human's words", () => {
    const [awaiting] = plan([task({ status: "awaiting" })]);
    assert.equal(awaiting.reason, "awaiting_question");
    assert.match(awaiting.next_action, /answer/i);
    const [blocked] = plan([task({ status: "blocked", blocked_reason: "external", blocked_at: ago(4 * 60 * 60_000) })]);
    assert.equal(blocked.reason, "blocked_external");
    assert.match(blocked.next_action, /blocker/i);
  });

  it("labels each blocked class by its own literal, not all as external", () => {
    const blocked = (reason) =>
      plan([task({ status: "blocked", blocked_reason: reason, blocked_at: ago(4 * 60 * 60_000) })])[0];
    assert.equal(blocked("clarify").reason, "blocked_clarify");
    assert.match(blocked("clarify").next_action, /answer the open question/i);
    assert.equal(blocked("dependency").reason, "blocked_dependency");
    assert.match(blocked("dependency").next_action, /dependency/i);
    assert.equal(blocked("resource").reason, "blocked_resource");
    assert.equal(blocked("decision").reason, "blocked_decision");
    assert.equal(blocked("defect").reason, "blocked_defect");
    assert.equal(blocked("out_of_bounds").reason, "blocked_out_of_bounds");
    assert.equal(blocked("external").reason, "blocked_external");
    assert.equal(blocked("").reason, "blocked_unknown", "an unstated class is not called external");
    assert.equal(blocked("something-new").reason, "blocked_unknown");
    assert.deepEqual(
      BLOCKED_STALL_REASONS,
      BLOCKED_REASONS.map((reason) => `blocked_${reason}`),
      "the reason vocabulary mirrors the board's blocked literals",
    );
  });

  it("does not call a legitimate wait a stall", () => {
    // A `human` delivery the board has cleared is the person's acceptance: the
    // console already lists it, and the card is finished, not stuck.
    assert.deepEqual(
      plan([
        task({
          status: "in_review",
          acceptance_mode: "human",
          acceptance_ready: true,
          acceptance: ["done"],
        }),
      ]),
      [],
    );
    // The same card with the board not ready is still judged: the loop has not
    // finished applying a review.
    assert.equal(
      plan([task({ status: "in_review", acceptance_mode: "human", acceptance_ready: false })])[0].reason,
      "unknown_stall",
    );
    // Work on the review card is work on its original.
    const original = task({ identifier: "P-1", status: "in_review" });
    const review = { identifier: "P-9", status: "in_progress", review_of: "P-1", live_session: true };
    assert.deepEqual(plan([original, review]), [], "a live review is the original's progress");
    const queued = { identifier: "P-9", status: "in_progress", review_of: "P-1", live_session: false };
    assert.deepEqual(
      plan([original, queued], { queueRows: [{ card: "P-9", status: "processing" }] }),
      [],
      "a processing review dispatch is progress too",
    );
    // A review card that is not live and not queued leaves the original stalled.
    const stalled = plan([original, { ...queued }]).find((record) => record.identifier === "P-1");
    assert.equal(stalled.reason, "unknown_stall");
  });

  it("never judges a container: its designed state is not a worker that stopped", () => {
    // An epic sits in `in_progress` from a child's auto-start, unclaimed and
    // unpulsed by design; a `todo` evolution waits for its trigger. Neither has
    // a worker clock, so the no-progress fallback must not fire.
    assert.deepEqual(
      plan([task({ identifier: "TP-1", kind: "epic", status: "in_progress" })]),
      [],
      "an in_progress epic past the bound is not a stall",
    );
    assert.deepEqual(
      plan([task({ identifier: "QT-1", kind: "evolution", status: "todo" })]),
      [],
      "a todo evolution past the bound is not a stall",
    );
    assert.equal(
      plan([task({ identifier: "P-2", kind: "task", status: "in_progress" })])[0].reason,
      "unknown_stall",
      "a unit card is still judged",
    );
  });

  it("advises by status instead of a generic restart", () => {
    assert.match(plan([task({ status: "todo" })])[0].next_action, /dispatch/i);
    assert.match(plan([task({ status: "in_progress" })])[0].next_action, /release it back to todo or restart/i);
    assert.match(plan([task({ status: "in_review" })])[0].next_action, /not been accepted/i);
  });

  it("classifies dependency-blocked todo cards as dependency_stall with actionable per-status advice (TP-0859)", () => {
    assert.ok(STALL_REASONS.includes("dependency_stall"));

    // 1. Canceled predecessor — permanent deadlock, needs human to remove edge or reopen
    const [canceledRecord] = plan([task({ identifier: "B-1", status: "todo" })], {
      blockersByRef: { "B-1": [{ ref: "A-1", status: "canceled" }] },
    });
    assert.equal(canceledRecord.reason, "dependency_stall");
    assert.equal(canceledRecord.needs_human, true);
    assert.match(canceledRecord.next_action, /A-1\s*\(canceled\)/);
    assert.match(canceledRecord.next_action, /remove the `blocks` edge or reopen/i);
    assert.doesNotMatch(canceledRecord.next_action, /check its assignee/i);
    assert.deepEqual(canceledRecord.blockers, [{ ref: "A-1", status: "canceled" }]);
    assert.deepEqual(canceledRecord.evidence.blockers, [{ ref: "A-1", status: "canceled" }]);

    // 2. todo / in_progress / in_review predecessor — wait for or drive that card
    for (const status of ["todo", "in_progress", "in_review"]) {
      const [rec] = plan([task({ identifier: "B-2", status: "todo" })], {
        blockersByRef: new Map([["B-2", [{ ref: "A-2", status }]]]),
      });
      assert.equal(rec.reason, "dependency_stall", `status=${status}`);
      assert.equal(rec.needs_human, false, `active blocker ${status} is a dependency wait`);
      assert.match(rec.next_action, new RegExp(`A-2\\s*\\(${status}\\)`));
      assert.match(rec.next_action, /wait for|drive/i);
      assert.doesNotMatch(rec.next_action, /check its assignee/i);
    }

    // 3. blocked predecessor — clear that card's block
    const [blockedRecord] = plan([task({ identifier: "B-3", status: "todo", blocked_by: [{ ref: "A-3", status: "blocked" }] })]);
    assert.equal(blockedRecord.reason, "dependency_stall");
    assert.equal(blockedRecord.needs_human, false);
    assert.match(blockedRecord.next_action, /A-3\s*\(blocked\)/);
    assert.match(blockedRecord.next_action, /clear that card's block/i);
    assert.doesNotMatch(blockedRecord.next_action, /check its assignee/i);

    // 4. Transitive chain through another todo card resolves to the canceled root
    const chain = plan(
      [
        task({ identifier: "QM-0971", status: "todo" }),
        task({ identifier: "QM-0972", status: "todo" }),
      ],
      {
        blockersByRef: {
          "QM-0971": [{ ref: "QM-0995", status: "canceled" }],
          "QM-0972": [{ ref: "QM-0971", status: "todo" }],
        },
      },
    );
    const leaf = chain.find((r) => r.identifier === "QM-0972");
    assert.equal(leaf.reason, "dependency_stall");
    assert.equal(leaf.needs_human, true);
    assert.match(leaf.next_action, /QM-0995\s*\(canceled\)/);
    assert.match(leaf.next_action, /remove the `blocks` edge or reopen/i);

    // 5. Done blocker is closed — falls back to unknown_stall
    const [doneBlocker] = plan([task({ identifier: "B-4", status: "todo" })], {
      blockersByRef: { "B-4": [{ ref: "A-4", status: "done" }] },
    });
    assert.equal(doneBlocker.reason, "unknown_stall");

    // 6. Exported dependencyNextAction formats mixed blockers cleanly
    const mixed = dependencyNextAction([
      { ref: "A-1", status: "canceled" },
      { ref: "A-2", status: "blocked" },
    ]);
    assert.match(mixed, /A-1\s*\(canceled\)/);
    assert.match(mixed, /A-2\s*\(blocked\)/);
    assert.match(mixed, /remove the `blocks` edge or reopen/i);
    assert.match(mixed, /clear that card's block/i);
  });

  it("falls back to unknown_stall for a non-terminal card with no progress and no live work", () => {
    const [record] = plan([task()]);
    assert.equal(record.reason, "unknown_stall");
    assert.match(record.next_action, /taskctl doctor/);
    assert.deepEqual(record.evidence, {
      status: "in_progress",
      age_ms: 120 * 60_000,
      live_session: false,
      queue: "none",
    });
  });

  it("does not call a long-running turn a stall", () => {
    assert.deepEqual(plan([task({ live_session: true })]), [], "a live session is progress");
    assert.deepEqual(
      plan([task()], { queueRows: [{ card: "P-1", status: "processing", claimedAt: ago(90 * 60_000) }] }),
      [],
      "a processing queue row is progress",
    );
    assert.deepEqual(
      plan([task()], { queueRows: [{ card: "P-1", status: "pending" }] }),
      [],
      "a pending handoff is progress",
    );
    assert.deepEqual(
      plan([task()], { queueRows: [{ card: "P-9", status: "processing" }] }),
      [{ ...plan([task()])[0] }],
      "another card's row is not this card's work",
    );
  });

  it("keeps quiet inside the bound, in backpack parking and on a terminal card", () => {
    assert.deepEqual(plan([task({ status_changed_at: ago(STALL_NO_PROGRESS_MS - 60_000) })]), []);
    assert.deepEqual(plan([task({ status: "backlog" })]), [], "backlog is a parking lane, not a stall");
    assert.deepEqual(plan([task({ status: "done" })]), []);
    assert.deepEqual(plan([task({ status: "canceled" })]), []);
  });

  it("takes the newest progress event, not only the status change", () => {
    assert.deepEqual(
      plan([task({ status_changed_at: ago(3 * 60 * 60_000), heartbeat_at: ago(5 * 60_000) })]),
      [],
      "a fresh heartbeat is progress",
    );
  });

  it("does not count the watchdog's own marker write as progress", () => {
    // `announceStalls` writes `meta.stall` through the ordinary task update,
    // which bumps `updated_at`. If the clock read that field the notice would
    // reset itself and clear on the next tick — a comment every other tick.
    const record = plan([
      task({ status_changed_at: ago(3 * 60 * 60_000), updated_at: ago(60_000) }),
    ]);
    assert.equal(record.length, 1, "a recent updated_at alone is not progress");
    assert.equal(record[0].reason, "unknown_stall");
  });

  it("clears the record when the card recovers", () => {
    assert.equal(plan([task()]).length, 1);
    assert.deepEqual(plan([task({ live_session: true })]), []);
    assert.deepEqual(plan([task({ status: "done" })]), []);
  });
});

describe("stallOf — the wire projection of meta.stall", () => {
  it("returns the stored record with structured landing context, and null when the card carries none", () => {
    assert.deepEqual(
      stallOf(
        task({
          meta: {
            stall: JSON.stringify({
              reason: "landing_hold",
              since: "2026-11-24T09:00:00.000Z",
              next_action: "clean it",
              paths: [" M a.txt"],
              project_dir: "/repo/app",
              hold_code: "WORKSPACE_TARGET_BUSY",
              count: 4,
              needs_human: true,
            }),
          },
        }),
      ),
      {
        reason: "landing_hold",
        since: "2026-11-24T09:00:00.000Z",
        next_action: "clean it",
        paths: [" M a.txt"],
        project_dir: "/repo/app",
        hold_code: "WORKSPACE_TARGET_BUSY",
        count: 4,
        needs_human: true,
      },
    );
    assert.deepEqual(
      stallOf(
        task({
          meta: {
            stall: JSON.stringify({
              reason: "landing_hold",
              since: "2026-11-24T09:00:00.000Z",
              next_action: "clean it",
              paths: [" M a.txt"],
            }),
          },
        }),
      ),
      {
        reason: "landing_hold",
        since: "2026-11-24T09:00:00.000Z",
        next_action: "clean it",
        paths: [" M a.txt"],
        project_dir: null,
        hold_code: null,
        count: null,
        needs_human: true,
      },
      "legacy markers without structured landing fields default cleanly",
    );
    assert.equal(
      stallOf(
        task({
          meta: {
            stall: JSON.stringify({
              reason: "landing_hold",
              hold_code: "WORKSPACE_MERGE_CONFLICT",
              count: 0,
            }),
          },
        }),
      ).needs_human,
      false,
      "merge conflict without explicit needs_human defaults to auto-resolving",
    );
    assert.equal(
      stallOf(
        task({
          meta: {
            stall: JSON.stringify({
              reason: "landing_hold",
              hold_code: "WORKSPACE_MERGE_CONFLICT",
              count: 0,
            }),
          },
        }),
      ).count,
      null,
      "non-positive count reads as null",
    );
    assert.equal(stallOf(task()), null, "no marker, null");
    assert.equal(stallOf(task({ meta: { stall: "" } })), null, "an empty marker is clear");
    assert.equal(stallOf(task({ meta: { stall: "{not json" } })), null, "a malformed marker is null");
    assert.equal(stallOf(task({ meta: { stall: JSON.stringify({ since: "x" }) } })), null, "no reason, null");
    assert.deepEqual(
      stallOf(
        task({
          meta: {
            stall: JSON.stringify({
              reason: "dependency_stall",
              since: "2026-11-24T09:00:00.000Z",
              next_action: "blocked by A-1 (canceled); remove the `blocks` edge or reopen the canceled blocker",
              blockers: [{ ref: "A-1", status: "canceled" }],
              needs_human: true,
            }),
          },
        }),
      ),
      {
        reason: "dependency_stall",
        since: "2026-11-24T09:00:00.000Z",
        next_action: "blocked by A-1 (canceled); remove the `blocks` edge or reopen the canceled blocker",
        paths: [],
        project_dir: null,
        hold_code: null,
        count: null,
        needs_human: true,
        blockers: [{ ref: "A-1", status: "canceled" }],
      },
    );
    assert.equal(
      stallOf(
        task({
          meta: {
            stall: JSON.stringify({ reason: "dependency_stall" }),
          },
        }),
      ).needs_human,
      false,
      "dependency_stall without explicit needs_human defaults to non-human wait",
    );
  });
});

describe("announceStalls — one note per (card, round, reason)", () => {
  const dirs = [];
  const tempDir = () => {
    const dir = mkdtempSync(join(tmpdir(), "tp-stall-notify-"));
    dirs.push(dir);
    return dir;
  };
  after(() => {
    for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
  });

  function sentinel() {
    const calls = [];
    const inputs = [];
    const invoke = (args, options = {}) => {
      calls.push(args);
      inputs.push(options.input ?? null);
      return { ok: true, data: {} };
    };
    return { invoke, calls, inputs };
  }

  it("writes the marker, the note, then the ledger", () => {
    const dir = tempDir();
    const { invoke, calls, inputs } = sentinel();    const records = plan([task()]);
    const result = announceStalls({ invoke, stateDir: dir, records, tasks: [task()], now: NOW });
    assert.equal(result.commented, 1);
    const meta = calls.find((args) => args[1] === "meta");
    assert.ok(meta, "the wire marker is written");
    assert.match(meta[meta.indexOf("--meta") + 1], /^stall=/);
    assert.match(meta[meta.indexOf("--meta") + 1], /unknown_stall/);
    const comment = calls.find((args) => args[1] === "add");
    assert.equal(comment[comment.indexOf("--kind") + 1], "note");
    assert.equal(comment[comment.indexOf("--file") + 1], "-", "the body rides stdin");
    const input = inputs[calls.indexOf(comment)];
    assert.match(input, /Stall \(unknown_stall\)/);
    assert.match(input, /Next:/);
    const ledger = readStallLedger(dir);
    assert.equal(ledger.value.cards["P-1"].reason, "unknown_stall");
  });

  it("stays silent on the second tick with the same record", () => {
    const dir = tempDir();
    const first = sentinel();
    announceStalls({ invoke: first.invoke, stateDir: dir, records: plan([task()]), tasks: [task()], now: NOW });
    const second = sentinel();
    const result = announceStalls({
      invoke: second.invoke,
      stateDir: dir,
      records: plan([task()]),
      tasks: [task()],
      now: NOW + 60_000,
    });
    assert.equal(result.commented, 0);
    assert.deepEqual(second.calls, [], "no second comment, no second meta write");
  });

  it("refreshes meta.stall when landing_hold count or needs_human changes without adding a duplicate comment", () => {
    const dir = tempDir();
    const hold = (count) => ({
      identifier: "P-1",
      round: 1,
      kind: "dirty",
      code: "WORKSPACE_TARGET_BUSY",
      project_dir: "/repo/app",
      dirty: [" M README.md"],
      first_at: ago(30 * 60_000),
      last_at: ago(60_000),
      count,
    });
    const first = sentinel();
    const r1 = announceStalls({
      invoke: first.invoke,
      stateDir: dir,
      records: plan([task({ status: "in_review" })], { landingHolds: [hold(3)] }),
      now: NOW,
    });
    assert.equal(r1.commented, 1);
    const meta1 = first.calls.find((args) => args[1] === "meta");
    const parsed1 = JSON.parse(meta1[meta1.indexOf("--meta") + 1].slice("stall=".length));
    assert.equal(parsed1.project_dir, "/repo/app");
    assert.equal(parsed1.hold_code, "WORKSPACE_TARGET_BUSY");
    assert.equal(parsed1.count, 3);
    assert.equal(parsed1.needs_human, true);

    const second = sentinel();
    const r2 = announceStalls({
      invoke: second.invoke,
      stateDir: dir,
      records: plan([task({ status: "in_review" })], { landingHolds: [hold(4)] }),
      now: NOW + 60_000,
    });
    assert.equal(r2.commented, 0, "no duplicate comment on retry count bump");
    assert.equal(second.calls.filter((args) => args[1] === "add").length, 0);
    const meta2 = second.calls.find((args) => args[1] === "meta");
    assert.ok(meta2, "meta.stall is refreshed with the updated retry count");
    const parsed2 = JSON.parse(meta2[meta2.indexOf("--meta") + 1].slice("stall=".length));
    assert.equal(parsed2.count, 4);
  });

  it("speaks again for a new round or a new reason", () => {
    const dir = tempDir();
    const first = sentinel();
    announceStalls({ invoke: first.invoke, stateDir: dir, records: plan([task()]), tasks: [task()], now: NOW });

    const round = sentinel();
    const nextRound = plan([task({ delivery_round: 2 })]);
    announceStalls({ invoke: round.invoke, stateDir: dir, records: nextRound, tasks: [task({ delivery_round: 2 })], now: NOW });
    assert.equal(round.calls.filter((args) => args[1] === "add").length, 1, "a new round is new evidence");

    const reason = sentinel();
    const other = plan([task({ status: "blocked", blocked_reason: "external", blocked_at: ago(4 * 60 * 60_000) })]);
    announceStalls({ invoke: reason.invoke, stateDir: dir, records: other, tasks: [task({ status: "blocked", blocked_reason: "external" })], now: NOW });
    assert.equal(reason.calls.filter((args) => args[1] === "add").length, 1, "a new reason is new evidence");
  });

  it("clears the marker when the card recovers, without a comment", () => {
    const dir = tempDir();
    const first = sentinel();
    announceStalls({ invoke: first.invoke, stateDir: dir, records: plan([task()]), tasks: [task()], now: NOW });

    const recovered = sentinel();
    const result = announceStalls({
      invoke: recovered.invoke,
      stateDir: dir,
      records: [],
      tasks: [task({ status: "done" })],
      now: NOW + 60_000,
    });
    assert.equal(result.cleared, 1);
    const meta = recovered.calls.find((args) => args[1] === "meta");
    assert.equal(meta[meta.indexOf("--meta") + 1], "stall=", "the marker is emptied, not left stale");
    assert.equal(recovered.calls.filter((args) => args[1] === "add").length, 0, "recovery is not a comment");
    assert.deepEqual(readStallLedger(dir).value.cards, {});
  });

  it("does not clear a marker on a truncated board read", () => {
    const dir = tempDir();
    const first = sentinel();
    announceStalls({ invoke: first.invoke, stateDir: dir, records: plan([task()]), now: NOW });
    assert.ok(readStallLedger(dir).value.cards["P-1"], "the notice is recorded");

    const partial = sentinel();
    const result = announceStalls({
      invoke: partial.invoke,
      stateDir: dir,
      records: [],
      complete: false,
      now: NOW + 60_000,
    });
    assert.equal(result.cleared, 0);
    assert.deepEqual(partial.calls, [], "no marker clear and no note on an incomplete read");
    assert.ok(readStallLedger(dir).value.cards["P-1"], "the entry survives the page");

    const complete = sentinel();
    const recovered = announceStalls({
      invoke: complete.invoke,
      stateDir: dir,
      records: [],
      complete: true,
      now: NOW + 120_000,
    });
    assert.equal(recovered.cleared, 1, "a complete read still clears the recovery");
    assert.deepEqual(readStallLedger(dir).value.cards, {});
  });

  it("retries the note, not the ledger, when a board write fails", () => {
    const dir = tempDir();
    const calls = [];
    const invoke = (args) => {
      calls.push(args);
      if (args[1] === "add") return { ok: false, error: "board down" };
      return { ok: true, data: {} };
    };
    const result = announceStalls({ invoke, stateDir: dir, records: plan([task()]), tasks: [task()], now: NOW });
    assert.equal(result.commented, 0);
    assert.deepEqual(readStallLedger(dir).value.cards, {}, "an unwritten note is retried next tick");
  });
});
