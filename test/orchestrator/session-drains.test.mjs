import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";

import { createSessionCapabilities } from "../../src/orchestrator/adapter-capabilities.mjs";
import { readDeliveryRecords, writeDeliveryRecord } from "../../src/orchestrator/deliveries.mjs";
import { readInterruptRequestIndex, requestInterrupt } from "../../src/orchestrator/interrupts.mjs";
import { claimCards, enqueueCard, readCards, requeueCards } from "../../src/orchestrator/queue.mjs";
import { createSessionDrains } from "../../src/orchestrator/session-drains.mjs";
import { createFakeProcessTable } from "./fake-process-table.mjs";

function makeTempDir(t) {
  const dir = mkdtempSync(join(tmpdir(), "tp-session-drains-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

describe("orchestrator/session-drains — interrupt and pending-delivery drains", () => {
  it("drainInterrupts marks a queued row interrupted and removes its request file", async (t) => {
    const dir = makeTempDir(t);
    const enqueued = enqueueCard(dir, {
      id: "TP-1-worker",
      card: "TP-1",
      task_id: "uuid-tp-1",
      role: "worker",
      round: 1,
      target_dir: dir,
      enqueuedAt: "2026-12-07T10:00:00.000Z",
    });
    assert.equal(enqueued.ok, true);

    const req = requestInterrupt(dir, {
      taskId: "uuid-tp-1",
      card: "TP-1",
      from: "in_progress",
      to: "todo",
      requestedAt: "2026-12-07T10:01:00.000Z",
    });
    assert.equal(req.ok, true);

    const ledgerWrites = [];
    let ledger = { version: 1, subagents: [] };
    const drains = createSessionDrains({
      opts: { actorKind: "claude" },
      stateDir: dir,
      sessions: new Map(),
      now: () => Date.parse("2026-12-07T10:02:00.000Z"),
      log: () => {},
      revalidateCard: null,
      getLedger: () => ledger,
      setLedger: (next) => {
        ledger = next;
      },
      writeLedgerState: () => {
        ledgerWrites.push(ledger);
      },
      markRowInterrupted: () => {},
      clearRowInterrupted: () => {},
      forgetSession: () => {},
      closeEntry: async () => {},
    });

    const outcome = await drains.drainInterrupts();
    assert.equal(outcome.ok, true);
    assert.equal(outcome.pending, 1);
    assert.equal(readCards(dir).value.cards[0].status, "interrupted");
    assert.equal(readInterruptRequestIndex(dir).files.length, 0);
    assert.equal(ledgerWrites.length, 1);
  });

  it("drainDeliveries completes an unfinished row from its delivery witness and removes the witness", async (t) => {
    const dir = makeTempDir(t);
    enqueueCard(dir, {
      id: "TP-2-worker",
      card: "TP-2",
      role: "worker",
      round: 1,
      target_dir: dir,
    });
    const written = writeDeliveryRecord(dir, {
      id: "TP-2-worker",
      card: "TP-2",
      role: "worker",
      round: 1,
      outcome: "completed",
      report: "done cleanly",
      at: "2026-12-07T10:05:00.000Z",
    });
    assert.equal(written.ok, true);

    let ledger = { version: 1, subagents: [] };
    const drains = createSessionDrains({
      opts: { actorKind: "claude" },
      stateDir: dir,
      sessions: new Map(),
      now: () => Date.parse("2026-12-07T10:06:00.000Z"),
      log: () => {},
      revalidateCard: null,
      getLedger: () => ledger,
      setLedger: (next) => {
        ledger = next;
      },
      writeLedgerState: () => {},
      markRowInterrupted: () => {},
      clearRowInterrupted: () => {},
      forgetSession: () => {},
      closeEntry: async () => {},
    });

    const outcome = await drains.drainDeliveries();
    assert.equal(outcome.ok, true);
    assert.equal(outcome.applied, 1);
    assert.equal(readCards(dir).value.cards[0].status, "done");
    assert.equal(readDeliveryRecords(dir).records.length, 0);
  });

  it("settleInterrupted and abortEntry skip forgetSession/closeEntry/consume when superseded by gen 2 (BM-08)", async (t) => {
    const dir = makeTempDir(t);
    const enq = enqueueCard(dir, {
      id: "TP-3-worker",
      card: "TP-3",
      task_id: "uuid-tp-3",
      role: "worker",
      round: 1,
      worker_key: "worker:TP-3:r1",
      target_dir: dir,
      enqueuedAt: "2026-12-07T10:00:00.000Z",
    });
    assert.equal(enq.ok, true);

    // Claim gen 1, capture stale snapshot, then supersede to gen 2.
    const [gen1] = claimCards(dir, { claimedBy: dir, pid: 11111, limit: 1, now: "2026-12-07T10:01:00.000Z" }).cards;
    assert.equal(gen1.dispatch_gen, 1);
    requeueCards(dir, [gen1.id], {
      error: "recovered",
      expectedGeneration: gen1.dispatch_gen,
      expectedDispatchedAt: gen1.dispatchedAt,
    });
    const [gen2] = claimCards(dir, { claimedBy: dir, pid: 22222, limit: 1, now: "2026-12-07T10:02:00.000Z" }).cards;
    assert.equal(gen2.dispatch_gen, 2);

    const req = requestInterrupt(dir, {
      taskId: "uuid-tp-3",
      card: "TP-3",
      from: "in_progress",
      to: "todo",
      requestedAt: "2026-12-07T10:02:30.000Z",
    });
    assert.equal(req.ok, true);

    const forgotten = [];
    const closed = [];
    const ledgerWrites = [];
    const persisted = [];
    let ledger = { version: 1, subagents: [] };
    const drains = createSessionDrains({
      opts: { actorKind: "claude" },
      stateDir: dir,
      sessions: new Map(),
      now: () => Date.parse("2026-12-07T10:03:00.000Z"),
      log: () => {},
      revalidateCard: null,
      getLedger: () => ledger,
      setLedger: (next) => {
        ledger = next;
      },
      writeLedgerState: () => {
        ledgerWrites.push(ledger);
      },
      markRowInterrupted: () => {},
      clearRowInterrupted: () => {},
      forgetSession: (key) => {
        forgotten.push(key);
      },
      closeEntry: async (entry) => {
        closed.push(entry.key);
      },
      persistState: () => {
        persisted.push(true);
      },
    });

    // 1. Stale gen-1 settleInterrupted must not wipe gen-2's session or ledger.
    const settled = await drains.settleInterrupted(gen1, { key: "worker:TP-3:r1", worker: { queueId: gen1.id } });
    assert.equal(settled.updated, 0);
    assert.deepEqual(settled.staleIds, [gen1.id]);
    assert.equal(forgotten.length, 0, "stale settleInterrupted must not call forgetSession");
    assert.equal(ledgerWrites.length, 0, "stale settleInterrupted must not write interrupt to ledger");
    assert.equal(persisted.length, 0, "stale settleInterrupted must not persist stale state");

    // 2. Stale gen-1 abortEntry must not closeEntry, forgetSession, or delete interrupt request file.
    const aborted = await drains.abortEntry(
      { key: "worker:TP-3:r1", worker: { queueId: gen1.id }, handle: { interrupt: async () => {} } },
      gen1,
      req.file,
    );
    assert.equal(aborted.ok, false, "stale abortEntry must report refusal");
    assert.equal(closed.length, 0, "stale abortEntry must not call closeEntry");
    assert.equal(forgotten.length, 0, "stale abortEntry must not call forgetSession");
    assert.equal(ledgerWrites.length, 0, "stale abortEntry must not write interrupt to ledger");
    assert.equal(readInterruptRequestIndex(dir).files.length, 1, "interrupt request file must stay unconsumed");
    assert.equal(readCards(dir).value.cards[0].dispatch_gen, 2);
    assert.equal(readCards(dir).value.cards[0].status, "processing");
  });

  it("drainInterrupts skips forgetSession and keeps request file when a concurrent gen-2 takeover races completeCards (BM-08)", async (t) => {
    const dir = makeTempDir(t);
    const enq = enqueueCard(dir, {
      id: "TP-4-worker",
      card: "TP-4",
      task_id: "uuid-tp-4",
      role: "worker",
      round: 1,
      worker_key: "worker:TP-4:r1",
      target_dir: dir,
      enqueuedAt: "2026-12-07T10:00:00.000Z",
    });
    assert.equal(enq.ok, true);

    const [gen1] = claimCards(dir, { claimedBy: dir, pid: 999991, limit: 1, now: "2026-12-07T10:01:00.000Z" }).cards;
    assert.equal(gen1.dispatch_gen, 1);

    const req = requestInterrupt(dir, {
      taskId: "uuid-tp-4",
      card: "TP-4",
      from: "in_progress",
      to: "todo",
      requestedAt: "2026-12-07T10:01:55.000Z",
    });
    assert.equal(req.ok, true);

    const forgotten = [];
    const ledgerWrites = [];
    let ledger = { version: 1, subagents: [] };
    const drains = createSessionDrains({
      opts: { actorKind: "claude" },
      stateDir: dir,
      sessions: new Map(),
      isAlive: () => false,
      now: () => Date.parse("2026-12-07T10:02:00.000Z"),
      log: () => {},
      revalidateCard: null,
      getLedger: () => ledger,
      setLedger: (next) => {
        ledger = next;
      },
      writeLedgerState: () => {
        ledgerWrites.push(ledger);
      },
      markRowInterrupted: (row) => {
        // Simulate gen 2 superseding gen 1 between readCards and completeCards.
        requeueCards(dir, [row.id], {
          error: "recovered",
          expectedGeneration: row.dispatch_gen,
          expectedDispatchedAt: row.dispatchedAt,
        });
        claimCards(dir, { claimedBy: dir, pid: 22222, limit: 1, now: "2026-12-07T10:02:00.000Z" });
      },
      clearRowInterrupted: () => {},
      forgetSession: (key) => {
        forgotten.push(key);
      },
      closeEntry: async () => {},
    });

    const outcome = await drains.drainInterrupts();
    assert.equal(outcome.interrupted, 0, "stale interrupt must not be counted as interrupted");
    assert.equal(outcome.skipped, 1, "stale interrupt must be counted as skipped");
    assert.equal(forgotten.length, 0, "stale interrupt drain must not call forgetSession");
    assert.equal(ledgerWrites.length, 0, "stale interrupt drain must not record interrupt in ledger");
    assert.equal(readInterruptRequestIndex(dir).files.length, 1, "interrupt request file must not be consumed");
    assert.equal(readCards(dir).value.cards[0].dispatch_gen, 2);
    assert.equal(readCards(dir).value.cards[0].status, "processing");
  });

  it("abortEntry handles an adapter with undeclared interrupt capability fail-closed and still closes the row", async (t) => {
    const dir = makeTempDir(t);
    enqueueCard(dir, {
      id: "TP-4-worker",
      card: "TP-4",
      task_id: "uuid-tp-4",
      role: "worker",
      round: 1,
      target_dir: dir,
      enqueuedAt: "2026-12-07T10:00:00.000Z",
    });
    const claimed = claimCards(dir, { claimedBy: dir, pid: 11111, limit: 1, now: "2026-12-07T10:00:01.000Z" });
    const row = claimed.cards[0];
    let ledger = { version: 1, subagents: [] };
    const logs = [];
    const closed = [];
    const forgotten = [];

    const drains = createSessionDrains({
      stateDir: dir,
      opts: { actorKind: "custom-minimal" },
      sessions: new Map(),
      now: () => Date.parse("2026-12-07T10:00:05.000Z"),
      log: (msg, meta) => logs.push({ msg, meta }),
      revalidateCard: null,
      getLedger: () => ledger,
      setLedger: (next) => {
        ledger = next;
      },
      writeLedgerState: () => {},
      markRowInterrupted: () => {},
      clearRowInterrupted: () => {},
      forgetSession: (key) => forgotten.push(key),
      closeEntry: async (entry) => closed.push(entry.key),
    });

    const res = await drains.abortEntry(
      {
        key: "worker:TP-4:r1",
        worker: { queueId: row.id },
        handle: {
          actorKind: "custom-minimal",
          capabilities: createSessionCapabilities({}),
        },
      },
      row,
      null,
    );
    assert.equal(res.ok, true);
    assert.equal(
      logs.some((entry) => entry.meta?.event === "interrupt_capability_unsupported"),
      true,
      "undeclared interrupt capability must log explicit fail-closed warning",
    );
    assert.deepEqual(closed, ["worker:TP-4:r1"]);
    assert.deepEqual(forgotten, ["worker:TP-4:r1"]);
    assert.equal(readCards(dir).value.cards[0].status, "interrupted");
  });

  it("drainDeliveries closes lingering running board sessions after redelivering COMPLETED records (TP-0806)", async (t) => {
    const dir = makeTempDir(t);
    // Card 1: entry already absent from in-memory sessions (restart / eviction path).
    enqueueCard(dir, {
      id: "QM-0293-worker",
      card: "QM-0293",
      role: "worker",
      agent: "Developer",
      actor_kind: "claude",
      worker_key: "worker:QM-0293:r1",
      round: 1,
      target_dir: dir,
    });
    writeDeliveryRecord(dir, {
      id: "QM-0293-worker",
      card: "QM-0293",
      role: "worker",
      round: 1,
      outcome: "completed",
      report: "done",
      sessionKey: "worker:QM-0293:r1",
      actorKind: "claude",
      at: "2026-12-14T06:25:39.000Z",
    });

    // Card 2: entry still in sessions with boardSession.status === "running" (missed settle close).
    enqueueCard(dir, {
      id: "QM-0294-reviewer",
      card: "QM-0294",
      role: "reviewer",
      agent: "Reviewer",
      actor_kind: "claude",
      worker_key: "reviewer:QM-0294:r1",
      round: 1,
      target_dir: dir,
    });
    writeDeliveryRecord(dir, {
      id: "QM-0294-reviewer",
      card: "QM-0294",
      role: "reviewer",
      round: 1,
      outcome: "completed",
      report: "VERDICT: APPROVE",
      sessionKey: "reviewer:QM-0294:r1",
      actorKind: "claude",
      at: "2026-12-14T06:26:00.000Z",
    });

    // Card 3: entry already closed in memory — must not issue a redundant close call.
    enqueueCard(dir, {
      id: "QM-0295-worker",
      card: "QM-0295",
      role: "worker",
      agent: "Developer",
      actor_kind: "claude",
      worker_key: "worker:QM-0295:r1",
      round: 1,
      target_dir: dir,
    });
    writeDeliveryRecord(dir, {
      id: "QM-0295-worker",
      card: "QM-0295",
      role: "worker",
      round: 1,
      outcome: "completed",
      report: "already closed",
      sessionKey: "worker:QM-0295:r1",
      actorKind: "claude",
      at: "2026-12-14T06:26:10.000Z",
    });

    const runningEntry = {
      key: "reviewer:QM-0294:r1",
      busy: false,
      actorKind: "claude",
      worker: { queueId: "QM-0294-reviewer", card: "QM-0294", agent: "Reviewer" },
      boardSession: { seg: "reviewer", status: "running" },
    };
    const alreadyClosedEntry = {
      key: "worker:QM-0295:r1",
      busy: false,
      actorKind: "claude",
      worker: { queueId: "QM-0295-worker", card: "QM-0295", agent: "Developer" },
      boardSession: { seg: "worker", status: "closed" },
    };
    const sessions = new Map([
      [runningEntry.key, runningEntry],
      [alreadyClosedEntry.key, alreadyClosedEntry],
    ]);

    const boardCloses = [];
    const entryCloses = [];
    let ledger = { version: 1, subagents: [] };
    const drains = createSessionDrains({
      opts: { actorKind: "claude" },
      stateDir: dir,
      sessions,
      now: () => Date.parse("2026-12-14T06:27:00.000Z"),
      log: () => {},
      revalidateCard: null,
      getLedger: () => ledger,
      setLedger: (next) => {
        ledger = next;
      },
      writeLedgerState: () => {},
      markRowInterrupted: () => {},
      clearRowInterrupted: () => {},
      forgetSession: () => {},
      closeEntry: async () => {},
      closeBoardSession: (entry, status) => {
        entryCloses.push({ key: entry.key, status });
        entry.boardSession.status = "closed";
      },
      boardSession: {
        close: (payload) => {
          boardCloses.push(payload);
          return { ok: true };
        },
      },
    });

    const outcome = await drains.drainDeliveries();
    assert.equal(outcome.ok, true);
    assert.equal(outcome.applied, 3);
    assert.deepEqual(boardCloses, [
      {
        card: "QM-0293",
        seg: "worker",
        owner: "Developer",
        ownerKind: "claude",
        failed: false,
      },
    ]);
    assert.deepEqual(entryCloses, [{ key: "reviewer:QM-0294:r1", status: "closed" }]);
    assert.equal(runningEntry.boardSession.status, "closed");
    assert.equal(readDeliveryRecords(dir).records.length, 0);
  });

  it("drainDeliveries closes lingering running board session as failed on FAILED redelivery (TP-0806)", async (t) => {
    const dir = makeTempDir(t);
    enqueueCard(dir, {
      id: "QM-0296-worker",
      card: "QM-0296",
      role: "worker",
      agent: "Developer",
      actor_kind: "claude",
      worker_key: "worker:QM-0296:r1",
      round: 1,
      target_dir: dir,
    });
    writeDeliveryRecord(dir, {
      id: "QM-0296-worker",
      card: "QM-0296",
      role: "worker",
      round: 1,
      outcome: "failed",
      error: "turn failed",
      sessionKey: "worker:QM-0296:r1",
      actorKind: "claude",
      at: "2026-12-14T06:28:00.000Z",
    });

    const boardCloses = [];
    let ledger = { version: 1, subagents: [] };
    const drains = createSessionDrains({
      opts: { actorKind: "claude" },
      stateDir: dir,
      sessions: new Map(),
      now: () => Date.parse("2026-12-14T06:29:00.000Z"),
      log: () => {},
      revalidateCard: null,
      getLedger: () => ledger,
      setLedger: (next) => {
        ledger = next;
      },
      writeLedgerState: () => {},
      markRowInterrupted: () => {},
      clearRowInterrupted: () => {},
      forgetSession: () => {},
      closeEntry: async () => {},
      boardSession: {
        close: (payload) => {
          boardCloses.push(payload);
          return { ok: true };
        },
      },
    });

    const outcome = await drains.drainDeliveries();
    assert.equal(outcome.ok, true);
    assert.equal(outcome.applied, 1);
    assert.deepEqual(boardCloses, [
      {
        card: "QM-0296",
        seg: "worker",
        owner: "Developer",
        ownerKind: "claude",
        failed: true,
      },
    ]);
  });

  it("drainInterrupts closes active session handles on terminal and pending rows instead of only calling forgetSession (TP-0843)", async (t) => {
    const dir = makeTempDir(t);
    // 1. Terminal row with a live idle session still in `sessions`.
    enqueueCard(dir, {
      id: "TP-843-TERM-worker",
      card: "TP-843-TERM",
      task_id: "uuid-tp-843-term",
      role: "worker",
      round: 1,
      worker_key: "worker:TP-843-TERM:r1",
      target_dir: dir,
      enqueuedAt: "2026-12-20T00:00:00.000Z",
    });
    const [claimedTerm] = claimCards(dir, { claimedBy: dir, pid: process.pid, limit: 1 }).cards;
    // Complete it via drainDeliveries or queue write so it is terminal (`done`).
    writeDeliveryRecord(dir, {
      id: claimedTerm.id,
      card: "TP-843-TERM",
      role: "worker",
      round: 1,
      outcome: "completed",
      report: "ok",
      at: "2026-12-20T00:01:00.000Z",
    });

    // 2. Pending row with a live idle session still in `sessions` (same-round re-dispatch).
    enqueueCard(dir, {
      id: "TP-843-PEND-worker",
      card: "TP-843-PEND",
      task_id: "uuid-tp-843-pend",
      role: "worker",
      round: 1,
      worker_key: "worker:TP-843-PEND:r1",
      target_dir: dir,
      enqueuedAt: "2026-12-20T00:00:00.000Z",
    });

    const termEntry = {
      key: "worker:TP-843-TERM:r1",
      worker: { queueId: "TP-843-TERM-worker", card: "TP-843-TERM" },
      handle: { pid: 55101, closed: false, exited: false, close: async () => ({ ok: true, method: "clean" }) },
    };
    const pendEntry = {
      key: "worker:TP-843-PEND:r1",
      worker: { queueId: "TP-843-PEND-worker", card: "TP-843-PEND" },
      handle: { pid: 55102, closed: false, exited: false, close: async () => ({ ok: true, method: "clean" }) },
    };
    const sessions = new Map([
      [termEntry.key, termEntry],
      [pendEntry.key, pendEntry],
    ]);

    const events = [];
    let ledger = { version: 1, subagents: [] };
    const drains = createSessionDrains({
      opts: { actorKind: "claude" },
      stateDir: dir,
      sessions,
      now: () => Date.parse("2026-12-20T00:05:00.000Z"),
      log: () => {},
      revalidateCard: null,
      getLedger: () => ledger,
      setLedger: (next) => {
        ledger = next;
      },
      writeLedgerState: () => {},
      markRowInterrupted: () => {},
      clearRowInterrupted: () => {},
      closeEntry: async (entry, opts) => {
        events.push({ op: "closeEntry", key: entry.key, dropSession: opts?.dropSession });
        sessions.delete(entry.key);
        return { ok: true, leaked: false };
      },
      forgetSession: async (key) => {
        events.push({ op: "forgetSession", key });
      },
    });

    // Walk TP-843-TERM to terminal (`done`) first.
    await drains.drainDeliveries();
    assert.equal(readCards(dir).value.cards.find((c) => c.card === "TP-843-TERM").status, "done");

    requestInterrupt(dir, {
      taskId: "uuid-tp-843-term",
      card: "TP-843-TERM",
      from: "in_progress",
      to: "todo",
      requestedAt: "2026-12-20T00:02:00.000Z",
    });
    requestInterrupt(dir, {
      taskId: "uuid-tp-843-pend",
      card: "TP-843-PEND",
      from: "in_progress",
      to: "todo",
      requestedAt: "2026-12-20T00:02:00.000Z",
    });

    const outcome = await drains.drainInterrupts();
    assert.equal(outcome.ok, true);
    assert.equal(outcome.pending, 1);
    assert.equal(sessions.size, 0);
    const termCloseIdx = events.findIndex((e) => e.op === "closeEntry" && e.key === "worker:TP-843-TERM:r1");
    const termForgetIdx = events.findIndex((e) => e.op === "forgetSession" && e.key === "worker:TP-843-TERM:r1");
    assert.ok(termCloseIdx !== -1, "terminal interrupt branch must invoke closeEntry for live session");
    assert.ok(termCloseIdx < termForgetIdx, "closeEntry must run before forgetSession on terminal branch");
    const pendCloseIdx = events.findIndex((e) => e.op === "closeEntry" && e.key === "worker:TP-843-PEND:r1");
    const pendForgetIdx = events.findIndex((e) => e.op === "forgetSession" && e.key === "worker:TP-843-PEND:r1");
    assert.ok(pendCloseIdx !== -1, "pending interrupt branch must invoke closeEntry for live session");
    assert.ok(pendCloseIdx < pendForgetIdx, "closeEntry must run before forgetSession on pending branch");
  });

  it("settleInterrupted closes active entry via closeEntry and abortEntry marks leaked tombstone on close timeout (TP-0843)", async (t) => {
    const dir = makeTempDir(t);
    enqueueCard(dir, {
      id: "TP-843-SETTLE-worker",
      card: "TP-843-SETTLE",
      task_id: "uuid-tp-843-settle",
      role: "worker",
      round: 1,
      worker_key: "worker:TP-843-SETTLE:r1",
      target_dir: dir,
      enqueuedAt: "2026-12-20T00:00:00.000Z",
    });
    const [settleRow] = claimCards(dir, { claimedBy: dir, pid: process.pid, limit: 1 }).cards;

    enqueueCard(dir, {
      id: "TP-843-ABORT-worker",
      card: "TP-843-ABORT",
      task_id: "uuid-tp-843-abort",
      role: "worker",
      round: 1,
      worker_key: "worker:TP-843-ABORT:r1",
      target_dir: dir,
      enqueuedAt: "2026-12-20T00:00:00.000Z",
    });
    const [abortRow] = claimCards(dir, { claimedBy: dir, pid: process.pid, limit: 1 }).cards;

    const settleEntry = {
      key: "worker:TP-843-SETTLE:r1",
      worker: { queueId: settleRow.id, card: "TP-843-SETTLE" },
      handle: { pid: 55201, closed: false, exited: false, close: async () => ({ ok: true }) },
    };
    const abortEntryObj = {
      key: "worker:TP-843-ABORT:r1",
      worker: { queueId: abortRow.id, card: "TP-843-ABORT" },
      handle: { pid: 55202, closed: false, exited: false, interrupt: async () => {} },
    };
    const sessions = new Map([
      [settleEntry.key, settleEntry],
      [abortEntryObj.key, abortEntryObj],
    ]);

    const calls = [];
    const leakedMarked = [];
    let releaseHungClose = null;
    let ledger = { version: 1, subagents: [] };
    const drains = createSessionDrains({
      opts: { actorKind: "claude" },
      stateDir: dir,
      sessions,
      now: () => Date.parse("2026-12-20T00:05:00.000Z"),
      log: () => {},
      revalidateCard: null,
      getLedger: () => ledger,
      setLedger: (next) => {
        ledger = next;
      },
      writeLedgerState: () => {},
      markRowInterrupted: () => {},
      clearRowInterrupted: () => {},
      interruptSettleMs: 30,
      closeEntry: async (entry, opts) => {
        calls.push({ op: "closeEntry", key: entry.key, dropSession: opts?.dropSession });
        if (entry.key === abortEntryObj.key) {
          await new Promise((resolve) => {
            releaseHungClose = resolve;
          });
          return { ok: false, leaked: true };
        }
        sessions.delete(entry.key);
        return { ok: true, leaked: false };
      },
      markEntryLeaked: (entry, opts) => {
        leakedMarked.push({ key: entry.key, dropSession: opts?.dropSession, reason: opts?.reason });
        sessions.delete(entry.key);
      },
      forgetSession: async (key) => {
        calls.push({ op: "forgetSession", key });
      },
    });

    // 1. settleInterrupted must closeEntry before forgetSession.
    const settled = await drains.settleInterrupted(settleRow, settleEntry);
    assert.equal(settled.ok, true);
    const sCloseIdx = calls.findIndex((c) => c.op === "closeEntry" && c.key === settleEntry.key);
    const sForgetIdx = calls.findIndex((c) => c.op === "forgetSession" && c.key === settleEntry.key);
    assert.ok(sCloseIdx !== -1, "settleInterrupted must close active entry via closeEntry");
    assert.ok(sCloseIdx < sForgetIdx, "settleInterrupted must closeEntry before forgetSession");

    // 2. abortEntry when closeEntry exceeds interruptSettleMs must mark leaked tombstone and NOT silently drop it.
    const aborted = await drains.abortEntry(abortEntryObj, abortRow, null);
    assert.equal(aborted.ok, true);
    assert.equal(leakedMarked.length, 1, "timed-out abortEntry close must persist leaked tombstone");
    assert.equal(leakedMarked[0].key, abortEntryObj.key);
    assert.equal(leakedMarked[0].dropSession, true);
    assert.equal(
      calls.some((c) => c.op === "forgetSession" && c.key === abortEntryObj.key),
      false,
      "timed-out abortEntry must not blindly call forgetSession over an unconfirmed close",
    );
    releaseHungClose?.();
  });

  it("Layer 3 zero-leak matrix: drainInterrupts and abortEntry preserve sessions/kindPool parity and leave zero leaked processes (TP-0847)", async (t) => {
    const dir = makeTempDir(t);
    const table = createFakeProcessTable();
    let hangPid = null;
    const kindPool = table.createPerSessionKindPool({
      actorKind: "claude",
      shouldHangClose: (proc) => proc.pid === hangPid,
    });

    const sessions = new Map();
    const projects = {};
    const openTracked = (key, card, queueId) => {
      const handle = kindPool.openSession({ cwd: dir });
      const entry = {
        key,
        cwd: dir,
        actorKind: "claude",
        handle,
        worker: { card, queueId, status: "idle" },
      };
      sessions.set(key, entry);
      projects[key] = {
        actorKind: "claude",
        cwd: dir,
        card,
        pid: handle.pid,
        pidStart: table.startToken(handle.pid),
        leaked: false,
      };
      return entry;
    };

    // 1. Terminal row with live idle handle -> closed cleanly.
    const termEntry = openTracked("worker:TP-M1:r1", "TP-M1", "TP-M1-worker");
    enqueueCard(dir, {
      id: "TP-M1-worker",
      card: "TP-M1",
      task_id: "uuid-m1",
      role: "worker",
      round: 1,
      worker_key: termEntry.key,
      target_dir: dir,
      enqueuedAt: "2026-12-20T00:00:00.000Z",
    });
    const claimedM1 = claimCards(dir, { claimedBy: dir, pid: process.pid, limit: 1 });
    assert.equal(claimedM1.cards.length, 1);
    const m1Row = claimedM1.cards[0];

    // 2. Live abortEntry with hanging close -> bounded timeout marks leaked tombstone!
    const hangEntry = openTracked("worker:TP-M2:r1", "TP-M2", "TP-M2-worker");
    hangPid = hangEntry.handle.pid;
    enqueueCard(dir, {
      id: "TP-M2-worker",
      card: "TP-M2",
      task_id: "uuid-m2",
      role: "worker",
      round: 1,
      worker_key: hangEntry.key,
      target_dir: dir,
      enqueuedAt: "2026-12-20T00:00:00.000Z",
    });
    const claimedM2 = claimCards(dir, { claimedBy: dir, pid: process.pid, limit: 1 });
    const m2Row = claimedM2.cards[0];

    let ledger = { version: 1, subagents: [] };
    const poolFacade = {
      sessions,
      status: () => ({ projects }),
    };
    const drains = createSessionDrains({
      opts: { actorKind: "claude" },
      stateDir: dir,
      sessions,
      now: () => Date.parse("2026-12-20T00:05:00.000Z"),
      log: () => {},
      isAlive: table.isAlive,
      getLedger: () => ledger,
      setLedger: (next) => {
        ledger = next;
      },
      writeLedgerState: () => {},
      markRowInterrupted: () => {},
      clearRowInterrupted: () => {},
      interruptSettleMs: 25,
      closeEntry: async (entry, { dropSession = true } = {}) => {
        await entry.handle.close();
        if (sessions.get(entry.key) === entry) sessions.delete(entry.key);
        if (dropSession) delete projects[entry.key];
        return { ok: true, leaked: false };
      },
      markEntryLeaked: (entry) => {
        const pid = entry.handle.pid;
        if (sessions.get(entry.key) === entry) sessions.delete(entry.key);
        projects[entry.key] = {
          ...(projects[entry.key] ?? {}),
          pid,
          pidStart: table.startToken(pid),
          leaked: true,
        };
      },
      forgetSession: async (key) => {
        const live = sessions.get(key);
        if (live) {
          await live.handle.close();
          sessions.delete(key);
        }
        delete projects[key];
      },
    });

    // Cleanly settle M1 via settleInterrupted -> zero leaks, handle dropped from both tables.
    const r1 = await drains.settleInterrupted(m1Row, termEntry);
    assert.equal(r1.ok, true);
    assert.equal(table.isAlive(termEntry.handle.pid), false, "M1 fake process must be dead");
    table.assertNoProcessLeak(poolFacade, { kindPools: [kindPool], label: "after settleInterrupted M1" });

    // Abort M2 with hung close -> bounded timeout records leaked tombstone with pid+pidStart!
    const r2 = await drains.abortEntry(hangEntry, m2Row, null);
    assert.equal(r2.ok, true);
    assert.equal(sessions.has(hangEntry.key), false);
    assert.equal(projects[hangEntry.key]?.leaked, true);
    assert.equal(projects[hangEntry.key]?.pid, hangPid);
    // Because the handle hung inside close(), remove from kindPool only to verify tombstone accounting:
    table.assertNoProcessLeak(poolFacade, {
      allowLeakedTombstones: true,
      stopped: true,
      label: "after hung abortEntry M2",
    });
  });
});
