/**
 * The loop's own `.meerkat/` directory and the clone-local git exclude.
 *
 * The board writes `.meerkat/<identifier>/card.md` into the project's working
 * tree and rewrites it from the event stream. A project that does not version
 * the directory should not see that bookkeeping as uncommitted work — and a
 * person should never have to add a `.gitignore` entry, commit, or run a sync
 * to make the product behave. So the first card write into an **untracked**
 * `.meerkat/` appends the whole directory to the clone's `info/exclude`.
 *
 * Four rules keep this ownership-honest:
 *
 *   * **Local only.** `info/exclude` is never committed and applies to every
 *     linked worktree of the clone. The board never writes the user's git
 *     history.
 *   * **A tracked directory is the project's choice.** If `git ls-files` names
 *     any path under the project's `.meerkat/`, the exclude is skipped: the
 *     project versioned it deliberately, and the landing's path exemption
 *     already keeps it from blocking.
 *   * **Idempotent.** An existing exact pattern is not appended twice, and an
 *     already-ignored directory (a `.gitignore` entry, an earlier run) is left
 *     alone.
 *   * **Best-effort.** The card write is the contract; the exclude is
 *     housekeeping. Every git/filesystem failure is a returned reason, never a
 *     thrown error, and the caller carries on.
 *
 * The git half is an injected `run` seam, like the orchestrator's workspace
 * module; the default spawns `git`. Node builtins only.
 */

