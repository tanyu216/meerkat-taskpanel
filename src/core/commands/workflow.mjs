/**
 * The board's workflow tick — the snapshot assembly around the pure decisions in
 * `domain/workflow.mjs`.
 *
 * The board owns the *decisions* (reconcile notices, review outcomes, review
 * dispatch); the loop owns their *execution*: it creates the review card, moves
 * the original, comments, writes the markers and closes the review card last.
 * This use-case is the seam between the two: it performs the board's own
 * container reconcile, reads the complete decision snapshot, and returns the
 * plan the loop applies. It deliberately performs **no review writes** — an action in
 * the plan is a decision, not an effect.
 */

import { reportToWire, taskToWire } from "../../foundation/wire.mjs";
import { acceptanceReady } from "./acceptance.mjs";
import { liveSessionTaskIds } from "./agent-sessions.mjs";
import {
  isReviewCard,
  parseReviewVerdict,
  planWorkflowTick,
  roundOf,
} from "../domain/workflow.mjs";
import { reconcileContainers } from "./rollup.mjs";
import { STATUS } from "../domain/enums.mjs";

/**
 * One board-side workflow tick.
 *
 * @param {object} ctx
 * @param {{
 *   assignee?: string|null,
 *   reviewAgingMs?: number,
 *   reworkMaxRounds?: number,
 *   evolutionSliceRounds?: number,
 *   evolutionMaxRounds?: number,
 *   maxActions?: number,
 *   dryRun?: boolean,
 * }} [input]
 * @returns {{
 *   dryRun: boolean,
 *   scanned: number,
 *   actions: object[],
 *   workflow: {alerts: object[], actions: object[], changes: object[], summary: object},
 * }}
 */
export function workflowTick(ctx, input = {}) {
  const dryRun = input.dryRun === true;
  const reconcile = reconcileContainers(ctx, { dryRun });

  // The workflow decisions need a *complete* snapshot: dispatch and
  // auto-accept rest on "this round has no open review", and a capped read
  // cannot prove an absence. The loop's `--board-limit` stays a cap on the
  // lanes where it is only a cost bound (question, routing; the SLA snapshot
  // was scoped the same way in TP-0211); this read is not capped.
  // `listWorkflowSnapshot` keeps it bounded by live work instead of board
  // history, so a large archive cannot starve the decisions.
  const snapshot = ctx.repos.tasks.listWorkflowSnapshot();

  const lookup = (kind, id) => ctx.repos.dictionary.getById(kind, id);
  const parents = new Map(
    ctx.repos.relations.listParentEdges().map((edge) => [edge.target, edge.source]),
  );
  // The same live-session predicate the HTTP surface serves, so a local
  // `workflow` snapshot cannot report a different `live_session` from a read.
  const liveSessions = liveSessionTaskIds(ctx.repos, snapshot.map((task) => task.id));
  const tasks = snapshot.map((task) =>
    taskToWire(task, {
      lookup,
      parentId: parents.get(task.id) ?? null,
      acceptanceReady: acceptanceReady(ctx, task),
      liveSession: liveSessions.has(task.id),
    }),
  );

  // 0032 — the current-round delivery report for every in_review non-review
  // card. The planner needs its `acceptance` list to decide whether an
  // auto-accept or an APPROVE is safe *before* the write gate refuses it.
  const reportsByRef = {};
  for (let i = 0; i < snapshot.length; i += 1) {
    const card = tasks[i];
    if (isReviewCard(card) || card.status !== STATUS.IN_REVIEW) continue;
    const ref = String(card.identifier ?? "");
    if (ref === "") continue;
    const report = ctx.repos.reports.latestForRound(snapshot[i].id, snapshot[i].deliveryRound);
    if (report === null || report === undefined) continue;
    reportsByRef[ref] = reportToWire(report, { lookup });
  }

  // A verdict is the review card's report for its OWN current delivery round
  // (`delivery_round`), not the round it audits (`review_round`): every report
  // is stamped with the card's own round, and a fresh review card's own round
  // is 1 even when it audits the original's round 2+. `in_progress` is read too:
  // a reviewer may have delivered before the loop moved the card out of review,
  // and dropping that report re-dispatched a fresh reviewer forever (QT-0136).
  // The report is still round-scoped, so an earlier attempt cannot leak in.
  const verdicts = {};
  for (let i = 0; i < snapshot.length; i += 1) {
    const card = tasks[i];
    if (!isReviewCard(card)) continue;
    if (card.status !== STATUS.IN_REVIEW && card.status !== STATUS.IN_PROGRESS) continue;
    const ref = String(card.identifier ?? "");
    if (ref === "") continue;
    const reports = ctx.repos.reports
      .listByTask(snapshot[i].id)
      .map((report) => reportToWire(report, { lookup }));
    verdicts[ref] = parseReviewVerdict(reports, roundOf(card));
  }

  const assignee =
    typeof input.assignee === "string" && input.assignee.trim() !== ""
      ? input.assignee.trim()
      : null;

  // TP-0597 — the rework breaker's count derives from the applied-rejection
  // record rows, not from the `meta.review_rejects` mirror: one timeline
  // serves both the human and the guard. One grouped read for the whole
  // snapshot, mapped to the planner's identifier keys.
  const rejectCounts = ctx.repos.comments.countAppliedRejections(snapshot.map((task) => task.id));
  const reworkRejectsByRef = {};
  for (let i = 0; i < snapshot.length; i += 1) {
    const ref = String(snapshot[i].identifier ?? "");
    if (ref === "") continue;
    reworkRejectsByRef[ref] = rejectCounts[snapshot[i].id] ?? 0;
  }

  // Read every project (archived included: it can still own in-flight cards) so
  // dispatch can see their gates from the snapshot alone.
  const projects = ctx.repos.projects.list({ includeArchived: true });
  // `project.meta.review_gate` — the gate whose affected checks the reviewer runs.
  // The board does not validate it; the reviewer's lane allowlist is what can run it.
  const projectGates = Object.fromEntries(
    projects.map((project) => {
      const gate = project.meta?.review_gate;
      return [project.id, typeof gate === "string" && gate.trim() !== "" ? gate.trim() : null];
    }),
  );

  // ADR 0027 — an increment's content hash includes the `blocks` structure by
  // relative index, so the planner reads the whole dependency graph. It is the
  // same read the cycle guard uses, and it is small: relations, not cards.
  const blockEdges = ctx.repos.relations.listBlockEdges();

  const workflow = planWorkflowTick({
    tasks,
    verdicts,
    reportsByRef,
    reworkRejectsByRef,
    blockEdges,
    reconcileActions: reconcile.actions,
    config: {
      assignee,
      projectGates,
      reviewAgingMs: input.reviewAgingMs,
      reworkMaxRounds: input.reworkMaxRounds,
      // ADR 0027 — the loop's evolution defaults. The planner falls back to
      // the code default only when a card froze no value *and* the loop sent
      // none; the route and `issue reconcile` are the seam that carries them.
      evolutionSliceRounds: input.evolutionSliceRounds,
      evolutionMaxRounds: input.evolutionMaxRounds,
      maxActions: input.maxActions,
      // 0038 — the card's own `acceptance_mode` is the whole decision; there is
      // no board-level policy and no loop-side advisory copy to merge.
    },
    now: ctx.now(),
  });

  return {
    dryRun: reconcile.dryRun,
    scanned: reconcile.scanned,
    actions: reconcile.actions,
    workflow,
  };
}
