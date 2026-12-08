/**
 * The board → loop seam, end to end.
 *
 * The planner (`domain/workflow.mjs`) and the executor (`src/orchestrator/runners.mjs`)
 * are each tested well on their own, but their tests meet in the middle only by
 * convention: the planner's tests hand-build wire tasks, the executor's tests
 * hand-build snake_case actions, and the API contract fixture is a third
 * hand-built plan. A rename on either side can therefore leave both suites
 * green. This file drives one seam through both halves:
 *
 *   planWorkflowTick → workflowToWire → runWorkflowTick
 *
 * Every action type the planner can emit has a row in `SCENARIOS`; the fake
 * `move` / `comment` / `setMeta` / `createReview` / `createFixChild` record the
 * write order, so "the loop recognizes the plan" is asserted rather than assumed.
 */

import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
  LANDING_DELTA_CRITERION,
  REVIEW_SCOPE_MERGE_RESOLUTION,
  planWorkflowTick,
} from "../../src/core/domain/workflow.mjs";
import { workflowToWire } from "../../src/foundation/wire.mjs";
import { formatRejectRecordLine } from "../../src/foundation/reject-record.mjs";
import { runWorkflowTick } from "../../src/orchestrator/runners.mjs";

const NOW = "2026-10-08T00:05:00.000Z";
const CONFIG = Object.freeze({ assignee: "jobs", maxActions: 20, reviewAgingMs: 60 * 60_000 });

/** A wire task with the fields the planner reads. */
function card(overrides = {}) {
  return {
    id: "T-1",
    identifier: "PROJ-0001",
    project_id: "proj",
    title: "A card",
    status: "in_review",
    kind: "task",
    acceptance_mode: "auto",
    delivery_round: 1,
    meta: {},
    acceptance: [],
    assignee: { id: "linus", display_name: "linus", kind: "agent" },
    status_changed_at: NOW,
    created_at: NOW,
    ...overrides,
  };
}

/** A flow-B review card auditing `original` at `auditedRound`. */
function reviewCard(original, overrides = {}) {
  return card({
    id: "T-2",
    identifier: "PROJ-0002",
    status: "in_review",
    acceptance_mode: "off",
    delivery_round: 1,
    review_of_id: original.id,
    review_round: original.delivery_round,
    meta: { flow: "B", review_of: original.identifier, review_round: original.delivery_round },
    assignee: { id: "jobs", display_name: "jobs", kind: "agent" },
    ...overrides,
  });
}

/** Merge an override's meta under a fixture's defaults (never replace it). */
function withMeta(overrides = {}) {
  const { meta = {}, ...rest } = overrides;
  return { baseMeta: meta, rest };
}

/** The original of a landing conflict: still `in_review`, verdict intact. */
function conflictCard(overrides = {}) {
  const { baseMeta, rest } = withMeta(overrides);
  return card({
    ...rest,
    meta: {
      landing_state: "conflict",
      landing_round: "1",
      landing_lane: "lane/PROJ-0001",
      landing_project_dir: "/proj",
      landing_lane_path: "/proj/.worktrees/PROJ-0001",
      landing_target: "dev",
      landing_target_tip: "tip",
      landing_base_sha: "base",
      landing_conflicts: JSON.stringify(["docs/tech-spec.md"]),
      ...baseMeta,
    },
  });
}

/** The helper card that resolves the conflict in the original lane. */
function resolutionCard(overrides = {}) {
  const { baseMeta, rest } = withMeta(overrides);
  return card({
    id: "T-3",
    identifier: "PROJ-0003",
    title: "Resolve the landing conflict for PROJ-0001",
    status: "in_review",
    acceptance_mode: "off",
    ...rest,
    meta: {
      landing_resolution_of: "PROJ-0001",
      landing_resolution_round: "1",
      landing_resolution_attempt: "1",
      landing_resolution_tier: "assignee",
      no_land: "1",
      ...baseMeta,
    },
  });
}

/** The scoped delta review of the resolution commit. */
function deltaReview(overrides = {}) {
  const { baseMeta, rest } = withMeta(overrides);
  return card({
    id: "T-4",
    identifier: "PROJ-0004",
    title: "Review the landing resolution of PROJ-0001",
    status: "in_review",
    acceptance_mode: "off",
    delivery_round: 1,
    review_of_id: "T-1",
    review_round: 1,
    acceptance: [LANDING_DELTA_CRITERION],
    assignee: { id: "jobs", display_name: "jobs", kind: "agent" },
    ...rest,
    meta: {
      review_scope: REVIEW_SCOPE_MERGE_RESOLUTION,
      review_of: "PROJ-0001",
      review_round: 1,
      landing_resolution_ref: "PROJ-0003",
      landing_resolution_round: "1",
      ...baseMeta,
    },
  });
}

/** A delta verdict that answers the one delta criterion with a command. */
function deltaVerdict(word) {
  return {
    ok: true,
    verdict: word,
    findings: word === "REJECT" ? "1. The merge dropped a cue." : "",
    report: {
      conclusion: `VERDICT: ${word}`,
      acceptance: [
        {
          text: LANDING_DELTA_CRITERION,
          status: word === "APPROVE" ? "met" : "partial",
          note: "evidence[1]",
        },
      ],
      evidence: [{ kind: "command", cmd: "npm test", exit_code: 0 }],
      author: { id: "jobs", display_name: "jobs", kind: "agent" },
    },
  };
}

/** An evolution card with a frozen brief (ADR 0027). */
function evolutionCard(overrides = {}) {
  return card({
    id: "T-9",
    identifier: "PROJ-0009",
    title: "Evolve the product",
    kind: "evolution",
    status: "todo",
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
    ...overrides,
  });
}

/** One child of the evolution's current increment. */
function incrementChild(evolution, overrides = {}) {
  return card({
    id: "T-10",
    identifier: "PROJ-0010",
    title: "Build the increment",
    status: "done",
    parent_id: evolution.id,
    acceptance: ["it works"],
    meta: { evolution_of: evolution.identifier, plan_round: "1" },
    ...overrides,
  });
}

const resolvingCard = (overrides = {}) => {
  const { meta = {}, ...rest } = overrides;
  return conflictCard({
    ...rest,
    meta: {
      landing_state: "resolving",
      landing_resolution_ref: "PROJ-0003",
      ...meta,
    },
  });
};

/** The parsed verdict the board hands the planner for a review card. */
function verdict(word, findings = "") {
  return {
    ok: true,
    verdict: word,
    findings,
    report: {
      conclusion: `VERDICT: ${word}\n${findings}`,
      acceptance: [],
      // The reviewer ran something: an APPROVE with no command anchor is
      // refused as `verdict_unsupported`.
      evidence: [{ kind: "command", cmd: "node --test test/thing.test.mjs", exit_code: 0 }],
      author: { id: "jobs", display_name: "jobs", kind: "agent" },
    },
  };
}

