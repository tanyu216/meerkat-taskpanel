/**
 * The board's closed vocabularies, as the browser needs them.
 *
 * This file is **the** mirror of the domain's definitions (TS-12) — the single
 * named entry in `NAMED_MIRRORS` (`scripts/verify/business-strings.mjs`). `web/`
 * cannot import `src/` — a different build, and only `web/dist` crosses into the
 * runtime image — so the values are declared here and
 * `test/web/enums.drift.test.mjs` holds the two sides together. Add a value on
 * one side and not the other and that test fails.
 *
 * What it mirrors:
 *   * `src/foundation/board-vocabulary.mjs` — the wire literals of every closed
 *     board vocabulary: kinds, comment kinds, blocked reasons, acceptance modes,
 *     session statuses, relation types, acceptance/intake statuses, priorities,
 *     activity events (TP-0524 widened it to these);
 *   * `src/core/domain/enums.mjs` — the enumeration's definition the board reads;
 *   * `src/core/domain/acceptance-mode.mjs` — the card acceptance vocabulary;
 *   * `src/core/domain/evolution.mjs` — the evolution evaluation word;
 *   * `src/foundation/constants.mjs` — the one reserved actor kind;
 *   * `src/foundation/errors.mjs` — the error codes the browser compares.
 *
 * One spelling, one meaning. A word two vocabularies happen to share is still two
 * constants when it means two things (`failed` is a session status here, never a
 * card status — the card vocabulary has none); the do-not-bind list in
 * `docs/agents/string-literals.md` is the semantic guard.
 *
 * Plain ESM with no Vue import, so the drift test can read it in Node.
 */

/** The card statuses, in board order — the seven stages plus the `awaiting` overlay. */
export const STATUS = Object.freeze({
  BACKLOG: "backlog",
  TODO: "todo",
  IN_PROGRESS: "in_progress",
  IN_REVIEW: "in_review",
  BLOCKED: "blocked",
  DONE: "done",
  CANCELED: "canceled",
  AWAITING: "awaiting",
});

/**
 * The canonical statuses: the seven board stages, in board order, plus M1's
 * `awaiting` overlay appended after them.
 *
 * `awaiting` is **not** an eighth column. It is an attention state a card wears
 * while staying on its stage (`in_progress`), so it is deliberately *absent* from
 * `COLUMN_STATUSES` — the board still renders exactly seven columns. The
 * vocabulary is here because the move menu, the i18n labels and the waiting view
 * all need to know the word.
 */
export const STATUSES = Object.freeze(Object.values(STATUS));

/** M1 — running, but parked on a human. */
export const AWAITING = STATUS.AWAITING;

/** The seven *stage* statuses — the board's columns, and `[data-card]`'s `data-status`. */
export const COLUMN_STATUSES = Object.freeze(STATUSES.filter((status) => status !== AWAITING));

/**
 * The finished statuses — the board's per-status order puts them **after**
 * every active card, newest completion first. Mirrors
 * `src/core/domain/status.mjs#TERMINAL_STATUSES`;
 * `test/web/enums.drift.test.mjs` keeps the two in lockstep.
 */
export const TERMINAL_STATUSES = Object.freeze([STATUS.DONE, STATUS.CANCELED]);

/**
 * The statuses the board's supplementary active read asks for (the complement of
 * the terminal pair, derived so a new status joins it automatically). `awaiting`
 * is a non-terminal overlay and belongs on the board's active side.
 */
export const NON_TERMINAL_STATUSES = Object.freeze(
  STATUSES.filter((status) => !TERMINAL_STATUSES.includes(status)),
);

/**
 * The four priorities are declared least → most urgent, as the domain does; the
 * display band for an unset value (`none`) is the browser's own, not a stored
 * priority, so it is not a member here.
 */
export const PRIORITY = Object.freeze({
  LOW: "low",
  MEDIUM: "medium",
  HIGH: "high",
  URGENT: "urgent",
});

/** The five display bands, most urgent first (`none` is the display band for an unset value). */
export const PRIORITIES = Object.freeze([PRIORITY.URGENT, PRIORITY.HIGH, PRIORITY.MEDIUM, PRIORITY.LOW, "none"]);

/** The three values a card stores: `off` — no review; `auto` — a review closes it; `human` — a person. */
export const ACCEPTANCE_MODE = Object.freeze({
  OFF: "off",
  AUTO: "auto",
  HUMAN: "human",
});

