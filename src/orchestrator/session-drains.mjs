/**
 * Cross-process interrupt and pending-delivery drains for `Session pool`.
 *
 * Extracted from `session.mjs` as a deep internal module:
 *   * `drainInterrupts` — consumes `stateDir/interrupts/` on its own 1 s clock
 *     (ADR 0017), aborting live turns and finalizing pending/orphaned rows
 *     without spending a delivery attempt.
 *   * `drainDeliveries` — consumes `stateDir/deliveries/` (ADR 0045),
 *     redelivering terminal queue walks, ledger rows, and board holds left
 *     behind by a crash.
 *
 * Node builtins only; no network, no dependencies.
 */

import {
  ROLE_LANE,
  SESSION_STATUS,
  SUPPLEMENT_FAILURE_REASON,
  SUPPLEMENT_FAILURE_REASONS,
  SUPPLEMENT_STATUS,
  TURN_OUTCOME,
} from "../foundation/board-vocabulary.mjs";
import {
  HUMAN_KIND,
  STATUS_IN_PROGRESS,
  SUPPLEMENT_MAX_ATTEMPTS_DEFAULT,
  UNKNOWN_VALUE,
} from "../foundation/constants.mjs";
import { ERROR_CODE } from "../foundation/errors.mjs";
import {
  DELIVERY_OUTCOME,
  DISPATCH_REJECT_REASON,
  LEDGER_STATUS,
  QUEUE_STATUS,
} from "../foundation/loop-state.mjs";
import { invokeInterrupt, invokeSupplement } from "./adapter-capabilities.mjs";
import {
  readDeliveryRecords,
  removeDeliveryRecord,
} from "./deliveries.mjs";
import { holdCard } from "./holds.mjs";
import {
  INTERRUPT_TOMBSTONE_MS,
  interruptRequestsForRow,
  pruneInterruptRequests,
  readInterruptRequestIndex,
  removeInterruptRequest,
} from "./interrupts.mjs";
import { isLive, upsertSubagent } from "./ledger.mjs";
import {
  completeCards,
  DEFAULT_CARD_MAX_ATTEMPTS,
  dispatchFenceOf,
  isQuestionRow,
  isTerminalCardRow,
  readCards,
} from "./queue.mjs";
import {
  SUPPLEMENT_BACKOFF_MS,
  SUPPLEMENT_INVOKE_TIMEOUT_MS,
  SUPPLEMENT_UNMATCHED_GRACE_MS,
  enqueueSupplement,
  formatSupplementPrompt,
  pruneSupplementMailbox,
  readSupplementMailbox,
  removeSupplementMail,
  updateSupplementMail,
} from "./supplements.mjs";
import { appendWorkerTurn, roundOf } from "./worker-session.mjs";

export const INTERRUPT_SETTLE_MS = 10_000;

/**
 * Race `promise` against a bounded timeout, clearing the timer on settlement so
 * the event loop stays alive until the race finishes and never leaks past it.
 */
function raceBounded(promise, ms, onTimeout = () => undefined) {
  let timer = null;
  const timeout = new Promise((resolveTimeout) => {
    timer = setTimeout(() => resolveTimeout(onTimeout()), ms);
  });
  return Promise.race([Promise.resolve(promise), timeout]).finally(() => {
    if (timer !== null) clearTimeout(timer);
  });
}

/**
 * The hold body a redelivered hold carries — the same two texts the live park
 * paths write (`settleFailedHandoff`'s attempt-cap hold and `parkCard`'s
 * unrestorable session), chosen by the hold code.
 *
 * @param {object} record
 * @returns {string|null}
 */
export function deliveryHoldBody(record) {
  if (record.hold.code === "HANDOFF_FAILED") {
    return [
      `The loop stopped dispatching this card after ${record.attempts ?? DEFAULT_CARD_MAX_ATTEMPTS} failed handoff turn(s).`,
      "",
      String(record.error ?? "").slice(0, 500),
      "",
      "It will not be retried automatically. Fix the cause, then move this card back to `todo` (or `in_progress`).",
    ].join("\n");
  }
  if (
    record.hold.code === DISPATCH_REJECT_REASON.WORKER_SESSION_UNRESTORABLE ||
    record.hold.code === DISPATCH_REJECT_REASON.REVIEW_SESSION_UNRESTORABLE
  ) {
    return [
      `The loop could not restore this card's session (${record.error ?? "unrestorable session"}).`,
      "",
      "It will not be dispatched again automatically. Fix the cause (the agent CLI, the session, the workspace), then move this card back to `todo` or `in_progress`.",
    ].join("\n");
  }
  if (record.hold.code === DISPATCH_REJECT_REASON.ORPHAN_RECOVERY_EXHAUSTED) {
    if (typeof record.report === "string" && record.report.trim() !== "") {
      return record.report;
    }
    return [
      `The supervisor stopped automatically recovering orphaned zombie sessions for this card (${record.error ?? "orphan recovery limit exceeded"}).`,
      "",
      "It will not be retried automatically. Fix the cause, then move this card back to `todo` or `in_progress`.",
    ].join("\n");
  }
  if (record.hold.code === DISPATCH_REJECT_REASON.WORKER_NO_DELIVERY) {
    if (typeof record.report === "string" && record.report.trim() !== "") {
      return record.report;
    }
    return [
      `The worker turn ended without delivering or asking (\`agent_no_delivery\`).`,
      "",
      String(record.error ?? "").slice(0, 500),
      "",
      "Inspect the last assistant message and background-task status, then move this card back to `todo` (or `in_progress`) to release or resume.",
    ].join("\n");
  }
  return null;
}

