/**
 * TP-0344 — the SSE admission bounds, without a socket.
 *
 * The board's event handler asks one pure question before it opens a stream:
 * "is the process inside its declared bounds?" The decision is separated from
 * the probe so every reason can be injected deterministically — a test cannot
 * genuinely exhaust descriptors or RSS — and `events.test.mjs` drives the same
 * reasons over a real socket.
 */

import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { describe, it } from "node:test";

import { countOpenFds, streamAdmission } from "../../src/server/resource-bounds.mjs";

/** A decision with every resource comfortably inside its bound. */
const inside = {
  streams: 3,
  maxStreams: 64,
  fds: 20,
  maxFds: 192,
  rss: 64 * 1024 * 1024,
  maxRssBytes: 512 * 1024 * 1024,
};

describe("server/resource-bounds — the admission decision", () => {
  it("admits a process inside every bound", () => {
    assert.equal(streamAdmission(inside), null);
  });

  it("accepts a value exactly one below each bound", () => {
    assert.equal(streamAdmission({ ...inside, streams: 63 }), null);
    assert.equal(streamAdmission({ ...inside, fds: 191 }), null);
    assert.equal(streamAdmission({ ...inside, rss: inside.maxRssBytes - 1 }), null);
  });

  it("refuses at the concurrent-stream cap with the measured values", () => {
    assert.deepEqual(streamAdmission({ ...inside, streams: 64 }), {
      reason: "streams",
      limit: 64,
      observed: 64,
    });
  });

  it("refuses at the descriptor cap", () => {
    assert.deepEqual(streamAdmission({ ...inside, fds: 192 }), {
      reason: "fds",
      limit: 192,
      observed: 192,
    });
  });

  it("refuses at the memory cap", () => {
    assert.deepEqual(streamAdmission({ ...inside, rss: inside.maxRssBytes }), {
      reason: "memory",
      limit: inside.maxRssBytes,
      observed: inside.maxRssBytes,
    });
  });

  it("names the stream cap first when several bounds are over", () => {
    const refusal = streamAdmission({ ...inside, streams: 64, fds: 500, rss: inside.maxRssBytes });
    assert.equal(refusal.reason, "streams", "one deterministic answer, not the last-checked bound");
  });

  it("skips an unreadable descriptor probe instead of refusing", () => {
    // `/dev/fd` is absent on an exotic platform; the stream cap remains the
    // descriptor bound, so `null` is "not measured", never "over".
    assert.equal(streamAdmission({ ...inside, fds: null }), null);
  });
});

describe("server/resource-bounds — the descriptor probe", () => {
  it("counts the entries of a readable descriptor directory", () => {
    const dir = mkdtempSync(join(tmpdir(), "tp-fd-probe-"));
    try {
      for (const name of ["0", "1", "2", "3"]) writeFileSync(join(dir, name), "");
      assert.equal(countOpenFds(dir), 4);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("returns null when the directory cannot be read", () => {
    assert.equal(countOpenFds(join(tmpdir(), "tp-fd-probe-no-such-dir")), null);
  });

  it("reads the live process table by default (or says it cannot)", () => {
    const count = countOpenFds();
    // A supported host answers a positive integer; elsewhere the probe reports
    // "not measured" and the admission check skips it — never a silent zero.
    assert.ok(count === null || (Number.isInteger(count) && count > 0), `got ${count}`);
  });
});
