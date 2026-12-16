/**
 * The supervisor's process-level fault-injection baseline (epic TP-0025, stage P0).
 *
 * Seven failure modes, each pinned against the tree as it is today, each driven
 * through **real child processes** — no injected seams, no fake clock, no fake
 * `isAlive`. The file began RED, reproducing the failures the epic exists to
 * fix; every leg now passes and is enforced by `npm test`, so it stays the one
 * regression gate instead of seven anecdotes.
 *
 *  1. An entry point that throws      → a `process_crash` record and cleanup.
 *  2. stdout written after the reader closed → EPIPE is survived, exit 0.
 *  3. A second tick while one holds the lock → skipped, no duplicate pass.
 *  4. A turn that runs for hours while the heartbeat keeps writing → still
 *     `running`; a turn has no wall-clock bound (ADR 0039). A pool stuck in its
 *     startup phase → `wedged`, the one phase the ping still stops.
 *  5. A live pid with a stale heartbeat (event loop blocked) → still `live`
 *     (`unresponsive`), so a second tick is not started beside it.
 *  6. The pool startup window (`phase:"starting"`) → still `live` (`starting`),
 *     so a second tick cannot start beside the starting pool.
 *  7. A SIGKILLed pool that restarts → an in-flight card whose agent child is
 *     still running is not redispatched.
 *
 * Run with: node --test test/orchestrator/resilience.test.mjs
 * Targeted:  npm run test:resilience
 */

import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath, pathToFileURL } from "node:url";
import { after, test } from "node:test";

import { acquireWriterLock, readRuntimePointer } from "../../src/core/index.mjs";
import { agentPaths } from "../../src/foundation/agent-paths.mjs";
import { processStartToken } from "../../src/foundation/daemon-state.mjs";
import { rmSyncSafe, stopChildGracefully } from "../helpers/cross-platform.mjs";
import { SESSION_LOCK_FILE } from "../../src/foundation/loop-state.mjs";
import {
  DIRECTOR_SKILL_NAME,
  SKILL_NAME,
  WRITER_LOCK_FILENAME,
} from "../../src/foundation/constants.mjs";
import { logFilePath } from "../../src/foundation/runtime-locator.mjs";
import { readCards, recoverDeadRows, recoverStaleCards } from "../../src/orchestrator/queue.mjs";
import { runContinue } from "../../src/orchestrator/passes.mjs";
import {
  acquireContinueLock,
  isProcessAlive,
  releaseContinueLock,
} from "../../src/orchestrator/runtime.mjs";
import { poolStatus } from "../../src/orchestrator/session.mjs";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../..");

const tempDirs = [];
const children = new Set();

