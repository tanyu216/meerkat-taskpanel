/**
 * `taskctl skill list|record|verify|refresh|forget` — the foreign-skill origin
 * ledger's command surface. Every verb is local by construction: no board, no
 * token, no identity.
 *
 * The upstreams are **local git fixture repos**, so resolution answers offline
 * and the refresh path is exercised for real. The guard's zero-network
 * property is pinned twice: in the pure matrix (`skill-origin.test.mjs`, a
 * resolver spy that must not be called) and here end to end — a refresh over a
 * forked local copy must refuse with `local_drift` *and leave the content
 * alone*, which a guard-skipping implementation would fail by cloning and
 * overwriting.
 *
 * Run with: node --test
 */

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { after, describe, it } from "node:test";

import { SKILL_ORIGIN_SCHEMA } from "../../src/foundation/skill-origin.mjs";
import { skillFingerprint } from "../../src/foundation/roles.mjs";
import { rmSyncSafe } from "../helpers/cross-platform.mjs";
import { cleanupTempDirs, dataOf, runCli } from "./helpers/cli-harness.mjs";

const dirs = [];
after(() => {
  cleanupTempDirs();
  for (const dir of dirs) rmSyncSafe(dir);
});

function makeDir(prefix = "tp-skill-cli-") {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  dirs.push(dir);
  return dir;
}

const git = (cwd, args) =>
  spawnSync(
    "git",
    ["-c", "core.autocrlf=false", "-c", "user.email=test@example.com", "-c", "user.name=test", ...args],
    {
      cwd,
      encoding: "utf8",
    },
  );

const hasGit = spawnSync("git", ["--version"], { encoding: "utf8" }).status === 0;
const gitDescribe = hasGit ? describe : describe.skip;

/** A local upstream repo holding one skill under `skills/<name>`. */
function makeUpstream(name, body = `# ${name}\n`) {
  const root = makeDir("tp-skill-upstream-");
  const skillDir = join(root, "skills", name);
  mkdirSync(skillDir, { recursive: true });
  writeFileSync(join(skillDir, "SKILL.md"), body);
  writeFileSync(join(skillDir, "reference.md"), "details\n");
  assert.equal(git(root, ["init", "-q"]).status, 0);
  assert.equal(git(root, ["add", "."]).status, 0);
  assert.equal(git(root, ["commit", "-q", "-m", "upstream"]).status, 0);
  return { root, skillDir, path: `skills/${name}` };
}

/** The installed local copy: same content, nowhere near a git repo. */
function installSkill(name, body = `# ${name}\n`) {
  const dir = makeDir("tp-skill-installed-");
  const skillDir = join(dir, name);
  mkdirSync(skillDir, { recursive: true });
  writeFileSync(join(skillDir, "SKILL.md"), body);
  writeFileSync(join(skillDir, "reference.md"), "details\n");
  return { dir, skillDir };
}

const run = (dir, args, options = {}) =>
  runCli(args, {
    noIdentity: true,
    noUrl: true,
    env: { MEERKAT_TASKPANEL_CONFIG_DIR: dir, ...(options.env ?? {}) },
    ...options,
  });

const record = (config, skillDir, upstream, extra = []) =>
  run(config, ["skill", "record", skillDir, "--origin", upstream, ...extra]);

describe("cli/skill — list", () => {
  it("answers no skills before the first record, exit 0", () => {
    const dir = makeDir();
    const asJson = run(dir, ["skill", "list", "--json"]);
    assert.equal(asJson.status, 0, asJson.stderr);
    const data = dataOf(asJson);
    assert.equal(data.present, false);
    assert.deepEqual(data.skills, []);
    assert.equal(data.file, join(dir, "skills.json"));

    const human = run(dir, ["skill", "list"]);
    assert.equal(human.status, 0, human.stderr);
    assert.match(human.stdout, /^no recorded skills in .*skills\.json$/m);
  });
});

