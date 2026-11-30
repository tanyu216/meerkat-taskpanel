/**
 * The container lifecycle — the board drives an `epic` from its children.
 *
 * An `epic` is a container: it is never claimable, so nothing *works* it, and
 * both of its transitions have to come from somewhere else:
 *
 *   * **start** — any child entering `in_progress` moves the container
 *     `todo → in_progress` (a *system* move: no claim is written, because an
 *     epic is nobody's work card; `0024` already leaves `todo → in_progress` on
 *     the whitelist for every kind). This is what makes the board show the
 *     container as live while its children are being worked.
 *   * **close** — when every child of the container is *terminal* (`done` or
 *     `canceled`) **and at least one is `done`**, the board writes the
 *     container's rollup report and moves it to `in_review` **in the same
 *     transaction as the child's own move**. `canceled` is finished, so it does
 *     not hold the container open; the report lists it with the reason the
 *     card's own trail records, and the container's own acceptance mode names
 *     the closer that decides whether that was acceptable. A container with
 *     nothing delivered — every child canceled — is *not* a delivery and stays
 *     where it is. The card's own mode still gates `in_review → done`, so
 *     acceptance gates the tree from the bottom up: a nested epic reaches
 *     `in_review`, not `done`, and its parent therefore keeps waiting.
 *
 * Both moves leave a system-authored `kind=note` comment naming **where the
 * transition came from** (`event` — a child's write; `sweep` — the reconciler),
 * the basis (`N/N` children), and the instant. Nothing here is silent, and a
 * reviewer reading the container's trail can tell a live move from a repair.
 *
 * ## Why this layer
 *
 * Why not a database trigger: the closure is a *delivery*, and a delivery is a
 * validated report plus a status move. Only this layer writes both, so a raw
 * move cannot close a container. The start needs no report, but it
 * needs the same one-write-per-transition reasoning and the same system note,
 * so it lives here too.
 *
 * Why `deliver()` is mirrored here instead of called: `commands/reports.mjs`
 * calls *this* module when its own card lands on `done`, so calling back into
 * it would make the two modules a cycle. The writes below are `deliver`'s
 * non-waiver path, one for one — report row first, then the move — and the
 * database trigger (`tr_deliver_gate`) is still the arbiter of whether the
 * report is good enough.
 *
 * ## The reconcile sweep
 *
 * `reconcileContainers` replays those two rules over the board's current rows.
 * It is the idempotent backstop for the two cases an event hook cannot see: a
 * write that bypassed the service layer (an external direct edit) and a card
 * that was attached to its container *after* the child had already started or
 * finished (relations added later fire no status transition). It scans only
 * non-terminal epics, supports `--dry-run`, and writes nothing on a second run
 * over the same state.
 *
 * Everything is a no-op unless the guards hold, which keeps the common case (a
 * card with no epic parent) free of extra reads beyond one edge lookup:
 *
 *   * the card has a `parent` edge, and the parent is an `epic`;
 *   * **start**: the container is `todo`, and at least one child has *left*
 *     `todo`/`backlog` for a working state (`in_progress`, `awaiting`,
 *     `in_review` or `done`) — a child that merely went `todo → blocked` proves
 *     nothing, so it does not start the container;
 *   * **close**: the container's status is one it may be closed from (`todo`,
 *     `in_progress`, `blocked`), **every** child is terminal (`done` or
 *     `canceled`) **and at least one is `done`**, and at least one done child
 *     has current-round delivery evidence — each done child contributes one
 *     representative anchor to the rollup, and a child with none carries the
 *     explicit no-evidence marker instead. A container whose children were all
 *     delivered under `--no-report` has nothing to stand a report on, and is left
 *     for a human to close. The two halves of the predicate live once, in
 *     {@link allChildrenTerminal} and {@link hasDoneChild}, and both the event
 *     hook and the sweep read them — a refusal names the children that held the
 *     container open (`identifier` + `status`), never a bare "not closeable".
 */

import { DomainError, ERROR_CODE } from "../../foundation/errors.mjs";
import {
  ACCEPTANCE_MODE,
  ACCEPTANCE_STATUS,
  ACTIVITY_EVENT,
  COMMENT_KIND,
  TASK_KIND,
} from "../../foundation/board-vocabulary.mjs";
import { EVOLUTION_HOLD_CODES, ROLLUP_NO_EVIDENCE_NOTE } from "../../foundation/constants.mjs";
import { evolutionRollupGapOf, rollupEvidenceOf, rollupGapOf } from "../domain/acceptance.mjs";
import { normalizeCommentCreate } from "../domain/comment.mjs";
import { isContainerKind, STATUS } from "../domain/enums.mjs";
import { evidenceFromJson, normalizeReportCreate, representativeAnchor } from "../domain/report.mjs";
import { isTerminalStatus, transitionPolicyFor } from "../domain/status.mjs";
import { transaction } from "../storage/unit-of-work.mjs";
import { BOARD_ACTOR } from "./context.mjs";
import { insertDeliveryReport } from "./delivery-report.mjs";
import { resolveActorId } from "./dictionary.mjs";

