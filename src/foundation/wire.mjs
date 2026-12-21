/**
 * The wire vocabulary — core DTOs (camelCase) projected to the `--json` shape
 * (snake_case), exactly once (§F-C1).
 *
 * The card and the board wire both speak snake_case (`display_name`,
 * `created_at`, `delivery_round`), so the projection happens at the boundary and
 * nowhere else. It lives in `foundation` because *both* surfaces need it: the server
 * to build a response, the CLI to render one — and neither may import the other.
 *
 * Pure: no clock, no database. The one thing a projection
 * cannot know by itself is what an id is *called*, so the caller passes a
 * `lookup(kind, id)`; when it is absent the id stands in for its own name, which
 * keeps the projection usable (and testable) without a board.
 */

import { ACCEPTANCE_MODE, ACTIVITY_EVENT, LLM_MODEL_ACTOR_KINDS, PROJECT_STATUS, TASK_KIND } from "./board-vocabulary.mjs";
import { EVOLUTION_MAX_ROUNDS_DEFAULT, EVOLUTION_SLICE_ROUNDS_DEFAULT } from "./constants.mjs";
import { projectPrefix } from "./ids.mjs";
import { reviewIdentityOf } from "./review-identity.mjs";
import { buildDeliveryReceipt } from "./skill-delivery.mjs";
import { slaToWire } from "./sla-config.mjs";
import { stallOf } from "./stall-watch.mjs";

/** Assignee/reporter ids are meaningless on their own; this is what resolves them. */
export const NO_LOOKUP = () => null;

/**
 * One actor reference: the id, the name it resolves to, and **the kind the
 * reference records**.
 *
 * The kind is the caller's, not the registry's, and that is `0023`'s whole
 * result: `actors` is one row per person, so it cannot hold a fact about an act
 * — which platform made *this* claim, wrote *this* comment. The registry is
 * asked only for the name, through the role-less read (`"actor"` names the one
 * table both roles now live in).
 *
 * `null` is a real answer: it means the reference recorded no kind (a claim made
 * before `0023`, or a row the backfill had no actor for). It is deliberately
 * *not* filled in from the registry — that would put the actor's own last-known
 * kind on an act it says nothing about.
 *
 * @param {string|null} id
 * @param {string|null} kind the kind the reference records
 * @param {(kind: string, id: string) => object|null} lookup
 */
function actorRef(id, kind, lookup) {
  if (id === null || id === undefined || id === "") return null;
  const entry = lookup === undefined ? null : lookup("actor", id);
  return {
    id,
    display_name: entry?.displayName ?? id,
    kind: kind ?? null,
  };
}

const COPY_TASK_FIELDS = Object.freeze({
  id: "id",
  identifier: "identifier",
  project_id: "projectId",
  title: "title",
  description: "description",
  status: "status",
  priority: "priority",
  kind: "kind",
  sort_order: "sortOrder",
  assignee_id: "assigneeId",
  // 0023 — the kind each reference was made under. On the wire beside the id, so
  // a reader gets "who, and on what" from the scalar half of the pair too.
  assignee_kind: "assigneeKind",
  reporter_id: "reporterId",
  reporter_kind: "reporterKind",
  agent_session: "agentSession",
  thread_id: "threadId",
  thread_source: "threadSource",
  claimed_by: "claimedBy",
  claimed_kind: "claimedKind",
  claimed_at: "claimedAt",
  heartbeat_at: "heartbeatAt",
  blocked_at: "blockedAt",
  status_changed_at: "statusChangedAt",
  archived_at: "archivedAt",
  source_path: "sourcePath",
  report_latest_id: "reportLatestId",
  delivery_round: "deliveryRound",
  version: "version",
  created_at: "createdAt",
  updated_at: "updatedAt",
  // M1 — the `awaiting` entry category. `null` unless the card is waiting on a
  // human, so a client can read "is there a question, and of what kind" from
  // one field.
  awaiting_reason: "awaitingReason",
  // 0016 — a `blocked` card's class (SLA-inspection contract §7). `null` unless
  // a reason was written, so a client reads "is there a reason, and which" from
  // one field, exactly as it does for `awaiting_reason`.
  blocked_reason: "blockedReason",
  // 0025 — the structural review marker. `review_of_id` is an internal task id;
  // `review_round` is the delivery round the review audits (`null` = written
  // before the field existed, and conservatively covers every round). The
  // board's waiting projection derives "does this review still hold the
  // original open" from these, client-side, so the value is always current
  // even when only the review card's own event arrived.
  review_of_id: "reviewOfId",
  review_round: "reviewRound",
});

