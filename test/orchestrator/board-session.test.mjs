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
import { join, resolve } from "node:path";
import { describe, it } from "node:test";

import {
  BOARD_SESSION_META_KIND,
  createBoardSession,
} from "../../src/orchestrator/board-session.mjs";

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
      telemetry: { model: "claude-opus-5-5", skills: [{ name: "meerkat", sources: ["skill-tool"] }] },
    });
    const joined = calls[0].args.join(" ");
    assert.match(joined, /--model claude-opus-5-5/);
    assert.match(joined, /--skills \[\{"name":"meerkat","sources":\["skill-tool"\]\}\]/);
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
});
