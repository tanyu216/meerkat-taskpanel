/**
 * Unit tests for the BM-10 semantic turn watchdog (`src/orchestrator/turn-watchdog.mjs`).
 *
 * Exercises deterministic awake-clock progression, host-suspend gap exclusion,
 * tool-aware dual budgets (idle vs tool-in-flight), concurrent tool calls,
 * `TerminalObserved` exemption, zero-budget opt-out, and exact-once firing.
 */

import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
  DEFAULT_TURN_IDLE_MS,
  DEFAULT_TURN_TOOL_MS,
  WATCHDOG_SUSPEND_THRESHOLD_MS,
} from "../../src/foundation/loop-state.mjs";
import {
  createTurnWatchdog,
  formatWatchdogTimeoutError,
} from "../../src/orchestrator/turn-watchdog.mjs";
import { classifyTurnError, FAILURE_REASON } from "../../src/orchestrator/turn-errors.mjs";

function makeFakeTimers(initialMs = 1_000_000) {
  let currentMs = initialMs;
  let nextHandle = 1;
  const intervals = new Map();

  return {
    now: () => currentMs,
    setIntervalFn(fn, ms) {
      const id = nextHandle++;
      intervals.set(id, { fn, ms });
      return id;
    },
    clearIntervalFn(id) {
      intervals.delete(id);
    },
    get activeTimerCount() {
      return intervals.size;
    },
    /** Advance clock in regular `stepMs` increments, running every registered interval. */
    advance(totalMs, stepMs = 1_000) {
      let remaining = totalMs;
      while (remaining > 0) {
        const step = Math.min(remaining, stepMs);
        currentMs += step;
        remaining -= step;
        for (const entry of [...intervals.values()]) entry.fn();
      }
    },
    /** Simulate host suspend/sleep: jump wall clock in a single step, then wake and tick once. */
    suspendJump(jumpMs) {
      currentMs += jumpMs;
      for (const entry of [...intervals.values()]) entry.fn();
    },
  };
}

