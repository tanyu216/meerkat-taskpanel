/**
 * The config hot reload (TP-0561): a running `taskd` tracks the install-root
 * `.env` — a reload lands the state a restart would produce, within one poll
 * interval, minus the four process-location keys.
 *
 * The file is watched by **stat polling** (mtime + ctime + size), not
 * `fs.watch`: the panel's and install.sh's own write path is tmp-then-rename,
 * which a file watcher loses, and event semantics differ per platform. Tests
 * drive real files in a temp directory with a shrunken interval — the same
 * edits a hand, `install.sh` or the panel would make.
 */

import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { after, describe, it } from "node:test";

import { rmSyncSafe } from "../helpers/cross-platform.mjs";

import { createConfigWatcher, watchFileChanges } from "../../src/foundation/config-watch.mjs";
import { loadEnvFile } from "../../src/foundation/env-config.mjs";
import { createDaemonLogger } from "../../src/server/main.mjs";
import { createTaskd } from "../../src/server/index.mjs";
import {
  ALLOW_CIDRS_ENV,
  ALLOW_LIST_ENABLED_ENV,
  ENV_FILE_ENV,
  LABEL_GC_ENV,
  LABEL_TTL_DAYS_ENV,
  LOG_KEEP_ENV,
  LOG_LEVEL_ENV,
  LOG_MAX_BYTES_ENV,
  PORT_ENV,
} from "../../src/foundation/constants.mjs";

const tempDirs = [];
const watchers = [];

function tempDir() {
  const dir = mkdtempSync(join(tmpdir(), "meerkat-taskpanel-config-watch-"));
  tempDirs.push(dir);
  return dir;
}

function track(watcher) {
  watchers.push(watcher);
  return watcher;
}

after(async () => {
  for (const watcher of watchers) watcher.stop?.();
  for (const taskd of boards) await taskd.close().catch(() => {});
  for (const dir of tempDirs) rmSyncSafe(dir);
});

/** Poll `check` until it holds or the deadline passes — the watcher's own pace. */
async function waitFor(check, { timeoutMs = 2000, stepMs = 10 } = {}) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    if (check()) return;
    if (Date.now() > deadline) throw new Error("condition not met within the deadline");
    await new Promise((resolve) => setTimeout(resolve, stepMs));
  }
}

let touchTick = 0;

/** Bump mtime without changing content — the editor's no-op save (NTFS-safe). */
function touch(file) {
  touchTick += 2;
  const future = new Date(Date.now() + touchTick * 1000);
  utimesSync(file, future, future);
}

/** Write file and advance mtime so same-length overwrites register inside one NTFS tick. */
function writeAndBump(file, text) {
  writeFileSync(file, text);
  touch(file);
}

