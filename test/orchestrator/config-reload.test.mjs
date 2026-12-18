/**
 * Supervisor runtime configuration hot reload tests (TP-0819 / TS-29).
 *
 * Covers:
 * - `resolveRuntimeConfig` precedence (`flag > env > file > default`) & derived `projectConcurrency`
 * - Historical bug fixes: `MEERKAT_TASKPANEL_SLA_LEADER`/`SLA_PEER` from file, `MEERKAT_TASKPANEL_EVENT_CONTINUE` key fix
 * - TS-29 atomic validation: syntax error, duplicate key, unknown namespaced key, invalid value, deleted file, absent-at-start creation
 * - Restart-required keys (`MEERKAT_TASKPANEL_STATE_DIR`, `MEERKAT_TASKPANEL_REPO`) warn without blocking other keys
 * - Shared `.env` hot reload for `TASKD_LOG_LEVEL`, `TASKD_LOG_MAX_BYTES`, `TASKD_LOG_KEEP`, `TASKD_URL`
 * - Long-lived daemon integration: `runSession` (pool + CPU gate resume + sessionPollMs reschedule + question-lane + drains),
 *   `runSubscribe` (`dispatchEnabled` + `subscribe.state.json` flush), `runDaemon` (`pingInterval`/`continueInterval`/`continueEnabled`/`TASKD_URL`),
 *   and `passes.mjs` fresh config snapshots.
 */

import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, it } from "node:test";

import { rmSyncSafe } from "../helpers/cross-platform.mjs";

import {
  LOG_KEEP_ENV,
  LOG_LEVEL_ENV,
  LOG_MAX_BYTES_ENV,
  URL_ENV,
} from "../../src/foundation/constants.mjs";
import { ACTIVITY_EVENT } from "../../src/foundation/board-vocabulary.mjs";
import { QUEUE_KIND, QUEUE_STATUS } from "../../src/foundation/loop-state.mjs";
import {
  createSupervisorConfigManager,
  loadKindConfigFile,
  refreshOptsSnapshot,
  RESTART_REQUIRED_KIND_KEYS,
} from "../../src/orchestrator/config-reload.mjs";
import { parseArgs, resolveLoopConfig, resolveRuntimeConfig } from "../../src/orchestrator/options.mjs";
import { runContinueOnce } from "../../src/orchestrator/passes.mjs";
import { createQuestionLane } from "../../src/orchestrator/question-lane.mjs";
import { enqueueCard, readCards } from "../../src/orchestrator/queue.mjs";
import { boardProbeUrl, createLogger, loadSubscribeState } from "../../src/orchestrator/runtime.mjs";
import { createSessionPool, runSession } from "../../src/orchestrator/session.mjs";
import { runSubscribe } from "../../src/orchestrator/subscribe.mjs";
import { runDaemon } from "../../src/orchestrator/supervisor.mjs";

const tempDirs = [];
const stops = [];

function tempDir(prefix = "tp-supervisor-hot-config-") {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function track(stopFn) {
  stops.push(stopFn);
}

after(() => {
  for (const fn of stops) {
    try {
      fn();
    } catch {
      /* best-effort cleanup */
    }
  }
  for (const dir of tempDirs) rmSyncSafe(dir);
});

let bumpTick = 0;

/** Write file and advance mtime so rapid same-length overwrites register on NTFS. */
function writeAndBump(file, text) {
  writeFileSync(file, text);
  bumpTick += 2;
  const future = new Date(Date.now() + bumpTick * 1000);
  utimesSync(file, future, future);
}

async function waitFor(check, { timeoutMs = 2500, stepMs = 15 } = {}) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    if (check()) return;
    if (Date.now() > deadline) throw new Error("condition not met within the deadline");
    await new Promise((resolve) => setTimeout(resolve, stepMs));
  }
}

function installFakeSkills(home, actorKind = "claude") {
  const skillRoot = join(home, `.${actorKind}`, "skills");
  for (const name of ["director", "meerkat-cli"]) {
    mkdirSync(join(skillRoot, name), { recursive: true });
    writeFileSync(join(skillRoot, name, "SKILL.md"), `---\nname: ${name}\n---\n`);
  }
}

function createFakeKindPool(options = {}) {
  const sendCalls = [];
  let seq = 0;
  return {
    sendCalls,
    openSession(openOpts) {
      const id = `fake-session-${(seq += 1)}`;
      return {
        sessionId: id,
        cwd: openOpts.cwd,
        actorKind: "claude",
        closed: false,
        exited: false,
        async send(prompt, sendOpts) {
          sendCalls.push({ id, prompt, sendOpts });
          if (typeof options.onSend === "function") {
            return await options.onSend({ id, prompt, sendOpts });
          }
          return { ok: true, sessionId: id, text: "done" };
        },
        async interrupt() {},
        async close() {
          this.closed = true;
          this.exited = true;
        },
      };
    },
    async close() {},
  };
}

