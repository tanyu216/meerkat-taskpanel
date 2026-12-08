/**
 * `events tail` — the streaming command, black-box through the CLI dispatcher.
 *
 * The point of these tests is the contract the loop binds to: NDJSON lines
 * rather than one envelope, a terminal line for every way the stream can end,
 * and a *normal* error envelope when the failure happens before the stream
 * opens.
 */

import assert from "node:assert/strict";
import { createServer } from "node:http";
import { createServer as createTcpServer } from "node:net";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, it } from "node:test";

import { HUB_PROTOCOL } from "../../src/foundation/hub-client.mjs";
import { normalizeBoardUrl } from "../../src/foundation/transport/board-url.mjs";
import { matchesEventFilter, parseEventFilters } from "../../src/cli/commands/events.mjs";
import { hubPaths, writeJsonFile } from "../../src/cli/hub/runtime.mjs";
import { run } from "../../src/cli/index.mjs";

const servers = [];
after(() => {
  for (const server of servers) server.closeAllConnections?.();
  for (const server of servers) server.close();
});

async function serve(handler) {
  const server = createServer(handler);
  servers.push(server);
  await new Promise((done) => server.listen(0, "127.0.0.1", done));
  return { server, url: `http://127.0.0.1:${server.address().port}` };
}

async function invoke(argv, extra = {}) {
  let stdout = "";
  let stderr = "";
  const exit = await run(
    ["events", "tail", ...argv, "--actor-kind", "claude", "--agent", "tester"],
    {
      stdout: (text) => {
        stdout += text;
      },
      stderr: (text) => {
        stderr += text;
      },
      env: {},
      ...extra,
    },
  );
  return { exit, stdout, stderr };
}

/** Every line must be one complete JSON object. */
function lines(stdout) {
  return stdout
    .trim()
    .split("\n")
    .filter((line) => line !== "")
    .map((line) => JSON.parse(line));
}

describe("taskctl events tail", () => {
  it("writes open, one event and shutdown, and quotes --after", async () => {
    let seenUrl = null;
    const { url } = await serve((req, res) => {
      seenUrl = req.url;
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.write(`id: 12\ndata: ${JSON.stringify({ event: "task_created", task_id: "t1" })}\n\n`);
      res.write(`event: shutdown\ndata: ${JSON.stringify({ reason: "server_shutdown" })}\n\n`);
      res.end();
    });

    const { exit, stdout } = await invoke(["--url", url, "--after", "11", "--idle", "1000"]);
    assert.equal(exit, 0);
    assert.match(seenUrl, /after=11/);

    const records = lines(stdout);
    assert.deepEqual(records[0], { type: "open" });
    assert.equal(records[1].type, "event");
    assert.equal(records[1].id, 12);
    assert.equal(records[1].data.event, "task_created");
    assert.equal(records[2].type, "shutdown");
    assert.deepEqual(records[2].data, { reason: "server_shutdown" });
  });

  it("keeps a pre-open failure as the normal error envelope", async () => {
    const { url } = await serve((req, res) => {
      res.writeHead(400, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          ok: false,
          error: { code: "VALIDATION_FAILED", message: "bad after", http: 400 },
        }),
      );
    });

    const { exit, stdout } = await invoke(["--url", url, "--json"]);
    assert.equal(exit, 5);
    const document = JSON.parse(stdout);
    assert.equal(document.ok, false);
    assert.equal(document.error.code, "VALIDATION_FAILED");
  });

  it("ends a broken body with an error line and exit 2 (a stream fault is network)", async () => {
    const { url } = await serve((req, res) => {
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.write(`id: 1\ndata: ${JSON.stringify({ event: "task_created" })}\n\n`);
      setTimeout(() => res.destroy(), 10);
    });

    const { exit, stdout } = await invoke(["--url", url, "--idle", "5000"]);
    assert.equal(exit, 2);
    const records = lines(stdout);
    assert.equal(records[0].type, "open");
    assert.equal(records[1].type, "event");
    assert.equal(records.at(-1).type, "error");
    assert.equal(records.at(-1).data.code, "CLI_IO");
  });

  it("ends a silent stream with an idle line and exit 0", async () => {
    const { url } = await serve((req, res) => {
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.write(": connected\n\n");
    });

    const { exit, stdout } = await invoke(["--url", url, "--idle", "40"]);
    assert.equal(exit, 0);
    const records = lines(stdout);
    assert.equal(records[0].type, "open");
    assert.deepEqual(records.at(-1), { type: "idle", data: { idle_ms: 40 } });
  });

  it("passes --project through to the board's stream, and no flag is no parameter", async () => {
    const urls = [];
    const { url } = await serve((req, res) => {
      urls.push(req.url);
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.end();
    });

    const scoped = await invoke(["--url", url, "--project", "proj", "--idle", "200"]);
    assert.equal(scoped.exit, 0);
    assert.match(urls[0], /project=proj/);

    const plain = await invoke(["--url", url, "--idle", "200"]);
    assert.equal(plain.exit, 0);
    assert.equal(urls[1].includes("project="), false);
  });

  it("rejects a non-numeric or negative count as a usage error", async () => {
    const bad = await invoke(["--url", "http://127.0.0.1:1", "--after", "soon", "--json"]);
    assert.equal(bad.exit, 5);
    assert.equal(JSON.parse(bad.stdout).error.code, "CLI_USAGE");

    const negative = await invoke(["--url", "http://127.0.0.1:1", "--idle", "-1", "--json"]);
    assert.equal(negative.exit, 5);
    assert.equal(JSON.parse(negative.stdout).error.code, "CLI_USAGE");
  });
});

