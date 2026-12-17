/**
 * Unit & integration tests for `src/orchestrator/host-disk-patrol.mjs` and its
 * wiring into `runPatrolOnce` (`src/orchestrator/passes.mjs`).
 *
 * Proves:
 *   - low disk space emits ONE deduplicated alert with strictly read-only
 *     troubleshooting directions (temp dirs, system caches, logs, worktrees);
 *   - repeated patrol passes while still low stay silent (no spam);
 *   - recovery above threshold clears the alert state and logs recovery;
 *   - a subsequent drop below threshold fires a fresh alert;
 *   - failed `--notify` delivery is retried next pass instead of suppressed;
 *   - dry-run neither notifies nor writes state;
 *   - unwritable state directory (e.g. ENOSPC) never crashes patrol;
 *   - strictly read-only: never deletes or modifies host files/caches/worktrees.
 *
 * Run with: node --test test/orchestrator/host-disk-patrol.test.mjs
 */

import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, it } from "node:test";

import { BYTES_PER_GB, DISK_ALERT_ACTION } from "../../src/foundation/host-disk.mjs";
import { STATE_FILES } from "../../src/foundation/loop-state.mjs";
import {
  diskAlertPath,
  readDiskAlertState,
  runHostDiskPatrol,
} from "../../src/orchestrator/host-disk-patrol.mjs";
import { runPatrolOnce } from "../../src/orchestrator/passes.mjs";

const dirs = [];
function tempDir(prefix = "tp-disk-patrol-") {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  dirs.push(dir);
  return dir;
}
after(() => {
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
});

