/**
 * Bounded cross-session auto-recovery for `agent_no_delivery` blocked cards
 * (TP-0862).
 *
 * ADR 0050 keeps `RETRYABLE_FAILURE_REASONS` strictly narrow (infrastructure
 * failures only) so `agent_no_delivery` never enters unbounded retries. When
 * the in-session contextual resume (`no_delivery_resume`, TP-0854) is
 * unavailable (session exited / `no_delivery_resume=0`) or still did not
 * deliver, the card is parked at `blocked/worker_no_delivery` with structured
 * `turn_end` diagnostics.
 *
 * This module runs during the `patrol` pass (before `workflow → poll` in
 * `continue`) and auto-releases an `agent_no_delivery`-blocked card back to
 * `todo` ONLY when ALL fail-closed preconditions hold:
 *   1. Same card, same delivery round retry count < `DEFAULT_MAX_NO_DELIVERY_RECOVERIES` (2).
 *   2. Backoff window (`NO_DELIVERY_RECOVERY_BACKOFF_MS`) since `blocked_at` has elapsed.
 *   3. No active (`pending` or `processing`) queue row exists for the card.
 *   4. The card's old session process has exited.
 *   5. No background child processes from that session are still running.
 *   6. The card's git worktree has zero uncommitted changes (ignoring `.meerkat/`).
 *
 * Each release writes a `note` comment preserving the recovery attempt and
 * prior failure context; once the cap is exceeded, the card stays parked in
 * `blocked/worker_no_delivery` with every failure comment preserved on the trail.
 *
 * Node builtins only; no board HTTP/DB imports (TS-10).
 */

import { existsSync } from "node:fs";

import { BLOCKED_REASON, SESSION_STATUS } from "../foundation/board-vocabulary.mjs";
import {
  HEARTBEAT_WAITING_META_KEY,
  HEARTBEAT_WAITING_REASON_META_KEY,
  HEARTBEAT_WAITING_SINCE_META_KEY,
  HEARTBEAT_WAITING_STALE_MS,
  STATUS_BLOCKED,
  STATUS_IN_PROGRESS,
  TERMINAL_STATUSES,
  UNKNOWN_VALUE,
} from "../foundation/constants.mjs";
import { pidAlive, pidMatches, readJsonFile as readStateJson } from "../foundation/daemon-state.mjs";
import { withFileLock } from "../foundation/file-lock.mjs";
import {
  DEFAULT_MAX_NO_DELIVERY_RECOVERIES,
  DISPATCH_REJECT_REASON,
  NO_DELIVERY_RECOVERY_BACKOFF_MS,
  QUEUE_STATUS,
  statePathsForDir,
} from "../foundation/loop-state.mjs";
import { reviewIdentityOf } from "../foundation/review-identity.mjs";
import { isContainer } from "../foundation/task-kind.mjs";

import { holdCard, releaseCard } from "./holds.mjs";
import { isProcessGroupAlive } from "./kind-session.mjs";
import { readJsonFile, writeJsonFile } from "./loop-store.mjs";
import { evaluateHeartbeatStale } from "./orphan-recovery.mjs";
import { findProcessesByEnvTokens, listDescendantPids } from "./process-reaper.mjs";
import { findWorkspace, isWorkTreeDirectory, runGit } from "./workspace.mjs";

export const NO_DELIVERY_RECOVERY_ACTION = Object.freeze({
  RECOVER: "recover",
  SKIP: "skip",
  EXHAUSTED: "exhausted",
});

const TERMINAL_SET = new Set(TERMINAL_STATUSES);

function parseTimestampMs(value) {
  if (typeof value === "number") return Number.isFinite(value) ? value : null;
  if (typeof value !== "string" || value.trim() === "") return null;
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? parsed : null;
}

function emptyLedger() {
  return { version: 1, cards: {} };
}

