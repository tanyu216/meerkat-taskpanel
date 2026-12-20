/**
 * The loop's `streamCli` seam — the only way the loop still consumes the live
 * event stream (through the local hub).
 *
 * It spawns a streaming `taskctl` call (`events follow` in the subscriber) like
 * any other call (same globals, token in the environment) but consumes NDJSON
 * instead of one envelope. The final case runs the *real* CLI's `events tail`
 * against a fake SSE server, which is the gate against the producer and
 * consumer drifting; the loop itself uses `events follow`.
 */

import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { createServer } from "node:http";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, it } from "node:test";

import { runCliAsync, streamCli } from "../../src/orchestrator/runtime.mjs";

const dirs = [];
after(() => {
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
});

function tempDir() {
  const dir = mkdtempSync(join(tmpdir(), "meerkat-stream-cli-"));
  dirs.push(dir);
  return dir;
}

function fakeCli(source) {
  const dir = tempDir();
  const file = join(dir, "taskctl.mjs");
  writeFileSync(file, source);
  return { file, dir };
}

function opts(cli) {
  return { cli, actorKind: "claude", envFile: null, url: null, token: "td_test" };
}

describe("loop/streamCli — argv and environment", () => {
  it("passes the CLI globals, the token in the environment, and no-autostart", async () => {
    const { file, dir } = fakeCli(`
      import { writeFileSync } from "node:fs";
      writeFileSync(${JSON.stringify(join("PLACEHOLDER", "record.json"))}.replace("PLACEHOLDER", process.env.RECORD_DIR), JSON.stringify({
        argv: process.argv.slice(2),
        token: process.env.TASKD_TOKEN ?? null,
        noAutostart: process.env.TASKD_NO_AUTOSTART ?? null,
      }));
      process.stdout.write('{"type":"open"}\\n');
      process.stdout.write('{"type":"eof"}\\n');
    `);
    process.env.RECORD_DIR = dir;
    try {
      const result = await streamCli(opts(file), "alice", ["events", "tail", "--idle", "1000"]);
      assert.equal(result.reason, "eof");
      const record = JSON.parse(readFileSync(join(dir, "record.json"), "utf8"));
      assert.ok(record.argv.includes("--json"));
      assert.ok(record.argv.includes("--agent"));
      assert.equal(record.argv[record.argv.indexOf("--agent") + 1], "alice");
      assert.equal(record.argv[record.argv.indexOf("--actor-kind") + 1], "claude");
      assert.deepEqual(record.argv.slice(-4), ["events", "tail", "--idle", "1000"]);
      assert.equal(record.token, "td_test");
      assert.equal(record.noAutostart, "1");
    } finally {
      delete process.env.RECORD_DIR;
    }
  });
});

