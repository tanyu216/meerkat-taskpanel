/**
 * The board's closed wire vocabularies, in `foundation`, so **every** layer can name them.
 *
 * `src/core/domain/enums.mjs` remains the closed enumeration's *definition* (membership,
 * order, unknown-value policy — TS-12). What lives here is the wire **literal**: the one
 * place each value is spelled. Core derives its arrays from these objects, and the
 * orchestrator — which may import only `src/foundation/**` — names the same constants
 * instead of re-spelling the word.
 *
 * One value, one meaning. A word that two vocabularies happen to share is declared by each
 * vocabulary that means it (`BLOCKED_REASON.EXTERNAL` is not `CONTROL_MODE.EXTERNAL`, which
 * lives in `loop-state.mjs`); nothing here is a convenience alias across meanings.
 *
 * Each vocabulary is written **once**, as an ordered object. Its array form is derived, so
 * no literal is spelled twice in this module; insertion order is the enumeration's order.
 */

/** Task kinds (ADR 0014, ADR 0027). */
export const TASK_KIND = Object.freeze({
  TASK: "task",
  EPIC: "epic",
  REVIEW: "review",
  EVOLUTION: "evolution",
});

export const TASK_KINDS = Object.freeze(Object.values(TASK_KIND));

/**
 * The label the workflow pass puts on a review card. **Not** `TASK_KIND.REVIEW`: a label
 * is a tagging convention, not the card's kind, and the two are allowed to diverge.
 */
export const REVIEW_CARD_LABEL = "review";

/** Comment kinds (§4.4 / card A4). */
export const COMMENT_KIND = Object.freeze({
  DISCUSS: "discuss",
  DECISION: "decision",
  CONFIRM: "confirm",
  // A *request*, not a decision: it opens a confirmation gate (docs/sla.md §11).
  CONFIRM_REQUEST: "confirm_request",
  CHANGE: "change",
  NOTE: "note",
  DEFECT: "defect",
  // 0034 — a worker's question. The `awaiting` payload is a `question` comment.
  QUESTION: "question",
});

export const COMMENT_KINDS = Object.freeze(Object.values(COMMENT_KIND));

/**
 * Why a card is `blocked` — the vocabulary of docs/sla.md §6.1. Absent is a first-class
 * state and is **not** a member: the column is NULL, and a reader treats it as `clarify`.
 * `unknown` exists so a writer can say "there is a block and I cannot classify it".
 */
export const BLOCKED_REASON = Object.freeze({
  CLARIFY: "clarify",
  DECISION: "decision",
  DEPENDENCY: "dependency",
  OUT_OF_BOUNDS: "out_of_bounds",
  DEFECT: "defect",
  EXTERNAL: "external",
  RESOURCE: "resource",
  UNKNOWN: "unknown",
});

export const BLOCKED_REASONS = Object.freeze(Object.values(BLOCKED_REASON));

/**
 * The acceptance vocabulary (post-0002). `off` — no review; `auto` — an independent review
 * must APPROVE first (the fallback); `human` — a review runs, only a human closes.
 */
export const ACCEPTANCE_MODE = Object.freeze({
  OFF: "off",
  AUTO: "auto",
  HUMAN: "human",
});

export const CARD_ACCEPTANCE_MODES = Object.freeze(Object.values(ACCEPTANCE_MODE));

/**
 * An intake request's lifecycle (migration 0007): a human's description waiting for the
 * decision lane, the cards it produced, or why it could not be turned into work.
 */
export const INTAKE_STATUS = Object.freeze({
  PENDING: "pending",
  CONSUMED: "consumed",
  FAILED: "failed",
});

export const INTAKE_STATUSES = Object.freeze(Object.values(INTAKE_STATUS));

/**
 * Activity event names written to `task_activities` (docs/events.md).
 *
 * The order is the declaration order the board, the loop's subscribers and the docs table
 * read; body comments record the migrations that introduced each row, as they did in
 * `enums.mjs`. `HISTORICAL_ACTIVITY_EVENTS` (in enums) is the subset whose writer is gone.
 */
export const ACTIVITY_EVENT = Object.freeze({
  PROJECT_CREATED: "project_created",
  PROJECT_UPDATED: "project_updated",
  TASK_CREATED: "task_created",
  TASK_UPDATED: "task_updated",
  TASK_CLAIMED: "task_claimed",
  TASK_HEARTBEAT: "task_heartbeat",
  TASK_MOVED: "task_moved",
  TASK_REOPENED: "task_reopened",
  // 0034 — a human comment answered an `awaiting` question and the board moved the card
  // back to `todo` in the same transaction.
  TASK_RESUMED: "task_resumed",
  TASK_ARCHIVED: "task_archived",
  REPORT_WRITTEN: "report_written",
  TASK_DELIVERED: "task_delivered",
  REPORT_WAIVED: "report_waived",
  // 0032 — the frozen acceptance baseline: a successful append, and the audited prune.
  ACCEPTANCE_CHANGED: "acceptance_changed",
  ACCEPTANCE_PRUNED: "acceptance_pruned",
  // A card's acceptance mode was changed after creation.
  ACCEPTANCE_OVERRIDE: "acceptance_override",
  // The container's own start: a child entered the work and the board moved the container
  // `todo → in_progress` (an automated move, never a claim). Frozen for the append-only log.
  EPIC_AUTO_START: "epic_auto_start",
  COMMENT_ADDED: "comment_added",
  RELATION_ADDED: "relation_added",
  RELATION_REMOVED: "relation_removed",
  // The label GC's own audit row (§4.4: soft-delete + `task_activities`).
  LABEL_GC: "label_gc",
  SESSION_REGISTERED: "session_registered",
  SESSION_CLOSED: "session_closed",
  // Historical — the markdown importer wrote it; kept so old rows stay readable.
  PROGRESS: "progress",
  // The attachment commands write their own rows.
  ATTACHMENT_ADDED: "attachment_added",
  ATTACHMENT_UPDATED: "attachment_updated",
  ATTACHMENT_REMOVED: "attachment_removed",
  // One row at the end of a whole-directory import.
  IMPORT_COMPLETED: "import_completed",
  // 0007 — a human's free-text work request, and its two terminal decisions.
  INTAKE_REQUESTED: "intake_requested",
  INTAKE_CONSUMED: "intake_consumed",
  INTAKE_FAILED: "intake_failed",
});

export const ACTIVITY_EVENTS = Object.freeze(Object.values(ACTIVITY_EVENT));
