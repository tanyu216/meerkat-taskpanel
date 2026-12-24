/**
 * Controlled orphan-session detection, durable per-card recovery ledger, and
 * escalation diagnostics for the resident pool, `doctor`, and `console`
 * (TP-0829).
 *
 * An `orphaned` zombie session is a `processing` handoff row whose worker/reviewer
 * child process is still alive yet has stopped making progress. To guarantee
 * active slow tasks are never killed:
 *   1. Session output/event inactivity (`lastActivityAt` / `lastUsedAt` /
 *      transcript mtime — never the pool manager's `lastHeartbeatAt`) must be
 *      at least `orphanIdleReapMs` (default 30 min; `0` disables).
 *   2. The board's real status is checked via `taskctl`:
 *      - Already delivered / terminal / parked (`in_review`, `done`, `canceled`,
 *        `blocked`, `backlog`, `awaiting`) → settle directly without spending a
 *        recovery count or resuming.
 *      - Returned to `todo` → reap verified PID and mark `interrupted` without
 *        resuming (ADR 0017).
 *      - Still `in_progress` → board `heartbeat_at` must ALSO be expired
 *        (`> HEARTBEAT_FRESH_MS`). Fresh heartbeat or unreadable board fails
 *        closed (`skip`).
 *   3. Each card has a bounded automatic recovery cap (`maxOrphanRecoveries`,
 *      default 2). Once reached, the hung process is reaped and the card is
 *      escalated to `blocked` (`blocked_reason=decision`) with diagnostics.
 *
 * Node builtins only; no board HTTP/DB imports (TS-10).
 */

import { statSync } from "node:fs";

import {
  HEARTBEAT_FRESH_MS,
  HEARTBEAT_WAITING_META_KEY,
  HEARTBEAT_WAITING_STALE_MS,
  STATUS_AWAITING,
  STATUS_BACKLOG,
  STATUS_BLOCKED,
  STATUS_CANCELED,
  STATUS_DONE,
  STATUS_IN_PROGRESS,
  STATUS_IN_REVIEW,
  STATUS_TODO,
  UNKNOWN_VALUE,
} from "../foundation/constants.mjs";
import { withFileLock } from "../foundation/file-lock.mjs";
import {
  DEFAULT_MAX_ORPHAN_RECOVERIES,
  DEFAULT_ORPHAN_IDLE_REAP_MS,
  QUEUE_STATUS,
  statePathsForDir,
} from "../foundation/loop-state.mjs";
import { parseHeartbeat } from "../foundation/scheduling.mjs";

import { readJsonFile, writeJsonFile } from "./loop-store.mjs";

export const ORPHAN_RECOVERY_ACTION = Object.freeze({
  SKIP: "skip",
  SETTLE: "settle",
  INTERRUPT_ONLY: "interrupt_only",
  RECOVER_RESUME: "recover_resume",
  ESCALATE: "escalate",
});

export const ORPHAN_RECOVERY_EVENT = Object.freeze({
  REAPED_RESUMED: "reaped_resumed",
  SETTLED: "settled",
  INTERRUPTED: QUEUE_STATUS.INTERRUPTED,
  ESCALATED: "escalated",
  SKIPPED_PID_MISMATCH: "skipped_pid_mismatch",
  SKIPPED_SHARED_PID: "skipped_shared_pid",
  REAP_SURVIVOR: "reap_survivor",
});

export const MAX_ORPHAN_RECOVERY_EVENTS = 50;

const SETTLE_BOARD_STATUSES = new Set([
  STATUS_IN_REVIEW,
  STATUS_DONE,
  STATUS_CANCELED,
  STATUS_BLOCKED,
  STATUS_BACKLOG,
  STATUS_AWAITING,
]);

function parseTimestampMs(value) {
  if (typeof value === "number") return Number.isFinite(value) ? value : null;
  if (typeof value !== "string" || value.trim() === "") return null;
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? parsed : null;
}

function defaultStatMtimeMs(path) {
  try {
    const st = statSync(path);
    return Number.isFinite(st.mtimeMs) ? st.mtimeMs : null;
  } catch {
    return null;
  }
}

