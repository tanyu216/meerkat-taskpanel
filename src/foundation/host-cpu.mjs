/**
 * Whole-host CPU usage from `os.cpus()` deltas — the pool's load sensor.
 *
 * `os.cpus()` reports **cumulative** per-core times, so a percentage is always a
 * difference of two readings, never one. This module owns that arithmetic and
 * nothing else: the threshold, the gate and its logging live in the orchestrator
 * (`host-cpu.mjs` holds no policy). A reading that cannot be trusted is `null` —
 * the caller treats unknown as "dispatch", because a broken measurement must
 * never stop the board.
 *
 * The unit is the whole machine, not this process: other work (a container
 * build, an editor) is exactly what the gate is there to notice. Inside a
 * container `os.cpus()` reports the host's cores, not a cgroup quota; that is
 * the recorded limitation, not an accident.
 *
 * Node builtins only.
 */

import { cpus as osCpus } from "node:os";

/** A cumulative reading ready to diff: busy ticks and all ticks. */
const UNKNOWN = null;

/**
 * Sum one `os.cpus()` reading across every core.
 *
 * Busy is `user + nice + sys + irq`; `idle` counts only toward the total, so
 * `busy / total` is the machine's utilisation for the interval. Malformed input
 * (a missing core, a non-numeric or negative counter) is `null`, never a guess.
 *
 * @param {Array<{times?: {user?: number, nice?: number, sys?: number, idle?: number, irq?: number}}>} cpus
 * @returns {{busy: number, total: number} | null}
 */
export function cpuTotals(cpus) {
  if (!Array.isArray(cpus) || cpus.length === 0) return UNKNOWN;
  let busy = 0;
  let total = 0;
  for (const cpu of cpus) {
    const times = cpu?.times;
    if (times === null || typeof times !== "object") return UNKNOWN;
    const counters = [times.user, times.nice, times.sys, times.irq, times.idle];
    if (!counters.every((value) => Number.isFinite(value) && value >= 0)) return UNKNOWN;
    const coreBusy = times.user + times.nice + times.sys + times.irq;
    busy += coreBusy;
    total += coreBusy + times.idle;
  }
  return { busy, total };
}

/**
 * The utilisation percentage between two cumulative readings.
 *
 * `null` when the clock did not advance (zero increment), when a counter went
 * backwards, or when the busy delta cannot fit the total delta — all of which
 * mean the reading cannot be trusted.
 *
 * @param {{busy: number, total: number} | null} prev
 * @param {{busy: number, total: number} | null} curr
 * @returns {number | null} 0..100
 */
export function usagePct(prev, curr) {
  if (prev === null || curr === null) return UNKNOWN;
  if (!Number.isFinite(prev.busy) || !Number.isFinite(prev.total)) return UNKNOWN;
  if (!Number.isFinite(curr.busy) || !Number.isFinite(curr.total)) return UNKNOWN;
  const busyDelta = curr.busy - prev.busy;
  const totalDelta = curr.total - prev.total;
  if (totalDelta <= 0) return UNKNOWN;
  if (busyDelta < 0 || busyDelta > totalDelta) return UNKNOWN;
  return (busyDelta / totalDelta) * 100;
}

/**
 * A rolling sampler over a fixed window.
 *
 * `sample()` keeps the last `windowMs` of readings and diffs the oldest one
 * still inside the window against the newest, so one pass sees a 5 s average
 * rather than the last second. The first call (and any call after the window
 * emptied) has no pair and returns `null`.
 *
 * @param {object} input
 * @param {(() => Array) | Array} [input.cpus] a reading function, or a fixed reading
 * @param {number} input.windowMs how far back a sample may be used
 * @param {() => number} [input.now]
 */
export function createCpuSampler({ cpus = osCpus, windowMs, now = Date.now }) {
  const read = typeof cpus === "function" ? cpus : () => cpus;
  /** @type {Array<{at: number, totals: {busy: number, total: number}}>} */
  let samples = [];
  return {
    /** @returns {number | null} */
    sample() {
      const at = now();
      const totals = cpuTotals(read());
      if (totals === null) return UNKNOWN;
      samples = samples.filter((entry) => at - entry.at <= windowMs);
      samples.push({ at, totals });
      if (samples.length < 2) return UNKNOWN;
      return usagePct(samples[0].totals, samples[samples.length - 1].totals);
    },
  };
}

/**
 * One short-window percentage, for a reader that has no sampler of its own
 * (`taskctl loop --json`). Two readings `ms` apart; `null` when either cannot
 * be read.
 *
 * @param {number} [ms]
 * @param {{cpus?: (() => Array) | Array, sleep?: (ms: number) => Promise<unknown>}} [input]
 * @returns {Promise<number | null>}
 */
export async function sampleCpuPctMs(ms = 200, { cpus = osCpus, sleep } = {}) {
  const read = typeof cpus === "function" ? cpus : () => cpus;
  const first = cpuTotals(read());
  if (first === null) return UNKNOWN;
  const wait = sleep ?? ((delayMs) => new Promise((resolve) => setTimeout(resolve, delayMs)));
  await wait(Math.max(0, ms));
  return usagePct(first, cpuTotals(read()));
}