/** Run the planner, wire the plan, run the executor with recording fakes. */
async function throughBothHalves(input, overrides = {}) {
  const plan = planWorkflowTick({ ...input, config: CONFIG, now: NOW });
  const wirePlan = workflowToWire(plan);
  const order = [];
  const appends = [];
  const metas = [];
  const comments = [];
  const notes = [];
  const result = await runWorkflowTick({
    plan: wirePlan,
    config: { workflow: true, maxActions: 20, reviewAgingMs: 60 * 60_000 },
    dryRun: false,
    // Landing runs before a card reaches `done`; the real adapter merges the
    // lane branch. These cases record its place in the sequence.
    land:
      overrides.land ??
      (async (action) => (order.push(`land:${action.original_ref}`), { ok: true })),
    createReview: async (action) => (order.push(`createReview:${action.idem}`), { ok: true, ref: "PROJ-0003" }),
    createFixChild: async (action) => (order.push(`createFixChild:${action.original_ref}`), { ok: true, ref: "PROJ-0004" }),
    createCard: async (action) => (
      order.push(`createCard:${action.idem}`),
      { ok: true, ref: "PROJ-0005" }
    ),
    assignCard: async (ref, assignee) => (
      order.push(`assignCard:${ref}:${assignee}`),
      { ok: true }
    ),
    linkFixChild: async (epic, child) => (order.push(`linkFixChild:${epic}:${child}`), { ok: true }),
    // ADR 0027 — the evolution's two decisions. Detaching is idempotent; the
    // decision row is keyed by `(card, dispatch_key)` at the queue.
    detachChildren: async (action) => (
      order.push(`detachChildren:${action.original_ref}`),
      { ok: true, removed: 1 }
    ),
    dispatchEvolution: async (action) => (
      order.push(`dispatchEvolution:${action.dispatch_key}`),
      { ok: true }
    ),
    move:
      overrides.move ??
      (async (ref, to) => (order.push(`move:${ref}:${to}`), { ok: true })),
    comment: async (ref, { kind, body }) => (
      comments.push({ ref, kind, body }),
      order.push(`comment:${ref}:${kind}`),
      { ok: true }
    ),
    setMeta: async (ref, meta) => (
      metas.push({ ref, meta }),
      order.push(`setMeta:${ref}:${JSON.stringify(meta)}`),
      { ok: true }
    ),
    appendAcceptance: async (ref, items) => {
      appends.push({ ref, items });
      order.push(`appendAcceptance:${ref}:${items.length}`);
      return { ok: true };
    },
    // TP-0125 — the cancel_review path writes the interrupt marker after the
    // card's move; the sequence is part of the executor's order.
    requestInterrupt: (request) => {
      order.push(`interrupt:${request.card}:${request.to}`);
      return { ok: true };
    },
    notify: (alert) => notes.push(alert),
    now: overrides.now ?? (() => NOW),
    log: () => {},
  });
  return { plan, wirePlan, order, result, appends, metas, comments, notes };
}

const APPROVE_ORDER = [
  "land:PROJ-0001",
  'setMeta:PROJ-0001:{"accepted_by":"loop-review","accepted_round":"1"}',
  "comment:PROJ-0001:note",
  "move:PROJ-0001:done",
  "comment:PROJ-0002:note",
  "move:PROJ-0002:done",
];

// The must-fix append sits **after** the move to `in_progress` (the round bump
// is what unlocks the baseline) and **before** the card leaves for `todo`.
const REJECT_TASK_ORDER = [
  'setMeta:PROJ-0001:{"rework_round":"2","review_rejects":"1"}',
  "comment:PROJ-0001:change",
  "move:PROJ-0001:in_progress",
  "appendAcceptance:PROJ-0001:1",
  "move:PROJ-0001:todo",
  "comment:PROJ-0002:note",
  "move:PROJ-0002:done",
];

const REJECT_EPIC_ORDER = [
  "createFixChild:PROJ-0001",
  "linkFixChild:PROJ-0001:PROJ-0004",
  'setMeta:PROJ-0001:{"rework_round":"2","review_rejects":"1"}',
  "comment:PROJ-0001:change",
  "move:PROJ-0001:in_progress",
  "appendAcceptance:PROJ-0001:1",
  "comment:PROJ-0002:note",
  "move:PROJ-0002:done",
];

/**
 * One row per action type. `expectedAction` is the planner's action; `expectedOrder`
 * is the executor's write sequence (the "review card last" protocol).
 */
