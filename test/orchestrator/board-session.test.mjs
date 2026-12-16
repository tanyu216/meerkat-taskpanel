/**
 * The board-visible card session row: stable segments, the one-shot command
 * shape, and the startup reconciliation's four filters.
 *
 * The CLI is the injected seam; nothing here spawns a process or talks to a
 * board.
 *
 * Run with: node --test
 */

import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { describe, it } from "node:test";

import { rmSyncSafe } from "../helpers/cross-platform.mjs";

import {
  BOARD_SESSION_META_KIND,
  closeAnalyticsMeta,
  createBoardSession,
} from "../../src/orchestrator/board-session.mjs";
import { enqueueCard } from "../../src/orchestrator/queue.mjs";
import { createSessionPool } from "../../src/orchestrator/session.mjs";

/** A `runCli` stand-in that records calls and answers by argv. */
function recorder(answer = () => ({ ok: true, data: {} })) {
  const calls = [];
  const run = (opts, agent, args, options) => {
    calls.push({ opts, agent, args, options });
    return answer(args);
  };
  return { run, calls };
}

const state = join("/tmp", "loop-one", "supervisor.state.json");
const loopId = resolve("/tmp/loop-one");

describe("board session writer", () => {
  it("registers a stable segment with the round and loop in meta", () => {
    const { run, calls } = recorder();
    const board = createBoardSession({ opts: { state, cliTimeoutMs: 30_000 }, run });
    assert.equal(board.loopId, loopId);
    const result = board.register({
      card: "TP-1",
      seg: "worker",
      owner: "Linus",
      ownerKind: "claude",
      phase: "worker",
      pid: 4242,
      round: 3,
      generation: 2,
      planMode: "resume",
      carry: "rekeyed_rework",
    });
    assert.equal(result.ok, true);
    assert.equal(calls.length, 1);
    const { opts, agent, args, options } = calls[0];
    assert.equal(agent, "Board");
    assert.equal(options.actorKind, "system");
    assert.equal(opts.cliTimeoutMs, 5000, "a board write is bounded even when the loop's CLI is not");
    assert.deepEqual(args.slice(0, 8), [
      "session", "set", "TP-1", "--seg", "worker", "--owner", "Linus", "--owner-kind",
    ]);
    const joined = args.join(" ");
    assert.match(joined, /--goal worker session for TP-1 — round 3/);
    assert.match(joined, /--phase worker/);
    assert.match(joined, /--pid 4242/);
    assert.match(joined, /kind=card-session/);
    assert.match(joined, new RegExp(`loop=${loopId.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}`));
    assert.match(joined, /round=3/);
    assert.match(joined, /generation=2/);
    assert.match(joined, /plan_mode=resume/);
    assert.match(joined, /carry=rekeyed_rework/);
  });

  it("skips a session with no owner and writes nothing", () => {
    const { run, calls } = recorder();
    const board = createBoardSession({ opts: { state }, run });
    const result = board.register({ card: "TP-1", seg: "worker", owner: "" });
    assert.equal(result.ok, false);
    assert.equal(result.skipped, true);
    assert.equal(calls.length, 0, "a wrong owner is worse than no row");
  });

  it("carries the runtime id and cwd the drawer resumes from", () => {
    const { run, calls } = recorder();
    const board = createBoardSession({ opts: { state }, run });
    board.register({
      card: "TP-1",
      seg: "worker",
      owner: "Linus",
      ownerKind: "claude",
      phase: "worker",
      pid: 4242,
      round: 1,
      meta: { native_session_id: "9dfec451-0087-423d-8160-29788a84718c", cwd: "/repo/.worktrees/TP-1" },
    });
    const joined = calls[0].args.join(" ");
    assert.match(joined, /--meta native_session_id=9dfec451-0087-423d-8160-29788a84718c/);
    assert.match(joined, /--meta cwd=\/repo\/\.worktrees\/TP-1/);
  });

  it("carries the lane branch and directory the workspace runs on (TP-0500)", () => {
    const { run, calls } = recorder();
    const board = createBoardSession({ opts: { state }, run });
    board.register({
      card: "TP-1",
      seg: "worker",
      owner: "Linus",
      ownerKind: "claude",
      phase: "worker",
      round: 1,
      meta: { cwd: "/repo/.worktrees/TP-1", branch: "lane/TP-1" },
    });
    const joined = calls[0].args.join(" ");
    assert.match(joined, /--meta cwd=\/repo\/\.worktrees\/TP-1/);
    assert.match(joined, /--meta branch=lane\/TP-1/);
    assert.doesNotMatch(joined, /native_session_id=/, "the branch rides before the runtime names its conversation");
  });

  it("annotates a row with the id the first turn learned, keeping phase and pid", () => {
    const { run, calls } = recorder();
    const board = createBoardSession({ opts: { state }, run });
    board.annotate({
      card: "TP-1",
      seg: "worker",
      owner: "Linus",
      ownerKind: "claude",
      phase: "worker",
      pid: 4242,
      meta: { native_session_id: "sid-native", cwd: "/repo/.worktrees/TP-1" },
    });
    assert.deepEqual(calls[0].args.slice(0, 8), [
      "session", "set", "TP-1", "--seg", "worker", "--owner", "Linus", "--owner-kind",
    ]);
    const joined = calls[0].args.join(" ");
    assert.match(joined, /--phase worker/);
    assert.match(joined, /--pid 4242/, "an omitted pid would blank the recorded one");
    assert.match(joined, /--meta native_session_id=sid-native/);
    assert.doesNotMatch(joined, /--goal /, "an omitted goal keeps the recorded sentence");
    assert.doesNotMatch(joined, /round=/, "annotation adds no round metadata");
  });

  it("skips annotation with no identity and writes nothing", () => {
    const { run, calls } = recorder();
    const board = createBoardSession({ opts: { state }, run });
    const result = board.annotate({ card: "TP-1", seg: "worker", owner: "" });
    assert.equal(result.skipped, true);
    assert.equal(calls.length, 0);
  });

  it("closes by the natural key and swallows a never-registered row", () => {
    const { run, calls } = recorder((args) =>
      args.includes("list")
        ? { ok: true, data: { sessions: [] } }
        : { ok: false, code: "NOT_FOUND", error: "no session" },
    );
    const warnings = [];
    const board = createBoardSession({
      opts: { state },
      run,
      log: (line, meta) => warnings.push({ line, meta }),
    });
    const result = board.close({ card: "TP-1", seg: "worker", owner: "Linus", failed: true });
    assert.equal(result.code, "NOT_FOUND");
    assert.equal(warnings.length, 0, "a NOT_FOUND close is not worth a warning");
    assert.deepEqual(calls[0].args, [
      "session", "close", "TP-1", "--seg", "worker", "--owner", "Linus", "--failed",
    ]);

    board.close({ card: "TP-1", seg: "worker", owner: "Linus", ownerKind: "codex", failed: false });
    assert.deepEqual(calls[1].args, [
      "session", "close", "TP-1", "--seg", "worker", "--owner", "Linus", "--owner-kind", "codex",
    ]);
  });

  it("warns once when the board is unreachable", () => {
    const { run } = recorder(() => ({ ok: false, error: "connection refused" }));
    const warnings = [];
    const board = createBoardSession({
      opts: { state },
      run,
      log: (line, meta) => warnings.push({ line, meta }),
    });
    board.register({ card: "TP-1", seg: "worker", owner: "Linus", ownerKind: "claude" });
    board.register({ card: "TP-2", seg: "worker", owner: "Linus", ownerKind: "claude" });
    assert.equal(warnings.length, 1, "same failure, one line per process");
    assert.match(warnings[0].line, /connection refused/);
    assert.equal(warnings[0].meta.level, "warn");
  });

  it("reconciles only this loop's card rows, leaving live work alone", () => {
    const closed = [];
    const rows = [
      { task_id: "t-live", seg: "worker", owner: "Linus", pid: 111, meta: { loop: loopId, kind: BOARD_SESSION_META_KIND } },
      { task_id: "t-alive", seg: "worker", owner: "Linus", pid: 222, meta: { loop: loopId, kind: BOARD_SESSION_META_KIND } },
      { task_id: "t-dead", seg: "worker", owner: "Linus", pid: 333, meta: { loop: loopId, kind: BOARD_SESSION_META_KIND } },
      { task_id: "t-other-loop", seg: "worker", owner: "Linus", pid: 444, meta: { loop: "/tmp/other", kind: BOARD_SESSION_META_KIND } },
      { task_id: "t-not-ours", seg: "manual", owner: "Linus", pid: 555, meta: { loop: loopId, kind: "other" } },
    ];
    const { run } = recorder((args) => {
      if (args.includes("list")) return { ok: true, data: { sessions: rows } };
      closed.push(args);
      return { ok: true, data: {} };
    });
    const board = createBoardSession({
      opts: { state },
      run,
      isAlive: (pid) => pid === 222,
    });
    const result = board.reconcile({
      liveKeys: new Set(["t-live|worker|Linus"]),
      deadline: Date.now() + 60_000,
    });
    assert.equal(result.ok, true);
    assert.equal(result.closed, 1, "only the dead, unowned row is closed");
    assert.equal(result.skipped, 4);
    assert.deepEqual(closed[0], [
      "session", "close", "t-dead", "--seg", "worker", "--owner", "Linus", "--failed",
    ]);
  });

  it("reconciles running rows on terminal cards past grace even when resident pool pid is alive (TP-0806)", () => {
    const nowMs = Date.parse("2026-12-14T08:00:00.000Z");
    const pastGraceTs = "2026-12-14T07:58:00.000Z";
    const insideGraceTs = "2026-12-14T07:59:50.000Z";
    const closed = [];
    const issueLookups = [];
    const rows = [
      {
        task_id: "t-done-old",
        seg: "worker",
        owner: "Developer",
        owner_kind: "claude",
        pid: 222,
        ts: pastGraceTs,
        meta: { loop: loopId, kind: BOARD_SESSION_META_KIND },
      },
      {
        task_id: "t-canceled-old",
        seg: "reviewer",
        owner: "Reviewer",
        owner_kind: "claude",
        pid: 222,
        ts: pastGraceTs,
        meta: { loop: loopId, kind: BOARD_SESSION_META_KIND },
      },
      {
        task_id: "t-done-fresh",
        seg: "worker",
        owner: "Developer",
        owner_kind: "claude",
        pid: 222,
        ts: insideGraceTs,
        meta: { loop: loopId, kind: BOARD_SESSION_META_KIND },
      },
      {
        task_id: "t-active-old",
        seg: "worker",
        owner: "Developer",
        owner_kind: "claude",
        pid: 222,
        ts: pastGraceTs,
        meta: { loop: loopId, kind: BOARD_SESSION_META_KIND },
      },
      {
        task_id: "t-unreadable-old",
        seg: "worker",
        owner: "Developer",
        owner_kind: "claude",
        pid: 222,
        ts: pastGraceTs,
        meta: { loop: loopId, kind: BOARD_SESSION_META_KIND },
      },
    ];
    const statuses = {
      "t-done-old": "done",
      "t-canceled-old": "canceled",
      "t-done-fresh": "done",
      "t-active-old": "in_progress",
    };
    const { run } = recorder((args) => {
      if (args[0] === "session" && args[1] === "list") return { ok: true, data: { sessions: rows } };
      if (args[0] === "issue" && args[1] === "get") {
        issueLookups.push(args[2]);
        const st = statuses[args[2]];
        if (!st) return { ok: false, error: "board unreachable" };
        return { ok: true, data: { task: { id: args[2], status: st } } };
      }
      closed.push(args);
      return { ok: true, data: {} };
    });
    const board = createBoardSession({
      opts: { state },
      run,
      log: () => {},
      isAlive: (pid) => pid === 222,
    });
    const result = board.reconcile({
      liveKeys: new Set(),
      deadline: nowMs + 60_000,
      now: () => nowMs,
      graceMs: 30_000,
    });
    assert.equal(result.ok, true);
    assert.equal(result.closed, 2, "only done and canceled rows past grace are closed");
    assert.equal(result.skipped, 3, "inside-grace, in_progress, and unreadable rows stay skipped");
    assert.equal(issueLookups.includes("t-done-fresh"), false, "inside-grace row skips issue lookup");
    assert.deepEqual(closed, [
      ["session", "close", "t-done-old", "--seg", "worker", "--owner", "Developer", "--owner-kind", "claude"],
      ["session", "close", "t-canceled-old", "--seg", "reviewer", "--owner", "Reviewer", "--owner-kind", "claude"],
    ]);
  });

  it("closes nothing when the list read fails", () => {
    const { run, calls } = recorder(() => ({ ok: false, error: "down" }));
    const board = createBoardSession({ opts: { state }, run, log: () => {} });
    const result = board.reconcile({ liveKeys: new Set(), deadline: Date.now() + 60_000 });
    assert.equal(result.ok, false);
    assert.equal(result.closed, 0);
    assert.equal(calls.length, 1, "a failed list is one read, not silently a scan");
  });

  it("stops at the deadline instead of closing the whole board", () => {
    const { run, calls } = recorder((args) => {
      if (args.includes("list")) {
        return {
          ok: true,
          data: {
            sessions: [
              { task_id: "t-1", seg: "worker", owner: "Linus", pid: 1, meta: { loop: loopId, kind: BOARD_SESSION_META_KIND } },
              { task_id: "t-2", seg: "worker", owner: "Linus", pid: 1, meta: { loop: loopId, kind: BOARD_SESSION_META_KIND } },
            ],
          },
        };
      }
      return { ok: true, data: {} };
    });
    const board = createBoardSession({ opts: { state }, run });
    const result = board.reconcile({ liveKeys: new Set(), deadline: Date.now() - 1 });
    assert.equal(result.timedOut, true);
    assert.equal(result.closed, 0);
    assert.equal(calls.length, 1, "the list is the only call once the budget is gone");
  });

  it("does not write in a dry run", () => {
    const { run, calls } = recorder();
    const board = createBoardSession({ opts: { state, dryRun: true }, run });
    assert.equal(board.register({ card: "TP-1", seg: "worker", owner: "Linus" }).ok, true);
    assert.equal(calls.length, 0);
  });
});

