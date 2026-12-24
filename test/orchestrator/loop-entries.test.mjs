/**
 * The loop's independent entries, end to end at the process boundary.
 *
 * The scheduler split is only real if each entry can run on its own. These
 * tests pin the two properties the split exists for:
 *
 *   * **ping is liveness only** — it prunes the registry and touches nothing
 *     else (a sentinel `--cli` proves no board call was made);
 *   * **continue is a judgment turn** — it starts the agent with a bounded
 *     `Continue` prompt, never goes through a project directory, and a single-flight
 *     lock stops a second turn while one is still running.
 *
 * The deterministic entries are exercised in dry-run against a sentinel CLI:
 * this is enough to prove they build the right board calls without a database.
 *
 * Run with: node --test
 */

import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { after, describe, it } from "node:test";

import { chmodPosix, mergeEnv, prependPath, rmSyncSafe, skipOnWindows, writeFakeCli } from "../helpers/cross-platform.mjs";

import { readOpenQuestions, readPendingIntake } from "../../src/orchestrator/board.mjs";
import { TASK_GC_META_FILE } from "../../src/foundation/card-brief.mjs";
import { RUNTIME_ORPHAN_TTL_MS } from "../../src/orchestrator/runtime-gc.mjs";
import {
  claimPatrolCard,
  createProjectAdmission,
  createQueueDispatch,
  isGitCheckout,
  recordPatrolAdmissionFailure,
  reassignCard,
  runContinue,
  runPatrolOnce,
  runPollOnce,
  settlePatrolDispatchFailure,
} from "../../src/orchestrator/passes.mjs";
import {
  readCardForRedispatch,
  readIntakeOutcome,
  readOpenQuestionForCard,
  readRouteOutcome,
  settleIntakeExhausted,
  settleIntakeUnroutable,
} from "../../src/orchestrator/board-port.mjs";
import { createDeferralRecorder, readDeferralLedger } from "../../src/orchestrator/deferrals.mjs";
import { holdCard, releaseCard } from "../../src/orchestrator/holds.mjs";
import { claimCards, enqueueCard, QUEUE_FILES, questionDispatches, readCards } from "../../src/orchestrator/queue.mjs";
import { findWorkspace, upsertWorkspaceRecord } from "../../src/orchestrator/workspace.mjs";
import {
  runIntakeTick,
  runPollTick,
  runQuestionTick,
} from "../../src/orchestrator/runners.mjs";
import {
  BOARD_UNRESPONSIVE_AFTER,
  acquireContinueLock,
  boardProbeUrl,
  loadContinueLock,
  recordContinuePid,
  killWedgedPool,
  probeBoardHealth,
  releaseContinueLock,
  runCli,
  runCliAsync,
  runPingTick,
} from "../../src/orchestrator/runtime.mjs";
import {
  POOL_KILL_GRACE_MS,
  POOL_START_BUDGET_MS,
} from "../../src/foundation/loop-state.mjs";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const tempDirs = [];