/**
 * Create the interrupt and pending-delivery drains for a `Session pool`.
 *
 * @param {{
 *   opts: object,
 *   stateDir: string,
 *   sessions: Map<string, object>,
 *   now?: () => number,
 *   log?: (line: string, meta?: object) => void,
 *   isAlive?: (pid: number) => boolean,
 *   revalidateCard?: ((input: {card: string, row: object}) => Promise<object|null>)|null,
 *   getLedger: () => object,
 *   setLedger: (next: object) => void,
 *   writeLedgerState: () => void,
 *   persistState?: () => unknown,
 *   markRowInterrupted: (row: object) => void,
 *   clearRowInterrupted: (row: object) => void,
 *   forgetSession: (key: string|null|undefined) => Promise<void>|void,
 *   closeEntry: (entry: object, options?: object) => Promise<unknown>,
 *   markEntryLeaked?: ((entry: object, options?: object) => void)|null,
 *   interruptSettleMs?: number,
 *   settleAnalytics?: (entry: object, outcome: string) => object|undefined,
 * }} deps
 */
export function createSessionDrains(deps) {
  const {
    opts,
    stateDir,
    sessions,
    now = Date.now,
    log = () => {},
    isAlive = () => false,
    revalidateCard = null,
    getLedger,
    setLedger,
    writeLedgerState,
    persistState = () => {},
    markRowInterrupted,
    clearRowInterrupted,
    forgetSession,
    closeEntry,
    markEntryLeaked = null,
    interruptSettleMs = INTERRUPT_SETTLE_MS,
    closeBoardSession = null,
    settleAnalytics = () => undefined,
    boardSession = null,
    supplementInvokeTimeoutMs = SUPPLEMENT_INVOKE_TIMEOUT_MS,
    supplementBackoffMs = SUPPLEMENT_BACKOFF_MS,
    supplementUnmatchedGraceMs = SUPPLEMENT_UNMATCHED_GRACE_MS,
    maxSupplementAttempts = null,
    fs: storeFs = undefined,
  } = deps;

  let drainingInterrupts = false;
  let drainingSupplements = false;

  function recordInterrupt(row, key) {
    const isReviewer = String(row?.role ?? ROLE_LANE.WORKER) === "reviewer";
    const next = upsertSubagent(getLedger(), {
      sessionKey: key ?? (typeof row?.worker_key === "string" ? row.worker_key : null),
      lane: isReviewer ? "reviewer" : ROLE_LANE.WORKER,
      actorKind: row?.actor_kind ?? opts.actorKind,
      subagentId: null,
      role: row?.role ?? ROLE_LANE.WORKER,
      agentRole: row?.agent_role ?? null,
      card: row?.card ?? null,
      type: "card-session",
      status: LEDGER_STATUS.INTERRUPTED,
      lastResult: "claim cycle exited — turn interrupted, the next claim starts fresh",
      queueId: row?.id ?? null,
      project: row?.project ?? null,
      projectDir: row?.project_dir ?? row?.target_dir ?? null,
      workspace: row?.workspace?.path ?? row?.target_dir ?? null,
      round: roundOf(row ?? {}),
    });
    setLedger(next);
    writeLedgerState();
  }

  /** Whether `completeCards` walked this generation's row terminal (not stale / not already settled). */
  function completedOwnRow(result, rowId = null) {
    if (result?.ok !== true) return false;
    if (rowId !== null && rowId !== undefined && Array.isArray(result.updatedIds)) {
      return result.updatedIds.includes(String(rowId));
    }
    return (
      Number(result.updated ?? 0) > 0 &&
      !(Array.isArray(result.staleIds) && result.staleIds.length > 0)
    );
  }

  const resolveSettleMs = () =>
    Number.isFinite(Number(interruptSettleMs)) && Number(interruptSettleMs) > 0
      ? Number(interruptSettleMs)
      : INTERRUPT_SETTLE_MS;

  function findActiveEntry(key, row = null) {
    if (typeof key === "string" && key !== "" && sessions.has(key)) {
      return sessions.get(key);
    }
    if (row?.id !== undefined && row?.id !== null) {
      return [...sessions.values()].find((item) => item?.worker?.queueId === row.id);
    }
    return undefined;
  }

  function isClosableEntry(entry) {
    if (entry === null || entry === undefined) return false;
    if (sessions.get(entry.key) === entry) return true;
    const handle = entry.handle;
    if (handle === null || handle === undefined) return false;
    return handle.closed !== true || handle.exited === false;
  }

  /**
   * Close an active session entry within the bounded interrupt settle window.
   * When `closeEntry` hangs past the budget, record a `leaked: true` tombstone
   * instead of silently dropping the entry or forgetting its PID.
   */
  async function closeEntryBounded(
    entry,
    { dropSession = true, analytics, reason = "interrupt close timed out" } = {},
  ) {
    const TIMEOUT_SENTINEL = Symbol("close_timeout");
    const budgetMs = resolveSettleMs();
    let closeError = null;
    const outcome = await raceBounded(
      Promise.resolve()
        .then(() => closeEntry(entry, { dropSession, analytics }))
        .catch((err) => {
          closeError = err;
          return { ok: false, leaked: true, error: err?.message ?? String(err) };
        }),
      budgetMs,
      () => TIMEOUT_SENTINEL,
    );
    if (outcome === TIMEOUT_SENTINEL) {
      if (typeof markEntryLeaked === "function") {
        markEntryLeaked(entry, { dropSession, reason });
      } else if (sessions.get(entry?.key) === entry) {
        sessions.delete(entry.key);
      }
      return { ok: false, leaked: true, timedOut: true };
    }
    if (closeError !== null || outcome?.leaked === true || outcome?.ok === false) {
      return { ok: false, leaked: true, timedOut: false };
    }
    return { ok: true, leaked: false, timedOut: false };
  }

  async function closeAndForgetSession(key, row, reason) {
    const liveEntry = findActiveEntry(key, row);
    let timedOut = false;
    if (isClosableEntry(liveEntry)) {
      const closed = await closeEntryBounded(liveEntry, {
        dropSession: true,
        analytics: settleAnalytics(liveEntry, TURN_OUTCOME.INTERRUPTED),
        reason,
      });
      timedOut = closed.timedOut === true;
    }
    if (!timedOut) {
      await forgetSession(key);
    }
  }

  /** Interrupt one live handoff and make its row terminal. */
  async function abortEntry(entry, row, request) {
    const sameHandoff =
      entry?.worker?.queueId === row?.id ||
      (typeof row?.worker_key === "string" && entry?.key === row.worker_key);
    if (!sameHandoff) return { ok: false, error: "entry does not own this handoff" };
    const settleMs = resolveSettleMs();
    markRowInterrupted(row);
    entry.interrupted = true;
    if (entry.handle?.capabilities !== undefined && entry.handle?.capabilities !== null) {
      const intr = await raceBounded(invokeInterrupt(entry.handle), settleMs, () => null);
      if (intr !== null && intr.supported === false) {
        log(
          `session: ${row.card} adapter (${entry.handle.actorKind ?? UNKNOWN_VALUE}) does not declare interrupt capability — closing session directly`,
          { level: "warn", event: "interrupt_capability_unsupported", card: row.card },
        );
      }
    } else if (typeof entry.handle?.interrupt === "function") {
      await raceBounded(
        Promise.resolve()
          .then(() => entry.handle.interrupt())
          .catch(() => {}),
        settleMs,
      );
    }
    const completed = completeCards(stateDir, [row.id], {
      ...dispatchFenceOf(row),
      status: QUEUE_STATUS.INTERRUPTED,
      error: "card left its claim cycle",
    });
    if (completed.ok !== true) {
      return { ok: false, error: completed.error ?? "queue write failed" };
    }
    const stale = Array.isArray(completed.staleIds) && completed.staleIds.length > 0;
    if (stale) {
      return { ok: false, stale: true, error: "stale dispatch" };
    }
    const walkedHere = completedOwnRow(completed, row.id);
    if (!walkedHere) {
      const fence = dispatchFenceOf(row);
      const current = readCards(stateDir).value.cards.find(
        (item) => String(item.id) === String(row.id) && item.status === QUEUE_STATUS.INTERRUPTED,
      );
      const alreadyInterruptedOwnGen =
        current !== undefined &&
        (fence.expectedGeneration === undefined || Number(current.dispatch_gen ?? 0) === fence.expectedGeneration) &&
        (fence.expectedDispatchedAt === undefined || current.dispatchedAt === fence.expectedDispatchedAt);
      if (!alreadyInterruptedOwnGen) {
        return { ok: false, stale: false, error: "stale or already-settled dispatch" };
      }
    }
    // The row's close carries outcome=interrupted (TP-0611): the claim-cycle
    // exit is the turn's story even though the status stays `closed`.
    const closed = await closeEntryBounded(entry, {
      dropSession: true,
      analytics: settleAnalytics(entry, TURN_OUTCOME.INTERRUPTED),
      reason: "abortEntry close timed out",
    });
    if (closed.timedOut !== true) {
      await forgetSession(entry.key);
    }
    if (walkedHere) recordInterrupt(row, entry.key);
    if (request !== null && request !== undefined) removeInterruptRequest(request);
    return { ok: true, error: null };
  }

  /** Settlement path for a turn whose card already left its claim cycle. */
  async function settleInterrupted(row, entry) {
    const key = entry?.key ?? (typeof row?.worker_key === "string" ? row.worker_key : null);
    const completed = completeCards(stateDir, [row.id], {
      ...dispatchFenceOf(row),
      status: QUEUE_STATUS.INTERRUPTED,
      error: "card left its claim cycle",
      ...(storeFs ? { fs: storeFs } : {}),
    });
    const stale = Array.isArray(completed.staleIds) && completed.staleIds.length > 0;
    if (completedOwnRow(completed, row.id)) {
      const liveEntry =
        (entry !== undefined && entry !== null ? entry : null) ??
        findActiveEntry(key, row) ??
        null;
      let timedOut = false;
      if (isClosableEntry(liveEntry)) {
        const closed = await closeEntryBounded(liveEntry, {
          dropSession: true,
          analytics: settleAnalytics(liveEntry, TURN_OUTCOME.INTERRUPTED),
          reason: "settleInterrupted close timed out",
        });
        timedOut = closed.timedOut === true;
      }
      if (!timedOut) {
        await forgetSession(key);
      }
      recordInterrupt(row, key);
      clearRowInterrupted(row);
    } else if (completed.ok === true && !stale) {
      // Already walked terminal (e.g. `abortEntry` finalized it first): clear
      // our local token without wiping a newer generation's session.
      clearRowInterrupted(row);
    }
    if (entry !== undefined && entry !== null) {
      entry.busy = false;
      entry.interrupted = true;
      if (entry.worker !== undefined && entry.worker !== null) {
        entry.worker.status = "idle";
      }
    }
    if (completed.ok === true && !stale) persistState();
    return completed;
  }

  /** Consume `stateDir/interrupts/` on its own 1 s clock. */
  async function drainInterrupts() {
    if (drainingInterrupts) return { ok: true, interrupted: 0, pending: 0, skipped: 0, error: null };
    drainingInterrupts = true;
    try {
      const index = readInterruptRequestIndex(stateDir);
      for (const file of index.corrupt) {
        log(`session: discarded a corrupt interrupt request (${file})`, { level: "warn" });
      }
      if (index.files.length === 0) {
        return { ok: true, interrupted: 0, pending: 0, skipped: 0, error: null };
      }
      pruneInterruptRequests(stateDir, { now: now() });
      const read = readCards(stateDir);
      if (read.error !== null) {
        log(`session: interrupt drain could not read the card queue: ${read.error}`, { level: "warn" });
        return { ok: false, interrupted: 0, pending: 0, skipped: index.files.length, error: read.error };
      }
      const requests = new Map();
      for (const request of [...index.byTask.values(), ...index.byCard.values()].flat()) {
        requests.set(request.file, request);
      }
      const consumed = new Set();
      let interrupted = 0;
      let pending = 0;
      let skipped = 0;
      for (const row of read.value.cards) {
        if (isQuestionRow(row)) continue;
        const matches = interruptRequestsForRow(index, row);
        if (matches.length === 0) continue;
        const consume = () => {
          for (const match of matches) {
            consumed.add(match.file);
            removeInterruptRequest(match.file);
          }
        };
        if (isTerminalCardRow(row)) {
          await closeAndForgetSession(row.worker_key, row, "drainInterrupts terminal close timed out");
          consume();
          continue;
        }
        if (row.status === QUEUE_STATUS.PENDING) {
          markRowInterrupted(row);
          const completed = completeCards(stateDir, [row.id], {
            allowedFrom: [QUEUE_STATUS.PENDING],
            status: QUEUE_STATUS.INTERRUPTED,
            error: "card left its claim cycle before its turn started",
          });
          if (completedOwnRow(completed, row.id)) {
            await closeAndForgetSession(row.worker_key, row, "drainInterrupts pending close timed out");
            recordInterrupt(row, row.worker_key);
            consume();
            pending += 1;
          } else {
            skipped += 1;
          }
          continue;
        }
        if (row.status !== QUEUE_STATUS.PROCESSING) continue;
        const key = typeof row.worker_key === "string" ? row.worker_key : null;
        const entry =
          (key === null ? undefined : sessions.get(key)) ??
          [...sessions.values()].find((session) => session.worker?.queueId === row.id);
        if (entry !== undefined) {
          const result = await abortEntry(entry, row, matches[0]);
          if (result.ok === true) {
            for (const match of matches.slice(1)) {
              consumed.add(match.file);
              removeInterruptRequest(match.file);
            }
            interrupted += 1;
          } else {
            skipped += 1;
          }
          continue;
        }
        const ownerPid = Number(row.claimedByPid);
        const ownedByAnotherLivePool =
          Number.isInteger(ownerPid) &&
          ownerPid > 0 &&
          ownerPid !== process.pid &&
          isAlive(ownerPid);
        if (ownedByAnotherLivePool) {
          skipped += 1;
          continue;
        }
        markRowInterrupted(row);
        const completed = completeCards(stateDir, [row.id], {
          ...dispatchFenceOf(row),
          status: QUEUE_STATUS.INTERRUPTED,
          error: "card left its claim cycle; no live turn to interrupt",
        });
        if (completedOwnRow(completed, row.id)) {
          await closeAndForgetSession(row.worker_key, row, "drainInterrupts unmatched close timed out");
          recordInterrupt(row, row.worker_key);
          consume();
          interrupted += 1;
        } else {
          skipped += 1;
        }
      }
      for (const [file, request] of requests) {
        if (consumed.has(file)) continue;
        const at = Date.parse(String(request.requested_at ?? ""));
        if (!Number.isFinite(at) || now() - at >= INTERRUPT_TOMBSTONE_MS) removeInterruptRequest(file);
      }
      if (interrupted > 0 || pending > 0) {
        log(`session: interrupted ${interrupted + pending} turn(s) whose card left its claim cycle`, {
          level: "info",
          event: "turn_interrupted",
          interrupted: interrupted + pending,
        });
      }
      return { ok: true, interrupted, pending, skipped, error: null };
    } finally {
      drainingInterrupts = false;
    }
  }

  /** Rebuild the ledger row the live settlement would have written, without duplicating. */
  function upsertDeliveryLedger(record, row) {
    const sessionKey = record.sessionKey ?? row.worker_key ?? null;
    const isReviewer = String(row.role ?? ROLE_LANE.WORKER) === "reviewer";
    const current = getLedger();
    const settled = (current?.subagents ?? []).some(
      (entry) =>
        String(entry.sessionKey ?? "") === String(sessionKey ?? "") &&
        String(entry.card ?? "") === String(row.card ?? "") &&
        String(entry.role ?? ROLE_LANE.WORKER) === String(row.role ?? ROLE_LANE.WORKER) &&
        isLive(entry) !== true,
    );
    if (settled) return;
    const next = upsertSubagent(current, {
      sessionKey,
      lane: isReviewer ? "reviewer" : ROLE_LANE.WORKER,
      actorKind: record.actorKind ?? row.actor_kind ?? opts.actorKind,
      subagentId: null,
      role: row.role ?? ROLE_LANE.WORKER,
      agentRole: row.agent_role ?? null,
      card: row.card,
      type: "card-session",
      status: LEDGER_STATUS.COMPLETED,
      lastResult: `${isReviewer ? "reviewer" : ROLE_LANE.WORKER} session turn completed`,
      queueId: row.id,
      project: row.project ?? null,
      projectDir: row.project_dir ?? null,
      workspace: row.workspace?.path ?? row.target_dir ?? null,
      round: roundOf(row),
    });
    setLedger(next);
    writeLedgerState();
  }

  /**
   * Close any lingering `running` board-session row owned by a redelivered turn (TP-0806).
   *
   * Skips an entry that is actively busy with a newer turn or already marked closed
   * in memory; when the entry is gone (restart / eviction) closes directly by natural key.
   */
  function closeRedeliveredBoardSession(record, row, { failed = false } = {}) {
    if (opts?.dryRun === true) return;
    const sessionKey = record?.sessionKey ?? row?.worker_key ?? null;
    const entry =
      (typeof sessionKey === "string" && sessionKey !== "" ? sessions.get(sessionKey) : undefined) ??
      [...sessions.values()].find((item) => item?.worker?.queueId === row?.id);
    if (entry?.busy === true) return;
    if (entry?.boardSession?.status === SESSION_STATUS.CLOSED) return;
    const closeStatus = failed ? SESSION_STATUS.FAILED : SESSION_STATUS.CLOSED;
    if (entry?.boardSession?.status === SESSION_STATUS.RUNNING) {
      if (typeof closeBoardSession === "function") {
        closeBoardSession(entry, closeStatus);
        return;
      }
      if (boardSession !== null && typeof boardSession.close === "function") {
        const card = String(entry.worker?.card ?? row?.card ?? record?.card ?? "").trim();
        const owner = String(entry.worker?.agent ?? row?.agent ?? row?.agent_role ?? "").trim();
        const ownerKind = entry.actorKind ?? record?.actorKind ?? row?.actor_kind ?? opts?.actorKind ?? null;
        if (card !== "" && owner !== "") {
          boardSession.close({
            card,
            seg: entry.boardSession.seg,
            owner,
            ...(ownerKind ? { ownerKind } : {}),
            failed,
          });
          entry.boardSession.status = SESSION_STATUS.CLOSED;
        }
      }
      return;
    }
    if (boardSession === null || typeof boardSession.close !== "function") return;
    const card = String(row?.card ?? record?.card ?? "").trim();
    const owner = String(entry?.worker?.agent ?? row?.agent ?? row?.agent_role ?? "").trim();
    if (card === "" || owner === "") return;
    const seg =
      String(row?.role ?? record?.role ?? ROLE_LANE.WORKER) === ROLE_LANE.REVIEWER
        ? ROLE_LANE.REVIEWER
        : ROLE_LANE.WORKER;
    const ownerKind = record?.actorKind ?? row?.actor_kind ?? opts?.actorKind ?? null;
    boardSession.close({
      card,
      seg,
      owner,
      ...(ownerKind ? { ownerKind } : {}),
      failed,
    });
  }

  /** Consume pending-delivery records left behind by a crash. */
  async function drainDeliveries() {
    const index = readDeliveryRecords(stateDir);
    for (const file of index.corrupt) {
      log(`session: discarded a corrupt delivery record (${file})`, { level: "warn" });
    }
    if (index.records.length === 0) return { ok: true, applied: 0, dropped: 0, error: null };
    const read = readCards(stateDir);
    if (read.error !== null) {
      return { ok: false, applied: 0, dropped: 0, error: read.error };
    }
    const rows = new Map(read.value.cards.map((entry) => [String(entry.id), entry]));
    let applied = 0;
    let dropped = 0;
    for (const record of index.records) {
      const row = rows.get(String(record.id));
      if (row === undefined) {
        removeDeliveryRecord(stateDir, record.id);
        dropped += 1;
        continue;
      }
      if (roundOf(row) > record.round) {
        removeDeliveryRecord(stateDir, record.id);
        dropped += 1;
        continue;
      }
      if (record.outcome === DELIVERY_OUTCOME.COMPLETED) {
        if (isTerminalCardRow(row) !== true) {
          const walked = completeCards(stateDir, [row.id]);
          if (walked.ok !== true) continue;
        }
        upsertDeliveryLedger(record, row);
        closeRedeliveredBoardSession(record, row, { failed: false });
        removeDeliveryRecord(stateDir, record.id);
        applied += 1;
        log(`session: redelivered the completed turn for ${row.card} (round ${record.round})`, {
          event: "delivery_redelivered",
          outcome: record.outcome,
          card: row.card,
          round: record.round,
        });
        continue;
      }
      if (isTerminalCardRow(row) !== true) {
        const walked = completeCards(stateDir, [row.id], {
          status: QUEUE_STATUS.FAILED,
          error: record.error ?? "handoff failed",
        });
        if (walked.ok !== true) continue;
      }
      if (record.hold !== null) {
        const live = revalidateCard === null ? null : await revalidateCard({ card: row.card, row });
        if (live !== null && live?.ok !== true) {
          continue;
        }
        if (live === null || live.status === STATUS_IN_PROGRESS) {
          const held = holdCard(opts, log, row.card, {
            code: record.hold.code,
            reason: record.error ?? undefined,
            blockedReason: record.hold.blockedReason,
            body: deliveryHoldBody(record),
          });
          if (held.ok !== true) continue;
        }
      }
      closeRedeliveredBoardSession(record, row, { failed: true });
      removeDeliveryRecord(stateDir, record.id);
      applied += 1;
      log(`session: redelivered the failed turn for ${row.card} (round ${record.round})`, {
        event: "delivery_redelivered",
        outcome: record.outcome,
        card: row.card,
        round: record.round,
      });
    }
    return { ok: true, applied, dropped, error: null };
  }

  function normalizeFailureReason(raw, fallback = SUPPLEMENT_FAILURE_REASON.REJECTED_BY_RUNTIME) {
    if (typeof raw === "string" && SUPPLEMENT_FAILURE_REASONS.includes(raw)) return raw;
    return fallback;
  }

  /**
   * Consume `stateDir/supplements/` on the pool's 1 s clock (strictly AFTER
   * `drainInterrupts` so claim-cycle exit interrupts always take precedence).
   *
   * Enforces:
   *   - multi-host `loop_id` ownership isolation;
   *   - strict serial delivery per `(session_id, dispatch_gen)` by ascending `seq`;
   *   - exact board anchor match (`entry.boardSession.boardSessionId` & `boardDispatchGen`);
   *   - one-time body hydration via `taskctl supplement get` cached in the mailbox;
   *   - bounded 10s invocation timeout;
   *   - 1s -> 2s -> 4s backoff on `retryable` up to `maxSupplementAttempts`;
   *   - replay transcript append on `delivered` (BM-10 watchdog refreshed by harness).
   */
  async function drainSupplements() {
    if (drainingSupplements) {
      return { ok: true, delivered: 0, retryable: 0, failed: 0, skipped: 0, error: null };
    }
    drainingSupplements = true;
    try {
      const mailbox = readSupplementMailbox(stateDir);
      for (const file of mailbox.corrupt) {
        log(`session: discarded a corrupt supplement mailbox entry (${file})`, { level: "warn" });
      }
      if (mailbox.entries.length === 0) {
        return { ok: true, delivered: 0, retryable: 0, failed: 0, skipped: 0, error: null };
      }
      pruneSupplementMailbox(stateDir, { now: now() });

      const resolvedMaxAttempts = Number.isInteger(Number(maxSupplementAttempts)) && Number(maxSupplementAttempts) >= 1
        ? Number(maxSupplementAttempts)
        : Number.isInteger(Number(opts?.supplementMaxAttempts)) && Number(opts.supplementMaxAttempts) >= 1
          ? Number(opts.supplementMaxAttempts)
          : SUPPLEMENT_MAX_ATTEMPTS_DEFAULT;
      const localLoopId = typeof boardSession?.loopId === "string" && boardSession.loopId !== ""
        ? boardSession.loopId
        : null;

      // Group by `(session_id, dispatch_gen)` — already sorted by `seq` ascending.
      const groups = new Map();
      for (const mail of mailbox.entries) {
        const groupKey = `${mail.session_id}#${mail.dispatch_gen}`;
        const list = groups.get(groupKey) ?? [];
        list.push(mail);
        groups.set(groupKey, list);
      }

      let delivered = 0;
      let retryable = 0;
      let failed = 0;
      let skipped = 0;

      for (const list of groups.values()) {
        for (const mail of list) {
          // Multi-host guard: never touch another host's run.
          if (mail.loop_id !== null && localLoopId !== null && mail.loop_id !== localLoopId) {
            removeSupplementMail(mail);
            skipped += 1;
            continue;
          }

          // Respect per-item retry backoff (and preserve serial seq order within this run).
          if (mail.next_attempt_at !== null) {
            const readyAt = Date.parse(mail.next_attempt_at);
            if (Number.isFinite(readyAt) && readyAt > now()) {
              skipped += 1;
              break;
            }
          }

          // Find live session entry matching the board-authoritative `boardSessionId`.
          const matched = [...sessions.values()].find(
            (entry) => entry.boardSession?.boardSessionId === mail.session_id,
          );

          if (matched === undefined) {
            const sameTaskEntry = mail.task_id === null
              ? undefined
              : [...sessions.values()].find(
                  (entry) =>
                    entry.worker?.taskId === mail.task_id &&
                    entry.boardSession?.status === SESSION_STATUS.RUNNING,
                );
            const ageMs = now() - Date.parse(mail.requested_at);
            if (sameTaskEntry === undefined && Number.isFinite(ageMs) && ageMs < supplementUnmatchedGraceMs) {
              skipped += 1;
              break;
            }
            const reason =
              sameTaskEntry !== undefined
                ? SUPPLEMENT_FAILURE_REASON.STALE_DISPATCH
                : SUPPLEMENT_FAILURE_REASON.RUN_ENDED;
            if (boardSession !== null) {
              await boardSession.recordSupplementReceipt({
                id: mail.supplement_id,
                status: SUPPLEMENT_STATUS.FAILED,
                dispatchGen: mail.dispatch_gen,
                reason,
                error:
                  reason === SUPPLEMENT_FAILURE_REASON.STALE_DISPATCH
                    ? "superseded by a newer live session"
                    : "target session is no longer live in pool",
                noAttempt: true,
              });
            }
            removeSupplementMail(mail);
            failed += 1;
            continue;
          }

          // Generation fence against the board's `agent_sessions.dispatch_gen`.
          const liveGen = Number(matched.boardSession?.boardDispatchGen ?? 0);
          if (liveGen !== mail.dispatch_gen) {
            if (boardSession !== null) {
              await boardSession.recordSupplementReceipt({
                id: mail.supplement_id,
                status: SUPPLEMENT_STATUS.FAILED,
                dispatchGen: mail.dispatch_gen,
                reason: SUPPLEMENT_FAILURE_REASON.STALE_DISPATCH,
                error: `live session is at dispatch_gen=${liveGen}, not ${mail.dispatch_gen}`,
                noAttempt: true,
              });
            }
            removeSupplementMail(mail);
            failed += 1;
            continue;
          }

          // Interrupted or closed session cannot receive mid-run guidance.
          if (
            matched.interrupted === true ||
            matched.boardSession?.status !== SESSION_STATUS.RUNNING ||
            matched.handle?.closed === true
          ) {
            if (boardSession !== null) {
              await boardSession.recordSupplementReceipt({
                id: mail.supplement_id,
                status: SUPPLEMENT_STATUS.FAILED,
                dispatchGen: mail.dispatch_gen,
                reason: SUPPLEMENT_FAILURE_REASON.RUN_ENDED,
                error: "session ended or was interrupted before supplement delivery",
                noAttempt: true,
              });
            }
            removeSupplementMail(mail);
            failed += 1;
            continue;
          }

          // Hydrate body once from board and cache locally for zero-read retries.
          let hydrated = mail;
          if (hydrated.body === null) {
            if (boardSession === null) {
              skipped += 1;
              break;
            }
            const fetched = await boardSession.getSupplement(mail.supplement_id);
            if (fetched?.ok !== true) {
              if (fetched?.code === ERROR_CODE.NOT_FOUND) {
                removeSupplementMail(mail);
                skipped += 1;
                continue;
              }
              // Transient board error: retry on next beat without dropping mail.
              skipped += 1;
              break;
            }
            const supp = fetched.data?.supplement;
            if (!supp || supp.status === SUPPLEMENT_STATUS.DELIVERED || supp.status === SUPPLEMENT_STATUS.FAILED) {
              removeSupplementMail(mail);
              skipped += 1;
              continue;
            }
            hydrated = {
              ...mail,
              body: supp.body,
              author_name: supp.author?.display_name ?? supp.author_id ?? supp.author_kind ?? HUMAN_KIND,
              author_kind: supp.author_kind ?? null,
              created_at: supp.created_at ?? mail.requested_at,
              attempts: Number.isInteger(supp.attempts) ? Math.max(mail.attempts, supp.attempts) : mail.attempts,
            };
            updateSupplementMail(stateDir, hydrated);
          }

          const formatted = formatSupplementPrompt({
            seq: hydrated.seq,
            limit: hydrated.limit,
            author: hydrated.author_name ?? hydrated.author_kind ?? HUMAN_KIND,
            createdAt: hydrated.created_at ?? hydrated.requested_at,
            body: hydrated.body,
          });

          const outcome = await raceBounded(
            invokeSupplement(matched.handle, {
              id: hydrated.supplement_id,
              seq: hydrated.seq,
              text: formatted,
              body: hydrated.body,
              author: hydrated.author_name,
            }),
            supplementInvokeTimeoutMs,
            () => ({
              ok: false,
              supported: true,
              retryable: false,
              reason: SUPPLEMENT_FAILURE_REASON.TIMEOUT,
              error: `supplement delivery timed out after ${supplementInvokeTimeoutMs}ms`,
            }),
          );

          if (outcome.ok === true) {
            // Persist delivered guidance into bounded replay transcript so a crash
            // or cross-platform rework never loses delivered steering.
            if (typeof matched.key === "string" && matched.key !== "") {
              appendWorkerTurn(stateDir, matched.key, {
                at: new Date(now()).toISOString(),
                kind: "supplement",
                text: formatted,
              });
            }
            if (boardSession !== null) {
              await boardSession.recordSupplementReceipt({
                id: hydrated.supplement_id,
                status: SUPPLEMENT_STATUS.DELIVERED,
                dispatchGen: hydrated.dispatch_gen,
              });
            }
            removeSupplementMail(hydrated);
            delivered += 1;
            continue;
          }

          if (outcome.supported === false) {
            if (boardSession !== null) {
              await boardSession.recordSupplementReceipt({
                id: hydrated.supplement_id,
                status: SUPPLEMENT_STATUS.FAILED,
                dispatchGen: hydrated.dispatch_gen,
                reason: SUPPLEMENT_FAILURE_REASON.CAPABILITY_UNSUPPORTED,
                error: outcome.error ?? `adapter ${matched.actorKind ?? UNKNOWN_VALUE} does not support mid-run steering`,
              });
            }
            removeSupplementMail(hydrated);
            failed += 1;
            continue;
          }

          const nextAttempts = hydrated.attempts + 1;
          const failureReason = normalizeFailureReason(
            outcome.reason,
            outcome.retryable === true
              ? SUPPLEMENT_FAILURE_REASON.TURN_NOT_READY
              : SUPPLEMENT_FAILURE_REASON.REJECTED_BY_RUNTIME,
          );

          if (outcome.retryable === true && nextAttempts < resolvedMaxAttempts) {
            const backoffDelay =
              supplementBackoffMs[Math.min(nextAttempts - 1, supplementBackoffMs.length - 1)] ?? 4_000;
            updateSupplementMail(stateDir, {
              ...hydrated,
              attempts: nextAttempts,
              next_attempt_at: new Date(now() + backoffDelay).toISOString(),
            });
            if (boardSession !== null) {
              await boardSession.recordSupplementReceipt({
                id: hydrated.supplement_id,
                status: SUPPLEMENT_STATUS.RETRYABLE,
                dispatchGen: hydrated.dispatch_gen,
                reason: failureReason,
                error: outcome.error ?? null,
              });
            }
            retryable += 1;
            // Preserve strict serial order within this run while retrying.
            break;
          }

          if (boardSession !== null) {
            await boardSession.recordSupplementReceipt({
              id: hydrated.supplement_id,
              status: SUPPLEMENT_STATUS.FAILED,
              dispatchGen: hydrated.dispatch_gen,
              reason: failureReason,
              error: outcome.error ?? null,
            });
          }
          removeSupplementMail(hydrated);
          failed += 1;
        }
      }

      return { ok: true, delivered, retryable, failed, skipped, error: null };
    } finally {
      drainingSupplements = false;
    }
  }

  /**
   * Startup / periodic backstop: pull any open (`pending` / `retryable`)
   * supplements for live sessions on this pool in case SSE missed a frame.
   */
  async function reconcileSupplements() {
    if (boardSession === null) return { ok: true, enqueued: 0 };
    const existing = new Set(
      readSupplementMailbox(stateDir).entries.map((entry) => entry.supplement_id),
    );
    let enqueued = 0;
    for (const entry of sessions.values()) {
      if (entry.boardSession?.status !== SESSION_STATUS.RUNNING) continue;
      const sessionId = entry.boardSession.boardSessionId;
      const dispatchGen = entry.boardSession.boardDispatchGen;
      const card = entry.worker?.card ?? entry.worker?.taskId ?? null;
      if (!sessionId || !dispatchGen || !card) continue;
      const listed = await boardSession.listSupplements(card, { sessionId, dispatchGen });
      if (listed?.ok !== true) continue;
      const rows = Array.isArray(listed.data?.supplements) ? listed.data.supplements : [];
      for (const row of rows) {
        if (
          row.status !== SUPPLEMENT_STATUS.PENDING &&
          row.status !== SUPPLEMENT_STATUS.RETRYABLE
        ) {
          continue;
        }
        if (existing.has(row.id)) continue;
        const written = enqueueSupplement(stateDir, {
          supplementId: row.id,
          taskId: row.task_id ?? entry.worker?.taskId ?? null,
          sessionId: row.session_id,
          dispatchGen: row.dispatch_gen,
          seq: row.seq,
          loopId: boardSession.loopId ?? null,
          projectId: entry.worker?.project ?? null,
          requestedAt: row.created_at ?? new Date(now()).toISOString(),
          body: row.body ?? null,
          authorName: row.author?.display_name ?? row.author_id ?? row.author_kind ?? null,
          authorKind: row.author_kind ?? null,
          createdAt: row.created_at ?? null,
          attempts: Number(row.attempts ?? 0),
        });
        if (written.ok === true) {
          existing.add(row.id);
          enqueued += 1;
        }
      }
    }
    return { ok: true, enqueued };
  }

  return {
    recordInterrupt,
    abortEntry,
    settleInterrupted,
    drainInterrupts,
    drainDeliveries,
    drainSupplements,
    reconcileSupplements,
  };
}
