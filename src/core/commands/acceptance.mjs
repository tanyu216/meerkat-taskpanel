/**
 * The acceptance guards shared by `moveStatus` and `deliver`.
 *
 * Two questions, in a fixed order, because a caller must be told the *first*
 * reason a write is refused:
 *
 *   1. **May this writer accept?** `assertAcceptanceAuthority` reads the card's
 *      acceptance mode; a review card is the one structural override. See
 *      `domain/acceptance-mode.mjs`.
 *   2. **Is the card ready to be accepted?** Every reviewed card (`auto` or
 *      `human`) owes a **current-round** `APPROVE`. A `human` card additionally
 *      needs its current-round review finished, because the loop records the
 *      verdict and closes the review before the person closes. An `auto` card's
 *      human fallback may apply the `APPROVE` while the review card is still
 *      open; the loop's later `already_approved` pass closes it. The loop is
 *      deliberately not held to the pending check: its protocol is "move the
 *      original first, close the review card last".
 *
 * The children-terminal gate is the third, and applies to `in_review` as well as
 * `done` — it is not part of "acceptance" (a delivery to review is not an
 * acceptance), so it is a separate function the two commands call before the
 * delivery gate.
 */

import { DICTIONARY_KIND, EVIDENCE_KIND } from "../../foundation/board-vocabulary.mjs";
import { ACCEPTANCE_TRUNCATION_MARKER, HUMAN_KIND, UNKNOWN_VALUE } from "../../foundation/constants.mjs";
import { DomainError, ERROR_CODE, isDomainError } from "../../foundation/errors.mjs";
import { isTerminalStatus } from "../domain/status.mjs";
import {
  ACCEPTANCE_MODE,
  acceptanceAuthorityFor,
  assertAcceptanceAuthority,
  cardAcceptanceOf,
} from "../domain/acceptance-mode.mjs";
import { parseReviewVerdict } from "../domain/workflow.mjs";
import { coverageOf, unsupportedClaimsOf } from "../domain/acceptance.mjs";
import { normalizeName } from "../domain/dictionary.mjs";
import { COMMIT_SHA_PATTERN, evidenceFromJson, evidenceHasCommand } from "../domain/report.mjs";
import { evolutionCriteriaOf, evolutionVerdictGapOf } from "../domain/evolution.mjs";
import { isContainerKind, STATUS, TASK_KIND } from "../domain/enums.mjs";
import { assertEpicRollupReady, assertRollupCoverage } from "./rollup.mjs";

/**
 * Refuse a writer that may not accept this card under the card's own mode.
 *
 * 0038 — scope is gone: the card's `acceptance_mode` names who closes it. The
 * one structural override is the review card itself (its reviewer reports a
 * verdict; the acceptor closes it).
 *
 * **The authority is the evidence, not the kind.** An `agent` card is closed by
 * anyone who did not write the current-round APPROVE; a review card the same.
 * Declaring a kind therefore buys no right to accept — which is what makes the
 * board's own `system` kind harmless to keep.
 *
 * @param {object} ctx
 * @param {object} task
 * @param {{kind?: string, id?: string}} actor
 */
export function assertAcceptance(ctx, task, actor) {
  const authority = acceptanceAuthorityFor(task);
  return assertAcceptanceAuthority(actor, {
    mode: authority.mode,
    reviewCard: authority.isReview,
    actorId: actorRowId(ctx, actor),
    verdictAuthorId: verdictAuthorIdFor(ctx, task),
  });
}

/**
 * The actor row id behind an `--agent` name, or `null`.
 *
 * Two identity spellings meet here: the command layer carries the raw name
 * (`--agent Reviewer`), while `task_reports.author_id` is a row id. Comparing
 * the two as strings is how a review would be "closed by its own reviewer" and
 * pass. The lookup is **exact after normalisation** — no fuzzy match, because
 * verification must not equate two different people — and it never writes: an
 * actor that has not written before cannot be the author of a stored verdict.
 *
 * @param {object} ctx
 * @param {{kind?: string, id?: string}|null|undefined} actor
 * @returns {string|null}
 */
function actorRowId(ctx, actor) {
  const name = typeof actor?.id === "string" ? normalizeName(actor.id) : "";
  if (name === "") return null;
  const row = ctx.repos.dictionary
    .list()
    .find((entry) => normalizeName(entry.displayName) === name);
  return row?.id ?? null;
}

/**
 * The actor whose verdict decides who may close this card.
 *
 * - a review card: its own report for the current round — the verdict the
 *   reviewer wrote;
 * - an original card: the author of the review card's APPROVE (see
 *   `approvedReview`), or nothing when no verdict exists yet.
 *
 * A `null` answer means "no verdict to exclude", which is the honest reading of
 * a card no review has reached.
 */