function tempDir(prefix) {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

after(() => {
  for (const dir of tempDirs) rmSyncSafe(dir);
});

/** A taskctl stand-in that records its argv and answers every read with empty data. */
function sentinelCli(dir) {
  const record = join(dir, "calls.jsonl");
  const script = join(dir, "sentinel-cli.mjs");
  writeFileSync(
    script,
    [
      'import { appendFileSync } from "node:fs";',
      "appendFileSync(process.env.TP_SENTINEL, `${JSON.stringify(process.argv.slice(2))}\\n`);",
      'process.stdout.write(`${JSON.stringify({ ok: true, data: { candidates: [], tasks: [], actions: [], comments: [], reports: [], workflow: { alerts: [], actions: [], changes: [], summary: {} } } })}\\n`);',
    ].join("\n"),
    "utf8",
  );
  return { script, record };
}

/** Write one role skill into a kind's skills tree (the discovery input). */
function seedRole(home, kind, id, agent, lanes = ["worker"]) {
  const roleDir = join(home, `.${kind}`, "skills", id);
  mkdirSync(roleDir, { recursive: true });
  writeFileSync(join(roleDir, "SKILL.md"), `---\nname: ${id}\n---\n`, "utf8");
  writeFileSync(
    join(roleDir, "role.json"),
    JSON.stringify({ schema: "meerkat-role", id, agent, lanes }),
    "utf8",
  );
  return roleDir;
}

/** A state file that says "the pool manager is alive and beating". */
function writeLivePool(dir, extra = {}) {
  writeFileSync(
    join(dir, "sessions.state.json"),
    JSON.stringify({
      version: 1,
      poolPid: process.pid,
      heartbeatAt: new Date().toISOString(),
      control: { pid: process.pid, sessionId: "sid-control" },
      projects: {},
      ...extra,
    }),
  );
}

function calls(record) {
  if (!existsSync(record)) return [];
  return readFileSync(record, "utf8")
    .split("\n")
    .filter((line) => line.trim() !== "")
    .map((line) => JSON.parse(line));
}

function runEntry(entry, args, env = {}, subcommand = null) {
  return spawnSync(
    process.execPath,
    [
      join(ROOT, "src", "orchestrator", entry),
      ...(subcommand === null ? [] : [subcommand]),
      ...args,
    ],
    {
      encoding: "utf8",
      env: mergeEnv(process.env, env),
    },
  );
}

function runSupervisor(args, env = {}) {
  return spawnSync(process.execPath, [join(ROOT, "src", "orchestrator", "supervisor.mjs"), ...args], {
    encoding: "utf8",
    env: mergeEnv(process.env, env),
  });
}

// ---------------------------------------------------------------------------
// Ping — liveness only
// ---------------------------------------------------------------------------

describe("runPingTick", () => {
  const registry = {
    version: 1,
    running: {
      "T-1": { agent: "alice", pid: 100 },
      "T-2": { agent: "alice", pid: 200 },
    },
  };

  it("prunes a dead pid, keeps a live one and writes once", () => {
    const writes = [];
    const result = runPingTick({
      registry,
      isAlive: (pid) => pid === 100,
      save: (next) => writes.push(next),
    });
    assert.equal(result.pruned, 1);
    assert.equal(result.saved, true);
    assert.equal(writes.length, 1);
    assert.deepEqual(Object.keys(writes[0].running), ["T-1"]);
  });

  it("performs no write when nothing was pruned", () => {
    const writes = [];
    const result = runPingTick({ registry, isAlive: () => true, save: (next) => writes.push(next) });
    assert.equal(result.pruned, 0);
    assert.equal(result.saved, false);
    assert.equal(writes.length, 0);
  });

  it("dry-run reports and never writes", () => {
    const writes = [];
    const lines = [];
    const result = runPingTick({
      registry,
      isAlive: () => false,
      save: (next) => writes.push(next),
      dryRun: true,
      log: (line) => lines.push(line),
    });
    assert.equal(result.saved, false);
    assert.equal(writes.length, 0);
    assert.ok(lines.some((line) => line.includes("would prune T-1")));
  });

  it("treats an absent/odd registry as empty instead of crashing", () => {
    const result = runPingTick({ registry: {}, isAlive: () => true, save: () => {} });
    assert.deepEqual(result, { pruned: 0, live: 0, stale_heartbeat: 0, stale_workers: [], saved: false });
  });
});

describe("the ping's one kill authority", () => {
  const NOW = Date.parse("2026-01-01T02:00:00.000Z");
  const iso = (ms) => new Date(ms).toISOString();
  // A pool stuck in its starting phase, past the budget plus the grace: the
  // only kill the ping has. A running pool is never stopped (ADR 0039).
  const wedgedStartAgeMs = POOL_START_BUDGET_MS + POOL_KILL_GRACE_MS + 1_000;
  const liveState = (extra = {}) => ({
    poolPid: 4242,
    poolPidStart: "token-1",
    phase: "starting",
    startStartedAt: iso(NOW - wedgedStartAgeMs),
    ...extra,
  });
  const harness = (extra = {}) => {
    const kills = [];
    const markers = [];
    const logs = [];
    return {
      kills,
      markers,
      logs,
      run: (input = {}) =>
        killWedgedPool({
          state: liveState(),
          marker: null,
          isAlive: () => true,
          now: () => NOW,
          kill: (pid, signal) => kills.push([pid, signal]),
          saveMarker: (marker) => markers.push(marker),
          log: (line, meta) => logs.push({ line, ...meta }),
          ...extra,
          ...input,
        }),
    };
  };

  it("does nothing while the start is inside its own budget", () => {
    const h = harness();
    const starting = h.run({
      state: liveState({ startStartedAt: iso(NOW - (POOL_START_BUDGET_MS - 1)) }),
    });
    assert.equal(starting.acted, false);
    assert.deepEqual(h.kills, []);
    assert.deepEqual(h.markers, []);
  });

  it("never kills a running pool, however stale its heartbeat", () => {
    // The frozen rule: a stalled heartbeat is an `unresponsive` verdict —
    // shown, never acted on. There is no heartbeat kill phase.
    const h = harness();
    const stale = h.run({
      state: {
        poolPid: 4242,
        poolPidStart: "token-1",
        phase: "running",
        heartbeatAt: iso(NOW - 6 * 60 * 60 * 1_000),
      },
    });
    assert.equal(stale.acted, false);
    assert.equal(stale.reason, "the pool is not starting");
    assert.deepEqual(h.kills, []);
    assert.deepEqual(h.markers, []);
  });

  it("SIGTERMs a wedged start once, records wedgedKillAt and logs pool_killed", () => {
    const h = harness();
    const first = h.run();
    assert.equal(first.acted, true);
    assert.equal(first.signal, "SIGTERM");
    assert.deepEqual(h.kills, [[4242, "SIGTERM"]]);
    assert.equal(h.markers[0].wedgedKillAt, iso(NOW));
    assert.equal(h.logs[0].event, "pool_killed");
    assert.equal(h.logs[0].level, "error");
    assert.match(h.logs[0].line, /SIGTERM/);
    assert.equal(h.logs[0].phase, "starting");
    assert.equal(h.logs[0].age_ms, wedgedStartAgeMs);
    assert.equal(h.logs[0].pool_pid, 4242);
  });

  it("does not act twice in one ping cadence", () => {
    const h = harness();
    const first = h.run();
    const second = h.run({ marker: h.markers[0] });
    assert.equal(first.acted, true);
    assert.equal(second.acted, false);
    assert.deepEqual(h.kills, [[4242, "SIGTERM"]], "one action per wedge per ping");
  });

  it("SIGKILLs a pool that survives on a later ping, once", () => {
    const h = harness();
    h.run();
    const later = h.run({ marker: h.markers[0], now: () => NOW + 60_000 });
    assert.equal(later.acted, true);
    assert.equal(later.signal, "SIGKILL");
    assert.equal(h.markers[1].wedgedSigkillAt, iso(NOW + 60_000));
    const after = h.run({ marker: h.markers[1], now: () => NOW + 120_000 });
    assert.equal(after.acted, false);
    assert.deepEqual(h.kills, [[4242, "SIGTERM"], [4242, "SIGKILL"]]);
  });

  it("never kills on lastTickOkAt's age", () => {
    const h = harness();
    const result = h.run({
      state: {
        poolPid: 4242,
        poolPidStart: "token-1",
        phase: "running",
        heartbeatAt: iso(NOW - 1_000),
        lastTickOkAt: iso(NOW - 6 * 60 * 60 * 1_000),
      },
    });
    assert.equal(result.acted, false);
    assert.deepEqual(h.kills, []);
  });

  it("writes no marker and logs one error when the signal throws", () => {
    const h = harness({
      kill: () => {
        throw new Error("EPERM");
      },
    });
    const result = h.run();
    assert.equal(result.acted, false);
    assert.equal(result.error, "EPERM");
    assert.deepEqual(h.markers, [], "no marker for a signal that did not go out");
    assert.equal(h.logs[0].level, "error");
    assert.match(h.logs[0].line, /EPERM/);
    // The failure record carries the same facts as the acted one, so one
    // `pool_killed` shape answers phase, age and pid whatever the outcome.
    assert.equal(h.logs[0].event, "pool_killed");
    assert.equal(h.logs[0].phase, "starting");
    assert.equal(h.logs[0].age_ms, wedgedStartAgeMs);
    assert.equal(h.logs[0].pool_pid, 4242);
  });

  it("keeps the acted record's fields when the marker write throws", () => {
    const h = harness({
      saveMarker: () => {
        throw new Error("EACCES");
      },
    });
    const result = h.run();
    assert.equal(result.acted, true);
    assert.equal(h.logs[0].level, "error");
    assert.match(h.logs[0].line, /EACCES/);
    assert.equal(h.logs[0].event, "pool_killed");
    assert.equal(h.logs[0].phase, "starting");
    assert.equal(h.logs[0].age_ms, wedgedStartAgeMs);
    assert.equal(h.logs[0].pool_pid, 4242);
    const acted = h.logs.at(-1);
    assert.equal(acted.event, "pool_killed");
    assert.equal(acted.phase, "starting");
    assert.equal(acted.age_ms, wedgedStartAgeMs);
    assert.equal(acted.pool_pid, 4242);
  });
});

describe("the ping's board /health probe", () => {
  const NOW = Date.parse("2026-01-01T02:00:00.000Z");
  const iso = (ms) => new Date(ms).toISOString();

  /** Drive the streak the way the one-shot ping does: one call per minute. */
  function sequence(outcomes) {
    const logs = [];
    const saves = [];
    let state = null;
    let minute = 0;
    return {
      logs,
      saves,
      run: async () => {
        const probes = [];
        const result = await probeBoardHealth({
          url: "http://127.0.0.1:9527",
          state,
          now: () => NOW + minute * 60_000,
          probe: async () => {
            probes.push(minute);
            return outcomes[minute++] !== false;
          },
          save: (record) => saves.push(record),
          log: (line, meta) => logs.push({ line, ...meta }),
        });
        state = result;
        return result;
      },
    };
  }

  it("logs board_unresponsive once the third consecutive probe fails", async () => {
    const run = sequence([false, false, false, false]);
    const first = await run.run();
    const second = await run.run();
    const third = await run.run();
    assert.equal(first.failures, 1);
    assert.equal(second.failures, 2);
    assert.equal(third.failures, 3);
    assert.equal(third.unresponsive, true);
    assert.equal(run.logs.length, 1, "one record, not one per minute");
    assert.equal(run.logs[0].event, "board_unresponsive");
    assert.equal(run.logs[0].level, "error");
    assert.equal(run.logs[0].failures, BOARD_UNRESPONSIVE_AFTER);
    assert.equal(run.logs[0].url, "http://127.0.0.1:9527");

    // Staying down does not repeat the record for the same episode.
    const fourth = await run.run();
    assert.equal(fourth.failures, 4);
    assert.equal(fourth.unresponsive, true);
    assert.equal(run.logs.length, 1);
    assert.equal(run.saves.length, 4, "the streak is durable for the next one-shot ping");
  });

  it("a successful probe resets the streak and arms the next episode", async () => {
    const run = sequence([false, false, true, false, false, false]);
    await run.run();
    await run.run();
    const recovered = await run.run();
    assert.equal(recovered.ok, true);
    assert.equal(recovered.failures, 0);
    assert.equal(recovered.unresponsive, false);
    assert.equal(recovered.lastOkAt, iso(NOW + 2 * 60_000));
    assert.equal(run.logs.length, 0);

    await run.run();
    await run.run();
    const again = await run.run();
    assert.equal(again.failures, 3);
    assert.equal(run.logs.length, 1, "a second episode is reported again");
  });

  it("treats a missing or throwing probe as a failed health read", async () => {
    let state = null;
    const result = await probeBoardHealth({
      url: null,
      state,
      now: () => NOW,
      probe: async () => {
        throw new Error("should not be called");
      },
      save: () => {},
    });
    assert.equal(result.ok, false);
    assert.equal(result.failures, 1);

    state = result;
    const broken = await probeBoardHealth({
      url: "http://127.0.0.1:9527",
      state,
      now: () => NOW,
      probe: async () => {
        throw new Error("EHOSTUNREACH");
      },
      save: () => {},
    });
    assert.equal(broken.ok, false);
    assert.equal(broken.failures, 2);
  });

  it("never kills: the probe has no process or kill seam at all", async () => {
    // The one kill authority is `killWedgedPool`, tested above. This probe is
    // observability, so its result deliberately carries no pid, signal or kill
    // action — a failed /health read cannot stop the board (single writer + data
    // safety leave that to the guard/operator).
    const result = await probeBoardHealth({
      url: null,
      state: null,
      now: () => NOW,
      save: () => {},
      log: () => {},
    });
    assert.equal(Object.hasOwn(result, "pid"), false);
    assert.equal(Object.hasOwn(result, "kill"), false);
    assert.equal(Object.hasOwn(result, "signal"), false);
    assert.equal(result.ok, false);
  });

  it("resolves the board URL from the flag, then the environment, then the pointer", () => {
    const pointer = () => ({ url: "http://127.0.0.1:7000" });
    assert.equal(boardProbeUrl({ opts: { url: "http://127.0.0.1:9000" }, env: {}, pointer }), "http://127.0.0.1:9000");
    assert.equal(
      boardProbeUrl({ opts: {}, env: { TASKD_URL: "http://127.0.0.1:8000" }, pointer }),
      "http://127.0.0.1:8000",
    );
    assert.equal(boardProbeUrl({ opts: {}, env: {}, pointer }), "http://127.0.0.1:7000");
    assert.equal(boardProbeUrl({ opts: {}, env: {}, pointer: () => null }), null);
  });
});

describe("the route lane's board check", () => {
  it("settles only when the card is assigned or has left todo", () => {
    const opts = { agents: ["alice"] };
    const run = (fields) => () => ({ ok: true, data: { task: fields } });
    assert.equal(readRouteOutcome(opts, "T-1", () => {}, run({ status: "todo", assignee: null })).settled, false);
    assert.equal(
      readRouteOutcome(opts, "T-1", () => {}, run({ status: "todo", assignee: { display_name: "linus" } })).settled,
      true,
    );
    assert.equal(readRouteOutcome(opts, "T-1", () => {}, run({ status: "in_progress", assignee: null })).settled, true);
    const failed = readRouteOutcome(opts, "T-1", () => {}, () => ({ ok: false, error: "board down" }));
    assert.equal(failed.ok, false);
  });
});

describe("the taskctl boundary", () => {
  it("kills a taskctl that never answers instead of wedging the tick", () => {
    const dir = tempDir("tp-cli-timeout-");
    const cli = join(dir, "hang-cli.mjs");
    writeFileSync(cli, "setInterval(() => {}, 1000);\n");

    const started = Date.now();
    const result = runCli({ cli, cliTimeoutMs: 100 }, "alice", ["issue", "list"], {
      actorKind: "system",
    });

    assert.equal(result.ok, false);
    assert.match(result.error, /timed out/);
    assert.ok(Date.now() - started < 5_000, "the bound is the child's, not the test's");
  });

  it("reads a successful async taskctl call without blocking the event loop", async () => {
    const dir = tempDir("tp-cli-async-");
    const cli = join(dir, "async-cli.mjs");
    writeFileSync(
      cli,
      'process.stdout.write(JSON.stringify({ ok: true, data: { task: { status: "todo" } } }) + "\\n");\n',
    );
    const result = await runCliAsync({ cli }, "alice", ["issue", "get", "T-1"], {
      actorKind: "claude",
    });
    assert.equal(result.ok, true);
    assert.equal(result.data.task.status, "todo");
  });

  it("carries a refusal's code, details and hint on the async path", async () => {
    const dir = tempDir("tp-cli-async-refuse-");
    const cli = join(dir, "refuse-cli.mjs");
    writeFileSync(
      cli,
      [
        "process.stdout.write(JSON.stringify({",
        '  ok: false,',
        '  error: { code: "EXECUTION_ACTIVE", message: "not the holder",',
        '    details: { claimed_by: "someone-else" }, hint: { command: "issue get T-1" } },',
        '}) + "\\n");',
      ].join("\n"),
    );
    const result = await runCliAsync({ cli }, "alice", ["issue", "heartbeat", "T-1"], {
      actorKind: "claude",
    });
    assert.equal(result.ok, false);
    assert.equal(result.code, "EXECUTION_ACTIVE");
    assert.equal(result.error, "not the holder");
    assert.deepEqual(result.details, { claimed_by: "someone-else" });
    assert.deepEqual(result.hint, { command: "issue get T-1" });
  });

  it("kills an async taskctl at its own bound", async () => {
    const dir = tempDir("tp-cli-async-timeout-");
    const cli = join(dir, "hang-async-cli.mjs");
    writeFileSync(cli, "setInterval(() => {}, 1000);\n");
    const started = Date.now();
    const result = await runCliAsync({ cli }, "alice", ["issue", "list"], {
      actorKind: "claude",
      timeoutMs: 100,
    });
    assert.equal(result.ok, false);
    assert.match(result.error, /timed out/);
    assert.ok(Date.now() - started < 5_000, "the child's bound releases the caller");
  });

  it("reports non-JSON output as a failure, not a crash", async () => {
    const dir = tempDir("tp-cli-async-garbage-");
    const cli = join(dir, "garbage-cli.mjs");
    writeFileSync(cli, 'process.stdout.write("not json\\n"); process.stderr.write("board down\\n");\n');
    const result = await runCliAsync({ cli }, "alice", ["issue", "list"], { actorKind: "claude" });
    assert.equal(result.ok, false);
    assert.match(result.error, /board down/);
  });
});

describe("the continue lock", () => {
  it("is single-flight while its holder is alive", () => {
    const path = join(tempDir("tp-lock-"), "continue.state.json");
    const now = () => Date.now();
    const first = acquireContinueLock(path, { isAlive: () => true, now });
    assert.equal(first.acquired, true);
    const second = acquireContinueLock(path, { isAlive: () => true, now });
    assert.equal(second.acquired, false);
    assert.equal(second.reason, "running");
    releaseContinueLock(path);
  });

  it("reclaims a dead holder and a holder past its max age", () => {
    const path = join(tempDir("tp-lock-"), "continue.state.json");
    writeFileSync(path, JSON.stringify({ version: 1, pid: 2147483646, startedAt: new Date().toISOString() }));
    assert.equal(acquireContinueLock(path, { isAlive: () => false }).acquired, true);

    writeFileSync(
      path,
      JSON.stringify({ version: 1, pid: process.pid, startedAt: new Date(Date.now() - 3 * 60 * 60 * 1000).toISOString() }),
    );
    assert.equal(acquireContinueLock(path, { isAlive: () => true, now: () => Date.now(), maxAgeMs: 2 * 60 * 60 * 1000 }).acquired, true);
  });

  it("rewrites the child pid and releases cleanly", () => {
    const path = join(tempDir("tp-lock-"), "continue.state.json");
    acquireContinueLock(path, { isAlive: () => true });
    recordContinuePid(path, 4242, new Date().toISOString());
    assert.equal(loadContinueLock(path).pid, 4242);
    releaseContinueLock(path);
    assert.equal(loadContinueLock(path), null);
  });

  it("does not release a lock another process now owns", () => {
    const path = join(tempDir("tp-lock-"), "continue.state.json");
    writeFileSync(
      path,
      JSON.stringify({ version: 1, pid: 4242, token: "new-holder", startedAt: new Date().toISOString() }),
    );
    const result = releaseContinueLock(path);
    assert.equal(result.released, false, "a slow ex-holder must not delete the new holder's lock");
    assert.equal(result.foreign, true);
    assert.notEqual(loadContinueLock(path), null);
  });
});

describe("continue — the event path needs a live pool", () => {
  const opts = (dir) => ({
    agents: ["alice"],
    actorKind: "claude",
    home: dir,
    repo: dir,
    state: join(dir, "supervisor.state.json"),
    continueState: join(dir, "continue.state.json"),
    continueInterval: 600,
  });

  it("skips an event-triggered turn when no resident pool is live", async () => {
    const dir = tempDir("tp-require-pool-");
    const logs = [];
    let spawned = false;
    let notified = false;
    const code = await runContinue(opts(dir), {
      requirePool: true,
      poolStatus: () => ({ live: false, reason: "no session state" }),
      spawn: async () => {
        spawned = true;
        return { ok: true };
      },
      notify: () => {
        notified = true;
      },
      log: (line) => logs.push(line),
      now: () => 0,
    });
    assert.equal(code, 0);
    assert.equal(spawned, false, "no agent turn is started");
    assert.equal(notified, false, "the timer owns the no-resident alert");
    assert.equal(logs.some((line) => /event dispatch skipped/.test(line)), true);
    assert.equal(existsSync(join(dir, "continue.state.json")), false, "no lock is taken");
  });

  it("treats starting and unresponsive as a live pool — the shared verdict gates the tick", async () => {
    const dir = tempDir("tp-require-pool-live-");
    const stateFile = join(dir, "sessions.state.json");
    const cases = [
      // No heartbeat yet: the startup window is published before start().
      { phase: "starting", startStartedAt: new Date().toISOString(), heartbeatAt: null },
      // A blocked event loop: stale heartbeat, live pid.
      { phase: "running", heartbeatAt: new Date(Date.now() - 10 * 60_000).toISOString() },
    ];
    for (const fields of cases) {
      writeFileSync(
        stateFile,
        JSON.stringify({ version: 3, poolPid: process.pid, projects: {}, ...fields }),
      );
      const ran = [];
      let acquired = 0;
      const code = await runContinue(opts(dir), {
        requirePool: true,
        runPatrol: async () => ran.push("patrol"),
        runWorkflow: async () => ran.push("workflow"),
        runPoll: async () => ran.push("poll"),
        onAcquired: () => {
          acquired += 1;
        },
        log: () => {},
      });
      assert.equal(code, 0);
      assert.deepEqual(ran, ["patrol", "workflow", "poll"], `${fields.phase} is a live pool`);
      assert.equal(acquired, 1, `${fields.phase}: the tick lock is taken, and only one`);
    }

    // The same real state file with a dead pid is absent: no tick, no lock.
    writeFileSync(stateFile, JSON.stringify({ version: 3, poolPid: 2147483646, projects: {} }));
    const ran = [];
    let acquired = 0;
    const code = await runContinue(opts(dir), {
      requirePool: true,
      runPatrol: async () => ran.push("patrol"),
      runWorkflow: async () => ran.push("workflow"),
      runPoll: async () => ran.push("poll"),
      onAcquired: () => {
        acquired += 1;
      },
      log: () => {},
    });
    assert.equal(code, 0);
    assert.deepEqual(ran, [], "a gone pool buys no tick");
    assert.equal(acquired, 0);
  });

  it("still runs the timer turn with no pool (patrol + workflow only)", async () => {
    const dir = tempDir("tp-timer-pool-");
    const logs = [];
    const code = await runContinue(
      { ...opts(dir), dryRun: true },
      {
        poolStatus: () => ({ live: false, reason: "no session state" }),
        notify: () => {},
        log: (line) => logs.push(line),
        now: () => 0,
      },
    );
    assert.equal(code, 0);
    assert.equal(logs.some((line) => /would run patrol → workflow → poll/.test(line)), true);
    assert.equal(logs.some((line) => /event dispatch skipped/.test(line)), false);
  });
});

describe("ping and continue entries", () => {
  it("ping never reads the board", () => {
    const dir = tempDir("tp-entry-ping-");
    const { script, record } = sentinelCli(dir);
    const state = join(dir, "state.json");
    writeFileSync(state, JSON.stringify({ version: 1, running: { "T-1": { pid: 2147483646 } } }));

    const sup = spawnSync(
      process.execPath,
      [
        join(ROOT, "src", "orchestrator", "supervisor.mjs"),
        "--actor-kind", "claude", "--agent", "alice", "--ping-only", "--once",
        "--state", state, "--log", join(dir, "log"),
        "--cli", script,
      ],
      { encoding: "utf8", env: { ...process.env, TP_SENTINEL: record } },
    );
    assert.equal(sup.status, 0, sup.stderr);
    assert.deepEqual(calls(record), [], "ping must not call taskctl");
    assert.deepEqual(Object.keys(JSON.parse(readFileSync(state, "utf8")).running), [], "the dead pid is pruned");
  });

  it("logs board_unresponsive after three failed /health probes and keeps a streak on disk", () => {
    const dir = tempDir("tp-entry-ping-health-");
    const state = join(dir, "state.json");
    const log = join(dir, "log");
    writeFileSync(state, JSON.stringify({ version: 1, running: {} }));
    // A dead board: connection refused is immediate, so the 1 s probe bound is
    // not what this test spends time on.
    const env = mergeEnv(process.env, { HOME: dir, USERPROFILE: dir, TASKD_URL: "http://127.0.0.1:1" });
    const argv = [
      join(ROOT, "src", "orchestrator", "supervisor.mjs"),
      "--actor-kind", "claude", "--agent", "alice", "--ping-only", "--once",
      "--state", state, "--log", log,
    ];
    const ping = () => spawnSync(process.execPath, argv, { encoding: "utf8", env });

    for (let pass = 0; pass < 2; pass += 1) {
      assert.equal(ping().status, 0);
      assert.equal(readFileSync(log, "utf8").includes("event=board_unresponsive"), false);
    }
    assert.equal(ping().status, 0, "the third failed probe is the news");
    assert.match(readFileSync(log, "utf8"), /event=board_unresponsive/);

    const record = JSON.parse(readFileSync(join(dir, "board-health.json"), "utf8"));
    assert.equal(record.failures, 3);
    assert.equal(record.unresponsive, true);
    assert.equal(typeof record.lastFailureAt, "string");
  });

  it("tick dry-run prints the pass order and spawns nothing", () => {
    const dir = tempDir("tp-entry-continue-");
    const record = join(dir, "spawned");
    const bin = join(dir, "bin");
    const run = runSupervisor([
      "--continue-only", "--once",
      "--actor-kind", "claude", "--agent", "alice",
      "--repo", dir, "--state", join(dir, "state.json"),
      "--log", join(dir, "log"), "--continue-state", join(dir, "continue.state.json"),
      "--dry-run",
    ], { TP_FAKE_CLAUDE: record, PATH: prependPath(bin) });
    assert.equal(run.status, 0, run.stderr);
    assert.match(run.stderr, /tick: would run patrol → workflow → poll on claude/);
    assert.equal(existsSync(record), false, "dry-run spawns no agent");
    assert.equal(existsSync(join(dir, "continue.state.json")), false, "dry-run takes no lock");
  });
});

// ---------------------------------------------------------------------------
// The deterministic entries against a sentinel CLI
// ---------------------------------------------------------------------------

describe("deterministic entries (dry-run, sentinel CLI)", () => {
  function runWithSentinel(pass, extra = [], { livePool = false } = {}) {
    const dir = tempDir(`tp-entry-${pass}-`);
    if (livePool) writeLivePool(dir);
    // The scan set is the discovered Worker role. Scope it to this temp home so a
    // developer's installed role skills cannot answer for the test.
    const home = join(dir, "home");
    seedRole(home, "claude", "worker", "Worker");
    const { script, record } = sentinelCli(dir);
    const run = runEntry("passes.mjs", [
      "--actor-kind", "claude", "--agent", "alice", "--dry-run",
      "--home", home,
      "--cli", script, "--repo", dir,
      "--state", join(dir, "state.json"), "--log", join(dir, "log"),
      // Keep a developer's installed per-kind config out of the test's scan set.
      "--config", join(dir, ".env.claude"),
      ...extra,
    ], { TP_SENTINEL: record, MEERKAT_TASKPANEL_CONFIG_DIR: dir }, pass);
    return { run, record, dir };
  }

  it("poll scans candidates and writes nothing while the pool is resident", () => {
    const { run, record } = runWithSentinel("poll", [], { livePool: true });
    assert.equal(run.status, 0, run.stderr);
    const args = calls(record);
    assert.ok(args.length > 0, "poll must scan");
    assert.equal(
      args.some((call) => call.includes("project") && call[call.indexOf("project") + 1] === "list"),
      false,
      "no project override read: discovered roles are the routing",
    );
    const candidateCall = args.find((call) => call.includes("candidates"));
    assert.ok(candidateCall, "the scan is `issue candidates`");
    assert.equal(candidateCall[candidateCall.indexOf("candidates") - 1], "issue");
    assert.equal(existsSync(join(dirname(record), "state.json")), false, "dry-run writes no registry");
  });

  it("poll never touches a candidate whose project is not in this host's projects.json", () => {
    const dir = tempDir("tp-poll-foreign-project-");
    const app = join(dir, "app");
    mkdirSync(app, { recursive: true });
    // P is this host's; Q belongs to another machine sharing the board.
    writeFileSync(
      join(dir, "projects.json"),
      JSON.stringify({ projects: [{ project: "P", local_path: app }] }),
    );
    writeLivePool(dir);
    const home = join(dir, "home");
    seedRole(home, "claude", "worker", "Worker");
    const record = join(dir, "calls.jsonl");
    const script = join(dir, "foreign-cli.mjs");
    writeFileSync(
      script,
      [
        'import { appendFileSync } from "node:fs";',
        "const argv = process.argv.slice(2);",
        "appendFileSync(process.env.TP_SENTINEL, `${JSON.stringify(argv)}\\n`);",
        "let data = { candidates: [], tasks: [], actions: [], comments: [], reports: [], workflow: { alerts: [], actions: [], changes: [], summary: {} } };",
        "if (argv.includes('candidates')) {",
        "  data = { candidates: [",
        "    { identifier: 'T-1', project: 'P', agent: 'Worker', reason: 'ready' },",
        "    { identifier: 'X-9', project: 'Q', agent: 'Worker', reason: 'ready' },",
        "  ] };",
        "}",
        'process.stdout.write(`${JSON.stringify({ ok: true, data })}\\n`);',
      ].join("\n"),
    );

    const run = runEntry(
      "passes.mjs",
      [
        "--actor-kind", "claude", "--agent", "alice",
        "--home", home,
        "--cli", script, "--repo", dir,
        "--state", join(dir, "state.json"), "--log", join(dir, "log"),
        "--config", join(dir, ".env.claude"),
      ],
      { TP_SENTINEL: record, MEERKAT_TASKPANEL_CONFIG_DIR: dir },
      "poll",
    );
    assert.equal(run.status, 0, run.stderr);

    const logText = readFileSync(join(dir, "log"), "utf8");
    assert.match(logText, /skip 1 candidate\(s\) not mapped on this host: X-9 \(Q\)/);
    // T-1 still reaches the claim path (here admission defers it: the sentinel
    // offers no board to open the brief watch), so the filter is not "skip all".
    assert.match(logText, /defer T-1|enqueued T-1/);
    assert.doesNotMatch(logText, /defer X-9/);

    const touched = calls(record).filter((argv) => argv.some((arg) => String(arg).includes("X-9")));
    assert.deepEqual(touched, [], "no claim, comment, move or assign ever names the foreign card");

    const { cards } = readDeferralLedger(dir).value;
    assert.equal("X-9" in cards, false, "the remote card never enters the deferral streak");
  });

  it("scans the public pool as the discovered Worker role, not as the writer identity", () => {
    // meerkat-setup may never have run, so no scan-set key exists — none is needed:
    // the Worker role skill is what owns the public pool. The writer identity
    // (`pollbot`, from USER) must not become claimable by accident.
    const dir = tempDir("tp-entry-poll-worker-");
    writeLivePool(dir);
    const home = join(dir, "home");
    const roleDir = join(home, ".claude", "skills", "worker");
    mkdirSync(roleDir, { recursive: true });
    writeFileSync(join(roleDir, "SKILL.md"), "---\nname: worker\n---\n");
    writeFileSync(
      join(roleDir, "role.json"),
      JSON.stringify({ schema: "meerkat-role", id: "worker", agent: "Worker", lanes: ["worker"] }),
    );
    const { script, record } = sentinelCli(dir);
    // The child inherits this process's env; empty values stand in for absent
    // ones, and the parser treats "" exactly like missing.
    const run = runEntry(
      "passes.mjs",
      [
        "--actor-kind", "claude", "--dry-run",
        "--home", home,
        "--cli", script, "--repo", dir,
        "--state", join(dir, "state.json"), "--log", join(dir, "log"),
      ],
      {
        TP_SENTINEL: record,
        TASKCTL_AGENT: "",
        USER: "pollbot",
        LOGNAME: "",
      },
      "poll",
    );
    assert.equal(run.status, 0, run.stderr);
    const candidateCall = calls(record).find((call) => call.includes("candidates"));
    assert.ok(candidateCall, "the discovered Worker role must still scan");
    assert.deepEqual(candidateCall.slice(candidateCall.indexOf("issue")), [
      "issue",
      "candidates",
      "--assignee",
      "Worker",
      "--include-unassigned",
      "--stale",
    ]);
  });

  it("scans nothing when no role skill is installed, even with a writer identity", () => {
    // `--agent pollbot` is the loop's *writer* identity. Without a discovered
    // role it is not a claim identity: scanning for it would make an arbitrary
    // name silently claimable.
    const dir = tempDir("tp-entry-poll-noskill-");
    writeLivePool(dir);
    const home = join(dir, "home");
    mkdirSync(home, { recursive: true });
    const { script, record } = sentinelCli(dir);
    const run = runEntry(
      "passes.mjs",
      [
        "--actor-kind", "claude", "--dry-run", "--agent", "pollbot",
        "--home", home,
        "--cli", script, "--repo", dir,
        "--state", join(dir, "state.json"), "--log", join(dir, "log"),
        // Pin the config root: a developer's installed `.env.<kind>` (with a
        // reviewer) must not become part of this test's scan set.
        "--config", join(dir, ".env.claude"),
      ],
      { TP_SENTINEL: record, MEERKAT_TASKPANEL_CONFIG_DIR: dir },
      "poll",
    );
    assert.equal(run.status, 0, run.stderr);
    assert.equal(
      calls(record).some((call) => call.includes("candidates")),
      false,
      "the writer identity alone is never a scan identity",
    );
  });

  it("poll claims nothing at all without a resident pool", () => {
    const { run, record, dir } = runWithSentinel("poll");
    assert.equal(run.status, 0, run.stderr);
    assert.match(run.stderr, /no resident session pool/);
    const args = calls(record);
    assert.equal(
      args.some((call) => call.includes("candidates")),
      false,
      "no scan, so no card can be claimed",
    );
    assert.equal(existsSync(join(dir, QUEUE_FILES.cards)), false);
  });

  it("poll enqueues an unanswered question without claiming the card", () => {
    const dir = tempDir("tp-question-lane-");
    const app = join(dir, "app");
    mkdirSync(app, { recursive: true });
    const projectsJson = join(dir, "projects.json");
    writeFileSync(projectsJson, JSON.stringify({ projects: [{ project: "P", local_path: app }] }));
    writeLivePool(dir, { version: 2, capabilities: ["question-lane"] });
    const record = join(dir, "calls.jsonl");
    const script = join(dir, "question-cli.mjs");
    writeFileSync(
      script,
      [
        'import { appendFileSync } from "node:fs";',
        "const argv = process.argv.slice(2);",
        "appendFileSync(process.env.TP_SENTINEL, `${JSON.stringify(argv)}\\n`);",
        "const at = argv.findIndex((a) => a === 'issue' || a === 'comment');",
        "const args = at === -1 ? [] : argv.slice(at);",
        "const status = args.includes('--status') ? args[args.indexOf('--status') + 1] : null;",
        "let data = { candidates: [], tasks: [], actions: [], comments: [], reports: [], workflow: { alerts: [], actions: [], changes: [], summary: {} } };",
        "if (args[0] === 'issue' && status === 'in_progress') {",
        "  data = { tasks: [{ identifier: 'T-1', project_id: 'P', kind: 'task', status: 'in_progress', assignee: { display_name: 'alice' } }] };",
        "} else if (args[0] === 'issue' && args.includes('candidates')) {",
        "  data = { candidates: [{ identifier: 'T-1', project: 'P', agent: 'alice', reason: 'stale_same' }] };",
        "} else if (args[0] === 'comment') {",
        "  data = { comments: [{ id: 'c-1', kind: 'question', author_kind: 'agent', body: 'Which option?', created_at: '2026-01-01T00:00:00Z' }] };",
        "}",
        'process.stdout.write(`${JSON.stringify({ ok: true, data })}\\n`);',
      ].join("\n"),
    );
    const run = runEntry(
      "passes.mjs",
      [
        "--actor-kind", "claude", "--agent", "alice",
        "--cli", script, "--repo", dir,
        "--state", join(dir, "state.json"), "--log", join(dir, "log"),
      ],
      { TP_SENTINEL: record, MEERKAT_TASKPANEL_CONFIG_DIR: dir },
      "poll",
    );
    assert.equal(run.status, 0, run.stderr);

    const [row] = readCards(dir).value.cards;
    assert.equal(row.queue_kind, "question");
    assert.equal("kind" in row, false, "the queue row never carries a board card kind");
    assert.equal(row.card, "T-1");
    assert.equal(row.target_dir, app);
    assert.equal(row.question_id, "c-1");
    assert.equal(row.question, "Which option?");
    const argv = calls(record);
    assert.equal(
      argv.some((call) => call.includes("claim")),
      false,
      "the question lane never claims a card",
    );
  });

  it("poll enqueues a pending intake request for the decision lane, without a card", () => {
    const dir = tempDir("tp-intake-lane-");
    const app = join(dir, "app");
    mkdirSync(app, { recursive: true });
    writeFileSync(join(dir, "projects.json"), JSON.stringify({ projects: [{ project: "P", local_path: app }] }));
    // The baseline is an older pool: it lacks the intake lane, so the request
    // must stay unqueued rather than be handed to a lane that cannot read it.
    writeLivePool(dir, { version: 3, capabilities: ["question-lane"] });
    const record = join(dir, "calls.jsonl");
    const script = join(dir, "intake-cli.mjs");
    writeFileSync(
      script,
      [
        'import { appendFileSync } from "node:fs";',
        "const argv = process.argv.slice(2);",
        "appendFileSync(process.env.TP_SENTINEL, `${JSON.stringify(argv)}\\n`);",
        "let data = { candidates: [], tasks: [], actions: [], comments: [], reports: [], workflow: { alerts: [], actions: [], changes: [], summary: {} } };",
        "const at = argv.indexOf('intake');",
        "if (at !== -1 && argv[at + 1] === 'list') {",
        "  data = { requests: [{ id: 'r-1', project_id: 'P', text: 'Fix the blank paint', created_by: 'Terry', created_at: '2026-11-11T00:00:00Z' }] };",
        "}",
        'process.stdout.write(`${JSON.stringify({ ok: true, data })}\\n`);',
      ].join("\n"),
    );
    const argv = [
      "--actor-kind", "claude", "--agent", "alice",
      "--cli", script, "--repo", dir,
      "--state", join(dir, "state.json"), "--log", join(dir, "log"),
    ];
    const env = { TP_SENTINEL: record, MEERKAT_TASKPANEL_CONFIG_DIR: dir };

    const oldPool = runEntry("passes.mjs", argv, env, "poll");
    assert.equal(oldPool.status, 0, oldPool.stderr);
    assert.equal(
      readCards(dir).value.cards.filter((row) => row.id === "intake:r-1").length,
      0,
      "a pool without intake-lane is not handed the request",
    );

    writeLivePool(dir, { version: 3, capabilities: ["question-lane", "intake-lane"] });
    const run = runEntry("passes.mjs", argv, env, "poll");
    assert.equal(run.status, 0, run.stderr);

    const rows = readCards(dir).value.cards.filter((row) => row.id === "intake:r-1");
    assert.equal(rows.length, 1);
    const [row] = rows;
    assert.equal(row.queue_kind, "question");
    assert.equal(row.role, "intake");
    assert.equal(row.card, null);
    assert.equal(row.intake, true);
    assert.equal(row.request_id, "r-1");
    assert.equal(row.request_text, "Fix the blank paint");
    assert.equal(row.requested_by, "Terry");
    assert.equal(row.target_dir, app);
    assert.equal(
      calls(record).some((call) => call.includes("claim")),
      false,
      "the intake lane never claims a card",
    );
  });

  it("caps the director's route lane at two dispatches per unowned card", () => {
    const dir = tempDir("tp-route-cap-");
    const app = join(dir, "app");
    mkdirSync(app, { recursive: true });
    writeFileSync(join(dir, "projects.json"), JSON.stringify({ projects: [{ project: "P", local_path: app }] }));
    writeLivePool(dir, { version: 2, capabilities: ["question-lane"] });
    const record = join(dir, "calls.jsonl");
    const script = join(dir, "route-cli.mjs");
    writeFileSync(
      script,
      [
        'import { appendFileSync } from "node:fs";',
        "const argv = process.argv.slice(2);",
        "appendFileSync(process.env.TP_SENTINEL, `${JSON.stringify(argv)}\\n`);",
        "const status = argv.includes('--status') ? argv[argv.indexOf('--status') + 1] : null;",
        "let data = { candidates: [], tasks: [], actions: [], comments: [], reports: [], workflow: { alerts: [], actions: [], changes: [], summary: {} } };",
        "if (argv.includes('list') && status === 'todo') {",
        "  data = { tasks: [{ identifier: 'T-9', project_id: 'P', kind: 'task', status: 'todo', assignee: null, updated_at: '2020-01-01T00:00:00Z' }] };",
        "}",
        'process.stdout.write(`${JSON.stringify({ ok: true, data })}\\n`);',
      ].join("\n"),
    );
    const args = [
      "--actor-kind", "claude", "--agent", "alice",
      "--cli", script, "--repo", dir,
      "--state", join(dir, "state.json"), "--log", join(dir, "log"),
    ];
    const env = { TP_SENTINEL: record, MEERKAT_TASKPANEL_CONFIG_DIR: dir };
    const poll = () => {
      const run = runEntry("passes.mjs", args, env, "poll");
      assert.equal(run.status, 0, run.stderr);
    };
    const routeRows = () => readCards(dir).value.cards.filter((row) => row.id === "route:T-9");
    const finishRows = () => {
      const file = join(dir, "cards.queue.json");
      const value = JSON.parse(readFileSync(file, "utf8"));
      for (const row of value.cards) {
        if (row.id !== "route:T-9" || row.status === "done") continue;
        row.status = "done";
        row.completedAt = new Date().toISOString();
      }
      writeFileSync(file, JSON.stringify(value), "utf8");
    };

    poll();
    assert.equal(routeRows().length, 1, "the first window routes the card");
    assert.equal(routeRows()[0].status, "pending");
    assert.equal(questionDispatches(dir, "route:T-9"), 1);
    finishRows();
    poll();
    assert.equal(routeRows().length, 1, "the second window replaces the terminal row in place (TP-0806)");
    assert.equal(routeRows()[0].status, "pending", "the second window dispatches once more");
    assert.equal(questionDispatches(dir, "route:T-9"), 2);
    finishRows();
    poll();
    assert.equal(routeRows().length, 1, "the third window is capped");
    assert.equal(questionDispatches(dir, "route:T-9"), 2);
    assert.equal(routeRows().some((row) => row.status === "pending"), false);
  });

  it("enqueues one triage row for an accepted card's required handoff", () => {
    const dir = tempDir("tp-triage-lane-");
    const app = join(dir, "app");
    mkdirSync(app, { recursive: true });
    writeFileSync(join(dir, "projects.json"), JSON.stringify({ projects: [{ project: "P", local_path: app }] }));
    writeLivePool(dir, { version: 2, capabilities: ["question-lane"] });
    const record = join(dir, "calls.jsonl");
    const script = join(dir, "triage-cli.mjs");
    writeFileSync(
      script,
      [
        'import { appendFileSync } from "node:fs";',
        "const argv = process.argv.slice(2);",
        "appendFileSync(process.env.TP_SENTINEL, `${JSON.stringify(argv)}\\n`);",
        "const status = argv.includes('--status') ? argv[argv.indexOf('--status') + 1] : null;",
        "let data = { candidates: [], tasks: [], actions: [], comments: [], reports: [], workflow: { alerts: [], actions: [], changes: [], summary: {} } };",
        "if (argv.includes('list') && status === 'done') {",
        "  data = { tasks: [{ identifier: 'T-7', project_id: 'P', kind: 'task', status: 'done', title: 'design', delivery_round: 2, status_changed_at: new Date().toISOString(), meta: { stage_handoff: 'required' } }] };",
        "}",
        'process.stdout.write(`${JSON.stringify({ ok: true, data })}\\n`);',
      ].join("\n"),
    );
    const args = [
      "--actor-kind", "claude", "--agent", "alice",
      "--cli", script, "--repo", dir,
      "--state", join(dir, "state.json"), "--log", join(dir, "log"),
    ];
    const env = { TP_SENTINEL: record, MEERKAT_TASKPANEL_CONFIG_DIR: dir };
    const poll = () => {
      const run = runEntry("passes.mjs", args, env, "poll");
      assert.equal(run.status, 0, run.stderr);
    };
    const rows = () => readCards(dir).value.cards.filter((row) => row.id === "triage:T-7:r2");

    poll();
    const [row] = rows();
    assert.equal(rows().length, 1, "the accepted handoff is offered once");
    assert.equal(row.queue_kind, "question");
    assert.equal(row.role, "triage");
    assert.equal(row.triage, true);
    assert.equal(row.card, "T-7");
    assert.equal(row.agent, "alice");
    assert.equal(row.target_dir, app);
    assert.equal(row.round, 2);

    poll();
    assert.equal(rows().length, 1, "a second poll coalesces the same triage row");
  });

  it("does not offer a card whose worker session is still running", () => {
    const dir = tempDir("tp-poll-running-worker-");
    const app = join(dir, "app");
    mkdirSync(app, { recursive: true });
    writeFileSync(join(dir, "projects.json"), JSON.stringify({ projects: [{ project: "P", local_path: app }] }));
    writeLivePool(dir, {
      version: 2,
      capabilities: ["question-lane"],
      projects: { "worker:T-1:r1": { status: "running", sessionId: "sid-1" } },
    });
    // Same isolation as the closed-record case: the scan set is the discovered
    // Worker role, never whatever the host happens to have installed.
    const home = join(dir, "home");
    seedRole(home, "claude", "worker", "Worker");
    const record = join(dir, "calls.jsonl");
    const script = join(dir, "running-cli.mjs");
    writeFileSync(
      script,
      [
        'import { appendFileSync } from "node:fs";',
        "const argv = process.argv.slice(2);",
        "appendFileSync(process.env.TP_SENTINEL, `${JSON.stringify(argv)}\\n`);",
        "let data = { candidates: [], tasks: [], actions: [], comments: [], reports: [], workflow: { alerts: [], actions: [], changes: [], summary: {} } };",
        "if (argv.includes('candidates')) {",
        "  data = { candidates: [{ identifier: 'T-1', project: 'P', agent: 'alice', assignee: 'alice', assignee_kind: 'agent', status: 'in_progress', reason: 'stale_same' }] };",
        "}",
        'process.stdout.write(`${JSON.stringify({ ok: true, data })}\\n`);',
      ].join("\n"),
    );
    const run = runEntry(
      "passes.mjs",
      [
        "--actor-kind", "claude", "--agent", "alice",
        "--home", home,
        "--cli", script, "--repo", dir,
        "--state", join(dir, "state.json"), "--log", join(dir, "log"),
        "--config", join(dir, ".env.claude"),
      ],
      { TP_SENTINEL: record, MEERKAT_TASKPANEL_CONFIG_DIR: dir },
      "poll",
    );
    assert.equal(run.status, 0, run.stderr);
    assert.equal(
      calls(record).some((call) => call.includes("claim")),
      false,
      "a running worker's card is not re-claimed under it",
    );
  });

  it("offers a card whose worker record was closed while it still says running", () => {
    const dir = tempDir("tp-poll-closed-worker-");
    const app = join(dir, "app");
    mkdirSync(app, { recursive: true });
    writeFileSync(join(dir, "projects.json"), JSON.stringify({ projects: [{ project: "P", local_path: app }] }));
    // Older pools stamped `closedAt` without resetting the mid-turn `running`
    // status. A closed conversation is not running, so the stale re-claim must
    // see the card.
    writeLivePool(dir, {
      version: 2,
      capabilities: ["question-lane"],
      projects: {
        "worker:T-1:r1": {
          status: "running",
          sessionId: "sid-1",
          closedAt: "2026-01-01T00:00:00.000Z",
        },
      },
    });
    // The scan set is the discovered Worker role: seed a temp home so a
    // developer's installed skills cannot answer for the test, and the
    // container's empty home cannot make the poll scan nothing.
    const home = join(dir, "home");
    seedRole(home, "claude", "worker", "Worker");
    const record = join(dir, "calls.jsonl");
    const script = join(dir, "closed-cli.mjs");
    writeFileSync(
      script,
      [
        'import { appendFileSync } from "node:fs";',
        "const argv = process.argv.slice(2);",
        "appendFileSync(process.env.TP_SENTINEL, `${JSON.stringify(argv)}\\n`);",
        "let data = { candidates: [], tasks: [], actions: [], comments: [], reports: [], workflow: { alerts: [], actions: [], changes: [], summary: {} } };",
        "if (argv.includes('candidates')) {",
        "  data = { candidates: [{ identifier: 'T-1', project: 'P', agent: 'alice', assignee: 'alice', assignee_kind: 'agent', status: 'in_progress', reason: 'stale_same' }] };",
        "}",
        'process.stdout.write(`${JSON.stringify({ ok: true, data })}\\n`);',
      ].join("\n"),
    );
    const run = runEntry(
      "passes.mjs",
      [
        "--actor-kind", "claude", "--agent", "alice",
        "--home", home,
        "--cli", script, "--repo", dir, "--workspace", "shared",
        "--state", join(dir, "state.json"), "--log", join(dir, "log"),
        // Keep a developer's installed per-kind config out of the scan set.
        "--config", join(dir, ".env.claude"),
      ],
      { TP_SENTINEL: record, MEERKAT_TASKPANEL_CONFIG_DIR: dir },
      "poll",
    );
    assert.equal(run.status, 0, run.stderr);
    // The card reaches the claim path: either it is claimed, or admission
    // defers it. Before the fix it was filtered out and never offered at all.
    const offered =
      calls(record).some((call) => call.includes("claim")) ||
      /defer T-1/.test(readFileSync(join(dir, "log"), "utf8"));
    assert.ok(
      offered,
      "a closed worker record does not keep the card out of the stale re-claim",
    );
  });

  it("scans every discovered worker-lane role", () => {
    const dir = tempDir("tp-scan-roles-");
    const home = join(dir, "home");
    const roleDir = join(home, ".codex", "skills", "turing");
    mkdirSync(roleDir, { recursive: true });
    writeFileSync(join(roleDir, "SKILL.md"), "---\nname: turing\n---\n");
    writeFileSync(
      join(roleDir, "role.json"),
      JSON.stringify({ schema: "meerkat-role", id: "turing", agent: "Turing", lanes: ["worker"] }),
    );
    writeLivePool(dir);
    const { script, record } = sentinelCli(dir);
    const run = runEntry(
      "passes.mjs",
      [
        "--actor-kind", "claude", "--agent", "Worker",
        "--home", home, "--cli", script, "--repo", dir,
        "--state", join(dir, "state.json"), "--log", join(dir, "log"),
        "--config", join(dir, ".env.claude"),
      ],
      { TP_SENTINEL: record, MEERKAT_TASKPANEL_CONFIG_DIR: dir },
      "poll",
    );
    assert.equal(run.status, 0, run.stderr);
    assert.ok(
      calls(record).some((call) => call.includes("candidates") && call.includes("Turing")),
      "a discovered role is scanned without any hand-kept list",
    );
  });

  it("does not claim a card whose role has no available carrying kind", () => {
    const dir = tempDir("tp-role-unavailable-");
    const home = join(dir, "home");
    const roleDir = join(home, ".codex", "skills", "turing");
    mkdirSync(roleDir, { recursive: true });
    writeFileSync(join(roleDir, "SKILL.md"), "---\nname: turing\n---\n");
    writeFileSync(
      join(roleDir, "role.json"),
      JSON.stringify({ schema: "meerkat-role", id: "turing", agent: "Turing", lanes: ["worker"] }),
    );
    writeLivePool(dir);
    const record = join(dir, "calls.jsonl");
    const script = join(dir, "candidate-cli.mjs");
    writeFileSync(
      script,
      [
        'import { appendFileSync } from "node:fs";',
        "const argv = process.argv.slice(2);",
        "appendFileSync(process.env.TP_SENTINEL, `${JSON.stringify(argv)}\\n`);",
        "const assignee = argv.includes('--assignee') ? argv[argv.indexOf('--assignee') + 1] : null;",
        "const candidates = assignee === 'Turing'",
        "  ? [{ identifier: 'T-1', agent: 'Turing', status: 'todo', project_id: 'P', version: 1 }]",
        "  : [];",
        'process.stdout.write(`${JSON.stringify({ ok: true, data: { candidates, tasks: [], actions: [], comments: [], reports: [], workflow: { alerts: [], actions: [], changes: [], summary: {} } } })}\\n`);',
      ].join("\n"),
    );
    // An empty PATH proves neither loop CLI can start; the role is installed on
    // codex only, so the poll must not claim it.
    const bin = join(dir, "empty-bin");
    mkdirSync(bin, { recursive: true });
    const run = runEntry(
      "passes.mjs",
      [
        "--actor-kind", "claude", "--agent", "alice",
        "--home", home, "--cli", script, "--repo", dir,
        "--state", join(dir, "state.json"), "--log", join(dir, "log"),
        "--config", join(dir, ".env.claude"),
      ],
      { TP_SENTINEL: record, MEERKAT_TASKPANEL_CONFIG_DIR: dir, PATH: bin },
      "poll",
    );
    assert.equal(run.status, 0, run.stderr);
    assert.equal(
      calls(record).some((call) => call.includes("claim")),
      false,
      "the card stays todo instead of being claimed and refused at dispatch",
    );
    assert.match(run.stdout + run.stderr, /no available kind|defer T-1/);
  });

  it("reassigns a stale card to Worker under the orchestrator's identity, and comments why (ADR 0015)", () => {
    const dir = tempDir("tp-worker-fallback-");
    const record = join(dir, "calls.jsonl");
    const script = join(dir, "fallback-cli.mjs");
    writeFileSync(
      script,
      [
        'import { appendFileSync, readSync } from "node:fs";',
        "const argv = process.argv.slice(2);",
        // The audit comment's body rides stdin (`--file -`), so both are logged.
        "const chunks = [];",
        "for (;;) {",
        "  const buf = Buffer.alloc(65536);",
        "  let n = 0;",
        "  try { n = readSync(0, buf); } catch { break; }",
        "  if (n <= 0) break;",
        "  chunks.push(buf.subarray(0, n));",
        "}",
        'const input = Buffer.concat(chunks).toString("utf8");',
        "appendFileSync(process.env.TP_SENTINEL, `${JSON.stringify({ argv, input })}\\n`);",
        "const at = argv.indexOf('assign');",
        "let data = { candidates: [], tasks: [], actions: [], comments: [] };",
        "if (at !== -1) data = { task: { identifier: 'T-1', version: 4 } };",
        'process.stdout.write(`${JSON.stringify({ ok: true, data })}\\n`);',
      ].join("\n"),
      "utf8",
    );
    // Node itself parses `--env-file`, so the file must exist (the loop always
    // points at a real per-kind config).
    const envFile = join(dir, ".env.codex");
    writeFileSync(envFile, "");
    const result = reassignCard(
      { cli: script, actorKind: "codex", envFile, cliEnv: { TP_SENTINEL: record } },
      () => {},
      "T-1",
      "Worker",
      { reason: "stale reclaim: assignee Ghost is not installed; reassigned to Worker.", ifVersion: 3 },
    );
    assert.equal(result.ok, true, JSON.stringify(result));
    assert.equal(result.version, 4, "the post-assign version is handed to the claim");

    const all = calls(record);
    const assign = all.find((call) => call.argv.includes("assign"));
    assert.ok(assign, "the route is rewritten first");
    assert.equal(assign.argv[assign.argv.indexOf("--assignee") + 1], "Worker");
    assert.equal(assign.argv[assign.argv.indexOf("--if-version") + 1], "3", "the scan's version guards the reassignment");
    assert.equal(assign.argv[assign.argv.indexOf("--agent") + 1], "Board");
    assert.equal(assign.argv[assign.argv.indexOf("--actor-kind") + 1], "system");

    const comment = all.find((call) => call.argv.includes("comment") && call.argv.includes("add"));
    assert.ok(comment, "the fallback is auditable");
    assert.equal(comment.argv[comment.argv.indexOf("--kind") + 1], "change");
    assert.equal(comment.argv[comment.argv.indexOf("--file") + 1], "-", "the body rides stdin");
    assert.match(comment.input, /Ghost/);
    assert.match(comment.input, /not installed/);
    assert.equal(comment.argv[comment.argv.indexOf("--agent") + 1], "Board");
  });

  it("claims a stale patrol card as the planned assignee, never the holder", () => {
    const dir = tempDir("tp-patrol-claim-");
    const record = join(dir, "calls.jsonl");
    const script = join(dir, "claim-cli.mjs");
    writeFileSync(
      script,
      [
        'import { appendFileSync } from "node:fs";',
        "const argv = process.argv.slice(2);",
        "appendFileSync(process.env.TP_SENTINEL, `${JSON.stringify(argv)}\\n`);",
        'process.stdout.write(`${JSON.stringify({ ok: true, data: {} })}\\n`);',
      ].join("\n"),
      "utf8",
    );
    const result = claimPatrolCard(
      { cli: script, actorKind: "claude", cliEnv: { TP_SENTINEL: record } },
      () => {},
      "T-1",
      { kind: "claim", agent: "Linus" },
      { ifVersion: 3 },
    );
    assert.equal(result.ok, true, JSON.stringify(result));
    const all = calls(record);
    assert.equal(all.length, 1, "a plain claim is one board call");
    const claim = all[0];
    assert.equal(claim[claim.indexOf("--agent") + 1], "Linus", "the assignee's role claims, not the holder");
    assert.equal(claim.includes("--if-version"), false, "no reassignment, so no version guard");
  });

  it("claims a stale patrol card with the resolved target actorKind instead of opts.actorKind (ADR 0052)", () => {
    const dir = tempDir("tp-patrol-claim-kind-");
    const record = join(dir, "calls.jsonl");
    const script = join(dir, "claim-cli.mjs");
    writeFileSync(
      script,
      [
        'import { appendFileSync } from "node:fs";',
        "const argv = process.argv.slice(2);",
        "appendFileSync(process.env.TP_SENTINEL, `${JSON.stringify(argv)}\\n`);",
        'process.stdout.write(`${JSON.stringify({ ok: true, data: {} })}\\n`);',
      ].join("\n"),
      "utf8",
    );
    const result = claimPatrolCard(
      { cli: script, actorKind: "claude", cliEnv: { TP_SENTINEL: record } },
      () => {},
      "T-1",
      { kind: "claim", agent: "Linus" },
      { ifVersion: 3, actorKind: "codex" },
    );
    assert.equal(result.ok, true, JSON.stringify(result));
    const claim = calls(record)[0];
    assert.equal(claim[claim.indexOf("--agent") + 1], "Linus");
    assert.equal(claim[claim.indexOf("--actor-kind") + 1], "codex", "uses target actorKind, not supervisor primary");
  });

  it("poll claims with the role's target actorKind when the role runs on a non-primary or fallback platform (ADR 0052)", async () => {
    const dir = tempDir("tp-poll-target-kind-");
    const app = join(dir, "app");
    mkdirSync(app, { recursive: true });
    writeFileSync(join(dir, "projects.json"), JSON.stringify({ projects: [{ project: "P", local_path: app }] }));
    writeLivePool(dir, { version: 2, capabilities: [] });
    const home = join(dir, "home");
    // Supervisor primary is claude, but Turing is installed on both claude and codex
    // while only codex is available (fallback), and Linus is installed only on codex.
    seedRole(home, "claude", "turing", "Turing");
    seedRole(home, "codex", "turing", "Turing");
    const record = join(dir, "calls.jsonl");
    const script = join(dir, "poll-kind-cli.mjs");
    writeFileSync(
      script,
      [
        'import { appendFileSync } from "node:fs";',
        "const argv = process.argv.slice(2);",
        "appendFileSync(process.env.TP_SENTINEL, `${JSON.stringify(argv)}\\n`);",
        "let data = { candidates: [], tasks: [], actions: [], comments: [], reports: [], workflow: { alerts: [], actions: [], changes: [], summary: {} } };",
        "if (argv.includes('candidates')) {",
        "  data = { candidates: [{ identifier: 'T-7', id: 'uuid-7', project: 'P', assignee: 'Turing', assignee_kind: 'agent', status: 'todo', reason: 'ready', version: 1, delivery_round: 1 }] };",
        "} else if (argv.includes('export') && argv.includes('watch')) {",
        "  data = { running: true, owned: false, cards: [] };",
        "}",
        'process.stdout.write(`${JSON.stringify({ ok: true, data })}\\n`);',
      ].join("\n"),
      "utf8",
    );
    const code = await runPollOnce({
      actorKind: "claude",
      agents: ["Turing"],
      home,
      cli: script,
      repo: dir,
      workspace: "shared",
      projectsJson: join(dir, "projects.json"),
      state: join(dir, "state.json"),
      log: join(dir, "log"),
      config: join(dir, ".env.claude"),
      cliEnv: { TP_SENTINEL: record },
      kindAvailable: (kind) => kind === "codex",
      watchCards: async () => ({ ok: true, running: true, owned: false, cards: [] }),
      dryRun: false,
    });
    assert.equal(code, 0);
    const claimCall = calls(record).find((argv) => argv.includes("issue") && argv.includes("claim"));
    assert.ok(claimCall, `expected an issue claim call; got ${JSON.stringify(calls(record))}`);
    assert.equal(claimCall[claimCall.indexOf("--agent") + 1], "Turing");
    assert.equal(
      claimCall[claimCall.indexOf("--actor-kind") + 1],
      "codex",
      "poll must claim with the fallback target actorKind, not supervisor primary claude",
    );
    const queue = JSON.parse(readFileSync(join(dir, "cards.queue.json"), "utf8"));
    assert.equal(queue.cards[0].actor_kind, "codex", "queued handoff matches the claimed platform");
  });

  it("patrol claims with the role's target actorKind when recovering a stale card on a non-primary platform (ADR 0052)", async () => {
    const dir = tempDir("tp-patrol-target-kind-");
    const app = join(dir, "app");
    mkdirSync(app, { recursive: true });
    writeFileSync(join(dir, "projects.json"), JSON.stringify({ projects: [{ project: "P", local_path: app }] }));
    writeLivePool(dir, { version: 2, capabilities: [] });
    const home = join(dir, "home");
    seedRole(home, "codex", "linus", "Linus");
    const record = join(dir, "calls.jsonl");
    const script = join(dir, "patrol-kind-cli.mjs");
    const staleAt = new Date(Date.now() - 8 * 60 * 60 * 1000).toISOString();
    writeFileSync(
      script,
      [
        'import { appendFileSync } from "node:fs";',
        "const argv = process.argv.slice(2);",
        "appendFileSync(process.env.TP_SENTINEL, `${JSON.stringify(argv)}\\n`);",
        "let data = { tasks: [], alerts: [], comments: [], reports: [] };",
        "if (argv.includes('issue') && argv.includes('list')) {",
        `  data = { tasks: [{ identifier: 'T-8', id: 'uuid-8', project_id: 'P', status: 'in_progress', assignee: { id: 'a1', display_name: 'Linus', kind: 'agent' }, assignee_kind: 'agent', claimed_by: 'Linus', heartbeat_at: ${JSON.stringify(staleAt)}, version: 2, delivery_round: 1 }] };`,
        "} else if (argv.includes('export') && argv.includes('watch')) {",
        "  data = { running: true, owned: false, cards: [] };",
        "}",
        'process.stdout.write(`${JSON.stringify({ ok: true, data })}\\n`);',
      ].join("\n"),
      "utf8",
    );
    const code = await runPatrolOnce({
      actorKind: "claude",
      agents: ["Linus"],
      home,
      cli: script,
      repo: dir,
      workspace: "shared",
      projectsJson: join(dir, "projects.json"),
      state: join(dir, "state.json"),
      log: join(dir, "log"),
      config: join(dir, ".env.claude"),
      patrolLlm: true,
      patrolInterval: 300,
      slaLeader: null,
      slaLastOk: join(dir, "sla-last-ok"),
      slaLedger: join(dir, "sla-ledger.json"),
      slaPeer: null,
      cliEnv: { TP_SENTINEL: record },
      kindAvailable: (kind) => kind === "codex",
      watchCards: async () => ({ ok: true, running: true, owned: false, cards: [] }),
      dryRun: false,
    });
    assert.equal(code, 0);
    const claimCall = calls(record).find((argv) => argv.includes("issue") && argv.includes("claim"));
    assert.ok(claimCall, `expected an issue claim call; got ${JSON.stringify(calls(record))}`);
    assert.equal(claimCall[claimCall.indexOf("--agent") + 1], "Linus");
    assert.equal(
      claimCall[claimCall.indexOf("--actor-kind") + 1],
      "codex",
      "patrol must claim with target actorKind codex, not supervisor primary claude",
    );
    const queue = JSON.parse(readFileSync(join(dir, "cards.queue.json"), "utf8"));
    assert.equal(queue.cards[0].actor_kind, "codex", "queued patrol handoff matches the claimed platform");
  });

  it("patrol resolves aged todo blockers via walkTodoDependencies and marks dependency_stall (TP-0859 R2)", async () => {
    const dir = tempDir("tp-patrol-dep-stall-");
    const home = join(dir, "home");
    seedRole(home, "claude", "linus", "Linus");
    const record = join(dir, "calls.jsonl");
    const script = join(dir, "patrol-dep-cli.mjs");
    const agedAt = new Date(Date.now() - 3 * 60 * 60 * 1000).toISOString();
    writeFileSync(
      script,
      [
        'import { appendFileSync } from "node:fs";',
        "const argv = process.argv.slice(2);",
        "appendFileSync(process.env.TP_SENTINEL, `${JSON.stringify(argv)}\\n`);",
        "let data = { tasks: [], alerts: [], comments: [], reports: [] };",
        "if (argv.includes('issue') && argv.includes('list')) {",
        `  data = { total: 1, tasks: [{ identifier: 'QM-0971', id: 'uuid-971', project_id: 'QM', status: 'todo', status_changed_at: ${JSON.stringify(agedAt)}, created_at: ${JSON.stringify(agedAt)}, delivery_round: 1, meta: {} }] };`,
        "} else if (argv.includes('relation') && argv.includes('list') && argv.includes('QM-0971')) {",
        "  data = { blocked_by: [{ id: 359, type: 'blocks', source: 'uuid-995', target: 'uuid-971' }] };",
        "} else if (argv.includes('issue') && argv.includes('get') && argv.includes('uuid-995')) {",
        "  data = { task: { id: 'uuid-995', identifier: 'QM-0995', status: 'canceled' } };",
        "}",
        'process.stdout.write(`${JSON.stringify({ ok: true, data })}\\n`);',
      ].join("\n"),
      "utf8",
    );
    const code = await runPatrolOnce({
      actorKind: "claude",
      agents: ["Linus"],
      home,
      cli: script,
      repo: dir,
      workspace: "shared",
      projectsJson: join(dir, "projects.json"),
      state: join(dir, "state.json"),
      log: join(dir, "log"),
      config: join(dir, ".env.claude"),
      patrolLlm: false,
      patrolInterval: 300,
      slaLeader: null,
      slaLastOk: join(dir, "sla-last-ok"),
      slaLedger: join(dir, "sla-ledger.json"),
      slaPeer: null,
      cliEnv: { TP_SENTINEL: record },
      dryRun: false,
    });
    assert.equal(code, 0);
    const invoked = calls(record);
    assert.ok(
      invoked.some((argv) => argv.includes("relation") && argv.includes("list") && argv.includes("QM-0971")),
      "patrol walks dependencies for aged todo cards",
    );
    const metaCall = invoked.find((argv) => argv.includes("issue") && argv.includes("meta") && argv.includes("QM-0971"));
    assert.ok(metaCall, "patrol writes meta.stall on the stalled todo card");
    const rawMeta = metaCall[metaCall.indexOf("--meta") + 1];
    const parsed = JSON.parse(rawMeta.slice("stall=".length));
    assert.equal(parsed.reason, "dependency_stall");
    assert.equal(parsed.needs_human, true);
    assert.deepEqual(parsed.blockers, [{ ref: "QM-0995", status: "canceled" }]);
    assert.match(parsed.next_action, /QM-0995\s*\(canceled\)/);
    assert.match(parsed.next_action, /remove the `blocks` edge or reopen/i);
    assert.doesNotMatch(parsed.next_action, /check its assignee/i);
  });

  it("re-routes to Worker before a patrol claim, with the version chain (ADR 0015)", () => {
    const dir = tempDir("tp-patrol-fallback-");
    const record = join(dir, "calls.jsonl");
    const script = join(dir, "fallback-cli.mjs");
    writeFileSync(
      script,
      [
        'import { appendFileSync } from "node:fs";',
        "const argv = process.argv.slice(2);",
        "appendFileSync(process.env.TP_SENTINEL, `${JSON.stringify(argv)}\\n`);",
        "const at = argv.indexOf('assign');",
        "let data = {};",
        "if (at !== -1) data = { task: { identifier: 'T-1', version: 4 } };",
        'process.stdout.write(`${JSON.stringify({ ok: true, data })}\\n`);',
      ].join("\n"),
      "utf8",
    );
    const envFile = join(dir, ".env.codex");
    writeFileSync(envFile, "");
    const result = claimPatrolCard(
      { cli: script, actorKind: "codex", envFile, cliEnv: { TP_SENTINEL: record } },
      () => {},
      "T-1",
      {
        kind: "claim",
        agent: "Worker",
        reassign: { from: "Ghost", to: "Worker", reason: "stale reclaim: Ghost is not installed" },
      },
      { ifVersion: 3 },
    );
    assert.equal(result.ok, true, JSON.stringify(result));
    const all = calls(record);
    const assignAt = all.findIndex((call) => call.includes("assign"));
    const commentAt = all.findIndex((call) => call.includes("comment") && call.includes("add"));
    const claimAt = all.findIndex((call) => call.includes("claim"));
    assert.ok(assignAt !== -1 && commentAt !== -1 && claimAt !== -1, "all three writes ran");
    assert.ok(assignAt < claimAt, "the route is rewritten before the claim");
    assert.equal(all[assignAt][all[assignAt].indexOf("--if-version") + 1], "3");
    assert.equal(all[claimAt][all[claimAt].indexOf("--agent") + 1], "Worker");
    assert.equal(
      all[claimAt][all[claimAt].indexOf("--if-version") + 1],
      "4",
      "the post-assign version guards the claim",
    );
  });

  it("does not claim when the patrol's Worker reassignment is refused", () => {
    const dir = tempDir("tp-patrol-refused-");
    const record = join(dir, "calls.jsonl");
    const script = join(dir, "refuse-cli.mjs");
    writeFileSync(
      script,
      [
        'import { appendFileSync } from "node:fs";',
        "const argv = process.argv.slice(2);",
        "appendFileSync(process.env.TP_SENTINEL, `${JSON.stringify(argv)}\\n`);",
        "const at = argv.indexOf('assign');",
        "if (at !== -1) { process.stdout.write(`${JSON.stringify({ ok: false, error: { code: 'VERSION_CONFLICT', message: 'changed' } })}\\n`); }",
        "else process.stdout.write(`${JSON.stringify({ ok: true, data: {} })}\\n`);",
      ].join("\n"),
      "utf8",
    );
    const result = claimPatrolCard(
      { cli: script, actorKind: "claude", cliEnv: { TP_SENTINEL: record } },
      () => {},
      "T-1",
      { kind: "claim", agent: "Worker", reassign: { from: "Ghost", to: "Worker", reason: "x" } },
      { ifVersion: 3 },
    );
    assert.equal(result.ok, false);
    assert.equal(result.phase, "reassign");
    assert.equal(calls(record).some((call) => call.includes("claim")), false);
  });

  it("reads open questions for the stale filter but enqueues nothing when the pool predates the capability", () => {
    const dir = tempDir("tp-question-lane-old-");
    writeLivePool(dir); // version 1, no capabilities
    const { script, record } = sentinelCli(dir);
    const run = runEntry(
      "passes.mjs",
      [
        "--actor-kind", "claude", "--agent", "alice",
        "--cli", script, "--repo", dir,
        "--state", join(dir, "state.json"), "--log", join(dir, "log"),
      ],
      { TP_SENTINEL: record },
      "poll",
    );
    assert.equal(run.status, 0, run.stderr);
    assert.equal(existsSync(join(dir, "cards.queue.json")), false, "no question row for an old pool");
    assert.ok(
      calls(record).some((call) => call.includes("--status") && call.includes("in_progress")),
      "the read still guards a parked card from a stale re-claim",
    );
  });

  it("patrol reads the board and the SLA rows, and writes nothing", () => {
    const { run, record, dir } = runWithSentinel("patrol");
    assert.equal(run.status, 0, run.stderr);
    const args = calls(record);
    assert.ok(args.some((call) => call.join(" ").includes("issue list ")), "the legacy stale read");
    assert.ok(
      args.some((call) => call.includes("sla") && call.includes("list")),
      "the SLA rows come from the board's `sla list`",
    );
    assert.equal(existsSync(join(dir, "state.json")), false);
  });

  it("does not start a stale patrol turn for a card parked on a question", () => {
    const dir = tempDir("tp-entry-patrol-parked-");
    writeLivePool(dir);
    const record = join(dir, "calls.jsonl");
    const script = join(dir, "patrol-cli.mjs");
    writeFileSync(
      script,
      [
        'import { appendFileSync } from "node:fs";',
        "const argv = process.argv.slice(2);",
        "appendFileSync(process.env.TP_SENTINEL, `${JSON.stringify(argv)}\\n`);",
        "const at = argv.findIndex((a) => a === 'issue' || a === 'comment' || a === 'sla');",
        "const args = at === -1 ? [] : argv.slice(at);",
        "let data = { tasks: [], candidates: [], comments: [], alerts: [], config: {} };",
        "if (args[0] === 'issue' && args.includes('list')) {",
        "  data = { tasks: [{ identifier: 'T-1', project_id: 'P', kind: 'task', status: 'in_progress', heartbeat_at: '2020-01-01T00:00:00Z', assignee: { display_name: 'alice' } }] };",
        "} else if (args[0] === 'comment') {",
        "  data = { comments: [{ id: 'q1', kind: 'question', author_kind: 'agent', body: 'Why?', created_at: '2026-01-01T00:00:00Z' }] };",
        "} else if (args[0] === 'sla') {",
        "  data = { alerts: [], config: {} };",
        "}",
        'process.stdout.write(`${JSON.stringify({ ok: true, data })}\\n`);',
      ].join("\n"),
      "utf8",
    );
    const run = runEntry(
      "passes.mjs",
      [
        "--actor-kind", "claude", "--agent", "alice", "--patrol-llm",
        "--cli", script, "--repo", dir,
        "--state", join(dir, "state.json"), "--log", join(dir, "log"),
      ],
      { TP_SENTINEL: record },
      "patrol",
    );
    assert.equal(run.status, 0, run.stderr);
    assert.match(run.stderr, /parked on an unanswered question/);
    assert.equal(
      calls(record).some((call) => call.includes("claim")),
      false,
      "a parked question is not re-claimed by the patrol",
    );
  });

  it("workflow asks the board for the plan, and writes nothing in dry-run", () => {
    const { run, record } = runWithSentinel("workflow");
    assert.equal(run.status, 0, run.stderr);
    const args = calls(record);
    assert.equal(
      args.some((call) => call.includes("project") && call[call.indexOf("project") + 1] === "list"),
      false,
      "no project override read: the role catalog owns the default assignee",
    );
    const callsToReconcile = args.filter((call) => call.includes("issue") && call.includes("reconcile"));
    assert.equal(callsToReconcile.length, 1, "one plan read: the board computes the plan");
    const call = callsToReconcile[0];
    assert.ok(call.includes("--workflow"), JSON.stringify(call));
    assert.ok(call.includes("--dry-run"), JSON.stringify(call));
    // 0038 — the loop no longer carries a policy copy or a close flag.
    assert.equal(call.includes("--auto-accept-reviews"), false, JSON.stringify(call));
    assert.equal(call.includes("--acceptance"), false, JSON.stringify(call));
  });

  it("workflow=no does not read the board at all", () => {
    const { run, record } = runWithSentinel("workflow", ["--workflow=no"]);
    assert.equal(run.status, 0, run.stderr);
    assert.deepEqual(calls(record), []);
  });
});

// ---------------------------------------------------------------------------
// TP-0212 — cleanup is the one patrol judgement that needs a terminal card: the
// board read is the active scope, and the loop's own files name the finished
// cards whose worktree / deferral entry / hold the sweep has to judge.
// ---------------------------------------------------------------------------

describe("the patrol's cleanup sees the terminal cards local files name", () => {
  const DONE = {
    identifier: "T-DONE",
    title: "finished",
    status: "done",
    project: "P",
    project_id: "P",
    delivery_round: 1,
  };

  function cleanupSentinel(dir) {
    const record = join(dir, "calls.jsonl");
    const script = join(dir, "cleanup-cli.mjs");
    writeFileSync(
      script,
      [
        'import { appendFileSync } from "node:fs";',
        "const argv = process.argv.slice(2);",
        "appendFileSync(process.env.TP_SENTINEL, `${JSON.stringify(argv)}\\n`);",
        `const named = ${JSON.stringify({ "T-DONE": DONE })};`,
        "const ids = [];",
        "for (let i = 0; i < argv.length; i += 1) if (argv[i] === '--identifier') ids.push(argv[i + 1]);",
        "const at = argv.indexOf('issue');",
        "let data = { candidates: [], tasks: [], alerts: [], config: {} };",
        "if (at !== -1 && argv[at + 1] === 'list') {",
        "  if (ids.length > 0) data = { tasks: ids.map((id) => named[id]).filter(Boolean), total: ids.length };",
        "  else if (argv.includes('--active')) data = { tasks: [], total: 0 };",
        "  else data = { tasks: Object.values(named), total: Object.keys(named).length };",
        "} else if (at !== -1 && argv[at + 1] === 'sla') {",
        "  data = { alerts: [], config: {} };",
        "}",
        'process.stdout.write(`${JSON.stringify({ ok: true, data })}\\n`);',
      ].join("\n"),
      "utf8",
    );
    return { script, record };
  }

  it("drops a terminal deferral, prunes a terminal hold and judges a terminal workspace, all from one batched read", () => {
    const dir = tempDir("tp-patrol-cleanup-");
    const { script, record } = cleanupSentinel(dir);
    const recent = new Date().toISOString();
    // Every record below names T-DONE and none of them is readable from the
    // active scope: only the loop's own files point at the finished card.
    writeFileSync(
      join(dir, "deferrals.json"),
      JSON.stringify({
        version: 1,
        cards: { "T-DONE": { count: 1, round: 1, last_at: recent } },
      }),
    );
    writeFileSync(
      join(dir, "landing-holds.json"),
      JSON.stringify({
        version: 1,
        cards: { "T-DONE": { kind: "approve", round: 1, first_seen: recent, last_seen: recent } },
      }),
    );
    const workspacePath = join(dir, ".worktrees", "T-DONE");
    mkdirSync(workspacePath, { recursive: true });
    writeFileSync(
      join(dir, "workspaces.json"),
      JSON.stringify({
        version: 1,
        workspaces: [
          {
            identifier: "T-DONE",
            round: 1,
            path: workspacePath,
            branch: "lane/T-DONE",
            project: "P",
            project_dir: dir,
          },
        ],
      }),
    );

    const run = runEntry(
      "passes.mjs",
      [
        "--actor-kind", "claude", "--agent", "alice",
        "--cli", script, "--repo", dir,
        "--state", join(dir, "state.json"), "--log", join(dir, "log"),
      ],
      { TP_SENTINEL: record },
      "patrol",
    );
    assert.equal(run.status, 0, run.stderr);

    const ledger = JSON.parse(readFileSync(join(dir, "deferrals.json"), "utf8"));
    assert.deepEqual(ledger.cards, {}, "a terminal card's deferral entry is history");
    const holds = JSON.parse(readFileSync(join(dir, "landing-holds.json"), "utf8"));
    assert.deepEqual(holds.cards, {}, "a terminal card's hold is history");
    assert.match(
      run.stderr,
      /workspace: T-DONE is done but project P has no registered merge target/,
      "the sweep judged T-DONE terminal, not merely absent",
    );

    const listCalls = calls(record).filter((call) => call.includes("issue") && call.includes("list"));
    assert.ok(listCalls.length >= 2, "the active read and the named-ref read");
    for (const call of listCalls) {
      assert.ok(
        call.includes("--active") || call.includes("--identifier"),
        `no whole-board page read: ${call.join(" ")}`,
      );
    }
    assert.equal(
      listCalls.filter((call) => call.includes("--identifier")).length,
      1,
      "one batched read of the locally named refs",
    );
  });

  // TP-0585 — the runtime GC rides the same patrol pass: a terminal card's
  // task dir is reclaimed, an orphan past the TTL goes, a stray file stays,
  // and the round logs its counts.
  it("reclaims a terminal card's task dir and an aged orphan, logging the counts", () => {
    const dir = tempDir("tp-patrol-gc-");
    const { script, record } = cleanupSentinel(dir);
    const meerkat = join(dir, ".meerkat");
    const doneDir = join(meerkat, "T-DONE");
    mkdirSync(doneDir, { recursive: true });
    writeFileSync(join(doneDir, "card.md"), "# done\n");
    writeFileSync(
      join(doneDir, TASK_GC_META_FILE),
      `${JSON.stringify({ version: 1, task: "T-DONE", created_at: new Date().toISOString() })}\n`,
    );
    const orphan = join(meerkat, "TP-GONE");
    mkdirSync(orphan, { recursive: true });
    const old = new Date(Date.now() - 2 * RUNTIME_ORPHAN_TTL_MS);
    utimesSync(orphan, old, old);
    writeFileSync(join(meerkat, "stray.txt"), "not a task dir\n");
    // The loop's project enumeration comes from the workspace registry.
    writeFileSync(
      join(dir, "workspaces.json"),
      JSON.stringify({
        version: 1,
        workspaces: [
          { identifier: "T-DONE", round: 1, path: dir, branch: "lane/T-DONE", project: "P", project_dir: dir },
        ],
      }),
    );

    const run = runEntry(
      "passes.mjs",
      [
        "--actor-kind", "claude", "--agent", "alice",
        "--cli", script, "--repo", dir,
        "--state", join(dir, "state.json"), "--log", join(dir, "log"),
      ],
      { TP_SENTINEL: record },
      "patrol",
    );
    assert.equal(run.status, 0, run.stderr);
    assert.equal(existsSync(doneDir), false, "the terminal card's dir is reclaimed");
    assert.equal(existsSync(orphan), false, "the orphan past the TTL is reclaimed");
    assert.equal(existsSync(join(meerkat, "stray.txt")), true, "a stray file is not a task dir");
    assert.match(
      readFileSync(join(dir, "log"), "utf8"),
      /runtime_gc: dirs=2 kept_locked=0 kept_active=0 reclaimed=1 orphaned=1 artifacts=0 unreadable=0/,
    );
  });

  it("keeps a deferral entry when the ref read fails — unknown is not terminal", () => {
    const dir = tempDir("tp-patrol-cleanup-fail-");
    const script = join(dir, "half-cli.mjs");
    writeFileSync(
      script,
      [
        "const argv = process.argv.slice(2);",
        "// The active read answers; only the batched named-ref read is down.",
        "if (argv.includes('--identifier')) { process.stderr.write('board down\\n'); process.exit(1); }",
        "const at = argv.indexOf('issue');",
        "let data = { candidates: [], tasks: [], alerts: [], config: {} };",
        "if (at !== -1 && argv[at + 1] === 'sla') data = { alerts: [], config: {} };",
        'process.stdout.write(`${JSON.stringify({ ok: true, data })}\\n`);',
      ].join("\n"),
      "utf8",
    );
    writeFileSync(
      join(dir, "deferrals.json"),
      JSON.stringify({
        version: 1,
        cards: { "T-DONE": { count: 1, round: 1, last_at: new Date().toISOString() } },
      }),
    );

    const run = runEntry(
      "passes.mjs",
      [
        "--actor-kind", "claude", "--agent", "alice",
        "--cli", script, "--repo", dir,
        "--state", join(dir, "state.json"), "--log", join(dir, "log"),
      ],
      {},
      "patrol",
    );
    assert.equal(run.status, 0, run.stderr);
    assert.match(run.stderr, /board refs: issue list failed/, "the failed read is named");
    const ledger = JSON.parse(readFileSync(join(dir, "deferrals.json"), "utf8"));
    assert.ok(ledger.cards["T-DONE"], "no terminal verdict without a board answer");
  });
});

// ---------------------------------------------------------------------------
// Continue — the spawn path
// ---------------------------------------------------------------------------

describe("readOpenQuestions", () => {
  const claimedAt = "2025-12-31T23:00:00Z";
  const task = (identifier, extra = {}) => ({
    identifier,
    project: "P",
    kind: "task",
    status: "in_progress",
    status_changed_at: claimedAt,
    assignee: { display_name: "alice" },
    ...extra,
  });
  const tasks = [
    task("T-1"),
    task("T-2", { review_of_id: "uuid", assignee: { display_name: "jobs" } }),
    task("T-3", { kind: "epic" }),
    task("T-4"),
    task("T-5"),
    // The director released these and a poll re-claimed them: the status
    // changed after the question, so they are settled even though in_progress.
    task("T-6", { status_changed_at: "2026-01-01T00:10:00Z" }),
    task("T-7", { status_changed_at: "2026-01-01T00:10:00Z" }),
  ];
  const comments = {
    "T-1": [{ id: "q1", kind: "question", body: "Why?", created_at: "2026-01-01T00:00:00Z" }],
    "T-2": [{ id: "q2", kind: "question", body: "Why?" }],
    "T-3": [{ id: "q3", kind: "question", body: "Why?" }],
    // A director note is an answer but **not** a release: still open.
    "T-4": [
      { id: "n1", kind: "note", author_kind: "agent", body: "decision: because" },
      { id: "q4", kind: "question", body: "Why?" },
    ],
    // A human answer on an in-progress card still owes a release: open (the
    // console shows it with `answered_pending_release`).
    "T-5": [
      { id: "n2", kind: "note", author_kind: "human", body: "Because." },
      { id: "q5", kind: "question", body: "Why?" },
    ],
    "T-6": [
      { id: "n3", kind: "note", author_kind: "agent", body: "decision: because" },
      { id: "q6", kind: "question", body: "Why?", created_at: "2026-01-01T00:05:00Z" },
    ],
    "T-7": [
      { id: "n4", kind: "note", author_kind: "human", body: "Because." },
      { id: "q7", kind: "question", body: "Why?", created_at: "2026-01-01T00:05:00Z" },
    ],
  };
  const run = (_opts, _agent, args) => {
    if (args[0] === "issue") return { ok: true, data: { tasks } };
    return { ok: true, data: { comments: comments[args[2]] ?? [] } };
  };
  const opts = { agents: ["alice"], boardLimit: 500 };

  it("returns an in_progress task card whose question has not been released", () => {
    const result = readOpenQuestions(opts, () => {}, run);
    assert.deepEqual(result.rows.map((row) => row.ref), ["T-1", "T-4", "T-5"]);
    assert.equal(result.rows[0].project, "P");
    assert.equal(result.rows[0].agent, "alice");
    assert.equal(result.rows[0].question_id, "q1");
    assert.equal(result.rows[0].body, "Why?");
  });

  it("reports an unreadable board instead of throwing", () => {
    const result = readOpenQuestions(opts, () => {}, () => ({ ok: false, error: "down" }));
    assert.equal(result.ok, false);
    assert.equal(result.error, "down");
    assert.deepEqual(result.rows, []);
  });
});

describe("runQuestionTick", () => {
  const question = {
    ref: "T-1",
    project: "P",
    agent: "alice",
    question_id: "q-1",
    body: "Which option?",
    asked_at: null,
  };

  function deps(overrides = {}) {
    const rows = [];
    return {
      questions: [question],
      resolveDir: () => ({ ok: true, dir: "/work/app" }),
      enqueue: (row) => {
        rows.push(row);
        return { ok: true, coalesced: false };
      },
      dispatches: () => 0,
      log: () => {},
      rows,
      ...overrides,
    };
  }

  it("enqueues one question row for the resolved directory", () => {
    const d = deps();
    const result = runQuestionTick(d);
    assert.equal(result.enqueued, 1);
    assert.equal(d.rows[0].queue_kind, "question");
    assert.equal(d.rows[0].id, "question:T-1:q-1");
    assert.equal(d.rows[0].target_dir, "/work/app");
    assert.equal(d.rows[0].question_id, "q-1");
  });

  it("stops at the attempt cap", () => {
    const d = deps({ dispatches: () => 2 });
    assert.equal(runQuestionTick(d).enqueued, 0);
    assert.deepEqual(d.rows, []);
  });

  it("skips an unmapped project", () => {
    const d = deps({ resolveDir: () => ({ ok: false, code: "PROJECT_DIR_UNMAPPED" }) });
    const result = runQuestionTick(d);
    assert.equal(result.skipped, 1);
    assert.deepEqual(d.rows, []);
  });

  it("treats a coalesced row as skipped", () => {
    const d = deps({ enqueue: () => ({ ok: true, coalesced: true }) });
    assert.equal(runQuestionTick(d).enqueued, 0);
  });
});

describe("runIntakeTick", () => {
  const request = {
    id: "r-1",
    project: "P",
    text: "Fix the blank first paint",
    requested_by: "Terry",
    created_at: "2026-11-11T00:00:00Z",
  };
  // One minute after the request: inside the routing window, so a request this
  // host cannot route is still waiting for another supervisor.
  const insideWindow = () => Date.parse("2026-11-11T00:01:00Z");
  // Past the 30-minute window.
  const pastWindow = () => Date.parse("2026-11-11T00:31:00Z");

  function deps(overrides = {}) {
    const rows = [];
    const adopted = [];
    const failures = [];
    return {
      requests: [request],
      resolveDir: () => ({ ok: true, dir: "/work/app" }),
      enqueue: (row) => {
        rows.push(row);
        return { ok: true, coalesced: false };
      },
      dispatches: () => 0,
      adopt: (row) => adopted.push(row),
      failUnroutable: (row, reason) => failures.push({ row, reason }),
      now: insideWindow,
      agent: "alice",
      log: () => {},
      rows,
      adopted,
      failures,
      ...overrides,
    };
  }

  it("enqueues a cardless decision row carrying the description", () => {
    const d = deps();
    const result = runIntakeTick(d);
    assert.equal(result.enqueued, 1);
    const [row] = d.rows;
    assert.equal(row.id, "intake:r-1");
    assert.equal(row.queue_kind, "question");
    assert.equal(row.role, "intake");
    assert.equal(row.card, null, "an intake request has no card ref");
    assert.equal(row.intake, true);
    assert.equal(row.request_id, "r-1");
    assert.equal(row.request_text, "Fix the blank first paint");
    assert.equal(row.requested_by, "Terry");
    assert.equal(row.question_id, "intake:r-1");
    assert.equal(row.target_dir, "/work/app");
    assert.equal(row.agent, "alice");
  });

  it("settles at the attempt cap instead of leaving the request pending", () => {
    const d = deps({ dispatches: () => 2 });
    const result = runIntakeTick(d);
    assert.equal(result.enqueued, 0);
    assert.deepEqual(d.rows, []);
    assert.deepEqual(d.adopted, [{ request_id: "r-1" }]);
  });

  it("skips an unmapped project while the routing window is still open", () => {
    // Another supervisor may carry the project: this host must not settle a
    // request it will not handle.
    const d = deps({ resolveDir: () => ({ ok: false, code: "PROJECT_DIR_UNMAPPED" }) });
    const result = runIntakeTick(d);
    assert.equal(result.skipped, 1);
    assert.equal(result.failed, 0);
    assert.deepEqual(d.rows, []);
    assert.deepEqual(d.adopted, []);
    assert.deepEqual(d.failures, []);
  });

  it("settles a request this host cannot route once the routing window has passed", () => {
    // The request is the human's; with no card to find it later, a permanent
    // `pending` is invisible. The terminal failure carries the reason.
    const d = deps({
      resolveDir: () => ({
        ok: false,
        code: "PROJECT_DIR_UNMAPPED",
        message: "no entry for project P",
      }),
      now: pastWindow,
    });
    const result = runIntakeTick(d);
    assert.equal(result.failed, 1);
    assert.equal(result.enqueued, 0);
    assert.equal(d.failures.length, 1);
    assert.deepEqual(d.failures[0].row, { request_id: "r-1" });
    assert.match(d.failures[0].reason, /project P/);
    assert.match(d.failures[0].reason, /PROJECT_DIR_UNMAPPED/);
    assert.match(d.failures[0].reason, /30 minutes/);
  });

  it("settles a local project whose registered directory is unusable", () => {
    const d = deps({
      resolveDir: () => ({
        ok: false,
        code: "PROJECT_DIR_MISSING",
        message: "`local_path` for project P does not exist: '/work/p'",
      }),
      now: pastWindow,
    });
    const result = runIntakeTick(d);
    assert.equal(result.failed, 1);
    assert.match(d.failures[0].reason, /PROJECT_DIR_MISSING/);
    // The project map is host-local; its path never reaches the board's row.
    assert.doesNotMatch(d.failures[0].reason, /\/work\/p/);
  });

  it("does not settle on an unreadable map, which fails open", () => {
    // A damaged map is the operator's report, not grounds for refusing a
    // request the host may route again once the file is restored.
    const d = deps({
      resolveDir: () => ({ ok: false, code: "PROJECT_MAP_UNREADABLE", message: "cannot read" }),
      now: pastWindow,
    });
    const result = runIntakeTick(d);
    assert.equal(result.skipped, 1);
    assert.equal(result.failed, 0);
    assert.deepEqual(d.failures, []);
  });

  it("enqueues an aged request when the directory resolves", () => {
    const d = deps({ now: pastWindow });
    assert.equal(runIntakeTick(d).enqueued, 1);
    assert.deepEqual(d.failures, []);
  });

  it("does not settle a request whose age cannot be read", () => {
    const d = deps({
      requests: [{ ...request, created_at: null }],
      resolveDir: () => ({ ok: false, code: "PROJECT_DIR_UNMAPPED" }),
      now: pastWindow,
    });
    const result = runIntakeTick(d);
    assert.equal(result.skipped, 1);
    assert.deepEqual(d.failures, []);
  });

  it("treats a coalesced row as skipped", () => {
    const d = deps({ enqueue: () => ({ ok: true, coalesced: true }) });
    assert.equal(runIntakeTick(d).enqueued, 0);
  });
});

describe("readPendingIntake", () => {
  const opts = { agents: ["alice"], boardLimit: 50 };

  it("reads pending requests through the intake CLI", () => {
    const seen = [];
    const run = (o, agent, args) => {
      seen.push(args);
      return {
        ok: true,
        data: {
          requests: [
            {
              id: "r-1",
              project_id: "P",
              text: "Fix it",
              created_by: "Terry",
              created_at: "2026-11-11T00:00:00Z",
            },
            { id: null, project_id: "P", text: "broken row" },
          ],
        },
      };
    };
    const result = readPendingIntake(opts, () => {}, run);
    assert.equal(result.ok, true);
    assert.deepEqual(seen[0], [
      "intake",
      "list",
      "--status",
      "pending",
      "--limit",
      "50",
      "--json",
    ]);
    assert.deepEqual(result.rows, [
      {
        id: "r-1",
        project: "P",
        text: "Fix it",
        requested_by: "Terry",
        created_at: "2026-11-11T00:00:00Z",
      },
    ]);
  });

  it("reports an unreadable read instead of throwing", () => {
    const result = readPendingIntake(opts, () => {}, () => ({ ok: false, error: "down" }));
    assert.equal(result.ok, false);
    assert.equal(result.error, "down");
    assert.deepEqual(result.rows, []);
  });
});

describe("readIntakeOutcome", () => {
  const opts = { agents: ["alice"] };

  it("settles on consumed and failed, and stays open on pending", () => {
    const at = (status) =>
      readIntakeOutcome(opts, "r-1", () => {}, () => ({
        ok: true,
        data: { request: { status } },
      }));
    assert.deepEqual(at("consumed"), { ok: true, settled: true, status: "consumed", error: null });
    assert.deepEqual(at("failed"), { ok: true, settled: true, status: "failed", error: null });
    assert.deepEqual(at("pending"), { ok: true, settled: false, status: "pending", error: null });
  });

  it("reports an unreadable check instead of throwing", () => {
    const result = readIntakeOutcome(opts, "r-1", () => {}, () => ({ ok: false, error: "down" }));
    assert.deepEqual(result, { ok: false, error: "down" });
  });
});

describe("settleIntakeExhausted", () => {
  const opts = { agents: ["alice"], boardLimit: 50 };
  const row = { request_id: "r-1" };

  it("adopts the cards the lane created, writing as Board", () => {
    const calls = [];
    const run = (o, agent, args) => {
      calls.push({ agent, args });
      if (args[0] === "issue") {
        return { ok: true, data: { tasks: [{ identifier: "TP-1" }, { identifier: "TP-2" }] } };
      }
      return { ok: true, data: { request: { status: "consumed" } } };
    };
    const result = settleIntakeExhausted(opts, row, () => {}, run);
    assert.deepEqual(result, { ok: true, outcome: "consumed", refs: ["TP-1", "TP-2"], error: null });
    const write = calls.at(-1);
    assert.equal(write.agent, "Board");
    assert.deepEqual(write.args, [
      "intake",
      "complete",
      "r-1",
      "--created",
      "TP-1,TP-2",
    ]);
  });

  it("records a refusal when the lane created nothing", () => {
    const calls = [];
    const run = (o, agent, args) => {
      calls.push({ agent, args });
      if (args[0] === "issue") return { ok: true, data: { tasks: [] } };
      return { ok: true, data: { request: { status: "failed" } } };
    };
    const result = settleIntakeExhausted(opts, row, () => {}, run);
    assert.equal(result.outcome, "failed");
    assert.equal(calls.at(-1).agent, "Board");
    assert.equal(calls.at(-1).args[0], "intake");
    assert.equal(calls.at(-1).args[1], "fail");
  });
});

describe("settleIntakeUnroutable", () => {
  const opts = { agents: ["alice"] };
  const row = { request_id: "r-1" };

  it("records the terminal failure with the reason, writing as Board", () => {
    const calls = [];
    const run = (o, agent, args) => {
      calls.push({ agent, args });
      return { ok: true, data: { request: { status: "failed" } } };
    };
    const result = settleIntakeUnroutable(opts, row, "no directory", () => {}, run);
    assert.deepEqual(result, { ok: true, outcome: "failed", error: null });
    assert.equal(calls.at(-1).agent, "Board");
    assert.deepEqual(calls.at(-1).args, ["intake", "fail", "r-1", "--reason", "no directory"]);
  });

  it("logs a refused write instead of throwing", () => {
    // Another host (or the director) settled the request first; the CAS refusal
    // is not something to retry.
    const lines = [];
    const result = settleIntakeUnroutable(
      opts,
      row,
      "no directory",
      (line) => lines.push(line),
      () => ({ ok: false, error: "INVALID_TRANSITION" }),
    );
    assert.deepEqual(result, { ok: false, error: "INVALID_TRANSITION" });
    assert.match(lines[0], /INVALID_TRANSITION/);
  });

  it("refuses a row with no request id", () => {
    const run = () => ({ ok: true, data: {} });
    assert.equal(settleIntakeUnroutable(opts, {}, "x", () => {}, run).ok, false);
  });
});

describe("readCardForRedispatch", () => {
  const opts = { agents: ["alice"] };

  it("returns the live status a retry must consult", () => {
    const result = readCardForRedispatch(
      opts,
      "T-1",
      () => {},
      () => ({ ok: true, data: { task: { status: "in_review" } } }),
    );
    assert.deepEqual(result, {
      ok: true,
      status: "in_review",
      meta: {},
      heartbeat_at: null,
      claimed_at: null,
      error: null,
    });
  });

  it("returns an unreadable check instead of throwing", () => {
    const result = readCardForRedispatch(
      opts,
      "T-1",
      () => {},
      () => ({ ok: false, error: "down" }),
    );
    assert.deepEqual(result, { ok: false, status: null, error: "down" });
  });
});

describe("readOpenQuestionForCard", () => {
  const opts = { agents: ["alice"] };

  it("reads the card and its trail in one call and reports an open question", () => {
    const calls = [];
    const result = readOpenQuestionForCard(opts, "T-1", () => {}, (o, agent, args) => {
      calls.push(args);
      return {
        ok: true,
        data: {
          task: { status: "in_progress", status_changed_at: "2026-01-01T00:00:00.000Z" },
          comments: [{ kind: "question", created_at: "2026-01-01T00:01:00.000Z" }],
        },
      };
    });
    assert.deepEqual(result, { ok: true, open: true, error: null });
    assert.deepEqual(calls, [["issue", "get", "T-1", "--json"]]);
  });

  it("reads a released card as no open question", () => {
    const result = readOpenQuestionForCard(opts, "T-1", () => {}, () => ({
      ok: true,
      data: {
        task: { status: "in_progress", status_changed_at: "2026-01-01T00:02:00.000Z" },
        comments: [{ kind: "question", created_at: "2026-01-01T00:01:00.000Z" }],
      },
    }));
    assert.deepEqual(result, { ok: true, open: false, error: null });
  });

  it("returns an unreadable check instead of throwing", () => {
    const result = readOpenQuestionForCard(opts, "T-1", () => {}, () => ({
      ok: false,
      error: "down",
    }));
    assert.deepEqual(result, { ok: false, open: null, error: "down" });
  });
});

// ---------------------------------------------------------------------------
// The resident poll dispatch — admit, then enqueue
// ---------------------------------------------------------------------------

describe("the resident poll dispatch", () => {
  function fixture(concurrency = 2) {
    const dir = tempDir("tp-poll-dispatch-");
    const app = join(dir, "app");
    mkdirSync(app, { recursive: true });
    const projectsJson = join(dir, "projects.json");
    writeFileSync(projectsJson, JSON.stringify({ projects: [{ project: "P", local_path: app }] }));
    const opts = { projectsJson, actorKind: "claude", dryRun: false };
    // Admission registers the brief watch before the claim; these cases are
    // about admission/dispatch, so the hub is a stub (no socket).
    const watchCards = () => ({ ok: true, running: true });
    return { dir, app, projectsJson, opts, concurrency, watchCards };
  }

  it("writes the worker handoff with the resolved project directory", async () => {
    const f = fixture();
    const admission = createProjectAdmission({ opts: f.opts, projectConcurrency: f.concurrency, watchCards: f.watchCards });
    const action = { identifier: "T-1", agent: "alice", reason: "ready" };
    const card = { id: "uuid-1", identifier: "T-1", project: "P", title: "do it" };
    assert.equal((await admission.admit(action, card)).ok, true);
    const dispatch = createQueueDispatch({
      opts: f.opts,
      config: { reviewers: [] },
      stateDir: f.dir,
      admission,
    });
    const outcome = await dispatch(action, card);
    assert.equal(outcome.ok, true);
    assert.equal(outcome.queued, true);
    const [entry] = readCards(f.dir).value.cards;
    assert.equal(entry.card, "T-1");
    assert.equal(entry.role, "worker");
    assert.equal(entry.agent, "alice");
    assert.equal(entry.target_dir, f.app);
    assert.equal(entry.task_id, "uuid-1", "the subscriber locates the row by UUID");
    assert.equal(entry.review_of, null);
    assert.equal(entry.review_round, null);
    assert.match(entry.handoff, /^You are the worker for the P project/);
    assert.match(entry.handoff, /\.meerkat\/T-1\/card\.md/);
    assert.equal(entry.handoff.includes("/meerkat-loop"), false, "a handoff is not a continue turn");
  });

  it("reuses the rejected round's worktree and branch for a rework", async () => {
    const f = fixture();
    mkdirSync(join(f.app, ".git"), { recursive: true });
    const lane = join(f.dir, "app-lane");
    mkdirSync(join(lane, ".git"), { recursive: true });
    const createdAt = "2026-01-01T00:00:00.000Z";
    const original = {
      identifier: "T-1",
      round: 1,
      path: lane,
      branch: "lane/T-1",
      project_dir: f.app,
      created_at: createdAt,
    };
    upsertWorkspaceRecord(f.dir, original);
    const runGit = (cmd, argv) =>
      argv.join(" ").includes("rev-parse --verify --quiet")
        ? { status: 0, stdout: "abc\n", stderr: "" }
        : { status: 0, stdout: "", stderr: "" };
    const admission = createProjectAdmission({
      opts: f.opts,
      projectConcurrency: f.concurrency,
      stateDir: f.dir,
      workspaceMode: "worktree",
      runGit,
      watchCards: f.watchCards,
    });
    const action = { identifier: "T-1", agent: "alice", reason: "ready" };
    const card = {
      id: "uuid-1",
      identifier: "T-1",
      project: "P",
      title: "do it",
      delivery_round: 2,
      meta: { rework_round: "2" },
    };
    assert.equal((await admission.admit(action, card)).ok, true);
    assert.equal(admission.contextFor("T-1")?.targetDir, lane, "the rework runs in the rejected tree");
    const moved = findWorkspace(f.dir, { identifier: "T-1", round: 2 });
    assert.equal(moved.path, lane);
    assert.equal(moved.branch, "lane/T-1");
    assert.equal(moved.created_at, createdAt, "the workspace identity did not change");
    assert.equal(
      findWorkspace(f.dir, { identifier: "T-1", round: 1 }).path,
      lane,
      "the rejected round's record is kept for its reviewer and merge",
    );
  });

  it("runs a landing-resolution card in the original lane, not a fresh one", async () => {
    const f = fixture();
    mkdirSync(join(f.app, ".git"), { recursive: true });
    const lane = join(f.dir, "app-lane");
    mkdirSync(join(lane, ".git"), { recursive: true });
    upsertWorkspaceRecord(f.dir, {
      identifier: "T-1",
      round: 1,
      path: lane,
      branch: "lane/T-1",
      project_dir: f.app,
      created_at: "2026-01-01T00:00:00.000Z",
    });
    const runGit = (cmd, argv) =>
      argv.join(" ").includes("rev-parse --verify --quiet")
        ? { status: 0, stdout: "abc\n", stderr: "" }
        : { status: 0, stdout: "", stderr: "" };
    const admission = createProjectAdmission({
      opts: f.opts,
      projectConcurrency: f.concurrency,
      stateDir: f.dir,
      workspaceMode: "worktree",
      runGit,
      watchCards: f.watchCards,
    });
    const card = {
      id: "uuid-9",
      identifier: "T-9",
      project: "P",
      title: "resolve the landing conflict",
      delivery_round: 1,
      meta: {
        landing_resolution_of: "T-1",
        landing_resolution_round: "1",
        no_land: "1",
      },
    };
    assert.equal(
      (await admission.admit({ identifier: "T-9", agent: "alice" }, card)).ok,
      true,
    );
    assert.equal(
      admission.contextFor("T-9")?.targetDir,
      lane,
      "the resolver edits the original's lane; a new lane would resolve nothing",
    );

    // The original lane is gone: the resolver must not silently start elsewhere.
    const missing = createProjectAdmission({
      opts: f.opts,
      projectConcurrency: f.concurrency,
      stateDir: f.dir,
      workspaceMode: "worktree",
      runGit,
      watchCards: f.watchCards,
    });
    const orphan = await missing.admit(
      { identifier: "T-8", agent: "alice" },
      {
        id: "uuid-8",
        identifier: "T-8",
        project: "P",
        title: "resolve",
        delivery_round: 1,
        meta: {
          landing_resolution_of: "T-404",
          landing_resolution_round: "1",
          no_land: "1",
        },
      },
    );
    assert.equal(orphan.ok, false);
    assert.match(String(orphan.why), /WORKSPACE_RESOLUTION_TARGET_MISSING/);
  });

  it("marks a rework round and carries the previous round", async () => {
    const f = fixture();
    const admission = createProjectAdmission({ opts: f.opts, projectConcurrency: f.concurrency, watchCards: f.watchCards });
    const action = { identifier: "T-1", agent: "alice", reason: "ready" };
    const card = {
      id: "uuid-1",
      identifier: "T-1",
      project: "P",
      title: "do it",
      delivery_round: 2,
      meta: { rework_round: "2" },
    };
    assert.equal((await admission.admit(action, card)).ok, true);
    const dispatch = createQueueDispatch({
      opts: f.opts,
      config: { reviewers: [] },
      stateDir: f.dir,
      admission,
    });
    assert.equal((await dispatch(action, card)).ok, true);
    const [entry] = readCards(f.dir).value.cards;
    assert.equal(entry.rework, true);
    assert.equal(entry.carry_from_round, 1);
    assert.equal(entry.force_fresh, false);
  });

  it("forces one fresh conversation and clears the one-shot marker", async () => {
    const f = fixture();
    const { script, record } = sentinelCli(f.dir);
    const opts = { ...f.opts, cli: script, cliEnv: { TP_SENTINEL: record } };
    const admission = createProjectAdmission({ opts, projectConcurrency: f.concurrency, watchCards: f.watchCards });
    const action = { identifier: "T-1", agent: "alice", reason: "ready" };
    const card = {
      id: "uuid-1",
      identifier: "T-1",
      project: "P",
      title: "do it",
      delivery_round: 2,
      meta: { rework_round: "2", session_reset: "yes" },
    };
    assert.equal((await admission.admit(action, card)).ok, true);
    const dispatch = createQueueDispatch({ opts, config: { reviewers: [] }, stateDir: f.dir, admission });
    assert.equal((await dispatch(action, card)).ok, true);
    const [entry] = readCards(f.dir).value.cards;
    assert.equal(entry.rework, true, "the workspace still follows the rework rule");
    assert.equal(entry.force_fresh, true);
    const calls = readFileSync(record, "utf8").trim().split("\n").map((line) => JSON.parse(line));
    assert.ok(
      calls.some(
        (argv) =>
          argv.includes("issue") &&
          argv.includes("meta") &&
          argv.includes("T-1") &&
          argv.includes("session_reset=no"),
      ),
      `the one-shot marker is cleared after enqueue; calls: ${JSON.stringify(calls)}`,
    );
  });

  it("leaves the reset marker for the next round when a processing row refuses it", async () => {
    const f = fixture();
    const { script, record } = sentinelCli(f.dir);
    const opts = { ...f.opts, cli: script, cliEnv: { TP_SENTINEL: record } };
    const admission = createProjectAdmission({ opts, projectConcurrency: f.concurrency, watchCards: f.watchCards });
    const action = { identifier: "T-1", agent: "alice", reason: "ready" };
    const card = { id: "uuid-1", identifier: "T-1", project: "P", title: "do it" };
    assert.equal((await admission.admit(action, card)).ok, true);
    enqueueCard(f.dir, { card: "T-1", role: "worker", target_dir: f.dir });
    claimCards(f.dir, { claimedBy: "other-pool", pid: process.pid, limit: 1 });
    const dispatch = createQueueDispatch({ opts, config: { reviewers: [] }, stateDir: f.dir, admission });
    const reset = { ...card, delivery_round: 2, meta: { rework_round: "2", session_reset: "yes" } };
    assert.equal((await dispatch(action, reset)).ok, true);
    assert.equal(
      existsSync(record) ? readFileSync(record, "utf8").includes("session_reset=no") : false,
      false,
      "an in-flight turn did not take the flag, so the marker stays",
    );
  });

  it("carries the role's platform and an inline envelope while the supervisor keeps its own kind", async () => {
    const f = fixture();
    const turing = {
      id: "turing",
      agent: "Turing",
      lanes: ["worker"],
      title: "Verification",
      summary: "",
      responsibilities: [],
      boundaries: [],
      shapes: [],
      skillDir: "/roles/codex/turing",
      platform: "codex",
      installedOn: ["codex"],
      workflow: "/roles/codex/turing/SKILL.md",
      selfCheck: null,
      reviewerHandoff: null,
      defaultReviewer: false,
      variants: {},
    };
    const opts = {
      ...f.opts,
      roles: {
        roles: [turing],
        defaultReviewer: null,
        director: { kind: "claude", skillDir: null, exists: false },
        routing: { source: "skills", text: "" },
        warnings: [],
      },
    };
    const admission = createProjectAdmission({
      opts,
      projectConcurrency: 1,
      watchCards: f.watchCards,
    });
    const action = { identifier: "T-1", agent: "Turing", reason: "ready" };
    const card = { id: "uuid-1", identifier: "T-1", project: "P", title: "x" };
    assert.equal((await admission.admit(action, card)).ok, true);
    const dispatch = createQueueDispatch({
      opts,
      config: { reviewers: [] },
      stateDir: f.dir,
      admission,
    });
    assert.equal((await dispatch(action, card)).ok, true);
    const [entry] = readCards(f.dir).value.cards;
    assert.equal(entry.actor_kind, "codex", "the row runs on the kind carrying the role");
    assert.equal(opts.actorKind, "claude", "the supervisor still claims as its own kind");
    assert.match(
      entry.handoff,
      /Flags: --agent Turing --actor-kind=codex/,
      "an inline lane gets the attribution line in the envelope, not an opener",
    );
    assert.match(entry.handoff, /Carry these Flags/);
    assert.doesNotMatch(
      entry.handoff,
      /\/roles\/codex\/turing\/SKILL\.md/,
      "the adapter loads the skill at open, so the envelope does not repeat its path",
    );
    assert.doesNotMatch(entry.handoff, /## Team role/, "the role layer is in the loaded skill");
  });

  it("refuses to enqueue when no platform carries the role", async () => {
    const f = fixture();
    const opts = {
      ...f.opts,
      kindAvailable: () => false,
      roles: {
        roles: [
          {
            id: "turing",
            agent: "Turing",
            lanes: ["worker"],
            installedOn: ["codex"],
            platform: "codex",
            skillDir: "/roles/turing",
            workflow: "/roles/turing/SKILL.md",
          },
        ],
        defaultReviewer: null,
        director: { kind: "claude", skillDir: null, exists: false },
        warnings: [],
      },
    };
    const admission = createProjectAdmission({
      opts,
      projectConcurrency: 1,
      watchCards: f.watchCards,
    });
    const action = { identifier: "T-1", agent: "Turing", reason: "ready" };
    const card = { id: "uuid-1", identifier: "T-1", project: "P", title: "x" };
    await admission.admit(action, card);
    const dispatch = createQueueDispatch({
      opts,
      config: { reviewers: [] },
      stateDir: f.dir,
      admission,
    });
    const outcome = await dispatch(action, card);
    assert.equal(outcome.ok, false);
    assert.match(outcome.error, /no available platform carries role/);
    assert.equal(outcome.code, "ROLE_NO_PLATFORM", "the refusal names the branch's reason (TP-0601)");
    assert.equal(readCards(f.dir).value.cards.length, 0, "no row is written for an unreachable role");
  });

  it("warns once when parallel workers share a git checkout", async () => {
    const f = fixture();
    mkdirSync(join(f.app, ".git"), { recursive: true });
    assert.equal(isGitCheckout(f.app), true);

    const lines = [];
    const admission = createProjectAdmission({
      opts: f.opts,
      projectConcurrency: 2,
      watchCards: f.watchCards,
      log: (line) => lines.push(line),
    });
    const admit = (ref) =>
      admission.admit({ identifier: ref, agent: "alice" }, { identifier: ref, project: "P" });
    assert.equal((await admit("T-1")).ok, true);
    assert.equal((await admit("T-2")).ok, true);
    assert.equal(
      lines.filter((line) => /shared git checkout/.test(line)).length,
      1,
      "the warning is per directory, not per card",
    );

    const singleLines = [];
    const single = createProjectAdmission({
      opts: f.opts,
      projectConcurrency: 1,
      watchCards: f.watchCards,
      log: (line) => singleLines.push(line),
    });
    await single.admit({ identifier: "T-3", agent: "alice" }, { identifier: "T-3", project: "P" });
    assert.equal(
      singleLines.filter((line) => /shared git checkout/.test(line)).length,
      0,
      "a single worker per directory needs no warning",
    );
  });

  it("routes a review card to the reviewer handoff and registers both briefs", async () => {
    const f = fixture();
    const watched = [];
    const watchCards = (cards) => {
      watched.push(cards.map((entry) => entry.ref));
      return { ok: true, running: true };
    };
    const reviewer = {
      id: "reviewer",
      agent: "Reviewer",
      nativeAgent: "reviewer",
      lanes: ["reviewer"],
      title: "Independent reviewer",
      installedOn: ["claude"],
      platform: "claude",
      skillDir: "/roles/reviewer",
      workflow: "/roles/reviewer/SKILL.md",
      selfCheck: null,
      reviewerHandoff: null,
      variants: {},
    };
    const opts = {
      ...f.opts,
      roles: { roles: [reviewer], defaultReviewer: null, director: { kind: "claude", skillDir: null, exists: false }, warnings: [] },
    };
    const admission = createProjectAdmission({
      opts,
      projectConcurrency: f.concurrency,
      watchCards,
    });
    const action = { identifier: "T-2", agent: "Reviewer", reason: "ready" };
    const card = {
      id: "uuid-2",
      identifier: "T-2",
      project: "P",
      review_of: "T-1",
      review_round: 1,
    };
    assert.equal((await admission.admit(action, card)).ok, true);
    assert.deepEqual(watched, [["T-2", "T-1"]], "one registration, the review card and its original");
    const dispatch = createQueueDispatch({
      opts,
      config: { reviewers: [] },
      stateDir: f.dir,
      admission,
    });
    assert.equal((await dispatch(action, card)).ok, true);
    const [entry] = readCards(f.dir).value.cards;
    assert.equal(entry.role, "reviewer");
    assert.equal(entry.target_dir, f.app);
    assert.equal(entry.task_id, "uuid-2");
    assert.equal(entry.review_of, "T-1");
    assert.equal(entry.review_round, 1);
    assert.match(entry.handoff, /^Review card: T-2; card under review: T-1 \(round 1\)\./);
    assert.match(entry.handoff, /Step 0 — the review_not_ready check/);
    assert.match(entry.handoff, /taskctl issue get T-1 --json <flags>/);
    assert.match(entry.handoff, /taskctl issue deliver T-2 --report-file - <flags>/);
    assert.match(entry.handoff, /VERDICT: APPROVE/);
    assert.doesNotMatch(entry.handoff, /Review brief:|Original brief:/);
    assert.deepEqual(watched, [["T-2", "T-1"]], "the claim event refreshes it; no second export");
  });

  it("refuses a review card whose assignee is not a reviewer-lane role", async () => {
    const f = fixture();
    const jobs = {
      id: "jobs",
      agent: "Jobs",
      nativeAgent: "jobs",
      lanes: ["worker"],
      title: "Product design",
      installedOn: ["claude"],
      platform: "claude",
      skillDir: "/roles/jobs",
      workflow: "/roles/jobs/SKILL.md",
      selfCheck: null,
      reviewerHandoff: null,
      variants: {},
    };
    const opts = {
      ...f.opts,
      roles: { roles: [jobs], defaultReviewer: null, director: { kind: "claude", skillDir: null, exists: false }, warnings: [] },
    };
    const admission = createProjectAdmission({
      opts,
      projectConcurrency: f.concurrency,
      watchCards: f.watchCards,
    });
    const action = { identifier: "T-3", agent: "Jobs", reason: "ready" };
    const card = {
      id: "uuid-3",
      identifier: "T-3",
      project: "P",
      review_of: "T-1",
      review_round: 1,
    };
    assert.equal((await admission.admit(action, card)).ok, true);
    const dispatch = createQueueDispatch({
      opts,
      config: { reviewers: [] },
      stateDir: f.dir,
      admission,
    });
    const result = await dispatch(action, card);
    assert.equal(result.ok, false);
    assert.match(result.error, /reviewer-lane/);
    assert.equal(readCards(f.dir).value.cards.length, 0, "nothing was queued");
  });

  it("defers an unmapped project before the claim", async () => {
    const f = fixture();
    const admission = createProjectAdmission({ opts: f.opts, projectConcurrency: f.concurrency, watchCards: f.watchCards });
    const verdict = await admission.admit(
      { identifier: "T-3", agent: "alice" },
      { identifier: "T-3", project: "other" },
    );
    assert.equal(verdict.ok, false);
    assert.match(verdict.why, /UNMAPPED|no local directory/);
    assert.equal(admission.dirFor("T-3"), null, "nothing was admitted");
  });

  it("defers a card that names no project", async () => {
    const f = fixture();
    const admission = createProjectAdmission({ opts: f.opts, projectConcurrency: f.concurrency, watchCards: f.watchCards });
    const verdict = await admission.admit({ identifier: "T-4", agent: "alice" }, { identifier: "T-4" });
    assert.equal(verdict.ok, false);
    assert.match(verdict.why, /no project/);
  });

  it("counts live and queued work against the per-project cap", async () => {
    const f = fixture();
    const watched = [];
    const watchCards = (cards) => {
      watched.push(cards.map((entry) => entry.ref));
      return { ok: true, running: true };
    };
    const full = createProjectAdmission({
      opts: f.opts,
      projectConcurrency: 1,
      liveByDir: new Map([[f.app, 1]]),
      watchCards,
    });
    const verdict = await full.admit({ identifier: "T-5", agent: "alice" }, { identifier: "T-5", project: "P" });
    assert.equal(verdict.ok, false);
    assert.match(verdict.why, /concurrency cap/);

    const queued = createProjectAdmission({
      opts: f.opts,
      projectConcurrency: 1,
      queuedByDir: new Map([[f.app, 1]]),
      watchCards,
    });
    assert.equal(
      (await queued.admit({ identifier: "T-6", agent: "alice" }, { identifier: "T-6", project: "P" })).ok,
      false,
    );
    assert.deepEqual(watched, [], "a card at its cap is not registered");
  });

  it("admits at most the project cap within one pass", async () => {
    const f = fixture();
    const admission = createProjectAdmission({
      opts: f.opts,
      projectConcurrency: 1,
      watchCards: f.watchCards,
    });
    const card = (id) => ({ identifier: id, project: "P" });
    assert.equal((await admission.admit(card("T-7"), card("T-7"))).ok, true);
    assert.equal((await admission.admit(card("T-8"), card("T-8"))).ok, false);
  });

  it("registers the brief before the claim, and defers unclaimed if it fails", async () => {
    const f = fixture();
    const order = [];
    const admission = createProjectAdmission({
      opts: f.opts,
      projectConcurrency: f.concurrency,
      watchCards: (cards) => {
        order.push(`watch:${cards[0].ref}`);
        return { ok: true, running: true };
      },
    });
    const card = { id: "uuid-1", identifier: "T-1", project: "P", title: "do it" };
    const result = await runPollTick({
      agents: ["alice"],
      registry: { running: {} },
      config: {},
      readCandidates: () => [{ ...card, agent: "alice", reason: "ready" }],
      claim: async () => {
        order.push("claim");
        return { ok: true };
      },
      dispatch: async () => {
        order.push("dispatch");
        return { ok: true };
      },
      admit: admission.admit,
      now: () => "2026-10-22T00:00:00.000Z",
      log: () => {},
    });
    assert.equal(result.claimed, 1);
    assert.deepEqual(order, ["watch:T-1", "claim", "dispatch"]);

    const failed = createProjectAdmission({
      opts: f.opts,
      projectConcurrency: f.concurrency,
      watchCards: () => ({ ok: false, error: "disk full" }),
    });
    const touched = [];
    const second = await runPollTick({
      agents: ["alice"],
      registry: { running: {} },
      config: {},
      readCandidates: () => [{ ...card, identifier: "T-9", agent: "alice" }],
      claim: async (id) => {
        touched.push(id);
        return { ok: true };
      },
      dispatch: async () => {
        touched.push("dispatch");
        return { ok: true };
      },
      admit: failed.admit,
      now: () => "2026-10-22T00:00:00.000Z",
      log: () => {},
    });
    assert.equal(second.deferred, 1);
    assert.equal(second.claimed, 0);
    assert.deepEqual(touched, [], "no claim and no dispatch");
    assert.equal(failed.dirFor("T-9"), null, "nothing was admitted");
  });

  it("defers a card whose brief is already terminal", async () => {
    const f = fixture();
    const admission = createProjectAdmission({
      opts: f.opts,
      projectConcurrency: 1,
      watchCards: () => ({ ok: true, running: false, reason: "terminal" }),
    });
    const verdict = await admission.admit(
      { identifier: "T-10", agent: "alice" },
      { identifier: "T-10", project: "P" },
    );
    assert.equal(verdict.ok, false);
    assert.match(verdict.why, /already terminal/);
    assert.equal(admission.dirFor("T-10"), null);
  });

  it("gives the project slot back when a claim is refused", async () => {
    const f = fixture(1);
    const admission = createProjectAdmission({
      opts: f.opts,
      projectConcurrency: 1,
      watchCards: () => ({ ok: true, running: true }),
      stopWatch: async () => ({ ok: true, stopped: true }),
    });
    assert.equal((await admission.admit({ identifier: "T-20", agent: "alice" }, { identifier: "T-20", project: "P" })).ok, true);
    assert.equal((await admission.admit({ identifier: "T-21", agent: "alice" }, { identifier: "T-21", project: "P" })).ok, false);
    await admission.release("T-20");
    assert.equal(
      (await admission.admit({ identifier: "T-22", agent: "alice" }, { identifier: "T-22", project: "P" })).ok,
      true,
      "the refused claim returned its slot",
    );
  });

  it("records only an owned registration for release, addressed by a registered card", async () => {
    const f = fixture();
    const stopped = [];
    const reviewPath = join(f.app, ".meerkat", "T-2", "card.md");
    const watchCards = () => ({
      ok: true,
      owned: true,
      running: true,
      registrationId: "reg-review",
      // The hub registered only the review card: the original was covered by a
      // live detached registration made when it was dispatched.
      cards: [{ ref: "T-2", identifier: "T-2", task_id: "uuid-2", status: "todo", path: reviewPath }],
    });
    const admission = createProjectAdmission({
      opts: f.opts,
      projectConcurrency: f.concurrency,
      watchCards,
      stopWatch: async (target) => {
        stopped.push(target);
        return { ok: true, stopped: true };
      },
    });
    const card = { id: "uuid-2", identifier: "T-2", project: "P", review_of: "T-1", review_round: 1 };
    assert.equal((await admission.admit({ identifier: "T-2", agent: "jobs" }, card)).ok, true);
    await admission.release("T-2");
    assert.deepEqual(
      stopped,
      [{ ref: "T-2", out: reviewPath }],
      "release addresses the card the hub registered, not the covered original",
    );
  });

  it("does not release a registration this pass did not create", async () => {
    const f = fixture(1);
    const stopped = [];
    const admission = createProjectAdmission({
      opts: f.opts,
      projectConcurrency: 1,
      watchCards: () => ({
        ok: true,
        owned: false,
        reused: true,
        running: true,
        reason: "covered",
        registrationId: null,
        cards: [],
      }),
      stopWatch: async (target) => {
        stopped.push(target);
        return { ok: true, stopped: true };
      },
    });
    const card = { identifier: "T-3", project: "P", review_of: "T-1" };
    assert.equal((await admission.admit({ identifier: "T-3", agent: "jobs" }, card)).ok, true);
    await admission.release("T-3");
    assert.deepEqual(stopped, [], "a covered registration belongs to another owner");
    assert.equal(
      (await admission.admit({ identifier: "T-4", agent: "alice" }, { identifier: "T-4", project: "P" })).ok,
      true,
      "release still gives the project slot back",
    );
  });

  it("admits and enqueues a review card whose original is already watched", async () => {
    const f = fixture();
    const reviewPath = join(f.app, ".meerkat", "T-5", "card.md");
    const reviewer = {
      id: "reviewer",
      agent: "Reviewer",
      nativeAgent: "reviewer",
      lanes: ["reviewer"],
      title: "Independent reviewer",
      installedOn: ["claude"],
      platform: "claude",
      skillDir: "/roles/reviewer",
      workflow: "/roles/reviewer/SKILL.md",
      selfCheck: null,
      reviewerHandoff: null,
      variants: {},
    };
    const opts = {
      ...f.opts,
      roles: { roles: [reviewer], defaultReviewer: null, director: { kind: "claude", skillDir: null, exists: false }, warnings: [] },
    };
    const admission = createProjectAdmission({
      opts,
      projectConcurrency: f.concurrency,
      watchCards: () => ({
        ok: true,
        owned: true,
        running: true,
        registrationId: "reg-review",
        cards: [{ ref: "T-5", identifier: "T-5", task_id: "uuid-5", status: "todo", path: reviewPath }],
      }),
    });
    const card = { id: "uuid-5", identifier: "T-5", project: "P", review_of: "T-1", review_round: 1 };
    const dispatch = createQueueDispatch({
      opts,
      config: { reviewers: [] },
      stateDir: f.dir,
      admission,
    });
    const result = await runPollTick({
      agents: ["Reviewer"],
      registry: { running: {} },
      config: {},
      readCandidates: () => [{ ...card, agent: "Reviewer", reason: "ready" }],
      claim: async () => ({ ok: true }),
      dispatch,
      admit: admission.admit,
      now: () => "2026-10-22T00:00:00.000Z",
      log: () => {},
    });
    assert.equal(result.claimed, 1);
    assert.equal(result.deferred, 0, "a covered original does not defer the review");
    assert.equal(result.spawned, 1);
    const [entry] = readCards(f.dir).value.cards;
    assert.equal(entry.card, "T-5");
    assert.equal(entry.role, "reviewer");
  });

  it("releases the registration when the claim is refused", async () => {
    const released = [];
    const result = await runPollTick({
      agents: ["alice"],
      registry: { running: {} },
      config: {},
      readCandidates: () => [{ identifier: "T-11", agent: "alice", project: "P", reason: "ready" }],
      claim: async () => ({ ok: false, error: "CLAIM_CONFLICT" }),
      dispatch: async () => {
        throw new Error("a refused claim must not dispatch");
      },
      admit: async () => ({ ok: true }),
      release: async (identifier) => {
        released.push(identifier);
      },
      now: () => "2026-10-22T00:00:00.000Z",
      log: () => {},
    });
    assert.equal(result.conflicts, 1);
    assert.deepEqual(released, ["T-11"]);
  });

  it("writes nothing in dry-run", async () => {
    const f = fixture();
    const opts = { ...f.opts, dryRun: true };
    const watchCalls = [];
    const admission = createProjectAdmission({
      opts,
      projectConcurrency: f.concurrency,
      watchCards: (cards) => {
        watchCalls.push(cards);
        return { ok: true, running: true };
      },
    });
    const action = { identifier: "T-9", agent: "alice" };
    const card = { identifier: "T-9", project: "P" };
    await admission.admit(action, card);
    assert.deepEqual(watchCalls, [], "dry-run registers no watch");
    const dispatch = createQueueDispatch({ opts, config: {}, stateDir: f.dir, admission });
    const outcome = await dispatch(action, card);
    assert.equal(outcome.ok, true);
    assert.equal(outcome.dryRun, true);
    assert.equal(readCards(f.dir).value.cards.length, 0);
  });
});

describe("the tick runs the passes in-process", () => {
  function fakeClaude(dir) {
    const bin = join(dir, "bin");
    const record = join(dir, "args.txt");
    writeFakeCli(
      bin,
      "claude",
      'import { writeFileSync } from "node:fs";\nwriteFileSync(process.env.TP_FAKE_CLAUDE, process.argv.slice(2).join("\\n") + "\\n", "utf8");',
    );
    return { bin, record, env: { TP_FAKE_CLAUDE: record, PATH: prependPath(bin) } };
  }

  function tickArgs(dir, extra = []) {
    // Pin discovery to this temp home: the poll must scan the seeded role, not a
    // developer's installed skill tree.
    const home = join(dir, "home");
    seedRole(home, "claude", "worker", "Worker");
    return [
      "--continue-only", "--once",
      "--actor-kind", "claude", "--agent", "alice",
      "--home", home,
      "--repo", dir, "--state", join(dir, "state.json"), "--log", join(dir, "log"),
      "--continue-state", join(dir, "continue.state.json"),
      "--config", join(dir, ".env.claude"),
      ...extra,
    ];
  }

  it("runs patrol, workflow and poll and spawns no agent", () => {
    const dir = tempDir("tp-tick-inprocess-");
    const fake = fakeClaude(dir);
    const { script, record } = sentinelCli(dir);
    writeLivePool(dir);
    const run = runSupervisor(tickArgs(dir, ["--cli", script]), {
      ...fake.env,
      TP_SENTINEL: record,
    });
    assert.equal(run.status, 0, run.stderr);
    const boardCalls = calls(record).map((argv) => argv.join(" "));
    assert.ok(boardCalls.some((line) => line.includes("issue candidates")), "poll scanned");
    assert.ok(boardCalls.some((line) => line.includes("issue reconcile") || line.includes("issue list")), "workflow/patrol read");
    assert.equal(existsSync(fake.record), false, "the supervisor must not spawn an agent");
    assert.equal(existsSync(join(dir, "continue.state.json")), false, "the tick lock is released");
  });

  it("runs the tick even with --resident=no", () => {
    const dir = tempDir("tp-tick-resident-no-");
    const fake = fakeClaude(dir);
    const { script, record } = sentinelCli(dir);
    writeLivePool(dir);
    const run = runSupervisor(tickArgs(dir, ["--resident=no", "--cli", script]), {
      ...fake.env,
      TP_SENTINEL: record,
    });
    assert.equal(run.status, 0, run.stderr);
    assert.ok(calls(record).length > 0, "the deterministic passes still run");
  });

  it("notifies once per cadence that dispatch is paused", () => {
    const dir = tempDir("tp-tick-notify-");
    const fake = fakeClaude(dir);
    const { script } = sentinelCli(dir);
    const out = join(dir, "notify.json");
    const notifier = join(dir, "notify.mjs");
    writeFileSync(
      notifier,
      [
        'import { readFileSync, writeFileSync } from "node:fs";',
        'writeFileSync(process.env.TP_NOTIFY_OUT, readFileSync(0, "utf8"));',
      ].join("\n"),
      "utf8",
    );
    const run = runSupervisor(
      tickArgs(dir, ["--cli", script, "--notify", `${process.execPath} ${notifier}`]),
      { ...fake.env, TP_NOTIFY_OUT: out },
    );
    assert.equal(run.status, 0, run.stderr);
    const alert = JSON.parse(readFileSync(out, "utf8"));
    assert.equal(alert.kind, "no_resident");
    assert.match(alert.message, /dispatch is paused/);
  });

  it("skips while a live tick holds the lock", () => {
    const dir = tempDir("tp-tick-lock-");
    const { script, record } = sentinelCli(dir);
    const lock = join(dir, "continue.state.json");
    writeFileSync(lock, JSON.stringify({ version: 1, pid: process.pid, startedAt: new Date().toISOString() }));
    const run = runSupervisor(tickArgs(dir, ["--cli", script]), { TP_SENTINEL: record });
    assert.equal(run.status, 0, run.stderr);
    assert.match(run.stderr, /still running/);
    assert.deepEqual(calls(record), [], "no pass runs while another tick holds the lock");
  });
});

// ---------------------------------------------------------------------------
// The crash boundary every entry installs
// ---------------------------------------------------------------------------

describe("the loop entries install the crash boundary", () => {
  const ENTRIES = ["supervisor.mjs", "passes.mjs", "subscribe.mjs", "status.mjs", "console.mjs"];

  it("installs it inside the entry-point block, before main() can run", () => {
    for (const entry of ENTRIES) {
      const source = readFileSync(join(ROOT, "src", "orchestrator", entry), "utf8");
      assert.match(
        source,
        /import \{[^}]*\binstallEntryCrashGuard\b[^}]*\} from "\.\.\/foundation\/crash-guard\.mjs";/,
        `${entry} does not import the crash guard`,
      );
      const blockAt = source.indexOf("if (isEntryPoint(import.meta.url))");
      const guardAt = source.indexOf("installEntryCrashGuard(");
      const mainAt = source.indexOf("main(process.argv.slice(2)).then");
      assert.ok(blockAt !== -1, `${entry} has no entry-point block`);
      assert.ok(guardAt !== -1, `${entry} never installs the crash guard`);
      assert.ok(
        blockAt < guardAt,
        `${entry} installs the guard on import; importing an entry must change nothing`,
      );
      assert.ok(mainAt > guardAt, `${entry} runs main() before the guard is installed`);
    }
  });
});

