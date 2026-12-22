/**
 * The stall watchdog's **one** decision.
 *
 * A cause-specific fix removes a known cause; it cannot prove absence. This
 * module is the symptom layer: given a board snapshot, the dispatch queue, the
 * worker sessions' evidence and the landing-hold ledger, it answers "is this
 * non-terminal card actually making progress?" — and, when not, names the
 * reason, the evidence and the next action in product language.
 *
 * The rules that are load-bearing:
 *
 *   * **Liveness wins.** A `live_session` card, or a `pending`/`processing`
 *     queue row for it, is never a stall: a long-running turn is the normal
 *     shape of work here, not a symptom.
 *   * **One bound, conservative.** A card with no known reason and no progress
 *     for {@link STALL_NO_PROGRESS_MS} is `unknown_stall`. The bound is long on
 *     purpose: a noisy alarm is worse than a late one.
 *   * **Known clocks are reused.** A delivered-but-unapplied review uses
 *     {@link REVIEW_UNAPPLIED_MS} (moved here from the doctor, so both the
 *     watchdog and `taskctl doctor` read one number); an active landing hold is
 *     already durable evidence and is reported on sight.
 *   * **`backlog` is parking, not work.** The watchdog covers the queue's
 *     statuses (`todo`, `in_progress`, `in_review`, `blocked`, `awaiting`); a
 *     backlog card is knowingly parked and has no dispatch expectation.
 *   * **A container is not a worker.** An `epic` or `evolution` card is never
 *     claimed and never pulses; its `in_progress` is the container auto-start
 *     with no holder on purpose (`foundation/task-kind.mjs#isContainer`).
 *     Judging it by the no-progress clock would report the board's design as a
 *     defect on every pass, so a container is never a stall.
 *   * **An unknown card is not a stall.** When a timestamp cannot be read the
 *     card is skipped rather than guessed at: the detector never invents age.
 *
 * Pure: no `node:` specifiers, no clock of its own (`now` is an input), no I/O.
 * The loop persists the decision (`orchestrator/stall-notify.mjs`); the wire
 * projects it back out through {@link stallOf}.
 */

import { ACCEPTANCE_MODE } from "./board-vocabulary.mjs";
import {
  STATUS_AWAITING,
  STATUS_BACKLOG,
  STATUS_BLOCKED,
  STATUS_CANCELED,
  STATUS_DONE,
  STATUS_IN_PROGRESS,
  STATUS_IN_REVIEW,
  STATUS_TODO,
  TERMINAL_STATUSES,
  UNKNOWN_VALUE,
} from "./constants.mjs";
import { QUEUE_STATUS } from "./loop-state.mjs";
import { isContainer } from "./task-kind.mjs";

/**
 * How long a card may sit with no progress event before the fallback fires.
 *
 * Sixty minutes: the patrol, the workflow pass and the poll all run in minutes,
 * so an hour of silence is not "the next tick has not run yet". Below that the
 * warning would fire on every ordinary wait between passes.
 */
export const STALL_NO_PROGRESS_MS = 60 * 60_000;

/**
 * How long a delivered review verdict may sit unapplied before it is a stall.
 *
 * The loop applies a verdict on its next workflow pass (seconds); an hour-old
 * report is not the reviewer's clock, it is a card whose outcome nobody wrote.
 * The same constant is `taskctl doctor`'s `review_unapplied` threshold.
 */
export const REVIEW_UNAPPLIED_MS = 15 * 60_000;

/** The statuses a non-terminal card can be in when the watchdog judges it. */
export const STALL_JUDGED_STATUSES = Object.freeze([
  STATUS_TODO,
  STATUS_IN_PROGRESS,
  STATUS_IN_REVIEW,
  STATUS_BLOCKED,
  STATUS_AWAITING,
]);

/**
 * One stall reason per board blocked-reason literal, prefixed `blocked_`.
 *
 * A `dependency`, a `clarify` and an `external` block are different waits with
 * different next actions, so a single `blocked_external` label would tell the
 * reader something false. The literals mirror `src/core/domain/enums.mjs`
 * (`BLOCKED_REASONS`) — `foundation` may not import `core`, and
 * `test/orchestrator/stall-watch.test.mjs` pins the pair, the way the terminal
 * statuses are mirrored elsewhere.
 */