gitDescribe("cli/skill — record", () => {
  it("records a foreign skill: name from the dir, hash of its content", () => {
    const config = makeDir();
    const upstream = makeUpstream("some-skill");
    const local = installSkill("some-skill");

    const result = record(config, local.skillDir, upstream.root, ["--path", upstream.path, "--json"]);
    assert.equal(result.status, 0, result.stderr);
    const data = dataOf(result);
    assert.equal(data.skill.name, "some-skill");
    assert.equal(data.skill.hash, skillFingerprint(local.skillDir));
    assert.deepEqual(data.skill.origin, {
      type: "git",
      url: upstream.root,
      path: upstream.path,
      ref: null,
    });

    const listed = dataOf(run(config, ["skill", "list", "--json"]));
    assert.equal(listed.present, true);
    assert.equal(listed.skills[0].hash, data.skill.hash);
    const written = JSON.parse(readFileSync(join(config, "skills.json"), "utf8"));
    assert.equal(written.schema, SKILL_ORIGIN_SCHEMA);
  });

  it("refuses a dir without SKILL.md, a bad --type and a missing --url", () => {
    const config = makeDir();
    const empty = makeDir("tp-skill-empty-");

    const noDoc = record(config, empty, "/upstream");
    assert.notEqual(noDoc.status, 0, noDoc.stderr);
    assert.match(noDoc.stderr, /SKILL\.md/);

    const badType = record(config, installSkill("b").skillDir, "/upstream", ["--type", "svn"]);
    assert.notEqual(badType.status, 0, badType.stderr);
    assert.match(badType.stderr, /type/);

    const noUrl = run(config, ["skill", "record", installSkill("c").skillDir]);
    assert.equal(noUrl.status, 5, "a missing --origin is a usage error");
    assert.match(noUrl.stderr, /--origin/);
  });
});

gitDescribe("cli/skill — verify", () => {
  it("answers current for a matching upstream, then upstream_update after it moves", () => {
    const config = makeDir();
    const upstream = makeUpstream("tracked");
    const local = installSkill("tracked");
    assert.equal(record(config, local.skillDir, upstream.root, ["--path", upstream.path]).status, 0);

    const current = dataOf(run(config, ["skill", "verify", "--json"]));
    assert.equal(current.skills[0].state, "current");
    assert.equal(current.skills[0].local, current.skills[0].recorded);

    writeFileSync(join(upstream.skillDir, "SKILL.md"), "# moved\n");
    assert.equal(git(upstream.root, ["commit", "-q", "-am", "drift"]).status, 0);
    const updated = dataOf(run(config, ["skill", "verify", "--json"]));
    assert.equal(updated.skills[0].state, "upstream_update");
    assert.notEqual(updated.skills[0].upstream, updated.skills[0].recorded);
  });

  it("answers local_fork for a hand edit and source_dead for a dead origin", () => {
    const config = makeDir();
    const upstream = makeUpstream("forked");
    const local = installSkill("forked");
    assert.equal(record(config, local.skillDir, upstream.root, ["--path", upstream.path]).status, 0);
    writeFileSync(join(local.skillDir, "SKILL.md"), "# hand edited\n");

    const forked = dataOf(run(config, ["skill", "verify", "--json"]));
    assert.equal(forked.skills[0].state, "local_fork");
    assert.notEqual(forked.skills[0].local, forked.skills[0].recorded);

    const dead = record(config, installSkill("dead").skillDir, "/nowhere/not-a-repo");
    assert.equal(dead.status, 0, dead.stderr);
    const rows = dataOf(run(config, ["skill", "verify", "--json"])).skills;
    assert.equal(rows.find((row) => row.name === "dead").state, "source_dead");
  });

  it("answers missing after the local dir is gone — and without a dead-origin complaint", () => {
    const config = makeDir();
    const upstream = makeUpstream("gone");
    const local = installSkill("gone");
    assert.equal(record(config, local.skillDir, upstream.root, ["--path", upstream.path]).status, 0);
    rmSyncSafe(local.skillDir);

    const rows = dataOf(run(config, ["skill", "verify", "--json"])).skills;
    assert.equal(rows[0].state, "missing");
    assert.equal(rows[0].local, null);
  });

  it("an unknown name is NOT_FOUND; the human table names the state", () => {
    const config = makeDir();
    const ghost = run(config, ["skill", "verify", "ghost"]);
    assert.notEqual(ghost.status, 0, ghost.stderr);
    assert.match(ghost.stderr, /NOT_FOUND/);

    const upstream = makeUpstream("human");
    const local = installSkill("human");
    assert.equal(record(config, local.skillDir, upstream.root, ["--path", upstream.path]).status, 0);
    const human = run(config, ["skill", "verify"]);
    assert.equal(human.status, 0, human.stderr);
    assert.match(human.stdout, /human/);
    assert.match(human.stdout, /current/);
  });
});