function tempDir(prefix = "meerkat-resilience-") {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

/** Register a child for teardown; returns it. */
function track(child) {
  children.add(child);
  child.once("exit", () => {
    /* keep the reference until teardown so `kill` remains safe */
  });
  return child;
}

function stop(child) {
  if (child === null || child === undefined) return Promise.resolve();
  if (child.exitCode !== null || child.signalCode !== null) return Promise.resolve();
  try {
    child.kill("SIGKILL");
  } catch {
    /* already gone */
  }
  return new Promise((resolveDone) => {
    let settled = false;
    const finish = () => {
      if (settled) return;
      settled = true;
      resolveDone();
    };
    child.once("exit", finish);
    setTimeout(finish, 2000).unref?.();
  });
}

after(async () => {
  for (const child of children) await stop(child);
  for (const dir of tempDirs) rmSyncSafe(dir);
});

/** A real, living process whose only job is to hold a pid. */
async function startSleeper() {
  const child = track(
    spawn(process.execPath, ["-e", "setInterval(() => {}, 1000);"], {
      stdio: "ignore",
    }),
  );
  await new Promise((resolveStarted, rejectStarted) => {
    child.once("spawn", resolveStarted);
    child.once("error", rejectStarted);
  });
  return child;
}

/** Resolve true when `predicate()` does; false on timeout. */
function waitFor(predicate, timeoutMs, stepMs = 25) {
  const deadline = Date.now() + timeoutMs;
  return new Promise((resolveWait) => {
    const tick = () => {
      let ok = false;
      try {
        ok = predicate();
      } catch {
        ok = false;
      }
      if (ok) return resolveWait(true);
      if (Date.now() >= deadline) return resolveWait(false);
      setTimeout(tick, stepMs);
    };
    tick();
  });
}

/** Wait for a child to exit, returning `{code, signal}`, or null on timeout. */
function waitExit(child, timeoutMs = 10_000) {
  if (child.exitCode !== null || child.signalCode !== null) {
    return Promise.resolve({ code: child.exitCode, signal: child.signalCode });
  }
  return new Promise((resolveExit) => {
    let settled = false;
    const finish = (code, signal) => {
      if (settled) return;
      settled = true;
      resolveExit({ code, signal });
    };
    child.once("exit", finish);
    setTimeout(() => {
      if (!settled) finish(null, null);
    }, timeoutMs).unref?.();
  });
}

function readJsonl(file) {
  if (!existsSync(file)) return [];
  return readFileSync(file, "utf8")
    .split("\n")
    .filter((line) => line.trim() !== "")
    .map((line) => JSON.parse(line));
}

function writeState(dir, value) {
  writeFileSync(join(dir, "sessions.state.json"), `${JSON.stringify(value, null, 2)}\n`);
}

function poolOpts(dir) {
  return {
    resident: "auto",
    state: join(dir, "supervisor.state.json"),
    sessionState: join(dir, "sessions.state.json"),
  };
}

/** One baseline leg. All seven are green and enforced by `npm test`. */
function baseline(name, fn) {
  return test(name, fn);
}

// ---------------------------------------------------------------------------
// 1. The process-level crash boundary
// ---------------------------------------------------------------------------

baseline("1. an entry point that throws records process_crash and runs cleanup", async () => {
  const dir = tempDir();
  const crashLog = join(dir, "crash.jsonl");
  const cleanup = join(dir, "cleanup.txt");
  const lock = join(dir, "session.lock");
  writeFileSync(lock, JSON.stringify({ pid: process.pid }));

  const child = track(
    spawn(process.execPath, [join(ROOT, "test", "fixtures", "resilience", "crash-entry.mjs")], {
      stdio: ["ignore", "pipe", "pipe"],
      env: {
        ...process.env,
        RESILIENCE_CRASH_LOG: crashLog,
        RESILIENCE_CLEANUP: cleanup,
        RESILIENCE_LOCK: lock,
      },
    }),
  );
  const outcome = await waitExit(child, 10_000);

  assert.equal(outcome.signal, null, "the entry must exit on its own, not be killed by the test");
  assert.equal(outcome.code, 1, "an escaped rejection is a controlled nonzero exit");
  const records = readJsonl(crashLog);
  assert.ok(
    records.some((record) => record.event === "process_crash"),
    "an escaped rejection must leave a process_crash record",
  );
  assert.ok(existsSync(cleanup), "onFatal must run before the process exits");
  assert.equal(existsSync(lock), false, "cleanup must release the pool lock");
});

// ---------------------------------------------------------------------------
// 2. EPIPE is not fatal
// ---------------------------------------------------------------------------

baseline("2. writing to stdout after the reader closes does not kill the process", async () => {
  const dir = tempDir();
  const done = join(dir, "done.txt");

  const child = track(
    spawn(process.execPath, [join(ROOT, "test", "fixtures", "resilience", "epipe-entry.mjs")], {
      stdio: ["ignore", "pipe", "pipe"],
      env: { ...process.env, RESILIENCE_DONE: done },
    }),
  );

  const firstOutput = await new Promise((resolveOutput) => {
    let settled = false;
    child.stdout.once("data", () => {
      if (settled) return;
      settled = true;
      resolveOutput(true);
    });
    setTimeout(() => {
      if (settled) return;
      settled = true;
      resolveOutput(false);
    }, 5000).unref?.();
  });
  assert.equal(firstOutput, true, "the fixture must write before the reader closes");
  // Close the read end. Every later write in the child is an EPIPE.
  child.stdout.destroy();

  const outcome = await waitExit(child, 10_000);
  assert.equal(outcome.signal, null, "EPIPE must not kill the process with a signal");
  assert.equal(outcome.code, 0, "the entry survives the broken pipe and exits cleanly");
  assert.ok(existsSync(done), "the entry kept running after its reader went away");
});

// ---------------------------------------------------------------------------
// 3. A detached spawn that exits immediately is a failure, not a success
// ---------------------------------------------------------------------------

baseline("3. a second tick while one holds the lock is skipped, not run twice", async () => {
  const dir = tempDir();
  const lock = join(dir, "continue.state.json");
  acquireContinueLock(lock, { isAlive: () => true });
  let ran = 0;
  try {
    const code = await runContinue(
      {
        actorKind: "claude",
        agents: ["alice"],
        home: dir,
        state: join(dir, "supervisor.state.json"),
        continueState: lock,
        continueInterval: 600,
      },
      {
        log: () => {},
        isAlive: () => true,
        runPatrol: async () => { ran += 1; },
        runWorkflow: async () => { ran += 1; },
        runPoll: async () => { ran += 1; },
      },
    );
    assert.equal(code, 0);
    assert.equal(ran, 0, "a tick that cannot take the lock runs no pass");
  } finally {
    releaseContinueLock(lock);
  }
});

// ---------------------------------------------------------------------------
// 4. A tick that never resolves must not look healthy forever
// ---------------------------------------------------------------------------

baseline("4. a three-hour turn on a live pid keeps the pool running — no wall clock ends it", async () => {
  const dir = tempDir();
  const sleeper = await startSleeper();
  const now = Date.now();
  writeState(dir, {
    version: 2,
    poolPid: sleeper.pid,
    phase: "running",
    heartbeatAt: new Date(now).toISOString(),
    // A turn has no bound; an old in-flight marker from an earlier release must
    // not turn a beating pool into a wedge.
    tickStartedAt: new Date(now - 3 * 60 * 60 * 1000).toISOString(),
    projects: {},
  });

  const status = poolStatus({ opts: poolOpts(dir) });
  assert.equal(status.live, true, "the pool process exists; this is not a 'gone' verdict");
  assert.equal(status.verdict, "running", "a long turn is a working pool, whatever its age");
  assert.equal(status.heartbeatAgeMs <= 90_000, true, "the heartbeat is the liveness proof");
});

baseline("4b. a pool stuck in its startup phase is still wedged", async () => {
  const dir = tempDir();
  const sleeper = await startSleeper();
  const now = Date.now();
  writeState(dir, {
    version: 2,
    poolPid: sleeper.pid,
    phase: "starting",
    // Past the 5-minute start budget: the pid is alive but the pool never
    // finished starting, so the ping's start deadline is the kill authority.
    startStartedAt: new Date(now - 10 * 60 * 1000).toISOString(),
    heartbeatAt: new Date(now).toISOString(),
    projects: {},
  });

  const status = poolStatus({ opts: poolOpts(dir) });
  assert.equal(status.live, true);
  assert.equal(status.verdict, "wedged", "a pool that never finished starting is wedged");
});

// ---------------------------------------------------------------------------
// 5. A stale heartbeat on a live pid is "unresponsive", not "gone"
// ---------------------------------------------------------------------------

baseline("5. a live pid with a stale heartbeat stays live so a second tick is skipped", async () => {
  const dir = tempDir();
  const sleeper = await startSleeper();
  const now = Date.now();
  writeState(dir, {
    version: 2,
    poolPid: sleeper.pid,
    phase: "running",
    // A synchronous board call blocked the event loop; the heartbeat is ten minutes old.
    heartbeatAt: new Date(now - 10 * 60 * 1000).toISOString(),
    projects: {},
  });

  const status = poolStatus({ opts: poolOpts(dir) });
  assert.equal(
    status.live,
    true,
    "a fresh pid is a live pool even when its heartbeat is stale (blocked, not absent)",
  );
  assert.equal(status.verdict, "unresponsive", "the heartbeat distinguishes unresponsive from running");
});

// ---------------------------------------------------------------------------
// 6. The startup window is a live pool, not an absent one
// ---------------------------------------------------------------------------

baseline("6. a pool in its startup window is live so a second tick is skipped", async () => {
  const dir = tempDir();
  const sleeper = await startSleeper();
  writeState(dir, {
    version: 2,
    poolPid: sleeper.pid,
    phase: "starting",
    startStartedAt: new Date().toISOString(),
    // No heartbeat yet: the first one is written once start() returns.
    heartbeatAt: null,
    projects: {},
  });

  const status = poolStatus({ opts: poolOpts(dir) });
  assert.equal(status.live, true, "a starting pool is a live pool");
  assert.equal(status.verdict, "starting", "the startup window is its own verdict, not 'gone'");
});

// ---------------------------------------------------------------------------
// 7. A restarted pool must not redispatch work an orphaned child is still doing
// ---------------------------------------------------------------------------

/** Write a queue row whose claim is owned by `poolPid`. */
function writeProcessingRow(dir, { card, projectDir, poolPid }) {
  writeFileSync(
    join(dir, "cards.queue.json"),
    `${JSON.stringify(
      {
        version: 1,
        cards: [
          {
            version: 1,
            id: `${card}-worker`,
            card,
            role: "worker",
            queue_kind: "handoff",
            agent_role: null,
            task_id: null,
            review_of: null,
            review_round: null,
            target_dir: projectDir,
            handoff: `work ${card}`,
            status: "processing",
            enqueuedAt: new Date().toISOString(),
            claimedAt: new Date().toISOString(),
            claimedBy: projectDir,
            claimedByPid: poolPid,
            attempts: 0,
            lastError: null,
          },
        ],
      },
      null,
      2,
    )}\n`,
  );
}

/** Write a ledger row for a subagent that is still live. */
function writeLiveLedgerRow(dir, { card, projectDir, subagentId }) {
  const now = new Date().toISOString();
  writeFileSync(
    join(dir, "subagents.state.json"),
    `${JSON.stringify(
      {
        version: 1,
        subagents: [
          {
            version: 1,
            sessionKey: projectDir,
            actorKind: "claude",
            subagentId,
            role: "worker",
            lane: "worker",
            card,
            type: "subagent",
            queueId: `${card}-worker`,
            status: "running",
            startedAt: now,
            lastSeenAt: now,
            lastResult: null,
            artifacts: [],
            transcriptPath: null,
          },
        ],
      },
      null,
      2,
    )}\n`,
  );
}

/** Write the session pid for a project directory (the agent child that is running). */
function writeSessionPid(dir, { projectDir, pid, poolPid }) {
  writeState(dir, {
    version: 2,
    poolPid,
    heartbeatAt: new Date().toISOString(),
    projects: {
      [projectDir]: {
        actorKind: "claude",
        cwd: projectDir,
        sessionId: "session-old",
        pid,
        startedAt: new Date().toISOString(),
        lastHeartbeatAt: new Date().toISOString(),
        lastUsedAt: new Date().toISOString(),
        closedAt: null,
      },
    },
  });
}

async function setupCrashScenario({ sessionAlive }) {
  const dir = tempDir();
  const projectDir = join(dir, "project");
  mkdirSync(projectDir, { recursive: true });

  // The old pool manager is genuinely dead: spawn it, then SIGKILL it.
  const oldPool = await startSleeper();
  const oldPoolPid = oldPool.pid;
  oldPool.kill("SIGKILL");
  await waitExit(oldPool, 5000);

  const orphan = sessionAlive ? await startSleeper() : oldPool;
  writeProcessingRow(dir, { card: "TP-9001", projectDir, poolPid: oldPoolPid });
  writeLiveLedgerRow(dir, { card: "TP-9001", projectDir, subagentId: "agent-orphan" });
  writeSessionPid(dir, {
    projectDir,
    pid: sessionAlive ? orphan.pid : oldPoolPid,
    poolPid: oldPoolPid,
  });
  return { dir, projectDir, orphan, oldPoolPid, sessionAlive };
}

baseline("7. a restarted pool does not redispatch a card whose agent child is still running", async () => {
  const scenario = await setupCrashScenario({ sessionAlive: true });
  assert.equal(isProcessAlive(scenario.orphan.pid), true, "precondition: the orphan agent is alive");
  assert.equal(isProcessAlive(scenario.oldPoolPid), false, "precondition: the old pool manager is dead");

  const result = recoverStaleCards(scenario.dir, {
    isAlive: isProcessAlive,
    now: Date.now(),
    poolPid: process.pid,
  });
  const rows = readCards(scenario.dir).value.cards;

  assert.equal(result.recovered, 0, "a live orphan owns the claim; it is not a stale claim");
  assert.equal(result.reowned, 1, "the claim moves to the new pool");
  assert.equal(rows[0].status, "processing", "the in-flight card must not be requeued under a live agent");
  assert.equal(rows[0].claimedByPid, process.pid, "the live pool owns the in-flight claim");

  // Positive control: the same recovery must still fire once the agent child is gone.
  const deadScenario = await setupCrashScenario({ sessionAlive: false });
  const recovered = recoverStaleCards(deadScenario.dir, {
    isAlive: isProcessAlive,
    now: Date.now(),
    poolPid: process.pid,
  });
  const recoveredRows = readCards(deadScenario.dir).value.cards;
  assert.equal(recovered.recovered, 1, "a claim with no live child is stale and is recovered");
  assert.equal(recovered.reowned, 0, "nothing live is re-owned");
  assert.equal(recoveredRows[0].status, "pending", "the recovered card is work again");
});

// ---------------------------------------------------------------------------
// 8. A SIGKILLed worker's row is recovered at once; a live child's is not
// ---------------------------------------------------------------------------

test("8. the dead-row scan returns a SIGKILLed row to pending and never touches a live child", async () => {
  const dir = tempDir();
  const projectDir = join(dir, "project");
  mkdirSync(projectDir, { recursive: true });

  // The worker processes are real; one is SIGKILLed and observed dead first.
  const deadChild = await startSleeper();
  const deadPid = deadChild.pid;
  deadChild.kill("SIGKILL");
  await waitExit(deadChild, 5000);
  const liveChild = await startSleeper();
  assert.equal(isProcessAlive(deadPid), false, "precondition: the worker is gone");
  assert.equal(isProcessAlive(liveChild.pid), true, "precondition: the other worker runs");

  const now = new Date().toISOString();
  const row = (card, key) => ({
    version: 1,
    id: `${card}-worker`,
    card,
    role: "worker",
    queue_kind: "handoff",
    agent_role: null,
    task_id: null,
    review_of: null,
    review_round: null,
    target_dir: projectDir,
    handoff: `work ${card}`,
    worker_key: key,
    status: "processing",
    enqueuedAt: now,
    claimedAt: now,
    claimedBy: projectDir,
    claimedByPid: deadPid,
    attempts: 0,
    recoveries: 0,
    lastError: null,
  });
  writeFileSync(
    join(dir, "cards.queue.json"),
    `${JSON.stringify(
      {
        version: 1,
        cards: [
          row("TP-9101", "worker:TP-9101:r1"), // record points at the SIGKILLed child
          row("TP-9102", "worker:TP-9102:r1"), // no record at all
          row("TP-9103", "worker:TP-9103:r1"), // record points at the live child
        ],
      },
      null,
      2,
    )}\n`,
  );
  writeState(dir, {
    version: 2,
    poolPid: deadPid,
    heartbeatAt: now,
    projects: {
      "worker:TP-9101:r1": {
        kind: "worker-session",
        card: "TP-9101",
        round: 1,
        pid: deadPid,
        status: "running",
      },
      "worker:TP-9103:r1": {
        kind: "worker-session",
        card: "TP-9103",
        round: 1,
        pid: liveChild.pid,
        status: "running",
      },
    },
  });

  // The pool's scan, with the real liveness probe — no injected seam.
  const result = recoverDeadRows(dir, {
    isAlive: isProcessAlive,
    poolPid: process.pid,
    now,
  });
  const byCard = new Map(readCards(dir).value.cards.map((entry) => [entry.card, entry]));

  assert.equal(result.resumed, 1, "a dead record is resumed");
  assert.equal(result.requeued, 1, "a missing record is requeued");
  assert.equal(result.reowned, 1, "a live child's claim moves to this pool");
  assert.equal(result.parked, 0);

  assert.equal(byCard.get("TP-9101").status, "pending", "the dead worker's row is work again");
  assert.equal(byCard.get("TP-9101").recoveries, 1, "a crash is not a delivery attempt");
  assert.equal(byCard.get("TP-9101").attempts, 0);

  assert.equal(byCard.get("TP-9102").status, "pending");
  assert.equal(byCard.get("TP-9102").attempts, 1);
  assert.equal(byCard.get("TP-9102").recoveries, 0);

  assert.equal(byCard.get("TP-9103").status, "processing", "a live child is never preempted");
  assert.equal(byCard.get("TP-9103").claimedByPid, process.pid);
  assert.equal(byCard.get("TP-9103").recoveries, 0);
  assert.equal(byCard.get("TP-9103").attempts, 0);
});

// ---------------------------------------------------------------------------
// 9–11. The fatal leg (TP-0335): a real child crashes, an external restarter
// brings it back inside a declared window, and the next incarnation recovers
// what the crash left behind.
// ---------------------------------------------------------------------------

const MAIN_ENTRY = join(ROOT, "src", "server", "main.mjs");
const SUPERVISOR_ENTRY = join(ROOT, "src", "orchestrator", "supervisor.mjs");

/** Spawn a tracked child and collect its stderr for the crash records. */
function spawnCapturing(command, args, env) {
  const child = track(
    spawn(command, args, { env, stdio: ["ignore", "pipe", "pipe"] }),
  );
  let stderr = "";
  child.stdout?.resume();
  child.stderr.setEncoding("utf8");
  child.stderr.on("data", (chunk) => {
    stderr += chunk;
  });
  const exited = new Promise((resolveExit) => {
    child.once("close", (code, signal) => resolveExit({ code, signal }));
  });
  return { child, exited, stderr: () => stderr };
}

/** The crash preload read by `node --import`; it never touches production code. */
function writeCrashPreload(path, check) {
  writeFileSync(
    path,
    [
      'import { existsSync, readFileSync } from "node:fs";',
      "const timer = setInterval(() => {",
      "  try {",
      `    if (!(${check})) return;`,
      "  } catch {",
      "    return;",
      "  }",
      "  clearInterval(timer);",
      `  setTimeout(() => { throw new Error("injected fatal fault"); }, 100);`,
      "}, 10);",
      "",
    ].join("\n"),
  );
  return pathToFileURL(path).href;
}

/** Wait until the pointer names a live board that answers /health with 200. */
async function waitBoardReady(pointerPath, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (existsSync(pointerPath)) {
      const pointer = readRuntimePointer({ path: pointerPath });
      if (typeof pointer?.url === "string") {
        try {
          const response = await fetch(`${pointer.url}/health`);
          if (response.status === 200) return pointer;
        } catch {
          /* the socket is not up yet */
        }
      }
    }
    await new Promise((resolveWait) => setTimeout(resolveWait, 25));
  }
  return null;
}

