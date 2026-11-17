/**
 * `readBoard` — the one board read behind the deterministic passes.
 *
 * It is a small contract on purpose: one `issue list` for the whole board, a
 * `truncated` flag so a caller never mistakes a capped read for a complete one,
 * and the failure message on the result rather than only in the caller's log.
 * The console and the doctor build on it, so the shape is asserted here.
 *
 * The board is a sentinel CLI: no database, and every assertion is about the
 * call the loop makes and what it hands back.
 *
 * Run with: node --test
 */

import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, it } from "node:test";

import {
  boardRefusal,
  collectLocalBoardRefs,
  readBoard,
  readBoardCounts,
  readBoardRefs,
  readHandoffTriage,
  readOpenQuestions,
  readUnownedTodos,
} from "../../src/orchestrator/board.mjs";
import { taskToWire } from "../../src/foundation/wire.mjs";

const dirs = [];
function tempDir() {
  const dir = mkdtempSync(join(tmpdir(), "tp-board-read-"));
  dirs.push(dir);
  return dir;
}
after(() => {
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
});

const noopLog = () => {};

/**
 * A stand-in `taskctl` that records what it was called with and answers the
 * read with `tasks` (or with a failure envelope).
 */
function sentinel(dir, { tasks = [], total, activeTotal, counts, fail = false } = {}) {
  const record = join(dir, "record.json");
  const script = join(dir, "sentinel-cli.mjs");
  const data = {
    tasks,
    ...(total === undefined ? {} : { total }),
    ...(activeTotal === undefined ? {} : { active_total: activeTotal }),
    ...(counts === undefined ? {} : { counts }),
  };
  const answer = fail
    ? 'process.stdout.write(JSON.stringify({ ok: false, error: { message: "board down" } }));'
    : `process.stdout.write(JSON.stringify({ ok: true, data: ${JSON.stringify(data)} }));`;
  writeFileSync(
    script,
    [
      'import { writeFileSync } from "node:fs";',
      `writeFileSync(${JSON.stringify(record)}, JSON.stringify({`,
      "  argv: process.argv.slice(2),",
      "  noAutostart: process.env.TASKD_NO_AUTOSTART ?? null,",
      "  token: process.env.TASKD_TOKEN ?? null,",
      "}));",
      answer,
    ].join("\n"),
  );
  return { script, record };
}

function optsFor(script, overrides = {}) {
  return {
    cli: script,
    actorKind: "claude",
    agents: ["alice"],
    boardLimit: 50,
    envFile: null,
    url: null,
    token: null,
    ...overrides,
  };
}