import { mkdirSync, readFileSync, appendFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";

import { CARD_BRIEF_FILE, MEERKAT_PROCESS_DIR } from "./card-brief.mjs";

/** How long one git probe may take. The write path must not hang on a stale lock. */
export const RUNTIME_GIT_TIMEOUT_MS = 10_000;

/** The default git seam: spawn `git` and normalize the result. */
export function runGit(argv) {
  const result = spawnSync("git", argv, { encoding: "utf8", timeout: RUNTIME_GIT_TIMEOUT_MS });
  if (result.error !== undefined) return null;
  return { status: result.status ?? 1, stdout: result.stdout ?? "", stderr: result.stderr ?? "" };
}

/**
 * One probe per project per process. A watch or hub writes the same card many
 * times; the directory's tracked/ignored state does not change between those
 * writes, and three git processes per refresh would be pure overhead. Only a
 * finished verdict is cached — a transient failure is retried on the next
 * write. `resetRuntimeExcludeCache` exists for the tests and for a long-lived
 * caller that wants a fresh probe.
 */
const checked = new Set();

/** Forget every cached per-project verdict. */
export function resetRuntimeExcludeCache() {
  checked.clear();
}

/**
 * The project directory a card-brief path belongs to, or `null` when the path
 * is not the loop's own brief.
 *
 * Only `<project>/.meerkat/<identifier>/card.md` counts: `export md --out`
 * writes wherever the user asked, and that write must never edit a repository's
 * exclude.
 *
 * @param {string} file
 * @returns {string|null}
 */
export function runtimeProjectDir(file) {
  const path = String(file ?? "");
  if (path === "" || basename(path) !== CARD_BRIEF_FILE) return null;
  const taskDir = dirname(path);
  const processDir = dirname(taskDir);
  if (basename(processDir) !== MEERKAT_PROCESS_DIR) return null;
  if (taskDir === processDir || basename(taskDir) === ".") return null;
  const projectDir = dirname(processDir);
  return projectDir === "" || projectDir === processDir ? null : projectDir;
}

/** A repo-root-relative path with forward slashes, as `info/exclude` wants it. */
function excludePattern(repoRoot, projectDir) {
  const rel = relative(repoRoot, join(projectDir, MEERKAT_PROCESS_DIR));
  if (rel === "" || rel === ".." || rel.startsWith(`..${sep}`) || isAbsolute(rel)) return null;
  return `${rel.split(sep).join("/")}/`;
}

/** `{ok:false}` for a git read that could not answer. */
function unreadable(what, result) {
  return {
    ok: false,
    added: false,
    reason: "unreadable",
    error: `${what} unreadable${result?.stderr ? `: ${String(result.stderr).trim()}` : ""}`,
  };
}

/**
 * Ensure the project's `.meerkat/` is excluded from `git status`, when the
 * project does not version it.
 *
 * @param {{
 *   projectDir: string,
 *   run?: (cmd: string, argv: string[]) => ({status: number, stdout: string, stderr: string}|null),
 *   readFile?: (path: string, encoding: string) => string,
 *   appendFile?: (path: string, text: string) => void,
 *   mkdir?: (path: string, options: object) => void,
 * }} input
 * @returns {{ok: boolean, added: boolean, reason: string, pattern?: string, path?: string, error?: string}}
 */
export function ensureRuntimeExcluded(input) {
  const projectDir = String(input?.projectDir ?? "").trim();
  if (projectDir === "") return { ok: true, added: false, reason: "no-project-dir" };
  const run = typeof input.run === "function" ? input.run : runGit;
  const readFile = typeof input.readFile === "function" ? input.readFile : readFileSync;
  const appendFile = typeof input.appendFile === "function" ? input.appendFile : appendFileSync;
  const mkdir = typeof input.mkdir === "function" ? input.mkdir : mkdirSync;

  const key = resolve(projectDir);
  if (checked.has(key)) return { ok: true, added: false, reason: "cached" };

  const top = run("git", ["-C", projectDir, "rev-parse", "--show-toplevel"]);
  if (top === null || top.status !== 0) return { ok: true, added: false, reason: "not-git" };
  const repoRoot = String(top.stdout ?? "").trim();
  if (repoRoot === "") return { ok: true, added: false, reason: "not-git" };
  const pattern = excludePattern(repoRoot, projectDir);
  if (pattern === null) return { ok: true, added: false, reason: "outside-repo" };

  const tracked = run("git", ["-C", projectDir, "ls-files", "--", MEERKAT_PROCESS_DIR]);
  if (tracked === null || tracked.status !== 0) {
    return { ...unreadable("tracked paths", tracked), added: false };
  }
  if (String(tracked.stdout ?? "").trim() !== "") {
    checked.add(key);
    return { ok: true, added: false, reason: "tracked" };
  }

  const ignored = run("git", ["-C", projectDir, "check-ignore", "-q", MEERKAT_PROCESS_DIR]);
  if (ignored !== null && ignored.status === 0) {
    checked.add(key);
    return { ok: true, added: false, reason: "ignored" };
  }

  const common = run("git", ["-C", projectDir, "rev-parse", "--path-format=absolute", "--git-common-dir"]);
  if (common === null || common.status !== 0) {
    return { ...unreadable("the common git directory", common), added: false };
  }
  const commonDir = String(common.stdout ?? "").trim();
  if (commonDir === "") return { ok: false, added: false, reason: "unreadable", error: "empty common dir" };

  const excludePath = join(commonDir, "info", "exclude");
  let existing = "";
  try {
    existing = String(readFile(excludePath, "utf8"));
  } catch (error) {
    if (error?.code !== "ENOENT") {
      return { ok: false, added: false, reason: "read-failed", error: String(error?.message ?? error) };
    }
  }
  const lines = existing.split(/\r?\n/);
  if (lines.some((line) => line.trim() === pattern)) {
    checked.add(key);
    return { ok: true, added: false, reason: "excluded", pattern, path: excludePath };
  }

  try {
    mkdir(join(commonDir, "info"), { recursive: true });
    const separator = existing === "" || existing.endsWith("\n") ? "" : "\n";
    appendFile(excludePath, `${separator}${pattern}\n`);
  } catch (error) {
    return { ok: false, added: false, reason: "write-failed", error: String(error?.message ?? error) };
  }
  checked.add(key);
  return { ok: true, added: true, reason: "added", pattern, path: excludePath };
}
