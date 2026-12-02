/**
 * `lib/evolution.js` — the evolution kind's Web projection (TP-0235).
 *
 * Pure functions, asserted without a browser. The rules under test are the ones
 * the board card and the drawer share exactly once:
 *
 *   * `task` is the default kind word and an absent kind reads as it;
 *   * the criteria ledger is the frozen acceptance joined to a report by the
 *     core's own matching rule, with `pending` for an unanswered criterion and a
 *     conservative `not_met` for an N/A (an evolution criterion may not be N/A;
 *     P3's gate enforces that — until then the ledger must not call it reached);
 *   * progress reads `delivery_round`, `slice_rounds`, `max_rounds` and the
 *     current increment; it never invents an epoch;
 *   * history is found through `meta.evolution_of` + `meta.plan_round`, and only
 *     earlier rounds — the current increment is not history.
 */

import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
  EVOLUTION_CRITERIA_MAX,
  EVOLUTION_MAX_ROUNDS_DEFAULT,
  EVOLUTION_SLICE_ROUNDS_DEFAULT,
  cardKind,
  evolutionAcceptanceRowsOf,
  evolutionCriteriaOf,
  evolutionCriteriaRows,
  evolutionEvaluationOf,
  evolutionChildGroupsOf,
  evolutionHistoryOf,
  evolutionLedgerOf,
  evolutionOf,
  evolutionProgressOf,
  isEvolution,
  isReviewEvaluation,
} from "../../web/src/lib/evolution.js";

/** One evolution card as the wire serves it. */
function evolutionTask(over = {}) {
  const criteria = ["Board first paint under 1s", "List keeps server pagination", "No filter drops the queue"];
  return {
    id: "td_evo",
    identifier: "TD-20",
    kind: "evolution",
    status: "in_progress",
    delivery_round: 2,
    acceptance: [...criteria],
    evolution: {
      goal: "The board stays responsive at 500 cards",
      criteria: [...criteria],
      evaluation: { "Board first paint under 1s": "review", "List keeps server pagination": "review" },
      slice_rounds: 6,
      max_rounds: 24,
      frozen_by: "Terry",
      frozen_at: "2026-11-16T10:00:00.000Z",
    },
    ...over,
  };
}

describe("lib/evolution — the card's kind", () => {
  it("reads the stored kind and defaults every unknown row to task", () => {
    assert.equal(cardKind({ kind: "epic" }), "epic");
    assert.equal(cardKind({ kind: "evolution" }), "evolution");
    assert.equal(cardKind({ kind: "review" }), "review");
    assert.equal(cardKind({ kind: "task" }), "task");
    assert.equal(cardKind({ kind: "mystery" }), "task");
    assert.equal(cardKind({}), "task");
    assert.equal(cardKind(null), "task");
    assert.equal(cardKind(undefined), "task");
  });

  it("recognises the evolution container", () => {
    assert.equal(isEvolution(evolutionTask()), true);
    assert.equal(isEvolution({ kind: "epic" }), false);
    assert.equal(isEvolution({ kind: "task" }), false);
  });
});

