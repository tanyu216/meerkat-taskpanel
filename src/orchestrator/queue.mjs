/**
 * The loop's durable work queues.
 *
 * Two kinds of work travel through the scheduler:
 *
 *   * **continue** — the board-wide judgment turn. It is *coalesced*: a request
 *     that arrives while one is already pending replaces it, because the next
 *     turn rebuilds the same prompt from current state.
 *   * **card** — one claimed card's handoff for a lane session. These are
 *     *not* coalesced: every card is a distinct unit of work, and a retry must
 *     not silently swallow a second card.
 *
 * All writes are atomic (temp file + rename), so a crash leaves either the old
 * file or the new one, never a half-written queue. Reads are fail-soft: a
 * missing or corrupt queue is an empty queue, and the caller logs the reason.
 *
 * Node builtins only; no network, no dependencies.
 */

import { chmodSync, mkdirSync } from "node:fs";
import { join } from "node:path";

import { ROLE_LANE } from "../foundation/board-vocabulary.mjs";
import { UNKNOWN_VALUE } from "../foundation/constants.mjs";
import { acquireFileLock, releaseFileLock } from "../foundation/file-lock.mjs";

import { writeDeliveryRecord } from "./deliveries.mjs";
import { readJsonFile, writeJsonFile } from "./loop-store.mjs";
import {
  decideRetrySessionInheritance,
  mergePoisonedSessions,
  normalizePoisonedSessions,
  retirePoisonedSession,
} from "./resume-lifecycle.mjs";
export { readJsonFile, writeJsonFile } from "./loop-store.mjs";

// The names live in the shared foundation module now; re-exported because this
// module was their first home and the loop tests import them from here.
export { QUEUE_FILES } from "../foundation/loop-state.mjs";
import {
  canTransitionQueueStatus,
  DISPATCH_REJECT_REASON,
  LIVE_STATUSES,
  QUEUE_FILES,
  QUEUE_KIND,
  QUEUE_STATUS,
  STALE_CLAIM_FALLBACK_MS,
} from "../foundation/loop-state.mjs";

/** A card handoff's terminal failure threshold. */
export const DEFAULT_CARD_MAX_ATTEMPTS = 3;
/**
 * How many crash recoveries one worker row survives before it is stopped.
 *
 * A crash is not a delivery attempt, so it has its own counter; three in a row
 * means the same session cannot be restored and replaying it is the loop.
 */
export const DEFAULT_RECOVERY_MAX = 3;

/**
 * Rows that are history, not work. A row's id is deterministic (`<card>-<role>`),
 * so once an old row is terminal a new handoff for the same card carries the
 * *same* id (`enqueueCard`). Every mutator must therefore skip terminal rows, or
 * one requeue inflates — and can resurrect — the retained history.
 *
 * `interrupted` (TP-0125) is terminal on purpose: a turn whose card left the
 * claim cycle has no work left, and it must never spend an attempt, a timeout or
 * a recovery. The row stays for inspection until the ordinary retention prune.
 */
const TERMINAL_CARD_STATUSES = new Set([QUEUE_STATUS.DONE, QUEUE_STATUS.FAILED, QUEUE_STATUS.INTERRUPTED]);
const isTerminalCard = (entry) => TERMINAL_CARD_STATUSES.has(String(entry?.status ?? ""));
export const isTerminalCardRow = isTerminalCard;

/**
 * Extract the `(expectedGeneration, expectedDispatchedAt)` CAS fence from a
 * claimed queue row. Returns `{}` for a pre-BM-08 or unclaimed row so legacy
 * callers keep working without inventing a bogus fence.
 *
 * @param {object|null|undefined} row
 * @returns {{expectedGeneration?: number, expectedDispatchedAt?: string}}
 */
export function dispatchFenceOf(row) {
  const fence = {};
  if (Number.isInteger(row?.dispatch_gen) && row.dispatch_gen > 0) {
    fence.expectedGeneration = row.dispatch_gen;
  }
  if (typeof row?.dispatchedAt === "string" && row.dispatchedAt !== "") {
    fence.expectedDispatchedAt = row.dispatchedAt;
  }
  return fence;
}

/**
 * Whether `entry` matches an optional `(dispatch_gen, dispatchedAt)` generation fence (BM-08).
 *
 * @param {object} entry
 * @param {{expectedGeneration?: number|null, expectedDispatchedAt?: string|null}} [fence]
 * @returns {boolean}
 */
function matchesDispatchFence(entry, fence = {}) {
  if (fence.expectedGeneration !== undefined && fence.expectedGeneration !== null) {
    if (Number(entry?.dispatch_gen ?? 0) !== Number(fence.expectedGeneration)) return false;
  }
  if (fence.expectedDispatchedAt !== undefined && fence.expectedDispatchedAt !== null) {
    if ((entry?.dispatchedAt ?? null) !== String(fence.expectedDispatchedAt)) return false;
  }
  return true;
}

/**
 * Single CAS state + generation guard shared by every queue mutator (BM-08).
 *
 * Returns `{ ok: true, reason: null }` only when:
 *   1. `from -> targetStatus` is permitted by `QUEUE_ALLOWED_TRANSITIONS`,
 *   2. `from` is in `allowedFrom` (when specified), and
 *   3. the row's `(dispatch_gen, dispatchedAt)` matches the caller's fence (when specified).
 *
 * @param {object} entry
 * @param {string} targetStatus
 * @param {{allowedFrom?: string[]|null, expectedGeneration?: number|null, expectedDispatchedAt?: string|null}} [guard]
 * @returns {{ok: boolean, reason: null|"invalid_transition"|"stale_dispatch"}}
 */
function checkQueueCas(entry, targetStatus, guard = {}) {
  if (!matchesDispatchFence(entry, guard)) {
    return { ok: false, reason: "stale_dispatch" };
  }
  const from = String(entry?.status ?? "");
  if (!canTransitionQueueStatus(from, targetStatus)) {
    return { ok: false, reason: "invalid_transition" };
  }
  if (Array.isArray(guard.allowedFrom) && !guard.allowedFrom.includes(from)) {
    return { ok: false, reason: "invalid_transition" };
  }
  return { ok: true, reason: null };
}

/**
 * Persist the 待交付 witness for one row that is about to walk terminal —
 * TP-0576. The invariant this buys: *the row is terminal ⇒ the record exists*.
 * A refused write skips the row's walk (the caller reports the error; the next
 * tick retries the same terminal write), so no row is ever terminal without
 * its record.
 *
 * @param {string} stateDir
 * @param {object} entry the queue row
 * @param {object|null} delivery the caller's payload (outcome, report, hold, …)
 * @param {string} at the walk's timestamp
 * @param {number} attempts the count the walk lands with (the witness quotes
 *   the count the hold body will, post-increment for the attempt-cap arm)
 * @returns {{ok: boolean, error: string|null}}
 */
function writeRowDeliveryRecord(stateDir, entry, delivery, at, attempts, options = {}) {
  if (delivery === null || delivery === undefined) return { ok: true, error: null, code: null };
  return writeDeliveryRecord(
    stateDir,
    {
      ...delivery,
      id: entry.id,
      card: entry.card,
      role: entry.role,
      round: rowRound(entry),
      attempts,
      at,
    },
    options,
  );
}

/**
 * @param {string} stateDir
 * @returns {{cards: string, ledger: string, sessions: string}}
 */
function queuePaths(stateDir) {
  const dir = String(stateDir);
  return {
    cards: join(dir, QUEUE_FILES.cards),
    ledger: join(dir, QUEUE_FILES.ledger),
    sessions: join(dir, QUEUE_FILES.sessions),
    workspaces: join(dir, QUEUE_FILES.workspaces),
  };
}

/**
 * Create the state directory (`0700`) and report whether it is usable.
 *
 * The loop's state holds worker transcripts and session ids, so the directory is
 * private. The old boolean return swallowed the failure and let a later write
 * fail with a bare ENOENT; callers now surface this error instead of degrading.
 *
 * @param {string} dir
 * @returns {{ok: boolean, error: string|null}}
 */
export function ensureStateDir(dir) {
  try {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    try {
      chmodSync(dir, 0o700);
    } catch {
      // An existing directory we cannot chmod is still usable; a write that
      // cannot land will report its own error at the call site.
    }
    return { ok: true, error: null };
  } catch (err) {
    return { ok: false, error: `${dir}: ${err.message}` };
  }
}

/** @param {string} stateDir */
export function readCards(stateDir) {
  const read = readJsonFile(queuePaths(stateDir).cards, { version: 1, cards: [] });
  if (read.error !== null) return { value: { version: 1, cards: [] }, error: read.error };
  const value = read.value && typeof read.value === "object" ? read.value : { version: 1, cards: [] };
  if (!Array.isArray(value.cards)) value.cards = [];
  return { value, error: null };
}

/** @param {string} stateDir @param {{version: number, cards: object[]}} value @param {{fs?: object}} [options] */
function writeCards(stateDir, value, options = {}) {
  return writeJsonFile(queuePaths(stateDir).cards, value, options.fs);
}