describe("loop/streamCli — the NDJSON contract", () => {
  it("reassembles lines split across chunks and maps every terminal type", async () => {
    const { file } = fakeCli(`
      const write = (text) => process.stdout.write(text);
      const wait = (ms) => new Promise((done) => setTimeout(done, ms));
      await write('{"type":"op');
      await wait(5);
      await write('en"}\\n{"type":"event","id":3,"data":{"event":"task_created"}}\\n');
      await wait(5);
      await write('{"type":"shut');
      await wait(5);
      await write('down","data":{"reason":"test"}}\\n');
    `);
    const events = [];
    let opened = false;
    const result = await streamCli(opts(file), "alice", ["events", "tail"], {
      onOpen: () => {
        opened = true;
      },
      onEvent: (event) => events.push(event),
    });
    assert.equal(opened, true);
    assert.deepEqual(events, [{ id: 3, data: { event: "task_created" } }]);
    assert.equal(result.reason, "shutdown");
    assert.deepEqual(result.data, { reason: "test" });
  });

  it("maps an idle line and an error line", async () => {
    const idle = fakeCli('process.stdout.write(\'{"type":"idle","data":{"idle_ms":1}}\\n\');');
    assert.equal((await streamCli(opts(idle.file), "alice", ["events", "tail"])).reason, "idle");

    const broken = fakeCli(`
      process.stdout.write('{"type":"open"}\\n');
      process.stdout.write('{"type":"error","data":{"code":"CLI_IO","message":"boom"}}\\n');
      process.exitCode = 1;
    `);
    const result = await streamCli(opts(broken.file), "alice", ["events", "tail"]);
    assert.equal(result.reason, "error");
    assert.equal(result.error.code, "CLI_IO");
    assert.equal(result.error.message, "boom");
    assert.equal(result.exitCode, 1);
  });

  it("recovers a pre-open failure from the multi-line envelope", async () => {
    const { file } = fakeCli(`
      process.stdout.write(JSON.stringify({ ok: false, error: { code: "CLI_IO", message: "no board" } }, null, 2) + "\\n");
      process.exitCode = 1;
    `);
    const result = await streamCli(opts(file), "alice", ["events", "tail"]);
    assert.equal(result.reason, "error");
    assert.match(result.error.message, /no board/);
  });

  it("aborts the child and reports `aborted`", async () => {
    const { file } = fakeCli(`
      process.stdout.write('{"type":"open"}\\n');
      setInterval(() => {}, 1000);
    `);
    const controller = new AbortController();
    setTimeout(() => controller.abort(), 30);
    const result = await streamCli(opts(file), "alice", ["events", "tail"], {
      signal: controller.signal,
    });
    assert.equal(result.reason, "aborted");
  });

  it("escalates SIGTERM to SIGKILL when maxLineBytes trips on a SIGTERM-ignoring child", async () => {
    // 1. Deterministic unit check: repeated oversized chunks never reset or duplicate the SIGKILL timer.
    const signals = [];
    const stdout = Object.assign(new EventEmitter(), { setEncoding() {} });
    const stderr = Object.assign(new EventEmitter(), { setEncoding() {} });
    const child = Object.assign(new EventEmitter(), {
      stdout,
      stderr,
      kill(sig) {
        signals.push(sig);
        if (sig === "SIGKILL") {
          queueMicrotask(() => child.emit("close", null));
        }
      },
    });
    const unitPromise = streamCli(opts("fake-taskctl.mjs"), "alice", ["events", "tail"], {
      maxLineBytes: 32,
      killGraceMs: 30,
      spawnFn: () => child,
    });
    const fallbackClose = setTimeout(() => child.emit("close", null), 1_000);
    let unitResult;
    try {
      stdout.emit("data", "x".repeat(40));
      stdout.emit("data", "y".repeat(40));
      unitResult = await unitPromise;
    } finally {
      clearTimeout(fallbackClose);
    }
    assert.equal(unitResult.reason, "error");
    assert.equal(unitResult.error.code, "CLI_IO");
    assert.match(unitResult.error.message, /exceeded 32 bytes/);
    assert.deepEqual(signals, ["SIGTERM", "SIGKILL"]);

    // 2. Real subprocess check: child ignores SIGTERM and keeps running; SIGKILL ends it promptly.
    const { file } = fakeCli(`
      process.on("SIGTERM", () => {});
      process.stdout.write("a".repeat(128));
      setTimeout(() => {}, 4_000);
    `);
    const started = Date.now();
    const realResult = await streamCli(opts(file), "alice", ["events", "tail"], {
      maxLineBytes: 64,
      killGraceMs: 80,
    });
    const elapsed = Date.now() - started;
    assert.equal(realResult.reason, "error");
    assert.equal(realResult.error.code, "CLI_IO");
    assert.match(realResult.error.message, /exceeded 64 bytes/);
    assert.ok(elapsed < 2_500, `expected SIGKILL escalation well before 4s timer, took ${elapsed}ms`);
  });
});

describe("loop/streamCli — against the real CLI", () => {
  it("consumes taskctl events tail end to end", async () => {
    const server = createServer((req, res) => {
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.write(`id: 7\ndata: ${JSON.stringify({ event: "task_created", task_id: "t1" })}\n\n`);
      res.write(`event: shutdown\ndata: ${JSON.stringify({ reason: "server_shutdown" })}\n\n`);
      res.end();
    });
    await new Promise((done) => server.listen(0, "127.0.0.1", done));
    const url = `http://127.0.0.1:${server.address().port}`;
    const events = [];
    let opened = false;
    try {
      const result = await streamCli(
        { ...opts(join(import.meta.dirname, "../../src/cli/index.mjs")), url },
        "alice",
        ["events", "tail", "--after", "6", "--idle", "1000"],
        {
          onOpen: () => {
            opened = true;
          },
          onEvent: (event) => events.push(event),
        },
      );
      assert.equal(opened, true);
      assert.deepEqual(events, [{ id: 7, data: { event: "task_created", task_id: "t1" } }]);
      assert.equal(result.reason, "shutdown");
    } finally {
      server.closeAllConnections?.();
      server.close();
    }
  });
});

