#!/usr/bin/env node
/**
 * Resolve the active Doubao Work desktop profile and its local-agent workspace.
 *
 * The "local computer" mode stores user skills as ordinary folders under
 * `<home>/Library/Application Support/Doubao/<profile>/.doubao/agent_mode/workspace/`.
 * The active profile is what `Local State`'s `profile.last_used` records; when that file
 * is missing or names a profile that no longer exists, the profile whose `.user_skills`
 * directory was modified most recently wins. `--profile` overrides both.
 *
 * Prints `<profile>\t<workspace>` on stdout (or `--json`), and exits 2 with a message on
 * stderr when the client, the profile, or the choice cannot be resolved. It never creates,
 * renames or picks a profile that is not already on disk: writing into the wrong profile
 * would put the skills where the active local agent never sees them.
 *
 * Usage:
 *   node scripts/install/lib/doubao-profile.mjs [--home <install root>] [--profile <name>] [--json]
 */

import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join, relative, resolve } from "node:path";

import { isEntryPoint } from "../../../src/foundation/entry-guard.mjs";
import { normalizePathForCompare, pathsEqual } from "../../../src/foundation/fs-atomic.mjs";

/** The macOS Doubao application-support tree, relative to the install root. */
export const DOUBAO_APP_DIR = join("Library", "Application Support", "Doubao");

const USAGE = "usage: doubao-profile.mjs [--home <install root>] [--profile <name>] [--json]";

const WORKSPACE_SUFFIX = join(".doubao", "agent_mode", "workspace");

/** Whether `candidate` lies inside `home` (with platform case semantics). */
function isInsideDir(candidate, home, platform) {
  const normHome = normalizePathForCompare(resolve(home), platform);
  const normCand = normalizePathForCompare(resolve(candidate), platform);
  const rel = relative(normHome, normCand);
  return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel));
}

/**
 * Candidate Doubao application-data directories for `platform`, in priority order.
 *
 * When `home` is an explicit non-default prefix (e.g. a test sandbox via `--prefix`),
 * environment overrides (`APPDATA`, `LOCALAPPDATA`, `XDG_CONFIG_HOME`) are included
 * only if they point inside `home`, preventing a sandboxed install from accidentally
 * reading the operator's real profile directory.
 *
 * @param {{home?: string, platform?: string, env?: NodeJS.ProcessEnv, defaultHome?: string}} [options]
 * @returns {string[]}
 */
export function doubaoCandidateDirs({
  home = homedir(),
  platform = process.platform,
  env = process.env,
  defaultHome = homedir(),
} = {}) {
  const allowEnv = (dir) =>
    typeof dir === "string" &&
    dir.trim() !== "" &&
    (pathsEqual(resolve(home), resolve(defaultHome), platform) || isInsideDir(dir, home, platform));

  const candidates = [];
  const push = (dir) => {
    if (typeof dir === "string" && dir !== "" && !candidates.includes(dir)) {
      candidates.push(dir);
    }
  };

  if (platform === "darwin") {
    push(join(home, "Library", "Application Support", "Doubao"));
    return candidates;
  }

  if (platform === "win32") {
    if (allowEnv(env.APPDATA)) push(join(env.APPDATA, "Doubao"));
    push(join(home, "AppData", "Roaming", "Doubao"));
    if (allowEnv(env.LOCALAPPDATA)) push(join(env.LOCALAPPDATA, "Doubao"));
    push(join(home, "AppData", "Local", "Doubao"));
    return candidates;
  }

  // Linux and other POSIX desktops follow XDG config paths.
  if (allowEnv(env.XDG_CONFIG_HOME)) {
    push(join(env.XDG_CONFIG_HOME, "Doubao"));
    push(join(env.XDG_CONFIG_HOME, "doubao"));
  }
  push(join(home, ".config", "Doubao"));
  push(join(home, ".config", "doubao"));
  return candidates;
}

/** The profiles that actually carry a local-agent tree. */
function installedProfiles(base) {
  if (!existsSync(base)) return [];
  return readdirSync(base, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => entry.name)
    .filter((name) => existsSync(join(base, name, WORKSPACE_SUFFIX)));
}

