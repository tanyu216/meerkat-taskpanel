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
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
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
  writeFileSync(
    script,
    [
      "const argv = process.argv.slice(2);",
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

function optsFor(dir, script, workspace) {
  return parseArgs(
    [
      "--state", join(dir, "state.json"),
      "--log", join(dir, "supervisor.log"),
      "--config", join(dir, "config.env"),
      "--cli", script,
      "--agent", "alice",
      "--actor-kind", "claude",
      "--home", dir,
      "--workspace", workspace,
    ],
    { HOME: dir },
  );
}

const CONFIG = {
  workflow: true,
  assignee: null,
  reviewAgingMs: 60 * 60_000,
  maxActions: 20,
  claimUnassigned: false,
};

async function run(dir, workspace) {
  const logs = [];
  const result = await runWorkflowPass(optsFor(dir, sentinel(dir), workspace), CONFIG, (line) =>
    logs.push(String(line)),
  );
  return { result, logs };
}

describe("runWorkflowPass — an acceptance with no lane record", () => {
  it("says so, and still accepts: the record is evidence, not a gate", async () => {
    const { result, logs } = await run(tempDir(), "worktree");

    assert.equal(result.executed, 1, "the acceptance still runs");
    assert.equal(result.failed, 0);
    assert.ok(
      logs.some((line) => /PROJ-0001 has no lane record/.test(line)),
      `the missing record is announced: ${JSON.stringify(logs)}`,
    );
    assert.ok(
      logs.some((line) => /done does not imply the branch was merged/.test(line)),
      "the log says what the reader should not conclude",
    );
  });

  it("stays quiet in shared mode, where no lane is expected", async () => {
    const { result, logs } = await run(tempDir(), "shared");

    assert.equal(result.executed, 1);
    assert.equal(
      logs.some((line) => /has no lane record/.test(line)),
      false,
      `shared mode never had a lane to land: ${JSON.stringify(logs)}`,
    );
  });
});

describe("runWorkflowPass — a landing blocked on a dirty target", () => {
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
    const dir = tempDir();
    const { projectDir, path } = repository();
    seedRecord(dir, { projectDir, path });
    // The project's shared checkout is dirty: the lane cannot be merged.
    writeFileSync(join(projectDir, "notes.txt"), "uncommitted\n");

    const first = await run(dir, "worktree");
    assert.equal(first.result.executed, 0, "nothing is written while the merge is refused");
    assert.equal(first.result.failed, 1, "the first two dirty landings are still retries");
    const entry = holds(dir).cards["PROJ-0001"];
    assert.equal(entry.count, 1);
    assert.equal(entry.code, "WORKSPACE_TARGET_DIRTY");
    assert.equal(entry.project_dir, projectDir);
    assert.deepEqual(entry.dirty, ["?? notes.txt"]);
    assert.match(
      first.logs.find((line) => /landing .* blocked/.test(line)) ?? "",
      /notes\.txt/,
    );

    await run(dir, "worktree");
    const third = await run(dir, "worktree");
    assert.equal(holds(dir).cards["PROJ-0001"].count, 3, "the streak is the hold evidence");
    assert.equal(third.result.blocked, 1, "the held retry is no longer counted as a failure");
    assert.equal(third.result.failed, 0);

    // The human cleans the checkout; the next tick's merge is the recovery.
    rmSync(join(projectDir, "notes.txt"));
    const recovered = await run(dir, "worktree");
    assert.equal(recovered.result.executed, 1, "the acceptance now lands");
    assert.equal(holds(dir).cards["PROJ-0001"], undefined, "the clean merge clears the hold");
    assert.ok(
      recovered.logs.some((line) => /landing hold cleared for PROJ-0001/.test(line)),
      `the recovery is announced: ${JSON.stringify(recovered.logs)}`,
    );
  });
});
