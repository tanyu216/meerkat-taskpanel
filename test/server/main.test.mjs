/**
 * Step 8: the daemon's own edges — port parsing and shutdown.
 *
 * `createShutdown` exists because the promise "SIGTERM closes the board *and*
 * removes the pointer" is what the CLI's autostart relies on, and a promise that
 * can only be observed by signalling a live process is one nobody checks.
 * Extracting it makes the interesting part — including the double-signal guard —
 * a plain function.
 */

import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { after, describe, it } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

import {
  boardUrl,
  createTaskd,
  labelGcIntervalMs,
  labelGcTtlDays,
  startLabelGc,
  startSessionReaper,
} from "../../src/server/index.mjs";
import { createShutdown, main, portFromEnv, watchOrphanGuard } from "../../src/server/main.mjs";
import { acquireWriterLock, readRuntimePointer } from "../../src/core/index.mjs";
import {
  ALLOW_CIDRS_ENV,
  ALLOW_LIST_ENABLED_ENV,
  DEFAULT_PORT,
  LABEL_GC_INTERVAL_MS,
  LABEL_TTL_DAYS_DEFAULT,
  SESSION_REAP_GRACE_MS,
  SESSION_REAP_INTERVAL_MS,
  WRITER_LOCK_FILENAME,
} from "../../src/foundation/constants.mjs";
import { logFilePath } from "../../src/foundation/runtime-locator.mjs";
import { rmSyncSafe, stopChildGracefully } from "../helpers/cross-platform.mjs";

/** The real executable a service manager runs — the entry the boundary belongs to. */
const MAIN_ENTRY = fileURLToPath(new URL("../../src/server/main.mjs", import.meta.url));

const tempDirs = [];
after(() => {
  for (const dir of tempDirs) rmSyncSafe(dir);
});
const tempDir = () => {
  const dir = mkdtempSync(join(tmpdir(), "meerkat-taskpanel-main-"));
  tempDirs.push(dir);
  return dir;
};

describe("server/main — TASKD_PORT", () => {
  it("parses a port, and treats unset/blank as 'use the default'", () => {
    assert.equal(portFromEnv({}), undefined);
    assert.equal(portFromEnv({ TASKD_PORT: "" }), undefined);
    assert.equal(portFromEnv({ TASKD_PORT: "0" }), 0, "0 is a port (ephemeral), not 'unset'");
    assert.equal(portFromEnv({ TASKD_PORT: "8080" }), 8080);
    assert.equal(portFromEnv({ TASKD_PORT: String(DEFAULT_PORT) }), DEFAULT_PORT);
  });

  it("refuses nonsense rather than binding something arbitrary", () => {
    for (const value of ["abc", "-1", "70000", "12.5"]) {
      assert.equal(portFromEnv({ TASKD_PORT: value }), undefined, value);
    }
  });
});

