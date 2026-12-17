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
          alivePids.delete(pid);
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
    assert.equal(ledger.events[0].signal_path, "sigkill");
    assert.equal(ledger.events[1].signal_path, "sigterm");
    assert.equal(ledger.events[2].signal_path, "sigkill");
    assert.ok(logs.some((entry) => entry.meta?.event === "orphan_session_recovered"));
    assert.ok(logs.some((entry) => entry.meta?.event === "orphan_session_escalated"));
  });
});