/** The interprocess lock beside the cards queue. */
function cardsLockPath(stateDir) {
  return `${queuePaths(stateDir).cards}.lock`;
}

/**
 * Run one queue mutation under the interprocess lock.
 *
 * The tick process enqueues while the pool process claims, requeues and
 * completes; the file write is atomic but the read-modify-write is not. A lock
 * that cannot be taken returns the caller's own "could not mutate" shape, so a
 * tick retries next pass instead of writing a lost update. Re-entry nests (see
 * `file-lock.mjs`), so a mutator may call another mutator.
 *
 * @template T
 * @param {string} stateDir
 * @param {T} busy the caller's failure value (its `error` is filled in)
 * @param {() => T} fn
 * @returns {T}
 */
function locked(stateDir, busy, fn) {
  const path = cardsLockPath(stateDir);
  let lock;
  try {
    lock = acquireFileLock(path);
  } catch (err) {
    return {
      ...busy,
      error: `cards.queue lock failed: ${err?.message ?? String(err)}`,
      code: err?.code ?? null,
    };
  }
  if (!lock.acquired) {
    return {
      ...busy,
      error: `cards.queue is locked by another loop process (${lock.reason ?? "busy"})`,
      code: null,
    };
  }
  try {
    return fn();
  } finally {
    releaseFileLock(path, lock.token);
  }
}

/** A card's dedupe key: one handoff per (card, role). */
function cardKey(card) {
  // The question lane is keyed by the question, not by the card: one card may
  // ask twice, and each question deserves its own answer.
  if (String(card?.queue_kind ?? "") === QUEUE_KIND.QUESTION) {
    return `q\u0000${String(card.card ?? "")}\u0000${String(card.question_id ?? "")}`;
  }
  return `${String(card.card ?? card.id ?? "")}\u0000${String(card.role ?? ROLE_LANE.WORKER)}`;
}

/** A row's delivery round; older rows may only carry `delivery_round`. */
function rowRound(row) {
  const value = Number(row?.round ?? row?.delivery_round ?? 1);
  return Number.isFinite(value) && value > 0 ? value : 1;
}

/**
 * The rework-continuity flags a row carries. They are additive: a row written
 * by an older loop has none and reads as a normal round.
 */
function continuityFields(row) {
  const carry = Number(row?.carry_from_round);
  return {
    rework: row?.rework === true,
    carry_from_round: Number.isInteger(carry) && carry > 0 ? carry : null,
    force_fresh: row?.force_fresh === true,
  };
}

/** @param {unknown} value @returns {string|null} */
function nonEmptySessionId(value) {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return trimmed === "" ? null : trimmed;
}

/** The canonical shape of one queue row. */
function normaliseRow(row, id = undefined) {
  return {
    version: 1,
    ...row,
    id: id ?? row.id ?? `${row.card}-${row.role ?? ROLE_LANE.WORKER}`,
    queue_kind: row.queue_kind ?? QUEUE_KIND.HANDOFF,
    role: row.role ?? ROLE_LANE.WORKER,
    ...continuityFields(row),
    // The board identity selected for this handoff (Jobs/Linus/Turing). It is
    // additive metadata: the dedupe key stays (card, role).
    agent_role: row.agent_role ?? null,
    // The platform carrying the role this row dispatches to. Session keys are
    // (actor_kind, …): two kinds in one pool must never collide, and a role
    // migrated to another kind must never resume the old kind's native session.
    actor_kind: row.actor_kind ?? null,
    // ADR 0055 — dispatch-time LLM routing provenance.
    requested_model: nonEmptySessionId(row.requested_model),
    routing_rule_id: nonEmptySessionId(row.routing_rule_id),
    routing_reason: nonEmptySessionId(row.routing_reason),
    // Every handoff row names its own card session, review or worker.
    worker_key: row.worker_key ?? null,
    // The subscriber maps an event's UUID back to this row; keep the shape
    // stable even for a legacy caller that knows no UUID.
    task_id: row.task_id ?? null,
    review_of: row.review_of ?? null,
    review_round: row.review_round ?? null,
    status: QUEUE_STATUS.PENDING,
    enqueuedAt: row.enqueuedAt ?? new Date().toISOString(),
    claimedAt: null,
    claimedBy: null,
    claimedByPid: null,
    // BM-08 — monotonic dispatch generation + dispatch timestamp fence.
    // Starts at 0 while pending, increments on every `claimCards`, and is
    // preserved across requeue/resume/supersede so a stale generation can
    // never start, acknowledge, requeue, or close a newer claim.
    dispatch_gen:
      Number.isInteger(Number(row.dispatch_gen)) && Number(row.dispatch_gen) >= 0
        ? Number(row.dispatch_gen)
        : 0,
    dispatchedAt: row.dispatchedAt ?? null,
    startedAt: row.startedAt ?? null,
    attempts: Number(row.attempts ?? 0),
    // Crash recoveries are not delivery attempts: a crash is not a failure, but
    // a card that crashes three times in a row is a loop and is stopped.
    recoveries: Number(row.recoveries ?? 0),
    // The attempt bound's key. A question row keys on its question id, a route
    // row on the row id; `question_id` is kept as the legacy spelling.
    dispatch_key: row.dispatch_key ?? row.question_id ?? null,
    lastError: null,
    // Why the last turn failed (BM-03): one stable failure_reason the retry
    // whitelist reads. `null` until a settled failure writes it; a mutator
    // write without one clears it, the same latest-wins rule as `lastError`.
    failure_reason: row.failure_reason ?? null,
    // BM-09 — session pointer lifecycle: pinned mid-flight (fill-empty-slot
    // only), inherited across non-toxic retries, retired on positive poison.
    session_id: nonEmptySessionId(row.session_id),
    session_inherited: typeof row.session_inherited === "boolean" ? row.session_inherited : null,
    poisoned_sessions: normalizePoisonedSessions(row.poisoned_sessions),
    retry_of_id: nonEmptySessionId(row.retry_of_id),
  };
}

/**
 * Add one card handoff. A pending/processing entry for the same (card, role,
 * round, target) is idempotent. A **different round or worktree** supersedes a
 * pending row in place; a processing row is left alone and reported as
 * `superseded` so the caller can retry after the in-flight turn.
 *
 * @param {string} stateDir
 * @param {{card: string, role?: string, round?: number, target_dir?: string, [key: string]: unknown}} card
 * @returns {{ok: boolean, coalesced: boolean, replaced?: boolean, superseded?: boolean, error: string|null}}
 */
export function enqueueCard(stateDir, card) {
  return locked(
    stateDir,
    { ok: false, coalesced: false, replaced: false, superseded: false, error: null },
    () => enqueueCardUnlocked(stateDir, card),
  );
}

/** Whether a terminal row duplicates the row being enqueued (TP-0806). */
function matchesTerminalDuplicate(entry, key, nextId, isQuestion) {
  if (!isTerminalCard(entry)) return false;
  if (cardKey(entry) === key) return true;
  return !isQuestion && nextId !== "" && String(entry.id) === nextId;
}

/** Sum the director dispatch count already spent by removed terminal question rows. */
function sumRowDispatches(rows) {
  let total = 0;
  for (const row of rows) {
    total += Number(row?.prior_dispatches ?? 0) + Math.max(1, Number(row?.attempts ?? 0));
  }
  return total;
}

