/**
 * The skill origin ledger's pure half — validation, the verify state machine
 * and the refresh guard. The file's I/O is `skill-origin-file.test.mjs`; the
 * resolver's git half is `skill-origin-resolve.test.mjs`; the CLI is
 * `test/cli/skill.test.mjs`.
 *
 * TP-0589 — BM-15: a foreign skill records `origin{type,url}` + a content hash
 * so upstream drift, intentional forks and dead sources become answerable
 * states instead of silent rot. Nothing here touches the skills tree itself:
 * the ledger is machine-local state at the config root, and the only hash
 * definition is `skillFingerprint`'s.
 *
 * Run with: node --test
 */

import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
  SKILL_ORIGIN_FILENAME,
  SKILL_ORIGIN_SCHEMA,
  SKILL_ORIGIN_TYPES,
  SKILL_VERIFY_STATES,
  SKILL_ORIGIN_WRITE_SCHEMA,
  applySkillOriginWrite,
  applySkillRefresh,
  normalizeSkillOriginLedger,
  normalizeSkillOriginWrite,
  planSkillRefresh,
  verifySkillEntry,
} from "../../src/foundation/skill-origin.mjs";

const HASH_A = "a".repeat(64);
const HASH_B = "b".repeat(64);
const HASH_C = "c".repeat(64);

const entry = (overrides = {}) => ({
  name: "some-skill",
  dir: "/home/tester/.claude/skills/some-skill",
  origin: { type: "git", url: "https://example.com/upstream.git", path: "skills/some-skill", ref: null },
  hash: HASH_A,
  recorded_at: "2026-12-01T00:00:00.000Z",
  recorded_by: "tester",
  refreshed_at: null,
  ...overrides,
});

const doc = (skills = [entry()]) => ({
  schema: SKILL_ORIGIN_SCHEMA,
  updated_at: "2026-12-01T00:00:00.000Z",
  updated_by: "tester",
  skills,
});

