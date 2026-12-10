/**
 * B09 · the drawer's relation projections (TP-0075).
 *
 * The drawer used to render its relations as three read-only kind groups and a
 * multi-chip `depends_on` control. This round makes the area four explicit
 * groups — Parent / Children / Depends on / Related — with one card row per
 * relation (`identifier` + `title`), and moves the epic's *whole* descendant
 * tree onto the server (`relations.descendants`). The projections below are
 * pure (no Vue, no DOM), so grouping, the missing-title fallback and the empty
 * predicate are asserted without a browser; the rendered hooks are the browser
 * leg's job (`web/scripts/dom-smoke.mjs`, run by
 * `test/web/blocks.dom.test.mjs`).
 *
 * The descendant walk itself is the server's — `listDescendants` mirrors
 * `listAncestors`' recursive CTE — so the frontend must consume the order the
 * server answered and never re-walk the graph it cannot see.
 */
import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
  blocksRowsOf,
  descendantRows,
  detailKind,
  parentRowOf,
  relatedRowsOf,
  relationsEmptyOf,
  sortRelationRows,
  sortReviewedByRows,
} from "../../web/src/lib/detail-relations.js";
import { EXTRA } from "../../web/src/i18n/extra.mjs";

const roster = new Map([
  ["td_TD_1", { identifier: "TD-1", title: "Draft the onboarding copy", status: "in_progress" }],
  ["td_TD_3", { identifier: "TD-3", title: "Wire the board", status: "todo" }],
  ["td_TD_5", { identifier: "TD-5", title: "Fix the renderer", status: "blocked" }],
  ["td_PROJ_0007", { identifier: "PROJ-0007", title: "Collect the install survey", status: "in_progress" }],
]);
const lookup = (id) => roster.get(id);

describe("web/detail-relations — the card's kind badge", () => {
  it("reads the stored kind, and an unknown or absent kind as Task", () => {
    assert.equal(detailKind("epic"), "epic");
    assert.equal(detailKind("task"), "task");
    assert.equal(detailKind("review"), "review");
    // ADR 0027 / TP-0235 — the evolution container is a kind of its own, so the
    // badge's word is `kind.evolution` rather than the task default.
    assert.equal(detailKind("evolution"), "evolution");
    assert.equal(detailKind(undefined), "task");
    assert.equal(detailKind(null), "task");
  });
});

describe("web/detail-relations — action-priority row sorting", () => {
  it("orders active statuses before terminal ones and breaks ties by natural identifier", () => {
    const input = [
      { id: "td_done", identifier: "TD-1", status: "done" },
      { id: "td_canceled", identifier: "TD-2", status: "canceled" },
      { id: "td_unknown", identifier: "TD-3", status: "" },
      { id: "td_backlog", identifier: "TD-4", status: "backlog" },
      { id: "td_todo_10", identifier: "TD-10", status: "todo" },
      { id: "td_todo_2", identifier: "TD-2", status: "todo" },
      { id: "td_progress", identifier: "TD-5", status: "in_progress" },
      { id: "td_review", identifier: "TD-6", status: "in_review" },
      { id: "td_awaiting", identifier: "TD-7", status: "awaiting" },
      { id: "td_blocked", identifier: "TD-8", status: "blocked" },
    ];
    const snapshot = input.map((row) => row.id);
    const sorted = sortRelationRows(input);
    assert.deepEqual(
      sorted.map((row) => [row.identifier, row.status]),
      [
        ["TD-8", "blocked"],
        ["TD-7", "awaiting"],
        ["TD-6", "in_review"],
        ["TD-5", "in_progress"],
        ["TD-2", "todo"],
        ["TD-10", "todo"],
        ["TD-4", "backlog"],
        ["TD-1", "done"],
        ["TD-2", "canceled"],
        ["TD-3", ""],
      ],
    );
    assert.deepEqual(
      input.map((row) => row.id),
      snapshot,
      "sorting never mutates the caller's array",
    );
    assert.deepEqual(sortRelationRows(undefined), []);
  });

  it("orders Reviewed-by rows newest round first, keeping unnumbered rounds last", () => {
    const input = [
      { id: "td_r1", identifier: "TD-10", round: 1 },
      { id: "td_none", identifier: "TD-1", round: null },
      { id: "td_r3", identifier: "TD-12", round: 3 },
      { id: "td_r2b", identifier: "TD-11", round: 2 },
      { id: "td_r2a", identifier: "TD-2", round: 2 },
    ];
    assert.deepEqual(
      sortReviewedByRows(input).map((row) => [row.round, row.identifier]),
      [
        [3, "TD-12"],
        [2, "TD-2"],
        [2, "TD-11"],
        [1, "TD-10"],
        [null, "TD-1"],
      ],
    );
    assert.deepEqual(sortReviewedByRows(undefined), []);
  });
});

