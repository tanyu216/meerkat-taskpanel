/**
 * `stores/detail.js` — browser-free tests for the task detail drawer's
 * view-model projections and mutation/auto-save state machine.
 *
 * Uses the same `vue-loader.mjs` + fake `fetch` harness as `board.store.test.mjs`
 * and `activity.store.test.mjs`.
 */

import assert from "node:assert/strict";
import { register } from "node:module";
import { afterEach, beforeEach, describe, it } from "node:test";

register("./support/vue-loader.mjs", import.meta.url);

const { board } = await import("../../web/src/stores/board.js");
const { createDetailStore } = await import("../../web/src/stores/detail.js");

const ORIGINAL_FETCH = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = ORIGINAL_FETCH;
});

function installFetch(routes) {
  const calls = [];
  globalThis.fetch = async (url, options = {}) => {
    const method = options.method ?? "GET";
    const body = options.body ? JSON.parse(options.body) : null;
    calls.push({ url, method, body });
    const handler = routes[`${method} ${url.split("?")[0]}`] ?? routes["*"];
    if (!handler) throw new Error(`unexpected request: ${method} ${url}`);
    return handler({ url, method, body });
  };
  return calls;
}

const ok = (data) => ({ status: 200, ok: true, json: async () => ({ ok: true, data }) });
const fail = (status, code, message = code) => ({
  status,
  ok: false,
  json: async () => ({ ok: false, error: { code, message } }),
});

function makeTask(overrides = {}) {
  return {
    id: "t-1",
    identifier: "TP-1",
    project_id: "p-1",
    title: "Sample card",
    description: "Initial description",
    status: "todo",
    priority: "medium",
    version: 3,
    kind: "task",
    labels: ["backend"],
    assignee: { id: "a-1", display_name: "Alice", kind: "claude" },
    reporter: { id: "r-1", display_name: "Bob", kind: "human" },
    created_at: "2026-12-01T10:00:00.000Z",
    acceptance: [],
    ...overrides,
  };
}

function setDetail(task, extra = {}) {
  board.drawerState = task ? "open" : "closed";
  board.selectedRef = task ? task.identifier : null;
  board.tasks = task ? [task, ...(extra.boardTasks ?? [])] : [];
  board.detail = task
    ? {
        task,
        comments: extra.comments ?? [],
        activities: extra.activities ?? [],
        attachments: extra.attachments ?? [],
        relations: extra.relations ?? { relations: [], descendants: [], blocked_by: [], blocks: [] },
        sessions: extra.sessions ?? [],
        reports: extra.reports ?? [],
        reviews: extra.reviews ?? [],
        reviewReport: extra.reviewReport ?? null,
        evolutionHistory: extra.evolutionHistory ?? [],
      }
    : null;
}

beforeEach(() => {
  board.projects = [{ id: "p-1", name: "TaskPanel" }];
  board.assignees = [{ id: "a-1", display_name: "Alice", kind: "claude" }];
  board.labels = ["backend", "frontend"];
  board.detailIntent = null;
  setDetail(null);
});

describe("web/detail — view-model projections and edit permissions", () => {
  it("enforces assignee editability by status and locks terminal cards", () => {
    const store = createDetailStore();

    setDetail(makeTask({ status: "backlog" }));
    assert.equal(store.canEditAssignee.value, true);
    assert.equal(store.readonly.value, false);

    setDetail(makeTask({ status: "in_progress" }));
    assert.equal(store.canEditAssignee.value, false);
    assert.equal(store.readonly.value, false);

    setDetail(makeTask({ status: "done" }));
    assert.equal(store.canEditAssignee.value, false);
    assert.equal(store.readonly.value, true);
    assert.equal(store.statusLocked.value, true);
  });

  it("derives subtaskProgress, evolution kind, and dynamic Sessions tab visibility", () => {
    const store = createDetailStore();
    const parent = makeTask({ id: "t-parent", identifier: "TP-10", subtask_total: 4, subtask_done: 3 });
    setDetail(parent, { sessions: [] });

    assert.equal(store.showSubtaskProgress.value, true);
    assert.deepEqual(store.subtaskProgress.value, { total: 4, done: 3 });
    assert.equal(store.tabs.value.find((tab) => tab.name === "sessions").visible, false);

    setDetail(parent, {
      sessions: [{ id: "s-1", status: "running", owner: "worker", owner_kind: "claude", session_id: "sid-1" }],
    });
    assert.equal(store.hasSessions.value, true);
    assert.equal(store.tabs.value.find((tab) => tab.name === "sessions").visible, true);

    setDetail(makeTask({ id: "t-evo", identifier: "TP-20", kind: "evolution", subtask_total: 2, subtask_done: 1 }));
    assert.equal(store.isEvolution.value, true);
    assert.equal(store.isContainer.value, true);
    assert.equal(store.showSubtaskProgress.value, false);
  });
});

