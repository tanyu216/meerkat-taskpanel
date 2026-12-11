/**
 * Pure Node.js skill copy, reconciliation (BM-18), cross-platform `--link`
 * (POSIX symlink + Windows directory junction with copy fallback), and legacy
 * skill directory migration (`scripts/install/lib/skills.mjs`).
 */

import assert from "node:assert/strict";
import {
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { after, describe, it } from "node:test";
import { createDirLink } from "../helpers/cross-platform.mjs";

import {
  installSkill,
  linkOrCopySkillDir,
  migrateLegacySkill,
  verifySkillCopy,
} from "../../scripts/install/lib/skills.mjs";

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

/** A source skill and a plain-copied destination, the way `installSkill` leaves them. */
function copiedSkill() {
  const dir = tempDir();
  const src = join(dir, "skills-src", "meerkat-cli");
  const dest = join(dir, "home", ".claude", "skills", "meerkat-cli");
  mkdirSync(src, { recursive: true });
  writeFileSync(join(src, "SKILL.md"), "---\nname: meerkat-cli\n---\n", "utf8");
  mkdirSync(dirname(dest), { recursive: true });
  return { dir, src, dest };
}

describe("verifySkillCopy — the copy landed (BM-18)", () => {
  it("accepts a copied skill whose SKILL.md is readable", () => {
    const { src, dest } = copiedSkill();
    cpSync(src, dest, { recursive: true, force: true });
    const errors = [];
    assert.equal(verifySkillCopy(dest, "claude", { err: (l) => errors.push(l) }), true);
    assert.deepEqual(errors, []);
  });

  it("refuses a destination without SKILL.md and names it", () => {
    const { dest } = copiedSkill();
    mkdirSync(dest, { recursive: true });
    const errors = [];
    assert.equal(verifySkillCopy(dest, "claude", { err: (l) => errors.push(l) }), false);
    const stderr = errors.join("\n");
    assert.match(stderr, /reconcile failed/);
    assert.match(stderr, /SKILL\.md/);
    assert.match(stderr, /--force/);
  });

  it("refuses a destination that does not exist at all", () => {
    const { dest } = copiedSkill();
    const errors = [];
    assert.equal(verifySkillCopy(dest, "claude", { err: (l) => errors.push(l) }), false);
    assert.match(errors.join("\n"), /reconcile failed/);
  });

  it("reconciles a linked install through the link", () => {
    const { src, dest } = copiedSkill();
    createDirLink(src, dest);
    const errors = [];
    assert.equal(verifySkillCopy(dest, "claude", { err: (l) => errors.push(l) }), true);
    assert.deepEqual(errors, []);
  });

  it("catches a dangling link", () => {
    const { dest } = copiedSkill();
    createDirLink(join(tempDir(), "gone"), dest);
    const errors = [];
    assert.equal(verifySkillCopy(dest, "claude", { err: (l) => errors.push(l) }), false);
    assert.match(errors.join("\n"), /reconcile failed/);
  });

  it("refuses a SKILL.md that is a directory rather than a regular file", () => {
    const { dest } = copiedSkill();
    mkdirSync(join(dest, "SKILL.md"), { recursive: true });
    const errors = [];
    assert.equal(verifySkillCopy(dest, "claude", { err: (l) => errors.push(l) }), false);
    assert.match(errors.join("\n"), /reconcile failed/);
  });
});

describe("skills: cross-platform copy, --link (POSIX symlink + Windows junction fallback), and migration", () => {
  it("uses directory junction type on win32 when --link is requested", () => {
    const { src, dest } = copiedSkill();
    const calls = [];
    const logs = [];
    const res = linkOrCopySkillDir({
      src,
      dest,
      link: true,
      label: "claude",
      platform: "win32",
      symlinkFn: (target, path, type) => {
        calls.push({ target, path, type });
        createDirLink(target, path);
      },
      log: (l) => logs.push(l),
      err: () => {},
    });
    assert.equal(res.mode, "junction");
    assert.deepEqual(calls, [{ target: src, path: dest, type: "junction" }]);
    assert.match(logs.join("\n"), /\(junction\)/);
  });

  it("falls back to recursive copy with a clear warning when Windows junction creation fails", () => {
    const { src, dest } = copiedSkill();
    const logs = [];
    const errs = [];
    const res = linkOrCopySkillDir({
      src,
      dest,
      link: true,
      label: "claude",
      platform: "win32",
      symlinkFn: () => {
        const error = new Error("EPERM: operation not permitted, symlink");
        error.code = "EPERM";
        throw error;
      },
      log: (l) => logs.push(l),
      err: (l) => errs.push(l),
    });
    assert.equal(res.mode, "fallback-copy");
    assert.match(errs.join("\n"), /could not create Windows junction/);
    assert.match(errs.join("\n"), /falling back to copy/);
    assert.equal(lstatSync(dest).isSymbolicLink(), false);
    assert.equal(readFileSync(join(dest, "SKILL.md"), "utf8"), "---\nname: meerkat-cli\n---\n");
  });

  it("installSkill copies recursively, preserves operator roles/projects.json on --force, and migrates legacy dirs", () => {
    const home = tempDir();
    const configDir = tempDir();
    const logs = [];
    const errs = [];

    // Seed a legacy `meerkat/` directory with roles/ and projects.json.
    const legacy = join(home, ".claude", "skills", "meerkat");
    mkdirSync(join(legacy, "roles"), { recursive: true });
    writeFileSync(join(legacy, "roles", "custom.json"), '{"id":"custom"}\n', "utf8");
    writeFileSync(
      join(legacy, "projects.json"),
      JSON.stringify({ projects: [{ project: "demo", local_path: "/tmp/demo" }] }),
      "utf8",
    );

    const first = installSkill({
      agentDir: ".claude",
      label: "claude",
      skill: "meerkat-cli",
      repoRoot: ROOT,
      targetHome: home,
      configDir,
      log: (l) => logs.push(l),
      err: (l) => errs.push(l),
    });
    assert.equal(first.ok, true, errs.join("\n"));

    const dest = join(home, ".claude", "skills", "meerkat-cli");
    assert.equal(existsSync(legacy), false, "legacy dir must be removed after migration");
    assert.equal(readFileSync(join(dest, "roles", "custom.json"), "utf8"), '{"id":"custom"}\n');
    assert.equal(existsSync(join(configDir, "projects.json")), true, "projects.json merged into configDir");

    // Forced reinstall must preserve operator roles/ inside dest.
    const forced = installSkill({
      agentDir: ".claude",
      label: "claude",
      skill: "meerkat-cli",
      repoRoot: ROOT,
      targetHome: home,
      configDir,
      force: true,
      log: (l) => logs.push(l),
      err: (l) => errs.push(l),
    });
    assert.equal(forced.ok, true, errs.join("\n"));
    assert.equal(readFileSync(join(dest, "roles", "custom.json"), "utf8"), '{"id":"custom"}\n');
  });

  it("migrateLegacySkill skips symlinked destinations without mutating checkout", () => {
    const home = tempDir();
    const configDir = tempDir();
    const legacy = join(home, ".claude", "skills", "meerkat-taskpanel");
    const dest = join(home, ".claude", "skills", "meerkat-cli");
    mkdirSync(legacy, { recursive: true });
    writeFileSync(join(legacy, "SKILL.md"), "---\nname: meerkat-taskpanel\n---\n");
    const logs = [];
    migrateLegacySkill({
      agentDir: ".claude",
      label: "claude",
      skill: "meerkat-cli",
      dest,
      link: true,
      targetHome: home,
      configDir,
      log: (l) => logs.push(l),
    });
    assert.equal(existsSync(legacy), true);
    assert.match(logs.join("\n"), /legacy skill dir kept/);
  });
});