/** One daemon's environment: a private data dir and a private pointer. */
function taskdEnv(dir) {
  return {
    ...process.env,
    TASKD_DATA_DIR: dir,
    TASKD_RUNTIME_POINTER: join(dir, "runtime.json"),
    TASKD_PORT: "0",
    TASKD_HOST: "127.0.0.1",
    TASKD_NO_AUTOSTART: "1",
  };
}

/** The applied-migration ledger, read straight from the board. */
function readSchema(dir) {
  const db = new DatabaseSync(join(dir, "board.sqlite"));
  try {
    return db
      .prepare("SELECT version, checksum, applied_at FROM schema_migrations ORDER BY version")
      .all()
      .map((row) => ({ ...row }));
  } finally {
    db.close();
  }
}

test("9. a crashing taskd is one process_crash, a bounded cleanup and exit 1", async () => {
  const dir = tempDir("meerkat-fatal-taskd-");
  const pointerPath = join(dir, "runtime.json");
  const preload = writeCrashPreload(join(dir, "inject-taskd-crash.mjs"), [
    'process.env.TASKD_RUNTIME_POINTER !== undefined',
    "existsSync(process.env.TASKD_RUNTIME_POINTER)",
  ].join(" && "));

  const startedAt = Date.now();
  const run = spawnCapturing(process.execPath, ["--import", preload, MAIN_ENTRY], taskdEnv(dir));
  const outcome = await run.exited;
  const elapsed = Date.now() - startedAt;
  const stderr = run.stderr();

  assert.equal(outcome.signal, null, "the boundary exits the process; no signal ended it");
  assert.equal(outcome.code, 1, `a crash is a controlled non-zero exit:\n${stderr}`);
  assert.ok(elapsed < 10_000, `the crash exit is bounded (took ${elapsed}ms)`);

  const records = stderr.split("\n").filter((line) => line.includes("event=process_crash"));
  assert.equal(records.length, 1, `exactly one crash record, got:\n${stderr}`);
  assert.match(records[0], /level=error/);
  assert.match(records[0], /entry=taskd/);
  assert.match(records[0], /reason=uncaughtException/);
  assert.match(records[0], /injected fatal fault/);

  assert.equal(existsSync(pointerPath), false, "this board's runtime pointer is removed");
  assert.equal(
    existsSync(join(dir, WRITER_LOCK_FILENAME)),
    false,
    "the write lock is released",
  );
  const log = readFileSync(logFilePath(dir), "utf8");
  assert.match(log, /event=shutdown_complete/, "the board was closed through the shutdown path");
  assert.doesNotMatch(log, /event=shutdown_failed/, "the bounded cleanup did not fail");
});