function verdictAuthorIdFor(ctx, task) {
  if (task.reviewOfId !== null && task.reviewOfId !== undefined) {
    // A review card's verdict is its own report for the current round. The
    // stored row is the authority: it was resolved when the verdict was written,
    // so the comparison needs no second spelling of the same name.
    return ctx.repos.reports.latestForRound(task.id, task.deliveryRound)?.authorId ?? null;
  }
  return approvedReview(ctx, task)?.verdict.report?.authorId ?? null;
}

/**
 * A delivery that cites a path must also cite the commit it was made in.
 *
 * A path anchor is a claim about the working tree. An uncommitted tree can be
 * stashed, reset or overwritten before the reviewer reads it, so the board
 * refuses the report unless the same evidence names the commit that contains
 * the work. This is the *shape* half: core cannot shell out to git
 * (`test/core/domain/purity.test.mjs`), so the reviewer verifies that the sha
 * resolves and that every path exists at it (`skills/reviewer/references/review-protocol.md`, step 4).
 *
 * Review cards are exempt: their path anchors name places the reviewer read,
 * not work they produced. An epic is exempt too — a container has no working
 * tree of its own, and its rollup evidence is one representative anchor per
 * done child, each taken from a child report that passed this gate.
 *
 * @param {object} task
 * @param {object|null|undefined} report the prepared or stored report
 * @returns {true}
 * @throws {DomainError} DELIVERY_NEEDS_COMMIT
 */
export function assertDeliveryCommitAnchor(task, report) {
  if (task?.reviewOfId !== null && task?.reviewOfId !== undefined) return true;
  if (isContainerKind(task?.kind)) return true;

  const items = evidenceFromJson(report?.evidence).items;
  const pathAnchors = items
    .filter((anchor) => anchor?.kind === EVIDENCE_KIND.PATH && typeof anchor.path === "string" && anchor.path.trim() !== "")
    .map((anchor) => anchor.path);
  if (pathAnchors.length === 0) return true;

  const hasCommit = items.some(
    (anchor) =>
      anchor?.kind === EVIDENCE_KIND.COMMIT &&
      typeof anchor.sha === "string" &&
      COMMIT_SHA_PATTERN.test(anchor.sha),
  );
  if (hasCommit) return true;

  throw new DomainError(ERROR_CODE.DELIVERY_NEEDS_COMMIT, {
    message:
      `${task?.identifier ?? "the card"}: a delivery that cites a path must also cite the ` +
      "commit it was made in — an uncommitted tree can disappear before the review reads it",
    details: {
      taskId: task?.id ?? null,
      identifier: task?.identifier ?? null,
      round: report?.round ?? task?.deliveryRound ?? null,
      pathAnchors,
    },
    hint: {
      fix:
        'commit the work, then add {"kind":"commit","sha":"<sha>"} to the report evidence ' +
        "(taskctl report template <ref> --commit <sha>); put the commit anchor before any " +
        "path anchor so bounding cannot drop it",
    },
  });
}

/**
 * A `met` claim must name its anchor in the report it is written in.
 *
 * The acceptance gate runs the same rule when the card is closed, but by then
 * the report is frozen: it binds a round, and a round can only be repaired by
 * delivering a new one — after a whole review has already been spent on it. A
 * report that can never be accepted is cheaper to refuse at the writer.
 *
 * Only `met` is judged. `not_met`/`partial` are honest progress, and an item a
 * worker cannot anchor can say so instead of claiming it.
 *
 * @param {object} task
 * @param {object|null|undefined} report the prepared or stored report
 * @returns {true}
 * @throws {DomainError} ACCEPTANCE_INCOMPLETE
 */
export function assertDeliveryEvidenceAnchors(task, report) {
  if (task?.reviewOfId !== null && task?.reviewOfId !== undefined) return true;
  if (isContainerKind(task?.kind)) return true;
  if (cardAcceptanceOf(task?.acceptanceMode) === ACCEPTANCE_MODE.OFF) return true;

  const evidence = evidenceFromJson(report?.evidence).items;
  const unsupported = unsupportedClaimsOf({ reportItems: report?.acceptance ?? [], evidence });
  if (unsupported.length === 0) return true;

  throw new DomainError(ERROR_CODE.ACCEPTANCE_INCOMPLETE, {
    message:
      `${task?.identifier ?? "the card"}: ${unsupported.length} met acceptance item(s) name no ` +
      "evidence anchor — a report that cannot be accepted is refused before it is written",
    details: {
      taskId: task?.id ?? null,
      identifier: task?.identifier ?? null,
      source: "delivery",
      round: report?.round ?? task?.deliveryRound ?? null,
      unsupported,
    },
    hint: {
      fix:
        "cite the anchor in the note, e.g. a met item's note ends with (evidence[1]); mark it " +
        "not_met or partial instead if there is nothing to point at",
    },
  });
}

