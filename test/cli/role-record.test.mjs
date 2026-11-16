/**
 * `taskctl role record` — setup-meerkat's placement writer.
 *
 * The verb patches the record in `<config root>/roles.json`; it never changes
 * routing. `installed_on` is recomputed from the disk scan, a role with no disk
 * carrier moves to `record.orphans`, and an unchanged patch leaves the record
 * timestamp alone.
 *
 * Run with: node --test
 */

import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, it } from "node:test";

import { ROLE_CATALOG_SCHEMA, ROLE_RECORD_SCHEMA } from "../../src/foundation/role-catalog.mjs";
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

function writeRole(home, agentDir, id, agent = id) {
  const skill = join(home, agentDir, "skills", id);
  mkdirSync(skill, { recursive: true });
  writeFileSync(
    join(skill, "role.json"),
    JSON.stringify({ schema: "meerkat-role", id, agent, native_agent: id, lanes: ["worker"] }),
  );
  writeFileSync(join(skill, "SKILL.md"), `# ${id}\n`);
}

function payload(roles, extra = {}) {
  return { schema: ROLE_RECORD_SCHEMA, roles, ...extra };
}

function run(dir, home, args, options = {}) {
  return runCli([...args, "--home", home], {
    noIdentity: true,
    noUrl: true,
    env: { MEERKAT_TASKPANEL_CONFIG_DIR: dir },
    ...options,
  });
}

function readCatalog(dir) {
  return JSON.parse(readFileSync(join(dir, "roles.json"), "utf8"));
}