/** The container statuses the board may close from. */
const OPEN_CONTAINER_STATUSES = Object.freeze([STATUS.TODO, STATUS.IN_PROGRESS, STATUS.BLOCKED]);

/**
 * The container status the board may start from.
 *
 * `todo` only. `backlog` is an unreleased container (the whitelist gives it no
 * edge into the work cycle), and every other non-terminal status already means
 * "live" or is waiting on a human.
 */
const STARTABLE_CONTAINER_STATUSES = Object.freeze([STATUS.TODO]);

/**
 * Child statuses that prove the child left `todo`/`backlog` for work.
 *
 * `blocked` is deliberately absent: `todo → blocked` is legal and proves no work
 * happened, so it must not start a container. `awaiting` is reached only from
 * `in_progress`, so it does prove work began (it matters after a lost event).
 */
export const CHILD_STARTED_STATUSES = Object.freeze([
  STATUS.IN_PROGRESS,
  STATUS.AWAITING,
  STATUS.IN_REVIEW,
  STATUS.DONE,
]);

/**
 * Does this child status prove the child entered the work?
 *
 * Exported because `moveStatus` must fire the same hook as the claim path: a
 * nested epic delivered straight out of `todo` (`todo → in_review`, the 0024
 * overlay) has entered the work too, and its own parent container must start.
 *
 * @param {string} status
 */
export function hasChildStarted(status) {
  return CHILD_STARTED_STATUSES.includes(status);
}

/** Longest cancellation reason carried into a rollup report. */
const CANCEL_REASON_MAX_CHARS = 200;

/**
 * The first half of the close predicate — **the** definition, shared by the
 * event hook and the reconcile sweep (`assessClose` and the sweep both call it;
 * nothing else spells the rule out again).
 *
 * A `done` or `canceled` child is finished. Every other status — `backlog`,
 * `todo`, `in_progress`, `awaiting`, `in_review`, `blocked` — is still in the
 * pipeline and holds the container open.
 *
 * @param {object[]} children
 * @returns {boolean}
 */
export function allChildrenTerminal(children) {
  return children.every((child) => isTerminalStatus(child.status));
}

/**
 * The second half of the close predicate: a container needs at least one
 * delivery.
 *
 * A set made only of `canceled` children is terminal but empty; delivering it
 * to review would hand the closer an acceptance with no work behind it, so the
 * container stays open at that point.
 *
 * @param {object[]} children
 * @returns {boolean}
 */
export function hasDoneChild(children) {
  return children.some((child) => child.status === STATUS.DONE);
}

/**
 * Advance the container a card belongs to, if that card's completion finished it.
 *
 * @param {object} ctx
 * @param {string} childId the card that just reached `done` (or lost a sibling)
 * @param {string} now
 * @param {{source?: "event"|"sweep"}} [options]
 * @returns {{task: object, report: object|null}|null} the closed container, or
 *   `null` when nothing was done (no parent, not an epic, siblings unfinished,
 *   ...).
 */
export function advanceContainerForChild(ctx, childId, now, options = {}) {
  const edge = ctx.repos.relations.getParent(childId);
  if (edge === null || edge === undefined) return null;
  return advanceContainer(ctx, edge.source, now, options);
}

/**
 * Close `containerId` when every child is terminal and at least one was
 * delivered.
 *
 * @param {object} ctx
 * @param {string} containerId the epic's id
 * @param {string} now
 * @param {{source?: "event"|"sweep"}} [options]
 * @returns {{task: object, report: object|null}|null}
 */
export function advanceContainer(ctx, containerId, now, options = {}) {
  const container = ctx.repos.tasks.get(containerId);
  if (container === null || container === undefined) return null;
  if (!isContainerKind(container.kind)) return null;

  const plan = assessClose(ctx, container);
  if (!plan.ok) return null;

  const author = {
    kind: BOARD_ACTOR.kind,
    id: resolveActorId({ repos: ctx.repos, now }, { name: BOARD_ACTOR.id, actorKind: BOARD_ACTOR.kind }),
  };
  const prepared = normalizeReportCreate(
    { ...rollupReport(ctx, container, plan.children, plan.evidence, plan.citations), author },
    { taskRound: container.deliveryRound, now },
  );
  const report = insertDeliveryReport(ctx, { taskId: container.id, prepared, isRollup: true });
  const moved = ctx.repos.tasks.moveCas({
    id: container.id,
    to: STATUS.IN_REVIEW,
    now,
    reportLatestId: report.id,
  });
  const refs = plan.children.map((child) => child.identifier);
  const done = plan.children.filter((child) => child.status === STATUS.DONE);
  const canceled = plan.children.filter((child) => child.status === STATUS.CANCELED);
  ctx.repos.activities.append({
    taskId: container.id,
    actorKind: BOARD_ACTOR.kind,
    actorId: BOARD_ACTOR.id,
    event: ACTIVITY_EVENT.TASK_DELIVERED,
    changes: {
      from: container.status,
      to: moved.status,
      round: report.round,
      reportId: report.id,
      deliveryRound: moved.deliveryRound,
      rollup: refs,
      canceled: canceled.map((child) => child.identifier),
      source: options.source ?? "event",
    },
    createdAt: now,
  });
  appendSystemNote(
    ctx,
    container.id,
    `Auto-rollup (${options.source ?? "event"}): ${refs.length}/${refs.length} child card(s) terminal — ` +
      `${done.length} done (${joinRefs(done)}), ${canceled.length} canceled (${joinRefs(canceled)}). ` +
      `${container.kind} delivered to ${moved.status} at ${now}; awaiting acceptance.`,
    now,
    refs,
  );
  return { task: moved, report };
}

