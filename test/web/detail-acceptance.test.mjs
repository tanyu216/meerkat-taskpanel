/**
 * The drawer's Acceptance tab renders two different things, and the split is
 * the bug this suite pins:
 *
 *   1. the card's **acceptance criteria** — `task.acceptance`, the frozen
 *      baseline every card carries from creation;
 *   2. the delivery report's **verdicts** — `report.acceptance[]`, one
 *      `{text, status, note}` row per answered criterion, present only after a
 *      delivery.
 *
 * The tab used to render only the second, so a `todo` card's tab was always
 * empty and said "No acceptance criteria yet." even when it had four. The
 * projection below is pure (no Vue, no DOM), so the ordering, the pairing and
 * the empty case are asserted without a browser; the rendered hooks are the
 * browser leg's job (`web/scripts/dom-smoke.mjs`, run by
 * `test/web/blocks.dom.test.mjs`).
 *
 * The matching rule is the core's own: **normalised text** (NFKC, whitespace
 * folded, case-folded), because neither the baseline nor a report carries a
 * stable criterion id (`src/core/domain/acceptance.mjs`). The frontend keeps a
 * copy rather than importing `src/` — the board and the engine are separate
 * trees — so this suite is where the copy is held to that rule.
 */
import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
  acceptanceKey,
  acceptanceRowsFor,
  deliverySummaryOf,
  PENDING_STATUS,
} from "../../web/src/lib/acceptance.js";
import { currentReviewRoundOf, reviewRoundsFor, reviewTargetOf } from "../../web/src/lib/review.js";
import { EXTRA } from "../../web/src/i18n/extra.mjs";

const report = (text, status, note = "") => ({ text, status, note });

describe("web/acceptance — the card's criteria and the report's verdicts", () => {
  it("lists the card's own criteria as pending when no report exists", () => {
    const rows = acceptanceRowsFor(["A todo card lists its criteria", "The empty state says so"], []);
    assert.deepEqual(
      rows.map((row) => [row.text, row.status, row.paired]),
      [
        ["A todo card lists its criteria", PENDING_STATUS, false],
        ["The empty state says so", PENDING_STATUS, false],
      ],
    );
    assert.equal(PENDING_STATUS, "pending");
  });

  it("pairs each criterion with its verdict by normalised text, keeping the card's spelling", () => {
    const rows = acceptanceRowsFor(
      ["Tab reaches every column", "Esc cancels the move"],
      [report("tab   REACHES every column", "met", "evidence[1]"), report("Esc cancels the move", "not_met")],
    );
    assert.deepEqual(
      rows.map((row) => [row.text, row.status, row.note, row.paired]),
      [
        ["Tab reaches every column", "met", "evidence[1]", true],
        ["Esc cancels the move", "not_met", "", true],
      ],
    );
  });

  it("keeps a report row that answers no criterion, after the criteria", () => {
    const rows = acceptanceRowsFor(["One criterion"], [report("Something else", "partial", "half done")]);
    assert.deepEqual(
      rows.map((row) => [row.text, row.status, row.note, row.extra]),
      [
        ["One criterion", PENDING_STATUS, "", false],
        ["Something else", "partial", "half done", true],
      ],
    );
  });

  it("merges duplicate report rows by key, keeping the worst status", () => {
    const rows = acceptanceRowsFor(
      ["One criterion"],
      [report("One criterion", "met", "first"), report("one criterion", "partial", "second")],
    );
    assert.deepEqual(
      rows.map((row) => [row.status, row.note]),
      [["partial", "first"]],
      "the worst status wins; the first spelling of the text and the first note stay",
    );
  });

  it("is empty only when there are neither criteria nor verdicts", () => {
    assert.deepEqual(acceptanceRowsFor([], []), []);
    assert.equal(acceptanceRowsFor([], [report("An orphan verdict", "met")]).length, 1);
    assert.equal(acceptanceRowsFor(["A criterion"], []).length, 1);
  });

  it("folds text the way the core's acceptanceKey does", () => {
    assert.equal(acceptanceKey("  ＣＬＩ\tworks\n"), "cli works");
    assert.equal(acceptanceKey("A  b"), acceptanceKey("a b"));
    assert.equal(acceptanceKey(42), "");
  });
});

