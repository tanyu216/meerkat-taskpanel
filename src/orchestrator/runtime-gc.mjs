/**
 * The runtime directory sweeper (TP-0585): the lifecycle `.meerkat/` and
 * `loop/` never had.
 *
 * Liveness is the advisory lock's verdict (`src/foundation/dir-lock.mjs`),
 * never an age guess: a directory a live process holds is kept no matter what
 * else is true, and a holder's death is visible on the next round without the
 * holder releasing anything. Age (the orphan TTL) applies only to dirs nothing
 * owns. The board is the second authority: an in-flight card's directory is
 * kept by its status, even when it carries no metadata at all — metadata
 * presence marks a dir loop-created, it does not decide in-flight.
 *
 * The rules, in judgment order (R# as the card's plan names them):
 *
 *   R1  lock held → keep;
 *   R2  the dir's card is board-known and non-terminal → keep (在途);
 *   R3  the card is terminal (done/canceled) or the dir names a card the
 *       complete board read says is absent → reclaim the directory;
 *   R4  unknown, metadata-less, older than the TTL, lock free → reclaim;
 *   R5  unknown with metadata: the metadata's task resolves like a name;
 *       otherwise `created_at` anchors the TTL;
 *   R6  anything unreadable is skipped and counted, never touched;
 *   R7  anything outside the owned prefixes, and non-directory entries under
 *       `.meerkat/`, are never looked at twice.
 *
 * A directory's own name is its primary identity; the metadata's task decides
 * only for a name the board does not explain. Inside a **kept** directory only
 * regeneratable basename patterns go (the atomic-write temps their writers own
 * below); a worker's files, the brief, the metadata and the lock file never
 * match a pattern.
 *
 * The `loop/` half reclaims what no owner cleans — unreferenced worker
 * transcripts and crashed atomic-write temps. Interrupts, locks, logs and the
 * queue files are excluded on purpose: each has an owner that prunes, rotates
 * or self-cleans it, and a second cleaner would be a second reason to change.
 *
 * One call is one sweep round; the caller (the patrol pass) logs the counts.
 * Node builtins only; the fs seams are injectable for the unreadable legs.
 */

import { existsSync, readdirSync as fsReaddirSync, readFileSync, rmSync, statSync as fsStatSync } from "node:fs";
import { basename, join } from "node:path";

import { MEERKAT_PROCESS_DIR, TASK_GC_META_FILE, taskDirName } from "../foundation/card-brief.mjs";
import { TERMINAL_STATUSES } from "../foundation/constants.mjs";
import { DIR_LOCK_FILE, probeDirLock } from "../foundation/dir-lock.mjs";
import { QUEUE_FILES } from "../foundation/loop-state.mjs";
import { readJsonFile } from "./queue.mjs";
import { WORKER_TRANSCRIPT_DIR, transcriptFile } from "./worker-session.mjs";

/**
 * The age at which an orphan — a task dir with no usable metadata and no
 * board-known card, an unreferenced transcript, a crashed atomic write — is
 * reclaimable. It absorbs clock skew and slow humans; the lock, not the TTL,
 * is what protects a directory in use.
 */
export const RUNTIME_ORPHAN_TTL_MS = 7 * 24 * 60 * 60 * 1000;

/**
 * The regeneratable temp shapes, one entry per writer that owns them. A file
 * whose basename matches one of these is a crashed write's leftover: the next
 * write from the same writer replaces it, so nothing of value is lost. The
 * card shape is deliberately exact — a worker's own `draft.tmp.md` is a user
 * file and must not match.
 */
const TEMP_PATTERNS = [
  // `card-write.mjs` brief temps: `card.<pid>.<ts36>.<rand>.tmp.md`.
  { owner: "card-write", pattern: /^card\.\d+\.[0-9a-z]+\.[0-9a-z]+\.tmp\.md$/ },
  // `queue.mjs` writeJsonFile temps: `<file>.<pid>.<ms>.tmp`.
  { owner: "writeJsonFile", pattern: /\.\d+\.\d+\.tmp$/ },
  // `project-dir.mjs` writeProjectMap temps: `<file>.tmp-<pid>-<n>`.
  { owner: "writeProjectMap", pattern: /\.tmp-\d+-\d+$/ },
];

/** @param {string} name */
function isTemp(name) {
  return TEMP_PATTERNS.some(({ pattern }) => pattern.test(name));
}

/** The empty counts object, so every caller sees every counter. */
function emptyCounts() {
  return { scanned: 0, kept_locked: 0, kept_active: 0, reclaimed: 0, orphaned: 0, artifacts: 0, unreadable: 0 };
}

/**
 * Read a task dir's metadata, or `null` when it is missing, foreign or
 * unreadable. A corrupt metadata file is an honest orphan signal: the sweeper
 * treats the dir as metadata-less rather than guessing.
 *
 * @param {string} dir @param {number} nowMs
 * @returns {{task: string|null, ageMs: number|null}|null}
 */
