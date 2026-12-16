/**
 * The runtime directory sweeper (`src/orchestrator/runtime-gc.mjs`).
 *
 * TP-0585's three frozen items, each as a sweeper leg:
 *
 *   1. a task dir held under the advisory lock is not reclaimed; once the
 *     holder dies, the *next* round reclaims it;
 *   2. an orphan (no metadata) is reclaimed past the TTL; an in-flight card's
 *     dir is never reclaimed;
 *   3. regeneratable artifacts go by basename pattern, while repo metadata
 *     (.git) and user files are never touched.
 *
 * The lock legs use a real child-process holder (the helper the dir-lock tests
 * share), because the whole point is kernel-released liveness. Everything else
 * runs in-process against temp dirs.
 *
 * Run with: node --test
 */

import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { after, describe, it } from "node:test";

import { rmSyncSafe, stopChildGracefully } from "../helpers/cross-platform.mjs";

import { spawnDirLockHolder } from "../helpers/dir-lock-holder.mjs";
import { TASK_GC_META_FILE } from "../../src/foundation/card-brief.mjs";
import { transcriptFile, WORKER_TRANSCRIPT_DIR } from "../../src/orchestrator/worker-session.mjs";
import { sweepRuntimeDirs } from "../../src/orchestrator/runtime-gc.mjs";

const NOW = 1_700_000_000_000;
const TTL = 7 * 24 * 60 * 60 * 1000;
const OLD = NOW - 2 * TTL;
const YOUNG = NOW - 60_000;

const tempDirs = [];
after(() => {
  for (const dir of tempDirs) rmSyncSafe(dir);
});

function makeBoard() {
  const root = mkdtempSync(join(tmpdir(), "tp-runtime-gc-"));
  tempDirs.push(root);
  const projectDir = join(root, "project");
  const stateDir = join(root, "loop");
  mkdirSync(join(projectDir, ".meerkat"), { recursive: true });
  mkdirSync(stateDir, { recursive: true });
  return { root, projectDir, stateDir };
}

/** A task dir as the loop leaves it: the brief, a worker's own file, optional metadata. */
function makeTaskDir(projectDir, name, { task, createdAt } = {}) {
  const dir = join(projectDir, ".meerkat", name);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "card.md"), "# brief\n", "utf8");
  writeFileSync(join(dir, "notes.md"), "worker notes\n", "utf8");
  if (task !== undefined) {
    writeFileSync(
      join(dir, TASK_GC_META_FILE),
      `${JSON.stringify({ version: 1, task, created_at: createdAt ?? new Date(NOW).toISOString() }, null, 2)}\n`,
      "utf8",
    );
  }
  return dir;
}

/** Age a directory the way the filesystem would have. */
function ageDir(dir, mtimeMs) {
  utimesSync(dir, mtimeMs / 1000, mtimeMs / 1000);
}

/** Run one sweep round with the fixture's defaults. */
function sweep(board, { tasks = [], absentRefs = [], deps, ttlMs = TTL } = {}) {
  return sweepRuntimeDirs({
    stateDir: board.stateDir,
    projects: [{ dir: board.projectDir }],
    tasks,
    absentRefs: new Set(absentRefs),
    nowMs: NOW,
    ttlMs,
    ...(deps === undefined ? {} : { deps }),
  });
}

// ---------------------------------------------------------------------------
// Item 1 — advisory-lock liveness
// ---------------------------------------------------------------------------

