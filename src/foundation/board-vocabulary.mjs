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

/**
 * Project lifecycle status (0021). Only `active` projects allow claiming tasks
 * and entering the candidate pool; `paused` and `archived` refuse claims with
 * `PROJECT_NOT_ACTIVE` while leaving all other operations untouched.
 */
export const PROJECT_STATUS = Object.freeze({
  ACTIVE: "active",
  PAUSED: "paused",
  ARCHIVED: "archived",
});

export const PROJECT_STATUSES = Object.freeze(Object.values(PROJECT_STATUS));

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
  WORKER_NO_DELIVERY: "worker_no_delivery",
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
 * Agent session lifecycle. A session is `running` while its turn is live, `closed` when
 * the turn finished, `failed` when the loop gave up on it.
 */
export const SESSION_STATUS = Object.freeze({
  RUNNING: "running",
  CLOSED: "closed",
  FAILED: "failed",
});

export const SESSION_STATUSES = Object.freeze(Object.values(SESSION_STATUS));

/**
 * TP-0611 — the settle analytics' turn outcome vocabulary written into
 * `agent_sessions.meta_json` at settlement close (`closeAnalyticsMeta`). One
 * close per turn settlement names exactly one: a delivered turn, a failed one,
 * or a claim-cycle exit (the row's `status` stays `closed` for an interrupt —
 * TP-0480 — the outcome is the turn's story, the status the row's).
 *
 * Cross-layer foundation vocabulary (shared by the orchestrator writer and the
 * P2 aggregation reader), deliberately distinct from `SESSION_STATUS` and
 * `QUEUE_STATUS`/`LEDGER_STATUS`: `failed` shares a spelling with
 * `SESSION_STATUS.FAILED`, while `completed` and `interrupted` stay
 * foundation-only so registering this vocabulary never widens the domain
 * `business-strings` sweep.
 */
export const TURN_OUTCOME = Object.freeze({
  COMPLETED: "completed",
  FAILED: "failed",
  INTERRUPTED: "interrupted",
});

export const TURN_OUTCOMES = Object.freeze(Object.values(TURN_OUTCOME));

/**
 * The two roles a card names an actor for (§4.4 / 0019). Since 0019 there is one actor
 * table: `assignee` and `reporter` are the **columns** a task fills, not separate
 * dictionaries, so this vocabulary names the role, not an actor.
 */
export const DICTIONARY_KIND = Object.freeze({
  ASSIGNEE: "assignee",
  REPORTER: "reporter",
});

export const DICTIONARY_KINDS = Object.freeze(Object.values(DICTIONARY_KIND));

/**
 * Evidence anchor kinds (§4.5). The order is the **strength order**: `report.mjs`'s
 * `representativeAnchor` reads it to pick the one anchor a rollup line stands on, so a
 * new kind is placed where it belongs, never appended.
 */
export const EVIDENCE_KIND = Object.freeze({
  COMMIT: "commit",
  PATH: "path",
  COMMAND: "command",
  COVERAGE: "coverage",
});

export const EVIDENCE_KINDS = Object.freeze(Object.values(EVIDENCE_KIND));

/** How a piece of content reached a card: written inline or uploaded and attached. */
export const ATTACHMENT_KIND = Object.freeze({
  INLINE: "inline",
  ATTACHMENT: "attachment",
});

export const ATTACHMENT_KINDS = Object.freeze(Object.values(ATTACHMENT_KIND));

/** Per-acceptance-item status inside a report (§4.5). */
export const ACCEPTANCE_STATUS = Object.freeze({
  MET: "met",
  PARTIAL: "partial",
  NOT_MET: "not_met",
  NOT_APPLICABLE: "not_applicable",
});

export const ACCEPTANCE_STATUSES = Object.freeze(Object.values(ACCEPTANCE_STATUS));

/**
 * Why a card needed a human (M1 · design §2.1). The whole vocabulary is `E1..E5`;
 * entering `awaiting` must carry one, and the payload the human reads is the triggering
 * comment — these codes name the category, they are not the question.
 */
export const AWAITING_REASON = Object.freeze({
  E1: "E1",
  E2: "E2",
  E3: "E3",
  E4: "E4",
  E5: "E5",
});

export const AWAITING_REASONS = Object.freeze(Object.values(AWAITING_REASON));

/** Task priorities, least → most urgent. */
export const PRIORITY = Object.freeze({
  LOW: "low",
  MEDIUM: "medium",
  HIGH: "high",
  URGENT: "urgent",
});

export const PRIORITIES = Object.freeze(Object.values(PRIORITY));

/** Relation types. */
export const RELATION_TYPE = Object.freeze({
  PARENT: "parent",
  BLOCKS: "blocks",
  RELATED: "related",
});

export const RELATION_TYPES = Object.freeze(Object.values(RELATION_TYPE));

/**
 * The landing-resolution ladder: the assignee resolves its own conflict, the Worker role
 * is the fallback, and a human is the last resort. Distinct from `DICTIONARY_KIND.ASSIGNEE`
 * (a card column) and from the role-lane `worker`: same spellings, different meanings.
 */