describe("skill-origin — the ledger shape", () => {
  it("names the config-root file and the schema marker", () => {
    assert.equal(SKILL_ORIGIN_FILENAME, "skills.json");
    assert.equal(SKILL_ORIGIN_SCHEMA, "meerkat-skill-origin/1");
    assert.deepEqual([...SKILL_ORIGIN_TYPES], ["git"]);
  });

  it("accepts a minimal well-formed document and fills the defaults", () => {
    const result = normalizeSkillOriginLedger({
      schema: SKILL_ORIGIN_SCHEMA,
      updated_at: "2026-12-01T00:00:00.000Z",
      skills: [{ name: "some-skill", dir: "/s/some-skill", origin: { type: "git", url: "https://x/y.git" }, hash: HASH_A }],
    });
    assert.equal(result.ok, true);
    assert.equal(result.ledger.schema, SKILL_ORIGIN_SCHEMA);
    assert.equal(result.ledger.updated_at, "2026-12-01T00:00:00.000Z");
    assert.equal(result.ledger.updated_by, "");
    assert.deepEqual(result.ledger.skills[0].origin, { type: "git", url: "https://x/y.git", path: null, ref: null });
    assert.equal(result.ledger.skills[0].recorded_at, null);
    assert.equal(result.ledger.skills[0].refreshed_at, null);
    assert.equal(result.ledger.skills[0].recorded_by, "");
  });

  it("sorts skills by name and rejects a duplicate name", () => {
    const result = normalizeSkillOriginLedger(doc([entry({ name: "zeta" }), entry({ name: "alpha" })]));
    assert.equal(result.ok, true);
    assert.deepEqual(result.ledger.skills.map((skill) => skill.name), ["alpha", "zeta"]);

    const duplicate = normalizeSkillOriginLedger(doc([entry(), entry()]));
    assert.equal(duplicate.ok, false);
    assert.match(duplicate.message, /duplicate/);
  });

  it("rejects a wrong or newer schema marker, and a non-object document", () => {
    for (const schema of ["meerkat-skill-origin/0", "meerkat-role-catalog/1", 42]) {
      const result = normalizeSkillOriginLedger({ ...doc(), schema });
      assert.equal(result.ok, false, `schema ${schema}`);
      assert.equal(result.code, "schema");
    }
    assert.equal(normalizeSkillOriginLedger("nope").ok, false);
  });

  it("rejects a bad entry: name, dir, origin type, url, hash, timestamps", () => {
    const bad = [
      ["name", entry({ name: "" })],
      ["name path", entry({ name: "a/b" })],
      ["dir", entry({ dir: "relative/skill" })],
      ["type", entry({ origin: { type: "svn", url: "https://x" } })],
      ["url", entry({ origin: { type: "git", url: "" } })],
      ["path escape", entry({ origin: { type: "git", url: "https://x", path: "../escape" } })],
      ["path backslash escape", entry({ origin: { type: "git", url: "https://x", path: "a\\..\\escape" } })],
      ["path backslash root", entry({ origin: { type: "git", url: "https://x", path: "\\windows\\system32" } })],
      ["path drive letter", entry({ origin: { type: "git", url: "https://x", path: "C:/skills/foo" } })],
      ["path drive relative", entry({ origin: { type: "git", url: "https://x", path: "C:foo" } })],
      ["hash", entry({ hash: "deadbeef" })],
      ["recorded_at", entry({ recorded_at: "yesterday" })],
      ["refreshed_at", entry({ refreshed_at: 17 })],
    ];
    for (const [label, skill] of bad) {
      const result = normalizeSkillOriginLedger(doc([skill]));
      assert.equal(result.ok, false, `${label} must refuse`);
      assert.equal(result.code, "schema", label);
    }
  });

  it("accepts Windows absolute dir and rejects drive-relative dir when platform is win32", () => {
    const winOk = normalizeSkillOriginLedger(
      doc([entry({ dir: "C:\\Users\\tester\\.claude\\skills\\some-skill" })]),
      { platform: "win32" },
    );
    assert.equal(winOk.ok, true);
    assert.equal(winOk.ledger.skills[0].dir, "C:\\Users\\tester\\.claude\\skills\\some-skill");

    const winDriveRel = normalizeSkillOriginLedger(
      doc([entry({ dir: "C:relative\\skill" })]),
      { platform: "win32" },
    );
    assert.equal(winDriveRel.ok, false);

    const winWriteOk = normalizeSkillOriginWrite(
      {
        schema: SKILL_ORIGIN_WRITE_SCHEMA,
        records: [{ name: "some-skill", dir: "D:\\skills\\some-skill", origin: { type: "git", url: "https://x/y.git" }, hash: HASH_A }],
      },
      { platform: "win32" },
    );
    assert.equal(winWriteOk.ok, true);
  });

  it("bounds the skill count", () => {
    const many = Array.from({ length: 501 }, (_, index) => entry({ name: `skill-${index}` }));
    const result = normalizeSkillOriginLedger(doc(many));
    assert.equal(result.ok, false);
    assert.equal(result.code, "too_many");
  });

  it("drops unknown top-level and entry keys — the projection is the contract", () => {
    const result = normalizeSkillOriginLedger({
      ...doc(),
      extra: "kept out",
      skills: [{ ...entry(), signature: "no signing here" }],
    });
    assert.equal(result.ok, true);
    assert.equal("extra" in result.ledger, false);
    assert.equal("signature" in result.ledger.skills[0], false);
  });
});