describe("web/acceptance — the tab's copy says what is missing", () => {
  it("no longer claims the card has no acceptance criteria, in either language", () => {
    const en = EXTRA.en["drawer.acceptance.empty"];
    const zh = EXTRA.zh["drawer.acceptance.empty"];
    assert.match(en, /verdict/i, "the English copy names the missing thing: the verdict");
    assert.match(zh, /验收结论/, "the Chinese copy names the missing thing: the verdict");
    // The defect's own clause, asserted directly: before a delivery the card
    // still *has* criteria, so the copy must not say otherwise. Only the
    // verdict is missing, and only the verdict may be reported missing.
    assert.doesNotMatch(en, /criteria/i, "the copy claims the card has no acceptance criteria");
    assert.doesNotMatch(zh, /验收项/, "the copy claims the card has no acceptance items");
  });

  it("names the pending face of a criterion in both languages", () => {
    assert.ok(EXTRA.en["drawer.acceptance.pending"]);
    assert.ok(EXTRA.zh["drawer.acceptance.pending"]);
  });
});

describe("web/acceptance — the delivery summary above the criteria", () => {
  it("projects the round, the report author and the conclusion", () => {
    const summary = deliverySummaryOf({
      round: 2,
      conclusion: "Second round closed the gap.",
      author_kind: "agent",
      author: { id: "a1", display_name: "linus", kind: "agent" },
      author_id: "a1",
    });
    assert.deepEqual(summary, {
      round: 2,
      author: "linus",
      conclusion: "Second round closed the gap.",
    });
  });

  it("falls back to the author id, and tolerates a missing field", () => {
    assert.equal(deliverySummaryOf({ round: 1, author_id: "a3" }).author, "a3");
    assert.equal(deliverySummaryOf({ round: 1 }).conclusion, "");
    assert.equal(deliverySummaryOf({ author: { display_name: "jobs" } }).round, null);
  });

  it("is null when there is no report to summarise", () => {
    assert.equal(deliverySummaryOf(null), null);
    assert.equal(deliverySummaryOf(undefined), null);
    assert.equal(deliverySummaryOf("a string is not a report"), null);
  });

  it("carries both actions and the send-back prompt's copy in both languages", () => {
    for (const key of [
      "drawer.accept",
      "drawer.sendBack",
      "drawer.sendBackReason",
      "drawer.sendBackConfirm",
      "drawer.acceptance.summary",
      "drawer.acceptance.author",
    ]) {
      assert.ok(EXTRA.en[key], `en is missing ${key}`);
      assert.ok(EXTRA.zh[key], `zh is missing ${key}`);
    }
  });
});

