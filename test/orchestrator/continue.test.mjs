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
