/**
 * Unit tests for `src/foundation/host-disk.mjs` — read-only host volume space
 * sampling, low-watermark evaluation, read-only troubleshooting hints, and
 * deduplication/recovery alert planning.
 *
 * Run with: node --test test/foundation/host-disk.test.mjs
 */

import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { after, describe, it } from "node:test";

import {
  BYTES_PER_GB,
  DISK_ALERT_ACTION,
  DISK_STATUS,
  diskInspectionHints,
  evaluateDiskSpace,
  formatHostDiskSummary,
  planDiskAlert,
  resolveDiskWarnFreeGb,
  resolveDiskWatchPath,
  resolveExistingAncestor,
  sampleDiskSpace,
} from "../../src/foundation/host-disk.mjs";

const dirs = [];
function tempDir() {
  const dir = mkdtempSync(join(tmpdir(), "tp-host-disk-"));
  dirs.push(dir);
  return dir;
}
after(() => {
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
});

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
