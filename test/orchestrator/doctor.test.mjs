/**
 * `taskctl doctor` — the read-only daily inspection.
 *
 * The board is a sentinel CLI and the state directory is real files, so the test
 * asserts both the report and the promise behind it: every board call is a read,
 * and no file under the state directory changes.
 *
 * The two "stuck" judgements are not re-tested here — they belong to
 * `planPatrol` (`scheduling.mjs`) and to the workflow's `review_aging` rule.
 * What is asserted is that the doctor *uses* those rules, and reports the
 * threshold it used.
 *
 * Run with: node --test
 */

import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, it } from "node:test";

import {
  LOOP_DISPATCH_FAILED_MIN,
  LOOP_DISPATCH_ROWS_MIN,
  LOOP_LANDING_CONFLICT_MIN,
  LOOP_REVIEW_REOPEN_MIN,
  LOOP_REVIEW_ROUND_MIN,
  LOOP_REWORK_ROUND_MIN,
  LOOP_SUBAGENT_FAILED_MIN,
  LOG_TAIL_LINES,
  LOG_TAIL_BYTES,
  LOG_TAIL_LINE_CHARS,
  doctorReport,
  main,
} from "../../src/orchestrator/doctor.mjs";
import { probeSupervisor } from "../../src/orchestrator/status.mjs";
import { bumpsDeliveryRound } from "../../src/core/domain/status.mjs";
import { LONG_TURN_VISIBLE_MS } from "../../src/foundation/loop-state.mjs";
import { DEFAULT_REVIEW_REOPEN_MAX } from "../../src/core/domain/workflow.mjs";
import { parseArgs } from "../../src/orchestrator/options.mjs";

const dirs = [];
function tempDir() {
  const dir = mkdtempSync(join(tmpdir(), "tp-doctor-"));
  dirs.push(dir);
  return dir;
}
after(() => {
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
});

const NOW = Date.parse("2026-01-01T00:00:00.000Z");
const MIN = 60_000;
const at = (msAgo) => new Date(NOW - msAgo).toISOString();

/** Six cards: three in progress (stale / fresh / unreadable), two in review, one todo. */
const TASKS = [
  { identifier: "T-100", title: "Stale claim", status: "in_progress", heartbeat_at: at(31 * MIN) },
  { identifier: "T-101", title: "Healthy claim", status: "in_progress", heartbeat_at: at(5 * MIN) },
  { identifier: "T-102", title: "No heartbeat", status: "in_progress", heartbeat_at: null },
  { identifier: "T-103", title: "Just inside the window", status: "in_progress", heartbeat_at: at(29 * MIN) },
  { identifier: "T-200", title: "Waiting too long", status: "in_review", status_changed_at: at(90 * MIN) },
  { identifier: "T-201", title: "Just delivered", status: "in_review", status_changed_at: at(10 * MIN) },
  {
    identifier: "T-202",
    title: "Reviewer card",
    status: "in_review",
    status_changed_at: at(120 * MIN),
    review_of_id: "orig-200",
  },
  { identifier: "T-300", title: "Queued", status: "todo" },
];

/**
 * A sentinel board that answers the list filters the route answers:
 * `--active`, `--counts`, `--identifier`, `--status` and `--meta k=v`, with the
 * scoped `total` / `active_total` / `counts` beside the page. Every other
 * command gets an empty payload, which is what the doctor treats as "nothing".
 */
function sentinel(
  dir,
  { fail = false, failCounts = false, tasks = TASKS, reviews = {}, reports = {} } = {},
) {
  const record = join(dir, "calls.jsonl");
  const script = join(dir, "sentinel-cli.mjs");
  writeFileSync(
    script,
    [
      'import { appendFileSync } from "node:fs";',
      "if (process.env.TP_CALLS) appendFileSync(process.env.TP_CALLS, `${JSON.stringify(process.argv.slice(2))}\\n`);",
      "const argv = process.argv.slice(2);",
      `const tasks = ${JSON.stringify(tasks)};`,
      "const nonTerminal = (task) => !['done', 'canceled'].includes(String(task.status ?? ''));",
      "const flagsOf = (name) => { const out = []; for (let i = 0; i < argv.length; i += 1) { if (argv[i] === name && i + 1 < argv.length) out.push(argv[i + 1]); } return out; };",
      `const reviews = ${JSON.stringify(reviews)};`,
      `const reports = ${JSON.stringify(reports)};`,
      "const flagOf = (name) => { const at = argv.indexOf(name); return at === -1 ? null : argv[at + 1]; };",
      "let data = { tasks: [] };",
      "if (argv.includes('issue') && argv.includes('get')) {",
      "  const at = argv.indexOf('get');",
      "  const ref = argv[at + 1];",
      "  data = { task: tasks.find((task) => task.identifier === ref) ?? null, reports: reports[ref] ?? [] };",
      "} else if (argv.includes('issue') && argv.includes('list') && flagOf('--review-of') !== null) {",
      "  data = { tasks: reviews[flagOf('--review-of')] ?? [] };",
      "} else if (argv.includes('issue') && argv.includes('list')) {",
      "  let list = tasks;",
      "  const ids = flagsOf('--identifier');",
      "  if (ids.length > 0) list = list.filter((task) => ids.includes(task.identifier));",
      "  if (argv.includes('--active')) list = list.filter(nonTerminal);",
      "  const statuses = flagsOf('--status');",
      "  if (statuses.length > 0) list = list.filter((task) => statuses.includes(task.status));",
      "  for (const pair of flagsOf('--meta')) {",
      "    const [key, value] = String(pair).split('=');",
      "    list = list.filter((task) => String(task.meta?.[key] ?? '') === value);",
      "  }",
      "  const counts = {};",
      "  for (const task of list) counts[task.status] = (counts[task.status] ?? 0) + 1;",
      "  const limitAt = argv.indexOf('--limit');",
      "  const limit = limitAt === -1 ? list.length : Number(argv[limitAt + 1]);",
      "  data = { tasks: list.slice(0, limit), total: list.length, active_total: list.filter(nonTerminal).length };",
      "  if (argv.includes('--counts')) data.counts = counts;",
      "}",
      failCounts ? "if (argv.includes('--counts')) data = null;" : "",
      fail
        ? 'process.stdout.write(JSON.stringify({ ok: false, error: { message: "board down" } }));'
        : 'process.stdout.write(JSON.stringify(data === null ? { ok: false, error: { message: "counts down" } } : { ok: true, data }));',
    ].join("\n"),
  );
  return { script, record };
}

const noUnits = () => ({ status: 1, stdout: "", stderr: "", error: null });

/** A successful child-process result, in the shape every run seam uses. */
const ok = (stdout = "") => ({ status: 0, stdout, stderr: "" });

function deps(overrides = {}) {
  return {
    run: noUnits,
    isAlive: () => false,
    now: () => NOW,
    ...overrides,
  };
}

function optsFor(dir, script, extra = []) {
  return parseArgs(
    [
      "--state", join(dir, "state.json"),
      "--log", join(dir, "supervisor.log"),
      "--config", join(dir, "config.env"),
      "--cli", script,
      "--agent", "alice",
      "--actor-kind", "claude",
      "--home", dir,
      ...extra,
    ],
    { HOME: dir },
  );
}

function writeJson(file, value) {
  writeFileSync(file, `${JSON.stringify(value)}\n`);
}

function seedState(
  dir,
  { patrolAgeMs = 30 * MIN, cadenceMin = 15, cards, subagents } = {},
) {
  writeJson(join(dir, "cards.queue.json"), {
    version: 1,
    cards: cards ?? [{ status: "pending" }, { status: "processing" }],
  });
  writeJson(join(dir, "subagents.state.json"), {
    version: 1,
    subagents: subagents ?? [{ status: "running" }, { status: "completed" }],
  });
  writeJson(join(dir, "loop-patrol-last-ok.json"), {
    mechanism: "sla",
    last_ok: at(patrolAgeMs),
    cadence_period_min: cadenceMin,
  });
}

function writeLog(dir, count) {
  const lines = Array.from({ length: count }, (_, index) => `line ${index + 1}`);
  writeFileSync(join(dir, "supervisor.log"), `${lines.join("\n")}\n`);
  return lines;
}