/**
 * A review card's report must be written by its assigned reviewer (or a human).
 *
 * Defense-in-depth on the write path (TP-0568): catching an agent author
 * mismatch where the report is written turns a silent verdict-application
 * deadlock into an immediate refusal with the exact `--agent` flag to retry.
 * Comparison uses resolved `actors.id` row ids directly (`===`), never a
 * case-insensitive name match; human authors and unassigned review cards are
 * exempt.
 *
 * @param {object} ctx
 * @param {object} task the card receiving the report
 * @param {object|null|undefined} report the prepared report (with `authorKind` and `authorId`)
 * @returns {true}
 * @throws {DomainError} REVIEW_AUTHOR_MISMATCH
 */
export function assertVerdictAuthor(ctx, task, report) {
  if (task?.reviewOfId === null || task?.reviewOfId === undefined) return true;
  if (task.assigneeId === null || task.assigneeId === undefined) return true;
  if (report?.authorKind === HUMAN_KIND) return true;
  if (report?.authorId === task.assigneeId) return true;

  const assigneeEntry = ctx.repos.dictionary.getById(DICTIONARY_KIND.ASSIGNEE, task.assigneeId);
  const authorEntry =
    typeof report?.authorId === "string" && report.authorId !== ""
      ? ctx.repos.dictionary.getById(DICTIONARY_KIND.ASSIGNEE, report.authorId)
      : null;
  const expectedName = assigneeEntry?.displayName ?? task.assigneeId;
  const receivedName = authorEntry?.displayName ?? report?.authorId ?? null;

  throw new DomainError(ERROR_CODE.REVIEW_AUTHOR_MISMATCH, {
    message:
      `${task.identifier ?? "the review card"}: review report author (${receivedName ?? UNKNOWN_VALUE}) ` +
      `does not match the assigned reviewer (${expectedName})`,
    details: {
      taskId: task.id ?? null,
      identifier: task.identifier ?? null,
      expected: expectedName,
      expectedId: task.assigneeId,
      received: receivedName,
      receivedId: report?.authorId ?? null,
      authorKind: report?.authorKind ?? null,
    },
    hint: {
      fix: `this review card is assigned to ${expectedName}; carry --agent ${expectedName} on the write`,
    },
  });
}

/**
 * A review card's `VERDICT: APPROVE` must be one the board can act on.
 *
 * The reviewer's evidence gate (`assertReviewEvidence`) judges the **review's**
 * own report; the close gate (`assertAcceptanceCoverage`) judges the
 * **original's** delivery report. Both must pass for the card to reach `done`,
 * but only the first was checked when the verdict was written — so an APPROVE
 * could be recorded over a delivery that can never be accepted. That state has
 * no exit: the report binds its round, the round only moves by delivering a new
 * one, and nothing asks the worker to deliver again.
 *
 * So the verdict is judged at the writer: if the original's current-round
 * report cannot close it, the reviewer is told to REJECT instead. Only `agent`
 * is judged — that is the mode the loop turns an APPROVE into `done` for; an
 * `off` verdict moves nothing, and a `human` verdict is recorded for a person.
 *
 * @param {object} ctx
 * @param {object} reviewCard the card delivering the verdict
 * @param {object|null|undefined} report the prepared review report
 * @returns {true}
 * @throws {DomainError} ACCEPTANCE_INCOMPLETE
 */
export function assertOriginalDeliverable(ctx, reviewCard, report) {
  if (reviewCard?.reviewOfId === null || reviewCard?.reviewOfId === undefined) return true;
  const verdict = parseReviewVerdict([report], report?.round ?? reviewCard.deliveryRound ?? null);
  if (verdict.ok !== true || verdict.verdict !== "APPROVE") return true;

  const original = ctx.repos.tasks.requireAnyRef(reviewCard.reviewOfId);
  if (cardAcceptanceOf(original.acceptanceMode) === ACCEPTANCE_MODE.OFF) return true;

  try {
    assertAcceptanceCoverage(ctx, original);
  } catch (err) {
    if (err?.code !== ERROR_CODE.ACCEPTANCE_INCOMPLETE) throw err;
    // The board's own words are kept (the reviewer needs the item list, and
    // `source: "delivery"` is what it is); only the fix is re-aimed.
    throw new DomainError(ERROR_CODE.ACCEPTANCE_INCOMPLETE, {
      message:
        `${err.message} — an APPROVE over it would leave ${original.identifier} in in_review ` +
        "for ever",
      details: { ...err.details, blockedApproval: reviewCard.identifier ?? null },
      hint: {
        fix:
          `write VERDICT: REJECT instead, and name the blocking item(s) as findings: ` +
          `${original.identifier}'s round ${original.deliveryRound} report can never be ` +
          "accepted, so the worker must deliver a new round before any approval can land",
      },
      cause: err,
    });
  }
  // ADR 0027 §6.1 — an evolution's APPROVE is judged on the reviewer's own
  // answers, not on the rollup the producer wrote: every frozen criterion is
  // `met`, no criterion is `not_applicable`, and every `command:` criterion
  // carries a successful run in the report's anchors. This refusal is the
  // reviewer's to repair in place (run the command, answer `met`, or REJECT), so
  // it keeps its own hint instead of the "the delivery can never close" one.
  assertEvolutionVerdict(original, report?.acceptance, evidenceFromJson(report?.evidence).items);
  return true;
}

