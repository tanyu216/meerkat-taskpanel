/**
 * Unit tests for `src/foundation/host-disk.mjs` — read-only host volume space
 * sampling, low-watermark evaluation, read-only troubleshooting hints,
 * deduplication/recovery alert planning (TP-0826), plus disk low-water
 * hysteresis gate, transition-only state persistence and ENOSPC / transient
 * I/O error classification (TP-0828).
 *
 * Run with: node --test test/foundation/host-disk.test.mjs
 */

import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, it } from "node:test";

import {
  BYTES_PER_GB,
  DISK_ALERT_ACTION,
  DISK_STATUS,
  checkDiskGate,
  diskInspectionHints,
  evaluateDiskGate,
  evaluateDiskSpace,
  formatHostDiskSummary,
  freeGbFromStatfs,
  isEnospcError,
  isTransientIoError,
  planDiskAlert,
  readDiskFreeGb,
  readDiskGateState,
  resolveDiskWarnFreeGb,
  resolveDiskWatchPath,
  resolveExistingAncestor,
  resolveProbePath,
  sampleDiskSpace,
} from "../../src/foundation/host-disk.mjs";
import { STATE_FILES } from "../../src/foundation/loop-state.mjs";

const dirs = [];
function tempDir() {
  const dir = mkdtempSync(join(tmpdir(), "tp-host-disk-"));
  dirs.push(dir);
  return dir;
}
after(() => {
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
});

