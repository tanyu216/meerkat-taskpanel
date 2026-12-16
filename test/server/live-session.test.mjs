/**
 * `live_session` — the card wire's derived "a conversation is running now".
 *
 * The field is not a column and not a second status source: it is true exactly
 * when the card has an `agent_sessions` row with `status='running'` whose
 * recorded pid is still the process the row was registered for (`process.kill(pid,
 * 0)` says it exists, and the platform's start token still matches
 * `meta.pid_start`). A claim, a heartbeat or a closed row is **not** live — the
 * board's whole point is separating "claimed" from "running". A live pid whose
 * token differs is a reused pid: dead to that row.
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
import { rmSyncSafe } from "../helpers/cross-platform.mjs";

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
  for (const dir of tempDirs) rmSyncSafe(dir);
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

  it("is false when the pid is alive but its start token belongs to another process", async () => {
    const card = await createCard("Reused pid");
    const session = await registerSession(card.identifier, { pid: process.pid });
    assert.equal((await readCard(card.identifier)).live_session, true);

    // The row was written for a process whose start token was `1`; the pid now
    // belongs to this (live) test process. No writer can produce that through
    // `registerSession` — it re-reads the token for the pid it is given — so the
    // fixture records the fact directly, which is the external reality it
    // models: the pid survived, the process did not.
    taskd.board.db
      .prepare("UPDATE agent_sessions SET meta_json = ? WHERE id = ?")
      .run(JSON.stringify({ pid_start: "1" }), session.id);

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

/** A minimal SSE reader: collect `data:` payloads until `predicate` holds. */
async function subscribe() {
  const controller = new AbortController();
  const response = await fetch(`${base}/api/v1/events`, {
    signal: controller.signal,
    headers: { accept: "text/event-stream" },
  });
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  const frames = [];
  // One read kept across timeouts: a `Promise.race` that abandons `reader.read()`
  // drops the chunk that read eventually resolves with.
  let pending = null;

  const next = async (predicate, timeoutMs = 4_000) => {
    const deadline = Date.now() + timeoutMs;
    while (!frames.some(predicate)) {
      const remaining = deadline - Date.now();
      if (remaining <= 0) throw new Error(`timed out waiting for an event; saw ${JSON.stringify(frames)}`);
      pending ??= reader.read();
      const chunk = await Promise.race([
        pending,
        new Promise((resolve) => setTimeout(() => resolve(null), Math.min(remaining, 100))),
      ]);
      if (chunk === null) continue;
      pending = null;
      const { value, done } = chunk;
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      let split;
      while ((split = buffer.indexOf("\n\n")) !== -1) {
        const raw = buffer.slice(0, split);
        buffer = buffer.slice(split + 2);
        if (raw.startsWith(":")) continue; // a comment / heartbeat ping
        const dataLine = raw.split("\n").find((line) => line.startsWith("data: "));
        if (dataLine !== undefined) frames.push(JSON.parse(dataLine.slice("data: ".length)));
      }
    }
    return frames.find(predicate);
  };

  return {
    next,
    frames,
    close: () => {
      pending?.catch(() => {});
      controller.abort();
    },
  };
}

describe("server/live-session — the board's own dead-row reaper", () => {
  it("closes a dead row itself and the stream carries the ordinary session_closed frame", async () => {
    const card = await createCard("Dead for a while");
    const session = await registerSession(card.identifier, { pid: deadPid() });
    // Past the daemon's 30 s grace: this row was registered a minute ago.
    taskd.board.db
      .prepare("UPDATE agent_sessions SET ts = ? WHERE id = ?")
      .run(new Date(Date.now() - 60_000).toISOString(), session.id);

    const stream = await subscribe();
    try {
      // The reaper's own entry point, without waiting 15 s for the timer.
      const result = taskd.sessionReaper.run();
      assert.deepEqual(result.reaped.map((row) => row.id), [session.id]);

      // No new event type and no new API: the frame is the one a live writer's
      // `closeSession` would have produced, so the drawer refetches unchanged.
      const frame = await stream.next((f) => f.event === "session_closed" && f.task_id === card.id);
      assert.deepEqual(frame.changes, { sessionId: session.id, status: "failed" });
      assert.equal(frame.actor_kind, "system");
      assert.equal((await readCard(card.identifier)).live_session, false);
    } finally {
      stream.close();
    }
  });
});