/**
 * Compute the latest observed worker output/event activity timestamp (epoch ms)
 * for a session.
 *
 * Deliberately excludes `record.lastHeartbeatAt`, which is rewritten every 15 s
 * by the pool manager's heartbeat regardless of whether the child process is
 * hung. Falls back to dispatch/start timestamps only when no activity timestamp
 * has ever been recorded.
 *
 * @param {{
 *   entry?: object|null,
 *   record?: object|null,
 *   row?: object|null,
 *   statMtimeMs?: (path: string) => number|null,
 * }} [input]
 * @returns {number|null}
 */
export function latestActivityMs(input = {}) {
  const { entry = null, record = null, row = null, statMtimeMs = defaultStatMtimeMs } = input;
  const primary = [
    parseTimestampMs(entry?.handle?.lastActivityAt),
    parseTimestampMs(entry?.lastActivityAt),
    parseTimestampMs(entry?.lastUsedAt),
    parseTimestampMs(record?.lastActivityAt),
    parseTimestampMs(record?.lastUsedAt),
  ];
  const transcriptPath =
    typeof record?.transcriptPath === "string" && record.transcriptPath.trim() !== ""
      ? record.transcriptPath
      : typeof entry?.worker?.transcriptPath === "string" && entry.worker.transcriptPath.trim() !== ""
        ? entry.worker.transcriptPath
        : null;
  if (transcriptPath !== null && typeof statMtimeMs === "function") {
    const mtime = statMtimeMs(transcriptPath);
    if (typeof mtime === "number" && Number.isFinite(mtime) && mtime > 0) {
      primary.push(mtime);
    }
  }
  const validPrimary = primary.filter((value) => value !== null);
  if (validPrimary.length > 0) {
    return Math.max(...validPrimary);
  }
  const fallback = [
    parseTimestampMs(row?.startedAt),
    parseTimestampMs(row?.dispatchedAt),
    parseTimestampMs(row?.claimedAt),
    parseTimestampMs(entry?.startedAt),
    parseTimestampMs(record?.startedAt),
  ].filter((value) => value !== null);
  return fallback.length > 0 ? Math.max(...fallback) : null;
}

/**
 * Evaluate whether a card's board heartbeat has expired.
 *
 * Fails closed (`stale: false`) when heartbeat freshness cannot be disproven
 * (future clock skew, missing heartbeat on a freshly claimed card, etc.).
 *
 * @param {{
 *   heartbeatAt?: unknown,
 *   claimedAt?: unknown,
 *   rowClaimedAt?: unknown,
 *   startedAt?: unknown,
 *   nowMs: number,
 *   heartbeatStaleMs?: number,
 * }} input
 * @returns {{stale: boolean, ageMs: number|null, reason: string}}
 */
export function evaluateHeartbeatStale(input) {
  const nowMs = Number(input.nowMs);
  const threshold = Number(input.heartbeatStaleMs ?? HEARTBEAT_FRESH_MS);
  const parsed = parseHeartbeat(input.heartbeatAt);
  if (parsed.ok) {
    const ageMs = nowMs - parsed.at;
    if (!Number.isFinite(ageMs) || ageMs <= threshold) {
      return {
        stale: false,
        ageMs: Number.isFinite(ageMs) ? Math.max(0, ageMs) : 0,
        reason: "heartbeat_fresh",
      };
    }
    return { stale: true, ageMs, reason: "heartbeat_expired" };
  }
  const claimMs =
    parseTimestampMs(input.claimedAt) ??
    parseTimestampMs(input.rowClaimedAt) ??
    parseTimestampMs(input.startedAt);
  if (claimMs !== null) {
    const ageMs = nowMs - claimMs;
    if (Number.isFinite(ageMs) && ageMs > threshold) {
      return { stale: true, ageMs, reason: "heartbeat_missing_past_window" };
    }
    return {
      stale: false,
      ageMs: Number.isFinite(ageMs) ? Math.max(0, ageMs) : 0,
      reason: "heartbeat_grace_window",
    };
  }
  return { stale: false, ageMs: null, reason: "heartbeat_unproven" };
}