function normalizeLedger(raw) {
  if (!raw || typeof raw !== "object") return emptyLedger();
  const cards = {};
  if (raw.cards && typeof raw.cards === "object" && !Array.isArray(raw.cards)) {
    for (const [ref, entry] of Object.entries(raw.cards)) {
      if (!entry || typeof entry !== "object") continue;
      cards[ref] = {
        round: Number.isInteger(Number(entry.round)) && Number(entry.round) > 0 ? Number(entry.round) : 1,
        count: Number.isInteger(Number(entry.count)) && Number(entry.count) >= 0 ? Number(entry.count) : 0,
        last_recovered_at: typeof entry.last_recovered_at === "string" ? entry.last_recovered_at : null,
        exhausted: entry.exhausted === true,
        exhausted_at: typeof entry.exhausted_at === "string" ? entry.exhausted_at : null,
        history: Array.isArray(entry.history) ? entry.history.slice(-10) : [],
      };
    }
  }
  return { version: 1, cards };
}

export function noDeliveryRecoveryLedgerPath(stateDir) {
  return statePathsForDir(stateDir).noDeliveryRecoveries;
}

export function readNoDeliveryRecoveryLedger(stateDir) {
  const file = noDeliveryRecoveryLedgerPath(stateDir);
  const read = readJsonFile(file, emptyLedger());
  return {
    value: normalizeLedger(read.value),
    error: read.error,
    file,
  };
}

export function writeNoDeliveryRecoveryLedger(stateDir, ledger) {
  const file = noDeliveryRecoveryLedgerPath(stateDir);
  return writeJsonFile(file, normalizeLedger(ledger));
}

/**
 * Whether a board task is currently parked specifically on an `agent_no_delivery`
 * hold (`blocked/worker_no_delivery`, or legacy `blocked` with empty/`resource`
 * reason carrying `meta.loop_hold_code=WORKER_NO_DELIVERY`).
 *
 * Historical `meta.loop_hold_code=WORKER_NO_DELIVERY` intentionally survives
 * releases/reopens (`tasks.mjs`), so an explicit non-no-delivery `blocked_reason`
 * (such as `decision`, `dependency`, `external`, `clarify`, `defect`,
 * `out_of_bounds`, or `unknown`) must NEVER be treated as a no-delivery hold.
 *
 * @param {object|null|undefined} task
 * @returns {boolean}
 */
export function isNoDeliveryBlockedCard(task) {
  if (!task || typeof task !== "object") return false;
  if (String(task.status ?? "") !== STATUS_BLOCKED) return false;
  const blockedReason = typeof task.blocked_reason === "string" ? task.blocked_reason.trim() : "";
  const holdCode = typeof task.meta?.loop_hold_code === "string" ? task.meta.loop_hold_code.trim() : "";
  if (blockedReason === BLOCKED_REASON.WORKER_NO_DELIVERY) return true;
  return (
    holdCode === DISPATCH_REJECT_REASON.WORKER_NO_DELIVERY &&
    (blockedReason === "" || blockedReason === BLOCKED_REASON.RESOURCE)
  );
}

/**
 * Resolve the active epoch's recovery count for one card.
 *
 * Resets to `0` on a new delivery round, or when a human manually released a
 * previously exhausted card and it later entered a brand-new blocked hold
 * strictly after `exhausted_at`.
 *
 * @param {object|null|undefined} cardRecord
 * @param {{round?: number|null, blockedAt?: string|null}} [context]
 * @returns {number}
 */
export function effectiveNoDeliveryRecoveryCount(cardRecord, context = {}) {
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
  if (cardRecord.exhausted === true) {
    const exhaustedMs = parseTimestampMs(cardRecord.exhausted_at);
    const blockedMs = parseTimestampMs(context.blockedAt);
    if (exhaustedMs !== null && blockedMs !== null && blockedMs > exhaustedMs) {
      return 0;
    }
  }
  const raw = Number(cardRecord.count ?? 0);
  return Number.isInteger(raw) && raw > 0 ? raw : 0;
}

/**
 * Check whether a git worktree has zero uncommitted changes (staged, unstaged,
 * or untracked files — ignoring the loop-managed `.meerkat/` brief directory).
 *
 * Fails closed (`clean: false`) when git cannot be queried.
 *
 * @param {string|null|undefined} worktreePath
 * @param {{exists?: typeof existsSync, run?: typeof runGit}} [deps]
 * @returns {{clean: boolean, checked: boolean, reason: string, dirtyPaths: string[]}}
 */
