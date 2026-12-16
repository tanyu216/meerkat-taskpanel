/**
 * Role placement, read-only `roles.json` handling, and legacy cross-platform
 * role split upgrade detection (TP-0760).
 *
 * Role skills now install across every loop platform in `--target` so install
 * location no longer decides routing. `roles.json` remains read-only for the
 * installer, `--target` bounds all writes, and upgrading from a legacy
 * cross-platform role split with no LLM routing rules configured emits a clear
 * pointer to B28 one-click routing initialization (TP-0751).
 *
 * Run with: node --test
 */

import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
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

function plantRoleDir(home, agentDir, roleName) {
  const dir = join(home, agentDir, "skills", roleName);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "SKILL.md"), `# ${roleName}\n`, "utf8");
}

function seedBoardDb(dbPath, rules = []) {
  mkdirSync(join(dbPath, ".."), { recursive: true });
  const db = new DatabaseSync(dbPath);
  try {
    db.exec(`
      CREATE TABLE IF NOT EXISTS llm_routing_rules (
        id TEXT PRIMARY KEY,
        rank INTEGER NOT NULL,
        enabled INTEGER NOT NULL DEFAULT 1,
        name TEXT NOT NULL DEFAULT '',
        match_roles_json TEXT NOT NULL DEFAULT '[]',
        match_kinds_json TEXT NOT NULL DEFAULT '[]',
        condition_prompt TEXT NOT NULL DEFAULT '',
        target_actor_kind TEXT NOT NULL,
        target_model TEXT NOT NULL,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
    `);
    const insert = db.prepare(`
      INSERT INTO llm_routing_rules (
        id, rank, enabled, name, match_roles_json, match_kinds_json,
        condition_prompt, target_actor_kind, target_model, created_at, updated_at
      ) VALUES (?, ?, 1, ?, '[]', '[]', '', ?, ?, '2026-12-11T00:00:00.000Z', '2026-12-11T00:00:00.000Z')
    `);
    for (const [rank, entry] of rules.entries()) {
      insert.run(entry.id, rank, entry.name ?? entry.id, entry.targetActorKind, entry.targetModel);
    }
  } finally {
    db.close();
  }
}

describe("install.sh: all-platform role placement & read-only roles.json", () => {
  it("installs all role skills onto --target kinds without ever writing roles.json", () => {
    const home = makeTempDir();
    const { file, body } = seedRecord(home, [role("developer", "Developer", [], ["codex"])]);

    const run = runInstall(["--target", "codex", "--no-server", "--prefix", home]);
    assert.equal(run.status, 0, run.stderr);
    for (const roleName of ["developer", "tester", "reviewer", "worker"]) {
      assert.ok(existsSync(join(home, ".codex", "skills", roleName, "SKILL.md")), `${roleName} installed on codex`);
    }
    assert.equal(readFileSync(file, "utf8"), body, "the installer never writes the record");
  });

  it("never writes outside --target even when roles.json records another kind", () => {
    const home = makeTempDir();
    seedRecord(home, [role("developer", "Developer", [], ["codex"])]);

    const run = runInstall(["--target", "claude", "--no-server", "--prefix", home, "--dry-run"]);
    assert.equal(run.status, 0, run.stderr);
    assert.ok(run.stdout.includes(join(home, ".claude", "skills", "developer")), "claude receives developer");
    assert.equal(run.stdout.includes(join(home, ".codex", "skills", "developer")), false, "codex is outside --target");
    assert.equal(existsSync(join(home, ".codex")), false);
  });

  it("installs all role skills across every loop kind under --target all regardless of prior single-kind record", () => {
    const home = makeTempDir();
    assert.equal(
      runInstall(["--target", "claude", "--no-server", "--prefix", home]).status,
      0,
    );
    const { file, body } = seedRecord(home, [role("developer", "Developer", ["claude"], ["codex"])]);

    const run = runInstall(["--target", "all", "--no-server", "--prefix", home]);
    assert.equal(run.status, 0, run.stderr);
    for (const agentDir of [".claude", ".codex", ".agents", ".gemini/config"]) {
      for (const roleName of ["developer", "tester", "reviewer", "worker"]) {
        assert.ok(
          existsSync(join(home, agentDir, "skills", roleName, "SKILL.md")),
          `${roleName} installed on ${agentDir}`,
        );
      }
    }
    assert.equal(readFileSync(file, "utf8"), body, "roles.json remains untouched");
  });

  it("falls back cleanly when roles.json is malformed", () => {
    const home = makeTempDir();
    writeFileSync(recordFile(home), "{not json", "utf8");

    const run = runInstall(["--target", "claude", "--no-server", "--prefix", home]);
    assert.equal(run.status, 0, run.stderr);
    assert.match(run.stderr, /the role record .* is unreadable/);
    assert.ok(existsSync(join(home, ".claude", "skills", "developer", "SKILL.md")));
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

describe("install.sh: legacy cross-platform role split upgrade detection (TP-0760)", () => {
  it("guides the user to B28 one-click routing initialization when a prior cross-platform role split exists and no board DB/rules exist", () => {
    const home = makeTempDir();
    plantRoleDir(home, ".claude", "developer");
    plantRoleDir(home, ".gemini/config", "worker");
    plantRoleDir(home, ".gemini/config", "reviewer");

    const run = runInstall(["--target", "all", "--no-server", "--prefix", home]);
    assert.equal(run.status, 0, run.stderr);
    assert.match(run.stderr, /cross-platform role split/i);
    assert.match(run.stderr, /developer->claude/);
    assert.match(run.stderr, /reviewer->antigravity/);
    assert.match(run.stderr, /worker->antigravity/);
    assert.match(run.stderr, /B28/);
    assert.match(run.stderr, /Agents -> Routing rules/);
  });

  it("guides the user to B28 when board.sqlite exists with 0 llm_routing_rules rows", () => {
    const home = makeTempDir();
    plantRoleDir(home, ".claude", "developer");
    plantRoleDir(home, ".codex", "reviewer");
    const dbPath = join(home, ".meerkat-taskpanel", ".data", "board.sqlite");
    seedBoardDb(dbPath, []);

    const run = runInstall(["--target", "all", "--no-server", "--prefix", home]);
    assert.equal(run.status, 0, run.stderr);
    assert.match(run.stderr, /cross-platform role split/i);
    assert.match(run.stderr, /B28/);
  });

  it("stays silent when board.sqlite already has LLM routing rules configured", () => {
    const home = makeTempDir();
    plantRoleDir(home, ".claude", "developer");
    plantRoleDir(home, ".codex", "reviewer");
    const dbPath = join(home, ".meerkat-taskpanel", ".data", "board.sqlite");
    seedBoardDb(dbPath, [
      { id: "rule-dev", targetActorKind: "claude", targetModel: "claude-opus-4-6" },
    ]);

    const run = runInstall(["--target", "all", "--no-server", "--prefix", home]);
    assert.equal(run.status, 0, run.stderr);
    assert.doesNotMatch(run.stderr, /cross-platform role split/i);
  });

  it("stays silent on a fresh install and on an idempotent re-run after full all-platform install", () => {
    const home = makeTempDir();
    const first = runInstall(["--target", "all", "--no-server", "--prefix", home]);
    assert.equal(first.status, 0, first.stderr);
    assert.doesNotMatch(first.stderr, /cross-platform role split/i, "fresh install has no prior split");

    const second = runInstall(["--target", "all", "--no-server", "--prefix", home]);
    assert.equal(second.status, 0, second.stderr);
    assert.doesNotMatch(second.stderr, /cross-platform role split/i, "uniform all-platform re-run has no split");
  });
});
