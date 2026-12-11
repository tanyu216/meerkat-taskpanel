/**
 * The workflow sub-pass (`src/core/domain/workflow.mjs`) — the loop's orchestration
 * decisions, proven without a board.
 *
 * The properties that matter, and why they are counter-proofs rather than
 * smoke tests:
 *
 *   * **one review card per (original, round)** — a re-delivery is a new round
 *     and must be reviewed again; a stale review card must not silence it;
 *   * **the reviewer reports, the loop moves** — no plan action moves a card
 *     without a readable verdict, and an unreadable one is an alarm;
 *   * **fail-safe** — an unseen original, a stale round or a conflicting
 *     verdict produces an alert and no write;
 *   * **`autoAcceptReviews` gates only the review card** — the verdict on the
 *     original is always applied;
 *   * **bounded** — one pass performs at most `maxActions` writes, plus the
 *     holds paired with rejects the cap admitted (the pair is atomic).
 *
 * Pure: no clock, no board, no filesystem.
 */

import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
  EMPTY_EPIC_GRACE_MS,
  LOOP_ACCEPTOR,
  LOOP_AUTO_ACCEPTOR,
  MUST_FIX_MAX_CHARS,
  classifyReconcileActions,
  flowOf,
  isReviewCard,
  isSelfReview,
  mustFixItems,
  parseReviewVerdict,
  planAutoAccept,
  planLandingResolutions,
  planReviewDispatch,
  planReviewOutcomes,
  planReviewOutcomes as outcomes,
  planWorkflowTick,
  REVIEW_SCOPE_MERGE_RESOLUTION,
  landingResolutionIdemKey,
  landingReviewIdemKey,
  reviewIdemKey,
  reviewOf,
  reviewRoundOf,
  reviewRejectEpoch,
  reworkIdemKey,
  roundOf,
} from "../../../src/core/domain/workflow.mjs";
import { evolutionPlanHash } from "../../../src/core/domain/evolution.mjs";
import { reviewIdentityOf } from "../../../src/foundation/review-identity.mjs";
import { ACCEPTANCE_TRUNCATION_MARKER } from "../../../src/foundation/constants.mjs";

const NOW = "2026-10-19T10:00:00.000Z";

function card(fields = {}) {
  const identifier = fields.identifier ?? "T-1";
  // 0038 — the planner reads `acceptance_mode`. Most fixtures describe a card
  // that is dispatched for review.
  return {
    id: `id-${identifier}`,
    identifier,
    title: "Do the thing",
    status: "in_review",
    kind: "task",
    project_id: "proj",
    assignee_id: "agent-1",
    assignee: { id: "agent-1", display_name: "linus", kind: "agent" },
    delivery_round: 1,
    status_changed_at: "2026-10-19T09:00:00.000Z",
    created_at: "2026-10-18T09:00:00.000Z",
    acceptance_mode: fields.acceptance_mode ?? "auto",
    parent_id: null,
    meta: {},
    ...fields,
  };
}

function reviewCard(fields = {}) {
  return card({
    identifier: "T-2",
    title: "Review T-1",
    status: "in_review",
    delivery_round: 0,
    assignee_id: "agent-jobs",
    assignee: { id: "agent-jobs", display_name: "jobs", kind: "agent" },
    acceptance_mode: "off",
    meta: { review_of: "T-1", flow: "B", review_round: 1 },
    ...fields,
  });
}

/**
 * A review card whose identity lives only in the structural columns — the shape
 * a raw insert (or a board assembled without the meta mirror) produces. The
 * planners must resolve the original through the id index, not the meta.
 */
function columnOnlyReview(fields = {}) {
  return card({
    identifier: "T-2",
    title: "Review T-1",
    status: "in_review",
    delivery_round: 0,
    assignee_id: "agent-jobs",
    assignee: { id: "agent-jobs", display_name: "jobs", kind: "agent" },
    acceptance_mode: "off",
    review_of_id: "id-T-1",
    review_round: 1,
    meta: { flow: "B" },
    ...fields,
  });
}

/** The author a verdict report must carry to be the configured reviewer's. */
const REVIEWER_REPORT = {
  evidence: [{ kind: "command", cmd: "node --test test/thing.test.mjs", exit_code: 0 }],
  author: { id: "agent-jobs", display_name: "jobs", kind: "agent" },
  author_id: "agent-jobs",
};

const CONFIG = { assignee: "jobs", maxActions: 20 };

const types = (result) => result.actions.map((action) => action.type);

// ---------------------------------------------------------------------------
// Predicates
// ---------------------------------------------------------------------------

describe("workflow predicates", () => {
  it("reads flow, review target, round and review round", () => {
    assert.equal(flowOf({}), "A", "an absent flow is A — the fail-safe direction");
    assert.equal(flowOf({ meta: { flow: "b" } }), "B");
    assert.equal(isReviewCard({}), false);
    assert.equal(isReviewCard({ meta: { review_of: "T-1" } }), true);
    assert.equal(isReviewCard({ meta: { review_of: "   " } }), false);
    assert.equal(reviewOf({ meta: { review_of: " T-1 " } }), "T-1");
    assert.equal(roundOf({}), 0);
    assert.equal(roundOf({ delivery_round: "3" }), 3);
    assert.equal(reviewRoundOf({ meta: { review_round: "4" } }), 4);
    assert.equal(reviewRoundOf({ meta: { review_round: "four" } }), null);
  });

  it("builds one deterministic idempotency key per original per round", () => {
    assert.equal(reviewIdemKey("T-1", 2), "loop-review|T-1|r2");
    assert.equal(reworkIdemKey("T-1", 2), "loop-rework|T-1|r2");
  });

  it("treats the assignee/claimer as the card's own author (self-review)", () => {
    const original = card({ identifier: "T-1" });
    assert.equal(isSelfReview(original, "linus"), true, "the assignee's display name");
    assert.equal(isSelfReview(original, "AGENT-1"), true, "the assignee's id, case-insensitively");
    assert.equal(isSelfReview(original, "jobs"), false);
    assert.equal(isSelfReview(card({ claimed_by: "linus" }), "linus"), true, "the claimant counts too");
    assert.equal(isSelfReview(original, ""), false);
  });
});

// ---------------------------------------------------------------------------
// The verdict protocol
// ---------------------------------------------------------------------------

describe("parseReviewVerdict", () => {
  it("reads APPROVE / REJECT from the first line, case- and space-insensitively", () => {
    const reports = [{ round: 1, conclusion: "verdict: approve\nthe acceptance list is covered", leftovers: "" }];
    const parsed = parseReviewVerdict(reports, 1);
    assert.equal(parsed.ok, true);
    assert.equal(parsed.verdict, "APPROVE");
    assert.match(parsed.findings, /acceptance list is covered/);

    assert.equal(parseReviewVerdict([{ round: 1, conclusion: "  VERDICT :  reject  \nnope" }], 1).verdict, "REJECT");
  });

  it("carries the findings and the report's leftovers into one bounded comment", () => {
    const parsed = parseReviewVerdict(
      [{ round: 1, conclusion: "VERDICT: REJECT\n- gate untested", leftovers: "missing e2e" }],
      1,
    );
    assert.equal(parsed.verdict, "REJECT");
    assert.match(parsed.findings, /gate untested/);
    assert.match(parsed.findings, /missing e2e/);

    const huge = parseReviewVerdict([{ round: 1, conclusion: `VERDICT: REJECT\n${"x".repeat(10_000)}` }], 1);
    assert.ok(huge.findings.length <= 4_000);
    assert.match(huge.findings, /…$/);
  });

  it("keeps the unbounded findings for the must-fix parse", () => {
    // The display bound may cut a line; the frozen baseline is parsed from the
    // full text so a straddling must-fix item is never frozen as a fragment.
    const line = `1. ${"z".repeat(4_500)}`;
    const parsed = parseReviewVerdict([{ round: 1, conclusion: `VERDICT: REJECT\n${line}` }], 1);
    assert.equal(parsed.findingsFull, line);
    assert.ok(parsed.findings.length <= 4_000, "the comment stays bounded");
  });

  it("uses only the report for the round under review, and the last one", () => {
    const reports = [
      { round: 1, conclusion: "VERDICT: REJECT" },
      { round: 2, conclusion: "VERDICT: APPROVE" },
    ];
    assert.equal(parseReviewVerdict(reports, 2).verdict, "APPROVE");
    assert.equal(parseReviewVerdict(reports, 1).verdict, "REJECT");
    assert.equal(parseReviewVerdict(reports, 3).ok, false);
    assert.equal(parseReviewVerdict(reports, 3).reason, "no_report");
    assert.equal(
      parseReviewVerdict(
        [
          { round: 2, conclusion: "VERDICT: REJECT" },
          { round: 2, conclusion: "VERDICT: APPROVE" },
        ],
        2,
      ).verdict,
      "APPROVE",
      "a second delivery supersedes the first",
    );
    // A legacy review card with no recorded round reads the latest report.
    assert.equal(parseReviewVerdict(reports, null).verdict, "APPROVE");
  });

  it("refuses a report with no verdict line", () => {
    assert.equal(parseReviewVerdict([{ round: 1, conclusion: "looks fine to me" }], 1).reason, "no_verdict");
    assert.equal(parseReviewVerdict([], 1).reason, "no_report");
    assert.equal(parseReviewVerdict(null, 1).reason, "no_report");
  });
});

// ---------------------------------------------------------------------------
// Reconcile classification
// ---------------------------------------------------------------------------

describe("classifyReconcileActions", () => {
  const action = (reason, extra = {}) => ({ epic: "E-1", status: "todo", action: "none", reason, ...extra });

  it("records start/close as changes and does not notify", () => {
    const { alerts, changes } = classifyReconcileActions(
      [
        { epic: "E-1", status: "todo", action: "start", reason: "child_in_progress", child: "T-1" },
        { epic: "E-2", status: "in_progress", action: "close", reason: "all_children_terminal", children: 2 },
      ],
      { now: NOW },
    );
    assert.deepEqual(alerts, []);
    assert.deepEqual(changes, [
      { epic: "E-1", action: "start", reason: "child_in_progress", child: "T-1" },
      { epic: "E-2", action: "close", reason: "all_children_terminal" },
    ]);
  });

  it("stays quiet for normal in-flight verdicts", () => {
    const { alerts, changes } = classifyReconcileActions(
      ["children_unfinished", "no_child_started", "awaiting_acceptance"].map((reason) => action(reason)),
      { now: NOW },
    );
    assert.deepEqual(alerts, []);
    assert.deepEqual(changes, []);
  });

  it("alerts on verdicts a human has to look at, naming blocking children", () => {
    const blocking = [{ identifier: "T-3", status: "todo" }];
    const { alerts } = classifyReconcileActions(
      [action("no_delivery_evidence", { blocking }), action("no_child_done"), action("dangling_child_edge")],
      { now: NOW },
    );
    assert.deepEqual(alerts.map((alert) => alert.reason), [
      "no_delivery_evidence",
      "no_child_done",
      "dangling_child_edge",
    ]);
    assert.deepEqual(alerts[0].blocking, blocking);
  });

  it("alerts on an empty epic only after the grace period", () => {
    const byRef = new Map([["E-1", { identifier: "E-1", created_at: new Date(Date.parse(NOW) - 1_000).toISOString() }]]);
    assert.deepEqual(classifyReconcileActions([action("empty_epic")], { byRef, now: NOW }).alerts, []);

    const old = new Map([
      ["E-1", { identifier: "E-1", created_at: new Date(Date.parse(NOW) - EMPTY_EPIC_GRACE_MS - 1).toISOString() }],
    ]);
    assert.deepEqual(
      classifyReconcileActions([action("empty_epic")], { byRef: old, now: NOW }).alerts.map((a) => a.reason),
      ["empty_epic"],
    );

    // An epic the snapshot did not include is not silently excused.
    assert.equal(classifyReconcileActions([action("empty_epic")], { now: NOW }).alerts.length, 1);
  });

  it("surfaces an unknown reason rather than dropping it", () => {
    assert.deepEqual(
      classifyReconcileActions([action("something_new")], { now: NOW }).alerts.map((a) => a.reason),
      ["something_new"],
    );
  });
});

// ---------------------------------------------------------------------------
// Dispatch
// ---------------------------------------------------------------------------

