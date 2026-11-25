/**
 * The worktree guard: one policy for every agent runtime.
 *
 * The loop never starts a worker in the primary checkout, so it needs no guard.
 * A human session can, and different runtimes expose different interception
 * points — Claude and Codex have `PreToolUse`, pi has `tool_call`. This module
 * is the shared decision; each runtime adapter is a thin translator.
 *
 * The policy is deliberately small and honest:
 *
 *   * a project opts in by carrying `docs/agents/branch-worktree-workflow.md`
 *     (or the page's former name, so a project that has not renamed it keeps
 *     its guard);
 *   * when the project carries `docs/agents/worktree-scope.json`, that file
 *     decides instead: `enforce:false` disarms the project, and `free` names
 *     the subtrees that stay writable (a mixed-process repository);
 *   * a linked worktree (`.worktrees/<slug>`) is already isolated — allow;
 *   * a write/edit in the protected primary checkout is denied with the exact
 *     recovery command;
 *   * the scope file is never a writable target — not by its own exemption and
 *     not through any free prefix, which would let a guarded session disarm the
 *     guard that protects the checkout;
 *   * shell text is inspected best-effort. This is a guardrail, not a sandbox:
 *     `bash -c`, scripts, `eval`, `xargs` and a solver's own Node process can
 *     bypass it. Codex's `workspace-write` sandbox and a container are the real
 *     boundaries; the guard's job is to stop the ordinary mistake.
 *
 * Decisions are pure; git and the filesystem are injected. A failure to answer
 * (no git, unreadable payload) fails **open** and says so — a broken guard must
 * not brick a session. Only a positive match denies.
 */

import { basename, dirname, isAbsolute, join, resolve, sep } from "node:path";

export const GUARD_RUNTIMES = Object.freeze(["claude", "codex", "pi"]);

/** The project's opt-in marker. */
export const WORKTREE_RULES_FILE = join("docs", "agents", "branch-worktree-workflow.md");

/** The marker's former name; honoured so an unrenamed project keeps its guard. */
export const LEGACY_WORKTREE_RULES_FILE = join("docs", "agents", "worktrees.md");

/**
 * The project's scope switch, when it carries one. It decides arming and the
 * free subtrees; an absent file keeps the page-as-marker behaviour.
 */
export const WORKTREE_SCOPE_FILE = join("docs", "agents", "worktree-scope.json");

/** Paths inside the primary checkout that a session may still write. */
const EXEMPT_PREFIXES = [
  ".worktrees",
  ".meerkat",
  ".claude",
  ".git",
  "node_modules",
  "coverage",
  "dist",
  join("web", "dist"),
];

/** The paths a session may edit in place: the opt-out switch itself. */
const EXEMPT_PATHS = [WORKTREE_RULES_FILE, LEGACY_WORKTREE_RULES_FILE];

