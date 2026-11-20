/**
 * The loop's state-file vocabulary and pool defaults — the names the
 * orchestrator writes and the installer's status probe reads.
 */

import assert from "node:assert/strict";
import { join } from "node:path";
import test, { describe, it } from "node:test";

import { processStartToken } from "../../src/foundation/daemon-state.mjs";
import {
  CPU_SAMPLE_WINDOW_MS,
  DEFAULT_CPU_PAUSE_PCT,
  LIVE_STATUSES,
  LONG_TURN_VISIBLE_MS,
  OPENER_TIMEOUT_MS,
  POOL_HEARTBEAT_MS,
  POOL_KILL_GRACE_MS,
  POOL_STALE_MS,
  POOL_START_BUDGET_MS,
  POOL_VERDICTS,
  QUEUE_FILES,
  SESSION_DEFAULTS,
  SESSION_LOCK_FILE,
  STALE_CLAIM_FALLBACK_MS,
  STATE_FILES,
  heartbeatKillDeadlineMs,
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
      // TP-0125 — the cross-process interrupt channel is a directory.
      interrupts: join("/state", "interrupts"),
      // TP-0175 — a landing blocked on a dirty project checkout.
      landingHolds: join("/state", "landing-holds.json"),
    });
    assert.equal(STATE_FILES.deferrals, "deferrals.json");
    assert.equal(STATE_FILES.landingHolds, "landing-holds.json");
    assert.equal(STATE_FILES.poolWedge, "pool-wedge.json");
    assert.equal(STATE_FILES.health, "supervisor.health.json");
    assert.equal(STATE_FILES.boardHealth, "board-health.json");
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
    assert.deepEqual(SESSION_DEFAULTS, {
      maxConcurrency: 8,
      projectConcurrency: 8,
      poolMax: 8,
      projectIdleMs: 30 * 60 * 1000,
      sessionMaxAgeMs: 24 * 60 * 60 * 1000,
      pollMs: 1000,
      cpuPausePct: 90,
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
    heartbeatAt: ago(heartbeatKillDeadlineMs() + 1_000),
    ...extra,
  });
  const identity = { poolPid: 4242, poolPidStart: "token-1" };

  it("does nothing while a phase is inside its deadline", () => {
    const starting = wedgeKillAction(
      pool({ phase: "starting", startStartedAt: ago(POOL_START_BUDGET_MS - 1) }),
    );
    assert.equal(starting.action, "none");
    assert.match(starting.reason, /inside/);

    const beating = wedgeKillAction(
      pool({ phase: "running", heartbeatAt: ago(POOL_STALE_MS - 1) }),
    );
    assert.equal(beating.action, "none");
    assert.match(beating.reason, /inside/);
  });

  it("waits the 60 s grace after the phase deadline", () => {
    // At the poolVerdict threshold the pool is already "wedged"/"unresponsive",
    // but the ping may not act until the grace has passed.
    const starting = wedgeKillAction(
      pool({ phase: "starting", startStartedAt: ago(POOL_START_BUDGET_MS + 1) }),
    );
    assert.equal(starting.action, "none");
    assert.match(starting.reason, /grace/);

    const stalled = wedgeKillAction(
      pool({ phase: "running", heartbeatAt: ago(heartbeatKillDeadlineMs() - 1) }),
    );
    assert.equal(stalled.action, "none");
    assert.match(stalled.reason, /grace/);
  });

  it("asks for SIGTERM once a phase is past its deadline plus 60 s", () => {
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

    const stalled = wedgeKillAction(
      pool({ phase: "running", heartbeatAt: ago(heartbeatKillDeadlineMs() + 1) }),
    );
    assert.equal(stalled.action, "sigterm");
    assert.equal(stalled.phase, "heartbeat");
    assert.equal(stalled.deadlineMs, heartbeatKillDeadlineMs());
    assert.equal(stalled.ageMs, heartbeatKillDeadlineMs() + 1);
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
    assert.match(fastFailing.reason, /inside/);
  });

  it("does nothing for a gone pool or a phase whose age cannot be proven", () => {
    assert.equal(
      wedgeKillAction(pool({ phase: "running", heartbeatAt: ago(10_000), isAlive: () => false })).action,
      "none",
    );
    assert.equal(wedgeKillAction(pool({ phase: "starting", startStartedAt: null })).action, "none");
    assert.equal(wedgeKillAction(pool({ phase: "running", heartbeatAt: null })).action, "none");
    assert.equal(wedgeKillAction(pool({ phase: "running", heartbeatAt: "not-a-time" })).action, "none");
    // A different start token is a reused pid: never the pool this marker names.
    // Use this process's pid so a real token is readable and can mismatch.
    if (processStartToken(process.pid) !== null) {
      const reused = wedgeKillAction({
        poolPid: process.pid,
        poolPidStart: "not-this-process",
        isAlive: () => true,
        now: () => NOW,
        phase: "running",
        heartbeatAt: ago(heartbeatKillDeadlineMs() + 1),
      });
      assert.equal(reused.action, "none");
      assert.match(reused.reason, /gone/);
    }
  });

  it("SIGKILLs on a later ping, then acts no more; a new pool is a new wedge", () => {
    // One wedge has one heartbeat timestamp; later pings only advance the clock.
    const heartbeatAt = ago(heartbeatKillDeadlineMs() + 1);
    const fired = wedgeKillAction(pool({ phase: "running", heartbeatAt }));
    assert.equal(fired.action, "sigterm");

    const samePing = wedgeKillAction(pool({ phase: "running", heartbeatAt, marker: fired.marker }));
    assert.equal(samePing.action, "none", "one action per ping cadence, not two");

    const later = wedgeKillAction(
      pool({ phase: "running", heartbeatAt, now: () => NOW + 60_000, marker: fired.marker }),
    );
    assert.equal(later.action, "sigkill");
    assert.equal(later.marker.wedgedSigkillAt, new Date(NOW + 60_000).toISOString());

    const afterKill = wedgeKillAction(
      pool({ phase: "running", heartbeatAt, now: () => NOW + 120_000, marker: later.marker }),
    );
    assert.equal(afterKill.action, "none");
    assert.match(afterKill.reason, /already killed/);

    // A restarted pool has a new start token: the old marker never applies.
    const restarted = wedgeKillAction({
      poolPid: 5252,
      poolPidStart: "token-2",
      isAlive: (pid) => pid === 5252,
      now: () => NOW,
      phase: "running",
      heartbeatAt,
      marker: later.marker,
    });
    assert.equal(restarted.action, "sigterm");
    assert.equal(restarted.marker.poolPid, 5252);
  });

  it("acts once per wedge in the starting phase too", () => {
    // The kill-once rule is per phase, not per tick: a pool stuck starting has
    // the same one SIGTERM, then one SIGKILL, then silence.
    const startStartedAt = ago(startKillDeadlineMs() + 1);
    const fired = wedgeKillAction(pool({ phase: "starting", startStartedAt }));
    assert.equal(fired.action, "sigterm");
    assert.equal(fired.phase, "starting");

    const samePing = wedgeKillAction(
      pool({ phase: "starting", startStartedAt, marker: fired.marker }),
    );
    assert.equal(samePing.action, "none", "one action per ping cadence, not two");

    const later = wedgeKillAction(
      pool({ phase: "starting", startStartedAt, now: () => NOW + 60_000, marker: fired.marker }),
    );
    assert.equal(later.action, "sigkill");
    assert.equal(later.marker.wedgedKillAt, fired.marker.wedgedKillAt);

    const afterKill = wedgeKillAction(
      pool({ phase: "starting", startStartedAt, now: () => NOW + 120_000, marker: later.marker }),
    );
    assert.equal(afterKill.action, "none");
    assert.match(afterKill.reason, /already killed/);
  });
});