describe("taskctl events follow (hub stream)", () => {
  it("maps an in-stream ERROR record through its payload, not the catch-all", async () => {
    // A stand-in hub that speaks just enough of the socket protocol for
    // `ensureHub` to adopt it: hello, ping, then one follow session that
    // opens and only then reports an error record. The current hub never
    // sends ERROR on a follow session — this branch is the defence against
    // a hub of another HUB_PROTOCOL generation, which is exactly what may.
    const hub = createTcpServer((socket) => {
      socket.setEncoding("utf8");
      let buffer = "";
      socket.on("data", (chunk) => {
        buffer += chunk;
        let index;
        while ((index = buffer.indexOf("\n")) >= 0) {
          const line = buffer.slice(0, index);
          buffer = buffer.slice(index + 1);
          if (line.trim() === "") continue;
          const record = JSON.parse(line);
          if (record.op === "hello") {
            socket.write(`${JSON.stringify({ op: "hello", ok: true })}\n`);
          } else if (record.op === "ping") {
            socket.write(`${JSON.stringify({ op: "ping" })}\n`);
          } else if (record.op === "follow") {
            socket.write(`${JSON.stringify({ type: "open" })}\n`);
            socket.write(
              `${JSON.stringify({
                type: "error",
                data: { code: "VALIDATION_FAILED", message: "the board refused the replay", http: 400 },
              })}\n`,
            );
          }
        }
      });
    });
    servers.push(hub);
    await new Promise((done) => hub.listen(0, "127.0.0.1", done));

    // The pointer says a healthy hub of this generation already runs, so
    // `ensureHub` adopts it instead of spawning; the board URL stays
    // unreachable because the fake hub never dials the board. The pointer
    // key reads the URL the way the CLI resolves it (normalized origin),
    // and `pointerPath` pins a board pointer that does not exist so the
    // session's token is null on any machine — the hub key needs both sides
    // to agree, and the host's real board pointer must not leak in.
    const dir = mkdtempSync(join(tmpdir(), "tp-events-follow-"));
    const boardUrl = normalizeBoardUrl("http://127.0.0.1:1");
    const env = { MEERKAT_HUB_DIR: dir };
    writeJsonFile(hubPaths(boardUrl, null, env).pointer, {
      port: hub.address().port,
      token: "hub-token",
      protocol: HUB_PROTOCOL,
    });

    let stdout = "";
    let stderr = "";
    const exit = await run(
      ["events", "follow", "--url", boardUrl, "--idle", "5000", "--actor-kind", "claude", "--agent", "tester"],
      {
        stdout: (text) => {
          stdout += text;
        },
        stderr: (text) => {
          stderr += text;
        },
        env,
        pointerPath: join(dir, "no-such-board-pointer.json"),
      },
    );

    assert.equal(exit, 5);
    const records = lines(stdout);
    assert.deepEqual(records[0], { type: "open" });
    const errors = records.filter((record) => record.type === "error");
    assert.equal(errors.length, 1);
    assert.equal(errors[0].data.code, "VALIDATION_FAILED");
    assert.equal(stdout.includes("err is not defined"), false);
    assert.equal(stderr, "");
  });
});

describe("taskctl events follow --event filters", () => {
  it("parses a bare name and a name:path=value predicate", () => {
    assert.deepEqual(parseEventFilters(undefined), []);
    assert.deepEqual(parseEventFilters([]), []);
    assert.deepEqual(parseEventFilters(["task_delivered"]), [
      { name: "task_delivered", path: null, value: null },
    ]);
    assert.deepEqual(parseEventFilters(["task_moved:changes.to=awaiting"]), [
      { name: "task_moved", path: ["changes", "to"], value: "awaiting" },
    ]);
  });

  it("rejects a malformed spec as a usage error", () => {
    for (const spec of [
      "",
      "   ",
      ":changes.to=awaiting",
      "task_moved:changes.to",
      "task_moved:=awaiting",
      "task_moved:changes..to=awaiting",
      "task_moved:.",
    ]) {
      assert.throws(
        () => parseEventFilters([spec]),
        (err) => err.code === "CLI_USAGE",
        `expected a usage error for ${JSON.stringify(spec)}`,
      );
    }
  });

  it("matches the event name and a dot path, and misses cleanly", () => {
    const [moved] = parseEventFilters(["task_moved:changes.to=awaiting"]);
    assert.equal(matchesEventFilter(moved, { event: "task_moved", changes: { to: "awaiting" } }), true);
    assert.equal(matchesEventFilter(moved, { event: "task_moved", changes: { to: "todo" } }), false);
    assert.equal(
      matchesEventFilter(moved, { event: "comment_added", changes: { to: "awaiting" } }),
      false,
    );
    assert.equal(matchesEventFilter(moved, null), false);
    assert.equal(matchesEventFilter(moved, { event: "task_moved" }), false);

    const [delivered] = parseEventFilters(["task_delivered"]);
    assert.equal(matchesEventFilter(delivered, { event: "task_delivered" }), true);
    assert.equal(matchesEventFilter(delivered, { event: "task_delivered", changes: {} }), true);
  });

  it("reads array indexes and compares a number as its text", () => {
    const [indexed] = parseEventFilters(["comment_added:changes.fields.0=body"]);
    assert.equal(
      matchesEventFilter(indexed, { event: "comment_added", changes: { fields: ["body"] } }),
      true,
    );
    assert.equal(
      matchesEventFilter(indexed, { event: "comment_added", changes: { fields: ["title"] } }),
      false,
    );

    const [numbered] = parseEventFilters(["task_moved:changes.revision=3"]);
    assert.equal(
      matchesEventFilter(numbered, { event: "task_moved", changes: { revision: 3 } }),
      true,
    );
  });
});