export const BLOCKED_STALL_REASONS = Object.freeze([
  "blocked_clarify",
  "blocked_decision",
  "blocked_dependency",
  "blocked_out_of_bounds",
  "blocked_defect",
  "blocked_external",
  "blocked_resource",
  "blocked_worker_no_delivery",
  "blocked_unknown",
]);

/** The closed reason vocabulary the notice and the wire carry. */
export const STALL_REASONS = Object.freeze([
  "landing_hold",
  "review_unapplied",
  "awaiting_question",
  "dependency_stall",
  ...BLOCKED_STALL_REASONS,
  "unknown_stall",
]);

/** A wire timestamp as milliseconds, or `null`. */
function timeOf(value) {
  if (typeof value !== "string" || value.trim() === "") return null;
  const at = Date.parse(value);
  return Number.isFinite(at) ? at : null;
}

/**
 * The newest evidence of progress this card carries, or `null`.
 *
 * `updated_at` is deliberately **not** here: the watchdog itself writes
 * `meta.stall` through the ordinary task update, which bumps `updated_at`.
 * Counting it would let the notice reset its own clock and clear itself on the
 * next tick. Progress is a status change, a claim, a heartbeat, or the card's
 * creation — events a stalled card does not produce by being noticed.
 */
function progressAt(task) {
  let newest = null;
  for (const value of [task?.status_changed_at, task?.heartbeat_at, task?.claimed_at, task?.created_at]) {
    const at = timeOf(value);
    if (at !== null && (newest === null || at > newest)) newest = at;
  }
  return newest;
}

/** The queue row working this card, newest first; `null` when none is live. */
function liveQueueRow(ref, queueRows) {
  const statuses = new Set([QUEUE_STATUS.PENDING, QUEUE_STATUS.PROCESSING]);
  return (
    (Array.isArray(queueRows) ? queueRows : []).find(
      (row) => String(row?.card ?? "") === ref && statuses.has(String(row?.status ?? "")),
    ) ?? null
  );
}

/** The stall reason for a blocked card, from its named class. */
function blockedStallReason(task) {
  const literal = String(task?.blocked_reason ?? "").trim();
  const reason = literal === "" ? "" : `blocked_${literal}`;
  return BLOCKED_STALL_REASONS.includes(reason) ? reason : "blocked_unknown";
}

/** What the person can do about each class of block. */
const BLOCKED_NEXT_ACTION = Object.freeze({
  blocked_clarify: "answer the open question on the card, then move it out of blocked",
  blocked_decision: "record the decision on the card, then move it out of blocked",
  blocked_dependency: "clear the blocking dependency or its blocker card, then move it out of blocked",
  blocked_out_of_bounds: "the work is outside the loop's bounds; decide whether to take it, then move it",
  blocked_defect: "the defect fix is still pending; land it, then move this card out of blocked",
  blocked_external: "clear the external blocker named on the card, then move it out of blocked",
  blocked_resource: "free the resource the card needs, then move it out of blocked",
  blocked_worker_no_delivery: "read the last assistant message and background-task status on the card, then decide whether to resume or release it",
  blocked_unknown: "the block names no category; inspect `taskctl doctor` and decide, then move it",
});

/** The fallback's own advice, by the card's status — never a generic "restart". */
function unknownNextAction(status) {
  if (status === STATUS_TODO) {
    return (
      "nothing has dispatched this card; check its assignee and the project map with " +
      "`taskctl doctor`, then let the poll pick it up"
    );
  }
  if (status === STATUS_IN_PROGRESS) {
    return "no work is running it; check `taskctl doctor`, then release it back to todo or restart its turn";
  }
  if (status === STATUS_IN_REVIEW) {
    return "the delivery has not been accepted; check `taskctl doctor` and the loop log";
  }
  return "check `taskctl doctor` for this card";
}

/** Is this task a review card (its `review_of` names the audited card)? */
function isReviewTask(task) {
  return task?.review_of !== null && task?.review_of !== undefined && String(task.review_of) !== "";
}

/** A non-empty trimmed string, or `null`. */
function nonEmptyString(value) {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return trimmed === "" ? null : trimmed;
}

/** A positive integer retry count, or `null`. */
function positiveCount(value) {
  if (value === null || value === undefined || value === "") return null;
  const n = Number(value);
  return Number.isInteger(n) && n > 0 ? n : null;
}

/** The statuses whose blockers represent active work in flight (wait/drive). */
const ACTIVE_DEPENDENCY_STATUSES = new Set([STATUS_TODO, STATUS_IN_PROGRESS, STATUS_IN_REVIEW]);