/**
 * Does the current-round delivery report cover the card's frozen baseline?
 *
 * This is the 0032 acceptance gate. A review card is exempt here — its evidence
 * is the APPROVE report checked by {@link assertReviewEvidence}. A card with an
 * empty baseline is vacuously covered (the migration grandfather and the
 * "creator wrote no criteria" case); the guarantee is that a non-empty baseline
 * can never be shortened, not that every card must have one.
 *
 * `deliver(to: done)` passes the report it is about to insert, because that row
 * does not exist in the repository yet; every other caller reads the current
 * round from the repository.
 *
 * @param {object} ctx
 * @param {object} task
 * @param {{report?: object}} [options]
 */
export function assertAcceptanceCoverage(ctx, task, options = {}) {
  if (task.reviewOfId !== null && task.reviewOfId !== undefined) return true;
  // 0033 — a container's acceptance facts are its children's, not its own
  // `acceptance_json` (which stays informational). The container owes a
  // current-round rollup that covers every child; an evolution's rollup must
  // also answer each frozen criterion (ADR 0027).
  if (isContainerKind(task.kind)) {
    // A `deliver` call passes the report it is about to insert; any other caller
    // reads the current round from the repository.
    if (options.report !== undefined && options.report !== null) {
      assertRollupCoverage(
        ctx,
        task,
        options.report.acceptance,
        evidenceFromJson(options.report.evidence).items,
      );
      return true;
    }
    return assertEpicRollupReady(ctx, task);
  }
  // An empty baseline is vacuously covered — the migration grandfather and the
  // "the creator wrote no criteria" case. It needs no report: the guarantee is
  // that a non-empty baseline cannot be shortened, not that every card has one.
  if (!Array.isArray(task.acceptance) || task.acceptance.length === 0) return true;

  const supplied = options.report !== undefined && options.report !== null;
  const report = supplied ? options.report : deliveryReportFor(ctx, task);
  if (report === null) {
    throw new DomainError(ERROR_CODE.ACCEPTANCE_UNVERIFIED, {
      message:
        `${task.identifier} has an acceptance baseline but no delivery report for round ` +
        `${task.deliveryRound}`,
      details: {
        taskId: task.id,
        identifier: task.identifier,
        round: task.deliveryRound,
        waived:
          task.reportWaiverRound !== null &&
          task.reportWaiverRound !== undefined &&
          Number(task.reportWaiverRound) === Number(task.deliveryRound),
      },
      hint: {
        fix:
          "write the current round's report (taskctl issue deliver <ref> --report-file -); " +
          "a --no-report waiver is not acceptance evidence",
      },
    });
  }

  assertCoverageOrThrow({
    task,
    baseline: task.acceptance,
    reportItems: report.acceptance,
    source: "delivery",
    evidence: evidenceFromJson(report.evidence).items,
    // Every reviewed card (`auto` or `human`) is checked by a second pair of
    // eyes; only `off` keeps the lighter contract.
    requireEvidence: cardAcceptanceOf(task.acceptanceMode) !== ACCEPTANCE_MODE.OFF,
  });
  return true;
}

/** The current-round report, or `null` when there is none (0035: any row counts). */
function deliveryReportFor(ctx, task) {
  return ctx.repos.reports.latestForRound(task.id, task.deliveryRound) ?? null;
}