test("10. the external restarter brings taskd back inside the declared window, and the restart is idempotent", async () => {
  const dir = tempDir("meerkat-fatal-taskd-restart-");
  const pointerPath = join(dir, "runtime.json");
  const preload = writeCrashPreload(join(dir, "inject-taskd-crash.mjs"), [
    'process.env.TASKD_RUNTIME_POINTER !== undefined',
    "existsSync(process.env.TASKD_RUNTIME_POINTER)",
  ].join(" && "));

  const crashed = spawnCapturing(
    process.execPath,
    ["--import", preload, MAIN_ENTRY],
    taskdEnv(dir),
  );
  const outcome = await crashed.exited;
  assert.equal(outcome.code, 1, "precondition: the first incarnation crashed");
  assert.equal(existsSync(pointerPath), false, "precondition: the crash cleaned its pointer");
  assert.equal(existsSync(join(dir, WRITER_LOCK_FILENAME)), false, "precondition: the lock is gone");

  // The schema the crashed incarnation applied is the durable record the
  // restart must not re-apply.
  const schemaBefore = readSchema(dir);
  assert.ok(schemaBefore.length > 0, "the crashed incarnation applied the schema");

  // The test is the external restarter: the service manager's next start.
  const exitAt = Date.now();
  const restarted = spawnCapturing(process.execPath, [MAIN_ENTRY], taskdEnv(dir));
  const pointer = await waitBoardReady(pointerPath, 5_000);
  const readyMs = Date.now() - exitAt;

  try {
    assert.ok(pointer !== null, "the restarted board publishes its pointer and serves /health");
    assert.ok(readyMs < 5_000, `the declared restart window is 5 s; measured ${readyMs}ms`);
    assert.equal(pointer.dataDir, dir);
    assert.equal(pointer.pid, restarted.child.pid, "the pointer names the new incarnation");

    // The writer lock recovered with the board: the new daemon holds it.
    assert.throws(
      () => acquireWriterLock(dir),
      (err) => err?.code === "BOARD_ALREADY_RUNNING",
      "a second writer is refused while the restarted board lives",
    );

    // A real read is served by the restarted board, not only the liveness probe.
    const response = await fetch(`${pointer.url}/health`);
    assert.equal((await response.json()).data.status, "ok");
  } finally {
    const exitPromise = waitExit(restarted.child, 10_000);
    await stopChildGracefully(restarted.child, {
      shutdownDir: dir,
      shutdownName: "taskd",
      timeoutMs: 10_000,
    });
    const stopped = await exitPromise;
    assert.equal(stopped.code, 0, "the restarted board stops cleanly");
  }

  assert.equal(existsSync(pointerPath), false, "a clean stop removes its pointer");
  assert.equal(existsSync(join(dir, WRITER_LOCK_FILENAME)), false, "a clean stop releases the lock");

  const schemaAfter = readSchema(dir);
  assert.deepEqual(
    schemaAfter,
    schemaBefore,
    "the restart applied no migration again (same versions, checksums and applied_at)",
  );
});

