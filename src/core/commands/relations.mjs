/**
 * Relation use-cases.
 *
 * The shape rules are checked here (so a bad edge is reported with a precise
 * reason code and the chain it would create), then again by the triggers — the
 * database is what actually guarantees them.
 */

import { ACTIVITY_EVENT } from "../../foundation/board-vocabulary.mjs";
import { DomainError, ERROR_CODE } from "../../foundation/errors.mjs";
import { RELATION_TYPE } from "../domain/enums.mjs";
import {
  assertBlockEdgeAllowed,
  assertParentEdgeAllowed,
  assertParentEdgeHasNoReviewCard,
  normalizeRelation,
  parentChainOf,
} from "../domain/relation.mjs";
import { transaction } from "../storage/unit-of-work.mjs";
import { actorOf } from "./context.mjs";
import { advanceContainer } from "./rollup.mjs";

/** Look a task up by id or by identifier, since callers legitimately have either. */
function loadTask(ctx, ref) {
  return ctx.repos.tasks.requireAnyRef(ref);
}

/**
 * @param {object} ctx
 * @param {{type: "parent"|"blocks"|"related", source: string, target: string, actor: object, origin?: string, force?: boolean}} input
 */
export function addRelation(ctx, input) {
  const actor = actorOf(input.actor);
  const now = ctx.now();

  return transaction(
    ctx.db,
    () => {
      const source = loadTask(ctx, input.source);
      const target = loadTask(ctx, input.target);
      const edge = normalizeRelation({ type: input.type, source: source.id, target: target.id });

      // A review card is never a work item. This is identity, not shape, so it
      // is checked before (and outside) the `force` block: `--force` may skip a
      // graph-shape check, never the meaning of the card.
      if (edge.type === RELATION_TYPE.PARENT) {
        assertParentEdgeHasNoReviewCard({ source, target });
      }

      // The `blocks` graph is read here as well, and for the same reason the
      // `blocks` guard below reads the parent chain: the two orders together are
      // what makes the pair a deadlock, so a guard that reads only its own graph
      // answers a question about insertion order rather than about the board.
      // Without this read, a `blocks` edge already down let the parent edge that
      // joins the two cards onto one chain through — which is the order
      // `storage/md/import.mjs` writes them in (T-20261015-075826).
      if (edge.type === RELATION_TYPE.PARENT && input.force !== true) {
        const projectOf = (id) => (id === source.id ? source.projectId : id === target.id ? target.projectId : undefined);
        assertParentEdgeAllowed(edge, {
          edges: ctx.repos.relations.listParentEdges(),
          blockEdges: ctx.repos.relations.listBlockEdges(),
          projectOf,
          parent: source,
          // The matrix is directional (ADR 0027): the parent's kind bounds the
          // child's, so the target is handed to the same rule.
          child: target,
        });
      }

      // A `blocks` edge is a `depends_on` link (the drawer's ④): source is the
      // prerequisite, target is the card that waits on it. `README.md` §3 makes
      // the dependency graph a DAG, so a cycle is refused here for the same
      // reason a parent cycle is — it is a deadlock, not a shape nobody minds.
      // T-20261014-212017-4 added this; before it the table's only `blocks`
      // guards were self-reference and cross-project, and `a → b → a` went in.
      //
      // The parent chain is read as well, because the two orders together are
      // what makes a deadlock: a card waiting on its own ancestor, or on a child
      // it contains, is never offered to the poll either however acyclic the
      // `blocks` graph is on its own (T-20261015-063755, ruling 乙). Reading it
      // is the one extra query this command does, and it is on the write path
      // only — the same shape as the `parent` guard above, which already reads
      // the chain.
      if (edge.type === RELATION_TYPE.BLOCKS && input.force !== true) {
        assertBlockEdgeAllowed(edge, {
          edges: ctx.repos.relations.listBlockEdges(),
          parentEdges: ctx.repos.relations.listParentEdges(),
        });
      }

      const relation = ctx.repos.relations.insert({
        type: edge.type,
        source: edge.source,
        target: edge.target,
        origin: input.origin ?? null,
        now,
      });

      ctx.repos.activities.append({
        taskId: target.id,
        actorKind: actor.kind,
        actorId: actor.id,
        event: ACTIVITY_EVENT.RELATION_ADDED,
        changes: { relationId: relation.id, type: relation.type, source: relation.source, target: relation.target },
        createdAt: now,
      });
      return relation;
    },
    { op: "relations.add" },
  );
}

/**
 * @param {object} ctx
 * @param {{relationId: number, actor: object}} input
 */
export function removeRelation(ctx, input) {
  const actor = actorOf(input.actor);
  const now = ctx.now();

  return transaction(
    ctx.db,
    () => {
      const relation = ctx.repos.relations.get(input.relationId);
      if (relation === null) {
        throw new DomainError(ERROR_CODE.NOT_FOUND, {
          message: `no relation ${input.relationId}`,
          details: { relationId: input.relationId },
        });
      }
      const removed = ctx.repos.relations.remove(input.relationId);
      if (!removed) {
        throw new DomainError(ERROR_CODE.NOT_FOUND, {
          message: `relation ${input.relationId} disappeared`,
          details: { relationId: input.relationId },
        });
      }
      ctx.repos.activities.append({
        taskId: relation.target,
        actorKind: actor.kind,
        actorId: actor.id,
        event: ACTIVITY_EVENT.RELATION_REMOVED,
        changes: { relationId: relation.id, type: relation.type, source: relation.source, target: relation.target },
        createdAt: now,
      });
      // Detaching the last unfinished child can finish the container: the set
      // of children that matters is the one *after* the removal
      // (commands/rollup.mjs).
      if (relation.type === RELATION_TYPE.PARENT) advanceContainer(ctx, relation.source, now);
      return { removed: true, relation };
    },
    { op: "relations.remove" },
  );
}

/**
 * Everything around one task: its edges, its parent chain and its blockers.
 *
 * `parentChain` is the card's **ancestor and descendant ids, either direction**
 * — the set a `blocks` edge to or from this card would be refused on
 * (`domain/relation.mjs#isOnSameParentChain`, `0019_block_chain.sql`). It is
 * read here, on the same response the drawer already fetches when it opens, so
 * the prerequisite picker's candidate list can be filtered by the board's own
 * answer instead of by a second graph walk in the browser. The picker offered
 * ancestors before this existed; the refusal was the only half that was built
 * (T-20261015-104813).
 *
 * @param {object} ctx
 * @param {{taskId: string}} input
 */
export function listRelations(ctx, input) {
  const task = loadTask(ctx, input.taskId);
  return {
    taskId: task.id,
    relations: ctx.repos.relations.listByTask(task.id),
    children: ctx.repos.relations.listChildren(task.id),
    ancestors: ctx.repos.relations.listAncestors(task.id),
    // The epic drawer lists **every** card below this one, not just the one-hop
    // `children` edges: the walk is the recursive mirror of `ancestors`, so a
    // grandchild is a row too. Kept beside the edge reads because it is the same
    // graph answered as cards (id + title) rather than as relations.
    descendants: ctx.repos.relations.listDescendants(task.id),
    blockedBy: ctx.repos.relations.listBlockerOf(task.id),
    blocks: ctx.repos.relations.listBlockedBy(task.id),
    parentChain: parentChainOf(ctx.repos.relations.listParentEdges(), task.id),
  };
}
