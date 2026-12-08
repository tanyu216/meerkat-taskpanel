/**
 * Semantic turn watchdog (BM-10 / TP-0583).
 *
 * Replaces wall-clock turn kills with semantic liveness:
 *   - No default wall-clock bound: continuous semantic progress runs indefinitely
 *     (preserves ADR 0039).
 *   - Idle budget (`idleTimeoutMs`): bounds *awake* silence when no tool call is
 *     in flight.
 *   - Tool-in-flight budget (`toolTimeoutMs`): independent larger budget active
 *     whenever at least one tool call is in flight; the idle budget does not
 *     fire during tool execution.
 *   - `TerminalObserved` exemption (`markTerminalObserved()`): once a terminal
 *     turn frame has been observed, the watchdog disarms immediately and never
 *     reclassifies the turn as hung.
 *   - Awake-clock (`awakeclock`): periodic tick-delta sampling excludes gaps
 *     larger than `suspendThresholdMs` so host sleep/suspend never counts as
 *     semantic silence.
 *
 * Node builtins only; no I/O.
 */

import {
  DEFAULT_TURN_IDLE_MS,
  DEFAULT_TURN_TOOL_MS,
  WATCHDOG_SUSPEND_THRESHOLD_MS,
  WATCHDOG_TICK_MS,
} from "../foundation/loop-state.mjs";

/** Normalize a non-negative budget in ms; `<= 0` or invalid disables that leg. */
function normalizeBudget(value, fallback) {
  if (value === undefined) return fallback;
  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : 0;
}

/** Pick a responsive tick cadence for the configured budgets. */
function deriveTickMs(idleTimeoutMs, toolTimeoutMs) {
  const positive = [idleTimeoutMs, toolTimeoutMs].filter((ms) => ms > 0);
  if (positive.length === 0) return WATCHDOG_TICK_MS;
  const smallest = Math.min(...positive);
  return Math.min(WATCHDOG_TICK_MS, Math.max(10, Math.floor(smallest / 4)));
}

/**
 * Format the watchdog timeout string so it remains recognizable by
 * `classifyTurnError` (`FAILURE_REASON.TURN_TIMEOUT`) while naming the active
 * budget leg (`idle` vs `tool`).
 *
 * @param {"idle"|"tool"} kind
 * @param {number} budgetMs
 * @returns {string}
 */
export function formatWatchdogTimeoutError(kind, budgetMs) {
  return `turn timed out after ${budgetMs}ms (${kind} watchdog)`;
}

/**
 * Create one per-turn semantic watchdog instance.
 *
 * @param {{
 *   idleTimeoutMs?: number,
 *   toolTimeoutMs?: number,
 *   tickMs?: number,
 *   suspendThresholdMs?: number,
 *   now?: () => number,
 *   setIntervalFn?: (fn: () => void, ms: number) => unknown,
 *   clearIntervalFn?: (handle: unknown) => void,
 *   onTimeout?: (info: {
 *     kind: "idle"|"tool",
 *     budgetMs: number,
 *     awakeSilentMs: number,
 *     suspendedMs: number,
 *     inFlightCount: number,
 *     error: string,
 *   }) => void,
 * }} [options]
 */