/**
 * The two card views: a **collection** answers status and routing (`summary`),
 * an **item** read answers the content too (`full`).
 *
 * One field list, with scope stated beside it — a second list per view is the
 * drift the split exists to prevent. A summary drops the three content-bearing
 * fields (`description`, `acceptance`, `evolution`) and the two meta seeds that
 * copy the acceptance baseline; it gains the two facts a list reader still
 * needs — how many acceptance items the baseline holds, and an evolution's
 * cadence — without carrying the content itself.
 */
const SUMMARY_OMITS = Object.freeze(["description", "acceptance", "evolution"]);
/** The meta keys a summary drops: the acceptance baseline's content seeds. */
const SUMMARY_META_OMITS = Object.freeze(["acceptance", "acceptance_legacy"]);

/** An integer, or the fallback — a brief is a writable bag, never trusted raw. */
function integerOr(value, fallback) {
  const parsed = typeof value === "number" ? value : Number.parseInt(String(value ?? "").trim(), 10);
  return Number.isInteger(parsed) ? parsed : fallback;
}

/** The evolution cadence a summary carries instead of the full brief. */
function evolutionCadenceOf(task) {
  const brief = task.evolution ?? {};
  return {
    max_rounds: integerOr(brief.max_rounds, EVOLUTION_MAX_ROUNDS_DEFAULT),
    slice_rounds: integerOr(brief.slice_rounds, EVOLUTION_SLICE_ROUNDS_DEFAULT),
  };
}

/** The task's meta without the content seeds a summary omits. */
function summaryMetaOf(meta) {
  const source = meta ?? {};
  if (typeof source !== "object" || Array.isArray(source)) return {};
  return Object.fromEntries(
    Object.entries(source).filter(([key]) => !SUMMARY_META_OMITS.includes(key)),
  );
}

/**
 * A task, as the CLI/HTTP surface shows it.
 *
 * @param {object} task a core Task DTO
 * @param {{lookup?: (kind: string, id: string) => object|null, parentId?: string|null, acceptanceReady?: boolean, liveSession?: boolean, childCounts?: {total: number, done: number, canceled: number}|null, reviewTarget?: {id: string, identifier: string, title: string, status: string}|null, view?: "full"|"summary"}} [options]
 *   `view` defaults to `full` (the item read). `summary` is the collection
 *   shape: status and routing only, plus `acceptance_count` and
 *   `evolution_cadence`. `childCounts` and `reviewTarget` are derived facts
 *   both shapes carry.
 */
