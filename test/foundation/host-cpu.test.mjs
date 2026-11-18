/**
 * The host CPU sampler — whole-machine usage from `os.cpus()` deltas.
 *
 * The pool's gate asks one question: is the machine saturated? `os.cpus()`
 * reports cumulative per-core times, so usage is a difference of two readings,
 * never a single one. These tests inject the readings: the container's own load
 * is not the subject, and an unknown reading must always open the gate.
 *
 * Run with: node --test
 */

import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
  cpuTotals,
  createCpuSampler,
  sampleCpuPctMs,
  usagePct,
} from "../../src/foundation/host-cpu.mjs";

/** One core's cumulative times, shaped like an `os.cpus()` entry. */
function core({ user = 0, nice = 0, sys = 0, irq = 0, idle = 0 } = {}) {
  return { model: "test", speed: 1000, times: { user, nice, sys, idle, irq } };
}

describe("host-cpu — cpuTotals", () => {
  it("sums busy (user+nice+sys+irq) and total (busy+idle) across every core", () => {
    assert.deepEqual(
      cpuTotals([core({ user: 10, nice: 1, sys: 5, irq: 2, idle: 82 }), core({ user: 20, idle: 80 })]),
      { busy: 38, total: 200 },
    );
  });

  it("is null when the reading is missing or malformed", () => {
    assert.equal(cpuTotals([]), null);
    assert.equal(cpuTotals(null), null);
    assert.equal(cpuTotals(undefined), null);
    assert.equal(cpuTotals([{ times: { user: "1" } }]), null);
    assert.equal(cpuTotals([core(), {}]), null);
    assert.equal(cpuTotals([core({ idle: -1 })]), null);
  });
});

describe("host-cpu — usagePct", () => {
  it("reports 0% when only idle time accrued and 100% when every tick was busy", () => {
    assert.equal(usagePct({ busy: 100, total: 100 }, { busy: 100, total: 200 }), 0);
    assert.equal(usagePct({ busy: 100, total: 100 }, { busy: 200, total: 200 }), 100);
  });

  it("is null for a zero increment or unreadable data", () => {
    assert.equal(usagePct({ busy: 100, total: 100 }, { busy: 100, total: 100 }), null);
    assert.equal(usagePct({ busy: 100, total: 200 }, { busy: 90, total: 300 }), null);
    assert.equal(usagePct(null, { busy: 1, total: 2 }), null);
    assert.equal(usagePct({ busy: 0, total: 0 }, { busy: Number.NaN, total: 2 }), null);
    assert.equal(usagePct({ busy: 0, total: 0 }, { busy: 900, total: 100 }), null);
  });
});

describe("host-cpu — createCpuSampler", () => {
  it("returns null on the first sample: an unknown reading opens the gate", () => {
    const sampler = createCpuSampler({
      cpus: () => [core()],
      windowMs: 5000,
      now: () => 0,
    });
    assert.equal(sampler.sample(), null);
  });

  it("diffs the oldest sample in the window against the newest", () => {
    let clock = 0;
    let index = 0;
    // Cumulative totals: 0 → 100 → 200 → 300. The second reading is 30% busy;
    // the third (arrived at t=2000) is 20% against the oldest sample and only
    // 10% against the previous one, so 20 pins "oldest, not previous".
    const readings = [
      [core({ user: 0, idle: 0 })],
      [core({ user: 30, idle: 70 })],
      [core({ user: 40, idle: 160 })],
      [core({ user: 90, idle: 210 })],
    ];
    const sampler = createCpuSampler({
      cpus: () => readings[Math.min(index++, readings.length - 1)],
      windowMs: 5000,
      now: () => clock,
    });

    assert.equal(sampler.sample(), null);
    clock = 1000;
    assert.equal(sampler.sample(), 30);
    clock = 2000;
    assert.equal(sampler.sample(), 20, "the oldest sample in the window sets the base");
    clock = 3000;
    assert.equal(sampler.sample(), 30);
  });

  it("drops samples older than the window instead of averaging over a gap", () => {
    let clock = 0;
    let index = 0;
    const readings = [
      [core({ user: 0, idle: 0 })],
      [core({ user: 30, idle: 70 })],
      [core({ user: 40, idle: 160 })],
      [core({ user: 90, idle: 210 })],
      [core({ user: 100, idle: 400 })],
    ];
    const sampler = createCpuSampler({
      cpus: () => readings[Math.min(index++, readings.length - 1)],
      windowMs: 2000,
      now: () => clock,
    });

    assert.equal(sampler.sample(), null);
    clock = 1000;
    assert.equal(sampler.sample(), 30);
    clock = 2000;
    assert.equal(sampler.sample(), 20);
    clock = 7000;
    assert.equal(sampler.sample(), null, "every earlier sample is outside the 2 s window");
    clock = 8000;
    assert.equal(sampler.sample(), 5, "a fresh pair resumes the reading");
  });

  it("accepts a fixed array of readings, not only a reader", () => {
    const sampler = createCpuSampler({ cpus: [core({ user: 1, idle: 1 })], windowMs: 5000, now: () => 0 });
    assert.equal(sampler.sample(), null);
    assert.equal(sampler.sample(), null, "one fixed reading cannot advance the clock");
  });

  it("treats an unreadable reading as unknown without losing the gate", () => {
    const readings = [[core({ user: 0, idle: 0 })], null];
    let index = 0;
    const sampler = createCpuSampler({
      cpus: () => readings[Math.min(index++, readings.length - 1)],
      windowMs: 5000,
      now: () => index * 1000,
    });
    assert.equal(sampler.sample(), null);
    assert.equal(sampler.sample(), null, "a broken read never fabricates a percentage");
  });
});

describe("host-cpu — sampleCpuPctMs", () => {
  it("reads a short window and returns the percentage across it", async () => {
    const readings = [[core({ user: 0, idle: 0 })], [core({ user: 50, idle: 50 })]];
    let index = 0;
    const pct = await sampleCpuPctMs(200, {
      cpus: () => readings[Math.min(index++, readings.length - 1)],
      sleep: async () => {},
    });
    assert.equal(pct, 50);
  });

  it("returns null when either end of the window is unreadable", async () => {
    const pct = await sampleCpuPctMs(200, { cpus: () => null, sleep: async () => {} });
    assert.equal(pct, null);
  });

  it("accepts a fixed array and waits with its own timer", async () => {
    const pct = await sampleCpuPctMs(0, { cpus: [core({ user: 1, idle: 1 })] });
    assert.equal(pct, null, "a fixed reading has no increment to measure");
  });
});