describe("web/detail-relations — the card's descendants", () => {
  it("projects id, title and status and orders by action priority then identifier", () => {
    const rows = descendantRows([
      { id: "td_16", identifier: "TD-16", title: "Child two", status: "done", kind: "task" },
      { id: "td_17", identifier: "TD-17", title: "Grandchild", status: "todo", kind: "task" },
      { id: "td_15", identifier: "TD-15", title: "Child one", status: "in_progress", kind: "task" },
    ]);
    assert.deepEqual(
      rows.map((row) => [row.id, row.identifier, row.title, row.status]),
      [
        ["td_15", "TD-15", "Child one", "in_progress"],
        ["td_17", "TD-17", "Grandchild", "todo"],
        ["td_16", "TD-16", "Child two", "done"],
      ],
    );
  });

  it("prefers the live roster row's status and sorts by that live status", () => {
    const [first, second] = descendantRows(
      [
        { id: "td_15", identifier: "TD-15", title: "Child one", status: "todo" },
        { id: "td_17", identifier: "TD-17", title: "Grandchild", status: "blocked" },
      ],
      (id) => (id === "td_15" ? { status: "done" } : undefined),
    );
    assert.equal(first.id, "td_17", "the still-blocked descendant leads over a done one");
    assert.equal(first.status, "blocked", "an off-page descendant keeps the server's row");
    assert.equal(second.id, "td_15");
    assert.equal(second.status, "done", "a card the board already patched shows its live status");
  });

  it("falls back to the id, an empty title and no status for a partial row, and tolerates no rows", () => {
    const [row] = descendantRows([{ id: "td_18" }]);
    assert.deepEqual(row, { id: "td_18", identifier: "td_18", title: "", status: "" });
    assert.deepEqual(descendantRows(undefined), []);
    assert.deepEqual(descendantRows(null), []);
  });
});

describe("web/detail-relations — Parent and Related", () => {
  const relations = [
    { id: "rel-parent", type: "parent", source: "td_PROJ_0007", target: "td_TD_1" },
    // The reverse parent edge (this card is the parent) is the Children
    // direction, never the Parent row.
    { id: "rel-child", type: "parent", source: "td_TD_1", target: "td_TD_2" },
    { id: "rel-related-5", type: "related", source: "td_TD_1", target: "td_TD_5" },
    { id: "rel-related-3", type: "related", source: "td_TD_3", target: "td_TD_1" },
    { id: "rel-blocks", type: "blocks", source: "td_TD_5", target: "td_TD_1" },
  ];

  it("finds the one parent edge pointing at the card, resolved from the roster with its status", () => {
    assert.deepEqual(parentRowOf(relations, "td_TD_1", lookup), {
      id: "td_PROJ_0007",
      identifier: "PROJ-0007",
      title: "Collect the install survey",
      status: "in_progress",
    });
    assert.equal(parentRowOf(relations, "td_NO_PARENT", lookup), null, "a card with no parent has no row");
  });

  it("keeps the identifier when the roster does not know the card, with an empty title and status", () => {
    assert.deepEqual(parentRowOf([{ id: "r", type: "parent", source: "td_off_roster", target: "td_TD_1" }], "td_TD_1", lookup), {
      id: "td_off_roster",
      identifier: "td_off_roster",
      title: "",
      status: "",
    });
  });

  it("lists Related edges only, from either end, sorted by natural identifier", () => {
    assert.deepEqual(
      relatedRowsOf(relations, "td_TD_1", lookup).map((row) => [row.key, row.identifier, row.title]),
      [
        ["rel-related-3", "TD-3", "Wire the board"],
        ["rel-related-5", "TD-5", "Fix the renderer"],
      ],
    );
    assert.deepEqual(relatedRowsOf(relations, "td_TD_5", lookup).map((row) => row.identifier), ["TD-1"]);
  });
});

