/**
 * Personal-assistant skill hosts: `--target openclaw|workbuddy|doubao-cli`.
 *
 * A skill host gets exactly two skill directories — the board contract (`meerkat`) and the
 * human console (`meerkat-chat`) — copied byte-for-byte into its own native skills directory.
 * It is not a loop kind: no team skills, no taskctl shim, no per-kind config, and no daemon
 * unit of any kind. The daemon assertion is the point of the fake-service-manager PATH below:
 * a marker file that stays absent is proof no `launchctl` / `systemctl` / `crontab` ran.
 */

import assert from "node:assert/strict";
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync, chmodSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import test, { after, describe, it } from "node:test";

import { createInstallHarness } from "./helpers/install-harness.mjs";

const { makeTempDir, kindConfigDirFor, runInstall, cleanup } = createInstallHarness({
  prefix: "meerkat-taskpanel-skill-host-",
});

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const SKILLS = join(ROOT, "skills");

after(cleanup);

/** surface → its native skills directory, relative to the install root. */
const SURFACES = {
  openclaw: join(".openclaw", "skills"),
  workbuddy: join(".workbuddy", "skills"),
  "doubao-cli": join("Doubao", "skills"),
};

const HOSTED = ["meerkat", "meerkat-chat"];

/** Every regular file under <dir>, keyed by its path relative to <dir>. */
function filesUnder(dir, base = dir, found = new Map()) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) filesUnder(path, base, found);
    else if (entry.isFile()) found.set(relative(base, path), readFileSync(path));
  }
  return found;
}

/** The installed tree equals the source tree, name for name and byte for byte. */
function assertTreeEqual(installed, source) {
  const actual = filesUnder(installed);
  const expected = filesUnder(source);
  assert.deepEqual([...actual.keys()].sort(), [...expected.keys()].sort(), "file names must match the source");
  for (const [name, bytes] of actual) {
    assert.ok(bytes.equals(expected.get(name)), `${name} must be byte-identical to the source`);
  }
}

/**
 * A PATH whose service managers record every call into a marker file. The real `node`
 * directory stays on PATH, so the installer's own Node checks still run.
 */
function fakeServiceManagers(home) {
  const bin = join(home, "fake-bin");
  const marker = join(home, "service-manager-called");
  mkdirSync(bin, { recursive: true });
  for (const tool of ["launchctl", "systemctl", "crontab"]) {
    const file = join(bin, tool);
    writeFileSync(file, `#!/bin/sh\nprintf '%s %s\\n' "${tool}" "$*" >> "${marker}"\n`);
    chmodSync(file, 0o755);
  }
  return { marker, env: { PATH: `${bin}:${process.env.PATH}` } };
}

