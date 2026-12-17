/**
 * 0034 — the loop's clocks, as one contract (process level since ADR 0039).
 *
 * Every value here already existed; what did not exist was a statement that
 * they *relate*. The inequalities below are the statement, so a future edit to
 * one clock that silently breaks its neighbour fails here instead of in
 * production:
 *
 *   * a claim is fresh longer than a worker is expected to pulse (10m < 30m);
 *   * the loop's own pulse fits inside the heartbeat window, whatever the turn
 *     lasts — a turn has no wall-clock bound;
 *   * the continue cadence fits inside a heartbeat window;
 *   * patrol's staleness is the same-holder recovery window;
 *   * a pool heartbeat is stale well after it is written, and a dead row is
 *     found long before the stale-claim fallback;
 *   * a timed opener is a small fraction of the long-turn display threshold,
 *     which is named before any fallback requeues the row.
 *
 * Plus the two `awaiting` exemptions the protocol relies on: patrol never scans
 * an awaiting card, and the sweep never offers it as a stale claim.
 */

import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
  CLAIM_STALE_ANY_MS,
  CLAIM_STALE_SAME_MS,
  CLI_TIMEOUT_MS,
  HEARTBEAT_FRESH_MS,
} from "../../src/foundation/constants.mjs";
import {
  DEFAULT_CONTINUE_SECONDS,
  PATROL_STALE_MS,
  planPatrol,
} from "../../src/foundation/scheduling.mjs";
import {
  DEFAULT_ORPHAN_IDLE_REAP_MS,
  DEFAULT_TURN_IDLE_MS,
  DEFAULT_TURN_TOOL_MS,
  LONG_TURN_VISIBLE_MS,
  OPENER_TIMEOUT_MS,
  POOL_HEARTBEAT_MS,
  POOL_KILL_GRACE_MS,
  POOL_STALE_MS,
  POOL_START_BUDGET_MS,
  POOL_VERDICTS,
  SESSION_DEFAULTS,
  STALE_CLAIM_FALLBACK_MS,
  WATCHDOG_SUSPEND_THRESHOLD_MS,
  WATCHDOG_TICK_MS,
  startKillDeadlineMs,
} from "../../src/foundation/loop-state.mjs";
import * as loopStateModule from "../../src/foundation/loop-state.mjs";
import { REQUEST_TIMEOUT_MS } from "../../src/foundation/transport/http.mjs";
import {
  CARD_HEARTBEAT_MS,
  DEAD_ROW_SCAN_MS,
} from "../../src/orchestrator/session.mjs";