export function checkWorktreeClean(worktreePath, deps = {}) {
  const exists = typeof deps.exists === "function" ? deps.exists : existsSync;
  const run = typeof deps.run === "function" ? deps.run : runGit;
  if (typeof worktreePath !== "string" || worktreePath.trim() === "") {
    return { clean: true, checked: false, reason: "no_worktree", dirtyPaths: [] };
  }
  const dir = worktreePath.trim();
  if (!exists(dir)) {
    return { clean: true, checked: false, reason: "worktree_absent", dirtyPaths: [] };
  }
  if (!isWorkTreeDirectory(dir, { exists, run })) {
    return { clean: true, checked: false, reason: "not_git_worktree", dirtyPaths: [] };
  }
  const status = run("git", ["-C", dir, "status", "--porcelain", "--untracked-files=normal"]);
  if (status === null || status === undefined || status.status !== 0) {
    return { clean: false, checked: true, reason: "worktree_unreadable", dirtyPaths: [] };
  }
  const dirtyPaths = String(status.stdout ?? "")
    .split(/\r?\n/)
    .map((line) => line.replace(/\s+$/, ""))
    .filter((line) => line !== "")
    .filter((line) => {
      const pathPart = line.slice(3).trim().replace(/^"|"$/g, "");
      return pathPart !== ".meerkat" && !pathPart.startsWith(".meerkat/");
    });
  if (dirtyPaths.length > 0) {
    return { clean: false, checked: true, reason: "worktree_dirty", dirtyPaths };
  }
  return { clean: true, checked: true, reason: "clean", dirtyPaths: [] };
}

/**
 * Verify that the old session process for `card` has exited AND no background
 * child processes (process group, descendants, or `MEERKAT_SESSION_TOKEN`
 * survivors) are still alive.
 *
 * @param {{
 *   records?: object[],
 *   isAlive?: (pid: number) => boolean,
 *   matchesPid?: (pid: number, pidStart: string|null) => boolean,
 *   isGroupAlive?: (pid: number) => boolean,
 *   listDescendants?: (pids: number[]) => object[],
 *   findByTokens?: (tokens: string[]) => object[],
 * }} [input]
 * @returns {{ok: boolean, reason: string, pid?: number|null, backgroundPids?: number[]}}
 */
export function checkOldSessionAndBackgroundProcesses(input = {}) {
  const records = Array.isArray(input.records) ? input.records : [];
  if (records.length === 0) {
    return { ok: true, reason: "no_session_record" };
  }
  const isAlive = typeof input.isAlive === "function" ? input.isAlive : pidAlive;
  const matchesPid =
    typeof input.matchesPid === "function"
      ? input.matchesPid
      : (pid, pidStart) => (pidStart ? pidMatches(pid, pidStart) : isAlive(pid));
  const isGroupAlive =
    typeof input.isGroupAlive === "function"
      ? input.isGroupAlive
      : (pid) => isProcessGroupAlive(pid, { detached: true });
  const listDescendants =
    typeof input.listDescendants === "function"
      ? input.listDescendants
      : (pids) => listDescendantPids(pids, { captureStartTokens: false });
  const findByTokens =
    typeof input.findByTokens === "function"
      ? input.findByTokens
      : (tokens) => findProcessesByEnvTokens(tokens);

  const nonSharedPids = [];
  const sessionTokens = [];

  for (const record of records) {
    if (!record || typeof record !== "object") continue;
    const shared = record.sharedProcess === true;
    const tok = typeof record.sessionToken === "string" && record.sessionToken.trim() !== ""
      ? record.sessionToken.trim()
      : null;
    if (tok !== null) sessionTokens.push(tok);

    if (record.closedAt === null && record.status === SESSION_STATUS.RUNNING) {
      return { ok: false, reason: "session_still_running", pid: record.pid ?? null };
    }
    if (shared) continue;

    const pidCandidates = [
      { pid: Number(record.pid), pidStart: record.pidStart ?? null },
      { pid: Number(record.lastPid), pidStart: record.lastPidStart ?? null },
    ];
    for (const candidate of pidCandidates) {
      if (!Number.isInteger(candidate.pid) || candidate.pid <= 1 || candidate.pid === process.pid) {
        continue;
      }
      if (!nonSharedPids.includes(candidate.pid)) nonSharedPids.push(candidate.pid);
      if (matchesPid(candidate.pid, candidate.pidStart)) {
        return { ok: false, reason: "session_still_alive", pid: candidate.pid };
      }
    }
  }

  for (const pid of nonSharedPids) {
    if (isGroupAlive(pid)) {
      return { ok: false, reason: "background_process_alive", pid, backgroundPids: [pid] };
    }
  }

  if (nonSharedPids.length > 0) {
    let descendants = [];
    try {
      descendants = listDescendants(nonSharedPids) ?? [];
    } catch {
      descendants = [];
    }
    if (descendants.length > 0) {
      return {
        ok: false,
        reason: "background_process_alive",
        backgroundPids: descendants.map((d) => d?.pid).filter((p) => Number.isInteger(p)),
      };
    }
  }

  if (sessionTokens.length > 0) {
    let survivors = [];
    try {
      survivors = findByTokens(sessionTokens) ?? [];
    } catch {
      survivors = [];
    }
    if (survivors.length > 0) {
      return {
        ok: false,
        reason: "background_process_alive",
        backgroundPids: survivors.map((d) => d?.pid).filter((p) => Number.isInteger(p)),
      };
    }
  }

  return { ok: true, reason: "session_exited_clean" };
}