describe("runtime-gc — lock liveness (item 1)", () => {
  it("keeps a held task dir, then reclaims it on the next round after the holder dies", async () => {
    const board = makeBoard();
    const dir = makeTaskDir(board.projectDir, "TP-0002", { task: "TP-0002" });
    const child = await spawnDirLockHolder(dir);
    try {
      const counts = sweep(board, { tasks: [{ identifier: "TP-0002", status: "done" }] });
      assert.equal(existsSync(dir), true, "a held dir is never reclaimed");
      assert.equal(counts.kept_locked, 1);
      assert.equal(counts.reclaimed, 0);
    } finally {
      await stopChildGracefully(child, { signal: "SIGKILL" });
    }
    // The kernel has released the lock; the next sweep round sees the truth.
    const counts = sweep(board, { tasks: [{ identifier: "TP-0002", status: "done" }] });
    assert.equal(existsSync(dir), false, "a dead holder's dir is reclaimed next round");
    assert.equal(counts.reclaimed, 1);
  });

  it("reclaims a terminal card's dir once nothing holds it", () => {
    const board = makeBoard();
    const dir = makeTaskDir(board.projectDir, "TP-0003", { task: "TP-0003" });

    const counts = sweep(board, { tasks: [{ identifier: "TP-0003", status: "canceled" }] });
    assert.equal(existsSync(dir), false);
    assert.equal(counts.reclaimed, 1);
  });

  it("reclaims a dir the complete board read says is absent", () => {
    const board = makeBoard();
    const dir = makeTaskDir(board.projectDir, "TP-0004", { task: "TP-0004" });

    const counts = sweep(board, { absentRefs: ["TP-0004"] });
    assert.equal(existsSync(dir), false);
    assert.equal(counts.reclaimed, 1);
  });
});

// ---------------------------------------------------------------------------
// Item 2 — orphan TTL, in-flight never
// ---------------------------------------------------------------------------

describe("runtime-gc — orphan TTL and in-flight dirs (item 2)", () => {
  it("reclaims a metadata-less orphan past the TTL and keeps a young one", () => {
    const board = makeBoard();
    const oldDir = makeTaskDir(board.projectDir, "TP-0010");
    ageDir(oldDir, OLD);
    const youngDir = makeTaskDir(board.projectDir, "TP-0011");
    ageDir(youngDir, YOUNG);

    const counts = sweep(board);
    assert.equal(existsSync(oldDir), false, "an orphan past the TTL is reclaimed");
    assert.equal(existsSync(youngDir), true, "a young orphan is kept");
    assert.equal(counts.orphaned, 1);
  });

  it("never reclaims an in-flight card's dir — metadata or not, whatever its age", () => {
    const board = makeBoard();
    const withMeta = makeTaskDir(board.projectDir, "TP-0012", {
      task: "TP-0012",
      createdAt: new Date(OLD).toISOString(),
    });
    const withoutMeta = makeTaskDir(board.projectDir, "TP-0013");
    ageDir(withoutMeta, OLD);

    const counts = sweep(board, {
      tasks: [{ identifier: "TP-0012", status: "in_progress" }, { identifier: "TP-0013", status: "awaiting" }],
    });
    assert.equal(existsSync(withMeta), true);
    assert.equal(existsSync(withoutMeta), true, "the board, not metadata presence, defines 在途");
    assert.equal(counts.kept_active, 2);
  });

  it("reclaims an unknown dir whose metadata names an absent card", () => {
    const board = makeBoard();
    // The dir name and the board disagree (a renamed or foreign dir); the
    // metadata's task is the provenance, and the board says that card is gone.
    const dir = join(board.projectDir, ".meerkat", "renamed-dir");
    mkdirSync(dir, { recursive: true });
    writeFileSync(
      join(dir, TASK_GC_META_FILE),
      `${JSON.stringify({ version: 1, task: "TP-0999", created_at: new Date(NOW).toISOString() }, null, 2)}\n`,
      "utf8",
    );

    const counts = sweep(board, { absentRefs: ["TP-0999"] });
    assert.equal(existsSync(dir), false);
    assert.equal(counts.reclaimed, 1);
  });

  it("ages an unknown dir with unresolvable metadata by created_at, past the TTL", () => {
    const board = makeBoard();
    const dir = join(board.projectDir, ".meerkat", "foreign");
    mkdirSync(dir, { recursive: true });
    writeFileSync(
      join(dir, TASK_GC_META_FILE),
      `${JSON.stringify({ version: 1, task: "TP-0998", created_at: new Date(OLD).toISOString() }, null, 2)}\n`,
      "utf8",
    );

    // TP-0998 is on no read at all (a capped board read): the metadata's
    // created_at is the age anchor, and the orphan TTL applies.
    const counts = sweep(board);
    assert.equal(existsSync(dir), false);
    assert.equal(counts.orphaned, 1);
  });
});