const SCENARIOS = [
  {
    name: "create_review (dispatch)",
    tasks: [card({ meta: {} })],
    expectedAction: "create_review",
    expectedOrder: ["createReview:loop-review|PROJ-0001|r1"],
  },
  {
    name: "auto_accept (off card)",
    tasks: [card({ acceptance_mode: "off" })],
    expectedAction: "auto_accept",
    expectedOrder: [
      "land:PROJ-0001",
      'setMeta:PROJ-0001:{"accepted_by":"loop-auto","accepted_round":"1","auto_accepted":"1"}',
      "comment:PROJ-0001:note",
      "move:PROJ-0001:done",
    ],
  },
  {
    name: "approve",
    tasks: (() => {
      const original = card();
      const review = reviewCard(original);
      return [original, review];
    })(),
    verdicts: { "PROJ-0002": verdict("APPROVE") },
    expectedAction: "approve",
    expectedOrder: APPROVE_ORDER,
  },
  {
    name: "approve (acceptance marker already landed)",
    tasks: (() => {
      const original = card({ meta: { accepted_by: "loop-review", accepted_round: "1" } });
      const review = reviewCard(original);
      return [original, review];
    })(),
    verdicts: { "PROJ-0002": verdict("APPROVE") },
    expectedAction: "approve",
    expectedOrder: [
      "land:PROJ-0001",
      "move:PROJ-0001:done",
      "comment:PROJ-0002:note",
      "move:PROJ-0002:done",
    ],
  },
  {
    name: "create_review (epic dispatch)",
    tasks: [card({ kind: "epic" })],
    expectedAction: "create_review",
    expectedOrder: ["createReview:loop-review|PROJ-0001|r1"],
  },
  {
    name: "approve (epic, on a faithful rollup)",
    tasks: (() => {
      const original = card({ kind: "epic" });
      const child = card({
        id: "T-3",
        identifier: "PROJ-0003",
        status: "done",
        parent_id: original.id,
        acceptance_mode: "off",
      });
      const review = reviewCard(original);
      return [original, child, review];
    })(),
    verdicts: { "PROJ-0002": verdict("APPROVE") },
    reportsByRef: {
      "PROJ-0001": {
        is_rollup: true,
        acceptance: [{ ref: "PROJ-0003", status: "met", note: "done — evidence[1]" }],
        evidence: [{ kind: "commit", sha: "abc1234" }],
      },
    },
    expectedAction: "approve",
    expectedOrder: APPROVE_ORDER,
  },
  {
    name: "record_verdict (human approve)",
    tasks: (() => {
      const original = card({ acceptance_mode: "human" });
      const review = reviewCard(original);
      return [original, review];
    })(),
    verdicts: { "PROJ-0002": verdict("APPROVE") },
    expectedAction: "record_verdict",
    expectedOrder: [
      'setMeta:PROJ-0001:{"review_verdict":"approve","review_verdict_round":"1"}',
      "comment:PROJ-0001:note",
      "comment:PROJ-0002:note",
      "move:PROJ-0002:done",
    ],
  },
  {
    name: "record_verdict (human approve, marker already applied)",
    tasks: (() => {
      const original = card({
        acceptance_mode: "human",
        meta: { review_verdict: "approve", review_verdict_round: "1" },
      });
      const review = reviewCard(original);
      return [original, review];
    })(),
    verdicts: { "PROJ-0002": verdict("APPROVE") },
    expectedAction: "record_verdict",
    expectedOrder: ["comment:PROJ-0002:note", "move:PROJ-0002:done"],
  },
  {
    name: "reject_task",
    tasks: (() => {
      const original = card();
      const review = reviewCard(original);
      return [original, review];
    })(),
    verdicts: { "PROJ-0002": verdict("REJECT", "the acceptance list is missing a case") },
    expectedAction: "reject_task",
    expectedOrder: REJECT_TASK_ORDER,
  },
  {
    name: "reject_task (rework marker already applied)",
    tasks: (() => {
      const original = card({ meta: { rework_round: "2" } });
      const review = reviewCard(original);
      return [original, review];
    })(),
    verdicts: { "PROJ-0002": verdict("REJECT", "the acceptance list is missing a case") },
    expectedAction: "reject_task",
    expectedOrder: [
      "move:PROJ-0001:in_progress",
      "appendAcceptance:PROJ-0001:1",
      "move:PROJ-0001:todo",
      "comment:PROJ-0002:note",
      "move:PROJ-0002:done",
    ],
  },
  {
    name: "reject_epic",
    tasks: (() => {
      const original = card({ kind: "epic" });
      const review = reviewCard(original);
      return [original, review];
    })(),
    verdicts: { "PROJ-0002": verdict("REJECT", "a child is missing") },
    expectedAction: "reject_epic",
    expectedOrder: REJECT_EPIC_ORDER,
  },
  {
    // A crash after the evolution's round bump must not append the must-fix
    // either: the recovery path finishes the two-hop, nothing else.
    name: "reject_task_finish (evolution, no baseline append)",
    tasks: (() => {
      const original = card({
        kind: "evolution",
        acceptance: ["criterion one"],
        status: "in_progress",
        delivery_round: 2,
        meta: { rework_round: "2" },
      });
      const review = reviewCard(original, { review_round: 1 });
      return [original, review];
    })(),
    expectedAction: "reject_task_finish",
    expectedOrder: [
      "move:PROJ-0001:todo",
      "comment:PROJ-0002:note",
      "move:PROJ-0002:done",
    ],
  },
  {
    name: "reject_task_finish (crash after the rework marker)",
    tasks: (() => {
      const original = card({ status: "in_progress", delivery_round: 2, meta: { rework_round: "2" } });
      const review = reviewCard(original, { review_round: 1 });
      return [original, review];
    })(),
    expectedAction: "reject_task_finish",
    expectedOrder: [
      "appendAcceptance:PROJ-0001:1",
      "move:PROJ-0001:todo",
      "comment:PROJ-0002:note",
      "move:PROJ-0002:done",
    ],
  },
  {
    name: "close_review (round mismatch)",
    tasks: (() => {
      const original = card({ delivery_round: 2 });
      const review = reviewCard(original, { review_round: 1 });
      return [original, review];
    })(),
    expectedAction: "close_review",
    expectedOrder: ["comment:PROJ-0002:note", "move:PROJ-0002:done"],
  },
  {
    name: "cancel_review (original canceled)",
    tasks: (() => {
      const original = card({ status: "canceled" });
      const review = reviewCard(original);
      return [original, review];
    })(),
    expectedAction: "cancel_review",
    // TP-0125 — one hop, then the marker the pool consumes. The old
    // `→ in_progress → canceled` re-entered the work cycle.
    expectedOrder: [
      "comment:PROJ-0002:note",
      "move:PROJ-0002:canceled",
      "interrupt:PROJ-0002:canceled",
    ],
  },
  {
    name: "reopen_review (verdict unreadable)",
    tasks: (() => {
      const original = card();
      const review = reviewCard(original);
      return [original, review];
    })(),
    verdicts: {},
    expectedAction: "reopen_review",
    expectedOrder: [
      "comment:PROJ-0002:note",
      `setMeta:PROJ-0002:{"review_retry":"1","review_reopen_at":"${NOW}"}`,
      "move:PROJ-0002:in_progress",
      "move:PROJ-0002:todo",
    ],
  },
  {
    name: "hold_card (rework cap)",
    tasks: [
      card({
        status: "todo",
        delivery_round: 5,
        meta: { review_rejects: "4", loop_hold_retry_base: "0" },
      }),
    ],
    expectedAction: "hold_card",
    expectedOrder: [
      'setMeta:PROJ-0001:{"loop_hold_code":"rework_cap","loop_hold_round":"5","loop_hold_retry_base":"4","loop_hold_e_code":"E2","loop_hold_at":"2026-10-08T00:05:00.000Z"}',
      "comment:PROJ-0001:question",
      "move:PROJ-0001:blocked",
    ],
  },
  {
    name: "create_resolution (landing conflict)",
    tasks: (() => {
      const original = conflictCard();
      const review = reviewCard(original);
      return [original, review];
    })(),
    verdicts: { "PROJ-0002": verdict("APPROVE") },
    expectedAction: "create_resolution",
    expectedOrder: [
      "createCard:landing-resolution|PROJ-0001|r1|a1",
      `setMeta:PROJ-0001:${JSON.stringify({
        landing_state: "resolving",
        landing_resolution_ref: "PROJ-0005",
        landing_resolution_tier: "assignee",
        landing_resolution_round: "1",
      })}`,
    ],
  },
  {
    name: "landing_resolved (delta APPROVE)",
    tasks: (() => {
      const original = resolvingCard();
      const review = reviewCard(original);
      return [original, review, resolutionCard(), deltaReview()];
    })(),
    verdicts: {
      "PROJ-0002": verdict("APPROVE"),
      "PROJ-0004": deltaVerdict("APPROVE"),
    },
    expectedAction: "landing_resolved",
    expectedOrder: [
      `setMeta:PROJ-0001:${JSON.stringify({
        landing_state: "resolved",
        landing_delta_verdict: "approve",
        landing_delta_review: "PROJ-0004",
      })}`,
      "comment:PROJ-0003:note",
      "move:PROJ-0003:done",
      "comment:PROJ-0004:note",
      "move:PROJ-0004:done",
    ],
  },
  {
    name: "landing_resolution_rework (delta REJECT)",
    tasks: (() => {
      const original = resolvingCard();
      const review = reviewCard(original);
      return [original, review, resolutionCard(), deltaReview()];
    })(),
    verdicts: {
      "PROJ-0002": verdict("APPROVE"),
      "PROJ-0004": deltaVerdict("REJECT"),
    },
    expectedAction: "landing_resolution_rework",
    expectedOrder: [
      `setMeta:PROJ-0003:${JSON.stringify({
        rework_round: "2",
        landing_resolution_rejects: "1",
      })}`,
      "comment:PROJ-0003:change",
      "move:PROJ-0003:in_progress",
      "move:PROJ-0003:todo",
      "comment:PROJ-0004:note",
      "move:PROJ-0004:done",
    ],
  },
  {
    name: "landing_resolution_escalate (assignee bound)",
    tasks: (() => {
      const original = resolvingCard();
      const review = reviewCard(original);
      return [
        original,
        review,
        resolutionCard({ meta: { landing_resolution_rejects: "3" } }),
        deltaReview(),
      ];
    })(),
    verdicts: {
      "PROJ-0002": verdict("APPROVE"),
      "PROJ-0004": deltaVerdict("REJECT"),
    },
    expectedAction: "landing_resolution_escalate",
    expectedOrder: [
      `setMeta:PROJ-0003:${JSON.stringify({
        rework_round: "2",
        landing_resolution_rejects: "0",
        landing_resolution_tier: "worker",
      })}`,
      "assignCard:PROJ-0003:worker",
      "comment:PROJ-0003:change",
      "move:PROJ-0003:in_progress",
      "move:PROJ-0003:todo",
      "comment:PROJ-0004:note",
      "move:PROJ-0004:done",
    ],
  },
  {
    name: "replan_evolution (REJECT detaches, moves, enqueues, closes last)",
    tasks: (() => {
      const evolution = evolutionCard({ status: "in_review" });
      return [evolution, incrementChild(evolution), reviewCard(evolution)];
    })(),
    verdicts: {
      "PROJ-0002": {
        ...verdict("REJECT", "1. the gate is red\n2. the docs disagree"),
        report: {
          ...verdict("REJECT", "1. the gate is red\n2. the docs disagree").report,
          acceptance: [
            { text: "the gate is green", status: "not_met" },
            { text: "the docs match", status: "partial" },
          ],
        },
      },
    },
    expectedAction: "replan_evolution",
    expectedOrder: (plan) => {
      const action = plan.actions[0];
      return [
        "detachChildren:PROJ-0009",
        `setMeta:PROJ-0009:${JSON.stringify({
          rework_round: "2",
          round_digest: JSON.stringify(action.digest),
        })}`,
        "comment:PROJ-0009:change",
        "move:PROJ-0009:in_progress",
        "move:PROJ-0009:todo",
        "dispatchEvolution:replan|PROJ-0009|r2",
        "comment:PROJ-0002:note",
        "move:PROJ-0002:done",
      ];
    },
  },
  {
    name: "dispatch_evolution_plan (a round with no plan yet)",
    tasks: [evolutionCard()],
    expectedAction: "dispatch_evolution_plan",
    expectedOrder: ["dispatchEvolution:replan|PROJ-0009|r1"],
  },
  {
    name: "hold_card (resolution ladder exhausted)",
    tasks: (() => {
      const original = resolvingCard();
      const review = reviewCard(original);
      return [
        original,
        review,
        resolutionCard({
          meta: { landing_resolution_tier: "worker", landing_resolution_rejects: "3" },
        }),
        deltaReview(),
      ];
    })(),
    verdicts: {
      "PROJ-0002": verdict("APPROVE"),
      "PROJ-0004": deltaVerdict("REJECT"),
    },
    expectedAction: "hold_card",
    expectedOrder: [
      `setMeta:PROJ-0001:${JSON.stringify({
        landing_state: "conflict",
        landing_resolution_tier: "human",
        loop_hold_code: "landing_resolution_exhausted",
        loop_hold_round: "1",
        loop_hold_at: NOW,
      })}`,
      "comment:PROJ-0001:question",
      "move:PROJ-0001:blocked",
      "comment:PROJ-0003:note",
      "move:PROJ-0003:canceled",
      "comment:PROJ-0004:note",
      "move:PROJ-0004:done",
    ],
  },
];

