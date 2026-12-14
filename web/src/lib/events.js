/**
 * SSE event handling — the pure half (F4).
 *
 * `services/events.js` owns the `EventSource` and the reconnect plumbing; the
 * decisions it makes — how the cursor advances and what a given activity means
 * for the board — are pure and live here so they can be unit-tested without a
 * browser or a network.
 *
 * The stream is a cursor over the audit trail (`src/server/sse.mjs`):
 *   * every *activity* frame is **unnamed**, so only `onmessage` fires;
 *   * `id:` is the activity's `revision`, which is what a native `EventSource`
 *     resends as `Last-Event-ID` — so the cursor is simply the max revision seen;
 *   * the activity's own name is inside the JSON (`event`), not an SSE field;
 *   * one frame *is* named — [`SHUTDOWN_EVENT`](#shutdownevent), the server
 *     saying it is going away on purpose. It carries no `id:`, so it can never
 *     move the cursor, and `onmessage` never sees it.
 */

import { ACTIVITY_EVENT } from "./board-enums.js";

/**
 * The cursor after seeing a frame. Revisions written since 0037 are strictly
 * increasing; historical rows are non-decreasing. Either way the cursor never
 * moves backwards, even if a replay delivers a stale frame.
 *
 * @param {number|null} current
 * @param {unknown} revision
 * @returns {number|null}
 */
export function advanceCursor(current, revision) {
  const value = Number(revision);
  if (!Number.isFinite(value)) return current;
  return current === null || current === undefined ? value : Math.max(current, value);
}

/* ------------------------------------------------------- refresh decisions */

/**
 * Task-scoped events that change the card row itself. Comments, relations and
 * attachments are task-scoped too, but they change a sub-resource (or nothing
 * the board renders), so they are handled by `detailRefetch` and do not cost a
 * task read on every keystroke.
 *
 * Sessions are the exception since TP-0260: the card's `live_session` is derived
 * from the session rows, so registering/closing one moves the card's own Live
 * badge — one re-read per turn, never one per keystroke. The same frame still
 * refreshes the drawer's session trail through `detailRefetch`.
 */
const TASK_REFRESH_EVENTS = new Set([
  ACTIVITY_EVENT.TASK_CREATED,
  ACTIVITY_EVENT.TASK_UPDATED,
  ACTIVITY_EVENT.TASK_CLAIMED,
  ACTIVITY_EVENT.TASK_MOVED,
  ACTIVITY_EVENT.TASK_REOPENED,
  ACTIVITY_EVENT.TASK_RESUMED,
  ACTIVITY_EVENT.TASK_ARCHIVED,
  ACTIVITY_EVENT.TASK_DELIVERED,
  ACTIVITY_EVENT.REPORT_WRITTEN,
  ACTIVITY_EVENT.REPORT_WAIVED,
  ACTIVITY_EVENT.EPIC_AUTO_START,
  // TP-0260 — the Live badge's two edges (see the comment above).
  ACTIVITY_EVENT.SESSION_REGISTERED,
  ACTIVITY_EVENT.SESSION_CLOSED,
  // 0032/0031 — the acceptance baseline and the review decision live on the
  // card row, so these were already refreshing it through the "unknown event"
  // fallback. Naming them here keeps that behaviour while removing the false
  // "unknown activity event" warning.
  ACTIVITY_EVENT.ACCEPTANCE_CHANGED,
  ACTIVITY_EVENT.ACCEPTANCE_PRUNED,
  ACTIVITY_EVENT.ACCEPTANCE_OVERRIDE,
]);

/** Events with no task: an unknown one is treated as a full reload, the safe direction. */
const TASKLESS_RELOAD_EVENTS = new Set([
  ACTIVITY_EVENT.PROJECT_CREATED,
  ACTIVITY_EVENT.PROJECT_UPDATED,
  ACTIVITY_EVENT.LABEL_GC,
  ACTIVITY_EVENT.IMPORT_COMPLETED,
]);