export function taskToWire(task, options = {}) {
  const lookup = options.lookup ?? NO_LOOKUP;
  const view = options.view === "summary" ? "summary" : "full";
  /** @type {Record<string, unknown>} */
  const out = {};
  for (const [field, source] of Object.entries(COPY_TASK_FIELDS)) {
    out[field] = task[source] === undefined ? null : task[source];
  }
  out.labels = Array.isArray(task.labels) ? task.labels : [];
  out.meta = view === "summary" ? summaryMetaOf(task.meta) : (task.meta ?? {});
  const identity = reviewIdentityOf(task);
  // The readable word for what a card is *for*. ADR 0014 made `review` a stored
  // kind; ADR 0027 adds `evolution`. `role` stays the external discriminant, so
  // a review still reports `review` even when a caller hands over a legacy row
  // that carries only the meta mirror. `?kind=` now filters on the stored kind.
  out.role =
    task.kind === TASK_KIND.REVIEW || identity.isReview
      ? TASK_KIND.REVIEW
      : task.kind === TASK_KIND.EPIC || task.kind === TASK_KIND.EVOLUTION
        ? task.kind
        : TASK_KIND.TASK;
  // ADR 0027 — the evolution brief. Every card carries the field so a reader
  // never has to branch on the kind to know whether the shape exists; a
  // non-evolution card carries `{}`.
  out.evolution = task.evolution ?? {};
  // The readable review target. The reader prefers the structural column; a
  // caller that holds the repository (the HTTP payload) replaces this with the
  // resolved identifier when only the id is stored. `null` for an ordinary card.
  out.review_of = identity.originalRef;
  // The target as a card row, not just a reference. The board pages by status,
  // so the reviewed card is routinely in a column whose page is not loaded; a
  // caller with the repositories resolves it (batched for a page), and the card
  // and drawer can state its title and live status. `null` for an ordinary card
  // or a target whose row is gone.
  const reviewTarget = options.reviewTarget ?? null;
  out.review_target =
    reviewTarget === null
      ? null
      : {
          id: reviewTarget.id ?? null,
          identifier: reviewTarget.identifier ?? null,
          title: reviewTarget.title ?? null,
          status: reviewTarget.status ?? null,
        };
  // The card's direct-child completion, batched by the caller. It is on **both**
  // wire shapes: the board card and the drawer state the same progress line, and
  // a board that pages cannot rely on every child being loaded. `done` and
  // `canceled` stay separate because the epic line closes on both while the
  // generic subtask meter counts `done` only.
  const childCounts = options.childCounts ?? null;
  out.subtask_total = childCounts === null ? 0 : Number(childCounts.total) || 0;
  out.subtask_done = childCounts === null ? 0 : Number(childCounts.done) || 0;
  out.subtask_canceled = childCounts === null ? 0 : Number(childCounts.canceled) || 0;
  // 0032 — the frozen baseline, not `meta.acceptance`. The revision is the
  // optimistic lock a prune sends back.
  out.acceptance = Array.isArray(task.acceptance) ? task.acceptance : [];
  out.acceptance_revision = Number(task.acceptanceRevision ?? 0);
  // 0038/0002 — the single acceptance decision. The card stores a concrete mode.
  out.acceptance_mode = task.acceptanceMode ?? ACCEPTANCE_MODE.AUTO;
  // The board's own answer to "may a person close this now". A projection cannot
  // compute it (it reads review cards, reports and children), so the caller that
  // holds the repositories passes it; the default is the honest "not ready" for
  // a projection with nothing behind it. `core/commands/acceptance.mjs`
  // (`acceptanceReady`) is the one derivation — the same predicate the close
  // gate enforces.
  out.acceptance_ready = options.acceptanceReady === true;
  out.assignee = actorRef(task.assigneeId, task.assigneeKind, lookup);
  out.reporter = actorRef(task.reporterId, task.reporterKind, lookup);
  // `claimed_by` is an actor **id** since 0020 (the execution lock's holder),
  // exactly like `assignee_id`/`reporter_id`. It keeps its scalar field — a
  // client that keys on the id still has one — and gains a companion ref so a
  // consumer can render the holder's name without a second request, the way it
  // already reads `assignee.display_name`. The ref sits *beside* the id: the
  // scalar is not replaced, so nothing that read `claimed_by` breaks. It is
  // named `claimed_by_actor` (not a bare role word like `assignee`) because
  // `claimed_by` already occupies the role word, and the suffix keeps the pair
  // adjacent — same shape as `assignee`/`reporter`, one name apart.
  out.claimed_by_actor = actorRef(task.claimedBy, task.claimedKind, lookup);
  out.report_waiver = waiverOf(task);
  // The parent edge is a relation, not a column, so the caller supplies it (a
  // list read batches the edges; a single read asks `getParent`). `null` means
  // "no parent" — and also "the caller did not ask", which is the same answer
  // for every projection that does not read it.
  out.parent_id = options.parentId ?? null;
  // TP-0260 — the card's session is running *right now*. Derived, never
  // stored: the caller that holds the repositories asks
  // `core/commands/agent-sessions.mjs#liveSessionTaskIds` (a `running` row whose
  // pid is alive and still carries the recorded start token). A projection
  // cannot probe a process, so the default is the honest "not proven live"; a
  // claim or a heartbeat alone is never live.
  out.live_session = options.liveSession === true;
  // TP-0392 — the stall watchdog's active record, projected from the loop's
  // `meta.stall` marker. `null` when the card is making progress (the loop
  // empties the marker on recovery); the drawer shows the reason, the paths and
  // the next action from this one field. Parsing is defensive: a card's `meta`
  // is a writable bag, and a junk value must never break a read.
  out.stall = stallOf(task);
  if (view === "summary") {
    // TP-0475 — the collection shape. The content fields go; the two derived
    // facts a list reader still needs replace them, so a board never has to
    // fetch the item it is only counting.
    for (const field of SUMMARY_OMITS) delete out[field];
    out.acceptance_count = Array.isArray(task.acceptance) ? task.acceptance.length : 0;
    out.evolution_cadence = evolutionCadenceOf(task);
  }
  return out;
}

