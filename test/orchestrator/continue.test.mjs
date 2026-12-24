/**
 * The tick clock's configuration helpers — the pure half.
 *
 * The tick itself (patrol → workflow → poll, in-process, under one lock) is
 * covered by `loop-entries.test.mjs`; this file pins the flag/env/config
 * precedence the supervisor resolves before it runs.
 *
 * Run with: node --test
 */

import assert from "node:assert/strict";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";

import {
  resolveContinueEnabled,
  resolveIntervalSeconds,
  resolveNoDeliveryResume,
} from "../../src/foundation/scheduling.mjs";
import { enqueueCard, readCards } from "../../src/orchestrator/queue.mjs";
import { createSessionPool } from "../../src/orchestrator/session.mjs";
import { requestInterrupt } from "../../src/orchestrator/interrupts.mjs";
import { workerKey } from "../../src/orchestrator/worker-session.mjs";
import {
  NO_DELIVERY_RECOVERY_ACTION,
  checkOldSessionAndBackgroundProcesses,
  checkWorktreeClean,
  evaluateNoDeliveryRecovery,
  isNoDeliveryBlockedCard,
  readNoDeliveryRecoveryLedger,
  recoverNoDeliveryCards,
  tripExpiredWaitingHolds,
} from "../../src/orchestrator/no-delivery-recovery.mjs";
import { runContinue } from "../../src/orchestrator/passes.mjs";

describe("resolveContinueEnabled", () => {
  it("defaults to on", () => {
    assert.equal(resolveContinueEnabled({}), true);
  });

  it("takes flag > env > config > default", () => {
    assert.equal(resolveContinueEnabled({ flag: "no" }), false);
    assert.equal(resolveContinueEnabled({ flag: "yes", env: "no" }), true);
    assert.equal(
      resolveContinueEnabled({ env: "no", file: { MEERKAT_TASKPANEL_CONTINUE: "yes" } }),
      false,
    );
    assert.equal(
      resolveContinueEnabled({ file: { MEERKAT_TASKPANEL_CONTINUE: "no" } }),
      false,
    );
  });

  it("ignores an unrecognised word rather than flipping the default", () => {
    assert.equal(resolveContinueEnabled({ flag: "maybe" }), true);
    assert.equal(resolveContinueEnabled({ flag: "maybe", env: "no" }), false);
  });

  it("reads an explicit config file key (MEERKAT_TASKPANEL_EVENT_CONTINUE) independently of CONTINUE", () => {
    assert.equal(
      resolveContinueEnabled({
        file: { MEERKAT_TASKPANEL_CONTINUE: "yes", MEERKAT_TASKPANEL_EVENT_CONTINUE: "no" },
        key: "MEERKAT_TASKPANEL_EVENT_CONTINUE",
      }),
      false,
    );
    assert.equal(
      resolveContinueEnabled({
        file: { MEERKAT_TASKPANEL_CONTINUE: "no", MEERKAT_TASKPANEL_EVENT_CONTINUE: "yes" },
        key: "MEERKAT_TASKPANEL_EVENT_CONTINUE",
      }),
      true,
    );
  });
});

describe("resolveIntervalSeconds", () => {
  it("takes the first positive integer and otherwise falls back", () => {
    assert.equal(resolveIntervalSeconds({ fallback: 60 }), 60);
    assert.equal(resolveIntervalSeconds({ flag: 90, fallback: 60 }), 90);
    assert.equal(resolveIntervalSeconds({ flag: "90", fallback: 60 }), 90);
    assert.equal(resolveIntervalSeconds({ flag: "nope", env: "120", fallback: 60 }), 120);
    assert.equal(resolveIntervalSeconds({ flag: "0", env: "-1", fallback: 60 }), 60);
    assert.equal(resolveIntervalSeconds({ file: "600", fallback: 60 }), 600);
    assert.equal(resolveIntervalSeconds({ file: "600", env: "120", fallback: 60 }), 120);
  });
});