/**
 * Pure decision for one candidate `blocked/worker_no_delivery` card.
 *
 * @param {{
 *   task: object,
 *   cardRecord?: object|null,
 *   queueRows?: object[],
 *   sessionRecords?: object[],
 *   worktreePath?: string|null,
 *   nowMs?: number,
 *   maxRecoveries?: number,
 *   backoffScheduleMs?: readonly number[],
 *   checkProcess?: (records: object[]) => {ok: boolean, reason: string},
 *   checkWorktree?: (path: string|null|undefined) => {clean: boolean, reason: string, dirtyPaths?: string[]},
 * }} input
 */
export function evaluateNoDeliveryRecovery(input) {
  const {
    task,
    cardRecord = null,
    queueRows = [],
    sessionRecords = [],
    worktreePath = null,
    nowMs = Date.now(),
    maxRecoveries = DEFAULT_MAX_NO_DELIVERY_RECOVERIES,
    backoffScheduleMs = NO_DELIVERY_RECOVERY_BACKOFF_MS,
    checkProcess = (records) => checkOldSessionAndBackgroundProcesses({ records }),
    checkWorktree = (dir) => checkWorktreeClean(dir),
  } = input;

  const identifier = String(task?.identifier ?? "");
  const round = Number.isInteger(Number(task?.delivery_round)) && Number(task.delivery_round) > 0
    ? Number(task.delivery_round)
    : 1;
  const blockedAt =
    task?.blocked_at ??
    task?.meta?.loop_hold_at ??
    task?.status_changed_at ??
    null;

  if (!isNoDeliveryBlockedCard(task)) {
    return { action: NO_DELIVERY_RECOVERY_ACTION.SKIP, reason: "not_no_delivery_blocked", identifier, round };
  }

  const priorCount = effectiveNoDeliveryRecoveryCount(cardRecord, { round, blockedAt });
  if (priorCount >= maxRecoveries) {
    return {
      action: NO_DELIVERY_RECOVERY_ACTION.EXHAUSTED,
      reason: "recovery_limit_reached",
      identifier,
      round,
      priorCount,
      maxRecoveries,
    };
  }

  const blockedAtMs = parseTimestampMs(blockedAt);
  if (blockedAtMs === null) {
    return {
      action: NO_DELIVERY_RECOVERY_ACTION.SKIP,
      reason: "blocked_at_unreadable",
      identifier,
      round,
      priorCount,
      maxRecoveries,
    };
  }
  const schedule =
    Array.isArray(backoffScheduleMs) && backoffScheduleMs.length > 0
      ? backoffScheduleMs
      : NO_DELIVERY_RECOVERY_BACKOFF_MS;
  const requiredBackoffMs = Number(schedule[Math.min(priorCount, schedule.length - 1)] ?? 0);
  const elapsedMs = Math.max(0, nowMs - blockedAtMs);
  if (elapsedMs < requiredBackoffMs) {
    return {
      action: NO_DELIVERY_RECOVERY_ACTION.SKIP,
      reason: "backoff_pending",
      identifier,
      round,
      priorCount,
      maxRecoveries,
      requiredBackoffMs,
      remainingMs: requiredBackoffMs - elapsedMs,
    };
  }

  const hasActiveQueue = (Array.isArray(queueRows) ? queueRows : []).some(
    (row) =>
      String(row?.card ?? "") === identifier &&
      (row?.status === QUEUE_STATUS.PENDING || row?.status === QUEUE_STATUS.PROCESSING),
  );
  if (hasActiveQueue) {
    return {
      action: NO_DELIVERY_RECOVERY_ACTION.SKIP,
      reason: "queue_row_active",
      identifier,
      round,
      priorCount,
      maxRecoveries,
    };
  }

  const procVerdict = checkProcess(sessionRecords);
  if (procVerdict?.ok !== true) {
    return {
      action: NO_DELIVERY_RECOVERY_ACTION.SKIP,
      reason: procVerdict?.reason ?? "session_still_alive",
      identifier,
      round,
      priorCount,
      maxRecoveries,
    };
  }

  const wtVerdict = checkWorktree(worktreePath);
  if (wtVerdict?.clean !== true) {
    return {
      action: NO_DELIVERY_RECOVERY_ACTION.SKIP,
      reason: wtVerdict?.reason ?? "worktree_dirty",
      dirtyPaths: wtVerdict?.dirtyPaths ?? [],
      identifier,
      round,
      priorCount,
      maxRecoveries,
    };
  }

  return {
    action: NO_DELIVERY_RECOVERY_ACTION.RECOVER,
    reason: "eligible",
    identifier,
    round,
    priorCount,
    nextAttempt: priorCount + 1,
    maxRecoveries,
    requiredBackoffMs,
    elapsedMs,
  };
}