/**
 * Start the container a card belongs to, if that card has entered the work.
 *
 * @param {object} ctx
 * @param {string} childId the card that just entered `in_progress`
 * @param {string} now
 * @param {{source?: "event"|"sweep"}} [options]
 * @returns {{task: object}|null} the started container, or `null`
 */
export function startContainerForChild(ctx, childId, now, options = {}) {
  const edge = ctx.repos.relations.getParent(childId);
  if (edge === null || edge === undefined) return null;
  return startContainer(ctx, edge.source, now, options);
}

/**
 * Move `containerId` from `todo` to `in_progress` if one of its children is
 * being worked.
 *
 * This is a **system** move, not a claim: `claimed_by` stays NULL (an epic is
 * never anybody's work card) and the board records a `epic_auto_start`
 * activity plus a system note. A nested container propagates upward: the
 * container that just started is itself a child of a higher container, and by
 * starting it has entered the work too.
 *
 * @param {object} ctx
 * @param {string} containerId the epic's id
 * @param {string} now
 * @param {{source?: "event"|"sweep"}} [options]
 * @returns {{task: object}|null}
 */
export function startContainer(ctx, containerId, now, options = {}) {
  const container = ctx.repos.tasks.get(containerId);
  if (container === null || container === undefined) return null;
  if (!isContainerKind(container.kind)) return null;
  if (!STARTABLE_CONTAINER_STATUSES.includes(container.status)) return null;

  const children = childrenOf(ctx, container.id);
  if (children === null || children.length === 0) return null;
  const started = children.find((child) => CHILD_STARTED_STATUSES.includes(child.status));
  if (started === undefined) return null;

  transitionPolicyFor(container).assert(STATUS.IN_PROGRESS);
  const moved = ctx.repos.tasks.moveCas({
    id: container.id,
    to: STATUS.IN_PROGRESS,
    now,
  });
  ctx.repos.activities.append({
    taskId: container.id,
    actorKind: BOARD_ACTOR.kind,
    actorId: BOARD_ACTOR.id,
    event: ACTIVITY_EVENT.EPIC_AUTO_START,
    changes: {
      from: container.status,
      to: moved.status,
      child: started.identifier,
      source: options.source ?? "event",
    },
    createdAt: now,
  });
  appendSystemNote(
    ctx,
    container.id,
    `Auto-start (${options.source ?? "event"}): child ${started.identifier} is in progress; ` +
      `${container.kind} moved ${container.status} → ${moved.status} at ${now}.`,
    now,
    [started.identifier],
  );
  // A nested container that starts is, in turn, a child that entered the work
  // — so its own parent may start too.
  startContainerForChild(ctx, container.id, now, options);
  return { task: moved };
}

/**
 * Reconcile every non-terminal container with the state of its children.
 *
 * Deterministic and idempotent: every action is derived from the rows as they
 * are, and a second run over the same state writes nothing. `dryRun` computes
 * the same plan and writes nothing at all (no report, no note, no activity).
 *
 * `in_review` containers are scanned (they are non-terminal) and reported as
 * `none`: a container already waiting on its closer has nothing to reconcile —
 * re-triggering it writes no second report and bumps no delivery round.
 *
 * A container that is open but not closeable reports *why*, and `blocking`
 * names the children responsible (`{identifier, status}[]`) — never a bare
 * "not closeable". `canceled` children do not block; `done` children do not
 * either; only a non-terminal child (or a container with nothing delivered)
 * does.
 *
 * @param {object} ctx
 * @param {{dryRun?: boolean}} [options]
 * @returns {{dryRun: boolean, scanned: number, actions: {epic: string, action: "start"|"close"|"none", reason: string, child?: string, blocking?: {identifier: string, status: string}[]}[]}}
 */
