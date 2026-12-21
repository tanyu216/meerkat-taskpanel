/**
 * Enumerations — the single source of truth for every closed value set in the
 * domain, and the JS side of the SQL `CHECK (... IN (...))` parity contract.
 *
 * Cardinal rule: the card's statuses are canonical. The external ACL's old
 * words `ready`/`failed` are gone — neither stored nor accepted on any surface.
 *
 * This module is pure: no `node:` specifiers.
 */

// 0002 rebuilds the card table and drops the project-level acceptance column;
// the surviving CHECK is the card's three-word vocabulary below.
// `acceptance-mode.mjs` is pure and imports nothing from here.
import { CARD_ACCEPTANCE_MODES } from "./acceptance-mode.mjs";
// The wire literal of every closed board vocabulary lives in
// `foundation/board-vocabulary.mjs` (the layer the orchestrator may import). This
// module is still the enumeration's definition: it re-exports those constants and
// owns the accessor objects, so the value, its order and its unknown-value policy
// keep one home here while the literal is written once in foundation.
// `HUMAN_KIND` below already follows the same split.
//
// The card **statuses** are the one closed vocabulary whose literal lives in
// `foundation/constants.mjs` instead (TS-11, TP-0491): the foundation terminal-set
// readers (`card-brief`, `sla-patrol`, `evolution-facts`) consume them too, and
// TS-11 names that module as the home of a shared literal. This module is still
// the status enumeration's definition (TS-12) — it composes `STATUSES`/`STATUS`
// from the constants and keeps the board order and accessor keys.
import {
  ACCEPTANCE_STATUSES,
  ACTIVITY_EVENT,
  ACTIVITY_EVENTS,
  ATTACHMENT_KINDS,
  AWAITING_REASON,
  AWAITING_REASONS,
  BLOCKED_REASON,
  BLOCKED_REASONS,
  COMMENT_KIND,
  COMMENT_KINDS,
  DICTIONARY_KINDS,
  EVIDENCE_KINDS,
  INTAKE_STATUS,
  INTAKE_STATUSES,
  LANDING_TIER,
  LANDING_TIERS,
  PRIORITIES,
  PRIORITY,
  PROJECT_STATUS,
  PROJECT_STATUSES,
  RELATION_TYPE,
  RELATION_TYPES,
  SESSION_STATUSES,
  TASK_KIND,
  TASK_KINDS,
} from "../../foundation/board-vocabulary.mjs";
import {
  STATUS_AWAITING,
  STATUS_BACKLOG,
  STATUS_BLOCKED,
  STATUS_CANCELED,
  STATUS_DONE,
  STATUS_IN_PROGRESS,
  STATUS_IN_REVIEW,
  STATUS_TODO,
} from "../../foundation/constants.mjs";

/**
 * Canonical task statuses (F2 — the card's seven stage statuses, plus M1's
 * first-class `awaiting` overlay).
 *
 * The **first seven are the board's stage statuses, in board order** — they are
 * the column set, and `test/web/blocks.contract.mjs` freezes them as
 * `DOMAINS.STATUS`. `awaiting` (M1) is deliberately appended *after* them: it is
 * an **attention/overlay** state, not an eighth stage, so it must not appear as
 * an eighth column. A card that enters `awaiting` stays on its stage visually
 * (it is listed under `in_progress`); only the state machine and the human
 * payload read the word "awaiting".
 */
export const STATUSES = Object.freeze([
  STATUS_BACKLOG,
  STATUS_TODO,
  STATUS_IN_PROGRESS,
  STATUS_IN_REVIEW,
  STATUS_BLOCKED,
  STATUS_DONE,
  STATUS_CANCELED,
  STATUS_AWAITING,
]);

/**
 * Named access to the canonical statuses.
 *
 * The wire literals are the `STATUS_*` constants in `foundation/constants.mjs`
 * (TS-11); this object is the enumeration's named access (TS-12).
 */
export const STATUS = Object.freeze({
  BACKLOG: STATUS_BACKLOG,
  TODO: STATUS_TODO,
  IN_PROGRESS: STATUS_IN_PROGRESS,
  IN_REVIEW: STATUS_IN_REVIEW,
  BLOCKED: STATUS_BLOCKED,
  DONE: STATUS_DONE,
  CANCELED: STATUS_CANCELED,
  AWAITING: STATUS_AWAITING,
});

