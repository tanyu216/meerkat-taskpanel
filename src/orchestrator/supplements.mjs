/**
 * Cross-process Run Steering mailbox for mid-run supplements (BM-12 · ADR 0056).
 *
 * Mirrors `interrupts.mjs`:
 *   - `subscribe.mjs` sees `supplement_requested`, checks multi-host `loop_id`
 *     ownership, and atomically writes lightweight pointer `supplements/<id>.json`.
 *   - `session-drains.mjs#drainSupplements` drains on the 1 s clock AFTER
 *     `drainInterrupts`, hydrates the body once via `taskctl supplement get <id>`,
 *     caches it back into the mailbox file for zero-board-read retries, and
 *     delivers serially per `(session_id, dispatch_gen)` in ascending `seq`.
 *
 * Node builtins only; imports only `src/foundation/**` and `loop-store.mjs`.
 */

import { readdirSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";

import { ACTIVITY_EVENT } from "../foundation/board-vocabulary.mjs";
import { HUMAN_KIND, MAX_SUPPLEMENTS_PER_RUN_DEFAULT } from "../foundation/constants.mjs";
import { STATE_FILES } from "../foundation/loop-state.mjs";
import { createDirectoryMailbox } from "./loop-store.mjs";

export const SUPPLEMENT_MAILBOX_VERSION = 1;

/** Retry backoff ladder for `retryable` adapter responses (1s -> 2s -> 4s). */
export const SUPPLEMENT_BACKOFF_MS = Object.freeze([1_000, 2_000, 4_000]);

/** Per-invocation timeout protecting the pool's 1 s drain clock. */
export const SUPPLEMENT_INVOKE_TIMEOUT_MS = 10_000;

/** Absolute mailbox TTL for orphaned pointer files. */
export const SUPPLEMENT_PRUNE_MS = 30 * 60_000;

/** Grace window before an unmatched local pointer is settled as `run_ended`. */
export const SUPPLEMENT_UNMATCHED_GRACE_MS = 2_000;

/** @param {string} stateDir */
export function supplementsDir(stateDir) {
  return join(String(stateDir), STATE_FILES.supplements);
}

function isoOf(value) {
  if (value === null || value === undefined || value === "") return null;
  const at = typeof value === "number" ? value : Date.parse(String(value));
  return Number.isFinite(at) ? new Date(at).toISOString() : null;
}

function mailFilename(supplementId) {
  const id = typeof supplementId === "string" ? supplementId.trim() : "";
  return id === "" ? null : `${encodeURIComponent(id)}.json`;
}

function normaliseMail(raw) {
  const supplementId =
    typeof (raw?.supplement_id ?? raw?.supplementId) === "string"
      ? String(raw.supplement_id ?? raw.supplementId).trim()
      : "";
  const sessionId =
    typeof (raw?.session_id ?? raw?.sessionId) === "string"
      ? String(raw.session_id ?? raw.sessionId).trim()
      : "";
  const dispatchGen = Number(raw?.dispatch_gen ?? raw?.dispatchGen);
  const seq = Number(raw?.seq);
  const requestedAt = isoOf(raw?.requested_at ?? raw?.requestedAt);
  if (
    supplementId === "" ||
    sessionId === "" ||
    !Number.isInteger(dispatchGen) ||
    dispatchGen < 1 ||
    !Number.isInteger(seq) ||
    seq < 1 ||
    requestedAt === null
  ) {
    return null;
  }
  const attempts = Number(raw?.attempts ?? 0);
  const limit = Number(raw?.limit);
  return {
    version: SUPPLEMENT_MAILBOX_VERSION,
    supplement_id: supplementId,
    task_id: typeof (raw?.task_id ?? raw?.taskId) === "string" && String(raw.task_id ?? raw.taskId) !== ""
      ? String(raw.task_id ?? raw.taskId)
      : null,
    session_id: sessionId,
    dispatch_gen: dispatchGen,
    seq,
    loop_id: typeof (raw?.loop_id ?? raw?.loopId) === "string" && String(raw.loop_id ?? raw.loopId) !== ""
      ? String(raw.loop_id ?? raw.loopId)
      : null,
    project_id:
      typeof (raw?.project_id ?? raw?.projectId) === "string" && String(raw.project_id ?? raw.projectId) !== ""
        ? String(raw.project_id ?? raw.projectId)
        : null,
    requested_at: requestedAt,
    body: typeof raw?.body === "string" ? raw.body : null,
    author_name:
      typeof (raw?.author_name ?? raw?.authorName) === "string" && String(raw.author_name ?? raw.authorName) !== ""
        ? String(raw.author_name ?? raw.authorName)
        : null,
    author_kind:
      typeof (raw?.author_kind ?? raw?.authorKind) === "string" && String(raw.author_kind ?? raw.authorKind) !== ""
        ? String(raw.author_kind ?? raw.authorKind)
        : null,
    created_at: isoOf(raw?.created_at ?? raw?.createdAt),
    limit: Number.isInteger(limit) && limit >= 1 ? limit : null,
    attempts: Number.isInteger(attempts) && attempts >= 0 ? attempts : 0,
    next_attempt_at: isoOf(raw?.next_attempt_at ?? raw?.nextAttemptAt),
  };
}

const supplementMailbox = createDirectoryMailbox({
  dirOf: supplementsDir,
  normalise: normaliseMail,
});

/** Is this activity frame a `supplement_requested` event? */
export function isSupplementRequestedActivity(activity) {
  return String(activity?.event ?? "") === ACTIVITY_EVENT.SUPPLEMENT_REQUESTED;
}

/**
 * Multi-host ownership filter (prevents split-brain `run_ended` writes).
 *
 * When `changes.loop_id` is present and this host has a `loopId`, they must
 * match strictly. When `changes.loop_id` is absent (older session or manual
 * registration), fall back to `isLocalProject(changes.project_id)`.
 *
 * @param {object|null|undefined} changes
 * @param {{loopId?: string|null, isLocalProject?: (project: string) => boolean}} [context]
 * @returns {boolean}
 */
export function belongsToLoop(changes, context = {}) {
  const targetLoop = typeof changes?.loop_id === "string" ? changes.loop_id.trim() : "";
  const localLoop = typeof context?.loopId === "string" ? context.loopId.trim() : "";
  if (targetLoop !== "" && localLoop !== "") {
    return targetLoop === localLoop;
  }
  if (targetLoop !== "" && localLoop === "") {
    return false;
  }
  const project = typeof changes?.project_id === "string" ? changes.project_id.trim() : "";
  if (project !== "" && typeof context?.isLocalProject === "function") {
    return context.isLocalProject(project) !== false;
  }
  return true;
}

/**
 * Atomically enqueue (or update) one supplement mailbox entry.
 *
 * @param {string} stateDir
 * @param {object} payload
 * @returns {{ok: boolean, file: string|null, error: string|null}}
 */
export function enqueueSupplement(stateDir, payload = {}) {
  const normalised = normaliseMail(payload);
  if (normalised === null) {
    return { ok: false, file: null, error: "invalid supplement mailbox payload" };
  }
  const name = mailFilename(normalised.supplement_id);
  if (name === null) {
    return { ok: false, file: null, error: "supplement_id is required" };
  }
  return supplementMailbox.write(stateDir, name, normalised);
}

/** Update an existing mailbox entry (e.g. cache hydrated body or retry backoff). */
export function updateSupplementMail(stateDir, entry) {
  return enqueueSupplement(stateDir, entry);
}

/**
 * Scan all mailbox entries sorted by `(session_id, dispatch_gen, seq)` ascending.
 *
 * @param {string} stateDir
 * @returns {{entries: object[], corrupt: string[]}}
 */
export function readSupplementMailbox(stateDir) {
  const scanned = supplementMailbox.scan(stateDir);
  const entries = scanned.entries.slice().sort((a, b) => {
    if (a.session_id !== b.session_id) return a.session_id < b.session_id ? -1 : 1;
    if (a.dispatch_gen !== b.dispatch_gen) return a.dispatch_gen - b.dispatch_gen;
    if (a.seq !== b.seq) return a.seq - b.seq;
    return Date.parse(a.requested_at) - Date.parse(b.requested_at);
  });
  return { entries, corrupt: scanned.corrupt };
}

/** Idempotently remove one mailbox file. */
export function removeSupplementMail(entryOrFile) {
  const file = typeof entryOrFile === "string" ? entryOrFile : entryOrFile?.file;
  if (typeof file !== "string" || file === "") return false;
  try {
    rmSync(file, { force: true });
    return true;
  } catch {
    return false;
  }
}

/** Remove expired or unreadable mailbox files past `ttlMs`. */
export function pruneSupplementMailbox(stateDir, options = {}) {
  const now = Number.isFinite(options.now) ? Number(options.now) : Date.now();
  const ttlMs = Number(options.ttlMs ?? SUPPLEMENT_PRUNE_MS);
  const dir = supplementsDir(stateDir);
  let names;
  try {
    names = readdirSync(dir);
  } catch {
    return { removed: 0, corrupt: 0 };
  }
  let removed = 0;
  let corrupt = 0;
  for (const name of names) {
    if (!name.endsWith(".json")) continue;
    const file = join(dir, name);
    let at = Number.NaN;
    try {
      const raw = JSON.parse(readFileSync(file, "utf8"));
      at = Date.parse(String(raw?.requested_at ?? ""));
      if (!Number.isFinite(at)) corrupt += 1;
    } catch {
      corrupt += 1;
    }
    if (Number.isFinite(at) && now - at <= ttlMs) continue;
    try {
      rmSync(file, { force: true });
      removed += 1;
    } catch {
      // Retry next pass.
    }
  }
  return { removed, corrupt };
}

/**
 * Format one mid-run guidance prompt delivered to an in-flight adapter turn.
 *
 * @param {{seq: number, limit?: number|null, author?: string|null, createdAt?: string|null, body: string}} input
 * @returns {string}
 */
export function formatSupplementPrompt(input) {
  const seq = Number(input?.seq ?? 1);
  const limit = Number.isInteger(input?.limit) && input.limit >= 1
    ? input.limit
    : MAX_SUPPLEMENTS_PER_RUN_DEFAULT;
  const author =
    typeof input?.author === "string" && input.author.trim() !== ""
      ? input.author.trim()
      : HUMAN_KIND;
  const stamp =
    typeof input?.createdAt === "string" && input.createdAt.trim() !== ""
      ? input.createdAt.trim()
      : new Date().toISOString();
  const body = String(input?.body ?? "").trim();
  return [
    `[Mid-run guidance #${seq}/${limit} from ${author} at ${stamp}]`,
    body,
    "[End of mid-run guidance — apply this to your current turn if still relevant.]",
  ].join("\n");
}