describe("board session writer — telemetry (TP-0416)", () => {
  it("sends the known snapshot as the telemetry flag group and omits the unknown", () => {
    const { run, calls } = recorder();
    const board = createBoardSession({ opts: { state }, run });
    board.register({
      card: "TP-1",
      seg: "worker",
      owner: "Linus",
      ownerKind: "claude",
      phase: "worker",
      pid: 4242,
      telemetry: {
        usageSession: "native-1",
        models: ["deepseek-flash", "gpt-4o-mini"],
        roleSkill: "linus",
        roleSkillSource: "host-inject",
        startedAt: "2026-11-24T18:49:49.294Z",
        activeMs: 60_000,
        lastTurnMs: null,
        turns: 1,
        model: null,
      },
    });
    const args = calls[0].args;
    const joined = args.join(" ");
    assert.match(joined, /--usage-session native-1/);
    assert.deepEqual(args.filter((a, i) => args[i - 1] === "--model"), ["deepseek-flash", "gpt-4o-mini"]);
    assert.match(joined, /--role-skill linus/);
    assert.match(joined, /--role-skill-source host-inject/);
    assert.match(joined, /--started-at 2026-11-24T18:49:49\.294Z/);
    assert.match(joined, /--active-ms 60000/);
    assert.match(joined, /--turns 1/);
    assert.equal(joined.includes("--last-turn-ms"), false, "a null reading is omitted, not sent as 0");
    assert.deepEqual(
      args.slice(-2),
      ["--usage-session", "native-1"],
      "the telemetry group closes the row's argv",
    );
  });

  it("falls back to the single model and sends skill evidence as JSON", () => {
    const { run, calls } = recorder();
    const board = createBoardSession({ opts: { state }, run });
    board.close({
      card: "TP-1",
      seg: "worker",
      owner: "Linus",
      telemetry: { model: "claude-opus-5-5", skills: [{ name: "meerkat-cli", sources: ["skill-tool"] }] },
    });
    const joined = calls[0].args.join(" ");
    assert.match(joined, /--model claude-opus-5-5/);
    assert.match(joined, /--skills \[\{"name":"meerkat-cli","sources":\["skill-tool"\]\}\]/);
    assert.match(joined, /^session close TP-1 --seg worker --owner Linus/);
  });

  it("writes nothing telemetry-wise when the caller observed nothing", () => {
    const { run, calls } = recorder();
    const board = createBoardSession({ opts: { state }, run });
    board.register({ card: "TP-1", seg: "worker", owner: "Linus", ownerKind: "claude" });
    const joined = calls[0].args.join(" ");
    for (const flag of ["--model", "--usage-session", "--started-at", "--active-ms", "--turns"]) {
      assert.equal(joined.includes(flag), false, `${flag} must not be sent without a value`);
    }
  });

  it("reads one card's row back, and answers null when the board cannot be read", () => {
    const rows = [
      { seg: "reviewer", owner: "Linus", telemetry: { usage_session: null } },
      { seg: "worker", owner: "Linus", telemetry: { usage_session: "native-1" } },
    ];
    const ok = recorder((args) =>
      args[0] === "session" && args[1] === "list"
        ? { ok: true, data: { sessions: rows } }
        : { ok: true, data: {} },
    );
    const board = createBoardSession({ opts: { state }, run: ok.run });
    assert.deepEqual(board.read({ card: "TP-1", seg: "worker", owner: "Linus" }), rows[1]);
    assert.equal(board.read({ card: "TP-1", seg: "worker", owner: "Nobody" }), null);
    assert.equal(ok.calls[0].args.join(" "), "session list TP-1 --json");

    const down = recorder(() => ({ ok: false, code: "CLI_IO", error: "board is down" }));
    const offline = createBoardSession({ opts: { state }, run: down.run, log: () => {} });
    assert.equal(offline.read({ card: "TP-1", seg: "worker", owner: "Linus" }), null);
  });

  it("annotates telemetry asynchronously without blocking (TP-0666)", async () => {
    const calls = [];
    const runAsync = async (opts, agent, args, options) => {
      calls.push({ opts, agent, args, options });
      return { ok: true, data: {} };
    };
    const board = createBoardSession({ opts: { state, cliTimeoutMs: 30_000 }, runAsync });
    const res = await board.annotateAsync({
      card: "TP-1",
      seg: "worker",
      owner: "Linus",
      ownerKind: "antigravity",
      phase: "worker",
      pid: 4242,
      meta: { native_session_id: "agy-1", cwd: "/repo/.worktrees/TP-1" },
      telemetry: {
        usageSession: "agy-1",
        activeMs: 45_000,
        turns: 0,
        tokensInput: 1200,
        tokensOutput: 340,
        tokenSource: "runtime-report",
      },
    });
    assert.equal(res.ok, true);
    assert.equal(calls.length, 1);
    assert.equal(calls[0].options.timeoutMs, 5000);
    const joined = calls[0].args.join(" ");
    assert.match(joined, /^session set TP-1 --seg worker --owner Linus --owner-kind antigravity/);
    assert.match(joined, /--active-ms 45000/);
    assert.match(joined, /--tokens-input 1200/);
    assert.match(joined, /--tokens-output 340/);
    assert.match(joined, /--token-source runtime-report/);

    const skipped = await board.annotateAsync({ card: "TP-1", seg: "worker", owner: "" });
    assert.equal(skipped.skipped, true);
    assert.equal(calls.length, 1);
  });
});