describe("web/detail-relations — the downstream Blocks list (TP-0388)", () => {
  // The `blocks` half of the read is this card as the source: these are the
  // cards it holds up. The reverse edge (this card waiting on TD-5) is the
  // Depends group's, never this one's.
  const blocks = [
    { id: "rel-blocks-out-todo", type: "blocks", source: "td_TD_1", target: "td_TD_3" },
    { id: "rel-blocks-out-blocked", type: "blocks", source: "td_TD_1", target: "td_TD_5" },
    { id: "rel-blocks-in", type: "blocks", source: "td_TD_5", target: "td_TD_1" },
  ];

  it("lists only the edges pointing away from the card, sorted by action priority then identifier", () => {
    assert.deepEqual(blocksRowsOf(blocks, "td_TD_1", lookup), [
      { key: "rel-blocks-out-blocked", id: "td_TD_5", identifier: "TD-5", title: "Fix the renderer", status: "blocked" },
      { key: "rel-blocks-out-todo", id: "td_TD_3", identifier: "TD-3", title: "Wire the board", status: "todo" },
    ]);
  });

  it("falls back to the raw id, an empty title and no status for a card off the loaded page", () => {
    const [row] = blocksRowsOf(
      [{ id: "rel-x", type: "blocks", source: "td_TD_1", target: "td_off_page" }],
      "td_TD_1",
      lookup,
    );
    assert.deepEqual(row, { key: "rel-x", id: "td_off_page", identifier: "td_off_page", title: "", status: "" });
    assert.deepEqual(blocksRowsOf(undefined, "td_TD_1", lookup), []);
    assert.deepEqual(blocksRowsOf(blocks, "td_NO_EDGES", lookup), [], "a card that blocks nothing has no rows");
  });
});

describe("web/detail-relations — the area's empty predicate", () => {
  const empty = { parent: null, children: [], depends: [], related: [] };

  it("is empty only when all four groups are", () => {
    assert.equal(relationsEmptyOf(empty), true);
    assert.equal(relationsEmptyOf({ ...empty, parent: { id: "x" } }), false);
    assert.equal(relationsEmptyOf({ ...empty, children: [{ id: "x" }] }), false);
    assert.equal(relationsEmptyOf({ ...empty, depends: [{ relationId: 1 }] }), false);
    assert.equal(relationsEmptyOf({ ...empty, related: [{ id: "x" }] }), false);
    assert.equal(relationsEmptyOf(), true, "a missing argument reads as no relations");
  });

  it("counts a downstream Blocks row as a sixth thing the card has (TP-0388)", () => {
    // A card whose only edge points *away* is not relation-less; saying
    // "no relations" above its own Blocks list was the defect this excludes.
    assert.equal(relationsEmptyOf({ ...empty, blocks: [{ id: "x" }] }), false);
    assert.equal(relationsEmptyOf({ ...empty, blocks: [] }), true);
  });

  it("counts the review target as a fifth thing the card has (TP-0339)", () => {
    // A review card with no parent/child/dependency/related edge is not
    // relation-less: it names the card it audits, and saying "no relations"
    // beside that row was the defect.
    assert.equal(relationsEmptyOf({ ...empty, reviewOf: { id: "td_1" } }), false);
    assert.equal(relationsEmptyOf({ ...empty, reviewOf: null }), true);
    assert.equal(relationsEmptyOf({ ...empty, reviewOf: undefined }), true);
  });

  it("counts the reviews pointed at the card as a seventh thing it has (TP-0390)", () => {
    // The reverse direction of the review target: a card whose only relation is
    // the review cards auditing it still lists a row, so "no relations" above
    // it was the same defect TP-0339 fixed on the other side. The rows are the
    // Acceptance tab's own projection, so an empty read is an absent group.
    assert.equal(relationsEmptyOf({ ...empty, reviewedBy: [{ id: "td_rev" }] }), false);
    assert.equal(relationsEmptyOf({ ...empty, reviewedBy: [] }), true);
    assert.equal(relationsEmptyOf({ ...empty, reviewedBy: undefined }), true);
  });
});

