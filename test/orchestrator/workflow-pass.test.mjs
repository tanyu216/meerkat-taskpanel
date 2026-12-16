/**
 * `runWorkflowPass` — the board-level glue the executor never sees.
 *
 * The planner and the runner are covered elsewhere; what only this file can
 * assert is the seam `board.mjs` builds around them: which `taskctl` calls the
 * pass makes, and what it says when a card it is accepting has no lane record.
 *
 * The board is a sentinel CLI (no database): every call answers from an argv
 * match, so the assertions are about what the loop did with the answer.
 *
 * Run with: node --test
 */

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, it } from "node:test";

import { rmSyncSafe } from "../helpers/cross-platform.mjs";

import { enqueueEvolutionDecision, runWorkflowPass } from "../../src/orchestrator/board.mjs";
import { parseArgs } from "../../src/orchestrator/options.mjs";
import { readCards } from "../../src/orchestrator/queue.mjs";

const dirs = [];
function tempDir() {
  const dir = mkdtempSync(join(tmpdir(), "tp-workflow-pass-"));
  dirs.push(dir);
  return dir;
}
after(() => {
  for (const dir of dirs) rmSyncSafe(dir);
});

/**
 * The verification image is the runtime image and ships no git — nothing is
 * installed with apt — so the cases that build a real repository skip there
 * (visible in the run's skipped count; `test/foundation/worktree.test.mjs` and
 * `test/release/prep.test.mjs` carry the same guard). The sentinel-board cases
 * above need no git and always run.
 */
const hasGit = spawnSync("git", ["--version"], { encoding: "utf8" }).status === 0;
const gitDescribe = hasGit ? describe : describe.skip;

/** An `approve` action, exactly as `workflowToWire` emits it. */
const APPROVE = {
  type: "approve",
  review_status: "in_review",
  review_ref: "PROJ-0002",
  original_ref: "PROJ-0001",
  round: 1,
  close_review: true,
  accepted_by: "loop-review",
};

/** The board answers the reconcile with that one action, and every write with ok. */
function sentinel(dir) {
  const script = join(dir, "sentinel-cli.mjs");
  const calls = join(dir, "calls.jsonl");
  writeFileSync(
    script,
    [
      'import { appendFileSync, readSync } from "node:fs";',
      "const argv = process.argv.slice(2);",
      // A comment's body no longer rides argv: the loop passes it as the
      // spawned process's stdin (TP-0563), so the sentinel logs both.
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
      `const plan = ${JSON.stringify({
        scanned: 0,
        actions: [],
        workflow: { actions: [APPROVE], alerts: [], changes: [], summary: { actions: 1, alerts: 0 } },
      })};`,
      'if (argv.includes("reconcile")) process.stdout.write(JSON.stringify({ ok: true, data: plan }));',
      'else if (argv.includes("list")) process.stdout.write(JSON.stringify({ ok: true, data: { tasks: [] } }));',
      'else process.stdout.write(JSON.stringify({ ok: true, data: {} }));',
    ].join("\n"),
  );
  return script;
}

function optsFor(dir, script, workspace, landing = null) {
  const argv = [
    "--state", join(dir, "state.json"),
    "--log", join(dir, "supervisor.log"),
    "--config", join(dir, "config.env"),
    "--cli", script,
    "--agent", "alice",
    "--actor-kind", "claude",
    "--home", dir,
    "--workspace", workspace,
  ];
  if (landing !== null) argv.push("--landing", landing);
  return parseArgs(argv, { HOME: dir });
}

const CONFIG = {
  workflow: true,
  assignee: null,
  reviewAgingMs: 60 * 60_000,
  maxActions: 20,
  claimUnassigned: false,
  // ADR 0027 — the loop's evolution defaults. Non-default on purpose: the
  // board only ever sees what this pass sends, so the assertion below is what
  // proves the resolver's values cross the process boundary.
  evolutionSliceRounds: 3,
  evolutionMaxRounds: 30,
};

