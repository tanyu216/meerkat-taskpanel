/**
 * `stores/board.js` — the working set (M6b · S3/S4), browser-free.
 *
 * Two rules the store exists to enforce, and both are exercised here through the
 * **real call chain**: the store calls the real `services/api.js`, which calls a
 * fake `fetch`; and it calls the real `services/events.js` with an injected
 * `EventSource`. Nothing inside `web/src` is stubbed — only the two external
 * boundaries (`fetch`, `EventSource`) and Vue's reactivity primitives
 * (`./support/vue-loader.mjs` explains why the last one is necessary). The
 * integration cases are store → service, never stub-to-stub.
 *
 *   1. **An optimistic move rolls back visibly.** The card flips immediately;
 *      a `409 VERSION_CONFLICT` reverts it and raises the sticky conflict panel;
 *      the write is *never* retried with a bumped version and the local row is
 *      *never* silently overwritten with the server's newer version.
 *   2. **The live cursor is a max.** An event raises `board.revision` to the
 *      frame's revision (never lower), and its scope decides incremental vs.
 *      full refresh.
 *
 * `mock.timers` is enabled so the store's toast lifetimes are deterministic and
 * no real timer outlives the suite (agent-card §⑥.1 #9: no leaked test resources).
 */

import assert from "node:assert/strict";
import { register } from "node:module";
import { afterEach, beforeEach, describe, it, mock } from "node:test";

import { canTransition } from "../../src/core/domain/status.mjs";

// Vue is aliased to an in-repo shim (the container ships no node_modules).
// `register` first, so every dynamic import below resolves through the hook.
register("./support/vue-loader.mjs", import.meta.url);

const { ApiError } = await import("../../web/src/services/api.js");
const { toasts } = await import("../../web/src/stores/ui.js");
// The one vocabulary a refusal is rendered through (T-20261014-152924 ④); pure,
// so the expected sentence is read from it rather than typed out twice.
const { GENERIC_ERROR_KEY, errorText, errorTextKey, resolveText } = await import("../../web/src/i18n/messages.mjs");

/** What an unmapped code shows, in the default language. */
const GENERIC_ERROR_SENTENCE = resolveText("en", GENERIC_ERROR_KEY);

/* --------------------------------------------------------------- harness */

let bust = 0;
/** A fresh board module (fresh `board` state and a fresh stream singleton). */
async function freshBoard() {
  bust += 1;
  return import(`../../web/src/stores/board.js?fresh=${bust}`);
}

/** Install a fake `fetch` routed by `"METHOD /path"` (query stripped); records calls. */
function installFetch(routes) {
  const calls = [];
  globalThis.fetch = async (url, options = {}) => {
    const method = options.method ?? "GET";
    const call = { url, method, body: options.body === undefined ? undefined : JSON.parse(options.body) };
    calls.push(call);
    const handler = routes[`${method} ${url.split("?")[0]}`] ?? routes["*"];
    if (!handler) throw new Error(`unexpected request: ${method} ${url}`);
    return handler(call, calls.length);
  };
  return calls;
}

const queryOf = (url) => new URL(url, "http://board.test").searchParams;
/** The seven column first-page reads (limit=100). */
const columnCalls = (calls) => calls.filter((call) => queryOf(call.url).get("limit") === "100");
/** The non-terminal queue read (limit=5000). */
const activeCalls = (calls) => calls.filter((call) => queryOf(call.url).get("limit") === "5000");

/**
 * A fake `/tasks` route that holds every request for a project until `release`
 * is called. The board issues seven column reads plus the queue read, so a
 * hand-driven test must release them as a group, not one deferred per URL.
 */
function installDeferredTasks() {
  const waiters = new Map();
  const calls = installFetch({
    "GET /api/v1/tasks": (call) =>
      new Promise((resolve) => {
        const projectId = queryOf(call.url).get("project_id") ?? "";
        if (!waiters.has(projectId)) waiters.set(projectId, []);
        waiters.get(projectId).push(resolve);
      }),
  });
  const release = (projectId, body) => {
    for (const resolve of waiters.get(projectId) ?? []) resolve(ok(body));
  };
  return { calls, waiters, release };
}

const json = (status, body) => ({ status, json: async () => body });
const ok = (data, status = 200) => json(status, { ok: true, data });
const failure = (status, code, message = code, details) =>
  json(status, { ok: false, error: { code, message, http: status, details: details ?? {} } });
const conflict = (details) => failure(409, "VERSION_CONFLICT", "stale version", details);

function seedTask(board, over = {}) {
  const task = { id: "td_1", identifier: "TD-1", status: "todo", version: 3, title: "wire it", labels: [], ...over };
  board.tasks = [task];
  return task;
}

/** A hand-driven `EventSource`; `instances` holds every socket opened. */
class FakeEventSource {
  static instances = [];
  constructor(url) {
    this.url = url;
    this.closed = false;
    FakeEventSource.instances.push(this);
  }
  close() {
    this.closed = true;
  }
  open() {
    this.onopen?.();
  }
  fail() {
    this.onerror?.({ type: "error" });
  }
  emit(id, activity) {
    this.onmessage?.({ lastEventId: String(id), data: JSON.stringify(activity) });
  }
}

/** Let the store's `void`ed event handlers (refreshTask/load*) settle. */
const settle = () => new Promise((resolve) => setImmediate(resolve));

beforeEach(() => {
  mock.timers.enable({ apis: ["setTimeout"] });
  toasts.value = [];
  FakeEventSource.instances = [];
  globalThis.EventSource = FakeEventSource;
});

afterEach(() => {
  mock.timers.reset();
  toasts.value = [];
  FakeEventSource.instances = [];
  delete globalThis.fetch;
  delete globalThis.EventSource;
});

/* ------------------------------------------------------- optimistic move */

describe("web/board — optimistic move", () => {
  it("flips the card locally before the request settles, then adopts the server row", async () => {
    const { board, moveTask } = await freshBoard();
    seedTask(board);
    let release;
    const calls = installFetch({ "POST /api/v1/tasks/TD-1/move": () => new Promise((r) => (release = r)) });

    const pending = moveTask(board.tasks[0], "done");
    // The optimistic flip is synchronous: no await has run yet.
    assert.equal(board.tasks[0].status, "done");
    assert.equal(calls.length, 1);
    assert.deepEqual(calls[0].body, { to: "done", if_version: 3 });

    release(ok({ task: { id: "td_1", identifier: "TD-1", status: "done", version: 4, title: "wire it" } }));
    await pending;
    assert.equal(board.tasks[0].status, "done");
    assert.equal(board.tasks[0].version, 4);
  });

  it("sends the pre-move version as if_version (the whole point of the check)", async () => {
    const { board, moveTask } = await freshBoard();
    seedTask(board, { version: 11 });
    const calls = installFetch({ "POST /api/v1/tasks/TD-1/move": () => ok({ task: { ...board.tasks[0], version: 12 } }) });
    await moveTask(board.tasks[0], "in_progress");
    assert.equal(calls[0].url, "/api/v1/tasks/TD-1/move");
    assert.equal(calls[0].body.if_version, 11);
  });

  it("toasts a normal target as success and a cancel/block target as danger", async () => {
    const { board, moveTask } = await freshBoard();
    seedTask(board);
    installFetch({ "POST /api/v1/tasks/TD-1/move": (call) => ok({ task: { id: "td_1", identifier: "TD-1", status: call.body.to, version: 4 } }) });

    await moveTask(board.tasks[0], "done");
    assert.equal(toasts.value.at(-1).kind, "success");
    assert.match(toasts.value.at(-1).text, /TD-1/);

    await moveTask(board.tasks[0], "canceled");
    assert.equal(toasts.value.at(-1).kind, "danger");
  });

  it("an auto-dismissing toast clears after its lifetime (no leaked timer)", async () => {
    const { board, moveTask } = await freshBoard();
    seedTask(board);
    installFetch({ "POST /api/v1/tasks/TD-1/move": () => ok({ task: { id: "td_1", identifier: "TD-1", status: "done", version: 4 } }) });
    await moveTask(board.tasks[0], "done");
    assert.equal(toasts.value.length, 1);

    mock.timers.tick(2500); // leaving
    mock.timers.tick(200); // then removed
    assert.equal(toasts.value.length, 0);
  });
});

/* ------------------------------------------------------------- reopen (I3) */

describe("web/board — reopening a terminal card", () => {
  it("posts the reason with if_version, then adopts the returned row", async () => {
    const { board, reopenTask } = await freshBoard();
    seedTask(board, { status: "done" });
    const calls = installFetch({
      "POST /api/v1/tasks/TD-1/reopen": (call) =>
        ok({
          task: {
            ...board.tasks[0],
            status: "todo",
            version: call.body.if_version + 1,
            delivery_round: 2,
            archived_at: null,
          },
        }),
    });

    const reopened = await reopenTask(board.tasks[0], "customer found a regression");
    assert.equal(calls.length, 1);
    assert.deepEqual(calls[0].body, { reason: "customer found a regression", if_version: 3 });
    assert.equal(reopened.status, "todo");
    assert.equal(board.tasks[0].status, "todo");
    assert.equal(board.tasks[0].delivery_round, 2);
    assert.equal(toasts.value.at(-1).kind, "success");
    assert.match(toasts.value.at(-1).text, /TD-1/);
  });

  it("surfaces a refusal by code and leaves the card terminal", async () => {
    const { board, reopenTask } = await freshBoard();
    seedTask(board, { status: "done" });
    installFetch({
      "POST /api/v1/tasks/TD-1/reopen": () => failure(409, "INVALID_TRANSITION", "not terminal"),
    });

    await assert.rejects(() => reopenTask(board.tasks[0], "why not"));
    assert.equal(board.tasks[0].status, "done");
    assert.equal(toasts.value.at(-1).kind, "danger");
  });
});

/* ------------------------------------------------ intake (R18, 0007) */

describe("web/board — a submitted description", () => {
  const request = (status, over = {}) => ({
    id: "r-1",
    project_id: "proj",
    text: "make the board honest",
    status,
    created_refs: [],
    last_error: null,
    ...over,
  });

  it("posts the request and claims the receipt", async () => {
    const { createIntake } = await freshBoard();
    const calls = installFetch({ "POST /api/v1/intake": () => ok({ request: request("pending") }) });

    const created = await createIntake({ project_id: "proj", text: "make the board honest", idem: "k-1" });

    assert.equal(created.id, "r-1");
    assert.equal(calls.length, 1);
    assert.deepEqual(calls[0].body, { project_id: "proj", text: "make the board honest", idem: "k-1" });
    assert.equal(toasts.value.at(-1).kind, "success");
    assert.equal(toasts.value.at(-1).text, resolveText("en", "toast.intakeAccepted"));
  });

  it("re-reads the request on its terminal event and reports the refs", async () => {
    const { startEvents, createIntake } = await freshBoard();
    const calls = installFetch({
      "POST /api/v1/intake": () => ok({ request: request("pending") }),
      "GET /api/v1/intake/r-1": () =>
        ok({ request: request("consumed", { created_refs: ["TP-1", "TP-2"] }) }),
    });

    startEvents();
    await createIntake({ project_id: "proj", text: "make the board honest", idem: "k-1" });
    FakeEventSource.instances.at(-1).emit(31, {
      event: "intake_consumed",
      task_id: null,
      changes: { intake_id: "r-1", refs: ["TP-1", "TP-2"] },
    });
    // The handler re-reads through `void announceIntake(...)`; let it settle.
    await settle();
    await settle();

    assert.deepEqual(
      calls.map((call) => `${call.method} ${call.url}`),
      ["POST /api/v1/intake", "GET /api/v1/intake/r-1"],
      "the event is a signal; the refs come from the re-read",
    );
    assert.equal(toasts.value.at(-1).kind, "success");
    assert.equal(toasts.value.at(-1).text, `${resolveText("en", "toast.intakeConsumed")} TP-1, TP-2`);
  });

  it("reports a refusal with the lane's reason", async () => {
    const { startEvents, createIntake } = await freshBoard();
    installFetch({
      "POST /api/v1/intake": () => ok({ request: request("pending") }),
      "GET /api/v1/intake/r-1": () =>
        ok({ request: request("failed", { last_error: "not a task the team can file" }) }),
    });

    startEvents();
    await createIntake({ project_id: "proj", text: "make the board honest", idem: "k-1" });
    FakeEventSource.instances.at(-1).emit(32, {
      event: "intake_failed",
      task_id: null,
      changes: { intake_id: "r-1" },
    });
    await settle();
    await settle();

    assert.equal(toasts.value.at(-1).kind, "danger");
    assert.equal(
      toasts.value.at(-1).text,
      `${resolveText("en", "toast.intakeFailed")} not a task the team can file`,
    );
  });

  it("ignores a terminal event for a request this page did not submit", async () => {
    const { startEvents } = await freshBoard();
    const calls = installFetch({ "*": () => ok({}) });

    startEvents();
    FakeEventSource.instances.at(-1).emit(33, {
      event: "intake_consumed",
      task_id: null,
      changes: { intake_id: "r-other" },
    });
    await settle();

    assert.deepEqual(calls, [], "a page that never waited for a request stays quiet");
    assert.deepEqual(toasts.value, []);
  });
});

/* ------------------------------------------- 409 rollback + conflict panel */