// ---------------------------------------------------------------------------
// Per-card worktree admission
// ---------------------------------------------------------------------------

describe("worktree admission", () => {
  function fixture() {
    const dir = tempDir("tp-worktree-admission-");
    const app = join(dir, "app");
    mkdirSync(join(app, ".git"), { recursive: true });
    const projectsJson = join(dir, "projects.json");
    writeFileSync(projectsJson, JSON.stringify({ projects: [{ project: "P", local_path: app }] }));
    return {
      dir,
      app,
      opts: { projectsJson, actorKind: "claude", dryRun: false },
      watchCards: () => ({ ok: true, running: true }),
    };
  }

  const gitRunner = (calls) => (cmd, argv) => {
    calls.push(argv);
    if (argv.includes("rev-parse")) return { status: 0, stdout: "dev\n", stderr: "" };
    return { status: 0, stdout: "", stderr: "" };
  };

  const admissionFor = (f, runGit) =>
    createProjectAdmission({
      opts: f.opts,
      projectConcurrency: 2,
      stateDir: f.dir,
      workspaceMode: "worktree",
      runGit,
      watchCards: f.watchCards,
    });

  it("admits a worker into its own worktree and records the lane", async () => {
    const f = fixture();
    const calls = [];
    const admission = admissionFor(f, gitRunner(calls));
    const action = { identifier: "T-1", agent: "alice" };
    const card = { id: "u1", identifier: "T-1", project: "P", delivery_round: 1, title: "Fix the rail" };
    assert.equal((await admission.admit(action, card)).ok, true);

    const wt = join(f.app, ".worktrees", "T-1-fix-the-rail");
    assert.equal(admission.dirFor("T-1"), wt);
    const record = findWorkspace(f.dir, { identifier: "T-1", round: 1 });
    assert.equal(record.path, wt);
    assert.equal(record.branch, "lane/T-1-fix-the-rail");
    assert.equal(record.project_dir, f.app);
    assert.ok(calls.some((argv) => argv.includes("worktree") && argv.includes("add")));

    const dispatch = createQueueDispatch({
      opts: f.opts,
      config: { reviewers: [] },
      stateDir: f.dir,
      admission,
    });
    assert.equal((await dispatch(action, card)).ok, true);
    const [entry] = readCards(f.dir).value.cards;
    assert.equal(entry.target_dir, wt, "the worker runs in the worktree");
    assert.equal(entry.project_dir, f.app, "the project checkout stays the role root");
    assert.equal(entry.workspace.branch, "lane/T-1-fix-the-rail");
    assert.equal(entry.round, 1);
  });

  it("defers instead of falling back when the worktree cannot be created", async () => {
    const f = fixture();
    const runGit = (cmd, argv) =>
      argv.includes("rev-parse")
        ? { status: 0, stdout: "dev\n", stderr: "" }
        : { status: 1, stdout: "", stderr: "fatal: nope" };
    const admission = admissionFor(f, runGit);
    const result = await admission.admit(
      { identifier: "T-2", agent: "alice" },
      { identifier: "T-2", project: "P", delivery_round: 1 },
    );
    assert.equal(result.ok, false);
    assert.match(result.why, /WORKSPACE_CREATE_FAILED/);
    assert.equal(result.code, "ADMISSION_WORKSPACE", "the ledger code is the enum member (TP-0601)");
    assert.equal(result.accounted, true);
    assert.equal(admission.dirFor("T-2"), null);
    assert.equal(findWorkspace(f.dir, { identifier: "T-2" }), null, "nothing is registered");
  });

  it("reproduces TP-0009: a missing previous lane branch falls back and admits", async () => {
    const f = fixture();
    upsertWorkspaceRecord(f.dir, {
      identifier: "T-3",
      round: 1,
      path: join(f.app, ".worktrees", "T-3"),
      branch: "lane/T-3",
      project_dir: f.app,
    });
    const refAware = (cmd, argv) => {
      const key = argv.join(" ");
      if (key.includes("rev-parse --verify --quiet")) {
        return { status: 1, stdout: "", stderr: "" };
      }
      if (key.includes("rev-parse --abbrev-ref HEAD")) {
        return { status: 0, stdout: "dev\n", stderr: "" };
      }
      return { status: 0, stdout: "", stderr: "" };
    };
    const admission = admissionFor(f, refAware);
    const result = await admission.admit(
      { identifier: "T-3", agent: "alice" },
      { identifier: "T-3", project: "P", delivery_round: 2 },
    );
    assert.equal(result.ok, true, "a dead previous branch no longer blocks admission");
    const record = findWorkspace(f.dir, { identifier: "T-3", round: 2 });
    assert.equal(record.base_ref, "dev", "the missing previous branch is not used");
    assert.equal(record.branch, "lane/T-3-r2");
  });

  it("names ADMISSION_WORKSPACE when the worktree cannot be created (TP-0601)", async () => {
    const f = fixture();
    const runGit = (cmd, argv) =>
      argv.includes("rev-parse")
        ? { status: 0, stdout: "dev\n", stderr: "" }
        : { status: 1, stdout: "", stderr: "fatal: nope" };
    const admission = admissionFor(f, runGit);
    const result = await admission.admit(
      { identifier: "T-2", agent: "alice" },
      { identifier: "T-2", project: "P", delivery_round: 1 },
    );
    assert.equal(result.ok, false);
    assert.equal(result.code, "ADMISSION_WORKSPACE", "the ledger code is the enum member");
    assert.match(result.why, /WORKSPACE_CREATE_FAILED/, "the prose keeps which workspace cause");
  });

  it("fails a review admission when the original workspace is gone, never using the shared tree", async () => {
    const f = fixture();
    upsertWorkspaceRecord(f.dir, {
      identifier: "T-0",
      round: 1,
      path: join(f.app, ".worktrees", "T-0"),
      branch: "lane/T-0",
      project_dir: f.app,
    });
    const admission = admissionFor(f, gitRunner([]));
    const result = await admission.admit(
      { identifier: "R-1", agent: "alice" },
      {
        identifier: "R-1",
        project: "P",
        review_of: "T-0",
        review_round: 1,
        delivery_round: 1,
      },
    );
    assert.equal(result.ok, false);
    assert.equal(result.code, "ADMISSION_WORKSPACE", "the ledger code is the enum member (TP-0601)");
    assert.match(result.why, /WORKSPACE_REVIEW_TARGET_MISSING/, "the prose keeps which workspace cause");
    assert.equal(result.accounted, true);
    assert.equal(admission.dirFor("R-1"), null, "no shared-tree fallback");
  });

  it("routes a review into the original card's worktree", async () => {
    const f = fixture();
    const admission = admissionFor(f, gitRunner([]));
    await admission.admit(
      { identifier: "T-1", agent: "alice" },
      { identifier: "T-1", project: "P", delivery_round: 1 },
    );
    const worktree = admission.dirFor("T-1");
    // The injected git runner does not create the tree; the routing check is
    // about a usable checkout, so materialise one.
    mkdirSync(join(worktree, ".git"), { recursive: true });
    const review = await admission.admit(
      { identifier: "T-9", agent: "jobs" },
      { identifier: "T-9", project: "P", review_of: "T-1", review_round: 1 },
    );
    assert.equal(review.ok, true);
    assert.equal(admission.dirFor("T-9"), worktree, "the reviewer sees the delivered tree");
  });

  it("keeps shared mode for a directory that is not inside a work tree", async () => {
    const f = fixture();
    rmSync(join(f.app, ".git"), { recursive: true, force: true });
    const notGit = (cmd, argv) =>
      argv.includes("--is-inside-work-tree")
        ? { status: 128, stdout: "", stderr: "fatal: not a git repository" }
        : { status: 0, stdout: "dev\n", stderr: "" };
    const admission = admissionFor(f, notGit);
    const result = await admission.admit(
      { identifier: "T-6", agent: "alice" },
      { identifier: "T-6", project: "P", delivery_round: 1 },
    );
    assert.equal(result.ok, true, result.why);
    assert.equal(admission.dirFor("T-6"), f.app, "no lane: the project directory is the only target");
    assert.equal(findWorkspace(f.dir, { identifier: "T-6" }), null);
  });

  // The bug TP-0394 fixes: a project may be mapped to a repository
  // subdirectory (docs/projects.md allows any absolute local_path), where the
  // project directory has no `.git` of its own. Admission must still take the
  // worktree path — with real git, as the deployment runs.
  const gitAvailable = (() => {
    try {
      execFileSync("git", ["--version"], { stdio: "ignore" });
      return true;
    } catch {
      return false;
    }
  })();

  it("admits a project mapped to a repository subdirectory, with real git", { skip: !gitAvailable }, async () => {
    const dir = tempDir("tp-worktree-subdir-");
    const repo = join(dir, "repo");
    const project = join(repo, "sub");
    execFileSync("git", ["init", "-q", "-b", "dev", repo]);
    execFileSync("git", ["-C", repo, "config", "user.email", "test@example.com"]);
    execFileSync("git", ["-C", repo, "config", "user.name", "Test"]);
    writeFileSync(join(repo, ".gitignore"), ".worktrees/\n");
    mkdirSync(project, { recursive: true });
    writeFileSync(join(project, "a.txt"), "a\n");
    execFileSync("git", ["-C", repo, "add", "-A"]);
    execFileSync("git", ["-C", repo, "commit", "-q", "-m", "base"]);

    const projectsJson = join(dir, "projects.json");
    writeFileSync(projectsJson, JSON.stringify({ projects: [{ project: "P", local_path: project }] }));
    const admission = createProjectAdmission({
      opts: { projectsJson, actorKind: "claude", dryRun: false },
      projectConcurrency: 2,
      stateDir: dir,
      workspaceMode: "worktree",
      watchCards: () => ({ ok: true, running: true }),
    });
    const action = { identifier: "T-5", agent: "alice" };
    const card = { id: "u5", identifier: "T-5", project: "P", delivery_round: 1, title: null };
    const result = await admission.admit(action, card);
    assert.equal(result.ok, true, result.why);

    const lane = join(project, ".worktrees", "T-5");
    assert.equal(admission.dirFor("T-5"), lane, "the worker runs in a lane, never the shared tree");
    const record = findWorkspace(dir, { identifier: "T-5", round: 1 });
    assert.equal(record.path, lane);
    assert.equal(record.branch, "lane/T-5");
    assert.equal(record.project_dir, project, "the project directory itself is not a checkout root");
    assert.equal(existsSync(join(project, ".git")), false, "nothing was faked into the project directory");
    assert.equal(
      execFileSync("git", ["-C", lane, "rev-parse", "--abbrev-ref", "HEAD"], { encoding: "utf8" }).trim(),
      "lane/T-5",
      "the lane branch exists in a real repository",
    );
  });
});