describe("web/review — the Acceptance tab's review rounds", () => {
  const card = { id: "orig", identifier: "PROJ-1" };

  it("lists only the reviews of the open card, oldest round first", () => {
    const tasks = [
      {
        id: "rev-2",
        identifier: "PROJ-3",
        kind: "review",
        role: "review",
        status: "done",
        review_of_id: "orig",
        review_of: "PROJ-1",
        review_round: 2,
        title: "Audit round 2",
        assignee: { display_name: "reviewer" },
      },
      { id: "plain", identifier: "PROJ-2", kind: "task", status: "todo", review_of_id: null },
      {
        id: "rev-1",
        identifier: "PROJ-4",
        kind: "review",
        role: "review",
        status: "in_review",
        review_of_id: "orig",
        review_of: "PROJ-1",
        review_round: 1,
        title: "Audit round 1",
        assignee: { display_name: "reviewer" },
      },
      {
        id: "other-review",
        identifier: "PROJ-5",
        kind: "review",
        role: "review",
        status: "in_review",
        review_of_id: "other",
        review_of: "PROJ-9",
        review_round: 1,
      },
    ];
    assert.deepEqual(
      reviewRoundsFor(card, tasks).map((row) => [row.round, row.identifier, row.title, row.status]),
      [
        [1, "PROJ-4", "Audit round 1", "in_review"],
        [2, "PROJ-3", "Audit round 2", "done"],
      ],
    );
  });

  it("still finds a legacy meta-only review by its identifier", () => {
    // The migration resolves every mirror it can; an unresolvable one keeps the
    // meta fallback, which the wire's `review_of` carries. The panel must not
    // lose that row.
    const legacy = {
      id: "legacy",
      identifier: "PROJ-6",
      kind: "task",
      status: "in_review",
      review_of_id: null,
      review_of: "PROJ-1",
      review_round: 1,
    };
    assert.deepEqual(
      reviewRoundsFor(card, [legacy]).map((row) => row.identifier),
      ["PROJ-6"],
    );
  });

  it("has no rows for a card nothing reviews, and tolerates no reading", () => {
    assert.deepEqual(reviewRoundsFor(card, []), []);
    assert.deepEqual(reviewRoundsFor(null, [{ review_of: "PROJ-1" }]), []);
    assert.deepEqual(reviewRoundsFor(card, undefined), []);
  });

  it("prefers claimed_by_actor over assignee on review round rows (TP-0844)", () => {
    const claimedReview = {
      id: "r1",
      identifier: "PROJ-10",
      kind: "review",
      role: "review",
      status: "in_progress",
      review_of_id: "card-1",
      review_of: "PROJ-1",
      review_round: 1,
      assignee: { display_name: "Reviewer", kind: "agent" },
      claimed_by_actor: { display_name: "turing", kind: "claude" },
    };
    const unclaimedReview = {
      id: "r2",
      identifier: "PROJ-11",
      kind: "review",
      role: "review",
      status: "todo",
      review_of_id: "card-1",
      review_of: "PROJ-1",
      review_round: 2,
      assignee: { display_name: "Reviewer", kind: "agent" },
      claimed_by_actor: null,
    };
    assert.deepEqual(
      reviewRoundsFor(card, [claimedReview, unclaimedReview]).map((row) => [row.identifier, row.assignee]),
      [
        ["PROJ-10", "turing"],
        ["PROJ-11", "Reviewer"],
      ],
    );
  });

  it("names its section in both languages", () => {
    for (const key of ["drawer.acceptance.reviews"]) {
      assert.ok(EXTRA.en[key], `en is missing ${key}`);
      assert.ok(EXTRA.zh[key], `zh is missing ${key}`);
    }
  });
});