describe("web/board — 409 rollback and the conflict panel", () => {
  it("rolls the card back and raises the panel on VERSION_CONFLICT", async () => {
    const { board, moveTask } = await freshBoard();
    seedTask(board);
    installFetch({ "POST /api/v1/tasks/TD-1/move": () => conflict({ currentVersion: 5, expectedVersion: 3 }) });

    await assert.rejects(() => moveTask(board.tasks[0], "done"), (err) => {
      assert.ok(err instanceof ApiError);
      assert.equal(err.isVersionConflict, true);
      return true;
    });

    assert.equal(board.tasks[0].status, "todo"); // reverted, visibly
    // T-20261014-152924 ④ — the panel carries the two versions and the ref. It
    // used to also carry the wire's `message`; a reader gets the board's own
    // sentence instead (`conflict.hint`), so the server's prose is not copied
    // into component state at all.
    assert.deepEqual(board.conflict, {
      identifier: "TD-1",
      expectedVersion: 3,
      currentVersion: 5,
    });
  });

  it("the rollback leaves the local version untouched — nothing is silently overwritten", async () => {
    const { board, moveTask } = await freshBoard();
    seedTask(board, { version: 3 });
    installFetch({ "POST /api/v1/tasks/TD-1/move": () => conflict({ currentVersion: 5, expectedVersion: 3 }) });
    await assert.rejects(() => moveTask(board.tasks[0], "done"));

    // The server's newer row (v5) was NOT adopted, and the local row was NOT bumped.
    assert.equal(board.tasks[0].version, 3);
    assert.equal(board.tasks[0].status, "todo");
    assert.equal(board.revision, 0);
  });

  it("never auto-retries with a bumped version — exactly one write is attempted", async () => {
    const { board, moveTask } = await freshBoard();
    seedTask(board);
    const calls = installFetch({ "POST /api/v1/tasks/TD-1/move": () => conflict({ currentVersion: 5, expectedVersion: 3 }) });
    await assert.rejects(() => moveTask(board.tasks[0], "done"));

    assert.equal(calls.length, 1);
    assert.deepEqual(calls[0].body, { to: "done", if_version: 3 }); // original, not the server's 5
  });

  it("raises a sticky conflict toast that survives the toast lifetime", async () => {
    const { board, moveTask } = await freshBoard();
    seedTask(board);
    installFetch({ "POST /api/v1/tasks/TD-1/move": () => conflict() });
    await assert.rejects(() => moveTask(board.tasks[0], "done"));

    assert.equal(toasts.value.length, 1);
    assert.equal(toasts.value[0].kind, "danger");
    mock.timers.tick(60_000);
    assert.equal(toasts.value.length, 1, "a conflict toast is never auto-dismissed");
    assert.ok(board.conflict, "and the panel stays up");
  });

  it("falls back to the base version when the server omits conflict details", async () => {
    const { board, moveTask } = await freshBoard();
    seedTask(board);
    installFetch({ "POST /api/v1/tasks/TD-1/move": () => failure(409, "VERSION_CONFLICT", "stale") });
    await assert.rejects(() => moveTask(board.tasks[0], "done"));

    assert.equal(board.conflict.expectedVersion, 3);
    assert.equal(board.conflict.currentVersion, null);
  });

  it("reloadConflict clears the panel and re-reads the task — the only offered recovery", async () => {
    const { board, reloadConflict } = await freshBoard();
    seedTask(board);
    board.conflict = { identifier: "TD-1", expectedVersion: 3, currentVersion: 5 };
    installFetch({
      "GET /api/v1/tasks/TD-1": () => ok({ task: { id: "td_1", identifier: "TD-1", status: "in_progress", version: 5 } }),
    });

    await reloadConflict();
    assert.equal(board.conflict, null);
    assert.equal(board.tasks[0].version, 5);
    assert.equal(board.tasks[0].status, "in_progress");
  });

  it("reloadConflict with no panel open is a no-op (no request)", async () => {
    const { board, reloadConflict } = await freshBoard();
    seedTask(board);
    const calls = installFetch({});
    await reloadConflict();
    assert.equal(board.conflict, null);
    assert.equal(calls.length, 0);
  });

  it("a recovery move after a reload succeeds and clears the panel", async () => {
    const { board, reloadConflict, moveTask } = await freshBoard();
    seedTask(board);
    board.conflict = { identifier: "TD-1", expectedVersion: 3, currentVersion: 5 };
    installFetch({
      "GET /api/v1/tasks/TD-1": () => ok({ task: { id: "td_1", identifier: "TD-1", status: "todo", version: 5 } }),
      "POST /api/v1/tasks/TD-1/move": () => ok({ task: { id: "td_1", identifier: "TD-1", status: "done", version: 6 } }),
    });
    await reloadConflict();
    await moveTask(board.tasks[0], "done");
    assert.equal(board.conflict, null);
    assert.equal(board.tasks[0].version, 6);
  });
});

/* ------------------------------------------------------ other move errors */

describe("web/board — move failures other than a conflict", () => {
  it("REPORT_REQUIRED rolls back and explains the gate, without a conflict panel", async () => {
    const { board, moveTask } = await freshBoard();
    seedTask(board);
    installFetch({ "POST /api/v1/tasks/TD-1/move": () => failure(422, "REPORT_REQUIRED", "a report is required") });
    await assert.rejects(() => moveTask(board.tasks[0], "in_review"));

    assert.equal(board.tasks[0].status, "todo");
    assert.equal(board.conflict, null);
    assert.match(toasts.value.at(-1).text, /TD-1/);
    assert.equal(toasts.value.at(-1).kind, "danger");
  });

  it("INVALID_TRANSITION and TERMINAL_STATE roll back to the move-failed toast", async () => {
    for (const code of ["INVALID_TRANSITION", "TERMINAL_STATE"]) {
      const { board, moveTask } = await freshBoard();
      seedTask(board);
      toasts.value = [];
      installFetch({ "POST /api/v1/tasks/TD-1/move": () => failure(422, code) });
      await assert.rejects(() => moveTask(board.tasks[0], "done"));
      assert.equal(board.tasks[0].status, "todo");
      assert.equal(board.conflict, null);
      assert.equal(toasts.value.length, 1);
      assert.equal(toasts.value[0].kind, "danger");
    }
  });

  it("an unmapped code falls back to the generic sentence, never to the wire's message", async () => {
    const { board, moveTask } = await freshBoard();
    seedTask(board);
    const wire = "CHECK constraint failed: claimed_by IS NULL OR status <> 'backlog'";
    installFetch({ "POST /api/v1/tasks/TD-1/move": () => failure(500, "INTERNAL", wire) });
    await assert.rejects(() => moveTask(board.tasks[0], "done"));
    assert.equal(board.tasks[0].status, "todo");
    const text = toasts.value.at(-1).text;
    assert.equal(text, GENERIC_ERROR_SENTENCE);
    assert.equal(text.includes("constraint"), false, "the storage engine's words are not shown");
    assert.equal(text.includes(wire), false);
  });

  it("renders a known code as the board's own sentence, in the active language", async () => {
    const { board, moveTask } = await freshBoard();
    seedTask(board);
    installFetch({ "POST /api/v1/tasks/TD-1/move": () => failure(409, "not_assignee", "task is assigned to somebody else") });
    await assert.rejects(() => moveTask(board.tasks[0], "done"));
    assert.equal(toasts.value.at(-1).text, errorText("en", { code: "not_assignee" }, ["TD-1"]));
    // ...and the sentence is bilingual: the same code in zh is the zh string,
    // which is the half a reader of the board actually needs.
    assert.equal(errorText("zh", { code: "not_assignee" }, ["TD-1"]), `TD-1 已指派给他人。`);
  });
});

/* ------------------------------------------------------------ move guards */

describe("web/board — move guards", () => {
  it("a move to the current status is a no-op with no request", async () => {
    const { board, moveTask } = await freshBoard();
    seedTask(board, { status: "todo" });
    const calls = installFetch({});
    assert.equal(await moveTask(board.tasks[0], "todo"), undefined);
    assert.equal(calls.length, 0);
    assert.equal(board.tasks[0].status, "todo");
  });

  it("a target that is not one of the seven statuses is refused", async () => {
    const { board, moveTask } = await freshBoard();
    seedTask(board);
    const calls = installFetch({});
    await moveTask(board.tasks[0], "archived");
    assert.equal(calls.length, 0);
    assert.equal(board.tasks[0].status, "todo");
  });

  it("a move while the board is loading is refused, then allowed once loaded", async () => {
    const { board, moveTask } = await freshBoard();
    seedTask(board);
    const calls = installFetch({ "POST /api/v1/tasks/TD-1/move": () => ok({ task: { id: "td_1", identifier: "TD-1", status: "done", version: 4 } }) });

    board.loading = true;
    await moveTask(board.tasks[0], "done");
    assert.equal(calls.length, 0);
    assert.equal(board.tasks[0].status, "todo");

    board.loading = false;
    await moveTask(board.tasks[0], "done");
    assert.equal(calls.length, 1);
    assert.equal(board.tasks[0].status, "done");
  });
});

describe("web/board — the human-facing move table", () => {
  // The board offers only what a person drives: release between `backlog` and
  // `todo`, abandon from either, and close/rework a delivered card. Everything
  // else belongs to the claim/loop, which writes through the CLI. The domain
  // whitelist stays wider; this table is its human subset.
  const EXPECTED = {
    backlog: ["todo", "canceled"],
    todo: ["backlog", "canceled"],
    // TP-0125 — a person releases a claimed card, and a delivered one can be
    // canceled in one move. Delivery itself stays a `taskctl` act.
    in_progress: ["canceled", "todo", "backlog"],
    awaiting: [],
    in_review: ["done", "in_progress", "canceled"],
    // TP-0127 — a blocked card has an exit on the board: release, unqueue, or
    // abandon. The work-cycle targets (`in_progress`, `in_review`) stay
    // CLI/loop-only, exactly as they were for a `todo` card.
    blocked: ["todo", "backlog", "canceled"],
    done: [],
    canceled: [],
  };

  it("offers exactly the human-facing subset, one row per status", async () => {
    const { allowedTargets, UI_TRANSITIONS } = await freshBoard();
    assert.deepEqual(Object.keys(UI_TRANSITIONS).sort(), Object.keys(EXPECTED).sort());
    for (const [from, targets] of Object.entries(EXPECTED)) {
      assert.deepEqual([...allowedTargets(from)], targets, `${from} targets`);
    }
  });

  it("keeps the audited reopen off the generic table", async () => {
    const { allowedTargets } = await freshBoard();
    assert.deepEqual([...allowedTargets("done")], []);
    assert.deepEqual([...allowedTargets("canceled")], []);
  });

  it("never offers an edge the domain refuses", async () => {
    const { UI_TRANSITIONS } = await freshBoard();
    for (const [from, targets] of Object.entries(UI_TRANSITIONS)) {
      for (const to of targets) {
        assert.ok(canTransition(from, to, null, null), `${from} → ${to} must be domain-legal`);
      }
    }
  });

  it("never offers delivery from in_progress — that is taskctl-only (TP-0125)", async () => {
    const { allowedTargets } = await freshBoard();
    assert.equal(allowedTargets("in_progress").includes("in_review"), false);
    assert.equal(allowedTargets("in_progress").includes("done"), false);
    // The domain has the `off` direct-done edge; the board must not surface it.
    assert.equal(canTransition("in_progress", "done", null, "off"), true, "the domain keeps the edge");
  });

  it("gives a blocked card three exits and no work-cycle entry (TP-0127)", async () => {
    const { allowedTargets } = await freshBoard();
    assert.deepEqual([...allowedTargets("blocked")], ["todo", "backlog", "canceled"]);
    // The domain allows `in_progress` / `in_review`; those are the loop's
    // unblock/repair moves, not a person's.
    assert.equal(canTransition("blocked", "in_progress"), true, "the domain keeps the repair edges");
    assert.equal(canTransition("blocked", "in_review"), true);
  });
});

/* ------------------------------------------- events → store (global_revision) */

