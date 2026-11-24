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
  planStalls,
  REVIEW_UNAPPLIED_MS,
  STALL_NO_PROGRESS_MS,
  stallOf,
} from "../../src/foundation/stall-watch.mjs";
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
    assert.match(record.next_action, /commit, stash or clean/i);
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
  it("returns the stored record, and null when the card carries none", () => {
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
      },
    );
    assert.equal(stallOf(task()), null, "no marker, null");
    assert.equal(stallOf(task({ meta: { stall: "" } })), null, "an empty marker is clear");
    assert.equal(stallOf(task({ meta: { stall: "{not json" } })), null, "a malformed marker is null");
    assert.equal(stallOf(task({ meta: { stall: JSON.stringify({ since: "x" }) } })), null, "no reason, null");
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
    const invoke = (args) => {
      calls.push(args);
      return { ok: true, data: {} };
    };
    return { invoke, calls };
  }

  it("writes the marker, the note, then the ledger", () => {
    const dir = tempDir();
    const { invoke, calls } = sentinel();
    const records = plan([task()]);
    const result = announceStalls({ invoke, stateDir: dir, records, tasks: [task()], now: NOW });
    assert.equal(result.commented, 1);
    const meta = calls.find((args) => args[1] === "meta");
    assert.ok(meta, "the wire marker is written");
    assert.match(meta[meta.indexOf("--meta") + 1], /^stall=/);
    assert.match(meta[meta.indexOf("--meta") + 1], /unknown_stall/);
    const comment = calls.find((args) => args[1] === "add");
    assert.equal(comment[comment.indexOf("--kind") + 1], "note");
    assert.match(comment[comment.indexOf("--body") + 1], /Stall \(unknown_stall\)/);
    assert.match(comment[comment.indexOf("--body") + 1], /Next:/);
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