function sessionRecordsForCard(sessionState, identifier) {
  const projects = sessionState?.projects;
  if (!projects || typeof projects !== "object") return [];
  const matches = [];
  for (const [key, record] of Object.entries(projects)) {
    if (!record || typeof record !== "object") continue;
    if (String(record.card ?? "") === identifier || key.startsWith(`worker:${identifier}:`)) {
      matches.push(record);
    }
  }
  return matches;
}

function resolveWorktreePathForCard({ stateDir, task, sessionRecords, resolveWorktree }) {
  if (typeof resolveWorktree === "function") {
    return resolveWorktree(task);
  }
  const identifier = String(task?.identifier ?? "");
  const round = Number.isInteger(Number(task?.delivery_round)) && Number(task.delivery_round) > 0
    ? Number(task.delivery_round)
    : 1;
  const identity = reviewIdentityOf(task);
  if (identity.isReview && identity.originalRef) {
    const revWs = findWorkspace(stateDir, {
      identifier: identity.originalRef,
      round: identity.auditedRound ?? 1,
    });
    if (revWs?.path) return revWs.path;
  }
  const ws = findWorkspace(stateDir, { identifier, round });
  if (ws?.path) return ws.path;
  for (const record of sessionRecords) {
    if (typeof record?.worktree === "string" && record.worktree.trim() !== "") return record.worktree;
    if (typeof record?.cwd === "string" && record.cwd.trim() !== "") return record.cwd;
  }
  return null;
}

function latestQueueErrorForCard(queueRows, identifier) {
  const rows = (Array.isArray(queueRows) ? queueRows : []).filter(
    (row) => String(row?.card ?? "") === identifier && row?.status === QUEUE_STATUS.FAILED,
  );
  if (rows.length === 0) return null;
  const last = rows[rows.length - 1];
  return typeof last?.lastError === "string" && last.lastError.trim() !== ""
    ? last.lastError.trim()
    : null;
}

/**
 * Scan blocked `agent_no_delivery` cards and automatically release eligible
 * cards back to `todo` with bounded retry counting and backoff.
 *
 * @param {{
 *   opts: object,
 *   stateDir: string,
 *   tasks: object[],
 *   queueRows?: object[],
 *   sessionState?: object|null,
 *   nowMs?: number,
 *   maxRecoveries?: number,
 *   backoffScheduleMs?: readonly number[],
 *   dryRun?: boolean,
 *   log?: (line: string, meta?: object) => void,
 *   release?: typeof releaseCard,
 *   checkProcess?: (records: object[]) => {ok: boolean, reason: string},
 *   checkWorktree?: (path: string|null|undefined) => {clean: boolean, reason: string, dirtyPaths?: string[]},
 *   resolveWorktree?: (task: object) => string|null,
 * }} input
 */
