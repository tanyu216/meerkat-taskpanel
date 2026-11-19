/**
 * B07 · a card's subtask progress (the board card's meter).
 *
 * A card that has child cards states how far its subtasks got, in the same
 * shape the evolution drawer uses for criteria: `done / total`. The projection
 * is pure — the board card feeds it the children the board reading already
 * carries, so the card never makes a second request and `node --test` can
 * assert the ratio without a browser.
 *
 * **Canceled children stay in the denominator.** A canceled subtask is part of
 * the plan that will not be delivered; dropping it would let abandonment read
 * as progress. Only `done` counts in the numerator.
 */
import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { subtaskProgressOf } from "../../web/src/lib/card-progress.js";

describe("web/card-progress — the subtask ratio", () => {
  it("counts `done` in the numerator and every child in the denominator", () => {
    assert.deepEqual(
      subtaskProgressOf([
        { status: "done" },
        { status: "in_progress" },
        { status: "todo" },
        { status: "done" },
        { status: "canceled" },
      ]),
      { done: 2, total: 5 },
    );
  });

  it("keeps a canceled child in the denominator, never in the numerator", () => {
    assert.deepEqual(subtaskProgressOf([{ status: "canceled" }, { status: "done" }]), { done: 1, total: 2 });
  });

  it("counts a row the wire served without a status toward the denominator only", () => {
    assert.deepEqual(subtaskProgressOf([{}, { status: "done" }]), { done: 1, total: 2 });
  });

  it("reads an absent or non-array reading as no children", () => {
    assert.deepEqual(subtaskProgressOf([]), { done: 0, total: 0 });
    assert.deepEqual(subtaskProgressOf(undefined), { done: 0, total: 0 });
    assert.deepEqual(subtaskProgressOf(null), { done: 0, total: 0 });
  });
});