describe("server/main — shutdown", () => {
  it("closes the board, removes the pointer and exits 0", async () => {
    const dir = tempDir();
    const pointerPath = join(dir, "runtime.json");
    writeFileSync(pointerPath, JSON.stringify({ url: "http://127.0.0.1:1" }));

    const closed = [];
    const exits = [];
    const written = [];
    const shutdown = createShutdown({
      taskd: { close: async () => closed.push(true) },
      pointerOptions: { path: pointerPath },
      exit: (code) => exits.push(code),
      logger: (event) => written.push(event),
    });

    await shutdown("SIGTERM");
    assert.deepEqual(closed, [true]);
    assert.deepEqual(exits, [0]);
    assert.equal(readRuntimePointer({ path: pointerPath }), null, "the pointer is gone");
    assert.equal(written[0].event, "shutdown_signal");
    assert.equal(written[0].signal, "SIGTERM");
    assert.match(written[0].message, /SIGTERM — closing/);
    assert.equal(written.at(-1).event, "shutdown_complete");
  });

  it("ignores a second signal while the first is still closing", async () => {
    const dir = tempDir();
    const pointerPath = join(dir, "runtime.json");
    writeFileSync(pointerPath, JSON.stringify({ url: "http://127.0.0.1:1" }));

    let closes = 0;
    const exits = [];
    const shutdown = createShutdown({
      taskd: { close: async () => { closes += 1; } },
      pointerOptions: { path: pointerPath },
      exit: (code) => exits.push(code),
      logger: () => {},
    });

    await Promise.all([shutdown("SIGTERM"), shutdown("SIGINT"), shutdown("SIGTERM")]);
    assert.equal(closes, 1, "the board is closed exactly once");
    assert.deepEqual(exits, [0]);
  });

  it("exits 1 when closing the board throws, and still removes the pointer", async () => {
    const dir = tempDir();
    const pointerPath = join(dir, "runtime.json");
    writeFileSync(pointerPath, JSON.stringify({ url: "http://127.0.0.1:1" }));

    const exits = [];
    const written = [];
    const shutdown = createShutdown({
      taskd: { close: async () => { throw new Error("already gone"); } },
      pointerOptions: { path: pointerPath },
      exit: (code) => exits.push(code),
      logger: (event) => written.push(event),
    });

    // It never rejects: the signal handler calls it as `void`, and a rejection
    // there was a second, unhandled failure on top of the first.
    await shutdown("SIGTERM");
    assert.equal(readRuntimePointer({ path: pointerPath }), null, "the pointer is still removed");
    assert.deepEqual(exits, [1], "a close that threw is a non-zero exit, not 0");
    assert.equal(written.filter((event) => event.event === "shutdown_failed").length, 1);
    assert.equal(written.at(-1).event, "shutdown_complete");
  });

  it("calls exit exactly once when signals race a failing close", async () => {
    const dir = tempDir();
    const pointerPath = join(dir, "runtime.json");
    writeFileSync(pointerPath, JSON.stringify({ url: "http://127.0.0.1:1" }));

    let closes = 0;
    const exits = [];
    const shutdown = createShutdown({
      taskd: { close: async () => { closes += 1; throw new Error("gone"); } },
      pointerOptions: { path: pointerPath },
      exit: (code) => exits.push(code),
      logger: () => {},
    });

    await Promise.all([shutdown("SIGTERM"), shutdown("SIGINT"), shutdown("SIGTERM")]);
    assert.equal(closes, 1, "the board is closed once");
    assert.deepEqual(exits, [1], "exactly one exit, with the failure code");
  });
});