describe("web/board — the live stream drives the revision", () => {
  it("a task-scoped event refreshes just that task and raises the revision", async () => {
    const { board, startEvents } = await freshBoard();
    seedTask(board);
    const calls = installFetch({
      "GET /api/v1/tasks": () =>
        ok({ tasks: [{ id: "td_1", identifier: "TD-1", status: "todo", version: 9 }] }),
    });

    startEvents();
    FakeEventSource.instances.at(-1).emit(12, { event: "task_updated", task_id: "td_1" });
    mock.timers.tick(100);
    await settle();

    assert.equal(board.revision, 12);
    assert.equal(board.tasks[0].version, 9);
    // Incremental: one summary read, no full board reload and no item read —
    // the row the board draws is the summary shape.
    assert.equal(calls.length, 1);
    assert.match(calls[0].url, /^\/api\/v1\/tasks\?identifier=TD-1(&|$)/);
    assert.match(calls[0].url, /[?&]limit=1(&|$)/);
  });

  it("re-reads a card's original when its review card changes (TP-0242)", async () => {
    const { board, startEvents } = await freshBoard();
    // `acceptance_ready` is derived from the card's own review cards, so a
    // change on the review end moves the original's field. The old client
    // derivation saw this for free in `board.tasks`; the board-derived field
    // needs the original re-read.
    board.tasks = [
      { id: "td_1", identifier: "TD-1", status: "in_review", version: 3, title: "delivered", labels: [], review_of_id: null, parent_id: null, acceptance_ready: false },
      { id: "td_r", identifier: "TD-R1", status: "in_review", version: 2, title: "review", labels: [], review_of_id: "td_1", parent_id: null, acceptance_mode: "off", acceptance_ready: false },
    ];
    const calls = installFetch({
      "GET /api/v1/tasks": (call) => {
        const identifier = new URL(call.url, "http://board").searchParams.get("identifier");
        if (identifier === "TD-1") {
          return ok({ tasks: [{ id: "td_1", identifier: "TD-1", status: "in_review", version: 4, acceptance_ready: true }] });
        }
        return ok({ tasks: [{ id: "td_r", identifier: "TD-R1", status: "done", version: 3, review_of_id: "td_1", acceptance_ready: false }] });
      },
    });

    startEvents();
    FakeEventSource.instances.at(-1).emit(17, { event: "task_moved", task_id: "td_r" });
    mock.timers.tick(100);
    await settle();

    assert.equal(calls.length, 2, "one summary row per affected card");
    assert.ok(calls.every((call) => call.url.startsWith("/api/v1/tasks?identifier=")));
    assert.equal(board.tasks.find((task) => task.id === "td_1").acceptance_ready, true);
  });

  it("re-reads a card's parent when a child changes", async () => {
    const { board, startEvents } = await freshBoard();
    board.tasks = [
      { id: "td_p", identifier: "TD-P", status: "in_review", version: 3, title: "container", labels: [], review_of_id: null, parent_id: null, acceptance_ready: false },
      { id: "td_c", identifier: "TD-C", status: "in_progress", version: 2, title: "child", labels: [], review_of_id: null, parent_id: "td_p", acceptance_ready: false },
    ];
    const calls = installFetch({
      "GET /api/v1/tasks": (call) => {
        const identifier = new URL(call.url, "http://board").searchParams.get("identifier");
        if (identifier === "TD-P") {
          return ok({ tasks: [{ id: "td_p", identifier: "TD-P", status: "in_review", version: 4, acceptance_ready: true }] });
        }
        return ok({ tasks: [{ id: "td_c", identifier: "TD-C", status: "done", version: 3, parent_id: "td_p", acceptance_ready: false }] });
      },
    });

    startEvents();
    FakeEventSource.instances.at(-1).emit(18, { event: "task_moved", task_id: "td_c" });
    mock.timers.tick(100);
    await settle();

    assert.equal(calls.length, 2, "one summary row per affected card");
    assert.ok(calls.every((call) => call.url.startsWith("/api/v1/tasks?identifier=")));
    assert.equal(board.tasks.find((task) => task.id === "td_p").acceptance_ready, true);
  });

  it("a project-level event reloads projects and tasks (a full refresh)", async () => {
    const { board, startEvents } = await freshBoard();
    board.currentProjectId = "p1"; // a board that already has a project selected
    const calls = installFetch({
      "GET /api/v1/projects": () => ok({ projects: [{ id: "p1", name: "Proj" }], order_debug: [{ id: "p1", score: 7, rank: 1 }] }),
      "GET /api/v1/tasks": () => ok({ tasks: [{ id: "td_9", identifier: "TD-9", status: "todo", version: 1 }] }),
      "GET /api/v1/actors": () => ok({ entries: [] }),
      "GET /api/v1/labels": () => ok({ labels: [] }),
    });

    startEvents();
    FakeEventSource.instances.at(-1).emit(13, { event: "project_updated", task_id: null });
    mock.timers.tick(250);
    await settle();

    assert.equal(board.revision, 13);
    assert.ok(calls.some((c) => c.url.startsWith("/api/v1/projects")));
    assert.ok(calls.some((c) => c.url.startsWith("/api/v1/tasks?project_id=p1")));
    assert.equal(board.tasks[0].identifier, "TD-9");
  });

  it("a project-level event on a board with no project selected fetches no task list", async () => {
    const { board, startEvents } = await freshBoard();
    const calls = installFetch({
      "GET /api/v1/projects": () => ok({ projects: [] }),
      "GET /api/v1/actors": () => ok({ entries: [] }),
      "GET /api/v1/labels": () => ok({ labels: [] }),
    });

    startEvents();
    FakeEventSource.instances.at(-1).emit(9, { event: "schema", task_id: null });
    mock.timers.tick(250);
    await settle();
    // `loadTasks` short-circuits without a project id — the tasks request never fires.
    assert.ok(!calls.some((c) => c.url.startsWith("/api/v1/tasks?")));
    assert.equal(board.revision, 9);
  });

  it("the revision is a max — a stale replay never lowers it", async () => {
    const { board, startEvents } = await freshBoard();
    seedTask(board);
    installFetch({
      "GET /api/v1/tasks": () =>
        ok({ tasks: [{ id: "td_1", identifier: "TD-1", status: "todo", version: 4 }] }),
    });
    board.revision = 20;

    startEvents();
    FakeEventSource.instances.at(-1).emit(7, { event: "task_updated", task_id: "td_1" });
    mock.timers.tick(100);
    await settle();
    assert.equal(board.revision, 20);
  });

  it("an incoming event does not clear an open conflict panel", async () => {
    const { board, startEvents } = await freshBoard();
    seedTask(board);
    installFetch({
      "GET /api/v1/tasks": () =>
        ok({ tasks: [{ id: "td_1", identifier: "TD-1", status: "done", version: 9 }] }),
    });
    board.conflict = { identifier: "TD-1", expectedVersion: 3, currentVersion: 5 };

    startEvents();
    FakeEventSource.instances.at(-1).emit(21, { event: "task_updated", task_id: "td_1" });
    mock.timers.tick(100);
    await settle();
    assert.ok(board.conflict, "a live event must not dismiss the conflict panel");
  });

  it("refreshes the open task's comments when that task changes", async () => {
    const { board, startEvents } = await freshBoard();
    seedTask(board);
    board.detail = { task: { id: "td_1", identifier: "TD-1" }, comments: [] };
    const calls = installFetch({
      "GET /api/v1/tasks/TD-1/comments": () => ok({ comments: [{ id: "c1", body: "hi" }] }),
      "GET /api/v1/tasks/TD-1/activities": () => ok({ activities: [] }),
    });

    startEvents();
    FakeEventSource.instances.at(-1).emit(14, { event: "comment_added", task_id: "td_1" });
    mock.timers.tick(100);
    await settle();
    assert.equal(board.detail.comments.length, 1);
    // The live re-read keeps the drawer's newest-first contract.
    assert.match(
      calls.find((call) => call.url.includes("/activities")).url,
      /[?&]order=desc(&|$)/,
      "the refresh activity read asks for descending order",
    );
    assert.match(
      calls.find((call) => call.url.includes("/comments")).url,
      /[?&]order=desc(&|$)/,
      "the refresh comment read asks for descending order too",
    );
  });

  it("invalidates and re-reads a waiting payload when the card's question can change", async () => {
    const { board, startEvents } = await freshBoard();
    // TP-0661 — the queue's reading is the inbox desk's, so the seed lands there.
    board.inboxTasks = [{ id: "td_1", identifier: "TD-1", status: "awaiting", version: 1, title: "waiting", labels: [] }];
    board.waitingPayload = { td_1: { body: "old question" } };
    const calls = installFetch({
      "GET /api/v1/tasks/TD-1/comments": () => ok({ comments: [{ id: "c1", body: "new question", author_kind: "human" }] }),
    });

    startEvents();
    FakeEventSource.instances.at(-1).emit(15, { event: "comment_added", task_id: "td_1" });
    await settle();

    assert.equal(calls.filter((call) => call.url.includes("/comments")).length, 1, "one re-read, not none");
    assert.equal(board.waitingPayload.td_1.body, "new question");
  });

  it("removes an archived card from the board", async () => {
    const { board, startEvents } = await freshBoard();
    seedTask(board);
    // An archived card is absent from the collection; the empty summary read is
    // the signal that it left the board.
    installFetch({ "GET /api/v1/tasks": () => ok({ tasks: [] }) });

    startEvents();
    FakeEventSource.instances.at(-1).emit(16, { event: "task_archived", task_id: "td_1" });
    mock.timers.tick(100);
    await settle();

    assert.deepEqual(board.tasks, [], "an archived card is not a board card");
  });

  it("refreshes an open drawer's relations when a relation changes", async () => {
    const { board, startEvents } = await freshBoard();
    seedTask(board);
    board.detail = {
      task: { id: "td_1", identifier: "TD-1" },
      relations: { parent_chain: [] },
      activities: [],
    };
    installFetch({
      "GET /api/v1/tasks/TD-1/relations": () => ok({ parent_chain: ["TD-2"] }),
      "GET /api/v1/tasks/TD-1/activities": () => ok({ activities: [] }),
    });

    startEvents();
    FakeEventSource.instances.at(-1).emit(17, {
      event: "relation_added",
      task_id: "td_1",
      changes: { source: "td_2", target: "td_1" },
    });
    mock.timers.tick(100);
    await settle();

    assert.deepEqual(board.detail.relations.parent_chain, ["TD-2"]);
  });

  it("feeds the open drawer from the card refresh instead of a second task read", async () => {
    const { board, startEvents } = await freshBoard();
    seedTask(board);
    board.detail = { task: { id: "td_1", identifier: "TD-1", version: 1 }, activities: [] };
    const calls = installFetch({
      "GET /api/v1/tasks/td_1": () =>
        ok({ task: { id: "td_1", identifier: "TD-1", version: 2, title: "renamed" } }),
      "GET /api/v1/tasks/TD-1/activities": () => ok({ activities: [] }),
    });

    startEvents();
    FakeEventSource.instances.at(-1).emit(18, {
      event: "task_updated",
      task_id: "td_1",
      changes: { fields: ["title"] },
    });
    mock.timers.tick(100);
    await settle();

    assert.equal(board.detail.task.version, 2, "the drawer sees the refreshed row");
    assert.equal(
      calls.filter((call) => call.url.startsWith("/api/v1/tasks/td_1")).length,
      1,
      "one item read for the event",
    );
    // The drawer keeps its 200-row trail, and so does the event refresh.
    assert.match(
      calls.find((call) => call.url.startsWith("/api/v1/tasks/td_1")).url,
      /[?&]comment_limit=200(&|$)/,
    );
    assert.equal(
      calls.some((call) => call.url === "/api/v1/tasks/TD-1"),
      false,
      "the drawer does not reread the same task",
    );
  });

  it("seeds the first stream from /meta.revision instead of replaying from zero", async () => {
    const { board, initBoard } = await freshBoard();
    installFetch({
      "GET /meta": () => ok({ revision: 42 }),
      "GET /api/v1/projects": () => ok({ projects: [{ id: "p1", name: "P" }] }),
      "GET /api/v1/tasks": () => ok({ tasks: [] }),
      "GET /api/v1/actors": () => ok({ entries: [] }),
      "GET /api/v1/labels": () => ok({ labels: [] }),
    });

    await initBoard();
    await settle();

    assert.equal(board.revision, 42);
    assert.equal(FakeEventSource.instances.at(-1).url, "/api/v1/events?after=42");
  });

  it("surfaces the connection status on the board", async () => {
    const { board, startEvents } = await freshBoard();
    installFetch({});
    startEvents();
    const socket = FakeEventSource.instances.at(-1);
    socket.open();
    assert.equal(board.connection, "open");
    socket.fail();
    assert.equal(board.connection, "connecting");
  });

  it("startEvents is idempotent — one socket, not a new one per call", async () => {
    const { startEvents } = await freshBoard();
    installFetch({});
    const first = startEvents();
    const second = startEvents();
    assert.equal(first, second);
    assert.equal(FakeEventSource.instances.length, 1);
  });

  it("resync without a client opens the stream and pushes no toast", async () => {
    const { board, resync } = await freshBoard();
    installFetch({});
    resync();
    assert.equal(FakeEventSource.instances.length, 1);
    assert.equal(toasts.value.length, 0);
    assert.equal(board.connection, "connecting");
  });

  it("resync with a client reconnects from the cursor and confirms with a toast", async () => {
    const { resync, startEvents } = await freshBoard();
    installFetch({ "GET /api/v1/tasks/td_1": () => ok({ task: { id: "td_1", identifier: "TD-1", status: "todo", version: 2 } }) });
    startEvents();
    const first = FakeEventSource.instances.at(-1);
    first.emit(8, { event: "task_updated", task_id: "td_1" });
    mock.timers.tick(100);
    await settle();

    resync();
    const second = FakeEventSource.instances.at(-1);
    assert.equal(first.closed, true);
    assert.equal(second.url, "/api/v1/events?after=8");
    assert.equal(toasts.value.at(-1).kind, "info");
    assert.equal(toasts.value.at(-1).text, "Board resynced");
  });
});

/* -------------------------------------------------------------------- loads */

describe("web/board — loads", () => {
  it("loadTasks with no current project clears the list and issues no request", async () => {
    const { board, loadTasks } = await freshBoard();
    board.currentProjectId = null;
    board.tasks = [{ id: "old" }];
    const calls = installFetch({});
    await loadTasks();
    assert.deepEqual(board.tasks, []);
    assert.equal(calls.length, 0);
  });

  it("loadProjects adopts the first project when the current one disappears, and keys orderDebug by id", async () => {
    const { board, loadProjects } = await freshBoard();
    board.currentProjectId = "gone";
    installFetch({
      "GET /api/v1/projects": () =>
        ok({ projects: [{ id: "p1", name: "A" }, { id: "p2", name: "B" }], order_debug: [{ id: "p2", score: 3, rank: 1 }] }),
    });
    await loadProjects();
    assert.equal(board.currentProjectId, "p1");
    assert.equal(board.orderDebug.p2.score, 3);
  });

  it("loadProjects keeps the current project when it is still present", async () => {
    const { board, loadProjects } = await freshBoard();
    board.currentProjectId = "p2";
    installFetch({ "GET /api/v1/projects": () => ok({ projects: [{ id: "p1", name: "A" }, { id: "p2", name: "B" }] }) });
    await loadProjects();
    assert.equal(board.currentProjectId, "p2");
  });

  it("loadProjects loads all lifecycle tiers and partitions visibleProjects vs archivedProjects (TP-0852)", async () => {
    const { board, visibleProjects, archivedProjects, loadProjects } = await freshBoard();
    const calls = installFetch({
      "GET /api/v1/projects": () =>
        ok({
          projects: [
            { id: "p1", name: "Active", status: "active", archived_at: null },
            { id: "p2", name: "Paused", status: "paused", archived_at: null },
            { id: "p3", name: "Archived", status: "archived", archived_at: "2026-11-11T13:22:46.549Z" },
          ],
        }),
    });
    await loadProjects();
    assert.deepEqual(
      board.projects.map((project) => project.id),
      ["p1", "p2", "p3"],
      "full list is retained for archived browsing and label resolution",
    );
    assert.deepEqual(
      visibleProjects.value.map((project) => project.id),
      ["p1", "p2"],
      "visibleProjects excludes archived rows (Sidebar, CreateTaskModal, WaitingView)",
    );
    assert.deepEqual(
      archivedProjects.value.map((project) => project.id),
      ["p3"],
      "archivedProjects holds archived rows for the TopBar dropdown bottom group",
    );
    assert.equal(board.currentProjectId, "p1", "default selection prefers active");
    assert.match(calls[0].url, /include_archived=1/);
  });

  it("loadProjects defaults to active > paused > archived and keeps an explicitly viewed archived project", async () => {
    const { board, currentProjectStatus, currentProjectActive, loadProjects } = await freshBoard();
    installFetch({
      "GET /api/v1/projects": () =>
        ok({
          projects: [
            { id: "p_arc", name: "Arch", status: "archived", archived_at: "2026-11-11T13:22:46.549Z" },
            { id: "p_pau", name: "Pause", status: "paused", archived_at: null },
          ],
        }),
    });
    await loadProjects();
    assert.equal(board.currentProjectId, "p_pau", "paused beats archived when no active project exists");
    assert.equal(currentProjectStatus.value, "paused");
    assert.equal(currentProjectActive.value, false);

    // Viewing an archived project stays on it so the user can inspect or unarchive it.
    board.currentProjectId = "p_arc";
    await loadProjects();
    assert.equal(board.currentProjectId, "p_arc");
    assert.equal(currentProjectStatus.value, "archived");
    assert.equal(currentProjectActive.value, false);
  });

  it("updateProjectStatus patches the project, reloads server order, and toasts (TP-0852)", async () => {
    const { board, currentProjectStatus, currentProjectActive, updateProjectStatus } = await freshBoard();
    board.projects = [
      { id: "p1", name: "Demo", status: "active", archived_at: null },
    ];
    board.currentProjectId = "p1";
    const calls = installFetch({
      "PATCH /api/v1/projects/p1": (call) =>
        ok({ project: { id: "p1", name: "Demo", status: call.body.status, archived_at: null } }),
      "GET /api/v1/projects": () =>
        ok({ projects: [{ id: "p1", name: "Demo", status: "paused", archived_at: null }] }),
    });
    const updated = await updateProjectStatus("p1", "paused");
    assert.equal(updated.status, "paused");
    assert.equal(calls[0].method, "PATCH");
    assert.deepEqual(calls[0].body, { status: "paused" });
    assert.equal(currentProjectStatus.value, "paused");
    assert.equal(currentProjectActive.value, false);
    assert.equal(toasts.value.at(-1).kind, "success");
  });

  it("stale in-flight loadProjects cannot overwrite a newer updateProjectStatus (TP-0852)", async () => {
    const { board, currentProjectStatus, loadProjects, updateProjectStatus } = await freshBoard();
    board.projects = [
      { id: "p1", name: "Demo", status: "paused", archived_at: null },
    ];
    board.currentProjectId = "p1";

    let releaseStaleLoad;
    let getCount = 0;
    installFetch({
      "GET /api/v1/projects": () => {
        getCount += 1;
        if (getCount === 1) {
          return new Promise((resolve) => {
            releaseStaleLoad = () =>
              resolve(ok({ projects: [{ id: "p1", name: "Demo", status: "paused", archived_at: null }] }));
          });
        }
        return ok({
          projects: [{ id: "p1", name: "Demo", status: "archived", archived_at: "2026-12-21T00:00:00.000Z" }],
        });
      },
      "PATCH /api/v1/projects/p1": () =>
        ok({
          project: { id: "p1", name: "Demo", status: "archived", archived_at: "2026-12-21T00:00:00.000Z" },
        }),
    });

    const staleRead = loadProjects();
    await updateProjectStatus("p1", "archived");
    assert.equal(currentProjectStatus.value, "archived");

    releaseStaleLoad();
    await staleRead;
    assert.equal(currentProjectStatus.value, "archived", "late pre-PATCH response must not revert status");
  });

  it("loadBoard records and rethrows a load failure, and clears the loading flag", async () => {
    const { board, loadBoard } = await freshBoard();
    installFetch({ "GET /api/v1/projects": () => failure(500, "INTERNAL", "boom") });
    await assert.rejects(() => loadBoard(), (err) => {
      assert.ok(err instanceof ApiError);
      assert.equal(err.code, "INTERNAL");
      return true;
    });
    assert.ok(board.error instanceof ApiError, "board.error carries the failure for the shell to render");
    assert.equal(board.error.code, "INTERNAL");
    assert.equal(board.loading, false);
  });

  it("refreshTask swallows a task that vanished mid-flight", async () => {
    const { board, refreshTask } = await freshBoard();
    seedTask(board, { version: 3 });
    installFetch({ "GET /api/v1/tasks/TD-1": () => failure(404, "NOT_FOUND", "gone") });
    await refreshTask("TD-1"); // resolves, does not throw
    assert.equal(board.tasks[0].version, 3);
  });

  /**
   * R10 ① / T-20261013-160505 — "no card is visible" and "this board is empty" are
   * two different statements, and only the second one may show the view's
   * no-results block. Before the fix the board view read the count alone, so
   * **every cold paint** announced "No tasks match your filters" — with a
   * Clear-filters button — until the cards arrived.
   */
  it("does not call a board empty before it has read one, and withdraws the reading on a project switch", async () => {
    const { board, boardEmpty, loadTasks, selectProject } = await freshBoard();
    board.currentProjectId = "p1";

    assert.equal(board.loaded, false, "nothing has been read");
    assert.equal(boardEmpty.value, false, "0 visible cards is not yet a finding");

    // A read that lands with nothing in it is the finding.
    const calls = installFetch({ "GET /api/v1/tasks": () => ok({ tasks: [], total: 0 }) });
    await loadTasks();
    await settle();
    assert.equal(columnCalls(calls).length, 7, "one first page per column");
    assert.equal(activeCalls(calls).filter((c) => queryOf(c.url).get("active") === null).length, 1, "plus the per-project active read");
    assert.equal(activeCalls(calls).filter((c) => queryOf(c.url).get("active") === "1").length, 1, "plus the inbox desk's board-wide read (TP-0661)");
    assert.equal(board.loaded, true);
    assert.equal(boardEmpty.value, true);

    // …and a switch to another project withdraws it until *that* project's read
    // lands: one project's reading never describes another.
    await selectProject("p2");
    assert.equal(board.loaded, true, "the second project's read landed too");
    assert.equal(boardEmpty.value, true, "it is empty because it was read, not because nothing was");

    // A failed read is not a reading: the error surface speaks, the board does not
    // claim emptiness on top of it.
    board.loaded = false;
    installFetch({ "GET /api/v1/tasks": () => failure(500, "INTERNAL", "boom") });
    await assert.rejects(() => loadTasks());
    assert.equal(board.loaded, false);
    assert.equal(boardEmpty.value, false);
  });
});