describe("skill-origin — the write payload", () => {
  it("validates records and forget strictly", () => {
    const ok = normalizeSkillOriginWrite({
      schema: SKILL_ORIGIN_WRITE_SCHEMA,
      records: [{ name: "some-skill", dir: "/s/some-skill", origin: { type: "git", url: "https://x/y.git" }, hash: HASH_A }],
      forget: ["old-skill"],
      updated_by: "tester",
    });
    assert.equal(ok.ok, true);
    assert.deepEqual(ok.payload.records[0].origin, { type: "git", url: "https://x/y.git", path: null, ref: null });
    assert.deepEqual(ok.payload.forget, ["old-skill"]);

    const bad = normalizeSkillOriginWrite({ schema: "wrong", records: [] });
    assert.equal(bad.ok, false);
    const badType = normalizeSkillOriginWrite({
      schema: SKILL_ORIGIN_SCHEMA,
      records: [{ name: "x", dir: "/s/x", origin: { type: "ftp", url: "ftp://x" }, hash: HASH_A }],
    });
    assert.equal(badType.ok, false);
  });

  it("applies a record: identity by name, hash and stamps updated, sort held", () => {
    const { ledger } = applySkillOriginWrite({
      ledger: normalizeSkillOriginLedger(doc([entry({ name: "keep-me" })])).ledger,
      records: [{
        name: "new-skill",
        dir: "/s/new-skill",
        origin: { type: "git", url: "https://x/new.git", path: null, ref: null },
        hash: HASH_B,
      }],
      now: new Date("2026-12-04T00:00:00.000Z"),
      updatedBy: "tester",
    });
    assert.deepEqual(ledger.skills.map((skill) => skill.name), ["keep-me", "new-skill"]);
    const added = ledger.skills.find((skill) => skill.name === "new-skill");
    assert.equal(added.hash, HASH_B);
    assert.equal(added.recorded_at, "2026-12-04T00:00:00.000Z");
    assert.equal(added.recorded_by, "tester");
    assert.equal(ledger.updated_at, "2026-12-04T00:00:00.000Z");
  });

  it("a re-record adopts the new hash and resets refreshed_at; a same-hash record keeps it", () => {
    const base = normalizeSkillOriginLedger(doc([entry({ refreshed_at: "2026-12-02T00:00:00.000Z" })])).ledger;
    const forked = applySkillOriginWrite({
      ledger: base,
      records: [{ name: "some-skill", dir: entry().dir, origin: entry().origin, hash: HASH_C }],
      now: new Date("2026-12-04T00:00:00.000Z"),
    });
    assert.equal(forked.ledger.skills[0].hash, HASH_C);
    assert.equal(forked.ledger.skills[0].refreshed_at, null, "an adopted fork is not a refresh");

    const same = applySkillOriginWrite({
      ledger: base,
      records: [{ name: "some-skill", dir: entry().dir, origin: entry().origin, hash: HASH_A }],
      now: new Date("2026-12-04T00:00:00.000Z"),
    });
    assert.equal(same.ledger.skills[0].refreshed_at, "2026-12-02T00:00:00.000Z");
  });

  it("forget removes the entry; an unknown name is reported, not fatal", () => {
    const { ledger, unknown } = applySkillOriginWrite({
      ledger: normalizeSkillOriginLedger(doc()).ledger,
      forget: ["some-skill", "ghost"],
      now: new Date("2026-12-04T00:00:00.000Z"),
    });
    assert.deepEqual(ledger.skills, []);
    assert.deepEqual(unknown, ["ghost"]);
  });
});

describe("skill-origin — the refresh fold", () => {
  it("updates the hash and refreshed_at, keeps the identity, and answers null for an unknown name", () => {
    const base = normalizeSkillOriginLedger(doc()).ledger;
    const refreshed = applySkillRefresh({
      ledger: base,
      name: "some-skill",
      hash: HASH_B,
      now: new Date("2026-12-04T00:00:00.000Z"),
    });
    assert.notEqual(refreshed, null);
    const skill = refreshed.skills.find((entry) => entry.name === "some-skill");
    assert.equal(skill.hash, HASH_B);
    assert.equal(skill.refreshed_at, "2026-12-04T00:00:00.000Z");
    assert.equal(skill.dir, entry().dir);
    assert.deepEqual(skill.origin, entry().origin);
    assert.equal(refreshed.updated_by, "tester");

    assert.equal(applySkillRefresh({ ledger: base, name: "ghost", hash: HASH_B }), null);
  });
});