// ---------------------------------------------------------------------------
// Item 3 — regeneratable patterns; repo metadata and user files untouched
// ---------------------------------------------------------------------------

describe("runtime-gc — patterns and untouched things (item 3)", () => {
  it("removes card-write temps inside kept dirs and nothing else", () => {
    const board = makeBoard();
    const dir = makeTaskDir(board.projectDir, "TP-0020", { task: "TP-0020" });
    writeFileSync(join(dir, "card.123.4k3hj9.a1b2c3.tmp.md"), "partial\n", "utf8");
    writeFileSync(join(dir, "draft.tmp.md"), "a worker's own temp\n", "utf8");

    const counts = sweep(board, { tasks: [{ identifier: "TP-0020", status: "awaiting" }] });
    assert.equal(existsSync(join(dir, "card.123.4k3hj9.a1b2c3.tmp.md")), false, "the brief's own temp shape is regeneratable");
    assert.equal(existsSync(join(dir, "draft.tmp.md")), true, "a worker's temp is a user file, not the pattern");
    assert.equal(existsSync(join(dir, "card.md")), true);
    assert.equal(existsSync(join(dir, TASK_GC_META_FILE)), true);
    assert.equal(counts.artifacts, 1);
  });

  it("never touches repo metadata or user files", () => {
    const board = makeBoard();
    const kept = makeTaskDir(board.projectDir, "TP-0021", { task: "TP-0021" });
    mkdirSync(join(board.projectDir, ".git"), { recursive: true });
    writeFileSync(join(board.projectDir, ".git", "HEAD"), "ref: refs/heads/dev\n", "utf8");
    writeFileSync(join(board.projectDir, "README.md"), "user file\n", "utf8");
    writeFileSync(join(board.projectDir, ".meerkat", "shared-notes.md"), "user file\n", "utf8");

    sweep(board, { tasks: [{ identifier: "TP-0021", status: "in_progress" }] });
    assert.equal(existsSync(join(board.projectDir, ".git", "HEAD")), true);
    assert.equal(existsSync(join(board.projectDir, "README.md")), true);
    assert.equal(existsSync(join(board.projectDir, ".meerkat", "shared-notes.md")), true);
    assert.equal(existsSync(join(kept, "notes.md")), true);
  });

  it("skips a dir it cannot judge and counts it", () => {
    const board = makeBoard();
    const dir = makeTaskDir(board.projectDir, "TP-0022", { task: "TP-0022" });
    const statSync = (path) => {
      if (String(path).endsWith("TP-0022")) {
        throw Object.assign(new Error("permission denied"), { code: "EACCES" });
      }
      return { mtimeMs: NOW };
    };

    const counts = sweep(board, { tasks: [{ identifier: "TP-0022", status: "done" }], deps: { statSync } });
    assert.equal(existsSync(dir), true, "an unreadable dir is never touched");
    assert.equal(counts.unreadable, 1);
    assert.equal(counts.reclaimed, 0);
  });

  it("leaves non-directory entries under .meerkat/ alone", () => {
    const board = makeBoard();
    writeFileSync(join(board.projectDir, ".meerkat", "stray.txt"), "not a task dir\n", "utf8");

    const counts = sweep(board);
    assert.equal(existsSync(join(board.projectDir, ".meerkat", "stray.txt")), true);
    assert.equal(counts.scanned, 0);
  });
});

// ---------------------------------------------------------------------------
// The loop/ half — transcripts and atomic-write temps
// ---------------------------------------------------------------------------

