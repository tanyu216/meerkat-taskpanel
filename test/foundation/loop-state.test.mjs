/**
 * The loop's state-file vocabulary and pool defaults — the names the
 * orchestrator writes and the installer's status probe reads.
 */

import assert from "node:assert/strict";
import { join } from "node:path";
import test, { describe, it } from "node:test";

import { processStartToken } from "../../src/foundation/daemon-state.mjs";
import {
  BLOCKED_REASONS,
} from "../../src/core/domain/enums.mjs";
import {
  CPU_SAMPLE_WINDOW_MS,
  DEFAULT_CPU_PAUSE_PCT,
  DEFAULT_DISK_PAUSE_FREE_GB,
  DEFAULT_DISK_RESUME_FREE_GB,
  DEFAULT_DISK_WARN_FREE_GB,
  DEFAULT_MODEL_SYNC_MS,
  DEFAULT_NO_DELIVERY_RESUME,
  DEFAULT_TURN_IDLE_MS,
  DEFAULT_TURN_TOOL_MS,
  DISPATCH_REJECT_REASON,
  DISPATCH_REJECT_REASONS,
  LIVE_STATUSES,
  LONG_TURN_VISIBLE_MS,
  OPENER_TIMEOUT_MS,
  PLATFORM_WATCH_DEBOUNCE_MS,
  PLATFORM_WATCH_INTERVAL_MS,
  POOL_HEARTBEAT_MS,
  POOL_KILL_GRACE_MS,
  POOL_STALE_MS,
  POOL_START_BUDGET_MS,
  POOL_VERDICTS,
  QUEUE_FILES,
  QUEUE_STATUSES,
  SESSION_DEFAULTS,
  SESSION_LOCK_FILE,
  STALE_CLAIM_FALLBACK_MS,
  STATE_FILES,
  WATCHDOG_SUSPEND_THRESHOLD_MS,
  WATCHDOG_TICK_MS,
  poolVerdict,
  startKillDeadlineMs,
  statePathsForDir,
  wedgeKillAction,
} from "../../src/foundation/loop-state.mjs";

const NOW = Date.parse("2026-01-01T00:00:00.000Z");
const ago = (ms) => new Date(NOW - ms).toISOString();
const LIVE = { poolPid: 4242, isAlive: (pid) => pid === 4242, now: () => NOW };

