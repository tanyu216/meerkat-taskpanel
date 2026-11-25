#!/usr/bin/env node
/**
 * Migrate a renamed file inside an already-installed skill.
 *
 * `install_skill` leaves an existing skill directory unchanged unless `--force`,
 * so a file the source renamed would otherwise stay under its old name in every
 * installed copy and keep pointing at it. This helper is the installer's only
 * writer for that move:
 *
 *   * the retired file is renamed to the name the source ships now;
 *   * the retired names are rewritten in the skill's text files, so its own
 *     instructions do not send a reader to a path that no longer exists — only
 *     when that file was there, because the current source may name the old path
 *     on purpose (the guard's compatibility note);
 *   * a skill that carries both names is reported as a conflict and left alone —
 *     a human resolves it, the installer does not guess;
 *   * a linked skill is never written through: the link points at the checkout;
 *   * a dry run reports the moves and writes nothing.
 *
 * Only text files are rewritten; no content is refreshed, because an existing
 * skill is the operator's (the `--force` path is the refresh). Node builtins only.
 */

import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";

import { isEntryPoint } from "../../../src/foundation/entry-guard.mjs";

/** Files the source has renamed, and the name it ships now. */
export const SKILL_FILE_RENAMES = Object.freeze([
  { from: "references/worktrees.md", to: "references/branch-worktree-workflow.md" },
]);

/** Retired names rewritten in the skill's text files, longest first. */
export const LEGACY_NAME_REWRITES = Object.freeze([
  ["references/worktrees.md", "references/branch-worktree-workflow.md"],
  ["docs/agents/worktrees.md", "docs/agents/branch-worktree-workflow.md"],
]);

const TEXT_FILE = /\.(md|json|mjs|js|ts)$/;

/** Every file under a directory, without following symlinked entries. */
function walk(dir) {
  const files = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    if (entry.isSymbolicLink()) continue;
    if (entry.isDirectory()) files.push(...walk(path));
    else if (entry.isFile()) files.push(path);
  }
  return files;
}

/**
 * @param {string} skillDir the installed skill directory
 * @param {{dryRun?: boolean}} [options]
 * @returns {{status: "migrated"|"unchanged"|"conflict"|"skipped", moves: object[], rewrites: string[]}}
 */
export function migrateSkillFileNames(skillDir, { dryRun = false } = {}) {
  const root = resolve(skillDir);
  const stat = lstatSync(root, { throwIfNoEntry: false });
  if (stat === undefined) return { status: "unchanged", moves: [], rewrites: [] };
  if (stat.isSymbolicLink()) return { status: "skipped", moves: [], rewrites: [] };
  if (!stat.isDirectory()) return { status: "skipped", moves: [], rewrites: [] };

  const moves = [];
  for (const { from, to } of SKILL_FILE_RENAMES) {
    if (!existsSync(join(root, from))) continue;
    if (existsSync(join(root, to))) return { status: "conflict", moves: [], rewrites: [] };
    moves.push({ from, to });
  }
  // Only a copy that still carries the retired file needs the rewrite. The source's
  // current text may name the retired path on purpose (the guard's compatibility
  // note); rewriting a fresh copy would corrupt that sentence.
  if (moves.length === 0) return { status: "unchanged", moves: [], rewrites: [] };

  // The moves run first: a rewrite recorded against the retired path would
  // otherwise recreate the file the move just removed.
  if (!dryRun) {
    for (const { from, to } of moves) {
      const target = join(root, to);
      mkdirSync(dirname(target), { recursive: true });
      renameSync(join(root, from), target);
    }
  }

  const rewrites = [];
  const rewritesByFile = new Map();
  for (const file of walk(root)) {
    if (!TEXT_FILE.test(file)) continue;
    const before = readFileSync(file, "utf8");
    let after = before;
    for (const [from, to] of LEGACY_NAME_REWRITES) after = after.split(from).join(to);
    if (after === before) continue;
    rewrites.push(relative(root, file));
    rewritesByFile.set(file, after);
  }

  if (!dryRun) {
    for (const [file, after] of rewritesByFile) writeFileSync(file, after);
  }

  return { status: moves.length > 0 || rewrites.length > 0 ? "migrated" : "unchanged", moves, rewrites };
}

/**
 * `--skill-dir <dir> [--label <text>] [--dry-run]`
 *
 * @param {string[]} argv
 * @returns {number} process exit code
 */
export function main(argv = process.argv.slice(2)) {
  const usage = "usage: skill-file-migration.mjs --skill-dir <dir> [--label <text>] [--dry-run]";
  const options = { skillDir: null, label: "skill", dryRun: false };
  for (let index = 0; index < argv.length; index += 1) {
    const token = argv[index];
    if (token === "--dry-run") {
      options.dryRun = true;
      continue;
    }
    if (token === "--skill-dir" || token === "--label") {
      const value = argv[index + 1];
      if (value === undefined) {
        process.stderr.write(`${usage}\n`);
        return 2;
      }
      index += 1;
      if (token === "--skill-dir") options.skillDir = value;
      else options.label = value;
      continue;
    }
    process.stderr.write(`unknown argument '${token}'\n${usage}\n`);
    return 2;
  }
  if (options.skillDir === null) {
    process.stderr.write(`${usage}\n`);
    return 2;
  }

  const result = migrateSkillFileNames(options.skillDir, { dryRun: options.dryRun });
  const prefix = options.dryRun ? "would migrate" : "migrated";
  if (result.status === "conflict") {
    process.stderr.write(
      `${options.label}: skill file names not migrated: both references/worktrees.md and references/branch-worktree-workflow.md exist\n`,
    );
    return 3;
  }
  if (result.status === "migrated") {
    for (const { from, to } of result.moves) process.stdout.write(`${options.label}: ${prefix} ${from} -> ${to}\n`);
    if (result.rewrites.length > 0) {
      process.stdout.write(`${options.label}: ${prefix} ${result.rewrites.length} reference(s)\n`);
    }
  }
  return 0;
}

if (isEntryPoint(import.meta.url)) process.exit(main());