/** The profile `Local State` records as last used, if it is still installed. */
function lastUsedProfile(base, profiles) {
  const stateFile = join(base, "Local State");
  if (!existsSync(stateFile)) return null;
  let state;
  try {
    state = JSON.parse(readFileSync(stateFile, "utf8"));
  } catch {
    return null;
  }
  const lastUsed = state?.profile?.last_used;
  return typeof lastUsed === "string" && profiles.includes(lastUsed) ? lastUsed : null;
}

/** The installed profile whose `.user_skills` was modified most recently. */
function newestProfile(base, profiles) {
  let best = null;
  let bestTime = -Infinity;
  for (const profile of profiles) {
    const userSkills = join(base, profile, WORKSPACE_SUFFIX, ".user_skills");
    let time;
    try {
      time = statSync(userSkills).mtimeMs;
    } catch {
      continue;
    }
    if (time > bestTime) {
      best = profile;
      bestTime = time;
    }
  }
  return best;
}

/**
 * Resolve the profile and workspace.
 *
 * @param {{home?: string, profile?: string|null, platform?: string, env?: NodeJS.ProcessEnv, defaultHome?: string}} [options]
 * @returns {{profile: string, workspace: string}}
 * @throws {Error} with a message naming what was missing
 */
export function resolveDoubaoProfile({
  home = homedir(),
  profile = null,
  platform = process.platform,
  env = process.env,
  defaultHome = homedir(),
} = {}) {
  const candidates = doubaoCandidateDirs({ home, platform, env, defaultHome });
  const base =
    candidates.find((dir) => {
      const stat = statSync(dir, { throwIfNoEntry: false });
      return stat !== undefined && stat.isDirectory();
    }) ?? null;
  if (base === null) {
    throw new Error(`Doubao client not found: ${candidates[0]} is not a directory`);
  }

  const profiles = installedProfiles(base);
  const found = profiles.length > 0 ? profiles.join(", ") : "none";

  if (profile !== null && profile !== undefined && profile !== "") {
    if (profile.includes("/") || profile.includes("\\") || profile === "." || profile === "..") {
      throw new Error(`invalid Doubao profile '${profile}'`);
    }
    if (!profiles.includes(profile)) {
      throw new Error(`no Doubao profile '${profile}' under ${base} (found: ${found})`);
    }
    return { profile, workspace: join(base, profile, WORKSPACE_SUFFIX) };
  }

  const resolved = lastUsedProfile(base, profiles) ?? newestProfile(base, profiles);
  if (resolved === null) {
    throw new Error(`no active Doubao profile under ${base} (found: ${found}) — pass --profile <name>`);
  }
  return { profile: resolved, workspace: join(base, resolved, WORKSPACE_SUFFIX) };
}

/** @param {string[]} argv */
export function main(argv = process.argv.slice(2)) {
  const options = { home: undefined, profile: null, json: false };
  for (let index = 0; index < argv.length; index += 1) {
    const token = argv[index];
    if (token === "--help" || token === "-h") {
      process.stdout.write(`${USAGE}\n`);
      return 0;
    }
    if (token === "--json") {
      options.json = true;
      continue;
    }
    if (token === "--home" || token === "--profile") {
      const value = argv[index + 1];
      if (value === undefined || value.startsWith("-")) {
        process.stderr.write(`${token} requires a value\n${USAGE}\n`);
        return 2;
      }
      options[token.slice(2)] = value;
      index += 1;
      continue;
    }
    process.stderr.write(`unknown argument '${token}'\n${USAGE}\n`);
    return 2;
  }

  let resolved;
  try {
    resolved = resolveDoubaoProfile({ home: options.home ?? homedir(), profile: options.profile });
  } catch (error) {
    process.stderr.write(`doubao-gui: ${error.message}\n`);
    return 2;
  }
  if (options.json) process.stdout.write(`${JSON.stringify(resolved)}\n`);
  else process.stdout.write(`${resolved.profile}\t${resolved.workspace}\n`);
  return 0;
}

if (isEntryPoint(import.meta.url)) process.exit(main());