function enqueueCardUnlocked(stateDir, card) {
  const read = readCards(stateDir);
  if (read.error !== null) return { ok: false, coalesced: false, error: read.error };
  const value = read.value;
  const key = cardKey(card);
  const existing = value.cards.find(
    (entry) => cardKey(entry) === key && (entry.status === QUEUE_STATUS.PENDING || entry.status === QUEUE_STATUS.PROCESSING),
  );
  if (existing !== undefined) {
    const isQuestion = String(existing.queue_kind ?? "") === QUEUE_KIND.QUESTION;
    const sameRound = rowRound(existing) === rowRound(card);
    const sameTarget = String(existing.target_dir ?? "") === String(card.target_dir ?? "");
    if (sameRound && sameTarget) {
      // A re-enqueue can carry the one-shot reset or the rework marker the
      // existing pending row does not have yet; the row is the same work, so
      // the flags merge rather than being dropped by the coalescer.
      const merged = continuityFields({
        rework: existing.rework === true || card.rework === true,
        carry_from_round: card.carry_from_round ?? existing.carry_from_round,
        force_fresh: existing.force_fresh === true || card.force_fresh === true,
      });
      // A decision row's packet is a snapshot of the same round: a re-enqueue
      // that carries one fills a row queued without it (an older loop, a read
      // that failed). An existing packet is never overwritten.
      const fillsPacket =
        existing.status !== QUEUE_STATUS.PROCESSING &&
        (existing.decision_packet === undefined || existing.decision_packet === null) &&
        card.decision_packet !== undefined &&
        card.decision_packet !== null;
      const changed =
        merged.rework !== (existing.rework === true) ||
        merged.carry_from_round !== (existing.carry_from_round ?? null) ||
        merged.force_fresh !== (existing.force_fresh === true) ||
        fillsPacket;
      if (changed) {
        if (existing.status === QUEUE_STATUS.PROCESSING) {
          // An in-flight row is not rewritten; the flag waits for the next
          // round instead of being swallowed by a turn already running.
          return { ok: true, coalesced: true, replaced: false, superseded: true, error: null };
        }
        const index = value.cards.indexOf(existing);
        value.cards[index] = {
          ...existing,
          ...merged,
          ...(fillsPacket ? { decision_packet: card.decision_packet } : {}),
        };
        const written = writeCards(stateDir, value);
        return {
          ok: written.ok,
          coalesced: true,
          replaced: false,
          superseded: false,
          merged: true,
          error: written.error,
        };
      }
      return { ok: true, coalesced: true, replaced: false, superseded: false, error: null };
    }
    if (existing.status === QUEUE_STATUS.PROCESSING) {
      return { ok: true, coalesced: true, replaced: false, superseded: true, error: null };
    }
    // A pending row for an older round/tree is superseded in place: one row per
    // (card, role), so the round bump cannot be swallowed by the coalescer.
    const removed = [];
    value.cards = value.cards.filter((entry) => {
      if (matchesTerminalDuplicate(entry, key, String(existing.id ?? ""), isQuestion)) {
        removed.push(entry);
        return false;
      }
      return true;
    });
    const index = value.cards.indexOf(existing);
    const preservedGen = Math.max(
      Number(existing.dispatch_gen ?? 0),
      Number(card.dispatch_gen ?? 0),
      ...removed.map((entry) => Number(entry.dispatch_gen ?? 0)),
    );
    const priorDispatches = isQuestion
      ? Number(existing.prior_dispatches ?? 0) + sumRowDispatches(removed)
      : 0;
    value.cards[index] = {
      ...normaliseRow(card, existing.id),
      dispatch_gen: preservedGen,
      attempts: 0,
      lastError: `superseded by round ${rowRound(card)}`,
      ...(priorDispatches > 0 ? { prior_dispatches: priorDispatches } : {}),
    };
    const written = writeCards(stateDir, value);
    return { ok: written.ok, coalesced: false, replaced: true, superseded: false, error: written.error };
  }
  // A queue row's discriminator is `queue_kind` (`handoff`|`question`). The
  // card's board `kind` (`task`|`epic`) is never copied onto a row: the two
  // vocabularies must not be confused, and a caller that passes a candidate
  // projection would otherwise smuggle one in.
  const { kind: _boardKind, ...row } = card ?? {};
  const next = normaliseRow(row);
  const isQuestion = String(next.queue_kind ?? "") === QUEUE_KIND.QUESTION;
  // TP-0806 — replace any terminal row sharing this key / id so `<card>-<role>`
  // never accumulates duplicate rows in `cards.queue.json`, while preserving
  // the monotonic `dispatch_gen` watermark (BM-08) and question dispatch count.
  const removed = [];
  value.cards = value.cards.filter((entry) => {
    if (matchesTerminalDuplicate(entry, key, String(next.id ?? ""), isQuestion)) {
      removed.push(entry);
      return false;
    }
    return true;
  });
  if (removed.length > 0) {
    next.dispatch_gen = Math.max(
      Number(next.dispatch_gen ?? 0),
      ...removed.map((entry) => Number(entry.dispatch_gen ?? 0)),
    );
    if (isQuestion) {
      next.prior_dispatches = Number(next.prior_dispatches ?? 0) + sumRowDispatches(removed);
    }
  }
  value.cards.push(next);
  const written = writeCards(stateDir, value);
  return { ok: written.ok, coalesced: false, replaced: false, superseded: false, error: written.error };
}

/**
 * Re-own processing rows after a restart. The previous pool's pid is dead, so
 * `recoverStaleCards` would requeue these; the worker recovery path takes them
 * first and keeps the same row/id for the resume.
 *
 * @param {string} stateDir
 * @param {string[]} ids
 * @param {{claimedBy?: string, claimedByPid?: number, now?: string}} [options]
 * @returns {{ok: boolean, cards: object[], error: string|null}}
 */
export function reownCards(stateDir, ids, options = {}) {
  return locked(stateDir, { ok: false, cards: [], error: null }, () =>
    reownCardsUnlocked(stateDir, ids, options),
  );
}

function reownCardsUnlocked(stateDir, ids, options = {}) {
  const wanted = new Set((ids ?? []).map(String));
  const read = readCards(stateDir);
  if (read.error !== null) return { ok: false, cards: [], error: read.error };
  const value = read.value;
  const now = options.now ?? new Date().toISOString();
  const owned = [];
  for (const entry of value.cards) {
    if (!wanted.has(String(entry.id))) continue;
    const guard = checkQueueCas(entry, QUEUE_STATUS.PROCESSING, {
      allowedFrom: [QUEUE_STATUS.PROCESSING],
      expectedGeneration: options.expectedGeneration,
      expectedDispatchedAt: options.expectedDispatchedAt,
    });
    if (!guard.ok) continue;
    entry.claimedBy = String(options.claimedBy ?? entry.claimedBy ?? UNKNOWN_VALUE);
    entry.claimedByPid = Number.isInteger(options.claimedByPid)
      ? options.claimedByPid
      : entry.claimedByPid ?? null;
    entry.claimedAt = now;
    owned.push(entry);
  }
  if (owned.length === 0) return { ok: true, cards: [], error: null, code: null };
  const written = writeCards(stateDir, value, options);
  return { ok: written.ok, cards: written.ok ? owned : [], error: written.error, code: written.code ?? null };
}

/**
 * Acknowledge / start a claimed dispatch under the triple fence
 * `(id, expectedGeneration, expectedDispatchedAt)` (BM-08).
 *
 * A stale dispatch carrying an older generation or `dispatchedAt` matches 0
 * rows and returns `{ ok: true, started: false, reason: "stale_dispatch" }`,
 * preventing an outdated turn from starting a newer claim generation.
 *
 * @param {string} stateDir
 * @param {string} id
 * @param {{expectedGeneration?: number|null, expectedDispatchedAt?: string|null, now?: string}} [options]
 * @returns {{ok: boolean, started: boolean, reason: string|null, row: object|null, error: string|null}}
 */
export function startCardDispatch(stateDir, id, options = {}) {
  return locked(
    stateDir,
    { ok: false, started: false, reason: "locked", row: null, error: null },
    () => startCardDispatchUnlocked(stateDir, id, options),
  );
}

function startCardDispatchUnlocked(stateDir, id, options = {}) {
  const read = readCards(stateDir);
  if (read.error !== null) {
    return { ok: false, started: false, reason: "read_error", row: null, error: read.error };
  }
  const value = read.value;
  const targetId = String(id ?? "");
  let entry = value.cards.find((row) => String(row.id) === targetId && !isTerminalCard(row));
  if (entry === undefined) {
    for (let i = value.cards.length - 1; i >= 0; i -= 1) {
      if (String(value.cards[i].id) === targetId) {
        entry = value.cards[i];
        break;
      }
    }
  }
  if (entry === undefined) {
    return { ok: true, started: false, reason: "not_found", row: null, error: null };
  }
  const guard = checkQueueCas(entry, QUEUE_STATUS.PROCESSING, {
    allowedFrom: [QUEUE_STATUS.PROCESSING],
    expectedGeneration: options.expectedGeneration,
    expectedDispatchedAt: options.expectedDispatchedAt,
  });
  if (!guard.ok) {
    return {
      ok: true,
      started: false,
      reason: guard.reason === "stale_dispatch" ? "stale_dispatch" : "not_processing",
      row: entry,
      error: null,
    };
  }
  entry.startedAt = options.now ?? new Date().toISOString();
  const written = writeCards(stateDir, value);
  return {
    ok: written.ok,
    started: written.ok,
    reason: written.ok ? null : "write_error",
    row: written.ok ? entry : null,
    error: written.error,
  };
}

/**
 * Mid-flight session pin (BM-09): fill-empty-slot only, including terminal /
 * interrupted (cancelled) rows for provenance.
 *
 * Semantics:
 *   - If `entry.session_id` is empty (`null` or `""`), writes `sessionId` and
 *     returns `{ ok: true, pinned: true, alreadyPinned: false }`.
 *   - If `entry.session_id` is already populated, refuses to overwrite and
 *     returns `{ ok: true, pinned: false, alreadyPinned: true, existingSessionId }`.
 *   - Does NOT restrict `entry.status`: a row that transitioned to `interrupted`
 *     (cancelled) or `done`/`failed` while the async pin was in flight still
 *     fills its empty slot.
 *   - When `expectedGeneration` is provided, refuses if `entry.dispatch_gen`
 *     has moved to a newer generation (`stale: true`, BM-08 fence).
 *
 * @param {string} stateDir
 * @param {string} id
 * @param {string} sessionId
 * @param {{expectedGeneration?: number|null}} [options]
 * @returns {{ok: boolean, pinned: boolean, alreadyPinned: boolean, stale: boolean,
 *   existingSessionId?: string|null, reason?: string|null, row: object|null, error: string|null}}
 */