describe("lib/evolution — the frozen brief", () => {
  it("returns the object, or {} for a malformed value", () => {
    const task = evolutionTask();
    assert.equal(evolutionOf(task).goal, "The board stays responsive at 500 cards");
    assert.deepEqual(evolutionOf({ evolution: [] }), {});
    assert.deepEqual(evolutionOf({ evolution: null }), {});
    assert.deepEqual(evolutionOf({}), {});
    assert.deepEqual(evolutionOf(null), {});
  });

  it("reads the brief's frozen criteria, falling back to the baseline only when the brief has none", () => {
    assert.deepEqual(evolutionCriteriaOf(evolutionTask()), [
      "Board first paint under 1s",
      "List keeps server pagination",
      "No filter drops the queue",
    ]);
    // TP-0368 — the baseline is the coverage authority and can be appended to
    // after creation (a rework observation). The brief's `criteria` is the frozen
    // key list the evaluation map is keyed by, so an appended baseline entry is
    // not a criterion and never joins the ledger or its count.
    const appended = evolutionTask({
      acceptance: [
        "Board first paint under 1s",
        "List keeps server pagination",
        "No filter drops the queue",
        "Report the round's gap with an evidence anchor",
      ],
    });
    assert.deepEqual(evolutionCriteriaOf(appended), [
      "Board first paint under 1s",
      "List keeps server pagination",
      "No filter drops the queue",
    ]);
    // A legacy row without the brief's key list still states its baseline.
    const noBriefCriteria = evolutionTask({ evolution: { goal: "x" }, acceptance: ["a", "b"] });
    assert.deepEqual(evolutionCriteriaOf(noBriefCriteria), ["a", "b"]);
    assert.deepEqual(evolutionCriteriaOf({}), []);
  });

  it("reads a criterion's evaluation, defaulting to review", () => {
    const task = evolutionTask();
    assert.equal(evolutionEvaluationOf(task, "Board first paint under 1s"), "review");
    assert.equal(evolutionEvaluationOf(task, "No filter drops the queue"), "review");
    assert.equal(evolutionEvaluationOf({ evolution: { evaluation: { x: "command" } } }, "x"), "command");
  });

  it("mirrors the domain's criterion ceiling", () => {
    // The add-row button and the panel's hint both read this copy; the core's
    // `EVOLUTION_CRITERIA_MAX` and the database trigger are the authority.
    assert.equal(EVOLUTION_CRITERIA_MAX, 128);
  });
});

describe("lib/evolution — the criteria ledger", () => {
  it("marks every unanswered criterion pending when there is no report", () => {
    const rows = evolutionCriteriaRows(evolutionTask(), null);
    assert.deepEqual(
      rows.map((row) => row.status),
      ["pending", "pending", "pending"],
    );
    assert.deepEqual(
      rows.map((row) => row.round),
      [null, null, null],
    );
    assert.deepEqual(
      rows.map((row) => row.evaluation),
      ["review", "review", "review"],
    );
  });

  it("joins the latest report's verdicts by the core's matching rule", () => {
    const rows = evolutionCriteriaRows(evolutionTask(), {
      round: 2,
      acceptance: [
        { text: "board first paint under 1s", status: "met", note: "measured 420 ms" },
        { text: "List keeps server pagination", status: "partial" },
      ],
    });
    assert.deepEqual(
      rows.map((row) => row.status),
      ["met", "partial", "pending"],
    );
    assert.deepEqual(
      rows.map((row) => row.round),
      [2, 2, null],
    );
    assert.equal(rows[0].note, "measured 420 ms");
    assert.deepEqual(
      rows.map((row) => row.text),
      ["Board first paint under 1s", "List keeps server pagination", "No filter drops the queue"],
      "the card's own spelling wins, as the core's join keeps it",
    );
  });

  it("keeps the ledger to the frozen criteria: an extra verdict is not a criterion", () => {
    const rows = evolutionCriteriaRows(evolutionTask(), {
      round: 1,
      acceptance: [
        { text: "Board first paint under 1s", status: "met" },
        { text: "A criterion the baseline no longer carries", status: "met" },
      ],
    });
    assert.equal(rows.length, 3);
    assert.equal(rows.some((row) => row.text.includes("no longer carries")), false);
  });

  it("reads N/A conservatively as not_met, never as reached or unanswered", () => {
    const rows = evolutionCriteriaRows(evolutionTask(), {
      round: 1,
      acceptance: [{ text: "No filter drops the queue", status: "not_applicable" }],
    });
    assert.equal(rows[2].status, "not_met");
    assert.equal(rows[2].round, 1);
  });

  it("states the evaluation word only for review criteria (P3 owns command)", () => {
    const task = evolutionTask({
      evolution: {
        ...evolutionTask().evolution,
        evaluation: { "No filter drops the queue": "command" },
      },
    });
    const rows = evolutionCriteriaRows(task, null);
    assert.equal(rows[2].evaluation, "command");
    assert.equal(isReviewEvaluation(rows[2].evaluation), false);
    assert.equal(isReviewEvaluation(rows[0].evaluation), true);
  });

  it("de-dupes the same criterion text the way the baseline does", () => {
    const task = evolutionTask({
      acceptance: ["Same criterion", "same criterion", "Other"],
      evolution: { ...evolutionTask().evolution, criteria: ["Same criterion", "same criterion", "Other"] },
    });
    const rows = evolutionCriteriaRows(task, null);
    assert.deepEqual(
      rows.map((row) => row.text),
      ["Same criterion", "Other"],
    );
  });
});

