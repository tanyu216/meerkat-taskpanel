/**
 * The hub server driven **in-process**.
 *
 * The detached-child legs in `hub.test.mjs` prove the deployment shape (one
 * board connection, process-group survival). These legs run the same server in
 * the test process, so its protocol, registration engine, persistence and
 * shutdown are measured by the coverage gate. The CLI still talks to it over a
 * real loopback socket.
 */

import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { connect } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";

import { runHub } from "../../src/cli/commands/events.mjs";
import { run } from "../../src/cli/index.mjs";
import { hubRecords } from "../../src/cli/hub/client.mjs";
import { hubCall, hubPaths, newHubToken, readJsonFile, writeJsonFile } from "../../src/cli/hub/runtime.mjs";
import { createHubServer } from "../../src/cli/hub/server.mjs";
import { createBoardClient } from "../../src/foundation/transport/client.mjs";
import { fakeBoard } from "./helpers/fake-board.mjs";

const TOKEN = "td_hubserver";

const sleep = (ms) => new Promise((done) => setTimeout(done, ms));

/**
 * 15s, not 5s: the container gate runs this file beside the whole suite (twice,
 * once under coverage), and under that load the hub's first event has been seen
 * to take longer than 5s. The wait is still bounded — a real hang fails, just
 * later.
 */
async function waitFor(fn, timeoutMs = 15_000) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = await fn();
    if (value) return value;
    if (Date.now() > deadline) throw new Error("timed out");
    await sleep(50);
  }
}