describe("planReviewDispatch", () => {
  it("creates one review card for a delivered flow-A card", () => {
    const result = planReviewDispatch({ tasks: [card()], config: CONFIG });
    assert.deepEqual(types(result), ["create_review"]);
    const action = result.actions[0];
    assert.equal(action.originalRef, "T-1");
    assert.equal(action.projectId, "proj");
    assert.equal(action.reviewer, "jobs");
    assert.equal(action.round, 1);
    assert.equal(action.idem, "loop-review|T-1|r1");
    assert.equal(action.target, "review:T-1:r1");
    assert.match(action.title, /^Review T-1: /);
    assert.match(action.description, /VERDICT: APPROVE/);
    assert.match(action.description, /Do not move the original card/);
    assert.deepEqual(action.acceptance, [
      "The delivery report is consistent with its evidence anchors",
      "The comment trail has no unresolved decision/defect entry",
      "Every requirement in the original description, comments and plan is covered by an acceptance item or explicitly deferred with a recorded decision",
      "The delivery matches .meerkat/T-1/plan.md, or every deviation is recorded and justified",
    ]);
  });

  it("carries the original's frozen baseline into the review card's own baseline", () => {
    const result = planReviewDispatch({
      tasks: [card({ acceptance: ["cli works", "gate visible"] })],
      config: CONFIG,
    });
    assert.deepEqual(result.actions[0].acceptance, [
      "cli works",
      "gate visible",
      "The delivery report is consistent with its evidence anchors",
      "The comment trail has no unresolved decision/defect entry",
      "Every requirement in the original description, comments and plan is covered by an acceptance item or explicitly deferred with a recorded decision",
      "The delivery matches .meerkat/T-1/plan.md, or every deviation is recorded and justified",
    ]);
  });

  it("uses the larger checklist on an epic, where the children stand in for the list", () => {
    const result = planReviewDispatch({
      tasks: [card({ kind: "epic", acceptance: ["container goal"] })],
      config: CONFIG,
    });
    const action = result.actions[0];
    assert.equal(action.acceptance[0], "container goal");
    assert.match(action.acceptance[1], /Every child of T-1/);
    assert.equal(action.acceptance.length, 7);
    assert.ok(action.acceptance.some((text) => /Every child's scope and plan/.test(text)));
  });

  it("tells the reviewer to run the unconditional omission check", () => {
    const action = planReviewDispatch({ tasks: [card()], config: CONFIG }).actions[0];
    assert.match(action.description, /Omission check/);
    assert.match(action.description, /narrowed acceptance list/);
    assert.match(action.description, /REJECT/);
    assert.match(action.description, /plan\.md \(the worker's plan\)/);
    assert.match(action.description, /absence alone is not a reject/);
    assert.equal(action.acceptance.length, 4, "the generic review checklist now includes coverage");
  });

  it("names the project's declared gate, and says so when there is none", () => {
    const declared = planReviewDispatch({
      tasks: [card()],
      config: { ...CONFIG, projectGates: { proj: "npm run verify:docker" } },
    }).actions[0];
    assert.match(declared.description, /Declared gate: npm run verify:docker/);

    const none = planReviewDispatch({ tasks: [card()], config: CONFIG }).actions[0];
    assert.match(none.description, /No gate is declared/i);
    assert.match(none.description, /n\/a — none declared/);
  });

  it("never reviews a review card or a card not in review", () => {
    const result = planReviewDispatch({
      tasks: [
        reviewCard(),
        card({ identifier: "T-4", status: "in_progress" }),
      ],
      config: CONFIG,
    });
    assert.deepEqual(result.actions, []);
    assert.deepEqual(result.alerts, []);
  });

  it("does not let a patchable meta.flow exempt a card from review", () => {
    // `flow` is a loop label, not the predicate. A card whose meta says B but
    // which carries no structural marker is still reviewable — otherwise one
    // meta write would bypass the independent review.
    const result = planReviewDispatch({
      tasks: [card({ identifier: "T-3", meta: { flow: "B" } })],
      config: CONFIG,
    });
    assert.deepEqual(types(result), ["create_review"]);
  });

  it("resolves a column-only review card through the id index", () => {
    // No `meta.review_of`: the marker is the only identity. The planner must
    // still see that this round is already covered, not dispatch a second card.
    const result = planReviewDispatch({
      tasks: [card(), columnOnlyReview({ status: "in_progress" })],
      config: CONFIG,
    });
    assert.deepEqual(result.actions, []);
    assert.deepEqual(result.alerts, []);
  });

  it("waits for an active review card, and recreates after a canceled one", () => {
    const active = planReviewDispatch({
      tasks: [card(), reviewCard({ status: "in_progress" })],
      config: CONFIG,
    });
    assert.deepEqual(active.actions, []);

    // A timed-out review card is released to `todo`; it still covers the round,
    // so the poll re-claims the same card instead of creating a second one.
    const queued = planReviewDispatch({
      tasks: [card(), reviewCard({ status: "todo" })],
      config: CONFIG,
    });
    assert.deepEqual(queued.actions, [], "a queued review card still covers its round");

    const canceled = planReviewDispatch({
      tasks: [card(), reviewCard({ status: "canceled" })],
      config: CONFIG,
    });
    assert.deepEqual(types(canceled), ["create_review"], "a terminal review card releases the key");
  });

  it("reviews a new round even when a review card for the old round exists", () => {
    const result = planReviewDispatch({
      tasks: [card({ delivery_round: 2 }), reviewCard({ status: "done", meta: { review_of: "T-1", flow: "B", review_round: 1 } })],
      config: CONFIG,
    });
    assert.deepEqual(types(result), ["create_review"]);
    assert.equal(result.actions[0].round, 2);
    assert.equal(result.actions[0].idem, "loop-review|T-1|r2");
  });

  it("alerts instead of re-creating when a done review card left the original open", () => {
    const result = planReviewDispatch({
      tasks: [card(), reviewCard({ status: "done" })],
      config: CONFIG,
    });
    assert.deepEqual(result.actions, []);
    assert.deepEqual(result.alerts.map((alert) => alert.type), ["review_done_but_original_open"]);
  });

  it("treats a review card written before review_round as covering every round", () => {
    const legacy = reviewCard({ status: "todo", meta: { review_of: "T-1", flow: "B" } });
    assert.deepEqual(planReviewDispatch({ tasks: [card(), legacy], config: CONFIG }).actions, []);
  });

  it("refuses a self-review and says why", () => {
    const result = planReviewDispatch({
      tasks: [card({ assignee: { id: "jobs", display_name: "jobs", kind: "agent" } })],
      config: CONFIG,
    });
    assert.deepEqual(result.actions, []);
    assert.deepEqual(result.alerts.map((alert) => alert.type), ["self_review_not_independent"]);
  });

  it("reports an unconfigured reviewer once, with the size of the backlog", () => {
    const result = planReviewDispatch({ tasks: [card()], config: { ...CONFIG, assignee: null } });
    assert.deepEqual(result.actions, []);
    assert.deepEqual(result.alerts, [
      {
        type: "dispatch_skipped",
        reason: "reviewer_not_configured",
        waiting: 1,
        projects: [{ project: "proj", waiting: 1 }],
      },
    ]);
    assert.deepEqual(planReviewDispatch({ tasks: [], config: { ...CONFIG, assignee: null } }).alerts, []);
  });

  it("orders oldest-first and honours the write cap", () => {
    const tasks = [
      card({ identifier: "T-1", status_changed_at: "2026-10-19T09:30:00.000Z" }),
      card({ identifier: "T-2", status_changed_at: "2026-10-19T08:00:00.000Z" }),
      card({ identifier: "T-3", status_changed_at: "2026-10-19T09:00:00.000Z" }),
    ];
    const result = planReviewDispatch({ tasks, config: { ...CONFIG, maxActions: 2 } });
    assert.deepEqual(result.actions.map((action) => action.originalRef), ["T-2", "T-3"]);
    assert.deepEqual(result.alerts.map((alert) => alert.type), ["dispatch_capped"]);
  });

  it("is deterministic on a tie", () => {
    const tasks = [
      card({ identifier: "T-2", status_changed_at: NOW }),
      card({ identifier: "T-1", status_changed_at: NOW }),
    ];
    assert.deepEqual(
      planReviewDispatch({ tasks, config: CONFIG }).actions.map((action) => action.originalRef),
      ["T-1", "T-2"],
    );
  });
});

// ---------------------------------------------------------------------------
// Outcomes
// ---------------------------------------------------------------------------

describe("planReviewOutcomes", () => {
  const approve = { ok: true, verdict: "APPROVE", findings: "", report: REVIEWER_REPORT };
  const reject = { ok: true, verdict: "REJECT", findings: "- the gate is untested", report: REVIEWER_REPORT };

  it("applies a verdict from a review whose identity is only in the column", () => {
    // Without the id index, `reviewOf` would return null and the outcome would
    // be `original_unseen`: the exact column-only hole this reader closes.
    const result = planReviewOutcomes({
      tasks: [card(), columnOnlyReview()],
      verdicts: { "T-2": approve },
      config: CONFIG,
    });
    assert.deepEqual(types(result), ["approve"]);
    assert.equal(result.actions[0].originalRef, "T-1");
  });

  it("approves the original and closes the review card", () => {
    const result = planReviewOutcomes({ tasks: [card(), reviewCard()], verdicts: { "T-2": approve }, config: CONFIG });
    assert.deepEqual(result.actions, [
      {
        type: "approve",
        reviewStatus: "in_review",
        reviewRef: "T-2",
        originalRef: "T-1",
        round: 1,
        closeReview: true,
        acceptedBy: LOOP_ACCEPTOR,
        projectId: "proj",
        title: "Do the thing",
        deliveryRound: 1,
      },
    ]);
    assert.deepEqual(result.alerts, []);
  });

  it("does not approve when the verdict's report misses a baseline criterion", () => {
    const original = card({ acceptance: ["a", "b"] });
    const verdict = {
      ...approve,
      report: { ...REVIEWER_REPORT, acceptance: [{ text: "a", status: "met" }] },
    };
    const result = planReviewOutcomes({
      tasks: [original, reviewCard()],
      verdicts: { "T-2": verdict },
      config: CONFIG,
    });
    assert.deepEqual(result.actions.map((action) => action.type), ["reopen_review"]);
    assert.equal(result.actions[0].reason, "acceptance_incomplete");
    assert.match(result.actions[0].note, /does not cover: "b"/);
    assert.match(result.actions[0].note, /review attempt 1 of 2/);
    assert.equal(result.alerts[0].type, "verdict_incomplete");
    assert.deepEqual(result.alerts[0].missing, ["b"]);
  });

  it("names a baseline item the verdict reports as not met", () => {
    const original = card({ acceptance: ["a", "b"] });
    const verdict = {
      ...approve,
      report: {
        ...REVIEWER_REPORT,
        acceptance: [
          { text: "a", status: "met", note: "evidence[0]" },
          { text: "b", status: "partial", note: "half of it" },
        ],
      },
    };
    const result = planReviewOutcomes({
      tasks: [original, reviewCard()],
      verdicts: { "T-2": verdict },
      config: CONFIG,
    });
    assert.equal(result.actions[0].reason, "acceptance_incomplete");
    assert.match(result.actions[0].note, /does not mark met: "b"/);
    assert.deepEqual(result.alerts[0].blocking, ["b"]);
  });

  it("does not approve a met criterion that names no anchor", () => {
    const original = card({ acceptance: ["a"] });
    const verdict = {
      ...approve,
      report: {
        ...REVIEWER_REPORT,
        acceptance: [{ text: "a", status: "met", note: "looks right" }],
      },
    };
    const result = planReviewOutcomes({
      tasks: [original, reviewCard()],
      verdicts: { "T-2": verdict },
      config: CONFIG,
    });
    assert.deepEqual(result.actions.map((action) => action.type), ["reopen_review"]);
    assert.equal(result.actions[0].reason, "evidence_missing");
    assert.match(result.actions[0].note, /cites no evidence anchor: "a"/);
    assert.match(result.actions[0].note, /review attempt 1 of 2/);
    assert.equal(result.alerts[0].type, "verdict_unsupported");
    assert.deepEqual(result.alerts[0].unsupported, ["a"]);
  });

  it("does not approve when the reviewer ran nothing", () => {
    const verdict = {
      ...approve,
      report: { ...REVIEWER_REPORT, evidence: [{ kind: "path", path: "src/thing.mjs" }] },
    };
    const result = planReviewOutcomes({
      tasks: [card(), reviewCard()],
      verdicts: { "T-2": verdict },
      config: CONFIG,
    });
    assert.deepEqual(result.actions.map((action) => action.type), ["reopen_review"]);
    assert.equal(result.actions[0].reason, "no_command_evidence");
    assert.match(result.actions[0].note, /run at least one command and cite it/);
    assert.equal(result.alerts[0].type, "verdict_unsupported");
  });

  it("does not approve an epic whose rollup is missing or stale", () => {
    const epic = card({ kind: "epic", identifier: "E-1" });
    const child = card({ identifier: "T-9", status: "done", parent_id: "id-E-1" });
    const review = reviewCard({ meta: { review_of: "E-1", flow: "B", review_round: 1 } });

    const missing = planReviewOutcomes({
      tasks: [epic, child, review],
      verdicts: { "T-2": approve },
      config: CONFIG,
    });
    assert.deepEqual(missing.actions.map((action) => action.type), ["reopen_review"]);
    assert.equal(missing.alerts[0].type, "verdict_incomplete");
    assert.equal(missing.alerts[0].reason, "rollup_unverified");
    assert.match(
      missing.actions[0].note,
      /no current-round rollup report; it must list every child: "T-9"/,
      "the re-dispatch names the child no rollup covers",
    );

    const stale = planReviewOutcomes({
      tasks: [epic, child, review],
      verdicts: { "T-2": approve },
      reportsByRef: { "E-1": { is_rollup: true, acceptance: [] } },
      config: CONFIG,
    });
    assert.deepEqual(stale.actions.map((action) => action.type), ["reopen_review"]);
    assert.equal(stale.alerts[0].reason, "rollup_stale");
    assert.deepEqual(stale.alerts[0].missingChildren, ["T-9"]);
    assert.match(
      stale.actions[0].note,
      /Children the rollup does not list: "T-9"/,
      "the re-dispatch names the child the stale rollup omits",
    );

    // A duplicate-only gap (the child is listed twice, the first line resolves)
    // must reach the reviewer's re-dispatch note, not just the alert.
    const duplicateLine = {
      text: "child done",
      status: "met",
      note: "evidence[1]",
      ref: "T-9",
    };
    const duplicated = planReviewOutcomes({
      tasks: [epic, child, review],
      verdicts: { "T-2": approve },
      reportsByRef: {
        "E-1": {
          is_rollup: true,
          acceptance: [duplicateLine, { ...duplicateLine }],
          evidence: [{ kind: "commit", sha: "abc1234" }],
        },
      },
      config: CONFIG,
    });
    assert.deepEqual(duplicated.actions.map((action) => action.type), ["reopen_review"]);
    assert.equal(duplicated.alerts[0].reason, "rollup_stale");
    assert.deepEqual(duplicated.alerts[0].duplicates, ["T-9"]);
    assert.match(
      duplicated.actions[0].note,
      /"T-9"/,
      "the re-dispatch note names the duplicated child",
    );

    const ok = planReviewOutcomes({
      tasks: [epic, child, review],
      verdicts: { "T-2": approve },
      reportsByRef: {
        "E-1": {
          is_rollup: true,
          acceptance: [{ text: "child done", status: "met", note: "evidence[1]", ref: "T-9" }],
          evidence: [{ kind: "commit", sha: "abc1234" }],
        },
      },
      config: CONFIG,
    });
    assert.deepEqual(ok.actions.map((action) => action.type), ["approve"]);
  });

  it("names the child whose rollup line cites no resolving anchor", () => {
    const epic = card({ kind: "epic", identifier: "E-1" });
    const child = card({ identifier: "T-9", status: "done", parent_id: "id-E-1" });
    const review = reviewCard({ meta: { review_of: "E-1", flow: "B", review_round: 1 } });
    const result = planReviewOutcomes({
      tasks: [epic, child, review],
      verdicts: { "T-2": approve },
      reportsByRef: {
        "E-1": {
          is_rollup: true,
          acceptance: [{ text: "child done", status: "met", ref: "T-9" }],
          evidence: [{ kind: "commit", sha: "abc1234" }],
        },
      },
      config: CONFIG,
    });
    assert.deepEqual(result.actions.map((action) => action.type), ["reopen_review"]);
    assert.equal(result.actions[0].reason, "rollup_stale");
    assert.match(result.actions[0].note, /cites no resolving anchor: "T-9 \(no anchor\)"/);
  });

  it("parks the epic and names the rollup gap when the retries run out", () => {
    const epic = card({ kind: "epic", identifier: "E-1" });
    const child = card({ identifier: "T-9", status: "done", parent_id: "id-E-1" });
    const review = reviewCard({
      meta: { review_of: "E-1", flow: "B", review_round: 1, review_retry: "2" },
    });

    for (const [reportsByRef, reason] of [
      [{}, "rollup_unverified"],
      [{ "E-1": { is_rollup: true, acceptance: [] } }, "rollup_stale"],
    ]) {
      const result = planReviewOutcomes({
        tasks: [epic, child, review],
        verdicts: { "T-2": approve },
        reportsByRef,
        config: CONFIG,
      });
      assert.deepEqual(result.actions.map((action) => action.type), ["hold_card"]);
      assert.equal(result.actions[0].code, "review_reopen_exhausted");
      assert.match(
        result.actions[0].question,
        /"T-9"/,
        `${reason}: the human's question names the child the rollup misses`,
      );
    }
  });

  it("rejects a task through in_review → in_progress → todo, carrying the findings", () => {
    const result = outcomes({ tasks: [card(), reviewCard()], verdicts: { "T-2": reject }, config: CONFIG });
    assert.deepEqual(types(result), ["reject_task"]);
    assert.equal(result.actions[0].findings, "- the gate is untested");
    assert.equal(result.actions[0].closeReview, true);
    assert.equal(result.actions[0].reworkRound, 2, "the round the card is on after leaving in_review");
  });

  it("recovers a reject already marked on the original (held)", () => {
    const result = outcomes({
      tasks: [card({ meta: { rework_round: "2" } }), reviewCard()],
      verdicts: { "T-2": reject },
      config: CONFIG,
    });
    assert.deepEqual(types(result), ["reject_task"]);
    assert.equal(result.actions[0].held, true, "the move is retried; the rejection is not re-posted");
  });

  it("counts a rejection once, and the held retry does not increment again", () => {
    const first = outcomes({
      tasks: [card({ meta: { review_rejects: "3" } }), reviewCard()],
      verdicts: { "T-2": reject },
      config: CONFIG,
    });
    assert.equal(first.actions[0].reviewRejects, 4, "the applied rejection is counted");

    const retried = outcomes({
      tasks: [card({ meta: { review_rejects: "4", rework_round: "2" } }), reviewCard()],
      verdicts: { "T-2": reject },
      config: CONFIG,
    });
    assert.equal(retried.actions[0].held, true, "the move is retried");
    assert.equal(retried.actions[0].reviewRejects, 4, "the marker was already written");
  });

  it("holds in the same tick when the rejection reaches the bound", () => {
    const result = outcomes({
      tasks: [card({ meta: { review_rejects: "3" } }), reviewCard()],
      verdicts: { "T-2": reject },
      config: { ...CONFIG, reworkMaxRounds: 4 },
    });
    assert.deepEqual(types(result), ["reject_task", "hold_card"], "the card is parked before poll can claim it");
    const hold = result.actions[1];
    assert.equal(hold.code, "rework_cap");
    assert.equal(hold.round, 2, "the round after leaving in_review");
    assert.equal(hold.marker.loop_hold_round, "2");
    assert.equal(hold.marker.loop_hold_retry_base, "4", "the count the hold parks at");
    assert.equal(hold.close_review, false, "the reject already closed the review card");
  });

  it("does not hold a reject whose marker names another round", () => {
    const result = outcomes({
      tasks: [card({ meta: { rework_round: "3" } }), reviewCard()],
      verdicts: { "T-2": reject },
      config: CONFIG,
    });
    assert.equal(result.actions[0].held, undefined);
  });

  it("carries the reviewer's numbered must-fix list into the reject action", () => {
    const findings = [
      "VERDICT: REJECT",
      "",
      "1. `src/a.mjs:10` — the guard reads the old round",
      "- [ ] the e2e case for a canceled child is missing",
      "",
      "Prose that is not a list stays out.",
      "- a plain bullet is context, not a must-fix",
    ].join("\n");
    assert.deepEqual(mustFixItems(findings), [
      "`src/a.mjs:10` — the guard reads the old round",
      "the e2e case for a canceled child is missing",
    ]);
    const result = outcomes({
      tasks: [card(), reviewCard()],
      verdicts: { "T-2": { ok: true, verdict: "REJECT", findings, report: REVIEWER_REPORT } },
      config: CONFIG,
    });
    assert.deepEqual(result.actions[0].mustFix, mustFixItems(findings));
  });

  it("bounds the must-fix list and falls back to a pointer when there is none", () => {
    const many = Array.from({ length: 13 }, (_, index) => `${index + 1}. fix ${index + 1}`).join("\n");
    assert.equal(mustFixItems(many).length, 10, "at most ten items cross into the baseline");
    assert.ok(mustFixItems(`1. ${"x".repeat(500)}`)[0].length <= 400, "one item is bounded");

    const prose = outcomes({
      tasks: [card(), reviewCard()],
      verdicts: { "T-2": { ok: true, verdict: "REJECT", findings: "The gate needs work", report: REVIEWER_REPORT } },
      config: CONFIG,
    });
    assert.equal(prose.actions[0].mustFix.length, 1);
    assert.match(prose.actions[0].mustFix[0], /round 1/);
    assert.match(prose.actions[0].mustFix[0], /T-2/);
  });

  it("marks a shortened must-fix item, and never freezes half a code point", () => {
    const marker = ACCEPTANCE_TRUNCATION_MARKER;
    const plain = mustFixItems(`1. ${"x".repeat(500)}`)[0];
    assert.ok(plain.length <= MUST_FIX_MAX_CHARS, "one item stays inside the bound");
    assert.ok(plain.endsWith(marker), "a shortened criterion says so");
    assert.equal(plain.isWellFormed(), true);

    // A code-unit cut at the bound lands inside this pair; the frozen item must
    // still be well-formed (it becomes a stored criterion and is compared
    // character for character by every later report).
    const emoji = mustFixItems(`1. x${"😀".repeat(400)}`)[0];
    assert.ok(emoji.length <= MUST_FIX_MAX_CHARS);
    assert.ok(emoji.endsWith(marker));
    assert.equal(emoji.isWellFormed(), true);
    assert.equal(Buffer.from(emoji, "utf8").toString("utf8"), emoji, "no lone surrogate survives the write");
  });

  it("freezes a must-fix line that the display bound would have cut", () => {
    const line = `1. ${"z".repeat(4_500)}`;
    const parsed = parseReviewVerdict([{ round: 1, conclusion: `VERDICT: REJECT\n${line}` }], 1);
    const result = outcomes({
      tasks: [card(), reviewCard()],
      // `report` is the board's row (its author is how the planner verifies
      // the verdict came from the reviewer); `findings`/`findingsFull` are the
      // parsed text, exactly as `commands/workflow.mjs` hands them over.
      verdicts: { "T-2": { ...parsed, report: REVIEWER_REPORT } },
      config: CONFIG,
    });
    const [item] = result.actions[0].mustFix;
    assert.ok(item.endsWith(ACCEPTANCE_TRUNCATION_MARKER), "the item is bounded and marked, not cut silently");
    assert.ok(item.length <= MUST_FIX_MAX_CHARS);
  });

  it("rejects an epic by first creating a fix child, so reconcile cannot re-close it", () => {
    const epic = card({ kind: "epic", identifier: "E-1" });
    const review = reviewCard({ meta: { review_of: "E-1", flow: "B", review_round: 1 } });
    const result = outcomes({ tasks: [epic, review], verdicts: { "T-2": reject }, config: CONFIG });
    assert.deepEqual(types(result), ["reject_epic"]);
    assert.equal(result.actions[0].projectId, "proj");
    assert.equal(result.actions[0].assigneeId, "agent-1");
    assert.match(result.actions[0].findings, /gate is untested/);
  });

  it("finishes the two-step rework after a crash", () => {
    // The rejection bumped the delivery round (1 → 2) before the loop died, so
    // the marker is the *new* round and matches the card's current one.
    const inProgress = card({ status: "in_progress", delivery_round: 2, meta: { rework_round: 2 } });
    assert.deepEqual(types(outcomes({ tasks: [inProgress, reviewCard()], verdicts: { "T-2": reject }, config: CONFIG })), [
      "reject_task_finish",
    ]);

    const todo = card({ status: "todo", delivery_round: 2, meta: { rework_round: 2 } });
    assert.deepEqual(types(outcomes({ tasks: [todo, reviewCard()], verdicts: { "T-2": reject }, config: CONFIG })), [
      "close_review",
    ]);
    assert.equal(
      outcomes({ tasks: [todo, reviewCard()], verdicts: { "T-2": reject }, config: CONFIG }).actions[0].reason,
      "rework_applied",
    );
  });

  it("closes the review card when the original was already done (crash recovery)", () => {
    const done = card({ status: "done" });
    const result = outcomes({ tasks: [done, reviewCard()], verdicts: { "T-2": approve }, config: CONFIG });
    assert.deepEqual(types(result), ["close_review"]);
    assert.equal(result.actions[0].reason, "already_approved");
  });

  it("does not close a review card whose round no longer matches", () => {
    const current = card({ delivery_round: 2 });
    const result = outcomes({ tasks: [current, reviewCard()], verdicts: { "T-2": approve }, config: CONFIG });
    assert.deepEqual(types(result), ["close_review"]);
    assert.equal(result.actions[0].reason, "round_mismatch");
    assert.equal(result.actions[0].round, 1, "the review card's own round");
  });

  it("cleans up around a canceled original without touching the original", () => {
    const canceled = card({ status: "canceled" });
    const result = outcomes({ tasks: [canceled, reviewCard({ status: "todo" })], verdicts: {}, config: CONFIG });
    assert.deepEqual(types(result), ["cancel_review"]);
    assert.equal(result.actions[0].reason, "original_canceled");
  });

  it("reopens a review card whose verdict cannot be read, within the bound", () => {
    for (const [verdicts, reason] of [
      [{}, "not_read"],
      [{ "T-2": { ok: false, reason: "no_verdict" } }, "no_verdict"],
    ]) {
      const result = outcomes({ tasks: [card(), reviewCard()], verdicts, config: CONFIG });
      assert.deepEqual(result.actions.map((action) => action.type), ["reopen_review"]);
      assert.equal(result.actions[0].retry, 1);
      assert.equal(result.actions[0].reason, reason);
      assert.equal(result.actions[0].reviewStatus, "in_review");
      assert.deepEqual(result.alerts.map((alert) => alert.type), ["verdict_unreadable"]);
    }
  });

  it("does not reopen a review whose original is already done", () => {
    const result = outcomes({
      tasks: [card({ status: "done" }), reviewCard()],
      verdicts: {},
      config: CONFIG,
    });
    assert.deepEqual(result.actions, []);
    assert.deepEqual(result.alerts.map((alert) => alert.type), ["verdict_unreadable"]);
  });

  it("stops reopening at the bound and parks the original for a human", () => {
    const review = reviewCard({
      meta: { review_of: "T-1", flow: "B", review_round: 1, review_retry: "2" },
    });
    const result = outcomes({ tasks: [card(), review], verdicts: {}, config: CONFIG });
    assert.deepEqual(result.actions.map((action) => action.type), ["hold_card"]);
    assert.equal(result.actions[0].code, "review_reopen_exhausted");
    assert.equal(result.actions[0].blocked_reason, "decision");
    assert.equal(result.actions[0].close_review, true);
    assert.ok(result.alerts.some((alert) => alert.type === "review_retries_exhausted"));
  });

  it("parks the original and names the uncovered items when the acceptance gap outlives the bound", () => {
    const original = card({ acceptance: ["a", "b"] });
    const review = reviewCard({
      meta: { review_of: "T-1", flow: "B", review_round: 1, review_retry: "2" },
    });
    const verdict = {
      ...approve,
      report: { ...REVIEWER_REPORT, acceptance: [{ text: "a", status: "met", note: "evidence[0]" }] },
    };
    const result = planReviewOutcomes({
      tasks: [original, review],
      verdicts: { "T-2": verdict },
      config: CONFIG,
    });
    assert.deepEqual(result.actions.map((action) => action.type), ["hold_card"]);
    assert.equal(result.actions[0].code, "review_reopen_exhausted");
    assert.equal(result.actions[0].blocked_reason, "decision");
    assert.ok(
      result.actions[0].question.includes('"b"'),
      "the human's question names the acceptance item the verdict never covered",
    );
  });

  it("parks an epic and names the duplicated child when the rollup gap outlives the bound", () => {
    const epic = card({ kind: "epic", identifier: "E-1" });
    const child = card({ identifier: "T-9", status: "done", parent_id: "id-E-1" });
    const review = reviewCard({
      meta: { review_of: "E-1", flow: "B", review_round: 1, review_retry: "2" },
    });
    const duplicateLine = { text: "child done", status: "met", note: "evidence[1]", ref: "T-9" };
    const result = planReviewOutcomes({
      tasks: [epic, child, review],
      verdicts: { "T-2": approve },
      reportsByRef: {
        "E-1": {
          is_rollup: true,
          acceptance: [duplicateLine, { ...duplicateLine }],
          evidence: [{ kind: "commit", sha: "abc1234" }],
        },
      },
      config: CONFIG,
    });
    assert.deepEqual(result.actions.map((action) => action.type), ["hold_card"]);
    assert.equal(result.actions[0].code, "review_reopen_exhausted");
    assert.ok(
      result.actions[0].question.includes('"T-9"'),
      "the human's question names the duplicated child",
    );
  });

  it("parks the original and names the unanchored items when the evidence gap outlives the bound", () => {
    const original = card({ acceptance: ["a"] });
    const review = reviewCard({
      meta: { review_of: "T-1", flow: "B", review_round: 1, review_retry: "2" },
    });
    const verdict = {
      ...approve,
      report: {
        ...REVIEWER_REPORT,
        acceptance: [{ text: "a", status: "met", note: "looks right" }],
      },
    };
    const result = planReviewOutcomes({
      tasks: [original, review],
      verdicts: { "T-2": verdict },
      config: CONFIG,
    });
    assert.deepEqual(result.actions.map((action) => action.type), ["hold_card"]);
    assert.equal(result.actions[0].code, "review_reopen_exhausted");
    assert.ok(
      result.actions[0].question.includes('"a"'),
      "the human's question names the acceptance item with no evidence anchor",
    );
  });

  it("finishes an interrupted reopen without touching a re-claimed card", () => {
    const interrupted = reviewCard({
      status: "in_progress",
      heartbeat_at: "2026-10-19T09:00:00.000Z",
      meta: {
        review_of: "T-1",
        flow: "B",
        review_round: 1,
        review_retry: "1",
        review_reopen_at: "2026-10-19T10:00:00.000Z",
      },
    });
    const result = outcomes({
      tasks: [card(), interrupted],
      verdicts: {},
      config: CONFIG,
      now: NOW,
    });
    assert.deepEqual(result.actions.map((action) => action.type), ["reopen_review"]);
    assert.equal(result.actions[0].reviewStatus, "in_progress");
    assert.equal(result.actions[0].reason, "reopen_interrupted");

    const reclaimed = reviewCard({
      status: "in_progress",
      heartbeat_at: "2026-10-19T11:00:00.000Z",
      meta: {
        review_of: "T-1",
        flow: "B",
        review_round: 1,
        review_retry: "1",
        review_reopen_at: "2026-10-19T10:00:00.000Z",
      },
    });
    assert.deepEqual(
      outcomes({ tasks: [card(), reclaimed], verdicts: {}, config: CONFIG, now: NOW }).actions,
      [],
      "a fresh heartbeat means someone re-claimed it after the marker",
    );
  });

  it("says nothing while the reviewer has not delivered yet", () => {
    const pending = reviewCard({ status: "in_progress" });
    assert.deepEqual(outcomes({ tasks: [card(), pending], verdicts: {}, config: CONFIG }).alerts, []);
  });

  it("alerts on an original the snapshot does not contain", () => {
    const result = outcomes({ tasks: [reviewCard()], verdicts: { "T-2": approve }, config: CONFIG });
    assert.deepEqual(result.actions, []);
    assert.deepEqual(result.alerts.map((alert) => alert.type), ["original_unseen"]);
  });

  it("keeps original_unseen exact when the snapshot is complete", () => {
    const [alert] = outcomes({ tasks: [reviewCard()], verdicts: { "T-2": approve }, config: CONFIG }).alerts;
    assert.equal(alert.type, "original_unseen");
    assert.equal(alert.reason, undefined);
    assert.equal(alert.undecidable, undefined);
    assert.equal(alert.dedupKey, "original_unseen|T-2|T-1");
  });

  it("alerts on a conflicting verdict instead of acting on a done card", () => {
    const result = outcomes({ tasks: [card({ status: "done" }), reviewCard()], verdicts: { "T-2": reject }, config: CONFIG });
    assert.deepEqual(result.actions, []);
    assert.deepEqual(result.alerts.map((alert) => alert.type), ["verdict_conflict"]);
  });

  it("alerts on an original in a state the plan does not cover", () => {
    const blocked = card({ status: "blocked" });
    const result = outcomes({ tasks: [blocked, reviewCard()], verdicts: { "T-2": approve }, config: CONFIG });
    assert.deepEqual(result.actions, []);
    assert.deepEqual(result.alerts.map((alert) => alert.type), ["original_unexpected_status"]);
  });

  it("reopens a review card when a verdict report is written by somebody other than the reviewer", () => {
    const review = reviewCard({
      assignee_id: "Reviewer",
      assignee: { id: "Reviewer", display_name: "Reviewer", kind: "agent" },
    });
    const mismatchedVerdict = {
      ok: true,
      verdict: "APPROVE",
      findings: "",
      report: { author: { id: "Worker", display_name: "Worker", kind: "agent" }, author_id: "Worker" },
    };
    const result = planWorkflowTick({
      tasks: [card(), review],
      verdicts: { "T-2": mismatchedVerdict },
      config: CONFIG,
      now: NOW,
    });
    assert.deepEqual(result.actions.map((action) => action.type), ["reopen_review"]);
    assert.equal(result.actions[0].retry, 1);
    assert.equal(result.actions[0].reason, "report_author_mismatch");
    assert.equal(result.actions[0].reviewStatus, "in_review");
    assert.ok(result.actions[0].note.includes("Reviewer"), "reopen note names the expected reviewer");
    assert.ok(result.actions[0].note.includes("Worker"), "reopen note names the mismatched report author");
    assert.deepEqual(result.alerts.map((alert) => alert.type), ["review_report_not_by_reviewer"]);
    assert.equal(result.alerts[0].expected, "Reviewer");
    assert.equal(result.alerts[0].author, "Worker");

    // A report with no identifiable author also reopens and names the expected reviewer.
    const anonymous = planWorkflowTick({
      tasks: [card(), review],
      verdicts: { "T-2": { ok: true, verdict: "APPROVE", findings: "", report: {} } },
      config: CONFIG,
      now: NOW,
    });
    assert.deepEqual(anonymous.actions.map((action) => action.type), ["reopen_review"]);
    assert.equal(anonymous.actions[0].reason, "report_author_mismatch");
    assert.ok(anonymous.actions[0].note.includes("Reviewer"));
    assert.equal(anonymous.alerts[0].author, null);
  });

  it("exhausts bounded reopens on repeated author mismatch and holds the original with E2", () => {
    const mismatchedVerdict = {
      ok: true,
      verdict: "APPROVE",
      findings: "",
      report: { author: { id: "Worker", display_name: "Worker", kind: "agent" }, author_id: "Worker" },
    };
    const makeReview = (retry) =>
      reviewCard({
        assignee_id: "Reviewer",
        assignee: { id: "Reviewer", display_name: "Reviewer", kind: "agent" },
        meta: {
          review_of: "T-1",
          flow: "B",
          review_round: 1,
          ...(retry === undefined ? {} : { review_retry: String(retry) }),
        },
      });

    const first = planWorkflowTick({
      tasks: [card(), makeReview(0)],
      verdicts: { "T-2": mismatchedVerdict },
      config: CONFIG,
      now: NOW,
    });
    assert.deepEqual(first.actions.map((action) => action.type), ["reopen_review"]);
    assert.equal(first.actions[0].retry, 1);
    assert.equal(first.actions[0].reason, "report_author_mismatch");
    assert.deepEqual(first.alerts.map((alert) => alert.type), ["review_report_not_by_reviewer"]);

    const second = planWorkflowTick({
      tasks: [card(), makeReview(1)],
      verdicts: { "T-2": mismatchedVerdict },
      config: CONFIG,
      now: NOW,
    });
    assert.deepEqual(second.actions.map((action) => action.type), ["reopen_review"]);
    assert.equal(second.actions[0].retry, 2);
    assert.equal(second.actions[0].reason, "report_author_mismatch");
    assert.deepEqual(second.alerts.map((alert) => alert.type), ["review_report_not_by_reviewer"]);

    const third = planWorkflowTick({
      tasks: [card(), makeReview(2)],
      verdicts: { "T-2": mismatchedVerdict },
      config: CONFIG,
      now: NOW,
    });
    assert.equal(
      third.actions.some((action) => action.type === "reopen_review"),
      false,
      "exhausted mismatch emits no further reopen_review",
    );
    assert.deepEqual(third.actions.map((action) => action.type), ["hold_card"]);
    assert.equal(third.actions[0].code, "review_reopen_exhausted");
    assert.equal(third.actions[0].e_code, "E2");
    assert.equal(third.actions[0].blocked_reason, "decision");
    assert.equal(third.actions[0].close_review, true);
    assert.ok(third.actions[0].question.includes("Reviewer"), "hold question names the expected reviewer");
    assert.ok(third.actions[0].question.includes("Worker"), "hold question names the mismatched report author");
    assert.ok(third.alerts.some((alert) => alert.type === "review_report_not_by_reviewer"));
    const exhaustedAlert = third.alerts.find((alert) => alert.type === "review_retries_exhausted");
    assert.ok(exhaustedAlert, "exhausted mismatch raises review_retries_exhausted");
    assert.equal(exhaustedAlert.reason, "report_author_mismatch");
    assert.equal(exhaustedAlert.expected, "Reviewer");
    assert.equal(exhaustedAlert.author, "Worker");
  });

  it("does not reopen an author-mismatched review whose original is already done", () => {
    const result = planReviewOutcomes({
      tasks: [card({ status: "done" }), reviewCard()],
      verdicts: {
        "T-2": {
          ok: true,
          verdict: "APPROVE",
          findings: "",
          report: { author: { id: "linus", display_name: "linus", kind: "agent" }, author_id: "linus" },
        },
      },
      config: CONFIG,
    });
    assert.deepEqual(result.actions, []);
    assert.deepEqual(result.alerts.map((alert) => alert.type), ["review_report_not_by_reviewer"]);
  });

  it("reports a review card that has produced no verdict for too long", () => {
    const stale = reviewCard({ status: "todo", status_changed_at: "2026-10-19T08:00:00.000Z" });
    const reported = planReviewOutcomes({ tasks: [card(), stale], verdicts: {}, config: CONFIG, now: NOW });
    assert.deepEqual(reported.alerts.map((alert) => alert.type), ["review_aging"]);
    assert.equal(reported.alerts[0].thresholdMs, 3_600_000);

    const fresh = reviewCard({ status: "todo", status_changed_at: "2026-10-19T09:30:00.000Z" });
    assert.deepEqual(planReviewOutcomes({ tasks: [card(), fresh], verdicts: {}, config: CONFIG, now: NOW }).alerts, []);

    // A configured threshold is honoured.
    assert.deepEqual(
      planReviewOutcomes({
        tasks: [card(), fresh],
        verdicts: {},
        config: { ...CONFIG, reviewAgingMs: 5 * 60_000 },
        now: NOW,
      }).alerts.map((alert) => alert.type),
      ["review_aging"],
    );
  });

  it("always closes the review card it dispatched", () => {
    const result = outcomes({
      tasks: [card(), reviewCard()],
      verdicts: { "T-2": approve },
      config: CONFIG,
    });
    assert.deepEqual(types(result), ["approve"]);
    assert.equal(result.actions[0].closeReview, true);
    assert.deepEqual(result.alerts.map((alert) => alert.type), []);

    const stale = outcomes({
      tasks: [card({ delivery_round: 2 }), reviewCard()],
      verdicts: {},
      config: CONFIG,
    });
    assert.deepEqual(types(stale), ["close_review"]);
    assert.equal(stale.actions[0].reason, "round_mismatch");
  });

  it("never touches a review card that is already terminal", () => {
    for (const status of ["done", "canceled"]) {
      const result = outcomes({
        tasks: [card(), reviewCard({ status })],
        verdicts: { "T-2": approve },
        config: CONFIG,
      });
      assert.deepEqual(result.actions, []);
      assert.deepEqual(result.alerts, []);
    }
  });

  it("records the loop's own acceptance marker as a constant the SLA pass shares", () => {
    assert.equal(LOOP_ACCEPTOR, "loop-review");
  });
});

// ---------------------------------------------------------------------------
// The whole pass
// ---------------------------------------------------------------------------

describe("planWorkflowTick", () => {
  it("runs outcomes before dispatch, so a card approved this tick is not re-dispatched", () => {
    const result = planWorkflowTick({
      tasks: [card(), reviewCard()],
      verdicts: { "T-2": { ok: true, verdict: "APPROVE", findings: "", report: REVIEWER_REPORT } },
      config: CONFIG,
      now: NOW,
    });
    assert.deepEqual(types(result), ["approve"]);
    assert.deepEqual(result.summary, {
      reconciled: 0,
      approved: 1,
      held_recovered: 0,
      held: 0,
      evolutionPlanned: 0,
      evolutionReplanned: 0,
      checkpointed: 0,
      rejected: 0,
      dispatched: 0,
      autoAccepted: 0,
      closed: 0,
      actions: 1,
      alerts: 0,
    });
  });

  it("includes reconcile notices and container changes", () => {
    const result = planWorkflowTick({
      tasks: [card({ status: "in_progress" })],
      reconcileActions: [
        { epic: "E-1", status: "todo", action: "start", reason: "child_in_progress", child: "T-1" },
        { epic: "E-2", status: "in_progress", action: "none", reason: "no_delivery_evidence" },
      ],
      config: { ...CONFIG, assignee: null },
      now: NOW,
    });
    assert.deepEqual(result.changes, [{ epic: "E-1", action: "start", reason: "child_in_progress", child: "T-1" }]);
    assert.deepEqual(result.alerts.map((alert) => alert.reason ?? alert.type), ["no_delivery_evidence"]);
  });

  it("caps the total number of actions in one pass", () => {
    const tasks = Array.from({ length: 5 }, (_, index) =>
      card({ identifier: `T-${index + 1}`, status_changed_at: `2026-10-19T0${index}:00:00.000Z` }),
    );
    const result = planWorkflowTick({ tasks, config: { ...CONFIG, maxActions: 3 }, now: NOW });
    assert.equal(result.actions.length, 3);
    assert.equal(result.summary.dispatched, 3);
  });

  it("reports a combined outcome+dispatch overflow once", () => {
    const tasks = [
      card(),
      reviewCard(),
      card({ identifier: "T-3", status_changed_at: "2026-10-19T09:00:00.000Z" }),
      card({ identifier: "T-4", status_changed_at: "2026-10-19T10:00:00.000Z" }),
    ];
    const result = planWorkflowTick({
      tasks,
      verdicts: { "T-2": { ok: true, verdict: "APPROVE", findings: "", report: REVIEWER_REPORT } },
      config: { ...CONFIG, maxActions: 2 },
      now: NOW,
    });
    assert.equal(result.actions.length, 2);
    assert.deepEqual(result.actions.map((action) => action.type), ["approve", "create_review"]);
    assert.deepEqual(result.alerts.find((alert) => alert.type === "actions_capped"), {
      type: "actions_capped",
      cap: 2,
      dropped: 1,
      outcomes: 1,
      landing: 0,
      autoAccept: 0,
      dispatch: 2,
      dedupKey: "actions_capped|2",
    });
    assert.equal(result.alerts.some((alert) => alert.type === "dispatch_capped"), false);
    assert.equal(result.summary.actions, 2);
    assert.equal(result.summary.alerts, result.alerts.length);
  });

  it("keeps dispatch_capped as a separate finding when dispatch alone overflows", () => {
    const tasks = [
      card(),
      reviewCard(),
      card({ identifier: "T-3", status_changed_at: "2026-10-19T09:00:00.000Z" }),
      card({ identifier: "T-4", status_changed_at: "2026-10-19T10:00:00.000Z" }),
      card({ identifier: "T-5", status_changed_at: "2026-10-19T11:00:00.000Z" }),
    ];
    const result = planWorkflowTick({
      tasks,
      verdicts: { "T-2": { ok: true, verdict: "APPROVE", findings: "", report: REVIEWER_REPORT } },
      config: { ...CONFIG, maxActions: 2 },
      now: NOW,
    });
    assert.equal(result.actions.length, 2);
    assert.ok(result.alerts.some((alert) => alert.type === "dispatch_capped"));
    assert.ok(result.alerts.some((alert) => alert.type === "actions_capped"));
    assert.equal(result.summary.alerts, result.alerts.length);
  });

  it("never invents a review_cards_unclosable alert — the loop can always close", () => {
    const result = planWorkflowTick({
      tasks: [card(), reviewCard()],
      verdicts: {},
      config: CONFIG,
      now: NOW,
    });
    assert.equal(result.alerts.some((alert) => alert.type === "review_cards_unclosable"), false);
  });
});

describe("acceptance modes (the card decides who closes)", () => {
  const verdict = { ok: true, verdict: "APPROVE", findings: "", report: REVIEWER_REPORT };

  const plan = (fields = {}) =>
    planReviewOutcomes({
      tasks: [card({ parent_id: null, ...fields }), reviewCard()],
      verdicts: { "T-2": verdict },
      config: CONFIG,
      now: NOW,
    });

  it("reads the structural review marker before the meta fallback", () => {
    assert.equal(isReviewCard({ review_of_id: "id-T-1" }), true);
    assert.equal(isReviewCard({ review_of_id: "id-T-1", meta: {} }), true);
    assert.equal(reviewRoundOf({ review_round: 3, meta: { review_round: 9 } }), 3, "the column wins");
    assert.equal(reviewRoundOf({ review_round: null, meta: { review_round: 9 } }), 9, "meta is the fallback");
  });

  it("approves an agent original and closes the review card", () => {
    const result = plan({ acceptance_mode: "auto" });
    assert.deepEqual(types(result), ["approve"]);
    const action = result.actions[0];
    assert.equal(action.originalRef, "T-1");
    assert.equal(action.reviewRef, "T-2");
    assert.equal(action.round, 1);
    assert.equal(action.acceptedBy, LOOP_ACCEPTOR);
    assert.equal(action.closeReview, true);
    assert.equal(action.held, undefined, "a fresh card carries no acceptance marker");
  });

  it("recovers an agent acceptance already written to the original (held)", () => {
    const result = plan({
      acceptance_mode: "auto",
      meta: { accepted_by: LOOP_ACCEPTOR, accepted_round: "1" },
    });
    assert.deepEqual(types(result), ["approve"]);
    assert.equal(
      result.actions[0].held,
      true,
      "the marker is on the card: only land/move/close remain",
    );
  });

  it("does not treat another round's acceptance marker as held", () => {
    const result = plan({
      acceptance_mode: "auto",
      meta: { accepted_by: LOOP_ACCEPTOR, accepted_round: "0" },
    });
    assert.equal(result.actions[0].held, undefined);
  });

  it("records an APPROVE on a human original, closes the review card, and leaves the original", () => {
    const result = plan({ acceptance_mode: "human" });
    assert.deepEqual(types(result), ["record_verdict"]);
    const action = result.actions[0];
    assert.equal(action.originalRef, "T-1");
    assert.equal(action.reviewRef, "T-2");
    assert.equal(action.round, 1);
    assert.equal(action.reason, "verdict_recorded");
    assert.equal(action.closeReview, true);
    assert.equal(action.acceptedBy, undefined, "the loop does not accept a human card");
  });

  it("recovers a human verdict already recorded on the original (held)", () => {
    const result = planReviewOutcomes({
      tasks: [
        card({
          acceptance_mode: "human",
          meta: { review_verdict: "approve", review_verdict_round: "1" },
        }),
        reviewCard(),
      ],
      verdicts: { "T-2": verdict },
      config: CONFIG,
      now: NOW,
    });
    assert.deepEqual(types(result), ["record_verdict"]);
    assert.equal(result.actions[0].held, true, "the writes are skipped and only the close runs");
  });

  it("rejects a human original onto the rework path", () => {
    const result = planReviewOutcomes({
      tasks: [card({ acceptance_mode: "human" }), reviewCard()],
      verdicts: {
        "T-2": {
          ok: true,
          verdict: "REJECT",
          findings: "1. still missing the e2e case",
          report: { author: REVIEWER_REPORT.author },
        },
      },
      config: CONFIG,
      now: NOW,
    });
    assert.deepEqual(types(result), ["reject_task"]);
    assert.equal(result.actions[0].originalRef, "T-1");
  });

  it("records an ad-hoc review on an off original without moving it", () => {
    assert.deepEqual(types(plan({ acceptance_mode: "off" })), ["close_review"]);
  });
});

// ---------------------------------------------------------------------------
// Containers are reviewed too (round 2)
// ---------------------------------------------------------------------------

describe("epics are reviewed like any other card", () => {
  const verdict = { ok: true, verdict: "APPROVE", findings: "", report: REVIEWER_REPORT };
  const epicCard = (fields = {}) => card({ identifier: "E-1", kind: "epic", ...fields });
  /** A terminal child so the current-round rollup is faithful. */
  const doneChild = (epic) =>
    card({ identifier: "T-3", status: "done", parent_id: epic.id, acceptance_mode: "off" });
  const epicReview = () =>
    reviewCard({ meta: { review_of: "E-1", flow: "B", review_round: 1 } });
  const rollup = (child) => ({
    is_rollup: true,
    acceptance: [{ ref: child.identifier, status: "met", note: "done — evidence[1]" }],
    evidence: [{ kind: "commit", sha: "abc1234" }],
  });

  it("dispatches an agent-mode epic exactly as a task", () => {
    const result = planReviewDispatch({ tasks: [epicCard({ acceptance_mode: "auto" })], config: CONFIG });
    assert.deepEqual(types(result), ["create_review"]);
    assert.equal(result.actions[0].originalRef, "E-1");
    const task = planReviewDispatch({ tasks: [card()], config: CONFIG });
    assert.equal(result.actions[0].reviewer, task.actions[0].reviewer);
  });

  it("dispatches a human-mode epic exactly as an agent-mode one", () => {
    const human = planReviewDispatch({ tasks: [epicCard({ acceptance_mode: "human" })], config: CONFIG });
    const agent = planReviewDispatch({ tasks: [epicCard({ acceptance_mode: "auto" })], config: CONFIG });
    assert.deepEqual(types(human), ["create_review"]);
    assert.deepEqual(human.actions, agent.actions);
  });

  it("still dispatches nothing for an explicit off epic", () => {
    const result = planReviewDispatch({ tasks: [epicCard({ acceptance_mode: "off" })], config: CONFIG });
    assert.deepEqual(result.actions, []);
  });

  it("approves an epic only on a faithful current-round rollup", () => {
    const epic = epicCard({ acceptance_mode: "auto" });
    const child = doneChild(epic);
    const plan = (reportsByRef) =>
      planReviewOutcomes({
        tasks: [epic, child, epicReview()],
        verdicts: { "T-2": verdict },
        reportsByRef,
        config: CONFIG,
        now: NOW,
      });

    const result = plan({ "E-1": rollup(child) });
    assert.deepEqual(types(result), ["approve"]);
    assert.equal(result.actions[0].originalRef, "E-1");
    assert.equal(result.actions[0].acceptedBy, LOOP_ACCEPTOR);

    const unverified = plan({});
    assert.equal(unverified.actions.some((action) => action.type === "approve"), false);
    assert.ok(unverified.alerts.some((alert) => alert.type === "verdict_incomplete"));
  });

  it("records a human epic's APPROVE and leaves the container open for the person", () => {
    const epic = epicCard({ acceptance_mode: "human" });
    const child = doneChild(epic);
    const result = planReviewOutcomes({
      tasks: [epic, child, epicReview()],
      verdicts: { "T-2": verdict },
      reportsByRef: { "E-1": rollup(child) },
      config: CONFIG,
      now: NOW,
    });
    assert.deepEqual(types(result), ["record_verdict"]);
    assert.equal(result.actions[0].originalRef, "E-1");
    assert.equal(result.actions[0].acceptedBy, undefined);
  });

  it("rejects an epic onto the fix-child path", () => {
    const epic = epicCard({ acceptance_mode: "auto" });
    const child = doneChild(epic);
    const result = planReviewOutcomes({
      tasks: [epic, child, epicReview()],
      verdicts: {
        "T-2": { ok: true, verdict: "REJECT", findings: "1. a child is missing", report: { author: REVIEWER_REPORT.author } },
      },
      reportsByRef: { "E-1": rollup(child) },
      config: CONFIG,
      now: NOW,
    });
    assert.deepEqual(types(result), ["reject_epic"]);
    assert.equal(result.actions[0].originalRef, "E-1");
    assert.equal(result.actions[0].acceptanceMode, "off", "the fix child is never reviewed or handed to a person");
  });
});

// ---------------------------------------------------------------------------
// De-duplication keys
// ---------------------------------------------------------------------------

describe("workflow alert dedup keys", () => {
  const unreadable = (verdicts = {}) =>
    outcomes({
      tasks: [card(), reviewCard()],
      verdicts,
      config: CONFIG,
      now: NOW,
    }).alerts.find((alert) => alert.type === "verdict_unreadable");

  it("is stable for the same state", () => {
    assert.equal(unreadable().dedupKey, unreadable().dedupKey);
  });

  it("changes when the unreadable reason changes", () => {
    const missing = unreadable();
    const noVerdict = unreadable({ "T-2": { ok: false, reason: "no_verdict" } });
    assert.notEqual(missing.dedupKey, noVerdict.dedupKey);
  });

  it("changes when the review card's status or audited round changes", () => {
    const aging = (status, round) =>
      outcomes({
        tasks: [
          card({ delivery_round: round }),
          reviewCard({ status, meta: { review_of: "T-1", flow: "B", review_round: round } }),
        ],
        verdicts: {},
        config: CONFIG,
        now: "2026-10-23T10:00:00.000Z",
      }).alerts.find((alert) => alert.type === "review_aging");
    assert.ok(aging("todo", 1));
    assert.notEqual(aging("todo", 1).dedupKey, aging("blocked", 1).dedupKey);
    assert.notEqual(aging("todo", 1).dedupKey, aging("todo", 2).dedupKey);
  });

  it("keys a reconcile alert by its blocking set, order-insensitively", () => {
    const reconcile = (blocking) =>
      classifyReconcileActions([
        { epic: "E-1", reason: "no_delivery_evidence", action: "none", blocking },
      ]).alerts[0];
    const one = reconcile([{ identifier: "T-1" }]);
    const same = reconcile([{ identifier: "T-1" }]);
    const two = reconcile([{ identifier: "T-1" }, { identifier: "T-2" }]);
    const reversed = reconcile([{ identifier: "T-2" }, { identifier: "T-1" }]);
    assert.equal(one.dedupKey, same.dedupKey);
    assert.equal(two.dedupKey, reversed.dedupKey);
    assert.notEqual(one.dedupKey, two.dedupKey);
  });
});

// ---------------------------------------------------------------------------
// 0031 — review decision, the review-card assignee, auto-accept
// ---------------------------------------------------------------------------

describe("planReviewDispatch — acceptance mode and the reconcile assignee", () => {
  it("skips a card that does not require review", () => {
    const result = planReviewDispatch({
      tasks: [card({ acceptance_mode: "off" })],
      config: CONFIG,
    });
    assert.deepEqual(result.actions, []);
    assert.deepEqual(result.alerts, []);
  });

  it("dispatches a human card exactly as an agent card", () => {
    const human = planReviewDispatch({
      tasks: [card({ acceptance_mode: "human" })],
      config: CONFIG,
    });
    const agent = planReviewDispatch({
      tasks: [card({ acceptance_mode: "auto" })],
      config: CONFIG,
    });
    assert.deepEqual(types(human), ["create_review"]);
    assert.deepEqual(human.actions, agent.actions, "the mode selects the closer, not the review");
  });

  it("does not dispatch a human card whose current round already has a done review", () => {
    const result = planReviewDispatch({
      tasks: [card({ acceptance_mode: "human" }), reviewCard({ status: "done" })],
      config: CONFIG,
    });
    assert.deepEqual(result.actions, [], "no second review loop");
    assert.deepEqual(
      result.alerts.map((alert) => alert.type),
      ["review_awaiting_human_acceptance"],
      "a finished review waiting on a person is the designed state, not a finding",
    );
  });

  it("dispatches every reviewable card to the reconcile assignee", () => {
    const result = planReviewDispatch({
      tasks: [
        card({ identifier: "T-1", project_id: "p1" }),
        card({ identifier: "T-2", project_id: "p2" }),
        card({ identifier: "T-3", project_id: "p3" }),
      ],
      config: { ...CONFIG, assignee: "jobs" },
    });
    const byRef = Object.fromEntries(result.actions.map((action) => [action.originalRef, action.reviewer]));
    assert.equal(byRef["T-1"], "jobs", "the reconcile assignee is the only source");
    assert.equal(byRef["T-2"], "jobs");
    assert.equal(byRef["T-3"], "jobs");
  });

  it("aggregates the unconfigured-assignee alert by project", () => {
    const result = planReviewDispatch({
      tasks: [
        card({ identifier: "T-1", project_id: "p1" }),
        card({ identifier: "T-2", project_id: "p1" }),
        card({ identifier: "T-3", project_id: "p2" }),
      ],
      config: { ...CONFIG, assignee: null },
    });
    assert.deepEqual(result.alerts, [
      {
        type: "dispatch_skipped",
        reason: "reviewer_not_configured",
        waiting: 3,
        projects: [
          { project: "p1", waiting: 2 },
          { project: "p2", waiting: 1 },
        ],
      },
    ]);
    assert.deepEqual(result.actions, []);
  });

  it("uses the reconcile assignee for the self-review guard", () => {
    const result = planReviewDispatch({
      tasks: [card({ identifier: "T-1", project_id: "p1" })],
      config: { ...CONFIG, assignee: "linus" },
    });
    assert.deepEqual(result.actions, []);
    assert.equal(result.alerts[0].type, "self_review_not_independent");
    assert.equal(result.alerts[0].reviewer, "linus");
  });

});

describe("planAutoAccept — no review required", () => {
  const autoCard = (fields = {}) =>
    card({ acceptance_mode: "off", status: "in_review", ...fields });

  it("auto-accepts a delivered card that does not require review", () => {
    const result = planAutoAccept({ tasks: [autoCard()], config: { ...CONFIG } });
    assert.deepEqual(result.actions, [
      {
        type: "auto_accept",
        originalRef: "T-1",
        round: 1,
        acceptedBy: LOOP_AUTO_ACCEPTOR,
        held: false,
        projectId: "proj",
        title: "Do the thing",
        deliveryRound: 1,
      },
    ]);
    assert.deepEqual(result.alerts, []);
  });

  it("never auto-accepts a card that requires review", () => {
    const result = planAutoAccept({
      tasks: [card({ acceptance_mode: "auto" })],
      config: { ...CONFIG },
    });
    assert.deepEqual(result.actions, []);
  });

  it("lets an active review block, and a canceled review release, the card", () => {
    const active = planAutoAccept({
      tasks: [autoCard(), reviewCard({ status: "in_review" })],
      config: { ...CONFIG },
    });
    assert.deepEqual(active.actions, []);

    const canceled = planAutoAccept({
      tasks: [autoCard(), reviewCard({ status: "canceled" })],
      config: { ...CONFIG },
    });
    assert.deepEqual(canceled.actions.map((action) => action.type), ["auto_accept"]);
  });

  it("auto-accepts only off cards, regardless of scope", () => {
    for (const mode of ["agent", "human"]) {
      const planned = planAutoAccept({
        tasks: [autoCard({ acceptance_mode: mode })],
        config: CONFIG,
      });
      assert.deepEqual(planned.actions, [], mode);
    }
    for (const parent_id of [null, "E-1"]) {
      const planned = planAutoAccept({
        tasks: [autoCard({ parent_id })],
        config: CONFIG,
      });
      assert.deepEqual(
        planned.actions.map((action) => action.type),
        ["auto_accept"],
        `parent=${parent_id}`,
      );
    }
  });

  it("marks a crash-recovery marker as held", () => {
    const result = planAutoAccept({
      tasks: [
        autoCard({
          meta: { accepted_by: LOOP_AUTO_ACCEPTOR, accepted_round: "1" },
        }),
      ],
      config: { ...CONFIG },
    });
    assert.equal(result.actions[0].held, true);
  });

  it("excludes review cards (the structural marker, not meta.flow)", () => {
    const result = planAutoAccept({
      tasks: [reviewCard({ status: "in_review", acceptance_mode: "off" })],
      config: { ...CONFIG },
    });
    assert.deepEqual(result.actions, []);
  });

  it("plans exactly the cards the write gate will accept", () => {
    // One rule, not a matrix: the planner releases an `off` card and the board
    // accepts it; agent/human cards are never released.
    for (const mode of ["off", "auto", "human"]) {
      const task = autoCard({ acceptance_mode: mode });
      const planned = planAutoAccept({ tasks: [task], config: CONFIG });
      assert.equal(
        planned.actions.length === 1,
        mode === "off",
        `mode=${mode}: plan and the gate must agree`,
      );
    }
  });

  it("requires a current-round report to cover a non-empty baseline", () => {
    const baseline = ["a", "b"];
    const noReport = planAutoAccept({
      tasks: [autoCard({ acceptance: baseline })],
      config: { ...CONFIG },
    });
    assert.deepEqual(noReport.actions, []);
    assert.equal(noReport.alerts[0].reason, "acceptance_unverified");

    const incomplete = planAutoAccept({
      tasks: [autoCard({ acceptance: baseline })],
      reportsByRef: { "T-1": { acceptance: [{ text: "a", status: "met" }] } },
      config: { ...CONFIG },
    });
    assert.deepEqual(incomplete.actions, []);
    assert.equal(incomplete.alerts[0].reason, "acceptance_incomplete");
    assert.deepEqual(incomplete.alerts[0].missing, ["b"]);

    const complete = planAutoAccept({
      tasks: [autoCard({ acceptance: baseline })],
      reportsByRef: {
        "T-1": {
          acceptance: [
            { text: "a", status: "met" },
            { text: "b", status: "met" },
          ],
        },
      },
      config: { ...CONFIG },
    });
    assert.deepEqual(complete.actions.map((action) => action.type), ["auto_accept"]);
  });

  it("requires a current-round rollup that names every child before accepting an epic", () => {
    const epic = autoCard({ identifier: "E-1", kind: "epic" });
    const children = [
      card({ identifier: "T-2", status: "done", parent_id: "id-E-1" }),
      card({ identifier: "T-3", status: "canceled", parent_id: "id-E-1" }),
    ];
    const tasks = [epic, ...children];
    const config = { ...CONFIG };

    const missing = planAutoAccept({ tasks, config });
    assert.deepEqual(missing.actions, []);
    assert.equal(missing.alerts[0].reason, "rollup_unverified");

    const unmarked = planAutoAccept({
      tasks,
      reportsByRef: { "E-1": { acceptance: [] } },
      config,
    });
    assert.equal(unmarked.alerts[0].reason, "rollup_unverified", "content without the marker is not a rollup");

    const evidence = [{ kind: "commit", sha: "abc1234" }];
    const stale = planAutoAccept({
      tasks,
      reportsByRef: {
        "E-1": {
          is_rollup: true,
          acceptance: [{ text: "done", status: "met", note: "evidence[1]", ref: "T-2" }],
          evidence,
        },
      },
      config,
    });
    assert.deepEqual(stale.actions, []);
    assert.equal(stale.alerts[0].reason, "rollup_stale");
    assert.deepEqual(stale.alerts[0].missingChildren, ["T-3"]);

    const complete = planAutoAccept({
      tasks,
      reportsByRef: {
        "E-1": {
          is_rollup: true,
          acceptance: [
            { text: "done", status: "met", note: "evidence[1] — the child's own anchor", ref: "T-2" },
            { text: "dropped", status: "not_applicable", note: "scope withdrawn", ref: "T-3" },
          ],
          evidence,
        },
      },
      config,
    });
    assert.deepEqual(complete.actions.map((action) => action.type), ["auto_accept"]);
  });

  it("requires each done child's line to cite a resolving anchor", () => {
    const epic = autoCard({ identifier: "E-1", kind: "epic" });
    const children = [
      card({ identifier: "T-2", status: "done", parent_id: "id-E-1" }),
      card({ identifier: "T-3", status: "canceled", parent_id: "id-E-1" }),
    ];
    const tasks = [epic, ...children];
    const plan = planAutoAccept({
      tasks,
      reportsByRef: {
        "E-1": {
          is_rollup: true,
          acceptance: [
            { text: "done", status: "met", ref: "T-2" },
            { text: "dropped", status: "not_applicable", note: "scope withdrawn", ref: "T-3" },
          ],
          evidence: [{ kind: "commit", sha: "abc1234" }],
        },
      },
      config: { ...CONFIG },
    });
    assert.deepEqual(plan.actions, []);
    assert.equal(plan.alerts[0].reason, "rollup_stale");
    assert.deepEqual(plan.alerts[0].uncitedChildren, [{ ref: "T-2", reason: "no_anchor" }]);
  });
});

describe("planWorkflowTick — auto-accept ordering", () => {
  it("runs auto-accept after outcomes and before dispatch, and reports the count", () => {
    const result = planWorkflowTick({
      tasks: [card({ identifier: "T-1", acceptance_mode: "off" })],
      config: { ...CONFIG },
      now: NOW,
    });
    assert.deepEqual(types(result), ["auto_accept"]);
    assert.equal(result.summary.autoAccepted, 1);
    assert.equal(result.summary.dispatched, 0);
  });

  it("does not dispatch a card that auto-accept already handled", () => {
    const result = planWorkflowTick({
      tasks: [card({ identifier: "T-1", acceptance_mode: "off" })],
      config: { ...CONFIG },
      now: NOW,
    });
    assert.deepEqual(result.actions.map((action) => action.type), ["auto_accept"]);
  });
});

// ---------------------------------------------------------------------------
// The loop breakers — a card that keeps coming back is parked, not re-reviewed
// ---------------------------------------------------------------------------

describe("loop breakers", () => {
  const tick = (tasks, config = {}) =>
    planWorkflowTick({ tasks, verdicts: {}, reportsByRef: {}, config: { ...CONFIG, ...config } });

  it("does not park an undelivered round on the old round count", () => {
    // TP-0129 r4: a fourth delivery round was held before its review ran.
    const result = tick([
      card({ status: "in_review", delivery_round: 4, meta: { review_rejects: "0" } }),
    ]);
    assert.deepEqual(types(result), ["create_review"], "the delivery is reviewed, not parked");
  });

  it("parks a todo card after the fourth review rejection", () => {
    const result = tick([
      card({
        status: "todo",
        delivery_round: 5,
        meta: { review_rejects: "4", loop_hold_retry_base: "0" },
      }),
    ]);
    assert.equal(result.actions[0].type, "hold_card");
    const hold = result.actions[0];
    assert.equal(hold.original_ref, "T-1");
    assert.equal(hold.code, "rework_cap");
    assert.equal(hold.e_code, "E2");
    assert.equal(hold.blocked_reason, "decision");
    assert.equal(hold.held, false);
    assert.equal(hold.marker.loop_hold_round, "5");
    assert.equal(hold.marker.loop_hold_retry_base, "4", "the count the hold parks at");
    assert.match(hold.question, /more times than the loop allows/);
  });

  it("keeps a same-tick hold when the action cap admits only its reject", () => {
    const result = planWorkflowTick({
      tasks: [card({ meta: { review_rejects: "3" } }), reviewCard()],
      verdicts: {
        "T-2": { ok: true, verdict: "REJECT", findings: "1. fix it", report: REVIEWER_REPORT },
      },
      reportsByRef: {},
      config: { ...CONFIG, maxActions: 1, reworkMaxRounds: 4 },
      now: NOW,
    });
    assert.deepEqual(
      types(result),
      ["reject_task", "hold_card"],
      "a small cap must not split the reject from the hold that closes the poll race",
    );
  });

  it("lets the delivered round be reviewed before the hold", () => {
    const result = tick([
      card({ status: "in_review", delivery_round: 5, meta: { review_rejects: "4" } }),
    ]);
    assert.deepEqual(types(result), ["create_review"]);
  });

  it("does not count a landing conflict or an acceptance refusal as a rejection", () => {
    // Rounds 5..7 came from landing conflicts; no review rejected the work.
    const result = tick([
      card({ status: "in_review", delivery_round: 7, meta: { review_rejects: "0" } }),
    ]);
    assert.equal(result.actions.some((action) => action.type === "hold_card"), false);
  });

  it("re-emits an interrupted hold as a retry of the move only", () => {
    const interrupted = card({
      status: "todo",
      delivery_round: 5,
      meta: {
        review_rejects: "4",
        loop_hold_code: "rework_cap",
        loop_hold_round: "5",
        loop_hold_retry_base: "0",
      },
    });
    const [hold] = tick([interrupted]).actions;
    assert.equal(hold.type, "hold_card");
    assert.equal(hold.held, true, "the marker and the question were already written");
  });

  it("closes the open review it stops dispatching", () => {
    const review = reviewCard();
    const result = tick([
      card({
        status: "todo",
        delivery_round: 5,
        meta: { review_rejects: "4", loop_hold_retry_base: "0" },
      }),
      review,
    ]);
    const hold = result.actions.find((action) => action.type === "hold_card");
    assert.equal(hold.review_ref, "T-2");
    assert.equal(hold.close_review, true);
  });
});

describe("loop breakers — a human release wins", () => {
  const tick = (tasks) =>
    planWorkflowTick({ tasks, verdicts: {}, reportsByRef: {}, config: CONFIG, now: "2026-10-19T10:00:00.000Z" });

  it("starts a fresh epoch from the reject count at the release", () => {
    const released = card({
      status: "todo",
      delivery_round: 5,
      status_changed_at: "2026-10-19T09:59:00.000Z",
      meta: {
        review_rejects: "4",
        loop_hold_code: "rework_cap",
        loop_hold_round: "5",
        // The count the card was parked at; the release starts a new epoch here.
        loop_hold_retry_base: "4",
        loop_hold_at: "2026-10-19T09:30:00.000Z",
      },
    });
    assert.deepEqual(tick([released]).actions, [], "the human's move starts a fresh epoch");

    // Four more rejections are allowed before the next hold.
    assert.deepEqual(tick([card({ ...released, meta: { ...released.meta, review_rejects: "7" } })]).actions, []);
    const next = tick([card({ ...released, meta: { ...released.meta, review_rejects: "8" } })]);
    assert.equal(next.actions[0].type, "hold_card");
  });
});

// ---------------------------------------------------------------------------
// The guard reads the record rows (TP-0597) — meta.review_rejects is the mirror
// ---------------------------------------------------------------------------

describe("loop breakers — the count derives from the record rows", () => {
  const tick = (tasks, reworkRejectsByRef, config = {}) =>
    planWorkflowTick({
      tasks,
      verdicts: {},
      reportsByRef: {},
      reworkRejectsByRef,
      config: { ...CONFIG, ...config },
      now: NOW,
    });
  const reject = { ok: true, verdict: "REJECT", findings: "- the gate is untested", report: REVIEWER_REPORT };
  const evolutionCard = (fields = {}) =>
    card({
      id: "id-E-1",
      identifier: "E-1",
      title: "Evolve the thing",
      status: "todo",
      kind: "evolution",
      assignee_id: null,
      assignee: null,
      evolution: {
        goal: "reach the goal",
        criteria: ["the gate is green", "the docs match"],
        evaluation: { "the gate is green": "review", "the docs match": "review" },
        slice_rounds: 12,
        max_rounds: 12,
        frozen_by: "Terry",
        frozen_at: "2026-11-17T00:00:00.000Z",
      },
      ...fields,
    });

  it("holds on the record count when the stale mirror disagrees", () => {
    // A legacy card whose mirror started mid-life: the record says four
    // applied rejections, the mirror says zero. The record wins.
    const result = tick(
      [card({ status: "todo", delivery_round: 5, meta: { review_rejects: "0" } })],
      { "T-1": 4 },
    );
    assert.equal(result.actions[0].type, "hold_card", "the record rows are the guard's source");
    assert.equal(result.actions[0].marker.loop_hold_retry_base, "4", "the hold parks at the record count");
  });

  it("agrees with the mirror while the dual-source period lasts", () => {
    const byMirror = tick([
      card({ status: "todo", delivery_round: 5, meta: { review_rejects: "4", loop_hold_retry_base: "0" } }),
    ]);
    const byRecord = tick(
      [card({ status: "todo", delivery_round: 5, meta: { review_rejects: "4", loop_hold_retry_base: "0" } })],
      { "T-1": 4 },
    );
    assert.deepEqual(byRecord.actions, byMirror.actions, "both sources plan the same hold");
  });

  it("falls back to the mirror when the caller supplies no record count", () => {
    const result = tick([
      card({ status: "todo", delivery_round: 5, meta: { review_rejects: "4", loop_hold_retry_base: "0" } }),
    ]);
    assert.equal(result.actions[0].type, "hold_card", "the mirror read is the dual-source fallback");
  });

  it("seeds the mirror write from the record count", () => {
    const result = outcomes({
      tasks: [card({ meta: { review_rejects: "1" } }), reviewCard()],
      verdicts: { "T-2": reject },
      reworkRejectsByRef: { "T-1": 3 },
      config: CONFIG,
    });
    assert.equal(result.actions[0].reviewRejects, 4, "the applied rejection extends the record count");
    assert.equal(result.actions[0].held, undefined);
  });

  it("never reads the record count into an evolution's budget", () => {
    const result = tick([evolutionCard({ delivery_round: 5 })], { "E-1": 99 });
    assert.deepEqual(
      result.actions.filter((action) => action.type === "hold_card"),
      [],
      "an evolution is replanned, never rework-parked (ADR 0027)",
    );
  });
});

// ---------------------------------------------------------------------------
// Landing resolutions — the verdict survives a semantic conflict
// ---------------------------------------------------------------------------

// ---------------------------------------------------------------------------
// Breakers are constitution (TP-0595) — config may tighten, never relax
// ---------------------------------------------------------------------------

describe("breakers are constitution (TP-0595)", () => {
  const tick = (tasks, config = {}) =>
    planWorkflowTick({ tasks, verdicts: {}, reportsByRef: {}, config: { ...CONFIG, ...config } });

  it("clamps the rework bound the epoch reads", () => {
    // `reviewRejectEpoch` is the one reader: the hold decision, the hold's
    // marker and any display all see the same clamped number.
    assert.equal(
      reviewRejectEpoch(card({ meta: { review_rejects: "9" } }), { reworkMaxRounds: 99 }).max,
      4,
      "a configured 99 cannot buy a ninth rejection",
    );
    assert.equal(reviewRejectEpoch(card(), { reworkMaxRounds: 2 }).max, 2, "tightening is honored");
    assert.equal(
      reviewRejectEpoch(card(), { reworkMaxRounds: 0 }).max,
      4,
      "a non-positive bound is not a bound",
    );
    assert.equal(reviewRejectEpoch(card(), {}).max, 4);
  });

  it("parks at the constant however high the configured rework bound", () => {
    const result = tick(
      [card({ status: "todo", delivery_round: 5, meta: { review_rejects: "4", loop_hold_retry_base: "0" } })],
      { reworkMaxRounds: 99 },
    );
    assert.deepEqual(types(result), ["hold_card"]);
    assert.equal(result.actions[0].code, "rework_cap");
    assert.equal(
      result.actions[0].marker.loop_hold_retry_base,
      "4",
      "the epoch records the constant, not the requested bound",
    );
  });

  it("caps one pass at 20 writes however high the configured cap", () => {
    const tasks = Array.from({ length: 25 }, (_, index) =>
      card({ identifier: `T-${index + 1}`, status_changed_at: `2026-10-19T09:00:0${index % 10}.000Z` }),
    );
    const result = planWorkflowTick({ tasks, config: { ...CONFIG, maxActions: 99 }, now: NOW });
    assert.equal(result.actions.length, 20, "the write cap is the constant, not the config");
    // All 25 deliveries are dispatches, so the overflow surfaces as
    // `dispatch_capped` — and its cap is the clamped constant.
    assert.equal(result.alerts.find((alert) => alert.type === "dispatch_capped")?.cap, 20);
  });

  it("caps dispatch planning at the same constant", () => {
    const tasks = Array.from({ length: 25 }, (_, index) =>
      card({ identifier: `T-${index + 1}`, status_changed_at: `2026-10-19T09:00:0${index % 10}.000Z` }),
    );
    const result = planReviewDispatch({ tasks, config: { ...CONFIG, maxActions: 99 } });
    assert.ok(
      result.actions.length <= 20,
      `dispatch planned ${result.actions.length} writes past the clamped cap`,
    );
  });

  it("keeps a zero tightening and clamps the reopen bound", () => {
    // "Write nothing" is a legal tightening: 0 stays 0 instead of relaxing to 20.
    const zero = planReviewDispatch({ tasks: [card()], config: { ...CONFIG, maxActions: 0 } });
    assert.deepEqual(zero.actions, []);
    // A configured 99 cannot buy a third verdict re-dispatch: retry 2 meets the
    // clamped bound of 2 and the gap reaches the human.
    const epic = card({ kind: "epic", identifier: "E-1" });
    const child = card({ identifier: "T-9", status: "done", parent_id: "id-E-1" });
    const review = reviewCard({
      meta: { review_of: "E-1", flow: "B", review_round: 1, review_retry: "2" },
    });
    const exhausted = planReviewOutcomes({
      tasks: [epic, child, review],
      verdicts: { "T-2": { ok: true, verdict: "APPROVE", findings: "", report: REVIEWER_REPORT } },
      reportsByRef: {},
      config: { ...CONFIG, reviewReopenMax: 99 },
    });
    assert.deepEqual(exhausted.actions.map((action) => action.type), ["hold_card"]);
    assert.equal(exhausted.actions[0].code, "review_reopen_exhausted");
  });

  it("clamps the evolution default fill to the safety cap", () => {
    // The brief/evolutionCard shapes mirror the evolution describe above.
    const brief = (fields = {}) => ({
      goal: "reach the goal",
      criteria: ["the gate is green", "the docs match"],
      evaluation: { "the gate is green": "review", "the docs match": "review" },
      slice_rounds: 12,
      max_rounds: 12,
      frozen_by: "Terry",
      frozen_at: "2026-11-17T00:00:00.000Z",
      ...fields,
    });
    const evolutionCard = (fields = {}) =>
      card({
        id: "id-E-1",
        identifier: "E-1",
        title: "Evolve the thing",
        status: "todo",
        kind: "evolution",
        assignee_id: null,
        assignee: null,
        evolution: brief(),
        ...fields,
      });
    const unset = { slice_rounds: undefined, max_rounds: undefined };

    const relaxed = planWorkflowTick({
      tasks: [evolutionCard({ delivery_round: 13, evolution: brief(unset) })],
      config: { ...CONFIG, evolutionMaxRounds: 99 },
      now: NOW,
    });
    assert.deepEqual(types(relaxed), ["hold_card"], "an operator default of 99 cannot unfreeze the cap");
    assert.equal(relaxed.actions[0].code, "evolution_cap");

    const frozen = planWorkflowTick({
      tasks: [evolutionCard({ delivery_round: 13, evolution: brief({ slice_rounds: 12, max_rounds: 20 }) })],
      config: { ...CONFIG, evolutionMaxRounds: 99 },
      now: NOW,
    });
    assert.deepEqual(
      types(frozen),
      ["dispatch_evolution_plan"],
      "a person's freeze wins above the constant; the clamp binds only the default fill",
    );
  });
});

describe("landing resolutions", () => {
  const approveDelta = {
    ok: true,
    verdict: "APPROVE",
    findings: "",
    report: {
      ...REVIEWER_REPORT,
      acceptance: [],
      evidence: [{ kind: "command", cmd: "node --test test/thing.test.mjs", exit_code: 0 }],
    },
  };
  const rejectDelta = {
    ok: true,
    verdict: "REJECT",
    findings: "1. The merge dropped the second cue.",
    report: { ...REVIEWER_REPORT, acceptance: [] },
  };

  const conflictCard = (fields = {}) => {
    const { meta = {}, ...rest } = fields;
    return card({
      ...rest,
      meta: {
        landing_state: "conflict",
        landing_round: "1",
        landing_lane: "lane/T-1",
        landing_project_dir: "/proj",
        landing_lane_path: "/proj/.worktrees/T-1",
        landing_target: "dev",
        landing_target_tip: "tip-sha",
        landing_base_sha: "base-sha",
        landing_conflicts: JSON.stringify(["docs/tech-spec.md"]),
        ...meta,
      },
    });
  };

  const resolutionCard = (fields = {}) => {
    const { meta = {}, ...rest } = fields;
    return card({
      identifier: "T-3",
      title: "Resolve the landing conflict for T-1",
      status: "in_review",
      delivery_round: 1,
      acceptance_mode: "off",
      ...rest,
      meta: {
        landing_resolution_of: "T-1",
        landing_resolution_round: "1",
        landing_resolution_attempt: "1",
        landing_resolution_tier: "assignee",
        no_land: "1",
        ...meta,
      },
    });
  };

  const deltaReview = (fields = {}) => {
    const { meta = {}, ...rest } = fields;
    return card({
      identifier: "T-4",
      title: "Review the landing resolution of T-1",
      status: "in_review",
      delivery_round: 1,
      acceptance_mode: "off",
      review_of_id: "id-T-1",
      review_round: 1,
      acceptance: [],
      assignee: { id: "agent-jobs", display_name: "jobs", kind: "agent" },
      ...rest,
      meta: {
        review_scope: REVIEW_SCOPE_MERGE_RESOLUTION,
        review_of: "T-1",
        review_round: 1,
        landing_resolution_ref: "T-3",
        landing_resolution_round: "1",
        ...meta,
      },
    });
  };

  const resolving = (fields = {}) => {
    const { meta = {}, ...rest } = fields;
    return conflictCard({
      ...rest,
      meta: {
        landing_state: "resolving",
        landing_resolution_ref: "T-3",
        ...meta,
      },
    });
  };

  it("uses distinct idempotency keys for the resolution and the delta review", () => {
    assert.equal(landingResolutionIdemKey("T-1", 2, 3), "landing-resolution|T-1|r2|a3");
    assert.equal(landingReviewIdemKey("T-1", 2, 3, 1), "landing-review|T-1|r2|a3|w1");
    assert.notEqual(landingReviewIdemKey("T-1", 2, 3, 1), reviewIdemKey("T-1", 2));
  });

  it("reads the delta scope through the one identity reader", () => {
    assert.equal(reviewIdentityOf(deltaReview()).reviewScope, REVIEW_SCOPE_MERGE_RESOLUTION);
    assert.equal(reviewIdentityOf(reviewCard()).reviewScope, null);
  });

  it("keeps the original in review and creates the resolution instead of approving", () => {
    const result = planWorkflowTick({
      tasks: [conflictCard(), reviewCard()],
      verdicts: { "T-2": { ok: true, verdict: "APPROVE", findings: "", report: REVIEWER_REPORT } },
      config: CONFIG,
      now: NOW,
    });
    assert.equal(types(result).includes("approve"), false, "the conflict must not re-land");
    const create = result.actions.find((action) => action.type === "create_resolution");
    assert.ok(create, "a resolution card is planned");
    assert.equal(create.originalRef, "T-1");
    assert.equal(create.assigneeId, "agent-1", "the assignee resolves first");
    assert.equal(create.tier, "assignee");
    assert.equal(create.idem, "landing-resolution|T-1|r1|a1");
    assert.equal(create.meta.no_land, "1");
    assert.match(create.description, /lane\/T-1/);
    assert.match(create.description, /docs\/tech-spec\.md/);
    assert.match(create.description, /git merge/);
    assert.match(create.description, /never rebase/);
  });

  it("falls back to the Worker tier when the assignee is a human", () => {
    const result = planLandingResolutions({
      tasks: [
        conflictCard({
          assignee_kind: "human",
          assignee: { id: "h-1", display_name: "terry", kind: "human" },
        }),
      ],
      config: CONFIG,
    });
    assert.equal(result.actions.length, 1);
    assert.equal(result.actions[0].tier, "worker");
    assert.equal(result.actions[0].assigneeId, null);
  });

  it("creates one delta review once the resolution delivers, with its own key and scope", () => {
    const result = planWorkflowTick({
      tasks: [resolving(), reviewCard(), resolutionCard()],
      verdicts: {},
      config: CONFIG,
      now: NOW,
    });
    const create = result.actions.find((action) => action.type === "create_review");
    assert.ok(create, "the delta review is planned");
    assert.equal(create.idem, "landing-review|T-1|r1|a1|w1");
    assert.equal(create.meta.review_scope, REVIEW_SCOPE_MERGE_RESOLUTION);
    assert.equal(create.meta.landing_resolution_ref, "T-3");
    assert.equal(create.originalRef, "T-1");
    assert.equal(create.reviewer, "jobs");
    assert.equal(create.acceptance.length, 1);
    assert.equal(types(result).includes("approve"), false);
  });

  it("applies a delta APPROVE to the resolution, never to the original", () => {
    const result = planReviewOutcomes({
      tasks: [resolving(), reviewCard(), resolutionCard(), deltaReview()],
      verdicts: {
        "T-2": { ok: true, verdict: "APPROVE", findings: "", report: REVIEWER_REPORT },
        "T-4": approveDelta,
      },
      config: CONFIG,
    });
    assert.deepEqual(types(result), ["landing_resolved"]);
    assert.equal(result.actions[0].originalRef, "T-1");
    assert.equal(result.actions[0].resolutionRef, "T-3");
  });

  it("treats a resolution missing from the snapshot as missing, never as a crash", () => {
    // TP-0271 — the snapshot can lack the resolution card: the live delta
    // review names it by meta, but the card belongs to a terminal original and
    // was not collected. `byRef.get` is then `undefined`; the missing branch
    // must absorb both absent shapes (unknown must not become silence), and the
    // orphan review is closed rather than applied.
    const result = planReviewOutcomes({
      tasks: [resolving(), reviewCard(), deltaReview()],
      verdicts: {
        "T-2": { ok: true, verdict: "APPROVE", findings: "", report: REVIEWER_REPORT },
        "T-4": approveDelta,
      },
      config: CONFIG,
    });
    assert.deepEqual(types(result), ["close_review"]);
    assert.equal(result.actions[0].reviewRef, "T-4");
    assert.equal(result.actions[0].reason, "resolution_missing");
    assert.equal(result.actions[0].closeReview, true);
    assert.ok(
      result.alerts.some(
        (alert) => alert.type === "landing_resolution_missing" && alert.resolution === "T-3",
      ),
      "the missing resolution is reported, not swallowed",
    );
  });

  it("reworks only the resolution card on a delta REJECT", () => {
    const result = planReviewOutcomes({
      tasks: [resolving(), reviewCard(), resolutionCard(), deltaReview()],
      verdicts: {
        "T-2": { ok: true, verdict: "APPROVE", findings: "", report: REVIEWER_REPORT },
        "T-4": rejectDelta,
      },
      config: { ...CONFIG, reworkMaxRounds: 2 },
    });
    assert.deepEqual(types(result), ["landing_resolution_rework"]);
    assert.equal(result.actions[0].originalRef, "T-1");
    assert.equal(result.actions[0].resolutionRef, "T-3");
    assert.equal(result.actions[0].rejects, 1);
    assert.equal(result.actions[0].resolutionRound, 1);
  });

  it("escalates the assignee tier at its bound, then holds for the human at the Worker bound", () => {
    const deliveryApprove = {
      "T-2": { ok: true, verdict: "APPROVE", findings: "", report: REVIEWER_REPORT },
      "T-4": rejectDelta,
    };
    const atAssigneeBound = planReviewOutcomes({
      tasks: [
        resolving(),
        reviewCard(),
        resolutionCard({ meta: { landing_resolution_rejects: "1" } }),
        deltaReview(),
      ],
      verdicts: deliveryApprove,
      config: { ...CONFIG, reworkMaxRounds: 2 },
    });
    assert.deepEqual(types(atAssigneeBound), ["landing_resolution_escalate"]);
    assert.equal(atAssigneeBound.actions[0].assignee, "worker");

    const atWorkerBound = planReviewOutcomes({
      tasks: [
        resolving(),
        reviewCard(),
        resolutionCard({
          meta: { landing_resolution_tier: "worker", landing_resolution_rejects: "1" },
        }),
        deltaReview(),
      ],
      verdicts: deliveryApprove,
      config: { ...CONFIG, reworkMaxRounds: 2 },
    });
    assert.deepEqual(types(atWorkerBound), ["hold_card"]);
    assert.equal(atWorkerBound.actions[0].code, "landing_resolution_exhausted");
    assert.equal(atWorkerBound.actions[0].resolution_ref, "T-3");
    assert.equal(atWorkerBound.actions[0].close_review, true);
  });

  it("parks the original and cancels the resolution when the delta review is exhausted", () => {
    const result = planReviewOutcomes({
      tasks: [
        resolving(),
        reviewCard(),
        resolutionCard(),
        deltaReview({ meta: { review_retry: "2" } }),
      ],
      verdicts: {
        "T-2": { ok: true, verdict: "APPROVE", findings: "", report: REVIEWER_REPORT },
        "T-4": { ok: false, reason: "evidence_missing" },
      },
      config: CONFIG,
    });
    const hold = result.actions.find((action) => action.type === "hold_card");
    assert.ok(hold, "the exhausted delta review reaches the human");
    assert.equal(hold.review_ref, "T-4");
    assert.equal(hold.resolution_ref, "T-3", "the helper card is disposed with the hold");
    assert.equal(hold.close_review, true);
  });

  it("does not let a delta review stand in for the delivery review", () => {
    const original = card();
    const dispatch = planReviewDispatch({
      tasks: [original, deltaReview({ status: "in_review" })],
      config: CONFIG,
    });
    assert.ok(
      dispatch.actions.some(
        (action) => action.type === "create_review" && action.originalRef === "T-1",
      ),
      "the delivery review is still owed",
    );

    const auto = planAutoAccept({
      tasks: [card({ acceptance_mode: "off" }), deltaReview({ status: "done" })],
      config: CONFIG,
    });
    assert.equal(auto.actions.length, 1, "a finished delta review does not block acceptance");
  });

  it("never auto-accepts a card whose landing is conflicted, or a resolution card", () => {
    const autoCard = (fields = {}) =>
      card({ acceptance_mode: "off", status: "in_review", ...fields });
    assert.deepEqual(
      planAutoAccept({
        tasks: [autoCard({ meta: { landing_state: "conflict" } })],
        config: CONFIG,
      }).actions,
      [],
    );
    assert.deepEqual(
      planAutoAccept({ tasks: [resolutionCard()], config: CONFIG }).actions,
      [],
      "a resolution card has no_land and is closed by the landing branch",
    );
  });
});

// ---------------------------------------------------------------------------
// The evolution phase and the replan (ADR 0027 §5, §6.2)
// ---------------------------------------------------------------------------

describe("workflow — the evolution phase", () => {
  /** The frozen brief every fixture evolution carries. */
  const brief = (fields = {}) => ({
    goal: "reach the goal",
    criteria: ["the gate is green", "the docs match"],
    evaluation: { "the gate is green": "review", "the docs match": "review" },
    slice_rounds: 12,
    max_rounds: 12,
    frozen_by: "Terry",
    frozen_at: "2026-11-17T00:00:00.000Z",
    ...fields,
  });

  const evolutionCard = (fields = {}) =>
    card({
      id: "id-E-1",
      identifier: "E-1",
      title: "Evolve the thing",
      status: "todo",
      kind: "evolution",
      assignee_id: null,
      assignee: null,
      evolution: brief(),
      ...fields,
    });

  /** One child of the evolution's current increment. */
  const child = (fields = {}) =>
    card({
      id: "id-T-10",
      identifier: "T-10",
      status: "done",
      parent_id: "id-E-1",
      acceptance: ["it works"],
      meta: { evolution_of: "E-1", plan_round: "1" },
      ...fields,
    });

  const evolutionReview = (round, fields = {}) =>
    reviewCard({
      meta: { review_of: "E-1", review_round: round, flow: "B" },
      ...fields,
    });

  const rejectVerdict = (acceptance = [], findings = "1. fix the gate") => ({
    ok: true,
    verdict: "REJECT",
    findings,
    report: { ...REVIEWER_REPORT, acceptance },
  });

  it("asks for a replan row when a todo evolution has no plan for its round", () => {
    const result = planWorkflowTick({
      tasks: [evolutionCard()],
      config: CONFIG,
      now: NOW,
    });
    assert.deepEqual(types(result), ["dispatch_evolution_plan"]);
    const action = result.actions[0];
    assert.equal(action.decision, "replan");
    assert.equal(action.round, 1);
    assert.equal(action.dispatchKey, "replan|E-1|r1");
    assert.equal(action.projectId, "proj");
    assert.equal(result.summary.evolutionPlanned, 1);
    assert.equal(result.summary.evolutionReplanned, 0);
    assert.equal(result.summary.checkpointed, 0);
  });

  it("checkpoints instead of replanning once a slice is spent", () => {
    const due = planWorkflowTick({
      tasks: [evolutionCard({ delivery_round: 2, evolution: brief({ slice_rounds: 1 }) })],
      config: CONFIG,
      now: NOW,
    });
    assert.deepEqual(types(due), ["dispatch_evolution_plan"]);
    assert.equal(due.actions[0].decision, "checkpoint");
    assert.equal(due.actions[0].dispatchKey, "checkpoint|E-1|r2");
    assert.equal(due.summary.checkpointed, 1);

    const settled = planWorkflowTick({
      tasks: [
        evolutionCard({
          delivery_round: 2,
          evolution: brief({ slice_rounds: 1 }),
          meta: { checkpoint: JSON.stringify({ round: 2, decision: "continue" }) },
        }),
      ],
      config: CONFIG,
      now: NOW,
    });
    assert.deepEqual(types(settled), ["dispatch_evolution_plan"]);
    assert.equal(settled.actions[0].decision, "replan", "a settled checkpoint advances the baseline");
  });

  it("holds at the safety cap instead of planning another round", () => {
    const result = planWorkflowTick({
      tasks: [evolutionCard({ delivery_round: 13, evolution: brief({ max_rounds: 12 }) })],
      config: CONFIG,
      now: NOW,
    });
    assert.deepEqual(types(result), ["hold_card"]);
    assert.equal(result.actions[0].code, "evolution_cap");
    assert.equal(result.actions[0].round, 13);
    assert.equal(result.summary.evolutionPlanned, 0);
  });

  it("holds when the planned increment repeats the plan the last round rejected", () => {
    const hash = evolutionPlanHash([child()]);
    const parked = planWorkflowTick({
      tasks: [
        evolutionCard({
          delivery_round: 2,
          meta: {
            round_plan: JSON.stringify({ round: 2, refs: ["T-10"] }),
            round_digest: JSON.stringify({ round: 1, plan_hash: hash, eval_digest: "abc", metric: null }),
          },
        }),
        child({ status: "todo", meta: { evolution_of: "E-1", plan_round: "2" } }),
      ],
      config: CONFIG,
      now: NOW,
    });
    assert.deepEqual(types(parked), ["hold_card"]);
    assert.equal(parked.actions[0].code, "no_progress");
    assert.equal(parked.actions[0].round, 2);

    const changed = planWorkflowTick({
      tasks: [
        evolutionCard({
          delivery_round: 2,
          meta: {
            round_plan: JSON.stringify({ round: 2, refs: ["T-10"] }),
            round_digest: JSON.stringify({ round: 1, plan_hash: hash, eval_digest: "abc", metric: null }),
          },
        }),
        child({
          status: "todo",
          title: "a different increment",
          meta: { evolution_of: "E-1", plan_round: "2" },
        }),
      ],
      config: CONFIG,
      now: NOW,
    });
    assert.deepEqual(types(changed), [], "a new plan is allowed to run");
  });

  it("replays the hold move when the marker landed but the move did not", () => {
    // The crash window: `setMeta` succeeded, the move to `blocked` did not, so
    // the card is still `todo` with its marker. The replay is the move only —
    // the same `held: true` recovery planLoopBreakers plans.
    const stamped = planWorkflowTick({
      tasks: [
        evolutionCard({
          delivery_round: 13,
          evolution: brief({ max_rounds: 12 }),
          meta: {
            loop_hold_code: "evolution_cap",
            loop_hold_round: "13",
            loop_hold_at: "2026-10-19T09:30:00.000Z",
          },
          status_changed_at: "2026-10-19T09:00:00.000Z",
        }),
      ],
      config: CONFIG,
      now: NOW,
    });
    assert.deepEqual(types(stamped), ["hold_card"]);
    assert.equal(stamped.actions[0].held, true, "a crash re-emit retries only the move");
    assert.equal(stamped.actions[0].code, "evolution_cap", "the stored code is kept");
    assert.equal(stamped.actions[0].round, 13);

    // A legacy marker carries no hold clock. It is read as un-moved-after-the-
    // hold, so the same replay runs rather than leaving the card dead in `todo`.
    const legacy = planWorkflowTick({
      tasks: [
        evolutionCard({
          meta: { loop_hold_code: "no_progress", loop_hold_round: "1" },
        }),
      ],
      config: CONFIG,
      now: NOW,
    });
    assert.deepEqual(types(legacy), ["hold_card"]);
    assert.equal(legacy.actions[0].held, true);
    assert.equal(legacy.actions[0].code, "no_progress");
  });

  it("replays a no_child_done hold whose move never landed", () => {
    // The reconcile-driven hold reads the same marker, so the same crash window
    // must not leave an in-flight evolution unparked.
    const result = planWorkflowTick({
      tasks: [
        evolutionCard({
          status: "in_progress",
          meta: {
            loop_hold_code: "no_progress",
            loop_hold_round: "1",
            loop_hold_at: "2026-10-19T09:30:00.000Z",
          },
          status_changed_at: "2026-10-19T09:00:00.000Z",
        }),
      ],
      reconcileActions: [
        { epic: "E-1", status: "in_progress", action: "none", reason: "no_child_done" },
      ],
      config: CONFIG,
      now: NOW,
    });
    assert.deepEqual(types(result), ["hold_card"]);
    assert.equal(result.actions[0].held, true, "the marker landed; retry the move");
    assert.equal(result.actions[0].code, "no_progress");
  });

  it("closes the review the crashed hold never closed", () => {
    // The hold's order is marker → comment → move → close review. A crash in
    // that window leaves the review card open beside a `todo` evolution; the
    // replay must dispose of it, exactly as planLoopBreakers replays a hold.
    const review = card({
      id: "id-E-1-R1",
      identifier: "E-1-R1",
      title: "Review the evolution",
      status: "in_review",
      kind: "review",
      review_of_id: "id-E-1",
      review_round: 13,
      acceptance_mode: "off",
      meta: { review_of: "E-1", review_round: 13, flow: "B" },
    });
    const result = planWorkflowTick({
      tasks: [
        evolutionCard({
          delivery_round: 13,
          evolution: brief({ max_rounds: 12 }),
          meta: {
            loop_hold_code: "evolution_cap",
            loop_hold_round: "13",
            loop_hold_at: "2026-10-19T09:30:00.000Z",
          },
          status_changed_at: "2026-10-19T09:00:00.000Z",
        }),
        review,
      ],
      config: CONFIG,
      now: NOW,
    });
    assert.deepEqual(types(result), ["hold_card"]);
    const action = result.actions[0];
    assert.equal(action.held, true);
    assert.equal(action.close_review, true, "the open review is disposed of");
    assert.equal(action.review_ref, "E-1-R1");
    assert.equal(action.review_status, "in_review");
  });

  it("plans a new epoch after a person releases the hold", () => {
    // A move newer than the hold marker is the person's release. The board wrote
    // the new slice baseline (`checkpoint_round = round - 1`) in the move, so the
    // phase falls through and plans instead of leaving the card dead in `todo`.
    const released = planWorkflowTick({
      tasks: [
        evolutionCard({
          delivery_round: 5,
          evolution: brief({ max_rounds: 12, slice_rounds: 4 }),
          meta: {
            loop_hold_code: "no_progress",
            loop_hold_round: "5",
            loop_hold_at: "2026-10-19T09:30:00.000Z",
            checkpoint_round: "4",
          },
          status_changed_at: "2026-10-19T09:35:00.000Z",
        }),
      ],
      config: CONFIG,
      now: NOW,
    });
    assert.deepEqual(types(released), ["dispatch_evolution_plan"]);
    assert.equal(released.actions[0].round, 5);
    assert.equal(
      released.actions[0].decision,
      "replan",
      "the release opened a fresh slice, so round 5 is not a checkpoint",
    );
  });

  it("still stops a released card at the absolute safety cap", () => {
    // Release opens an epoch, never the safety: a person who moves a card out of
    // `blocked` at `max_rounds` without raising the frozen cap is stopped again,
    // with the same `evolution_cap` reason (ADR 0027 §6.3).
    const released = planWorkflowTick({
      tasks: [
        evolutionCard({
          delivery_round: 13,
          evolution: brief({ max_rounds: 12 }),
          meta: {
            loop_hold_code: "evolution_cap",
            loop_hold_round: "13",
            loop_hold_at: "2026-10-19T09:30:00.000Z",
            checkpoint_round: "12",
          },
          status_changed_at: "2026-10-19T09:35:00.000Z",
        }),
      ],
      config: CONFIG,
      now: NOW,
    });
    assert.deepEqual(types(released), ["hold_card"]);
    assert.equal(released.actions[0].code, "evolution_cap");
  });

  it("stops planning when the director's checkpoint says stop", () => {
    const stopped = planWorkflowTick({
      tasks: [
        evolutionCard({
          delivery_round: 2,
          evolution: brief({ slice_rounds: 1 }),
          meta: { checkpoint: JSON.stringify({ round: 2, decision: "stop" }) },
        }),
      ],
      config: CONFIG,
      now: NOW,
    });
    assert.deepEqual(types(stopped), [], "stop leaves the card to the person");

    const adjusted = planWorkflowTick({
      tasks: [
        evolutionCard({
          delivery_round: 2,
          evolution: brief({ slice_rounds: 1 }),
          meta: { checkpoint: JSON.stringify({ round: 2, decision: "adjust", slice_rounds: 3 }) },
        }),
      ],
      config: CONFIG,
      now: NOW,
    });
    assert.deepEqual(types(adjusted), ["dispatch_evolution_plan"]);
    assert.equal(adjusted.actions[0].decision, "replan", "adjust advances like continue");

    // A round-matching marker whose decision is not one of the four is not a
    // `continue`: planning would silently discard what the director wrote. The
    // decision row's probe fails it; the phase stays out of the way.
    const malformed = planWorkflowTick({
      tasks: [
        evolutionCard({
          delivery_round: 2,
          evolution: brief({ slice_rounds: 1 }),
          meta: { checkpoint: JSON.stringify({ round: 2, decision: "stopp" }) },
        }),
      ],
      config: CONFIG,
      now: NOW,
    });
    assert.deepEqual(types(malformed), [], "an unknown decision is not silently continue");

    // A stale checkpoint (an earlier round's decision) binds nothing.
    const stale = planWorkflowTick({
      tasks: [
        evolutionCard({
          delivery_round: 3,
          evolution: brief({ slice_rounds: 1 }),
          meta: { checkpoint: JSON.stringify({ round: 2, decision: "stop" }) },
        }),
      ],
      config: CONFIG,
      now: NOW,
    });
    assert.deepEqual(types(stale), ["dispatch_evolution_plan"]);
  });

  it("holds when the director's checkpoint escalates", () => {
    const escalated = planWorkflowTick({
      tasks: [
        evolutionCard({
          delivery_round: 2,
          evolution: brief({ slice_rounds: 1 }),
          meta: {
            checkpoint: JSON.stringify({ round: 2, decision: "escalate" }),
          },
        }),
      ],
      config: CONFIG,
      now: NOW,
    });
    assert.deepEqual(types(escalated), ["hold_card"]);
    assert.equal(escalated.actions[0].code, "escalation");
    assert.equal(escalated.actions[0].round, 2);
  });

  it("reads the loop's evolution defaults when the card froze none", () => {
    const unset = { slice_rounds: undefined, max_rounds: undefined };
    const config = { ...CONFIG, evolutionSliceRounds: 1, evolutionMaxRounds: 3 };

    // The loop's slice of 1 checkpoints before round 2.
    const due = planWorkflowTick({
      tasks: [evolutionCard({ delivery_round: 2, evolution: brief(unset) })],
      config,
      now: NOW,
    });
    assert.deepEqual(types(due), ["dispatch_evolution_plan"]);
    assert.equal(due.actions[0].decision, "checkpoint");

    // The loop's safety of 3 stops the round after 3.
    const capped = planWorkflowTick({
      tasks: [evolutionCard({ delivery_round: 4, evolution: brief(unset) })],
      config,
      now: NOW,
    });
    assert.deepEqual(types(capped), ["hold_card"]);
    assert.equal(capped.actions[0].code, "evolution_cap");

    // A card's own frozen numbers always win over the loop's.
    const frozen = planWorkflowTick({
      tasks: [
        evolutionCard({
          delivery_round: 4,
          evolution: brief({ slice_rounds: 12, max_rounds: 12 }),
        }),
      ],
      config,
      now: NOW,
    });
    assert.deepEqual(types(frozen), ["dispatch_evolution_plan"]);
    assert.equal(frozen.actions[0].decision, "replan");
  });
});

describe("workflow — an evolution REJECT is a replan", () => {
  const brief = {
    goal: "reach the goal",
    criteria: ["the gate is green", "the docs match"],
    evaluation: { "the gate is green": "review", "the docs match": "review" },
    slice_rounds: 12,
    max_rounds: 12,
    frozen_by: "Terry",
    frozen_at: "2026-11-17T00:00:00.000Z",
  };
  const evolutionCard = (fields = {}) =>
    card({
      id: "id-E-1",
      identifier: "E-1",
      title: "Evolve the thing",
      status: "in_review",
      kind: "evolution",
      assignee_id: null,
      assignee: null,
      evolution: brief,
      ...fields,
    });
  const child = (fields = {}) =>
    card({
      id: "id-T-10",
      identifier: "T-10",
      status: "done",
      parent_id: "id-E-1",
      acceptance: ["it works"],
      meta: { evolution_of: "E-1" },
      ...fields,
    });
  const review = (round) =>
    reviewCard({ meta: { review_of: "E-1", review_round: round, flow: "B" } });
  const reject = (acceptance, findings = "1. the gate is red\n2. the docs disagree") => ({
    ok: true,
    verdict: "REJECT",
    findings,
    report: { ...REVIEWER_REPORT, acceptance },
  });

  it("plans replan_evolution, with a content plan hash and a bounded must-fix list", () => {
    const result = planWorkflowTick({
      tasks: [evolutionCard(), child(), review(1)],
      verdicts: {
        "T-2": reject([
          { text: "the gate is green", status: "not_met" },
          { text: "the docs match", status: "partial" },
        ]),
      },
      config: CONFIG,
      now: NOW,
    });
    assert.deepEqual(types(result), ["replan_evolution"]);
    const action = result.actions[0];
    assert.equal(action.round, 1);
    assert.equal(action.reworkRound, 2);
    assert.equal(action.decision, "replan");
    assert.equal(action.dispatchKey, "replan|E-1|r2");
    assert.deepEqual(action.digest.refs, ["T-10"]);
    assert.equal(action.digest.met, 0);
    assert.equal(action.digest.partial, 1);
    assert.equal(action.digest.not_met, 1);
    assert.equal(typeof action.digest.plan_hash, "string");
    assert.equal(action.digest.plan_hash, evolutionPlanHash([child()]));
    assert.deepEqual(action.mustFix, ["the gate is red", "the docs disagree"]);
    assert.equal(result.summary.evolutionReplanned, 1);
    assert.equal(result.summary.held, 0);
  });

  it("bounds the digest's must-fix list to eight items", () => {
    const findings = Array.from({ length: 12 }, (_, i) => `${i + 1}. item ${i}`).join("\n");
    const result = planWorkflowTick({
      tasks: [evolutionCard(), child(), review(1)],
      verdicts: { "T-2": reject([], findings) },
      config: CONFIG,
      now: NOW,
    });
    assert.equal(result.actions[0].digest.must_fix.length, 8);
  });

  it("keeps replanning past the four-round rework cap, and stops at max_rounds", () => {
    const fifth = planWorkflowTick({
      tasks: [
        evolutionCard({
          delivery_round: 5,
          meta: { review_rejects: "4" },
        }),
        child({ meta: { evolution_of: "E-1", plan_round: "5" } }),
        review(5),
      ],
      verdicts: { "T-2": reject([{ text: "the gate is green", status: "not_met" }]) },
      config: CONFIG,
      now: NOW,
    });
    assert.deepEqual(types(fifth), ["replan_evolution"], "the per-card cap of four does not apply");

    const capped = planWorkflowTick({
      tasks: [
        evolutionCard({
          delivery_round: 12,
          evolution: { ...brief, max_rounds: 12 },
        }),
        child({ meta: { evolution_of: "E-1", plan_round: "12" } }),
        review(12),
      ],
      verdicts: { "T-2": reject([{ text: "the gate is green", status: "not_met" }]) },
      config: CONFIG,
      now: NOW,
    });
    assert.deepEqual(types(capped), ["hold_card"]);
    assert.equal(capped.actions[0].code, "evolution_cap");
  });

  it("holds no_progress when the same plan is rejected with the same evaluation", () => {
    const hash = evolutionPlanHash([child()]);
    const acceptance = [
      { text: "the gate is green", status: "not_met" },
      { text: "the docs match", status: "met" },
    ];
    const first = planWorkflowTick({
      tasks: [
        evolutionCard({
          delivery_round: 2,
          meta: { round_digest: JSON.stringify({ round: 1, plan_hash: hash }) },
        }),
        child({ meta: { evolution_of: "E-1", plan_round: "2" } }),
        review(2),
      ],
      verdicts: { "T-2": reject(acceptance) },
      config: CONFIG,
      now: NOW,
    });
    // The first pass has no evaluation digest to compare against — it replans
    // and records the digest.
    assert.deepEqual(types(first), ["replan_evolution"]);

    const digest = first.actions[0].digest;
    const second = planWorkflowTick({
      tasks: [
        evolutionCard({
          delivery_round: 3,
          meta: { round_digest: JSON.stringify(digest) },
        }),
        child({ meta: { evolution_of: "E-1", plan_round: "3" } }),
        review(3),
      ],
      verdicts: { "T-2": reject(acceptance) },
      config: CONFIG,
      now: NOW,
    });
    assert.deepEqual(types(second), ["hold_card"]);
    assert.equal(second.actions[0].code, "no_progress");
  });

  it("chooses the checkpoint row when the new round crosses a slice", () => {
    const result = planWorkflowTick({
      tasks: [
        evolutionCard({
          delivery_round: 2,
          evolution: { ...brief, slice_rounds: 1 },
        }),
        child({ meta: { evolution_of: "E-1", plan_round: "2" } }),
        review(2),
      ],
      verdicts: { "T-2": reject([{ text: "the gate is green", status: "not_met" }]) },
      config: CONFIG,
      now: NOW,
    });
    assert.deepEqual(types(result), ["replan_evolution"]);
    assert.equal(result.actions[0].decision, "checkpoint");
    assert.equal(result.actions[0].dispatchKey, "checkpoint|E-1|r3");
    assert.equal(result.summary.checkpointed, 1);
  });

  it("never plans a hold for the rework cap on an evolution", () => {
    const result = planWorkflowTick({
      tasks: [
        evolutionCard({ meta: { review_rejects: "8", loop_hold_round: "0" } }),
        child(),
        review(1),
      ],
      verdicts: { "T-2": reject([{ text: "the gate is green", status: "not_met" }]) },
      config: CONFIG,
      now: NOW,
    });
    assert.deepEqual(types(result), ["replan_evolution"]);
  });

  it("parses review verdicts and must-fix items cleanly with CRLF line endings", () => {
    const verdict = parseReviewVerdict(
      [
        {
          round: 1,
          conclusion: "VERDICT: REJECT\r\n1. Fix path separator\r\n- [ ] Add CRLF test\r\n",
          leftovers: "2. Guard chmodSync on win32\r\n3. Add multi-line leftover test\r\n",
        },
      ],
      1,
    );
    assert.equal(verdict.ok, true);
    assert.equal(verdict.verdict, "REJECT");
    assert.equal(verdict.findingsFull.includes("\r"), false);
    assert.deepEqual(mustFixItems(verdict.findingsFull), [
      "Fix path separator",
      "Add CRLF test",
      "Guard chmodSync on win32",
      "Add multi-line leftover test",
    ]);
    assert.deepEqual(mustFixItems("1. Alpha\r\n2. Beta\r\n"), ["Alpha", "Beta"]);
  });
});