async function run(dir, workspace, landing = null) {
  const logs = [];
  const result = await runWorkflowPass(
    optsFor(dir, sentinel(dir), workspace, landing),
    CONFIG,
    (line) => logs.push(String(line)),
  );
  return { result, logs };
}

/** Every `taskctl` call the sentinel saw, oldest first. */
function callsOf(dir) {
  const path = join(dir, "calls.jsonl");
  if (!existsSync(path)) return [];
  return readFileSync(path, "utf8")
    .trim()
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line));
}

/** The `comment add` calls for one card, optionally of one kind. */
function commentWrites(dir, ref, kind = null) {
  return callsOf(dir).filter(({ argv }) => {
    // The logged argv is what the sentinel receives: the CLI path's own
    // `--json --agent …` prefix comes first, so the verb is found, not indexed.
    const at = argv.indexOf("comment");
    return (
      at !== -1 &&
      argv[at + 1] === "add" &&
      argv[at + 2] === ref &&
      (kind === null || argv[argv.indexOf("--kind") + 1] === kind)
    );
  });
}

/** The body is the stdin the loop piped in — `--file -` on the argv (TP-0563). */
function commentBody(call) {
  return String(call.input ?? "");
}

describe("enqueueEvolutionDecision — the decision packet", () => {
  const CARD = {
    identifier: "E-1",
    status: "todo",
    delivery_round: 2,
    evolution: { goal: "reach the goal", slice_rounds: 4, max_rounds: 12 },
    meta: {
      checkpoint_round: "1",
      round_plan: JSON.stringify({ round: 1, refs: ["PROJ-0009"] }),
      round_digest: JSON.stringify({
        round: 1,
        met: 1,
        partial: 1,
        not_met: 2,
        metric: 0.5,
        plan_hash: "abc",
        must_fix: ["tighten two"],
      }),
    },
  };
  const ACTION = { rework_round: 2, round: 1, decision: "replan", project_id: "P" };
  const HISTORY = [
    { identifier: "PROJ-0001", status: "done", meta: { plan_round: "1" } },
    { identifier: "PROJ-0002", status: "todo", meta: { plan_round: "1" } },
  ];
  const REVIEW = { identifier: "PROJ-0100", review_round: 1 };
  const REPORT = { round: 1, conclusion: "VERDICT: REJECT\nfindings" };

  /** A sentinel `taskctl` for the seam's own reads. */
  function board({ fail = null, card = CARD, history = HISTORY, reviews = [REVIEW], reports = [REPORT] } = {}) {
    const calls = [];
    const invoke = (args) => {
      calls.push(args);
      const isGet = args[0] === "issue" && args[1] === "get";
      const isList = args[0] === "issue" && args[1] === "list";
      if (isGet && args[2] === card.identifier) {
        return fail === "card" ? { ok: false, error: "board down" } : { ok: true, data: { task: card } };
      }
      if (isGet) {
        return fail === "review"
          ? { ok: false, error: "board down" }
          : { ok: true, data: { task: REVIEW, reports } };
      }
      if (isList && args.includes("--review-of")) {
        return fail === "reviews" ? { ok: false, error: "board down" } : { ok: true, data: { tasks: reviews } };
      }
      if (isList) {
        return fail === "history" ? { ok: false, error: "board down" } : { ok: true, data: { tasks: history } };
      }
      return { ok: true, data: {} };
    };
    return { invoke, calls };
  }

  const run = (dir, { invoke, card = CARD, action = ACTION } = {}) => {
    const logs = [];
    const result = enqueueEvolutionDecision({
      stateDir: dir,
      action: card === null ? action : { ...action, original_ref: card.identifier },
      invoke,
      log: (line, meta) => logs.push({ line: String(line), ...(meta ?? {}) }),
      agent: "alice",
      resolveTarget: () => ({ ok: true, dir: "/tmp/project" }),
    });
    return { result, logs };
  };

  it("attaches the packet built from the card, the reviewed increment and the newest review", (t) => {
    const dir = tempDir();
    const { invoke, calls } = board();
    const { result, logs } = run(dir, { invoke });

    assert.equal(result.ok, true);
    assert.equal(result.coalesced, false);
    const row = readCards(dir).value.cards[0];
    assert.equal(row.role, "replan");
    assert.equal(row.card, "E-1");
    assert.equal(row.round, 2);
    assert.deepEqual(row.decision_packet, {
      version: 1,
      round: 2,
      max_rounds: 12,
      slice_rounds: 4,
      checkpoint_round: 1,
      digest: {
        round: 1,
        met: 1,
        partial: 1,
        not_met: 2,
        metric: 0.5,
        plan_hash: "abc",
        must_fix: ["tighten two"],
      },
      increment: [
        { ref: "PROJ-0001", status: "done" },
        { ref: "PROJ-0002", status: "todo" },
      ],
      plan_refs: ["PROJ-0009"],
      last_review: { round: 1, verdict: "REJECT" },
    });
    assert.equal(logs.filter((entry) => entry.level === "warn").length, 0, "no warning on success");

    // The increment is read by `meta.evolution_of` + the digest's round — never
    // by `--parent`, which the reject path has already detached.
    const history = calls.find((argv) => argv.includes("list") && !argv.includes("--review-of"));
    assert.ok(history, "the increment was read");
    assert.ok(history.includes("--include-archived"));
    assert.equal(history[history.indexOf("--meta") + 1], "evolution_of=E-1");
    assert.equal(history.lastIndexOf("--meta") === history.indexOf("--meta"), false);
    assert.deepEqual(
      history.filter((value, index) => history[index - 1] === "--meta"),
      ["evolution_of=E-1", "plan_round=1"],
    );
    assert.equal(history.includes("--parent"), false, "the detached increment is not read by edge");
    // The review is read through its own card, not its listing projection.
    assert.ok(calls.some((argv) => argv.includes("--review-of") && argv.includes("E-1")));
    assert.ok(calls.some((argv) => argv.includes("get") && argv.includes("PROJ-0100")));
  });

  it("omits the packet, logs once, and still enqueues when a read fails", (t) => {
    for (const fail of ["card", "history", "reviews", "review"]) {
      const dir = tempDir();
      const { invoke } = board({ fail });
      const { result, logs } = run(dir, { invoke });

      assert.equal(result.ok, true, `${fail}: the row still enqueues`);
      const row = readCards(dir).value.cards[0];
      assert.equal(row.card, "E-1", fail);
      assert.equal(row.decision_packet, undefined, `${fail}: no packet is attached`);
      assert.equal(logs.filter((entry) => entry.level === "warn").length, 1, `${fail}: one warning`);
      assert.match(logs.find((entry) => entry.level === "warn").line, /decision packet omitted/);
    }
  });

  it("reuses a pending row's packet instead of reading again", (t) => {
    const dir = tempDir();
    const first = board();
    run(dir, { invoke: first.invoke });
    const packet = readCards(dir).value.cards[0].decision_packet;
    const readsBefore = first.calls.length;

    // The retry's reads fail; the pending row's packet still lets it enqueue.
    const second = board({ fail: "card" });
    const { result, logs } = run(dir, { invoke: second.invoke });
    assert.equal(result.ok, true);
    assert.equal(result.coalesced, true);
    assert.equal(second.calls.length, 0, "a pending packet means no second read");
    assert.deepEqual(readCards(dir).value.cards[0].decision_packet, packet);
    assert.equal(logs.length, 0);
    assert.ok(readsBefore > 0);
  });

  it("still refuses when the project directory cannot be resolved", (t) => {
    const dir = tempDir();
    const { invoke } = board();
    const result = enqueueEvolutionDecision({
      stateDir: dir,
      action: { ...ACTION, original_ref: "E-1" },
      invoke,
      log: () => {},
      agent: "alice",
      resolveTarget: () => ({ ok: false, code: "PROJECT_NOT_FOUND" }),
    });
    assert.equal(result.ok, false);
    assert.equal(result.error, "PROJECT_NOT_FOUND");
    assert.equal(readCards(dir).value.cards.length, 0);
  });
});