describe("loop-state — the loop's state vocabulary", () => {
  it("names the state siblings under one directory", () => {
    assert.deepEqual(statePathsForDir("/state"), {
      continueState: join("/state", "continue.state.json"),
      slaLedger: join("/state", "sla-ledger.json"),
      workflowLedger: join("/state", "workflow-ledger.json"),
      slaLastOk: join("/state", "loop-patrol-last-ok.json"),
      deferrals: join("/state", "deferrals.json"),
      poolWedge: join("/state", "pool-wedge.json"),
      health: join("/state", "supervisor.health.json"),
      boardHealth: join("/state", "board-health.json"),
      // TP-0826 — host-disk low-watermark alert dedup/recovery state.
      diskAlert: join("/state", "disk-alert.json"),
      // TP-0828 — cross-process disk low-water hysteresis gate marker.
      diskGate: join("/state", "disk-gate.json"),
      // TP-0125 — the cross-process interrupt channel is a directory.
      interrupts: join("/state", "interrupts"),
      // Resident session pool state file.
      sessions: join("/state", "sessions.state.json"),
      // TP-0175 — a landing blocked on a dirty project checkout.
      landingHolds: join("/state", "landing-holds.json"),
      // TP-0392 — the stall watchdog's notification ledger.
      stallNotified: join("/state", "stall-notified.json"),
      // TP-0829 — per-card orphan-session recovery counters and trail.
      orphanRecoveries: join("/state", "orphan-recoveries.json"),
      // TP-0862 — per-card bounded agent_no_delivery auto-recovery ledger.
      noDeliveryRecoveries: join("/state", "no-delivery-recoveries.json"),
    });
    assert.equal(STATE_FILES.deferrals, "deferrals.json");
    assert.equal(STATE_FILES.landingHolds, "landing-holds.json");
    assert.equal(STATE_FILES.stallNotified, "stall-notified.json");
    assert.equal(STATE_FILES.poolWedge, "pool-wedge.json");
    assert.equal(STATE_FILES.health, "supervisor.health.json");
    assert.equal(STATE_FILES.boardHealth, "board-health.json");
    assert.equal(STATE_FILES.diskAlert, "disk-alert.json");
    assert.equal(STATE_FILES.diskGate, "disk-gate.json");
    assert.equal(STATE_FILES.interrupts, "interrupts");
  });

  it("pins the queue, liveness and session constants", () => {
    assert.deepEqual(QUEUE_FILES, {
      cards: "cards.queue.json",
      ledger: "subagents.state.json",
      sessions: "sessions.state.json",
      workspaces: "workspaces.json",
    });
    assert.deepEqual(LIVE_STATUSES, ["spawned", "running", "reattaching"]);
    assert.equal(SESSION_LOCK_FILE, "session.lock");
    assert.equal(STATE_FILES.runLock, "run.lock");
    assert.equal(POOL_HEARTBEAT_MS, 15_000);
    // Six beats: four is too tight under load and turns a busy pool into one
    // that reads "gone" to a second reader.
    assert.equal(POOL_STALE_MS, 6 * POOL_HEARTBEAT_MS);
    assert.equal(POOL_STALE_MS, 90_000);
    assert.equal(POOL_START_BUDGET_MS, 5 * 60_000);
    assert.equal(OPENER_TIMEOUT_MS, 10 * 60_000);
    assert.equal(POOL_KILL_GRACE_MS, 60_000);
    // The two fallbacks a bound-free turn leaves behind.
    assert.equal(LONG_TURN_VISIBLE_MS, 60 * 60_000);
    assert.equal(STALE_CLAIM_FALLBACK_MS, 2 * 60 * 60_000);
    assert.deepEqual(POOL_VERDICTS, [
      "running",
      "starting",
      "unresponsive",
      "wedged",
      "gone",
    ]);
    // The host CPU gate: a 5 s window and 90 % — the window absorbs spikes, and
    // there is deliberately no hysteresis band.
    assert.equal(CPU_SAMPLE_WINDOW_MS, 5_000);
    assert.equal(DEFAULT_CPU_PAUSE_PCT, 90);
    assert.equal(DEFAULT_DISK_WARN_FREE_GB, 5);
    // The host disk low-water hysteresis gate: pause < 2 GB, resume >= 4 GB.
    assert.equal(DEFAULT_DISK_PAUSE_FREE_GB, 2);
    assert.equal(DEFAULT_DISK_RESUME_FREE_GB, 4);
    // BM-10 semantic turn watchdog: default no wall clock; 2 h idle, 4 h tool-in-flight.
    assert.equal(DEFAULT_TURN_IDLE_MS, 2 * 60 * 60 * 1000);
    assert.equal(DEFAULT_TURN_TOOL_MS, 4 * 60 * 60 * 1000);
    assert.equal(WATCHDOG_TICK_MS, 5_000);
    assert.equal(WATCHDOG_SUSPEND_THRESHOLD_MS, 30_000);
    // TP-0837 real-time platform/config watch and slow-path model sync defaults.
    assert.equal(DEFAULT_MODEL_SYNC_MS, 120_000);
    assert.equal(DEFAULT_NO_DELIVERY_RESUME, 1);
    assert.equal(PLATFORM_WATCH_INTERVAL_MS, 1_500);
    assert.equal(PLATFORM_WATCH_DEBOUNCE_MS, 400);
    assert.deepEqual(SESSION_DEFAULTS, {
      maxConcurrency: 8,
      projectConcurrency: 8,
      poolMax: 8,
      projectIdleMs: 30 * 60 * 1000,
      sessionMaxAgeMs: 24 * 60 * 60 * 1000,
      pollMs: 1000,
      cpuPausePct: 90,
      diskPauseFreeGb: 2,
      diskResumeFreeGb: 4,
      turnIdleMs: DEFAULT_TURN_IDLE_MS,
      turnToolMs: DEFAULT_TURN_TOOL_MS,
      orphanIdleReapMs: 30 * 60 * 1000,
      maxOrphanRecoveries: 2,
      noDeliveryResume: DEFAULT_NO_DELIVERY_RESUME,
      modelSyncMs: DEFAULT_MODEL_SYNC_MS,
    });
  });
});