/* ------------------------------------------------ per-status column pages */

describe("web/board — per-status column pages", () => {
  const ids = (tasks) => tasks.map((task) => task.id);
  const statusCalls = (calls) => columnCalls(calls).map((call) => queryOf(call.url).getAll("status")[0]);

  /**
   * A `/tasks` route that behaves like the server's page: rows for one status,
   * `total` for the filtered set, `offset` sliced from that. The queue read
   * (limit=5000) answers empty unless `active` is given.
   */
  function serveColumns(totals, { active = null } = {}) {
    return installFetch({
      "GET /api/v1/tasks": (call) => {
        const params = queryOf(call.url);
        if (params.get("limit") === "5000") {
          return active === null ? ok({ tasks: [], total: 0 }) : active();
        }
        const status = params.getAll("status")[0];
        const total = totals[status] ?? 0;
        const offset = Number(params.get("offset") ?? 0) || 0;
        const rows = [];
        for (let index = offset; index < Math.min(total, offset + 100); index += 1) {
          rows.push({ id: `${status}-${index}`, status, project_id: "p1" });
        }
        return ok({ tasks: rows, total });
      },
    });
  }

  it("reads one 100-card page per column and records each column's true total", async () => {
    const { board, columnPages, columns, loadTasks } = await freshBoard();
    board.currentProjectId = "p1";
    const calls = serveColumns({ backlog: 3, todo: 7, in_progress: 1, in_review: 0, blocked: 0, done: 120, canceled: 5 });

    await loadTasks();
    await settle();

    assert.equal(columnCalls(calls).length, 7, "one first page per column");
    const firstPage = new Map(
      columnCalls(calls).map((call) => [queryOf(call.url).getAll("status")[0], queryOf(call.url)]),
    );
    for (const params of firstPage.values()) {
      assert.equal(params.get("board"), "1", "each column keeps the board's per-status order");
      assert.equal(params.get("offset"), "0");
      assert.equal(params.get("limit"), "100");
    }
    assert.deepEqual(
      firstPage.get("in_progress").getAll("status"),
      ["in_progress", "awaiting"],
      "the awaiting overlay is requested with the in_progress column",
    );
    assert.equal(board.taskTotal, 136, "the sum of the seven server totals");
    assert.equal(board.tasks.length, 116, "loaded pages only: 3 + 7 + 1 + 100 + 5");
    assert.equal(columnPages.todo.offset, 7);
    assert.equal(columnPages.done.total, 120);
    assert.equal(columnPages.done.offset, 100);
    assert.equal(columns.value.find((column) => column.status === "done").hasMore, true);
    assert.equal(columns.value.find((column) => column.status === "todo").hasMore, false);
    assert.equal(board.loaded, true);
    assert.equal(board.error, null);
  });

  it("applies every board filter to the column query", async () => {
    const { board, loadTasks } = await freshBoard();
    board.currentProjectId = "p1";
    board.filters.search = "  flaky  ";
    board.filters.priority = "high";
    board.filters.label = "Bug";
    board.filters.kind = "task";
    board.filters.assignee = "agent";
    const calls = serveColumns({ todo: 1 });

    await loadTasks();
    await settle();

    assert.equal(columnCalls(calls).length, 7);
    for (const call of columnCalls(calls)) {
      const params = queryOf(call.url);
      assert.equal(params.get("q"), "flaky");
      assert.equal(params.get("priority"), "high");
      assert.equal(params.get("label"), "Bug");
      assert.equal(params.get("kind"), "task");
      assert.equal(params.get("assignee_kind"), "agent");
    }
  });

  it("loads more of one column, at that column's cursor, without touching the others", async () => {
    const { board, columnPages, columns, loadMoreColumn, loadTasks } = await freshBoard();
    board.currentProjectId = "p1";
    const calls = serveColumns({ todo: 7, done: 120 });

    await loadTasks();
    await settle();
    const before = columnCalls(calls).length;

    await loadMoreColumn("done");
    await settle();

    const extra = columnCalls(calls).slice(before);
    assert.equal(extra.length, 1, "exactly one more request");
    assert.deepEqual(queryOf(extra[0].url).getAll("status"), ["done"], "only the scrolled column");
    assert.equal(queryOf(extra[0].url).get("offset"), "100");
    assert.equal(queryOf(extra[0].url).get("board"), "1");
    assert.equal(columnPages.done.offset, 120);
    assert.equal(columnPages.done.total, 120);
    assert.equal(columns.value.find((column) => column.status === "done").hasMore, false);
    assert.equal(board.tasks.filter((task) => task.status === "done").length, 120);
    assert.equal(columnPages.todo.offset, 7, "the other cursor did not move");
  });

  it("does not page a column whose reading no longer matches the filters", async () => {
    const { board, loadMoreColumn, loadTasks } = await freshBoard();
    board.currentProjectId = "p1";
    const calls = serveColumns({ todo: 250 });
    await loadTasks();
    await settle();
    const before = calls.length;

    // The filter change has not reached the server yet (the view debounces it);
    // paging now would pair the new query with the old offset.
    board.filters.search = "flaky";
    await loadMoreColumn("todo");

    assert.equal(calls.length, before, "no request until the new first page lands");
  });

  it("keeps the cards on screen and merges a filter re-read into them", async () => {
    const { board, loadTasks } = await freshBoard();
    board.currentProjectId = "p1";
    serveColumns({ todo: 2, done: 1 });
    await loadTasks();
    await settle();
    assert.equal(board.tasks.length, 3);

    board.filters.search = "flaky";
    const { release } = installDeferredTasks();
    const pending = loadTasks({ keep: true });
    assert.equal(board.loaded, true, "the reading stays on screen");
    assert.equal(board.tasks.length, 3, "no skeleton for a filter re-read");
    assert.equal(board.loading, true);

    release("p1", { tasks: [{ id: "fresh", status: "todo", project_id: "p1" }], total: 1 });
    await pending;
    assert.equal(board.loaded, true);
    assert.deepEqual(
      ids(board.tasks).sort(),
      ["done-0", "fresh", "todo-0", "todo-1"],
      "the page merges into the cards already read; the client filter decides what shows",
    );
    assert.equal(board.taskTotal, 7, "seven columns each answered total=1");
  });

  it("does not record a filter change made while the read was in flight as loaded", async () => {
    const { board, boardFilterKey, loadTasks } = await freshBoard();
    board.currentProjectId = "p1";
    const { release } = installDeferredTasks();

    const pending = loadTasks();
    board.filters.search = "changed-mid-flight";
    release("p1", { tasks: [], total: 0 });
    await pending;

    assert.notEqual(board.readKey, boardFilterKey(), "the pages were fetched under the old filters");
    assert.equal(board.loaded, true);
  });

  it("does not re-fetch a column whose page is exhausted", async () => {
    const { board, loadMoreColumn, loadTasks } = await freshBoard();
    board.currentProjectId = "p1";
    const calls = serveColumns({ todo: 3 });
    await loadTasks();
    await settle();
    const before = calls.length;

    await loadMoreColumn("todo");

    assert.equal(calls.length, before, "the offset already reached the total");
  });

  it("issues no request for a column the status filter excludes", async () => {
    const { board, columnPages, loadTasks } = await freshBoard();
    board.currentProjectId = "p1";
    board.filters.status = "todo";
    const calls = serveColumns({ todo: 5, done: 9 });

    await loadTasks();
    await settle();

    assert.deepEqual(statusCalls(calls), ["todo"], "one request, for the chosen stage");
    assert.equal(board.taskTotal, 5);
    assert.equal(columnPages.done.loaded, true, "the excluded column is read as empty");
    assert.equal(columnPages.done.total, 0);
  });

  it("short-circuits the priority=none display band without a column request", async () => {
    const { board, boardEmpty, loadTasks } = await freshBoard();
    board.currentProjectId = "p1";
    board.filters.priority = "none";
    const calls = serveColumns({ todo: 5 });

    await loadTasks();
    await settle();

    assert.equal(columnCalls(calls).length, 0);
    assert.equal(board.taskTotal, 0);
    assert.equal(board.loaded, true);
    assert.equal(boardEmpty.value, true);
  });

  it("reads the per-project non-terminal set (presence, rosters, the feed anchor) and flags a capped read", async () => {
    const { board, loadTasks } = await freshBoard();
    board.currentProjectId = "p1";
    const waiting = {
      id: "wait",
      identifier: "TD-9",
      status: "awaiting",
      awaiting_reason: "E1",
      project_id: "p1",
      labels: [],
    };
    const calls = serveColumns({}, { active: () => ok({ tasks: [waiting], total: 6000 }) });

    await loadTasks();
    await settle();

    const scoped = activeCalls(calls).filter((call) => queryOf(call.url).get("active") === null);
    assert.equal(scoped.length, 1, "one active read, never one per column");
    assert.match(
      queryOf(scoped[0].url).get("project_id"),
      /p1/,
      "the per-project read stays scoped to the current project",
    );
    assert.deepEqual(
      queryOf(scoped[0].url).getAll("status"),
      ["backlog", "todo", "in_progress", "in_review", "blocked", "awaiting"],
      "the active read's own scope is the non-terminal set",
    );
    assert.equal(board.activeLoaded, true);
    assert.equal(board.activeTotal, 6000);
    assert.equal(board.activeIncomplete, true, "a capped active read is stated, not hidden");
  });

  it("keeps the column reading when the queue read fails and states it may be incomplete", async () => {
    const { board, loadTasks } = await freshBoard();
    board.currentProjectId = "p1";
    serveColumns({ todo: 2 }, { active: () => failure(500, "INTERNAL", "boom") });

    await loadTasks();
    await settle();

    assert.equal(board.activeLoaded, false);
    assert.equal(board.activeIncomplete, true, "the shell's banner names the missing queue");
    assert.equal(board.error, null, "a queue failure is not a page-level failure");
    assert.deepEqual(ids(board.tasks), ["todo-0", "todo-1"]);
    assert.equal(board.loading, false);
  });

  it("falls back to the loaded rows when an older server sends no totals", async () => {
    const { board, columnPages, loadTasks } = await freshBoard();
    board.currentProjectId = "p1";
    installFetch({
      "GET /api/v1/tasks": (call) => {
        if (queryOf(call.url).get("limit") === "5000") return ok({ tasks: [] });
        const status = queryOf(call.url).getAll("status")[0];
        return ok({ tasks: status === "todo" ? [{ id: "a", status: "todo", project_id: "p1" }] : [] });
      },
    });

    await loadTasks();
    await settle();

    assert.equal(board.taskTotal, 1);
    assert.equal(columnPages.todo.total, 1);
    assert.equal(columnPages.todo.offset, 1);
    assert.equal(board.loaded, true);
  });

  it("resets the columns and the queue when the project is cleared", async () => {
    const { board, columnPages, loadTasks } = await freshBoard();
    board.currentProjectId = null;
    board.taskTotal = 9;
    board.activeTotal = 4;
    board.activeLoaded = true;
    board.activeIncomplete = true;
    columnPages.done.total = 7;
    columnPages.done.loaded = true;
    installFetch({});

    await loadTasks();

    assert.equal(board.taskTotal, 0);
    assert.equal(board.activeTotal, 0);
    assert.equal(board.activeLoaded, false);
    assert.equal(board.activeIncomplete, false);
    assert.equal(columnPages.done.total, 0);
    assert.equal(columnPages.done.loaded, false);
  });

  it("does not append a late column page to a project the board has already left", async () => {
    const { board, loadTasks } = await freshBoard();
    board.currentProjectId = "p1";
    const { calls, release } = installDeferredTasks();

    const pending = loadTasks();
    await settle();
    assert.equal(columnCalls(calls).length, 7, "seven pages are in flight");

    board.currentProjectId = "p2";
    release("p1", { tasks: [{ id: "a", status: "todo", project_id: "p1" }], total: 1 });
    await pending;

    assert.deepEqual(board.tasks, [], "the left project's page never repaints the board");
    assert.equal(board.taskTotal, 0);
    assert.equal(board.loaded, false);
  });
});

