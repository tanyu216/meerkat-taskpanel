/**
 * The wire view of one card, shared by every route that answers with a task.
 *
 * These four helpers used to live in `routes/tasks.mjs`, which made a feature
 * route the de-facto shared module for comments, relations, sessions,
 * activities and attachments. The seam they belong to is not "the task routes";
 * it is "how this server turns a task into a payload", so they live here and
 * every route imports from this module.
 *
 * They take `repos` rather than a `board`: addressing a card and projecting it
 * reads the repositories and nothing else, which keeps the helpers usable from
 * `handleAttachmentContent` (matched outside the router) without dragging the
 * HTTP surface along.
 *
 * Pure composition — no writes, no clock.
 */

import {
  attachmentToWire,
  commentToWire,
  relationToWire,
  reportToWire,
  sessionToWire,
  taskToWire,
  waiversFromActivities,
} from "../foundation/wire.mjs";
import { acceptanceReady } from "../core/commands/acceptance.mjs";
import { listSessions, liveSessionTaskIds } from "../core/commands/agent-sessions.mjs";
import { listComments } from "../core/commands/comments.mjs";
import { listRelations } from "../core/commands/relations.mjs";
import { listReports } from "../core/commands/reports.mjs";

/**
 * `PROJ-0007` or a UUID — whichever the caller has.
 *
 * @param {object} repos
 * @param {string} ref
 */
export function resolveTask(repos, ref) {
  return repos.tasks.requireAnyRef(ref);
}

/** Dictionary lookup for the wire projection (`display_name` for an id). */
export function lookupFor(repos) {
  return (kind, id) => repos.dictionary.getById(kind, id);
}

/**
 * The parent edge of one card, as a wire value.
 *
 * `parent_id` is deliberately a projection and not a column: the board models
 * parenthood as a `parent` relation in `task_relations`, and copying it onto the
 * card would be a second answer that could drift.
 */
export function parentIdOf(repos, taskId) {
  return repos.relations.getParent(taskId)?.source ?? null;
}

/**
 * One card, as every task-answering route serves it.
 *
 * The one server-side call site for `taskToWire`: the three derived values a
 * projection cannot compute itself are resolved here — the parent edge,
 * `acceptance_ready` (from `core/commands/acceptance.mjs#acceptanceReady`), and
 * `live_session` (from `core/commands/agent-sessions.mjs#liveSessionTaskIds`,
 * the same predicate the CLI's local snapshots use). Keeping them here is what
 * stops the list and the single-card read from drifting apart.
 *
 * @param {object} repos
 * @param {object} task
 * @param {{parentId?: string|null, liveSession?: boolean, childCounts?: {total: number, done: number, canceled: number}|null, reviewTarget?: {id: string, identifier: string, title: string, status: string}|null, view?: "full"|"summary"}} [options]
 *   `parentId`, `liveSession`, `childCounts` and `reviewTarget` are the batched
 *   reads when the caller has them; a list costs one query per derived fact
 *   instead of one per card. Passing `null` is an answer ("none"); leaving the
 *   option undefined asks this function to resolve it for the single card.
 *   `view` selects the collection (`summary`) or item (`full`) shape.
 */
export function taskWire(repos, task, options = {}) {
  const parentId = options.parentId === undefined ? parentIdOf(repos, task.id) : options.parentId;
  const liveSession =
    options.liveSession === undefined
      ? liveSessionTaskIds(repos, [task.id]).has(task.id)
      : options.liveSession === true;
  const childCounts =
    options.childCounts === undefined
      ? (repos.relations.childStatusCounts([task.id]).get(task.id) ?? null)
      : options.childCounts;
  let reviewTarget = options.reviewTarget;
  if (reviewTarget === undefined) {
    const target = task.reviewOfId === null || task.reviewOfId === undefined ? null : repos.tasks.get(task.reviewOfId);
    reviewTarget =
      target === null
        ? null
        : {
            id: target.id,
            identifier: target.identifier,
            title: target.title,
            status: target.status,
          };
  }
  return taskToWire(task, {
    lookup: lookupFor(repos),
    parentId,
    acceptanceReady: acceptanceReady({ repos }, task),
    liveSession,
    childCounts,
    reviewTarget,
    view: options.view,
  });
}