describe("server/main — the daemon, started in-process", () => {
  it("writes a pointer naming the real port, and cleans up on close", async () => {
    const dir = tempDir();
    const env = {
      TASKD_DATA_DIR: dir,
      TASKD_RUNTIME_POINTER: join(dir, "runtime.json"),
      TASKD_PORT: "0",
      TASKD_HOST: "127.0.0.1",
    };
    // `register: false` keeps this test from installing signal handlers on the
    // test runner's own process.
    const taskd = await main(env, { register: false });
    try {
      const pointer = readRuntimePointer({ path: env.TASKD_RUNTIME_POINTER });
      assert.equal(pointer.url, taskd.url);
      assert.equal(pointer.port, taskd.port);
      assert.equal(pointer.dataDir, dir);
      assert.equal(pointer.pid, process.pid, "the pointer names this process");
      assert.match(pointer.tokenFile, /token$/);

      const response = await fetch(`${taskd.url}/health`);
      assert.equal((await response.json()).data.status, "ok");
    } finally {
      await taskd.close();
    }
  });

  it("releases writer.lock when the runtime pointer cannot be written", async () => {
    const dir = tempDir();
    // A file where the pointer's directory should be: `mkdirSync` fails, which
    // is the failure class the defect described (a writable board that cannot
    // publish itself).
    writeFileSync(join(dir, "blocked"), "not a directory");
    const env = {
      TASKD_DATA_DIR: dir,
      TASKD_RUNTIME_POINTER: join(dir, "blocked", "runtime.json"),
      TASKD_PORT: "0",
      TASKD_HOST: "127.0.0.1",
    };

    await assert.rejects(
      () => main(env, { register: false }),
      (err) => err?.code === "VALIDATION_FAILED",
      "the pointer failure reaches the caller",
    );

    // The lock is free again: the board was closed on the way out instead of
    // exiting while still holding it.
    const lock = acquireWriterLock(dir);
    assert.equal(typeof lock.release, "function");
    lock.release();

    // And a second start gets past the lock to the same pointer failure rather
    // than being refused with BOARD_ALREADY_RUNNING.
    await assert.rejects(
      () => main(env, { register: false }),
      (err) => err?.code === "VALIDATION_FAILED",
    );
  });

  it("shuts down gracefully when the listening server emits an error", async () => {
    const dir = tempDir();
    const env = {
      TASKD_DATA_DIR: dir,
      TASKD_RUNTIME_POINTER: join(dir, "runtime.json"),
      TASKD_PORT: "0",
      TASKD_HOST: "127.0.0.1",
    };
    const exits = [];
    const taskd = await main(env, { register: false, exit: (code) => exits.push(code) });
    try {
      assert.equal(taskd.server.listening, true);
      // The one-shot `error` listener is gone after a successful listen; without
      // the permanent one this event has no listener at all.
      taskd.server.emit("error", Object.assign(new Error("socket failed"), { code: "ECONNRESET" }));

      const deadline = Date.now() + 3_000;
      while (exits.length === 0 && Date.now() < deadline) {
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
      assert.deepEqual(exits, [1], "a daemon that cannot serve exits non-zero");
      assert.equal(readRuntimePointer({ path: env.TASKD_RUNTIME_POINTER }), null, "the pointer was removed");
      assert.equal(taskd.server.listening, false, "the board was closed");
    } finally {
      if (taskd.server.listening) await taskd.close();
    }
  });

  it("reads the install-root .env, while the process environment still wins", async () => {
    const dir = tempDir();
    const envFile = join(dir, ".env");
    const pointerPath = join(dir, "runtime.json");
    writeFileSync(
      envFile,
      [
        `TASKD_DATA_DIR=${dir}`,
        `TASKD_RUNTIME_POINTER=${pointerPath}`,
        "TASKD_PORT=0",
        "TASKD_HOST=0.0.0.0",
        "TASKD_LABEL_GC=off",
        "",
      ].join("\n"),
      { mode: 0o600 },
    );

    const taskd = await main(
      { MEERKAT_TASKPANEL_ENV_FILE: envFile, TASKD_HOST: "127.0.0.1" },
      { register: false },
    );
    try {
      assert.equal(taskd.host, "127.0.0.1", "the process environment wins over the file");
      assert.equal(taskd.board.dataDir, dir);
      assert.equal(taskd.board.envFile, envFile);
      const pointer = readRuntimePointer({ path: pointerPath });
      assert.equal(pointer.url, taskd.url);
      assert.equal(pointer.port, taskd.port);
    } finally {
      await taskd.close();
    }
  });
});

/**
 * Run the real `taskd` entry and inject one runtime failure once the board has
 * published its pointer.
 *
 * The injection is a `--import` preload, not a production test hook: the child
 * is exactly what a service manager launches (`isEntryPoint` true, the entry's
 * own crash boundary installed), and only the seed data directory is the
 * test's. The alternative — a fixture that calls `main()` — would test a
 * library call, never the entry the defect is about.
 *
 * @param {string} failure a statement run inside a timer after the pointer lands
 */
function runCrashedTaskd(failure) {
  const dir = tempDir();
  const pointerPath = join(dir, "runtime.json");
  const preloadPath = join(dir, "inject-crash.mjs");
  writeFileSync(
    preloadPath,
    [
      'import { existsSync } from "node:fs";',
      "const pointer = process.env.TASKD_RUNTIME_POINTER;",
      "const timer = setInterval(() => {",
      "  if (pointer === undefined || !existsSync(pointer)) return;",
      "  clearInterval(timer);",
      // The pointer is written after `listen`; one more turn lets `main()` finish
      // registering the boundary's cleanup before the failure lands.
      `  setTimeout(() => { ${failure} }, 50);`,
      "}, 10);",
      "",
    ].join("\n"),
  );

  const child = spawn(process.execPath, ["--import", pathToFileURL(preloadPath).href, MAIN_ENTRY], {
    env: {
      ...process.env,
      TASKD_DATA_DIR: dir,
      TASKD_RUNTIME_POINTER: pointerPath,
      TASKD_PORT: "0",
      TASKD_HOST: "127.0.0.1",
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let stderr = "";
  child.stderr.on("data", (chunk) => {
    stderr += chunk;
  });
  const exited = new Promise((resolve) => {
    child.on("close", (code, signal) => resolve({ code, signal }));
  });
  return { child, dir, pointerPath, exited, stderr: () => stderr };
}

describe("server/main — the process-level crash boundary", () => {
  const cases = [
    ["an uncaught exception", 'throw new Error("injected crash")', "uncaughtException"],
    ["an unhandled rejection", 'Promise.reject(new Error("injected rejection"))', "unhandledRejection"],
  ];

  for (const [name, failure, reason] of cases) {
    it(`${name}: one process_crash, bounded cleanup, exit 1`, async () => {
      const run = runCrashedTaskd(failure);
      let outcome;
      try {
        outcome = await Promise.race([
          run.exited,
          new Promise((_, reject) => setTimeout(() => reject(new Error("crashed taskd did not exit in 10s")), 10_000)),
        ]);
      } finally {
        await stopChildGracefully(run.child, { shutdownDir: run.dir, shutdownName: "taskd" });
      }
      const stderr = run.stderr();

      assert.equal(outcome.signal, null, "the boundary exits the process; no signal ended it");
      assert.equal(outcome.code, 1, `a crash is a controlled non-zero exit:\n${stderr}`);

      const records = stderr.split("\n").filter((line) => line.includes("event=process_crash"));
      assert.equal(records.length, 1, `exactly one crash record, got:\n${stderr}`);
      const [record] = records;
      assert.match(record, /level=error/);
      assert.match(record, /entry=taskd/, "the entry is named");
      assert.match(record, new RegExp(`reason=${reason}`));
      assert.match(record, /error="\{/, "the record carries the error object");
      assert.match(record, /injected (crash|rejection)/);

      assert.equal(existsSync(run.pointerPath), false, "this board's runtime pointer is removed");
      assert.equal(
        existsSync(join(run.dir, WRITER_LOCK_FILENAME)),
        false,
        "the write lock is released",
      );
      const log = readFileSync(logFilePath(run.dir), "utf8");
      assert.match(log, /event=shutdown_complete/, "the board was closed through the shutdown path");
      assert.doesNotMatch(log, /event=shutdown_failed/, "the bounded cleanup did not fail");
    });
  }
});

describe("server/index — the label GC timer (F1-C)", () => {
  const AGENT = { kind: "agent", id: "linus" };

  it("reads the interval and TTL from env, and honours the off switch", () => {
    assert.equal(labelGcIntervalMs({}, undefined), LABEL_GC_INTERVAL_MS);
    assert.equal(labelGcIntervalMs({ TASKD_LABEL_GC: "off" }, undefined), 0);
    assert.equal(labelGcIntervalMs({}, 50), 50);
    assert.equal(labelGcIntervalMs({}, -5), 0, "a negative interval means 'no timer'");

    assert.equal(labelGcTtlDays({}, undefined), LABEL_TTL_DAYS_DEFAULT);
    assert.equal(labelGcTtlDays({ TASKD_LABEL_TTL_DAYS: "0" }, undefined), 0);
    assert.equal(labelGcTtlDays({ TASKD_LABEL_TTL_DAYS: "7" }, undefined), 7);
    assert.equal(labelGcTtlDays({ TASKD_LABEL_TTL_DAYS: "nonsense" }, undefined), LABEL_TTL_DAYS_DEFAULT);
  });

  it("sweeps once at startup, and the timer prunes a label that stops being used", async () => {
    const logs = [];
    const taskd = await createTaskd({
      dataDir: tempDir(),
      host: "127.0.0.1",
      port: 0,
      env: {},
      logger: (event) => logs.push(event),
      // Disable the periodic timer but keep the startup sweep: the interval is
      // the injected knob F1-C asks for.
      gcIntervalMs: 0,
      gcTtlDays: 0,
    });
    try {
      assert.equal(taskd.labelGc.enabled, true);
      assert.equal(taskd.labelGc.intervalMs, 0);
      assert.deepEqual(taskd.labelGc.last, { archived: [], kept: 0, mismatched: [] }, "startup sweep on an empty board");
      // The schedule is recorded once at startup; a *sweep* that collects
      // nothing stays silent (that is what the timer relies on).
      assert.equal(logs.filter((entry) => entry.event === "label_gc_scheduled").length, 1);
      assert.deepEqual(
        logs.filter((entry) =>
          ["label_gc", "label_gc_failed", "label_gc_mismatch"].includes(entry.event)),
        [],
        "a sweep that collects nothing is silent",
      );

      const { commands, repos } = taskd.board;
      commands.createProject({ id: "proj", name: "P", actor: AGENT });
      const task = commands.createTask({ projectId: "proj", title: "a", labels: ["Temp"], actor: AGENT });
      commands.updateTask({ id: task.id, patch: { labels: [] }, actor: AGENT });
      assert.equal(repos.labels.getByNorm("proj", "temp").archivedAt, null);

      const result = taskd.labelGc.run();
      assert.deepEqual(result.archived.map((label) => label.displayName), ["Temp"]);
      assert.notEqual(repos.labels.getByNorm("proj", "temp").archivedAt, null);
      const gcRow = taskd.board.db.prepare("SELECT * FROM task_activities WHERE event = 'label_gc'").get();
      assert.equal(gcRow.task_id, null);
      assert.equal(logs.filter((entry) => entry.event === "label_gc").length, 1, "a collecting sweep is logged");
    } finally {
      await taskd.close();
    }
  });

  it("fires on its own once the interval elapses", async () => {
    const taskd = await createTaskd({
      dataDir: tempDir(),
      host: "127.0.0.1",
      port: 0,
      env: { TASKD_LABEL_TTL_DAYS: "0" },
      gcIntervalMs: 25,
    });
    try {
      const { commands, repos } = taskd.board;
      commands.createProject({ id: "proj", name: "P", actor: AGENT });
      const task = commands.createTask({ projectId: "proj", title: "a", labels: ["Timed"], actor: AGENT });
      commands.updateTask({ id: task.id, patch: { labels: [] }, actor: AGENT });

      const deadline = Date.now() + 3_000;
      while (Date.now() < deadline && repos.labels.getByNorm("proj", "timed").archivedAt === null) {
        await new Promise((resolve) => setTimeout(resolve, 20));
      }
      assert.notEqual(
        repos.labels.getByNorm("proj", "timed").archivedAt,
        null,
        "the unref'd timer swept without being called",
      );
    } finally {
      await taskd.close();
    }
  });

  it("is off entirely when TASKD_LABEL_GC=off", async () => {
    const taskd = await createTaskd({
      dataDir: tempDir(),
      host: "127.0.0.1",
      port: 0,
      env: { TASKD_LABEL_GC: "off", TASKD_LABEL_TTL_DAYS: "0" },
    });
    try {
      assert.equal(taskd.labelGc.enabled, false);
      assert.equal(taskd.labelGc.intervalMs, 0);
      assert.equal(taskd.labelGc.last, null, "not even the startup sweep ran");

      const { commands, repos } = taskd.board;
      commands.createProject({ id: "proj", name: "P", actor: AGENT });
      const task = commands.createTask({ projectId: "proj", title: "a", labels: ["Keep"], actor: AGENT });
      commands.updateTask({ id: task.id, patch: { labels: [] }, actor: AGENT });
      assert.equal(repos.labels.getByNorm("proj", "keep").archivedAt, null);
    } finally {
      await taskd.close();
    }
  });

  it("A3 · one throwing timer callback is one record, and the daemon keeps serving", async () => {
    // The timer/callback class of the TP-0335 matrix, on the real daemon: the
    // unref'd label-GC interval fires a sweep that throws. The interval must
    // survive, the daemon must still answer, and no `process_crash` may appear.
    const logs = [];
    const taskd = await createTaskd({
      dataDir: tempDir(),
      host: "127.0.0.1",
      port: 0,
      env: {},
      logger: (event) => logs.push(event),
      gcIntervalMs: 25,
      gcTtlDays: 0,
    });
    try {
      const { commands } = taskd.board;
      const real = commands.collectUnusedLabels;
      commands.collectUnusedLabels = () => {
        commands.collectUnusedLabels = real;
        throw new Error("the sweep timer blew up");
      };

      const deadline = Date.now() + 3_000;
      while (Date.now() < deadline && !logs.some((entry) => entry.event === "label_gc_failed")) {
        await new Promise((resolve) => setTimeout(resolve, 20));
      }
      const failures = logs.filter((entry) => entry.event === "label_gc_failed");
      assert.equal(failures.length, 1, `one failure is one record: ${JSON.stringify(failures)}`);
      assert.match(failures[0].message ?? "", /blew up/);
      assert.equal(logs.some((entry) => entry.event === "process_crash"), false);

      // The daemon still serves a real request...
      const health = await fetch(`${taskd.url}/health`);
      assert.equal(health.status, 200);

      // ...and the timer was never disarmed: the next tick sweeps for real.
      const next = taskd.labelGc.run();
      assert.equal(next.failed, undefined, "the next sweep is a real one");
      assert.deepEqual(next.mismatched, []);
      assert.equal(logs.filter((entry) => entry.event === "label_gc_failed").length, 1, "no second record");
    } finally {
      await taskd.close();
    }
  });

  it("logs a failed sweep instead of taking the daemon down", () => {
    const logs = [];
    const gc = startLabelGc({
      board: { commands: { collectUnusedLabels: () => { throw new Error("boom"); } } },
      env: {},
      logger: (event) => logs.push(event),
      options: { gcIntervalMs: 0 },
    });
    assert.equal(gc.last.failed, true);
    assert.deepEqual(gc.last.archived, []);
    assert.equal(logs.filter((entry) => entry.event === "label_gc_failed").length, 1);
    gc.stop();
  });
});

describe("server/main — the container reconcile at startup", () => {
  const AGENT = { kind: "agent", id: "linus" };

  it("repairs a missed closure when the board restarts, and says so", async () => {
    const dataDir = tempDir();
    const report = {
      conclusion: "done",
      acceptance: [{ text: "a", status: "met" }],
      evidence: [
        { kind: "commit", sha: "abc1234" },
        { kind: "path", path: "x" },
      ],
    };

    // Build the missed-event shape: a child finished with no container above it,
    // then an epic attached after the fact (`relation add` fires no status hook).
    const first = await createTaskd({ dataDir, host: "127.0.0.1", port: 0, env: {} });
    let epicId;
    try {
      const { commands } = first.board;
      commands.createProject({ id: "proj", name: "P", actor: AGENT });
      const child = commands.createTask({
        projectId: "proj",
        title: "child",
        acceptanceMode: "off",
        actor: AGENT,
      });
      commands.claim({ id: child.id, actor: AGENT });
      commands.deliver({ taskId: child.id, report, actor: AGENT });
      commands.moveStatus({ id: child.id, to: "done", actor: { kind: "human", id: "Terry" } });
      const epic = commands.createTask({ projectId: "proj", title: "container", kind: "epic", actor: AGENT });
      commands.addRelation({ type: "parent", source: epic.id, target: child.id, actor: AGENT });
      assert.equal(commands.getTask({ id: epic.id }).status, "todo");
      epicId = epic.id;
    } finally {
      await first.close();
    }

    const logs = [];
    const second = await createTaskd({
      dataDir,
      host: "127.0.0.1",
      port: 0,
      env: {},
      logger: (event) => logs.push(event),
    });
    try {
      assert.equal(second.containerSweep.ran, true);
      assert.equal(second.board.repos.tasks.get(epicId).status, "in_review", "the startup sweep repaired the container");
      assert.equal(
        second.containerSweep.last.actions.filter((entry) => entry.action === "close").length,
        1,
        "one container was closed",
      );
      assert.equal(logs.filter((entry) => entry.event === "container_sweep").length, 1);
      const note = second.board.repos.comments.list({ taskId: epicId })[0];
      assert.match(note.body, /^Auto-rollup \(sweep\): 1\/1 child card/);
    } finally {
      await second.close();
    }
  });

  it("can be switched off for a board that wants no startup write", async () => {
    const taskd = await createTaskd({
      dataDir: tempDir(),
      host: "127.0.0.1",
      port: 0,
      env: {},
      containerSweep: false,
    });
    try {
      assert.equal(taskd.containerSweep.ran, false);
      assert.equal(taskd.containerSweep.last, null);
    } finally {
      await taskd.close();
    }
  });
});

describe("server/index — the dead-session reaper (ADR 0035)", () => {
  const AGENT = { kind: "agent", id: "linus" };

  /** A pid no process owns: a child that has already exited and been reaped. */
  function deadPid() {
    const child = spawnSync(process.execPath, ["-e", ""], { encoding: "utf8" });
    assert.equal(child.status, 0);
    assert.ok(Number.isInteger(child.pid) && child.pid > 1);
    return child.pid;
  }

  it("arms a 15 s timer with a 30 s grace by default, and clears it at close", async () => {
    const logs = [];
    const taskd = await createTaskd({
      dataDir: tempDir(),
      host: "127.0.0.1",
      port: 0,
      env: {},
      logger: (event) => logs.push(event),
      sessionReapIntervalMs: 25,
    });
    try {
      assert.equal(taskd.sessionReaper.enabled, true);
      assert.equal(taskd.sessionReaper.intervalMs, 25);
      assert.equal(taskd.sessionReaper.graceMs, SESSION_REAP_GRACE_MS);
      assert.equal(taskd.sessionReaper.running, true);
      assert.equal(logs.filter((entry) => entry.event === "session_reaper_scheduled").length, 1);
    } finally {
      await taskd.close();
    }
    assert.equal(taskd.sessionReaper.running, false, "close() clears the timer");

    // The shipped schedule: 15 s between ticks, 30 s of grace.
    const defaults = await createTaskd({ dataDir: tempDir(), host: "127.0.0.1", port: 0, env: {} });
    try {
      assert.equal(defaults.sessionReaper.intervalMs, SESSION_REAP_INTERVAL_MS);
      assert.equal(defaults.sessionReaper.graceMs, SESSION_REAP_GRACE_MS);
      assert.equal(defaults.sessionReaper.running, true);
    } finally {
      await defaults.close();
    }
  });

  it("reaps a dead conversation on its own clock", async () => {
    const taskd = await createTaskd({
      dataDir: tempDir(),
      host: "127.0.0.1",
      port: 0,
      env: {},
      sessionReapIntervalMs: 25,
      sessionReapGraceMs: 0,
    });
    try {
      const { commands, repos } = taskd.board;
      commands.createProject({ id: "proj", name: "P", actor: AGENT });
      const task = commands.createTask({ projectId: "proj", title: "a", actor: AGENT });
      const session = commands.registerSession({
        taskId: task.id,
        seg: "worker",
        owner: "linus",
        ownerKind: "claude",
        sessionId: "s-1",
        pid: deadPid(),
      });

      const deadline = Date.now() + 3_000;
      while (Date.now() < deadline && repos.sessions.get(session.id).status === "running") {
        await new Promise((resolve) => setTimeout(resolve, 20));
      }
      assert.equal(
        repos.sessions.get(session.id).status,
        "failed",
        "the unref'd timer closed the dead row without being called",
      );
    } finally {
      await taskd.close();
    }
  });

  it("is off entirely when sessionReaper is false", async () => {
    const taskd = await createTaskd({
      dataDir: tempDir(),
      host: "127.0.0.1",
      port: 0,
      env: {},
      sessionReaper: false,
      sessionReapGraceMs: 0,
    });
    try {
      assert.equal(taskd.sessionReaper.enabled, false);
      assert.equal(taskd.sessionReaper.intervalMs, 0);
      assert.equal(taskd.sessionReaper.running, false);
      assert.equal(taskd.sessionReaper.last, null);

      const { commands, repos } = taskd.board;
      commands.createProject({ id: "proj", name: "P", actor: AGENT });
      const task = commands.createTask({ projectId: "proj", title: "a", actor: AGENT });
      const session = commands.registerSession({
        taskId: task.id,
        seg: "worker",
        owner: "linus",
        ownerKind: "claude",
        sessionId: "s-1",
        pid: deadPid(),
      });
      // No timer fired, so nothing was closed; the manual entry point still works.
      assert.equal(repos.sessions.get(session.id).status, "running");
      assert.deepEqual(taskd.sessionReaper.run().reaped.map((row) => row.id), [session.id]);
    } finally {
      await taskd.close();
    }
  });

  it("logs a failed tick instead of taking the daemon down", () => {
    const logs = [];
    const reaper = startSessionReaper({
      board: { commands: { reapDeadSessions: () => { throw new Error("boom"); } } },
      logger: (event) => logs.push(event),
      options: { sessionReaper: false },
    });
    assert.equal(reaper.run().failed, true);
    const failure = logs.find((entry) => entry.event === "session_reaper_failed");
    assert.equal(failure?.level, "error");
    assert.equal(logs.some((entry) => entry.event === "process_crash"), false);
    reaper.stop();
  });
});

describe("server/main — the URL a client is told to use", () => {
  it("maps a wildcard bind to loopback and brackets an IPv6 literal", () => {
    assert.equal(boardUrl("0.0.0.0", 9527), "http://127.0.0.1:9527");
    assert.equal(boardUrl("::", 9527), "http://127.0.0.1:9527");
    assert.equal(boardUrl("127.0.0.1", 0), "http://127.0.0.1:0");
    assert.equal(boardUrl("::1", 4321), "http://[::1]:4321");
    assert.equal(boardUrl("board.local", 80), "http://board.local:80");
  });
});

describe("server/main — the config hot reload (TP-0561)", () => {
  it("a hand edit of the config file lands on the running daemon", async () => {
    const dir = tempDir();
    const envFile = join(dir, ".env");
    writeFileSync(envFile, `${ALLOW_LIST_ENABLED_ENV}=true\n${ALLOW_CIDRS_ENV}=10.0.0.0/8\n`);
    const env = {
      TASKD_DATA_DIR: dir,
      TASKD_RUNTIME_POINTER: join(dir, "runtime.json"),
      TASKD_PORT: "0",
      TASKD_HOST: "127.0.0.1",
      MEERKAT_TASKPANEL_ENV_FILE: envFile,
    };
    const taskd = await main(env, { register: false });
    try {
      const access = async () => (await (await fetch(`${taskd.url}/api/v1/access`)).json()).data;
      assert.deepEqual((await access()).allow_list.cidrs, ["10.0.0.0/8"]);

      writeFileSync(envFile, `${ALLOW_LIST_ENABLED_ENV}=true\n${ALLOW_CIDRS_ENV}=192.168.0.0/16\n`);
      const deadline = Date.now() + 5_000;
      let landed = false;
      while (!landed && Date.now() < deadline) {
        await new Promise((resolve) => setTimeout(resolve, 50));
        landed = JSON.stringify((await access()).allow_list.cidrs) === '["192.168.0.0/16"]';
      }
      assert.equal(landed, true, "the reload applied within the poll bound, no restart");
      assert.match(
        readFileSync(logFilePath(dir), "utf8"),
        /event=config_reloaded/,
        "the reload is on the durable record",
      );
    } finally {
      if (taskd.server.listening) await taskd.close();
    }
  });
});

describe("server/main — orphan guard", () => {
  it("triggers after consecutive misses for missing dataDir, lock, entry, or reassigned lock", () => {
    const cases = [
      {
        name: "data_dir_missing",
        exists: (p) => p !== "/data",
        readJson: () => ({ pid: 123 }),
        expected: "data_dir_missing",
      },
      {
        name: "lock_missing",
        exists: (p) => p !== "/data/writer.lock",
        readJson: () => null,
        expected: "lock_missing",
      },
      {
        name: "lock_reassigned",
        exists: () => true,
        readJson: () => ({ pid: 999 }),
        expected: "lock_reassigned",
      },
      {
        name: "entry_missing",
        exists: (p) => p !== "/worktree/src/server/main.mjs",
        readJson: () => ({ pid: 123 }),
        expected: "entry_missing",
      },
    ];

    for (const c of cases) {
      const reasons = [];
      const guard = watchOrphanGuard({
        dataDir: "/data",
        lockPath: "/data/writer.lock",
        entryPath: "/worktree/src/server/main.mjs",
        pid: 123,
        pollMs: 0,
        consecutiveMisses: 2,
        exists: c.exists,
        readJson: c.readJson,
        onOrphan: (reason) => reasons.push(reason),
      });
      try {
        guard.check();
        assert.deepEqual(reasons, [], `${c.name}: one miss does not fire`);
        guard.check();
        assert.deepEqual(reasons, [c.expected], `${c.name}: second consecutive miss fires`);
        guard.check();
        assert.deepEqual(reasons, [c.expected], `${c.name}: fires at most once`);
      } finally {
        guard.stop();
      }
    }
  });

  it("resets the miss counter after a single transient blip", () => {
    let entryPresent = true;
    const reasons = [];
    const guard = watchOrphanGuard({
      dataDir: "/data",
      lockPath: "/data/writer.lock",
      entryPath: "/worktree/src/server/main.mjs",
      pid: 123,
      pollMs: 0,
      consecutiveMisses: 2,
      exists: (p) => (p === "/worktree/src/server/main.mjs" ? entryPresent : true),
      readJson: () => ({ pid: 123 }),
      onOrphan: (reason) => reasons.push(reason),
    });
    try {
      entryPresent = false;
      guard.check();
      assert.deepEqual(reasons, []);
      entryPresent = true;
      guard.check();
      entryPresent = false;
      guard.check();
      assert.deepEqual(reasons, [], "transient miss reset the counter");
    } finally {
      guard.stop();
    }
  });

  it("shuts down main() cleanly when its entry file disappears (deleted worktree)", async () => {
    const dir = tempDir();
    const pointerPath = join(dir, "runtime.json");
    const entryFile = join(dir, "fake-main.mjs");
    writeFileSync(entryFile, "// simulated worktree entry\n");

    const exits = [];
    let resolveExit;
    const exited = new Promise((resolve) => {
      resolveExit = resolve;
    });
    const taskd = await main(
      {
        TASKD_DATA_DIR: dir,
        TASKD_RUNTIME_POINTER: pointerPath,
        TASKD_PORT: "0",
        TASKD_HOST: "127.0.0.1",
      },
      {
        register: true,
        orphanEntryPath: entryFile,
        orphanPollMs: 25,
        orphanMisses: 2,
        exit: (code) => {
          exits.push(code);
          resolveExit(code);
        },
      },
    );
    try {
      assert.equal(existsSync(pointerPath), true);
      rmSync(entryFile, { force: true });
      const code = await Promise.race([
        exited,
        new Promise((_, reject) => setTimeout(() => reject(new Error("orphan shutdown timed out")), 3_000)),
      ]);
      assert.equal(code, 0);
      assert.deepEqual(exits, [0]);
      assert.equal(existsSync(pointerPath), false, "runtime pointer removed on orphan shutdown");
      assert.equal(existsSync(join(dir, WRITER_LOCK_FILENAME)), false, "writer lock released");
      assert.match(readFileSync(logFilePath(dir), "utf8"), /event=orphan_shutdown/);
    } finally {
      if (taskd.server.listening) await taskd.close();
    }
  });
});
