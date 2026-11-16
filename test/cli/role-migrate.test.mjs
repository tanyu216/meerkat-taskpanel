/**
 * `taskctl role migrate` — moving one role between agent platforms.
 *
 * The command is local-only: it moves the skill directory, prunes the source
 * kind's generated native definition on confirmation, and records the final
 * placement in `<config root>/roles.json`. The target's native definition stays
 * the installer's job, so the command always prints the follow-up.
 *
 * Run with: node --test
 */

import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, it } from "node:test";

import { NATIVE_AGENT_MARKER, nativeAgentPath } from "../../src/foundation/agent-paths.mjs";
import { cleanupTempDirs, dataOf, runCli } from "./helpers/cli-harness.mjs";

after(cleanupTempDirs);

const dirs = [];
function tempDir(prefix) {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  dirs.push(dir);
  return dir;
}
after(() => {
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
});

function writeRole(home, agentDir, id, body = "") {
  const skill = join(home, agentDir, "skills", id);
  mkdirSync(skill, { recursive: true });
  writeFileSync(
    join(skill, "role.json"),
    JSON.stringify({ schema: "meerkat-role", id, agent: id, native_agent: id, lanes: ["worker"] }),
  );
  writeFileSync(join(skill, "SKILL.md"), `# ${id}\n${body}`);
  return skill;
}

function writeNative(home, kind, id) {
  const path = nativeAgentPath(home, kind, id);
  mkdirSync(join(path, ".."), { recursive: true });
  writeFileSync(path, `# ${NATIVE_AGENT_MARKER} (${id})\n`);
  return path;
}

function run(dir, home, args) {
  return runCli([...args, "--home", home], {
    noIdentity: true,
    noUrl: true,
    env: { MEERKAT_TASKPANEL_CONFIG_DIR: dir },
  });
}

function readCatalog(dir) {
  return JSON.parse(readFileSync(join(dir, "roles.json"), "utf8"));
}