describe("runWorkflowPass — the evolution loop defaults", () => {
  it("sends both to the board's reconcile instead of letting it fall back to 12", async () => {
    const dir = tempDir();
    await run(dir, "shared");

    const calls = readFileSync(join(dir, "calls.jsonl"), "utf8")
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line));
    const reconcile = calls.find(
      ({ argv }) => argv.includes("reconcile") && argv.includes("--workflow"),
    );
    assert.ok(reconcile, `no reconcile call: ${JSON.stringify(calls)}`);
    for (const [flag, value] of [
      ["--evolution-slice-rounds", "3"],
      ["--evolution-max-rounds", "30"],
    ]) {
      const at = reconcile.argv.indexOf(flag);
      assert.notEqual(at, -1, `${flag} is missing from ${JSON.stringify(reconcile)}`);
      assert.equal(reconcile.argv[at + 1], value, `${flag} carries the resolved value`);
    }
  });
});

describe("runWorkflowPass — an acceptance with no lane record", () => {
  it("accepts but records an unlanded hold: done must not read as landed", async () => {
    const dir = tempDir();
    const { result, logs } = await run(dir, "worktree");

    assert.equal(result.executed, 1, "the acceptance still runs");
    assert.equal(result.failed, 0);
    assert.ok(
      logs.some((line) => /PROJ-0001 is done but has no lane record/.test(line)),
      `the missing record is announced: ${JSON.stringify(logs)}`,
    );
    assert.ok(
      logs.some((line) => /done does not imply the branch was merged/.test(line)),
      "the log says what the reader should not conclude",
    );
    const holds = JSON.parse(readFileSync(join(dir, "landing-holds.json"), "utf8"));
    assert.equal(holds.cards["PROJ-0001"].kind, "unlanded");
    assert.equal(holds.cards["PROJ-0001"].code, "WORKSPACE_UNLANDED");
    // The person who never runs console/doctor still sees the hold: the card
    // trail carries the code and what to do.
    const changes = commentWrites(dir, "PROJ-0001", "change");
    assert.equal(changes.length, 1, "one hold, one comment");
    assert.match(commentBody(changes[0]), /WORKSPACE_UNLANDED/);
    assert.match(commentBody(changes[0]), /reopen the card/);
  });

  it("stays quiet in shared mode, where no lane is expected", async () => {
    const dir = tempDir();
    const { result, logs } = await run(dir, "shared");

    assert.equal(result.executed, 1);
    assert.equal(
      logs.some((line) => /has no lane record/.test(line)),
      false,
      `shared mode never had a lane to land: ${JSON.stringify(logs)}`,
    );
    assert.equal(existsSync(join(dir, "landing-holds.json")), false, "no hold in shared mode");
  });
});

