/**
 * The advisory directory lock (`src/foundation/dir-lock.mjs`).
 *
 * One OS advisory lock per runtime directory: the holder keeps a `node:sqlite`
 * connection open in exclusive locking mode, and the kernel releases the lock
 * the moment that process dies — no pid bookkeeping, no age guessing. These
 * legs prove the two properties the GC rests on:
 *
 *   * a live holder is visible (`probeDirLock` → "held"), in this process and
 *     from a child process;
 *   * a killed holder is gone (`SIGKILL` → the next probe is "free") without
 *     the holder releasing anything.
 *
 * The child-process legs are the contract's point: a same-process second
 * connection proves the exclusion, a cross-process child proves the kernel
 * release. Everything else runs in-process for speed.
 *
 * Run with: node --test
 */

import assert from "node:assert/strict";
import { existsSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, it } from "node:test";

import { rmSyncSafe, stopChildGracefully } from "../helpers/cross-platform.mjs";
import { spawnDirLockHolder as spawnHolder } from "../helpers/dir-lock-holder.mjs";
import {
  DIR_LOCK_FILE,
  acquireDirLock,
  probeDirLock,
} from "../../src/foundation/dir-lock.mjs";

const tempDirs = [];
function makeTempDir(prefix = "meerkat-taskpanel-dir-lock-") {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

after(() => {
  for (const dir of tempDirs) rmSyncSafe(dir);
});

describe("DIR_LOCK_FILE", () => {
  it("is the hidden lock file the holder and the probe agree on", () => {
    assert.equal(DIR_LOCK_FILE, ".gc_lock");
  });
});

describe("probeDirLock", () => {
  it("reads a directory nobody locked as free — without creating anything", () => {
    const dir = makeTempDir();
    assert.equal(probeDirLock(dir), "free");
    assert.equal(existsSync(join(dir, DIR_LOCK_FILE)), false, "the probe must not create the lock file");
  });

  it("reads a dir that does not exist as free", () => {
    assert.equal(probeDirLock(join(makeTempDir(), "missing")), "free");
  });

  it("reads a live in-process holder as held, and free again after release", () => {
    const dir = makeTempDir();
    const lock = acquireDirLock(dir);
    assert.equal(lock.acquired, true);
    assert.equal(probeDirLock(dir), "held");
    lock.release();
    assert.equal(probeDirLock(dir), "free");
  });

  it("reads a live child-process holder as held", async () => {
    const dir = makeTempDir();
    const child = await spawnHolder(dir);
    try {
      assert.equal(probeDirLock(dir), "held");
    } finally {
      await stopChildGracefully(child, { signal: "SIGKILL" });
    }
  });

  it("reads a corrupt lock file as unreadable — a dir we cannot judge is never touched", () => {
    const dir = makeTempDir();
    writeFileSync(join(dir, DIR_LOCK_FILE), "definitely not a database", "utf8");
    assert.equal(probeDirLock(dir), "unreadable");
  });
});

describe("acquireDirLock", () => {
  it("creates the directory when missing and holds the lock", () => {
    const dir = join(makeTempDir(), "task-dir");
    const lock = acquireDirLock(dir);
    assert.equal(lock.acquired, true);
    assert.equal(probeDirLock(dir), "held");
    lock.release();
    assert.equal(probeDirLock(dir), "free");
  });

  it("refuses while another live process holds the lock", async () => {
    const dir = makeTempDir();
    const child = await spawnHolder(dir);
    try {
      const lock = acquireDirLock(dir);
      assert.equal(lock.acquired, false);
      assert.equal(lock.reason, "held");
    } finally {
      await stopChildGracefully(child, { signal: "SIGKILL" });
    }
  });

  it("takes the lock once the foreign holder has been killed", async () => {
    const dir = makeTempDir();
    const child = await spawnHolder(dir);
    await stopChildGracefully(child, { signal: "SIGKILL" });
    const lock = acquireDirLock(dir);
    assert.equal(lock.acquired, true);
    lock.release();
  });

  it("re-enters in the same process instead of excluding itself", () => {
    const dir = makeTempDir();
    const outer = acquireDirLock(dir);
    const inner = acquireDirLock(dir);
    assert.equal(inner.acquired, true);
    assert.equal(inner.reentrant, true);
    inner.release();
    assert.equal(probeDirLock(dir), "held", "the outer holder still owns it");
    outer.release();
    assert.equal(probeDirLock(dir), "free");
  });

  it("release is idempotent", () => {
    const dir = makeTempDir();
    const lock = acquireDirLock(dir);
    assert.equal(lock.release(), true);
    assert.equal(lock.release(), true);
    assert.equal(probeDirLock(dir), "free");
  });

  it("treats a corrupt lock file as held by an unknown stranger", () => {
    const dir = makeTempDir();
    writeFileSync(join(dir, DIR_LOCK_FILE), "not a database", "utf8");
    const lock = acquireDirLock(dir);
    assert.equal(lock.acquired, false);
    assert.equal(lock.reason, "unreadable");
  });
});