/**
 * Resolve the active epoch's orphan-recovery count for one card.
 *
 * Resets to `0` on a new delivery round or when a human has explicitly released
 * a previous escalation hold (`status_changed_at` or `claimed_at` strictly
 * newer than `escalated_at`).
 *
 * @param {object|null|undefined} cardRecord
 * @param {{round?: number|null, boardStatusChangedAt?: string|null, boardClaimedAt?: string|null}} [context]
 * @returns {number}
 */
export function effectiveOrphanRecoveryCount(cardRecord, context = {}) {
  if (!cardRecord || typeof cardRecord !== "object") return 0;
  const currentRound = Number(context.round);
  const storedRound = Number(cardRecord.round);
  if (
    Number.isInteger(currentRound) &&
    currentRound > 0 &&
    Number.isInteger(storedRound) &&
    storedRound > 0 &&
    currentRound !== storedRound
  ) {
    return 0;
  }
  if (cardRecord.escalated === true) {
    const escalatedMs = parseTimestampMs(cardRecord.escalated_at);
    const changedMs = parseTimestampMs(context.boardStatusChangedAt);
    const claimedMs = parseTimestampMs(context.boardClaimedAt);
    const latestResumeMs =
      changedMs !== null && claimedMs !== null
        ? Math.max(changedMs, claimedMs)
        : (changedMs ?? claimedMs);
    if (escalatedMs !== null && latestResumeMs !== null && latestResumeMs > escalatedMs) {
      return 0;
    }
  }
  const raw = Number(cardRecord.count ?? 0);
  return Number.isInteger(raw) && raw > 0 ? raw : 0;
}

/**
 * Pure classification for one candidate `processing` handoff row whose worker
 * process is alive.
 *
 * @param {{
 *   row: object,
 *   record?: object|null,
 *   entry?: object|null,
 *   board?: object|null,
 *   cardRecord?: object|null,
 *   priorRecoveries?: number,
 *   orphanIdleReapMs?: number,
 *   maxOrphanRecoveries?: number,
 *   heartbeatStaleMs?: number,
 *   nowMs?: number,
 *   statMtimeMs?: (path: string) => number|null,
 * }} input
 */
export function classifyOrphanedSession(input = {}) {
  const nowMs = Number.isFinite(input.nowMs) ? Number(input.nowMs) : Date.now();
  const orphanIdleReapMs = Number(input.orphanIdleReapMs ?? DEFAULT_ORPHAN_IDLE_REAP_MS);
  const maxOrphanRecoveries = Math.max(
    0,
    Number(input.maxOrphanRecoveries ?? DEFAULT_MAX_ORPHAN_RECOVERIES),
  );
  const baseHeartbeatStaleMs = Number(input.heartbeatStaleMs ?? HEARTBEAT_FRESH_MS);
  const heartbeatStaleMs =
    input.board?.meta?.[HEARTBEAT_WAITING_META_KEY] === "yes"
      ? Math.max(baseHeartbeatStaleMs, HEARTBEAT_WAITING_STALE_MS)
      : baseHeartbeatStaleMs;
  const board = input.board ?? null;
  const boardStatus =
    board?.ok === true && typeof board.status === "string" && board.status !== ""
      ? board.status
      : null;
  const round =
    Number(board?.delivery_round ?? input.row?.round ?? input.row?.delivery_round ?? 1) || 1;
  const priorRecoveries =
    input.priorRecoveries !== undefined && input.priorRecoveries !== null
      ? Math.max(0, Number(input.priorRecoveries) || 0)
      : effectiveOrphanRecoveryCount(input.cardRecord, {
          round,
          boardStatusChangedAt: board?.status_changed_at ?? null,
          boardClaimedAt: board?.claimed_at ?? null,
        });

  const lastAct = latestActivityMs({
    entry: input.entry ?? null,
    record: input.record ?? null,
    row: input.row ?? null,
    statMtimeMs: input.statMtimeMs,
  });
  const idleMs = lastAct === null ? null : Math.max(0, nowMs - lastAct);

  const result = (action, reason, heartbeatAgeMs = null) => ({
    action,
    reason,
    idleMs,
    heartbeatAgeMs,
    boardStatus,
    priorRecoveries,
    maxOrphanRecoveries,
  });

  if (!Number.isFinite(orphanIdleReapMs) || orphanIdleReapMs <= 0) {
    return result(ORPHAN_RECOVERY_ACTION.SKIP, "orphan_reap_disabled");
  }
  if (idleMs === null || idleMs < orphanIdleReapMs) {
    return result(ORPHAN_RECOVERY_ACTION.SKIP, "session_active");
  }
  if (board === null || board.ok !== true || boardStatus === null) {
    return result(ORPHAN_RECOVERY_ACTION.SKIP, "board_unreadable");
  }
  if (SETTLE_BOARD_STATUSES.has(boardStatus)) {
    return result(ORPHAN_RECOVERY_ACTION.SETTLE, `card_already_${boardStatus}`);
  }
  if (boardStatus === STATUS_TODO) {
    return result(ORPHAN_RECOVERY_ACTION.INTERRUPT_ONLY, "card_returned_to_todo");
  }
  if (boardStatus !== STATUS_IN_PROGRESS) {
    return result(ORPHAN_RECOVERY_ACTION.SKIP, `unexpected_board_status_${boardStatus}`);
  }

  const hb = evaluateHeartbeatStale({
    heartbeatAt: board.heartbeat_at ?? null,
    claimedAt: board.claimed_at ?? null,
    rowClaimedAt: input.row?.claimedAt ?? null,
    startedAt: input.record?.startedAt ?? input.row?.startedAt ?? null,
    nowMs,
    heartbeatStaleMs,
  });
  if (!hb.stale) {
    return result(ORPHAN_RECOVERY_ACTION.SKIP, hb.reason, hb.ageMs);
  }
  if (priorRecoveries >= maxOrphanRecoveries) {
    return result(ORPHAN_RECOVERY_ACTION.ESCALATE, "orphan_recovery_limit_exceeded", hb.ageMs);
  }
  return result(ORPHAN_RECOVERY_ACTION.RECOVER_RESUME, "orphaned_session_stalled", hb.ageMs);
}