describe("orchestrator/config-reload — options parsing & historical bug fixes", () => {
  it("enforces flag > env > configFile > default and derives projectConcurrency from maxConcurrency", () => {
    const dir = tempDir();
    const cfg = join(dir, ".env.claude");
    writeFileSync(
      cfg,
      [
        "MEERKAT_TASKPANEL_MAX_CONCURRENCY=4",
        "MEERKAT_TASKPANEL_PING_INTERVAL=30",
        "MEERKAT_TASKPANEL_CONTINUE_INTERVAL=120",
        "MEERKAT_TASKPANEL_SLA_LEADER=file-leader",
        "MEERKAT_TASKPANEL_SLA_PEER=/file/peer.json",
        "MEERKAT_TASKPANEL_CONTINUE=yes",
        "MEERKAT_TASKPANEL_EVENT_CONTINUE=no",
      ].join("\n") + "\n",
    );

    const fromFile = parseArgs(["--actor-kind", "claude", "--config", cfg], { HOME: dir });
    assert.equal(fromFile.maxConcurrency, 4);
    assert.equal(fromFile.projectConcurrency, 4, "unset projectConcurrency follows maxConcurrency");
    assert.equal(fromFile.pingInterval, 30);
    assert.equal(fromFile.continueInterval, 120);
    assert.equal(fromFile.slaLeader, "file-leader", "SLA_LEADER reads from configFile");
    assert.equal(fromFile.slaPeer, "/file/peer.json", "SLA_PEER reads from configFile");
    const loopFile = resolveLoopConfig(fromFile, { HOME: dir });
    assert.equal(loopFile.continueEnabled, true);
    assert.equal(loopFile.eventContinueEnabled, false, "EVENT_CONTINUE reads its own key, not CONTINUE");

    // Env overrides file
    const envWin = {
      HOME: dir,
      MEERKAT_TASKPANEL_MAX_CONCURRENCY: "6",
      MEERKAT_TASKPANEL_SLA_LEADER: "env-leader",
      MEERKAT_TASKPANEL_SLA_PEER: "/env/peer.json",
      MEERKAT_TASKPANEL_EVENT_CONTINUE: "yes",
    };
    const fromEnv = parseArgs(["--actor-kind", "claude", "--config", cfg], envWin);
    assert.equal(fromEnv.maxConcurrency, 6);
    assert.equal(fromEnv.projectConcurrency, 6);
    assert.equal(fromEnv.slaLeader, "env-leader");
    assert.equal(fromEnv.slaPeer, "/env/peer.json");
    assert.equal(resolveLoopConfig(fromEnv, envWin).eventContinueEnabled, true);

    // Flag overrides both env and file
    const fromFlag = parseArgs(
      [
        "--actor-kind",
        "claude",
        "--config",
        cfg,
        "--max-concurrency",
        "2",
        "--sla-leader",
        "flag-leader",
        "--sla-peer",
        "/flag/peer.json",
        "--event-continue=no",
      ],
      envWin,
    );
    assert.equal(fromFlag.maxConcurrency, 2);
    assert.equal(fromFlag.projectConcurrency, 2);
    assert.equal(fromFlag.slaLeader, "flag-leader");
    assert.equal(fromFlag.slaPeer, "/flag/peer.json");
    assert.equal(resolveLoopConfig(fromFlag, envWin).eventContinueEnabled, false);

    // Pure resolveRuntimeConfig recomputes derived projectConcurrency cleanly
    const recomputed = resolveRuntimeConfig({
      rawFlags: fromFile.rawFlags,
      env: { HOME: dir },
      configFile: { MEERKAT_TASKPANEL_MAX_CONCURRENCY: "10" },
    });
    assert.equal(recomputed.maxConcurrency, 10);
    assert.equal(recomputed.projectConcurrency, 10);
  });
});