describe("host-disk-patrol — deduplicated alerting, recovery clear, and strict read-only invariant", () => {
  it("alerts once on low watermark with read-only hints, suppresses while low, clears on recovery, and re-alerts on a new drop", () => {
    const dir = tempDir();
    const stateDir = join(dir, "loop");
    mkdirSync(stateDir, { recursive: true });
    // Sentinel host files (temp, cache, logs, worktrees) that MUST NEVER be deleted or modified.
    const hostSentinelDir = join(dir, "host-sentinels");
    mkdirSync(hostSentinelDir, { recursive: true });
    const sentinelFile = join(hostSentinelDir, "keep-me.cache");
    writeFileSync(sentinelFile, "untouched-data", "utf8");

    const opts = {
      state: join(stateDir, STATE_FILES.supervisor),
      log: join(dir, "supervisor.log"),
      diskWarnFreeGb: 5,
      dryRun: false,
    };
    const logs = [];
    const log = (line, meta = {}) => logs.push({ line, ...meta });
    const notified = [];
    const notify = (alert) => {
      notified.push(alert);
      return true;
    };

    const low = { path: hostSentinelDir, free_bytes: 2 * BYTES_PER_GB, total_bytes: 100 * BYTES_PER_GB };
    const ok = { path: hostSentinelDir, free_bytes: 12 * BYTES_PER_GB, total_bytes: 100 * BYTES_PER_GB };

    // 1. Healthy baseline: zero alerts, zero state file writes.
    const r0 = runHostDiskPatrol({ opts, stateDir, log, notify, disk: ok, now: () => "2026-12-17T03:00:00.000Z" });
    assert.equal(r0.action, "noop");
    assert.equal(notified.length, 0);
    assert.equal(existsSync(diskAlertPath(stateDir)), false);

    // 2. Drops below 5 GB: emits ONE alert with read-only inspection hints.
    const r1 = runHostDiskPatrol({ opts, stateDir, log, notify, disk: low, now: () => "2026-12-17T03:05:00.000Z" });
    assert.equal(r1.action, "alert");
    assert.equal(r1.notified, true);
    assert.equal(notified.length, 1);
    assert.equal(notified[0].kind, "host_disk_low");
    assert.equal(notified[0].read_only, true);
    assert.equal(notified[0].free_gb, 2);
    assert.equal(notified[0].warn_free_gb, 5);
    assert.ok(Array.isArray(notified[0].hints) && notified[0].hints.length >= 4);
    const hintText = notified[0].hints.join("\n").toLowerCase();
    assert.match(hintText, /temp|tmp/);
    assert.match(hintText, /cache/);
    assert.match(hintText, /log/);
    assert.match(hintText, /worktree/);
    assert.equal(readDiskAlertState(stateDir).value.active, true);
    assert.ok(logs.some((entry) => entry.event === "host_disk_low" && entry.level === "warn"));

    // 3. Still low on next pass: suppressed (deduped), no duplicate notification or warn spam.
    const warnCountBefore = logs.filter((entry) => entry.level === "warn").length;
    const r2 = runHostDiskPatrol({ opts, stateDir, log, notify, disk: low, now: () => "2026-12-17T03:10:00.000Z" });
    assert.equal(r2.action, "suppressed");
    assert.equal(notified.length, 1, "must not re-notify while still low");
    assert.equal(logs.filter((entry) => entry.level === "warn").length, warnCountBefore, "must not spam warn logs");

    // 4. Recovers above threshold: clears active alert and logs recovery.
    const r3 = runHostDiskPatrol({ opts, stateDir, log, notify, disk: ok, now: () => "2026-12-17T03:15:00.000Z" });
    assert.equal(r3.action, "clear");
    assert.equal(r3.reason, "recovered");
    assert.equal(readDiskAlertState(stateDir).value.active, false);
    assert.equal(readDiskAlertState(stateDir).value.cleared_at, "2026-12-17T03:15:00.000Z");
    assert.ok(logs.some((entry) => entry.event === "host_disk_recovered"));

    // 5. Drops again after recovery: fires a fresh alert.
    const r4 = runHostDiskPatrol({ opts, stateDir, log, notify, disk: low, now: () => "2026-12-17T03:20:00.000Z" });
    assert.equal(r4.action, "alert");
    assert.equal(notified.length, 2);
    assert.equal(readDiskAlertState(stateDir).value.active, true);

    // Host sentinel file is completely untouched.
    assert.equal(readFileSync(sentinelFile, "utf8"), "untouched-data");
  });

  it("retries delivery on the next pass if notify returns false", () => {
    const dir = tempDir();
    const stateDir = join(dir, "loop");
    mkdirSync(stateDir, { recursive: true });
    const opts = { state: join(stateDir, STATE_FILES.supervisor), diskWarnFreeGb: 5, dryRun: false };
    const low = { path: dir, free_bytes: 1 * BYTES_PER_GB, total_bytes: 50 * BYTES_PER_GB };
    const logs = [];
    const log = (line, meta = {}) => logs.push({ line, ...meta });

    let shouldSucceed = false;
    let calls = 0;
    const notify = () => {
      calls += 1;
      return shouldSucceed;
    };

    const first = runHostDiskPatrol({ opts, stateDir, log, notify, disk: low });
    assert.equal(first.action, "alert");
    assert.equal(first.notified, false);
    assert.equal(readDiskAlertState(stateDir).value.active, false, "failed delivery must not suppress retry");

    shouldSucceed = true;
    const second = runHostDiskPatrol({ opts, stateDir, log, notify, disk: low });
    assert.equal(second.action, "alert");
    assert.equal(second.notified, true);
    assert.equal(calls, 2);
    assert.equal(readDiskAlertState(stateDir).value.active, true);
  });

  it("deduplicates log-only alerts cleanly when no --notify command is configured", () => {
    const dir = tempDir();
    const stateDir = join(dir, "loop");
    mkdirSync(stateDir, { recursive: true });
    const opts = { state: join(stateDir, STATE_FILES.supervisor), diskWarnFreeGb: 5, dryRun: false, notify: null };
    const low = { path: dir, free_bytes: 1 * BYTES_PER_GB, total_bytes: 50 * BYTES_PER_GB };
    const logs = [];
    const log = (line, meta = {}) => logs.push({ line, ...meta });

    const r1 = runHostDiskPatrol({ opts, stateDir, log, disk: low });
    assert.equal(r1.action, "alert");
    assert.equal(readDiskAlertState(stateDir).value.active, true);

    const r2 = runHostDiskPatrol({ opts, stateDir, log, disk: low });
    assert.equal(r2.action, "suppressed");
    assert.equal(logs.filter((e) => e.event === "host_disk_low").length, 1);
  });

  it("writes nothing and invokes no notify command in dry-run mode", () => {
    const dir = tempDir();
    const stateDir = join(dir, "loop");
    mkdirSync(stateDir, { recursive: true });
    const opts = { state: join(stateDir, STATE_FILES.supervisor), diskWarnFreeGb: 5, dryRun: true };
    const low = { path: dir, free_bytes: 1 * BYTES_PER_GB, total_bytes: 50 * BYTES_PER_GB };
    let called = false;
    const result = runHostDiskPatrol({
      opts,
      stateDir,
      log: () => {},
      notify: () => {
        called = true;
        return true;
      },
      disk: low,
    });
    assert.equal(result.action, "alert");
    assert.equal(result.dryRun, true);
    assert.equal(called, false);
    assert.equal(existsSync(diskAlertPath(stateDir)), false);
  });

  it("tolerates state-file write errors (such as ENOSPC) without throwing", () => {
    const dir = tempDir();
    // Passing a regular file path as stateDir causes writing `<file>/disk-alert.json` to fail.
    const notADir = join(dir, "file-not-dir");
    writeFileSync(notADir, "occupied", "utf8");
    const opts = { state: join(notADir, STATE_FILES.supervisor), diskWarnFreeGb: 5, dryRun: false };
    const low = { path: dir, free_bytes: 1 * BYTES_PER_GB, total_bytes: 50 * BYTES_PER_GB };
    const logs = [];
    const res = runHostDiskPatrol({
      opts,
      stateDir: notADir,
      log: (line, meta = {}) => logs.push({ line, ...meta }),
      notify: () => true,
      disk: low,
    });
    assert.equal(res.action, "alert");
    assert.ok(logs.some((e) => /could not persist/i.test(e.line)));
  });

  it("integrates into runPatrolOnce and fires even when the board is unreachable due to ENOSPC", async () => {
    const dir = tempDir();
    const stateDir = join(dir, "loop");
    mkdirSync(stateDir, { recursive: true });
    const notifyOut = join(dir, "notify-alerts.jsonl");
    const notifyScript = join(dir, "notify-sink.mjs");
    writeFileSync(
      notifyScript,
      [
        'import { appendFileSync, readFileSync } from "node:fs";',
        'const payload = readFileSync(0, "utf8");',
        `appendFileSync(${JSON.stringify(notifyOut)}, payload + "\\n");`,
      ].join("\n"),
      "utf8",
    );
    const boardScript = join(dir, "board-down.mjs");
    writeFileSync(
      boardScript,
      'process.stdout.write(JSON.stringify({ ok: false, error: { message: "ENOSPC: board unavailable" } }));',
      "utf8",
    );

    const opts = {
      actorKind: "claude",
      agents: ["Developer"],
      home: dir,
      cli: boardScript,
      repo: dir,
      workspace: "shared",
      projectsJson: join(dir, "projects.json"),
      state: join(stateDir, STATE_FILES.supervisor),
      log: join(dir, "supervisor.log"),
      config: join(dir, ".env.claude"),
      patrolLlm: false,
      patrolInterval: 300,
      slaLeader: null,
      slaLastOk: join(stateDir, STATE_FILES.slaLastOk),
      slaLedger: join(stateDir, STATE_FILES.slaLedger),
      slaPeer: null,
      diskWarnFreeGb: 5,
      notify: notifyScript,
      dryRun: false,
    };

    const low = { path: dir, free_bytes: 1.5 * BYTES_PER_GB, total_bytes: 100 * BYTES_PER_GB };
    const ok = { path: dir, free_bytes: 20 * BYTES_PER_GB, total_bytes: 100 * BYTES_PER_GB };

    // Pass 1: board is down, yet low-disk patrol alert still fires once.
    const code1 = await runPatrolOnce(opts, process.env, { disk: low });
    assert.equal(code1, 1, "board failure still exits 1");
    assert.equal(existsSync(notifyOut), true);
    const lines1 = readFileSync(notifyOut, "utf8").trim().split("\n").map((l) => JSON.parse(l));
    assert.equal(lines1.length, 1);
    assert.equal(lines1[0].kind, "host_disk_low");
    assert.equal(lines1[0].read_only, true);
    assert.equal(readDiskAlertState(stateDir).value.active, true);

    // Pass 2: still low -> deduplicated, no second notify call.
    await runPatrolOnce(opts, process.env, { disk: low });
    const lines2 = readFileSync(notifyOut, "utf8").trim().split("\n");
    assert.equal(lines2.length, 1, "second low-disk patrol pass must not duplicate alert");

    // Pass 3: recovered -> alert state cleared.
    await runPatrolOnce(opts, process.env, { disk: ok });
    assert.equal(readDiskAlertState(stateDir).value.active, false);
  });

  it("rejects blank/boolean diskWarnFreeGb (uses default 5 GB) and honors opts.sharedEnv watch path", () => {
    const dir = tempDir();
    const stateDir = join(dir, "loop");
    mkdirSync(stateDir, { recursive: true });
    let sampledPath = null;
    const res = runHostDiskPatrol({
      opts: {
        state: join(stateDir, STATE_FILES.supervisor),
        diskWarnFreeGb: "",
        sharedEnv: { TASKD_DATA_DIR: dir },
        dryRun: true,
      },
      stateDir,
      env: {},
      exists: () => true,
      statfs: (p) => {
        sampledPath = p;
        return { bsize: 4096, blocks: 26_214_400, bavail: 524_288 }; // 2 GiB free
      },
      log: () => {},
    });
    assert.equal(sampledPath, dir);
    assert.equal(res.disk.disk_warn_free_gb, 5);
    assert.equal(res.action, DISK_ALERT_ACTION.ALERT);

    const resBool = runHostDiskPatrol({
      opts: { state: join(stateDir, STATE_FILES.supervisor), diskWarnFreeGb: false, dryRun: true },
      stateDir,
      env: {},
      disk: null,
      log: () => {},
    });
    assert.equal(resBool.disk.disk_warn_free_gb, 5);
    assert.equal(resBool.action, DISK_ALERT_ACTION.UNKNOWN);
  });
});
