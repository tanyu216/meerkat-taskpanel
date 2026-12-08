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
});
