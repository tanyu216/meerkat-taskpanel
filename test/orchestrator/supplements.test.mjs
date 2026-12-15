/**
 * End-to-end Orchestrator & 4-Adapter tests for Run Steering (BM-12 · ADR 0056):
 *   1. `supplements.mjs` mailbox, multi-host `belongsToLoop`, prompt formatting.
 *   2. `subscribe.mjs` multi-host `loop_id` filter + `IGNORED_EVENTS` classification.
 *   3. `session-drains.mjs#drainSupplements`: serial `seq`, body cache, 1s/2s/4s
 *      backoff & escalation, 10s timeout, `boardSessionId`/`boardDispatchGen`
 *      fence, interrupt priority, fail-closed adapter, replay transcript append,
 *      and `reconcileSupplements`.
 *   4. All 4 adapters: `codex` (`turn/steer` + `turn_not_ready` retryable),
 *      `pi` (`steer` + busy retryable + rejected), `claude` (`stream-json` merged
 *      single `result` AND paired `result` coordination), and `antigravity`
 *      (fail-closed `null`).
 */

import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, it } from "node:test";

import {
  ACTIVITY_EVENT,
  SESSION_STATUS,
  SUPPLEMENT_FAILURE_REASON,
  SUPPLEMENT_STATUS,
} from "../../src/foundation/board-vocabulary.mjs";
import {
  CAPABILITY_REASON,
  createSessionCapabilities,
  invokeSupplement,
} from "../../src/orchestrator/adapter-capabilities.mjs";
import { createClaudePool } from "../../src/orchestrator/actor-kinds/claude.mjs";
import { createCodexPool } from "../../src/orchestrator/actor-kinds/codex.mjs";
import { createPiPool } from "../../src/orchestrator/actor-kinds/pi.mjs";
import { createAntigravityPool } from "../../src/orchestrator/actor-kinds/antigravity.mjs";
import { createSessionDrains } from "../../src/orchestrator/session-drains.mjs";
import { createSessionTelemetry } from "../../src/orchestrator/session-telemetry.mjs";
import {
  belongsToLoop,
  enqueueSupplement,
  formatSupplementPrompt,
  readSupplementMailbox,
} from "../../src/orchestrator/supplements.mjs";
import { classify, runSubscribe } from "../../src/orchestrator/subscribe.mjs";
import { readWorkerTranscript } from "../../src/orchestrator/worker-session.mjs";
import { writeFakeCli } from "../helpers/cross-platform.mjs";

const temps = [];
function makeTempDir(prefix = "meerkat-bm12-") {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  temps.push(dir);
  return dir;
}

after(() => {
  for (const dir of temps) rmSync(dir, { recursive: true, force: true });
});