/** Path of the per-card orphan-recovery ledger under `stateDir`. */
export function orphanRecoveryLedgerPath(stateDir) {
  return statePathsForDir(stateDir).orphanRecoveries;
}

function emptyLedger() {
  return { version: 1, cards: {}, events: [] };
}

function normalizeLedger(raw) {
  if (raw === null || raw === undefined || typeof raw !== "object" || Array.isArray(raw)) {
    return emptyLedger();
  }
  const cards =
    raw.cards !== null && typeof raw.cards === "object" && !Array.isArray(raw.cards)
      ? { ...raw.cards }
      : {};
  const events = Array.isArray(raw.events) ? raw.events.filter((e) => e && typeof e === "object") : [];
  return { version: 1, cards, events };
}

/**
 * Read the orphan-recovery ledger. A missing file is a clean empty ledger.
 *
 * @param {string} stateDir
 * @returns {{value: {version: 1, cards: Record<string, object>, events: object[]}, error: string|null}}
 */
export function readOrphanRecoveryLedger(stateDir) {
  const read = readJsonFile(orphanRecoveryLedgerPath(stateDir), emptyLedger());
  if (read.error !== null) return { value: emptyLedger(), error: read.error };
  return { value: normalizeLedger(read.value), error: null };
}

/**
 * Append one orphan-recovery / escalation event and update the per-card state
 * atomically under the ledger's file lock.
 *
 * @param {string} stateDir
 * @param {{
 *   at?: string,
 *   card: string,
 *   round?: number|null,
 *   action: string,
 *   pid?: number|null,
 *   pid_start?: string|null,
 *   signal_path?: string|null,
 *   board_status?: string|null,
 *   heartbeat_age_ms?: number|null,
 *   idle_ms?: number|null,
 *   max_recoveries?: number|null,
 *   prior_recoveries?: number|null,
 *   reason?: string|null,
 *   queue_transition?: string|null,
 *   board_status_changed_at?: string|null,
 *   board_claimed_at?: string|null,
 * }} event
 * @param {{maxEvents?: number}} [options]
 * @returns {{ok: boolean, count: number, error: string|null}}
 */