export function reconcileContainers(ctx, options = {}) {
  const dryRun = options.dryRun === true;
  const now = ctx.now();
  // ADR 0027 — both container kinds share the lifecycle. The repository's
  // `kind` filter is one literal, so the two scopes are read and concatenated.
  const status = [
    STATUS.BACKLOG,
    STATUS.TODO,
    STATUS.IN_PROGRESS,
    STATUS.AWAITING,
    STATUS.IN_REVIEW,
    STATUS.BLOCKED,
  ];
  const epics = [TASK_KIND.EPIC, TASK_KIND.EVOLUTION].flatMap((kind) =>
    ctx.repos.tasks.list({ kind, status, limit: null }),
  );

  const actions = [];
  for (const epic of epics) {
    const children = childrenOf(ctx, epic.id);
    const record = (action, reason, extra = {}) =>
      actions.push({ epic: epic.identifier, status: epic.status, action, reason, ...extra });

    if (children === null) {
      record("none", "dangling_child_edge");
      continue;
    }
    if (children.length === 0) {
      record("none", "empty_epic");
      continue;
    }

    const assessment = assessClose(ctx, epic);
    if (assessment.ok) {
      record("close", "all_children_terminal", {
        children: children.length,
        canceled: children.filter((child) => child.status === STATUS.CANCELED).length,
      });
      // One transaction per repaired container: the report, the move and the
      // system note either all land or none do (nested as a savepoint when a
      // caller already opened one).
      if (!dryRun) {
        transaction(ctx.db, () => advanceContainer(ctx, epic.id, now, { source: "sweep" }), {
          op: "containers.reconcile.close",
        });
      }
      continue;
    }

    if (epic.status === STATUS.IN_REVIEW) {
      // 0033 — a read-only staleness finding. The sweep never moves an
      // `in_review` epic; it only says whether the rollup its closer is about
      // to accept still describes the children. A stale epic is repaired by
      // reworking it (a new round rolls up again).
      const rollup = currentRollup(ctx, epic);
      if (rollup === null) {
        record("none", "rollup_missing");
        continue;
      }
      const gap = rollupGap(ctx, epic, rollup.acceptance, evidenceFromJson(rollup.evidence).items);
      if (!gap.ok) {
        record("none", "rollup_stale", { blocking: rollupBlocking(gap) });
        continue;
      }
      record("none", "awaiting_acceptance");
      continue;
    }

    if (epic.status === STATUS.TODO) {
      // Every child is finished but the container cannot close (no evidence, or
      // nothing delivered): starting it would only make it look live while it
      // waits for its closer. Report the close verdict instead.
      if (allChildrenTerminal(children)) {
        record("none", assessment.reason, blockingOf(assessment));
        continue;
      }
      const started = children.find((child) => CHILD_STARTED_STATUSES.includes(child.status));
      if (started === undefined) {
        // Not a close attempt: nothing has been worked, so the close verdict
        // (which would say `children_unfinished`) is the wrong answer here.
        record("none", "no_child_started", blockingOf(assessment));
        continue;
      }
      record("start", "child_in_progress", { child: started.identifier });
      if (!dryRun) {
        transaction(ctx.db, () => startContainer(ctx, epic.id, now, { source: "sweep" }), {
          op: "containers.reconcile.start",
        });
      }
      continue;
    }

    // Open, not closeable, and past the start branch: report the verdict — and
    // name every child that held the container open, so a reader never gets a
    // bare "not closeable".
    record("none", assessment.reason, blockingOf(assessment));
  }

  return { dryRun, scanned: epics.length, actions };
}

/**
 * The children of a container, or `null` when an edge points at a missing row.
 *
 * @param {object} ctx
 * @param {string} containerId
 * @returns {object[]|null}
 */
function childrenOf(ctx, containerId) {
  const edges = ctx.repos.relations.listChildren(containerId);
  const children = [];
  for (const edge of edges) {
    const child = ctx.repos.tasks.get(edge.target);
    // A dangling edge (should be impossible: relations are FK'd) is not a
    // reason to close anything — leave the container to its closer.
    if (child === null || child === undefined) return null;
    children.push(child);
  }
  return children;
}

/**
 * The close verdict for a container: a plan, or a refusal that names what held
 * it open.
 *
 * Returned rather than thrown because the sweep reports every epic it scans —
 * a refusal there is data (`reason`, `blocking`), not an error. `blocking` is
 * `[{identifier, status}]`: the exact children a reader has to look at. The
 * predicate itself lives once, in {@link allChildrenTerminal} and
 * {@link hasDoneChild}; this function only applies it.
 *
 * @param {object} ctx
 * @param {object} container
 * @returns {{ok: true, children: object[], evidence: object[]}
 *   | {ok: false, reason: string, blocking?: {identifier: string, status: string}[]}}
 */