/** A shell command that intends to write; best-effort, not a parser. */
const WRITE_COMMAND =
  /(^|[\s;&|(])(?:sed\s+-i|perl\s+-i|tee\b|cp\b|mv\b|rm\b|mkdir\b|rmdir\b|touch\b|chmod\b|chown\b|ln\b|truncate\b|dd\b|patch\b|git\s+(?:apply|restore|checkout\s+--|reset\s+--hard|clean\s+-[A-Za-z]*f)|>>?)/;

/** `{decision:"allow"}` with a diagnostic reason. */
function allow(reason) {
  return { decision: "allow", reason };
}

/** A positive match; the adapter turns this into its runtime's deny shape. */
function deny(reason, target) {
  return { decision: "deny", reason, target };
}

/** Resolve a tool path against the session cwd. */
function absolute(cwd, path) {
  return isAbsolute(String(path)) ? resolve(String(path)) : resolve(String(cwd), String(path));
}

/**
 * The physical path of `path`, tolerating one that does not exist yet (a new
 * file): resolve its parent and re-attach the name. macOS resolves `/var` to
 * `/private/var`, so comparing a payload's literal path with git's answer
 * without this step lets a real write slip through as "outside the checkout".
 */
function physical(path, realpath) {
  const value = resolve(String(path));
  try {
    return resolve(realpath(value));
  } catch {
    try {
      return join(resolve(realpath(dirname(value))), basename(value));
    } catch {
      return value;
    }
  }
}

/** Is `path` equal to or under `parent`? */
function within(path, parent) {
  const child = resolve(path);
  const root = resolve(parent);
  return child === root || child.startsWith(`${root}${sep}`);
}

/** A repo-relative directory prefix, or null when the entry is not one. */
function freePath(value) {
  if (typeof value !== "string") return null;
  const raw = value.trim();
  if (raw === "" || isAbsolute(raw)) return null;
  const segments = raw.split("/").filter((segment) => segment !== "" && segment !== ".");
  if (segments.length === 0 || segments.includes("..")) return null;
  return segments.join("/");
}

/**
 * The project's guard scope. `exists` and `readFile` are injected so the
 * decision stays pure. An unreadable or invalid scope file fails open: the
 * guard's only positive match is a policy it can read.
 *
 * @returns {{armed: boolean, source: "scope"|"page"|"none", free: string[],
 *   problem: string|null}}
 */
export function guardScope({ root, exists, readFile = null }) {
  const scopePath = join(root, WORKTREE_SCOPE_FILE);
  const invalid = (problem) => ({ armed: false, source: "scope", free: [], problem });

  if (exists(scopePath) !== true) {
    const armed =
      exists(join(root, WORKTREE_RULES_FILE)) === true ||
      exists(join(root, LEGACY_WORKTREE_RULES_FILE)) === true;
    return { armed, source: armed ? "page" : "none", free: [], problem: null };
  }
  if (typeof readFile !== "function") return invalid(`${WORKTREE_SCOPE_FILE} is unreadable`);

  let text;
  try {
    text = readFile(scopePath);
  } catch {
    return invalid(`${WORKTREE_SCOPE_FILE} is unreadable`);
  }
  let parsed;
  try {
    parsed = JSON.parse(String(text));
  } catch {
    return invalid(`${WORKTREE_SCOPE_FILE} is not JSON`);
  }
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
    return invalid(`${WORKTREE_SCOPE_FILE} must be an object`);
  }
  if (typeof parsed.enforce !== "boolean") {
    return invalid(`${WORKTREE_SCOPE_FILE} needs "enforce": true|false`);
  }
  const entries = parsed.free === undefined ? [] : parsed.free;
  if (!Array.isArray(entries)) {
    return invalid(`${WORKTREE_SCOPE_FILE} "free" must be a list of relative paths`);
  }
  const free = [];
  for (const entry of entries) {
    const normalized = freePath(entry);
    if (normalized === null) {
      return invalid(`${WORKTREE_SCOPE_FILE} "free" names '${String(entry)}', not a repo-relative path`);
    }
    free.push(normalized);
  }
  return { armed: parsed.enforce, source: "scope", free, problem: null };
}

/** A path the guard lets through even inside the primary checkout. */
function exempt(root, path, free = []) {
  const absolutePath = resolve(path);
  // The scope file is checked before every prefix: an exempt path or a free
  // prefix that covered it would let a guarded session rewrite its own scope
  // and disarm the guard. Rule pages stay in EXEMPT_PATHS; this file does not.
  if (absolutePath === resolve(root, WORKTREE_SCOPE_FILE)) return false;
  for (const name of EXEMPT_PATHS) {
    if (absolutePath === resolve(root, name)) return true;
  }
  for (const name of EXEMPT_PREFIXES) {
    if (within(absolutePath, resolve(root, name))) return true;
  }
  for (const name of free) {
    if (within(absolutePath, resolve(root, name))) return true;
  }
  return false;
}