export const LANDING_TIER = Object.freeze({
  ASSIGNEE: "assignee",
  WORKER: "worker",
  HUMAN: "human",
});

export const LANDING_TIERS = Object.freeze(Object.values(LANDING_TIER));

/**
 * The two **role lanes**: the line a card's dispatch runs in. `worker` here is a lane,
 * not `LANDING_TIER.WORKER` (where a conflicted landing falls back to the Worker role);
 * the same spelling, another meaning — docs/agents/string-literals.md, do-not-bind.
 */
export const ROLE_LANE = Object.freeze({
  WORKER: "worker",
  REVIEWER: "reviewer",
});

export const ROLE_LANES = Object.freeze(Object.values(ROLE_LANE));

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
  // 0017 — LLM routing rules or per-platform model catalog snapshot updated (ADR 0055).
  LLM_ROUTING_UPDATED: "llm_routing.updated",
  // 0018 — one-click LLM routing bootstrap requested from an empty rule table (TP-0751).
  LLM_ROUTING_BOOTSTRAP_REQUESTED: "llm_routing_bootstrap_requested",
  // 0019 — run steering (BM-12): mid-run guidance persisted & per-run delivery receipt recorded.
  SUPPLEMENT_REQUESTED: "supplement_requested",
  SUPPLEMENT_RECEIPT: "supplement_receipt",
});

export const ACTIVITY_EVENTS = Object.freeze(Object.values(ACTIVITY_EVENT));

/**
 * 0017 — provenance of a platform model catalog row (`agent_kind_models.source`, ADR 0055).
 * Foundation-only wire literals so the orchestrator, core, and server share one spelling.
 */
export const LLM_MODEL_SOURCE = Object.freeze({
  CLI_PROBE: "cli_probe",
  CONFIG: "config",
  BUILTIN: "builtin",
  OBSERVED: "observed",
});

export const LLM_MODEL_SOURCES = Object.freeze(Object.values(LLM_MODEL_SOURCE));

/** 0017 — loop-capable actor kinds that report models to `agent_kind_models`. */
export const LLM_MODEL_ACTOR_KINDS = Object.freeze(["claude", "codex", "pi", "antigravity"]);

/** 0017 — target platform wildcard for a routing rule (`llm_routing_rules.target_actor_kind`). */
export const LLM_ROUTING_TARGET_AUTO = "auto";

/** 0017 — allowed `target_actor_kind` values on a routing rule (`auto` or a loop actor kind). */
export const LLM_ROUTING_TARGET_KINDS = Object.freeze([
  LLM_ROUTING_TARGET_AUTO,
  ...LLM_MODEL_ACTOR_KINDS,
]);

/** 0018 — lifecycle status of an async one-click LLM routing bootstrap request (TP-0751). */
export const LLM_ROUTING_BOOTSTRAP_STATUS = Object.freeze({
  PENDING: "pending",
  COMPLETED: "completed",
  FAILED: "failed",
  CANCELED: "canceled",
});

export const LLM_ROUTING_BOOTSTRAP_STATUSES = Object.freeze(
  Object.values(LLM_ROUTING_BOOTSTRAP_STATUS),
);

/** 0018 — supported prompt/output languages for generated routing rules (TP-0751). */
export const LLM_ROUTING_BOOTSTRAP_LANG = Object.freeze({
  EN: "en",
  ZH: "zh",
});

export const LLM_ROUTING_BOOTSTRAP_LANGS = Object.freeze(
  Object.values(LLM_ROUTING_BOOTSTRAP_LANG),
);

/** 0019 — per-run supplement delivery receipt status (BM-12 / ADR 0056). */
export const SUPPLEMENT_STATUS = Object.freeze({
  PENDING: "pending",
  DELIVERED: "delivered",
  RETRYABLE: "retryable",
  FAILED: "failed",
});

export const SUPPLEMENT_STATUSES = Object.freeze(Object.values(SUPPLEMENT_STATUS));

/** 0019 — structured failure/retry reason for a run supplement receipt (BM-12 / ADR 0056). */
export const SUPPLEMENT_FAILURE_REASON = Object.freeze({
  CAPABILITY_UNSUPPORTED: "capability_unsupported",
  RUN_ENDED: "run_ended",
  STALE_DISPATCH: "stale_dispatch",
  TURN_NOT_READY: "turn_not_ready",
  SESSION_CLOSED: "session_closed",
  TIMEOUT: "timeout",
  TRANSPORT_ERROR: "transport_error",
  REJECTED_BY_RUNTIME: "rejected_by_runtime",
});

export const SUPPLEMENT_FAILURE_REASONS = Object.freeze(Object.values(SUPPLEMENT_FAILURE_REASON));

/** 0019 — allowed `author_kind` values on `run_supplements` (never any agent platform). */
export const SUPPLEMENT_AUTHOR_KIND = Object.freeze({
  HUMAN: "human",
  SYSTEM: "system",
});

export const SUPPLEMENT_AUTHOR_KINDS = Object.freeze(Object.values(SUPPLEMENT_AUTHOR_KIND));

/** Allowed values for `issue heartbeat --waiting <yes|no>` (TP-0862). */
export const HEARTBEAT_WAITING_VALUES = Object.freeze(["yes", "no"]);