/** The three values a card stores. */
export const ACCEPTANCE_MODES = Object.freeze(Object.values(ACCEPTANCE_MODE));

/** The four card kinds (ADR 0014, ADR 0027). */
export const TASK_KIND = Object.freeze({
  TASK: "task",
  EPIC: "epic",
  REVIEW: "review",
  EVOLUTION: "evolution",
});

export const TASK_KINDS = Object.freeze(Object.values(TASK_KIND));

/** Project lifecycle statuses (TP-0852). */
export const PROJECT_STATUS = Object.freeze({
  ACTIVE: "active",
  PAUSED: "paused",
  ARCHIVED: "archived",
});

export const PROJECT_STATUSES = Object.freeze(Object.values(PROJECT_STATUS));

/** The comment kinds the board writes. */
export const COMMENT_KIND = Object.freeze({
  DISCUSS: "discuss",
  DECISION: "decision",
  CONFIRM: "confirm",
  CONFIRM_REQUEST: "confirm_request",
  CHANGE: "change",
  NOTE: "note",
  DEFECT: "defect",
  QUESTION: "question",
});

export const COMMENT_KINDS = Object.freeze(Object.values(COMMENT_KIND));

/** Why a card is `blocked` — the categories of docs/sla.md §6.1. */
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

/** An agent session's lifecycle. Not a card status: no card status is `failed`. */
export const SESSION_STATUS = Object.freeze({
  RUNNING: "running",
  CLOSED: "closed",
  FAILED: "failed",
});

export const SESSION_STATUSES = Object.freeze(Object.values(SESSION_STATUS));

/** A relation's type: a parent edge, a blocking edge, or a loose link. */
export const RELATION_TYPE = Object.freeze({
  PARENT: "parent",
  BLOCKS: "blocks",
  RELATED: "related",
});

export const RELATION_TYPES = Object.freeze(Object.values(RELATION_TYPE));

/** One report item's status — the acceptance vocabulary, not the intake one. */
export const ACCEPTANCE_STATUS = Object.freeze({
  MET: "met",
  PARTIAL: "partial",
  NOT_MET: "not_met",
  NOT_APPLICABLE: "not_applicable",
});

export const ACCEPTANCE_STATUSES = Object.freeze(Object.values(ACCEPTANCE_STATUS));

/** An intake request's lifecycle — a human's description waiting for the decision lane. */
export const INTAKE_STATUS = Object.freeze({
  PENDING: "pending",
  CONSUMED: "consumed",
  FAILED: "failed",
});

export const INTAKE_STATUSES = Object.freeze(Object.values(INTAKE_STATUS));

/**
 * Activity event names written to `task_activities` (docs/events.md), in the
 * declaration order the board and the feed read.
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
  TASK_RESUMED: "task_resumed",
  TASK_ARCHIVED: "task_archived",
  REPORT_WRITTEN: "report_written",
  TASK_DELIVERED: "task_delivered",
  REPORT_WAIVED: "report_waived",
  ACCEPTANCE_CHANGED: "acceptance_changed",
  ACCEPTANCE_PRUNED: "acceptance_pruned",
  ACCEPTANCE_OVERRIDE: "acceptance_override",
  EPIC_AUTO_START: "epic_auto_start",
  COMMENT_ADDED: "comment_added",
  RELATION_ADDED: "relation_added",
  RELATION_REMOVED: "relation_removed",
  LABEL_GC: "label_gc",
  SESSION_REGISTERED: "session_registered",
  SESSION_CLOSED: "session_closed",
  PROGRESS: "progress",
  ATTACHMENT_ADDED: "attachment_added",
  ATTACHMENT_UPDATED: "attachment_updated",
  ATTACHMENT_REMOVED: "attachment_removed",
  IMPORT_COMPLETED: "import_completed",
  INTAKE_REQUESTED: "intake_requested",
  INTAKE_CONSUMED: "intake_consumed",
  INTAKE_FAILED: "intake_failed",
  LLM_ROUTING_UPDATED: "llm_routing.updated",
  LLM_ROUTING_BOOTSTRAP_REQUESTED: "llm_routing_bootstrap_requested",
  SUPPLEMENT_REQUESTED: "supplement_requested",
  SUPPLEMENT_RECEIPT: "supplement_receipt",
});

export const ACTIVITY_EVENTS = Object.freeze(Object.values(ACTIVITY_EVENT));

/**
 * The one reserved actor kind (`src/foundation/constants.mjs#HUMAN_KIND`): every
 * other kind is an agent or a platform. **Not** the card acceptance mode
 * `human`, which is a different vocabulary's word.
 */