describe("poll deferral accounting", () => {
  const card = { identifier: "T-1", project: "P", delivery_round: 2 };
  const base = (overrides = {}) => ({
    agents: ["alice"],
    registry: { running: {} },
    config: {},
    readCandidates: () => [{ ...card, agent: "alice", reason: "ready" }],
    claim: async () => ({ ok: true }),
    dispatch: async () => ({ ok: true }),
    now: () => "2026-10-22T00:00:00.000Z",
    log: () => {},
    ...overrides,
  });

  it("counts a card-scoped admission failure and clears it on success", async () => {
    const recorded = [];
    const cleared = [];
    const failing = await runPollTick(
      base({
        admit: async () => ({
          ok: false,
          why: "WORKSPACE_CREATE_FAILED: x",
          code: "WORKSPACE_CREATE_FAILED",
          accounted: true,
        }),
        recordDefer: (id, failure) => recorded.push({ id, failure }),
        clearDeferral: (id) => cleared.push(id),
      }),
    );
    assert.equal(failing.deferred, 1);
    assert.deepEqual(recorded, [
      {
        id: "T-1",
        failure: {
          code: "WORKSPACE_CREATE_FAILED",
          reason: "WORKSPACE_CREATE_FAILED: x",
          round: 2,
          version: null,
        },
      },
    ]);
    assert.deepEqual(cleared, []);

    const ok = await runPollTick(
      base({
        admit: async () => ({ ok: true }),
        recordDefer: (id, failure) => recorded.push({ id, failure }),
        clearDeferral: (id) => cleared.push(id),
      }),
    );
    assert.equal(ok.claimed, 1);
    assert.deepEqual(cleared, ["T-1"]);
  });

  it("does not count backpressure or a terminal card", async () => {
    const recorded = [];
    const defer = (admitted) =>
      runPollTick(
        base({
          admit: async () => admitted,
          recordDefer: (id, failure) => recorded.push({ id, failure }),
        }),
      );
    await defer({
      ok: false,
      why: "project P is at its concurrency cap",
      code: "ADMISSION_CONCURRENCY_CAP",
      accounted: false,
    });
    await defer({
      ok: false,
      why: "card is already terminal (terminal)",
      code: "ADMISSION_CARD_TERMINAL",
      accounted: false,
    });
    assert.deepEqual(recorded, []);
  });

  it("does not count a claim-budget defer", async () => {
    const recorded = [];
    const result = await runPollTick(
      base({
        limit: 0,
        admit: async () => {
          throw new Error("admit must not run when the budget is zero");
        },
        recordDefer: (id, failure) => recorded.push({ id, failure }),
      }),
    );
    assert.equal(result.deferred, 1);
    assert.deepEqual(recorded, []);
  });

  it("parks a dispatch failure at three, while an admission failure waits for five", async () => {
    const held = [];
    const runFor = (code, count) =>
      runPollTick(
        base({
          admit: async () => ({ ok: false, why: "x", code, accounted: true }),
          recordDefer: () => ({ count, code, reason: "x" }),
          holdCard: async (id, payload) => {
            held.push({ id, code: payload.code });
            return { ok: true };
          },
          clearDeferral: () => {},
        }),
      );
    await runFor("DISPATCH_FAILED", 3);
    assert.deepEqual(
      held,
      [{ id: "T-1", code: "DISPATCH_FAILED" }],
      "the documented dispatch-failure bound is three",
    );
    await runFor("ADMISSION_FAILED", 3);
    assert.equal(held.length, 1, "an admission streak at three keeps retrying");
    await runFor("ADMISSION_FAILED", 5);
    assert.equal(held.length, 2, "admission holds at five");
  });

  // TP-0146 P0.5: a refused Worker fallback reassignment used to be retried
  // forever with no counter behind it.
  it("counts a refused Worker reassignment and parks at five", async () => {
    const recorded = [];
    const held = [];
    const refused = (count) =>
      runPollTick(
        base({
          readCandidates: () => [
            {
              identifier: "T-1",
              project: "P",
              delivery_round: 2,
              agent: "alice",
              reason: "ready",
              reassign: { to: "bob", reason: "Worker fallback" },
            },
          ],
          admit: async () => ({ ok: true }),
          reassign: async () => ({ ok: false, error: "VERSION_CONFLICT" }),
          release: async () => {},
          recordDefer: (id, failure) => {
            recorded.push({ id, failure });
            return { count, code: failure.code, reason: failure.reason };
          },
          holdCard: async (id, payload) => {
            held.push({ id, code: payload.code });
            return { ok: true };
          },
          clearDeferral: () => {},
        }),
      );
    await refused(4);
    assert.deepEqual(held, [], "four refusals keep retrying");
    assert.equal(recorded[0].failure.code, "REASSIGN_FAILED");
    await refused(5);
    assert.deepEqual(held, [{ id: "T-1", code: "REASSIGN_FAILED" }]);
  });

  // TP-0146 P0.6: a claim whose hand-back fails is still `in_progress`; the
  // loop must park it rather than leave an ownerless claim behind.
  it("holds the card when the claim cannot be handed back", async () => {
    const held = [];
    const recorded = [];
    await runPollTick(
      base({
        admit: async () => ({ ok: true }),
        dispatch: async () => ({ ok: false, error: "spawn failed" }),
        release: async () => {},
        moveBack: async () => ({ ok: false, error: "board unavailable" }),
        recordDefer: (id, failure) => {
          recorded.push({ id, failure });
          return { count: 1, code: failure.code, reason: failure.reason };
        },
        holdCard: async (id, payload) => {
          held.push({ id, code: payload.code });
          return { ok: true };
        },
      }),
    );
    assert.deepEqual(held, [{ id: "T-1", code: "CLAIM_RELEASE_FAILED" }]);
    assert.deepEqual(recorded[0].failure, {
      code: "CLAIM_RELEASE_FAILED",
      reason: "board unavailable",
      round: 2,
      version: null,
    });
  });

  // TP-0146 P0.7: a hold write that fails must stay visible in the deferral
  // ledger without changing the bound that produced it.
  it("records a hold-write failure and alerts instead of dropping it", async () => {
    const recorded = [];
    const lines = [];
    const first = { count: 3, code: "DISPATCH_FAILED", reason: "spawn failed", round: 2, version: null };
    await runPollTick(
      base({
        admit: async () => ({ ok: true }),
        dispatch: async () => ({ ok: false, error: "spawn failed" }),
        release: async () => {},
        moveBack: async () => ({ ok: true }),
        recordDefer: (id, failure) => {
          recorded.push({ id, failure });
          return recorded.length === 1 ? first : { count: 4, code: failure.code, reason: failure.reason };
        },
        holdCard: async () => ({ ok: false, error: "move refused" }),
        log: (line) => lines.push(line),
      }),
    );
    assert.equal(recorded.length, 2, "the failed hold is recorded, not dropped");
    assert.deepEqual(recorded[1].failure, {
      code: "DISPATCH_FAILED",
      reason: "hold failed: move refused",
      round: 2,
      version: null,
    });
    assert.ok(lines.some((line) => /could not park the card/.test(line)));
  });

  // TP-0146 P0.8: losing a claim CAS is ordinary competition. It is counted on
  // its own field so it cannot advance the shared failure streak toward a hold.
  it("counts claim refusals without touching the handoff streak", async () => {
    const refusals = [];
    const recorded = [];
    const held = [];
    const result = await runPollTick(
      base({
        admit: async () => ({ ok: true }),
        claim: async () => ({ ok: false, error: "VERSION_CONFLICT" }),
        release: async () => {},
        recordDefer: (id, failure) => {
          recorded.push({ id, failure });
          return { count: 1, code: failure.code };
        },
        recordClaimRefusal: (id, failure) => refusals.push({ id, failure }),
        holdCard: async () => {
          held.push(1);
          return { ok: true };
        },
      }),
    );
    assert.equal(result.conflicts, 1);
    assert.deepEqual(recorded, [], "a refusal is not a handoff failure");
    assert.deepEqual(refusals, [
      { id: "T-1", failure: { reason: "VERSION_CONFLICT", round: 2, version: null } },
    ]);
    assert.deepEqual(held, [], "competition never holds a card");
  });

  // TP-0852: if a project is paused/archived between `candidates` and `claim`,
  // `PROJECT_NOT_ACTIVE` skips cleanly without recording a conflict or deferral.
  it("skips cleanly when claim returns PROJECT_NOT_ACTIVE without recording a refusal or deferral", async () => {
    const refusals = [];
    const recorded = [];
    const released = [];
    const result = await runPollTick(
      base({
        admit: async () => ({ ok: true }),
        claim: async () => ({ ok: false, code: "PROJECT_NOT_ACTIVE", error: "Cannot claim a task in a paused or archived project." }),
        release: async (id) => released.push(id),
        recordDefer: (id, failure) => {
          recorded.push({ id, failure });
          return { count: 1, code: failure.code };
        },
        recordClaimRefusal: (id, failure) => refusals.push({ id, failure }),
      }),
    );
    assert.equal(result.claimed, 0);
    assert.equal(result.conflicts, 0);
    assert.deepEqual(recorded, []);
    assert.deepEqual(refusals, []);
    assert.deepEqual(released, ["T-1"]);
  });

  it("releases the reservation when dispatch fails", async () => {
    const released = [];
    const result = await runPollTick(
      base({
        admit: async () => ({ ok: true }),
        dispatch: async () => ({ ok: false, error: "spawn failed" }),
        release: async (id) => released.push(id),
      }),
    );
    assert.equal(result.failed, 1);
    assert.deepEqual(released, ["T-1"]);
  });
});

