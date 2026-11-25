/**
 * `openEventStream` without a socket.
 *
 * `test/server/events.test.mjs` proves the wire contract over a real socket;
 * these cases drive the engine's three failure paths deterministically — a read
 * that throws, a socket that stops accepting writes, and a replay longer than
 * one page. None of them needs wall-clock time: the poll/heartbeat timers are
 * parked far in the future and the page yield is a `setImmediate`.
 */

import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import test, { describe, it } from "node:test";

import { openEventStream } from "../../src/server/sse.mjs";

/** A `ServerResponse` with just the surface the stream touches. */
class FakeRes extends EventEmitter {
  /**
   * @param {{
   *   throwOn?: (text: string, n: number) => boolean,
   *   falseOn?: (text: string, n: number) => boolean,
   *   defer?: boolean, // model an unsent buffer: `writableLength` grows until a drain resets it
   * }} [hooks]
   */
  constructor({ throwOn = null, falseOn = null, defer = false } = {}) {
    super();
    this.chunks = [];
    this.writeCount = 0;
    this.ended = false;
    this.writableEnded = false;
    this.destroyed = false;
    this.throwOn = throwOn;
    this.falseOn = falseOn;
    this.defer = defer;
    // `ServerResponse.writableLength`: the bytes accepted but not yet flushed
    // to the peer. A deferring fake keeps them until the test emits `drain`.
    this.writableLength = 0;
  }

  writeHead() {}

  write(text) {
    this.writeCount += 1;
    if (this.throwOn?.(text, this.writeCount)) throw new Error("peer vanished");
    this.chunks.push(text);
    if (this.defer) this.writableLength += Buffer.byteLength(text);
    return this.falseOn?.(text, this.writeCount) ? false : true;
  }

  end() {
    this.ended = true;
    this.writableEnded = true;
  }
}

/** One activity, revision = id. */
function activity(n) {
  return {
    id: n,
    taskId: "t",
    actorKind: "agent",
    actorId: "linus",
    event: "task_created",
    changes: {},
    revision: n,
    createdAt: "2026-10-25T00:00:00.000Z",
  };
}

/** A cursor reader over a fixed set of rows, honouring the filter it is given. */
function fakeBoard(rows, seen = []) {
  return {
    db: {},
    repos: {
      activities: {
        list(filter = {}) {
          seen.push(filter);
          const after = filter.afterRevision ?? -Infinity;
          return rows.filter((row) => row.revision > after).slice(0, filter.limit ?? 500);
        },
      },
    },
  };
}

/** The frame ids the stream has written, in order. */
function idsOf(res) {
  return res.chunks
    .filter((chunk) => chunk.startsWith("id: "))
    .map((chunk) => Number.parseInt(chunk.slice(4), 10));
}

/** Let pending `setImmediate` pages and microtasks run. */
async function settle(times = 8) {
  for (let i = 0; i < times; i += 1) await new Promise((resolve) => setImmediate(resolve));
}

/** Wait for a predicate, driven by real (1 ms) timers. */
async function waitFor(predicate, timeoutMs = 1_000) {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error("timed out waiting for the stream");
    await new Promise((resolve) => setTimeout(resolve, 1));
  }
}

const PARKED = 1e9;

