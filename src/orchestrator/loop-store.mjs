/**
 * Shared atomic JSON ledger and directory-mailbox storage for `<config root>/loop/`.
 *
 * Every loop state file lives under one state directory and shares the same
 * durability rules:
 *
 *   * writes are atomic (`temp + rename`), reporting errno codes rather than
 *     throwing so callers can log and retry;
 *   * read-modify-write mutations take an advisory interprocess lock
 *     (`${file}.lock`) via `foundation/file-lock.mjs` so concurrent tick and
 *     pool processes cannot drop each other's updates;
 *   * directory mailboxes (`interrupts/`, `deliveries/`) write atomically, scan
 *     deterministically, and evict corrupt files while reporting them.
 *
 * Leaf module: Node builtins and `foundation/file-lock.mjs` only.
 */

import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

import { acquireFileLock, releaseFileLock } from "../foundation/file-lock.mjs";
import { renameSyncWithRetry } from "../foundation/fs-atomic.mjs";

/**
 * Read a JSON state file, or `fallback` when missing or unreadable.
 *
 * @template T
 * @param {string} file
 * @param {T} [fallback]
 * @returns {{value: T, error: string|null}}
 */
export function readJsonFile(file, fallback = null) {
  try {
    if (!existsSync(file)) return { value: fallback, error: null };
    return { value: JSON.parse(readFileSync(file, "utf8")), error: null };
  } catch (err) {
    return { value: fallback, error: `${file}: ${err.message}` };
  }
}

/**
 * Atomically replace `file` with `value`. The temp name carries the pid so two
 * writers cannot collide; the rename is the commit point.
 *
 * @param {string} file
 * @param {*} value
 * @returns {{ok: boolean, error: string|null, code: string|null}}
 */
export function writeJsonFile(file, value, fs = {}) {
  const mkdir = typeof fs?.mkdirSync === "function" ? fs.mkdirSync : mkdirSync;
  const writeFile = typeof fs?.writeFileSync === "function" ? fs.writeFileSync : writeFileSync;
  const rename = typeof fs?.renameSync === "function" ? fs.renameSync : undefined;
  const rm = typeof fs?.rmSync === "function" ? fs.rmSync : rmSync;
  const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
  try {
    mkdir(dirname(file), { recursive: true });
    writeFile(tmp, `${JSON.stringify(value, null, 2)}\n`, "utf8");
    renameSyncWithRetry(tmp, file, rename ? { rename } : undefined);
    return { ok: true, error: null, code: null };
  } catch (err) {
    try {
      rm(tmp, { force: true });
    } catch {
      // A stale temp file must not hide the real write error.
    }
    return { ok: false, error: `${file}: ${err.message}`, code: err?.code ?? null };
  }
}

/**
 * Run a locked read-modify-write on one JSON state file.
 *
 * `mutator(current, readError)` returns `{ next, changed = true, result }`.
 * When `changed === false`, no write is performed. When the lock cannot be
 * acquired, returns `{ ok: false, result: undefined, error, code: null }`.
 *
 * @template T, R
 * @param {string} file
 * @param {T} fallback
 * @param {(current: T, readError: string|null) => {next?: T, changed?: boolean, result?: R}} mutator
 * @param {{lock?: object}} [options]
 * @returns {{ok: boolean, result: R|undefined, error: string|null, code: string|null}}
 */
function tryAcquireLock(file, lockOptions) {
  const lockPath = `${file}.lock`;
  let lock;
  try {
    lock = acquireFileLock(lockPath, lockOptions);
  } catch (err) {
    return {
      acquired: false,
      failure: {
        ok: false,
        result: undefined,
        error: `${file}: ${err?.message ?? String(err)}`,
        code: err?.code ?? null,
      },
    };
  }
  if (!lock.acquired) {
    return {
      acquired: false,
      failure: {
        ok: false,
        result: undefined,
        error: `${file}: locked by another loop process (${lock.reason ?? "busy"})`,
        code: null,
      },
    };
  }
  return { acquired: true, lockPath, token: lock.token };
}

export function updateJsonFile(file, fallback, mutator, options = {}) {
  const locked = tryAcquireLock(file, options.lock);
  if (!locked.acquired) return locked.failure;
  try {
    const read = readJsonFile(file, fallback);
    const outcome = mutator(read.value, read.error) ?? {};
    if (outcome.changed === false) {
      return { ok: true, result: outcome.result, error: read.error, code: null };
    }
    const written = writeJsonFile(file, outcome.next);
    return {
      ok: written.ok,
      result: outcome.result,
      error: written.error ?? read.error ?? null,
      code: written.code ?? null,
    };
  } finally {
    releaseFileLock(locked.lockPath, locked.token);
  }
}

/**
 * Create a locked `{ version, cards: Record<string, object> }` ledger store.
 *
 * A missing file is the fresh-install state and is never an error; only an
 * unreadable or malformed file is reported.
 *
 * @param {{
 *   pathOf: (stateDir: string) => string,
 *   version: number,
 *   label: string,
 * }} spec
 */