/* ------------------------------------------------------- loading the board */
/*
 * The skeleton screens read one signal: "the current project's read is in
 * flight". These cases pin the signal and the concurrency rules it needs to be
 * honest — a stale response from a project already left must never repaint the
 * new project or clear its loading flag.
 */
describe("web/board — the loading window", () => {
  it("reports projectLoading while a switched project's read is in flight", async () => {
    const { board, projectLoading, selectProject } = await freshBoard();
    board.currentProjectId = "p1";
    board.tasks = [{ id: "old", project_id: "p1" }];
    board.loaded = true;

    const resolvers = [];
    const calls = installFetch({
      "GET /api/v1/tasks": () => new Promise((resolve) => resolvers.push(resolve)),
    });

    const pending = selectProject("p2");
    assert.equal(board.currentProjectId, "p2");
    assert.equal(board.loaded, false, "the previous reading was withdrawn");
    assert.deepEqual(board.tasks, [], "the previous project's cards are gone at once");
    assert.equal(board.loading, true);
    assert.equal(projectLoading.value, true);
    assert.equal(columnCalls(calls).length, 7, "the skeleton covers all seven columns");
    for (const call of columnCalls(calls)) assert.match(call.url, /project_id=p2/);

    for (const resolve of resolvers) resolve(ok({ tasks: [{ id: "t2", project_id: "p2" }], total: 1 }));
    await pending;
    await settle();
    assert.equal(board.loading, false);
    assert.equal(board.loaded, true);
    assert.equal(projectLoading.value, false);
    assert.deepEqual(board.tasks.map((task) => task.id), ["t2"]);
  });

  it("treats a press on the project already in force as a no-op", async () => {
    const { board, projectLoading, selectProject } = await freshBoard();
    board.currentProjectId = "p1";
    board.tasks = [{ id: "keep", project_id: "p1" }];
    board.loaded = true;
    const calls = installFetch({});

    await selectProject("p1");
    assert.equal(calls.length, 0, "no read is issued");
    assert.deepEqual(board.tasks.map((task) => task.id), ["keep"]);
    assert.equal(board.loaded, true);
    assert.equal(projectLoading.value, false);
  });

  it("ignores a late response for a project the board has already left", async () => {
    const { board, projectLoading, selectProject } = await freshBoard();
    board.currentProjectId = "p1";
    board.loaded = true;

    const { release } = installDeferredTasks();

    const toP2 = selectProject("p2");
    const toP3 = selectProject("p3");

    // p3 lands first: it is the current project, so it owns the board.
    release("p3", { tasks: [{ id: "t3", project_id: "p3" }], total: 1 });
    await toP3;
    await settle();
    assert.equal(board.loaded, true);
    assert.equal(board.loading, false);
    assert.equal(projectLoading.value, false);

    // …and p2's stale response arrives afterwards: it must change nothing.
    release("p2", { tasks: [{ id: "t2", project_id: "p2" }], total: 1 });
    await toP2;
    await settle();
    assert.deepEqual(board.tasks.map((task) => task.id), ["t3"]);
    assert.equal(board.loaded, true);
    assert.equal(board.loading, false);
    assert.equal(projectLoading.value, false);
  });

  it("leaves no previous project's cards behind when a switch read fails", async () => {
    const { board, projectLoading, selectProject } = await freshBoard();
    board.currentProjectId = "p1";
    board.tasks = [{ id: "old", project_id: "p1" }];
    board.loaded = true;
    installFetch({ "GET /api/v1/tasks": () => failure(500, "INTERNAL", "boom") });

    await assert.rejects(() => selectProject("p2"));
    assert.deepEqual(board.tasks, [], "the failed switch does not resurrect the old cards");
    assert.equal(board.loaded, false);
    assert.equal(board.loading, false);
    assert.equal(projectLoading.value, false);
    assert.ok(board.error instanceof ApiError, "the shell's B17 surface carries the failure");
  });

  it("counts the comments read a waiting row is missing", async () => {
    const { board, loadWaitingPayloads } = await freshBoard();
    seedTask(board, { status: "awaiting", awaiting_reason: "E1" });
    board.inboxTasks = board.tasks.splice(0);

    let release;
    installFetch({
      "GET /api/v1/tasks/TD-1/comments": () => new Promise((resolve) => (release = resolve)),
    });

    const pending = loadWaitingPayloads();
    assert.equal(board.waitingPending, 1);
    release(ok({ comments: [{ author_kind: "human", body: "?", created_at: "2026-01-01T00:00:00Z" }] }));
    await pending;
    assert.equal(board.waitingPending, 0);
  });
});

/* ---------------------------------------------------------- posting a comment */

describe("web/board — posting a comment", () => {
  it("prepends the posted comment, so the newest is first", async () => {
    const { board, addComment } = await freshBoard();
    const task = seedTask(board, { identifier: "TD-1" });
    board.detail = { task, comments: [{ id: "c1", body: "old" }] };
    const calls = installFetch({
      "POST /api/v1/tasks/TD-1/comments": () => ok({
        comment: { id: "c2", body: "new", author: { display_name: "local", kind: "human" } },
      }),
    });

    await addComment("TD-1", "new");

    assert.deepEqual(board.detail.comments.map((comment) => comment.id), ["c2", "c1"]);
    assert.equal(calls[0].body.kind, "discuss");
    assert.equal(
      board.detail.comments[0].author.display_name,
      "local",
      "the row uses the server's author, not the app's ME placeholder",
    );
    assert.equal(toasts.value.at(-1).kind, "success");
  });

  it("surfaces a refused comment instead of dropping it silently", async () => {
    const { board, addComment } = await freshBoard();
    const task = seedTask(board, { identifier: "TD-1", status: "awaiting" });
    board.detail = { task, comments: [] };
    installFetch({ "POST /api/v1/tasks/TD-1/comments": () => failure(503, "DB_BUSY") });

    await assert.rejects(() => addComment("TD-1", "use v2"), (err) => err.code === "DB_BUSY");

    assert.equal(toasts.value.at(-1).kind, "danger");
    assert.equal(toasts.value.at(-1).text, resolveText("en", "error.busy"));
    assert.equal(board.detail.comments.length, 0, "a refused comment is not optimistically added");
  });
});

/* --------------------------------------------------------- the open drawer */

/** Every read `openDetail()` fans out, happy-path. */
function detailRoutes(ref, task) {
  return {
    [`GET /api/v1/tasks/${ref}`]: () => ok({ task }),
    [`GET /api/v1/tasks/${ref}/relations`]: () => ok({ relations: [] }),
    [`GET /api/v1/tasks/${ref}/activities`]: () => ok({ activities: [] }),
    [`GET /api/v1/tasks/${ref}/sessions`]: () => ok({ sessions: [] }),
    [`GET /api/v1/tasks/${ref}/reports`]: () => ok({ reports: [] }),
    [`GET /api/v1/tasks/${ref}/comments`]: () => ok({ comments: [] }),
    [`GET /api/v1/tasks/${ref}/attachments`]: () => ok({ attachments: [] }),
  };
}

const wireTask = (identifier, over = {}) => ({
  id: `td_${identifier}`,
  identifier,
  project_id: "p1",
  status: "todo",
  version: 1,
  title: identifier,
  labels: [],
  ...over,
});

describe("web/board — opening the detail drawer", () => {
  it("opens the panel before the card's read lands", async () => {
    const { board, openDetail } = await freshBoard();
    board.currentProjectId = "p1";

    let release;
    const calls = installFetch({
      ...detailRoutes("TD-1", wireTask("TD-1")),
      "GET /api/v1/tasks/TD-1": () => new Promise((resolve) => (release = resolve)),
    });

    const pending = openDetail("TD-1");
    assert.equal(board.drawerState, "open", "the panel slides in immediately");
    assert.equal(board.detail, null, "…with no content yet — the view shows its skeleton");
    assert.equal(board.selectedRef, "TD-1");

    release(
      ok({
        task: wireTask("TD-1"),
        comments: [{ id: "c1", body: "latest" }],
        report_waivers: [],
        relations: {},
        reports: [],
        sessions: [],
        attachments: [],
      }),
    );
    await pending;
    assert.equal(board.detail.task.identifier, "TD-1");
    assert.equal(board.detail.comments.length, 1, "the item read carries the trail");
    // TP-0475 — the item read is one request. The drawer does not fan out to
    // the five collection routes; only the unbounded audit stream is separate.
    const itemCalls = calls.filter((call) => /\/tasks\/TD-1(\?|$)/.test(call.url));
    assert.equal(itemCalls.length, 1, "one item read, no per-collection reads");
    // The drawer renders its whole trail with no load-more, so it keeps the 200
    // it always fetched rather than the item route's list-shaped default of 50.
    assert.match(itemCalls[0].url, /[?&]comment_limit=200(&|$)/);
    assert.equal(
      calls.some((call) => /\/(comments|relations|sessions|reports|attachments)(\?|$)/.test(call.url)),
      false,
      "openDetail must not repeat the collections the item already carries",
    );
    // The audit trail stays its own read, and the drawer asks for the 50 newest
    // — the server keeps ASC as its default for the SSE replay cursor.
    assert.match(
      calls.find((call) => call.url.includes("/activities")).url,
      /[?&]order=desc(&|$)/,
      "the drawer's activity read asks for descending order",
    );
  });

  it("does not let a late card read replace the card opened after it", async () => {
    const { board, openDetail } = await freshBoard();
    board.currentProjectId = "p1";

    let releaseOne;
    installFetch({
      ...detailRoutes("TD-1", wireTask("TD-1")),
      ...detailRoutes("TD-2", wireTask("TD-2")),
      "GET /api/v1/tasks/TD-1": () => new Promise((resolve) => (releaseOne = resolve)),
    });

    const first = openDetail("TD-1");
    await openDetail("TD-2");
    assert.equal(board.detail.task.identifier, "TD-2");

    releaseOne(ok({ task: wireTask("TD-1") }));
    await first;

    assert.equal(board.selectedRef, "TD-2", "the reader is still on the second card");
    assert.equal(board.detail.task.identifier, "TD-2", "the late read is dropped");
  });
});

/**
 * TP-0018 / TP-0037 — the drawer's **one-shot** landing intent.
 *
 * The drawer can only infer a tab from the card's status, so a caller that knows
 * more (the waiting queue: a delivery opens Acceptance, a question Activity)
 * writes `board.detailIntent` through `openDetail`'s `{ tab }` option. The
 * Activity feed adds the entry it names (`{ tab, focus }`). The drawer consumes
 * it once. These readings pin the store half of that contract — the browser leg
 * in `web/scripts/dom-smoke.mjs` pins the rendering.
 */
describe("web/board — the drawer's one-shot landing intent", () => {
  it("stores the tab the caller names and the drawer consumes it exactly once", async () => {
    const { board, consumeDetailIntent, openDetail } = await freshBoard();
    board.currentProjectId = "p1";
    installFetch(detailRoutes("TD-7", wireTask("TD-7", { status: "in_review" })));

    await openDetail("TD-7", { tab: "acceptance" });
    assert.deepEqual(board.detailIntent, { ref: "TD-7", tab: "acceptance", focus: null });

    assert.deepEqual(consumeDetailIntent("TD-7"), { tab: "acceptance", focus: null });
    assert.equal(board.detailIntent, null, "the read clears the intent in the same act");
    assert.equal(consumeDetailIntent("TD-7"), null, "a second read gets nothing");
  });

  it("carries the tab and the entry, and is consumed exactly once", async () => {
    const { board, openDetail, consumeDetailIntent } = await freshBoard();
    board.currentProjectId = "p1";
    installFetch(detailRoutes("TD-1", wireTask("TD-1")));

    await openDetail("TD-1", { tab: "reports", focus: { kind: "report", id: "rp-2", round: 2 } });
    assert.deepEqual(board.detailIntent, {
      ref: "TD-1",
      tab: "reports",
      focus: { kind: "report", id: "rp-2", round: 2 },
    });
    assert.deepEqual(consumeDetailIntent("TD-1"), {
      tab: "reports",
      focus: { kind: "report", id: "rp-2", round: 2 },
    });
    assert.equal(consumeDetailIntent("TD-1"), null, "the intent is one-shot");
  });

  it("leaves the intent for the open that asked for it, not some other ref", async () => {
    const { board, consumeDetailIntent, openDetail } = await freshBoard();
    board.currentProjectId = "p1";
    installFetch(detailRoutes("TD-7", wireTask("TD-7", { status: "in_review" })));

    await openDetail("TD-7", { tab: "acceptance" });
    assert.equal(consumeDetailIntent("TD-1"), null, "another card may not consume it");
    assert.equal(consumeDetailIntent(null), null, "the watcher's first, empty firing is not a match");
    assert.deepEqual(
      board.detailIntent,
      { ref: "TD-7", tab: "acceptance", focus: null },
      "an unmatched read leaves it alone",
    );
  });

  it("does not hand an entry-naming intent to another card's read", async () => {
    const { board, openDetail, consumeDetailIntent } = await freshBoard();
    board.currentProjectId = "p1";
    installFetch(detailRoutes("TD-1", wireTask("TD-1")));

    await openDetail("TD-1", { tab: "activity", focus: { kind: "comment", id: "cm-1" } });
    assert.equal(consumeDetailIntent("TD-2"), null, "a mismatched ref may not consume it");
    assert.equal(board.detailIntent.ref, "TD-1", "… and leaves it in place");
    assert.equal(consumeDetailIntent("TD-1").focus.id, "cm-1");
  });

  it("withdraws a previous intent when a later open names no tab", async () => {
    const { board, consumeDetailIntent, openDetail } = await freshBoard();
    board.currentProjectId = "p1";
    installFetch({
      ...detailRoutes("TD-7", wireTask("TD-7", { status: "in_review" })),
      ...detailRoutes("TD-2", wireTask("TD-2", { status: "todo" })),
    });

    await openDetail("TD-7", { tab: "acceptance" });
    await openDetail("TD-2");
    assert.equal(board.detailIntent, null, "a no-intent open withdraws the stale tab");
    assert.equal(consumeDetailIntent("TD-2"), null);
  });

  it("is withdrawn by a plain open and by closeDetail", async () => {
    const { board, openDetail, consumeDetailIntent, closeDetail } = await freshBoard();
    board.currentProjectId = "p1";
    installFetch({ ...detailRoutes("TD-1", wireTask("TD-1")), ...detailRoutes("TD-2", wireTask("TD-2")) });

    await openDetail("TD-1", { tab: "activity", focus: { kind: "comment", id: "cm-1" } });
    await openDetail("TD-2");
    assert.equal(board.detailIntent, null, "an open with no intent withdraws the previous one");
    assert.equal(consumeDetailIntent("TD-1"), null);

    await openDetail("TD-2", { tab: "reports" });
    closeDetail();
    assert.equal(board.detailIntent, null);
  });

  it("clears the intent on close and when the read fails", async () => {
    const { board, closeDetail, consumeDetailIntent, openDetail } = await freshBoard();
    board.currentProjectId = "p1";
    installFetch(detailRoutes("TD-7", wireTask("TD-7", { status: "in_review" })));

    await openDetail("TD-7", { tab: "acceptance" });
    closeDetail();
    assert.equal(board.detailIntent, null, "closing withdraws the landing tab");

    const second = await freshBoard();
    second.board.currentProjectId = "p1";
    installFetch({
      ...detailRoutes("TD-9", wireTask("TD-9")),
      // Last, so it wins the key: the card read is the one that fails.
      "GET /api/v1/tasks/TD-9": () => failure(500, "INTERNAL", "boom"),
    });
    await second.openDetail("TD-9", { tab: "activity" });
    assert.equal(second.board.drawerState, "closed", "a failed read closes the drawer");
    assert.equal(second.board.detailIntent, null, "a read that never landed leaves no landing tab behind");
  });
});