describe("lib/evolution — the ledger's verdict authority (TP-0352)", () => {
  // The reported shape (TP-0331): six frozen criteria, a delivery report that
  // answered all six `partial`, and a review report that answered all six `met`
  // — the APPROVE the board actually accepted. The ledger is the review's, and
  // the delivery count is kept so the surface can state the disagreement.
  const SIX = [
    "Criterion one",
    "Criterion two",
    "Criterion three",
    "Criterion four",
    "Criterion five",
    "Criterion six",
  ];
  const task = evolutionTask({
    acceptance: [...SIX],
    delivery_round: 2,
    evolution: { ...evolutionTask().evolution, criteria: [...SIX] },
  });
  const report = (status, round = 2) => ({
    round,
    acceptance: SIX.map((text) => ({ text, status })),
  });

  it("prefers the current round's review verdict and keeps the delivery count", () => {
    const ledger = evolutionLedgerOf(task, {
      deliveryReport: report("partial", 2),
      reviewReport: report("met", 1),
    });
    assert.equal(ledger.source, "review");
    assert.deepEqual([ledger.met, ledger.total], [6, 6]);
    assert.deepEqual(ledger.delivery, { met: 0, total: 6 });
    assert.deepEqual(ledger.review, { met: 6, total: 6 });
    assert.equal(ledger.split, true, "0/6 vs 6/6 is a disagreement the surface must show");
    assert.deepEqual(
      ledger.rows.map((row) => row.status),
      ["met", "met", "met", "met", "met", "met"],
    );
  });

  it("states one number when the delivery and the review agree", () => {
    const ledger = evolutionLedgerOf(task, {
      deliveryReport: report("met", 2),
      reviewReport: report("met", 1),
    });
    assert.equal(ledger.source, "review");
    assert.deepEqual([ledger.met, ledger.total], [6, 6]);
    assert.equal(ledger.split, false);
  });

  it("falls back to the delivery report when this round has no review report", () => {
    const ledger = evolutionLedgerOf(task, { deliveryReport: report("partial", 2), reviewReport: null });
    assert.equal(ledger.source, "delivery");
    assert.deepEqual([ledger.met, ledger.total], [0, 6]);
    assert.equal(ledger.review, null);
    assert.equal(ledger.split, false);
    assert.deepEqual(
      ledger.rows.map((row) => row.status),
      ["partial", "partial", "partial", "partial", "partial", "partial"],
    );
  });

  it("states the review's number alone when there is no delivery report to disagree with", () => {
    const ledger = evolutionLedgerOf(task, { deliveryReport: null, reviewReport: report("met", 1) });
    assert.equal(ledger.source, "review");
    assert.deepEqual([ledger.met, ledger.total], [6, 6]);
    assert.equal(ledger.delivery, null, "an absent delivery report is not a self-assessment of 0");
    assert.equal(ledger.split, false);
  });

  it("stamps the review's rows with the round it answered, not the review card's own round", () => {
    // The review card's report is stamped with its own delivery round (1); the
    // criterion answer belongs to the evolution's round 2.
    const ledger = evolutionLedgerOf(task, {
      deliveryReport: report("partial", 2),
      reviewReport: report("met", 1),
    });
    assert.deepEqual(
      ledger.rows.map((row) => row.round),
      [2, 2, 2, 2, 2, 2],
    );
  });

  it("leaves a criterion the review did not answer pending, never met", () => {
    const review = {
      round: 1,
      acceptance: SIX.slice(0, 5).map((text) => ({ text, status: "met" })),
    };
    const ledger = evolutionLedgerOf(task, { deliveryReport: report("met", 2), reviewReport: review });
    assert.deepEqual([ledger.met, ledger.total], [5, 6]);
    assert.equal(ledger.rows[5].status, "pending");
    assert.equal(ledger.split, true);
  });

  it("is what progress reads: the review's count, with the delivery as fallback", () => {
    const reviewed = evolutionProgressOf(task, {
      report: report("partial", 2),
      reviewReport: report("met", 1),
    });
    assert.equal(reviewed.met, 6);
    assert.equal(reviewed.total, 6);
    const fallback = evolutionProgressOf(task, { report: report("partial", 2), reviewReport: null });
    assert.equal(fallback.met, 0);
  });
});

