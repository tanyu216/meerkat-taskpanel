/**
 * The skill origin resolver — the git half, against a **local fixture repo**,
 * so the tests are offline and deterministic: resolution is a `git clone` the
 * host can answer without a network, and a bad url refuses without one.
 *
 * The pure guard that runs before resolution is `skill-origin.test.mjs`.
 *
 * Run with: node --test
 */

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { cp, mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, it } from "node:test";

import { skillFingerprint } from "../../src/foundation/roles.mjs";
import { rmSyncWithRetry } from "../../src/foundation/fs-atomic.mjs";
import {
  resolveGitOrigin,
  resolveSkillOrigin,
} from "../../src/foundation/skill-origin-resolve.mjs";

const tempDirs = [];
after(async () => {
  for (const dir of tempDirs) rmSyncWithRetry(dir);
});

async function makeTempDir(prefix = "meerkat-skill-origin-resolve-") {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

/** A local upstream: a git repo holding one skill under `skills/some-skill`. */
async function makeUpstream(body = "# some-skill\n") {
  const root = await makeTempDir();
  const git = (args) =>
    spawnSync(
      "git",
      ["-c", "core.autocrlf=false", "-c", "user.email=test@example.com", "-c", "user.name=test", ...args],
      {
        cwd: root,
        encoding: "utf8",
      },
    );
  await mkdir(join(root, "skills", "some-skill"), { recursive: true });
  await writeFile(join(root, "skills", "some-skill", "SKILL.md"), body);
  await writeFile(join(root, "skills", "some-skill", "reference.md"), "details\n");
  assert.equal(git(["init", "-q"]).status, 0);
  assert.equal(git(["add", "."]).status, 0);
  assert.equal(git(["commit", "-q", "-m", "upstream"]).status, 0);
  assert.equal(git(["branch", "-q", "next"]).status, 0, "a second branch for --ref");
  return root;
}

const origin = (url, overrides = {}) => ({
  type: "git",
  url,
  path: "skills/some-skill",
  ref: null,
  ...overrides,
});

const hasGit = spawnSync("git", ["--version"], { encoding: "utf8" }).status === 0;
const gitDescribe = hasGit ? describe : describe.skip;

gitDescribe("skill-origin-resolve — git", () => {
  it("resolves a local upstream to the subtree's fingerprint", async () => {
    const upstream = await makeUpstream();
    const work = await makeTempDir();
    const resolved = resolveGitOrigin(origin(upstream), { tempRoot: work });
    assert.equal(resolved.ok, true, resolved.reason);
    assert.equal(resolved.hash, skillFingerprint(join(upstream, "skills", "some-skill")));
    assert.equal(existsSync(join(resolved.dir, "SKILL.md")), true);
    rmSyncWithRetry(resolved.root);
  });

  it("a changed upstream hashes differently — drift is visible", async () => {
    const upstream = await makeUpstream();
    const work = await makeTempDir();
    const before = resolveGitOrigin(origin(upstream), { tempRoot: work });
    await writeFile(join(upstream, "skills", "some-skill", "SKILL.md"), "# changed\n");
    // The clone resolves commits, so the drift must be committed to be visible.
    const git = (args) => spawnSync("git", ["-c", "core.autocrlf=false", "-c", "user.email=test@example.com", "-c", "user.name=test", ...args], { cwd: upstream, encoding: "utf8" });
    assert.equal(git(["commit", "-q", "-am", "drift"]).status, 0);
    const after = resolveGitOrigin(origin(upstream), { tempRoot: work });
    assert.equal(before.ok, true);
    assert.equal(after.ok, true);
    assert.notEqual(before.hash, after.hash);
  });

  it("--ref resolves the named branch's content", async () => {
    const upstream = await makeUpstream();
    const git = (args) => spawnSync("git", ["-c", "core.autocrlf=false", "-c", "user.email=test@example.com", "-c", "user.name=test", ...args], { cwd: upstream, encoding: "utf8" });
    assert.equal(git(["checkout", "-q", "next"]).status, 0);
    await writeFile(join(upstream, "skills", "some-skill", "SKILL.md"), "# on next\n");
    assert.equal(git(["commit", "-q", "-am", "next work"]).status, 0);
    assert.equal(git(["checkout", "-q", "master", "-q"]).status === 0 || git(["checkout", "-q", "main"]).status === 0, true);

    const work = await makeTempDir();
    const resolved = resolveGitOrigin(origin(upstream, { ref: "next" }), { tempRoot: work });
    assert.equal(resolved.ok, true, resolved.reason);
    assert.equal(await readFile(join(resolved.dir, "SKILL.md"), "utf8"), "# on next\n");
    rmSyncWithRetry(resolved.root);
  });

  it("an unresolvable url refuses — source dead, no content anywhere", async () => {
    const work = await makeTempDir();
    const resolved = resolveGitOrigin(origin("/nowhere/that/is/not/a/repo"), { tempRoot: work });
    assert.equal(resolved.ok, false);
    assert.match(resolved.reason, /nowhere|not a git repository|does not exist|failed/i);
  });

  it("a missing subtree path refuses with a named reason", async () => {
    const upstream = await makeUpstream();
    const work = await makeTempDir();
    const resolved = resolveGitOrigin(origin(upstream, { path: "skills/vanished" }), { tempRoot: work });
    assert.equal(resolved.ok, false);
    assert.match(resolved.reason, /path|exist/i);
  });

  it("an unknown origin type refuses at the dispatcher", () => {
    const resolved = resolveSkillOrigin({ type: "ftp", url: "ftp://x" });
    assert.equal(resolved.ok, false);
    assert.match(resolved.reason, /type/i);
  });

  it("the resolved tree copies into a target and preserves identity", async () => {
    const upstream = await makeUpstream("# copied\n");
    const work = await makeTempDir();
    const target = join(work, "installed", "some-skill");
    await mkdir(target, { recursive: true });
    await writeFile(join(target, "SKILL.md"), "# old local\n");

    const resolved = resolveGitOrigin(origin(upstream), { tempRoot: work });
    assert.equal(resolved.ok, true);
    await cp(resolved.dir, target, { recursive: true });
    assert.equal(await readFile(join(target, "SKILL.md"), "utf8"), "# copied\n");
    assert.equal(await readFile(join(target, "reference.md"), "utf8"), "details\n");
    assert.equal(existsSync(join(target, ".git")), false, "the resolver's clone metadata does not ride along");
    rmSyncWithRetry(resolved.root);
    assert.equal(existsSync(resolved.root), false);
    assert.equal((await stat(target)).isDirectory(), true, "the skill dir survives the cleanup");
  });
});
