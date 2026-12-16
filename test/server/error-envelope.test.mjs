/**
 * The two halves of T-20261014-152924, over the **real HTTP surface**.
 *
 * This is the layer the board actually talks to (`web/src/services/api.js` →
 * `POST /api/v1/tasks/:ref/move`), so it is the layer where the report has to
 * hold: a drag that used to end in a raw SQLite sentence must end in a 200 with
 * a released claim, and every refusal that *does* come back must carry a message
 * a reader can act on.
 *
 *   ③ — no error envelope's `message` contains storage-engine text
 *        (`/constraint failed|SQLITE|SqliteError|NOT NULL constraint|UNIQUE
 *        constraint/`). The engine's own words stay on `details.sqlite` and the
 *        server log.
 *   ② — the reported sequence (`in_progress → todo → backlog`) completes, and
 *        the card that lands in `backlog` carries `claimed_by: null`.
 *
 * The failures driven below are the ones real routes can produce — the mapper's
 * branches are enumerated directly in
 * `test/core/storage/sqlite-errors.test.mjs`, and the state that would reach the
 * backlog CHECK is reachable only by a foreign writer
 * (`test/contract/invariants.test.mjs`).
 */

import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import net from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { after, before, describe, it } from "node:test";
import { rmSyncSafe } from "../helpers/cross-platform.mjs";

import { DomainError } from "../../src/foundation/errors.mjs";
import { createTaskd } from "../../src/server/index.mjs";

/** The acceptance-③ predicate, spelled exactly as the card spells it. */
const ENGINE_TEXT = /constraint failed|SQLITE|SqliteError|NOT NULL constraint|UNIQUE constraint/;

const tempDirs = [];
const matrixBoards = [];
let taskd;
let base;

before(async () => {
  const dir = mkdtempSync(join(tmpdir(), "meerkat-taskpanel-envelope-"));
  tempDirs.push(dir);
  taskd = await createTaskd({ dataDir: dir, host: "127.0.0.1", port: 0, env: {} });
  base = taskd.url;
});

after(async () => {
  if (taskd) await taskd.close();
  for (const board of matrixBoards) await board.close();
  for (const dir of tempDirs) rmSyncSafe(dir);
});

const asAgent = (id) => ({ "x-taskctl-actor": JSON.stringify({ kind: "agent", id }) });