describe("web/review — the card's and the drawer's review target (TP-0339)", () => {
  const target = {
    id: "td_1",
    identifier: "TD-1",
    title: "Draft the onboarding copy",
    status: "backlog",
  };
  const review = {
    id: "td_rev",
    identifier: "TD-REV",
    kind: "review",
    status: "done",
    review_of_id: "td_1",
    review_of: "TD-1",
    review_round: 1,
  };

  it("resolves the audited card from the reading, with its title, status and round", () => {
    assert.deepEqual(reviewTargetOf(review, [review, target]), {
      id: "td_1",
      identifier: "TD-1",
      title: "Draft the onboarding copy",
      status: "backlog",
      round: 1,
    });
  });

  it("prefers the wire's resolved target when the loaded reading lacks the row", () => {
    // The board pages by status, so the reviewed card is often not in
    // `board.tasks`; the summary's `review_target` is then the only row.
    const served = {
      ...review,
      review_target: {
        id: "td_1",
        identifier: "TD-1",
        title: "Draft the onboarding copy",
        status: "in_review",
      },
    };
    assert.deepEqual(reviewTargetOf(served, [served]), {
      id: "td_1",
      identifier: "TD-1",
      title: "Draft the onboarding copy",
      status: "in_review",
      round: 1,
    });
  });

  it("refuses a served target that names the review card itself", () => {
    const selfServed = {
      id: "rev",
      identifier: "TD-R",
      review_round: 1,
      review_target: { id: "rev", identifier: "TD-R", title: "self", status: "done" },
    };
    assert.equal(reviewTargetOf(selfServed, [selfServed]), null);
  });

  it("falls back to the review_of mirror when the audited card is off the page", () => {
    // The identity is settled by `review_of_id`; only the row is missing. The
    // mirror still names the card, so the line states the reference and says
    // nothing it cannot prove.
    assert.deepEqual(reviewTargetOf(review, [review]), {
      id: "",
      identifier: "TD-1",
      title: "",
      status: "",
      round: 1,
    });
  });

  it("resolves by the mirror alone for a legacy review row", () => {
    const legacy = { id: "legacy", identifier: "PROJ-6", kind: "task", review_of: "TD-1", review_round: 2 };
    assert.deepEqual(reviewTargetOf(legacy, [legacy, target]), {
      id: "td_1",
      identifier: "TD-1",
      title: "Draft the onboarding copy",
      status: "backlog",
      round: 2,
    });
  });

  it("has no target for a card that reviews nothing", () => {
    assert.equal(reviewTargetOf({ id: "plain", identifier: "TD-2", status: "todo" }, [target]), null);
    assert.equal(reviewTargetOf({ id: "plain", review_of_id: null, review_of: "" }, [target]), null);
  });

  it("never falls back to the internal id when neither marker resolves", () => {
    // `review_of_id` alone, with no row behind it, is not a reference a person
    // can read — and the internal `td_…` id must never reach the line.
    const dangling = { id: "rev", identifier: "TD-R", review_of_id: "td_missing", review_of: null };
    assert.equal(reviewTargetOf(dangling, [dangling]), null);
  });

  it("refuses a self-review rather than stating the card audits itself", () => {
    const selfId = { id: "rev", identifier: "TD-R", review_of_id: "rev", review_round: 1 };
    assert.equal(reviewTargetOf(selfId, [selfId]), null);
    const selfRef = { id: "rev", identifier: "TD-R", review_of: "TD-R", review_round: 1 };
    assert.equal(reviewTargetOf(selfRef, [selfRef]), null);
  });

  it("has a null round when the wire carries none, and tolerates no reading", () => {
    const noRound = { id: "rev", identifier: "TD-R", review_of_id: "td_1" };
    assert.deepEqual(reviewTargetOf(noRound, [target]), {
      id: "td_1",
      identifier: "TD-1",
      title: "Draft the onboarding copy",
      status: "backlog",
      round: null,
    });
    assert.equal(reviewTargetOf(null, [target]), null);
    assert.deepEqual(reviewTargetOf(review, undefined), {
      id: "",
      identifier: "TD-1",
      title: "",
      status: "",
      round: 1,
    });
  });
});

describe("web/review — the round's review card (TP-0352)", () => {
  const card = { id: "orig", identifier: "PROJ-1", delivery_round: 2 };
  const review = (identifier, round) => ({
    id: `rev-${identifier}`,
    identifier,
    kind: "review",
    status: "done",
    review_of_id: "orig",
    review_of: "PROJ-1",
    review_round: round,
  });

  it("picks the review card of the current delivery round", () => {
    const current = currentReviewRoundOf(card, [
      review("PROJ-2", 1),
      review("PROJ-3", 2),
      review("PROJ-4", 3),
    ]);
    assert.equal(current?.identifier, "PROJ-3");
  });

  it("prefers a review named with the round over a legacy null round", () => {
    const current = currentReviewRoundOf(card, [review("PROJ-2", null), review("PROJ-3", 2)]);
    assert.equal(current?.identifier, "PROJ-3");
  });

  it("accepts a legacy null-round review when it is the only match", () => {
    assert.equal(currentReviewRoundOf(card, [review("PROJ-2", null)])?.identifier, "PROJ-2");
  });

  it("has no current review when every review audits another round or card", () => {
    assert.equal(currentReviewRoundOf(card, [review("PROJ-5", 1), review("PROJ-6", 3)]), null);
    assert.equal(currentReviewRoundOf(card, []), null);
    // The server filter serves the card's own reviews, but the marker is the
    // identity: a stray row of another card never becomes this round's review.
    const other = { ...review("PROJ-7", 2), review_of_id: "other", review_of: "PROJ-8" };
    assert.equal(currentReviewRoundOf(card, [other]), null);
  });
});