/* ------------------------------------------------ the drawer's prerequisite list */

/**
 * T-20261015-104813 / T-20261015-132952 — the `depends_on` picker must not offer
 * the open card's own parent chain, nor the open card itself.
 *
 * The board refuses a prerequisite two ways: an ancestor↔descendant edge is
 * `RELATION_CYCLE` (`0019_block_chain.sql`), and a self-edge is `SELF_REFERENCE`
 * (`domain/relation.mjs#normalizeRelation`). Both reach the drawer's write path,
 * so neither may be offered. These readings are the store half: the chain comes
 * off the card's own relations read (`parent_chain`, the board's answer), the
 * self half is the id the drawer is open on, and the roster it filters is keyed
 * by task id — so an id/identifier mismatch would show up here as a chain that
 * filters nothing.
 */
describe("web/board — the drawer's prerequisite candidates", () => {
  const tasks = [
    { id: "id-epic", identifier: "TD-E", title: "Epic", status: "todo", labels: [] },
    { id: "id-child", identifier: "TD-C", title: "Child", status: "todo", labels: [] },
    { id: "id-grand", identifier: "TD-G", title: "Grandchild", status: "todo", labels: [] },
    { id: "id-sib", identifier: "TD-S", title: "Sibling", status: "todo", labels: [] },
    { id: "id-stranger", identifier: "TD-X", title: "Stranger", status: "todo", labels: [] },
  ];

  it("leaves out the ancestors and the descendants, and keeps the rest", async () => {
    const { board, dependsCandidates } = await freshBoard();
    board.tasks = tasks;
    // The child's chain: its parent above it, its own child below it. Its own row
    // is gone too — `SELF_REFERENCE`, not `RELATION_CYCLE`, but the same answer.
    board.detail = { task: tasks[1], relations: { parent_chain: ["id-epic", "id-grand"] } };
    assert.deepEqual(dependsCandidates.value.map((entry) => entry.identifier), ["TD-S", "TD-X"]);
  });

  it("leaves the open card out even when it has no chain at all", async () => {
    const { board, dependsCandidates } = await freshBoard();
    board.tasks = tasks;
    // The common case: a fresh card with no relations reads an empty chain, so
    // the chain half subtracts nothing and only the self half can bite. Before
    // T-20261015-132952 the card's own row was offered here.
    board.detail = { task: tasks[0], relations: { parent_chain: [] } };
    assert.deepEqual(dependsCandidates.value.map((entry) => entry.identifier), ["TD-C", "TD-G", "TD-S", "TD-X"]);
    // No `parent_chain` at all — a board that predates the field — subtracts the
    // same one row.
    board.detail = { task: tasks[0], relations: {} };
    assert.deepEqual(dependsCandidates.value.map((entry) => entry.identifier), ["TD-C", "TD-G", "TD-S", "TD-X"]);
  });

  it("offers the whole roster when there is no card open to subtract", async () => {
    const { board, dependsCandidates } = await freshBoard();
    board.tasks = tasks;
    // Nothing open, nothing to subtract: the filter is a subtraction, so
    // "nothing to subtract" is the old behaviour.
    board.detail = null;
    assert.equal(dependsCandidates.value.length, 5);
  });

  it("keeps the roster's own shape — identifier, title, and the id the chain is keyed by", async () => {
    const { board, dependsCandidates } = await freshBoard();
    board.tasks = tasks;
    const entry = dependsCandidates.value.find((row) => row.identifier === "TD-X");
    assert.deepEqual(entry, { id: "id-stranger", name: "TD-X", identifier: "TD-X", title: "Stranger", keys: ["TD-X", "Stranger"] });
  });
});

/* ------------------------------------------------------------------ filters */

/* ------------------------------- the refusal's shape survives to the sentence */

/**
 * T-20261015-175921 — the `depends_on` write, from the board's own refusal to the
 * sentence the drawer shows.
 *
 * The server refuses an ancestor↔descendant edge with `RELATION_CYCLE` **and**
 * `details.chain = "ancestor"` (`domain/relation.mjs#assertBlockEdgeAllowed`), and
 * `errorTextKey` reads that field before the flat code table. The body below is a
 * wire body copied verbatim from a live `POST /api/v1/tasks/:ref/relations`.
 *
 * What this pins is the seam the drawer's call sites stand on: the store hands
 * `runCommit` the error `services/api.js` built, and that error still carries the
 * envelope's own `details` — so the shape reaches the sentence without any call
 * site knowing about it. Also the non-regression: the same code *without* the
 * field is still the loop's sentence, which is what a board that predates the
 * field answers.
 */
describe("web/board — a refusal's shape reaches the sentence", () => {
  const REFUSAL = {
    ok: false,
    error: {
      code: "RELATION_CYCLE",
      message: "an ancestor and a descendant cannot depend on each other: PROJ-0002 and PROJ-0001 are on one parent chain",
      http: 422,
      details: { source: "id-child", target: "id-epic", type: "blocks", chain: "ancestor" },
      hint: null,
    },
  };

  /** The drawer's own write, with the board answering the way it really does. */
  async function refuseAddDepends() {
    const { board, addDepends } = await freshBoard();
    board.tasks = [{ id: "id-epic", identifier: "TD-E", title: "Epic", status: "todo", labels: [] }];
    board.detail = { task: { id: "id-child", identifier: "TD-C" }, relations: { parent_chain: [] } };
    installFetch({ "POST /api/v1/tasks/id-epic/relations": () => json(422, REFUSAL) });
    let thrown;
    try {
      await addDepends("TD-E");
      assert.fail("expected the board to refuse the edge");
    } catch (err) {
      thrown = err;
    }
    return thrown;
  }

  it("keeps the shape on the error the drawer catches", async () => {
    const err = await refuseAddDepends();
    assert.ok(err instanceof ApiError);
    assert.equal(err.details.chain, "ancestor", "the refusal's shape is not lost on the way out of the service");
  });

  it("renders the ancestor join as itself, not as the loop it is not", async () => {
    const err = await refuseAddDepends();
    assert.equal(errorTextKey(err), "error.relationAncestor");
    const sentence = errorText("en", err);
    assert.match(sentence, /ancestor and a descendant/);
    // The sentence the reader used to get for this refusal — still right for the
    // shapes that *are* loops, and still what a shape-less `RELATION_CYCLE` gets.
    assert.notEqual(sentence, errorText("en", { code: "RELATION_CYCLE" }));
    assert.equal(errorText("en", { code: "RELATION_CYCLE" }), resolveText("en", "error.relationCycle"));
  });
});