/**
 * Why a card needed a human (M1 · design §2.1). An **enumeration, never free
 * text** — `E1..E5` is the whole vocabulary:
 *
 *   E1 business strategy / scope · E2 acceptance-baseline change · E3 design/aesthetic
 *   direction · E4 security/data safety · E5 technical architecture and the implementation
 *   approach.
 *
 * Entering `awaiting` must carry one of these (`awaiting_reason` on the task);
 * the *payload* the human reads is still the triggering human comment — these
 * codes name the category, they are not the question.
 *
 * The wire literals live in `foundation/board-vocabulary.mjs` (the layer the
 * orchestrator may import); this module remains the enumeration's definition.
 */
export { AWAITING_REASON, AWAITING_REASONS }; // the wire literal lives in foundation

/**
 * Why a card is `blocked` — an enumeration, never free text. The value names
 * **who or what the block is waiting for**, which is the one thing `blocked_at`
 * (a timestamp) cannot say; it is not a severity and not an explanation, because
 * those are read from the comment trail.
 *
 * The vocabulary is `docs/sla.md` §6.1's, which both the board
 * and the two inspection mechanisms share — the board must not invent its own
 * spelling for a value the inspectors switch on:
 *
 *   * `clarify`        — the leader owes an answer to an ambiguous requirement;
 *   * `decision`       — a decision fork / gate sign-off is outstanding;
 *   * `dependency`     — a predecessor card or upstream artifact has not landed;
 *   * `out_of_bounds`  — handed back: the card is outside the worker's duties;
 *   * `defect`         — waiting on the defect loop;
 *   * `external`       — waiting on something outside the team (third-party
 *                        service, an operator input, a host resource);
 *   * `resource`       — waiting on capacity (host / model / concurrency);
 *   * `unknown`        — present, but not classified. This is a value a writer
 *                        may choose deliberately; it is **not** how an absent
 *                        reason is spelled (absence is NULL — see below).
 *
 * **Absent is a first-class state and is not a member of this list.** A card
 * blocked without a reason stays legal: the column is NULL, and a reader treats
 * it exactly as it treats `clarify` — absence never silences the block. `unknown`
 * exists so a writer can say "there is a block and I cannot classify it", which
 * is a different statement from saying nothing at all.
 *
 * The matching `CHECK` is added by 0016 by `ALTER TABLE … ADD COLUMN`, which the
 * SQL-parity reader does not see (it reads `CREATE TABLE` bodies), so
 * `tasks.blocked_reason` is deliberately **absent from `SQL_ENUM_SETS` below** —
 * declaring it there would report "declared in JS but no CHECK in SQL".
 * `test/contract/md-blocked-reason.test.mjs` closes that gap from the other side:
 * it reads 0016's text and asserts its literals are these, in this order.
 */
export { BLOCKED_REASON, BLOCKED_REASONS }; // the wire literal lives in foundation

/**
 * Task priorities, least → most urgent. The wire literals live in
 * `foundation/board-vocabulary.mjs`; this module keeps the enumeration's home.
 */
export { PRIORITIES, PRIORITY }; // the wire literal lives in foundation

/** Project lifecycle status (0021). The wire literals live in `foundation/board-vocabulary.mjs`. */
export { PROJECT_STATUS, PROJECT_STATUSES }; // the wire literal lives in foundation

/**
 * Task kinds (ADR 0014, ADR 0027). `review` is the card *type*; the immutable
 * marker `review_of_id` / `review_round` remains its identity, and the database
 * CHECK `(kind='review') = (review_of_id IS NOT NULL)` keeps the two in
 * lockstep. A container kind (`epic`, `evolution`) may be a parent (see
 * `domain/relation.mjs`); `epic` is withheld from the automatic candidate read
 * (`domain/claim.mjs#AUTO_CLAIM_EXCLUDED_KINDS`), and the evolution's claim and
 * route skip lands with the container-behaviour card. A review is a claimable
 * unit.
 *
 * ADR 0027 adds the fourth kind: `evolution` is a self-iterating container
 * carrying a goal, frozen criteria, their evaluation and a safety cap. It is
 * created through `issue create --kind evolution` only — an update never moves
 * a card into or out of it (`UPDATABLE_KINDS`).
 *
 * 0038 retired `deploy` from the card model. Whether a card belongs to a
 * release line — and what confirming that means — is the loop's own decision;
 * a card that needs an independent gate says so with `acceptance_mode: auto`.
 */
export { TASK_KIND, TASK_KINDS }; // the wire literal lives in foundation

