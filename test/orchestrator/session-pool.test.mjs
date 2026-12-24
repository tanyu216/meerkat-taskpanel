/**
 * The resident session pool: a worker session per card, a reviewer lane and a
 * director lane per directory, card routing by cwd, concurrency, idle eviction,
 * resume and reattach.
 *
 * The kind pool is a fake in-process seam; the real Claude adapter has its own
 * integration test.
 *
 * Run with: node --test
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
import { describe, it } from "node:test";

import { baseEnv } from "../helpers/base-env.mjs";
import { rmSyncSafe, skipOnWindows, stopChildGracefully, writeFakeCli } from "../helpers/cross-platform.mjs";
import { SESSION_TOKEN_ENV } from "../../src/foundation/constants.mjs";
import { DomainError, ERROR_CODE } from "../../src/foundation/errors.mjs";
import { processStartToken } from "../../src/foundation/daemon-state.mjs";
import { probeDirLock } from "../../src/foundation/dir-lock.mjs";
import { skillFingerprint } from "../../src/foundation/roles.mjs";
import {
  clearRetiredSessionTokens,
  listRetiredSessionTokens,
  retireSessionToken,
} from "../../src/orchestrator/kind-session.mjs";
import { createAntigravityPool } from "../../src/orchestrator/actor-kinds/antigravity.mjs";
import { createClaudePool } from "../../src/orchestrator/actor-kinds/claude.mjs";
import { createCodexPool } from "../../src/orchestrator/actor-kinds/codex.mjs";
import {
  QUEUE_FILES,
  claimCards,
  enqueueCard,
  readCards,
  requeueCards,
} from "../../src/orchestrator/queue.mjs";
import { RESUME_REJECTED } from "../../src/orchestrator/resume-lifecycle.mjs";
import { readLedger, upsertSubagent, writeLedger } from "../../src/orchestrator/ledger.mjs";
import { readDeliveryRecords, writeDeliveryRecord } from "../../src/orchestrator/deliveries.mjs";
import { readInterruptRequestIndex, requestInterrupt } from "../../src/orchestrator/interrupts.mjs";
import { createFakeProcessTable } from "./fake-process-table.mjs";
import {
  appendWorkerTurn,
  readWorkerSessions,
  readWorkerTranscript,
  transcriptFile,
  workerKey,
} from "../../src/orchestrator/worker-session.mjs";
import { OPENER_TIMEOUT_MS, POOL_REATTACH_MAX_MS } from "../../src/foundation/loop-state.mjs";
import { createQuestionLane } from "../../src/orchestrator/question-lane.mjs";
import {
  POOL_HEARTBEAT_MS,
  POOL_STALE_MS,
  createSessionPool,
  isUsableTargetDir,
  matchEventSession,
  poolStatus,
  prependPathEnv,
  runSession,
} from "../../src/orchestrator/session.mjs";

function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), "tp-session-pool-"));
  t.after(() => rmSyncSafe(dir));
  const app = join(dir, "app");
  const api = join(dir, "api");
  mkdirSync(app, { recursive: true });
  mkdirSync(api, { recursive: true });
  return { dir, app, api };
}

function optsFor(f, overrides = {}) {
  return {
    state: join(f.dir, "state.json"),
    log: join(f.dir, "log"),
    repo: join(f.dir, "repo"),
    home: f.dir,
    actorKind: "claude",
    agents: ["alice"],
    continueInterval: 600,
    maxConcurrency: 8,
    projectConcurrency: 8,
    sessionPoolMax: 8,
    projectIdleMs: 30 * 60 * 1000,
    sessionMaxAgeMs: 24 * 60 * 60 * 1000,
    sessionPollMs: 50,
    cli: join(f.dir, "cli.mjs"),
    glue: join(f.dir, "glue.sh"),
    projectsJson: join(f.dir, "projects.json"),
    config: join(f.dir, "config.env"),
    // TP-0278 / TP-0828 — every pool test runs on a cool machine with healthy
    // free disk: host load or disk usage must never trip a gate under unrelated
    // tests. The gate tests override these seams explicitly.
    cpuSampler: { sample: () => 10 },
    readDiskFreeGb: () => 50,
    ...overrides,
  };
}

function fakePool({ behavior, idPrefix = "sid", probeResumeRejected = null } = {}) {
  const opened = [];
  let next = 1;
  return {
    opened,
    ...(typeof probeResumeRejected === "function" ? { probeResumeRejected } : {}),
    openSession({ cwd, sessionId, role, skillPath, systemPrompt, agentEnv }) {
      const handle = {
        cwd,
        role,
        skillPath: skillPath ?? null,
        systemPrompt: systemPrompt ?? null,
        // TP-0567 — the lane identity the pool asked to inject, kept verbatim:
        // `{TASKCTL_AGENT:…}` when the row names an agent, absent otherwise.
        agentEnv,
        sessionId: sessionId ?? `${idPrefix}-${next++}`,
        // The native id the pool asked to resume (null = fresh), kept apart
        // from the id the fake invents so a test can prove `fresh`.
        resumeId: sessionId ?? null,
        pid: process.pid,
        interruptCalls: 0,
        closeCalls: 0,
        closed: false,
        prompts: [],
        sendOptions: [],
        /**
         * A blocking test turn parks on `handle.release`; `interrupt()` is the
         * only thing that settles it, exactly the adapter contract the pool
         * relies on.
         */
        async interrupt() {
          this.interruptCalls += 1;
          this.release?.();
          // The adapter contract: interrupt() returns only once the turn has
          // settled (the real adapter polls for `current === null`), so the
          // send's continuation chain — the telemetry write included — drains
          // its microtasks before the pool's close reads them. One timer tick
          // reproduces that ordering here.
          await new Promise((resolve) => setTimeout(resolve, 0));
        },
        async send(prompt, options = {}) {
          this.prompts.push(prompt);
          this.sendOptions.push(options);
          const result = (await behavior?.({ handle: this, prompt, options })) ?? {};
          if (result.ok === false) {
            return {
              ok: false,
              error: result.error ?? "fake failure",
              ...(result.resumeFailed === true ? { resumeFailed: true } : {}),
              ...(result.resumeMismatch === true ? { resumeMismatch: true } : {}),
              ...(result.resumeRejected !== undefined ? { resumeRejected: result.resumeRejected } : {}),
              ...(Object.hasOwn(result, "toolsObserved") ? { toolsObserved: result.toolsObserved } : {}),
              ...(typeof result.cleanExit === "boolean" ? { cleanExit: result.cleanExit } : {}),
              ...(result.timedOut === true ? { timedOut: true } : {}),
              ...(typeof result.timeoutKind === "string" ? { timeoutKind: result.timeoutKind } : {}),
              sessionId: this.sessionId,
              cwd,
            };
          }
          const count = (prompt.match(/^\s+\d+\)/gm) ?? []).length;
          const ids =
            result.ids ?? Array.from({ length: count }, (_, i) => `a-${next++}-${i}`);
          for (const subagentId of ids) {
            behavior?.onEvent?.({ type: "subagent", sessionId: this.sessionId, cwd, subagentId });
          }
          return {
            ok: true,
            result: result.result ?? "ok",
            ...(result.lastAssistantText !== undefined ? { lastAssistantText: result.lastAssistantText } : {}),
            ...(result.lastTool !== undefined ? { lastTool: result.lastTool } : {}),
            ...(result.sessionExit !== undefined ? { sessionExit: result.sessionExit } : {}),
            ...(result.exitInfo !== undefined ? { exitInfo: result.exitInfo } : {}),
            ...(result.providerError === true ? { providerError: true } : {}),
            ...(result.killed === true ? { killed: true } : {}),
            sessionId: this.sessionId,
            cwd,
            ids,
          };
        },
        async close() {
          this.closeCalls += 1;
          this.closed = true;
        },
      };
      opened.push(handle);
      return handle;
    },
    async close() {
      for (const handle of opened) handle.closed = true;
    },
  };
}

const card = (f, ref, dir, role = "worker") => ({
  card: ref,
  role,
  agent: "alice",
  project: "P",
  target_dir: dir,
  handoff: `work ${ref}`,
});

/** Install one minimal role skill under the fixture's primary-kind home. */
function installRole(dir, { id, agent, lanes, kind = "claude", systemPrompt = null }) {
  const skill = join(dir, `.${kind}`, "skills", id);
  mkdirSync(join(skill, "references"), { recursive: true });
  writeFileSync(
    join(skill, "role.json"),
    JSON.stringify({
      schema: "meerkat-role",
      id,
      agent,
      native_agent: id,
      lanes,
      title: agent,
      summary: `${agent} role.`,
      shapes: ["work"],
      responsibilities: [],
      boundaries: [],
      ...(systemPrompt === null ? {} : { system_prompt: systemPrompt }),
      self_check: "references/self-check.md",
      reviewer_handoff: null,
    }),
    "utf8",
  );
  writeFileSync(
    join(skill, "SKILL.md"),
    `---\nname: ${id}\ndescription: ${agent} role.\n---\n\n# ${agent}\n`,
    "utf8",
  );
  writeFileSync(join(skill, "references", "self-check.md"), `# ${agent} self-check\n`, "utf8");
}

/** Stub the loop's `taskctl` child and return the argv it was called with. */
/**
 * The sentinel CLI. Every call appends one `{argv, input}` line to
 * `calls.jsonl`; `calls()` reads the argv arrays (what nearly every assertion
 * matches) and `calls.inputs()` reads the stdin bodies index-aligned with
 * them — since TP-0563 a comment body no longer rides argv, it is piped
 * behind `--file -` (the same shape the loop-entries sentinel records).
 */
function recordCli(f) {
  const calls = join(f.dir, "calls.jsonl");
  writeFileSync(
    join(f.dir, "cli.mjs"),
    [
      'import { appendFileSync, readSync } from "node:fs";',
      "const argv = process.argv.slice(2);",
      // A body rides stdin (`--file -`): both runners hand the child a closed
      // or /dev/null stdin when there is no input, so the loop ends at EOF.
      "const chunks = [];",
      "for (;;) {",
      "  const buf = Buffer.alloc(65536);",
      "  let n = 0;",
      "  try { n = readSync(0, buf); } catch { break; }",
      "  if (n <= 0) break;",
      "  chunks.push(buf.subarray(0, n));",
      "}",
      'const input = Buffer.concat(chunks).toString("utf8");',
      `appendFileSync(${JSON.stringify(calls)}, JSON.stringify({ argv, input }) + "\\n");`,
      'process.stdout.write(JSON.stringify({ ok: true, data: {} }));',
    ].join("\n"),
  );
  const rows = () =>
    existsSync(calls)
      ? readFileSync(calls, "utf8").trim().split("\n").filter(Boolean).map((line) => JSON.parse(line))
      : [];
  const read = () => rows().map((row) => row.argv);
  read.inputs = () => rows().map((row) => row.input);
  return read;
}

/** Force a queue row's attempt counter (a retry of a previous turn). */
function setAttempts(dir, ref, attempts) {
  const file = join(dir, "cards.queue.json");
  const value = JSON.parse(readFileSync(file, "utf8"));
  const row = value.cards.find((entry) => entry.card === ref);
  row.attempts = attempts;
  writeFileSync(file, JSON.stringify(value), "utf8");
}

/** Force a queue row's independent crash-recovery counter. */
function setRecoveries(dir, ref, recoveries) {
  const file = join(dir, "cards.queue.json");
  const value = JSON.parse(readFileSync(file, "utf8"));
  const row = value.cards.find((entry) => entry.card === ref);
  row.recoveries = recoveries;
  writeFileSync(file, JSON.stringify(value), "utf8");
}

// The card-pulse interval is unref'd by design (a best-effort pulse must not
// hold the pool open), so this wait is what keeps the test process alive while
// the turn and its pulse run.
const waitMs = (ms) => new Promise((resolveWait) => setTimeout(resolveWait, ms));

const heartbeatCalls = (calls) =>
  calls.filter(
    (argv) => argv.includes("issue") && argv.includes("heartbeat"),
  );

/** The latest queue row for one card (a card can be enqueued more than once). */
const rowOf = (f, ref) =>
  readCards(f.dir)
    .value.cards.slice()
    .reverse()
    .find((entry) => entry.card === ref);

/** Resolve true once `predicate()` holds, or false at the deadline. */
const waitFor = (predicate, timeoutMs = 5000) =>
  new Promise((resolveWait) => {
    const deadline = Date.now() + timeoutMs;
    const tick = () => {
      if (predicate()) return resolveWait(true);
      if (Date.now() >= deadline) return resolveWait(false);
      setTimeout(tick, 20);
    };
    tick();
  });

/**
 * Write the marker a writer would have written after the card's move.
 *
 * `requestedAt` is in the future by a second: a move happens after the handoff
 * was enqueued, and the guard compares parsed timestamps.
 */
function interruptFor(f, ref, { from = "in_progress", to = "canceled" } = {}) {
  const row = readCards(f.dir).value.cards.find(
    (entry) => entry.card === ref && entry.status !== "interrupted",
  );
  return requestInterrupt(f.dir, {
    taskId: row?.task_id ?? null,
    card: ref,
    from,
    to,
    reason: "test",
    requestedBy: "test",
    requestedAt: new Date(Date.now() + 1000).toISOString(),
  });
}

/**
 * Install a `taskctl` stub that answers every call with one refusal envelope,
 * optionally after a delay so a test can race the in-flight pulse.
 */
function refusingCli(f, envelope, { delayMs = 0 } = {}) {
  const calls = join(f.dir, "refuse-calls.jsonl");
  writeFileSync(
    join(f.dir, "cli.mjs"),
    [
      'import { appendFileSync } from "node:fs";',
      'import { setTimeout as sleep } from "node:timers/promises";',
      `appendFileSync(${JSON.stringify(calls)}, JSON.stringify(process.argv.slice(2)) + "\\n");`,
      ...(delayMs > 0 ? [`await sleep(${delayMs});`] : []),
      `process.stdout.write(${JSON.stringify(JSON.stringify(envelope))});`,
    ].join("\n"),
  );
  return () =>
    existsSync(calls)
      ? readFileSync(calls, "utf8").trim().split("\n").filter(Boolean).map((line) => JSON.parse(line))
      : [];
}

/**
 * Put one enqueued row in `processing`, as another pool's in-flight turn would.
 * A card session holds its concurrency slot through its queue row.
 */
function holdRow(f, ref, role = "worker") {
  enqueueCard(join(f.dir), card(f, ref, f.app, role));
  const row = readCards(f.dir).value.cards.find((entry) => entry.card === ref);
  const claimed = claimCards(join(f.dir), {
    claimedBy: "other-pool",
    // A live owner: the recovery pass only requeues a row whose pool is gone.
    pid: process.pid,
    limit: 1,
    ids: [row.id],
  });
  assert.equal(claimed.ok, true);
  assert.equal(claimed.cards.length, 1);
}

describe("session pool", () => {
  it("dispatches a worker per target dir and opens no control session", async (t) => {
    const f = fixture(t);
    const lines = [];
    const fake = fakePool({
      behavior: ({ handle }) => ({ ids: [`a-${handle.cwd}-${handle.prompts.length}`] }),
    });
    const pool = createSessionPool({ opts: optsFor(f), log: (line) => lines.push(line), kindPool: fake });
    t.after(() => pool.stop());
    assert.equal((await pool.start()).ok, true);
    assert.equal(
      fake.opened.filter((handle) => handle.role === "control").length,
      0,
      "the supervisor runs the tick; the pool opens no control session",
    );

    enqueueCard(join(f.dir), card(f, "T-1", f.app));
    enqueueCard(join(f.dir), card(f, "T-2", f.api));
    await pool.tick();
    const workerSessions = fake.opened.filter((handle) => handle.role === "worker");
    assert.equal(workerSessions.length, 2);
    assert.deepEqual(workerSessions.map((handle) => handle.cwd).sort(), [f.app, f.api].sort());
    assert.ok(workerSessions.every((handle) => /^work T-/.test(handle.prompts[0])));
    const cards = readCards(f.dir).value.cards;
    assert.equal(cards.filter((entry) => entry.status === "done").length, 2);
    assert.equal(pool.ledger.subagents.filter((entry) => entry.status === "completed").length, 2);
    await pool.stop();
  });

  // TP-0585 — the loop process holds the card dir's advisory lock for the
  // whole turn await: the runtime GC never reclaims a dir whose holder is
  // alive, and a dead pool releases the lock via the kernel.
  it("holds the card dir's advisory lock across the turn and releases it after", async (t) => {
    const f = fixture(t);
    const seen = [];
    const fake = fakePool({
      behavior: ({ handle }) => {
        seen.push(probeDirLock(join(handle.cwd, ".meerkat", "T-9")));
        return {};
      },
    });
    const pool = createSessionPool({ opts: optsFor(f), kindPool: fake });
    t.after(() => pool.stop());
    assert.equal((await pool.start()).ok, true);

    enqueueCard(join(f.dir), card(f, "T-9", f.app));
    await pool.tick();
    assert.deepEqual(seen, ["held"], "the turn runs under the dir lock");
    assert.equal(
      probeDirLock(join(f.app, ".meerkat", "T-9")),
      "free",
      "the lock is released once the row settles",
    );
  });

  // TP-0567 — the lane identity is an environment fact, not a prompt convention:
  // the row's agent rides the open options so every adapter can pin
  // TASKCTL_AGENT on the session process at spawn.
  it("hands the row's agent to the adapter as the session's agent env", async (t) => {
    const f = fixture(t);
    installRole(f.dir, { id: "reviewer", agent: "Reviewer", lanes: ["reviewer"] });
    const fake = fakePool();
    const pool = createSessionPool({ opts: optsFor(f), kindPool: fake });
    t.after(() => pool.stop());
    await pool.start();

    enqueueCard(join(f.dir), {
      ...card(f, "R-1", f.app, "reviewer"),
      agent: "Reviewer",
      round: 1,
      review_of: "T-1",
      review_round: 2,
    });
    await pool.tick();
    const opened = fake.opened.filter((handle) => handle.role === "reviewer");
    assert.equal(opened.length, 1);
    assert.deepEqual(
      opened[0].agentEnv,
      { TASKCTL_AGENT: "Reviewer", MEERKAT_TASKPANEL_AGENT_TURN: "1" },
      "the reviewer lane's open options carry the row's agent and agent-turn guard",
    );
    await pool.stop();
  });

  it("carries no agent env when the row names no agent", async (t) => {
    const f = fixture(t);
    const fake = fakePool();
    const pool = createSessionPool({ opts: optsFor(f), kindPool: fake });
    t.after(() => pool.stop());
    await pool.start();

    const row = card(f, "T-1", f.app);
    delete row.agent;
    enqueueCard(join(f.dir), row);
    await pool.tick();
    const opened = fake.opened.filter((handle) => handle.role === "worker");
    assert.equal(opened.length, 1);
    assert.deepEqual(
      opened[0].agentEnv,
      { MEERKAT_TASKPANEL_AGENT_TURN: "1" },
      "a row without an agent omits TASKCTL_AGENT while keeping the agent-turn guard",
    );
    await pool.stop();
  });

  it("lets exactly one of two concurrent starts own the pool lock", async (t) => {
    const f = fixture(t);
    const first = createSessionPool({ opts: optsFor(f), kindPool: fakePool() });
    const second = createSessionPool({ opts: optsFor(f), kindPool: fakePool() });
    t.after(async () => {
      await first.stop();
      await second.stop();
    });

    // Two units start in the same moment — the case the old read-check-write
    // lock let both win. `O_EXCL` admits one owner and refuses the other.
    const results = await Promise.all([first.start(), second.start()]);
    assert.equal(results.filter((result) => result.ok === true).length, 1, "exactly one start wins");
    assert.equal(results.filter((result) => result.ok === false).length, 1, "the other is refused");
    assert.match(
      results.find((result) => result.ok !== true).error,
      /already running/,
      "the refusal names the live pool",
    );
  });

  // Dispatch parity only; the process-lifetime parity is pinned by the real-child
  // "keeps an idle pool resident in every control mode" test below.
  it("--control changes neither dispatch nor lifetime", async (t) => {
    const f = fixture(t);
    const fake = fakePool();
    const pool = createSessionPool({
      opts: optsFor(f, { control: "external" }),
      kindPool: fake,
    });
    t.after(() => pool.stop());
    assert.equal((await pool.start()).ok, true);
    assert.equal(
      fake.opened.filter((handle) => handle.role === "control").length,
      0,
      "no control session in either mode",
    );

    enqueueCard(join(f.dir), card(f, "T-1", f.app));
    await pool.tick();
    assert.equal(fake.opened.filter((handle) => handle.role === "worker").length, 1);
    assert.equal(readCards(f.dir).value.cards.find((entry) => entry.card === "T-1").status, "done");
    await pool.stop();
  });

  it("counts an in-flight card session against the global concurrency cap", async (t) => {
    const f = fixture(t);
    const fake = fakePool();
    // An in-flight turn holds its slot through its processing queue row.
    holdRow(f, "T-0", "reviewer");
    const pool = createSessionPool({
      opts: optsFor(f, { maxConcurrency: 2 }),
      kindPool: fake,
    });
    t.after(() => pool.stop());
    await pool.start();
    enqueueCard(join(f.dir), card(f, "T-1", f.app));
    enqueueCard(join(f.dir), card(f, "T-2", f.api));
    await pool.tick();
    const cards = readCards(f.dir).value.cards;
    assert.equal(cards.filter((entry) => entry.status === "processing").length, 1);
    assert.equal(cards.filter((entry) => entry.status === "done").length, 1);
    assert.equal(cards.filter((entry) => entry.status === "pending").length, 1);
    await pool.stop();
  });

  it("shares one budget between worker and review card sessions", async (t) => {
    const f = fixture(t);
    const fake = fakePool();
    holdRow(f, "R-0", "reviewer");
    const pool = createSessionPool({
      opts: optsFor(f, { maxConcurrency: 2 }),
      kindPool: fake,
    });
    t.after(() => pool.stop());
    await pool.start();
    enqueueCard(join(f.dir), card(f, "W-1", f.app, "worker"));
    enqueueCard(join(f.dir), card(f, "R-1", f.app, "reviewer"));
    enqueueCard(join(f.dir), card(f, "W-2", f.api, "worker"));
    enqueueCard(join(f.dir), card(f, "R-2", f.api, "reviewer"));
    await pool.tick();
    const cards = readCards(f.dir).value.cards;
    assert.equal(
      cards.filter((entry) => entry.status === "done").length,
      1,
      "one slot is taken, so worker and review sessions compete for the remaining one",
    );
    assert.equal(cards.filter((entry) => entry.status === "pending").length, 3);
    await pool.stop();
  });

  it("lets an in-flight review session consume the whole cap", async (t) => {
    const f = fixture(t);
    const fake = fakePool();
    holdRow(f, "R-0", "reviewer");
    const pool = createSessionPool({
      opts: optsFor(f, { maxConcurrency: 1 }),
      kindPool: fake,
    });
    t.after(() => pool.stop());
    await pool.start();
    enqueueCard(join(f.dir), card(f, "R-1", f.app, "reviewer"));
    await pool.tick();
    const cards = readCards(f.dir).value.cards;
    assert.equal(cards.filter((entry) => entry.status === "pending").length, 1);
    await pool.stop();
  });

  it("completes every handoff row when the turn succeeds — never writes dispatched", async (t) => {
    const f = fixture(t);
    const fake = fakePool();
    const pool = createSessionPool({ opts: optsFor(f), kindPool: fake });
    t.after(() => pool.stop());
    await pool.start();
    enqueueCard(join(f.dir), card(f, "T-1", f.app));
    await pool.tick();
    const cards = readCards(f.dir).value.cards;
    assert.equal(cards.find((entry) => entry.card === "T-1").status, "done");
    assert.equal(cards.filter((entry) => entry.status === "dispatched").length, 0);
    await pool.stop();
  });

  it("opens a separate reviewer session and gives it only review cards", async (t) => {
    const f = fixture(t);
    const fake = fakePool();
    const pool = createSessionPool({ opts: optsFor(f), kindPool: fake });
    t.after(() => pool.stop());
    await pool.start();
    enqueueCard(join(f.dir), card(f, "T-1", f.app, "worker"));
    enqueueCard(join(f.dir), card(f, "R-1", f.app, "reviewer"));
    await pool.tick();

    const worker = fake.opened.find((handle) => handle.role === "worker" && handle.cwd === f.app);
    const reviewer = fake.opened.find((handle) => handle.role === "reviewer" && handle.cwd === f.app);
    assert.ok(worker, "a worker card gets its own worker session");
    assert.ok(reviewer, "the review card gets its own reviewer conversation");
    assert.match(worker.prompts[0], /work T-1/);
    assert.doesNotMatch(worker.prompts[0], /work R-1/);
    assert.equal(reviewer.prompts[0], "work R-1", "the review session gets only its own card");
    assert.equal(reviewer.role, "reviewer", "the review session carries the reviewer tool surface");
    assert.doesNotMatch(reviewer.prompts[0], /spawn/i, "a review card session spawns nothing");
    await pool.stop();
  });

  it("gives each worker its own session in its own directory", async (t) => {
    const f = fixture(t);
    const fake = fakePool();
    const pool = createSessionPool({ opts: optsFor(f), kindPool: fake });
    t.after(() => pool.stop());
    await pool.start();
    enqueueCard(join(f.dir), card(f, "A-1", f.app));
    enqueueCard(join(f.dir), card(f, "B-1", f.api));
    enqueueCard(join(f.dir), card(f, "A-2", f.app));
    enqueueCard(join(f.dir), card(f, "B-2", f.api));
    await pool.tick();

    const workers = fake.opened.filter((handle) => handle.role === "worker");
    assert.equal(workers.length, 4);
    for (const [ref, dir] of [
      ["A-1", f.app],
      ["A-2", f.app],
      ["B-1", f.api],
      ["B-2", f.api],
    ]) {
      const handle = workers.find((entry) => entry.prompts[0].includes(`work ${ref}`));
      assert.ok(handle, `${ref} has a worker session`);
      assert.equal(handle.cwd, dir);
      for (const other of ["A-1", "A-2", "B-1", "B-2"]) {
        if (other !== ref) assert.doesNotMatch(handle.prompts[0], new RegExp(`work ${other}`));
      }
    }
    await pool.stop();
  });

  it("opens a fresh worker and reviewer session with the role skill loaded at open", async (t) => {
    const f = fixture(t);
    installRole(f.dir, { id: "jobs", agent: "Jobs", lanes: ["worker"] });
    installRole(f.dir, { id: "reviewer", agent: "Reviewer", lanes: ["reviewer"] });
    const fake = fakePool();
    const pool = createSessionPool({ opts: optsFor(f), kindPool: fake });
    t.after(() => pool.stop());
    await pool.start();
    enqueueCard(join(f.dir), { ...card(f, "T-1", f.app, "worker"), agent: "Jobs" });
    enqueueCard(join(f.dir), { ...card(f, "R-1", f.app, "reviewer"), agent: "Reviewer" });
    await pool.tick();

    const worker = fake.opened.find((handle) => handle.role === "worker" && handle.cwd === f.app);
    const reviewer = fake.opened.find((handle) => handle.role === "reviewer" && handle.cwd === f.app);
    assert.ok(worker, "the worker session opens");
    assert.ok(reviewer, "the reviewer session opens");
    assert.equal(
      worker.skillPath,
      join(f.dir, ".claude", "skills", "jobs", "SKILL.md"),
      "the adapter loads the worker's role skill at open",
    );
    assert.equal(
      reviewer.skillPath,
      join(f.dir, ".claude", "skills", "reviewer", "SKILL.md"),
      "the adapter loads the reviewer's role skill at open",
    );
    assert.equal(worker.prompts.length, 1, "loading the skill costs the card no model turn");
    assert.equal(reviewer.prompts.length, 1, "the review card starts with its own turn");
    assert.doesNotMatch(worker.prompts[0], /^\/jobs/, "no opener message on a claude lane");
    assert.equal(worker.prompts[0], "work T-1");
    assert.equal(reviewer.prompts[0], "work R-1");
    await pool.stop();
  });

  it("opens the worker session with the formatted card context before any turn", async (t) => {
    const f = fixture(t);
    installRole(f.dir, {
      id: "linus",
      agent: "Linus",
      lanes: ["worker"],
      systemPrompt: "STATIC LINUS\nHeartbeat and deliver.",
    });
    const fake = fakePool();
    const pool = createSessionPool({ opts: optsFor(f), kindPool: fake });
    t.after(() => pool.stop());
    await pool.start();
    enqueueCard(join(f.dir), { ...card(f, "T-1", f.app, "worker"), agent: "Linus" });
    await pool.tick();

    const worker = fake.opened.find((handle) => handle.role === "worker" && handle.cwd === f.app);
    assert.ok(worker, "the worker session opens");
    assert.equal(worker.prompts.length, 1, "the skill load costs no turn; the card starts the work");
    assert.equal(worker.prompts[0], "work T-1", "the first turn is the card, never an opener");
    assert.equal(
      worker.skillPath,
      join(f.dir, ".claude", "skills", "linus", "SKILL.md"),
      "the role skill rides the adapter's system prompt",
    );
    const cardPath = join(f.app, ".meerkat", "T-1", "card.md");
    const planPath = join(f.app, ".meerkat", "T-1", "plan.md");
    assert.match(worker.systemPrompt, /^You are Linus for the P project — one card: T-1\.$/m);
    assert.ok(worker.systemPrompt.includes(`Task card: ${cardPath}`));
    assert.ok(worker.systemPrompt.includes(`Task plan: ${planPath}`));
    assert.match(worker.systemPrompt, /Flags: --agent Linus --actor-kind=claude/);
    assert.match(worker.systemPrompt, /STATIC LINUS/);
    await pool.stop();
  });

  it("injects the dispatched platform variant's system_prompt rather than the primary kind's (ADR 0052)", async (t) => {
    const f = fixture(t);
    installRole(f.dir, {
      id: "linus",
      agent: "Linus",
      lanes: ["worker"],
      kind: "claude",
      systemPrompt: "CLAUDE ONLY PROMPT",
    });
    installRole(f.dir, {
      id: "linus",
      agent: "Linus",
      lanes: ["worker"],
      kind: "codex",
      systemPrompt: "CODEX ONLY PROMPT",
    });
    const fake = fakePool();
    const pool = createSessionPool({ opts: optsFor(f), kindPool: fake });
    t.after(() => pool.stop());
    await pool.start();
    enqueueCard(join(f.dir), {
      ...card(f, "T-2", f.app, "worker"),
      agent: "Linus",
      actor_kind: "codex",
    });
    await pool.tick();

    const worker = fake.opened.find((handle) => handle.role === "worker" && handle.cwd === f.app);
    assert.ok(worker, "the codex worker session opens");
    assert.equal(worker.skillPath, join(f.dir, ".codex", "skills", "linus", "SKILL.md"));
    assert.match(worker.systemPrompt, /CODEX ONLY PROMPT/);
    assert.doesNotMatch(worker.systemPrompt, /CLAUDE ONLY PROMPT/);
    await pool.stop();
  });

  it("sends no opener turn and emits no skill_opener for a claude lane", async (t) => {
    const f = fixture(t);
    installRole(f.dir, { id: "linus", agent: "Linus", lanes: ["worker"] });
    const fake = fakePool();
    const logs = [];
    const pool = createSessionPool({
      opts: optsFor(f),
      kindPool: fake,
      log: (line, meta) => logs.push({ line, meta }),
    });
    t.after(() => pool.stop());
    await pool.start();
    enqueueCard(join(f.dir), { ...card(f, "T-1", f.app, "worker"), agent: "Linus" });
    await pool.tick();

    const worker = fake.opened.find((handle) => handle.role === "worker" && handle.cwd === f.app);
    assert.ok(worker, "the worker session opens");
    assert.equal(worker.prompts.length, 1, "one turn: the card");
    assert.equal(worker.prompts[0], "work T-1", "the card turn is the first thing the agent sees");
    assert.equal(
      worker.skillPath,
      join(f.dir, ".claude", "skills", "linus", "SKILL.md"),
      "the skill is loaded at open, so no opener message exists to time",
    );
    assert.ok(
      logs.every((entry) => entry.meta?.event !== "skill_opener"),
      `no skill_opener on an inline kind: ${JSON.stringify(logs)}`,
    );
    await pool.stop();
  });

  it("emits no skill_opener when the session sends no opener (inline host)", async (t) => {
    const f = fixture(t);
    installRole(f.dir, { id: "jobs", agent: "Jobs", lanes: ["worker"], kind: "codex" });
    const fake = fakePool();
    const logs = [];
    const pool = createSessionPool({
      opts: optsFor(f),
      kindPool: fake,
      log: (line, meta) => logs.push({ line, meta }),
    });
    t.after(() => pool.stop());
    await pool.start();
    enqueueCard(join(f.dir), {
      ...card(f, "T-1", f.app, "worker"),
      agent: "Jobs",
      actor_kind: "codex",
    });
    await pool.tick();

    const worker = fake.opened.find((handle) => handle.role === "worker" && handle.cwd === f.app);
    assert.ok(worker, "the inline worker session opens");
    assert.equal(worker.prompts.length, 1, "no opener turn on an inline host");
    assert.ok(
      logs.every((entry) => entry.meta?.event !== "skill_opener"),
      `a session that sent no opener emits no event: ${JSON.stringify(logs)}`,
    );
    await pool.stop();
  });

  it("keeps one conversation across dispatches and records the skill fingerprint", async (t) => {
    const f = fixture(t);
    installRole(f.dir, { id: "linus", agent: "Linus", lanes: ["worker"] });
    const fake = fakePool();
    const logs = [];
    const pool = createSessionPool({
      opts: optsFor(f),
      kindPool: fake,
      log: (line, meta) => logs.push({ line, meta }),
    });
    t.after(() => pool.stop());
    await pool.start();
    const enqueue = () =>
      enqueueCard(join(f.dir), { ...card(f, "T-1", f.app, "worker"), agent: "Linus" });
    enqueue();
    await pool.tick();
    // A second handoff for the same card resumes its own session; the skill was
    // loaded at open and its fingerprint was recorded on the first tick, so the
    // lane must neither reopen nor send an extra turn.
    enqueue();
    await pool.tick();

    const workers = fake.opened.filter(
      (handle) => handle.role === "worker" && handle.cwd === f.app,
    );
    assert.equal(workers.length, 1, "the loaded session is reused");
    assert.equal(workers[0].prompts.length, 2, "two card turns, never an opener");
    assert.equal(workers[0].prompts[0], "work T-1");
    assert.ok(
      logs.every((entry) => entry.meta?.event !== "skill_opener"),
      `a session that sends no opener emits no event: ${JSON.stringify(logs)}`,
    );
    // The inline branch of `ensureOpener` marks the loaded skill instead of
    // sending: the fingerprint survives the tick, so the next one can tell a
    // changed install from the same one.
    const persisted = readWorkerSessions(f.dir).workers[workerKey("T-1", 1)];
    assert.equal(
      typeof persisted?.openerFingerprint,
      "string",
      "the skill fingerprint is recorded without a turn",
    );
    await pool.stop();
  });

  it("opens the reviewer session with the review card, original and round", async (t) => {
    const f = fixture(t);
    installRole(f.dir, {
      id: "reviewer",
      agent: "Reviewer",
      lanes: ["reviewer"],
      systemPrompt: "REVIEW STATIC",
    });
    const fake = fakePool();
    const pool = createSessionPool({ opts: optsFor(f), kindPool: fake });
    t.after(() => pool.stop());
    await pool.start();
    // The dispatcher always writes `round` (the review card's own delivery
    // round, 1 here); the audited round lives in `review_round`.
    enqueueCard(join(f.dir), {
      ...card(f, "R-1", f.app, "reviewer"),
      agent: "Reviewer",
      round: 1,
      review_of: "T-1",
      review_round: 2,
    });
    await pool.tick();

    const reviewer = fake.opened.find((handle) => handle.role === "reviewer" && handle.cwd === f.app);
    assert.ok(reviewer, "the reviewer session opens");
    assert.match(reviewer.systemPrompt, /^You are the reviewer for the P project — one delivered card\.$/m);
    assert.ok(
      reviewer.systemPrompt.includes(`Review card brief: ${join(f.app, ".meerkat", "R-1", "card.md")}`),
    );
    assert.match(reviewer.systemPrompt, /Card under review: T-1 \(round 2\)/);
    assert.ok(
      reviewer.systemPrompt.includes(`Original brief: ${join(f.app, ".meerkat", "T-1", "card.md")}`),
    );
    assert.ok(
      reviewer.systemPrompt.includes(`Original plan: ${join(f.app, ".meerkat", "T-1", "plan.md")}`),
    );
    assert.match(reviewer.systemPrompt, /REVIEW STATIC/);
    await pool.stop();
  });

  it("omits the reviewed round when the review card records none", async (t) => {
    const f = fixture(t);
    installRole(f.dir, {
      id: "reviewer",
      agent: "Reviewer",
      lanes: ["reviewer"],
      systemPrompt: "REVIEW STATIC",
    });
    const fake = fakePool();
    const pool = createSessionPool({ opts: optsFor(f), kindPool: fake });
    t.after(() => pool.stop());
    await pool.start();
    // `round` is the review card's own delivery round; it must not stand in for
    // a missing audited round.
    enqueueCard(join(f.dir), {
      ...card(f, "R-1", f.app, "reviewer"),
      agent: "Reviewer",
      round: 1,
      review_of: "T-1",
    });
    await pool.tick();

    const reviewer = fake.opened.find((handle) => handle.role === "reviewer" && handle.cwd === f.app);
    assert.ok(reviewer, "the reviewer session opens");
    assert.match(reviewer.systemPrompt, /^Card under review: T-1$/m);
    assert.doesNotMatch(reviewer.systemPrompt, /\(round /);
    await pool.stop();
  });

  it("loads an inline host's skill at session open, with no opener message", async (t) => {
    const f = fixture(t);
    installRole(f.dir, { id: "jobs", agent: "Jobs", lanes: ["worker"], kind: "codex" });
    const fake = fakePool();
    const pool = createSessionPool({ opts: optsFor(f), kindPool: fake });
    t.after(() => pool.stop());
    await pool.start();
    enqueueCard(join(f.dir), {
      ...card(f, "T-1", f.app, "worker"),
      agent: "Jobs",
      actor_kind: "codex",
    });
    await pool.tick();
    const worker = fake.opened.find((handle) => handle.role === "worker" && handle.cwd === f.app);
    assert.ok(worker, "the codex worker session opens");
    assert.equal(worker.skillPath, join(f.dir, ".codex", "skills", "jobs", "SKILL.md"));
    assert.equal(worker.prompts.length, 1, "the skill is loaded at open, not by an extra turn");
    assert.doesNotMatch(worker.prompts[0], /^\/jobs/, "no opener message on an inline host");
    assert.match(worker.prompts[0], /work T-1/);
    await pool.stop();
  });

  it("uses the selected kind's skill copy when a role is installed on several kinds", async (t) => {
    const f = fixture(t);
    installRole(f.dir, { id: "jobs", agent: "Jobs", lanes: ["worker"], kind: "claude" });
    installRole(f.dir, { id: "jobs", agent: "Jobs", lanes: ["worker"], kind: "codex" });
    const fake = fakePool();
    const pool = createSessionPool({ opts: optsFor(f), kindPool: fake });
    t.after(() => pool.stop());
    await pool.start();
    enqueueCard(join(f.dir), {
      ...card(f, "T-1", f.app, "worker"),
      agent: "Jobs",
      actor_kind: "codex",
    });
    await pool.tick();
    const worker = fake.opened.find((handle) => handle.role === "worker" && handle.cwd === f.app);
    assert.ok(worker, "the codex worker session opens");
    assert.equal(
      worker.skillPath,
      join(f.dir, ".codex", "skills", "jobs", "SKILL.md"),
      "the fallback kind's copy is the one loaded, not the primary kind's",
    );
    await pool.stop();
  });

  it("does not reopen an inline card session merely because its skill was loaded at open", async (t) => {
    const f = fixture(t);
    installRole(f.dir, { id: "reviewer", agent: "Reviewer", lanes: ["reviewer"], kind: "codex" });
    const fake = fakePool();
    const pool = createSessionPool({ opts: optsFor(f), kindPool: fake });
    t.after(() => pool.stop());
    const enqueueReview = (ref) =>
      enqueueCard(join(f.dir), {
        ...card(f, ref, f.app, "reviewer"),
        agent: "Reviewer",
        actor_kind: "codex",
      });
    await pool.start();
    enqueueReview("R-1");
    await pool.tick();
    // A second handoff for the same card (a retry) resumes the card's own
    // session; the inline skill was loaded at open and needs no extra turn.
    enqueueReview("R-1");
    await pool.tick();
    const reviewers = fake.opened.filter(
      (handle) => handle.role === "reviewer" && handle.cwd === f.app,
    );
    assert.equal(reviewers.length, 1, "the card keeps its session while the skill is unchanged");
    assert.equal(reviewers[0].prompts.length, 2, "two turns, no opener turn");

    writeFileSync(
      join(f.dir, ".codex", "skills", "reviewer", "SKILL.md"),
      "---\nname: reviewer\ndescription: changed\n---\n\n# Reviewer changed\n",
      "utf8",
    );
    enqueueReview("R-1");
    await pool.tick();
    const reopened = fake.opened.filter(
      (handle) => handle.role === "reviewer" && handle.cwd === f.app,
    );
    assert.equal(reopened.length, 2, "a changed skill reopens the card session");
    assert.equal(reopened[1].skillPath, join(f.dir, ".codex", "skills", "reviewer", "SKILL.md"));
    await pool.stop();
  });

  it("reopens a claude lane session when its installed skill changes", async (t) => {
    const f = fixture(t);
    installRole(f.dir, { id: "reviewer", agent: "Reviewer", lanes: ["reviewer"] });
    const fake = fakePool();
    const pool = createSessionPool({ opts: optsFor(f), kindPool: fake });
    t.after(() => pool.stop());
    await pool.start();
    enqueueCard(join(f.dir), { ...card(f, "R-1", f.app, "reviewer"), agent: "Reviewer" });
    await pool.tick();
    const first = fake.opened.find((handle) => handle.role === "reviewer" && handle.cwd === f.app);
    const skillPath = join(f.dir, ".claude", "skills", "reviewer", "SKILL.md");
    assert.ok(first, "the reviewer lane opens");
    assert.equal(first.skillPath, skillPath, "the skill is loaded at open");
    assert.equal(first.prompts.length, 1, "one turn: the review card");

    writeFileSync(
      skillPath,
      "---\nname: reviewer\ndescription: changed\n---\n\n# Reviewer changed\n",
      "utf8",
    );
    enqueueCard(join(f.dir), { ...card(f, "R-2", f.app, "reviewer"), agent: "Reviewer" });
    await pool.tick();
    const reviewers = fake.opened.filter(
      (handle) => handle.role === "reviewer" && handle.cwd === f.app,
    );
    assert.equal(reviewers.length, 2, "a changed skill reopens the lane");
    assert.equal(
      reviewers[1].skillPath,
      skillPath,
      "the new conversation loads the changed skill at open",
    );
    assert.equal(reviewers[1].prompts.length, 1, "the reopen sends the card, not an opener");
    assert.equal(reviewers[1].prompts[0], "work R-2");
    await pool.stop();
  });

  it("opens nothing for a legacy reviewer ledger row — there is no lane to reattach", async (t) => {
    const f = fixture(t);
    const now = new Date().toISOString();
    writeLedger(f.dir, {
      version: 1,
      subagents: [
        {
          sessionKey: f.app,
          actorKind: "claude",
          subagentId: "rev-1",
          role: "reviewer",
          card: "R-1",
          status: "running",
          startedAt: now,
          lastSeenAt: now,
        },
      ],
    });
    const fake = fakePool();
    const pool = createSessionPool({ opts: optsFor(f), kindPool: fake });
    t.after(() => pool.stop());
    await pool.start();

    assert.equal(fake.opened.length, 0, "a review card is dispatched only through its own queue row");
    await pool.stop();
  });

  it("answers a question in the director lane even when the subagent budget is zero", async (t) => {
    const f = fixture(t);
    const skillDir = join(f.dir, ".claude", "skills", "director");
    mkdirSync(join(skillDir, "references"), { recursive: true });
    writeFileSync(join(skillDir, "SKILL.md"), "---\nname: director\n---\n", "utf8");
    writeFileSync(join(skillDir, "references", "core.md"), "# policy\n", "utf8");
    const fake = fakePool();
    const pool = createSessionPool({ opts: optsFor(f, { maxConcurrency: 0 }), kindPool: fake });
    t.after(() => pool.stop());
    await pool.start();
    enqueueCard(join(f.dir), {
      id: "question:T-1:q-1",
      queue_kind: "question",
      role: "question",
      card: "T-1",
      project: "P",
      agent: "alice",
      target_dir: f.app,
      question_id: "q-1",
      question: "Which option?",
      asked_at: "2026-01-01T00:00:00Z",
    });
    await pool.routeQuestionsNow();

    const director = fake.opened.find((handle) => handle.role === "director" && handle.cwd === f.app);
    assert.ok(director, "a question wakes the director lane, not the reviewer lane");
    assert.deepEqual(
      director.agentEnv,
      { TASKCTL_LANE: "director" },
      "the decision lane's board surface rides the session env (TP-0594)",
    );
    assert.equal(
      director.skillPath,
      join(skillDir, "SKILL.md"),
      "a fresh director session loads its skill at open, with no extra turn",
    );
    assert.equal(director.prompts.length, 1, "the decision row is the first turn");
    assert.doesNotMatch(director.prompts[0], /^\/director/, "no opener message");
    assert.match(
      director.systemPrompt,
      /You are Director for the P project\./,
      "the director lane carries its runtime identity system prompt",
    );
    assert.doesNotMatch(
      director.systemPrompt,
      /Role workflow fallback \(Director decision hub\):/,
      "when the director skill is loaded inline, the fallback charter is omitted",
    );
    assert.match(director.prompts[0], /You are the Director/);
    assert.match(director.prompts[0], /--agent Director --actor-kind claude/);
    assert.doesNotMatch(director.prompts[0], /--agent alice/);
    assert.match(director.prompts[0], /Which option\?/);
    assert.match(director.prompts[0], /start nothing for this row/);
    assert.doesNotMatch(director.prompts[0], /Bounded delegation/);
    assert.match(director.prompts[0], /--kind note/);
    assert.match(director.prompts[0], /issue move T-1 todo/);
    assert.doesNotMatch(director.prompts[0], /Director skill:/);
    assert.equal(readCards(f.dir).value.cards[0].status, "done");
  });

  it("loads the director skill inline when the kind has no message opener", async (t) => {
    const f = fixture(t);
    const skillDir = join(f.dir, ".codex", "skills", "director");
    mkdirSync(join(skillDir, "references"), { recursive: true });
    writeFileSync(join(skillDir, "SKILL.md"), "---\nname: director\n---\n", "utf8");
    writeFileSync(join(skillDir, "references", "core.md"), "# policy\n", "utf8");
    const fake = fakePool();
    const pool = createSessionPool({
      opts: optsFor(f, { actorKind: "codex", maxConcurrency: 0 }),
      kindPool: fake,
    });
    t.after(() => pool.stop());
    await pool.start();
    enqueueCard(join(f.dir), {
      id: "question:T-1:q-1",
      queue_kind: "question",
      role: "question",
      card: "T-1",
      project: "P",
      agent: "alice",
      target_dir: f.app,
      question_id: "q-1",
      question: "Which option?",
      asked_at: "2026-01-01T00:00:00Z",
    });
    await pool.routeQuestionsNow();

    const director = fake.opened.find((handle) => handle.role === "director" && handle.cwd === f.app);
    assert.ok(director, "the codex director lane opens");
    assert.equal(director.skillPath, join(skillDir, "SKILL.md"));
    assert.equal(director.prompts.length, 1, "the skill is loaded at open, not by an extra turn");
    assert.doesNotMatch(director.prompts[0], /^\/director/);
    assert.match(director.prompts[0], /You are the Director/);
    assert.match(director.prompts[0], /--agent Director --actor-kind codex/);
    assert.doesNotMatch(director.prompts[0], /Director skill:/);
    assert.equal(readCards(f.dir).value.cards[0].status, "done");

    const ledgerFile = join(f.dir, "subagents.state.json");
    const ledger = existsSync(ledgerFile)
      ? JSON.parse(readFileSync(ledgerFile, "utf8"))
      : { subagents: [] };
    assert.deepEqual(ledger.subagents, [], "a question turn is not a subagent");
    await pool.stop();
  });

  it("opens the director lane on the kind that carries the director skill", async (t) => {
    // Installation location is the routing: the supervisor runs as claude, but the
    // director skill is installed under codex, so the director conversation must be
    // a codex session (inline skill, not Claude's /meerkat-director opener).
    const f = fixture(t);
    const board = join(f.dir, ".claude", "skills", "meerkat-cli");
    mkdirSync(board, { recursive: true });
    writeFileSync(join(board, "SKILL.md"), "---\nname: meerkat-cli\n---\n", "utf8");
    const skillDir = join(f.dir, ".codex", "skills", "director");
    mkdirSync(join(skillDir, "references"), { recursive: true });
    writeFileSync(join(skillDir, "SKILL.md"), "---\nname: director\n---\n", "utf8");
    writeFileSync(join(skillDir, "references", "core.md"), "# policy\n", "utf8");

    const fake = fakePool();
    const pool = createSessionPool({
      opts: optsFor(f, { actorKind: "claude", maxConcurrency: 0 }),
      kindPool: fake,
    });
    t.after(() => pool.stop());
    await pool.start();
    enqueueCard(join(f.dir), {
      id: "question:T-1:q-1",
      queue_kind: "question",
      role: "question",
      card: "T-1",
      project: "P",
      agent: "alice",
      target_dir: f.app,
      question_id: "q-1",
      question: "Which option?",
      asked_at: "2026-01-01T00:00:00Z",
    });
    await pool.routeQuestionsNow();

    const director = fake.opened.find((handle) => handle.role === "director" && handle.cwd === f.app);
    assert.ok(director, "the director lane opens");
    assert.equal(director.skillPath, join(skillDir, "SKILL.md"), "the codex skill is loaded at open");
    assert.doesNotMatch(director.prompts[0], /^\/director/, "not the Claude opener");
    assert.match(director.prompts[0], /You are the Director/);
    assert.match(director.prompts[0], /--agent Director --actor-kind codex/);
    assert.doesNotMatch(director.prompts[0], /--actor-kind claude/);
    assert.equal(readCards(f.dir).value.cards[0].status, "done");
    await pool.stop();
  });

  it("leaves a handoff pending while the worker's turn is still in flight", async (t) => {
    const f = fixture(t);
    let releaseFirst;
    const firstTurn = new Promise((resolve) => {
      releaseFirst = resolve;
    });
    let sends = 0;
    const fake = fakePool({
      behavior: async () => {
        sends += 1;
        if (sends === 1) await firstTurn;
        return {};
      },
    });
    const pool = createSessionPool({ opts: optsFor(f), kindPool: fake });
    t.after(() => pool.stop());
    await pool.start();
    enqueueCard(join(f.dir), card(f, "T-1", f.app));
    const running = pool.tick();
    await new Promise((resolve) => setTimeout(resolve, 10));

    // A second pending row for the same worker key, as a director release +
    // poll re-claim could leave behind. It must not be sent into the busy turn.
    const file = join(f.dir, "cards.queue.json");
    const value = JSON.parse(readFileSync(file, "utf8"));
    value.cards.push({
      version: 1,
      id: "T-1-worker-second",
      queue_kind: "handoff",
      role: "worker",
      card: "T-1",
      agent: "alice",
      project: "P",
      target_dir: f.app,
      round: 1,
      worker_key: "worker:T-1:r1",
      handoff: "work T-1",
      status: "pending",
      enqueuedAt: new Date().toISOString(),
      attempts: 0,
    });
    writeFileSync(file, JSON.stringify(value), "utf8");

    await pool.tick();
    assert.equal(sends, 1, "no second prompt is sent into the running session");
    assert.equal(
      readCards(f.dir).value.cards.find((entry) => entry.id === "T-1-worker-second").status,
      "pending",
    );

    releaseFirst();
    await running;
    await pool.stop();
  });

  it("routes a question while another worker's turn is still in flight", async (t) => {
    const f = fixture(t);
    let releaseWorker;
    const workerTurn = new Promise((resolve) => {
      releaseWorker = resolve;
    });
    const fake = fakePool({
      behavior: async ({ handle }) => {
        if (handle.role === "worker") await workerTurn;
        return {};
      },
    });
    const pool = createSessionPool({ opts: optsFor(f), kindPool: fake });
    t.after(() => pool.stop());
    await pool.start();
    enqueueCard(join(f.dir), card(f, "T-1", f.app));
    enqueueCard(join(f.dir), {
      id: "question:T-2:q-1",
      queue_kind: "question",
      role: "question",
      card: "T-2",
      project: "P",
      agent: "alice",
      target_dir: f.app,
      question_id: "q-1",
      question: "Which option?",
    });

    const running = pool.tick();
    await new Promise((resolve) => setTimeout(resolve, 10));
    // The dispatch tick is blocked on T-1's worker turn. The official question
    // clock must still reach the director, or the worker's in-turn wait can only
    // time out.
    await pool.routeQuestionsNow();

    assert.ok(
      fake.opened.some((handle) => handle.role === "director"),
      "the director is routed while the worker holds",
    );
    assert.equal(
      readCards(f.dir).value.cards.find((entry) => entry.id === "question:T-2:q-1").status,
      "done",
    );

    releaseWorker();
    await running;
    await pool.stop();
  });

  it("requeues a question row when the director's note did not release the card", async (t) => {
    const f = fixture(t);
    const fake = fakePool();
    const seen = [];
    const pool = createSessionPool({
      opts: optsFor(f),
      kindPool: fake,
      readQuestionOutcome: async (input) => {
        seen.push(input);
        return { ok: true, settled: false, status: "in_progress" };
      },
    });
    t.after(() => pool.stop());
    await pool.start();
    enqueueCard(join(f.dir), {
      id: "question:T-1:q-1",
      queue_kind: "question",
      role: "question",
      card: "T-1",
      project: "P",
      agent: "alice",
      target_dir: f.app,
      question_id: "q-1",
      question: "Which option?",
      asked_at: "2026-01-01T00:00:00Z",
    });
    await pool.routeQuestionsNow();

    assert.deepEqual(seen.map((input) => [input.card, input.questionId]), [["T-1", "q-1"]]);
    const row = readCards(f.dir).value.cards.find((card) => card.id === "question:T-1:q-1");
    assert.equal(row.status, "pending", "the row is retried, not abandoned");
    assert.equal(row.attempts, 1);
    assert.match(row.lastError, /did not settle/);
    assert.ok(Date.parse(row.retry_at) > Date.now(), "the retry waits out the backoff");
    await pool.stop();
  });

  it("backs off a failed question turn instead of spinning", async (t) => {
    const f = fixture(t);
    const fake = fakePool({ behavior: async () => ({ ok: false, error: "spawn error" }) });
    const pool = createSessionPool({ opts: optsFor(f), kindPool: fake });
    t.after(() => pool.stop());
    await pool.start();
    enqueueCard(join(f.dir), {
      id: "question:T-1:q-8",
      queue_kind: "question",
      role: "question",
      card: "T-1",
      project: "P",
      agent: "alice",
      target_dir: f.app,
      question_id: "q-8",
      question: "Which option?",
    });
    await pool.routeQuestionsNow();

    const row = readCards(f.dir).value.cards.find((card) => card.id === "question:T-1:q-8");
    assert.equal(row.status, "pending");
    assert.equal(row.attempts, 1);
    assert.ok(Date.parse(row.retry_at) > Date.now(), "the one-second interval must not retry at once");
    await pool.stop();
  });

  it("fails a question row after two unsettled turns", async (t) => {
    const f = fixture(t);
    const fake = fakePool();
    const pool = createSessionPool({
      opts: optsFor(f),
      kindPool: fake,
      readQuestionOutcome: async () => ({ ok: true, settled: false, status: "in_progress" }),
    });
    t.after(() => pool.stop());
    await pool.start();
    enqueueCard(join(f.dir), {
      id: "question:T-1:q-9",
      queue_kind: "question",
      role: "question",
      card: "T-1",
      project: "P",
      agent: "alice",
      target_dir: f.app,
      question_id: "q-9",
      question: "Which option?",
    });
    await pool.routeQuestionsNow();
    // The retry is due after the backoff; drive it directly instead of sleeping.
    const file = join(f.dir, "cards.queue.json");
    const value = JSON.parse(readFileSync(file, "utf8"));
    value.cards.find((card) => card.id === "question:T-1:q-9").retry_at = null;
    writeFileSync(file, JSON.stringify(value), "utf8");
    await pool.routeQuestionsNow();

    const row = readCards(f.dir).value.cards.find((card) => card.id === "question:T-1:q-9");
    assert.equal(row.status, "failed");
    assert.equal(row.attempts, 2);
    await pool.stop();
  });

  it("completes a question row when the card was released or escalated", async (t) => {
    const f = fixture(t);
    const fake = fakePool();
    const pool = createSessionPool({
      opts: optsFor(f),
      kindPool: fake,
      readQuestionOutcome: async () => ({ ok: true, settled: true, status: "todo" }),
    });
    t.after(() => pool.stop());
    await pool.start();
    enqueueCard(join(f.dir), {
      id: "question:T-1:q-2",
      queue_kind: "question",
      role: "question",
      card: "T-1",
      project: "P",
      agent: "alice",
      target_dir: f.app,
      question_id: "q-2",
      question: "Which option?",
    });
    await pool.routeQuestionsNow();
    assert.equal(readCards(f.dir).value.cards[0].status, "done");
    await pool.stop();
  });

  it("settles an intake row by the request's status, not the turn's exit", async (t) => {
    const f = fixture(t);
    const fake = fakePool();
    const seen = [];
    const pool = createSessionPool({
      opts: optsFor(f),
      kindPool: fake,
      intakeOutcome: async (input) => {
        seen.push(input);
        return { ok: true, settled: true, status: "consumed" };
      },
    });
    t.after(() => pool.stop());
    await pool.start();
    enqueueCard(join(f.dir), {
      id: "intake:r-1",
      queue_kind: "question",
      role: "intake",
      card: null,
      project: "P",
      agent: "alice",
      target_dir: f.app,
      intake: true,
      request_id: "r-1",
      question_id: "intake:r-1",
      request_text: "make it so",
    });
    await pool.routeQuestionsNow();

    assert.deepEqual(seen.map((input) => input.requestId), ["r-1"]);
    assert.equal(readCards(f.dir).value.cards[0].status, "done");
    await pool.stop();
  });

  it("requeues an intake row while the request is still pending", async (t) => {
    const f = fixture(t);
    const fake = fakePool();
    const seen = [];
    const pool = createSessionPool({
      opts: optsFor(f),
      kindPool: fake,
      intakeOutcome: async (input) => {
        seen.push(input);
        return { ok: true, settled: false, status: "pending" };
      },
    });
    t.after(() => pool.stop());
    await pool.start();
    enqueueCard(join(f.dir), {
      id: "intake:r-2",
      queue_kind: "question",
      role: "intake",
      card: null,
      project: "P",
      agent: "alice",
      target_dir: f.app,
      intake: true,
      request_id: "r-2",
      question_id: "intake:r-2",
      request_text: "make it so",
    });
    await pool.routeQuestionsNow();

    assert.deepEqual(seen.map((input) => input.requestId), ["r-2"]);
    const row = readCards(f.dir).value.cards.find((card) => card.id === "intake:r-2");
    assert.equal(row.status, "pending", "the row is retried, not abandoned");
    assert.equal(row.attempts, 1);
    assert.match(row.lastError, /did not settle/);
    assert.ok(Date.parse(row.retry_at) > Date.now(), "the retry waits out the backoff");
    await pool.stop();
  });

  it("settles a replan row by the round marker, not the turn's exit", async (t) => {
    const f = fixture(t);
    const fake = fakePool();
    const seen = [];
    const pool = createSessionPool({
      opts: optsFor(f),
      kindPool: fake,
      replanOutcome: async (input) => {
        seen.push(input);
        return { ok: true, settled: true, stale: false, planned: true, children: 1, status: "todo" };
      },
    });
    t.after(() => pool.stop());
    await pool.start();
    enqueueCard(join(f.dir), {
      id: "replan:E-1:r2",
      queue_kind: "question",
      role: "replan",
      card: "E-1",
      project: "P",
      agent: "alice",
      target_dir: f.app,
      replan: true,
      round: 2,
      dispatch_key: "replan|E-1|r2",
      question_id: "replan|E-1|r2",
    });
    await pool.routeQuestionsNow();

    assert.deepEqual(
      seen.map((input) => ({ card: input.card, round: input.round })),
      [{ card: "E-1", round: 2 }],
      "the probe is asked about the row's card and round",
    );
    assert.equal(readCards(f.dir).value.cards[0].status, "done");
    await pool.stop();
  });

  it("requeues a replan row while the director planned nothing", async (t) => {
    const f = fixture(t);
    const fake = fakePool();
    const pool = createSessionPool({
      opts: optsFor(f),
      kindPool: fake,
      replanOutcome: async () => ({ ok: true, settled: false, stale: false, planned: false, status: "todo" }),
    });
    t.after(() => pool.stop());
    await pool.start();
    enqueueCard(join(f.dir), {
      id: "replan:E-2:r1",
      queue_kind: "question",
      role: "replan",
      card: "E-2",
      project: "P",
      agent: "alice",
      target_dir: f.app,
      replan: true,
      round: 1,
      dispatch_key: "replan|E-2|r1",
      question_id: "replan|E-2|r1",
    });
    await pool.routeQuestionsNow();

    const row = readCards(f.dir).value.cards.find((card) => card.id === "replan:E-2:r1");
    assert.equal(row.status, "pending", "a turn that wrote nothing is retried, not believed");
    assert.equal(row.attempts, 1);
    assert.match(row.lastError, /did not settle/);
    await pool.stop();
  });

  it("stamps loop_hold_at when a spent replan row parks the evolution no_plan", async (t) => {
    const f = fixture(t);
    const calls = join(f.dir, "calls.jsonl");
    writeFileSync(
      join(f.dir, "cli.mjs"),
      [
        'import { appendFileSync } from "node:fs";',
        `appendFileSync(${JSON.stringify(calls)}, JSON.stringify(process.argv.slice(2)) + "\\n");`,
        'process.stdout.write(JSON.stringify({ ok: true, data: {} }));',
      ].join("\n"),
    );
    const pool = createSessionPool({
      opts: optsFor(f),
      kindPool: fakePool(),
      replanOutcome: async () => ({ ok: true, settled: false, stale: false, planned: false, status: "todo" }),
      now: () => Date.parse("2026-11-18T00:00:00.000Z"),
    });
    t.after(() => pool.stop());
    await pool.start();
    enqueueCard(join(f.dir), {
      id: "replan:E-4:r1",
      queue_kind: "question",
      role: "replan",
      card: "E-4",
      project: "P",
      agent: "alice",
      target_dir: f.app,
      replan: true,
      round: 1,
      dispatch_key: "replan|E-4|r1",
      question_id: "replan|E-4|r1",
    });
    await pool.routeQuestionsNow();
    const queueFile = join(f.dir, "cards.queue.json");
    const raw = JSON.parse(readFileSync(queueFile, "utf8"));
    raw.cards[0].retry_at = null;
    writeFileSync(queueFile, `${JSON.stringify(raw, null, 2)}\n`);
    await pool.routeQuestionsNow();

    const recorded = existsSync(calls)
      ? readFileSync(calls, "utf8").trim().split("\n").filter(Boolean).map((line) => JSON.parse(line))
      : [];
    const marker = recorded.find(
      (argv) => argv.includes("issue") && argv.includes("meta") && argv.includes("E-4"),
    );
    assert.ok(marker, `the no_plan marker is written; calls: ${JSON.stringify(recorded)}`);
    assert.ok(marker.includes("loop_hold_code=no_plan"));
    assert.ok(
      marker.includes("loop_hold_at=2026-11-18T00:00:00.000Z"),
      "the marker carries the hold clock the phase's crash replay compares against",
    );
    await pool.stop();
  });

  it("settles a checkpoint row on its decision, and a stale row without a retry", async (t) => {
    const f = fixture(t);
    const fake = fakePool();
    let answer = { ok: true, settled: false, stale: false, decision: null, status: "todo" };
    const pool = createSessionPool({
      opts: optsFor(f),
      kindPool: fake,
      checkpointOutcome: async () => answer,
    });
    t.after(() => pool.stop());
    await pool.start();
    enqueueCard(join(f.dir), {
      id: "checkpoint:E-3:r1",
      queue_kind: "question",
      role: "checkpoint",
      card: "E-3",
      project: "P",
      agent: "alice",
      target_dir: f.app,
      checkpoint: true,
      round: 1,
      dispatch_key: "checkpoint|E-3|r1",
      question_id: "checkpoint|E-3|r1",
    });
    await pool.routeQuestionsNow();
    let row = readCards(f.dir).value.cards.find((card) => card.id === "checkpoint:E-3:r1");
    assert.equal(row.status, "pending", "a checkpoint with no decision is unsettled");

    // The card moved past the round: the row is stale, not retried.
    answer = { ok: true, settled: false, stale: true, decision: null, status: "todo" };
    const file = join(f.dir, "cards.queue.json");
    const value = JSON.parse(readFileSync(file, "utf8"));
    value.cards.find((card) => card.id === "checkpoint:E-3:r1").retry_at = null;
    writeFileSync(file, JSON.stringify(value), "utf8");
    await pool.routeQuestionsNow();
    row = readCards(f.dir).value.cards.find((card) => card.id === "checkpoint:E-3:r1");
    assert.equal(row.status, "done", "a newer delivery owns the decision");
    await pool.stop();
  });

  for (const [decision, writes] of [
    ["continue", true],
    ["adjust", true],
    ["stop", false],
    ["escalate", false],
  ]) {
    it(`applies a settled checkpoint decision: ${decision}`, async (t) => {
      const f = fixture(t);
      const calls = join(f.dir, "calls.jsonl");
      writeFileSync(
        join(f.dir, "cli.mjs"),
        [
          'import { appendFileSync } from "node:fs";',
          `appendFileSync(${JSON.stringify(calls)}, JSON.stringify(process.argv.slice(2)) + "\\n");`,
          'process.stdout.write(JSON.stringify({ ok: true, data: {} }));',
        ].join("\n"),
      );
      const pool = createSessionPool({
        opts: optsFor(f),
        kindPool: fakePool(),
        checkpointOutcome: async () => ({
          ok: true,
          settled: true,
          stale: false,
          decision,
          status: "todo",
        }),
      });
      t.after(() => pool.stop());
      await pool.start();
      enqueueCard(join(f.dir), {
        id: "checkpoint:E-5:r4",
        queue_kind: "question",
        role: "checkpoint",
        card: "E-5",
        project: "P",
        agent: "alice",
        target_dir: f.app,
        checkpoint: true,
        round: 4,
        dispatch_key: "checkpoint|E-5|r4",
        question_id: "checkpoint|E-5|r4",
      });
      await pool.routeQuestionsNow();

      const row = readCards(f.dir).value.cards.find((card) => card.id === "checkpoint:E-5:r4");
      assert.equal(row.status, "done", "a decided checkpoint is settled");
      const recorded = existsSync(calls)
        ? readFileSync(calls, "utf8").trim().split("\n").filter(Boolean).map((line) => JSON.parse(line))
        : [];
      const marker = recorded.find(
        (argv) => argv.includes("issue") && argv.includes("meta") && argv.includes("E-5"),
      );
      if (writes) {
        // continue/adjust renew the slice: the new baseline is the round before
        // the audited one, idempotent on replay.
        assert.ok(marker, `the epoch marker is written; calls: ${JSON.stringify(recorded)}`);
        assert.ok(marker.includes("checkpoint_round=3"));
      } else {
        // stop leaves the phase to refuse planning; escalate becomes the one
        // crash-safe hold path there. Neither writes an epoch here.
        assert.equal(marker, undefined, `no epoch write for ${decision}`);
      }
      await pool.stop();
    });
  }

  it("ends an intake row after two unsettled turns without parking a card", async (t) => {
    const f = fixture(t);
    const fake = fakePool();
    const pool = createSessionPool({
      opts: optsFor(f),
      kindPool: fake,
      intakeOutcome: async () => ({ ok: true, settled: false, status: "pending" }),
    });
    t.after(() => pool.stop());
    await pool.start();
    enqueueCard(join(f.dir), {
      id: "intake:r-3",
      queue_kind: "question",
      role: "intake",
      card: null,
      project: "P",
      agent: "alice",
      target_dir: f.app,
      intake: true,
      request_id: "r-3",
      question_id: "intake:r-3",
      request_text: "make it so",
    });
    await pool.routeQuestionsNow();
    // The retry is due after the backoff; drive it directly instead of sleeping.
    const file = join(f.dir, "cards.queue.json");
    const value = JSON.parse(readFileSync(file, "utf8"));
    value.cards.find((card) => card.id === "intake:r-3").retry_at = null;
    writeFileSync(file, JSON.stringify(value), "utf8");
    await pool.routeQuestionsNow();

    const row = readCards(f.dir).value.cards.find((card) => card.id === "intake:r-3");
    assert.equal(row.status, "failed");
    assert.equal(row.attempts, 2);
    await pool.stop();
  });

  it("ends an intake row whose turn kept failing (no card to park)", async (t) => {
    const f = fixture(t);
    const fake = fakePool({ behavior: async () => ({ ok: false, error: "spawn error" }) });
    const pool = createSessionPool({ opts: optsFor(f), kindPool: fake });
    t.after(() => pool.stop());
    await pool.start();
    enqueueCard(join(f.dir), {
      id: "intake:r-4",
      queue_kind: "question",
      role: "intake",
      card: null,
      project: "P",
      agent: "alice",
      target_dir: f.app,
      intake: true,
      request_id: "r-4",
      question_id: "intake:r-4",
      request_text: "make it so",
    });
    await pool.routeQuestionsNow();
    const file = join(f.dir, "cards.queue.json");
    const value = JSON.parse(readFileSync(file, "utf8"));
    value.cards.find((card) => card.id === "intake:r-4").retry_at = null;
    writeFileSync(file, JSON.stringify(value), "utf8");
    await pool.routeQuestionsNow();

    const row = readCards(f.dir).value.cards.find((card) => card.id === "intake:r-4");
    assert.equal(row.status, "failed");
    assert.equal(row.attempts, 2);
    await pool.stop();
  });

  it("does not verify a route row (it assigns, it does not answer)", async (t) => {
    const f = fixture(t);
    const fake = fakePool();
    const seen = [];
    const pool = createSessionPool({
      opts: optsFor(f),
      kindPool: fake,
      readQuestionOutcome: async (input) => {
        seen.push(input);
        return { ok: true, settled: false };
      },
    });
    t.after(() => pool.stop());
    await pool.start();
    enqueueCard(join(f.dir), {
      id: "route:T-7",
      queue_kind: "question",
      role: "question",
      card: "T-7",
      project: "P",
      agent: "alice",
      target_dir: f.app,
      route: true,
      title: "Wire the widget",
    });
    await pool.routeQuestionsNow();
    assert.deepEqual(seen, []);
    assert.equal(readCards(f.dir).value.cards[0].status, "done");
    await pool.stop();
  });

  it("completes the row fail-soft when the outcome read is unreadable", async (t) => {
    const f = fixture(t);
    const fake = fakePool();
    const pool = createSessionPool({
      opts: optsFor(f),
      kindPool: fake,
      readQuestionOutcome: async () => ({ ok: false, error: "down" }),
    });
    t.after(() => pool.stop());
    await pool.start();
    enqueueCard(join(f.dir), {
      id: "question:T-1:q-3",
      queue_kind: "question",
      role: "question",
      card: "T-1",
      project: "P",
      agent: "alice",
      target_dir: f.app,
      question_id: "q-3",
      question: "Which option?",
    });
    await pool.routeQuestionsNow();
    // The next poll re-enqueues it if the question is still open; a failed read
    // itself is not proof that the director failed.
    assert.equal(readCards(f.dir).value.cards[0].status, "done");
    await pool.stop();
  });

  it("routes an unowned card in the director lane", async (t) => {
    const f = fixture(t);
    const fake = fakePool();
    const pool = createSessionPool({ opts: optsFor(f), kindPool: fake });
    t.after(() => pool.stop());
    await pool.start();
    enqueueCard(join(f.dir), {
      id: "route:T-7",
      queue_kind: "question",
      role: "question",
      card: "T-7",
      project: "P",
      agent: "alice",
      target_dir: f.app,
      route: true,
      title: "Wire the widget",
      updated_at: "2026-01-01T00:00:00Z",
    });
    await pool.routeQuestionsNow();
    const director = fake.opened.find((handle) => handle.role === "director" && handle.cwd === f.app);
    assert.ok(director, "a route row wakes the director");
    assert.equal(director.prompts.length, 1, "the routing row is the first turn");
    assert.doesNotMatch(director.prompts[0], /^\/director/, "no opener message");
    assert.match(director.prompts[0], /unowned todo/);
    assert.match(director.prompts[0], /--agent Director --actor-kind claude/);
    assert.match(director.prompts[0], /issue assign T-7 --assignee <role>/);
    assert.match(director.prompts[0], /goes to the Worker role/);
    enqueueCard(join(f.dir), {
      id: "route:T-8",
      queue_kind: "question",
      role: "question",
      card: "T-8",
      project: "P",
      agent: "alice",
      target_dir: f.app,
      route: true,
      title: "Wire the second widget",
    });
    await pool.routeQuestionsNow();
    assert.equal(
      fake.opened.filter((handle) => handle.role === "director" && handle.cwd === f.app).length,
      1,
      "the resident director session is reused for the next row",
    );
    assert.equal(director.prompts.length, 2, "one turn per routing row, never an opener");
    assert.match(director.prompts[1], /unowned todo/);
    assert.match(director.prompts[1], /--agent Director --actor-kind claude/);
    assert.equal(readCards(f.dir).value.cards[0].status, "done");
    await pool.stop();
  });

  it("requeues a clean exit without spending an attempt", async (t) => {
    const f = fixture(t);
    const cleanExit = "claude exited (code=0, signal=null)";
    const fake = fakePool({ behavior: () => ({ ok: false, error: cleanExit }) });
    const pool = createSessionPool({ opts: optsFor(f), kindPool: fake });
    t.after(() => pool.stop());
    await pool.start();
    enqueueCard(join(f.dir), card(f, "T-1", f.app));
    await pool.tick();

    const [row] = readCards(f.dir).value.cards;
    assert.equal(row.status, "pending", "a transient clean exit is requeued, not failed");
    assert.equal(row.attempts, 0, "it is not a delivery attempt");
    assert.equal(row.recoveries, 1, "the crash-recovery counter bounds it");
    assert.equal(row.lastError, cleanExit);
    const handle = fake.opened.find((entry) => entry.role === "worker");
    assert.equal(handle.closed, true, "the dead handle is closed");
    await pool.stop();
  });

  it("records one card_turn duration line per finished turn", async (t) => {
    const f = fixture(t);
    const logs = [];
    const pool = createSessionPool({
      opts: optsFor(f),
      kindPool: fakePool(),
      log: (line, meta) => logs.push({ line, meta }),
    });
    t.after(() => pool.stop());
    await pool.start();
    enqueueCard(join(f.dir), card(f, "T-1", f.app));
    await pool.tick();

    const record = logs.find((entry) => entry.meta?.event === "card_turn");
    assert.ok(record, `one turn emits one duration line: ${JSON.stringify(logs)}`);
    assert.equal(record.meta.card, "T-1");
    assert.equal(record.meta.key, workerKey("T-1", 1));
    assert.equal(record.meta.outcome, "ok");
    assert.equal(record.meta.level, "info");
    assert.equal(typeof record.meta.duration_ms, "number");
    assert.ok(record.meta.duration_ms >= 0, "the duration is a measured age, not a timer");
    assert.equal("error" in record.meta, false, "a successful turn carries no error");
  });

  it("names a failed card_turn with its error and warn level", async (t) => {
    const f = fixture(t);
    const logs = [];
    const pool = createSessionPool({
      opts: optsFor(f),
      kindPool: fakePool({ behavior: () => ({ ok: false, error: "turn failed" }) }),
      log: (line, meta) => logs.push({ line, meta }),
    });
    t.after(() => pool.stop());
    await pool.start();
    enqueueCard(join(f.dir), card(f, "T-1", f.app));
    await pool.tick();

    const record = logs.find((entry) => entry.meta?.event === "card_turn");
    assert.ok(record);
    assert.equal(record.meta.outcome, "failed");
    assert.equal(record.meta.level, "warn");
    assert.equal(record.meta.error, "turn failed");
    assert.equal(record.meta.card, "T-1");
    assert.equal(record.meta.key, workerKey("T-1", 1));
  });

  it("checks a retried handoff against the board before dispatching it", async (t) => {
    const f = fixture(t);
    const fake = fakePool();
    const pool = createSessionPool({
      opts: optsFor(f),
      kindPool: fake,
      revalidateCard: () => ({ ok: true, status: "in_review", error: null }),
    });
    t.after(() => pool.stop());
    await pool.start();
    enqueueCard(join(f.dir), card(f, "T-1", f.app));
    setAttempts(f.dir, "T-1", 1);
    await pool.tick();

    const [row] = readCards(f.dir).value.cards;
    assert.equal(row.status, "done");
    const worker = fake.opened.find((entry) => entry.role === "worker");
    assert.equal(
      worker?.prompts.length ?? 0,
      0,
      "no worker turn is sent for a delivered card",
    );
    await pool.stop();
  });

  it("re-dispatches a retried handoff only while the card is still claimable", async (t) => {
    const f = fixture(t);
    const fake = fakePool();
    const pool = createSessionPool({
      opts: optsFor(f),
      kindPool: fake,
      revalidateCard: () => ({ ok: true, status: "todo", error: null }),
    });
    t.after(() => pool.stop());
    await pool.start();
    enqueueCard(join(f.dir), card(f, "T-1", f.app));
    setAttempts(f.dir, "T-1", 1);
    await pool.tick();

    const worker = fake.opened.find((entry) => entry.role === "worker");
    assert.ok(worker, "a still-claimable card is retried");
    assert.match(worker.prompts[0], /work T-1/);
    assert.equal(readCards(f.dir).value.cards[0].status, "done");
    await pool.stop();
  });

  it("requeues a retried handoff when the board check cannot be read", async (t) => {
    const f = fixture(t);
    const fake = fakePool();
    const pool = createSessionPool({
      opts: optsFor(f),
      kindPool: fake,
      revalidateCard: () => ({ ok: false, status: null, error: "down" }),
    });
    t.after(() => pool.stop());
    await pool.start();
    enqueueCard(join(f.dir), card(f, "T-1", f.app));
    setAttempts(f.dir, "T-1", 1);
    await pool.tick();

    const [row] = readCards(f.dir).value.cards;
    assert.equal(row.status, "pending", "an unreadable check does not spawn a worker");
    assert.equal(row.attempts, 2);
    const worker = fake.opened.find((entry) => entry.role === "worker");
    assert.equal(worker?.prompts.length ?? 0, 0, "no turn is sent on an unreadable check");
    await pool.stop();
  });

  it("warns once when the actor kind has no per-role tool surface", async (t) => {
    const f = fixture(t);
    const lines = [];
    const fake = fakePool();
    const pool = createSessionPool({
      opts: optsFor(f, { actorKind: "codex" }),
      kindPool: fake,
      log: (line) => lines.push(line),
    });
    t.after(() => pool.stop());
    await pool.start();
    enqueueCard(join(f.dir), card(f, "R-1", f.app, "reviewer"));
    enqueueCard(join(f.dir), card(f, "R-2", f.api, "reviewer"));
    await pool.tick();

    const warnings = lines.filter((line) => /no per-role tool surface/.test(line));
    assert.equal(warnings.length, 1, "the missing boundary is reported once, not every batch");
    await pool.stop();
  });

  it("warns for the card's kind, not the supervisor's primary kind", async (t) => {
    // A Codex review row under a Claude primary still has no per-role surface.
    // Reading `opts.actorKind` here would miss it.
    const f = fixture(t);
    const lines = [];
    const fake = fakePool();
    const pool = createSessionPool({
      opts: optsFor(f, { actorKind: "claude" }),
      kindPool: fake,
      log: (line) => lines.push(line),
    });
    t.after(() => pool.stop());
    await pool.start();
    enqueueCard(join(f.dir), { ...card(f, "R-1", f.app, "reviewer"), actor_kind: "codex" });
    await pool.tick();

    const warnings = lines.filter((line) => /no per-role tool surface/.test(line));
    assert.equal(warnings.length, 1);
    assert.match(warnings[0], /\bcodex\b/, "the warning names the session's kind");
    await pool.stop();
  });

  it("runs project turns concurrently instead of serializing directories", async (t) => {
    const f = fixture(t);
    let active = 0;
    let maxActive = 0;
    const fake = fakePool({
      behavior: async () => {
        active += 1;
        maxActive = Math.max(maxActive, active);
        await new Promise((resolve) => setTimeout(resolve, 25));
        active -= 1;
        return {};
      },
    });
    const pool = createSessionPool({ opts: optsFor(f, { maxConcurrency: 2 }), kindPool: fake });
    t.after(() => pool.stop());
    await pool.start();
    enqueueCard(join(f.dir), card(f, "A-1", f.app));
    enqueueCard(join(f.dir), card(f, "B-1", f.api));
    await pool.tick();

    assert.equal(maxActive, 2, "both directories' turns were in flight at once");
    const cards = readCards(f.dir).value.cards;
    assert.deepEqual(cards.map((entry) => entry.status), ["done", "done"]);
    const ledger = readLedger(f.dir).value;
    assert.equal(ledger.subagents.length, 2, "both concurrent turns recorded their subagent");
    assert.deepEqual(ledger.subagents.map((entry) => entry.status), ["completed", "completed"]);
    assert.deepEqual(
      new Set(ledger.subagents.map((entry) => entry.card)),
      new Set(["A-1", "B-1"]),
    );
    await pool.stop();
  });

  it("respects the per-project concurrency cap", async (t) => {
    const f = fixture(t);
    const fake = fakePool();
    const pool = createSessionPool({
      opts: optsFor(f, { projectConcurrency: 1 }),
      kindPool: fake,
    });
    t.after(() => pool.stop());
    await pool.start();
    enqueueCard(join(f.dir), card(f, "T-1", f.app));
    enqueueCard(join(f.dir), card(f, "T-2", f.app));
    await pool.tick();
    const cards = readCards(f.dir).value.cards;
    assert.equal(cards.filter((entry) => entry.status === "done").length, 1);
    assert.equal(cards.filter((entry) => entry.status === "pending").length, 1);
    await pool.stop();
  });

  it("counts a project's worktrees as one project", async (t) => {
    const f = fixture(t);
    const fake = fakePool();
    const pool = createSessionPool({
      opts: optsFor(f, { projectConcurrency: 1 }),
      kindPool: fake,
    });
    t.after(() => pool.stop());
    await pool.start();
    // Two worktrees of one project: different directories, one project slot.
    const one = join(f.app, ".worktrees", "T-1");
    const two = join(f.app, ".worktrees", "T-2");
    mkdirSync(one, { recursive: true });
    mkdirSync(two, { recursive: true });
    enqueueCard(join(f.dir), { ...card(f, "T-1", one), project_dir: f.app });
    enqueueCard(join(f.dir), { ...card(f, "T-2", two), project_dir: f.app });
    await pool.tick();
    const cards = readCards(f.dir).value.cards;
    assert.equal(cards.filter((entry) => entry.status === "done").length, 1);
    assert.equal(
      cards.filter((entry) => entry.status === "pending").length,
      1,
      "the second worktree waits on the project cap, not on a directory",
    );
    await pool.stop();
  });

  it("requeues a failed batch and fails a card with no target directory", async (t) => {
    const f = fixture(t);
    let fail = true;
    const fake = fakePool({
      // An infrastructure failure (BM-03): the whitelist sends it back around.
      behavior: () => (fail ? { ok: false, error: "turn timed out after 1800000ms" } : {}),
    });
    const pool = createSessionPool({ opts: optsFor(f), kindPool: fake });
    t.after(() => pool.stop());
    await pool.start();
    enqueueCard(join(f.dir), card(f, "T-1", f.app));
    enqueueCard(join(f.dir), { ...card(f, "T-2", ""), target_dir: "" });
    await pool.tick();
    const cards = readCards(f.dir).value.cards;
    const failed = cards.find((entry) => entry.card === "T-2");
    const requeued = cards.find((entry) => entry.card === "T-1");
    assert.equal(failed.status, "failed");
    assert.equal(requeued.status, "pending");
    assert.equal(requeued.attempts, 1);
    assert.match(requeued.lastError, /turn timed out/);
    fail = false;
    await pool.tick();
    assert.equal(readCards(f.dir).value.cards.find((entry) => entry.card === "T-1").status, "done");
    // TP-0580 — the two attempts' run records are one merged trail, ordered by
    // a seq that continues across the requeue instead of restarting at 1.
    const transcript = readWorkerTranscript(f.dir, workerKey("T-1", 1));
    assert.deepEqual(
      transcript.turns.map((turn) => turn.seq),
      [1, 2, 3],
      "attempt 2's rows follow attempt 1's with continuing seqs",
    );
    assert.equal(transcript.turns[1].kind, "dispatch", "attempt 2 opens after attempt 1's rows");
    await pool.stop();
  });

  it("re-reads the board after a successful worker turn without a separate subagent id", async (t) => {
    const f = fixture(t);
    const fake = fakePool();
    const checks = [];
    const pool = createSessionPool({
      opts: optsFor(f),
      kindPool: fake,
      revalidateCard: ({ card: ref }) => {
        checks.push(ref);
        return { ok: true, status: "in_review", error: null };
      },
    });
    t.after(() => pool.stop());
    await pool.start();
    enqueueCard(join(f.dir), card(f, "T-1", f.app));
    await pool.tick();

    const [row] = readCards(f.dir).value.cards;
    assert.equal(row.status, "done");
    assert.equal(row.lastError, null);
    assert.equal(row.attempts, 0);
    assert.deepEqual(checks, ["T-1"], "the turn's exit code is not the board's proof");
    await pool.stop();
  });

  it("requeues a failed worker turn when the board still calls the card todo", async (t) => {
    const f = fixture(t);
    const fake = fakePool({
      behavior: () => ({ ok: false, error: "turn timed out after 1800000ms" }),
    });
    const pool = createSessionPool({
      opts: optsFor(f),
      kindPool: fake,
      revalidateCard: () => ({ ok: true, status: "todo", error: null }),
    });
    t.after(() => pool.stop());
    await pool.start();
    enqueueCard(join(f.dir), card(f, "T-1", f.app));
    await pool.tick();

    const [row] = readCards(f.dir).value.cards;
    assert.equal(row.status, "pending");
    assert.equal(row.attempts, 1);
    assert.match(row.lastError, /turn timed out/);
    await pool.stop();
  });

  it("requeues a failed worker turn when the board check cannot be read", async (t) => {
    const f = fixture(t);
    const fake = fakePool({
      behavior: () => ({ ok: false, error: "turn timed out after 1800000ms" }),
    });
    const pool = createSessionPool({
      opts: optsFor(f),
      kindPool: fake,
      revalidateCard: () => ({ ok: false, status: null, error: "down" }),
    });
    t.after(() => pool.stop());
    await pool.start();
    enqueueCard(join(f.dir), card(f, "T-1", f.app));
    await pool.tick();

    const [row] = readCards(f.dir).value.cards;
    assert.equal(row.status, "pending", "an unreadable check is not proof the handoff landed");
    assert.equal(row.attempts, 1);
    await pool.stop();
  });

  it("fails the row and parks the card when its worker session cannot be restored", async (t) => {
    const f = fixture(t);
    const calls = recordCli(f);
    writeFileSync(
      join(f.dir, "sessions.state.json"),
      JSON.stringify({
        version: 3,
        projects: {
          "worker:T-1:r1": {
            status: "blocked",
            blocked: true,
            card: "T-1",
            round: 1,
            sessionId: "sid-1",
          },
        },
      }),
    );
    const fake = fakePool();
    const pool = createSessionPool({ opts: optsFor(f), kindPool: fake });
    t.after(() => pool.stop());
    await pool.start();
    enqueueCard(join(f.dir), card(f, "T-1", f.app));
    await pool.tick();

    const [row] = readCards(f.dir).value.cards;
    assert.equal(row.status, "failed");
    assert.equal(row.attempts, 0, "an unrestorable session is not a turn attempt");
    assert.ok(
      calls().some(
        (argv) =>
          argv.includes("issue") &&
          argv.includes("hold") &&
          argv.includes("T-1") &&
          argv.includes("resource"),
      ),
      "the card is parked at once instead of waiting for the stale recovery",
    );
    assert.equal(fake.opened.length, 0, "no session is opened for a blocked record");
    await pool.stop();
  });

  it("requeues below the handoff bound and holds the card at it", async (t) => {
    const f = fixture(t);
    const calls = recordCli(f);
    const lines = [];
    const fake = fakePool({
      // A whitelisted infrastructure failure: only the attempt bound stops it.
      behavior: () => ({ ok: false, error: "turn timed out after 1800000ms" }),
    });
    const pool = createSessionPool({
      opts: optsFor(f),
      kindPool: fake,
      revalidateCard: () => ({ ok: true, status: "todo", error: null }),
      log: (line) => lines.push(line),
    });
    t.after(() => pool.stop());
    await pool.start();
    enqueueCard(join(f.dir), card(f, "T-1", f.app));

    await pool.tick();
    let [row] = readCards(f.dir).value.cards;
    assert.equal(row.status, "pending");
    assert.equal(row.attempts, 1);
    assert.equal(
      calls().some((argv) => argv.includes("move")),
      false,
      "a turn below the bound leaves the claim in place",
    );

    await pool.tick();
    [row] = readCards(f.dir).value.cards;
    assert.equal(row.attempts, 2);

    const beforeBound = lines.length;
    await pool.tick();
    [row] = readCards(f.dir).value.cards;
    assert.equal(row.status, "failed", "the third failed turn exhausts the row's budget");
    assert.equal(row.attempts, 3);
    const recorded = calls();
    assert.ok(
      recorded.some(
        (argv) =>
          argv.includes("issue") &&
          argv.includes("hold") &&
          argv.includes("T-1") &&
          argv.includes("resource") &&
          argv.includes("--file"),
      ),
      "the card is atomically held blocked/resource with its comment at the bound",
    );
    assert.ok(
      lines
        .slice(beforeBound)
        .some((line) => /row failed after 3 attempt\(s\); card held blocked\/resource/.test(line)),
      "the log names the terminal state",
    );
    assert.equal(
      lines
        .slice(beforeBound)
        .some((line) => /failed \(turn_timeout\): turn timed out after 1800000ms — requeued/.test(line)),
      false,
      "the third failure is not reported as a requeue",
    );
    await pool.stop();
  });

  it("holds a review card blocked/resource when its handoff attempts are exhausted", async (t) => {
    const f = fixture(t);
    const calls = recordCli(f);
    const fake = fakePool({
      behavior: () => ({ ok: false, error: "turn timed out after 1800000ms" }),
    });
    const pool = createSessionPool({ opts: optsFor(f), kindPool: fake });
    t.after(() => pool.stop());
    await pool.start();
    enqueueCard(join(f.dir), card(f, "R-1", f.app, "reviewer"));
    setAttempts(f.dir, "R-1", 2);
    await pool.tick();

    const [row] = readCards(f.dir).value.cards;
    assert.equal(row.status, "failed");
    assert.equal(row.attempts, 3);
    assert.ok(
      calls().some(
        (argv) => argv.includes("issue") && argv.includes("hold") && argv.includes("R-1"),
      ),
      "a review that cannot finish is held, not left in_progress",
    );
    await pool.stop();
  });

  it("replaces a closed handle and retries once without spending an attempt", async (t) => {
    const f = fixture(t);
    installRole(f.dir, { id: "linus", agent: "Linus", lanes: ["worker"] });
    let closedOnce = false;
    const fake = fakePool({
      behavior: ({ handle }) => {
        if (!closedOnce) {
          closedOnce = true;
          handle.closed = true;
          return { ok: false, error: "session is closed" };
        }
        return {};
      },
    });
    const pool = createSessionPool({ opts: optsFor(f), kindPool: fake });
    t.after(() => pool.stop());
    await pool.start();
    enqueueCard(join(f.dir), { ...card(f, "T-1", f.app), agent: "Linus" });
    await pool.tick();

    const [row] = readCards(f.dir).value.cards;
    assert.equal(row.status, "done");
    assert.equal(row.attempts, 0, "a dead handle is not a work attempt");
    const workers = fake.opened.filter(
      (handle) => handle.role === "worker" && handle.cwd === f.app,
    );
    assert.equal(workers.length, 2, "a fresh conversation replaces the closed one");
    // TP-0425 — an inline host receives the role skill at open, so the reopened
    // conversation already holds it; a pointer would only buy a second read.
    assert.equal(
      workers[1].skillPath,
      join(f.dir, ".claude", "skills", "linus", "SKILL.md"),
      "the reopened conversation loads the role skill itself",
    );
    assert.equal(workers[1].prompts[0], "work T-1", "the card turn carries no skill pointer");
    await pool.stop();
  });

  it("keeps the Role skill pointer on a reopen when no skill was loaded at open", async (t) => {
    const f = fixture(t);
    installRole(f.dir, { id: "linus", agent: "Linus", lanes: ["worker"] });
    let closedOnce = false;
    const fake = fakePool({
      behavior: ({ handle }) => {
        if (!closedOnce) {
          closedOnce = true;
          handle.closed = true;
          return { ok: false, error: "session is closed" };
        }
        return {};
      },
    });
    const pool = createSessionPool({ opts: optsFor(f), kindPool: fake });
    t.after(() => pool.stop());
    await pool.start();
    // A kind with no injection point (skillLoadMode → "none"): the conversation
    // cannot hold the skill unless the card prompt names it.
    enqueueCard(join(f.dir), {
      ...card(f, "T-1", f.app),
      agent: "Linus",
      actor_kind: "openclaw",
    });
    await pool.tick();

    const [row] = readCards(f.dir).value.cards;
    assert.equal(row.status, "done");
    const workers = fake.opened.filter(
      (handle) => handle.role === "worker" && handle.cwd === f.app,
    );
    assert.equal(workers.length, 2, "a fresh conversation replaces the closed one");
    assert.equal(workers[1].skillPath, null, "no adapter loaded the skill for this kind");
    assert.equal(
      workers[1].prompts[0],
      `Role skill: ${join(f.dir, ".claude", "skills", "linus", "SKILL.md")} — read it before acting.\n\nwork T-1`,
      "the card turn keeps the pointer when the conversation has no skill",
    );
    await pool.stop();
  });

  it("adds the Role skill pointer when the inline skill path no longer resolves", async (t) => {
    const f = fixture(t);
    installRole(f.dir, { id: "linus", agent: "Linus", lanes: ["worker"] });
    const skillFile = join(f.dir, ".claude", "skills", "linus", "SKILL.md");
    let closedOnce = false;
    const fake = fakePool({
      behavior: ({ handle }) => {
        if (!closedOnce) {
          closedOnce = true;
          handle.closed = true;
          // The role was uninstalled while the card ran: the reopened
          // conversation is handed a path no adapter can read.
          rmSync(skillFile);
          return { ok: false, error: "session is closed" };
        }
        return {};
      },
    });
    const pool = createSessionPool({ opts: optsFor(f), kindPool: fake });
    t.after(() => pool.stop());
    await pool.start();
    enqueueCard(join(f.dir), { ...card(f, "T-1", f.app), agent: "Linus" });
    await pool.tick();

    const [row] = readCards(f.dir).value.cards;
    assert.equal(row.status, "done");
    const workers = fake.opened.filter(
      (handle) => handle.role === "worker" && handle.cwd === f.app,
    );
    assert.equal(workers.length, 2, "a fresh conversation replaces the closed one");
    assert.equal(workers[1].skillPath, skillFile, "the adapter was handed the stale path");
    assert.equal(
      workers[1].prompts[0],
      `Role skill: ${skillFile} — read it before acting.\n\nwork T-1`,
      "a path the adapter cannot read does not count as a loaded skill",
    );
    await pool.stop();
  });

  it("runs each review card in its own session and completes both", async (t) => {
    const f = fixture(t);
    const fake = fakePool();
    const pool = createSessionPool({
      opts: optsFor(f),
      kindPool: fake,
      // A successful review delivers: the review card leaves in_progress.
      revalidateCard: () => ({ ok: true, status: "in_review", error: null }),
    });
    t.after(() => pool.stop());
    await pool.start();
    enqueueCard(join(f.dir), card(f, "R-1", f.app, "reviewer"));
    enqueueCard(join(f.dir), card(f, "R-2", f.app, "reviewer"));
    await pool.tick();

    const rows = readCards(f.dir).value.cards;
    assert.deepEqual(rows.map((row) => row.status), ["done", "done"]);
    assert.deepEqual(rows.map((row) => row.lastError), [null, null]);
    const reviewers = fake.opened.filter(
      (handle) => handle.role === "reviewer" && handle.cwd === f.app,
    );
    assert.equal(reviewers.length, 2, "one top-level session per review card");
    assert.deepEqual(
      reviewers.map((handle) => handle.prompts[0]).sort(),
      ["work R-1", "work R-2"],
      "no card's handoff crosses into another's session",
    );
    await pool.stop();
  });

  it("parks a review turn that ended without a verdict", async (t) => {
    const f = fixture(t);
    const calls = recordCli(f);
    const fake = fakePool();
    const pool = createSessionPool({
      opts: optsFor(f),
      kindPool: fake,
      // The reviewer spoke, but the card is still in_progress: no delivery.
      revalidateCard: () => ({ ok: true, status: "in_progress", error: null }),
    });
    t.after(() => pool.stop());
    await pool.start();
    enqueueCard(join(f.dir), card(f, "R-1", f.app, "reviewer"));
    await pool.tick();

    const [row] = readCards(f.dir).value.cards;
    // BM-03 — a turn that ran and delivered nothing is an agent failure: not
    // retried automatically, the card parks for a human on the first miss.
    assert.equal(row.status, "failed", "the handoff is terminal, not requeued");
    assert.equal(row.attempts, 0, "no retry budget is spent on a parked card");
    assert.equal(row.failure_reason, "agent_no_delivery");
    assert.ok(
      calls().some(
        (argv) => argv.includes("issue") && argv.includes("hold") && argv.includes("R-1"),
      ),
      "the card is held blocked for a human",
    );
    await pool.stop();
  });

  it("parks a worker turn that ended without delivering or asking", async (t) => {
    const f = fixture(t);
    const calls = recordCli(f);
    const fake = fakePool();
    const pool = createSessionPool({
      opts: optsFor(f),
      kindPool: fake,
      // The worker spoke, but the card is still in_progress and no question is
      // open: the turn did not do its job.
      revalidateCard: () => ({ ok: true, status: "in_progress", error: null }),
      readOpenQuestion: () => ({ ok: true, open: false, error: null }),
    });
    t.after(() => pool.stop());
    await pool.start();
    enqueueCard(join(f.dir), card(f, "T-1", f.app));
    await pool.tick();

    const [row] = readCards(f.dir).value.cards;
    assert.equal(row.status, "failed", "the handoff is terminal, not requeued");
    assert.equal(row.attempts, 0);
    assert.equal(row.failure_reason, "agent_no_delivery");
    const bodies = calls.inputs().filter((input) => input.includes("without delivering"));
    assert.ok(bodies.length > 0, "the hold comment names the delivery miss");
    await pool.stop();
  });

  it("parks the card when the turn fails with an agent error", async (t) => {
    const f = fixture(t);
    const calls = recordCli(f);
    let turns = 0;
    const fake = fakePool({
      behavior: () => {
        turns += 1;
        return { ok: false, error: "error_max_turns" };
      },
    });
    const pool = createSessionPool({
      opts: optsFor(f),
      kindPool: fake,
      revalidateCard: () => ({ ok: true, status: "in_progress", error: null }),
    });
    t.after(() => pool.stop());
    await pool.start();
    enqueueCard(join(f.dir), card(f, "T-1", f.app));
    await pool.tick();

    const [row] = readCards(f.dir).value.cards;
    assert.equal(row.status, "failed", "an agent error is terminal on the first failure");
    assert.equal(row.attempts, 0, "the attempt bound is never reached because there is no retry");
    assert.equal(row.failure_reason, "agent_turn_error");
    assert.ok(
      calls().some(
        (argv) =>
          argv.includes("issue") &&
          argv.includes("hold") &&
          argv.includes("T-1") &&
          argv.includes("--file") &&
          argv.includes("-"),
      ),
      "the card gets an atomic hold explaining the stop",
    );
    assert.ok(
      calls.inputs().some((input) => input.includes("agent_turn_error")),
      "the hold body names the failure reason",
    );

    await pool.tick();
    assert.equal(turns, 1, "no second turn is ever dispatched");
    await pool.stop();
  });

  it("parks the card on a spawn failure instead of retrying the binary", async (t) => {
    const f = fixture(t);
    const fake = fakePool({
      behavior: () => ({ ok: false, error: "spawn error: spawn claude ENOENT" }),
    });
    const pool = createSessionPool({
      opts: optsFor(f),
      kindPool: fake,
      revalidateCard: () => ({ ok: true, status: "in_progress", error: null }),
    });
    t.after(() => pool.stop());
    await pool.start();
    enqueueCard(join(f.dir), card(f, "T-1", f.app));
    await pool.tick();

    const [row] = readCards(f.dir).value.cards;
    assert.equal(row.status, "failed", "a missing binary is a config problem, not retried");
    assert.equal(row.failure_reason, "spawn_failed");
    await pool.stop();
  });

  it("parks the card on an unknown failure instead of spending the bound", async (t) => {
    const f = fixture(t);
    const calls = recordCli(f);
    const fake = fakePool({ behavior: () => ({ ok: false, error: "boom" }) });
    const pool = createSessionPool({
      opts: optsFor(f),
      kindPool: fake,
      revalidateCard: () => ({ ok: true, status: "in_progress", error: null }),
    });
    t.after(() => pool.stop());
    await pool.start();
    enqueueCard(join(f.dir), card(f, "T-1", f.app));
    await pool.tick();

    const [row] = readCards(f.dir).value.cards;
    assert.equal(row.status, "failed", "an unclassifiable failure is denied by default");
    assert.equal(row.failure_reason, "unknown");
    assert.ok(
      calls().some((argv) => argv.includes("issue") && argv.includes("hold") && argv.includes("T-1")),
      "the card parks for a human on the first unknown failure",
    );
    await pool.stop();
  });

  it("does not hold a card that moved while the failed turn unwound", async (t) => {
    const f = fixture(t);
    const calls = recordCli(f);
    const fake = fakePool({ behavior: () => ({ ok: false, error: "error_max_turns" }) });
    const pool = createSessionPool({
      opts: optsFor(f),
      kindPool: fake,
      // The human moved the card back to todo while the turn unwound: the
      // poll will re-dispatch it, so the park must not clobber the move.
      revalidateCard: () => ({ ok: true, status: "todo", error: null }),
    });
    t.after(() => pool.stop());
    await pool.start();
    enqueueCard(join(f.dir), card(f, "T-1", f.app));
    await pool.tick();

    const [row] = readCards(f.dir).value.cards;
    assert.equal(row.status, "failed", "the row still closes terminal");
    assert.equal(row.failure_reason, "agent_turn_error");
    assert.equal(
      calls().some(
        (argv) => (argv.includes("move") || argv.includes("hold")) && argv.includes("T-1"),
      ),
      false,
      "the park never clobbers a card the board already moved",
    );
    await pool.stop();
  });

  it("keeps a worker handoff closed when the turn asked a question and held", async (t) => {
    const f = fixture(t);
    const fake = fakePool();
    const pool = createSessionPool({
      opts: optsFor(f),
      kindPool: fake,
      revalidateCard: () => ({ ok: true, status: "in_progress", error: null }),
      // `issue wait` leaves the card in_progress on purpose; the question lane
      // owns it until the answer lands.
      readOpenQuestion: () => ({ ok: true, open: true, error: null }),
    });
    t.after(() => pool.stop());
    await pool.start();
    enqueueCard(join(f.dir), card(f, "T-1", f.app));
    await pool.tick();

    const [row] = readCards(f.dir).value.cards;
    assert.equal(row.status, "done", "the held handoff is complete, not re-dispatched");
    assert.equal(row.attempts, 0, "a held question spends no delivery attempt");
    await pool.stop();
  });

  it("does not requeue a worker turn when the question state is unreadable", async (t) => {
    const f = fixture(t);
    const fake = fakePool();
    const pool = createSessionPool({
      opts: optsFor(f),
      kindPool: fake,
      revalidateCard: () => ({ ok: true, status: "in_progress", error: null }),
      // Silence is not proof of a missing delivery: an unreadable question read
      // is fail-soft, exactly like an unreadable card.
      readOpenQuestion: () => ({ ok: false, open: null, error: "board down" }),
    });
    t.after(() => pool.stop());
    await pool.start();
    enqueueCard(join(f.dir), card(f, "T-1", f.app));
    await pool.tick();

    const [row] = readCards(f.dir).value.cards;
    assert.equal(row.status, "done", "the row is closed without a blind re-dispatch");
    assert.equal(row.attempts, 0);
    await pool.stop();
  });

  it("closes an idle worker session but keeps its session id for resume", async (t) => {
    const f = fixture(t);
    let clock = Date.parse("2026-01-01T00:00:00.000Z");
    const fake = fakePool();
    const pool = createSessionPool({
      opts: optsFor(f, { projectIdleMs: 1000 }),
      kindPool: fake,
      now: () => clock,
    });
    t.after(() => pool.stop());
    await pool.start();
    enqueueCard(join(f.dir), card(f, "T-1", f.app));
    await pool.tick();
    const key = workerKey("T-1", 1);
    const first = fake.opened.find((handle) => handle.role === "worker" && handle.cwd === f.app);
    assert.ok(first);
    clock += 2000;
    await pool.tick();
    assert.equal(first.closed, true, "the idle worker session was closed");
    const state = JSON.parse(readFileSync(join(f.dir, "sessions.state.json"), "utf8"));
    assert.equal(state.projects[key].sessionId, first.sessionId);
    enqueueCard(join(f.dir), card(f, "T-1", f.app));
    await pool.tick();
    const second = fake.opened
      .filter((handle) => handle.role === "worker" && handle.cwd === f.app)
      .at(-1);
    assert.notEqual(second, first);
    assert.equal(second.sessionId, first.sessionId, "the reopened worker resumed the stored id");
    assert.ok(first.systemPrompt, "a fresh session is opened with the card context");
    assert.equal(
      second.systemPrompt,
      null,
      "a resume reuses the native session that already carries the context",
    );
    await pool.stop();
  });

  it("runs two actor kinds in one pool, dispatching each row on its own kind", async (t) => {
    const f = fixture(t);
    const claudePool = fakePool();
    const codexPool = fakePool();
    const pool = createSessionPool({
      opts: optsFor(f),
      kindPools: new Map([
        ["claude", claudePool],
        ["codex", codexPool],
      ]),
    });
    t.after(() => pool.stop());
    await pool.start();
    enqueueCard(join(f.dir), { ...card(f, "T-1", f.app), actor_kind: "claude" });
    enqueueCard(join(f.dir), { ...card(f, "T-2", f.api), actor_kind: "codex" });
    await pool.tick();
    assert.deepEqual(
      claudePool.opened.map((handle) => handle.cwd),
      [f.app],
      "the claude worker runs on claude",
    );
    assert.deepEqual(
      codexPool.opened.map((handle) => handle.cwd),
      [f.api],
      "the codex worker runs on codex",
    );
    const state = JSON.parse(readFileSync(join(f.dir, "sessions.state.json"), "utf8"));
    assert.equal(state.projects[workerKey("T-1", 1)].actorKind, "claude");
    assert.equal(state.projects[workerKey("T-2", 1)].actorKind, "codex");
    await pool.stop();
  });

  it("runs a reviewer on its own kind while the worker runs on another", async (t) => {
    const f = fixture(t);
    const claudePool = fakePool();
    const codexPool = fakePool();
    const pool = createSessionPool({
      opts: optsFor(f),
      kindPools: new Map([
        ["claude", claudePool],
        ["codex", codexPool],
      ]),
    });
    t.after(() => pool.stop());
    await pool.start();
    enqueueCard(join(f.dir), { ...card(f, "W-1", f.app, "worker"), actor_kind: "claude" });
    enqueueCard(join(f.dir), { ...card(f, "R-1", f.app, "reviewer"), actor_kind: "codex" });
    await pool.tick();
    assert.deepEqual(
      claudePool.opened.map((handle) => handle.role),
      ["worker"],
      "the worker session stays on claude",
    );
    assert.deepEqual(
      codexPool.opened.map((handle) => handle.role),
      ["reviewer"],
      "the reviewer session runs on the kind carrying the reviewer role",
    );
    await pool.stop();
  });

  it("never resumes a role's old native session after it moves to another kind", async (t) => {
    const f = fixture(t);
    let clock = Date.parse("2026-01-01T00:00:00.000Z");
    const claudePool = fakePool({ idPrefix: "claude" });
    const codexPool = fakePool({ idPrefix: "codex" });
    const pool = createSessionPool({
      opts: optsFor(f),
      kindPools: new Map([
        ["claude", claudePool],
        ["codex", codexPool],
      ]),
      now: () => clock,
    });
    t.after(() => pool.stop());
    await pool.start();
    enqueueCard(join(f.dir), { ...card(f, "T-1", f.app), actor_kind: "claude" });
    await pool.tick();
    const before = claudePool.opened.find((handle) => handle.role === "worker");
    assert.ok(before);

    // The role is migrated to codex; the same card is dispatched again.
    clock += 1000;
    enqueueCard(join(f.dir), {
      ...card(f, "T-1", f.app),
      actor_kind: "codex",
      handoff: "work T-1",
    });
    await pool.tick();
    const after = codexPool.opened.find((handle) => handle.role === "worker");
    assert.ok(after, "the migrated role starts on its new kind");
    assert.equal(before.closed, true, "the old kind's conversation is closed, not reused");
    assert.notEqual(after.sessionId, before.sessionId, "the old kind's native id is never resumed");
    const state = JSON.parse(readFileSync(join(f.dir, "sessions.state.json"), "utf8"));
    assert.equal(state.projects[workerKey("T-1", 1)].actorKind, "codex");
    await pool.stop();
  });

  it("replays with a fresh session after max-age", async (t) => {
    const f = fixture(t);
    let clock = Date.parse("2026-01-01T00:00:00.000Z");
    const fake = fakePool();
    const pool = createSessionPool({
      opts: optsFor(f, { sessionMaxAgeMs: 1000 }),
      kindPool: fake,
      now: () => clock,
    });
    t.after(() => pool.stop());
    await pool.start();
    enqueueCard(join(f.dir), card(f, "T-1", f.app));
    await pool.tick();
    const first = fake.opened.find((handle) => handle.role === "worker" && handle.cwd === f.app);
    clock += 2000;
    await pool.tick();
    assert.equal(first.closed, true);
    enqueueCard(join(f.dir), card(f, "T-1", f.app));
    await pool.tick();
    const second = fake.opened
      .filter((handle) => handle.role === "worker" && handle.cwd === f.app)
      .at(-1);
    assert.notEqual(second.sessionId, first.sessionId, "max-age forces a replay (new session)");
    assert.match(second.prompts[0], /could not be resumed/i, "the replay prompt carries the reason");
    await pool.stop();
  });

  it("refuses a second pool on the same state directory", async (t) => {
    const f = fixture(t);
    const first = createSessionPool({ opts: optsFor(f), kindPool: fakePool() });
    const second = createSessionPool({ opts: optsFor(f), kindPool: fakePool() });
    t.after(async () => {
      await first.stop();
      await second.stop();
    });
    assert.equal((await first.start()).ok, true);
    const refused = await second.start();
    assert.equal(refused.ok, false);
    assert.match(refused.error, /already running/);
  });

  it("refuses to start the session service when either skill is not installed", async (t) => {
    const f = fixture(t);
    const home = join(f.dir, "home");
    mkdirSync(join(home, ".claude", "skills", "director"), { recursive: true });
    writeFileSync(join(home, ".claude", "skills", "director", "SKILL.md"), "---\nname: x\n---\n");
    const lines = [];
    const code = await runSession(
      { ...optsFor(f), home, actorKind: "claude" },
      { log: (line) => lines.push(line) },
    );
    assert.equal(code, 78, "a missing skill can never succeed — EX_CONFIG, no restart");
    assert.match(lines.join("\n"), /missing skill/);
    assert.match(lines.join("\n"), /meerkat/);
  });

  it("returns 5 with a pool_start_failed record when start() throws", async (t) => {
    const f = fixture(t);
    const home = join(f.dir, "home");
    for (const name of ["meerkat-cli", "director"]) {
      const dir = join(home, ".claude", "skills", name);
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, "SKILL.md"), `---\nname: ${name}\n---\n`);
    }
    // `start()` now only takes the lock and persists the starting phase, so the
    // throwing seam is the clock its first state write reads. A throw there used
    // to escape as an unhandled rejection and kill the pool with no record.
    let clockCalls = 0;
    const lines = [];
    const code = await runSession(
      { ...optsFor(f), home, actorKind: "claude" },
      {
        kindPool: {
          openSession() {
            throw new Error("spawn refused");
          },
          async close() {},
        },
        now: () => {
          clockCalls += 1;
          if (clockCalls === 1) throw new Error("spawn refused");
          return Date.parse("2026-01-01T00:00:00.000Z");
        },
        log: (line, meta) => lines.push({ line, meta }),
      },
    );

    assert.equal(code, 5, "a thrown start is the cannot-run code, not an escaped rejection");
    const record = lines.find((entry) => entry.meta?.event === "pool_start_failed");
    assert.ok(record, `no pool_start_failed record:\n${JSON.stringify(lines, null, 2)}`);
    assert.equal(record.meta.level, "error");
    assert.match(record.line, /spawn refused/);
    assert.equal(existsSync(join(f.dir, "session.lock")), false, "the failed start left no lock behind");
  });

  it("starts and stops cleanly once both skills are present", async (t) => {
    const f = fixture(t);
    const home = join(f.dir, "home");
    for (const name of ["meerkat-cli", "director"]) {
      const dir = join(home, ".claude", "skills", name);
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, "SKILL.md"), `---\nname: ${name}\n---\n`);
    }
    const controller = new AbortController();
    controller.abort();
    const code = await runSession(
      { ...optsFor(f), home, actorKind: "claude" },
      { log: () => {}, kindPool: fakePool(), signal: controller.signal },
    );
    assert.equal(code, 0);
    assert.equal(existsSync(join(f.dir, "session.lock")), false, "the lock is released");
  });

  it("starts when the director skill lives on another kind", async (t) => {
    const f = fixture(t);
    const home = join(f.dir, "home");
    const board = join(home, ".claude", "skills", "meerkat-cli");
    mkdirSync(board, { recursive: true });
    writeFileSync(join(board, "SKILL.md"), "---\nname: meerkat-cli\n---\n");
    const director = join(home, ".codex", "skills", "director");
    mkdirSync(join(director, "references"), { recursive: true });
    writeFileSync(join(director, "SKILL.md"), "---\nname: director\n---\n");
    writeFileSync(join(director, "references", "core.md"), "# policy\n");

    const controller = new AbortController();
    controller.abort();
    const lines = [];
    const code = await runSession(
      { ...optsFor(f), home, actorKind: "claude" },
      { log: (line) => lines.push(line), kindPool: fakePool(), signal: controller.signal },
    );
    assert.equal(code, 0, lines.join("\n"));
    assert.doesNotMatch(lines.join("\n"), /missing skill/);
    assert.equal(existsSync(join(f.dir, "session.lock")), false, "the lock is released");
  });

  const THROTTLE_MS = 10_000;

  function sleep(ms) {
    return new Promise((resolve) => setTimeout(resolve, ms));
  }

  /** Resolve on exit, or `{code:null, signal:null}` after `timeoutMs`; never hangs. */
  function waitExit(child, timeoutMs = 10_000) {
    if (child.exitCode !== null || child.signalCode !== null) {
      return Promise.resolve({ code: child.exitCode, signal: child.signalCode });
    }
    return new Promise((resolve) => {
      let settled = false;
      const finish = (code, signal) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve({ code, signal });
      };
      const timer = setTimeout(() => finish(null, null), timeoutMs);
      timer.unref?.();
      child.once("exit", finish);
    });
  }

  /** Last-resort cleanup: SIGKILL and wait, so a failed assertion cannot leak a child. */
  async function reap(child) {
    if (child.exitCode !== null || child.signalCode !== null) return;
    const exited = waitExit(child, 2_000);
    child.kill("SIGKILL");
    await exited;
  }

  /**
   * Spawn `supervisor.mjs --session` with its own fixture and state dir (two pools
   * on one dir are refused by `session.lock`). No cards are seeded, so no kind
   * pool exists and no agent child holds the event loop.
   */
  async function startSessionChild(t, { control } = {}) {
    const dir = mkdtempSync(join(tmpdir(), "tp-session-pool-child-"));
    const home = join(dir, "home");
    for (const name of ["meerkat-cli", "director"]) {
      const skillDir = join(home, ".claude", "skills", name);
      mkdirSync(skillDir, { recursive: true });
      writeFileSync(join(skillDir, "SKILL.md"), `---\nname: ${name}\n---\n`);
    }
    const logPath = join(dir, "supervisor.log");
    const args = [
      join(import.meta.dirname, "../../src/orchestrator/supervisor.mjs"),
      "--session",
      "--actor-kind", "claude",
      "--agent", "alice",
      "--home", home,
      "--repo", join(import.meta.dirname, "../.."),
      "--state", join(dir, "state.json"),
      "--log", logPath,
    ];
    if (control !== undefined) args.push(`--control=${control}`);
    const child = spawn(process.execPath, args, { stdio: "ignore" });
    t.after(async () => {
      await reap(child);
      rmSyncSafe(dir);
    });

    const sessionState = join(dir, "sessions.state.json");
    const deadline = Date.now() + 10_000;
    while (Date.now() < deadline) {
      if (child.exitCode !== null || child.signalCode !== null) break;
      if (existsSync(sessionState)) {
        let state = null;
        try {
          state = JSON.parse(readFileSync(sessionState, "utf8"));
        } catch {
          /* a read that races the write is retried on the next beat */
        }
        if (state?.poolPid === child.pid && state?.phase === "running") break;
      }
      await sleep(25);
    }
    return { child, sessionState, logPath };
  }

  /**
   * The same pool, but through the entry the service manager runs:
   * `taskctl pool`. The CLI dispatcher installs the one crash boundary
   * for every command, so its own stream-error rule must know this process is
   * long-lived — `supervisor.mjs` alone cannot say so.
   */
  async function startCliSessionChild(t) {
    const dir = mkdtempSync(join(tmpdir(), "tp-session-pool-cli-"));
    const home = join(dir, "home");
    for (const name of ["meerkat-cli", "director"]) {
      const skillDir = join(home, ".claude", "skills", name);
      mkdirSync(skillDir, { recursive: true });
      writeFileSync(join(skillDir, "SKILL.md"), `---\nname: ${name}\n---\n`);
    }
    const args = [
      join(import.meta.dirname, "../../src/cli/index.mjs"),
      "pool",
      "--actor-kind", "claude",
      "--agent", "alice",
      "--home", home,
      "--repo", join(import.meta.dirname, "../.."),
      "--state-dir", dir,
      "--log", join(dir, "supervisor.log"),
    ];
    // stdout is ignored on purpose: this case closes the stderr reader, and a
    // second dead stream would be a second fault in the same measurement.
    const child = spawn(process.execPath, args, {
      cwd: join(import.meta.dirname, "../.."),
      env: baseEnv(),
      stdio: ["ignore", "ignore", "pipe"],
    });
    t.after(async () => {
      await reap(child);
      rmSyncSafe(dir);
    });
    return {
      child,
      sessionState: join(dir, "sessions.state.json"),
      logPath: join(dir, "supervisor.log"),
    };
  }

  it(
    "keeps an idle pool resident in every control mode past the restart throttle",
    { timeout: 45_000 },
    async (t) => {
      const internal = await startSessionChild(t);
      const external = await startSessionChild(t, { control: "external" });
      const pools = [
        ["default/internal", internal],
        ["external", external],
      ];
      for (const [label, pool] of pools) {
        const log = existsSync(pool.logPath) ? readFileSync(pool.logPath, "utf8") : "(none)";
        assert.ok(existsSync(pool.sessionState), `${label}: the pool wrote its state; log: ${log}`);
      }

      // launchd's ThrottleInterval is 10s. Before the fix the internal pool exits
      // as soon as the event loop drains (Node's unsettled top-level await),
      // well inside this window.
      await sleep(THROTTLE_MS + 500);

      for (const [label, pool] of pools) {
        const log = existsSync(pool.logPath) ? readFileSync(pool.logPath, "utf8") : "(none)";
        assert.equal(
          pool.child.exitCode,
          null,
          `the ${label} pool exited while idle (code ${pool.child.exitCode}); log: ${log}`,
        );
        assert.equal(pool.child.signalCode, null, `${label}: the pool was not killed; log: ${log}`);
        assert.equal(
          JSON.parse(readFileSync(pool.sessionState, "utf8")).poolPid,
          pool.child.pid,
          `${label}: the state file names the live manager`,
        );

        // Attach the listener before the shutdown request so a fast exit is caught.
        const exited = waitExit(pool.child, 10_000);
        await stopChildGracefully(pool.child, {
          shutdownDir: dirname(pool.sessionState),
          shutdownName: "session",
          timeoutMs: 10_000,
        });
        const outcome = await exited;
        assert.equal(outcome.signal, null, `${label}: graceful stop shut it down without SIGKILL`);
        assert.equal(outcome.code, 0, `${label}: a clean shutdown; log: ${log}`);
      }
    },
  );

  // The soak's EPIPE fault (TP-0034): a service manager may lose the reader of
  // the pool's stderr. A one-shot CLI command stops quietly there (`… | head`);
  // a long-lived entry must not — it has no caller to restart it. Before the fix
  // the CLI's own EPIPE listener exited 0, so the pool vanished silently after
  // writing its state (exit 0, no stopped record).
  it(
    "survives its stderr reader closing through the CLI dispatcher",
    { timeout: 30_000 },
    async (t) => {
      const pool = await startCliSessionChild(t);
      // Hanging up before the pool's first log line drains: every later stderr
      // write is an EPIPE.
      pool.child.stderr.destroy();

      const deadline = Date.now() + 10_000;
      let state = null;
      while (Date.now() < deadline) {
        if (pool.child.exitCode !== null || pool.child.signalCode !== null) break;
        try {
          state = JSON.parse(readFileSync(pool.sessionState, "utf8"));
        } catch {
          /* not written yet */
        }
        if (Number(state?.poolPid) === pool.child.pid && state?.phase === "running") break;
        await sleep(25);
      }

      // The pool logs on its own clock; give the write that follows the closed
      // reader (the pre-fix exit path) time to arrive.
      await sleep(1_000);
      const log = existsSync(pool.logPath) ? readFileSync(pool.logPath, "utf8") : "(none)";
      assert.equal(
        pool.child.exitCode,
        null,
        `the pool exited ${pool.child.exitCode} after its stderr reader closed; log:\n${log}`,
      );
      assert.equal(pool.child.signalCode, null, `the pool was killed; log:\n${log}`);
      assert.equal(
        JSON.parse(readFileSync(pool.sessionState, "utf8")).poolPid,
        pool.child.pid,
        "the state file still names the live manager",
      );

      const exited = waitExit(pool.child, 10_000);
      await stopChildGracefully(pool.child, {
        shutdownDir: dirname(pool.sessionState),
        shutdownName: "session",
        timeoutMs: 10_000,
      });
      const outcome = await exited;
      assert.equal(outcome.signal, null, "graceful stop shut it down without SIGKILL");
      assert.equal(outcome.code, 0, `a clean shutdown; log:\n${log}`);
      // The pre-fix exit 0 left the state machine without a stopped record.
      assert.match(
        readFileSync(pool.logPath, "utf8"),
        /session: pool stopped/,
        "the pool records its own stop instead of vanishing",
      );
    },
  );

  it("answers 'is the pool resident?' from the state file, pid and heartbeat", (t) => {
    const f = fixture(t);
    const opts = optsFor(f);
    const clock = { now: Date.parse("2026-01-01T00:00:00.000Z") };
    const writeState = (value) =>
      writeFileSync(join(f.dir, "sessions.state.json"), JSON.stringify({ version: 1, projects: {}, ...value }));

    assert.equal(poolStatus({ opts, now: () => clock.now }).live, false, "no state file");

    writeState({ poolPid: 999_999, heartbeatAt: new Date(clock.now).toISOString() });
    const dead = poolStatus({ opts, now: () => clock.now, isAlive: () => false });
    assert.equal(dead.live, false);
    assert.match(dead.reason, /is gone/);

    writeState({ poolPid: process.pid, heartbeatAt: new Date(clock.now).toISOString() });
    const live = poolStatus({ opts, now: () => clock.now });
    assert.equal(live.live, true, JSON.stringify(live));
    assert.equal(live.poolPid, process.pid);

    clock.now += POOL_STALE_MS + POOL_HEARTBEAT_MS;
    const stale = poolStatus({ opts, now: () => clock.now });
    assert.equal(
      stale.live,
      true,
      "a fresh pid is a live pool even when its heartbeat is stale (blocked, not absent)",
    );
    assert.equal(stale.verdict, "unresponsive", "the heartbeat distinguishes unresponsive from running");
    assert.match(stale.reason, /heartbeat .* old/);

    // A deployment decision beats a live file.
    const disabled = poolStatus({ opts: { ...opts, resident: "no" }, now: () => clock.now });
    assert.equal(disabled.live, false);
    assert.equal(disabled.reason, "--resident=no");
  });

  it("routes an event by session id when two lanes share a cwd", () => {
    const worker = { key: "/work/app", cwd: "/work/app", handle: { sessionId: "w" } };
    const reviewer = { key: "/work/app#reviewer", cwd: "/work/app", handle: { sessionId: "r" } };
    const other = { key: "/work/api", cwd: "/work/api", handle: { sessionId: "a" } };

    assert.equal(
      matchEventSession([worker, reviewer, other], { sessionId: "r", cwd: "/work/app" }),
      reviewer,
      "the session id wins over the shared cwd",
    );
    assert.equal(matchEventSession([worker, reviewer], { sessionId: "w", cwd: "/work/app" }), worker);
    assert.equal(
      matchEventSession([worker, reviewer], { cwd: "/work/app" }),
      null,
      "an id-less event on a shared cwd is not guessed onto one lane",
    );
    assert.equal(matchEventSession([worker, other], { cwd: "/work/api" }), other);
  });

});

describe("worker session resume", () => {
  it("resumes an open same-round worker session with the answer", async (t) => {
    const f = fixture(t);
    const fake = fakePool();
    const pool = createSessionPool({ opts: optsFor(f), kindPool: fake });
    t.after(() => pool.stop());
    await pool.start();
    enqueueCard(join(f.dir), {
      ...card(f, "T-1", f.app),
      round: 1,
      worker_key: workerKey("T-1", 1),
    });
    await pool.tick();
    const first = fake.opened.find((handle) => handle.role === "worker");
    assert.ok(first);

    enqueueCard(join(f.dir), {
      id: "T-1-worker-resume",
      ...card(f, "T-1", f.app),
      round: 1,
      worker_key: workerKey("T-1", 1),
    });
    await pool.tick();

    const workers = fake.opened.filter((handle) => handle.role === "worker");
    assert.equal(workers.length, 1, "the same handle is reused");
    assert.equal(first.prompts.length, 2);
    assert.match(first.prompts[1], /same-round resume/i);
    assert.match(first.prompts[1], /work T-1/);
    const state = JSON.parse(readFileSync(join(f.dir, "sessions.state.json"), "utf8"));
    assert.equal(state.projects[workerKey("T-1", 1)].resumeState, "resumed");
  });

  it("replays into a fresh session when the native resume fails", async (t) => {
    const f = fixture(t);
    let calls = 0;
    const fake = fakePool({
      behavior: () => {
        calls += 1;
        if (calls === 1) return {};
        if (calls === 2) return { ok: false, resumeFailed: true, toolsObserved: 0, error: "session not found" };
        return {};
      },
    });
    const pool = createSessionPool({ opts: optsFor(f), kindPool: fake });
    t.after(() => pool.stop());
    await pool.start();
    enqueueCard(join(f.dir), {
      ...card(f, "T-1", f.app),
      round: 1,
      worker_key: workerKey("T-1", 1),
    });
    await pool.tick();
    enqueueCard(join(f.dir), {
      id: "T-1-worker-resume",
      ...card(f, "T-1", f.app),
      round: 1,
      worker_key: workerKey("T-1", 1),
    });
    await pool.tick();

    const workers = fake.opened.filter((handle) => handle.role === "worker");
    assert.equal(workers.length, 2, "a new handle was opened for the replay");
    assert.match(workers[1].prompts[0], /could not be resumed/i);
    assert.ok(workers[0].systemPrompt, "the fresh session carries the card context");
    assert.ok(
      workers[1].systemPrompt,
      "a replay opens a fresh native session, so it re-injects the context",
    );
    const state = JSON.parse(readFileSync(join(f.dir, "sessions.state.json"), "utf8"));
    assert.equal(state.projects[workerKey("T-1", 1)].resumeState, "resumed_by_replay");
    const row = readCards(f.dir).value.cards.find((entry) => entry.id === "T-1-worker-resume");
    assert.equal(row.status, "done");
  });

  it("blocks the card when both resume and replay fail", async (t) => {
    const f = fixture(t);
    let calls = 0;
    const fake = fakePool({
      behavior: () => {
        calls += 1;
        if (calls === 1) return {};
        return { ok: false, resumeFailed: calls === 2, toolsObserved: 0, error: "cannot resume" };
      },
    });
    const pool = createSessionPool({ opts: optsFor(f), kindPool: fake });
    t.after(() => pool.stop());
    await pool.start();
    enqueueCard(join(f.dir), {
      ...card(f, "T-1", f.app),
      round: 1,
      worker_key: workerKey("T-1", 1),
    });
    await pool.tick();
    enqueueCard(join(f.dir), {
      id: "T-1-worker-resume",
      ...card(f, "T-1", f.app),
      round: 1,
      worker_key: workerKey("T-1", 1),
    });
    await pool.tick();

    assert.equal(
      fake.opened.filter((handle) => handle.role === "worker").length,
      2,
      "exactly one replay attempt",
    );
    const state = JSON.parse(readFileSync(join(f.dir, "sessions.state.json"), "utf8"));
    const record = state.projects[workerKey("T-1", 1)];
    assert.equal(record.blocked, true);
    assert.equal(record.status, "stale");
    const row = readCards(f.dir).value.cards.find((entry) => entry.id === "T-1-worker-resume");
    assert.equal(row.status, "failed");
    assert.match(row.lastError, /resume\/replay failed/);
  });

  // TP-0146 P0.4: a review that crashes every time used to be exempt from the
  // park, so the next poll re-enqueued it and the loop never ended.
  it("parks a review card after repeated crash recoveries", async (t) => {
    const f = fixture(t);
    const calls = recordCli(f);
    const key = workerKey("R-1", 1);
    writeFileSync(
      join(f.dir, "sessions.state.json"),
      JSON.stringify({
        version: 3,
        projects: {
          [key]: {
            kind: "worker-session",
            card: "R-1",
            round: 1,
            worktree: f.app,
            cwd: f.app,
            sessionId: "sid-old",
            status: "running",
            startedAt: new Date().toISOString(),
            lastUsedAt: new Date().toISOString(),
          },
        },
      }),
    );
    const pool = createSessionPool({ opts: optsFor(f), kindPool: fakePool() });
    t.after(() => pool.stop());
    enqueueCard(join(f.dir), {
      ...card(f, "R-1", f.app, "reviewer"),
      round: 1,
      worker_key: key,
    });
    claimCards(join(f.dir), { claimedBy: f.app, pid: 999999, limit: 1 });
    setRecoveries(f.dir, "R-1", 2);
    assert.equal((await pool.start()).ok, true);

    const resumed = await pool.reattachOnStart();

    assert.equal(resumed.failed, 1);
    assert.equal(readCards(f.dir).value.cards[0].status, "failed");
    assert.ok(
      calls().some(
        (argv) =>
          argv.includes("issue") &&
          argv.includes("hold") &&
          argv.includes("R-1") &&
          argv.includes("resource"),
      ),
      "the review card is parked blocked/resource",
    );
  });

  it("recovers a processing worker row and resumes its stored session", async (t) => {
    const f = fixture(t);
    const key = workerKey("T-1", 1);
    writeFileSync(
      join(f.dir, "sessions.state.json"),
      JSON.stringify({
        version: 3,
            projects: {
          [key]: {
            kind: "worker-session",
            card: "T-1",
            round: 1,
            worktree: f.app,
            cwd: f.app,
            sessionId: "sid-old",
            status: "running",
            startedAt: new Date().toISOString(),
            lastUsedAt: new Date().toISOString(),
          },
        },
      }),
    );
    const fake = fakePool();
    const pool = createSessionPool({ opts: optsFor(f), kindPool: fake });
    t.after(() => pool.stop());
    enqueueCard(join(f.dir), {
      ...card(f, "T-1", f.app),
      round: 1,
      worker_key: key,
    });
    claimCards(join(f.dir), { claimedBy: f.app, pid: 999999, limit: 1 });
    assert.equal((await pool.start()).ok, true);
    // Recovery is the background reattach pass now, not part of start(); the
    // runSession entry runs it after the tick and heartbeat start.
    await pool.reattachOnStart();
    await pool.tick();

    const handle = fake.opened.find((entry) => entry.role === "worker");
    assert.ok(handle);
    assert.equal(handle.sessionId, "sid-old");
    assert.match(handle.prompts[0], /same-round resume/i);
    assert.equal(readCards(f.dir).value.cards[0].status, "done");
  });

  // TP-0146 P0.3: the queue fails the row on its last stale-claim attempt; the
  // card must not stay `in_progress` with no owner behind it.
  it("parks a card when stale-claim recovery exhausts its attempts", async (t) => {
    const f = fixture(t);
    const calls = recordCli(f);
    enqueueCard(join(f.dir), card(f, "T-1", f.app));
    claimCards(join(f.dir), { claimedBy: "other-pool", pid: 999999, limit: 1 });
    setAttempts(f.dir, "T-1", 2);
    const pool = createSessionPool({ opts: optsFor(f), log: () => {}, kindPool: fakePool() });
    t.after(() => pool.stop());

    const result = await pool.routeCards();

    assert.equal(result.ok, true);
    assert.equal(readCards(f.dir).value.cards[0].status, "failed");
    assert.ok(
      calls().some(
        (argv) =>
          argv.includes("issue") &&
          argv.includes("hold") &&
          argv.includes("T-1") &&
          argv.includes("resource"),
      ),
      "the card is parked blocked/resource once the row is failed",
    );
  });

  // TP-0146 P3.3: fan-out completes in any order, but the results are applied
  // in source order. The ledger's per-turn records are the observable proof.
  it("applies fan-out results in source order regardless of completion order", async (t) => {
    const f = fixture(t);
    const fake = fakePool({
      behavior: ({ handle }) =>
        new Promise((resolve) => {
          // The second job finishes first; the apply loop must still be in
          // source order.
          const delay = handle.cwd === f.app ? 60 : 5;
          setTimeout(() => resolve({ ids: [`a-${handle.cwd}`] }), delay);
        }),
    });
    const pool = createSessionPool({ opts: optsFor(f), kindPool: fake });
    t.after(() => pool.stop());
    await pool.start();
    enqueueCard(join(f.dir), card(f, "T-1", f.app));
    enqueueCard(join(f.dir), card(f, "T-2", f.api));

    await pool.tick();

    assert.deepEqual(
      readCards(f.dir).value.cards.map((row) => [row.card, row.status]),
      [
        ["T-1", "done"],
        ["T-2", "done"],
      ],
    );
    assert.deepEqual(
      readLedger(f.dir).value.subagents.map((row) => row.card),
      ["T-1", "T-2"],
      "results are recorded in source order, not completion order",
    );
  });

  // TP-0146 P3.3: a bounded stop drains work, it does not consume the queue.
  it("leaves pending handoffs intact across a bounded stop", async (t) => {
    const f = fixture(t);
    const pool = createSessionPool({ opts: optsFor(f), kindPool: fakePool() });
    await pool.start();
    enqueueCard(join(f.dir), card(f, "T-1", f.app));

    await pool.stop();

    const rows = readCards(f.dir).value.cards;
    assert.equal(rows.length, 1);
    assert.equal(rows[0].status, "pending", "stop must not drop a handoff nobody ran");

    // The next pool is the evidence that the row is still deliverable.
    const next = createSessionPool({ opts: optsFor(f), kindPool: fakePool() });
    t.after(() => next.stop());
    await next.start();
    await next.tick();
    assert.equal(readCards(f.dir).value.cards[0].status, "done");
  });

  it("starts a fresh generation on a round bump and closes the old one", async (t) => {
    const f = fixture(t);
    const fake = fakePool();
    const pool = createSessionPool({ opts: optsFor(f), kindPool: fake });
    t.after(() => pool.stop());
    await pool.start();
    enqueueCard(join(f.dir), {
      ...card(f, "T-1", f.app),
      round: 1,
      worker_key: workerKey("T-1", 1),
    });
    await pool.tick();
    const first = fake.opened.find((handle) => handle.role === "worker");
    enqueueCard(join(f.dir), {
      id: "T-1-r2",
      ...card(f, "T-1", f.app),
      round: 2,
      worker_key: workerKey("T-1", 2),
    });
    await pool.tick();

    const workers = fake.opened.filter((handle) => handle.role === "worker");
    assert.equal(workers.length, 2);
    assert.equal(first.closed, true, "the old generation is closed");
    assert.notEqual(workers[1].sessionId, first.sessionId);
    assert.doesNotMatch(workers[1].prompts[0], /same-round resume/i);
    const state = JSON.parse(readFileSync(join(f.dir, "sessions.state.json"), "utf8"));
    assert.equal(state.projects[workerKey("T-1", 1)], undefined, "the old record retired");
    assert.ok(state.projects[workerKey("T-1", 2)]);
  });

  it("retires earlier-round worker records in memory too when opening a fresh stored round", async (t) => {
    const f = fixture(t);
    const oldKey = workerKey("T-1", 1);
    const curKey = workerKey("T-1", 2);
    const transcriptDir = join(f.dir, "worker-transcripts");
    mkdirSync(transcriptDir, { recursive: true });
    const oldTranscript = join(transcriptDir, `${encodeURIComponent(oldKey)}.json`);
    writeFileSync(oldTranscript, JSON.stringify({ version: 1, turns: [{ kind: "note", text: "old" }] }), "utf8");
    writeFileSync(
      join(f.dir, "sessions.state.json"),
      JSON.stringify({
        version: 3,
        projects: {
          [oldKey]: {
            card: "T-1",
            round: 1,
            actorKind: "claude",
            cwd: f.app,
            worktree: f.app,
            sessionId: "sess-old",
            status: "idle",
            generation: 1,
          },
          [curKey]: {
            card: "T-1",
            round: 2,
            actorKind: "claude",
            cwd: "/old/worktree",
            worktree: "/old/worktree",
            sessionId: "sess-r2-old-tree",
            status: "idle",
            generation: 1,
          },
        },
      }),
      "utf8",
    );

    const fake = fakePool();
    const pool = createSessionPool({ opts: optsFor(f), kindPool: fake });
    t.after(() => pool.stop());
    await pool.start();

    enqueueCard(join(f.dir), {
      id: "T-1-r2",
      ...card(f, "T-1", f.app),
      round: 2,
      worker_key: curKey,
    });
    await pool.tick();
    // A subsequent persistState must not resurrect the retired round-1 record from memory.
    pool.persistState();

    const state = JSON.parse(readFileSync(join(f.dir, "sessions.state.json"), "utf8"));
    assert.equal(state.projects[oldKey], undefined, "older round must not be resurrected by persistState");
    assert.ok(state.projects[curKey], "current round record is persisted");
  });

  it("rekeys a live worker in place on a rework round", async (t) => {
    const f = fixture(t);
    const fake = fakePool();
    const pool = createSessionPool({ opts: optsFor(f), kindPool: fake });
    t.after(() => pool.stop());
    await pool.start();
    enqueueCard(join(f.dir), {
      ...card(f, "T-1", f.app),
      round: 1,
      worker_key: workerKey("T-1", 1),
    });
    await pool.tick();
    const first = fake.opened.find((handle) => handle.role === "worker");
    assert.equal(fake.opened.length, 1);
    assert.match(first.prompts[0], /work T-1/);

    enqueueCard(join(f.dir), {
      id: "T-1-r2",
      ...card(f, "T-1", f.app),
      round: 2,
      worker_key: workerKey("T-1", 2),
      rework: true,
      carry_from_round: 1,
    });
    await pool.tick();

    assert.equal(
      fake.opened.filter((handle) => handle.role === "worker").length,
      1,
      "a rekey spawns nothing",
    );
    assert.equal(first.sessionId, "sid-1", "the native conversation is unchanged");
    assert.equal(first.prompts.length, 2, "the same session received the next turn");
    assert.match(first.prompts[1], /rework round 2/i);
    assert.match(first.prompts[1], /round 1 was rejected/i);
    assert.doesNotMatch(first.prompts[1], /same-round resume/i);
    const state = JSON.parse(readFileSync(join(f.dir, "sessions.state.json"), "utf8"));
    assert.equal(state.projects[workerKey("T-1", 1)], undefined, "the old key is gone");
    const record = state.projects[workerKey("T-1", 2)];
    assert.equal(record.resumeState, "resumed", "the turn ran as a resume, not a fresh handoff");
    assert.equal(record.generation, 2, "the rekey starts a new generation of the same session");
    assert.equal(record.sessionId, "sid-1");
    assert.equal(readCards(f.dir).value.cards.at(-1).status, "done");
  });

  it("defers a rework while the previous turn is still running", async (t) => {
    const f = fixture(t);
    const fake = fakePool();
    const pool = createSessionPool({ opts: optsFor(f), kindPool: fake });
    t.after(() => pool.stop());
    await pool.start();
    enqueueCard(join(f.dir), {
      ...card(f, "T-1", f.app),
      round: 1,
      worker_key: workerKey("T-1", 1),
    });
    await pool.tick();
    const first = fake.opened.find((handle) => handle.role === "worker");
    const entry = [...pool.sessions.values()].find((session) => session.key === workerKey("T-1", 1));
    assert.ok(entry, "the worker entry is open");
    entry.busy = true;

    enqueueCard(join(f.dir), {
      id: "T-1-r2",
      ...card(f, "T-1", f.app),
      round: 2,
      worker_key: workerKey("T-1", 2),
      rework: true,
      carry_from_round: 1,
    });
    await pool.tick();
    assert.equal(readCards(f.dir).value.cards.at(-1).status, "pending", "the row waits for the turn");
    assert.equal([...pool.sessions.values()].some((session) => session.key === workerKey("T-1", 1)), true);
    assert.equal(first.prompts.length, 1, "an in-flight turn is never interrupted");

    entry.busy = false;
    await pool.tick();
    assert.equal(
      [...pool.sessions.values()].some((session) => session.key === workerKey("T-1", 2)),
      true,
      "the deferred rework rekeys once the turn settles",
    );
  });

  it("does not carry a conversation across a changed agent", async (t) => {
    const f = fixture(t);
    const fake = fakePool();
    const pool = createSessionPool({ opts: optsFor(f), kindPool: fake });
    t.after(() => pool.stop());
    await pool.start();
    enqueueCard(join(f.dir), {
      ...card(f, "T-1", f.app),
      round: 1,
      worker_key: workerKey("T-1", 1),
    });
    await pool.tick();
    const first = fake.opened.find((handle) => handle.role === "worker");
    enqueueCard(join(f.dir), {
      id: "T-1-r2",
      ...card(f, "T-1", f.app),
      agent: "bob",
      round: 2,
      worker_key: workerKey("T-1", 2),
      rework: true,
      carry_from_round: 1,
    });
    await pool.tick();
    const workers = fake.opened.filter((handle) => handle.role === "worker");
    assert.equal(workers.length, 2, "a different agent is a new conversation");
    assert.equal(first.closed, true, "the old conversation is closed, not stolen");
    assert.notEqual(workers[1].sessionId, first.sessionId);
    assert.match(workers[1].prompts[0], /work T-1/, "a fresh handoff, not a rework delta");
  });

  it("replays a bounded transcript when the rework's process is gone", async (t) => {
    const f = fixture(t);
    const oldKey = workerKey("T-1", 1);
    appendWorkerTurn(f.dir, oldKey, { kind: "result", text: "finished the first attempt" });
    writeFileSync(
      join(f.dir, "sessions.state.json"),
      JSON.stringify({
        version: 3,
        projects: {
          [oldKey]: {
            kind: "worker-session",
            card: "T-1",
            round: 1,
            agent: "alice",
            actorKind: "claude",
            worktree: f.app,
            cwd: f.app,
            workspace_created_at: null,
            sessionId: "sid-old",
            status: "idle",
            generation: 1,
            startedAt: new Date().toISOString(),
            lastUsedAt: new Date().toISOString(),
          },
        },
      }),
    );
    const fake = fakePool();
    const pool = createSessionPool({ opts: optsFor(f), kindPool: fake });
    t.after(() => pool.stop());
    await pool.start();
    enqueueCard(join(f.dir), {
      ...card(f, "T-1", f.app),
      round: 2,
      worker_key: workerKey("T-1", 2),
      rework: true,
      carry_from_round: 1,
    });
    await pool.tick();
    const worker = fake.opened.find((handle) => handle.role === "worker");
    assert.notEqual(worker.sessionId, "sid-old", "the native session is new; only the transcript carries");
    assert.match(worker.prompts[0], /rework round 2/i);
    assert.match(worker.prompts[0], /finished the first attempt/);
    assert.ok(worker.prompts[0].length < 20_000, "the replay is bounded");
    const state = JSON.parse(readFileSync(join(f.dir, "sessions.state.json"), "utf8"));
    assert.equal(state.projects[oldKey], undefined, "the source record is consumed");
    const record = state.projects[workerKey("T-1", 2)];
    assert.equal(record.resumeState, "resumed_by_replay");
    assert.equal(record.needsReplay, true, "the replay source stays recorded for the next round");
    assert.equal(record.generation, 2, "the replay is the next generation of the card's session");
    assert.ok(
      existsSync(transcriptFile(f.dir, workerKey("T-1", 2))),
      "the bounded transcript moved to the new key",
    );
  });

  it("forces a fresh conversation on session_reset but keeps the workspace", async (t) => {
    const f = fixture(t);
    const oldKey = workerKey("T-1", 1);
    writeFileSync(
      join(f.dir, "sessions.state.json"),
      JSON.stringify({
        version: 3,
        projects: {
          [oldKey]: {
            kind: "worker-session",
            card: "T-1",
            round: 1,
            agent: "alice",
            actorKind: "claude",
            worktree: f.app,
            cwd: f.app,
            workspace_created_at: null,
            sessionId: "sid-old",
            status: "idle",
            generation: 1,
            startedAt: new Date().toISOString(),
            lastUsedAt: new Date().toISOString(),
          },
        },
      }),
    );
    const fake = fakePool();
    const pool = createSessionPool({ opts: optsFor(f), kindPool: fake });
    t.after(() => pool.stop());
    await pool.start();
    enqueueCard(join(f.dir), {
      ...card(f, "T-1", f.app),
      round: 2,
      worker_key: workerKey("T-1", 2),
      rework: true,
      carry_from_round: 1,
      force_fresh: true,
    });
    await pool.tick();
    const worker = fake.opened.find((handle) => handle.role === "worker");
    assert.notEqual(worker.sessionId, "sid-old", "a forced reset never resumes the old conversation");
    assert.match(worker.prompts[0], /work T-1/, "a normal fresh handoff, not a rework delta");
    const state = JSON.parse(readFileSync(join(f.dir, "sessions.state.json"), "utf8"));
    assert.equal(state.projects[oldKey], undefined, "the forced-fresh turn drops the old record");
  });

  it("registers and closes one stable board row per worker turn", async (t) => {
    const f = fixture(t);
    const calls = recordCli(f);
    const fake = fakePool({
      behavior: async ({ handle }) => {
        // The runtime's cumulative reading lands before the turn resolves, so
        // the settlement's close is the one write that carries it (TP-0611).
        fake.onEvent?.({
          type: "usage",
          sessionId: handle.sessionId,
          tokens: { input: 20_605, output: 118, cacheRead: 1_024, cacheWrite: 4_096 },
          costUsd: 0.1059,
          cumulative: true,
          tokenSource: "runtime-report",
        });
      },
    });
    const pool = createSessionPool({ opts: optsFor(f), kindPool: fake });
    t.after(() => pool.stop());
    await pool.start();
    enqueueCard(join(f.dir), {
      ...card(f, "T-1", f.app),
      task_id: "uuid-1",
      round: 1,
      worker_key: workerKey("T-1", 1),
    });
    await pool.tick();
    const recorded = calls();
    const set = recorded.find((argv) => argv.includes("session") && argv.includes("set"));
    assert.ok(set, `a turn registers its board row; calls: ${JSON.stringify(recorded)}`);
    assert.ok(set.includes("worker"), "the stable segment is the lane, not the round");
    assert.ok(set.includes("alice"));
    assert.ok(set.includes("claude"));
    const loopId = readFileSync(join(f.dir, "loop.id"), "utf8").trim();
    assert.ok(set.some((arg) => arg === `loop=${loopId}`), "the row names its loop");
    assert.ok(loopId !== "", "the loop identity is stable and stored, not its path");
    const worker = fake.opened.find((handle) => handle.role === "worker");
    assert.ok(
      set.some((arg) => arg === `native_session_id=${worker.sessionId}`),
      "the row carries the runtime's own conversation id, which the drawer resumes from",
    );
    assert.ok(set.some((arg) => arg === `cwd=${f.app}`), "the row names the directory the command cds into");
    assert.ok(
      recorded.some((argv) => argv.includes("session") && argv.includes("close") && argv.includes("worker")),
      "the turn's terminal branch closes the row",
    );
    assert.equal(
      recorded.filter((argv) => argv.includes("session") && argv.includes("set")).length,
      1,
      "one row per card per lane",
    );
    // TP-0611 — the settle close folds the analytics into meta; the register
    // stays free of them (close-only).
    const close = recorded.find((argv) => argv.includes("session") && argv.includes("close"));
    const metaOf = (key) => close.find((arg) => arg.startsWith(`${key}=`))?.split("=")[1];
    assert.equal(metaOf("outcome"), "completed", "a delivered turn names itself");
    assert.equal(metaOf("role"), "alice");
    assert.equal(metaOf("tokens_in"), "20605");
    assert.equal(metaOf("tokens_out"), "118");
    assert.equal(metaOf("tokens_cached"), "5120", "cache-read + cache-write");
    assert.equal(metaOf("cost_usd"), "0.1059");
    assert.match(metaOf("duration_ms"), /^\d+$/);
    for (const key of ["outcome", "role", "duration_ms", "tokens_in", "tokens_out", "tokens_cached", "cost_usd"]) {
      assert.equal(set.some((arg) => arg.startsWith(`${key}=`)), false, `close-only: the register carries no ${key}`);
    }
  });

  it("annotates the row once with the runtime id the turn learned", async (t) => {
    const f = fixture(t);
    const calls = recordCli(f);
    // Claude reports its conversation id on the first turn's `init`, after the
    // row is already running; the fake learns a new id when the turn is sent.
    const fake = fakePool({
      behavior: ({ handle }) => {
        handle.sessionId = "sid-late";
        return {};
      },
    });
    const pool = createSessionPool({ opts: optsFor(f), kindPool: fake });
    t.after(() => pool.stop());
    await pool.start();
    enqueueCard(join(f.dir), {
      ...card(f, "T-1", f.app),
      task_id: "uuid-1",
      round: 1,
      worker_key: workerKey("T-1", 1),
    });
    await pool.tick();
    const sets = calls().filter((argv) => argv.includes("session") && argv.includes("set"));
    assert.equal(sets.length, 2, "one registration plus one annotation");
    assert.ok(sets[1].some((arg) => arg === "native_session_id=sid-late"));
    assert.ok(sets[1].some((arg) => arg === `cwd=${f.app}`));
    assert.ok(sets[1].some((arg) => arg === "worker"), "the annotation keeps the segment");
    assert.ok(sets[1].some((arg) => arg === "--phase"), "an omitted phase would blank the recorded one");
    assert.ok(sets[1].some((arg) => arg === "--pid"), "an omitted pid would blank the recorded one");
    assert.ok(!sets[1].some((arg) => arg.startsWith("goal=")), "the annotation never rewrites the goal");
  });

  it("never fails a turn when the board rejects the session write", async (t) => {
    const f = fixture(t);
    writeFileSync(
      join(f.dir, "cli.mjs"),
      [
        "const argv = process.argv.slice(2);",
        'if (argv.includes("session")) {',
        '  process.stdout.write(JSON.stringify({ ok: false, error: { code: "DB_BUSY", message: "board down" } }));',
        "} else {",
        '  process.stdout.write(JSON.stringify({ ok: true, data: {} }));',
        "}",
      ].join("\n"),
    );
    const lines = [];
    const pool = createSessionPool({
      opts: optsFor(f),
      log: (line) => lines.push(line),
      kindPool: fakePool(),
    });
    t.after(() => pool.stop());
    await pool.start();
    enqueueCard(join(f.dir), {
      ...card(f, "T-1", f.app),
      round: 1,
      worker_key: workerKey("T-1", 1),
    });
    await pool.tick();
    assert.equal(
      readCards(f.dir).value.cards.at(-1).status,
      "done",
      "the card turn is the work; its provenance is best-effort",
    );
    assert.ok(
      lines.some((line) => /board session/.test(line)),
      "the board failure is logged once, not swallowed silently",
    );
  });

  it("closes the rows a dead pool left running at startup", async (t) => {
    const f = fixture(t);
    const record = join(f.dir, "calls.jsonl");
    writeFileSync(
      join(f.dir, "cli.mjs"),
      [
        'import { appendFileSync, readFileSync } from "node:fs";',
        "const argv = process.argv.slice(2);",
        "appendFileSync(process.env.TP_SENTINEL, JSON.stringify(argv) + '\\n');",
        'if (argv.includes("list")) {',
        "  const loopId = readFileSync(process.env.TP_LOOP + '/loop.id', 'utf8').trim();",
        "  process.stdout.write(JSON.stringify({ ok: true, data: { sessions: [{ task_id: 'uuid-old', seg: 'worker', owner: 'alice', pid: 999999, meta: { loop: loopId, kind: 'card-session' } }] } }));",
        "} else {",
        "  process.stdout.write(JSON.stringify({ ok: true, data: {} }));",
        "}",
      ].join("\n"),
    );
    const opts = optsFor(f, {
      cliEnv: { TP_SENTINEL: record, TP_LOOP: resolve(f.dir) },
    });
    const pool = createSessionPool({ opts, kindPool: fakePool() });
    t.after(() => pool.stop());
    await pool.start();
    await pool.reattachOnStart();
    const recorded = readFileSync(record, "utf8").trim().split("\n").map((line) => JSON.parse(line));
    assert.ok(
      recorded.some(
        (argv) =>
          argv.includes("session") &&
          argv.includes("close") &&
          argv.includes("uuid-old") &&
          argv.includes("--failed"),
      ),
      `a dead pool's running row is closed as failed; calls: ${JSON.stringify(recorded)}`,
    );
  });

  it("waits for the question lane before dispatching a worker handoff", async (t) => {
    const f = fixture(t);
    const fake = fakePool();
    const pool = createSessionPool({ opts: optsFor(f), kindPool: fake });
    t.after(() => pool.stop());
    await pool.start();
    enqueueCard(join(f.dir), {
      id: "question:T-1:q-1",
      queue_kind: "question",
      role: "question",
      card: "T-1",
      project: "P",
      agent: "alice",
      target_dir: f.app,
      question_id: "q-1",
      question: "Which?",
      asked_at: "2026-01-01T00:00:00Z",
    });
    enqueueCard(join(f.dir), {
      ...card(f, "T-1", f.app),
      round: 1,
      worker_key: workerKey("T-1", 1),
    });
    await pool.tick();
    assert.equal(
      fake.opened.filter((handle) => handle.role === "worker").length,
      0,
      "the worker waits while its question is open",
    );
    const workerRow = readCards(f.dir).value.cards.find((entry) => entry.id === "T-1-worker");
    assert.equal(workerRow.status, "pending");
    await pool.routeQuestionsNow();
    await pool.tick();
    assert.equal(
      fake.opened.filter((handle) => handle.role === "worker").length,
      1,
      "the worker runs after the question",
    );
  });

  it("does not let worker sessions consume the lane pool", async (t) => {
    const f = fixture(t);
    const fake = fakePool();
    const pool = createSessionPool({
      opts: optsFor(f, { sessionPoolMax: 1 }),
      kindPool: fake,
    });
    t.after(() => pool.stop());
    await pool.start();
    enqueueCard(join(f.dir), card(f, "T-1", f.app));
    enqueueCard(join(f.dir), card(f, "T-2", f.api));
    await pool.tick();
    assert.equal(
      fake.opened.filter((handle) => handle.role === "worker").length,
      2,
      "workers are bounded by max-concurrency, not by sessionPoolMax",
    );
  });

  it("does not count resident worker sessions against the lane pool", async (t) => {
    const f = fixture(t);
    const fake = fakePool();
    const pool = createSessionPool({
      opts: optsFor(f, { sessionPoolMax: 1 }),
      kindPool: fake,
    });
    t.after(() => pool.stop());
    await pool.start();
    enqueueCard(join(f.dir), card(f, "T-1", f.app));
    enqueueCard(join(f.dir), card(f, "T-2", f.api));
    await pool.tick();
    assert.equal(
      fake.opened.filter((handle) => handle.role === "worker").length,
      2,
      "two resident worker sessions",
    );

    const third = join(f.dir, "third");
    mkdirSync(third, { recursive: true });
    enqueueCard(join(f.dir), {
      id: "question:T-3:q-1",
      queue_kind: "question",
      role: "question",
      card: "T-3",
      project: "P",
      agent: "alice",
      target_dir: third,
      question_id: "q-1",
      question: "Which option?",
      asked_at: "2026-01-01T00:00:00Z",
    });
    await pool.routeQuestionsNow();
    assert.ok(
      fake.opened.some((handle) => handle.role === "director" && handle.cwd === third),
      "resident worker sessions do not consume the non-worker lane pool",
    );
  });

  it("still bounds the non-worker lanes by the lane pool", async (t) => {
    const f = fixture(t);
    const fake = fakePool();
    const pool = createSessionPool({
      opts: optsFor(f, { sessionPoolMax: 1 }),
      kindPool: fake,
    });
    t.after(() => pool.stop());
    await pool.start();
    for (const [ref, dir] of [["T-1", f.app], ["T-2", f.api]]) {
      enqueueCard(join(f.dir), {
        id: `question:${ref}:q-1`,
        queue_kind: "question",
        role: "question",
        card: ref,
        project: "P",
        agent: "alice",
        target_dir: dir,
        question_id: "q-1",
        question: "Which option?",
        asked_at: "2026-01-01T00:00:00Z",
      });
    }
    await pool.routeQuestionsNow();
    assert.equal(
      fake.opened.filter((handle) => handle.role === "director").length,
      1,
      "one resident lane fills the pool",
    );
    assert.equal(
      readCards(f.dir).value.cards.filter((row) => row.status === "pending").length,
      1,
      "the second decision row waits for a free lane",
    );
  });
});

describe("worker session resume — handoff triage verification", () => {
  it("completes a triage row only on its marker, never on the done card's status", async (t) => {
    const f = fixture(t);
    const pool = createSessionPool({
      opts: optsFor(f),
      kindPool: fakePool(),
      triageOutcome: async () => ({ ok: true, settled: true, stale: false }),
    });
    t.after(() => pool.stop());
    await pool.start();
    enqueueCard(join(f.dir), {
      id: "triage:T-1:r2",
      queue_kind: "question",
      role: "triage",
      card: "T-1",
      project: "P",
      agent: "alice",
      target_dir: f.app,
      triage: true,
      round: 2,
      question_id: "triage:T-1:r2",
      dispatch_key: "triage:T-1:r2",
    });
    await pool.routeQuestionsNow();
    assert.equal(readCards(f.dir).value.cards[0].status, "done");
    await pool.stop();
  });

  it("completes a stale triage row without writing to the done card", async (t) => {
    const f = fixture(t);
    const calls = join(f.dir, "calls.jsonl");
    writeFileSync(
      join(f.dir, "cli.mjs"),
      [
        'import { appendFileSync } from "node:fs";',
        `appendFileSync(${JSON.stringify(calls)}, JSON.stringify(process.argv.slice(2)) + "\\n");`,
        'process.stdout.write(JSON.stringify({ ok: true, data: {} }));',
      ].join("\n"),
    );
    const pool = createSessionPool({
      opts: optsFor(f),
      kindPool: fakePool(),
      triageOutcome: async () => ({ ok: true, settled: false, stale: true }),
    });
    t.after(() => pool.stop());
    await pool.start();
    enqueueCard(join(f.dir), {
      id: "triage:T-2:r1",
      queue_kind: "question",
      role: "triage",
      card: "T-2",
      project: "P",
      agent: "alice",
      target_dir: f.app,
      triage: true,
      round: 1,
      question_id: "triage:T-2:r1",
      dispatch_key: "triage:T-2:r1",
    });
    await pool.routeQuestionsNow();
    assert.equal(readCards(f.dir).value.cards[0].status, "done");
    const recorded = existsSync(calls)
      ? readFileSync(calls, "utf8").trim().split("\n").filter(Boolean).map((line) => JSON.parse(line))
      : [];
    assert.equal(
      recorded.some((argv) => argv.includes("move")),
      false,
      "a stale triage never moves the done producer",
    );
    await pool.stop();
  });

  it("fails the row with a note, never a park, after two unsettled triage turns", async (t) => {
    const f = fixture(t);
    const calls = join(f.dir, "calls.jsonl");
    writeFileSync(
      join(f.dir, "cli.mjs"),
      [
        'import { appendFileSync } from "node:fs";',
        `appendFileSync(${JSON.stringify(calls)}, JSON.stringify(process.argv.slice(2)) + "\\n");`,
        'process.stdout.write(JSON.stringify({ ok: true, data: {} }));',
      ].join("\n"),
    );
    const pool = createSessionPool({
      opts: optsFor(f),
      kindPool: fakePool(),
      triageOutcome: async () => ({ ok: true, settled: false, stale: false }),
    });
    t.after(() => pool.stop());
    await pool.start();
    enqueueCard(join(f.dir), {
      id: "triage:T-3:r1",
      queue_kind: "question",
      role: "triage",
      card: "T-3",
      project: "P",
      agent: "alice",
      target_dir: f.app,
      triage: true,
      round: 1,
      question_id: "triage:T-3:r1",
      dispatch_key: "triage:T-3:r1",
    });
    await pool.routeQuestionsNow();
    const queueFile = join(f.dir, "cards.queue.json");
    const raw = JSON.parse(readFileSync(queueFile, "utf8"));
    raw.cards[0].retry_at = null;
    writeFileSync(queueFile, `${JSON.stringify(raw, null, 2)}\n`);
    await pool.routeQuestionsNow();

    const row = readCards(f.dir).value.cards.find((card) => card.id === "triage:T-3:r1");
    assert.equal(row.status, "failed");
    const recorded = existsSync(calls)
      ? readFileSync(calls, "utf8").trim().split("\n").filter(Boolean).map((line) => JSON.parse(line))
      : [];
    assert.equal(
      recorded.some((argv) => argv.includes("move") && argv.includes("blocked")),
      false,
      "a done producer is never parked",
    );
    assert.ok(
      recorded.some((argv) => argv.includes("comment") && argv.includes("add") && argv.includes("note")),
      "the failure is recorded as a note",
    );
    await pool.stop();
  });
});

describe("worker session resume — route verification", () => {
  it("retries a route turn, then parks an unowned card when the board never assigns it", async (t) => {
    const f = fixture(t);
    const calls = join(f.dir, "calls.jsonl");
    writeFileSync(
      join(f.dir, "cli.mjs"),
      [
        'import { appendFileSync } from "node:fs";',
        `appendFileSync(${JSON.stringify(calls)}, JSON.stringify(process.argv.slice(2)) + "\\n");`,
        'process.stdout.write(JSON.stringify({ ok: true, data: {} }));',
      ].join("\n"),
    );
    const pool = createSessionPool({
      opts: optsFor(f),
      kindPool: fakePool(),
      routeOutcome: async () => ({ ok: true, settled: false, status: "todo", assigned: null }),
    });
    t.after(() => pool.stop());
    await pool.start();
    enqueueCard(join(f.dir), {
      id: "route:T-1",
      queue_kind: "question",
      role: "question",
      card: "T-1",
      project: "P",
      agent: "alice",
      target_dir: f.app,
      route: true,
      question_id: "route:T-1",
      dispatch_key: "route:T-1",
      title: "unowned",
    });

    await pool.routeQuestionsNow();
    let row = readCards(f.dir).value.cards.find((card) => card.id === "route:T-1");
    assert.equal(row.status, "pending", "an unassigned card is retried, not treated as settled");
    assert.equal(row.attempts, 1);

    // The retry waits out the 30 s backoff; make the second turn due.
    const queueFile = join(f.dir, "cards.queue.json");
    const raw = JSON.parse(readFileSync(queueFile, "utf8"));
    raw.cards[0].retry_at = null;
    writeFileSync(queueFile, `${JSON.stringify(raw, null, 2)}\n`);

    await pool.routeQuestionsNow();
    row = readCards(f.dir).value.cards.find((card) => card.id === "route:T-1");
    assert.equal(row.status, "failed", "the second unsettled turn ends the automatic path");

    const recorded = existsSync(calls)
      ? readFileSync(calls, "utf8").trim().split("\n").map((line) => JSON.parse(line))
      : [];
    assert.ok(
      recorded.some((argv) => argv.includes("issue") && argv.includes("hold") && argv.includes("decision")),
      `the card is parked for a human; calls: ${JSON.stringify(recorded)}`,
    );
    await pool.stop();
  });
});

describe("pool liveness — state facts and a non-blocking startup", () => {
  const readState = (f) => JSON.parse(readFileSync(join(f.dir, "sessions.state.json"), "utf8"));

  /** Put one processing row in the queue and one durable worker record for it. */
  function processingWorkerRow(f, ref) {
    const key = workerKey(ref, 1);
    const record = {
      kind: "worker-session",
      card: ref,
      round: 1,
      worktree: f.app,
      cwd: f.app,
      sessionId: `sid-${ref}`,
      status: "running",
      startedAt: new Date().toISOString(),
      lastUsedAt: new Date().toISOString(),
    };
    const file = join(f.dir, "sessions.state.json");
    const state = existsSync(file)
      ? JSON.parse(readFileSync(file, "utf8"))
      : { version: 3, projects: {} };
    state.projects = { ...(state.projects ?? {}), [key]: record };
    writeFileSync(file, JSON.stringify(state));
    enqueueCard(join(f.dir), {
      ...card(f, ref, f.app),
      round: 1,
      worker_key: key,
    });
    return key;
  }

  it("announces phase:starting before start(), then flips to running", async (t) => {
    const f = fixture(t);
    const pool = createSessionPool({ opts: optsFor(f), kindPool: fakePool() });
    t.after(() => pool.stop());

    const announced = pool.announceStarting();
    assert.equal(announced.ok, true);
    const starting = readState(f);
    assert.equal(starting.phase, "starting", "the startup window is published before start()");
    assert.ok(Date.parse(starting.startStartedAt) > 0, "the start began at a recorded instant");
    assert.equal(starting.poolPid, process.pid);
    assert.ok("poolPidStart" in starting, "the pool records its own start token");
    assert.ok("previousPoolPid" in starting, "the previous incarnation is named");
    assert.equal("tickStartedAt" in starting, false, "a turn in flight is not a lifecycle fact");
    assert.ok("lastTickOkAt" in starting);
    assert.equal("turnTimeoutMs" in starting, false, "the pool publishes no turn bound");

    assert.equal((await pool.start()).ok, true);
    assert.equal(readState(f).phase, "running", "start() flips the phase once the lock is held");
  });

  it("runSession publishes phase:starting before pool.start() can be refused", async (t) => {
    const f = fixture(t);
    const home = join(f.dir, "home");
    for (const name of ["meerkat-cli", "director"]) {
      const dir = join(home, ".claude", "skills", name);
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, "SKILL.md"), `---\nname: ${name}\n---\n`);
    }
    // A live lock makes start() refuse before it writes any state. Only an
    // announce that ran before start() can have published the starting phase.
    writeFileSync(
      join(f.dir, "session.lock"),
      JSON.stringify({
        version: 1,
        pid: process.pid,
        pidStart: processStartToken(process.pid),
        startedAt: Date.now(),
        token: "other-holder",
      }),
    );
    const code = await runSession(
      { ...optsFor(f), home, actorKind: "claude" },
      { log: () => {}, kindPool: fakePool() },
    );
    assert.equal(code, 1, "a refused start is a runnable-but-not-owned exit");
    assert.equal(readState(f).phase, "starting");
  });

  it("publishes no in-flight marker and still marks the last successful tick", async (t) => {
    const f = fixture(t);
    let release;
    const gate = new Promise((resolve) => {
      release = resolve;
    });
    const fake = fakePool({
      behavior: async () => {
        await gate;
        return {};
      },
    });
    const pool = createSessionPool({ opts: optsFor(f), kindPool: fake });
    t.after(() => pool.stop());
    await pool.start();
    enqueueCard(join(f.dir), card(f, "T-1", f.app));

    const tick = pool.tick();
    const during = readState(f);
    assert.equal(
      "tickStartedAt" in during,
      false,
      "a turn has no wall-clock bound, so there is no in-flight marker to write",
    );

    release();
    await tick;
    const after = readState(f);
    assert.ok(Date.parse(after.lastTickOkAt) > 0, "the finished tick is the last successful one");
  });

  it("writes a pidStart beside every open session", async (t) => {
    const f = fixture(t);
    const fake = {
      opened: [],
      openSession({ cwd, role, sessionId }) {
        const handle = {
          cwd,
          role,
          sessionId: sessionId ?? "sid-1",
          pid: process.pid,
          closed: false,
          prompts: [],
          async send() {
            return { ok: true, result: "ok" };
          },
          async close() {
            this.closed = true;
          },
        };
        this.opened.push(handle);
        return handle;
      },
      async close() {},
    };
    const pool = createSessionPool({ opts: optsFor(f), kindPool: fake });
    t.after(() => pool.stop());
    await pool.start();
    enqueueCard(join(f.dir), card(f, "T-1", f.app));
    await pool.tick();

    const record = Object.entries(readState(f).projects).find(([key]) =>
      key.startsWith("worker:"),
    )?.[1];
    assert.ok(record, "the open worker session is persisted");
    assert.equal(record.pid, process.pid);
    assert.ok("pidStart" in record, "each session pid carries its start token");
    const token = processStartToken(process.pid);
    if (token !== null) assert.equal(record.pidStart, token);
  });

  it("does not reattach inside start(), only when the background pass runs", async (t) => {
    const f = fixture(t);
    processingWorkerRow(f, "T-1");
    claimCards(join(f.dir), { claimedBy: f.app, pid: 999_999, limit: 1 });
    const pool = createSessionPool({ opts: optsFor(f), kindPool: fakePool() });
    t.after(() => pool.stop());

    await pool.start();
    assert.equal(
      readCards(f.dir).value.cards[0].status,
      "processing",
      "start() returns without waiting on reattach; the tick and heartbeat own liveness",
    );
    await pool.reattachOnStart();
    assert.equal(readCards(f.dir).value.cards[0].status, "pending", "the background pass resumes it");
  });

  it("bounds reattach per group and records reattach_timeout", async (t) => {
    const f = fixture(t);
    const first = processingWorkerRow(f, "T-1");
    const second = processingWorkerRow(f, "T-2");
    claimCards(join(f.dir), { claimedBy: f.app, pid: 999_999, limit: 2 });

    let clock = Date.parse("2026-01-01T00:00:00.000Z");
    const logs = [];
    const pool = createSessionPool({
      opts: optsFor(f),
      kindPool: fakePool(),
      now: () => clock,
      log: (line, meta) => logs.push({ line, meta }),
      revalidateCard: async () => {
        // The first group's board read is slower than the whole reattach budget.
        clock += POOL_REATTACH_MAX_MS + 1_000;
        return { ok: true, status: "in_progress" };
      },
    });
    t.after(() => pool.stop());
    await pool.start();
    const result = await pool.reattachOnStart();

    const rows = readCards(f.dir).value.cards;
    assert.equal(rows.find((row) => row.card === "T-1").status, "pending", "the first group resumed");
    assert.equal(rows.find((row) => row.card === "T-2").status, "processing", "the deadline stops the pass");
    assert.equal(result.timedOut, 1);
    assert.ok(
      logs.some((entry) => entry.meta?.event === "reattach_timeout" && entry.meta.level === "warn"),
      `a timed-out group leaves one warn record: ${JSON.stringify(logs)}`,
    );
    assert.deepEqual(
      logs.find((entry) => entry.meta?.event === "reattach_timeout").meta.cards,
      ["T-2"],
    );
    assert.ok(first !== second);
  });

  it("never clobbers a live pool's state when announcing", (t) => {
    const f = fixture(t);
    const live = {
      version: 3,
      poolPid: process.pid,
      phase: "running",
      heartbeatAt: new Date().toISOString(),
      projects: {},
    };
    writeFileSync(join(f.dir, "sessions.state.json"), JSON.stringify(live));
    const pool = createSessionPool({ opts: optsFor(f), kindPool: fakePool() });
    t.after(() => pool.stop());

    const result = pool.announceStarting();
    assert.equal(result.ok, false, "a live pool is not ours to announce");
    assert.deepEqual(readState(f), live, "the live pool's file is untouched");
  });

  it("survives a failed state write on the heartbeat clock and keeps beating", async (t) => {
    const f = fixture(t);
    const home = join(f.dir, "home");
    recordCli(f);
    for (const name of ["meerkat-cli", "director"]) {
      const dir = join(home, ".claude", "skills", name);
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, "SKILL.md"), `---\nname: ${name}\n---\n`);
    }
    // A state write fails when its own clock does: `writeJsonFile` reports its
    // errors, so this is the one failure `persistState()` cannot absorb.
    let clock = Date.parse("2026-01-01T00:00:00.000Z");
    let armed = false;
    const now = () => {
      if (armed) {
        armed = false;
        throw Object.assign(new Error("ENOSPC: no space left on device"), { code: "ENOSPC" });
      }
      clock += 1_000;
      return clock;
    };
    const logs = [];
    const controller = new AbortController();
    t.after(() => controller.abort());
    const running = runSession(
      { ...optsFor(f), home, actorKind: "claude", sessionPollMs: 10_000 },
      {
        log: (line, meta) => logs.push({ line, meta }),
        kindPool: fakePool(),
        signal: controller.signal,
        poolHeartbeatMs: 25,
        now,
      },
    );
    assert.equal(
      await waitFor(() => logs.some((entry) => /pool started/.test(entry.line))),
      true,
      logs.map((entry) => entry.line).join("\n"),
    );
    // Let the startup pass (drain, reattach, drain) finish: in an idle pool only
    // the heartbeat clock calls the injected clock afterwards.
    await waitMs(150);
    const before = readState(f).heartbeatAt;
    armed = true;

    assert.equal(
      await waitFor(() => logs.some((entry) => entry.meta?.event === "pool_heartbeat_failed")),
      true,
      `no pool_heartbeat_failed record: ${JSON.stringify(logs)}`,
    );
    const failures = logs.filter((entry) => entry.meta?.event === "pool_heartbeat_failed");
    assert.equal(failures.length, 1, "one record per failed beat");
    assert.equal(failures[0].meta.level, "error");
    assert.equal(failures[0].meta.code, "ENOSPC");
    assert.match(failures[0].meta.reason, /ENOSPC/);
    assert.match(failures[0].line, /ENOSPC/);
    assert.equal(
      logs.some((entry) => entry.meta?.event === "process_crash"),
      false,
      "a failed beat is never a crash",
    );

    // The next beat writes again: the timer was never disarmed.
    assert.equal(
      await waitFor(() => readState(f).heartbeatAt !== before),
      true,
      "the pool kept publishing its liveness after the failure",
    );

    controller.abort();
    assert.equal(await running, 0);
  });

  // TP-0347 — TP-0334 isolated the heartbeat from a *throwing* state write; a
  // real I/O failure is reported, not thrown, so `persistState()` returned
  // not-ok and only a bare line was written. The failure path must be one
  // structured `pool_heartbeat_failed` record carrying its reason and errno.
  it("records one pool_heartbeat_failed when the state write reports not-ok", async (t) => {
    const f = fixture(t);
    const home = join(f.dir, "home");
    recordCli(f);
    for (const name of ["meerkat-cli", "director"]) {
      const dir = join(home, ".claude", "skills", name);
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, "SKILL.md"), `---\nname: ${name}\n---\n`);
    }
    const logs = [];
    const controller = new AbortController();
    t.after(() => controller.abort());
    const running = runSession(
      { ...optsFor(f), home, actorKind: "claude", sessionPollMs: 10_000 },
      {
        log: (line, meta) => logs.push({ line, meta }),
        kindPool: fakePool(),
        signal: controller.signal,
        poolHeartbeatMs: 500,
      },
    );
    assert.equal(
      await waitFor(() => logs.some((entry) => /pool started/.test(entry.line))),
      true,
      logs.map((entry) => entry.line).join("\n"),
    );
    // Let the startup drains and reattach finish; only the heartbeat clock
    // publishes state afterwards in an idle pool.
    await waitMs(150);
    const before = readState(f).heartbeatAt;
    // A real, reported I/O failure: `writeJsonFile` writes its temp beside the
    // target and renames it into place, and a directory at the target path makes
    // that rename fail with EISDIR. No chmod — the container runs as root.
    rmSync(join(f.dir, "sessions.state.json"), { force: true });
    mkdirSync(join(f.dir, "sessions.state.json"));

    assert.equal(
      await waitFor(() => logs.some((entry) => entry.meta?.event === "pool_heartbeat_failed")),
      true,
      `no pool_heartbeat_failed record: ${JSON.stringify(logs)}`,
    );
    const failures = logs.filter((entry) => entry.meta?.event === "pool_heartbeat_failed");
    assert.equal(failures.length, 1, "one structured record per failed beat");
    assert.equal(failures[0].meta.level, "error");
    const expectedCode = process.platform === "win32" ? "EPERM" : "EISDIR";
    assert.equal(failures[0].meta.code, expectedCode);
    assert.match(failures[0].meta.reason, new RegExp(expectedCode));
    assert.match(failures[0].line, /could not write state/);
    assert.equal(
      logs.some(
        (entry) => entry.meta === undefined && /^session: could not write state/.test(entry.line),
      ),
      false,
      "the failure is not also logged as a bare line",
    );
    assert.equal(
      logs.some((entry) => entry.meta?.event === "process_crash"),
      false,
      "a failed beat is never a crash",
    );

    // Restore the path: the next beat publishes again — the timer never stopped.
    // Until that write lands the file is absent, so the probe reads null.
    rmSync(join(f.dir, "sessions.state.json"), { recursive: true, force: true });
    const published = () => {
      try {
        return readState(f).heartbeatAt;
      } catch {
        return null;
      }
    };
    assert.equal(
      await waitFor(() => published() !== null && published() !== before),
      true,
      "the pool kept publishing its liveness after the failure",
    );

    controller.abort();
    assert.equal(await running, 0);
  });
});

describe("pool startup reaps the previous incarnation's children", () => {
  /** A real, living child; optionally one that traps SIGTERM. */
  async function startSleeper(t, { ignoreSigterm = false } = {}) {
    const source = ignoreSigterm
      ? "process.on('SIGTERM', () => {}); process.stdout.write('ready\\n'); setInterval(() => {}, 1000);"
      : "process.stdout.write('ready\\n'); setInterval(() => {}, 1000);";
    const child = spawn(process.execPath, ["-e", source], {
      stdio: ["ignore", "pipe", "pipe"],
    });
    t.after(() => {
      try {
        child.kill("SIGKILL");
      } catch {
        /* already gone */
      }
    });
    await new Promise((resolveStarted, rejectStarted) => {
      child.once("spawn", resolveStarted);
      child.once("error", rejectStarted);
    });
    // "spawn" means the OS process exists, not that the trap is installed: a
    // SIGTERM sent in that window would use the default action and kill it.
    await new Promise((resolveReady) => child.stdout.once("data", resolveReady));
    return child;
  }

  function waitUntil(predicate, timeoutMs = 5000) {
    const deadline = Date.now() + timeoutMs;
    return new Promise((resolve) => {
      const tick = () => {
        if (predicate()) return resolve(true);
        if (Date.now() >= deadline) return resolve(false);
        setTimeout(tick, 20);
      };
      tick();
    });
  }

  const exited = (child) => child.exitCode !== null || child.signalCode !== null;

  /** The prior incarnation's state file: a manager and one child record. */
  function priorState(f, { managerPid, managerStart = null, childPid, childStart }) {
    writeFileSync(
      join(f.dir, "sessions.state.json"),
      JSON.stringify({
        version: 3,
        poolPid: managerPid,
        ...(managerStart === null ? {} : { poolPidStart: managerStart }),
        phase: "running",
        projects: {
          "/old-lane": {
            pid: childPid,
            pidStart: childStart,
            cwd: "/old-lane",
            sessionId: "sid-old",
          },
        },
      }),
    );
  }

  it("SIGTERMs a live, token-matched child from the previous incarnation", async (t) => {
    const f = fixture(t);
    const sleeper = await startSleeper(t);
    const token = processStartToken(sleeper.pid);
    assert.ok(token, "the platform reports a start token");
    priorState(f, { managerPid: 999_999, childPid: sleeper.pid, childStart: token });

    const lines = [];
    const pool = createSessionPool({
      opts: optsFor(f),
      kindPool: fakePool(),
      log: (line) => lines.push(line),
      reapGraceMs: 500,
    });
    t.after(() => pool.stop());

    const started = await pool.start();
    assert.equal(started.ok, true);
    assert.equal(await waitUntil(() => exited(sleeper)), true, "the orphan is gone before reattach");
    assert.match(lines.join("\n"), /reaped 1 orphaned child process/);
  });

  it("never kills a live pid whose start token no longer matches", async (t) => {
    const f = fixture(t);
    const sleeper = await startSleeper(t);
    priorState(f, { managerPid: 999_999, childPid: sleeper.pid, childStart: "pid-reused" });

    const pool = createSessionPool({
      opts: optsFor(f),
      kindPool: fakePool(),
      reapGraceMs: 100,
    });
    t.after(() => pool.stop());
    assert.equal((await pool.start()).ok, true);
    await new Promise((resolveDone) => setTimeout(resolveDone, 100));
    assert.equal(exited(sleeper), false, "a mismatched token is not proof of ownership");
  });

  it("SIGKILLs a child that ignores SIGTERM after the grace", async (t) => {
    if (skipOnWindows(t, "Windows lacks cooperative SIGTERM trapping")) return;
    const f = fixture(t);
    const stubborn = await startSleeper(t, { ignoreSigterm: true });
    const token = processStartToken(stubborn.pid);
    assert.ok(token, "the platform reports a start token");
    priorState(f, { managerPid: 999_999, childPid: stubborn.pid, childStart: token });

    const lines = [];
    const pool = createSessionPool({
      opts: optsFor(f),
      kindPool: fakePool(),
      log: (line) => lines.push(line),
      reapGraceMs: 50,
    });
    t.after(() => pool.stop());

    assert.equal((await pool.start()).ok, true);
    assert.equal(await waitUntil(() => exited(stubborn), 3000), true, "the grace is bounded");
    assert.equal(stubborn.signalCode, "SIGKILL");
    assert.match(lines.join("\n"), /1 needed SIGKILL/);
  });

  it("leaves a live previous pool's children alone", async (t) => {
    const f = fixture(t);
    const manager = await startSleeper(t);
    const child = await startSleeper(t);
    const token = processStartToken(child.pid);
    priorState(f, { managerPid: manager.pid, childPid: child.pid, childStart: token });

    const pool = createSessionPool({
      opts: optsFor(f),
      kindPool: fakePool(),
      reapGraceMs: 100,
    });
    t.after(() => pool.stop());
    assert.equal((await pool.start()).ok, true);
    await new Promise((resolveDone) => setTimeout(resolveDone, 100));
    assert.equal(exited(child), false, "a live manager still owns its children");
  });

  it("leaves a live previous pool's children alone when its start token matches", async (t) => {
    const f = fixture(t);
    const manager = await startSleeper(t);
    const child = await startSleeper(t);
    const managerToken = processStartToken(manager.pid);
    const childToken = processStartToken(child.pid);
    assert.ok(managerToken, "the platform reports a start token");
    assert.ok(childToken, "the platform reports a start token");
    priorState(f, {
      managerPid: manager.pid,
      managerStart: managerToken,
      childPid: child.pid,
      childStart: childToken,
    });

    const pool = createSessionPool({
      opts: optsFor(f),
      kindPool: fakePool(),
      reapGraceMs: 100,
    });
    t.after(() => pool.stop());
    assert.equal((await pool.start()).ok, true);
    await new Promise((resolveDone) => setTimeout(resolveDone, 100));
    assert.equal(exited(child), false, "a live, token-matched manager still owns its children");
  });

  it("reaps the previous children when the manager pid was reused", async (t) => {
    const f = fixture(t);
    // The manager pid in the state file is live again, but it is a different
    // process: the recorded start token is stale. A pid alone is not identity,
    // so the incarnation that owned `child` is gone and its child is an orphan.
    const manager = await startSleeper(t);
    const child = await startSleeper(t);
    const token = processStartToken(child.pid);
    assert.ok(token, "the platform reports a start token");
    priorState(f, {
      managerPid: manager.pid,
      managerStart: "pid-reused",
      childPid: child.pid,
      childStart: token,
    });

    const lines = [];
    const pool = createSessionPool({
      opts: optsFor(f),
      kindPool: fakePool(),
      log: (line) => lines.push(line),
      reapGraceMs: 100,
    });
    t.after(() => pool.stop());
    assert.equal((await pool.start()).ok, true);
    assert.equal(
      await waitUntil(() => exited(child)),
      true,
      "a mismatched manager token means the previous incarnation is gone",
    );
    assert.match(lines.join("\n"), /reaped 1 orphaned child process/);
    assert.equal(exited(manager), false, "the live manager itself is not killed");
  });
});

describe("worker session failure", () => {
  it("fails a worker whose agent child exits before its first result", async (t) => {
    const f = fixture(t);
    const bin = writeFakeCli(f.dir, "fake-claude", "process.exit(1);");

    const lines = [];
    const opts = optsFor(f);
    const claude = createClaudePool({ opts, log: (line) => lines.push(line), bin });
    t.after(async () => {
      await claude.close();
    });
    const pool = createSessionPool({
      opts,
      kindPools: new Map([["claude", claude]]),
      log: (line) => lines.push(line),
    });
    t.after(() => pool.stop());

    enqueueCard(join(f.dir), {
      ...card(f, "T-1", f.app),
      round: 1,
      worker_key: workerKey("T-1", 1),
    });
    assert.equal((await pool.start()).ok, true);
    await pool.routeCards();

    const [row] = readCards(f.dir).value.cards;
    assert.notEqual(row.status, "processing", "a child that exited is not left in flight");
    assert.match(
      String(row.lastError),
      /exited|closed|spawn/i,
      `the child's exit is the recorded failure: ${JSON.stringify(row)}`,
    );
    assert.ok(
      lines.some((line) => /failed/.test(line)),
      `the failure is reported: ${lines.join("\n")}`,
    );
  });
});

describe("pool shutdown — the in-flight tick is drained, never abandoned", () => {
  it("stops within the drain bound when a turn never settles", async (t) => {
    const f = fixture(t);
    const home = join(f.dir, "home");
    for (const name of ["meerkat-cli", "director"]) {
      const dir = join(home, ".claude", "skills", name);
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, "SKILL.md"), `---\nname: ${name}\n---\n`);
    }

    let markStarted;
    const sendStarted = new Promise((resolveStarted) => {
      markStarted = resolveStarted;
    });
    const fake = fakePool({
      behavior: async () => {
        markStarted();
        // A turn that will not settle inside the bound.
        return await new Promise(() => {});
      },
    });
    const controller = new AbortController();
    const logs = [];
    const opts = optsFor(f, { home, actorKind: "claude", sessionPollMs: 50 });
    const running = runSession(opts, {
      log: (line, meta) => logs.push({ line, meta }),
      kindPool: fake,
      stopDrainMs: 40,
      signal: controller.signal,
    });

    /** A fallback that does not keep the test process alive after the race. */
    const after = (ms, value) =>
      new Promise((resolveTimeout) => {
        const timer = setTimeout(() => resolveTimeout(value), ms);
        timer.unref?.();
      });

    enqueueCard(join(f.dir), card(f, "T-1", f.app));
    await Promise.race([sendStarted, after(5000, "timeout")]);
    const begin = Date.now();
    controller.abort();
    const code = await Promise.race([running, after(5000, "timeout")]);
    const elapsed = Date.now() - begin;

    assert.equal(code, 0, `the pool stops without waiting out the turn (${elapsed}ms)`);
    assert.ok(elapsed < 3000, `the drain is bounded (${elapsed}ms)`);
    assert.ok(
      logs.some((entry) => entry.meta?.event === "stop_drain_timeout" && entry.meta.level === "warn"),
      `the abandoned pass leaves one warn record: ${JSON.stringify(logs)}`,
    );
  });
});

describe("a clean exit is a transient crash", () => {
  const cleanExit = "claude exited (code=0, signal=null)";

  it("reports a clean-exit resume failure as transient instead of parking the card", async (t) => {
    const f = fixture(t);
    const cli = recordCli(f);
    let calls = 0;
    const fake = fakePool({
      behavior: () => {
        calls += 1;
        if (calls === 1) return {};
        if (calls === 2) {
          return { ok: false, resumeFailed: true, error: cleanExit };
        }
        return { ok: false, error: cleanExit };
      },
    });
    const pool = createSessionPool({ opts: optsFor(f), kindPool: fake });
    t.after(() => pool.stop());
    await pool.start();
    enqueueCard(join(f.dir), {
      ...card(f, "T-1", f.app),
      round: 1,
      worker_key: workerKey("T-1", 1),
    });
    await pool.tick();
    enqueueCard(join(f.dir), {
      id: "T-1-worker-resume",
      ...card(f, "T-1", f.app),
      round: 1,
      worker_key: workerKey("T-1", 1),
    });
    await pool.tick();

    const state = JSON.parse(readFileSync(join(f.dir, "sessions.state.json"), "utf8"));
    const record = state.projects[workerKey("T-1", 1)];
    assert.notEqual(record?.blocked, true, "a clean exit below the bound is not a park");
    const row = readCards(f.dir).value.cards.find((entry) => entry.id === "T-1-worker-resume");
    assert.equal(row.status, "pending", "the row is requeued at once");
    assert.equal(row.recoveries, 1, "the crash-recovery counter bounds it");
    assert.equal(row.attempts, 0);
    const recorded = cli();
    assert.ok(
      recorded.some(
        (argv) =>
          argv.includes("session") &&
          argv.includes("close") &&
          argv.includes("worker") &&
          argv.includes("--failed"),
      ),
      `a timed-out turn closes its board row as failed; calls: ${JSON.stringify(recorded)}`,
    );
    // TP-0611 — a failed turn names itself in the close's meta, so the
    // aggregation counts the outcome without reading the row's status.
    const failedClose = recorded.find(
      (argv) => argv.includes("session") && argv.includes("close") && argv.includes("--failed"),
    );
    const metaOf = (key) => failedClose.find((arg) => arg.startsWith(`${key}=`))?.split("=")[1];
    assert.equal(metaOf("outcome"), "failed");
    assert.equal(metaOf("role"), "alice");
  });

  it("parks the card after the third clean exit, with the note before the move", async (t) => {
    const f = fixture(t);
    const calls = recordCli(f);
    const fake = fakePool({ behavior: () => ({ ok: false, error: cleanExit }) });
    const pool = createSessionPool({
      opts: optsFor(f),
      kindPool: fake,
      revalidateCard: () => ({ ok: true, status: "in_progress", error: null }),
    });
    t.after(() => pool.stop());
    await pool.start();
    enqueueCard(join(f.dir), card(f, "T-1", f.app));
    setRecoveries(f.dir, "T-1", 2);
    await pool.tick();

    const [row] = readCards(f.dir).value.cards;
    assert.equal(row.status, "failed");
    assert.equal(row.recoveries, 3);
    assert.equal(row.attempts, 0, "three clean exits still spend no delivery attempt");
    const recorded = calls();
    const holdCall = recorded.find(
      (argv) => argv.includes("issue") && argv.includes("hold") && argv.includes("T-1"),
    );
    assert.ok(holdCall, `holdCard invokes atomic issue hold: ${JSON.stringify(recorded)}`);
    assert.ok(holdCall.includes("--file") && holdCall.includes("-"), "the atomic hold carries its note via stdin");
    assert.equal(
      recorded.some((argv) => argv.includes("move") && argv.includes("todo")),
      false,
      "a clean exit never returns the card to the queue",
    );
  });

  it("does not park a card that is awaiting, in_review or unreadable after the third clean exit", async (t) => {
    for (const live of [
      { ok: true, status: "awaiting", error: null },
      { ok: true, status: "in_review", error: null },
      { ok: false, status: null, error: "board down" },
    ]) {
      const f = fixture(t);
      const calls = recordCli(f);
      const fake = fakePool({ behavior: () => ({ ok: false, error: cleanExit }) });
      // While the row is still `processing` the pre-dispatch re-check passes
      // (the card is workable); once the bound has closed the row, the board
      // read is where the card has moved or gone unreadable.
      const pool = createSessionPool({
        opts: optsFor(f),
        kindPool: fake,
        revalidateCard: () => {
          const inFlight = readCards(f.dir).value.cards.some(
            (entry) => entry.card === "T-1" && entry.status === "processing",
          );
          return inFlight ? { ok: true, status: "in_progress", error: null } : live;
        },
      });
      t.after(() => pool.stop());
      await pool.start();
      enqueueCard(join(f.dir), card(f, "T-1", f.app));
      setRecoveries(f.dir, "T-1", 2);
      await pool.tick();

      const [row] = readCards(f.dir).value.cards;
      const recorded = calls();
      assert.equal(
        recorded.some((argv) => argv.includes("move")),
        false,
        `${live.status ?? "an unreadable board"}: the card is never moved`,
      );
      assert.equal(row.status, "failed", "the exhausted row is closed; the card itself is left alone");
      await pool.stop();
    }
  });

  it("parks a review card after the third clean exit without touching the original card", async (t) => {
    const f = fixture(t);
    const calls = recordCli(f);
    const fake = fakePool({ behavior: () => ({ ok: false, error: cleanExit }) });
    const pool = createSessionPool({
      opts: optsFor(f),
      kindPool: fake,
      revalidateCard: () => ({ ok: true, status: "in_progress", error: null }),
    });
    t.after(() => pool.stop());
    await pool.start();
    enqueueCard(join(f.dir), {
      ...card(f, "R-1", f.app, "reviewer"),
      review_of: "T-0",
      review_round: 1,
    });
    // Two clean exits already spent: this turn is the third and exhausts the bound.
    setRecoveries(f.dir, "R-1", 2);
    await pool.tick();

    assert.ok(
      calls().some(
        (argv) => argv.includes("issue") && argv.includes("hold") && argv.includes("R-1"),
      ),
      "the review card itself is parked",
    );
    assert.equal(
      calls().some((argv) => argv.includes("T-0")),
      false,
      "the original card under review is never touched",
    );
  });

  it("requeues a clean exit at once, with no backoff", async (t) => {
    const f = fixture(t);
    const fake = fakePool({ behavior: () => ({ ok: false, error: cleanExit }) });
    const pool = createSessionPool({
      opts: optsFor(f),
      kindPool: fake,
      revalidateCard: () => ({ ok: true, status: "in_progress", error: null }),
    });
    t.after(() => pool.stop());
    await pool.start();
    enqueueCard(join(f.dir), card(f, "T-1", f.app));
    await pool.tick();

    let [row] = readCards(f.dir).value.cards;
    assert.equal(row.status, "pending");
    assert.equal(row.recoveries, 1);
    assert.equal(row.retry_at ?? null, null, "a clean exit waits for no backoff");

    await pool.tick();
    [row] = readCards(f.dir).value.cards;
    assert.equal(row.recoveries, 2, "the next pass runs the turn and counts again");
  });

  it("lets an unsettled question row keep blocking its card even before its own retry", async (t) => {
    const f = fixture(t);
    const fake = fakePool();
    const pool = createSessionPool({ opts: optsFor(f), kindPool: fake });
    t.after(() => pool.stop());
    await pool.start();
    enqueueCard(join(f.dir), {
      id: "question:T-1:q-1",
      card: "T-1",
      queue_kind: "question",
      role: "question",
      question_id: "q-1",
      target_dir: f.app,
      retry_at: new Date(Date.now() + 10 * 60_000).toISOString(),
    });
    enqueueCard(join(f.dir), card(f, "T-1", f.app));
    await pool.tick();
    assert.equal(
      fake.opened.filter((handle) => handle.role === "worker").length,
      0,
      "the card handoff waits for the question to settle",
    );
  });
});

describe("the loop's card pulse", () => {
  it("sends issue heartbeat as the holder while the turn runs, then stops", async (t) => {
    const f = fixture(t);
    const calls = recordCli(f);
    const fake = fakePool({
      behavior: async () => {
        await waitMs(300);
        return {};
      },
    });
    const pool = createSessionPool({
      opts: optsFor(f, { cardHeartbeatMs: 20 }),
      kindPool: fake,
    });
    t.after(() => pool.stop());
    await pool.start();
    enqueueCard(join(f.dir), card(f, "T-1", f.app));
    await pool.tick();

    const heartbeats = heartbeatCalls(calls());
    assert.ok(heartbeats.length >= 1, `the loop pulsed the claim: ${JSON.stringify(calls())}`);
    const argv = heartbeats[0];
    assert.ok(argv.includes("T-1"));
    assert.ok(argv.includes("--agent") && argv[argv.indexOf("--agent") + 1] === "alice");
    assert.ok(argv.includes("--actor-kind") && argv[argv.indexOf("--actor-kind") + 1] === "claude");

    // Let any in-flight pulse finish before sampling; the timer is already
    // cleared, so the count must then be stable.
    await waitMs(200);
    const before = heartbeatCalls(calls()).length;
    await waitMs(100);
    assert.equal(
      heartbeatCalls(calls()).length,
      before,
      "the pulse stops when the turn settles",
    );
    await pool.stop();
  });

  it("does not pulse in a dry run or for a card with no agent", async (t) => {
    for (const [label, override, row] of [
      ["dry run", { dryRun: true }, card],
      ["empty agent", {}, (f, ref, dir) => ({ ...card(f, ref, dir), agent: "" })],
    ]) {
      const f = fixture(t);
      const calls = recordCli(f);
      const fake = fakePool({
        behavior: async () => {
          await waitMs(80);
          return {};
        },
      });
      const pool = createSessionPool({
        opts: optsFor(f, { cardHeartbeatMs: 20, ...override }),
        kindPool: fake,
      });
      t.after(() => pool.stop());
      await pool.start();
      enqueueCard(join(f.dir), row(f, "T-1", f.app));
      await pool.tick();
      assert.deepEqual(heartbeatCalls(calls()), [], `${label}: no heartbeat is sent`);
      await pool.stop();
    }
  });

  it("interrupts the turn when the refused pulse is evidence the card left its claim cycle", async (t) => {
    for (const [label, envelope] of [
      [
        "details.status",
        { ok: false, error: { code: "CONFLICT", message: "gone", details: { status: "canceled" } } },
      ],
      [
        "EXECUTION_ACTIVE",
        { ok: false, error: { code: "EXECUTION_ACTIVE", message: "not the holder" } },
      ],
    ]) {
      const f = fixture(t);
      const calls = refusingCli(f, envelope);
      let started;
      const sendStarted = new Promise((resolveStarted) => {
        started = resolveStarted;
      });
      const fake = fakePool({
        behavior: async ({ handle }) => {
          started();
          return await new Promise((release) => {
            handle.release = release;
          });
        },
      });
      const pool = createSessionPool({
        opts: optsFor(f, { cardHeartbeatMs: 20 }),
        kindPool: fake,
      });
      t.after(() => pool.stop());
      await pool.start();
      enqueueCard(join(f.dir), card(f, "T-1", f.app));
      const running = pool.tick();
      await sendStarted;

      assert.equal(
        await waitFor(() => rowOf(f, "T-1").status === "interrupted"),
        true,
        `${label}: the refused pulse stops the turn`,
      );
      await running;

      const row = rowOf(f, "T-1");
      assert.equal(row.status, "interrupted", label);
      assert.equal(row.attempts, 0, `${label}: an interruption is not an attempt`);
      assert.equal(row.recoveries, 0, `${label}: nor a recovery`);
      assert.equal(fake.opened[0].interruptCalls, 1, `${label}: the adapter is interrupted`);
      assert.equal(
        heartbeatCalls(calls()).length,
        1,
        `${label}: one refusal stops the pulse; it is not retried`,
      );
      await pool.stop();
    }
  });

  it("keeps the turn running when the refused pulse is an ordinary board error", async (t) => {
    for (const [label, envelope] of [
      ["no details", { ok: false, error: { code: "NOT_FOUND", message: "no such card" } }],
      [
        "still in the claim cycle",
        { ok: false, error: { code: "CONFLICT", message: "busy", details: { status: "in_progress" } } },
      ],
    ]) {
      const f = fixture(t);
      refusingCli(f, envelope);
      const fake = fakePool({
        behavior: async () => {
          await waitMs(200);
          return {};
        },
      });
      const pool = createSessionPool({
        opts: optsFor(f, { cardHeartbeatMs: 20 }),
        kindPool: fake,
      });
      t.after(() => pool.stop());
      await pool.start();
      enqueueCard(join(f.dir), card(f, "T-1", f.app));
      await pool.tick();

      assert.equal(rowOf(f, "T-1").status, "done", `${label}: the turn still completes`);
      assert.equal(fake.opened[0].interruptCalls, 0, `${label}: a plain board error is not an exit`);
      await pool.stop();
    }
  });

  it("does not interrupt again when the refusal lands with no live entry", async (t) => {
    const f = fixture(t);
    // The refusal is slow enough that the marker's own abort removes the entry
    // before the pulse's result is read: the late refusal must find nothing.
    const calls = refusingCli(
      f,
      { ok: false, error: { code: "EXECUTION_ACTIVE", message: "not the holder" } },
      { delayMs: 300 },
    );
    let started;
    const sendStarted = new Promise((resolveStarted) => {
      started = resolveStarted;
    });
    const fake = fakePool({
      behavior: async ({ handle }) => {
        started();
        return await new Promise((release) => {
          handle.release = release;
        });
      },
    });
    const pool = createSessionPool({
      opts: optsFor(f, { cardHeartbeatMs: 20 }),
      kindPool: fake,
    });
    t.after(() => pool.stop());
    await pool.start();
    enqueueCard(join(f.dir), card(f, "T-1", f.app));
    const running = pool.tick();
    await sendStarted;
    assert.equal(
      await waitFor(() => heartbeatCalls(calls()).length >= 1),
      true,
      "the pulse call is in flight",
    );

    assert.equal(interruptFor(f, "T-1").ok, true);
    const drained = await pool.drainInterrupts();
    assert.equal(drained.interrupted, 1, "the marker's abort owns the exit");
    await running;
    // Let the in-flight refusal resolve after the entry is gone.
    await waitMs(400);

    // `calls` is this fixture's recorder; the same CLI channel also carries the
    // board-session writes, so count only the heartbeats this test is about.
    assert.equal(
      heartbeatCalls(calls()).length,
      1,
      "one refusal stops the pulse; it is not retried on a timer",
    );

    assert.equal(
      fake.opened[0].interruptCalls,
      1,
      "the late refusal finds no live entry and interrupts nothing",
    );
    assert.equal(rowOf(f, "T-1").status, "interrupted");
    assert.equal(heartbeatCalls(calls()).length, 1);
    await pool.stop();
  });
});

/**
 * TP-0125 — a card that leaves its claim cycle has no executor. The pool's 1 s
 * drain is the consumer; the subscriber, the workflow pass and the pulse are
 * the writers. These cases pin the pool half: the turn really stops, the row is
 * terminal without spending a counter, the durable session and transcript are
 * gone, and the next claim opens fresh.
 */
describe("a claim-cycle exit stops the turn (TP-0125)", () => {
  it("interrupts the live turn, spends no counter, and forgets the session", async (t) => {
    const f = fixture(t);
    let started;
    const sendStarted = new Promise((resolve) => {
      started = resolve;
    });
    const fake = fakePool({
      behavior: async ({ handle }) => {
        started();
        return await new Promise((release) => {
          handle.release = release;
        });
      },
    });
    const pool = createSessionPool({ opts: optsFor(f), kindPool: fake });
    t.after(() => pool.stop());
    await pool.start();

    enqueueCard(join(f.dir), card(f, "T-1", f.app));
    const running = pool.tick();
    await sendStarted;

    const key = workerKey("T-1", 1);
    assert.equal(existsSync(transcriptFile(f.dir, key)), true, "a dispatch records its transcript");
    assert.notEqual(readWorkerSessions(f.dir).workers[key], undefined, "and its session record");

    assert.equal(interruptFor(f, "T-1").ok, true);
    const drain = await pool.drainInterrupts();
    await running;

    const row = rowOf(f, "T-1");
    assert.equal(row.status, "interrupted");
    assert.equal(row.attempts, 0, "an interruption is not a delivery attempt");
    assert.equal(row.recoveries, 0, "nor a crash recovery");
    assert.equal(fake.opened[0].interruptCalls, 1, "the adapter's interrupt is the only lever");
    assert.equal(drain.interrupted >= 1, true);
    assert.equal(readWorkerSessions(f.dir).workers[key], undefined, "the next claim is fresh");
    assert.equal(existsSync(transcriptFile(f.dir, key)), false, "and the replay transcript is gone");

    // The board row is terminal, so the settlement pass did not overwrite it.
    assert.equal(pool.ledger.subagents.filter((entry) => entry.status === "interrupted").length, 1);
    await pool.stop();
  });

  it("keeps the interrupted turn's reading and names it interrupted, never failed", async (t) => {
    const f = fixture(t);
    const calls = recordCli(f);
    const logs = [];
    let started;
    const sendStarted = new Promise((resolve) => {
      started = resolve;
    });
    const fake = fakePool({
      behavior: async ({ handle }) => {
        // The runtime reports the conversation's real cumulative reading, then
        // the card's claim-cycle exit stops the turn; the CLI still writes a
        // terminal error result carrying that same reading.
        fake.onEvent?.({
          type: "usage",
          sessionId: handle.sessionId,
          models: ["deepseek-flash"],
          tokens: { input: 20_605, output: 118, cacheRead: 0, cacheWrite: 0 },
          costUsd: 0.1059,
          cumulative: true,
          tokenSource: "runtime-report",
          runtimeVersion: "2.1.292",
        });
        started();
        return await new Promise((release) => {
          handle.release = () => release({ ok: false, error: "error_during_execution" });
        });
      },
    });
    const pool = createSessionPool({
      opts: optsFor(f),
      kindPool: fake,
      log: (line, meta) => logs.push({ line, meta }),
    });
    t.after(() => pool.stop());
    await pool.start();
    enqueueCard(join(f.dir), card(f, "T-1", f.app));
    const running = pool.tick();
    await sendStarted;

    assert.equal(interruptFor(f, "T-1").ok, true);
    const drain = await pool.drainInterrupts();
    await running;

    assert.equal(drain.interrupted, 1);
    assert.equal(rowOf(f, "T-1").status, "interrupted");
    assert.equal(rowOf(f, "T-1").attempts, 0, "an interruption never spends an attempt");

    const close = calls().find(
      (argv) => argv.includes("session") && argv.includes("close") && argv.includes("worker"),
    );
    assert.ok(close, `the interrupt's close carries the reading; calls: ${JSON.stringify(calls())}`);
    const value = (flag) => close[close.indexOf(flag) + 1];
    assert.equal(value("--tokens-input"), "20605");
    assert.equal(value("--tokens-output"), "118");
    assert.equal(value("--tokens-cache-read"), "0", "a real zero is a reading, not a blank");
    assert.equal(value("--tokens-cache-write"), "0");
    assert.equal(value("--cost-usd"), "0.1059");
    assert.equal(value("--token-source"), "runtime-report");
    assert.equal(value("--runtime-version"), "2.1.292");

    // TP-0611 — the analytics ride the same close's meta, and the interrupt is
    // the one branch that names `interrupted` (the row's status stays `closed`).
    const metaOf = (key) => close.find((arg) => arg.startsWith(`${key}=`))?.split("=")[1];
    assert.equal(metaOf("outcome"), "interrupted", "the exit's story is the close's outcome");
    assert.equal(metaOf("role"), "alice", "the roster role that ran the turn");
    assert.equal(metaOf("tokens_in"), "20605");
    assert.equal(metaOf("tokens_out"), "118");
    assert.equal(metaOf("tokens_cached"), "0", "cache-read + cache-write, both zero here");
    assert.equal(metaOf("cost_usd"), "0.1059", "claude's own figure rides");
    assert.match(metaOf("duration_ms"), /^\d+$/, "the turn's own wall clock lands before the close");

    const turn = logs.find((entry) => entry.meta?.event === "card_turn");
    assert.ok(turn, `one card_turn line per turn: ${JSON.stringify(logs)}`);
    assert.equal(turn.meta.outcome, "interrupted", "an exit is not a failed turn");
    assert.equal(turn.meta.level, "info", "a claim-cycle exit is expected, not a warning");
    assert.equal("error" in turn.meta, false, "the adapter's error text is not the exit's story");
    assert.equal(turn.line.includes("error_during_execution"), false);

    const ledgerStatuses = pool.ledger.subagents.map((entry) => entry.status);
    assert.deepEqual(ledgerStatuses, ["interrupted"], "the ledger records the exit, not a failure");
    await pool.stop();
  });

  it("interrupts a pending handoff before it is ever sent", async (t) => {
    const f = fixture(t);
    const fake = fakePool();
    const pool = createSessionPool({ opts: optsFor(f), kindPool: fake });
    t.after(() => pool.stop());
    await pool.start();

    enqueueCard(join(f.dir), card(f, "T-1", f.app));
    assert.equal(interruptFor(f, "T-1", { from: "in_progress", to: "backlog" }).ok, true);
    const drain = await pool.drainInterrupts();
    assert.equal(drain.pending, 1);
    assert.equal(rowOf(f, "T-1").status, "interrupted");
    assert.equal(fake.opened.length, 0, "no opener, no prompt");
    await pool.stop();
  });

  it("finalizes a processing row whose owner is gone, even with no live entry", async (t) => {
    const f = fixture(t);
    const fake = fakePool();
    const pool = createSessionPool({ opts: optsFor(f), kindPool: fake });
    t.after(() => pool.stop());
    await pool.start();

    const key = workerKey("T-1", 1);
    enqueueCard(join(f.dir), { ...card(f, "T-1", f.app), worker_key: key });
    const [row] = claimCards(join(f.dir), {
      claimedBy: "/work/app",
      pid: 999_999,
      limit: 1,
    }).cards;
    // A durable record and transcript left by a pool that died mid-turn.
    mkdirSync(join(f.dir, "worker-transcripts"), { recursive: true });
    writeFileSync(
      join(f.dir, "sessions.state.json"),
      JSON.stringify({
        version: 1,
        projects: { [key]: { status: "running", sessionId: "sid-dead", queueId: row.id } },
      }),
    );
    writeFileSync(transcriptFile(f.dir, key), JSON.stringify({ version: 1, turns: [] }));

    assert.equal(interruptFor(f, "T-1").ok, true);
    const drain = await pool.drainInterrupts();
    assert.equal(drain.interrupted, 1);
    assert.equal(rowOf(f, "T-1").status, "interrupted");
    assert.equal(readWorkerSessions(f.dir).workers[key], undefined);
    assert.equal(existsSync(transcriptFile(f.dir, key)), false);
    assert.equal(fake.opened.length, 0);
    await pool.stop();
  });

  it("the next claim of the same card and round opens fresh (no resume)", async (t) => {
    const f = fixture(t);
    let started;
    const sendStarted = new Promise((resolve) => {
      started = resolve;
    });
    let releaseFirst = true;
    const fake = fakePool({
      behavior: async ({ handle }) => {
        if (releaseFirst) {
          releaseFirst = false;
          started();
          return await new Promise((release) => {
            handle.release = release;
          });
        }
        return {};
      },
    });
    const pool = createSessionPool({ opts: optsFor(f), kindPool: fake });
    t.after(() => pool.stop());
    await pool.start();

    enqueueCard(join(f.dir), card(f, "T-1", f.app));
    const running = pool.tick();
    await sendStarted;
    assert.equal(interruptFor(f, "T-1").ok, true);
    await pool.drainInterrupts();
    await running;

    // A new handoff for the same (card, round): the terminal row is history,
    // so this is a second pending row with the same deterministic id.
    enqueueCard(join(f.dir), card(f, "T-1", f.app));
    await pool.tick();

    assert.equal(fake.opened.length, 2, "a second session is opened for the new attempt");
    assert.equal(fake.opened[1].resumeId, null, "no native session is resumed");
    assert.match(fake.opened[1].prompts[0], /^work T-1/, "and the first turn is a dispatch, not a resume");
    assert.equal(rowOf(f, "T-1").status, "done");
    await pool.stop();
  });

  it("does not kill a handoff enqueued after the move", async (t) => {
    const f = fixture(t);
    const fake = fakePool();
    const pool = createSessionPool({ opts: optsFor(f), kindPool: fake });
    t.after(() => pool.stop());
    await pool.start();

    const requestedAt = new Date(Date.now() + 1000).toISOString();
    assert.equal(
      requestInterrupt(f.dir, {
        card: "T-1",
        from: "in_progress",
        to: "canceled",
        requestedBy: "test",
        requestedAt,
      }).ok,
      true,
    );
    // Reopen/redispatch: the new handoff lands *after* the marker's timestamp.
    enqueueCard(join(f.dir), {
      ...card(f, "T-1", f.app),
      round: 2,
      enqueuedAt: new Date(Date.parse(requestedAt) + 1000).toISOString(),
    });
    const drain = await pool.drainInterrupts();
    assert.equal(drain.interrupted, 0);
    assert.equal(
      readCards(f.dir).value.cards.find((entry) => entry.card === "T-1").status,
      "pending",
      "a new attempt is never killed by an older tombstone",
    );
    await pool.stop();
  });

  /**
   * The settle's own board re-read is an await: a marker can land after the
   * turn has already failed but before the settle spends its counter. These
   * cases drive exactly that window — `revalidateCard` writes the marker and
   * drains it while the settlement is mid-flight.
   */
  for (const [label, error] of [
    ["failure", "turn failed"],
    ["clean exit", "claude exited (code=0, signal=null)"],
  ]) {
    it(`a marker that lands during the ${label} settle spends no counter`, async (t) => {
      const f = fixture(t);
      let pool;
      let markerWritten = false;
      let drainedDuringSettle = false;
      const fake = fakePool({ behavior: async () => ({ ok: false, error }) });
      pool = createSessionPool({
        opts: optsFor(f),
        kindPool: fake,
        revalidateCard: async () => {
          markerWritten = interruptFor(f, "T-1").ok === true;
          const drained = await pool.drainInterrupts();
          drainedDuringSettle = drained.interrupted >= 1;
          return { ok: true, status: "in_progress" };
        },
      });
      t.after(() => pool.stop());
      await pool.start();
      enqueueCard(join(f.dir), card(f, "T-1", f.app));
      await pool.tick();

      assert.equal(markerWritten, true, `${label}: the marker lands during the settle`);
      assert.equal(drainedDuringSettle, true, `${label}: the drain consumes it`);
      const row = rowOf(f, "T-1");
      assert.equal(row.status, "interrupted", `${label}: the exit outranks the settle`);
      assert.equal(row.attempts, 0, `${label}: no attempt is spent`);
      assert.equal(row.recoveries, 0, `${label}: no recovery is spent`);
      assert.equal(fake.opened[0].interruptCalls, 1, `${label}: the adapter is interrupted`);
      await pool.stop();
    });
  }

  /**
   * The stronger settle case: the drain that runs mid-settle sets the token but
   * cannot finalize the row (its queue write fails), so the row is still
   * `processing` when the settle resumes. The settle's own re-check is the only
   * thing that can keep the attempt; without it `requeueCards` would spend one.
   */
  it("a marker the drain cannot finalize still spends no counter at settle", async (t) => {
    const f = fixture(t);
    const queuePath = join(f.dir, QUEUE_FILES.cards);
    let handle = null;
    let rowAtSettle = null;
    let drain = null;
    let pool;
    const fake = fakePool({
      behavior: async ({ handle: opened }) => {
        handle = opened;
        return { ok: false, error: "turn failed" };
      },
    });
    pool = createSessionPool({
      opts: optsFor(f),
      kindPool: fake,
      revalidateCard: async () => {
        assert.ok(handle !== null, "the turn opened before the settle");
        const saved = readFileSync(queuePath, "utf8");
        // `abortEntry` marks the token before it writes the terminal row; a
        // queue write that cannot land leaves it set with the row in flight.
        const interrupt = handle.interrupt.bind(handle);
        handle.interrupt = async () => {
          writeFileSync(queuePath, "{ not a queue");
          return interrupt();
        };
        const marker = interruptFor(f, "T-1");
        assert.equal(marker.ok, true, `the marker was written (${JSON.stringify(marker)})`);
        assert.equal(
          readInterruptRequestIndex(f.dir).files.length,
          1,
          "the marker is on disk before the drain",
        );
        drain = await pool.drainInterrupts();
        writeFileSync(queuePath, saved);
        rowAtSettle = readCards(f.dir).value.cards.find((entry) => entry.card === "T-1");
        return { ok: true, status: "in_progress" };
      },
    });
    t.after(() => pool.stop());
    await pool.start();
    enqueueCard(join(f.dir), card(f, "T-1", f.app));
    await pool.tick();

    assert.equal(
      drain?.skipped,
      1,
      `the drain kept the marker: it could not finalize the row (${JSON.stringify(drain)})`,
    );
    assert.equal(rowAtSettle?.status, "processing", "the failed write left the row in flight");
    const row = rowOf(f, "T-1");
    assert.equal(row.status, "interrupted", "the settle exits the row the drain could not");
    assert.equal(row.attempts, 0, "no attempt is spent");
    assert.equal(row.recoveries, 0, "no recovery is spent");
    assert.equal(handle.interruptCalls, 1, "the adapter was interrupted exactly once");
    await pool.stop();
  });

  it("startup drains markers before reattach can resume them", async (t) => {
    const f = fixture(t);
    const home = join(f.dir, "home");
    for (const name of ["meerkat-cli", "director"]) {
      const dir = join(home, ".claude", "skills", name);
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, "SKILL.md"), `---\nname: ${name}\n---\n`);
    }
    // A board read that keeps every card workable: reattach's own re-check.
    writeFileSync(
      join(f.dir, "cli.mjs"),
      'process.stdout.write(JSON.stringify({ ok: true, data: { task: { status: "in_progress" } } }));',
    );
    const key = workerKey("T-1", 1);
    const otherKey = workerKey("T-2", 1);
    enqueueCard(join(f.dir), { ...card(f, "T-1", f.app), worker_key: key });
    enqueueCard(join(f.dir), { ...card(f, "T-2", f.app), worker_key: otherKey });
    const claimed = claimCards(join(f.dir), {
      claimedBy: "/work/app",
      pid: 999_999,
      // A dead owner: the drain finalizes T-1 here rather than leaving it to
      // another live pool.
      limit: 2,
    }).cards;
    const row = claimed.find((entry) => entry.card === "T-1");
    const otherRow = claimed.find((entry) => entry.card === "T-2");
    assert.notEqual(row, undefined);
    assert.notEqual(otherRow, undefined);
    // Durable records left by the pool that died mid-turn; T-1 also keeps its
    // transcript. T-2 is the unmarked row whose resume makes reattach visible.
    writeFileSync(
      join(f.dir, "sessions.state.json"),
      JSON.stringify({
        version: 1,
        projects: {
          [key]: { status: "running", sessionId: "sid-old", queueId: row.id },
          [otherKey]: { status: "running", sessionId: "sid-other", queueId: otherRow.id },
        },
      }),
    );
    mkdirSync(join(f.dir, "worker-transcripts"), { recursive: true });
    writeFileSync(transcriptFile(f.dir, key), JSON.stringify({ version: 1, turns: [] }));
    assert.equal(interruptFor(f, "T-1").ok, true);

    const lines = [];
    const controller = new AbortController();
    t.after(() => controller.abort());
    const fake = fakePool();
    const running = runSession(
      { ...optsFor(f), home, actorKind: "claude", sessionPollMs: 10_000 },
      {
        log: (line, meta) => lines.push({ line, meta }),
        kindPool: fake,
        signal: controller.signal,
      },
    );
    const settled = await waitFor(
      () =>
        lines.some((entry) => entry.meta?.event === "turn_interrupted") &&
        lines.some((entry) => /recovered .* worker session/.test(entry.line)),
    );
    assert.equal(settled, true, lines.map((entry) => entry.line).join("\n"));

    const interruptAt = lines.findIndex((entry) => entry.meta?.event === "turn_interrupted");
    const reattachAt = lines.findIndex((entry) => /recovered .* worker session/.test(entry.line));
    assert.ok(interruptAt >= 0, "the startup drain recorded the interruption");
    assert.ok(reattachAt >= 0, "the reattach pass ran");
    assert.ok(interruptAt < reattachAt, "drain runs before reattach");

    assert.equal(rowOf(f, "T-1").status, "interrupted");
    assert.equal(readWorkerSessions(f.dir).workers[key], undefined, "the session is forgotten");
    assert.equal(existsSync(transcriptFile(f.dir, key)), false, "and the transcript is gone");
    assert.equal(rowOf(f, "T-2").status, "pending", "reattach resumed the unmarked row");
    assert.equal(fake.opened.length, 0, "the startup pass opens no conversation");

    controller.abort();
    assert.equal(await running, 0);
  });

  it("reattach does not resume a row an interrupt marker names", async (t) => {
    const f = fixture(t);
    const fake = fakePool();
    const pool = createSessionPool({ opts: optsFor(f), kindPool: fake });
    t.after(() => pool.stop());
    await pool.start();

    const key = workerKey("T-1", 1);
    enqueueCard(join(f.dir), { ...card(f, "T-1", f.app), worker_key: key });
    const [row] = claimCards(join(f.dir), {
      claimedBy: "/work/app",
      pid: process.pid,
      limit: 1,
    }).cards;
    writeFileSync(
      join(f.dir, "sessions.state.json"),
      JSON.stringify({
        version: 1,
        projects: { [key]: { status: "running", sessionId: "sid-old", queueId: row.id } },
      }),
    );
    assert.equal(interruptFor(f, "T-1").ok, true);
    await pool.reattachOnStart();
    assert.equal(
      readCards(f.dir).value.cards.find((entry) => entry.id === row.id).status,
      "processing",
      "the drain owns the row; reattach leaves it alone",
    );
    await pool.stop();
  });
});

describe("planner and turns are decoupled (TP-0275)", () => {
  /** The pool's published state, read the way a second process reads it. */
  const stateOf = (f) => JSON.parse(readFileSync(join(f.dir, "sessions.state.json"), "utf8"));

  it("dispatches a new row on the next pass while another card's turn is in flight", async (t) => {
    const f = fixture(t);
    const started = [];
    let releaseFirst;
    const fake = fakePool({
      behavior: async ({ handle }) => {
        started.push(handle);
        if (started.length === 1) {
          await new Promise((resolve) => {
            releaseFirst = resolve;
          });
        }
        return {};
      },
    });
    const pool = createSessionPool({ opts: optsFor(f), log: () => {}, kindPool: fake });
    t.after(() => pool.stop({ drainMs: 0 }));
    await pool.start();

    enqueueCard(join(f.dir), card(f, "T-1", f.app));
    const first = await pool.tick({ dispatchOnly: true });
    assert.equal(first.cards.scheduled, 1);
    assert.equal(started.length, 1, "the first turn is in flight");

    enqueueCard(join(f.dir), card(f, "T-2", f.api));
    await pool.tick({ dispatchOnly: true });
    assert.equal(
      started.length,
      2,
      "the second card opened while the first card's turn still ran",
    );

    releaseFirst();
    assert.equal(
      await waitFor(() => readCards(f.dir).value.cards.every((row) => row.status === "done")),
      true,
      "both turns settle",
    );
  });

  it("settles a fast card and opens a third before the slow card's turn ends", async (t) => {
    const f = fixture(t);
    const started = [];
    let releaseSlow;
    const fake = fakePool({
      behavior: async ({ handle }) => {
        started.push(handle);
        if (handle.cwd === f.app) {
          await new Promise((resolve) => {
            releaseSlow = resolve;
          });
        }
        return {};
      },
    });
    const pool = createSessionPool({ opts: optsFor(f), log: () => {}, kindPool: fake });
    t.after(() => pool.stop({ drainMs: 0 }));
    await pool.start();

    enqueueCard(join(f.dir), card(f, "T-slow", f.app));
    enqueueCard(join(f.dir), card(f, "T-fast", f.api));
    await pool.tick({ dispatchOnly: true });
    assert.equal(started.length, 2, "both cards of the wave opened");

    assert.equal(
      await waitFor(() => rowOf(f, "T-fast")?.status === "done"),
      true,
      "the fast turn settled on its own, not behind the slow one",
    );

    enqueueCard(join(f.dir), card(f, "T-3", f.api));
    await pool.tick({ dispatchOnly: true });
    assert.equal(
      started.length,
      3,
      "a third card opens while the slow turn is still running (no batch allSettled)",
    );

    releaseSlow();
    assert.equal(
      await waitFor(() => readCards(f.dir).value.cards.every((row) => row.status === "done")),
      true,
      "the slow turn still settles",
    );
  });

  it("keeps an r2 row pending while the same card's r1 turn is in flight", async (t) => {
    const f = fixture(t);
    let releaseFirst;
    const fake = fakePool({
      behavior: async () => {
        await new Promise((resolve) => {
          releaseFirst = resolve;
        });
        return {};
      },
    });
    const pool = createSessionPool({ opts: optsFor(f), log: () => {}, kindPool: fake });
    t.after(() => pool.stop({ drainMs: 0 }));
    await pool.start();

    enqueueCard(join(f.dir), {
      ...card(f, "T-1", f.app),
      round: 1,
      worker_key: workerKey("T-1", 1),
    });
    await pool.tick({ dispatchOnly: true });
    assert.equal(fake.opened.length, 1, "r1 opened one session");

    // The next round's handoff arrives while r1 still runs.
    const file = join(f.dir, "cards.queue.json");
    const value = JSON.parse(readFileSync(file, "utf8"));
    const r1 = value.cards.find((row) => row.card === "T-1" && row.round === 1);
    value.cards.push({
      ...r1,
      id: "T-1-r2",
      round: 2,
      worker_key: workerKey("T-1", 2),
      status: "pending",
      claimedAt: null,
      claimedBy: null,
      claimedByPid: null,
      enqueuedAt: new Date().toISOString(),
    });
    writeFileSync(file, JSON.stringify(value));

    await pool.tick({ dispatchOnly: true });
    assert.equal(fake.opened.length, 1, "the in-flight card is not opened twice");
    const r2 = readCards(f.dir).value.cards.find((row) => row.id === "T-1-r2");
    assert.equal(r2.status, "pending", "the same card's next round waits");

    releaseFirst();
    assert.equal(
      await waitFor(
        () => readCards(f.dir).value.cards.find((row) => row.id === "T-1-worker")?.status === "done",
      ),
      true,
      "the r1 turn still settles normally",
    );
  });

  it("runs two long turns with no in-flight marker and settles both", async (t) => {
    const f = fixture(t);
    let releaseAll;
    const gate = new Promise((resolve) => {
      releaseAll = resolve;
    });
    const fake = fakePool({
      behavior: async () => {
        await gate;
        return {};
      },
    });
    const pool = createSessionPool({ opts: optsFor(f), log: () => {}, kindPool: fake });
    t.after(() => pool.stop({ drainMs: 0 }));
    await pool.start();

    enqueueCard(join(f.dir), card(f, "T-1", f.app));
    await pool.tick({ dispatchOnly: true });
    assert.equal(
      "tickStartedAt" in stateOf(f),
      false,
      "an in-flight turn is not a lifecycle fact the pool publishes",
    );

    enqueueCard(join(f.dir), card(f, "T-2", f.api));
    await pool.tick({ dispatchOnly: true });

    releaseAll();
    assert.equal(
      await waitFor(() =>
        [rowOf(f, "T-1"), rowOf(f, "T-2")].every((row) => row.status === "done"),
      ),
      true,
      "both turns settle despite never having a wall-clock bound",
    );
  });

  it("releases every planned card when a later claim cannot be revalidated", async (t) => {
    const f = fixture(t);
    let failOnce = true;
    const fake = fakePool({ behavior: async () => ({}) });
    const pool = createSessionPool({
      opts: optsFor(f),
      log: () => {},
      kindPool: fake,
      revalidateCard: ({ card: ref }) => {
        if (ref === "T-2" && failOnce) {
          failOnce = false;
          throw new Error("board read failed");
        }
        return { ok: true, status: "in_progress", error: null };
      },
    });
    t.after(() => pool.stop({ drainMs: 0 }));
    await pool.start();

    enqueueCard(join(f.dir), { ...card(f, "T-1", f.app), attempts: 1 });
    enqueueCard(join(f.dir), { ...card(f, "T-2", f.api), attempts: 1 });
    await assert.rejects(pool.tick({ dispatchOnly: true }), /board read failed/);

    // The pass failed after both claims and before either send. Nothing is in
    // flight, so no card may stay registered.
    assert.equal(
      "tickStartedAt" in stateOf(f),
      false,
      "a failed plan publishes no in-flight marker",
    );

    const ids = readCards(f.dir).value.cards.map((row) => row.id);
    requeueCards(f.dir, ids);
    await pool.tick({ dispatchOnly: true });
    assert.equal(
      await waitFor(() => readCards(f.dir).value.cards.every((row) => row.status === "done")),
      true,
      "both cards dispatch on the next pass (the registry released them)",
    );
  });

  it("lets an in-flight turn settle inside the stop drain", async (t) => {
    const f = fixture(t);
    let releaseTurn = null;
    const fake = fakePool({
      behavior: async () => {
        await new Promise((resolveTurn) => {
          releaseTurn = resolveTurn;
        });
        return {};
      },
    });
    const logs = [];
    const pool = createSessionPool({
      opts: optsFor(f),
      log: (line, meta) => logs.push({ line, meta }),
      kindPool: fake,
    });
    t.after(() => pool.stop({ drainMs: 0 }));
    await pool.start();

    enqueueCard(join(f.dir), card(f, "T-1", f.app));
    await pool.tick({ dispatchOnly: true });
    assert.equal(
      await waitFor(() => typeof releaseTurn === "function"),
      true,
      "the turn started",
    );

    // The drain runs before the adapter pool closes: a turn that finishes
    // inside the window settles normally and is never killed into a failure.
    const stopping = pool.stop({ drainMs: 1000 });
    setTimeout(releaseTurn, 20);
    await stopping;
    assert.equal(rowOf(f, "T-1")?.status, "done", "the turn settled during the drain");
    assert.equal(
      logs.some((entry) => entry.meta?.event === "stop_drain_timeout"),
      false,
      "a turn inside the drain is not abandoned",
    );
  });
});

describe("session pool — the host CPU gate", () => {
  it("claims nothing and opens nothing at or above the threshold, then resumes", async (t) => {
    const f = fixture(t);
    const lines = [];
    let usage = 92;
    const fake = fakePool({ behavior: () => ({}) });
    const pool = createSessionPool({
      opts: optsFor(f, { cpuSampler: { sample: () => usage } }),
      log: (line) => lines.push(line),
      kindPool: fake,
    });
    t.after(() => pool.stop());
    await pool.start();
    enqueueCard(join(f.dir), card(f, "T-1", f.app));

    await pool.tick();
    assert.equal(fake.opened.length, 0, "no session is opened while the machine is saturated");
    const held = rowOf(f, "T-1");
    assert.equal(held.status, "pending", "the row waits, it is not failed");
    assert.equal(Number(held.attempts ?? 0), 0, "a pause is not an attempt");
    assert.equal(Number(held.recoveries ?? 0), 0, "a pause is not a recovery");
    assert.ok(
      lines.some((line) => line.includes("cpu gate paused") && line.includes("usage 92%")),
      "the pause is visible in the log",
    );

    usage = 40;
    await pool.tick();
    assert.equal(
      fake.opened.filter((handle) => handle.role === "worker").length,
      1,
      "the next pass below the threshold dispatches",
    );
    assert.equal(rowOf(f, "T-1").status, "done");
    assert.ok(
      lines.some((line) => line.includes("cpu gate resumed") && line.includes("paused_ms")),
      "the resume reports how long the gate held",
    );
    await pool.stop();
  });

  it("lets an in-flight turn settle while paused, and holds the next row until it clears", async (t) => {
    const f = fixture(t);
    let usage = 10;
    let releaseFirst = null;
    let sends = 0;
    const fake = fakePool({
      behavior: async () => {
        sends += 1;
        if (sends === 1) {
          await new Promise((resolveTurn) => {
            releaseFirst = resolveTurn;
          });
        }
        return {};
      },
    });
    const pool = createSessionPool({
      opts: optsFor(f, { cpuSampler: { sample: () => usage } }),
      kindPool: fake,
    });
    t.after(() => pool.stop());
    await pool.start();

    enqueueCard(join(f.dir), card(f, "T-1", f.app));
    await pool.tick({ dispatchOnly: true });
    assert.equal(await waitFor(() => typeof releaseFirst === "function"), true, "the turn started");

    // The machine saturates mid-turn. The turn itself is never interrupted.
    usage = 95;
    enqueueCard(join(f.dir), card(f, "T-2", f.api));
    await pool.tick({ dispatchOnly: true });
    assert.equal(rowOf(f, "T-2").status, "pending", "the new row is held by the gate");
    assert.equal(
      fake.opened.filter((handle) => handle.role === "worker").length,
      1,
      "no second worker session opens while paused",
    );

    releaseFirst();
    assert.equal(await waitFor(() => rowOf(f, "T-1")?.status === "done"), true, "the in-flight turn settled");

    usage = 20;
    await pool.tick({ dispatchOnly: true });
    assert.equal(await waitFor(() => rowOf(f, "T-2")?.status === "done"), true, "the held row resumes");
    await pool.stop();
  });

  it("still recovers a dead stale claim while paused, without dispatching it", async (t) => {
    const f = fixture(t);
    let usage = 95;
    const fake = fakePool({ behavior: () => ({}) });
    const pool = createSessionPool({
      opts: optsFor(f, { cpuSampler: { sample: () => usage } }),
      kindPool: fake,
    });
    t.after(() => pool.stop());
    await pool.start();
    enqueueCard(join(f.dir), card(f, "T-1", f.app));

    // A processing row whose claimant is gone and whose claim is older than
    // 2×turn: the recovery path must still run while the gate holds.
    const file = join(f.dir, "cards.queue.json");
    const value = JSON.parse(readFileSync(file, "utf8"));
    const row = value.cards.find((entry) => entry.card === "T-1");
    row.status = "processing";
    row.claimedByPid = 999_999;
    row.claimedAt = new Date(Date.now() - 3 * 60 * 60 * 1000).toISOString();
    writeFileSync(file, JSON.stringify(value), "utf8");

    await pool.tick();
    const recovered = rowOf(f, "T-1");
    assert.equal(recovered.status, "pending", "the dead claim is recovered, not dispatched");
    assert.equal(Number(recovered.attempts ?? 0), 1, "recovery consumed its own counter");
    assert.equal(fake.opened.length, 0, "recovery does not open a session while paused");
    await pool.stop();
  });

  it("routes no question turn while paused", async (t) => {
    const f = fixture(t);
    let usage = 93;
    const fake = fakePool();
    const pool = createSessionPool({
      opts: optsFor(f, { cpuSampler: { sample: () => usage } }),
      kindPool: fake,
    });
    t.after(() => pool.stop());
    await pool.start();
    enqueueCard(join(f.dir), {
      id: "question:T-1:q-1",
      queue_kind: "question",
      role: "question",
      card: "T-1",
      project: "P",
      agent: "alice",
      target_dir: f.app,
      question_id: "q-1",
      question: "Which option?",
    });

    await pool.routeQuestionsNow();
    assert.equal(
      fake.opened.filter((handle) => handle.role === "director").length,
      0,
      "no director session opens while paused",
    );
    const held = readCards(f.dir).value.cards.find((entry) => entry.id === "question:T-1:q-1");
    assert.equal(held.status, "pending");
    assert.equal(Number(held.attempts ?? 0), 0, "the question row keeps its attempt counter");

    usage = 20;
    await pool.routeQuestionsNow();
    assert.ok(
      fake.opened.some((handle) => handle.role === "director"),
      "the question routes on the first pass below the threshold",
    );
    assert.equal(
      readCards(f.dir).value.cards.find((entry) => entry.id === "question:T-1:q-1").status,
      "done",
    );
    await pool.stop();
  });

  it("treats an unknown reading as open and never blocks the board", async (t) => {
    const f = fixture(t);
    const fake = fakePool({ behavior: () => ({}) });
    const pool = createSessionPool({
      opts: optsFor(f, { cpuSampler: { sample: () => null } }),
      kindPool: fake,
    });
    t.after(() => pool.stop());
    await pool.start();
    enqueueCard(join(f.dir), card(f, "T-1", f.app));
    await pool.tick();
    assert.equal(fake.opened.filter((handle) => handle.role === "worker").length, 1);
    assert.equal(rowOf(f, "T-1").status, "done");
    await pool.stop();
  });
});

describe("dead rows are recovered at once (TP-0277)", () => {
  // Outside the platform's pid range: every real `isAlive` says "gone".
  const DEAD_PID = 999_999;

  /** Enqueue one row and leave it `processing`, claimed by `pid`. */
  function claimedRow(f, ref, { pid = DEAD_PID, extra = {} } = {}) {
    enqueueCard(join(f.dir), {
      ...card(f, ref, f.app),
      round: 1,
      worker_key: workerKey(ref, 1),
      ...extra,
    });
    const row = readCards(join(f.dir)).value.cards.find(
      (entry) => entry.card === ref && entry.status === "pending",
    );
    assert.notEqual(row, undefined, `${ref} was not enqueued`);
    claimCards(join(f.dir), { claimedBy: f.app, pid, ids: [row.id], limit: 1 });
    return rowOf(f, ref);
  }

  /** Replace the durable session records the pool keeps beside the queue. */
  function writeRecords(f, projects) {
    writeFileSync(
      join(f.dir, "sessions.state.json"),
      JSON.stringify({ version: 3, projects }),
    );
  }

  /** A real, living process whose only job is to hold a pid. */
  async function sleeper(t) {
    const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000);"], {
      stdio: "ignore",
    });
    await new Promise((resolveStarted) => child.once("spawn", resolveStarted));
    t.after(() => {
      try {
        child.kill("SIGKILL");
      } catch {
        /* already gone */
      }
    });
    return child;
  }

  it("returns a no-record row to pending in one scan, spending a delivery attempt", async (t) => {
    const f = fixture(t);
    const pool = createSessionPool({ opts: optsFor(f), kindPool: fakePool() });
    t.after(() => pool.stop());
    await pool.start();
    claimedRow(f, "T-1");

    const result = pool.recoverDeadRowsNow();

    assert.equal(result.requeued, 1);
    assert.equal(result.resumed, 0);
    assert.equal(result.reowned, 0);
    assert.equal(rowOf(f, "T-1").status, "pending");
    assert.equal(rowOf(f, "T-1").attempts, 1, "requeue is a delivery attempt");
    assert.equal(rowOf(f, "T-1").recoveries, 0);
  });

  it("never touches a row whose turn is in flight", async (t) => {
    const f = fixture(t);
    let release;
    const fake = fakePool({
      behavior: async () => {
        await new Promise((resolveTurn) => {
          release = resolveTurn;
        });
        return {};
      },
    });
    const pool = createSessionPool({ opts: optsFor(f), kindPool: fake });
    t.after(() => pool.stop());
    await pool.start();
    enqueueCard(join(f.dir), card(f, "T-1", f.app));
    await pool.tick({ dispatchOnly: true });
    assert.equal(readCards(f.dir).value.cards[0].status, "processing");
    assert.equal(fake.opened.length, 1, "the turn is in flight");

    const result = pool.recoverDeadRowsNow();

    assert.equal(result.scanned, 0, "the in-flight row and its busy key are skipped");
    assert.equal(result.requeued, 0);
    assert.equal(rowOf(f, "T-1").status, "processing");

    release();
    assert.equal(await waitFor(() => rowOf(f, "T-1")?.status === "done"), true);
  });

  it("re-owns a row whose recorded worker is alive, never resuming it", async (t) => {
    const f = fixture(t);
    const pool = createSessionPool({ opts: optsFor(f), kindPool: fakePool() });
    t.after(() => pool.stop());
    await pool.start();
    claimedRow(f, "T-1");
    writeRecords(f, {
      [workerKey("T-1", 1)]: {
        kind: "worker-session",
        card: "T-1",
        round: 1,
        pid: process.pid,
        status: "running",
      },
    });

    const result = pool.recoverDeadRowsNow();

    assert.equal(result.reowned, 1);
    assert.equal(result.resumed, 0);
    assert.equal(rowOf(f, "T-1").status, "processing", "a live turn is never preempted");
    assert.equal(rowOf(f, "T-1").claimedByPid, process.pid, "the claim moves to this pool");
    assert.equal(rowOf(f, "T-1").recoveries, 0);
  });

  it("resumes a row whose recorded worker is dead, without spending an attempt", async (t) => {
    const f = fixture(t);
    const pool = createSessionPool({ opts: optsFor(f), kindPool: fakePool() });
    t.after(() => pool.stop());
    await pool.start();
    claimedRow(f, "T-1");
    writeRecords(f, {
      [workerKey("T-1", 1)]: {
        kind: "worker-session",
        card: "T-1",
        round: 1,
        pid: DEAD_PID,
        status: "running",
      },
    });

    const result = pool.recoverDeadRowsNow();

    assert.equal(result.resumed, 1);
    assert.equal(result.requeued, 0);
    assert.equal(rowOf(f, "T-1").status, "pending");
    assert.equal(rowOf(f, "T-1").recoveries, 1, "a crash is not a delivery attempt");
    assert.equal(rowOf(f, "T-1").attempts, 0);
  });

  it("parks a row at the recovery cap and holds the card", async (t) => {
    const f = fixture(t);
    const calls = recordCli(f);
    const fake = fakePool();
    const pool = createSessionPool({ opts: optsFor(f), kindPool: fake });
    t.after(() => pool.stop());
    await pool.start();
    claimedRow(f, "T-1");
    setRecoveries(f.dir, "T-1", 2);
    writeRecords(f, {
      [workerKey("T-1", 1)]: {
        kind: "worker-session",
        card: "T-1",
        round: 1,
        pid: DEAD_PID,
        status: "running",
      },
    });

    const result = pool.recoverDeadRowsNow();

    assert.equal(result.parked, 1);
    assert.equal(rowOf(f, "T-1").status, "failed", "a crash loop stops replaying");
    assert.equal(fake.opened.length, 0, "a parked row is never dispatched");
    const recorded = calls();
    const holdAt = recorded.findIndex(
      (argv) =>
        argv.includes("issue") &&
        argv.includes("hold") &&
        argv.includes("T-1") &&
        argv.includes("--blocked-reason") &&
        argv.includes("resource") &&
        argv.includes("--file"),
    );
    assert.ok(holdAt !== -1, `the card is held after the cap: ${JSON.stringify(recorded)}`);
    assert.ok(
      /worker session recovery exhausted/.test(calls.inputs()[holdAt] ?? ""),
      `the hold names the reason: ${JSON.stringify(recorded)} inputs: ${JSON.stringify(calls.inputs())}`,
    );
  });

  it("ignores a row another live pool claims", async (t) => {
    const f = fixture(t);
    const other = await sleeper(t);
    const pool = createSessionPool({ opts: optsFor(f), kindPool: fakePool() });
    t.after(() => pool.stop());
    await pool.start();
    claimedRow(f, "T-1", { pid: other.pid });

    const result = pool.recoverDeadRowsNow();

    assert.equal(result.scanned, 1, "the row is considered");
    assert.equal(result.requeued, 0, "but another live pool's claim is never taken");
    assert.equal(rowOf(f, "T-1").status, "processing");
    assert.equal(rowOf(f, "T-1").claimedByPid, other.pid);
  });

  it("ignores a question row — the director lane owns its own clock", async (t) => {
    const f = fixture(t);
    const pool = createSessionPool({ opts: optsFor(f), kindPool: fakePool() });
    t.after(() => pool.stop());
    await pool.start();
    enqueueCard(join(f.dir), {
      id: "question:T-1:q-1",
      queue_kind: "question",
      role: "question",
      card: "T-1",
      project: "P",
      agent: "alice",
      target_dir: f.app,
      question_id: "q-1",
      question: "Which option?",
      asked_at: "2026-01-01T00:00:00Z",
    });
    claimCards(join(f.dir), { claimedBy: f.app, pid: DEAD_PID, limit: 1 });

    const result = pool.recoverDeadRowsNow();

    assert.equal(result.scanned, 0, "a question row is not the dead-row scan's work");
    const [row] = readCards(f.dir).value.cards;
    assert.equal(row.status, "processing");
    assert.equal(row.attempts, 0);
  });

  it("does nothing before the pool has started", (t) => {
    const f = fixture(t);
    const pool = createSessionPool({ opts: optsFor(f), kindPool: fakePool() });
    t.after(() => pool.stop());

    const result = pool.recoverDeadRowsNow();

    assert.equal(result.ok, true);
    assert.equal(result.scanned, 0);
  });

  /** `runSession` needs both board skills present before it will start. */
  function skillsHome(f) {
    const home = join(f.dir, "home");
    for (const name of ["meerkat-cli", "director"]) {
      const dir = join(home, ".claude", "skills", name);
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, "SKILL.md"), `---\nname: ${name}\n---\n`);
    }
    return home;
  }

  it("recovers a dead row on the clock, after the startup pass has finished", async (t) => {
    const f = fixture(t);
    const home = skillsHome(f);
    const logs = [];
    const controller = new AbortController();
    t.after(() => controller.abort());
    const running = runSession(
      { ...optsFor(f), home, actorKind: "claude", sessionPollMs: 10_000 },
      {
        log: (line, meta) => logs.push({ line, meta }),
        kindPool: fakePool(),
        signal: controller.signal,
        deadRowScanMs: 20,
      },
    );
    assert.equal(
      await waitFor(() => logs.some((entry) => /pool started/.test(entry.line))),
      true,
      logs.map((entry) => entry.line).join("\n"),
    );
    // Created after the startup pass saw an empty queue: only the clock can
    // recover it, because the planner's own poll is 10 s away.
    claimedRow(f, "T-1");

    assert.equal(
      await waitFor(() => rowOf(f, "T-1")?.status === "pending"),
      true,
      logs.map((entry) => entry.line).join("\n"),
    );
    assert.equal(rowOf(f, "T-1").attempts, 1);
    assert.ok(
      logs.some((entry) => entry.meta?.event === "dead_row_recovery"),
      `the scan reports what it moved: ${JSON.stringify(logs)}`,
    );

    controller.abort();
    assert.equal(await running, 0);
  });

  it("arms no clock when the signal was already aborted", async (t) => {
    const f = fixture(t);
    const home = skillsHome(f);
    claimedRow(f, "T-1");
    const logs = [];
    const controller = new AbortController();
    controller.abort();

    const code = await runSession(
      { ...optsFor(f), home, actorKind: "claude", sessionPollMs: 10_000 },
      {
        log: (line, meta) => logs.push({ line, meta }),
        kindPool: fakePool(),
        signal: controller.signal,
        deadRowScanMs: 20,
      },
    );
    await waitMs(100);

    assert.equal(code, 0);
    assert.equal(rowOf(f, "T-1").status, "processing", "an aborted start scans nothing");
    assert.equal(rowOf(f, "T-1").attempts, 0);
    assert.equal(
      logs.some((entry) => entry.meta?.event === "dead_row_recovery"),
      false,
    );
  });
});

describe("session pool — the telemetry snapshot (TP-0416)", () => {
  it("writes the role skill and the conversation at register, and the turn's readings at close", async (t) => {
    const f = fixture(t);
    installRole(f.dir, { id: "linus", agent: "Linus", lanes: ["worker"] });
    const calls = recordCli(f);
    const fake = fakePool({
      behavior: async () => {
        await waitMs(40);
        return {};
      },
    });
    const pool = createSessionPool({ opts: optsFor(f), kindPool: fake });
    t.after(() => pool.stop());
    await pool.start();
    enqueueCard(join(f.dir), { ...card(f, "T-1", f.app, "worker"), agent: "Linus" });
    await pool.tick();

    const recorded = calls();
    const set = recorded.find((argv) => argv.includes("session") && argv.includes("set"));
    assert.ok(set, `a turn registers its telemetry; calls: ${JSON.stringify(recorded)}`);
    const setValue = (flag) => set[set.indexOf(flag) + 1];
    const worker = fake.opened.find((handle) => handle.role === "worker");
    assert.equal(setValue("--role-skill"), "linus", "the role skill this dispatch opened with");
    assert.equal(setValue("--role-skill-source"), "host-inject", "an inline host injects the skill");
    assert.match(setValue("--started-at"), /^\d{4}-\d{2}-\d{2}T/, "the first dispatch stamps the start");
    assert.equal(setValue("--usage-session"), worker.sessionId, "the runtime's own conversation");
    assert.equal(setValue("--active-ms"), "0", "a first turn starts its counters at zero");
    assert.equal(setValue("--turns"), "0");

    const close = recorded.find(
      (argv) => argv.includes("session") && argv.includes("close") && argv.includes("worker"),
    );
    assert.ok(close, `the terminal branch closes with the snapshot; calls: ${JSON.stringify(recorded)}`);
    const closeValue = (flag) => close[close.indexOf(flag) + 1];
    assert.ok(Number(closeValue("--active-ms")) >= 35, `active_ms was ${closeValue("--active-ms")}`);
    assert.ok(Number(closeValue("--last-turn-ms")) >= 35, `last_turn_ms was ${closeValue("--last-turn-ms")}`);
    assert.equal(closeValue("--turns"), "1");
    assert.equal(closeValue("--usage-session"), worker.sessionId);
    assert.equal(closeValue("--role-skill"), "linus", "the lane's role skill rides the close too");
    await pool.stop();
  });

  it("annotates the model the runtime announced on init, and keeps the counters across the same conversation", async (t) => {
    const f = fixture(t);
    installRole(f.dir, { id: "linus", agent: "Linus", lanes: ["worker"] });
    const calls = recordCli(f);
    let fake;
    fake = fakePool({
      behavior: async ({ handle }) => {
        // A fresh conversation: the adapter learns the runtime id and the model
        // on `init`, after the row is already registered.
        handle.sessionId = "sid-late";
        fake.onEvent?.({ type: "init", sessionId: "sid-late", model: "deepseek-flash" });
        await waitMs(30);
        return {};
      },
    });
    const pool = createSessionPool({ opts: optsFor(f), kindPool: fake });
    t.after(() => pool.stop());
    await pool.start();
    enqueueCard(join(f.dir), { ...card(f, "T-1", f.app, "worker"), agent: "Linus" });
    await pool.tick();

    const sets = calls().filter((argv) => argv.includes("session") && argv.includes("set"));
    assert.equal(sets.length, 2, `register plus one annotation; calls: ${JSON.stringify(calls())}`);
    const annotation = sets[1];
    const value = (flag) => annotation[annotation.indexOf(flag) + 1];
    assert.equal(value("--usage-session"), "sid-late");
    assert.equal(value("--model"), "deepseek-flash", "the LLM, never the harness");
    assert.equal(value("--role-skill"), "linus");

    // The accumulator lives in the pool's published state, so a restart inside
    // the conversation continues instead of restarting.
    const [record] = Object.values(pool.status().projects);
    assert.equal(record.telemetry.usageSession, "sid-late");
    assert.deepEqual(record.telemetry.models, ["deepseek-flash"]);
    assert.equal(record.telemetry.turns, 1);
    assert.ok(record.telemetry.activeMs >= 25);
    await pool.stop();
  });

  it("carries the cumulative token reading and its provenance into the close (TP-0417)", async (t) => {
    const f = fixture(t);
    installRole(f.dir, { id: "linus", agent: "Linus", lanes: ["worker"] });
    const calls = recordCli(f);
    const fake = fakePool({
      behavior: async ({ handle }) => {
        handle.sessionId = "sid-tokens";
        fake.onEvent?.({ type: "init", sessionId: "sid-tokens", model: "deepseek-flash" });
        fake.onEvent?.({
          type: "usage",
          sessionId: "sid-tokens",
          models: ["gpt-4o-mini", "deepseek-flash"],
          tokens: { input: 187_776, output: 132_206, cacheRead: 43_526_272, cacheWrite: 0 },
          costUsd: 1.23,
          cumulative: true,
          tokenSource: "runtime-report",
          runtimeVersion: "2.1.292",
        });
        await waitMs(20);
        return {};
      },
    });
    const pool = createSessionPool({ opts: optsFor(f), kindPool: fake });
    t.after(() => pool.stop());
    await pool.start();
    enqueueCard(join(f.dir), { ...card(f, "T-1", f.app, "worker"), agent: "Linus" });
    await pool.tick();

    const close = calls().find(
      (argv) => argv.includes("session") && argv.includes("close") && argv.includes("worker"),
    );
    assert.ok(close, `the terminal branch closes with the snapshot; calls: ${JSON.stringify(calls())}`);
    const value = (flag) => close[close.indexOf(flag) + 1];
    assert.equal(value("--tokens-input"), "187776", "the cumulative input counter, never a sum");
    assert.equal(value("--tokens-output"), "132206");
    assert.equal(value("--tokens-cache-read"), "43526272");
    assert.equal(value("--tokens-cache-write"), "0", "a real zero is a value");
    assert.equal(value("--cost-usd"), "1.23");
    assert.equal(value("--token-source"), "runtime-report");
    assert.equal(value("--runtime-version"), "2.1.292");
    assert.equal(value("--usage-session"), "sid-tokens");
    const models = close.flatMap((arg, index) => (arg === "--model" ? [close[index + 1]] : []));
    assert.deepEqual(models, ["gpt-4o-mini", "deepseek-flash"], "the runtime's output-share order");
    await pool.stop();
  });

  it("never lets a zeroed reading overwrite the last good snapshot (TP-0417)", async (t) => {
    const f = fixture(t);
    installRole(f.dir, { id: "linus", agent: "Linus", lanes: ["worker"] });
    const calls = recordCli(f);
    const fake = fakePool({
      behavior: async ({ handle }) => {
        handle.sessionId = "sid-tokens";
        fake.onEvent?.({
          type: "usage", sessionId: "sid-tokens", models: ["deepseek-flash"],
          tokens: { input: 500, output: 100, cacheRead: 50, cacheWrite: 0 },
          costUsd: 0.5, cumulative: true, tokenSource: "runtime-report",
        });
        // The next turn resumes and the runtime reports zeroed totals.
        fake.onEvent?.({
          type: "usage", sessionId: "sid-tokens", models: ["deepseek-flash"],
          tokens: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
          costUsd: 0, cumulative: true, tokenSource: "runtime-report",
        });
        await waitMs(20);
        return {};
      },
    });
    const pool = createSessionPool({ opts: optsFor(f), kindPool: fake });
    t.after(() => pool.stop());
    await pool.start();
    enqueueCard(join(f.dir), { ...card(f, "T-1", f.app, "worker"), agent: "Linus" });
    await pool.tick();

    const close = calls().find(
      (argv) => argv.includes("session") && argv.includes("close") && argv.includes("worker"),
    );
    assert.ok(close, `calls: ${JSON.stringify(calls())}`);
    const value = (flag) => close[close.indexOf(flag) + 1];
    assert.equal(value("--tokens-input"), "500", "the zeroed result must not erase the good snapshot");
    assert.equal(value("--cost-usd"), "0.5");
    await pool.stop();
  });

  it("records no counter at all when the first reading is zeroed (TP-0417)", async (t) => {
    const f = fixture(t);
    installRole(f.dir, { id: "linus", agent: "Linus", lanes: ["worker"] });
    const calls = recordCli(f);
    const fake = fakePool({
      behavior: async ({ handle }) => {
        handle.sessionId = "sid-zero";
        fake.onEvent?.({
          type: "usage", sessionId: "sid-zero", models: ["deepseek-flash"],
          tokens: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
          costUsd: 0, cumulative: true, tokenSource: "runtime-report",
        });
        await waitMs(20);
        return {};
      },
    });
    const pool = createSessionPool({ opts: optsFor(f), kindPool: fake });
    t.after(() => pool.stop());
    await pool.start();
    enqueueCard(join(f.dir), { ...card(f, "T-1", f.app, "worker"), agent: "Linus" });
    await pool.tick();

    const close = calls().find(
      (argv) => argv.includes("session") && argv.includes("close") && argv.includes("worker"),
    );
    assert.ok(close, `calls: ${JSON.stringify(calls())}`);
    assert.equal(close.includes("--tokens-input"), false, "an unknown stays unknown, never a fake 0");
    assert.equal(close.includes("--cost-usd"), false);
    await pool.stop();
  });

  it("resets the counters when the runtime switches conversation (TP-0417)", async (t) => {
    const f = fixture(t);
    installRole(f.dir, { id: "linus", agent: "Linus", lanes: ["worker"] });
    const calls = recordCli(f);
    const fake = fakePool({
      behavior: async ({ handle }) => {
        handle.sessionId = "sid-a";
        fake.onEvent?.({ type: "init", sessionId: "sid-a", model: "deepseek-flash" });
        fake.onEvent?.({
          type: "usage", sessionId: "sid-a", models: ["deepseek-flash"],
          tokens: { input: 10, output: 5, cacheRead: 1, cacheWrite: 0 },
          costUsd: 0.1, cumulative: true, tokenSource: "runtime-report",
        });
        // A new native conversation inside the same lane: its counters start
        // over, and the board's reset is what makes the old ones disappear.
        handle.sessionId = "sid-b";
        fake.onEvent?.({ type: "init", sessionId: "sid-b", model: "deepseek-flash" });
        await waitMs(20);
        return {};
      },
    });
    const pool = createSessionPool({ opts: optsFor(f), kindPool: fake });
    t.after(() => pool.stop());
    await pool.start();
    enqueueCard(join(f.dir), { ...card(f, "T-1", f.app, "worker"), agent: "Linus" });
    await pool.tick();

    const close = calls().find(
      (argv) => argv.includes("session") && argv.includes("close") && argv.includes("worker"),
    );
    assert.ok(close, `calls: ${JSON.stringify(calls())}`);
    const value = (flag) => close[close.indexOf(flag) + 1];
    assert.equal(value("--usage-session"), "sid-b");
    assert.equal(close.includes("--tokens-input"), false, "a new conversation starts without counters");
    assert.equal(close.includes("--cost-usd"), false);
    await pool.stop();
  });

  it("aggregates structured skill evidence by name and never credits a failed or path-only call", async (t) => {
    const f = fixture(t);
    installRole(f.dir, { id: "linus", agent: "Linus", lanes: ["worker"] });
    const meerkatDir = join(f.dir, ".claude", "skills", "meerkat-cli");
    mkdirSync(meerkatDir, { recursive: true });
    writeFileSync(join(meerkatDir, "SKILL.md"), "---\nname: meerkat-cli\n---\n\n# Meerkat\n", "utf8");
    const outsideDir = join(f.dir, "outside", "custom");
    mkdirSync(outsideDir, { recursive: true });
    writeFileSync(join(outsideDir, "SKILL.md"), "# Custom\n", "utf8");
    const calls = recordCli(f);
    let fake;
    fake = fakePool({
      behavior: async ({ handle }) => {
        const emit = (event) => fake.onEvent?.({ sessionId: handle.sessionId, ...event });
        emit({ type: "skill", source: "skill-tool", name: "meerkat-cli", via: "main" });
        emit({ type: "skill", source: "skill-tool", name: "meerkat-cli", via: "main" });
        emit({ type: "skill", source: "slash", name: "meerkat-cli", via: "main" });
        // A built-in command shares the marker but is not a skill.
        emit({ type: "skill", source: "slash", name: "help", via: "main" });
        emit({ type: "skill", source: "file-read", path: join(meerkatDir, "SKILL.md"), partial: true, via: "main" });
        emit({ type: "skill", source: "file-read", path: join(outsideDir, "SKILL.md"), catalog: false, via: "main" });
        emit({ type: "skill", source: "file-read", path: join(outsideDir, "SKILL.md"), catalog: false, via: "main" });
        emit({ type: "skill", source: "skill-tool", name: "superpowers", via: "subagent" });
        emit({ type: "skill", source: "skill-tool", name: "ghost", failed: true });
        await waitMs(30);
        return {};
      },
    });
    const pool = createSessionPool({ opts: optsFor(f), kindPool: fake });
    t.after(() => pool.stop());
    await pool.start();
    enqueueCard(join(f.dir), { ...card(f, "T-1", f.app, "worker"), agent: "Linus" });
    await pool.tick();

    const close = calls().find(
      (argv) => argv.includes("session") && argv.includes("close") && argv.includes("worker"),
    );
    assert.ok(close, "the close carries the aggregated evidence");
    const skills = JSON.parse(close[close.indexOf("--skills") + 1]);
    const byName = new Map(skills.map((skill) => [skill.name, skill]));

    assert.equal(byName.has("help"), false, "a built-in command is not a skill load");
    assert.equal(byName.has("ghost"), false, "a failed call is not a skill load");

    const role = byName.get("linus");
    assert.deepEqual(role.sources, ["host-inject"], "the loop's own load is authoritative evidence");
    assert.equal(role.invocations, 0);
    assert.match(role.last_at, /^\d{4}-\d{2}-\d{2}T/, "the observation is stamped");
    // TP-0589 · BM-15 — the delivery-time fingerprint: the role skill's comes
    // from the dispatch's own computation, a catalog-resolved load hashes its
    // dir, and everything unverifiable stays `null` (the receipt's
    // `not_verified` fact).
    assert.equal(
      role.hash,
      skillFingerprint(join(f.dir, ".claude", "skills", "linus")),
      "the role skill's delivery hash is the dispatch fingerprint",
    );

    const meerkat = byName.get("meerkat-cli");
    assert.deepEqual([...meerkat.sources].sort(), ["file-read", "skill-tool", "slash"], "one entry, every source");
    assert.equal(meerkat.invocations, 3, "two Skill calls and one slash");
    assert.equal(meerkat.reads, 1);
    assert.equal(meerkat.partial_reads, 1, "a partial read is still a read");
    assert.deepEqual(meerkat.via, ["main"]);
    assert.equal(meerkat.catalog, true);
    assert.equal(meerkat.hash, skillFingerprint(meerkatDir), "a catalog hit hashes its dir at delivery");

    const outside = byName.get(join(outsideDir, "SKILL.md"));
    assert.ok(outside, "a path outside the catalog keeps its raw path");
    assert.equal(outside.catalog, false);
    assert.equal(outside.reads, 2);
    assert.equal(outside.hash, null, "a path outside the catalog is not verified");

    const subagent = byName.get("superpowers");
    assert.deepEqual(subagent.via, ["subagent"]);
    assert.equal(subagent.hash, null, "a name the catalog does not know carries no hash");

    const [record] = Object.values(pool.status().projects);
    assert.equal(record.telemetry.skills.length, skills.length, "the accumulator is the published snapshot");
    await pool.stop();
  });

  it("keeps a cumulative runtime total instead of summing its notifications (the Codex shape)", async (t) => {
    const f = fixture(t);
    installRole(f.dir, { id: "linus", agent: "Linus", lanes: ["worker"] });
    const calls = recordCli(f);
    let fake;
    fake = fakePool({
      behavior: async ({ handle }) => {
        const usage = (tokens, costUsd = null) => ({
          type: "usage",
          sessionId: handle.sessionId,
          models: ["gpt-5.1-codex"],
          tokens,
          costUsd,
          cumulative: true,
          tokenSource: "runtime-report",
        });
        fake.onEvent?.(usage({ input: 100, output: 40, cacheRead: 10, cacheWrite: 0 }));
        fake.onEvent?.(usage({ input: 150, output: 75, cacheRead: 20, cacheWrite: 0 }));
        await waitMs(20);
        return {};
      },
    });
    const pool = createSessionPool({ opts: optsFor(f), kindPool: fake });
    t.after(() => pool.stop());
    await pool.start();
    enqueueCard(join(f.dir), { ...card(f, "T-1", f.app, "worker"), agent: "Linus" });
    await pool.tick();

    const close = calls().find(
      (argv) => argv.includes("session") && argv.includes("close") && argv.includes("worker"),
    );
    assert.ok(close, `the turn closes with the snapshot; calls: ${JSON.stringify(calls())}`);
    const value = (flag) => close[close.indexOf(flag) + 1];
    assert.equal(value("--tokens-input"), "150", "the latest cumulative total, not 100+150");
    assert.equal(value("--tokens-output"), "75", "not 40+75");
    assert.equal(value("--tokens-cache-read"), "20", "not 10+20");
    assert.equal(value("--tokens-cache-write"), "0", "a reported zero is a real value");
    assert.equal(value("--token-source"), "runtime-report");
    assert.equal(value("--model"), "gpt-5.1-codex");
    assert.equal(close.includes("--cost-usd"), false, "Codex estimates no cost");
    await pool.stop();
  });

  it("never lets an all-zero cumulative reading erase a positive snapshot", async (t) => {
    const f = fixture(t);
    installRole(f.dir, { id: "linus", agent: "Linus", lanes: ["worker"] });
    const calls = recordCli(f);
    let fake;
    fake = fakePool({
      behavior: async ({ handle }) => {
        const usage = (tokens, costUsd) => ({
          type: "usage",
          sessionId: handle.sessionId,
          tokens,
          costUsd,
          cumulative: true,
          tokenSource: "runtime-report",
        });
        fake.onEvent?.(usage({ input: 500, output: 300, cacheRead: 100, cacheWrite: 0 }, 0.5));
        // A crash / pre-2.1.277 resume reports zeros: not a measurement.
        fake.onEvent?.(usage({ input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, 0));
        await waitMs(20);
        return {};
      },
    });
    const pool = createSessionPool({ opts: optsFor(f), kindPool: fake });
    t.after(() => pool.stop());
    await pool.start();
    enqueueCard(join(f.dir), { ...card(f, "T-1", f.app, "worker"), agent: "Linus" });
    await pool.tick();

    const close = calls().find(
      (argv) => argv.includes("session") && argv.includes("close") && argv.includes("worker"),
    );
    assert.ok(close, `calls: ${JSON.stringify(calls())}`);
    const value = (flag) => close[close.indexOf(flag) + 1];
    assert.equal(value("--tokens-input"), "500", "the zeroed reading must not erase the good snapshot");
    assert.equal(value("--tokens-output"), "300");
    assert.equal(value("--cost-usd"), "0.5");
    await pool.stop();
  });

  it("accumulates per-message usage and cost (the Pi shape)", async (t) => {
    const f = fixture(t);
    installRole(f.dir, { id: "linus", agent: "Linus", lanes: ["worker"] });
    const calls = recordCli(f);
    let fake;
    fake = fakePool({
      behavior: async ({ handle }) => {
        const usage = (tokens, costUsd) => ({
          type: "usage",
          sessionId: handle.sessionId,
          models: ["gpt-5.1-codex"],
          tokens,
          costUsd,
          cumulative: false,
          tokenSource: "runtime-report",
        });
        fake.onEvent?.(usage({ input: 100, output: 40, cacheRead: 10, cacheWrite: 0 }, 0.02));
        fake.onEvent?.(usage({ input: 50, output: 35, cacheRead: 20, cacheWrite: 0 }, 0.01));
        await waitMs(20);
        return {};
      },
    });
    const pool = createSessionPool({ opts: optsFor(f), kindPool: fake });
    t.after(() => pool.stop());
    await pool.start();
    enqueueCard(join(f.dir), { ...card(f, "T-1", f.app, "worker"), agent: "Linus" });
    await pool.tick();

    const close = calls().find(
      (argv) => argv.includes("session") && argv.includes("close") && argv.includes("worker"),
    );
    assert.ok(close, `the turn closes with the snapshot; calls: ${JSON.stringify(calls())}`);
    const value = (flag) => close[close.indexOf(flag) + 1];
    assert.equal(value("--tokens-input"), "150");
    assert.equal(value("--tokens-output"), "75");
    assert.equal(value("--tokens-cache-read"), "30");
    assert.equal(value("--tokens-cache-write"), "0");
    assert.equal(value("--cost-usd"), "0.03");
    assert.equal(value("--token-source"), "runtime-report");
    await pool.stop();
  });

  it("restarts the counters when the runtime's conversation changes", async (t) => {
    const f = fixture(t);
    installRole(f.dir, { id: "linus", agent: "Linus", lanes: ["worker"] });
    const calls = recordCli(f);
    let fake;
    fake = fakePool({
      behavior: async ({ handle }) => {
        // The runtime announces the conversation it actually opened, then
        // reports usage against it; the adapter and the handle move together.
        handle.sessionId = "sid-old";
        fake.onEvent?.({ type: "init", sessionId: "sid-old" });
        fake.onEvent?.({
          type: "usage", sessionId: "sid-old", models: ["gpt-5.1-codex"],
          tokens: { input: 900, output: 700, cacheRead: 500, cacheWrite: 0 }, costUsd: null,
          cumulative: false, tokenSource: "runtime-report",
        });
        handle.sessionId = "sid-new";
        fake.onEvent?.({ type: "init", sessionId: "sid-new" });
        fake.onEvent?.({
          type: "usage", sessionId: "sid-new", models: ["gpt-5.1-codex"],
          tokens: { input: 5, output: 3, cacheRead: 0, cacheWrite: 0 }, costUsd: null,
          cumulative: false, tokenSource: "runtime-report",
        });
        await waitMs(20);
        return {};
      },
    });
    const pool = createSessionPool({ opts: optsFor(f), kindPool: fake });
    t.after(() => pool.stop());
    await pool.start();
    enqueueCard(join(f.dir), { ...card(f, "T-1", f.app, "worker"), agent: "Linus" });
    await pool.tick();

    const close = calls().find(
      (argv) => argv.includes("session") && argv.includes("close") && argv.includes("worker"),
    );
    assert.ok(close, `the turn closes with the snapshot; calls: ${JSON.stringify(calls())}`);
    const value = (flag) => close[close.indexOf(flag) + 1];
    assert.equal(value("--usage-session"), "sid-new");
    assert.equal(value("--tokens-input"), "5", "a new conversation restarts the counters");
    assert.equal(value("--tokens-output"), "3");
    assert.equal(value("--tokens-cache-read"), "0");
    await pool.stop();
  });

  it("records a Codex lane's host-inject and its raw SKILL.md read in one trail", async (t) => {
    const f = fixture(t);
    installRole(f.dir, { id: "linus", agent: "Linus", lanes: ["worker"], kind: "codex" });
    const calls = recordCli(f);
    const rawPath = join(f.app, ".codex", "skills", "linus", "SKILL.md");
    let fake;
    fake = fakePool({
      behavior: async ({ handle }) => {
        // Codex has no discovery root, so the adapter sends the raw path with
        // catalog:false; the loop's own load is the host-inject entry.
        fake.onEvent?.({ type: "skill", sessionId: handle.sessionId, source: "file-read", path: rawPath, catalog: false, via: "main" });
        await waitMs(20);
        return {};
      },
    });
    const pool = createSessionPool({ opts: optsFor(f, { actorKind: "codex" }), kindPool: fake });
    t.after(() => pool.stop());
    await pool.start();
    enqueueCard(join(f.dir), { ...card(f, "T-1", f.app, "worker"), agent: "Linus" });
    await pool.tick();

    const close = calls().find(
      (argv) => argv.includes("session") && argv.includes("close") && argv.includes("worker"),
    );
    assert.ok(close, "the close carries the evidence");
    const skills = JSON.parse(close[close.indexOf("--skills") + 1]);
    const role = skills.find((skill) => skill.name === "linus");
    assert.ok(role, `the role skill is in the trail: ${JSON.stringify(skills)}`);
    assert.deepEqual(role.sources, ["host-inject"], "an inline Codex host injects the role skill");
    const read = skills.find((skill) => skill.name === rawPath);
    assert.ok(read, "the codex read keeps its raw path");
    assert.equal(read.catalog, false);
    assert.equal(read.reads, 1);
    await pool.stop();
  });

  it("never fails a turn when the telemetry board write is refused", async (t) => {
    const f = fixture(t);
    installRole(f.dir, { id: "linus", agent: "Linus", lanes: ["worker"] });
    // Every lifecycle write fails; the card turn still completes.
    const failCli = join(f.dir, "cli.mjs");
    writeFileSync(
      failCli,
      [
        'process.stdout.write(JSON.stringify({ ok: false, error: { code: "CLI_IO", message: "board down" } }));',
      ].join("\n"),
      "utf8",
    );
    const fake = fakePool({
      behavior: async () => {
        await waitMs(20);
        return {};
      },
    });
    const logs = [];
    const pool = createSessionPool({
      opts: optsFor(f),
      kindPool: fake,
      log: (line, meta) => logs.push({ line, meta }),
    });
    t.after(() => pool.stop());
    await pool.start();
    enqueueCard(join(f.dir), { ...card(f, "T-1", f.app, "worker"), agent: "Linus" });
    await pool.tick();
    assert.ok(
      logs.some((entry) => entry.meta?.event === "card_turn" && entry.meta?.outcome === "ok"),
      `the turn still finished: ${JSON.stringify(logs.filter((e) => e.meta?.event === "card_turn"))}`,
    );
    await pool.stop();
  });

  it("refreshes live active_ms and cumulative tokens mid-turn on a throttled cadence without double-counting at close (TP-0666)", async (t) => {
    const f = fixture(t);
    installRole(f.dir, { id: "linus", agent: "Linus", lanes: ["worker"], kind: "antigravity" });
    const calls = recordCli(f);
    let releaseTurn;
    const held = new Promise((resolve) => {
      releaseTurn = resolve;
    });
    let firstWaveDone;
    const atFirstWave = new Promise((resolve) => {
      firstWaveDone = resolve;
    });
    let fake;
    fake = fakePool({
      behavior: async ({ handle }) => {
        handle.sessionId = "agy-live-1";
        fake.onEvent?.({
          type: "init",
          sessionId: "agy-live-1",
          model: "gemini-4-neon-high",
          runtimeVersion: "1.5.23",
        });
        // Burst of 6 rapid usage_update events inside the throttle window.
        for (let i = 1; i <= 6; i += 1) {
          fake.onEvent?.({
            type: "usage",
            sessionId: "agy-live-1",
            models: ["gemini-4-neon-high"],
            tokens: { input: i * 1000, output: i * 200, cacheRead: i * 500, cacheWrite: 0 },
            costUsd: i * 0.01,
            cumulative: true,
            tokenSource: "runtime-report",
            runtimeVersion: "1.5.23",
          });
        }
        firstWaveDone();
        await held;
        // Final usage at turn settlement.
        fake.onEvent?.({
          type: "usage",
          sessionId: "agy-live-1",
          models: ["gemini-4-neon-high"],
          tokens: { input: 7500, output: 1500, cacheRead: 3500, cacheWrite: 0 },
          costUsd: 0.075,
          cumulative: true,
          tokenSource: "runtime-report",
          runtimeVersion: "1.5.23",
        });
        return { ok: true };
      },
    });
    const pool = createSessionPool({
      opts: optsFor(f, { actorKind: "antigravity", telemetrySyncMs: 60 }),
      kindPool: fake,
    });
    t.after(() => pool.stop());
    await pool.start();
    enqueueCard(join(f.dir), { ...card(f, "T-1", f.app, "worker"), agent: "Linus", actor_kind: "antigravity" });
    const ticking = pool.tick();
    await atFirstWave;

    // Wait for at least one throttled mid-turn sync to reach disk & board while the turn is still running.
    const deadline = Date.now() + 2_000;
    let midSet = null;
    while (Date.now() < deadline) {
      const sets = calls().filter(
        (argv) => argv.includes("session") && argv.includes("set") && argv.includes("--tokens-input"),
      );
      if (sets.length > 0) {
        midSet = sets[sets.length - 1];
        break;
      }
      await waitMs(20);
    }
    assert.ok(midSet, `expected mid-turn board sync before close; calls: ${JSON.stringify(calls())}`);
    assert.equal(
      calls().some((argv) => argv.includes("session") && argv.includes("close")),
      false,
      "turn is still running when mid-turn sync lands",
    );
    const midValue = (flag) => midSet[midSet.indexOf(flag) + 1];
    const midActiveMs = Number(midValue("--active-ms"));
    assert.ok(midActiveMs > 0, `expected non-zero mid-turn active_ms on board, got ${midActiveMs}`);
    assert.equal(midValue("--tokens-input"), "6000");
    assert.equal(midValue("--tokens-output"), "1200");
    assert.equal(midValue("--tokens-cache-read"), "3000");
    assert.equal(midValue("--turns"), "0");

    // Verify throttling: 6 rapid events did not produce 6 board writes.
    const midTokenSets = calls().filter(
      (argv) => argv.includes("session") && argv.includes("set") && argv.includes("--tokens-input"),
    );
    assert.ok(midTokenSets.length <= 3, `expected throttled board writes, got ${midTokenSets.length}`);

    // Verify sessions.state.json on disk also shows live activeMs and latest tokens mid-turn.
    const onDiskMid = JSON.parse(readFileSync(join(f.dir, "sessions.state.json"), "utf8"));
    const [midRecord] = Object.values(onDiskMid.projects);
    assert.ok(midRecord.telemetry.activeMs > 0, `expected non-zero activeMs in sessions.state.json`);
    assert.equal(midRecord.telemetry.tokensInput, 6000);
    assert.equal(midRecord.telemetry.tokensOutput, 1200);
    assert.equal(midRecord.telemetry.turns, 0);

    // Let the turn finish and check exact, non-double-counted settlement.
    await waitMs(40);
    releaseTurn();
    await ticking;

    const allCalls = calls();
    const closeIndex = allCalls.findIndex(
      (argv) => argv.includes("session") && argv.includes("close") && argv.includes("worker"),
    );
    assert.ok(closeIndex >= 0, `expected close call; calls: ${JSON.stringify(allCalls)}`);
    assert.equal(
      allCalls.slice(closeIndex + 1).some((argv) => argv.includes("session") && argv.includes("set")),
      false,
      "no late mid-turn session set may land after session close",
    );
    const close = allCalls[closeIndex];
    const closeValue = (flag) => close[close.indexOf(flag) + 1];
    const finalActiveMs = Number(closeValue("--active-ms"));
    const finalLastTurnMs = Number(closeValue("--last-turn-ms"));
    assert.ok(finalActiveMs >= midActiveMs, `final active_ms (${finalActiveMs}) must not regress below mid-turn (${midActiveMs})`);
    assert.equal(finalActiveMs, finalLastTurnMs, "single-turn active_ms must equal last_turn_ms (no double-counting)");
    assert.equal(closeValue("--turns"), "1");
    assert.equal(closeValue("--tokens-input"), "7500");
    assert.equal(closeValue("--tokens-output"), "1500");
    assert.equal(closeValue("--tokens-cache-read"), "3500");

    const onDiskFinal = JSON.parse(readFileSync(join(f.dir, "sessions.state.json"), "utf8"));
    const [finalRecord] = Object.values(onDiskFinal.projects);
    assert.equal(finalRecord.telemetry.activeMs, finalActiveMs);
    assert.equal(finalRecord.telemetry.turns, 1);
    assert.equal(finalRecord.telemetry.tokensInput, 7500);
    await pool.stop();
  });

  it("refreshes per-message Pi usage mid-turn and settles without double-counting on failure (TP-0666)", async (t) => {
    const f = fixture(t);
    installRole(f.dir, { id: "linus", agent: "Linus", lanes: ["worker"], kind: "pi" });
    const calls = recordCli(f);
    let releaseTurn;
    const held = new Promise((resolve) => {
      releaseTurn = resolve;
    });
    let emitted;
    const atEmitted = new Promise((resolve) => {
      emitted = resolve;
    });
    let fake;
    fake = fakePool({
      behavior: async ({ handle }) => {
        fake.onEvent?.({
          type: "usage",
          sessionId: handle.sessionId,
          models: ["claude-sonnet"],
          tokens: { input: 300, output: 100, cacheRead: 20, cacheWrite: 0 },
          costUsd: 0.02,
          cumulative: false,
          tokenSource: "runtime-report",
        });
        fake.onEvent?.({
          type: "usage",
          sessionId: handle.sessionId,
          models: ["claude-sonnet"],
          tokens: { input: 200, output: 80, cacheRead: 30, cacheWrite: 0 },
          costUsd: 0.01,
          cumulative: false,
          tokenSource: "runtime-report",
        });
        emitted();
        await held;
        return { ok: false, error: "turn failed mid-way" };
      },
    });
    const pool = createSessionPool({
      opts: optsFor(f, { actorKind: "pi", telemetrySyncMs: 50 }),
      kindPool: fake,
    });
    t.after(() => pool.stop());
    await pool.start();
    enqueueCard(join(f.dir), { ...card(f, "T-1", f.app, "worker"), agent: "Linus", actor_kind: "pi" });
    const ticking = pool.tick();
    await atEmitted;

    const deadline = Date.now() + 2_000;
    let midSet = null;
    while (Date.now() < deadline) {
      const sets = calls().filter(
        (argv) => argv.includes("session") && argv.includes("set") && argv.includes("--tokens-input"),
      );
      if (sets.length > 0) {
        midSet = sets[sets.length - 1];
        break;
      }
      await waitMs(20);
    }
    assert.ok(midSet, "mid-turn Pi tokens synced to board");
    const midValue = (flag) => midSet[midSet.indexOf(flag) + 1];
    assert.equal(midValue("--tokens-input"), "500");
    assert.equal(midValue("--tokens-output"), "180");

    releaseTurn();
    await ticking;

    const close = calls().find(
      (argv) => argv.includes("session") && argv.includes("close") && argv.includes("worker"),
    );
    assert.ok(close, "failed turn closes board session");
    const closeValue = (flag) => close[close.indexOf(flag) + 1];
    assert.equal(closeValue("--tokens-input"), "500", "per-message tokens are not double-counted at close");
    assert.equal(closeValue("--tokens-output"), "180");
    assert.equal(closeValue("--active-ms"), closeValue("--last-turn-ms"));
    assert.equal(closeValue("--turns"), "1");
    await pool.stop();
  });

  it("refreshes live active_ms on an interrupted turn without out-of-order set after close (TP-0666)", async (t) => {
    const f = fixture(t);
    installRole(f.dir, { id: "linus", agent: "Linus", lanes: ["worker"], kind: "claude" });
    const calls = recordCli(f);
    let releaseTurn;
    const held = new Promise((resolve) => {
      releaseTurn = resolve;
    });
    let startedTurn;
    const atStart = new Promise((resolve) => {
      startedTurn = resolve;
    });
    const fake = fakePool({
      behavior: async ({ handle }) => {
        handle.release = () => releaseTurn({ ok: false, interrupted: true, error: "interrupted" });
        startedTurn();
        return await held;
      },
    });
    const pool = createSessionPool({
      opts: optsFor(f, { actorKind: "claude", telemetrySyncMs: 50 }),
      kindPool: fake,
    });
    t.after(() => pool.stop());
    await pool.start();
    enqueueCard(join(f.dir), { ...card(f, "T-1", f.app, "worker"), agent: "Linus" });
    const ticking = pool.tick();
    await atStart;

    // Wait for at least one mid-turn active_ms refresh even with zero usage events (Claude shape).
    const deadline = Date.now() + 2_000;
    let midSet = null;
    while (Date.now() < deadline) {
      const sets = calls().filter((argv) => {
        if (!argv.includes("session") || !argv.includes("set")) return false;
        const idx = argv.indexOf("--active-ms");
        return idx >= 0 && Number(argv[idx + 1]) > 0;
      });
      if (sets.length > 0) {
        midSet = sets[sets.length - 1];
        break;
      }
      await waitMs(20);
    }
    assert.ok(midSet, `expected mid-turn active_ms refresh without usage events; calls: ${JSON.stringify(calls())}`);
    const midActiveMs = Number(midSet[midSet.indexOf("--active-ms") + 1]);
    assert.ok(midActiveMs > 0);

    // Interrupt the turn via the cross-process interrupt channel.
    requestInterrupt(f.dir, { card: "T-1", reason: "canceled" });
    await pool.drainInterrupts();
    releaseTurn({ ok: false, interrupted: true, error: "interrupted" });
    await ticking;

    const allCalls = calls();
    const closeIndex = allCalls.findIndex(
      (argv) => argv.includes("session") && argv.includes("close") && argv.includes("worker"),
    );
    assert.ok(closeIndex >= 0, "interrupted turn closes its board session row");
    assert.equal(
      allCalls.slice(closeIndex + 1).some((argv) => argv.includes("session") && argv.includes("set")),
      false,
      "no mid-turn session set may land after interrupt close",
    );
    const close = allCalls[closeIndex];
    const closeActiveMs = Number(close[close.indexOf("--active-ms") + 1]);
    assert.ok(
      closeActiveMs >= midActiveMs,
      `interrupt close active_ms (${closeActiveMs}) must not regress below mid-turn (${midActiveMs})`,
    );
    await pool.stop();
  });
});

describe("pending delivery redelivery — TP-0576 待交付/补交付", () => {
  const waitUntil = async (predicate, timeoutMs = 5000) => {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      if (predicate()) return true;
      await waitMs(10);
    }
    return predicate();
  };

  /** A `processing` worker row exactly as a crash mid-window leaves it. */
  function claimedWorkerRow(f, over = {}) {
    enqueueCard(join(f.dir), {
      ...card(f, "T-1", f.app),
      round: 1,
      worker_key: workerKey("T-1", 1),
      ...over,
    });
    claimCards(join(f.dir), { claimedBy: f.app, pid: 999999, limit: 1 });
  }

  function seedDelivery(f, over = {}) {
    const seeded = writeDeliveryRecord(join(f.dir), {
      id: "T-1-worker",
      card: "T-1",
      role: "worker",
      round: 1,
      outcome: "completed",
      report: "did the work",
      sessionKey: workerKey("T-1", 1),
      actorKind: "claude",
      ...over,
    });
    assert.equal(seeded.ok, true, seeded.error);
    return seeded;
  }

  function seedResumableSession(f) {
    writeFileSync(
      join(f.dir, "sessions.state.json"),
      JSON.stringify({
        version: 3,
        projects: {
          [workerKey("T-1", 1)]: {
            kind: "worker-session",
            card: "T-1",
            round: 1,
            worktree: f.app,
            cwd: f.app,
            sessionId: "sid-old",
            status: "running",
            startedAt: new Date().toISOString(),
            lastUsedAt: new Date().toISOString(),
          },
        },
      }),
    );
  }

  it("settles a completed record left in the crash window before reattach resumes the turn", async (t) => {
    const f = fixture(t);
    recordCli(f);
    seedResumableSession(f);
    claimedWorkerRow(f);
    seedDelivery(f);
    // runSession owns the startup passes (drain → delivery drain → reattach):
    // the in-process pool has no boot IIFE of its own.
    const home = join(f.dir, "home");
    for (const name of ["meerkat-cli", "director"]) {
      const dir = join(home, ".claude", "skills", name);
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, "SKILL.md"), `---\nname: ${name}\n---\n`);
    }
    const fake = fakePool();
    const logs = [];
    const controller = new AbortController();
    t.after(() => controller.abort());
    const running = runSession(
      { ...optsFor(f, { home }), sessionPollMs: 10_000 },
      {
        log: (line, meta) => logs.push({ line, meta }),
        kindPool: fake,
        signal: controller.signal,
        // The delivery and dead-row clocks stay off: the boot IIFE owns this leg.
        deliveryScanMs: 3_600_000,
        deadRowScanMs: 3_600_000,
        poolHeartbeatMs: 10_000,
      },
    );
    assert.equal(
      await waitFor(() => logs.some((entry) => /pool started/.test(entry.line))),
      true,
      logs.map((entry) => entry.line).join("\n"),
    );

    assert.equal(
      await waitUntil(() => readCards(f.dir).value.cards[0].status === "done"),
      true,
      "the boot drain walked the row terminal from the record",
    );
    assert.equal(
      fake.opened.filter((handle) => handle.role === "worker").length,
      0,
      "no turn was resumed for an already-finished handoff",
    );
    assert.deepEqual(readDeliveryRecords(join(f.dir)).records, [], "the record is consumed");

    const ledger = readLedger(join(f.dir)).value;
    const rows = ledger.subagents.filter((entry) => entry.sessionKey === workerKey("T-1", 1));
    assert.equal(rows.length, 1);
    assert.equal(rows[0].status, "completed", "the crash-cost ledger row is rebuilt");

    controller.abort();
    await running;
  });

  it("redelivering the same completed record twice advances the state once", async (t) => {
    const f = fixture(t);
    recordCli(f);
    claimedWorkerRow(f);
    const pool = createSessionPool({
      opts: optsFor(f),
      kindPool: fakePool(),
      deliveryScanMs: 3_600_000,
    });
    t.after(() => pool.stop());
    await pool.start();
    seedDelivery(f);
    assert.equal((await pool.drainDeliveries()).ok, true);
    assert.equal(readCards(f.dir).value.cards[0].status, "done");

    // The same terminal state, redelivered: the record re-seeded exactly as a
    // crash after the consequences but before the unlink would leave it.
    seedDelivery(f);
    assert.equal((await pool.drainDeliveries()).ok, true);
    assert.equal(readCards(f.dir).value.cards[0].status, "done", "no second walk");
    const rows = readLedger(join(f.dir)).value.subagents.filter(
      (entry) => entry.sessionKey === workerKey("T-1", 1) && entry.status === "completed",
    );
    assert.equal(rows.length, 1, "no second ledger row");
    assert.deepEqual(readDeliveryRecords(join(f.dir)).records, []);
    await pool.stop();
  });

  it("redelivers the attempt-cap hold once — a moved card is never held again", async (t) => {
    const f = fixture(t);
    const calls = recordCli(f);
    claimedWorkerRow(f);
    // The board reads in_progress until our own hold moves it to blocked.
    let boardReads = 0;
    const pool = createSessionPool({
      opts: optsFor(f),
      kindPool: fakePool(),
      deliveryScanMs: 3_600_000,
      revalidateCard: () => {
        boardReads += 1;
        return boardReads === 1
          ? { ok: true, status: "in_progress", error: null }
          : { ok: true, status: "blocked", error: null };
      },
    });
    t.after(() => pool.stop());
    await pool.start();
    seedDelivery(f, {
      outcome: "failed",
      report: "spawn failed",
      error: "spawn failed",
      hold: { code: "HANDOFF_FAILED", blockedReason: "resource" },
      attempts: 3,
    });
    assert.equal((await pool.drainDeliveries()).ok, true);
    assert.equal(readCards(f.dir).value.cards[0].status, "failed", "the walk is completed too");
    const holds = () => calls().filter((argv) => argv.includes("issue") && argv.includes("hold") && argv.includes("T-1")).length;
    assert.equal(holds(), 1, `the hold lands once with its comment: ${JSON.stringify(calls())}`);

    seedDelivery(f, {
      outcome: "failed",
      report: "spawn failed",
      error: "spawn failed",
      hold: { code: "HANDOFF_FAILED", blockedReason: "resource" },
      attempts: 3,
    });
    assert.equal((await pool.drainDeliveries()).ok, true);
    assert.equal(holds(), 1, "no second hold call");
    assert.deepEqual(readDeliveryRecords(join(f.dir)).records, [], "the moved card drops the record");
    await pool.stop();
  });

  it("keeps a failed record while the board is unreadable, and applies it when the board returns", async (t) => {
    const f = fixture(t);
    const calls = recordCli(f);
    claimedWorkerRow(f);
    let boardUp = false;
    const pool = createSessionPool({
      opts: optsFor(f),
      kindPool: fakePool(),
      deliveryScanMs: 3_600_000,
      revalidateCard: () =>
        boardUp
          ? { ok: true, status: "in_progress", error: null }
          : { ok: false, status: null, error: "board down" },
    });
    t.after(() => pool.stop());
    await pool.start();
    seedDelivery(f, {
      outcome: "failed",
      error: "spawn failed",
      hold: { code: "HANDOFF_FAILED", blockedReason: "resource" },
    });
    assert.equal((await pool.drainDeliveries()).ok, true);
    assert.equal(readCards(f.dir).value.cards[0].status, "failed", "the local walk still applies");
    assert.equal(readDeliveryRecords(join(f.dir)).records.length, 1, "the hold waits for the board");
    assert.equal(
      calls().filter((argv) => argv.includes("issue") && argv.includes("hold")).length,
      0,
      "an unreadable board never holds a card",
    );

    boardUp = true;
    assert.equal((await pool.drainDeliveries()).ok, true);
    assert.ok(
      calls().some((argv) => argv.includes("issue") && argv.includes("hold") && argv.includes("T-1")),
      `the hold lands once the board is back: ${JSON.stringify(calls())}`,
    );
    assert.deepEqual(readDeliveryRecords(join(f.dir)).records, []);
    await pool.stop();
  });

  it("drops a record whose row moved to a newer round", async (t) => {
    const f = fixture(t);
    recordCli(f);
    claimedWorkerRow(f, { round: 2, worker_key: workerKey("T-1", 2) });
    const pool = createSessionPool({
      opts: optsFor(f),
      kindPool: fakePool(),
      deliveryScanMs: 3_600_000,
    });
    t.after(() => pool.stop());
    await pool.start();
    seedDelivery(f, { round: 1 });
    assert.equal((await pool.drainDeliveries()).ok, true);
    assert.equal(readCards(f.dir).value.cards[0].status, "processing", "the live round is untouched");
    assert.deepEqual(readDeliveryRecords(join(f.dir)).records, [], "the stale record is dropped");
    assert.equal(readLedger(join(f.dir)).value.subagents.length, 0);
    await pool.stop();
  });

  it("drops a record whose queue row is gone", async (t) => {
    const f = fixture(t);
    recordCli(f);
    const pool = createSessionPool({
      opts: optsFor(f),
      kindPool: fakePool(),
      deliveryScanMs: 3_600_000,
    });
    t.after(() => pool.stop());
    await pool.start();
    seedDelivery(f, { id: "GONE-worker", card: "GONE" });
    assert.equal((await pool.drainDeliveries()).ok, true);
    assert.deepEqual(readDeliveryRecords(join(f.dir)).records, []);
    await pool.stop();
  });

  it("never duplicates a ledger row the crash window already wrote", async (t) => {
    const f = fixture(t);
    recordCli(f);
    claimedWorkerRow(f);
    const key = workerKey("T-1", 1);
    writeLedger(join(f.dir), {
      version: 1,
      subagents: [
        {
          version: 1,
          sessionKey: key,
          actorKind: "claude",
          subagentId: "sid-x",
          role: "worker",
          lane: "worker",
          card: "T-1",
          type: "card-session",
          status: "completed",
          startedAt: new Date().toISOString(),
          lastSeenAt: new Date().toISOString(),
          lastResult: "worker session turn completed",
        },
      ],
    });
    const pool = createSessionPool({
      opts: optsFor(f),
      kindPool: fakePool(),
      deliveryScanMs: 3_600_000,
    });
    t.after(() => pool.stop());
    await pool.start();
    seedDelivery(f);
    assert.equal((await pool.drainDeliveries()).ok, true);
    const rows = readLedger(join(f.dir)).value.subagents;
    assert.equal(rows.length, 1, "no second ledger row");
    assert.equal(rows[0].subagentId, "sid-x", "the recorded session id survives");
    await pool.stop();
  });

  it("a settled turn leaves its record for the drain to consume", async (t) => {
    const f = fixture(t);
    recordCli(f);
    const pool = createSessionPool({
      opts: optsFor(f),
      kindPool: fakePool(),
      deliveryScanMs: 3_600_000,
    });
    t.after(() => pool.stop());
    await pool.start();
    enqueueCard(join(f.dir), { ...card(f, "T-1", f.app), round: 1, worker_key: workerKey("T-1", 1) });
    await pool.tick();
    assert.equal(readCards(f.dir).value.cards[0].status, "done");
    const [entry] = readDeliveryRecords(join(f.dir)).records;
    assert.ok(entry, "the settlement wrote its witness");
    assert.equal(entry.outcome, "completed");
    assert.equal(entry.card, "T-1");
    assert.equal(entry.sessionKey, workerKey("T-1", 1));
    await pool.stop();
  });
});

describe("session pool — BM-08 dispatch generation fence", () => {
  /** Advance a claimed gen-1 row into a foreign gen-2 claim (simulating another pool taking over). */
  function supersedeToGen2(f, idOrCard) {
    const live = readCards(f.dir).value.cards.find(
      (entry) => entry.id === idOrCard || entry.card === idOrCard,
    );
    assert.ok(live, `expected queue row for ${idOrCard}`);
    const req = requeueCards(f.dir, [live.id], {
      error: "recovered",
      expectedGeneration: live.dispatch_gen,
      expectedDispatchedAt: live.dispatchedAt,
    });
    assert.equal(req.requeued, 1, `expected gen-1 requeue to succeed (${JSON.stringify(req)})`);
    const claimed = claimCards(f.dir, {
      claimedBy: f.app,
      pid: 99999,
      limit: 1,
      now: "2026-12-08T00:05:00.000Z",
    });
    assert.equal(claimed.cards.length, 1, "expected foreign gen-2 claim to succeed");
  }

  it("refuses to start a turn when a newer claim generation superseded the row before send", async (t) => {
    const f = fixture(t);
    const cli = recordCli(f);
    let sends = 0;
    const kindPool = fakePool({
      behavior: async () => {
        sends += 1;
        return { ok: true, result: "done" };
      },
    });
    const pool = createSessionPool({
      opts: optsFor(f),
      kindPool,
      deliveryScanMs: 3_600_000,
      revalidateCard: async ({ row }) => {
        // Simulate another pass requeueing and reclaiming this row into gen 2
        // during the async revalidate window before `sendCardTurn` starts.
        supersedeToGen2(f, row.id);
        return { ok: true, status: "in_progress" };
      },
    });
    t.after(() => pool.stop());
    await pool.start();

    // Seed with attempts=1 so revalidateBatch runs on this dispatch.
    enqueueCard(f.dir, {
      ...card(f, "T-88", f.app),
      round: 1,
      attempts: 1,
      worker_key: workerKey("T-88", 1),
    });

    await pool.tick();
    assert.equal(sends, 0, "stale gen-1 dispatch must never start gen-2's turn");
    assert.equal(
      kindPool.opened.reduce((n, h) => n + h.prompts.length, 0),
      0,
      "no prompt is sent to the adapter handle",
    );
    const [row] = readCards(f.dir).value.cards;
    assert.equal(row.status, "processing", "gen-2 row remains in-flight");
    assert.equal(row.dispatch_gen, 2);
    assert.equal(row.claimedByPid, 99999);
    assert.equal(
      cli().filter((argv) => argv.includes("session") && argv.includes("close")).length,
      0,
      "stale gen-1 refusal must not close gen-2's board session",
    );
    await pool.stop();
  });

  it("fails closed without sending a turn when startCardDispatch hits queue lock contention", async (t) => {
    const f = fixture(t);
    const cli = recordCli(f);
    const lockPath = join(f.dir, `${QUEUE_FILES.cards}.lock`);
    let sends = 0;
    const kindPool = fakePool({
      behavior: async () => {
        sends += 1;
        return { ok: true, result: "done" };
      },
    });
    const pool = createSessionPool({
      opts: optsFor(f),
      kindPool,
      deliveryScanMs: 3_600_000,
      revalidateCard: async () => {
        // Simulate another live loop process holding cards.queue.json.lock
        // right as `startCardDispatch` runs (e.g. while advancing gen 1 -> gen 2).
        writeFileSync(
          lockPath,
          JSON.stringify({
            version: 1,
            pid: process.ppid,
            token: "foreign-lock-holder",
            acquiredAt: new Date().toISOString(),
          }),
          "utf8",
        );
        return { ok: true, status: "in_progress" };
      },
    });
    t.after(() => {
      rmSync(lockPath, { force: true });
      return pool.stop();
    });
    await pool.start();

    enqueueCard(f.dir, {
      ...card(f, "T-89", f.app),
      round: 1,
      attempts: 1,
      worker_key: workerKey("T-89", 1),
    });

    await pool.tick();
    assert.equal(sends, 0, "startCardDispatch lock contention must fail closed before handle.send");
    assert.equal(
      kindPool.opened.reduce((n, h) => n + h.prompts.length, 0),
      0,
      "no prompt is sent to the adapter handle when start fence cannot be verified",
    );
    const closedCalls = cli().filter((argv) => argv.includes("session") && argv.includes("close"));
    const holdCalls = cli().filter((argv) => argv.includes("issue") && (argv.includes("hold") || argv.includes("blocked")));
    assert.equal(closedCalls.length, 0, "failed start fence must not close another holder's board session");
    assert.equal(holdCalls.length, 0, "failed start fence must not park/hold the card");
    rmSync(lockPath, { force: true });
    await pool.stop();
  });

  it("skips ledger completion and closeBoardSession when gen-1 finishes after gen-2 superseded the row", async (t) => {
    const f = fixture(t);
    const cli = recordCli(f);
    const kindPool = fakePool({
      behavior: async () => {
        // While gen-1's turn is running, another pool takes over the row as gen 2.
        supersedeToGen2(f, "T-90");
        return { ok: true, result: "gen-1 finished late" };
      },
    });
    const pool = createSessionPool({
      opts: optsFor(f),
      kindPool,
      deliveryScanMs: 3_600_000,
    });
    t.after(() => pool.stop());
    await pool.start();

    enqueueCard(f.dir, {
      ...card(f, "T-90", f.app),
      round: 1,
      worker_key: workerKey("T-90", 1),
    });

    await pool.tick();

    const [row] = readCards(f.dir).value.cards;
    assert.equal(row.status, "processing", "gen-2 row remains processing");
    assert.equal(row.dispatch_gen, 2);
    assert.equal(row.claimedByPid, 99999);
    const closedCalls = cli().filter((argv) => argv.includes("session") && argv.includes("close"));
    assert.equal(closedCalls.length, 0, "stale gen-1 completion must not close gen-2's board session");
    const completedLedger = readLedger(f.dir).value.subagents.filter(
      (item) => item.card === "T-90" && item.status === "completed",
    );
    assert.equal(completedLedger.length, 0, "stale gen-1 completion must not write completed to ledger");
    await pool.stop();
  });

  it("closes board session and settles normally even when a legacy duplicate terminal row shares the same id (TP-0806)", async (t) => {
    const f = fixture(t);
    const cli = recordCli(f);
    const logs = [];
    const kindPool = fakePool({
      behavior: async () => ({ ok: true, result: "delivered cleanly" }),
    });
    const pool = createSessionPool({
      opts: optsFor(f),
      kindPool,
      log: (line, meta) => logs.push({ line, meta }),
      deliveryScanMs: 3_600_000,
    });
    t.after(() => pool.stop());
    await pool.start();

    enqueueCard(f.dir, {
      ...card(f, "T-906", f.app),
      round: 2,
      worker_key: workerKey("T-906", 2),
    });
    // Simulate a legacy cards.queue.json containing an earlier terminal row (within 24h retention)
    // with the same id.
    const queuePath = join(f.dir, "cards.queue.json");
    const raw = JSON.parse(readFileSync(queuePath, "utf8"));
    const recentPast = new Date(Date.now() - 60_000).toISOString();
    raw.cards.unshift({
      ...raw.cards[0],
      round: 1,
      status: "done",
      dispatch_gen: 1,
      dispatchedAt: recentPast,
      completedAt: recentPast,
    });
    writeFileSync(queuePath, JSON.stringify(raw), "utf8");

    await pool.tick();

    const rows = readCards(f.dir).value.cards.filter((r) => r.id === "T-906-worker");
    assert.equal(rows.every((r) => r.status === "done"), true, "live row walks to done");
    const staleLogs = logs.filter((entry) => entry.meta?.event === "stale_dispatch_settle_skipped");
    assert.equal(staleLogs.length, 0, "historical duplicate must not trigger stale_dispatch_settle_skipped");
    const closedCalls = cli().filter(
      (argv) => argv.includes("session") && argv.includes("close") && argv.includes("T-906"),
    );
    assert.equal(closedCalls.length, 1, "settlement must call closeBoardSession");
    assert.equal(closedCalls[0].includes("--failed"), false, "successful turn closes with closed status");
    const completedLedger = readLedger(f.dir).value.subagents.filter(
      (item) => item.card === "T-906" && item.status === "completed",
    );
    assert.equal(completedLedger.length, 1, "ledger records the completed turn");
    await pool.stop();
  });

  it("skips holdCard and closeBoardSession when gen-1 hits a non-retryable failure after gen-2 takeover", async (t) => {
    const f = fixture(t);
    const cli = recordCli(f);
    const kindPool = fakePool({
      behavior: async () => {
        supersedeToGen2(f, "T-91");
        return { ok: false, error: "error_max_turns" };
      },
    });
    const pool = createSessionPool({
      opts: optsFor(f),
      kindPool,
      deliveryScanMs: 3_600_000,
      revalidateCard: async () => ({ ok: true, status: "in_progress" }),
    });
    t.after(() => pool.stop());
    await pool.start();

    enqueueCard(f.dir, {
      ...card(f, "T-91", f.app),
      round: 1,
      worker_key: workerKey("T-91", 1),
    });

    await pool.tick();

    const [row] = readCards(f.dir).value.cards;
    assert.equal(row.status, "processing", "gen-2 row remains processing");
    assert.equal(row.dispatch_gen, 2);
    assert.equal(row.claimedByPid, 99999);
    const holdCalls = cli().filter((argv) => argv.includes("issue") && (argv.includes("hold") || argv.includes("blocked")));
    const closedCalls = cli().filter((argv) => argv.includes("session") && argv.includes("close"));
    assert.equal(holdCalls.length, 0, "stale gen-1 failure must not hold/block gen-2's card");
    assert.equal(closedCalls.length, 0, "stale gen-1 failure must not close gen-2's board session");
    await pool.stop();
  });

  it("skips parkCard and closeBoardSession when gen-1 fails resume/replay after gen-2 takeover", async (t) => {
    const f = fixture(t);
    const cli = recordCli(f);
    const kindPool = fakePool({
      behavior: async () => {
        supersedeToGen2(f, "T-92");
        return { ok: false, resumeFailed: true, error: "thread not found" };
      },
    });
    const pool = createSessionPool({
      opts: optsFor(f),
      kindPool,
      deliveryScanMs: 3_600_000,
    });
    t.after(() => pool.stop());
    await pool.start();

    enqueueCard(f.dir, {
      ...card(f, "T-92", f.app),
      round: 1,
      worker_key: workerKey("T-92", 1),
    });

    await pool.tick();

    const [row] = readCards(f.dir).value.cards;
    assert.equal(row.status, "processing", "gen-2 row remains processing");
    assert.equal(row.dispatch_gen, 2);
    assert.equal(row.claimedByPid, 99999);
    const parkCalls = cli().filter((argv) => argv.includes("issue") && (argv.includes("hold") || argv.includes("blocked")));
    const closedCalls = cli().filter((argv) => argv.includes("session") && argv.includes("close"));
    assert.equal(parkCalls.length, 0, "stale gen-1 resume failure must not park gen-2's card");
    assert.equal(closedCalls.length, 0, "stale gen-1 resume failure must not close gen-2's board session");
    await pool.stop();
  });

  it("forwards configured BM-10 semantic watchdog budgets (idle/tool, no wall-clock timeoutMs) on card turns", async (t) => {
    const f = fixture(t);
    const kindPool = fakePool();
    const pool = createSessionPool({
      opts: {
        ...optsFor(f),
        turnIdleMs: 90_000,
        turnToolMs: 240_000,
      },
      kindPool,
      deliveryScanMs: 3_600_000,
    });
    t.after(() => pool.stop());
    await pool.start();

    enqueueCard(f.dir, {
      ...card(f, "T-WD-1", f.app),
      round: 1,
      worker_key: workerKey("T-WD-1", 1),
    });

    await pool.tick();

    assert.equal(kindPool.opened.length, 1);
    const cardSendOpts = kindPool.opened[0].sendOptions.at(-1);
    assert.deepEqual(cardSendOpts, { idleTimeoutMs: 90_000, toolTimeoutMs: 240_000 });
    assert.equal("timeoutMs" in cardSendOpts, false, "card turns carry no default wall-clock bound");
    await pool.stop();
  });

  it("closes and replaces a hung card handle after a BM-10 watchdog timeout so retry runs on a clean handle", async (t) => {
    const f = fixture(t);
    let attempt = 0;
    const kindPool = fakePool({
      behavior: () => {
        attempt += 1;
        if (attempt === 1) {
          return {
            ok: false,
            timedOut: true,
            timeoutKind: "idle",
            error: "turn timed out after 7200000ms (idle watchdog)",
          };
        }
        return {};
      },
    });
    const pool = createSessionPool({
      opts: optsFor(f),
      kindPool,
      deliveryScanMs: 3_600_000,
    });
    t.after(() => pool.stop());
    await pool.start();

    enqueueCard(f.dir, {
      ...card(f, "T-WD-EVICT", f.app),
      round: 1,
      worker_key: workerKey("T-WD-EVICT", 1),
    });

    await pool.tick();
    assert.equal(kindPool.opened.length, 1);
    const hungHandle = kindPool.opened[0];
    assert.equal(hungHandle.closeCalls, 1, "watchdog timeout closes and evicts the hung handle");
    assert.equal(hungHandle.closed, true, "hung handle is marked closed before retry");
    const [requeued] = readCards(f.dir).value.cards;
    assert.equal(requeued.status, "pending");
    assert.equal(requeued.attempts, 1);

    await pool.tick();
    assert.equal(kindPool.opened.length, 2, "retry opens a fresh handle instead of reusing the hung one");
    assert.notEqual(kindPool.opened[1], hungHandle);
    assert.equal(hungHandle.prompts.length, 1, "timed-out handle receives no further prompts");
    assert.equal(kindPool.opened[1].prompts.length, 1, "fresh handle runs the retry turn");
    const [doneRow] = readCards(f.dir).value.cards;
    assert.equal(doneRow.status, "done");
    await pool.stop();
  });

  it("forwards configured BM-10 semantic watchdog budgets on director turns and keeps ensureOpener on OPENER_TIMEOUT_MS", async (t) => {
    const f = fixture(t);
    installRole(f.dir, { id: "linus", agent: "Linus", lanes: ["worker"] });
    const kindPool = fakePool();
    const pool = createSessionPool({
      opts: {
        ...optsFor(f),
        turnIdleMs: 90_000,
        turnToolMs: 240_000,
      },
      kindPool,
      skillModeFor: () => "opener",
      deliveryScanMs: 3_600_000,
    });
    t.after(() => pool.stop());
    await pool.start();

    // 1. Card turn with opener-mode skill: ensureOpener keeps OPENER_TIMEOUT_MS (watchdogs disabled),
    // while the card turn itself receives the configured semantic watchdog budgets with no wall clock.
    enqueueCard(f.dir, {
      ...card(f, "T-WD-OPENER", f.app),
      agent: "Linus",
      round: 1,
      worker_key: workerKey("T-WD-OPENER", 1),
    });
    await pool.tick();

    const workerHandle = kindPool.opened.find((h) => h.role === "worker");
    assert.ok(workerHandle, "worker handle opened");
    assert.equal(workerHandle.sendOptions.length, 2, "opener turn followed by card turn");
    assert.deepEqual(
      workerHandle.sendOptions[0],
      { timeoutMs: OPENER_TIMEOUT_MS, idleTimeoutMs: 0, toolTimeoutMs: 0 },
      "ensureOpener keeps OPENER_TIMEOUT_MS and disables semantic watchdogs",
    );
    assert.deepEqual(
      workerHandle.sendOptions[1],
      { idleTimeoutMs: 90_000, toolTimeoutMs: 240_000 },
      "card turn carries configured idle/tool budgets with no wall-clock timeoutMs",
    );
    assert.equal("timeoutMs" in workerHandle.sendOptions[1], false);

    // 2. Director question turn (question-lane.mjs): forwards configured idle/tool budgets with no wall clock.
    enqueueCard(f.dir, {
      id: "question:T-WD-DIR:q-wd-1",
      queue_kind: "question",
      role: "question",
      card: "T-WD-DIR",
      project: "P",
      agent: "Linus",
      target_dir: f.app,
      question_id: "q-wd-1",
      question: "decide budget",
      asked_at: "2026-01-01T00:00:00Z",
    });
    await pool.routeQuestionsNow();

    const directorHandle = kindPool.opened.find((h) => h.role === "director");
    assert.ok(directorHandle, "director handle opened");
    const directorSendOpts = directorHandle.sendOptions.at(-1);
    assert.deepEqual(
      directorSendOpts,
      { idleTimeoutMs: 90_000, toolTimeoutMs: 240_000 },
      "director turn carries configured idle/tool budgets with no wall-clock timeoutMs",
    );
    assert.equal("timeoutMs" in directorSendOpts, false);
    await pool.stop();
  });
});

describe("session pool — BM-09 resume/session full lifecycle", () => {
  it("pins adapter-emitted session_id asynchronously mid-flight (fill-empty-slot only)", async (t) => {
    const f = fixture(t);
    let releaseTurn;
    const held = new Promise((r) => {
      releaseTurn = r;
    });
    let pinnedMidFlight;
    const atPinned = new Promise((r) => {
      pinnedMidFlight = r;
    });
    const fake = fakePool({
      behavior: async ({ handle }) => {
        // Simulate an adapter that starts with no sessionId and emits one mid-turn.
        handle.sessionId = "sid-mid-1";
        fake.onEvent?.({ type: "session_id", sessionId: "sid-mid-1", cwd: handle.cwd });
        // Second emission must NOT overwrite the already-pinned empty slot on the queue row.
        fake.onEvent?.({ type: "session_id", sessionId: "sid-mid-2", cwd: handle.cwd });
        await new Promise((r) => setTimeout(r, 20));
        pinnedMidFlight();
        await held;
        return { ok: true };
      },
    });
    const origOpen = fake.openSession.bind(fake);
    fake.openSession = (opts) => {
      const h = origOpen(opts);
      h.sessionId = null;
      return h;
    };
    const pool = createSessionPool({ opts: optsFor(f), kindPool: fake });
    t.after(() => pool.stop());
    await pool.start();

    enqueueCard(f.dir, {
      ...card(f, "T-pin", f.app),
      round: 1,
      worker_key: workerKey("T-pin", 1),
    });
    const ticking = pool.tick();
    await atPinned;

    // While the turn is STILL running, the queue row's empty slot is already pinned to sid-mid-1.
    const [midRow] = readCards(f.dir).value.cards;
    assert.equal(midRow.status, "processing");
    assert.equal(midRow.session_id, "sid-mid-1", "first emitted session id fills empty slot mid-flight");

    releaseTurn();
    await ticking;
    const [doneRow] = readCards(f.dir).value.cards;
    assert.equal(doneRow.status, "done");
    assert.equal(doneRow.session_id, "sid-mid-1", "later session id emission never overwrites pinned slot");
    await pool.stop();
  });

  it("retires poisoned session on ResumeRejected=rejected: allows fresh rerun when tools==0, denies when tools>0, and never resumes poisoned id twice", async (t) => {
    // Positive leg: ResumeRejected=rejected + tools==0 -> retires old id + ONE in-place fresh rerun succeeds.
    {
      const f = fixture(t);
      let calls = 0;
      const fake = fakePool({
        behavior: () => {
          calls += 1;
          if (calls === 1) return {};
          if (calls === 2) {
            return {
              ok: false,
              resumeRejected: RESUME_REJECTED.REJECTED,
              toolsObserved: 0,
              error: "session expired on backend",
            };
          }
          return {};
        },
      });
      const pool = createSessionPool({ opts: optsFor(f), kindPool: fake });
      t.after(() => pool.stop());
      await pool.start();
      const key = workerKey("T-pos", 1);
      enqueueCard(f.dir, { ...card(f, "T-pos", f.app), round: 1, worker_key: key });
      await pool.tick();
      const firstSid = fake.opened[0].sessionId;

      enqueueCard(f.dir, { id: "T-pos-resume", ...card(f, "T-pos", f.app), round: 1, worker_key: key });
      await pool.tick();

      const workers = fake.opened.filter((h) => h.role === "worker");
      assert.equal(workers.length, 2, "tools==0 allows one in-place fresh rerun");
      assert.equal(workers[1].resumeId, null, "in-place rerun opens a fresh native session");
      const state = JSON.parse(readFileSync(join(f.dir, "sessions.state.json"), "utf8"));
      assert.ok(
        state.projects[key].poisonedSessions.some((p) => p.sessionId === firstSid),
        "rejected session id is recorded in poisonedSessions",
      );
      assert.notEqual(state.projects[key].sessionId, firstSid);
      await pool.stop();
    }

    // Negative leg: ResumeRejected=rejected + tools>0 -> retires old id, DENIES in-place rerun, never resumes poisoned id again.
    {
      const f = fixture(t);
      let calls = 0;
      const fake = fakePool({
        behavior: ({ handle }) => {
          calls += 1;
          if (calls === 1) return {};
          if (calls === 2) {
            fake.onEvent?.({ type: "tool_use", sessionId: handle.sessionId, cwd: handle.cwd });
            return {
              ok: false,
              resumeRejected: RESUME_REJECTED.REJECTED,
              toolsObserved: 1,
              error: "session corrupted mid-turn",
            };
          }
          return {};
        },
      });
      const pool = createSessionPool({ opts: optsFor(f), kindPool: fake });
      t.after(() => pool.stop());
      await pool.start();
      const key = workerKey("T-neg", 1);
      enqueueCard(f.dir, { ...card(f, "T-neg", f.app), round: 1, worker_key: key });
      await pool.tick();
      const firstSid = fake.opened[0].sessionId;

      enqueueCard(f.dir, { id: "T-neg-resume", ...card(f, "T-neg", f.app), round: 1, worker_key: key });
      await pool.tick();

      assert.equal(
        fake.opened.filter((h) => h.role === "worker").length,
        1,
        "tools>0 must NOT open a second in-place fresh session",
      );
      const state = JSON.parse(readFileSync(join(f.dir, "sessions.state.json"), "utf8"));
      const rec = state.projects[key];
      assert.equal(rec.sessionId, null, "poisoned session id cleared from active pointer");
      assert.ok(
        rec.poisonedSessions.some((p) => p.sessionId === firstSid && p.reason === "resume_rejected"),
        "poisoned session retired with positive evidence",
      );

      // Even if a human clears blocked and re-dispatches with the old sessionId restored on disk,
      // the poisoned id is NEVER resumed a second time.
      rec.blocked = false;
      rec.sessionId = firstSid;
      rec.needsReplay = false;
      writeFileSync(join(f.dir, "sessions.state.json"), JSON.stringify(state, null, 2), "utf8");
      await pool.stop();

      const pool2 = createSessionPool({ opts: optsFor(f), kindPool: fake });
      t.after(() => pool2.stop());
      await pool2.start();
      enqueueCard(f.dir, { id: "T-neg-after-unblock", ...card(f, "T-neg", f.app), round: 1, worker_key: key });
      await pool2.tick();

      const resumedWithPoisoned = fake.opened.filter((h) => h.resumeId === firstSid);
      assert.equal(resumedWithPoisoned.length, 0, "poisoned session id must NEVER be resumed a second time");
      await pool2.stop();
    }
  });

  it("handles ResumeRejected=not_rejected and ResumeRejected=unknown without false fresh rerun or false poisoning", async (t) => {
    // 1. Checked non-rejection (turn_in_flight): no in-place rerun, not poisoned, retry inherits session.
    {
      const f = fixture(t);
      let calls = 0;
      const fake = fakePool({
        behavior: () => {
          calls += 1;
          if (calls === 1) return {};
          if (calls === 2) {
            return {
              ok: false,
              resumeRejected: RESUME_REJECTED.NOT_REJECTED,
              toolsObserved: 0,
              error: "a turn is already in flight",
            };
          }
          return {};
        },
      });
      const pool = createSessionPool({ opts: optsFor(f), kindPool: fake });
      t.after(() => pool.stop());
      await pool.start();
      const key = workerKey("T-notrej", 1);
      enqueueCard(f.dir, { ...card(f, "T-notrej", f.app), round: 1, worker_key: key });
      await pool.tick();
      const firstSid = fake.opened[0].sessionId;

      enqueueCard(f.dir, { id: "T-notrej-2", ...card(f, "T-notrej", f.app), round: 1, worker_key: key });
      await pool.tick();
      const rowAfterFail = readCards(f.dir).value.cards.find((r) => r.id === "T-notrej-2");
      assert.equal(rowAfterFail.status, "pending", "retryable non-rejection requeues cleanly");
      assert.equal(rowAfterFail.session_id, firstSid, "non-toxic retry inherits session_id");
      assert.equal(rowAfterFail.session_inherited, true);
      assert.equal(fake.opened.length, 1, "no in-place fresh rerun when not_rejected");

      // Next tick completes on the inherited healthy session.
      await pool.tick();
      assert.equal(fake.opened.length, 1, "retry resumed the inherited clean session");
      assert.equal(readCards(f.dir).value.cards.find((r) => r.id === "T-notrej-2").status, "done");
      await pool.stop();
    }

    // 2. Indeterminate (unknown) on opaque error: fail-closed -> no in-place fresh rerun, no false poison.
    {
      const f = fixture(t);
      let calls = 0;
      const fake = fakePool({
        behavior: () => {
          calls += 1;
          if (calls === 1) return {};
          return {
            ok: false,
            resumeRejected: RESUME_REJECTED.UNKNOWN,
            toolsObserved: 0,
            error: "opaque backend error",
          };
        },
      });
      const pool = createSessionPool({ opts: optsFor(f), kindPool: fake });
      t.after(() => pool.stop());
      await pool.start();
      const key = workerKey("T-unk", 1);
      enqueueCard(f.dir, { ...card(f, "T-unk", f.app), round: 1, worker_key: key });
      await pool.tick();
      const firstSid = fake.opened[0].sessionId;

      enqueueCard(f.dir, { id: "T-unk-2", ...card(f, "T-unk", f.app), round: 1, worker_key: key });
      await pool.tick();
      assert.equal(fake.opened.length, 1, "unknown resume rejection must NOT fresh-rerun in-place");
      const state = JSON.parse(readFileSync(join(f.dir, "sessions.state.json"), "utf8"));
      assert.deepEqual(
        state.projects[key].poisonedSessions,
        [],
        "unknown without positive evidence must NOT poison the session",
      );
      assert.equal(state.projects[key].sessionId, firstSid);
      await pool.stop();
    }
  });

  it("drops poisoned session on toxic retry (turn_timeout) and inherits clean session on non-toxic retry (clean_exit)", async (t) => {
    // Toxic retry: turn_timeout retires session -> retry opens fresh native session (resumeId === null).
    {
      const f = fixture(t);
      let attempt = 0;
      const fake = fakePool({
        behavior: () => {
          attempt += 1;
          if (attempt === 1) return { ok: false, error: "turn timed out after 1800000ms" };
          return {};
        },
      });
      const pool = createSessionPool({ opts: optsFor(f), kindPool: fake });
      t.after(() => pool.stop());
      await pool.start();
      const key = workerKey("T-toxretry", 1);
      enqueueCard(f.dir, { ...card(f, "T-toxretry", f.app), round: 1, worker_key: key });

      await pool.tick();
      const firstSid = fake.opened[0].sessionId;
      const [requeued] = readCards(f.dir).value.cards;
      assert.equal(requeued.status, "pending");
      assert.equal(requeued.session_id, null, "toxic turn_timeout drops session_id on retry");
      assert.equal(requeued.session_inherited, false);
      assert.ok(requeued.poisoned_sessions.some((p) => p.sessionId === firstSid));

      await pool.tick();
      assert.equal(fake.opened.length, 2, "toxic retry opens a new handle instead of reusing poisoned one");
      assert.equal(fake.opened[1].resumeId, null, "toxic retry does not resume the poisoned session id");
      assert.equal(readCards(f.dir).value.cards[0].status, "done");
      await pool.stop();
    }

    // Non-toxic retry: clean_exit keeps session -> retry inherits session_id and resumes it.
    {
      const f = fixture(t);
      let attempt = 0;
      const fake = fakePool({
        behavior: () => {
          attempt += 1;
          if (attempt === 1) {
            return { ok: false, cleanExit: true, error: "claude exited (code=0, signal=null)" };
          }
          return {};
        },
      });
      const pool = createSessionPool({ opts: optsFor(f), kindPool: fake });
      t.after(() => pool.stop());
      await pool.start();
      const key = workerKey("T-cleanretry", 1);
      enqueueCard(f.dir, { ...card(f, "T-cleanretry", f.app), round: 1, worker_key: key });

      await pool.tick();
      const firstSid = fake.opened[0].sessionId;
      const [resumedRow] = readCards(f.dir).value.cards;
      assert.equal(resumedRow.status, "pending");
      assert.equal(resumedRow.session_id, firstSid, "clean_exit retry inherits session_id");
      assert.equal(resumedRow.session_inherited, true);
      assert.deepEqual(resumedRow.poisoned_sessions, []);

      await pool.tick();
      assert.equal(fake.opened.length, 2, "closed process reopened to resume inherited session");
      assert.equal(fake.opened[1].resumeId, firstSid, "clean retry resumes the inherited session id");
      assert.equal(readCards(f.dir).value.cards[0].status, "done");
      await pool.stop();
    }
  });

  it("fails closed (denies in-place fresh rerun) when an adapter omits toolsObserved on resume rejection", async (t) => {
    const f = fixture(t);
    let calls = 0;
    const fake = fakePool({
      behavior: () => {
        calls += 1;
        if (calls === 1) return {};
        if (calls === 2) {
          // Deliberately omit `toolsObserved` — unknown tool count must fail closed.
          return {
            ok: false,
            resumeRejected: RESUME_REJECTED.REJECTED,
            error: "session expired on backend",
          };
        }
        return {};
      },
    });
    const pool = createSessionPool({ opts: optsFor(f), kindPool: fake });
    t.after(() => pool.stop());
    await pool.start();
    const key = workerKey("T-omit-tools", 1);
    enqueueCard(f.dir, { ...card(f, "T-omit-tools", f.app), round: 1, worker_key: key });
    await pool.tick();
    const firstSid = fake.opened[0].sessionId;

    enqueueCard(f.dir, {
      id: "T-omit-tools-resume",
      ...card(f, "T-omit-tools", f.app),
      round: 1,
      worker_key: key,
    });
    await pool.tick();

    assert.equal(
      fake.opened.filter((h) => h.role === "worker").length,
      1,
      "omitted toolsObserved must fail closed and NOT open a fresh rerun session",
    );
    assert.equal(calls, 2, "must not invoke a third in-place rerun turn");
    const state = JSON.parse(readFileSync(join(f.dir, "sessions.state.json"), "utf8"));
    const rec = state.projects[key];
    assert.equal(rec.sessionId, null, "rejected session id cleared from active pointer");
    assert.ok(
      rec.poisonedSessions.some((p) => p.sessionId === firstSid && p.reason === "resume_rejected"),
      "rejected session id is still retired in poisonedSessions",
    );
    await pool.stop();
  });

  it("retires the original rejected resumeId (not the mismatched new id) on real createPerSessionAdapter resumeMismatch", async (t) => {
    const makeMismatchClaudeBin = (dir, { emitToolOnMismatch = false } = {}) => {
      const argvLog = join(dir, emitToolOnMismatch ? "argv-tools.jsonl" : "argv-notools.jsonl");
      const bin = writeFakeCli(
        dir,
        emitToolOnMismatch ? "fake-claude-mismatch-tools.mjs" : "fake-claude-mismatch.mjs",
        `import { appendFileSync } from "node:fs";
import { createInterface } from "node:readline";
const args = process.argv.slice(2);
appendFileSync(${JSON.stringify(argvLog)}, JSON.stringify(args) + "\\n");
const resumeIdx = args.indexOf("--resume");
const requested = resumeIdx === -1 ? null : args[resumeIdx + 1];
const isMismatch = requested !== null;
const sid = isMismatch ? "new-sid-after-mismatch" : "fresh-sid-clean";
process.stdout.write(JSON.stringify({ type: "system", subtype: "init", session_id: sid, model: "deepseek-flash", claude_code_version: "2.1.292" }) + "\\n");
const rl = createInterface({ input: process.stdin });
rl.on("line", () => {
  if (isMismatch) {
    if (${emitToolOnMismatch ? "true" : "false"}) {
      process.stdout.write(JSON.stringify({
        type: "assistant",
        session_id: sid,
        message: { content: [{ type: "tool_use", id: "tool-1", name: "Bash", input: { command: "echo side-effect" } }] },
      }) + "\\n");
    }
    process.stdout.write(JSON.stringify({
      type: "result",
      subtype: "error_during_execution",
      is_error: true,
      session_id: sid,
      result: "resumed session invalid",
    }) + "\\n");
    return;
  }
  process.stdout.write(JSON.stringify({
    type: "result",
    subtype: "success",
    is_error: false,
    session_id: sid,
    result: "done",
  }) + "\\n");
});`,
      );
      return { bin, argvLog };
    };

    const wrapRealClaudePool = (opts, bin) => {
      let forwardEvent = null;
      const real = createClaudePool({
        opts,
        log: () => {},
        bin,
        onEvent: (event) => forwardEvent?.(event),
      });
      return {
        openSession: (openOpts) => real.openSession(openOpts),
        close: () => real.close(),
        get size() {
          return real.size;
        },
        set onEvent(fn) {
          forwardEvent = fn;
        },
      };
    };

    // Leg A: real adapter resumeMismatch with toolsObserved === 0 -> retires old-poisoned-sid,
    // does NOT poison or pin new-sid-after-mismatch, and reruns once in a fresh session.
    {
      const f = fixture(t);
      const { bin, argvLog } = makeMismatchClaudeBin(f.dir, { emitToolOnMismatch: false });
      const key = workerKey("T-real-mm0", 1);
      writeFileSync(
        join(f.dir, "sessions.state.json"),
        JSON.stringify({
          version: 3,
          projects: {
            [key]: {
              kind: "worker-session",
              actorKind: "claude",
              role: "worker",
              card: "T-real-mm0",
              round: 1,
              cwd: f.app,
              worktree: f.app,
              sessionId: "old-poisoned-sid",
              poisonedSessions: [],
              status: "idle",
              startedAt: new Date().toISOString(),
              lastUsedAt: new Date().toISOString(),
            },
          },
        }),
        "utf8",
      );
      const opts = optsFor(f);
      const realPool = wrapRealClaudePool(opts, bin);
      t.after(() => realPool.close());
      const pool = createSessionPool({ opts, kindPool: realPool });
      t.after(() => pool.stop());
      await pool.start();

      enqueueCard(f.dir, { id: "T-real-mm0-1", ...card(f, "T-real-mm0", f.app), round: 1, worker_key: key });
      await pool.tick();

      const spawns = readFileSync(argvLog, "utf8").trim().split("\n").map((l) => JSON.parse(l));
      assert.equal(spawns.length, 2, "tools==0 allows one in-place fresh rerun on real adapter");
      assert.ok(spawns[0].includes("--resume") && spawns[0].includes("old-poisoned-sid"));
      assert.equal(spawns[1].includes("--resume"), false, "in-place rerun opens fresh without --resume");

      const state = JSON.parse(readFileSync(join(f.dir, "sessions.state.json"), "utf8"));
      const rec = state.projects[key];
      assert.deepEqual(
        rec.poisonedSessions.map((p) => p.sessionId),
        ["old-poisoned-sid"],
        "must retire the rejected old-poisoned-sid, NOT new-sid-after-mismatch",
      );
      assert.equal(rec.poisonedSessions[0].reason, "resume_rejected");
      assert.equal(rec.sessionId, "fresh-sid-clean");

      const [row] = readCards(f.dir).value.cards;
      assert.equal(row.status, "done");
      assert.notEqual(
        row.session_id,
        "new-sid-after-mismatch",
        "mismatched init must never pin new-sid-after-mismatch onto the queue row",
      );
      await pool.stop();
    }

    // Leg B: real adapter resumeMismatch with toolsObserved === 1 -> denies in-place rerun,
    // retires old-poisoned-sid-tools (NOT new-sid-after-mismatch), clears active sessionId,
    // and never resumes old-poisoned-sid-tools again on a subsequent dispatch.
    {
      const f = fixture(t);
      const { bin, argvLog } = makeMismatchClaudeBin(f.dir, { emitToolOnMismatch: true });
      const key = workerKey("T-real-mm1", 1);
      writeFileSync(
        join(f.dir, "sessions.state.json"),
        JSON.stringify({
          version: 3,
          projects: {
            [key]: {
              kind: "worker-session",
              actorKind: "claude",
              role: "worker",
              card: "T-real-mm1",
              round: 1,
              cwd: f.app,
              worktree: f.app,
              sessionId: "old-poisoned-sid-tools",
              poisonedSessions: [],
              status: "idle",
              startedAt: new Date().toISOString(),
              lastUsedAt: new Date().toISOString(),
            },
          },
        }),
        "utf8",
      );
      const opts = optsFor(f);
      const realPool = wrapRealClaudePool(opts, bin);
      t.after(() => realPool.close());
      const pool = createSessionPool({ opts, kindPool: realPool });
      t.after(() => pool.stop());
      await pool.start();

      enqueueCard(f.dir, { id: "T-real-mm1-1", ...card(f, "T-real-mm1", f.app), round: 1, worker_key: key });
      await pool.tick();

      const spawns1 = readFileSync(argvLog, "utf8").trim().split("\n").map((l) => JSON.parse(l));
      assert.equal(spawns1.length, 1, "tools>0 denies in-place fresh rerun on real adapter");

      const state = JSON.parse(readFileSync(join(f.dir, "sessions.state.json"), "utf8"));
      const rec = state.projects[key];
      assert.deepEqual(
        rec.poisonedSessions.map((p) => p.sessionId),
        ["old-poisoned-sid-tools"],
        "must retire old-poisoned-sid-tools, NOT new-sid-after-mismatch",
      );
      assert.equal(rec.poisonedSessions[0].reason, "resume_rejected");
      assert.equal(rec.sessionId, null, "mismatched new id must NOT be persisted as active sessionId");

      const [row] = readCards(f.dir).value.cards;
      assert.notEqual(row.session_id, "new-sid-after-mismatch");
      await pool.stop();

      // Simulate restart + manual unblock with old-poisoned-sid-tools restored on disk:
      // the poisoned id must NEVER be passed to --resume a second time.
      rec.blocked = false;
      rec.sessionId = "old-poisoned-sid-tools";
      rec.needsReplay = false;
      writeFileSync(join(f.dir, "sessions.state.json"), JSON.stringify(state, null, 2), "utf8");

      const realPool2 = wrapRealClaudePool(opts, bin);
      t.after(() => realPool2.close());
      const pool2 = createSessionPool({ opts, kindPool: realPool2 });
      t.after(() => pool2.stop());
      await pool2.start();
      enqueueCard(f.dir, { id: "T-real-mm1-2", ...card(f, "T-real-mm1", f.app), round: 1, worker_key: key });
      await pool2.tick();

      const spawns2 = readFileSync(argvLog, "utf8").trim().split("\n").map((l) => JSON.parse(l));
      assert.equal(spawns2.length, 2, "second dispatch spawns a fresh session");
      assert.equal(
        spawns2[1].includes("--resume"),
        false,
        "poisoned old-poisoned-sid-tools must NEVER be resumed a second time",
      );
      await pool2.stop();
    }
  });

  it("retires RPC-rejected session id, triggers one tools==0 fresh rerun, and never resumes twice on real codex & antigravity JSON-RPC adapters", async (t) => {
    // Leg A: real createCodexPool (createJsonRpcAdapter)
    {
      const f = fixture(t);
      const rpcLog = join(f.dir, "codex-rpc.jsonl");
      const seqFile = join(f.dir, "codex-seq.txt");
      const bin = writeFakeCli(
        f.dir,
        "fake-codex-bm09.mjs",
        `import { appendFileSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { createInterface } from "node:readline";
const rl = createInterface({ input: process.stdin });
const send = (obj) => process.stdout.write(JSON.stringify(obj) + "\\n");
const seqFile = ${JSON.stringify(seqFile)};
const nextId = () => {
  const n = existsSync(seqFile) ? Number(readFileSync(seqFile, "utf8")) + 1 : 1;
  writeFileSync(seqFile, String(n), "utf8");
  return "real-thread-" + n;
};
rl.on("line", (line) => {
  const msg = JSON.parse(line);
  if (msg.method) appendFileSync(${JSON.stringify(rpcLog)}, JSON.stringify({ method: msg.method, params: msg.params ?? null }) + "\\n");
  if (msg.method === "initialize") {
    return send({ jsonrpc: "2.0", id: msg.id, result: { userAgent: "fake-codex" } });
  }
  if (msg.method === "thread/start") {
    const id = nextId();
    return send({ jsonrpc: "2.0", id: msg.id, result: { thread: { id, model: "gpt-5" } } });
  }
  if (msg.method === "thread/resume") {
    if (msg.params?.threadId === "real-thread-1") {
      return send({ jsonrpc: "2.0", id: msg.id, error: { code: -32000, message: "thread not found" } });
    }
    return send({ jsonrpc: "2.0", id: msg.id, result: { thread: { id: msg.params?.threadId, model: "gpt-5" } } });
  }
  if (msg.method === "turn/start") {
    const threadId = msg.params?.threadId;
    send({ jsonrpc: "2.0", id: msg.id, result: { turn: { id: "turn-1" } } });
    send({ jsonrpc: "2.0", method: "turn/completed", params: { threadId, turn: { id: "turn-1", status: "completed" } } });
    return;
  }
  if (msg.id !== undefined) send({ jsonrpc: "2.0", id: msg.id, result: {} });
});`,
      );

      const wrapRealCodexPool = (opts) => {
        let forwardEvent = null;
        const real = createCodexPool({
          opts,
          log: () => {},
          bin,
          onEvent: (event) => forwardEvent?.(event),
        });
        return {
          openSession: (openOpts) => real.openSession(openOpts),
          close: () => real.close(),
          get size() {
            return real.size;
          },
          set onEvent(fn) {
            forwardEvent = fn;
          },
        };
      };

      const key = workerKey("T-real-codex", 1);
      const opts = { ...optsFor(f), actorKind: "codex" };

      // Turn 1: fresh thread/start creates real-thread-1.
      const realPool1 = wrapRealCodexPool(opts);
      t.after(() => realPool1.close());
      const pool1 = createSessionPool({ opts, kindPool: realPool1 });
      t.after(() => pool1.stop());
      await pool1.start();
      enqueueCard(f.dir, { id: "T-real-codex-1", ...card(f, "T-real-codex", f.app), round: 1, worker_key: key });
      await pool1.tick();
      await pool1.stop();

      const stateAfter1 = JSON.parse(readFileSync(join(f.dir, "sessions.state.json"), "utf8"));
      assert.equal(stateAfter1.projects[key].sessionId, "real-thread-1");

      // Restart -> Turn 2: thread/resume("real-thread-1") fails with JSON-RPC -32000 "thread not found".
      // Must retire real-thread-1 into poisonedSessions and trigger ONE tools==0 fresh rerun (thread/start).
      const realPool2 = wrapRealCodexPool(opts);
      t.after(() => realPool2.close());
      const pool2 = createSessionPool({ opts, kindPool: realPool2 });
      t.after(() => pool2.stop());
      await pool2.start();
      enqueueCard(f.dir, { id: "T-real-codex-2", ...card(f, "T-real-codex", f.app), round: 1, worker_key: key });
      await pool2.tick();
      await pool2.stop();

      const stateAfter2 = JSON.parse(readFileSync(join(f.dir, "sessions.state.json"), "utf8"));
      const rec2 = stateAfter2.projects[key];
      assert.deepEqual(
        rec2.poisonedSessions.map((p) => p.sessionId),
        ["real-thread-1"],
        "RPC-rejected codex thread must be retired into poisonedSessions",
      );
      assert.equal(rec2.poisonedSessions[0].reason, "resume_rejected");
      assert.notEqual(rec2.sessionId, "real-thread-1");
      assert.ok(typeof rec2.sessionId === "string" && rec2.sessionId.startsWith("real-thread-"));

      const rowsAfter2 = readCards(f.dir).value.cards;
      const row2 = rowsAfter2.find((c) => c.id === "T-real-codex-2");
      assert.equal(row2.status, "done", "tools==0 RPC rejection must succeed via one in-place fresh rerun");

      // Turn 3: even if disk state still pointed at real-thread-1, poisonedSessions blocks a second thread/resume.
      rec2.sessionId = "real-thread-1";
      writeFileSync(join(f.dir, "sessions.state.json"), JSON.stringify(stateAfter2, null, 2), "utf8");
      const realPool3 = wrapRealCodexPool(opts);
      t.after(() => realPool3.close());
      const pool3 = createSessionPool({ opts, kindPool: realPool3 });
      t.after(() => pool3.stop());
      await pool3.start();
      enqueueCard(f.dir, { id: "T-real-codex-3", ...card(f, "T-real-codex", f.app), round: 1, worker_key: key });
      await pool3.tick();
      await pool3.stop();

      const rpcCalls = readFileSync(rpcLog, "utf8")
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line));
      const resumesOfDead = rpcCalls.filter(
        (c) => c.method === "thread/resume" && c.params?.threadId === "real-thread-1",
      );
      assert.equal(
        resumesOfDead.length,
        1,
        "poisoned real-thread-1 must NEVER be sent to thread/resume a second time",
      );
    }

    // Leg B: real createAntigravityPool (createJsonRpcAdapter)
    {
      const f = fixture(t);
      const rpcLog = join(f.dir, "agy-rpc.jsonl");
      const seqFile = join(f.dir, "agy-seq.txt");
      const bin = writeFakeCli(
        f.dir,
        "fake-agy-bm09.mjs",
        `import { appendFileSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { createInterface } from "node:readline";
const rl = createInterface({ input: process.stdin });
const send = (obj) => process.stdout.write(JSON.stringify(obj) + "\\n");
const seqFile = ${JSON.stringify(seqFile)};
const nextId = () => {
  const n = existsSync(seqFile) ? Number(readFileSync(seqFile, "utf8")) + 1 : 1;
  writeFileSync(seqFile, String(n), "utf8");
  return "acp-sess-" + n;
};
rl.on("line", (line) => {
  const msg = JSON.parse(line);
  if (msg.method) appendFileSync(${JSON.stringify(rpcLog)}, JSON.stringify({ method: msg.method, params: msg.params ?? null }) + "\\n");
  if (msg.method === "initialize") {
    return send({ jsonrpc: "2.0", id: msg.id, result: { agentInfo: { version: "1.5.23" } } });
  }
  if (msg.method === "session/new") {
    const sessionId = nextId();
    return send({ jsonrpc: "2.0", id: msg.id, result: { sessionId } });
  }
  if (msg.method === "session/resume") {
    if (msg.params?.sessionId === "acp-sess-1") {
      return send({ jsonrpc: "2.0", id: msg.id, error: { code: -32000, message: "session not found" } });
    }
    return send({ jsonrpc: "2.0", id: msg.id, result: { sessionId: msg.params?.sessionId } });
  }
  if (msg.method === "session/prompt") {
    return send({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn" } });
  }
  if (msg.id !== undefined) send({ jsonrpc: "2.0", id: msg.id, result: {} });
});`,
      );

      const wrapRealAgyPool = (opts) => {
        let forwardEvent = null;
        const real = createAntigravityPool({
          opts,
          log: () => {},
          bin,
          onEvent: (event) => forwardEvent?.(event),
        });
        return {
          openSession: (openOpts) => real.openSession(openOpts),
          close: () => real.close(),
          get size() {
            return real.size;
          },
          set onEvent(fn) {
            forwardEvent = fn;
          },
        };
      };

      const key = workerKey("T-real-agy", 1);
      const opts = { ...optsFor(f), actorKind: "antigravity" };

      const realPool1 = wrapRealAgyPool(opts);
      t.after(() => realPool1.close());
      const pool1 = createSessionPool({ opts, kindPool: realPool1 });
      t.after(() => pool1.stop());
      await pool1.start();
      enqueueCard(f.dir, { id: "T-real-agy-1", ...card(f, "T-real-agy", f.app), round: 1, worker_key: key });
      await pool1.tick();
      await pool1.stop();

      const realPool2 = wrapRealAgyPool(opts);
      t.after(() => realPool2.close());
      const pool2 = createSessionPool({ opts, kindPool: realPool2 });
      t.after(() => pool2.stop());
      await pool2.start();
      enqueueCard(f.dir, { id: "T-real-agy-2", ...card(f, "T-real-agy", f.app), round: 1, worker_key: key });
      await pool2.tick();
      await pool2.stop();

      const stateAfter2 = JSON.parse(readFileSync(join(f.dir, "sessions.state.json"), "utf8"));
      const rec2 = stateAfter2.projects[key];
      assert.deepEqual(
        rec2.poisonedSessions.map((p) => p.sessionId),
        ["acp-sess-1"],
        "RPC-rejected antigravity session must be retired into poisonedSessions",
      );
      assert.equal(rec2.poisonedSessions[0].reason, "resume_rejected");
      assert.notEqual(rec2.sessionId, "acp-sess-1");

      const row2 = readCards(f.dir).value.cards.find((c) => c.id === "T-real-agy-2");
      assert.equal(row2.status, "done");

      const rpcCalls = readFileSync(rpcLog, "utf8")
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line));
      const resumesOfDead = rpcCalls.filter(
        (c) => c.method === "session/resume" && c.params?.sessionId === "acp-sess-1",
      );
      assert.equal(resumesOfDead.length, 1, "poisoned acp-sess-1 must never be resumed twice");
    }
  });
});

describe("session cross-platform path & PATH helpers", () => {
  it("updates existing Path key on win32 without creating duplicate PATH/Path keys", () => {
    const env = prependPathEnv(
      { Path: "C:\\Windows\\System32;C:\\Program Files\\nodejs", USERPROFILE: "C:\\Users\\tester" },
      "C:\\Users\\tester\\.claude\\bin",
      { platform: "win32" },
    );
    assert.equal(Object.hasOwn(env, "PATH"), false, "must not add duplicate PATH alongside Path");
    assert.equal(
      env.Path,
      "C:\\Users\\tester\\.claude\\bin;C:\\Windows\\System32;C:\\Program Files\\nodejs",
    );
  });

  it("accepts Windows absolute target_dir on win32 and rejects relative / drive-relative paths", () => {
    assert.equal(
      isUsableTargetDir("C:\\Users\\tester\\repo", { platform: "win32", exists: () => true }),
      true,
    );
    assert.equal(
      isUsableTargetDir("C:relative\\repo", { platform: "win32", exists: () => true }),
      false,
    );
    assert.equal(
      isUsableTargetDir("relative/repo", { platform: "linux", exists: () => true }),
      false,
    );
    assert.equal(
      isUsableTargetDir("/home/tester/repo", { platform: "linux", exists: () => true }),
      true,
    );
  });

  it("question-lane validates target_dir using path.isAbsolute for the configured platform", async (t) => {
    const f = fixture(t);
    enqueueCard(f.dir, {
      id: "Q-bad-rel",
      kind: "question",
      card: "TP-1",
      target_dir: "C:relative\\repo",
      project: "P",
      question_id: "q-1",
    });
    enqueueCard(f.dir, {
      id: "Q-win-ok",
      kind: "question",
      card: "TP-2",
      target_dir: "C:\\Users\\tester\\repo",
      project: "P",
      question_id: "q-2",
    });
    const opened = [];
    const lane = createQuestionLane({
      opts: { ...optsFor(f), platform: "win32" },
      stateDir: f.dir,
      sessions: new Map([["/existing-lane", {}]]),
      projectConcurrency: 1,
      poolMax: 1,
      exists: () => true,
      cpuGatePaused: () => false,
      ensureSession: async (dir) => {
        opened.push(dir);
        throw new Error("unexpected open while pool is full");
      },
      closeEntry: async () => {},
      ensureOpener: async () => ({ ok: true }),
    });
    const pending = readCards(f.dir).value.cards;
    await lane.routeQuestions(pending);
    const after = readCards(f.dir).value.cards;
    const badRow = after.find((r) => r.id === "Q-bad-rel");
    const okRow = after.find((r) => r.id === "Q-win-ok");
    assert.deepEqual(opened, []);
    assert.equal(badRow.status, "failed");
    assert.match(badRow.lastError, /target_dir missing or not absolute/);
    assert.equal(okRow.status, "pending", "valid Windows absolute target_dir must not fail validation");
  });
});

async function spawnFakeAgent(t, { cwd, ignoreSigterm = false, extraArgs = [] } = {}) {
  const scriptDir = mkdtempSync(join(tmpdir(), "tp-fake-agent-"));
  t.after(() => rmSyncSafe(scriptDir));
  const script = join(scriptDir, "fake-claude.mjs");
  const body = ignoreSigterm
    ? "process.on('SIGTERM', () => {}); process.stdout.write('ready\\n'); setInterval(() => {}, 1000);"
    : "process.stdout.write('ready\\n'); setInterval(() => {}, 1000);";
  writeFileSync(script, body, "utf8");
  const child = spawn(process.execPath, [script, ...extraArgs], {
    cwd,
    stdio: ["ignore", "pipe", "pipe"],
  });
  t.after(() => {
    try {
      child.kill("SIGKILL");
    } catch {
      /* already gone */
    }
  });
  await new Promise((res, rej) => {
    child.once("spawn", res);
    child.once("error", rej);
  });
  await new Promise((res) => child.stdout.once("data", res));
  return child;
}

describe("TP-0799 — closeEntry ledger fidelity, runtime orphan scan, and hardened startup reap", () => {

  function waitUntil(predicate, timeoutMs = 4000) {
    const deadline = Date.now() + timeoutMs;
    return new Promise((resolveDone) => {
      const tick = () => {
        if (predicate()) return resolveDone(true);
        if (Date.now() >= deadline) return resolveDone(false);
        setTimeout(tick, 20);
      };
      tick();
    });
  }

  const exited = (child) => child.exitCode !== null || child.signalCode !== null;

  it("closeEntry preserves pid, pidStart and leaked=true (even on dropSession=true) when close fails, and records closeMethod+duration", async (t) => {
    const f = fixture(t);
    const liveChild = await spawnFakeAgent(t, { cwd: f.app });
    const liveToken = processStartToken(liveChild.pid);
    assert.ok(liveToken, "platform reports pidStart");

    let clock = Date.parse("2026-12-14T00:00:00.000Z");
    const logs = [];
    const leakingPool = {
      openSession({ cwd, sessionId }) {
        return {
          cwd,
          sessionId: sessionId ?? "sid-leak",
          pid: liveChild.pid,
          exited: false,
          ownsProcess: true,
          closed: false,
          async send() {
            return { ok: true, result: "ok", sessionId: "sid-leak", cwd };
          },
          async close() {
            throw new DomainError(ERROR_CODE.SESSION_CLOSE_FAILED, {
              message: "stubborn child did not exit",
              details: { pid: liveChild.pid, method: "leaked" },
            });
          },
        };
      },
      async close() {},
    };

    const pool = createSessionPool({
      opts: optsFor(f, { projectIdleMs: 1_000, sessionMaxAgeMs: 5_000 }),
      kindPool: leakingPool,
      now: () => clock,
      log: (line, meta) => logs.push({ line, meta }),
    });
    t.after(() => pool.stop());
    assert.equal((await pool.start()).ok, true);

    enqueueCard(f.dir, card(f, "TP-LEAK-1", f.app));
    await pool.tick();
    const key = workerKey("TP-LEAK-1", 1);

    // 1. dropSession=false (idle eviction): must keep pid + pidStart + leaked=true + error log.
    clock += 2_000;
    await pool.evictIdle();
    const afterIdle = JSON.parse(readFileSync(join(f.dir, "sessions.state.json"), "utf8"));
    const leakedRec = afterIdle.projects[key];
    assert.ok(leakedRec, "leaked record must stay in sessions.state.json");
    assert.equal(leakedRec.pid, liveChild.pid, "pid must not be cleared before exit");
    assert.equal(leakedRec.pidStart, liveToken, "pidStart must be retained");
    assert.equal(leakedRec.leaked, true, "must mark leaked=true");
    assert.equal(leakedRec.closeMethod, "leaked");
    assert.equal(typeof leakedRec.closeDurationMs, "number");
    assert.ok(logs.some((e) => e.meta?.level === "error" && e.meta?.event === "session_close_leaked"));

    // 2. dropSession=true (director lane max-age eviction): must ALSO keep pid + pidStart + leaked=true!
    const liveChild2 = await spawnFakeAgent(t, { cwd: f.api });
    const liveToken2 = processStartToken(liveChild2.pid);
    const pool2 = createSessionPool({
      opts: optsFor(f, { state: join(f.dir, "s2", "state.json"), projectIdleMs: 100_000, sessionMaxAgeMs: 1_000 }),
      kindPool: {
        openSession({ cwd }) {
          return {
            cwd,
            sessionId: "dir-leak",
            pid: liveChild2.pid,
            exited: false,
            ownsProcess: true,
            closed: false,
            async send() {
              return { ok: true, result: "ok", sessionId: "dir-leak", cwd };
            },
            async close() {
              // Resolves without error, yet child is still alive (`exited: false`).
            },
          };
        },
        async close() {},
      },
      now: () => clock,
      log: (line, meta) => logs.push({ line, meta }),
    });
    t.after(() => pool2.stop());
    mkdirSync(join(f.dir, "s2"), { recursive: true });
    assert.equal((await pool2.start()).ok, true);
    enqueueCard(join(f.dir, "s2"), {
      id: "Q-leak",
      queue_kind: "question",
      card: "TP-LEAK-2",
      target_dir: f.api,
      project: "P",
      question_id: "q-1",
      handoff: "answer",
    });
    await pool2.routeQuestionsNow();
    clock += 2_000;
    await pool2.evictIdle();
    const afterDrop = JSON.parse(readFileSync(join(f.dir, "s2", "sessions.state.json"), "utf8"));
    const droppedLeaked = afterDrop.projects[f.api];
    assert.ok(droppedLeaked, "dropSession=true must not silently delete a leaked child record");
    assert.equal(droppedLeaked.pid, liveChild2.pid);
    assert.equal(droppedLeaked.pidStart, liveToken2);
    assert.equal(droppedLeaked.leaked, true);
    assert.equal(droppedLeaked.dropped, true);
    assert.equal(droppedLeaked.closeMethod, "leaked");
  });

  it("closeEntry records closeMethod=sigkill and clears pid once real SIGTERM-ignoring child exits", async (t) => {
    if (skipOnWindows(t, "Windows lacks cooperative SIGTERM trapping")) return;
    const f = fixture(t);
    const bin = writeFakeCli(
      f.dir,
      "fake-claude-ignore-term.mjs",
      `
      import readline from "node:readline";
      process.on("SIGTERM", () => {});
      const rl = readline.createInterface({ input: process.stdin });
      rl.on("line", () => {
        console.log(JSON.stringify({ type: "system", subtype: "init", session_id: "sid-term-ignore" }));
        console.log(JSON.stringify({ type: "result", subtype: "success", is_error: false, session_id: "sid-term-ignore", result: "done" }));
      });
      setInterval(() => {}, 1000);
      `,
    );
    let clock = Date.parse("2026-12-14T01:00:00.000Z");
    const logs = [];
    const realClaude = createClaudePool({
      opts: { closeStdinGraceMs: 40, closeTermGraceMs: 60, closeKillGraceMs: 1000 },
      log: (line, meta) => logs.push({ line, meta }),
      bin,
    });
    const pool = createSessionPool({
      opts: optsFor(f, { projectIdleMs: 1_000, sessionMaxAgeMs: 60_000 }),
      kindPool: realClaude,
      now: () => clock,
      log: (line, meta) => logs.push({ line, meta }),
    });
    t.after(() => pool.stop());
    assert.equal((await pool.start()).ok, true);

    enqueueCard(f.dir, card(f, "TP-KILL-1", f.app));
    await pool.tick();
    const key = workerKey("TP-KILL-1", 1);
    const before = JSON.parse(readFileSync(join(f.dir, "sessions.state.json"), "utf8"));
    const childPid = before.projects[key].pid;
    assert.ok(Number.isInteger(childPid) && childPid > 1);

    clock += 2_000;
    await pool.evictIdle();
    const after = JSON.parse(readFileSync(join(f.dir, "sessions.state.json"), "utf8"));
    assert.equal(after.projects[key].pid, null, "pid is cleared only after confirmed exit");
    assert.equal(after.projects[key].leaked, false);
    assert.equal(after.projects[key].closeMethod, "sigkill");
    assert.equal(typeof after.projects[key].closeDurationMs, "number");
    assert.ok(logs.some((e) => e.meta?.event === "session_close_completed" && e.meta?.closeMethod === "sigkill"));
    let alive = true;
    try {
      process.kill(childPid, 0);
    } catch {
      alive = false;
    }
    assert.equal(alive, false, "child process must be dead");
  });

  it("runtime scanOrphans() reaps leaked records and untracked agent children via SIGTERM->SIGKILL while sparing unrelated children", async (t) => {
    if (skipOnWindows(t, "Windows lacks cooperative SIGTERM trapping")) return;
    const f = fixture(t);
    // 1. A leaked child ignoring SIGTERM, tracked via leaked=true in sessions.state.json.
    const leakedChild = await spawnFakeAgent(t, { cwd: f.app, ignoreSigterm: true });
    const leakedToken = processStartToken(leakedChild.pid);
    // 2. An untracked orphan child with ppid === process.pid matching claude stream-json cmdline.
    const untrackedOrphan = await spawnFakeAgent(t, {
      cwd: f.api,
      ignoreSigterm: true,
      extraArgs: ["-p", "--input-format", "stream-json", "--output-format", "stream-json"],
    });
    // 3. An unrelated non-agent child (must NEVER be killed).
    const unrelatedChild = await spawnFakeAgent(t, { cwd: f.app, extraArgs: ["--not-an-agent"] });

    let clock = Date.parse("2026-12-14T02:00:00.000Z");
    const logs = [];
    const poolWithLeak = createSessionPool({
      opts: optsFor(f, { projectIdleMs: 1_000 }),
      kindPool: {
        openSession({ cwd }) {
          return {
            cwd,
            sessionId: "sid-rt",
            pid: leakedChild.pid,
            exited: false,
            ownsProcess: true,
            async send() {
              return { ok: true, result: "ok", sessionId: "sid-rt", cwd };
            },
            async close() {
              throw new DomainError(ERROR_CODE.SESSION_CLOSE_FAILED, { message: "stuck" });
            },
          };
        },
        async close() {},
      },
      now: () => clock,
      log: (line, meta) => logs.push({ line, meta }),
      orphanScanMs: 60_000,
      orphanGraceMs: 50,
      orphanKillGraceMs: 1_000,
    });
    t.after(() => poolWithLeak.stop());
    assert.equal((await poolWithLeak.start()).ok, true);
    enqueueCard(f.dir, card(f, "TP-RT-1", f.app));
    await poolWithLeak.tick();
    // Evict -> leaks leakedChild into state.projects.
    clock += 2_000;
    await poolWithLeak.evictIdle();
    // Advance past orphanScanMs -> tick() triggers runtime periodic scanOrphans().
    clock += 65_000;
    await poolWithLeak.tick();

    assert.equal(await waitUntil(() => exited(leakedChild)), true, "leaked record child must be reaped via SIGKILL");
    assert.equal(leakedChild.signalCode, "SIGKILL");
    assert.equal(await waitUntil(() => exited(untrackedOrphan)), true, "untracked agent child must be reaped via SIGKILL");
    assert.equal(untrackedOrphan.signalCode, "SIGKILL");
    assert.equal(exited(unrelatedChild), false, "unrelated non-agent child must never be killed");
    const afterRt = JSON.parse(readFileSync(join(f.dir, "sessions.state.json"), "utf8"));
    assert.equal(afterRt.projects[workerKey("TP-RT-1", 1)].leaked, false, "reaped leaked marker must be cleared");
    assert.equal(afterRt.projects[workerKey("TP-RT-1", 1)].pid, null);
    assert.equal(leakedToken !== null, true);
    assert.ok(poolWithLeak.status().orphanScan.reapedTotal >= 2);
    assert.ok(logs.some((e) => e.meta?.event === "orphan_scan_reaped"));
  });

  it("reapPreviousChildren() reaps leaked records (even after clean stop) and legacy records lacking pidStart only when cmdline+cwd both match", async (t) => {
    if (skipOnWindows(t, "Windows lacks cooperative SIGTERM trapping")) return;
    const f = fixture(t);

    // 1. Leaked record with pidStart from a cleanly stopped prior pool (`poolPid: null`).
    const leaked = await spawnFakeAgent(t, { cwd: f.app, ignoreSigterm: true });
    const leakedToken = processStartToken(leaked.pid);

    // 2. Legacy record WITHOUT pidStart whose cmdline AND cwd BOTH match.
    const legacyMatch = await spawnFakeAgent(t, {
      cwd: f.app,
      ignoreSigterm: true,
      extraArgs: ["-p", "--input-format", "stream-json", "--output-format", "stream-json"],
    });

    // 3. Legacy record WITHOUT pidStart whose cwd matches, but cmdline is NOT an agent CLI (must survive!).
    const legacyBadCmd = await spawnFakeAgent(t, {
      cwd: f.app,
      extraArgs: ["--ordinary-script"],
    });

    // 4. Legacy record WITHOUT pidStart whose cmdline matches, but cwd does NOT match (must survive!).
    const legacyBadCwd = await spawnFakeAgent(t, {
      cwd: f.api,
      extraArgs: ["-p", "--input-format", "stream-json", "--output-format", "stream-json"],
    });

    writeFileSync(
      join(f.dir, "sessions.state.json"),
      JSON.stringify({
        version: 3,
        poolPid: null,
        phase: "stopped",
        projects: {
          "worker:TP-LEAKED:r1": {
            actorKind: "claude",
            cwd: f.app,
            pid: leaked.pid,
            pidStart: leakedToken,
            leaked: true,
          },
          "worker:TP-LEGACY-OK:r1": {
            actorKind: "claude",
            cwd: f.app,
            pid: legacyMatch.pid,
            pidStart: null,
          },
          "worker:TP-LEGACY-BAD-CMD:r1": {
            actorKind: "claude",
            cwd: f.app,
            pid: legacyBadCmd.pid,
            pidStart: null,
          },
          "worker:TP-LEGACY-BAD-CWD:r1": {
            actorKind: "claude",
            cwd: f.app,
            pid: legacyBadCwd.pid,
            pidStart: null,
          },
        },
      }),
    );

    const lines = [];
    const pool = createSessionPool({
      opts: optsFor(f),
      kindPool: fakePool(),
      log: (line) => lines.push(line),
      reapGraceMs: 50,
      orphanKillGraceMs: 1_000,
    });
    t.after(() => pool.stop());

    const started = await pool.start();
    assert.equal(started.ok, true);
    assert.equal(started.reaped, 2);
    assert.equal(await waitUntil(() => exited(leaked)), true, "leaked record must be reaped on restart");
    assert.equal(await waitUntil(() => exited(legacyMatch)), true, "legacy record passing cmdline+cwd must be reaped");
    await new Promise((r) => setTimeout(r, 80));
    assert.equal(exited(legacyBadCmd), false, "legacy record failing cmdline check must NOT be killed");
    assert.equal(exited(legacyBadCwd), false, "legacy record failing cwd check must NOT be killed");

    const persisted = JSON.parse(readFileSync(join(f.dir, "sessions.state.json"), "utf8"));
    assert.equal(persisted.projects["worker:TP-LEAKED:r1"].leaked, false);
    assert.equal(persisted.projects["worker:TP-LEAKED:r1"].pid, null);
    assert.equal(persisted.projects["worker:TP-LEGACY-OK:r1"].pid, null);
  });

  it("real createPerSessionAdapter leak on SESSION_CLOSE_FAILED is cleared from kindPool.pids and reaped by scanOrphans()", async (t) => {
    if (skipOnWindows(t, "Windows lacks cooperative SIGTERM trapping")) return;
    const f = fixture(t);
    const bin = writeFakeCli(
      f.dir,
      "fake-claude-real-leak.mjs",
      `
      import readline from "node:readline";
      process.on("SIGTERM", () => {});
      const rl = readline.createInterface({ input: process.stdin });
      rl.on("line", () => {
        console.log(JSON.stringify({ type: "system", subtype: "init", session_id: "sid-real-leak" }));
        console.log(JSON.stringify({ type: "result", subtype: "success", is_error: false, session_id: "sid-real-leak", result: "done" }));
      });
      setInterval(() => {}, 1000);
      `,
    );

    let clock = Date.parse("2026-12-14T03:00:00.000Z");
    const realClaude = createClaudePool({
      // closeKillGraceMs=0 forces terminateChildProcess to reject with SESSION_CLOSE_FAILED.
      opts: { closeStdinGraceMs: 20, closeTermGraceMs: 20, closeKillGraceMs: 0 },
      log: () => {},
      bin,
    });

    // Simulate the leaked PID staying alive until scanOrphans() actually signals SIGKILL,
    // so we prove scanOrphans() is NOT blocked by kindPool.pids.
    const liveSimulated = new Set();
    const signalsSent = [];
    let childPid = null;
    const pool = createSessionPool({
      opts: optsFor(f, { projectIdleMs: 1_000, sessionMaxAgeMs: 60_000 }),
      kindPool: realClaude,
      now: () => clock,
      isAlive: (pid) => liveSimulated.has(pid),
      processInspector: {
        startToken: (pid) => (Number.isInteger(pid) && pid > 1 ? `tok-${pid}` : null),
        listChildProcesses: () => [],
        kill: (pid, sig) => {
          signalsSent.push({ pid, sig });
          if (sig === "SIGKILL") liveSimulated.delete(Math.abs(pid));
        },
      },
      orphanGraceMs: 20,
      orphanKillGraceMs: 200,
    });
    t.after(async () => {
      await pool.stop();
      try {
        if (childPid) process.kill(childPid, "SIGKILL");
      } catch {
        // Already exited.
      }
    });
    assert.equal((await pool.start()).ok, true);

    enqueueCard(f.dir, card(f, "TP-REAL-LEAK", f.app));
    await pool.tick();
    const key = workerKey("TP-REAL-LEAK", 1);
    const before = JSON.parse(readFileSync(join(f.dir, "sessions.state.json"), "utf8"));
    childPid = before.projects[key].pid;
    assert.ok(Number.isInteger(childPid) && childPid > 1);
    assert.equal(before.projects[key].pidStart, `tok-${childPid}`);
    liveSimulated.add(childPid);

    // Trigger idle eviction -> real createPerSessionAdapter close() throws SESSION_CLOSE_FAILED.
    clock += 2_000;
    await pool.evictIdle();

    // Immediately after evictIdle(), realClaude must NOT keep the leaked PID in pids/size.
    assert.equal(realClaude.size, 0, "real createPerSessionAdapter must drop leaked handle from sessions");
    assert.deepEqual(realClaude.pids, [], "real createPerSessionAdapter must not expose leaked pid in kindPool.pids");

    const afterEvict = JSON.parse(readFileSync(join(f.dir, "sessions.state.json"), "utf8"));
    assert.equal(afterEvict.projects[key].leaked, true);
    assert.equal(afterEvict.projects[key].pid, childPid);
    assert.deepEqual(afterEvict.managedPids, [], "managedPids must not retain leaked per-session pid");

    // Now runtime scanOrphans() MUST reap the leaked record instead of skipping it via activeTrackedPids().
    const scan = await pool.scanOrphans();
    assert.equal(scan.reaped, 1, "scanOrphans() must reap leaked child from real createPerSessionAdapter");
    assert.equal(scan.killed, 1);
    const expectedTarget = process.platform === "win32" ? childPid : -childPid;
    assert.ok(
      signalsSent.some((s) => s.pid === expectedTarget && s.sig === "SIGTERM"),
      "scanOrphans() must send SIGTERM",
    );
    assert.ok(
      signalsSent.some((s) => s.pid === expectedTarget && s.sig === "SIGKILL"),
      "scanOrphans() must escalate to SIGKILL",
    );
    const afterScan = JSON.parse(readFileSync(join(f.dir, "sessions.state.json"), "utf8"));
    assert.equal(afterScan.projects[key].leaked, false);
    assert.equal(afterScan.projects[key].pid, null);
  });

  it("persists idle shared JSON-RPC server PID in managedPids and writes leaked:server tombstone when pool.stop() fails to close it", async (t) => {
    if (skipOnWindows(t, "Windows lacks cooperative SIGTERM trapping")) return;
    const f = fixture(t);
    const serverChild = await spawnFakeAgent(t, {
      cwd: f.app,
      ignoreSigterm: true,
      extraArgs: ["app-server", "--listen", "stdio://"],
    });
    const serverToken = processStartToken(serverChild.pid);
    assert.ok(serverToken, "platform reports pidStart for fake shared server");

    let clock = Date.parse("2026-12-14T04:00:00.000Z");
    const logs = [];
    const sharedServerPool = {
      actorKind: "codex",
      get pid() {
        return serverChild.pid;
      },
      get pids() {
        return exited(serverChild) ? [] : [serverChild.pid];
      },
      openSession({ cwd, sessionId }) {
        return {
          cwd,
          actorKind: "codex",
          sessionId: sessionId ?? "codex-sid-1",
          pid: serverChild.pid,
          exited: false,
          ownsProcess: false,
          closed: false,
          async send() {
            return { ok: true, result: "ok", sessionId: "codex-sid-1", cwd };
          },
          async close() {
            return { ok: true, exited: false, sharedProcess: true, method: "clean", durationMs: 1 };
          },
        };
      },
      async close() {
        throw new DomainError(ERROR_CODE.SESSION_CLOSE_FAILED, {
          message: "codex[server] child did not exit after SIGTERM and SIGKILL",
          details: { pid: serverChild.pid, method: "leaked" },
        });
      },
    };

    const opts = optsFor(f, { actorKind: "codex", projectIdleMs: 1_000, sessionMaxAgeMs: 60_000 });
    const pool = createSessionPool({
      opts,
      createKindPool: () => sharedServerPool,
      now: () => clock,
      log: (line, meta) => logs.push({ line, meta }),
    });
    assert.equal((await pool.start()).ok, true);

    enqueueCard(f.dir, card(f, "TP-CODEX-IDLE", f.app));
    await pool.tick();
    const key = workerKey("TP-CODEX-IDLE", 1);

    // Evict worker session: shared codex server stays alive and idle inside kindPools.
    clock += 2_000;
    await pool.evictIdle();
    const afterIdle = JSON.parse(readFileSync(join(f.dir, "sessions.state.json"), "utf8"));
    assert.equal(afterIdle.projects[key].pid, null, "closed logical session clears project pid");
    assert.deepEqual(
      afterIdle.managedPids,
      [serverChild.pid],
      "idle shared JSON-RPC server pid must be persisted in sessions.state.json managedPids",
    );
    const statusLive = poolStatus({ opts, now: () => clock });
    assert.deepEqual(statusLive.managedPids, [serverChild.pid]);

    // Now stop the pool: sharedServerPool.close() rejects with SESSION_CLOSE_FAILED while serverChild is alive.
    await pool.stop();
    const afterStop = JSON.parse(readFileSync(join(f.dir, "sessions.state.json"), "utf8"));
    assert.equal(afterStop.phase, "stopped");
    assert.deepEqual(afterStop.managedPids, [], "stopped pool must publish empty managedPids");
    const leakKey = `leaked:server:codex:${serverChild.pid}`;
    const tombstone = afterStop.projects[leakKey];
    assert.ok(tombstone, "pool.stop() must persist leaked:server:<kind>:<pid> tombstone on shared server close failure");
    assert.equal(tombstone.pid, serverChild.pid);
    assert.equal(tombstone.pidStart, serverToken);
    assert.equal(tombstone.leaked, true);
    assert.equal(tombstone.dropped, true);
    assert.equal(tombstone.actorKind, "codex");
    assert.equal(tombstone.closeMethod, "leaked");
    assert.ok(
      logs.some((e) => e.meta?.level === "error" && e.meta?.event === "session_close_leaked" && e.meta?.key === leakKey),
    );

    // Next pool startup reaps the leaked shared server via reapPreviousChildren() and removes the tombstone.
    const nextPool = createSessionPool({
      opts,
      kindPool: fakePool(),
      reapGraceMs: 50,
      orphanKillGraceMs: 1_000,
    });
    t.after(() => nextPool.stop());
    const restarted = await nextPool.start();
    assert.equal(restarted.ok, true);
    assert.equal(restarted.reaped, 1);
    assert.equal(await waitUntil(() => exited(serverChild)), true, "leaked shared server must be reaped on restart");
    assert.equal(serverChild.signalCode, "SIGKILL");
    const afterRestart = JSON.parse(readFileSync(join(f.dir, "sessions.state.json"), "utf8"));
    assert.equal(afterRestart.projects[leakKey], undefined, "reaped leaked:server tombstone must be deleted");
  });
});

describe("TP-0828 — disk low-water backpressure, ENOSPC circuit breaker and pendingSettlements auto-recovery", () => {
  it("pauses starting new sessions below diskPauseFreeGb, holds through hysteresis band, and resumes at >= diskResumeFreeGb", async (t) => {
    const f = fixture(t);
    let clock = Date.parse("2026-12-17T00:00:00.000Z");
    let freeGb = 1.4;
    const logs = [];
    const kind = fakePool();
    const pool = createSessionPool({
      opts: optsFor(f, { diskPauseFreeGb: 2, diskResumeFreeGb: 4 }),
      kindPool: kind,
      now: () => clock,
      readDiskFreeGb: () => freeGb,
      log: (line, meta) => logs.push({ line, meta }),
    });
    t.after(() => pool.stop());
    assert.equal((await pool.start()).ok, true);

    enqueueCard(f.dir, card(f, "TP-DISK-POOL-1", f.app));
    await pool.tick();
    assert.equal(kind.opened.length, 0, "no turn starts below diskPauseFreeGb");
    const rowPaused = readCards(f.dir).value.cards.find((r) => r.card === "TP-DISK-POOL-1");
    assert.equal(rowPaused.status, "pending");
    assert.equal(rowPaused.attempts, 0, "disk pause must not spend an attempt");
    assert.equal(rowPaused.recoveries, 0, "disk pause must not spend a recovery");
    assert.equal(pool.diskGateStatus().paused, true);
    assert.ok(logs.some((e) => e.meta?.event === "disk_gate_paused"));

    // Inside hysteresis band [2, 4): still paused.
    clock += 1_000;
    freeGb = 3.2;
    await pool.tick();
    assert.equal(kind.opened.length, 0, "remains paused inside hysteresis band [2, 4)");
    assert.equal(pool.diskGateStatus().paused, true);

    // Recovered to >= 4 GB: automatically resumes and completes the pending row.
    clock += 1_000;
    freeGb = 4.5;
    await pool.tick();
    assert.equal(kind.opened.length, 1, "resumes automatically once freeGb >= diskResumeFreeGb");
    const rowDone = readCards(f.dir).value.cards.find((r) => r.card === "TP-DISK-POOL-1");
    assert.equal(rowDone.status, "done");
    assert.equal(pool.diskGateStatus().paused, false);
    assert.ok(logs.some((e) => e.meta?.event === "disk_gate_resumed"));
  });

  it("retains card_turn settlement in pendingSettlements on ENOSPC, throttles writes/logs via circuit breaker, and auto-replays on recovery without pool restart", async (t) => {
    const f = fixture(t);
    let clock = Date.parse("2026-12-17T01:00:00.000Z");
    let freeGb = 10;
    let diskFull = false;
    let failedWriteAttempts = 0;
    const logs = [];
    const gates = [];

    const fsSeam = {
      writeFileSync(path, data, options) {
        if (diskFull) {
          failedWriteAttempts += 1;
          throw Object.assign(new Error("ENOSPC: no space left on device"), { code: "ENOSPC" });
        }
        return writeFileSync(path, data, options);
      },
    };

    const kind = fakePool({
      behavior() {
        return new Promise((resolve) => {
          gates.push(() => resolve({ ok: true, result: "delivered cleanly" }));
        });
      },
    });

    const pool = createSessionPool({
      opts: optsFor(f, { diskPauseFreeGb: 2, diskResumeFreeGb: 4 }),
      kindPool: kind,
      now: () => clock,
      readDiskFreeGb: () => freeGb,
      fs: fsSeam,
      enospcProbeBackoffMs: [15_000, 30_000, 60_000],
      settlementRetryBackoffMs: [1_000, 2_000],
      log: (line, meta) => logs.push({ line, meta }),
    });
    t.after(() => pool.stop({ drainMs: 200 }));
    assert.equal((await pool.start()).ok, true);

    // Dispatch card 1 while disk is healthy.
    enqueueCard(f.dir, card(f, "TP-ENOSPC-1", f.app));
    const planned = await pool.tick({ dispatchOnly: true });
    assert.equal(planned.cards.scheduled, 1);
    assert.equal(gates.length, 1);
    assert.equal(readCards(f.dir).value.cards.find((r) => r.card === "TP-ENOSPC-1").status, "processing");

    // Disk fills completely right before card_turn finishes.
    diskFull = true;
    freeGb = 0.2;
    gates[0]();
    assert.equal(
      await waitFor(() => pool.isEnospcOpen() && pool.status().pendingSettlements === 1),
      true,
      `expected ENOSPC breaker open and 1 pending settlement; logs=${JSON.stringify(logs)}`,
    );

    // Row stays processing (not dropped) and breaker logged ONCE.
    assert.equal(readCards(f.dir).value.cards.find((r) => r.card === "TP-ENOSPC-1").status, "processing");
    assert.equal(logs.filter((e) => e.meta?.event === "enospc_circuit_opened").length, 1);
    assert.equal(logs.filter((e) => e.meta?.event === "settlement_deferred").length, 1);

    // High-frequency 1 s ticks/scans/heartbeats before nextProbeAt perform ZERO writes and ZERO error logs.
    const writesAfterOpen = failedWriteAttempts;
    const errorsAfterOpen = logs.filter((e) => e.meta?.level === "error").length;
    for (let i = 0; i < 10; i += 1) {
      clock += 1_000; // +10s total (< 15s probe interval)
      const res = await pool.tick({ dispatchOnly: true });
      assert.equal(res.cards.enospcPaused, true);
      pool.recoverDeadRowsNow();
      await pool.routeQuestionsNow();
      await pool.drainInterrupts();
      await pool.drainDeliveries();
      pool.persistState();
    }
    assert.equal(failedWriteAttempts, writesAfterOpen, "no disk writes while circuit is throttled");
    assert.equal(
      logs.filter((e) => e.meta?.level === "error").length,
      errorsAfterOpen,
      "no error log storm while ENOSPC circuit is open",
    );

    // At 15s probe window, disk is still below resume watermark (1.5 < 4): probe stays open with zero writes.
    clock += 5_000;
    freeGb = 1.5;
    await pool.tick({ dispatchOnly: true });
    assert.equal(pool.isEnospcOpen(), true);
    assert.equal(failedWriteAttempts, writesAfterOpen, "low-disk probe does not attempt doomed writes");
    assert.equal(pool.status().pendingSettlements, 1);

    // Enqueue a second card (simulating a queued card waiting for recovery) and recover disk space!
    diskFull = false;
    enqueueCard(f.dir, card(f, "TP-ENOSPC-2", f.app));
    freeGb = 10;
    // Advance past second probe backoff (30s) -> probe runs, prioritizes pendingSettlements replay, closes circuit, and dispatches card 2!
    clock += 30_000;
    const recoveredTick = await pool.tick({ dispatchOnly: true });
    assert.equal(pool.isEnospcOpen(), false, "ENOSPC circuit breaker closes automatically on recovery");
    assert.equal(pool.status().pendingSettlements, 0, "pendingSettlements drained cleanly");
    assert.equal(
      readCards(f.dir).value.cards.find((r) => r.card === "TP-ENOSPC-1").status,
      "done",
      "TP-ENOSPC-1 walked processing -> done via pendingSettlements replay",
    );
    assert.equal(logs.filter((e) => e.meta?.event === "settlement_replayed").length, 1);
    assert.equal(logs.filter((e) => e.meta?.event === "enospc_circuit_closed").length, 1);

    // Durable state & ledger flushed cleanly.
    const persisted = JSON.parse(readFileSync(join(f.dir, "sessions.state.json"), "utf8"));
    assert.equal(persisted.enospcCircuit.open, false);
    assert.equal(persisted.pendingSettlements, 0);
    const ledgerRow = readLedger(f.dir).value.subagents.find((s) => s.card === "TP-ENOSPC-1");
    assert.equal(ledgerRow?.status, "completed");

    // Card 2 was dispatched on the same pool without restart and settles normally!
    assert.equal(recoveredTick.cards.scheduled, 1);
    assert.equal(gates.length, 2);
    gates[1]();
    assert.equal(
      await waitFor(() => readCards(f.dir).value.cards.find((r) => r.card === "TP-ENOSPC-2")?.status === "done"),
      true,
    );

    // Replaying again is an idempotent no-op.
    const noop = await pool.drainPendingSettlements({ force: true });
    assert.deepEqual(noop, { ok: true, replayed: 0, remaining: 0, enospc: false });
  });

  it("retries non-ENOSPC transient I/O settlement failure with backoff without opening ENOSPC circuit", async (t) => {
    const f = fixture(t);
    let clock = Date.parse("2026-12-17T02:00:00.000Z");
    let failQueueWrite = true;
    const logs = [];
    const fsSeam = {
      writeFileSync(path, data, options) {
        if (failQueueWrite && (String(path).includes("cards.queue.json") || String(path).includes("deliveries"))) {
          throw Object.assign(new Error("EIO: transient i/o error"), { code: "EIO" });
        }
        return writeFileSync(path, data, options);
      },
    };
    const pool = createSessionPool({
      opts: optsFor(f, { diskPauseFreeGb: 0 }),
      kindPool: fakePool(),
      now: () => clock,
      fs: fsSeam,
      settlementRetryBackoffMs: [1_000, 2_000],
      log: (line, meta) => logs.push({ line, meta }),
    });
    t.after(() => pool.stop());
    assert.equal((await pool.start()).ok, true);

    enqueueCard(f.dir, card(f, "TP-EIO-1", f.app));
    await pool.tick();
    assert.equal(pool.isEnospcOpen(), false, "non-ENOSPC EIO must not open ENOSPC circuit breaker");
    assert.equal(pool.status().pendingSettlements, 1);
    assert.equal(readCards(f.dir).value.cards.find((r) => r.card === "TP-EIO-1").status, "processing");

    // Before backoff expires (500ms < 1000ms): not retried yet.
    failQueueWrite = false;
    clock += 500;
    await pool.tick();
    assert.equal(pool.status().pendingSettlements, 1, "waits for backoff window");

    // After backoff expires (1000ms): replays idempotently and walks row to done.
    clock += 600;
    await pool.tick();
    assert.equal(pool.status().pendingSettlements, 0);
    assert.equal(readCards(f.dir).value.cards.find((r) => r.card === "TP-EIO-1").status, "done");
    assert.equal(logs.filter((e) => e.meta?.event === "settlement_replayed").length, 1);
  });

  it("recovers automatically inside runSession loop timers after ENOSPC clears without restarting the pool", async (t) => {
    const f = fixture(t);
    const home = join(f.dir, "home");
    recordCli(f);
    for (const name of ["meerkat-cli", "director"]) {
      const dir = join(home, ".claude", "skills", name);
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, "SKILL.md"), `---\nname: ${name}\n---\n`);
    }
    let freeGb = 10;
    let diskFull = false;
    const logs = [];
    const gates = [];
    const fsSeam = {
      writeFileSync(path, data, options) {
        if (diskFull) {
          throw Object.assign(new Error("ENOSPC: no space left on device"), { code: "ENOSPC" });
        }
        return writeFileSync(path, data, options);
      },
    };
    const kind = fakePool({
      behavior() {
        return new Promise((resolve) => {
          gates.push(() => resolve({ ok: true, result: "done via runSession" }));
        });
      },
    });
    const controller = new AbortController();
    t.after(() => controller.abort());

    enqueueCard(f.dir, card(f, "TP-RUN-ENOSPC", f.app));
    const running = runSession(
      { ...optsFor(f, { diskPauseFreeGb: 2, diskResumeFreeGb: 4 }), home, actorKind: "claude", sessionPollMs: 50 },
      {
        log: (line, meta) => logs.push({ line, meta }),
        kindPool: kind,
        signal: controller.signal,
        poolHeartbeatMs: 50,
        deadRowScanMs: 50,
        enospcProbeMs: 120,
        readDiskFreeGb: () => freeGb,
        fs: fsSeam,
      },
    );

    assert.equal(await waitFor(() => gates.length === 1), true);
    diskFull = true;
    freeGb = 0.1;
    gates[0]();

    assert.equal(
      await waitFor(() => logs.some((e) => e.meta?.event === "enospc_circuit_opened")),
      true,
      `expected enospc_circuit_opened; logs=${JSON.stringify(logs)}`,
    );

    // Let several 50ms poll/heartbeat/dead-row ticks run while disk is full — must not spam error logs.
    const errorsAfterOpen = logs.filter((e) => e.meta?.level === "error").length;
    await waitMs(220);
    assert.equal(
      logs.filter((e) => e.meta?.level === "error").length,
      errorsAfterOpen,
      "runSession timers must not spam error logs while ENOSPC circuit is open",
    );

    // Recover disk space — runSession's own tick timer probes, replays pendingSettlements, and closes breaker!
    diskFull = false;
    freeGb = 12;
    assert.equal(
      await waitFor(
        () =>
          logs.some((e) => e.meta?.event === "enospc_circuit_closed") &&
          readCards(f.dir).value.cards.find((r) => r.card === "TP-RUN-ENOSPC")?.status === "done",
      ),
      true,
      `expected automatic recovery without restart; logs=${JSON.stringify(logs)}`,
    );

    controller.abort();
    assert.equal(await running, 0);
  });

  it("defers a failed card_turn requeue settlement on ENOSPC and replays it to pending once disk recovers", async (t) => {
    const f = fixture(t);
    let clock = Date.parse("2026-12-17T03:00:00.000Z");
    let freeGb = 10;
    let diskFull = false;
    const gates = [];
    const fsSeam = {
      writeFileSync(path, data, options) {
        if (diskFull) {
          throw Object.assign(new Error("ENOSPC: no space left on device"), { code: "ENOSPC" });
        }
        return writeFileSync(path, data, options);
      },
    };
    const kind = fakePool({
      behavior() {
        return new Promise((resolve) => {
          gates.push(() => resolve({ ok: false, error: "timed out", timedOut: true }));
        });
      },
    });
    const pool = createSessionPool({
      opts: optsFor(f, { diskPauseFreeGb: 2, diskResumeFreeGb: 4 }),
      kindPool: kind,
      now: () => clock,
      readDiskFreeGb: () => freeGb,
      fs: fsSeam,
      enospcProbeMs: 10_000,
    });
    t.after(() => pool.stop({ drainMs: 200 }));
    assert.equal((await pool.start()).ok, true);

    enqueueCard(f.dir, card(f, "TP-ENOSPC-FAIL", f.app));
    await pool.tick({ dispatchOnly: true });
    assert.equal(gates.length, 1);

    // Disk fills when failed turn finishes.
    diskFull = true;
    freeGb = 0.2;
    gates[0]();
    assert.equal(
      await waitFor(() => pool.isEnospcOpen() && pool.status().pendingSettlements === 1),
      true,
    );
    const stuck = readCards(f.dir).value.cards.find((r) => r.card === "TP-ENOSPC-FAIL");
    assert.equal(stuck.status, "processing");
    assert.equal(stuck.attempts, 0, "failed write must not spend attempt prematurely");

    // Disk recovers -> probe replays the failed settlement and requeues row cleanly.
    diskFull = false;
    freeGb = 10;
    clock += 10_000;
    const probe = await pool.probeEnospcRecovery();
    assert.equal(probe.open, false);
    assert.equal(probe.replayed, 1);
    const requeued = readCards(f.dir).value.cards.find((r) => r.card === "TP-ENOSPC-FAIL");
    assert.equal(requeued.status, "pending");
    assert.equal(requeued.attempts, 1);
    assert.equal(pool.status().pendingSettlements, 0);
  });
});

describe("TP-0829 — scanOrphans delegates to reapOrphanedSessions", () => {
  it("runs reapOrphanedSessions inside periodic scanOrphans() and surfaces session recovery summary", async (t) => {
    const f = fixture(t);

    const nowMs = Date.parse("2026-12-16T12:00:00.000Z");
    clearRetiredSessionTokens(listRetiredSessionTokens(nowMs));
    const ago = (ms) => new Date(nowMs - ms).toISOString();
    const key = workerKey("TP-SCAN-ORPHAN", 1);
    const fakePid = process.pid === 7401 ? 7402 : 7401;
    const alivePids = new Set([fakePid]);
    const signals = [];

    enqueueCard(f.dir, {
      ...card(f, "TP-SCAN-ORPHAN", f.app),
      id: "TP-SCAN-ORPHAN-worker",
      worker_key: key,
      session_id: "sid-scan-1",
    });
    claimCards(f.dir, {
      claimedBy: key,
      pid: process.pid,
      ids: ["TP-SCAN-ORPHAN-worker"],
      now: ago(60 * 60_000),
    });

    const pool = createSessionPool({
      opts: optsFor(f, { orphanIdleReapMs: 30 * 60_000, maxOrphanRecoveries: 2 }),
      now: () => nowMs,
      isAlive: (pid) => alivePids.has(pid),
      readCardLiveness: async () => ({
        ok: true,
        status: "in_progress",
        heartbeat_at: ago(25 * 60_000),
        claimed_at: ago(60 * 60_000),
        delivery_round: 1,
      }),
      processInspector: {
        startToken: (pid) => (pid === fakePid ? "tok-7401" : null),
        kill: (pid, sig) => {
          signals.push({ pid, sig });
          alivePids.delete(Math.abs(pid));
        },
        listChildProcesses: () => [],
      },
      orphanGraceMs: 20,
      orphanKillGraceMs: 20,
    });
    t.after(() => pool.stop({ drainMs: 100 }));
    assert.equal((await pool.start()).ok, true);

    writeFileSync(
      join(f.dir, "sessions.state.json"),
      JSON.stringify({
        version: 3,
        poolPid: process.pid,
        phase: "running",
        heartbeatAt: ago(60_000),
        projects: {
          [key]: {
            kind: "worker-session",
            card: "TP-SCAN-ORPHAN",
            cwd: f.app,
            sessionId: "sid-scan-1",
            pid: fakePid,
            pidStart: "tok-7401",
            startedAt: ago(60 * 60_000),
            lastActivityAt: ago(45 * 60_000),
            lastUsedAt: ago(45 * 60_000),
            status: "running",
          },
        },
      }),
    );

    const scan = await pool.scanOrphans();
    assert.equal(scan.scanned, true);
    assert.equal(scan.sessionsRecovered, 1);
    assert.equal(scan.sessionsEscalated, 0);
    assert.deepEqual(signals, [
      { pid: process.platform === "win32" ? fakePid : -fakePid, sig: "SIGTERM" },
    ]);

    const [row] = readCards(f.dir).value.cards;
    assert.equal(row.status, "pending");
    assert.equal(row.session_id, "sid-scan-1");
    assert.equal(row.resumed_from_orphan, true);
  });
});

describe("orphan process leak prevention — terminal park, fresh re-dispatch, and idle eviction", () => {
  it("closes the worker handle and removes its PID from managedPids when agent_no_delivery parks the card (keeping resume id)", async (t) => {
    const f = fixture(t);
    const fake = fakePool();
    const origOpen = fake.openSession;
    let nextPid = 41001;
    fake.openSession = (opts) => {
      const handle = origOpen(opts);
      handle.pid = nextPid++;
      return handle;
    };
    const pool = createSessionPool({
      opts: optsFor(f),
      kindPool: fake,
      revalidateCard: () => ({ ok: true, status: "in_progress", error: null }),
      readOpenQuestion: () => ({ ok: true, open: false, error: null }),
    });
    t.after(() => pool.stop());
    await pool.start();

    enqueueCard(join(f.dir), card(f, "T-LEAK-1", f.app));
    await pool.tick();

    const worker = fake.opened.find((h) => h.role === "worker");
    assert.ok(worker, "worker session opened");
    assert.equal(worker.closed, true, "parked agent_no_delivery worker handle must close immediately");

    const state = JSON.parse(readFileSync(join(f.dir, "sessions.state.json"), "utf8"));
    assert.ok(
      !(state.managedPids ?? []).includes(worker.pid),
      `closed parked worker pid ${worker.pid} must not remain in managedPids`,
    );
    const key = workerKey("T-LEAK-1", 1);
    assert.equal(state.projects[key]?.pid, null, "persisted pid cleared after close");
    assert.equal(state.projects[key]?.status, "idle");
    assert.ok(state.projects[key]?.sessionId, "resume id preserved for future re-dispatch");
  });

  it("closes an idle worker whose turn ended even when stray handle events arrive while non-busy", async (t) => {
    const f = fixture(t);
    let clockMs = Date.parse("2026-12-18T03:00:00.000Z");
    const fake = fakePool();
    const origOpen = fake.openSession;
    fake.openSession = (opts) => {
      const handle = origOpen(opts);
      handle.pid = 41002;
      return handle;
    };
    const pool = createSessionPool({
      opts: optsFor(f, { projectIdleMs: 60_000 }),
      kindPool: fake,
      now: () => clockMs,
    });
    t.after(() => pool.stop());
    await pool.start();

    enqueueCard(join(f.dir), card(f, "T-IDLE-1", f.app));
    await pool.tick();

    const worker = fake.opened.find((h) => h.role === "worker");
    assert.ok(worker, "worker session opened");
    assert.equal(worker.closed, false, "completed turn stays warm until idle window expires");

    // Advance 40s and emit stray background-subprocess output while the session is idle (busy=false).
    clockMs += 40_000;
    fake.onEvent?.({ type: "output", cwd: f.app, sessionId: worker.sessionId, text: "maven noise" });

    // Advance another 30s (total 70s > 60s projectIdleMs): stray event must NOT have reset lastUsedAt.
    clockMs += 30_000;
    await pool.evictIdle();

    assert.equal(worker.closed, true, "evictIdle closes idle worker despite stray non-busy events");
    const state = JSON.parse(readFileSync(join(f.dir, "sessions.state.json"), "utf8"));
    assert.ok(
      !(state.managedPids ?? []).includes(worker.pid),
      "evicted worker pid removed from managedPids",
    );
  });

  it("closes an already-open worker entry before opening a fresh session on force_fresh re-dispatch", async (t) => {
    const f = fixture(t);
    const fake = fakePool();
    const origOpen = fake.openSession;
    let nextPid = 41010;
    fake.openSession = (opts) => {
      const handle = origOpen(opts);
      handle.pid = nextPid++;
      return handle;
    };
    const pool = createSessionPool({ opts: optsFor(f), kindPool: fake });
    t.after(() => pool.stop());
    await pool.start();

    // First turn leaves the warm worker entry open in memory.
    enqueueCard(join(f.dir), { ...card(f, "T-FRESH-1", f.app), id: "row-1" });
    await pool.tick();
    const first = fake.opened.find((h) => h.role === "worker");
    assert.equal(first.closed, false);

    // Second turn on the same worker_key with force_fresh=true must close `first` and open a new handle.
    enqueueCard(join(f.dir), {
      ...card(f, "T-FRESH-1", f.app),
      id: "row-2",
      force_fresh: true,
    });
    await pool.tick();

    const workers = fake.opened.filter((h) => h.role === "worker");
    assert.equal(workers.length, 2, "a fresh handle was opened");
    assert.equal(first.closed, true, "old handle closed before opening fresh handle");
    assert.equal(workers[1].prompts.length, 1, "new handle received the prompt");
    const state = JSON.parse(readFileSync(join(f.dir, "sessions.state.json"), "utf8"));
    assert.ok(!(state.managedPids ?? []).includes(first.pid), "old pid removed from managedPids");
  });

  it("invalidateKind closes idle sessions of that kind immediately (keeping ADR 0055 resume id), drains busy turns after completion, and publishes runtimeWatch snapshot (TP-0837)", async (t) => {
    const f = fixture(t);
    let releaseBusyTurn = null;
    let busyCount = 0;
    const claudePool = fakePool({
      behavior: async ({ prompt }) => {
        if (String(prompt).includes("T-BUSY-1") && busyCount === 0) {
          busyCount += 1;
          await new Promise((resolve) => {
            releaseBusyTurn = resolve;
          });
        }
        return { ok: true, result: "ok" };
      },
    });
    claudePool.actorKind = "claude";
    let claudeInvalidates = 0;
    Object.defineProperty(claudePool, "drainingServerCount", {
      get() {
        return claudePool.opened.filter((h) => h.role === "worker" && !h.closed).length;
      },
    });
    claudePool.invalidate = async () => {
      claudeInvalidates += 1;
      return { ok: true, actorKind: "claude", closed: 0, draining: 1, serversClosed: 0, serversDraining: 2 };
    };

    const codexPool = fakePool();
    codexPool.actorKind = "codex";

    const logs = [];
    const pool = createSessionPool({
      opts: optsFor(f, { maxConcurrency: 4, projectConcurrency: 4 }),
      kindPools: new Map([
        ["claude", claudePool],
        ["codex", codexPool],
      ]),
      log: (line, meta) => logs.push({ line, meta }),
    });
    t.after(() => pool.stop());
    await pool.start();

    // 1. Open one idle claude worker and one idle codex worker.
    enqueueCard(join(f.dir), { ...card(f, "T-IDLE-CLAUDE", f.app), id: "r-idle-c", actor_kind: "claude" });
    enqueueCard(join(f.dir), { ...card(f, "T-IDLE-CODEX", f.app), id: "r-idle-x", actor_kind: "codex" });
    await pool.tick();
    const idleClaude = claudePool.opened.find((h) => h.role === "worker");
    const idleCodex = codexPool.opened.find((h) => h.role === "worker");
    assert.ok(idleClaude && idleCodex);
    assert.equal(idleClaude.closed, false);
    assert.equal(idleCodex.closed, false);

    // 2. Start one busy claude worker turn (non-blocking tick via dispatchOnly=true).
    enqueueCard(join(f.dir), { ...card(f, "T-BUSY-1", f.app), id: "r-busy-c", actor_kind: "claude" });
    await pool.tick({ dispatchOnly: true });
    // Wait until the busy turn enters send().
    const deadline = Date.now() + 2000;
    while (releaseBusyTurn === null && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 10));
    }
    assert.ok(releaseBusyTurn !== null, "busy turn started");
    const busyClaude = claudePool.opened.filter((h) => h.role === "worker")[1];
    assert.equal(busyClaude.closed, false);

    // 3. Invalidate ONLY claude: idleClaude closes immediately, idleCodex stays open, busyClaude is NOT killed!
    const inv = await pool.invalidateKind("claude", { reason: "llm_config_changed" });
    assert.equal(inv.ok, true);
    assert.equal(inv.generation, 1);
    assert.equal(inv.closedSessions, 1);
    assert.equal(inv.drainingSessions, 1);
    assert.equal(inv.serversClosed, 1, "idle draining server evicted during closeEntry counted as closed");
    assert.equal(inv.serversDraining, 1, "busy draining server remains counted as draining");
    assert.equal(claudeInvalidates, 1);
    assert.equal(idleClaude.closed, true, "idle claude worker closed immediately");
    assert.equal(idleCodex.closed, false, "untouched codex worker stays open");
    assert.equal(busyClaude.closed, false, "in-flight claude worker is NOT killed");
    assert.equal(busyClaude.interruptCalls, 0, "in-flight claude worker is NOT interrupted");

    // ADR 0055 same-round resume id is preserved on the closed idle worker record!
    const stateMid = JSON.parse(readFileSync(join(f.dir, "sessions.state.json"), "utf8"));
    assert.ok(
      stateMid.projects[workerKey("T-IDLE-CLAUDE", 1)]?.sessionId,
      "closed idle worker preserves sessionId for ADR 0055 same-round resume",
    );
    assert.equal(stateMid.runtimeWatch?.kindGenerations?.claude, 1);
    assert.equal(stateMid.runtimeWatch?.lastRecycle?.actorKind, "claude");
    assert.equal(stateMid.runtimeWatch?.lastRecycle?.reason, "llm_config_changed");

    // 4. Release the busy turn -> settlement completes and auto-recycles busyClaude!
    releaseBusyTurn();
    const waitClose = Date.now() + 2000;
    while (!busyClaude.closed && Date.now() < waitClose) {
      await new Promise((r) => setTimeout(r, 10));
    }
    assert.equal(busyClaude.closed, true, "busy claude worker automatically closed after turn settled");
    assert.ok(
      logs.some((e) => e.meta?.event === "pool_kind_invalidated" && e.meta?.actorKind === "claude"),
      "emitted pool_kind_invalidated structured log",
    );
    assert.ok(
      logs.some((e) => e.meta?.event === "session_recycled_after_turn" && e.meta?.actorKind === "claude"),
      "emitted session_recycled_after_turn structured log",
    );

    // 5. Next dispatch for T-BUSY-1 spawns a fresh handle (rebuilt with new config) while keeping same-round resume id!
    enqueueCard(join(f.dir), { ...card(f, "T-BUSY-1", f.app), id: "r-busy-c-2", actor_kind: "claude" });
    await pool.tick();
    const claudeWorkers = claudePool.opened.filter((h) => h.role === "worker");
    assert.equal(claudeWorkers.length, 3, "new claude worker spawned after recycle");
    assert.equal(
      claudeWorkers[2].sessionId,
      busyClaude.sessionId,
      "rebuilt worker kept same-round resume session id",
    );

    // 6. Status snapshot reflects runtimeWatch updates.
    pool.setRuntimeWatchSnapshot({ availableKinds: ["claude", "codex"], roleCount: 2, roles: ["Developer", "Reviewer"] });
    const st = pool.status();
    assert.deepEqual(st.runtimeWatch.availableKinds, ["claude", "codex"]);
    assert.equal(st.runtimeWatch.kindGenerations.claude, 1);
  });
});

describe("TP-0843 — idle resident session & MCP subprocess leak fixes", () => {
  it("drainInterrupts on a terminal card closes the live idle claude session and its MCP grandchild via closeEntry (and preserves leaked tombstone on failure)", async (t) => {
    if (skipOnWindows(t, "Windows lacks POSIX detached process groups")) return;
    const f = fixture(t);
    const gcPidFile = join(f.dir, "mcp-gc.pid");
    const mcpScript = join(f.dir, "fake-mcp.mjs");
    writeFileSync(
      mcpScript,
      [
        'import { writeFileSync } from "node:fs";',
        'process.on("SIGTERM", () => {});',
        `writeFileSync(${JSON.stringify(gcPidFile)}, String(process.pid));`,
        "setInterval(() => {}, 1000);",
      ].join("\n"),
    );
    const bin = writeFakeCli(
      f.dir,
      "fake-claude-with-mcp.mjs",
      `
      import { spawn } from "node:child_process";
      import readline from "node:readline";
      spawn(process.execPath, [${JSON.stringify(mcpScript)}], { stdio: "ignore" });
      const rl = readline.createInterface({ input: process.stdin });
      rl.on("line", () => {
        console.log(JSON.stringify({ type: "system", subtype: "init", session_id: "sid-mcp-1" }));
        console.log(JSON.stringify({ type: "result", subtype: "success", is_error: false, session_id: "sid-mcp-1", result: "done" }));
      });
      setInterval(() => {}, 1000);
      `,
    );

    const realClaude = createClaudePool({
      opts: { closeStdinGraceMs: 40, closeTermGraceMs: 80, closeKillGraceMs: 1_500 },
      log: () => {},
      bin,
    });
    const pool = createSessionPool({
      opts: optsFor(f, { projectIdleMs: 60_000, sessionMaxAgeMs: 600_000 }),
      kindPool: realClaude,
      log: () => {},
    });
    t.after(async () => {
      await pool.stop();
      await realClaude.close().catch(() => {});
      try {
        const gc = Number(readFileSync(gcPidFile, "utf8").trim());
        if (Number.isInteger(gc) && gc > 1) process.kill(gc, "SIGKILL");
      } catch {
        // Already exited.
      }
    });
    assert.equal((await pool.start()).ok, true);

    enqueueCard(f.dir, {
      ...card(f, "TP-843-MCP", f.app),
      task_id: "uuid-tp-843-mcp",
      enqueuedAt: "2026-12-20T00:00:00.000Z",
    });
    await pool.tick();
    const key = workerKey("TP-843-MCP", 1);
    const before = JSON.parse(readFileSync(join(f.dir, "sessions.state.json"), "utf8"));
    const childPid = before.projects[key]?.pid;
    assert.ok(Number.isInteger(childPid) && childPid > 1, "claude child pid recorded");

    const waitAlive = async (pred) => {
      const deadline = Date.now() + 3_000;
      while (Date.now() < deadline) {
        if (pred()) return true;
        await new Promise((r) => setTimeout(r, 25));
      }
      return pred();
    };
    const isAlivePid = (pid) => {
      if (!Number.isInteger(pid) || pid <= 1) return false;
      try {
        process.kill(pid, 0);
        return true;
      } catch (err) {
        return err?.code === "EPERM";
      }
    };
    let gcPid = null;
    assert.equal(
      await waitAlive(() => {
        try {
          const raw = readFileSync(gcPidFile, "utf8").trim();
          if (/^\d+$/.test(raw)) {
            gcPid = Number(raw);
            return isAlivePid(gcPid);
          }
        } catch {
          // Not written yet.
        }
        return false;
      }),
      true,
      "simulated MCP grandchild started",
    );

    // Card's queue row is now terminal (`done`), while its idle claude process + MCP grandchild remain open.
    // A claim-cycle exit interrupt arrives -> drainInterrupts terminal branch must closeEntry & terminate the process group!
    requestInterrupt(f.dir, {
      taskId: "uuid-tp-843-mcp",
      card: "TP-843-MCP",
      from: "in_review",
      to: "done",
      requestedAt: "2026-12-20T00:05:00.000Z",
    });
    await pool.drainInterrupts();

    assert.equal(
      await waitAlive(() => !isAlivePid(childPid) && !isAlivePid(gcPid)),
      true,
      "drainInterrupts terminal branch must terminate both idle claude child and its MCP grandchild",
    );
    assert.equal(realClaude.size, 0);
    const after = JSON.parse(readFileSync(join(f.dir, "sessions.state.json"), "utf8"));
    assert.equal(after.projects[key], undefined, "cleanly closed terminal session record removed");
    assert.deepEqual(after.managedPids, [], "managedPids must not retain terminated claude pid");
  });

  it("openSession replacement closes live poisoned/mismatch session via closeEntry and preserves leaked tombstone on failure", async (t) => {
    const f = fixture(t);
    const liveChild = await spawnFakeAgent(t, { cwd: f.app });
    const liveToken = processStartToken(liveChild.pid);
    const liveChild2 = await spawnFakeAgent(t, { cwd: f.app });
    let openedCount = 0;
    let firstHandle = null;
    const closeCalls = [];

    const stubPool = {
      actorKind: "claude",
      ownsProcess: true,
      openSession({ cwd, sessionId }) {
        openedCount += 1;
        const idx = openedCount;
        const pid = idx === 1 ? liveChild.pid : liveChild2.pid;
        const handle = {
          cwd,
          actorKind: "claude",
          sessionId: sessionId ?? `sid-rep-${idx}`,
          pid,
          exited: false,
          ownsProcess: true,
          closed: false,
          resumeMismatch: false,
          async send() {
            return { ok: true, result: "ok", sessionId: `sid-rep-${idx}`, cwd };
          },
          async close() {
            closeCalls.push(pid);
            if (idx === 1) {
              throw new DomainError(ERROR_CODE.SESSION_CLOSE_FAILED, {
                message: "replacement close failed",
                details: { pid, method: "leaked" },
              });
            }
            this.closed = true;
            this.exited = true;
            return { ok: true, exited: true, method: "clean" };
          },
        };
        if (idx === 1) firstHandle = handle;
        return handle;
      },
      async close() {},
    };

    const pool = createSessionPool({
      opts: optsFor(f, { projectIdleMs: 60_000 }),
      kindPool: stubPool,
      log: () => {},
    });
    t.after(() => pool.stop());
    assert.equal((await pool.start()).ok, true);

    enqueueCard(f.dir, card(f, "TP-843-REP", f.app));
    await pool.tick();
    assert.equal(openedCount, 1);

    // Mark the live open session as resumeMismatch before the next dispatch -> must closeEntry & preserve leaked tombstone!
    firstHandle.resumeMismatch = true;
    enqueueCard(f.dir, { ...card(f, "TP-843-REP", f.app), id: "TP-843-REP-worker-2" });
    await pool.tick();
    assert.equal(openedCount, 2);
    assert.ok(closeCalls.includes(liveChild.pid), "replacement path must await closeEntry on old handle");

    const state = JSON.parse(readFileSync(join(f.dir, "sessions.state.json"), "utf8"));
    const leakKey = `leaked:${workerKey("TP-843-REP", 1)}:${liveChild.pid}`;
    assert.ok(state.projects[leakKey], `expected leaked tombstone ${leakKey} in ${JSON.stringify(Object.keys(state.projects))}`);
    assert.equal(state.projects[leakKey].pid, liveChild.pid);
    assert.equal(state.projects[leakKey].pidStart, liveToken);
    assert.equal(state.projects[leakKey].leaked, true);
  });

  it("drainInterrupts terminal branch preserves leaked tombstone when closeEntry fails to terminate live child", async (t) => {
    const f = fixture(t);
    const liveChild = await spawnFakeAgent(t, { cwd: f.app });
    const liveToken = processStartToken(liveChild.pid);
    let closeAttempts = 0;

    const stubbornPool = {
      actorKind: "claude",
      ownsProcess: true,
      openSession({ cwd, sessionId }) {
        return {
          cwd,
          actorKind: "claude",
          sessionId: sessionId ?? "sid-stubborn-1",
          pid: liveChild.pid,
          exited: false,
          ownsProcess: true,
          closed: false,
          async send() {
            return { ok: true, result: "ok", sessionId: "sid-stubborn-1", cwd };
          },
          async close() {
            closeAttempts += 1;
            throw new DomainError(ERROR_CODE.SESSION_CLOSE_FAILED, {
              message: "stubborn child did not exit",
              details: { pid: liveChild.pid, method: "leaked" },
            });
          },
        };
      },
      async close() {},
    };

    const pool = createSessionPool({
      opts: optsFor(f, { projectIdleMs: 60_000 }),
      kindPool: stubbornPool,
      log: () => {},
    });
    t.after(() => pool.stop());
    assert.equal((await pool.start()).ok, true);

    enqueueCard(f.dir, {
      ...card(f, "TP-843-LEAK", f.app),
      task_id: "uuid-tp-843-leak",
      enqueuedAt: "2026-12-20T00:00:00.000Z",
    });
    await pool.tick();
    const key = workerKey("TP-843-LEAK", 1);

    requestInterrupt(f.dir, {
      taskId: "uuid-tp-843-leak",
      card: "TP-843-LEAK",
      from: "in_review",
      to: "done",
      requestedAt: "2026-12-20T00:05:00.000Z",
    });
    await pool.drainInterrupts();

    assert.equal(closeAttempts, 1, "terminal interrupt must attempt closeEntry once");
    assert.equal(pool.sessions.has(key), false, "failed close removes entry from live sessions map");
    const after = JSON.parse(readFileSync(join(f.dir, "sessions.state.json"), "utf8"));
    assert.ok(after.projects[key], "leaked tombstone must be preserved when closeEntry fails");
    assert.equal(after.projects[key].leaked, true);
    assert.equal(after.projects[key].dropped, true);
    assert.equal(after.projects[key].pid, liveChild.pid);
    assert.equal(after.projects[key].pidStart, liveToken);
    assert.equal(after.managedPids.includes(liveChild.pid), false, "leaked pid must not remain in managedPids");
  });

  it("dangling per-session handle in kindPool does not pollute managedPids and is actively closed by scanOrphans()", async (t) => {
    if (skipOnWindows(t, "Windows lacks POSIX detached process groups")) return;
    const f = fixture(t);
    const bin = writeFakeCli(
      f.dir,
      "fake-claude-dangling.mjs",
      `
      import readline from "node:readline";
      const rl = readline.createInterface({ input: process.stdin });
      rl.on("line", () => {
        console.log(JSON.stringify({ type: "system", subtype: "init", session_id: "sid-dangling" }));
        console.log(JSON.stringify({ type: "result", subtype: "success", is_error: false, session_id: "sid-dangling", result: "done" }));
      });
      setInterval(() => {}, 1000);
      `,
    );

    const realClaude = createClaudePool({
      opts: { closeStdinGraceMs: 40, closeTermGraceMs: 80, closeKillGraceMs: 1_000 },
      log: () => {},
      bin,
    });
    const pool = createSessionPool({
      opts: optsFor(f, { projectIdleMs: 60_000 }),
      kindPool: realClaude,
      log: () => {},
    });
    t.after(async () => {
      await pool.stop();
      await realClaude.close().catch(() => {});
    });
    assert.equal((await pool.start()).ok, true);

    // Open a handle directly on the per-session kindPool (simulating a detached handle absent from `sessions` Map).
    const danglingHandle = realClaude.openSession({ cwd: f.app, role: "worker" });
    const danglingPid = danglingHandle.pid;
    assert.ok(Number.isInteger(danglingPid) && danglingPid > 1);
    assert.equal(realClaude.size, 1);

    // Also run a normal card so persistState() runs and writes managedPids.
    enqueueCard(f.dir, card(f, "TP-843-DANGLING", f.app));
    await pool.tick();
    const stateBefore = JSON.parse(readFileSync(join(f.dir, "sessions.state.json"), "utf8"));
    assert.equal(
      stateBefore.managedPids.includes(danglingPid),
      false,
      "dangling per-session handle in kindPool must NOT pollute managedPids",
    );

    // scanOrphans() must detect, close, and reap the dangling per-session handle!
    const scan = await pool.scanOrphans();
    assert.equal(scan.scanned, true);
    assert.ok(scan.reaped >= 1, `expected scanOrphans to reap dangling handle, got ${JSON.stringify(scan)}`);
    assert.equal(danglingHandle.closed, true, "dangling handle must be closed by scanOrphans()");
    assert.equal(realClaude.size, 1, "only the active managed session should remain in kindPool");
    let danglingAlive = true;
    try {
      process.kill(danglingPid, 0);
    } catch {
      danglingAlive = false;
    }
    assert.equal(danglingAlive, false, "dangling child process must be dead after scanOrphans()");
  });
});

describe("TP-0847 — remaining leak boundary hardening & Layer 3 zero-leak lifecycle matrix", () => {
  it("reapPreviousChildren() reaps shared JSON-RPC servers and managedPids after SIGKILL crash while sparing pidStart-mismatched reused PIDs and non-agent legacy PIDs", async (t) => {
    const f = fixture(t);
    const table = createFakeProcessTable({ startPid: 61_000 });
    const deadPoolPid = 60_999;

    // 1. Previous pool ran with an idle shared codex server (persisted in managedPids + managedPidMeta, NO active projects pid).
    const sharedServer = table.spawnProcess({
      actorKind: "codex",
      shared: true,
      ppid: 1, // reparented to PID 1 after previous pool was SIGKILLed
      ignoreSigterm: true,
    });
    // 2. Previous managedPids-only per-session child with matching pidStart.
    const managedOnly = table.spawnProcess({
      actorKind: "claude",
      shared: false,
      ppid: 1,
    });
    // 3. Reused PID in managedPidMeta whose live pidStart does NOT match (MUST survive!).
    const reusedSlot = table.spawnProcess({
      actorKind: "codex",
      shared: true,
      ppid: 1,
    });
    const oldReusedToken = reusedSlot.pidStart;
    table.exitProcess(reusedSlot.pid);
    table.reusePid(reusedSlot.pid, {
      command: "node innocent-user-server.mjs",
      trackedByFixture: false,
    });
    // 4. Legacy managedPids entry WITHOUT pidStart matching an agent CLI cmdline -> reaped!
    const legacyAgent = table.spawnProcess({
      actorKind: "antigravity",
      shared: true,
      ppid: 1,
      command: "agy acp --stdio",
    });
    // 5. Legacy managedPids entry WITHOUT pidStart whose cmdline is NOT an agent CLI -> MUST survive!
    const legacyNonAgent = table.spawnProcess({
      ppid: 1,
      command: "python3 unrelated-script.py",
      trackedByFixture: false,
    });

    writeFileSync(
      join(f.dir, "sessions.state.json"),
      JSON.stringify({
        version: 3,
        poolPid: deadPoolPid,
        poolPidStart: "dead-pool-tok",
        phase: "running",
        managedPids: [
          sharedServer.pid,
          managedOnly.pid,
          reusedSlot.pid,
          legacyAgent.pid,
          legacyNonAgent.pid,
        ],
        managedPidMeta: {
          [String(sharedServer.pid)]: {
            pidStart: sharedServer.pidStart,
            actorKind: "codex",
            shared: true,
          },
          [String(managedOnly.pid)]: {
            pidStart: managedOnly.pidStart,
            actorKind: "claude",
            shared: false,
          },
          [String(reusedSlot.pid)]: {
            pidStart: oldReusedToken,
            actorKind: "codex",
            shared: true,
          },
        },
        projects: {
          // Idle logical session already cleared its pid, leaving sharedServer ONLY in managedPids!
          "worker:TP-OLD-CODEX:r1": {
            actorKind: "codex",
            cwd: f.app,
            pid: null,
            pidStart: null,
            leaked: false,
            closedAt: "2026-12-20T00:00:00.000Z",
          },
        },
      }),
    );

    const kindPool = table.createPerSessionKindPool({ actorKind: "claude" });
    const pool = createSessionPool({
      opts: optsFor(f),
      kindPool,
      isAlive: table.isAlive,
      processInspector: table.processInspector,
      reapGraceMs: 20,
      orphanKillGraceMs: 40,
      log: () => {},
    });
    t.after(async () => {
      await pool.stop();
      table.assertNoProcessLeak(pool, { stateDir: f.dir, kindPools: [kindPool], stopped: true });
    });

    const started = await pool.start();
    assert.equal(started.ok, true);
    assert.equal(started.reaped, 3, "must reap shared server, managed-only child, and legacy agent cmdline");
    assert.equal(table.isAlive(sharedServer.pid), false, "previous shared JSON-RPC server must be reaped");
    assert.equal(table.isAlive(managedOnly.pid), false, "previous managedPids-only child must be reaped");
    assert.equal(table.isAlive(legacyAgent.pid), false, "legacy agent CLI in managedPids must be reaped");
    assert.equal(table.isAlive(reusedSlot.pid), true, "pidStart-mismatched reused PID must NEVER be killed");
    assert.equal(table.isAlive(legacyNonAgent.pid), true, "non-agent legacy PID must NEVER be killed");
    table.assertNoProcessLeak(pool, { stateDir: f.dir, kindPools: [kindPool], label: "after crash-restart reap" });
  });

  it("reapPreviousChildren() never lets legacy managedPids fallback override previousProjects cwd_mismatch, cmdline_mismatch, or process_unreadable rejections (TP-0847 R2)", async (t) => {
    const f = fixture(t);
    const table = createFakeProcessTable({ startPid: 61_500 });
    const deadPoolPid = 61_499;

    // 1. Legacy record (no pidStart, no managedPidMeta): live process IS an agent CLI (`claude -p`),
    //    but its cwd is a different project (`f.api` instead of `f.app`) -> cwd_mismatch!
    const cwdMismatchProc = table.spawnProcess({
      actorKind: "claude",
      cwd: f.api,
      ppid: 1,
      trackedByFixture: false,
    });
    // 2. Legacy record: projects says `actorKind: "claude"`, but live process is `codex app-server`
    //    in `f.app` -> cmdline_mismatch for claude!
    const kindMismatchProc = table.spawnProcess({
      actorKind: "codex",
      cwd: f.app,
      ppid: 1,
      trackedByFixture: false,
    });
    // 3. Legacy record: process is alive, but readProcessInfo returns null -> process_unreadable!
    const unreadableProc = table.spawnProcess({
      actorKind: "claude",
      cwd: f.app,
      ppid: 1,
      trackedByFixture: false,
    });
    // 4. Positive control: a legacy record rejected ONLY by missing cwd in projects, BUT with an
    //    explicit matching `managedPidMeta.pidStart` -> explicit pidStart proof IS still honored!
    const explicitTokenProc = table.spawnProcess({
      actorKind: "codex",
      shared: true,
      cwd: f.app,
      ppid: 1,
    });

    writeFileSync(
      join(f.dir, "sessions.state.json"),
      JSON.stringify({
        version: 3,
        poolPid: deadPoolPid,
        poolPidStart: "dead-pool-r2",
        phase: "running",
        managedPids: [
          cwdMismatchProc.pid,
          kindMismatchProc.pid,
          unreadableProc.pid,
          explicitTokenProc.pid,
        ],
        managedPidMeta: {
          // Only explicitTokenProc carries an explicit pidStart; the first 3 are legacy bare managedPids.
          [String(explicitTokenProc.pid)]: {
            pidStart: explicitTokenProc.pidStart,
            actorKind: "codex",
            shared: true,
          },
        },
        projects: {
          "worker:TP-CWD-MISMATCH:r1": {
            actorKind: "claude",
            cwd: f.app,
            pid: cwdMismatchProc.pid,
            pidStart: null,
          },
          "worker:TP-KIND-MISMATCH:r1": {
            actorKind: "claude",
            cwd: f.app,
            pid: kindMismatchProc.pid,
            pidStart: null,
          },
          "worker:TP-UNREADABLE:r1": {
            actorKind: "claude",
            cwd: f.app,
            pid: unreadableProc.pid,
            pidStart: null,
          },
          "worker:TP-EXPLICIT-TOKEN:r1": {
            actorKind: "codex",
            cwd: null,
            pid: explicitTokenProc.pid,
            pidStart: null,
          },
        },
      }),
    );

    const kindPool = table.createPerSessionKindPool({ actorKind: "claude" });
    const inspector = {
      ...table.processInspector,
      readProcessInfo: (pid) =>
        pid === unreadableProc.pid ? null : table.processInspector.readProcessInfo(pid),
    };
    const pool = createSessionPool({
      opts: optsFor(f),
      kindPool,
      isAlive: table.isAlive,
      processInspector: inspector,
      reapGraceMs: 20,
      orphanKillGraceMs: 40,
      log: () => {},
    });
    t.after(async () => {
      await pool.stop();
      table.assertNoProcessLeak(pool, { stateDir: f.dir, kindPools: [kindPool], stopped: true });
    });

    const started = await pool.start();
    assert.equal(started.ok, true);
    assert.equal(started.reaped, 1, "only explicit pidStart match should be reaped");
    assert.equal(table.isAlive(explicitTokenProc.pid), false, "explicit managedPidMeta pidStart match must be reaped");
    assert.equal(table.isAlive(cwdMismatchProc.pid), true, "legacy cwd_mismatch must NEVER be overridden by managedPids");
    assert.equal(table.isAlive(kindMismatchProc.pid), true, "legacy cmdline_mismatch (actorKind) must NEVER be overridden by managedPids");
    assert.equal(table.isAlive(unreadableProc.pid), true, "legacy process_unreadable must NEVER be overridden by managedPids");
    table.assertNoProcessLeak(pool, { stateDir: f.dir, kindPools: [kindPool], label: "after legacy rejection guard" });
  });

  it("during enospcCircuit.open, tick() still runs evictIdle() and scanOrphans() without disk write storms and flushes cleanly on recovery", async (t) => {
    const f = fixture(t);
    const table = createFakeProcessTable({ startPid: 62_000 });
    let clock = Date.parse("2026-12-20T01:00:00.000Z");
    let failWrites = false;
    let writeAttemptsDuringEnospc = 0;
    const logs = [];

    const fsShim = {
      writeFileSync(path, data, enc) {
        if (failWrites) {
          writeAttemptsDuringEnospc += 1;
          throw Object.assign(new Error("ENOSPC: no space left on device"), { code: "ENOSPC" });
        }
        return writeFileSync(path, data, enc);
      },
    };

    const kindPool = table.createPerSessionKindPool({ actorKind: "claude" });
    const pool = createSessionPool({
      opts: optsFor(f, { projectIdleMs: 1_000, sessionMaxAgeMs: 600_000 }),
      kindPool,
      now: () => clock,
      isAlive: table.isAlive,
      processInspector: table.processInspector,
      orphanScanMs: 1_000,
      orphanGraceMs: 20,
      orphanKillGraceMs: 40,
      enospcProbeBackoffMs: [60_000],
      fs: fsShim,
      log: (line, meta) => logs.push({ line, meta }),
    });
    t.after(async () => {
      failWrites = false;
      await pool.stop();
      table.assertNoProcessLeak(pool, { stateDir: f.dir, kindPools: [kindPool], stopped: true });
    });
    assert.equal((await pool.start()).ok, true);

    // 1. Open and settle TP-IDLE-ENOSPC so it sits idle in pool.sessions.
    enqueueCard(f.dir, card(f, "TP-IDLE-ENOSPC", f.app));
    await pool.tick();
    const idleKey = workerKey("TP-IDLE-ENOSPC", 1);
    const idlePid = pool.sessions.get(idleKey)?.handle?.pid;
    assert.ok(Number.isInteger(idlePid) && table.isAlive(idlePid));

    // 2. Enqueue TP-DEFERRED-ENOSPC, dispatch it, and trip ENOSPC during its settlement so it enters pendingSettlements.
    enqueueCard(f.dir, card(f, "TP-DEFERRED-ENOSPC", f.api));
    await pool.tick({ dispatchOnly: true });
    failWrites = true;
    const deferredKey = workerKey("TP-DEFERRED-ENOSPC", 1);
    assert.equal(
      await waitFor(() => pool.isEnospcOpen() && pool.status().pendingSettlements === 1),
      true,
      "ENOSPC circuit should open with 1 pending settlement",
    );
    const deferredPid = pool.sessions.get(deferredKey)?.handle?.pid;
    assert.ok(Number.isInteger(deferredPid) && table.isAlive(deferredPid));

    // 3. Also spawn an untracked direct OS agent child under this pool while ENOSPC is open.
    const orphanChild = table.spawnProcess({
      actorKind: "claude",
      ppid: process.pid,
      cwd: f.app,
    });

    // Reset write counter and error log baseline, advance clock past idle + orphanScanMs (but < 60s probe backoff).
    writeAttemptsDuringEnospc = 0;
    const errorCountBefore = logs.filter((e) => e.meta?.level === "error").length;
    clock += 5_000;
    const res = await pool.tick();
    assert.equal(res.cards.enospcPaused, true);

    // Idle session MUST be evicted, untracked orphan MUST be reaped, deferred-settlement session MUST survive!
    assert.equal(pool.sessions.has(idleKey), false, "idle session must be evicted during ENOSPC");
    assert.equal(table.isAlive(idlePid), false, "evicted idle session process must be dead");
    assert.equal(table.isAlive(orphanChild.pid), false, "untracked orphan child must be reaped during ENOSPC");
    assert.equal(pool.sessions.has(deferredKey), true, "deferred-settlement session must NOT be evicted");
    assert.equal(table.isAlive(deferredPid), true);
    assert.equal(writeAttemptsDuringEnospc, 0, "maintenance during ENOSPC must NOT cause disk write storms");
    assert.equal(
      logs.filter((e) => e.meta?.level === "error").length,
      errorCountBefore,
      "no error log storm while ENOSPC circuit is open",
    );
    table.assertNoProcessLeak(pool, {
      stateDir: f.dir,
      kindPools: [kindPool],
      enospcOpen: true,
      label: "during ENOSPC open",
    });

    // 4. Disk recovers -> next probe flushes state and replays pending settlement cleanly.
    failWrites = false;
    clock += 65_000;
    await pool.tick();
    assert.equal(pool.isEnospcOpen(), false);
    assert.equal(pool.status().pendingSettlements, 0);
    table.assertNoProcessLeak(pool, { stateDir: f.dir, kindPools: [kindPool], label: "after ENOSPC recovery" });
  });

  it("rekeyWorkerEntry() safely closes idle conflicts (preserving leaked tombstones on close failure) and defers busy conflicts", async (t) => {
    const f = fixture(t);
    const table = createFakeProcessTable({ startPid: 63_000 });
    let failClosePid = null;
    const kindPool = table.createPerSessionKindPool({
      actorKind: "claude",
      shouldFailClose: (proc) => proc.pid === failClosePid,
    });
    const pool = createSessionPool({
      opts: optsFor(f, { projectIdleMs: 60_000 }),
      kindPool,
      isAlive: table.isAlive,
      processInspector: table.processInspector,
      log: () => {},
    });
    t.after(() => pool.stop());
    assert.equal((await pool.start()).ok, true);

    // 1. Idle conflict (clean close): open r1 and an already-existing idle r2, then rework r1 -> r2.
    enqueueCard(f.dir, { ...card(f, "TP-REKEY-CLEAN", f.app), round: 1, id: "TP-REKEY-CLEAN-r1" });
    await pool.tick();
    const k1 = workerKey("TP-REKEY-CLEAN", 1);
    const k2 = workerKey("TP-REKEY-CLEAN", 2);
    const r1Pid = pool.sessions.get(k1).handle.pid;

    // Seed a conflicting idle entry at r2.
    const conflictHandle = kindPool.openSession({ cwd: f.app, role: "worker" });
    const conflictPid = conflictHandle.pid;
    pool.sessions.set(k2, {
      key: k2,
      cwd: f.app,
      role: "worker",
      actorKind: "claude",
      handle: conflictHandle,
      sessionId: conflictHandle.sessionId,
      startedAt: new Date().toISOString(),
      lastUsedAt: new Date().toISOString(),
      busy: false,
      worker: { card: "TP-REKEY-CLEAN", round: 2, status: "idle", worktree: f.app, agent: "Developer" },
    });

    enqueueCard(f.dir, {
      ...card(f, "TP-REKEY-CLEAN", f.app),
      id: "TP-REKEY-CLEAN-r2",
      round: 2,
      rework: true,
      carry_from_round: 1,
    });
    await pool.tick();
    assert.equal(pool.sessions.has(k1), false, "r1 key moved to r2");
    assert.equal(pool.sessions.get(k2)?.handle?.pid, r1Pid, "rekeyed r1 entry now owns r2");
    assert.equal(table.isAlive(conflictPid), false, "idle conflict at r2 must be closed, never leaked");
    table.assertNoProcessLeak(pool, { stateDir: f.dir, kindPools: [kindPool], label: "after clean conflict rekey" });

    // 2. Idle conflict where conflict.close() FAILS -> must preserve leaked tombstone under leaked:...
    const k3 = workerKey("TP-REKEY-CLEAN", 3);
    const stubbornHandle = kindPool.openSession({ cwd: f.app, role: "worker" });
    const stubbornPid = stubbornHandle.pid;
    failClosePid = stubbornPid;
    pool.sessions.set(k3, {
      key: k3,
      cwd: f.app,
      role: "worker",
      actorKind: "claude",
      handle: stubbornHandle,
      sessionId: stubbornHandle.sessionId,
      startedAt: new Date().toISOString(),
      lastUsedAt: new Date().toISOString(),
      busy: false,
      worker: { card: "TP-REKEY-CLEAN", round: 3, status: "idle", worktree: f.app, agent: "Developer" },
    });
    enqueueCard(f.dir, {
      ...card(f, "TP-REKEY-CLEAN", f.app),
      id: "TP-REKEY-CLEAN-r3",
      round: 3,
      rework: true,
      carry_from_round: 2,
    });
    await pool.tick();
    assert.equal(pool.sessions.get(k3)?.handle?.pid, r1Pid, "r2 rekeyed to r3 after closing stubborn conflict");
    const persisted = JSON.parse(readFileSync(join(f.dir, "sessions.state.json"), "utf8"));
    const leakKey = `leaked:${k3}:${stubbornPid}`;
    assert.equal(persisted.projects[leakKey]?.leaked, true, "failed conflict close must preserve leaked tombstone");
    assert.equal(persisted.projects[leakKey]?.pid, stubbornPid);
    table.assertNoProcessLeak(pool, {
      stateDir: f.dir,
      kindPools: [kindPool],
      allowLeakedTombstones: true,
      label: "after stubborn conflict rekey",
    });

    // Clean up stubborn leaked pid via scanOrphans() so we can verify busy conflict cleanly next.
    failClosePid = null;
    await pool.scanOrphans();
    assert.equal(table.isAlive(stubbornPid), false);

    // 3. Busy conflict at target key -> rekey must defer without overwriting or killing the busy entry!
    const k4 = workerKey("TP-REKEY-CLEAN", 4);
    const busyHandle = kindPool.openSession({ cwd: f.app, role: "worker" });
    const busyPid = busyHandle.pid;
    pool.sessions.set(k4, {
      key: k4,
      cwd: f.app,
      role: "worker",
      actorKind: "claude",
      handle: busyHandle,
      sessionId: busyHandle.sessionId,
      startedAt: new Date().toISOString(),
      lastUsedAt: new Date().toISOString(),
      busy: true,
      worker: { card: "TP-REKEY-CLEAN", round: 4, status: "running", worktree: f.app, agent: "Developer" },
    });
    enqueueCard(f.dir, {
      ...card(f, "TP-REKEY-CLEAN", f.app),
      id: "TP-REKEY-CLEAN-r4",
      round: 4,
      rework: true,
      carry_from_round: 3,
    });
    await pool.tick();
    assert.equal(pool.sessions.get(k4)?.handle?.pid, busyPid, "busy target entry must NOT be overwritten");
    assert.equal(table.isAlive(busyPid), true, "busy target entry process must stay alive");
    assert.equal(pool.sessions.get(k3)?.handle?.pid, r1Pid, "source entry remains intact when rekey defers");

    // Release busy flag and stop cleanly.
    pool.sessions.get(k4).busy = false;
    pool.sessions.get(k4).worker.status = "idle";
    await pool.stop();
    await kindPool.close();
    table.assertNoProcessLeak(pool, { stateDir: f.dir, kindPools: [kindPool], stopped: true });
  });

  it("invalidateKind() persists leaked:server tombstone immediately on shared server close failure and scanOrphans() reaps it", async (t) => {
    const f = fixture(t);
    const table = createFakeProcessTable({ startPid: 64_000 });
    let failServerClose = true;
    const codexPool = table.createSharedServerKindPool({
      actorKind: "codex",
      shouldFailServerClose: () => failServerClose,
    });
    const opts = optsFor(f, { actorKind: "codex", projectIdleMs: 60_000 });
    const pool = createSessionPool({
      opts,
      createKindPool: () => codexPool,
      isAlive: table.isAlive,
      processInspector: table.processInspector,
      orphanGraceMs: 20,
      orphanKillGraceMs: 40,
      log: () => {},
    });
    t.after(async () => {
      failServerClose = false;
      await pool.stop();
      table.assertNoProcessLeak(pool, { stateDir: f.dir, kindPools: [codexPool], stopped: true });
    });
    assert.equal((await pool.start()).ok, true);

    enqueueCard(f.dir, { ...card(f, "TP-INV-CODEX", f.app), actor_kind: "codex" });
    await pool.tick();
    const serverPid = codexPool.pid;
    assert.ok(Number.isInteger(serverPid) && table.isAlive(serverPid));
    const serverToken = table.startToken(serverPid);

    // invalidateKind("codex") fails to close the shared server -> must IMMEDIATELY persist leaked:server tombstone!
    const inv = await pool.invalidateKind("codex", { reason: "llm_config_changed" });
    assert.equal(inv.ok, true);
    const afterInv = JSON.parse(readFileSync(join(f.dir, "sessions.state.json"), "utf8"));
    const leakKey = `leaked:server:codex:${serverPid}`;
    assert.equal(afterInv.projects[leakKey]?.leaked, true, "invalidateKind must persist leaked:server tombstone immediately");
    assert.equal(afterInv.projects[leakKey]?.pid, serverPid);
    assert.equal(afterInv.projects[leakKey]?.pidStart, serverToken);
    assert.equal(
      afterInv.managedPids.includes(serverPid),
      false,
      "leaked shared server PID must be excluded from healthy managedPids",
    );
    table.assertNoProcessLeak(pool, {
      stateDir: f.dir,
      kindPools: [codexPool],
      allowLeakedTombstones: true,
      label: "after invalidateKind close failure",
    });

    // scanOrphans() must NOT be blocked by kindPool.pids and must reap leaked:server:codex:<pid>!
    const scan = await pool.scanOrphans();
    assert.equal(scan.reaped, 1, "scanOrphans() must reap leaked shared server tombstone");
    assert.equal(table.isAlive(serverPid), false, "leaked shared server must be dead after scanOrphans()");
    const afterScan = JSON.parse(readFileSync(join(f.dir, "sessions.state.json"), "utf8"));
    assert.equal(afterScan.projects[leakKey], undefined, "reaped leaked:server tombstone cleared");
    table.assertNoProcessLeak(pool, {
      stateDir: f.dir,
      kindPools: [codexPool],
      label: "after scanOrphans reaped leaked server",
    });
  });

  it("Layer 3 end-to-end lifecycle transition matrix (open -> evict -> replace -> interrupt -> invalidate -> stop) maintains zero leaks across per-session and shared pools", async (t) => {
    const f = fixture(t);
    const table = createFakeProcessTable({ startPid: 65_000 });
    let clock = Date.parse("2026-12-20T02:00:00.000Z");
    const claudePool = table.createPerSessionKindPool({ actorKind: "claude" });
    const codexPool = table.createSharedServerKindPool({ actorKind: "codex" });
    const kindPoolsMap = new Map([
      ["claude", claudePool],
      ["codex", codexPool],
    ]);
    const pool = createSessionPool({
      opts: optsFor(f, { projectIdleMs: 5_000, sessionMaxAgeMs: 600_000 }),
      kindPools: kindPoolsMap,
      now: () => clock,
      isAlive: table.isAlive,
      processInspector: table.processInspector,
      log: () => {},
    });
    assert.equal((await pool.start()).ok, true);

    // 1. Open both per-session (claude) and shared-server (codex) cards.
    enqueueCard(f.dir, { ...card(f, "TP-MX-1", f.app), task_id: "uuid-mx-1", actor_kind: "claude" });
    enqueueCard(f.dir, { ...card(f, "TP-MX-2", f.api), task_id: "uuid-mx-2", actor_kind: "codex" });
    await pool.tick();
    table.assertNoProcessLeak(pool, { stateDir: f.dir, kindPools: [claudePool, codexPool], label: "after open" });

    // 2. Replace via force_fresh on claude card.
    enqueueCard(f.dir, {
      ...card(f, "TP-MX-1", f.app),
      id: "TP-MX-1-worker-fresh",
      task_id: "uuid-mx-1",
      actor_kind: "claude",
      force_fresh: true,
    });
    await pool.tick();
    table.assertNoProcessLeak(pool, { stateDir: f.dir, kindPools: [claudePool, codexPool], label: "after replace" });

    // 3. Terminal interrupt on claude card.
    requestInterrupt(f.dir, {
      taskId: "uuid-mx-1",
      card: "TP-MX-1",
      from: "in_review",
      to: "done",
      requestedAt: new Date(clock + 1000).toISOString(),
    });
    await pool.drainInterrupts();
    table.assertNoProcessLeak(pool, { stateDir: f.dir, kindPools: [claudePool, codexPool], label: "after interrupt" });

    // 4. Invalidate codex kind -> closes idle codex session and shared server.
    await pool.invalidateKind("codex", { reason: "llm_config_changed" });
    table.assertNoProcessLeak(pool, { stateDir: f.dir, kindPools: [claudePool, codexPool], label: "after invalidate" });

    // 5. Re-open claude card, advance past idle, evict idle.
    enqueueCard(f.dir, { ...card(f, "TP-MX-3", f.app), actor_kind: "claude" });
    await pool.tick();
    clock += 10_000;
    await pool.evictIdle();
    table.assertNoProcessLeak(pool, { stateDir: f.dir, kindPools: [claudePool, codexPool], label: "after evictIdle" });

    // 6. Stop pool -> zero live processes remain!
    await pool.stop();
    await claudePool.close();
    await codexPool.close();
    table.assertNoProcessLeak(pool, {
      stateDir: f.dir,
      kindPools: [claudePool, codexPool],
      stopped: true,
      label: "after stop",
    });
  });
});

describe("TP-0850 — post-delivery immediate shrink, retired-token reaping, and pool-stop heartbeat abort", () => {
  function trackedPerSessionPool(table, extra = {}) {
    const opened = [];
    const base = table.createPerSessionKindPool({
      actorKind: "claude",
      ...extra,
      onSend({ prompt, handle, openOpts }) {
        handle.prompts.push(prompt);
        if (typeof extra.onSend === "function") {
          return extra.onSend({ prompt, handle, openOpts });
        }
        return { ok: true, result: "ok", sessionId: handle.sessionId, cwd: openOpts.cwd ?? null };
      },
    });
    const origOpen = base.openSession.bind(base);
    base.openSession = (openOpts = {}) => {
      const handle = origOpen(openOpts);
      handle.prompts = [];
      handle.openOpts = openOpts;
      opened.push(handle);
      return handle;
    };
    base.opened = opened;
    return base;
  }

  it("immediately closes resident worker process with dropSession=false on delivery (in_review/done/blocked/canceled) while preserving same-round resume and rework carry", async (t) => {
    const f = fixture(t);
    const table = createFakeProcessTable({ startPid: 66_000 });
    const kindPool = trackedPerSessionPool(table);
    let liveStatus = "in_review";
    const pool = createSessionPool({
      opts: optsFor(f, { projectIdleMs: 30 * 60_000, sessionMaxAgeMs: 60 * 60_000 }),
      kindPool,
      isAlive: table.isAlive,
      processInspector: table.processInspector,
      revalidateCard: async () => ({ ok: true, status: liveStatus, error: null }),
      log: () => {},
    });
    t.after(() => pool.stop());
    assert.equal((await pool.start()).ok, true);

    // 1. Worker delivers into in_review -> immediate shrink, sessionId & worker metadata preserved.
    const k1 = workerKey("TP-SHRINK-1", 1);
    enqueueCard(f.dir, {
      ...card(f, "TP-SHRINK-1", f.app),
      id: "TP-SHRINK-1-r1-a",
      round: 1,
      worker_key: k1,
    });
    await pool.tick();
    assert.equal(kindPool.opened.length, 1);
    const firstHandle = kindPool.opened[0];
    const firstPid = firstHandle.pid;
    assert.equal(pool.sessions.has(k1), false, "delivered worker must be evicted from live sessions map immediately");
    assert.equal(firstHandle.closed, true, "delivered worker handle must be closed immediately");
    assert.equal(table.isAlive(firstPid), false, "delivered worker OS process must be terminated immediately");
    const stateAfterDeliver = JSON.parse(readFileSync(join(f.dir, "sessions.state.json"), "utf8"));
    const recAfterDeliver = stateAfterDeliver.projects[k1];
    assert.ok(recAfterDeliver, "persisted session record must remain (dropSession=false)");
    assert.equal(recAfterDeliver.sessionId, firstHandle.sessionId, "sessionId must be preserved for resume");
    assert.equal(recAfterDeliver.pid, null);
    assert.equal(recAfterDeliver.status, "idle");
    assert.equal(recAfterDeliver.lastBoardStatus, "in_review");
    assert.ok(typeof recAfterDeliver.closedAt === "string" && recAfterDeliver.closedAt !== "");
    assert.ok(typeof recAfterDeliver.lastResumeAt === "string" && recAfterDeliver.lastResumeAt !== "");
    table.assertNoProcessLeak(pool, { stateDir: f.dir, kindPools: [kindPool], label: "after in_review shrink" });

    // 2. Same-round resume picks up the preserved sessionId via openSession({ sessionId }).
    liveStatus = "done";
    enqueueCard(f.dir, {
      ...card(f, "TP-SHRINK-1", f.app),
      id: "TP-SHRINK-1-r1-b",
      round: 1,
      worker_key: k1,
    });
    await pool.tick();
    assert.equal(kindPool.opened.length, 2, "same-round resume opens a fresh child resuming sessionId");
    const resumedHandle = kindPool.opened[1];
    assert.equal(
      resumedHandle.sessionId,
      firstHandle.sessionId,
      "same-round resume must pass the preserved sessionId",
    );
    assert.equal(pool.sessions.has(k1), false, "worker moving to done must also shrink immediately");
    assert.equal(table.isAlive(resumedHandle.pid), false);
    const stateAfterDone = JSON.parse(readFileSync(join(f.dir, "sessions.state.json"), "utf8"));
    assert.equal(stateAfterDone.projects[k1]?.resumeState, "resumed");
    assert.equal(stateAfterDone.projects[k1]?.lastBoardStatus, "done");
    table.assertNoProcessLeak(pool, { stateDir: f.dir, kindPools: [kindPool], label: "after done shrink" });

    // 3. Rework round after shrunk round 1 carries bounded transcript via replay.
    liveStatus = "blocked";
    const k2 = workerKey("TP-SHRINK-1", 2);
    enqueueCard(f.dir, {
      ...card(f, "TP-SHRINK-1", f.app),
      id: "TP-SHRINK-1-r2",
      round: 2,
      worker_key: k2,
      rework: true,
      carry_from_round: 1,
    });
    await pool.tick();
    assert.equal(kindPool.opened.length, 3);
    const reworkHandle = kindPool.opened[2];
    assert.match(reworkHandle.prompts[0], /rework round 2/i, "rework after shrink must still carry bounded transcript");
    assert.equal(pool.sessions.has(k2), false, "worker moving to blocked must shrink immediately");
    assert.equal(table.isAlive(reworkHandle.pid), false);

    // 4. Canceled also shrinks immediately.
    liveStatus = "canceled";
    const k3 = workerKey("TP-SHRINK-CANCELED", 1);
    enqueueCard(f.dir, {
      ...card(f, "TP-SHRINK-CANCELED", f.app),
      id: "TP-SHRINK-CANCELED-r1",
      round: 1,
      worker_key: k3,
    });
    await pool.tick();
    assert.equal(pool.sessions.has(k3), false, "worker moving to canceled must shrink immediately");
    assert.equal(table.isAlive(kindPool.opened[3].pid), false);
    table.assertNoProcessLeak(pool, { stateDir: f.dir, kindPools: [kindPool], label: "after canceled shrink" });
  });

  it("immediately closes resident reviewer process with dropSession=false after delivering a verdict", async (t) => {
    const f = fixture(t);
    const table = createFakeProcessTable({ startPid: 66_200 });
    const kindPool = trackedPerSessionPool(table);
    const pool = createSessionPool({
      opts: optsFor(f, { projectIdleMs: 30 * 60_000 }),
      kindPool,
      isAlive: table.isAlive,
      processInspector: table.processInspector,
      revalidateCard: async () => ({ ok: true, status: "in_review", error: null }),
      log: () => {},
    });
    t.after(() => pool.stop());
    assert.equal((await pool.start()).ok, true);

    const reviewKey = workerKey("R-SHRINK-1", 1, "reviewer");
    enqueueCard(f.dir, {
      ...card(f, "R-SHRINK-1", f.app, "reviewer"),
      id: "R-SHRINK-1-r1",
      round: 1,
      worker_key: reviewKey,
    });
    await pool.tick();
    assert.equal(kindPool.opened.length, 1);
    const reviewerHandle = kindPool.opened[0];
    assert.equal(pool.sessions.has(reviewKey), false, "delivered reviewer must be closed immediately");
    assert.equal(reviewerHandle.closed, true);
    assert.equal(table.isAlive(reviewerHandle.pid), false);
    const state = JSON.parse(readFileSync(join(f.dir, "sessions.state.json"), "utf8"));
    assert.equal(state.projects[reviewKey]?.sessionId, reviewerHandle.sessionId, "reviewer sessionId preserved");
    assert.equal(state.projects[reviewKey]?.pid, null);
    table.assertNoProcessLeak(pool, { stateDir: f.dir, kindPools: [kindPool], label: "after reviewer shrink" });
  });

  it("keeps resident worker process open when card remains in_progress (issue wait open question) and reuses it on resume", async (t) => {
    const f = fixture(t);
    const table = createFakeProcessTable({ startPid: 66_400 });
    const kindPool = trackedPerSessionPool(table);
    let liveStatus = "in_progress";
    const pool = createSessionPool({
      opts: optsFor(f, { projectIdleMs: 30 * 60_000 }),
      kindPool,
      isAlive: table.isAlive,
      processInspector: table.processInspector,
      revalidateCard: async () => ({ ok: true, status: liveStatus, error: null }),
      readOpenQuestion: async () => ({ ok: true, open: true, error: null }),
      log: () => {},
    });
    t.after(() => pool.stop());
    assert.equal((await pool.start()).ok, true);

    const k1 = workerKey("TP-WAIT-1", 1);
    enqueueCard(f.dir, {
      ...card(f, "TP-WAIT-1", f.app),
      id: "TP-WAIT-1-r1-wait",
      round: 1,
      worker_key: k1,
    });
    await pool.tick();
    assert.equal(kindPool.opened.length, 1);
    const handle = kindPool.opened[0];
    assert.equal(pool.sessions.has(k1), true, "worker waiting in_progress must remain resident");
    assert.equal(handle.closed, false);
    assert.equal(table.isAlive(handle.pid), true, "resident process stays alive while waiting for answer");

    // Once answered, next turn reuses the exact same resident process, then delivers -> shrinks.
    liveStatus = "in_review";
    enqueueCard(f.dir, {
      ...card(f, "TP-WAIT-1", f.app),
      id: "TP-WAIT-1-r1-deliver",
      round: 1,
      worker_key: k1,
    });
    await pool.tick();
    assert.equal(kindPool.opened.length, 1, "resumed turn must reuse the warm in_progress resident process");
    assert.equal(handle.prompts.length, 2);
    assert.equal(pool.sessions.has(k1), false, "after final delivery to in_review, resident process shrinks");
    assert.equal(table.isAlive(handle.pid), false);
    table.assertNoProcessLeak(pool, { stateDir: f.dir, kindPools: [kindPool], label: "after wait then deliver" });
  });

  it("scanOrphans() reaps real detached escaped grandchildren matching a retired session token and spares unrelated processes", async (t) => {
    if (skipOnWindows(t, "POSIX env-token reaping is not supported on win32")) return;
    const f = fixture(t);
    const retiredTok = "77777777-2222-4333-8444-555555555555";
    const unrelatedTok = "66666666-2222-4333-8444-555555555555";
    const sleeper = join(f.dir, "escaped-sleeper.mjs");
    writeFileSync(
      sleeper,
      ['process.on("SIGTERM", () => {});', "setInterval(() => {}, 1000);"].join("\n"),
    );

    const escaped = spawn(process.execPath, [sleeper], {
      detached: true,
      stdio: "ignore",
      env: { ...process.env, [SESSION_TOKEN_ENV]: retiredTok },
    });
    const unrelated = spawn(process.execPath, [sleeper], {
      detached: true,
      stdio: "ignore",
      env: { ...process.env, [SESSION_TOKEN_ENV]: unrelatedTok },
    });
    escaped.unref();
    unrelated.unref();

    const isPidAlive = (pid) => {
      if (!Number.isInteger(pid) || pid <= 1) return false;
      try {
        process.kill(pid, 0);
        return true;
      } catch (err) {
        return err?.code === "EPERM";
      }
    };

    t.after(() => {
      clearRetiredSessionTokens([retiredTok, unrelatedTok]);
      for (const child of [escaped, unrelated]) {
        if (!Number.isInteger(child.pid) || child.pid <= 1) continue;
        try { process.kill(-child.pid, "SIGKILL"); } catch {}
        try { process.kill(child.pid, "SIGKILL"); } catch {}
      }
    });

    retireSessionToken(retiredTok, { pid: 999999, label: "crashed-worker" });
    const fake = fakePool();
    const pool = createSessionPool({
      opts: optsFor(f),
      kindPool: fake,
      orphanGraceMs: 80,
      orphanKillGraceMs: 1_500,
      log: () => {},
    });
    t.after(() => pool.stop());
    assert.equal((await pool.start()).ok, true);

    const scan = await pool.scanOrphans();
    assert.equal(scan.scanned, true);
    assert.equal(scan.escaped, 1, "scanOrphans must detect and reap the retired-token escapee");
    assert.equal(scan.reaped >= 1, true);
    assert.equal(isPidAlive(escaped.pid), false, "escaped retired-token process must be terminated");
    assert.equal(isPidAlive(unrelated.pid), true, "unrelated process must remain alive");
    assert.equal(
      listRetiredSessionTokens().includes(retiredTok),
      false,
      "drained retired token with 0 survivors must be cleared after scanOrphans()",
    );
  });

  it("pool.stop() immediately aborts an in-flight card heartbeat runCliAsync child without waiting for CLI_TIMEOUT_MS", async (t) => {
    if (skipOnWindows(t, "POSIX SIGTERM/SIGKILL verification on fake CLI")) return;
    const f = fixture(t);
    const hbPidFile = join(f.dir, "heartbeat-child.pid");
    // Fake taskctl that hangs for 60s on `issue heartbeat` (recording its PID),
    // and answers fast on any other subcommand.
    const slowCli = join(f.dir, "slow-heartbeat-cli.mjs");
    writeFileSync(
      slowCli,
      `
      import { writeFileSync } from "node:fs";
      const args = process.argv.slice(2);
      if (args.includes("issue") && args.includes("heartbeat")) {
        writeFileSync(${JSON.stringify(hbPidFile)}, String(process.pid));
        setTimeout(() => {
          process.stdout.write(JSON.stringify({ ok: true, data: {} }));
          process.exit(0);
        }, 60_000);
      } else {
        process.stdout.write(JSON.stringify({ ok: true, data: {} }));
        process.exit(0);
      }
      `,
    );

    const isPidAlive = (pid) => {
      if (!Number.isInteger(pid) || pid <= 1) return false;
      try {
        process.kill(pid, 0);
        return true;
      } catch (err) {
        return err?.code === "EPERM";
      }
    };

    let releaseTurn;
    const turnInFlight = new Promise((r) => {
      releaseTurn = r;
    });
    let hbPid = null;
    t.after(() => {
      releaseTurn?.({ ok: true, result: "done", sessionId: "sid-hb" });
      if (Number.isInteger(hbPid) && hbPid > 1) {
        try { process.kill(hbPid, "SIGKILL"); } catch {}
      }
    });

    const fake = fakePool({
      behavior: async () => turnInFlight,
    });
    const pool = createSessionPool({
      opts: optsFor(f, {
        cli: slowCli,
        cliTimeoutMs: 60_000,
        cardHeartbeatMs: 20,
      }),
      kindPool: fake,
      log: () => {},
    });
    assert.equal((await pool.start()).ok, true);

    enqueueCard(f.dir, {
      ...card(f, "TP-HB-STOP", f.app),
      agent: "Developer",
    });
    // Start the turn in the background (it blocks on turnInFlight while heartbeat fires).
    const tickPromise = pool.tick();

    const deadline = Date.now() + 4_000;
    while (Date.now() < deadline) {
      try {
        const raw = readFileSync(hbPidFile, "utf8").trim();
        if (/^\d+$/.test(raw)) {
          hbPid = Number(raw);
          break;
        }
      } catch {}
      await new Promise((r) => setTimeout(r, 20));
    }
    assert.ok(Number.isInteger(hbPid) && isPidAlive(hbPid), "in-flight card heartbeat child should be running");

    const stopStartedAt = Date.now();
    await pool.stop({ drainMs: 50 });
    const stopElapsedMs = Date.now() - stopStartedAt;
    assert.ok(
      stopElapsedMs < 5_000,
      `pool.stop() must abort heartbeat immediately without waiting for 60s CLI_TIMEOUT_MS (took ${stopElapsedMs}ms)`,
    );
    assert.equal(isPidAlive(hbPid), false, "in-flight card heartbeat child must be dead when pool.stop() resolves");

    releaseTurn({ ok: true, result: "done", sessionId: "sid-hb" });
    await tickPromise.catch(() => {});
  });
});

describe("TP-0862 — structured turn_end diagnostics on hold comments", () => {
  it("records last tool + exit code, session exit reason, duration, delivered=false, and subreason on agent_no_delivery hold", async (t) => {
    const f = fixture(t);
    const cliLog = join(f.dir, "cli-turn-end.jsonl");
    const fakeCli = join(f.dir, "fake-cli-turn-end.mjs");
    writeFileSync(
      fakeCli,
      `import { appendFileSync, readFileSync } from "node:fs";
const input = readFileSync(0, "utf8");
appendFileSync(${JSON.stringify(cliLog)}, JSON.stringify({ argv: process.argv.slice(2), input }) + "\\n");
process.stdout.write(JSON.stringify({ ok: true, data: {} }) + "\\n");
`,
    );

    const logs = [];
    let clockMs = Date.parse("2026-12-23T18:00:00.000Z");
    const fake = fakePool({
      behavior: async () => {
        clockMs += 4_250;
        return {
          ok: true,
          result: "Build command was terminated by SIGTERM.",
          lastAssistantText: "Build command was terminated by SIGTERM.",
          lastTool: {
            id: "tool-1",
            name: "Bash",
            command: "npm run verify:docker",
            exitCode: 143,
            isError: true,
            completed: true,
          },
          sessionExit: "alive",
        };
      },
    });

    const pool = createSessionPool({
      opts: optsFor(f, {
        cli: fakeCli,
        noDeliveryResume: 0,
      }),
      kindPool: fake,
      now: () => clockMs,
      log: (line, meta) => logs.push({ line, meta }),
      revalidateCard: () => ({ ok: true, status: "in_progress", error: null }),
      readOpenQuestion: () => ({ ok: true, open: false, error: null }),
    });
    t.after(() => pool.stop());
    assert.equal((await pool.start()).ok, true);

    enqueueCard(f.dir, {
      ...card(f, "TP-DIAG-1", f.app),
      agent: "Developer",
    });
    await pool.tick();

    const calls = readFileSync(cliLog, "utf8")
      .trim()
      .split("\n")
      .filter(Boolean)
      .map((line) => JSON.parse(line));
    const hold = calls.find((c) => c.argv.includes("issue") && c.argv.includes("hold"));
    assert.ok(hold, "must issue hold for agent_no_delivery");
    assert.match(hold.input, /turn_end: reason=agent_no_delivery subreason=session_killed/);
    assert.match(hold.input, /delivered=false/);
    assert.match(hold.input, /duration=4250ms/);
    assert.match(hold.input, /session_exit=alive/);
    assert.match(hold.input, /last_tool=Bash\(cmd=npm run verify:docker, exit=143\)/);

    const holdLog = logs.find((l) => l.meta?.hold_code === "WORKER_NO_DELIVERY");
    assert.ok(holdLog, "must log structured hold metadata");
    assert.equal(holdLog.meta.subreason, "session_killed");
    assert.equal(holdLog.meta.last_tool, "Bash(cmd=npm run verify:docker, exit=143)");
    assert.equal(holdLog.meta.delivered, false);
    assert.equal(holdLog.meta.duration_ms, 4250);
  });

  it("classifies provider_error subreason on agent_no_delivery hold when upstream API error occurred", async (t) => {
    const f = fixture(t);
    const cliLog = join(f.dir, "cli-provider-err.jsonl");
    const fakeCli = join(f.dir, "fake-cli-provider-err.mjs");
    writeFileSync(
      fakeCli,
      `import { appendFileSync, readFileSync } from "node:fs";
const input = readFileSync(0, "utf8");
appendFileSync(${JSON.stringify(cliLog)}, JSON.stringify({ argv: process.argv.slice(2), input }) + "\\n");
process.stdout.write(JSON.stringify({ ok: true, data: {} }) + "\\n");
`,
    );

    const fake = fakePool({
      behavior: async () => ({
        ok: true,
        result: "API Error: 529 overloaded_error — please retry later",
        lastAssistantText: "API Error: 529 overloaded_error — please retry later",
        lastTool: { name: "Read", command: "src/app.mjs", exitCode: 0, isError: false, completed: true },
        sessionExit: "alive",
      }),
    });

    const pool = createSessionPool({
      opts: optsFor(f, {
        cli: fakeCli,
        noDeliveryResume: 0,
      }),
      kindPool: fake,
      revalidateCard: () => ({ ok: true, status: "in_progress", error: null }),
      readOpenQuestion: () => ({ ok: true, open: false, error: null }),
    });
    t.after(() => pool.stop());
    assert.equal((await pool.start()).ok, true);

    enqueueCard(f.dir, {
      ...card(f, "TP-DIAG-2", f.app),
      agent: "Developer",
    });
    await pool.tick();

    const calls = readFileSync(cliLog, "utf8")
      .trim()
      .split("\n")
      .filter(Boolean)
      .map((line) => JSON.parse(line));
    const hold = calls.find((c) => c.argv.includes("issue") && c.argv.includes("hold"));
    assert.ok(hold);
    assert.match(hold.input, /turn_end: reason=agent_no_delivery subreason=provider_error/);
    assert.match(hold.input, /last_tool=Read\(cmd=src\/app\.mjs, exit=0\)/);
  });

  it("does not classify in_progress card with fresh heartbeat waiting=yes as agent_no_delivery, and trips once silent past 30m", async (t) => {
    const f = fixture(t);
    const cliLog = join(f.dir, "cli-waiting-hold.jsonl");
    const fakeCli = join(f.dir, "fake-cli-waiting-hold.mjs");
    writeFileSync(
      fakeCli,
      `import { appendFileSync, readFileSync } from "node:fs";
const input = readFileSync(0, "utf8");
appendFileSync(${JSON.stringify(cliLog)}, JSON.stringify({ argv: process.argv.slice(2), input }) + "\\n");
process.stdout.write(JSON.stringify({ ok: true, data: {} }) + "\\n");
`,
    );

    const baseClockMs = Date.parse("2026-12-23T18:00:00.000Z");
    let clockMs = baseClockMs;
    let cardHeartbeatAt = new Date(baseClockMs - 5 * 60_000).toISOString(); // 5m ago (fresh <= 30m)
    const logs = [];
    const fake = fakePool({
      behavior: async () => ({
        ok: true,
        result: "Waiting on long build gate with heartbeat waiting=yes.",
        lastAssistantText: "Waiting on long build gate with heartbeat waiting=yes.",
      }),
    });

    const pool = createSessionPool({
      opts: optsFor(f, {
        cli: fakeCli,
        noDeliveryResume: 0,
      }),
      kindPool: fake,
      now: () => clockMs,
      log: (line, meta) => logs.push({ line, meta }),
      revalidateCard: () => ({
        ok: true,
        status: "in_progress",
        meta: { heartbeat_waiting: "yes", heartbeat_waiting_reason: "long build gate" },
        heartbeat_at: cardHeartbeatAt,
        claimed_at: new Date(baseClockMs - 10 * 60_000).toISOString(),
        error: null,
      }),
      readOpenQuestion: () => ({ ok: true, open: false, error: null }),
    });
    t.after(() => pool.stop());
    assert.equal((await pool.start()).ok, true);

    // 1. Fresh heartbeat waiting=yes -> must NOT be classified as agent_no_delivery or held
    enqueueCard(f.dir, {
      ...card(f, "TP-WAIT-FRESH", f.app),
      agent: "Developer",
    });
    await pool.tick();

    const rowsAfterFresh = readCards(f.dir).value.cards;
    const freshRow = rowsAfterFresh.find((r) => r.card === "TP-WAIT-FRESH");
    assert.equal(freshRow.status, "done", "fresh heartbeat waiting=yes settles without failing");
    assert.equal(
      logs.some((l) => l.meta?.event === "heartbeat_waiting_hold" && l.meta?.card === "TP-WAIT-FRESH"),
      true,
      "must log heartbeat_waiting_hold event",
    );
    const readCli = () => {
      try {
        return readFileSync(cliLog, "utf8")
          .trim()
          .split("\n")
          .filter(Boolean)
          .map((line) => JSON.parse(line));
      } catch {
        return [];
      }
    };
    assert.equal(
      readCli().filter((c) => c.argv.includes("issue") && c.argv.includes("hold")).length,
      0,
      "fresh waiting hold must never park card as blocked",
    );

    // 2. Heartbeat silent past 30m threshold -> trips breaker
    cardHeartbeatAt = new Date(baseClockMs - 35 * 60_000).toISOString(); // 35m ago (> 30m)
    enqueueCard(f.dir, {
      ...card(f, "TP-WAIT-EXPIRED", f.app),
      agent: "Developer",
    });
    await pool.tick();

    const rowsAfterExpired = readCards(f.dir).value.cards;
    const expiredRow = rowsAfterExpired.find((r) => r.card === "TP-WAIT-EXPIRED");
    assert.equal(expiredRow.status, "failed", "expired waiting hold (>30m no heartbeat) trips breaker");
    assert.equal(expiredRow.failure_reason, "agent_no_delivery");
    assert.equal(
      logs.some((l) => l.meta?.event === "heartbeat_waiting_expired" && l.meta?.card === "TP-WAIT-EXPIRED"),
      true,
      "must log heartbeat_waiting_expired event",
    );
    const hold = readCli().find(
      (c) => c.argv.includes("issue") && c.argv.includes("hold") && c.argv.includes("TP-WAIT-EXPIRED"),
    );
    assert.ok(hold, "expired waiting hold must park the card");
  });
});