function assessClose(ctx, container) {
  if (!OPEN_CONTAINER_STATUSES.includes(container.status)) {
    return { ok: false, reason: "not_open_for_rollup" };
  }
  // ADR 0027 §6.3 / TP-0233 — a **held** evolution is not closeable, even when
  // every child is terminal and `blocked` is otherwise a closeable container
  // status. Without this, the same reconcile sweep that reports the hold would
  // roll the card back into `in_review` and the person would never see the stop.
  //
  // The marker survives a release as audit, so a `todo`/`in_progress` card with
  // a code is read like the phase reads it: a move newer than `loop_hold_at` is
  // the person's release (a new epoch), and the card is closeable again. A
  // `blocked` card is held whatever the clocks say — the loop never releases
  // one itself — and a legacy marker without a stamp is the crash window, not a
  // release, so it stays held until the move lands.
  const holdCode = String(container.meta?.loop_hold_code ?? "");
  if (container.kind === TASK_KIND.EVOLUTION && EVOLUTION_HOLD_CODES.includes(holdCode)) {
    // `container` is a repository row (camelCase), not a wire task.
    const heldAt = Date.parse(String(container.meta?.loop_hold_at ?? ""));
    const changedAt = Date.parse(String(container.statusChangedAt ?? ""));
    const released =
      container.status !== STATUS.BLOCKED &&
      Number.isFinite(heldAt) &&
      Number.isFinite(changedAt) &&
      changedAt > heldAt;
    if (!released) return { ok: false, reason: "held" };
  }

  const children = childrenOf(ctx, container.id);
  if (children === null) return { ok: false, reason: "dangling_child_edge" };
  if (children.length === 0) return { ok: false, reason: "empty_epic" };
  if (!allChildrenTerminal(children)) {
    return {
      ok: false,
      reason: "children_unfinished",
      blocking: namedChildren(children.filter((child) => !isTerminalStatus(child.status))),
    };
  }
  if (!hasDoneChild(children)) {
    // Terminal but empty: every child was canceled. There is no delivery to
    // hand to acceptance, so the container stays open for its closer.
    return { ok: false, reason: "no_child_done", blocking: namedChildren(children) };
  }

  const { items: evidence, citations } = rollupEvidence(ctx, children);
  // No evidence at all means every delivered child was delivered under
  // `--no-report`: there is nothing the gate should accept, so the container
  // stays open.
  if (evidence.length === 0) {
    return {
      ok: false,
      reason: "no_delivery_evidence",
      blocking: namedChildren(children.filter((child) => child.status === STATUS.DONE)),
    };
  }
  return { ok: true, children, evidence, citations };
}

/**
 * The refusal's child list, shaped for the reconcile report.
 * @param {object[]} children
 * @returns {{identifier: string, status: string}[]}
 */
function namedChildren(children) {
  return children.map((child) => ({ identifier: child.identifier, status: child.status }));
}

/**
 * The `blocking` member of a reconcile action, or nothing when the verdict has
 * no children to name.
 * @param {{blocking?: {identifier: string, status: string}[]}} assessment
 */
function blockingOf(assessment) {
  return assessment.blocking === undefined ? {} : { blocking: assessment.blocking };
}

/** `PROJ-1, PROJ-2`, or `none` for an empty list. */
function joinRefs(children) {
  return children.length === 0 ? "none" : children.map((child) => child.identifier).join(", ");
}

/**
 * The cancellation reason a canceled child left on its own trail.
 *
 * The schema has no cancel-reason column (`blocked_reason` is the only
 * classified one), so the card's newest comment is the only place the decision
 * can be written down. Take its first non-blank line and clip it; a card with
 * no comments contributes an explicit "no reason recorded" rather than silence.
 *
 * @param {object} ctx
 * @param {object} child
 * @returns {string}
 */
function cancellationReason(ctx, child) {
  const comments = ctx.repos.comments.list({ taskId: child.id });
  const latest = comments.length === 0 ? null : comments[comments.length - 1];
  const line =
    latest === null
      ? ""
      : (latest.body.split("\n").find((text) => text.trim() !== "") ?? "").trim();
  if (line === "") return "no reason recorded on the card";
  return line.length > CANCEL_REASON_MAX_CHARS ? `${line.slice(0, CANCEL_REASON_MAX_CHARS)}…` : line;
}

/**
 * Append a system `kind=note` comment — the container's own account of a
 * transition it performed on itself.
 *
 * Written here rather than through `commands/comments.mjs#addComment`: that
 * command reads the clock itself, and this row must carry the *same* stamp as
 * the transition it describes (one write, one instant). Everything else is the
 * same three steps `addComment` takes — resolve the system actor through the
 * dictionary, validate, and append the `comment_added` audit row.
 *
 * @param {object} ctx
 * @param {string} taskId
 * @param {string} body
 * @param {string} now
 * @param {string[]} refs
 */
function appendSystemNote(ctx, taskId, body, now, refs) {
  const authorId = resolveActorId(
    { repos: ctx.repos, now },
    { name: BOARD_ACTOR.id, actorKind: BOARD_ACTOR.kind },
  );
  const comment = normalizeCommentCreate(
    { body, kind: COMMENT_KIND.NOTE, author: { kind: BOARD_ACTOR.kind, id: authorId }, refs },
    { now, id: ctx.newId(), taskId },
  );
  ctx.repos.comments.append(comment);
  ctx.repos.activities.append({
    taskId,
    actorKind: BOARD_ACTOR.kind,
    actorId: BOARD_ACTOR.id,
    event: ACTIVITY_EVENT.COMMENT_ADDED,
    changes: { commentId: comment.id, kind: comment.kind },
    createdAt: now,
  });
  return comment;
}

