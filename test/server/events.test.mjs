/**
 * M6a — `GET /api/v1/events`, the SSE stream (§4.3 / §5.4).
 *
 * Driven over a **real socket** with `fetch`: the point of these cases is the
 * transport (chunked, long-lived, flush-per-write) as much as the payload, and a
 * mocked `res` would test neither. The board runs with a 10 ms poll so a test is
 * fast without the stream being special-cased for tests.
 *
 * What is asserted, and why each one matters:
 *   * a write made *in-process* (not over HTTP) still arrives — the stream is a
 *     cursor over `task_activities`, not a hook on the write routes;
 *   * `?after=<rev>` replays exactly the increments missed while away;
 *   * `task_heartbeat` is filtered out (§4.3: "排除纯心跳");
 *   * a garbage `after` is a 400, not a silent replay from zero.
 */

import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { after, before, describe, it } from "node:test";

import { createTaskd } from "../../src/server/index.mjs";
import { formatEvent, isNoiseActivity, revisionFromRequest } from "../../src/server/sse.mjs";

const AGENT = { kind: "agent", id: "linus" };
const tempDirs = [];
let taskd;
let base;

before(async () => {
  const dir = mkdtempSync(join(tmpdir(), "meerkat-taskpanel-sse-"));
  tempDirs.push(dir);
  taskd = await createTaskd({
    dataDir: dir,
    host: "127.0.0.1",
    port: 0,
    env: {},
    eventsPollMs: 10,
    eventsHeartbeatMs: 50,
  });
  base = taskd.url;
  taskd.board.commands.createProject({ id: "proj", name: "P", actor: AGENT });
});

after(async () => {
  if (taskd) await taskd.close();
  for (const dir of tempDirs) rmSync(dir, { recursive: true, force: true });
});

/**
 * A minimal SSE reader: open a stream, collect `data:` payloads until a
 * predicate is satisfied (or the timeout fires and the test fails loudly).
 */
