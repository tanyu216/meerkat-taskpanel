/**
 * The loop's durable card queue: handoffs coalesce per (card, role), work does not.
 *
 * Run with: node --test
 */

import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";

import {
  buildRetryCardRow,
  claimCards,
  completeCards,
  dispatchFenceOf,
  enqueueCard,
  enqueueRetryCard,
  pinCardSession,
  readCards,
  recoverDeadRows,
  recoverStaleCards,
  reownCards,
  requeueCards,
  planDeadRowRecovery,
  pruneCards,
  questionDispatches,
  rowDispatches,
  retireLegacyDispatched,
  resumeCards,
} from "../../src/orchestrator/queue.mjs";
import { RESUME_REJECTED } from "../../src/orchestrator/resume-lifecycle.mjs";
import { FAILURE_REASON } from "../../src/orchestrator/turn-errors.mjs";
import {
  readDeliveryRecords,
} from "../../src/orchestrator/deliveries.mjs";

function dirFor(t) {
  const dir = mkdtempSync(join(tmpdir(), "tp-queue-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

describe("card queue interprocess lock", () => {
  it("refuses a mutation while another live process holds the queue lock", (t) => {
    const dir = dirFor(t);
    const lockPath = join(dir, "cards.queue.json.lock");
    writeFileSync(
      lockPath,
      JSON.stringify({ version: 1, pid: process.pid, token: "other-process" }),
    );

    const enqueued = enqueueCard(dir, { card: "T-1", role: "worker" });
    assert.equal(enqueued.ok, false);
    assert.match(enqueued.error, /locked by another loop process/);

    const claimed = claimCards(dir, { claimedBy: "/work/app", limit: 1 });
    assert.equal(claimed.ok, false);
    assert.deepEqual(claimed.cards, []);

    // The refused caller wrote nothing: the queue is still the empty work list.
    assert.deepEqual(readCards(dir).value.cards, []);
  });

  it("takes the lock over once its holder is gone", (t) => {
    const dir = dirFor(t);
    const lockPath = join(dir, "cards.queue.json.lock");
    writeFileSync(lockPath, JSON.stringify({ version: 1, pid: 999_999, token: "dead" }));

    const enqueued = enqueueCard(dir, { card: "T-1", role: "worker" });
    assert.equal(enqueued.ok, true, "a dead holder is reclaimed, not waited out");
    assert.equal(readCards(dir).value.cards.length, 1);
  });
});

describe("card queue dispatch keys", () => {
  it("counts a route row by dispatch_key and a legacy row by question_id", (t) => {
    const dir = dirFor(t);
    enqueueCard(dir, {
      id: "route:T-1",
      queue_kind: "question",
      role: "question",
      card: "T-1",
      dispatch_key: "route:T-1",
    });
    enqueueCard(dir, {
      id: "question:T-2:q-1",
      queue_kind: "question",
      role: "question",
      card: "T-2",
      question_id: "q-1",
    });
    assert.equal(rowDispatches(dir, "route:T-1"), 1);
    assert.equal(rowDispatches(dir, "q-1"), 1, "a row written before dispatch_key still counts");
    assert.equal(rowDispatches(dir, "route:T-1"), questionDispatches(dir, "route:T-1"));

    requeueCards(dir, ["route:T-1"], { maxAttempts: 5 });
    requeueCards(dir, ["route:T-1"], { maxAttempts: 5 });
    assert.equal(rowDispatches(dir, "route:T-1"), 2, "each requeue is another turn");
  });
});

describe("card queue retention", () => {
  it("drops a terminal row past its retention and keeps live ones", (t) => {
    const dir = dirFor(t);
    const now = Date.parse("2026-01-02T00:00:00.000Z");
    enqueueCard(dir, { card: "T-1", role: "worker", enqueuedAt: "2026-01-01T00:00:00.000Z" });
    enqueueCard(dir, { card: "T-2", role: "worker", enqueuedAt: "2026-01-01T00:00:00.000Z" });
    enqueueCard(dir, { card: "T-3", role: "worker", enqueuedAt: "2026-01-01T00:00:00.000Z" });
    completeCards(dir, ["T-1-worker"], { now: "2026-01-01T00:30:00.000Z" });
    requeueCards(dir, ["T-2-worker"], { error: "boom" });
    const pruned = pruneCards(dir, { now, ttlMs: 60_000 });
    assert.equal(pruned.dropped, 1);
    const cards = readCards(dir).value.cards;
    assert.deepEqual(cards.map((card) => card.card).sort(), ["T-2", "T-3"]);
    assert.equal(cards.find((card) => card.card === "T-2").status, "pending", "a requeued card is not terminal");
  });

  it("keeps a just-completed row", (t) => {
    const dir = dirFor(t);
    enqueueCard(dir, { card: "T-1", enqueuedAt: "2026-01-01T00:00:00.000Z" });
    completeCards(dir, ["T-1-worker"], { now: "2026-01-01T23:59:00.000Z" });
    const pruned = pruneCards(dir, { now: Date.parse("2026-01-02T00:00:00.000Z"), ttlMs: 60_000 });
    assert.equal(pruned.dropped, 0);
    assert.equal(readCards(dir).value.cards.length, 1);
  });
});

describe("card queue", () => {
  const card = (ref, role = "worker") => ({
    card: ref,
    role,
    agent: "alice",
    project: "TaskPanel",
    target_dir: "/work/app",
    handoff: `handoff ${ref}`,
  });

  it("keeps distinct cards and dedupes the same (card, role)", (t) => {
    const dir = dirFor(t);
    assert.equal(enqueueCard(dir, card("T-1")).coalesced, false);
    assert.equal(enqueueCard(dir, card("T-2")).coalesced, false);
    assert.equal(enqueueCard(dir, card("T-1")).coalesced, true);
    assert.equal(enqueueCard(dir, card("T-1", "reviewer")).coalesced, false);
    assert.equal(readCards(dir).value.cards.length, 3);
  });

  it("normalises the rework-continuity flags, defaulting to a normal round", (t) => {
    const dir = dirFor(t);
    enqueueCard(dir, card("T-1"));
    enqueueCard(dir, { ...card("T-2"), rework: true, carry_from_round: 1, force_fresh: true });
    const [normal, rework] = readCards(dir).value.cards;
    assert.deepEqual(
      { rework: normal.rework, carry: normal.carry_from_round, fresh: normal.force_fresh },
      { rework: false, carry: null, fresh: false },
    );
    assert.deepEqual(
      { rework: rework.rework, carry: rework.carry_from_round, fresh: rework.force_fresh },
      { rework: true, carry: 1, fresh: true },
    );
  });

  it("merges a one-shot reset into an existing pending row", (t) => {
    const dir = dirFor(t);
    enqueueCard(dir, card("T-1"));
    const merged = enqueueCard(dir, { ...card("T-1"), rework: true, carry_from_round: 1, force_fresh: true });
    assert.equal(merged.coalesced, true);
    assert.equal(merged.merged, true);
    const [row, ...rest] = readCards(dir).value.cards;
    assert.equal(rest.length, 0, "one row per (card, role)");
    assert.equal(row.rework, true);
    assert.equal(row.carry_from_round, 1);
    assert.equal(row.force_fresh, true);
  });

  it("fills a missing decision packet on a same-round coalesce, never overwriting one", (t) => {
    const dir = dirFor(t);
    const packet = { version: 1, round: 1, max_rounds: 12 };
    const decision = (extra = {}) => ({
      ...card("E-1"),
      role: "replan",
      queue_kind: "question",
      question_id: "replan|E-1|r1",
      round: 1,
      ...extra,
    });

    // A row queued before the packet existed (a failed read, an older loop).
    enqueueCard(dir, decision());
    const filled = enqueueCard(dir, decision({ decision_packet: packet }));
    assert.equal(filled.coalesced, true);
    assert.equal(filled.merged, true, "the packet fills the existing row");
    assert.deepEqual(readCards(dir).value.cards[0].decision_packet, packet);

    // A row that already carries one keeps it: a coalesce never overwrites.
    const newer = { ...packet, max_rounds: 30 };
    enqueueCard(dir, decision({ decision_packet: newer }));
    assert.deepEqual(readCards(dir).value.cards[0].decision_packet, packet);
  });

  it("does not rewrite a processing row to add a packet", (t) => {
    const dir = dirFor(t);
    const decision = {
      ...card("E-1"),
      role: "replan",
      queue_kind: "question",
      question_id: "replan|E-1|r1",
      round: 1,
    };
    enqueueCard(dir, decision);
    claimCards(dir, { claimedBy: "/work/app", limit: 1 });
    const result = enqueueCard(dir, { ...decision, decision_packet: { round: 1 } });
    assert.equal(result.coalesced, true, "the in-flight turn already rendered its prompt");
    assert.equal(readCards(dir).value.cards[0].decision_packet, undefined);
  });

  it("leaves a processing row untouched and reports it superseded", (t) => {
    const dir = dirFor(t);
    enqueueCard(dir, card("T-1"));
    claimCards(dir, { claimedBy: "/work/app", limit: 1 });
    const result = enqueueCard(dir, { ...card("T-1"), force_fresh: true });
    assert.equal(result.superseded, true);
    assert.equal(result.merged, undefined);
    assert.equal(readCards(dir).value.cards[0].force_fresh, false, "the in-flight row is not rewritten");
  });

  it("records the event UUID and review fields, normalizing absent ones to null", (t) => {
    const dir = dirFor(t);
    enqueueCard(dir, { ...card("T-1"), task_id: "uuid-1", review_of: "T-0", review_round: 2 });
    enqueueCard(dir, card("T-2"));
    const [a, b] = readCards(dir).value.cards;
    assert.equal(a.task_id, "uuid-1");
    assert.equal(a.review_of, "T-0");
    assert.equal(a.review_round, 2);
    assert.equal(b.task_id, null);
    assert.equal(b.review_of, null);
    assert.equal(b.review_round, null);
  });

  it("records the selected role agent, normalizing absent to null", (t) => {
    const dir = dirFor(t);
    enqueueCard(dir, { ...card("T-1"), agent_role: "Jobs" });
    enqueueCard(dir, card("T-2"));
    const [a, b] = readCards(dir).value.cards;
    assert.equal(a.agent_role, "Jobs");
    assert.equal(b.agent_role, null);
  });

  it("claims a bounded batch and completes it", (t) => {
    const dir = dirFor(t);
    for (const ref of ["T-1", "T-2", "T-3"]) enqueueCard(dir, card(ref));
    const claimed = claimCards(dir, { claimedBy: "/work/app", limit: 2, now: "2026-01-01T00:00:00.000Z" });
    assert.equal(claimed.cards.length, 2);
    assert.ok(claimed.cards.every((entry) => entry.status === "processing"));
    assert.equal(claimCards(dir, { claimedBy: "/work/app", limit: 2 }).cards.length, 1);
    completeCards(dir, claimed.cards.map((entry) => entry.id));
    assert.equal(readCards(dir).value.cards.filter((entry) => entry.status === "done").length, 2);
  });

  it("claims only the listed ids", (t) => {
    const dir = dirFor(t);
    for (const ref of ["A-1", "B-1", "A-2"]) enqueueCard(dir, card(ref));
    const ids = readCards(dir)
      .value.cards.filter((entry) => String(entry.card).startsWith("A-"))
      .map((entry) => entry.id);
    const claimed = claimCards(dir, { claimedBy: "/work/app", ids, limit: 5 });
    assert.deepEqual(claimed.cards.map((entry) => entry.card).sort(), ["A-1", "A-2"]);
    const left = readCards(dir).value.cards.filter((entry) => entry.status === "pending").map((entry) => entry.card);
    assert.deepEqual(left, ["B-1"]);
  });

  it("filters by queue_kind, treating an absent one as handoff", (t) => {
    const dir = dirFor(t);
    enqueueCard(dir, card("T-1"));
    enqueueCard(dir, { ...card("Q-1"), queue_kind: "question", role: "question" });
    const questions = claimCards(dir, { claimedBy: "/work/app", queueKind: "question", limit: 5 });
    assert.deepEqual(questions.cards.map((entry) => entry.card), ["Q-1"]);
    const handoffs = claimCards(dir, { claimedBy: "/work/app", queueKind: "handoff", limit: 5 });
    assert.deepEqual(handoffs.cards.map((entry) => entry.card), ["T-1"]);
  });

  it("never copies the board card kind onto a queue row", (t) => {
    const dir = dirFor(t);
    enqueueCard(dir, { ...card("T-1"), kind: "task" });
    const [row] = readCards(dir).value.cards;
    assert.equal("kind" in row, false, "the board kind is not a queue field");
    assert.equal(row.queue_kind, "handoff");
  });

  it("keys a question row by the question, not by the card", (t) => {
    const dir = dirFor(t);
    const row = (questionId) => ({
      card: "T-1",
      queue_kind: "question",
      role: "question",
      question_id: questionId,
    });
    const fresh = { ok: true, coalesced: false, replaced: false, superseded: false, error: null };
    const coalesced = { ok: true, coalesced: true, replaced: false, superseded: false, error: null };
    assert.deepEqual(enqueueCard(dir, row("q-1")), fresh);
    assert.deepEqual(enqueueCard(dir, row("q-1")), coalesced);
    assert.deepEqual(enqueueCard(dir, row("q-2")), fresh);
    assert.equal(readCards(dir).value.cards.length, 2, "two questions on one card are two rows");

    assert.equal(questionDispatches(dir, "q-1"), 1);
    const [claimed] = claimCards(dir, { claimedBy: "/work/app", queueKind: "question", limit: 5 }).cards;
    completeCards(dir, [claimed.id]);
    assert.equal(questionDispatches(dir, "q-1"), 1, "a completed dispatch still counts against the bound");
  });

  it("counts a requeued question row by its attempts and records the retry time", (t) => {
    const dir = dirFor(t);
    enqueueCard(dir, {
      id: "question:T-1:q-1",
      card: "T-1",
      queue_kind: "question",
      role: "question",
      question_id: "q-1",
    });
    const claim = () =>
      claimCards(dir, { claimedBy: "/work/app", queueKind: "question", limit: 1 }).cards[0];
    requeueCards(dir, [claim().id], {
      maxAttempts: 2,
      error: "no release",
      retryAt: "2026-01-01T00:00:30.000Z",
    });
    const [pending] = readCards(dir).value.cards;
    assert.equal(pending.status, "pending");
    assert.equal(pending.attempts, 1);
    assert.equal(pending.retry_at, "2026-01-01T00:00:30.000Z");
    assert.equal(questionDispatches(dir, "q-1"), 1, "one turn used");

    requeueCards(dir, [claim().id], { maxAttempts: 2, error: "still no release" });
    const [failed] = readCards(dir).value.cards;
    assert.equal(failed.status, "failed");
    assert.equal(questionDispatches(dir, "q-1"), 2, "two turns used");
  });

  it("keeps a worker key and supersedes a pending row on a round change", (t) => {
    const dir = dirFor(t);
    enqueueCard(dir, { ...card("T-1"), round: 1, target_dir: "/w/a", worker_key: "worker:T-1:r1" });
    const [first] = readCards(dir).value.cards;
    assert.equal(first.worker_key, "worker:T-1:r1");
    assert.equal(first.round, 1);

    const again = enqueueCard(dir, {
      ...card("T-1"),
      round: 1,
      target_dir: "/w/a",
      worker_key: "worker:T-1:r1",
    });
    assert.equal(again.coalesced, true);

    const replaced = enqueueCard(dir, {
      ...card("T-1"),
      round: 2,
      target_dir: "/w/a-r2",
      worker_key: "worker:T-1:r2",
    });
    assert.equal(replaced.replaced, true);
    const rows = readCards(dir).value.cards;
    assert.equal(rows.length, 1, "one row per (card, role)");
    assert.equal(rows[0].round, 2);
    assert.equal(rows[0].worker_key, "worker:T-1:r2");
    assert.match(rows[0].lastError, /superseded by round 2/);
  });

  it("leaves a processing row alone when a new round arrives", (t) => {
    const dir = dirFor(t);
    enqueueCard(dir, { ...card("T-1"), round: 1, target_dir: "/w/a", worker_key: "worker:T-1:r1" });
    claimCards(dir, { claimedBy: "/w/a", limit: 1 });
    const result = enqueueCard(dir, {
      ...card("T-1"),
      round: 2,
      target_dir: "/w/a-r2",
      worker_key: "worker:T-1:r2",
    });
    assert.equal(result.superseded, true);
    const [row] = readCards(dir).value.cards;
    assert.equal(row.status, "processing");
    assert.equal(row.round, 1);
  });

  it("re-owns a processing row after a restart", (t) => {
    const dir = dirFor(t);
    enqueueCard(dir, card("T-1"));
    const [row] = claimCards(dir, { claimedBy: "/old", pid: 111, limit: 1 }).cards;
    const reowned = reownCards(dir, [row.id], { claimedBy: "/new", claimedByPid: 222 });
    assert.equal(reowned.ok, true);
    assert.equal(reowned.cards.length, 1);
    const [after] = readCards(dir).value.cards;
    assert.equal(after.claimedBy, "/new");
    assert.equal(after.claimedByPid, 222);
  });

  it("requeues below the attempt cap and fails at it", (t) => {
    const dir = dirFor(t);
    enqueueCard(dir, card("T-1"));
    const [first] = claimCards(dir, { claimedBy: "/work/app", limit: 1 }).cards;
    const one = requeueCards(dir, [first.id], { maxAttempts: 2 });
    assert.deepEqual({ requeued: one.requeued, failed: one.failed }, { requeued: 1, failed: 0 });
    const [second] = claimCards(dir, { claimedBy: "/work/app", limit: 1 }).cards;
    const two = requeueCards(dir, [second.id], { maxAttempts: 2 });
    assert.deepEqual({ requeued: two.requeued, failed: two.failed }, { requeued: 0, failed: 1 });
    assert.equal(one.attempts[first.id], 1, "the caller can read the attempt it just spent");
    assert.equal(two.attempts[second.id], 2);
    assert.deepEqual(two.failedIds, [second.id]);
    assert.equal(readCards(dir).value.cards[0].status, "failed");
  });

  // TP-0806 — re-enqueueing after a terminal row replaces the old terminal row
  // so `<card>-<role>` keeps a single row with monotonic `dispatch_gen`, while
  // legacy duplicate rows on disk still never resurrect or inflate history.
  it("replaces a terminal row on re-enqueue and keeps legacy terminal duplicates untouched", (t) => {
    const dir = dirFor(t);
    enqueueCard(dir, card("T-1"));
    const [first] = claimCards(dir, { claimedBy: "/work/app", limit: 1 }).cards;
    requeueCards(dir, [first.id], { maxAttempts: 1 });
    assert.equal(readCards(dir).value.cards[0].status, "failed");

    enqueueCard(dir, card("T-1"));
    const afterReenqueue = readCards(dir).value.cards;
    assert.equal(afterReenqueue.length, 1, "re-enqueue replaces the terminal row instead of duplicating");
    assert.equal(afterReenqueue[0].status, "pending");
    assert.equal(afterReenqueue[0].attempts, 0);
    assert.equal(afterReenqueue[0].dispatch_gen, 1, "monotonic dispatch_gen watermark survives replacement");

    // Legacy queue file already carrying a historical failed row + a live row with the same id:
    // requeueCards must move only the live row without inflating the failed history or flagging staleIds.
    const [second] = claimCards(dir, { claimedBy: "/work/app", limit: 1 }).cards;
    assert.equal(second.dispatch_gen, 2);
    const file = join(dir, "cards.queue.json");
    const legacy = JSON.parse(readFileSync(file, "utf8"));
    legacy.cards.unshift({
      ...first,
      status: "failed",
      attempts: 1,
      dispatchedAt: "2026-01-01T00:00:00.000Z",
    });
    writeFileSync(file, JSON.stringify(legacy), "utf8");

    const result = requeueCards(dir, [second.id], {
      maxAttempts: 3,
      expectedGeneration: second.dispatch_gen,
      expectedDispatchedAt: second.dispatchedAt,
    });
    assert.deepEqual(
      { requeued: result.requeued, failed: result.failed, staleIds: result.staleIds },
      { requeued: 1, failed: 0, staleIds: [] },
    );

    const rows = readCards(dir).value.cards;
    const terminal = rows.filter((entry) => entry.status === "failed");
    const live = rows.filter((entry) => entry.status === "pending");
    assert.equal(terminal.length, 1, "the failed history row stays failed");
    assert.equal(terminal[0].attempts, 1, "and is not counted again");
    assert.equal(live.length, 1);
    assert.equal(live[0].attempts, 1, "only the live row was requeued");
  });

  it("replaces a done row on re-enqueue and returns updatedIds without false staleIds on legacy duplicates", (t) => {
    const dir = dirFor(t);
    enqueueCard(dir, card("T-1"));
    const [first] = claimCards(dir, { claimedBy: "/work/app", limit: 1, now: "2026-01-01T00:00:00.000Z" }).cards;
    const done1 = completeCards(dir, [first.id], {
      now: "2026-01-01T00:01:00.000Z",
      expectedGeneration: first.dispatch_gen,
      expectedDispatchedAt: first.dispatchedAt,
    });
    assert.equal(done1.updated, 1);
    assert.deepEqual(done1.updatedIds, [first.id]);
    assert.deepEqual(done1.staleIds, []);

    enqueueCard(dir, card("T-1"));
    assert.equal(readCards(dir).value.cards.length, 1, "re-enqueueing after done keeps one row");
    const [second] = claimCards(dir, { claimedBy: "/work/app", limit: 1, now: "2026-01-02T00:00:00.000Z" }).cards;
    assert.equal(second.dispatch_gen, 2);

    // Seed a legacy historical done row with the same id to prove completeCards does not
    // touch the historical row or report a false-positive staleId when the live row completes.
    const file = join(dir, "cards.queue.json");
    const legacy = JSON.parse(readFileSync(file, "utf8"));
    legacy.cards.unshift({
      ...first,
      status: "done",
      completedAt: "2026-01-01T00:01:00.000Z",
    });
    writeFileSync(file, JSON.stringify(legacy), "utf8");

    const done2 = completeCards(dir, [second.id], {
      now: "2026-01-02T00:01:00.000Z",
      expectedGeneration: second.dispatch_gen,
      expectedDispatchedAt: second.dispatchedAt,
    });
    assert.equal(done2.ok, true);
    assert.equal(done2.updated, 1);
    assert.deepEqual(done2.updatedIds, [second.id]);
    assert.deepEqual(done2.staleIds, [], "historical duplicate must not pollute staleIds");

    const [oldRow, newRow] = readCards(dir).value.cards;
    assert.equal(oldRow.completedAt, "2026-01-01T00:01:00.000Z", "the first completion is untouched");
    assert.equal(newRow.completedAt, "2026-01-02T00:01:00.000Z");
  });

  it("recovers a processing card whose owner pid is gone", (t) => {
    const dir = dirFor(t);
    enqueueCard(dir, card("T-1"));
    claimCards(dir, { claimedBy: "/work/app", limit: 1 });
    const file = join(dir, "cards.queue.json");
    const value = JSON.parse(readFileSync(file, "utf8"));
    value.cards[0].claimedByPid = 999999;
    writeFileSync(file, JSON.stringify(value), "utf8");
    const recovered = recoverStaleCards(dir, { isAlive: () => false, maxAttempts: 3 });
    assert.deepEqual({ recovered: recovered.recovered, failed: recovered.failed }, { recovered: 1, failed: 0 });
    assert.equal(readCards(dir).value.cards[0].status, "pending");
  });

  // TP-0146 P0.3: a row whose stale-claim recovery spends its last attempt is
  // failed in the queue; the caller needs its identity to park the card too.
  it("returns the rows failed by stale-claim recovery", (t) => {
    const dir = dirFor(t);
    enqueueCard(dir, { card: "T-1", role: "worker" });
    const [claimed] = claimCards(dir, { claimedBy: "/work/app", pid: 999999, limit: 1 }).cards;
    const file = join(dir, "cards.queue.json");
    const value = JSON.parse(readFileSync(file, "utf8"));
    value.cards[0].attempts = 2;
    writeFileSync(file, JSON.stringify(value), "utf8");

    const recovered = recoverStaleCards(dir, { isAlive: () => false, maxAttempts: 3 });
    assert.equal(recovered.failed, 1);
    assert.deepEqual(recovered.failedRows, [{ id: claimed.id, card: "T-1" }]);
  });

  it("reports no failed rows when stale-claim recovery finds nothing", (t) => {
    const dir = dirFor(t);
    const recovered = recoverStaleCards(dir, { isAlive: () => false });
    assert.deepEqual(recovered.failedRows, []);
  });

  // TP-0031: a SIGKILLed pool leaves a processing row whose agent child still
  // runs. The ledger proves the subagent is working and the session record still
  // names its process; requeueing would put a second worker on the card. The
  // claim moves to the new pool instead — no queue field is added for it.
  it("repoints a row owned by a live ledger subagent and session pid", (t) => {
    const dir = dirFor(t);
    enqueueCard(dir, card("T-1"));
    claimCards(dir, { claimedBy: "/work/app", pid: 999999, limit: 1 });
    writeFileSync(
      join(dir, "sessions.state.json"),
      JSON.stringify({
        version: 3,
        projects: {
          "/work/app": { pid: process.pid, cwd: "/work/app", sessionId: "sid-live" },
        },
      }),
    );
    writeFileSync(
      join(dir, "subagents.state.json"),
      JSON.stringify({
        version: 1,
        subagents: [
          {
            sessionKey: "/work/app",
            card: "T-1",
            role: "worker",
            queueId: "T-1-worker",
            status: "running",
            startedAt: new Date().toISOString(),
          },
        ],
      }),
    );

    const result = recoverStaleCards(dir, {
      isAlive: (pid) => pid === process.pid,
      maxAttempts: 3,
      poolPid: 4242,
    });
    assert.equal(result.recovered, 0, "a live orphan keeps its claim");
    assert.equal(result.reowned, 1, "the claim is re-pointed at the new pool");
    const [row] = readCards(dir).value.cards;
    assert.equal(row.status, "processing");
    assert.equal(row.claimedByPid, 4242);
  });

  it("recovers the row once the session pid is gone, even if the ledger row is live", (t) => {
    const dir = dirFor(t);
    enqueueCard(dir, card("T-1"));
    claimCards(dir, { claimedBy: "/work/app", pid: 999999, limit: 1 });
    writeFileSync(
      join(dir, "sessions.state.json"),
      JSON.stringify({
        version: 3,
        projects: { "/work/app": { pid: 999998, cwd: "/work/app", sessionId: "sid-dead" } },
      }),
    );
    writeFileSync(
      join(dir, "subagents.state.json"),
      JSON.stringify({
        version: 1,
        subagents: [
          {
            sessionKey: "/work/app",
            card: "T-1",
            role: "worker",
            queueId: "T-1-worker",
            status: "running",
            startedAt: new Date().toISOString(),
          },
        ],
      }),
    );

    const result = recoverStaleCards(dir, {
      isAlive: (pid) => pid === process.pid,
      maxAttempts: 3,
      poolPid: 4242,
    });
    assert.deepEqual({ recovered: result.recovered, reowned: result.reowned }, { recovered: 1, reowned: 0 });
    assert.equal(readCards(dir).value.cards[0].status, "pending");
  });

  it("repoints to the current process by default", (t) => {
    const dir = dirFor(t);
    enqueueCard(dir, card("T-1"));
    claimCards(dir, { claimedBy: "/work/app", pid: 999999, limit: 1 });
    writeFileSync(
      join(dir, "sessions.state.json"),
      JSON.stringify({ version: 3, projects: { "/work/app": { pid: process.pid, cwd: "/work/app" } } }),
    );
    writeFileSync(
      join(dir, "subagents.state.json"),
      JSON.stringify({
        version: 1,
        subagents: [{ card: "T-1", role: "worker", status: "running" }],
      }),
    );
    recoverStaleCards(dir, { isAlive: (pid) => pid === process.pid });
    assert.equal(readCards(dir).value.cards[0].claimedByPid, process.pid);
  });

  it("retires a legacy dispatched row to done", (t) => {
    const dir = dirFor(t);
    enqueueCard(dir, card("T-1"));
    const file = join(dir, "cards.queue.json");
    const value = JSON.parse(readFileSync(file, "utf8"));
    value.cards[0].status = "dispatched";
    writeFileSync(file, JSON.stringify(value), "utf8");

    const retired = retireLegacyDispatched(dir);
    assert.equal(retired.retired, 1);
    const [row] = readCards(dir).value.cards;
    assert.equal(row.status, "done");
    assert.equal(row.lastError, "background dispatch retired");
    assert.ok(Number.isFinite(Date.parse(row.completedAt)), "a completed row carries its timestamp");

    const pruned = pruneCards(dir, { ttlMs: 0, now: Date.parse(row.completedAt) + 1 });
    assert.equal(pruned.dropped, 1, "the converted row is terminal and can be pruned");
  });

  it("leaves pending and processing rows alone when retiring", (t) => {
    const dir = dirFor(t);
    enqueueCard(dir, card("T-1"));
    enqueueCard(dir, card("T-2"));
    claimCards(dir, { claimedBy: "/work/app", limit: 1 });
    const retired = retireLegacyDispatched(dir);
    assert.equal(retired.retired, 0);
    const statuses = readCards(dir).value.cards.map((row) => row.status).sort();
    assert.deepEqual(statuses, ["pending", "processing"]);
  });
});

describe("card queue interrupted rows (TP-0125)", () => {
  function claimedRow(dir, ref = "T-1") {
    enqueueCard(dir, { card: ref, role: "worker", agent: "alice", target_dir: "/work/app" });
    const [row] = claimCards(dir, { claimedBy: "/work/app", pid: process.pid, limit: 1 }).cards;
    return row;
  }

  it("is terminal: no mutator resurrects it and no counter moves", (t) => {
    const dir = dirFor(t);
    const row = claimedRow(dir);
    const completed = completeCards(dir, [row.id], { status: "interrupted", error: "claim cycle exited" });
    assert.equal(completed.ok, true);
    let [live] = readCards(dir).value.cards;
    assert.equal(live.status, "interrupted");
    assert.equal(live.attempts, 0);
    assert.equal(live.recoveries, 0);

    // A later mutator sees a terminal row and leaves it alone — including the
    // requeue that would otherwise spend an attempt.
    requeueCards(dir, [row.id], { error: "late failure" });
    resumeCards(dir, [row.id], {});
    claimCards(dir, { claimedBy: "/work/other", limit: 1 });
    [live] = readCards(dir).value.cards;
    assert.equal(live.status, "interrupted");
    assert.equal(live.attempts, 0);
    assert.equal(live.recoveries, 0);
  });

  it("a new handoff for the same card replaces the interrupted row with a single fresh pending row", (t) => {
    const dir = dirFor(t);
    const row = claimedRow(dir);
    completeCards(dir, [row.id], { status: "interrupted" });
    enqueueCard(dir, { card: "T-1", role: "worker", agent: "alice", target_dir: "/work/app", round: 2 });
    const rows = readCards(dir).value.cards;
    assert.equal(rows.length, 1, "the interrupted row is replaced so <card>-<role> stays unique");
    assert.equal(rows[0].status, "pending");
    assert.equal(rows[0].round, 2);
    assert.equal(rows[0].dispatch_gen, 1, "generation watermark is preserved across replacement");
  });

  it("preserves questionDispatches count when a terminal question row is replaced by re-enqueue", (t) => {
    const dir = dirFor(t);
    const qRow = {
      id: "question:T-1:q-9",
      card: "T-1",
      queue_kind: "question",
      role: "question",
      question_id: "q-9",
      dispatch_key: "q-9",
    };
    enqueueCard(dir, qRow);
    const [first] = claimCards(dir, { claimedBy: "/work/app", queueKind: "question", limit: 1 }).cards;
    completeCards(dir, [first.id]);
    assert.equal(questionDispatches(dir, "q-9"), 1);

    enqueueCard(dir, qRow);
    const rows = readCards(dir).value.cards;
    assert.equal(rows.length, 1, "completed question row is replaced in place");
    assert.equal(rows[0].status, "pending");
    assert.equal(questionDispatches(dir, "q-9"), 2, "prior completed dispatch still counts against the bound");
  });

  it("is dropped by the ordinary retention prune", (t) => {
    const dir = dirFor(t);
    enqueueCard(dir, { card: "T-1", role: "worker", enqueuedAt: "2026-01-01T00:00:00.000Z" });
    completeCards(dir, ["T-1-worker"], { status: "interrupted", now: "2026-01-01T00:30:00.000Z" });
    const pruned = pruneCards(dir, { now: Date.parse("2026-01-02T00:00:00.000Z"), ttlMs: 60_000 });
    assert.equal(pruned.dropped, 1);
  });
});

describe("dead-row recovery — the process is gone, the row is work again", () => {
  const POOL_PID = 4242;
  const NOW = "2026-01-01T00:00:00.000Z";

  /** A `processing` worker row with every field the decision reads. */
  function processingRow(overrides = {}) {
    return {
      id: "T-1-worker",
      card: "T-1",
      role: "worker",
      queue_kind: "handoff",
      worker_key: "worker:T-1:r1",
      status: "processing",
      claimedBy: "/work/app",
      claimedByPid: POOL_PID,
      target_dir: "/work/app",
      attempts: 0,
      recoveries: 0,
      ...overrides,
    };
  }

  function decide(row, extra = {}) {
    return planDeadRowRecovery({
      row,
      isAlive: () => false,
      poolPid: POOL_PID,
      ...extra,
    });
  }

  describe("planDeadRowRecovery — one pure decision per state", () => {
    it("skips a row that is not processing", () => {
      assert.equal(decide(processingRow({ status: "pending" })).action, "skip");
      assert.equal(decide(processingRow({ status: "done" })).action, "skip");
    });

    it("skips a question row — the director lane owns its own clock", () => {
      const decision = decide(processingRow({ queue_kind: "question", worker_key: null }));
      assert.equal(decision.action, "skip");
      assert.match(decision.reason, /question/);
    });

    it("skips a row claimed by another live pool", () => {
      const decision = decide(processingRow({ claimedByPid: 777 }), { isAlive: (pid) => pid === 777 });
      assert.equal(decision.action, "skip");
      assert.match(decision.reason, /another live pool/);
    });

    it("does not skip a row whose other claimant is dead", () => {
      const decision = decide(processingRow({ claimedByPid: 777 }), { isAlive: () => false });
      assert.equal(decision.action, "requeue");
    });

    it("skips a blocked session record", () => {
      const decision = decide(processingRow(), { workerRecord: { blocked: true, pid: 123 } });
      assert.equal(decision.action, "skip");
      assert.match(decision.reason, /blocked/);
    });

    it("re-owns a row whose recorded worker process is alive", () => {
      const decision = decide(processingRow(), {
        workerRecord: { pid: 123 },
        isAlive: (pid) => pid === 123,
      });
      assert.equal(decision.action, "reown");
      assert.match(decision.reason, /alive/);
    });

    it("resumes a row whose recorded worker process is gone", () => {
      const decision = decide(processingRow(), { workerRecord: { pid: 123 } });
      assert.equal(decision.action, "resume");
    });

    it("requeues a row with no record and no live owner", () => {
      const decision = decide(processingRow({ worker_key: null }));
      assert.equal(decision.action, "requeue");
      assert.match(decision.reason, /no session record/);
    });

    it("parks when the recovery counter would reach its cap", () => {
      const decision = decide(processingRow({ recoveries: 2 }), { workerRecord: { pid: 123 } });
      assert.equal(decision.action, "park");
      assert.equal(decision.parkedBy, "recoveries");
      assert.equal(decision.code, "WORKER_SESSION_UNRESTORABLE");
    });

    it("parks a reviewer with its own code", () => {
      const decision = decide(processingRow({ role: "reviewer", recoveries: 2 }), {
        workerRecord: { pid: 123 },
      });
      assert.equal(decision.code, "REVIEW_SESSION_UNRESTORABLE");
    });

    it("parks when the attempt counter would reach its cap", () => {
      const decision = decide(processingRow({ worker_key: null, attempts: 2 }));
      assert.equal(decision.action, "park");
      assert.equal(decision.parkedBy, "attempts");
      assert.equal(decision.code, "STALE_CLAIM_EXHAUSTED");
    });

    it("re-owns a no-record row a live owner and ledger prove is working", () => {
      const decision = decide(processingRow({ worker_key: null }), {
        liveOwner: true,
        ledgerOwns: true,
      });
      assert.equal(decision.action, "reown");
    });

    it("skips a live owner the ledger does not back", () => {
      const decision = decide(processingRow({ worker_key: null }), { liveOwner: true });
      assert.equal(decision.action, "skip");
      assert.match(decision.reason, /live owner/);
    });

    it("re-owns a no-record row the ledger alone says is live", () => {
      const decision = decide(processingRow({ worker_key: null }), { ledgerOwns: true });
      assert.equal(decision.action, "reown");
    });
  });

  describe("recoverDeadRows — one queue read, one record read, the existing mutators", () => {
    function executorFixture(t) {
      const dir = dirFor(t);
      return { dir };
    }

    /** Put a claimed row and its session state on disk. */
    function claimRow(dir, extra = {}) {
      enqueueCard(dir, {
        card: "T-1",
        role: extra.role ?? "worker",
        agent: "alice",
        target_dir: "/work/app",
        worker_key: extra.worker_key ?? "worker:T-1:r1",
      });
      const [row] = claimCards(dir, { claimedBy: "/work/app", pid: POOL_PID, limit: 1 }).cards;
      return row;
    }

    function writeSessions(dir, projects) {
      writeFileSync(
        join(dir, "sessions.state.json"),
        JSON.stringify({ version: 3, projects }),
      );
    }

    function rowOf(dir) {
      return readCards(dir).value.cards[0];
    }

    it("requeues a row with no record when its owner is gone", (t) => {
      const { dir } = executorFixture(t);
      claimRow(dir);
      const result = recoverDeadRows(dir, { isAlive: () => false, poolPid: POOL_PID, now: NOW });

      assert.equal(result.ok, true);
      assert.equal(result.requeued, 1);
      assert.equal(result.reowned, 0);
      assert.equal(result.resumed, 0);
      assert.equal(result.parked, 0);
      assert.equal(rowOf(dir).status, "pending");
      assert.equal(rowOf(dir).attempts, 1, "a requeue is a delivery attempt");
      assert.equal(rowOf(dir).recoveries, 0);
    });

    it("resumes a row whose recorded worker is dead", (t) => {
      const { dir } = executorFixture(t);
      const row = claimRow(dir);
      writeSessions(dir, { [row.worker_key]: { pid: 999_998, status: "running" } });
      const result = recoverDeadRows(dir, { isAlive: () => false, poolPid: POOL_PID, now: NOW });

      assert.equal(result.resumed, 1);
      assert.equal(result.requeued, 0);
      assert.equal(rowOf(dir).status, "pending");
      assert.equal(rowOf(dir).recoveries, 1, "a crash is not a delivery attempt");
      assert.equal(rowOf(dir).attempts, 0);
    });

    it("re-owns a row whose recorded worker is alive, and leaves it processing", (t) => {
      const { dir } = executorFixture(t);
      const row = claimRow(dir);
      writeSessions(dir, { [row.worker_key]: { pid: 123 } });
      const result = recoverDeadRows(dir, {
        isAlive: (pid) => pid === 123,
        poolPid: POOL_PID,
        now: NOW,
      });

      assert.equal(result.reowned, 1);
      assert.equal(rowOf(dir).status, "processing");
      assert.equal(rowOf(dir).claimedByPid, POOL_PID);
      assert.equal(rowOf(dir).recoveries, 0);
      assert.equal(rowOf(dir).attempts, 0);
    });

    it("leaves a row claimed by another live pool alone", (t) => {
      const { dir } = executorFixture(t);
      claimRow(dir);
      const file = join(dir, "cards.queue.json");
      const value = JSON.parse(readFileSync(file, "utf8"));
      value.cards[0].claimedByPid = 777;
      writeFileSync(file, JSON.stringify(value), "utf8");
      writeSessions(dir, {});

      const result = recoverDeadRows(dir, {
        isAlive: (pid) => pid === 777,
        poolPid: POOL_PID,
        now: NOW,
      });
      assert.equal(result.requeued, 0, "not ours to recover");
      assert.equal(result.scanned, 1);
      assert.equal(rowOf(dir).status, "processing");
    });

    it("skips a blocked record", (t) => {
      const { dir } = executorFixture(t);
      const row = claimRow(dir);
      writeSessions(dir, { [row.worker_key]: { pid: 123, blocked: true } });
      const result = recoverDeadRows(dir, { isAlive: () => false, poolPid: POOL_PID, now: NOW });
      assert.equal(result.requeued, 0);
      assert.equal(result.resumed, 0);
      assert.equal(rowOf(dir).status, "processing");
    });

    it("skips question rows", (t) => {
      const { dir } = executorFixture(t);
      enqueueCard(dir, { id: "question:T-2:q-1", queue_kind: "question", role: "question", card: "T-2" });
      const [row] = claimCards(dir, { claimedBy: "/work/app", pid: 777, limit: 1 }).cards;
      assert.equal(row.status, "processing");
      const result = recoverDeadRows(dir, { isAlive: () => false, poolPid: POOL_PID, now: NOW });
      assert.equal(result.scanned, 0);
      assert.equal(rowOf(dir).status, "processing");
    });

    it("honors the in-flight row and busy-key skips", (t) => {
      const { dir } = executorFixture(t);
      const row = claimRow(dir);
      writeSessions(dir, {});
      const result = recoverDeadRows(dir, {
        isAlive: () => false,
        poolPid: POOL_PID,
        now: NOW,
        skipIds: [row.id],
        skipKeys: [row.worker_key],
      });
      assert.equal(result.requeued, 0);
      assert.equal(rowOf(dir).status, "processing");
    });

    it("parks a row whose crash recoveries are exhausted", (t) => {
      const { dir } = executorFixture(t);
      const row = claimRow(dir);
      writeSessions(dir, { [row.worker_key]: { pid: 999_998 } });
      const file = join(dir, "cards.queue.json");
      const value = JSON.parse(readFileSync(file, "utf8"));
      value.cards[0].recoveries = 2;
      writeFileSync(file, JSON.stringify(value), "utf8");

      const result = recoverDeadRows(dir, { isAlive: () => false, poolPid: POOL_PID, now: NOW });
      assert.equal(result.parked, 1);
      assert.equal(result.resumed, 0);
      assert.deepEqual(result.failed, [
        { id: row.id, card: "T-1", code: "WORKER_SESSION_UNRESTORABLE", reason: "worker session recovery exhausted" },
      ]);
      assert.equal(rowOf(dir).status, "failed");
    });

    it("parks a row whose delivery attempts are exhausted", (t) => {
      const { dir } = executorFixture(t);
      const row = claimRow(dir);
      writeSessions(dir, {});
      const file = join(dir, "cards.queue.json");
      const value = JSON.parse(readFileSync(file, "utf8"));
      value.cards[0].attempts = 2;
      writeFileSync(file, JSON.stringify(value), "utf8");

      const result = recoverDeadRows(dir, { isAlive: () => false, poolPid: POOL_PID, now: NOW });
      assert.equal(result.parked, 1);
      assert.equal(result.requeued, 0);
      assert.deepEqual(result.failed, [
        { id: row.id, card: "T-1", code: "STALE_CLAIM_EXHAUSTED", reason: "stale claim recovery exhausted" },
      ]);
      assert.equal(rowOf(dir).status, "failed");
    });

    it("re-owns a no-record row a live owner and ledger prove is working", (t) => {
      const { dir } = executorFixture(t);
      claimRow(dir, { worker_key: null });
      writeSessions(dir, { "/work/app": { pid: 123, cwd: "/work/app" } });
      writeFileSync(
        join(dir, "subagents.state.json"),
        JSON.stringify({
          version: 1,
          subagents: [{ queueId: "T-1-worker", card: "T-1", role: "worker", status: "running" }],
        }),
      );
      const result = recoverDeadRows(dir, {
        isAlive: (pid) => pid === 123,
        poolPid: POOL_PID,
        now: NOW,
      });
      assert.equal(result.reowned, 1);
      assert.equal(result.requeued, 0);
      assert.equal(rowOf(dir).status, "processing");
    });

    it("is a no-op on the second call", (t) => {
      const { dir } = executorFixture(t);
      claimRow(dir);
      const first = recoverDeadRows(dir, { isAlive: () => false, poolPid: POOL_PID, now: NOW });
      const second = recoverDeadRows(dir, { isAlive: () => false, poolPid: POOL_PID, now: NOW });
      assert.equal(first.requeued, 1);
      assert.equal(second.requeued, 0);
      assert.equal(second.reowned, 0);
      assert.equal(rowOf(dir).attempts, 1, "the second scan never spends another attempt");
    });

    it("reports an unreadable queue without throwing", (t) => {
      const { dir } = executorFixture(t);
      writeFileSync(join(dir, "cards.queue.json"), "{not json");
      const result = recoverDeadRows(dir, { isAlive: () => false, poolPid: POOL_PID, now: NOW });
      assert.equal(result.ok, false);
      assert.match(result.error, /cards\.queue\.json/);
    });
  });
});

describe("card queue — the row records why a turn failed (BM-03)", () => {
  const card = (ref, role = "worker") => ({
    card: ref,
    role,
    agent: "alice",
    project: "TaskPanel",
    target_dir: "/work/app",
    handoff: `handoff ${ref}`,
  });

  it("defaults failure_reason to null on a fresh row", (t) => {
    const dir = dirFor(t);
    enqueueCard(dir, card("T-1"));
    const [row] = readCards(dir).value.cards;
    assert.equal(row.failure_reason, null);
  });

  it("requeueCards records the reason of the failure it requeues", (t) => {
    const dir = dirFor(t);
    enqueueCard(dir, card("T-1"));
    const claimed = claimCards(dir, { claimedBy: "pool", limit: 1 });
    const result = requeueCards(dir, claimed.cards.map((entry) => entry.id), {
      error: "turn timed out after 1800000ms",
      failureReason: "turn_timeout",
    });
    assert.equal(result.requeued, 1);
    const [row] = readCards(dir).value.cards;
    assert.equal(row.failure_reason, "turn_timeout");
  });

  it("completeCards records the reason of the failure it closes", (t) => {
    const dir = dirFor(t);
    enqueueCard(dir, card("T-1"));
    const claimed = claimCards(dir, { claimedBy: "pool", limit: 1 });
    completeCards(dir, claimed.cards.map((entry) => entry.id), {
      status: "failed",
      error: "error_max_turns",
      failureReason: "agent_turn_error",
    });
    const [row] = readCards(dir).value.cards;
    assert.equal(row.status, "failed");
    assert.equal(row.failure_reason, "agent_turn_error");
  });

  it("resumeCards records the crash reason the clean exit left behind", (t) => {
    const dir = dirFor(t);
    enqueueCard(dir, card("T-1"));
    const claimed = claimCards(dir, { claimedBy: "pool", limit: 1 });
    const result = resumeCards(dir, claimed.cards.map((entry) => entry.id), {
      error: "claude exited (code=0, signal=null)",
      failureReason: "clean_exit",
    });
    assert.equal(result.resumed, 1);
    const [row] = readCards(dir).value.cards;
    assert.equal(row.failure_reason, "clean_exit");
  });

  it("a mutator write without a reason overwrites a stale one, like lastError", (t) => {
    const dir = dirFor(t);
    enqueueCard(dir, card("T-1"));
    const claimed = claimCards(dir, { claimedBy: "pool", limit: 1 });
    requeueCards(dir, claimed.cards.map((entry) => entry.id), {
      error: "turn timed out after 1800000ms",
      failureReason: "turn_timeout",
    });
    const second = claimCards(dir, { claimedBy: "pool", limit: 1 });
    requeueCards(dir, second.cards.map((entry) => entry.id), { error: "stale claim recovered" });
    const [row] = readCards(dir).value.cards;
    assert.equal(row.failure_reason, null, "latest write wins, same as lastError");
  });
});

describe("pending delivery records — the walk writes the witness first", () => {
  it("writes the record before a completed walk", (t) => {
    const dir = dirFor(t);
    enqueueCard(dir, { card: "T-1", role: "worker" });
    const walked = completeCards(dir, ["T-1-worker"], {
      delivery: { outcome: "completed", report: "did the work", sessionKey: "worker:T-1:r1" },
    });
    assert.equal(walked.ok, true, walked.error);
    assert.equal(rowStatus(dir, "T-1-worker"), "done");
    const index = readDeliveryRecords(dir);
    assert.equal(index.records.length, 1);
    const entry = index.records[0];
    assert.equal(entry.id, "T-1-worker");
    assert.equal(entry.card, "T-1");
    assert.equal(entry.outcome, "completed");
    assert.equal(entry.report, "did the work");
    assert.equal(entry.sessionKey, "worker:T-1:r1");
  });

  it("writes the record with the hold witness before a failed-at-cap walk", (t) => {
    const dir = dirFor(t);
    enqueueCard(dir, { card: "T-1", role: "worker" });
    bumpAttempts(dir, "T-1-worker", 2);
    const requeued = requeueCards(dir, ["T-1-worker"], {
      error: "spawn failed",
      delivery: {
        outcome: "failed",
        report: "spawn failed",
        hold: { code: "HANDOFF_FAILED", blockedReason: "resource" },
      },
    });
    assert.equal(requeued.failed, 1, requeued.error);
    assert.equal(rowStatus(dir, "T-1-worker"), "failed");
    const [entry] = readDeliveryRecords(dir).records;
    assert.equal(entry.outcome, "failed");
    assert.deepEqual(entry.hold, { code: "HANDOFF_FAILED", blockedReason: "resource" });
    assert.equal(entry.attempts, 3, "the record carries the count the hold body quotes");
    assert.equal(entry.error, "spawn failed");
  });

  it("writes no record for a requeue below the attempt cap", (t) => {
    const dir = dirFor(t);
    enqueueCard(dir, { card: "T-1", role: "worker" });
    const requeued = requeueCards(dir, ["T-1-worker"], {
      error: "spawn failed",
      delivery: { outcome: "failed", hold: { code: "HANDOFF_FAILED", blockedReason: "resource" } },
    });
    assert.equal(requeued.requeued, 1);
    assert.equal(rowStatus(dir, "T-1-worker"), "pending");
    assert.deepEqual(readDeliveryRecords(dir).records, []);
  });

  it("writes no record for a row that is already terminal", (t) => {
    const dir = dirFor(t);
    enqueueCard(dir, { card: "T-1", role: "worker" });
    completeCards(dir, ["T-1-worker"], { delivery: { outcome: "completed" } });
    const second = completeCards(dir, ["T-1-worker"], { delivery: { outcome: "completed" } });
    assert.equal(second.ok, true);
    assert.equal(readDeliveryRecords(dir).records.length, 1, "the first record still stands");
  });

  it("skips the walk when the record cannot be written — no walk without a witness", (t) => {
    const dir = dirFor(t);
    enqueueCard(dir, { card: "T-1", role: "worker" });
    // A regular file where the records directory belongs: every write fails.
    writeFileSync(join(dir, "deliveries"), "not a directory");
    const walked = completeCards(dir, ["T-1-worker"], { delivery: { outcome: "completed" } });
    assert.equal(walked.ok, false);
    assert.match(walked.error, /deliveries/);
    assert.equal(rowStatus(dir, "T-1-worker"), "pending", "the row never walked");
  });

  it("spends no attempt when the record cannot be written", (t) => {
    const dir = dirFor(t);
    enqueueCard(dir, { card: "T-1", role: "worker" });
    claimCards(dir, { claimedBy: "/work/app", pid: 4242, limit: 1 });
    bumpAttempts(dir, "T-1-worker", 2);
    writeFileSync(join(dir, "deliveries"), "not a directory");
    const requeued = requeueCards(dir, ["T-1-worker"], {
      error: "spawn failed",
      delivery: { outcome: "failed", hold: { code: "HANDOFF_FAILED", blockedReason: "resource" } },
    });
    assert.equal(requeued.ok, false);
    const row = readCards(dir).value.cards.find((entry) => entry.id === "T-1-worker");
    assert.equal(row.status, "processing", "the row stays live");
    assert.equal(row.attempts, 2, "the skipped attempt is not spent on disk either");
  });

  it("writes nothing for a caller that passes no delivery", (t) => {
    const dir = dirFor(t);
    enqueueCard(dir, { card: "T-1", role: "worker" });
    completeCards(dir, ["T-1-worker"]);
    assert.deepEqual(readDeliveryRecords(dir).records, []);
    assert.equal(rowStatus(dir, "T-1-worker"), "done");
  });

  function rowStatus(dir, id) {
    return readCards(dir).value.cards.find((entry) => entry.id === id)?.status ?? null;
  }

  function bumpAttempts(dir, id, attempts) {
    const read = readCards(dir);
    const row = read.value.cards.find((entry) => entry.id === id);
    row.attempts = attempts;
    writeFileSync(
      join(dir, "cards.queue.json"),
      `${JSON.stringify(read.value, null, 2)}\n`,
      "utf8",
    );
  }
});

describe("BM-09 queue session pin (fill-empty-slot) and toxicity-based retry inheritance", () => {
  it("pins into an empty slot only and refuses to overwrite an existing session_id", (t) => {
    const dir = dirFor(t);
    enqueueCard(dir, { card: "T-1", role: "worker" });
    const [claimed] = claimCards(dir, { claimedBy: "pool", limit: 1 }).cards;

    const first = pinCardSession(dir, claimed.id, "sid-first", {
      expectedGeneration: claimed.dispatch_gen,
    });
    assert.equal(first.ok, true);
    assert.equal(first.pinned, true);
    assert.equal(first.alreadyPinned, false);
    assert.equal(first.row.session_id, "sid-first");

    const second = pinCardSession(dir, claimed.id, "sid-overwrite", {
      expectedGeneration: claimed.dispatch_gen,
    });
    assert.equal(second.ok, true);
    assert.equal(second.pinned, false);
    assert.equal(second.alreadyPinned, true);
    assert.equal(second.existingSessionId, "sid-first");
    assert.equal(readCards(dir).value.cards[0].session_id, "sid-first");

    // Stale generation fence is refused without mutating the newer generation's row.
    requeueCards(dir, [claimed.id], {
      expectedGeneration: claimed.dispatch_gen,
      failureReason: FAILURE_REASON.TURN_TIMEOUT,
    });
    const [gen2] = claimCards(dir, { claimedBy: "pool", limit: 1 }).cards;
    assert.equal(gen2.dispatch_gen, 2);
    assert.equal(gen2.session_id, null);
    const stale = pinCardSession(dir, gen2.id, "sid-stale-gen1", { expectedGeneration: 1 });
    assert.equal(stale.ok, true);
    assert.equal(stale.pinned, false);
    assert.equal(stale.stale, true);
    assert.equal(readCards(dir).value.cards[0].session_id, null);
  });

  it("fills an empty session_id slot even after the row became interrupted (cancelled)", (t) => {
    const dir = dirFor(t);
    enqueueCard(dir, { card: "T-2", role: "worker" });
    const [claimed] = claimCards(dir, { claimedBy: "pool", limit: 1 }).cards;
    completeCards(dir, [claimed.id], {
      expectedGeneration: claimed.dispatch_gen,
      status: "interrupted",
      error: "card left its claim cycle",
    });

    const pinned = pinCardSession(dir, claimed.id, "sid-late-after-cancel", {
      expectedGeneration: claimed.dispatch_gen,
    });
    assert.equal(pinned.ok, true);
    assert.equal(pinned.pinned, true);
    const [row] = readCards(dir).value.cards;
    assert.equal(row.status, "interrupted", "pin never resurrects a cancelled/interrupted row");
    assert.equal(row.session_id, "sid-late-after-cancel");
  });

  it("requeueCards / resumeCards inherit session_id on clean failures and retire/drop it on toxic failures", (t) => {
    const dir = dirFor(t);
    enqueueCard(dir, { card: "T-clean", role: "worker" });
    const [cleanClaim] = claimCards(dir, { claimedBy: "pool", limit: 1, ids: ["T-clean-worker"] }).cards;
    pinCardSession(dir, cleanClaim.id, "sid-clean-1", { expectedGeneration: cleanClaim.dispatch_gen });
    resumeCards(dir, [cleanClaim.id], {
      expectedGeneration: cleanClaim.dispatch_gen,
      failureReason: FAILURE_REASON.CLEAN_EXIT,
      resumeRejected: RESUME_REJECTED.NOT_REJECTED,
    });
    const cleanRow = readCards(dir).value.cards.find((r) => r.id === cleanClaim.id);
    assert.equal(cleanRow.status, "pending");
    assert.equal(cleanRow.session_id, "sid-clean-1", "clean_exit retry inherits session_id");
    assert.equal(cleanRow.session_inherited, true);
    assert.deepEqual(cleanRow.poisoned_sessions, []);

    enqueueCard(dir, { card: "T-toxic", role: "worker" });
    const [toxicClaim] = claimCards(dir, { claimedBy: "pool", limit: 1, ids: ["T-toxic-worker"] }).cards;
    pinCardSession(dir, toxicClaim.id, "sid-toxic-1", { expectedGeneration: toxicClaim.dispatch_gen });
    requeueCards(dir, [toxicClaim.id], {
      expectedGeneration: toxicClaim.dispatch_gen,
      failureReason: FAILURE_REASON.TURN_TIMEOUT,
      resumeRejected: RESUME_REJECTED.NOT_REJECTED,
    });
    const toxicRow = readCards(dir).value.cards.find((r) => r.id === toxicClaim.id);
    assert.equal(toxicRow.status, "pending");
    assert.equal(toxicRow.session_id, null, "toxic failure drops session_id so retry starts fresh");
    assert.equal(toxicRow.session_inherited, false);
    assert.equal(toxicRow.poisoned_sessions.length, 1);
    assert.equal(toxicRow.poisoned_sessions[0].sessionId, "sid-toxic-1");
    assert.equal(toxicRow.poisoned_sessions[0].reason, FAILURE_REASON.TURN_TIMEOUT);
  });

  it("enqueueRetryCard / buildRetryCardRow create retry child rows honoring session toxicity", (t) => {
    const dir = dirFor(t);
    enqueueCard(dir, { card: "T-parent-clean", role: "worker" });
    const [c1] = claimCards(dir, { claimedBy: "pool", limit: 1, ids: ["T-parent-clean-worker"] }).cards;
    pinCardSession(dir, c1.id, "sid-p-clean");
    completeCards(dir, [c1.id], { status: "failed", failureReason: FAILURE_REASON.TURN_IN_FLIGHT });

    const cleanChild = enqueueRetryCard(dir, c1.id, {
      failureReason: FAILURE_REASON.TURN_IN_FLIGHT,
      resumeRejected: RESUME_REJECTED.NOT_REJECTED,
    });
    assert.equal(cleanChild.ok, true);
    assert.equal(cleanChild.inherited, true);
    assert.equal(cleanChild.poisoned, false);
    assert.equal(cleanChild.row.retry_of_id, c1.id);
    assert.equal(cleanChild.row.session_id, "sid-p-clean");
    assert.equal(cleanChild.row.session_inherited, true);

    enqueueCard(dir, { card: "T-parent-toxic", role: "worker" });
    const [c2] = claimCards(dir, { claimedBy: "pool", limit: 1, ids: ["T-parent-toxic-worker"] }).cards;
    pinCardSession(dir, c2.id, "sid-p-toxic");
    completeCards(dir, [c2.id], { status: "failed", failureReason: FAILURE_REASON.STREAM_BROKEN });

    const toxicChild = enqueueRetryCard(dir, c2.id, {
      failureReason: FAILURE_REASON.STREAM_BROKEN,
      resumeRejected: RESUME_REJECTED.NOT_REJECTED,
    });
    assert.equal(toxicChild.ok, true);
    assert.equal(toxicChild.inherited, false);
    assert.equal(toxicChild.poisoned, true);
    assert.equal(toxicChild.row.retry_of_id, c2.id);
    assert.equal(toxicChild.row.session_id, null);
    assert.equal(toxicChild.row.session_inherited, false);
    assert.equal(toxicChild.row.poisoned_sessions[0].sessionId, "sid-p-toxic");

    // ResumeRejected.REJECTED also poisons and prevents inheritance on retry child row.
    const rejectedChild = buildRetryCardRow(
      { id: "X-1", card: "X", session_id: "sid-rej", failure_reason: FAILURE_REASON.UNKNOWN },
      { failureReason: FAILURE_REASON.UNKNOWN, resumeRejected: RESUME_REJECTED.REJECTED },
    );
    assert.equal(rejectedChild.inherited, false);
    assert.equal(rejectedChild.poisoned, true);
    assert.equal(rejectedChild.row.session_id, null);
    assert.equal(rejectedChild.row.poisoned_sessions[0].reason, "resume_rejected");
  });
});

describe("TP-0828 — queue write ENOSPC propagation and atomic safety", () => {
  it("propagates code ENOSPC from completeCards, requeueCards and resumeCards without corrupting queue", (t) => {
    const dir = dirFor(t);
    enqueueCard(dir, { card: "T-enospc", role: "worker" });
    const [claimed] = claimCards(dir, { claimedBy: "pool", limit: 1, ids: ["T-enospc-worker"] }).cards;
    const enospcFs = {
      writeFileSync() {
        throw Object.assign(new Error("ENOSPC: no space left on device"), { code: "ENOSPC" });
      },
    };

    const doneRes = completeCards(dir, [claimed.id], {
      ...dispatchFenceOf(claimed),
      delivery: { outcome: "completed", report: "ok" },
      fs: enospcFs,
    });
    assert.equal(doneRes.ok, false);
    assert.equal(doneRes.code, "ENOSPC");
    assert.equal(doneRes.updated, 0);

    const requeueRes = requeueCards(dir, [claimed.id], {
      ...dispatchFenceOf(claimed),
      error: "turn failed",
      fs: enospcFs,
    });
    assert.equal(requeueRes.ok, false);
    assert.equal(requeueRes.code, "ENOSPC");
    assert.equal(requeueRes.requeued, 0);
    assert.equal(requeueRes.failed, 0);

    const resumeRes = resumeCards(dir, [claimed.id], {
      ...dispatchFenceOf(claimed),
      error: "clean exit",
      fs: enospcFs,
    });
    assert.equal(resumeRes.ok, false);
    assert.equal(resumeRes.code, "ENOSPC");
    assert.equal(resumeRes.resumed, 0);

    // Queue file remains intact and row is still processing, ready for retry once disk recovers.
    const after = readCards(dir).value.cards.find((entry) => entry.id === claimed.id);
    assert.equal(after.status, "processing");
    assert.equal(after.attempts, 0);
    assert.equal(after.recoveries, 0);

    // Retry without failing fs succeeds cleanly and idempotently.
    const recovered = completeCards(dir, [claimed.id], {
      ...dispatchFenceOf(claimed),
      delivery: { outcome: "completed", report: "ok" },
    });
    assert.equal(recovered.ok, true);
    assert.equal(recovered.updated, 1);
    assert.equal(readCards(dir).value.cards.find((entry) => entry.id === claimed.id).status, "done");
  });
});