describe("server/config-watch — the file-change primitive", () => {
  it("fires when the file's bytes change", async () => {
    const dir = tempDir();
    const file = join(dir, ".env");
    writeFileSync(file, "A=1\n");
    let fires = 0;
    track(watchFileChanges({ file, intervalMs: 15, onChange: () => { fires += 1; } }));
    writeFileSync(file, "A=22\n");
    await waitFor(() => fires >= 1);
    writeFileSync(file, "A=333\n");
    await waitFor(() => fires >= 2);
  });

  it("fires when an absent file appears", async () => {
    const dir = tempDir();
    const file = join(dir, ".env");
    let fires = 0;
    track(watchFileChanges({ file, intervalMs: 15, onChange: () => { fires += 1; } }));
    writeFileSync(file, "A=1\n");
    await waitFor(() => fires >= 1);
  });

  it("keeps watching after a failed read attempt (the signature advances)", async () => {
    // The onChange throwing must not wedge the watcher: the next real change
    // is still observed (a torn write heals itself the same way).
    const dir = tempDir();
    const file = join(dir, ".env");
    writeFileSync(file, "A=1\n");
    let fires = 0;
    track(watchFileChanges({
      file,
      intervalMs: 15,
      onChange: () => {
        fires += 1;
        throw new Error("declined");
      },
    }));
    writeFileSync(file, "A=22\n");
    await waitFor(() => fires >= 1);
    writeFileSync(file, "A=333\n");
    await waitFor(() => fires >= 2);
  });

  it("skips a tick whose stat fails, and recovers when it reads again", async () => {
    // An unreadable stat (EACCES, …) is not a change: the tick skips silently
    // and the next one retries, without losing the watcher.
    const dir = tempDir();
    const file = join(dir, ".env");
    writeFileSync(file, "A=1\n");
    let failing = false;
    let fires = 0;
    const watcher = track(watchFileChanges({
      file,
      intervalMs: 15,
      onChange: () => {
        fires += 1;
      },
      stat: (path) => {
        if (failing) {
          throw Object.assign(new Error("denied"), { code: "EACCES" });
        }
        return statSync(path);
      },
    }));
    failing = true;
    writeFileSync(file, "A=22\n");
    await new Promise((resolve) => setTimeout(resolve, 60));
    assert.equal(fires, 0, "no fire while the stat is unreadable");
    failing = false;
    await waitFor(() => fires >= 1);
    void watcher;
  });

  it("arms nothing at a zero interval", async () => {
    const dir = tempDir();
    const file = join(dir, ".env");
    writeFileSync(file, "A=1\n");
    let fires = 0;
    const watcher = track(watchFileChanges({ file, intervalMs: 0, onChange: () => { fires += 1; } }));
    writeFileSync(file, "A=2\n");
    await new Promise((resolve) => setTimeout(resolve, 60));
    assert.equal(fires, 0);
    assert.equal(watcher.lastSeen, null);
    watcher.stop();
  });

  it("stop() ends observation", async () => {
    const dir = tempDir();
    const file = join(dir, ".env");
    writeFileSync(file, "A=1\n");
    let fires = 0;
    const watcher = track(watchFileChanges({ file, intervalMs: 15, onChange: () => { fires += 1; } }));
    writeFileSync(file, "A=22\n");
    await waitFor(() => fires >= 1);
    watcher.stop();
    await new Promise((resolve) => setTimeout(resolve, 60));
    const atStop = fires;
    writeFileSync(file, "A=3\n");
    await new Promise((resolve) => setTimeout(resolve, 60));
    assert.equal(fires, atStop, "no further fires after stop()");
  });
});