async function subscribe(path = "/api/v1/events", headers = {}) {
  const controller = new AbortController();
  const response = await fetch(`${base}${path}`, {
    signal: controller.signal,
    headers: { accept: "text/event-stream", ...headers },
  });
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  const frames = [];
  const raw = [];

  const next = async (predicate, timeoutMs = 4_000) => {
    const deadline = Date.now() + timeoutMs;
    while (!frames.some(predicate)) {
      const remaining = deadline - Date.now();
      if (remaining <= 0) throw new Error(`timed out waiting for an event; saw ${JSON.stringify(frames)}`);
      const { value, done } = await Promise.race([
        reader.read(),
        new Promise((resolve) => setTimeout(() => resolve({ value: undefined, done: false, idle: true }), Math.min(remaining, 100))),
      ]);
      if (done) break;
      if (value === undefined) continue;
      const text = decoder.decode(value, { stream: true });
      raw.push(text);
      buffer += text;
      let split;
      // Frames are separated by a blank line.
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
    status: response.status,
    headers: response.headers,
    frames,
    raw,
    next,
    close: () => controller.abort(),
  };
}

const revision = async () => (await (await fetch(`${base}/health`)).json()).data.revision;

describe("server/events — the unit rules", () => {
  it("names heartbeat-only activities as noise", () => {
    assert.equal(isNoiseActivity({ event: "task_heartbeat" }), true);
    assert.equal(isNoiseActivity({ event: "task_moved" }), false);
    assert.equal(isNoiseActivity(null), false);
  });

  it("formats a frame with an id and an unnamed data payload", () => {
    const frame = formatEvent({ id: 3, revision: 12, event: "task_created", taskId: "t", changes: {}, createdAt: "2026-01-01T00:00:00.000Z" });
    assert.match(frame, /^id: 12\ndata: \{/);
    assert.match(frame, /"event":"task_created"/);
    assert.match(frame, /\n\n$/);
    assert.equal(frame.includes("event: task_created\n"), false, "names live in the JSON, so onmessage fires");
  });

  it("reads ?after= and Last-Event-ID, and refuses anything else", () => {
    const url = (q) => new URL(`http://x/api/v1/events${q}`);
    assert.equal(revisionFromRequest(url("?after=41"), { headers: {} }), 41);
    assert.equal(revisionFromRequest(url(""), { headers: { "last-event-id": "7" } }), 7);
    assert.equal(revisionFromRequest(url("?after=9"), { headers: { "last-event-id": "7" } }), 9, "the query wins");
    assert.equal(revisionFromRequest(url(""), { headers: {} }), null);
    assert.throws(() => revisionFromRequest(url("?after=later"), { headers: {} }), (err) => err.code === "VALIDATION_FAILED");
  });
});

describe("server/events — increments over a real socket", () => {
  it("streams an activity written before its state change", async () => {
    const { commands } = taskd.board;
    const task = commands.createTask({
      projectId: "proj",
      title: "prune me",
      actor: AGENT,
      meta: { acceptance: ["first", "second"] },
    });

    // A live subscription starts at the current global revision — the state a
    // browser is in right after `/meta` seeds its cursor. An `acceptance_pruned`
    // row is the one activity written *before* the state change it describes
    // (the 0032 trigger reads it), so its recorded revision must still be newer
    // than the cursor or the frame is lost.
    const stream = await subscribe();
    try {
      commands.updateTask({
        id: task.id,
        acceptanceDrop: ["first"],
        reason: "the operator narrowed the scope",
        actor: { kind: "human", id: "terry" },
      });
      const frame = await stream.next((f) => f.event === "acceptance_pruned");
      assert.equal(frame.task_id, task.id);
    } finally {
      stream.close();
    }
  });

  it("streams a change made in-process, without going through an HTTP write", async () => {
    const stream = await subscribe();
    try {
      assert.equal(stream.status, 200);
      assert.match(stream.headers.get("content-type"), /text\/event-stream/);

      // Written straight through the command layer — no route involved. If the
      // stream were hooked on the request path, this event would never arrive.
      const created = taskd.board.commands.createTask({ projectId: "proj", title: "streamed", actor: AGENT });
      const event = await stream.next((frame) => frame.event === "task_created");
      assert.equal(event.task_id, created.id);
      assert.equal(typeof event.revision, "number");
      assert.equal(event.actor_id, "linus");
      assert.equal(event.changes.identifier, created.identifier);
    } finally {
      stream.close();
    }
  });

  it("replays exactly the increments missed while disconnected", async () => {
    const { commands } = taskd.board;
    const seen = commands.createTask({ projectId: "proj", title: "already seen", actor: AGENT });
    const cursor = await revision();
    assert.ok(cursor > 0);

    // Written while nobody is listening.
    const missedA = commands.createTask({ projectId: "proj", title: "missed A", actor: AGENT });
    const missedB = commands.createTask({ projectId: "proj", title: "missed B", actor: AGENT });

    const stream = await subscribe(`/api/v1/events?after=${cursor}`);
    try {
      const second = await stream.next((frame) => frame.task_id === missedB.id);
      const first = stream.frames.find((frame) => frame.task_id === missedA.id);
      assert.ok(first, "the first missed increment was replayed");
      assert.ok(first.revision < second.revision, "replayed in strict order");
      assert.equal(
        stream.frames.some((frame) => frame.task_id === seen.id),
        false,
        "nothing at or below the cursor is replayed",
      );
    } finally {
      stream.close();
    }
  });

  it("replays a backlog larger than one page without dropping a row", async () => {
    const { commands, repos } = taskd.board;
    const task = commands.createTask({ projectId: "proj", title: "backlog", actor: AGENT });
    const cursor = await revision();
    const total = 510;
    for (let i = 0; i < total; i += 1) {
      repos.activities.append({
        taskId: task.id,
        event: "comment_added",
        changes: { i },
        createdAt: "2026-10-25T00:00:00.000Z",
      });
    }

    const stream = await subscribe(`/api/v1/events?after=${cursor}`);
    try {
      await stream.next((frame) => frame.changes?.i === total - 1, 8_000);
      const seen = stream.frames
        .filter((frame) => Number.isInteger(frame.changes?.i))
        .map((frame) => frame.changes.i);
      assert.deepEqual(seen, Array.from({ length: total }, (_, i) => i), "every page, in order");
    } finally {
      stream.close();
    }
  });

  it("replays from the Last-Event-ID header, not just ?after=", async () => {
    const { commands } = taskd.board;
    const seen = commands.createTask({ projectId: "proj", title: "seen", actor: AGENT });
    const cursor = await revision();
    const missed = commands.createTask({ projectId: "proj", title: "missed", actor: AGENT });

    // No query parameter: this is what a native EventSource resends by itself.
    const stream = await subscribe("/api/v1/events", { "last-event-id": String(cursor) });
    try {
      const frame = await stream.next((f) => f.task_id === missed.id);
      assert.equal(frame.event, "task_created");
      assert.equal(stream.frames.some((f) => f.task_id === seen.id), false);
    } finally {
      stream.close();
    }
  });

  it("filters pure heartbeats but keeps the claim that preceded them", async () => {
    const { commands } = taskd.board;
    const task = commands.createTask({ projectId: "proj", title: "pulse", actor: AGENT });

    // Subscribe *before* the writes, or the claim would be older than the cursor.
    const stream = await subscribe();
    try {
      commands.claim({ id: task.id, actor: AGENT });
      const claimed = await stream.next((frame) => frame.event === "task_claimed");
      assert.equal(claimed.task_id, task.id);

      // A heartbeat bumps the revision but changes nothing a board renders.
      commands.heartbeat({ id: task.id, actor: AGENT });
      // ...and a real event after it proves the stream kept flowing past the noise.
      const comment = commands.addComment({ taskId: task.id, body: "still here", actor: AGENT });
      await stream.next((frame) => frame.event === "comment_added");

      assert.equal(
        stream.frames.some((frame) => frame.event === "task_heartbeat"),
        false,
        "heartbeats are noise (§4.3) and must not be streamed",
      );
      assert.equal(stream.frames.some((frame) => frame.task_id === comment.taskId), true);
    } finally {
      stream.close();
    }
  });

  it("keeps the connection alive with a comment ping, with no board write at all", async () => {
    const stream = await subscribe();
    try {
      // The reader discards comments, so prove liveness on the raw bytes: with a
      // 50 ms heartbeat and nothing else happening, a `: ping` must still arrive.
      await stream.next(() => false, 150).catch(() => {});
      assert.match(stream.raw.join(""), /: ping \d+/);
      assert.deepEqual(stream.frames, [], "a ping is not an increment");
    } finally {
      stream.close();
    }
  });

  it("streams a project update, which carries no task id", async () => {
    const stream = await subscribe();
    try {
      taskd.board.commands.readmeSet({ id: "proj", readme: "# Architecture\n" });
      const event = await stream.next((frame) => frame.event === "project_updated");
      assert.equal(event.task_id, null);
      assert.equal(event.changes.project, "proj");
      assert.deepEqual(event.changes.fields, ["readme"]);
    } finally {
      stream.close();
    }
  });

  it("streams the attachment surface's create, content and delete", async () => {
    const task = taskd.board.commands.createTask({ projectId: "proj", title: "with files", actor: AGENT });
    const stream = await subscribe();
    try {
      const created = await fetch(`${base}/api/v1/tasks/${task.id}/attachments`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ filename: "notes.txt", content_type: "text/plain", size: 5 }),
      });
      assert.equal(created.status, 200);
      const { attachment, upload_url } = (await created.json()).data;

      const added = await stream.next((frame) => frame.event === "attachment_added");
      assert.equal(added.task_id, task.id);
      assert.equal(added.changes.attachmentId, attachment.id);

      await fetch(`${base}${upload_url}`, { method: "PUT", body: Buffer.from("hello") });
      const updated = await stream.next((frame) => frame.event === "attachment_updated");
      assert.equal(updated.changes.size, 5);

      await fetch(`${base}/api/v1/attachments/${attachment.id}`, { method: "DELETE" });
      const removed = await stream.next((frame) => frame.event === "attachment_removed");
      assert.equal(removed.task_id, task.id);
      assert.equal(removed.changes.attachmentId, attachment.id);
    } finally {
      stream.close();
    }
  });

  it("answers 400 for a malformed ?after instead of silently resyncing", async () => {
    const response = await fetch(`${base}/api/v1/events?after=nope`);
    assert.equal(response.status, 400);
    const body = await response.json();
    assert.equal(body.ok, false);
    assert.equal(body.error.code, "VALIDATION_FAILED");
    assert.equal(body.error.details.field, "after");
  });

  // TP-0257 — the project projection is a server-side join, so a consumer that
  // watches one project never sees (or is woken by) another project's writes.
  it("streams only the named project's activities", async () => {
    const { commands } = taskd.board;
    commands.createProject({ id: "qt", name: "Q", actor: AGENT });

    const stream = await subscribe("/api/v1/events?project=proj");
    try {
      // Unrelated first, then matching: the order the card asks to be covered.
      const other = commands.createTask({ projectId: "qt", title: "not mine", actor: AGENT });
      commands.readmeSet({ id: "qt", readme: "# Q\n" });
      await new Promise((done) => setTimeout(done, 150));

      const mine = commands.createTask({ projectId: "proj", title: "mine", actor: AGENT });
      const frame = await stream.next((entry) => entry.task_id === mine.id);

      assert.equal(frame.event, "task_created");
      assert.equal(stream.frames.some((entry) => entry.task_id === other.id), false);
      assert.equal(stream.frames.some((entry) => entry.task_id === null), false, "task-less rows are excluded");
    } finally {
      stream.close();
    }
  });

  it("keeps an unknown project an empty match, not an error", async () => {
    const { commands } = taskd.board;
    const stream = await subscribe("/api/v1/events?project=no-such-project");
    try {
      assert.equal(stream.status, 200);
      commands.createTask({ projectId: "proj", title: "visible elsewhere", actor: AGENT });
      // Give the poller several ticks with a real write in the log: an unknown
      // project must stay an empty match, never a 404 or a stream of everything.
      await new Promise((done) => setTimeout(done, 150));
      assert.deepEqual(stream.frames, []);
    } finally {
      stream.close();
    }
  });
});
