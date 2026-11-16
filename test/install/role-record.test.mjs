/**
 * The installer's read-only view of `<config root>/roles.json`.
 *
 * `install.sh` asks this helper which kinds the record names for each role; it
 * never writes the file. A malformed record is a reported state, not a failure:
 * the installer then falls back to disk discovery exactly as before.
 *
 * Run with: node --test
 */

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { after, describe, it } from "node:test";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const HELPER = join(ROOT, "scripts", "install", "lib", "role-record.mjs");

const dirs = [];
function tempDir() {
  const dir = mkdtempSync(join(tmpdir(), "tp-role-record-helper-"));
  dirs.push(dir);
  return dir;
}
after(() => {
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
});

function run(args) {
  return spawnSync(process.execPath, [HELPER, ...args], { encoding: "utf8" });
}

function catalog(roles, orphans = []) {
  return {
    schema: "meerkat-role-catalog/1",
    source: "skills",
    primary_kind: "claude",
    updated_at: null,
    record: { updated_at: null, updated_by: "setup-meerkat", orphans },
    roles,
  };
}

describe("install/role-record", () => {
  it("reports an absent record without failing", () => {
    const file = join(tempDir(), "roles.json");
    const result = run(["--file", file, "--roles", "jobs"]);
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /^record\tabsent$/m);
    assert.match(result.stdout, /^role\tjobs\t$/m);
  });

  it("reports the recorded kinds per role and the unrequested orphans", () => {
    const file = join(tempDir(), "roles.json");
    writeFileSync(file, JSON.stringify(catalog([
      { id: "jobs", agent: "Jobs", installed_on: ["claude"], recorded_on: ["claude"] },
      { id: "turing", agent: "Turing", installed_on: ["codex"], recorded_on: ["codex"] },
    ], [{ id: "old", agent: "Old", recorded_on: ["pi"] }])), "utf8");

    const result = run(["--file", file, "--roles", "jobs,turing"]);
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /^record\tpresent$/m);
    assert.match(result.stdout, /^role\tjobs\tclaude$/m);
    assert.match(result.stdout, /^role\tturing\tcodex$/m);
    assert.match(result.stdout, /^orphan\told\tpi$/m);
  });

  it("reports a malformed record as a warning, not a failure", () => {
    const file = join(tempDir(), "roles.json");
    writeFileSync(file, "{not json", "utf8");
    const result = run(["--file", file, "--roles", "jobs"]);
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /^record\tmalformed$/m);
    assert.match(result.stdout, /^warning\t.*not valid JSON/m);
  });

  it("is read-only: the file is byte-identical afterwards", () => {
    const file = join(tempDir(), "roles.json");
    const body = JSON.stringify(catalog([
      { id: "jobs", agent: "Jobs", installed_on: ["claude"], recorded_on: ["claude"] },
    ]));
    writeFileSync(file, body, "utf8");
    assert.equal(run(["--file", file, "--roles", "jobs"]).status, 0);
    assert.equal(readFileSync(file, "utf8"), body);
  });

  it("answers --json for tests and other Node callers", () => {
    const file = join(tempDir(), "roles.json");
    writeFileSync(file, JSON.stringify(catalog([
      { id: "jobs", agent: "Jobs", installed_on: ["claude"], recorded_on: ["claude"] },
    ])), "utf8");
    const result = run(["--file", file, "--roles", "jobs", "--json"]);
    assert.equal(result.status, 0, result.stderr);
    const data = JSON.parse(result.stdout);
    assert.equal(data.state, "present");
    assert.deepEqual(data.roles.jobs, ["claude"]);
    assert.deepEqual(data.warnings, []);
  });
});