/**
 * What a caller may store as a kind **without a review marker**. `review` is
 * absent: a review card is created by passing `review_of`, which resolves the
 * marker and forces `kind='review'`. A markerless `kind='review'` is a
 * `VALIDATION_FAILED`, and a marker without the review kind is refused by the
 * database CHECK.
 */
export const CREATABLE_KINDS = Object.freeze(["task", "epic", "evolution"]);

/**
 * What `issue update --kind` may move between. `review` is create-only (its
 * marker is the identity), and `evolution` is create-only (ADR 0027 — the kind
 * is immutable, so a card can neither be promoted into nor demoted out of it).
 * The two vocabularies are deliberately separate: widening creation must not
 * widen the patch surface.
 */
export const UPDATABLE_KINDS = Object.freeze(["task", "epic"]);

/**
 * Named access to the kinds. Callers that mean "the grouping card" say
 * `TASK_KIND.EPIC` rather than indexing `TASK_KINDS` positionally, so adding a
 * kind cannot silently move a rule onto a different one.
 */

/**
 * The container kinds (ADR 0027): a card that aggregates work instead of
 * executing it. `epic` aggregates children it already has; `evolution` plans
 * its next increment from an evaluation. Both are non-claimable, may parent
 * cards, and share the `todo → in_review` delivery overlay.
 *
 * One predicate, so every container branch (state machine now; claim, rollup,
 * review dispatch and the scan skips in the container card) reads one fact.
 *
 * @param {unknown} kind a stored kind
 * @returns {boolean}
 */
export function isContainerKind(kind) {
  return kind === TASK_KIND.EPIC || kind === TASK_KIND.EVOLUTION;
}

/** Relation types. The wire literals live in `foundation/board-vocabulary.mjs`. */
export { RELATION_TYPE, RELATION_TYPES }; // the wire literal lives in foundation

/** Comment kinds (§4.4 / card A4). */
export { COMMENT_KIND, COMMENT_KINDS }; // the wire literal lives in foundation
// `confirm_request` is a *request*, not a decision: it opens a confirmation gate
// (`docs/sla.md` §11) and is deliberately absent from DECISION_KINDS.
// `question` is the `awaiting` payload; any human comment answers it. `decision` /
// `confirm` / `change` (DECISION_KINDS) are the I5 record, not the resume gate — asking is
// not deciding.

/**
 * **There is no actor-kind vocabulary.** An actor's kind is `human`, or the
 * platform an agent runs on (`claude`, `codex`, `pi`, …), or
 * whatever an actor kind calls itself — and `0018` already dropped the enumeration from
 * `comments.author_kind` and `task_reports.author_kind` for exactly that reason.
 *
 * What stood here instead was `ACTOR_KINDS = ["agent", "human", "system"]`, and
 * `DICT_KINDS = ["agent", "human"]` — a closed list re-imposed **in the app
 * layer** on top of the open column. That is not "being stricter than the
 * schema is safe"; it is a second answer to a question the schema had already
 * stopped asking, and it had two consequences worth naming:
 *
 *   * **A platform was unrepresentable.** `--actor-kind claude` was refused by
 *     the dictionary and rewritten to `human` at the server, so the board could
 *     not record *which* agent did the work — the one thing the kind is for.
 *   * **`agent` was not a kind either.** It is a *category* — "not the human" —
 *     and every decision the board makes from a kind is `kind === HUMAN_KIND`.
 *     A three-valued list therefore carried one bit and two ways to spell the
 *     other one.
 *
 * The one value with meaning is `HUMAN_KIND`. Everything else is an agent.
 */
export { HUMAN_KIND } from "../../foundation/constants.mjs";

/**
 * Is this usable as an actor kind? Anything non-blank.
 *
 * The app layer enforces this where the schema cannot: the column is
 * `TEXT NOT NULL`, which permits `""`, and an empty kind would read as neither
 * human nor any platform.
 *
 * @param {unknown} value
 */
export function isActorKind(value) {
  return typeof value === "string" && value.trim() !== "";
}

/** Dictionary roles that grow from usage (§4.4). The literal lives in foundation. */
export { DICTIONARY_KINDS }; // the wire literal lives in foundation

/** Per-acceptance-item status inside a report (§4.5). */
export { ACCEPTANCE_STATUSES }; // the wire literal lives in foundation

