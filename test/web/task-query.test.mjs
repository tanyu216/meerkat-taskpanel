/**
 * `web/src/lib/task-query.js` — the one `/api/v1/tasks` filter builder.
 *
 * The board's per-status pages and the list's paged read must send the same
 * spelling for the same filter; this suite pins the mapping without a browser.
 */

import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { serverStatuses, taskQuery } from "../../web/src/lib/task-query.js";

describe("task query builder", () => {
  it("starts from the resting query and omits every resting filter", () => {
    assert.deepEqual(taskQuery(), { include_archived: 0 });
    assert.deepEqual(
      taskQuery({ search: "   ", priority: "all", label: "all", kind: "all", assignee: "all" }),
      { include_archived: 0 },
    );
  });

  it("carries the search, priority and label conditions", () => {
    assert.deepEqual(taskQuery({ search: "  flaky  ", priority: "high", label: "Bug" }), {
      include_archived: 0,
      q: "flaky",
      priority: "high",
      label: "Bug",
    });
    // `none` is the display band, not a stored priority; the caller short-circuits it.
    assert.deepEqual(taskQuery({ priority: "none" }), { include_archived: 0 });
  });

  it("maps in_progress to in_progress+awaiting and leaves the other stages alone", () => {
    assert.deepEqual(serverStatuses([]), []);
    assert.deepEqual(serverStatuses(["in_progress"]), ["in_progress", "awaiting"]);
    assert.deepEqual(serverStatuses(["in_progress", "awaiting"]), ["in_progress", "awaiting"]);
    assert.deepEqual(serverStatuses(["todo", "done"]), ["todo", "done"]);
    assert.deepEqual(taskQuery({ statuses: ["in_progress"] }), {
      include_archived: 0,
      status: ["in_progress", "awaiting"],
    });
    assert.deepEqual(taskQuery({ statuses: ["todo"] }), { include_archived: 0, status: ["todo"] });
  });

  it("maps the four assignee spellings and the kind", () => {
    assert.deepEqual(taskQuery({ assignee: "me", me: "Terry" }), {
      include_archived: 0,
      assignee: "Terry",
    });
    assert.deepEqual(taskQuery({ assignee: "human" }), { include_archived: 0, assignee_kind: "human" });
    assert.deepEqual(taskQuery({ assignee: "agent" }), { include_archived: 0, assignee_kind: "agent" });
    assert.deepEqual(taskQuery({ assignee: "Alice" }), { include_archived: 0, assignee: "Alice" });
    assert.deepEqual(taskQuery({ kind: "review" }), { include_archived: 0, kind: "review" });
  });
});