describe("web/detail — auto-save state machine and stale-commit guard", () => {
  it("skips no-op commits, rejects blank assignee locally, and persists valid changes", async () => {
    const store = createDetailStore();
    const task = makeTask();
    setDetail(task);
    store.syncCardOpen();

    const calls = installFetch({
      "PATCH /api/v1/tasks/TP-1": ({ body }) =>
        ok({ task: { ...task, version: 4, assignee: { id: "a-2", display_name: body.assignee, kind: "claude" } } }),
    });

    // Unchanged value does not fire a request.
    store.commitField("assignee", "Alice");
    assert.equal(calls.length, 0);
    assert.equal(store.saveState.value, "idle");

    // Blank assignee fails locally without touching the server.
    store.commitField("assignee", "   ");
    assert.equal(calls.length, 0);
    assert.equal(store.saveState.value, "error");
    assert.equal(store.saveError.value, true);

    // Valid new assignee saves and reaches "saved".
    await store.save("assignee", "Carol");
    assert.equal(calls.length, 1);
    assert.equal(store.saveState.value, "saved");
    store.resetSave();
  });

  it("resetSave invalidates an in-flight save from a previous card", async () => {
    const store = createDetailStore();
    const task1 = makeTask({ id: "t-1", identifier: "TP-1" });
    setDetail(task1);
    store.syncCardOpen();

    let releaseFetch;
    installFetch({
      "PATCH /api/v1/tasks/TP-1": () =>
        new Promise((resolve) => {
          releaseFetch = () => resolve(fail(500, "INTERNAL"));
        }),
    });

    const pending = store.save("labels", ["backend", "frontend"]);
    assert.equal(store.saveState.value, "saving");

    // Switch to another card before the first PATCH settles.
    setDetail(makeTask({ id: "t-2", identifier: "TP-2" }));
    store.syncCardOpen();
    assert.equal(store.saveState.value, "idle");

    // When the stale PATCH rejects, it must NOT flip card 2 to "error".
    releaseFetch();
    await pending;
    assert.equal(store.saveState.value, "idle");
  });
});

describe("web/detail — reopen, send-back, and comment flows", () => {
  it("enforces reopenReady (>=8 chars), sendBackReady, and clears commentDraft after submit", async () => {
    const store = createDetailStore();
    const task = makeTask({ status: "in_review", acceptance_mode: "human", acceptance_ready: true });
    setDetail(task);
    store.syncCardOpen();

    store.reopenReason.value = "too sht";
    assert.equal(store.reopenReady.value, false);
    store.reopenReason.value = "needs another pass";
    assert.equal(store.reopenReady.value, true);

    store.sendBackReason.value = "   ";
    assert.equal(store.sendBackReady.value, false);
    store.sendBackReason.value = "fix edge case";
    assert.equal(store.sendBackReady.value, true);

    const calls = installFetch({
      "POST /api/v1/tasks/TP-1/comments": ({ body }) =>
        ok({
          comment: {
            id: "c-1",
            body: body.body,
            kind: "discuss",
            author_id: "human",
            author_kind: "human",
            created_at: "2026-12-07T10:00:00.000Z",
          },
        }),
    });

    store.commentDraft.value = "Looks good";
    await store.submitComment();
    assert.equal(calls.length, 1);
    assert.equal(store.commentDraft.value, "");
    assert.equal(store.commentBusy.value, false);
  });
});