/** The waiver recorded on the row itself, or `null`. */
export function waiverOf(task) {
  if (task?.reportWaiverRound === null || task?.reportWaiverRound === undefined) return null;
  return {
    round: Number(task.reportWaiverRound),
    reason: task.reportWaiverReason ?? "",
    waived_at: task.reportWaivedAt ?? null,
  };
}

/**
 * Every waiver ever recorded, read from the audit trail — what a reviewer looks
 * at when asking "was this delivered without a report?".
 *
 * @param {object[]} activities rows from `task_activities`
 */
export function waiversFromActivities(activities) {
  return (Array.isArray(activities) ? activities : [])
    .filter((activity) => activity?.event === ACTIVITY_EVENT.REPORT_WAIVED)
    .map((activity) => ({
      round: Number(activity.changes?.round ?? 0),
      reason: String(activity.changes?.reason ?? ""),
      waived_at: activity.createdAt ?? null,
      actor_id: activity.actorId ?? null,
    }));
}

/** @param {object} project a core Project DTO */
export function projectToWire(project) {
  if (project === null || project === undefined) return null;
  return {
    id: project.id,
    name: project.name,
    // C-RAIL-1 §4 R-W1 — the project's **effective prefix**, read-only, served so
    // the sidebar rail can show the same token every card of the project is
    // numbered with (`TD-0001` ⇒ rail chip `TD`). It is the *derived* value, not
    // `meta.prefix` verbatim: a project created before the prefix slot existed is
    // numbered from its id, and the browser cannot reproduce that ((web/ and
    // src/ are two builds with no import between them, C-PREFIX-1 §4). The
    // derivation is `projectPrefix` — the same one the counter reads, so the
    // chip and the identifier cannot disagree (C-RAIL-1 §3.1 M2: one derivation,
    // server-side). It is deliberately **not** in the PATCH declaration
    // (C-RAIL-1 §4 R-W2): a prefix is fixed at creation.
    prefix: projectPrefix(project),
    labels: Array.isArray(project.labels) ? project.labels : [],
    meta: project.meta ?? {},
    readme: project.readme ?? null,
    // The sidebar badge's number (design/BLOCKS.md §Projects): the project's
    // **total** task count, served with the list and independent of the order.
    // `null` when the caller did not supply it — this projection counts nothing
    // itself, so a local `taskctl project` read (no board query behind it)
    // reports "not asked for" rather than a fabricated 0.
    task_count: Number.isInteger(project.taskCount) ? project.taskCount : null,
    status:
      project.status ??
      (project.archivedAt !== null && project.archivedAt !== undefined
        ? PROJECT_STATUS.ARCHIVED
        : PROJECT_STATUS.ACTIVE),
    archived_at: project.archivedAt ?? null,
    created_at: project.createdAt ?? null,
    updated_at: project.updatedAt ?? null,
  };
}

/**
 * @param {object} comment a core Comment DTO
 * @param {{lookup?: (kind: string, id: string) => object|null}} [options]
 *
 * `author_id` is an actor **id** since 0020 (the column is `REFERENCES
 * actors(id)`); `author` is the companion ref that carries the readable
 * `display_name` beside it, so a reader of a comment can name its author without
 * a second request. `author_kind` stays: it is the **append-only column's own
 * record** of the kind the write claimed, which is a different fact from the
 * `actors` row's *current* kind the ref resolves (the dictionary's kind wins on
 * reuse — see `dictionary.mjs#upsert`), so dropping it would lose history.
 */
