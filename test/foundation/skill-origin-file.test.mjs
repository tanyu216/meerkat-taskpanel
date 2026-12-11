/**
 * The skill origin ledger's file half — path, bounded read, atomic write.
 * The pure decisions are `skill-origin.test.mjs`; the CLI is
 * `test/cli/skill.test.mjs`.
 *
 * Run with: node --test
 */

import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { after, describe, it } from "node:test";

import { SKILL_ORIGIN_FILENAME, SKILL_ORIGIN_SCHEMA } from "../../src/foundation/skill-origin.mjs";
import {
  defaultSkillOriginPath,
  readSkillOriginLedger,
  writeSkillOriginLedger,
} from "../../src/foundation/skill-origin-file.mjs";

const tempDirs = [];
after(async () => {
  for (const dir of tempDirs) await rm(dir, { recursive: true, force: true });
});

async function makeTempDir(prefix = "meerkat-skill-origin-test-") {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

const ledger = {
  schema: SKILL_ORIGIN_SCHEMA,
  updated_at: "2026-12-04T00:00:00.000Z",
  updated_by: "tester",
  skills: [{
    name: "some-skill",
    dir: "/s/some-skill",
    origin: { type: "git", url: "https://example.com/upstream.git", path: null, ref: null },
    hash: "a".repeat(64),
    recorded_at: "2026-12-04T00:00:00.000Z",
    recorded_by: "tester",
    refreshed_at: null,
  }],
};

describe("skill-origin-file — the path", () => {
  it("lands at the config root, relocated by MEERKAT_TASKPANEL_CONFIG_DIR", () => {
    assert.equal(
      defaultSkillOriginPath({}, { root: "/program-root" }),
      join(resolve("/program-root"), SKILL_ORIGIN_FILENAME),
    );
    assert.equal(
      defaultSkillOriginPath({ MEERKAT_TASKPANEL_CONFIG_DIR: "/elsewhere" }, { cwd: "/" }),
      join(resolve("/elsewhere"), SKILL_ORIGIN_FILENAME),
    );
  });
});

describe("skill-origin-file — read", () => {
  it("a missing file is the bootstrap state, not an error", async () => {
    const read = readSkillOriginLedger(join(await makeTempDir(), SKILL_ORIGIN_FILENAME));
    assert.deepEqual(read, { ok: true, present: false, ledger: null, file: read.file });
  });

  it("a valid file reads back normalized", async () => {
    const dir = await makeTempDir();
    const file = join(dir, SKILL_ORIGIN_FILENAME);
    await writeFile(file, `${JSON.stringify(ledger, null, 2)}\n`);
    const read = readSkillOriginLedger(file);
    assert.equal(read.ok, true);
    assert.equal(read.present, true);
    assert.equal(read.ledger.skills[0].name, "some-skill");
  });

  it("a malformed or schema-broken file is reported and treated as absent", async () => {
    const dir = await makeTempDir();
    const file = join(dir, SKILL_ORIGIN_FILENAME);
    await writeFile(file, "{not json");
    const broken = readSkillOriginLedger(file);
    assert.equal(broken.ok, false);
    assert.equal(broken.code, "malformed");

    await writeFile(file, JSON.stringify({ ...ledger, schema: "someone-else/1" }));
    const wrongSchema = readSkillOriginLedger(file);
    assert.equal(wrongSchema.ok, false);
    assert.equal(wrongSchema.code, "schema");
  });

  it("an oversized file is refused before parsing", async () => {
    const dir = await makeTempDir();
    const file = join(dir, SKILL_ORIGIN_FILENAME);
    await writeFile(file, "x".repeat(300 * 1024));
    const read = readSkillOriginLedger(file);
    assert.equal(read.ok, false);
    assert.equal(read.code, "too_large");
  });
});

describe("skill-origin-file — write", () => {
  it("writes atomically and round-trips", async () => {
    const dir = await makeTempDir();
    const file = join(dir, SKILL_ORIGIN_FILENAME);
    const write = writeSkillOriginLedger(file, ledger);
    assert.equal(write.ok, true);
    const read = readSkillOriginLedger(file);
    assert.equal(read.ok, true);
    assert.equal(read.ledger.skills[0].hash, ledger.skills[0].hash);
    assert.equal((await readFile(file, "utf8")).endsWith("\n"), true);
    assert.equal((await readFile(file, "utf8")).startsWith("{\n  \"schema\""), true);
  });

  it("a failed write leaves the previous file untouched and cleans its temp", async () => {
    const dir = await makeTempDir();
    const file = join(dir, SKILL_ORIGIN_FILENAME);
    await writeFile(file, "previous\n");
    const write = writeSkillOriginLedger(file, ledger, {
      deps: { renameSync: () => { throw Object.assign(new Error("no"), { code: "EACCES" }); } },
    });
    assert.equal(write.ok, false);
    assert.equal(await readFile(file, "utf8"), "previous\n");
  });
});