/**
 * The rollup report for a finished container.
 *
 * The acceptance list is what makes this a *rollup* rather than a summary: one
 * criterion per child, and the only claim each makes about a `done` child —
 * "this child is `done`" — is a fact the board itself holds. It asserts nothing
 * about the children's own acceptance; each of those was accepted by its own
 * mode's closer already.
 *
 * A `canceled` child is listed too, and not as a met criterion: it is
 * `not_applicable`, with the reason the child's own trail records, because the
 * person accepting the container is the one who has to decide whether finishing
 * without that work was right. That listing is the price of letting `canceled`
 * close a container — the cancellation must be visible in the acceptance
 * material, not merely tolerated by the predicate.
 *
 * @param {object} ctx
 * @param {object} container
 * @param {object[]} children
 * @param {object[]} evidence one representative anchor per done child
 * @param {Map<string, number|null>} citations child ref → 1-based index, or null
 */
function rollupReport(ctx, container, children, evidence, citations) {
  const done = children.filter((child) => child.status === STATUS.DONE);
  const canceled = children.filter((child) => child.status === STATUS.CANCELED);
  const uncited = done.filter((child) => (citations.get(child.identifier) ?? null) === null);
  const cited = done.length - uncited.length;
  const missingEvidence =
    uncited.length === 0 ? "" : ` No delivery evidence on ${joinRefs(uncited)}.`;
  const criteria = evolutionCriteriaOf(container);
  return {
    conclusion:
      `Auto-rollup: all ${children.length} child card(s) of ${container.identifier} are terminal — ` +
      `${done.length} done (${joinRefs(done)}), ${canceled.length} canceled (${joinRefs(canceled)}). ` +
      `Evidence: ${cited} of ${done.length} done child(ren) cite a delivery anchor ` +
      `(${evidence.length} distinct).` +
      (criteria.length === 0
        ? ""
        : ` ${criteria.length} frozen criterion/criteria answered ${
            container.acceptanceMode === ACCEPTANCE_MODE.OFF ? "met (deliverer's declaration)" : "partial for the reviewer"
          }.`) +
      missingEvidence,
    acceptance: [...children.map((child) => {
      if (child.status !== STATUS.DONE) {
        return {
          text: `${child.identifier} ${child.title} (canceled)`,
          status: ACCEPTANCE_STATUS.NOT_APPLICABLE,
          note: `canceled: ${cancellationReason(ctx, child)}`,
          ref: child.identifier,
        };
      }
      const index = citations.get(child.identifier) ?? null;
      return {
        text: `${child.identifier} ${child.title} (done)`,
        status: ACCEPTANCE_STATUS.MET,
        note:
          index === null
            ? ROLLUP_NO_EVIDENCE_NOTE
            : `evidence[${index}] — this child's own delivery anchor`,
        ref: child.identifier,
      };
    }), ...evolutionCriterionLines(container, evidence)],
    evidence,
    // A `partial` criterion line keeps the report honest, and the report
    // contract asks what is unfinished when any line is partial: for an
    // evolution that is the reviewer's judgement, not a missing deliverable.
    leftovers:
      criteria.length > 0 && container.acceptanceMode !== ACCEPTANCE_MODE.OFF
        ? "The frozen criteria await the independent reviewer's verdict; every child of this increment is terminal."
        : null,
  };
}

/**
 * The frozen criteria of an evolution card, or an empty list for any other card.
 *
 * @param {object} container a core DTO
 * @returns {string[]}
 */
function evolutionCriteriaOf(container) {
  if (container?.kind !== TASK_KIND.EVOLUTION) return [];
  const criteria = container.evolution?.criteria;
  return Array.isArray(criteria) ? criteria.filter((text) => typeof text === "string") : [];
}

/**
 * One rollup line per frozen criterion, and **no `ref`**.
 *
 * The status follows the acceptance mode (ADR 0027 §6): `off` is the
 * deliverer's own declaration, so the line is `met`; `auto`/`human` hand the
 * judgement to the independent reviewer, so the line is `partial` with a
 * pointer to the round's evidence. A `ref` here would make the line read as a
 * child of the container to `rollupGapOf` — the criterion group is joined by
 * text (see `acceptance.mjs#evolutionRollupGapOf`).
 *
 * @param {object} container a core DTO
 */
function evolutionCriterionLines(container, evidence) {
  const off = container?.acceptanceMode === ACCEPTANCE_MODE.OFF;
  const anchors = Array.isArray(evidence) ? evidence : [];
  return evolutionCriteriaOf(container).map((criterion) => ({
    text: criterion,
    status: off ? ACCEPTANCE_STATUS.MET : ACCEPTANCE_STATUS.PARTIAL,
    note: off
      ? "declared met by the deliverer (acceptance mode off)"
      : anchors.length === 0
        ? "no delivery anchor this round; the reviewer decides this criterion"
        : `evidence[1] — the round's delivery anchor; the reviewer decides this criterion`,
  }));
}