/** The coverage arithmetic + the refusal. Shared by the delivery and review gates. */
function assertCoverageOrThrow({
  task,
  baseline,
  reportItems,
  source,
  review = null,
  evidence = [],
  requireEvidence = false,
}) {
  const coverage = coverageOf({ baseline, reportItems, includeExtras: true });
  // A `met` that names no anchor is a recollection, not evidence. Structural:
  // it forces the pointer, not the truth of the pointer.
  const unsupported = requireEvidence
    ? unsupportedClaimsOf({ reportItems, evidence })
    : [];
  if (coverage.ok && unsupported.length === 0) return;
  const reviewRef =
    review === null ? null : { identifier: review.identifier, status: review.status };
  const parts = [];
  if (coverage.missing.length > 0) parts.push(`${coverage.missing.length} missing`);
  if (coverage.blocking.length > 0) parts.push(`${coverage.blocking.length} blocking`);
  if (unsupported.length > 0) parts.push(`${unsupported.length} without evidence`);
  // A frozen criterion that had to be shortened says so in its own text. The
  // refusal must name that, or the writer reads a fragment, repeats the
  // reviewer's full sentence, and is refused again with no way to see why.
  const truncated = coverage.missing.filter((item) =>
    item.text.endsWith(ACCEPTANCE_TRUNCATION_MARKER),
  );
  const baseFix =
    source === "review"
      ? "the review report must answer every baseline criterion and point each met item at its evidence; REJECT instead of approving an incomplete report"
      : "answer every baseline criterion with met/not_applicable (not_applicable needs a note); a met item needs a note naming its anchor, e.g. evidence[1]";
  throw new DomainError(ERROR_CODE.ACCEPTANCE_INCOMPLETE, {
    message:
      `${task.identifier}: ${parts.join(", ")} acceptance item(s) for delivery round ` +
      `${task.deliveryRound}`,
    details: {
      taskId: task.id,
      identifier: task.identifier,
      source,
      round: task.deliveryRound,
      ...(reviewRef === null ? {} : { review: reviewRef }),
      missing: coverage.missing.map((item) =>
        item.text.endsWith(ACCEPTANCE_TRUNCATION_MARKER) ? { ...item, truncated: true } : item,
      ),
      blocking: coverage.blocking,
      unsupported,
      extra: coverage.extra,
      ...(truncated.length === 0 ? {} : { truncated: truncated.map((item) => item.text) }),
      // Per unmatched report key: its own spelling, the folded key, and the
      // frozen criterion it most plausibly meant. Diagnostic only — the verdict
      // is `missing`/`blocking` above; this is what makes a one-character slip
      // visible without a second rework round.
      mismatches: coverage.mismatches,
    },
    hint: {
      fix:
        truncated.length === 0
          ? baseFix
          : `${truncated.length} missing criterion(s) were shortened when they were frozen ` +
            `(the stored text ends with "${ACCEPTANCE_TRUNCATION_MARKER.trim()}"); copy the ` +
            `stored text verbatim (taskctl report template ${task.identifier}); ${baseFix}`,
    },
  });
}

/**
 * The evolution half of an APPROVE (ADR 0027 §6.1).
 *
 * The generic coverage gate asks "is every baseline item answered?"; this one
 * asks the three questions a frozen evolution brief adds:
 *
 *   1. no criterion may be `not_applicable` — a cancelled child is not proof;
 *   2. every criterion must be `met`, not `partial`/`not_met`;
 *   3. a `command:<cmd>` criterion is met only by a report anchor whose `cmd` is
 *      that command and whose `exit_code` is 0 — the reviewer ran it, and a
 *      failed run in the anchors is not evidence.
 *
 * Only an `evolution` is judged; every other kind returns untouched. The gap
 * arithmetic lives in `domain/evolution.mjs#evolutionVerdictGapOf` so the pure
 * rule has one home and the service only decides when it is asked.
 *
 * @param {object} task the evolution card (the original, not the review card)
 * @param {unknown[]|undefined} items the report's acceptance answers
 * @param {unknown[]|undefined} evidence the same report's evidence anchors
 * @returns {true}
 * @throws {DomainError} ACCEPTANCE_INCOMPLETE
 */
function assertEvolutionVerdict(task, items, evidence) {
  if (task?.kind !== TASK_KIND.EVOLUTION) return true;
  const evolution = task.evolution ?? {};
  const gap = evolutionVerdictGapOf({
    criteria: evolutionCriteriaOf(evolution),
    evaluation: evolution.evaluation ?? {},
    items,
    evidence,
  });
  if (gap.ok) return true;

  const parts = [];
  if (gap.missingCriteria.length > 0) parts.push(`${gap.missingCriteria.length} unanswered`);
  if (gap.notApplicableCriteria.length > 0) {
    parts.push(`${gap.notApplicableCriteria.length} answered not_applicable`);
  }
  if (gap.unmetCriteria.length > 0) parts.push(`${gap.unmetCriteria.length} not met`);
  if (gap.missingCommandCriteria.length > 0) {
    parts.push(`${gap.missingCommandCriteria.length} command(s) with no recorded run`);
  }
  if (gap.failedCommandCriteria.length > 0) {
    parts.push(`${gap.failedCommandCriteria.length} command run(s) that did not exit 0`);
  }
  // The one reason the wire distinguishes: an N/A is its own refusal (the
  // cancelled-child shape), and every other gap is the evaluation missing.
  // Unmet/partial alone is the ordinary coverage shape, and keeps no reason.
  const reason =
    gap.notApplicableCriteria.length > 0
      ? "evolution_criterion_na"
      : gap.missingCriteria.length > 0 ||
          gap.missingCommandCriteria.length > 0 ||
          gap.failedCommandCriteria.length > 0
        ? "evolution_evaluation_missing"
        : undefined;

  throw new DomainError(ERROR_CODE.ACCEPTANCE_INCOMPLETE, {
    message:
      `${task.identifier}: a frozen evolution criterion is not satisfied — ${parts.join(", ")}`,
    details: {
      taskId: task.id,
      identifier: task.identifier,
      source: "review",
      round: task.deliveryRound,
      criterionCount: gap.criterionCount,
      ...(reason === undefined ? {} : { reason }),
      missing: gap.missingCriteria,
      notApplicable: gap.notApplicableCriteria,
      unmet: gap.unmetCriteria,
      missingCommand: gap.missingCommandCriteria,
      failedCommand: gap.failedCommandCriteria,
      ...(gap.duplicateCriteria.length === 0 ? {} : { duplicate: gap.duplicateCriteria }),
    },
    hint: {
      fix:
        gap.notApplicableCriteria.length > 0
          ? "a frozen criterion cannot be not_applicable — prove it, or write VERDICT: REJECT and name what is missing"
          : "run each frozen command in the project directory, record it as a " +
            '{kind:"command", cmd, exit_code} anchor with exit_code 0, answer every ' +
            "criterion met, or write VERDICT: REJECT",
    },
  });
}

