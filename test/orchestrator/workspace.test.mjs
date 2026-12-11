/**
 * The loop's per-card workspace: a git worktree + lane branch created before a
 * worker is dispatched, merged onto the project's integration branch when the card
 * is accepted, and removed only after the card is terminal.
 *
 * The git half is a command runner injected into every function, so the tests
 * never shell out (the one integration leg at the bottom skips when git is not
 * installed).
 */

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, it } from "node:test";

import { createDirLink } from "../helpers/cross-platform.mjs";

import * as ws from "../../src/orchestrator/workspace.mjs";

const OK = (stdout = "") => ({ status: 0, stdout, stderr: "" });
const FAIL = (stderr = "boom", status = 1) => ({ status, stdout: "", stderr });

/** A runner that answers by matching the joined argv; records every call. */
function recorder(responses = []) {
  const calls = [];
  const run = (cmd, argv, options) => {
    calls.push({ cmd, argv, options });
    const key = `${cmd} ${argv.join(" ")}`;
    for (const [match, result] of responses) {
      if (key.includes(match)) return typeof result === "function" ? result(cmd, argv, options) : result;
    }
    return OK("");
  };
  return { run, calls };
}

const entryNone = null;

describe("orchestrator/workspace — names and refs", () => {
  it("names the worktree and the lane branch by identifier, round and title slug", () => {
    assert.equal(ws.worktreeName("TP-0001", 1), "TP-0001");
    assert.equal(ws.worktreeName("TP-0001", 2), "TP-0001-r2");
    assert.equal(ws.laneBranch("TP-0001", 1), "lane/TP-0001");
    assert.equal(ws.laneBranch("TP-0001", 3), "lane/TP-0001-r3");
    assert.equal(ws.workspacePath("/p", "TP-0001", 2), join("/p", ".worktrees", "TP-0001-r2"));

    // A title adds one readable segment after the round, in the branch and in
    // the directory equally: lane/<taskid>[-r<round>]-<slug>.
    assert.equal(ws.worktreeName("TP-0001", 1, "Fix the rail"), "TP-0001-fix-the-rail");
    assert.equal(ws.worktreeName("TP-0001", 2, "Fix the rail"), "TP-0001-r2-fix-the-rail");
    assert.equal(ws.laneBranch("TP-0001", 2, "Fix the rail"), "lane/TP-0001-r2-fix-the-rail");
    assert.equal(
      ws.workspacePath("/p", "TP-0001", 2, "Fix the rail"),
      join("/p", ".worktrees", "TP-0001-r2-fix-the-rail"),
    );
    assert.equal(ws.worktreeName("TP-0001", 2, null), "TP-0001-r2", "no title, no slug");
  });

  it("slugifies a title to lower-case ASCII words, capped, empty when nothing survives", () => {
    assert.equal(ws.laneSlug("Fix the rail"), "fix-the-rail");
    assert.equal(ws.laneSlug("  --Weird__title!!  "), "weird-title");
    assert.equal(ws.laneSlug("Café/Über"), "caf-ber", "non-ASCII is a word separator");
    assert.equal(ws.laneSlug("修复侧栏溢出"), "", "a title with no ASCII words has no slug");
    assert.equal(ws.laneSlug(undefined), "");
    assert.equal(ws.laneSlug("a".repeat(60)), "a".repeat(40));
    const long = ws.laneSlug("word ".repeat(20));
    assert.ok(long.length <= 40);
    assert.equal(long.endsWith("-"), false, "a cap never leaves a dangling separator");
  });

  it("sanitizes an identifier with taskDirName so it cannot escape the directory", () => {
    assert.equal(ws.worktreeName("../x", 1), ".._x");
    assert.equal(ws.worktreeName("a b/c", 1), "a_b_c");
  });

  it("reads the project directory's current branch, and refuses a detached HEAD", () => {
    const current = recorder([["rev-parse --abbrev-ref HEAD", OK("dev\n")]]);
    assert.deepEqual(ws.currentBranch({ projectDir: "/p", run: current.run }), { ok: true, ref: "dev" });

    const detached = ws.currentBranch({ projectDir: "/p", run: () => OK("HEAD\n") });
    assert.equal(detached.ok, false);
    assert.equal(detached.code, "WORKSPACE_DETACHED_HEAD");

    const notGit = ws.currentBranch({ projectDir: "/p", run: () => FAIL("not a repository") });
    assert.equal(notGit.ok, false);
    assert.equal(notGit.code, "WORKSPACE_BASE_UNRESOLVED");
  });

  it("prefers the project's base_ref, then the previous round's branch, then the current branch", () => {
    const current = recorder([["rev-parse --abbrev-ref HEAD", OK("dev\n")]]);
    assert.deepEqual(
      ws.resolveBaseRef({ projectDir: "/p", entry: { base_ref: "main" }, previousBranch: null, run: current.run }),
      { ok: true, ref: "main", source: "project" },
    );
    assert.deepEqual(
      ws.resolveBaseRef({ projectDir: "/p", entry: entryNone, previousBranch: "lane/TP-0001", run: current.run }),
      { ok: true, ref: "lane/TP-0001", source: "previous" },
    );
    assert.deepEqual(
      ws.resolveBaseRef({ projectDir: "/p", entry: entryNone, previousBranch: null, run: current.run }),
      { ok: true, ref: "dev", source: "current" },
    );
  });

  it("probes a ref with rev-parse --verify --quiet and separates absent from unprobeable", () => {
    const present = recorder([["rev-parse --verify --quiet", OK("abc123\n")]]);
    assert.deepEqual(ws.probeRef({ projectDir: "/p", ref: "lane/x", run: present.run }), {
      ok: true,
      exists: true,
    });
    assert.deepEqual(present.calls[0].argv, [
      "-C",
      "/p",
      "rev-parse",
      "--verify",
      "--quiet",
      "lane/x^{commit}",
    ]);

    assert.deepEqual(
      ws.probeRef({ projectDir: "/p", ref: "lane/x", run: () => FAIL("", 1) }),
      { ok: true, exists: false },
      "exit 1 is an absent ref",
    );

    const broken = ws.probeRef({
      projectDir: "/p",
      ref: "lane/x",
      run: () => FAIL("fatal: not a git repository", 128),
    });
    assert.equal(broken.ok, false, "exit 128 is not an absent ref");
    assert.equal(broken.code, "WORKSPACE_BASE_UNRESOLVED");

    const noGit = ws.probeRef({ projectDir: "/p", ref: "lane/x", run: () => null });
    assert.equal(noGit.ok, false, "git could not start");
  });

  it("falls back to the current branch when the previous round's lane branch is gone", () => {
    const run = (cmd, argv) => {
      const key = argv.join(" ");
      if (key.includes("rev-parse --verify --quiet")) return FAIL("", 1);
      if (key.includes("rev-parse --abbrev-ref HEAD")) return OK("dev\n");
      return OK("");
    };
    assert.deepEqual(
      ws.resolveBaseRef({
        projectDir: "/p",
        entry: entryNone,
        previousBranch: "lane/TP-0009-r2",
        run,
      }),
      { ok: true, ref: "dev", source: "current", skipped_previous: "lane/TP-0009-r2" },
    );
  });

  it("refuses a declared base_ref that does not resolve instead of falling back", () => {
    const run = (cmd, argv) => {
      const key = argv.join(" ");
      if (key.includes("rev-parse --verify --quiet")) return FAIL("", 1);
      return OK("dev\n");
    };
    const result = ws.resolveBaseRef({
      projectDir: "/p",
      entry: { base_ref: "release" },
      previousBranch: null,
      run,
    });
    assert.equal(result.ok, false);
    assert.equal(result.code, "WORKSPACE_BASE_UNRESOLVED");
  });
});