describe("server/config-watch — the .env watcher", () => {
  it("applies a change and records which keys changed", async () => {
    const dir = tempDir();
    const file = join(dir, ".env");
    writeFileSync(file, `${ALLOW_CIDRS_ENV}=10.0.0.0/8\n`);
    const applied = [];
    const events = [];
    const initial = loadEnvFile({ flag: file, env: {} });
    track(createConfigWatcher({
      file,
      load: () => loadEnvFile({ flag: file, env: {} }),
      vars: initial.vars,
      intervalMs: 15,
      apply: (loaded) => applied.push(loaded),
      logger: (event) => events.push(event),
    }));
    writeFileSync(file, `${ALLOW_CIDRS_ENV}=192.168.0.0/16\n`);

    await waitFor(() => applied.length >= 1);
    assert.equal(applied[0].vars.get(ALLOW_CIDRS_ENV), "192.168.0.0/16");
    const reloaded = events.find((event) => event.event === "config_reloaded");
    assert.ok(reloaded, "the reload is on the record");
    assert.deepEqual(reloaded.changed, [ALLOW_CIDRS_ENV]);
  });

  it("declines an invalid edit as a whole, then applies the healed file", async () => {
    const dir = tempDir();
    const file = join(dir, ".env");
    writeFileSync(file, `${ALLOW_CIDRS_ENV}=10.0.0.0/8\n`);
    const applied = [];
    const events = [];
    const initial = loadEnvFile({ flag: file, env: {} });
    track(createConfigWatcher({
      file,
      load: () => loadEnvFile({ flag: file, env: {} }),
      vars: initial.vars,
      intervalMs: 15,
      apply: (loaded) => applied.push(loaded),
      logger: (event) => events.push(event),
    }));

    // A typo must not land, and must not crash the watcher.
    writeFileSync(file, `${ALLOW_CIDRS_ENV}=10.0.0.0/8\nTASKD_URLL=nope\n`);
    await waitFor(() => events.some((event) => event.event === "config_reload_failed"));
    assert.equal(applied.length, 0, "nothing was applied from an invalid file");

    // The watcher is still standing: a valid edit lands.
    writeFileSync(file, `${ALLOW_CIDRS_ENV}=192.168.0.0/8\n`);
    await waitFor(() => applied.length >= 1);
    assert.equal(applied[0].vars.get(ALLOW_CIDRS_ENV), "192.168.0.0/8");
    const reloaded = events.filter((event) => event.event === "config_reloaded");
    assert.deepEqual(reloaded[0].changed, [ALLOW_CIDRS_ENV], "the diff is against the last applied state");
  });

  it("skips a no-op save (same bytes, new timestamp)", async () => {
    const dir = tempDir();
    const file = join(dir, ".env");
    writeFileSync(file, `${ALLOW_CIDRS_ENV}=10.0.0.0/8\n`);
    const applied = [];
    const events = [];
    const initial = loadEnvFile({ flag: file, env: {} });
    track(createConfigWatcher({
      file,
      load: () => loadEnvFile({ flag: file, env: {} }),
      vars: initial.vars,
      intervalMs: 15,
      apply: (loaded) => applied.push(loaded),
      logger: (event) => events.push(event),
    }));
    await waitFor(() => events.length >= 0); // let one tick pass
    touch(file);
    await new Promise((resolve) => setTimeout(resolve, 80));
    assert.equal(applied.length, 0, "identical content is not re-applied");
    assert.equal(events.some((event) => event.event === "config_reloaded"), false);
  });

  it("keeps the last applied values when the file disappears, and applies it again on return", async () => {
    const dir = tempDir();
    const file = join(dir, ".env");
    writeFileSync(file, `${ALLOW_CIDRS_ENV}=10.0.0.0/8\n`);
    const applied = [];
    const events = [];
    const initial = loadEnvFile({ flag: file, env: {} });
    track(createConfigWatcher({
      file,
      load: () => loadEnvFile({ flag: file, env: {} }),
      vars: initial.vars,
      intervalMs: 15,
      apply: (loaded) => applied.push(loaded),
      logger: (event) => events.push(event),
    }));

    rmSync(file);
    await waitFor(() => events.some((event) => event.event === "config_reload_failed"));
    assert.equal(applied.length, 0, "absence is not an instruction");

    writeFileSync(file, `${ALLOW_CIDRS_ENV}=192.168.0.0/8\n`);
    await waitFor(() => applied.length >= 1);
    assert.equal(applied[0].vars.get(ALLOW_CIDRS_ENV), "192.168.0.0/8");
  });

  it("logs the schedule once, and arms nothing at a zero interval", async () => {
    const dir = tempDir();
    const file = join(dir, ".env");
    writeFileSync(file, `${ALLOW_CIDRS_ENV}=10.0.0.0/8\n`);
    const events = [];
    track(createConfigWatcher({
      file,
      load: () => loadEnvFile({ flag: file, env: {} }),
      intervalMs: 15,
      apply: () => {},
      logger: (event) => events.push(event),
    }));
    await waitFor(() => events.length >= 1);
    assert.equal(events[0].event, "config_watch_scheduled");
    assert.equal(events[0].interval_ms, 15);

    const silent = [];
    const disabled = track(createConfigWatcher({
      file,
      load: () => loadEnvFile({ flag: file, env: {} }),
      intervalMs: 0,
      apply: () => {},
      logger: (event) => silent.push(event),
    }));
    await new Promise((resolve) => setTimeout(resolve, 60));
    assert.deepEqual(silent, [], "a zero interval arms nothing and logs nothing");
    assert.equal(disabled.lastSeen, null);
    disabled.stop();
  });

  it("declines a vanished default-path file (present: false) without applying", async () => {
    const dir = tempDir();
    const file = join(dir, ".env");
    writeFileSync(file, `${ALLOW_CIDRS_ENV}=10.0.0.0/8\n`);
    const applied = [];
    const events = [];
    track(createConfigWatcher({
      file,
      // The shape `main` hands over for the default resolution: a vanished
      // file is a result (`present: false`), not a throw.
      load: () =>
        loadEnvFile({ env: { [ENV_FILE_ENV]: file }, root: dir, cwd: dir }),
      intervalMs: 15,
      apply: (loaded) => applied.push(loaded),
      logger: (event) => events.push(event),
    }));

    rmSync(file);
    await waitFor(() => events.some((event) => event.event === "config_reload_failed"));
    const failed = events.find((event) => event.event === "config_reload_failed");
    assert.equal(failed.code, null);
    assert.match(failed.message, /gone/);
    assert.deepEqual(applied, [], "absence is not an instruction");

    writeFileSync(file, `${ALLOW_CIDRS_ENV}=172.16.0.0/12\n`);
    await waitFor(() => applied.length >= 1);
  });

  it("declines when the consumer's derivation throws, keeping the previous state", async () => {
    const dir = tempDir();
    const file = join(dir, ".env");
    writeFileSync(file, `${ALLOW_CIDRS_ENV}=10.0.0.0/8\n`);
    const applied = [];
    const events = [];
    track(createConfigWatcher({
      file,
      load: () => loadEnvFile({ flag: file, env: {} }),
      intervalMs: 15,
      apply: (loaded) => {
        // The board's phase-1 derivation: one bad CIDR throws before any
        // live state moves.
        if (loaded.vars.get(ALLOW_CIDRS_ENV) === "not-a-cidr-value") {
          throw Object.assign(new Error("bad range"), { code: "ACCESS_CONFIG_INVALID" });
        }
        applied.push(loaded);
      },
      logger: (event) => events.push(event),
    }));

    writeFileSync(file, `${ALLOW_CIDRS_ENV}=not-a-cidr-value\n`);
    await waitFor(() => events.some((event) => event.event === "config_reload_failed"));
    assert.equal(
      events.find((event) => event.event === "config_reload_failed").code,
      "ACCESS_CONFIG_INVALID",
    );
    assert.deepEqual(applied, []);

    writeFileSync(file, `${ALLOW_CIDRS_ENV}=172.16.0.0/12\n`);
    await waitFor(() => applied.length >= 1);
    assert.equal(applied[0].vars.get(ALLOW_CIDRS_ENV), "172.16.0.0/12", "the baseline never moved");
  });

  it("survives a declined reload with no logger to tell", async () => {
    const dir = tempDir();
    const file = join(dir, ".env");
    writeFileSync(file, `${ALLOW_CIDRS_ENV}=10.0.0.0/8\n`);
    const applied = [];
    track(createConfigWatcher({
      file,
      load: () => loadEnvFile({ flag: file, env: {} }),
      intervalMs: 15,
      apply: (loaded) => applied.push(loaded),
      logger: undefined,
    }));
    writeFileSync(file, "broken line\n");
    await new Promise((resolve) => setTimeout(resolve, 80));
    writeFileSync(file, `${ALLOW_CIDRS_ENV}=172.16.0.0/12\n`);
    await waitFor(() => applied.length >= 1);
    assert.equal(applied[0].vars.get(ALLOW_CIDRS_ENV), "172.16.0.0/12");
  });

  it("treats an absent-at-start file as armed and waiting", async () => {
    // The board that started before install.sh seeded `.env`: the first save
    // must land without a restart.
    const dir = tempDir();
    const file = join(dir, ".env");
    const applied = [];
    track(createConfigWatcher({
      file,
      load: () => loadEnvFile({ flag: file, env: {} }),
      intervalMs: 15,
      apply: (loaded) => applied.push(loaded),
      logger: () => {},
    }));
    writeFileSync(file, `${ALLOW_LIST_ENABLED_ENV}=true\n${ALLOW_CIDRS_ENV}=10.0.0.0/8\n`);
    await waitFor(() => applied.length >= 1);
    assert.equal(applied[0].present, true);
    assert.equal(applied[0].vars.get(ALLOW_CIDRS_ENV), "10.0.0.0/8");
  });
});