/**
 * The current-round review whose verdict is an `APPROVE`, with that verdict.
 *
 * One definition of "the verdict" for both questions this module answers: the
 * evidence gate (`assertReviewEvidence`) and the authority gate (who may close —
 * never the agent that wrote the verdict). Two readers of one fact, so they
 * cannot disagree about which review made the card closable.
 *
 * A review card has no review of its own: it is flow B, and its own report is
 * the verdict. The caller answers that case directly.
 *
 * @param {object} ctx
 * @param {object} task the original card
 * @returns {{review: object, verdict: object}|null}
 */
export function approvedReview(ctx, task) {
  if (task.reviewOfId !== null && task.reviewOfId !== undefined) return null;
  for (const review of currentRoundReviews(ctx, task)) {
    if (review.status !== STATUS.IN_REVIEW && review.status !== STATUS.DONE) continue;
    const verdict = parseReviewVerdict(
      ctx.repos.reports.listByTask(review.id),
      review.deliveryRound ?? null,
    );
    if (verdict.ok === true && verdict.verdict === "APPROVE") return { review, verdict };
  }
  return null;
}

/**
 * Does a reviewed card have the evidence its mode promised?
 *
 * The evidence is a **current-round** review card with an `APPROVE` verdict.
 * An open review that already carries the verdict passes here: the loop's
 * protocol is to move the original first and close the review card last. The
 * human pending check that follows still makes a human wait for the card to be
 * closed, because a human should not accept over an open review.
 *
 * A review card itself is never held to this rule (it is flow B and is forced to
 * `acceptance_mode = off`), but the guard is repeated here so a raw row cannot
 * produce a chain.
 *
 * @param {object} ctx
 * @param {object} task
 */
export function assertReviewEvidence(ctx, task) {
  if (task.reviewOfId !== null && task.reviewOfId !== undefined) return true;

  const reviews = currentRoundReviews(ctx, task);
  const approved = approvedReview(ctx, task);
  if (approved !== null) {
    const approvedReview = approved.review;
    const approvedVerdict = approved.verdict;
    // 0032 — an APPROVE is only evidence when its report answers every criterion
    // of the original (and of the review card's own copied baseline). A reviewer
    // that writes `VERDICT: APPROVE` over a report that never mentions half the
    // baseline has not accepted the work.
    const verdictEvidence = evidenceFromJson(approvedVerdict.report?.evidence).items;
    assertCoverageOrThrow({
      task,
      baseline: task.acceptance,
      reportItems: approvedVerdict.report?.acceptance,
      source: "review",
      review: approvedReview,
      evidence: verdictEvidence,
      requireEvidence: true,
    });
    if (approvedReview !== null) {
      assertCoverageOrThrow({
        task: approvedReview,
        baseline: approvedReview.acceptance,
        reportItems: approvedVerdict.report?.acceptance,
        source: "review",
        review: approvedReview,
        evidence: verdictEvidence,
        requireEvidence: true,
      });
    }
    // ADR 0027 §6.1 — the evolution's own verdict gate. It reads the reviewer's
    // answers, so it is judged where the verdict is read, not on the rollup.
    assertEvolutionVerdict(task, approvedVerdict.report?.acceptance, verdictEvidence);
    // The reviewer's own run: an APPROVE with no command anchor is a reading of
    // the delivery report, not an independent verification of it.
    if (!evidenceHasCommand(verdictEvidence)) {
      throw new DomainError(ERROR_CODE.ACCEPTANCE_INCOMPLETE, {
        message:
          `${task.identifier}: the APPROVE on ${approvedReview?.identifier ?? "the review card"} ` +
          "carries no command evidence for the reviewer's own run",
        details: {
          taskId: task.id,
          identifier: task.identifier,
          source: "review",
          round: task.deliveryRound,
          ...(approvedReview === null
            ? {}
            : { review: { identifier: approvedReview.identifier, status: approvedReview.status } }),
          reason: "no_command_evidence",
        },
        hint: {
          fix:
            "run the project's gate (or any command) and record it as a {kind:\"command\", cmd, exit_code} anchor; " +
            "REJECT instead if it cannot be run",
        },
      });
    }
    return true;
  }

  const open = reviews.filter((review) => !isTerminalStatus(review.status));
  if (open.length > 0) {
    throw new DomainError(ERROR_CODE.REVIEW_PENDING, {
      message:
        `${task.identifier} still has ${open.length} open review card(s) for delivery round ` +
        `${task.deliveryRound}: ${open.map((review) => review.identifier).join(", ")}`,
      details: {
        taskId: task.id,
        identifier: task.identifier,
        round: task.deliveryRound,
        pending: open.map((review) => ({ identifier: review.identifier, status: review.status })),
      },
      hint: {
        fix: "let the review finish, or cancel an abandoned review card",
      },
    });
  }

  throw new DomainError(ERROR_CODE.REVIEW_REQUIRED, {
    message:
      `${task.identifier} requires an approved review for delivery round ${task.deliveryRound}`,
    details: {
      taskId: task.id,
      identifier: task.identifier,
      round: task.deliveryRound,
      acceptanceMode: cardAcceptanceOf(task.acceptanceMode),
    },
    hint: {
      fix:
        "let the loop dispatch a review, or a human may waive it: " +
        'taskctl issue update <ref> --acceptance-mode off --reason "<why>"',
    },
  });
}