describe("web/board — filtered board (visible branches)", () => {
  const tasks = [
    { id: "1", identifier: "TD-1", title: "Wire the board", status: "todo", priority: "high", labels: ["UI"], assignee: { display_name: "Terry", kind: "human" } },
    { id: "2", identifier: "TD-2", title: "Ship it", status: "done", priority: "urgent", labels: ["infra"], assignee: { display_name: "elon", kind: "agent" } },
    { id: "3", identifier: "TD-3", title: "No priority", status: "todo", labels: [], assignee: null },
  ];

  it("filters by free-text over identifier, title and labels", async () => {
    const { board, visibleTasks } = await freshBoard();
    board.tasks = tasks;
    board.filters.search = "infra";
    assert.deepEqual(visibleTasks.value.map((t) => t.identifier), ["TD-2"]);
    board.filters.search = "TD-3";
    assert.deepEqual(visibleTasks.value.map((t) => t.identifier), ["TD-3"]);
    board.filters.search = "  ";
    assert.equal(visibleTasks.value.length, 3, "a blank search is no filter");
  });

  it("filters by assignee kind, including the human 'me' row", async () => {
    const { board, visibleTasks } = await freshBoard();
    board.tasks = tasks;
    board.filters.assignee = "me";
    assert.deepEqual(visibleTasks.value.map((t) => t.identifier), ["TD-1"]);
    board.filters.assignee = "agent";
    assert.deepEqual(visibleTasks.value.map((t) => t.identifier), ["TD-2"]);
    board.filters.assignee = "human";
    assert.deepEqual(visibleTasks.value.map((t) => t.identifier), ["TD-1"]);
  });

  it("filters by a given assignee name, and only that name", async () => {
    // R13 — the defect Terry reported: before the named branch existed, handing
    // the control a name matched nothing in the if-chain, so *every* row came
    // through. `me` / `human` / `agent` are unchanged; the fourth arm is the
    // name, compared against the card's own `data-assignee`.
    const { board, visibleTasks } = await freshBoard();
    board.tasks = tasks;
    board.filters.assignee = "elon";
    assert.deepEqual(visibleTasks.value.map((t) => t.identifier), ["TD-2"]);
    board.filters.assignee = "Terry";
    assert.deepEqual(visibleTasks.value.map((t) => t.identifier), ["TD-1"]);
    board.filters.assignee = "nobody";
    assert.deepEqual(visibleTasks.value.map((t) => t.identifier), []);
    board.filters.assignee = "all";
    assert.equal(visibleTasks.value.length, 3);
  });

  it("filters by a status set, OR within the set and AND with the rest", async () => {
    // R11 ① — multiple choice is OR; the set is ANDed with the other clauses.
    const { board, visibleTasks, statusFilterValues, writeStatusFilter } = await freshBoard();
    board.tasks = tasks;
    writeStatusFilter(["todo"]);
    assert.deepEqual(visibleTasks.value.map((t) => t.identifier), ["TD-1", "TD-3"]);
    writeStatusFilter(["todo", "done"]);
    assert.deepEqual(visibleTasks.value.map((t) => t.identifier), ["TD-1", "TD-2", "TD-3"]);
    board.filters.search = "infra";
    assert.deepEqual(visibleTasks.value.map((t) => t.identifier), ["TD-2"]);
    // …and the written value is the selection, restated in board order.
    writeStatusFilter(["done", "todo"]);
    assert.equal(board.filters.status, "todo,done");
    assert.deepEqual(statusFilterValues(), ["todo", "done"]);
    writeStatusFilter([]);
    assert.equal(board.filters.status, "all");
    assert.deepEqual(statusFilterValues(), []);
  });

  it("reads a card's stage for the status clause, so an awaiting card is in flight", async () => {
    // M1 — `awaiting` is an overlay on `in_progress`, so the filter compares the
    // card's own stage (what `[data-card][data-status]` carries), not the raw
    // state, and the list shows the same cards the board's in-progress column
    // does.
    const { board, visibleTasks, writeStatusFilter } = await freshBoard();
    board.tasks = [
      { id: "1", identifier: "TD-1", title: "Parked", status: "awaiting", priority: "high", labels: [], assignee: { display_name: "linus", kind: "agent" } },
      { id: "2", identifier: "TD-2", title: "Todo", status: "todo", priority: "high", labels: [], assignee: { display_name: "linus", kind: "agent" } },
    ];
    writeStatusFilter(["in_progress", "in_review"]);
    assert.deepEqual(visibleTasks.value.map((t) => t.identifier), ["TD-1"]);
  });

  it("counts the status set as one active filter and clears it with the rest", async () => {
    const { board, activeFilterCount, writeStatusFilter } = await freshBoard();
    assert.equal(activeFilterCount.value, 0);
    writeStatusFilter(["in_progress", "in_review"]);
    assert.equal(activeFilterCount.value, 1);
    board.filters.assignee = "jobs";
    assert.equal(activeFilterCount.value, 2);
  });

  it("reads a named assignee off the control's value, and only a name", async () => {
    // R13 §2.8 — the one reading that drives both the generated option and the
    // bar's `x`: the four static values are `null`, anything else is the name.
    const { board, namedAssignee, writeAssigneeFilter, assigneeFilterValue } = await freshBoard();
    assert.equal(namedAssignee.value, null);
    assert.equal(assigneeFilterValue(), "all");
    writeAssigneeFilter("jobs");
    assert.equal(namedAssignee.value, "jobs");
    assert.equal(assigneeFilterValue(), "jobs");
    writeAssigneeFilter("agent");
    assert.equal(namedAssignee.value, null);
    writeAssigneeFilter("");
    assert.equal(assigneeFilterValue(), "all");
  });

  it("treats a missing or unknown priority as 'none'", async () => {
    const { board, visibleTasks, priorityOf } = await freshBoard();
    board.tasks = tasks;
    assert.equal(priorityOf(tasks[2]), "none");
    assert.equal(priorityOf({ priority: "bogus" }), "none");
    board.filters.priority = "none";
    assert.deepEqual(visibleTasks.value.map((t) => t.identifier), ["TD-3"]);
  });

  it("matches labels case-insensitively and counts active filters", async () => {
    const { board, visibleTasks, activeFilterCount } = await freshBoard();
    board.tasks = tasks;
    board.filters.label = "ui";
    assert.deepEqual(visibleTasks.value.map((t) => t.identifier), ["TD-1"]);
    assert.equal(activeFilterCount.value, 1);
    board.filters.priority = "high";
    assert.equal(activeFilterCount.value, 2);
    assert.equal(visibleTasks.value.length, 1);
  });

  it("filters by kind, reading an absent kind as task and review as its own value", async () => {
    // TP-0234 / TP-0261 — kind is the board's identity axis, so it narrows
    // independently of the status axis. `task` is the default word (a row
    // without a kind is one); `review` is the fifth kind and a Kind row of its
    // own since TP-0261 removed the separate review switch. The control's row
    // order is the card's: All | Epic | Evolution | Task | Review.
    const { board, visibleTasks, writeKindFilter, kindFilterValue, KIND_FILTER_VALUES } = await freshBoard();
    assert.deepEqual(KIND_FILTER_VALUES, ["all", "epic", "evolution", "task", "review"]);
    board.tasks = [
      { id: "1", identifier: "TD-1", title: "Task", status: "todo", priority: "high", labels: [], kind: "task", assignee: null },
      { id: "2", identifier: "TD-2", title: "Epic", status: "todo", priority: "high", labels: [], kind: "epic", assignee: null },
      { id: "3", identifier: "TD-3", title: "Evolution", status: "todo", priority: "high", labels: [], kind: "evolution", assignee: null },
      { id: "4", identifier: "TD-4", title: "Review", status: "done", priority: "high", labels: [], kind: "review", assignee: null },
      { id: "5", identifier: "TD-5", title: "Legacy", status: "todo", priority: "high", labels: [], assignee: null },
    ];

    assert.equal(kindFilterValue(), "all");
    assert.deepEqual(
      visibleTasks.value.map((t) => t.identifier),
      ["TD-1", "TD-2", "TD-3", "TD-4", "TD-5"],
      "the resting All now includes the review card",
    );

    writeKindFilter("evolution");
    assert.deepEqual(visibleTasks.value.map((t) => t.identifier), ["TD-3"]);
    writeKindFilter("epic");
    assert.deepEqual(visibleTasks.value.map((t) => t.identifier), ["TD-2"]);
    writeKindFilter("task");
    assert.deepEqual(visibleTasks.value.map((t) => t.identifier), ["TD-1", "TD-5"]);
    writeKindFilter("review");
    assert.deepEqual(visibleTasks.value.map((t) => t.identifier), ["TD-4"]);

    // An unknown value is not a filter: the control reads and writes `all`.
    board.filters.kind = "mystery";
    assert.equal(kindFilterValue(), "all");
    assert.equal(visibleTasks.value.length, 5);
  });

  it("counts the kind filter once, beside the other conditions", async () => {
    const { activeFilterCount, writeKindFilter } = await freshBoard();
    assert.equal(activeFilterCount.value, 0);
    writeKindFilter("evolution");
    assert.equal(activeFilterCount.value, 1);
    writeKindFilter("review");
    assert.equal(activeFilterCount.value, 1, "Review is one filter, like every other Kind value");
    writeKindFilter("all");
    assert.equal(activeFilterCount.value, 0);
  });

  it("clears every field from one reset, Kind included", async () => {
    // TP-0235 round 2 — the bar's Clear and the no-results block's Clear are the
    // same reset. The block's copy omitted Kind, so an only-Kind filter could
    // not be cleared from the empty board. Both call this one function now.
    const {
      board,
      activeFilterCount,
      resetFilters,
      writeAssigneeFilter,
      writeKindFilter,
      writePriorityFilter,
      writeStatusFilter,
    } = await freshBoard();
    board.filters.search = "alpha";
    writeAssigneeFilter("jobs");
    writePriorityFilter("high");
    writeStatusFilter(["todo"]);
    writeKindFilter("epic");
    board.filters.label = "ops";
    assert.equal(activeFilterCount.value, 6);

    resetFilters();

    assert.deepEqual(
      { ...board.filters },
      { search: "", assignee: "all", priority: "all", status: "all", kind: "all", label: "all", stall: "all" },
    );
    assert.equal(activeFilterCount.value, 0);
  });

  it("counts stalled cards and filters board columns via the stall quick-filter (TP-0823)", async () => {
    const {
      board,
      columns,
      visibleTasks,
      activeFilterCount,
      stalledCount,
      stalledHumanCount,
      toggleStallFilter,
      writeStallFilter,
      resetFilters,
    } = await freshBoard();

    const busy = {
      id: "t-busy",
      identifier: "TD-B1",
      title: "Landing busy",
      status: "in_review",
      priority: "high",
      labels: [],
      stall: {
        reason: "landing_hold",
        hold_code: "WORKSPACE_TARGET_BUSY",
        project_dir: "/repo/a",
        count: 4,
        needs_human: true,
        paths: [" M README.md"],
      },
    };
    const conflict = {
      id: "t-conflict",
      identifier: "TD-C1",
      title: "Auto conflict",
      status: "in_review",
      priority: "medium",
      labels: [],
      stall: {
        reason: "landing_hold",
        hold_code: "WORKSPACE_MERGE_CONFLICT",
        project_dir: "/repo/a",
        count: 1,
        needs_human: false,
        paths: ["src/a.mjs"],
      },
    };
    const clean = {
      id: "t-clean",
      identifier: "TD-OK",
      title: "Healthy task",
      status: "todo",
      priority: "low",
      labels: [],
      stall: null,
    };

    board.tasks = [clean];
    board.activeTasks = [busy, conflict, clean];
    board.activeLoaded = true;

    assert.equal(stalledCount.value, 2);
    assert.equal(stalledHumanCount.value, 1);
    assert.equal(activeFilterCount.value, 0);

    toggleStallFilter();
    assert.equal(board.filters.stall, "stalled");
    assert.equal(activeFilterCount.value, 1);
    assert.deepEqual(
      visibleTasks.value.map((task) => task.identifier),
      ["TD-B1", "TD-C1"],
      "stalled filter surfaces stalled cards from activeTasks even if absent from page 1",
    );
    assert.equal(
      columns.value.find((col) => col.status === "in_review").total,
      2,
      "column total reflects the stall-filtered subset",
    );

    writeStallFilter("needs_human");
    assert.deepEqual(
      visibleTasks.value.map((task) => task.identifier),
      ["TD-B1"],
      "needs_human isolates stalls requiring human intervention",
    );

    resetFilters();
    assert.equal(board.filters.stall, "all");
    assert.equal(activeFilterCount.value, 0);
  });

  it("groups the visible tasks into the seven board columns", async () => {
    const { board, columns } = await freshBoard();
    board.tasks = tasks;
    assert.equal(columns.value.length, 7);
    assert.deepEqual(columns.value.find((c) => c.status === "todo").tasks.map((t) => t.identifier), ["TD-1", "TD-3"]);
    assert.deepEqual(columns.value.find((c) => c.status === "done").tasks.map((t) => t.identifier), ["TD-2"]);
    assert.deepEqual(columns.value.find((c) => c.status === "blocked").tasks, []);
  });

  it("renders review-kind cards at rest, and a filter still narrows the reading", async () => {
    // TP-0261 — the board no longer hides the review kind. There is one
    // dimension (Kind) and its resting value is All, which includes review; the
    // count's denominator is the whole reading, never a count of cards the
    // reader cannot see.
    const { board, totalVisible, visibleTasks } = await freshBoard();
    const review = {
      id: "4",
      identifier: "TD-4",
      title: "Audit the wire",
      status: "in_review",
      kind: "review",
      role: "review",
      review_of: "TD-1",
      review_round: 1,
      labels: [],
      assignee: { display_name: "linus", kind: "agent" },
    };
    board.tasks = [...tasks, review];

    assert.deepEqual(visibleTasks.value.map((t) => t.identifier), ["TD-1", "TD-2", "TD-3", "TD-4"]);
    assert.equal(totalVisible.value, 4);

    // A filter still narrows; the denominator is the whole reading, never the
    // filtered count.
    board.filters.search = "TD-4";
    assert.deepEqual(visibleTasks.value.map((t) => t.identifier), ["TD-4"]);
    assert.equal(totalVisible.value, 1);
    assert.equal(board.tasks.length, 4);
  });
});

/* ------------------------------------------------- waiting: acceptance */

describe("board store — the acceptance half of the waiting queue", () => {
  const original = (over = {}) => ({
    id: "o1",
    identifier: "TD-1",
    title: "Delivered",
    status: "in_review",
    delivery_round: 1,
    parent_id: null,
    review_of_id: null,
    review_round: null,
    // 0038 — only a `human` card is the human's to accept.
    acceptance_mode: "human",
    // TP-0242 — the board's derived answer. The store only reads it.
    acceptance_ready: true,
    version: 1,
    labels: [],
    ...over,
  });

  it("reads the board's field from the inbox reading, and the count adds both halves", async () => {
    const mod = await freshBoard();
    mod.board.currentProjectId = "p1";
    mod.board.inboxTasks = [original()];
    assert.deepEqual(mod.acceptanceTasks.value.map((task) => task.id), ["o1"]);
    assert.equal(mod.waitingCount.value, 1);

    // The status filter hides the card from the board but not from the queue.
    mod.writeStatusFilter(["todo"]);
    assert.equal(mod.visibleTasks.value.length, 0);
    assert.deepEqual(mod.acceptanceTasks.value.map((task) => task.id), ["o1"]);

    mod.board.inboxTasks = [original({ acceptance_mode: "auto" }), original({ id: "o2", identifier: "TD-2", acceptance_mode: "off" })];
    assert.deepEqual(mod.acceptanceTasks.value, [], "agent and off cards ask the human for nothing");
    assert.equal(mod.waitingCount.value, 0);
    mod.writeStatusFilter(["all"]);
  });

  it("reads the board's answer instead of re-deriving it from the review cards", async () => {
    const mod = await freshBoard();
    mod.board.currentProjectId = "p1";
    // The board says not ready while its review card is still open, and ready
    // once the round is cleared. The store must follow the field in both
    // directions — including the case the old client twin got wrong (an empty
    // review set is not an approval, TP-0242).
    const review = { id: "r1", identifier: "TD-R", status: "in_review", review_of_id: "o1", review_round: 1, version: 1, labels: [] };
    mod.board.inboxTasks = [original({ acceptance_ready: false }), review];
    assert.deepEqual(mod.acceptanceTasks.value, [], "the board has not cleared the card");

    mod.board.inboxTasks = [original({ acceptance_ready: true }), { ...review, status: "done" }];
    assert.deepEqual(mod.acceptanceTasks.value.map((task) => task.id), ["o1"]);
  });

  it("the sidebar assignee narrowing does not reach the acceptance half or the pill", async () => {
    const mod = await freshBoard();
    mod.board.currentProjectId = "p1";
    // TP-0661 — the desk is board-wide and the human is its only subject, so a
    // sidebar name (a project-local board condition) may not hide a cross-
    // project acceptance invisibly. One derivation for the rows and the pill.
    mod.board.inboxTasks = [original({ assignee: { display_name: "elon", kind: "claude" } })];

    assert.deepEqual(mod.acceptanceTasks.value.map((task) => task.id), ["o1"]);
    assert.equal(mod.waitingCount.value, 1);

    for (const name of ["elon", "jobs", "agent", "human", "me"]) {
      mod.writeAssigneeFilter(name);
      assert.deepEqual(mod.acceptanceTasks.value.map((task) => task.id), ["o1"], `the ${name} narrowing does not reach the queue`);
      assert.equal(mod.waitingCount.value, 1, `the ${name} narrowing does not shrink the pill`);
    }

    mod.writeAssigneeFilter("all");
    assert.deepEqual(mod.acceptanceTasks.value.map((task) => task.id), ["o1"]);
  });

  it("the not-ready field keeps a delivered card out of the queue, whatever the narrowing", async () => {
    const mod = await freshBoard();
    mod.board.currentProjectId = "p1";
    // The derivation is the board's field, so it cannot be changed by which
    // cards the sidebar's assignee narrowing chooses to show. `o2` is not ready,
    // and must stay out of the queue whatever the narrowing.
    mod.board.inboxTasks = [
      original({ assignee: { display_name: "elon", kind: "claude" } }),
      original({ id: "o2", identifier: "TD-2", acceptance_ready: false, assignee: { display_name: "jobs", kind: "claude" } }),
    ];

    assert.deepEqual(mod.acceptanceTasks.value.map((task) => task.id), ["o1"]);
    assert.equal(mod.waitingCount.value, 1);
  });
});

/* ------------------------------------- waiting: a board filter never narrows it */

/**
 * TP-0021 — the waiting queue answers *what is owed by me*, and the board's own
 * filters are a way of looking at the board, not a statement about who is owed a
 * reply. The view hides the filter bar (there is no second, queue-specific
 * filter), so a queue narrowed by a status / priority / label / search filter is
 * a narrowing the reader cannot see — the exact failure `design/DESIGN.md` §30.6
 * rules out ("a filter would let a reader hide the overdue item").
 *
 * TP-0661 — the queue is the board-wide inbox desk, derived from the whole-board
 * inbox reading, and the sidebar's assignee narrowing is **no** narrowing on it:
 * the desk's subject is the human, and a project-local name hiding a
 * cross-project owed card is §30.6's failure at board scale. Both halves apply
 * the same rule: none.
 */