export function createTurnWatchdog(options = {}) {
  const idleTimeoutMs = normalizeBudget(options.idleTimeoutMs, DEFAULT_TURN_IDLE_MS);
  const toolTimeoutMs = normalizeBudget(options.toolTimeoutMs, DEFAULT_TURN_TOOL_MS);
  const tickMs =
    Number.isFinite(Number(options.tickMs)) && Number(options.tickMs) > 0
      ? Number(options.tickMs)
      : deriveTickMs(idleTimeoutMs, toolTimeoutMs);
  const suspendThresholdMs =
    options.suspendThresholdMs === undefined
      ? WATCHDOG_SUSPEND_THRESHOLD_MS
      : Math.max(0, Number(options.suspendThresholdMs) || 0);
  const now = typeof options.now === "function" ? options.now : Date.now;
  const setIntervalFn =
    typeof options.setIntervalFn === "function" ? options.setIntervalFn : globalThis.setInterval;
  const clearIntervalFn =
    typeof options.clearIntervalFn === "function"
      ? options.clearIntervalFn
      : globalThis.clearInterval;
  const onTimeout = typeof options.onTimeout === "function" ? options.onTimeout : null;

  const inFlightTools = new Set();
  let anonymousTools = 0;
  let lastSampleMs = now();
  let awakeSilentMs = 0;
  let suspendedMs = 0;
  let timer = null;
  let started = false;
  let stopped = false;
  let fired = false;
  let terminalObserved = false;

  const inFlightCount = () => inFlightTools.size + anonymousTools;

  const activeBudget = () => {
    if (inFlightCount() > 0) {
      return { kind: "tool", budgetMs: toolTimeoutMs };
    }
    return { kind: "idle", budgetMs: idleTimeoutMs };
  };

  const disarm = () => {
    if (timer !== null) {
      clearIntervalFn(timer);
      timer = null;
    }
  };

  const sample = () => {
    const current = now();
    const delta = current - lastSampleMs;
    lastSampleMs = current;
    if (!Number.isFinite(delta) || delta <= 0) return;
    if (suspendThresholdMs > 0 && delta > suspendThresholdMs) {
      // Host sleep/suspend gap: exclude from semantic silence.
      suspendedMs += delta;
      return;
    }
    awakeSilentMs += delta;
  };

  const tick = () => {
    const { kind, budgetMs } = activeBudget();
    if (terminalObserved) {
      return {
        fired: false,
        exempt: true,
        kind,
        budgetMs,
        awakeSilentMs,
        suspendedMs,
        inFlightCount: inFlightCount(),
      };
    }
    if (stopped || fired) {
      return {
        fired,
        exempt: false,
        kind,
        budgetMs,
        awakeSilentMs,
        suspendedMs,
        inFlightCount: inFlightCount(),
      };
    }
    sample();
    const currentBudget = activeBudget();
    if (currentBudget.budgetMs > 0 && awakeSilentMs >= currentBudget.budgetMs) {
      fired = true;
      disarm();
      const info = {
        kind: currentBudget.kind,
        budgetMs: currentBudget.budgetMs,
        awakeSilentMs,
        suspendedMs,
        inFlightCount: inFlightCount(),
        error: formatWatchdogTimeoutError(currentBudget.kind, currentBudget.budgetMs),
      };
      onTimeout?.(info);
      return { fired: true, exempt: false, ...info };
    }
    return {
      fired: false,
      exempt: false,
      kind: currentBudget.kind,
      budgetMs: currentBudget.budgetMs,
      awakeSilentMs,
      suspendedMs,
      inFlightCount: inFlightCount(),
    };
  };

  return {
    start() {
      if (started || stopped || fired || terminalObserved) return;
      started = true;
      lastSampleMs = now();
      if (idleTimeoutMs > 0 || toolTimeoutMs > 0) {
        timer = setIntervalFn(tick, tickMs);
      }
    },
    stop() {
      stopped = true;
      disarm();
    },
    recordActivity() {
      if (stopped || fired || terminalObserved) return;
      sample();
      awakeSilentMs = 0;
    },
    toolStart(id) {
      if (stopped || fired || terminalObserved) return;
      sample();
      if (typeof id === "string" && id !== "") {
        inFlightTools.add(id);
      } else {
        anonymousTools += 1;
      }
      awakeSilentMs = 0;
    },
    toolEnd(id) {
      if (stopped || fired || terminalObserved) return;
      sample();
      if (typeof id === "string" && id !== "") {
        inFlightTools.delete(id);
      } else if (anonymousTools > 0) {
        anonymousTools -= 1;
      }
      awakeSilentMs = 0;
    },
    markTerminalObserved() {
      terminalObserved = true;
      disarm();
    },
    tick,
    snapshot() {
      const { kind, budgetMs } = activeBudget();
      return {
        active: started && !stopped && !fired && !terminalObserved,
        fired,
        terminalObserved,
        inFlightCount: inFlightCount(),
        activeBudgetKind: kind,
        activeBudgetMs: budgetMs,
        awakeSilentMs,
        suspendedMs,
      };
    },
  };
}