describe("install.sh: personal-assistant skill hosts", () => {
  for (const [surface, agentDir] of Object.entries(SURFACES)) {
    it(`--target ${surface} installs exactly meerkat and meerkat-chat, byte-identical`, () => {
      const home = makeTempDir();
      const { marker, env } = fakeServiceManagers(home);
      const run = runInstall(["--target", surface, "--prefix", home], env);

      assert.equal(run.status, 0, run.stderr);
      const dest = join(home, agentDir);
      assert.deepEqual(readdirSync(dest).sort(), [...HOSTED].sort(), `only the two hosted skills belong in ${dest}`);
      for (const skill of HOSTED) assertTreeEqual(join(dest, skill), join(SKILLS, skill));
      assert.equal(existsSync(marker), false, "a skill-host install must not call launchctl/systemctl/crontab");
      assert.equal(existsSync(join(home, ".meerkat-taskpanel")), false, "no runtime tree and no daemon unit");
      // No loop-kind artifacts: those are the four bundle/team skills plus the shim.
      for (const absent of [".claude", ".codex", ".agents"]) {
        assert.equal(existsSync(join(home, absent)), false, `${absent} must not be installed`);
      }
      assert.equal(existsSync(join(home, agentDir.split("/")[0], "bin")), false, "no taskctl shim");
      // No per-kind config: nothing was written where kindOrder / the claim policy live.
      assert.deepEqual(readdirSync(kindConfigDirFor(home)), [], "a skill host writes no per-kind config");
    });
  }

  it("accepts a comma-separated list of skill hosts", () => {
    const home = makeTempDir();
    const run = runInstall(["--target", "openclaw,workbuddy", "--prefix", home]);

    assert.equal(run.status, 0, run.stderr);
    assert.deepEqual(readdirSync(join(home, SURFACES.openclaw)).sort(), [...HOSTED].sort());
    assert.deepEqual(readdirSync(join(home, SURFACES.workbuddy)).sort(), [...HOSTED].sort());
    assert.equal(existsSync(join(home, SURFACES["doubao-cli"])), false, "an unnamed surface must not be installed");
  });

  it("is idempotent: a re-run exits 0 and leaves the copy unchanged", () => {
    const home = makeTempDir();
    const args = ["--target", "openclaw", "--prefix", home];
    assert.equal(runInstall(args).status, 0);

    const skillFile = join(home, SURFACES.openclaw, "meerkat", "SKILL.md");
    const before = readFileSync(skillFile);
    const again = runInstall(args);

    assert.equal(again.status, 0, again.stderr);
    assert.match(again.stdout, /already installed/);
    assert.ok(readFileSync(skillFile).equals(before), "the re-run must not rewrite the installed skill");
  });

  it("--force is the only way to refresh a locally edited copy", () => {
    const home = makeTempDir();
    const args = ["--target", "openclaw", "--prefix", home];
    assert.equal(runInstall(args).status, 0);

    const skillFile = join(home, SURFACES.openclaw, "meerkat", "SKILL.md");
    const source = readFileSync(skillFile);
    writeFileSync(skillFile, "local edit\n", "utf8");

    assert.equal(runInstall(args).status, 0);
    assert.equal(readFileSync(skillFile, "utf8"), "local edit\n", "without --force the local edit survives");

    const forced = runInstall([...args, "--force"]);
    assert.equal(forced.status, 0, forced.stderr);
    assert.ok(readFileSync(skillFile).equals(source), "--force restores the source bytes");
  });

  it("--dry-run prints the destination and writes nothing", () => {
    const home = makeTempDir();
    const run = runInstall(["--target", "doubao-cli", "--prefix", home, "--dry-run"]);

    assert.equal(run.status, 0, run.stderr);
    const dest = join(home, SURFACES["doubao-cli"], "meerkat");
    assert.ok(
      run.stdout.split("\n").some((line) => line.startsWith("would copy") && line.endsWith(dest)),
      "the dry run must name the destination it would copy to",
    );
    assert.equal(existsSync(join(home, "Doubao")), false, "a dry run must not create the surface directory");
  });

  it("combines with an agent kind without changing its install", () => {
    const home = makeTempDir();
    const run = runInstall(["--target", "claude,openclaw", "--prefix", home]);

    assert.equal(run.status, 0, run.stderr);
    assert.ok(existsSync(join(home, ".claude", "skills", "meerkat", "SKILL.md")), "the agent kind still installs");
    assert.deepEqual(readdirSync(join(home, SURFACES.openclaw)).sort(), [...HOSTED].sort());
    for (const skill of HOSTED) assertTreeEqual(join(home, SURFACES.openclaw, skill), join(SKILLS, skill));
  });

  it("rejects an unknown surface with a usage error listing the accepted targets", () => {
    const run = runInstall(["--target", "openclaw2", "--dry-run"]);
    assert.equal(run.status, 2);
    assert.match(run.stderr, /invalid --target: openclaw2/);
    assert.match(run.stderr, /openclaw\|workbuddy\|doubao-cli/);
  });

  it("removes nothing when uninstalled by hand, and a later install restores it", () => {
    // No uninstall command is promised for v1; the documented removal is `rm -rf` of the two
    // directories, and a re-install must recreate exactly them.
    const home = makeTempDir();
    assert.equal(runInstall(["--target", "workbuddy", "--prefix", home]).status, 0);
    rmSync(join(home, SURFACES.workbuddy, "meerkat"), { recursive: true, force: true });
    rmSync(join(home, SURFACES.workbuddy, "meerkat-chat"), { recursive: true, force: true });

    const run = runInstall(["--target", "workbuddy", "--prefix", home]);
    assert.equal(run.status, 0, run.stderr);
    assert.deepEqual(readdirSync(join(home, SURFACES.workbuddy)).sort(), [...HOSTED].sort());
  });
});
