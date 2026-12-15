/**
 * Pure Node.js installer orchestrator — single cross-platform implementation
 * replacing `install.sh`, `_common.sh`, `server.sh`, `claude.sh`, `codex.sh`,
 * `pi.sh`, `antigravity.sh`, and `skill-host.sh`.
 *
 * Uses only Node >= 22 builtins and local installer/foundation modules: no
 * `bash`, `cp -R`, `ln -s`, `stat`, `mktemp`, `sed`, `tr`, `nproc`, or `sysctl`.
 */

import { spawnSync } from "node:child_process";
import {
  accessSync,
  chmodSync,
  constants,
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { availableParallelism, homedir } from "node:os";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import {
  LOOP_ACTOR_KINDS,
  actorKindDescriptor,
  isLoopActorKind,
  isSkillHostTarget,
} from "../../../src/foundation/actor-kinds.mjs";
import { DATA_DIR_ENV, DB_FILENAME, DB_PATH_ENV } from "../../../src/foundation/constants.mjs";
import { parseEnvText } from "../../../src/foundation/env-file.mjs";
import {
  normalizePathForCompare,
  pathsEqual,
  renameSyncWithRetry,
} from "../../../src/foundation/fs-atomic.mjs";
import { readRoleCatalog } from "../../../src/foundation/role-catalog-file.mjs";
import { cmdMergeSettings, cmdSnippet, render, writeFileIdempotent } from "./apply.mjs";
import { resolveDoubaoProfile } from "./doubao-profile.mjs";
import { portPreflight } from "./port-preflight.mjs";
import { installServer, launcherFileName } from "./server-install.mjs";
import {
  BOARD_SKILL,
  CHAT_SKILL,
  DIRECTOR_SKILL,
  existsOrSymlink,
  installSkill,
  installTeamSkills,
  isSymlink,
  legacyBoardSkillNames,
  roleSkillNames,
  runProjectMapMigration,
} from "./skills.mjs";
import { isoDurationFromSeconds } from "./supervisor.mjs";
import { pathDelimiterFor, unitPath } from "./unit-path.mjs";
import { createLineReader, runWizard, wizardShouldRun } from "./wizard.mjs";

const LIB_DIR = dirname(fileURLToPath(import.meta.url));
export const REPO_ROOT = resolve(LIB_DIR, "../../..");
const TEMPLATES_DIR = resolve(LIB_DIR, "../templates");

const INT64_MAX = 9223372036854775807n;

const LEGACY_STATE_FILES = Object.freeze([
  "sessions.state.json",
  "cards.queue.json",
  "supervisor.state.json",
  "workspaces.json",
]);

const SCHED_TEMPLATES = Object.freeze([
  ["scheduling/launchd/com.meerkat-taskpanel.ping.plist", "launchd/com.meerkat-taskpanel.ping.plist"],
  ["scheduling/launchd/com.meerkat-taskpanel.continue.plist", "launchd/com.meerkat-taskpanel.continue.plist"],
  ["scheduling/launchd/com.meerkat-taskpanel.subscribe.plist", "launchd/com.meerkat-taskpanel.subscribe.plist"],
  ["scheduling/launchd/com.meerkat-taskpanel.session.plist", "launchd/com.meerkat-taskpanel.session.plist"],
  ["scheduling/systemd/meerkat-taskpanel-ping.service", "systemd/meerkat-taskpanel-ping.service"],
  ["scheduling/systemd/meerkat-taskpanel-ping.timer", "systemd/meerkat-taskpanel-ping.timer"],
  ["scheduling/systemd/meerkat-taskpanel-continue.service", "systemd/meerkat-taskpanel-continue.service"],
  ["scheduling/systemd/meerkat-taskpanel-continue.timer", "systemd/meerkat-taskpanel-continue.timer"],
  ["scheduling/systemd/meerkat-taskpanel-subscribe.service", "systemd/meerkat-taskpanel-subscribe.service"],
  ["scheduling/systemd/meerkat-taskpanel-session.service", "systemd/meerkat-taskpanel-session.service"],
  ["scheduling/cron/meerkat-taskpanel.cron", "cron/meerkat-taskpanel.cron"],
  ["scheduling/schtasks/meerkat-taskpanel-ping.xml", "schtasks/meerkat-taskpanel-ping.xml"],
  ["scheduling/schtasks/meerkat-taskpanel-continue.xml", "schtasks/meerkat-taskpanel-continue.xml"],
  ["scheduling/schtasks/meerkat-taskpanel-subscribe.xml", "schtasks/meerkat-taskpanel-subscribe.xml"],
  ["scheduling/schtasks/meerkat-taskpanel-session.xml", "schtasks/meerkat-taskpanel-session.xml"],
]);

// ---------------------------------------------------------------------------
// Node version check (D1a / D1b / D-R1 / D-R2)
// ---------------------------------------------------------------------------

/** @param {string} value */
export function isInt64String(value) {
  if (typeof value !== "string" || !/^[0-9]+$/.test(value)) return false;
  const trimmed = value.replace(/^0+/, "") || "0";
  if (trimmed.length > 19) return false;
  try {
    const n = BigInt(trimmed);
    return n >= 0n && n <= INT64_MAX;
  } catch {
    return false;
  }
}

/**
 * Verify Node >= floor (default 22) before dispatching any install work.
 *
 * @param {{
 *   env?: NodeJS.ProcessEnv,
 *   skipCheck?: boolean,
 *   nodeVersion?: string|null,
 *   err?: (line: string) => void,
 * }} [options]
 * @returns {{ok: boolean, skipped?: boolean}}
 */
export function requireNode({
  env = process.env,
  skipCheck = false,
  nodeVersion = process.versions.node,
  err = (line) => process.stderr.write(`${line}\n`),
} = {}) {
  if (skipCheck || env.MEERKAT_TASKPANEL_SKIP_NODE_CHECK === "1") {
    return { ok: true, skipped: true };
  }
  const minRaw = env.MEERKAT_TASKPANEL_MIN_NODE || "22";
  if (!isInt64String(minRaw)) {
    err(`MEERKAT_TASKPANEL_MIN_NODE must be a non-negative integer up to 9223372036854775807 (got '${minRaw}').`);
    return { ok: false };
  }
  if (nodeVersion === null || nodeVersion === undefined) {
    err("node: no 'node' on PATH.");
    err(`Meerkat TaskPanel needs Node >= ${minRaw} (the engine uses the built-in node:sqlite module).`);
    err(`Install Node ${minRaw} or newer, then re-run: https://nodejs.org/  (or 'nvm install ${minRaw}').`);
    return { ok: false };
  }

  const trimmed = String(nodeVersion).trim();
  const stripped = trimmed.startsWith("v") ? trimmed.slice(1) : trimmed;
  const majorStr = stripped.split(".")[0];
  if (!isInt64String(majorStr)) {
    err(`node: could not read the version ('node -v' printed '${trimmed || "<empty>"}').`);
    err(`Meerkat TaskPanel needs Node >= ${minRaw}.`);
    return { ok: false };
  }

  if (BigInt(majorStr) < BigInt(minRaw)) {
    const display = trimmed.startsWith("v") ? trimmed : `v${trimmed}`;
    err(`node: ${display} is too old — Meerkat TaskPanel needs Node >= ${minRaw}.`);
    err(`The engine uses the built-in node:sqlite module (Node ${minRaw}+).`);
    err(`Upgrade Node, then re-run: https://nodejs.org/  (or 'nvm install ${minRaw}').`);
    return { ok: false };
  }
  return { ok: true, skipped: false };
}

// ---------------------------------------------------------------------------
// Policy & target resolvers (pure / injectable)
// ---------------------------------------------------------------------------

/** @param {string} flag @param {boolean} interactive */
export function claimUnassignedValue(flag, interactive = false, io = {}) {
  const err = io.err ?? ((line) => process.stderr.write(`${line}\n`));
  if (flag === "yes" || flag === "no") return { ok: true, value: flag };
  if (flag !== "" && flag !== undefined && flag !== null) {
    err(`--claim-unassigned must be yes or no (got '${flag}').`);
    return { ok: false, value: null };
  }
  if (interactive) {
    const writeErr = io.writeErr ?? ((s) => process.stderr.write(s));
    const readLine = io.readLine ?? createLineReader();
    writeErr("Allow claiming unassigned tasks? [Y/n] ");
    const answer = (readLine() ?? "").trim();
    return { ok: true, value: answer === "" || /^[Yy]/.test(answer) ? "yes" : "no" };
  }
  return { ok: true, value: "yes" };
}

/** @param {string} flag @param {boolean} interactive */
export function supervisorValue(flag, interactive = false, io = {}) {
  const err = io.err ?? ((line) => process.stderr.write(`${line}\n`));
  if (flag === "enable" || flag === "disable" || flag === "status") {
    return { ok: true, value: flag };
  }
  if (flag === "none") {
    return { ok: true, value: "" };
  }
  if (flag !== "" && flag !== undefined && flag !== null) {
    err(`--supervisor must be enable, disable, status or none (got '${flag}').`);
    return { ok: false, value: null };
  }
  if (interactive) {
    const writeErr = io.writeErr ?? ((s) => process.stderr.write(s));
    const readLine = io.readLine ?? createLineReader();
    writeErr("Enable the supervisor now? It runs headless in the background (ping 60s / continue 600s). [Y/n] ");
    const answer = (readLine() ?? "").trim();
    return { ok: true, value: answer === "" || /^[Yy]/.test(answer) ? "enable" : "" };
  }
  return { ok: true, value: "enable" };
}

/** @param {readonly string[]} targets */
export function primaryAgentKind(targets) {
  for (const target of targets) {
    if (isLoopActorKind(target)) return target;
  }
  return "";
}

/**
 * Resolve which loop actor kinds a supervisor action applies to.
 *
 * @param {string} action "" | "enable" | "disable" | "status" | "none"
 * @param {string} explicit comma-separated explicit list or ""
 * @param {readonly string[]} targets normalized targets
 */
export function supervisorActorKindsValue(action, explicit, targets, io = {}) {
  const err = io.err ?? ((line) => process.stderr.write(`${line}\n`));
  if (!["", "enable", "disable", "status", "none"].includes(action ?? "")) {
    err(`--supervisor must be enable, disable, status or none (got '${action}').`);
    return { ok: false, kinds: [] };
  }

  if (typeof explicit === "string" && explicit !== "") {
    const resolved = [];
    for (const raw of explicit.split(",")) {
      const entry = raw.trim();
      if (entry === "") continue;
      if (isLoopActorKind(entry)) {
        if (!resolved.includes(entry)) resolved.push(entry);
      } else if (entry === "server") {
        err("--supervisor-actor-kinds server: the server target has no meerkat-director supervisor (the taskd guard is separate)");
        return { ok: false, kinds: [] };
      } else {
        err(`invalid --supervisor-actor-kinds: ${entry} (expected ${LOOP_ACTOR_KINDS.join("|")})`);
        return { ok: false, kinds: [] };
      }
    }

    const kept = [];
    for (const kind of resolved) {
      if (targets.includes(kind)) {
        kept.push(kind);
      } else {
        err(`install.sh: supervisor: kind '${kind}' is not in --target; nothing to act on for it`);
      }
    }
    if (action === "enable" && kept.length > 1) {
      err(
        `install.sh: supervisor: --supervisor-actor-kinds names ONE primary kind (got '${kept.join(" ")}'); one supervisor holds every kind, so role placement — not a second supervisor — is how another platform joins`,
      );
      return { ok: false, kinds: [] };
    }
    return { ok: true, kinds: kept };
  }

  if (!action || action === "none") return { ok: true, kinds: [] };
  const loopTargets = targets.filter((t) => isLoopActorKind(t));
  if (action === "enable") {
    return { ok: true, kinds: loopTargets.length > 0 ? [loopTargets[0]] : [] };
  }
  return { ok: true, kinds: loopTargets };
}

/**
 * Compute default agent-kind preference order for a direct single-kind install
 * or a multi-target install.
 */
export function defaultKindOrder(primaryKind, targets = LOOP_ACTOR_KINDS) {
  const loopTargets = targets.filter((t) => isLoopActorKind(t));
  if (primaryKind && isLoopActorKind(primaryKind)) {
    const rest = loopTargets.filter((k) => k !== primaryKind);
    return [primaryKind, ...rest].join(",");
  }
  return loopTargets.join(",");
}

/**
 * One card session per vCPU, clamped to 2..16. Returns null when unreadable.
 *
 * @param {number|string|null|undefined} count
 * @returns {number|null}
 */
export function maxConcurrencyForCpus(count) {
  const str = String(count ?? "").trim();
  if (!/^[0-9]+$/.test(str)) return null;
  const n = Number.parseInt(str, 10);
  if (!Number.isFinite(n) || n <= 0) return null;
  if (n < 2) return 2;
  if (n > 16) return 16;
  return n;
}

/** Host online vCPU count via Node builtin `os.availableParallelism()`. */
export function cpuCount() {
  try {
    const n = availableParallelism();
    return Number.isInteger(n) && n > 0 ? n : null;
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------------------
// Platform helpers: PATH lookup, wrappers, env files
// ---------------------------------------------------------------------------

/** @param {string} [platform] */
export function shimFileName(platform = process.platform) {
  return platform === "win32" ? "taskctl.cmd" : "taskctl";
}

export function hookFileName() {
  return "meerkat-taskpanel-session-start.mjs";
}

/**
 * Command string registered in Claude's `settings.json` for the SessionStart hook.
 *
 * @param {string} hookPath
 * @returns {string}
 */
export function hookCommandFor(hookPath) {
  return `node "${hookPath}"`;
}

/**
 * Find the first executable matching `binName` on `PATH` (without following symlinks
 * to resolve its containing directory).
 *
 * @param {string} binName
 * @param {{env?: NodeJS.ProcessEnv, platform?: string}} [options]
 * @returns {string|null}
 */
export function findOnPath(binName, { env = process.env, platform = process.platform } = {}) {
  const pathVal = env.PATH ?? env.Path ?? "";
  if (!pathVal) return null;
  const sep = pathDelimiterFor(platform);
  const dirs = pathVal.split(sep).filter((d) => d !== "");

  const exts =
    platform === "win32"
      ? ["", ...(env.PATHEXT || ".COM;.EXE;.BAT;.CMD").split(";").filter(Boolean)]
      : [""];

  for (const dir of dirs) {
    const dirStat = statSync(dir, { throwIfNoEntry: false });
    if (dirStat === undefined || !dirStat.isDirectory()) continue;

    for (const ext of exts) {
      const names = ext === "" ? [binName] : [binName + ext.toLowerCase(), binName + ext.toUpperCase()];
      for (const name of [...new Set(names)]) {
        const candidate = join(dir, name);
        const st = statSync(candidate, { throwIfNoEntry: false });
        if (st === undefined || !st.isFile()) continue;
        if (platform === "win32") return candidate;
        try {
          accessSync(candidate, constants.X_OK);
          return candidate;
        } catch {
          // not executable
        }
      }
    }
  }
  return null;
}

/**
 * Resolve the directory holding the canonical agent CLI binary for `kind`.
 *
 * @param {string} kind
 * @param {{env?: NodeJS.ProcessEnv, platform?: string}} [options]
 * @returns {string}
 */
export function resolveAgentCliDir(kind, options = {}) {
  const cmd = actorKindDescriptor(kind)?.cliCommand;
  if (!cmd) return "";
  const hit = findOnPath(cmd, options);
  return hit ? dirname(hit) : "";
}

/**
 * Resolve deduplicated CLI binary directories for all installed `LOOP_ACTOR_KINDS`
 * on `PATH`, placing `primaryKind`'s directory first when installed.
 *
 * @param {string} primaryKind
 * @param {{env?: NodeJS.ProcessEnv, platform?: string, kinds?: readonly string[]}} [options]
 * @returns {string[]}
 */
export function resolveLoopCliDirs(primaryKind, options = {}) {
  const kinds = Array.isArray(options.kinds) ? options.kinds : LOOP_ACTOR_KINDS;
  const ordered = [];
  if (typeof primaryKind === "string" && primaryKind !== "") {
    ordered.push(primaryKind);
  }
  for (const kind of kinds) {
    if (!ordered.includes(kind)) ordered.push(kind);
  }
  const dirs = [];
  const seen = new Set();
  for (const kind of ordered) {
    const dir = resolveAgentCliDir(kind, options);
    if (dir !== "" && !seen.has(dir)) {
      seen.add(dir);
      dirs.push(dir);
    }
  }
  return dirs;
}

/** Whether `candidate` lies inside `root` (with platform case-folding). */
function isPathInside(candidate, root, platform = process.platform) {
  const normRoot = normalizePathForCompare(resolve(root), platform);
  const normCand = normalizePathForCompare(resolve(candidate), platform);
  const rel = relative(normRoot, normCand);
  return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel));
}

/**
 * Re-read a previously recorded human name from `<home>/.meerkat-taskpanel/.env`
 * or the agent's taskctl shim so `--force` never re-signs a person under `$USER`.
 */
export function recordedHumanName(targetHome, agentDir = "", platform = process.platform) {
  const boardEnv = join(targetHome, ".meerkat-taskpanel", ".env");
  if (existsSync(boardEnv)) {
    try {
      const lines = readFileSync(boardEnv, "utf8").split(/\r?\n/);
      let found = "";
      for (const line of lines) {
        if (line.startsWith("TASKCTL_HUMAN=")) {
          found = line.slice("TASKCTL_HUMAN=".length).replace(/^["']|["']$/g, "");
        }
      }
      if (found !== "") return found;
    } catch {
      // fall through
    }
  }

  if (agentDir) {
    const candidates = [
      join(targetHome, agentDir, "bin", shimFileName(platform)),
      join(targetHome, agentDir, "bin", "taskctl"),
      join(targetHome, agentDir, "bin", "taskctl.cmd"),
    ];
    for (const shim of [...new Set(candidates)]) {
      if (!existsSync(shim)) continue;
      try {
        const text = readFileSync(shim, "utf8");
        const posixMatches = [...text.matchAll(/^human="\$\{TASKCTL_HUMAN:-(.*)\}"$/gm)];
        if (posixMatches.length > 0 && posixMatches.at(-1)[1] !== "") {
          return posixMatches.at(-1)[1];
        }
        const winMatches = [...text.matchAll(/set\s+"TASKCTL_HUMAN=([^"]+)"/gi)];
        if (winMatches.length > 0 && winMatches.at(-1)[1] !== "") {
          return winMatches.at(-1)[1];
        }
      } catch {
        // continue
      }
    }
  }
  return "";
}

export function resolveHumanName({ targetHome, agentDir = "", env = process.env, agentName = "Worker", platform = process.platform }) {
  return (
    env.MEERKAT_TASKPANEL_HUMAN_NAME ||
    recordedHumanName(targetHome, agentDir, platform) ||
    env.USER ||
    env.LOGNAME ||
    env.USERNAME ||
    agentName ||
    "Worker"
  );
}

/**
 * Seed `<envFile>` from `scripts/install/templates/env.example` with mode `0600`.
 * Never overwrites an existing file.
 */
export function seedEnvFile(envFile, repoRoot, { dryRun = false, platform = process.platform, log = (l) => process.stdout.write(`${l}\n`), err = (l) => process.stderr.write(`${l}\n`) } = {}) {
  const target = isAbsolute(envFile) ? envFile : resolve(repoRoot, envFile);
  const template = join(repoRoot, "scripts", "install", "templates", "env.example");

  if (existsSync(target)) {
    log(`install.sh: kept ${target} (already exists)`);
    return true;
  }
  if (dryRun) {
    log(`install.sh: would create ${target} (0600)`);
    return true;
  }
  if (!existsSync(template)) {
    err(`install.sh: warning: missing ${template}; not creating ${target}`);
    return true;
  }
  try {
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, readFileSync(template), { mode: 0o600 });
    if (platform !== "win32") chmodSync(target, 0o600);
    log(`install.sh: created ${target} (0600)`);
  } catch {
    err(
      `install.sh: warning: could not create ${target} (read-only install?); set MEERKAT_TASKPANEL_ENV_FILE to a writable path`,
    );
  }
  return true;
}

/**
 * Append `KEY=VALUE` when `file` exists and the key is absent. Never overwrites.
 */
export function ensureFileKey(file, key, value, { dryRun = false, prefix = "install.sh", log = (l) => process.stdout.write(`${l}\n`) } = {}) {
  if (dryRun) {
    log(`would ensure ${key} in ${file}`);
    return false;
  }
  if (!existsSync(file)) return false;
  const text = readFileSync(file, "utf8");
  const pattern = new RegExp(`^${key}=`, "m");
  if (pattern.test(text)) return false;
  const sep = text === "" || text.endsWith("\n") ? "" : "\n";
  writeFileSync(file, `${text}${sep}${key}=${value}\n`, "utf8");
  log(`${prefix}: recorded ${key} in ${file}`);
  return true;
}

/**
 * Remove a retired `KEY=...` line from `file`, preserving file mode (`0600` on POSIX).
 */
export function stripEnvKey(file, key, { dryRun = false, platform = process.platform, log = (l) => process.stdout.write(`${l}\n`), err = (l) => process.stderr.write(`${l}\n`) } = {}) {
  if (!existsSync(file)) return false;
  const text = readFileSync(file, "utf8");
  const linePattern = new RegExp(`^[ \\t]*(?:export[ \\t]+)?${key}=`);
  const lines = text.split(/\r?\n/);
  const hasTrailingNewline = text.endsWith("\n");
  const bodyLines = hasTrailingNewline ? lines.slice(0, -1) : lines;
  if (!bodyLines.some((line) => linePattern.test(line))) return false;

  if (dryRun) {
    log(`would remove the retired ${key} from ${file}`);
    return false;
  }

  let mode = null;
  if (platform !== "win32") {
    try {
      mode = statSync(file).mode & 0o777;
    } catch {
      mode = null;
    }
  }

  const nextLines = bodyLines.filter((line) => !linePattern.test(line));
  const nextText = nextLines.length > 0 ? `${nextLines.join("\n")}\n` : "";
  const tmp = `${file}.strip.${process.pid}`;
  try {
    writeFileSync(tmp, nextText, mode !== null ? { mode } : undefined);
    if (mode !== null && platform !== "win32") {
      chmodSync(tmp, mode);
    }
    renameSyncWithRetry(tmp, file, { platform });
    log(`install.sh: removed the retired ${key} from ${file}`);
    return true;
  } catch {
    rmSync(tmp, { force: true });
    err(`install.sh: warning: cannot rewrite ${file} to remove the retired ${key}`);
    return false;
  }
}

/**
 * Re-append unlisted operator `KEY=VALUE` lines from `savedText` into `targetPath`
 * after a forced template re-render (`keep_unlisted_env_keys`).
 */
export function keepUnlistedEnvKeys(savedText, targetPath, { label = "install", log = (l) => process.stdout.write(`${l}\n`) } = {}) {
  if (!savedText || !existsSync(targetPath)) return;
  let targetText = readFileSync(targetPath, "utf8");
  const additions = [];
  for (const line of savedText.split(/\r?\n/)) {
    const match = /^([A-Z_][A-Z0-9_]*)=/.exec(line);
    if (!match) continue;
    const key = match[1];
    if (new RegExp(`^${key}=`, "m").test(targetText)) continue;
    additions.push({ key, line });
    targetText = `${targetText.endsWith("\n") || targetText === "" ? targetText : `${targetText}\n`}${line}\n`;
  }
  if (additions.length > 0) {
    writeFileSync(targetPath, targetText, "utf8");
    for (const { key } of additions) {
      log(`${label}: kept ${key} in ${targetPath}`);
    }
  }
}

// ---------------------------------------------------------------------------
// Preflight (BM-18)
// ---------------------------------------------------------------------------

/**
 * Refuse a regular file, dangling symlink, or any non-directory sitting at
 * `targetPath` or along its ancestor chain.
 */
export function preflightDirOk(targetPath, what, remedy = "choose another --prefix", err = (l) => process.stderr.write(`${l}\n`)) {
  let check = resolve(targetPath);
  while (true) {
    const stat = lstatSync(check, { throwIfNoEntry: false });
    if (stat !== undefined) {
      if (stat.isDirectory()) return true;
      // Follow symlink if it points to a valid directory.
      if (stat.isSymbolicLink()) {
        const followed = statSync(check, { throwIfNoEntry: false });
        if (followed !== undefined && followed.isDirectory()) return true;
      }
      err(`install.sh: preflight: ${what} exists and is not a directory: ${check} — remove or rename it, or ${remedy}`);
      return false;
    }
    const parent = dirname(check);
    if (parent === check) return true;
    check = parent;
  }
}

/**
 * Verify the deepest existing ancestor directory of `targetPath` is writable.
 */
export function preflightWritable(targetPath, what, remedy = "choose another --prefix", err = (l) => process.stderr.write(`${l}\n`)) {
  let check = resolve(targetPath);
  while (true) {
    const stat = statSync(check, { throwIfNoEntry: false });
    if (stat !== undefined && stat.isDirectory()) {
      try {
        accessSync(check, constants.W_OK);
        return true;
      } catch {
        err(`install.sh: preflight: ${what} is not writable (checked ${check}) — fix the permissions, or ${remedy}`);
        return false;
      }
    }
    const parent = dirname(check);
    if (parent === check) return true;
    check = parent;
  }
}

// ---------------------------------------------------------------------------
// Template emission & bundle helpers
// ---------------------------------------------------------------------------

function emitTemplate({ templatesDir = TEMPLATES_DIR, templateRel, dest, vars, exec = false, force = false, dryRun = false, crlf = false, log }) {
  const templatePath = join(templatesDir, templateRel);
  if (!existsSync(templatePath)) {
    throw new Error(`template not found: ${templatePath}`);
  }
  if (dryRun) {
    log(`would write ${dest}`);
    return { status: "dry-run", detail: `would write ${dest}` };
  }
  const rendered = render(readFileSync(templatePath, "utf8"), vars);
  const content = crlf ? rendered.replace(/\r?\n/g, "\r\n") : rendered;
  const result = writeFileIdempotent(dest, content, { force, executable: exec });
  log(result.detail);
  return result;
}

function buildTpVars({
  agentDir,
  actorKind,
  targetHome,
  repoRoot,
  configDir,
  agentName,
  humanName,
  claimUnassigned,
  recoverStale,
  workflow,
  kindOrder,
  pingInterval,
  continueInterval,
  continueFlag,
  dryRun,
  env,
  platform,
  nodeExecPath,
  err,
}) {
  const repo = env.MEERKAT_TASKPANEL_REPO || repoRoot;
  const shim = join(targetHome, agentDir, "bin", shimFileName(platform));
  const shimDir = dirname(shim);
  const hook = join(targetHome, agentDir, "hooks", hookFileName());
  const agentBase = join(targetHome, agentDir);
  const loopLegacy = join(agentBase, "meerkat-taskpanel");
  const cli = join(repo, "src", "cli", "index.mjs");
  const stateDirExplicit = env.TP_STATE_DIR || env.MEERKAT_TASKPANEL_STATE_DIR || "";
  const stateDir = resolve(stateDirExplicit || join(configDir, "loop"));
  const logFile = join(configDir, "logs", "supervisor.log");
  const notify = join(configDir, "notify.mjs");
  const envPath = join(configDir, `.env.${actorKind}`);
  const legacyEnv = join(agentBase, "meerkat-taskpanel.env");
  const sched = join(agentBase, "scheduling");

  const resolvedKindOrder = kindOrder || defaultKindOrder(actorKind);

  const pingInt = Number.parseInt(String(pingInterval), 10);
  const contInt = Number.parseInt(String(continueInterval), 10);
  const pingCron = "* * * * *";
  let continueCron = "*/10 * * * *";
  if (contInt >= 60 && contInt % 60 === 0) {
    const mins = contInt / 60;
    if (mins < 60) continueCron = `*/${mins} * * * *`;
    else if (mins === 60) continueCron = "0 * * * *";
    else if (mins % 60 === 0 && mins / 60 < 24) continueCron = `0 */${mins / 60} * * *`;
  } else {
    err(`${actorKind}: continue interval ${contInt}s is not a whole number of minutes; cron falls back to */10`);
  }

  const nodeBin = nodeExecPath || process.execPath;
  const nodeDir = dirname(nodeBin);
  const cliDir = resolveAgentCliDir(actorKind, { env, platform });
  const cliOnPath = cliDir !== "";
  const cliDirs = resolveLoopCliDirs(actorKind, { env, platform });
  const unitPathLaunchd = unitPath(nodeDir, {
    shimDir,
    cliDirs,
    scheduler: "launchd",
    platform,
    env,
  });
  const unitPathCron = unitPath(nodeDir, {
    shimDir,
    cliDirs,
    scheduler: "cron",
    platform,
    env,
  });

  const escapeXml = (value) =>
    String(value)
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;");

  const vars = {
    AGENT: agentName,
    AGENT_XML: escapeXml(agentName),
    HUMAN: humanName,
    REPO: repo,
    SHIM: shim,
    SHIM_DIR: shimDir,
    HOOK: hook,
    AGENT_JSON: JSON.stringify(agentName),
    SHIM_JSON: JSON.stringify(shim),
    CLI_JSON: JSON.stringify(cli),
    ACTOR_KIND: actorKind,
    AGENT_BASE: agentBase,
    LOOP: loopLegacy,
    LEGACY_STATE_DIR: loopLegacy,
    STATE_DIR: stateDir,
    STATE_DIR_XML: escapeXml(stateDir),
    CLI: cli,
    CLI_XML: escapeXml(cli),
    CONFIG_DIR: configDir,
    CONFIG_DIR_XML: escapeXml(configDir),
    ALERTS_LOG_JS: JSON.stringify(join(configDir, "logs", "alerts.log")).slice(1, -1),
    LOG: logFile,
    LOG_XML: escapeXml(logFile),
    NOTIFY: notify,
    NOTIFY_XML: escapeXml(notify),
    ENV: envPath,
    LEGACY_ENV: legacyEnv,
    SCHED: sched,
    CLAIM_UNASSIGNED: claimUnassigned,
    RECOVER_STALE: recoverStale,
    WORKFLOW: workflow,
    KIND_ORDER: resolvedKindOrder,
    PING_INTERVAL: String(pingInt),
    PING_INTERVAL_ISO: isoDurationFromSeconds(pingInt),
    CONTINUE_INTERVAL: String(contInt),
    CONTINUE_INTERVAL_ISO: isoDurationFromSeconds(contInt),
    CONTINUE: continueFlag,
    PING_CRON: pingCron,
    CONTINUE_CRON: continueCron,
    NODE: nodeBin,
    NODE_XML: escapeXml(nodeBin),
    UNIT_PATH_LAUNCHD: unitPathLaunchd,
    UNIT_PATH_CRON: unitPathCron,
    CLI_ON_PATH: cliOnPath ? "1" : "0",
  };

  return { vars, stateDirExplicit, cliOnPath, dryRun };
}

/** Build `TP_*` env dictionary from `vars` for child helpers (`supervisor.mjs`). */
function toTpEnv(vars) {
  const out = {};
  for (const [k, v] of Object.entries(vars)) {
    out[`TP_${k}`] = String(v);
  }
  return out;
}

/**
 * Reconcile a foreign `taskctl` on PATH inside `targetHome` by backing it up and
 * overwriting it with this install's shim.
 */
export function reconcileTaskctlOnPath({
  targetHome,
  shimPath,
  shimDir,
  actorKind,
  vars,
  templatesDir = TEMPLATES_DIR,
  dryRun = false,
  platform = process.platform,
  env = process.env,
  log = (l) => process.stdout.write(`${l}\n`),
}) {
  const resolved = findOnPath("taskctl", { env, platform });
  if (!resolved) return;

  if (pathsEqual(resolve(resolved), resolve(shimPath), platform)) return;
  if (platform !== "win32" && existsSync(shimPath)) {
    try {
      const a = statSync(resolved);
      const b = statSync(shimPath);
      if (a.dev === b.dev && a.ino === b.ino) return;
    } catch {
      // ignore
    }
  }

  let content = "";
  try {
    content = readFileSync(resolved, "utf8");
  } catch {
    content = "";
  }
  if (content.includes("generated by `install.sh")) return;

  if (!isPathInside(resolved, targetHome, platform)) {
    log(`${actorKind}: taskctl on PATH (${resolved}) is outside ${targetHome} — left alone.`);
    return;
  }

  if (isSymlink(resolved)) {
    log(`${actorKind}: taskctl on PATH (${resolved}) is a symlink — left alone;`);
    log(`${actorKind}:   put ${shimDir} first on PATH to reach this install's shim.`);
    return;
  }

  const st = statSync(resolved, { throwIfNoEntry: false });
  const isShimFile =
    st !== undefined &&
    st.isFile() &&
    (platform === "win32"
      ? /\.(cmd|bat)$/i.test(resolved) || content.startsWith("@echo") || content.startsWith("#!")
      : content.startsWith("#!"));

  if (!isShimFile) {
    log(`${actorKind}: taskctl on PATH (${resolved}) is not a shell shim — left alone.`);
    return;
  }

  if (dryRun) {
    log(`would adopt taskctl on PATH: ${resolved} (backup to ${resolved}.bak-<timestamp>)`);
    return;
  }

  const now = new Date();
  const pad = (n) => String(n).padStart(2, "0");
  const stamp = `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}T${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}`;
  const backupPath = `${resolved}.bak-${stamp}`;

  try {
    copyFileSync(resolved, backupPath);
    if (platform !== "win32") {
      chmodSync(backupPath, statSync(resolved).mode & 0o777);
    }
  } catch {
    log(`${actorKind}: could not back up ${resolved} — left alone.`);
    return;
  }

  try {
    const isWinCmd = platform === "win32" && /\.(cmd|bat)$/i.test(resolved);
    const tplRel = isWinCmd ? "taskctl-shim.cmd" : "taskctl-shim.sh";
    const rendered = render(readFileSync(join(templatesDir, tplRel), "utf8"), vars);
    const next = isWinCmd ? rendered.replace(/\r?\n/g, "\r\n") : rendered;
    writeFileIdempotent(resolved, next, { force: true, executable: !isWinCmd });
    log(`${actorKind}: adopted taskctl on PATH: ${resolved} (previous copy at ${backupPath})`);
  } catch {
    log(`${actorKind}: could not overwrite ${resolved} — previous copy at ${backupPath}`);
  }
}

function migrateLegacyAgentConfig({ vars, force, dryRun, log, err }) {
  if (!existsSync(vars.LEGACY_ENV)) return;
  if (existsOrSymlink(vars.ENV)) return;
  if (force) return;

  if (dryRun) {
    log(`${vars.ACTOR_KIND}: would migrate the per-kind config ${vars.LEGACY_ENV} -> ${vars.ENV} (legacy left in place)`);
    return;
  }
  try {
    mkdirSync(dirname(vars.ENV), { recursive: true });
    copyFileSync(vars.LEGACY_ENV, vars.ENV);
    log(`${vars.ACTOR_KIND}: migrated the per-kind config ${vars.LEGACY_ENV} -> ${vars.ENV}`);
    log(`${vars.ACTOR_KIND}:   the legacy file is left untouched and is no longer read`);
  } catch {
    err(`${vars.ACTOR_KIND}: cannot migrate ${vars.LEGACY_ENV} -> ${vars.ENV}; set MEERKAT_TASKPANEL_CONFIG_DIR to a writable directory`);
  }
}

function writeAgentConfig({ vars, stateDirExplicit, force, dryRun, log, err }) {
  migrateLegacyAgentConfig({ vars, force, dryRun, log, err });

  let savedText = "";
  if (!dryRun) {
    const sourceEnv = existsSync(vars.ENV)
      ? vars.ENV
      : existsSync(vars.LEGACY_ENV)
        ? vars.LEGACY_ENV
        : null;
    if (sourceEnv !== null) {
      savedText = readFileSync(sourceEnv, "utf8");
    }
  }

  emitTemplate({
    templateRel: "agent/meerkat-taskpanel.env",
    dest: vars.ENV,
    vars,
    force,
    dryRun,
    log,
  });

  if (savedText !== "") {
    keepUnlistedEnvKeys(savedText, vars.ENV, { label: vars.ACTOR_KIND, log });
  }

  // Ensure installer-owned keys exist without clobbering existing operator values.
  const ensure = (key, value) => ensureFileKey(vars.ENV, key, value, { dryRun, prefix: vars.ACTOR_KIND, log });
  ensure("MEERKAT_TASKPANEL_AGENT_KIND_ORDER", vars.KIND_ORDER);
  ensure("MEERKAT_TASKPANEL_REPO", vars.REPO);
  ensure("MEERKAT_TASKPANEL_RECOVER_STALE", vars.RECOVER_STALE);
  ensure("MEERKAT_TASKPANEL_WORKFLOW", vars.WORKFLOW);
  ensure("MEERKAT_TASKPANEL_PING_INTERVAL", vars.PING_INTERVAL);
  ensure("MEERKAT_TASKPANEL_CONTINUE_INTERVAL", vars.CONTINUE_INTERVAL);
  ensure("MEERKAT_TASKPANEL_CONTINUE", vars.CONTINUE);

  const cpus = cpuCount();
  const cap = maxConcurrencyForCpus(cpus);
  if (cap !== null) {
    ensure("MEERKAT_TASKPANEL_MAX_CONCURRENCY", String(cap));
  }

  if (stateDirExplicit !== "" && vars.STATE_DIR !== join(vars.CONFIG_DIR, "loop")) {
    if (!dryRun && existsSync(vars.ENV)) {
      const text = readFileSync(vars.ENV, "utf8");
      const matches = [...text.matchAll(/^MEERKAT_TASKPANEL_STATE_DIR=(.*)$/gm)];
      if (matches.length > 0) {
        const recorded = matches.at(-1)[1];
        if (recorded !== vars.STATE_DIR) {
          err(
            `${vars.ACTOR_KIND}: warning: ${vars.ENV} names MEERKAT_TASKPANEL_STATE_DIR=${recorded} but the units will use ${vars.STATE_DIR}`,
          );
        }
      } else {
        ensure("MEERKAT_TASKPANEL_STATE_DIR", vars.STATE_DIR);
      }
    } else {
      ensure("MEERKAT_TASKPANEL_STATE_DIR", vars.STATE_DIR);
    }
  }
}

function runSupervisorHelper(args, env, { nodeExecPath = process.execPath, forward = true, log, err }) {
  const res = spawnSync(nodeExecPath, [join(LIB_DIR, "supervisor.mjs"), ...args], {
    encoding: "utf8",
    env,
  });
  if (forward) {
    if (res.stdout) {
      for (const line of res.stdout.replace(/\n$/, "").split("\n")) {
        if (line !== "" || res.stdout.includes("\n")) log(line);
      }
    }
    if (res.stderr) {
      for (const line of res.stderr.replace(/\n$/, "").split("\n")) {
        if (line !== "" || res.stderr.includes("\n")) err(line);
      }
    }
  }
  return res;
}

function applySupervisorStep({
  action,
  scheduler,
  allowNonLoginHome,
  dryRun,
  force,
  vars,
  env,
  nodeExecPath,
  log,
  err,
}) {
  if (!action || action === "none") return 0;
  if (!["enable", "disable", "status"].includes(action)) {
    err(`MEERKAT_TASKPANEL_SUPERVISOR must be enable, disable, status or none (got '${action}').`);
    return 1;
  }
  if (!["auto", "launchd", "systemd", "cron", "schtasks"].includes(scheduler)) {
    err(`MEERKAT_TASKPANEL_SCHEDULER must be auto, launchd, systemd, cron or schtasks (got '${scheduler}').`);
    return 1;
  }

  migrateLegacyAgentConfig({ vars, force, dryRun, log, err });

  const args = [
    action,
    "--actor-kind",
    vars.ACTOR_KIND,
    "--agent",
    vars.AGENT,
    "--agent-base",
    vars.AGENT_BASE,
    "--config",
    vars.ENV,
    "--state-dir",
    vars.STATE_DIR,
    "--legacy-state-dir",
    vars.LEGACY_STATE_DIR,
    "--scheduler",
    scheduler,
  ];
  if (allowNonLoginHome) args.push("--allow-non-login-home");
  if (dryRun) args.push("--dry-run");

  const res = runSupervisorHelper(args, { ...env, ...toTpEnv(vars) }, { nodeExecPath, forward: true, log, err });
  const status = res.status ?? 1;
  if (status !== 0 && status !== 1) {
    err(`${vars.ACTOR_KIND}: the supervisor helper failed (exit ${status})`);
    return status;
  }
  return 0;
}

function installScheduling({
  vars,
  isPrimary,
  supervisorAction,
  scheduler,
  allowNonLoginHome,
  runtimeChanged,
  force,
  dryRun,
  platform,
  env,
  nodeExecPath,
  log,
  err,
}) {
  if (!dryRun) {
    const legacyPresent = LEGACY_STATE_FILES.some((name) => existsSync(join(vars.LEGACY_STATE_DIR, name)));
    if (!legacyPresent || supervisorAction === "enable") {
      try {
        mkdirSync(vars.STATE_DIR, { recursive: true, mode: 0o700 });
        if (platform !== "win32") chmodSync(vars.STATE_DIR, 0o700);
      } catch {
        err(
          `${vars.ACTOR_KIND}: cannot create the loop state directory ${vars.STATE_DIR} — set MEERKAT_TASKPANEL_STATE_DIR to a writable absolute path`,
        );
        return false;
      }
    } else if (isPrimary) {
      log(
        `${vars.ACTOR_KIND}: the loop state is still at ${vars.LEGACY_STATE_DIR}; migrate it with: install.sh --supervisor=enable --supervisor-actor-kinds ${vars.ACTOR_KIND}`,
      );
    }
  }

  const schedExisted = existsSync(vars.SCHED);
  let schedChanged = false;

  if (vars.CLI_ON_PATH === "0") {
    log(`${vars.ACTOR_KIND}: ${vars.ACTOR_KIND} is not on PATH — the scheduling units will carry the shim directory and node's,`);
    log(`${vars.ACTOR_KIND}:   so a woken ${vars.ACTOR_KIND} would not resolve. Install it, then re-run this install with --force.`);
  }

  emitTemplate({
    templateRel: "notify.mjs",
    dest: vars.NOTIFY,
    vars,
    exec: platform !== "win32",
    force,
    dryRun,
    log,
  });

  for (const [tplRel, destRel] of SCHED_TEMPLATES) {
    const emitted = emitTemplate({
      templateRel: tplRel,
      dest: join(vars.SCHED, destRel),
      vars,
      force,
      dryRun,
      log,
    });
    if (emitted.status === "written") schedChanged = true;
  }

  log(`${vars.ACTOR_KIND}: scheduling units installed under ${vars.SCHED}`);

  const helperEnv = { ...env, ...toTpEnv(vars) };

  if (
    supervisorAction !== "disable" &&
    supervisorAction !== "status" &&
    runtimeChanged &&
    schedExisted &&
    !dryRun
  ) {
    const restartArgs = [
      "restart-if-changed",
      "--actor-kind",
      vars.ACTOR_KIND,
      "--agent",
      vars.AGENT,
      "--agent-base",
      vars.AGENT_BASE,
      "--config",
      vars.ENV,
      "--scheduler",
      scheduler,
    ];
    if (allowNonLoginHome) restartArgs.push("--allow-non-login-home");
    const restarted = runSupervisorHelper(restartArgs, helperEnv, { nodeExecPath, forward: false, log, err });
    const restartOut = (restarted.stdout ?? "").trimEnd();
    if (restartOut !== "") log(restartOut);
    if (restartOut.includes("restarted ") && !supervisorAction) {
      return true;
    }
  }

  if (supervisorAction) {
    const code = applySupervisorStep({
      action: supervisorAction,
      scheduler,
      allowNonLoginHome,
      dryRun,
      force,
      vars,
      env,
      nodeExecPath,
      log,
      err,
    });
    return code === 0;
  }

  if (schedExisted && schedChanged && !dryRun) {
    const stale = runSupervisorHelper(
      [
        "status",
        "--stale-only",
        "--actor-kind",
        vars.ACTOR_KIND,
        "--agent",
        vars.AGENT,
        "--agent-base",
        vars.AGENT_BASE,
        "--config",
        vars.ENV,
        "--scheduler",
        scheduler,
      ],
      helperEnv,
      { nodeExecPath, forward: false, log, err },
    );
    const staleOut = (stale.stdout ?? "").trimEnd();
    if (staleOut !== "") {
      log(staleOut);
      return true;
    }
  }

  log(`${vars.ACTOR_KIND}: to start the supervisor, load one of these (nothing is loaded for you):`);
  log(`  launchd:  launchctl load ${join(vars.SCHED, "launchd", "com.meerkat-taskpanel.ping.plist")}   # and .continue.plist + .subscribe.plist`);
  log(`  systemd:  mkdir -p ~/.config/systemd/user && cp ${join(vars.SCHED, "systemd")}/* ~/.config/systemd/user/ && systemctl --user enable --now meerkat-taskpanel-ping.timer meerkat-taskpanel-continue.timer meerkat-taskpanel-subscribe.service`);
  log(`  schtasks: schtasks /Create /TN MeerkatTaskPanel.${vars.AGENT}.${vars.ACTOR_KIND}.session /XML "${join(vars.SCHED, "schtasks", "meerkat-taskpanel-session.xml")}" /F   # and .ping, .continue, .subscribe`);
  log(`  cron:     crontab ${join(vars.SCHED, "cron", "meerkat-taskpanel.cron")}   # no event daemon: cron cannot host one`);
  return true;
}

// ---------------------------------------------------------------------------
// Role placement planning & legacy cross-platform split detection (TP-0760)
// ---------------------------------------------------------------------------

/**
 * Detect whether pre-install disk state held a legacy cross-platform role split
 * (roles distributed across >=2 platforms with non-uniform carrier sets) that
 * this install will widen by installing role skills across `--target`.
 *
 * Returns `{ hasSplit: false }` for fresh installs, single-platform installs,
 * and idempotent re-runs where every installed role already covers the same
 * platforms.
 *
 * @param {Map<string, string[]>} preCarriers
 * @param {readonly string[]} loopTargets
 * @returns {{hasSplit: boolean, summary: string}}
 */
export function detectCrossPlatformRoleSplit(preCarriers, loopTargets) {
  const installedEntries = [...preCarriers.entries()].filter(([, kinds]) => kinds.length > 0);
  if (installedEntries.length < 2) {
    return { hasSplit: false, summary: "" };
  }
  const distinctKinds = new Set();
  const distinctSets = new Set();
  let widensAnyRole = false;
  for (const [, kinds] of installedEntries) {
    for (const kind of kinds) distinctKinds.add(kind);
    distinctSets.add([...kinds].sort().join(","));
    if (loopTargets.some((target) => !kinds.includes(target))) {
      widensAnyRole = true;
    }
  }
  if (distinctKinds.size < 2 || distinctSets.size < 2 || !widensAnyRole) {
    return { hasSplit: false, summary: "" };
  }
  const summary = installedEntries.map(([role, kinds]) => `${role}->${kinds.join(",")}`).join(", ");
  return { hasSplit: true, summary };
}

/**
 * Resolve candidate local SQLite database paths for this install without ever
 * leaking outside `--prefix` / the install's configured env file.
 *
 * @param {{serverRoot: string, configDir: string, envFile?: string|null, env?: NodeJS.ProcessEnv}} options
 * @returns {string[]}
 */
export function resolveBoardDbCandidates({ serverRoot, configDir, envFile = null, env = process.env }) {
  const clean = (val) =>
    typeof val === "string" ? val.replace(/\s+#.*$/, "").replace(/^["']|["']$/g, "").trim() : "";

  const envDb = clean(env[DB_PATH_ENV]);
  const envDataDir = clean(env[DATA_DIR_ENV]);
  if (envDb !== "") {
    if (isAbsolute(envDb)) return [resolve(envDb)];
    const baseDir = envDataDir !== "" ? resolve(envDataDir) : join(serverRoot, ".data");
    return [join(baseDir, envDb)];
  }
  if (envDataDir !== "") {
    return [join(resolve(envDataDir), DB_FILENAME)];
  }

  if (typeof envFile === "string" && envFile !== "" && existsSync(envFile)) {
    try {
      const parsed = parseEnvText(readFileSync(envFile, "utf8"), { quoteMinLength: 2, skipEmptyKey: true });
      const fileDb = clean(parsed.get(DB_PATH_ENV));
      const fileDataDir = clean(parsed.get(DATA_DIR_ENV));
      if (fileDb !== "") {
        if (isAbsolute(fileDb)) return [resolve(fileDb)];
        const baseDir = fileDataDir !== "" ? resolve(dirname(envFile), fileDataDir) : join(dirname(envFile), ".data");
        return [join(baseDir, fileDb)];
      }
      if (fileDataDir !== "") {
        return [join(resolve(dirname(envFile), fileDataDir), DB_FILENAME)];
      }
    } catch {
      // ignore unreadable env file; fall through to standard data paths
    }
  }

  const candidates = [join(serverRoot, ".data", DB_FILENAME)];
  const cfgDb = join(configDir, ".data", DB_FILENAME);
  if (cfgDb !== candidates[0]) candidates.push(cfgDb);
  return candidates;
}

/**
 * Read-only count of configured `llm_routing_rules` in this install's local
 * SQLite board database. Never starts `taskd` and fails soft on any error.
 *
 * Loads `node:sqlite` lazily so normal installs never incur its import.
 *
 * @param {{serverRoot: string, configDir: string, envFile?: string|null, env?: NodeJS.ProcessEnv}} options
 * @returns {Promise<{found: boolean, ruleCount: number, dbPath: string|null}>}
 */
export async function countBoardLlmRoutingRules(options) {
  const candidates = resolveBoardDbCandidates(options);
  const dbPath = candidates.find((candidate) => existsSync(candidate)) ?? null;
  if (dbPath === null) {
    return { found: false, ruleCount: 0, dbPath: null };
  }

  let db = null;
  try {
    const { DatabaseSync } = await import("node:sqlite");
    db = new DatabaseSync(dbPath, { readOnly: true });
    const tableRow = db
      .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'llm_routing_rules'")
      .get();
    if (!tableRow) {
      return { found: true, ruleCount: 0, dbPath };
    }
    const countRow = db.prepare("SELECT COUNT(*) AS count FROM llm_routing_rules").get();
    const ruleCount = Number(countRow?.count ?? 0);
    return { found: true, ruleCount: Number.isFinite(ruleCount) ? ruleCount : 0, dbPath };
  } catch {
    return { found: false, ruleCount: 0, dbPath };
  } finally {
    if (db !== null) {
      try {
        db.close();
      } catch {
        // ignore close errors
      }
    }
  }
}

function planRolePlacement({ targets, primaryKind, targetHome, configDir, repoRoot, log, err }) {
  const roleAssignments = new Map(); // kind -> string[]
  for (const kind of LOOP_ACTOR_KINDS) roleAssignments.set(kind, []);
  const loopTargets = targets.filter((t) => isLoopActorKind(t));
  if (!primaryKind || loopTargets.length === 0) {
    return { roleAssignments, split: { hasSplit: false, summary: "" } };
  }

  log(`install.sh: primary agent kind: ${primaryKind}`);
  const roleNames = roleSkillNames(repoRoot);
  const recordFile = join(configDir, "roles.json");
  const read = readRoleCatalog(recordFile);
  if (!read.ok) {
    err(`install.sh: note: the role record at ${recordFile} is unreadable — falling back to disk discovery`);
  }

  const preCarriers = new Map();
  const summaryParts = [];
  for (const role of roleNames) {
    const carriers = [];
    for (const kind of LOOP_ACTOR_KINDS) {
      const agentDir = actorKindDescriptor(kind)?.agentDir;
      if (!agentDir) continue;
      const st = statSync(join(targetHome, agentDir, "skills", role), { throwIfNoEntry: false });
      if (st !== undefined && st.isDirectory()) carriers.push(kind);
    }
    preCarriers.set(role, carriers);

    for (const kind of carriers) {
      if (!targets.includes(kind)) {
        err(
          `install.sh: note: role ${role} also lives on ${kind}, which is not in --target — left unrefreshed (add ${kind} to --target to refresh it)`,
        );
      }
    }

    for (const kind of loopTargets) {
      roleAssignments.get(kind)?.push(role);
    }
    summaryParts.push(
      carriers.length === 0 ? `${role}->${loopTargets.join(",")}(new)` : `${role}->${loopTargets.join(",")}`,
    );
  }

  if (summaryParts.length > 0) {
    log(`install.sh: roles: ${summaryParts.join(" ")}`);
  }

  // Only `director` stays primary-only; surface an older copy on non-primary kinds.
  for (const kind of LOOP_ACTOR_KINDS) {
    if (kind === primaryKind || !targets.includes(kind)) continue;
    const agentDir = actorKindDescriptor(kind)?.agentDir;
    if (!agentDir) continue;
    const dirStat = statSync(join(targetHome, agentDir, "skills", DIRECTOR_SKILL), { throwIfNoEntry: false });
    if (dirStat !== undefined && dirStat.isDirectory()) {
      err(
        `install.sh: note: ${DIRECTOR_SKILL} also exists on ${kind} — only the primary kind is refreshed; the old copy is kept (nothing is deleted)`,
      );
    }
  }

  return {
    roleAssignments,
    split: detectCrossPlatformRoleSplit(preCarriers, loopTargets),
  };
}

// ---------------------------------------------------------------------------
// CLI flag parsing & Usage
// ---------------------------------------------------------------------------

export const INSTALL_USAGE = `Usage: meerkat-taskpanel [install] [options]
       install.sh [options]

Install the Meerkat TaskPanel skills into one or more agent kinds, and
the server runtime tree. Works on macOS, Linux, and native Windows (Node >= 22).

With no options on a terminal, an interactive wizard asks every setting.
Piped input, --dry-run and --yes never prompt and keep the defaults.

Options:
  --target <target>  claude | codex | pi | antigravity | server | all
                    | openclaw | workbuddy | doubao-gui
                    (default: all — every loop agent above plus the server)
                    A comma-separated list is also accepted (claude,codex).
  --no-server       Install the agent-kind skills only, leaving the server out
  --prefix <home>   Install relative to <home> instead of the user home
  --profile <name>  Doubao GUI profile to install into (applies to --target doubao-gui)
  --agent-name <n>  Agent identity written into the agent bundle (default: Worker)
  --no-automation   Skip the scheduling units and taskd guard
  --claim-unassigned=yes|no
                    May the supervisor claim unassigned cards? (default yes)
  --assignee-only   Alias for --claim-unassigned=no
  --recover-stale=yes|no
                    Recover stale in_progress claims (default yes)
  --workflow=yes|no Run the supervisor's workflow sub-pass (default yes)
  --reviewer <n>    Deprecated and ignored; the installed role catalog owns review assignment
  --ping-interval <sec>
                    Liveness clock interval in seconds (default 60)
  --continue-interval <sec>
                    Tick clock interval in seconds (default 600)
  --continue=yes|no Enable the tick clock (default yes)
  --supervisor=enable|disable|status|none
                    Manage the supervisor daemon (default: enable).
                    Aliases: --enable-supervisor, --disable-supervisor, --supervisor-status
  --supervisor-actor-kinds <list>
                    Loop actor kind(s) the supervisor action applies to
  --supervisor-allow-non-login-home
                    Override the login-home safety guard for supervisor actions
  --scheduler <m>   auto | launchd | systemd | cron | schtasks (default: auto)
  --link            Link the board skill instead of copying it (Windows: directory junction
                    with copy fallback; skill hosts always copy)
  --force           Overwrite managed files (never .env, .data, roles/, or projects.json)
  --dry-run         Print destinations and change nothing
  --skip-web-build  Never try to build web/dist; server install is API-only if absent
  --skip-node-check Bypass the Node >= 22 runtime check
  -i, --interactive Ask every option in a wizard (works with piped answers)
  --yes, --non-interactive
                    Accept every default; never prompt (the CI form)
  -h, --help        Show this help
`;

/**
 * Parse unified installer CLI arguments (both `meerkat-taskpanel [install]` and `install.sh`).
 *
 * @param {string[]} argv
 * @param {{allowSubcommand?: boolean}} [options]
 */
export function parseInstallArgs(argv, { allowSubcommand = true } = {}) {
  const out = {
    command: null,
    target: "",
    prefixHome: "",
    agentName: "",
    noAutomation: false,
    claimUnassigned: "",
    recoverStale: "",
    workflow: "",
    reviewer: "",
    pingInterval: "",
    continueInterval: "",
    continueFlag: "",
    supervisor: "",
    supervisorActorKinds: "",
    supervisorAllowNonLoginHome: false,
    scheduler: "",
    link: false,
    force: false,
    dryRun: false,
    skipNodeCheck: false,
    skipWebBuild: false,
    noServer: false,
    doubaoProfile: "",
    interactive: false,
    yes: false,
    help: false,
    optionCount: 0,
    noArgs: argv.length === 0,
  };

  const appendTarget = (val) => {
    out.target = out.target ? `${out.target},${val}` : val;
  };

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    const take = (msg) => {
      if (i + 1 >= argv.length) throw new Error(msg);
      return argv[++i];
    };

    if (arg === "-h" || arg === "--help") {
      out.help = true;
    } else if (arg === "--target") {
      appendTarget(take("--target requires a value"));
      out.optionCount += 1;
    } else if (arg.startsWith("--target=")) {
      appendTarget(arg.slice("--target=".length));
      out.optionCount += 1;
    } else if (arg === "--prefix") {
      out.prefixHome = take("--prefix requires a value");
      out.optionCount += 1;
    } else if (arg.startsWith("--prefix=")) {
      out.prefixHome = arg.slice("--prefix=".length);
      out.optionCount += 1;
    } else if (arg === "--agent-name") {
      out.agentName = take("--agent-name requires a value");
      out.optionCount += 1;
    } else if (arg.startsWith("--agent-name=")) {
      out.agentName = arg.slice("--agent-name=".length);
      out.optionCount += 1;
    } else if (arg === "--no-automation") {
      out.noAutomation = true;
      out.optionCount += 1;
    } else if (arg === "--claim-unassigned") {
      out.claimUnassigned = take("--claim-unassigned requires a value (yes|no)");
      out.optionCount += 1;
    } else if (arg.startsWith("--claim-unassigned=")) {
      out.claimUnassigned = arg.slice("--claim-unassigned=".length);
      out.optionCount += 1;
    } else if (arg === "--assignee-only") {
      out.claimUnassigned = "no";
      out.optionCount += 1;
    } else if (arg === "--recover-stale") {
      out.recoverStale = take("--recover-stale requires a value (yes|no)");
      out.optionCount += 1;
    } else if (arg.startsWith("--recover-stale=")) {
      out.recoverStale = arg.slice("--recover-stale=".length);
      out.optionCount += 1;
    } else if (arg === "--workflow") {
      out.workflow = take("--workflow requires a value (yes|no)");
      out.optionCount += 1;
    } else if (arg.startsWith("--workflow=")) {
      out.workflow = arg.slice("--workflow=".length);
      out.optionCount += 1;
    } else if (arg === "--reviewer") {
      out.reviewer = take("--reviewer requires an agent name");
      out.optionCount += 1;
    } else if (arg.startsWith("--reviewer=")) {
      out.reviewer = arg.slice("--reviewer=".length);
      out.optionCount += 1;
    } else if (arg === "--ping-interval") {
      out.pingInterval = take("--ping-interval requires a number of seconds");
      out.optionCount += 1;
    } else if (arg.startsWith("--ping-interval=")) {
      out.pingInterval = arg.slice("--ping-interval=".length);
      out.optionCount += 1;
    } else if (arg === "--continue-interval") {
      out.continueInterval = take("--continue-interval requires a number of seconds");
      out.optionCount += 1;
    } else if (arg.startsWith("--continue-interval=")) {
      out.continueInterval = arg.slice("--continue-interval=".length);
      out.optionCount += 1;
    } else if (arg === "--continue") {
      out.continueFlag = take("--continue requires a value (yes|no)");
      out.optionCount += 1;
    } else if (arg.startsWith("--continue=")) {
      out.continueFlag = arg.slice("--continue=".length);
      out.optionCount += 1;
    } else if (arg === "--supervisor") {
      out.supervisor = take("--supervisor requires a value (enable|disable|status|none)");
      out.optionCount += 1;
    } else if (arg.startsWith("--supervisor=")) {
      out.supervisor = arg.slice("--supervisor=".length);
      out.optionCount += 1;
    } else if (arg === "--enable-supervisor") {
      out.supervisor = "enable";
      out.optionCount += 1;
    } else if (arg === "--disable-supervisor") {
      out.supervisor = "disable";
      out.optionCount += 1;
    } else if (arg === "--supervisor-status") {
      out.supervisor = "status";
      out.optionCount += 1;
    } else if (arg === "--supervisor-actor-kinds") {
      out.supervisorActorKinds = take(`--supervisor-actor-kinds requires a value (${LOOP_ACTOR_KINDS.join(",")})`);
      out.optionCount += 1;
    } else if (arg.startsWith("--supervisor-actor-kinds=")) {
      out.supervisorActorKinds = arg.slice("--supervisor-actor-kinds=".length);
      out.optionCount += 1;
    } else if (arg === "--supervisor-allow-non-login-home") {
      out.supervisorAllowNonLoginHome = true;
      out.optionCount += 1;
    } else if (arg === "--scheduler") {
      out.scheduler = take("--scheduler requires a value (auto|launchd|systemd|cron|schtasks)");
      out.optionCount += 1;
    } else if (arg.startsWith("--scheduler=")) {
      out.scheduler = arg.slice("--scheduler=".length);
      out.optionCount += 1;
    } else if (arg === "--link") {
      out.link = true;
      out.optionCount += 1;
    } else if (arg === "--force") {
      out.force = true;
      out.optionCount += 1;
    } else if (arg === "--dry-run") {
      out.dryRun = true;
      out.optionCount += 1;
    } else if (arg === "--skip-node-check") {
      out.skipNodeCheck = true;
      out.optionCount += 1;
    } else if (arg === "--skip-web-build") {
      out.skipWebBuild = true;
      out.optionCount += 1;
    } else if (arg === "--no-server") {
      out.noServer = true;
      out.optionCount += 1;
    } else if (arg === "--profile") {
      out.doubaoProfile = take("--profile requires a Doubao profile name");
      out.optionCount += 1;
    } else if (arg.startsWith("--profile=")) {
      out.doubaoProfile = arg.slice("--profile=".length);
      out.optionCount += 1;
    } else if (arg === "-i" || arg === "--interactive") {
      out.interactive = true;
      out.optionCount += 1;
    } else if (arg === "--yes" || arg === "--non-interactive") {
      out.yes = true;
      out.optionCount += 1;
    } else if (allowSubcommand && !arg.startsWith("-") && out.command === null) {
      out.command = arg;
    } else {
      throw new Error(`unknown option: ${arg}`);
    }
  }

  // `npx meerkat-taskpanel install` with no flags counts as argument-free for auto-wizard.
  if (out.command === "install" && out.optionCount === 0 && !out.help) {
    out.noArgs = true;
  }

  return out;
}

// ---------------------------------------------------------------------------
// Per-target installers
// ---------------------------------------------------------------------------

function installOneTarget({
  target,
  targetHome,
  serverRoot,
  configDir,
  repoRoot,
  agentName,
  humanName,
  kindOrder,
  isPrimary,
  roleSkills,
  noAutomation,
  claimUnassigned,
  recoverStale,
  workflow,
  pingInterval,
  continueInterval,
  continueFlag,
  supervisorAction,
  scheduler,
  allowNonLoginHome,
  link,
  force,
  dryRun,
  skipWebBuild,
  runtimeChanged,
  doubaoProfile,
  platform,
  env,
  nodeExecPath,
  log,
  err,
}) {
  if (target === "server") {
    if (link) {
      err("server: --link does not apply to the server target — the runtime tree is always copied");
    }
    const report = installServer({
      root: repoRoot,
      dest: serverRoot,
      force,
      dryRun,
      skipWebBuild,
      node: nodeExecPath,
      platform,
      log,
    });
    if (!report.ok) {
      err(`server-install: ${report.error}`);
      return { ok: false, changed: false };
    }
    seedEnvFile(join(serverRoot, ".env"), repoRoot, { dryRun, platform, log, err });
    return { ok: true, changed: report.changed === true };
  }

  if (isSkillHostTarget(target)) {
    if (target === "doubao-gui") {
      let resolved;
      try {
        resolved = resolveDoubaoProfile({
          home: targetHome,
          profile: doubaoProfile || null,
          platform,
          env,
        });
      } catch (error) {
        err(`doubao-gui: ${error instanceof Error ? error.message : String(error)}`);
        err("doubao-gui: nothing was written. For a manual import, generate the bundle:");
        err(`  node ${join(repoRoot, "scripts", "install", "lib", "skill-bundle.mjs")} --out meerkat-skills.zip`);
        return { ok: false, changed: false };
      }
      const userSkills = join(resolved.workspace, ".user_skills");
      log(`doubao-gui: profile ${resolved.profile}`);
      const okBoard = installSkill({
        agentDir: "",
        label: target,
        skill: BOARD_SKILL,
        copyOnly: true,
        explicitDest: join(userSkills, BOARD_SKILL),
        repoRoot,
        targetHome,
        configDir,
        link: false,
        force,
        dryRun,
        platform,
        log,
        err,
      }).ok;
      const okChat = okBoard
        ? installSkill({
            agentDir: "",
            label: target,
            skill: CHAT_SKILL,
            copyOnly: true,
            explicitDest: join(userSkills, CHAT_SKILL),
            repoRoot,
            targetHome,
            configDir,
            link: false,
            force,
            dryRun,
            platform,
            log,
            err,
          }).ok
        : false;
      return { ok: okBoard && okChat, changed: false };
    }

    const hostDir = actorKindDescriptor(target)?.agentDir;
    const okBoard = installSkill({
      agentDir: hostDir,
      label: target,
      skill: BOARD_SKILL,
      copyOnly: true,
      repoRoot,
      targetHome,
      configDir,
      link: false,
      force,
      dryRun,
      platform,
      log,
      err,
    }).ok;
    const okChat = okBoard
      ? installSkill({
          agentDir: hostDir,
          label: target,
          skill: CHAT_SKILL,
          copyOnly: true,
          repoRoot,
          targetHome,
          configDir,
          link: false,
          force,
          dryRun,
          platform,
          log,
          err,
        }).ok
      : false;
    return { ok: okBoard && okChat, changed: false };
  }

  // Loop actor kind: claude | codex | pi | antigravity
  const desc = actorKindDescriptor(target);
  if (!desc || !desc.loop || !desc.agentDir) {
    err(`install.sh: missing installer for target '${target}'`);
    return { ok: false, changed: false };
  }
  const agentDir = desc.agentDir;

  const boardRes = installSkill({
    agentDir,
    label: target,
    skill: BOARD_SKILL,
    copyOnly: false,
    repoRoot,
    targetHome,
    configDir,
    link,
    force,
    dryRun,
    platform,
    log,
    err,
  });
  if (!boardRes.ok) return { ok: false, changed: false };

  const teamOk = installTeamSkills({
    agentDir,
    label: target,
    isPrimary,
    roleSkills,
    repoRoot,
    targetHome,
    configDir,
    force,
    dryRun,
    platform,
    log,
    err,
  });
  if (!teamOk) return { ok: false, changed: false };

  const effectiveHuman = resolveHumanName({
    targetHome,
    agentDir,
    env: humanName ? { ...env, MEERKAT_TASKPANEL_HUMAN_NAME: humanName } : env,
    agentName,
    platform,
  });

  const { vars, stateDirExplicit } = buildTpVars({
    agentDir,
    actorKind: target,
    targetHome,
    repoRoot,
    configDir,
    agentName,
    humanName: effectiveHuman,
    claimUnassigned,
    recoverStale,
    workflow,
    kindOrder,
    pingInterval,
    continueInterval,
    continueFlag,
    dryRun,
    env,
    platform,
    nodeExecPath,
    err,
  });

  const isWin = platform === "win32";
  const shimTemplate = isWin ? "taskctl-shim.cmd" : "taskctl-shim.sh";

  try {
    if (target === "claude") {
      emitTemplate({
        templateRel: "claude/session-start.mjs",
        dest: vars.HOOK,
        vars,
        exec: !isWin,
        force,
        dryRun,
        log,
      });

      const settingsFile = join(targetHome, agentDir, "settings.json");
      if (dryRun) {
        log(`would merge ${settingsFile} (env.TASKCTL_AGENT / TASKCTL_ACTOR_KIND / TASKCTL_HUMAN + SessionStart hook)`);
      } else {
        const mergeArgs = [
          settingsFile,
          "--agent",
          vars.AGENT,
          "--kind",
          vars.ACTOR_KIND,
          "--human",
          vars.HUMAN,
          "--hook",
          hookCommandFor(vars.HOOK),
        ];
        if (force) mergeArgs.push("--force");
        const merged = cmdMergeSettings(mergeArgs);
        log(merged.detail);
      }

      emitTemplate({
        templateRel: shimTemplate,
        dest: vars.SHIM,
        vars,
        exec: !isWin,
        force,
        dryRun,
        crlf: isWin,
        log,
      });
      reconcileTaskctlOnPath({
        targetHome,
        shimPath: vars.SHIM,
        shimDir: vars.SHIM_DIR,
        actorKind: target,
        vars,
        dryRun,
        platform,
        env,
        log,
      });

      for (const cmdName of ["board", "claim", "deliver"]) {
        emitTemplate({
          templateRel: `claude/commands/${cmdName}.md`,
          dest: join(targetHome, agentDir, "commands", `${cmdName}.md`),
          vars,
          force,
          dryRun,
          log,
        });
      }

      const schedOk = installScheduling({
        vars,
        isPrimary,
        supervisorAction,
        scheduler,
        allowNonLoginHome,
        runtimeChanged,
        force,
        dryRun,
        platform,
        env,
        nodeExecPath,
        log,
        err,
      });
      if (!schedOk) return { ok: false, changed: false };
      writeAgentConfig({ vars, stateDirExplicit, force, dryRun, log, err });
      return { ok: true, changed: false };
    }

    if (target === "codex") {
      emitTemplate({
        templateRel: shimTemplate,
        dest: vars.SHIM,
        vars,
        exec: !isWin,
        force,
        dryRun,
        crlf: isWin,
        log,
      });
      reconcileTaskctlOnPath({
        targetHome,
        shimPath: vars.SHIM,
        shimDir: vars.SHIM_DIR,
        actorKind: target,
        vars,
        dryRun,
        platform,
        env,
        log,
      });

      const agentsMd = join(targetHome, agentDir, "AGENTS.md");
      if (dryRun) {
        log(`would update ${agentsMd} (append/replace meerkat-taskpanel block)`);
      } else {
        const snippetArgs = [
          agentsMd,
          join(TEMPLATES_DIR, "codex", "AGENTS.md.snippet"),
          "--marker",
          "meerkat-taskpanel",
        ];
        if (force) snippetArgs.push("--force");
        const res = cmdSnippet(snippetArgs, toTpEnv(vars));
        log(res.detail);
      }

      if (noAutomation) {
        log("codex: --no-automation — skipping the scheduling units");
        const code = applySupervisorStep({
          action: supervisorAction,
          scheduler,
          allowNonLoginHome,
          dryRun,
          force,
          vars,
          env,
          nodeExecPath,
          log,
          err,
        });
        return { ok: code === 0, changed: false };
      }

      const schedOk = installScheduling({
        vars,
        isPrimary,
        supervisorAction,
        scheduler,
        allowNonLoginHome,
        runtimeChanged,
        force,
        dryRun,
        platform,
        env,
        nodeExecPath,
        log,
        err,
      });
      if (!schedOk) return { ok: false, changed: false };
      writeAgentConfig({ vars, stateDirExplicit, force, dryRun, log, err });
      return { ok: true, changed: false };
    }

    if (target === "pi") {
      emitTemplate({
        templateRel: shimTemplate,
        dest: vars.SHIM,
        vars,
        exec: !isWin,
        force,
        dryRun,
        crlf: isWin,
        log,
      });
      reconcileTaskctlOnPath({
        targetHome,
        shimPath: vars.SHIM,
        shimDir: vars.SHIM_DIR,
        actorKind: target,
        vars,
        dryRun,
        platform,
        env,
        log,
      });

      const schedOk = installScheduling({
        vars,
        isPrimary,
        supervisorAction,
        scheduler,
        allowNonLoginHome,
        runtimeChanged,
        force,
        dryRun,
        platform,
        env,
        nodeExecPath,
        log,
        err,
      });
      if (!schedOk) return { ok: false, changed: false };
      writeAgentConfig({ vars, stateDirExplicit, force, dryRun, log, err });
      return { ok: true, changed: false };
    }

    if (target === "antigravity") {
      emitTemplate({
        templateRel: shimTemplate,
        dest: vars.SHIM,
        vars,
        exec: !isWin,
        force,
        dryRun,
        crlf: isWin,
        log,
      });
      reconcileTaskctlOnPath({
        targetHome,
        shimPath: vars.SHIM,
        shimDir: vars.SHIM_DIR,
        actorKind: target,
        vars,
        dryRun,
        platform,
        env,
        log,
      });

      if (noAutomation) {
        log("antigravity: --no-automation — skipping the scheduling units");
        const code = applySupervisorStep({
          action: supervisorAction,
          scheduler,
          allowNonLoginHome,
          dryRun,
          force,
          vars,
          env,
          nodeExecPath,
          log,
          err,
        });
        return { ok: code === 0, changed: false };
      }

      const schedOk = installScheduling({
        vars,
        isPrimary,
        supervisorAction,
        scheduler,
        allowNonLoginHome,
        runtimeChanged,
        force,
        dryRun,
        platform,
        env,
        nodeExecPath,
        log,
        err,
      });
      if (!schedOk) return { ok: false, changed: false };
      writeAgentConfig({ vars, stateDirExplicit, force, dryRun, log, err });
      return { ok: true, changed: false };
    }
  } catch (error) {
    err(`${target}: ${error instanceof Error ? error.message : String(error)}`);
    return { ok: false, changed: false };
  }

  return { ok: false, changed: false };
}

// ---------------------------------------------------------------------------
// Main orchestrator entry
// ---------------------------------------------------------------------------

/**
 * Execute the complete Meerkat TaskPanel installation flow.
 *
 * @param {string[]} argv
 * @param {{
 *   env?: NodeJS.ProcessEnv,
 *   platform?: string,
 *   repoRoot?: string,
 *   nodeExecPath?: string,
 *   nodeVersion?: string,
 *   stdinIsTTY?: boolean,
 *   readLine?: () => string|null,
 *   stdout?: (text: string) => void,
 *   stderr?: (text: string) => void,
 *   invokedVia?: "cli"|"install.sh",
 * }} [io]
 * @returns {Promise<number>} process exit code
 */
export async function runInstaller(argv, io = {}) {
  const env = { ...(io.env ?? process.env) };
  const platform = io.platform ?? process.platform;
  const repoRoot = io.repoRoot ?? REPO_ROOT;
  const nodeExecPath = io.nodeExecPath ?? process.execPath;
  const nodeVersion = io.nodeVersion ?? process.versions.node;
  const invokedVia = io.invokedVia ?? (env.MEERKAT_TASKPANEL_INVOKED_VIA === "install.sh" ? "install.sh" : "cli");
  const writeOut = io.stdout ?? ((s) => process.stdout.write(s));
  const writeErr = io.stderr ?? ((s) => process.stderr.write(s));
  const log = (line = "") => writeOut(`${line}\n`);
  const err = (line = "") => writeErr(`${line}\n`);
  const stdinIsTTY = io.stdinIsTTY ?? Boolean(process.stdin.isTTY);
  const readLine = io.readLine ?? createLineReader();

  const die = (msg) => {
    err(`install.sh: ${msg}`);
    return 2;
  };

  let parsed;
  try {
    parsed = parseInstallArgs(argv, { allowSubcommand: invokedVia === "cli" });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (invokedVia === "cli") {
      err(`meerkat-taskpanel: ${message}`);
    } else {
      err(`install.sh: ${message}`);
      writeErr(INSTALL_USAGE);
    }
    return 2;
  }

  if (parsed.help) {
    writeOut(INSTALL_USAGE);
    return 0;
  }

  if (parsed.command !== null && parsed.command !== "install") {
    err(`meerkat-taskpanel: unknown command: ${parsed.command}`);
    return 2;
  }

  // Runtime floor, before anything is dispatched.
  const skipNodeCheck = parsed.skipNodeCheck || env.MEERKAT_TASKPANEL_SKIP_NODE_CHECK === "1";
  if (skipNodeCheck) {
    log("install.sh: --skip-node-check — not checking the Node version");
  } else {
    const nodeCheck = requireNode({ env, skipCheck: false, nodeVersion, err });
    if (!nodeCheck.ok) {
      err("install.sh: aborting (re-run with --skip-node-check to bypass this check).");
      return 2;
    }
  }

  let dryRun = parsed.dryRun || env.MEERKAT_TASKPANEL_DRY_RUN === "1";
  const noAutomation = parsed.noAutomation || env.MEERKAT_TASKPANEL_NO_AUTOMATION === "1";
  let skipWebBuild = parsed.skipWebBuild || env.MEERKAT_TASKPANEL_SKIP_WEB_BUILD === "1";
  let link = parsed.link || env.MEERKAT_TASKPANEL_LINK === "1";
  const force = parsed.force || env.MEERKAT_TASKPANEL_FORCE === "1";

  let targetRaw = parsed.target;
  let prefixHome = parsed.prefixHome;
  let humanName = env.MEERKAT_TASKPANEL_HUMAN_NAME || "";
  let claimUnassignedFlag = parsed.claimUnassigned;
  let recoverStaleFlag = parsed.recoverStale;
  let workflowFlag = parsed.workflow;
  let continueFlagArg = parsed.continueFlag;
  let supervisorFlag = parsed.supervisor;
  let schedulerFlag = parsed.scheduler;

  let interactivePrompts = false;
  if (
    wizardShouldRun({
      interactive: parsed.interactive,
      yes: parsed.yes,
      dryRun,
      noArgs: parsed.noArgs,
      stdinIsTTY,
    })
  ) {
    const wizardRes = runWizard(
      {
        prefixHome,
        target: targetRaw,
        noServer: parsed.noServer,
        humanName,
        agentName: parsed.agentName || env.MEERKAT_TASKPANEL_AGENT_NAME || "Worker",
        link,
        skipWebBuild,
        claimUnassigned: claimUnassignedFlag,
        recoverStale: recoverStaleFlag,
        workflow: workflowFlag,
        continueFlag: continueFlagArg,
        supervisor: supervisorFlag,
        scheduler: schedulerFlag,
      },
      {
        readLine,
        writeErr,
        env,
        home: env.HOME || homedir(),
        defaultHumanName: (h) => resolveHumanName({ targetHome: h, env, agentName: parsed.agentName || "Worker", platform }),
      },
    );
    if (wizardRes.cancelled) {
      err("install.sh: cancelled — nothing was installed.");
      return 2;
    }
    prefixHome = wizardRes.values.prefixHome;
    targetRaw = wizardRes.values.target;
    humanName = wizardRes.values.humanName;
    link = wizardRes.values.link;
    skipWebBuild = wizardRes.values.skipWebBuild;
    claimUnassignedFlag = wizardRes.values.claimUnassigned;
    recoverStaleFlag = wizardRes.values.recoverStale;
    workflowFlag = wizardRes.values.workflow;
    continueFlagArg = wizardRes.values.continueFlag;
    supervisorFlag = wizardRes.values.supervisor;
    schedulerFlag = wizardRes.values.scheduler;
    env.MEERKAT_TASKPANEL_HUMAN_NAME = humanName;
  } else if (stdinIsTTY && !dryRun && !parsed.yes) {
    interactivePrompts = true;
  }

  // Normalize target list.
  const effectiveTargetRaw = targetRaw || "all";
  const targets = [];
  const addTarget = (entry) => {
    if (entry === "server" && parsed.noServer) return;
    if (!targets.includes(entry)) targets.push(entry);
  };

  for (const raw of effectiveTargetRaw.split(",")) {
    const entry = raw.trim();
    if (entry === "") continue;
    if (entry === "all") {
      // Preserves commit 61ecc36b: `--target all` includes antigravity + server.
      for (const kind of LOOP_ACTOR_KINDS) addTarget(kind);
      addTarget("server");
    } else if (entry === "server" || isLoopActorKind(entry) || isSkillHostTarget(entry)) {
      addTarget(entry);
    } else {
      return die(
        `invalid --target: ${entry} (expected ${[...LOOP_ACTOR_KINDS, "server", "openclaw", "workbuddy", "doubao-gui", "all"].join("|")})`,
      );
    }
  }

  if (targets.length === 0) {
    if (parsed.noServer) {
      return die("no targets selected — --no-server leaves no agent to install");
    }
    return die("no targets selected");
  }

  const doubaoProfile = parsed.doubaoProfile || env.MEERKAT_TASKPANEL_DOUBAO_PROFILE || "";
  if (doubaoProfile !== "" && !targets.includes("doubao-gui")) {
    return die("--profile only applies to --target doubao-gui");
  }

  const rawHome = prefixHome || env.MEERKAT_TASKPANEL_TARGET_HOME || env.HOME || homedir();
  const targetHome = resolve(rawHome);
  const serverRoot = join(targetHome, ".meerkat-taskpanel");

  const serverSelected = targets.includes("server");
  const hasKindTarget = targets.some((t) => isLoopActorKind(t));
  const hasSkillHost = targets.some((t) => isSkillHostTarget(t));
  const skillHostOnly = hasSkillHost && !hasKindTarget && !serverSelected;

  if (serverSelected) {
    const rest = targets.filter((t) => t !== "server");
    targets.length = 0;
    targets.push("server", ...rest);
    env.MEERKAT_TASKPANEL_REPO = serverRoot;
    env.MEERKAT_TASKPANEL_ENV_FILE = join(serverRoot, ".env");
  }

  if (skillHostOnly) interactivePrompts = false;

  const agentName = parsed.agentName || env.MEERKAT_TASKPANEL_AGENT_NAME || "Worker";

  // Resolve policies.
  const claimRes = claimUnassignedValue(
    claimUnassignedFlag || env.MEERKAT_TASKPANEL_CLAIM_UNASSIGNED || "",
    interactivePrompts,
    { err, writeErr, readLine },
  );
  if (!claimRes.ok) return 2;
  const claimUnassigned = claimRes.value;
  if (!skillHostOnly) {
    log(`install.sh: claim unassigned tasks: ${claimUnassigned}`);
  }

  const recoverStale = recoverStaleFlag || env.MEERKAT_TASKPANEL_RECOVER_STALE || "yes";
  const workflow = workflowFlag || env.MEERKAT_TASKPANEL_WORKFLOW || "yes";
  if (parsed.reviewer) {
    err("install.sh: warning: --reviewer is deprecated and ignored; a review card's assignee selects the reviewer role");
  }
  if (recoverStale !== "yes" && recoverStale !== "no") {
    return die(`--recover-stale must be yes or no (got '${recoverStale}')`);
  }
  if (workflow !== "yes" && workflow !== "no") {
    return die(`--workflow must be yes or no (got '${workflow}')`);
  }
  if (!skillHostOnly) {
    log(`install.sh: recover stale claims: ${recoverStale}`);
    log(`install.sh: workflow: ${workflow}; review assignee: the installed role catalog's default reviewer`);
  }

  const pingInterval = parsed.pingInterval || env.MEERKAT_TASKPANEL_PING_INTERVAL || "60";
  const continueInterval = parsed.continueInterval || env.MEERKAT_TASKPANEL_CONTINUE_INTERVAL || "600";
  const continueFlag = continueFlagArg || env.MEERKAT_TASKPANEL_CONTINUE || "yes";
  if (!/^[0-9]+$/.test(pingInterval) || Number.parseInt(pingInterval, 10) <= 0) {
    return die(`--ping-interval must be a positive integer (got '${pingInterval}')`);
  }
  if (!/^[0-9]+$/.test(continueInterval) || Number.parseInt(continueInterval, 10) <= 0) {
    return die(`--continue-interval must be a positive integer (got '${continueInterval}')`);
  }
  if (continueFlag !== "yes" && continueFlag !== "no") {
    return die(`--continue must be yes or no (got '${continueFlag}')`);
  }
  if (!skillHostOnly) {
    log(`install.sh: ping every ${pingInterval}s; continue every ${continueInterval}s (${continueFlag})`);
  }

  // Supervisor resolution.
  const supRes = supervisorValue(
    supervisorFlag || env.MEERKAT_TASKPANEL_SUPERVISOR || "",
    interactivePrompts,
    { err, writeErr, readLine },
  );
  if (!supRes.ok) return 2;
  const supervisor = supRes.value;

  const allowNonLoginHome =
    parsed.supervisorAllowNonLoginHome || env.MEERKAT_TASKPANEL_SUPERVISOR_ALLOW_NON_LOGIN_HOME === "1";

  const scheduler = schedulerFlag || env.MEERKAT_TASKPANEL_SCHEDULER || "auto";
  if (!["auto", "launchd", "systemd", "cron", "schtasks"].includes(scheduler)) {
    return die(`invalid --scheduler: ${scheduler} (expected auto|launchd|systemd|cron|schtasks)`);
  }

  const supKindsRes = supervisorActorKindsValue(supervisor, parsed.supervisorActorKinds, targets, { err });
  if (!supKindsRes.ok) return 2;
  let supervisorActorKinds = supKindsRes.kinds;

  // Preserves commit c4ec0d3d: default `--target all` upgrade keeps a single already-loaded
  // loop supervisor as the primary kind instead of switching back to `claude`.
  if (
    supervisor === "enable" &&
    parsed.supervisorActorKinds === "" &&
    !dryRun &&
    effectiveTargetRaw === "all"
  ) {
    const inheritArgs = ["machine-status", "--home", targetHome, "--agent", agentName, "--loaded-kinds"];
    if (allowNonLoginHome) inheritArgs.push("--allow-non-login-home");
    const probed = runSupervisorHelper(inheritArgs, env, { nodeExecPath, forward: false, log, err });
    if (probed.status === 0) {
      const loadedKinds = (probed.stdout ?? "").trim().split(/\s+/).filter(Boolean);
      if (loadedKinds.length === 1 && targets.includes(loadedKinds[0])) {
        if (supervisorActorKinds[0] !== loadedKinds[0]) {
          supervisorActorKinds = [loadedKinds[0]];
          log(`install.sh: supervisor: keeping already-loaded ${loadedKinds[0]} as primary kind`);
        }
      }
    }
  }

  const supervisorKindsCsv = supervisorActorKinds.join(",");
  const supervisorLoopKindCount = targets.filter((t) => isLoopActorKind(t)).length;

  let primaryKind = supervisor === "enable" && supervisorActorKinds.length > 0 ? supervisorActorKinds[0] : "";
  const kindOrder = defaultKindOrder(primaryKind, targets);
  if (kindOrder !== "") {
    log(`install.sh: agent kind order: ${kindOrder}`);
  }

  if (!primaryKind) primaryKind = primaryAgentKind(targets);

  const configDir = resolve(env.MEERKAT_TASKPANEL_CONFIG_DIR || env.MEERKAT_TASKPANEL_REPO || repoRoot);
  const { roleAssignments, split: legacyRoleSplit } = planRolePlacement({
    targets,
    primaryKind,
    targetHome,
    configDir,
    repoRoot,
    log,
    err,
  });

  if (legacyRoleSplit.hasSplit) {
    const boardEnvFile = env.MEERKAT_TASKPANEL_ENV_FILE || join(serverRoot, ".env");
    const boardRules = await countBoardLlmRoutingRules({
      serverRoot,
      configDir,
      envFile: boardEnvFile,
      env,
    });
    if (boardRules.ruleCount === 0) {
      err(
        `install.sh: note: detected a prior cross-platform role split on disk (${legacyRoleSplit.summary}) with no LLM routing rules configured on the board.`,
      );
      err(
        "install.sh: note: role skills now install across every loop platform in --target (install location no longer decides routing).",
      );
      err(
        "install.sh: note: open the board UI (Agents -> Routing rules, B28) and use one-click routing initialization (TP-0751) to preserve your preferred platform/model per role.",
      );
    }
  }

  if (supervisor && supervisorKindsCsv) {
    log(`install.sh: supervisor: ${supervisor} (kinds:${supervisorKindsCsv}, scheduler: ${scheduler})`);
    if (supervisor === "enable" && supervisorLoopKindCount > 1 && parsed.supervisorActorKinds === "") {
      log(
        `install.sh: supervisor: one loop supervisor per machine — ${supervisorKindsCsv} is the primary kind; it holds the other kinds' sessions too, so role placement is how another platform joins`,
      );
    } else if (supervisor !== "enable") {
      log("install.sh: supervisor: every loop kind in --target, so no stray is left");
    }
  } else if (supervisor && !skillHostOnly) {
    log(`install.sh: supervisor: ${supervisor} — no loop actor kind to act on`);
  }

  // Preflight (BM-18): fail before any state is written.
  if (!dryRun) {
    let preflightOk = true;
    for (const target of targets) {
      let dir = null;
      let what = "";
      if (target === "server") {
        dir = serverRoot;
        what = "the server runtime tree";
      } else if (target !== "doubao-gui") {
        const agentDir = actorKindDescriptor(target)?.agentDir;
        if (agentDir) {
          dir = join(targetHome, agentDir, "skills");
          what = `the ${target} skills directory`;
        }
      }
      if (dir !== null) {
        if (!preflightDirOk(dir, what, "choose another --prefix", err)) preflightOk = false;
        if (!preflightWritable(dir, what, "choose another --prefix", err)) preflightOk = false;
      }
    }

    if (hasKindTarget) {
      const cfgWhat = `the per-kind config root (${configDir})`;
      const cfgRemedy = "set MEERKAT_TASKPANEL_CONFIG_DIR to a writable directory";
      if (preflightDirOk(configDir, cfgWhat, cfgRemedy, err)) {
        if (!preflightWritable(configDir, cfgWhat, cfgRemedy, err)) preflightOk = false;
      } else {
        preflightOk = false;
      }
    }

    if (preflightOk && !noAutomation && env.MEERKAT_TASKPANEL_SKIP_TASKD_SERVICE !== "1" && !skillHostOnly) {
      const boardEnv = env.MEERKAT_TASKPANEL_ENV_FILE || join(repoRoot, ".env");
      const portRes = await portPreflight({ envFile: boardEnv, prefix: targetHome, env, platform });
      if (portRes.status === "skip") {
        log(`install.sh: preflight: the port check is skipped (${portRes.reason})`);
      } else if (portRes.status === "refuse") {
        err(`install.sh: preflight: ${portRes.reason}`);
        err("install.sh: preflight failed — nothing was installed");
        return 2;
      }
    }

    if (!preflightOk) {
      err("install.sh: preflight failed — nothing was installed");
      return 2;
    }
  }

  if (dryRun) {
    log("install.sh: dry run — no files will be changed");
  }

  // Seed shared `.env` once when loop kinds are installed.
  if (hasKindTarget) {
    const sharedEnvPath = env.MEERKAT_TASKPANEL_ENV_FILE || join(repoRoot, ".env");
    seedEnvFile(sharedEnvPath, repoRoot, { dryRun, platform, log, err });
  }

  let serverInstalled = false;
  let serverTreeChanged = env.MEERKAT_TASKPANEL_RUNTIME_CHANGED === "1";
  let guardInstalled = false;

  const installTaskdGuard = () => {
    if (noAutomation) {
      log("taskd guard: skipped (--no-automation)");
      return true;
    }
    if (dryRun) {
      log("taskd guard: skipped (dry-run)");
      return true;
    }
    if (env.MEERKAT_TASKPANEL_SKIP_TASKD_SERVICE === "1") {
      log("taskd guard: skipped (MEERKAT_TASKPANEL_SKIP_TASKD_SERVICE=1 — tests only)");
      return true;
    }

    const args = [join(LIB_DIR, "taskd-guard.mjs"), "install", "--prefix", targetHome];
    if (serverInstalled) {
      args.push("--root", serverRoot, "--data-dir", join(serverRoot, ".data"));
    }
    if (force) args.push("--force");
    if (serverInstalled && serverTreeChanged) args.push("--restart-if-changed");

    const res = spawnSync(nodeExecPath, args, { encoding: "utf8", env });
    if (res.stdout) writeOut(res.stdout);
    if (res.stderr) writeErr(res.stderr);
    return res.status === 0;
  };

  const installTaskdGuardStep = () => {
    log();
    if (skillHostOnly) {
      log("taskd guard: skipped (a skill-host install creates no daemon)");
    } else if (!installTaskdGuard()) {
      err("install.sh: the taskd guard step failed (see the message above)");
    }
  };

  let exitStatus = 0;
  const summaryLines = [];

  for (const target of targets) {
    log(`install.sh: ${target}`);
    const kindSupervisor = supervisorActorKinds.includes(target) ? supervisor : "";
    const isPrimary = target === primaryKind;
    const kindRoles = isLoopActorKind(target) ? (roleAssignments.get(target) ?? []) : [];

    const res = installOneTarget({
      target,
      targetHome,
      serverRoot,
      configDir,
      repoRoot,
      agentName,
      humanName,
      kindOrder,
      isPrimary,
      roleSkills: kindRoles,
      noAutomation,
      claimUnassigned,
      recoverStale,
      workflow,
      pingInterval,
      continueInterval,
      continueFlag,
      supervisorAction: kindSupervisor,
      scheduler,
      allowNonLoginHome,
      link,
      force,
      dryRun,
      skipWebBuild,
      runtimeChanged: serverTreeChanged,
      doubaoProfile,
      platform,
      env,
      nodeExecPath,
      log,
      err,
    });

    if (res.ok) {
      if (target === "server") {
        serverInstalled = true;
        if (res.changed) serverTreeChanged = true;
        summaryLines.push(`OK   server — ${serverRoot}`);
        // server -> taskd guard -> agent kinds (TP-0549)
        installTaskdGuardStep();
        guardInstalled = true;
      } else if (isSkillHostTarget(target)) {
        const hostDir = actorKindDescriptor(target)?.agentDir;
        if (hostDir) {
          summaryLines.push(`OK   ${target} — ${join(targetHome, hostDir, "skills")}`);
        } else {
          summaryLines.push(`OK   ${target} — the active Doubao profile's .user_skills/`);
        }
      } else {
        summaryLines.push(`OK   ${target} — ${targetHome}`);
      }
    } else {
      summaryLines.push(`FAIL ${target} — see the message above (re-run with --force to overwrite an existing install)`);
      exitStatus = 1;
    }
  }

  // Machine-level supervisor report.
  const showMachineView =
    supervisor &&
    !dryRun &&
    supervisorKindsCsv !== "" &&
    (supervisor === "status" || (supervisor === "enable" && supervisorLoopKindCount > 1));
  if (showMachineView) {
    const machineArgs = [
      "machine-status",
      "--home",
      targetHome,
      "--agent",
      agentName,
      "--enabled",
      supervisorKindsCsv,
      "--action",
      supervisor,
    ];
    if (allowNonLoginHome) machineArgs.push("--allow-non-login-home");
    runSupervisorHelper(machineArgs, env, { nodeExecPath, forward: true, log, err });
  }

  if (serverInstalled && env.MEERKAT_TASKPANEL_HUMAN_NAME) {
    ensureFileKey(join(serverRoot, ".env"), "TASKCTL_HUMAN", env.MEERKAT_TASKPANEL_HUMAN_NAME, { dryRun, log });
  }

  // Project-map sweep across agent homes.
  if (hasKindTarget) {
    for (const [kindDir, kind] of [
      [".claude", "claude"],
      [".openclaw", "openclaw"],
      [".codex", "codex"],
      [".agents", "pi"],
    ]) {
      const skillPath = join(targetHome, kindDir, "skills", BOARD_SKILL);
      if (isSymlink(skillPath)) {
        let linkTarget = "";
        try {
          linkTarget = realpathSync(skillPath);
        } catch {
          linkTarget = "";
        }
        if (linkTarget !== "" && isPathInside(linkTarget, configDir, platform)) {
          runProjectMapMigration({
            into: configDir,
            from: join(skillPath, "projects.json"),
            label: kind,
            dryRun,
            log,
            err,
          });
        } else if (existsSync(join(skillPath, "projects.json"))) {
          log(
            `${kind}: linked skill outside the config root — left ${join(skillPath, "projects.json")} alone; register it with taskctl project map set and remove the old file`,
          );
        }
      } else {
        runProjectMapMigration({
          into: configDir,
          from: join(skillPath, "projects.json"),
          label: kind,
          dryRun,
          log,
          err,
        });
      }

      for (const legacyName of legacyBoardSkillNames(BOARD_SKILL)) {
        const legacy = join(targetHome, kindDir, "skills", legacyName);
        if (!isSymlink(legacy)) {
          runProjectMapMigration({
            into: configDir,
            from: join(legacy, "projects.json"),
            label: kind,
            dryRun,
            log,
            err,
          });
        }
      }
    }
  }

  // Strip retired MEERKAT_TASKPANEL_PROJECTS_JSON from shared .env and per-kind configs.
  const sharedEnv = env.MEERKAT_TASKPANEL_ENV_FILE || join(repoRoot, ".env");
  stripEnvKey(sharedEnv, "MEERKAT_TASKPANEL_PROJECTS_JSON", { dryRun, platform, log, err });
  for (const kind of ["claude", "openclaw", "codex", "pi", "antigravity"]) {
    stripEnvKey(join(configDir, `.env.${kind}`), "MEERKAT_TASKPANEL_PROJECTS_JSON", { dryRun, platform, log, err });
  }

  // Stop the local event hub when the server tree changed.
  log();
  if (serverInstalled && serverTreeChanged) {
    if (dryRun) {
      log("hub: skipped (dry-run)");
    } else if (noAutomation) {
      log("hub: skipped (--no-automation)");
    } else if (env.MEERKAT_TASKPANEL_SKIP_HUB_STOP === "1") {
      log("hub: skipped (MEERKAT_TASKPANEL_SKIP_HUB_STOP=1 — tests only)");
    } else {
      const installedCli = join(serverRoot, "src", "cli", "index.mjs");
      if (!existsSync(installedCli)) {
        log("hub: skipped (the installed CLI is missing)");
      } else {
        const hubRes = spawnSync(nodeExecPath, [installedCli, "events", "hub", "--stop", "--as-human"], {
          encoding: "utf8",
          env: { ...env, TASKD_NO_AUTOSTART: "1" },
        });
        const hubOut = `${hubRes.stdout ?? ""}${hubRes.stderr ?? ""}`.trimEnd();
        if (hubRes.status === 0) {
          if (hubOut !== "") log(`hub: ${hubOut}`);
        } else {
          log("hub: could not stop the local event hub — the next consumer keeps the old code until it exits");
          if (hubOut !== "") err(hubOut);
        }
      }
    }
  }

  if (!guardInstalled) {
    installTaskdGuardStep();
  }

  log();
  log("== install summary ==");
  for (const line of summaryLines) log(line);

  if (exitStatus !== 0) {
    log();
    err(`install.sh: one or more agent kinds failed (exit ${exitStatus})`);
  } else {
    log();
    if (dryRun) {
      log("install.sh: dry run complete — nothing was changed");
    } else if (skillHostOnly) {
      log("install.sh: done. The skill host loads its two skills from the directory above; its agent");
      log("             runs `taskctl` from PATH, or with MEERKAT_TASKPANEL_ROOT/REPO set.");
      log("             See docs/ops/install.md § Personal-assistant skill hosts.");
    } else {
      log("install.sh: done. Next step: register the agent's plugin/bundle (see docs/ops/install.md),");
      log("             or point the agent at the installed skill directory.");
    }
  }

  if (serverInstalled && !dryRun) {
    log();
    log(`Installed under ${serverRoot}`);
    log(`  taskd:   ${join(serverRoot, "bin", launcherFileName("taskd", platform))}`);
    log(`  taskctl: ${join(serverRoot, "bin", launcherFileName("taskctl", platform))}`);
    log(`Add ${join(serverRoot, "bin")} to PATH, or use \`npm install -g meerkat-taskpanel\`.`);
  }

  return exitStatus;
}