// ---------------------------------------------------------------------------
// Patrol — the second admission site
// ---------------------------------------------------------------------------

describe("patrol admission settlement", () => {
  /**
   * A real deferral recorder plus the real board writes against a sentinel CLI:
   * the argv sequence is the evidence, the ledger is the count.
   */
  function settlementFixture() {
    const dir = tempDir("tp-patrol-settle-");
    const { script, record } = sentinelCli(dir);
    const opts = { cli: script, actorKind: "system", dryRun: false, cliEnv: { TP_SENTINEL: record } };
    const log = () => {};
    const stopped = [];
    const discarded = [];
    const deferrals = createDeferralRecorder({
      stateDir: dir,
      postComment: () => ({ ok: true }),
      log,
    });
    const input = {
      stateDir: dir,
      log,
      deferrals,
      hold: (id, payload) => holdCard(opts, log, id, payload),
      release: (id, payload) => releaseCard(opts, log, id, payload),
      stopWatch: async (owned) => { stopped.push(owned); },
      discard: (workspace) => { discarded.push(workspace); },
    };
    return { dir, record, input, stopped, discarded };
  }

  /** The board hold/release transitions this fixture made, as the argv tail from `issue`. */
  function moves(record) {
    return calls(record)
      .filter((call) => call.includes("issue") && (call.includes("hold") || call.includes("release")))
      .map((call) => call.slice(call.indexOf("issue")));
  }

  it("hands the claim back when a patrol dispatch is refused after the claim", async () => {
    const f = settlementFixture();
    const result = await settlePatrolDispatchFailure(f.input, {
      identifier: "T-1",
      reason: "no reviewer-lane executor",
      round: 1,
      owned: { ref: "T-1", out: "/tmp/T-1.md" },
      workspace: { identifier: "T-1", round: 1 },
      workspaceCreated: true,
    });
    assert.deepEqual(result, { ok: false });
    assert.deepEqual(moves(f.record), [
      ["issue", "release", "T-1", "--reason", "no reviewer-lane executor", "--file", "-"],
    ]);
    assert.equal(readDeferralLedger(f.dir).value.cards["T-1"].count, 1);
    assert.deepEqual(f.stopped, [{ ref: "T-1", out: "/tmp/T-1.md" }], "the watch is released");
    assert.deepEqual(f.discarded, [{ identifier: "T-1", round: 1 }], "the workspace is released");
  });

  it("parks a patrol card at the third post-claim dispatch failure", async () => {
    const f = settlementFixture();
    const settle = () =>
      settlePatrolDispatchFailure(f.input, { identifier: "T-1", reason: "still refused", round: 2 });
    await settle();
    await settle();
    assert.deepEqual(
      moves(f.record).map((call) => call[1]),
      ["release", "release"],
      "the first two failures hand the claim back",
    );
    await settle();
    const held = moves(f.record).at(-1);
    assert.deepEqual(held.slice(0, 3), ["issue", "hold", "T-1"]);
    assert.equal(held[held.indexOf("--blocked-reason") + 1], "resource");
    assert.equal(
      readDeferralLedger(f.dir).value.cards["T-1"],
      undefined,
      "a successful hold clears the streak",
    );
  });

  it("keeps the streak when the claim cannot be released and the hold also fails", async () => {
    const f = settlementFixture();
    const errors = [];
    const input = {
      ...f.input,
      log: (line, meta) => { if (meta?.level === "error") errors.push(line); },
      hold: async () => ({ ok: false, error: "move refused" }),
      release: async () => ({ ok: false, error: "board unavailable" }),
    };
    await settlePatrolDispatchFailure(input, {
      identifier: "T-1",
      reason: "denied",
      round: 1,
    });
    assert.match(errors.at(-1), /release and hold both failed for T-1/);
    // The release failure itself is a dispatch failure: the streak survives so
    // the next pass tries the hold again instead of restarting at one.
    const entry = readDeferralLedger(f.dir).value.cards["T-1"];
    assert.equal(entry.count, 1);
    assert.equal(entry.code, "DISPATCH_FAILED");
  });

  it("parks a patrol admission failure at five, not five hundred", async () => {
    const f = settlementFixture();
    const record = (n) =>
      recordPatrolAdmissionFailure(f.input, {
        identifier: "T-2",
        code: "ADMISSION_FAILED",
        reason: "workspace create failed",
        round: 1,
        version: 7,
        blockedReason: "external",
      });
    for (let n = 1; n <= 4; n += 1) {
      const result = await record(n);
      assert.equal(result.held, false, `attempt ${n} keeps retrying`);
    }
    assert.deepEqual(moves(f.record), [], "an admission failure never moves the card");
    const fifth = await record(5);
    assert.equal(fifth.held, true);
    const held = moves(f.record).at(-1);
    assert.deepEqual(held.slice(0, 3), ["issue", "hold", "T-2"]);
    assert.equal(held[held.indexOf("--blocked-reason") + 1], "external");
    assert.equal(readDeferralLedger(f.dir).value.cards["T-2"], undefined);
  });
});