/**
 * TP-0611 — the settle analytics ride the close's `--meta` keys, and nowhere
 * else: the contract is the seven keys, the per-platform cost policy (已拍板:
 * claude only), the omit-unknowns rule, and the close-only discipline.
 */
describe("board session writer — settle analytics (TP-0611)", () => {
  const fullSnapshot = {
    usageSession: "native-1",
    startedAt: "2026-12-04T20:00:00.000Z",
    activeMs: 90_000,
    lastTurnMs: 83_412,
    turns: 2,
    tokensInput: 20_605,
    tokensOutput: 118,
    tokensCacheRead: 0,
    tokensCacheWrite: 4_096,
    costUsd: 0.1059,
    models: ["deepseek-flash[1m]"],
  };

  it("the close carries every analytics key, exactly once, after --failed and before telemetry", () => {
    const { run, calls } = recorder();
    const board = createBoardSession({ opts: { state }, run });
    board.close({
      card: "TP-1",
      seg: "worker",
      owner: "Linus",
      failed: true,
      meta: closeAnalyticsMeta({ actorKind: "claude", role: "Linus", telemetry: fullSnapshot, outcome: "failed" }),
      telemetry: fullSnapshot,
    });
    const args = calls[0].args;
    assert.match(args.join(" "), /^session close TP-1 --seg worker --owner Linus --failed/);
    // The contract: role, duration_ms, tokens{in,out,cached}, cost_usd, outcome.
    const meta = args.filter((a, i) => args[i - 1] === "--meta").map((pair) => pair.split("=")[0]);
    assert.deepEqual(meta, [
      "role", "duration_ms", "tokens_in", "tokens_out", "tokens_cached", "cost_usd", "outcome",
    ], "every analytics key rides the close exactly once");
    const value = (key) => args.find((a) => a.startsWith(`${key}=`)).split("=")[1];
    assert.equal(value("role"), "Linus");
    assert.equal(value("duration_ms"), "83412");
    assert.equal(value("tokens_in"), "20605");
    assert.equal(value("tokens_out"), "118");
    assert.equal(value("tokens_cached"), "4096", "cached is cache-read + cache-write");
    assert.equal(value("cost_usd"), "0.1059");
    assert.equal(value("outcome"), "failed");
    // The telemetry group still rides the same close (the accumulator merge).
    assert.match(args.join(" "), /--tokens-input 20605/);
    assert.match(args.join(" "), /--cost-usd 0.1059/);
  });

  it("cost is claude's alone; codex and pi contribute tokens only (已拍板)", () => {
    for (const actorKind of ["codex", "pi"]) {
      const meta = closeAnalyticsMeta({ actorKind, role: "Worker", telemetry: fullSnapshot, outcome: "completed" });
      assert.equal(meta.cost_usd, undefined, `${actorKind}'s figure never enters the analytics layer`);
      assert.equal(meta.tokens_in, 20_605, `${actorKind}'s tokens still ride`);
      assert.equal(meta.outcome, "completed");
    }
    const claude = closeAnalyticsMeta({ actorKind: "claude", telemetry: fullSnapshot, outcome: "completed" });
    assert.equal(claude.cost_usd, 0.1059);
  });

  it("omits what the pool never observed — never a fake 0, never an unknown outcome", () => {
    assert.deepEqual(
      closeAnalyticsMeta({ actorKind: "codex", role: "Worker", telemetry: {}, outcome: "completed" }),
      { role: "Worker", outcome: "completed" },
      "no counters, no duration, no cost — the keys are absent",
    );
    assert.deepEqual(
      closeAnalyticsMeta({ actorKind: "claude", telemetry: { tokensCacheWrite: 4_096 }, outcome: "interrupted" }),
      { tokens_cached: 4096, outcome: "interrupted" },
      "one known cache member is a value; the unknown one counts as absent",
    );
    const unknownOutcome = closeAnalyticsMeta({ actorKind: "claude", telemetry: fullSnapshot, outcome: "exploded" });
    assert.equal(unknownOutcome.outcome, undefined, "an outcome outside the vocabulary is dropped");
    assert.deepEqual(closeAnalyticsMeta({}), undefined, "nothing observed, nothing written");
  });

  it("close-only: the reaper's close carries no analytics and no telemetry", () => {
    const capturing = recorder((args) =>
      args.includes("list")
        ? { ok: true, data: { sessions: [{ task_id: "t-dead", seg: "worker", owner: "Linus", pid: 1, meta: { loop: loopId, kind: BOARD_SESSION_META_KIND } }] } }
        : { ok: true, data: {} },
    );
    const reapBoard = createBoardSession({ opts: { state }, run: capturing.run, isAlive: () => false });
    reapBoard.reconcile({ liveKeys: new Set(), deadline: Date.now() + 60_000 });
    const closes = capturing.calls.filter((call) => call.args.includes("close"));
    assert.equal(closes.length, 1);
    assert.deepEqual(closes[0].args, [
      "session", "close", "t-dead", "--seg", "worker", "--owner", "Linus", "--failed",
    ], "a dead pool's row is closed as before — the analytics are the settlement's alone");
  });
});