/**
 * Normalize one blocker descriptor (resolved `{ref, status}`, task-shaped
 * `{identifier, status}`, or raw relation edge `{source}` looked up in `byId`).
 * Returns `null` for `done` (closed) blockers or completely empty entries.
 */
function normalizeBlockerEntry(entry, byId) {
  if (entry === null || entry === undefined || typeof entry !== "object") return null;
  const sourceId = nonEmptyString(entry.source) ?? nonEmptyString(entry.id);
  const resolved = sourceId !== null && byId instanceof Map ? (byId.get(sourceId) ?? null) : null;
  const status = nonEmptyString(entry.status) ?? nonEmptyString(resolved?.status);
  if (status === STATUS_DONE) return null;
  const ref =
    nonEmptyString(entry.ref) ??
    nonEmptyString(entry.identifier) ??
    nonEmptyString(resolved?.identifier) ??
    sourceId;
  if (ref === null) return null;
  return { ref, status: status ?? UNKNOWN_VALUE };
}

/** Deduplicate and sort normalized open blockers by ref. */
function normalizeBlockerList(entries, byId = null) {
  if (!Array.isArray(entries) || entries.length === 0) return [];
  const byRef = new Map();
  for (const entry of entries) {
    const normalized = normalizeBlockerEntry(entry, byId);
    if (normalized === null) continue;
    if (!byRef.has(normalized.ref)) byRef.set(normalized.ref, normalized);
  }
  return [...byRef.values()].sort((left, right) => left.ref.localeCompare(right.ref));
}

/**
 * Actionable next-step guidance for a `todo` card held by open `blocks`
 * predecessors.
 *
 * Lists every blocker's `ref (status)` and branches on status so a permanently
 * deadlocked `canceled` predecessor advises removing the `blocks` edge or
 * reopening, an in-flight `todo`/`in_progress`/`in_review` blocker advises
 * waiting/driving that card, and a `blocked` predecessor advises clearing that
 * card's block — never the misleading "check its assignee" fallback.
 *
 * @param {Array<{ref?: string|null, identifier?: string|null, id?: string|null, status?: string|null}>} blockers
 * @returns {string}
 */
export function dependencyNextAction(blockers) {
  const open = normalizeBlockerList(blockers);
  if (open.length === 0) {
    return "inspect blocking dependencies with `taskctl doctor`";
  }
  const list = open.map((blocker) => `${blocker.ref} (${blocker.status})`).join(", ");
  const hasCanceled = open.some((blocker) => blocker.status === STATUS_CANCELED);
  const hasBlocked = open.some((blocker) => blocker.status === STATUS_BLOCKED);
  const hasAwaiting = open.some((blocker) => blocker.status === STATUS_AWAITING);
  const hasActive = open.some((blocker) => ACTIVE_DEPENDENCY_STATUSES.has(blocker.status));
  const hasOther = open.some(
    (blocker) =>
      blocker.status !== STATUS_CANCELED &&
      blocker.status !== STATUS_BLOCKED &&
      blocker.status !== STATUS_AWAITING &&
      !ACTIVE_DEPENDENCY_STATUSES.has(blocker.status),
  );
  const actions = [];
  if (hasCanceled) actions.push("remove the `blocks` edge or reopen the canceled blocker");
  if (hasBlocked) actions.push("clear that card's block");
  if (hasAwaiting) actions.push("answer the open question on that card");
  if (hasActive) actions.push("wait for or drive that card");
  if (hasOther && actions.length === 0) {
    actions.push("move or unblock that predecessor, or remove the `blocks` edge");
  }
  return `blocked by ${list}; ${actions.join("; ")}`;
}

/**
 * Default classification when a legacy `meta.stall` marker carries no explicit
 * `needs_human` flag: a merge conflict hold is self-healing by default, a
 * generic dependency wait belongs to its blocker card, while dirty-target
 * holds, awaiting questions, blocks and unknown stalls need a human's attention.
 */
function defaultStallNeedsHuman(reason, holdCode) {
  if (reason === "landing_hold" && holdCode === "WORKSPACE_MERGE_CONFLICT") return false;
  if (reason === "dependency_stall") return false;
  return true;
}

