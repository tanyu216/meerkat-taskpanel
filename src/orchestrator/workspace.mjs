/**
 * The loop's per-card workspace: a git worktree on its own lane branch.
 *
 * A worker used to run in the project's shared checkout. Two cards could then
 * edit the same tree, and an unrelated `git stash` could take a delivery away
 * before its review read it. A card now gets a worktree created from the
 * project's current branch (or the project's declared `base_ref`), the worker
 * runs there, and acceptance lands the lane branch on the project's integration
 * branch before the card reaches `done`.
 *
 * **Landing has two strategies** (`MEERKAT_TASKPANEL_LANDING`, `--landing`;
 * default `integration`):
 *
 *   * `integration` — the lane is merged in the project's own
 *     `.worktrees/.integration` worktree (detached, one per project, reused),
 *     then the integration branch (`merge_ref`, else the checkout's current
 *     branch) is advanced to that merge commit. The human's checkout is never
 *     merged into, so an uncommitted change cannot block the *merge* and never
 *     leaves a conflict there. Publishing writes the checkout only when it
 *     holds the integration branch **and the write touches none of the human's
 *     work** (`git merge --ff-only`): a tracked change or an untracked file
 *     the incoming delta writes defers as `TARGET_BUSY` (an environmental
 *     retry) and writes nothing. Any dirty path outside that delta — tracked
 *     or untracked — is left in place. When the checkout holds another branch
 *     the ref is moved with an old-value-checked `update-ref` and no checkout
 *     is written. A branch checked out in a *third* worktree is left alone
 *     (`WORKSPACE_TARGET_IN_USE`).
 *   * `checkout` — the old behaviour, kept for a project that wants it: merge
 *     directly in the project checkout, refusing a tracked change or an
 *     untracked file the incoming diff would overwrite (`WORKSPACE_TARGET_DIRTY`).
 *
 * Both strategies ask the same question of the same predicate
 * (`landingBlockers`): a dirty path — tracked or untracked — blocks only where
 * the incoming diff would write it. A tracked change outside the delta is the
 * human's in-flight work the merge does not touch; git's own "local changes
 * would be overwritten" / "untracked working tree file would be overwritten"
 * refusal is the last safety net.
 *
 * Every landing failure is a coded result with its own retry semantics: a merge
 * conflict is rework (the lane must merge the integration branch), while
 * `TARGET_BUSY` / `TARGET_IN_USE` / `TARGET_UNREADABLE` are environmental and
 * retried on the next tick — the merge is idempotent, so a retry recomputes the
 * same commit.
 *
 * The decisions are pure; every git call goes through an injected `run`, so the
 * unit tests never shell out. The default runner is `spawnSync` and is used by
 * the loop and by the one integration leg.
 *
 * Naming matches the repository's own convention (CLAUDE.md): directory
 * `.worktrees/<ref>[-r<round>][-<slug>]`, branch `lane/<ref>[-r<round>][-<slug>]`.
 * `taskDirName` sanitizes the identifier, so a card id cannot escape the
 * directory; `laneSlug` derives the readable segment from the card title and
 * yields nothing when the title has no ASCII word, leaving the older
 * `<ref>[-r<round>]` name.
 *
 * Failure is always a coded result, never a throw: a card whose workspace
 * cannot be created is deferred by the caller, never moved into the shared
 * tree.
 */

import { spawnSync } from "node:child_process";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readlinkSync,
  readdirSync,
  realpathSync,
  rmSync,
  rmdirSync,
  statSync,
  unlinkSync,
} from "node:fs";
import { dirname, join, resolve } from "node:path";

import {
  STATUS_AWAITING,
  STATUS_BACKLOG,
  STATUS_BLOCKED,
  STATUS_CANCELED,
  STATUS_DONE,
  STATUS_IN_PROGRESS,
  STATUS_IN_REVIEW,
  STATUS_TODO,
} from "../foundation/constants.mjs";

import { MEERKAT_PROCESS_DIR, taskDirName } from "../foundation/card-brief.mjs";
import { normalizePathForCompare, pathsEqual, renameSyncWithRetry } from "../foundation/fs-atomic.mjs";
import { probeGitRef, probeLocalBranch, readCurrentBranch } from "../foundation/git-ref.mjs";
import { QUEUE_FILES } from "../foundation/loop-state.mjs";
import { TERMINAL_STATUSES } from "../foundation/sla-patrol.mjs";
import { isLoopBranch, isMerged, isUnder, parseWorktreeList } from "../foundation/worktree.mjs";
import { readJsonFile, writeJsonFile } from "./queue.mjs";

/** Workspace failures are orchestrator-local; they never cross the board API. */
export const WORKSPACE_CODES = Object.freeze({
  NOT_GIT: "WORKSPACE_NOT_GIT",
  BASE_UNRESOLVED: "WORKSPACE_BASE_UNRESOLVED",
  DETACHED_HEAD: "WORKSPACE_DETACHED_HEAD",
  CREATE_FAILED: "WORKSPACE_CREATE_FAILED",
  TARGET_DIRTY: "WORKSPACE_TARGET_DIRTY",
  TARGET_UNREADABLE: "WORKSPACE_TARGET_UNREADABLE",
  MERGE_CONFLICT: "WORKSPACE_MERGE_CONFLICT",
  MERGE_TARGET_MISMATCH: "WORKSPACE_MERGE_TARGET_MISMATCH",
  TARGET_UNRESOLVED: "WORKSPACE_TARGET_UNRESOLVED",
  TARGET_BUSY: "WORKSPACE_TARGET_BUSY",
  TARGET_IN_USE: "WORKSPACE_TARGET_IN_USE",
  LANDING_STRATEGY: "WORKSPACE_LANDING_STRATEGY",
  REVIEW_TARGET_MISSING: "WORKSPACE_REVIEW_TARGET_MISSING",
  RESOLUTION_TARGET_MISSING: "WORKSPACE_RESOLUTION_TARGET_MISSING",
});

/** The two landing strategies. `integration` is the default (see the module doc). */
export const LANDING_STRATEGIES = Object.freeze(["integration", "checkout"]);

/**
 * The directory name of the project-dedicated integration worktree.
 *
 * A leading dot keeps it outside the session-worktree slug namespace
 * (`foundation/worktree.mjs` requires an alphanumeric first character), so the
 * loop's landing tree can never collide with a human's `.worktrees/<slug>`.
 */
export const INTEGRATION_WORKTREE_NAME = ".integration";

/** The registry's file name, beside the queue's own state files. */
export const WORKSPACES_FILE = QUEUE_FILES.workspaces;

const DEFAULT_RUN_OPTIONS = Object.freeze({ encoding: "utf8", timeout: 10_000 });

/**
 * Run one command and return `{status, stdout, stderr}`, or `null` when the
 * command could not be started. A non-zero exit is a result, not a `null`.
 *
 * @param {string} cmd @param {string[]} argv @param {object} [options]
 */
export function runGit(cmd, argv, options = DEFAULT_RUN_OPTIONS) {
  try {
    const result = spawnSync(cmd, argv, options);
    if (result.error !== undefined && result.error !== null) return null;
    return {
      status: result.status ?? 1,
      stdout: result.stdout ?? "",
      stderr: result.stderr ?? "",
    };
  } catch {
    return null;
  }
}

/**
 * `.git` exists (a directory, or the `.git` file of a linked worktree).
 *
 * This is the "is this directory a worktree root" question — the one a lane
 * record's own tree and the sweep ask. Whether a **project** directory can host
 * a lane is a different question; see `isWorkTreeDirectory`.
 */
export function isGitCheckout(dir, { exists = existsSync } = {}) {
  return exists(join(String(dir), ".git"));
}

/**
 * Whether `dir` sits inside a git work tree — at the checkout root or in any
 * directory beneath it.
 *
 * A project's `local_path` may name a **subdirectory** of its repository
 * (`docs/projects.md` allows any absolute directory). Such a directory has no
 * `.git` of its own, while `git worktree add` resolves against the repository it
 * belongs to, so it can host a lane exactly like a checkout root.
 *
 * Git answering "no", failing to start, or exiting non-zero are all `false`:
 * every one of them takes the caller's existing shared-tree fallback.
 *
 * @param {string} dir @param {{run?: Function}} [options]
 */
export function isInsideGitWorkTree(dir, { run = runGit } = {}) {
  const probe = run("git", ["-C", String(dir), "rev-parse", "--is-inside-work-tree"]);
  return probe !== null && probe.status === 0 && String(probe.stdout ?? "").trim() === "true";
}

/**
 * The admission question: can a lane be created from this project directory?
 *
 * A checkout root answers without shelling out — the common, repo-root case,
 * and the one the unit tests drive through an injected `exists`. Only a
 * directory that is *inside* a work tree costs a git probe.
 *
 * @param {string} dir @param {{exists?: Function, run?: Function}} [options]
 */
export function isWorkTreeDirectory(dir, { exists = existsSync, run = runGit } = {}) {
  return isGitCheckout(dir, { exists }) || isInsideGitWorkTree(dir, { run });
}

/**
 * A record whose tree is still this project's checkout.
 *
 * The path is the loop's own slot, but it can outlive its registration (a
 * removed worktree leaves a bare directory behind). A directory without `.git`
 * is not a usable target; a record from another project is not this card's.
 */
export function isUsableWorkspaceRecord(record, { exists = existsSync, projectDir = null } = {}) {
  if (record === null || typeof record !== "object") return false;
  const path = String(record.path ?? "");
  if (path === "") return false;
  const wanted = String(projectDir ?? "");
  const recorded = String(record.project_dir ?? "");
  if (wanted !== "" && recorded !== "" && wanted !== recorded) return false;
  return isGitCheckout(path, { exists });
}

/**
 * A record whose tree is gone *and* whose branch is absent.
 *
 * Both halves are required: a surviving branch still holds the rejected work a
 * rework starts from, and a probe that could not run (git missing, not a repo)
 * is not evidence of absence. Dropping on either would destroy recoverable state.
 */
export function isStaleWorkspaceRecord(record, { exists = existsSync, run = runGit } = {}) {
  if (record === null || typeof record !== "object") return false;
  const projectDir = String(record.project_dir ?? "");
  const path = String(record.path ?? "");
  const branch = String(record.branch ?? "");
  if (projectDir === "" || path === "" || branch === "") return false;
  if (!isGitCheckout(projectDir, { exists })) return false;
  if (isUsableWorkspaceRecord(record, { exists })) return false;
  const probe = probeRef({ projectDir, ref: branch, run });
  return probe.ok === true && probe.exists === false;
}

/**
 * The readable segment's cap: a title contributes at most this many characters,
 * so a long title cannot push a lane past a filesystem name limit.
 */
const LANE_SLUG_MAX = 40;

/**
 * A card title as one ref-safe segment.
 *
 * Lower-case ASCII words joined by `-`; every other run of characters is a
 * separator. A title with no ASCII word (CJK, symbols) yields `""` — the caller
 * then keeps the identifier-only name rather than inventing a marker. The cap
 * is a hard cut, then any dangling separator is trimmed.
 *
 * @param {unknown} title
 * @returns {string}
 */
