/**
 * Tests for `src/foundation/host-disk.mjs` — whole-host disk free sensor,
 * hysteresis gate evaluation, transition-only state persistence and ENOSPC /
 * transient I/O error classification.
 */

import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";

import {
  BYTES_PER_GB,
  checkDiskGate,
  evaluateDiskGate,
  freeGbFromStatfs,
  isEnospcError,
  isTransientIoError,
  readDiskFreeGb,
  readDiskGateState,
  resolveProbePath,
} from "../../src/foundation/host-disk.mjs";
import { STATE_FILES } from "../../src/foundation/loop-state.mjs";

function makeTempDir(t) {
  const dir = mkdtempSync(join(tmpdir(), "meerkat-host-disk-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

describe("host-disk — freeGbFromStatfs", () => {
  it("computes free GiB from bsize * bavail rounded to 3 decimals", () => {
    const gb = freeGbFromStatfs({ bsize: 4096, bavail: (2.5 * BYTES_PER_GB) / 4096 });
    assert.equal(gb, 2.5);
  });

  it("falls back to frsize when bsize is missing or zero", () => {
    const gb = freeGbFromStatfs({ bsize: 0, frsize: 4096, bavail: (3 * BYTES_PER_GB) / 4096 });
    assert.equal(gb, 3);
  });

  it("returns null on malformed or negative readings", () => {
    assert.equal(freeGbFromStatfs(null), null);
    assert.equal(freeGbFromStatfs({}), null);
    assert.equal(freeGbFromStatfs({ bsize: -1, bavail: 100 }), null);
    assert.equal(freeGbFromStatfs({ bsize: 4096, bavail: -1 }), null);
    assert.equal(freeGbFromStatfs({ bsize: Number.NaN, bavail: 10 }), null);
  });
});

describe("host-disk — resolveProbePath & readDiskFreeGb", () => {
  it("walks up to the nearest existing ancestor when target does not exist yet", (t) => {
    const dir = makeTempDir(t);
    const missing = join(dir, "does", "not", "exist", "loop");
    assert.equal(resolveProbePath(missing), dir);
  });

  it("reads free GB via injected statfs and fails open (null) on error", (t) => {
    const dir = makeTempDir(t);
    const ok = readDiskFreeGb(dir, {
      statfs: () => ({ bsize: 1024, bavail: 4 * 1024 * 1024 }),
    });
    assert.equal(ok, 4);

    const broken = readDiskFreeGb(dir, {
      statfs: () => {
        throw Object.assign(new Error("EIO"), { code: "EIO" });
      },
    });
    assert.equal(broken, null);
  });

  it("reads real host filesystem without throwing", (t) => {
    const dir = makeTempDir(t);
    const freeGb = readDiskFreeGb(dir);
    assert.equal(typeof freeGb, "number");
    assert.ok(Number.isFinite(freeGb) && freeGb >= 0);
  });
});

describe("host-disk — evaluateDiskGate (hysteresis)", () => {
  it("pauses below pauseFreeGb, stays paused inside [pause, resume), and resumes at >= resumeFreeGb", () => {
    const cfg = { pauseFreeGb: 2, resumeFreeGb: 4 };

    // Healthy -> not paused
    assert.deepEqual(
      evaluateDiskGate({ ...cfg, freeGb: 10, previouslyPaused: false }),
      { paused: false, transition: "none", freeGb: 10, pauseFreeGb: 2, resumeFreeGb: 4 },
    );

    // Inside hysteresis band while not paused -> stays unpaused
    assert.deepEqual(
      evaluateDiskGate({ ...cfg, freeGb: 3, previouslyPaused: false }),
      { paused: false, transition: "none", freeGb: 3, pauseFreeGb: 2, resumeFreeGb: 4 },
    );

    // Drops below pauseFreeGb -> pauses
    assert.deepEqual(
      evaluateDiskGate({ ...cfg, freeGb: 1.5, previouslyPaused: false }),
      { paused: true, transition: "paused", freeGb: 1.5, pauseFreeGb: 2, resumeFreeGb: 4 },
    );

    // Recovers into hysteresis band [2, 4) -> stays paused
    assert.deepEqual(
      evaluateDiskGate({ ...cfg, freeGb: 2.5, previouslyPaused: true }),
      { paused: true, transition: "none", freeGb: 2.5, pauseFreeGb: 2, resumeFreeGb: 4 },
    );
    assert.deepEqual(
      evaluateDiskGate({ ...cfg, freeGb: 3.99, previouslyPaused: true }),
      { paused: true, transition: "none", freeGb: 3.99, pauseFreeGb: 2, resumeFreeGb: 4 },
    );

    // Reaches resumeFreeGb -> resumes
    assert.deepEqual(
      evaluateDiskGate({ ...cfg, freeGb: 4, previouslyPaused: true }),
      { paused: false, transition: "resumed", freeGb: 4, pauseFreeGb: 2, resumeFreeGb: 4 },
    );
  });

  it("clamps resumeFreeGb up to pauseFreeGb when configured below pauseFreeGb", () => {
    const res = evaluateDiskGate({
      freeGb: 3.5,
      pauseFreeGb: 4,
      resumeFreeGb: 2,
      previouslyPaused: true,
    });
    assert.equal(res.resumeFreeGb, 4);
    assert.equal(res.paused, true);
  });

  it("fails open on null reading unless enospcOpen is true", () => {
    assert.equal(
      evaluateDiskGate({ freeGb: null, pauseFreeGb: 2, resumeFreeGb: 4, previouslyPaused: true }).paused,
      false,
    );
    assert.equal(
      evaluateDiskGate({
        freeGb: null,
        pauseFreeGb: 2,
        resumeFreeGb: 4,
        previouslyPaused: false,
        enospcOpen: true,
      }).paused,
      true,
    );
  });

  it("disables the gate when pauseFreeGb is 0 (unless enospcOpen is true)", () => {
    assert.equal(
      evaluateDiskGate({ freeGb: 0.1, pauseFreeGb: 0, resumeFreeGb: 4, previouslyPaused: false }).paused,
      false,
    );
    assert.equal(
      evaluateDiskGate({
        freeGb: 0.1,
        pauseFreeGb: 0,
        resumeFreeGb: 4,
        previouslyPaused: false,
        enospcOpen: true,
      }).paused,
      true,
    );
  });
});

describe("host-disk — checkDiskGate transition persistence", () => {
  it("writes disk-gate.json only on transitions and preserves hysteresis across calls", (t) => {
    const dir = makeTempDir(t);
    const gateFile = join(dir, STATE_FILES.diskGate);
    let clock = Date.parse("2026-12-17T00:00:00.000Z");

    // Healthy reading creates no file
    const r1 = checkDiskGate({
      stateDir: dir,
      freeGb: 10,
      pauseFreeGb: 2,
      resumeFreeGb: 4,
      now: () => clock,
    });
    assert.equal(r1.paused, false);
    assert.equal(existsSync(gateFile), false);

    // Drops below pause threshold -> writes marker
    clock += 1_000;
    const r2 = checkDiskGate({
      stateDir: dir,
      freeGb: 1.2,
      pauseFreeGb: 2,
      resumeFreeGb: 4,
      now: () => clock,
    });
    assert.equal(r2.paused, true);
    assert.equal(r2.transition, "paused");
    assert.equal(existsSync(gateFile), true);
    assert.equal(readDiskGateState(dir).paused, true);
    const snapshot = readFileSync(gateFile, "utf8");

    // Inside hysteresis band -> stays paused and does not rewrite file
    clock += 1_000;
    const r3 = checkDiskGate({
      stateDir: dir,
      freeGb: 3.1,
      pauseFreeGb: 2,
      resumeFreeGb: 4,
      now: () => clock,
    });
    assert.equal(r3.paused, true);
    assert.equal(r3.transition, "none");
    assert.equal(readFileSync(gateFile, "utf8"), snapshot);

    // Read-only probe (persist: false) sees hysteresis without writing
    const probe = checkDiskGate({
      stateDir: dir,
      freeGb: 5.0,
      pauseFreeGb: 2,
      resumeFreeGb: 4,
      persist: false,
      now: () => clock,
    });
    assert.equal(probe.paused, false);
    assert.equal(readDiskGateState(dir).paused, true, "persist:false leaves persisted state untouched");

    // Real check at >= resumeFreeGb -> transitions to resumed and persists false
    clock += 1_000;
    const r4 = checkDiskGate({
      stateDir: dir,
      freeGb: 4.2,
      pauseFreeGb: 2,
      resumeFreeGb: 4,
      now: () => clock,
    });
    assert.equal(r4.paused, false);
    assert.equal(r4.transition, "resumed");
    assert.equal(readDiskGateState(dir).paused, false);
  });

  it("tolerates corrupt disk-gate.json cleanly", (t) => {
    const dir = makeTempDir(t);
    writeFileSync(join(dir, STATE_FILES.diskGate), "{corrupt", "utf8");
    assert.equal(readDiskGateState(dir).paused, false);
  });
});

describe("host-disk — ENOSPC and transient I/O classification", () => {
  it("classifies ENOSPC and EDQUOT from error objects and result bags", () => {
    assert.equal(isEnospcError(Object.assign(new Error("boom"), { code: "ENOSPC" })), true);
    assert.equal(isEnospcError(Object.assign(new Error("boom"), { code: "EDQUOT" })), true);
    assert.equal(isEnospcError({ ok: false, code: "ENOSPC", error: "disk full" }), true);
    assert.equal(isEnospcError({ ok: false, code: null, error: "write failed: no space left on device" }), true);
    assert.equal(isEnospcError({ ok: false, code: "EIO", error: "I/O error" }), false);
    assert.equal(isEnospcError(null), false);
  });

  it("classifies transient I/O and lock contention errors", () => {
    assert.equal(isTransientIoError({ ok: false, code: "ENOSPC", error: "disk full" }), true);
    assert.equal(isTransientIoError({ ok: false, code: "EIO", error: "i/o error" }), true);
    assert.equal(isTransientIoError({ ok: false, code: "EBUSY", error: "resource busy" }), true);
    assert.equal(isTransientIoError({ ok: false, code: "EAGAIN", error: "try again" }), true);
    assert.equal(isTransientIoError({ ok: false, code: "EMFILE", error: "too many open files" }), true);
    assert.equal(isTransientIoError({ ok: false, code: null, error: "cards.queue is locked by another loop process (held)" }), true);
    assert.equal(isTransientIoError({ ok: true, code: null, error: null }), false);
    assert.equal(isTransientIoError(null), false);
  });
});