describe("server/sse-stream — the engine's failure paths", () => {
  it("logs a read failure and closes the stream instead of throwing in the timer", async () => {
    const errors = [];
    const res = new FakeRes();
    const board = {
      db: {},
      repos: {
        activities: {
          list() {
            throw new Error("database is gone");
          },
        },
      },
    };

    const stream = openEventStream({
      res,
      board,
      after: 0,
      pollMs: PARKED,
      heartbeatMs: PARKED,
      onError: (err) => errors.push(err),
    });

    await settle(2);
    assert.equal(errors.length, 1);
    assert.equal(errors[0].message, "database is gone");
    assert.equal(res.ended, true, "the response is ended, not left open");
    stream.close();
  });

  it("pauses on backpressure and resumes on drain without dropping or duplicating a frame", async () => {
    const res = new FakeRes({ falseOn: (text) => text.startsWith("id: 2") });
    const stream = openEventStream({
      res,
      board: fakeBoard([activity(1), activity(2), activity(3)]),
      after: 0,
      pollMs: PARKED,
      heartbeatMs: PARKED,
    });

    await waitFor(() => idsOf(res).length >= 2);
    assert.deepEqual(idsOf(res), [1, 2], "the frame that filled the buffer was accepted");

    await settle(2);
    assert.deepEqual(idsOf(res), [1, 2], "no further frame is written while paused");

    res.emit("drain");
    await waitFor(() => idsOf(res).length === 3);
    assert.deepEqual(idsOf(res), [1, 2, 3], "the resumed page neither drops nor repeats a row");
    stream.close();
  });

  it("replays more than one page in order, yielding between pages", async () => {
    const seen = [];
    const res = new FakeRes();
    const stream = openEventStream({
      res,
      board: fakeBoard([1, 2, 3, 4, 5].map(activity), seen),
      after: 0,
      replayLimit: 2,
      pollMs: PARKED,
      heartbeatMs: PARKED,
    });

    await waitFor(() => idsOf(res).length === 5);
    assert.deepEqual(idsOf(res), [1, 2, 3, 4, 5]);
    assert.ok(seen.length >= 3, `a 5-row replay is three pages, saw ${seen.length}`);
    assert.ok(seen.every((filter) => filter.order === "revision"), "the cursor column drives the order");
    stream.close();
  });

  it("stops a full page that makes no cursor progress instead of spinning", async () => {
    let calls = 0;
    const res = new FakeRes();
    const board = {
      db: {},
      repos: {
        activities: {
          list() {
            calls += 1;
            // A NULL revision and one at the cursor: neither advances it, and
            // both fill a page of `replayLimit`. A naive loop would re-query
            // them forever.
            return [
              { ...activity(1), revision: null },
              { ...activity(2), revision: 0 },
            ];
          },
        },
      },
    };

    const stream = openEventStream({
      res,
      board,
      after: 0,
      replayLimit: 2,
      pollMs: PARKED,
      heartbeatMs: PARKED,
    });

    await settle(4);
    assert.equal(calls, 1, "one page, then stop");
    assert.deepEqual(idsOf(res), []);
    stream.close();
  });

  it("advances a project-filtered cursor past unrelated revisions", async () => {
    const seen = [];
    const rows = [1, 2, 3].map((n) => ({ ...activity(n), projectId: "other" }));
    const board = {
      db: {},
      repos: {
        activities: {
          list(filter = {}) {
            seen.push(filter);
            // The server-side join: only rows whose task is in the project.
            return rows
              .filter((row) => row.revision > (filter.afterRevision ?? -Infinity))
              .filter((row) => filter.projectId === undefined || row.projectId === filter.projectId)
              .slice(0, filter.limit ?? 500);
          },
          latestRevision(afterRevision) {
            return rows.reduce((max, row) => (row.revision > afterRevision ? row.revision : max), null);
          },
        },
      },
    };

    const res = new FakeRes();
    const stream = openEventStream({
      res,
      board,
      after: 0,
      project: "mine",
      pollMs: 5,
      heartbeatMs: PARKED,
    });

    await waitFor(() => seen.length >= 2);
    assert.deepEqual(idsOf(res), [], "no unrelated row is written");
    assert.equal(seen[0].projectId, "mine", "the filter reaches the repository");
    assert.equal(seen[1].afterRevision, 3, "the cursor moves past rows the filter dropped");
    stream.close();
  });

  it("closes rather than pausing when a write throws", async () => {
    const res = new FakeRes({ throwOn: (text) => text.startsWith("id: 2") });
    const stream = openEventStream({
      res,
      board: fakeBoard([activity(1), activity(2), activity(3)]),
      after: 0,
      pollMs: PARKED,
      heartbeatMs: PARKED,
    });

    await settle(3);
    assert.equal(res.ended, true, "a vanished peer ends the stream");
    assert.deepEqual(idsOf(res), [1], "the throwing frame was not recorded");
    stream.close();
  });
});

