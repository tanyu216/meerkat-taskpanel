/**
 * The installer's record reconciliation.
 *
 * Disk is the routing truth. The record is read only: it restores a recorded
 * carrier that vanished from disk (when that kind is in `--target`), and it is
 * reported when it disagrees. It never widens `--target`, never overrides a
 * disk carrier, and is never written by the installer.
 *
 * Run with: node --test
 */

import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, describe, it } from "node:test";

import { createInstallHarness } from "./helpers/install-harness.mjs";

const { makeTempDir, kindConfigDirFor, runInstall, cleanup } = createInstallHarness({
  prefix: "meerkat-taskpanel-role-reconcile-",
});

after(cleanup);

const recordFile = (home) => join(kindConfigDirFor(home), "roles.json");

function seedRecord(home, roles, orphans = []) {
  const file = recordFile(home);
  const body = JSON.stringify({
    schema: "meerkat-role-catalog/1",
    source: "skills",
    primary_kind: "claude",
    updated_at: null,
    record: { updated_at: null, updated_by: "meerkat-setup", orphans },
    roles,
  }, null, 2);
  writeFileSync(file, body, "utf8");
  return { file, body };
}

const role = (id, agent, installedOn, recordedOn) => ({
  id,
  agent,
  lanes: ["worker"],
  installed_on: installedOn,
  recorded_on: recordedOn,
});

describe("install.sh: the install record", () => {
  it("restores a recorded carrier that vanished from disk when its kind is in --target", () => {
    const home = makeTempDir();
    const { file, body } = seedRecord(home, [role("developer", "Developer", [], ["codex"])]);

    const run = runInstall(["--target", "codex", "--no-server", "--prefix", home]);
    assert.equal(run.status, 0, run.stderr);
    assert.ok(existsSync(join(home, ".codex", "skills", "developer", "SKILL.md")), "the record restored jobs");
    assert.match(run.stdout, /developer->codex\(restored\)/);
    assert.equal(readFileSync(file, "utf8"), body, "the installer never writes the record");
  });

  it("reports a recorded kind outside --target and does not write there", () => {
    const home = makeTempDir();
    seedRecord(home, [role("developer", "Developer", [], ["codex"])]);

    const run = runInstall(["--target", "claude", "--no-server", "--prefix", home, "--dry-run"]);
    assert.equal(run.status, 0, run.stderr);
    assert.match(run.stderr, /developer is recorded on codex, which is not in --target/);
    assert.equal(run.stdout.includes(join(home, ".codex", "skills", "developer")), false);
    assert.equal(existsSync(join(home, ".codex")), false);
  });

  it("lets disk win over a conflicting record and reports both directions", () => {
    const home = makeTempDir();
    assert.equal(
      runInstall(["--target", "claude", "--no-server", "--prefix", home]).status,
      0,
    );
    const { file, body } = seedRecord(home, [role("developer", "Developer", ["claude"], ["codex"])]);

    const run = runInstall(["--target", "all", "--no-server", "--prefix", home]);
    assert.equal(run.status, 0, run.stderr);
    assert.match(run.stderr, /developer is recorded on codex but not on disk — disk wins/);
    assert.match(run.stderr, /developer is installed on claude but not recorded — disk wins/);
    assert.ok(existsSync(join(home, ".claude", "skills", "developer", "SKILL.md")), "the disk carrier stays");
    assert.equal(existsSync(join(home, ".codex", "skills", "developer")), false, "the record does not add a carrier");
    assert.equal(readFileSync(file, "utf8"), body);
  });

  it("keeps the pre-record behavior: an unrecorded new role defaults to the primary kind", () => {
    const home = makeTempDir();
    const run = runInstall(["--target", "codex", "--no-server", "--prefix", home]);
    assert.equal(run.status, 0, run.stderr);
    assert.match(run.stdout, /developer->codex\(new\)/);
    assert.ok(existsSync(join(home, ".codex", "skills", "developer", "SKILL.md")));
  });

  it("falls back to disk discovery when the record is malformed", () => {
    const home = makeTempDir();
    writeFileSync(recordFile(home), "{not json", "utf8");

    const run = runInstall(["--target", "claude", "--no-server", "--prefix", home]);
    assert.equal(run.status, 0, run.stderr);
    assert.match(run.stderr, /the role record .* is unreadable/);
    assert.ok(existsSync(join(home, ".claude", "skills", "developer", "SKILL.md")));
  });

  it("a dry run reports the restore and writes nothing", () => {
    const home = makeTempDir();
    seedRecord(home, [role("developer", "Developer", [], ["codex"])]);

    const run = runInstall(["--target", "codex", "--no-server", "--prefix", home, "--dry-run"]);
    assert.equal(run.status, 0, run.stderr);
    assert.ok(run.stdout.includes(join(home, ".codex", "skills", "developer")), "the restore is previewed");
    assert.equal(existsSync(join(home, ".codex")), false);
  });

  it("does not call a recorded multi-kind carrier unrecorded", () => {
    const home = makeTempDir();
    assert.equal(
      runInstall(["--target", "all", "--no-server", "--prefix", home]).status,
      0,
    );
    // A role copied (not removed) onto two kinds is recorded on both.
    seedRecord(home, [role("developer", "Developer", ["claude", "codex"], ["claude", "codex"])]);

    const run = runInstall(["--target", "all", "--no-server", "--prefix", home]);
    assert.equal(run.status, 0, run.stderr);
    assert.doesNotMatch(
      run.stderr,
      /developer is installed on claude but not recorded/,
      "claude is recorded; the comma list must be split into kinds",
    );
    assert.match(
      run.stderr,
      /developer is recorded on codex but not on disk/,
      "codex has no disk carrier and is still reported",
    );
  });

  it("reports an unrecorded disk carrier when the record is present but empty", () => {
    const home = makeTempDir();
    assert.equal(
      runInstall(["--target", "claude", "--no-server", "--prefix", home]).status,
      0,
    );
    seedRecord(home, [role("developer", "Developer", ["claude"], [])]);

    const run = runInstall(["--target", "claude", "--no-server", "--prefix", home]);
    assert.equal(run.status, 0, run.stderr);
    assert.match(run.stderr, /developer is installed on claude but not recorded — disk wins/);
  });

  it("automatically removes retired skill directories (meerkat-director, jobs, linus, turing) on upgrade", () => {
    const home = makeTempDir();
    const skillsDir = join(home, ".claude", "skills");
    for (const retired of ["meerkat-director", "jobs", "linus", "turing"]) {
      mkdirSync(join(skillsDir, retired), { recursive: true });
      writeFileSync(join(skillsDir, retired, "SKILL.md"), `# ${retired}\n`, "utf8");
    }

    const run = runInstall(["--target", "claude", "--no-server", "--prefix", home]);
    assert.equal(run.status, 0, run.stderr);
    for (const retired of ["meerkat-director", "jobs", "linus", "turing"]) {
      assert.equal(existsSync(join(skillsDir, retired)), false, `${retired} is removed on upgrade`);
    }
    for (const active of ["director", "developer", "tester", "worker", "reviewer"]) {
      assert.ok(existsSync(join(skillsDir, active, "SKILL.md")), `${active} is installed`);
    }
  });
});
