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
    const settled = drains.settleInterrupted(gen1, { key: "worker:TP-3:r1", worker: { queueId: gen1.id } });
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
});