describe("loop/readBoard — one read, and the shape callers rely on", () => {
  it("returns the tasks and reads the active scope in one call", () => {
    const dir = tempDir();
    const { script, record } = sentinel(dir, {
      tasks: [
        { identifier: "T-1", status: "in_progress" },
        { identifier: "T-2", status: "in_review" },
      ],
      total: 2,
      activeTotal: 2,
    });

    const result = readBoard(optsFor(script), noopLog);

    assert.equal(result.ok, true);
    assert.deepEqual(
      result.data.tasks.map((task) => task.identifier),
      ["T-1", "T-2"],
    );
    assert.equal(result.truncated, false);
    const calls = JSON.parse(readFileSync(record, "utf8")).argv;
    assert.deepEqual(
      calls.slice(calls.indexOf("issue")),
      ["issue", "list", "--active", "--limit", "50"],
      "one read, the non-terminal scope: no judgement below it can speak about a terminal card",
    );
  });

  it("does not call a full page truncated when the board's own total says otherwise", () => {
    const dir = tempDir();
    const { script } = sentinel(dir, {
      tasks: [
        { identifier: "T-1", status: "todo" },
        { identifier: "T-2", status: "todo" },
      ],
      total: 2,
      activeTotal: 2,
    });

    const result = readBoard(optsFor(script, { boardLimit: 2 }), noopLog);

    assert.equal(result.ok, true);
    assert.equal(result.truncated, false, "a page that exactly fills the cap is the whole scope");
  });

  it("marks the read truncated only when the scope has more cards than the page", () => {
    const dir = tempDir();
    const { script } = sentinel(dir, {
      tasks: [
        { identifier: "T-1", status: "todo" },
        { identifier: "T-2", status: "todo" },
      ],
      total: 3,
      activeTotal: 3,
    });

    const result = readBoard(optsFor(script, { boardLimit: 2 }), noopLog);

    assert.equal(result.ok, true);
    assert.equal(result.truncated, true);
    assert.equal(result.total, 3, "the exact scoped total rides on the result");
  });

  it("carries the failure message on the result, not only into the log", () => {
    const dir = tempDir();
    const { script } = sentinel(dir, { fail: true });

    const result = readBoard(optsFor(script), noopLog);

    assert.equal(result.ok, false);
    assert.equal(result.error, "board down");
  });

  it("reads a board payload larger than spawnSync's default 1 MiB buffer", () => {
    const dir = tempDir();
    const script = join(dir, "big-board-cli.mjs");
    // A live board is already past this bound: 500 cards of metadata. Without an
    // explicit maxBuffer, spawnSync kills the child with ENOBUFS and truncates.
    writeFileSync(
      script,
      [
        'const pad = "x".repeat(1024 * 1024 + 64 * 1024);',
        'process.stdout.write(JSON.stringify({ ok: true, data: { tasks: [{ identifier: "T-1", status: "todo", meta: { pad } }] } }));',
      ].join("\n"),
    );

    const result = readBoard(optsFor(script), noopLog);

    assert.equal(result.ok, true);
    assert.deepEqual(
      result.data.tasks.map((task) => task.identifier),
      ["T-1"],
    );
  });

  it("bounds the output, carries the code and logs the failure at error level", () => {
    const dir = tempDir();
    const script = join(dir, "over-bound-cli.mjs");
    writeFileSync(
      script,
      'process.stdout.write(JSON.stringify({ ok: true, data: { tasks: [{ identifier: "T-1", pad: "x".repeat(4096) }] } }));\n',
    );
    const lines = [];

    const result = readBoard(optsFor(script, { cliMaxBuffer: 1024 }), (line, meta) => lines.push({ line, meta }));

    assert.equal(result.ok, false);
    assert.equal(result.code, "ENOBUFS", "the overflow is classifiable, not just a message");
    assert.equal(lines.length, 1);
    assert.equal(lines[0].meta.level, "error", "a failed board read must not hide at info");
    assert.match(lines[0].line, /patrol scan failed: .*ENOBUFS/);
  });

  it("lets the caller forbid autostart, without the token losing to it", () => {
    const dir = tempDir();
    const { script, record } = sentinel(dir, { tasks: [] });

    readBoard(
      optsFor(script, {
        token: "td_from_opts",
        cliEnv: { TASKD_NO_AUTOSTART: "1", TASKD_TOKEN: "from_cli_env" },
      }),
      noopLog,
    );

    const seen = JSON.parse(readFileSync(record, "utf8"));
    assert.equal(seen.noAutostart, "1", "the child must not be allowed to start a board");
    assert.equal(seen.token, "td_from_opts", "the real token still wins over the injected env");
  });
});

describe("boardRefusal — the code survives the seam", () => {
  it("keeps the board's code, details and hint beside the readable message", () => {
    assert.deepEqual(
      boardRefusal({
        ok: false,
        error: "PROJ-0001: 1 blocking",
        code: "ACCEPTANCE_INCOMPLETE",
        details: { blocking: [{ text: "b", status: "partial" }] },
        hint: { fix: "REJECT instead" },
      }),
      {
        ok: false,
        error: "PROJ-0001: 1 blocking",
        code: "ACCEPTANCE_INCOMPLETE",
        details: { blocking: [{ text: "b", status: "partial" }] },
        hint: { fix: "REJECT instead" },
      },
      "the executor classifies on `code`; a message alone is not enough",
    );
  });

  it("passes a success through untouched, and adds nothing to a bare failure", () => {
    assert.deepEqual(boardRefusal({ ok: true }), { ok: true });
    assert.deepEqual(boardRefusal({ ok: false, error: "exit 1" }), { ok: false, error: "exit 1" });
  });
});