describe("web/detail-relations — the new copy", () => {
  it("names the kind badge, the children group and the depends group in both languages", () => {
    for (const key of ["kind.task", "kind.epic", "kind.review", "drawer.children", "drawer.childrenEmpty", "relations.depends"]) {
      assert.ok(EXTRA.en[key], `en is missing ${key}`);
      assert.ok(EXTRA.zh[key], `zh is missing ${key}`);
    }
  });

  it("keeps epic in English in the Chinese mirror, as GLOSSARY.md rules", () => {
    assert.equal(EXTRA.en["kind.epic"], "Epic");
    assert.equal(EXTRA.zh["kind.epic"], "epic");
  });

  it("names the review kind in both languages, following GLOSSARY.md's 审核卡", () => {
    assert.equal(EXTRA.en["kind.review"], "Review");
    assert.equal(EXTRA.zh["kind.review"], "审核");
  });

  it("names the reviewing group in both languages, the mirror of 审核对象 (TP-0390)", () => {
    // The audited card's group is the catalogue's own `relations.reviews`
    // (「审核对象」); the reverse direction needs a key of its own, and its zh
    // word follows GLOSSARY's 审核卡 for a review card.
    assert.equal(EXTRA.en["relations.reviewedBy"], "Reviewed by");
    assert.equal(EXTRA.zh["relations.reviewedBy"], "审核卡");
  });

  it("names the downstream group in both languages, beside the card's own 前置依赖 (TP-0388)", () => {
    // The catalogue's `relations.blocks` is the prototype's byte-locked word for
    // its legacy chip group (「阻塞」), so the shipped group's word is its own key.
    assert.equal(EXTRA.en["relations.blocksGroup"], "Blocks");
    assert.equal(EXTRA.zh["relations.blocksGroup"], "后置");
  });

  it("glosses the downstream group in both languages, so 后置 says who depends on whom", () => {
    // 后置 alone reads as a second prerequisite list: the reader has to know the
    // edge's direction to tell it from 前置依赖. The gloss states it in words.
    assert.equal(EXTRA.en["relations.blocksHint"], "Cards that depend on this one — this card is their prerequisite.");
    assert.equal(EXTRA.zh["relations.blocksHint"], "依赖本卡的卡片 —— 本卡是它们的前置依赖。");
  });

  it("names the epic progress and the review target line in both languages (TP-0339)", () => {
    for (const key of [
      "epic.subtasks.one",
      "epic.subtasks.many",
      "epic.done",
      "review.reviews",
      "review.round",
      "relations.reviews",
    ]) {
      assert.ok(EXTRA.en[key], `en is missing ${key}`);
      assert.ok(EXTRA.zh[key], `zh is missing ${key}`);
    }
    // The copy the card is accepted against: "2 subtasks · 0 done" and
    // "Reviews TD-1 · Round 1" — one `%s` per number, both languages.
    assert.deepEqual(
      ["epic.subtasks.one", "epic.subtasks.many", "epic.done", "review.reviews", "review.round", "relations.reviews"].map(
        (key) => [EXTRA.en[key], EXTRA.zh[key]],
      ),
      [
        ["%s subtask", "%s 个子任务"],
        ["%s subtasks", "%s 个子任务"],
        ["%s done", "%s 个已完成"],
        ["Reviews %s", "审核 %s"],
        ["Round %s", "第 %s 轮"],
        ["Reviews", "审核对象"],
      ],
    );
  });
});