/** Events that can change the waiting queue's question / `since`. */
const WAITING_INVALIDATING_EVENTS = new Set([
  ACTIVITY_EVENT.TASK_CREATED,
  ACTIVITY_EVENT.TASK_UPDATED,
  ACTIVITY_EVENT.TASK_CLAIMED,
  ACTIVITY_EVENT.TASK_MOVED,
  ACTIVITY_EVENT.TASK_REOPENED,
  ACTIVITY_EVENT.TASK_RESUMED,
  ACTIVITY_EVENT.TASK_ARCHIVED,
  ACTIVITY_EVENT.TASK_DELIVERED,
  ACTIVITY_EVENT.REPORT_WAIVED,
  ACTIVITY_EVENT.COMMENT_ADDED,
]);

/**
 * TP-0614 — existing events that can change the Agents view's 7d session
 * summary or recent runs. Reuses the existing activity stream with zero new
 * SSE event types.
 */
const AGENTS_INVALIDATING_EVENTS = new Set([
  ACTIVITY_EVENT.SESSION_REGISTERED,
  ACTIVITY_EVENT.SESSION_CLOSED,
  ACTIVITY_EVENT.IMPORT_COMPLETED,
]);

/**
 * @param {string|null|undefined} event
 * @returns {boolean}
 */
export function taskEventNeedsRefresh(event) {
  return TASK_REFRESH_EVENTS.has(event);
}

/**
 * A task-less event that should reload the board's shared lists. Unknown
 * task-less events take the same path — never a silent drop.
 *
 * @param {string|null|undefined} event
 * @returns {boolean}
 */
export function tasklessNeedsReload(event) {
  return TASKLESS_RELOAD_EVENTS.has(event) || !isKnownEvent(event);
}

/**
 * @param {string|null|undefined} event
 * @returns {boolean}
 */
export function invalidatesWaitingPayload(event) {
  return WAITING_INVALIDATING_EVENTS.has(event);
}

/**
 * @param {string|null|undefined} event
 * @returns {boolean}
 */
export function invalidatesAgentsSummary(event) {
  return AGENTS_INVALIDATING_EVENTS.has(event);
}

/**
 * 0017 / ADR 0055 — true iff the activity frame signals a routing rules or
 * per-platform model catalog change (`llm_routing.updated`).
 *
 * @param {string|null|undefined} event
 * @returns {boolean}
 */
export function invalidatesLlmRouting(event) {
  return (
    event === ACTIVITY_EVENT.LLM_ROUTING_UPDATED ||
    event === ACTIVITY_EVENT.LLM_ROUTING_BOOTSTRAP_REQUESTED
  );
}

/** Every event the UI understands, for the unknown-event warning. */
const KNOWN_EVENTS = new Set([
  ...TASK_REFRESH_EVENTS,
  ...TASKLESS_RELOAD_EVENTS,
  ACTIVITY_EVENT.COMMENT_ADDED,
  ACTIVITY_EVENT.RELATION_ADDED,
  ACTIVITY_EVENT.RELATION_REMOVED,
  ACTIVITY_EVENT.SESSION_REGISTERED,
  ACTIVITY_EVENT.SESSION_CLOSED,
  ACTIVITY_EVENT.PROGRESS,
  ACTIVITY_EVENT.ATTACHMENT_ADDED,
  ACTIVITY_EVENT.ATTACHMENT_UPDATED,
  ACTIVITY_EVENT.ATTACHMENT_REMOVED,
  ACTIVITY_EVENT.TASK_HEARTBEAT,
  // 0007 — the intake request's three signals. They are task-less: the request
  // is read by id when a consumer needs it (`GET /intake/:id`), never rebuilt
  // from `changes`. They are known so the composer's own toast path and the
  // "unknown event" warning stay quiet; they do not reload the board.
  ACTIVITY_EVENT.INTAKE_REQUESTED,
  ACTIVITY_EVENT.INTAKE_CONSUMED,
  ACTIVITY_EVENT.INTAKE_FAILED,
  // 0017 / 0018 / ADR 0055 — LLM routing rules, model catalog, or bootstrap updates
  // (task-less; does not trigger a full kanban board reload).
  ACTIVITY_EVENT.LLM_ROUTING_UPDATED,
  ACTIVITY_EVENT.LLM_ROUTING_BOOTSTRAP_REQUESTED,
  // 0019 / BM-12 — mid-run supplements and delivery receipts refresh the open drawer.
  ACTIVITY_EVENT.SUPPLEMENT_REQUESTED,
  ACTIVITY_EVENT.SUPPLEMENT_RECEIPT,
]);