describe("orchestrator/workspace — create and remove", () => {
  it("creates the worktree on its own lane branch from the resolved base", () => {
    const { run, calls } = recorder([
      ["rev-parse --abbrev-ref HEAD", OK("dev\n")],
      ["worktree add", OK("Preparing worktree\n")],
    ]);
    const result = ws.createWorkspace({
      projectDir: "/p",
      entry: entryNone,
      project: "TP",
      identifier: "TP-0001",
      round: 2,
      title: "Fix the rail",
      previousBranch: "lane/TP-0001",
      run,
      mkdir: () => {},
      exists: (candidate) => candidate === join("/p", ".git"),
    });
    assert.equal(result.ok, true);
    const { created_at, ...workspace } = result.workspace;
    assert.deepEqual(workspace, {
      identifier: "TP-0001",
      project: "TP",
      round: 2,
      path: join("/p", ".worktrees", "TP-0001-r2-fix-the-rail"),
      branch: "lane/TP-0001-r2-fix-the-rail",
      base_ref: "lane/TP-0001",
      project_dir: "/p",
      created_by_loop: true,
    });
    assert.match(created_at, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/);
    const add = calls.find((call) => call.argv.includes("worktree"));
    assert.deepEqual(add.argv, [
      "-C",
      "/p",
      "worktree",
      "add",
      "-b",
      "lane/TP-0001-r2-fix-the-rail",
      join("/p", ".worktrees", "TP-0001-r2-fix-the-rail"),
      "lane/TP-0001",
    ]);
  });

  it("defers when the directory is not a git checkout", () => {
    const result = ws.createWorkspace({
      projectDir: "/p",
      entry: entryNone,
      identifier: "TP-0001",
      round: 1,
      previousBranch: null,
      run: () => OK("dev\n"),
      mkdir: () => {},
      exists: () => false,
    });
    assert.equal(result.ok, false);
    assert.equal(result.code, "WORKSPACE_NOT_GIT");
  });

  it("separates 'this is the checkout root' from 'this is inside a work tree'", () => {
    const inside = (cmd, argv) => (argv.includes("--is-inside-work-tree") ? OK("true\n") : OK(""));
    assert.equal(ws.isGitCheckout("/p/sub", { exists: () => false }), false);
    assert.equal(ws.isInsideGitWorkTree("/p/sub", { run: inside }), true);
    assert.equal(
      ws.isInsideGitWorkTree("/p", { run: () => FAIL("fatal: not a git repository", 128) }),
      false,
      "git answering no is 'not inside', never a throw",
    );
    assert.equal(ws.isInsideGitWorkTree("/p", { run: () => null }), false, "git unavailable is 'not inside'");
    assert.equal(ws.isInsideGitWorkTree("/p", { run: () => OK("false\n") }), false);
    assert.equal(
      ws.isWorkTreeDirectory("/p", { exists: () => true, run: () => FAIL("must not run", 128) }),
      true,
      "a checkout root short-circuits without shelling out",
    );
    assert.equal(ws.isWorkTreeDirectory("/p/sub", { exists: () => false, run: inside }), true);
    assert.equal(
      ws.isWorkTreeDirectory("/p/sub", { exists: () => false, run: () => FAIL("no", 128) }),
      false,
    );
  });

  it("creates a lane for a project directory inside a work tree, not only at its root", () => {
    const { run, calls } = recorder([
      ["--is-inside-work-tree", OK("true\n")],
      ["rev-parse --abbrev-ref HEAD", OK("dev\n")],
      ["worktree add", OK("")],
    ]);
    const result = ws.createWorkspace({
      projectDir: "/p/sub",
      entry: entryNone,
      identifier: "TP-0002",
      round: 1,
      previousBranch: null,
      run,
      mkdir: () => {},
      exists: () => false,
    });
    assert.equal(result.ok, true, result.message);
    assert.equal(result.workspace.project_dir, "/p/sub");
    const probe = calls.find((call) => call.argv.includes("--is-inside-work-tree"));
    assert.deepEqual(probe.argv, ["-C", "/p/sub", "rev-parse", "--is-inside-work-tree"]);
    const add = calls.find((call) => call.argv.includes("worktree") && call.argv.includes("add"));
    assert.deepEqual(add.argv, [
      "-C",
      "/p/sub",
      "worktree",
      "add",
      "-b",
      "lane/TP-0002",
      join("/p/sub", ".worktrees", "TP-0002"),
      "dev",
    ]);
  });

  it("re-attaches a surviving same-round lane branch without -b and without resolving a base", () => {
    const { run, calls } = recorder([
      ["worktree prune", OK("")],
      ["rev-parse --verify --quiet", OK("abc123\n")],
      ["worktree add", OK("")],
    ]);
    const result = ws.createWorkspace({
      projectDir: "/p",
      entry: { base_ref: "missing" },
      project: "TP",
      identifier: "TP-0001",
      round: 2,
      previousBranch: "lane/TP-0001",
      reuseExistingBranch: true,
      run,
      mkdir: () => {},
      exists: (path) => path === join("/p", ".git"),
    });
    assert.equal(result.ok, true);
    assert.equal(result.workspace.reused_branch, true);
    assert.equal(result.workspace.base_ref, "lane/TP-0001-r2");
    const add = calls.find((call) => call.argv.includes("add"));
    assert.deepEqual(add.argv, [
      "-C",
      "/p",
      "worktree",
      "add",
      join("/p", ".worktrees", "TP-0001-r2"),
      "lane/TP-0001-r2",
    ]);
    assert.equal(
      calls.some((call) => call.argv.join(" ").includes("rev-parse --abbrev-ref")),
      false,
      "a repair needs no base",
    );
  });

  it("re-attaches a lane branch left behind by a killed add, instead of failing on already exists", () => {
    // The default runner's 10 s timeout can kill `worktree add -b` after git
    // created the branch but before any worktree was registered (TP-0493). No
    // record is written, so every later pass retried `-b` and hit "already
    // exists" forever. The branch is the card's own slot: re-attach it.
    const { run, calls } = recorder([
      ["rev-parse --abbrev-ref HEAD", OK("dev\n")],
      ["rev-parse --verify --quiet", OK("abc123\n")],
      [
        "worktree add",
        (_cmd, argv) =>
          argv.includes("-b")
            ? FAIL("fatal: a branch named 'lane/TP-0001' already exists")
            : OK(""),
      ],
    ]);
    const result = ws.createWorkspace({
      projectDir: "/p",
      entry: entryNone,
      project: "TP",
      identifier: "TP-0001",
      round: 1,
      previousBranch: null,
      run,
      mkdir: () => {},
      exists: (candidate) => candidate === join("/p", ".git"),
    });
    assert.equal(result.ok, true, result.message);
    assert.equal(result.workspace.reused_branch, true);
    assert.equal(result.workspace.base_ref, "lane/TP-0001");
    const adds = calls.filter((call) => call.argv.join(" ").includes("worktree add"));
    assert.equal(adds.length, 2, "the refused -b attempt, then the re-attach");
    assert.equal(adds[0].argv.includes("-b"), true);
    assert.deepEqual(adds[1].argv, [
      "-C",
      "/p",
      "worktree",
      "add",
      join("/p", ".worktrees", "TP-0001"),
      "lane/TP-0001",
    ]);
    assert.ok(
      calls.some((call) => call.argv.join(" ").includes("worktree prune")),
      "a registration left by a removed directory is pruned before the re-attach",
    );
  });

  it("still fails when the existing lane branch is checked out in another worktree", () => {
    const { run, calls } = recorder([
      ["rev-parse --abbrev-ref HEAD", OK("dev\n")],
      ["rev-parse --verify --quiet", OK("abc123\n")],
      [
        "worktree add",
        (_cmd, argv) =>
          argv.includes("-b")
            ? FAIL("fatal: a branch named 'lane/TP-0001' already exists")
            : FAIL("fatal: 'lane/TP-0001' is already checked out at '/elsewhere'"),
      ],
    ]);
    const result = ws.createWorkspace({
      projectDir: "/p",
      entry: entryNone,
      identifier: "TP-0001",
      round: 1,
      previousBranch: null,
      run,
      mkdir: () => {},
      exists: (candidate) => candidate === join("/p", ".git"),
    });
    assert.equal(result.ok, false, "no shared-tree fallback");
    assert.equal(result.code, "WORKSPACE_CREATE_FAILED");
    assert.match(result.message, /already checked out/);
    assert.equal(
      calls.some((call) => call.argv.join(" ").includes(`worktree add ${join("/p", ".worktrees", "TP-0001")}`)),
      true,
      "the attach was attempted before the coded failure",
    );
  });

  it("moves an orphan non-checkout directory aside before creating the worktree", () => {
    const path = join("/p", ".worktrees", "TP-0001-r2");
    const moves = [];
    const { run } = recorder([
      ["worktree prune", OK("")],
      ["rev-parse --verify --quiet", OK("abc123\n")],
      ["worktree add", OK("")],
    ]);
    const result = ws.createWorkspace({
      projectDir: "/p",
      entry: entryNone,
      identifier: "TP-0001",
      round: 2,
      previousBranch: null,
      reuseExistingBranch: true,
      run,
      mkdir: () => {},
      exists: (candidate) => candidate === join("/p", ".git") || candidate === path,
      rename: (from, to) => moves.push({ from, to }),
      now: () => 1700000000000,
    });
    assert.equal(result.ok, true);
    assert.deepEqual(moves, [{ from: path, to: `${path}.orphan-1700000000000` }]);
  });

  it("moves a dangling lane directory aside, then re-attaches its surviving branch", () => {
    // The second half-state a kill can leave (TP-0493): `.worktrees/<name>` and
    // its `.git` file remain after `.git/worktrees/<id>` is gone. `.git` merely
    // existing is not a worktree: git neither resolves nor lists it, and every
    // `worktree add` refuses the path as "already exists" forever. The slot is
    // the loop's own, so the unusable directory is moved aside (all or nothing)
    // and the branch is re-attached.
    const path = join("/p", ".worktrees", "TP-0001");
    const moves = [];
    let present = true;
    const { run, calls } = recorder([
      ["rev-parse --abbrev-ref HEAD", OK("dev\n")],
      ["rev-parse --verify --quiet", OK("abc123\n")],
      ["--git-common-dir", FAIL("fatal: not a git repository: /p/.git/worktrees/TP-0001", 128)],
      [
        "worktree add",
        (_cmd, argv) => {
          // git refuses an existing path before it looks at the branch.
          if (present) return FAIL(`fatal: '${path}' already exists`);
          return argv.includes("-b")
            ? FAIL("fatal: a branch named 'lane/TP-0001' already exists")
            : OK("");
        },
      ],
    ]);
    const result = ws.createWorkspace({
      projectDir: "/p",
      entry: entryNone,
      project: "TP",
      identifier: "TP-0001",
      round: 1,
      previousBranch: null,
      run,
      mkdir: () => {},
      exists: (candidate) => candidate === join("/p", ".git") || candidate === path || candidate === join(path, ".git"),
      rename: (from, to) => {
        moves.push({ from, to });
        present = false;
      },
      now: () => 1700000000000,
    });
    assert.equal(result.ok, true, result.message);
    assert.equal(result.workspace.reused_branch, true);
    assert.equal(result.workspace.base_ref, "lane/TP-0001");
    assert.deepEqual(moves, [{ from: path, to: `${path}.orphan-1700000000000` }]);
    assert.ok(
      calls.some(
        (call) =>
          call.argv[1] === path &&
          call.argv.includes("rev-parse") &&
          call.argv.includes("--git-common-dir"),
      ),
      "the dangling directory was probed as a worktree before the move",
    );
    const adds = calls.filter((call) => call.argv.join(" ").includes("worktree add"));
    assert.equal(adds.length, 2, "the refused -b attempt, then the re-attach");
    assert.equal(adds.at(-1).argv.includes("-b"), false, "the re-attach reuses the branch");
  });

  it("moves aside a lane directory git does not register, even when it resolves as a work tree", () => {
    // `.git` can resolve to this project while git does not list the path (a
    // worktree registration that lost its `gitdir` file). `worktree add` still
    // refuses an existing path, so "not registered" is unusable too.
    const path = join("/p", ".worktrees", "TP-0001");
    const moves = [];
    let present = true;
    const { run } = recorder([
      ["rev-parse --abbrev-ref HEAD", OK("dev\n")],
      ["rev-parse --verify --quiet", OK("abc123\n")],
      ["--git-common-dir", OK("/p/.git\n")],
      ["worktree list --porcelain", OK("worktree /p\nHEAD abc\nbranch refs/heads/dev\n")],
      [
        "worktree add",
        (_cmd, argv) => {
          if (present) return FAIL(`fatal: '${path}' already exists`);
          return argv.includes("-b")
            ? FAIL("fatal: a branch named 'lane/TP-0001' already exists")
            : OK("");
        },
      ],
    ]);
    const result = ws.createWorkspace({
      projectDir: "/p",
      entry: entryNone,
      project: "TP",
      identifier: "TP-0001",
      round: 1,
      previousBranch: null,
      run,
      mkdir: () => {},
      exists: (candidate) => candidate === join("/p", ".git") || candidate === path || candidate === join(path, ".git"),
      rename: (from, to) => {
        moves.push({ from, to });
        present = false;
      },
      now: () => 1700000000000,
    });
    assert.equal(result.ok, true, result.message);
    assert.equal(result.workspace.reused_branch, true);
    assert.deepEqual(moves, [{ from: path, to: `${path}.orphan-1700000000000` }]);
  });

  it("defers when git refuses the worktree, and never falls back to the shared tree", () => {
    const result = ws.createWorkspace({
      projectDir: "/p",
      entry: entryNone,
      identifier: "TP-0001",
      round: 1,
      previousBranch: null,
      // The branch is absent, so there is nothing to re-attach: the refused
      // create is reported as-is.
      run: (cmd, argv) =>
        argv.includes("--verify")
          ? FAIL("", 1)
          : argv.includes("worktree")
            ? FAIL("fatal: already exists")
            : OK("dev\n"),
      mkdir: () => {},
      exists: (candidate) => candidate === join("/p", ".git"),
    });
    assert.equal(result.ok, false);
    assert.equal(result.code, "WORKSPACE_CREATE_FAILED");
    assert.match(result.message, /already exists/);
  });

  it("removes the worktree first, then deletes the merged branch", () => {
    const { run, calls } = recorder([
      ["worktree remove", OK("")],
      ["branch -d", OK("Deleted branch")],
    ]);
    const result = ws.removeWorkspace({
      workspace: { path: "/p/.worktrees/TP-0001", branch: "lane/TP-0001", project_dir: "/p" },
      run,
    });
    assert.equal(result.ok, true);
    assert.equal(result.worktreeRemoved, true);
    assert.equal(result.branchRemoved, true);
    assert.deepEqual(
      calls.map((call) => call.argv.slice(2, 4)),
      [
        ["worktree", "remove"],
        ["branch", "-d"],
      ],
      "worktree remove runs before branch -d",
    );
  });

  it("clears the loop's own process dir and retries, so a brief cannot block removal", () => {
    // git refuses `worktree remove` when untracked files remain, and the loop
    // itself writes the card brief into <worktree>/.meerkat/<ref>/.
    let attempts = 0;
    const run = (cmd, argv) => {
      if (!argv.includes("remove")) return OK("");
      attempts += 1;
      return attempts === 1 ? FAIL("contains modified or untracked files") : OK("");
    };
    const cleared = [];
    const result = ws.removeWorkspace({
      workspace: { path: "/p/.worktrees/TP-0001", branch: "lane/TP-0001", project_dir: "/p" },
      run,
      removeDir: (dir) => cleared.push(dir),
    });
    assert.equal(result.ok, true);
    assert.equal(attempts, 2, "the removal is retried once");
    assert.deepEqual(cleared, [join("/p/.worktrees/TP-0001", ".meerkat")]);
  });

  it("leaves a dirty worktree in place and does not delete its branch", () => {
    const { run, calls } = recorder([["worktree remove", FAIL("contains modified files")]]);
    const result = ws.removeWorkspace({
      workspace: { path: "/p/.worktrees/TP-0001", branch: "lane/TP-0001", project_dir: "/p" },
      run,
    });
    assert.equal(result.ok, false);
    assert.equal(result.worktreeRemoved, false);
    assert.equal(result.branchRemoved, false);
    assert.equal(calls.some((call) => call.argv.includes("branch") && call.argv.includes("-d")), false);
    assert.equal(
      calls.some((call) => call.argv.includes("--force")),
      false,
      "a refusal is never forced",
    );
  });

  it("clears only a link to this project's own artifact — never a real directory or a foreign link", () => {
    const root = mkdtempSync(join(tmpdir(), "meerkat-artifact-links-"));
    const project = join(root, "project");
    const lane = join(root, "lane");
    const fail = () => FAIL("contains modified or untracked files");
    try {
      mkdirSync(join(project, "web", "node_modules"), { recursive: true });
      mkdirSync(join(lane, "web", "node_modules"), { recursive: true });
      const directory = ws.removeWorkspace({
        workspace: { path: lane, branch: "lane/TP-0001", project_dir: project },
        run: fail,
      });
      assert.deepEqual(directory.cleared, [], "a real directory is source, not a build link");
      assert.ok(existsSync(join(lane, "web", "node_modules")));

      rmSync(join(lane, "web", "node_modules"), { recursive: true });
      createDirLink(join(root, "nowhere"), join(lane, "web", "node_modules"));
      const foreign = ws.removeWorkspace({
        workspace: { path: lane, branch: "lane/TP-0001", project_dir: project },
        run: fail,
      });
      assert.deepEqual(foreign.cleared, [], "a link to another target is left alone");
      assert.equal(lstatSync(join(lane, "web", "node_modules")).isSymbolicLink(), true);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
    const noProject = ws.removeWorkspace({
      workspace: { path: "/p/.worktrees/TP-0001", branch: "lane/TP-0001", project_dir: "" },
      run: fail,
    });
    assert.deepEqual(noProject.cleared, [], "no project directory, no deletion");
  });

  it("removes the worktree but keeps an unmerged branch, and says why", () => {
    const { run } = recorder([
      ["worktree remove", OK("")],
      ["branch -d", FAIL("not fully merged")],
    ]);
    const result = ws.removeWorkspace({
      workspace: { path: "/p/.worktrees/TP-0001", branch: "lane/TP-0001", project_dir: "/p" },
      run,
    });
    assert.equal(result.ok, false);
    assert.equal(result.worktreeRemoved, true);
    assert.equal(result.branchRemoved, false);
    assert.match(result.reason, /not fully merged/);
  });
});

describe("orchestrator/workspace — merge into the project branch", () => {
  it("merges the lane branch with --no-ff into the checked-out branch", () => {
    const { run, calls } = recorder([
      ["status --porcelain", OK("")],
      ["merge --no-ff", OK("Merge made by the 'ort' strategy.")],
    ]);
    const result = ws.mergeWorkspace({
      workspace: { path: "/p/.worktrees/TP-0001", branch: "lane/TP-0001", project_dir: "/p", identifier: "TP-0001" },
      run,
    });
    assert.equal(result.ok, true);
    const merge = calls.find((call) => call.argv.includes("--no-ff"));
    assert.deepEqual(merge.argv.slice(2), ["merge", "--no-ff", "lane/TP-0001", "-m", "merge: TP-0001"]);
  });

  it("merges past tracked changes outside the incoming delta, staged and unstaged", () => {
    // Git itself is the authority: a fast-forward or merge succeeds over a
    // tracked dirty file the incoming delta does not write. Only a path the
    // delta writes blocks (the incident behind TP-0553: an unrelated bulk edit
    // in `.claude/skills/` stalled every landing).
    const { run, calls } = recorder([
      ["status --porcelain", OK("M  src/staged.mjs\0 M src/unstaged.mjs\0 M .worktrees/ignored.mjs\0")],
      ["ls-files --others", OK(".claude/settings.json\0")],
      ["diff --name-status", OK("A\0src/b.mjs\0")],
      ["merge --no-ff", OK("Merge made by the 'ort' strategy.")],
    ]);
    const result = ws.mergeWorkspace({
      workspace: { path: "/p/.worktrees/TP-0001", branch: "lane/TP-0001", project_dir: "/p", identifier: "TP-0001" },
      run,
    });
    assert.equal(result.ok, true, result.message);
    const status = calls.find((call) => call.argv.includes("status"));
    assert.equal(status.argv.includes("--porcelain=v1"), true, "the porcelain format is explicit");
    assert.equal(status.argv.includes("-z"), true, "the tracked read is NUL-separated and verbatim");
    assert.equal(calls.some((call) => call.argv.includes("merge")), true, "git is the final judge");
  });

  it("refuses tracked changes inside the incoming delta, staged and unstaged alike", () => {
    const { run, calls } = recorder([
      ["status --porcelain", OK("M  src/a.mjs\0 M src/b.mjs\0")],
      ["diff --name-status", OK("M\0src/a.mjs\0M\0src/b.mjs\0")],
    ]);
    const result = ws.mergeWorkspace({
      workspace: { path: "/p/.worktrees/TP-0001", branch: "lane/TP-0001", project_dir: "/p", identifier: "TP-0001" },
      run,
    });
    assert.equal(result.ok, false);
    assert.equal(result.code, "WORKSPACE_TARGET_DIRTY");
    assert.deepEqual(
      result.dirty,
      ["M  src/a.mjs", " M src/b.mjs"],
      "every path the incoming diff writes is the human's to move",
    );
    assert.equal(calls.some((call) => call.argv.includes("merge")), false, "nothing was attempted");
  });

  it("names a tracked change and a colliding untracked file together", () => {
    const { run } = recorder([
      ["status --porcelain", OK(" M a.txt\0")],
      ["ls-files --others", OK("b.txt\0")],
      ["diff --name-status", OK("M\0a.txt\0A\0b.txt\0")],
    ]);
    const result = ws.mergeWorkspace({
      workspace: { path: "/p/.worktrees/TP-0001", branch: "lane/TP-0001", project_dir: "/p", identifier: "TP-0001" },
      run,
    });
    assert.equal(result.code, "WORKSPACE_TARGET_DIRTY");
    assert.deepEqual(
      result.dirty,
      [" M a.txt", "?? b.txt"],
      "the human sees every path that has to move before the landing can succeed",
    );
  });

  it("merges past an untracked file the incoming diff does not touch", () => {
    const { run, calls } = recorder([
      ["ls-files --others", OK(".claude/settings.json\0")],
      ["diff --name-status", OK("A\0src/b.mjs\0")],
      ["merge --no-ff", OK("Merge made by the 'ort' strategy.")],
    ]);
    const result = ws.mergeWorkspace({
      workspace: { path: "/p/.worktrees/TP-0001", branch: "lane/TP-0001", project_dir: "/p", identifier: "TP-0001" },
      run,
    });
    assert.equal(result.ok, true, result.message);
    const diff = calls.find((call) => call.argv.includes("--name-status"));
    assert.ok(diff, "the incoming diff decides the untracked question");
    assert.equal(diff.argv.includes("HEAD...lane/TP-0001"), true, "the lane side of the merge base");
    assert.equal(calls.some((call) => call.argv.includes("--no-ff")), true);
  });

  it("compares untracked paths verbatim, not through porcelain quoting", () => {
    // `git status --porcelain` quotes a path with a space or a non-ASCII byte;
    // matching that text would stall every landing until a human deleted a
    // harmless file (TP-0295). The untracked read is NUL-separated and verbatim.
    const { run } = recorder([
      ["ls-files --others", OK("my notes 笔记.txt\0")],
      ["diff --name-status", OK("A\0src/b.mjs\0")],
      ["merge --no-ff", OK("")],
    ]);
    const result = ws.mergeWorkspace({
      workspace: { path: "/p/.worktrees/TP-0001", branch: "lane/TP-0001", project_dir: "/p", identifier: "TP-0001" },
      run,
    });
    assert.equal(result.ok, true, result.message);
  });

  it("refuses an untracked file the incoming diff writes, naming it", () => {
    const { run, calls } = recorder([
      ["ls-files --others", OK("b.txt\0")],
      ["diff --name-status", OK("A\0b.txt\0")],
    ]);
    const result = ws.mergeWorkspace({
      workspace: { path: "/p/.worktrees/TP-0001", branch: "lane/TP-0001", project_dir: "/p", identifier: "TP-0001" },
      run,
    });
    assert.equal(result.ok, false);
    assert.equal(result.code, "WORKSPACE_TARGET_DIRTY");
    assert.deepEqual(result.dirty, ["?? b.txt"], "the conflicting path is the one the human must move");
    assert.equal(calls.some((call) => call.argv.includes("merge")), false, "git is never asked to overwrite it");
  });

  it("refuses an untracked file standing where the incoming diff writes a directory", () => {
    const { run } = recorder([
      ["ls-files --others", OK("notes\0")],
      ["diff --name-status", OK("A\0notes/added.txt\0")],
    ]);
    const result = ws.mergeWorkspace({
      workspace: { path: "/p/.worktrees/TP-0001", branch: "lane/TP-0001", project_dir: "/p", identifier: "TP-0001" },
      run,
    });
    assert.equal(result.code, "WORKSPACE_TARGET_DIRTY");
    assert.deepEqual(result.dirty, ["?? notes"]);
  });

  it("refuses either end of an incoming rename", () => {
    const { run } = recorder([
      ["ls-files --others", OK("old.txt\0")],
      ["diff --name-status", OK("R100\0old.txt\0new.txt\0")],
    ]);
    const result = ws.mergeWorkspace({
      workspace: { path: "/p/.worktrees/TP-0001", branch: "lane/TP-0001", project_dir: "/p", identifier: "TP-0001" },
      run,
    });
    assert.equal(result.code, "WORKSPACE_TARGET_DIRTY");
    assert.deepEqual(result.dirty, ["?? old.txt"]);
  });

  it("judges both ends of a tracked rename against the delta", () => {
    const workspace = { path: "/p/.worktrees/TP-0001", branch: "lane/TP-0001", project_dir: "/p", identifier: "TP-0001" };
    // `-z` status puts the new path first and the origin in the next token.
    const { run: cleanRun } = recorder([
      ["status --porcelain", OK("R  src/new.txt\0src/old.txt\0")],
      ["diff --name-status", OK("A\0src/other.mjs\0")],
      ["merge --no-ff", OK("")],
    ]);
    const merged = ws.mergeWorkspace({ workspace, run: cleanRun });
    assert.equal(merged.ok, true, "neither end is in the delta, so git may merge");

    for (const end of ["src/old.txt", "src/new.txt"]) {
      const { run } = recorder([
        ["status --porcelain", OK("R  src/new.txt\0src/old.txt\0")],
        ["diff --name-status", OK(`M\0${end}\0`)],
      ]);
      const blocked = ws.mergeWorkspace({ workspace, run });
      assert.equal(blocked.code, "WORKSPACE_TARGET_DIRTY", `${end}: either end blocks`);
      assert.deepEqual(blocked.dirty, ["R  src/old.txt -> src/new.txt"], "the human sees both ends");
    }
  });

  it("judges both ends of a tracked copy against the delta", () => {
    const workspace = { path: "/p/.worktrees/TP-0001", branch: "lane/TP-0001", project_dir: "/p", identifier: "TP-0001" };
    const { run } = recorder([
      ["status --porcelain", OK("C  src/copy.txt\0src/orig.txt\0")],
      ["diff --name-status", OK("M\0src/orig.txt\0")],
    ]);
    const blocked = ws.mergeWorkspace({ workspace, run });
    assert.equal(blocked.code, "WORKSPACE_TARGET_DIRTY");
    assert.deepEqual(blocked.dirty, ["C  src/orig.txt -> src/copy.txt"]);
  });

  it("compares a tracked name verbatim, not through porcelain quoting", () => {
    const workspace = { path: "/p/.worktrees/TP-0001", branch: "lane/TP-0001", project_dir: "/p", identifier: "TP-0001" };
    const name = "docs/my notes 笔记.md";
    const clean = ws.mergeWorkspace({
      workspace,
      run: recorder([
        ["status --porcelain", OK(` M ${name}\0`)],
        ["diff --name-status", OK("A\0src/b.mjs\0")],
        ["merge --no-ff", OK("")],
      ]).run,
    });
    assert.equal(clean.ok, true, "a name outside the delta is the human's in-flight work");
    const blocked = ws.mergeWorkspace({
      workspace,
      run: recorder([
        ["status --porcelain", OK(` M ${name}\0`)],
        ["diff --name-status", OK(`M\0${name}\0`)],
      ]).run,
    });
    assert.equal(blocked.code, "WORKSPACE_TARGET_DIRTY");
    assert.deepEqual(blocked.dirty, [` M ${name}`], "the same bytes compare with the delta");
  });

  it("keeps an unparseable tracked record as a blocker, never a pass", () => {
    // A quoted name (not `-z`), a newline (line-oriented output) or a record
    // without the `XY path` shape is a path this reader cannot judge.
    for (const record of [' M "docs/my file.txt"', " M src/a.mjs\n", "R  src/a.mjs"]) {
      const { run, calls } = recorder([
        ["status --porcelain", OK(`${record}\0`)],
        ["diff --name-status", OK("A\0src/other.mjs\0")],
      ]);
      const result = ws.mergeWorkspace({
        workspace: { path: "/p/.worktrees/TP-0001", branch: "lane/TP-0001", project_dir: "/p", identifier: "TP-0001" },
        run,
      });
      assert.equal(result.code, "WORKSPACE_TARGET_DIRTY", `${JSON.stringify(record)} fails closed`);
      assert.deepEqual(result.dirty, [record], "the raw record is what the human must inspect");
      assert.equal(calls.some((call) => call.argv.includes("merge")), false);
    }
  });

  it("merges past a tracked .meerkat/ change the incoming delta does not write", () => {
    const { run, calls } = recorder([
      ["status --porcelain", OK(" M .meerkat/PROJ-0001/card.md\0")],
      ["diff --name-status", OK("A\0src/b.mjs\0")],
      ["merge --no-ff", OK("Merge made by the 'ort' strategy.")],
    ]);
    const result = ws.mergeWorkspace({
      workspace: { path: "/p/.worktrees/TP-0001", branch: "lane/TP-0001", project_dir: "/p", identifier: "TP-0001" },
      run,
    });
    assert.equal(result.ok, true, result.message);
    assert.equal(calls.some((call) => call.argv.includes("--no-ff")), true);
  });

  it("refuses a tracked .meerkat/ change the incoming delta writes", () => {
    const { run, calls } = recorder([
      ["status --porcelain", OK(" M .meerkat/PROJ-0001/card.md\0")],
      ["diff --name-status", OK("M\0.meerkat/PROJ-0001/card.md\0")],
    ]);
    const result = ws.mergeWorkspace({
      workspace: { path: "/p/.worktrees/TP-0001", branch: "lane/TP-0001", project_dir: "/p", identifier: "TP-0001" },
      run,
    });
    assert.equal(result.code, "WORKSPACE_TARGET_DIRTY");
    assert.deepEqual(result.dirty, [" M .meerkat/PROJ-0001/card.md"], "the merge would overwrite it");
    assert.equal(calls.some((call) => call.argv.includes("--no-ff")), false);
  });

  it("refuses a tracked .meerkat/ change when the incoming delta cannot be read", () => {
    const { run } = recorder([
      ["status --porcelain", OK(" M .meerkat/PROJ-0001/card.md\0")],
      ["diff --name-status", FAIL("fatal: bad revision", 128)],
    ]);
    const result = ws.mergeWorkspace({
      workspace: { path: "/p/.worktrees/TP-0001", branch: "lane/TP-0001", project_dir: "/p", identifier: "TP-0001" },
      run,
    });
    assert.equal(result.code, "WORKSPACE_TARGET_DIRTY");
    assert.deepEqual(result.dirty, [" M .meerkat/PROJ-0001/card.md"], "fail closed");
  });

  it("blocks a tracked dirty path standing where the incoming diff writes a directory", () => {
    const { run } = recorder([
      ["status --porcelain", OK(" M notes\0")],
      ["diff --name-status", OK("A\0notes/added.txt\0")],
    ]);
    const result = ws.mergeWorkspace({
      workspace: { path: "/p/.worktrees/TP-0001", branch: "lane/TP-0001", project_dir: "/p", identifier: "TP-0001" },
      run,
    });
    assert.equal(result.code, "WORKSPACE_TARGET_DIRTY");
    assert.deepEqual(result.dirty, [" M notes"], "the merge would replace the file with a directory");
  });

  it("keeps a tracked path the delta writes and drops one outside it", () => {
    const { run } = recorder([
      ["status --porcelain", OK(" M src/a.mjs\0 M src/c.mjs\0")],
      ["diff --name-status", OK("M\0src/c.mjs\0")],
    ]);
    const result = ws.mergeWorkspace({
      workspace: { path: "/p/.worktrees/TP-0001", branch: "lane/TP-0001", project_dir: "/p", identifier: "TP-0001" },
      run,
    });
    assert.equal(result.code, "WORKSPACE_TARGET_DIRTY");
    assert.deepEqual(result.dirty, [" M src/c.mjs"], "only the path the merge would overwrite is the checklist");
  });

  it("exempts a subdirectory project's tracked runtime path", () => {
    const { run, calls } = recorder([
      ["rev-parse --show-prefix", OK("sub/\n")],
      ["status --porcelain", OK(" M sub/.meerkat/P-1/card.md\0")],
      ["diff --name-status", OK("A\0sub/src/b.mjs\0")],
      ["merge --no-ff", OK("Merge made by the 'ort' strategy.")],
    ]);
    const result = ws.mergeWorkspace({
      workspace: { path: "/r/sub/.worktrees/TP-0001", branch: "lane/TP-0001", project_dir: "/r/sub", identifier: "TP-0001" },
      run,
    });
    assert.equal(result.ok, true, result.message);
    assert.equal(calls.some((call) => call.argv.includes("--no-ff")), true);
  });

  it("refuses a subdirectory project's runtime path the delta writes", () => {
    const { run } = recorder([
      ["rev-parse --show-prefix", OK("sub/\n")],
      ["status --porcelain", OK(" M sub/.meerkat/P-1/card.md\0")],
      ["diff --name-status", OK("M\0sub/.meerkat/P-1/card.md\0")],
    ]);
    const result = ws.mergeWorkspace({
      workspace: { path: "/r/sub/.worktrees/TP-0001", branch: "lane/TP-0001", project_dir: "/r/sub", identifier: "TP-0001" },
      run,
    });
    assert.equal(result.code, "WORKSPACE_TARGET_DIRTY");
    assert.deepEqual(result.dirty, [" M sub/.meerkat/P-1/card.md"]);
  });

  it("compares an untracked file with the delta in the repository's coordinates", () => {
    // `git ls-files` is cwd-relative (to the project directory) while
    // `git diff` is repo-root-relative; for a subdirectory project the same
    // file is `notes.txt` in one and `sub/notes.txt` in the other.
    const collides = ws.mergeWorkspace({
      workspace: { path: "/r/sub/.worktrees/TP-0001", branch: "lane/TP-0001", project_dir: "/r/sub", identifier: "TP-0001" },
      run: recorder([
        ["rev-parse --show-prefix", OK("sub/\n")],
        ["ls-files --others", OK("notes.txt\0")],
        ["diff --name-status", OK("A\0sub/notes.txt\0")],
      ]).run,
    });
    assert.equal(collides.code, "WORKSPACE_TARGET_DIRTY");
    assert.deepEqual(collides.dirty, ["?? sub/notes.txt"], "named in the repository's coordinates");

    const clear = ws.mergeWorkspace({
      workspace: { path: "/r/sub/.worktrees/TP-0001", branch: "lane/TP-0001", project_dir: "/r/sub", identifier: "TP-0001" },
      run: recorder([
        ["rev-parse --show-prefix", OK("sub/\n")],
        ["ls-files --others", OK("notes.txt\0")],
        ["diff --name-status", OK("A\0other/notes.txt\0")],
        ["merge --no-ff", OK("")],
      ]).run,
    });
    assert.equal(clear.ok, true, clear.message);
  });

  it("fails closed when the project's repository prefix cannot be read", () => {
    const { run } = recorder([
      ["rev-parse --show-prefix", FAIL("fatal: not a git repository", 128)],
      ["status --porcelain", OK(" M sub/.meerkat/P-1/card.md\0")],
      ["ls-files --others", OK("notes.txt\0")],
    ]);
    const result = ws.mergeWorkspace({
      workspace: { path: "/r/sub/.worktrees/TP-0001", branch: "lane/TP-0001", project_dir: "/r/sub", identifier: "TP-0001" },
      run,
    });
    assert.equal(result.code, "WORKSPACE_TARGET_DIRTY");
    assert.deepEqual(result.dirty, [" M sub/.meerkat/P-1/card.md", "?? notes.txt"]);
  });

  it("refuses a line-oriented status line fed to the NUL reader", () => {
    // The old text form (`R  old -> new\n`) cannot be classified without
    // guessing; the record is kept and the landing blocks (fail closed).
    const { run } = recorder([
      ["status --porcelain", OK("R  .meerkat/PROJ-0001/card.md -> src/card.md\n")],
      ["diff --name-status", OK("A\0src/b.mjs\0")],
    ]);
    const result = ws.mergeWorkspace({
      workspace: { path: "/p/.worktrees/TP-0001", branch: "lane/TP-0001", project_dir: "/p", identifier: "TP-0001" },
      run,
    });
    assert.equal(result.code, "WORKSPACE_TARGET_DIRTY", "a parser that cannot classify a line fails closed");
  });

  it("lands past an untracked directory when the incoming diff writes another file", () => {
    const { run } = recorder([
      ["ls-files --others", OK("notes/keep.txt\0")],
      ["diff --name-status", OK("A\0notes/added.txt\0")],
      ["merge --no-ff", OK("")],
    ]);
    const result = ws.mergeWorkspace({
      workspace: { path: "/p/.worktrees/TP-0001", branch: "lane/TP-0001", project_dir: "/p", identifier: "TP-0001" },
      run,
    });
    assert.equal(result.ok, true, result.message);
  });

  it("falls back to blocking every untracked path when the incoming diff is unreadable", () => {
    const { run, calls } = recorder([
      ["ls-files --others", OK("notes.txt\0")],
      ["diff --name-status", FAIL("fatal: bad revision", 128)],
    ]);
    const result = ws.mergeWorkspace({
      workspace: { path: "/p/.worktrees/TP-0001", branch: "lane/TP-0001", project_dir: "/p", identifier: "TP-0001" },
      run,
    });
    assert.equal(result.code, "WORKSPACE_TARGET_DIRTY");
    assert.deepEqual(result.dirty, ["?? notes.txt"], "an unreadable diff defers, never overwrites");
    assert.equal(calls.some((call) => call.argv.includes("merge")), false);
  });

  it("refuses when the project checkout's status cannot be read", () => {
    const { run } = recorder([["status --porcelain", FAIL("not a repository")]]);
    const result = ws.mergeWorkspace({
      workspace: { path: "/p/.worktrees/TP-0001", branch: "lane/TP-0001", project_dir: "/p", identifier: "TP-0001" },
      run,
    });
    assert.equal(result.code, "WORKSPACE_TARGET_UNREADABLE");
  });

  it("refuses when the untracked list cannot be read", () => {
    const { run } = recorder([["ls-files --others", FAIL("index unreadable")]]);
    const result = ws.mergeWorkspace({
      workspace: { path: "/p/.worktrees/TP-0001", branch: "lane/TP-0001", project_dir: "/p", identifier: "TP-0001" },
      run,
    });
    assert.equal(result.code, "WORKSPACE_TARGET_UNREADABLE");
  });

  it("refuses to land when the project declares another integration branch", () => {
    // The project rule is authoritative: `merge_ref` names the branch acceptance
    // must land on, and a checkout sitting elsewhere is a refusal, not a merge.
    const { run, calls } = recorder([
      ["status --porcelain", OK("")],
      ["rev-parse --abbrev-ref HEAD", OK("dev\n")],
    ]);
    const result = ws.mergeWorkspace({
      workspace: { path: "/p/.worktrees/TP-0001", branch: "lane/TP-0001", project_dir: "/p", identifier: "TP-0001" },
      entry: { merge_ref: "release/1.x" },
      run,
    });
    assert.equal(result.ok, false);
    assert.equal(result.code, "WORKSPACE_MERGE_TARGET_MISMATCH");
    assert.match(result.message, /release\/1\.x/);
    assert.equal(calls.some((call) => call.argv.includes("merge")), false, "nothing was attempted");
  });

  it("aborts a conflicted merge, names the files, and leaves the branch for a human", () => {
    const { run, calls } = recorder([
      ["status --porcelain", OK("")],
      ["merge --no-ff", FAIL("CONFLICT (content): Merge conflict in src/a.mjs")],
      ["diff --name-only --diff-filter=U", OK("src/a.mjs\n")],
      ["merge --abort", OK("")],
    ]);
    const result = ws.mergeWorkspace({
      workspace: { path: "/p/.worktrees/TP-0001", branch: "lane/TP-0001", project_dir: "/p", identifier: "TP-0001" },
      run,
    });
    assert.equal(result.ok, false);
    assert.equal(result.code, "WORKSPACE_MERGE_CONFLICT");
    assert.deepEqual(result.conflicts, ["src/a.mjs"]);
    assert.equal(calls.some((call) => call.argv.includes("--abort")), true, "the merge is aborted");
  });
});

describe("orchestrator/workspace — integration landing", () => {
  const INT = join("/p", ".worktrees", ".integration");
  const workspace = {
    identifier: "TP-0001",
    branch: "lane/TP-0001",
    path: "/p/.worktrees/TP-0001",
    project_dir: "/p",
  };
  const listWith = (rows) =>
    rows
      .map(
        (row) =>
          `worktree ${row.path}\nHEAD 0000000\n` +
          (row.branch === undefined || row.branch === null
            ? "detached\n"
            : `branch refs/heads/${row.branch}\n`),
      )
      .join("\n");
  const baseResponses = (rows) => [
    ["worktree list --porcelain", OK(listWith(rows))],
    ["rev-parse --verify --quiet", OK("old0000\n")],
    ["worktree prune", OK("")],
    ["worktree add --detach", OK("")],
    ["merge --no-ff", OK("Merge made by the 'ort' strategy.\n")],
    ["rev-parse HEAD", OK("merge111\n")],
  ];

  it("merges in the project's integration worktree and fast-forwards a clean checkout", () => {
    const { run, calls } = recorder([
      ...baseResponses([{ path: "/p", branch: "dev" }]),
      ["merge --ff-only", OK("")],
    ]);
    const result = ws.landWorkspace({
      workspace,
      entry: { merge_ref: "dev" },
      run,
      mkdir: () => {},
      exists: () => false,
    });
    assert.equal(result.ok, true, result.message);
    assert.equal(result.sha, "merge111");
    assert.equal(result.target, "dev");
    assert.equal(result.strategy, "integration");
    const merge = calls.find((call) => call.argv.includes("--no-ff"));
    assert.deepEqual(merge.argv, [
      "-C",
      INT,
      "merge",
      "--no-ff",
      "lane/TP-0001",
      "-m",
      "merge: TP-0001",
    ]);
    const add = calls.find((call) => call.argv.includes("--detach"));
    assert.deepEqual(add.argv, ["-C", "/p", "worktree", "add", "--detach", INT, "dev"]);
    const ff = calls.find((call) => call.argv.includes("--ff-only"));
    assert.deepEqual(ff.argv, ["-C", "/p", "merge", "--ff-only", "merge111"]);
    assert.equal(calls.some((call) => call.argv.includes("update-ref")), false);
  });

  it("publishes by a compare-and-swap ref update when the project checkout is elsewhere", () => {
    const { run, calls } = recorder([
      ...baseResponses([{ path: "/p", branch: "feature" }]),
      ["update-ref", OK("")],
    ]);
    const result = ws.landWorkspace({
      workspace,
      entry: { merge_ref: "dev" },
      run,
      mkdir: () => {},
      exists: () => false,
    });
    assert.equal(result.ok, true, result.message);
    const update = calls.find((call) => call.argv.includes("update-ref"));
    assert.deepEqual(update.argv, [
      "-C",
      "/p",
      "update-ref",
      "refs/heads/dev",
      "merge111",
      "old0000",
    ]);
    assert.equal(calls.some((call) => call.argv.includes("--ff-only")), false);
  });

  it("recognises the primary checkout when the project is a repository subdirectory", () => {
    // `git worktree list` names a worktree by its root, so a project mapped to
    // /p/sub must be compared at /p — otherwise the human's own checkout reads
    // as a foreign holder and every landing is refused.
    const { run, calls } = recorder([
      ["rev-parse --show-toplevel", OK("/p\n")],
      ...baseResponses([{ path: "/p", branch: "dev" }]),
      ["merge --ff-only", OK("")],
    ]);
    const result = ws.landWorkspace({
      workspace: { ...workspace, project_dir: "/p/sub" },
      entry: { merge_ref: "dev" },
      run,
      mkdir: () => {},
      exists: () => false,
    });
    assert.equal(result.ok, true, result.message);
    assert.equal(result.strategy, "integration");
    const probe = calls.find((call) => call.argv.includes("--show-toplevel"));
    assert.deepEqual(probe.argv, ["-C", "/p/sub", "rev-parse", "--show-toplevel"]);
    const ff = calls.find((call) => call.argv.includes("--ff-only"));
    assert.deepEqual(ff.argv, ["-C", "/p/sub", "merge", "--ff-only", "merge111"]);
    assert.equal(calls.some((call) => call.argv.includes("update-ref")), false);
  });

  it("refuses when another worktree has the integration branch checked out", () => {
    const { run, calls } = recorder([
      [
        "worktree list --porcelain",
        OK(listWith([{ path: "/p", branch: "feature" }, { path: "/p/.worktrees/other", branch: "dev" }])),
      ],
      ["rev-parse --verify --quiet", OK("old0000\n")],
    ]);
    const result = ws.landWorkspace({
      workspace,
      entry: { merge_ref: "dev" },
      run,
      mkdir: () => {},
      exists: () => false,
    });
    assert.equal(result.ok, false);
    assert.equal(result.code, "WORKSPACE_TARGET_IN_USE");
    assert.equal(calls.some((call) => call.argv.includes("worktree") && call.argv.includes("add")), false);
  });

  it("aborts a conflicted merge inside the integration tree and never publishes", () => {
    const { run, calls } = recorder([
      ["worktree list --porcelain", OK(listWith([{ path: "/p", branch: "dev" }]))],
      ["rev-parse --verify --quiet", OK("old0000\n")],
      ["worktree add --detach", OK("")],
      ["merge --no-ff", FAIL("CONFLICT (content): Merge conflict in src/a.mjs")],
      ["diff --name-only --diff-filter=U", OK("src/a.mjs\n")],
      ["merge --abort", OK("")],
    ]);
    const result = ws.landWorkspace({
      workspace,
      entry: { merge_ref: "dev" },
      run,
      mkdir: () => {},
      exists: () => false,
    });
    assert.equal(result.ok, false);
    assert.equal(result.code, "WORKSPACE_MERGE_CONFLICT");
    assert.deepEqual(result.conflicts, ["src/a.mjs"]);
    const abort = calls.find((call) => call.argv.includes("--abort"));
    assert.equal(abort.argv[1], INT, "the abort happens in the integration tree");
    assert.equal(calls.some((call) => call.argv.includes("update-ref")), false);
    assert.equal(calls.some((call) => call.argv.includes("--ff-only")), false);
  });

  it("fast-forwards past a tracked change the fast-forward delta does not write", () => {
    // `oldTip..merge` is exactly what the fast-forward writes; a tracked dirty
    // file outside it survives the ff (the 2026-12-02 incident: a bulk
    // `.claude/skills/` edit stalled every landing).
    const { run, calls } = recorder([
      ...baseResponses([{ path: "/p", branch: "dev" }]),
      ["status --porcelain", OK(" M a.txt\0")],
      ["ls-files --others", OK("notes.txt\0")],
      ["diff --name-status", OK("A\0b.txt\0")],
      ["merge --ff-only", OK("")],
    ]);
    const result = ws.landWorkspace({
      workspace,
      entry: { merge_ref: "dev" },
      run,
      mkdir: () => {},
      exists: () => false,
    });
    assert.equal(result.ok, true, result.message);
    const ff = calls.find((call) => call.argv.includes("--ff-only"));
    assert.deepEqual(ff.argv.slice(2), ["merge", "--ff-only", "merge111"]);
    assert.equal(calls.some((call) => call.argv.includes("update-ref")), false);
  });

  it("defers at publish when the fast-forward delta writes a tracked change", () => {
    const { run, calls } = recorder([
      ...baseResponses([{ path: "/p", branch: "dev" }]),
      ["status --porcelain", OK(" M b.txt\0")],
      ["ls-files --others", OK("notes.txt\0")],
      ["diff --name-status", OK("A\0b.txt\0")],
    ]);
    const result = ws.landWorkspace({
      workspace,
      entry: { merge_ref: "dev" },
      run,
      mkdir: () => {},
      exists: () => false,
    });
    assert.equal(result.ok, false);
    assert.equal(result.code, "WORKSPACE_TARGET_BUSY");
    assert.match(result.message, /uncommitted/);
    assert.deepEqual(
      result.dirty,
      [" M b.txt"],
      "the tracked path reaches the hold ledger; notes.txt is not in the fast-forward delta",
    );
    assert.equal(calls.some((call) => call.argv.includes("--ff-only")), false, "nothing is written");
    assert.equal(calls.some((call) => call.argv.includes("update-ref")), false);
  });

  it("fast-forwards past a tracked .meerkat/ change the delta does not write", () => {
    const { run, calls } = recorder([
      ...baseResponses([{ path: "/p", branch: "dev" }]),
      ["status --porcelain", OK(" M .meerkat/PROJ-0001/card.md\0")],
      ["diff --name-status", OK("A\0src/b.mjs\0")],
      ["merge --ff-only", OK("")],
    ]);
    const result = ws.landWorkspace({
      workspace,
      entry: { merge_ref: "dev" },
      run,
      mkdir: () => {},
      exists: () => false,
    });
    assert.equal(result.ok, true, result.message);
    assert.equal(calls.some((call) => call.argv.includes("--ff-only")), true);
  });

  it("defers when the delta writes a tracked .meerkat/ change", () => {
    const { run, calls } = recorder([
      ...baseResponses([{ path: "/p", branch: "dev" }]),
      ["status --porcelain", OK(" M .meerkat/PROJ-0001/card.md\0")],
      ["diff --name-status", OK("M\0.meerkat/PROJ-0001/card.md\0")],
    ]);
    const result = ws.landWorkspace({
      workspace,
      entry: { merge_ref: "dev" },
      run,
      mkdir: () => {},
      exists: () => false,
    });
    assert.equal(result.code, "WORKSPACE_TARGET_BUSY");
    assert.deepEqual(result.dirty, [" M .meerkat/PROJ-0001/card.md"]);
    assert.equal(calls.some((call) => call.argv.includes("--ff-only")), false);
  });

  it("defers when the delta cannot be read and a tracked .meerkat/ change is present", () => {
    const { run } = recorder([
      ...baseResponses([{ path: "/p", branch: "dev" }]),
      ["status --porcelain", OK(" M .meerkat/PROJ-0001/card.md\0")],
      ["diff --name-status", FAIL("fatal: bad revision", 128)],
    ]);
    const result = ws.landWorkspace({
      workspace,
      entry: { merge_ref: "dev" },
      run,
      mkdir: () => {},
      exists: () => false,
    });
    assert.equal(result.code, "WORKSPACE_TARGET_BUSY");
    assert.deepEqual(result.dirty, [" M .meerkat/PROJ-0001/card.md"], "fail closed");
  });

  it("fast-forwards past a subdirectory project's tracked runtime path", () => {
    const { run, calls } = recorder([
      ...baseResponses([{ path: "/r/sub", branch: "dev" }]),
      ["rev-parse --show-prefix", OK("sub/\n")],
      ["status --porcelain", OK(" M sub/.meerkat/P-1/card.md\0")],
      ["diff --name-status", OK("A\0sub/src/b.mjs\0")],
      ["merge --ff-only", OK("")],
    ]);
    const result = ws.landWorkspace({
      workspace: { ...workspace, project_dir: "/r/sub" },
      entry: { merge_ref: "dev" },
      run,
      mkdir: () => {},
      exists: () => false,
    });
    assert.equal(result.ok, true, result.message);
    assert.equal(calls.some((call) => call.argv.includes("--ff-only")), true);
  });

  it("fast-forwards past an untracked file outside the incoming delta", () => {
    const { run, calls } = recorder([
      ...baseResponses([{ path: "/p", branch: "dev" }]),
      ["ls-files --others", OK(".claude/settings.json\0")],
      ["diff --name-status", OK("A\0b.txt\0")],
      ["merge --ff-only", OK("")],
    ]);
    const result = ws.landWorkspace({
      workspace,
      entry: { merge_ref: "dev" },
      run,
      mkdir: () => {},
      exists: () => false,
    });
    assert.equal(result.ok, true, result.message);
    const diff = calls.find((call) => call.argv.includes("--name-status"));
    assert.equal(
      diff.argv.includes("old0000..merge111"),
      true,
      "the delta is the target tip against the merge commit",
    );
    assert.equal(calls.some((call) => call.argv.includes("--ff-only")), true);
  });

  it("defers when an untracked file lies inside the incoming delta", () => {
    const { run, calls } = recorder([
      ...baseResponses([{ path: "/p", branch: "dev" }]),
      ["ls-files --others", OK("b.txt\0")],
      ["diff --name-status", OK("A\0b.txt\0")],
    ]);
    const result = ws.landWorkspace({
      workspace,
      entry: { merge_ref: "dev" },
      run,
      mkdir: () => {},
      exists: () => false,
    });
    assert.equal(result.ok, false);
    assert.equal(result.code, "WORKSPACE_TARGET_BUSY");
    assert.deepEqual(result.dirty, ["?? b.txt"], "the conflicting path is named");
    assert.equal(calls.some((call) => call.argv.includes("--ff-only")), false, "git is never asked to overwrite it");
  });

  it("defers when the incoming delta cannot be read", () => {
    const { run, calls } = recorder([
      ...baseResponses([{ path: "/p", branch: "dev" }]),
      ["ls-files --others", OK("notes.txt\0")],
      ["diff --name-status", FAIL("fatal: bad revision", 128)],
    ]);
    const result = ws.landWorkspace({
      workspace,
      entry: { merge_ref: "dev" },
      run,
      mkdir: () => {},
      exists: () => false,
    });
    assert.equal(result.code, "WORKSPACE_TARGET_BUSY");
    assert.deepEqual(result.dirty, ["?? notes.txt"], "the same conservative fallback as checkout");
    assert.equal(calls.some((call) => call.argv.includes("--ff-only")), false);
  });

  it("reports a busy target when the checkout cannot fast-forward, and does not force the ref", () => {
    const { run, calls } = recorder([
      ...baseResponses([{ path: "/p", branch: "dev" }]),
      ["merge --ff-only", FAIL("error: Your local changes to the following files would be overwritten")],
    ]);
    const result = ws.landWorkspace({
      workspace,
      entry: { merge_ref: "dev" },
      run,
      mkdir: () => {},
      exists: () => false,
    });
    assert.equal(result.ok, false);
    assert.equal(result.code, "WORKSPACE_TARGET_BUSY");
    assert.equal(calls.some((call) => call.argv.includes("update-ref")), false);
  });

  it("reuses its own integration worktree and syncs it to the integration tip", () => {
    const { run, calls } = recorder([
      ["worktree list --porcelain", OK(listWith([{ path: "/p", branch: "dev" }]))],
      ["rev-parse --verify --quiet", OK("old0000\n")],
      ["rev-parse --path-format=absolute --git-common-dir", OK("/p/.git\n")],
      ["checkout --detach --force", OK("")],
      ["merge --no-ff", OK("")],
      ["rev-parse HEAD", OK("merge111\n")],
      ["merge --ff-only", OK("")],
    ]);
    const result = ws.landWorkspace({
      workspace,
      entry: { merge_ref: "dev" },
      run,
      mkdir: () => {},
      exists: (path) => path === INT || path === join(INT, ".git"),
    });
    assert.equal(result.ok, true, result.message);
    const checkout = calls.find((call) => call.argv.includes("--detach"));
    assert.deepEqual(checkout.argv, ["-C", INT, "checkout", "--detach", "--force", "dev"]);
    assert.equal(calls.some((call) => call.argv.includes("prune")), false);
  });

  it("moves a foreign directory out of the integration slot and creates the tree", () => {
    const moves = [];
    const { run } = recorder(baseResponses([{ path: "/p", branch: "dev" }]).concat([["merge --ff-only", OK("")]]));
    const result = ws.landWorkspace({
      workspace,
      entry: { merge_ref: "dev" },
      run,
      mkdir: () => {},
      exists: (path) => path === INT,
      rename: (from, to) => moves.push({ from, to }),
      now: () => 1700000000000,
    });
    assert.equal(result.ok, true, result.message);
    assert.deepEqual(moves, [{ from: INT, to: `${INT}.orphan-1700000000000` }]);
  });

  it("refuses an unknown landing strategy instead of silently merging somewhere", () => {
    const result = ws.landWorkspace({ workspace, strategy: "elsewhere", run: () => OK("") });
    assert.equal(result.ok, false);
    assert.equal(result.code, "WORKSPACE_LANDING_STRATEGY");
  });

  it("keeps the old checkout merge behind the configuration switch", () => {
    const { run, calls } = recorder([
      ["status --porcelain", OK("")],
      ["merge --no-ff", OK("")],
      ["rev-parse HEAD", OK("heads123\n")],
    ]);
    const result = ws.landWorkspace({
      workspace,
      strategy: "checkout",
      run,
      exists: () => true,
    });
    assert.equal(result.ok, true, result.message);
    assert.equal(result.strategy, "checkout");
    assert.equal(result.sha, "heads123");
    const merge = calls.find((call) => call.argv.includes("--no-ff"));
    assert.equal(merge.argv[1], "/p", "the old strategy merges in the project checkout");
  });
});

describe("orchestrator/workspace — the registry", () => {
  const dirs = [];
  after(() => {
    for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
  });
  const stateDir = () => {
    const dir = mkdtempSync(join(tmpdir(), "meerkat-workspace-"));
    dirs.push(dir);
    return dir;
  };

  it("round-trips a record and finds the latest round", () => {
    const dir = stateDir();
    const one = { identifier: "TP-0001", round: 1, path: "/p/.worktrees/TP-0001", branch: "lane/TP-0001", project_dir: "/p" };
    const two = { ...one, round: 2, path: "/p/.worktrees/TP-0001-r2", branch: "lane/TP-0001-r2" };
    ws.upsertWorkspaceRecord(dir, one);
    ws.upsertWorkspaceRecord(dir, two);
    assert.deepEqual(ws.findWorkspace(dir, { identifier: "TP-0001", round: 1 }), one);
    assert.equal(ws.findWorkspace(dir, { identifier: "TP-0001", round: 2 }).branch, "lane/TP-0001-r2");
    assert.equal(ws.findWorkspace(dir, { identifier: "TP-0001" }).round, 2, "latest round wins");
    ws.removeWorkspaceRecord(dir, { identifier: "TP-0001", round: 2 });
    assert.equal(ws.findWorkspace(dir, { identifier: "TP-0001" }).round, 1);
    assert.equal(ws.findWorkspace(dir, { identifier: "NOPE" }), null);
  });

  it("lists only earlier rounds as previous workspaces, highest first", () => {
    const dir = stateDir();
    for (const round of [1, 2, 3]) {
      ws.upsertWorkspaceRecord(dir, {
        identifier: "TP-0001",
        round,
        path: `/p/.worktrees/TP-0001-r${round}`,
        branch: `lane/TP-0001-r${round}`,
        project_dir: "/p",
      });
    }
    assert.deepEqual(
      ws.listPreviousWorkspaces(dir, { identifier: "TP-0001", round: 3 }).map((record) => record.round),
      [2, 1],
    );
    assert.deepEqual(ws.listPreviousWorkspaces(dir, { identifier: "TP-0001", round: 1 }), []);
    assert.deepEqual(ws.listPreviousWorkspaces(dir, { identifier: "NOPE", round: 3 }), []);
  });

  it("judges a record usable only when its tree is a checkout of this project", () => {
    const record = {
      identifier: "TP-0001",
      round: 1,
      path: "/p/.worktrees/TP-0001",
      branch: "lane/TP-0001",
      project_dir: "/p",
    };
    assert.equal(
      ws.isUsableWorkspaceRecord(record, {
        exists: (path) => path === join("/p/.worktrees/TP-0001", ".git"),
        projectDir: "/p",
      }),
      true,
    );
    assert.equal(ws.isUsableWorkspaceRecord(record, { exists: () => false, projectDir: "/p" }), false);
    assert.equal(
      ws.isUsableWorkspaceRecord(
        { ...record, project_dir: "/other" },
        { exists: () => true, projectDir: "/p" },
      ),
      false,
    );
  });

  it("picks the latest usable earlier round for a rework", () => {
    const dir = stateDir();
    const base = { identifier: "TP-0001", project_dir: "/p", path: "/p/.worktrees/TP-0001", branch: "lane/TP-0001" };
    ws.upsertWorkspaceRecord(dir, { ...base, round: 1 });
    ws.upsertWorkspaceRecord(dir, { ...base, round: 2, path: "/p/.worktrees/TP-0001-r2", branch: "lane/TP-0001-r2" });
    const branchExists = (cmd, argv) =>
      argv.join(" ").includes("rev-parse --verify --quiet") ? OK("abc\n") : OK("");
    const exists = (path) =>
      path === join("/p/.worktrees/TP-0001", ".git")
        ? true
        : path === join("/p/.worktrees/TP-0001-r2", ".git");
    const reused = ws.reusableReworkWorkspace({
      stateDir: dir,
      identifier: "TP-0001",
      round: 3,
      projectDir: "/p",
      exists,
      run: branchExists,
    });
    assert.equal(reused.round, 2, "the latest usable round wins");
    assert.equal(reused.path, "/p/.worktrees/TP-0001-r2");

    const missingTree = ws.reusableReworkWorkspace({
      stateDir: dir,
      identifier: "TP-0001",
      round: 3,
      projectDir: "/p",
      exists: () => false,
      run: branchExists,
    });
    assert.equal(missingTree, null, "a dead tree is not a reuse source");

    const missingBranch = ws.reusableReworkWorkspace({
      stateDir: dir,
      identifier: "TP-0001",
      round: 3,
      projectDir: "/p",
      exists,
      run: () => ({ status: 1, stdout: "", stderr: "" }),
    });
    assert.equal(missingBranch, null, "a deleted branch is not a reuse source");
  });

  it("calls a record stale only when the tree is not usable and the branch is absent", () => {
    const record = {
      identifier: "TP-0001",
      round: 1,
      path: "/p/.worktrees/TP-0001",
      branch: "lane/TP-0001",
      project_dir: "/p",
    };
    const exists = (path) => path === join("/p", ".git");
    const probe = (status) => (cmd, argv) =>
      argv.join(" ").includes("rev-parse --verify --quiet")
        ? { status, stdout: status === 0 ? "abc\n" : "", stderr: "" }
        : OK("");

    assert.equal(ws.isStaleWorkspaceRecord(record, { exists, run: probe(1) }), true);
    assert.equal(ws.isStaleWorkspaceRecord(record, { exists, run: probe(0) }), false);
    assert.equal(ws.isStaleWorkspaceRecord(record, { exists, run: () => null }), false);
    assert.equal(ws.isStaleWorkspaceRecord(record, { exists: () => false, run: probe(1) }), false);
    assert.equal(
      ws.isStaleWorkspaceRecord(record, {
        exists: (path) => path === join("/p", ".git") || path === join("/p/.worktrees/TP-0001", ".git"),
        run: probe(1),
      }),
      false,
      "a usable tree outlives a deleted branch",
    );
  });
});

describe("orchestrator/workspace — sweeping the registry", () => {
  const dirs = [];
  after(() => {
    for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
  });
  const stateDir = () => {
    const dir = mkdtempSync(join(tmpdir(), "meerkat-sweep-"));
    dirs.push(dir);
    return dir;
  };
  const record = {
    identifier: "TP-0001",
    round: 1,
    path: "/p/.worktrees/TP-0001",
    branch: "lane/TP-0001",
    project_dir: "/p",
  };
  const probe = (status) => (cmd, argv) =>
    argv.join(" ").includes("rev-parse --verify --quiet")
      ? { status, stdout: status === 0 ? "abc\n" : "", stderr: "" }
      : OK("");
  const tasks = [{ identifier: "TP-0001", status: "todo" }];

  it("drops a non-terminal record whose tree and branch are both gone", () => {
    const dir = stateDir();
    ws.upsertWorkspaceRecord(dir, record);
    const lines = [];
    const result = ws.sweepWorkspaces({
      stateDir: dir,
      tasks,
      run: probe(1),
      exists: (path) => path === join("/p", ".git"),
      log: (line) => lines.push(line),
    });
    assert.equal(result.removed.length, 1);
    assert.equal(ws.findWorkspace(dir, { identifier: "TP-0001" }), null);
    assert.match(lines.join("\n"), /dropping TP-0001 r1/);
  });

  it("keeps a non-terminal record whose branch still exists", () => {
    const dir = stateDir();
    ws.upsertWorkspaceRecord(dir, record);
    const result = ws.sweepWorkspaces({
      stateDir: dir,
      tasks,
      run: probe(0),
      exists: (path) => path === join("/p", ".git"),
    });
    assert.equal(result.removed.length, 0);
    assert.notEqual(ws.findWorkspace(dir, { identifier: "TP-0001" }), null);
  });

  it("keeps a record when git cannot be probed", () => {
    const dir = stateDir();
    ws.upsertWorkspaceRecord(dir, record);
    const result = ws.sweepWorkspaces({
      stateDir: dir,
      tasks,
      run: () => null,
      exists: (path) => path === join("/p", ".git"),
    });
    assert.equal(result.removed.length, 0);
    assert.notEqual(ws.findWorkspace(dir, { identifier: "TP-0001" }), null);
  });

  it("keeps a busy record even when its tree is gone", () => {
    const dir = stateDir();
    ws.upsertWorkspaceRecord(dir, record);
    const result = ws.sweepWorkspaces({
      stateDir: dir,
      tasks,
      run: probe(1),
      exists: (path) => path === join("/p", ".git"),
      isBusy: () => true,
    });
    assert.equal(result.removed.length, 0);
    assert.notEqual(ws.findWorkspace(dir, { identifier: "TP-0001" }), null);
  });

  const doneRun = (branch) => {
    const calls = [];
    const run = (cmd, argv) => {
      const line = argv.join(" ");
      calls.push(line);
      if (line.includes("status --porcelain")) return { status: 0, stdout: "", stderr: "" };
      if (line.includes("rev-parse --abbrev-ref HEAD")) {
        return { status: 0, stdout: `${branch}\n`, stderr: "" };
      }
      return { status: 0, stdout: "", stderr: "" };
    };
    return { calls, run };
  };

  it("keeps a done record when its project has no registered merge target", () => {
    const dir = stateDir();
    ws.upsertWorkspaceRecord(dir, { ...record, project: "P" });
    const { calls, run } = doneRun("dev");
    const lines = [];
    const result = ws.sweepWorkspaces({
      stateDir: dir,
      tasks: [{ identifier: "TP-0001", status: "done" }],
      run,
      exists: (path) => path === record.path,
      entryFor: () => null,
      log: (line) => lines.push(line),
    });
    assert.equal(result.removed.length, 0);
    assert.match(lines.join("\n"), /has no registered merge target/);
    assert.equal(calls.some((line) => line.includes("merge --no-ff")), false);
  });

  it("refuses to land a done record when the project is on another branch", () => {
    const dir = stateDir();
    ws.upsertWorkspaceRecord(dir, { ...record, project: "P" });
    const { calls, run } = doneRun("feature");
    const lines = [];
    const result = ws.sweepWorkspaces({
      stateDir: dir,
      tasks: [{ identifier: "TP-0001", status: "done" }],
      run,
      exists: (path) => path === record.path,
      entryFor: () => ({ merge_ref: "dev" }),
      strategy: "checkout",
      log: (line) => lines.push(line),
    });
    assert.equal(result.removed.length, 0);
    assert.match(lines.join("\n"), /MERGE_TARGET_MISMATCH/);
    assert.equal(calls.some((line) => line.includes("merge --no-ff")), false);
    assert.notEqual(ws.findWorkspace(dir, { identifier: "TP-0001" }), null);
  });

  it("lands a done record through the project's declared merge_ref", () => {
    const dir = stateDir();
    ws.upsertWorkspaceRecord(dir, { ...record, project: "P" });
    const { calls, run } = doneRun("dev");
    const result = ws.sweepWorkspaces({
      stateDir: dir,
      tasks: [{ identifier: "TP-0001", status: "done" }],
      run,
      exists: (path) => path === record.path,
      entryFor: () => ({ merge_ref: "dev" }),
      strategy: "checkout",
    });
    assert.equal(result.removed.length, 1);
    assert.equal(calls.some((line) => line.includes("merge --no-ff")), true);
  });

  it("lands a done record in the integration worktree by default", () => {
    const dir = stateDir();
    ws.upsertWorkspaceRecord(dir, { ...record, project: "P" });
    const lines = [];
    const { run, calls } = recorder([
      ["worktree list --porcelain", OK(`worktree /p\nHEAD 000\nbranch refs/heads/dev\n`)],
      ["rev-parse --verify --quiet", OK("old0000\n")],
      ["worktree add --detach", OK("")],
      ["merge --no-ff", OK("")],
      ["rev-parse HEAD", OK("merge111\n")],
      ["merge --ff-only", OK("")],
      ["worktree remove", OK("")],
      ["branch -d", OK("")],
    ]);
    const result = ws.sweepWorkspaces({
      stateDir: dir,
      tasks: [{ identifier: "TP-0001", status: "done" }],
      run,
      exists: (path) => path === record.path,
      mkdir: () => {},
      entryFor: () => ({ merge_ref: "dev" }),
      log: (line) => lines.push(line),
    });
    assert.equal(result.removed.length, 1);
    assert.equal(
      calls.some((call) => call.argv.includes("--no-ff") && call.argv[1] === join("/p", ".worktrees", ".integration")),
      true,
    );
  });

  /** A record whose card the board confirmed gone. */
  const orphan = (ageMs = 2 * 3_600_000) => ({
    ...record,
    created_at: new Date(Date.now() - ageMs).toISOString(),
  });
  const absent = new Set(["TP-0001"]);
  const orphanRun = (merged) =>
    recorder([
      ["rev-parse --abbrev-ref HEAD", OK("dev\n")],
      ["merge-base --is-ancestor", merged ? OK("") : FAIL("", 1)],
      ["status --porcelain", OK("")],
      ["worktree remove", OK("")],
      ["branch -d", OK("")],
      ["branch -D", OK("")],
    ]);

  it("removes a clean, merged orphan lane after the grace", () => {
    const dir = stateDir();
    ws.upsertWorkspaceRecord(dir, orphan());
    const lines = [];
    const { run } = orphanRun(true);
    const result = ws.sweepWorkspaces({
      stateDir: dir,
      tasks: [],
      absentRefs: absent,
      run,
      exists: () => true,
      entryFor: () => null,
      log: (line) => lines.push(line),
    });
    assert.equal(result.removed.length, 1);
    assert.equal(ws.findWorkspace(dir, { identifier: "TP-0001" }), null);
    assert.match(lines.join("\n"), /removed orphan lane .*no card on the board/);
  });

  it("keeps a young orphan lane and never probes it for removal", () => {
    const dir = stateDir();
    ws.upsertWorkspaceRecord(dir, orphan(60_000));
    const calls = [];
    const { run } = orphanRun(true);
    const wrapped = (cmd, argv) => {
      calls.push(argv.join(" "));
      return run(cmd, argv);
    };
    const result = ws.sweepWorkspaces({
      stateDir: dir,
      tasks: [],
      absentRefs: absent,
      run: wrapped,
      exists: () => true,
      entryFor: () => null,
    });
    assert.equal(result.removed.length, 0);
    assert.match(result.kept[0].reason, /orphan younger than/);
    assert.equal(calls.some((line) => line.includes("worktree remove")), false);
  });

  it("keeps an unmerged orphan lane and names it", () => {
    const dir = stateDir();
    ws.upsertWorkspaceRecord(dir, orphan());
    const lines = [];
    const { run, calls } = orphanRun(false);
    const result = ws.sweepWorkspaces({
      stateDir: dir,
      tasks: [],
      absentRefs: absent,
      run,
      exists: () => true,
      entryFor: () => null,
      log: (line) => lines.push(line),
    });
    assert.equal(result.removed.length, 0);
    assert.match(result.kept[0].reason, /not merged into dev/);
    assert.match(lines.join("\n"), /orphan lane TP-0001 kept/);
    assert.equal(calls.some((call) => call.argv.join(" ").includes("worktree remove")), false);
  });

  it("treats a card it merely did not see as live, not as an orphan", () => {
    const dir = stateDir();
    ws.upsertWorkspaceRecord(dir, orphan());
    const { run, calls } = orphanRun(true);
    const result = ws.sweepWorkspaces({
      stateDir: dir,
      tasks: [],
      run,
      exists: () => true,
    });
    assert.equal(result.removed.length, 0);
    assert.equal(calls.some((call) => call.argv.join(" ").includes("worktree remove")), false);
  });
});

describe("orchestrator/workspace — lane landing state", () => {
  /**
   * A directory that passes the checkout probe without a repository behind it:
   * every git answer comes from the injected runner, so these cases run in the
   * container too (its image ships no git).
   */
  function fakeCheckout() {
    const dir = mkdtempSync(join(tmpdir(), "meerkat-lane-state-"));
    writeFileSync(join(dir, ".git"), "");
    return dir;
  }

  /** The registry record that still names a slugged branch the canonical name misses. */
  function stateDirWith(records) {
    const dir = mkdtempSync(join(tmpdir(), "meerkat-lane-state-registry-"));
    writeFileSync(ws.registryPath(dir), JSON.stringify({ version: 1, workspaces: records }));
    return dir;
  }

  const branchProbe = (branch) => `rev-parse --verify --quiet refs/heads/${branch}`;
  const branchTip = (branch) => `rev-parse --verify --quiet refs/heads/${branch}^{commit}`;

  it("reports landed when the delivery-round branch tip is already on merge_ref", () => {
    const projectDir = fakeCheckout();
    const { run } = recorder([
      [branchTip("lane/TP-0001-fix"), OK("tip-1")],
      [branchTip("lane/TP-0001"), OK("tip-1")],
      [branchProbe("lane/TP-0001-fix"), OK("")],
      [branchProbe("lane/TP-0001"), OK("")],
      ["merge-base --is-ancestor tip-1 dev", OK("")],
    ]);
    assert.equal(
      ws.laneLandingState({
        identifier: "TP-0001",
        round: 1,
        title: "Fix",
        projectDir,
        projectEntry: { merge_ref: "dev" },
        run,
      }),
      "landed",
    );
  });

  it("reports absent when no delivery-round branch exists — nothing is left to merge", () => {
    const projectDir = fakeCheckout();
    const { run, calls } = recorder([
      [branchProbe("lane/TP-0001"), FAIL("", 1)],
      [branchProbe("lane/TP-0001-fix"), FAIL("", 1)],
    ]);
    assert.equal(
      ws.laneLandingState({
        identifier: "TP-0001",
        round: 1,
        title: "Fix",
        projectDir,
        projectEntry: { merge_ref: "dev" },
        run,
      }),
      "absent",
    );
    assert.equal(
      calls.some((call) => call.argv.includes("merge-base")),
      false,
      "an absent branch has no tip to judge",
    );
  });

  it("reports open when the branch still carries a commit merge_ref does not have", () => {
    const projectDir = fakeCheckout();
    const { run } = recorder([
      [branchTip("lane/TP-0001-fix"), OK("tip-1")],
      [branchTip("lane/TP-0001"), FAIL("", 128)],
      [branchProbe("lane/TP-0001-fix"), OK("")],
      [branchProbe("lane/TP-0001"), FAIL("", 1)],
      ["merge-base --is-ancestor tip-1 dev", FAIL("", 1)],
    ]);
    assert.equal(
      ws.laneLandingState({
        identifier: "TP-0001",
        round: 1,
        title: "Fix",
        projectDir,
        projectEntry: { merge_ref: "dev" },
        run,
      }),
      "open",
    );
  });

  it("reads the delivery-round branch from the registry when the canonical name misses", () => {
    const projectDir = fakeCheckout();
    const stateDir = stateDirWith([
      {
        identifier: "TP-0001",
        round: 1,
        branch: "lane/TP-0001-r1-old-title",
        project_dir: projectDir,
      },
    ]);
    const { run } = recorder([
      [branchTip("lane/TP-0001-r1-old-title"), OK("tip-9")],
      [branchProbe("lane/TP-0001-r1-old-title"), OK("")],
      [branchProbe("lane/TP-0001"), FAIL("", 1)],
      ["merge-base --is-ancestor tip-9 dev", OK("")],
    ]);
    assert.equal(
      ws.laneLandingState({
        stateDir,
        identifier: "TP-0001",
        round: 1,
        title: "Renamed",
        projectDir,
        projectEntry: { merge_ref: "dev" },
        run,
      }),
      "landed",
    );
  });

  it("stays unknown when git cannot answer, so a hold is never erased on a guess", () => {
    const projectDir = fakeCheckout();
    const unavailable = ws.laneLandingState({
      identifier: "TP-0001",
      round: 1,
      projectDir,
      projectEntry: { merge_ref: "dev" },
      run: () => null,
    });
    assert.equal(unavailable, "unknown", "git did not start");

    const broken = recorder([[branchProbe("lane/TP-0001"), FAIL("fatal: broken", 128)]]);
    assert.equal(
      ws.laneLandingState({
        identifier: "TP-0001",
        round: 1,
        projectDir,
        projectEntry: { merge_ref: "dev" },
        run: broken.run,
      }),
      "unknown",
      "an unresolvable probe is not an absent branch",
    );

    const notACheckout = join(fakeCheckout(), "elsewhere");
    assert.equal(
      ws.laneLandingState({
        identifier: "TP-0001",
        round: 1,
        projectDir: notACheckout,
        projectEntry: { merge_ref: "dev" },
      }),
      "unknown",
    );
  });
});

// One real-git leg. Skipped when git is absent (the container image may strip
// it); everything above runs from the injected runner.
describe("orchestrator/workspace — real git", () => {
  const gitAvailable = (() => {
    try {
      execFileSync("git", ["--version"], { stdio: "ignore" });
      return true;
    } catch {
      return false;
    }
  })();

  it("creates, merges and removes a real worktree", { skip: !gitAvailable }, () => {
    const root = mkdtempSync(join(tmpdir(), "meerkat-workspace-git-"));
    const project = join(root, "project");
    try {
      execFileSync("git", ["init", "-q", "-b", "dev", project]);
      execFileSync("git", ["-C", project, "config", "user.email", "test@example.com"]);
      execFileSync("git", ["-C", project, "config", "user.name", "Test"]);
      writeFileSync(join(project, "a.txt"), "a\n", "utf8");
      execFileSync("git", ["-C", project, "add", "a.txt"]);
      execFileSync("git", ["-C", project, "commit", "-q", "-m", "base"]);

      const created = ws.createWorkspace({
        projectDir: project,
        entry: null,
        identifier: "TP-0001",
        round: 1,
        previousBranch: null,
      });
      assert.equal(created.ok, true, created.message);
      assert.ok(existsSync(created.workspace.path), "the worktree exists");
      assert.ok(existsSync(join(created.workspace.path, "a.txt")), "it is a checkout of the base");

      writeFileSync(join(created.workspace.path, "b.txt"), "b\n", "utf8");
      execFileSync("git", ["-C", created.workspace.path, "add", "b.txt"]);
      execFileSync("git", ["-C", created.workspace.path, "commit", "-q", "-m", "work"]);

      const merged = ws.mergeWorkspace({ workspace: created.workspace });
      assert.equal(merged.ok, true, merged.message);
      assert.ok(existsSync(join(project, "b.txt")), "the work landed on the project branch");

      const removed = ws.removeWorkspace({ workspace: created.workspace });
      assert.equal(removed.ok, true, removed.reason);
      assert.equal(existsSync(created.workspace.path), false);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("re-attaches the lane branch a killed create left behind, with real git", { skip: !gitAvailable }, () => {
    const root = mkdtempSync(join(tmpdir(), "meerkat-workspace-orphan-"));
    const project = join(root, "project");
    try {
      execFileSync("git", ["init", "-q", "-b", "dev", project]);
      execFileSync("git", ["-C", project, "config", "user.email", "test@example.com"]);
      execFileSync("git", ["-C", project, "config", "user.name", "Test"]);
      writeFileSync(join(project, "a.txt"), "a\n");
      execFileSync("git", ["-C", project, "add", "a.txt"]);
      execFileSync("git", ["-C", project, "commit", "-q", "-m", "base"]);
      // The half-state a killed `worktree add -b` leaves (TP-0493): the branch
      // exists, no worktree is registered and no workspace record was written.
      execFileSync("git", ["-C", project, "branch", "lane/TP-0001", "dev"]);

      const created = ws.createWorkspace({
        projectDir: project,
        entry: null,
        identifier: "TP-0001",
        round: 1,
        previousBranch: null,
      });
      assert.equal(created.ok, true, created.message);
      assert.equal(created.workspace.reused_branch, true);
      assert.ok(existsSync(join(created.workspace.path, "a.txt")), "it is a checkout of the branch");
      assert.equal(
        execFileSync("git", ["-C", created.workspace.path, "rev-parse", "--abbrev-ref", "HEAD"], {
          encoding: "utf8",
        }).trim(),
        "lane/TP-0001",
      );
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("recovers a dangling lane directory and re-attaches its surviving branch, with real git", { skip: !gitAvailable }, () => {
    const root = mkdtempSync(join(tmpdir(), "meerkat-workspace-dangling-"));
    const project = join(root, "project");
    const lanePath = join(project, ".worktrees", "TP-0001");
    try {
      execFileSync("git", ["init", "-q", "-b", "dev", project]);
      execFileSync("git", ["-C", project, "config", "user.email", "test@example.com"]);
      execFileSync("git", ["-C", project, "config", "user.name", "Test"]);
      writeFileSync(join(project, "a.txt"), "a\n");
      execFileSync("git", ["-C", project, "add", "a.txt"]);
      execFileSync("git", ["-C", project, "commit", "-q", "-m", "base"]);
      execFileSync("git", ["-C", project, "branch", "lane/TP-0001", "dev"]);
      // The half-state a killed `worktree add` leaves when its registration is
      // removed (TP-0493): the directory and its `.git` file survive, but
      // `.git/worktrees/TP-0001` is gone, so git does not list or resolve it.
      mkdirSync(lanePath, { recursive: true });
      writeFileSync(join(lanePath, ".git"), "gitdir: " + join(project, ".git", "worktrees", "TP-0001") + "\n");

      const created = ws.createWorkspace({
        projectDir: project,
        entry: null,
        identifier: "TP-0001",
        round: 1,
        previousBranch: null,
      });
      assert.equal(created.ok, true, created.message);
      assert.equal(created.workspace.reused_branch, true);
      assert.ok(existsSync(join(created.workspace.path, "a.txt")), "it is a checkout of the branch");
      assert.equal(
        execFileSync("git", ["-C", created.workspace.path, "rev-parse", "--abbrev-ref", "HEAD"], {
          encoding: "utf8",
        }).trim(),
        "lane/TP-0001",
      );
      const orphans = readdirSync(join(project, ".worktrees")).filter((name) =>
        name.startsWith("TP-0001.orphan-"),
      );
      assert.equal(orphans.length, 1, "the dangling directory was moved aside, not deleted");
      assert.ok(existsSync(join(project, ".worktrees", orphans[0], ".git")), "its bytes survived");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("refuses a lane branch another real worktree holds", { skip: !gitAvailable }, () => {
    const root = mkdtempSync(join(tmpdir(), "meerkat-workspace-busy-"));
    const project = join(root, "project");
    try {
      execFileSync("git", ["init", "-q", "-b", "dev", project]);
      execFileSync("git", ["-C", project, "config", "user.email", "test@example.com"]);
      execFileSync("git", ["-C", project, "config", "user.name", "Test"]);
      writeFileSync(join(project, "a.txt"), "a\n");
      execFileSync("git", ["-C", project, "add", "a.txt"]);
      execFileSync("git", ["-C", project, "commit", "-q", "-m", "base"]);
      // The branch is live work in a human's tree: the loop must not take it.
      execFileSync("git", [
        "-C",
        project,
        "worktree",
        "add",
        "-q",
        "-b",
        "lane/TP-0001",
        join(root, "elsewhere"),
        "dev",
      ]);

      const created = ws.createWorkspace({
        projectDir: project,
        entry: null,
        identifier: "TP-0001",
        round: 1,
        previousBranch: null,
      });
      assert.equal(created.ok, false, "no shared-tree fallback");
      assert.equal(created.code, "WORKSPACE_CREATE_FAILED");
      assert.match(created.message, /is already used by worktree/);
      assert.equal(existsSync(ws.workspacePath(project, "TP-0001", 1)), false);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  /** A project checkout on `dev` with `.worktrees/` ignored, and its lane. */
  function makeRepo(prefix) {
    const root = mkdtempSync(join(tmpdir(), prefix));
    const project = join(root, "project");
    execFileSync("git", ["init", "-q", "-b", "dev", project]);
    execFileSync("git", ["-C", project, "config", "user.email", "test@example.com"]);
    execFileSync("git", ["-C", project, "config", "user.name", "Test"]);
    // `node_modules/` ends in a slash: it ignores a directory, not a symlink of
    // that name — the production rule that makes a host-built lane block removal.
    writeFileSync(join(project, ".gitignore"), ".worktrees/\nnode_modules/\n");
    writeFileSync(join(project, "a.txt"), "a\n");
    execFileSync("git", ["-C", project, "add", ".gitignore", "a.txt"]);
    execFileSync("git", ["-C", project, "commit", "-q", "-m", "base"]);
    return { root, project };
  }
  const git = (dir, ...args) => execFileSync("git", ["-C", dir, ...args], { encoding: "utf8" }).trim();
  const integrationTree = (project) => join(project, ".worktrees", ".integration");
  function makeLane(project, change, identifier = "TP-0001") {
    const created = ws.createWorkspace({
      projectDir: project,
      entry: null,
      identifier,
      round: 1,
      previousBranch: null,
    });
    assert.equal(created.ok, true, created.message);
    change(created.workspace.path);
    execFileSync("git", ["-C", created.workspace.path, "add", "-A"]);
    execFileSync("git", ["-C", created.workspace.path, "commit", "-q", "-m", "work"]);
    return created.workspace;
  }
  /** makeRepo with a tracked `web/` and the project's installed `web/node_modules`. */
  function makeWebRepo(prefix) {
    const { root, project } = makeRepo(prefix);
    mkdirSync(join(project, "web"), { recursive: true });
    writeFileSync(join(project, "web", "package.json"), "{}\n");
    execFileSync("git", ["-C", project, "add", "web/package.json"]);
    execFileSync("git", ["-C", project, "commit", "-q", "-m", "web"]);
    mkdirSync(join(project, "web", "node_modules"), { recursive: true });
    return { root, project };
  }

  it("removes a clean merged lane and its branch", { skip: !gitAvailable }, () => {
    const { root, project } = makeRepo("meerkat-lane-clean-");
    try {
      const lane = makeLane(project, (dir) => writeFileSync(join(dir, "b.txt"), "b\n"));
      ws.mergeWorkspace({ workspace: lane });
      const removed = ws.removeWorkspace({ workspace: lane });
      assert.equal(removed.ok, true, removed.reason);
      assert.deepEqual(removed.cleared, [], "nothing had to be cleared");
      assert.equal(existsSync(lane.path), false, "the worktree is gone");
      assert.equal(git(project, "branch", "--list", lane.branch), "", "the merged branch is gone");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("clears the project's build-artifact link, then removes the merged lane", { skip: !gitAvailable }, () => {
    const { root, project } = makeWebRepo("meerkat-lane-artifact-link-");
    try {
      const lane = makeLane(project, (dir) => writeFileSync(join(dir, "b.txt"), "b\n"));
      createDirLink(join(project, "web", "node_modules"), join(lane.path, "web", "node_modules"));
      assert.match(
        git(lane.path, "status", "--porcelain"),
        /web\/node_modules/,
        "the link is untracked even though node_modules/ is ignored",
      );
      ws.mergeWorkspace({ workspace: lane });

      const removed = ws.removeWorkspace({ workspace: lane });
      assert.equal(removed.ok, true, removed.reason);
      assert.equal(removed.reason, null, "the removal no longer hits contains modified or untracked files");
      assert.deepEqual(removed.cleared, [join("web", "node_modules")]);
      assert.equal(existsSync(lane.path), false, "the worktree is gone");
      assert.equal(git(project, "branch", "--list", lane.branch), "", "the merged branch is gone");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("logs the cleared link, never a refusal, when the sweep removes a merged lane", { skip: !gitAvailable }, () => {
    const { root, project } = makeWebRepo("meerkat-sweep-artifact-link-");
    const stateDir = mkdtempSync(join(tmpdir(), "meerkat-sweep-artifact-state-"));
    try {
      const lane = makeLane(project, (dir) => writeFileSync(join(dir, "b.txt"), "b\n"));
      createDirLink(join(project, "web", "node_modules"), join(lane.path, "web", "node_modules"));
      ws.mergeWorkspace({ workspace: lane });
      ws.upsertWorkspaceRecord(stateDir, { ...lane, project: "P" });
      const lines = [];
      const result = ws.sweepWorkspaces({
        stateDir,
        tasks: [{ identifier: "TP-0001", status: "canceled" }],
        log: (line) => lines.push(line),
      });
      assert.equal(result.removed.length, 1);
      assert.equal(existsSync(lane.path), false);
      assert.ok(
        lines.some((line) => /cleared the build-artifact link web[/\\]node_modules/.test(line)),
        `the clear is announced: ${JSON.stringify(lines)}`,
      );
      assert.equal(
        lines.some((line) => /contains modified or untracked files|was not removed/.test(line)),
        false,
        "the removed lane is not reported as refused",
      );
    } finally {
      rmSync(stateDir, { recursive: true, force: true });
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("leaves a link that points anywhere but the project checkout, and keeps the lane", { skip: !gitAvailable }, () => {
    const { root, project } = makeWebRepo("meerkat-lane-other-link-");
    try {
      const lane = makeLane(project, (dir) => writeFileSync(join(dir, "b.txt"), "b\n"));
      const elsewhere = join(root, "elsewhere");
      mkdirSync(elsewhere);
      createDirLink(elsewhere, join(lane.path, "web", "node_modules"));
      ws.mergeWorkspace({ workspace: lane });

      const removed = ws.removeWorkspace({ workspace: lane });
      assert.equal(removed.ok, false, "only the project's own artifact link is cleared");
      assert.deepEqual(removed.cleared, []);
      assert.match(removed.reason, /web[/\\]node_modules/, "the blocking link is named");
      assert.ok(existsSync(join(lane.path, "web", "node_modules")), "the link is untouched");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("keeps a lane with a real change or another untracked file, naming every blocker", { skip: !gitAvailable }, () => {
    const { root, project } = makeRepo("meerkat-lane-blockers-");
    try {
      const lane = makeLane(project, (dir) => writeFileSync(join(dir, "b.txt"), "b\n"));
      ws.mergeWorkspace({ workspace: lane });
      writeFileSync(join(lane.path, "a.txt"), "changed\n");
      writeFileSync(join(lane.path, "notes.txt"), "human notes\n");

      const removed = ws.removeWorkspace({ workspace: lane });
      assert.equal(removed.ok, false);
      assert.equal(removed.worktreeRemoved, false, "a dirty tree is never forced away");
      assert.equal(removed.branchRemoved, false);
      assert.match(removed.reason, /a\.txt/, "the tracked change is named");
      assert.match(removed.reason, /notes\.txt/, "the other untracked file is named");
      assert.ok(existsSync(join(lane.path, "a.txt")), "the work is still there");
      assert.notEqual(git(project, "branch", "--list", lane.branch), "", "the lane branch survives");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("lands in the integration worktree, then fast-forwards a clean checkout", { skip: !gitAvailable }, () => {
    const { root, project } = makeRepo("meerkat-land-clean-");
    try {
      const lane = makeLane(project, (dir) => writeFileSync(join(dir, "b.txt"), "b\n"));
      const before = git(project, "rev-parse", "dev");
      const result = ws.landWorkspace({ workspace: lane, entry: { merge_ref: "dev" } });
      assert.equal(result.ok, true, result.message);
      assert.notEqual(result.sha, before);
      assert.equal(git(project, "rev-parse", "dev"), result.sha, "merge_ref advanced to the merge");
      assert.equal(
        git(project, "log", "-1", "--format=%s", "dev"),
        "merge: TP-0001",
        "the merge commit is the integration worktree's",
      );
      assert.equal(readFileSync(join(project, "b.txt"), "utf8"), "b\n", "the clean checkout came along");
      assert.equal(git(project, "status", "--porcelain"), "", "the checkout is coherent and clean");
      assert.ok(existsSync(integrationTree(project)), "the integration worktree survives for reuse");
      assert.equal(git(integrationTree(project), "status", "--porcelain"), "", "it is left clean");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("lands a subdirectory project past its own tracked .meerkat/ export", { skip: !gitAvailable }, () => {
    // QS-0014's shape at a project mapped to a repository subdirectory: every
    // porcelain path is `sub/...`, and the incoming delta must be compared in
    // the same repository-root coordinates or the export reads as dirty.
    const root = mkdtempSync(join(tmpdir(), "meerkat-land-subdir-"));
    try {
      execFileSync("git", ["-C", root, "init", "-b", "dev"]);
      execFileSync("git", ["-C", root, "config", "user.email", "test@example.com"]);
      execFileSync("git", ["-C", root, "config", "user.name", "Test"]);
      const project = join(root, "sub");
      mkdirSync(join(project, ".meerkat", "P-1"), { recursive: true });
      writeFileSync(join(project, ".gitignore"), ".worktrees/\n");
      writeFileSync(join(project, "README.md"), "# p\n");
      writeFileSync(join(project, ".meerkat", "P-1", "card.md"), "# Card\n");
      execFileSync("git", ["-C", root, "add", "-A"]);
      execFileSync("git", ["-C", root, "commit", "-q", "-m", "init"]);

      // The lane is created directly: `createWorkspace` still treats only a
      // worktree root as a checkout (a pre-existing limitation for a project
      // mapped to a subdirectory, outside this card's predicate fix). The
      // landing path is what this test exercises.
      const lanePath = join(project, ".worktrees", "P-1");
      execFileSync("git", ["-C", project, "worktree", "add", "-b", "lane/P-1", lanePath, "dev"]);
      writeFileSync(join(lanePath, "b.txt"), "b\n");
      execFileSync("git", ["-C", lanePath, "add", "-A"]);
      execFileSync("git", ["-C", lanePath, "commit", "-q", "-m", "work"]);
      const lane = {
        identifier: "P-1",
        round: 1,
        path: lanePath,
        branch: "lane/P-1",
        base_ref: "dev",
        project_dir: project,
        created_by_loop: true,
      };
      // The hub rewrote the tracked export after the lane existed.
      writeFileSync(join(project, ".meerkat", "P-1", "card.md"), "# Card\n\n## Report\nnew\n");
      assert.match(git(root, "status", "--porcelain"), /M sub\/\.meerkat\/P-1\/card\.md/);

      const before = git(root, "rev-parse", "dev");
      const result = ws.landWorkspace({ workspace: lane, entry: null, strategy: "checkout" });
      assert.equal(result.ok, true, result.message);
      assert.notEqual(result.sha, before);
      assert.equal(git(root, "rev-parse", "dev"), result.sha, "the checkout branch advanced");
      assert.equal(git(root, "log", "-1", "--format=%s"), "merge: P-1", "the lane merged in");
      assert.equal(
        readFileSync(join(project, ".meerkat", "P-1", "card.md"), "utf8"),
        "# Card\n\n## Report\nnew\n",
        "the export is untouched",
      );
      assert.match(
        git(root, "status", "--porcelain"),
        /M sub\/\.meerkat\/P-1\/card\.md/,
        "it is still modified — the board never commits it",
      );
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("defers on a dirty checkout that holds the integration branch, writing nothing", { skip: !gitAvailable }, () => {
    const { root, project } = makeRepo("meerkat-land-dirty-");
    try {
      // The lane rewrites a.txt too, so the human's tracked edit to it is in
      // the fast-forward delta and blocks.
      const lane = makeLane(project, (dir) => {
        writeFileSync(join(dir, "b.txt"), "b\n");
        writeFileSync(join(dir, "a.txt"), "a\nlane\n");
      });
      writeFileSync(join(project, "notes.txt"), "human notes\n");
      writeFileSync(join(project, "a.txt"), "a\nhuman edit\n");
      const before = git(project, "rev-parse", "dev");
      const result = ws.landWorkspace({ workspace: lane, entry: { merge_ref: "dev" } });
      assert.equal(result.ok, false);
      assert.equal(result.code, "WORKSPACE_TARGET_BUSY");
      assert.match(result.message, /uncommitted/);
      assert.deepEqual(
        result.dirty,
        [" M a.txt"],
        "the tracked edit blocks; notes.txt is outside the incoming delta",
      );
      assert.equal(git(project, "rev-parse", "dev"), before, "the branch did not move");
      assert.equal(readFileSync(join(project, "notes.txt"), "utf8"), "human notes\n", "untouched");
      assert.equal(readFileSync(join(project, "a.txt"), "utf8"), "a\nhuman edit\n", "the edit survives");
      assert.equal(existsSync(join(project, "b.txt")), false, "nothing was written into the checkout");
      const status = git(project, "status", "--porcelain");
      assert.ok(status.split("\n").includes("M a.txt"), "the human edit is still unstaged");
      assert.ok(status.split("\n").includes("?? notes.txt"), "the human file is still untracked");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("lands over a tracked edit outside the delta and leaves it in place", { skip: !gitAvailable }, () => {
    const { root, project } = makeRepo("meerkat-land-tracked-outside-");
    try {
      const lane = makeLane(project, (dir) => writeFileSync(join(dir, "b.txt"), "b\n"));
      writeFileSync(join(project, "a.txt"), "a\nhuman edit\n");
      const result = ws.landWorkspace({ workspace: lane, entry: { merge_ref: "dev" } });
      assert.equal(result.ok, true, result.message);
      assert.equal(git(project, "rev-parse", "dev"), result.sha, "the branch advanced");
      assert.equal(
        readFileSync(join(project, "a.txt"), "utf8"),
        "a\nhuman edit\n",
        "the tracked edit survives the fast-forward",
      );
      assert.ok(git(project, "status", "--porcelain").split("\n").includes("M a.txt"), "it is still dirty");
      assert.equal(readFileSync(join(project, "b.txt"), "utf8"), "b\n", "the lane's work landed");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("defers and writes nothing when a local file is in the way of the merge", { skip: !gitAvailable }, () => {
    const { root, project } = makeRepo("meerkat-land-blocked-");
    try {
      const lane = makeLane(project, (dir) => writeFileSync(join(dir, "b.txt"), "b\n"));
      writeFileSync(join(project, "b.txt"), "my own b\n");
      const before = git(project, "rev-parse", "dev");
      const result = ws.landWorkspace({ workspace: lane, entry: { merge_ref: "dev" } });
      assert.equal(result.ok, false);
      assert.equal(result.code, "WORKSPACE_TARGET_BUSY");
      assert.deepEqual(result.dirty, ["?? b.txt"], "the conflicting untracked path is named");
      assert.equal(git(project, "rev-parse", "dev"), before, "the branch did not move");
      assert.equal(readFileSync(join(project, "b.txt"), "utf8"), "my own b\n", "the file is untouched");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("lands past an unrelated untracked file and leaves it byte-identical", { skip: !gitAvailable }, () => {
    const { root, project } = makeRepo("meerkat-land-untracked-");
    try {
      // A space and a non-ASCII byte: `git status --porcelain` quotes this path,
      // so matching it through status text would defer the landing for a file
      // the incoming delta never writes. The untracked read must compare it
      // verbatim (TP-0295).
      const human = "my notes 笔记.txt";
      const lane = makeLane(project, (dir) => writeFileSync(join(dir, "b.txt"), "b\n"));
      writeFileSync(join(project, human), "human notes\n");
      const result = ws.landWorkspace({ workspace: lane, entry: { merge_ref: "dev" } });
      assert.equal(result.ok, true, result.message);
      assert.equal(readFileSync(join(project, "b.txt"), "utf8"), "b\n", "the landing came along");
      assert.equal(
        readFileSync(join(project, human), "utf8"),
        "human notes\n",
        "the untracked file is not the loop's to touch",
      );
      assert.ok(
        git(project, "ls-files", "--others", "--exclude-standard", "-z").split("\0").includes(human),
        "it is still untracked",
      );
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("lands past an untracked directory when the incoming diff writes another file", { skip: !gitAvailable }, () => {
    const { root, project } = makeRepo("meerkat-land-untracked-dir-");
    try {
      const lane = makeLane(project, (dir) => {
        execFileSync("mkdir", ["-p", join(dir, "notes")]);
        writeFileSync(join(dir, "notes", "added.txt"), "incoming\n");
      });
      execFileSync("mkdir", ["-p", join(project, "notes")]);
      writeFileSync(join(project, "notes", "keep.txt"), "mine\n");
      const result = ws.landWorkspace({ workspace: lane, entry: { merge_ref: "dev" } });
      assert.equal(result.ok, true, result.message);
      assert.equal(readFileSync(join(project, "notes", "added.txt"), "utf8"), "incoming\n");
      assert.equal(readFileSync(join(project, "notes", "keep.txt"), "utf8"), "mine\n", "kept as it was");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("aborts a conflict in the integration tree and leaves the checkout alone", { skip: !gitAvailable }, () => {
    const { root, project } = makeRepo("meerkat-land-conflict-");
    try {
      const lane = makeLane(project, (dir) => writeFileSync(join(dir, "a.txt"), "a\nlane\n"));
      writeFileSync(join(project, "a.txt"), "a\ndev\n");
      execFileSync("git", ["-C", project, "commit", "-q", "-am", "dev edit"]);
      const before = git(project, "rev-parse", "dev");
      const result = ws.landWorkspace({ workspace: lane, entry: { merge_ref: "dev" } });
      assert.equal(result.ok, false);
      assert.equal(result.code, "WORKSPACE_MERGE_CONFLICT");
      assert.deepEqual(result.conflicts, ["a.txt"]);
      assert.equal(git(project, "rev-parse", "dev"), before, "nothing landed");
      assert.equal(readFileSync(join(project, "a.txt"), "utf8"), "a\ndev\n", "the checkout keeps its edit");
      assert.equal(git(project, "status", "--porcelain"), "", "no merge state leaked into the checkout");
      assert.equal(git(integrationTree(project), "status", "--porcelain"), "", "the integration tree aborted");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("publishes by ref when the checkout is on another branch, writing nothing there", { skip: !gitAvailable }, () => {
    const { root, project } = makeRepo("meerkat-land-ref-");
    try {
      const lane = makeLane(project, (dir) => writeFileSync(join(dir, "b.txt"), "b\n"));
      execFileSync("git", ["-C", project, "checkout", "-q", "-b", "feature"]);
      // A dirty checkout on another branch is not in the way: the landing
      // publishes to the integration branch by ref and never reads or writes it.
      writeFileSync(join(project, "notes.txt"), "human notes\n");
      writeFileSync(join(project, "a.txt"), "a\nhuman edit\n");
      const result = ws.landWorkspace({ workspace: lane, entry: { merge_ref: "dev" } });
      assert.equal(result.ok, true, result.message);
      assert.equal(git(project, "rev-parse", "dev"), result.sha);
      assert.equal(git(project, "rev-parse", "--abbrev-ref", "HEAD"), "feature", "the checkout stayed put");
      assert.equal(existsSync(join(project, "b.txt")), false, "nothing was written into the checkout");
      assert.equal(readFileSync(join(project, "a.txt"), "utf8"), "a\nhuman edit\n", "the edit survives");
      assert.equal(readFileSync(join(project, "notes.txt"), "utf8"), "human notes\n", "untouched");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("does not read its own integration tree as a human change", { skip: !gitAvailable }, () => {
    // A project that misses the `.worktrees/` ignore entry is a convention
    // violation, but the loop's own tree must not make its checkout
    // permanently dirty — otherwise it could never fast-forward again.
    const { root, project } = makeRepo("meerkat-land-ignore-");
    try {
      writeFileSync(join(project, ".gitignore"), "# nothing ignored\n");
      execFileSync("git", ["-C", project, "commit", "-q", "-am", "drop the ignore"]);
      const first = makeLane(project, (dir) => writeFileSync(join(dir, "b.txt"), "b\n"));
      const landed = ws.landWorkspace({ workspace: first, entry: { merge_ref: "dev" } });
      assert.equal(landed.ok, true, landed.message);
      assert.match(
        git(project, "status", "--porcelain", "--untracked-files=all"),
        /\.worktrees\//,
        "the integration tree is untracked here",
      );
      const second = makeLane(project, (dir) => writeFileSync(join(dir, "c.txt"), "c\n"), "TP-0002");
      const result = ws.landWorkspace({ workspace: second, entry: { merge_ref: "dev" } });
      assert.equal(result.ok, true, result.message);
      assert.equal(readFileSync(join(project, "c.txt"), "utf8"), "c\n", "the clean checkout came along");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("names both tips on a merge conflict, and leaves the integration tree clean", { skip: !gitAvailable }, () => {
    const { root, project } = makeRepo("meerkat-land-conflict-tips-");
    try {
      const lane = makeLane(project, (dir) => writeFileSync(join(dir, "a.txt"), "lane\n"));
      const laneSha = git(project, "rev-parse", "refs/heads/lane/TP-0001");
      writeFileSync(join(project, "a.txt"), "dev\n");
      execFileSync("git", ["-C", project, "commit", "-q", "-am", "dev side"]);
      const devSha = git(project, "rev-parse", "dev");

      const result = ws.integrateWorkspace({
        workspace: lane,
        entry: { merge_ref: "dev" },
      });
      assert.equal(result.ok, false);
      assert.equal(result.code, "WORKSPACE_MERGE_CONFLICT");
      assert.deepEqual(result.conflicts, ["a.txt"]);
      assert.equal(result.lane_tip, laneSha, "the delta review's base is the delivery commit");
      assert.equal(result.target_tip, devSha);
      assert.equal(
        git(project, "status", "--porcelain"),
        "",
        "the aborted merge left the checkout clean",
      );
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("finds the canonical lane branch after the registry lost the record", { skip: !gitAvailable }, () => {
    const { root, project } = makeRepo("meerkat-land-canonical-");
    const stateDir = mkdtempSync(join(tmpdir(), "meerkat-land-state-"));
    try {
      const lane = makeLane(project, (dir) => writeFileSync(join(dir, "b.txt"), "b\n"));
      const sha = git(project, "rev-parse", "refs/heads/lane/TP-0001");
      // No upsert: exactly the lost-record shape behind QT-0018.
      const resolved = ws.resolveLane({
        stateDir,
        identifier: "TP-0001",
        round: 1,
        project: "P",
        projectDir: project,
      });
      assert.ok(resolved, "the canonical branch is found");
      assert.equal(resolved.branch, "lane/TP-0001");
      assert.equal(resolved.project, "P");
      assert.equal(ws.laneTip({ projectDir: project, branch: resolved.branch }), sha);
      assert.equal(
        ws.resolveLane({
          stateDir,
          identifier: "TP-9999",
          round: 1,
          projectDir: project,
        }),
        null,
        "a missing branch is not invented",
      );
      void lane;
    } finally {
      rmSync(stateDir, { recursive: true, force: true });
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("judges a lane merged, unmerged or gone against the real git graph", { skip: !gitAvailable }, () => {
    const { root, project } = makeRepo("meerkat-lane-settled-");
    const stateDir = mkdtempSync(join(tmpdir(), "meerkat-lane-settled-state-"));
    try {
      const open = makeLane(project, (dir) => writeFileSync(join(dir, "b.txt"), "b\n"));
      assert.equal(
        ws.laneLandingState({
          stateDir,
          identifier: "TP-0001",
          round: 1,
          projectDir: project,
          projectEntry: { merge_ref: "dev" },
        }),
        "open",
        "the lane commit is not on dev yet",
      );

      ws.mergeWorkspace({ workspace: open });
      assert.equal(
        ws.laneLandingState({
          stateDir,
          identifier: "TP-0001",
          round: 1,
          projectDir: project,
          projectEntry: { merge_ref: "dev" },
        }),
        "landed",
        "the lane tip is an ancestor of dev after the merge",
      );

      const removed = ws.removeWorkspace({ workspace: open });
      assert.equal(removed.ok, true, removed.reason);
      assert.equal(
        ws.laneLandingState({
          stateDir,
          identifier: "TP-0001",
          round: 1,
          projectDir: project,
          projectEntry: { merge_ref: "dev" },
        }),
        "absent",
        "a deleted lane leaves nothing to merge",
      );
    } finally {
      rmSync(stateDir, { recursive: true, force: true });
      rmSync(root, { recursive: true, force: true });
    }
  });

  /**
   * A repository whose board project is one of its subdirectories — the shape
   * `docs/projects.md` allows (`local_path` is any absolute directory) and the
   * shape that has no `.git` of its own.
   */
  function makeSubdirRepo(prefix, sub = "sub") {
    const root = mkdtempSync(join(tmpdir(), prefix));
    const repo = join(root, "repo");
    const project = join(repo, sub);
    execFileSync("git", ["init", "-q", "-b", "dev", repo]);
    execFileSync("git", ["-C", repo, "config", "user.email", "test@example.com"]);
    execFileSync("git", ["-C", repo, "config", "user.name", "Test"]);
    // `.worktrees/` has no leading slash, so it ignores the lane directory at
    // any depth — including under the project's own subdirectory.
    writeFileSync(join(repo, ".gitignore"), ".worktrees/\n");
    mkdirSync(project, { recursive: true });
    writeFileSync(join(project, "a.txt"), "a\n");
    execFileSync("git", ["-C", repo, "add", "-A"]);
    execFileSync("git", ["-C", repo, "commit", "-q", "-m", "base"]);
    return { root, repo, project };
  }

  it("creates a lane for a project mapped to a repository subdirectory", { skip: !gitAvailable }, () => {
    const { root, project } = makeSubdirRepo("meerkat-subdir-create-");
    try {
      assert.equal(existsSync(join(project, ".git")), false, "the project directory has no .git of its own");
      const created = ws.createWorkspace({
        projectDir: project,
        entry: null,
        identifier: "TP-0100",
        round: 1,
        previousBranch: null,
      });
      assert.equal(created.ok, true, created.message);
      assert.equal(created.workspace.project_dir, project);
      assert.equal(created.workspace.path, join(project, ".worktrees", "TP-0100"));
      // A worktree is a checkout of the whole repository: the project's own
      // subtree is there, under the lane's root.
      assert.ok(
        existsSync(join(created.workspace.path, "sub", "a.txt")),
        "the lane is a checkout of the base",
      );
      assert.equal(
        git(created.workspace.path, "rev-parse", "--abbrev-ref", "HEAD"),
        "lane/TP-0100",
        "the lane branch is checked out in the new tree",
      );
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("lands a subdirectory project's lane through the integration worktree", { skip: !gitAvailable }, () => {
    const { root, repo, project } = makeSubdirRepo("meerkat-subdir-land-");
    try {
      const lane = makeLane(project, (dir) => writeFileSync(join(dir, "b.txt"), "b\n"));
      const landed = ws.landWorkspace({ workspace: lane, entry: { merge_ref: "dev" } });
      assert.equal(landed.ok, true, landed.message);
      assert.equal(landed.strategy, "integration");
      assert.equal(git(repo, "rev-parse", "--abbrev-ref", "HEAD"), "dev", "the human checkout stays on dev");
      assert.equal(git(repo, "rev-parse", "dev"), landed.sha, "dev advanced to the merge commit");
      assert.ok(existsSync(join(repo, "b.txt")), "the checkout was fast-forwarded past the landing");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("lands a subdirectory project's lane in the checkout strategy", { skip: !gitAvailable }, () => {
    const { root, repo, project } = makeSubdirRepo("meerkat-subdir-checkout-");
    try {
      const lane = makeLane(project, (dir) => writeFileSync(join(dir, "b.txt"), "b\n"));
      const landed = ws.landWorkspace({
        workspace: lane,
        entry: { merge_ref: "dev" },
        strategy: "checkout",
      });
      assert.equal(landed.ok, true, landed.message);
      assert.equal(landed.strategy, "checkout");
      assert.equal(git(repo, "branch", "--show-current"), "dev");
      assert.ok(existsSync(join(repo, "b.txt")), "the merge ran in the repository checkout");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  // --- the lane close-out: the five states the card names ---

  const closeoutProjects = (project) => [
    { dir: project, project: "P", entry: { merge_ref: "dev" } },
  ];
  /** Backdate a lane directory so it is past the orphan grace. */
  const ageLane = (path) => {
    const old = new Date(Date.now() - 2 * 3_600_000);
    utimesSync(path, old, old);
  };
  const closeout = ({ stateDir, project, tasks = [], absent = [], dirs = null, now = Date.now }) =>
    ws.sweepLaneArtifacts({
      stateDir,
      tasks,
      absentRefs: new Set(absent),
      projects: dirs ?? closeoutProjects(project),
      now,
    });

  it("removes a clean, merged orphan lane — directory, admin entry and branch", { skip: !gitAvailable }, () => {
    const { root, project } = makeRepo("meerkat-closeout-orphan-");
    const stateDir = mkdtempSync(join(tmpdir(), "meerkat-closeout-state-"));
    try {
      const lane = makeLane(project, (dir) => writeFileSync(join(dir, "b.txt"), "b\n"));
      ws.mergeWorkspace({ workspace: lane });
      ageLane(lane.path);
      const result = closeout({ stateDir, project, absent: ["TP-0001"] });
      assert.equal(result.removed.length, 1);
      assert.equal(existsSync(lane.path), false, "the directory is gone");
      assert.equal(git(project, "branch", "--list", lane.branch), "", "the branch is gone");
      assert.equal(
        existsSync(join(project, ".git", "worktrees", "TP-0001")),
        false,
        "the .git/worktrees entry is gone",
      );
    } finally {
      rmSync(stateDir, { recursive: true, force: true });
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("keeps a young orphan lane, a dirty lane and an unmerged lane", { skip: !gitAvailable }, () => {
    const { root, project } = makeRepo("meerkat-closeout-kept-");
    const stateDir = mkdtempSync(join(tmpdir(), "meerkat-closeout-state-"));
    try {
      const young = makeLane(project, (dir) => writeFileSync(join(dir, "b.txt"), "b\n"));
      ws.mergeWorkspace({ workspace: young });

      const dirty = makeLane(project, (dir) => writeFileSync(join(dir, "c.txt"), "c\n"), "TP-0002");
      ws.mergeWorkspace({ workspace: dirty });
      writeFileSync(join(dirty.path, "c.txt"), "edited\n");
      ageLane(dirty.path);

      const open = makeLane(project, (dir) => writeFileSync(join(dir, "d.txt"), "d\n"), "TP-0003");
      ageLane(open.path);

      const result = closeout({ stateDir, project, absent: ["TP-0001", "TP-0002", "TP-0003"] });
      assert.equal(result.removed.length, 0);
      const reasons = new Map(result.kept.map((entry) => [entry.identifier, entry.reason]));
      assert.match(reasons.get("TP-0001"), /orphan younger than/);
      assert.match(reasons.get("TP-0002"), /c\.txt|modified|uncommitted/);
      assert.match(reasons.get("TP-0003"), /not merged into dev/);
      for (const lane of [young, dirty, open]) {
        assert.ok(existsSync(lane.path), `${lane.identifier} stays`);
        assert.notEqual(git(project, "branch", "--list", lane.branch), "", `${lane.identifier}'s branch stays`);
      }
    } finally {
      rmSync(stateDir, { recursive: true, force: true });
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("prunes a registration whose directory is gone, then deletes the merged branch", { skip: !gitAvailable }, () => {
    const { root, project } = makeRepo("meerkat-closeout-prunable-");
    const stateDir = mkdtempSync(join(tmpdir(), "meerkat-closeout-state-"));
    try {
      const lane = makeLane(project, (dir) => writeFileSync(join(dir, "b.txt"), "b\n"));
      ws.mergeWorkspace({ workspace: lane });
      rmSync(lane.path, { recursive: true, force: true });
      assert.match(
        git(project, "worktree", "list", "--porcelain"),
        /prunable/,
        "git sees the half-cleaned registration",
      );

      const result = closeout({ stateDir, project, tasks: [{ identifier: "TP-0001", status: "done" }] });
      assert.equal(result.pruned.length, 1);
      assert.equal(result.repaired.length, 1);
      assert.equal(git(project, "branch", "--list", lane.branch), "", "the merged branch goes");
      assert.equal(existsSync(join(project, ".git", "worktrees", "TP-0001")), false);
    } finally {
      rmSync(stateDir, { recursive: true, force: true });
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("repairs a lane that lost its .git file: prune, remove the directory and the branch", { skip: !gitAvailable }, () => {
    const { root, project } = makeRepo("meerkat-closeout-no-gitfile-");
    const stateDir = mkdtempSync(join(tmpdir(), "meerkat-closeout-state-"));
    try {
      const lane = makeLane(project, (dir) => writeFileSync(join(dir, "b.txt"), "b\n"));
      ws.mergeWorkspace({ workspace: lane });
      rmSync(join(lane.path, ".git"));
      assert.match(git(project, "worktree", "list", "--porcelain"), /prunable/);

      const result = closeout({ stateDir, project, tasks: [{ identifier: "TP-0001", status: "done" }] });
      assert.equal(result.repaired.length, 1);
      assert.equal(existsSync(lane.path), false, "the dangling directory is gone");
      assert.equal(git(project, "branch", "--list", lane.branch), "", "the merged branch is gone");
    } finally {
      rmSync(stateDir, { recursive: true, force: true });
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("removes a dangling lane directory git no longer lists, and keeps an unmerged one", { skip: !gitAvailable }, () => {
    const { root, project } = makeRepo("meerkat-closeout-dangling-");
    const stateDir = mkdtempSync(join(tmpdir(), "meerkat-closeout-state-"));
    try {
      const merged = makeLane(project, (dir) => writeFileSync(join(dir, "b.txt"), "b\n"));
      ws.mergeWorkspace({ workspace: merged });
      rmSync(join(project, ".git", "worktrees", "TP-0001"), { recursive: true, force: true });
      assert.doesNotMatch(
        git(project, "worktree", "list", "--porcelain"),
        /worktrees\/TP-0001/,
        "git forgot the tree completely",
      );
      ageLane(merged.path);

      const open = makeLane(project, (dir) => writeFileSync(join(dir, "c.txt"), "c\n"), "TP-0002");
      rmSync(join(project, ".git", "worktrees", "TP-0002"), { recursive: true, force: true });
      ageLane(open.path);

      const result = closeout({ stateDir, project, absent: ["TP-0001", "TP-0002"] });
      assert.equal(result.repaired.length, 1);
      assert.equal(existsSync(merged.path), false, "the merged dangling directory is gone");
      assert.equal(git(project, "branch", "--list", merged.branch), "", "its merged branch is gone");
      assert.ok(existsSync(open.path), "an unmerged dangling directory is kept");
      assert.notEqual(git(project, "branch", "--list", open.branch), "", "its branch is kept");
      assert.match(
        result.kept.map((entry) => entry.reason).join("\n"),
        /not merged into dev/,
      );
    } finally {
      rmSync(stateDir, { recursive: true, force: true });
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("keeps a live card's and an unknown card's dangling lane", { skip: !gitAvailable }, () => {
    const { root, project } = makeRepo("meerkat-closeout-dangling-live-");
    const stateDir = mkdtempSync(join(tmpdir(), "meerkat-closeout-state-"));
    try {
      // A live card's lane that lost its `.git` link: git calls the registration prunable.
      const live = makeLane(project, (dir) => writeFileSync(join(dir, "b.txt"), "b\n"), "TP-0001");
      ws.mergeWorkspace({ workspace: live });
      rmSync(join(live.path, ".git"));
      // A lane whose card the board did not return — the read failed rather than
      // proving absence — remains unknown even when git forgot the tree.
      const unknown = makeLane(project, (dir) => writeFileSync(join(dir, "c.txt"), "c\n"), "TP-0002");
      ws.mergeWorkspace({ workspace: unknown });
      rmSync(join(project, ".git", "worktrees", "TP-0002"), { recursive: true, force: true });
      ws.upsertWorkspaceRecord(stateDir, { ...unknown, project: "P" });

      const result = closeout({
        stateDir,
        project,
        tasks: [{ identifier: "TP-0001", status: "in_review" }],
      });
      assert.equal(result.removed.length, 0);
      assert.equal(result.repaired.length, 0, "no dangling directory is removed");
      assert.ok(existsSync(live.path), "a live card's dangling lane stays");
      assert.notEqual(git(project, "branch", "--list", live.branch), "", "and its branch stays");
      assert.ok(existsSync(unknown.path), "an unknown card's dangling lane stays");
      assert.notEqual(git(project, "branch", "--list", unknown.branch), "", "and its branch stays");
      const reasons = result.kept.map((entry) => entry.reason).join("\n");
      assert.match(reasons, /a live card's lane/);
      assert.match(reasons, /the card is unknown/);
    } finally {
      rmSync(stateDir, { recursive: true, force: true });
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("keeps a dangling lane younger than the orphan grace", { skip: !gitAvailable }, () => {
    const { root, project } = makeRepo("meerkat-closeout-dangling-young-");
    const stateDir = mkdtempSync(join(tmpdir(), "meerkat-closeout-state-"));
    try {
      const lane = makeLane(project, (dir) => writeFileSync(join(dir, "b.txt"), "b\n"));
      ws.mergeWorkspace({ workspace: lane });
      rmSync(join(project, ".git", "worktrees", "TP-0001"), { recursive: true, force: true });

      const result = closeout({ stateDir, project, absent: ["TP-0001"] });
      assert.equal(result.removed.length, 0);
      assert.equal(result.repaired.length, 0, "a young dangling lane is not removed");
      assert.ok(existsSync(lane.path), "the directory stays");
      assert.notEqual(git(project, "branch", "--list", lane.branch), "", "its merged branch stays");
      assert.match(result.kept.map((entry) => entry.reason).join("\n"), /orphan younger than/);
    } finally {
      rmSync(stateDir, { recursive: true, force: true });
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("prunes a stale registration but keeps an unmerged lane's work", { skip: !gitAvailable }, () => {
    const { root, project } = makeRepo("meerkat-closeout-prunable-open-");
    const stateDir = mkdtempSync(join(tmpdir(), "meerkat-closeout-state-"));
    try {
      const lane = makeLane(project, (dir) => writeFileSync(join(dir, "b.txt"), "b\n"));
      rmSync(join(lane.path, ".git"));
      ageLane(lane.path);
      assert.match(git(project, "worktree", "list", "--porcelain"), /prunable/);

      const result = closeout({ stateDir, project, absent: ["TP-0001"] });
      assert.equal(result.pruned.length, 1, "the unusable registration is pruned");
      assert.match(result.kept.map((entry) => entry.reason).join("\n"), /not merged into dev/);
      assert.ok(existsSync(lane.path), "the unmerged work stays on disk");
      assert.notEqual(git(project, "branch", "--list", lane.branch), "", "and its branch stays");
    } finally {
      rmSync(stateDir, { recursive: true, force: true });
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("removes a done card's clean, merged lane in the same sweep — all three carriers", { skip: !gitAvailable }, () => {
    const { root, project } = makeRepo("meerkat-closeout-done-");
    const stateDir = mkdtempSync(join(tmpdir(), "meerkat-closeout-state-"));
    try {
      const lane = makeLane(project, (dir) => writeFileSync(join(dir, "b.txt"), "b\n"));
      ws.upsertWorkspaceRecord(stateDir, { ...lane, project: "P" });
      const landed = ws.landWorkspace({ workspace: lane, entry: { merge_ref: "dev" } });
      assert.equal(landed.ok, true, landed.message);

      const result = ws.sweepWorkspaces({
        stateDir,
        tasks: [{ identifier: "TP-0001", status: "done" }],
        entryFor: () => ({ merge_ref: "dev" }),
      });
      assert.equal(result.removed.length, 1);
      assert.equal(existsSync(lane.path), false, "the directory is gone");
      assert.equal(git(project, "branch", "--list", lane.branch), "", "the branch is gone");
      assert.equal(
        existsSync(join(project, ".git", "worktrees", "TP-0001")),
        false,
        "the .git/worktrees entry is gone",
      );
      assert.equal(ws.findWorkspace(stateDir, { identifier: "TP-0001" }), null, "the record is gone");

      // Idempotent: a second pass finds nothing left to do.
      const again = ws.sweepWorkspaces({
        stateDir,
        tasks: [{ identifier: "TP-0001", status: "done" }],
        entryFor: () => ({ merge_ref: "dev" }),
      });
      assert.equal(again.removed.length, 0);
      const lanes = ws.sweepLaneArtifacts({
        stateDir,
        tasks: [{ identifier: "TP-0001", status: "done" }],
        projects: closeoutProjects(project),
      });
      assert.equal(lanes.removed.length + lanes.repaired.length + lanes.pruned.length, 0);
    } finally {
      rmSync(stateDir, { recursive: true, force: true });
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("keeps a live card's unrecorded lane and a busy lane untouched", { skip: !gitAvailable }, () => {
    const { root, project } = makeRepo("meerkat-closeout-live-");
    const stateDir = mkdtempSync(join(tmpdir(), "meerkat-closeout-state-"));
    try {
      const live = makeLane(project, (dir) => writeFileSync(join(dir, "b.txt"), "b\n"));
      ws.mergeWorkspace({ workspace: live });
      ageLane(live.path);
      const busy = makeLane(project, (dir) => writeFileSync(join(dir, "c.txt"), "c\n"), "TP-0002");
      ws.mergeWorkspace({ workspace: busy });
      ageLane(busy.path);

      const result = ws.sweepLaneArtifacts({
        stateDir,
        tasks: [
          { identifier: "TP-0001", status: "in_review" },
          { identifier: "TP-0002", status: "in_progress" },
        ],
        absentRefs: new Set(),
        projects: closeoutProjects(project),
        isBusy: (path) => path === busy.path,
      });
      assert.equal(result.removed.length, 0);
      assert.ok(existsSync(live.path), "a live card's lane is working state");
      assert.ok(existsSync(busy.path), "a queued card's tree is never touched");
    } finally {
      rmSync(stateDir, { recursive: true, force: true });
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("removes an old lane shell — only the loop's process directory, no branch, no admin", { skip: !gitAvailable }, () => {
    const { root, project } = makeRepo("meerkat-closeout-shell-");
    const stateDir = mkdtempSync(join(tmpdir(), "meerkat-closeout-state-"));
    try {
      const shell = join(project, ".worktrees", "TP-0009-orphan");
      mkdirSync(join(shell, ".meerkat", "TP-0009"), { recursive: true });
      writeFileSync(join(shell, ".meerkat", "TP-0009", "card.md"), "# Card\n");
      ageLane(shell);
      const young = join(project, ".worktrees", "TP-0010-young");
      mkdirSync(join(young, ".meerkat"), { recursive: true });

      const result = closeout({ stateDir, project });
      assert.equal(result.repaired.length, 1);
      assert.equal(existsSync(shell), false, "the old shell is gone");
      assert.ok(existsSync(young), "a young shell keeps its grace");
      assert.match(result.kept.map((entry) => entry.reason).join("\n"), /orphan younger than/);
    } finally {
      rmSync(stateDir, { recursive: true, force: true });
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("deletes a terminal card's merged lane branch that outlived its worktree", { skip: !gitAvailable }, () => {
    const { root, project } = makeRepo("meerkat-closeout-branch-");
    const stateDir = mkdtempSync(join(tmpdir(), "meerkat-closeout-state-"));
    try {
      const lane = makeLane(project, (dir) => writeFileSync(join(dir, "b.txt"), "b\n"));
      ws.mergeWorkspace({ workspace: lane });
      execFileSync("git", ["-C", project, "worktree", "remove", lane.path]);
      assert.notEqual(git(project, "branch", "--list", lane.branch), "", "the branch outlived the tree");

      const result = closeout({
        stateDir,
        project,
        tasks: [{ identifier: "TP-0001", status: "done" }],
      });
      assert.equal(result.removed.length, 1);
      assert.equal(git(project, "branch", "--list", lane.branch), "", "the residue branch is gone");
    } finally {
      rmSync(stateDir, { recursive: true, force: true });
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe("removeDirectoryLink — Windows junction fallback", () => {
  it("falls back to rmdirSync when unlinkSync fails on a Windows directory junction", () => {
    const calls = [];
    const removed = ws.removeDirectoryLink("C:\\repo\\web\\node_modules", {
      unlinkSync: (p) => {
        calls.push(["unlink", p]);
        const err = new Error("EPERM");
        err.code = "EPERM";
        throw err;
      },
      rmdirSync: (p) => {
        calls.push(["rmdir", p]);
      },
      rmSync: () => {
        calls.push(["rm"]);
      },
    });
    assert.equal(removed, true);
    assert.deepEqual(calls, [
      ["unlink", "C:\\repo\\web\\node_modules"],
      ["rmdir", "C:\\repo\\web\\node_modules"],
    ]);
  });

  it("falls back to rmSync when both unlinkSync and rmdirSync fail, and returns false if all fail", () => {
    const calls = [];
    const ok = ws.removeDirectoryLink("link", {
      unlinkSync: () => {
        calls.push("unlink");
        throw new Error("EPERM");
      },
      rmdirSync: () => {
        calls.push("rmdir");
        throw new Error("EINVAL");
      },
      rmSync: () => {
        calls.push("rm");
      },
    });
    assert.equal(ok, true);
    assert.deepEqual(calls, ["unlink", "rmdir", "rm"]);

    const failed = ws.removeDirectoryLink("link", {
      unlinkSync: () => { throw new Error("fail"); },
      rmdirSync: () => { throw new Error("fail"); },
      rmSync: () => { throw new Error("fail"); },
    });
    assert.equal(failed, false);
  });
});