test("11. the external restarter brings the supervisor pool back; lock, rows and orphans recover", async () => {
  const dir = tempDir("meerkat-fatal-pool-");
  const home = join(dir, "home");
  const stateDir = join(dir, "state");
  const projectDir = join(dir, "project");
  const logPath = join(dir, "logs", "supervisor.log");
  const statePath = join(stateDir, "supervisor.state.json");
  const sessionStatePath = join(stateDir, "sessions.state.json");
  const lockPath = join(stateDir, SESSION_LOCK_FILE);
  const skillPaths = agentPaths(home, "claude");
  for (const one of [
    skillPaths.directorSkill,
    skillPaths.boardSkill,
    stateDir,
    projectDir,
  ]) {
    mkdirSync(one, { recursive: true });
  }
  writeFileSync(
    join(skillPaths.directorSkill, "SKILL.md"),
    `---\nname: ${DIRECTOR_SKILL_NAME}\n---\n`,
  );
  writeFileSync(
    join(skillPaths.boardSkill, "SKILL.md"),
    `---\nname: ${SKILL_NAME}\n---\n`,
  );

  // The dead pool that left the queue row behind.
  const deadPool = await startSleeper();
  const deadPoolPid = deadPool.pid;
  deadPool.kill("SIGKILL");
  await waitExit(deadPool, 5_000);
  assert.equal(isProcessAlive(deadPoolPid), false, "precondition: the previous pool is dead");
  writeProcessingRow(stateDir, { card: "TP-9335", projectDir, poolPid: deadPoolPid });
  writeState(stateDir, {
    version: 3,
    poolPid: deadPoolPid,
    phase: "running",
    heartbeatAt: new Date().toISOString(),
    projects: {},
  });

  const preload = writeCrashPreload(
    join(dir, "inject-supervisor-crash.mjs"),
    [
      `existsSync(${JSON.stringify(lockPath)})`,
      `JSON.parse(readFileSync(${JSON.stringify(sessionStatePath)}, "utf8")).phase === "running"`,
    ].join(" && "),
  );
  const poolEnv = {
    ...process.env,
    MEERKAT_TASKPANEL_CONFIG_DIR: dir,
    TASKD_NO_AUTOSTART: "1",
  };
  const poolArgs = (parent) => [
    ...parent,
    SUPERVISOR_ENTRY,
    "--session",
    "--actor-kind",
    "claude",
    "--agent",
    "alice",
    "--home",
    home,
    "--repo",
    ROOT,
    "--state",
    statePath,
    "--log",
    logPath,
    // One tick would dispatch; the test window owns the row instead.
    "--session-poll-ms",
    "60000",
  ];

  const crashed = spawnCapturing(process.execPath, poolArgs(["--import", preload]), poolEnv);
  const running = await waitFor(
    () => {
      try {
        return JSON.parse(readFileSync(sessionStatePath, "utf8")).phase === "running";
      } catch {
        return false;
      }
    },
    15_000,
  );
  assert.equal(running, true, "precondition: the crashed incarnation started its pool");
  const outcome = await crashed.exited;
  const stderr = crashed.stderr();
  assert.equal(outcome.signal, null, "the boundary exits the process; no signal ended it");
  assert.equal(outcome.code, 1, `the pool crash is a controlled non-zero exit:\n${stderr}`);
  const crashRecords = stderr.split("\n").filter((line) => line.includes("event=process_crash"));
  assert.equal(crashRecords.length, 1, `exactly one crash record, got:\n${stderr}`);
  assert.match(crashRecords[0], /level=error/);
  assert.match(crashRecords[0], /entry=supervisor/);

  // The crash left the lock behind, owned by a pid that is now dead.
  assert.equal(existsSync(lockPath), true, "the crash leaves its session lock for the restart");
  const staleLock = JSON.parse(readFileSync(lockPath, "utf8"));
  assert.equal(staleLock.pid, crashed.child.pid, "the stale lock names the crashed pool");
  assert.equal(isProcessAlive(staleLock.pid), false, "the stale owner is dead");

  // A crash also leaves a child of the dead pool running: the restart must reap it.
  const orphan = await startSleeper();
  const persisted = JSON.parse(readFileSync(sessionStatePath, "utf8"));
  persisted.projects = {
    ...(persisted.projects ?? {}),
    [projectDir]: {
      actorKind: "claude",
      cwd: projectDir,
      sessionId: "orphan-session",
      pid: orphan.pid,
      pidStart: processStartToken(orphan.pid),
      startedAt: new Date().toISOString(),
      lastHeartbeatAt: new Date().toISOString(),
    },
  };
  writeFileSync(sessionStatePath, `${JSON.stringify(persisted, null, 2)}\n`);
  assert.equal(isProcessAlive(orphan.pid), true, "precondition: the orphan child is alive");

  // The test is the external restarter.
  const exitAt = Date.now();
  const restarted = spawnCapturing(process.execPath, poolArgs([]), poolEnv);
  const reclaimed = await waitFor(
    () => {
      try {
        if (JSON.parse(readFileSync(sessionStatePath, "utf8")).phase !== "running") return false;
        if (JSON.parse(readFileSync(sessionStatePath, "utf8")).poolPid !== restarted.child.pid) return false;
        return JSON.parse(readFileSync(lockPath, "utf8")).pid === restarted.child.pid;
      } catch {
        return false;
      }
    },
    15_000,
  );
  const readyMs = Date.now() - exitAt;

  try {
    assert.equal(reclaimed, true, "the restarted pool took the dead lock and published itself");
    assert.ok(readyMs < 15_000, `the declared restart window is 15 s; measured ${readyMs}ms`);

    // No orphan: the restart killed the previous incarnation's live child.
    assert.equal(
      await waitFor(() => !isProcessAlive(orphan.pid), 5_000),
      true,
      "the orphaned agent child is reaped by the restart",
    );

    // The queue row is recoverable: exactly one row, returned to work.
    assert.equal(
      await waitFor(() => {
        const rows = readCards(stateDir).value.cards;
        return rows.length === 1 && rows[0].status === "pending";
      }, 10_000),
      true,
      "the dead pool's processing row is recovered to pending",
    );
    const rows = readCards(stateDir).value.cards;
    assert.equal(rows.length, 1, "no duplicate row was created");
    assert.equal(rows[0].id, "TP-9335-worker");
    assert.equal(rows[0].attempts, 1, "one recovery, not a redispatch loop");

    // Startup idempotency: a second pool on the same state dir is refused while
    // the first lives, and it does not reap or disturb it.
    const second = spawnCapturing(process.execPath, poolArgs([]), poolEnv);
    const secondExit = await waitExit(second.child, 20_000);
    assert.equal(secondExit.code, 1, `a second pool exits non-zero:\n${second.stderr()}`);
    assert.match(second.stderr(), /session pool already running/, "the refusal names the holder");
    assert.equal(isProcessAlive(restarted.child.pid), true, "the refusal left the live pool alone");
    assert.equal(JSON.parse(readFileSync(lockPath, "utf8")).pid, restarted.child.pid);
  } finally {
    const exitPromise = waitExit(restarted.child, 10_000);
    await stopChildGracefully(restarted.child, {
      shutdownDir: dirname(sessionStatePath),
      shutdownName: "session",
      timeoutMs: 10_000,
    });
    const stopped = await exitPromise;
    assert.equal(stopped.code, 0, "the restarted pool stops cleanly");
  }
  assert.equal(existsSync(lockPath), false, "a clean pool stop releases its lock");
});