gitDescribe("runWorkflowPass — a landing blocked on a dirty target", () => {
  function git(cwd, ...args) {
    const result = spawnSync("git", args, { cwd, encoding: "utf8" });
    assert.equal(result.status, 0, `${args.join(" ")}: ${result.stderr}`);
    return result.stdout;
  }

  function repository() {
    const projectDir = tempDir();
    git(projectDir, "init", "-b", "dev");
    git(projectDir, "config", "core.autocrlf", "false");
    git(projectDir, "config", "user.email", "test@example.com");
    git(projectDir, "config", "user.name", "Test");
    writeFileSync(join(projectDir, "README.md"), "# p\n");
    git(projectDir, "add", "README.md");
    git(projectDir, "commit", "-m", "init");
    const path = join(projectDir, ".worktrees", "PROJ-0001");
    git(projectDir, "worktree", "add", "-b", "lane/PROJ-0001", path, "dev");
    // The lane has work to land, and it rewrites README.md, so a human edit to
    // that file is inside the incoming delta and blocks the landing (TP-0553:
    // a tracked change outside the delta no longer blocks).
    writeFileSync(join(path, "README.md"), "# p\nlane edit\n");
    git(path, "add", "README.md");
    git(path, "commit", "-m", "lane: README");
    return { projectDir, path };
  }

  function seedRecord(dir, { projectDir, path }) {
    writeFileSync(
      join(dir, "workspaces.json"),
      JSON.stringify({
        version: 1,
        workspaces: [
          {
            identifier: "PROJ-0001",
            round: 1,
            path,
            branch: "lane/PROJ-0001",
            base_ref: "dev",
            project_dir: projectDir,
            created_by_loop: true,
          },
        ],
      }),
    );
  }

  function holds(dir) {
    try {
      return JSON.parse(readFileSync(join(dir, "landing-holds.json"), "utf8"));
    } catch {
      return { version: 1, cards: {} };
    }
  }

  it("counts dirty landings, then clears the hold when the target is clean", async () => {
    // The same human act (clean the checkout) is the recovery under both
    // strategies; only the code the landing refuses with differs.
    for (const { landing, code } of [
      { landing: null, code: "WORKSPACE_TARGET_BUSY" },
      { landing: "checkout", code: "WORKSPACE_TARGET_DIRTY" },
    ]) {
      const dir = tempDir();
      const { projectDir, path } = repository();
      seedRecord(dir, { projectDir, path });
      // The project's shared checkout carries a tracked edit to a file the
      // lane's delta writes: the landing cannot publish, and `checkout` cannot
      // merge at all. An untracked file outside that delta sits beside it and
      // is not itself a reason to defer (TP-0295, TP-0553).
      writeFileSync(join(projectDir, "README.md"), "# p\nhuman edit\n");
      writeFileSync(join(projectDir, "notes.txt"), "uncommitted\n");

      const first = await run(dir, "worktree", landing);
      assert.equal(first.result.executed, 0, `${code}: nothing is written while the target is dirty`);
      assert.equal(first.result.failed, 1, `${code}: the first two dirty landings are still retries`);
      const entry = holds(dir).cards["PROJ-0001"];
      assert.equal(entry.count, 1, code);
      assert.equal(entry.code, code, `${code}: the strategy's own refusal code is the hold's`);
      assert.equal(entry.project_dir, projectDir, code);
      assert.deepEqual(entry.dirty, [" M README.md"], `${code}: the tracked path is the blocker`);
      assert.match(
        first.logs.find((line) => /landing .* blocked/.test(line)) ?? "",
        /README\.md/,
        `${code}: the log names the dirty file`,
      );

      await run(dir, "worktree", landing);
      const third = await run(dir, "worktree", landing);
      assert.equal(holds(dir).cards["PROJ-0001"].count, 3, `${code}: the streak is the hold evidence`);
      assert.equal(third.result.blocked, 1, `${code}: the held retry is no longer a failure`);
      assert.equal(third.result.failed, 0, code);

      // The human reverts the tracked edit; the next tick's landing is the
      // recovery. The untracked file stays and is left alone by the landing.
      git(projectDir, "checkout", "--", "README.md");
      const recovered = await run(dir, "worktree", landing);
      assert.equal(recovered.result.executed, 1, `${code}: the acceptance now lands`);
      assert.equal(holds(dir).cards["PROJ-0001"], undefined, `${code}: the clean landing clears the hold`);
      assert.ok(
        recovered.logs.some((line) => /landing hold cleared for PROJ-0001/.test(line)),
        `${code}: the recovery is announced: ${JSON.stringify(recovered.logs)}`,
      );
    }
  });

  it("writes the hold on the card once, and again only when the paths change", async () => {
    const dir = tempDir();
    const { projectDir, path } = repository();
    seedRecord(dir, { projectDir, path });

    // TP-0295: an untracked file blocks only where the incoming delta writes
    // its path. The lane commits notes.txt, so the human's untracked copy of it
    // is in the way; scratch.txt is outside that delta and is left alone.
    const commitOnLane = (name, content) => {
      writeFileSync(join(path, name), content);
      git(path, "add", name);
      git(path, "commit", "-m", `lane: ${name}`);
    };
    commitOnLane("notes.txt", "lane notes\n");
    writeFileSync(join(projectDir, "scratch.txt"), "outside the delta\n");
    writeFileSync(join(projectDir, "notes.txt"), "uncommitted\n");

    const firstRun = await run(dir, "worktree");
    assert.equal(firstRun.result.executed, 0, "nothing lands while the delta's path is in the way");
    const first = commentWrites(dir, "PROJ-0001", "change");
    assert.equal(first.length, 1, "the first dirty landing is on the card");
    assert.match(commentBody(first[0]), /WORKSPACE_TARGET_BUSY/);
    assert.match(commentBody(first[0]), /\?\? notes\.txt/);
    assert.doesNotMatch(
      commentBody(first[0]),
      /scratch\.txt/,
      "an untracked file outside the incoming delta is not the blocker (TP-0295)",
    );
    assert.match(commentBody(first[0]), /Remedy:/);
    assert.match(commentBody(first[0]), /next tick/);

    // The retries are the same hold: one comment, not one per tick.
    await run(dir, "worktree");
    await run(dir, "worktree");
    assert.equal(commentWrites(dir, "PROJ-0001", "change").length, 1, "a retry stays silent");

    // New paths are new information: one more comment that names them. A new
    // path blocks only when the delta writes it, so the lane commits it too.
    commitOnLane("more.txt", "lane more\n");
    writeFileSync(join(projectDir, "more.txt"), "also uncommitted\n");
    await run(dir, "worktree");
    const changed = commentWrites(dir, "PROJ-0001", "change");
    assert.equal(changed.length, 2, "the changed dirty list is announced");
    assert.match(commentBody(changed[1]), /notes\.txt/);
    assert.match(commentBody(changed[1]), /more\.txt/);
    assert.doesNotMatch(commentBody(changed[1]), /scratch\.txt/);

    // The human cleans the checkout; the landing recovers and the card says so.
    // scratch.txt stays untracked: a path outside the delta never blocked it.
    rmSync(join(projectDir, "notes.txt"));
    rmSync(join(projectDir, "more.txt"));
    await run(dir, "worktree");
    const cleared = commentWrites(dir, "PROJ-0001", "note").filter((call) =>
      /hold cleared/i.test(commentBody(call)),
    );
    assert.equal(cleared.length, 1, "the clear is a note on the card");
    assert.match(commentBody(cleared[0]), new RegExp(projectDir.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")));
    assert.equal(commentWrites(dir, "PROJ-0001", "change").length, 2, "clearing adds no change comment");
    assert.equal(
      readFileSync(join(projectDir, "scratch.txt"), "utf8"),
      "outside the delta\n",
      "the untracked file outside the delta is not a blocker and was never touched (TP-0295)",
    );

    // A repeated clear has no entry to clear: still one note, no spam.
    await run(dir, "worktree");
    assert.equal(
      commentWrites(dir, "PROJ-0001", "note").filter((call) => /hold cleared/i.test(commentBody(call)))
        .length,
      1,
      "a second clear does not repeat the note",
    );
  });

  it("writes no hold comment when the landing is clean from the start", async () => {
    const dir = tempDir();
    const { projectDir, path } = repository();
    seedRecord(dir, { projectDir, path });

    const { result } = await run(dir, "worktree");
    assert.equal(result.executed, 1);
    assert.deepEqual(commentWrites(dir, "PROJ-0001", "change"), [], "no hold, no change comment");
    assert.equal(
      commentWrites(dir, "PROJ-0001", "note").filter((call) => /hold cleared/i.test(commentBody(call)))
        .length,
      0,
      "no hold was ever recorded, so nothing was cleared",
    );
  });
});

gitDescribe("runWorkflowPass — QS-0014: the board's own .meerkat/ export", () => {
  function git(cwd, ...args) {
    const result = spawnSync("git", args, { cwd, encoding: "utf8" });
    assert.equal(result.status, 0, `${args.join(" ")}: ${result.stderr}`);
    return result.stdout;
  }

  it("lands past a tracked, modified card.md on the checkout's own branch", async () => {
    const dir = tempDir();
    const projectDir = tempDir();
    git(projectDir, "init", "-b", "dev");
    git(projectDir, "config", "core.autocrlf", "false");
    git(projectDir, "config", "user.email", "test@example.com");
    git(projectDir, "config", "user.name", "Test");
    writeFileSync(join(projectDir, "README.md"), "# p\n");
    // The project tracks the loop's export — the real-user choice QS-0014 made.
    mkdirSync(join(projectDir, ".meerkat", "PROJ-0001"), { recursive: true });
    writeFileSync(join(projectDir, ".meerkat", "PROJ-0001", "card.md"), "# Card\n");
    git(projectDir, "add", "README.md", ".meerkat/PROJ-0001/card.md");
    git(projectDir, "commit", "-m", "init, with the exported card");

    const path = join(projectDir, ".worktrees", "PROJ-0001");
    git(projectDir, "worktree", "add", "-b", "lane/PROJ-0001", path, "dev");
    writeFileSync(
      join(dir, "workspaces.json"),
      JSON.stringify({
        version: 1,
        workspaces: [
          {
            identifier: "PROJ-0001",
            round: 1,
            path,
            branch: "lane/PROJ-0001",
            base_ref: "dev",
            project_dir: projectDir,
            created_by_loop: true,
          },
        ],
      }),
    );
    // The lane has work to land.
    writeFileSync(join(path, "lane.txt"), "landed\n");
    git(path, "add", "lane.txt");
    git(path, "commit", "-m", "lane work");
    // The hub rewrote the export after the lane was created. The file is
    // tracked and dirty in the checkout that holds the integration branch, and
    // no merge_ref is declared: the incident's exact shape. The lane's delta
    // (lane.txt) does not write it, so the fast-forward is allowed (TP-0553).
    writeFileSync(join(projectDir, ".meerkat", "PROJ-0001", "card.md"), "# Card\n\n## Report\nnew\n");
    assert.match(git(projectDir, "status", "--porcelain"), /M \.meerkat\/PROJ-0001\/card\.md/);

    const { result, logs } = await run(dir, "worktree");

    assert.equal(result.executed, 1, `the acceptance lands: ${JSON.stringify(logs)}`);
    assert.equal(result.failed, 0);
    assert.equal(
      existsSync(join(dir, "landing-holds.json")),
      false,
      "the board's own file is not a hold",
    );
    // The original is settled as approved and the review card closes in the same atomic call.
    const calls = callsOf(dir);
    const settle = calls.find(({ argv }) =>
      argv.some((_, i) => argv[i] === "issue" && argv[i + 1] === "settle" && argv[i + 2] === "PROJ-0001"),
    );
    assert.ok(settle, `the original settles atomically: ${JSON.stringify(calls)}`);
    for (const [flag, value] of [
      ["--outcome", "approve"],
      ["--review-ref", "PROJ-0002"],
    ]) {
      const at = settle.argv.indexOf(flag);
      assert.notEqual(at, -1, `${flag} is missing from ${JSON.stringify(settle)}`);
      assert.equal(settle.argv[at + 1], value, `${flag} carries the expected value`);
    }
    // The export is untouched and still modified: the board never committed it.
    assert.equal(
      readFileSync(join(projectDir, ".meerkat", "PROJ-0001", "card.md"), "utf8"),
      "# Card\n\n## Report\nnew\n",
    );
    assert.match(git(projectDir, "status", "--porcelain"), /M \.meerkat\/PROJ-0001\/card\.md/);
    assert.match(git(projectDir, "log", "-1", "--format=%s"), /merge: PROJ-0001/);
  });
});