export function recordOrphanRecoveryEvent(stateDir, event, options = {}) {
  const file = orphanRecoveryLedgerPath(stateDir);
  const maxEvents = Math.max(1, Number(options.maxEvents ?? MAX_ORPHAN_RECOVERY_EVENTS));
  const lock = withFileLock(`${file}.lock`, () => {
    const read = readOrphanRecoveryLedger(stateDir);
    if (read.error !== null) return { ok: false, count: 0, error: read.error };
    const ledger = read.value;
    const card = String(event?.card ?? "").trim();
    const at = typeof event?.at === "string" && event.at !== "" ? event.at : new Date().toISOString();
    const round = Number.isInteger(Number(event?.round)) && Number(event.round) > 0
      ? Number(event.round)
      : 1;
    const prev = card !== "" ? ledger.cards[card] : null;
    const baseCount =
      event?.prior_recoveries !== undefined && event?.prior_recoveries !== null
        ? Math.max(0, Number(event.prior_recoveries) || 0)
        : effectiveOrphanRecoveryCount(prev, {
            round,
            boardStatusChangedAt: event?.board_status_changed_at ?? null,
            boardClaimedAt: event?.board_claimed_at ?? null,
          });
    const nextCount =
      event.action === ORPHAN_RECOVERY_EVENT.REAPED_RESUMED ? baseCount + 1 : baseCount;
    const maxRecoveries =
      event?.max_recoveries !== undefined && event?.max_recoveries !== null
        ? Number(event.max_recoveries)
        : DEFAULT_MAX_ORPHAN_RECOVERIES;

    if (card !== "") {
      const escalated =
        event.action === ORPHAN_RECOVERY_EVENT.ESCALATED
          ? true
          : event.action === ORPHAN_RECOVERY_EVENT.REAPED_RESUMED
            ? false
            : prev?.escalated === true && Number(prev?.round) === round;
      ledger.cards[card] = {
        card,
        round,
        count: nextCount,
        max_recoveries: maxRecoveries,
        escalated,
        escalated_at:
          event.action === ORPHAN_RECOVERY_EVENT.ESCALATED
            ? at
            : escalated
              ? (prev?.escalated_at ?? null)
              : null,
        last_action: String(event.action ?? ""),
        last_at: at,
        last_pid: Number.isInteger(Number(event?.pid)) ? Number(event.pid) : null,
        last_reason: typeof event?.reason === "string" ? event.reason : null,
      };
    }

    const record = {
      at,
      card: card || null,
      round,
      action: String(event.action ?? ""),
      pid: Number.isInteger(Number(event?.pid)) ? Number(event.pid) : null,
      ...(typeof event?.pid_start === "string" && event.pid_start !== ""
        ? { pid_start: event.pid_start }
        : {}),
      signal_path: typeof event?.signal_path === "string" ? event.signal_path : "none",
      board_status: typeof event?.board_status === "string" ? event.board_status : null,
      heartbeat_age_ms: Number.isFinite(Number(event?.heartbeat_age_ms))
        ? Math.max(0, Math.round(Number(event.heartbeat_age_ms)))
        : null,
      idle_ms: Number.isFinite(Number(event?.idle_ms))
        ? Math.max(0, Math.round(Number(event.idle_ms)))
        : null,
      recovery_count: nextCount,
      max_recoveries: maxRecoveries,
      ...(typeof event?.queue_transition === "string"
        ? { queue_transition: event.queue_transition }
        : {}),
      reason: typeof event?.reason === "string" ? event.reason : null,
    };
    ledger.events.push(record);
    if (ledger.events.length > maxEvents) {
      ledger.events = ledger.events.slice(ledger.events.length - maxEvents);
    }

    const written = writeJsonFile(file, ledger);
    return { ok: written.ok, count: written.ok ? nextCount : baseCount, error: written.error };
  });
  if (!lock.acquired) {
    return { ok: false, count: 0, error: `orphan recovery ledger lock busy (${lock.reason})` };
  }
  return lock.value;
}

/**
 * Summarize an orphan-recovery ledger for `doctor` and `console` (read-only).
 *
 * @param {{cards?: Record<string, object>, events?: object[]}|null|undefined} ledger
 * @param {{recentLimit?: number}} [options]
 */