/**
 * Normalize a runtime payload to `{kind:"edit", paths}` or `{kind:"shell",
 * command}`. Unknown tools are `null` (allow).
 */
export function normalizeAction(runtime, payload) {
  const tool = String(payload?.tool_name ?? payload?.toolName ?? "");
  const input = payload?.tool_input ?? payload?.input ?? {};

  if (runtime === "claude") {
    if (["Edit", "Write", "MultiEdit", "NotebookEdit"].includes(tool)) {
      const path = input.file_path ?? input.notebook_path ?? null;
      return path === null ? null : { kind: "edit", paths: [String(path)] };
    }
    if (tool === "Bash") {
      return typeof input.command === "string" ? { kind: "shell", command: input.command } : null;
    }
    if (tool === "EnterWorktree") {
      return { kind: "enter", path: typeof input.path === "string" ? input.path : null };
    }
    return null;
  }

  if (runtime === "codex") {
    if (tool === "apply_patch" || tool === "Edit" || tool === "Write") {
      const paths = [];
      if (typeof input.file_path === "string") paths.push(input.file_path);
      if (typeof input.path === "string") paths.push(input.path);
      // `apply_patch` carries a patch document, not a path field.
      if (typeof input.input === "string") {
        for (const match of input.input.matchAll(/^\*\*\* (?:Update|Add|Delete) File: (.+)$/gm)) {
          paths.push(match[1].trim());
        }
        for (const match of input.input.matchAll(/^\*\*\* Move to: (.+)$/gm)) {
          paths.push(match[1].trim());
        }
      }
      if (typeof input.patch === "string") {
        for (const match of input.patch.matchAll(/^\*\*\* (?:Update|Add|Delete) File: (.+)$/gm)) {
          paths.push(match[1].trim());
        }
      }
      return paths.length === 0 ? null : { kind: "edit", paths };
    }
    if (tool === "Bash") {
      return typeof input.command === "string" ? { kind: "shell", command: input.command } : null;
    }
    return null;
  }

  if (runtime === "pi") {
    if (tool === "edit" || tool === "write") {
      const path = input.path ?? input.file_path ?? null;
      return path === null ? null : { kind: "edit", paths: [String(path)] };
    }
    if (tool === "bash") {
      return typeof input.command === "string" ? { kind: "shell", command: input.command } : null;
    }
    return null;
  }

  return null;
}

/** The recovery text every deny carries. */
export function denyReason({ root, target }) {
  const tree = join(root, ".worktrees", "<slug>");
  return (
    `BLOCKED: ${target} would write to the primary checkout ${root}.\n` +
    `This project enforces worktrees. Create and enter one first:\n` +
    `  taskctl worktree create <slug>\n` +
    `  Claude: EnterWorktree({path: "${tree}"})\n` +
    `  Codex:  codex -C "${tree}"\n` +
    `  pi:     cd "${tree}" && pi\n` +
    `Do not bypass this with Bash or a Node script.`
  );
}

/** The reason for refusing a native `EnterWorktree` that would create its own root. */
export function enterReason({ root }) {
  const tree = join(root, ".worktrees", "<slug>");
  return (
    `BLOCKED: creating a native worktree is disabled for this project.\n` +
    `Use the project's root and base so the session and the loop agree:\n` +
    `  taskctl worktree create <slug>\n` +
    `  EnterWorktree({path: "${tree}"})`
  );
}

/**
 * Decide one tool call.
 *
 * @param {{
 *   runtime: string,
 *   payload: object,
 *   cwd: string,
 *   run: Function,
 *   exists: Function,
 *   readFile?: Function,
 *   realpath: (path: string) => string,
 * }} input
 * @returns {{decision: "allow"|"deny", reason: string, target?: string}}
 */