/** The next action for a landing hold, by kind. */
function landingNextAction(hold) {
  if (String(hold?.kind ?? "") === "conflict") {
    return "resolve the merge conflict in the listed files; the loop retries after a resolution round";
  }
  if (String(hold?.kind ?? "") === "unlanded") {
    return "merge the lane branch by hand, or reopen the card for a fresh lane";
  }
  return "commit, stash or clean the listed paths in the target checkout; the next tick retries";
}

/**
 * One stall record per non-terminal card that is not progressing.
 *
 * @param {{
 *   tasks?: object[], queueRows?: object[], landingHolds?: object[],
 *   now?: string|number, noProgressMs?: number, reviewUnappliedMs?: number,
 * }} [input] `landingHolds` are the **active** holds (`activeLandingHolds`)
 * @returns {Array<{identifier: string, status: string, round: number,
 *   reason: string, since: string|null, next_action: string, paths: string[],
 *   project_dir: string|null, hold_code: string|null, count: number|null,
 *   needs_human: boolean, evidence: object}>}
 */
export function planStalls(input = {}) {
  const tasks = Array.isArray(input.tasks) ? input.tasks : [];
  const queueRows = Array.isArray(input.queueRows) ? input.queueRows : [];
  const holds = Array.isArray(input.landingHolds) ? input.landingHolds : [];
  const now = timeOf(typeof input.now === "number" ? new Date(input.now).toISOString() : input.now);
  if (now === null) return [];
  const noProgressMs = Number.isFinite(input.noProgressMs) ? Number(input.noProgressMs) : STALL_NO_PROGRESS_MS;
  const reviewUnappliedMs = Number.isFinite(input.reviewUnappliedMs)
    ? Number(input.reviewUnappliedMs)
    : REVIEW_UNAPPLIED_MS;

  // A review card with a live turn (or a queued handoff) is work *on its
  // original*: the original's own row has no session, so without this the
  // original reads as a stalled in_review card for as long as a long review
  // runs. The card being reviewed is progressing by definition.
  const reviewedWithLiveWork = new Set();
  // Cards whose merge conflict already has a non-terminal conflict resolution
  // card (`meta.landing_resolution_of`): the loop is actively self-healing the
  // conflict, so the stall is system-handled rather than awaiting a human.
  const activeResolutionFor = new Set();
  for (const task of tasks) {
    const taskStatus = String(task?.status ?? "");
    const resolutionOf = nonEmptyString(task?.meta?.landing_resolution_of);
    if (resolutionOf !== null && !TERMINAL_STATUSES.includes(taskStatus)) {
      activeResolutionFor.add(resolutionOf);
    }
    if (!isReviewTask(task)) continue;
    const original = String(task.review_of ?? "");
    if (original === "") continue;
    const reviewRef = String(task.identifier ?? "");
    if (task?.live_session === true || liveQueueRow(reviewRef, queueRows) !== null) {
      reviewedWithLiveWork.add(original);
    }
  }

  const byId = new Map();
  const byRef = new Map();
  for (const task of tasks) {
    const id = nonEmptyString(task?.id);
    if (id !== null) byId.set(id, task);
    const ref = nonEmptyString(task?.identifier);
    if (ref !== null) byRef.set(ref, task);
  }

  /** Direct open blockers for `ref`, from `input.blockersByRef` or `task.blocked_by`. */
  const directBlockersOf = (ref) => {
    const raw =
      input.blockersByRef instanceof Map
        ? input.blockersByRef.get(ref)
        : input.blockersByRef !== null && typeof input.blockersByRef === "object"
          ? input.blockersByRef[ref]
          : undefined;
    if (Array.isArray(raw)) return normalizeBlockerList(raw, byId);
    const task = byRef.get(ref);
    if (Array.isArray(task?.blocked_by)) return normalizeBlockerList(task.blocked_by, byId);
    return [];
  };

  /**
   * Resolve open blockers transitively through intermediate non-container `todo`
   * cards so a chain `C(todo) <- B(todo) <- A(canceled)` names the root
   * `A(canceled)`, while stopping at a ready `todo` blocker with no blockers of
   * its own.
   */
  const rootBlockersOf = (ref, seen = new Set([ref])) => {
    const direct = directBlockersOf(ref);
    if (direct.length === 0) return [];
    const found = new Map();
    for (const blocker of direct) {
      const blockerTask = byRef.get(blocker.ref) ?? null;
      const isOrdinaryTodo =
        blocker.status === STATUS_TODO &&
        (blockerTask === null || !isContainer(blockerTask));
      if (isOrdinaryTodo && !seen.has(blocker.ref)) {
        const nextSeen = new Set(seen);
        nextSeen.add(blocker.ref);
        const deeper = rootBlockersOf(blocker.ref, nextSeen);
        if (deeper.length > 0) {
          for (const root of deeper) {
            if (!found.has(root.ref)) found.set(root.ref, root);
          }
          continue;
        }
      }
      if (!found.has(blocker.ref)) found.set(blocker.ref, blocker);
    }
    return [...found.values()].sort((left, right) => left.ref.localeCompare(right.ref));
  };

  const records = [];
  for (const task of tasks) {
    const identifier = String(task?.identifier ?? "");
    if (identifier === "") continue;
    const status = String(task?.status ?? "");
    if (TERMINAL_STATUSES.includes(status)) continue;
    if (status === STATUS_BACKLOG || !STALL_JUDGED_STATUSES.includes(status)) continue;
    // A container aggregates cards and is never claimed or pulsed; its status
    // is the board's designed container state, not a worker that stopped, so it
    // has no place in any reason below — including the held-evolution wait,
    // which the doctor's held line and the console's decision surface carry.
    if (isContainer(task)) continue;
    const round = Number(task?.delivery_round ?? 1);
    const progress = progressAt(task);
    const ageMs = progress === null ? null : Math.max(0, now - progress);
    const row = liveQueueRow(identifier, queueRows);
    const live = task?.live_session === true || row !== null;
    const statusSince = timeOf(task?.status_changed_at) ?? timeOf(task?.created_at);
    const statusAge = statusSince === null ? null : Math.max(0, now - statusSince);

    const hold = holds.find((entry) => String(entry?.identifier ?? "") === identifier) ?? null;
    if (hold !== null) {
      const paths = [
        ...(Array.isArray(hold.dirty) ? hold.dirty : []),
        ...(Array.isArray(hold.conflicts) ? hold.conflicts : []),
      ].map(String);
      const holdKind = hold.kind ?? "dirty";
      const holdCode = nonEmptyString(hold.code);
      const projectDir = nonEmptyString(hold.project_dir);
      const count = positiveCount(hold.count);
      const isConflict = holdKind === "conflict" || holdCode === "WORKSPACE_MERGE_CONFLICT";
      const needsHuman = isConflict ? !activeResolutionFor.has(identifier) : true;
      records.push({
        identifier,
        status,
        round: Number(hold.round ?? round),
        reason: "landing_hold",
        since: typeof hold.first_at === "string" ? hold.first_at : (hold.last_at ?? null),
        next_action: landingNextAction(hold),
        paths,
        project_dir: projectDir,
        hold_code: holdCode,
        count,
        needs_human: needsHuman,
        evidence: {
          status,
          age_ms: ageMs,
          live_session: task?.live_session === true,
          queue: row === null ? "none" : String(row.status),
          hold_kind: holdKind,
          hold_code: holdCode,
          project_dir: projectDir,
          count,
        },
      });
      continue;
    }

    const isReview = isReviewTask(task);
    if (isReview && status === STATUS_IN_REVIEW && task?.report_latest_id !== null && task?.report_latest_id !== undefined) {
      if (statusAge !== null && statusAge >= reviewUnappliedMs) {
        records.push({
          identifier,
          status,
          round,
          reason: "review_unapplied",
          since: task?.status_changed_at ?? null,
          next_action:
            "nothing on the card is waiting for a person; check `taskctl doctor` and the loop log — the verdict was never applied",
          paths: [],
          project_dir: null,
          hold_code: null,
          count: null,
          needs_human: true,
          evidence: {
            status,
            age_ms: statusAge,
            live_session: task?.live_session === true,
            queue: row === null ? "none" : String(row.status),
            report_latest_id: task.report_latest_id,
          },
        });
        continue;
      }
    }

    // The known holds are judged by the same no-progress bound: a card parked
    // on a person ten seconds ago is not yet news.
    if (ageMs !== null && ageMs >= noProgressMs) {
      if (status === STATUS_AWAITING) {
        records.push({
          identifier,
          status,
          round,
          reason: "awaiting_question",
          since: task?.status_changed_at ?? null,
          next_action: "answer the question on the card",
          paths: [],
          project_dir: null,
          hold_code: null,
          count: null,
          needs_human: true,
          evidence: evidenceOf({ status, ageMs, task, row }),
        });
        continue;
      }
      if (status === STATUS_BLOCKED) {
        const reason = blockedStallReason(task);
        records.push({
          identifier,
          status,
          round,
          reason,
          since: task?.blocked_at ?? task?.status_changed_at ?? null,
          next_action: BLOCKED_NEXT_ACTION[reason],
          paths: [],
          project_dir: null,
          hold_code: null,
          count: null,
          needs_human: true,
          evidence: evidenceOf({ status, ageMs, task, row }),
        });
        continue;
      }
      // A `human` delivery the board cleared is waiting for its person by
      // design — the console already lists it as an acceptance. Judging it a
      // stall would duplicate the row and tell the reader to restart work that
      // is finished.
      const humanAcceptanceWait =
        status === STATUS_IN_REVIEW &&
        !isReview &&
        task?.acceptance_mode === ACCEPTANCE_MODE.HUMAN &&
        task?.acceptance_ready === true;
      if (humanAcceptanceWait) continue;
      // Work on the review card is work on this original.
      if (live || reviewedWithLiveWork.has(identifier)) continue;
      if (status === STATUS_TODO) {
        const blockers = rootBlockersOf(identifier);
        if (blockers.length > 0) {
          const hasCanceled = blockers.some((blocker) => blocker.status === STATUS_CANCELED);
          records.push({
            identifier,
            status,
            round,
            reason: "dependency_stall",
            since: progress === null ? null : new Date(progress).toISOString(),
            next_action: dependencyNextAction(blockers),
            paths: [],
            project_dir: null,
            hold_code: null,
            count: null,
            needs_human: hasCanceled,
            blockers,
            evidence: {
              ...evidenceOf({ status, ageMs, task, row }),
              blockers,
            },
          });
          continue;
        }
      }
      records.push({
        identifier,
        status,
        round,
        reason: "unknown_stall",
        since: progress === null ? null : new Date(progress).toISOString(),
        next_action: unknownNextAction(status),
        paths: [],
        project_dir: null,
        hold_code: null,
        count: null,
        needs_human: true,
        evidence: evidenceOf({ status, ageMs, task, row }),
      });
    }
  }
  return records.sort((left, right) => String(left.since ?? "").localeCompare(String(right.since ?? "")));
}

