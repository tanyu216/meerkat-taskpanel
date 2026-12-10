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

import { ROLE_LANE, TURN_OUTCOME } from "../foundation/board-vocabulary.mjs";
import { STATUS_IN_PROGRESS, UNKNOWN_VALUE } from "../foundation/constants.mjs";
import {
  DELIVERY_OUTCOME,
  DISPATCH_REJECT_REASON,
  LEDGER_STATUS,
  QUEUE_STATUS,
} from "../foundation/loop-state.mjs";
import { invokeInterrupt } from "./adapter-capabilities.mjs";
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
import { roundOf } from "./worker-session.mjs";

export const INTERRUPT_SETTLE_MS = 10_000;

/** A bounded wait; the pool's drain clock must never hang on an adapter. */
function boundedWait(ms) {
  return new Promise((resolveWait) => {
    const timer = setTimeout(resolveWait, ms);
    timer.unref?.();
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
 *   forgetSession: (key: string|null|undefined) => void,
 *   closeEntry: (entry: object, options?: object) => Promise<unknown>,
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
    settleAnalytics = () => undefined,
  } = deps;

  let drainingInterrupts = false;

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
  function completedOwnRow(result) {
    return (
      result?.ok === true &&
      Number(result.updated ?? 0) > 0 &&
      !(Array.isArray(result.staleIds) && result.staleIds.length > 0)
    );
  }

  /** Interrupt one live handoff and make its row terminal. */
  async function abortEntry(entry, row, request) {
    const sameHandoff =
      entry?.worker?.queueId === row?.id ||
      (typeof row?.worker_key === "string" && entry?.key === row.worker_key);
    if (!sameHandoff) return { ok: false, error: "entry does not own this handoff" };
    markRowInterrupted(row);
    entry.interrupted = true;
    if (entry.handle?.capabilities !== undefined && entry.handle?.capabilities !== null) {
      const intr = await Promise.race([
        invokeInterrupt(entry.handle),
        boundedWait(INTERRUPT_SETTLE_MS).then(() => null),
      ]);
      if (intr !== null && intr.supported === false) {
        log(
          `session: ${row.card} adapter (${entry.handle.actorKind ?? UNKNOWN_VALUE}) does not declare interrupt capability — closing session directly`,
          { level: "warn", event: "interrupt_capability_unsupported", card: row.card },
        );
      }
    } else if (typeof entry.handle?.interrupt === "function") {
      await Promise.race([
        Promise.resolve()
          .then(() => entry.handle.interrupt())
          .catch(() => {}),
        boundedWait(INTERRUPT_SETTLE_MS),
      ]);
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
    const walkedHere = completedOwnRow(completed);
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
    await Promise.race([
      // The row's close carries outcome=interrupted (TP-0611): the claim-cycle
      // exit is the turn's story even though the status stays `closed`.
      closeEntry(entry, { dropSession: true, analytics: settleAnalytics(entry, TURN_OUTCOME.INTERRUPTED) }).catch(() => {}),
      boundedWait(INTERRUPT_SETTLE_MS),
    ]);
    forgetSession(entry.key);
    if (walkedHere) recordInterrupt(row, entry.key);
    if (request !== null && request !== undefined) removeInterruptRequest(request);
    return { ok: true, error: null };
  }

  /** Settlement path for a turn whose card already left its claim cycle. */
  function settleInterrupted(row, entry) {
    const key = entry?.key ?? (typeof row?.worker_key === "string" ? row.worker_key : null);
    const completed = completeCards(stateDir, [row.id], {
      ...dispatchFenceOf(row),
      status: QUEUE_STATUS.INTERRUPTED,
      error: "card left its claim cycle",
    });
    const stale = Array.isArray(completed.staleIds) && completed.staleIds.length > 0;
    if (completedOwnRow(completed)) {
      forgetSession(key);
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
    if (!stale) persistState();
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
          forgetSession(row.worker_key);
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
          if (completedOwnRow(completed)) {
            forgetSession(row.worker_key);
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
        if (completedOwnRow(completed)) {
          forgetSession(row.worker_key);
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

  return {
    recordInterrupt,
    abortEntry,
    settleInterrupted,
    drainInterrupts,
    drainDeliveries,
  };
}