describe("hub server (in process)", () => {
  let board;
  let hubDir;
  let projectDir;
  let env;
  let client;
  let server;

  beforeEach(async () => {
    hubDir = mkdtempSync(join(tmpdir(), "meerkat-hub-server-"));
    projectDir = mkdtempSync(join(tmpdir(), "meerkat-hub-project-"));
    board = await fakeBoard();
    env = { ...process.env, MEERKAT_HUB_DIR: hubDir, TASKD_NO_AUTOSTART: "1" };
    delete env.TASKD_TOKEN;
    delete env.MEERKAT_TASKPANEL_ENV_FILE;
    client = createBoardClient({
      url: board.url,
      token: TOKEN,
      actor: { kind: "claude", id: "tester" },
    });
    server = await runHub({ client, board: { url: board.url, token: TOKEN }, env }, { log: () => {} });
  });

  afterEach(async () => {
    await server?.stop();
    await board?.close();
    rmSync(hubDir, { recursive: true, force: true });
    rmSync(projectDir, { recursive: true, force: true });
  });

  const cli = async (args) => {
    let stdout = "";
    let stderr = "";
    const exit = await run(
      ["--url", board.url, "--token", TOKEN, ...args, "--actor-kind", "claude", "--agent", "tester"],
      {
        stdout: (text) => {
          stdout += text;
        },
        stderr: (text) => {
          stderr += text;
        },
        env,
        cwd: projectDir,
      },
    );
    return { exit, stdout, stderr };
  };

  const cardPath = (identifier) => join(projectDir, ".meerkat", identifier, "card.md");
  const pointer = () => readJsonFile(hubPaths(board.url, TOKEN, env).pointer);

  it("serves a detached registration, a status query and a stop over the socket", async () => {
    board.add("DEMO-0001", "uuid-1", "# v1\n");
    const detach = await cli(["export", "watch", "DEMO-0001", "--dir", projectDir, "--detach", "--json"]);
    assert.equal(detach.exit, 0, detach.stderr);
    assert.equal(JSON.parse(detach.stdout).data.running, true);
    assert.equal(readFileSync(cardPath("DEMO-0001"), "utf8"), "# v1\n");

    board.update("DEMO-0001", { markdown: "# v2\n" });
    board.emit("uuid-1");
    await waitFor(() => readFileSync(cardPath("DEMO-0001"), "utf8").includes("v2"));

    const status = await cli(["export", "watch", "DEMO-0001", "--dir", projectDir, "--watch-status", "--json"]);
    assert.equal(JSON.parse(status.stdout).data.running, true);

    const stop = await cli(["export", "watch", "DEMO-0001", "--dir", projectDir, "--stop", "--json"]);
    assert.equal(JSON.parse(stop.stdout).data.stopped, true);
    const after = await cli(["export", "watch", "DEMO-0001", "--dir", projectDir, "--watch-status", "--json"]);
    assert.equal(JSON.parse(after.stdout).data.running, false);
    assert.equal(board.connections(), 1);
  });

  it("promotes a foreground registration when a detach reuses it", async () => {
    board.add("DEMO-0040", "uuid-40", "# one\n");
    const live = pointer();
    const stream = hubRecords(
      live,
      { op: "watch", refs: ["DEMO-0040"], dir: projectDir, ttl_ms: 0, detach: false },
      { idleMs: 10_000 },
    );
    const iterator = stream[Symbol.asyncIterator]();
    const opened = await iterator.next();
    assert.equal(opened.done, false);
    assert.equal(opened.value.type, "open");

    const detach = await cli(["export", "watch", "DEMO-0040", "--dir", projectDir, "--detach", "--json"]);
    assert.equal(detach.exit, 0, detach.stderr);
    assert.equal(JSON.parse(detach.stdout).data.reused, true, "the detach reuses the open registration");

    // The foreground client goes away. A reused detach must survive it.
    await iterator.return();
    await sleep(100);
    const status = await cli(["export", "watch", "DEMO-0040", "--dir", projectDir, "--watch-status", "--json"]);
    assert.equal(
      JSON.parse(status.stdout).data.running,
      true,
      "the promoted registration outlives the foreground client",
    );

    board.update("DEMO-0040", { markdown: "# two\n" });
    board.emit("uuid-40");
    await waitFor(() => readFileSync(cardPath("DEMO-0040"), "utf8").includes("two"));

    const stop = await cli(["export", "watch", "DEMO-0040", "--dir", projectDir, "--stop", "--json"]);
    assert.equal(JSON.parse(stop.stdout).data.stopped, true);
  });

  it("streams follow records and honours an idle bound", async () => {
    const result = await cli(["events", "follow", "--idle", "60"]);
    assert.equal(result.exit, 0, result.stderr);
    const types = result.stdout
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line).type);
    assert.equal(types[0], "open");
    assert.ok(types.includes("idle"));
  });

  /** Emit a card event on a timer until `pending` settles, so registration races never lose it. */
  const emitUntilDone = async (pending, emit) => {
    const timer = setInterval(emit, 20);
    try {
      return await pending;
    } finally {
      clearInterval(timer);
    }
  };

  const emitted = (result) =>
    result.stdout
      .trim()
      .split("\n")
      .filter((line) => line !== "")
      .map((line) => JSON.parse(line));

  it("ends a hold at the first event a filter matches", async () => {
    const pending = cli([
      "events", "follow", "--after", "0", "--idle", "0", "--hold", "5000",
      "--event", "task_moved:changes.to=awaiting",
    ]);
    const result = await emitUntilDone(pending, () =>
      board.emit("uuid-1", "task_moved", { from: "todo", to: "awaiting" }),
    );

    assert.equal(result.exit, 0, result.stderr);
    const records = emitted(result);
    assert.deepEqual(records[0], { type: "open" });
    assert.equal(records.at(-1).type, "event");
    assert.equal(records.at(-1).data.event, "task_moved");
    assert.equal(records.at(-1).data.changes.to, "awaiting");
  });

  it("emits only the event names --event names", async () => {
    const pending = cli([
      "events", "follow", "--after", "0", "--idle", "0", "--hold", "5000",
      "--event", "task_created",
    ]);
    const result = await emitUntilDone(pending, () => {
      board.emit("uuid-1", "comment_added");
      board.emit("uuid-1", "task_created");
    });

    assert.equal(result.exit, 0, result.stderr);
    const names = emitted(result).filter((record) => record.type === "event");
    assert.deepEqual(names.map((record) => record.data.event), ["task_created"]);
  });

  it("matches a predicate path under the event payload", async () => {
    const pending = cli([
      "events", "follow", "--after", "0", "--idle", "0", "--hold", "5000",
      "--event", "comment_added:task_id=uuid-1",
    ]);
    const result = await emitUntilDone(pending, () => {
      board.emit("uuid-2", "comment_added");
      board.emit("uuid-1", "comment_added");
    });

    assert.equal(result.exit, 0, result.stderr);
    const events = emitted(result).filter((record) => record.type === "event");
    assert.equal(events.length, 1);
    assert.equal(events[0].data.task_id, "uuid-1");
  });

  it("ORs repeated --event flags", async () => {
    const pending = cli([
      "events", "follow", "--after", "0", "--idle", "0", "--hold", "5000",
      "--event", "task_created", "--event", "comment_added",
    ]);
    const result = await emitUntilDone(pending, () => board.emit("uuid-1", "comment_added"));

    assert.equal(result.exit, 0, result.stderr);
    const events = emitted(result).filter((record) => record.type === "event");
    assert.equal(events.length, 1);
    assert.equal(events[0].data.event, "comment_added");
  });

  it("does not extend the hold for an event a filter drops", async () => {
    const pending = cli([
      "events", "follow", "--after", "0", "--idle", "0", "--hold", "300",
      "--event", "task_created",
    ]);
    let stoppedEmitting = false;
    const timer = setInterval(() => board.emit("uuid-1", "comment_added"), 20);
    const stop = setTimeout(() => {
      stoppedEmitting = true;
      clearInterval(timer);
    }, 1500);
    let result;
    try {
      result = await pending;
    } finally {
      clearInterval(timer);
      clearTimeout(stop);
    }

    assert.equal(stoppedEmitting, false, "a dropped event must not reset the hold");
    assert.equal(result.exit, 0, result.stderr);
    const records = emitted(result);
    assert.deepEqual(records.at(-1), { type: "idle", data: { idle_ms: 300 } });
  });

  it("follows one project and is not woken by another", async () => {
    board.add("DEMO-0100", "uuid-100", "# a\n", "todo", "A");
    board.add("DEMO-0200", "uuid-200", "# b\n", "todo", "B");

    const pending = cli([
      "events", "follow", "--project", "A", "--after", "0", "--idle", "0", "--hold", "3000",
    ]);
    // Another project writes first, for longer than a wrong hold should survive;
    // then the watched project's card moves.
    let watched = false;
    const timer = setInterval(() => {
      board.emit(watched ? "uuid-100" : "uuid-200", watched ? "task_created" : "task_delivered");
    }, 20);
    const flip = setTimeout(() => {
      watched = true;
    }, 300);
    let result;
    try {
      result = await pending;
    } finally {
      clearInterval(timer);
      clearTimeout(flip);
    }

    assert.equal(result.exit, 0, result.stderr);
    const records = emitted(result);
    const events = records.filter((record) => record.type === "event");
    assert.deepEqual(events.map((record) => record.data.task_id), ["uuid-100"], "one project, one wake");
    assert.equal(records.at(-1).type, "event", "the unrelated project did not end the hold");
    assert.ok(board.connections() >= 2, "the hub passes the filter through on its own board stream");
  });

  it("serves a foreground watch and ends it at the TTL", async () => {
    board.add("DEMO-0002", "uuid-2", "# foreground\n");
    const result = await cli(["export", "watch", "DEMO-0002", "--dir", projectDir, "--ttl", "300"]);
    assert.equal(result.exit, 0, result.stderr);
    const types = result.stdout
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line).type);
    assert.equal(types[0], "open");
    assert.ok(types.includes("refresh"));
    assert.equal(types.at(-1), "ttl");
    assert.equal(readFileSync(cardPath("DEMO-0002"), "utf8"), "# foreground\n");
  });

  it("stops a registration when the card reaches done", async () => {
    board.add("DEMO-0003", "uuid-3", "# open\n");
    await cli(["export", "watch", "DEMO-0003", "--dir", projectDir, "--detach", "--json"]);
    board.update("DEMO-0003", { markdown: "# final\n", status: "done" });
    board.emit("uuid-3");
    await waitFor(() => readFileSync(cardPath("DEMO-0003"), "utf8").includes("final"));
    await waitFor(async () => {
      const status = await cli(["export", "watch", "DEMO-0003", "--dir", projectDir, "--watch-status", "--json"]);
      return JSON.parse(status.stdout).data.running === false;
    });
  });

  it("watches an explicit --out file and stops it at canceled", async () => {
    board.add("DEMO-0050", "uuid-50", "# v1\n");
    const out = join(projectDir, "briefs", "DEMO-0050.md");
    const detach = await cli(["export", "watch", "DEMO-0050", "--out", out, "--detach", "--json"]);
    assert.equal(detach.exit, 0, detach.stderr);
    assert.equal(JSON.parse(detach.stdout).data.running, true);
    assert.equal(readFileSync(out, "utf8"), "# v1\n");

    board.update("DEMO-0050", { markdown: "# v2\n" });
    board.emit("uuid-50");
    await waitFor(() => readFileSync(out, "utf8").includes("v2"));

    const status = await cli(["export", "watch", "DEMO-0050", "--out", out, "--watch-status", "--json"]);
    assert.equal(JSON.parse(status.stdout).data.running, true);

    board.update("DEMO-0050", { markdown: "# final\n", status: "canceled" });
    board.emit("uuid-50");
    await waitFor(() => readFileSync(out, "utf8").includes("final"));
    await waitFor(async () => {
      const answer = await cli(["export", "watch", "DEMO-0050", "--out", out, "--watch-status", "--json"]);
      return JSON.parse(answer.stdout).data.running === false;
    });
    assert.equal(readFileSync(out, "utf8"), "# final\n");
  });

  it("registers several cards with per-card paths in one request", async () => {
    // The loop's registration: a review card and its original, one hub
    // registration, two exact files. No `dir` and no single `out`.
    board.add("DEMO-0060", "uuid-60", "# review\n");
    board.add("DEMO-0061", "uuid-61", "# original\n");
    const review = join(projectDir, "briefs", "DEMO-0060.md");
    const original = join(projectDir, "briefs", "DEMO-0061.md");

    const pointerFile = pointer();
    const answer = await hubCall(
      pointerFile,
      pointerFile.token,
      {
        op: "watch",
        cards: [
          { ref: "DEMO-0060", out: review },
          { ref: "DEMO-0061", out: original },
        ],
        ttl_ms: 0,
        detach: true,
      },
      { match: (record) => record?.type === "registered" || record?.op === "error" },
    );
    assert.equal(answer.type, "registered", JSON.stringify(answer));
    assert.equal(answer.running, true);
    assert.deepEqual(answer.cards.map((card) => card.path).sort(), [original, review].sort());
    assert.equal(readFileSync(review, "utf8"), "# review\n");
    assert.equal(readFileSync(original, "utf8"), "# original\n");

    board.update("DEMO-0060", { markdown: "# review v2\n", status: "canceled" });
    board.emit("uuid-60");
    await waitFor(() => readFileSync(review, "utf8").includes("v2"));

    // One path addresses the whole registration, so a failed claim can undo it.
    const stopped = await cli(["export", "watch", "DEMO-0060", "--out", review, "--stop", "--json"]);
    assert.equal(JSON.parse(stopped.stdout).data.stopped, true);
    const after = await cli(["export", "watch", "DEMO-0060", "--out", review, "--watch-status", "--json"]);
    assert.equal(JSON.parse(after.stdout).data.running, false);
  });

  it("registers only the uncovered card when the original is already detached-watched", async () => {
    // The loop's review admission: the original's brief is already owned by the
    // registration made when it was dispatched, and `in_review` is not terminal.
    board.add("DEMO-0080", "uuid-80", "# review\n");
    board.add("DEMO-0081", "uuid-81", "# original\n");
    const review = join(projectDir, "briefs", "DEMO-0080.md");
    const original = join(projectDir, "briefs", "DEMO-0081.md");
    const live = pointer();

    const first = await hubCall(
      live,
      live.token,
      { op: "watch", cards: [{ ref: "DEMO-0081", out: original }], ttl_ms: 0, detach: true },
      { match: (record) => record?.type === "registered" || record?.type === "error" },
    );
    assert.equal(first.type, "registered", JSON.stringify(first));
    assert.equal(first.running, true);

    const answer = await hubCall(
      live,
      live.token,
      {
        op: "watch",
        cards: [
          { ref: "DEMO-0080", out: review },
          { ref: "DEMO-0081", out: original },
        ],
        ttl_ms: 0,
        detach: true,
      },
      { match: (record) => record?.type === "registered" || record?.type === "error" },
    );
    assert.equal(answer.type, "registered", JSON.stringify(answer));
    assert.equal(answer.running, true);
    assert.notEqual(answer.reused, true, "a partly-new set is a new registration");
    assert.notEqual(answer.registration_id, first.registration_id);
    assert.deepEqual(
      answer.cards.map((card) => card.path),
      [review],
      "the covered original is not re-registered",
    );
    assert.equal(readFileSync(review, "utf8"), "# review\n");

    // The original's registration still owns it and keeps refreshing.
    board.update("DEMO-0081", { markdown: "# original v2\n" });
    board.emit("uuid-81");
    await waitFor(() => readFileSync(original, "utf8").includes("v2"));

    // The narrowed registration cannot be addressed by the covered card.
    const byOriginal = await hubCall(
      live,
      live.token,
      { op: "watch-status", ref: "DEMO-0081" },
      (record) => record.op === "watch-status",
    );
    assert.equal(byOriginal.registration_id, first.registration_id);

    // Stopping the review registration leaves the original's alone.
    const stopped = await hubCall(
      live,
      live.token,
      { op: "watch-stop", ref: "DEMO-0080", out: review },
      (record) => record.op === "watch-stop",
    );
    assert.equal(stopped.stopped, true);
    const survived = await hubCall(
      live,
      live.token,
      { op: "watch-status", ref: "DEMO-0081" },
      (record) => record.op === "watch-status",
    );
    assert.equal(survived.running, true);
    assert.equal(survived.registration_id, first.registration_id);
  });

  it("answers covered, with no new registration, when every requested card is watched", async () => {
    board.add("DEMO-0090", "uuid-90", "# review\n");
    board.add("DEMO-0091", "uuid-91", "# original\n");
    const review = join(projectDir, "briefs", "DEMO-0090.md");
    const original = join(projectDir, "briefs", "DEMO-0091.md");
    const live = pointer();
    const watchOne = (ref, out) =>
      hubCall(
        live,
        live.token,
        { op: "watch", cards: [{ ref, out }], ttl_ms: 0, detach: true },
        { match: (record) => record?.type === "registered" || record?.type === "error" },
      );
    const reviewReg = await watchOne("DEMO-0090", review);
    const originalReg = await watchOne("DEMO-0091", original);

    const answer = await hubCall(
      live,
      live.token,
      {
        op: "watch",
        cards: [
          { ref: "DEMO-0090", out: review },
          { ref: "DEMO-0091", out: original },
        ],
        ttl_ms: 0,
        detach: true,
      },
      { match: (record) => record?.type === "registered" || record?.type === "error" },
    );
    assert.equal(answer.type, "registered", JSON.stringify(answer));
    assert.equal(answer.registration_id, null, "nothing was registered");
    assert.equal(answer.reused, true);
    assert.equal(answer.running, true);
    assert.equal(answer.reason, "covered");
    assert.deepEqual(answer.cards.map((card) => card.path).sort(), [original, review].sort());

    // Both existing registrations survive the covered answer.
    const reviewStatus = await hubCall(
      live,
      live.token,
      { op: "watch-status", ref: "DEMO-0090" },
      (record) => record.op === "watch-status",
    );
    const originalStatus = await hubCall(
      live,
      live.token,
      { op: "watch-status", ref: "DEMO-0091" },
      (record) => record.op === "watch-status",
    );
    assert.equal(reviewStatus.registration_id, reviewReg.registration_id);
    assert.equal(originalStatus.registration_id, originalReg.registration_id);
    assert.equal(reviewStatus.running, true);
    assert.equal(originalStatus.running, true);
  });

  it("still refuses the per-card request when a foreground registration holds the original", async () => {
    board.add("DEMO-0100", "uuid-100", "# review\n");
    board.add("DEMO-0101", "uuid-101", "# original\n");
    const review = join(projectDir, "briefs", "DEMO-0100.md");
    const original = join(projectDir, "briefs", "DEMO-0101.md");
    const live = pointer();

    // A foreground watcher holds the original's exact path; it ends when its
    // client disconnects, so it does not promise a fresh brief until terminal.
    const stream = hubRecords(
      live,
      { op: "watch", refs: ["DEMO-0101"], out: original, ttl_ms: 0, detach: false },
      { idleMs: 10_000 },
    );
    const iterator = stream[Symbol.asyncIterator]();
    const opened = await iterator.next();
    assert.equal(opened.value.type, "open");

    const answer = await hubCall(
      live,
      live.token,
      {
        op: "watch",
        cards: [
          { ref: "DEMO-0100", out: review },
          { ref: "DEMO-0101", out: original },
        ],
        ttl_ms: 0,
        detach: true,
      },
      { match: (record) => record?.type === "registered" || record?.type === "error" },
    );
    assert.equal(answer.type, "error", JSON.stringify(answer));
    assert.equal(answer.data.code, "CLI_IO");
    assert.match(answer.data.message, /already watched/);
    assert.equal(existsSync(review), false, "the whole set is refused, as before");

    await iterator.return();
  });

  it("registers the same watch through export md --watch", async () => {
    board.add("DEMO-0051", "uuid-51", "# md\n");
    const out = join(projectDir, "briefs", "DEMO-0051.md");
    const result = await cli(["export", "md", "DEMO-0051", "--out", out, "--watch", "--json"]);
    assert.equal(result.exit, 0, result.stderr);
    assert.equal(readFileSync(out, "utf8"), "# md\n");
    const status = await cli(["export", "watch", "DEMO-0051", "--out", out, "--watch-status", "--json"]);
    assert.equal(JSON.parse(status.stdout).data.running, true);
  });

  it("resumes a persisted registration in a new server instance", async () => {
    board.add("DEMO-0004", "uuid-4", "# persisted\n");
    await cli(["export", "watch", "DEMO-0004", "--dir", projectDir, "--detach", "--json"]);
    await server.stop();
    server = await runHub({ client, board: { url: board.url, token: TOKEN }, env }, { log: () => {} });

    await waitFor(async () => {
      const status = await cli(["export", "watch", "DEMO-0004", "--dir", projectDir, "--watch-status", "--json"]);
      return JSON.parse(status.stdout).data.running === true;
    });
    board.update("DEMO-0004", { markdown: "# resumed\n" });
    board.emit("uuid-4");
    await waitFor(() => readFileSync(cardPath("DEMO-0004"), "utf8").includes("resumed"));
  });

  it("resumes a matrix registration from its per-card paths", async () => {
    board.add("DEMO-0070", "uuid-70", "# a\n");
    board.add("DEMO-0071", "uuid-71", "# b\n");
    const first = join(projectDir, "briefs", "DEMO-0070.md");
    const second = join(projectDir, "briefs", "DEMO-0071.md");
    const live = pointer();
    await hubCall(
      live,
      live.token,
      {
        op: "watch",
        cards: [
          { ref: "DEMO-0070", out: first },
          { ref: "DEMO-0071", out: second },
        ],
        ttl_ms: 0,
        detach: true,
      },
      { match: (record) => record?.type === "registered" },
    );
    await server.stop();
    server = await runHub({ client, board: { url: board.url, token: TOKEN }, env }, { log: () => {} });

    await waitFor(async () => {
      const status = await cli(["export", "watch", "DEMO-0070", "--out", first, "--watch-status", "--json"]);
      return JSON.parse(status.stdout).data.running === true;
    });
    board.update("DEMO-0070", { markdown: "# a2\n" });
    board.emit("uuid-70");
    await waitFor(() => readFileSync(first, "utf8").includes("a2"));
  });

  it("closes a session that never authenticates", async () => {
    const dir = mkdtempSync(join(tmpdir(), "meerkat-hub-auth-"));
    try {
      const paths = hubPaths(board.url, `${TOKEN}-auth`, { MEERKAT_HUB_DIR: dir });
      const authServer = createHubServer({
        client,
        paths,
        token: newHubToken(),
        authTimeoutMs: 50,
        log: () => {},
      });
      await authServer.start();
      const live = readJsonFile(paths.pointer);
      const socket = connect(live.port, "127.0.0.1");
      const closed = await new Promise((done) => {
        const timer = setTimeout(() => done(false), 1_000);
        if (typeof timer.unref === "function") timer.unref();
        socket.once("close", () => {
          clearTimeout(timer);
          done(true);
        });
      });
      assert.equal(closed, true);
      await authServer.stop();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("reports no-hub when the status query finds no live pointer", async () => {
    board.add("DEMO-0020", "uuid-20", "# x\n");
    await cli(["export", "watch", "DEMO-0020", "--dir", projectDir, "--detach", "--json"]);
    await server.stop();
    const status = await cli(["export", "watch", "DEMO-0020", "--dir", projectDir, "--watch-status", "--json"]);
    assert.equal(status.exit, 0, status.stderr);
    assert.equal(JSON.parse(status.stdout).data.reason, "no-hub");
  });

  it("reports an unknown registration as not stopped", async () => {
    const stop = await cli(["export", "watch", "DEMO-9999", "--dir", projectDir, "--stop", "--json"]);
    assert.equal(stop.exit, 0, stop.stderr);
    assert.equal(JSON.parse(stop.stdout).data.stopped, false);
  });

  it("is idempotent for a repeated detach", async () => {
    board.add("DEMO-0021", "uuid-21", "# dup\n");
    const first = await cli(["export", "watch", "DEMO-0021", "--dir", projectDir, "--detach", "--json"]);
    const second = await cli(["export", "watch", "DEMO-0021", "--dir", projectDir, "--detach", "--json"]);
    const one = JSON.parse(first.stdout).data;
    const two = JSON.parse(second.stdout).data;
    assert.equal(two.reused, true);
    assert.equal(two.registration_id, one.registration_id);
    assert.equal(board.connections(), 1);
  });

  it("refuses a registration whose directory is not absolute", async () => {
    const live = pointer();
    for await (const record of hubRecords(live, {
      op: "watch",
      refs: ["DEMO-0001"],
      dir: "relative",
      ttl_ms: 0,
      detach: true,
    })) {
      assert.equal(record.type, "error");
      assert.equal(record.data.code, "CLI_USAGE");
      break;
    }
  });

  it("exits after the idle window with nothing to serve", async () => {
    const dir = mkdtempSync(join(tmpdir(), "meerkat-hub-idle-"));
    try {
      const paths = hubPaths(board.url, `${TOKEN}-idle`, { MEERKAT_HUB_DIR: dir });
      const idleServer = createHubServer({
        client,
        paths,
        token: newHubToken(),
        hubIdleMs: 30,
        log: () => {},
      });
      await idleServer.start();
      await idleServer.wait();
      assert.equal(readJsonFile(paths.pointer), null);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("sends shutdown to a follower when the hub stops", async () => {
    const live = pointer();
    const seen = [];
    const consume = (async () => {
      for await (const record of hubRecords(live, { op: "follow", after: null, idle_ms: 0 })) {
        seen.push(record.type);
      }
    })();
    await waitFor(() => seen.includes("open"));
    await server.stop();
    await waitFor(() => seen.includes("shutdown"));
    await consume;
  });

  it("stops cleanly on an authenticated shutdown socket command and removes pointer and owner lock", async () => {
    const dir = mkdtempSync(join(tmpdir(), "meerkat-hub-shutdown-op-"));
    try {
      const token = `${TOKEN}-shutdown-op`;
      const stopEnv = { ...env, MEERKAT_HUB_DIR: dir };
      const paths = hubPaths(board.url, token, stopEnv);
      const localHub = await runHub(
        { client, board: { url: board.url, token }, env: stopEnv },
        { log: () => {} },
      );
      const live = readJsonFile(paths.pointer);
      assert.ok(live && typeof live.port === "number");
      assert.equal(existsSync(paths.owner), true);

      const reply = await hubCall(
        live,
        live.token,
        { op: "shutdown" },
        { match: (record) => record?.op === "shutdown" },
      );
      assert.equal(reply.ok, true);
      assert.equal(reply.pid, process.pid);
      await localHub.wait();
      assert.equal(existsSync(paths.pointer), false, "pointer removed on graceful shutdown op");
      assert.equal(existsSync(paths.owner), false, "owner lock removed on graceful shutdown op");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("answers status and stop by registration id", async () => {
    board.add("DEMO-0030", "uuid-30", "# id\n");
    const detach = await cli(["export", "watch", "DEMO-0030", "--dir", projectDir, "--detach", "--json"]);
    const { registration_id: registrationId } = JSON.parse(detach.stdout).data;
    const live = pointer();
    const status = await hubCall(
      live,
      live.token,
      { op: "watch-status", registration_id: registrationId },
      (record) => record.op === "watch-status",
    );
    assert.equal(status.running, true);
    const stop = await hubCall(
      live,
      live.token,
      { op: "watch-stop", registration_id: registrationId },
      (record) => record.op === "watch-stop",
    );
    assert.equal(stop.stopped, true);
  });

  it("replays retained events to a follower with a cursor", async () => {
    board.add("DEMO-0031", "uuid-31", "# replay\n");
    await cli(["export", "watch", "DEMO-0031", "--dir", projectDir, "--detach", "--json"]);
    board.update("DEMO-0031", { markdown: "# replay v2\n" });
    board.emit("uuid-31");
    await waitFor(() => readFileSync(cardPath("DEMO-0031"), "utf8").includes("replay v2"));

    const live = pointer();
    const seen = [];
    for await (const record of hubRecords(live, { op: "follow", after: 0, idle_ms: 0 })) {
      if (record.type === "event") seen.push(record.id);
      if (seen.length > 0) break;
    }
    assert.ok(seen.length >= 1);
  });

  it("refreshes every registration on an event without a task_id", async () => {
    board.add("DEMO-0032", "uuid-32", "# one\n");
    board.add("DEMO-0033", "uuid-33", "# two\n");
    await cli(["export", "watch", "DEMO-0032", "--dir", projectDir, "--detach", "--json"]);
    await cli(["export", "watch", "DEMO-0033", "--dir", projectDir, "--detach", "--json"]);
    board.update("DEMO-0032", { markdown: "# one v2\n" });
    board.update("DEMO-0033", { markdown: "# two v2\n" });
    board.emit(null);
    await waitFor(() => readFileSync(cardPath("DEMO-0032"), "utf8").includes("one v2"));
    await waitFor(() => readFileSync(cardPath("DEMO-0033"), "utf8").includes("two v2"));
  });

  it("drops invalid, expired and unresolvable persisted registrations", async () => {
    const dir = mkdtempSync(join(tmpdir(), "meerkat-hub-rehydrate-"));
    try {
      const token = `${TOKEN}-rehydrate`;
      const rehydrateEnv = { ...env, MEERKAT_HUB_DIR: dir };
      const paths = hubPaths(board.url, token, rehydrateEnv);
      writeJsonFile(paths.state, {
        version: 2,
        registrations: [
          { id: "invalid", refs: ["DEMO-0001"], dir: projectDir, ttl_ms: "nope", created_at: 0, expires_at: null, cards: [{ ref: "DEMO-0001", path: cardPath("DEMO-0001") }] },
          { id: "expired", refs: ["DEMO-0002"], dir: projectDir, ttl_ms: 100, created_at: 0, expires_at: 1, cards: [{ ref: "DEMO-0002", path: cardPath("DEMO-0002") }] },
          { id: "unresolvable", refs: ["MISSING"], dir: projectDir, ttl_ms: 1_000, created_at: 0, expires_at: null, cards: [{ ref: "MISSING", path: cardPath("MISSING") }] },
        ],
      });
      const rehydrated = await runHub(
        { client, board: { url: board.url, token }, env: rehydrateEnv },
        { log: () => {} },
      );
      const live = readJsonFile(paths.pointer);
      for (const id of ["invalid", "expired", "unresolvable"]) {
        const status = await hubCall(
          live,
          live.token,
          { op: "watch-status", registration_id: id },
          (record) => record.op === "watch-status",
        );
        assert.equal(status.running, false);
      }
      await rehydrated.stop();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("defers a registration whose re-export failed transiently, then resumes it", async () => {
    const dir = mkdtempSync(join(tmpdir(), "meerkat-hub-defer-"));
    const token = `${TOKEN}-defer`;
    const deferEnv = { ...env, MEERKAT_HUB_DIR: dir };
    const paths = hubPaths(board.url, token, deferEnv);
    try {
      writeJsonFile(paths.state, {
        version: 2,
        registrations: [
          { id: "flaky", refs: ["FLAKY"], dir: projectDir, ttl_ms: 0, created_at: 0, expires_at: null, cards: [{ ref: "FLAKY", path: cardPath("FLAKY") }] },
        ],
      });
      const flakyClient = {
        get: (...args) => client.get(...args),
        stream: (...args) => client.stream(...args),
        post: async (path, body) => {
          if (path === "/api/v1/export" && body?.ref === "FLAKY") {
            const err = new Error("the board is restarting");
            err.code = "CLI_IO";
            throw err;
          }
          return client.post(path, body);
        },
      };
      const first = await runHub(
        { client: flakyClient, board: { url: board.url, token }, env: deferEnv },
        { log: () => {} },
      );
      try {
        assert.deepEqual(
          readJsonFile(paths.state)?.registrations?.map((entry) => entry.id),
          ["flaky"],
          "a transient export failure must not delete the registration",
        );
      } finally {
        await first.stop();
      }
      assert.deepEqual(
        readJsonFile(paths.state)?.registrations?.map((entry) => entry.id),
        ["flaky"],
        "stopping the hub must preserve the deferred registration",
      );

      board.add("FLAKY", "uuid-flaky", "# flaky\n");
      const second = await runHub(
        { client, board: { url: board.url, token }, env: deferEnv },
        { log: () => {} },
      );
      try {
        const live = readJsonFile(paths.pointer);
        const status = await hubCall(
          live,
          live.token,
          { op: "watch-status", registration_id: "flaky" },
          (record) => record.op === "watch-status",
        );
        assert.equal(status.running, true, "the deferred registration resumes on the next start");
      } finally {
        await second.stop();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("answers ping, refuses a wrong token and reports an unknown operation", async () => {
    const live = pointer();
    assert.ok(live !== null);
    const pong = await hubCall(live, live.token, { op: "ping" }, { match: (record) => record.op === "ping" });
    assert.equal(pong.ok, true);

    await assert.rejects(
      () => hubCall(live, "not-the-hub-token", { op: "ping" }, { match: (record) => record.op === "ping" }),
      (err) => err.code === "CLI_IO",
    );

    for await (const record of hubRecords(live, { op: "nope" })) {
      assert.equal(record.op, "error");
      assert.equal(record.ok, false);
      break;
    }
  });
});