export function recoverNoDeliveryCards(input) {
  const {
    opts,
    stateDir,
    tasks = [],
    queueRows = [],
    sessionState = undefined,
    nowMs = Date.now(),
    maxRecoveries = DEFAULT_MAX_NO_DELIVERY_RECOVERIES,
    backoffScheduleMs = NO_DELIVERY_RECOVERY_BACKOFF_MS,
    dryRun = opts?.dryRun === true,
    log = () => {},
    release = releaseCard,
    checkProcess = undefined,
    checkWorktree = undefined,
    resolveWorktree = undefined,
  } = input;

  const sessionStateFile =
    typeof opts?.sessionState === "string" && opts.sessionState !== ""
      ? opts.sessionState
      : statePathsForDir(stateDir).sessions;
  const effectiveSessionState =
    sessionState !== undefined ? sessionState : readStateJson(sessionStateFile);

  const recovered = [];
  const skipped = [];
  const exhausted = [];
  const ledgerFile = noDeliveryRecoveryLedgerPath(stateDir);
  const nowIso = new Date(nowMs).toISOString();

  const candidates = (Array.isArray(tasks) ? tasks : []).filter(isNoDeliveryBlockedCard);
  const taskStatusByRef = new Map(
    (Array.isArray(tasks) ? tasks : [])
      .filter((t) => typeof t?.identifier === "string" && t.identifier !== "")
      .map((t) => [t.identifier, String(t.status ?? "")]),
  );

  // Prune terminal cards even when there are no active no-delivery candidates.
  const readInit = readNoDeliveryRecoveryLedger(stateDir);
  let ledger = readInit.value;
  let ledgerDirty = false;
  for (const ref of Object.keys(ledger.cards)) {
    const status = taskStatusByRef.get(ref);
    if (status !== undefined && TERMINAL_SET.has(status)) {
      delete ledger.cards[ref];
      ledgerDirty = true;
    }
  }

  for (const task of candidates) {
    const identifier = String(task.identifier ?? "");
    if (identifier === "") continue;
    const sessionRecords = sessionRecordsForCard(effectiveSessionState, identifier);
    const worktreePath = resolveWorktreePathForCard({
      stateDir,
      task,
      sessionRecords,
      resolveWorktree,
    });
    const decision = evaluateNoDeliveryRecovery({
      task,
      cardRecord: ledger.cards[identifier] ?? null,
      queueRows,
      sessionRecords,
      worktreePath,
      nowMs,
      maxRecoveries,
      backoffScheduleMs,
      checkProcess,
      checkWorktree,
    });

    if (decision.action === NO_DELIVERY_RECOVERY_ACTION.EXHAUSTED) {
      exhausted.push(decision);
      const prev = ledger.cards[identifier] ?? {
        round: decision.round,
        count: decision.priorCount,
        last_recovered_at: null,
        exhausted: false,
        exhausted_at: null,
        history: [],
      };
      if (prev.exhausted !== true) {
        ledger.cards[identifier] = {
          ...prev,
          round: decision.round,
          count: decision.priorCount,
          exhausted: true,
          exhausted_at: nowIso,
        };
        ledgerDirty = true;
        log(
          `patrol: ${identifier} reached agent_no_delivery auto-recovery limit (${decision.priorCount}/${decision.maxRecoveries}) — keeping blocked/worker_no_delivery`,
          {
            level: "warn",
            event: "no_delivery_recovery_exhausted",
            card: identifier,
            round: decision.round,
            count: decision.priorCount,
            max: decision.maxRecoveries,
          },
        );
      }
      continue;
    }

    if (decision.action !== NO_DELIVERY_RECOVERY_ACTION.RECOVER) {
      skipped.push(decision);
      log(
        `patrol: skipping agent_no_delivery auto-recovery for ${identifier} (${decision.reason})`,
        {
          level: "debug",
          event: "no_delivery_recovery_skipped",
          card: identifier,
          reason: decision.reason,
        },
      );
      continue;
    }

    const lastFailure = latestQueueErrorForCard(queueRows, identifier) ?? "agent_no_delivery";
    const reason = `agent_no_delivery auto-recovery (${decision.nextAttempt}/${decision.maxRecoveries})`;
    const body = [
      `Automatic bounded recovery (${decision.nextAttempt}/${decision.maxRecoveries}) for \`agent_no_delivery\` (round ${decision.round}).`,
      "",
      `Previous failure: ${lastFailure}`,
      `Preconditions verified: old session process exited, card worktree clean (zero uncommitted changes), no running background child processes, backoff elapsed (${Math.round(decision.elapsedMs / 1000)}s >= ${Math.round(decision.requiredBackoffMs / 1000)}s).`,
      "",
      "Returning this card to `todo` for a fresh session dispatch. Previous failure diagnostics remain preserved on this card's trail.",
    ].join("\n");

    if (dryRun) {
      recovered.push({ ...decision, dryRun: true });
      log(
        `patrol: [dry-run] would auto-recover ${identifier} from blocked/worker_no_delivery → todo (${decision.nextAttempt}/${decision.maxRecoveries})`,
      );
      continue;
    }

    const res = release(opts, log, identifier, { reason, body });
    if (res?.ok !== true) {
      skipped.push({
        ...decision,
        action: NO_DELIVERY_RECOVERY_ACTION.SKIP,
        reason: `release_failed:${res?.error ?? UNKNOWN_VALUE}`,
      });
      continue;
    }

    const prev = ledger.cards[identifier];
    const history = Array.isArray(prev?.history) ? [...prev.history] : [];
    history.push({
      at: nowIso,
      round: decision.round,
      attempt: decision.nextAttempt,
      failure: lastFailure.slice(0, 300),
    });
    ledger.cards[identifier] = {
      round: decision.round,
      count: decision.nextAttempt,
      last_recovered_at: nowIso,
      exhausted: false,
      exhausted_at: null,
      history: history.slice(-10),
    };
    ledgerDirty = true;
    recovered.push(decision);
    log(
      `patrol: auto-recovered ${identifier} from blocked/worker_no_delivery → todo (${decision.nextAttempt}/${decision.maxRecoveries}, backoff ${Math.round(decision.requiredBackoffMs / 1000)}s)`,
      {
        level: "info",
        event: "no_delivery_auto_recovered",
        card: identifier,
        round: decision.round,
        attempt: decision.nextAttempt,
        max: decision.maxRecoveries,
      },
    );
  }

  if (ledgerDirty && !dryRun) {
    withFileLock(`${ledgerFile}.lock`, () => {
      writeNoDeliveryRecoveryLedger(stateDir, ledger);
    });
  }

  return { recovered, skipped, exhausted };
}