/**
 * Require the review evidence each mode promises.
 *
 * `off` owes nothing. `auto` owes a current-round APPROVE; a human may close it
 * as a fallback even while the loop has not yet closed the review card, because
 * the loop's later `already_approved` pass closes that card. `human` owes the
 * APPROVE *and* a finished review card: `record_verdict` records the verdict and
 * closes the review before the person closes.
 *
 * Only a human closer is pending-checked for `human` mode. A `system`/agent
 * `auto` acceptance is the loop's own sequence (original-then-review); gating it
 * here would refuse the sequence it is designed to perform.
 *
 * @param {object} ctx
 * @param {object} task
 * @param {{kind?: string, id?: string}} actor
 */
export function assertReviewReady(ctx, task, actor) {
  const readiness = reviewReadiness(ctx, task, actor);
  if (readiness.ready) return true;
  throw readiness.error;
}

/**
 * The **non-throwing** form of {@link assertReviewReady}: does this writer's
 * `→ done` pass the review gate yet?
 *
 * One predicate, two readers. The command path throws the refusal (unchanged
 * code, message, details and hint); the wire path needs the same judgement as a
 * boolean so a client can stop offering an act the board will refuse
 * (`acceptanceReady`). A second spelling of "the review is done" is exactly the
 * drift this extraction removes.
 *
 * Pure read: repositories only, no clock, no writes.
 *
 * @param {object} ctx
 * @param {object} task
 * @param {{kind?: string, id?: string}} actor
 * @returns {{ready: boolean, error: DomainError|null}}
 */
export function reviewReadiness(ctx, task, actor) {
  const mode = cardAcceptanceOf(task.acceptanceMode);
  if (mode === ACCEPTANCE_MODE.OFF) return { ready: true, error: null };

  const evidenceProblem = refusalOf(() => assertReviewEvidence(ctx, task));
  if (evidenceProblem !== null) return { ready: false, error: evidenceProblem };

  if (mode !== ACCEPTANCE_MODE.HUMAN) return { ready: true, error: null };
  if (String(actor?.kind ?? "") !== HUMAN_KIND) return { ready: true, error: null };

  const pendingProblem = refusalOf(() => assertHumanReviewFinished(ctx, task));
  if (pendingProblem !== null) return { ready: false, error: pendingProblem };
  return { ready: true, error: null };
}

/**
 * The human-mode half of the review gate: every current-round review card must
 * be closed before a person closes the original.
 *
 * Split out so {@link reviewReadiness} can report it without throwing; the
 * refusal is unchanged from the one `assertReviewReady` raised inline.
 *
 * @param {object} ctx
 * @param {object} task
 * @returns {true}
 * @throws {DomainError} REVIEW_PENDING
 */
function assertHumanReviewFinished(ctx, task) {
  const pending = currentRoundReviews(ctx, task).filter(
    (review) => !isTerminalStatus(review.status),
  );
  if (pending.length === 0) return true;

  throw new DomainError(ERROR_CODE.REVIEW_PENDING, {
    message:
      `${task.identifier} still has ${pending.length} open review card(s) for delivery round ` +
      `${task.deliveryRound}: ${pending.map((review) => review.identifier).join(", ")}`,
    details: {
      taskId: task.id,
      identifier: task.identifier,
      round: task.deliveryRound,
      pending: pending.map((review) => ({ identifier: review.identifier, status: review.status })),
    },
    hint: {
      fix:
        "let the review finish, or cancel the review card if it is abandoned " +
        "(`taskctl issue move <review> canceled` — the loop's own cancel is one move, TP-0125)",
    },
  });
}