// ---------------------------------------------------------------------------
// The fault-injection matrix, supervisor-tick surface (TP-0335)
// ---------------------------------------------------------------------------
//
// One cell per fault class, driven through the real `runContinue` tick (or, for
// the clock's own IO failure, the real one-shot ping entry). Each asserts the
// same three facts: the tick/process continues, exactly one structured record
// describes the injection, and no `process_crash` happened.

describe("continue — a failed pass is one record, not a dead tick (TP-0335 matrix)", () => {
  const opts = (dir, over = {}) => ({
    agents: ["alice"],
    actorKind: "claude",
    home: dir,
    repo: dir,
    state: join(dir, "supervisor.state.json"),
    continueState: join(dir, "continue.state.json"),
    continueInterval: 600,
    boardLimit: 50,
    cli: join(dir, "unused-cli.mjs"),
    ...over,
  });

  const recorder = () => {
    const logs = [];
    return { logs, log: (line, meta) => logs.push({ line, meta: meta ?? {} }) };
  };
  const errorsOf = (logs) => logs.filter((entry) => entry.meta.level === "error");
  const crashed = (logs) => logs.some((entry) => /process_crash/.test(entry.line));

  it("B1 · a synchronous throw in a pass is one error record and the next tick runs", async () => {
    const dir = tempDir("tp-tick-sync-");
    const first = recorder();
    const ran = [];
    const code = await runContinue(opts(dir), {
      runPatrol: () => {
        throw new Error("patrol threw");
      },
      runWorkflow: async () => ran.push("workflow"),
      runPoll: async () => ran.push("poll"),
      log: first.log,
    });

    assert.equal(code, 1, "the failed tick reports failure");
    assert.deepEqual(ran, [], "a throw ends that tick before workflow/poll");
    const errors = errorsOf(first.logs);
    assert.equal(errors.length, 1, JSON.stringify(first.logs));
    assert.match(errors[0].line, /tick: pass failed: patrol threw/);
    assert.equal(existsSync(join(dir, "continue.state.json")), false, "the tick lock is released");
    assert.equal(crashed(first.logs), false);

    // The next tick is a full one: all three passes, no error record.
    const second = recorder();
    const ranAgain = [];
    const codeAgain = await runContinue(opts(dir), {
      runPatrol: async () => ranAgain.push("patrol"),
      runWorkflow: async () => ranAgain.push("workflow"),
      runPoll: async () => ranAgain.push("poll"),
      log: second.log,
    });
    assert.equal(codeAgain, 0);
    assert.deepEqual(ranAgain, ["patrol", "workflow", "poll"]);
    assert.equal(errorsOf(second.logs).length, 0);
    assert.equal(crashed(second.logs), false);
  });

  it("B2 · a rejected pass promise is one error record and the next tick runs", async () => {
    const dir = tempDir("tp-tick-async-");
    const first = recorder();
    const ran = [];
    const code = await runContinue(opts(dir), {
      runPatrol: async () => ran.push("patrol"),
      runWorkflow: async () => {
        throw new Error("workflow rejected");
      },
      runPoll: async () => ran.push("poll"),
      log: first.log,
    });

    assert.equal(code, 1);
    assert.deepEqual(ran, ["patrol"], "the poll after the rejected workflow does not run");
    const errors = errorsOf(first.logs);
    assert.equal(errors.length, 1, JSON.stringify(first.logs));
    assert.match(errors[0].line, /tick: pass failed: workflow rejected/);
    assert.equal(existsSync(join(dir, "continue.state.json")), false, "the tick lock is released");
    assert.equal(crashed(first.logs), false);

    const second = recorder();
    const ranAgain = [];
    const codeAgain = await runContinue(opts(dir), {
      runPatrol: async () => ranAgain.push("patrol"),
      runWorkflow: async () => ranAgain.push("workflow"),
      runPoll: async () => ranAgain.push("poll"),
      log: second.log,
    });
    assert.equal(codeAgain, 0);
    assert.deepEqual(ranAgain, ["patrol", "workflow", "poll"]);
    assert.equal(errorsOf(second.logs).length, 0);
  });

  it("B4 · a malformed board response is one record and the next tick patrols", async () => {
    const dir = tempDir("tp-tick-malformed-");
    const bad = join(dir, "bad-cli.mjs");
    writeFileSync(bad, 'process.stdout.write("this is not a json envelope\\n");\n', "utf8");

    // The real patrol builds its own logger from `opts.log`; the structured
    // record is read back from that file, exactly as an operator would.
    const logLines = (path) =>
      existsSync(path) ? readFileSync(path, "utf8").split("\n").filter(Boolean) : [];
    const errorLines = (lines) => lines.filter((line) => /(^|\s)level=error(\s|$)/.test(line));

    const firstLog = join(dir, "supervisor-1.log");
    const ran = [];
    const code = await runContinue(opts(dir, { cli: bad, log: firstLog }), {
      runPatrol: (o, e) => runPatrolOnce(o, e),
      runWorkflow: async () => ran.push("workflow"),
      runPoll: async () => ran.push("poll"),
    });

    assert.equal(code, 0, "a failed pass does not fail the tick");
    assert.deepEqual(ran, ["workflow", "poll"], "the tick continues after patrol refuses");
    const firstLines = logLines(firstLog);
    const errors = errorLines(firstLines);
    assert.equal(errors.length, 1, firstLines.join("\n"));
    assert.match(errors[0], /patrol scan failed/);
    assert.equal(existsSync(join(dir, "continue.state.json")), false);
    assert.doesNotMatch(firstLines.join("\n"), /process_crash/);

    // The repaired CLI makes the next patrol read succeed.
    const good = sentinelCli(dir);
    const secondLog = join(dir, "supervisor-2.log");
    const ranAgain = [];
    const codeAgain = await runContinue(
      opts(dir, { cli: good.script, log: secondLog, cliEnv: { TP_SENTINEL: good.record } }),
      {
        runPatrol: (o, e) => runPatrolOnce(o, e),
        runWorkflow: async () => ranAgain.push("workflow"),
        runPoll: async () => ranAgain.push("poll"),
      },
    );
    assert.equal(codeAgain, 0);
    assert.deepEqual(ranAgain, ["workflow", "poll"]);
    assert.equal(errorLines(logLines(secondLog)).length, 0, logLines(secondLog).join("\n"));
    assert.equal(existsSync(join(dir, "continue.state.json")), false);
  });

  it("B5 · one IO failure on the ping tick is one record and the next tick prunes", (t) => {
    if (skipOnWindows(t)) return;
    const base = tempDir("tp-ping-io-");
    const stateDir = join(base, "state");
    mkdirSync(stateDir, { recursive: true });
    const state = join(stateDir, "state.json");
    const deadPid = spawnSync(process.execPath, ["-e", ""], { encoding: "utf8" }).pid;
    assert.ok(Number.isInteger(deadPid) && deadPid > 1);
    writeFileSync(state, JSON.stringify({ version: 1, running: { "T-1": { pid: deadPid } } }), "utf8");

    const run = () =>
      spawnSync(
        process.execPath,
        [
          join(ROOT, "src", "orchestrator", "supervisor.mjs"),
          "--ping-only",
          "--once",
          "--actor-kind", "claude",
          "--agent", "alice",
          "--home", base,
          "--repo", ROOT,
          "--url", "http://127.0.0.1:1",
          "--state", state,
          "--log", join(base, "supervisor.log"),
        ],
        {
          encoding: "utf8",
          env: {
            ...process.env,
            MEERKAT_TASKPANEL_CONFIG_DIR: base,
            TASKD_NO_AUTOSTART: "1",
          },
        },
      );

    // The one IO failure: the registry write cannot happen.
    chmodPosix(stateDir, 0o555);
    let first;
    try {
      first = run();
    } finally {
      chmodPosix(stateDir, 0o755);
    }
    assert.equal(first.status, 1, first.stderr);
    assert.match(first.stderr, /ping error/);
    assert.equal((first.stderr.match(/level=error/g) ?? []).length, 1, first.stderr);
    assert.doesNotMatch(first.stderr, /process_crash/);

    // The next tick, with the directory writable again, prunes the dead pid.
    const second = run();
    assert.equal(second.status, 0, second.stderr);
    assert.doesNotMatch(second.stderr, /level=error/, second.stderr);
    const registry = JSON.parse(readFileSync(state, "utf8"));
    assert.deepEqual(Object.keys(registry.running), [], "the next tick pruned the dead pid");
  });
});

