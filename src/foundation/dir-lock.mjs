/**
 * One OS advisory lock for a runtime directory — the liveness oracle the
 * runtime GC sweeps with.
 *
 * `file-lock.mjs` guards the loop's state *files*: a lockfile whose owner is a
 * pid + start token, recovered by inspection. A runtime directory (`<project>/
 * .meerkat/<identifier>/`, the loop's own state dir) needs the other kind of
 * truth: a lock the **kernel** releases when its holder dies, so a sweeper
 * never has to guess whether a process still uses a directory it is about to
 * remove. The card (TP-0585) freezes that: liveness by advisory lock, never by
 * age.
 *
 * The mechanism is `node:sqlite`, the engine's own builtin. SQLite in
 * `locking_mode = EXCLUSIVE` holds the kernel's exclusive advisory lock on its
 * database file from the first access until the connection closes — and the
 * OS releases it the instant the holding process dies, SIGKILL included. The
 * verdicts a sweeper needs are therefore plain SQLite outcomes:
 *
 *   * **held** — a second connection's `BEGIN EXCLUSIVE` fails with
 *     `SQLITE_BUSY` (verified: same process, second connection; child process);
 *   * **free** — the probe's `BEGIN EXCLUSIVE` succeeds (no holder, or the
 *     holder is dead and the kernel already released);
 *   * **unreadable** — anything else (a corrupt or foreign `.gc_lock`, an I/O
 *     error). A directory whose lock cannot be judged is never touched by the
 *     sweeper; this verdict is what makes that rule mechanical.
 *
 * The probe never creates the lock file (`existsSync` first): a free verdict
 * for a dir that was never locked must not conjure one into existence.
 *
 * Re-entry in the same process nests (the pool may dispatch through layered
 * calls), refcounted like `file-lock.mjs`'s; a second *process* is refused.
 *
 * Node builtins only.
 */

import { DatabaseSync } from "node:sqlite";
import { existsSync, mkdirSync } from "node:fs";
import { join, resolve } from "node:path";

import { normalizePathForCompare } from "./fs-atomic.mjs";

/** The lock file inside a guarded directory. */
export const DIR_LOCK_FILE = ".gc_lock";

function lockPath(dir) {
  return join(String(dir), DIR_LOCK_FILE);
}

function lockKey(path) {
  return normalizePathForCompare(resolve(path));
}

/**
 * Open the lock database as a holder: exclusive locking mode, first access
 * takes the kernel lock and keeps it until close or process death.
 */
function openHolder(path) {
  const db = new DatabaseSync(path);
  db.exec("PRAGMA locking_mode = EXCLUSIVE");
  db.exec("CREATE TABLE IF NOT EXISTS gc_lock (v)");
  return db;
}

/**
 * Take the directory's advisory lock, creating the directory (and the lock
 * file) when missing. Refused — never thrown — while a live foreign process
 * holds it, or when the existing lock file cannot be judged.
 *
 * @param {string} dir the directory to guard
 * @returns {{acquired: true, release: () => boolean, reentrant?: boolean} |
 *           {acquired: false, reason: "held"|"unreadable"}}
 */
export function acquireDirLock(dir) {
  const path = lockPath(dir);
  const key = lockKey(path);
  const held = heldLocks.get(key);
  if (held !== undefined) {
    held.depth += 1;
    return { acquired: true, reentrant: true, release: () => releaseDirLock(key) };
  }
  let db;
  try {
    mkdirSync(String(dir), { recursive: true });
    db = openHolder(path);
  } catch (err) {
    // BUSY names a live foreign holder; a lock file that cannot even be
    // opened is somebody else's too — not ours to take.
    try {
      db?.close();
    } catch {
      /* already closed or never opened */
    }
    return {
      acquired: false,
      reason: err?.errcode === SQLITE_BUSY ? "held" : "unreadable",
    };
  }
  heldLocks.set(key, { db, depth: 1 });
  return { acquired: true, release: () => releaseDirLock(key) };
}

/** `SQLITE_BUSY` as `node:sqlite` reports it: `errcode` 5 on an `ERR_SQLITE_ERROR`. */
const SQLITE_BUSY = 5;

/** `path` → `{db, depth}` for the locks this process holds. */
const heldLocks = new Map();

function releaseDirLock(path) {
  const held = heldLocks.get(path);
  if (held === undefined) return true;
  held.depth -= 1;
  if (held.depth > 0) return false;
  heldLocks.delete(path);
  try {
    held.db.close();
  } catch {
    // A process closing out with the lock still taken leaves the kernel to
    // release it — the property this module exists for.
  }
  return true;
}

/**
 * Judge the directory's lock without taking it: `"held"` while a live process
 * owns it, `"free"` when nobody does (the holder's death already released it),
 * `"unreadable"` when the lock file exists but cannot be judged.
 *
 * A missing directory or lock file is `"free"` — and the probe never creates
 * the lock file.
 *
 * @param {string} dir
 * @returns {"held"|"free"|"unreadable"}
 */
export function probeDirLock(dir) {
  const path = lockPath(dir);
  // This process's own holder is a held dir for every other reader — the
  // sweeper in the loop process must see exactly that.
  if (heldLocks.has(lockKey(path))) return "held";
  if (!existsSync(path)) return "free";
  let db = null;
  try {
    db = new DatabaseSync(path);
    db.exec("PRAGMA busy_timeout = 0");
    db.exec("BEGIN EXCLUSIVE");
    db.exec("ROLLBACK");
    return "free";
  } catch (err) {
    // SQLITE_BUSY (errcode 5) names a live holder; every other answer — a
    // corrupt or foreign file, an I/O error — is "cannot judge".
    return err?.errcode === SQLITE_BUSY ? "held" : "unreadable";
  } finally {
    try {
      db?.close();
    } catch {
      /* never opened, or already closed */
    }
  }
}