export function commentToWire(comment, options = {}) {
  if (comment === null || comment === undefined) return null;
  const lookup = options.lookup ?? NO_LOOKUP;
  return {
    id: comment.id,
    task_id: comment.taskId,
    body: comment.body,
    kind: comment.kind,
    author_kind: comment.authorKind,
    author_id: comment.authorId,
    // The comment's own `author_kind` — which platform wrote it — not a role
    // word and not the registry's: a comment is an act, and this is the column
    // that recorded what kind of thing performed it.
    author: actorRef(comment.authorId, comment.authorKind, lookup),
    agent_session: comment.agentSession ?? null,
    refs: comment.refs ?? [],
    version: comment.version,
    created_at: comment.createdAt,
  };
}

/**
 * The §4 alert tuple, projected explicitly so the API contract freezes every
 * field a notification consumer binds to.
 *
 * The engine already builds snake_case tuples; this is the one place that says
 * *which* fields are the public shape (and keeps a future internal rename from
 * silently changing the wire).
 *
 * @param {object|null} alert
 */
export function slaAlertToWire(alert) {
  if (alert === null || alert === undefined) return null;
  return {
    alert_id: alert.alert_id,
    dedup_key: alert.dedup_key,
    card_id: alert.card_id,
    sla_row: alert.sla_row,
    sla_ref: alert.sla_ref,
    severity: alert.severity,
    measure_start_kind: alert.measure_start_kind,
    measure_start_at: alert.measure_start_at,
    measure_start_source: alert.measure_start_source,
    elapsed_working_min: alert.elapsed_working_min,
    elapsed_basis: alert.elapsed_basis,
    threshold_min: alert.threshold_min,
    due_at: alert.due_at,
    action: alert.action,
    target: alert.target,
    notify: alert.notify,
    releasable: alert.releasable,
    releasable_basis: alert.releasable_basis,
    blocked_reason: alert.blocked_reason,
    confidence: alert.confidence,
    mechanism: alert.mechanism,
    mechanism_actor: alert.mechanism_actor,
    first_seen: alert.first_seen,
    last_seen: alert.last_seen,
    observed_by: Array.isArray(alert.observed_by) ? alert.observed_by : [],
    evidence: alert.evidence ?? null,
  };
}

/**
 * The effective SLA configuration, as `GET /api/v1/sla` and
 * `/meta.capabilities.sla` publish it. Only numbers cross the wire.
 *
 * @param {object} config
 */
export function slaConfigToWire(config) {
  return slaToWire(config);
}

/** @param {object} relation a core Relation DTO */
export function relationToWire(relation) {
  if (relation === null || relation === undefined) return null;
  return {
    id: relation.id,
    type: relation.type,
    source: relation.source,
    target: relation.target,
    origin: relation.origin ?? null,
    created_at: relation.createdAt,
  };
}

/**
 * @param {object} attachment a core Attachment DTO
 *
 * `has_content` is deliberately **not** here: whether bytes are stored is a
 * `stat` on the daemon's own filesystem, and a listing that claimed it would be
 * guessing. The download path answers it truthfully on the one request that
 * needs it (a 404 for a row with no bytes — §13's reserved surface).
 */
export function attachmentToWire(attachment) {
  if (attachment === null || attachment === undefined) return null;
  return {
    id: attachment.id,
    task_id: attachment.taskId,
    comment_id: attachment.commentId ?? null,
    filename: attachment.filename,
    content_type: attachment.contentType ?? null,
    size: attachment.size ?? 0,
    kind: attachment.kind,
    created_at: attachment.createdAt,
  };
}

/** @param {object} session a core AgentSession DTO */
/**
 * One session row's telemetry (0013), or `null` when it carries none.
 *
 * The nested object is the session-telemetry plan's §7.1 shape. `tokens` and
 * `duration` always exist inside a non-null object — their members are nullable
 * — so a client reads one stable shape whether the runtime reported a counter
 * or not; a counter that was never reported is `null`, never `0` (`0` is a real
 * value). A row with no telemetry at all (an old row, a manual/human row) is
 * `null`, and the drawer hides the strip.
 *
 * @param {object} session an `agent_sessions` DTO
 */