describe("runtime-gc — the loop state dir", () => {
  function writeTranscript(stateDir, key, mtimeMs) {
    const file = transcriptFile(stateDir, key);
    mkdirSync(join(stateDir, WORKER_TRANSCRIPT_DIR), { recursive: true });
    writeFileSync(file, '{"version":1,"turns":[]}\n', "utf8");
    if (mtimeMs !== undefined) utimesSync(file, mtimeMs / 1000, mtimeMs / 1000);
    return basename(file);
  }

  function writeSessions(stateDir, keys) {
    const projects = {};
    for (const key of keys) projects[key] = { status: "running" };
    writeFileSync(
      join(stateDir, "sessions.state.json"),
      `${JSON.stringify({ version: 1, projects }, null, 2)}\n`,
      "utf8",
    );
  }

  it("keeps transcripts a live record references, prunes unreferenced ones past the TTL", () => {
    const board = makeBoard();
    writeSessions(board.stateDir, ["worker:TP-0030%3Ar1"]);
    const referenced = writeTranscript(board.stateDir, "worker:TP-0030%3Ar1", OLD);
    const orphanOld = writeTranscript(board.stateDir, "worker:GONE%3Ar9", OLD);
    const orphanYoung = writeTranscript(board.stateDir, "worker:NEW%3Ar1", YOUNG);

    const counts = sweep(board);
    assert.equal(existsSync(join(board.stateDir, WORKER_TRANSCRIPT_DIR, referenced)), true, "a referenced transcript stays whatever its age");
    assert.equal(existsSync(join(board.stateDir, WORKER_TRANSCRIPT_DIR, orphanOld)), false);
    assert.equal(existsSync(join(board.stateDir, WORKER_TRANSCRIPT_DIR, orphanYoung)), true);
    assert.equal(counts.artifacts, 1);
  });

  it("prunes crashed atomic-write temps and leaves the owned files", () => {
    const board = makeBoard();
    writeFileSync(join(board.stateDir, "cards.queue.json"), '{"version":1,"cards":[]}\n', "utf8");
    const temp = join(board.stateDir, "cards.queue.json.tmp.123.456.tmp");
    writeFileSync(temp, "half-written\n", "utf8");
    utimesSync(temp, OLD / 1000, OLD / 1000);
    const mapTemp = join(board.stateDir, "projects.json.tmp-77-3");
    writeFileSync(mapTemp, "half-written\n", "utf8");
    utimesSync(mapTemp, OLD / 1000, OLD / 1000);

    const counts = sweep(board);
    assert.equal(existsSync(temp), false);
    assert.equal(existsSync(mapTemp), false);
    assert.equal(existsSync(join(board.stateDir, "cards.queue.json")), true);
    assert.equal(counts.artifacts, 2);
  });

  it("leaves interrupts/ alone — its owner prunes it", () => {
    const board = makeBoard();
    const interrupts = join(board.stateDir, "interrupts");
    mkdirSync(interrupts, { recursive: true });
    const file = join(interrupts, "TP-0040.json");
    writeFileSync(file, "{}\n", "utf8");
    utimesSync(file, OLD / 1000, OLD / 1000);

    const counts = sweep(board);
    assert.equal(existsSync(file), true);
    assert.equal(counts.artifacts, 0);
  });
});

// ---------------------------------------------------------------------------
// The counts contract
// ---------------------------------------------------------------------------

describe("runtime-gc — counts", () => {
  it("returns every counter, zeroed when there is nothing to judge", () => {
    const board = makeBoard();
    const counts = sweep(board);
    assert.deepEqual(counts, {
      scanned: 0,
      kept_locked: 0,
      kept_active: 0,
      reclaimed: 0,
      orphaned: 0,
      artifacts: 0,
      unreadable: 0,
    });
  });

  it("scans every task dir it judged", () => {
    const board = makeBoard();
    makeTaskDir(board.projectDir, "TP-0050", { task: "TP-0050" });
    makeTaskDir(board.projectDir, "TP-0051", { task: "TP-0051" });

    const counts = sweep(board, {
      tasks: [{ identifier: "TP-0050", status: "in_progress" }, { identifier: "TP-0051", status: "in_progress" }],
    });
    assert.equal(counts.scanned, 2);
    assert.equal(counts.kept_active, 2);
    assert.equal(readdirSync(join(board.projectDir, ".meerkat")).length, 2);
  });
});