/** A task plus the audit trail a reviewer needs: who waived delivery, and why. */
export function taskPayload(repos, task) {
  const wire = taskWire(repos, task);
  // The review card's readable target, resolved from the structural column.
  // `meta.review_of` is only a mirror; a column-only row must still display the
  // original's identifier rather than its internal id.
  wire.review_of =
    task.reviewOfId === null || task.reviewOfId === undefined
      ? null
      : (repos.tasks.get(task.reviewOfId)?.identifier ?? null);
  return {
    task: wire,
    report_waivers: waiversFromActivities(repos.activities.list({ taskId: task.id, limit: 1000 })),
  };
}

// ---------------------------------------------------------------------------
// The card's direct collections
// ---------------------------------------------------------------------------
//
// TP-0475 — an item read carries the card's five direct collections. Each one
// is projected here, once, and both its own route and the item payload call
// the helper: a second copy would be the drift the split exists to prevent, and
// a caller reading `data.comments` must get exactly what `comment list` returns.

/** The comment trail, as `GET /tasks/:ref/comments` serves it. */
export function commentsWire(repos, taskId, filter = {}) {
  const lookup = lookupFor(repos);
  return listComments({ repos }, { taskId, ...filter }).map((comment) =>
    commentToWire(comment, { lookup }),
  );
}

/** Every round's report, as `GET /tasks/:ref/reports` serves it. */
export function reportsWire(repos, taskId) {
  const lookup = lookupFor(repos);
  return listReports({ repos }, { taskId }).map((report) => reportToWire(report, { lookup }));
}

/**
 * The edge graph, as `GET /tasks/:ref/relations` serves it — minus `task_id`,
 * which the item payload already answers as `task.id`.
 */
export function relationsWire(repos, taskId) {
  const listing = listRelations({ repos }, { taskId });
  return {
    relations: listing.relations.map(relationToWire),
    children: listing.children.map(relationToWire),
    ancestors: listing.ancestors.map(relationToWire),
    descendants: listing.descendants,
    blocked_by: listing.blockedBy.map(relationToWire),
    blocks: listing.blocks.map(relationToWire),
    parent_chain: listing.parentChain,
  };
}

/** The card's conversations, as `GET /tasks/:ref/sessions` serves them. */
export function sessionsWire(repos, taskId) {
  return listSessions({ repos }, { taskId }).map(sessionToWire);
}

/** The attachment metadata rows, as `GET /tasks/:ref/attachments` serves them. */
export function attachmentsWire(repos, taskId) {
  return repos.attachments.listByTask(taskId).map(attachmentToWire);
}

/**
 * The item read: the full card plus its direct collections.
 *
 * `commentLimit` bounds only the comment trail (`0` = unbounded); the other
 * collections are naturally bounded by the card's own history. `activities`
 * stays its own route — the audit stream is unbounded and no item payload
 * carries it.
 *
 * @param {object} repos
 * @param {object} task
 * @param {{commentLimit?: number}} [options]
 */
export function taskDetail(repos, task, options = {}) {
  const commentLimit = options.commentLimit;
  return {
    ...taskPayload(repos, task),
    attachments: attachmentsWire(repos, task.id),
    // `commentLimit` is passed through as given: the repository reads `0` as
    // the no-cap spelling, so "0 = no cap" is one behaviour, not a fallback to
    // the 500-row default.
    comments: commentsWire(repos, task.id, {
      ...(commentLimit === undefined ? {} : { limit: commentLimit }),
      order: "desc",
    }),
    reports: reportsWire(repos, task.id),
    relations: relationsWire(repos, task.id),
    sessions: sessionsWire(repos, task.id),
  };
}