// ---------------------------------------------------------------------------
// Dispatch reject codes named at the branch (TP-0601)
// ---------------------------------------------------------------------------

describe("dispatch reject codes at the admission and dispatch branches (TP-0601)", () => {
  // The same shape as "the resident poll dispatch"'s fixture, local to this
  // describe so the block stays self-contained.
  function fixture() {
    const dir = tempDir("tp-reject-codes-");
    const app = join(dir, "app");
    mkdirSync(app, { recursive: true });
    const projectsJson = join(dir, "projects.json");
    writeFileSync(projectsJson, JSON.stringify({ projects: [{ project: "P", local_path: app }] }));
    const opts = { projectsJson, actorKind: "claude", dryRun: false };
    const watchCards = () => ({ ok: true, running: true });
    return { dir, app, opts, watchCards };
  }

  it("names ADMISSION_PROJECT_DIR for a project the map refuses", async () => {
    const f = fixture();
    const admission = createProjectAdmission({
      opts: f.opts,
      projectConcurrency: 2,
      watchCards: f.watchCards,
    });
    const result = await admission.admit(
      { identifier: "T-9", agent: "alice" },
      { identifier: "T-9", project: "NO-SUCH-PROJECT", delivery_round: 1 },
    );
    assert.equal(result.ok, false);
    assert.equal(result.code, "ADMISSION_PROJECT_DIR", "the ledger code is the enum member");
    assert.match(result.why, /PROJECT_DIR_/, "the prose keeps which directory cause");
    assert.equal(result.accounted, true);
  });

  it("names REVIEWER_ROLE_MISSING when a review card has no reviewer role to run it", async () => {
    const f = fixture();
    const opts = {
      ...f.opts,
      roles: {
        roles: [],
        defaultReviewer: null,
        director: { kind: "claude", skillDir: null, exists: false },
        warnings: [],
      },
    };
    const admission = createProjectAdmission({
      opts,
      projectConcurrency: 1,
      watchCards: f.watchCards,
    });
    const action = { identifier: "R-1", agent: "Reviewer", reason: "ready" };
    const card = { id: "uuid-r", identifier: "R-1", project: "P", title: "review", review_of: "T-1", review_round: 1 };
    assert.equal((await admission.admit(action, card)).ok, true);
    const dispatch = createQueueDispatch({
      opts,
      config: { reviewers: [] },
      stateDir: f.dir,
      admission,
    });
    const outcome = await dispatch(action, card);
    assert.equal(outcome.ok, false);
    assert.equal(outcome.code, "REVIEWER_ROLE_MISSING", "the refusal names the branch's reason");
    assert.match(outcome.error, /not an installed reviewer-lane role/);
  });

  it("stamps the held card with loop_hold_code and loop_hold_at in one atomic issue hold call", async () => {
    const dir = tempDir("tp-hold-code-");
    const { script, record } = sentinelCli(dir);
    const opts = { cli: script, actorKind: "system", dryRun: false, cliEnv: { TP_SENTINEL: record } };
    const result = holdCard(opts, () => {}, "T-1", { code: "DISPATCH_FAILED", reason: "third failure" });
    assert.equal(result.ok, true);
    const holdCalls = calls(record).filter((call) => call.includes("issue") && call.includes("hold"));
    assert.equal(holdCalls.length, 1, "the hold runs as one atomic CLI command");
    const [hold] = holdCalls;
    assert.deepEqual(
      hold.slice(hold.indexOf("issue"), hold.indexOf("issue") + 3),
      ["issue", "hold", "T-1"],
    );
    assert.equal(hold[hold.indexOf("--code") + 1], "DISPATCH_FAILED", "the code is the branch's member");
    assert.ok(hold.includes("--hold-at"), "the crash witness rides the atomic hold");
    assert.ok(hold.includes("--file") && hold.includes("-"), "the comment body rides stdin");
  });

  it("reports a refused atomic hold cleanly without partial writes", async () => {
    const dir = tempDir("tp-hold-code-fail-");
    const record = join(dir, "calls.jsonl");
    const script = join(dir, "refusing-cli.mjs");
    writeFileSync(
      script,
      [
        'import { appendFileSync } from "node:fs";',
        'appendFileSync(process.env.TP_SENTINEL, `${JSON.stringify(process.argv.slice(2))}\n`);',
        "process.exit(1);",
      ].join("\n"),
      "utf8",
    );
    const opts = { cli: script, actorKind: "system", dryRun: false, cliEnv: { TP_SENTINEL: record } };
    const warnings = [];
    const result = holdCard(opts, (line, meta) => {
      if (meta?.level === "warn") warnings.push(line);
    }, "T-1", { code: "ADMISSION_WORKSPACE", reason: "lane unusable" });
    assert.equal(result.ok, false, "a refused atomic hold returns ok: false");
    assert.equal(calls(record).length, 1, "only one atomic CLI call was attempted");
    assert.ok(warnings.some((line) => /hold T-1: failed/.test(line)), "the refusal is logged as a warning");
  });
});

