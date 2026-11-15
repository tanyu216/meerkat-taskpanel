/**
 * The landing-hold ledger: an environmental landing failure becomes a counted,
 * human-visible hold instead of a silent per-tick retry.
 *
 * The file is the loop's own state beside the deferral ledger; these tests drive
 * it through the same seams (a real temp directory, an injected clock) and pin
 * the three facts the console and doctor read: the threshold, the dirty list,
 * and the round-scoped entry.
 */

import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, it } from "node:test";

import {
  LANDING_HOLD_RETENTION_MS,
  LANDING_HOLD_THRESHOLD,
  activeLandingHolds,
  clearLandingHold,
  landingHoldActive,
  landingHoldApplies,
  landingHoldPath,
  landingHoldText,
  pruneLandingHolds,
  readLandingHoldLedger,
  recordLandingHold,
  writeLandingHoldLedger,
} from "../../src/orchestrator/landing-holds.mjs";

const dirs = [];
function tempDir() {
  const dir = mkdtempSync(join(tmpdir(), "tp-landing-holds-"));
  dirs.push(dir);
  return dir;
}
after(() => {
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
});

const T0 = "2026-01-01T00:00:00.000Z";
const at = (seconds) => new Date(Date.parse(T0) + seconds * 1000).toISOString();

function record(dir, overrides = {}) {
  return recordLandingHold(dir, {
    identifier: "T-1",
    round: 1,
    code: "WORKSPACE_TARGET_DIRTY",
    projectDir: "/p",
    dirty: [" M src/a.mjs", "?? notes.txt"],
    now: T0,
    ...overrides,
  });
}

describe("landing-holds — the ledger", () => {
  it("is empty, not an error, on a fresh state directory", () => {
    const dir = tempDir();
    const read = readLandingHoldLedger(dir);
    assert.deepEqual(read.value, { version: 1, cards: {} });
    assert.equal(read.error, null);
    assert.equal(read.value.cards["T-1"], undefined);
  });

  it("counts consecutive failures and becomes active at the threshold", () => {
    const dir = tempDir();
    assert.equal(LANDING_HOLD_THRESHOLD, 3);

    const first = record(dir, { now: at(0) });
    assert.equal(first.entry.count, 1);
    assert.deepEqual(first.entry.dirty, [" M src/a.mjs", "?? notes.txt"]);
    assert.equal(first.entry.first_at, at(0));
    assert.equal(landingHoldActive(first.entry), false, "one failure is not a pattern");

    record(dir, { now: at(300) });
    const third = record(dir, { now: at(600) });
    assert.equal(third.entry.count, 3);
    assert.equal(third.entry.first_at, at(0), "the streak keeps its first sighting");
    assert.equal(third.entry.last_at, at(600));
    assert.equal(landingHoldActive(third.entry), true);

    const active = activeLandingHolds(readLandingHoldLedger(dir).value);
    assert.deepEqual(active.map((entry) => entry.identifier), ["T-1"]);
  });

  it("keeps the latest target facts and starts over on a new round", () => {
    const dir = tempDir();
    record(dir, { now: at(0) });
    const updated = record(dir, {
      now: at(60),
      dirty: [" M src/b.mjs"],
      code: "WORKSPACE_TARGET_DIRTY",
      projectDir: "/p2",
    });
    assert.equal(updated.entry.count, 2);
    assert.deepEqual(updated.entry.dirty, [" M src/b.mjs"]);
    assert.equal(updated.entry.project_dir, "/p2");

    const nextRound = record(dir, { now: at(120), round: 2 });
    assert.equal(nextRound.entry.round, 2);
    assert.equal(nextRound.entry.count, 1, "a rework's new round is a new streak");
  });

  it("clears on a clean merge, and a clear with no entry is not an error", () => {
    const dir = tempDir();
    record(dir);
    const cleared = clearLandingHold(dir, "T-1");
    assert.deepEqual(cleared, { ok: true, cleared: true, error: null });
    assert.deepEqual(readLandingHoldLedger(dir).value.cards, {});

    assert.deepEqual(clearLandingHold(dir, "T-1"), {
      ok: true,
      cleared: false,
      error: null,
    });
  });

  it("reports a malformed file instead of crashing", () => {
    const dir = tempDir();
    writeFileSync(landingHoldPath(dir), "{not json");
    const read = readLandingHoldLedger(dir);
    assert.deepEqual(read.value, { version: 1, cards: {} });
    assert.match(read.error, /landing-holds\.json/);
  });

  it("prunes terminal cards, superseded rounds and old streaks", () => {
    const dir = tempDir();
    record(dir, { identifier: "T-1", now: at(0) });
    record(dir, { identifier: "T-2", now: at(0) });
    record(dir, { identifier: "T-3", now: at(0) });
    record(dir, { identifier: "T-4", round: 1, now: at(0) });
    const ledger = readLandingHoldLedger(dir).value;

    const pruned = pruneLandingHolds(ledger, {
      tasks: [
        { identifier: "T-1", status: "in_review", delivery_round: 1 },
        { identifier: "T-2", status: "done", delivery_round: 1 },
        { identifier: "T-4", status: "in_review", delivery_round: 2 },
      ],
      nowMs: Date.parse(at(0)) + LANDING_HOLD_RETENTION_MS + 1,
    });
    assert.deepEqual(
      pruned.ledger.cards,
      {},
      "T-1 is past retention, T-2 is terminal, T-3 is unknown-but-stale, T-4's round is superseded",
    );
    assert.deepEqual(
      pruned.dropped.map((drop) => [drop.identifier, drop.why]).sort(),
      [
        ["T-1", "stale"],
        ["T-2", "terminal"],
        ["T-3", "stale"],
        ["T-4", "round"],
      ],
    );

    // Unknown cards are kept while their record is young: an unavailable board
    // snapshot must not erase the evidence it could not check.
    const young = pruneLandingHolds(ledger, {
      tasks: null,
      nowMs: Date.parse(at(0)) + 60_000,
    });
    assert.deepEqual(Object.keys(young.ledger.cards).sort(), ["T-1", "T-2", "T-3", "T-4"]);
  });

  it("writes a bounded, human-readable line", () => {
    const dir = tempDir();
    const entry = record(dir).entry;
    const text = landingHoldText(entry);
    assert.match(text, /T-1/);
    assert.match(text, /WORKSPACE_TARGET_DIRTY/);
    assert.match(text, /\/p/);
    assert.match(text, /src\/a\.mjs/);
  });

  it("holds the dirty-target family, not every environmental landing failure", () => {
    // `checkout` refuses a dirty tree; `integration` defers the publish. Both
    // leave the card retrying until the human cleans the same checkout.
    assert.equal(
      landingHoldApplies({ ok: false, code: "WORKSPACE_TARGET_DIRTY", dirty: ["?? notes.txt"] }),
      true,
    );
    assert.equal(
      landingHoldApplies({ ok: false, code: "WORKSPACE_TARGET_BUSY", dirty: [" M a.txt"] }),
      true,
    );
    // A `TARGET_BUSY` with no paths is a concurrent ref move or a failed
    // fast-forward: there is no checklist for the human, so the hold's line
    // would be a lie. It keeps the generic retry.
    assert.equal(
      landingHoldApplies({ ok: false, code: "WORKSPACE_TARGET_BUSY", dirty: [] }),
      false,
    );
    for (const code of [
      "WORKSPACE_TARGET_UNREADABLE",
      "WORKSPACE_TARGET_IN_USE",
      "WORKSPACE_MERGE_TARGET_MISMATCH",
      "WORKSPACE_DETACHED_HEAD",
    ]) {
      assert.equal(landingHoldApplies({ ok: false, code }), false, code);
    }
    assert.equal(landingHoldApplies({ ok: true, sha: "abc" }), false, "a landed card is not a hold");
    assert.equal(landingHoldApplies(null), false);
  });
});