async function call(method, path, body, headers = {}) {
  const response = await fetch(`${base}${path}`, {
    method,
    headers: { "content-type": "application/json", ...headers },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const text = await response.text();
  return { status: response.status, body: text === "" ? null : JSON.parse(text) };
}

const dataOf = (result) => {
  assert.equal(result.body.ok, true, JSON.stringify(result.body));
  return result.body.data;
};

/** A project to hang the cards on (created once, reused by every case). */
async function project(name, id) {
  const created = await call("POST", "/api/v1/projects", { id, name });
  if (created.body.ok) return dataOf(created).project.id;
  // Already there (a second run in the same process) — read it back.
  const list = dataOf(await call("GET", "/api/v1/projects"));
  return list.projects.find((entry) => entry.name === name).id;
}

describe("server/error-envelope — ③ engine text never reaches a message", () => {
  it("answers every refusing route with a readable sentence", async () => {
    const projectId = await project("Envelope", "env");
    const card = dataOf(await call("POST", "/api/v1/tasks", { project_id: projectId, title: "Seed" })).task;
    // The routing lock only exists on an *assigned* card: an unassigned one is
    // an open pool (domain/claim.mjs#isAssignee).
    const assigned = dataOf(
      await call("POST", "/api/v1/tasks", { project_id: projectId, title: "For linus", assignee: "linus" }),
    ).task;

    /** `[label, method, path, body, headers]` — one real refusal per family. */
    const refusals = [
      // NOT_FOUND: a card that does not exist.
      ["unknown card", "GET", "/api/v1/tasks/NOPE-0001", undefined, {}],
      ["unknown project task", "POST", "/api/v1/tasks", { project_id: "nope", title: "x" }, {}],
      // INVALID_TRANSITION: the whitelist, in words.
      ["illegal move", "POST", `/api/v1/tasks/${card.identifier}/move`, { to: "done" }, {}],
      // REPORT_REQUIRED: the delivery gate.
      ["delivery gate", "POST", `/api/v1/tasks/${card.identifier}/move`, { to: "in_review" }, {}],
      // IDENTIFIER_CONFLICT: a duplicate identifier, through the unique index.
      [
        "duplicate identifier",
        "POST",
        "/api/v1/tasks",
        { project_id: projectId, title: "Dup", identifier: card.identifier },
        {},
      ],
      // VALIDATION_FAILED from a body the router refuses before any handler.
      ["malformed body", "POST", "/api/v1/tasks", { project_id: projectId }, { "content-type": "application/json" }],
      // not_assignee: the routing lock.
      [
        "routing lock",
        "POST",
        `/api/v1/tasks/${assigned.identifier}/move`,
        { to: "in_progress" },
        asAgent("somebody-else"),
      ],
    ];

    for (const [label, method, path, body, headers] of refusals) {
      // A malformed body is sent as text so the router's own reader refuses it.
      const result =
        label === "malformed body"
          ? await fetch(`${base}${path}`, { method, headers, body: "{not json" }).then(async (r) => ({
              status: r.status,
              body: JSON.parse(await r.text()),
            }))
          : await call(method, path, body, headers);

      assert.ok(result.status >= 400, `${label}: expected a refusal, got ${result.status}`);
      assert.equal(result.body.ok, false, label);
      const { message, code } = result.body.error;
      assert.equal(typeof message, "string", label);
      assert.equal(ENGINE_TEXT.test(message), false, `${label} (${code}): ${message}`);
      assert.notEqual(message.trim(), "", label);
    }
  });
});

describe("server/error-envelope — ② Terry's drag, end to end", () => {
  it("moves a claimed card back to Backlog and leaves no claim behind", async () => {
    const projectId = await project("Terry", "ter");
    const card = dataOf(await call("POST", "/api/v1/tasks", { project_id: projectId, title: "Claimed work" })).task;
    assert.equal(card.status, "todo");
    assert.equal(card.claimed_by, null);

    // 1. Claim it — the same request a `todo → in_progress` drag sends.
    const claimed = dataOf(
      await call("POST", `/api/v1/tasks/${card.identifier}/move`, { to: "in_progress" }, asAgent("linus")),
    ).task;
    assert.equal(claimed.status, "in_progress");
    // claimed_by is an actor id since 0020; the wire's ref carries the name.
    assert.equal(claimed.claimed_by_actor.display_name, "linus");
    assert.equal(typeof claimed.heartbeat_at, "string");

    // 2. Drag it back to Todo. This is the leg that used to leave the lock.
    const todo = dataOf(await call("POST", `/api/v1/tasks/${card.identifier}/move`, { to: "todo" }, asAgent("linus"))).task;
    assert.equal(todo.status, "todo");
    assert.equal(todo.claimed_by, null);
    assert.equal(todo.claimed_at, null);
    assert.equal(todo.heartbeat_at, null);

    // 3. Drag it to Backlog — legal from `todo`, and the write the CHECK used to
    //    refuse with `CHECK constraint failed: claimed_by IS NULL OR status <>
    //    'backlog'`.
    const backlog = await call("POST", `/api/v1/tasks/${card.identifier}/move`, { to: "backlog" }, asAgent("linus"));
    assert.equal(backlog.status, 200, JSON.stringify(backlog.body));
    const stored = dataOf(backlog).task;
    assert.equal(stored.status, "backlog");
    assert.equal(stored.claimed_by, null);

    // ...and the row the service reads back agrees with the row it returned.
    const reread = dataOf(await call("GET", `/api/v1/tasks/${card.identifier}`)).task;
    assert.equal(reread.status, "backlog");
    assert.equal(reread.claimed_by, null);
  });
});

// ---------------------------------------------------------------------------
// The fault-injection matrix, taskd request surface (TP-0335)
// ---------------------------------------------------------------------------
//
// Each cell injects one fault class at a real boundary, drives it over the real
// HTTP surface, and asserts all three things the evolution criterion asks for:
// the process keeps serving, exactly one structured record describes the
// injection, and no `process_crash` happened.

/** A board whose raw log records are collected for the matrix assertions. */
async function matrixBoard(events, options = {}) {
  const dir = mkdtempSync(join(tmpdir(), "meerkat-envelope-matrix-"));
  tempDirs.push(dir);
  const board = await createTaskd({
    dataDir: dir,
    host: "127.0.0.1",
    port: 0,
    env: {},
    logger: (record) => events.push(record),
    ...options,
  });
  matrixBoards.push(board);
  return board;
}

/** Poll until `predicate()` holds; the server writes records asynchronously. */
async function waitFor(predicate, timeoutMs = 2_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return true;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  return false;
}

const recordsOf = (events, event, path) =>
  events.filter((record) => record.event === event && (path === undefined || record.path === path));

describe("server/error-envelope — the fault-injection matrix (taskd)", () => {
  it("A2 · a connection dying mid-body is one error record and the board keeps serving", async () => {
    // The async-rejection class on the request surface: the body reader's
    // promise rejects from the connection's own `error`, which the server's one
    // exit catches. No handler returns a promise today, so the connection is
    // the real asynchronous boundary.
    const events = [];
    const board = await matrixBoard(events);
    const url = new URL(board.url);

    await new Promise((resolve, reject) => {
      const socket = net.connect(Number(url.port), url.hostname, () => {
        // Promise half a body and hang up: `readJsonBody` never resolves.
        socket.write(
          [
            "POST /api/v1/tasks HTTP/1.1",
            "Host: local",
            "Content-Type: application/json",
            "Content-Length: 64",
            "",
            '{"project_id":',
          ].join("\r\n"),
        );
        setTimeout(() => {
          socket.destroy();
          resolve();
        }, 50);
      });
      socket.on("error", reject);
    });

    assert.ok(
      await waitFor(() => recordsOf(events, "request_failed", "/api/v1/tasks").length > 0),
      "the rejected body read is recorded",
    );
    const failures = recordsOf(events, "request_failed");
    assert.equal(failures.length, 1, `exactly one failure record: ${JSON.stringify(failures)}`);
    assert.equal(failures[0].level, "error");
    assert.equal(failures[0].code, "VALIDATION_FAILED");
    assert.equal(recordsOf(events, "process_crash").length, 0, "a dropped connection is never a crash");

    // The process is alive and serving: a second, ordinary request answers.
    const health = await fetch(`${board.url}/health`);
    assert.equal(health.status, 200);
  });

  it("A4 · each malformed input is one refusal record and the next request is served", async () => {
    const events = [];
    const board = await matrixBoard(events);
    const post = (body) =>
      fetch(`${board.url}/api/v1/tasks`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body,
      });

    const cases = [
      {
        label: "body is not JSON",
        run: () => post("{not json"),
        status: 400,
        code: "VALIDATION_FAILED",
        path: "/api/v1/tasks",
        failures: 0,
      },
      {
        // TP-0346: a mangled request target is the caller's error, so the same
        // refusal class as a malformed body — 400, not the 500 A4 first froze.
        label: "malformed percent-encoding in the path",
        run: () => fetch(`${board.url}/api/v1/tasks/%ZZ`),
        status: 400,
        code: "VALIDATION_FAILED",
        path: "/api/v1/tasks/%ZZ",
        failures: 0,
      },
      {
        // `URLSearchParams` tolerates what it cannot decode, so the query half
        // needs the same refusal (the parser alone would answer 200).
        label: "malformed percent-encoding in the query string",
        run: () => fetch(`${board.url}/api/v1/tasks?limit=%ZZ`),
        status: 400,
        code: "VALIDATION_FAILED",
        path: "/api/v1/tasks",
        failures: 0,
      },
      {
        // Syntactically valid escape, invalid UTF-8: only decoding tells.
        label: "percent-encoding that does not decode as UTF-8",
        run: () => fetch(`${board.url}/api/v1/tasks/%E0%A4`),
        status: 400,
        code: "VALIDATION_FAILED",
        path: "/api/v1/tasks/%E0%A4",
        failures: 0,
      },
      {
        label: "body past the ceiling",
        run: () => post(JSON.stringify({ project_id: "x", title: "a".repeat(1_100 * 1_024) })),
        status: 413,
        code: "VALIDATION_FAILED",
        path: "/api/v1/tasks",
        failures: 0,
      },
    ];

    for (const one of cases) {
      const before = events.length;
      const response = await one.run();
      const body = JSON.parse(await response.text());
      assert.equal(response.status, one.status, one.label);
      assert.equal(body.ok, false, one.label);
      assert.equal(body.error.code, one.code, one.label);
      assert.equal(typeof body.error.message, "string", one.label);
      assert.ok(body.error.message.trim() !== "", one.label);

      await waitFor(() => events.length > before);
      const records = events.slice(before);
      const lines = records.filter((record) => record.event === "request");
      assert.equal(lines.length, 1, `${one.label}: one request line`);
      // TP-0356: the refusal is still ordinary traffic — the line records the
      // status the caller got and the path it asked for.
      assert.equal(lines[0].status, one.status, `${one.label}: the request line carries the status`);
      assert.equal(lines[0].path, one.path, `${one.label}: the request line carries the path`);
      assert.equal(
        records.filter((record) => record.event === "request_failed").length,
        one.failures,
        `${one.label}: the 5xx owner records only a server-side failure`,
      );

      const next = await fetch(`${board.url}/api/v1/tasks`);
      assert.equal(next.status, 200, `${one.label}: the next request is served`);
      // The liveness probe is not collateral: it still answers after a mangled
      // target, which is what a restarting client watches.
      const health = await fetch(`${board.url}/health`);
      assert.equal(health.status, 200, `${one.label}: /health keeps answering`);
    }

    assert.equal(recordsOf(events, "process_crash").length, 0);
  });

  it("A5 · a single SQLITE/IO failure is one error record and the retry is served", async () => {
    const events = [];
    const board = await matrixBoard(events);

    const call = (method, path, body) =>
      fetch(`${board.url}${path}`, {
        method,
        headers: { "content-type": "application/json" },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      });
    await call("POST", "/api/v1/projects", { id: "fio", name: "Fio" });
    const created = await call("POST", "/api/v1/tasks", { project_id: "fio", title: "One shot" });
    const { task } = (await created.json()).data;

    // One call at the db boundary fails the way the storage mapper reports an
    // `SQLITE_IOERR`; the next call reaches the real repository.
    const repos = board.board.repos;
    const real = repos.attachments.listByTask;
    repos.attachments.listByTask = () => {
      repos.attachments.listByTask = real;
      throw new DomainError("DB_UNAVAILABLE", {
        details: { sqlite: "SQLITE_IOERR: disk I/O error" },
      });
    };

    const failed = await call("GET", `/api/v1/tasks/${task.identifier}`);
    assert.equal(failed.status, 503);
    const failedBody = await failed.json();
    assert.equal(failedBody.ok, false);
    assert.equal(failedBody.error.code, "DB_UNAVAILABLE");
    assert.equal(ENGINE_TEXT.test(failedBody.error.message), false, "engine words stay in details");
    assert.match(JSON.stringify(failedBody.error.details), /SQLITE_IOERR/);

    assert.ok(await waitFor(() => recordsOf(events, "request_failed").length > 0));
    const failures = recordsOf(events, "request_failed");
    assert.equal(failures.length, 1, "one failure is one record");
    assert.equal(failures[0].level, "error");
    assert.equal(recordsOf(events, "process_crash").length, 0);

    // The one-shot failure is over: the retry is a normal 200.
    const retry = await call("GET", `/api/v1/tasks/${task.identifier}`);
    assert.equal(retry.status, 200);
    const retried = (await retry.json()).data;
    assert.equal(retried.task.identifier, task.identifier);
    assert.equal(recordsOf(events, "request_failed").length, 1, "the retry adds no failure record");
  });
});