describe("resolveNoDeliveryResume (TP-0854)", () => {
  it("defaults to 1 and honours flag > env > file > default", () => {
    assert.equal(resolveNoDeliveryResume({}), 1);
    assert.equal(resolveNoDeliveryResume({ flag: 0 }), 0);
    assert.equal(resolveNoDeliveryResume({ flag: "0", env: "1" }), 0);
    assert.equal(resolveNoDeliveryResume({ flag: "1", env: "0" }), 1);
    assert.equal(
      resolveNoDeliveryResume({ env: "0", file: { MEERKAT_TASKPANEL_NO_DELIVERY_RESUME: "1" } }),
      0,
    );
    assert.equal(
      resolveNoDeliveryResume({ file: { MEERKAT_TASKPANEL_NO_DELIVERY_RESUME: "0" } }),
      0,
    );
    assert.equal(resolveNoDeliveryResume({ flag: "invalid", env: "2" }), 1);
    assert.equal(resolveNoDeliveryResume({ flag: "invalid", fallback: 0 }), 0);
  });
});

function noDeliveryFixture(t) {
  const dir = mkdtempSync(join(tmpdir(), "tp-no-delivery-"));
  const app = join(dir, "app");
  mkdirSync(app, { recursive: true });
  const cliLog = join(dir, "cli.jsonl");
  const cliBin = join(dir, "fake-taskctl.mjs");
  writeFileSync(
    cliBin,
    `#!/usr/bin/env node
import { appendFileSync, readFileSync } from "node:fs";
const input = readFileSync(0, "utf8");
appendFileSync(${JSON.stringify(cliLog)}, JSON.stringify({ argv: process.argv.slice(2), input }) + "\\n");
process.stdout.write(JSON.stringify({ ok: true, data: {} }) + "\\n");
`,
  );
  chmodSync(cliBin, 0o755);
  t.after(() => rmSync(dir, { recursive: true, force: true }));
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
  return {
    dir,
    app,
    cliBin,
    readCli,
    opts(extra = {}) {
      return {
        state: join(dir, "supervisor.state.json"),
        sessionState: join(dir, "sessions.state.json"),
        actorKind: "claude",
        agents: ["Developer"],
        cli: cliBin,
        repo: dir,
        home: dir,
        sessionPollMs: 50,
        projectIdleMs: 60_000,
        sessionMaxAgeMs: 60_000,
        maxConcurrency: 4,
        projectConcurrency: 4,
        sessionPoolMax: 4,
        cpuSampler: { sample: () => 5 },
        diskFreeGb: 50,
        ...extra,
      };
    },
    card(id = "TP-ND-1") {
      return {
        id: `row-${id}`,
        card: id,
        task_id: `task-${id}`,
        role: "worker",
        agent: "Developer",
        agent_role: "Developer",
        actor_kind: "claude",
        project: "TaskPanel",
        project_dir: app,
        target_dir: app,
        round: 1,
        worker_key: workerKey(id, 1),
        handoff: `work on ${id}`,
        enqueuedAt: new Date().toISOString(),
      };
    },
  };
}

function fakeNoDeliveryPool(behavior) {
  let seq = 0;
  const opened = [];
  const pool = {
    actorKind: "claude",
    ownsProcess: true,
    sharedProcess: false,
    onEvent: null,
    opened,
    listSessions() {
      return opened.filter((h) => !h.closed);
    },
    openSession(openOpts) {
      const id = `sid-nd-${++seq}`;
      const prompts = [];
      let closed = false;
      let exited = false;
      const handle = {
        actorKind: "claude",
        ownsProcess: true,
        pid: 42000 + seq,
        sessionId: id,
        cwd: openOpts.cwd,
        role: openOpts.role,
        prompts,
        get closed() {
          return closed;
        },
        get exited() {
          return exited || closed;
        },
        set exited(val) {
          exited = Boolean(val);
        },
        async send(prompt) {
          prompts.push(prompt);
          const turnIndex = prompts.length;
          const res = await behavior({ prompt, turnIndex, handle, emit: (ev) => pool.onEvent?.({ ...ev, sessionId: id }) });
          return { sessionId: id, cwd: openOpts.cwd, ...res };
        },
        async interrupt() {
          return { ok: true };
        },
        async close() {
          closed = true;
          return { ok: true, exited: true, method: "clean", durationMs: 1 };
        },
      };
      opened.push(handle);
      return handle;
    },
    async close() {
      for (const h of opened) await h.close();
    },
  };
  return pool;
}

