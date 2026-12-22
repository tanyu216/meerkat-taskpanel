/**
 * The live-session console cycle: read-only, and it names exactly the questions
 * a human still owes an answer to.
 *
 * The board is a sentinel CLI, so the test can assert the argv as well as the
 * aggregation — in particular that the console never writes.
 *
 * Run with: node --test
 */

import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, it } from "node:test";

import { parseArgs } from "../../src/orchestrator/options.mjs";
import { consoleCycle, main } from "../../src/orchestrator/console.mjs";

const dirs = [];
function tempDir() {
  const dir = mkdtempSync(join(tmpdir(), "tp-console-"));
  dirs.push(dir);
  return dir;
}
after(() => {
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
});

const NOW = Date.parse("2026-01-01T00:00:00.000Z");

const TASKS = {
  awaiting: [
    { identifier: "T-1", title: "Needs a decision", status: "awaiting" },
    { identifier: "T-5", title: "Answered in the UI", status: "awaiting" },
  ],
  in_progress: [
    { identifier: "T-2", title: "Answered, not released", status: "in_progress", status_changed_at: "2025-12-31T23:00:00Z" },
    { identifier: "T-4", title: "Still asking", status: "in_progress", status_changed_at: "2025-12-31T23:00:00Z" },
    { identifier: "T-6", title: "Note, not released", status: "in_progress", status_changed_at: "2025-12-31T23:00:00Z" },
  ],
  in_review: [
    // TP-0242 — only a `human` card the board has cleared asks the person for
    // an acceptance. T-3 is that card; T-11 is `auto` and T-12 has an open
    // review round, so neither belongs in `pending_acceptance`.
    { identifier: "T-3", title: "Awaiting acceptance", status: "in_review", acceptance_mode: "human", acceptance_ready: true },
    { identifier: "T-11", title: "The agent closes this", status: "in_review", acceptance_mode: "auto", acceptance_ready: true },
    { identifier: "T-12", title: "Review still open", status: "in_review", acceptance_mode: "human", acceptance_ready: false },
  ],
  blocked: [
    {
      identifier: "T-7",
      title: "Held for a decision",
      status: "blocked",
      blocked_reason: "decision",
    },
    {
      identifier: "T-8",
      title: "Blocked on a resource",
      status: "blocked",
      blocked_reason: "resource",
    },
    {
      identifier: "T-9",
      title: "Answered hold",
      status: "blocked",
      blocked_reason: "decision",
    },
    {
      identifier: "T-10",
      title: "Needs a real host",
      status: "blocked",
      blocked_reason: "external",
      blocked_at: "2025-12-31T20:00:00Z",
    },
  ],
};

const COMMENTS = {
  "T-1": [
    { kind: "question", author_kind: "claude", body: "Which option?", created_at: "2026-01-01T00:00:00Z" },
  ],
  "T-5": [
    { kind: "note", author_kind: "human", body: "Use option B.", created_at: "2026-01-01T00:05:00Z" },
    { kind: "question", author_kind: "claude", body: "Which option?", created_at: "2026-01-01T00:00:00Z" },
  ],
  "T-2": [
    { kind: "note", author_kind: "human", body: "Use option A.", created_at: "2026-01-01T00:05:00Z" },
    { kind: "question", author_kind: "claude", body: "Which option?", created_at: "2026-01-01T00:00:00Z" },
  ],
  "T-4": [
    { kind: "question", author_kind: "claude", body: "Deploy now?", created_at: "2026-01-01T00:00:00Z" },
  ],
  // The middle rung's answer is an agent `note`; it settles the question too.
  "T-6": [
    { kind: "note", author_kind: "claude", body: "decision: use option B", created_at: "2026-01-01T00:05:00Z" },
    { kind: "question", author_kind: "claude", body: "Which option?", created_at: "2026-01-01T00:00:00Z" },
  ],
  "T-3": [],
  // The loop's hold question lands on a `blocked` card: the human never saw it.
  "T-7": [
    {
      kind: "question",
      author_kind: "claude",
      body: "Decide: narrow the baseline, take the work as-is, or cancel.",
      created_at: "2026-01-01T00:00:00Z",
    },
  ],
  // A resource block is not a human decision, whatever question it carries.
  "T-8": [
    { kind: "question", author_kind: "claude", body: "Waiting on CI.", created_at: "2026-01-01T00:00:00Z" },
  ],
  // Answered by the human; the card is still `blocked` until it is moved.
  "T-9": [
    { kind: "note", author_kind: "human", body: "Narrow the baseline.", created_at: "2026-01-01T00:05:00Z" },
    { kind: "question", author_kind: "claude", body: "Decide: ...", created_at: "2026-01-01T00:00:00Z" },
  ],
};

/** One pending request, longer than the console's 200-character preview. */
const INTAKE = [
  {
    id: "r-1",
    project_id: "P",
    created_by: "Terry",
    created_at: "2025-12-31T23:00:00Z",
    status: "pending",
    text: `make it so ${"x".repeat(220)}`,
  },
];

function sentinelCli(
  dir,
  { allTasks = [], candidates = [], relations = {}, tasks = TASKS, comments = COMMENTS } = {},
) {
  const calls = join(dir, "calls.jsonl");
  const script = join(dir, "sentinel-cli.mjs");
  writeFileSync(
    script,
    [
      'import { appendFileSync } from "node:fs";',
      'const argv = process.argv.slice(2);',
      "if (process.env.TP_CLI_CALLS) appendFileSync(process.env.TP_CLI_CALLS, `${JSON.stringify(argv)}\\n`);",
      "const has = (command, verb) => argv.includes(command) && argv.includes(verb);",
      "const isIntake = argv.includes('intake');",
      "const start = argv.findIndex((a) => a === 'issue' || a === 'comment');",
      "const args = start === -1 ? [] : argv.slice(start);",
      "const status = args.includes('--status') ? args[args.indexOf('--status') + 1] : null;",
      `let data = isIntake ? { requests: ${JSON.stringify(INTAKE)} } : {};`,
      `const allTasks = ${JSON.stringify(allTasks)};`,
      `const candidates = ${JSON.stringify(candidates)};`,
      `const relations = ${JSON.stringify(relations)};`,
      `const perStatus = ${JSON.stringify(tasks)};`,
      `const commentMap = ${JSON.stringify(comments)};`,
      "if (!isIntake && has('issue', 'candidates')) {",
      "  data = { candidates };",
      "} else if (!isIntake && has('relation', 'list')) {",
      "  const at = argv.indexOf('relation');",
      "  data = { task_id: null, relations: [], blocked_by: relations[argv[at + 2]] ?? [] };",
      "} else if (!isIntake && args[0] === 'issue' && status !== null) {",
      "  data = { tasks: perStatus[status] ?? [] };",
      "} else if (!isIntake && args[0] === 'issue' && args[1] === 'list') {",
      "  data = { tasks: allTasks };",
      "} else if (!isIntake && args[0] === 'comment') {",
      "  data = { comments: commentMap[args[2]] ?? [] };",
      "}",
      'process.stdout.write(`${JSON.stringify({ ok: true, data })}\\n`);',
    ].join("\n"),
  );
  return { script, calls };
}