export function sessionTelemetryToWire(session) {
  const models = Array.isArray(session.models) ? session.models : [];
  const skills = Array.isArray(session.skills) ? session.skills : [];
  const scalars = [
    session.usageSession,
    session.model,
    session.roleSkill,
    session.roleSkillSource,
    session.tokensInput,
    session.tokensOutput,
    session.tokensCacheRead,
    session.tokensCacheWrite,
    session.costUsd,
    session.startedAt,
    session.activeMs,
    session.lastTurnMs,
    session.turns,
    session.tokenSource,
    session.runtimeVersion,
  ];
  if (scalars.every((value) => value === null || value === undefined) && models.length === 0 && skills.length === 0) {
    return null;
  }
  return {
    usage_session: session.usageSession ?? null,
    model: session.model ?? null,
    models,
    role_skill: session.roleSkill ?? null,
    role_skill_source: session.roleSkillSource ?? null,
    skills,
    // TP-0589 · BM-15 — the dispatch receipt: the delivered skill list with its
    // tri-state, derived here from the stored facts so no second projection
    // can drift. `skills[]` entries carry the delivery-time `hash`; a row is
    // `delivered` (hash taken), `not_verified` (observed, no hash) or — for the
    // lane's role skill, which every dispatch expects — `not_delivered` when no
    // observed entry carries its name.
    delivery_receipt: buildDeliveryReceipt(session),
    tokens: {
      input: session.tokensInput ?? null,
      output: session.tokensOutput ?? null,
      cache_read: session.tokensCacheRead ?? null,
      cache_write: session.tokensCacheWrite ?? null,
    },
    cost_usd: session.costUsd ?? null,
    duration: {
      started_at: session.startedAt ?? null,
      active_ms: session.activeMs ?? null,
      last_turn_ms: session.lastTurnMs ?? null,
      turns: session.turns ?? null,
    },
    token_source: session.tokenSource ?? null,
    runtime_version: session.runtimeVersion ?? null,
  };
}

export function sessionToWire(session) {
  if (session === null || session === undefined) return null;
  return {
    id: session.id,
    task_id: session.taskId,
    task_identifier: session.taskIdentifier ?? null,
    task_title: session.taskTitle ?? null,
    seg: session.seg,
    owner: session.owner,
    owner_kind: session.ownerKind,
    session_id: session.sessionId,
    phase: session.phase ?? null,
    pid: session.pid ?? null,
    status: session.status,
    dispatch_gen: Number(session.dispatchGen ?? 1),
    ts: session.ts,
    goal: session.goal ?? "",
    // 0017 / ADR 0055 — dispatch-time routing provenance, strictly separate from
    // runtime-reported `telemetry.model` / `telemetry.models`.
    requested_model: session.requestedModel ?? null,
    routing_rule_id: session.routingRuleId ?? null,
    routing_reason: session.routingReason ?? null,
    // 0036 — opaque host observations (harness, thread id, log path). The board
    // stores and returns them verbatim; it does not interpret the keys.
    meta: session.meta ?? {},
    // TP-0416 — the runtime-reported snapshot (model set, durations, role skill,
    // tokens, evidence). `null` when the row carries none.
    telemetry: sessionTelemetryToWire(session),
  };
}

/** @param {object} model a core agent_kind_models DTO (0017 / ADR 0055) */
export function llmKindModelToWire(model) {
  if (model === null || model === undefined) return null;
  return {
    actor_kind: model.actorKind,
    model_id: model.modelId,
    display_name: model.displayName ?? model.modelId,
    is_default: model.isDefault === true || model.isDefault === 1,
    source: model.source,
    available: model.available === true || model.available === 1,
    updated_at: model.updatedAt ?? null,
  };
}

/** @param {object} rule a core llm_routing_rules DTO (0017 / ADR 0055) */
export function llmRoutingRuleToWire(rule) {
  if (rule === null || rule === undefined) return null;
  return {
    id: rule.id,
    rank: Number(rule.rank),
    enabled: rule.enabled === true || rule.enabled === 1,
    name: rule.name ?? "",
    match_roles: Array.isArray(rule.matchRoles) ? rule.matchRoles : [],
    match_kinds: Array.isArray(rule.matchKinds) ? rule.matchKinds : [],
    match_labels: Array.isArray(rule.matchLabels) ? rule.matchLabels : [],
    condition_prompt: rule.conditionPrompt ?? "",
    target_actor_kind: rule.targetActorKind,
    target_model: rule.targetModel,
    created_at: rule.createdAt ?? null,
    updated_at: rule.updatedAt ?? null,
  };
}