describe("orchestrator/config-reload — TS-29 atomic validation & dual-file manager", () => {
  it("rejects syntax errors, duplicate keys, unknown namespaced keys, invalid values, and vanished files atomically", async () => {
    const dir = tempDir();
    const cfg = join(dir, ".env.claude");
    writeFileSync(cfg, "MEERKAT_TASKPANEL_MAX_CONCURRENCY=5\n");

    const opts = parseArgs(["--actor-kind", "claude", "--config", cfg], { HOME: dir });
    const records = [];
    const log = (line, meta = {}) => records.push({ line, ...meta });

    const manager = createSupervisorConfigManager({
      opts,
      env: { HOME: dir },
      log,
      intervalMs: 15,
    });
    track(() => manager.stop());

    // 1. Unknown key in our namespace -> declined atomically
    writeAndBump(cfg, "MEERKAT_TASKPANEL_MAX_CONCURRENCY=2\nMEERKAT_TASKPANEL_TYPO_KEY=1\n");
    await waitFor(() => records.some((r) => r.event === "config_reload_failed" && r.code === "CONFIG_FILE_INVALID"));
    assert.equal(opts.maxConcurrency, 5, "previous value stays on unknown key");

    // 2. Duplicate key -> declined
    const fails1 = records.filter((r) => r.event === "config_reload_failed").length;
    writeAndBump(cfg, "MEERKAT_TASKPANEL_MAX_CONCURRENCY=2\nMEERKAT_TASKPANEL_MAX_CONCURRENCY=3\n");
    await waitFor(() => records.filter((r) => r.event === "config_reload_failed").length > fails1);
    assert.equal(opts.maxConcurrency, 5);

    // 3. Syntax error -> declined
    const fails2 = records.filter((r) => r.event === "config_reload_failed").length;
    writeAndBump(cfg, "broken line without equals\n");
    await waitFor(() => records.filter((r) => r.event === "config_reload_failed").length > fails2);
    assert.equal(opts.maxConcurrency, 5);

    // 4. Invalid value -> declined
    const fails3 = records.filter((r) => r.event === "config_reload_failed").length;
    writeAndBump(cfg, "MEERKAT_TASKPANEL_MAX_CONCURRENCY=3\nMEERKAT_TASKPANEL_CPU_PAUSE_PCT=150\n");
    await waitFor(() => records.filter((r) => r.event === "config_reload_failed").length > fails3);
    assert.equal(opts.maxConcurrency, 5);
    assert.equal(opts.cpuPausePct, 90);

    // 5. Vanished file -> declined
    const fails4 = records.filter((r) => r.event === "config_reload_failed").length;
    rmSync(cfg);
    await waitFor(() => records.filter((r) => r.event === "config_reload_failed").length > fails4);
    assert.equal(opts.maxConcurrency, 5);

    // 6. Valid edit recovers and ignores external keys
    writeAndBump(cfg, "EXTERNAL_KEY=ignored\nMEERKAT_TASKPANEL_MAX_CONCURRENCY=3\n");
    await waitFor(() => opts.maxConcurrency === 3);
    assert.equal(opts.projectConcurrency, 3, "derived projectConcurrency follows maxConcurrency");
    assert.ok(
      records.some(
        (r) => r.event === "config_reloaded" && Array.isArray(r.changed) && r.changed.includes("MEERKAT_TASKPANEL_MAX_CONCURRENCY"),
      ),
    );
  });

  it("auto-applies a per-kind config file that did not exist at startup", async () => {
    const dir = tempDir();
    const cfg = join(dir, ".env.claude");
    const opts = parseArgs(["--actor-kind", "claude", "--config", cfg], { HOME: dir });
    assert.equal(opts.maxConcurrency, 8);

    const records = [];
    const manager = createSupervisorConfigManager({
      opts,
      env: { HOME: dir },
      log: (line, meta = {}) => records.push({ line, ...meta }),
      intervalMs: 15,
    });
    track(() => manager.stop());

    writeFileSync(cfg, "MEERKAT_TASKPANEL_MAX_CONCURRENCY=3\nMEERKAT_TASKPANEL_CPU_PAUSE_PCT=75\nMEERKAT_TASKPANEL_DISK_WARN_FREE_GB=12.5\n");
    await waitFor(() => opts.maxConcurrency === 3 && opts.cpuPausePct === 75 && opts.diskWarnFreeGb === 12.5);
    assert.equal(opts.projectConcurrency, 3);
    assert.ok(records.some((r) => r.event === "config_reloaded"));

    // Invalid MEERKAT_TASKPANEL_DISK_WARN_FREE_GB is declined atomically.
    const fails = records.filter((r) => r.event === "config_reload_failed").length;
    writeAndBump(cfg, "MEERKAT_TASKPANEL_DISK_WARN_FREE_GB=-5\n");
    await waitFor(() => records.filter((r) => r.event === "config_reload_failed").length > fails);
    assert.equal(opts.diskWarnFreeGb, 12.5);
  });

  it("warns on restart-required STATE_DIR/REPO changes without blocking other keys or mutating process paths", async () => {
    const dir = tempDir();
    const cfg = join(dir, ".env.claude");
    writeFileSync(
      cfg,
      `MEERKAT_TASKPANEL_STATE_DIR=${join(dir, "s1")}\nMEERKAT_TASKPANEL_REPO=${dir}\nMEERKAT_TASKPANEL_MAX_CONCURRENCY=4\n`,
    );
    const opts = parseArgs(["--actor-kind", "claude", "--config", cfg], { HOME: dir });
    const initialState = opts.state;
    const initialRepo = opts.repo;

    const records = [];
    const manager = createSupervisorConfigManager({
      opts,
      env: { HOME: dir },
      log: (line, meta = {}) => records.push({ line, ...meta }),
      intervalMs: 15,
    });
    track(() => manager.stop());

    writeAndBump(
      cfg,
      `MEERKAT_TASKPANEL_STATE_DIR=${join(dir, "s2")}\nMEERKAT_TASKPANEL_REPO=${join(dir, "other")}\nMEERKAT_TASKPANEL_MAX_CONCURRENCY=2\n`,
    );
    await waitFor(() => opts.maxConcurrency === 2);

    assert.equal(opts.state, initialState, "state path never re-points live");
    assert.equal(opts.repo, initialRepo, "repo path never re-points live");
    const restartWarns = records.filter((r) => r.event === "config_restart_required" && r.level === "warn");
    const warnedKeys = restartWarns.map((r) => r.key).sort();
    assert.deepEqual(warnedKeys, [...RESTART_REQUIRED_KIND_KEYS].sort());
  });

  it("keeps CLI flags and process env overriding per-kind file edits during reload", async () => {
    const dir = tempDir();
    const cfg = join(dir, ".env.claude");
    writeFileSync(cfg, "MEERKAT_TASKPANEL_MAX_CONCURRENCY=4\nMEERKAT_TASKPANEL_PING_INTERVAL=60\n");

    const env = { HOME: dir, MEERKAT_TASKPANEL_PING_INTERVAL: "45" };
    const opts = parseArgs(["--actor-kind", "claude", "--config", cfg, "--max-concurrency", "2"], env);
    assert.equal(opts.maxConcurrency, 2);
    assert.equal(opts.pingInterval, 45);

    const events = [];
    const manager = createSupervisorConfigManager({
      opts,
      env,
      log: (line, meta = {}) => events.push({ line, ...meta }),
      intervalMs: 15,
    });
    track(() => manager.stop());

    writeAndBump(
      cfg,
      "MEERKAT_TASKPANEL_MAX_CONCURRENCY=9\nMEERKAT_TASKPANEL_PING_INTERVAL=10\nMEERKAT_TASKPANEL_CPU_PAUSE_PCT=70\n",
    );
    await waitFor(() => opts.cpuPausePct === 70);

    assert.equal(opts.maxConcurrency, 2, "CLI --max-concurrency still wins");
    assert.equal(opts.pingInterval, 45, "process env PING_INTERVAL still wins");
  });

  it("reloads shared .env TASKD_LOG_LEVEL, TASKD_LOG_MAX_BYTES, TASKD_LOG_KEEP, and TASKD_URL live", async () => {
    const dir = tempDir();
    const sharedEnvFile = join(dir, ".env");
    const logPath = join(dir, "supervisor.log");
    writeFileSync(
      sharedEnvFile,
      [
        `${LOG_LEVEL_ENV}=info`,
        `${LOG_MAX_BYTES_ENV}=65536`,
        `${LOG_KEEP_ENV}=4`,
        `${URL_ENV}=http://127.0.0.1:9527`,
      ].join("\n") + "\n",
    );

    const opts = parseArgs(["--actor-kind", "claude", "--env-file", sharedEnvFile, "--log", logPath], { HOME: dir });
    const log = createLogger(opts, { HOME: dir });
    track(() => log.close());
    assert.equal(log.level, "info");
    assert.deepEqual(log.sinkParams(), { maxBytes: 65536, keep: 4 });

    const manager = createSupervisorConfigManager({
      opts,
      env: { HOME: dir },
      log,
      intervalMs: 15,
    });
    track(() => manager.stop());

    assert.equal(boardProbeUrl({ opts, env: manager.sharedEnv(), pointer: () => null }), "http://127.0.0.1:9527");

    writeAndBump(
      sharedEnvFile,
      [
        `${LOG_LEVEL_ENV}=debug`,
        `${LOG_MAX_BYTES_ENV}=2048`,
        `${LOG_KEEP_ENV}=2`,
        `${URL_ENV}=http://127.0.0.1:19527`,
      ].join("\n") + "\n",
    );

    await waitFor(() => log.level === "debug" && log.sinkParams()?.maxBytes === 2048);
    assert.deepEqual(log.sinkParams(), { maxBytes: 2048, keep: 2 });
    assert.equal(boardProbeUrl({ opts, env: manager.sharedEnv(), pointer: () => null }), "http://127.0.0.1:19527");
    await waitFor(() => readFileSync(logPath, "utf8").includes("event=config_reloaded"));

    // Invalid shared .env declines atomically and preserves previous values
    writeAndBump(sharedEnvFile, "TASKD_UNKNOWN_BOGUS=1\n");
    await waitFor(() => readFileSync(logPath, "utf8").includes("event=config_reload_failed"));
    assert.equal(log.level, "debug");
    assert.deepEqual(log.sinkParams(), { maxBytes: 2048, keep: 2 });
    assert.equal(boardProbeUrl({ opts, env: manager.sharedEnv(), pointer: () => null }), "http://127.0.0.1:19527");
  });

  it("degrades safely to no-op for bare opts with no config paths", () => {
    const manager = createSupervisorConfigManager({
      opts: { actorKind: "claude" },
      env: {},
      intervalMs: 15,
    });
    assert.equal(manager.kindFile, null);
    assert.equal(manager.sharedFile, null);
    manager.stop();
    assert.equal(loadKindConfigFile(join(tempDir(), "absent.env")).present, false);
  });
});