describe("skill-origin — the verify state machine", () => {
  it("covers the closed state vocabulary the acceptance names", () => {
    assert.deepEqual(
      [...SKILL_VERIFY_STATES],
      ["source_dead", "local_fork", "upstream_update", "current", "missing"],
    );
  });

  it("a vanished skill dir is missing — and the resolver is never called", () => {
    let calls = 0;
    const row = verifySkillEntry(entry({ dir: "/gone/some-skill" }), {
      skillDir: "/gone/some-skill",
      hasSkillDocument: false,
      localHash: null,
      resolveOrigin: () => {
        calls += 1;
        return { ok: true, hash: HASH_A };
      },
    });
    assert.equal(row.state, "missing");
    assert.equal(row.local, null);
    assert.equal(row.upstream, null);
    assert.equal(calls, 0, "a missing skill asks the network nothing");
  });

  it("a dead source reads source_dead", () => {
    const row = verifySkillEntry(entry(), {
      skillDir: entry().dir,
      hasSkillDocument: true,
      localHash: HASH_A,
      resolveOrigin: () => ({ ok: false, reason: "clone failed" }),
    });
    assert.equal(row.state, "source_dead");
    assert.equal(row.local, HASH_A);
    assert.equal(row.upstream, null);
  });

  it("a hand-edited local copy reads local_fork, even when upstream moved too", () => {
    const row = verifySkillEntry(entry(), {
      skillDir: entry().dir,
      hasSkillDocument: true,
      localHash: HASH_C,
      resolveOrigin: () => ({ ok: true, hash: HASH_B }),
    });
    assert.equal(row.state, "local_fork");
    assert.equal(row.local, HASH_C);
    assert.equal(row.upstream, HASH_B, "the row still shows whether upstream moved");
  });

  it("a clean local copy under a moved upstream reads upstream_update", () => {
    const row = verifySkillEntry(entry(), {
      skillDir: entry().dir,
      hasSkillDocument: true,
      localHash: HASH_A,
      resolveOrigin: () => ({ ok: true, hash: HASH_B }),
    });
    assert.equal(row.state, "upstream_update");
  });

  it("matching hashes read current", () => {
    const row = verifySkillEntry(entry(), {
      skillDir: entry().dir,
      hasSkillDocument: true,
      localHash: HASH_A,
      resolveOrigin: () => ({ ok: true, hash: HASH_A }),
    });
    assert.equal(row.state, "current");
  });

  it("a local copy whose hash cannot be read reads local_fork with a null local hash", () => {
    const row = verifySkillEntry(entry(), {
      skillDir: entry().dir,
      hasSkillDocument: true,
      localHash: null,
      resolveOrigin: () => ({ ok: true, hash: HASH_A }),
    });
    assert.equal(row.state, "local_fork");
    assert.equal(row.local, null);
  });
});

describe("skill-origin — the refresh guard", () => {
  it("refuses before any resolution when the record is unusable", () => {
    const refusals = [
      ["unknown_type", entry({ origin: { type: "svn", url: "svn://x" } })],
      ["missing_url", entry({ origin: { type: "git", url: "" } })],
    ];
    for (const [reason, skill] of refusals) {
      assert.deepEqual(planSkillRefresh(skill, { localHash: HASH_A }), { ok: false, reason }, reason);
    }
  });

  it("refuses a drifted or vanished local copy — the fork is protected", () => {
    assert.deepEqual(planSkillRefresh(entry(), { localHash: HASH_C, hasSkillDocument: true }), {
      ok: false,
      reason: "local_drift",
    });
    assert.deepEqual(planSkillRefresh(entry(), { localHash: HASH_A, hasSkillDocument: false }), {
      ok: false,
      reason: "missing_dir",
    });
  });

  it("a clean copy passes the guard; resolution happens after it", () => {
    assert.deepEqual(planSkillRefresh(entry(), { localHash: HASH_A, hasSkillDocument: true }), { ok: true });
  });
});
