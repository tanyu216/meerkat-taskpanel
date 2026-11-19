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
  LANDING_DIRTY_MAX,
  LANDING_HOLD_RETENTION_MS,
  LANDING_HOLD_THRESHOLD,
  activeLandingHolds,
  clearLandingHold,
  landingHoldActive,
  landingHoldApplies,
  landingHoldClearedNote,
  landingHoldCommentBody,
  landingHoldCommentKey,
  landingHoldPath,
  landingHoldText,
  markLandingHoldNotified,
  pruneLandingHolds,
  readLandingHoldLedger,
  recordLandingHold,
  unlandedHoldSettled,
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

  it("keeps a terminal card's unlanded hold while no settle judge runs", () => {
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
    assert.deepEqual(pruned.dropped, [], "without a git answer the hold is kept");
    assert.ok(pruned.ledger.cards["T-1"], "the unlanded hold survives the prune");
    assert.match(landingHoldText(pruned.ledger.cards["T-1"]), /done but not landed/);
    assert.deepEqual(
      activeLandingHolds(pruned.ledger).map((entry) => entry.identifier),
      ["T-1"],
    );
  });

  it("drops a terminal unlanded hold once its lane has settled", () => {
    const dir = tempDir();
    record(dir, { code: "WORKSPACE_UNLANDED", kind: "unlanded", dirty: [], conflicts: [] });
    const ledger = readLandingHoldLedger(dir).value;
    const seen = [];
    const pruned = pruneLandingHolds(ledger, {
      tasks: [{ identifier: "T-1", status: "done", delivery_round: 1 }],
      nowMs: Date.parse(at(60)),
      unlandedSettled: (entry, task) => {
        seen.push([entry.identifier, task.identifier]);
        return true;
      },
    });
    assert.deepEqual(pruned.dropped, [{ identifier: "T-1", why: "landed" }]);
    assert.deepEqual(pruned.ledger.cards, {});
    assert.deepEqual(seen, [["T-1", "T-1"]], "the judge sees the hold and the terminal card");
  });

  it("keeps a terminal unlanded hold while the lane still carries unmerged work", () => {
    const dir = tempDir();
    record(dir, { code: "WORKSPACE_UNLANDED", kind: "unlanded", dirty: [], conflicts: [] });
    const pruned = pruneLandingHolds(readLandingHoldLedger(dir).value, {
      tasks: [{ identifier: "T-1", status: "done", delivery_round: 1 }],
      nowMs: Date.parse(at(60)),
      unlandedSettled: () => false,
    });
    assert.deepEqual(pruned.dropped, []);
    assert.ok(pruned.ledger.cards["T-1"]);
  });

  it("never asks the settle judge about a dirty or conflict hold", () => {
    const dir = tempDir();
    record(dir, { identifier: "T-1", code: "WORKSPACE_UNLANDED", kind: "unlanded", dirty: [], conflicts: [] });
    record(dir, { identifier: "T-2", code: "WORKSPACE_TARGET_DIRTY" });
    // The QT-0336 shape: a conflict on a live card, resolved in a lane.
    record(dir, {
      identifier: "T-3",
      code: "WORKSPACE_MERGE_CONFLICT",
      kind: "conflict",
      conflicts: ["web/src/components/system/AuditLogPanel.vue"],
      dirty: [],
    });
    const asked = [];
    const pruned = pruneLandingHolds(readLandingHoldLedger(dir).value, {
      tasks: [
        { identifier: "T-1", status: "done", delivery_round: 1 },
        { identifier: "T-2", status: "done", delivery_round: 1 },
        { identifier: "T-3", status: "in_review", delivery_round: 1 },
      ],
      nowMs: Date.parse(at(60)),
      unlandedSettled: (entry) => {
        asked.push(entry.identifier);
        return true;
      },
    });
    assert.deepEqual(asked, ["T-1"], "only an unlanded hold is judged against git");
    assert.deepEqual(pruned.dropped.sort((a, b) => a.identifier.localeCompare(b.identifier)), [
      { identifier: "T-1", why: "landed" },
      { identifier: "T-2", why: "terminal" },
    ]);
    assert.ok(pruned.ledger.cards["T-3"], "QT-0336 keeps driving its resolution");
    assert.deepEqual(
      activeLandingHolds(pruned.ledger).map((entry) => entry.identifier),
      ["T-3"],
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

describe("landing-holds — is the terminal card's lane settled?", () => {
  const OK = (stdout = "") => ({ status: 0, stdout, stderr: "" });
  const FAIL = (stderr = "", status = 1) => ({ status, stdout: "", stderr });

  /** A project checkout the judge can probe; every git answer is injected. */
  function checkout() {
    const dir = tempDir();
    writeFileSync(join(dir, ".git"), "");
    return dir;
  }

  function projectsJsonFor(dir) {
    const file = join(tempDir(), "projects.json");
    writeFileSync(
      file,
      JSON.stringify({ projects: [{ project: "P", local_path: dir, base_ref: "dev", merge_ref: "dev" }] }),
    );
    return file;
  }

  function recorder(responses = []) {
    const calls = [];
    const run = (cmd, argv) => {
      calls.push(argv.join(" "));
      const key = argv.join(" ");
      for (const [match, result] of responses) {
        if (key.includes(match)) return result;
      }
      return OK("");
    };
    return { run, calls };
  }

  const entry = (projectDir) => ({
    identifier: "T-1",
    round: 1,
    kind: "unlanded",
    code: "WORKSPACE_UNLANDED",
    project_dir: projectDir,
    dirty: [],
    conflicts: [],
    count: 1,
    first_at: T0,
    last_at: T0,
  });
  const task = { identifier: "T-1", status: "done", project_id: "P", title: null, delivery_round: 1 };

  it("settles the hold when the lane tip is already on the integration branch", () => {
    const projectDir = checkout();
    const stateDir = tempDir();
    const { run } = recorder([
      ["rev-parse --verify --quiet refs/heads/lane/T-1^{commit}", OK("abc123")],
      ["rev-parse --verify --quiet refs/heads/lane/T-1", OK("")],
      ["merge-base --is-ancestor abc123 dev", OK("")],
    ]);
    assert.equal(
      unlandedHoldSettled({
        stateDir,
        entry: entry(projectDir),
        task,
        projectsJson: projectsJsonFor(projectDir),
        run,
      }),
      true,
    );
  });

  it("settles the hold when the lane branch is gone", () => {
    const projectDir = checkout();
    const { run } = recorder([
      ["rev-parse --verify --quiet refs/heads/lane/T-1", FAIL("", 1)],
    ]);
    assert.equal(
      unlandedHoldSettled({
        stateDir: tempDir(),
        entry: entry(projectDir),
        task,
        projectsJson: projectsJsonFor(projectDir),
        run,
      }),
      true,
    );
  });

  it("keeps the hold while the lane branch still carries unmerged work", () => {
    const projectDir = checkout();
    const { run } = recorder([
      ["refs/heads/lane/T-1^{commit}", OK("abc123")],
      ["rev-parse --verify --quiet refs/heads/lane/T-1", OK("")],
      ["merge-base --is-ancestor abc123 dev", FAIL("", 1)],
    ]);
    assert.equal(
      unlandedHoldSettled({
        stateDir: tempDir(),
        entry: entry(projectDir),
        task,
        projectsJson: projectsJsonFor(projectDir),
        run,
      }),
      false,
    );
  });

  it("keeps the hold when git cannot answer, and falls back to the recorded project_dir", () => {
    const projectDir = checkout();
    assert.equal(
      unlandedHoldSettled({
        stateDir: tempDir(),
        entry: entry(projectDir),
        task,
        projectsJson: join(tempDir(), "missing-projects.json"),
        run: () => null,
      }),
      false,
      "an unreadable project map and no git answer is not a settlement",
    );

    // No projects.json: the recorded target directory is probed, and the
    // integration ref falls back to that checkout's current branch.
    const { run } = recorder([
      ["rev-parse --abbrev-ref HEAD", OK("dev\n")],
      ["refs/heads/lane/T-1^{commit}", OK("abc123")],
      ["rev-parse --verify --quiet refs/heads/lane/T-1", OK("")],
      ["merge-base --is-ancestor abc123 dev", OK("")],
    ]);
    assert.equal(
      unlandedHoldSettled({
        stateDir: tempDir(),
        entry: entry(projectDir),
        task: { ...task, project_id: "" },
        projectsJson: join(tempDir(), "missing-projects.json"),
        run,
      }),
      true,
    );
  });
});

describe("landing-holds — the card trail comment", () => {
  it("keys a hold by what it says, not by how often it retried", () => {
    const dir = tempDir();
    const first = record(dir, { now: at(0) }).entry;
    const retry = record(dir, { now: at(60) }).entry;
    assert.equal(retry.count, 2);
    assert.equal(
      landingHoldCommentKey(first),
      landingHoldCommentKey(retry),
      "the same paths are the same comment, however many ticks recorded them",
    );

    const moved = record(dir, { now: at(120), dirty: [" M src/b.mjs"] }).entry;
    assert.notEqual(landingHoldCommentKey(first), landingHoldCommentKey(moved));
    assert.notEqual(
      landingHoldCommentKey(first),
      landingHoldCommentKey({ ...first, code: "WORKSPACE_TARGET_BUSY" }),
      "the strategy's refusal code is part of what the comment says",
    );
    assert.notEqual(
      landingHoldCommentKey(first),
      landingHoldCommentKey({ ...first, project_dir: "/elsewhere" }),
    );
    const conflicted = record(dir, {
      code: "WORKSPACE_MERGE_CONFLICT",
      kind: "conflict",
      dirty: [],
      conflicts: ["docs/tech-spec.md"],
      now: at(180),
    }).entry;
    assert.notEqual(
      landingHoldCommentKey(conflicted),
      landingHoldCommentKey({ ...conflicted, conflicts: ["docs/tech-spec.md", "src/a.mjs"] }),
      "a changed conflict list is new information",
    );
  });

  it("writes the code, every dirty path and the remedy into one comment body", () => {
    const dir = tempDir();
    const entry = record(dir).entry;
    const body = landingHoldCommentBody(entry);
    assert.match(body, /WORKSPACE_TARGET_DIRTY/);
    assert.match(body, /\/p/);
    assert.match(body, / M src\/a\.mjs/, "the porcelain status column is kept");
    assert.match(body, /\?\? notes\.txt/);
    assert.match(body, /Remedy:/);
    assert.match(body, /\.git\/info\/exclude/);
    assert.match(body, /next tick/);
    assert.match(body, /written once per distinct hold/i);
  });

  it("says the dirty list is capped instead of silently dropping paths", () => {
    const dir = tempDir();
    const many = Array.from({ length: LANDING_DIRTY_MAX }, (_, index) => `?? file-${index}.txt`);
    const entry = record(dir, { dirty: many }).entry;
    assert.equal(entry.dirty.length, LANDING_DIRTY_MAX);
    const body = landingHoldCommentBody(entry);
    assert.match(body, /file-0\.txt/);
    assert.match(body, new RegExp(`capped at ${LANDING_DIRTY_MAX}`));
  });

  it("names the unlanded remedy for a card done with no merge", () => {
    const dir = tempDir();
    const entry = record(dir, {
      code: "WORKSPACE_UNLANDED",
      kind: "unlanded",
      dirty: [],
      conflicts: [],
      projectDir: "/repo",
    }).entry;
    const body = landingHoldCommentBody(entry);
    assert.match(body, /WORKSPACE_UNLANDED/);
    assert.match(body, /\/repo/);
    assert.match(body, /reopen the card/);
  });

  it("notes a cleared hold once, with the target that is clean again", () => {
    const note = landingHoldClearedNote({
      identifier: "T-1",
      projectDir: "/p",
      sha: "abc123",
    });
    assert.match(note, /hold cleared/i);
    assert.match(note, /\/p/);
    assert.match(note, /abc123/);
    assert.match(note, /no action needed/i);
  });

  it("remembers the notified key on the same round and forgets it on a new one", () => {
    const dir = tempDir();
    const entry = record(dir).entry;
    const key = landingHoldCommentKey(entry);
    assert.deepEqual(
      markLandingHoldNotified(dir, "T-1", { round: 1, key, now: at(5) }),
      { ok: true, marked: true, error: null },
    );
    assert.equal(readLandingHoldLedger(dir).value.cards["T-1"].notified_key, key);

    // A later tick records the same content; the mark survives the re-record.
    const retry = record(dir, { now: at(60) }).entry;
    assert.equal(retry.notified_key, key);
    assert.equal(landingHoldCommentKey(retry), key);

    // A new round is a new hold: the old mark must not silence it.
    const next = record(dir, { round: 2, now: at(120) }).entry;
    assert.equal(next.notified_key, undefined);
    assert.deepEqual(
      markLandingHoldNotified(dir, "T-1", { round: 1, key: "stale", now: at(180) }),
      { ok: true, marked: false, error: null },
      "a mark for a superseded round is not written",
    );
    assert.deepEqual(
      markLandingHoldNotified(dir, "T-404", { round: 1, key, now: at(180) }),
      { ok: true, marked: false, error: null },
      "a card with no hold has nothing to mark",
    );
  });
});