describe("loop-state — one liveness verdict", () => {
  it("is gone when there is no pid, the pid is dead, or its start token differs", (t) => {
    assert.deepEqual(
      { verdict: poolVerdict({ ...LIVE, poolPid: null }).verdict, live: poolVerdict({ ...LIVE, poolPid: null }).live },
      { verdict: "gone", live: false },
    );
    assert.equal(poolVerdict({ ...LIVE, isAlive: () => false }).verdict, "gone");
    // A live pid whose start token is not the one recorded is a reused pid.
    if (processStartToken(process.pid) === null) {
      t.skip("this platform cannot report a start token; pid-only liveness is the rule");
      return;
    }
    const reused = poolVerdict({
      poolPid: process.pid,
      poolPidStart: "not-this-process",
      isAlive: () => true,
      now: () => NOW,
    });
    assert.equal(reused.verdict, "gone", "a token mismatch is a dead pool, not a live one");
  });

  it("is starting inside the start budget and wedged past it", () => {
    const starting = poolVerdict({
      ...LIVE,
      phase: "starting",
      startStartedAt: ago(1_000),
      heartbeatAt: null,
    });
    assert.equal(starting.verdict, "starting");
    assert.equal(starting.live, true, "a starting pool is a live pool");
    // An older file may carry the phase without the timestamp; it is still
    // within an unknown budget, so it is starting (never a guessed wedged).
    assert.equal(poolVerdict({ ...LIVE, phase: "starting", startStartedAt: null }).verdict, "starting");

    const wedged = poolVerdict({
      ...LIVE,
      phase: "starting",
      startStartedAt: ago(POOL_START_BUDGET_MS + 1),
    });
    assert.equal(wedged.verdict, "wedged");
    assert.equal(wedged.live, true);
  });

  it("is running while the heartbeat is fresh and unresponsive past the stale window", () => {
    const running = poolVerdict({
      ...LIVE,
      phase: "running",
      heartbeatAt: ago(1_000),
    });
    assert.equal(running.verdict, "running");
    assert.equal(running.live, true);

    const stale = poolVerdict({
      ...LIVE,
      phase: "running",
      heartbeatAt: ago(POOL_STALE_MS + 1),
    });
    assert.equal(stale.verdict, "unresponsive");
    assert.equal(stale.live, true, "liveness never depends on heartbeat freshness");
    const unwritten = poolVerdict({ ...LIVE, phase: "running", heartbeatAt: null });
    assert.equal(unwritten.verdict, "unresponsive");
    assert.match(unwritten.reason, /no heartbeat/);
  });

  it("keeps live and the five-state vocabulary in one relation", () => {
    const samples = [
      poolVerdict({ ...LIVE, poolPid: null }),
      poolVerdict({ ...LIVE, isAlive: () => false }),
      poolVerdict({ ...LIVE, phase: "starting", startStartedAt: ago(1_000) }),
      poolVerdict({ ...LIVE, phase: "starting", startStartedAt: ago(POOL_START_BUDGET_MS + 1) }),
      poolVerdict({ ...LIVE, phase: "running", heartbeatAt: ago(POOL_STALE_MS + 1) }),
      poolVerdict({ ...LIVE, phase: "running", heartbeatAt: ago(1_000) }),
    ];
    for (const sample of samples) {
      assert.ok(POOL_VERDICTS.includes(sample.verdict), `unexpected verdict ${sample.verdict}`);
      assert.equal(sample.live, sample.verdict !== "gone", `${sample.verdict} live relation`);
    }
    assert.deepEqual(new Set(samples.map((sample) => sample.verdict)), new Set(POOL_VERDICTS));
  });

  it("never treats the age of the last successful tick as a liveness fact", () => {
    // There is no turn bound; the old `lastTickOkAt` is display-only.
    const running = poolVerdict({
      ...LIVE,
      phase: "running",
      heartbeatAt: ago(1_000),
      lastTickOkAt: ago(6 * 60 * 60 * 1_000),
    });
    assert.equal(running.verdict, "running");
  });
});

