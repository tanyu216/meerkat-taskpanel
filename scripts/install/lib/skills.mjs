/**
 * Pure Node.js skill copy, link, reconciliation, and legacy migration helpers.
 *
 * Replaces the shell skill operations in `_common.sh` (`cp -R`, `ln -s`,
 * `mktemp`, `rm -rf`, `mv`) with `node:fs` primitives so the installer works
 * identically on macOS, Linux, and native Windows.
 *
 * Node builtins + local installer/foundation modules only.
 */

import {
  accessSync,
  constants,
  cpSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  statSync,
  symlinkSync,
} from "node:fs";
import { dirname, join } from "node:path";

import { renameSyncWithRetry } from "../../../src/foundation/fs-atomic.mjs";
import { writeNativeAgents } from "./native-agents.mjs";
import { migrateProjectMap } from "./project-map.mjs";
import { listRoleSkills } from "./role-skills.mjs";
import { migrateSkillFileNames } from "./skill-file-migration.mjs";

export const BOARD_SKILL = "meerkat-cli";
export const CHAT_SKILL = "meerkat-chat";
export const DIRECTOR_SKILL = "director";
export const SETUP_SKILL = "meerkat-setup";
export const CODING_INIT_SKILL = "coding-init";

/** Interactive team skills refreshed in place on non-primary kinds when already present. */
export const INTERACTIVE_TEAM_SKILLS = Object.freeze([CHAT_SKILL, SETUP_SKILL, CODING_INIT_SKILL]);

/** Retired board-skill directory names, newest first. */
export const LEGACY_BOARD_SKILLS = Object.freeze(["meerkat", "meerkat-taskpanel"]);

/** Retired team/role skill directories cleaned up on install/upgrade. */
export const RETIRED_TEAM_SKILLS = Object.freeze(["meerkat-director", "jobs", "linus", "turing"]);

/** Operator-owned entries inside a skill directory spared across `--force`. */
export const OPERATOR_DATA_ENTRIES = Object.freeze(["roles", "projects.json"]);

/** @param {string} path */
export function existsOrSymlink(path) {
  return lstatSync(path, { throwIfNoEntry: false }) !== undefined;
}

/** @param {string} path */
export function isSymlink(path) {
  const stat = lstatSync(path, { throwIfNoEntry: false });
  return stat !== undefined && stat.isSymbolicLink();
}

/** @param {string} path */
export function isRealDir(path) {
  const stat = lstatSync(path, { throwIfNoEntry: false });
  return stat !== undefined && stat.isDirectory() && !stat.isSymbolicLink();
}

/** @param {string} path */
function isDirFollowLinks(path) {
  const stat = statSync(path, { throwIfNoEntry: false });
  return stat !== undefined && stat.isDirectory();
}

/** Move a file or directory across potential EXDEV boundaries safely. */
function moveEntry(from, to, platform = process.platform) {
  try {
    renameSyncWithRetry(from, to, { platform });
  } catch (err) {
    if (err?.code !== "EXDEV") throw err;
    cpSync(from, to, { recursive: true, force: true });
    rmSync(from, { recursive: true, force: true });
  }
}

/**
 * Legacy board skill names for `skill` (newest first); empty for skills never renamed.
 *
 * @param {string} skill
 * @returns {readonly string[]}
 */
export function legacyBoardSkillNames(skill) {
  return skill === BOARD_SKILL ? LEGACY_BOARD_SKILLS : [];
}

/**
 * Discover shipped role skill directory names from `skills/<dir>/role.json`.
 *
 * @param {string} repoRoot
 * @returns {string[]}
 */
export function roleSkillNames(repoRoot) {
  return listRoleSkills(repoRoot).map((role) => role.dir);
}

/**
 * Reconcile a copied or linked skill after write (BM-18): `SKILL.md` must be a
 * readable regular file through the destination (follows symlinks so dangling links fail).
 *
 * @param {string} dest
 * @param {string} label
 * @param {{err?: (line: string) => void}} [options]
 * @returns {boolean}
 */
export function verifySkillCopy(dest, label, options = {}) {
  const err = options.err ?? ((line) => process.stderr.write(`${line}\n`));
  const skillFile = join(dest, "SKILL.md");
  const stat = statSync(skillFile, { throwIfNoEntry: false });
  if (stat === undefined || !stat.isFile()) {
    err(
      `${label}: reconcile failed: ${skillFile} is missing or unreadable after the install — the copy did not land; re-run with --force`,
    );
    return false;
  }
  try {
    accessSync(skillFile, constants.R_OK);
  } catch {
    err(
      `${label}: reconcile failed: ${skillFile} is missing or unreadable after the install — the copy did not land; re-run with --force`,
    );
    return false;
  }
  return true;
}