describe("orchestrator/config-reload — pool, question-lane, subscribe, daemon, passes", () => {
  it("runSession hot-reloads CPU gate resume, concurrency cap, turn timeouts, and sessionPollMs rescheduling (preserving deliveryScanMs)", async () => {
    const dir = tempDir();
    const home = join(dir, "home");
    const projectDir = join(dir, "proj");
    mkdirSync(projectDir, { recursive: true });
    installFakeSkills(home, "claude");

    const cfg = join(dir, ".env.claude");
    const stateFile = join(dir, "loop", "supervisor.state.json");
    writeFileSync(
      cfg,
      [
        "MEERKAT_TASKPANEL_MAX_CONCURRENCY=1",
        "MEERKAT_TASKPANEL_CPU_PAUSE_PCT=50",
        "MEERKAT_TASKPANEL_SESSION_POLL_MS=400",
        "MEERKAT_TASKPANEL_TURN_IDLE_MS=11111",
        "MEERKAT_TASKPANEL_TURN_TOOL_MS=22222",
      ].join("\n") + "\n",
    );

    const opts = parseArgs(
      ["--actor-kind", "claude", "--session", "--home", home, "--config", cfg, "--state", stateFile],
      { HOME: home },
    );
    // Pin CPU sampler at 75%: initially paused because 75 >= 50.
    opts.cpuSampler = { sample: () => 75 };

    const stateDir = join(dir, "loop");
    mkdirSync(join(projectDir, ".meerkat", "TP-1"), { recursive: true });
    writeFileSync(join(projectDir, ".meerkat", "TP-1", "card.md"), "# TP-1\n");
    enqueueCard(stateDir, {
      id: "card-1",
      card: "TP-1",
      project: "Proj",
      project_dir: projectDir,
      target_dir: projectDir,
      role: "worker",
      agent: "Developer",
      actor_kind: "claude",
      brief: join(projectDir, ".meerkat", "TP-1", "card.md"),
      prompt: "do work",
    });

    const fakePool = createFakeKindPool();
    const logs = [];
    const controller = new AbortController();

    const sessionPromise = runSession(opts, {
      log: (line, meta = {}) => logs.push({ line, ...meta }),
      kindPool: fakePool,
      signal: controller.signal,
      configWatchIntervalMs: 15,
      deliveryScanMs: 5000, // explicit seam that must not be overwritten on sessionPollMs reload
      stopDrainMs: 200,
    });

    // Wait for CPU gate pause log (75% >= 50%)
    await waitFor(() => logs.some((entry) => entry.line.includes("cpu gate paused")));
    assert.equal(fakePool.sendCalls.length, 0, "no turn started while CPU gate holds");

    // Raise CPU pause threshold to 90%, raise maxConcurrency to 3, shorten pollMs to 50, change turn timeouts
    writeAndBump(
      cfg,
      [
        "MEERKAT_TASKPANEL_MAX_CONCURRENCY=3",
        "MEERKAT_TASKPANEL_CPU_PAUSE_PCT=90",
        "MEERKAT_TASKPANEL_SESSION_POLL_MS=50",
        "MEERKAT_TASKPANEL_TURN_IDLE_MS=33333",
        "MEERKAT_TASKPANEL_TURN_TOOL_MS=44444",
      ].join("\n") + "\n",
    );

    await waitFor(() => fakePool.sendCalls.length >= 1);
    assert.ok(logs.some((entry) => entry.line.includes("cpu gate resumed")), "CPU gate resumed smoothly");
    assert.ok(logs.some((entry) => entry.line.includes("rescheduled poll clocks to 50ms")));
    assert.equal(opts.maxConcurrency, 3);
    assert.equal(opts.projectConcurrency, 3);
    assert.equal(fakePool.sendCalls[0].sendOpts.idleTimeoutMs, 33333);
    assert.equal(fakePool.sendCalls[0].sendOpts.toolTimeoutMs, 44444);

    controller.abort();
    assert.equal(await sessionPromise, 0);

    // Verify watcher stopped after session stop()
    const reloadedCount = logs.filter((entry) => entry.event === "config_reloaded").length;
    writeFileSync(cfg, "MEERKAT_TASKPANEL_MAX_CONCURRENCY=7\n");
    await new Promise((resolve) => setTimeout(resolve, 60));
    assert.equal(logs.filter((entry) => entry.event === "config_reloaded").length, reloadedCount);
  });

  it("question-lane reads projectConcurrency and poolMax dynamically from live getters", async () => {
    const dir = tempDir();
    const stateDir = join(dir, "loop");
    const projectDir = join(dir, "proj");
    mkdirSync(projectDir, { recursive: true });

    enqueueCard(stateDir, {
      id: "q-1",
      card: "TP-9",
      queue_kind: QUEUE_KIND.QUESTION,
      project: "Proj",
      project_dir: projectDir,
      target_dir: projectDir,
      question_id: "ques-1",
      question: "which path?",
    });

    const opts = {
      actorKind: "claude",
      home: dir,
      projectConcurrency: 1,
      sessionPoolMax: 1,
      turnIdleMs: 5000,
      turnToolMs: 9000,
    };
    const sessions = new Map([["/other/project", { busy: false }]]);
    const sendCalls = [];
    const logs = [];
    const lane = createQuestionLane({
      opts,
      stateDir,
      sessions,
      projectConcurrency: () => opts.projectConcurrency,
      poolMax: () => opts.sessionPoolMax,
      log: (line) => logs.push(line),
      cpuGatePaused: () => false,
      ensureSession: async () => ({
        key: projectDir,
        busy: false,
        fresh: true,
        handle: {
          async send(prompt, sendOpts) {
            sendCalls.push({ prompt, sendOpts });
            return { ok: true };
          },
        },
      }),
      closeEntry: async () => {},
      ensureOpener: async () => ({ ok: true }),
      applyCheckpointEpoch: () => {},
      noteTriageFailed: () => {},
      holdEvolutionNoPlan: () => {},
      parkCard: () => {},
    });

    // Initially poolMax=1 and sessions has 1 lane session -> blocked.
    assert.equal(await lane.routeQuestionsNow(), 0);
    assert.ok(logs.some((l) => l.includes("lane session pool is full (1)")));

    // Dynamically raise poolMax to 2 and update turn timeouts -> dispatches!
    opts.sessionPoolMax = 2;
    opts.turnIdleMs = 12345;
    opts.turnToolMs = 67890;
    assert.equal(await lane.routeQuestionsNow(), 1);
    assert.equal(sendCalls.length, 1);
    assert.equal(sendCalls[0].sendOpts.idleTimeoutMs, 12345);
    assert.equal(sendCalls[0].sendOpts.toolTimeoutMs, 67890);
    const remaining = readCards(stateDir).value.cards.filter((c) => c.status === QUEUE_STATUS.PENDING);
    assert.equal(remaining.length, 0);
  });

  it("runSubscribe dynamically toggles dispatchEnabled and syncs subscribe.state.json on reload", async () => {
    const dir = tempDir();
    const cfg = join(dir, ".env.claude");
    const stateFile = join(dir, "loop", "supervisor.state.json");
    const subscribeStateFile = join(dir, "loop", "subscribe.state.json");
    writeFileSync(cfg, "MEERKAT_TASKPANEL_CONTINUE=yes\nMEERKAT_TASKPANEL_EVENT_CONTINUE=yes\n");

    const opts = parseArgs(
      ["--actor-kind", "claude", "--subscribe", "--config", cfg, "--state", stateFile, "--event-debounce-ms", "10", "--event-continue-min-ms", "10"],
      { HOME: dir },
    );

    const controller = new AbortController();
    const continueCalls = [];
    let emitEvent = null;

    const subPromise = runSubscribe(opts, { HOME: dir }, {
      controller,
      configWatchIntervalMs: 15,
      subscribeStatePath: subscribeStateFile,
      localProjectIdentities: () => ({ ok: true, projects: new Set(["TP"]) }),
      runContinueOnce: async (liveOpts) => {
        continueCalls.push({ maxConcurrency: liveOpts.maxConcurrency });
        return 0;
      },
      streamEvents: ({ signal, onOpen, onEvent }) => {
        emitEvent = onEvent;
        onOpen?.();
        return new Promise((resolve) => {
          if (signal.aborted) return resolve({ reason: "aborted" });
          signal.addEventListener("abort", () => resolve({ reason: "aborted" }), { once: true });
        });
      },
      log: () => {},
    });

    await waitFor(() => emitEvent !== null && loadSubscribeState(subscribeStateFile)?.dispatchEnabled === true);

    // Disable event continue in file -> state file updates immediately & event is ignored
    writeAndBump(cfg, "MEERKAT_TASKPANEL_CONTINUE=yes\nMEERKAT_TASKPANEL_EVENT_CONTINUE=no\nMEERKAT_TASKPANEL_MAX_CONCURRENCY=3\n");
    await waitFor(() => loadSubscribeState(subscribeStateFile)?.dispatchEnabled === false);

    emitEvent({
      id: 1,
      data: { event: ACTIVITY_EVENT.TASK_CREATED, actor_kind: "human", actor_id: "Terry", changes: { project_id: "TP" } },
    });
    await new Promise((resolve) => setTimeout(resolve, 60));
    assert.equal(continueCalls.length, 0, "dispatch suppressed while event-continue=no");

    // Re-enable event continue -> state file updates & next event dispatches with live opts
    writeAndBump(cfg, "MEERKAT_TASKPANEL_CONTINUE=yes\nMEERKAT_TASKPANEL_EVENT_CONTINUE=yes\nMEERKAT_TASKPANEL_MAX_CONCURRENCY=3\n");
    await waitFor(() => loadSubscribeState(subscribeStateFile)?.dispatchEnabled === true);

    emitEvent({
      id: 2,
      data: { event: ACTIVITY_EVENT.TASK_CREATED, actor_kind: "human", actor_id: "Terry", changes: { project_id: "TP" } },
    });
    await waitFor(() => continueCalls.length === 1);
    assert.equal(continueCalls[0].maxConcurrency, 3, "runContinueOnce receives reloaded opts");

    controller.abort();
    assert.equal(await subPromise, 0);
  });

  it("runDaemon reschedules ping/continue timers and updates boardProbeUrl on shared .env TASKD_URL reload", async () => {
    const dir = tempDir();
    const cfg = join(dir, ".env.claude");
    const sharedEnvFile = join(dir, ".env");
    const stateFile = join(dir, "loop", "supervisor.state.json");
    writeFileSync(
      cfg,
      [
        "MEERKAT_TASKPANEL_PING_INTERVAL=60",
        "MEERKAT_TASKPANEL_CONTINUE_INTERVAL=60",
        "MEERKAT_TASKPANEL_CONTINUE=no",
      ].join("\n") + "\n",
    );
    writeFileSync(sharedEnvFile, `${URL_ENV}=http://127.0.0.1:9527\n`);

    const opts = parseArgs(
      ["--actor-kind", "claude", "--config", cfg, "--env-file", sharedEnvFile, "--state", stateFile],
      { HOME: dir },
    );

    const controller = new AbortController();
    const logs = [];
    const observedPingUrls = [];
    const continueRuns = [];

    const daemonPromise = runDaemon(
      opts,
      { HOME: dir },
      (line, meta = {}) => logs.push({ line, ...meta }),
      {
        signal: controller.signal,
        exit: () => {},
        configWatchIntervalMs: 15,
        runPing: async (liveOpts, liveEnv) => {
          observedPingUrls.push(boardProbeUrl({ opts: liveOpts, env: liveEnv, pointer: () => null }));
          return 0;
        },
        runContinue: async (liveOpts) => {
          continueRuns.push(liveOpts.continueInterval);
          return 0;
        },
      },
    );

    await waitFor(() => observedPingUrls.length >= 1);
    assert.equal(observedPingUrls[0], "http://127.0.0.1:9527");

    // Update shared .env TASKD_URL and shorten pingInterval & enable continueInterval=1
    writeAndBump(sharedEnvFile, `${URL_ENV}=http://127.0.0.1:19999\n`);
    writeAndBump(
      cfg,
      [
        "MEERKAT_TASKPANEL_PING_INTERVAL=1",
        "MEERKAT_TASKPANEL_CONTINUE_INTERVAL=1",
        "MEERKAT_TASKPANEL_CONTINUE=yes",
      ].join("\n") + "\n",
    );

    await waitFor(() => logs.some((e) => e.line.includes("rescheduled ping timer to every 1s")));
    await waitFor(() => logs.some((e) => e.line.includes("rescheduled continue timer to every 1s (enabled)")));
    await waitFor(() => observedPingUrls.includes("http://127.0.0.1:19999"), { timeoutMs: 2500 });
    await waitFor(() => continueRuns.length >= 1, { timeoutMs: 2500 });
    assert.equal(continueRuns[0], 1);

    controller.abort();
    assert.equal(await daemonPromise, 0);
  });

  it("passes.mjs refreshOptsSnapshot picks up fresh per-kind config across repeated calls without caching stale configFile", async () => {
    const dir = tempDir();
    const cfg = join(dir, ".env.claude");
    const stateFile = join(dir, "loop", "supervisor.state.json");
    writeFileSync(cfg, "MEERKAT_TASKPANEL_CONTINUE=yes\nMEERKAT_TASKPANEL_MAX_CONCURRENCY=4\n");

    const opts = parseArgs(["--actor-kind", "claude", "--config", cfg, "--state", stateFile], { HOME: dir });
    assert.equal(opts.maxConcurrency, 4);

    // Edit file on disk without a running watcher
    writeFileSync(cfg, "MEERKAT_TASKPANEL_CONTINUE=no\nMEERKAT_TASKPANEL_MAX_CONCURRENCY=2\n");
    const fresh = refreshOptsSnapshot(opts, { HOME: dir });
    assert.equal(fresh.maxConcurrency, 2);
    assert.equal(fresh.projectConcurrency, 2);
    assert.equal(resolveLoopConfig(fresh, { HOME: dir }).continueEnabled, false);

    // runContinueOnce honors the updated MEERKAT_TASKPANEL_CONTINUE=no (skips cleanly with exit 0)
    const code = await runContinueOnce(opts, { HOME: dir });
    assert.equal(code, 0);

    // Invalid edit preserves previous snapshot
    writeFileSync(cfg, "MEERKAT_TASKPANEL_UNKNOWN_KEY=1\n");
    const preserved = refreshOptsSnapshot(fresh, { HOME: dir });
    assert.equal(preserved.maxConcurrency, 2);
  });

  it("lowering maxConcurrency never interrupts in-flight turns and caps subsequent dispatches", async () => {
    const dir = tempDir();
    const home = join(dir, "home");
    const proj1 = join(dir, "p1");
    const proj2 = join(dir, "p2");
    const proj3 = join(dir, "p3");
    for (const p of [proj1, proj2, proj3]) mkdirSync(p, { recursive: true });
    installFakeSkills(home, "claude");

    const stateDir = join(dir, "loop");
    const stateFile = join(stateDir, "supervisor.state.json");
    const cfg = join(dir, ".env.claude");
    writeFileSync(cfg, "MEERKAT_TASKPANEL_MAX_CONCURRENCY=2\n");
    const opts = parseArgs(
      ["--actor-kind", "claude", "--session", "--home", home, "--config", cfg, "--state", stateFile],
      { HOME: home },
    );
    opts.cpuSampler = { sample: () => 0 };

    const gates = [];
    let interrupted = 0;
    const fakePool = {
      openSession(openOpts) {
        return {
          sessionId: `sid-${gates.length + 1}`,
          cwd: openOpts.cwd,
          actorKind: "claude",
          closed: false,
          exited: false,
          send() {
            return new Promise((resolve) => {
              gates.push(() => resolve({ ok: true, text: "done" }));
            });
          },
          async interrupt() {
            interrupted += 1;
          },
          async close() {
            this.closed = true;
            this.exited = true;
          },
        };
      },
      async close() {},
    };

    const pool = createSessionPool({ opts, kindPool: fakePool, log: () => {} });
    await pool.start();
    track(() => void pool.stop({ drainMs: 50 }));

    for (const [idx, p] of [[1, proj1], [2, proj2], [3, proj3]]) {
      mkdirSync(join(p, ".meerkat", `TP-${idx}`), { recursive: true });
      writeFileSync(join(p, ".meerkat", `TP-${idx}`, "card.md"), `# TP-${idx}\n`);
      enqueueCard(stateDir, {
        id: `c-${idx}`,
        card: `TP-${idx}`,
        project: `P${idx}`,
        project_dir: p,
        target_dir: p,
        role: "worker",
        agent: "Developer",
        actor_kind: "claude",
        brief: join(p, ".meerkat", `TP-${idx}`, "card.md"),
        prompt: "work",
      });
    }

    await pool.tick({ dispatchOnly: true });
    await waitFor(() => gates.length === 2);

    // Lower maxConcurrency to 1 while 2 turns are already in flight
    opts.maxConcurrency = 1;
    opts.projectConcurrency = 1;
    await pool.tick({ dispatchOnly: true });
    assert.equal(interrupted, 0, "in-flight turns are never interrupted when cap drops");
    assert.equal(gates.length, 2, "3rd card stays pending while 2 >= new cap 1");

    // Finish 1 of the 2 in-flight turns: 1 is still running (>= cap 1), so 3rd still waits
    gates[0]();
    await waitFor(() => readCards(stateDir).value.cards.find((c) => c.id === "c-1")?.status === QUEUE_STATUS.DONE);
    await pool.tick({ dispatchOnly: true });
    assert.equal(gates.length, 2, "with 1 still running and cap=1, 3rd card still waits");

    // Finish the 2nd turn: now 0 running < cap 1, so 3rd dispatches
    gates[1]();
    await waitFor(
      () =>
        readCards(stateDir).value.cards.find((c) => c.id === "c-2")?.status === QUEUE_STATUS.DONE &&
        pool.status().workers.running === 0,
    );
    await pool.tick({ dispatchOnly: true });
    await waitFor(() => gates.length === 3);
    gates[2]();
    await waitFor(() => readCards(stateDir).value.cards.find((c) => c.id === "c-3")?.status === QUEUE_STATUS.DONE);
    await pool.stop({ drainMs: 200 });
  });

  it("auto-applies an absent-at-start shared .env when created at runtime while preserving process env priority", async () => {
    const dir = tempDir();
    const sharedEnvFile = join(dir, ".env");
    const logPath = join(dir, "supervisor.log");
    const baseEnv = { HOME: dir, [URL_ENV]: "http://127.0.0.1:8888" };
    const opts = parseArgs(
      ["--actor-kind", "claude", "--env-file", sharedEnvFile, "--log", logPath],
      baseEnv,
    );
    const log = createLogger(opts, baseEnv);
    track(() => log.close());
    assert.equal(log.level, "info");

    const manager = createSupervisorConfigManager({
      opts,
      env: baseEnv,
      log,
      intervalMs: 15,
    });
    track(() => manager.stop());

    // Create shared .env after startup
    writeFileSync(
      sharedEnvFile,
      `${LOG_LEVEL_ENV}=warn\n${LOG_MAX_BYTES_ENV}=4096\n${LOG_KEEP_ENV}=3\n${URL_ENV}=http://127.0.0.1:9999\n`,
    );
    await waitFor(() => log.level === "warn" && log.sinkParams()?.maxBytes === 4096);
    assert.deepEqual(log.sinkParams(), { maxBytes: 4096, keep: 3 });
    assert.equal(
      boardProbeUrl({ opts, env: manager.sharedEnv(), pointer: () => null }),
      "http://127.0.0.1:8888",
      "process env TASKD_URL still outranks newly created shared .env",
    );
  });

  it("hot-reloads disk low-water hysteresis thresholds and rejects invalid values atomically (TP-0828)", async () => {
    const dir = tempDir();
    const cfg = join(dir, ".env.claude");
    writeFileSync(
      cfg,
      "MEERKAT_TASKPANEL_DISK_PAUSE_FREE_GB=2\nMEERKAT_TASKPANEL_DISK_RESUME_FREE_GB=4\n",
    );
    const baseEnv = { HOME: dir };
    const opts = parseArgs(["--actor-kind", "claude", "--config", cfg], baseEnv);
    assert.equal(opts.diskPauseFreeGb, 2);
    assert.equal(opts.diskResumeFreeGb, 4);

    const events = [];
    const manager = createSupervisorConfigManager({
      opts,
      env: baseEnv,
      log: (_line, meta) => events.push(meta?.event ?? null),
      intervalMs: 15,
    });
    track(() => manager.stop());

    writeAndBump(
      cfg,
      "MEERKAT_TASKPANEL_DISK_PAUSE_FREE_GB=1.5\nMEERKAT_TASKPANEL_DISK_RESUME_FREE_GB=3.5\n",
    );
    await waitFor(() => opts.diskPauseFreeGb === 1.5 && opts.diskResumeFreeGb === 3.5);

    writeAndBump(
      cfg,
      "MEERKAT_TASKPANEL_DISK_PAUSE_FREE_GB=-2\nMEERKAT_TASKPANEL_DISK_RESUME_FREE_GB=5\n",
    );
    await waitFor(() => events.includes("config_reload_failed"));
    assert.equal(opts.diskPauseFreeGb, 1.5, "invalid reload keeps last valid pause threshold");
    assert.equal(opts.diskResumeFreeGb, 3.5, "invalid reload keeps last valid resume threshold");
  });

  it("hot-reloads orphan-session recovery thresholds and rejects out-of-range values atomically (TP-0829)", async () => {
    const dir = tempDir();
    const cfg = join(dir, ".env.claude");
    writeFileSync(
      cfg,
      "MEERKAT_TASKPANEL_ORPHAN_IDLE_REAP_MS=1800000\nMEERKAT_TASKPANEL_MAX_ORPHAN_RECOVERIES=2\n",
    );
    const baseEnv = { HOME: dir };
    const opts = parseArgs(["--actor-kind", "claude", "--config", cfg], baseEnv);
    assert.equal(opts.orphanIdleReapMs, 1_800_000);
    assert.equal(opts.maxOrphanRecoveries, 2);

    const events = [];
    const manager = createSupervisorConfigManager({
      opts,
      env: baseEnv,
      log: (_line, meta) => events.push(meta?.event ?? null),
      intervalMs: 15,
    });
    track(() => manager.stop());

    writeAndBump(
      cfg,
      "MEERKAT_TASKPANEL_ORPHAN_IDLE_REAP_MS=900000\nMEERKAT_TASKPANEL_MAX_ORPHAN_RECOVERIES=4\n",
    );
    await waitFor(() => opts.orphanIdleReapMs === 900_000 && opts.maxOrphanRecoveries === 4);

    // Zero disables orphan auto-reap cleanly.
    writeAndBump(
      cfg,
      "MEERKAT_TASKPANEL_ORPHAN_IDLE_REAP_MS=0\nMEERKAT_TASKPANEL_MAX_ORPHAN_RECOVERIES=0\n",
    );
    await waitFor(() => opts.orphanIdleReapMs === 0 && opts.maxOrphanRecoveries === 0);

    // Invalid reload (exceeding cap 10 or negative ms) fails atomically and preserves last valid values.
    writeAndBump(
      cfg,
      "MEERKAT_TASKPANEL_ORPHAN_IDLE_REAP_MS=-500\nMEERKAT_TASKPANEL_MAX_ORPHAN_RECOVERIES=99\n",
    );
    await waitFor(() => events.includes("config_reload_failed"));
    assert.equal(opts.orphanIdleReapMs, 0);
    assert.equal(opts.maxOrphanRecoveries, 0);
  });

  it("hot-reloads MEERKAT_TASKPANEL_MODEL_SYNC_MS and refreshes roles on AGENT_KIND_ORDER/ROLES_DIR reload (TP-0837)", async () => {
    const dir = tempDir();
    const cfg = join(dir, ".env.claude");
    const rolesDirA = join(dir, "roles-a");
    const rolesDirB = join(dir, "roles-b");
    mkdirSync(join(rolesDirA, "dev"), { recursive: true });
    writeFileSync(
      join(rolesDirA, "dev", "role.json"),
      JSON.stringify({ schema: "meerkat-role", id: "developer", agent: "Developer", lanes: ["worker"] }),
    );
    writeFileSync(join(rolesDirA, "dev", "SKILL.md"), "# Dev\n");
    mkdirSync(join(rolesDirB, "ops"), { recursive: true });
    writeFileSync(
      join(rolesDirB, "ops", "role.json"),
      JSON.stringify({ schema: "meerkat-role", id: "ops", agent: "Ops", lanes: ["worker"] }),
    );
    writeFileSync(join(rolesDirB, "ops", "SKILL.md"), "# Ops\n");

    writeFileSync(
      cfg,
      [
        "MEERKAT_TASKPANEL_MODEL_SYNC_MS=120000",
        "MEERKAT_TASKPANEL_AGENT_KIND_ORDER=claude,codex,pi,antigravity",
        `MEERKAT_TASKPANEL_ROLES_DIR=${rolesDirA}`,
      ].join("\n") + "\n",
    );

    const baseEnv = { HOME: dir };
    const opts = parseArgs(["--actor-kind", "claude", "--config", cfg], baseEnv);
    assert.equal(opts.modelSyncMs, 120_000);
    assert.equal(opts.kindOrder, "claude,codex,pi,antigravity");
    assert.equal(opts.rolesDir, rolesDirA);

    const events = [];
    const reloadedBatches = [];
    const manager = createSupervisorConfigManager({
      opts,
      env: baseEnv,
      log: (_line, meta) => events.push(meta?.event ?? null),
      intervalMs: 15,
      onKindReload: ({ changed }) => reloadedBatches.push(changed),
    });
    track(() => manager.stop());

    // Valid hot reload updates modelSyncMs, kindOrder, and rolesDir atomically
    writeAndBump(
      cfg,
      [
        "MEERKAT_TASKPANEL_MODEL_SYNC_MS=45000",
        "MEERKAT_TASKPANEL_AGENT_KIND_ORDER=codex,claude,pi,antigravity",
        `MEERKAT_TASKPANEL_ROLES_DIR=${rolesDirB}`,
      ].join("\n") + "\n",
    );
    await waitFor(
      () =>
        opts.modelSyncMs === 45_000 &&
        opts.kindOrder === "codex,claude,pi,antigravity" &&
        opts.rolesDir === rolesDirB,
    );
    assert.ok(reloadedBatches.some((c) => c.includes("MEERKAT_TASKPANEL_MODEL_SYNC_MS")));
    assert.ok(reloadedBatches.some((c) => c.includes("MEERKAT_TASKPANEL_AGENT_KIND_ORDER")));
    assert.ok(reloadedBatches.some((c) => c.includes("MEERKAT_TASKPANEL_ROLES_DIR")));

    // Invalid negative MEERKAT_TASKPANEL_MODEL_SYNC_MS is rejected atomically
    writeAndBump(cfg, "MEERKAT_TASKPANEL_MODEL_SYNC_MS=-100\n");
    await waitFor(() => events.includes("config_reload_failed"));
    assert.equal(opts.modelSyncMs, 45_000, "invalid modelSyncMs preserves last valid value");

    // Verify runDaemon also emits role_catalog_changed and triggers syncRoleCatalog on AGENT_KIND_ORDER reload
    const daemonDir = tempDir();
    const daemonCfg = join(daemonDir, ".env.claude");
    writeFileSync(
      daemonCfg,
      [
        "MEERKAT_TASKPANEL_CONTINUE=no",
        "MEERKAT_TASKPANEL_AGENT_KIND_ORDER=claude,codex",
        `MEERKAT_TASKPANEL_ROLES_DIR=${rolesDirA}`,
      ].join("\n") + "\n",
    );
    const daemonOpts = parseArgs(
      ["--actor-kind", "claude", "--config", daemonCfg, "--state", join(daemonDir, "supervisor.state.json")],
      { HOME: daemonDir },
    );
    const daemonLogs = [];
    const roleSyncCalls = [];
    const controller = new AbortController();
    const daemonPromise = runDaemon(
      daemonOpts,
      { HOME: daemonDir },
      (line, meta) => daemonLogs.push({ line, meta }),
      {
        signal: controller.signal,
        exit: () => {},
        runPing: async () => 0,
        configWatchIntervalMs: 15,
        syncRoleCatalog: async ({ roleSet }) => {
          roleSyncCalls.push(roleSet.roles.map((r) => r.agent));
          return { ok: true };
        },
      },
    );
    track(() => controller.abort());

    writeAndBump(
      daemonCfg,
      [
        "MEERKAT_TASKPANEL_CONTINUE=no",
        "MEERKAT_TASKPANEL_AGENT_KIND_ORDER=codex,claude",
        `MEERKAT_TASKPANEL_ROLES_DIR=${rolesDirB}`,
      ].join("\n") + "\n",
    );
    await waitFor(() => roleSyncCalls.length >= 1);
    assert.deepEqual(roleSyncCalls[0], ["Ops"]);
    assert.ok(
      daemonLogs.some((e) => e.meta?.event === "role_catalog_changed" && e.meta?.reason === "config_reloaded"),
      "runDaemon logs structured role_catalog_changed on config reload",
    );
    controller.abort();
    await daemonPromise;
  });
});