describe("cli/role migrate", () => {
  it("moves the role, prunes the source native definition and records the placement", () => {
    const dir = tempDir("tp-role-migrate-cfg-");
    const home = tempDir("tp-role-migrate-home-");
    const source = writeRole(home, ".claude", "turing");
    const native = writeNative(home, "claude", "turing");

    const result = run(dir, home, [
      "role", "migrate", "turing", "--from", "claude", "--to", "codex", "--confirm-remove", "--json",
    ]);
    assert.equal(result.status, 0, result.stderr);
    const data = dataOf(result);
    assert.equal(data.ok, true);
    assert.equal(data.removed, source);
    assert.equal(data.nativeRemoved, native);
    assert.equal(data.follow_up, "install.sh --target codex");
    assert.equal(data.record.changed, true);
    assert.deepEqual(data.record.recorded_on, ["codex"]);

    assert.equal(existsSync(join(home, ".codex", "skills", "turing", "SKILL.md")), true);
    assert.equal(existsSync(source), false);
    assert.equal(existsSync(native), false);
    assert.equal(
      existsSync(nativeAgentPath(home, "codex", "turing")),
      false,
      "the target native definition is the installer's job",
    );

    const catalog = readCatalog(dir);
    const turing = catalog.roles.find((role) => role.id === "turing");
    assert.deepEqual(turing.installed_on, ["codex"]);
    assert.deepEqual(turing.recorded_on, ["codex"]);
    assert.equal(catalog.record.updated_by, "taskctl role migrate");
  });

  it("a dry run leaves the skills and the catalog byte-identical", () => {
    const dir = tempDir("tp-role-migrate-cfg-");
    const home = tempDir("tp-role-migrate-home-");
    writeRole(home, ".claude", "turing");
    const native = writeNative(home, "claude", "turing");
    writeFileSync(
      join(dir, "roles.json"),
      JSON.stringify({
        schema: "meerkat-role-catalog/1",
        source: "skills",
        primary_kind: "claude",
        updated_at: null,
        record: null,
        roles: [],
      }),
    );
    const before = readFileSync(join(dir, "roles.json"), "utf8");

    const result = run(dir, home, [
      "role", "migrate", "turing", "--from", "claude", "--to", "codex", "--confirm-remove", "--dry-run", "--json",
    ]);
    assert.equal(result.status, 0, result.stderr);
    assert.equal(existsSync(join(home, ".codex", "skills", "turing")), false);
    assert.equal(existsSync(join(home, ".claude", "skills", "turing")), true);
    assert.equal(existsSync(native), true);
    assert.equal(readFileSync(join(dir, "roles.json"), "utf8"), before);
  });

  it("requires --from when more than one kind carries the role", () => {
    const dir = tempDir("tp-role-migrate-cfg-");
    const home = tempDir("tp-role-migrate-home-");
    writeRole(home, ".claude", "turing");
    writeRole(home, ".codex", "turing");

    const result = run(dir, home, ["role", "migrate", "turing", "--to", "pi"]);
    assert.equal(result.status, 2);
    assert.match(result.stderr, /--from/);
    assert.equal(existsSync(join(home, ".agents", "skills", "turing")), false);
  });

  it("records both kinds when the source is kept", () => {
    const dir = tempDir("tp-role-migrate-cfg-");
    const home = tempDir("tp-role-migrate-home-");
    writeRole(home, ".claude", "turing");

    const result = run(dir, home, [
      "role", "migrate", "turing", "--from", "claude", "--to", "codex", "--json",
    ]);
    assert.equal(result.status, 0, result.stderr);
    assert.deepEqual(dataOf(result).record.recorded_on, ["claude", "codex"]);
    const turing = readCatalog(dir).roles.find((role) => role.id === "turing");
    assert.deepEqual(turing.recorded_on, ["claude", "codex"]);
  });

  it("creates the catalog from disk when none exists, keeping the other roles", () => {
    const dir = tempDir("tp-role-migrate-cfg-");
    const home = tempDir("tp-role-migrate-home-");
    writeRole(home, ".claude", "jobs");
    writeRole(home, ".claude", "turing");

    const result = run(dir, home, [
      "role", "migrate", "turing", "--from", "claude", "--to", "codex", "--confirm-remove", "--json",
    ]);
    assert.equal(result.status, 0, result.stderr);
    const catalog = readCatalog(dir);
    assert.deepEqual(catalog.roles.map((role) => role.id), ["jobs", "turing"]);
    assert.deepEqual(catalog.roles.find((role) => role.id === "jobs").recorded_on, []);
    assert.deepEqual(catalog.roles.find((role) => role.id === "turing").recorded_on, ["codex"]);
  });

  it("refuses a differing target without --force", () => {
    const dir = tempDir("tp-role-migrate-cfg-");
    const home = tempDir("tp-role-migrate-home-");
    writeRole(home, ".claude", "turing", "source\n");
    writeRole(home, ".codex", "turing", "different\n");

    const result = run(dir, home, ["role", "migrate", "turing", "--from", "claude", "--to", "codex"]);
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /target differs/);
    assert.match(readFileSync(join(home, ".codex", "skills", "turing", "SKILL.md"), "utf8"), /different/);
  });

  it("rejects an unknown role and an unknown kind", () => {
    const dir = tempDir("tp-role-migrate-cfg-");
    const home = tempDir("tp-role-migrate-home-");
    writeRole(home, ".claude", "turing");

    const ghost = run(dir, home, ["role", "migrate", "ghost", "--to", "codex"]);
    assert.equal(ghost.status, 2);
    assert.match(ghost.stderr, /no kind carries/);

    const kind = run(dir, home, ["role", "migrate", "turing", "--to", "openclaw"]);
    assert.equal(kind.status, 2);
    assert.match(kind.stderr, /unknown target kind/);
  });

  it("is local: it needs no board, token or identity", () => {
    const dir = tempDir("tp-role-migrate-cfg-");
    const home = tempDir("tp-role-migrate-home-");
    writeRole(home, ".claude", "turing");
    const result = runCli(
      ["role", "migrate", "turing", "--from", "claude", "--to", "codex", "--home", home, "--json"],
      { noIdentity: true, noUrl: true, env: { MEERKAT_TASKPANEL_CONFIG_DIR: dir } },
    );
    assert.equal(result.status, 0, result.stderr);
  });

  it("keeps the move and reports a record write failure as a warning", () => {
    const home = tempDir("tp-role-migrate-home-");
    const base = tempDir("tp-role-migrate-cfg-");
    // A file where the config root should be: the catalog write cannot succeed.
    const configFile = join(base, "config-is-a-file");
    writeFileSync(configFile, "not a directory\n");
    writeRole(home, ".claude", "turing");

    const result = runCli(
      [
        "role", "migrate", "turing", "--from", "claude", "--to", "codex",
        "--confirm-remove", "--home", home, "--json",
      ],
      { noIdentity: true, noUrl: true, env: { MEERKAT_TASKPANEL_CONFIG_DIR: configFile } },
    );
    assert.equal(result.status, 0, result.stderr);
    const data = dataOf(result);
    assert.equal(data.ok, true);
    assert.ok(data.record.error, "the record failure is reported");
    assert.equal(existsSync(join(home, ".codex", "skills", "turing", "SKILL.md")), true);
    assert.equal(existsSync(join(home, ".claude", "skills", "turing")), false);
  });

  it("preserves an unrelated pre-existing orphan", () => {
    const dir = tempDir("tp-role-migrate-cfg-");
    const home = tempDir("tp-role-migrate-home-");
    writeRole(home, ".claude", "turing");
    writeFileSync(
      join(dir, "roles.json"),
      JSON.stringify({
        schema: "meerkat-role-catalog/1",
        source: "skills",
        primary_kind: "claude",
        updated_at: null,
        record: {
          updated_at: null,
          updated_by: "setup-meerkat",
          orphans: [{ id: "old", agent: "Old", recorded_on: ["pi"] }],
        },
        roles: [],
      }),
      "utf8",
    );

    const result = run(dir, home, [
      "role", "migrate", "turing", "--from", "claude", "--to", "codex", "--confirm-remove", "--json",
    ]);
    assert.equal(result.status, 0, result.stderr);
    const catalog = readCatalog(dir);
    assert.deepEqual(catalog.record.orphans, [{ id: "old", agent: "Old", recorded_on: ["pi"] }]);
    assert.deepEqual(catalog.roles.find((role) => role.id === "turing").recorded_on, ["codex"]);
  });
});