/**
 * Run `migrateProjectMap` and emit its message to `log` or `err`.
 *
 * @param {{into: string, from: string, label: string, dryRun?: boolean, log?: (line: string) => void, err?: (line: string) => void}} options
 * @returns {boolean}
 */
export function runProjectMapMigration({
  into,
  from,
  label,
  dryRun = false,
  log = (line) => process.stdout.write(`${line}\n`),
  err = (line) => process.stderr.write(`${line}\n`),
}) {
  if (!existsOrSymlink(from)) return true;
  const res = migrateProjectMap({ into, from, label, dryRun });
  if (res.message !== "") {
    if (res.ok) log(res.message);
    else err(res.message);
  }
  return res.ok;
}

/**
 * Run `migrateSkillFileNames` on an existing skill directory and log its output.
 *
 * @param {{label: string, skillDir: string, dryRun?: boolean, log?: (line: string) => void, err?: (line: string) => void}} options
 */
export function runSkillFileNameMigration({
  label,
  skillDir,
  dryRun = false,
  log = (line) => process.stdout.write(`${line}\n`),
  err = (line) => process.stderr.write(`${line}\n`),
}) {
  if (!existsOrSymlink(skillDir)) return;
  const result = migrateSkillFileNames(skillDir, { dryRun });
  const prefix = dryRun ? "would migrate" : "migrated";
  if (result.status === "conflict") {
    err(
      `${label}: skill file names not migrated: both references/worktrees.md and references/branch-worktree-workflow.md exist`,
    );
    err(`${label}: skill file names not migrated: ${skillDir} (see above)`);
    return;
  }
  if (result.status === "migrated") {
    for (const { from, to } of result.moves) log(`${label}: ${prefix} ${from} -> ${to}`);
    if (result.rewrites.length > 0) {
      log(`${label}: ${prefix} ${result.rewrites.length} reference(s)`);
    }
  }
}

/**
 * Migrate one pre-rename board skill directory (`meerkat/` or `meerkat-taskpanel/`).
 */
export function migrateOneLegacySkill({
  agentDir,
  label,
  dest,
  link = false,
  legacyName,
  targetHome,
  configDir,
  dryRun = false,
  platform = process.platform,
  log = (line) => process.stdout.write(`${line}\n`),
  err = (line) => process.stderr.write(`${line}\n`),
}) {
  const legacy = join(targetHome, agentDir, "skills", legacyName);
  if (!existsOrSymlink(legacy)) return true;

  if (link || isSymlink(dest) || isSymlink(legacy)) {
    log(
      `${label}: legacy skill dir kept: ${legacy} (linked install; move roles/ into ${dest} by hand, then remove it)`,
    );
    return true;
  }

  if (dryRun) {
    log(`${label}: would migrate legacy skill ${legacy} -> ${dest}`);
    runProjectMapMigration({ into: configDir, from: join(legacy, "projects.json"), label, dryRun: true, log, err });
    return true;
  }

  const migratedMap = runProjectMapMigration({
    into: configDir,
    from: join(legacy, "projects.json"),
    label,
    dryRun: false,
    log,
    err,
  });
  if (!migratedMap) {
    log(`${label}: legacy skill dir kept: ${legacy} (its projects.json could not be migrated)`);
    return true;
  }

  const legacyRoles = join(legacy, "roles");
  const destRoles = join(dest, "roles");
  if (existsOrSymlink(legacyRoles) && !existsOrSymlink(destRoles)) {
    moveEntry(legacyRoles, destRoles, platform);
  }
  rmSync(legacy, { recursive: true, force: true });
  log(`${label}: migrated legacy skill ${legacy} -> ${dest}`);
  return true;
}

/**
 * Migrate all legacy board-skill directories for `skill`.
 */
export function migrateLegacySkill(options) {
  for (const legacyName of legacyBoardSkillNames(options.skill)) {
    migrateOneLegacySkill({ ...options, legacyName });
  }
}

/**
 * Remove retired team/role skill directories so `loadRoles` never discovers zombie roles.
 * Symlinks are kept untouched.
 */
