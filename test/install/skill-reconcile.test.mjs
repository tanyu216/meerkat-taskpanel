/**
 * The skill copy reconciles after the write (BM-18): an install may only call a
 * target done when the installed skill's `SKILL.md` is readable through the
 * destination — the one artifact a partial `cp -R`, a failed `ln -s` or a
 * dangling link actually breaks. Full per-file compares stay out: the source
 * tree is guarded by the skill tests, and this is the failure mode a copy
 * produces.
 *
 * The function lives in `_common.sh`, so every installer that copies a skill
 * (agent kinds, team skills, role skills, the personal-assistant skill hosts)
 * inherits the check from `install_skill`.
 */

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { after, describe, it } from "node:test";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const dirs = [];

after(() => {
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
});

function tempDir() {
  const dir = mkdtempSync(join(tmpdir(), "meerkat-taskpanel-skill-recon-"));
  dirs.push(dir);
  return dir;
}

/** Run one line of shell that sources `_common.sh` (the claim-unassigned idiom). */
function runCommon(snippet, { args = [], env = {} } = {}) {
  return spawnSync(
    "bash",
    ["-c", `. "$1/scripts/install/_common.sh"\n${snippet}`, "_", ROOT, ...args],
    { encoding: "utf8", env: { ...process.env, ...env } },
  );
}

/** A source skill and a plain-copied destination, the way `install_skill` leaves them. */
function copiedSkill() {
  const dir = tempDir();
  const src = join(dir, "skills-src", "meerkat-cli");
  const dest = join(dir, "home", ".claude", "skills", "meerkat-cli");
  mkdirSync(src, { recursive: true });
  writeFileSync(join(src, "SKILL.md"), "---\nname: meerkat-cli\n---\n", "utf8");
  mkdirSync(dirname(dest), { recursive: true });
  return { dir, src, dest };
}

describe("verify_skill_copy — the copy landed (BM-18)", () => {
  it("accepts a copied skill whose SKILL.md is readable", () => {
    const { src, dest } = copiedSkill();
    cpDir(src, dest);
    const run = runCommon('verify_skill_copy "$2" "$3"', { args: [dest, "claude"] });
    assert.equal(run.status, 0, run.stderr);
  });

  it("refuses a destination without SKILL.md and names it", () => {
    const { dest } = copiedSkill();
    mkdirSync(dest, { recursive: true });
    const run = runCommon('verify_skill_copy "$2" "$3"', { args: [dest, "claude"] });
    assert.notEqual(run.status, 0);
    assert.match(run.stderr, /reconcile failed/);
    assert.match(run.stderr, /SKILL\.md/);
    assert.match(run.stderr, /--force/);
  });

  it("refuses a destination that does not exist at all", () => {
    const { dest } = copiedSkill();
    const run = runCommon('verify_skill_copy "$2" "$3"', { args: [dest, "claude"] });
    assert.notEqual(run.status, 0);
    assert.match(run.stderr, /reconcile failed/);
  });

  it("reconciles a linked install through the link", () => {
    const { src, dest } = copiedSkill();
    symlinkSync(src, dest);
    const run = runCommon('verify_skill_copy "$2" "$3"', { args: [dest, "claude"] });
    assert.equal(run.status, 0, run.stderr);
  });

  it("catches a dangling link", () => {
    const { dest } = copiedSkill();
    symlinkSync(join(tempDir(), "gone"), dest);
    const run = runCommon('verify_skill_copy "$2" "$3"', { args: [dest, "claude"] });
    assert.notEqual(run.status, 0);
    assert.match(run.stderr, /reconcile failed/);
  });

  it("refuses a SKILL.md that is a directory rather than a regular file and preserves caller globals", () => {
    const { dest } = copiedSkill();
    mkdirSync(join(dest, "SKILL.md"), { recursive: true });
    const run = runCommon(
      'dest="caller-dest"; label="caller-label"; rc=0; verify_skill_copy "$2" "$3" || rc=$?; printf "dest=%s label=%s rc=%s\\n" "$dest" "$label" "$rc"',
      { args: [dest, "claude"] },
    );
    assert.equal(run.status, 0, run.stderr);
    assert.match(run.stderr, /reconcile failed/);
    assert.match(run.stdout, /dest=caller-dest label=caller-label rc=1/);
  });
});

/** `cp -R` semantics for the fixture, via shell (the tests' PATH carries no coreutils guarantee). */
function cpDir(from, to) {
  const run = spawnSync("bash", ["-c", `cp -R "$1" "$2"`, "_", from, to], { encoding: "utf8" });
  assert.equal(run.status, 0, run.stderr);
}