/** The evidence object both the notice and the doctor can read. */
function evidenceOf({ status, ageMs, task, row }) {
  return {
    status,
    age_ms: ageMs,
    live_session: task?.live_session === true,
    queue: row === null ? "none" : String(row.status),
  };
}

/**
 * The wire projection of a card's persisted stall record.
 *
 * The loop writes `meta.stall` as a compact JSON string (`issue meta` carries
 * strings); the board projects it to `task.stall` here, so a client never has to
 * parse a meta value. Anything that is not a readable record — absent, empty
 * (the clear marker), malformed, or missing a reason — is `null`: the read never
 * fails because a card carries junk in a metadata bag.
 *
 * @param {object|null|undefined} task
 * @returns {{reason: string, since: string|null, next_action: string|null,
 *   paths: string[], project_dir: string|null, hold_code: string|null,
 *   count: number|null, needs_human: boolean}|null}
 */
export function stallOf(task) {
  const raw = task?.meta?.stall;
  if (typeof raw !== "string" || raw.trim() === "") return null;
  let value;
  try {
    value = JSON.parse(raw);
  } catch {
    return null;
  }
  if (value === null || typeof value !== "object" || Array.isArray(value)) return null;
  const reason = typeof value.reason === "string" && value.reason.trim() !== "" ? value.reason : null;
  if (reason === null) return null;
  const holdCode = nonEmptyString(value.hold_code);
  const blockers = normalizeBlockerList(value.blockers);
  return {
    reason,
    since: typeof value.since === "string" && value.since !== "" ? value.since : null,
    next_action: typeof value.next_action === "string" && value.next_action !== "" ? value.next_action : null,
    paths: Array.isArray(value.paths) ? value.paths.map(String) : [],
    project_dir: nonEmptyString(value.project_dir),
    hold_code: holdCode,
    count: positiveCount(value.count),
    needs_human:
      typeof value.needs_human === "boolean"
        ? value.needs_human
        : defaultStallNeedsHuman(reason, holdCode),
    ...(blockers.length === 0 ? {} : { blockers }),
  };
}
