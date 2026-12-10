/**
 * Whether an actor kind can actually start a session.
 *
 * "Available" is a claim about the CLI, not about the skill tree: a role whose
 * skill is installed but whose CLI is missing would be dispatched onto a
 * platform that cannot run, so the supervisor probes the command it would spawn.
 *
 * The probe is deliberately small and offline — a PATH lookup with no process
 * spawn (spawning `--version` would be slower and can hang). An operator whose
 * CLI lives outside PATH uses the loop's `--cli` escape hatch, which the caller
 * passes as `bins`.
 *
 * Node builtins only.
 */

import { accessSync, constants, statSync } from "node:fs";
import { posix, win32 } from "node:path";

import { kindCommands } from "../foundation/actor-kinds.mjs";

/** The command each resident adapter spawns when `--cli` is not given. */
const KIND_COMMANDS = kindCommands();

/** Windows executable extensions used when `PATHEXT` is absent. */
export const DEFAULT_WIN32_PATHEXT = Object.freeze([".com", ".exe", ".bat", ".cmd"]);

/** Read an environment variable, case-insensitively on Windows (`Path` vs `PATH`). */
function readEnvVar(env, keyName, platform) {
  if (env === null || env === undefined) return undefined;
  if (Object.hasOwn(env, keyName) && env[keyName] !== undefined) return env[keyName];
  if (platform !== "win32") return undefined;
  const target = keyName.toLowerCase();
  for (const key of Object.keys(env)) {
    if (key.toLowerCase() === target && env[key] !== undefined) return env[key];
  }
  return undefined;
}

/** Normalized lowercase extensions from `PATHEXT` (or Windows defaults). */
function parseWin32PathExts(env) {
  const raw = readEnvVar(env, "PATHEXT", "win32");
  if (typeof raw !== "string" || raw.trim() === "") return [...DEFAULT_WIN32_PATHEXT];
  const exts = [];
  for (const part of raw.split(";")) {
    const trimmed = part.trim().toLowerCase();
    if (trimmed === "") continue;
    const ext = trimmed.startsWith(".") ? trimmed : `.${trimmed}`;
    if (!exts.includes(ext)) exts.push(ext);
  }
  return exts.length > 0 ? exts : [...DEFAULT_WIN32_PATHEXT];
}

/** Whether `command` includes a path separator or absolute root on `platform`. */
function hasPathSeparator(command, platform) {
  if (platform === "win32") {
    return command.includes("/") || command.includes("\\") || win32.isAbsolute(command);
  }
  return command.includes("/") || posix.isAbsolute(command);
}

/**
 * Whether `candidate` is an executable regular file (never a directory).
 *
 * On POSIX, checks both `isFile()` and `X_OK`. On Windows, `X_OK` is not
 * meaningful for `.cmd`/`.bat` scripts; `PATHEXT` matching + `isFile()` is the
 * executable check.
 */
function isExecutableFile(candidate, { platform, stat, access }) {
  let info;
  try {
    info = stat(candidate);
  } catch {
    return false;
  }
  if (!info || typeof info.isFile !== "function" || !info.isFile()) return false;
  if (platform === "win32") return true;
  try {
    access(candidate, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

/** Resolve one base path on Windows against `PATHEXT` extensions. */
function resolveWin32Candidate(base, exts, io) {
  const lower = base.toLowerCase();
  if (exts.some((ext) => lower.endsWith(ext))) {
    return isExecutableFile(base, { platform: "win32", ...io }) ? base : null;
  }
  for (const ext of exts) {
    const withExt = `${base}${ext}`;
    if (isExecutableFile(withExt, { platform: "win32", ...io })) return withExt;
  }
  return null;
}

/**
 * Resolve one command against PATH. An absolute or separator-qualified path is
 * checked directly (with `PATHEXT` on `win32`).
 *
 * @param {string} command
 * @param {{
 *   env?: NodeJS.ProcessEnv,
 *   platform?: string,
 *   stat?: typeof statSync,
 *   access?: typeof accessSync,
 * }} [options]
 * @returns {string|null} the executable path, or null
 */
export function resolveCommand(command, options = {}) {
  if (typeof command !== "string" || command.trim() === "") return null;
  const platform = options.platform ?? process.platform;
  const env = options.env ?? process.env;
  const io = {
    stat: typeof options.stat === "function" ? options.stat : statSync,
    access: typeof options.access === "function" ? options.access : accessSync,
  };
  const exts = platform === "win32" ? parseWin32PathExts(env) : null;

  if (hasPathSeparator(command, platform)) {
    if (platform === "win32") return resolveWin32Candidate(command, exts, io);
    return isExecutableFile(command, { platform, ...io }) ? command : null;
  }

  const rawPath = readEnvVar(env, "PATH", platform) ?? "";
  const pathDelim = platform === "win32" ? ";" : ":";
  const pathOps = platform === "win32" ? win32 : posix;

  for (const rawDir of String(rawPath).split(pathDelim)) {
    const dir = platform === "win32" ? rawDir.trim().replace(/^"(.*)"$/, "$1") : rawDir;
    if (dir === "") continue;
    const candidate = pathOps.join(dir, command);
    if (platform === "win32") {
      const hit = resolveWin32Candidate(candidate, exts, io);
      if (hit !== null) return hit;
    } else if (isExecutableFile(candidate, { platform, ...io })) {
      return candidate;
    }
  }
  return null;
}

/**
 * Whether a kind can start: its `--cli` override, else its default command.
 *
 * @param {string} kind
 * @param {{env?: NodeJS.ProcessEnv, bins?: Record<string, string>, platform?: string, stat?: typeof statSync, access?: typeof accessSync}} [options]
 * @returns {boolean}
 */
export function isKindAvailable(kind, options = {}) {
  const command = options.bins?.[kind] ?? KIND_COMMANDS[kind];
  if (command === undefined) return false;
  return resolveCommand(command, options) !== null;
}

/**
 * The set of kinds that can start right now, for `resolveRolePlatforms`.
 *
 * @param {{env?: NodeJS.ProcessEnv, bins?: Record<string, string>, platform?: string, stat?: typeof statSync, access?: typeof accessSync}} [options]
 * @returns {Set<string>}
 */
export function availableKinds(options = {}) {
  const kinds = new Set();
  for (const kind of Object.keys(KIND_COMMANDS)) {
    if (isKindAvailable(kind, options)) kinds.add(kind);
  }
  return kinds;
}
