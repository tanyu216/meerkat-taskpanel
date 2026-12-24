/**
 * Unit tests for controlled orphan-session classification, durable recovery
 * ledger, epoch resets, and escalation diagnostics (`src/orchestrator/orphan-recovery.mjs`,
 * TP-0829).
 *
 * Run with: node --test test/orchestrator/orphan-recovery.test.mjs
 */

import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";

import { HEARTBEAT_FRESH_MS } from "../../src/foundation/constants.mjs";
import { pidAlive, processStartToken } from "../../src/foundation/daemon-state.mjs";
import {
  DEFAULT_MAX_ORPHAN_RECOVERIES,
  DEFAULT_ORPHAN_IDLE_REAP_MS,
  QUEUE_STATUS,
} from "../../src/foundation/loop-state.mjs";
import { validateKindConfigVars } from "../../src/orchestrator/config-reload.mjs";
import { parseArgs } from "../../src/orchestrator/options.mjs";
import {
  MAX_ORPHAN_RECOVERY_EVENTS,
  ORPHAN_RECOVERY_ACTION,
  ORPHAN_RECOVERY_EVENT,
  classifyOrphanedSession,
  effectiveOrphanRecoveryCount,
  formatOrphanEscalationBody,
  latestActivityMs,
  readOrphanRecoveryLedger,
  recordOrphanRecoveryEvent,
  summarizeOrphanRecoveryLedger,
} from "../../src/orchestrator/orphan-recovery.mjs";
import { claimCards, enqueueCard, readCards } from "../../src/orchestrator/queue.mjs";
import { createSessionPool } from "../../src/orchestrator/session.mjs";
import { workerKey } from "../../src/orchestrator/worker-session.mjs";
import { createFakeProcessTable } from "./fake-process-table.mjs";

const MIN = 60_000;
const NOW = Date.parse("2026-12-17T06:00:00.000Z");
const ago = (ms) => new Date(NOW - ms).toISOString();

describe("orchestrator/orphan-recovery — stalled vs active classification", () => {
  it("never classifies an active slow task with fresh board heartbeat as orphaned, even when silent past idle threshold", () => {
    const decision = classifyOrphanedSession({
      row: { id: "TP-1-worker", card: "TP-1", round: 1, claimedAt: ago(60 * MIN) },
      record: {
        pid: 4242,
        pidStart: "1001",
        startedAt: ago(60 * MIN),
        lastUsedAt: ago(45 * MIN),
        lastActivityAt: ago(45 * MIN),
        lastHeartbeatAt: ago(5_000),
      },
      board: {
        ok: true,
        status: "in_progress",
        heartbeat_at: ago(4 * MIN), // fresh (< 10 min)
        claimed_at: ago(60 * MIN),
      },
      priorRecoveries: 0,
      orphanIdleReapMs: DEFAULT_ORPHAN_IDLE_REAP_MS,
      maxOrphanRecoveries: DEFAULT_MAX_ORPHAN_RECOVERIES,
      nowMs: NOW,
    });
    assert.equal(decision.action, ORPHAN_RECOVERY_ACTION.SKIP);
    assert.equal(decision.reason, "heartbeat_fresh");
    assert.ok(decision.heartbeatAgeMs <= HEARTBEAT_FRESH_MS);
  });

  it("never classifies a worker with recent session output/event activity as orphaned, even when board heartbeat expired", () => {
    const decision = classifyOrphanedSession({
      row: { id: "TP-2-worker", card: "TP-2", round: 1, claimedAt: ago(60 * MIN) },
      record: {
        pid: 4243,
        pidStart: "1002",
        startedAt: ago(60 * MIN),
        lastUsedAt: ago(5 * MIN),
        lastActivityAt: ago(5 * MIN), // recent output (< 30 min)
      },
      board: {
        ok: true,
        status: "in_progress",
        heartbeat_at: ago(25 * MIN), // expired (> 10 min)
        claimed_at: ago(60 * MIN),
      },
      priorRecoveries: 0,
      orphanIdleReapMs: DEFAULT_ORPHAN_IDLE_REAP_MS,
      maxOrphanRecoveries: DEFAULT_MAX_ORPHAN_RECOVERIES,
      nowMs: NOW,
    });
    assert.equal(decision.action, ORPHAN_RECOVERY_ACTION.SKIP);
    assert.equal(decision.reason, "session_active");
  });

  it("ignores pool manager lastHeartbeatAt when measuring session output inactivity", () => {
    const activity = latestActivityMs({
      record: {
        startedAt: ago(90 * MIN),
        lastUsedAt: ago(40 * MIN),
        lastHeartbeatAt: ago(2_000), // pool manager beat, NOT worker output
      },
      row: { claimedAt: ago(90 * MIN) },
    });
    assert.equal(activity, NOW - 40 * MIN);
  });

  it("uses transcript mtime and live handle lastActivityAt to avoid killing active workers", () => {
    const fromTranscript = latestActivityMs({
      record: {
        startedAt: ago(90 * MIN),
        lastUsedAt: ago(45 * MIN),
        transcriptPath: "/tmp/fake-transcript.jsonl",
      },
      statMtimeMs: () => NOW - 3 * MIN,
    });
    assert.equal(fromTranscript, NOW - 3 * MIN);

    const fromHandle = latestActivityMs({
      entry: { handle: { lastActivityAt: ago(1 * MIN) } },
      record: { startedAt: ago(90 * MIN), lastUsedAt: ago(45 * MIN) },
    });
    assert.equal(fromHandle, NOW - 1 * MIN);
  });

  it("fails closed when the board cannot be read or when auto-reap is disabled (0)", () => {
    const disabled = classifyOrphanedSession({
      row: { id: "TP-3-worker", card: "TP-3", round: 1 },
      record: { pid: 4244, startedAt: ago(90 * MIN), lastActivityAt: ago(60 * MIN) },
      board: { ok: true, status: "in_progress", heartbeat_at: ago(60 * MIN) },
      orphanIdleReapMs: 0,
      nowMs: NOW,
    });
    assert.equal(disabled.action, ORPHAN_RECOVERY_ACTION.SKIP);
    assert.equal(disabled.reason, "orphan_reap_disabled");

    const unreadable = classifyOrphanedSession({
      row: { id: "TP-3-worker", card: "TP-3", round: 1 },
      record: { pid: 4244, startedAt: ago(90 * MIN), lastActivityAt: ago(60 * MIN) },
      board: { ok: false, status: null, error: "board unreachable" },
      orphanIdleReapMs: DEFAULT_ORPHAN_IDLE_REAP_MS,
      nowMs: NOW,
    });
    assert.equal(unreadable.action, ORPHAN_RECOVERY_ACTION.SKIP);
    assert.equal(unreadable.reason, "board_unreadable");
  });

  it("routes already-delivered or terminal cards (in_review/done/canceled) straight to settle", () => {
    for (const status of ["in_review", "done", "canceled", "blocked", "backlog", "awaiting"]) {
      const decision = classifyOrphanedSession({
        row: { id: "TP-4-worker", card: "TP-4", round: 1 },
        record: { pid: 4245, startedAt: ago(90 * MIN), lastActivityAt: ago(45 * MIN) },
        board: { ok: true, status, heartbeat_at: ago(45 * MIN) },
        priorRecoveries: 2, // even at cap, already-delivered cards settle instead of escalating
        orphanIdleReapMs: DEFAULT_ORPHAN_IDLE_REAP_MS,
        maxOrphanRecoveries: 2,
        nowMs: NOW,
      });
      assert.equal(decision.action, ORPHAN_RECOVERY_ACTION.SETTLE, `status=${status}`);
    }
  });

  it("routes a card returned to todo to interrupt_only instead of resuming", () => {
    const decision = classifyOrphanedSession({
      row: { id: "TP-5-worker", card: "TP-5", round: 1 },
      record: { pid: 4246, startedAt: ago(90 * MIN), lastActivityAt: ago(45 * MIN) },
      board: { ok: true, status: "todo", heartbeat_at: null },
      orphanIdleReapMs: DEFAULT_ORPHAN_IDLE_REAP_MS,
      nowMs: NOW,
    });
    assert.equal(decision.action, ORPHAN_RECOVERY_ACTION.INTERRUPT_ONLY);
  });

  it("triggers recover_resume when both heartbeat expired and idle >= threshold below cap, and escalates once cap is reached", () => {
    const base = {
      row: { id: "TP-6-worker", card: "TP-6", round: 1, claimedAt: ago(60 * MIN) },
      record: { pid: 4247, startedAt: ago(60 * MIN), lastActivityAt: ago(35 * MIN) },
      board: { ok: true, status: "in_progress", heartbeat_at: ago(20 * MIN), claimed_at: ago(60 * MIN) },
      orphanIdleReapMs: DEFAULT_ORPHAN_IDLE_REAP_MS,
      maxOrphanRecoveries: 2,
      nowMs: NOW,
    };

    const first = classifyOrphanedSession({ ...base, priorRecoveries: 0 });
    assert.equal(first.action, ORPHAN_RECOVERY_ACTION.RECOVER_RESUME);

    const second = classifyOrphanedSession({ ...base, priorRecoveries: 1 });
    assert.equal(second.action, ORPHAN_RECOVERY_ACTION.RECOVER_RESUME);

    const third = classifyOrphanedSession({ ...base, priorRecoveries: 2 });
    assert.equal(third.action, ORPHAN_RECOVERY_ACTION.ESCALATE);
    assert.equal(third.reason, "orphan_recovery_limit_exceeded");
  });
});