export function retireLegacyTeamSkills({
  agentDir,
  label,
  targetHome,
  dryRun = false,
  log = (line) => process.stdout.write(`${line}\n`),
}) {
  for (const retiredName of RETIRED_TEAM_SKILLS) {
    const retiredPath = join(targetHome, agentDir, "skills", retiredName);
    if (!existsOrSymlink(retiredPath)) continue;
    if (isSymlink(retiredPath)) {
      log(`${label}: retired skill symlink kept: ${retiredPath} (remove it by hand)`);
      continue;
    }
    if (dryRun) {
      log(`${label}: would remove retired skill ${retiredPath}`);
      continue;
    }
    rmSync(retiredPath, { recursive: true, force: true });
    log(`${label}: removed retired skill ${retiredPath}`);
  }
}

/**
 * Link or copy a skill directory from `src` to `dest`.
 *
 * On Windows, `--link` creates a directory junction (`symlinkSync(src, dest, "junction")`),
 * which requires no Administrator privilege or Developer Mode. If junction creation fails
 * (e.g. unsupported filesystem), it falls back to a recursive copy with a clear notice.
 *
 * @param {{
 *   src: string,
 *   dest: string,
 *   link: boolean,
 *   label: string,
 *   platform?: string,
 *   symlinkFn?: typeof symlinkSync,
 *   log?: (line: string) => void,
 *   err?: (line: string) => void,
 * }} options
 * @returns {{mode: "copied"|"linked"|"junction"|"fallback-copy"}}
 */
export function linkOrCopySkillDir({
  src,
  dest,
  link,
  label,
  platform = process.platform,
  symlinkFn = symlinkSync,
  log = (line) => process.stdout.write(`${line}\n`),
  err = (line) => process.stderr.write(`${line}\n`),
}) {
  if (!link) {
    cpSync(src, dest, { recursive: true, force: true });
    log(`${label}: copied  ${dest}`);
    return { mode: "copied" };
  }

  if (platform === "win32") {
    try {
      symlinkFn(src, dest, "junction");
      log(`${label}: linked  ${dest} (junction)`);
      return { mode: "junction" };
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      err(`${label}: warning: could not create Windows junction ${dest} (${reason}) — falling back to copy`);
      rmSync(dest, { recursive: true, force: true });
      cpSync(src, dest, { recursive: true, force: true });
      log(`${label}: copied  ${dest} (junction fallback)`);
      return { mode: "fallback-copy" };
    }
  }

  symlinkFn(src, dest);
  log(`${label}: linked  ${dest}`);
  return { mode: "linked" };
}

/**
 * Install one skill directory (`meerkat-cli`, a team skill, or a role skill).
 *
 * @param {{
 *   agentDir: string,
 *   label: string,
 *   skill?: string,
 *   copyOnly?: boolean,
 *   explicitDest?: string|null,
 *   repoRoot: string,
 *   targetHome: string,
 *   configDir: string,
 *   link?: boolean,
 *   force?: boolean,
 *   dryRun?: boolean,
 *   platform?: string,
 *   symlinkFn?: typeof symlinkSync,
 *   log?: (line: string) => void,
 *   err?: (line: string) => void,
 * }} options
 * @returns {{ok: boolean, mode?: string}}
 */
export function installSkill({
  agentDir,
  label,
  skill = BOARD_SKILL,
  copyOnly = false,
  explicitDest = null,
  repoRoot,
  targetHome,
  configDir,
  link = false,
  force = false,
  dryRun = false,
  platform = process.platform,
  symlinkFn = symlinkSync,
  log = (line) => process.stdout.write(`${line}\n`),
  err = (line) => process.stderr.write(`${line}\n`),
}) {
  const src = join(repoRoot, "skills", skill);
  const dest = explicitDest ? explicitDest : join(targetHome, agentDir, "skills", skill);
  const useLink = Boolean(link) && !copyOnly;

  if (!isDirFollowLinks(src)) {
    err(`${label}: skill source not found: ${src}`);
    return { ok: false };
  }

  if (dryRun) {
    log(useLink ? `would link  ${src} -> ${dest}` : `would copy  ${src} -> ${dest}`);
    if (!explicitDest) {
      migrateLegacySkill({
        agentDir,
        label,
        skill,
        dest,
        link: useLink,
        targetHome,
        configDir,
        dryRun: true,
        platform,
        log,
        err,
      });
    }
    runSkillFileNameMigration({ label, skillDir: dest, dryRun: true, log, err });
    return { ok: true, mode: "dry-run" };
  }

  let keptUserDataDir = null;
  if (existsOrSymlink(dest)) {
    if (!force) {
      log(`${label}: already installed: ${dest} (unchanged; re-run with --force to overwrite)`);
      if (!explicitDest) {
        migrateLegacySkill({
          agentDir,
          label,
          skill,
          dest,
          link: useLink,
          targetHome,
          configDir,
          dryRun: false,
          platform,
          log,
          err,
        });
      }
      runSkillFileNameMigration({ label, skillDir: dest, dryRun: false, log, err });
      return { ok: true, mode: "unchanged" };
    }

    if (isRealDir(dest)) {
      for (const entry of OPERATOR_DATA_ENTRIES) {
        const entryPath = join(dest, entry);
        if (!existsOrSymlink(entryPath)) continue;
        if (keptUserDataDir === null) {
          keptUserDataDir = mkdtempSync(join(dirname(dest), ".tp-keep-"));
        }
        moveEntry(entryPath, join(keptUserDataDir, entry), platform);
      }
    }
    rmSync(dest, { recursive: true, force: true });
  }

  mkdirSync(dirname(dest), { recursive: true });

  const placement = linkOrCopySkillDir({
    src,
    dest,
    link: useLink,
    label,
    platform,
    symlinkFn,
    log,
    err,
  });

  if (!verifySkillCopy(dest, label, { err })) {
    return { ok: false };
  }

  if (keptUserDataDir !== null) {
    for (const entry of OPERATOR_DATA_ENTRIES) {
      const saved = join(keptUserDataDir, entry);
      if (!existsOrSymlink(saved)) continue;
      moveEntry(saved, join(dest, entry), platform);
      log(`${label}: kept    ${join(dest, entry)}`);
    }
    rmSync(keptUserDataDir, { recursive: true, force: true });
  }

  if (!explicitDest) {
    migrateLegacySkill({
      agentDir,
      label,
      skill,
      dest,
      link: useLink,
      targetHome,
      configDir,
      dryRun: false,
      platform,
      log,
      err,
    });
  }

  return { ok: true, mode: placement.mode };
}