describe("director lanes — read the wire projection the board actually sends", () => {
  it("reads `project_id`, not the absent `project`, on an unowned todo", () => {
    const dir = tempDir();
    // The wire projection is `taskToWire`'s: `project_id`, never `project`.
    // The question/route lanes used to read `task.project` and silently skip
    // every real row; this pins the real shape.
    const wire = taskToWire({
      id: "uuid-1",
      identifier: "T-1",
      projectId: "P",
      title: "unowned",
      status: "todo",
      kind: "task",
      priority: "P2",
      assigneeId: null,
      assigneeKind: null,
      createdAt: "2026-01-01T00:00:00Z",
      updatedAt: "2020-01-01T00:00:00Z",
      statusChangedAt: "2020-01-01T00:00:00Z",
      deliveryRound: 1,
      version: 1,
      meta: {},
    });
    assert.equal(wire.project_id, "P");
    assert.equal("project" in wire, false, "the wire row has no `project` field");

    const { script } = sentinel(dir, { tasks: [wire] });
    const result = readUnownedTodos(
      optsFor(script),
      noopLog,
      undefined,
      () => Date.parse("2026-01-02T00:00:00Z"),
    );

    assert.equal(result.ok, true);
    assert.equal(result.rows.length, 1, "a real wire row is routed, not skipped");
    assert.equal(result.rows[0].project, "P");
  });

  it("keeps a container out of the route and question lanes (ADR 0027)", () => {
    const dir = tempDir();
    const script = join(dir, "sentinel-status-cli.mjs");
    const card = (identifier, status, kind) =>
      taskToWire({
        id: identifier,
        identifier,
        projectId: "P",
        title: identifier,
        status,
        kind,
        priority: "P2",
        assigneeId: null,
        assigneeKind: null,
        createdAt: "2020-01-01T00:00:00Z",
        updatedAt: "2020-01-01T00:00:00Z",
        statusChangedAt: "2020-01-01T00:00:00Z",
        deliveryRound: 1,
        version: 1,
        meta: {},
      });
    const cards = [
      card("T-ROUTE", "todo", "task"),
      card("E-ROUTE", "todo", "evolution"),
      card("T-ASK", "in_progress", "task"),
      card("E-ASK", "in_progress", "evolution"),
    ];
    writeFileSync(
      script,
      [
        'const argv = process.argv.slice(2);',
        `const cards = ${JSON.stringify(cards)};`,
        'if (argv.includes("comment")) {',
        '  process.stdout.write(JSON.stringify({ ok: true, data: { comments: [{ id: "q1", kind: "question", body: "why?", created_at: "2020-06-01T00:00:00Z" }] } }));',
        "} else {",
        '  const at = argv.indexOf("--status");',
        "  const status = at === -1 ? null : argv[at + 1];",
        '  process.stdout.write(JSON.stringify({ ok: true, data: { tasks: cards.filter((row) => status === null || row.status === status) } }));',
        "}",
      ].join("\n"),
    );

    const routed = readUnownedTodos(
      optsFor(script),
      noopLog,
      undefined,
      () => Date.parse("2026-01-02T00:00:00Z"),
    );
    assert.deepEqual(routed.rows.map((row) => row.ref), ["T-ROUTE"], "the evolution is not routed");

    const questions = readOpenQuestions(optsFor(script), noopLog);
    assert.deepEqual(
      questions.rows.map((row) => row.ref),
      ["T-ASK"],
      "the question lane never scans a container's designed in_progress",
    );
  });

  it("reads the triage markers with the wire's numeric delivery round", () => {
    const dir = tempDir();
    const doneCard = (identifier, meta, extra = {}) => taskToWire({
      id: identifier,
      identifier,
      projectId: "P",
      title: identifier,
      status: "done",
      kind: "task",
      priority: "P2",
      assigneeId: "alice",
      assigneeKind: "agent",
      createdAt: "2026-01-01T00:00:00Z",
      updatedAt: "2026-01-01T00:00:00Z",
      statusChangedAt: "2026-01-01T00:00:00Z",
      deliveryRound: 2,
      version: 1,
      meta,
      ...extra,
    });
    const tasks = [
      doneCard("T-1", { stage_handoff: "required" }),
      doneCard("T-2", { stage_handoff: "required", handoff_consumed_round: "2" }),
      doneCard("T-3", { stage_handoff: "required", handoff_declined_round: 2 }),
      doneCard("T-4", { stage_handoff: "required", handoff_consumed_round: "1" }),
      doneCard("T-6", { stage_handoff: "required", handoff_consumed_round: "2 (T-1)" }),
      taskToWire({
        id: "T-5", identifier: "T-5", projectId: "P", title: "old", status: "done",
        kind: "task", priority: "P2", assigneeId: "alice", assigneeKind: "agent",
        createdAt: "2020-01-01T00:00:00Z", updatedAt: "2020-01-01T00:00:00Z",
        statusChangedAt: "2020-01-01T00:00:00Z", deliveryRound: 1, version: 1,
        meta: { stage_handoff: "required" },
      }),
    ];
    const { script } = sentinel(dir, { tasks });
    const result = readHandoffTriage(
      optsFor(script),
      noopLog,
      undefined,
      () => Date.parse("2026-01-02T00:00:00Z"),
    );

    assert.equal(result.ok, true);
    assert.deepEqual(result.rows.map((row) => row.ref), ["T-1", "T-4"]);
    assert.equal(result.rows[0].project_id, "P");
    assert.equal(result.rows[0].round, 2);
    assert.equal(result.truncated, false);
  });
});