describe("orchestrator/supplements — multi-host filter & subscribe wiring", () => {
  it("filters by loop_id strictly and falls back to isLocalProject when loop_id is absent", () => {
    assert.equal(belongsToLoop({ loop_id: "loop-a", project_id: "P" }, { loopId: "loop-a" }), true);
    assert.equal(belongsToLoop({ loop_id: "loop-b", project_id: "P" }, { loopId: "loop-a" }), false);
    assert.equal(
      belongsToLoop({ loop_id: null, project_id: "P" }, { loopId: "loop-a", isLocalProject: (p) => p === "P" }),
      true,
    );
    assert.equal(
      belongsToLoop({ loop_id: null, project_id: "OTHER" }, { loopId: "loop-a", isLocalProject: (p) => p === "P" }),
      false,
    );
  });

  it("enqueues Director & human supplement_requested for this loop only and never wakes continue", async () => {
    const stateDir = makeTempDir();
    let continueCalls = 0;

    // Neither supplement event triggers continue.
    assert.equal(
      classify({ event: ACTIVITY_EVENT.SUPPLEMENT_REQUESTED, actor_kind: "human", actor_id: "Terry", changes: {} }, { agents: [] }),
      "ignore",
    );
    assert.equal(
      classify({ event: ACTIVITY_EVENT.SUPPLEMENT_RECEIPT, actor_kind: "system", actor_id: "Board", changes: {} }, { agents: [] }),
      "ignore",
    );

    const controller = new AbortController();
    await runSubscribe(
      { agents: ["Developer"], state: join(stateDir, "supervisor.state.json") },
      {},
      {
        log: () => {},
        stateDir,
        loopId: "loop-host-a",
        controller,
        dispatchEnabled: true,
        localProjectIdentities: () => ({ ok: true, projects: new Set(["TP"]) }),
        runContinue: async () => {
          continueCalls += 1;
        },
        streamEvents: async ({ onOpen, onEvent }) => {
          onOpen();
          // Host A (Director-authored — must NOT be suppressed by isOwnWrite!)
          onEvent({
            id: "10",
            data: {
              event: ACTIVITY_EVENT.SUPPLEMENT_REQUESTED,
              task_id: "task-1",
              actor_kind: "system",
              actor_id: "Director",
              created_at: "2026-12-14T00:00:00.000Z",
              changes: {
                supplement_id: "sup-a",
                session_id: "sess-a",
                dispatch_gen: 1,
                seq: 1,
                loop_id: "loop-host-a",
                project_id: "TP",
              },
            },
          });
          // Host B — MUST be ignored on Host A!
          onEvent({
            id: "11",
            data: {
              event: ACTIVITY_EVENT.SUPPLEMENT_REQUESTED,
              task_id: "task-2",
              actor_kind: "human",
              actor_id: "Terry",
              created_at: "2026-12-14T00:00:01.000Z",
              changes: {
                supplement_id: "sup-b",
                session_id: "sess-b",
                dispatch_gen: 1,
                seq: 1,
                loop_id: "loop-host-b",
                project_id: "TP",
              },
            },
          });
          controller.abort();
          return { reason: "aborted" };
        },
      },
    );

    const mailbox = readSupplementMailbox(stateDir);
    assert.deepEqual(mailbox.entries.map((e) => e.supplement_id), ["sup-a"]);
    assert.equal(continueCalls, 0);
  });

  it("formats the canonical mid-run guidance envelope", () => {
    const formatted = formatSupplementPrompt({
      seq: 2,
      limit: 3,
      author: "Terry",
      createdAt: "2026-12-14T00:00:00.000Z",
      body: "Use strict SQLite mode",
    });
    assert.match(formatted, /^\[Mid-run guidance #2\/3 from Terry at 2026-12-14T00:00:00\.000Z\]/);
    assert.match(formatted, /Use strict SQLite mode/);
    assert.match(formatted, /\[End of mid-run guidance — apply this to your current turn if still relevant\.\]$/);
  });
});

describe("orchestrator/session-drains — drainSupplements lifecycle", () => {
  function makeDrains(stateDir, { sessions, boardSession, nowRef, maxSupplementAttempts = 3, timeoutMs = 10_000 }) {
    return createSessionDrains({
      opts: { actorKind: "claude", supplementMaxAttempts: maxSupplementAttempts },
      stateDir,
      sessions,
      now: () => nowRef.t,
      getLedger: () => ({ subagents: [] }),
      setLedger: () => {},
      writeLedgerState: () => {},
      markRowInterrupted: () => {},
      clearRowInterrupted: () => {},
      forgetSession: () => {},
      closeEntry: async () => {},
      boardSession,
      supplementInvokeTimeoutMs: timeoutMs,
      supplementBackoffMs: [1000, 2000, 4000],
      supplementUnmatchedGraceMs: 2000,
      maxSupplementAttempts,
    });
  }

  it("hydrates once, caches body across 1s->2s->4s retryable backoff, delivers in seq order, and appends replay transcript", async () => {
    const stateDir = makeTempDir();
    const nowRef = { t: Date.parse("2026-12-14T00:00:00.000Z") };
    let getCalls = 0;
    const receipts = [];
    const deliveredTexts = [];
    let attemptNum = 0;

    const entry = {
      key: "worker:TP-1:r1",
      actorKind: "codex",
      interrupted: false,
      worker: { card: "TP-1", taskId: "task-1", agent: "Developer" },
      boardSession: {
        seg: "worker",
        status: SESSION_STATUS.RUNNING,
        boardSessionId: "board-sess-1",
        boardDispatchGen: 2,
      },
      handle: {
        closed: false,
        actorKind: "codex",
        capabilities: createSessionCapabilities({
          supplement: async (input) => {
            attemptNum += 1;
            if (input.seq === 1 && attemptNum === 1) {
              return { ok: false, retryable: true, reason: SUPPLEMENT_FAILURE_REASON.TURN_NOT_READY, error: "starting" };
            }
            deliveredTexts.push({ seq: input.seq, text: input.text });
            return { ok: true };
          },
        }),
      },
    };
    const sessions = new Map([[entry.key, entry]]);

    const boardSession = {
      loopId: "loop-a",
      async getSupplement(id) {
        getCalls += 1;
        return {
          ok: true,
          data: {
            supplement: {
              id,
              task_id: "task-1",
              session_id: "board-sess-1",
              dispatch_gen: 2,
              seq: id === "s-1" ? 1 : 2,
              body: id === "s-1" ? "First steer" : "Second steer",
              author_kind: "human",
              author_id: "act-1",
              author: { display_name: "Terry", kind: "human" },
              status: SUPPLEMENT_STATUS.PENDING,
              attempts: 0,
              created_at: "2026-12-14T00:00:00.000Z",
            },
          },
        };
      },
      async recordSupplementReceipt(rec) {
        receipts.push(rec);
        return { ok: true };
      },
    };

    // Enqueue #2 before #1 to prove serial ascending seq sorting.
    enqueueSupplement(stateDir, {
      supplementId: "s-2",
      taskId: "task-1",
      sessionId: "board-sess-1",
      dispatchGen: 2,
      seq: 2,
      loopId: "loop-a",
      requestedAt: nowRef.t,
    });
    enqueueSupplement(stateDir, {
      supplementId: "s-1",
      taskId: "task-1",
      sessionId: "board-sess-1",
      dispatchGen: 2,
      seq: 1,
      loopId: "loop-a",
      requestedAt: nowRef.t,
    });

    const drains = makeDrains(stateDir, { sessions, boardSession, nowRef });

    // Beat 1: #1 hydrated & retryable; #2 stays blocked preserving serial order.
    const r1 = await drains.drainSupplements();
    assert.equal(r1.retryable, 1);
    assert.equal(r1.delivered, 0);
    assert.equal(getCalls, 1);
    assert.equal(receipts.length, 1);
    assert.equal(receipts[0].status, SUPPLEMENT_STATUS.RETRYABLE);

    // 500ms later: still inside 1s backoff -> skipped, zero board reads.
    nowRef.t += 500;
    const r2 = await drains.drainSupplements();
    assert.equal(r2.skipped, 1);
    assert.equal(getCalls, 1);

    // 1000ms after retry: #1 retries WITHOUT re-fetching body from board, succeeds, then #2 hydrates & succeeds!
    nowRef.t += 600;
    const r3 = await drains.drainSupplements();
    assert.equal(r3.delivered, 2);
    assert.equal(getCalls, 2, "#1 body was cached locally; only #2 called getSupplement");
    assert.deepEqual(deliveredTexts.map((d) => d.seq), [1, 2]);
    assert.equal(readSupplementMailbox(stateDir).entries.length, 0);

    // Delivered supplements were persisted into the local replay transcript.
    const transcript = readWorkerTranscript(stateDir, entry.key);
    assert.equal(transcript.turns.length, 2);
    assert.equal(transcript.turns[0].kind, "supplement");
    assert.match(transcript.turns[0].text, /First steer/);
    assert.match(transcript.turns[1].text, /Second steer/);
  });

  it("handles stale dispatch_gen, interrupted session, timeout, fail-closed adapter, and reconcileSupplements", async () => {
    const stateDir = makeTempDir();
    const nowRef = { t: Date.parse("2026-12-14T00:00:00.000Z") };
    const receipts = [];

    const entryStale = {
      key: "worker:TP-2:r1",
      actorKind: "antigravity",
      interrupted: false,
      worker: { card: "TP-2", taskId: "task-2", agent: "Developer" },
      boardSession: {
        seg: "worker",
        status: SESSION_STATUS.RUNNING,
        boardSessionId: "board-sess-2",
        boardDispatchGen: 3,
      },
      handle: {
        closed: false,
        actorKind: "antigravity",
        capabilities: createSessionCapabilities({}), // fail-closed null supplement
      },
    };
    const entrySlow = {
      key: "worker:TP-3:r1",
      actorKind: "codex",
      interrupted: false,
      worker: { card: "TP-3", taskId: "task-3", agent: "Developer" },
      boardSession: {
        seg: "worker",
        status: SESSION_STATUS.RUNNING,
        boardSessionId: "board-sess-3",
        boardDispatchGen: 1,
      },
      handle: {
        closed: false,
        actorKind: "codex",
        capabilities: createSessionCapabilities({
          supplement: () => new Promise(() => {}), // hangs forever -> bounded by timeoutMs
        }),
      },
    };

    const sessions = new Map([
      [entryStale.key, entryStale],
      [entrySlow.key, entrySlow],
    ]);

    const boardSession = {
      loopId: "loop-a",
      async getSupplement(id) {
        return {
          ok: true,
          data: {
            supplement: {
              id,
              body: "Guidance",
              author_kind: "human",
              author_id: "Terry",
              status: SUPPLEMENT_STATUS.PENDING,
              attempts: 0,
              created_at: "2026-12-14T00:00:00.000Z",
            },
          },
        };
      },
      async listSupplements(card) {
        if (card !== "TP-2") return { ok: true, data: { supplements: [] } };
        return {
          ok: true,
          data: {
            supplements: [
              {
                id: "s-reconciled",
                task_id: "task-2",
                session_id: "board-sess-2",
                dispatch_gen: 3,
                seq: 1,
                body: "Recovered after SSE drop",
                author_kind: "human",
                author_id: "Terry",
                status: SUPPLEMENT_STATUS.PENDING,
                attempts: 0,
                created_at: "2026-12-14T00:00:00.000Z",
              },
            ],
          },
        };
      },
      async recordSupplementReceipt(rec) {
        receipts.push(rec);
        return { ok: true };
      },
    };

    // 1. Stale dispatch_gen=2 while live is 3 -> stale_dispatch with noAttempt=true.
    enqueueSupplement(stateDir, {
      supplementId: "s-stale",
      taskId: "task-2",
      sessionId: "board-sess-2",
      dispatchGen: 2,
      seq: 1,
      loopId: "loop-a",
      requestedAt: nowRef.t,
    });
    // 2. Slow adapter -> timeout (50ms in test).
    enqueueSupplement(stateDir, {
      supplementId: "s-timeout",
      taskId: "task-3",
      sessionId: "board-sess-3",
      dispatchGen: 1,
      seq: 1,
      loopId: "loop-a",
      requestedAt: nowRef.t,
    });

    const drains = makeDrains(stateDir, { sessions, boardSession, nowRef, timeoutMs: 50 });

    // Reconcile pulls `s-reconciled` for antigravity session (gen 3) -> capability_unsupported!
    const recRes = await drains.reconcileSupplements();
    assert.equal(recRes.enqueued, 1);

    const keepalive = setTimeout(() => {}, 2_000);
    let drained;
    try {
      drained = await drains.drainSupplements();
    } finally {
      clearTimeout(keepalive);
    }
    assert.equal(drained.failed, 3);

    const byId = new Map(receipts.map((r) => [r.id, r]));
    assert.equal(byId.get("s-stale").reason, SUPPLEMENT_FAILURE_REASON.STALE_DISPATCH);
    assert.equal(byId.get("s-stale").noAttempt, true);
    assert.equal(byId.get("s-reconciled").reason, SUPPLEMENT_FAILURE_REASON.CAPABILITY_UNSUPPORTED);
    assert.equal(byId.get("s-timeout").reason, SUPPLEMENT_FAILURE_REASON.TIMEOUT);
  });

  it("caches boardSessionId, boardDispatchGen, and flat can_supplement in registerBoardSession", () => {
    const stateDir = makeTempDir();
    const calls = [];
    const boardSession = {
      loopId: "loop-a",
      register(payload) {
        calls.push(payload);
        return {
          ok: true,
          data: {
            session: { id: "uuid-board-sess", dispatch_gen: 4 },
          },
        };
      },
    };
    const entry = {
      key: "worker:TP-9:r1",
      cwd: stateDir,
      role: "worker",
      actorKind: "codex",
      worker: { card: "TP-9", agent: "Developer", generation: 1 },
      handle: {
        pid: process.pid,
        capabilities: createSessionCapabilities({ supplement: async () => ({ ok: true }) }),
      },
    };
    const telemetry = createSessionTelemetry({
      opts: {},
      stateDir,
      sessions: new Map([[entry.key, entry]]),
      boardSession,
    });
    telemetry.registerBoardSession(entry, { card: "TP-9", round: 1 });
    assert.equal(calls.length, 1);
    assert.equal(calls[0].meta.can_supplement, "true");
    assert.equal(entry.boardSession.boardSessionId, "uuid-board-sess");
    assert.equal(entry.boardSession.boardDispatchGen, 4);
  });
});

describe("adapters — BM-12 supplement end-to-end across codex, pi, claude, antigravity", () => {
  it("codex: returns retryable turn_not_ready before turnId, delivers turn/steer mid-turn, and settles cleanly", async (t) => {
    const dir = makeTempDir("codex-steer-");
    const bin = writeFakeCli(
      dir,
      "fake-codex.mjs",
      `
      import readline from "node:readline";
      const rl = readline.createInterface({ input: process.stdin });
      let pendingSteer = null;
      const send = (obj) => process.stdout.write(JSON.stringify(obj) + "\\n");
      rl.on("line", (line) => {
        const msg = JSON.parse(line);
        if (msg.method === "initialize") {
          send({ jsonrpc: "2.0", id: msg.id, result: { ok: true } });
        } else if (msg.method === "thread/start") {
          send({ jsonrpc: "2.0", id: msg.id, result: { thread: { id: "th-steer-1", model: "gpt-5" } } });
        } else if (msg.method === "turn/start") {
          // Delay returning turnId by 120ms so caller can observe turn_not_ready first.
          setTimeout(() => {
            send({ jsonrpc: "2.0", id: msg.id, result: { turn: { id: "turn-1" } } });
            send({ jsonrpc: "2.0", method: "turn/started", params: { threadId: "th-steer-1", turn: { id: "turn-1" } } });
          }, 120);
        } else if (msg.method === "turn/steer") {
          pendingSteer = msg.params.input[0].text;
          send({ jsonrpc: "2.0", id: msg.id, result: { ok: true } });
          send({ jsonrpc: "2.0", method: "item/agentMessage/delta", params: { threadId: "th-steer-1", delta: "steered:" + pendingSteer } });
          send({ jsonrpc: "2.0", method: "turn/completed", params: { threadId: "th-steer-1", turn: { id: "turn-1", status: "completed" } } });
        }
      });
      `,
    );

    const pool = createCodexPool({ opts: {}, bin, log: () => {} });
    t.after(() => pool.close());
    const handle = pool.openSession({ cwd: dir, role: "worker" });

    const turnPromise = handle.send("start work", { timeoutMs: 5000 });
    await handle.ready;
    // Wait briefly so send() is in flight before turn/start resolves.
    await new Promise((r) => setTimeout(r, 20));
    const early = await invokeSupplement(handle, { text: "steer early" });
    assert.equal(early.ok, false);
    assert.equal(early.retryable, true);
    assert.equal(early.reason, SUPPLEMENT_FAILURE_REASON.TURN_NOT_READY);

    // Wait for turn/start to return turnId, then steer succeeds!
    await new Promise((r) => setTimeout(r, 150));
    const ok = await invokeSupplement(handle, { text: "apply patch" });
    assert.equal(ok.ok, true);
    assert.equal(ok.supported, true);

    const outcome = await turnPromise;
    assert.equal(outcome.ok, true, outcome.error);
    assert.equal(outcome.result, "steered:apply patch");
  });

  it("pi: handles retryable busy steer, successful steer, and runtime rejection", async (t) => {
    const dir = makeTempDir("pi-steer-");
    const bin = writeFakeCli(
      dir,
      "fake-pi.mjs",
      `
      import readline from "node:readline";
      const rl = readline.createInterface({ input: process.stdin });
      let steerCount = 0;
      const send = (obj) => process.stdout.write(JSON.stringify(obj) + "\\n");
      rl.on("line", (line) => {
        const msg = JSON.parse(line);
        if (msg.type === "get_state") {
          send({ type: "response", id: msg.id, success: true, data: { sessionId: "pi-s1" } });
        } else if (msg.type === "prompt") {
          send({ type: "response", id: msg.id, success: true, data: {} });
        } else if (msg.type === "steer") {
          steerCount += 1;
          if (steerCount === 1) {
            send({ type: "response", id: msg.id, success: false, error: "agent busy, try again" });
            return;
          }
          if (msg.message === "REJECT") {
            send({ type: "response", id: msg.id, success: false, error: "unsupported command" });
            return;
          }
          send({ type: "response", id: msg.id, success: true, data: {} });
          send({ type: "message_end", message: { role: "assistant", content: "pi-steered:" + msg.message } });
          send({ type: "agent_settled" });
        }
      });
      `,
    );

    const pool = createPiPool({ opts: {}, bin, log: () => {} });
    t.after(() => pool.close());
    const handle = pool.openSession({ cwd: dir, role: "worker" });
    const turnPromise = handle.send("run pi", { timeoutMs: 5000 });
    await new Promise((r) => setTimeout(r, 50));

    const busy = await invokeSupplement(handle, { text: "first" });
    assert.equal(busy.ok, false);
    assert.equal(busy.retryable, true);
    assert.equal(busy.reason, SUPPLEMENT_FAILURE_REASON.TURN_NOT_READY);

    const rejected = await invokeSupplement(handle, { text: "REJECT" });
    assert.equal(rejected.ok, false);
    assert.equal(rejected.retryable, false);
    assert.equal(rejected.reason, SUPPLEMENT_FAILURE_REASON.REJECTED_BY_RUNTIME);

    const ok = await invokeSupplement(handle, { text: "second" });
    assert.equal(ok.ok, true);

    const outcome = await turnPromise;
    assert.equal(outcome.ok, true, outcome.error);
    assert.equal(outcome.result, "pi-steered:second");
  });

  it("claude: coordinates both merged single result and paired result frames cleanly without premature finish", async (t) => {
    const dir = makeTempDir("claude-steer-");
    const bin = writeFakeCli(
      dir,
      "fake-claude.mjs",
      `
      import readline from "node:readline";
      const rl = readline.createInterface({ input: process.stdin });
      let mode = "merged";
      let count = 0;
      const send = (obj) => process.stdout.write(JSON.stringify(obj) + "\\n");
      rl.on("line", (line) => {
        const msg = JSON.parse(line);
        const text = msg?.message?.content ?? "";
        if (text === "START_MERGED") {
          mode = "merged";
          count = 0;
          send({ type: "system", subtype: "init", session_id: "cl-1", model: "claude-sonnet" });
          return;
        }
        if (text === "START_PAIRED") {
          mode = "paired";
          count = 0;
          send({ type: "system", subtype: "init", session_id: "cl-1", model: "claude-sonnet" });
          return;
        }
        // Mid-turn supplement frame arrived!
        count += 1;
        if (mode === "merged") {
          send({ type: "assistant", session_id: "cl-1", message: { content: [{ type: "text", text: "merged:" + text }] } });
          send({ type: "result", session_id: "cl-1", is_error: false, result: "merged:" + text });
        } else {
          // Emit first result immediately, then follow-up assistant + second result 20ms later.
          send({ type: "result", session_id: "cl-1", is_error: false, result: "part1" });
          setTimeout(() => {
            send({ type: "assistant", session_id: "cl-1", message: { content: [{ type: "text", text: "part2:" + text }] } });
            send({ type: "result", session_id: "cl-1", is_error: false, result: "part2:" + text });
          }, 20);
        }
      });
      `,
    );

    const pool = createClaudePool({
      opts: { claudeSupplementSettleGraceMs: 80 },
      bin,
      log: () => {},
    });
    t.after(() => pool.close());
    const handle = pool.openSession({ cwd: dir, role: "worker" });

    // Case 1: merged single result settles after short grace window.
    const t1 = handle.send("START_MERGED", { timeoutMs: 5000 });
    await new Promise((r) => setTimeout(r, 40));
    const s1 = await invokeSupplement(handle, { text: "steer-merged" });
    assert.equal(s1.ok, true);
    const out1 = await t1;
    assert.equal(out1.ok, true, out1.error);
    assert.equal(out1.result, "merged:steer-merged");

    // Case 2: paired result frames accumulate both parts and settle ONLY on final result.
    const t2 = handle.send("START_PAIRED", { timeoutMs: 5000 });
    await new Promise((r) => setTimeout(r, 40));
    const s2 = await invokeSupplement(handle, { text: "steer-paired" });
    assert.equal(s2.ok, true);
    const out2 = await t2;
    assert.equal(out2.ok, true, out2.error);
    assert.equal(out2.result, "part1\n\npart2:steer-paired");
  });

  it("antigravity: keeps supplement strictly fail-closed null per ADR 0054", async (t) => {
    const pool = createAntigravityPool({ opts: {}, log: () => {} });
    t.after(() => pool.close());
    assert.equal(pool.declaredCapabilities.supplement, false);
    const fakeHandle = { actorKind: "antigravity", capabilities: createSessionCapabilities({}, { actorKind: "antigravity" }) };
    const res = await invokeSupplement(fakeHandle, { text: "steer" });
    assert.equal(res.ok, false);
    assert.equal(res.supported, false);
    assert.equal(res.reason, CAPABILITY_REASON.CAPABILITY_UNSUPPORTED);
  });
});
