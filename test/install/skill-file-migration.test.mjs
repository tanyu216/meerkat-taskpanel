/**
 * The installer's renamed-skill-file migration (unit level).
 *
 * `install_skill` leaves an existing skill directory unchanged unless `--force`,
 * so a file the source renamed would otherwise stay under its old name in every
 * installed copy. This helper pins the rule: move the old file to the new name,
 * rewrite the old name in the skill's text files, report a conflict instead of
 * guessing when both names exist, and change nothing on a dry run.
 */

import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createDirLink } from "../helpers/cross-platform.mjs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, it } from "node:test";

import {
  LEGACY_NAME_REWRITES,
  SKILL_FILE_RENAMES,
  migrateSkillFileNames,
} from "../../scripts/install/lib/skill-file-migration.mjs";

const dirs = [];
function makeDir() {
  const dir = mkdtempSync(join(tmpdir(), "meerkat-skill-names-"));
  dirs.push(dir);
  return dir;
}
after(() => {
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
});

/** An installed skill carrying the retired file and references to both names. */
function installedCopy({ bothNames = false } = {}) {
  const dir = makeDir();
  mkdirSync(join(dir, "references"), { recursive: true });
  writeFileSync(
    join(dir, "SKILL.md"),
    "Read `references/worktrees.md` and `docs/agents/worktrees.md`.\n",
  );
  writeFileSync(join(dir, "references", "worktrees.md"), "opt in with `docs/agents/worktrees.md`\n");
  if (bothNames) writeFileSync(join(dir, "references", "branch-worktree-workflow.md"), "new\n");
  return dir;
}

describe("install/lib/skill-file-migration", () => {
  it("moves the retired file and rewrites the old name everywhere in the skill", () => {
    const dir = installedCopy();
    const result = migrateSkillFileNames(dir);

    assert.equal(result.status, "migrated");
    assert.ok(existsSync(join(dir, SKILL_FILE_RENAMES[0].to)), "the new name exists");
    assert.ok(!existsSync(join(dir, SKILL_FILE_RENAMES[0].from)), "the old name is gone");

    const skill = readFileSync(join(dir, "SKILL.md"), "utf8");
    for (const [from, to] of LEGACY_NAME_REWRITES) {
      assert.ok(!skill.includes(from), `SKILL.md no longer says ${from}`);
      assert.ok(skill.includes(to), `SKILL.md says ${to}`);
    }
    const moved = readFileSync(join(dir, SKILL_FILE_RENAMES[0].to), "utf8");
    assert.ok(moved.includes("docs/agents/branch-worktree-workflow.md"), "the moved file's own reference is updated");
    assert.ok(!moved.includes("docs/agents/worktrees.md"), "the moved file's old reference is gone");
  });

  it("is idempotent: a second run reports unchanged and rewrites nothing", () => {
    const dir = installedCopy();
    migrateSkillFileNames(dir);
    const before = readFileSync(join(dir, "SKILL.md"), "utf8");

    const again = migrateSkillFileNames(dir);
    assert.equal(again.status, "unchanged");
    assert.equal(readFileSync(join(dir, "SKILL.md"), "utf8"), before);
  });

  it("reports a conflict instead of choosing when both names are present", () => {
    const dir = installedCopy({ bothNames: true });
    const result = migrateSkillFileNames(dir);

    assert.equal(result.status, "conflict");
    assert.ok(existsSync(join(dir, SKILL_FILE_RENAMES[0].from)), "the old file is left in place");
    assert.ok(existsSync(join(dir, SKILL_FILE_RENAMES[0].to)), "the new file is left in place");
  });

  it("changes nothing on a dry run", () => {
    const dir = installedCopy();
    const before = readFileSync(join(dir, "SKILL.md"), "utf8");

    const result = migrateSkillFileNames(dir, { dryRun: true });
    assert.equal(result.status, "migrated");
    assert.ok(result.moves.length > 0, "the dry run reports the move");
    assert.ok(existsSync(join(dir, SKILL_FILE_RENAMES[0].from)));
    assert.equal(readFileSync(join(dir, "SKILL.md"), "utf8"), before);
  });

  it("never writes through a linked skill directory", () => {
    const source = installedCopy();
    const link = join(makeDir(), "coding-init");
    createDirLink(source, link);

    const result = migrateSkillFileNames(link);
    assert.equal(result.status, "skipped");
    assert.ok(existsSync(join(source, SKILL_FILE_RENAMES[0].from)), "the linked tree is untouched");
  });

  it("leaves a skill that never carried the old name alone", () => {
    const dir = makeDir();
    writeFileSync(join(dir, "SKILL.md"), "references/branch-worktree-workflow.md\n");
    assert.equal(migrateSkillFileNames(dir).status, "unchanged");
  });
});
