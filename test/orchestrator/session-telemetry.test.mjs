import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { SESSION_STATUS, TURN_OUTCOME } from "../../src/foundation/board-vocabulary.mjs";
import {
  advanceUsageSession,
  blankTelemetry,
  createSessionTelemetry,
  nativeSessionMeta,
  telemetryForBoard,
} from "../../src/orchestrator/session-telemetry.mjs";

describe("orchestrator/session-telemetry — pure usage & board projection", () => {
  it("resets token/cost counters on native usage_session switch while preserving roleSkill", () => {
    let clock = 1_700_000_000_000;
    const now = () => clock;
    const t0 = blankTelemetry();
    t0.roleSkill = "meerkat-worker";
    t0.roleSkillSource = "user";
    t0.tokensInput = 500;
    t0.costUsd = 0.05;

    // First session id attaches in place without resetting.
    const same = advanceUsageSession(t0, "native-1", now);
    assert.equal(same, t0);
    assert.equal(same.usageSession, "native-1");
    assert.equal(same.tokensInput, 500);

    // Same session id is a no-op.
    assert.equal(advanceUsageSession(same, "native-1", now), same);

    // Switching native session id resets counters but preserves roleSkill.
    clock += 5_000;
    const next = advanceUsageSession(same, "native-2", now);
    assert.notEqual(next, same);
    assert.equal(next.usageSession, "native-2");
    assert.equal(next.tokensInput, null);
    assert.equal(next.costUsd, null);
    assert.equal(next.roleSkill, "meerkat-worker");
    assert.equal(next.roleSkillSource, "user");
    assert.equal(next.startedAt, new Date(clock).toISOString());
  });

  it("folds cumulative and per-message usage events, ignores cumulative all-zero crashes, and projects for board", () => {
    let persisted = 0;
    const tracker = createSessionTelemetry({
      opts: { actorKind: "claude", home: "/tmp/home" },
      stateDir: "/tmp/state",
      sessions: new Map(),
      now: () => 1_700_000_000_000,
      log: () => {},
      persistState: () => {
        persisted += 1;
      },
    });
    const entry = {
      role: "worker",
      cwd: "/tmp/worktree",
      handle: { sessionId: "sess-1" },
      worker: { card: "TP-1", branch: "lane/TP-1", telemetry: blankTelemetry() },
    };

    // Per-message readings add up.
    assert.equal(
      tracker.applyUsageEvent(entry, {
        sessionId: "sess-1",
        cumulative: false,
        tokens: { input: 100, output: 40 },
        costUsd: 0.01,
        models: ["claude-sonnet"],
      }),
      true,
    );
    assert.equal(
      tracker.applyUsageEvent(entry, {
        sessionId: "sess-1",
        cumulative: false,
        tokens: { input: 50, output: 10 },
        costUsd: 0.02,
        models: ["claude-sonnet", "claude-haiku"],
      }),
      true,
    );
    assert.equal(persisted, 2);

    // Cumulative all-zero reading is ignored (crash / pre-resume zeroed snapshot).
    assert.equal(
      tracker.applyUsageEvent(entry, {
        sessionId: "sess-1",
        cumulative: true,
        tokens: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
        costUsd: 0,
      }),
      false,
    );

    const projected = telemetryForBoard(entry.worker.telemetry);
    assert.equal(projected.usageSession, "sess-1");
    assert.equal(projected.tokensInput, 150);
    assert.equal(projected.tokensOutput, 50);
    assert.equal(Math.round(projected.costUsd * 1000) / 1000, 0.03);
    assert.deepEqual(projected.models, ["claude-sonnet", "claude-haiku"]);
    assert.equal(projected.tokensCacheRead, undefined);

    const meta = nativeSessionMeta(entry, "sess-1");
    assert.deepEqual(meta, {
      cwd: "/tmp/worktree",
      branch: "lane/TP-1",
      native_session_id: "sess-1",
    });
  });

  it("deduplicates skill observations and projects them into board telemetry", () => {
    const tracker = createSessionTelemetry({
      opts: { actorKind: "claude", home: "/tmp/home" },
      stateDir: "/tmp/state",
      sessions: new Map(),
      now: () => 1_700_000_000_000,
      log: () => {},
      persistState: () => {},
    });
    const entry = {
      role: "worker",
      cwd: "/tmp/worktree",
      handle: { sessionId: "sess-1" },
      worker: { card: "TP-2", telemetry: blankTelemetry() },
    };

    assert.equal(
      tracker.recordSkillEvidence(entry, { source: "skill-tool", name: "tdd", via: "main" }),
      true,
    );
    assert.equal(
      tracker.recordSkillEvidence(entry, { source: "skill-tool", name: "tdd", via: "main" }),
      true,
    );
    const projected = telemetryForBoard(entry.worker.telemetry);
    assert.equal(projected.skills.length, 1);
    assert.equal(projected.skills[0].name, "tdd");
    assert.equal(projected.skills[0].invocations, 2);
  });

  it("folds settle analytics into closeBoardSession meta while leaving lifecycle closes meta-free (TP-0611)", () => {
    const closes = [];
    const tracker = createSessionTelemetry({
      opts: { actorKind: "claude", home: "/tmp/home" },
      stateDir: "/tmp/state",
      sessions: new Map(),
      boardSession: {
        close: (payload) => {
          closes.push(payload);
          return { ok: true };
        },
      },
      now: () => 1_700_000_000_000,
      log: () => {},
      persistState: () => {},
    });
    const entry = {
      actorKind: "claude",
      role: "worker",
      boardSession: { seg: "worker", status: SESSION_STATUS.RUNNING },
      worker: {
        card: "TP-3",
        agent: "Linus",
        agentRole: "Linus",
        telemetry: { ...blankTelemetry(), lastTurnMs: 1200, tokensInput: 400, tokensOutput: 50, costUsd: 0.02 },
      },
    };
    const analytics = tracker.settleAnalytics(entry, TURN_OUTCOME.COMPLETED);
    tracker.closeBoardSession(entry, SESSION_STATUS.CLOSED, analytics);
    assert.equal(closes.length, 1);
    assert.deepEqual(closes[0].meta, {
      role: "Linus",
      duration_ms: 1200,
      tokens_in: 400,
      tokens_out: 50,
      cost_usd: 0.02,
      outcome: "completed",
    });

    entry.boardSession.status = SESSION_STATUS.RUNNING;
    tracker.closeBoardSession(entry, SESSION_STATUS.CLOSED);
    assert.equal(closes.length, 2);
    assert.equal(closes[1].meta, undefined, "a lifecycle close carries no settle analytics");
  });

  it("throttles in-flight usage & active_ms syncs and settles without double-counting (TP-0666)", async () => {
    let clock = 1_700_000_000_000;
    const now = () => clock;
    let persisted = 0;
    const boardCalls = [];
    const boardSession = {
      register: (input) => {
        boardCalls.push({ op: "register", input });
        return { ok: true };
      },
      annotate: (input) => {
        boardCalls.push({ op: "annotate", input });
        return { ok: true };
      },
      annotateAsync: async (input) => {
        boardCalls.push({ op: "annotateAsync", input });
        return { ok: true };
      },
      close: (input) => {
        boardCalls.push({ op: "close", input });
        return { ok: true };
      },
    };
    const tracker = createSessionTelemetry({
      opts: { actorKind: "antigravity", home: "/tmp/home", telemetrySyncMs: 10_000 },
      stateDir: "/tmp/state",
      sessions: new Map(),
      boardSession,
      now,
      log: () => {},
      persistState: () => {
        persisted += 1;
      },
    });
    const entry = {
      key: "worker:TP-666:r1",
      role: "worker",
      actorKind: "antigravity",
      cwd: "/tmp/worktree",
      handle: { sessionId: "agy-1", pid: 1234 },
      worker: { card: "TP-666", agent: "Linus", telemetry: blankTelemetry() },
    };

    tracker.registerBoardSession(entry, { card: "TP-666", round: 1 });
    tracker.beginTurnTelemetry(entry, clock);

    // Burst of 5 streaming usage events inside the 10 s throttle window: zero disk/board writes.
    for (let i = 1; i <= 5; i += 1) {
      clock += 1_000;
      tracker.applyUsageEvent(entry, {
        sessionId: "agy-1",
        cumulative: true,
        tokens: { input: i * 100, output: i * 20 },
        costUsd: i * 0.01,
        tokenSource: "runtime-report",
      });
    }
    assert.equal(persisted, 0, "streaming usage burst inside throttle window must not write disk");
    assert.equal(
      boardCalls.filter((c) => c.op === "annotateAsync").length,
      0,
      "streaming usage burst inside throttle window must not spam board session",
    );
    assert.equal(entry.worker.telemetry.tokensInput, 500, "in-memory accumulator keeps latest reading");

    // Advance past throttle interval: next usage flushes both disk and board with live activeMs.
    clock += 5_000; // total elapsed = 10_000 ms
    tracker.applyUsageEvent(entry, {
      sessionId: "agy-1",
      cumulative: true,
      tokens: { input: 800, output: 150 },
      costUsd: 0.08,
      tokenSource: "runtime-report",
    });
    await tracker.drainBoardSessionSync(entry);
    assert.equal(persisted, 1);
    const syncs1 = boardCalls.filter((c) => c.op === "annotateAsync");
    assert.equal(syncs1.length, 1);
    assert.equal(syncs1[0].input.telemetry.activeMs, 10_000);
    assert.equal(syncs1[0].input.telemetry.turns, 0, "in-flight turn does not increment turns early");
    assert.equal(syncs1[0].input.telemetry.tokensInput, 800);
    assert.equal(syncs1[0].input.telemetry.tokensOutput, 150);

    // Heartbeat-style duration sampling at 25 s does not double-count previous 10 s.
    clock += 15_000; // total elapsed = 25_000 ms
    assert.equal(tracker.sampleActiveTurnDuration(entry), true);
    assert.equal(entry.worker.telemetry.activeMs, 25_000);

    // Periodic sync at 25 s pushes updated activeMs to board.
    tracker.syncLiveTurnTelemetry(entry);
    await tracker.drainBoardSessionSync(entry);
    const syncs2 = boardCalls.filter((c) => c.op === "annotateAsync");
    assert.equal(syncs2.length, 2);
    assert.equal(syncs2[1].input.telemetry.activeMs, 25_000);

    // Turn finishes at 30 s: final activeMs is exactly 30_000 (no double count!), turns === 1.
    clock += 5_000; // total elapsed = 30_000 ms
    assert.equal(tracker.finishTurnTelemetry(entry, 30_000), true);
    assert.equal(entry.worker.telemetry.activeMs, 30_000);
    assert.equal(entry.worker.telemetry.lastTurnMs, 30_000);
    assert.equal(entry.worker.telemetry.turns, 1);

    // Turn 2 on the same conversation continues from 30_000 without losing or doubling Turn 1.
    clock += 2_000;
    const turn2Start = clock;
    tracker.beginTurnTelemetry(entry, turn2Start);
    clock += 12_000;
    tracker.sampleActiveTurnDuration(entry);
    assert.equal(entry.worker.telemetry.activeMs, 42_000);
    clock += 8_000;
    tracker.finishTurnTelemetry(entry, 20_000);
    assert.equal(entry.worker.telemetry.activeMs, 50_000);
    assert.equal(entry.worker.telemetry.lastTurnMs, 20_000);
    assert.equal(entry.worker.telemetry.turns, 2);
  });

  it("resets active_ms baseline cleanly on mid-turn conversation switch and drains async sync before close", async () => {
    let clock = 1_700_000_000_000;
    const now = () => clock;
    const events = [];
    let releaseSync;
    const syncHeld = new Promise((resolve) => {
      releaseSync = resolve;
    });
    const boardSession = {
      register: () => ({ ok: true }),
      annotate: () => ({ ok: true }),
      annotateAsync: async () => {
        events.push("sync-start");
        await syncHeld;
        events.push("sync-end");
        return { ok: true };
      },
      close: (input) => {
        events.push(`close:${input.telemetry.activeMs}`);
        return { ok: true };
      },
    };
    const tracker = createSessionTelemetry({
      opts: { actorKind: "antigravity", home: "/tmp/home", telemetrySyncMs: 5_000 },
      stateDir: "/tmp/state",
      sessions: new Map(),
      boardSession,
      now,
      log: () => {},
      persistState: () => {},
    });
    const entry = {
      key: "worker:TP-666:r1",
      role: "worker",
      actorKind: "antigravity",
      cwd: "/tmp/worktree",
      handle: { sessionId: "sid-old", pid: 1234 },
      worker: { card: "TP-666", agent: "Linus", telemetry: blankTelemetry() },
    };
    entry.worker.telemetry.usageSession = "sid-old";
    entry.worker.telemetry.activeMs = 60_000;

    tracker.registerBoardSession(entry, { card: "TP-666", round: 1 });
    tracker.beginTurnTelemetry(entry, clock);

    // Mid-turn conversation switch to sid-new at +10s.
    clock += 10_000;
    entry.handle.sessionId = "sid-new";
    entry.worker.telemetry = advanceUsageSession(entry.worker.telemetry, "sid-new", now);
    clock += 6_000;
    tracker.syncLiveTurnTelemetry(entry);

    // Drain waits for the in-flight async sync before close runs.
    const draining = tracker.drainBoardSessionSync(entry).then(() => {
      tracker.closeBoardSession(entry, "closed");
    });
    await new Promise((r) => setTimeout(r, 15));
    assert.deepEqual(events, ["sync-start"], "close must wait for in-flight async sync");
    releaseSync();
    await draining;
    assert.deepEqual(events, ["sync-start", "sync-end", "close:6000"]);
    assert.equal(entry.worker.telemetry.activeMs, 6_000, "new conversation did not inherit old 60 s activeMs");
  });
});