export function pinCardSession(stateDir, id, sessionId, options = {}) {
  const sid = nonEmptySessionId(sessionId);
  if (sid === null) {
    return {
      ok: false,
      pinned: false,
      alreadyPinned: false,
      stale: false,
      reason: "empty_session_id",
      row: null,
      error: "session id must be a non-empty string",
    };
  }
  return locked(
    stateDir,
    {
      ok: false,
      pinned: false,
      alreadyPinned: false,
      stale: false,
      reason: "locked",
      row: null,
      error: null,
    },
    () => pinCardSessionUnlocked(stateDir, id, sid, options),
  );
}

function pinCardSessionUnlocked(stateDir, id, sid, options = {}) {
  const read = readCards(stateDir);
  if (read.error !== null) {
    return {
      ok: false,
      pinned: false,
      alreadyPinned: false,
      stale: false,
      reason: "read_error",
      row: null,
      error: read.error,
    };
  }
  const value = read.value;
  const targetId = String(id ?? "");
  const hasGenFence =
    options.expectedGeneration !== undefined && options.expectedGeneration !== null;
  const expectedGen = hasGenFence ? Number(options.expectedGeneration) : null;

  let entry;
  if (hasGenFence) {
    // Prefer an exact generation match (in any status, including interrupted/terminal).
    for (let i = value.cards.length - 1; i >= 0; i -= 1) {
      const candidate = value.cards[i];
      if (String(candidate.id) === targetId && Number(candidate.dispatch_gen ?? 0) === expectedGen) {
        entry = candidate;
        break;
      }
    }
  }
  if (entry === undefined) {
    entry = value.cards.find((row) => String(row.id) === targetId && !isTerminalCard(row));
  }
  if (entry === undefined) {
    for (let i = value.cards.length - 1; i >= 0; i -= 1) {
      if (String(value.cards[i].id) === targetId) {
        entry = value.cards[i];
        break;
      }
    }
  }
  if (entry === undefined) {
    return {
      ok: true,
      pinned: false,
      alreadyPinned: false,
      stale: false,
      reason: "not_found",
      row: null,
      error: null,
    };
  }
  if (hasGenFence && Number(entry.dispatch_gen ?? 0) !== expectedGen) {
    return {
      ok: true,
      pinned: false,
      alreadyPinned: false,
      stale: true,
      reason: "stale_dispatch",
      row: entry,
      error: null,
    };
  }
  const existing = nonEmptySessionId(entry.session_id);
  if (existing !== null) {
    return {
      ok: true,
      pinned: false,
      alreadyPinned: true,
      stale: false,
      existingSessionId: existing,
      reason: "already_pinned",
      row: entry,
      error: null,
    };
  }
  entry.session_id = sid;
  const written = writeCards(stateDir, value);
  return {
    ok: written.ok,
    pinned: written.ok,
    alreadyPinned: false,
    stale: false,
    reason: written.ok ? null : "write_error",
    row: written.ok ? entry : null,
    error: written.error,
  };
}

/**
 * Build a retry child queue row from a failed/settled parent row (BM-09).
 *
 * Applies `decideRetrySessionInheritance`: clean failures inherit `session_id`
 * (`session_inherited: true`), while toxic failures (or already-retired ids)
 * retire the poisoned session into `poisoned_sessions` and drop `session_id`
 * (`null`, `session_inherited: false`).
 *
 * @param {object} parentRow
 * @param {{id?: string, failureReason?: string|null, resumeRejected?: string|null,
 *   poisonedSessions?: unknown, now?: string, attempts?: number}} [options]
 * @returns {{row: object, inherited: boolean, poisoned: boolean, reason: string}}
 */
export function buildRetryCardRow(parentRow, options = {}) {
  const now = options.now ?? new Date().toISOString();
  const existingPoisoned = mergePoisonedSessions(
    parentRow?.poisoned_sessions,
    options.poisonedSessions,
  );
  const parentSid = nonEmptySessionId(parentRow?.session_id);
  const inheritance = decideRetrySessionInheritance({
    sessionId: parentSid,
    failureReason: options.failureReason ?? parentRow?.failure_reason ?? null,
    resumeRejected: options.resumeRejected ?? null,
    poisonedSessions: existingPoisoned,
  });
  const poisonedList =
    inheritance.poisoned && parentSid !== null
      ? retirePoisonedSession(existingPoisoned, parentSid, {
          reason: inheritance.reason,
          at: now,
        }).list
      : existingPoisoned;
  const nextAttempts = Number(options.attempts ?? parentRow?.attempts ?? 0);
  const childId =
    typeof options.id === "string" && options.id !== ""
      ? options.id
      : `${String(parentRow?.id ?? parentRow?.card ?? "card")}-retry-${nextAttempts + 1}`;
  const row = normaliseRow(
    {
      ...parentRow,
      id: childId,
      retry_of_id: String(parentRow?.id ?? ""),
      enqueuedAt: now,
      dispatch_gen: Math.max(Number(parentRow?.dispatch_gen ?? 0), 0),
      dispatchedAt: null,
      startedAt: null,
      completedAt: undefined,
      attempts: nextAttempts,
      recoveries: Number(parentRow?.recoveries ?? 0),
      failure_reason: null,
      lastError: null,
      session_id: inheritance.inherit ? inheritance.sessionId : null,
      session_inherited: inheritance.inherit,
      poisoned_sessions: poisonedList,
    },
    childId,
  );
  delete row.completedAt;
  return {
    row,
    inherited: inheritance.inherit,
    poisoned: inheritance.poisoned,
    reason: inheritance.reason,
  };
}

/**
 * Persist a retry child row derived from an existing parent row in
 * `cards.queue.json` (BM-09).
 *
 * @param {string} stateDir
 * @param {string} parentRowId
 * @param {{id?: string, failureReason?: string|null, resumeRejected?: string|null,
 *   poisonedSessions?: unknown, now?: string, attempts?: number}} [options]
 * @returns {{ok: boolean, row: object|null, inherited: boolean, poisoned: boolean,
 *   reason: string|null, error: string|null}}
 */
export function enqueueRetryCard(stateDir, parentRowId, options = {}) {
  return locked(
    stateDir,
    { ok: false, row: null, inherited: false, poisoned: false, reason: "locked", error: null },
    () => enqueueRetryCardUnlocked(stateDir, parentRowId, options),
  );
}

function enqueueRetryCardUnlocked(stateDir, parentRowId, options = {}) {
  const read = readCards(stateDir);
  if (read.error !== null) {
    return {
      ok: false,
      row: null,
      inherited: false,
      poisoned: false,
      reason: "read_error",
      error: read.error,
    };
  }
  const value = read.value;
  const targetId = String(parentRowId ?? "");
  let parent;
  for (let i = value.cards.length - 1; i >= 0; i -= 1) {
    if (String(value.cards[i].id) === targetId) {
      parent = value.cards[i];
      break;
    }
  }
  if (parent === undefined) {
    return {
      ok: false,
      row: null,
      inherited: false,
      poisoned: false,
      reason: "not_found",
      error: `parent queue row ${targetId} not found`,
    };
  }
  const built = buildRetryCardRow(parent, options);
  value.cards.push(built.row);
  const written = writeCards(stateDir, value);
  return {
    ok: written.ok,
    row: written.ok ? built.row : null,
    inherited: built.inherited,
    poisoned: built.poisoned,
    reason: built.reason,
    error: written.error,
  };
}

/**
 * Return processing rows to pending **without** counting a delivery attempt.
 * Worker recovery uses this: a crash is not a failure, and the next tick
 * resumes the stored session. Crashes have their own counter — after
 * `maxRecoveries` (3) the row is failed and returned in `failedIds`, so a card
 * that crashes every time cannot replay forever.
 *
 * @param {string} stateDir
 * @param {string[]} ids
 * @param {{error?: string|null, failureReason?: string|null, maxRecoveries?: number}} [options]
 * @returns {{ok: boolean, resumed: number, failed: number, failedIds: string[], error: string|null}}
 */
export function resumeCards(stateDir, ids, options = {}) {
  return locked(stateDir, { ok: false, resumed: 0, failed: 0, failedIds: [], staleIds: [], error: null }, () =>
    resumeCardsUnlocked(stateDir, ids, options),
  );
}

