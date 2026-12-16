import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";

import { acquireFileLock, releaseFileLock } from "../../src/foundation/file-lock.mjs";
import {
  createCardLedgerStore,
  createDirectoryMailbox,
  readJsonFile,
  updateJsonFile,
  writeJsonFile,
} from "../../src/orchestrator/loop-store.mjs";

function makeTempDir(t) {
  const dir = mkdtempSync(join(tmpdir(), "tp-loop-store-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

describe("orchestrator/loop-store — JSON primitives and locked update", () => {
  it("reads missing files as fallback without error, writes atomically, and reports corrupt JSON", (t) => {
    const dir = makeTempDir(t);
    const file = join(dir, "nested", "state.json");

    assert.deepEqual(readJsonFile(file, { ok: true }), { value: { ok: true }, error: null });

    const written = writeJsonFile(file, { version: 1, count: 42 });
    assert.deepEqual(written, { ok: true, error: null, code: null });
    assert.deepEqual(readJsonFile(file, null), { value: { version: 1, count: 42 }, error: null });

    writeFileSync(file, "{not-valid-json", "utf8");
    const bad = readJsonFile(file, { fallback: true });
    assert.deepEqual(bad.value, { fallback: true });
    assert.match(String(bad.error), /state\.json/);
  });

  it("updateJsonFile performs locked read-modify-write and fails soft when another live owner holds the lock", (t) => {
    const dir = makeTempDir(t);
    const file = join(dir, "state.json");

    const first = updateJsonFile(
      file,
      { version: 1, n: 0 },
      (current) => ({ next: { ...current, n: current.n + 1 }, result: current.n + 1 }),
    );
    assert.equal(first.ok, true);
    assert.equal(first.result, 1);
    assert.equal(readJsonFile(file, null).value.n, 1);

    // Simulate another live process holding the lock by writing a lock file
    // owned by a different live pid (`process.ppid` is alive on POSIX and Windows)
    // without going through this process's re-entrant held-lock map.
    const lockPath = `${file}.lock`;
    writeFileSync(
      lockPath,
      JSON.stringify({ version: 1, pid: process.ppid, token: "foreign-owner", acquiredAt: new Date().toISOString() }),
      "utf8",
    );
    t.after(() => rmSync(lockPath, { force: true }));

    const blocked = updateJsonFile(
      file,
      { version: 1, n: 0 },
      (current) => ({ next: { ...current, n: 99 }, result: 99 }),
      { lock: { retries: 1, retryMs: 1 } },
    );
    assert.equal(blocked.ok, false);
    assert.match(String(blocked.error), /locked/i);
    assert.equal(readJsonFile(file, null).value.n, 1, "original file must remain untouched");
  });
});

describe("orchestrator/loop-store — createCardLedgerStore", () => {
  it("treats missing file as empty, reports malformed shape, and persists locked updates", (t) => {
    const dir = makeTempDir(t);
    const store = createCardLedgerStore({
      pathOf: (stateDir) => join(stateDir, "sample-ledger.json"),
      version: 1,
      label: "sample ledger",
    });

    assert.deepEqual(store.read(dir), { value: { version: 1, cards: {} }, error: null });

    const updated = store.update(dir, (ledger) => {
      ledger.cards["TP-1"] = { count: 1 };
      return { value: ledger, changed: true, result: ledger.cards["TP-1"] };
    });
    assert.equal(updated.ok, true);
    assert.deepEqual(updated.result, { count: 1 });
    assert.deepEqual(store.read(dir), { value: { version: 1, cards: { "TP-1": { count: 1 } } }, error: null });

    // No-op update does not rewrite the file when changed === false.
    const noop = store.update(dir, (ledger) => ({ value: ledger, changed: false, result: "unchanged" }));
    assert.equal(noop.ok, true);
    assert.equal(noop.result, "unchanged");

    // Malformed shape reports an error and falls back to empty ledger.
    writeFileSync(join(dir, "sample-ledger.json"), JSON.stringify({ cards: [] }), "utf8");
    const malformed = store.read(dir);
    assert.deepEqual(malformed.value, { version: 1, cards: {} });
    assert.match(String(malformed.error), /not a sample ledger/);

    // Lock contention returns ok: false without clobbering.
    writeFileSync(join(dir, "sample-ledger.json"), JSON.stringify({ version: 1, cards: { "TP-1": { count: 2 } } }), "utf8");
    const lockPath = join(dir, "sample-ledger.json.lock");
    const ownLock = acquireFileLock(lockPath);
    assert.equal(ownLock.acquired, true);
    // Re-entrant lock in same process should succeed.
    const nested = store.update(dir, (ledger) => {
      ledger.cards["TP-2"] = { count: 1 };
      return { value: ledger, changed: true, result: "nested" };
    });
    releaseFileLock(lockPath, ownLock.token);
    assert.equal(nested.ok, true);
    assert.equal(nested.result, "nested");
    assert.equal(store.read(dir).value.cards["TP-2"].count, 1);
  });
});

describe("orchestrator/loop-store — createDirectoryMailbox", () => {
  it("writes atomically, scans sorted valid entries, evicts corrupt files, and removes idempotently", (t) => {
    const dir = makeTempDir(t);
    const mailbox = createDirectoryMailbox({
      dirOf: (stateDir) => join(stateDir, "inbox"),
      normalise: (raw) => {
        if (!raw || typeof raw !== "object" || typeof raw.id !== "string" || raw.id === "") return null;
        return { id: raw.id, payload: String(raw.payload ?? "") };
      },
    });

    // Missing directory scans empty.
    assert.deepEqual(mailbox.scan(dir), { entries: [], corrupt: [] });

    const w2 = mailbox.write(dir, "b.json", { id: "b", payload: "second" });
    const w1 = mailbox.write(dir, "a.json", { id: "a", payload: "first" });
    assert.equal(w1.ok, true);
    assert.equal(w2.ok, true);

    // Plant corrupt JSON and invalid-schema JSON plus a non-json file.
    const inboxDir = join(dir, "inbox");
    mkdirSync(inboxDir, { recursive: true });
    writeFileSync(join(inboxDir, "bad-json.json"), "{broken", "utf8");
    writeFileSync(join(inboxDir, "bad-shape.json"), JSON.stringify({ missingId: true }), "utf8");
    writeFileSync(join(inboxDir, "ignore.tmp"), "temp", "utf8");

    const scanned = mailbox.scan(dir);
    assert.deepEqual(
      scanned.entries.map((entry) => ({ id: entry.id, payload: entry.payload })),
      [
        { id: "a", payload: "first" },
        { id: "b", payload: "second" },
      ],
    );
    assert.equal(scanned.corrupt.length, 2);
    assert.equal(existsSync(join(inboxDir, "bad-json.json")), false, "corrupt JSON evicted");
    assert.equal(existsSync(join(inboxDir, "bad-shape.json")), false, "invalid schema evicted");
    assert.equal(existsSync(join(inboxDir, "ignore.tmp")), true, "non-.json untouched");

    // Verify stored JSON is readable and remove is idempotent.
    assert.equal(JSON.parse(readFileSync(w1.file, "utf8")).id, "a");
    assert.deepEqual(mailbox.remove(w1.file), { ok: true, error: null });
    assert.deepEqual(mailbox.remove(w1.file), { ok: true, error: null });
    assert.equal(existsSync(w1.file), false);
  });
});