describe("loop-state — the ping's one kill decision", () => {
  const pool = (extra = {}) => ({
    poolPid: 4242,
    poolPidStart: "token-1",
    isAlive: (pid) => pid === 4242,
    now: () => NOW,
    ...extra,
  });
  const identity = { poolPid: 4242, poolPidStart: "token-1" };

  it("does nothing while the start is inside its budget", () => {
    const starting = wedgeKillAction(
      pool({ phase: "starting", startStartedAt: ago(POOL_START_BUDGET_MS - 1) }),
    );
    assert.equal(starting.action, "none");
    assert.match(starting.reason, /inside/);
  });

  it("never kills a running pool, however stale its heartbeat", () => {
    // The card's frozen rule: a stalled heartbeat is an `unresponsive` verdict —
    // shown, never acted on. There is no heartbeat kill phase.
    const stale = pool({ phase: "running", heartbeatAt: ago(200_000) });
    assert.equal(poolVerdict(stale).verdict, "unresponsive");
    const decision = wedgeKillAction(stale);
    assert.equal(decision.action, "none");
    assert.equal(decision.phase, null);
    assert.match(decision.reason, /not starting/);
    assert.equal(decision.marker, null, "no marker ever records a running wedge");

    const ancient = wedgeKillAction(
      pool({ phase: "running", heartbeatAt: ago(6 * 60 * 60 * 1_000) }),
    );
    assert.equal(ancient.action, "none");
  });

  it("waits the 60 s grace after the start budget", () => {
    // At the budget the poolVerdict is already "wedged", but the ping may not
    // act until the grace has passed.
    const starting = wedgeKillAction(
      pool({ phase: "starting", startStartedAt: ago(POOL_START_BUDGET_MS + 1) }),
    );
    assert.equal(starting.action, "none");
    assert.match(starting.reason, /grace/);
  });

  it("asks for SIGTERM once the start is past its budget plus 60 s", () => {
    const starting = wedgeKillAction(
      pool({ phase: "starting", startStartedAt: ago(startKillDeadlineMs() + 1) }),
    );
    assert.equal(starting.action, "sigterm");
    assert.equal(starting.phase, "starting");
    assert.equal(starting.poolPid, 4242);
    assert.equal(starting.deadlineMs, startKillDeadlineMs());
    assert.equal(starting.marker.wedgedKillAt, new Date(NOW).toISOString());
    assert.deepEqual(
      { poolPid: starting.marker.poolPid, poolPidStart: starting.marker.poolPidStart },
      identity,
    );
  });

  it("never treats lastTickOkAt's age as a kill signal", () => {
    const fastFailing = wedgeKillAction(
      pool({
        phase: "running",
        lastTickOkAt: ago(6 * 60 * 60 * 1_000),
        heartbeatAt: ago(0),
      }),
    );
    assert.equal(fastFailing.action, "none", "a fast-failing tick is degraded, not wedged");
    assert.match(fastFailing.reason, /not starting/);
  });

  it("does nothing for a gone pool or a start whose age cannot be proven", () => {
    assert.equal(
      wedgeKillAction(pool({ phase: "starting", startStartedAt: ago(10_000), isAlive: () => false })).action,
      "none",
    );
    assert.equal(wedgeKillAction(pool({ phase: "starting", startStartedAt: null })).action, "none");
    assert.equal(
      wedgeKillAction(pool({ phase: "starting", startStartedAt: "not-a-time" })).action,
      "none",
    );
    // A different start token is a reused pid: never the pool this marker names.
    // Use this process's pid so a real token is readable and can mismatch.
    if (processStartToken(process.pid) !== null) {
      const reused = wedgeKillAction({
        poolPid: process.pid,
        poolPidStart: "not-this-process",
        isAlive: () => true,
        now: () => NOW,
        phase: "starting",
        startStartedAt: ago(startKillDeadlineMs() + 1),
      });
      assert.equal(reused.action, "none");
      assert.match(reused.reason, /gone/);
    }
  });

  it("SIGKILLs a surviving start on a later ping, then acts no more; a new pool is a new wedge", () => {
    // One wedge has one start timestamp; later pings only advance the clock.
    const startStartedAt = ago(startKillDeadlineMs() + 1);
    const fired = wedgeKillAction(pool({ phase: "starting", startStartedAt }));
    assert.equal(fired.action, "sigterm");

    const samePing = wedgeKillAction(
      pool({ phase: "starting", startStartedAt, marker: fired.marker }),
    );
    assert.equal(samePing.action, "none", "one action per ping cadence, not two");

    const later = wedgeKillAction(
      pool({ phase: "starting", startStartedAt, now: () => NOW + 60_000, marker: fired.marker }),
    );
    assert.equal(later.action, "sigkill");
    assert.equal(later.marker.wedgedKillAt, fired.marker.wedgedKillAt);
    assert.equal(later.marker.wedgedSigkillAt, new Date(NOW + 60_000).toISOString());

    const afterKill = wedgeKillAction(
      pool({ phase: "starting", startStartedAt, now: () => NOW + 120_000, marker: later.marker }),
    );
    assert.equal(afterKill.action, "none");
    assert.match(afterKill.reason, /already killed/);

    // A restarted pool has a new start token: the old marker never applies.
    // Use a PID above Linux's pid_max so /proc/<pid>/stat never collides with a live test worker.
    const restarted = wedgeKillAction({
      poolPid: 999_995_252,
      poolPidStart: "token-2",
      isAlive: (pid) => pid === 999_995_252,
      now: () => NOW,
      phase: "starting",
      startStartedAt,
      marker: later.marker,
    });
    assert.equal(restarted.action, "sigterm");
    assert.equal(restarted.marker.poolPid, 999_995_252);
  });
});