function resumeCardsUnlocked(stateDir, ids, options = {}) {
  const wanted = new Set((ids ?? []).map(String));
  const maxRecoveries = Number(options.maxRecoveries ?? DEFAULT_RECOVERY_MAX);
  const read = readCards(stateDir);
  if (read.error !== null) {
    return { ok: false, resumed: 0, failed: 0, failedIds: [], staleIds: [], error: read.error };
  }
  const value = read.value;
  const now = options.now ?? new Date().toISOString();
  let resumed = 0;
  let failed = 0;
  const failedIds = [];
  const mutatedIds = new Set();
  const rawStaleIds = [];
  for (const entry of value.cards) {
    if (!wanted.has(String(entry.id))) continue;
    const recoveries = Number(entry.recoveries ?? 0) + 1;
    const walksTerminal = recoveries >= maxRecoveries;
    const targetStatus = walksTerminal ? QUEUE_STATUS.FAILED : QUEUE_STATUS.PENDING;
    const guard = checkQueueCas(entry, targetStatus, {
      allowedFrom: [QUEUE_STATUS.PROCESSING],
      expectedGeneration: options.expectedGeneration,
      expectedDispatchedAt: options.expectedDispatchedAt,
    });
    if (!guard.ok) {
      if (guard.reason === "stale_dispatch") rawStaleIds.push(String(entry.id));
      continue;
    }
    const existingSid = nonEmptySessionId(entry.session_id);
    const inheritance = decideRetrySessionInheritance({
      sessionId: existingSid,
      failureReason: options.failureReason ?? null,
      resumeRejected: options.resumeRejected ?? null,
      poisonedSessions: entry.poisoned_sessions,
    });
    if (inheritance.poisoned && existingSid !== null) {
      entry.poisoned_sessions = retirePoisonedSession(entry.poisoned_sessions, existingSid, {
        reason: inheritance.reason,
        at: now,
      }).list;
    }
    entry.recoveries = recoveries;
    entry.claimedAt = null;
    entry.claimedBy = null;
    entry.claimedByPid = null;
    entry.lastError = options.error ?? null;
    entry.failure_reason = options.failureReason ?? null;
    mutatedIds.add(String(entry.id));
    if (walksTerminal) {
      // A crash is not a delivery failure, but a card that crashes this many
      // times is a loop: stop replaying it and let the caller hold the card.
      entry.status = QUEUE_STATUS.FAILED;
      entry.lastError = `worker session recovery exhausted after ${recoveries} tries`;
      failed += 1;
      failedIds.push(String(entry.id));
    } else {
      entry.status = QUEUE_STATUS.PENDING;
      entry.dispatchedAt = null;
      entry.startedAt = null;
      if (existingSid !== null) {
        entry.session_id = inheritance.inherit ? inheritance.sessionId : null;
        entry.session_inherited = inheritance.inherit;
      }
      resumed += 1;
    }
  }
  const staleIds = [...new Set(rawStaleIds)].filter((id) => !mutatedIds.has(id));
  if (resumed === 0 && failed === 0) {
    return { ok: true, resumed: 0, failed: 0, failedIds: [], staleIds, error: null };
  }
  const written = writeCards(stateDir, value, options);
  return {
    ok: written.ok,
    resumed: written.ok ? resumed : 0,
    failed: written.ok ? failed : 0,
    failedIds: written.ok ? failedIds : [],
    staleIds,
    error: written.error,
    code: written.code ?? null,
  };
}

/**
 * Claim up to `limit` pending handoffs for one lane session.
 *
 * `ids` scopes the claim to one directory's (or lane's) rows. The pool groups
 * pending handoffs before claiming, so a first-come-first-served scan would let
 * one group claim another directory's rows. `queueKind` separates handoffs from
 * the question lane (`queue_kind` absent means `handoff`).
 *
 * @param {string} stateDir
 * @param {{claimedBy: string, pid?: number, limit?: number, now?: string, ids?: string[], queueKind?: string}} options
 * @returns {{ok: boolean, cards: object[], error: string|null}}
 */
export function claimCards(stateDir, options = {}) {
  return locked(stateDir, { ok: false, cards: [], error: null }, () =>
    claimCardsUnlocked(stateDir, options),
  );
}

function claimCardsUnlocked(stateDir, options = {}) {
  const read = readCards(stateDir);
  if (read.error !== null) return { ok: false, cards: [], error: read.error };
  const value = read.value;
  const limit = Math.max(0, Number(options.limit ?? 1));
  const claimedBy = String(options.claimedBy ?? UNKNOWN_VALUE);
  const now = options.now ?? new Date().toISOString();
  const wanted = Array.isArray(options.ids) ? new Set(options.ids.map(String)) : null;
  const queueKind = options.queueKind === undefined ? null : String(options.queueKind);
  const claimed = [];
  for (const entry of value.cards) {
    if (claimed.length >= limit) break;
    if (wanted !== null && !wanted.has(String(entry.id))) continue;
    if (queueKind !== null && String(entry.queue_kind ?? QUEUE_KIND.HANDOFF) !== queueKind) continue;
    const guard = checkQueueCas(entry, QUEUE_STATUS.PROCESSING, {
      allowedFrom: [QUEUE_STATUS.PENDING],
    });
    if (!guard.ok) continue;
    entry.status = QUEUE_STATUS.PROCESSING;
    entry.dispatch_gen = Number(entry.dispatch_gen ?? 0) + 1;
    entry.dispatchedAt = now;
    entry.startedAt = null;
    entry.claimedBy = claimedBy;
    entry.claimedByPid = Number.isInteger(options.pid) ? options.pid : null;
    entry.claimedAt = now;
    claimed.push(entry);
  }
  if (claimed.length === 0) return { ok: true, cards: [], error: null, code: null };
  const written = writeCards(stateDir, value, options);
  return { ok: written.ok, cards: written.ok ? claimed : [], error: written.error, code: written.code ?? null };
}

/**
 * How many director turns a question id has used, in any status.
 *
 * The retry bound counts **attempts**, not open rows: one row can be requeued
 * for a retry turn, and a completed-then-re-enqueued row is a second dispatch.
 * A row that never went through `requeueCards` is still one dispatch, hence
 * `max(1, attempts)`.
 *
 * @param {string} stateDir
 * @param {string} questionId
 * @returns {number}
 */
export function questionDispatches(stateDir, questionId) {
  return rowDispatches(stateDir, questionId);
}

/**
 * How many director turns one dispatch key has used, in any status.
 *
 * The director lane has two row kinds — a worker's `question` and an unowned
 * card's `route` — and both need the same per-key attempt bound. The key is
 * `dispatch_key`; the older `question_id` spelling is still read so a queue
 * written by an earlier release does not restart its count.
 *
 * @param {string} stateDir
 * @param {string} key
 * @returns {number}
 */
export function rowDispatches(stateDir, key) {
  const read = readCards(stateDir);
  if (read.error !== null) return 0;
  let used = 0;
  for (const card of read.value.cards) {
    if (String(card.queue_kind ?? "") !== QUEUE_KIND.QUESTION) continue;
    const rowKey = String(card.dispatch_key ?? card.question_id ?? "");
    if (rowKey !== String(key ?? "")) continue;
    used += Number(card.prior_dispatches ?? 0) + Math.max(1, Number(card.attempts ?? 0));
  }
  return used;
}

/**
 * Convert rows left in the retired `dispatched` state to `done`.
 *
 * Background dispatch promised a per-subagent completion event no adapter
 * emits; a row left in that state is a finished handoff that would otherwise
 * sit in the work list forever. The conversion is one-way and idempotent.
 *
 * @param {string} stateDir
 * @returns {{ok: boolean, retired: number, error: string|null}}
 */
export function retireLegacyDispatched(stateDir) {
  return locked(stateDir, { ok: false, retired: 0, error: null }, () =>
    retireLegacyDispatchedUnlocked(stateDir),
  );
}

function retireLegacyDispatchedUnlocked(stateDir) {
  const read = readCards(stateDir);
  if (read.error !== null) return { ok: false, retired: 0, error: read.error };
  const value = read.value;
  const now = new Date().toISOString();
  let retired = 0;
  for (const entry of value.cards) {
    const guard = checkQueueCas(entry, QUEUE_STATUS.DONE, {
      allowedFrom: [QUEUE_STATUS.DISPATCHED],
    });
    if (!guard.ok) continue;
    entry.status = QUEUE_STATUS.DONE;
    entry.lastError = "background dispatch retired";
    entry.completedAt = now;
    retired += 1;
  }
  if (retired === 0) return { ok: true, retired: 0, error: null };
  const written = writeCards(stateDir, value);
  return { ok: written.ok, retired: written.ok ? retired : 0, error: written.error };
}

/**
 * Finish claimed handoffs. `failed` entries stay visible for inspection; a
 * requeue is the caller's explicit next step.
 *
 * `options.delivery` (TP-0576) writes the pending-delivery record before each
 * row walks terminal; a refused record skips that row's walk, so the ordering
 * invariant — terminal ⇒ record exists — never breaks.
 *
 * @param {string} stateDir
 * @param {string[]} ids
 * @param {{status?: "done"|"failed"|"interrupted", error?: string|null, failureReason?: string|null, now?: string, delivery?: object|null}} [options]
 */
export function completeCards(stateDir, ids, options = {}) {
  return locked(stateDir, { ok: false, updated: 0, updatedIds: [], staleIds: [], error: null }, () =>
    completeCardsUnlocked(stateDir, ids, options),
  );
}