export function summarizeOrphanRecoveryLedger(ledger, options = {}) {
  const normalized = normalizeLedger(ledger);
  const recentLimit = Math.max(1, Number(options.recentLimit ?? 10));
  let recovered = 0;
  let settled = 0;
  let interrupted = 0;
  let escalated = 0;
  let skippedPidMismatch = 0;
  let survivors = 0;
  for (const event of normalized.events) {
    if (event.action === ORPHAN_RECOVERY_EVENT.REAPED_RESUMED) recovered += 1;
    else if (event.action === ORPHAN_RECOVERY_EVENT.SETTLED) settled += 1;
    else if (event.action === ORPHAN_RECOVERY_EVENT.INTERRUPTED) interrupted += 1;
    else if (event.action === ORPHAN_RECOVERY_EVENT.ESCALATED) escalated += 1;
    else if (event.action === ORPHAN_RECOVERY_EVENT.SKIPPED_PID_MISMATCH) skippedPidMismatch += 1;
    else if (event.action === ORPHAN_RECOVERY_EVENT.REAP_SURVIVOR) survivors += 1;
  }
  const cards = Object.values(normalized.cards)
    .filter((entry) => entry && typeof entry === "object" && (Number(entry.count ?? 0) > 0 || entry.escalated === true))
    .sort((left, right) => String(right.last_at ?? "").localeCompare(String(left.last_at ?? "")));
  const recent = [...normalized.events].reverse().slice(0, recentLimit);
  return {
    total_events: normalized.events.length,
    recovered,
    settled,
    interrupted,
    escalated,
    skipped_pid_mismatch: skippedPidMismatch,
    survivors,
    cards,
    recent,
  };
}

function formatDurationMinutes(ms) {
  if (!Number.isFinite(ms) || ms < 0) return UNKNOWN_VALUE;
  if (ms < 60_000) return `${Math.round(ms / 1000)}s`;
  return `${Math.round(ms / 60_000)}m`;
}

/**
 * Build the diagnostic escalation comment written by `taskctl issue hold` when
 * a card exhausts its automatic orphan-session recovery cap (`blocked_reason=decision`).
 *
 * @param {{
 *   card: string,
 *   round?: number|null,
 *   pid?: number|null,
 *   pidStart?: string|null,
 *   signalPath?: string|null,
 *   survivedSigkill?: boolean,
 *   heartbeatAgeMs?: number|null,
 *   idleMs?: number|null,
 *   priorRecoveries: number,
 *   maxOrphanRecoveries: number,
 *   orphanIdleReapMs?: number|null,
 *   heartbeatAt?: string|null,
 *   lastActivityAt?: string|null,
 * }} info
 * @returns {string}
 */
export function formatOrphanEscalationBody(info) {
  const lines = [
    `The supervisor stopped automatically recovering orphaned zombie sessions for \`${info.card}\` (round ${info.round ?? 1}) after reaching the per-card limit (${info.priorRecoveries}/${info.maxOrphanRecoveries}).`,
    "",
    "Diagnostics:",
    `- Child process: pid ${info.pid ?? UNKNOWN_VALUE}${info.pidStart ? ` (start token \`${info.pidStart}\`)` : ""}`,
    `- Termination path: ${info.survivedSigkill === true ? "SIGKILL survivor (process still alive — manual kill required)" : (info.signalPath ?? "none")}`,
    `- Board heartbeat age: ${formatDurationMinutes(info.heartbeatAgeMs)}${info.heartbeatAt ? ` (last \`${info.heartbeatAt}\`)` : ""}`,
    `- Session output inactivity: ${formatDurationMinutes(info.idleMs)}${info.orphanIdleReapMs ? ` (threshold ${formatDurationMinutes(info.orphanIdleReapMs)})` : ""}${info.lastActivityAt ? ` (last \`${info.lastActivityAt}\`)` : ""}`,
    `- Automatic recoveries used: ${info.priorRecoveries}/${info.maxOrphanRecoveries}`,
    "",
    "It will not be retried automatically. Inspect the worker logs, worktree, and agent runtime, fix the underlying stall, then move this card back to `todo` or `in_progress` to start a fresh recovery epoch.",
  ];
  return lines.join("\n");
}
