import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";

import { readDeliveryRecords, writeDeliveryRecord } from "../../src/orchestrator/deliveries.mjs";
import { readInterruptRequestIndex, requestInterrupt } from "../../src/orchestrator/interrupts.mjs";
import { enqueueCard, readCards } from "../../src/orchestrator/queue.mjs";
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
});