describe("scheduling/time-contract — the process-level clocks relate", () => {
  it("heartbeat < same-holder staleness < any-holder takeover", () => {
    assert.ok(HEARTBEAT_FRESH_MS < CLAIM_STALE_SAME_MS);
    assert.ok(CLAIM_STALE_SAME_MS < CLAIM_STALE_ANY_MS);
  });

  it("has no agent turn bound", () => {
    assert.equal(
      Object.hasOwn(SESSION_DEFAULTS, "turnTimeoutMs"),
      false,
      "a turn runs until its child exits (ADR 0039)",
    );
  });

  it("semantic watchdog budgets relate: opener < idle < tool, tick < suspend threshold", () => {
    assert.equal(DEFAULT_TURN_IDLE_MS, 2 * 60 * 60_000);
    assert.equal(DEFAULT_TURN_TOOL_MS, 4 * 60 * 60_000);
    assert.equal(SESSION_DEFAULTS.turnIdleMs, DEFAULT_TURN_IDLE_MS);
    assert.equal(SESSION_DEFAULTS.turnToolMs, DEFAULT_TURN_TOOL_MS);
    assert.ok(OPENER_TIMEOUT_MS < DEFAULT_TURN_IDLE_MS, "skill opener is far tighter than semantic idle");
    assert.ok(
      DEFAULT_TURN_IDLE_MS < DEFAULT_TURN_TOOL_MS,
      "an in-flight tool call gets a larger independent budget than semantic silence",
    );
    assert.ok(
      WATCHDOG_TICK_MS < WATCHDOG_SUSPEND_THRESHOLD_MS,
      "normal ticks never look like a host suspend jump",
    );
  });

  it("the loop's pulse keeps a turn of any length inside the fresh window", () => {
    assert.equal(CARD_HEARTBEAT_MS, 5 * 60_000);
    assert.ok(CARD_HEARTBEAT_MS < HEARTBEAT_FRESH_MS, "a turn pulse keeps the claim fresh");
    assert.ok(
      2 * CARD_HEARTBEAT_MS <= HEARTBEAT_FRESH_MS,
      "two pulses fit inside one fresh window, so a missed pulse is not a stale claim",
    );
  });

  it("the continue cadence fits inside a heartbeat window", () => {
    assert.ok(DEFAULT_CONTINUE_SECONDS * 1000 <= HEARTBEAT_FRESH_MS);
  });

  it("patrol's staleness is the same-holder recovery window", () => {
    assert.equal(PATROL_STALE_MS, CLAIM_STALE_SAME_MS);
  });

  it("a pool heartbeat is stale well after it is written", () => {
    assert.ok(POOL_STALE_MS > POOL_HEARTBEAT_MS);
    assert.equal(POOL_STALE_MS, 6 * POOL_HEARTBEAT_MS, "90s: six beats, not four");
    assert.ok(POOL_STALE_MS < STALE_CLAIM_FALLBACK_MS, "a stalled pool is found long first");
  });

  it("a dead row is found on its own clock, far inside the pool's heartbeat", () => {
    assert.equal(DEAD_ROW_SCAN_MS, 1000);
    assert.ok(
      DEAD_ROW_SCAN_MS < POOL_STALE_MS,
      "recovery happens before the pool's own heartbeat could go stale",
    );
    assert.ok(DEAD_ROW_SCAN_MS < POOL_HEARTBEAT_MS, "several scans fit inside one heartbeat");
  });

  it("the only kill deadline is one grace past the start budget", () => {
    assert.equal(POOL_KILL_GRACE_MS, 60_000);
    assert.equal(
      startKillDeadlineMs(),
      POOL_START_BUDGET_MS + POOL_KILL_GRACE_MS,
      "the starting phase has its own budget",
    );
    assert.ok(
      POOL_START_BUDGET_MS > POOL_STALE_MS,
      "a starting process is allowed longer than one heartbeat window",
    );
    assert.ok(
      startKillDeadlineMs() < STALE_CLAIM_FALLBACK_MS,
      "a stuck start is stopped before the stale-claim fallback would requeue its rows",
    );
    // A running pool is never killed: there is no heartbeat kill deadline.
    assert.equal(
      Object.hasOwn(loopStateModule, "heartbeatKillDeadlineMs"),
      false,
      "a stalled heartbeat is an `unresponsive` verdict, never a kill (ADR 0039)",
    );
    assert.deepEqual(POOL_VERDICTS, [
      "running",
      "starting",
      "unresponsive",
      "wedged",
      "gone",
    ]);
  });

  it("the opener bound stays far inside the long-turn display threshold", () => {
    assert.equal(OPENER_TIMEOUT_MS, 10 * 60_000);
    assert.ok(OPENER_TIMEOUT_MS < LONG_TURN_VISIBLE_MS, "a timed opener is not a long turn");
    assert.ok(
      LONG_TURN_VISIBLE_MS < STALE_CLAIM_FALLBACK_MS,
      "the doctor names a long turn before the fallback requeues a vanished one",
    );
    assert.ok(
      HEARTBEAT_FRESH_MS < DEFAULT_ORPHAN_IDLE_REAP_MS,
      "orphan-session idle reap threshold sits above one heartbeat fresh window",
    );
    assert.ok(
      DEFAULT_ORPHAN_IDLE_REAP_MS < STALE_CLAIM_FALLBACK_MS,
      "controlled orphan-session reaping acts well before the 2h stale-claim fallback",
    );
  });

  it("the CLI child bound is 60 s, above the CLI's own HTTP bound", () => {
    assert.equal(CLI_TIMEOUT_MS, 60_000);
    assert.ok(CLI_TIMEOUT_MS > REQUEST_TIMEOUT_MS, "the outer bound outlasts the inner one");
  });

  it("patrol never reports an awaiting card as stale — it holds a dormant claim", () => {
    const now = "2026-10-22T12:00:00.000Z";
    const old = "2026-10-22T10:00:00.000Z"; // 2h ago, past every heartbeat window
    const base = { identifier: "PROJ-1", claimed_by_actor: { display_name: "linus" }, heartbeat_at: old };

    assert.deepEqual(planPatrol({ now, tasks: [{ ...base, status: "awaiting" }] }), []);
    const stale = planPatrol({ now, tasks: [{ ...base, status: "in_progress" }] });
    assert.equal(stale.length, 1);
    assert.equal(stale[0].type, "stale");
  });
});
