/**
 * The loop's 待交付 (pending delivery) store: one record per queue row, written
 * inside the queue lock before the row walks terminal, consumed by the
 * 补交付 (redelivery) drain. This file owns the record store; the walk-side
 * ordering lives with `queue.mjs`, the drain with the session pool.
 *
 * Run with: node --test
 */

import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";

import { DELIVERY_OUTCOME, DELIVERY_OUTCOMES, STATE_FILES } from "../../src/foundation/loop-state.mjs";
import {
  deliveriesDir,
  readDeliveryRecords,
  removeDeliveryRecord,
  writeDeliveryRecord,
} from "../../src/orchestrator/deliveries.mjs";
import { WORKER_TRANSCRIPT_TURN_CHARS } from "../../src/orchestrator/worker-session.mjs";

function dirFor(t) {
  const dir = mkdtempSync(join(tmpdir(), "tp-deliveries-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

const record = (over = {}) => ({
  id: "T-1-worker",
  card: "T-1",
  role: "worker",
  round: 1,
  outcome: "completed",
  report: "did the work",
  ...over,
});

describe("delivery records", () => {
  it("declares the deliveries directory beside the other loop state files", () => {
    assert.equal(STATE_FILES.deliveries, "deliveries");
    assert.equal(deliveriesDir("/state"), join("/state", "deliveries"));
  });

  it("writes and reads back one record per queue row id", (t) => {
    const dir = dirFor(t);
    const written = writeDeliveryRecord(dir, record());
    assert.equal(written.ok, true, written.error);
    assert.equal(written.file, join(deliveriesDir(dir), "T-1-worker.json"));

    const index = readDeliveryRecords(dir);
    assert.deepEqual(index.corrupt, []);
    assert.equal(index.records.length, 1);
    const entry = index.records[0];
    assert.equal(entry.id, "T-1-worker");
    assert.equal(entry.card, "T-1");
    assert.equal(entry.role, "worker");
    assert.equal(entry.round, 1);
    assert.equal(entry.outcome, "completed");
    assert.equal(entry.report, "did the work");
    assert.equal(entry.file, written.file);
    assert.equal(typeof entry.at, "string");
  });

  it("overwrites the record when the same row walks terminal again", (t) => {
    const dir = dirFor(t);
    assert.equal(writeDeliveryRecord(dir, record({ round: 1 })).ok, true);
    assert.equal(writeDeliveryRecord(dir, record({ round: 2, report: "again" })).ok, true);
    const index = readDeliveryRecords(dir);
    assert.equal(index.records.length, 1);
    assert.equal(index.records[0].round, 2);
    assert.equal(index.records[0].report, "again");
  });

  it("accepts exactly the loop-state outcome vocabulary — one source, not a re-spelled list", (t) => {
    // TP-0637 — the record's outcome words are declared once, in the loop's
    // vocabulary module (`loop-state.mjs`), and the store validates membership
    // against that declaration. A word spelled here again would be a second
    // source the business-strings gate exists to prevent.
    assert.deepEqual([...DELIVERY_OUTCOMES], Object.values(DELIVERY_OUTCOME));
    const dir = dirFor(t);
    for (const outcome of Object.values(DELIVERY_OUTCOME)) {
      const written = writeDeliveryRecord(dir, record({ id: `T-${outcome}`, outcome }));
      assert.equal(written.ok, true, `expected "${outcome}" to be a known outcome`);
    }
  });

  it("refuses a record without a row id, a card, a known outcome or a safe id", (t) => {
    const dir = dirFor(t);
    for (const bad of [
      record({ id: "" }),
      record({ card: "" }),
      record({ outcome: "pending" }),
      record({ id: "../escape" }),
      record({ hold: {} }),
    ]) {
      const written = writeDeliveryRecord(dir, bad);
      assert.equal(written.ok, false, `expected a refusal for ${JSON.stringify(bad)}`);
    }
    assert.deepEqual(readDeliveryRecords(dir).records, [], "nothing was written");
  });

  it("drops a corrupt record file and reports it", (t) => {
    const dir = dirFor(t);
    const file = join(deliveriesDir(dir), "T-1-worker.json");
    mkdirSync(deliveriesDir(dir), { recursive: true });
    writeFileSync(file, "{ not json", "utf8");
    const index = readDeliveryRecords(dir);
    assert.equal(index.records.length, 0);
    assert.equal(index.corrupt.length, 1);
    assert.equal(existsSync(file), false, "a corrupt record never taxes a later read");
  });

  it("clips the report to the worker turn bound", (t) => {
    const dir = dirFor(t);
    writeDeliveryRecord(dir, record({ report: "x".repeat(WORKER_TRANSCRIPT_TURN_CHARS + 500) }));
    const [entry] = readDeliveryRecords(dir).records;
    assert.equal(entry.report.length, WORKER_TRANSCRIPT_TURN_CHARS);
  });

  it("removes a delivered record; removing a missing one is a success", (t) => {
    const dir = dirFor(t);
    writeDeliveryRecord(dir, record());
    assert.equal(removeDeliveryRecord(dir, "T-1-worker").ok, true);
    assert.deepEqual(readDeliveryRecords(dir).records, []);
    assert.equal(removeDeliveryRecord(dir, "T-1-worker").ok, true, "already gone");
    assert.equal(removeDeliveryRecord(dir, "T-2-worker").ok, true, "never written");
  });
});