describe("landing-holds — conflict and unlanded hold on sight", () => {
  it("activates a conflict hold immediately and names the conflicting files", () => {
    const dir = tempDir();
    const recorded = record(dir, {
      code: "WORKSPACE_MERGE_CONFLICT",
      kind: "conflict",
      conflicts: ["docs/tech-spec.md", ".gitignore"],
      dirty: [],
    });
    assert.equal(recorded.entry.kind, "conflict");
    assert.equal(recorded.entry.count, 1);
    assert.equal(landingHoldActive(recorded.entry), true, "a conflict is not a streak");
    assert.deepEqual(recorded.entry.conflicts, ["docs/tech-spec.md", ".gitignore"]);
    const text = landingHoldText(recorded.entry);
    assert.match(text, /landing-conflicted/);
    assert.match(text, /docs\/tech-spec\.md/);
  });

  it("keeps a terminal card's unlanded hold through the patrol prune", () => {
    const dir = tempDir();
    record(dir, {
      code: "WORKSPACE_UNLANDED",
      kind: "unlanded",
      dirty: [],
      conflicts: [],
    });
    const ledger = readLandingHoldLedger(dir).value;
    const pruned = pruneLandingHolds(ledger, {
      tasks: [{ identifier: "T-1", status: "done", delivery_round: 1 }],
      nowMs: Date.parse(at(60)),
    });
    assert.deepEqual(pruned.dropped, [], "a done card is the whole point of the hold");
    assert.ok(pruned.ledger.cards["T-1"], "the unlanded hold survives the prune");
    assert.match(landingHoldText(pruned.ledger.cards["T-1"]), /done but not landed/);
    assert.deepEqual(
      activeLandingHolds(pruned.ledger).map((entry) => entry.identifier),
      ["T-1"],
    );
  });

  it("still prunes a dirty hold whose card is terminal", () => {
    const dir = tempDir();
    record(dir, { code: "WORKSPACE_TARGET_DIRTY" });
    const pruned = pruneLandingHolds(readLandingHoldLedger(dir).value, {
      tasks: [{ identifier: "T-1", status: "done", delivery_round: 1 }],
      nowMs: Date.parse(at(60)),
    });
    assert.deepEqual(pruned.dropped, [{ identifier: "T-1", why: "terminal" }]);
  });

  it("drops an unlanded hold once retention has passed", () => {
    const dir = tempDir();
    record(dir, { code: "WORKSPACE_UNLANDED", kind: "unlanded" });
    const pruned = pruneLandingHolds(readLandingHoldLedger(dir).value, {
      tasks: [{ identifier: "T-1", status: "done", delivery_round: 1 }],
      nowMs: Date.parse(at(0)) + LANDING_HOLD_RETENTION_MS + 1,
    });
    assert.deepEqual(pruned.dropped, [{ identifier: "T-1", why: "stale" }]);
  });
});