/**
 * The board's answer to "may a person close this now", as the wire serves it.
 *
 * `acceptance_ready` is that answer: **a human's `in_review → done` would pass
 * the gates the board itself applies** — terminal children
 * (`assertChildrenTerminal`), review evidence and, for a `human` card, a
 * finished review (`assertReviewReady`). It is derived from those same
 * predicates, never from a second rule.
 *
 * Two answers are deliberately structural:
 *
 *   * a card outside `in_review` is `false` — there is no such move;
 *   * a review card is `false` — its closure is flow B's bookkeeping, not an
 *     acceptance a person is being asked to judge. It is also always `off`, so a
 *     consumer's `acceptance_mode === "human"` condition already excludes it.
 *
 * The report-coverage gate (`assertAcceptanceCoverage`) is not re-run here: a
 * `human` card owes a current-round `APPROVE`, and `assertReviewEvidence` /
 * `assertOriginalDeliverable` already refuse that verdict over a delivery that
 * cannot be accepted. The move still enforces coverage as its final word.
 *
 * Only `in_review` cards reach the repository reads, so a board listing pays
 * this per card in review — not per card on the board.
 *
 * @param {{repos: object}} ctx a context whose repositories are the only reads
 * @param {object} task a core task DTO
 * @returns {boolean}
 */
export function acceptanceReady(ctx, task) {
  if (task === null || task === undefined) return false;
  if (task.status !== STATUS.IN_REVIEW) return false;
  if (task.reviewOfId !== null && task.reviewOfId !== undefined) return false;
  if (refusalOf(() => assertChildrenTerminal(ctx, task, STATUS.DONE)) !== null) return false;
  return reviewReadiness(ctx, task, { kind: HUMAN_KIND, id: null }).ready;
}

/**
 * Run a guard and return its domain refusal, or `null` when it passes. A
 * non-domain throw is a bug and propagates.
 *
 * @param {() => unknown} guard
 * @returns {DomainError|null}
 */
function refusalOf(guard) {
  try {
    guard();
    return null;
  } catch (err) {
    if (isDomainError(err)) return err;
    throw err;
  }
}

/**
 * Refuse `→ in_review` / `→ done` while a child is still in flight.
 *
 * The same predicate the automatic rollup uses (`rollup.mjs#allChildrenTerminal`),
 * applied here so the manual path cannot hand a half-finished container to
 * acceptance. The database trigger (`0026`) is the machine guarantee.
 *
 * @param {object} ctx
 * @param {object} task
 * @param {string} to
 */
export function assertChildrenTerminal(ctx, task, to) {
  // ADR 0027 — cancelling is not achievement, and it does not cascade: an
  // evolution with a non-terminal child refuses `canceled` until a person
  // disposes of the children. Every other kind keeps today's cancel semantics.
  const cancelGuard = to === STATUS.CANCELED && task.kind === TASK_KIND.EVOLUTION;
  if (to !== STATUS.IN_REVIEW && to !== STATUS.DONE && !cancelGuard) return true;
  const children = ctx.repos.relations
    .listChildren(task.id)
    .map((edge) => ctx.repos.tasks.get(edge.target))
    .filter((child) => child !== null && child !== undefined);
  if (children.length === 0) return true;

  const open = children.filter((child) => !isTerminalStatus(child.status));
  if (open.length === 0) return true;

  throw new DomainError(ERROR_CODE.CHILDREN_OPEN, {
    message:
      `${task.identifier} still has ${open.length} non-terminal child card(s): ` +
      open.map((child) => `${child.identifier} (${child.status})`).join(", "),
    details: {
      taskId: task.id,
      identifier: task.identifier,
      to,
      blocking: open.map((child) => ({ identifier: child.identifier, status: child.status })),
    },
    hint: {
      fix: cancelGuard
        ? "finish (done) or cancel each child, then cancel the evolution"
        : "finish (done) or cancel each child before closing the container",
    },
  });
}

/**
 * The review cards that belong to this card's **current** delivery round.
 *
 * A `review_round` of NULL suppresses every round — the conservative reading
 * for a card written before the field existed, and the same one the loop's
 * dispatch and the SLA patrol take. An old-round review is history and must not
 * hold the original open.
 *
 * @param {object} ctx
 * @param {object} task
 */
export function currentRoundReviews(ctx, task) {
  return ctx.repos.tasks
    .listReviewsOf(task.id)
    .filter((review) => review.reviewRound === null || Number(review.reviewRound) === Number(task.deliveryRound));
}