describe("lib/evolution — the Acceptance tab's one list (TP-0368)", () => {
  // The prototype's shape (TP-0367): the criteria are the evolution's item list
  // and live once in the Acceptance tab; a baseline item appended after creation
  // is an ordinary acceptance row, not a criterion.
  const CRITERIA = ["Board first paint under 1s", "List keeps server pagination"];
  const EXTRA = "Report every round's gap with an evidence anchor";
  const task = evolutionTask({
    acceptance: [...CRITERIA, EXTRA],
    delivery_round: 2,
    evolution: { ...evolutionTask().evolution, criteria: [...CRITERIA] },
  });
  const deliveryReport = {
    round: 2,
    acceptance: [
      { text: CRITERIA[0], status: "partial" },
      { text: CRITERIA[1], status: "met" },
      { text: EXTRA, status: "met" },
    ],
  };
  const reviewReport = {
    // The review card's own report round is 1; its answers belong to the
    // evolution's round 2, which the ledger stamps.
    round: 1,
    acceptance: [
      { text: CRITERIA[0], status: "met", note: "measured 420 ms" },
      { text: CRITERIA[1], status: "met" },
      { text: EXTRA, status: "met" },
      { text: "Every child of TD-20 has an explicit conclusion in the rollup report", status: "met" },
    ],
  };

  it("puts the ledger's criteria first, then the baseline entries that are not criteria", () => {
    const view = evolutionAcceptanceRowsOf(task, { deliveryReport, reviewReport });
    assert.deepEqual(
      view.rows.map((row) => row.text),
      [...CRITERIA, EXTRA],
    );
  });

  it("carries the review-first status, method and met-round on each criterion", () => {
    const view = evolutionAcceptanceRowsOf(task, { deliveryReport, reviewReport });
    assert.equal(view.ledger.source, "review");
    assert.equal(view.ledger.split, true);
    const [first, second, other] = view.rows;
    assert.deepEqual(
      [first.criterion, first.status, first.evaluation, first.round, first.paired],
      [true, "met", "review", 2, true],
      "the criterion states the review's answer and the round it answered",
    );
    assert.equal(first.note, "measured 420 ms");
    assert.deepEqual([second.status, second.round], ["met", 2]);
    // The appended baseline entry keeps the ordinary row shape: no method, no
    // round, the same verdict authority as the criteria.
    assert.deepEqual(
      [other.criterion, other.status, other.evaluation, other.round],
      [false, "met", null, null],
    );
    assert.equal(other.note, "");
  });

  it("does not append the review's own checklist rows — they are the review card's baseline", () => {
    const view = evolutionAcceptanceRowsOf(task, { deliveryReport, reviewReport });
    assert.equal(
      view.rows.some((row) => row.text.includes("rollup report")),
      false,
    );
  });

  it("falls back to the delivery report for the criteria and the ordinary rows together", () => {
    const view = evolutionAcceptanceRowsOf(task, { deliveryReport, reviewReport: null });
    assert.equal(view.ledger.source, "delivery");
    assert.deepEqual(
      view.rows.map((row) => row.status),
      ["partial", "met", "met"],
    );
    assert.deepEqual(
      view.rows.map((row) => row.round),
      [2, 2, null],
    );
  });

  it("states every row pending with no report, and never duplicates a criterion as an ordinary row", () => {
    const empty = evolutionAcceptanceRowsOf(task, {});
    assert.deepEqual(
      empty.rows.map((row) => row.status),
      ["pending", "pending", "pending"],
    );
    assert.deepEqual(
      empty.rows.map((row) => row.criterion),
      [true, true, false],
    );

    const dupe = evolutionAcceptanceRowsOf(
      evolutionTask({
        acceptance: ["Same criterion", "same criterion", "Other"],
        evolution: { ...evolutionTask().evolution, criteria: ["Same criterion", "Other"] },
      }),
      {},
    );
    assert.deepEqual(
      dupe.rows.map((row) => [row.text, row.criterion]),
      [
        ["Same criterion", true],
        ["Other", true],
      ],
    );
  });

  it("keeps the rendered ids unique across the two row families", () => {
    const view = evolutionAcceptanceRowsOf(task, { deliveryReport });
    assert.equal(new Set(view.rows.map((row) => row.id)).size, view.rows.length);
  });
});