describe("loop/readBoardCounts — the aggregate read behind the summary", () => {
  it("asks for the scoped aggregate and no page", () => {
    const dir = tempDir();
    const { script, record } = sentinel(dir, {
      tasks: [],
      total: 508,
      activeTotal: 3,
      counts: { canceled: 505, todo: 3 },
    });

    const result = readBoardCounts(optsFor(script), noopLog);

    assert.deepEqual(result, {
      ok: true,
      total: 508,
      active_total: 3,
      counts: { canceled: 505, todo: 3 },
      error: null,
    });
    const calls = JSON.parse(readFileSync(record, "utf8")).argv;
    assert.deepEqual(
      calls.slice(calls.indexOf("issue")),
      ["issue", "list", "--counts", "--limit", "0"],
      "the aggregate is opt-in and the read carries no rows",
    );
  });

  it("carries a failure so the caller can report it", () => {
    const dir = tempDir();
    const { script } = sentinel(dir, { fail: true });

    const result = readBoardCounts(optsFor(script), noopLog);

    assert.equal(result.ok, false);
    assert.equal(result.error, "board down");
    assert.deepEqual(result.counts, {});
  });
});

describe("loop/readBoardRefs — one batched read of locally named cards", () => {
  it("reads the named refs in a single call, deduped and sorted", () => {
    const dir = tempDir();
    const { script, record } = sentinel(dir, {
      tasks: [
        { identifier: "T-1", status: "done" },
        { identifier: "T-2", status: "canceled" },
      ],
      total: 2,
    });

    const result = readBoardRefs(optsFor(script), ["T-2", " T-1 ", "T-2", ""], noopLog);

    assert.equal(result.ok, true);
    assert.deepEqual(result.tasks.map((task) => task.identifier), ["T-1", "T-2"]);
    assert.equal(result.requested, 2);
    assert.equal(result.capped, false);
    const calls = JSON.parse(readFileSync(record, "utf8")).argv;
    assert.deepEqual(calls.slice(calls.indexOf("issue")), [
      "issue",
      "list",
      "--identifier", "T-1",
      "--identifier", "T-2",
      "--limit", "2",
    ]);
  });

  it("makes no board call when no local file names a card", () => {
    const dir = tempDir();
    const { script, record } = sentinel(dir, { tasks: [] });

    const result = readBoardRefs(optsFor(script), [], noopLog);

    assert.deepEqual(result, { ok: true, tasks: [], requested: 0, capped: false, error: null });
    assert.equal(existsSync(record), false, "nothing to ask, no call");
  });
});

describe("loop/collectLocalBoardRefs — the loop's own files name the cards", () => {
  it("collects the queue, ledger, deferrals, holds, registry and landing conflicts", () => {
    const dir = tempDir();
    const writeJson = (name, value) =>
      writeFileSync(join(dir, name), `${JSON.stringify(value)}\n`);
    writeJson("cards.queue.json", {
      version: 1,
      cards: [
        { card: "T-Q", status: "pending" },
        { card: "T-OPEN", status: "processing" },
        { card: "", status: "failed" },
      ],
    });
    writeJson("subagents.state.json", {
      version: 1,
      subagents: [{ card: "T-L", status: "failed" }],
    });
    writeJson("deferrals.json", {
      version: 1,
      cards: { "T-D": { identifier: "T-D", count: 3 } },
    });
    writeJson("landing-holds.json", {
      version: 1,
      cards: { "T-H": { identifier: "T-H", count: 3, kind: "dirty" } },
    });
    writeJson("workspaces.json", {
      version: 1,
      workspaces: [{ identifier: "T-W", round: 1, branch: "lane/T-W" }],
    });
    writeJson("workflow-ledger.json", {
      version: 1,
      seen: {
        "landing_conflict|land|T-C|r2": { first_seen: "2026-01-01T00:00:00Z" },
        "workflow_action_failed|land|T-X": { first_seen: "2026-01-01T00:00:00Z" },
      },
    });

    assert.deepEqual(collectLocalBoardRefs(dir, ["T-R", "T-Q"]), [
      "T-C",
      "T-D",
      "T-H",
      "T-L",
      "T-OPEN",
      "T-Q",
      "T-R",
      "T-W",
    ]);
  });
});