/**
 * Evidence anchor kinds (§4.5 — bounded, structured only). The order is the
 * strength order: `report.mjs`'s `representativeAnchor` reads it to pick the one
 * anchor a rollup line stands on, so a new kind must be placed where it belongs,
 * not appended. The literal lives in `foundation/board-vocabulary.mjs`.
 */
export { EVIDENCE_KINDS }; // the wire literal lives in foundation

/** Attachment kinds. */
export { ATTACHMENT_KINDS }; // the wire literal lives in foundation

/**
 * `task_reports.is_rollup` (0033) — a 0/1 storage marker, not a word set. 0035
 * declares it in a `CREATE TABLE` body (the rebuild), so the SQL-parity reader
 * sees it; this is the JS side of that CHECK.
 */
export const REPORT_ROLLUP_MARKERS = Object.freeze([0, 1]);

/** 0/1 integer storage flags (`agent_kind_models.is_default|available`, `llm_routing_rules.enabled`). */
export const BOOLEAN_FLAG_MARKERS = Object.freeze([0, 1]);

/** Agent session lifecycle. The wire literals live in `foundation/board-vocabulary.mjs`. */
export { SESSION_STATUSES }; // the wire literal lives in foundation

/**
 * The landing-resolution ladder — assignee → Worker role → human. A resolution card's
 * `meta.landing_resolution_tier` carries one of these. It is **not** a card column
 * (`DICTIONARY_KIND.ASSIGNEE`) and **not** the role lane `worker`; the same spellings
 * mean different things (docs/agents/string-literals.md, do-not-bind).
 */
export { LANDING_TIER, LANDING_TIERS }; // the wire literal lives in foundation

/**
 * An intake request's lifecycle (0007). `pending` is a human's description
 * waiting for the decision lane; `consumed` means cards were filed and their
 * refs recorded; `failed` means the lane could not turn it into work and said
 * why. There is no reopen: a rejected description is resubmitted.
 */
export { INTAKE_STATUS, INTAKE_STATUSES }; // the wire literal lives in foundation

/**
 * Activity event names written to `task_activities`.
 *
 * The ordered list and its one literal per event live in
 * `foundation/board-vocabulary.mjs`; this module re-exports them so the
 * enumeration keeps its home here and the orchestrator can import the names.
 */
export { ACTIVITY_EVENT, ACTIVITY_EVENTS };

export const HISTORICAL_ACTIVITY_EVENTS = Object.freeze([
  ACTIVITY_EVENT.PROGRESS,
  ACTIVITY_EVENT.IMPORT_COMPLETED,
]);

/**
 * `table.column` → allowed literals, as checked by the migration SQL. The
 * SQL-parity contract test compares this against the `CHECK (... IN (...))`
 * clauses it parses out of `migrations/*.sql`, both directions.
 *
 * **Two actor-kind columns are deliberately absent.** `0018` drops the
 * enumeration from `comments.author_kind` and `task_reports.author_kind`: an
 * actor's kind is an opaque string whose only reserved value is `human`, so
 * there is no literal list left for this table to declare. The app layer is
 * still free to validate a narrower set on its own write paths (`ACTOR_KINDS`
 * below), and being stricter than the schema is safe; what must not linger is a
 * *declaration* here, which the parity test would read as "declared in JS but no
 * CHECK in SQL". The baseline declares every CHECK in its `CREATE TABLE` bodies,
 * so the reader sees them all; `BLOCKED_REASONS` and the acceptance vocabularies
 * own the literals.
 */
export const SQL_ENUM_SETS = Object.freeze({
  "projects.status": PROJECT_STATUSES,
  "tasks.status": STATUSES,
  "tasks.awaiting_reason": AWAITING_REASONS,
  "tasks.priority": PRIORITIES,
  "tasks.kind": TASK_KINDS,
  "tasks.blocked_reason": BLOCKED_REASONS,
  "tasks.acceptance_mode": CARD_ACCEPTANCE_MODES,
  "task_relations.relation_type": RELATION_TYPES,
  "comments.kind": COMMENT_KINDS,
  "attachments.kind": ATTACHMENT_KINDS,
  "agent_sessions.status": SESSION_STATUSES,
  "task_reports.is_rollup": REPORT_ROLLUP_MARKERS,
  "intake_requests.status": INTAKE_STATUSES,
  "agent_kind_models.is_default": BOOLEAN_FLAG_MARKERS,
  "agent_kind_models.available": BOOLEAN_FLAG_MARKERS,
  "llm_routing_rules.enabled": BOOLEAN_FLAG_MARKERS,
});