describe("taskctl doctor — the report", () => {
  it("reports an accepted producer whose required handoff was never consumed", () => {
    const dir = tempDir();
    const tasks = [
      {
        identifier: "T-400",
        title: "Design",
        status: "done",
        status_changed_at: at(30 * MIN),
        delivery_round: 2,
        meta: { stage_handoff: "required" },
      },
      {
        identifier: "T-401",
        title: "Fresh",
        status: "done",
        status_changed_at: at(1 * MIN),
        delivery_round: 1,
        meta: { stage_handoff: "required" },
      },
      {
        identifier: "T-402",
        title: "Consumed",
        status: "done",
        status_changed_at: at(30 * MIN),
        delivery_round: 1,
        meta: { stage_handoff: "required", handoff_consumed_round: "1" },
      },
      {
        identifier: "T-403",
        title: "Consumed, refs recorded in the value",
        status: "done",
        status_changed_at: at(30 * MIN),
        delivery_round: 1,
        meta: { stage_handoff: "required", handoff_consumed_round: "1 (T-999)" },
      },
    ];
    const { script } = sentinel(dir, { tasks });
    seedState(dir, { cards: [] });

    const report = doctorReport(optsFor(dir, script), { HOME: dir }, deps());

    assert.deepEqual(report.handoff_unconsumed.map((entry) => entry.ref), ["T-400"]);
    assert.ok(
      report.attention_reasons.some((reason) => /handoff_unconsumed: 1/.test(reason)),
      "the unconsumed handoff is an attention reason",
    );
  });

  it("suppresses the finding while a triage row is still open", () => {
    const dir = tempDir();
    const { script } = sentinel(dir, {
      tasks: [{
        identifier: "T-400",
        title: "Design",
        status: "done",
        status_changed_at: at(30 * MIN),
        delivery_round: 2,
        meta: { stage_handoff: "required" },
      }],
    });
    seedState(dir, {
      cards: [{ status: "pending", queue_kind: "question", triage: true, card: "T-400" }],
    });

    const report = doctorReport(optsFor(dir, script), { HOME: dir }, deps());
    assert.deepEqual(report.handoff_unconsumed, []);
  });

  it("counts an interrupted row as its own terminal state (TP-0125)", () => {
    const dir = tempDir();
    const { script } = sentinel(dir);
    seedState(dir, {
      cards: [{ status: "pending" }, { status: "processing" }, { status: "interrupted" }],
    });
    const report = doctorReport(optsFor(dir, script), { HOME: dir }, deps());
    assert.equal(report.queue.interrupted, 1);
    assert.equal(report.queue.depth, 2, "an interrupted row is history, not queue depth");
  });

  it("covers every surface in one pass", () => {
    const dir = tempDir();
    const { script } = sentinel(dir);
    seedState(dir);
    writeLog(dir, 50);

    // The scan set is discovery, never `--agent` (which names the units): two role
    // skills on this home stand in for the team.
    for (const [skill, agent] of [["jobs", "alice"], ["linus", "bob"]]) {
      const roleDir = join(dir, ".claude", "skills", skill);
      mkdirSync(roleDir, { recursive: true });
      writeFileSync(join(roleDir, "SKILL.md"), `---\nname: ${skill}\n---\n`);
      writeFileSync(
        join(roleDir, "role.json"),
        JSON.stringify({ schema: "meerkat-role", id: skill, agent, lanes: ["worker"] }),
      );
    }
    const report = doctorReport(optsFor(dir, script), { HOME: dir }, deps());

    assert.equal(report.read_only, true);
    assert.equal(report.supervisor.verdict, "absent");
    assert.deepEqual(report.agents, ["alice", "bob"]);

    assert.equal(report.compat, undefined, "the report carries no board-interface verdict");

    assert.equal(report.patrol.age_ms, 30 * MIN);
    assert.equal(report.patrol.cadence_min, 15);
    assert.equal(report.patrol.overdue, false, "30m is inside 3 × 15m");

    assert.equal(report.board.total, TASKS.length);
    assert.equal(report.board.truncated, false);
    assert.equal(report.board.counts.in_progress, 4);
    assert.equal(report.board.counts.in_review, 3);

    assert.equal(report.log.source, "live");
    assert.equal(report.log.lines.length, LOG_TAIL_LINES);
    assert.equal(report.log.lines.at(-1), "line 50");
    assert.equal(report.log.truncated, true);

    assert.equal(report.queue.depth, 2);
    assert.equal(report.queue.pending, 1);
    assert.equal(report.queue.processing, 1);
    assert.equal(report.queue.failed, 0);

    assert.equal(report.subagents.live, 1);
    assert.equal(report.subagents.total, 2);
    assert.deepEqual(report.subagents.by_status, { running: 1, completed: 1 });

    assert.deepEqual(
      report.stuck_cards.in_progress.map((card) => card.ref),
      ["T-100", "T-102"],
      "29 minutes is inside the patrol window, and the unreadable heartbeat is reported, not dropped",
    );
    assert.equal(report.stuck_cards.in_progress[0].threshold_ms, 30 * MIN);
    assert.equal(report.stuck_cards.in_progress[1].reason, "heartbeat-unreadable");
    assert.equal(report.stuck_cards.in_progress[1].detail, "missing");

    assert.deepEqual(
      report.waiting.in_review.map((card) => [card.ref, card.review]),
      [["T-202", true], ["T-200", false], ["T-201", false]],
      "a review card is labelled, not judged — the workflow pass owns review aging",
    );
    assert.equal(report.waiting.in_review[0].age_ms, 120 * MIN);
    assert.equal("aging" in report.waiting.in_review[0], false);
    assert.equal(report.waiting.total, 3);
    assert.equal(report.stuck_cards.total, 2, "only the patrol's heartbeat judgement is 'stuck'");
    assert.deepEqual(report.looping, {
      rework_rounds: [],
      review_reopens: [],
      dispatch_retries: [],
      subagent_failures: [],
      deferrals: [],
      held: [],
      awaiting: [],
      question_lane: [],
      unowned: [],
      orphaned: [],
      landing_conflicts: [],
      total: 0,
    }, "the looping section is always present, and empty when nothing is circling");

    assert.deepEqual(report.errors, []);
    assert.deepEqual(report.skipped, []);
    assert.equal(report.ok, true);
    assert.equal(report.attention, true);
    assert.ok(report.attention_reasons.includes("stuck_cards: 2"));
  });

  // TP-0146 P1.3: the settled ladder is visible per card, a failing workflow
  // action is a standing alarm with no card of its own, a claim refusal is not
  // a deferral streak, and a hold that did not write `meta.loop_hold_code` is
  // still a blocked card.
  it("reports the settled ladder, failing workflow actions and claim refusals", () => {
    const dir = tempDir();
    const tasks = [
      { identifier: "T-10", title: "Done", status: "done" },
      { identifier: "T-11", title: "Delivered", status: "in_review" },
      { identifier: "T-12", title: "Running", status: "in_progress" },
      { identifier: "T-13", title: "Failed", status: "in_progress" },
      {
        identifier: "T-15",
        title: "Held without the marker",
        status: "blocked",
        status_changed_at: at(30 * MIN),
      },
    ];
    const { script } = sentinel(dir, { tasks });
    writeJson(join(dir, "cards.queue.json"), {
      version: 1,
      cards: [
        { card: "T-10", status: "pending", enqueuedAt: at(1 * MIN) },
        { card: "T-11", status: "done", enqueuedAt: at(1 * MIN) },
        { card: "T-12", status: "processing", enqueuedAt: at(1 * MIN) },
        { card: "T-13", status: "failed", enqueuedAt: at(1 * MIN) },
      ],
    });
    writeJson(join(dir, "subagents.state.json"), { version: 1, subagents: [] });
    writeJson(join(dir, "workflow-ledger.json"), {
      version: 1,
      seen: {
        "workflow_action_failed|create_review|T-1|board refused": {
          first_seen: at(120 * MIN),
          last_seen: at(2 * MIN),
          count: 4,
        },
        "workflow_action_failed_escalated|create_review|T-1|b1": {
          first_seen: at(120 * MIN),
          last_seen: at(2 * MIN),
        },
        "sla|T-9|review_aging": { first_seen: at(5 * MIN), last_seen: at(5 * MIN) },
      },
    });
    writeJson(join(dir, "deferrals.json"), {
      version: 1,
      cards: {
        "T-20": {
          identifier: "T-20",
          round: 1,
          count: 0,
          code: null,
          first_at: at(10 * MIN),
          last_at: at(2 * MIN),
          retry_at: null,
          alerted_code: null,
          alerted_at: null,
          claim_refusals: 2,
          claim_last_at: at(2 * MIN),
          claim_last_reason: "VERSION_CONFLICT",
        },
      },
    });

    const report = doctorReport(optsFor(dir, script), { HOME: dir }, deps());

    assert.deepEqual(report.cycles, {
      terminal: 1,
      settled: 1,
      needs_human: 1,
      in_flight: 1,
      by_ref: {
        "T-10": { level: "terminal", reason: "card_terminal" },
        "T-11": { level: "settled", reason: "row_done" },
        "T-12": { level: "in_flight", reason: "queued" },
        "T-13": { level: "needs_human", reason: "row_failed" },
      },
    });
    assert.ok(report.attention_reasons.includes("cycles: 1 need a human"));

    assert.deepEqual(report.workflow_actions, [
      {
        key: "workflow_action_failed|create_review|T-1|board refused",
        first_seen: at(120 * MIN),
        count: 4,
      },
    ], "the escalated sibling key is not counted as a second failure");

    assert.deepEqual(report.claim_refusals, [
      { ref: "T-20", count: 2, last_at: at(2 * MIN), last_reason: "VERSION_CONFLICT" },
    ]);

    assert.deepEqual(report.blocked_cards.map((card) => card.ref), ["T-15"]);
    assert.ok(report.attention_reasons.includes("blocked_cards: 1"));
  });

  it("does not call an epic container a stuck card", () => {
    const dir = tempDir();
    const { script } = sentinel(dir, {
      tasks: [
        { identifier: "E-1", title: "Container", kind: "epic", status: "in_progress", heartbeat_at: null },
        { identifier: "T-1", title: "Work", kind: "task", status: "in_progress", heartbeat_at: null },
      ],
    });
    seedState(dir);

    const report = doctorReport(optsFor(dir, script), { HOME: dir }, deps());

    assert.deepEqual(
      report.stuck_cards.in_progress.map((card) => card.ref),
      ["T-1"],
      "an epic's in_progress is the board's design, not a stale claim",
    );
    assert.equal(report.stuck_cards.total, 1);
  });

  it("reports a stale claim whose handoff rows are all terminal", () => {
    const dir = tempDir();
    const { script } = sentinel(dir, {
      tasks: [
        { identifier: "T-1", title: "Dead dispatch", status: "in_progress", heartbeat_at: at(600 * MIN) },
        { identifier: "T-2", title: "No row at all", status: "in_progress", heartbeat_at: null },
      ],
    });
    seedState(dir, {
      cards: [
        {
          card: "T-1",
          queue_kind: "handoff",
          status: "failed",
          attempts: 3,
          recoveries: 2,
          retry_at: null,
          lastError: "session is closed",
          failure_reason: "session_died",
        },
      ],
    });

    const report = doctorReport(optsFor(dir, script), { HOME: dir }, deps());

    assert.deepEqual(
      report.undispatched_claims.cards.map((card) => card.ref),
      ["T-1", "T-2"],
      "a stale claim with no pending/processing handoff row has no dispatcher left",
    );
    const terminal = report.undispatched_claims.cards.find((card) => card.ref === "T-1");
    assert.deepEqual(terminal.queue_row, {
      status: "failed",
      attempts: 3,
      recoveries: 2,
      retry_at: null,
      last_error: "session is closed",
      failure_reason: "session_died",
    });
    assert.equal(
      report.undispatched_claims.cards.find((card) => card.ref === "T-2").queue_row,
      null,
      "a card with no queue row at all is still reported",
    );
    assert.equal(report.stuck_cards.total, 2, "the stuck judgement itself is unchanged");
    assert.ok(report.attention_reasons.includes("undispatched_claims: 2"));
  });

  it("shows both the attempt and recovery counters on an undispatched row", async () => {
    const dir = tempDir();
    const { script } = sentinel(dir, {
      tasks: [
        {
          identifier: "T-1",
          title: "Clean exit loop",
          status: "in_progress",
          heartbeat_at: at(600 * MIN),
        },
      ],
    });
    seedState(dir, {
      cards: [
        {
          card: "T-1",
          queue_kind: "handoff",
          status: "failed",
          attempts: 0,
          recoveries: 3,
          retry_at: null,
          lastError: "claude exited (code=0, signal=null)",
        },
      ],
    });

    let out = "";
    const exit = await main(
      [
        "--state", join(dir, "state.json"),
        "--log", join(dir, "supervisor.log"),
        "--config", join(dir, "config.env"),
        "--cli", script,
        "--agent", "alice",
        "--actor-kind", "claude",
        "--home", dir,
      ],
      { HOME: dir },
      deps(),
      { out: (text) => (out += text) },
    );
    assert.equal(exit, 0);
    assert.match(
      out,
      /queue failed after 0 attempt\(s\), 3 recovery\(ies\)/,
      "an operator can tell a crash retry from a delivery retry",
    );
  });

  it("lists a turn running past the display threshold, and stops nothing", async () => {
    const dir = tempDir();
    const { script, record } = sentinel(dir, {
      tasks: [
        { identifier: "T-1", title: "Long turn", status: "in_progress", heartbeat_at: at(5 * MIN) },
        { identifier: "T-2", title: "Short turn", status: "in_progress", heartbeat_at: at(5 * MIN) },
      ],
    });
    seedState(dir, {
      cards: [
        {
          id: "T-1-worker",
          card: "T-1",
          worker_key: "alice:T-1:1",
          queue_kind: "handoff",
          status: "processing",
          claimedAt: at(2 * 60 * MIN),
        },
        {
          id: "T-2-worker",
          card: "T-2",
          worker_key: "alice:T-2:1",
          queue_kind: "handoff",
          status: "processing",
          claimedAt: at(10 * MIN),
        },
      ],
    });
    const queueBefore = readFileSync(join(dir, "cards.queue.json"), "utf8");
    // The retired config key must not feed the threshold: it is a constant.
    writeFileSync(
      join(dir, "config.env"),
      "MEERKAT_TASKPANEL_SESSION_TURN_TIMEOUT=60\n",
    );
    const env = { HOME: dir, MEERKAT_TASKPANEL_SESSION_TURN_TIMEOUT: "60" };

    const previousCalls = process.env.TP_CALLS;
    process.env.TP_CALLS = record;
    let report;
    try {
      report = doctorReport(optsFor(dir, script), env, deps());
    } finally {
      if (previousCalls === undefined) delete process.env.TP_CALLS;
      else process.env.TP_CALLS = previousCalls;
    }

    assert.equal(report.long_turns.threshold_ms, LONG_TURN_VISIBLE_MS, "one exported constant");
    assert.deepEqual(
      report.long_turns.rows.map((row) => [
        row.ref,
        row.worker_key,
        row.turn_started_at,
        row.age_ms,
      ]),
      [["T-1", "alice:T-1:1", at(2 * 60 * MIN), 120 * MIN]],
      "the row names the card, its worker key, the turn's start and its age, oldest first",
    );
    assert.equal(report.long_turns.total, 1);
    assert.ok(report.attention_reasons.includes("long_turns: 1"));

    // Display only, pinned three ways: the queue file is untouched, no board
    // call moves a card, and no board call writes a heartbeat on the turn's
    // behalf. The doctor has no kill path at all.
    assert.equal(readFileSync(join(dir, "cards.queue.json"), "utf8"), queueBefore);
    const calls = readFileSync(record, "utf8")
      .split("\n")
      .filter((line) => line.trim() !== "")
      .map((line) => JSON.parse(line));
    assert.equal(
      calls.some((argv) => argv.includes("move")),
      false,
      "the doctor never moves a card",
    );
    assert.equal(
      calls.some((argv) => argv.includes("heartbeat")),
      false,
      "the doctor never sends a heartbeat for a turn",
    );

    let out = "";
    const exit = await main(
      [
        "--json",
        "--state", join(dir, "state.json"),
        "--log", join(dir, "supervisor.log"),
        "--config", join(dir, "config.env"),
        "--cli", script,
        "--agent", "alice",
        "--actor-kind", "claude",
        "--home", dir,
      ],
      env,
      deps(),
      { out: (text) => (out += text) },
    );
    assert.equal(exit, 0);
    const parsed = JSON.parse(out);
    assert.deepEqual(
      parsed.long_turns.rows.map((row) => [row.ref, row.worker_key]),
      [["T-1", "alice:T-1:1"]],
      "doctor --json carries the display-only long-turn row",
    );
  });

  it("does not report a stale claim that still has a dispatchable handoff row", () => {
    const dir = tempDir();
    const { script } = sentinel(dir, {
      tasks: [{ identifier: "T-1", title: "Still queued", status: "in_progress", heartbeat_at: at(600 * MIN) }],
    });
    seedState(dir, {
      cards: [{ card: "T-1", queue_kind: "handoff", status: "pending", attempts: 1 }],
    });

    const report = doctorReport(optsFor(dir, script), { HOME: dir }, deps());

    assert.equal(report.undispatched_claims.total, 0);
    assert.equal(report.stuck_cards.total, 1, "stale is still reported; only the dead-end is not");
  });

  it("calls out an acceptance the board refused: the marker says accepted, the card does not", () => {
    const dir = tempDir();
    const { script } = sentinel(dir, {
      tasks: [
        {
          identifier: "T-400",
          title: "Approved but unclosable",
          status: "in_review",
          delivery_round: 1,
          status_changed_at: at(90 * MIN),
          meta: { accepted_by: "loop-review", accepted_round: "1" },
        },
        {
          // A marker from an earlier round is history, not a blocked approval.
          identifier: "T-401",
          title: "Marker from round 1",
          status: "in_review",
          delivery_round: 2,
          status_changed_at: at(30 * MIN),
          meta: { accepted_by: "loop-review", accepted_round: "1" },
        },
        { identifier: "T-402", title: "Plain delivery", status: "in_review", meta: {} },
      ],
    });
    seedState(dir);

    const report = doctorReport(optsFor(dir, script), { HOME: dir }, deps());

    assert.deepEqual(
      report.blocked_acceptance.cards.map((card) => [card.ref, card.round, card.age_ms]),
      [["T-400", 1, 90 * MIN]],
      "only a marker for the card's current round is a blocked acceptance",
    );
    assert.equal(report.blocked_acceptance.total, 1);
    assert.ok(report.attention_reasons.includes("blocked_acceptance: 1"));
    assert.equal(report.stuck_cards.total, 0, "a stray marker is not a stale claim");
  });

  it("does not classify open task cards: the generic layer carries no unclassified probe", () => {
    const dir = tempDir();
    const { script } = sentinel(dir, {
      tasks: [
        { identifier: "T-500", title: "No marker", status: "todo", meta: { acceptance: ["a"] } },
        { identifier: "T-501", title: "Old hint", status: "todo", meta: { product_change: "none" } },
        {
          identifier: "T-502",
          title: "In progress",
          status: "in_progress",
          heartbeat_at: at(5 * MIN),
          meta: {},
        },
      ],
    });
    seedState(dir);

    const report = doctorReport(optsFor(dir, script), { HOME: dir }, deps());

    assert.equal(
      report.unclassified,
      undefined,
      "a card with no classification meta is no longer a doctor finding",
    );
    assert.equal(
      report.attention_reasons.some((reason) => reason.startsWith("unclassified")),
      false,
    );
    assert.equal(report.stuck_cards.total, 0);
  });

  it("names a done card whose delivery-round lane never landed, and only when git says it did not", () => {
    const dir = tempDir();
    const projectDir = tempDir();
    const { script } = sentinel(dir, {
      tasks: [
        { identifier: "T-500", title: "Landed long ago", status: "done", project_id: "proj" },
        {
          identifier: "T-501",
          title: "Old round worktree still out",
          status: "done",
          project_id: "proj",
          delivery_round: 2,
        },
        {
          identifier: "T-502",
          title: "Old round branch survived cleanup",
          status: "done",
          project_id: "proj",
          delivery_round: 2,
        },
        { identifier: "T-503", title: "Still being worked", status: "in_progress", project_id: "proj" },
        { identifier: "T-504", title: "Delivery round still out", status: "done", project_id: "proj" },
      ],
    });
    // The unlanded check reads only the terminal cards a local file names — the
    // board read is the active scope. The queue's own rows are that naming.
    seedState(dir, {
      cards: [
        { status: "pending" },
        { status: "done", card: "T-500" },
        { status: "done", card: "T-504" },
      ],
    });

    const opts = optsFor(dir, script);
    opts.projectsJson = join(dir, "projects.json");
    writeJson(opts.projectsJson, { projects: [{ project: "proj", local_path: projectDir }] });
    // T-501/T-502 were rejected once: only the round-1 record survives, and its
    // branch is still unmerged. The delivery round (2) has no record — it was
    // cleaned after landing.
    writeJson(join(dir, "workspaces.json"), {
      version: 1,
      workspaces: [
        {
          identifier: "T-501",
          round: 1,
          path: join(projectDir, ".worktrees", "T-501"),
          branch: "lane/T-501",
          project_dir: projectDir,
        },
        {
          identifier: "T-502",
          round: 1,
          path: join(projectDir, ".worktrees", "T-502"),
          branch: "lane/T-502",
          project_dir: projectDir,
        },
      ],
    });

    const report = doctorReport(opts, { HOME: dir }, deps({
      git: (cmd, argv) => {
        const key = argv.join(" ");
        if (key.includes("worktree list")) {
          return ok(
            [
              `worktree ${projectDir}`,
              "branch refs/heads/dev",
              "",
              `worktree ${projectDir}/.worktrees/T-500`,
              "branch refs/heads/lane/T-500",
              "",
              `worktree ${projectDir}/.worktrees/T-501`,
              "branch refs/heads/lane/T-501",
              "",
              `worktree ${projectDir}/.worktrees/T-504`,
              "branch refs/heads/lane/T-504",
              "",
            ].join("\n"),
          );
        }
        if (key.includes("branch --no-merged")) {
          return ok("  lane/T-501\n  lane/T-502\n  lane/T-504\n");
        }
        return ok("");
      },
    }));

    assert.deepEqual(
      report.unlanded.cards.map((card) => [card.ref, card.branch, card.path === null ? null : "worktree"]),
      [["T-504", "lane/T-504", "worktree"]],
      "T-500's lane is merged, T-501/T-502's unmerged branches belong to a rejected round, " +
        "and T-503 is not done at all",
    );
    assert.equal(report.unlanded.total, 1);
    assert.ok(report.attention_reasons.includes("unlanded: 1"));
    assert.deepEqual(report.errors, [], "a plain finding is not an error");
  });

  it("finds a never-registered lane by its slugged name", () => {
    const dir = tempDir();
    const projectDir = tempDir();
    const { script } = sentinel(dir, {
      tasks: [{ identifier: "T-505", title: "Fix the rail", status: "done", project_id: "proj" }],
    });
    // Never registered in `workspaces.json`, but the queue row names the card,
    // so the unlanded judge still finds its lane by the slugged branch.
    seedState(dir, { cards: [{ status: "done", card: "T-505" }] });
    const opts = optsFor(dir, script);
    opts.projectsJson = join(dir, "projects.json");
    writeJson(opts.projectsJson, { projects: [{ project: "proj", local_path: projectDir }] });

    const branch = "lane/T-505-fix-the-rail";
    const report = doctorReport(opts, { HOME: dir }, deps({
      git: (cmd, argv) => {
        const key = argv.join(" ");
        if (key.includes("worktree list")) {
          return ok(
            [
              `worktree ${projectDir}`,
              "branch refs/heads/dev",
              "",
              `worktree ${projectDir}/.worktrees/T-505-fix-the-rail`,
              `branch refs/heads/${branch}`,
              "",
            ].join("\n"),
          );
        }
        if (key.includes("branch --no-merged")) return ok(`  ${branch}\n`);
        return ok("");
      },
    }));

    assert.deepEqual(
      report.unlanded.cards.map((card) => [card.ref, card.branch, card.path === null ? null : "worktree"]),
      [["T-505", branch, "worktree"]],
    );
  });

  it("does not report an unmerged old round when the delivery round's record was cleaned", () => {
    const dir = tempDir();
    const projectDir = tempDir();
    const { script } = sentinel(dir, {
      tasks: [
        {
          identifier: "T-700",
          title: "Old round record only",
          status: "done",
          project_id: "proj",
          delivery_round: 2,
        },
        {
          identifier: "T-701",
          title: "Both rounds recorded",
          status: "done",
          project_id: "proj",
          delivery_round: 2,
        },
      ],
    });
    seedState(dir);

    const opts = optsFor(dir, script);
    opts.projectsJson = join(dir, "projects.json");
    writeJson(opts.projectsJson, { projects: [{ project: "proj", local_path: projectDir }] });
    writeJson(join(dir, "workspaces.json"), {
      version: 1,
      workspaces: [
        {
          identifier: "T-700",
          round: 1,
          path: join(projectDir, ".worktrees", "T-700"),
          branch: "lane/T-700",
          project_dir: projectDir,
        },
        {
          identifier: "T-701",
          round: 1,
          path: join(projectDir, ".worktrees", "T-701"),
          branch: "lane/T-701",
          project_dir: projectDir,
        },
        {
          identifier: "T-701",
          round: 2,
          path: join(projectDir, ".worktrees", "T-701-r2"),
          branch: "lane/T-701-r2",
          project_dir: projectDir,
        },
      ],
    });

    const report = doctorReport(opts, { HOME: dir }, deps({
      git: (cmd, argv) => {
        const key = argv.join(" ");
        if (key.includes("worktree list")) {
          return ok(
            [
              `worktree ${projectDir}`,
              "branch refs/heads/dev",
              "",
              `worktree ${projectDir}/.worktrees/T-700`,
              "branch refs/heads/lane/T-700",
              "",
              `worktree ${projectDir}/.worktrees/T-701`,
              "branch refs/heads/lane/T-701",
              "",
              `worktree ${projectDir}/.worktrees/T-701-r2`,
              "branch refs/heads/lane/T-701-r2",
              "",
            ].join("\n"),
          );
        }
        if (key.includes("branch --no-merged")) {
          return ok("  lane/T-700\n  lane/T-701\n");
        }
        return ok("");
      },
    }));

    assert.deepEqual(
      report.unlanded.cards.map((card) => [card.ref, card.branch]),
      [],
      "T-700's delivery-round record is gone (landed); T-701's round-2 lane is merged",
    );
    assert.equal(report.unlanded.total, 0);
    assert.equal(
      report.attention_reasons.some((reason) => reason.startsWith("unlanded")),
      false,
    );
  });

  it("treats a landed_sha that is an ancestor of HEAD as landed", () => {
    const dir = tempDir();
    const projectDir = tempDir();
    const { script } = sentinel(dir, {
      tasks: [
        {
          identifier: "T-710",
          title: "Landed by cherry-pick",
          status: "done",
          project_id: "proj",
          delivery_round: 1,
          meta: { landed_sha: "aaaa1111" },
        },
        {
          identifier: "T-711",
          title: "Recorded sha is not in HEAD",
          status: "done",
          project_id: "proj",
          delivery_round: 1,
          meta: { landed_sha: "bbbb2222" },
        },
      ],
    });
    // The unlanded check sees the terminal cards the loop's own queue names.
    seedState(dir, {
      cards: [
        { status: "done", card: "T-710" },
        { status: "done", card: "T-711" },
      ],
    });

    const opts = optsFor(dir, script);
    opts.projectsJson = join(dir, "projects.json");
    writeJson(opts.projectsJson, { projects: [{ project: "proj", local_path: projectDir }] });

    const report = doctorReport(opts, { HOME: dir }, deps({
      git: (cmd, argv) => {
        const key = argv.join(" ");
        if (key.includes("merge-base --is-ancestor")) {
          return argv.includes("aaaa1111") ? ok("") : { status: 1, stdout: "", stderr: "" };
        }
        if (key.includes("worktree list")) {
          return ok(
            [
              `worktree ${projectDir}`,
              "branch refs/heads/dev",
              "",
              `worktree ${projectDir}/.worktrees/T-710`,
              "branch refs/heads/lane/T-710",
              "",
              `worktree ${projectDir}/.worktrees/T-711`,
              "branch refs/heads/lane/T-711",
              "",
            ].join("\n"),
          );
        }
        if (key.includes("branch --no-merged")) {
          return ok("  lane/T-710\n  lane/T-711\n");
        }
        return ok("");
      },
    }));

    assert.deepEqual(
      report.unlanded.cards.map((card) => [card.ref, card.branch, card.path === null ? null : "worktree"]),
      [["T-711", "lane/T-711", "worktree"]],
      "T-710's landed_sha is in HEAD; T-711's is not, so its lane is still judged",
    );
  });

  it("judges landed work against the declared merge_ref, not the checkout's branch", () => {
    const dir = tempDir();
    const projectDir = tempDir();
    const { script } = sentinel(dir, {
      tasks: [
        {
          identifier: "T-712",
          title: "Lane still out",
          status: "done",
          project_id: "proj",
          delivery_round: 1,
        },
        {
          identifier: "T-713",
          title: "Landed into the integration branch",
          status: "done",
          project_id: "proj",
          delivery_round: 1,
          meta: { landed_sha: "cccc3333" },
        },
      ],
    });
    // The unlanded check sees the terminal cards the loop's own queue names.
    seedState(dir, {
      cards: [
        { status: "done", card: "T-712" },
        { status: "done", card: "T-713" },
      ],
    });

    const opts = optsFor(dir, script);
    opts.projectsJson = join(dir, "projects.json");
    writeJson(opts.projectsJson, {
      projects: [{ project: "proj", local_path: projectDir, merge_ref: "dev" }],
    });

    const seen = [];
    const report = doctorReport(opts, { HOME: dir }, deps({
      git: (cmd, argv) => {
        const key = argv.join(" ");
        seen.push(key);
        if (key.includes("merge-base --is-ancestor")) {
          // In dev, not in the checkout's feature branch.
          return argv.includes("dev") ? ok("") : { status: 1, stdout: "", stderr: "" };
        }
        if (key.includes("worktree list")) {
          return ok(
            [
              `worktree ${projectDir}`,
              "branch refs/heads/feature",
              "",
              `worktree ${projectDir}/.worktrees/T-712`,
              "branch refs/heads/lane/T-712",
              "",
            ].join("\n"),
          );
        }
        if (key.includes("branch --no-merged")) return ok("  lane/T-712\n");
        return ok("");
      },
    }));

    assert.ok(
      seen.some((line) => line.includes("branch --no-merged dev")),
      "the integration branch is the comparison, not HEAD",
    );
    assert.deepEqual(
      report.unlanded.cards.map((card) => [card.ref, card.branch]),
      [["T-712", "lane/T-712"]],
      "T-713's merge commit is in dev; T-712's lane is not",
    );
  });

  it("reports the delivery round when its own lane is still unmerged", () => {
    const dir = tempDir();
    const projectDir = tempDir();
    const { script } = sentinel(dir, {
      tasks: [
        {
          identifier: "T-720",
          title: "Third round still out",
          status: "done",
          project_id: "proj",
          delivery_round: 3,
        },
      ],
    });
    seedState(dir);

    const opts = optsFor(dir, script);
    opts.projectsJson = join(dir, "projects.json");
    writeJson(opts.projectsJson, { projects: [{ project: "proj", local_path: projectDir }] });
    writeJson(join(dir, "workspaces.json"), {
      version: 1,
      workspaces: [
        {
          identifier: "T-720",
          round: 2,
          path: join(projectDir, ".worktrees", "T-720-r2"),
          branch: "lane/T-720-r2",
          project_dir: projectDir,
        },
        {
          identifier: "T-720",
          round: 3,
          path: join(projectDir, ".worktrees", "T-720-r3"),
          branch: "lane/T-720-r3",
          project_dir: projectDir,
        },
      ],
    });

    const report = doctorReport(opts, { HOME: dir }, deps({
      git: (cmd, argv) => {
        const key = argv.join(" ");
        if (key.includes("worktree list")) {
          return ok(
            [
              `worktree ${projectDir}`,
              "branch refs/heads/dev",
              "",
              `worktree ${join(projectDir, ".worktrees", "T-720-r2")}`,
              "branch refs/heads/lane/T-720-r2",
              "",
              `worktree ${join(projectDir, ".worktrees", "T-720-r3")}`,
              "branch refs/heads/lane/T-720-r3",
              "",
            ].join("\n"),
          );
        }
        if (key.includes("branch --no-merged")) {
          return ok("  lane/T-720-r2\n  lane/T-720-r3\n");
        }
        return ok("");
      },
    }));

    assert.deepEqual(report.unlanded.cards, [
      {
        ref: "T-720",
        title: "Third round still out",
        branch: "lane/T-720-r3",
        path: join(projectDir, ".worktrees", "T-720-r3"),
      },
    ]);
    assert.equal(report.unlanded.total, 1);
  });

  it("skips a project the map cannot resolve instead of failing the report", () => {
    const dir = tempDir();
    const { script } = sentinel(dir, {
      tasks: [{ identifier: "T-600", title: "Elsewhere", status: "done", project_id: "missing" }],
    });
    // The unlanded check sees the terminal cards the loop's own queue names.
    seedState(dir, { cards: [{ status: "done", card: "T-600" }] });

    const opts = optsFor(dir, script);
    opts.projectsJson = join(dir, "projects.json");
    writeJson(opts.projectsJson, { projects: [] });

    const report = doctorReport(opts, { HOME: dir }, deps({ git: () => ok("") }));

    assert.equal(report.unlanded.total, 0);
    assert.ok(
      report.skipped.some((line) => /unlanded: missing/.test(line)),
      `the unreadable project is named as skipped: ${JSON.stringify(report.skipped)}`,
    );
    assert.deepEqual(report.errors, []);
  });

  it("keeps in_review as facts: the review-aging setting does not judge them", () => {
    const dir = tempDir();
    const { script } = sentinel(dir);
    seedState(dir);

    // `--review-aging-minutes` is accepted (it is a shared loop flag) but it is
    // the *workflow* pass's threshold. Applying it here would report every
    // delivery waiting for acceptance as an aged review card.
    const report = doctorReport(
      optsFor(dir, script, ["--review-aging-minutes", "5"]),
      { HOME: dir },
      deps(),
    );

    assert.equal(report.waiting.total, 3);
    for (const card of report.waiting.in_review) {
      assert.equal("aging" in card, false);
      assert.equal("threshold_ms" in card, false);
    }
    assert.equal(
      report.attention_reasons.some((reason) => /aging/.test(reason)),
      false,
    );
  });

  it("calls an overdue patrol marker out, and only when a cadence is declared", () => {
    const dir = tempDir();
    const { script } = sentinel(dir);
    seedState(dir, { patrolAgeMs: 60 * MIN, cadenceMin: 15 });

    const report = doctorReport(optsFor(dir, script), { HOME: dir }, deps());

    assert.equal(report.patrol.overdue, true, "60m is outside 3 × 15m");
    assert.ok(report.attention_reasons.includes("patrol: marker overdue"));

    writeJson(join(dir, "loop-patrol-last-ok.json"), { mechanism: "sla", last_ok: at(600 * MIN) });
    const undeclared = doctorReport(optsFor(dir, script), { HOME: dir }, deps());
    assert.equal(undeclared.patrol.overdue, null, "no cadence, no invented threshold");
    assert.equal(
      undeclared.attention_reasons.includes("patrol: marker overdue"),
      false,
    );
  });

  it("keeps the report complete when the board cannot be read", () => {
    const dir = tempDir();
    const { script } = sentinel(dir, { fail: true });
    seedState(dir);
    writeLog(dir, 3);

    const report = doctorReport(optsFor(dir, script), { HOME: dir }, deps());

    assert.equal(report.ok, false);
    assert.match(report.errors[0], /^board: board down/);
    assert.equal(report.queue.depth, 2, "the local checks still run");
    assert.equal(report.log.lines.length, 3);
    assert.equal(report.stuck_cards.total, 0);
    assert.equal(report.board.total, 0);
    assert.equal(report.attention, true);
  });

  it("puts a board read failure's code where a human sees it", () => {
    const dir = tempDir();
    const script = join(dir, "over-bound-cli.mjs");
    writeFileSync(
      script,
      'process.stdout.write(JSON.stringify({ ok: true, data: { tasks: [] } }) + " ".repeat(4096));\n',
    );
    seedState(dir);

    const report = doctorReport({ ...optsFor(dir, script), cliMaxBuffer: 1024 }, { HOME: dir }, deps());

    assert.equal(report.ok, false);
    assert.equal(report.board.code, "ENOBUFS", "the report names the failure's class");
    assert.ok(
      report.attention_reasons.includes("board: read failed (ENOBUFS)"),
      "the failure must reach attention, not only the error count",
    );
  });

  it("never asks the board what version it is", () => {
    const dir = tempDir();
    const { script, record } = sentinel(dir);
    seedState(dir);

    process.env.TP_CALLS = record;
    try {
      doctorReport(optsFor(dir, script), { HOME: dir }, deps());
    } finally {
      delete process.env.TP_CALLS;
    }

    const calls = readFileSync(record, "utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line));
    assert.ok(calls.length > 0, "the doctor still reads the board");
    assert.deepEqual(
      calls.filter((args) => args.includes("--version")),
      [],
      "the retired board-interface gate must not leave a version probe behind",
    );
  });
});

describe("taskctl doctor — the loop thresholds", () => {
  it("mirrors the review-reopen bound and the round-bump rule", () => {
    assert.equal(LOOP_REVIEW_REOPEN_MIN, DEFAULT_REVIEW_REOPEN_MAX);
    assert.equal(LOOP_REVIEW_ROUND_MIN, LOOP_REVIEW_REOPEN_MIN + 1);
    assert.equal(bumpsDeliveryRound("in_review", "in_progress"), true);
    assert.equal(bumpsDeliveryRound("in_review", "blocked"), true);
    assert.equal(bumpsDeliveryRound("done", "todo"), true);
    assert.equal(bumpsDeliveryRound("in_progress", "in_review"), false);
    assert.equal(LOOP_REWORK_ROUND_MIN, 4);
    assert.equal(LOOP_DISPATCH_ROWS_MIN, 5);
    assert.equal(LOOP_DISPATCH_FAILED_MIN, 2);
    assert.equal(LOOP_SUBAGENT_FAILED_MIN, 3);
    assert.equal(LOOP_LANDING_CONFLICT_MIN, 2);
  });
});

describe("taskctl doctor — looping cards", () => {
  it("flags a card whose delivery rounds keep coming back", () => {
    const dir = tempDir();
    const { script } = sentinel(dir, {
      tasks: [
        {
          identifier: "T-701",
          title: "Round five",
          status: "todo",
          delivery_round: 5,
          status_changed_at: at(90 * MIN),
        },
        {
          identifier: "T-700",
          title: "Round four",
          status: "in_progress",
          delivery_round: 4,
          heartbeat_at: at(5 * MIN),
        },
        {
          identifier: "E-1",
          title: "Epic round four",
          kind: "epic",
          status: "in_progress",
          delivery_round: 4,
        },
        { identifier: "T-702", title: "Done at four", status: "done", delivery_round: 4 },
        {
          identifier: "R-9",
          title: "Review own two",
          status: "in_review",
          delivery_round: 2,
          review_of_id: "orig-9",
          review_round: 1,
        },
        { identifier: "T-704", title: "Round three", status: "todo", delivery_round: 3 },
      ],
    });
    seedState(dir);

    const report = doctorReport(optsFor(dir, script), { HOME: dir }, deps());

    assert.deepEqual(
      report.looping.rework_rounds.map((card) => [card.ref, card.round]),
      [
        ["T-701", 5],
        ["E-1", 4],
        ["T-700", 4],
      ],
      "terminal cards, review cards and round 3 are not rework loops",
    );
    assert.equal(report.looping.rework_rounds[0].age_ms, 90 * MIN);
    assert.equal(report.looping.rework_rounds[0].since, at(90 * MIN));
    assert.equal(report.looping.rework_rounds[1].kind, "epic", "a rejected container is still a loop");
    assert.deepEqual(report.looping.review_reopens, [], "a review card is never counted as rework");
    assert.equal(report.looping.total, 3);
    assert.ok(report.attention_reasons.includes("looping: 3"));
    assert.equal(report.ok, true, "a looping finding is not an error");
  });

  it("flags a card whose landing kept conflicting, once per round", async () => {
    const dir = tempDir();
    const { script } = sentinel(dir, {
      tasks: [
        {
          id: "id-710",
          identifier: "T-710",
          title: "Landing loops",
          status: "todo",
          delivery_round: 4,
          status_changed_at: at(80 * MIN),
        },
        {
          id: "id-711",
          identifier: "T-711",
          title: "Second conflict too",
          status: "in_review",
          delivery_round: 2,
          status_changed_at: at(50 * MIN),
        },
        { id: "id-712", identifier: "T-712", title: "Landed late", status: "done", delivery_round: 3 },
      ],
    });
    seedState(dir);
    writeJson(join(dir, "workflow-ledger.json"), {
      version: 1,
      seen: {
        "landing_conflict|approve|T-710|r1": { first_seen: at(90 * MIN), last_seen: at(80 * MIN) },
        "landing_conflict|approve|T-710|r2": { first_seen: at(70 * MIN), last_seen: at(60 * MIN) },
        "landing_conflict|auto_accept|T-711|r1": { first_seen: at(50 * MIN), last_seen: at(40 * MIN) },
        "landing_conflict|approve|T-711|r2": { first_seen: at(35 * MIN), last_seen: at(30 * MIN) },
        "landing_conflict|approve|T-712|r1": { first_seen: at(30 * MIN), last_seen: at(20 * MIN) },
        "landing_conflict|approve|T-712|r2": { first_seen: at(20 * MIN), last_seen: at(10 * MIN) },
      },
    });

    const report = doctorReport(optsFor(dir, script), { HOME: dir }, deps());

    assert.deepEqual(
      report.looping.landing_conflicts.map((row) => [row.ref, row.conflicts, row.last_round]),
      [
        ["T-710", 2, 2],
        ["T-711", 2, 2],
      ],
      "two conflict rounds on a live card; a done card and a single conflict are not a cycle",
    );
    const row = report.looping.landing_conflicts.find((entry) => entry.ref === "T-710");
    assert.deepEqual(row.rounds, [1, 2]);
    assert.equal(row.first_at, at(90 * MIN));
    assert.equal(row.last_at, at(60 * MIN));
    assert.equal(row.age_ms, 90 * MIN);
    assert.equal(report.looping.total, 2, "T-710 is one card even in two lists");
    assert.ok(report.attention_reasons.includes("looping: 2"));

    let out = "";
    const argv = [
      "--state", join(dir, "state.json"),
      "--log", join(dir, "supervisor.log"),
      "--config", join(dir, "config.env"),
      "--cli", script,
      "--agent", "alice",
      "--actor-kind", "claude",
      "--home", dir,
    ];
    const exit = await main(argv, { HOME: dir }, deps(), { out: (text) => (out += text) });
    assert.equal(exit, 0);
    assert.match(out, /T-710\s+landing\s+2 round\(s\), last r2/);
  });

  it("names a card whose landing is blocked on a dirty target", async () => {
    const dir = tempDir();
    const { script } = sentinel(dir, {
      tasks: [
        {
          id: "id-720",
          identifier: "T-720",
          title: "Clean the checkout",
          status: "in_review",
          delivery_round: 1,
          status_changed_at: at(60 * MIN),
        },
        // A terminal card and a superseded round are history, not attention.
        { id: "id-721", identifier: "T-721", title: "Canceled", status: "canceled", delivery_round: 1 },
        { id: "id-722", identifier: "T-722", title: "Old round", status: "in_review", delivery_round: 2 },
        // A landing conflict keeps driving its lane; the doctor shows it here.
        { id: "id-724", identifier: "T-724", title: "Landing conflict", status: "in_review", delivery_round: 1 },
        // A done card whose lane never merged is the `unlanded` section's fact,
        // not a `landing_blocked` row: the patrol drops the stale record.
        { id: "id-723", identifier: "T-723", title: "Done but unlanded", status: "done", delivery_round: 1 },
      ],
    });
    seedState(dir);
    writeJson(join(dir, "landing-holds.json"), {
      version: 1,
      cards: {
        "T-720": {
          identifier: "T-720",
          round: 1,
          code: "WORKSPACE_TARGET_DIRTY",
          project_dir: "/repo",
          dirty: [" M src/a.mjs"],
          count: 4,
          first_at: at(60 * MIN),
          last_at: at(5 * MIN),
        },
        "T-721": {
          identifier: "T-721",
          round: 1,
          code: "WORKSPACE_TARGET_DIRTY",
          project_dir: "/repo",
          dirty: [" M src/b.mjs"],
          count: 9,
          first_at: at(60 * MIN),
          last_at: at(5 * MIN),
        },
        "T-722": {
          identifier: "T-722",
          round: 1,
          code: "WORKSPACE_TARGET_DIRTY",
          project_dir: "/repo",
          dirty: [" M src/c.mjs"],
          count: 9,
          first_at: at(60 * MIN),
          last_at: at(5 * MIN),
        },
        "T-724": {
          identifier: "T-724",
          round: 1,
          kind: "conflict",
          code: "WORKSPACE_MERGE_CONFLICT",
          project_dir: "/repo",
          dirty: [],
          conflicts: ["web/src/components/system/AuditLogPanel.vue"],
          count: 2,
          first_at: at(60 * MIN),
          last_at: at(5 * MIN),
        },
        "T-723": {
          identifier: "T-723",
          round: 1,
          kind: "unlanded",
          code: "WORKSPACE_UNLANDED",
          project_dir: "/repo",
          dirty: [],
          conflicts: [],
          count: 1,
          first_at: at(60 * MIN),
          last_at: at(5 * MIN),
        },
      },
    });

    const report = doctorReport(optsFor(dir, script), { HOME: dir }, deps());

    assert.equal(report.landing_blocked.total, 2);
    assert.deepEqual(
      report.landing_blocked.cards.map((card) => [card.ref, card.code, card.project_dir]),
      [
        ["T-720", "WORKSPACE_TARGET_DIRTY", "/repo"],
        ["T-724", "WORKSPACE_MERGE_CONFLICT", "/repo"],
      ],
      "a live dirty card and a landing conflict; the terminal dirty, the superseded round and the unlanded record (the `unlanded` section's fact) are dropped",
    );
    assert.deepEqual(
      report.landing_blocked.cards[1].conflicts,
      ["web/src/components/system/AuditLogPanel.vue"],
    );
    const row = report.landing_blocked.cards[0];
    assert.deepEqual(row.dirty, [" M src/a.mjs"]);
    assert.equal(row.count, 4);
    assert.equal(row.age_ms, 60 * MIN);
    assert.ok(report.attention_reasons.includes("landing_blocked: 2"));

    let out = "";
    const argv = [
      "--state", join(dir, "state.json"),
      "--log", join(dir, "supervisor.log"),
      "--config", join(dir, "config.env"),
      "--cli", script,
      "--agent", "alice",
      "--actor-kind", "claude",
      "--home", dir,
    ];
    const exit = await main(argv, { HOME: dir }, deps(), { out: (text) => (out += text) });
    assert.equal(exit, 0);
    assert.match(out, /T-720\s+WORKSPACE_TARGET_DIRTY\s+\/repo/);
    assert.match(out, /src\/a\.mjs/);
    assert.match(out, /T-724\s+WORKSPACE_MERGE_CONFLICT\s+\/repo/);
    assert.match(out, /AuditLogPanel\.vue/);
  });

  it("treats a corrupt landing-hold ledger as an error but keeps reporting", () => {
    const dir = tempDir();
    const { script } = sentinel(dir, {
      tasks: [{ identifier: "T-730", title: "Held", status: "in_review", delivery_round: 1 }],
    });
    seedState(dir);
    writeFileSync(join(dir, "landing-holds.json"), "{not json");

    const report = doctorReport(optsFor(dir, script), { HOME: dir }, deps());

    assert.deepEqual(report.landing_blocked.cards, []);
    assert.equal(typeof report.landing_blocked.error, "string");
    assert.equal(report.ok, false, "a corrupt ledger must not read as healthy");
    assert.ok(report.errors.some((line) => line.startsWith("landing_blocked:")));
  });

  it("flags a review card the loop re-dispatched to exhaustion", () => {
    const dir = tempDir();
    const { script } = sentinel(dir, {
      tasks: [
        { id: "id-900", identifier: "T-900", title: "Original", status: "in_review", delivery_round: 3 },
        {
          identifier: "R-1",
          title: "Retry two",
          status: "in_review",
          delivery_round: 1,
          review_of_id: "id-900",
          review_round: 1,
          meta: { review_retry: 2 },
        },
        {
          identifier: "R-2",
          title: "Retry one",
          status: "in_review",
          delivery_round: 2,
          review_of_id: "id-900",
          review_round: 1,
          meta: { review_retry: "1" },
        },
        {
          identifier: "R-3",
          title: "Round three",
          status: "todo",
          delivery_round: 3,
          review_of_id: "id-900",
          review_round: 1,
        },
        {
          identifier: "R-4",
          title: "Done at three",
          status: "done",
          delivery_round: 3,
          review_of_id: "id-900",
          review_round: 1,
        },
        {
          identifier: "R-5",
          title: "Legacy review",
          status: "in_review",
          delivery_round: 3,
          meta: { review_of: "T-900" },
        },
      ],
    });
    seedState(dir);

    const report = doctorReport(optsFor(dir, script), { HOME: dir }, deps());

    assert.deepEqual(
      report.looping.review_reopens.map((card) => [
        card.ref,
        card.retries,
        card.own_round,
        card.audited_round,
        card.original,
      ]),
      [
        ["R-1", 2, 1, 1, "T-900"],
        ["R-3", 0, 3, 1, "T-900"],
        ["R-5", 0, 3, null, "T-900"],
      ],
      "the retry marker and the review card's own round are two readings of the same reopens",
    );
    assert.equal(report.looping.total, 3);
    assert.equal(report.looping.rework_rounds.length, 0);
  });

  it("flags a dispatch retry loop from accumulated handoff rows", () => {
    const dir = tempDir();
    const { script } = sentinel(dir, {
      tasks: [
        {
          identifier: "T-1",
          title: "One",
          status: "in_progress",
          delivery_round: 1,
          heartbeat_at: at(5 * MIN),
        },
        { identifier: "T-2", title: "Two", status: "in_review", delivery_round: 1 },
        {
          identifier: "T-3",
          title: "Three",
          status: "in_progress",
          delivery_round: 1,
          heartbeat_at: at(5 * MIN),
        },
        { identifier: "T-5", title: "Five", status: "done", delivery_round: 1 },
      ],
    });
    seedState(dir, {
      cards: [
        { card: "T-1", status: "done" },
        { card: "T-1", status: "failed", attempts: 3, lastError: "old" },
        { card: "T-1", status: "done" },
        { card: "T-1", status: "failed", attempts: 3, lastError: "attempt cap hit" },
        { card: "T-1", status: "done" },
        { card: "T-2", status: "failed", attempts: 3, lastError: "a" },
        { card: "T-2", status: "failed", attempts: 3, lastError: "b" },
        { card: "T-3", status: "done" },
        { card: "T-3", status: "done" },
        { card: "T-3", status: "done" },
        { card: "T-3", status: "done" },
        ...Array.from({ length: 5 }, () => ({
          card: "T-4",
          status: "failed",
          queue_kind: "question",
        })),
        ...Array.from({ length: 3 }, () => ({ status: "failed" })),
        ...Array.from({ length: 5 }, () => ({ card: "T-5", status: "done" })),
      ],
    });

    const report = doctorReport(optsFor(dir, script), { HOME: dir }, deps());

    assert.deepEqual(
      report.looping.dispatch_retries.map((card) => [
        card.ref,
        card.rows,
        card.failed,
        card.last_status,
        card.last_error,
      ]),
      [
        ["T-1", 5, 2, "done", "attempt cap hit"],
        ["T-2", 2, 2, "failed", "b"],
      ],
      "question rows, unattributed rows and finished cards are not dispatch loops",
    );
    assert.equal(
      report.queue.failed,
      2 + 2 + 5 + 3,
      "the aggregate still counts question and unattributed rows",
    );
    assert.ok(
      report.attention_reasons.includes("looping: 3"),
      "question rows are their own list now, so T-4 is a third looping card",
    );
  });

  it("flags a subagent failure loop from the ledger", () => {
    const dir = tempDir();
    const { script } = sentinel(dir, {
      tasks: [
        {
          identifier: "T-1",
          title: "One",
          status: "in_progress",
          delivery_round: 1,
          heartbeat_at: at(5 * MIN),
        },
        {
          identifier: "T-2",
          title: "Two",
          status: "in_progress",
          delivery_round: 1,
          heartbeat_at: at(5 * MIN),
        },
        { identifier: "T-3", title: "Three", status: "done", delivery_round: 1 },
      ],
    });
    seedState(dir, {
      subagents: [
        { card: "T-1", status: "failed", lastResult: "first", lastSeenAt: at(50 * MIN) },
        { card: "T-1", status: "interrupted", lastResult: "second", lastSeenAt: at(40 * MIN) },
        { card: "T-1", status: "stale", lastResult: "third", lastSeenAt: at(30 * MIN) },
        { card: "T-1", status: "running", lastSeenAt: at(20 * MIN) },
        { card: "T-2", status: "failed", lastResult: "x", lastSeenAt: at(10 * MIN) },
        { card: "T-2", status: "completed", lastResult: "y", lastSeenAt: at(5 * MIN) },
        ...Array.from({ length: 3 }, () => ({ card: "T-3", status: "failed" })),
        ...Array.from({ length: 3 }, () => ({ card: null, status: "failed" })),
      ],
    });

    const report = doctorReport(optsFor(dir, script), { HOME: dir }, deps());

    assert.deepEqual(
      report.looping.subagent_failures.map((card) => [
        card.ref,
        card.failures,
        card.statuses,
        card.last_result,
        card.last_seen_at,
      ]),
      [["T-1", 3, { failed: 1, interrupted: 1, stale: 1 }, "third", at(30 * MIN)]],
      "only terminal failures count; a live row is not a failure",
    );
    assert.equal(report.looping.total, 1);
  });

  it("counts a card once when two kinds name it", () => {
    const dir = tempDir();
    const { script } = sentinel(dir, {
      tasks: [
        {
          identifier: "T-700",
          title: "Both",
          status: "in_progress",
          delivery_round: 4,
          heartbeat_at: at(5 * MIN),
        },
      ],
    });
    seedState(dir, {
      cards: Array.from({ length: 5 }, () => ({ card: "T-700", status: "done" })),
    });

    const report = doctorReport(optsFor(dir, script), { HOME: dir }, deps());

    assert.deepEqual(report.looping.rework_rounds.map((card) => card.ref), ["T-700"]);
    assert.deepEqual(report.looping.dispatch_retries.map((card) => card.ref), ["T-700"]);
    assert.equal(report.looping.total, 1, "the attention total is distinct cards");
    assert.ok(report.attention_reasons.includes("looping: 1"));
  });

  it("keeps the local loop halves when the board cannot be read", () => {
    const dir = tempDir();
    const { script } = sentinel(dir, { fail: true });
    seedState(dir, {
      cards: Array.from({ length: 5 }, () => ({ card: "T-Q", status: "done" })),
      subagents: [
        { card: "T-L", status: "failed" },
        { card: "T-L", status: "failed" },
        { card: "T-L", status: "stale" },
      ],
    });

    const report = doctorReport(optsFor(dir, script), { HOME: dir }, deps());

    assert.deepEqual(report.looping.rework_rounds, []);
    assert.deepEqual(report.looping.review_reopens, []);
    assert.deepEqual(report.looping.dispatch_retries.map((card) => card.ref), ["T-Q"]);
    assert.deepEqual(report.looping.subagent_failures.map((card) => card.ref), ["T-L"]);
    assert.equal(report.looping.total, 2);
    assert.match(report.errors[0], /^board:/);
    assert.equal(report.ok, false);
    assert.ok(report.attention_reasons.includes("looping: 2"));
  });

  // TP-0601: the dispatch hold stamps `meta.loop_hold_code` on the card it
  // parks, so the park is visible here with the branch's reject code — a hold
  // that writes no marker is still a blocked card (the case above), but the
  // stamped one is the evidence row.
  it("lists a dispatch-held card under looping.held with its reject code", async () => {
    const dir = tempDir();
    const { script } = sentinel(dir, {
      tasks: [
        {
          id: "id-801",
          identifier: "T-801",
          title: "Parked by the loop",
          status: "blocked",
          delivery_round: 2,
          blocked_reason: "resource",
          status_changed_at: at(25 * MIN),
          meta: { loop_hold_code: "DISPATCH_FAILED", loop_hold_at: at(25 * MIN) },
        },
      ],
    });
    seedState(dir);

    const report = doctorReport(optsFor(dir, script), { HOME: dir }, deps());

    assert.deepEqual(
      report.looping.held.map((card) => [card.ref, card.code, card.e_code]),
      [["T-801", "DISPATCH_FAILED", null]],
      "the dispatch hold's reject code is the evidence row",
    );
    assert.equal(report.looping.held[0].age_ms, 25 * MIN);
    assert.ok(report.attention_reasons.includes("looping: 1"));
    assert.equal(report.ok, true);
  });

  it("reports nothing at the thresholds' edge", () => {
    const dir = tempDir();
    const { script } = sentinel(dir, {
      tasks: [
        { identifier: "T-1", title: "Three", status: "todo", delivery_round: 3 },
        {
          identifier: "R-1",
          title: "Retry one",
          status: "in_review",
          delivery_round: 2,
          review_of_id: "x",
          meta: { review_retry: "1" },
        },
        {
          identifier: "R-2",
          title: "Garbage retry",
          status: "in_review",
          delivery_round: 2,
          review_of_id: "x",
          meta: { review_retry: "not-a-number" },
        },
      ],
    });
    seedState(dir, {
      cards: [
        { card: "T-1", status: "done" },
        { card: "T-1", status: "done" },
        { card: "T-1", status: "failed" },
        { card: "T-1", status: "done" },
      ],
      subagents: [
        { card: "T-1", status: "failed" },
        { card: "T-1", status: "failed" },
      ],
    });

    const report = doctorReport(optsFor(dir, script), { HOME: dir }, deps());

    assert.deepEqual(report.looping, {
      rework_rounds: [],
      review_reopens: [],
      dispatch_retries: [],
      subagent_failures: [],
      deferrals: [],
      held: [],
      awaiting: [],
      question_lane: [],
      unowned: [],
      orphaned: [],
      landing_conflicts: [],
      total: 0,
    });
    assert.equal(report.attention_reasons.some((reason) => reason.startsWith("looping")), false);
  });
});

describe("taskctl doctor — the log tail", () => {
  it("falls back to the rotated generation, and calls a missing log missing", () => {
    const dir = tempDir();
    const { script } = sentinel(dir);
    seedState(dir);
    writeFileSync(join(dir, "supervisor.log.1"), "old 1\nold 2\n");

    const rotated = doctorReport(optsFor(dir, script), { HOME: dir }, deps());
    assert.equal(rotated.log.source, "rotated");
    assert.deepEqual(rotated.log.lines, ["old 1", "old 2"]);
    assert.equal(rotated.log.truncated, false);

    rmSync(join(dir, "supervisor.log.1"));
    const missing = doctorReport(optsFor(dir, script), { HOME: dir }, deps());
    assert.equal(missing.log.missing, true);
    assert.equal(missing.log.source, "missing");
    assert.deepEqual(missing.log.lines, []);
    assert.deepEqual(missing.errors, [], "a log that was never written is not an error");
    assert.equal(missing.ok, true);
  });

  it("caps a long line so one embedded message cannot crowd out the report", () => {
    const dir = tempDir();
    const { script } = sentinel(dir);
    seedState(dir);
    // The live log carries whole assistant messages inside `msg="…"`.
    writeFileSync(join(dir, "supervisor.log"), `short line\n${"x".repeat(500)}\n`);

    const report = doctorReport(optsFor(dir, script), { HOME: dir }, deps());

    assert.equal(report.log.lines[0], "short line");
    assert.equal(report.log.lines[1].length, LOG_TAIL_LINE_CHARS + 1);
    assert.match(report.log.lines[1], /x…$/);
  });

  it("reads a bounded tail rather than the whole file", () => {
    const dir = tempDir();
    const { script } = sentinel(dir);
    seedState(dir);
    // One line far longer than the byte cap: the read must not pull it all in.
    writeFileSync(join(dir, "supervisor.log"), `${"x".repeat(LOG_TAIL_BYTES * 2)}\ntail 1\ntail 2\n`);

    const report = doctorReport(optsFor(dir, script), { HOME: dir }, deps());

    assert.deepEqual(report.log.lines, ["tail 1", "tail 2"]);
    assert.equal(report.log.truncated, true);
  });
});

describe("taskctl doctor — read-only", () => {
  it("issues no board write, and leaves the state directory alone", () => {
    const dir = tempDir();
    const { script, record } = sentinel(dir);
    // A looping shape too: the new judgement must read the same files without
    // writing a byte of its own state.
    seedState(dir, {
      cards: Array.from({ length: 5 }, () => ({ card: "T-100", status: "done" })),
      subagents: Array.from({ length: 3 }, () => ({ card: "T-100", status: "failed" })),
    });
    writeLog(dir, 5);

    const before = ["cards.queue.json", "subagents.state.json", "loop-patrol-last-ok.json", "supervisor.log"]
      .map((name) => readFileSync(join(dir, name), "utf8"));

    process.env.TP_CALLS = record;
    let report;
    try {
      report = doctorReport(optsFor(dir, script), { HOME: dir }, deps());
    } finally {
      delete process.env.TP_CALLS;
    }
    assert.equal(report.looping.total, 1, "the loop-shaped rows were actually judged");

    const after = ["cards.queue.json", "subagents.state.json", "loop-patrol-last-ok.json", "supervisor.log"]
      .map((name) => readFileSync(join(dir, name), "utf8"));
    assert.deepEqual(after, before, "the inspection writes nothing to its own state");

    const calls = readFileSync(record, "utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line));
    assert.ok(calls.length > 0);
    const writes = calls.filter((args) => /\b(move|claim|deliver|add|update|create)\b/.test(args.join(" ")));
    assert.deepEqual(writes, [], "the doctor never writes to the board");
    for (const args of calls) {
      assert.equal(args.includes("issue") && args.includes("list"), true, `unexpected board call: ${args.join(" ")}`);
    }
  });
});

describe("taskctl doctor — the process boundary", () => {
  it("emits the raw report with --json and a digest without it", async () => {
    const dir = tempDir();
    const { script } = sentinel(dir);
    seedState(dir);
    writeLog(dir, 2);
    const argv = [
      "--state", join(dir, "state.json"),
      "--log", join(dir, "supervisor.log"),
      "--config", join(dir, "config.env"),
      "--cli", script,
      "--agent", "alice",
      "--actor-kind", "claude",
      "--home", dir,
    ];

    let out = "";
    const exit = await main([...argv, "--json"], { HOME: dir }, deps(), { out: (text) => (out += text) });
    assert.equal(exit, 0);
    const report = JSON.parse(out);
    assert.equal(report.read_only, true);
    assert.equal(report.ok, true);
    assert.equal(report.data, undefined, "the loop's verbs print their own JSON, not the envelope");

    out = "";
    const textExit = await main(argv, { HOME: dir }, deps(), { out: (text) => (out += text) });
    assert.equal(textExit, 0);
    assert.match(out, /supervisor\s+absent/);
    assert.match(out, /patrol\s+last_ok 2025-12-31T23:30:00.000Z \(30m ago, cadence 15m\)/);
    assert.match(out, /stuck\s+2 card\(s\): 2 in_progress/);
    assert.match(out, /looping\s+0 card\(s\)/);
    assert.match(out, /T-100  in_progress  stale 31m > 30m  Stale claim/);
    assert.match(out, /waiting\s+3 in_review \(oldest 120m\)/);
    assert.match(out, /T-202  in_review  120m  \[review\]  Reviewer card/);
    assert.match(out, /T-200  in_review  90m  Waiting too long/);
    assert.match(out, /queue\s+depth 2/);

    out = "";
    const helpExit = await main(["--help"], { HOME: dir }, deps(), { out: (text) => (out += text) });
    assert.equal(helpExit, 0);
    assert.match(out, /^Usage: taskctl doctor/);
  });

  it("renders the looping block and caps its free text on one line", async () => {
    const dir = tempDir();
    const long = "x".repeat(LOG_TAIL_LINE_CHARS * 2);
    const { script } = sentinel(dir, {
      tasks: [
        {
          identifier: "T-700",
          title: "Both",
          status: "in_progress",
          delivery_round: 4,
          heartbeat_at: at(5 * MIN),
        },
        {
          identifier: "E-1",
          title: "Rejected container",
          kind: "epic",
          status: "in_progress",
          delivery_round: 4,
        },
        {
          identifier: "R-1",
          title: "Retry",
          status: "in_review",
          delivery_round: 1,
          review_of_id: "x",
          meta: { review_retry: "2" },
        },
        {
          identifier: "T-D",
          title: "Dispatch",
          status: "in_progress",
          delivery_round: 1,
          heartbeat_at: at(5 * MIN),
        },
        {
          identifier: "T-L",
          title: "Ledger",
          status: "in_progress",
          delivery_round: 1,
          heartbeat_at: at(5 * MIN),
        },
      ],
    });
    seedState(dir, {
      cards: [
        ...Array.from({ length: 5 }, () => ({ card: "T-700", status: "done" })),
        { card: "T-D", status: "failed", attempts: 3, lastError: long },
        { card: "T-D", status: "failed", attempts: 3, lastError: long, failure_reason: "agent_turn_error" },
      ],
      subagents: Array.from({ length: 3 }, () => ({ card: "T-L", status: "failed" })),
    });
    const argv = [
      "--state", join(dir, "state.json"),
      "--log", join(dir, "supervisor.log"),
      "--config", join(dir, "config.env"),
      "--cli", script,
      "--agent", "alice",
      "--actor-kind", "claude",
      "--home", dir,
    ];

    let out = "";
    const exit = await main(argv, { HOME: dir }, deps(), { out: (text) => (out += text) });
    assert.equal(exit, 0);
    assert.match(out, /looping\s+5 card\(s\)/);
    assert.match(out, /T-700  rework  round 4/);
    assert.match(out, /E-1  rework  round 4.*\[epic\]/);
    assert.match(out, /R-1  review-reopen  retries 2/);
    assert.match(out, /T-D  dispatch  2 handoff\(s\) \(2 failed, last failed\)/);
    assert.match(out, /T-L  subagent  3 failure\(s\)/);
    assert.match(out, /a card can appear in more than one list/);
    assert.equal(out.includes(long), false, "the human page caps free text");

    out = "";
    await main([...argv, "--json"], { HOME: dir }, deps(), { out: (text) => (out += text) });
    assert.equal(
      JSON.parse(out).looping.dispatch_retries[0].last_error,
      long,
      "the JSON keeps the raw value",
    );
    assert.equal(
      JSON.parse(out).looping.dispatch_retries[0].failure_reason,
      "agent_turn_error",
      "the JSON names why the newest failure happened",
    );
  });
});

describe("taskctl doctor — deferred admission and stale workspaces", () => {
  it("flags a card whose admission keeps failing", () => {
    const dir = tempDir();
    const { script } = sentinel(dir, {
      tasks: [{ identifier: "T-800", title: "Deferred card", status: "todo" }],
    });
    seedState(dir);
    writeJson(join(dir, "deferrals.json"), {
      version: 1,
      cards: {
        "T-800": {
          identifier: "T-800",
          round: 2,
          count: 4,
          first_at: at(40 * MIN),
          last_at: at(5 * MIN),
          code: "WORKSPACE_CREATE_FAILED",
          reason: "invalid reference: lane/T-800-r2",
        },
      },
    });
    const report = doctorReport(optsFor(dir, script), { HOME: dir }, deps());
    assert.deepEqual(
      report.looping.deferrals.map((card) => [card.ref, card.count, card.code]),
      [["T-800", 4, "WORKSPACE_CREATE_FAILED"]],
    );
    assert.equal(report.looping.total, 1);
    assert.ok(report.attention_reasons.includes("looping: 1"));
    assert.equal(report.ok, true, "a deferral finding is not an error");
  });

  it("does not flag a deferral below the threshold", () => {
    const dir = tempDir();
    const { script } = sentinel(dir, {
      tasks: [{ identifier: "T-801", title: "Transient", status: "todo" }],
    });
    seedState(dir);
    writeJson(join(dir, "deferrals.json"), {
      version: 1,
      cards: {
        "T-801": {
          identifier: "T-801",
          count: 2,
          first_at: at(20 * MIN),
          last_at: at(5 * MIN),
          code: "X",
          reason: "x",
        },
      },
    });
    const report = doctorReport(optsFor(dir, script), { HOME: dir }, deps());
    assert.deepEqual(report.looping.deferrals, []);
    assert.equal(report.ok, true);
  });

  it("treats a corrupt ledger as an error but keeps reporting", () => {
    const dir = tempDir();
    const { script } = sentinel(dir);
    seedState(dir);
    writeFileSync(join(dir, "deferrals.json"), "{not json");
    const report = doctorReport(optsFor(dir, script), { HOME: dir }, deps());
    assert.deepEqual(report.looping.deferrals, []);
    assert.equal(report.ok, false);
    assert.ok(report.errors.some((line) => line.startsWith("deferrals:")));
  });

  function staleFixture({ status = "todo", probe = 1 } = {}) {
    const dir = tempDir();
    const app = join(dir, "app");
    mkdirSync(join(app, ".git"), { recursive: true });
    const { script } = sentinel(dir, {
      tasks: [{ identifier: "T-810", title: "Stale record", status }],
    });
    seedState(dir);
    writeJson(join(dir, "workspaces.json"), {
      version: 1,
      workspaces: [
        {
          identifier: "T-810",
          round: 1,
          path: join(app, ".worktrees", "T-810"),
          branch: "lane/T-810",
          project_dir: app,
        },
      ],
    });
    const git = (cmd, argv) => {
      const key = argv.join(" ");
      if (key.includes("rev-parse --verify --quiet")) {
        return { status: probe, stdout: "", stderr: "" };
      }
      return { status: 0, stdout: "", stderr: "" };
    };
    return { dir, script, git };
  }

  it("names a stale workspace record for a non-terminal card", () => {
    const f = staleFixture();
    const report = doctorReport(optsFor(f.dir, f.script), { HOME: f.dir }, deps({ git: f.git }));
    assert.deepEqual(report.workspaces.stale.map((record) => record.ref), ["T-810"]);
    assert.ok(report.attention_reasons.includes("stale_workspaces: 1"));
  });

  it("does not call a terminal card's record stale", () => {
    const f = staleFixture({ status: "done" });
    const report = doctorReport(optsFor(f.dir, f.script), { HOME: f.dir }, deps({ git: f.git }));
    assert.deepEqual(report.workspaces.stale, []);
  });

  it("keeps a record when git cannot probe the branch", () => {
    const f = staleFixture({ probe: 128 });
    const report = doctorReport(optsFor(f.dir, f.script), { HOME: f.dir }, deps({ git: f.git }));
    assert.deepEqual(report.workspaces.stale, [], "a git failure is not evidence of absence");
  });
});

describe("taskctl doctor — worker sessions", () => {
  it("reports blocked/stale worker sessions and a missing worktree", () => {
    const dir = tempDir();
    const { script } = sentinel(dir);
    seedState(dir);
    writeJson(join(dir, "sessions.state.json"), {
      version: 3,
        projects: {
        "worker:T-900:r1": {
          kind: "worker-session",
          card: "T-900",
          round: 1,
          worktree: join(dir, "gone"),
          sessionId: "sid-1",
          status: "stale",
          blocked: true,
          resumeState: "stale",
          lastError: "replay failed",
        },
      },
    });
    const report = doctorReport(optsFor(dir, script), { HOME: dir }, deps());
    assert.equal(report.workers.total, 1);
    assert.equal(report.workers.by_status.stale, 1);
    assert.equal(report.workers.blocked.length, 1);
    assert.equal(report.workers.stale.length, 1);
    assert.equal(report.workers.missing_worktree.length, 1);
    assert.ok(report.attention_reasons.includes("workers: 1"));
    assert.ok(report.attention_reasons.includes("worker_worktrees: 1"));
  });

  /**
   * A closed record keeps its worktree path forever (the records are retained
   * for resume), so every cleaned-up lane would otherwise count as a finding.
   * Only a record with no `closedAt` can still want its tree.
   */
  it("counts only the unclosed record whose worktree is gone", () => {
    const dir = tempDir();
    const { script } = sentinel(dir);
    seedState(dir);
    writeJson(join(dir, "sessions.state.json"), {
      version: 3,
      projects: {
        "worker:T-901:r1": {
          kind: "worker-session",
          card: "T-901",
          round: 1,
          worktree: join(dir, "gone-closed"),
          status: "idle",
          closedAt: at(30 * MIN),
        },
        "worker:T-902:r1": {
          kind: "worker-session",
          card: "T-902",
          round: 1,
          worktree: join(dir, "gone-open"),
          status: "running",
          closedAt: null,
        },
      },
    });
    const report = doctorReport(optsFor(dir, script), { HOME: dir }, deps());
    assert.deepEqual(
      report.workers.missing_worktree.map((record) => record.card),
      ["T-902"],
    );
    assert.ok(report.attention_reasons.includes("worker_worktrees: 1"));
  });

  it("stays quiet when every missing worktree belongs to a closed record", () => {
    const dir = tempDir();
    const { script } = sentinel(dir);
    seedState(dir);
    writeJson(join(dir, "sessions.state.json"), {
      version: 3,
      projects: {
        "worker:T-903:r1": {
          kind: "worker-session",
          card: "T-903",
          round: 1,
          worktree: join(dir, "gone-closed"),
          status: "idle",
          closedAt: at(45 * MIN),
        },
        "worker:T-904:r2": {
          kind: "worker-session",
          card: "T-904",
          round: 2,
          worktree: join(dir, "gone-closed-2"),
          status: "idle",
          closedAt: at(10 * MIN),
        },
      },
    });
    const report = doctorReport(optsFor(dir, script), { HOME: dir }, deps());
    assert.deepEqual(report.workers.missing_worktree, []);
    assert.equal(
      report.attention_reasons.some((reason) => reason.startsWith("worker_worktrees:")),
      false,
    );
  });
});

describe("taskctl doctor — the human queue and the loop's dead ends", () => {
  it("reports awaiting, unowned, a failed director row and an orphaned child", () => {
    const dir = tempDir();
    const app = join(dir, "app");
    mkdirSync(app, { recursive: true });
    const tasks = [
      {
        identifier: "T-400",
        title: "Waiting on a human",
        status: "awaiting",
        awaiting_reason: "E2",
        status_changed_at: at(60 * MIN),
      },
      {
        identifier: "T-401",
        title: "Nobody owns this",
        status: "todo",
        kind: "task",
        created_at: at(45 * MIN),
      },
      { identifier: "T-402", title: "Fine", status: "in_review", status_changed_at: at(5 * MIN) },
      { identifier: "R-403", title: "Review", status: "in_review", status_changed_at: at(5 * MIN) },
    ];
    const { script } = sentinel(dir, { tasks });
    writeJson(join(dir, "cards.queue.json"), {
      version: 1,
      cards: [
        {
          id: "question:T-402:q-1",
          card: "T-402",
          role: "question",
          queue_kind: "question",
          status: "failed",
          attempts: 2,
          lastError: "director turn did not settle the question",
          enqueuedAt: at(20 * MIN),
        },
        {
          id: "T-402-worker",
          card: "T-402",
          role: "worker",
          queue_kind: "handoff",
          status: "processing",
          target_dir: app,
          enqueuedAt: at(180 * MIN),
        },
        {
          id: "R-403-reviewer",
          card: "R-403",
          role: "reviewer",
          queue_kind: "handoff",
          status: "processing",
          target_dir: app,
          enqueuedAt: at(180 * MIN),
        },
      ],
    });
    writeJson(join(dir, "subagents.state.json"), { version: 1, subagents: [] });
    writeJson(join(dir, "sessions.state.json"), {
      version: 2,
      projects: {
        "worker:T-402:r1": {
          kind: "worker-session",
          card: "T-402",
          cwd: app,
          pid: process.pid,
          startedAt: at(180 * MIN),
          status: "running",
        },
        "worker:R-403:r1": {
          kind: "worker-session",
          role: "reviewer",
          card: "R-403",
          cwd: app,
          pid: process.pid,
          startedAt: at(180 * MIN),
          status: "running",
        },
      },
    });
    writeJson(join(dir, "loop-patrol-last-ok.json"), {
      mechanism: "sla",
      last_ok: at(5 * MIN),
      cadence_period_min: 15,
    });

    const report = doctorReport(optsFor(dir, script), { HOME: dir }, deps({ isAlive: () => true }));

    assert.equal(report.looping.awaiting[0].ref, "T-400");
    assert.equal(report.looping.awaiting[0].reason, "E2");
    assert.equal(report.looping.unowned[0].ref, "T-401");
    assert.equal(report.looping.question_lane[0].ref, "T-402");
    assert.equal(report.looping.question_lane[0].lane, "question");
    assert.equal(report.looping.question_lane[0].rows, 1);
    const staleWorker = report.looping.orphaned.find((row) => row.ref === "T-402");
    assert.ok(staleWorker);
    assert.equal(staleWorker.pid, process.pid);
    assert.equal(staleWorker.bound_ms, 2 * 60 * MIN);
    assert.ok(
      report.looping.orphaned.some((row) => row.ref === "R-403"),
      "a stale review handoff is the same finding as a stale worker one",
    );
    assert.equal(report.looping.total, 4, "T-402 is one card even in two lists");
  });
});

// ---------------------------------------------------------------------------
// TP-0178 — why is nothing dispatchable, and which review verdict was never
// applied. Both are read-only judgements over the same board snapshot.
// ---------------------------------------------------------------------------

/** One discovered worker role, so the report has a scan set to ask for candidates. */
function seedScanRole(dir, skill = "linus", agent = "alice") {
  const roleDir = join(dir, ".claude", "skills", skill);
  mkdirSync(roleDir, { recursive: true });
  writeFileSync(join(roleDir, "SKILL.md"), `---\nname: ${skill}\n---\n`);
  writeFileSync(
    join(roleDir, "role.json"),
    JSON.stringify({ schema: "meerkat-role", id: skill, agent, lanes: ["worker"] }),
  );
}

/**
 * A sentinel board: list/candidates/relation-list/report-list/get, each answering
 * its own shape. `issue list` is the **real** read: `--active`, `--identifier`,
 * `--counts` and `total`/`active_total` behave as the route does, so a caller
 * that stops asking for the whole board is tested against the board it would
 * really see. `issue get` answers either id or identifier.
 */
function sentinelApi(dir, { tasks, candidates = [], relations = {}, reports = {}, projects = null } = {}) {
  const record = join(dir, "api-calls.jsonl");
  const script = join(dir, "sentinel-api.mjs");
  writeFileSync(
    script,
    [
      'import { appendFileSync } from "node:fs";',
      "const argv = process.argv.slice(2);",
      "if (process.env.TP_CALLS) appendFileSync(process.env.TP_CALLS, `${JSON.stringify(argv)}\\n`);",
      "const has = (command, verb) => argv.includes(command) && argv.includes(verb);",
      "const flagsOf = (name) => {",
      "  const out = [];",
      "  for (let i = 0; i < argv.length; i += 1) {",
      "    if (argv[i] === name && i + 1 < argv.length) out.push(argv[i + 1]);",
      "  }",
      "  return out;",
      "};",
      "const nonTerminal = (task) => !['done', 'canceled'].includes(String(task.status ?? ''));",
      `const tasks = ${JSON.stringify(tasks)};`,
      `const candidates = ${JSON.stringify(candidates)};`,
      `const relations = ${JSON.stringify(relations)};`,
      `const reports = ${JSON.stringify(reports)};`,
      `const projects = ${JSON.stringify(projects)};`,
      "let data = {};",
      "if (has('project', 'list') && projects !== null) {",
      "  data = { projects };",
      "} else if (has('issue', 'candidates')) {",
      "  data = { candidates };",
      "} else if (has('issue', 'get')) {",
      "  const at = argv.indexOf('get');",
      "  const ref = argv[at + 1];",
      "  data = { task: tasks.find((task) => task.id === ref || task.identifier === ref) ?? null };",
      "} else if (has('relation', 'list')) {",
      "  const at = argv.indexOf('relation');",
      "  data = { task_id: null, relations: [], blocked_by: relations[argv[at + 2]] ?? [] };",
      "} else if (has('report', 'list')) {",
      "  const at = argv.indexOf('report');",
      "  data = { ref: argv[at + 2], reports: reports[argv[at + 2]] ?? [] };",
      "} else {",
      "  let list = tasks;",
      "  const ids = flagsOf('--identifier');",
      "  if (ids.length > 0) list = list.filter((task) => ids.includes(task.identifier));",
      "  if (argv.includes('--active')) list = list.filter(nonTerminal);",
      "  const counts = {};",
      "  for (const task of list) counts[task.status] = (counts[task.status] ?? 0) + 1;",
      "  const limitAt = argv.indexOf('--limit');",
      "  const limit = limitAt === -1 ? list.length : Number(argv[limitAt + 1]);",
      "  data = {",
      "    tasks: list.slice(0, limit),",
      "    total: list.length,",
      "    active_total: list.filter(nonTerminal).length,",
      "  };",
      "  if (argv.includes('--counts')) data.counts = counts;",
      "}",
      'process.stdout.write(`${JSON.stringify({ ok: true, data })}\\n`);',
    ].join("\n"),
  );
  return { script, record };
}

/** Drive the report and hand back the human page too. */
function readDoctor(dir, script, extra = []) {
  const report = doctorReport(optsFor(dir, script, extra), { HOME: dir }, deps());
  let out = "";
  const argv = [
    "--state", join(dir, "state.json"),
    "--log", join(dir, "supervisor.log"),
    "--config", join(dir, "config.env"),
    "--cli", script,
    "--agent", "alice",
    "--actor-kind", "claude",
    "--home", dir,
    ...extra,
  ];
  return main(argv, { HOME: dir }, deps(), { out: (text) => (out += text) }).then((exit) => ({ report, out, exit }));
}

describe("taskctl doctor — dispatchability and the review watchdog", () => {
  // Six todo cards under four in_review roots, one chained through another todo,
  // and one card whose only blocker is done (that one is dispatchable).
  const DISPATCH_TASKS = [
    { id: "id-900", identifier: "T-900", title: "Root A", status: "in_review", status_changed_at: at(600 * MIN) },
    { id: "id-901", identifier: "T-901", title: "Root B", status: "in_review", status_changed_at: at(600 * MIN) },
    { id: "id-899", identifier: "T-899", title: "Finished", status: "done" },
    { id: "id-902", identifier: "T-902", title: "Middle todo", status: "todo" },
    { id: "id-903", identifier: "T-903", title: "Leaf through a todo", status: "todo" },
    { id: "id-904", identifier: "T-904", title: "Two roots", status: "todo" },
    { id: "id-905", identifier: "T-905", title: "Really ready", status: "todo" },
  ];
  const DISPATCH_RELATIONS = {
    "T-902": [{ id: 1, type: "blocks", source: "id-900", target: "id-902" }],
    "T-903": [{ id: 2, type: "blocks", source: "id-902", target: "id-903" }],
    "T-904": [
      { id: 3, type: "blocks", source: "id-900", target: "id-904" },
      { id: 4, type: "blocks", source: "id-901", target: "id-904" },
    ],
    "T-905": [{ id: 5, type: "blocks", source: "id-899", target: "id-905" }],
  };

  it("explains 0 dispatchable by naming the root cards that hold the todo cards", async () => {
    const dir = tempDir();
    seedState(dir);
    seedScanRole(dir);
    const { script, record } = sentinelApi(dir, {
      tasks: DISPATCH_TASKS,
      candidates: [],
      relations: DISPATCH_RELATIONS,
    });

    process.env.TP_CALLS = record;
    let params;
    try {
      params = await readDoctor(dir, script);
    } finally {
      delete process.env.TP_CALLS;
    }
    const { report, out } = params;

    assert.equal(report.dispatch.checked, true);
    assert.deepEqual(report.dispatch.agents, ["alice"]);
    assert.equal(report.dispatch.candidates, 0);
    assert.equal(report.dispatch.todo, 4, "epics and non-todo cards are not dispatchable work");
    assert.equal(report.dispatch.explained, true);
    assert.equal(report.dispatch.ready, 1, "T-905's only blocker is done");

    assert.deepEqual(
      report.dispatch.roots.map((row) => [row.ref, row.status]),
      [["T-900", "in_review"], ["T-901", "in_review"]],
      "the chain resolves to the in_review roots, not the intermediate todo card",
    );
    const middle = report.dispatch.blocked.find((row) => row.ref === "T-902");
    assert.deepEqual(middle.roots.map((row) => row.ref), ["T-900"]);
    const leaf = report.dispatch.blocked.find((row) => row.ref === "T-903");
    assert.deepEqual(leaf.roots.map((row) => row.ref), ["T-900"], "T-902 → T-900");
    const two = report.dispatch.blocked.find((row) => row.ref === "T-904");
    assert.deepEqual(two.roots.map((row) => row.ref).sort(), ["T-900", "T-901"]);
    assert.equal(
      report.dispatch.blocked.some((row) => row.ref === "T-905"),
      false,
      "a done blocker does not hold a card",
    );
    assert.equal(
      report.dispatch.roots.some((row) => row.ref === null || row.id === "id-899"),
      false,
      "a done predecessor outside the active snapshot is closed, not an unknown root",
    );

    assert.ok(
      report.attention_reasons.includes("dispatch: 0 of 4 todo card(s)"),
      report.attention_reasons.join("; "),
    );
    assert.match(out, /dispatch\s+0 dispatchable/);
    assert.match(out, /T-900\s+in_review/);
    assert.match(out, /T-901\s+in_review/);
    assert.match(out, /held by 2 root card\(s\)/);

    const calls = readFileSync(record, "utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line));
    assert.ok(
      calls.some((args) => args.includes("issue") && args.includes("list") && args.includes("--active")),
      "the judgement reads the active scope, so the fixture cannot hand it the terminal half",
    );
    const gets = calls.filter(
      (args) => args.includes("issue") && args.includes("get") && args.includes("id-899"),
    );
    assert.ok(gets.length > 0, "the unseen blocker source is read by id, not guessed closed");
    const writes = calls.filter((args) => /\b(move|claim|deliver|add|update|create)\b/.test(args.join(" ")));
    assert.deepEqual(writes, [], "the explanation is read-only");
  });

  it("still explains blocked todo cards when dispatchable candidates exist (TP-0859)", async () => {
    const dir = tempDir();
    seedState(dir);
    seedScanRole(dir);
    const { script, record } = sentinelApi(dir, {
      tasks: [
        ...DISPATCH_TASKS,
        { id: "id-995", identifier: "T-995", title: "Canceled predecessor", status: "canceled" },
        { id: "id-996", identifier: "T-996", title: "Blocked predecessor", status: "blocked", blocked_reason: "external" },
        { id: "id-971", identifier: "T-971", title: "Deadlocked todo", status: "todo" },
        { id: "id-972", identifier: "T-972", title: "Blocked by blocked", status: "todo" },
      ],
      candidates: [{ identifier: "T-905", reason: "ready" }],
      relations: {
        ...DISPATCH_RELATIONS,
        "T-971": [{ id: 10, type: "blocks", source: "id-995", target: "id-971" }],
        "T-972": [{ id: 11, type: "blocks", source: "id-996", target: "id-972" }],
      },
    });

    process.env.TP_CALLS = record;
    let params;
    try {
      params = await readDoctor(dir, script);
    } finally {
      delete process.env.TP_CALLS;
    }
    const { report, out } = params;

    assert.equal(report.dispatch.candidates, 1);
    assert.equal(report.dispatch.explained, true);
    assert.equal(report.dispatch.ready, 1, "T-905 is already proven ready by candidates");
    assert.deepEqual(
      report.dispatch.roots.map((row) => [row.ref, row.status]),
      [
        ["T-900", "in_review"],
        ["T-901", "in_review"],
        ["T-995", "canceled"],
        ["T-996", "blocked"],
      ],
      "canceled, in_review and blocked roots remain visible even when another card is dispatchable",
    );
    assert.ok(report.dispatch.blocked.some((row) => row.ref === "T-971"));
    assert.ok(report.dispatch.blocked.some((row) => row.ref === "T-972"));
    assert.equal(
      report.attention_reasons.some((reason) => reason.startsWith("dispatch:")),
      false,
      "a board with dispatchable candidates does not raise the 0-dispatchable attention reason",
    );
    assert.match(out, /dispatch\s+1 dispatchable/);
    assert.match(out, /T-995\s+canceled/);
    assert.match(out, /T-900\s+in_review/);
    assert.match(out, /T-996\s+blocked/);

    const calls = readFileSync(record, "utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line));
    assert.equal(
      calls.some((args) => args.includes("relation") && args.includes("T-905")),
      false,
      "already-dispatchable candidate T-905 needs no redundant relation list read",
    );
  });

  it("explains 0 dispatchable when todo cards belong to paused/archived projects (TP-0852)", async () => {
    const dir = tempDir();
    seedState(dir);
    seedScanRole(dir);
    const { script } = sentinelApi(dir, {
      tasks: [
        { id: "id-p1", identifier: "PAU-0001", project_id: "pau", title: "Paused work", status: "todo" },
        { id: "id-a1", identifier: "ARC-0001", project_id: "arc", title: "Archived work", status: "todo" },
      ],
      candidates: [],
      projects: [
        { id: "pau", name: "Paused Proj", status: "paused", archived_at: null },
        { id: "arc", name: "Archived Proj", status: "archived", archived_at: "2026-10-01T00:00:00.000Z" },
      ],
    });

    const { report, out } = await readDoctor(dir, script);
    assert.equal(report.dispatch.checked, true);
    assert.equal(report.dispatch.candidates, 0);
    assert.equal(report.dispatch.todo, 2);
    assert.equal(report.dispatch.ready, 0);
    assert.deepEqual(report.dispatch.inactive_projects, [
      { id: "arc", name: "Archived Proj", status: "archived", todo: 1 },
      { id: "pau", name: "Paused Proj", status: "paused", todo: 1 },
    ]);
    assert.match(out, /2 todo card\(s\) in paused\/archived project\(s\)/);
    assert.match(out, /project pau\s+paused\s+holds 1 todo card\(s\)/);
    assert.match(out, /project arc\s+archived\s+holds 1 todo card\(s\)/);
  });

  it("flags a review report that was delivered but never applied", async () => {
    const dir = tempDir();
    seedState(dir);
    seedScanRole(dir);
    const tasks = [
      { id: "id-orig", identifier: "T-100", title: "Original", status: "in_review" },
      {
        id: "id-r1",
        identifier: "R-1",
        title: "Stuck verdict",
        status: "in_review",
        kind: "review",
        review_of_id: "id-orig",
        review_of: "T-100",
        delivery_round: 1,
        report_latest_id: 11,
        status_changed_at: at(90 * MIN),
      },
      {
        id: "id-r2",
        identifier: "R-2",
        title: "Fresh verdict",
        status: "in_review",
        kind: "review",
        review_of_id: "id-orig",
        review_of: "T-100",
        delivery_round: 1,
        report_latest_id: 12,
        status_changed_at: at(5 * MIN),
      },
      {
        id: "id-r3",
        identifier: "R-3",
        title: "Old round's report",
        status: "in_review",
        kind: "review",
        review_of_id: "id-orig",
        review_of: "T-100",
        delivery_round: 2,
        report_latest_id: 13,
        status_changed_at: at(90 * MIN),
      },
      {
        id: "id-r4",
        identifier: "R-4",
        title: "Closed",
        status: "done",
        kind: "review",
        review_of_id: "id-orig",
        review_of: "T-100",
        delivery_round: 1,
        report_latest_id: 14,
        status_changed_at: at(90 * MIN),
      },
      { id: "id-t1", identifier: "T-101", title: "Ready", status: "todo" },
    ];
    const { script } = sentinelApi(dir, {
      tasks,
      candidates: [{ identifier: "T-101", reason: "ready" }],
      reports: {
        "R-1": [{ id: 11, round: 1, conclusion: "VERDICT: APPROVE\n\nfine" }],
        "R-2": [{ id: 12, round: 1, conclusion: "VERDICT: APPROVE\n\nfine" }],
        "R-3": [{ id: 13, round: 1, conclusion: "VERDICT: REJECT\n\nold" }],
        "R-4": [{ id: 14, round: 1, conclusion: "VERDICT: APPROVE\n\nfine" }],
      },
    });

    const { report, out } = await readDoctor(dir, script);

    assert.equal(report.review_unapplied.total, 1);
    const row = report.review_unapplied.cards[0];
    assert.equal(row.ref, "R-1");
    assert.equal(row.round, 1);
    assert.equal(row.original, "T-100");
    assert.equal(row.age_ms, 90 * MIN);
    assert.equal(row.threshold_ms, 15 * MIN, "delivered-but-unapplied is not the 60m silent-reviewer bound");
    assert.ok(report.attention_reasons.includes("review_unapplied: 1"));
    assert.match(out, /unapplied\s+1 review card/);
    assert.match(out, /R-1\s+in_review\s+round 1/);
  });
});

// ---------------------------------------------------------------------------
// TP-0212 — the board read is scoped: aggregates for the summary, the active
// set for the judgements, and one batched read of the refs local files name.
// ---------------------------------------------------------------------------

describe("taskctl doctor — the board read is scoped", () => {
  /** 520 terminal cards, past the retired 500-card page cap. */
  const BIG_BOARD = [
    ...Array.from({ length: 520 }, (_, index) => ({
      identifier: `T-D${String(index).padStart(3, "0")}`,
      title: `finished ${index}`,
      status: "done",
      project_id: "P",
    })),
    { identifier: "T-A1", title: "active todo", status: "todo", project_id: "P" },
    {
      identifier: "T-A2",
      title: "active claim",
      status: "in_progress",
      heartbeat_at: at(5 * MIN),
      project_id: "P",
    },
    {
      identifier: "T-A3",
      title: "active review",
      status: "in_review",
      status_changed_at: at(5 * MIN),
      project_id: "P",
    },
  ];

  it("reports the board's real size and per-status counts from the aggregate", () => {
    const dir = tempDir();
    const { script } = sentinel(dir, { tasks: BIG_BOARD });
    seedState(dir);
    writeLog(dir, 2);

    const report = doctorReport(optsFor(dir, script), { HOME: dir }, deps());

    assert.equal(report.board.total, 523, "the whole board, not the page of rows the doctor read");
    assert.equal(report.board.active_total, 3);
    assert.deepEqual(report.board.counts, {
      done: 520,
      todo: 1,
      in_progress: 1,
      in_review: 1,
    });
    assert.equal(report.board.truncated, false, "the terminal half never fills the active page");
    assert.equal(report.dispatch.todo, 1, "dispatch is judged over the active scope only");
    assert.equal(report.stuck_cards.total, 0, "a fresh heartbeat is not stuck");
    assert.deepEqual(report.errors, []);
  });

  it("does not call an active page truncated when it is the whole active scope", () => {
    const dir = tempDir();
    const tasks = Array.from({ length: 3 }, (_, index) => ({
      identifier: `T-C${index}`,
      title: `card ${index}`,
      status: "todo",
    }));
    const { script } = sentinel(dir, { tasks });
    seedState(dir);

    const report = doctorReport(optsFor(dir, script, ["--board-limit", "3"]), { HOME: dir }, deps());

    assert.equal(report.board.truncated, false, "a page that fills the cap is not a finding");
    assert.equal(
      report.attention_reasons.some((reason) => reason.includes("truncated")),
      false,
    );
  });

  it("makes a genuinely truncated active read actionable", () => {
    const dir = tempDir();
    const tasks = Array.from({ length: 4 }, (_, index) => ({
      identifier: `T-T${index}`,
      title: `card ${index}`,
      status: "todo",
    }));
    const { script } = sentinel(dir, { tasks });
    seedState(dir);

    const report = doctorReport(optsFor(dir, script, ["--board-limit", "3"]), { HOME: dir }, deps());

    assert.equal(report.board.truncated, true);
    assert.equal(report.board.read, 3);
    assert.equal(report.board.active_total, 4);
    assert.ok(
      report.attention_reasons.some((reason) =>
        /^board: active read truncated \(3 of 4 card\(s\)/.test(reason),
      ),
      "the reason names the gap and the lever, not just a page cap",
    );
  });

  it("keeps a real denominator when the aggregate read fails", () => {
    const dir = tempDir();
    const tasks = Array.from({ length: 4 }, (_, index) => ({
      identifier: `T-F${index}`,
      title: `card ${index}`,
      status: "todo",
    }));
    const { script } = sentinel(dir, { tasks, failCounts: true });
    seedState(dir);

    const report = doctorReport(optsFor(dir, script, ["--board-limit", "3"]), { HOME: dir }, deps());

    assert.equal(report.board.truncated, true);
    assert.equal(
      report.board.active_total,
      4,
      "the active read's total is the denominator when the aggregate is unreadable",
    );
    assert.ok(
      report.attention_reasons.some((reason) =>
        /^board: active read truncated \(3 of 4 card\(s\)/.test(reason),
      ),
      "never '3 of 0': the failed aggregate does not erase the read's own total",
    );
    assert.ok(report.errors.some((error) => error.includes("counts unreadable")));
  });

  it("drops local loop rows for a finished card a local file names, in one batched read", () => {
    const dir = tempDir();
    const { script, record } = sentinel(dir, {
      tasks: [
        { identifier: "T-1", title: "live", status: "in_progress", heartbeat_at: at(5 * MIN) },
        { identifier: "T-DONE", title: "finished", status: "done" },
      ],
    });
    seedState(dir, {
      cards: Array.from({ length: LOOP_DISPATCH_ROWS_MIN }, () => ({
        card: "T-DONE",
        status: "done",
      })),
    });

    process.env.TP_CALLS = record;
    let report;
    try {
      report = doctorReport(optsFor(dir, script), { HOME: dir }, deps());
    } finally {
      delete process.env.TP_CALLS;
    }

    assert.deepEqual(report.looping.dispatch_retries, [], "a finished card's rows are history");
    assert.equal(report.looping.total, 0);

    const calls = readFileSync(record, "utf8")
      .split("\n")
      .filter(Boolean)
      .map((line) => JSON.parse(line));
    const named = calls.filter((args) => args.includes("--identifier"));
    assert.equal(named.length, 1, "exactly one batched read of the locally named refs");
    assert.ok(named[0].includes("T-DONE"));
    for (const args of calls) {
      assert.equal(args.includes("issue") && args.includes("list"), true, args.join(" "));
    }
  });
});

describe("taskctl doctor — evolutions", () => {
  const FROZEN = {
    goal: "reach the goal",
    criteria: ["one", "two", "three"],
    evaluation: { one: "review", two: "review", three: "review" },
    slice_rounds: 4,
    max_rounds: 12,
    frozen_by: "Terry",
    frozen_at: at(120 * MIN),
  };

  const evolution = {
    id: "e-1",
    identifier: "E-1",
    title: "Evolve the thing",
    status: "blocked",
    kind: "evolution",
    delivery_round: 5,
    status_changed_at: at(20 * MIN),
    blocked_at: at(20 * MIN),
    evolution: FROZEN,
    meta: {
      loop_hold_code: "escalation",
      loop_hold_round: "5",
      loop_hold_at: at(20 * MIN),
      loop_hold_e_code: "E2",
      checkpoint_round: "0",
      checkpoint: JSON.stringify({
        round: 5,
        decision: "escalate",
        rationale: "needs a person",
      }),
      round_digest: JSON.stringify({
        round: 4,
        met: 1,
        partial: 1,
        not_met: 1,
        metric: 0.5,
        plan_hash: "abc",
        refs: ["T-1"],
        must_fix: ["tighten two"],
      }),
    },
  };

  const children = [
    {
      id: "c-1",
      identifier: "T-1",
      title: "The abandoned increment",
      status: "canceled",
      parent_id: "e-1",
      meta: { evolution_of: "E-1", plan_round: "4" },
    },
    {
      id: "c-90",
      identifier: "T-90",
      title: "An earlier increment",
      status: "done",
      parent_id: null,
      meta: { evolution_of: "E-1", plan_round: "2" },
    },
    {
      id: "c-91",
      identifier: "T-91",
      title: "Detached but still live",
      status: "todo",
      parent_id: null,
      meta: { evolution_of: "E-1", plan_round: "3" },
    },
  ];

  const draft = {
    id: "e-2",
    identifier: "E-2",
    title: "A draft evolution",
    status: "backlog",
    kind: "evolution",
    delivery_round: 0,
    status_changed_at: at(5 * MIN),
    evolution: {},
    meta: { intake_request: "IN-1" },
  };

  const reviews = {
    "E-1": [
      {
        identifier: "E-1-R3",
        title: "Round 3 review",
        status: "done",
        kind: "review",
        review_of_id: "e-1",
        review_round: 3,
        meta: { review_of: "E-1", review_round: 3 },
      },
      {
        identifier: "E-1-R4",
        title: "Round 4 review",
        status: "done",
        kind: "review",
        review_of_id: "e-1",
        review_round: 4,
        meta: { review_of: "E-1", review_round: 4 },
      },
    ],
  };

  const reports = {
    "E-1-R3": [
      {
        round: 3,
        conclusion: "all met (the older evaluation)",
        acceptance: [
          { text: "one", status: "met" },
          { text: "two", status: "met" },
          { text: "three", status: "met" },
        ],
      },
    ],
    "E-1-R4": [
      {
        round: 4,
        conclusion: "still not there",
        acceptance: [
          { text: "one", status: "met" },
          { text: "two", status: "partial", note: "half way" },
          { text: "three", status: "not_met" },
        ],
      },
    ],
  };

  it("answers the four questions: round, unmet criteria, last evaluation, why it stopped", () => {
    const dir = tempDir();
    const { script, record } = sentinel(dir, {
      tasks: [evolution, draft, ...children],
      reviews,
      reports,
    });
    seedState(dir, { cards: [] });

    const previous = process.env.TP_CALLS;
    process.env.TP_CALLS = record;
    let report;
    try {
      report = doctorReport(optsFor(dir, script), { HOME: dir }, deps());
    } finally {
      if (previous === undefined) delete process.env.TP_CALLS;
      else process.env.TP_CALLS = previous;
    }

    assert.equal(report.evolutions.total, 2);
    const item = report.evolutions.items.find((entry) => entry.ref === "E-1");
    assert.equal(item.round, 5);
    assert.equal(item.max_rounds, 12);
    assert.equal(item.slice_rounds, 4);
    assert.equal(item.remaining, 7);
    assert.equal(item.held, true);
    assert.equal(item.escalated, true);
    assert.equal(item.hold.code, "escalation");
    assert.equal(item.hold.e_code, "E2");
    assert.equal(item.checkpoint.decision, "escalate");
    assert.equal(item.stopped, false, "an escalate is a hold, not a checkpoint stop");
    assert.deepEqual(item.digest.must_fix, ["tighten two"]);
    assert.equal(item.digest.metric, 0.5);
    assert.deepEqual(item.unmet, ["two", "three"], "the newest report decides");
    assert.equal(item.last_review.round, 4);
    assert.equal(item.last_review.conclusion, "still not there");
    assert.deepEqual(item.last_review, {
      round: 4,
      conclusion: "still not there",
      met: 1,
      partial: 1,
      not_met: 1,
    });
    assert.deepEqual(item.increment, {
      attached: 1,
      done: 0,
      canceled: 1,
      terminal: 1,
      open: 0,
    });
    assert.equal(item.no_done, true, "every attached child is finished, none achieved");
    assert.deepEqual(item.history, { total: 2, done: 1, canceled: 0, open: 1 });
    assert.deepEqual(item.orphans, [{ ref: "T-91", status: "todo", round: 3 }]);

    const draftItem = report.evolutions.items.find((entry) => entry.ref === "E-2");
    assert.equal(draftItem.draft, true);

    assert.ok(
      report.attention_reasons.some((reason) => /evolution_no_done: 1/.test(reason)),
      "a none-done increment needs a person",
    );
    assert.ok(report.attention_reasons.some((reason) => /evolution_drafts: 1/.test(reason)));
    assert.ok(report.attention_reasons.some((reason) => /evolution_orphans: 1/.test(reason)));
    assert.equal(
      report.attention_reasons.some((reason) => /evolution_stopped/.test(reason)),
      false,
    );

    // Three bounded read-only calls per evolution, and nothing that writes.
    const argv = readFileSync(record, "utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line));
    const evolutionCalls = argv.filter((args) => {
      const reviewOf = args.indexOf("--review-of");
      const meta = args.indexOf("--meta");
      const get = args.indexOf("get");
      return (
        (reviewOf !== -1 && args[reviewOf + 1] === "E-1") ||
        (meta !== -1 && args[meta + 1] === "evolution_of=E-1") ||
        (get !== -1 && args.includes("issue") && args[get + 1] === "E-1-R4")
      );
    });
    assert.equal(evolutionCalls.length, 3, "history, review list, review report");
    const writeVerbs = new Set(["move", "claim", "deliver", "add", "update", "create", "meta"]);
    const writes = argv.filter((args) => args.some((arg) => writeVerbs.has(arg)));
    assert.deepEqual(writes, [], "the doctor never writes to the board");
  });

  it("shows a stop decision at the current round and a release that cleared it", () => {
    const stopped = {
      ...evolution,
      id: "e-3",
      identifier: "E-3",
      status: "todo",
      delivery_round: 5,
      meta: { checkpoint: JSON.stringify({ round: 5, decision: "stop" }) },
    };
    const dir = tempDir();
    const first = sentinel(dir, { tasks: [stopped], reviews: {}, reports: {} });
    seedState(dir, { cards: [] });
    const report = doctorReport(optsFor(dir, first.script), { HOME: dir }, deps());
    const item = report.evolutions.items.find((entry) => entry.ref === "E-3");
    assert.equal(item.stopped, true);
    assert.equal(item.checkpoint.decision, "stop");
    assert.ok(report.attention_reasons.some((reason) => /evolution_stopped: 1/.test(reason)));

    // The release cleared the decision: the same card no longer reads as stopped.
    const dir2 = tempDir();
    const second = sentinel(dir2, {
      tasks: [{ ...stopped, meta: { checkpoint_round: "4", checkpoint: "" } }],
      reviews: {},
      reports: {},
    });
    seedState(dir2, { cards: [] });
    const released = doctorReport(optsFor(dir2, second.script), { HOME: dir2 }, deps());
    assert.equal(released.evolutions.items[0].stopped, false);
  });

  it("reads a hold a person's later move released as audit, and says released", async () => {
    const releasedCard = {
      ...evolution,
      id: "e-4",
      identifier: "E-4",
      title: "Released evolution",
      status: "todo",
      delivery_round: 13,
      status_changed_at: at(20 * MIN),
      blocked_at: "",
      evolution: { ...FROZEN, max_rounds: 13 },
      meta: {
        loop_hold_code: "evolution_cap",
        loop_hold_round: "13",
        loop_hold_at: at(40 * MIN),
      },
    };
    const dir = tempDir();
    const { script } = sentinel(dir, { tasks: [releasedCard], reviews: {}, reports: {} });
    seedState(dir, { cards: [] });

    const { report, out } = await readDoctor(dir, script);
    const item = report.evolutions.items.find((entry) => entry.ref === "E-4");
    assert.equal(item.held, false, "a move newer than the hold is the person's release");
    assert.equal(item.released, true);
    assert.equal(item.hold.code, "evolution_cap", "the code survives as audit");
    assert.match(out, /released evolution_cap r13/);
    assert.doesNotMatch(out, /hold evolution_cap/);
  });
});

describe("taskctl doctor — the stall watchdog and the runtime directory", () => {
  it("reports the loop's stall records and keeps runtime_tracked informational", () => {
    const dir = tempDir();
    const projectDir = tempDir();
    const tasks = [
      {
        identifier: "T-500",
        title: "Stalled card",
        status: "in_progress",
        project_id: "proj",
        status_changed_at: at(90 * MIN),
        stall: {
          reason: "unknown_stall",
          since: at(90 * MIN),
          next_action: "run taskctl doctor for this card",
          paths: [],
        },
      },
      { identifier: "T-501", title: "Healthy card", status: "in_progress" },
    ];
    const { script } = sentinel(dir, { tasks });
    seedState(dir, { cards: [] });
    const opts = optsFor(dir, script);
    opts.projectsJson = join(dir, "projects.json");
    writeJson(opts.projectsJson, { projects: [{ project: "proj", local_path: projectDir }] });

    const report = doctorReport(opts, { HOME: dir }, deps({
      git: (_cmd, argv) =>
        argv.includes("ls-files") ? ok(".meerkat/T-500/card.md\0") : { status: 1, stdout: "", stderr: "" },
    }));

    assert.deepEqual(report.stalls.cards.map((card) => card.ref), ["T-500"], "only the marked card");
    assert.equal(report.stalls.cards[0].reason, "unknown_stall");
    assert.equal(report.stalls.cards[0].age_ms, 90 * MIN);
    assert.ok(
      report.attention_reasons.some((reason) => /stalls: 1/.test(reason)),
      "a stalled card is an attention reason",
    );
    assert.deepEqual(
      report.runtime_tracked.map((entry) => entry.project),
      ["proj"],
      "a tracked .meerkat/ path is reported",
    );
    assert.equal(report.runtime_tracked[0].count, 1);
    assert.deepEqual(report.runtime_tracked[0].paths, [".meerkat/T-500/card.md"]);
    assert.equal(
      report.attention_reasons.some((reason) => /runtime/.test(reason)),
      false,
      "runtime_tracked is informational: it never adds attention",
    );
  });

  it("reports nothing when no card carries a stall and nothing is tracked", () => {
    const dir = tempDir();
    const { script } = sentinel(dir, { tasks: [{ identifier: "T-600", status: "in_progress" }] });
    seedState(dir, { cards: [] });
    const report = doctorReport(optsFor(dir, script), { HOME: dir }, deps());
    assert.deepEqual(report.stalls.cards, []);
    assert.equal(report.stalls.total, 0);
    assert.deepEqual(report.runtime_tracked, [], "no project map, no probe");
    assert.equal(report.attention_reasons.some((reason) => /stalls/.test(reason)), false);
  });

  it("still reports the stall reasons the chat's reminder scope excludes", () => {
    // The chat console keeps a human-reminder allowlist (TP-0402); the doctor is
    // the full inspection and must keep reading every reason the watchdog wrote.
    const dir = tempDir();
    const tasks = [
      {
        identifier: "T-510",
        status: "in_review",
        kind: "review",
        status_changed_at: at(90 * MIN),
        stall: { reason: "review_unapplied", since: at(90 * MIN), next_action: "check the loop log", paths: [] },
      },
      {
        identifier: "T-511",
        status: "blocked",
        blocked_reason: "dependency",
        status_changed_at: at(90 * MIN),
        stall: { reason: "blocked_dependency", since: at(90 * MIN), next_action: "clear the blocker", paths: [] },
      },
    ];
    const { script } = sentinel(dir, { tasks });
    seedState(dir, { cards: [] });
    const report = doctorReport(optsFor(dir, script), { HOME: dir }, deps());
    assert.deepEqual(
      report.stalls.cards.map((card) => card.reason).sort(),
      ["blocked_dependency", "review_unapplied"],
      "the doctor is not limited by the chat's allowlist",
    );
    assert.equal(report.stalls.total, 2);
  });

  it("surfaces dependency_stall and upgrades stale todo unknown_stall with canceled-blocker advice (TP-0859)", async () => {
    const dir = tempDir();
    seedState(dir);
    seedScanRole(dir);
    const { script } = sentinelApi(dir, {
      tasks: [
        { id: "id-c1", identifier: "QM-0995", title: "Canceled root", status: "canceled" },
        {
          id: "id-t1",
          identifier: "QM-0971",
          title: "Explicit dependency stall",
          status: "todo",
          status_changed_at: at(120 * MIN),
          stall: {
            reason: "dependency_stall",
            since: at(120 * MIN),
            next_action: "blocked by QM-0995 (canceled); remove the `blocks` edge or reopen the canceled blocker",
            blockers: [{ ref: "QM-0995", status: "canceled" }],
            needs_human: true,
            paths: [],
          },
        },
        {
          id: "id-t2",
          identifier: "QM-0972",
          title: "Legacy unknown_stall on dependency-blocked todo",
          status: "todo",
          status_changed_at: at(90 * MIN),
          stall: {
            reason: "unknown_stall",
            since: at(90 * MIN),
            next_action: "nothing has dispatched this card; check its assignee and the project map with `taskctl doctor`, then let the poll pick it up",
            paths: [],
          },
        },
        { id: "id-r1", identifier: "QM-1000", title: "Ready work", status: "todo" },
      ],
      candidates: [{ identifier: "QM-1000", reason: "ready" }],
      relations: {
        "QM-0971": [{ id: 359, type: "blocks", source: "id-c1", target: "id-t1" }],
        "QM-0972": [{ id: 360, type: "blocks", source: "id-t1", target: "id-t2" }],
      },
    });

    const { report, out } = await readDoctor(dir, script);
    const first = report.stalls.cards.find((card) => card.ref === "QM-0971");
    const second = report.stalls.cards.find((card) => card.ref === "QM-0972");
    assert.equal(first.reason, "dependency_stall");
    assert.match(first.next_action, /QM-0995\s*\(canceled\)/);
    assert.match(first.next_action, /remove the `blocks` edge or reopen/i);
    assert.doesNotMatch(first.next_action, /check its assignee/i);
    assert.equal(second.reason, "dependency_stall", "stale todo unknown_stall is reclassified using dispatch roots");
    assert.match(second.next_action, /QM-0995\s*\(canceled\)/);
    assert.match(second.next_action, /remove the `blocks` edge or reopen/i);
    assert.doesNotMatch(second.next_action, /check its assignee/i);
    assert.match(out, /QM-0971\s+dependency_stall/);
    assert.match(out, /QM-0972\s+dependency_stall/);
  });
});

describe("taskctl doctor — TP-0799 orphaned and leaked child processes", () => {
  it("reports leaked session records and untracked OS agent children under orphaned_children and raises attention", async () => {
    const dir = tempDir();
    const { script } = sentinel(dir, { tasks: [{ identifier: "T-799", status: "in_progress" }] });
    seedState(dir, { cards: [] });
    writeJson(join(dir, "sessions.state.json"), {
      version: 3,
      poolPid: 4242,
      phase: "running",
      heartbeatAt: new Date(NOW).toISOString(),
      projects: {
        "worker:T-799:r1": {
          kind: "worker-session",
          actorKind: "claude",
          card: "T-799",
          cwd: "/tmp/wt-1",
          pid: 5001,
          pidStart: "tok-5001",
          status: "running",
          closedAt: null,
        },
        "worker:T-700:r1": {
          kind: "worker-session",
          actorKind: "claude",
          card: "T-700",
          cwd: "/tmp/wt-leaked",
          pid: 5002,
          pidStart: "tok-5002",
          leaked: true,
          leakedAt: at(15 * MIN),
          closeMethod: "leaked",
          lastCloseError: "child did not exit after SIGKILL",
          closedAt: at(15 * MIN),
        },
      },
    });

    const livePids = new Set([4242, 5001, 5002, 5003]);
    const listChildProcesses = (ppid) => {
      if (ppid !== 4242) return [];
      return [
        // Tracked active worker -> must NOT be flagged.
        { pid: 5001, ppid: 4242, command: "claude -p --input-format stream-json --output-format stream-json" },
        // Already reported in leaked -> must NOT be double-counted in untracked.
        { pid: 5002, ppid: 4242, command: "claude -p --input-format stream-json --output-format stream-json" },
        // Untracked orphaned claude child -> MUST be flagged in untracked.
        { pid: 5003, ppid: 4242, command: "claude -p --input-format stream-json --output-format stream-json --resume old" },
        // Unrelated non-agent child -> must NOT be flagged.
        { pid: 5004, ppid: 4242, command: "git status --porcelain" },
      ];
    };

    const opts = optsFor(dir, script);
    const customDeps = deps({
      isAlive: (pid) => livePids.has(pid),
      startToken: (pid) => (pid === 5002 ? "tok-5002" : null),
      listChildProcesses,
    });

    const report = doctorReport(opts, { HOME: dir }, customDeps);
    assert.equal(report.orphaned_children.total, 2);
    assert.equal(report.orphaned_children.leaked.length, 1);
    assert.equal(report.orphaned_children.leaked[0].pid, 5002);
    assert.equal(report.orphaned_children.leaked[0].kind, "leaked");
    assert.equal(report.orphaned_children.leaked[0].alive, true);
    assert.equal(report.orphaned_children.untracked.length, 1);
    assert.equal(report.orphaned_children.untracked[0].pid, 5003);
    assert.equal(report.attention, true);
    assert.ok(
      report.attention_reasons.includes("orphaned_children: 2"),
      `expected orphaned_children: 2 in ${JSON.stringify(report.attention_reasons)}`,
    );

    // Human output includes the orphans summary line.
    let stdout = "";
    const exitCode = await main(
      ["--state", opts.state, "--log", opts.log, "--cli", opts.cli, "--agent", "alice"],
      { HOME: dir },
      customDeps,
      { out: (chunk) => (stdout += chunk), err: () => {} },
    );
    assert.equal(exitCode, 0);
    assert.match(stdout, /orphans\s+2 orphaned\/leaked child process\(es\) \(leaked 1, untracked 1\)/);
    assert.match(stdout, /orphaned_children: 2/);

    // Supervisor health/status probe reports the same orphaned_children breakdown.
    const sup = probeSupervisor(opts, customDeps);
    assert.equal(sup.orphaned_children.total, 2);
    assert.equal(sup.orphaned_children.leaked.length, 1);
    assert.equal(sup.orphaned_children.untracked.length, 1);
  });

  it("reports orphaned_children.total === 0 and stays quiet when all agent children are tracked", () => {
    const dir = tempDir();
    const { script } = sentinel(dir, { tasks: [] });
    seedState(dir, { cards: [] });
    writeJson(join(dir, "sessions.state.json"), {
      version: 3,
      poolPid: 4242,
      phase: "running",
      heartbeatAt: new Date(NOW).toISOString(),
      projects: {
        "worker:T-800:r1": {
          kind: "worker-session",
          actorKind: "claude",
          card: "T-800",
          cwd: "/tmp/wt-ok",
          pid: 6001,
          pidStart: "tok-6001",
          status: "running",
          closedAt: null,
        },
      },
    });

    const report = doctorReport(
      optsFor(dir, script),
      { HOME: dir },
      deps({
        isAlive: (pid) => pid === 4242 || pid === 6001,
        listChildProcesses: () => [
          { pid: 6001, ppid: 4242, command: "claude -p --input-format stream-json --output-format stream-json" },
          { pid: 6002, ppid: 4242, command: "taskctl issue list --json" },
        ],
      }),
    );
    assert.equal(report.orphaned_children.total, 0);
    assert.deepEqual(report.orphaned_children.leaked, []);
    assert.deepEqual(report.orphaned_children.untracked, []);
    assert.equal(
      report.attention_reasons.some((reason) => reason.startsWith("orphaned_children")),
      false,
    );
  });

  it("does not misreport healthy idle shared JSON-RPC servers listed in managedPids as orphaned_children", () => {
    const dir = tempDir();
    const { script } = sentinel(dir, { tasks: [] });
    seedState(dir, { cards: [] });
    writeJson(join(dir, "sessions.state.json"), {
      version: 3,
      poolPid: 4242,
      phase: "running",
      heartbeatAt: new Date(NOW).toISOString(),
      managedPids: [5555, 5556],
      projects: {
        // Logical sessions were closed/evicted (pid=null), while shared servers stay idle.
        "worker:T-801:r1": {
          kind: "worker-session",
          actorKind: "codex",
          card: "T-801",
          cwd: "/tmp/wt-codex",
          pid: null,
          pidStart: null,
          status: "idle",
          closedAt: at(5 * MIN),
        },
      },
    });

    const customDeps = deps({
      isAlive: (pid) => pid === 4242 || pid === 5555 || pid === 5556,
      listChildProcesses: (ppid) =>
        ppid === 4242
          ? [
              { pid: 5555, ppid: 4242, command: "codex app-server --listen stdio://" },
              { pid: 5556, ppid: 4242, command: "agy acp --stdio" },
            ]
          : [],
    });

    const opts = optsFor(dir, script);
    const report = doctorReport(opts, { HOME: dir }, customDeps);
    assert.equal(report.orphaned_children.total, 0);
    assert.deepEqual(report.orphaned_children.leaked, []);
    assert.deepEqual(report.orphaned_children.untracked, []);
    assert.equal(
      report.attention_reasons.some((reason) => reason.startsWith("orphaned_children")),
      false,
    );

    const sup = probeSupervisor(opts, customDeps);
    assert.equal(sup.orphaned_children.total, 0);
    assert.deepEqual(sup.orphaned_children.leaked, []);
    assert.deepEqual(sup.orphaned_children.untracked, []);
  });

  it("reports leaked:server tombstone written by failed pool.stop() under orphaned_children and raises attention", () => {
    const dir = tempDir();
    const { script } = sentinel(dir, { tasks: [] });
    seedState(dir, { cards: [] });
    writeJson(join(dir, "sessions.state.json"), {
      version: 3,
      poolPid: null,
      phase: "stopped",
      heartbeatAt: new Date(NOW).toISOString(),
      managedPids: [],
      projects: {
        "leaked:server:codex:5555": {
          actorKind: "codex",
          cwd: "/tmp/pool-cwd",
          pid: 5555,
          pidStart: "tok-5555",
          leaked: true,
          dropped: true,
          leakedAt: at(2 * MIN),
          closeMethod: "leaked",
          lastCloseError: "codex[server] did not exit after SIGTERM and SIGKILL",
          closedAt: at(2 * MIN),
        },
      },
    });

    const customDeps = deps({
      isAlive: (pid) => pid === 5555,
      startToken: (pid) => (pid === 5555 ? "tok-5555" : null),
      listChildProcesses: () => [],
    });

    const opts = optsFor(dir, script);
    const report = doctorReport(opts, { HOME: dir }, customDeps);
    assert.equal(report.orphaned_children.total, 1);
    assert.equal(report.orphaned_children.leaked.length, 1);
    assert.equal(report.orphaned_children.leaked[0].key, "leaked:server:codex:5555");
    assert.equal(report.orphaned_children.leaked[0].pid, 5555);
    assert.equal(report.orphaned_children.leaked[0].alive, true);
    assert.equal(report.attention, true);
    assert.ok(report.attention_reasons.includes("orphaned_children: 1"));

    const sup = probeSupervisor(opts, customDeps);
    assert.equal(sup.orphaned_children.total, 1);
    assert.equal(sup.orphaned_children.leaked[0].key, "leaked:server:codex:5555");
  });

  it("exposes leaked_processes delta (live children vs running sessions) in doctor JSON and human output even when all children are in managedPids", async () => {
    const dir = tempDir();
    const { script } = sentinel(dir, { tasks: [] });
    seedState(dir, { cards: [] });
    writeJson(join(dir, "sessions.state.json"), {
      version: 3,
      poolPid: 4001,
      phase: "running",
      heartbeatAt: new Date(NOW).toISOString(),
      managedPids: [5101, 5102, 5103],
      projects: {
        "worker:T-1:r1": {
          kind: "worker-session",
          actorKind: "claude",
          card: "T-1",
          cwd: "/tmp/wt-1",
          worktree: dir,
          pid: 5101,
          pidStart: "tok-5101",
          status: "running",
        },
        "worker:T-2:r1": {
          kind: "worker-session",
          actorKind: "claude",
          card: "T-2",
          cwd: "/tmp/wt-2",
          worktree: dir,
          pid: 5102,
          pidStart: "tok-5102",
          status: "idle",
        },
        "worker:T-3:r1": {
          kind: "worker-session",
          actorKind: "claude",
          card: "T-3",
          cwd: "/tmp/wt-3",
          worktree: dir,
          pid: 5103,
          pidStart: "tok-5103",
          status: "idle",
        },
      },
    });

    const customDeps = deps({
      isAlive: (pid) => pid === 4001 || pid === 5101 || pid === 5102 || pid === 5103,
      startToken: (pid) => `tok-${pid}`,
      listChildProcesses: (ppid) =>
        ppid === 4001
          ? [
              { pid: 5101, ppid: 4001, command: "claude -p --input-format stream-json" },
              { pid: 5102, ppid: 4001, command: "claude -p --input-format stream-json" },
              { pid: 5103, ppid: 4001, command: "claude -p --input-format stream-json" },
            ]
          : [],
    });

    const opts = optsFor(dir, script);
    const report = doctorReport(opts, { HOME: dir }, customDeps);
    assert.equal(report.orphaned_children.total, 0);
    assert.equal(report.orphaned_children.live_children, 3);
    assert.equal(report.orphaned_children.running_sessions, 1);
    assert.equal(report.orphaned_children.excess_children, 2);
    assert.equal(report.orphaned_children.leaked_processes, 2);
    assert.ok(
      report.attention_reasons.includes("excess_children: 2"),
      `expected excess_children: 2 in ${JSON.stringify(report.attention_reasons)}`,
    );
    assert.deepEqual(
      report.orphaned_children.excess.map((item) => item.pid).sort((a, b) => a - b),
      [5102, 5103],
    );

    let stdout = "";
    await main(
      ["--state", join(dir, "state.json"), "--config", join(dir, "config.env"), "--cli", script],
      { HOME: dir },
      customDeps,
      { out: (chunk) => { stdout += chunk; }, err: () => {} },
    );
    assert.match(stdout, /leaked processes: 2 \(live children 3, running sessions 1\)/);
    assert.match(stdout, /pid 5102\s+excess\s+ppid 4001/);
    assert.match(stdout, /pid 5103\s+excess\s+ppid 4001/);
    assert.match(stdout, /excess_children: 2/);
  });

  it("does not allow managedPids to hide detached per-session claude children in doctor and lists their PID details (TP-0843)", async () => {
    const dir = tempDir();
    const { script } = sentinel(dir, { tasks: [] });
    seedState(dir, { cards: [] });
    writeJson(join(dir, "sessions.state.json"), {
      version: 3,
      poolPid: 4010,
      phase: "running",
      heartbeatAt: new Date(NOW).toISOString(),
      // Simulates the v0.5.4 bug: detached claude children stayed in managedPids without projects entries.
      managedPids: [6101, 6102, 6103],
      projects: {
        "worker:T-ALIVE:r1": {
          kind: "worker-session",
          actorKind: "claude",
          card: "T-ALIVE",
          cwd: "/tmp/wt-alive",
          worktree: dir,
          pid: 6101,
          pidStart: "tok-6101",
          status: "running",
        },
      },
    });

    const customDeps = deps({
      isAlive: (pid) => [4010, 6101, 6102, 6103].includes(pid),
      startToken: (pid) => `tok-${pid}`,
      listChildProcesses: (ppid) =>
        ppid === 4010
          ? [
              { pid: 6101, ppid: 4010, command: "claude -p --input-format stream-json --output-format stream-json" },
              { pid: 6102, ppid: 4010, command: "claude -p --input-format stream-json --output-format stream-json --resume ghost-1" },
              { pid: 6103, ppid: 4010, command: "claude -p --input-format stream-json --output-format stream-json --resume ghost-2" },
            ]
          : [],
    });

    const opts = optsFor(dir, script);
    const report = doctorReport(opts, { HOME: dir }, customDeps);
    assert.equal(report.orphaned_children.total, 2, "detached claude children must not be hidden by managedPids");
    assert.deepEqual(
      report.orphaned_children.untracked.map((item) => item.pid).sort((a, b) => a - b),
      [6102, 6103],
    );
    assert.equal(report.orphaned_children.excess_children, 2);
    assert.equal(report.attention, true);
    assert.ok(report.attention_reasons.includes("orphaned_children: 2"));
    assert.ok(report.attention_reasons.includes("excess_children: 2"));

    let stdout = "";
    await main(
      ["--state", join(dir, "state.json"), "--config", join(dir, "config.env"), "--cli", script],
      { HOME: dir },
      customDeps,
      { out: (chunk) => { stdout += chunk; }, err: () => {} },
    );
    assert.match(stdout, /pid 6102\s+untracked\s+ppid 4010.*ghost-1/);
    assert.match(stdout, /pid 6103\s+untracked\s+ppid 4010.*ghost-2/);
  });

  it("surfaces orphan-session recovery/escalation trail and dual-condition orphaned rows in doctor JSON and human output (TP-0829)", async () => {
    const dir = tempDir();
    const { script } = sentinel(dir, {
      tasks: [
        {
          id: "t-829-1",
          identifier: "T-829-1",
          title: "Stalled worker past 30m idle + stale heartbeat",
          status: "in_progress",
          heartbeat_at: at(25 * MIN),
          claimed_at: at(50 * MIN),
          delivery_round: 1,
        },
        {
          id: "t-829-2",
          identifier: "T-829-2",
          title: "Escalated after 2 orphan recoveries",
          status: "blocked",
          blocked_reason: "decision",
          delivery_round: 1,
          status_changed_at: at(5 * MIN),
          meta: { loop_hold_code: "ORPHAN_RECOVERY_EXHAUSTED" },
        },
      ],
    });
    seedState(dir, {
      cards: [
        {
          id: "T-829-1-worker",
          card: "T-829-1",
          role: "worker",
          worker_key: "worker:T-829-1:r1",
          target_dir: "/tmp/wt-829-1",
          status: "processing",
          claimedAt: at(50 * MIN),
        },
      ],
    });
    writeJson(join(dir, "sessions.state.json"), {
      version: 3,
      poolPid: process.pid,
      phase: "running",
      heartbeatAt: new Date(NOW).toISOString(),
      projects: {
        "worker:T-829-1:r1": {
          kind: "worker-session",
          card: "T-829-1",
          cwd: "/tmp/wt-829-1",
          pid: 9876,
          pidStart: "tok-9876",
          startedAt: at(50 * MIN),
          lastActivityAt: at(40 * MIN),
          lastUsedAt: at(40 * MIN),
          lastHeartbeatAt: at(5_000),
          status: "running",
        },
      },
    });
    writeJson(join(dir, "orphan-recoveries.json"), {
      version: 1,
      cards: {
        "T-829-1": { card: "T-829-1", round: 1, count: 1, max_recoveries: 2, escalated: false, last_action: "reaped_resumed", last_at: at(55 * MIN) },
        "T-829-2": { card: "T-829-2", round: 1, count: 2, max_recoveries: 2, escalated: true, escalated_at: at(5 * MIN), last_action: "escalated", last_at: at(5 * MIN) },
      },
      events: [
        {
          at: at(55 * MIN),
          card: "T-829-1",
          round: 1,
          action: "reaped_resumed",
          pid: 9870,
          signal_path: "sigterm",
          board_status: "in_progress",
          heartbeat_age_ms: 20 * MIN,
          idle_ms: 35 * MIN,
          recovery_count: 1,
          max_recoveries: 2,
          reason: "stalled #1",
        },
        {
          at: at(5 * MIN),
          card: "T-829-2",
          round: 1,
          action: "escalated",
          pid: 9871,
          signal_path: "sigkill",
          board_status: "in_progress",
          heartbeat_age_ms: 25 * MIN,
          idle_ms: 40 * MIN,
          recovery_count: 2,
          max_recoveries: 2,
          reason: "orphan recovery limit exceeded (2/2)",
        },
      ],
    });

    const customDeps = deps({ isAlive: (pid) => pid === process.pid || pid === 9876 });
    const opts = optsFor(dir, script);
    const report = doctorReport(opts, { HOME: dir }, customDeps);

    assert.equal(report.orphan_recovery.total_events, 2);
    assert.equal(report.orphan_recovery.recovered, 1);
    assert.equal(report.orphan_recovery.escalated, 1);
    assert.equal(report.orphan_recovery.recent[0].card, "T-829-2");
    assert.equal(report.orphan_recovery.recent[0].action, "escalated");

    const orphaned = report.looping.orphaned.find((r) => r.ref === "T-829-1");
    assert.ok(orphaned, "dual-condition stalled session appears under looping.orphaned before 2h");
    assert.equal(orphaned.orphan_recoveries, 1);
    assert.equal(orphaned.max_orphan_recoveries, 2);
    assert.ok(orphaned.idle_ms >= 30 * MIN);
    assert.ok(orphaned.heartbeat_age_ms >= 20 * MIN);

    const held = report.looping.held.find((r) => r.ref === "T-829-2");
    assert.ok(held, "escalated card appears under looping.held");
    assert.equal(held.code, "ORPHAN_RECOVERY_EXHAUSTED");

    let text = "";
    const code = await main(
      ["--state", opts.state, "--log", opts.log, "--cli", opts.cli, "--agent", "alice"],
      { HOME: dir },
      customDeps,
      { out: (chunk) => { text += chunk; }, err: () => {} },
    );
    assert.equal(code, 0);
    assert.match(text, /orphan-rec\s+2 event\(s\)/);
    assert.match(text, /T-829-2\s+escalated/);
    assert.match(text, /recoveries 1\/2/);
  });

  it("exposes host.disk_paused and disk watermarks on supervisor.host (TP-0828)", () => {
    const dir = tempDir();
    const { script } = sentinel(dir, { tasks: [] });
    seedState(dir, { cards: [] });
    const opts = { ...optsFor(dir, script), diskPauseFreeGb: 2, diskResumeFreeGb: 4 };
    const report = doctorReport(opts, { HOME: dir }, deps({ diskFreeGb: 1.1 }));
    assert.equal(report.supervisor.host.disk_free_gb, 1.1);
    assert.equal(report.supervisor.host.disk_pause_free_gb, 2);
    assert.equal(report.supervisor.host.disk_resume_free_gb, 4);
    assert.equal(report.supervisor.host.disk_paused, true);
  });

  it("guards shared target_dir lookups in looping.orphaned by card and role ownership (TP-0829)", () => {
    const dir = tempDir();
    const sharedDir = join(dir, "shared-repo");
    mkdirSync(sharedDir, { recursive: true });
    const { script } = sentinel(dir, {
      tasks: [
        {
          id: "t-shared-stalled",
          identifier: "T-SHARED-STALLED",
          title: "Stalled row without worker_key in shared workspace",
          status: "in_progress",
          heartbeat_at: at(45 * MIN),
          claimed_at: at(60 * MIN),
          delivery_round: 1,
        },
        {
          id: "t-shared-active",
          identifier: "T-SHARED-ACTIVE",
          title: "Active card sharing the same cwd",
          status: "in_progress",
          heartbeat_at: at(1 * MIN),
          claimed_at: at(180 * MIN),
          delivery_round: 1,
        },
        {
          id: "t-shared-review",
          identifier: "T-SHARED-REVIEW",
          title: "Stalled review sharing the same worktree",
          status: "in_progress",
          heartbeat_at: at(45 * MIN),
          claimed_at: at(60 * MIN),
          delivery_round: 1,
        },
      ],
    });
    seedState(dir, {
      cards: [
        {
          id: "T-SHARED-STALLED-worker",
          card: "T-SHARED-STALLED",
          role: "worker",
          target_dir: sharedDir,
          status: "processing",
          claimedAt: at(60 * MIN),
        },
        {
          id: "T-SHARED-ACTIVE-worker",
          card: "T-SHARED-ACTIVE",
          role: "worker",
          target_dir: sharedDir,
          status: "processing",
          claimedAt: at(180 * MIN),
        },
        {
          id: "T-SHARED-REVIEW-reviewer",
          card: "T-SHARED-REVIEW",
          role: "reviewer",
          target_dir: sharedDir,
          status: "processing",
          claimedAt: at(60 * MIN),
        },
      ],
    });
    writeJson(join(dir, "sessions.state.json"), {
      version: 3,
      poolPid: process.pid,
      phase: "running",
      heartbeatAt: new Date(NOW).toISOString(),
      projects: {
        // Active card's session record is >2h old (past STALE_CLAIM_FALLBACK_MS),
        // but belongs ONLY to T-SHARED-ACTIVE, never T-SHARED-STALLED.
        "worker:T-SHARED-ACTIVE:r1": {
          kind: "worker-session",
          role: "worker",
          card: "T-SHARED-ACTIVE",
          cwd: sharedDir,
          pid: 7101,
          startedAt: at(180 * MIN),
          lastActivityAt: at(1 * MIN),
          status: "running",
        },
        "worker:T-SHARED-REVIEW:r1": {
          kind: "worker-session",
          role: "reviewer",
          card: "T-SHARED-REVIEW",
          cwd: sharedDir,
          pid: 7102,
          startedAt: at(60 * MIN),
          lastActivityAt: at(45 * MIN),
          status: "running",
        },
      },
    });
    const customDeps = deps({ isAlive: (pid) => pid === process.pid || pid === 7101 || pid === 7102 });
    const report = doctorReport(optsFor(dir, script), { HOME: dir }, customDeps);

    assert.equal(
      report.looping.orphaned.some((r) => r.ref === "T-SHARED-STALLED"),
      false,
      "stalled row without its own record must never borrow another card's session via shared target_dir",
    );
    const activeEntry = report.looping.orphaned.find((r) => r.ref === "T-SHARED-ACTIVE");
    assert.ok(activeEntry, "T-SHARED-ACTIVE resolves to its own worker record");
    assert.equal(activeEntry.owner, "worker:T-SHARED-ACTIVE:r1");
    assert.equal(activeEntry.pid, 7101);
    const reviewEntry = report.looping.orphaned.find((r) => r.ref === "T-SHARED-REVIEW");
    assert.ok(reviewEntry, "T-SHARED-REVIEW resolves to its own reviewer record in the shared worktree");
    assert.equal(reviewEntry.owner, "worker:T-SHARED-REVIEW:r1");
    assert.equal(reviewEntry.pid, 7102);
  });
});

describe("taskctl doctor — TP-0826 host disk monitoring (read-only)", () => {
  const GIB = 1024 * 1024 * 1024;

  it("exposes host disk free space, threshold, and low-watermark status in doctor --json and raises attention when low", async () => {
    const dir = tempDir();
    const { script, record } = sentinel(dir, { tasks: [] });
    seedState(dir, { cards: [] });
    const sentinelFile = join(dir, "keep-me.tmp");
    writeFileSync(sentinelFile, "host-file-untouched", "utf8");

    const lowDisk = { path: dir, free_bytes: 2 * GIB, total_bytes: 100 * GIB };
    const out = [];
    const code = await main(
      [
        "--json",
        "--state", join(dir, "state.json"),
        "--log", join(dir, "supervisor.log"),
        "--config", join(dir, "config.env"),
        "--actor-kind", "claude",
        "--home", dir,
        "--cli", script,
      ],
      { HOME: dir, TP_CALLS: record, MEERKAT_TASKPANEL_DISK_WARN_FREE_GB: "10" },
      deps({ disk: lowDisk }),
      { out: (text) => out.push(text), err: () => {} },
    );
    assert.equal(code, 0);
    const report = JSON.parse(out.join(""));
    assert.equal(report.read_only, true);
    assert.equal(report.host.disk_path, dir);
    assert.equal(report.host.disk_free_bytes, 2 * GIB);
    assert.equal(report.host.disk_free_gb, 2);
    assert.equal(report.host.disk_total_gb, 100);
    assert.equal(report.host.disk_warn_free_gb, 10);
    assert.equal(report.host.disk_low, true);
    assert.equal(report.host.disk_status, "low");
    assert.deepEqual(report.supervisor.host, report.host);
    assert.equal(report.attention, true);
    assert.ok(
      report.attention_reasons.some((reason) => reason.startsWith("host_disk:")),
      `expected host_disk attention reason in ${JSON.stringify(report.attention_reasons)}`,
    );

    // Human report includes disk warning and strictly read-only inspection directions.
    const humanOut = [];
    await main(
      [
        "--state", join(dir, "state.json"),
        "--log", join(dir, "supervisor.log"),
        "--config", join(dir, "config.env"),
        "--actor-kind", "claude",
        "--home", dir,
        "--cli", script,
      ],
      { HOME: dir, TP_CALLS: record, MEERKAT_TASKPANEL_DISK_WARN_FREE_GB: "10" },
      deps({ disk: lowDisk }),
      { out: (text) => humanOut.push(text), err: () => {} },
    );
    const human = humanOut.join("");
    assert.match(human, /host\s+disk 2 GB free \(warn < 10 GB\) — LOW/);
    assert.match(human, /read-only alert \(no automatic host cleanup\)/);
    assert.match(human, /worktree/i);

    // Strictly read-only: host sentinel file untouched and no board writes.
    assert.equal(readFileSync(sentinelFile, "utf8"), "host-file-untouched");
  });

  it("reports ok when free space meets threshold, unknown when unreadable, disabled at 0, and reads real host volume by default", () => {
    const dir = tempDir();
    const { script } = sentinel(dir, { tasks: [] });
    seedState(dir, { cards: [] });
    const opts = optsFor(dir, script);

    const healthy = doctorReport(opts, { HOME: dir }, deps({
      disk: { path: dir, free_bytes: 20 * GIB, total_bytes: 100 * GIB },
    }));
    assert.equal(healthy.host.disk_low, false);
    assert.equal(healthy.host.disk_status, "ok");
    assert.equal(healthy.attention_reasons.some((r) => r.startsWith("host_disk:")), false);

    const unknown = doctorReport(opts, { HOME: dir }, deps({ disk: null }));
    assert.equal(unknown.host.disk_low, false);
    assert.equal(unknown.host.disk_status, "unknown");
    assert.equal(unknown.host.disk_free_bytes, null);
    assert.equal(unknown.attention_reasons.some((r) => r.startsWith("host_disk:")), false);

    const disabledOpts = parseArgs(
      [
        "--state", join(dir, "state.json"),
        "--log", join(dir, "supervisor.log"),
        "--config", join(dir, "config.env"),
        "--actor-kind", "claude",
        "--home", dir,
        "--cli", script,
      ],
      { HOME: dir, MEERKAT_TASKPANEL_DISK_WARN_FREE_GB: "0" },
    );
    const disabled = doctorReport(disabledOpts, { HOME: dir }, deps({
      disk: { path: dir, free_bytes: 1024, total_bytes: 100 * GIB },
    }));
    assert.equal(disabled.host.disk_warn_free_gb, 0);
    assert.equal(disabled.host.disk_low, false);
    assert.equal(disabled.host.disk_status, "disabled");

    // Live statfsSync path (no disk injection): real host bytes reported.
    const live = doctorReport(opts, { HOME: dir }, deps());
    assert.equal(typeof live.host.disk_free_bytes, "number");
    assert.equal(typeof live.host.disk_free_gb, "number");
    assert.equal(typeof live.host.disk_warn_free_gb, "number");
    assert.equal(typeof live.host.disk_low, "boolean");
  });
});

describe("taskctl doctor — TP-0854 orphaned non-claude descendants with process name and start time", () => {
  it("counts non-claude descendants in orphaned_children with process_name and started_at in both JSON and human output", async () => {
    const dir = tempDir();
    const { script } = sentinel(dir, { tasks: [] });
    seedState(dir, { cards: [] });
    const retiredTok = "deadbeef-1234-4567-89ab-0123456789ab";
    const startedPytest = "2026-01-01T00:00:00.000Z";
    const startedDocker = "2025-12-31T23:55:00.000Z";

    writeJson(join(dir, "sessions.state.json"), {
      version: 3,
      poolPid: process.pid,
      phase: "running",
      heartbeatAt: new Date(NOW).toISOString(),
      retiredTokens: [
        { token: retiredTok, key: "worker:TP-854:r1", card: "TP-854", pid: 8100, retiredAt: at(10 * MIN) },
      ],
      activeTokens: [],
      projects: {
        "worker:TP-854:r1": {
          kind: "worker-session",
          actorKind: "claude",
          card: "TP-854",
          pid: 8100,
          pidStart: "2025-12-31T23:50:00.000Z",
          leaked: true,
          leakedAt: at(5 * MIN),
          closedAt: at(5 * MIN),
        },
      },
    });

    const customDeps = deps({
      isAlive: (pid) => [process.pid, 8100, 8101, 8102].includes(pid),
      startToken: (pid) => {
        if (pid === 8100) return "2025-12-31T23:50:00.000Z";
        if (pid === 8101) return startedPytest;
        if (pid === 8102) return startedDocker;
        return null;
      },
      listChildProcesses: () => [],
      listProcessTable: () => [
        { pid: 1, ppid: 0, pgid: 1, pidStart: null, command: "/sbin/launchd" },
        { pid: 8100, ppid: process.pid, pgid: 8100, pidStart: "2025-12-31T23:50:00.000Z", command: "claude -p --input-format stream-json --output-format stream-json" },
        { pid: 8101, ppid: 8100, pgid: 8101, pidStart: startedPytest, command: "/usr/bin/pytest -q" },
      ],
      findEnvTokenProcesses: (tokens) =>
        tokens.includes(retiredTok)
          ? [
              {
                pid: 8102,
                ppid: 1,
                pgid: 8102,
                pidStart: startedDocker,
                token: retiredTok,
                command: "/usr/local/bin/docker buildx build .",
                processName: "docker",
                startedAt: startedDocker,
              },
            ]
          : [],
    });

    const report = doctorReport(optsFor(dir, script), { HOME: dir }, customDeps);
    assert.equal(report.orphaned_children.leaked.length, 1);
    assert.equal(report.orphaned_children.descendants.length, 2);
    assert.equal(report.orphaned_children.total, 3);
    assert.ok(report.attention_reasons.includes("orphaned_children: 3"));

    const byPid = new Map(report.orphaned_children.descendants.map((d) => [d.pid, d]));
    assert.equal(byPid.get(8101).process_name, "pytest");
    assert.equal(byPid.get(8101).started_at, startedPytest);
    assert.equal(byPid.get(8102).process_name, "docker");
    assert.equal(byPid.get(8102).started_at, startedDocker);

    let human = "";
    const exit = await main(
      [
        "--state", join(dir, "state.json"),
        "--log", join(dir, "supervisor.log"),
        "--config", join(dir, "config.env"),
        "--cli", script,
        "--agent", "alice",
        "--actor-kind", "claude",
        "--home", dir,
      ],
      { HOME: dir },
      customDeps,
      { out: (text) => (human += text), err: () => {} },
    );
    assert.equal(exit, 0);
    assert.match(human, /descendants 2/);
    assert.match(human, /pid 8101\s+descendant\s+pytest\s+started 2026-01-01T00:00:00\.000Z/);
    assert.match(human, /pid 8102\s+descendant\s+docker\s+started 2025-12-31T23:55:00\.000Z/);
  });
});

describe("taskctl doctor — TP-0854 live worker vs stale_heartbeat metric (A5)", () => {
  it("keeps live worker counted live while surfacing expired heartbeat under stale_heartbeat", async () => {
    const dir = tempDir();
    const { script } = sentinel(dir, {
      tasks: [
        { identifier: "T-LIVE-STALE", title: "Slow build", status: "in_progress", heartbeat_at: at(45 * MIN), claimed_at: at(60 * MIN) },
        { identifier: "T-LIVE-FRESH", title: "Active worker", status: "in_progress", heartbeat_at: at(2 * MIN), claimed_at: at(10 * MIN) },
      ],
    });
    seedState(dir, { cards: [] });
    writeJson(join(dir, "sessions.state.json"), {
      version: 3,
      poolPid: process.pid,
      phase: "running",
      heartbeatAt: new Date(NOW).toISOString(),
      projects: {
        "worker:T-LIVE-STALE:r1": {
          kind: "worker-session",
          actorKind: "claude",
          card: "T-LIVE-STALE",
          pid: 9101,
          pidStart: "tok-9101",
          status: "running",
          closedAt: null,
          startedAt: at(60 * MIN),
          lastHeartbeatAt: at(45 * MIN),
        },
        "worker:T-LIVE-FRESH:r1": {
          kind: "worker-session",
          actorKind: "claude",
          card: "T-LIVE-FRESH",
          pid: 9102,
          pidStart: "tok-9102",
          status: "running",
          closedAt: null,
          startedAt: at(10 * MIN),
          lastHeartbeatAt: at(2 * MIN),
        },
      },
    });

    const customDeps = deps({
      isAlive: (pid) => pid === process.pid || pid === 9101 || pid === 9102,
      startToken: (pid) => `tok-${pid}`,
    });
    const report = doctorReport(optsFor(dir, script), { HOME: dir }, customDeps);

    assert.equal(report.stale_heartbeat.live_workers, 2, "both alive workers are counted live");
    assert.equal(report.stale_heartbeat.total, 1, "only the expired-heartbeat worker counts in stale_heartbeat");
    assert.equal(report.stale_heartbeat.workers.length, 1);
    assert.equal(report.stale_heartbeat.workers[0].card, "T-LIVE-STALE");
    assert.equal(report.stale_heartbeat.workers[0].pid, 9101);
    assert.ok(report.stale_heartbeat.workers[0].age_ms >= 45 * MIN);
    assert.ok(report.attention_reasons.includes("stale_heartbeat: 1"));

    let human = "";
    const exit = await main(
      [
        "--state", join(dir, "state.json"),
        "--log", join(dir, "supervisor.log"),
        "--config", join(dir, "config.env"),
        "--cli", script,
        "--agent", "alice",
        "--actor-kind", "claude",
        "--home", dir,
      ],
      { HOME: dir },
      customDeps,
      { out: (text) => (human += text), err: () => {} },
    );
    assert.equal(exit, 0);
    assert.match(human, /stale-hb\s+1 live worker\(s\).*\(live 2\)/);
    assert.match(human, /pid 9101\s+T-LIVE-STALE/);
  });
});

describe("taskctl doctor — TP-0862 blocked summary by reason, oldest age, and --notify warning", () => {
  it("lists blocked cards grouped by reason with oldest stall duration and warns when --notify is unconfigured", async () => {
    const dir = tempDir();
    const { script } = sentinel(dir, {
      tasks: [
        {
          id: "t-res-1",
          identifier: "TP-BLK-1",
          title: "Resource hold old",
          status: "blocked",
          blocked_reason: "resource",
          blocked_at: at(83 * MIN),
          status_changed_at: at(83 * MIN),
          meta: { loop_hold_code: "HANDOFF_FAILED" },
        },
        {
          id: "t-res-2",
          identifier: "TP-BLK-2",
          title: "Resource hold newer",
          status: "blocked",
          blocked_reason: "resource",
          blocked_at: at(25 * MIN),
          status_changed_at: at(25 * MIN),
          meta: { loop_hold_code: "HANDOFF_FAILED" },
        },
        {
          id: "t-nd-1",
          identifier: "TP-BLK-3",
          title: "Worker no delivery",
          status: "blocked",
          blocked_reason: "worker_no_delivery",
          blocked_at: at(57 * MIN),
          status_changed_at: at(57 * MIN),
          meta: { loop_hold_code: "WORKER_NO_DELIVERY" },
        },
      ],
    });

    // Without --notify
    const reportNoNotify = doctorReport(optsFor(dir, script), { HOME: dir }, deps());
    assert.equal(reportNoNotify.blocked_summary.total, 3);
    assert.equal(reportNoNotify.blocked_summary.notify_configured, false);
    assert.match(reportNoNotify.blocked_summary.no_notify_warning, /no --notify configured.*will not auto-recover/i);
    assert.deepEqual(
      reportNoNotify.blocked_summary.by_reason.map((r) => [r.reason, r.count, Math.round(r.oldest_age_ms / MIN)]),
      [
        ["resource", 2, 83],
        ["worker_no_delivery", 1, 57],
      ],
    );

    let humanNoNotify = "";
    const exit1 = await main(
      [
        "--state", join(dir, "state.json"),
        "--log", join(dir, "supervisor.log"),
        "--config", join(dir, "config.env"),
        "--cli", script,
        "--agent", "alice",
        "--actor-kind", "claude",
        "--home", dir,
      ],
      { HOME: dir },
      deps(),
      { out: (text) => (humanNoNotify += text), err: () => {} },
    );
    assert.equal(exit1, 0);
    assert.match(humanNoNotify, /blocked\s+blocked\/resource: 2 \(oldest 83m\), blocked\/worker_no_delivery: 1 \(oldest 57m\)/);
    assert.match(humanNoNotify, /WARNING: no --notify configured.*will not auto-recover/i);
    // Homepage summary appears right after the board summary line
    const boardIdx = humanNoNotify.indexOf("board       ");
    const summaryIdx = humanNoNotify.indexOf("blocked/resource: 2 (oldest 83m)");
    assert.ok(boardIdx >= 0 && summaryIdx > boardIdx && summaryIdx - boardIdx < 200, "blocked summary must appear prominently near the top");

    // With --notify configured -> no no_notify_warning
    const reportWithNotify = doctorReport(
      optsFor(dir, script, ["--notify", "/usr/local/bin/notify-hook"]),
      { HOME: dir },
      deps(),
    );
    assert.equal(reportWithNotify.blocked_summary.notify_configured, true);
    assert.equal(reportWithNotify.blocked_summary.no_notify_warning, null);

    let humanWithNotify = "";
    const exit2 = await main(
      [
        "--state", join(dir, "state.json"),
        "--log", join(dir, "supervisor.log"),
        "--config", join(dir, "config.env"),
        "--cli", script,
        "--agent", "alice",
        "--actor-kind", "claude",
        "--notify", "/usr/local/bin/notify-hook",
        "--home", dir,
      ],
      { HOME: dir },
      deps(),
      { out: (text) => (humanWithNotify += text), err: () => {} },
    );
    assert.equal(exit2, 0);
    assert.match(humanWithNotify, /blocked\/resource: 2 \(oldest 83m\), blocked\/worker_no_delivery: 1 \(oldest 57m\)/);
    assert.doesNotMatch(humanWithNotify, /no --notify configured/);
  });
});