/**
 * The rollup's evidence: one representative anchor per `done` child.
 *
 * The anchor comes from that child's **current-round** report — the round its
 * `done` belongs to, so a rework cannot leave an older round's evidence behind.
 * `representativeAnchor` picks the strongest kind, and a child with no report
 * (delivered under `--no-report`) contributes `null`, which becomes the
 * explicit marker note. The list is therefore bounded by the fan-in cap, never
 * by how much any one child reported.
 *
 * @param {object} ctx
 * @param {object[]} children
 * @returns {{items: object[], citations: Map<string, number|null>}}
 */
function rollupEvidence(ctx, children) {
  const entries = [];
  for (const child of children) {
    if (child.status !== STATUS.DONE) continue;
    const report = ctx.repos.reports.latestForRound(child.id, child.deliveryRound);
    entries.push({
      ref: child.identifier,
      anchor:
        report === null || report === undefined
          ? null
          : representativeAnchor(evidenceFromJson(report.evidence).items),
    });
  }
  return rollupEvidenceOf(entries);
}

// ---------------------------------------------------------------------------
// 0033 — the rollup gate
// ---------------------------------------------------------------------------

/**
 * The epic's rollup for its **current** round, or `null`.
 *
 * "Rollup" is structural: a row carrying `is_rollup` (0033). The round is the
 * epic's current `delivery_round`, so a rework (`in_review → in_progress`, which
 * bumps the round) makes the previous rollup history automatically — no
 * invalidation write, no clock. 0035 removed the provenance filter; who wrote
 * the row does not matter.
 *
 * @param {object} ctx
 * @param {object} epic
 * @returns {object|null}
 */
export function currentRollup(ctx, epic) {
  if (epic === null || epic === undefined || !isContainerKind(epic.kind)) return null;
  const reports = ctx.repos.reports.listByTask(epic.id);
  return (
    [...reports]
      .reverse()
      .find((report) => report.round === epic.deliveryRound && report.isRollup === true) ?? null
  );
}

/**
 * Compare a rollup's acceptance items with the epic's **live** children.
 *
 * The report's `ref` is the join key, not its prose: a child renamed since the
 * rollup (or a card whose title changed) is still the same card and must not
 * read as stale. Every child appears exactly once; a `done` child is `met`, a
 * `canceled` one is `not_applicable` with a note, and a child still in flight is
 * a mismatch (a terminal rollup cannot describe open work). At least one child
 * must be `done` — the same rule `assessClose` applies before writing an
 * automatic rollup.
 *
 * @param {object} ctx
 * @param {object} epic
 * @param {unknown[]} items the report's acceptance list
 * @param {unknown[]} [evidence] the report's own evidence list
 * @returns {{ok: boolean, childCount: number, done: number, missingChildren: string[], unexpectedChildren: string[], statusMismatches: object[], duplicates: string[], uncitedChildren: {ref: string, reason: string}[], reason?: string}}
 */
export function rollupGap(ctx, epic, items, evidence = []) {
  const children = childrenOf(ctx, epic.id);
  if (children === null) {
    return {
      ok: false,
      childCount: 0,
      done: 0,
      missingChildren: [],
      unexpectedChildren: [],
      statusMismatches: [],
      duplicates: [],
      uncitedChildren: [],
      reason: "dangling_child_edge",
    };
  }
  // One rule, two readers: this reads the live children, the workflow planner
  // reads its board snapshot through the same pure function.
  return rollupGapOf({ children, items, evidence });
}

/** The rows a reconcile record shows for a stale rollup. */
export function rollupBlocking(gap) {
  return [
    ...gap.missingChildren.map((ref) => ({ identifier: ref, status: "missing" })),
    ...gap.unexpectedChildren.map((ref) => ({ identifier: ref, status: "unexpected_child" })),
    ...gap.statusMismatches.map((mismatch) => ({
      identifier: mismatch.ref,
      status: mismatch.childStatus,
    })),
    ...gap.uncitedChildren.map((uncited) => ({ identifier: uncited.ref, status: "uncited" })),
  ];
}

/**
 * Refuse a rollup that no longer describes the children.
 *
 * The evidence reaches this gate so a `met` line can be judged: a done child's
 * claim must point at an anchor inside the rollup, or say explicitly that the
 * child had none to give.
 *
 * @param {object} ctx
 * @param {object} epic
 * @param {unknown[]} items
 * @param {unknown[]} [evidence]
 * @throws {DomainError} ROLLUP_STALE
 */