/** @param {object|null|undefined} row a core llm_routing_bootstraps DTO (0018 / TP-0751) */
export function llmRoutingBootstrapToWire(row) {
  if (row === null || row === undefined) return null;
  return {
    id: row.id,
    status: row.status,
    lang: row.lang,
    created_by: row.createdBy,
    created_kind: row.createdKind,
    created_at: row.createdAt,
    settled_at: row.settledAt ?? null,
    settled_by: row.settledBy ?? null,
    settled_by_kind: row.settledByKind ?? null,
    generated_rules: Array.isArray(row.generatedRules)
      ? row.generatedRules.map(llmRoutingRuleToWire)
      : [],
    last_error: row.lastError ?? null,
  };
}

/**
 * Full `GET|PUT /api/v1/llm-routing` snapshot projection (0017 / 0018 / ADR 0055).
 *
 * @param {{rules?: object[], modelsByKind?: Record<string, object[]>, limits?: {max_rules: number, max_condition_chars: number}, bootstrap?: object|null}} snapshot
 */
export function llmRoutingToWire(snapshot) {
  const rawByKind = snapshot?.modelsByKind ?? {};
  /** @type {Record<string, object[]>} */
  const modelsByKind = {};
  for (const kind of LLM_MODEL_ACTOR_KINDS) {
    modelsByKind[kind] = Array.isArray(rawByKind[kind]) ? rawByKind[kind].map(llmKindModelToWire) : [];
  }
  return {
    rules: Array.isArray(snapshot?.rules) ? snapshot.rules.map(llmRoutingRuleToWire) : [],
    models_by_kind: modelsByKind,
    limits: {
      max_rules: Number(snapshot?.limits?.max_rules ?? 64),
      max_condition_chars: Number(snapshot?.limits?.max_condition_chars ?? 1000),
    },
    bootstrap: llmRoutingBootstrapToWire(snapshot?.bootstrap ?? null),
  };
}

/** @param {object} entry an actor dictionary entry */
export function dictionaryEntryToWire(entry) {
  if (entry === null || entry === undefined) return null;
  return {
    id: entry.id,
    kind: entry.kind,
    display_name: entry.displayName,
    normalized_name: entry.normalizedName,
    first_seen_at: entry.firstSeenAt,
    last_seen_at: entry.lastSeenAt,
    use_count: entry.useCount,
  };
}

/**
 * @param {object} activity a core Activity DTO (a `task_activities` row)
 *
 * The audit trail is the raw material both the board's SSE stream (§5.4) and the
 * `GET /tasks/:id/activities` route hand out, so the projection is shared the
 * same way every other DTO's is.
 */
export function activityToWire(activity) {
  if (activity === null || activity === undefined) return null;
  return {
    id: activity.id,
    task_id: activity.taskId ?? null,
    actor_kind: activity.actorKind ?? null,
    actor_id: activity.actorId ?? null,
    event: activity.event,
    changes: activity.changes ?? {},
    revision: activity.revision,
    created_at: activity.createdAt,
  };
}

/** @param {object} request a core intake request DTO */
export function intakeToWire(request) {
  if (request === null || request === undefined) return null;
  return {
    id: request.id,
    project_id: request.projectId,
    text: request.text,
    status: request.status,
    created_by: request.createdBy,
    created_kind: request.createdKind,
    created_at: request.createdAt,
    settled_at: request.settledAt ?? null,
    settled_by: request.settledBy ?? null,
    settled_by_kind: request.settledByKind ?? null,
    created_refs: Array.isArray(request.createdRefs) ? request.createdRefs : [],
    last_error: request.lastError ?? null,
  };
}

/** @param {object} label a core Label DTO */
export function labelToWire(label) {
  if (label === null || label === undefined) return null;
  return {
    id: label.id,
    project_id: label.projectId,
    norm: label.norm,
    display_name: label.displayName,
    color: label.color,
    use_count: label.useCount,
    first_seen_at: label.firstSeenAt,
    last_seen_at: label.lastSeenAt,
    archived_at: label.archivedAt ?? null,
  };
}