function completeCardsUnlocked(stateDir, ids, options = {}) {
  const wanted = new Set(ids.map(String));
  const read = readCards(stateDir);
  if (read.error !== null) return { ok: false, updated: 0, updatedIds: [], staleIds: [], error: read.error };
  const value = read.value;
  const now = options.now ?? new Date().toISOString();
  const targetStatus = options.status ?? QUEUE_STATUS.DONE;
  let deliveryError = null;
  let deliveryCode = null;
  let updated = 0;
  const updatedIds = [];
  const updatedSet = new Set();
  const rawStaleIds = [];
  for (const entry of value.cards) {
    if (!wanted.has(String(entry.id))) continue;
    const guard = checkQueueCas(entry, targetStatus, {
      allowedFrom: options.allowedFrom ?? null,
      expectedGeneration: options.expectedGeneration,
      expectedDispatchedAt: options.expectedDispatchedAt,
    });
    if (!guard.ok) {
      if (guard.reason === "stale_dispatch") rawStaleIds.push(String(entry.id));
      continue;
    }
    const witness = writeRowDeliveryRecord(stateDir, entry, options.delivery, now, Number(entry.attempts ?? 0), options);
    if (witness.ok !== true) {
      // No walk without a witness: the row stays live and the caller retries
      // the same terminal write on its next pass.
      deliveryError ??= witness.error;
      deliveryCode ??= witness.code ?? null;
      continue;
    }
    entry.status = targetStatus;
    entry.lastError = options.error ?? null;
    entry.failure_reason = options.failureReason ?? null;
    entry.completedAt = now;
    updated += 1;
    const entryId = String(entry.id);
    if (!updatedSet.has(entryId)) {
      updatedSet.add(entryId);
      updatedIds.push(entryId);
    }
  }
  // TP-0806 — a row whose own live entry matched the fence and updated is not
  // stale, even if a legacy duplicate terminal row with the same id failed CAS.
  const staleIds = [...new Set(rawStaleIds)].filter((id) => !updatedSet.has(id));
  if (updated === 0) {
    return {
      ok: deliveryError === null,
      updated: 0,
      updatedIds: [],
      staleIds,
      error: deliveryError,
      code: deliveryCode,
    };
  }
  const written = writeCards(stateDir, value, options);
  if (written.ok !== true) {
    return {
      ok: false,
      updated: 0,
      updatedIds: [],
      staleIds,
      error: written.error,
      code: written.code ?? null,
    };
  }
  return {
    ok: deliveryError === null,
    updated,
    updatedIds,
    staleIds,
    error: deliveryError,
    code: deliveryCode,
  };
}

/** Terminal rows older than this are dropped; history lives on the board. */
const CARD_RETENTION_MS = 24 * 60 * 60 * 1000;

/**
 * Drop terminal card rows past their retention. The queue is a work list, not a
 * log: a `done` handoff has nothing left to dispatch, and the board's card is the
 * durable record.
 *
 * @param {string} stateDir
 * @param {{ttlMs?: number, now?: number}} [options]
 * @returns {{ok: boolean, dropped: number, error: string|null}}
 */
export function pruneCards(stateDir, options = {}) {
  return locked(stateDir, { ok: false, dropped: 0, error: null }, () =>
    pruneCardsUnlocked(stateDir, options),
  );
}

function pruneCardsUnlocked(stateDir, options = {}) {
  const ttlMs = Number(options.ttlMs ?? CARD_RETENTION_MS);
  const now = options.now ?? Date.now();
  const read = readCards(stateDir);
  if (read.error !== null) return { ok: false, dropped: 0, error: read.error };
  const value = read.value;
  const kept = [];
  let dropped = 0;
  for (const entry of value.cards) {
    if (!isTerminalCard(entry)) {
      kept.push(entry);
      continue;
    }
    const at = Date.parse(String(entry.completedAt ?? entry.enqueuedAt ?? ""));
    if (Number.isFinite(at) && now - at > ttlMs) {
      dropped += 1;
      continue;
    }
    kept.push(entry);
  }
  if (dropped === 0) return { ok: true, dropped: 0, error: null };
  const written = writeCards(stateDir, { ...value, cards: kept }, options);
  return { ok: written.ok, dropped: written.ok ? dropped : 0, error: written.error, code: written.code ?? null };
}

/**
 * Return claimed handoffs to pending, or mark them failed past the attempt cap.
 *
 * `options.delivery` (TP-0576) writes the pending-delivery record for the rows
 * this call walks terminal — the attempt-cap `failed` arm — before the queue
 * write; a refused record leaves that row unspent (still `processing`), so the
 * caller retries the settle on its next pass. Rows requeued below the cap
 * never produce a record: their walk is not terminal.
 *
 * @param {string} stateDir
 * @param {string[]} ids
 * @param {{maxAttempts?: number, error?: string|null, retryAt?: string|null, failureReason?: string|null, delivery?: object|null}} [options]
 * @returns {{ok: boolean, requeued: number, failed: number, failedIds: string[], attempts: Record<string, number>, error: string|null}}
 */
export function requeueCards(stateDir, ids, options = {}) {
  return locked(
    stateDir,
    { ok: false, requeued: 0, failed: 0, failedIds: [], staleIds: [], attempts: {}, error: null },
    () => requeueCardsUnlocked(stateDir, ids, options),
  );
}

function requeueCardsUnlocked(stateDir, ids, options = {}) {
  const wanted = new Set(ids.map(String));
  const maxAttempts = Number(options.maxAttempts ?? DEFAULT_CARD_MAX_ATTEMPTS);
  const read = readCards(stateDir);
  if (read.error !== null) {
    return {
      ok: false,
      requeued: 0,
      failed: 0,
      failedIds: [],
      staleIds: [],
      attempts: {},
      error: read.error,
    };
  }
  const value = read.value;
  const now = new Date().toISOString();
  const delivery = options.delivery
    ? // The row's own failure reason fills the record unless the caller named one.
      { error: options.error ?? null, ...options.delivery }
    : null;
  let requeued = 0;
  let failed = 0;
  const failedIds = [];
  const mutatedIds = new Set();
  const rawStaleIds = [];
  const attemptsById = {};
  let deliveryError = null;
  let deliveryCode = null;
  for (const entry of value.cards) {
    if (!wanted.has(String(entry.id))) continue;
    const attempts = Number(entry.attempts ?? 0) + 1;
    const walksTerminal = attempts >= maxAttempts;
    const targetStatus = walksTerminal ? QUEUE_STATUS.FAILED : QUEUE_STATUS.PENDING;
    const guard = checkQueueCas(entry, targetStatus, {
      allowedFrom: options.allowedFrom ?? null,
      expectedGeneration: options.expectedGeneration,
      expectedDispatchedAt: options.expectedDispatchedAt,
    });
    if (!guard.ok) {
      if (guard.reason === "stale_dispatch") rawStaleIds.push(String(entry.id));
      continue;
    }
    if (walksTerminal && delivery !== null) {
      // The witness quotes the post-increment count the hold body will.
      const witness = writeRowDeliveryRecord(stateDir, entry, delivery, now, attempts, options);
      if (witness.ok !== true) {
        // The attempt is not spent: the row stays `processing` (its in-memory
        // counter below never moves) and the caller retries the settle, record
        // first, exactly as before.
        deliveryError ??= witness.error;
        deliveryCode ??= witness.code ?? null;
        continue;
      }
    }
    const existingSid = nonEmptySessionId(entry.session_id);
    const inheritance = decideRetrySessionInheritance({
      sessionId: existingSid,
      failureReason: options.failureReason ?? null,
      resumeRejected: options.resumeRejected ?? null,
      poisonedSessions: entry.poisoned_sessions,
    });
    if (inheritance.poisoned && existingSid !== null) {
      entry.poisoned_sessions = retirePoisonedSession(entry.poisoned_sessions, existingSid, {
        reason: inheritance.reason,
        at: now,
      }).list;
    }
    entry.attempts = attempts;
    attemptsById[String(entry.id)] = attempts;
    entry.claimedAt = null;
    entry.claimedBy = null;
    entry.claimedByPid = null;
    entry.lastError = options.error ?? null;
    entry.failure_reason = options.failureReason ?? null;
    entry.retry_at = options.retryAt ?? null;
    mutatedIds.add(String(entry.id));
    if (walksTerminal) {
      entry.status = QUEUE_STATUS.FAILED;
      failed += 1;
      failedIds.push(String(entry.id));
    } else {
      entry.status = QUEUE_STATUS.PENDING;
      entry.dispatchedAt = null;
      entry.startedAt = null;
      if (existingSid !== null) {
        entry.session_id = inheritance.inherit ? inheritance.sessionId : null;
        entry.session_inherited = inheritance.inherit;
      }
      requeued += 1;
    }
  }
  const staleIds = [...new Set(rawStaleIds)].filter((id) => !mutatedIds.has(id));
  if (requeued === 0 && failed === 0) {
    return {
      ok: deliveryError === null,
      requeued: 0,
      failed: 0,
      failedIds: [],
      staleIds,
      attempts: {},
      error: deliveryError,
      code: deliveryCode,
    };
  }
  const written = writeCards(stateDir, value, options);
  const error = written.error ?? deliveryError;
  const code = written.code ?? deliveryCode ?? null;
  return {
    ok: written.ok && deliveryError === null,
    requeued: written.ok ? requeued : 0,
    failed: written.ok ? failed : 0,
    failedIds: written.ok ? failedIds : [],
    staleIds,
    attempts: written.ok ? attemptsById : {},
    error,
    code,
  };
}

