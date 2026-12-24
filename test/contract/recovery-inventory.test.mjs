/**
 * The recovery inventory: every bounded cycle has one exported constant.
 *
 * A hand-kept list, on purpose. It does not parse prose; it fails when a bound
 * that `docs/scheduling.md` promises changes value without this table changing
 * with it. A new bound is not blocked by this test — only a changed one is.
 *
 * Run with: node --test
 */

import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
  DEFAULT_REWORK_MAX_ROUNDS,
  EVOLUTION_MAX_ROUNDS_CAP,
  EVOLUTION_MAX_ROUNDS_DEFAULT,
  EVOLUTION_SLICE_ROUNDS_DEFAULT,
  EVOLUTION_SLICE_ROUNDS_MAX,
} from "../../src/foundation/constants.mjs";
import {
  DEFAULT_MAX_NO_DELIVERY_RECOVERIES,
  DEFAULT_MAX_ORPHAN_RECOVERIES,
  DEFAULT_ORPHAN_IDLE_REAP_MS,
  DEFAULT_TURN_IDLE_MS,
  DEFAULT_TURN_TOOL_MS,
  LONG_TURN_VISIBLE_MS,
  MAX_ORPHAN_RECOVERIES_CAP,
  NO_DELIVERY_RECOVERY_BACKOFF_MS,
  SESSION_DEFAULTS,
  STALE_CLAIM_FALLBACK_MS,
} from "../../src/foundation/loop-state.mjs";
import { DEFAULT_MAX_CONCURRENCY } from "../../src/foundation/scheduling.mjs";
import { BOOT_BACKOFF_MS, BOOT_FAILURE_THRESHOLD } from "../../src/orchestrator/boot-health.mjs";
import {
  DEFERRAL_HOLD,
  DEFERRAL_HOLD_DISPATCH,
  DEFERRAL_THRESHOLD,
} from "../../src/orchestrator/deferrals.mjs";
import {
  DEFAULT_CARD_MAX_ATTEMPTS,
  DEFAULT_RECOVERY_MAX,
} from "../../src/orchestrator/queue.mjs";
import { DEAD_ROW_SCAN_MS, DIRECTOR_MAX_ATTEMPTS } from "../../src/orchestrator/session.mjs";
import { DEFAULT_REVIEW_REOPEN_MAX } from "../../src/core/domain/workflow.mjs";

describe("recovery inventory", () => {
  it("pins every bounded cycle to one exported constant", () => {
    // Card handoffs and their two independent counters: a delivery attempt and
    // a crash recovery (a clean-exit transient spends the latter).
    assert.equal(DEFAULT_CARD_MAX_ATTEMPTS, 3);
    assert.equal(DEFAULT_RECOVERY_MAX, 3);
    // A dead worker is found on its own clock, not at the stale-claim fallback.
    assert.equal(DEAD_ROW_SCAN_MS, 1_000);
    // A turn has no wall-clock bound; these two are the fallback and the
    // display threshold that replace it.
    assert.equal(STALE_CLAIM_FALLBACK_MS, 2 * 60 * 60_000);
    assert.equal(LONG_TURN_VISIBLE_MS, 60 * 60_000);

    // The deferral ladder: alert at 3, hold at 5, dispatch holds at 3.
    assert.equal(DEFERRAL_THRESHOLD, 3);
    assert.equal(DEFERRAL_HOLD, 5);
    assert.equal(DEFERRAL_HOLD_DISPATCH, 3);

    // The director lane has a tighter bound than a worker handoff.
    assert.equal(DIRECTOR_MAX_ATTEMPTS, 2);

    // Review reopen and rework rounds are board-workflow bounds.
    assert.equal(DEFAULT_REVIEW_REOPEN_MAX, 2);
    assert.equal(DEFAULT_REWORK_MAX_ROUNDS, 4);

    // The evolution container has exactly two numbers: a checkpoint cadence
    // and the one safety budget. There is deliberately no card-count, batch or
    // wall-clock bound here (§6.3): process liveness belongs to the supervisor.
    assert.equal(EVOLUTION_SLICE_ROUNDS_DEFAULT, 12);
    assert.equal(EVOLUTION_SLICE_ROUNDS_MAX, 12);
    assert.equal(EVOLUTION_MAX_ROUNDS_DEFAULT, 12);
    assert.equal(EVOLUTION_MAX_ROUNDS_CAP, 64);

    // Boot health and the resident pool's own defaults (no wall-clock turn bound;
    // BM-10 semantic watchdog budgets: 2 h idle, 4 h tool-in-flight).
    assert.equal(BOOT_FAILURE_THRESHOLD, 3);
    assert.deepEqual(BOOT_BACKOFF_MS, [5_000, 15_000, 60_000, 300_000]);
    assert.equal(Object.hasOwn(SESSION_DEFAULTS, "turnTimeoutMs"), false);
    assert.equal(DEFAULT_TURN_IDLE_MS, 2 * 60 * 60_000);
    assert.equal(DEFAULT_TURN_TOOL_MS, 4 * 60 * 60_000);
    assert.equal(SESSION_DEFAULTS.turnIdleMs, DEFAULT_TURN_IDLE_MS);
    assert.equal(SESSION_DEFAULTS.turnToolMs, DEFAULT_TURN_TOOL_MS);
    // Controlled orphan-session auto-reap & per-card recovery cap (TP-0829).
    assert.equal(DEFAULT_ORPHAN_IDLE_REAP_MS, 30 * 60_000);
    assert.equal(DEFAULT_MAX_ORPHAN_RECOVERIES, 2);
    assert.equal(MAX_ORPHAN_RECOVERIES_CAP, 10);
    assert.equal(SESSION_DEFAULTS.orphanIdleReapMs, DEFAULT_ORPHAN_IDLE_REAP_MS);
    assert.equal(SESSION_DEFAULTS.maxOrphanRecoveries, DEFAULT_MAX_ORPHAN_RECOVERIES);
    // Bounded cross-session auto-recovery on agent_no_delivery (TP-0862).
    assert.equal(DEFAULT_MAX_NO_DELIVERY_RECOVERIES, 2);
    assert.deepEqual(NO_DELIVERY_RECOVERY_BACKOFF_MS, [60_000, 180_000]);

    // The fleet's card-session cap (`docs/scheduling.md` § Capacity); the
    // resident pool's own fallback stays in step with it.
    assert.equal(DEFAULT_MAX_CONCURRENCY, 8);
    assert.equal(SESSION_DEFAULTS.maxConcurrency, 8);
    assert.equal(SESSION_DEFAULTS.projectConcurrency, 8);
  });
});