/**
 * @param {object} report a core Report DTO
 * @param {{lookup?: (kind: string, id: string) => object|null}} [options]
 *
 * Same attribution shape as a comment: `author_id` is an actor id since 0020,
 * `author` is the companion ref (see `commentToWire` for why `author_kind`
 * stays).
 */
export function reportToWire(report, options = {}) {
  if (report === null || report === undefined) return null;
  const lookup = options.lookup ?? NO_LOOKUP;
  const evidence = report.evidence?.items ?? report.evidence ?? [];
  return {
    id: report.id,
    task_id: report.taskId,
    round: report.round,
    seg: report.seg ?? null,
    session_id: report.sessionId ?? null,
    conclusion: report.conclusion,
    acceptance: report.acceptance ?? [],
    evidence,
    evidence_truncated: report.evidence?.truncated === true || report.truncated === true,
    leftovers: report.leftovers ?? null,
    author_kind: report.authorKind,
    author_id: report.authorId,
    // As with a comment: the report's own `author_kind`.
    author: actorRef(report.authorId, report.authorKind, lookup),
    created_at: report.createdAt,
    // 0033 — an epic's rollup. 0035 removed report provenance entirely, so
    // there is no `origin` to expose or hide: the board records the report, and
    // the consumer judges who wrote it.
    is_rollup: report.isRollup === true,
  };
}

/**
 * @param {object} supplement a core RunSupplement DTO (0019 / BM-12 / ADR 0056)
 * @param {{lookup?: (kind: string, id: string) => object|null}} [options]
 */
export function supplementToWire(supplement, options = {}) {
  if (supplement === null || supplement === undefined) return null;
  const lookup = options.lookup ?? NO_LOOKUP;
  return {
    id: supplement.id,
    task_id: supplement.taskId,
    session_id: supplement.sessionId,
    dispatch_gen: Number(supplement.dispatchGen ?? 1),
    seq: Number(supplement.seq ?? 1),
    idem: supplement.idem ?? null,
    body: supplement.body,
    author_kind: supplement.authorKind,
    author_id: supplement.authorId,
    author: actorRef(supplement.authorId, supplement.authorKind, lookup),
    status: supplement.status,
    attempts: Number(supplement.attempts ?? 0),
    failure_reason: supplement.failureReason ?? null,
    error_detail: supplement.errorDetail ?? null,
    created_at: supplement.createdAt,
    updated_at: supplement.updatedAt,
    delivered_at: supplement.deliveredAt ?? null,
  };
}

/**
 * Active-run projection returned alongside `GET /api/v1/tasks/:ref/supplements`.
 *
 * @param {object|null|undefined} activeRun
 */
export function activeRunToWire(activeRun) {
  if (activeRun === null || activeRun === undefined) return null;
  return {
    session_id: activeRun.sessionId,
    dispatch_gen: Number(activeRun.dispatchGen ?? 1),
    owner: activeRun.owner,
    owner_kind: activeRun.ownerKind,
    seg: activeRun.seg,
    can_supplement: activeRun.canSupplement === null ? null : Boolean(activeRun.canSupplement),
    used: Number(activeRun.used ?? 0),
    limit: Number(activeRun.limit ?? 0),
  };
}

/**
 * A workflow plan, as the wire shows it.
 *
 * The plan is an internal loop protocol, but it crosses HTTP, so it follows the
 * same snake_case convention as every other response. The board produces the
 * plan in the command layer's camelCase; this is the one boundary that renames
 * it. The response body is not frozen by the contract snapshot (the snapshot
 * freezes requests and the listed DTO projections); the casing is still part of
 * the surface a consumer reads.
 *
 * @param {{alerts?: object[], actions?: object[], changes?: object[], summary?: object}} plan
 */
export function workflowToWire(plan) {
  return snakeDeep(plan);
}

/** `originalRef` → `original_ref`. */
function snakeKey(key) {
  return key.replace(/[A-Z]/g, (letter) => `_${letter.toLowerCase()}`);
}

/** Keys only; values (including the action `type` vocabulary) stay untouched. */
function snakeDeep(value) {
  if (Array.isArray(value)) return value.map(snakeDeep);
  if (value !== null && typeof value === "object") {
    return Object.fromEntries(
      Object.entries(value).map(([key, member]) => [snakeKey(key), snakeDeep(member)]),
    );
  }
  return value;
}