function readGcMeta(dir, nowMs) {
  let text;
  try {
    text = readFileSync(join(dir, TASK_GC_META_FILE), "utf8");
  } catch {
    return null;
  }
  try {
    const parsed = JSON.parse(text);
    const task = typeof parsed?.task === "string" && parsed.task.trim() !== "" ? parsed.task.trim() : null;
    const created = Date.parse(String(parsed?.created_at ?? ""));
    return { task, ageMs: Number.isFinite(created) ? Math.max(0, nowMs - created) : null };
  } catch {
    return null;
  }
}

/** Removal failures make a dir/file unreadable (R6), never a crash. */
function removeDir(dir, deps) {
  try {
    deps.rmSync(dir, { recursive: true, force: false });
    return true;
  } catch {
    return false;
  }
}

function removeFile(file, deps) {
  try {
    deps.rmSync(file, { force: true });
    return true;
  } catch {
    return false;
  }
}

/**
 * R2/R3 — a dir whose identity (its name, or its metadata's task) resolves to
 * a board answer: keep while the card is in flight, reclaim when it is
 * terminal or absent — both only while the lock reads free (R1 has already
 * ended "held"), and an unreadable lock or an unremovable dir is R6.
 */
function judgeKnownRef(dir, probe, task, absent, env) {
  const { counts, deps } = env;
  if (!absent && task !== undefined && !TERMINAL_STATUSES.includes(task.status)) {
    counts.kept_active += 1; // R2 — 在途
    sweepKeptDirArtifacts(dir, env);
    return;
  }
  if (probe !== "free") {
    counts.unreadable += 1;
    return;
  }
  if (removeDir(dir, deps)) counts.reclaimed += 1;
  else counts.unreadable += 1;
}

/**
 * Sweep one project's `.meerkat/` — the task-dir half (R1–R7).
 *
 * @param {string} meerkatDir
 * @param {{known: Record<string,string>, absent: Set<string>}} refs
 * @param {{nowMs: number, ttlMs: number, deps: object, counts: object, tasksByRef: Record<string, object>}} env
 */
function sweepTaskDirs(meerkatDir, refs, env) {
  const { counts, deps } = env;
  let entries;
  try {
    entries = deps.readdirSync(meerkatDir, { withFileTypes: true });
  } catch {
    // No `.meerkat/` (the common case) or an unreadable prefix — nothing to
    // judge either way (R7/R6).
    return;
  }
  for (const entry of entries) {
    if (!entry.isDirectory()) continue; // R7 — files under .meerkat/ are not ours
    const dir = join(meerkatDir, entry.name);
    counts.scanned += 1;

    // R1 — the lock is the first verdict; "held" ends the judgment.
    const probe = probeDirLock(dir);
    if (probe === "held") {
      counts.kept_locked += 1;
      sweepKeptDirArtifacts(dir, env);
      continue;
    }

    // R6 — a dir whose age cannot be read is a dir we cannot judge.
    let mtimeMs = null;
    try {
      mtimeMs = deps.statSync(dir).mtimeMs;
    } catch {
      counts.unreadable += 1;
      continue;
    }

    // The name resolves first; the metadata's task is the second lookup (R5)
    // for a name the board does not explain.
    const meta = readGcMeta(dir, env.nowMs);
    const nameRef = refs.known[entry.name];
    if (nameRef !== undefined || refs.absent.has(entry.name)) {
      judgeKnownRef(dir, probe, nameRef === undefined ? undefined : env.tasksByRef[nameRef], refs.absent.has(entry.name), env);
      continue;
    }
    const metaTask = meta?.task ?? null;
    if (metaTask !== null) {
      const metaRef = refs.known[metaTask];
      if (metaRef !== undefined || refs.absent.has(metaTask)) {
        judgeKnownRef(dir, probe, metaRef === undefined ? undefined : env.tasksByRef[metaRef], refs.absent.has(metaTask), env);
        continue;
      }
    }

    // R4/R5 — an orphan: no known card under either identity. The metadata's
    // created_at is the better clock; the dir mtime is the fallback.
    const ageMs = meta?.ageMs ?? Math.max(0, env.nowMs - mtimeMs);
    if (probe === "unreadable") {
      counts.unreadable += 1;
    } else if (ageMs > env.ttlMs) {
      if (removeDir(dir, deps)) counts.orphaned += 1;
      else counts.unreadable += 1;
    } else {
      sweepKeptDirArtifacts(dir, env);
    }
  }
}

/**
 * The regeneratable-pattern pass inside a kept directory (R7's guarantee:
 * patterns only — user files, the brief, metadata and the lock file never
 * match).
 */