describe("no_delivery_resume & ended_with_pending_work (TP-0854)", () => {
  it("resumes once in the same session with context on agent_no_delivery and completes without entering blocked", async (t) => {
    const f = noDeliveryFixture(t);
    const logs = [];
    let delivered = false;
    const fake = fakeNoDeliveryPool(({ turnIndex, emit }) => {
      if (turnIndex === 1) {
        emit({ type: "assistant", text: "Base image build still running in background; waiting for buildx." });
        return {
          ok: true,
          result: "Base image build still running in background; waiting for buildx.",
          pendingWork: true,
          pendingBackgroundTasks: [{ id: "bg-1", name: "Bash", command: "docker buildx build ." }],
        };
      }
      delivered = true;
      emit({ type: "assistant", text: "Build finished and delivered to in_review." });
      return { ok: true, result: "delivered" };
    });
    const pool = createSessionPool({
      opts: f.opts(), // default noDeliveryResume = 1
      kindPool: fake,
      log: (line, meta) => logs.push({ line, meta }),
      revalidateCard: () => ({ ok: true, status: delivered ? "in_review" : "in_progress", error: null }),
      readOpenQuestion: () => ({ ok: true, open: false, error: null }),
    });
    t.after(() => pool.stop());
    await pool.start();

    enqueueCard(f.dir, f.card("TP-ND-1"));
    await pool.tick();

    assert.equal(fake.opened.length, 1, "must reuse the exact same live session without respawning");
    assert.equal(fake.opened[0].prompts.length, 2, "initial turn + 1 contextual resume");
    assert.match(
      fake.opened[0].prompts[1],
      /Base image build still running in background/,
      "resume prompt must inline the last assistant message",
    );
    assert.match(
      fake.opened[0].prompts[1],
      /docker buildx build/,
      "resume prompt must include pending background work details",
    );

    const [row] = readCards(f.dir).value.cards;
    assert.equal(row.status, "done", "successful resumed delivery settles done");
    const holdCalls = f.readCli().filter((c) => c.argv.includes("issue") && c.argv.includes("hold"));
    assert.equal(holdCalls.length, 0, "card must never pass through blocked when resume delivers");

    const pendingEvent = logs.find((l) => l.meta?.event === "ended_with_pending_work");
    assert.ok(pendingEvent, "must emit dedicated ended_with_pending_work event");
    assert.equal(pendingEvent.meta.card, "TP-ND-1");
    assert.equal(pendingEvent.meta.pending_count, 1);

    const cardTurns = logs.filter((l) => l.meta?.event === "card_turn");
    assert.equal(cardTurns.length, 2);
    assert.equal(cardTurns[0].meta.exit, "ok");
    assert.equal(cardTurns[0].meta.delivered, false);
    assert.equal(cardTurns[0].meta.outcome, "no_delivery");
    assert.equal(cardTurns[1].meta.exit, "ok");
    assert.equal(cardTurns[1].meta.delivered, true);
    assert.equal(cardTurns[1].meta.no_delivery_resume, true);
  });

  it("caps no_delivery_resume at 1 and parks with worker_no_delivery / WORKER_NO_DELIVERY + inline diagnostics", async (t) => {
    const f = noDeliveryFixture(t);
    const logs = [];
    const fake = fakeNoDeliveryPool(({ turnIndex, emit }) => {
      const msg = `Progress update on turn ${turnIndex}: docker buildx still compiling gcc.`;
      emit({ type: "assistant", text: msg });
      return {
        ok: true,
        result: msg,
        pendingWork: turnIndex === 2,
        pendingBackgroundTasks: turnIndex === 2 ? [{ id: "bg-2", name: "Bash", command: "docker buildx build ." }] : [],
      };
    });
    const pool = createSessionPool({
      opts: f.opts({ noDeliveryResume: 1 }),
      kindPool: fake,
      log: (line, meta) => logs.push({ line, meta }),
      revalidateCard: () => ({ ok: true, status: "in_progress", error: null }),
      readOpenQuestion: () => ({ ok: true, open: false, error: null }),
    });
    t.after(() => pool.stop());
    await pool.start();

    enqueueCard(f.dir, f.card("TP-ND-2"));
    await pool.tick();

    assert.equal(fake.opened[0].prompts.length, 2, "must cap contextual resume at 1");
    const [row] = readCards(f.dir).value.cards;
    assert.equal(row.status, "failed");
    assert.equal(row.failure_reason, "agent_no_delivery");

    const hold = f.readCli().find((c) => c.argv.includes("issue") && c.argv.includes("hold"));
    assert.ok(hold, "must hold card after bounded resume still misses delivery");
    const flagVal = (name) => hold.argv[hold.argv.indexOf(name) + 1];
    assert.equal(flagVal("--blocked-reason"), "worker_no_delivery");
    assert.equal(flagVal("--code"), "WORKER_NO_DELIVERY");
    assert.match(hold.input, /Progress update on turn 2: docker buildx still compiling gcc/);
    assert.match(hold.input, /Pending background tasks: yes/);
    assert.match(hold.input, /docker buildx build/);
  });

  it("skips resume when no_delivery_resume=0 and still inlines last assistant message + pending work status", async (t) => {
    const f = noDeliveryFixture(t);
    const fake = fakeNoDeliveryPool(({ emit }) => {
      emit({ type: "assistant", text: "Just thinking out loud without calling deliver." });
      return { ok: true, result: "Just thinking out loud without calling deliver." };
    });
    const pool = createSessionPool({
      opts: f.opts({ noDeliveryResume: 0 }),
      kindPool: fake,
      revalidateCard: () => ({ ok: true, status: "in_progress", error: null }),
      readOpenQuestion: () => ({ ok: true, open: false, error: null }),
    });
    t.after(() => pool.stop());
    await pool.start();

    enqueueCard(f.dir, f.card("TP-ND-3"));
    await pool.tick();

    assert.equal(fake.opened[0].prompts.length, 1, "no_delivery_resume=0 must not resume");
    const hold = f.readCli().find((c) => c.argv.includes("issue") && c.argv.includes("hold"));
    assert.ok(hold);
    assert.equal(hold.argv[hold.argv.indexOf("--blocked-reason") + 1], "worker_no_delivery");
    assert.equal(hold.argv[hold.argv.indexOf("--code") + 1], "WORKER_NO_DELIVERY");
    assert.match(hold.input, /Just thinking out loud without calling deliver/);
    assert.match(hold.input, /Pending background tasks: none/);
  });

  it("keeps the human release/interrupt exit working and never resumes an interrupted card", async (t) => {
    const f = noDeliveryFixture(t);
    const fake = fakeNoDeliveryPool(async ({ handle }) => {
      // Simulate human releasing the card to todo before the turn finishes.
      requestInterrupt(f.dir, {
        card: "TP-ND-4",
        from: "in_progress",
        to: "todo",
        requestedAt: new Date().toISOString(),
      });
      await pool.drainInterrupts();
      return { ok: true, result: "mid-turn progress", sessionId: handle.sessionId };
    });
    const pool = createSessionPool({
      opts: f.opts({ noDeliveryResume: 1 }),
      kindPool: fake,
      revalidateCard: () => ({ ok: true, status: "in_progress", error: null }),
      readOpenQuestion: () => ({ ok: true, open: false, error: null }),
    });
    t.after(() => pool.stop());
    await pool.start();

    enqueueCard(f.dir, f.card("TP-ND-4"));
    await pool.tick();

    assert.equal(fake.opened[0].prompts.length, 1, "human release/interrupt must prevent contextual resume");
    const [row] = readCards(f.dir).value.cards;
    assert.equal(row.status, "interrupted");
    const holdCalls = f.readCli().filter((c) => c.argv.includes("issue") && c.argv.includes("hold"));
    assert.equal(holdCalls.length, 0, "released card must never be held blocked");
  });

  it("does not misclassify an exited handle as retryable session_died / resource / HANDOFF_FAILED when no_delivery_resume=1 (TP-0854 R2)", async (t) => {
    const f = noDeliveryFixture(t);
    const fake = fakeNoDeliveryPool(({ handle, emit }) => {
      emit({ type: "assistant", text: "Finished partial build and process exited right after result." });
      // Process exited before resume could run, while `closed` is still false.
      handle.exited = true;
      return {
        ok: true,
        result: "Finished partial build and process exited right after result.",
        lastAssistantText: "Finished partial build and process exited right after result.",
      };
    });
    const pool = createSessionPool({
      opts: f.opts({ noDeliveryResume: 1 }),
      kindPool: fake,
      revalidateCard: () => ({ ok: true, status: "in_progress", error: null }),
      readOpenQuestion: () => ({ ok: true, open: false, error: null }),
    });
    t.after(() => pool.stop());
    await pool.start();

    enqueueCard(f.dir, f.card("TP-ND-EXITED"));
    await pool.tick();

    assert.equal(fake.opened[0].prompts.length, 1, "must not call send() on an already-exited handle");
    const [row] = readCards(f.dir).value.cards;
    assert.equal(row.status, "failed");
    assert.equal(row.failure_reason, "agent_no_delivery", "must stay agent_no_delivery, never session_died");

    const hold = f.readCli().find((c) => c.argv.includes("issue") && c.argv.includes("hold"));
    assert.ok(hold, "must hold card immediately instead of retrying as session_died");
    assert.equal(hold.argv[hold.argv.indexOf("--blocked-reason") + 1], "worker_no_delivery");
    assert.equal(hold.argv[hold.argv.indexOf("--code") + 1], "WORKER_NO_DELIVERY");
    assert.match(hold.input, /Finished partial build and process exited right after result/);
  });
});