/**
 * Recover handoffs whose owner is gone or whose claim is older than the bound.
 *
 * @param {string} stateDir
 * @param {{isAlive?: (pid: number) => boolean, now?: number, maxAgeMs?: number, maxAttempts?: number, isResumableWorker?: (row: object) => boolean}} [options]
 * @returns {{ok: boolean, recovered: number, failed: number, failedRows: {id: string, card: string}[], error: string|null}}
 */
export function recoverStaleCards(stateDir, options = {}) {
  return locked(stateDir, { ok: false, recovered: 0, failed: 0, failedRows: [], error: null }, () =>
    recoverStaleCardsUnlocked(stateDir, options),
  );
}

/**
 * Directories whose agent child is still alive.
 *
 * A row's `claimedByPid` is the **pool manager** that claimed it. When the pool
 * is SIGKILLed its pid is gone, but the agent child it spawned can still be
 * working — and re-queueing that row would put a second worker on the card.
 * The session record is the durable proof: a live pid for the directory owns
 * the row, whichever process claimed it.
 *
 * @param {string} stateDir
 * @param {(pid: number) => boolean} isAlive
 * @returns {Set<string>}
 */
function liveOwnerDirs(stateDir, isAlive) {
  return liveOwnerDirsFrom(readJsonFile(queuePaths(stateDir).sessions, null).value?.projects, isAlive);
}

/** The rules of `liveOwnerDirs` over an already-read session state. */
function liveOwnerDirsFrom(projectsValue, isAlive) {
  const live = new Set();
  const projects =
    projectsValue && typeof projectsValue === "object" ? projectsValue : {};
  for (const [key, record] of Object.entries(projects)) {
    const pid = Number(record?.pid);
    if (!Number.isInteger(pid) || pid <= 0 || !isAlive(pid)) continue;
    live.add(String(key));
    if (typeof record?.cwd === "string" && record.cwd !== "") live.add(record.cwd);
    if (typeof record?.worktree === "string" && record.worktree !== "") live.add(record.worktree);
  }
  return live;
}

/**
 * Ledger rows an agent is still working. The ledger is the application-level
 * proof of in-flight subagent work; its status outlives a dead pid.
 *
 * @param {string} stateDir
 * @returns {object[]}
 */
function liveLedgerRows(stateDir) {
  return liveLedgerRowsFrom(readJsonFile(queuePaths(stateDir).ledger, null).value);
}

/** The rules of `liveLedgerRows` over an already-read ledger state. */
function liveLedgerRowsFrom(value) {
  const rows = Array.isArray(value?.subagents) ? value.subagents : [];
  return rows.filter((entry) => LIVE_STATUSES.includes(String(entry?.status ?? "")));
}

/**
 * Does a ledger row own this queue row? `queueId` is the precise key; an older
 * row written before the id existed falls back to (card, role).
 */
function ledgerOwnsRow(ledgerRow, row) {
  const queueId = ledgerRow?.queueId;
  if (queueId !== undefined && queueId !== null && queueId !== "") {
    return String(queueId) === String(row.id);
  }
  return (
    typeof ledgerRow?.card === "string" &&
    ledgerRow.card === String(row.card ?? "") &&
    String(ledgerRow?.role ?? ROLE_LANE.WORKER) === String(row.role ?? ROLE_LANE.WORKER)
  );
}

function recoverStaleCardsUnlocked(stateDir, options = {}) {
  const isAlive = options.isAlive ?? (() => true);
  const now = options.now ?? Date.now();
  const maxAgeMs = Number(options.maxAgeMs ?? STALE_CLAIM_FALLBACK_MS);
  const maxAttempts = Number(options.maxAttempts ?? DEFAULT_CARD_MAX_ATTEMPTS);
  const poolPid = Number.isInteger(options.poolPid) ? options.poolPid : process.pid;
  const isResumableWorker =
    typeof options.isResumableWorker === "function" ? options.isResumableWorker : null;
  const read = readCards(stateDir);
  if (read.error !== null) {
    return { ok: false, recovered: 0, failed: 0, failedRows: [], reowned: 0, error: read.error };
  }
  const value = read.value;
  const liveDirs = liveOwnerDirs(stateDir, isAlive);
  const liveLedger = liveLedgerRows(stateDir);
  const stale = [];
  const orphaned = [];
  for (const entry of value.cards) {
    if (entry.status !== QUEUE_STATUS.PROCESSING) continue;
    // A live agent child still owns the work even when the pool that claimed it
    // is gone; re-queueing would start a second worker on the same card.
    const ownerIds = [entry.target_dir, entry.claimedBy, entry.worker_key]
      .filter((id) => typeof id === "string" && id !== "")
      .map(String);
    if (ownerIds.some((id) => liveDirs.has(id))) {
      // The ledger proves a subagent is still working this row (not merely that
      // a session process exists). Re-point the claim at this pool: the row is
      // owned by a live process again, so a later pass does not mistake the dead
      // claimant for a stale one. No queue field is added; the pids already in
      // `sessions.state.json` are the evidence.
      if (liveLedger.some((ledgerRow) => ledgerOwnsRow(ledgerRow, entry))) {
        orphaned.push(String(entry.id));
      }
      continue;
    }
    // A worker session with a durable record is recovered by `recoverWorkerSessions`,
    // which resumes the same conversation instead of putting a second worker on the card.
    if (entry.worker_key && isResumableWorker !== null && isResumableWorker(entry)) continue;
    const pid = Number(entry.claimedByPid);
    const claimedAt = Date.parse(String(entry.claimedAt ?? ""));
    const dead = Number.isInteger(pid) && pid > 0 && !isAlive(pid);
    const old = Number.isFinite(claimedAt) && now - claimedAt > maxAgeMs;
    if (dead || old) stale.push(String(entry.id));
  }
  const reowned = orphaned.length > 0
    ? reownCards(stateDir, orphaned, { claimedByPid: poolPid, now: new Date(now).toISOString(), fs: options.fs })
    : { ok: true, cards: [], error: null, code: null };
  if (stale.length === 0) {
    return {
      ok: reowned.ok,
      recovered: 0,
      failed: 0,
      failedRows: [],
      reowned: reowned.cards.length,
      error: reowned.error,
      code: reowned.code ?? null,
    };
  }
  const result = requeueCards(stateDir, stale, { maxAttempts, error: "stale claim recovered", fs: options.fs });
  const failedIds = new Set(result.failedIds.map(String));
  return {
    ok: result.ok && reowned.ok,
    recovered: result.requeued,
    failed: result.failed,
    failedRows: value.cards
      .filter((entry) => failedIds.has(String(entry.id)))
      .map((entry) => ({ id: String(entry.id), card: String(entry.card ?? "") })),
    reowned: reowned.cards.length,
    error: result.error ?? reowned.error,
    code: result.code ?? reowned.code ?? null,
  };
}

/** Whether a row belongs to the director lane, which has its own clock. */
export const isQuestionRow = (row) => String(row?.queue_kind ?? QUEUE_KIND.HANDOFF) === QUEUE_KIND.QUESTION;

/**
 * The dead-row judgement: a `processing` handoff row whose **process is gone**
 * is work again, and a live process is never preempted.
 *
 * Pure — it takes the row, its durable session record and the two liveness
 * facts the caller already read, and returns what to do. The executor below is
 * the only writer, through the queue's existing mutators.
 *
 * The order matters:
 *
 *   1. only a processing handoff row is in play (the question lane has its own
 *      clock; any other status is not in flight);
 *   2. a blocked record is a decision for a human, not a recovery;
 *   3. another **live** pool's claim is never taken (one writer per row);
 *   4. a live worker pid means the turn is real: re-point the claim at this
 *      pool, never resume it;
 *   5. a dead worker pid, or no record at all, is the gap this scan exists for:
 *      resume the same conversation (a crash is not an attempt) or requeue
 *      (a delivery attempt), bounded by each counter's own cap;
 *   6. with no record, a live owner directory and a live ledger row mean the
 *      agent is still working: re-own it when the ledger backs the work, leave
 *      it alone otherwise (the same rule `recoverStaleCards` applies).
 *
 * @param {{
 *   row: object|null,
 *   workerRecord?: object|null,
 *   isAlive?: (pid: number) => boolean,
 *   poolPid?: number,
 *   liveOwner?: boolean,
 *   ledgerOwns?: boolean,
 *   maxRecoveries?: number,
 *   maxAttempts?: number,
 * }} [input]
 * @returns {{action: "skip"|"reown"|"resume"|"requeue"|"park", reason: string,
 *   code?: string, parkedBy?: "recoveries"|"attempts"}}
 */