gitDescribe("cli/skill — refresh", () => {
  it("refuses a forked copy before any resolution and leaves the content alone", () => {
    const config = makeDir();
    const upstream = makeUpstream("fork");
    const local = installSkill("fork");
    assert.equal(record(config, local.skillDir, upstream.root, ["--path", upstream.path]).status, 0);
    writeFileSync(join(local.skillDir, "SKILL.md"), "# intentional fork\n");
    writeFileSync(join(local.skillDir, "fork-note.md"), "mine\n");

    const refused = run(config, ["skill", "refresh", "fork"]);
    assert.notEqual(refused.status, 0, refused.stderr);
    assert.match(refused.stderr, /local_drift|differs from the recorded hash/);
    assert.match(refused.stderr, /skill record/, "the adopt path is named");

    // The proof the guard ran first: a valid upstream is resolvable, so an
    // implementation that skipped the guard would have cloned and overwritten.
    assert.equal(readFileSync(join(local.skillDir, "SKILL.md"), "utf8"), "# intentional fork\n");
    assert.equal(existsSync(join(local.skillDir, "fork-note.md")), true);
  });

  it("refuses a dead origin and a missing dir with named reasons", () => {
    const config = makeDir();
    assert.equal(record(config, installSkill("dead2").skillDir, "/nowhere/not-a-repo").status, 0);
    const dead = run(config, ["skill", "refresh", "dead2"]);
    assert.notEqual(dead.status, 0);
    assert.match(dead.stderr, /did not resolve|source/);

    const upstream = makeUpstream("vanished");
    const local = installSkill("vanished");
    assert.equal(record(config, local.skillDir, upstream.root, ["--path", upstream.path]).status, 0);
    rmSyncSafe(local.skillDir);
    const missing = run(config, ["skill", "refresh", "vanished"]);
    assert.notEqual(missing.status, 0);
    assert.match(missing.stderr, /missing_dir|no longer|SKILL\.md/);
  });

  it("swaps the content, keeps the identity, and stamps the ledger", () => {
    const config = makeDir();
    const upstream = makeUpstream("live");
    const local = installSkill("live");
    assert.equal(record(config, local.skillDir, upstream.root, ["--path", upstream.path]).status, 0);
    const before = JSON.parse(readFileSync(join(config, "skills.json"), "utf8")).skills[0];

    // Upstream rewrites the body, adds a file and deletes one — the refresh
    // replaces the tree, so the locally held `reference.md` must not survive.
    writeFileSync(join(upstream.skillDir, "SKILL.md"), "# refreshed\n");
    writeFileSync(join(upstream.skillDir, "new-ref.md"), "added upstream\n");
    rmSync(join(upstream.skillDir, "reference.md"));
    assert.equal(git(upstream.root, ["add", "-A"]).status, 0);
    assert.equal(git(upstream.root, ["commit", "-q", "-m", "refresh me"]).status, 0);

    const result = run(config, ["skill", "refresh", "live"]);
    assert.equal(result.status, 0, result.stderr);
    assert.equal(readFileSync(join(local.skillDir, "SKILL.md"), "utf8"), "# refreshed\n");
    assert.equal(readFileSync(join(local.skillDir, "new-ref.md"), "utf8"), "added upstream\n");
    assert.equal(existsSync(join(local.skillDir, "reference.md")), false, "a refresh replaces the tree");
    assert.equal(existsSync(join(local.skillDir, ".git")), false);

    const after = JSON.parse(readFileSync(join(config, "skills.json"), "utf8")).skills[0];
    assert.equal(after.hash, skillFingerprint(local.skillDir), "the ledger records the delivered hash");
    assert.equal(after.name, before.name);
    assert.equal(after.dir, before.dir);
    assert.deepEqual(after.origin, before.origin, "refresh changes content, never identity");
    assert.notEqual(after.refreshed_at, null);
    assert.equal(after.recorded_at, before.recorded_at);

    const verified = dataOf(run(config, ["skill", "verify", "--json"]));
    assert.equal(verified.skills.find((row) => row.name === "live").state, "current");
  });
});

gitDescribe("cli/skill — forget", () => {
  it("drops the entry; an unknown name is NOT_FOUND", () => {
    const config = makeDir();
    const upstream = makeUpstream("fading");
    assert.equal(record(config, installSkill("fading").skillDir, upstream.root, ["--path", upstream.path]).status, 0);

    const ghost = run(config, ["skill", "forget", "ghost"]);
    assert.notEqual(ghost.status, 0, ghost.stderr);
    assert.match(ghost.stderr, /NOT_FOUND/);

    const result = run(config, ["skill", "forget", "fading"]);
    assert.equal(result.status, 0, result.stderr);
    const listed = dataOf(run(config, ["skill", "list", "--json"]));
    assert.deepEqual(listed.skills, []);
  });
});
