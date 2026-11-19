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
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, it } from "node:test";

import { runWorkflowPass } from "../../src/orchestrator/board.mjs";
import { parseArgs } from "../../src/orchestrator/options.mjs";

const dirs = [];
function tempDir() {
  const dir = mkdtempSync(join(tmpdir(), "tp-workflow-pass-"));
  dirs.push(dir);
  return dir;
}
after(() => {
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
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
      'import { appendFileSync } from "node:fs";',
      "const argv = process.argv.slice(2);",
      `appendFileSync(${JSON.stringify(calls)}, JSON.stringify(argv) + "\\n");`,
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
  return callsOf(dir).filter((argv) => {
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

function commentBody(argv) {
  return String(argv[argv.indexOf("--body") + 1] ?? "");
}

describe("runWorkflowPass — the evolution loop defaults", () => {
  it("sends both to the board's reconcile instead of letting it fall back to 12", async () => {
    const dir = tempDir();
    await run(dir, "shared");

    const calls = readFileSync(join(dir, "calls.jsonl"), "utf8")
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line));
    const reconcile = calls.find(
      (argv) => argv.includes("reconcile") && argv.includes("--workflow"),
    );
    assert.ok(reconcile, `no reconcile call: ${JSON.stringify(calls)}`);
    for (const [flag, value] of [
      ["--evolution-slice-rounds", "3"],
      ["--evolution-max-rounds", "30"],
    ]) {
      const at = reconcile.indexOf(flag);
      assert.notEqual(at, -1, `${flag} is missing from ${JSON.stringify(reconcile)}`);
      assert.equal(reconcile[at + 1], value, `${flag} carries the resolved value`);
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
    git(projectDir, "config", "user.email", "test@example.com");
    git(projectDir, "config", "user.name", "Test");
    writeFileSync(join(projectDir, "README.md"), "# p\n");
    git(projectDir, "add", "README.md");
    git(projectDir, "commit", "-m", "init");
    const path = join(projectDir, ".worktrees", "PROJ-0001");
    git(projectDir, "worktree", "add", "-b", "lane/PROJ-0001", path, "dev");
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
      // The project's shared checkout carries a tracked edit: the landing cannot
      // publish, and `checkout` cannot merge at all. An untracked file sits
      // beside it and is not itself a reason to defer (TP-0295).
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
    const cleared = commentWrites(dir, "PROJ-0001", "note").filter((argv) =>
      /hold cleared/i.test(commentBody(argv)),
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
      commentWrites(dir, "PROJ-0001", "note").filter((argv) => /hold cleared/i.test(commentBody(argv)))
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
      commentWrites(dir, "PROJ-0001", "note").filter((argv) => /hold cleared/i.test(commentBody(argv)))
        .length,
      0,
      "no hold was ever recorded, so nothing was cleared",
    );
  });
});