export function planDeadRowRecovery(input = {}) {
  const {
    row,
    workerRecord = null,
    isAlive = () => true,
    poolPid = process.pid,
    liveOwner = false,
    ledgerOwns = false,
    maxRecoveries = DEFAULT_RECOVERY_MAX,
    maxAttempts = DEFAULT_CARD_MAX_ATTEMPTS,
  } = input;
  if (row === null || typeof row !== "object") {
    return { action: "skip", reason: "no row" };
  }
  if (row.status !== QUEUE_STATUS.PROCESSING) {
    return { action: "skip", reason: "not a processing row" };
  }
  if (isQuestionRow(row)) {
    return { action: "skip", reason: "question row — the director lane owns its clock" };
  }
  if (workerRecord !== null && workerRecord !== undefined && workerRecord.blocked === true) {
    return { action: "skip", reason: "the session is blocked" };
  }
  const claimer = Number(row.claimedByPid);
  if (Number.isInteger(claimer) && claimer > 0 && claimer !== poolPid && isAlive(claimer)) {
    return { action: "skip", reason: `claimed by another live pool (pid ${claimer})` };
  }
  if (workerRecord !== null && workerRecord !== undefined) {
    const recordPid = Number(workerRecord.pid);
    if (Number.isInteger(recordPid) && recordPid > 0 && isAlive(recordPid)) {
      return { action: "reown", reason: "the worker process is alive" };
    }
    if (Number(row.recoveries ?? 0) + 1 >= Number(maxRecoveries)) {
      return {
        action: "park",
        reason: "worker session recovery exhausted",
        parkedBy: "recoveries",
        // A review gets a code of its own so the hold is legible; it is parked
        // like a worker (ADR 0009) instead of being replayed forever.
        code:
          String(row.role ?? ROLE_LANE.WORKER) === "reviewer"
            ? DISPATCH_REJECT_REASON.REVIEW_SESSION_UNRESTORABLE
            : DISPATCH_REJECT_REASON.WORKER_SESSION_UNRESTORABLE,
      };
    }
    return { action: "resume", reason: "the worker process is gone" };
  }
  if (liveOwner) {
    return ledgerOwns
      ? { action: "reown", reason: "a live owner the ledger backs still works this row" }
      : { action: "skip", reason: "a live owner still holds this row" };
  }
  if (ledgerOwns) {
    return { action: "reown", reason: "the ledger says this work is live" };
  }
  if (Number(row.attempts ?? 0) + 1 >= Number(maxAttempts)) {
    return {
      action: "park",
      reason: "stale claim recovery exhausted",
      parkedBy: "attempts",
      code: DISPATCH_REJECT_REASON.STALE_CLAIM_EXHAUSTED,
    };
  }
  return { action: "requeue", reason: "no session record and no live owner" };
}

/**
 * Recover every dead row once: the 1 s fast path beside `recoverStaleCards`'s
 * 2 × turn fallback and `recoverWorkerSessions`'s startup pass.
 *
 * One read of the queue, one of `sessions.state.json` and one of the ledger;
 * every write goes through the existing mutators (`reownCards`, `resumeCards`,
 * `requeueCards`), which own their counters and caps. The whole pass runs under
 * the queue lock, so a concurrent reader sees the scan and its writes as one
 * step — and a row the slow fallback already recovered is no longer
 * `processing`, so the mutators leave it alone.
 *
 * A `park` decision is applied through the mutator that owns its counter:
 * the mutator marks the row `failed`, this executor reports the card so the
 * pool can hold it. No board write happens here.
 *
 * @param {string} stateDir
 * @param {{
 *   isAlive?: (pid: number) => boolean,
 *   poolPid?: number,
 *   now?: string,
 *   skipIds?: string[],
 *   skipKeys?: string[],
 *   maxRecoveries?: number,
 *   maxAttempts?: number,
 * }} [options]
 * @returns {{ok: boolean, scanned: number, reowned: number, resumed: number,
 *   requeued: number, parked: number,
 *   failed: {id: string, card: string, code: string, reason: string}[],
 *   error: string|null}}
 */
export function recoverDeadRows(stateDir, options = {}) {
  return locked(
    stateDir,
    {
      ok: false,
      scanned: 0,
      reowned: 0,
      resumed: 0,
      requeued: 0,
      parked: 0,
      failed: [],
      error: null,
    },
    () => recoverDeadRowsUnlocked(stateDir, options),
  );
}

function recoverDeadRowsUnlocked(stateDir, options = {}) {
  const isAlive = options.isAlive ?? (() => true);
  const poolPid = Number.isInteger(options.poolPid) ? options.poolPid : process.pid;
  const maxRecoveries = Number(options.maxRecoveries ?? DEFAULT_RECOVERY_MAX);
  const maxAttempts = Number(options.maxAttempts ?? DEFAULT_CARD_MAX_ATTEMPTS);
  const skipIds = new Set((options.skipIds ?? []).map(String));
  const skipKeys = new Set((options.skipKeys ?? []).map(String));
  const empty = {
    ok: false,
    scanned: 0,
    reowned: 0,
    resumed: 0,
    requeued: 0,
    parked: 0,
    failed: [],
    error: null,
  };

  const read = readCards(stateDir);
  if (read.error !== null) return { ...empty, error: read.error };

  // One read of each liveness input for the whole scan.
  const sessionValue = readJsonFile(queuePaths(stateDir).sessions, null).value;
  const workers =
    sessionValue?.projects !== null && typeof sessionValue?.projects === "object"
      ? sessionValue.projects
      : {};
  const liveDirs = liveOwnerDirsFrom(workers, isAlive);
  const liveLedger = liveLedgerRowsFrom(readJsonFile(queuePaths(stateDir).ledger, null).value);

  const reownIds = [];
  const resumeIds = [];
  const requeueIds = [];
  const decisions = new Map();
  let scanned = 0;
  for (const row of read.value.cards) {
    if (row.status !== QUEUE_STATUS.PROCESSING) continue;
    if (skipIds.has(String(row.id))) continue;
    const key =
      typeof row.worker_key === "string" && row.worker_key !== "" ? row.worker_key : null;
    if (key !== null && skipKeys.has(key)) continue;
    if (isQuestionRow(row)) continue;
    scanned += 1;
    const record = key !== null && Object.hasOwn(workers, key) ? workers[key] : null;
    // The same owner identities `recoverStaleCards` reads, from the same state.
    const ownerIds = [row.target_dir, row.claimedBy, key]
      .filter((id) => typeof id === "string" && id !== "")
      .map(String);
    const liveOwner = ownerIds.some((id) => liveDirs.has(id));
    const ledgerOwns = liveLedger.some((ledgerRow) => ledgerOwnsRow(ledgerRow, row));
    const decision = planDeadRowRecovery({
      row,
      workerRecord: record,
      isAlive,
      poolPid,
      liveOwner,
      ledgerOwns,
      maxRecoveries,
      maxAttempts,
    });
    const id = String(row.id);
    decisions.set(id, decision);
    if (decision.action === "reown") reownIds.push(id);
    else if (decision.action === "resume") resumeIds.push(id);
    else if (decision.action === "requeue") requeueIds.push(id);
    else if (decision.action === "park") {
      // The mutator that owns the counter is the one that marks it failed.
      if (decision.parkedBy === "recoveries") resumeIds.push(id);
      else requeueIds.push(id);
    }
  }
  if (reownIds.length === 0 && resumeIds.length === 0 && requeueIds.length === 0) {
    return { ...empty, ok: true, scanned };
  }

  const now = options.now ?? new Date().toISOString();
  const reowned =
    reownIds.length > 0
      ? reownCards(stateDir, reownIds, { claimedByPid: poolPid, now, fs: options.fs })
      : { ok: true, cards: [], error: null, code: null };
  const resumed =
    resumeIds.length > 0
      ? resumeCards(stateDir, resumeIds, {
          maxRecoveries,
          error: "dead row recovered: the worker process is gone",
          fs: options.fs,
        })
      : { ok: true, resumed: 0, failed: 0, failedIds: [], error: null, code: null };
  const requeued =
    requeueIds.length > 0
      ? requeueCards(stateDir, requeueIds, {
          maxAttempts,
          error: "dead row recovered: no live owner",
          fs: options.fs,
        })
      : { ok: true, requeued: 0, failed: 0, failedIds: [], attempts: {}, error: null, code: null };

  const failedIds = new Set([...(resumed.failedIds ?? []), ...(requeued.failedIds ?? [])].map(String));
  const failed = read.value.cards
    .filter((row) => failedIds.has(String(row.id)))
    .map((row) => {
      const decision = decisions.get(String(row.id));
      return {
        id: String(row.id),
        card: String(row.card ?? ""),
        code: decision?.code ?? DISPATCH_REJECT_REASON.DISPATCH_FAILED,
        reason: decision?.reason ?? "recovery exhausted",
      };
    });

  return {
    ok: reowned.ok && resumed.ok && requeued.ok,
    scanned,
    reowned: reowned.cards?.length ?? 0,
    resumed: resumed.resumed ?? 0,
    requeued: requeued.requeued ?? 0,
    parked: failed.length,
    failed,
    error: reowned.error ?? resumed.error ?? requeued.error,
    code: reowned.code ?? resumed.code ?? requeued.code ?? null,
  };
}