describe("lib/evolution — progress", () => {
  it("reads the round, the frozen budget, the criteria total and the increment", () => {
    const task = evolutionTask();
    const progress = evolutionProgressOf(task, {
      children: [{ id: "td_1" }, { id: "td_2" }, { id: "td_3" }, { id: "td_4" }],
    });
    assert.deepEqual(progress, {
      round: 2,
      maxRounds: 24,
      sliceRounds: 6,
      total: 3,
      met: 0,
      increment: 4,
    });
  });

  it("prefers the server's batched child count over the loaded array", () => {
    // The board pages by status: a round's child may sit in a column whose
    // page is not loaded, so the summary's `subtask_total` is the count.
    const progress = evolutionProgressOf(evolutionTask(), {
      children: [{ id: "td_1" }],
      childCount: 5,
    });
    assert.equal(progress.increment, 5);
  });

  it("counts only met criteria, from the report", () => {
    const progress = evolutionProgressOf(evolutionTask(), {
      report: {
        round: 2,
        acceptance: [
          { text: "Board first paint under 1s", status: "met" },
          { text: "List keeps server pagination", status: "partial" },
        ],
      },
    });
    assert.equal(progress.met, 1);
    assert.equal(progress.total, 3);
  });

  it("reads a summary card's cadence and baseline count without the brief", () => {
    // TP-0475 — the board list carries `evolution_cadence` and
    // `acceptance_count` instead of `evolution` / `acceptance`.
    const progress = evolutionProgressOf({
      id: "td_evo",
      identifier: "TD-20",
      kind: "evolution",
      status: "in_progress",
      delivery_round: 2,
      acceptance_count: 3,
      evolution_cadence: { max_rounds: 24, slice_rounds: 6 },
    });
    assert.equal(progress.maxRounds, 24);
    assert.equal(progress.sliceRounds, 6);
    assert.equal(progress.total, 3);
    assert.equal(progress.round, 2);
  });

  it("falls back to the domain defaults when the brief omits its bounds", () => {
    const task = evolutionTask({ evolution: { goal: "x", criteria: ["a"] }, acceptance: ["a"] });
    const progress = evolutionProgressOf(task);
    assert.equal(progress.maxRounds, EVOLUTION_MAX_ROUNDS_DEFAULT);
    assert.equal(progress.sliceRounds, EVOLUTION_SLICE_ROUNDS_DEFAULT);
    assert.equal(progress.increment, 0);
    assert.equal(progress.round, 2);
  });

  it("reads a missing delivery round as round 0", () => {
    const progress = evolutionProgressOf(evolutionTask({ delivery_round: null }));
    assert.equal(progress.round, 0);
  });
});

