/**
 * `live_session` — the card wire's derived "a conversation is running now".
 *
 * The field is not a column and not a second status source: it is true exactly
 * when the card has an `agent_sessions` row with `status='running'` whose
 * recorded pid is alive (`process.kill(pid, 0)`; `ESRCH` dead, `EPERM` alive,
 * anything else "not proven"). A claim, a heartbeat or a closed row is **not**
 * live — the board's whole point is separating "claimed" from "running".
 *
 * These tests drive the real HTTP surface (the same one the CLI uses), so they
 * also pin the list read's batched derivation against the single-card read.
 */

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { after, before, describe, it } from "node:test";

import { createTaskd } from "../../src/server/index.mjs";

const PROJECT = "live";

/** A pid that no process owns: a child that has already exited and been reaped. */
function deadPid() {
  const child = spawnSync(process.execPath, ["-e", ""], { encoding: "utf8" });
  assert.equal(child.status, 0);
  assert.ok(Number.isInteger(child.pid) && child.pid > 1);
  return child.pid;
}

const tempDirs = [];
let taskd;
let base;

before(async () => {
  const dir = mkdtempSync(join(tmpdir(), "meerkat-taskpanel-live-session-"));
  tempDirs.push(dir);
  taskd = await createTaskd({ dataDir: dir, host: "127.0.0.1", port: 0, env: {} });
  base = taskd.url;
});

after(async () => {
  if (taskd) await taskd.close();
  for (const dir of tempDirs) rmSync(dir, { recursive: true, force: true });
});

async function call(method, path, body) {
  const response = await fetch(`${base}${path}`, {
    method,
    headers: { "content-type": "application/json" },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const text = await response.text();
  return { status: response.status, body: text === "" ? null : JSON.parse(text) };
}

function dataOf(result) {
  assert.equal(result.body.ok, true, JSON.stringify(result.body));
  return result.body.data;
}

async function createCard(title, extra = {}) {
  return dataOf(
    await call("POST", "/api/v1/tasks", { project_id: PROJECT, title, status: "todo", ...extra }),
  ).task;
}

async function readCard(ref) {
  return dataOf(await call("GET", `/api/v1/tasks/${ref}`)).task;
}

/** Register a session row on the card; `pid` is omitted when `undefined`. */
async function registerSession(ref, { seg = "worker", owner = "linus", status = "running", pid, sessionId = "s-1" } = {}) {
  const body = { seg, owner, owner_kind: "claude", session_id: sessionId, status };
  if (pid !== undefined) body.pid = pid;
  return dataOf(await call("POST", `/api/v1/tasks/${ref}/sessions`, body)).session;
}

describe("server/live-session — the derived wire field", () => {
  before(async () => {
    dataOf(await call("POST", "/api/v1/projects", { id: PROJECT, name: "Live sessions" }));
  });

  it("is false with no session at all, even on a claimed card", async () => {
    const card = await createCard("Claimed but not running");
    // A claim alone is not a session: the board must still show it as not live.
    dataOf(await call("POST", `/api/v1/tasks/${card.identifier}/claim`, {}));
    const wire = await readCard(card.identifier);
    assert.equal(wire.status, "in_progress");
    assert.equal(wire.live_session, false);
  });

  it("is false when the row is closed, even with a live pid", async () => {
    const card = await createCard("Ended conversation");
    await registerSession(card.identifier, { status: "closed", pid: process.pid });
    assert.equal((await readCard(card.identifier)).live_session, false);
  });

  it("is false when the row is running but its pid is gone", async () => {
    const card = await createCard("Dead process");
    await registerSession(card.identifier, { pid: deadPid() });
    assert.equal((await readCard(card.identifier)).live_session, false);
  });

  it("is false when the running row records no pid (nothing can prove it live)", async () => {
    const card = await createCard("No pid recorded");
    await registerSession(card.identifier);
    assert.equal((await readCard(card.identifier)).live_session, false);
  });

  it("is true when the current row is running and its pid is alive", async () => {
    const card = await createCard("Actually running");
    await registerSession(card.identifier, { pid: process.pid });
    assert.equal((await readCard(card.identifier)).live_session, true);

    // Closing the conversation clears it — the SSE frame the browser receives
    // is only a signal to re-read this same field.
    dataOf(await call("POST", `/api/v1/tasks/${card.identifier}/sessions/close`, { seg: "worker", owner: "linus" }));
    assert.equal((await readCard(card.identifier)).live_session, false);
  });

  it("carries the same value on the batched list read, per card", async () => {
    const live = await createCard("Live in the list");
    const idle = await createCard("Idle in the list");
    await registerSession(live.identifier, { owner: "turing", sessionId: "s-list", pid: process.pid });

    const listed = dataOf(await call("GET", `/api/v1/tasks?project_id=${PROJECT}`)).tasks;
    const byRef = new Map(listed.map((task) => [task.identifier, task]));
    assert.equal(byRef.get(live.identifier).live_session, true);
    assert.equal(byRef.get(idle.identifier).live_session, false);
  });
});
