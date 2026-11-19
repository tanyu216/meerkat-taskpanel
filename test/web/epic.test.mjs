/**
 * B07 · the epic card's progress line (TP-0339).
 *
 * An epic is a container: its subtasks are the cards whose `parent_id` names it
 * in the loaded board reading. The card states "N subtasks · M done" and a
 * progress meter, both derived here rather than fetched — the same shape the
 * evolution card's increment already uses (`lib/evolution.js`).
 *
 * "Done" is the epic's own closing vocabulary: `done` **or** `canceled`, the
 * pair `src/core/commands/rollup.mjs` counts when it closes a container. A
 * canceled subtask was finished as much as it ever will be, so counting only
 * `done` would leave a closed epic's meter short of its own total.
 *
 * The projection is pure (no Vue, no DOM, no clock), so the one-level rule, the
 * status vocabulary and the degenerate inputs are asserted without a browser;
 * the rendered hooks are the browser leg's job (`web/scripts/dom-smoke.mjs`).
 */
import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { epicProgressOf } from "../../web/src/lib/epic.js";

const epic = { id: "td_EPIC", identifier: "TD-14", kind: "epic", status: "in_progress" };
const child = (id, status, extra = {}) => ({ id, identifier: id.toUpperCase(), parent_id: "td_EPIC", status, ...extra });

describe("web/epic — the epic's subtask progress", () => {
  it("counts only the direct children, not grandchildren or unrelated cards", () => {
    const tasks = [
      epic,
      child("td_15", "todo"),
      child("td_16", "in_progress"),
      // A grandchild names TD-15, not the epic.
      { id: "td_17", identifier: "TD-17", parent_id: "td_15", status: "done" },
      // A card in another tree.
      { id: "td_3", identifier: "TD-3", parent_id: "td_OTHER", status: "done" },
    ];
    assert.deepEqual(epicProgressOf(epic, tasks), { total: 2, done: 0 });
  });

  it("counts done and canceled as finished, and every other status as not", () => {
    const tasks = [
      epic,
      child("td_a", "done"),
      child("td_b", "canceled"),
      child("td_c", "todo"),
      child("td_d", "in_progress"),
      child("td_e", "in_review"),
      child("td_f", "blocked"),
      child("td_g", "backlog"),
      child("td_h", "awaiting"),
    ];
    assert.deepEqual(epicProgressOf(epic, tasks), { total: 8, done: 2 });
  });

  it("never counts the epic itself, even if a malformed row points at itself", () => {
    const selfParent = { ...epic, parent_id: "td_EPIC", status: "done" };
    assert.deepEqual(epicProgressOf(epic, [selfParent]), { total: 0, done: 0 });
  });

  it("returns an all-zero reading for a missing card, a silent roster or a malformed one", () => {
    assert.deepEqual(epicProgressOf(epic, null), { total: 0, done: 0 });
    assert.deepEqual(epicProgressOf(epic, undefined), { total: 0, done: 0 });
    assert.deepEqual(epicProgressOf(null, [child("td_a", "done")]), { total: 0, done: 0 });
    assert.deepEqual(epicProgressOf({ kind: "epic" }, [child("td_a", "done")]), { total: 0, done: 0 });
    assert.deepEqual(epicProgressOf(epic, [null, "row", 7, []]), { total: 0, done: 0 });
  });

  it("treats a missing status as unfinished rather than throwing", () => {
    assert.deepEqual(epicProgressOf(epic, [{ id: "td_x", parent_id: "td_EPIC" }]), { total: 1, done: 0 });
  });
});