/**
 * TP-0480 — the pool half of the same row: what the writer is asked to write,
 * and when. The kind pool and `taskctl` are both injected, so nothing spawns.
 */
describe("board session row — written from the pool's runtime events (TP-0480)", () => {
  function fixture(t) {
    const dir = mkdtempSync(join(tmpdir(), "tp-board-session-pool-"));
    t.after(() => rmSyncSafe(dir));
    const app = join(dir, "app");
    mkdirSync(app, { recursive: true });
    return { dir, app };
  }

  function optsFor(f) {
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
      cpuSampler: { sample: () => 10 },
    };
  }

  /** The minimal role skill the worker lane resolves. */
  function installRole(dir) {
    const skill = join(dir, ".claude", "skills", "linus");
    mkdirSync(join(skill, "references"), { recursive: true });
    writeFileSync(
      join(skill, "role.json"),
      JSON.stringify({
        schema: "meerkat-role",
        id: "linus",
        agent: "Linus",
        native_agent: "linus",
        lanes: ["worker"],
        title: "Linus",
        summary: "Linus role.",
        shapes: ["work"],
        responsibilities: [],
        boundaries: [],
        self_check: "references/self-check.md",
        reviewer_handoff: null,
      }),
      "utf8",
    );
    writeFileSync(join(skill, "SKILL.md"), "---\nname: linus\n---\n\n# Linus\n", "utf8");
    writeFileSync(join(skill, "references", "self-check.md"), "# Linus self-check\n", "utf8");
  }

  /** A stub `taskctl` that records its argv and answers `{ok:true}`. */
  function recordCli(f) {
    const file = join(f.dir, "calls.jsonl");
    writeFileSync(
      join(f.dir, "cli.mjs"),
      [
        'import { appendFileSync } from "node:fs";',
        `appendFileSync(${JSON.stringify(file)}, JSON.stringify(process.argv.slice(2)) + "\\n");`,
        'process.stdout.write(JSON.stringify({ ok: true, data: {} }));',
      ].join("\n"),
    );
    return () =>
      existsSync(file)
        ? readFileSync(file, "utf8").trim().split("\n").filter(Boolean).map((line) => JSON.parse(line))
        : [];
  }

  /**
   * A kind pool whose session starts with no native id (as a fresh Claude
   * conversation does) and whose turn waits for the test to release it.
   */
  function fakePool(behavior) {
    const opened = [];
    const pool = {
      opened,
      openSession({ cwd, sessionId, role }) {
        const handle = {
          cwd,
          role,
          sessionId: sessionId ?? null,
          pid: process.pid,
          closed: false,
          async interrupt() {
            this.release?.();
          },
          async send() {
            return (await behavior({ handle: this })) ?? { ok: true, result: "ok" };
          },
          async close() {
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
    return pool;
  }

  const card = (f, ref) => ({
    card: ref,
    role: "worker",
    agent: "Linus",
    project: "P",
    target_dir: f.app,
    handoff: `work ${ref}`,
  });

  it("writes model, usage_session and runtime_version at init, before the turn ends", async (t) => {
    const f = fixture(t);
    installRole(f.dir);
    const calls = recordCli(f);
    let releaseTurn;
    const held = new Promise((resolveHold) => {
      releaseTurn = resolveHold;
    });
    let reachedInit;
    const atInit = new Promise((resolveInit) => {
      reachedInit = resolveInit;
    });
    const fake = fakePool(async ({ handle }) => {
      // A fresh Claude conversation: the id, model and build arrive on `init`,
      // after the row was registered, and the turn keeps running after it.
      handle.sessionId = "sid-early";
      fake.onEvent?.({
        type: "init",
        sessionId: "sid-early",
        model: "deepseek-flash",
        runtimeVersion: "2.1.292",
      });
      reachedInit();
      await held;
      return { ok: true };
    });
    const pool = createSessionPool({ opts: optsFor(f), kindPool: fake });
    t.after(() => pool.stop());
    await pool.start();
    enqueueCard(join(f.dir), card(f, "T-1"));
    const ticking = pool.tick();
    await atInit;

    const written = calls();
    assert.equal(
      written.some((argv) => argv.includes("close")),
      false,
      "the turn has not ended, so the row must already be complete",
    );
    const sets = written.filter((argv) => argv.includes("session") && argv.includes("set"));
    const annotation = sets[sets.length - 1];
    const value = (flag) => annotation[annotation.indexOf(flag) + 1];
    assert.equal(value("--usage-session"), "sid-early");
    assert.equal(value("--model"), "deepseek-flash");
    assert.equal(value("--runtime-version"), "2.1.292");

    releaseTurn();
    await ticking;
    await pool.stop();
  });

  it("starts a new native conversation without the previous conversation's counters", async (t) => {
    const f = fixture(t);
    installRole(f.dir);
    const calls = recordCli(f);
    const fake = fakePool(async ({ handle }) => {
      handle.sessionId = "sid-a";
      fake.onEvent?.({ type: "init", sessionId: "sid-a", model: "deepseek-flash", runtimeVersion: "2.1.292" });
      fake.onEvent?.({
        type: "usage",
        sessionId: "sid-a",
        models: ["deepseek-flash"],
        tokens: { input: 100, output: 50, cacheRead: 10, cacheWrite: 0 },
        costUsd: 0.2,
        cumulative: true,
        tokenSource: "runtime-report",
        runtimeVersion: "2.1.292",
      });
      // The runtime switches to a new conversation inside the same lane. Its
      // counters start over; the board's change of `usage_session` is what
      // makes the recorded conversation-scoped values disappear.
      handle.sessionId = "sid-b";
      fake.onEvent?.({ type: "init", sessionId: "sid-b", model: "deepseek-flash", runtimeVersion: "2.1.292" });
      return { ok: true };
    });
    const pool = createSessionPool({ opts: optsFor(f), kindPool: fake });
    t.after(() => pool.stop());
    await pool.start();
    enqueueCard(join(f.dir), card(f, "T-1"));
    await pool.tick();

    const sets = calls().filter((argv) => argv.includes("session") && argv.includes("set"));
    const switched = sets[sets.length - 1];
    const value = (flag) => switched[switched.indexOf(flag) + 1];
    assert.equal(value("--usage-session"), "sid-b", "the switch is on the board");
    assert.equal(switched.includes("--tokens-input"), false, "the old conversation's counters are not rewritten");
    assert.equal(switched.includes("--tokens-output"), false);
    assert.equal(switched.includes("--cost-usd"), false);

    const close = calls().find(
      (argv) => argv.includes("session") && argv.includes("close") && argv.includes("worker"),
    );
    assert.ok(close, `the turn closes its row; calls: ${JSON.stringify(calls())}`);
    assert.equal(close[close.indexOf("--usage-session") + 1], "sid-b");
    assert.equal(close.includes("--tokens-input"), false, "the new conversation did not inherit the old reading");
    assert.equal(close.includes("--cost-usd"), false);

    const [record] = Object.values(pool.status().projects);
    assert.equal(record.telemetry.usageSession, "sid-b");
    assert.equal(record.telemetry.tokensInput, null, "the accumulator restarted with the conversation");
    await pool.stop();
  });
});

/**
 * TP-0500 — the drawer's workspace line: the lane branch comes from the queue
 * row's workspace (the loop's own record), never from the board's opinion of
 * the host. A card that runs in the shared tree has no workspace, so its row
 * carries no branch and the drawer draws no workspace.
 */
describe("board session row — the workspace branch (TP-0500)", () => {
  function fixture(t) {
    const dir = mkdtempSync(join(tmpdir(), "tp-board-workspace-"));
    t.after(() => rmSyncSafe(dir));
    const app = join(dir, "app");
    mkdirSync(app, { recursive: true });
    return { dir, app };
  }

  function optsFor(f) {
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
      cpuSampler: { sample: () => 10 },
    };
  }

  function installRole(dir) {
    const skill = join(dir, ".claude", "skills", "linus");
    mkdirSync(join(skill, "references"), { recursive: true });
    writeFileSync(
      join(skill, "role.json"),
      JSON.stringify({
        schema: "meerkat-role",
        id: "linus",
        agent: "Linus",
        native_agent: "linus",
        lanes: ["worker"],
        title: "Linus",
        summary: "Linus role.",
        shapes: ["work"],
        responsibilities: [],
        boundaries: [],
        self_check: "references/self-check.md",
        reviewer_handoff: null,
      }),
      "utf8",
    );
    writeFileSync(join(skill, "SKILL.md"), "---\nname: linus\n---\n\n# Linus\n", "utf8");
    writeFileSync(join(skill, "references", "self-check.md"), "# Linus self-check\n", "utf8");
  }

  function recordCli(f) {
    const file = join(f.dir, "calls.jsonl");
    writeFileSync(
      join(f.dir, "cli.mjs"),
      [
        'import { appendFileSync } from "node:fs";',
        `appendFileSync(${JSON.stringify(file)}, JSON.stringify(process.argv.slice(2)) + "\\n");`,
        'process.stdout.write(JSON.stringify({ ok: true, data: {} }));',
      ].join("\n"),
    );
    return () =>
      existsSync(file)
        ? readFileSync(file, "utf8").trim().split("\n").filter(Boolean).map((line) => JSON.parse(line))
        : [];
  }

  function fakePool() {
    const opened = [];
    const pool = {
      opened,
      openSession({ cwd, sessionId, role }) {
        const handle = {
          cwd,
          role,
          sessionId: sessionId ?? null,
          pid: process.pid,
          closed: false,
          async interrupt() {},
          async send() {
            return { ok: true };
          },
          async close() {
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
    return pool;
  }

  /** The `--meta k=v` pairs of one argv as an object. */
  function metaOf(argv) {
    const meta = {};
    for (let i = 0; i < argv.length - 1; i += 1) {
      if (argv[i] !== "--meta") continue;
      const value = String(argv[i + 1]);
      const equals = value.indexOf("=");
      meta[value.slice(0, equals)] = value.slice(equals + 1);
    }
    return meta;
  }

  it("writes the lane branch the queue row's workspace carries, and none without a workspace", async (t) => {
    const f = fixture(t);
    installRole(f.dir);
    const calls = recordCli(f);
    const pool = createSessionPool({ opts: optsFor(f), kindPool: fakePool() });
    t.after(() => pool.stop());
    await pool.start();
    const row = (ref) => ({
      card: ref,
      role: "worker",
      agent: "Linus",
      project: "P",
      target_dir: f.app,
      handoff: `work ${ref}`,
    });
    enqueueCard(join(f.dir), {
      ...row("T-1"),
      workspace: { identifier: "T-1", round: 1, path: f.app, branch: "lane/T-1" },
    });
    enqueueCard(join(f.dir), row("T-2"));
    await pool.tick();

    const sets = calls().filter((argv) => argv.includes("session") && argv.includes("set"));
    const setOf = (ref) => {
      const argv = sets.find((candidate) => {
        const at = candidate.indexOf("session");
        return at >= 0 && candidate[at + 1] === "set" && candidate[at + 2] === ref;
      });
      assert.ok(argv, `no session set for ${ref}`);
      return metaOf(argv);
    };
    assert.equal(setOf("T-1").branch, "lane/T-1", "the workspace's lane branch reaches the board row");
    assert.equal(setOf("T-1").cwd, f.app, "the row names the directory it runs in");
    assert.equal(setOf("T-2").branch, undefined, "a card in the shared tree records no branch");
    await pool.stop();
  });

  it("forwards --requested-model, --routing-rule-id and --routing-reason on register (ADR 0055)", () => {
    const { run, calls } = recorder();
    const board = createBoardSession({ opts: { state }, run });
    const res = board.register({
      card: "TP-749",
      seg: "worker",
      owner: "Linus",
      ownerKind: "codex",
      requestedModel: "o3",
      routingRuleId: "r-arch",
      routingReason: "Matched SQLite locking rule",
    });
    assert.equal(res.ok, true);
    const args = calls[0].args;
    assert.equal(args[args.indexOf("--requested-model") + 1], "o3");
    assert.equal(args[args.indexOf("--routing-rule-id") + 1], "r-arch");
    assert.equal(args[args.indexOf("--routing-reason") + 1], "Matched SQLite locking rule");
  });
});