describe("web/detail — structured stall projection (TP-0823)", () => {
  it("projects landing_hold context, localized guidance and inspect command", () => {
    const store = createDetailStore();
    setDetail(
      makeTask({
        status: "in_review",
        stall: {
          reason: "landing_hold",
          since: "2026-12-07T08:00:00.000Z",
          next_action: "raw loop sentence",
          paths: [" M README.md"],
          project_dir: "/repo/task panel",
          hold_code: "WORKSPACE_TARGET_BUSY",
          count: 5,
          needs_human: true,
        },
      }),
    );

    assert.equal(store.stallNeedsHuman.value, true);
    assert.equal(store.stallReasonText.value, "Landing paused");
    assert.equal(store.stallCount.value, 5);
    assert.equal(store.stallHoldCode.value, "WORKSPACE_TARGET_BUSY");
    assert.equal(store.stallProjectDir.value, "/repo/task panel");
    assert.deepEqual(store.stallPaths.value, [" M README.md"]);
    assert.match(store.stallNextText.value, /away from the integration branch/i);
    assert.match(store.stallNextText.value, /Do not manually move/i);
    assert.equal(store.stallCommand.value, "cd '/repo/task panel' && git status");

    setDetail(
      makeTask({
        status: "in_review",
        stall: {
          reason: "landing_hold",
          since: "2026-12-07T09:00:00.000Z",
          paths: ["src/a.mjs"],
          project_dir: "/repo/app",
          hold_code: "WORKSPACE_MERGE_CONFLICT",
          count: 1,
          needs_human: false,
        },
      }),
    );
    assert.equal(store.stallNeedsHuman.value, false);
    assert.equal(store.stallReasonText.value, "Merge conflict");
    assert.match(store.stallNextText.value, /conflict resolution card/i);
    assert.equal(store.stallCommand.value, "cd /repo/app && git status");
  });
});

describe("web/detail — claimedBy property & Activity tab actorKind projection (TP-0844)", () => {
  it("projects read-only claimedBy (with platform badge) separately from editable assignee", () => {
    const store = createDetailStore();

    setDetail(makeTask({ claimed_by_actor: null }));
    assert.equal(store.claimedBy.value, null);
    assert.equal(store.assigneeName.value, "Alice");
    assert.deepEqual(store.assigneeBadge.value, { platform: "claude" });

    setDetail(
      makeTask({
        status: "in_progress",
        assignee: { id: "a-1", display_name: "Developer", kind: "agent" },
        claimed_by_actor: { id: "a-2", display_name: "linus", kind: "antigravity" },
      }),
    );
    assert.deepEqual(store.claimedBy.value, {
      name: "linus",
      kind: "agent",
      badge: { platform: "antigravity" },
    });
    assert.equal(store.assigneeName.value, "Developer");
    assert.deepEqual(store.assigneeBadge.value, { platform: null });

    setDetail(
      makeTask({
        status: "in_progress",
        claimed_by_actor: { id: "h-1", display_name: "Terry", kind: "human" },
      }),
    );
    assert.deepEqual(store.claimedBy.value, {
      name: "Terry",
      kind: "human",
      badge: null,
    });
  });

  it("projects actorKind (agent | human) for all drawer activity rows and comments", () => {
    const store = createDetailStore();
    setDetail(makeTask(), {
      activities: [
        { id: "act-1", actor_id: "Developer", actor_kind: "antigravity", event: "task_claimed", changes: {}, created_at: "2026-12-01T10:02:00.000Z" },
        { id: "act-2", actor_id: "Terry", actor_kind: "human", event: "task_created", changes: {}, created_at: "2026-12-01T10:00:00.000Z" },
      ],
      comments: [
        { id: "c-1", author_id: "Developer", author_kind: "claude", kind: "decision", body: "Decided", created_at: "2026-12-01T10:03:00.000Z" },
        { id: "c-2", author_id: "Terry", author_kind: "human", kind: "note", body: "Looks good", created_at: "2026-12-01T10:01:00.000Z" },
      ],
    });

    assert.deepEqual(
      store.activityRows.value.map((r) => [r.id, r.actorKind]),
      [
        ["act-1", "agent"],
        ["act-2", "human"],
      ],
    );
    assert.deepEqual(
      store.commentRows.value.map((r) => [r.id, r.actorKind, r.label, r.decision]),
      [
        ["c-1", "agent", "agent", true],
        ["c-2", "human", "human", false],
      ],
    );
  });
});