/** @param {string|null|undefined} event */
export function isKnownEvent(event) {
  return KNOWN_EVENTS.has(event);
}

/**
 * Which drawer sub-resources an activity invalidates. The drawer is a snapshot
 * loaded in `openDetail`; this is the map that keeps it live without refetching
 * everything on every frame.
 *
 * `activities` is on every row because the drawer's trail is a projection of the
 * same stream. `task` is never here: the card refresh (`refreshTask`) rereads the
 * row once and patches the board and the open drawer together — through the
 * summary collection read while the drawer is closed, and the item read (which
 * carries the full task) when it is open.
 *
 * @param {{event?: string}} activity
 * @returns {string[]} a subset of `comments|relations|activities|sessions|reports|attachments`
 */
export function detailRefetch(activity) {
  const event = activity?.event ?? "";
  switch (event) {
    case ACTIVITY_EVENT.COMMENT_ADDED:
      return ["comments", "activities"];
    case ACTIVITY_EVENT.RELATION_ADDED:
    case ACTIVITY_EVENT.RELATION_REMOVED:
      return ["relations", "activities"];
    case ACTIVITY_EVENT.SESSION_REGISTERED:
    case ACTIVITY_EVENT.SESSION_CLOSED:
      return ["sessions", "supplements", "activities"];
    case ACTIVITY_EVENT.SUPPLEMENT_REQUESTED:
    case ACTIVITY_EVENT.SUPPLEMENT_RECEIPT:
      return ["supplements", "activities"];
    case ACTIVITY_EVENT.REPORT_WRITTEN:
      return ["reports", "activities"];
    case ACTIVITY_EVENT.TASK_DELIVERED:
    case ACTIVITY_EVENT.REPORT_WAIVED:
      return ["reports", "activities"];
    case ACTIVITY_EVENT.ATTACHMENT_ADDED:
    case ACTIVITY_EVENT.ATTACHMENT_UPDATED:
    case ACTIVITY_EVENT.ATTACHMENT_REMOVED:
      return ["attachments", "activities"];
    case ACTIVITY_EVENT.PROGRESS:
      return ["activities"];
    case ACTIVITY_EVENT.EPIC_AUTO_START:
      return ["relations", "activities"];
    default:
      // task_created/updated/claimed/moved/archived and any unknown event: the
      // card refresh (`refreshTask`) already reread the task for both the board
      // and the open drawer, so the drawer only needs its trail.
      return ["activities"];
  }
}

/** The `?after=` query string for a resync, or `""` when there is no cursor yet. */
export function resyncQuery(cursor) {
  if (cursor === null || cursor === undefined) return "";
  const value = Number(cursor);
  return Number.isFinite(value) ? `?after=${value}` : "";
}

/**
 * The reconnect ladder (T-20261014-213238).
 *
 * A dropped stream is re-opened by the client itself, never by the browser's
 * built-in retry: that retry is a *fixed* interval that repeats forever, which is
 * exactly the storm the card rules out. Ours doubles from `base`, and stops
 * doubling at `max` — so a `taskd` that is down for an hour costs two requests a
 * minute, not two a second, and the board heals by itself when it comes back.
 */
export const RECONNECT_BASE_MS = 1_000;
export const RECONNECT_MAX_MS = 30_000;

/**
 * The delay before reconnect attempt `attempt` (0-based): `base`, doubling, held
 * at `max`. Pure, so the ladder is asserted rather than slept through.
 *
 * @param {number} attempt
 * @param {number} [base]
 * @param {number} [max]
 * @returns {number} milliseconds
 */
export function backoffDelay(attempt, base = RECONNECT_BASE_MS, max = RECONNECT_MAX_MS) {
  const step = Number.isFinite(attempt) && attempt > 0 ? Math.floor(attempt) : 0;
  // Clamped exponent: `2 ** 1024` is `Infinity`, and `Infinity * base` is a
  // delay nothing can honour.
  return Math.min(base * 2 ** Math.min(step, 30), Math.max(base, max));
}

/** The named frame `taskd` sends as it ends the stream on purpose (`src/server/sse.mjs`). */
export const SHUTDOWN_EVENT = "shutdown";