describe("loop-state — dispatch reject reasons (TP-0601)", () => {
  it("is a frozen vocabulary whose values are unique SCREAMING_SNAKE words", () => {
    assert.equal(Object.isFrozen(DISPATCH_REJECT_REASON), true);
    const values = Object.values(DISPATCH_REJECT_REASON);
    assert.equal(values.length, 24, "admission, dispatch, session recovery and gating, one face");
    assert.equal(new Set(values).size, values.length, "one spelling per reason");
    for (const value of values) {
      assert.match(value, /^[A-Z][A-Z0-9_]*$/, `${value} is a SCREAMING_SNAKE word`);
    }
    assert.deepEqual(DISPATCH_REJECT_REASONS, values, "the array derives from the object");
  });

  it("keeps the historical admission and dispatch spellings the ledger already carries", () => {
    // In-flight ledgers on user machines hold these strings; `deferralHoldBound`
    // keys the tighter dispatch bound on `DISPATCH_FAILED`. A rename would flip
    // held-streak bounds on state the previous build wrote.
    for (const member of [
      "ADMISSION_NO_PROJECT",
      "ADMISSION_CONCURRENCY_CAP",
      "ADMISSION_BRIEF_WATCH_FAILED",
      "ADMISSION_CARD_TERMINAL",
      "ADMISSION_FAILED",
      "DISPATCH_FAILED",
      "REASSIGN_FAILED",
      "CLAIM_RELEASE_FAILED",
      "WORKER_SESSION_UNRESTORABLE",
      "REVIEW_SESSION_UNRESTORABLE",
      "STALE_CLAIM_EXHAUSTED",
      "ORPHAN_RECOVERY_EXHAUSTED",
      "WORKER_NO_DELIVERY",
    ]) {
      assert.ok(
        Object.values(DISPATCH_REJECT_REASON).includes(member),
        `${member} keeps its spelling`,
      );
    }
  });

  it("carries the two admission folds and the nine gating codes", () => {
    for (const member of [
      "ADMISSION_PROJECT_DIR",
      "ADMISSION_WORKSPACE",
      "CLAIM_IDENTITY_MISSING",
      "REVIEW_UNASSIGNED",
      "ASSIGNEE_HUMAN",
      "ASSIGNEE_WRONG_LANE",
      "HOLDER_ONLY_WINDOW",
      "REVIEWER_ROLE_MISSING",
      "ROLE_NOT_INSTALLED",
      "ROLE_NO_PLATFORM",
      "ASSIGNMENT_MISMATCH",
    ]) {
      assert.ok(
        Object.values(DISPATCH_REJECT_REASON).includes(member),
        `${member} is a member`,
      );
    }
  });

  it("is disjoint from the board's vocabularies — a reject reason is not a blocked reason", () => {
    for (const value of Object.values(DISPATCH_REJECT_REASON)) {
      assert.equal(BLOCKED_REASONS.includes(value), false, `${value} is not a blocked_reason`);
      assert.equal(QUEUE_STATUSES.includes(value), false, `${value} is not a queue status`);
    }
  });
});