export function decideGuard({
  runtime,
  payload,
  cwd,
  run,
  exists,
  readFile = null,
  realpath = (path) => resolve(String(path)),
}) {
  if (!GUARD_RUNTIMES.includes(runtime)) {
    return allow(`unknown runtime '${runtime}'`);
  }
  const action = normalizeAction(runtime, payload);
  if (action === null) return allow("not a write action");

  const baseCwd = physical(cwd, realpath);
  const top = run("git", ["-C", baseCwd, "rev-parse", "--show-toplevel"]);
  if (top === null || top.status !== 0) return allow("not a git checkout");
  const root = physical(String(top.stdout ?? "").trim(), realpath);
  if (root === "") return allow("no checkout root");

  // A linked worktree is the isolated place the rule asks for.
  const gitDir = run("git", ["-C", baseCwd, "rev-parse", "--git-dir"]);
  const commonDir = run("git", ["-C", baseCwd, "rev-parse", "--git-common-dir"]);
  if (
    gitDir !== null &&
    commonDir !== null &&
    gitDir.status === 0 &&
    commonDir.status === 0 &&
    physical(resolve(baseCwd, String(gitDir.stdout ?? "").trim()), realpath) !==
      physical(resolve(baseCwd, String(commonDir.stdout ?? "").trim()), realpath)
  ) {
    return allow("already in a linked worktree");
  }

  const scope = guardScope({ root, exists, readFile });
  if (!scope.armed) {
    if (scope.problem !== null) return allow(scope.problem);
    if (scope.source === "scope") return allow("the project's worktree scope disarms the guard");
    return allow("the project declares no worktree rules");
  }

  if (action.kind === "enter") {
    // A path switches into a tree the project (or the tool) already made; a
    // name would create Claude's own `.claude/worktrees/` root instead.
    return action.path !== null
      ? allow("entering an existing worktree")
      : deny(enterReason({ root }), "EnterWorktree");
  }

  if (action.kind === "edit") {
    for (const path of action.paths) {
      const target = physical(absolute(baseCwd, path), realpath);
      if (within(target, root) && !exempt(root, target, scope.free)) {
        return deny(denyReason({ root, target }), target);
      }
    }
    return allow("outside the protected checkout");
  }

  if (WRITE_COMMAND.test(action.command)) {
    // A write-like command is denied when its cwd is inside the protected
    // checkout, unless every absolute path it names is exempt. A relative path
    // can only resolve under cwd, so cwd decides. A free-zone cwd licenses
    // relative writes only: an absolute path into the protected area is still
    // denied.
    const inCheckout = within(baseCwd, root);
    const protectedCwd = inCheckout && !exempt(root, baseCwd, scope.free);
    const absolutePaths = [...action.command.matchAll(/(?:^|\s)(\/[^\s;&|]+)/g)].map((match) =>
      physical(match[1], realpath),
    );
    // The scope-file rule the edit arm follows: an absolute path that resolves
    // to it is denied from any cwd, and a free cwd does not license a relative
    // write named after it. Best-effort, like the rest of the shell arm.
    const scopeTarget = resolve(root, WORKTREE_SCOPE_FILE);
    if (absolutePaths.some((path) => path === scopeTarget)) {
      return deny(denyReason({ root, target: scopeTarget }), scopeTarget);
    }
    if (inCheckout && !protectedCwd && action.command.includes(basename(WORKTREE_SCOPE_FILE))) {
      return deny(denyReason({ root, target: scopeTarget }), scopeTarget);
    }
    const outsideOnly =
      absolutePaths.length > 0 &&
      absolutePaths.every((path) => !within(path, root) || exempt(root, path, scope.free));
    const protectedAbsolute = absolutePaths.some(
      (path) => within(path, root) && !exempt(root, path, scope.free),
    );
    if ((protectedCwd && !outsideOnly) || (inCheckout && !protectedCwd && protectedAbsolute)) {
      return deny(denyReason({ root, target: action.command }), action.command);
    }
  }
  return allow("not a write-like shell command");
}