export function createCardLedgerStore({ pathOf, version, label }) {
  const empty = () => ({ version, cards: {} });

  /**
   * @param {string} stateDir
   * @returns {{value: {version: number, cards: Record<string, object>}, error: string|null}}
   */
  function read(stateDir) {
    const file = pathOf(stateDir);
    if (!existsSync(file)) return { value: empty(), error: null };
    const result = readJsonFile(file, null);
    if (result.error !== null) return { value: empty(), error: result.error };
    const raw = result.value;
    const cards = raw?.cards;
    if (
      raw === null ||
      typeof raw !== "object" ||
      Array.isArray(raw) ||
      (cards !== undefined && (cards === null || typeof cards !== "object" || Array.isArray(cards)))
    ) {
      return { value: empty(), error: `${file}: not a ${label}` };
    }
    return { value: { version, cards: cards ?? {} }, error: null };
  }

  /**
   * @param {string} stateDir
   * @param {{version?: number, cards?: Record<string, object>}} ledger
   */
  function write(stateDir, ledger) {
    return writeJsonFile(pathOf(stateDir), {
      version,
      cards: ledger?.cards ?? {},
    });
  }

  /**
   * Locked read-modify-write on the ledger.
   *
   * `mutator(ledger, readError)` returns `{ value?, changed = true, result? }`.
   *
   * @template R
   * @param {string} stateDir
   * @param {(ledger: {version: number, cards: Record<string, object>}, readError: string|null) => {value?: object, changed?: boolean, result?: R}} mutator
   * @param {{lock?: object}} [options]
   * @returns {{ok: boolean, result: R|undefined, error: string|null}}
   */
  function update(stateDir, mutator, options = {}) {
    const file = pathOf(stateDir);
    const locked = tryAcquireLock(file, options.lock);
    if (!locked.acquired) return locked.failure;
    try {
      const current = read(stateDir);
      const outcome = mutator(current.value, current.error) ?? {};
      if (outcome.changed === false) {
        return { ok: true, result: outcome.result, error: current.error, code: null };
      }
      const next = outcome.value ?? current.value;
      const written = write(stateDir, next);
      return {
        ok: written.ok === true,
        result: outcome.result,
        error: written.error ?? current.error ?? null,
        code: written.code ?? null,
      };
    } finally {
      releaseFileLock(locked.lockPath, locked.token);
    }
  }

  return { path: pathOf, empty, read, write, update };
}

/**
 * Create an atomic directory mailbox (`*.json` files, one per item).
 *
 * Writes use temp + rename; scans sort by filename, validate with `normalise`,
 * and unlink corrupt/unreadable files while returning their paths in `corrupt`.
 *
 * @template T
 * @param {{
 *   dirOf: (stateDir: string) => string,
 *   normalise: (raw: unknown) => T|null,
 * }} spec
 */
export function createDirectoryMailbox({ dirOf, normalise }) {
  /**
   * @param {string} stateDir
   * @param {string} filename
   * @param {object} payload
   * @returns {{ok: boolean, file: string|null, error: string|null}}
   */
  function write(stateDir, filename, payload, options = {}) {
    const dir = dirOf(stateDir);
    const file = join(dir, filename);
    const written = writeJsonFile(file, payload, options.fs);
    if (!written.ok) return { ok: false, file: null, error: written.error, code: written.code ?? null };
    return { ok: true, file, error: null, code: null };
  }

  /**
   * @param {string} stateDir
   * @returns {{entries: Array<T & {file: string}>, corrupt: string[]}}
   */
  function scan(stateDir) {
    const out = { entries: [], corrupt: [] };
    const dir = dirOf(stateDir);
    let names;
    try {
      names = readdirSync(dir);
    } catch {
      return out;
    }
    for (const name of names.filter((entry) => entry.endsWith(".json")).sort()) {
      const file = join(dir, name);
      let raw;
      try {
        raw = JSON.parse(readFileSync(file, "utf8"));
      } catch (err) {
        if (err?.code === "ENOENT") continue;
        try {
          rmSync(file, { force: true });
        } catch {
          // Best-effort cleanup of corrupt entry; keep scanning valid entries.
        }
        out.corrupt.push(file);
        continue;
      }
      const entry = normalise(raw);
      if (entry === null) {
        try {
          rmSync(file, { force: true });
        } catch {
          // Best-effort cleanup of corrupt entry; keep scanning valid entries.
        }
        out.corrupt.push(file);
        continue;
      }
      out.entries.push({ ...entry, file });
    }
    return out;
  }

  /**
   * Remove one mailbox file (idempotent).
   *
   * @param {string} file
   * @returns {{ok: boolean, error: string|null}}
   */
  function remove(file) {
    try {
      rmSync(file, { force: true });
      return { ok: true, error: null };
    } catch (err) {
      return { ok: false, error: `${file}: ${err.message}` };
    }
  }

  return { dir: dirOf, write, scan, remove };
}