function makeTempDir(t) {
  const dir = mkdtempSync(join(tmpdir(), "meerkat-host-disk-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

describe("host-disk — resolveExistingAncestor & resolveDiskWatchPath", () => {
  it("walks up to the nearest existing ancestor without creating directories", () => {
    const base = tempDir();
    const missing = join(base, "does-not-exist", "nested", "loop");
    const resolved = resolveExistingAncestor(missing);
    assert.equal(resolved, base);
  });

  it("returns null for empty or non-string targets", () => {
    assert.equal(resolveExistingAncestor(""), null);
    assert.equal(resolveExistingAncestor(null), null);
    assert.equal(resolveExistingAncestor(undefined), null);
  });

  it("stops cleanly when no ancestor exists", () => {
    const resolved = resolveExistingAncestor("/a/b/c", { exists: () => false });
    assert.equal(resolved, null);
  });

  it("resolves watch path in priority order: diskPath > TASKD_DB > TASKD_DATA_DIR > stateDir > repo > cwd", () => {
    assert.equal(
      resolveDiskWatchPath(
        { state: "/state/loop/supervisor.state.json", repo: "/repo" },
        { TASKD_DB: "/dbvol/board.sqlite", TASKD_DATA_DIR: "/datavol" },
        { diskPath: "/explicit", cwd: "/cwd" },
      ),
      "/explicit",
    );
    assert.equal(
      resolveDiskWatchPath(
        { state: "/state/loop/supervisor.state.json", repo: "/repo" },
        { TASKD_DB: "/dbvol/board.sqlite", TASKD_DATA_DIR: "/datavol" },
        { cwd: "/cwd" },
      ),
      "/dbvol",
    );
    assert.equal(
      resolveDiskWatchPath(
        { state: "/state/loop/supervisor.state.json", repo: "/repo" },
        { TASKD_DATA_DIR: "/datavol" },
        { cwd: "/cwd" },
      ),
      "/datavol",
    );
    assert.equal(
      resolveDiskWatchPath(
        { state: "/state/loop/supervisor.state.json", repo: "/repo" },
        {},
        { cwd: "/cwd" },
      ),
      "/state/loop",
    );
    assert.equal(resolveDiskWatchPath({ repo: "/repo" }, {}, { cwd: "/cwd" }), "/repo");
    assert.equal(resolveDiskWatchPath({}, {}, { cwd: "/cwd" }), "/cwd");
  });

  it("falls back to opts.sharedEnv for TASKD_DB and TASKD_DATA_DIR in long-lived supervisor mode", () => {
    assert.equal(
      resolveDiskWatchPath(
        {
          state: "/state/loop/supervisor.state.json",
          sharedEnv: { TASKD_DB: "/shared-db/board.sqlite", TASKD_DATA_DIR: "/shared-data" },
        },
        {},
        { cwd: "/cwd" },
      ),
      "/shared-db",
    );
    assert.equal(
      resolveDiskWatchPath(
        {
          state: "/state/loop/supervisor.state.json",
          sharedEnv: { TASKD_DATA_DIR: "/shared-data" },
        },
        {},
        { cwd: "/cwd" },
      ),
      "/shared-data",
    );
    // Explicit env still wins over opts.sharedEnv.
    assert.equal(
      resolveDiskWatchPath(
        {
          state: "/state/loop/supervisor.state.json",
          sharedEnv: { TASKD_DB: "/shared-db/board.sqlite" },
        },
        { TASKD_DB: "/direct-db/board.sqlite" },
        { cwd: "/cwd" },
      ),
      "/direct-db",
    );
  });
});

describe("host-disk — resolveDiskWarnFreeGb", () => {
  it("accepts non-negative finite numbers and numeric strings, including 0 (disabled)", () => {
    assert.equal(resolveDiskWarnFreeGb(0), 0);
    assert.equal(resolveDiskWarnFreeGb("0"), 0);
    assert.equal(resolveDiskWarnFreeGb(12), 12);
    assert.equal(resolveDiskWarnFreeGb(" 2.5 "), 2.5);
  });

  it("rejects blanks, booleans, nullish, negative, and non-finite inputs with default fallback", () => {
    for (const invalid of [undefined, null, "", "   ", false, true, -1, "-5", NaN, Infinity, -Infinity, "abc", [], {}]) {
      assert.equal(resolveDiskWarnFreeGb(invalid), 5, `expected default for ${JSON.stringify(invalid)}`);
      assert.equal(resolveDiskWarnFreeGb(invalid, 7), 7, `expected custom fallback for ${JSON.stringify(invalid)}`);
    }
  });
});

describe("host-disk — sampleDiskSpace", () => {
  it("computes free and total bytes/GB from statfs bsize and bavail/blocks", () => {
    const reading = sampleDiskSpace("/mnt/data/loop", {
      exists: (p) => p === "/mnt/data",
      statfs: (p) => {
        assert.equal(p, "/mnt/data");
        return { bsize: 4096, blocks: 26_214_400, bfree: 2_621_440, bavail: 1_310_720 };
      },
    });
    assert.deepEqual(reading, {
      path: "/mnt/data",
      free_bytes: 5 * BYTES_PER_GB,
      free_gb: 5,
      total_bytes: 100 * BYTES_PER_GB,
      total_gb: 100,
    });
  });

  it("handles Windows-like paths and frsize fallback cleanly", () => {
    const reading = sampleDiskSpace("C:\\Users\\meerkat\\loop", {
      exists: () => true,
      statfs: () => ({ bsize: 0, frsize: 4096, blocks: 10_485_760, bavail: 524_288 }),
    });
    assert.equal(reading.path, "C:\\Users\\meerkat\\loop");
    assert.equal(reading.free_bytes, 2 * BYTES_PER_GB);
    assert.equal(reading.free_gb, 2);
    assert.equal(reading.total_gb, 40);
  });

  it("returns null on throwing or malformed statfs readings (never fabricates zero)", () => {
    assert.equal(
      sampleDiskSpace("/tmp", {
        exists: () => true,
        statfs: () => {
          throw new Error("EACCES");
        },
      }),
      null,
    );
    assert.equal(
      sampleDiskSpace("/tmp", {
        exists: () => true,
        statfs: () => ({ bsize: 0, frsize: 0, bavail: 100 }),
      }),
      null,
    );
    assert.equal(
      sampleDiskSpace("/tmp", {
        exists: () => true,
        statfs: () => ({ bsize: 4096, bavail: -1 }),
      }),
      null,
    );
    assert.equal(
      sampleDiskSpace("/tmp", {
        exists: () => true,
        statfs: () => null,
      }),
      null,
    );
  });

  it("reads the real host volume via statfsSync", () => {
    const dir = tempDir();
    const reading = sampleDiskSpace(dir);
    assert.ok(reading !== null, "real volume should be readable");
    assert.equal(reading.path, dir);
    assert.equal(typeof reading.free_bytes, "number");
    assert.ok(reading.free_bytes >= 0);
    assert.equal(typeof reading.free_gb, "number");
    assert.ok(reading.total_bytes === null || reading.total_bytes > 0);
  });
});

describe("host-disk — evaluateDiskSpace", () => {
  it("classifies low vs ok strictly on exact bytes at the threshold boundary", () => {
    const thresholdGb = 5;
    const exactBytes = thresholdGb * BYTES_PER_GB;

    const atThreshold = evaluateDiskSpace(
      { path: "/data", free_bytes: exactBytes, total_bytes: 100 * BYTES_PER_GB },
      thresholdGb,
    );
    assert.equal(atThreshold.disk_low, false);
    assert.equal(atThreshold.disk_status, DISK_STATUS.OK);
    assert.equal(atThreshold.disk_free_gb, 5);
    assert.equal(atThreshold.disk_warn_free_gb, 5);

    const oneByteBelow = evaluateDiskSpace(
      { path: "/data", free_bytes: exactBytes - 1, total_bytes: 100 * BYTES_PER_GB },
      thresholdGb,
    );
    assert.equal(oneByteBelow.disk_low, true);
    assert.equal(oneByteBelow.disk_status, DISK_STATUS.LOW);
  });

  it("supports fractional GB thresholds and free_gb-only injected readings", () => {
    const low = evaluateDiskSpace({ path: "/data", free_gb: 0.4, total_gb: 10 }, 0.5);
    assert.equal(low.disk_low, true);
    assert.equal(low.disk_status, DISK_STATUS.LOW);
    assert.equal(low.disk_warn_free_gb, 0.5);
    assert.equal(low.disk_free_gb, 0.4);
  });

  it("reports disabled when threshold is 0 and unknown when reading is null", () => {
    const disabled = evaluateDiskSpace({ path: "/data", free_bytes: 1024, total_bytes: 4096 }, 0);
    assert.equal(disabled.disk_low, false);
    assert.equal(disabled.disk_status, DISK_STATUS.DISABLED);
    assert.equal(disabled.disk_warn_free_gb, 0);

    const unknown = evaluateDiskSpace(null, 5);
    assert.equal(unknown.disk_low, false);
    assert.equal(unknown.disk_status, DISK_STATUS.UNKNOWN);
    assert.equal(unknown.disk_free_bytes, null);
    assert.equal(unknown.disk_free_gb, null);
    assert.equal(unknown.disk_path, null);
  });
});

describe("host-disk — diskInspectionHints (strictly read-only)", () => {
  it("covers temp dirs, system caches, logs and worktrees across darwin, linux, and win32 with zero destructive commands", () => {
    for (const platform of ["darwin", "linux", "win32"]) {
      const hints = diskInspectionHints({
        platform,
        stateDir: "/loop",
        logPath: "/logs/supervisor.log",
        tmpDir: platform === "win32" ? "C:\\Temp" : "/tmp",
      });
      assert.ok(Array.isArray(hints) && hints.length >= 4, `${platform} hints should have >= 4 entries`);
      const joined = hints.join("\n").toLowerCase();
      assert.match(joined, /temp|tmp/);
      assert.match(joined, /cache/);
      assert.match(joined, /log/);
      assert.match(joined, /worktree/);
      // Must never suggest destructive deletion/cleanup commands.
      assert.equal(/\brm\s+-rf?\b|\bdel\s+\/|\bremove-item\b|\bprune\b/.test(joined), false, joined);
    }
  });
});

describe("host-disk — planDiskAlert (dedup & recovery)", () => {
  const NOW1 = "2026-12-17T03:00:00.000Z";
  const NOW2 = "2026-12-17T03:05:00.000Z";
  const NOW3 = "2026-12-17T03:10:00.000Z";
  const lowDisk = evaluateDiskSpace({ path: "/data", free_bytes: 2 * BYTES_PER_GB, total_bytes: 100 * BYTES_PER_GB }, 5);
  const okDisk = evaluateDiskSpace({ path: "/data", free_bytes: 20 * BYTES_PER_GB, total_bytes: 100 * BYTES_PER_GB }, 5);
  const unknownDisk = evaluateDiskSpace(null, 5);
  const disabledDisk = evaluateDiskSpace({ path: "/data", free_bytes: 2 * BYTES_PER_GB, total_bytes: 100 * BYTES_PER_GB }, 0);

  it("alerts once on low watermark, suppresses while still low, clears on recovery, and alerts again on a new drop", () => {
    // 1. Healthy -> noop
    const p0 = planDiskAlert({ state: null, disk: okDisk, now: NOW1 });
    assert.equal(p0.action, "noop");
    assert.equal(p0.alert, null);

    // 2. Drops below threshold -> alert
    const p1 = planDiskAlert({ state: p0.nextState, disk: lowDisk, now: NOW1 });
    assert.equal(p1.action, "alert");
    assert.equal(p1.alert.kind, "host_disk_low");
    assert.equal(p1.alert.read_only, true);
    assert.equal(p1.alert.free_gb, 2);
    assert.equal(p1.alert.warn_free_gb, 5);
    assert.ok(Array.isArray(p1.alert.hints) && p1.alert.hints.length >= 4);
    assert.equal(p1.nextState.active, true);
    assert.equal(p1.nextState.first_seen, NOW1);

    // 3. Still low -> suppressed (deduped)
    const p2 = planDiskAlert({ state: p1.nextState, disk: lowDisk, now: NOW2 });
    assert.equal(p2.action, "suppressed");
    assert.equal(p2.alert, null);
    assert.equal(p2.nextState.active, true);

    // 4. Recovers above threshold -> clear
    const p3 = planDiskAlert({ state: p2.nextState, disk: okDisk, now: NOW3 });
    assert.equal(p3.action, "clear");
    assert.equal(p3.alert, null);
    assert.equal(p3.nextState.active, false);
    assert.equal(p3.nextState.cleared_at, NOW3);

    // 5. Drops again -> alerts again
    const p4 = planDiskAlert({ state: p3.nextState, disk: lowDisk, now: NOW3 });
    assert.equal(p4.action, "alert");
    assert.equal(p4.nextState.active, true);
  });

  it("keeps active state on transient unknown reading and clears when disabled", () => {
    const active = planDiskAlert({ state: null, disk: lowDisk, now: NOW1 }).nextState;
    const onUnknown = planDiskAlert({ state: active, disk: unknownDisk, now: NOW2 });
    assert.equal(onUnknown.action, DISK_ALERT_ACTION.UNKNOWN);
    assert.equal(onUnknown.nextState.active, true);

    const onDisabled = planDiskAlert({ state: active, disk: disabledDisk, now: NOW3 });
    assert.equal(onDisabled.action, DISK_ALERT_ACTION.CLEAR);
    assert.equal(onDisabled.nextState.active, false);
  });
});

describe("host-disk — formatHostDiskSummary", () => {
  it("formats ok, low, unknown, and disabled summaries clearly", () => {
    assert.match(
      formatHostDiskSummary(evaluateDiskSpace({ path: "/data", free_bytes: 12 * BYTES_PER_GB }, 5)),
      /disk 12 GB free \(warn < 5 GB\)/,
    );
    assert.match(
      formatHostDiskSummary(evaluateDiskSpace({ path: "/data", free_bytes: 2 * BYTES_PER_GB }, 5)),
      /disk 2 GB free \(warn < 5 GB\) — LOW/,
    );
    assert.match(
      formatHostDiskSummary(evaluateDiskSpace(null, 5)),
      /disk unknown \(warn < 5 GB\)/,
    );
    assert.match(
      formatHostDiskSummary(evaluateDiskSpace({ path: "/data", free_bytes: 12 * BYTES_PER_GB }, 0)),
      /disk 12 GB free \(alerts disabled\)/,
    );
  });
});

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