describe("orchestrator/orphan-recovery — durable ledger, epoch reset, and escalation body", () => {
  it("persists per-card recovery counts, bounds recent events, and resets count on new round or human release", () => {
    const dir = mkdtempSync(join(tmpdir(), "tp-orphan-ledger-"));
    try {
      const empty = readOrphanRecoveryLedger(dir);
      assert.equal(empty.error, null);
      assert.deepEqual(empty.value, { version: 1, cards: {}, events: [] });

      recordOrphanRecoveryEvent(dir, {
        at: ago(30 * MIN),
        card: "TP-10",
        round: 1,
        action: ORPHAN_RECOVERY_EVENT.REAPED_RESUMED,
        pid: 9001,
        signal_path: "sigterm",
        board_status: "in_progress",
        heartbeat_age_ms: 20 * MIN,
        idle_ms: 35 * MIN,
        max_recoveries: 2,
        reason: "stalled #1",
      });
      recordOrphanRecoveryEvent(dir, {
        at: ago(15 * MIN),
        card: "TP-10",
        round: 1,
        action: ORPHAN_RECOVERY_EVENT.REAPED_RESUMED,
        pid: 9002,
        signal_path: "sigkill",
        board_status: "in_progress",
        heartbeat_age_ms: 22 * MIN,
        idle_ms: 38 * MIN,
        max_recoveries: 2,
        reason: "stalled #2",
      });
      recordOrphanRecoveryEvent(dir, {
        at: ago(5 * MIN),
        card: "TP-10",
        round: 1,
        action: ORPHAN_RECOVERY_EVENT.ESCALATED,
        pid: 9003,
        signal_path: "sigkill",
        board_status: "in_progress",
        heartbeat_age_ms: 25 * MIN,
        idle_ms: 40 * MIN,
        max_recoveries: 2,
        reason: "limit exceeded",
      });

      const loaded = readOrphanRecoveryLedger(dir);
      assert.equal(loaded.error, null);
      const cardRec = loaded.value.cards["TP-10"];
      assert.equal(cardRec.count, 2);
      assert.equal(cardRec.escalated, true);
      assert.equal(effectiveOrphanRecoveryCount(cardRec, { round: 1 }), 2);
      // New delivery round resets epoch.
      assert.equal(effectiveOrphanRecoveryCount(cardRec, { round: 2 }), 0);
      // Human unblock after escalation timestamp resets epoch within same round.
      assert.equal(
        effectiveOrphanRecoveryCount(cardRec, {
          round: 1,
          boardStatusChangedAt: ago(1 * MIN),
        }),
        0,
      );

      const summary = summarizeOrphanRecoveryLedger(loaded.value);
      assert.equal(summary.total_events, 3);
      assert.equal(summary.recovered, 2);
      assert.equal(summary.escalated, 1);
      assert.equal(summary.recent[0].action, ORPHAN_RECOVERY_EVENT.ESCALATED);

      // Event list stays bounded at MAX_ORPHAN_RECOVERY_EVENTS.
      for (let i = 0; i < MAX_ORPHAN_RECOVERY_EVENTS + 10; i += 1) {
        recordOrphanRecoveryEvent(dir, {
          at: new Date(NOW + i * 1000).toISOString(),
          card: `TP-BULK-${i}`,
          round: 1,
          action: ORPHAN_RECOVERY_EVENT.SETTLED,
          pid: 10_000 + i,
          signal_path: "none",
          board_status: "in_review",
          reason: "already delivered",
        });
      }
      const bounded = readOrphanRecoveryLedger(dir);
      assert.equal(bounded.value.events.length, MAX_ORPHAN_RECOVERY_EVENTS);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("formats a diagnostic escalation body naming pid, heartbeat age, idle duration, and recovery cap", () => {
    const body = formatOrphanEscalationBody({
      card: "TP-829",
      round: 2,
      pid: 7777,
      pidStart: "123456",
      signalPath: "sigkill",
      heartbeatAgeMs: 25 * MIN,
      idleMs: 40 * MIN,
      priorRecoveries: 2,
      maxOrphanRecoveries: 2,
      orphanIdleReapMs: 30 * MIN,
    });
    assert.match(body, /TP-829/);
    assert.match(body, /7777/);
    assert.match(body, /2\/2/);
    assert.match(body, /sigkill/i);
    assert.match(body, /todo/);
  });
});

function makeFakeCli(dir) {
  const logFile = join(dir, "cli-calls.jsonl");
  const script = join(dir, "fake-taskctl.mjs");
  writeFileSync(
    script,
    `#!/usr/bin/env node
import { appendFileSync, readFileSync } from "node:fs";
const args = process.argv.slice(2);
let stdin = "";
if (args.includes("-")) {
  try { stdin = readFileSync(0, "utf8"); } catch {}
}
appendFileSync(${JSON.stringify(logFile)}, JSON.stringify({ args, stdin }) + "\\n");
process.stdout.write(JSON.stringify({ ok: true, data: {} }) + "\\n");
`,
    "utf8",
  );
  chmodSync(script, 0o755);
  return {
    script,
    calls: () => {
      try {
        return readFileSync(logFile, "utf8")
          .trim()
          .split("\n")
          .filter(Boolean)
          .map((line) => JSON.parse(line));
      } catch {
        return [];
      }
    },
  };
}

function spawnStubbornChild({ ignoreTerm = false } = {}) {
  const code = ignoreTerm
    ? `process.on("SIGTERM", () => {}); process.stdout.write("READY\\n"); setInterval(() => {}, 10_000);`
    : `process.stdout.write("READY\\n"); setInterval(() => {}, 10_000);`;
  const child = spawn(process.execPath, ["-e", code], {
    stdio: ["ignore", "pipe", "ignore"],
  });
  return new Promise((resolve, reject) => {
    let buf = "";
    child.stdout.on("data", (chunk) => {
      buf += String(chunk);
      if (buf.includes("READY")) resolve(child);
    });
    child.on("error", reject);
    child.on("exit", () => resolve(child));
  });
}

describe("orchestrator/orphan-recovery — pool state-machine integration (TP-0829)", () => {
  it("resolves and validates MEERKAT_TASKPANEL_ORPHAN_IDLE_REAP_MS and MEERKAT_TASKPANEL_MAX_ORPHAN_RECOVERIES", () => {
    const dir = mkdtempSync(join(tmpdir(), "tp-orphan-opts-"));
    try {
      const defaults = parseArgs(["--once"], { HOME: dir });
      assert.equal(defaults.orphanIdleReapMs, DEFAULT_ORPHAN_IDLE_REAP_MS);
      assert.equal(defaults.maxOrphanRecoveries, DEFAULT_MAX_ORPHAN_RECOVERIES);

      const custom = parseArgs(["--once"], {
        HOME: dir,
        MEERKAT_TASKPANEL_ORPHAN_IDLE_REAP_MS: "900000",
        MEERKAT_TASKPANEL_MAX_ORPHAN_RECOVERIES: "3",
      });
      assert.equal(custom.orphanIdleReapMs, 900_000);
      assert.equal(custom.maxOrphanRecoveries, 3);

      const disabled = parseArgs(["--once"], {
        HOME: dir,
        MEERKAT_TASKPANEL_ORPHAN_IDLE_REAP_MS: "0",
        MEERKAT_TASKPANEL_MAX_ORPHAN_RECOVERIES: "0",
      });
      assert.equal(disabled.orphanIdleReapMs, 0);
      assert.equal(disabled.maxOrphanRecoveries, 0);

      const invalidFallback = parseArgs(["--once"], {
        HOME: dir,
        MEERKAT_TASKPANEL_ORPHAN_IDLE_REAP_MS: "-5",
        MEERKAT_TASKPANEL_MAX_ORPHAN_RECOVERIES: "99",
      });
      assert.equal(invalidFallback.orphanIdleReapMs, DEFAULT_ORPHAN_IDLE_REAP_MS);
      assert.equal(invalidFallback.maxOrphanRecoveries, DEFAULT_MAX_ORPHAN_RECOVERIES);

      const validated = validateKindConfigVars(
        new Map([
          ["MEERKAT_TASKPANEL_ORPHAN_IDLE_REAP_MS", "600000"],
          ["MEERKAT_TASKPANEL_MAX_ORPHAN_RECOVERIES", "2"],
        ]),
      );
      assert.equal(validated.get("MEERKAT_TASKPANEL_ORPHAN_IDLE_REAP_MS"), "600000");
      assert.equal(validated.get("MEERKAT_TASKPANEL_MAX_ORPHAN_RECOVERIES"), "2");
      assert.throws(() =>
        validateKindConfigVars(new Map([["MEERKAT_TASKPANEL_MAX_ORPHAN_RECOVERIES", "11"]])),
      );
      assert.throws(() =>
        validateKindConfigVars(new Map([["MEERKAT_TASKPANEL_ORPHAN_IDLE_REAP_MS", "-1"]])),
      );
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("never kills an active slow worker (fresh heartbeat) or an active-output worker, and refuses PID-reused targets", async (t) => {
    const dir = mkdtempSync(join(tmpdir(), "tp-orphan-safe-"));
    const appDir = join(dir, "app");
    mkdirSync(appDir, { recursive: true });
    t.after(() => rmSync(dir, { recursive: true, force: true }));

    const cli = makeFakeCli(dir);
    const signals = [];
    const logs = [];
    const alivePids = new Set([5001, 5002, 5003]);
    const tokens = new Map([
      [5001, "tok-5001"],
      [5002, "tok-5002"],
      [5003, "tok-REUSED-OTHER-PROC"],
    ]);

    const seedRow = (ref, key) => {
      enqueueCard(dir, {
        id: `${ref}-worker`,
        card: ref,
        role: "worker",
        agent: "Developer",
        actor_kind: "claude",
        round: 1,
        worker_key: key,
        target_dir: appDir,
        handoff: `work ${ref}`,
      });
      claimCards(dir, { claimedBy: key, pid: process.pid, ids: [`${ref}-worker`], now: ago(60 * MIN) });
    };

    const k1 = workerKey("T-SLOW", 1);
    const k2 = workerKey("T-ACTIVE-OUT", 1);
    const k3 = workerKey("T-PID-REUSED", 1);
    seedRow("T-SLOW", k1);
    seedRow("T-ACTIVE-OUT", k2);
    seedRow("T-PID-REUSED", k3);

    const opts = {
      state: join(dir, "supervisor.state.json"),
      home: dir,
      agents: ["Developer"],
      actorKind: "claude",
      cli: cli.script,
      orphanIdleReapMs: 30 * MIN,
      maxOrphanRecoveries: 2,
      cpuSampler: { sample: () => 10 },
      readDiskFreeGb: () => 50,
    };
    const boardMap = new Map([
      ["T-SLOW", { ok: true, status: "in_progress", heartbeat_at: ago(3 * MIN), claimed_at: ago(60 * MIN), delivery_round: 1 }],
      ["T-ACTIVE-OUT", { ok: true, status: "in_progress", heartbeat_at: ago(25 * MIN), claimed_at: ago(60 * MIN), delivery_round: 1 }],
      ["T-PID-REUSED", { ok: true, status: "in_progress", heartbeat_at: ago(25 * MIN), claimed_at: ago(60 * MIN), delivery_round: 1 }],
    ]);

    const pool = createSessionPool({
      opts,
      log: (line, meta) => logs.push({ line, meta }),
      now: () => NOW,
      isAlive: (pid) => alivePids.has(pid),
      readCardLiveness: async ({ card }) => boardMap.get(card),
      processInspector: {
        startToken: (pid) => tokens.get(pid) ?? null,
        kill: (pid, sig) => signals.push({ pid, sig }),
        listChildProcesses: () => [],
      },
      orphanGraceMs: 20,
      orphanKillGraceMs: 20,
    });
    t.after(() => pool.stop());
    await pool.start();

    writeFileSync(
      join(dir, "sessions.state.json"),
      JSON.stringify({
        version: 3,
        poolPid: process.pid,
        phase: "running",
        heartbeatAt: ago(1 * MIN),
        projects: {
          [k1]: {
            kind: "worker-session",
            card: "T-SLOW",
            cwd: appDir,
            pid: 5001,
            pidStart: "tok-5001",
            startedAt: ago(60 * MIN),
            lastActivityAt: ago(45 * MIN),
            lastUsedAt: ago(45 * MIN),
            status: "running",
          },
          [k2]: {
            kind: "worker-session",
            card: "T-ACTIVE-OUT",
            cwd: appDir,
            pid: 5002,
            pidStart: "tok-5002",
            startedAt: ago(60 * MIN),
            lastActivityAt: ago(5 * MIN),
            lastUsedAt: ago(5 * MIN),
            status: "running",
          },
          [k3]: {
            kind: "worker-session",
            card: "T-PID-REUSED",
            cwd: appDir,
            pid: 5003,
            pidStart: "tok-ORIGINAL-DEAD",
            startedAt: ago(60 * MIN),
            lastActivityAt: ago(45 * MIN),
            lastUsedAt: ago(45 * MIN),
            status: "running",
          },
        },
      }),
    );

    const res = await pool.reapOrphanedSessions();
    assert.equal(res.scanned, true);
    assert.equal(res.recovered, 0);
    assert.equal(res.escalated, 0);
    assert.equal(res.skippedPidMismatch, 1);
    assert.deepEqual(signals, [], "must NEVER send any signal to active workers or reused PIDs");
    assert.ok(logs.some((entry) => entry.meta?.event === "orphan_reap_pid_mismatch"));

    const rows = readCards(dir).value.cards;
    assert.equal(rows.filter((r) => r.status === QUEUE_STATUS.PROCESSING).length, 3);
  });

  it("directly settles already-delivered (in_review/done) orphaned rows without spending recovery count or resuming", async (t) => {
    const dir = mkdtempSync(join(tmpdir(), "tp-orphan-settle-"));
    const appDir = join(dir, "app");
    mkdirSync(appDir, { recursive: true });
    t.after(() => rmSync(dir, { recursive: true, force: true }));

    const cli = makeFakeCli(dir);
    const logs = [];
    const alivePids = new Set([6001]);
    const signals = [];
    const key = workerKey("T-DELIVERED", 1);

    enqueueCard(dir, {
      id: "T-DELIVERED-worker",
      card: "T-DELIVERED",
      role: "worker",
      agent: "Developer",
      actor_kind: "claude",
      round: 1,
      worker_key: key,
      target_dir: appDir,
      handoff: "work T-DELIVERED",
    });
    claimCards(dir, { claimedBy: key, pid: process.pid, ids: ["T-DELIVERED-worker"], now: ago(60 * MIN) });
    const opts = {
      state: join(dir, "supervisor.state.json"),
      home: dir,
      agents: ["Developer"],
      actorKind: "claude",
      cli: cli.script,
      orphanIdleReapMs: 30 * MIN,
      maxOrphanRecoveries: 2,
      cpuSampler: { sample: () => 10 },
      readDiskFreeGb: () => 50,
    };

    const pool = createSessionPool({
      opts,
      log: (line, meta) => logs.push({ line, meta }),
      now: () => NOW,
      isAlive: (pid) => alivePids.has(pid),
      readCardLiveness: async () => ({
        ok: true,
        status: "in_review",
        heartbeat_at: ago(40 * MIN),
        claimed_at: ago(60 * MIN),
        delivery_round: 1,
      }),
      processInspector: {
        startToken: (pid) => (pid === 6001 ? "tok-6001" : null),
        kill: (pid, sig) => {
          signals.push({ pid, sig });
          alivePids.delete(Math.abs(pid));
        },
        listChildProcesses: () => [],
      },
      orphanGraceMs: 20,
      orphanKillGraceMs: 20,
    });
    t.after(() => pool.stop());
    await pool.start();

    writeFileSync(
      join(dir, "sessions.state.json"),
      JSON.stringify({
        version: 3,
        poolPid: process.pid,
        phase: "running",
        heartbeatAt: ago(1 * MIN),
        projects: {
          [key]: {
            kind: "worker-session",
            card: "T-DELIVERED",
            cwd: appDir,
            pid: 6001,
            pidStart: "tok-6001",
            startedAt: ago(60 * MIN),
            lastActivityAt: ago(40 * MIN),
            lastUsedAt: ago(40 * MIN),
            status: "running",
          },
        },
      }),
    );

    const res = await pool.reapOrphanedSessions();
    assert.equal(res.settled, 1);
    assert.equal(res.recovered, 0);
    assert.equal(res.escalated, 0);

    const [row] = readCards(dir).value.cards;
    assert.equal(row.status, QUEUE_STATUS.DONE, "already-delivered card settles directly to done");
    const ledger = readOrphanRecoveryLedger(dir).value;
    assert.equal(ledger.cards["T-DELIVERED"].count, 0, "settlement must not spend a recovery count");
    assert.equal(ledger.events[0].action, ORPHAN_RECOVERY_EVENT.SETTLED);
    assert.ok(logs.some((entry) => entry.meta?.event === "orphan_session_settled"));
  });

  it("reaps real SIGTERM-ignoring zombie child via SIGTERM->SIGKILL, auto-resumes up to max_orphan_recoveries=2, then escalates to blocked(decision)", async (t) => {
    const dir = mkdtempSync(join(tmpdir(), "tp-orphan-e2e-"));
    const appDir = join(dir, "app");
    mkdirSync(appDir, { recursive: true });
    t.after(() => rmSync(dir, { recursive: true, force: true }));

    const cli = makeFakeCli(dir);
    const logs = [];
    const resumedSends = [];
    const key = workerKey("T-ZOMBIE", 1);

    const opts = {
      state: join(dir, "supervisor.state.json"),
      home: dir,
      agents: ["Developer"],
      actorKind: "claude",
      cli: cli.script,
      orphanIdleReapMs: 30 * MIN,
      maxOrphanRecoveries: 2,
      cpuSampler: { sample: () => 10 },
      readDiskFreeGb: () => 50,
    };

    let currentNow = NOW;
    const agoCur = (ms) => new Date(currentNow - ms).toISOString();

    const fakeKindPool = {
      openSession(openOpts) {
        return {
          actorKind: "claude",
          pid: null,
          sessionId: openOpts.sessionId ?? "sid-zombie-1",
          closed: false,
          async send(prompt) {
            resumedSends.push({ sessionId: openOpts.sessionId, prompt });
            return { ok: true, sessionId: openOpts.sessionId ?? "sid-zombie-1" };
          },
          async close() {},
        };
      },
      async close() {},
      size: 0,
    };

    const pool = createSessionPool({
      opts,
      kindPool: fakeKindPool,
      log: (line, meta) => logs.push({ line, meta }),
      now: () => currentNow,
      statMtimeMs: () => null,
      readCardLiveness: async () => ({
        ok: true,
        status: "in_progress",
        heartbeat_at: agoCur(25 * MIN),
        claimed_at: agoCur(60 * MIN),
        delivery_round: 1,
      }),
      revalidateCard: async () => ({ ok: true, status: "in_progress" }),
      orphanGraceMs: 120,
      orphanKillGraceMs: 500,
    });
    t.after(() => pool.stop());
    await pool.start();

    const seedZombie = async ({ ignoreTerm }) => {
      // Simulate the previous turn's in-memory entry being gone or stalled past threshold
      // as time advances across orphan cycles.
      pool.sessions.delete(key);
      const child = await spawnStubbornChild({ ignoreTerm });
      t.after(() => {
        try { process.kill(child.pid, "SIGKILL"); } catch {}
      });
      const token = processStartToken(child.pid, { noCache: true });
      enqueueCard(dir, {
        id: "T-ZOMBIE-worker",
        card: "T-ZOMBIE",
        role: "worker",
        agent: "Developer",
        actor_kind: "claude",
        round: 1,
        worker_key: key,
        target_dir: appDir,
        session_id: "sid-zombie-1",
        handoff: "work T-ZOMBIE",
      });
      claimCards(dir, { claimedBy: key, pid: process.pid, ids: ["T-ZOMBIE-worker"], now: agoCur(60 * MIN) });
      const currentState = JSON.parse(readFileSync(join(dir, "sessions.state.json"), "utf8"));
      currentState.projects = {
        ...(currentState.projects ?? {}),
        [key]: {
          kind: "worker-session",
          card: "T-ZOMBIE",
          round: 1,
          cwd: appDir,
          worktree: appDir,
          sessionId: "sid-zombie-1",
          pid: child.pid,
          pidStart: token,
          startedAt: agoCur(60 * MIN),
          lastActivityAt: agoCur(40 * MIN),
          lastUsedAt: agoCur(40 * MIN),
          status: "running",
        },
      };
      writeFileSync(join(dir, "sessions.state.json"), JSON.stringify(currentState, null, 2));
      return child;
    };

    // Cycle 1: real child ignores SIGTERM -> escalated to SIGKILL -> interrupted & re-enqueued for resume (1/2)
    const child1 = await seedZombie({ ignoreTerm: true });
    assert.equal(pidAlive(child1.pid), true);
    const r1 = await pool.reapOrphanedSessions();
    assert.equal(r1.recovered, 1);
    assert.equal(r1.escalated, 0);
    assert.equal(pidAlive(child1.pid), false, "SIGTERM-ignoring zombie child was killed by SIGKILL");
    const [row1] = readCards(dir).value.cards;
    assert.equal(row1.status, QUEUE_STATUS.PENDING, "row is re-enqueued for automatic resume");
    assert.equal(row1.orphan_recoveries, 1);
    assert.equal(row1.resumed_from_orphan, true);

    // Verify the pool automatically resumes the session on tick!
    await pool.tick();
    assert.equal(resumedSends.length, 1);
    assert.equal(resumedSends[0].sessionId, "sid-zombie-1");

    // Cycle 2: second orphan recovery (2/2) -> graceful SIGTERM -> re-enqueued for resume
    currentNow += 45 * MIN;
    const child2 = await seedZombie({ ignoreTerm: false });
    const r2 = await pool.reapOrphanedSessions();
    assert.equal(r2.recovered, 1);
    assert.equal(r2.escalated, 0);
    assert.equal(pidAlive(child2.pid), false, "second zombie child exited cleanly on SIGTERM");
    const [row2] = readCards(dir).value.cards;
    assert.equal(row2.status, QUEUE_STATUS.PENDING);
    assert.equal(row2.orphan_recoveries, 2);

    // Cycle 3: exceeds max_orphan_recoveries=2 -> reaps child, marks row failed, escalates to blocked(decision)
    currentNow += 45 * MIN;
    const child3 = await seedZombie({ ignoreTerm: true });
    const r3 = await pool.reapOrphanedSessions();
    assert.equal(r3.recovered, 0);
    assert.equal(r3.escalated, 1);
    assert.equal(pidAlive(child3.pid), false, "third zombie child reaped before escalating");
    const [row3] = readCards(dir).value.cards;
    assert.equal(row3.status, QUEUE_STATUS.FAILED, "no further automatic retry once cap is exceeded");

    const holdCalls = cli
      .calls()
      .filter((c) => c.args.includes("issue") && c.args.includes("hold") && c.args.includes("T-ZOMBIE"));
    assert.equal(holdCalls.length, 1, "escalated card invokes atomic taskctl issue hold once");
    assert.ok(holdCalls[0].args.includes("ORPHAN_RECOVERY_EXHAUSTED"));
    assert.ok(holdCalls[0].args.includes("decision"));
    assert.match(holdCalls[0].stdin, /2\/2/);

    const ledger = readOrphanRecoveryLedger(dir).value;
    assert.equal(ledger.cards["T-ZOMBIE"].count, 2);
    assert.equal(ledger.cards["T-ZOMBIE"].escalated, true);
    assert.deepEqual(
      ledger.events.map((e) => e.action),
      [
        ORPHAN_RECOVERY_EVENT.REAPED_RESUMED,
        ORPHAN_RECOVERY_EVENT.REAPED_RESUMED,
        ORPHAN_RECOVERY_EVENT.ESCALATED,
      ],
    );
    // Windows has no cooperative SIGTERM trapping (`process.kill(pid, "SIGTERM")`
    // terminates immediately via TerminateProcess), so SIGTERM->SIGKILL escalation
    // only triggers on POSIX.
    const expectedHardKillPath = process.platform === "win32" ? "sigterm" : "sigkill";
    assert.equal(ledger.events[0].signal_path, expectedHardKillPath);
    assert.equal(ledger.events[1].signal_path, "sigterm");
    assert.equal(ledger.events[2].signal_path, expectedHardKillPath);
    assert.ok(logs.some((entry) => entry.meta?.event === "orphan_session_recovered"));
    assert.ok(logs.some((entry) => entry.meta?.event === "orphan_session_escalated"));
  });

  it("never signals shared-server PID on ownsProcess=false adapters (antigravity/codex); interrupts & closes only the stalled session while sparing active sibling", async (t) => {
    const dir = mkdtempSync(join(tmpdir(), "tp-orphan-shared-srv-"));
    const appA = join(dir, "app-a");
    const appB = join(dir, "app-b");
    mkdirSync(appA, { recursive: true });
    mkdirSync(appB, { recursive: true });
    t.after(() => rmSync(dir, { recursive: true, force: true }));

    const cli = makeFakeCli(dir);
    const logs = [];
    const signals = [];
    const sharedServerPid = 7777;
    const alivePids = new Set([sharedServerPid]);
    let currentNow = NOW;
    const agoCur = (ms) => new Date(currentNow - ms).toISOString();

    const handles = new Map();
    const gates = new Map();
    const resumedSends = [];

    const sharedKindPool = {
      pids: [sharedServerPid],
      openSession(openOpts) {
        const isA = openOpts.cwd === appA;
        const label = isA ? "A" : "B";
        const sid = openOpts.sessionId ?? `sid-shared-${label}`;
        let closed = false;
        let interrupted = 0;
        let closeCalls = 0;
        const handle = {
          actorKind: "antigravity",
          ownsProcess: false,
          get pid() {
            return sharedServerPid;
          },
          get closed() {
            return closed;
          },
          get exited() {
            return !alivePids.has(sharedServerPid);
          },
          sessionId: sid,
          lastActivityAt: agoCur(0),
          capabilities: {
            interrupt: () => handle.interrupt(),
          },
          async interrupt() {
            interrupted += 1;
            const release = gates.get(label);
            if (release) {
              gates.delete(label);
              release({ ok: false, error: "interrupted" });
            }
          },
          async send(prompt) {
            if (openOpts.sessionId === "sid-shared-A") {
              resumedSends.push({ sessionId: openOpts.sessionId, prompt });
              return { ok: true, sessionId: sid };
            }
            return new Promise((resolve) => {
              gates.set(label, resolve);
            });
          },
          async close() {
            closeCalls += 1;
            closed = true;
            return { ok: true, method: "clean", sharedProcess: true };
          },
          get stats() {
            return { interrupted, closeCalls };
          },
        };
        if (!handles.has(label)) handles.set(label, handle);
        return handle;
      },
      async close() {},
      size: 0,
    };

    const opts = {
      state: join(dir, "supervisor.state.json"),
      home: dir,
      agents: ["Developer"],
      actorKind: "antigravity",
      cli: cli.script,
      maxConcurrency: 4,
      orphanIdleReapMs: 30 * MIN,
      maxOrphanRecoveries: 2,
      cpuSampler: { sample: () => 10 },
      readDiskFreeGb: () => 50,
    };

    const pool = createSessionPool({
      opts,
      kindPool: sharedKindPool,
      log: (line, meta) => logs.push({ line, meta }),
      now: () => currentNow,
      statMtimeMs: () => null,
      isAlive: (pid) => alivePids.has(pid),
      readCardLiveness: async ({ card }) => {
        if (card === "T-SHARED-A") {
          return {
            ok: true,
            status: "in_progress",
            heartbeat_at: agoCur(25 * MIN),
            claimed_at: agoCur(50 * MIN),
            delivery_round: 1,
          };
        }
        return {
          ok: true,
          status: "in_progress",
          heartbeat_at: agoCur(1 * MIN),
          claimed_at: agoCur(50 * MIN),
          delivery_round: 1,
        };
      },
      revalidateCard: async () => ({ ok: true, status: "in_progress" }),
      processInspector: {
        startToken: (pid) => (pid === sharedServerPid ? "tok-shared-srv" : null),
        kill: (pid, sig) => {
          signals.push({ pid, sig });
          alivePids.delete(Math.abs(pid));
        },
        listChildProcesses: () => [],
      },
      orphanGraceMs: 20,
      orphanKillGraceMs: 20,
    });
    t.after(() => {
      for (const release of gates.values()) release({ ok: true });
      return pool.stop({ drainMs: 100 });
    });
    await pool.start();

    enqueueCard(dir, {
      id: "T-SHARED-A-worker",
      card: "T-SHARED-A",
      role: "worker",
      agent: "Developer",
      actor_kind: "antigravity",
      round: 1,
      target_dir: appA,
      handoff: "work A",
    });
    enqueueCard(dir, {
      id: "T-SHARED-B-worker",
      card: "T-SHARED-B",
      role: "worker",
      agent: "Developer",
      actor_kind: "antigravity",
      round: 1,
      target_dir: appB,
      handoff: "work B",
    });

    await pool.tick({ dispatchOnly: true });
    const keyA = workerKey("T-SHARED-A", 1);
    const keyB = workerKey("T-SHARED-B", 1);
    assert.ok(pool.sessions.has(keyA), "session A is live in memory");
    assert.ok(pool.sessions.has(keyB), "session B is live in memory");

    // Advance 40 min: session A has gone silent, session B keeps emitting output!
    currentNow += 40 * MIN;
    handles.get("B").lastActivityAt = agoCur(30_000);
    pool.sessions.get(keyB).lastActivityAt = agoCur(30_000);

    const res = await pool.reapOrphanedSessions();
    assert.equal(res.recovered, 1);
    assert.equal(res.survivors, 0);
    assert.deepEqual(
      signals,
      [],
      "shared server PID must NEVER receive SIGTERM/SIGKILL when reaping a single stalled session",
    );
    assert.equal(alivePids.has(sharedServerPid), true, "shared server remains alive");
    assert.equal(handles.get("A").stats.interrupted, 1, "stalled session A was interrupted");
    assert.equal(handles.get("A").stats.closeCalls, 1, "stalled session A was closed");
    assert.equal(handles.get("B").stats.interrupted, 0, "active sibling B was NOT interrupted");
    assert.equal(handles.get("B").stats.closeCalls, 0, "active sibling B was NOT closed");
    assert.equal(pool.sessions.has(keyB), true, "active sibling B remains live in pool");

    // Stalled row A was re-enqueued with preserved sessionId and resumes cleanly on next tick!
    const rows = readCards(dir).value.cards;
    const rowA = rows.find((r) => r.card === "T-SHARED-A");
    assert.equal(rowA.status, QUEUE_STATUS.PENDING);
    assert.equal(rowA.session_id, "sid-shared-A");
    assert.equal(rowA.resumed_from_orphan, true);

    const recoveredLog = logs.find((e) => e.meta?.event === "orphan_session_recovered");
    assert.ok(recoveredLog);
    assert.equal(recoveredLog.meta.signal_path, "session_interrupt");

    // Release B before verifying resume tick on A.
    gates.get("B")?.({ ok: true, sessionId: "sid-shared-B" });
    await pool.tick();
    assert.equal(resumedSends.length, 1, "session A automatically resumes with preserved sessionId");
    assert.equal(resumedSends[0].sessionId, "sid-shared-A");
  });

  it("refuses to signal a disk-only orphan PID that is shared with an active tracked session/pool or processing row", async (t) => {
    const dir = mkdtempSync(join(tmpdir(), "tp-orphan-shared-pid-"));
    const appDir = join(dir, "app");
    mkdirSync(appDir, { recursive: true });
    t.after(() => rmSync(dir, { recursive: true, force: true }));

    const cli = makeFakeCli(dir);
    const logs = [];
    const signals = [];
    const sharedPid = 8888;
    const alivePids = new Set([sharedPid]);
    const keyOrphan = workerKey("T-DISK-ORPHAN", 1);

    enqueueCard(dir, {
      id: "T-DISK-ORPHAN-worker",
      card: "T-DISK-ORPHAN",
      role: "worker",
      agent: "Developer",
      actor_kind: "codex",
      round: 1,
      worker_key: keyOrphan,
      target_dir: appDir,
      handoff: "work orphan",
    });
    claimCards(dir, { claimedBy: keyOrphan, pid: process.pid, ids: ["T-DISK-ORPHAN-worker"], now: ago(60 * MIN) });

    // Live kindPool owns sharedPid (e.g., active codex/antigravity shared server).
    const pool = createSessionPool({
      opts: {
        state: join(dir, "supervisor.state.json"),
        home: dir,
        agents: ["Developer"],
        actorKind: "codex",
        cli: cli.script,
        orphanIdleReapMs: 30 * MIN,
        maxOrphanRecoveries: 2,
        cpuSampler: { sample: () => 10 },
        readDiskFreeGb: () => 50,
      },
      kindPool: {
        pids: [sharedPid],
        openSession() {
          throw new Error("should not open");
        },
        async close() {},
        size: 1,
      },
      log: (line, meta) => logs.push({ line, meta }),
      now: () => NOW,
      isAlive: (pid) => alivePids.has(pid),
      readCardLiveness: async () => ({
        ok: true,
        status: "in_progress",
        heartbeat_at: ago(25 * MIN),
        claimed_at: ago(60 * MIN),
        delivery_round: 1,
      }),
      processInspector: {
        startToken: (pid) => (pid === sharedPid ? "tok-8888" : null),
        kill: (pid, sig) => {
          signals.push({ pid, sig });
          alivePids.delete(Math.abs(pid));
        },
        listChildProcesses: () => [],
      },
      orphanGraceMs: 20,
      orphanKillGraceMs: 20,
    });
    t.after(() => pool.stop());
    await pool.start();

    writeFileSync(
      join(dir, "sessions.state.json"),
      JSON.stringify({
        version: 3,
        poolPid: process.pid,
        phase: "running",
        heartbeatAt: ago(1 * MIN),
        projects: {
          [keyOrphan]: {
            kind: "worker-session",
            card: "T-DISK-ORPHAN",
            cwd: appDir,
            pid: sharedPid,
            pidStart: "tok-8888",
            startedAt: ago(60 * MIN),
            lastActivityAt: ago(45 * MIN),
            lastUsedAt: ago(45 * MIN),
            status: "running",
          },
        },
      }),
    );

    const res = await pool.reapOrphanedSessions();
    assert.equal(res.skippedSharedPid, 1);
    assert.equal(res.recovered, 0);
    assert.deepEqual(signals, [], "never signals a PID owned by activeTrackedPids()");
    assert.equal(alivePids.has(sharedPid), true);
    assert.ok(logs.some((e) => e.meta?.event === "orphan_reap_shared_pid_skipped"));
  });

  it("never mis-attributes or kills another card's worker via shared target_dir fallback (workspace=shared / shared worktree)", async (t) => {
    const dir = mkdtempSync(join(tmpdir(), "tp-orphan-shared-cwd-"));
    const sharedDir = join(dir, "shared-repo");
    mkdirSync(sharedDir, { recursive: true });
    t.after(() => rmSync(dir, { recursive: true, force: true }));

    const cli = makeFakeCli(dir);
    const signals = [];
    const alivePids = new Set([9101, 9102]);
    const activeKey = workerKey("T-ACTIVE-CARD", 1);

    // T-STALLED-CARD has NO worker_key (forcing target_dir fallback) and shares
    // target_dir with T-ACTIVE-CARD.
    enqueueCard(dir, {
      id: "T-STALLED-CARD-worker",
      card: "T-STALLED-CARD",
      role: "worker",
      agent: "Developer",
      actor_kind: "claude",
      round: 1,
      target_dir: sharedDir,
      handoff: "work stalled",
    });
    claimCards(dir, { claimedBy: "worker:T-STALLED-CARD:r1", pid: process.pid, ids: ["T-STALLED-CARD-worker"], now: ago(60 * MIN) });

    const pool = createSessionPool({
      opts: {
        state: join(dir, "supervisor.state.json"),
        home: dir,
        agents: ["Developer"],
        actorKind: "claude",
        cli: cli.script,
        orphanIdleReapMs: 30 * MIN,
        maxOrphanRecoveries: 2,
        cpuSampler: { sample: () => 10 },
        readDiskFreeGb: () => 50,
      },
      now: () => NOW,
      isAlive: (pid) => alivePids.has(pid),
      readCardLiveness: async () => ({
        ok: true,
        status: "in_progress",
        heartbeat_at: ago(25 * MIN),
        claimed_at: ago(60 * MIN),
        delivery_round: 1,
      }),
      processInspector: {
        startToken: (pid) => `tok-${pid}`,
        kill: (pid, sig) => {
          signals.push({ pid, sig });
          alivePids.delete(Math.abs(pid));
        },
        listChildProcesses: () => [],
      },
      orphanGraceMs: 20,
      orphanKillGraceMs: 20,
    });
    t.after(() => pool.stop());
    await pool.start();

    writeFileSync(
      join(dir, "sessions.state.json"),
      JSON.stringify({
        version: 3,
        poolPid: process.pid,
        phase: "running",
        heartbeatAt: ago(1 * MIN),
        projects: {
          // Only T-ACTIVE-CARD's session record exists at sharedDir!
          [activeKey]: {
            kind: "worker-session",
            role: "worker",
            card: "T-ACTIVE-CARD",
            cwd: sharedDir,
            pid: 9101,
            pidStart: "tok-9101",
            startedAt: ago(60 * MIN),
            lastActivityAt: ago(45 * MIN),
            lastUsedAt: ago(45 * MIN),
            status: "running",
          },
          // Also a reviewer record for T-STALLED-CARD at sharedDir (wrong role!).
          "reviewer:T-STALLED-CARD:r1": {
            kind: "worker-session",
            role: "reviewer",
            card: "T-STALLED-CARD",
            cwd: sharedDir,
            pid: 9102,
            pidStart: "tok-9102",
            startedAt: ago(60 * MIN),
            lastActivityAt: ago(45 * MIN),
            lastUsedAt: ago(45 * MIN),
            status: "running",
          },
        },
      }),
    );

    const res = await pool.reapOrphanedSessions();
    assert.equal(res.checked, 0, "must not match another card's or mismatched-role's record via target_dir");
    assert.equal(res.recovered, 0);
    assert.deepEqual(signals, [], "neither T-ACTIVE-CARD (9101) nor reviewer (9102) may be killed");
    assert.equal(alivePids.has(9101), true);
    assert.equal(alivePids.has(9102), true);
  });

  it("reaps an actual live in-memory entry !== null with an in-flight turn without settleOneJob race and cleanly releases inFlightKeys for resume", async (t) => {
    const dir = mkdtempSync(join(tmpdir(), "tp-orphan-live-entry-"));
    const appDir = join(dir, "app");
    mkdirSync(appDir, { recursive: true });
    t.after(() => rmSync(dir, { recursive: true, force: true }));

    const cli = makeFakeCli(dir);
    const logs = [];
    const signals = [];
    const alivePids = new Set([6501]);
    let currentNow = NOW;
    const agoCur = (ms) => new Date(currentNow - ms).toISOString();

    let firstTurnRelease = null;
    const resumedSends = [];
    let opens = 0;

    const fakeKindPool = {
      openSession(openOpts) {
        opens += 1;
        const turnNo = opens;
        if (turnNo === 1) {
          return {
            actorKind: "claude",
            ownsProcess: true,
            get pid() {
              return 6501;
            },
            get exited() {
              return !alivePids.has(6501);
            },
            sessionId: "sid-live-1",
            closed: false,
            lastActivityAt: agoCur(0),
            send() {
              return new Promise((resolve) => {
                firstTurnRelease = resolve;
              });
            },
            async close() {
              alivePids.delete(6501);
              return { ok: true, method: "clean" };
            },
          };
        }
        return {
          actorKind: "claude",
          ownsProcess: true,
          pid: 6502,
          sessionId: openOpts.sessionId ?? "sid-live-fallback",
          closed: false,
          async send(prompt) {
            resumedSends.push({ sessionId: openOpts.sessionId, prompt });
            return { ok: true, sessionId: openOpts.sessionId ?? "sid-live-1" };
          },
          async close() {
            return { ok: true, method: "clean" };
          },
        };
      },
      async close() {},
      size: 0,
    };

    const pool = createSessionPool({
      opts: {
        state: join(dir, "supervisor.state.json"),
        home: dir,
        agents: ["Developer"],
        actorKind: "claude",
        cli: cli.script,
        orphanIdleReapMs: 30 * MIN,
        maxOrphanRecoveries: 2,
        cpuSampler: { sample: () => 10 },
        readDiskFreeGb: () => 50,
      },
      kindPool: fakeKindPool,
      log: (line, meta) => logs.push({ line, meta }),
      now: () => currentNow,
      statMtimeMs: () => null,
      isAlive: (pid) => alivePids.has(pid),
      readCardLiveness: async () => ({
        ok: true,
        status: "in_progress",
        heartbeat_at: agoCur(25 * MIN),
        claimed_at: agoCur(50 * MIN),
        delivery_round: 1,
      }),
      revalidateCard: async () => ({ ok: true, status: "in_progress" }),
      processInspector: {
        startToken: (pid) => (pid === 6501 ? "tok-6501" : null),
        kill: (pid, sig) => {
          signals.push({ pid, sig });
          alivePids.delete(Math.abs(pid));
        },
        listChildProcesses: () => [],
      },
      orphanGraceMs: 20,
      orphanKillGraceMs: 20,
    });
    t.after(() => {
      firstTurnRelease?.({ ok: false, error: "teardown" });
      return pool.stop({ drainMs: 100 });
    });
    await pool.start();

    enqueueCard(dir, {
      id: "T-LIVE-REAP-worker",
      card: "T-LIVE-REAP",
      role: "worker",
      agent: "Developer",
      actor_kind: "claude",
      round: 1,
      target_dir: appDir,
      handoff: "work live",
    });

    // Dispatch genuinely in-flight so pool.sessions has live entry !== null & inFlightKeys is populated.
    await pool.tick({ dispatchOnly: true });
    const key = workerKey("T-LIVE-REAP", 1);
    const liveEntry = pool.sessions.get(key);
    assert.ok(liveEntry, "live in-memory entry must exist in pool.sessions");
    assert.ok(firstTurnRelease, "turn 1 send() is actively in-flight");

    // Advance clock past orphan threshold and reap the live entry!
    currentNow += 40 * MIN;
    const res = await pool.reapOrphanedSessions();
    assert.equal(res.recovered, 1);
    assert.equal(liveEntry.orphanReaping, true, "reaped live entry keeps orphanReaping=true to block settleOneJob race");
    assert.deepEqual(signals, [
      { pid: process.platform === "win32" ? 6501 : -6501, sig: "SIGTERM" },
    ]);
    assert.equal(pool.sessions.has(key), false, "reaped entry evicted from live sessions map");

    // Simulate the killed adapter's send() promise rejecting AFTER reapOrphanedSessions:
    // settleOneJob must yield without wiping the preserved session via forgetSession!
    firstTurnRelease({ ok: false, error: "child exited on SIGTERM" });
    await new Promise((r) => setTimeout(r, 30));

    const persisted = JSON.parse(readFileSync(join(dir, "sessions.state.json"), "utf8"));
    assert.equal(
      persisted.projects?.[key]?.sessionId,
      "sid-live-1",
      "late settleOneJob must not wipe preserved sessionId via forgetSession",
    );

    // Next tick immediately dispatches the resumed row (proving inFlightKeys/inFlightCards were released)!
    await pool.tick();
    assert.equal(resumedSends.length, 1, "resumed row dispatches cleanly after inFlightKeys release");
    assert.equal(resumedSends[0].sessionId, "sid-live-1");
  });

  it("restores entry.orphanReaping and entry.interrupted when SIGKILL leaves a live in-memory survivor, allowing later settlement", async (t) => {
    for (const boardStatus of ["in_progress", "todo"]) {
      const dir = mkdtempSync(join(tmpdir(), `tp-orphan-survivor-${boardStatus}-`));
      const appDir = join(dir, "app");
      mkdirSync(appDir, { recursive: true });
      t.after(() => rmSync(dir, { recursive: true, force: true }));

      const cli = makeFakeCli(dir);
      const signals = [];
      let currentNow = NOW;
      const agoCur = (ms) => new Date(currentNow - ms).toISOString();
      let turnRelease = null;

      const fakeKindPool = {
        openSession() {
          return {
            actorKind: "claude",
            ownsProcess: true,
            pid: 6601,
            exited: false,
            sessionId: "sid-surv-1",
            closed: false,
            lastActivityAt: agoCur(0),
            send() {
              return new Promise((resolve) => {
                turnRelease = resolve;
              });
            },
            async close() {
              return { ok: true, method: "clean" };
            },
          };
        },
        async close() {},
        size: 0,
      };

      const pool = createSessionPool({
        opts: {
          state: join(dir, "supervisor.state.json"),
          home: dir,
          agents: ["Developer"],
          actorKind: "claude",
          cli: cli.script,
          orphanIdleReapMs: 30 * MIN,
          maxOrphanRecoveries: 2,
          cpuSampler: { sample: () => 10 },
          readDiskFreeGb: () => 50,
        },
        kindPool: fakeKindPool,
        now: () => currentNow,
        statMtimeMs: () => null,
        // Unkillable survivor: isAlive stays true even after SIGKILL.
        isAlive: (pid) => pid === 6601,
        readCardLiveness: async () => ({
          ok: true,
          status: boardStatus,
          heartbeat_at: agoCur(25 * MIN),
          claimed_at: agoCur(50 * MIN),
          delivery_round: 1,
        }),
        revalidateCard: async () => ({ ok: true, status: "in_progress" }),
        processInspector: {
          startToken: (pid) => (pid === 6601 ? "tok-6601" : null),
          kill: (pid, sig) => {
            signals.push({ pid, sig });
          },
          listChildProcesses: () => [],
        },
        orphanGraceMs: 15,
        orphanKillGraceMs: 15,
      });
      t.after(() => {
        turnRelease?.({ ok: true, sessionId: "sid-surv-1" });
        return pool.stop({ drainMs: 100 });
      });
      await pool.start();

      enqueueCard(dir, {
        id: "T-SURV-worker",
        card: "T-SURV",
        role: "worker",
        agent: "Developer",
        actor_kind: "claude",
        round: 1,
        target_dir: appDir,
        handoff: "work survivor",
      });

      await pool.tick({ dispatchOnly: true });
      const key = workerKey("T-SURV", 1);
      const liveEntry = pool.sessions.get(key);
      assert.ok(liveEntry);

      currentNow += 40 * MIN;
      const res = await pool.reapOrphanedSessions();
      assert.equal(res.survivors, 1, `${boardStatus}: survivor counted`);
      assert.equal(res.recovered, 0);
      assert.equal(res.interrupted, 0);
      assert.ok(signals.some((s) => s.sig === "SIGKILL"), `${boardStatus}: SIGKILL attempted`);
      assert.equal(
        liveEntry.orphanReaping,
        false,
        `${boardStatus}: entry.orphanReaping must be restored to false on survivor abort`,
      );
      assert.equal(
        liveEntry.interrupted,
        false,
        `${boardStatus}: entry.interrupted must be restored to false on survivor abort`,
      );
      const [stillProcessing] = readCards(dir).value.cards;
      assert.equal(stillProcessing.status, QUEUE_STATUS.PROCESSING);

      // Now simulate the survivor finally finishing on its own: settleOneJob MUST
      // settle the row instead of silently swallowing it!
      turnRelease({ ok: true, sessionId: "sid-surv-1" });
      const deadline = Date.now() + 1000;
      while (Date.now() < deadline) {
        const [cur] = readCards(dir).value.cards;
        if (cur.status !== QUEUE_STATUS.PROCESSING) break;
        await new Promise((r) => setTimeout(r, 15));
      }
      const [settledRow] = readCards(dir).value.cards;
      assert.equal(
        settledRow.status,
        QUEUE_STATUS.DONE,
        `${boardStatus}: late exit after survivor abort must settle the queue row cleanly`,
      );
    }
  });

  it("Layer 3: reapOrphanedSessions converges on closeEntry/markEntryLeaked so sessions & kindPool stay synced with zero dangling handles (TP-0847)", async (t) => {
    const dir = mkdtempSync(join(tmpdir(), "tp-orphan-sync-"));
    const appDir = join(dir, "app");
    mkdirSync(appDir, { recursive: true });
    t.after(() => rmSync(dir, { recursive: true, force: true }));

    const cli = makeFakeCli(dir);
    const table = createFakeProcessTable();
    let currentNow = NOW;
    const agoCur = (ms) => new Date(currentNow - ms).toISOString();
    const releases = new Map();

    // Per-session kindPool where handles stay in `listSessions()` until `handle.close()` is called
    // (simulating the window before OS `exit` callback fires!).
    const kindPool = table.createPerSessionKindPool({
      actorKind: "claude",
      onSend: ({ handle }) =>
        new Promise((resolve) => {
          releases.set(handle.pid, resolve);
        }),
    });

    let boardStatus = "in_progress";
    const pool = createSessionPool({
      opts: {
        state: join(dir, "supervisor.state.json"),
        home: dir,
        agents: ["Developer"],
        actorKind: "claude",
        cli: cli.script,
        orphanIdleReapMs: 30 * MIN,
        maxOrphanRecoveries: 1,
        cpuSampler: { sample: () => 10 },
        readDiskFreeGb: () => 50,
      },
      kindPool,
      now: () => currentNow,
      statMtimeMs: () => null,
      isAlive: table.isAlive,
      readCardLiveness: async () => ({
        ok: true,
        status: boardStatus,
        heartbeat_at: agoCur(25 * MIN),
        claimed_at: agoCur(50 * MIN),
        delivery_round: 1,
      }),
      revalidateCard: async () => ({ ok: true, status: boardStatus }),
      processInspector: table.processInspector,
      orphanGraceMs: 20,
      orphanKillGraceMs: 20,
    });
    t.after(async () => {
      for (const release of releases.values()) release({ ok: false, error: "teardown" });
      await pool.stop({ drainMs: 100 });
    });
    assert.equal((await pool.start()).ok, true);

    // 1. RECOVER_RESUME on live entry: reapVerifiedPids kills OS pid AND closeEntry immediately drops handle from kindPool!
    enqueueCard(dir, {
      id: "T-SYNC-1-worker",
      card: "T-SYNC-1",
      role: "worker",
      agent: "Developer",
      actor_kind: "claude",
      round: 1,
      target_dir: appDir,
      handoff: "run 1",
    });
    await pool.tick({ dispatchOnly: true });
    assert.equal(kindPool.size, 1);
    assert.equal(pool.sessions.size, 1);

    currentNow += 40 * MIN;
    const r1 = await pool.reapOrphanedSessions();
    assert.equal(r1.recovered, 1);
    assert.equal(pool.sessions.size, 0, "reaped entry removed from sessions");
    assert.equal(kindPool.size, 0, "closeEntry must immediately remove reaped handle from kindPool (no desync)");
    table.assertNoProcessLeak(pool, { stateDir: dir, kindPools: [kindPool], label: "after RECOVER_RESUME" });

    // 2. SETTLE on live entry (board is in_review): closeEntry drops from both sessions and kindPool.
    boardStatus = "in_progress";
    await pool.tick({ dispatchOnly: true });
    assert.equal(kindPool.size, 1);
    boardStatus = "in_review";
    currentNow += 40 * MIN;
    const r2 = await pool.reapOrphanedSessions();
    assert.equal(r2.settled, 1);
    assert.equal(pool.sessions.size, 0);
    assert.equal(kindPool.size, 0, "SETTLE must remove handle from kindPool via closeEntry");
    table.assertNoProcessLeak(pool, { stateDir: dir, kindPools: [kindPool], label: "after SETTLE" });

    // 3. Stop pool and assert zero process leak.
    for (const release of releases.values()) release({ ok: false, error: "done" });
    await pool.stop({ drainMs: 100 });
    table.assertNoProcessLeak(pool, { stateDir: dir, kindPools: [kindPool], stopped: true, label: "after stop" });
  });

  it("reapOrphanedSessions reaps a stalled worker together with its non-claude detached descendant process (TP-0854 A4)", async (t) => {
    if (process.platform === "win32") {
      t.skip("POSIX descendant reaping is not supported on win32");
      return;
    }
    const dir = mkdtempSync(join(tmpdir(), "tp-orphan-desc-"));
    const appDir = join(dir, "app");
    mkdirSync(appDir, { recursive: true });
    t.after(() => rmSync(dir, { recursive: true, force: true }));

    const gcPidFile = join(dir, "buildx.pid");
    const gcScript = join(dir, "fake-buildx.mjs");
    const workerScript = join(dir, "fake-worker.mjs");
    writeFileSync(
      gcScript,
      [
        'import { writeFileSync } from "node:fs";',
        'process.on("SIGTERM", () => {});',
        `writeFileSync(${JSON.stringify(gcPidFile)}, String(process.pid));`,
        "setInterval(() => {}, 1000);",
      ].join("\n"),
    );
    writeFileSync(
      workerScript,
      [
        'import { spawn } from "node:child_process";',
        `const gc = spawn(process.execPath, [${JSON.stringify(gcScript)}], { detached: true, stdio: "ignore" });`,
        "gc.unref();",
        'process.on("SIGTERM", () => process.exit(0));',
        "setInterval(() => {}, 1000);",
      ].join("\n"),
    );

    const worker = spawn(process.execPath, [workerScript], { detached: true, stdio: "ignore" });
    let gcPid = null;
    t.after(() => {
      for (const pid of [worker.pid, gcPid]) {
        if (!Number.isInteger(pid) || pid <= 1) continue;
        try { process.kill(-pid, "SIGKILL"); } catch {}
        try { process.kill(pid, "SIGKILL"); } catch {}
      }
    });

    const deadline = Date.now() + 3_000;
    while (Date.now() < deadline) {
      try {
        const raw = readFileSync(gcPidFile, "utf8").trim();
        if (/^\d+$/.test(raw) && pidAlive(Number(raw))) {
          gcPid = Number(raw);
          break;
        }
      } catch {}
      await new Promise((r) => setTimeout(r, 25));
    }
    assert.ok(Number.isInteger(gcPid) && pidAlive(gcPid), "detached non-claude descendant should be alive");

    const cli = makeFakeCli(dir);
    const key = workerKey("T-DESC", 1);
    const token = processStartToken(worker.pid, { noCache: true });

    enqueueCard(dir, {
      id: "T-DESC-worker",
      card: "T-DESC",
      role: "worker",
      agent: "Developer",
      actor_kind: "claude",
      round: 1,
      worker_key: key,
      target_dir: appDir,
      handoff: "work T-DESC",
    });
    claimCards(dir, { claimedBy: key, pid: process.pid, ids: ["T-DESC-worker"], now: ago(60 * MIN) });

    const pool = createSessionPool({
      opts: {
        state: join(dir, "supervisor.state.json"),
        home: dir,
        agents: ["Developer"],
        actorKind: "claude",
        cli: cli.script,
        orphanIdleReapMs: 30 * MIN,
        maxOrphanRecoveries: 2,
        cpuSampler: { sample: () => 10 },
        readDiskFreeGb: () => 50,
      },
      now: () => NOW,
      statMtimeMs: () => null,
      readCardLiveness: async () => ({
        ok: true,
        status: "in_progress",
        heartbeat_at: ago(25 * MIN),
        claimed_at: ago(60 * MIN),
        delivery_round: 1,
      }),
      orphanGraceMs: 80,
      orphanKillGraceMs: 1_500,
    });
    t.after(() => pool.stop());
    await pool.start();

    writeFileSync(
      join(dir, "sessions.state.json"),
      JSON.stringify({
        version: 3,
        poolPid: process.pid,
        phase: "running",
        heartbeatAt: ago(1 * MIN),
        projects: {
          [key]: {
            kind: "worker-session",
            card: "T-DESC",
            round: 1,
            cwd: appDir,
            worktree: appDir,
            pid: worker.pid,
            pidStart: token,
            startedAt: ago(60 * MIN),
            lastActivityAt: ago(40 * MIN),
            lastUsedAt: ago(40 * MIN),
            status: "running",
          },
        },
      }),
    );

    const res = await pool.reapOrphanedSessions();
    assert.equal(res.recovered, 1);
    const killDeadline = Date.now() + 2_000;
    while ((pidAlive(worker.pid) || pidAlive(gcPid)) && Date.now() < killDeadline) {
      await new Promise((r) => setTimeout(r, 25));
    }
    assert.equal(pidAlive(worker.pid), false, "stalled worker PID must be reaped");
    assert.equal(pidAlive(gcPid), false, "detached non-claude descendant must also be reaped");
  });

  it("respects 30m heartbeat_waiting=yes threshold before classifying as orphaned (TP-0862)", () => {
    const nowMs = Date.parse("2026-12-23T19:00:00.000Z");
    const row = { id: "row-wait", card: "T-WAIT", round: 1, startedAt: new Date(nowMs - 60 * MIN).toISOString() };
    const record = { lastActivityAt: new Date(nowMs - 40 * MIN).toISOString() };

    // Heartbeat 20m ago: >10m normal fresh window, but <=30m waiting hold window -> skip
    const holding = classifyOrphanedSession({
      row,
      record,
      board: {
        ok: true,
        status: "in_progress",
        heartbeat_at: new Date(nowMs - 20 * MIN).toISOString(),
        meta: { heartbeat_waiting: "yes" },
      },
      nowMs,
      orphanIdleReapMs: 30 * MIN,
    });
    assert.equal(holding.action, ORPHAN_RECOVERY_ACTION.SKIP);
    assert.equal(holding.reason, "heartbeat_fresh");

    // Heartbeat 35m ago: >30m waiting hold threshold -> recover_resume (trips breaker)
    const expired = classifyOrphanedSession({
      row,
      record,
      board: {
        ok: true,
        status: "in_progress",
        heartbeat_at: new Date(nowMs - 35 * MIN).toISOString(),
        meta: { heartbeat_waiting: "yes" },
      },
      nowMs,
      orphanIdleReapMs: 30 * MIN,
    });
    assert.equal(expired.action, ORPHAN_RECOVERY_ACTION.RECOVER_RESUME);
  });
});