describe("lib/evolution — earlier increments", () => {
  const task = evolutionTask({ id: "td_evo", identifier: "TD-20", delivery_round: 3 });

  it("groups earlier increments by their planning round", () => {
    const tasks = [
      { id: "td_old_1", identifier: "TD-30", title: "Increment 1 · one", meta: { evolution_of: "TD-20", plan_round: 1 } },
      { id: "td_old_2", identifier: "TD-31", title: "Increment 1 · two", meta: { evolution_of: "TD-20", plan_round: 1 } },
      { id: "td_old_3", identifier: "TD-32", title: "Increment 2 · one", meta: { evolution_of: "TD-20", plan_round: 2 } },
      task,
    ];
    const history = evolutionHistoryOf(task, tasks);
    assert.deepEqual(
      history.map((group) => [group.round, group.cards.map((card) => card.identifier)]),
      [
        [1, ["TD-30", "TD-31"]],
        [2, ["TD-32"]],
      ],
    );
  });

  it("excludes the current increment, unrelated cards and unplaced rows", () => {
    const tasks = [
      { id: "td_current", identifier: "TD-40", meta: { evolution_of: "TD-20", plan_round: 3 } },
      { id: "td_future", identifier: "TD-41", meta: { evolution_of: "TD-20", plan_round: 4 } },
      { id: "td_other", identifier: "TD-42", meta: { evolution_of: "TD-99", plan_round: 1 } },
      { id: "td_bare", identifier: "TD-43", meta: { evolution_of: "TD-20" } },
    ];
    assert.deepEqual(evolutionHistoryOf(task, tasks), []);
  });

  it("matches the source by the identifier or the internal id, and survives no rows", () => {
    const tasks = [
      { id: "td_old", identifier: "TD-50", meta: { evolution_of: "td_evo", plan_round: 1 } },
    ];
    assert.deepEqual(evolutionHistoryOf(task, tasks), [
      { round: 1, cards: [{ id: "td_old", identifier: "TD-50", title: "", status: "" }] },
    ]);
    assert.deepEqual(evolutionHistoryOf(task, []), []);
    assert.deepEqual(evolutionHistoryOf(null, tasks), []);
  });

  it("carries each card's live status so the Relations row can say it", () => {
    const tasks = [
      { id: "td_old", identifier: "TD-50", title: "Old one", status: "done", meta: { evolution_of: "TD-20", plan_round: 1 } },
    ];
    assert.deepEqual(evolutionHistoryOf(task, tasks), [
      { round: 1, cards: [{ id: "td_old", identifier: "TD-50", title: "Old one", status: "done" }] },
    ]);
  });
});

describe("lib/evolution — the Relations child groups", () => {
  const current = [
    { id: "td_cur", identifier: "TD-6", title: "Current increment", status: "in_progress" },
  ];
  const task = evolutionTask({ id: "td_evo", identifier: "TD-20", delivery_round: 3 });
  const tasks = [
    { id: "td_r1", identifier: "TD-30", title: "Round one", status: "done", meta: { evolution_of: "TD-20", plan_round: 1 } },
    { id: "td_r2", identifier: "TD-31", title: "Round two", status: "todo", meta: { evolution_of: "TD-20", plan_round: 2 } },
    { id: "td_now", identifier: "TD-40", title: "Current round", status: "in_progress", meta: { evolution_of: "TD-20", plan_round: 3 } },
  ];

  it("puts the current increment first, then earlier rounds newest-first", () => {
    assert.deepEqual(
      evolutionChildGroupsOf(task, current, tasks).map((group) => [group.round, group.cards.map((card) => card.identifier)]),
      [
        [3, ["TD-6"]],
        [2, ["TD-31"]],
        [1, ["TD-30"]],
      ],
    );
  });

  it("keeps an earlier round a row can prove, with the same identifier/title/status shape as a child row", () => {
    const [currentGroup, roundTwo, roundOne] = evolutionChildGroupsOf(task, current, tasks);
    assert.deepEqual(currentGroup.cards, current);
    assert.deepEqual(roundTwo.cards, [{ id: "td_r2", identifier: "TD-31", title: "Round two", status: "todo" }]);
    assert.deepEqual(roundOne.cards, [{ id: "td_r1", identifier: "TD-30", title: "Round one", status: "done" }]);
  });

  it("drops a round with no cards, and answers no groups for a card with neither increment", () => {
    assert.deepEqual(
      evolutionChildGroupsOf(task, [], [tasks[0]]).map((group) => group.round),
      [1],
      "an evolution mid-replan with no current children still lists its history",
    );
    assert.deepEqual(evolutionChildGroupsOf(task, [], []), []);
    assert.deepEqual(evolutionChildGroupsOf({ delivery_round: 2 }, undefined, undefined), []);
  });
});