describe("loop/runCliAsync & streamCli — AbortSignal & SIGKILL timer ref safety (TP-0847)", () => {
  it("runCliAsync short-circuits pre-aborted AbortSignal without spawning", async () => {
    const controller = new AbortController();
    controller.abort();
    let spawned = false;
    const res = await runCliAsync(opts("unused-cli.mjs"), "alice", ["board"], {
      signal: controller.signal,
      spawnFn: () => {
        spawned = true;
        throw new Error("should not spawn");
      },
    });
    assert.equal(spawned, false, "pre-aborted signal must not spawn a child");
    assert.equal(res.ok, false);
    assert.equal(res.code, "ABORT_ERR");
    assert.equal(res.aborted, true);
  });

  it("runCliAsync terminates a real SIGTERM-ignoring child via SIGTERM -> SIGKILL when AbortSignal fires", async () => {
    const dir = tempDir();
    const pidFile = join(dir, "child.pid");
    const { file } = fakeCli(`
      import { writeFileSync } from "node:fs";
      process.on("SIGTERM", () => {});
      writeFileSync(${JSON.stringify(pidFile)}, String(process.pid));
      setInterval(() => {}, 1000);
    `);

    const controller = new AbortController();
    const pending = runCliAsync(opts(file), "alice", ["issue", "heartbeat", "TP-1"], {
      signal: controller.signal,
      killGraceMs: 60,
      timeoutMs: 10_000,
    });

    // Wait until the real child starts and writes its PID.
    let childPid = null;
    const deadline = Date.now() + 3_000;
    while (Date.now() < deadline) {
      try {
        const raw = readFileSync(pidFile, "utf8").trim();
        if (/^\d+$/.test(raw)) {
          childPid = Number(raw);
          break;
        }
      } catch {
        // Not written yet.
      }
      await new Promise((r) => setTimeout(r, 20));
    }
    assert.ok(Number.isInteger(childPid) && childPid > 1, "child should have started");

    controller.abort();
    const res = await pending;
    assert.equal(res.ok, false);
    assert.equal(res.code, "ABORT_ERR");
    assert.equal(res.aborted, true);

    let alive = true;
    try {
      process.kill(childPid, 0);
    } catch {
      alive = false;
    }
    assert.equal(alive, false, "aborted SIGTERM-ignoring child must be dead (ESRCH) when runCliAsync resolves");
  });

  it("streamCli keeps killTimer referenced during active termination so parent exit cannot abandon SIGKILL escalation", async () => {
    let unrefCalledOnKillTimer = false;
    const realSetTimeout = globalThis.setTimeout;
    const signals = [];
    const stdout = Object.assign(new EventEmitter(), { setEncoding() {} });
    const stderr = Object.assign(new EventEmitter(), { setEncoding() {} });
    const child = Object.assign(new EventEmitter(), {
      stdout,
      stderr,
      kill(sig) {
        signals.push(sig);
        if (sig === "SIGKILL") {
          queueMicrotask(() => child.emit("close", null));
        }
      },
    });
    const controller = new AbortController();

    globalThis.setTimeout = (...args) => {
      const timer = realSetTimeout(...args);
      const origUnref = timer.unref?.bind(timer);
      timer.unref = () => {
        unrefCalledOnKillTimer = true;
        return origUnref?.();
      };
      return timer;
    };
    try {
      const p = streamCli(opts("fake-taskctl.mjs"), "alice", ["events", "tail"], {
        signal: controller.signal,
        killGraceMs: 25,
        spawnFn: () => child,
      });
      controller.abort();
      const res = await p;
      assert.equal(res.reason, "aborted");
      assert.deepEqual(signals, ["SIGTERM", "SIGKILL"]);
      assert.equal(
        unrefCalledOnKillTimer,
        false,
        "streamCli killTimer must stay referenced while actively escalating SIGTERM -> SIGKILL",
      );
    } finally {
      globalThis.setTimeout = realSetTimeout;
    }
  });
});