describe("turn-watchdog — BM-10 semantic watchdog state machine", () => {
  it("has no wall-clock limit: continuous semantic progress outlives both idle and tool budgets", () => {
    const clock = makeFakeTimers();
    const fired = [];
    const wd = createTurnWatchdog({
      idleTimeoutMs: 10_000,
      toolTimeoutMs: 30_000,
      tickMs: 1_000,
      now: clock.now,
      setIntervalFn: clock.setIntervalFn,
      clearIntervalFn: clock.clearIntervalFn,
      onTimeout: (info) => fired.push(info),
    });
    wd.start();

    // Run for 120s (12x idle, 4x tool) with semantic progress every 5s.
    for (let i = 0; i < 24; i += 1) {
      clock.advance(5_000, 1_000);
      wd.recordActivity("assistant");
    }

    assert.equal(fired.length, 0, "steady semantic progress never times out");
    assert.equal(wd.snapshot().fired, false);
    assert.equal(wd.snapshot().awakeSilentMs, 0);
    wd.stop();
    assert.equal(clock.activeTimerCount, 0);
  });

  it("converges a true hang once awake silence reaches idleTimeoutMs", () => {
    const clock = makeFakeTimers();
    const fired = [];
    const wd = createTurnWatchdog({
      idleTimeoutMs: 10_000,
      toolTimeoutMs: 40_000,
      tickMs: 1_000,
      now: clock.now,
      setIntervalFn: clock.setIntervalFn,
      clearIntervalFn: clock.clearIntervalFn,
      onTimeout: (info) => fired.push(info),
    });
    wd.start();

    clock.advance(9_000, 1_000);
    assert.equal(fired.length, 0, "inside idle budget");

    clock.advance(1_000, 1_000);
    assert.equal(fired.length, 1, "fires exactly at idle budget");
    assert.equal(fired[0].kind, "idle");
    assert.equal(fired[0].budgetMs, 10_000);
    assert.equal(fired[0].awakeSilentMs, 10_000);
    assert.equal(classifyTurnError(fired[0].error), FAILURE_REASON.TURN_TIMEOUT);
    assert.equal(clock.activeTimerCount, 0, "timer cleared on fire");

    // Subsequent ticks are exact-once no-ops.
    clock.advance(30_000, 1_000);
    assert.equal(fired.length, 1);
  });

  it("does not enforce idle budget while a tool call is in flight (tool-aware), and enforces toolTimeoutMs", () => {
    const clock = makeFakeTimers();
    const fired = [];
    const wd = createTurnWatchdog({
      idleTimeoutMs: 10_000,
      toolTimeoutMs: 35_000,
      tickMs: 1_000,
      now: clock.now,
      setIntervalFn: clock.setIntervalFn,
      clearIntervalFn: clock.clearIntervalFn,
      onTimeout: (info) => fired.push(info),
    });
    wd.start();

    clock.advance(5_000, 1_000);
    wd.toolStart("call-1", "Bash");
    assert.equal(wd.snapshot().inFlightCount, 1);
    assert.equal(wd.snapshot().activeBudgetMs, 35_000);

    // Silence for 30s — 3x the idle budget — must NOT fire while tool is in flight.
    clock.advance(30_000, 1_000);
    assert.equal(fired.length, 0, "idle budget is suppressed while tool is in flight");

    // Completing the tool resets silence and returns to the idle budget.
    wd.toolEnd("call-1");
    assert.equal(wd.snapshot().inFlightCount, 0);
    assert.equal(wd.snapshot().activeBudgetMs, 10_000);
    assert.equal(wd.snapshot().awakeSilentMs, 0);

    // Silence of 9s after toolEnd stays alive; 10s converges on idle.
    clock.advance(9_000, 1_000);
    assert.equal(fired.length, 0);
    clock.advance(1_000, 1_000);
    assert.equal(fired.length, 1);
    assert.equal(fired[0].kind, "idle");
  });

  it("converges a hung tool after toolTimeoutMs and stays tool-aware across concurrent tool calls", () => {
    const clock = makeFakeTimers();
    const fired = [];
    const wd = createTurnWatchdog({
      idleTimeoutMs: 10_000,
      toolTimeoutMs: 25_000,
      tickMs: 1_000,
      now: clock.now,
      setIntervalFn: clock.setIntervalFn,
      clearIntervalFn: clock.clearIntervalFn,
      onTimeout: (info) => fired.push(info),
    });
    wd.start();

    wd.toolStart("t-1", "Bash");
    wd.toolStart("t-2", "Read");
    assert.equal(wd.snapshot().inFlightCount, 2);

    // Ending one tool leaves t-2 in flight: idle budget still does not apply.
    clock.advance(5_000, 1_000);
    wd.toolEnd("t-1");
    assert.equal(wd.snapshot().inFlightCount, 1);

    clock.advance(20_000, 1_000);
    assert.equal(fired.length, 0, "past idle (10s), still inside tool budget (25s)");

    clock.advance(5_000, 1_000);
    assert.equal(fired.length, 1, "hung tool converges at toolTimeoutMs");
    assert.equal(fired[0].kind, "tool");
    assert.equal(fired[0].budgetMs, 25_000);
    assert.equal(classifyTurnError(fired[0].error), FAILURE_REASON.TURN_TIMEOUT);
  });

  it("exempts the turn from hang detection once TerminalObserved is latched", () => {
    const clock = makeFakeTimers();
    const fired = [];
    const wd = createTurnWatchdog({
      idleTimeoutMs: 10_000,
      toolTimeoutMs: 20_000,
      tickMs: 1_000,
      now: clock.now,
      setIntervalFn: clock.setIntervalFn,
      clearIntervalFn: clock.clearIntervalFn,
      onTimeout: (info) => fired.push(info),
    });
    wd.start();

    clock.advance(8_000, 1_000);
    wd.markTerminalObserved();
    assert.equal(wd.snapshot().terminalObserved, true);
    assert.equal(clock.activeTimerCount, 0, "timer disarmed immediately on TerminalObserved");

    // Advancing far past both budgets and calling tick() manually must never fire hang.
    clock.advance(100_000, 1_000);
    const res = wd.tick();
    assert.equal(res.fired, false);
    assert.equal(res.exempt, true);
    assert.equal(fired.length, 0, "TerminalObserved prevents any hang reclassification");
  });

  it("excludes host suspend/sleep gaps via awake-clock while still converging real post-wake hangs", () => {
    const clock = makeFakeTimers();
    const fired = [];
    const wd = createTurnWatchdog({
      idleTimeoutMs: DEFAULT_TURN_IDLE_MS,
      toolTimeoutMs: DEFAULT_TURN_TOOL_MS,
      tickMs: 5_000,
      suspendThresholdMs: WATCHDOG_SUSPEND_THRESHOLD_MS,
      now: clock.now,
      setIntervalFn: clock.setIntervalFn,
      clearIntervalFn: clock.clearIntervalFn,
      onTimeout: (info) => fired.push(info),
    });
    wd.start();

    // 1 hour of real awake silence.
    clock.advance(60 * 60_000, 5_000);
    assert.equal(fired.length, 0);
    assert.equal(wd.snapshot().awakeSilentMs, 60 * 60_000);

    // Host sleeps for 5 hours (> suspendThresholdMs): must NOT trigger idle watchdog.
    clock.suspendJump(5 * 60 * 60_000);
    assert.equal(fired.length, 0, "host sleep gap is excluded from awake silence");
    assert.equal(wd.snapshot().awakeSilentMs, 60 * 60_000);
    assert.equal(wd.snapshot().suspendedMs, 5 * 60 * 60_000);

    // Another 59 minutes awake -> still under 2 h.
    clock.advance(59 * 60_000, 5_000);
    assert.equal(fired.length, 0);

    // Final 1 minute of real awake silence hits 2 h and converges.
    clock.advance(60_000, 5_000);
    assert.equal(fired.length, 1);
    assert.equal(fired[0].kind, "idle");
    assert.equal(fired[0].budgetMs, DEFAULT_TURN_IDLE_MS);
    assert.equal(fired[0].suspendedMs, 5 * 60 * 60_000);
  });

  it("supports disabling idle and/or tool budgets with 0 and handles unknown toolEnd / clock rewind safely", () => {
    const clock = makeFakeTimers();
    const fired = [];
    const wd = createTurnWatchdog({
      idleTimeoutMs: 0,
      toolTimeoutMs: 0,
      now: clock.now,
      setIntervalFn: clock.setIntervalFn,
      clearIntervalFn: clock.clearIntervalFn,
      onTimeout: (info) => fired.push(info),
    });
    wd.start();
    assert.equal(clock.activeTimerCount, 0, "both budgets 0 arms no timer");
    wd.toolEnd("nonexistent");
    assert.equal(wd.snapshot().inFlightCount, 0);
    clock.advance(100_000, 5_000);
    assert.equal(fired.length, 0);

    // Idle disabled (0), tool enabled: idle silence never fires, hung tool fires.
    const toolOnlyFired = [];
    const toolOnly = createTurnWatchdog({
      idleTimeoutMs: 0,
      toolTimeoutMs: 10_000,
      tickMs: 1_000,
      now: clock.now,
      setIntervalFn: clock.setIntervalFn,
      clearIntervalFn: clock.clearIntervalFn,
      onTimeout: (info) => toolOnlyFired.push(info),
    });
    toolOnly.start();
    clock.advance(50_000, 1_000);
    assert.equal(toolOnlyFired.length, 0, "idle=0 never fires with no tool in flight");
    toolOnly.toolStart("slow-tool", "Bash");
    clock.advance(10_000, 1_000);
    assert.equal(toolOnlyFired.length, 1);
    assert.equal(toolOnlyFired[0].kind, "tool");
    assert.equal(
      formatWatchdogTimeoutError("tool", 10_000),
      "turn timed out after 10000ms (tool watchdog)",
    );
  });

  it("handles anonymous tools, default tick derivation, post-stop ticks, and backward clock skew", () => {
    let current = 10_000;
    const fired = [];
    const wd = createTurnWatchdog({
      idleTimeoutMs: 400,
      toolTimeoutMs: 1_000,
      now: () => current,
      setIntervalFn: () => 1,
      clearIntervalFn: () => {},
      onTimeout: (info) => fired.push(info),
    });
    wd.start();
    wd.start(); // idempotent

    // Anonymous tool start/end (null id) switches budget cleanly.
    wd.toolStart(null);
    assert.equal(wd.snapshot().inFlightCount, 1);
    assert.equal(wd.snapshot().activeBudgetKind, "tool");
    wd.toolEnd(null);
    assert.equal(wd.snapshot().inFlightCount, 0);
    assert.equal(wd.snapshot().activeBudgetKind, "idle");
    wd.toolEnd(null); // clamped at 0
    assert.equal(wd.snapshot().inFlightCount, 0);

    // Backward clock skew is ignored without corrupting awake silence.
    current += 200;
    wd.tick();
    assert.equal(wd.snapshot().awakeSilentMs, 200);
    current -= 50;
    wd.tick();
    assert.equal(wd.snapshot().awakeSilentMs, 200);

    // Stopping disarms and makes later ticks/events no-ops.
    wd.stop();
    current += 10_000;
    assert.equal(wd.tick().fired, false);
    wd.recordActivity("late");
    wd.toolStart("late-1");
    wd.toolEnd("late-1");
    assert.equal(fired.length, 0);
  });
});