export function laneSlug(title) {
  const words = String(title ?? "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
  if (words === "") return "";
  return words.slice(0, LANE_SLUG_MAX).replace(/-+$/g, "");
}

/**
 * `TP-0001` round 1 → `TP-0001`; round 2 → `TP-0001-r2`; a titled card adds
 * `-<slug>` after the round (`TP-0001-r2-fix-the-rail`).
 */
export function worktreeName(identifier, round, title = null) {
  const slug = laneSlug(title);
  const n = Number(round);
  const roundPart = Number.isInteger(n) && n > 1 ? `-r${n}` : "";
  const slugPart = slug === "" ? "" : `-${slug}`;
  return `${taskDirName(identifier)}${roundPart}${slugPart}`;
}

/** The same name behind the loop's branch namespace: `lane/<name>`. */
export function laneBranch(identifier, round, title = null) {
  return `lane/${worktreeName(identifier, round, title)}`;
}

/** `<project>/.worktrees/<name>`, naming the directory exactly as the branch. */
export function workspacePath(projectDir, identifier, round, title = null) {
  return join(String(projectDir), ".worktrees", worktreeName(identifier, round, title));
}

/**
 * The project directory's current branch. A detached HEAD is refused: merging a
 * lane into a detached checkout would leave the work unreachable.
 *
 * @param {{projectDir: string, run?: Function}} input
 */
export function currentBranch({ projectDir, run = runGit }) {
  const result = readCurrentBranch({ projectDir, run });
  if (result.ok === true) return result;
  if (result.reason === "detached") {
    return {
      ok: false,
      code: WORKSPACE_CODES.DETACHED_HEAD,
      message: `${projectDir} is on a detached HEAD; check out a branch first`,
    };
  }
  return {
    ok: false,
    code: WORKSPACE_CODES.BASE_UNRESOLVED,
    message: `cannot read the current branch of ${projectDir}`,
  };
}

/**
 * Probe a candidate base ref.
 *
 * The exit code is load-bearing: `rev-parse --verify --quiet` exits 1 for an
 * absent ref, but 128 when git could not answer at all (not a repository, a
 * broken checkout). An absent ref may fall back; an unprobeable one must not be
 * treated as absent — that would let a transient git failure delete a live
 * workspace record.
 *
 * @param {{projectDir: string, ref: string, run?: Function}} input
 * @returns {{ok: true, exists: boolean} | {ok: false, code: string, message: string}}
 */
export function probeRef({ projectDir, ref, run = runGit }) {
  const value = typeof ref === "string" ? ref.trim() : "";
  const probe = probeGitRef({ projectDir, ref: value, run });
  if (probe.ok === true) return probe;
  if (probe.reason === "empty") {
    return {
      ok: false,
      code: WORKSPACE_CODES.BASE_UNRESOLVED,
      message: "the base ref is empty",
    };
  }
  if (probe.reason === "unavailable") {
    return {
      ok: false,
      code: WORKSPACE_CODES.BASE_UNRESOLVED,
      message: `git did not start while probing ${value}`,
    };
  }
  return {
    ok: false,
    code: WORKSPACE_CODES.BASE_UNRESOLVED,
    message: `git could not resolve ${value}: ${probe.stderr ?? ""}`,
  };
}

/**
 * The commit a new round starts from.
 *
 * Precedence, in this order:
 *   1. the project's own rule (`projects.json` entry `base_ref`);
 *   2. the previous round's lane branch (a rework keeps the rejected work);
 *   3. the project directory's current branch.
 *
 * A recorded ref is a hint, not a promise: a previous lane branch whose work was
 * merged and then deleted falls back to the current branch instead of failing
 * every pass on `invalid reference`. A declared `base_ref` is configuration and
 * does not fall back — a missing one is a coded error the operator must fix.
 *
 * The ref is not hard-coded: a project that lands on `main`, or on a release
 * branch, gets what it asked for.
 *
 * @param {{projectDir: string, entry: object|null, previousBranch?: string|null, run?: Function}} input
 */
export function resolveBaseRef({ projectDir, entry, previousBranch = null, run = runGit }) {
  const declared = entry !== null && entry !== undefined ? entry.base_ref : null;
  if (typeof declared === "string" && declared.trim() !== "") {
    const ref = declared.trim();
    const probe = probeRef({ projectDir, ref, run });
    if (probe.ok !== true || probe.exists !== true) {
      return {
        ok: false,
        code: WORKSPACE_CODES.BASE_UNRESOLVED,
        message: `the project declares base_ref '${ref}', but ${projectDir} has no such commit`,
      };
    }
    return { ok: true, ref, source: "project" };
  }
  if (typeof previousBranch === "string" && previousBranch.trim() !== "") {
    const ref = previousBranch.trim();
    const probe = probeRef({ projectDir, ref, run });
    if (probe.ok === true && probe.exists === true) {
      return { ok: true, ref, source: "previous" };
    }
    const current = currentBranch({ projectDir, run });
    if (!current.ok) return current;
    return { ok: true, ref: current.ref, source: "current", skipped_previous: ref };
  }
  const current = currentBranch({ projectDir, run });
  if (!current.ok) return current;
  return { ok: true, ref: current.ref, source: "current" };
}

/**
 * Register a worktree on a lane branch that already exists.
 *
 * Two callers share this: a repair round whose recorded directory is gone but
 * whose branch survived, and the failed-`-b` recovery in `createWorkspace`. A
 * stale registration left by a directory removed outside git makes git read the
 * branch as still checked out, so it is pruned first.
 *
 * A branch genuinely held by **another** worktree is refused by git itself and
 * becomes a coded `CREATE_FAILED`; there is no fallback to the shared tree.
 *
 * @param {{
 *   projectDir: string, path: string, branch: string, identifier: string,
 *   project: string|null, round: number, run: Function,
 * }} input
 * @returns {{ok: true, workspace: object} | {ok: false, code: string, message: string}}
 */
function attachExistingBranch({ projectDir, path, branch, identifier, project, round, run }) {
  run("git", ["-C", String(projectDir), "worktree", "prune"]);
  const attached = run("git", ["-C", String(projectDir), "worktree", "add", path, branch]);
  if (attached === null || attached.status !== 0) {
    return {
      ok: false,
      code: WORKSPACE_CODES.CREATE_FAILED,
      message: `git worktree add failed for ${identifier}: ${String(attached?.stderr ?? "git did not start").trim()}`,
    };
  }
  return {
    ok: true,
    workspace: {
      identifier,
      project: typeof project === "string" && project !== "" ? project : null,
      round,
      path,
      branch,
      base_ref: branch,
      project_dir: String(projectDir),
      created_by_loop: true,
      reused_branch: true,
      created_at: new Date().toISOString(),
    },
  };
}

/**
 * Whether the loop's lane slot already holds a worktree this project can use.
 *
 * `.git` merely existing is not evidence (TP-0493): a kill can leave
 * `.worktrees/<name>` and its `.git` file behind after `.git/worktrees/<id>` is
 * gone, so git neither lists nor resolves the directory — and every later
 * `worktree add` refuses the path as "already exists". Git must both list the
 * path and resolve it as this project's own work tree; anything else in the
 * slot is not usable and is moved aside.
 *
 * @param {{path: string, projectDir: string, exists: Function, run: Function}} input
 */
function isUsableLaneSlot({ path, projectDir, exists, run }) {
  if (!isGitCheckout(path, { exists })) return false;
  if (!isOwnWorktree({ path, projectDir, run })) return false;
  const listed = run("git", ["-C", String(projectDir), "worktree", "list", "--porcelain"]);
  if (listed === null || listed.status !== 0) return false;
  const wanted = canonicalPath(path);
  return parseWorktreeList(String(listed.stdout ?? "")).some(
    (row) => canonicalPath(row.path) === wanted,
  );
}

/**
 * Create the card's worktree and lane branch.
 *
 * A repair round passes `reuseExistingBranch`: the current round's lane branch
 * may have outlived its directory, and re-attaching it keeps unmerged work the
 * card still owns. The base is not resolved on that path — there is nothing to
 * base from. If the branch is gone too, the call falls through to a fresh
 * create from the resolved base.
 *
 * A fresh create is idempotent against the one half-state the runner's timeout
 * can leave: `git worktree add -b` killed after git created the branch but
 * before the worktree was registered (TP-0493). The `-b` attempt then fails on
 * "already exists" on every pass, so a refused create whose branch **does**
 * exist re-attaches that branch instead.
 *
 * An unusable directory can occupy the slot: a removed worktree leaves its
 * `.meerkat` behind, and a kill can leave the lane directory with a dangling
 * `.git` after its registration is gone (TP-0493). Neither is a worktree git
 * can use, so neither is deleted; it is moved aside instead of failing every
 * pass on "already exists".
 *
 * @param {{
 *   projectDir: string,
 *   entry: object|null,
 *   identifier: string,
 *   round?: number,
 *   title?: string|null,
 *   previousBranch?: string|null,
 *   reuseExistingBranch?: boolean,
 *   project?: string|null,
 *   run?: Function,
 *   mkdir?: Function,
 *   exists?: Function,
 *   rename?: Function,
 *   now?: Function,
 *   log?: (line: string) => void,
 * }} input
 * @returns {{ok: true, workspace: object} | {ok: false, code: string, message: string}}
 */
export function createWorkspace(input) {
  const {
    projectDir,
    entry,
    project = null,
    identifier,
    round = 1,
    title = null,
    previousBranch = null,
    reuseExistingBranch = false,
    run = runGit,
    mkdir = mkdirSync,
    exists = existsSync,
    rename = renameSyncWithRetry,
    now = Date.now,
    log = () => {},
  } = input;

  if (!isWorkTreeDirectory(projectDir, { exists, run })) {
    return {
      ok: false,
      code: WORKSPACE_CODES.NOT_GIT,
      message: `${projectDir} is not inside a git work tree; there is nothing to branch from`,
    };
  }

  const path = workspacePath(projectDir, identifier, round, title);
  const branch = laneBranch(identifier, round, title);
  try {
    mkdir(join(String(projectDir), ".worktrees"), { recursive: true });
  } catch (err) {
    return {
      ok: false,
      code: WORKSPACE_CODES.CREATE_FAILED,
      message: `cannot create ${join(String(projectDir), ".worktrees")}: ${err.message}`,
    };
  }

  if (exists(path) && !isUsableLaneSlot({ path, projectDir, exists, run })) {
    const orphan = `${path}.orphan-${now()}`;
    try {
      rename(path, orphan);
      log(`workspace: moved ${path} aside to ${orphan}`);
    } catch (err) {
      return {
        ok: false,
        code: WORKSPACE_CODES.CREATE_FAILED,
        message: `cannot move ${path} aside: ${err.message}`,
      };
    }
  }

  if (reuseExistingBranch) {
    const probe = probeRef({ projectDir, ref: branch, run });
    if (probe.ok === true && probe.exists === true) {
      return attachExistingBranch({ projectDir, path, branch, identifier, project, round, run });
    }
  }

  const base = resolveBaseRef({ projectDir, entry, previousBranch, run });
  if (!base.ok) return base;
  if (typeof base.skipped_previous === "string") {
    log(
      `workspace: ${identifier} previous base ${base.skipped_previous} is gone; basing on ${base.ref}`,
    );
  }

  const result = run("git", ["-C", String(projectDir), "worktree", "add", "-b", branch, path, base.ref]);
  if (result === null || result.status !== 0) {
    // The branch is this card's own slot. If it already exists the refusal is
    // the half-state of a killed `-b` add (or a lane whose record was lost):
    // re-attach it rather than fail every pass on "already exists". A branch
    // held by another worktree, and a ref this git cannot probe, keep the
    // original coded failure.
    const probe = probeRef({ projectDir, ref: branch, run });
    if (probe.ok === true && probe.exists === true) {
      return attachExistingBranch({ projectDir, path, branch, identifier, project, round, run });
    }
    return {
      ok: false,
      code: WORKSPACE_CODES.CREATE_FAILED,
      message: `git worktree add failed for ${identifier}: ${String(result?.stderr ?? "git did not start").trim()}`,
    };
  }
  return {
    ok: true,
    workspace: {
      identifier,
      // The board project, so landing can re-read its rules (`merge_ref`).
      project: typeof project === "string" && project !== "" ? project : null,
      round,
      path,
      branch,
      base_ref: base.ref,
      project_dir: String(projectDir),
      created_by_loop: true,
      created_at: new Date().toISOString(),
    },
  };
}

/** Delete a directory tree; best effort — a missing one is not a failure. */
function removeDirSync(dir) {
  try {
    rmSync(dir, { recursive: true, force: true });
  } catch {
    // The removal below reports whatever git says; this is only the loop's
    // own scratch directory.
  }
}

/**
 * The build-artifact links a host-side web build leaves in a lane.
 *
 * `web/`'s dependencies are installed once, in the project checkout; a lane
 * that ran the host build linked them into its own tree. The list is one known
 * path on purpose — see `clearBuildArtifactLinks`.
 */
const BUILD_ARTIFACT_LINKS = Object.freeze([join("web", "node_modules")]);

/**
 * Whether two absolute paths name the same file, resolving symlinks when the
 * filesystem can answer.
 *
 * @param {string} fromLink
 * @param {string} expected
 * @returns {boolean}
 */
function samePath(fromLink, expected) {
  const wanted = resolve(expected);
  if (pathsEqual(fromLink, wanted)) return true;
  try {
    return pathsEqual(realpathSync(fromLink), realpathSync(wanted));
  } catch {
    return false;
  }
}

/**
 * Remove a symlink or Windows directory junction without recursing into its target.
 *
 * On POSIX, `unlinkSync` removes directory symlinks directly. On Windows, a
 * directory junction (`mklink /J` / `symlinkSync(..., "junction")`) can reject
 * `unlinkSync` with `EPERM`, while `rmdirSync` removes the reparse point cleanly.
 *
 * @param {string} linkPath
 * @param {{unlinkSync?: Function, rmdirSync?: Function, rmSync?: Function}} [deps]
 * @returns {boolean}
 */
export function removeDirectoryLink(linkPath, deps = {}) {
  const unlink = typeof deps.unlinkSync === "function" ? deps.unlinkSync : unlinkSync;
  const rmdir = typeof deps.rmdirSync === "function" ? deps.rmdirSync : rmdirSync;
  const rm = typeof deps.rmSync === "function" ? deps.rmSync : rmSync;
  try {
    unlink(linkPath);
    return true;
  } catch {
    try {
      rmdir(linkPath);
      return true;
    } catch {
      try {
        rm(linkPath, { force: true });
        return true;
      } catch {
        return false;
      }
    }
  }
}

/**
 * Remove the build-artifact symlinks a host-side web build leaves in a lane.
 *
 * A lane is a worktree of the project checkout, and `web/node_modules` lives in
 * that checkout; a lane that ran the host build linked it in
 * (`web/node_modules -> <project checkout>/web/node_modules`). Git's
 * `.gitignore` rule is `node_modules/` — a trailing slash matches a directory,
 * not a symlink — so git reads the link as untracked and `git worktree remove`
 * refuses. That refusal is the only reason a merged lane can be kept forever.
 *
 * The boundary is deliberately narrow. Only the known build-artifact link is
 * considered, only when it is a real symlink, only when its `web/` parent is a
 * real directory, and only when the target resolves to this project checkout's
 * own artifact. Everything else is left alone: this is not a "clean untracked
 * files" switch, and a removal that still cannot run is never forced.
 *
 * @param {{path: string, projectDir: string}} input
 * @returns {string[]} the cleared links, relative to the lane
 */
function clearBuildArtifactLinks({ path, projectDir }) {
  const cleared = [];
  // An empty side would make join() relative and could reach the process's own
  // tree; a missing path is git's business below.
  if (path === "" || projectDir === "") return cleared;
  for (const relative of BUILD_ARTIFACT_LINKS) {
    const linkPath = join(path, relative);
    let stats;
    try {
      stats = lstatSync(linkPath);
    } catch {
      continue; // absent: nothing to clear
    }
    if (!stats.isSymbolicLink()) continue;
    let parent;
    let target;
    try {
      parent = lstatSync(dirname(linkPath));
      target = resolve(dirname(linkPath), readlinkSync(linkPath));
    } catch {
      continue;
    }
    // lstat does not follow: a symlinked `web/` is not a lane's own directory.
    if (!parent.isDirectory()) continue;
    if (!samePath(target, join(projectDir, relative))) continue;
    if (removeDirectoryLink(linkPath)) {
      cleared.push(relative);
    }
  }
  return cleared;
}

/**
 * The refusal reason, with every blocking path appended.
 *
 * Git's own message is generic ("contains modified or untracked files"); the
 * owner needs the paths, so the lane's own `status --porcelain` is read and each
 * entry is named. A git that cannot answer leaves the original reason intact.
 *
 * @param {{path: string, removed: object|null, run: Function}} input
 * @returns {string}
 */
function removalReason({ path, removed, run }) {
  const reason = String(removed?.stderr ?? "git worktree remove did not start").trim();
  if (path === "" || removed === null) return reason;
  const status = run("git", ["-C", path, "status", "--porcelain"]);
  if (status === null || status.status !== 0) return reason;
  const blockers = String(status.stdout ?? "")
    .split("\n")
    .map((line) => line.replace(/\s+$/, ""))
    .filter((line) => line !== "");
  if (blockers.length === 0) return reason;
  return `${reason}; blocking paths: ${blockers.map((line) => JSON.stringify(line)).join(", ")}`;
}

/**
 * Remove the worktree, then its branch. The order is load-bearing: git refuses
 * to delete a branch that is still checked out in a worktree.
 *
 * The narrow build-artifact link is cleared first (see
 * `clearBuildArtifactLinks`). The loop's own process directory inside the tree
 * is cleared on a retry so a card brief cannot make every cleanup fail; any
 * *other* dirt is left in place and its branch is kept — the owner may still
 * need the changes, and a removal that cannot run is never forced.
 *
 * `into` is the integration ref the caller already verified the branch is on.
 * `git branch -d` judges "merged" against the checkout's HEAD, which under the
 * integration strategy need not be the branch's landing target; when `-d`
 * refuses and `into` proves the branch is an ancestor, `-D` completes the
 * removal instead of leaving a merged branch behind. Without `into` the safer
 * `-d` answer stands.
 *
 * @param {{workspace: object, run?: Function, removeDir?: Function, into?: string|null}} input
 * @returns {{ok: boolean, worktreeRemoved: boolean, branchRemoved: boolean, cleared: string[], reason: string|null}}
 */
export function removeWorkspace({ workspace, run = runGit, removeDir = removeDirSync, into = null }) {
  const projectDir = String(workspace.project_dir ?? "");
  const path = String(workspace.path ?? "");
  const branch = String(workspace.branch ?? "");
  const cleared = clearBuildArtifactLinks({ path, projectDir });

  let removed = run("git", ["-C", projectDir, "worktree", "remove", path]);
  if ((removed === null || removed.status !== 0) && path !== "") {
    // The loop writes the card brief into `<worktree>/.meerkat/<ref>/`, and git
    // refuses to remove a worktree that holds untracked files. Clear the loop's
    // own process directory and retry once — a dirty tree that survives the
    // retry is still left for its owner.
    removeDir(join(path, MEERKAT_PROCESS_DIR));
    removed = run("git", ["-C", projectDir, "worktree", "remove", path]);
  }
  if (removed === null || removed.status !== 0) {
    return {
      ok: false,
      worktreeRemoved: false,
      branchRemoved: false,
      cleared,
      reason: removalReason({ path, removed, run }),
    };
  }

  let deleted = run("git", ["-C", projectDir, "branch", "-d", branch]);
  if ((deleted === null || deleted.status !== 0) && into !== null && branch !== "") {
    // `-d` compares against HEAD, not the branch's landing target. Only the
    // caller's explicit ancestor proof unlocks `-D`; an unmerged branch keeps
    // the refusal and stays for its owner.
    const ancestor = isMerged({ root: projectDir, branch, into, run });
    if (ancestor.ok === true && ancestor.merged === true) {
      deleted = run("git", ["-C", projectDir, "branch", "-D", branch]);
    }
  }
  if (deleted === null || deleted.status !== 0) {
    return {
      ok: false,
      worktreeRemoved: true,
      branchRemoved: false,
      cleared,
      // `-d` refuses an unmerged branch on purpose; the lane stays for a human.
      reason: String(deleted?.stderr ?? "git branch -d did not start").trim(),
    };
  }
  return { ok: true, worktreeRemoved: true, branchRemoved: true, cleared, reason: null };
}

/** The one tracked-status read; `-z` is what makes its paths parseable. */
const TRACKED_STATUS_ARGS = Object.freeze([
  "status",
  "--porcelain=v1",
  "-z",
  "--untracked-files=no",
]);

/** Is this path inside the loop's own `.worktrees/` root? */
function isWorktreesPath(path) {
  return path === ".worktrees" || path.startsWith(".worktrees/");
}

/** Is this a path form `-z` never emits — quoted, empty or line-separated? */
function quotedPath(value) {
  return value === "" || value.includes("\n") || value.startsWith('"');
}

/**
 * The tracked changes a `git status --porcelain=v1 -z --untracked-files=no`
 * read names: one entry per record, `{ line, paths }`.
 *
 * `-z` is what makes the read safe to compare with a diff: names arrive
 * verbatim — a space, a quote or a non-ASCII byte is itself — and a rename or a
 * copy carries its two paths as consecutive NUL-terminated tokens (the new path
 * in the record, the origin in the next token). `line` is what a hold shows a
 * human (`XY path`, or `XY old -> new`); `paths` are the repo-root-relative
 * names the incoming delta is compared with — both ends of a rename or copy.
 *
 * A record this reader cannot judge is kept with `paths: []`, which the caller
 * treats as blocking: a quoted name (a line-oriented, quoted text form was fed
 * to the NUL reader), a record containing a newline, or a record without the
 * `XY path` shape. Not guessing is the fail-closed direction.
 *
 * The loop's own `.worktrees/` is not dirt: a project that does not gitignore it
 * would otherwise look permanently dirty, and that directory is the loop's
 * workspace root. An entry is dropped only when every path it names is there.
 *
 * @param {string} stdout
 * @returns {{line: string, paths: string[]}[]}
 */
function trackedChanges(stdout) {
  const tokens = String(stdout ?? "").split("\0");
  const changes = [];
  for (let i = 0; i < tokens.length; i += 1) {
    const record = tokens[i];
    if (record === "") continue;
    if (record.length < 4 || record[2] !== " ") {
      changes.push({ line: record, paths: [] });
      continue;
    }
    const status = record.slice(0, 2);
    const path = record.slice(3);
    if (status.includes("R") || status.includes("C")) {
      const origin = tokens[i + 1];
      // The origin path is part of this record; never read it as a record.
      if (origin !== undefined) i += 1;
      if (quotedPath(path) || origin === undefined || quotedPath(origin)) {
        changes.push({ line: record, paths: [] });
        continue;
      }
      if (isWorktreesPath(path) && isWorktreesPath(origin)) continue;
      changes.push({ line: `${status} ${origin} -> ${path}`, paths: [origin, path] });
      continue;
    }
    if (quotedPath(path)) {
      changes.push({ line: record, paths: [] });
      continue;
    }
    if (isWorktreesPath(path)) continue;
    changes.push({ line: record, paths: [path] });
  }
  return changes;
}

/**
 * The project directory's path inside its repository, with a trailing slash —
 * `""` at the repo root, `sub/` for `R/sub` — or `null` when git cannot answer.
 *
 * `git status --porcelain` and `git diff` are repo-root-relative, while
 * `git ls-files` without `--full-name` is **cwd-relative**. Normalising both to
 * the prefix is what lets the untracked paths be compared on the delta's
 * coordinate system.
 */
function repoPrefixOf({ projectDir, run }) {
  const read = run("git", ["-C", String(projectDir), "rev-parse", "--show-prefix"]);
  if (read === null || read.status !== 0) return null;
  const value = String(read.stdout ?? "").trim();
  return value === "" ? "" : `${value.replace(/\/+$/, "")}/`;
}

/** One path moved from the project's cwd to the repository root. */
function rootRelative(prefix, path) {
  return prefix === "" ? path : `${prefix}${path}`;
}

/**
 * Does the incoming delta write this path, beneath it, or in a parent directory?
 *
 * The one question tracked and untracked dirty paths both answer. An unreadable
 * delta answers `true`: a change the loop cannot judge blocks, which defers the
 * landing instead of risking a file the loop does not own.
 */
function pathInDelta(path, incoming) {
  if (!(incoming instanceof Set)) return true;
  for (const candidate of incoming) {
    if (candidate === path) return true;
    if (candidate.startsWith(`${path}/`)) return true;
    if (path.startsWith(`${candidate}/`)) return true;
  }
  return false;
}

/**
 * The status lines that actually block a landing.
 *
 * One predicate, `pathInDelta`, decides tracked and untracked alike: a dirty
 * path blocks only when the incoming delta writes it, a path beneath it, or a
 * path it stands in the way of as a directory. A **tracked** change outside the
 * delta is the human's in-flight work the merge does not touch, so it is left
 * in place; that rule also lets the loop's own `.meerkat/` export and any
 * unrelated edit (a bulk `.claude/skills/` update, TP-0553) land. An
 * **untracked** file follows the same rule (TP-0295).
 *
 * Anything the loop cannot judge fails closed: a tracked record the reader
 * cannot parse is kept; an unreadable delta answers "in the delta" for every
 * path; an unreadable untracked set answers with the tracked lines when there
 * are any (the landing is refused either way), `null` otherwise; an unreadable
 * **prefix** keeps every tracked line and blocks every untracked path, because
 * without it a repo-root-relative path cannot be told from a project-relative
 * one.
 *
 * @param {{
 *   projectDir: string, range: string,
 *   tracked: {line: string, paths: string[]}[], run: Function,
 * }} input
 * @returns {string[]|null} porcelain-style lines, or `null` when git cannot
 *   answer the untracked question
 */
function landingBlockers({ projectDir, range, tracked, run }) {
  const loose = untrackedPaths({ projectDir, run });
  if (loose === null) return tracked.length > 0 ? tracked.map((change) => change.line) : null;
  const prefix = repoPrefixOf({ projectDir, run });
  if (prefix === null) {
    return [...tracked.map((change) => change.line), ...loose.map((path) => `?? ${path}`)];
  }
  // Both reads now speak the repository root's coordinates.
  const untracked = loose.map((path) => rootRelative(prefix, path));
  let incoming = null;
  let incomingRead = false;
  const delta = () => {
    if (!incomingRead) {
      incoming = incomingPaths({ projectDir, range, run });
      incomingRead = true;
    }
    return incoming;
  };
  // A record with no parsed path is one the reader could not judge: keep it,
  // so an unreadable path blocks instead of passing.
  const keptTracked = tracked
    .filter(
      (change) => change.paths.length === 0 || change.paths.some((path) => pathInDelta(path, delta())),
    )
    .map((change) => change.line);
  if (untracked.length === 0) return keptTracked;
  const written = delta();
  const blocked = untracked.filter((path) => pathInDelta(path, written)).map((path) => `?? ${path}`);
  return [...keptTracked, ...blocked];
}

/**
 * The untracked paths of a project tree, verbatim.
 *
 * `git ls-files --others --exclude-standard -z` answers this instead of the
 * status text: `git status --porcelain` quotes a path with a space or a
 * non-ASCII byte, and matching that quoted text would defer a landing for a
 * file the incoming diff never writes (TP-0295). The loop's own `.worktrees/`
 * is excluded here for the same reason `trackedChanges` excludes it.
 *
 * @returns {string[]|null} `null` when git cannot read the untracked set
 */
function untrackedPaths({ projectDir, run }) {
  const read = run("git", ["-C", String(projectDir), "ls-files", "--others", "--exclude-standard", "-z"]);
  if (read === null || read.status !== 0) return null;
  return String(read.stdout ?? "")
    .split("\0")
    .filter((path) => path !== "" && !isWorktreesPath(path));
}

/**
 * The paths an incoming diff writes, both ends of a rename or a copy.
 *
 * `range` is a git diff range: `HEAD...<lane>` for the checkout strategy (the
 * lane side of the merge base, since the target side is already tracked in
 * HEAD) and `<tip>..<merge>` for the integration strategy (the exact
 * fast-forward delta). `-z` keeps the paths verbatim, so a name with a space or
 * a non-ASCII byte still compares. `null` when git cannot answer.
 */
function incomingPaths({ projectDir, range, run }) {
  const read = run("git", [
    "-C",
    String(projectDir),
    "diff",
    "--name-status",
    "-M",
    "-z",
    String(range),
  ]);
  if (read === null || read.status !== 0) return null;
  const tokens = String(read.stdout ?? "").split("\0");
  const paths = new Set();
  for (let i = 0; i < tokens.length; i += 1) {
    const status = tokens[i];
    if (status === "") continue;
    if (status[0] === "R" || status[0] === "C") {
      if (tokens[i + 1]) paths.add(tokens[i + 1]);
      if (tokens[i + 2]) paths.add(tokens[i + 2]);
      i += 2;
    } else {
      if (tokens[i + 1]) paths.add(tokens[i + 1]);
      i += 1;
    }
  }
  return paths;
}

/**
 * Merge the lane branch into the project's checked-out branch.
 *
 * The checkout must carry no change the **incoming diff writes** — a tracked
 * change or an untracked file at, beneath or above a path the lane changes.
 * Merging over that would overwrite a human's work in progress. A dirty path
 * outside the diff is left where it is: an unrelated tracked edit (a bulk
 * tooling update, TP-0553) or a runtime's own dot-directory (TP-0295) is not a
 * reason to stall the landing, and `git merge` refuses anything it would
 * overwrite if this precheck ever misses one. A conflict is aborted and
 * reported with its files; the lane branch and the worktree survive for a
 * human, and the caller must not move the card to `done`.
 *
 * @param {{workspace: object, run?: Function, entry?: object|null}} input
 * @returns {{ok: true, merged: true} | {ok: false, code: string, message: string, conflicts?: string[]}}
 */
export function mergeWorkspace({ workspace, run = runGit, entry = null }) {
  const projectDir = String(workspace.project_dir ?? "");
  const branch = String(workspace.branch ?? "");
  const identifier = String(workspace.identifier ?? branch);

  // Tracked change and untracked collision are two reads: status answers the
  // first, `ls-files` (verbatim) the second.
  const status = run("git", ["-C", projectDir, ...TRACKED_STATUS_ARGS]);
  if (status === null || status.status !== 0) {
    return {
      ok: false,
      code: WORKSPACE_CODES.TARGET_UNREADABLE,
      message: `cannot read the status of ${projectDir}`,
    };
  }
  const dirty = landingBlockers({
    projectDir,
    range: `HEAD...${branch}`,
    tracked: trackedChanges(status.stdout),
    run,
  });
  if (dirty === null) {
    return {
      ok: false,
      code: WORKSPACE_CODES.TARGET_UNREADABLE,
      message: `cannot read the untracked files of ${projectDir}`,
    };
  }
  if (dirty.length > 0) {
    return {
      ok: false,
      code: WORKSPACE_CODES.TARGET_DIRTY,
      message: `${projectDir} has uncommitted changes; refusing to merge into it`,
      // The human has to clean exactly these paths; the caller's hold ledger
      // carries them, so the list travels with the coded failure.
      dirty,
    };
  }

  const declared = entry !== null && entry !== undefined ? entry.merge_ref : null;
  if (typeof declared === "string" && declared.trim() !== "") {
    const current = currentBranch({ projectDir, run });
    if (!current.ok) return current;
    if (current.ref !== declared.trim()) {
      return {
        ok: false,
        code: WORKSPACE_CODES.MERGE_TARGET_MISMATCH,
        message:
          `${projectDir} is on ${current.ref}, but the project declares ${declared.trim()} ` +
          "as its integration branch",
      };
    }
  }

  const merged = run("git", ["-C", projectDir, "merge", "--no-ff", branch, "-m", `merge: ${identifier}`]);
  if (merged !== null && merged.status === 0) return { ok: true, merged: true };

  const conflictsResult = run("git", ["-C", projectDir, "diff", "--name-only", "--diff-filter=U"]);
  const conflicts =
    conflictsResult === null || conflictsResult.status !== 0
      ? []
      : String(conflictsResult.stdout ?? "")
          .split("\n")
          .map((line) => line.trim())
          .filter((line) => line !== "");
  // Both tips are the audit anchor of the resolution: the lane tip is what the
  // delta review diffs from, the target tip is what the resolution merged.
  const targetTip = headSha(projectDir, run);
  const laneTipSha = refSha({ projectDir, ref: `refs/heads/${branch}`, run });
  run("git", ["-C", projectDir, "merge", "--abort"]);
  return {
    ok: false,
    code: WORKSPACE_CODES.MERGE_CONFLICT,
    message: `merging ${branch} into ${projectDir} conflicted: ${String(merged?.stderr ?? "").trim()}`,
    conflicts,
    target_tip: targetTip,
    lane_tip: laneTipSha,
  };
}

/** `<project>/.worktrees/.integration`, the loop's landing tree. */
export function integrationWorkspacePath(projectDir) {
  return join(String(projectDir), ".worktrees", INTEGRATION_WORKTREE_NAME);
}

/**
 * A path git itself would print, so a worktree-list entry compares equal.
 * `git` resolves symlinks (`/var` → `/private/var` on macOS) and expands
 * Windows 8.3 short names (`RUNNER~1` → `runneradmin`). When a path does not
 * exist yet (e.g. a deleted worktree registration), resolve the nearest
 * existing ancestor with `realpathSync.native` and re-join the missing tail.
 */
function canonicalPath(path) {
  const real = typeof realpathSync.native === "function" ? realpathSync.native : realpathSync;
  const resolved = resolve(String(path));
  try {
    return normalizePathForCompare(real(resolved));
  } catch {
    const tail = [];
    let cur = resolved;
    for (;;) {
      const parent = dirname(cur);
      if (parent === cur) return normalizePathForCompare(resolved);
      tail.unshift(cur.slice(parent.length).replace(/^[/\\]+/, ""));
      cur = parent;
      try {
        return normalizePathForCompare(join(real(cur), ...tail));
      } catch {
        // Keep walking up until an existing ancestor is found.
      }
    }
  }
}

/**
 * The root of the work tree `dir` belongs to — the path `git worktree list`
 * names it by.
 *
 * A project mapped to a repository subdirectory has a working tree at the
 * repository root; comparing the subdirectory itself with the worktree list
 * would read the human's own checkout as a **foreign** holder of the
 * integration branch and refuse every landing. A probe that cannot answer falls
 * back to `dir`, which is the right answer for a checkout root and keeps the
 * old comparison when git cannot speak.
 */
function checkoutRoot({ projectDir, run }) {
  const read = run("git", ["-C", String(projectDir), "rev-parse", "--show-toplevel"]);
  if (read === null || read.status !== 0) return String(projectDir);
  const value = String(read.stdout ?? "").trim();
  return value === "" ? String(projectDir) : value;
}

/** The commit a directory is on, or `null` when git cannot say. */
function headSha(dir, run) {
  const read = run("git", ["-C", String(dir), "rev-parse", "HEAD"]);
  if (read === null || read.status !== 0) return null;
  const sha = String(read.stdout ?? "").trim();
  return sha === "" ? null : sha;
}

/** A commit-ish's sha, or `null` when it is absent/unreadable. */
function refSha({ projectDir, ref, run }) {
  const value = String(ref ?? "").trim();
  if (value === "") return null;
  const read = run("git", [
    "-C",
    String(projectDir),
    "rev-parse",
    "--verify",
    "--quiet",
    `${value}^{commit}`,
  ]);
  if (read === null || read.status !== 0) return null;
  const sha = String(read.stdout ?? "").trim();
  return sha === "" ? null : sha;
}

/**
 * The tip of a lane branch, or `null`. The board's delta-review create uses it
 * to name the resolution commit the reviewer must audit.
 *
 * @param {{projectDir: string, branch: string, run?: Function}} input
 */
export function laneTip({ projectDir, branch, run = runGit }) {
  const name = String(branch ?? "").trim();
  if (name === "") return null;
  return refSha({ projectDir, ref: `refs/heads/${name}`, run });
}

/**
 * Where a terminal card's delivery lane sits relative to the integration branch.
 *
 * * `landed` — the delivery-round lane branch exists and its tip is already an
 *   ancestor of the target: the merge happened, only the loop's record is stale.
 * * `absent` — no delivery-round lane branch exists at all: there is nothing
 *   left for the loop to merge.
 * * `open` — a delivery-round lane branch carries commits the target does not
 *   have: the work is still unmerged.
 * * `unknown` — git could not answer (not a checkout, an unreadable target or
 *   ref, git did not start). The caller must keep its evidence: a transient
 *   failure must never look like a settlement.
 *
 * The delivery-round branch is the registry record when one exists, else the
 * canonical `lane/<ref>[-r<N>][-<slug>]` names — the same lookup
 * {@link resolveLane} uses. Pure decisions; every git call goes through `run`.
 *
 * @param {{
 *   stateDir?: string|null, identifier: string, round: number, title?: string|null,
 *   projectDir: string, projectEntry?: object|null, run?: Function,
 * }} input
 * @returns {"landed"|"absent"|"open"|"unknown"}
 */
export function laneLandingState({
  stateDir = null,
  identifier,
  round,
  title = null,
  projectDir,
  projectEntry = null,
  run = runGit,
}) {
  if (typeof projectDir !== "string" || projectDir === "") return "unknown";
  if (!isGitCheckout(projectDir)) return "unknown";
  const target = resolveLandingTarget({ projectDir, entry: projectEntry, run });
  if (target.ok !== true) return "unknown";
  const mergeRef = target.ref;

  const branches = new Set([laneBranch(identifier, round, title), laneBranch(identifier, round)]);
  if (typeof stateDir === "string" && stateDir !== "") {
    const record = findWorkspace(stateDir, { identifier, round });
    const recorded = typeof record?.branch === "string" ? record.branch.trim() : "";
    if (recorded !== "") branches.add(recorded);
  }

  let present = 0;
  for (const branch of branches) {
    const probe = probeLocalBranch({ projectDir, ref: branch, run });
    if (probe.ok !== true) return "unknown";
    if (probe.exists !== true) continue;
    present += 1;
    const tip = laneTip({ projectDir, branch, run });
    if (tip === null) return "unknown";
    const ancestor = run("git", ["-C", String(projectDir), "merge-base", "--is-ancestor", tip, mergeRef]);
    if (ancestor === null) return "unknown";
    if (ancestor.status === 1) return "open";
    if (ancestor.status !== 0) return "unknown";
  }
  return present === 0 ? "absent" : "landed";
}

/**
 * The branch acceptance lands on: the project's declared `merge_ref`, else the
 * checkout's current branch. The integration strategy does not require the
 * branch to be checked out anywhere — that is the point.
 */
function resolveLandingTarget({ projectDir, entry, run }) {
  const declared = entry !== null && entry !== undefined ? entry.merge_ref : null;
  if (typeof declared === "string" && declared.trim() !== "") {
    return { ok: true, ref: declared.trim() };
  }
  return currentBranch({ projectDir, run });
}

/**
 * Is `path` a worktree of *this* repository?
 *
 * `.git` exists in a linked worktree too (as a file), so its presence is not
 * enough: two unrelated checkouts would then be mistaken for each other. The
 * shared git directory is the identity.
 */
function isOwnWorktree({ path, projectDir, run }) {
  const mine = run("git", ["-C", String(path), "rev-parse", "--path-format=absolute", "--git-common-dir"]);
  if (mine === null || mine.status !== 0) return false;
  const common = run("git", ["-C", String(projectDir), "rev-parse", "--path-format=absolute", "--git-common-dir"]);
  if (common === null || common.status !== 0) return false;
  const left = resolve(String(mine.stdout ?? "").trim());
  const right = resolve(String(common.stdout ?? "").trim());
  return left !== "" && left === right;
}

/**
 * The landing strategy: merge in the project's own integration worktree, then
 * advance `merge_ref` — the human's checkout is not written, except that a
 * checkout that holds the integration branch and whose incoming delta touches
 * none of the human's work may be fast-forwarded so it sees the landing.
 *
 * Sequence:
 *   1. resolve the target branch (`merge_ref`, else the checkout's branch);
 *   2. read the target tip (the compare-and-swap base) and the worktree list;
 *   3. sync the loop's `.worktrees/.integration` to the target, detached;
 *   4. merge the lane with `--no-ff` *there*; a conflict is aborted there and
 *      never reaches the human's tree;
 *   5. publish the merge commit: when the primary checkout holds the target
 *      branch, fast-forward it only when the delta touches none of the human's
 *      work — a tracked change, or an untracked file inside the delta, defers
 *      (`TARGET_BUSY`) and is not written; otherwise move the branch with an
 *      old-value-checked `update-ref` and leave every checkout untouched.
 *
 * Every step is a coded result, never a throw. The merge is idempotent, so a
 * failure at publish is retried by recomputing the same merge on the next tick.
 *
 * @param {{
 *   workspace: object, entry?: object|null, run?: Function,
 *   exists?: Function, mkdir?: Function, rename?: Function, now?: Function,
 *   log?: (line: string) => void,
 * }} input
 * @returns {{ok: true, merged: true, sha: string, target: string, strategy: string} |
 *           {ok: false, code: string, message: string, conflicts?: string[]}}
 */
export function integrateWorkspace(input) {
  const {
    workspace,
    entry = null,
    run = runGit,
    exists = existsSync,
    mkdir = mkdirSync,
    rename = renameSyncWithRetry,
    now = Date.now,
    log = () => {},
  } = input;

  const projectDir = String(workspace.project_dir ?? "");
  const branch = String(workspace.branch ?? "");
  const identifier = String(workspace.identifier ?? branch);

  const target = resolveLandingTarget({ projectDir, entry, run });
  if (target.ok !== true) return target;

  const tip = run("git", ["-C", projectDir, "rev-parse", "--verify", "--quiet", `${target.ref}^{commit}`]);
  if (tip === null || tip.status === 1) {
    return {
      ok: false,
      code: WORKSPACE_CODES.TARGET_UNRESOLVED,
      message: `${projectDir} has no integration branch '${target.ref}'`,
    };
  }
  if (tip.status !== 0) {
    return {
      ok: false,
      code: WORKSPACE_CODES.TARGET_UNREADABLE,
      message: `cannot resolve '${target.ref}' in ${projectDir}`,
    };
  }
  const oldTip = String(tip.stdout ?? "").trim();

  // One read decides both the guard (a second checkout of the target would be
  // desynchronised by a ref update) and which publish path applies.
  const listed = run("git", ["-C", projectDir, "worktree", "list", "--porcelain"]);
  if (listed === null || listed.status !== 0) {
    return {
      ok: false,
      code: WORKSPACE_CODES.TARGET_UNREADABLE,
      message: `cannot list the worktrees of ${projectDir}`,
    };
  }
  const primary = canonicalPath(checkoutRoot({ projectDir, run }));
  const holders = parseWorktreeList(String(listed.stdout ?? ""))
    .filter((row) => row.branch === target.ref)
    .map((row) => canonicalPath(row.path));
  const foreign = holders.filter((path) => path !== primary);
  if (foreign.length > 0) {
    return {
      ok: false,
      code: WORKSPACE_CODES.TARGET_IN_USE,
      message:
        `'${target.ref}' is checked out in ${foreign.join(", ")}; ` +
        "the loop will not move a branch another tree is working on",
    };
  }
  const primaryHoldsTarget = holders.includes(primary);

  const tree = integrationWorkspacePath(projectDir);
  try {
    mkdir(join(String(projectDir), ".worktrees"), { recursive: true });
  } catch (err) {
    return {
      ok: false,
      code: WORKSPACE_CODES.CREATE_FAILED,
      message: `cannot create ${join(String(projectDir), ".worktrees")}: ${err.message}`,
    };
  }

  let present = exists(tree);
  if (present && !(exists(join(tree, ".git")) && isOwnWorktree({ path: tree, projectDir, run }))) {
    const orphan = `${tree}.orphan-${now()}`;
    try {
      rename(tree, orphan);
      log(`landing: moved ${tree} aside to ${orphan}`);
    } catch (err) {
      return {
        ok: false,
        code: WORKSPACE_CODES.CREATE_FAILED,
        message: `cannot move ${tree} aside: ${err.message}`,
      };
    }
    present = false;
  }

  if (present) {
    // The tree is the loop's own; forcing the detached checkout also clears a
    // merge state a crashed landing may have left behind.
    const synced = run("git", ["-C", tree, "checkout", "--detach", "--force", target.ref]);
    if (synced === null || synced.status !== 0) {
      return {
        ok: false,
        code: WORKSPACE_CODES.CREATE_FAILED,
        message: `cannot sync ${tree} to ${target.ref}: ${String(synced?.stderr ?? "git did not start").trim()}`,
      };
    }
  } else {
    // A registration left by a directory that is gone makes `worktree add`
    // fail; prune clears it first.
    run("git", ["-C", projectDir, "worktree", "prune"]);
    const added = run("git", ["-C", projectDir, "worktree", "add", "--detach", tree, target.ref]);
    if (added === null || added.status !== 0) {
      return {
        ok: false,
        code: WORKSPACE_CODES.CREATE_FAILED,
        message: `git worktree add failed for the integration tree: ${String(added?.stderr ?? "git did not start").trim()}`,
      };
    }
  }

  const merged = run("git", ["-C", tree, "merge", "--no-ff", branch, "-m", `merge: ${identifier}`]);
  if (merged === null || merged.status !== 0) {
    const conflictsResult = run("git", ["-C", tree, "diff", "--name-only", "--diff-filter=U"]);
    const conflicts =
      conflictsResult === null || conflictsResult.status !== 0
        ? []
        : String(conflictsResult.stdout ?? "")
            .split("\n")
            .map((line) => line.trim())
            .filter((line) => line !== "");
    // `oldTip` is the target the merge compared against; the lane tip is the
    // delivery commit the delta review's base names. Both survive the abort.
    const laneTipSha = refSha({ projectDir, ref: `refs/heads/${branch}`, run });
    run("git", ["-C", tree, "merge", "--abort"]);
    return {
      ok: false,
      code: WORKSPACE_CODES.MERGE_CONFLICT,
      message: `merging ${branch} into ${target.ref} conflicted: ${String(merged?.stderr ?? "").trim()}`,
      conflicts,
      target_tip: oldTip,
      lane_tip: laneTipSha,
    };
  }

  const sha = headSha(tree, run);
  if (sha === null) {
    return {
      ok: false,
      code: WORKSPACE_CODES.TARGET_UNREADABLE,
      message: `cannot read the merge commit in ${tree}`,
    };
  }

  if (primaryHoldsTarget) {
    // The human's checkout is not written, and the one allowance is a
    // fast-forward that touches none of their work: no tracked change and no
    // untracked file inside the incoming delta. A dirty path outside that delta
    // is left untouched and does not defer the landing — the deliberate
    // narrowing of the old "must be completely clean" rule (TP-0295, then
    // TP-0553 for tracked paths): a runtime's `.claude/`, an editor's scratch
    // file or an unrelated bulk edit is not a reason to stall an approved card
    // for hours. `git merge --ff-only` refuses anything the delta would
    // overwrite, so a precheck that misses a path still writes nothing.
    //
    // `.worktrees/` is excluded by both dirty reads because the loop's own
    // integration tree lives there: a project that missed the ignore entry must
    // not read as permanently dirty.
    const status = run("git", ["-C", projectDir, ...TRACKED_STATUS_ARGS]);
    if (status === null || status.status !== 0) {
      return {
        ok: false,
        code: WORKSPACE_CODES.TARGET_UNREADABLE,
        message: `cannot read the state of ${projectDir}: ${String(status?.stderr ?? "git did not start").trim()}`,
      };
    }
    // The delta this fast-forward writes is the target tip against the merge
    // commit; a dirty path outside it is none of the landing's business.
    const dirty = landingBlockers({
      projectDir,
      range: `${oldTip}..${sha}`,
      tracked: trackedChanges(status.stdout),
      run,
    });
    if (dirty === null) {
      return {
        ok: false,
        code: WORKSPACE_CODES.TARGET_UNREADABLE,
        message: `cannot read the untracked files of ${projectDir}`,
      };
    }
    if (dirty.length > 0) {
      return {
        ok: false,
        code: WORKSPACE_CODES.TARGET_BUSY,
        message:
          `${projectDir} holds '${target.ref}' but has uncommitted changes; ` +
          "the checkout is only fast-forwarded over work it does not touch — " +
          "commit, stash or move them and the next tick retries",
        // The same list the checkout strategy reports: the caller's hold ledger
        // carries it to `taskctl console` / `taskctl doctor`.
        dirty,
      };
    }
    const advanced = run("git", ["-C", projectDir, "merge", "--ff-only", sha]);
    if (advanced !== null && advanced.status === 0) {
      return { ok: true, merged: true, sha, target: target.ref, strategy: "integration" };
    }
    return {
      ok: false,
      code: WORKSPACE_CODES.TARGET_BUSY,
      message:
        `${projectDir} could not fast-forward to ${sha}: ` +
        `${String(advanced?.stderr ?? "git did not start").trim()}; ` +
        "the next tick retries",
    };
  }

  const moved = run("git", ["-C", projectDir, "update-ref", `refs/heads/${target.ref}`, sha, oldTip]);
  if (moved !== null && moved.status === 0) {
    return { ok: true, merged: true, sha, target: target.ref, strategy: "integration" };
  }
  return {
    ok: false,
    code: WORKSPACE_CODES.TARGET_BUSY,
    message:
      `refs/heads/${target.ref} moved while landing (expected ${oldTip}): ` +
      String(moved?.stderr ?? "git did not start").trim(),
  };
}

/**
 * Land a card's lane branch. `integration` (the default) merges in the project's
 * own worktree and advances the ref; `checkout` is the old behaviour, which
 * merges directly in the project checkout and refuses a dirty one.
 *
 * @param {{
 *   workspace: object, entry?: object|null, strategy?: string, run?: Function,
 *   exists?: Function, mkdir?: Function, rename?: Function, now?: Function,
 *   log?: (line: string) => void,
 * }} input
 */
export function landWorkspace(input) {
  const { workspace, entry = null, strategy = "integration", run = runGit } = input;
  if (!LANDING_STRATEGIES.includes(strategy)) {
    return {
      ok: false,
      code: WORKSPACE_CODES.LANDING_STRATEGY,
      message: `unknown landing strategy '${strategy}'; expected ${LANDING_STRATEGIES.join(" or ")}`,
    };
  }
  if (strategy === "checkout") {
    const merged = mergeWorkspace({ workspace, run, entry });
    if (merged.ok !== true) return merged;
    const target = entry !== null && entry !== undefined ? (entry.merge_ref ?? null) : null;
    return {
      ok: true,
      merged: true,
      sha: headSha(String(workspace.project_dir ?? ""), run),
      target: typeof target === "string" && target.trim() !== "" ? target.trim() : null,
      strategy,
    };
  }
  return integrateWorkspace(input);
}

// ---------------------------------------------------------------------------
// The registry — one record per card round, beside the queue's state files
// ---------------------------------------------------------------------------

/** @param {string} stateDir */
export function registryPath(stateDir) {
  return join(String(stateDir), WORKSPACES_FILE);
}

/** @param {string} stateDir */
export function readWorkspaceRegistry(stateDir) {
  const read = readJsonFile(registryPath(stateDir), { version: 1, workspaces: [] });
  const value = read.value;
  if (value === null || typeof value !== "object" || !Array.isArray(value.workspaces)) {
    return { version: 1, workspaces: [] };
  }
  return value;
}

/** @param {string} stateDir @param {object} record */
export function upsertWorkspaceRecord(stateDir, record) {
  const registry = readWorkspaceRegistry(stateDir);
  const kept = registry.workspaces.filter(
    (entry) =>
      !(
        entry.identifier === record.identifier &&
        Number(entry.round) === Number(record.round)
      ),
  );
  kept.push(record);
  const written = writeJsonFile(registryPath(stateDir), { version: 1, workspaces: kept });
  return { ok: written.ok, error: written.error };
}

/** @param {string} stateDir @param {{identifier: string, round?: number}} input */
export function removeWorkspaceRecord(stateDir, { identifier, round }) {
  const registry = readWorkspaceRegistry(stateDir);
  const kept = registry.workspaces.filter((entry) => {
    if (entry.identifier !== identifier) return true;
    return round === undefined ? false : Number(entry.round) !== Number(round);
  });
  const written = writeJsonFile(registryPath(stateDir), { version: 1, workspaces: kept });
  return { ok: written.ok, error: written.error };
}

/**
 * Find a card's workspace. With no `round`, the latest recorded round wins;
 * a rework starts from that branch.
 *
 * @param {string} stateDir @param {{identifier: string, round?: number}} input
 */
export function findWorkspace(stateDir, { identifier, round }) {
  const { workspaces } = readWorkspaceRegistry(stateDir);
  const matches = workspaces.filter((entry) => entry.identifier === identifier);
  if (matches.length === 0) return null;
  if (round !== undefined && round !== null) {
    return matches.find((entry) => Number(entry.round) === Number(round)) ?? null;
  }
  return matches.reduce((latest, entry) =>
    Number(entry.round) > Number(latest.round) ? entry : latest,
  );
}

/**
 * The lane a card's **current delivery round** should land, even when the
 * registry lost the record.
 *
 * A `done` card can be unlanded because its workspace record was removed while
 * the lane branch survived (QT-0018). The doctor already reconstructs the
 * canonical branch name from the card (`lane/<ref>[-r<round>][-<slug>]`); the
 * land adapter must use the same lookup instead of silently accepting the card.
 * Only an existing **local branch** is returned — a guess that names no branch
 * is not a lane.
 *
 * @param {{
 *   stateDir: string, identifier: string, round: number, title?: string|null,
 *   project?: string|null, projectDir: string, run?: Function,
 * }} input
 * @returns {object|null}
 */
export function resolveLane({
  stateDir,
  identifier,
  round,
  title = null,
  project = null,
  projectDir,
  run = runGit,
}) {
  const exact = findWorkspace(stateDir, { identifier, round });
  if (exact !== null) return exact;
  if (typeof projectDir !== "string" || projectDir === "") return null;
  const names = [
    ...new Set([laneBranch(identifier, round, title), laneBranch(identifier, round)]),
  ];
  for (const branch of names) {
    const probe = probeGitRef({ projectDir, ref: `refs/heads/${branch}`, run });
    if (probe.ok === true && probe.exists === true) {
      return {
        identifier,
        round,
        branch,
        project,
        project_dir: projectDir,
        // The directory is only a pointer for cleanup; landing reads the
        // branch from the branch itself.
        path: workspacePath(projectDir, identifier, round, title),
      };
    }
  }
  return null;
}

/**
 * The earlier rounds of one card, highest first.
 *
 * A rework wants the most recent *usable* rejected work. The latest record is
 * only a candidate: its branch may already be gone while an older one survives,
 * and `findWorkspace`'s "latest wins" would throw that older work away.
 *
 * @param {string} stateDir @param {{identifier: string, round?: number}} input
 */
export function listPreviousWorkspaces(stateDir, { identifier, round }) {
  const current = Number(round);
  if (!Number.isFinite(current)) return [];
  const { workspaces } = readWorkspaceRegistry(stateDir);
  return workspaces
    .filter((entry) => entry.identifier === identifier && Number(entry.round) < current)
    .sort((left, right) => Number(right.round) - Number(left.round));
}

/**
 * The earlier round's workspace a rework should continue in.
 *
 * The latest record is only a candidate: its branch may already be gone while
 * an older tree survives. A record is reusable only when its directory is
 * still this project's checkout and its branch still resolves — otherwise the
 * caller falls back to the ordinary new-round create.
 *
 * @param {{stateDir: string, identifier: string, round: number, projectDir: string, exists?: Function, run?: Function}} input
 * @returns {object|null} the previous record, unchanged
 */
export function reusableReworkWorkspace({
  stateDir,
  identifier,
  round,
  projectDir,
  exists = existsSync,
  run = runGit,
}) {
  for (const previous of listPreviousWorkspaces(stateDir, { identifier, round })) {
    if (previous.project_dir && previous.project_dir !== projectDir) continue;
    if (!isUsableWorkspaceRecord(previous, { exists, projectDir })) continue;
    const probe = probeRef({ projectDir, ref: previous.branch, run });
    if (probe.ok !== true || probe.exists !== true) continue;
    return previous;
  }
  return null;
}

/**
 * How long a lane whose card is gone from the board is kept before its clean,
 * merged tree is removed. A bounded wait covers the moment a card is archived
 * while its lane is still being read, and makes the orphan cleanup a fact of
 * the clock rather than of somebody remembering it.
 */
export const ORPHAN_LANE_GRACE_MS = 60 * 60 * 1000;

/** The lane branch's landing target, or a coded refusal. */
function landingTargetFor({ projectDir, entry, run }) {
  return resolveLandingTarget({ projectDir, entry, run });
}

/** Is `branch` already on `into`? A coded answer; "cannot tell" is never merged. */
function branchOnIntegration({ projectDir, branch, into, run }) {
  const merged = isMerged({ root: projectDir, branch, into, run });
  if (merged.ok !== true) {
    return { ok: false, reason: merged.message ?? "cannot compare the lane branch with the integration branch" };
  }
  if (merged.merged !== true) return { ok: false, reason: `not merged into ${into}` };
  return { ok: true, into };
}

/** How long ago the record's lane appeared, or `null` when nothing can say. */
function recordAgeMs(record, { stat, nowMs }) {
  const created = Date.parse(String(record?.created_at ?? ""));
  if (Number.isFinite(created)) return Math.max(0, nowMs - created);
  try {
    return Math.max(0, nowMs - stat(String(record?.path ?? "")).mtimeMs);
  } catch {
    return null;
  }
}

/** The card's owner as a display name, or `null`. */
function cardOwner(task) {
  if (task === null || task === undefined) return null;
  const assignee = task.assignee;
  if (typeof assignee === "string" && assignee.trim() !== "") return assignee.trim();
  const named = assignee?.display_name ?? task.claimed_by_actor?.display_name;
  return typeof named === "string" && named.trim() !== "" ? named.trim() : null;
}

/** `TP-0001-fix-the-rail` → the longest identifier it starts with at a boundary. */
function identifierForName(name, identifiers) {
  const value = String(name ?? "");
  let best = null;
  for (const identifier of identifiers) {
    if (value !== identifier && !value.startsWith(`${identifier}-`)) continue;
    if (best === null || identifier.length > best.length) best = identifier;
  }
  return best;
}

/**
 * Remove the workspaces of terminal cards. Called from the patrol pass, which
 * already reads the board; never from a turn's completion (the reviewer may
 * still need the tree).
 *
 * `entryFor` resolves the board project's rules for a record, so a human close
 * lands under the same `merge_ref` check as the acceptance pass; without it the
 * sweep would merge into whatever happens to be checked out. `strategy` is the
 * loop's landing strategy, so a human close lands exactly like an acceptance.
 *
 * `absentRefs` names the cards the patrol asked the board about and did not
 * find. Such a lane is an orphan: once it is older than `orphanGraceMs` and is
 * clean and already merged, it is removed without landing (there is no card to
 * accept). A dirty or unmerged orphan is kept and reported. A card that is
 * merely *unknown* — the read failed, capped, or the caller passed no set — is
 * still treated as live and kept, the conservative direction.
 *
 * A terminal lane is removed only after its branch is proven on the landing
 * target; a `canceled` card's unmerged work stays where its owner left it.
 *
 * @param {{
 *   stateDir: string,
 *   tasks: object[],
 *   run?: Function,
 *   isBusy?: (path: string) => boolean,
 *   exists?: Function,
 *   entryFor?: (project: string) => object|null,
 *   strategy?: string,
 *   mkdir?: Function,
 *   rename?: Function,
 *   now?: Function,
 *   stat?: Function,
 *   orphanGraceMs?: number,
 *   absentRefs?: Set<string>,
 *   log?: (line: string) => void,
 * }} input
 */
export function sweepWorkspaces({
  stateDir,
  tasks,
  run = runGit,
  isBusy = () => false,
  exists = existsSync,
  entryFor = () => null,
  strategy = "integration",
  mkdir = mkdirSync,
  rename = renameSyncWithRetry,
  now = Date.now,
  stat = statSync,
  orphanGraceMs = ORPHAN_LANE_GRACE_MS,
  absentRefs = new Set(),
  log = () => {},
}) {
  const registry = readWorkspaceRegistry(stateDir);
  const byIdentifier = new Map((tasks ?? []).map((task) => [task.identifier, task]));
  const kept = [];
  const removed = [];
  const nowMs = Number(now());
  for (const record of registry.workspaces) {
    const task = byIdentifier.get(record.identifier);
    const terminal = task !== undefined && (task.status === STATUS_DONE || task.status === STATUS_CANCELED);
    if (!terminal) {
      // A non-terminal record used to be kept unconditionally, which is how a
      // deleted branch survived in the registry and became a rework's base. A
      // record whose tree and branch are both gone can no longer help anyone.
      if (isBusy(record.path)) {
        kept.push(record);
        continue;
      }
      const orphan = task === undefined && absentRefs.has(record.identifier);
      if (!orphan) {
        if (isStaleWorkspaceRecord(record, { exists, run })) {
          removed.push(record);
          log(
            `workspace: dropping ${record.identifier} r${record.round} record — ` +
              `${record.path} and ${record.branch} are both gone`,
          );
          continue;
        }
        kept.push(record);
        continue;
      }
      const ageMs = recordAgeMs(record, { stat, nowMs });
      if (ageMs === null) {
        kept.push({ ...record, reason: "cannot read its age" });
        log(`workspace: orphan lane ${record.identifier} kept (cannot read its age)`);
        continue;
      }
      if (ageMs < orphanGraceMs) {
        kept.push({ ...record, reason: `orphan younger than ${Math.round(orphanGraceMs / 60_000)}m` });
        continue;
      }
      const entry = record.project ? entryFor(record.project) : null;
      const target = landingTargetFor({ projectDir: record.project_dir, entry, run });
      if (target.ok !== true) {
        kept.push({ ...record, reason: target.message });
        log(`workspace: orphan lane ${record.identifier} kept (${target.message})`);
        continue;
      }
      const onTarget = branchOnIntegration({
        projectDir: record.project_dir,
        branch: record.branch,
        into: target.ref,
        run,
      });
      if (onTarget.ok !== true) {
        kept.push({ ...record, reason: onTarget.reason });
        log(`workspace: orphan lane ${record.identifier} kept (${onTarget.reason})`);
        continue;
      }
      const gone = removeWorkspace({ workspace: record, run, into: target.ref });
      if (gone.ok || gone.worktreeRemoved) {
        removed.push(record);
        log(
          `workspace: removed orphan lane ${record.path} (${record.branch}) — ` +
            `no card on the board and merged into ${target.ref}`,
        );
      } else {
        kept.push({ ...record, reason: gone.reason });
        log(`workspace: orphan lane ${record.path} was not removed (${gone.reason}); left for its owner`);
      }
      continue;
    }
    if (isBusy(record.path)) {
      kept.push(record);
      continue;
    }
    if (!exists(record.path)) {
      // The tree is already gone; drop the record, not the card.
      removed.push(record);
      continue;
    }
    const entry = record.project ? entryFor(record.project) : null;
    // A `done` card means landed: a human close (and a crash between the merge
    // and the cleanup) is caught here. Merging an already-merged branch is a
    // no-op ("Already up to date"). A conflict keeps the tree for a human.
    if (task.status === STATUS_DONE) {
      if (record.project && entry === null) {
        // Landing needs the project's own rules. Without a registered entry the
        // checked-out branch is only a guess, and a guess here merges work into
        // whatever branch a human happens to be on.
        kept.push(record);
        log(
          `workspace: ${record.identifier} is done but project ${record.project} ` +
            `has no registered merge target; keeping ${record.path} for a human`,
        );
        continue;
      }
      const merged = landWorkspace({
        workspace: record,
        entry,
        strategy,
        run,
        exists,
        mkdir,
        rename,
        now,
        log,
      });
      if (merged.ok !== true) {
        kept.push(record);
        log(
          `workspace: ${record.identifier} is done but not landed (${merged.code}); ` +
            `keeping ${record.path} for a human`,
        );
        continue;
      }
    }
    const target = landingTargetFor({ projectDir: record.project_dir, entry, run });
    if (target.ok !== true) {
      kept.push({ ...record, reason: target.message });
      log(`workspace: ${record.identifier} lane kept (${target.message})`);
      continue;
    }
    const onTarget = branchOnIntegration({
      projectDir: record.project_dir,
      branch: record.branch,
      into: target.ref,
      run,
    });
    if (onTarget.ok !== true) {
      // An unmerged lane is never removed: its work exists only on the branch.
      kept.push({ ...record, reason: onTarget.reason });
      log(
        `workspace: ${record.path} kept — ${onTarget.reason}` +
          (task?.identifier ? ` (card ${task.identifier}${cardOwner(task) ? `, owner ${cardOwner(task)}` : ""})` : ""),
      );
      continue;
    }
    const result = removeWorkspace({ workspace: record, run, into: target.ref });
    for (const relative of result.cleared) {
      log(`workspace: ${record.path}: cleared the build-artifact link ${relative}`);
    }
    if (result.ok || result.worktreeRemoved) {
      removed.push(record);
      if (!result.branchRemoved) {
        log(`workspace: ${record.branch} is unmerged; the lane branch was left in place`);
      }
    } else {
      kept.push({ ...record, reason: result.reason });
      const owner = cardOwner(task);
      log(
        `workspace: ${record.path} was not removed (${result.reason}); left for ` +
          `card ${task.identifier}${owner ? ` (owner ${owner})` : ""}`,
      );
    }
  }
  if (removed.length > 0) {
    writeJsonFile(registryPath(stateDir), {
      version: 1,
      workspaces: kept.map((entry) => {
        const record = { ...entry };
        delete record.reason;
        return record;
      }),
    });
  }
  return { removed, kept };
}

/**
 * Reconcile the lane artifacts git still carries against the board and the
 * registry: a clean, merged lane whose card is terminal or gone is removed; a
 * stale registration is pruned; a dangling directory is removed; a dirty,
 * unmerged, live or unreadable lane is kept and reported with its card and
 * owner.
 *
 * This is the reality side of the close-out. `sweepWorkspaces` judges the
 * registry's records (and lands a terminal card); this pass exists for what no
 * record names any more — the half-states git keeps describing after a crash:
 *
 *   * a **prunable** registration (`git worktree list` carries a `prunable`
 *     line): the admin entry outlived its directory, or the directory lost its
 *     `.git` link. The registration is pruned; a directory that survives is
 *     then a dangling lane and follows the same rule as one found by scanning;
 *   * a **dangling** directory (`.git` points at a missing admin): git can no
 *     longer read it, so its committed work is the branch. A merged branch
 *     makes the directory disposable; an unmerged one keeps both and is
 *     reported;
 *   * an **unrecorded** lane worktree or lane branch: the card's state decides;
 *     a confirmed absent card is an orphan, removed only after the grace and
 *     only when merged and clean.
 *
 * Only a `lane/` branch, a registry record, or a directory name matching a card
 * identifier makes a directory a lane; anything else is left for its human
 * owner. A busy path (a queued card's tree) is never touched.
 *
 * @param {{
 *   stateDir: string,
 *   tasks?: object[],
 *   absentRefs?: Set<string>,
 *   projects?: Array<{dir: string, project?: string|null, entry?: object|null}>,
 *   isBusy?: (path: string) => boolean,
 *   entryFor?: (project: string) => object|null,
 *   run?: Function,
 *   exists?: Function,
 *   stat?: Function,
 *   readdir?: Function,
 *   rm?: Function,
 *   now?: Function,
 *   orphanGraceMs?: number,
 *   log?: (line: string) => void,
 * }} input
 * @returns {{removed: object[], repaired: object[], pruned: object[], kept: object[]}}
 */
export function sweepLaneArtifacts({
  stateDir,
  tasks = [],
  absentRefs = new Set(),
  projects = [],
  isBusy = () => false,
  entryFor = () => null,
  run = runGit,
  exists = existsSync,
  stat = statSync,
  readdir = readdirSync,
  rm = rmSync,
  now = Date.now,
  orphanGraceMs = ORPHAN_LANE_GRACE_MS,
  log = () => {},
}) {
  const records = readWorkspaceRegistry(stateDir).workspaces;
  const byIdentifier = new Map((tasks ?? []).map((task) => [task.identifier, task]));
  const identifiers = new Set();
  for (const task of tasks ?? []) if (typeof task?.identifier === "string") identifiers.add(task.identifier);
  for (const record of records) if (typeof record?.identifier === "string") identifiers.add(record.identifier);
  // A card the board confirmed gone names no task, but its identifier is still
  // the one a lane directory or branch carries.
  for (const identifier of absentRefs) if (typeof identifier === "string") identifiers.add(identifier);

  const removed = [];
  const repaired = [];
  const pruned = [];
  const kept = [];
  const dropped = new Set();
  const nowMs = Number(now());

  const recordForPath = (path) => records.find((record) => samePath(record.path, path)) ?? null;
  /**
   * The four ways the close-out sees a lane's card. `absent` is a board that
   * answered and did not return the card; the lane is an orphan with a grace.
   * `unknown` is a read that failed or was cut short — kept, never removed.
   */
  const CARD_STATE = Object.freeze({
    TERMINAL: "terminal",
    LIVE: "live",
    ABSENT: "absent",
    UNKNOWN: "unknown",
  });
  const cardState = (task, identifier) => {
    if (task !== null && task !== undefined) {
      return TERMINAL_STATUSES.includes(task.status) ? CARD_STATE.TERMINAL : CARD_STATE.LIVE;
    }
    return identifier !== null && identifier !== undefined && absentRefs.has(identifier)
      ? CARD_STATE.ABSENT
      : CARD_STATE.UNKNOWN;
  };
  /**
   * The lane's age: its record's creation when one exists, else the directory's
   * mtime. `null` when neither can say — an unknown age is never old enough.
   */
  const laneAge = (record, path) => {
    const created = Date.parse(String(record?.created_at ?? ""));
    if (Number.isFinite(created)) return Math.max(0, nowMs - created);
    try {
      return Math.max(0, nowMs - stat(path).mtimeMs);
    } catch {
      return null;
    }
  };
  /**
   * Whether a half-cleaned lane — a prunable registration or a directory whose
   * `.git` link is gone — may be removed. A terminal card's lane is residue once
   * its branch is proven merged; a card the board confirmed gone keeps the
   * orphan grace; a live card's lane is working state and an unknown card's is
   * kept in the conservative direction — the same rule the usable branch above
   * applies. `ageMs` is `null` when nothing can say how old the lane is.
   */
  const residueVerdict = (state, ageMs) => {
    if (state === CARD_STATE.TERMINAL) return { ok: true };
    if (state === CARD_STATE.ABSENT) {
      if (ageMs === null) return { ok: false, reason: "cannot read its age" };
      if (ageMs < orphanGraceMs) {
        return { ok: false, reason: `orphan younger than ${Math.round(orphanGraceMs / 60_000)}m` };
      }
      return { ok: true };
    }
    return {
      ok: false,
      reason: state === CARD_STATE.LIVE ? "a live card's lane" : "the card is unknown",
    };
  };
  /**
   * A directory that is only the loop's process directory, named like a card
   * id: the shell a removed lane leaves when its branch and admin are already
   * gone. A human session tree holds source files, and the repository rule
   * forbids naming one after a card id, so this narrow shape is the loop's.
   */
  const isLaneShell = (name, path) => {
    if (!/^[A-Za-z0-9]+-[0-9]+(?:$|[-._])/.test(name)) return false;
    try {
      const entries = readdir(path);
      return entries.every((entry) => entry === MEERKAT_PROCESS_DIR);
    } catch {
      return false;
    }
  };
  const describe = (path, branch, identifier, task) => {
    const owner = cardOwner(task);
    const card = identifier ? ` card ${identifier}${owner ? `, owner ${owner}` : ""}` : "";
    return `${path ?? "(no worktree)"} (${branch ?? "(no branch)"})${card}`;
  };
  const keep = (payload) => {
    kept.push(payload);
    return payload;
  };
  const targetFor = (dir, entry) => landingTargetFor({ projectDir: dir, entry, run });
  const branchExists = (dir, branch) => {
    const probe = probeLocalBranch({ projectDir: dir, ref: branch, run });
    return probe.ok === true && probe.exists === true;
  };
  const deleteBranch = (dir, branch) => {
    const deleted = run("git", ["-C", dir, "branch", "-D", branch]);
    return deleted !== null && deleted.status === 0;
  };
  const dropRecordFor = (record) => {
    if (record !== null && typeof record.identifier === "string") dropped.add(record.identifier);
  };

  for (const project of projects ?? []) {
    const dir = String(project?.dir ?? "");
    if (dir === "") continue;
    const projectEntry =
      project?.entry ?? (typeof project?.project === "string" ? entryFor(project.project) : null);
    // An operations project may name a launch pad rather than a checkout; it
    // has no lanes and is not an error.
    if (!isInsideGitWorkTree(dir, { run })) continue;
    const listed = run("git", ["-C", dir, "worktree", "list", "--porcelain"]);
    if (listed === null || listed.status !== 0) {
      log(`lane closeout: cannot list the worktrees of ${dir}; left alone`);
      continue;
    }
    const laneRoot = join(dir, ".worktrees");
    // git prints resolved paths (`/var` → `/private/var` on macOS) and the
    // project directory may be named lexically; compare canonical forms.
    const laneRootCanonical = canonicalPath(laneRoot);
    const worktrees = parseWorktreeList(String(listed.stdout ?? "")).filter(
      (entry) => isUnder(canonicalPath(entry.path), laneRootCanonical) && isLoopBranch(entry.branch),
    );
    const registeredPaths = new Set(worktrees.map((entry) => canonicalPath(entry.path)));
    // Registrations this pass already judged by its own route (a pruned stale
    // entry falls out of `registeredPaths` and must not be judged twice).
    const seenPaths = new Set();

    for (const tree of worktrees) {
      if (isBusy(tree.path)) continue;
      if (typeof tree.locked === "string") {
        keep({ path: tree.path, branch: tree.branch, identifier: null, reason: `locked (${tree.locked})` });
        continue;
      }
      const record = recordForPath(tree.path);
      const identifier = record?.identifier ?? identifierForName(String(tree.branch).slice("lane/".length), identifiers);
      const task = identifier ? (byIdentifier.get(identifier) ?? null) : null;
      const state = cardState(task, identifier);
      const prunable = typeof tree.prunable === "string";
      const present = exists(tree.path);
      const usable = present && !prunable && isInsideGitWorkTree(tree.path, { run });
      const label = describe(tree.path, tree.branch, identifier, task);

      if (usable) {
        // The record phase owns a usable registered lane; a live or unknown
        // card's unrecorded lane is working state, not residue.
        if (record !== null) continue;
        if (state === CARD_STATE.LIVE || state === CARD_STATE.UNKNOWN) {
          keep({ path: tree.path, branch: tree.branch, identifier, reason: state === CARD_STATE.LIVE ? "a live card's lane" : "the card is unknown" });
          continue;
        }
        if (state === CARD_STATE.ABSENT) {
          const ageMs = laneAge(record, tree.path);
          if (ageMs === null || ageMs < orphanGraceMs) {
            keep({ path: tree.path, branch: tree.branch, identifier, reason: `orphan younger than ${Math.round(orphanGraceMs / 60_000)}m` });
            continue;
          }
        }
        const target = targetFor(dir, projectEntry);
        if (target.ok !== true) {
          keep({ path: tree.path, branch: tree.branch, identifier, reason: target.message });
          log(`lane closeout: kept ${label} — ${target.message}`);
          continue;
        }
        const onTarget = branchOnIntegration({ projectDir: dir, branch: tree.branch, into: target.ref, run });
        if (onTarget.ok !== true) {
          keep({ path: tree.path, branch: tree.branch, identifier, reason: onTarget.reason });
          log(`lane closeout: kept ${label} — ${onTarget.reason}`);
          continue;
        }
        const gone = removeWorkspace({
          workspace: {
            identifier,
            round: record?.round ?? 1,
            path: tree.path,
            branch: tree.branch,
            project_dir: dir,
          },
          run,
          into: target.ref,
        });
        if (gone.ok || gone.worktreeRemoved) {
          removed.push({ path: tree.path, branch: tree.branch, identifier, reason: `clean and merged into ${target.ref}` });
          log(`lane closeout: removed ${label} — clean and merged into ${target.ref}`);
        } else {
          keep({ path: tree.path, branch: tree.branch, identifier, reason: gone.reason });
          log(`lane closeout: kept ${label} — ${gone.reason}`);
        }
        continue;
      }

      // Half-cleaned: a prunable registration and/or a dangling directory. Its
      // committed work is the branch; only a proven merge makes it disposable.
      // The stale registration itself is unusable either way, so it is pruned
      // first; the directory and branch follow only after the merge is proven.
      if (prunable) {
        const prunedAdmin = run("git", ["-C", dir, "worktree", "prune"]);
        if (prunedAdmin !== null && prunedAdmin.status === 0) pruned.push({ path: tree.path, branch: tree.branch });
        registeredPaths.delete(canonicalPath(tree.path));
        seenPaths.add(canonicalPath(tree.path));
      }
      // The broken registration is repaired above either way, but the tree and
      // its branch are residue only when the card lets them go: a terminal card,
      // or a card confirmed gone and past the orphan grace. A live card's lane
      // is working state and an unknown card's is kept, exactly as the usable
      // branch above; the merge alone proves nothing about the card.
      const verdict = residueVerdict(state, laneAge(record, tree.path));
      if (!verdict.ok) {
        keep({ path: tree.path, branch: tree.branch, identifier, reason: verdict.reason });
        log(`lane closeout: kept ${label} — ${verdict.reason}`);
        continue;
      }
      const target = targetFor(dir, projectEntry);
      if (target.ok !== true) {
        keep({ path: tree.path, branch: tree.branch, identifier, reason: target.message });
        continue;
      }
      if (branchExists(dir, tree.branch)) {
        const onTarget = branchOnIntegration({ projectDir: dir, branch: tree.branch, into: target.ref, run });
        if (onTarget.ok !== true) {
          keep({ path: tree.path, branch: tree.branch, identifier, reason: onTarget.reason });
          log(`lane closeout: kept ${label} — ${onTarget.reason}`);
          continue;
        }
      }
      if (present) rm(tree.path, { recursive: true, force: true });
      if (branchExists(dir, tree.branch) && !deleteBranch(dir, tree.branch)) {
        // Git refused; the branch is reported instead of silently surviving, and
        // the branch pass retries it on a later patrol.
        keep({ path: null, branch: tree.branch, identifier, reason: "could not delete the merged branch" });
        log(`lane closeout: could not delete the merged lane branch ${tree.branch} — left for a later patrol`);
      }
      dropRecordFor(record);
      repaired.push({
        path: tree.path,
        branch: tree.branch,
        identifier,
        reason: prunable
          ? present
            ? "pruned a stale registration and removed its dangling directory"
            : "pruned a stale registration"
          : "removed a dangling lane directory",
      });
      log(`lane closeout: repaired ${label} — ${repaired.at(-1).reason}`);
    }

    // Directories git no longer lists at all. Only a lane marker (a `lane/`
    // branch, a registry record, or a card-identifier name) makes one a lane;
    // a human session tree is left alone.
    let names = [];
    try {
      names = readdir(laneRoot);
    } catch {
      names = [];
    }
    // Lane directories this pass found on disk. A branch whose directory is
    // still there belongs to the readdir pass's decision — that pass may be
    // keeping a live, unknown or young orphan lane, and the branch must not be
    // deleted behind its back.
    const laneDirs = new Set();
    for (const name of names) {
      if (name.startsWith(".")) continue;
      const path = join(laneRoot, name);
      if (registeredPaths.has(canonicalPath(path)) || seenPaths.has(canonicalPath(path))) continue;
      if (isBusy(path)) continue;
      let directory = false;
      try {
        directory = stat(path).isDirectory();
      } catch {
        directory = false;
      }
      if (!directory) continue;
      laneDirs.add(name);
      const branch = `lane/${name}`;
      const record = recordForPath(path) ?? records.find((entry) => entry.branch === branch) ?? null;
      const hasBranch = branchExists(dir, branch);
      const identifier = record?.identifier ?? identifierForName(name, identifiers);
      const task = identifier ? (byIdentifier.get(identifier) ?? null) : null;
      const state = cardState(task, identifier);
      const label = describe(path, hasBranch ? branch : null, identifier, task);
      // A worktree root carries its own `.git` link; a plain subdirectory of
      // the checkout has none, and `rev-parse --is-inside-work-tree` would
      // answer `true` for it by walking up to the project.
      const usable = exists(join(path, ".git")) && isInsideGitWorkTree(path, { run });
      if (usable) {
        // A healthy checkout outside the `lane/` namespace is a session tree;
        // it belongs to its human.
        keep({ path, branch: hasBranch ? branch : null, identifier, reason: "a worktree outside the lane namespace" });
        continue;
      }
      const provableCard =
        identifier !== null && (state === CARD_STATE.TERMINAL || state === CARD_STATE.ABSENT);
      const shell = !hasBranch && record === null && !provableCard && isLaneShell(name, path);
      if (shell) {
        // A shell carries no work at all — only the loop's process directory —
        // so its own age is the whole test.
        const ageMs = laneAge(record, path);
        if (ageMs === null) {
          keep({ path, branch: null, identifier, reason: "cannot read its age" });
          continue;
        }
        if (ageMs < orphanGraceMs) {
          keep({ path, branch: null, identifier, reason: `orphan younger than ${Math.round(orphanGraceMs / 60_000)}m` });
          continue;
        }
      } else if (!hasBranch && record === null && !provableCard) {
        keep({ path, branch: null, identifier, reason: "not a recognisable lane" });
        continue;
      } else {
        // Same card-state rule as the registered half-cleaned lanes: a live or
        // unknown card's directory is working state, an orphan keeps its grace.
        const verdict = residueVerdict(state, laneAge(record, path));
        if (!verdict.ok) {
          keep({ path, branch: hasBranch ? branch : null, identifier, reason: verdict.reason });
          log(`lane closeout: kept ${label} — ${verdict.reason}`);
          continue;
        }
      }
      const target = targetFor(dir, projectEntry);
      if (target.ok !== true) {
        keep({ path, branch: hasBranch ? branch : null, identifier, reason: target.message });
        log(`lane closeout: kept ${label} — ${target.message}`);
        continue;
      }
      if (hasBranch) {
        const onTarget = branchOnIntegration({ projectDir: dir, branch, into: target.ref, run });
        if (onTarget.ok !== true) {
          keep({ path, branch, identifier, reason: onTarget.reason });
          log(`lane closeout: kept ${label} — ${onTarget.reason}`);
          continue;
        }
      }
      rm(path, { recursive: true, force: true });
      if (hasBranch && !deleteBranch(dir, branch)) {
        keep({ path: null, branch, identifier, reason: "could not delete the merged branch" });
        log(`lane closeout: could not delete the merged lane branch ${branch} — left for a later patrol`);
      }
      dropRecordFor(record);
      repaired.push({
        path,
        branch: hasBranch ? branch : null,
        identifier,
        reason: hasBranch ? "removed a dangling lane directory" : "removed a leftover lane directory",
      });
      log(`lane closeout: repaired ${label} — ${repaired.at(-1).reason}`);
    }

    // Lane branches that outlived their worktree. A terminal or gone card's
    // merged branch is residue; an unmerged one is kept for its owner.
    const refs = run("git", ["-C", dir, "for-each-ref", "--format=%(refname:short)", "refs/heads/lane/"]);
    if (refs === null || refs.status !== 0) continue;
    const checkedOut = new Set(worktrees.map((tree) => tree.branch).filter(Boolean));
    const branches = String(refs.stdout ?? "")
      .split("\n")
      .map((line) => line.trim())
      .filter((line) => line !== "");
    for (const branch of branches) {
      if (checkedOut.has(branch)) continue;
      if (laneDirs.has(branch.slice("lane/".length))) continue;
      if (records.some((record) => record.branch === branch)) continue;
      const identifier = identifierForName(branch.slice("lane/".length), identifiers);
      const task = identifier ? (byIdentifier.get(identifier) ?? null) : null;
      const state = cardState(task, identifier);
      if (state !== CARD_STATE.TERMINAL && state !== CARD_STATE.ABSENT) continue;
      const target = targetFor(dir, projectEntry);
      if (target.ok !== true) continue;
      const onTarget = branchOnIntegration({ projectDir: dir, branch, into: target.ref, run });
      if (onTarget.ok !== true) {
        // An unmerged branch is the only copy of that work; it stays and is
        // reported with the card it belonged to.
        keep({ path: null, branch, identifier, reason: onTarget.reason });
        log(`lane closeout: kept branch ${branch} (card ${identifier}) — ${onTarget.reason}`);
        continue;
      }
      if (!deleteBranch(dir, branch)) {
        keep({ path: null, branch, identifier, reason: "could not delete the merged branch" });
        log(`lane closeout: could not delete the merged lane branch ${branch} — left for a later patrol`);
        continue;
      }
      removed.push({ path: null, branch, identifier, reason: `merged lane branch without a worktree` });
      log(`lane closeout: removed the leftover lane branch ${branch} (merged into ${target.ref})`);
    }
  }

  for (const identifier of dropped) removeWorkspaceRecord(stateDir, { identifier });
  return { removed, repaired, pruned, kept };
}