describe("cli/role record", () => {
  it("records a placement and writes a catalog from disk when none exists", () => {
    const dir = tempDir("tp-role-record-cfg-");
    const home = tempDir("tp-role-record-home-");
    writeRole(home, ".claude", "jobs", "Jobs");

    const result = run(dir, home, ["role", "record", "--file", "-", "--json"], {
      input: JSON.stringify(payload([{ id: "jobs", recorded_on: ["claude"] }])),
    });
    assert.equal(result.status, 0, result.stderr);
    const data = dataOf(result);
    assert.equal(data.changed, true);

    const catalog = readCatalog(dir);
    assert.equal(catalog.schema, ROLE_CATALOG_SCHEMA);
    assert.equal(catalog.updated_at, null, "recording does not claim a discovery publish");
    assert.equal(catalog.roles[0].id, "jobs");
    assert.deepEqual(catalog.roles[0].installed_on, ["claude"]);
    assert.deepEqual(catalog.roles[0].recorded_on, ["claude"]);
    assert.equal(catalog.record.updated_by, "taskctl role record");
  });

  it("is idempotent: a second identical record does not bump record.updated_at", () => {
    const dir = tempDir("tp-role-record-cfg-");
    const home = tempDir("tp-role-record-home-");
    writeRole(home, ".claude", "jobs", "Jobs");
    const body = JSON.stringify(payload([{ id: "jobs", recorded_on: ["claude"] }]));

    assert.equal(run(dir, home, ["role", "record", "--file", "-"], { input: body }).status, 0);
    const first = readCatalog(dir);

    const again = run(dir, home, ["role", "record", "--file", "-", "--json"], { input: body });
    assert.equal(again.status, 0, again.stderr);
    assert.equal(dataOf(again).changed, false);
    const second = readCatalog(dir);
    assert.equal(second.record.updated_at, first.record.updated_at);
  });

  it("patches only the listed roles and recomputes installed_on from disk", () => {
    const dir = tempDir("tp-role-record-cfg-");
    const home = tempDir("tp-role-record-home-");
    writeRole(home, ".claude", "jobs", "Jobs");
    writeRole(home, ".claude", "linus", "Linus");
    writeFileSync(
      join(dir, "roles.json"),
      JSON.stringify({
        schema: ROLE_CATALOG_SCHEMA,
        source: "skills",
        primary_kind: "claude",
        updated_at: "2026-01-01T00:00:00.000Z",
        record: { updated_at: "2026-01-01T00:00:00.000Z", updated_by: "setup-meerkat", orphans: [] },
        roles: [
          { id: "jobs", agent: "Jobs", lanes: ["worker"], installed_on: ["codex"], recorded_on: ["codex"] },
          { id: "linus", agent: "Linus", lanes: ["worker"], installed_on: ["claude"], recorded_on: ["claude"] },
        ],
      }),
    );

    const result = run(dir, home, ["role", "record", "--file", "-", "--json"], {
      input: JSON.stringify(payload([{ id: "jobs", recorded_on: ["claude"] }])),
    });
    assert.equal(result.status, 0, result.stderr);
    const catalog = readCatalog(dir);
    const jobs = catalog.roles.find((role) => role.id === "jobs");
    const linus = catalog.roles.find((role) => role.id === "linus");
    assert.deepEqual(jobs.installed_on, ["claude"], "disk wins over a stale catalog");
    assert.deepEqual(jobs.recorded_on, ["claude"]);
    assert.deepEqual(linus.recorded_on, ["claude"], "an unlisted record survives");
  });

  it("moves a role with no disk carrier to an orphan, and forget clears it", () => {
    const dir = tempDir("tp-role-record-cfg-");
    const home = tempDir("tp-role-record-home-");
    writeFileSync(
      join(dir, "roles.json"),
      JSON.stringify({
        schema: ROLE_CATALOG_SCHEMA,
        source: "skills",
        primary_kind: "claude",
        updated_at: null,
        record: { updated_at: null, updated_by: "setup-meerkat", orphans: [] },
        roles: [
          { id: "old", agent: "Old", lanes: ["worker"], installed_on: ["codex"], recorded_on: ["codex"] },
        ],
      }),
    );

    const moved = run(dir, home, ["role", "record", "--file", "-", "--json"], {
      input: JSON.stringify(payload([{ id: "old", recorded_on: ["codex"] }])),
    });
    assert.equal(moved.status, 0, moved.stderr);
    let catalog = readCatalog(dir);
    assert.deepEqual(catalog.roles, []);
    assert.deepEqual(catalog.record.orphans, [{ id: "old", agent: "Old", recorded_on: ["codex"] }]);

    const forgotten = run(dir, home, ["role", "record", "--file", "-", "--json"], {
      input: JSON.stringify(payload([], { forget: ["old"] })),
    });
    assert.equal(forgotten.status, 0, forgotten.stderr);
    catalog = readCatalog(dir);
    assert.deepEqual(catalog.record.orphans, []);
  });

  it("refuses an unknown role with a coded usage error", () => {
    const dir = tempDir("tp-role-record-cfg-");
    const home = tempDir("tp-role-record-home-");
    const result = run(dir, home, ["role", "record", "--file", "-", "--json"], {
      input: JSON.stringify(payload([{ id: "ghost", recorded_on: [] }])),
    });
    assert.equal(result.status, 2, result.stderr);
    const body = JSON.parse(result.stdout);
    assert.equal(body.error?.code, "CLI_USAGE");
    assert.match(body.error?.message ?? "", /unknown role\(s\): ghost/);
    assert.equal(existsSync(join(dir, "roles.json")), false);
  });

  it("a dry run writes nothing", () => {
    const dir = tempDir("tp-role-record-cfg-");
    const home = tempDir("tp-role-record-home-");
    writeRole(home, ".claude", "jobs", "Jobs");
    const result = run(dir, home, ["role", "record", "--file", "-", "--dry-run", "--json"], {
      input: JSON.stringify(payload([{ id: "jobs", recorded_on: ["claude"] }])),
    });
    assert.equal(result.status, 0, result.stderr);
    assert.equal(dataOf(result).dry_run, true);
    assert.equal(existsSync(join(dir, "roles.json")), false);
  });

  it("rebuilds a malformed catalog from disk", () => {
    const dir = tempDir("tp-role-record-cfg-");
    const home = tempDir("tp-role-record-home-");
    writeRole(home, ".claude", "jobs", "Jobs");
    writeFileSync(join(dir, "roles.json"), "{not json", "utf8");

    const result = run(dir, home, ["role", "record", "--file", "-", "--json"], {
      input: JSON.stringify(payload([{ id: "jobs", recorded_on: ["claude"] }])),
    });
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stderr, /malformed/);
    const catalog = readCatalog(dir);
    assert.deepEqual(catalog.roles.map((role) => role.id), ["jobs"]);
  });

  it("adds a role that is on disk but not yet in the catalog", () => {
    const dir = tempDir("tp-role-record-cfg-");
    const home = tempDir("tp-role-record-home-");
    writeRole(home, ".claude", "jobs", "Jobs");
    writeFileSync(
      join(dir, "roles.json"),
      JSON.stringify({
        schema: ROLE_CATALOG_SCHEMA,
        source: "skills",
        primary_kind: "claude",
        updated_at: null,
        record: null,
        roles: [],
      }),
      "utf8",
    );

    const result = run(dir, home, ["role", "record", "--file", "-", "--json"], {
      input: JSON.stringify(payload([{ id: "jobs", recorded_on: ["claude"] }])),
    });
    assert.equal(result.status, 0, result.stderr);
    assert.equal(dataOf(result).changed, true);
    const catalog = readCatalog(dir);
    assert.deepEqual(catalog.roles.map((role) => role.id), ["jobs"]);
    assert.deepEqual(catalog.roles[0].installed_on, ["claude"]);
    assert.deepEqual(catalog.roles[0].recorded_on, ["claude"]);
  });

  it("refuses a missing --file", () => {
    const dir = tempDir("tp-role-record-cfg-");
    const home = tempDir("tp-role-record-home-");
    const result = run(dir, home, ["role", "record"]);
    assert.equal(result.status, 2);
    assert.match(result.stderr, /needs --file/);
  });
});