// TP-0344 — the per-stream resource bound: a slow consumer may hold at most
// `maxBufferedFrames` / `maxBufferedBytes` un-drained, and one that cannot drain
// its buffer is closed with exactly one structured record.
describe("server/sse-stream — the declared per-stream bounds", () => {
  it("pauses at the declared frame bound and resumes on drain without a record", async () => {
    const limits = [];
    const res = new FakeRes({ defer: true });
    const stream = openEventStream({
      res,
      board: fakeBoard([1, 2, 3, 4].map(activity)),
      after: 0,
      maxBufferedFrames: 2,
      maxBufferedBytes: PARKED,
      pollMs: PARKED,
      heartbeatMs: PARKED,
      onLimit: (limit) => limits.push(limit),
    });

    await waitFor(() => idsOf(res).length >= 2);
    await settle(2);
    assert.deepEqual(idsOf(res), [1, 2], "the bound stopped the stream at two buffered frames");
    assert.equal(limits.length, 0, "reaching the bound is backpressure, not a degradation");

    res.writableLength = 0;
    res.emit("drain");
    await waitFor(() => idsOf(res).length === 4);
    assert.deepEqual(idsOf(res), [1, 2, 3, 4], "the resumed stream neither drops nor repeats a row");
    assert.equal(limits.length, 0, "below the slow threshold nothing is recorded");
    stream.close();
  });

  it("pauses at the declared byte bound before writing the frame that would cross it", async () => {
    const limits = [];
    const res = new FakeRes({ defer: true });
    const stream = openEventStream({
      res,
      board: fakeBoard([1, 2, 3].map(activity)),
      after: 0,
      maxBufferedFrames: PARKED,
      // The setup lines (37 B) plus one frame (165 B) fit; a second frame does not.
      maxBufferedBytes: 210,
      pollMs: PARKED,
      heartbeatMs: PARKED,
      onLimit: (limit) => limits.push(limit),
    });

    await waitFor(() => idsOf(res).length >= 1);
    await settle(2);
    assert.deepEqual(idsOf(res), [1], "the frame that would cross the byte bound was not written");

    res.writableLength = 0;
    res.emit("drain");
    await waitFor(() => idsOf(res).length === 2);
    assert.deepEqual(idsOf(res), [1, 2], "an empty buffer admits the next frame");
    assert.equal(limits.length, 0);
    stream.close();
  });

  it("closes a stream that cannot drain its buffer with exactly one limit record", async () => {
    const limits = [];
    // The fake defers every byte and never emits `drain`: a consumer that took
    // nothing, like a suspended tab or a wedged client.
    const res = new FakeRes({ defer: true });
    const stream = openEventStream({
      res,
      board: fakeBoard([1, 2, 3, 4].map(activity)),
      after: 0,
      maxBufferedFrames: 2,
      maxBufferedBytes: PARKED,
      slowMs: 10,
      pollMs: PARKED,
      heartbeatMs: PARKED,
      onLimit: (limit) => limits.push(limit),
    });

    await waitFor(() => limits.length === 1);
    await settle(4);
    assert.equal(limits.length, 1, "exactly one record for the episode");
    assert.equal(limits[0].reason, "slow_consumer");
    assert.equal(limits[0].maxFrames, 2);
    assert.equal(limits[0].frames, 2, "the record names what was buffered");
    assert.ok(limits[0].bytes > 0);
    // `pausedMs` is `Date.now() - pausedAt` measured when the slow timer fires.
    // The timer is armed with a monotonic clock while `Date.now()` is realtime,
    // and inside the container image the two skew by a millisecond or two: an
    // exact `>= 10` reds here about half the runs (measured 2026-11-25, Node 24,
    // Linux), while the same file passes 10/10 on the host. The record still has
    // to name a wait of the declared order — not a zero and not a negative.
    assert.ok(limits[0].pausedMs >= 5, `pausedMs=${limits[0].pausedMs}`);
    assert.equal(limits[0].slowMs, 10, "the record names the declared window");
    assert.equal(res.ended, true, "the slow stream is closed, not left buffering");
    stream.close();
  });
});