function optsFor(dir, script) {
  return parseArgs(
    [
      "--state", join(dir, "state.json"),
      "--config", join(dir, "config.env"),
      "--cli", script,
      "--agent", "alice",
      "--actor-kind", "claude",
      "--home", dir,
    ],
    { HOME: dir },
  );
}

const noUnits = (command) =>
  command === "crontab"
    ? { status: 1, stdout: "", stderr: "", error: null }
    : { status: 1, stdout: "", stderr: "", error: null };

describe("the live-session console", () => {
  it("lists awaiting and unanswered in-progress questions, and pending acceptance", async () => {
    const dir = tempDir();
    const { script, calls } = sentinelCli(dir);
    const previous = process.env.TP_CLI_CALLS;
    process.env.TP_CLI_CALLS = calls;
    let result;
    try {
      result = await consoleCycle(optsFor(dir, script), {
        run: noUnits,
        isAlive: () => false,
        now: () => NOW,
      });
    } finally {
      if (previous === undefined) delete process.env.TP_CLI_CALLS;
      else process.env.TP_CLI_CALLS = previous;
    }

    assert.equal(result.supervisor.verdict, "absent");
    assert.deepEqual(
      result.questions.map((entry) => entry.ref).sort(),
      ["T-1", "T-10", "T-2", "T-4", "T-6", "T-7"],
      "T-5 is answered on an awaiting card (the board resumes it); T-2 and T-6 are answered " +
        "but not released, so the director still owes the release; T-7 is a blocked/decision " +
        "hold; T-10 is an external block (operator work); T-8 is a resource block and T-9 was " +
        "answered, so both stay out",
    );
    assert.equal(result.questions.find((entry) => entry.ref === "T-1").kind, "awaiting");
    assert.equal(result.questions.find((entry) => entry.ref === "T-4").kind, "agent-question");
    assert.equal(result.questions.find((entry) => entry.ref === "T-2").answered_pending_release, true);
    assert.equal(result.questions.find((entry) => entry.ref === "T-6").answered_pending_release, false);
    const blocked = result.questions.find((entry) => entry.ref === "T-7");
    assert.equal(blocked.kind, "blocked-decision");
    assert.equal(blocked.status, "blocked");
    assert.equal(blocked.blocked_reason, "decision");
    assert.match(blocked.question, /narrow the baseline/i);
    assert.equal(blocked.answered_pending_release, false);
    const external = result.questions.find((entry) => entry.ref === "T-10");
    assert.equal(external.kind, "blocked-external");
    assert.equal(external.blocked_reason, "external");
    assert.equal(external.status, "blocked");
    assert.equal(typeof external.age_ms, "number");
    assert.equal(typeof result.questions.find((entry) => entry.ref === "T-4").age_ms, "number");
    assert.deepEqual(
      result.pending_acceptance.map((entry) => entry.ref),
      ["T-3"],
      "only a human card the board marked ready is the person's: T-11 is auto and T-12 is not ready",
    );
    assert.equal(result.pending_intake.length, 1, "a pending request has no card, so the console is its only list");
    assert.equal(result.pending_intake[0].id, "r-1");
    assert.equal(result.pending_intake[0].project, "P");
    assert.equal(result.pending_intake[0].created_by, "Terry");
    assert.equal(typeof result.pending_intake[0].age_ms, "number");
    assert.equal(result.pending_intake[0].text.length, 201, "the preview is bounded to 200 characters plus the ellipsis");
    assert.ok(result.pending_intake[0].text.endsWith("…"));
    assert.deepEqual(result.errors, []);

    const argv = readFileSync(calls, "utf8")
      .split("\n")
      .filter(Boolean)
      .map((line) => JSON.parse(line));
    const writes = argv.filter((args) =>
      /\b(move|claim|deliver|add|update|create)\b/.test(args.join(" ")),
    );
    assert.deepEqual(writes, [], "the console never writes to the board");
    const intakeCall = argv.find((args) => args.includes("intake") && args.includes("list"));
    assert.ok(intakeCall, "the console reads pending intake");
    assert.equal(intakeCall[intakeCall.indexOf("--status") + 1], "pending");
  });

  it("shows an active landing hold as an external wait item with the target facts", async () => {
    const dir = tempDir();
    const { script } = sentinelCli(dir);
    writeFileSync(
      join(dir, "landing-holds.json"),
      JSON.stringify({
        version: 1,
        cards: {
          "T-3": {
            identifier: "T-3",
            round: 1,
            code: "WORKSPACE_TARGET_DIRTY",
            project_dir: "/repo",
            dirty: [" M src/a.mjs", "?? notes.txt"],
            count: 3,
            first_at: "2025-12-31T20:00:00Z",
            last_at: "2025-12-31T23:00:00Z",
          },
          // Below the threshold: one unlucky merge is not the human's queue.
          "T-4": {
            identifier: "T-4",
            round: 1,
            code: "WORKSPACE_TARGET_DIRTY",
            project_dir: "/repo",
            dirty: [" M src/a.mjs"],
            count: 2,
            first_at: "2025-12-31T23:50:00Z",
            last_at: "2025-12-31T23:55:00Z",
          },
          // QT-0336's shape: a merge conflict the loop is resolving in a lane.
          "T-11": {
            identifier: "T-11",
            round: 1,
            kind: "conflict",
            code: "WORKSPACE_MERGE_CONFLICT",
            project_dir: "/repo",
            dirty: [],
            conflicts: ["web/src/components/system/AuditLogPanel.vue"],
            count: 2,
            first_at: "2025-12-31T20:00:00Z",
            last_at: "2025-12-31T23:00:00Z",
          },
        },
      }),
    );
    const result = await consoleCycle(optsFor(dir, script), {
      run: noUnits,
      isAlive: () => false,
      now: () => NOW,
    });

    const item = result.questions.find(
      (entry) => entry.ref === "T-3" && entry.kind === "blocked-external",
    );
    assert.ok(item, "a held landing is visible to the human");
    assert.equal(item.status, "in_review", "the card itself stays in_review for the pending acceptance");
    assert.equal(item.blocked_reason, "external");
    assert.equal(item.code, "WORKSPACE_TARGET_DIRTY");
    assert.equal(item.project_dir, "/repo");
    assert.deepEqual(item.dirty, [" M src/a.mjs", "?? notes.txt"]);
    assert.equal(item.count, 3);
    assert.equal(typeof item.age_ms, "number");
    assert.match(item.question, /\/repo/);
    assert.match(item.question, /src\/a\.mjs/);
    assert.equal(
      result.questions.some((entry) => entry.ref === "T-4" && entry.kind === "blocked-external"),
      false,
      "below the threshold the retry is not a wait item",
    );

    const conflict = result.questions.find(
      (entry) => entry.ref === "T-11" && entry.kind === "blocked-external",
    );
    assert.ok(conflict, "a landing conflict is still operator work");
    assert.equal(conflict.code, "WORKSPACE_MERGE_CONFLICT");
    assert.equal(conflict.project_dir, "/repo");
    assert.deepEqual(
      conflict.conflicts,
      ["web/src/components/system/AuditLogPanel.vue"],
      "the conflict row names the files to resolve",
    );
    assert.match(conflict.question, /AuditLogPanel\.vue/);
  });

  it("does not turn a done-but-unlanded landing record into a human question", async () => {
    const dir = tempDir();
    const { script } = sentinelCli(dir, {
      allTasks: [
        { id: "id-5", identifier: "T-5", title: "Done but unlanded", status: "done" },
      ],
    });
    writeFileSync(
      join(dir, "landing-holds.json"),
      JSON.stringify({
        version: 1,
        cards: {
          "T-5": {
            identifier: "T-5",
            round: 1,
            kind: "unlanded",
            code: "WORKSPACE_UNLANDED",
            project_dir: "/repo",
            dirty: [],
            conflicts: [],
            count: 1,
            first_at: "2025-12-31T20:00:00Z",
            last_at: "2025-12-31T23:00:00Z",
          },
        },
      }),
    );
    const result = await consoleCycle(optsFor(dir, script), {
      run: noUnits,
      isAlive: () => false,
      now: () => NOW,
    });
    // The hold is the landing side's own bookkeeping: the patrol drops it once
    // its lane is settled, and `taskctl doctor` keeps reporting a genuinely
    // unmerged lane through its branch-level `unlanded` check.
    assert.equal(
      result.questions.some((entry) => entry.ref === "T-5" && entry.kind === "blocked-external"),
      false,
      "a done-but-unlanded record is not a blocked-external question",
    );
  });

  it("explains an empty dispatch queue with the root cards that hold the todo work", async () => {
    const dir = tempDir();
    // The scan set is discovery: one role skill makes "alice" claimable.
    const roleDir = join(dir, ".claude", "skills", "linus");
    mkdirSync(roleDir, { recursive: true });
    writeFileSync(join(roleDir, "SKILL.md"), "---\nname: linus\n---\n");
    writeFileSync(
      join(roleDir, "role.json"),
      JSON.stringify({ schema: "meerkat-role", id: "linus", agent: "alice", lanes: ["worker"] }),
    );
    const { script, calls } = sentinelCli(dir, {
      allTasks: [
        { id: "id-19", identifier: "T-19", title: "Root", status: "in_review" },
        { id: "id-20", identifier: "T-20", title: "Held todo", status: "todo" },
      ],
      candidates: [],
      relations: {
        "T-20": [{ id: 1, type: "blocks", source: "id-19", target: "id-20" }],
      },
    });

    const previous = process.env.TP_CLI_CALLS;
    process.env.TP_CLI_CALLS = calls;
    let result;
    try {
      result = await consoleCycle(optsFor(dir, script), {
        run: noUnits,
        isAlive: () => false,
        now: () => NOW,
      });
    } finally {
      if (previous === undefined) delete process.env.TP_CLI_CALLS;
      else process.env.TP_CLI_CALLS = previous;
    }

    assert.equal(result.dispatch.checked, true);
    assert.equal(result.dispatch.candidates, 0);
    assert.deepEqual(
      result.dispatch.roots.map((row) => [row.ref, row.status]),
      [["T-19", "in_review"]],
    );

    let out = "";
    await main(
      [
        "--state", join(dir, "state.json"),
        "--config", join(dir, "config.env"),
        "--cli", script,
        "--agent", "alice",
        "--actor-kind", "claude",
        "--home", dir,
      ],
      { HOME: dir },
      { run: () => ({ status: 1, stdout: "", stderr: "", error: null }), isAlive: () => false, now: () => NOW },
      { out: (text) => (out += text) },
    );
    assert.match(out, /dispatch: 0 dispatchable/);
    assert.match(out, /T-19 in_review/);

    const argv = readFileSync(calls, "utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line));
    const writes = argv.filter((args) =>
      /\b(move|claim|deliver|add|update|create)\b/.test(args.join(" ")),
    );
    assert.deepEqual(writes, [], "the dispatch explanation never writes");
  });

  it("reports a failed board read instead of crashing", async () => {
    const dir = tempDir();
    const script = join(dir, "broken-cli.mjs");
    writeFileSync(script, 'process.stdout.write(JSON.stringify({ ok: false, error: { message: "down" } }));\n');
    const result = await consoleCycle(optsFor(dir, script), {
      run: noUnits,
      isAlive: () => false,
      now: () => NOW,
    });
    assert.equal(result.ok, false);
    assert.equal(result.questions.length, 0);
    assert.ok(result.errors.length > 0);
    assert.match(result.errors[0], /down/);
  });
});

describe("the console and evolutions", () => {
  const evolutionTasks = {
    ...TASKS,
    backlog: [
      {
        id: "e-1",
        identifier: "E-1",
        title: "A draft evolution",
        status: "backlog",
        kind: "evolution",
        created_at: "2025-12-31T22:00:00Z",
        meta: { intake_request: "IN-7" },
      },
    ],
    todo: [
      {
        id: "e-2",
        identifier: "E-2",
        title: "Stopped evolution",
        status: "todo",
        kind: "evolution",
        delivery_round: 5,
        evolution: { slice_rounds: 4, max_rounds: 12 },
        meta: { checkpoint: JSON.stringify({ round: 5, decision: "stop" }) },
      },
    ],
    blocked: [
      ...TASKS.blocked,
      {
        id: "e-3",
        identifier: "E-3",
        title: "Held evolution",
        status: "blocked",
        kind: "evolution",
        blocked_reason: "decision",
        delivery_round: 13,
        evolution: { slice_rounds: 12, max_rounds: 12 },
        meta: {
          loop_hold_code: "evolution_cap",
          loop_hold_round: "13",
          round_digest: JSON.stringify({
            round: 12,
            met: 2,
            partial: 1,
            not_met: 0,
            metric: 1,
            must_fix: ["tighten it"],
          }),
        },
      },
    ],
  };

  const evolutionComments = {
    ...COMMENTS,
    "E-3": [
      {
        kind: "question",
        author_kind: "claude",
        body: "Decide: raise the cap or stop.",
        created_at: "2026-01-01T00:00:00Z",
      },
    ],
  };

  it("shows a draft, a director stop, and a held evolution's facts", async () => {
    const dir = tempDir();
    const { script } = sentinelCli(dir, {
      tasks: evolutionTasks,
      comments: evolutionComments,
      // The increment history read (`--meta evolution_of=…`, archived
      // included): one attached child still live and one detached historical
      // child, for the counts under the held evolution's question.
      allTasks: [
        {
          id: "c-1",
          identifier: "T-1",
          status: "canceled",
          parent_id: "e-3",
          meta: { evolution_of: "E-3", plan_round: "13" },
        },
        {
          id: "c-90",
          identifier: "T-90",
          status: "done",
          parent_id: null,
          meta: { evolution_of: "E-3", plan_round: "2" },
        },
      ],
    });
    const result = await consoleCycle(optsFor(dir, script), {
      run: noUnits,
      isAlive: () => false,
      now: () => NOW,
    });

    const draft = result.questions.find((entry) => entry.ref === "E-1");
    assert.equal(draft.kind, "evolution-confirm");
    assert.match(draft.question, /freeze the goal and criteria/);
    assert.match(draft.question, /IN-7/);
    assert.equal(draft.evolution.draft, true);

    const stopped = result.questions.find((entry) => entry.ref === "E-2");
    assert.equal(stopped.kind, "evolution-stopped");
    assert.equal(stopped.evolution.round, 5);
    assert.equal(stopped.evolution.checkpoint.decision, "stop");
    assert.match(stopped.question, /checkpoint round 5/);

    const held = result.questions.find((entry) => entry.ref === "E-3");
    assert.equal(held.kind, "blocked-decision");
    assert.equal(held.evolution.held, true);
    assert.equal(held.evolution.hold.code, "evolution_cap");
    assert.equal(held.evolution.digest.met, 2);
    assert.equal(held.evolution.digest.partial, 1);
    assert.deepEqual(held.evolution.digest.must_fix, ["tighten it"]);
    assert.deepEqual(held.evolution.increment, {
      attached: 1,
      done: 0,
      canceled: 1,
      terminal: 1,
      open: 0,
    });
    assert.deepEqual(held.evolution.history, { total: 1, done: 1, canceled: 0, open: 0 });
    assert.deepEqual(result.errors, []);
  });

  it("prints the evolution facts under the question", async () => {
    const dir = tempDir();
    const { script } = sentinelCli(dir, {
      tasks: evolutionTasks,
      comments: evolutionComments,
    });
    const out = [];
    const code = await main(
      [
        "--state", join(dir, "state.json"),
        "--config", join(dir, "config.env"),
        "--cli", script,
        "--agent", "alice",
        "--actor-kind", "claude",
        "--home", dir,
      ],
      { HOME: dir },
      { run: noUnits, isAlive: () => false, now: () => NOW },
      { out: (text) => out.push(text), err: () => {} },
    );
    assert.equal(code, 0);
    const text = out.join("");
    assert.match(text, /E-1 \[evolution-confirm\]/);
    assert.match(text, /E-2 \[evolution-stopped\]/);
    assert.match(text, /evolution: round 13\/12, slice 12, hold evolution_cap/);
  });

  it("says released, not hold, once a later move started a new epoch", async () => {
    const dir = tempDir();
    const releasedCard = {
      id: "e-4",
      identifier: "E-4",
      title: "Released draft",
      status: "backlog",
      kind: "evolution",
      delivery_round: 3,
      status_changed_at: "2026-01-01T00:00:00Z",
      evolution: { slice_rounds: 12, max_rounds: 12 },
      meta: {
        loop_hold_code: "evolution_cap",
        loop_hold_round: "3",
        loop_hold_at: "2025-12-31T00:00:00Z",
      },
    };
    const { script } = sentinelCli(dir, { tasks: { backlog: [releasedCard] } });
    const result = await consoleCycle(optsFor(dir, script), {
      run: noUnits,
      isAlive: () => false,
      now: () => NOW,
    });
    const item = result.questions.find((entry) => entry.ref === "E-4");
    assert.equal(item.evolution.released, true);
    assert.equal(item.evolution.held, false, "a release is audit, not a hold");
    assert.equal(item.evolution.hold.code, "evolution_cap", "the code survives as audit");

    const out = [];
    const code = await main(
      [
        "--state", join(dir, "state.json"),
        "--config", join(dir, "config.env"),
        "--cli", script,
        "--agent", "alice",
        "--actor-kind", "claude",
        "--home", dir,
      ],
      { HOME: dir },
      { run: noUnits, isAlive: () => false, now: () => NOW },
      { out: (text) => out.push(text), err: () => {} },
    );
    assert.equal(code, 0);
    assert.match(out.join(""), /evolution: round 3\/12, slice 12, released evolution_cap/);
  });
});

describe("the live-session console — the stall watchdog", () => {
  it("lists a stall the watchdog wrote as an actionable question, once", async () => {
    const dir = tempDir();
    const tasks = {
      awaiting: [],
      in_progress: [],
      blocked: [],
      in_review: [
        {
          identifier: "T-20",
          title: "Stuck delivery",
          status: "in_review",
          stall: {
            reason: "unknown_stall",
            since: "2025-12-31T22:00:00Z",
            next_action: "run `taskctl doctor` for this card",
            paths: [],
          },
        },
      ],
    };
    const { script } = sentinelCli(dir, { tasks, comments: {} });
    const result = await consoleCycle(optsFor(dir, script), {
      run: noUnits,
      isAlive: () => false,
      now: () => NOW,
    });
    const rows = result.questions.filter((entry) => entry.ref === "T-20");
    assert.equal(rows.length, 1, "one row, not one per read");
    assert.equal(rows[0].kind, "stall");
    assert.equal(rows[0].status, "in_review");
    assert.equal(rows[0].stall.reason, "unknown_stall");
    assert.match(rows[0].question, /taskctl doctor/);
    assert.equal(rows[0].age_ms, 2 * 60 * 60_000, "the row is aged from the stall's own clock");
  });

  it("does not duplicate the acceptance row with a stale stall row", async () => {
    const dir = tempDir();
    const tasks = {
      awaiting: [],
      in_progress: [],
      blocked: [],
      in_review: [
        {
          identifier: "T-30",
          title: "Accept me",
          status: "in_review",
          acceptance_mode: "human",
          acceptance_ready: true,
          stall: {
            reason: "unknown_stall",
            since: "2025-12-31T22:00:00Z",
            next_action: "check the card",
            paths: [],
          },
        },
      ],
    };
    const { script } = sentinelCli(dir, { tasks, comments: {} });
    const result = await consoleCycle(optsFor(dir, script), {
      run: noUnits,
      isAlive: () => false,
      now: () => NOW,
    });
    assert.deepEqual(result.pending_acceptance.map((entry) => entry.ref), ["T-30"]);
    assert.equal(
      result.questions.filter((entry) => entry.ref === "T-30").length,
      0,
      "the acceptance row is the person's only row for that card",
    );
  });

  it("does not add a stall row for a card already listed with a richer row", async () => {
    const dir = tempDir();
    const tasks = {
      awaiting: [],
      in_progress: [],
      blocked: [
        {
          identifier: "T-10",
          title: "Needs a real host",
          status: "blocked",
          blocked_reason: "external",
          blocked_at: "2025-12-31T20:00:00Z",
          stall: { reason: "blocked_external", since: "2025-12-31T20:00:00Z", next_action: "clear it", paths: [] },
        },
      ],
      in_review: [],
    };
    const { script } = sentinelCli(dir, { tasks, comments: {} });
    const result = await consoleCycle(optsFor(dir, script), {
      run: noUnits,
      isAlive: () => false,
      now: () => NOW,
    });
    const rows = result.questions.filter((entry) => entry.ref === "T-10");
    assert.equal(rows.length, 1);
    assert.equal(rows[0].kind, "blocked-external", "the existing row keeps its evidence");
  });

  it("lists a stalled `todo` card once, aged from the stall's own clock", async () => {
    const dir = tempDir();
    const tasks = {
      awaiting: [],
      in_progress: [],
      blocked: [],
      in_review: [],
      todo: [
        {
          identifier: "T-40",
          title: "Nobody claimed this",
          status: "todo",
          stall: {
            reason: "unknown_stall",
            since: "2025-12-31T22:00:00Z",
            next_action: "dispatch or release the card",
            paths: [],
          },
        },
      ],
    };
    const { script } = sentinelCli(dir, { tasks, comments: {} });
    const result = await consoleCycle(optsFor(dir, script), {
      run: noUnits,
      isAlive: () => false,
      now: () => NOW,
    });
    const rows = result.questions.filter((entry) => entry.ref === "T-40");
    assert.equal(rows.length, 1, "one stall row for a todo card, not one per read");
    assert.equal(rows[0].kind, "stall");
    assert.equal(rows[0].status, "todo");
    assert.equal(rows[0].stall.reason, "unknown_stall");
    assert.equal(rows[0].age_ms, 2 * 60 * 60_000, "the row is aged from stall.since");
  });

  it("keeps only the stall reasons whose next actor is the human", async () => {
    const dir = tempDir();
    const tasks = {
      awaiting: [],
      in_progress: [],
      in_review: [],
      blocked: [
        {
          identifier: "T-41",
          status: "blocked",
          blocked_reason: "clarify",
          stall: { reason: "blocked_clarify", since: "2025-12-31T21:00:00Z", next_action: "answer the question", paths: [] },
        },
        {
          identifier: "T-42",
          status: "blocked",
          blocked_reason: "out_of_bounds",
          stall: { reason: "blocked_out_of_bounds", since: "2025-12-31T21:00:00Z", next_action: "decide whether to take it", paths: [] },
        },
        {
          identifier: "T-43",
          status: "blocked",
          blocked_reason: "unknown",
          stall: { reason: "blocked_unknown", since: "2025-12-31T21:00:00Z", next_action: "inspect the card", paths: [] },
        },
        {
          identifier: "T-45",
          status: "blocked",
          blocked_reason: "decision",
          stall: { reason: "blocked_decision", since: "2025-12-31T21:00:00Z", next_action: "record the decision", paths: [] },
        },
      ],
      todo: [
        {
          identifier: "T-44",
          status: "todo",
          stall: { reason: "unknown_stall", since: "2025-12-31T21:00:00Z", next_action: "dispatch the card", paths: [] },
        },
      ],
    };
    // T-45's hold question was answered but the card was never released: the
    // blocked row is skipped and the stall row is the remaining signal.
    const comments = {
      "T-45": [
        { kind: "note", author_kind: "human", body: "Keep the baseline.", created_at: "2025-12-31T21:30:00Z" },
        { kind: "question", author_kind: "claude", body: "Decide: ...", created_at: "2025-12-31T21:00:00Z" },
      ],
    };
    const { script } = sentinelCli(dir, { tasks, comments });
    const result = await consoleCycle(optsFor(dir, script), {
      run: noUnits,
      isAlive: () => false,
      now: () => NOW,
    });
    for (const ref of ["T-41", "T-42", "T-43", "T-44", "T-45"]) {
      const rows = result.questions.filter((entry) => entry.ref === ref);
      assert.equal(rows.length, 1, `${ref} has exactly one row`);
      assert.equal(rows[0].kind, "stall", `${ref} is a stall notice`);
    }
    assert.equal(result.questions.find((entry) => entry.ref === "T-43").stall.reason, "blocked_unknown");
  });

  it("leaves the loop's own and another card's stall reasons out of the queue", async () => {
    const dir = tempDir();
    const tasks = {
      awaiting: [],
      in_progress: [],
      todo: [
        {
          identifier: "T-49B",
          status: "todo",
          stall: {
            reason: "dependency_stall",
            since: "2025-12-31T21:00:00Z",
            next_action: "blocked by T-1 (in_progress); wait for or drive that card",
            blockers: [{ ref: "T-1", status: "in_progress" }],
            paths: [],
          },
        },
      ],
      in_review: [
        {
          identifier: "R-1",
          status: "in_review",
          kind: "review",
          stall: { reason: "review_unapplied", since: "2025-12-31T21:00:00Z", next_action: "check the loop log", paths: [] },
        },
        {
          identifier: "T-46",
          status: "in_review",
          stall: { reason: "landing_hold", since: "2025-12-31T21:00:00Z", next_action: "clean the checkout", paths: [] },
        },
      ],
      blocked: [
        {
          identifier: "T-47",
          status: "blocked",
          blocked_reason: "dependency",
          stall: { reason: "blocked_dependency", since: "2025-12-31T21:00:00Z", next_action: "clear the blocker", paths: [] },
        },
        {
          identifier: "T-48",
          status: "blocked",
          blocked_reason: "defect",
          stall: { reason: "blocked_defect", since: "2025-12-31T21:00:00Z", next_action: "land the fix", paths: [] },
        },
        {
          identifier: "T-49",
          status: "blocked",
          blocked_reason: "resource",
          stall: { reason: "blocked_resource", since: "2025-12-31T21:00:00Z", next_action: "free the resource", paths: [] },
        },
      ],
    };
    const { script } = sentinelCli(dir, { tasks, comments: {} });
    const result = await consoleCycle(optsFor(dir, script), {
      run: noUnits,
      isAlive: () => false,
      now: () => NOW,
    });
    assert.deepEqual(result.questions, [], "none of these puts the next act on the human's desk");
  });

  it("keeps dependency_stall out of questions so landing conflicts stay visible, and explains blocked roots when candidates exist (TP-0859)", async () => {
    const dir = tempDir();
    const roleDir = join(dir, ".claude", "skills", "linus");
    mkdirSync(roleDir, { recursive: true });
    writeFileSync(join(roleDir, "SKILL.md"), "---\nname: linus\n---\n");
    writeFileSync(
      join(roleDir, "role.json"),
      JSON.stringify({ schema: "meerkat-role", id: "linus", agent: "alice", lanes: ["worker"] }),
    );
    writeFileSync(
      join(dir, "landing-holds.json"),
      JSON.stringify({
        version: 1,
        cards: {
          "QM-0800": {
            identifier: "QM-0800",
            round: 1,
            kind: "conflict",
            code: "WORKSPACE_MERGE_CONFLICT",
            project_dir: "/repo/app",
            conflicts: ["src/auth.mjs"],
            first_at: "2025-12-31T23:00:00Z",
            last_at: "2025-12-31T23:50:00Z",
            count: 2,
          },
        },
      }),
    );

    const allTasks = [
      { id: "id-c1", identifier: "QM-0995", title: "Canceled root", status: "canceled" },
      { id: "id-r1", identifier: "QM-0800", title: "Merge conflict card", status: "in_review" },
      { id: "id-b1", identifier: "QM-0990", title: "Blocked root", status: "blocked", blocked_reason: "external" },
      {
        id: "id-t1",
        identifier: "QM-0971",
        title: "Blocked by canceled",
        status: "todo",
        stall: {
          reason: "dependency_stall",
          since: "2025-12-31T18:00:00Z",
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
        stall: {
          reason: "unknown_stall",
          since: "2025-12-31T18:00:00Z",
          next_action: "nothing has dispatched this card; check its assignee ...",
          paths: [],
        },
      },
      { id: "id-t3", identifier: "QM-0973", title: "Blocked by blocked", status: "todo" },
      { id: "id-t4", identifier: "QM-0999", title: "Dispatchable work", status: "todo" },
    ];
    const tasksByStatus = {
      awaiting: [],
      in_progress: [],
      blocked: allTasks.filter((t) => t.status === "blocked"),
      in_review: allTasks.filter((t) => t.status === "in_review"),
      todo: allTasks.filter((t) => t.status === "todo"),
    };
    const { script } = sentinelCli(dir, {
      allTasks,
      tasks: tasksByStatus,
      candidates: [{ identifier: "QM-0999", reason: "ready" }],
      relations: {
        "QM-0971": [{ id: 359, type: "blocks", source: "id-c1", target: "id-t1" }],
        "QM-0972": [{ id: 360, type: "blocks", source: "id-t1", target: "id-t2" }],
        "QM-0973": [{ id: 361, type: "blocks", source: "id-b1", target: "id-t3" }],
      },
      comments: {},
    });

    const result = await consoleCycle(optsFor(dir, script), {
      run: noUnits,
      isAlive: () => false,
      now: () => NOW,
    });

    // dependency_stall and stale dependency-blocked unknown_stall never enter questions
    assert.equal(
      result.questions.some((entry) => entry.ref === "QM-0971" || entry.ref === "QM-0972"),
      false,
      "dependency stalls must not drown out real decisions in console.questions",
    );
    assert.ok(
      result.questions.some((entry) => entry.ref === "QM-0800" && entry.kind === "blocked-external"),
      "landing conflict stays visible in questions",
    );

    // dispatch explains blocked todo cards even when candidates > 0
    assert.equal(result.dispatch.candidates, 1);
    assert.equal(result.dispatch.explained, true);
    assert.deepEqual(
      result.dispatch.roots.map((row) => [row.ref, row.status]),
      [
        ["QM-0990", "blocked"],
        ["QM-0995", "canceled"],
      ],
    );

    let out = "";
    await main(
      [
        "--state", join(dir, "state.json"),
        "--config", join(dir, "config.env"),
        "--cli", script,
        "--agent", "alice",
        "--actor-kind", "claude",
        "--home", dir,
      ],
      { HOME: dir },
      { run: noUnits, isAlive: () => false, now: () => NOW },
      { out: (text) => (out += text) },
    );
    assert.match(out, /dispatch: 1 dispatchable/);
    assert.match(out, /QM-0995 canceled/);
    assert.match(out, /QM-0990 blocked/);
  });

  it("does not repeat a card the console already lists with a richer row", async () => {
    const dir = tempDir();
    const tasks = {
      awaiting: [
        {
          identifier: "T-50",
          title: "Already waiting",
          status: "awaiting",
          stall: { reason: "awaiting_question", since: "2025-12-31T22:00:00Z", next_action: "answer it", paths: [] },
        },
        {
          identifier: "T-51",
          title: "Waiting with a stale stall",
          status: "awaiting",
          stall: { reason: "unknown_stall", since: "2025-12-31T22:00:00Z", next_action: "inspect", paths: [] },
        },
      ],
      in_progress: [],
      blocked: [
        {
          identifier: "T-52",
          title: "Held for a decision",
          status: "blocked",
          blocked_reason: "decision",
          stall: { reason: "blocked_decision", since: "2025-12-31T22:00:00Z", next_action: "record the decision", paths: [] },
        },
      ],
      in_review: [],
      todo: [
        {
          id: "e-9",
          identifier: "E-9",
          title: "Stopped evolution",
          status: "todo",
          kind: "evolution",
          delivery_round: 5,
          evolution: { slice_rounds: 4, max_rounds: 12 },
          meta: { checkpoint: JSON.stringify({ round: 5, decision: "stop" }) },
          stall: { reason: "unknown_stall", since: "2025-12-31T22:00:00Z", next_action: "inspect", paths: [] },
        },
      ],
    };
    const comments = {
      "T-50": [
        { kind: "question", author_kind: "claude", body: "Which option?", created_at: "2025-12-31T22:00:00Z" },
      ],
      "T-51": [
        { kind: "question", author_kind: "claude", body: "Which option?", created_at: "2025-12-31T22:00:00Z" },
      ],
      "T-52": [
        { kind: "question", author_kind: "claude", body: "Decide: ...", created_at: "2025-12-31T22:00:00Z" },
      ],
    };
    const { script } = sentinelCli(dir, { tasks, comments });
    const result = await consoleCycle(optsFor(dir, script), {
      run: noUnits,
      isAlive: () => false,
      now: () => NOW,
    });
    for (const ref of ["T-50", "T-51"]) {
      const rows = result.questions.filter((entry) => entry.ref === ref);
      assert.equal(rows.length, 1, `${ref} keeps its one awaiting row`);
      assert.equal(rows[0].kind, "awaiting");
    }
    const decisionRows = result.questions.filter((entry) => entry.ref === "T-52");
    assert.equal(decisionRows.length, 1, "T-52 keeps its blocked-decision row");
    assert.equal(decisionRows[0].kind, "blocked-decision");
    const evolutionRows = result.questions.filter((entry) => entry.ref === "E-9");
    assert.equal(evolutionRows.length, 1, "the stopped evolution keeps its evolution row");
    assert.equal(evolutionRows[0].kind, "evolution-stopped");
    assert.equal(
      result.questions.some((entry) => entry.kind === "stall"),
      false,
      "no card is listed twice",
    );
  });

  it("surfaces orphan-recovery escalations as blocked-decision questions and prints orphan recovery trail (TP-0829)", async () => {
    const dir = tempDir();
    const tasks = {
      awaiting: [],
      in_progress: [],
      blocked: [
        {
          identifier: "T-829",
          title: "Repeatedly orphaned task",
          status: "blocked",
          blocked_reason: "decision",
          meta: { loop_hold_code: "ORPHAN_RECOVERY_EXHAUSTED" },
        },
      ],
      in_review: [],
      todo: [],
    };
    const comments = {
      "T-829": [
        {
          kind: "question",
          author_kind: "system",
          body: "The supervisor stopped automatically recovering orphaned zombie sessions for `T-829` (2/2).",
          created_at: "2025-12-31T23:55:00Z",
        },
      ],
    };
    writeFileSync(
      join(dir, "orphan-recoveries.json"),
      JSON.stringify({
        version: 1,
        cards: {
          "T-829": { card: "T-829", round: 1, count: 2, max_recoveries: 2, escalated: true, last_action: "escalated", last_at: "2025-12-31T23:55:00Z" },
        },
        events: [
          {
            at: "2025-12-31T23:55:00Z",
            card: "T-829",
            round: 1,
            action: "escalated",
            pid: 7777,
            signal_path: "sigkill",
            recovery_count: 2,
            max_recoveries: 2,
            reason: "orphan recovery limit exceeded (2/2)",
          },
        ],
      }),
    );
    const { script } = sentinelCli(dir, { tasks, comments });
    const result = await consoleCycle(optsFor(dir, script), {
      run: noUnits,
      isAlive: () => false,
      now: () => NOW,
    });
    assert.equal(result.ok, true);
    const q = result.questions.find((entry) => entry.ref === "T-829");
    assert.ok(q, "escalated card surfaces in console questions");
    assert.equal(q.kind, "blocked-decision");
    assert.equal(q.code, "ORPHAN_RECOVERY_EXHAUSTED");
    assert.equal(result.orphan_recovery.total_events, 1);
    assert.equal(result.orphan_recovery.escalated, 1);

    let out = "";
    const code = await main(
      [
        "--state", join(dir, "supervisor.state.json"),
        "--config", join(dir, "config.env"),
        "--cli", script,
        "--agent", "alice",
        "--actor-kind", "claude",
        "--home", dir,
      ],
      { HOME: dir },
      { run: noUnits, isAlive: () => false, now: () => NOW },
      { out: (chunk) => { out += chunk; }, err: () => {} },
    );
    assert.equal(code, 0);
    assert.match(out, /T-829 \[blocked-decision\]/);
    assert.match(out, /orphan recovery: 1 event\(s\) \(recovered 0, settled 0, escalated 1\)/);
  });

  it("reports leaked_processes in console --json and prints leaked processes line in human output", async () => {
    const dir = tempDir();
    const { script, calls } = sentinelCli(dir, {
      tasks: { awaiting: [], in_progress: [], in_review: [], blocked: [], backlog: [], todo: [] },
      comments: {},
    });
    writeFileSync(
      join(dir, "sessions.state.json"),
      JSON.stringify({
        version: 3,
        poolPid: 4201,
        phase: "running",
        heartbeatAt: new Date(NOW).toISOString(),
        managedPids: [5201, 5202, 5203],
        projects: {
          "worker:T-1:r1": {
            kind: "worker-session",
            actorKind: "claude",
            card: "T-1",
            cwd: dir,
            pid: 5201,
            pidStart: "tok-5201",
            status: "running",
          },
        },
      }),
    );

    const customDeps = {
      run: noUnits,
      isAlive: (pid) => pid === 4201 || pid === 5201 || pid === 5202 || pid === 5203,
      startToken: (pid) => `tok-${pid}`,
      listChildProcesses: (ppid) =>
        ppid === 4201
          ? [
              { pid: 5201, ppid: 4201, command: "claude -p --input-format stream-json" },
              { pid: 5202, ppid: 4201, command: "claude -p --input-format stream-json" },
              { pid: 5203, ppid: 4201, command: "claude -p --input-format stream-json" },
            ]
          : [],
      now: () => NOW,
    };

    let jsonOut = "";
    const jsonCode = await main(
      [
        "--json",
        "--state", join(dir, "state.json"),
        "--config", join(dir, "config.env"),
        "--actor-kind", "claude",
        "--home", dir,
        "--cli", script,
      ],
      { HOME: dir, TP_CLI_CALLS: calls },
      customDeps,
      { out: (chunk) => { jsonOut += chunk; }, err: () => {} },
    );
    assert.equal(jsonCode, 0);
    const parsed = JSON.parse(jsonOut);
    assert.equal(parsed.leaked_processes, 2);
    assert.equal(parsed.orphaned_children.live_children, 3);
    assert.equal(parsed.orphaned_children.running_sessions, 1);
    assert.equal(parsed.orphaned_children.total, 2);

    let humanOut = "";
    const humanCode = await main(
      [
        "--state", join(dir, "state.json"),
        "--config", join(dir, "config.env"),
        "--actor-kind", "claude",
        "--home", dir,
        "--cli", script,
      ],
      { HOME: dir, TP_CLI_CALLS: calls },
      customDeps,
      { out: (chunk) => { humanOut += chunk; }, err: () => {} },
    );
    assert.equal(humanCode, 0);
    assert.match(humanOut, /leaked processes: 2 \(live children 3, running sessions 1, orphaned 2\)/);
  });
});

describe("the live-session console — TP-0826 host disk monitoring (read-only)", () => {
  const GIB = 1024 * 1024 * 1024;

  it("exposes host disk free space, threshold, and low-watermark status in console --json and human output without writing", async () => {
    const dir = tempDir();
    const sentinelFile = join(dir, "host-cache.bin");
    writeFileSync(sentinelFile, "keep-untouched", "utf8");
    const { script, calls } = sentinelCli(dir, {
      tasks: { awaiting: [], in_progress: [], in_review: [], blocked: [], backlog: [], todo: [] },
      comments: {},
    });
    const lowDisk = { path: dir, free_bytes: 1.5 * GIB, total_bytes: 100 * GIB };

    const jsonOut = [];
    const code = await main(
      [
        "--json",
        "--state", join(dir, "state.json"),
        "--config", join(dir, "config.env"),
        "--actor-kind", "claude",
        "--home", dir,
        "--cli", script,
      ],
      { HOME: dir, TP_CLI_CALLS: calls, MEERKAT_TASKPANEL_DISK_WARN_FREE_GB: "8" },
      { run: noUnits, isAlive: () => false, now: () => NOW, disk: lowDisk },
      { out: (text) => jsonOut.push(text), err: () => {} },
    );
    assert.equal(code, 0);
    const parsed = JSON.parse(jsonOut.join(""));
    assert.equal(parsed.host.disk_path, dir);
    assert.equal(parsed.host.disk_free_bytes, 1.5 * GIB);
    assert.equal(parsed.host.disk_free_gb, 1.5);
    assert.equal(parsed.host.disk_total_gb, 100);
    assert.equal(parsed.host.disk_warn_free_gb, 8);
    assert.equal(parsed.host.disk_low, true);
    assert.equal(parsed.host.disk_status, "low");
    assert.deepEqual(parsed.supervisor.host, parsed.host);

    const humanOut = [];
    await main(
      [
        "--state", join(dir, "state.json"),
        "--config", join(dir, "config.env"),
        "--actor-kind", "claude",
        "--home", dir,
        "--cli", script,
      ],
      { HOME: dir, TP_CLI_CALLS: calls, MEERKAT_TASKPANEL_DISK_WARN_FREE_GB: "8" },
      { run: noUnits, isAlive: () => false, now: () => NOW, disk: lowDisk },
      { out: (text) => humanOut.push(text), err: () => {} },
    );
    const human = humanOut.join("");
    assert.match(human, /host: disk 1\.5 GB free \(warn < 8 GB\) — LOW/);
    assert.match(human, /read-only alert \(no automatic host cleanup\)/);
    assert.equal(readFileSync(sentinelFile, "utf8"), "keep-untouched");

    // Healthy disk & live statfsSync path
    const okResult = await consoleCycle(
      optsFor(dir, script),
      {
        run: noUnits,
        isAlive: () => false,
        now: () => NOW,
        disk: { path: dir, free_bytes: 25 * GIB, total_bytes: 100 * GIB },
      },
      { HOME: dir, MEERKAT_TASKPANEL_DISK_WARN_FREE_GB: "8" },
    );
    assert.equal(okResult.host.disk_low, false);
    assert.equal(okResult.host.disk_status, "ok");

    const liveResult = await consoleCycle(
      optsFor(dir, script),
      { run: noUnits, isAlive: () => false, now: () => NOW },
      { HOME: dir },
    );
    assert.equal(typeof liveResult.host.disk_free_bytes, "number");
    assert.equal(typeof liveResult.host.disk_free_gb, "number");
    assert.equal(typeof liveResult.host.disk_warn_free_gb, "number");
    assert.equal(typeof liveResult.host.disk_low, "boolean");
  });
});