export const HUMAN_KIND = "human";

/**
 * The error codes the browser compares as values (not the `ERROR_CODES` spec
 * table, whose prose the browser never needs). Every name must remain a real
 * code in `src/foundation/errors.mjs`; the drift test checks each against the
 * domain's `ERROR_CODE`.
 */
export const ERROR_CODE = Object.freeze({
  NOT_FOUND: "NOT_FOUND",
  VALIDATION_FAILED: "VALIDATION_FAILED",
  VERSION_CONFLICT: "VERSION_CONFLICT",
  RELATION_CYCLE: "RELATION_CYCLE",
  ACCEPTANCE_INCOMPLETE: "ACCEPTANCE_INCOMPLETE",
  PROJECT_NOT_ACTIVE: "PROJECT_NOT_ACTIVE",
  ROUTING_RULES_NOT_EMPTY: "ROUTING_RULES_NOT_EMPTY",
  ROUTING_BOOTSTRAP_NOT_FOUND: "ROUTING_BOOTSTRAP_NOT_FOUND",
  NO_INFLIGHT_RUN: "NO_INFLIGHT_RUN",
  SUPPLEMENT_SELF_STEER_FORBIDDEN: "SUPPLEMENT_SELF_STEER_FORBIDDEN",
  SUPPLEMENT_CAP_REACHED: "SUPPLEMENT_CAP_REACHED",
  SUPPLEMENT_UNSUPPORTED: "SUPPLEMENT_UNSUPPORTED",
});

/**
 * A frozen criterion's evaluation word that hands it to the independent reviewer
 * (`src/core/domain/evolution.mjs#EVOLUTION_EVALUATION_REVIEW`). The other
 * evaluation form is a command, which the browser does not render yet.
 */
export const EVOLUTION_EVALUATION_REVIEW = "review";

/** The awaiting categories the core writes, all of them questions to a human. */
export const AWAITING_CATEGORIES = Object.freeze(["E1", "E2", "E3", "E4", "E5"]);

/** 0017 / ADR 0055 — provenance of a platform model catalog row (`agent_kind_models.source`). */
export const LLM_MODEL_SOURCE = Object.freeze({
  CLI_PROBE: "cli_probe",
  CONFIG: "config",
  BUILTIN: "builtin",
  OBSERVED: "observed",
});

export const LLM_MODEL_SOURCES = Object.freeze(Object.values(LLM_MODEL_SOURCE));

/** 0017 / ADR 0055 — loop-capable actor kinds that report models to `agent_kind_models`. */
export const LLM_MODEL_ACTOR_KINDS = Object.freeze(["claude", "codex", "pi", "antigravity"]);

/** 0017 / ADR 0055 — wildcard target platform (`auto`) vs concrete loop actor kinds. */
export const LLM_ROUTING_TARGET_AUTO = "auto";
export const LLM_ROUTING_TARGET_KINDS = Object.freeze([LLM_ROUTING_TARGET_AUTO, ...LLM_MODEL_ACTOR_KINDS]);

/** 0018 / TP-0751 — async one-click LLM routing bootstrap statuses & languages. */
export const LLM_ROUTING_BOOTSTRAP_STATUS = Object.freeze({
  PENDING: "pending",
  COMPLETED: "completed",
  FAILED: "failed",
  CANCELED: "canceled",
});

export const LLM_ROUTING_BOOTSTRAP_STATUSES = Object.freeze(
  Object.values(LLM_ROUTING_BOOTSTRAP_STATUS),
);

export const LLM_ROUTING_BOOTSTRAP_LANG = Object.freeze({
  EN: "en",
  ZH: "zh",
});

export const LLM_ROUTING_BOOTSTRAP_LANGS = Object.freeze(
  Object.values(LLM_ROUTING_BOOTSTRAP_LANG),
);

/** 0019 / BM-12 — per-run supplement delivery receipt statuses & failure reasons. */
export const SUPPLEMENT_STATUS = Object.freeze({
  PENDING: "pending",
  DELIVERED: "delivered",
  RETRYABLE: "retryable",
  FAILED: "failed",
});

export const SUPPLEMENT_STATUSES = Object.freeze(Object.values(SUPPLEMENT_STATUS));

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