/**
 * 30-minute silent timeout breaker for settled waiting-hold cards (TP-0862).
 *
 * When a worker declares `issue heartbeat <ref> --waiting yes` and its turn
 * exits while the heartbeat is fresh, `checkDeliveryAfterTurn` settles the
 * queue row without classifying it as `agent_no_delivery`. If the card later
 * goes silent past `HEARTBEAT_WAITING_STALE_MS` (30 min) with no active
 * `processing` or `pending` queue row, patrol trips this breaker and parks the
 * card at `blocked/worker_no_delivery` (`moveCas` atomically clears
 * `meta.heartbeat_waiting*` on exit from `in_progress`).
 *
 * @param {{
 *   opts: object,
 *   tasks: object[],
 *   queueRows?: object[],
 *   nowMs?: number,
 *   heartbeatStaleMs?: number,
 *   dryRun?: boolean,
 *   log?: (line: string, meta?: object) => void,
 *   hold?: typeof holdCard,
 * }} input
 * @returns {{tripped: object[], skipped: object[]}}
 */
export function tripExpiredWaitingHolds(input) {
  const {
    opts,
    tasks = [],
    queueRows = [],
    nowMs = Date.now(),
    heartbeatStaleMs = HEARTBEAT_WAITING_STALE_MS,
    dryRun = opts?.dryRun === true,
    log = () => {},
    hold = holdCard,
  } = input;

  const activeQueueCards = new Set(
    (Array.isArray(queueRows) ? queueRows : [])
      .filter(
        (row) => row?.status === QUEUE_STATUS.PROCESSING || row?.status === QUEUE_STATUS.PENDING,
      )
      .map((row) => String(row?.card ?? "")),
  );
  const nowIso = new Date(nowMs).toISOString();
  const tripped = [];
  const skipped = [];

  for (const task of Array.isArray(tasks) ? tasks : []) {
    if (String(task?.status ?? "") !== STATUS_IN_PROGRESS) continue;
    if (isContainer(task)) continue;
    if (task?.meta?.[HEARTBEAT_WAITING_META_KEY] !== "yes") continue;
    const identifier = String(task?.identifier ?? "");
    if (identifier === "") continue;

    if (activeQueueCards.has(identifier)) {
      skipped.push({ identifier, reason: "queue_row_active" });
      continue;
    }

    const staleCheck = evaluateHeartbeatStale({
      heartbeatAt: task?.heartbeat_at ?? null,
      claimedAt: task?.claimed_at ?? null,
      nowMs,
      heartbeatStaleMs,
    });
    if (staleCheck.stale !== true) {
      skipped.push({
        identifier,
        reason: staleCheck.reason,
        ageMs: staleCheck.ageMs,
      });
      continue;
    }

    const waitingSince =
      typeof task?.meta?.[HEARTBEAT_WAITING_SINCE_META_KEY] === "string" &&
      task.meta[HEARTBEAT_WAITING_SINCE_META_KEY] !== ""
        ? task.meta[HEARTBEAT_WAITING_SINCE_META_KEY]
        : UNKNOWN_VALUE;
    const waitingReason =
      typeof task?.meta?.[HEARTBEAT_WAITING_REASON_META_KEY] === "string" &&
      task.meta[HEARTBEAT_WAITING_REASON_META_KEY] !== ""
        ? task.meta[HEARTBEAT_WAITING_REASON_META_KEY]
        : null;
    const ageMin =
      typeof staleCheck.ageMs === "number" && Number.isFinite(staleCheck.ageMs)
        ? Math.round(staleCheck.ageMs / 60_000)
        : null;
    const thresholdMin = Math.round(heartbeatStaleMs / 60_000);
    const reason = `heartbeat waiting hold expired (${ageMin ?? "?"}m without heartbeat > ${thresholdMin}m threshold)`;
    const body = [
      `The patrol waiting-hold breaker tripped for \`${identifier}\`: explicit \`heartbeat --waiting yes\` went silent past the ${thresholdMin}-minute threshold without a heartbeat.`,
      "",
      `waiting_since: ${waitingSince}`,
      ...(waitingReason === null ? [] : [`waiting_reason: ${waitingReason}`]),
      `last_heartbeat_at: ${task?.heartbeat_at ?? UNKNOWN_VALUE} (silent ${ageMin ?? UNKNOWN_VALUE}m > ${thresholdMin}m)`,
      "",
      "The card has been moved to `blocked/worker_no_delivery` and its `heartbeat_waiting` marker cleared. Inspect the background task and move the card back to `todo` (or `in_progress`) once ready.",
    ].join("\n");

    if (dryRun) {
      tripped.push({ identifier, ageMs: staleCheck.ageMs, thresholdMs: heartbeatStaleMs, dryRun: true });
      log(`patrol: [dry-run] would trip waiting-hold breaker for ${identifier} (${reason})`);
      continue;
    }

    const held = hold(opts, log, identifier, {
      code: DISPATCH_REJECT_REASON.WORKER_NO_DELIVERY,
      blockedReason: BLOCKED_REASON.WORKER_NO_DELIVERY,
      reason,
      body,
      now: () => nowIso,
    });
    if (held?.ok !== true) {
      skipped.push({
        identifier,
        reason: `hold_failed:${held?.error ?? UNKNOWN_VALUE}`,
        ageMs: staleCheck.ageMs,
      });
      continue;
    }
    tripped.push({
      identifier,
      ageMs: staleCheck.ageMs,
      thresholdMs: heartbeatStaleMs,
    });
    log(`patrol: waiting-hold breaker tripped for ${identifier} — ${reason}`, {
      level: "warn",
      event: "heartbeat_waiting_breaker_tripped",
      card: identifier,
      heartbeat_age_ms: staleCheck.ageMs,
      threshold_ms: heartbeatStaleMs,
    });
  }

  return { tripped, skipped };
}