describe("board store — the waiting queue is not narrowed by board filters", () => {
  const question = (over = {}) => ({
    id: "a1",
    identifier: "TD-A",
    title: "Needs an answer",
    status: "awaiting",
    awaiting_reason: "E1",
    version: 1,
    priority: "high",
    labels: ["UI"],
    assignee: { display_name: "elon", kind: "claude" },
    ...over,
  });
  const delivered = (over = {}) => ({
    id: "o1",
    identifier: "TD-1",
    title: "Delivered",
    status: "in_review",
    delivery_round: 1,
    parent_id: null,
    review_of_id: null,
    review_round: null,
    acceptance_mode: "human",
    // TP-0242 — the board's derived answer; the queue reads it.
    acceptance_ready: true,
    version: 1,
    labels: [],
    assignee: { display_name: "elon", kind: "claude" },
    ...over,
  });
  const clearBoardFilters = (mod) => {
    mod.writeStatusFilter([]);
    mod.writePriorityFilter("all");
    mod.board.filters.label = "all";
    mod.board.filters.search = "";
  };

  it("keeps a waiting card in the queue and in the count with a status, priority, label or search filter active", async () => {
    const mod = await freshBoard();
    clearBoardFilters(mod);
    mod.board.inboxTasks = [question()];

    const boardFilters = [
      ["status", () => mod.writeStatusFilter(["todo"])],
      ["priority", () => mod.writePriorityFilter("low")],
      ["label", () => (mod.board.filters.label = "infra")],
      ["search", () => (mod.board.filters.search = "no such card")],
    ];
    for (const [name, apply] of boardFilters) {
      clearBoardFilters(mod);
      apply();
      assert.equal(mod.visibleTasks.value.length, 0, `the ${name} filter hides the card from the board`);
      assert.equal(mod.waitingTasks.value.length, 1, `the ${name} filter does not narrow the queue`);
      assert.deepEqual(mod.waitingTasks.value.map((task) => task.id), ["a1"], `the ${name} filter does not narrow the queue`);
      assert.equal(mod.waitingCount.value, 1, `the ${name} filter does not narrow the nav count`);
    }
  });

  it("neither half is narrowed — by a board filter or by the sidebar's assignee", async () => {
    const mod = await freshBoard();
    clearBoardFilters(mod);
    mod.board.inboxTasks = [question(), delivered()];

    assert.deepEqual(mod.waitingTasks.value.map((task) => task.id), ["a1"]);
    assert.deepEqual(mod.acceptanceTasks.value.map((task) => task.id), ["o1"]);
    assert.equal(mod.waitingCount.value, 2, "the count reads the two derivations the view reads");

    for (const name of ["elon", "jobs", "agent", "human", "me"]) {
      mod.writeAssigneeFilter(name);
      assert.deepEqual(mod.waitingTasks.value.map((task) => task.id), ["a1"], `the ${name} narrowing does not reach the question half`);
      assert.deepEqual(mod.acceptanceTasks.value.map((task) => task.id), ["o1"], `the ${name} narrowing does not reach the acceptance half`);
      assert.equal(mod.waitingCount.value, 2, `the ${name} narrowing does not shrink the pill`);
    }

    mod.writeAssigneeFilter("all");
    assert.deepEqual(mod.waitingTasks.value.map((task) => task.id), ["a1"]);
    assert.deepEqual(mod.acceptanceTasks.value.map((task) => task.id), ["o1"]);
    assert.equal(mod.waitingCount.value, 2);
  });

  it("no filter changes the queue", async () => {
    const mod = await freshBoard();
    clearBoardFilters(mod);
    mod.board.inboxTasks = [question(), delivered()];
    assert.equal(mod.waitingCount.value, 2);

    mod.writeStatusFilter(["backlog"]);
    assert.equal(mod.waitingCount.value, 2, "a status filter changes the board, not the queue");
    mod.writePriorityFilter("urgent");
    assert.equal(mod.waitingCount.value, 2, "a priority filter changes the board, not the queue");
    mod.board.filters.label = "infra";
    assert.equal(mod.waitingCount.value, 2, "a label filter changes the board, not the queue");
    mod.board.filters.search = "no such card";
    assert.equal(mod.waitingCount.value, 2, "a search changes the board, not the queue");

    mod.writeAssigneeFilter("jobs");
    assert.equal(mod.waitingCount.value, 2, "nor does the assignee condition (TP-0661: the desk is the human's own)");
  });
});

/* ------------------------------------------ the inbox desk reads the whole board */

/**
 * TP-0661 — the waiting queue is the board-wide inbox desk. Its reading is one
 * non-terminal read **without** `project_id` (`active=1`), kept across project
 * switches, re-read on the event burst. The per-project active read (presence,
 * rosters, the feed anchor) is untouched, and the queue's derivations lose the
 * sidebar's assignee narrowing: the desk's subject is the human, and a
 * project-local name silently hiding a cross-project owed item is §30.6's
 * invisible-narrowing failure at board scale.
 */
describe("board store — the inbox desk reads the whole board (TP-0661)", () => {
  const waitingRow = (over = {}) => ({
    id: "w1",
    identifier: "QT-9",
    title: "Waits in another project",
    status: "awaiting",
    awaiting_reason: "E1",
    project_id: "p2",
    labels: [],
    ...over,
  });
  const ids = (tasks) => tasks.map((task) => task.id);
  const inboxCalls = (calls) => calls.filter((call) => queryOf(call.url).get("active") === "1");
  /** The per-project active read: same limit, but scoped and un-tagged. */
  const scopedCalls = (calls) => activeCalls(calls).filter((call) => queryOf(call.url).get("active") === null);

  it("reads the non-terminal set once without project_id, tagged active=1", async () => {
    const { board, loadTasks } = await freshBoard();
    board.currentProjectId = "p1";
    const calls = installFetch({
      "GET /api/v1/tasks": (call) => {
        const params = queryOf(call.url);
        if (params.get("limit") === "5000" && params.get("active") === "1") {
          return ok({ tasks: [waitingRow()], total: 1 });
        }
        if (params.get("limit") === "5000") return ok({ tasks: [], total: 0 });
        const status = params.getAll("status")[0];
        return ok({ tasks: [], total: 0 });
      },
    });

    await loadTasks();
    await settle();

    assert.equal(inboxCalls(calls).length, 1, "one inbox read");
    const inbox = queryOf(inboxCalls(calls)[0].url);
    assert.equal(inbox.get("project_id"), null, "the inbox read is not scoped to a project");
    assert.equal(inbox.get("include_archived"), "0");
    assert.equal(board.inboxLoaded, true);
    assert.deepEqual(ids(board.inboxTasks), ["w1"], "the inbox holds another project's waiting card");
  });

  it("a project switch does not reset or re-read the inbox reading", async () => {
    const { board, loadTasks, selectProject } = await freshBoard();
    board.currentProjectId = "p1";
    const calls = installFetch({
      "GET /api/v1/tasks": (call) => {
        const params = queryOf(call.url);
        if (params.get("limit") === "5000" && params.get("active") === "1") {
          return ok({ tasks: [waitingRow()], total: 1 });
        }
        return ok({ tasks: [], total: 0 });
      },
      "GET /api/v1/projects": () => ok({ projects: [{ id: "p1" }, { id: "p2" }] }),
    });

    await loadTasks();
    await settle();
    await selectProject("p2");
    await settle();

    assert.equal(board.inboxLoaded, true, "the reading survives the switch");
    assert.deepEqual(ids(board.inboxTasks), ["w1"], "the desk is not another project's reading to withdraw");
    assert.equal(inboxCalls(calls).length, 1, "no second inbox read for the switch");
  });

  it("the queue derivations, the pill and the per-project counts read the inbox set, across projects", async () => {
    const { board, waitingTasks, acceptanceTasks, waitingCount, waitingByProject } = await freshBoard();
    board.currentProjectId = "p1";
    board.inboxTasks = [
      waitingRow(),
      waitingRow({
        id: "w2",
        identifier: "QS-1",
        project_id: "p3",
        status: "in_review",
        delivery_round: 1,
        acceptance_mode: "human",
        acceptance_ready: true,
      }),
    ];

    assert.deepEqual(ids(waitingTasks.value), ["w1"], "the question half reads the inbox");
    assert.deepEqual(ids(acceptanceTasks.value), ["w2"], "the acceptance half reads the inbox");
    assert.equal(waitingCount.value, 2, "the pill is the desk's own count, board-wide");
    assert.equal(waitingByProject.value.get("p2"), 1);
    assert.equal(waitingByProject.value.get("p3"), 1);
    assert.equal(waitingByProject.value.get("p1") ?? 0, 0);
  });

  it("closing a cross-project acceptance card from the drawer drops it from inboxTasks immediately", async () => {
    const { board, moveTask, acceptanceTasks, waitingCount } = await freshBoard();
    board.currentProjectId = "p1";
    board.loaded = true;
    const foreign = waitingRow({
      id: "w2",
      identifier: "QS-1",
      project_id: "p2",
      status: "in_review",
      delivery_round: 1,
      acceptance_mode: "human",
      acceptance_ready: true,
    });
    board.inboxTasks = [foreign];
    board.inboxLoaded = true;
    board.detail = { task: foreign, comments: [], activities: [], relations: {}, sessions: [], reports: [], attachments: [] };
    installFetch({
      "POST /api/v1/tasks/QS-1/move": () =>
        ok({ task: { ...foreign, status: "done", acceptance_ready: false, version: 2 } }),
    });

    await moveTask(foreign, "done");
    assert.deepEqual(ids(acceptanceTasks.value), [], "the accepted card leaves the desk immediately");
    assert.equal(waitingCount.value, 0);
    assert.equal(board.detail.task.status, "done", "the open drawer adopts the cross-project move");
    assert.deepEqual(ids(board.tasks), [], "the foreign card never leaks into currentProject's board.tasks");
  });

  it("the sidebar assignee narrowing does not narrow the queue or the pill", async () => {
    const { board, writeAssigneeFilter, waitingTasks, waitingCount } = await freshBoard();
    board.currentProjectId = "p1";
    board.inboxTasks = [waitingRow({ assignee: { display_name: "elon", kind: "claude" } })];

    assert.equal(waitingCount.value, 1);
    for (const name of ["jobs", "agent", "human", "me"]) {
      writeAssigneeFilter(name);
      assert.deepEqual(ids(waitingTasks.value), ["w1"], `the ${name} narrowing does not hide the owed card`);
      assert.equal(waitingCount.value, 1, `the ${name} narrowing does not shrink the pill`);
    }
    writeAssigneeFilter("all");
  });

  it("a capped inbox read is stated, and a failed one is not a page failure", async () => {
    const { board, loadTasks } = await freshBoard();
    board.currentProjectId = "p1";
    let answer = ok({ tasks: [], total: 6000 });
    installFetch({
      "GET /api/v1/tasks": (call) => {
        const params = queryOf(call.url);
        if (params.get("limit") === "5000" && params.get("active") === "1") return answer;
        return ok({ tasks: [], total: 0 });
      },
    });

    await loadTasks();
    await settle();
    assert.equal(board.inboxLoaded, true);
    assert.equal(board.inboxIncomplete, true, "a capped desk read is stated");
    assert.equal(board.error, null);
  });

  it("a failed inbox read keeps the page clean and names the missing desk", async () => {
    const { board, loadTasks } = await freshBoard();
    board.currentProjectId = "p1";
    installFetch({
      "GET /api/v1/tasks": (call) => {
        const params = queryOf(call.url);
        if (params.get("limit") === "5000" && params.get("active") === "1") return failure(500, "INTERNAL", "boom");
        return ok({ tasks: [], total: 0 });
      },
    });

    await loadTasks();
    await settle();
    assert.equal(board.inboxLoaded, false);
    assert.equal(board.inboxIncomplete, true, "the banner names the missing desk");
    assert.equal(board.error, null, "a desk failure is not a page-level failure");
  });
});

describe("board store — a blocked decision joins the question half", () => {
  const held = (over = {}) => ({
    id: "b1",
    identifier: "TD-B",
    title: "Held for a decision",
    status: "blocked",
    blocked_reason: "decision",
    version: 1,
    labels: [],
    assignee: { display_name: "elon", kind: "claude" },
    ...over,
  });

  it("lists a blocked decision, not a resource block, and no filter narrows it", async () => {
    const mod = await freshBoard();
    mod.board.currentProjectId = "p1";
    mod.board.inboxTasks = [held(), held({ id: "b2", identifier: "TD-C", blocked_reason: "resource" })];
    assert.deepEqual(mod.waitingTasks.value.map((task) => task.id), ["b1"]);
    assert.equal(mod.waitingCount.value, 1);

    mod.writeStatusFilter(["todo"]);
    assert.equal(mod.visibleTasks.value.length, 0, "the status filter owns the board view");
    assert.deepEqual(mod.waitingTasks.value.map((task) => task.id), ["b1"], "…not the queue");
    assert.equal(mod.waitingCount.value, 1);

    mod.writeAssigneeFilter("jobs");
    assert.deepEqual(mod.waitingTasks.value.map((task) => task.id), ["b1"], "no narrowing reaches the desk (TP-0661)");
  });

  it("loads the hold question for the blocked row", async () => {
    const mod = await freshBoard();
    mod.board.currentProjectId = "p1";
    mod.writeStatusFilter(["all"]);
    mod.board.inboxTasks = [held()];
    const calls = installFetch({
      "GET /api/v1/tasks/TD-B/comments": () =>
        ok({ comments: [{ id: "c1", kind: "question", body: "Decide.", created_at: "2026-01-01T00:00:00Z" }] }),
    });
    await mod.loadWaitingPayloads();
    assert.equal(calls.length, 1);
    assert.equal(mod.board.waitingPayload.b1.body, "Decide.");
  });
});

/* --------------------------------- the shared confirmation (TP-0125) */

describe("web/confirm — one destructive gate", () => {
  let seq = 0;
  const freshConfirm = () => import(`../../web/src/stores/confirm.js?fresh=${++seq}`);

  it("opens with the requested keys and runs the write once on accept", async () => {
    const { askConfirm, acceptConfirm, confirm } = await freshConfirm();
    let runs = 0;
    askConfirm({
      titleKey: "t",
      bodyKey: "b",
      actionKey: "a",
      run: async () => {
        runs += 1;
      },
    });
    assert.equal(confirm.open, true);
    assert.equal(confirm.titleKey, "t");
    assert.equal(await acceptConfirm(), true);
    assert.equal(runs, 1);
    assert.equal(confirm.open, false, "a completed write closes the dialog");
    assert.equal(confirm.run, null, "and forgets the write");
  });

  it("dismisses without running, and ignores a dismissal while busy", async () => {
    const { askConfirm, dismissConfirm, confirm } = await freshConfirm();
    let runs = 0;
    askConfirm({ titleKey: "t", bodyKey: "b", actionKey: "a", run: () => { runs += 1; } });
    confirm.busy = true;
    assert.equal(dismissConfirm(), false, "busy ignores dismiss");
    assert.equal(confirm.open, true);
    confirm.busy = false;
    assert.equal(dismissConfirm(), true);
    assert.equal(confirm.open, false);
    assert.equal(runs, 0);
  });

  it("rethrows the write's failure after closing, so its owner can surface it", async () => {
    const { askConfirm, acceptConfirm, confirm } = await freshConfirm();
    askConfirm({
      titleKey: "t",
      bodyKey: "b",
      actionKey: "a",
      run: async () => {
        throw new Error("refused");
      },
    });
    await assert.rejects(() => acceptConfirm(), /refused/);
    assert.equal(confirm.open, false, "the dialog closes on a refusal too");
    assert.equal(confirm.busy, false);
  });

  it("a second press while busy does not run the write twice", async () => {
    const { askConfirm, acceptConfirm, confirm } = await freshConfirm();
    let runs = 0;
    let release;
    askConfirm({
      titleKey: "t",
      bodyKey: "b",
      actionKey: "a",
      run: () =>
        new Promise((resolve) => {
          runs += 1;
          release = resolve;
        }),
    });
    const first = acceptConfirm();
    assert.equal(await acceptConfirm(), false, "the busy dialog refuses a second accept");
    assert.equal(confirm.busy, true);
    release();
    assert.equal(await first, true);
    assert.equal(runs, 1);
  });
});