describe("workflow plan → execution", () => {
  for (const scenario of SCENARIOS) {
    it(`plans and executes ${scenario.name} without a renamed field`, async () => {
      const { plan, wirePlan, order, result } = await throughBothHalves({
        tasks: scenario.tasks,
        verdicts: scenario.verdicts ?? {},
        reportsByRef: scenario.reportsByRef ?? {},
      });

      assert.deepEqual(
        plan.actions.map((action) => action.type),
        [scenario.expectedAction],
        `the planner must emit exactly the expected action (got ${JSON.stringify(plan.actions.map((a) => a.type))})`,
      );
      // The wire plan is what the loop actually reads: assert the field names it
      // depends on survived the camelCase → snake_case boundary.
      assert.ok(
        wirePlan.actions[0].type === scenario.expectedAction,
        `the wired plan keeps the action type (got ${wirePlan.actions[0].type})`,
      );
      assert.equal(result.failed, 0, `the executor must recognize the action: ${JSON.stringify(result)}`);
      assert.equal(result.executed, 1);
      const expected =
        typeof scenario.expectedOrder === "function"
          ? scenario.expectedOrder(plan)
          : scenario.expectedOrder;
      assert.deepEqual(order, expected, "the executor's write order is the review-card-last protocol");
    });
  }

  it("replays a crashed evolution replan without detaching twice or re-sending the row", async () => {
    // The first pass died after writing the marker and the comment but before
    // the two hops (or the enqueue): the planner sees `rework_round` already at
    // the new round and re-emits the same action with `held`.
    const evolution = evolutionCard({ status: "in_review", meta: { rework_round: "2" } });
    const rejected = verdict("REJECT", "1. the gate is red");
    rejected.report.acceptance = [{ text: "the gate is green", status: "not_met" }];
    const { plan, order, result } = await throughBothHalves({
      tasks: [evolution, incrementChild(evolution), reviewCard(evolution)],
      verdicts: { "PROJ-0002": rejected },
    });
    assert.deepEqual(plan.actions.map((action) => action.type), ["replan_evolution"]);
    assert.equal(plan.actions[0].held, true, "the marker says the writes already landed");
    assert.deepEqual(order, [
      "move:PROJ-0009:in_progress",
      "move:PROJ-0009:todo",
      "comment:PROJ-0002:note",
      "move:PROJ-0002:done",
    ], "no detach, no marker rewrite, no duplicate decision row");
    assert.equal(result.failed, 0);
  });

  it("never appends an evolution's must-fix to its permanent acceptance", async () => {
    const evolution = evolutionCard({ status: "in_review" });
    const rejected = verdict("REJECT", "1. the gate is red");
    rejected.report.acceptance = [{ text: "the gate is green", status: "not_met" }];
    const { appends, comments } = await throughBothHalves({
      tasks: [evolution, incrementChild(evolution), reviewCard(evolution)],
      verdicts: { "PROJ-0002": rejected },
    });
    assert.deepEqual(appends, [], "the digest carries must-fix; the baseline does not");
    const change = comments.find((entry) => entry.ref === "PROJ-0009" && entry.kind === "change");
    assert.ok(change.body.includes("Must fix next round:"), "the round's change comment carries it");
    assert.ok(change.body.includes("Round digest:"), "and the counts the next review answers");
  });

  it("posts the applied-rejection record line the guard counts (TP-0597)", async () => {
    const rejects = [
      {
        name: "reject_task",
        run: () =>
          throughBothHalves({
            tasks: [card(), reviewCard(card())],
            verdicts: { "PROJ-0002": verdict("REJECT", "the acceptance list is missing a case") },
          }),
        ref: "PROJ-0001",
        round: 1,
      },
      {
        name: "reject_epic",
        run: () =>
          throughBothHalves({
            tasks: [card({ kind: "epic" }), reviewCard(card({ kind: "epic" }))],
            verdicts: { "PROJ-0002": verdict("REJECT", "a child is missing") },
          }),
        ref: "PROJ-0001",
        round: 1,
      },
      {
        name: "replan_evolution",
        run: () => {
          const evolution = evolutionCard({ status: "in_review" });
          const rejected = verdict("REJECT", "1. the gate is red");
          rejected.report.acceptance = [{ text: "the gate is green", status: "not_met" }];
          return throughBothHalves({
            tasks: [evolution, incrementChild(evolution), reviewCard(evolution)],
            verdicts: { "PROJ-0002": rejected },
          });
        },
        ref: "PROJ-0009",
        round: 1,
      },
    ];
    for (const { name, run, ref, round } of rejects) {
      const { comments, result } = await run();
      assert.equal(result.failed, 0, `${name} executes cleanly`);
      const change = comments.find((entry) => entry.ref === ref && entry.kind === "change");
      assert.equal(
        change.body.split("\n")[0],
        formatRejectRecordLine({ reviewRef: "PROJ-0002", round }),
        `${name} opens with the record line the rework breaker counts`,
      );
    }
  });

  it("tells the reviewer which acceptance items the verdict left uncovered", async () => {
    const original = card({ acceptance: ["a", "b"] });
    const review = reviewCard(original);
    const incomplete = verdict("APPROVE");
    incomplete.report.acceptance = [{ text: "a", status: "met", note: "evidence[0]" }];
    const { plan, comments, result } = await throughBothHalves({
      tasks: [original, review],
      verdicts: { "PROJ-0002": incomplete },
    });
    assert.deepEqual(plan.actions.map((action) => action.type), ["reopen_review"]);
    assert.equal(result.failed, 0);
    const note = comments.find((entry) => entry.ref === "PROJ-0002" && entry.kind === "note");
    assert.ok(note.body.includes("acceptance_incomplete"), "the note keeps the failure code");
    assert.ok(note.body.includes('"b"'), "the note names the uncovered acceptance item");
    assert.ok(note.body.includes("attempt 1 of 2"), "the note names the attempt bound");
  });

  it("tells the reviewer which met items name no evidence anchor", async () => {
    const original = card({ acceptance: ["a"] });
    const review = reviewCard(original);
    const unanchored = verdict("APPROVE");
    unanchored.report.acceptance = [{ text: "a", status: "met", note: "looks right" }];
    const { plan, comments } = await throughBothHalves({
      tasks: [original, review],
      verdicts: { "PROJ-0002": unanchored },
    });
    assert.deepEqual(plan.actions.map((action) => action.type), ["reopen_review"]);
    const note = comments.find((entry) => entry.ref === "PROJ-0002" && entry.kind === "note");
    assert.ok(note.body.includes("evidence_missing"), "the note keeps the failure code");
    assert.ok(note.body.includes('"a"'), "the note names the acceptance item with no anchor");
  });

  it("parks the original and asks a human when the acceptance gap outlives the retry bound", async () => {
    const original = card({ acceptance: ["a", "b"] });
    const review = reviewCard(original, {
      meta: { flow: "B", review_of: "PROJ-0001", review_round: 1, review_retry: "2" },
    });
    const incomplete = verdict("APPROVE");
    incomplete.report.acceptance = [{ text: "a", status: "met", note: "evidence[0]" }];
    const { plan, comments, order } = await throughBothHalves({
      tasks: [original, review],
      verdicts: { "PROJ-0002": incomplete },
    });
    assert.deepEqual(plan.actions.map((action) => action.type), ["hold_card"]);
    const question = comments.find((entry) => entry.ref === "PROJ-0001" && entry.kind === "question");
    assert.ok(question, "the escalation is a question a human answers");
    assert.ok(question.body.includes("review more times than the loop allows"));
    assert.ok(question.body.includes('"b"'), "the question names the item the verdict never covered");
    assert.ok(order.includes("move:PROJ-0001:blocked"), "the original is parked, not re-reviewed");
  });

  it("reopens a review card with expected and author in the note when the report author mismatches", async () => {
    const original = card();
    const review = reviewCard(original, {
      assignee_id: "Reviewer",
      assignee: { id: "Reviewer", display_name: "Reviewer", kind: "agent" },
    });
    const wrongAuthor = verdict("APPROVE");
    wrongAuthor.report.author = { id: "Worker", display_name: "Worker", kind: "agent" };
    const { plan, comments, order, result } = await throughBothHalves({
      tasks: [original, review],
      verdicts: { "PROJ-0002": wrongAuthor },
    });
    assert.deepEqual(plan.actions.map((action) => action.type), ["reopen_review"]);
    assert.equal(result.failed, 0);
    const note = comments.find((entry) => entry.ref === "PROJ-0002" && entry.kind === "note");
    assert.ok(note.body.includes("report_author_mismatch"), "the note names the failure reason");
    assert.ok(note.body.includes("Reviewer"), "the note names the expected reviewer");
    assert.ok(note.body.includes("Worker"), "the note names the mismatched report author");
    assert.deepEqual(order, [
      "comment:PROJ-0002:note",
      `setMeta:PROJ-0002:{"review_retry":"1","review_reopen_at":"${NOW}"}`,
      "move:PROJ-0002:in_progress",
      "move:PROJ-0002:todo",
    ]);
  });

  it("parks the card in the same tick when a rejection reaches the bound", async () => {
    const original = card({ meta: { review_rejects: "3" } });
    const review = reviewCard(original);
    const { plan, order, result } = await throughBothHalves({
      tasks: [original, review],
      verdicts: { "PROJ-0002": verdict("REJECT", "1. fix it") },
    });
    assert.deepEqual(
      plan.actions.map((action) => action.type),
      ["reject_task", "hold_card"],
      "the reject and the hold are planned together, so poll cannot claim the todo card",
    );
    assert.equal(result.failed, 0);
    assert.deepEqual(order, [
      'setMeta:PROJ-0001:{"rework_round":"2","review_rejects":"4"}',
      "comment:PROJ-0001:change",
      "move:PROJ-0001:in_progress",
      "appendAcceptance:PROJ-0001:1",
      "move:PROJ-0001:todo",
      "comment:PROJ-0002:note",
      "move:PROJ-0002:done",
      'setMeta:PROJ-0001:{"loop_hold_code":"rework_cap","loop_hold_round":"2","loop_hold_retry_base":"4","loop_hold_e_code":"E2","loop_hold_at":"2026-10-08T00:05:00.000Z"}',
      "comment:PROJ-0001:question",
      "move:PROJ-0001:blocked",
    ]);
  });

  it("stamps the hold marker at execution time, so a refused move is retried", async () => {
    const LATER = "2026-10-08T00:06:00.000Z";
    const original = card({ meta: { review_rejects: "3" } });
    const review = reviewCard(original);
    const { metas, result } = await throughBothHalves(
      { tasks: [original, review], verdicts: { "PROJ-0002": verdict("REJECT", "1. fix it") } },
      {
        now: () => LATER,
        move: async (ref, to) =>
          to === "blocked"
            ? { ok: false, error: "the move was refused", code: "VERSION_CONFLICT" }
            : { ok: true },
      },
    );
    assert.equal(result.failed, 1, "the refused hold move is a failed action");
    const marker = metas.find((entry) => entry.meta?.loop_hold_code === "rework_cap")?.meta;
    assert.ok(marker, "the hold marker was written before the move");
    assert.equal(marker.loop_hold_at, LATER, "the marker carries the executor's clock");
    assert.ok(Date.parse(marker.loop_hold_at) > Date.parse(NOW), "…after the reject's move to todo");

    // The next tick over the crash state must retry the move, not read a human release.
    const crashed = card({
      status: "todo",
      delivery_round: 2,
      status_changed_at: NOW,
      meta: {
        rework_round: "2",
        review_rejects: "4",
        loop_hold_code: "rework_cap",
        loop_hold_round: "2",
        loop_hold_retry_base: "4",
        loop_hold_at: marker.loop_hold_at,
      },
    });
    const next = planWorkflowTick({
      tasks: [crashed],
      verdicts: {},
      reportsByRef: {},
      config: CONFIG,
      now: NOW,
    });
    const hold = next.actions.find((action) => action.type === "hold_card");
    assert.ok(hold, "the interrupted hold is re-emitted");
    assert.equal(hold.held, true, "only the move is retried");
  });

  it("replays a crashed evolution hold as its move and the review close", async () => {
    // The hold's order is marker → comment → move → close review. The crash
    // state is a `todo` evolution carrying the marker with no move after it,
    // and the review card still open. The replay retries the two writes the
    // crash skipped and nothing else: no second marker, no second question.
    const evolution = card({
      id: "T-1",
      identifier: "PROJ-0001",
      kind: "evolution",
      status: "todo",
      delivery_round: 13,
      status_changed_at: "2026-10-08T00:04:00.000Z",
      evolution: {
        goal: "reach the goal",
        criteria: ["the gate is green"],
        evaluation: { "the gate is green": "review" },
        slice_rounds: 12,
        max_rounds: 12,
        frozen_by: "Terry",
        frozen_at: NOW,
      },
      meta: {
        loop_hold_code: "evolution_cap",
        loop_hold_round: "13",
        loop_hold_at: NOW,
      },
    });
    const review = reviewCard(evolution, { delivery_round: 13 });
    const { order, result, comments } = await throughBothHalves({
      tasks: [evolution, review],
      verdicts: {},
    });
    assert.equal(result.failed, 0);
    assert.deepEqual(order, [
      "move:PROJ-0001:blocked",
      "comment:PROJ-0002:note",
      "move:PROJ-0002:done",
    ]);
    assert.equal(
      comments.some((entry) => entry.ref === "PROJ-0001" && entry.kind === "question"),
      false,
      "a replay does not ask the person a second time",
    );
  });

  it("records a landing conflict without reopening the card or closing its review", async () => {
    const original = card();
    const review = reviewCard(original);
    const landing = [];
    const { order, result, comments, notes } = await throughBothHalves(
      { tasks: [original, review], verdicts: { "PROJ-0002": verdict("APPROVE") } },
      {
        land: async (action) => (
          landing.push(action.original_ref),
          {
            ok: false,
            error: "WORKSPACE_MERGE_CONFLICT: merging lane/PROJ-0001 into /p conflicted",
            code: "WORKSPACE_MERGE_CONFLICT",
            details: {
              branch: "lane/PROJ-0001",
              project_dir: "/p",
              conflicts: ["src/a.mjs", "docs/events.md"],
              target_tip: "tip",
              lane_tip: "base",
            },
          }
        ),
      },
    );
    assert.equal(result.failed, 0, "a routed conflict is not a failure");
    assert.equal(result.blocked, 1);
    assert.deepEqual(landing, ["PROJ-0001"], "landing is attempted first");
    assert.deepEqual(
      order,
      [
        `setMeta:PROJ-0001:${JSON.stringify({
          landing_state: "conflict",
          landing_round: "1",
          landing_conflicts: JSON.stringify(["src/a.mjs", "docs/events.md"]),
          landing_lane: "lane/PROJ-0001",
          landing_project_dir: "/p",
          landing_target_tip: "tip",
          landing_base_sha: "base",
        })}`,
        "comment:PROJ-0001:change",
      ],
      "the conflict is recorded; the verdict, the round and the review card survive",
    );
    const change = comments.find((entry) => entry.ref === "PROJ-0001" && entry.kind === "change");
    assert.match(change.body, /src\/a\.mjs/);
    assert.match(change.body, /docs\/events\.md/);
    assert.match(change.body, /APPROVE is kept/);
    assert.deepEqual(notes.map((alert) => alert.type), ["landing_conflict"]);
    assert.equal(notes[0].dedupKey, "landing_conflict|approve|PROJ-0001|r1");
  });

  it("retries environmental landing failures instead of reopening the card", async () => {
    for (const code of [
      "WORKSPACE_TARGET_DIRTY",
      "WORKSPACE_TARGET_UNREADABLE",
      "WORKSPACE_MERGE_TARGET_MISMATCH",
      "WORKSPACE_DETACHED_HEAD",
    ]) {
      const original = card();
      const review = reviewCard(original);
      const { order, result, notes } = await throughBothHalves(
        { tasks: [original, review], verdicts: { "PROJ-0002": verdict("APPROVE") } },
        { land: async () => ({ ok: false, error: `${code}: not this card's fault`, code }) },
      );
      assert.equal(result.failed, 1, code);
      assert.equal(result.blocked, 0, code);
      assert.deepEqual(order, [], `${code}: no acceptance write before the landing`);
      assert.deepEqual(notes.map((alert) => alert.type), ["workflow_action_failed"], code);
    }
  });

  it("turns a held dirty landing into a blocked action, not a failed retry", async () => {
    const original = card();
    const review = reviewCard(original);
    const { order, result, notes } = await throughBothHalves(
      { tasks: [original, review], verdicts: { "PROJ-0002": verdict("APPROVE") } },
      {
        land: async () => ({
          ok: false,
          error: "WORKSPACE_TARGET_DIRTY: /p has uncommitted changes",
          code: "WORKSPACE_TARGET_DIRTY",
          details: {
            branch: "lane/PROJ-0001",
            project_dir: "/p",
            conflicts: [],
            dirty: [" M src/a.mjs"],
            count: 3,
            held: true,
          },
        }),
      },
    );
    assert.equal(result.failed, 0, "a held landing is not a failed action");
    assert.equal(result.blocked, 1);
    assert.deepEqual(order, [], "nothing is written to the board while the target is dirty");
    assert.deepEqual(notes.map((alert) => alert.type), ["landing_blocked"]);
    assert.equal(notes[0].dedupKey, "landing_blocked|approve|PROJ-0001|r1");
    assert.equal(notes[0].code, "WORKSPACE_TARGET_DIRTY");
    assert.equal(notes[0].project_dir, "/p");
    assert.deepEqual(notes[0].dirty, [" M src/a.mjs"]);
    assert.equal(notes[0].count, 3);
  });

  it("routes a landing conflict on an auto_accept, with no review card to close", async () => {
    const record = [];
    const plan = planWorkflowTick({
      tasks: [card({ acceptance_mode: "off" })],
      config: CONFIG,
      now: NOW,
    });
    const result = await runWorkflowTick({
      plan: workflowToWire(plan),
      config: { workflow: true, maxActions: 20, reviewAgingMs: 60 * 60_000 },
      dryRun: false,
      land: async () => ({
        ok: false,
        error: "WORKSPACE_MERGE_CONFLICT: conflicted",
        code: "WORKSPACE_MERGE_CONFLICT",
        details: { conflicts: [] },
      }),
      createReview: async () => ({ ok: true }),
      createFixChild: async () => ({ ok: true }),
      linkFixChild: async () => ({ ok: true }),
      move: async (ref, to) => (record.push(`move:${ref}:${to}`), { ok: true }),
      comment: async (ref, { kind }) => (record.push(`comment:${ref}:${kind}`), { ok: true }),
      setMeta: async (ref, meta) => (record.push(`setMeta:${ref}:${JSON.stringify(meta)}`), { ok: true }),
      appendAcceptance: async () => ({ ok: true }),
      notify: () => {},
      now: () => NOW,
      log: () => {},
    });
    assert.equal(result.blocked, 1);
    assert.deepEqual(record, [
      `setMeta:PROJ-0001:${JSON.stringify({
        landing_state: "conflict",
        landing_round: "1",
        landing_conflicts: "[]",
      })}`,
      "comment:PROJ-0001:change",
    ]);
  });

  it("does not notify the same landing conflict twice when the state write failed", async () => {
    const original = card();
    const review = reviewCard(original);
    const plan = planWorkflowTick({
      tasks: [original, review],
      verdicts: { "PROJ-0002": verdict("APPROVE") },
      config: CONFIG,
      now: NOW,
    });
    const deps = (notes) => ({
      plan: workflowToWire(plan),
      config: { workflow: true, maxActions: 20, reviewAgingMs: 60 * 60_000 },
      dryRun: false,
      land: async () => ({
        ok: false,
        error: "WORKSPACE_MERGE_CONFLICT: conflicted",
        code: "WORKSPACE_MERGE_CONFLICT",
        details: { conflicts: ["src/a.mjs"] },
      }),
      move: async () => ({ ok: true }),
      comment: async () => ({ ok: true }),
      setMeta: async () => ({
        ok: false,
        error: "PROJ-0001 cannot record the conflict",
        code: "VALIDATION_FAILED",
      }),
      createReview: async () => ({ ok: true }),
      createFixChild: async () => ({ ok: true }),
      linkFixChild: async () => ({ ok: true }),
      appendAcceptance: async () => ({ ok: true }),
      notify: (alert) => notes.push(alert),
      now: () => NOW,
      log: () => {},
    });
    const firstNotes = [];
    const first = await runWorkflowTick(deps(firstNotes));
    assert.equal(first.failed, 1, "a failed state write is a failure");
    assert.deepEqual(firstNotes.map((alert) => alert.type), ["landing_conflict"]);
    assert.equal(firstNotes[0].route_error, "PROJ-0001 cannot record the conflict");

    const secondNotes = [];
    await runWorkflowTick({ ...deps(secondNotes), ledger: first.ledger });
    assert.deepEqual(secondNotes, [], "the same round does not notify twice");
  });

  it("a refused `done` is routed back for a new round instead of retried for ever", async () => {
    const deps = (record) => ({
      config: { workflow: true, maxActions: 20, reviewAgingMs: 60 * 60_000 },
      dryRun: false,
      land: async () => ({ ok: true }),
      createReview: async () => ({ ok: true }),
      createFixChild: async () => ({ ok: true }),
      linkFixChild: async () => ({ ok: true }),
      move: async (ref, to) => (record.push(`move:${ref}:${to}`), { ok: true }),
      comment: async (ref, { kind }) => (record.push(`comment:${ref}:${kind}`), { ok: true }),
      setMeta: async (ref, meta) => (record.push(`setMeta:${ref}:${JSON.stringify(meta)}`), { ok: true }),
      appendAcceptance: async () => ({ ok: true }),
      notify: () => {},
      now: () => NOW,
      log: () => {},
    });

    const original = card();
    const review = reviewCard(original);
    const plan = planWorkflowTick({
      tasks: [original, review],
      verdicts: { "PROJ-0002": verdict("APPROVE") },
      config: CONFIG,
      now: NOW,
    });

    // The live failure: the board's acceptance gate refuses the `done` move
    // because the delivery report cannot close the card. Retrying the same move
    // changes nothing — the report binds its round — so the refusal is routed
    // back to the worker as a new round, and the review card is closed.
    const first = [];
    const notes = [];
    const blockedRun = await runWorkflowTick({
      ...deps(first),
      plan: workflowToWire(plan),
      move: async (ref, to) => {
        first.push(`move:${ref}:${to}`);
        if (ref === "PROJ-0001" && to === "done") {
          return {
            ok: false,
            error: "PROJ-0001: 1 blocking acceptance item(s) for delivery round 1",
            code: "ACCEPTANCE_INCOMPLETE",
            details: {
              identifier: "PROJ-0001",
              round: 1,
              blocking: [{ text: "the gate has run", status: "partial" }],
              unsupported: [],
            },
          };
        }
        return { ok: true };
      },
      notify: (alert) => notes.push(alert),
    });
    assert.equal(blockedRun.failed, 0, "a routed refusal is not a failure");
    assert.equal(blockedRun.blocked, 1);
    assert.deepEqual(first, [
      'setMeta:PROJ-0001:{"accepted_by":"loop-review","accepted_round":"1"}',
      "comment:PROJ-0001:note",
      "move:PROJ-0001:done",
      "comment:PROJ-0001:change",
      "move:PROJ-0001:in_progress",
      "move:PROJ-0001:todo",
      "comment:PROJ-0002:note",
      "move:PROJ-0002:done",
    ]);
    assert.deepEqual(notes.map((alert) => alert.type), ["acceptance_blocked"]);
  });

  it("routes a refused auto_accept the same way, with no review card to close", async () => {
    const record = [];
    const plan = planWorkflowTick({
      tasks: [card({ acceptance_mode: "off" })],
      config: CONFIG,
      now: NOW,
    });
    const result = await runWorkflowTick({
      plan: workflowToWire(plan),
      config: { workflow: true, maxActions: 20, reviewAgingMs: 60 * 60_000 },
      dryRun: false,
      land: async () => ({ ok: true }),
      move: async (ref, to) => {
        record.push(`move:${ref}:${to}`);
        return ref === "PROJ-0001" && to === "done"
          ? { ok: false, error: "PROJ-0001: 1 blocking", code: "ACCEPTANCE_INCOMPLETE", details: {} }
          : { ok: true };
      },
      comment: async (ref, { kind }) => (record.push(`comment:${ref}:${kind}`), { ok: true }),
      setMeta: async (ref, meta) => (record.push(`setMeta:${ref}:${JSON.stringify(meta)}`), { ok: true }),
      notify: () => {},
      now: () => NOW,
      log: () => {},
    });

    assert.equal(result.failed, 0);
    assert.equal(result.blocked, 1);
    assert.deepEqual(record.slice(-3), [
      "comment:PROJ-0001:change",
      "move:PROJ-0001:in_progress",
      "move:PROJ-0001:todo",
    ]);
  });

  it("records the commit the acceptance landed, in the same meta write", async () => {
    const original = card();
    const review = reviewCard(original);
    const { metas } = await throughBothHalves(
      { tasks: [original, review], verdicts: { "PROJ-0002": verdict("APPROVE") } },
      { land: async () => ({ ok: true, sha: "abc1234" }) },
    );

    assert.deepEqual(metas[0], {
      ref: "PROJ-0001",
      meta: {
        accepted_by: "loop-review",
        accepted_round: "1",
        landed_sha: "abc1234",
        landed_at: NOW,
      },
    });
  });

  it("writes no landing marker when there was no lane to merge", async () => {
    const original = card();
    const review = reviewCard(original);
    const { metas } = await throughBothHalves(
      { tasks: [original, review], verdicts: { "PROJ-0002": verdict("APPROVE") } },
      { land: async () => ({ ok: true }) },
    );

    assert.deepEqual(metas[0].meta, { accepted_by: "loop-review", accepted_round: "1" });
    assert.equal("landed_sha" in metas[0].meta, false, "absent means unknown, not unlanded");
  });

  it("dispatches a delivered human card through the same create_review action", async () => {
    const { plan, order } = await throughBothHalves({
      tasks: [card({ acceptance_mode: "human" })],
      verdicts: {},
    });
    assert.deepEqual(plan.actions.map((action) => action.type), ["create_review"]);
    assert.deepEqual(order, ["createReview:loop-review|PROJ-0001|r1"]);
  });

  it("dispatches a delivered human epic, and applies its verdict without moving it", async () => {
    const original = card({ kind: "epic", acceptance_mode: "human" });
    const child = card({
      id: "T-3",
      identifier: "PROJ-0003",
      status: "done",
      parent_id: original.id,
      acceptance_mode: "off",
    });
    const dispatch = await throughBothHalves({ tasks: [original], verdicts: {} });
    assert.deepEqual(dispatch.plan.actions.map((action) => action.type), ["create_review"]);
    assert.deepEqual(dispatch.order, ["createReview:loop-review|PROJ-0001|r1"]);

    const applied = await throughBothHalves({
      tasks: [original, child, reviewCard(original)],
      verdicts: { "PROJ-0002": verdict("APPROVE") },
      reportsByRef: {
        "PROJ-0001": {
          is_rollup: true,
          acceptance: [{ ref: "PROJ-0003", status: "met", note: "done — evidence[1]" }],
          evidence: [{ kind: "commit", sha: "abc1234" }],
        },
      },
    });
    assert.deepEqual(applied.plan.actions.map((action) => action.type), ["record_verdict"]);
    assert.deepEqual(applied.order, [
      'setMeta:PROJ-0001:{"review_verdict":"approve","review_verdict_round":"1"}',
      "comment:PROJ-0001:note",
      "comment:PROJ-0002:note",
      "move:PROJ-0002:done",
    ]);
  });

  it("sends the reviewer's numbered items, and nothing when the baseline already carries them", async () => {
    const original = card();
    const listed = await throughBothHalves({
      tasks: [original, reviewCard(original)],
      verdicts: { "PROJ-0002": verdict("REJECT", "1. add the e2e case\n2. fix the round guard") },
    });
    assert.deepEqual(listed.appends, [
      { ref: "PROJ-0001", items: ["add the e2e case", "fix the round guard"] },
    ]);

    const pointer =
      "Every finding in the PROJ-0002 review of round 1 is resolved or explicitly deferred";
    const retried = card({ acceptance: [pointer] });
    const already = await throughBothHalves({
      tasks: [retried, reviewCard(retried)],
      verdicts: { "PROJ-0002": verdict("REJECT", "the prose has no list") },
    });
    assert.deepEqual(already.appends, [], "a retried pass appends nothing twice");
  });

  it("keeps every planner action's fields inside the frozen plan shape", () => {
    // The contract snapshot freezes these field sets. A live planner action that
    // grows a field the snapshot does not know is exactly the drift the
    // hand-built fixture cannot catch.
    const frozen = {
      create_review: ["type", "original_ref", "project_id", "reviewer", "round", "idem", "target", "title", "description", "acceptance", "meta"],
      auto_accept: ["type", "original_ref", "round", "accepted_by", "held", "project_id", "title", "delivery_round"],
      approve: ["type", "review_status", "review_ref", "original_ref", "round", "close_review", "accepted_by", "held", "project_id", "title", "delivery_round"],
      record_verdict: ["type", "review_status", "review_ref", "original_ref", "round", "reason", "close_review", "held"],
      reject_task: ["type", "review_status", "review_ref", "original_ref", "round", "rework_round", "findings", "must_fix", "review_rejects", "close_review", "held"],
      reject_epic: [
        "type", "review_status", "review_ref", "original_ref", "round", "rework_round",
        "project_id", "assignee_id", "original_title", "acceptance_mode", "findings", "must_fix", "review_rejects", "close_review", "held",
      ],
      reject_task_finish: ["type", "review_status", "review_ref", "original_ref", "round", "must_fix", "close_review"],
      reopen_review: ["type", "review_status", "review_ref", "original_ref", "round", "retry", "reason", "note"],
      replan_evolution: [
        "type", "review_status", "review_ref", "original_ref", "round", "rework_round",
        "findings", "must_fix", "digest", "decision", "dispatch_key", "project_id",
        "close_review", "held",
      ],
      dispatch_evolution_plan: [
        "type", "original_ref", "round", "decision", "project_id", "dispatch_key",
      ],
      close_review: ["type", "review_status", "review_ref", "original_ref", "round", "reason", "close_review"],
      cancel_review: ["type", "review_status", "review_ref", "original_ref", "reason"],
      hold_card: [
        "type", "original_ref", "review_ref", "review_status", "round", "code", "e_code",
        "blocked_reason", "held", "close_review", "marker", "question", "resolution_ref",
      ],
      create_resolution: [
        "type", "original_ref", "project_id", "round", "attempt", "assignee_id", "tier",
        "title", "description", "meta", "target", "idem",
      ],
      landing_resolved: [
        "type", "original_ref", "review_ref", "review_status", "round", "resolution_ref",
        "resolution_status",
      ],
      landing_resolution_rework: [
        "type", "original_ref", "review_ref", "review_status", "round", "resolution_ref",
        "resolution_round", "rejects", "findings",
      ],
      landing_resolution_escalate: [
        "type", "original_ref", "review_ref", "review_status", "round", "resolution_ref",
        "resolution_round", "rejects", "findings", "assignee",
      ],
    };
    for (const scenario of SCENARIOS) {
      const plan = planWorkflowTick({
        tasks: scenario.tasks,
        verdicts: scenario.verdicts ?? {},
        reportsByRef: scenario.reportsByRef ?? {},
        config: CONFIG,
        now: NOW,
      });
      const wired = workflowToWire(plan);
      for (const action of wired.actions) {
        const allowed = frozen[action.type];
        assert.ok(allowed, `the snapshot must know the action type ${action.type}`);
        const extra = Object.keys(action).filter((key) => !allowed.includes(key));
        assert.deepEqual(extra, [], `${action.type} grew field(s) the frozen plan shape does not name: ${extra.join(", ")}`);
      }
    }
  });
});