describe("bounded cross-session auto-recovery for agent_no_delivery (TP-0862)", () => {
  it("enforces backoff, bounded retry cap (<=2), and fail-closed preconditions before auto-releasing to todo", (t) => {
    const dir = mkdtempSync(join(tmpdir(), "tp-nd-recover-"));
    t.after(() => rmSync(dir, { recursive: true, force: true }));

    const baseMs = Date.parse("2026-12-23T18:00:00.000Z");
    const blockedTask = (blockedAtMs) => ({
      identifier: "TP-REC-1",
      status: "blocked",
      blocked_reason: "worker_no_delivery",
      blocked_at: new Date(blockedAtMs).toISOString(),
      delivery_round: 1,
      meta: { loop_hold_code: "WORKER_NO_DELIVERY", loop_hold_at: new Date(blockedAtMs).toISOString() },
    });
    const exitedRecords = [{ card: "TP-REC-1", pid: 999999, pidStart: "old", closedAt: new Date(baseMs).toISOString(), status: "idle" }];

    // 1. Inside 60s backoff -> skip (backoff_pending)
    const tooEarly = evaluateNoDeliveryRecovery({
      task: blockedTask(baseMs),
      nowMs: baseMs + 30_000,
      sessionRecords: exitedRecords,
      checkProcess: () => ({ ok: true, reason: "session_exited_clean" }),
      checkWorktree: () => ({ clean: true, checked: true, reason: "clean", dirtyPaths: [] }),
    });
    assert.equal(tooEarly.action, NO_DELIVERY_RECOVERY_ACTION.SKIP);
    assert.equal(tooEarly.reason, "backoff_pending");

    // 2. Old session still alive -> skip (fail closed, no double-run)
    const sessionAlive = evaluateNoDeliveryRecovery({
      task: blockedTask(baseMs),
      nowMs: baseMs + 90_000,
      sessionRecords: exitedRecords,
      checkProcess: () => ({ ok: false, reason: "session_still_alive" }),
      checkWorktree: () => ({ clean: true, checked: true, reason: "clean", dirtyPaths: [] }),
    });
    assert.equal(sessionAlive.action, NO_DELIVERY_RECOVERY_ACTION.SKIP);
    assert.equal(sessionAlive.reason, "session_still_alive");

    // 3. Running background child process -> skip (fail closed)
    const bgAlive = checkOldSessionAndBackgroundProcesses({
      records: [{ card: "TP-REC-1", lastPid: 55555, lastPidStart: "tok", sessionToken: "tok-1", closedAt: new Date(baseMs).toISOString(), status: "idle" }],
      matchesPid: () => false,
      isGroupAlive: () => false,
      listDescendants: () => [],
      findByTokens: () => [{ pid: 55556 }],
    });
    assert.equal(bgAlive.ok, false);
    assert.equal(bgAlive.reason, "background_process_alive");

    // 4. Dirty worktree -> skip (fail closed)
    const dirtyWorktree = evaluateNoDeliveryRecovery({
      task: blockedTask(baseMs),
      nowMs: baseMs + 90_000,
      sessionRecords: exitedRecords,
      checkProcess: () => ({ ok: true, reason: "session_exited_clean" }),
      checkWorktree: () => ({ clean: false, checked: true, reason: "worktree_dirty", dirtyPaths: [" M src/app.mjs"] }),
    });
    assert.equal(dirtyWorktree.action, NO_DELIVERY_RECOVERY_ACTION.SKIP);
    assert.equal(dirtyWorktree.reason, "worktree_dirty");

    // 5. Worktree clean check ignores `.meerkat/` brief directory, fails on real dirty files
    const cleanOnlyMeerkat = checkWorktreeClean("/fake/wt", {
      exists: () => true,
      run: (_cmd, args) => {
        if (args.includes("--is-inside-work-tree")) return { status: 0, stdout: "true\n", stderr: "" };
        return { status: 0, stdout: "?? .meerkat/TP-REC-1/card.md\n", stderr: "" };
      },
    });
    assert.equal(cleanOnlyMeerkat.clean, true);

    const dirtyCodeFile = checkWorktreeClean("/fake/wt", {
      exists: () => true,
      run: (_cmd, args) => {
        if (args.includes("--is-inside-work-tree")) return { status: 0, stdout: "true\n", stderr: "" };
        return { status: 0, stdout: "?? .meerkat/TP-REC-1/card.md\n M src/index.mjs\n", stderr: "" };
      },
    });
    assert.equal(dirtyCodeFile.clean, false);
    assert.equal(dirtyCodeFile.reason, "worktree_dirty");

    // 6. Full bounded lifecycle: retry 1 (after 60s), retry 2 (after 180s), then exhausted on 3rd hold
    const releases = [];
    const releaseStub = (_opts, _log, ref, options) => {
      releases.push({ ref, reason: options.reason, body: options.body });
      return { ok: true };
    };
    const commonDeps = {
      opts: { dryRun: false },
      stateDir: dir,
      sessionState: { projects: {} },
      queueRows: [
        { id: "r1", card: "TP-REC-1", status: "failed", lastError: "worker turn ended without delivering or asking" },
      ],
      release: releaseStub,
      checkProcess: () => ({ ok: true, reason: "session_exited_clean" }),
      checkWorktree: () => ({ clean: true, checked: true, reason: "clean", dirtyPaths: [] }),
    };

    // Attempt 1 succeeds after 60s backoff
    const pass1 = recoverNoDeliveryCards({
      ...commonDeps,
      tasks: [blockedTask(baseMs)],
      nowMs: baseMs + 65_000,
    });
    assert.equal(pass1.recovered.length, 1);
    assert.equal(pass1.recovered[0].nextAttempt, 1);
    assert.equal(releases.length, 1);
    assert.match(releases[0].reason, /1\/2/);
    assert.match(releases[0].body, /worker turn ended without delivering or asking/);

    // Second failure: inside 180s backoff -> skipped
    const secondBlockMs = baseMs + 100_000;
    const pass2Early = recoverNoDeliveryCards({
      ...commonDeps,
      tasks: [blockedTask(secondBlockMs)],
      nowMs: secondBlockMs + 90_000, // 90s < 180s second backoff
    });
    assert.equal(pass2Early.recovered.length, 0);
    assert.equal(pass2Early.skipped[0].reason, "backoff_pending");

    // Attempt 2 succeeds after 180s backoff
    const pass2 = recoverNoDeliveryCards({
      ...commonDeps,
      tasks: [blockedTask(secondBlockMs)],
      nowMs: secondBlockMs + 185_000,
    });
    assert.equal(pass2.recovered.length, 1);
    assert.equal(pass2.recovered[0].nextAttempt, 2);
    assert.equal(releases.length, 2);
    assert.match(releases[1].reason, /2\/2/);

    // Third failure (exceeded cap 2): stays blocked/worker_no_delivery and never auto-releases again
    const thirdBlockMs = secondBlockMs + 200_000;
    const pass3 = recoverNoDeliveryCards({
      ...commonDeps,
      tasks: [blockedTask(thirdBlockMs)],
      nowMs: thirdBlockMs + 600_000,
    });
    assert.equal(pass3.recovered.length, 0);
    assert.equal(pass3.exhausted.length, 1);
    assert.equal(releases.length, 2, "must not release past the <=2 bound");

    const ledger = readNoDeliveryRecoveryLedger(dir).value;
    assert.equal(ledger.cards["TP-REC-1"].count, 2);
    assert.equal(ledger.cards["TP-REC-1"].exhausted, true);
    assert.equal(ledger.cards["TP-REC-1"].history.length, 2);
  });

  it("runs patrol recovery before poll inside runContinue so a recovered card is immediately pollable", async (t) => {
    const dir = mkdtempSync(join(tmpdir(), "tp-continue-nd-"));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const order = [];
    const code = await runContinue(
      {
        continueState: join(dir, "continue.state.json"),
        continueInterval: 600,
        actorKind: "claude",
        dryRun: false,
      },
      {
        log: () => {},
        runPatrol: async () => {
          order.push("patrol");
          return 0;
        },
        runWorkflow: async () => {
          order.push("workflow");
          return 0;
        },
        runPoll: async () => {
          order.push("poll");
          return 0;
        },
      },
    );
    assert.equal(code, 0);
    assert.deepEqual(order, ["patrol", "workflow", "poll"]);
  });

  it("never matches or auto-releases non-no-delivery blocked cards that carry historical loop_hold_code=WORKER_NO_DELIVERY (TP-0862 R2)", (t) => {
    const dir = mkdtempSync(join(tmpdir(), "tp-nd-narrow-"));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const blockedAt = "2026-12-23T18:00:00.000Z";
    const nowMs = Date.parse("2026-12-23T18:10:00.000Z");

    // Explicit non-no-delivery reasons must NEVER match even with historical WORKER_NO_DELIVERY hold code
    for (const blockedReason of ["decision", "dependency", "external", "clarify", "defect", "out_of_bounds", "unknown"]) {
      const card = {
        identifier: `TP-BLOCK-${blockedReason}`,
        status: "blocked",
        blocked_reason: blockedReason,
        blocked_at: blockedAt,
        delivery_round: 1,
        meta: { loop_hold_code: "WORKER_NO_DELIVERY", loop_hold_at: blockedAt },
      };
      assert.equal(
        isNoDeliveryBlockedCard(card),
        false,
        `blocked/${blockedReason} with stale WORKER_NO_DELIVERY must not match`,
      );
    }

    // Legacy blocked/resource or empty blocked_reason with WORKER_NO_DELIVERY still matches, as does worker_no_delivery
    assert.equal(
      isNoDeliveryBlockedCard({
        identifier: "TP-LEGACY-RES",
        status: "blocked",
        blocked_reason: "resource",
        meta: { loop_hold_code: "WORKER_NO_DELIVERY" },
      }),
      true,
    );
    assert.equal(
      isNoDeliveryBlockedCard({
        identifier: "TP-LEGACY-EMPTY",
        status: "blocked",
        blocked_reason: "",
        meta: { loop_hold_code: "WORKER_NO_DELIVERY" },
      }),
      true,
    );
    assert.equal(
      isNoDeliveryBlockedCard({
        identifier: "TP-MODERN-ND",
        status: "blocked",
        blocked_reason: "worker_no_delivery",
        meta: {},
      }),
      true,
    );

    // End-to-end: recoverNoDeliveryCards leaves blocked/decision & blocked/dependency untouched
    const released = [];
    const result = recoverNoDeliveryCards({
      opts: { dryRun: false },
      stateDir: dir,
      sessionState: { projects: {} },
      nowMs,
      tasks: [
        {
          identifier: "TP-HUMAN-DECISION",
          status: "blocked",
          blocked_reason: "decision",
          blocked_at: blockedAt,
          delivery_round: 1,
          meta: { loop_hold_code: "WORKER_NO_DELIVERY" },
        },
        {
          identifier: "TP-DEP-BLOCKED",
          status: "blocked",
          blocked_reason: "dependency",
          blocked_at: blockedAt,
          delivery_round: 1,
          meta: { loop_hold_code: "WORKER_NO_DELIVERY" },
        },
      ],
      release: (_opts, _log, ref) => {
        released.push(ref);
        return { ok: true };
      },
      checkProcess: () => ({ ok: true, reason: "session_exited_clean" }),
      checkWorktree: () => ({ clean: true, checked: true, reason: "clean", dirtyPaths: [] }),
    });
    assert.deepEqual(released, []);
    assert.equal(result.recovered.length, 0);
  });

  it("falls back to statePathsForDir(stateDir).sessions when opts.sessionState is omitted (TP-0862 R2)", (t) => {
    const dir = mkdtempSync(join(tmpdir(), "tp-nd-sessfallback-"));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const blockedAt = "2026-12-23T18:00:00.000Z";
    const nowMs = Date.parse("2026-12-23T18:10:00.000Z");

    // Write sessions.state.json directly into stateDir without passing opts.sessionState
    writeFileSync(
      join(dir, "sessions.state.json"),
      JSON.stringify({
        projects: {
          "worker:TP-FALLBACK-1": {
            card: "TP-FALLBACK-1",
            status: "running",
            closedAt: null,
            pid: process.pid,
          },
        },
      }),
    );

    const released = [];
    const result = recoverNoDeliveryCards({
      opts: { dryRun: false }, // sessionState intentionally omitted
      stateDir: dir,
      nowMs,
      tasks: [
        {
          identifier: "TP-FALLBACK-1",
          status: "blocked",
          blocked_reason: "worker_no_delivery",
          blocked_at: blockedAt,
          delivery_round: 1,
          meta: { loop_hold_code: "WORKER_NO_DELIVERY" },
        },
      ],
      release: (_opts, _log, ref) => {
        released.push(ref);
        return { ok: true };
      },
      checkWorktree: () => ({ clean: true, checked: true, reason: "clean", dirtyPaths: [] }),
    });
    assert.deepEqual(released, []);
    assert.equal(result.recovered.length, 0);
    assert.equal(result.skipped.length, 1);
    assert.equal(result.skipped[0].reason, "session_still_running");
  });

  it("tripExpiredWaitingHolds trips settled waiting-hold cards silent > 30m while sparing fresh or active-queue cards (TP-0862 R2)", () => {
    const nowMs = Date.parse("2026-12-23T19:00:00.000Z");
    const freshHb = new Date(nowMs - 10 * 60_000).toISOString(); // 10m ago
    const expiredHb = new Date(nowMs - 35 * 60_000).toISOString(); // 35m ago (> 30m)
    const held = [];

    const result = tripExpiredWaitingHolds({
      opts: { dryRun: false },
      nowMs,
      queueRows: [{ card: "TP-WAIT-ACTIVE", status: "processing" }],
      tasks: [
        {
          identifier: "TP-WAIT-FRESH",
          status: "in_progress",
          heartbeat_at: freshHb,
          claimed_at: expiredHb,
          meta: { heartbeat_waiting: "yes", heartbeat_waiting_since: expiredHb },
        },
        {
          identifier: "TP-WAIT-ACTIVE",
          status: "in_progress",
          heartbeat_at: expiredHb,
          claimed_at: expiredHb,
          meta: { heartbeat_waiting: "yes", heartbeat_waiting_since: expiredHb },
        },
        {
          identifier: "TP-WAIT-EXPIRED",
          status: "in_progress",
          heartbeat_at: expiredHb,
          claimed_at: expiredHb,
          meta: {
            heartbeat_waiting: "yes",
            heartbeat_waiting_since: expiredHb,
            heartbeat_waiting_reason: "long docker build",
          },
        },
        {
          identifier: "TP-NORMAL-STALE",
          status: "in_progress",
          heartbeat_at: expiredHb,
          claimed_at: expiredHb,
          meta: {},
        },
      ],
      hold: (_opts, _log, ref, payload) => {
        held.push({ ref, payload });
        return { ok: true };
      },
    });

    assert.equal(result.tripped.length, 1);
    assert.equal(result.tripped[0].identifier, "TP-WAIT-EXPIRED");
    assert.equal(held.length, 1);
    assert.equal(held[0].ref, "TP-WAIT-EXPIRED");
    assert.equal(held[0].payload.code, "WORKER_NO_DELIVERY");
    assert.equal(held[0].payload.blockedReason, "worker_no_delivery");
    assert.match(held[0].payload.body, /long docker build/);
    assert.match(held[0].payload.body, /30-minute threshold/);
    assert.deepEqual(
      result.skipped.map((s) => [s.identifier, s.reason]),
      [
        ["TP-WAIT-FRESH", "heartbeat_fresh"],
        ["TP-WAIT-ACTIVE", "queue_row_active"],
      ],
    );
  });
});