/**
 * Install the team layer (`director`, `meerkat-chat`, `meerkat-setup`, `coding-init`,
 * assigned role skills, and native agent definitions) for one loop actor kind.
 *
 * Preserves commit `5b8df3df`: interactive team skills (`meerkat-chat`, `meerkat-setup`,
 * `coding-init`) are refreshed in place on non-primary kinds when already present, while
 * `director` remains primary-only.
 */
export function installTeamSkills({
  agentDir,
  label,
  isPrimary,
  roleSkills,
  repoRoot,
  targetHome,
  configDir,
  force = false,
  dryRun = false,
  platform = process.platform,
  log = (line) => process.stdout.write(`${line}\n`),
  err = (line) => process.stderr.write(`${line}\n`),
}) {
  retireLegacyTeamSkills({ agentDir, label, targetHome, dryRun, log });

  const baseOpts = {
    agentDir,
    label,
    copyOnly: true,
    repoRoot,
    targetHome,
    configDir,
    force,
    dryRun,
    platform,
    log,
    err,
  };

  if (isPrimary) {
    for (const skill of [DIRECTOR_SKILL, CHAT_SKILL, SETUP_SKILL, CODING_INIT_SKILL]) {
      const res = installSkill({ ...baseOpts, skill });
      if (!res.ok) return false;
    }
  } else {
    for (const skill of INTERACTIVE_TEAM_SKILLS) {
      if (isDirFollowLinks(join(targetHome, agentDir, "skills", skill))) {
        const res = installSkill({ ...baseOpts, skill });
        if (!res.ok) return false;
      }
    }
  }

  for (const role of roleSkills) {
    const res = installSkill({ ...baseOpts, skill: role });
    if (!res.ok) return false;
  }

  // Antigravity has no native agent definition format yet; role skills carry the workflow.
  if (label !== "antigravity") {
    try {
      const result = writeNativeAgents({
        kind: label,
        home: targetHome,
        repo: repoRoot,
        roles: roleSkills,
        dryRun,
        force,
      });
      for (const path of result.written) log(`${dryRun ? "would write" : "wrote"} ${path}`);
      for (const path of result.unchanged) log(`unchanged ${path}`);
      for (const path of result.removed) log(`${dryRun ? "would remove" : "removed"} retired ${path}`);
      for (const path of result.stale) {
        log(`stale ${path} (role not carried on ${label}; left in place — /meerkat-setup can move it)`);
      }
      for (const path of result.conflicts) {
        err(`conflict ${path}: a file without the generated marker; re-run with --force to replace it`);
      }
      for (const line of result.skipped) log(`skip ${line}`);
      if (result.conflicts.length > 0) {
        err(`${label}: native agent definitions not refreshed (see above)`);
      }
    } catch (error) {
      err(`${label}: native agent definitions not refreshed (${error instanceof Error ? error.message : String(error)})`);
    }
  }

  return true;
}
