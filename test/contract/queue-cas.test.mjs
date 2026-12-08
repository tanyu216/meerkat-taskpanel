/**
 * Contract — loop queue CAS state machine and dispatch generation fence (BM-08).
 *
 * Proves two invariants on `cards.queue.json` (the loop's durable queue):
 *   1. Arbitrary interleavings of cancel (`interrupted`), complete (`done`),
 *      requeue/re-dispatch (`pending` -> `processing` gen N+1) never produce
 *      an illegal state transition or corrupt a newer generation.
 *   2. A stale dispatch carrying an old `(dispatch_gen, dispatchedAt)` fence
 *      cannot start (`startCardDispatch`), complete, requeue, resume, or re-own
 *      a newer generation claim.
 */

import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";

import { QUEUE_ALLOWED_TRANSITIONS, QUEUE_STATUS, canTransitionQueueStatus } from "../../src/foundation/loop-state.mjs";
import {
  claimCards,
  completeCards,
  enqueueCard,
  readCards,
  reownCards,
  requeueCards,
  resumeCards,
  startCardDispatch,
} from "../../src/orchestrator/queue.mjs";
import { readDeliveryRecords } from "../../src/orchestrator/deliveries.mjs";

function dirFor(t) {
  const dir = mkdtempSync(join(tmpdir(), "tp-queue-cas-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

const card = (ref = "TP-1") => ({
  card: ref,
  role: "worker",
  agent: "Linus",
  project: "TaskPanel",
  target_dir: "/work/app",
  handoff: `handoff ${ref}`,
});

describe("contract/queue-cas — state transition table", () => {
  it("keeps terminal states (done, failed, interrupted) strictly absorbing", () => {
    for (const terminal of [QUEUE_STATUS.DONE, QUEUE_STATUS.FAILED, QUEUE_STATUS.INTERRUPTED]) {
      assert.deepEqual(QUEUE_ALLOWED_TRANSITIONS[terminal], [], `${terminal} has no outgoing edge`);
      for (const to of Object.values(QUEUE_STATUS)) {
        assert.equal(canTransitionQueueStatus(terminal, to), false, `${terminal} -> ${to} must be forbidden`);
      }
    }
    assert.equal(canTransitionQueueStatus(QUEUE_STATUS.PENDING, QUEUE_STATUS.PROCESSING), true);
    assert.equal(canTransitionQueueStatus(QUEUE_STATUS.PROCESSING, QUEUE_STATUS.DONE), true);
    assert.equal(canTransitionQueueStatus(QUEUE_STATUS.PROCESSING, QUEUE_STATUS.INTERRUPTED), true);
    assert.equal(canTransitionQueueStatus(QUEUE_STATUS.PROCESSING, QUEUE_STATUS.PENDING), true);
  });
});

describe("contract/queue-cas — stale dispatch cannot start or mutate a newer generation", () => {
  it("fences out a stale generation from startCardDispatch, completeCards, requeueCards, resumeCards, and reownCards", (t) => {
    const dir = dirFor(t);
    enqueueCard(dir, card("TP-88"));

    // Generation 1 claims.
    const claim1 = claimCards(dir, {
      claimedBy: "/work/app",
      pid: 1001,
      limit: 1,
      now: "2026-12-07T00:01:00.000Z",
    });
    assert.equal(claim1.ok, true);
    const [gen1] = claim1.cards;
    assert.equal(gen1.dispatch_gen, 1);
    assert.equal(gen1.dispatchedAt, "2026-12-07T00:01:00.000Z");

    // Requeue generation 1 -> pending (generation watermark stays at 1).
    const rq = requeueCards(dir, [gen1.id], {
      error: "transient stream_broken",
      expectedGeneration: gen1.dispatch_gen,
      expectedDispatchedAt: gen1.dispatchedAt,
    });
    assert.equal(rq.ok, true);
    assert.equal(rq.requeued, 1);

    // Generation 2 claims -> dispatch_gen advances to 2 with a fresh dispatchedAt.
    const claim2 = claimCards(dir, {
      claimedBy: "/work/app",
      pid: 2002,
      limit: 1,
      now: "2026-12-07T00:02:00.000Z",
    });
    assert.equal(claim2.ok, true);
    const [gen2] = claim2.cards;
    assert.equal(gen2.dispatch_gen, 2);
    assert.equal(gen2.dispatchedAt, "2026-12-07T00:02:00.000Z");

    // Stale generation 1 tries to START generation 2 -> refused (0 rows mutated)!
    const staleStart = startCardDispatch(dir, gen1.id, {
      expectedGeneration: gen1.dispatch_gen,
      expectedDispatchedAt: gen1.dispatchedAt,
      now: "2026-12-07T00:02:05.000Z",
    });
    assert.equal(staleStart.ok, true);
    assert.equal(staleStart.started, false);
    assert.equal(staleStart.reason, "stale_dispatch");

    // Stale generation 1 tries to complete (with delivery witness!), requeue, resume, or reown -> 0 rows!
    const staleComplete = completeCards(dir, [gen1.id], {
      status: QUEUE_STATUS.DONE,
      expectedGeneration: gen1.dispatch_gen,
      expectedDispatchedAt: gen1.dispatchedAt,
      delivery: { outcome: "completed", report: "stale report" },
    });
    assert.equal(staleComplete.ok, true);
    assert.equal(staleComplete.updated, 0);
    assert.deepEqual(staleComplete.staleIds, [gen1.id]);
    assert.deepEqual(
      readDeliveryRecords(dir).records,
      [],
      "a fenced-out stale complete must never write a pending-delivery witness",
    );

    const staleRequeue = requeueCards(dir, [gen1.id], {
      error: "stale failure",
      expectedGeneration: gen1.dispatch_gen,
      expectedDispatchedAt: gen1.dispatchedAt,
    });
    assert.equal(staleRequeue.ok, true);
    assert.equal(staleRequeue.requeued, 0);
    assert.equal(staleRequeue.failed, 0);
    assert.deepEqual(staleRequeue.staleIds, [gen1.id]);

    const staleResume = resumeCards(dir, [gen1.id], {
      error: "stale crash",
      expectedGeneration: gen1.dispatch_gen,
      expectedDispatchedAt: gen1.dispatchedAt,
    });
    assert.equal(staleResume.ok, true);
    assert.equal(staleResume.resumed, 0);
    assert.equal(staleResume.failed, 0);
    assert.deepEqual(staleResume.staleIds, [gen1.id]);

    const staleReown = reownCards(dir, [gen1.id], {
      claimedBy: "/stale",
      claimedByPid: 9999,
      expectedGeneration: gen1.dispatch_gen,
      expectedDispatchedAt: gen1.dispatchedAt,
    });
    assert.equal(staleReown.ok, true);
    assert.deepEqual(staleReown.cards, []);

    // Generation 2 can start and complete cleanly.
    const liveStart = startCardDispatch(dir, gen2.id, {
      expectedGeneration: gen2.dispatch_gen,
      expectedDispatchedAt: gen2.dispatchedAt,
      now: "2026-12-07T00:02:10.000Z",
    });
    assert.equal(liveStart.ok, true);
    assert.equal(liveStart.started, true);

    const liveRow = readCards(dir).value.cards.find((r) => r.id === gen2.id);
    assert.equal(liveRow.status, QUEUE_STATUS.PROCESSING);
    assert.equal(liveRow.dispatch_gen, 2);
    assert.equal(liveRow.claimedByPid, 2002);
    assert.equal(liveRow.startedAt, "2026-12-07T00:02:10.000Z");

    const liveComplete = completeCards(dir, [gen2.id], {
      status: QUEUE_STATUS.DONE,
      expectedGeneration: gen2.dispatch_gen,
      expectedDispatchedAt: gen2.dispatchedAt,
    });
    assert.equal(liveComplete.ok, true);
    assert.equal(liveComplete.updated, 1);
    assert.equal(readCards(dir).value.cards.find((r) => r.id === gen2.id).status, QUEUE_STATUS.DONE);
  });

  it("refuses a stale dispatch even when two generations share the exact same millisecond timestamp", (t) => {
    const dir = dirFor(t);
    const SAME_TS = "2026-12-07T00:01:00.000Z";
    enqueueCard(dir, card("TP-89"));

    const [gen1] = claimCards(dir, { claimedBy: "/work/app", pid: 1, limit: 1, now: SAME_TS }).cards;
    requeueCards(dir, [gen1.id], { expectedGeneration: gen1.dispatch_gen });
    const [gen2] = claimCards(dir, { claimedBy: "/work/app", pid: 2, limit: 1, now: SAME_TS }).cards;

    assert.equal(gen1.dispatch_gen, 1);
    assert.equal(gen2.dispatch_gen, 2);
    assert.equal(gen1.dispatchedAt, gen2.dispatchedAt);

    const staleStart = startCardDispatch(dir, gen1.id, {
      expectedGeneration: gen1.dispatch_gen,
      expectedDispatchedAt: gen1.dispatchedAt,
      now: SAME_TS,
    });
    assert.equal(staleStart.started, false);
    assert.equal(staleStart.reason, "stale_dispatch");
  });
});

describe("contract/queue-cas — cancel vs complete vs requeue/re-dispatch arbitrary interleavings", () => {
  it("all 6 permutations of cancel (interrupted), complete (done), and requeue+reclaim leave a legal state", (t) => {
    const permutations = [
      ["cancel", "complete", "requeue_reclaim"],
      ["cancel", "requeue_reclaim", "complete"],
      ["complete", "cancel", "requeue_reclaim"],
      ["complete", "requeue_reclaim", "cancel"],
      ["requeue_reclaim", "cancel", "complete"],
      ["requeue_reclaim", "complete", "cancel"],
    ];

    for (const order of permutations) {
      const dir = dirFor(t);
      enqueueCard(dir, card("TP-90"));
      const [gen1] = claimCards(dir, {
        claimedBy: "/work/app",
        pid: 1001,
        limit: 1,
        now: "2026-12-07T00:01:00.000Z",
      }).cards;

      const results = {};
      for (const op of order) {
        if (op === "cancel") {
          results.cancel = completeCards(dir, [gen1.id], {
            status: QUEUE_STATUS.INTERRUPTED,
            error: "claim cycle exited",
            expectedGeneration: gen1.dispatch_gen,
            expectedDispatchedAt: gen1.dispatchedAt,
          });
        } else if (op === "complete") {
          results.complete = completeCards(dir, [gen1.id], {
            status: QUEUE_STATUS.DONE,
            expectedGeneration: gen1.dispatch_gen,
            expectedDispatchedAt: gen1.dispatchedAt,
          });
        } else {
          const rq = requeueCards(dir, [gen1.id], {
            error: "retry",
            expectedGeneration: gen1.dispatch_gen,
            expectedDispatchedAt: gen1.dispatchedAt,
          });
          const reclaimed =
            rq.requeued > 0
              ? claimCards(dir, {
                  claimedBy: "/work/app",
                  pid: 2002,
                  limit: 1,
                  now: "2026-12-07T00:02:00.000Z",
                })
              : { ok: true, cards: [] };
          results.requeue_reclaim = { rq, reclaimed };
        }
      }

      const row = readCards(dir).value.cards.find((r) => r.id === gen1.id);
      const first = order[0];
      if (first === "cancel") {
        assert.equal(row.status, QUEUE_STATUS.INTERRUPTED, `order=${order.join(",")}`);
        assert.equal(row.dispatch_gen, 1);
        assert.equal(results.complete.updated, 0);
        assert.equal(results.requeue_reclaim.rq.requeued, 0);
      } else if (first === "complete") {
        assert.equal(row.status, QUEUE_STATUS.DONE, `order=${order.join(",")}`);
        assert.equal(row.dispatch_gen, 1);
        assert.equal(results.cancel.updated, 0);
        assert.equal(results.requeue_reclaim.rq.requeued, 0);
      } else {
        // requeue + reclaim won first -> gen 2 is now live; gen 1 cancel & complete MUST BOTH fail!
        assert.equal(row.status, QUEUE_STATUS.PROCESSING, `order=${order.join(",")}`);
        assert.equal(row.dispatch_gen, 2);
        assert.equal(row.claimedByPid, 2002);
        assert.equal(results.cancel.updated, 0);
        assert.equal(results.complete.updated, 0);
      }
    }
  });
});