export function assertRollupCoverage(ctx, epic, items, evidence = []) {
  const gap = rollupGap(ctx, epic, items, evidence);
  const criteriaGap = evolutionCriteriaGapOf(epic, items);
  if (gap.ok && (criteriaGap === null || criteriaGap.ok)) return true;
  const parts = [];
  if (gap.missingChildren.length > 0) parts.push(`${gap.missingChildren.length} missing child(ren)`);
  if (gap.unexpectedChildren.length > 0) parts.push(`${gap.unexpectedChildren.length} unexpected ref(s)`);
  if (gap.statusMismatches.length > 0) parts.push(`${gap.statusMismatches.length} status mismatch(es)`);
  if (gap.duplicates.length > 0) parts.push(`${gap.duplicates.length} duplicate ref(s)`);
  if (gap.uncitedChildren.length > 0) parts.push(`${gap.uncitedChildren.length} uncited child(ren)`);
  if (gap.childCount === 0) parts.push("no children");
  else if (gap.done === 0) parts.push("no done child");
  if (criteriaGap !== null) {
    if (criteriaGap.missingCriteria.length > 0)
      parts.push(`${criteriaGap.missingCriteria.length} missing criterion/criteria`);
    if (criteriaGap.statusMismatches.length > 0)
      parts.push(`${criteriaGap.statusMismatches.length} criterion status mismatch(es)`);
    if (criteriaGap.uncitedCriteria.length > 0)
      parts.push(`${criteriaGap.uncitedCriteria.length} uncited criterion/criteria`);
    if (criteriaGap.reffedCriteria.length > 0)
      parts.push(`${criteriaGap.reffedCriteria.length} criterion/criteria carrying a ref`);
    if (criteriaGap.duplicates.length > 0)
      parts.push(`${criteriaGap.duplicates.length} duplicate criterion line(s)`);
  }
  throw new DomainError(ERROR_CODE.ROLLUP_STALE, {
    message:
      `${epic.identifier}: the rollup for delivery round ${epic.deliveryRound} does not match ` +
      `its ${criteriaGap === null ? "children" : "children and frozen criteria"} ` +
      `(${parts.join(", ") || "stale"})`,
    details: {
      taskId: epic.id,
      identifier: epic.identifier,
      round: epic.deliveryRound,
      childCount: gap.childCount,
      doneChildren: gap.done,
      missingChildren: gap.missingChildren,
      unexpectedChildren: gap.unexpectedChildren,
      statusMismatches: gap.statusMismatches,
      duplicates: gap.duplicates,
      uncitedChildren: gap.uncitedChildren,
      ...(criteriaGap === null
        ? {}
        : {
            criterionCount: criteriaGap.criterionCount,
            missingCriteria: criteriaGap.missingCriteria,
            criterionStatusMismatches: criteriaGap.statusMismatches,
            uncitedCriteria: criteriaGap.uncitedCriteria,
            reffedCriteria: criteriaGap.reffedCriteria,
            duplicateCriteria: criteriaGap.duplicates,
          }),
      ...(gap.reason === undefined ? {} : { reason: gap.reason }),
    },
    hint: {
      fix: `rework the ${epic.kind} (taskctl issue move ${epic.identifier} in_progress) and roll up again`,
    },
  });
}

/**
 * The frozen-criterion half of an evolution rollup's gap, or `null` for any
 * other kind. `off` is the deliverer's own declaration, so it requires `met`;
 * `auto`/`human` hand the decision to the reviewer, so `partial` is an honest
 * line.
 *
 * @param {object} container a core DTO
 * @param {unknown[]} items the report's acceptance list
 */
function evolutionCriteriaGapOf(container, items) {
  if (container?.kind !== TASK_KIND.EVOLUTION) return null;
  return evolutionRollupGapOf({
    criteria: evolutionCriteriaOf(container),
    items,
    requireMet: container.acceptanceMode === ACCEPTANCE_MODE.OFF,
  });
}

/**
 * The epic's acceptance evidence: a current-round rollup that covers it.
 *
 * Called by `done` (through `assertAcceptanceCoverage`) and by the delivery gate
 * before `in_review`. The epic's own `acceptance_json` is informational — the
 * children are the container's acceptance facts.
 *
 * @param {object} ctx
 * @param {object} epic
 * @throws {DomainError} ROLLUP_REQUIRED / ROLLUP_STALE
 */
export function assertEpicRollupReady(ctx, epic) {
  const rollup = currentRollup(ctx, epic);
  if (rollup === null) {
    throw new DomainError(ERROR_CODE.ROLLUP_REQUIRED, {
      message:
        `${epic.identifier}: no rollup report for delivery round ${epic.deliveryRound}`,
      details: { taskId: epic.id, identifier: epic.identifier, round: epic.deliveryRound },
      hint: {
        command: `taskctl report template ${epic.identifier}`,
        note: `the ${epic.kind} template lists every child; fill it, then deliver it on the ${epic.kind}`,
      },
    });
  }
  assertRollupCoverage(ctx, epic, rollup.acceptance, evidenceFromJson(rollup.evidence).items);
  return true;
}