// ---------------------------------------------------------------------------
// The board integration: a hand edit of `.env` (or of the served token file)
// lands without a restart. Every board here runs the watcher at 15 ms.
//
// The boards pass `env: {}` on purpose: the process environment wins key by
// key, so mirroring the file's keys into it would shadow the very edit the
// test makes. `main` is the caller that hands a real merged environment over.
// ---------------------------------------------------------------------------

const boards = [];

async function startBoard(options = {}) {
  const dataDir = options.dataDir ?? tempDir();
  const envFile = options.envFile === undefined ? join(dataDir, ".env") : options.envFile;
  const taskd = await createTaskd({
    host: "127.0.0.1",
    port: 0,
    env: {},
    dataDir,
    envFile,
    configWatchIntervalMs: 15,
    envVars: envFile !== null && existsSync(envFile) ? loadEnvFile({ flag: envFile, env: {} }).vars : new Map(),
    ...options,
  });
  boards.push(taskd);
  return taskd;
}

const accessOf = async (taskd) => {
  const response = await fetch(`${taskd.url}/api/v1/access`);
  return (await response.json()).data;
};

const reloadsIn = (events) => events.filter((event) => event.event === "config_reloaded");

describe("server/config-watch — a running board applies a hand edit", () => {
  after(async () => {
    for (const taskd of boards) await taskd.close().catch(() => {});
  });

  it("a. applies an allow-list edit on the next poll, with no restart", async () => {
    const dir = tempDir();
    const envFile = join(dir, ".env");
    writeFileSync(envFile, `${ALLOW_LIST_ENABLED_ENV}=true\n${ALLOW_CIDRS_ENV}=10.0.0.0/8\n`);
    const events = [];
    const taskd = await startBoard({ dataDir: dir, envFile, logger: (event) => events.push(event) });

    assert.deepEqual((await accessOf(taskd)).allow_list.cidrs, ["10.0.0.0/8"]);
    writeFileSync(envFile, `${ALLOW_LIST_ENABLED_ENV}=true\n${ALLOW_CIDRS_ENV}=192.168.0.0/16,10.0.0.0/8\n`);
    await waitFor(() => reloadsIn(events).length >= 1);

    const access = await accessOf(taskd);
    assert.deepEqual(access.allow_list.cidrs, ["192.168.0.0/16", "10.0.0.0/8"]);
    assert.equal(access.source, "file");
    assert.equal(access.config_file, envFile, "the same board, no restart");
    assert.deepEqual(reloadsIn(events)[0].changed, [ALLOW_CIDRS_ENV]);
  });

  it("b. declines an invalid edit as a whole, keeps serving, and heals on the next edit", async () => {
    const dir = tempDir();
    const envFile = join(dir, ".env");
    writeFileSync(envFile, `${ALLOW_CIDRS_ENV}=10.0.0.0/8\n`);
    const events = [];
    const taskd = await startBoard({ dataDir: dir, envFile, logger: (event) => events.push(event) });

    writeFileSync(envFile, `${ALLOW_CIDRS_ENV}=10.0.0.0/8\nTASKD_URLL=a-typo\n`);
    await waitFor(() => events.some((event) => event.event === "config_reload_failed"));
    assert.equal(events.find((event) => event.event === "config_reload_failed").code, "CONFIG_FILE_INVALID");

    assert.deepEqual((await accessOf(taskd)).allow_list.cidrs, ["10.0.0.0/8"], "the last applied values stay");
    assert.equal((await fetch(`${taskd.url}/health`)).status, 200, "the process did not crash");

    writeFileSync(envFile, `${ALLOW_CIDRS_ENV}=192.168.0.0/16\n`);
    await waitFor(() => reloadsIn(events).length >= 1);
    assert.deepEqual((await accessOf(taskd)).allow_list.cidrs, ["192.168.0.0/16"]);
  });

  it("c. keeps the last applied values while the file is absent, and applies it on return", async () => {
    const dir = tempDir();
    const envFile = join(dir, ".env");
    writeFileSync(envFile, `${ALLOW_CIDRS_ENV}=10.0.0.0/8\n`);
    const events = [];
    const taskd = await startBoard({ dataDir: dir, envFile, logger: (event) => events.push(event) });

    rmSync(envFile);
    await waitFor(() => events.some((event) => event.event === "config_reload_failed"));
    assert.deepEqual((await accessOf(taskd)).allow_list.cidrs, ["10.0.0.0/8"]);

    writeFileSync(envFile, `${ALLOW_CIDRS_ENV}=172.16.0.0/12\n`);
    await waitFor(() => reloadsIn(events).length >= 1);
    assert.deepEqual((await accessOf(taskd)).allow_list.cidrs, ["172.16.0.0/12"]);
  });

  it("d. moves the daemon logger with the file: level at once, rotation bounds with it", async () => {
    const dir = tempDir();
    const envFile = join(dir, ".env");
    writeFileSync(envFile, `${LOG_LEVEL_ENV}=info\n${LOG_MAX_BYTES_ENV}=1048576\n${LOG_KEEP_ENV}=5\n`);
    // The daemon logger is the one `main` would build; the durable log file is
    // where its records are observed (the logger itself cannot carry a
    // collector without losing the `setLevel` seam under test).
    const logger = createDaemonLogger(
      { [LOG_LEVEL_ENV]: "info", [LOG_MAX_BYTES_ENV]: "1048576", [LOG_KEEP_ENV]: "5" },
      join(dir, ".data"),
    );
    const taskd = await startBoard({ dataDir: dir, envFile, logger });
    const logText = () => readFileSync(join(dir, ".data", "logs", "taskd.log"), "utf8");
    const fileSink = logger.sinks.find((sink) => typeof sink.setParams === "function");
    assert.equal(logger.level, "info");
    assert.deepEqual(fileSink.params(), { maxBytes: 1048576, keep: 5 });

    writeFileSync(envFile, `${LOG_LEVEL_ENV}=debug\n${LOG_MAX_BYTES_ENV}=2048\n${LOG_KEEP_ENV}=2\n`);
    await waitFor(() => logger.level === "debug");
    await waitFor(() => fileSink.params().maxBytes === 2048);
    assert.deepEqual(fileSink.params(), { maxBytes: 2048, keep: 2 });
    await waitFor(() => logText().includes("event=config_reloaded"));
  });

  it("d2. an invalid value in the process environment still wins and is said so", async () => {
    // Precedence parity with a start: the env's bad value shadows the file's
    // good one, the fallback applies, and every reload says so.
    const dir = tempDir();
    const envFile = join(dir, ".env");
    writeFileSync(envFile, `${LOG_LEVEL_ENV}=warn\n`);
    const logger = createDaemonLogger({ [LOG_LEVEL_ENV]: "loud-but-not-a-level" }, join(dir, ".data"));
    const taskd = await startBoard({
      dataDir: dir,
      envFile,
      env: { [LOG_LEVEL_ENV]: "loud-but-not-a-level" },
      logger,
    });
    assert.equal(logger.level, "info", "the start fell back");

    const logText = () => readFileSync(join(dir, ".data", "logs", "taskd.log"), "utf8");
    writeFileSync(envFile, `${LOG_LEVEL_ENV}=error\n`);
    await waitFor(
      () => logText().split("event=log_level_invalid").length >= 3,
      { timeoutMs: 3000 },
    );
    assert.equal(logger.level, "info", "the reload fell back the same way a restart would");
  });

  it("e. re-arms the label GC with the file: the schedule a restart would derive", async () => {
    const dir = tempDir();
    const envFile = join(dir, ".env");
    writeFileSync(envFile, `${LABEL_TTL_DAYS_ENV}=30\n`);
    const events = [];
    const taskd = await startBoard({
      dataDir: dir,
      envFile,
      gcIntervalMs: 3_600_000, // a start-time test seam, not configuration
      logger: (event) => events.push(event),
    });
    assert.equal(taskd.labelGc.ttlDays, 30);
    assert.equal(taskd.labelGc.intervalMs, 3_600_000, "the start honours the seam");
    assert.equal(taskd.labelGc.running, true);
    const scheduledAt = (state) => events.filter((event) => event.event === "label_gc_scheduled").length;

    writeAndBump(envFile, `${LABEL_TTL_DAYS_ENV}=99\n`);
    await waitFor(() => taskd.labelGc.ttlDays === 99);
    assert.equal(scheduledAt(), 2, "the reload re-derived the schedule off the seam (24 h) and said so");
    assert.equal(taskd.labelGc.intervalMs, 24 * 60 * 60 * 1000, "a reload derives from the env alone");
    const announcements = scheduledAt();

    writeFileSync(envFile, `${LABEL_GC_ENV}=off\n${LABEL_TTL_DAYS_ENV}=99\n`);
    await waitFor(() => taskd.labelGc.running === false);
    assert.equal(taskd.labelGc.enabled, false);
    assert.ok(events.some((event) => event.event === "label_gc_disabled"));
    assert.equal(scheduledAt(), announcements, "a disable is not a schedule");

    writeAndBump(envFile, `${LABEL_TTL_DAYS_ENV}=99\n`);
    await waitFor(() => taskd.labelGc.running === true);
    assert.equal(scheduledAt(), announcements + 1, "re-enabling re-announces the schedule");
  });

  it("f. a process-location key is a recorded exception: nothing re-points, nothing breaks", async () => {
    const dir = tempDir();
    const envFile = join(dir, ".env");
    writeFileSync(envFile, `${PORT_ENV}=9999\n`);
    const events = [];
    const taskd = await startBoard({ dataDir: dir, envFile, logger: (event) => events.push(event) });
    const boundPort = taskd.port;

    writeAndBump(envFile, `${PORT_ENV}=1234\n`);
    await waitFor(() => reloadsIn(events).length >= 1);
    assert.ok(reloadsIn(events)[0].changed.includes(PORT_ENV), "the edit is on the record");
    assert.equal(taskd.port, boundPort, "the bound port does not move");
    assert.equal((await fetch(`${taskd.url}/health`)).status, 200);
  });

  it("g. a process-environment-owned policy is shadowed from the file, per precedence", async () => {
    const dir = tempDir();
    const envFile = join(dir, ".env");
    writeFileSync(envFile, `${ALLOW_LIST_ENABLED_ENV}=true\n${ALLOW_CIDRS_ENV}=192.168.0.0/16\n`);
    const processEnv = { [ALLOW_LIST_ENABLED_ENV]: "true", [ALLOW_CIDRS_ENV]: "10.0.0.0/8" };
    const events = [];
    const taskd = await startBoard({
      dataDir: dir,
      envFile,
      processEnv,
      logger: (event) => events.push(event),
    });
    assert.equal((await accessOf(taskd)).source, "env");

    writeFileSync(envFile, `${ALLOW_LIST_ENABLED_ENV}=true\n${ALLOW_CIDRS_ENV}=172.16.0.0/12\n`);
    await waitFor(() => reloadsIn(events).length >= 1);
    const access = await accessOf(taskd);
    assert.deepEqual(access.allow_list.cidrs, ["10.0.0.0/8"], "the env wins, as at start");
    assert.equal(access.source, "env", "and the panel stays read-only about it");
  });

  it("h. a hand edit of the served token file lands like a rotate, without a restart", async () => {
    const events = [];
    const taskd = await startBoard({ logger: (event) => events.push(event) });
    const oldToken = taskd.token;
    const tokenFile = taskd.board.token.file;
    const nextToken = `td_${"b".repeat(64)}`;

    writeAndBump(tokenFile, `${nextToken}\n`);
    await waitFor(() => events.some((event) => event.event === "token_reloaded"));
    assert.equal(taskd.token, nextToken);

    rmSync(tokenFile);
    await waitFor(() => events.some((event) => event.event === "token_reload_failed"));
    assert.equal(taskd.token, nextToken, "a deleted token file keeps the last known credential");
  });

  it("i. a no-op save of the same bytes applies nothing", async () => {
    const dir = tempDir();
    const envFile = join(dir, ".env");
    writeFileSync(envFile, `${ALLOW_CIDRS_ENV}=10.0.0.0/8\n`);
    const events = [];
    const taskd = await startBoard({ dataDir: dir, envFile, logger: (event) => events.push(event) });
    const before = reloadsIn(events).length;

    touch(envFile);
    await new Promise((resolve) => setTimeout(resolve, 120));
    assert.equal(reloadsIn(events).length, before);
  });

  it("j. a board without an env file runs as before, with no `.env` watcher", async () => {
    const taskd = await startBoard({ envFile: null });
    assert.equal((await fetch(`${taskd.url}/health`)).status, 200);
  });
});