describe("TP-0828 — poll disk low-water backpressure with hysteresis", () => {
  it("pauses new card claims below diskPauseFreeGb, holds through hysteresis band, and resumes at >= diskResumeFreeGb", async () => {
    const dir = tempDir("tp-poll-disk-gate-");
    const app = join(dir, "app");
    mkdirSync(app, { recursive: true });
    writeFileSync(join(dir, "projects.json"), JSON.stringify({ projects: [{ project: "P", local_path: app }] }));
    writeLivePool(dir, { version: 2, capabilities: [] });
    const home = join(dir, "home");
    seedRole(home, "claude", "developer", "Developer");
    const record = join(dir, "calls.jsonl");
    const script = join(dir, "poll-disk-cli.mjs");
    writeFileSync(
      script,
      [
        'import { appendFileSync } from "node:fs";',
        "const argv = process.argv.slice(2);",
        "appendFileSync(process.env.TP_SENTINEL, `${JSON.stringify(argv)}\\n`);",
        "let data = { candidates: [], tasks: [], actions: [], comments: [], reports: [] };",
        "if (argv.includes('candidates')) {",
        "  data = { candidates: [{ identifier: 'T-DISK-1', id: 'uuid-d1', project: 'P', assignee: 'Developer', assignee_kind: 'agent', status: 'todo', reason: 'ready', version: 1, delivery_round: 1 }] };",
        "}",
        'process.stdout.write(`${JSON.stringify({ ok: true, data })}\\n`);',
      ].join("\n"),
      "utf8",
    );
    let freeGb = 1.2;
    const baseOpts = {
      actorKind: "claude",
      agents: ["Developer"],
      home,
      cli: script,
      repo: dir,
      workspace: "shared",
      projectsJson: join(dir, "projects.json"),
      state: join(dir, "state.json"),
      log: join(dir, "supervisor.log"),
      config: join(dir, ".env.claude"),
      cliEnv: { TP_SENTINEL: record },
      kindAvailable: (kind) => kind === "claude",
      watchCards: async () => ({ ok: true, running: true, owned: false, cards: [] }),
      dryRun: false,
      diskPauseFreeGb: 2,
      diskResumeFreeGb: 4,
      readDiskFreeGb: () => freeGb,
    };

    // 1) Below pause threshold (1.2 < 2): poll skips claiming new cards and persists disk-gate pause.
    assert.equal(await runPollOnce(baseOpts), 0);
    assert.equal(existsSync(join(dir, "cards.queue.json")), false, "no card enqueued while disk paused");
    assert.equal(
      calls(record).filter((argv) => argv.includes("issue") && argv.includes("claim")).length,
      0,
      "no issue claim while disk paused",
    );
    const gateAfterPause = JSON.parse(readFileSync(join(dir, "disk-gate.json"), "utf8"));
    assert.equal(gateAfterPause.paused, true);

    // 2) Inside hysteresis band (3.0 in [2, 4)): poll remains paused.
    freeGb = 3.0;
    assert.equal(await runPollOnce(baseOpts), 0);
    assert.equal(existsSync(join(dir, "cards.queue.json")), false, "still paused inside hysteresis band");
    assert.equal(
      calls(record).filter((argv) => argv.includes("issue") && argv.includes("claim")).length,
      0,
    );

    // 3) Recovered to high-water mark (4.2 >= 4): poll resumes automatically and claims/enqueues T-DISK-1.
    freeGb = 4.2;
    assert.equal(await runPollOnce(baseOpts), 0);
    const claimCalls = calls(record).filter((argv) => argv.includes("issue") && argv.includes("claim"));
    assert.equal(claimCalls.length, 1, "poll resumes claiming once free disk reaches resume threshold");
    const queue = JSON.parse(readFileSync(join(dir, "cards.queue.json"), "utf8"));
    assert.equal(queue.cards.length, 1);
    assert.equal(queue.cards[0].card, "T-DISK-1");
    const gateAfterResume = JSON.parse(readFileSync(join(dir, "disk-gate.json"), "utf8"));
    assert.equal(gateAfterResume.paused, false);
  });
});
