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

import { join, posix, win32 } from "node:path";

import { normalizePathForCompare, pathsEqual } from "./fs-atomic.mjs";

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

const WORKTREE_RULES_SEGMENTS = ["docs", "agents", "branch-worktree-workflow.md"];
const LEGACY_WORKTREE_RULES_SEGMENTS = ["docs", "agents", "worktrees.md"];
const WORKTREE_SCOPE_SEGMENTS = ["docs", "agents", "worktree-scope.json"];

/** Paths inside the primary checkout that a session may still write. */
const EXEMPT_PREFIX_SEGMENTS = [
  [".worktrees"],
  [".meerkat"],
  [".claude"],
  [".git"],
  ["node_modules"],
  ["coverage"],
  ["dist"],
  ["web", "dist"],
];

/** The paths a session may edit in place: the opt-out switch itself. */
const EXEMPT_PATH_SEGMENTS = [WORKTREE_RULES_SEGMENTS, LEGACY_WORKTREE_RULES_SEGMENTS];

/** A shell command that intends to write; best-effort, not a parser. */
const POSIX_WRITE_COMMAND =
  /(^|[\s;&|(])(?:sed\s+-i|perl\s+-i|tee\b|cp\b|mv\b|rm\b|mkdir\b|rmdir\b|touch\b|chmod\b|chown\b|ln\b|truncate\b|dd\b|patch\b|git\s+(?:apply|restore|checkout\s+--|reset\s+--hard|clean\s+-[A-Za-z]*f)|>>?)/;

/** Common Windows cmd.exe and PowerShell commands that modify the filesystem. */
const WIN32_WRITE_COMMAND =
  /(?:^|[;&|(]\s*)(?:(?:cmd(?:\.exe)?\s+(?:\/[a-z]\s+)*|powershell(?:\.exe)?\s+(?:-[a-z]+\s+)*))?(?:del|erase|copy|xcopy|robocopy|move|ren|rename|md|rd|mklink|new-item|set-content|add-content|out-file|remove-item|copy-item|move-item|rename-item|clear-content)(?:\.exe)?\b/i;

function isWriteCommand(command) {
  return POSIX_WRITE_COMMAND.test(command) || WIN32_WRITE_COMMAND.test(command);
}

function pathApi(platform = process.platform) {
  return platform === "win32" ? win32 : posix;
}

/** `{decision:"allow"}` with a diagnostic reason. */
function allow(reason) {
  return { decision: "allow", reason };
}

/** A positive match; the adapter turns this into its runtime's deny shape. */
function deny(reason, target) {
  return { decision: "deny", reason, target };
}

/** Resolve a tool path against the session cwd. */
function absolute(cwd, path, platform = process.platform) {
  const api = pathApi(platform);
  const value = String(path);
  return api.isAbsolute(value) ? api.resolve(value) : api.resolve(String(cwd), value);
}

/**
 * The physical path of `path`, tolerating one that does not exist yet (a new
 * file): resolve its parent and re-attach the name. macOS resolves `/var` to
 * `/private/var`, so comparing a payload's literal path with git's answer
 * without this step lets a real write slip through as "outside the checkout".
 */
function physical(path, realpath, platform = process.platform) {
  const api = pathApi(platform);
  const value = api.resolve(String(path));
  try {
    return api.resolve(realpath(value));
  } catch {
    try {
      return api.join(api.resolve(realpath(api.dirname(value))), api.basename(value));
    } catch {
      return value;
    }
  }
}

/** Is `path` equal to or under `parent`? */
function within(path, parent, platform = process.platform) {
  const api = pathApi(platform);
  const child = normalizePathForCompare(api.resolve(path), platform);
  const root = normalizePathForCompare(api.resolve(parent), platform);
  if (child === root) return true;
  const prefix = root.endsWith(api.sep) ? root : `${root}${api.sep}`;
  return child.startsWith(prefix);
}

/** A repo-relative directory prefix, or null when the entry is not one. */
function freePath(value) {
  if (typeof value !== "string") return null;
  const raw = value.trim();
  if (raw === "" || posix.isAbsolute(raw) || win32.isAbsolute(raw)) return null;
  const segments = raw.split(/[/\\]+/).filter((segment) => segment !== "" && segment !== ".");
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
export function guardScope({ root, exists, readFile = null, platform = process.platform }) {
  const api = pathApi(platform);
  const scopeRel = api.join(...WORKTREE_SCOPE_SEGMENTS);
  const scopePath = api.join(root, ...WORKTREE_SCOPE_SEGMENTS);
  const invalid = (problem) => ({ armed: false, source: "scope", free: [], problem });

  if (exists(scopePath) !== true) {
    const armed =
      exists(api.join(root, ...WORKTREE_RULES_SEGMENTS)) === true ||
      exists(api.join(root, ...LEGACY_WORKTREE_RULES_SEGMENTS)) === true;
    return { armed, source: armed ? "page" : "none", free: [], problem: null };
  }
  if (typeof readFile !== "function") return invalid(`${scopeRel} is unreadable`);

  let text;
  try {
    text = readFile(scopePath);
  } catch {
    return invalid(`${scopeRel} is unreadable`);
  }
  let parsed;
  try {
    parsed = JSON.parse(String(text));
  } catch {
    return invalid(`${scopeRel} is not JSON`);
  }
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
    return invalid(`${scopeRel} must be an object`);
  }
  if (typeof parsed.enforce !== "boolean") {
    return invalid(`${scopeRel} needs "enforce": true|false`);
  }
  const entries = parsed.free === undefined ? [] : parsed.free;
  if (!Array.isArray(entries)) {
    return invalid(`${scopeRel} "free" must be a list of relative paths`);
  }
  const free = [];
  for (const entry of entries) {
    const normalized = freePath(entry);
    if (normalized === null) {
      return invalid(`${scopeRel} "free" names '${String(entry)}', not a repo-relative path`);
    }
    free.push(normalized);
  }
  return { armed: parsed.enforce, source: "scope", free, problem: null };
}

/** A path the guard lets through even inside the primary checkout. */
function exempt(root, path, free = [], platform = process.platform) {
  const api = pathApi(platform);
  const absolutePath = api.resolve(path);
  // The scope file is checked before every prefix: an exempt path or a free
  // prefix that covered it would let a guarded session rewrite its own scope
  // and disarm the guard. Rule pages stay in EXEMPT_PATHS; this file does not.
  if (pathsEqual(absolutePath, api.resolve(root, ...WORKTREE_SCOPE_SEGMENTS), platform)) return false;
  for (const segments of EXEMPT_PATH_SEGMENTS) {
    if (pathsEqual(absolutePath, api.resolve(root, ...segments), platform)) return true;
  }
  for (const segments of EXEMPT_PREFIX_SEGMENTS) {
    if (within(absolutePath, api.resolve(root, ...segments), platform)) return true;
  }
  for (const name of free) {
    if (within(absolutePath, api.resolve(root, ...name.split("/")), platform)) return true;
  }
  return false;
}

/**
 * Inspect path-like arguments of a shell command: collect absolute paths and
 * detect whether any non-flag relative path argument is also present (so
 * `copy C:\tmp\a.txt src\a.txt` in a protected cwd is not mistaken for an
 * outside-only command).
 *
 * @param {string} command
 * @param {string} platform
 * @returns {{absolutePaths: string[], hasRelativeTarget: boolean}}
 */
function inspectShellTargets(command, platform) {
  const api = pathApi(platform);
  const isWin = platform === "win32";
  const isAbs = (token) => (isWin ? /^(?:[A-Za-z]:[/\\]|\\\\)/.test(token) : api.isAbsolute(token));
  const isFlag = (token) =>
    token.startsWith("-") || (isWin && /^\/[A-Za-z0-9:?+-]+$/.test(token));

  // Tokenize respecting single/double quotes.
  const tokens = [];
  for (const match of command.matchAll(/"([^"]*)"|'([^']*)'|([^\s;&|<>]+)/g)) {
    const raw = match[1] ?? match[2] ?? match[3] ?? "";
    if (raw !== "") tokens.push(raw);
  }

  const absolutePaths = [];
  let hasRelativeTarget = false;
  // Index 0 is the command verb; inspect its arguments.
  for (let index = 1; index < tokens.length; index += 1) {
    const token = tokens[index];
    if (isAbs(token)) {
      absolutePaths.push(token);
      continue;
    }
    if (!isFlag(token)) {
      hasRelativeTarget = true;
    }
  }
  return { absolutePaths, hasRelativeTarget };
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
  platform = process.platform,
  realpath = (path) => pathApi(platform).resolve(String(path)),
}) {
  if (!GUARD_RUNTIMES.includes(runtime)) {
    return allow(`unknown runtime '${runtime}'`);
  }
  const action = normalizeAction(runtime, payload);
  if (action === null) return allow("not a write action");

  const api = pathApi(platform);
  const baseCwd = physical(cwd, realpath, platform);
  const top = run("git", ["-C", baseCwd, "rev-parse", "--show-toplevel"]);
  if (top === null || top.status !== 0) return allow("not a git checkout");
  const rootRaw = String(top.stdout ?? "").trim();
  if (rootRaw === "") return allow("no checkout root");
  const root = physical(rootRaw, realpath, platform);
  if (root === "") return allow("no checkout root");

  // A linked worktree is the isolated place the rule asks for.
  const gitDir = run("git", ["-C", baseCwd, "rev-parse", "--git-dir"]);
  const commonDir = run("git", ["-C", baseCwd, "rev-parse", "--git-common-dir"]);
  if (
    gitDir !== null &&
    commonDir !== null &&
    gitDir.status === 0 &&
    commonDir.status === 0 &&
    !pathsEqual(
      physical(api.resolve(baseCwd, String(gitDir.stdout ?? "").trim()), realpath, platform),
      physical(api.resolve(baseCwd, String(commonDir.stdout ?? "").trim()), realpath, platform),
      platform,
    )
  ) {
    return allow("already in a linked worktree");
  }

  const scope = guardScope({ root, exists, readFile, platform });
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
      const target = physical(absolute(baseCwd, path, platform), realpath, platform);
      if (within(target, root, platform) && !exempt(root, target, scope.free, platform)) {
        return deny(denyReason({ root, target }), target);
      }
    }
    return allow("outside the protected checkout");
  }

  if (isWriteCommand(action.command)) {
    // A write-like command is denied when its cwd is inside the protected
    // checkout, unless every absolute path it names is exempt. A relative path
    // can only resolve under cwd, so cwd decides. A free-zone cwd licenses
    // relative writes only: an absolute path into the protected area is still
    // denied.
    const inCheckout = within(baseCwd, root, platform);
    const protectedCwd = inCheckout && !exempt(root, baseCwd, scope.free, platform);
    const { absolutePaths: rawAbsPaths, hasRelativeTarget } = inspectShellTargets(action.command, platform);
    const absolutePaths = rawAbsPaths.map((candidate) => physical(candidate, realpath, platform));
    // The scope-file rule the edit arm follows: an absolute path that resolves
    // to it is denied from any cwd, and a free cwd does not license a relative
    // write named after it. Best-effort, like the rest of the shell arm.
    const scopeTarget = api.resolve(root, ...WORKTREE_SCOPE_SEGMENTS);
    if (absolutePaths.some((path) => pathsEqual(path, scopeTarget, platform))) {
      return deny(denyReason({ root, target: scopeTarget }), scopeTarget);
    }
    const scopeName = WORKTREE_SCOPE_SEGMENTS[WORKTREE_SCOPE_SEGMENTS.length - 1];
    if (
      inCheckout &&
      !protectedCwd &&
      normalizePathForCompare(action.command, platform).includes(
        normalizePathForCompare(scopeName, platform),
      )
    ) {
      return deny(denyReason({ root, target: scopeTarget }), scopeTarget);
    }
    const outsideOnly =
      !hasRelativeTarget &&
      absolutePaths.length > 0 &&
      absolutePaths.every((path) => !within(path, root, platform) || exempt(root, path, scope.free, platform));
    const protectedAbsolute = absolutePaths.some(
      (path) => within(path, root, platform) && !exempt(root, path, scope.free, platform),
    );
    if ((protectedCwd && !outsideOnly) || (inCheckout && !protectedCwd && protectedAbsolute)) {
      return deny(denyReason({ root, target: action.command }), action.command);
    }
  }
  return allow("not a write-like shell command");
}