function sweepKeptDirArtifacts(dir, env) {
  let names;
  try {
    names = env.deps.readdirSync(dir);
  } catch {
    return;
  }
  for (const name of names) {
    if (name === DIR_LOCK_FILE || !isTemp(name)) continue;
    if (removeFile(join(dir, name), env.deps)) env.counts.artifacts += 1;
  }
}

/** @param {string} file @param {{nowMs: number, ttlMs: number, deps: object}} env */
function olderThan(file, env) {
  try {
    return env.nowMs - env.deps.statSync(file).mtimeMs > env.ttlMs;
  } catch {
    return false; // R6 — unjudgeable age, never removed
  }
}

/**
 * The `loop/` half: unreferenced worker transcripts and crashed atomic-write
 * temps. Interrupts, locks, logs and queue files are other owners' — excluded.
 *
 * @param {string} stateDir @param {{nowMs: number, ttlMs: number, deps: object, counts: object}} env
 */
function sweepLoopDir(stateDir, env) {
  const { counts, deps } = env;

  // Transcripts: a file whose key no live record references is debris (its
  // owner dropped the record; a crash between the two removals leaves it).
  // An unreadable registry skips the leg — the pool rewrites it each beat.
  const sessions = readJsonFile(join(stateDir, QUEUE_FILES.sessions), { version: 1, projects: {} });
  const transcriptDir = join(stateDir, WORKER_TRANSCRIPT_DIR);
  if (sessions.error === null && existsSync(transcriptDir)) {
    const referenced = new Set(
      Object.keys(sessions.value?.projects ?? {}).map((key) => basename(transcriptFile(stateDir, key))),
    );
    let files;
    try {
      files = deps.readdirSync(transcriptDir, { withFileTypes: true });
    } catch {
      files = [];
    }
    for (const entry of files) {
      if (!entry.isFile() || referenced.has(entry.name)) continue;
      const file = join(transcriptDir, entry.name);
      if (!olderThan(file, env)) continue;
      if (removeFile(file, deps)) counts.artifacts += 1;
    }
  }

  // Crashed atomic writes at the state-dir root (queue/state JSON temps).
  let entries;
  try {
    entries = deps.readdirSync(stateDir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const entry of entries) {
    if (!entry.isFile() || !isTemp(entry.name)) continue;
    const file = join(stateDir, entry.name);
    if (!olderThan(file, env)) continue;
    if (removeFile(file, deps)) counts.artifacts += 1;
  }
}

/**
 * One sweep round over the owned prefixes. Returns the counts; the caller
 * logs them (one line per round).
 *
 * @param {{
 *   stateDir: string,
 *   projects: Array<{dir: string, project?: string|null}>,
 *   tasks: Array<{identifier?: string, status?: string}>,
 *   absentRefs?: Set<string>,
 *   nowMs?: number,
 *   ttlMs?: number,
 *   deps?: {readdirSync?: Function, statSync?: Function, rmSync?: Function},
 * }} input
 * @returns {{scanned: number, kept_locked: number, kept_active: number, reclaimed: number,
 *            orphaned: number, artifacts: number, unreadable: number}}
 */
export function sweepRuntimeDirs(input) {
  const deps = {
    readdirSync: fsReaddirSync,
    statSync: fsStatSync,
    rmSync,
    ...(input?.deps ?? {}),
  };
  const env = {
    nowMs: Number.isFinite(input?.nowMs) ? Number(input.nowMs) : Date.now(),
    ttlMs: Number.isFinite(input?.ttlMs) && input.ttlMs > 0 ? Number(input.ttlMs) : RUNTIME_ORPHAN_TTL_MS,
    deps,
    counts: emptyCounts(),
    tasksByRef: {},
  };
  for (const task of Array.isArray(input?.tasks) ? input.tasks : []) {
    if (typeof task?.identifier === "string" && task.identifier !== "") env.tasksByRef[task.identifier] = task;
  }

  // Dir names are `taskDirName(identifier)`-sanitized, so the refs the board
  // named are sanitized the same way before they become lookup keys (a no-op
  // for ordinary `TP-NNNN` refs).
  const known = {};
  for (const task of Object.values(env.tasksByRef)) {
    const name = taskDirName(task.identifier);
    if (!(name in known)) known[name] = task.identifier;
  }
  const absent = new Set();
  for (const ref of input?.absentRefs ?? []) {
    if (typeof ref === "string" && ref !== "") absent.add(taskDirName(ref));
  }

  for (const project of Array.isArray(input?.projects) ? input.projects : []) {
    if (typeof project?.dir !== "string" || project.dir.trim() === "") continue;
    sweepTaskDirs(join(project.dir, MEERKAT_PROCESS_DIR), { known, absent }, env);
  }
  if (typeof input?.stateDir === "string" && input.stateDir !== "") sweepLoopDir(input.stateDir, env);

  return env.counts;
}
