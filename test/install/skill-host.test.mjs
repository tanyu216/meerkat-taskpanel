/**
 * Personal-assistant skill hosts: `--target openclaw|workbuddy|doubao-gui`.
 *
 * A skill host gets exactly two skill directories — the board contract (`meerkat-cli`) and the
 * human console (`meerkat-chat`) — copied byte-for-byte into its own native skills
 * directory. It is not a loop kind: no team skills, no taskctl shim, no per-kind config, and
 * no daemon unit of any kind. The daemon assertion is the point of the fake-service-manager
 * PATH below: a marker file that stays absent is proof no `launchctl` / `systemctl` /
 * `crontab` ran.
 *
 * The Doubao GUI stores local-mode skills under
 * `<home>/Library/Application Support/Doubao/<profile>/.doubao/agent_mode/workspace/
 * .user_skills/`. Its active profile comes from `Local State`'s `profile.last_used`, falls
 * back to the most recently modified `.user_skills/`, and can be named with `--profile`.
 */

import assert from "node:assert/strict";
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { prependPath, writeFakeCli } from "../helpers/cross-platform.mjs";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import test, { after, describe, it } from "node:test";

import { createInstallHarness } from "./helpers/install-harness.mjs";
import { doubaoCandidateDirs, resolveDoubaoProfile } from "../../scripts/install/lib/doubao-profile.mjs";

const { makeTempDir, kindConfigDirFor, runInstall, cleanup } = createInstallHarness({
  prefix: "meerkat-taskpanel-skill-host-",
});

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const SKILLS = join(ROOT, "skills");

after(cleanup);

/** The two simple surfaces: skills at `<home>/<dir>/skills/`. */
const SIMPLE = {
  openclaw: join(".openclaw", "skills"),
  workbuddy: join(".workbuddy", "skills"),
};

const HOSTED = ["meerkat-cli", "meerkat-chat"];

const doubaoBase = (home) => join(home, "Library", "Application Support", "Doubao");
const doubaoWorkspace = (home, profile = "Default") =>
  join(doubaoBase(home), profile, ".doubao", "agent_mode", "workspace");
const doubaoUserSkills = (home, profile = "Default") => join(doubaoWorkspace(home, profile), ".user_skills");

/**
 * Build a fake Doubao client tree. Each profile gets a local-agent workspace; `last_used`
 * is written to `Local State` unless explicitly null.
 */
function makeDoubaoHome(home, { lastUsed = "Default", profiles = ["Default"] } = {}) {
  for (const profile of profiles) {
    mkdirSync(doubaoUserSkills(home, profile), { recursive: true });
    mkdirSync(join(doubaoWorkspace(home, profile), ".skills"), { recursive: true });
  }
  if (lastUsed !== null) {
    mkdirSync(doubaoBase(home), { recursive: true });
    writeFileSync(join(doubaoBase(home), "Local State"), JSON.stringify({ profile: { last_used: lastUsed } }));
  }
}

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
  for (const tool of ["launchctl", "systemctl", "crontab", "schtasks"]) {
    writeFakeCli(
      bin,
      tool,
      `import { appendFileSync } from "node:fs";\nappendFileSync(${JSON.stringify(marker)}, ${JSON.stringify(tool)} + " " + process.argv.slice(2).join(" ") + "\\n", "utf8");`,
    );
  }
  return { marker, env: { PATH: prependPath(bin) } };
}

describe("install.sh: personal-assistant skill hosts", () => {
  for (const [surface, agentDir] of Object.entries(SIMPLE)) {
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
      for (const absent of [".claude", ".codex", ".agents"]) {
        assert.equal(existsSync(join(home, absent)), false, `${absent} must not be installed`);
      }
      assert.equal(existsSync(join(home, agentDir.split("/")[0], "bin")), false, "no taskctl shim");
      assert.deepEqual(readdirSync(kindConfigDirFor(home)), [], "a skill host writes no per-kind config");
    });
  }

  it("--target doubao-gui writes into the active profile's .user_skills, byte-identical", () => {
    const home = makeTempDir();
    makeDoubaoHome(home, { lastUsed: "Default", profiles: ["Default", "Work"] });
    const { marker, env } = fakeServiceManagers(home);
    const run = runInstall(["--target", "doubao-gui", "--prefix", home], env);

    assert.equal(run.status, 0, run.stderr);
    const dest = doubaoUserSkills(home, "Default");
    assert.deepEqual(readdirSync(dest).sort(), [...HOSTED].sort());
    for (const skill of HOSTED) assertTreeEqual(join(dest, skill), join(SKILLS, skill));
    assert.deepEqual(readdirSync(doubaoUserSkills(home, "Work")), [], "another profile must not be written");
    assert.deepEqual(readdirSync(join(doubaoWorkspace(home, "Default"), ".skills")), [], "the system skills dir is untouched");
    assert.equal(existsSync(marker), false, "doubao-gui must not call launchctl/systemctl/crontab");
    assert.equal(existsSync(join(home, ".meerkat-taskpanel")), false, "no runtime tree and no daemon unit");
    assert.deepEqual(readdirSync(kindConfigDirFor(home)), [], "a skill host writes no per-kind config");
  });

  it("doubao-gui picks the profile Local State records as last used", () => {
    const home = makeTempDir();
    makeDoubaoHome(home, { lastUsed: "Work", profiles: ["Default", "Work"] });
    const run = runInstall(["--target", "doubao-gui", "--prefix", home]);

    assert.equal(run.status, 0, run.stderr);
    assert.deepEqual(readdirSync(doubaoUserSkills(home, "Work")).sort(), [...HOSTED].sort());
    assert.deepEqual(readdirSync(doubaoUserSkills(home, "Default")), []);
  });

  it("doubao-gui falls back to the newest .user_skills when Local State names nothing", () => {
    const home = makeTempDir();
    makeDoubaoHome(home, { lastUsed: null, profiles: ["Older", "Newer"] });
    const old = new Date("2026-01-01T00:00:00Z");
    utimesSync(doubaoUserSkills(home, "Older"), old, old);
    const run = runInstall(["--target", "doubao-gui", "--prefix", home]);

    assert.equal(run.status, 0, run.stderr);
    assert.deepEqual(readdirSync(doubaoUserSkills(home, "Newer")).sort(), [...HOSTED].sort());
    assert.deepEqual(readdirSync(doubaoUserSkills(home, "Older")), []);
  });

  it("--profile overrides Local State and writes only that profile", () => {
    const home = makeTempDir();
    makeDoubaoHome(home, { lastUsed: "Default", profiles: ["Default", "Work"] });
    const run = runInstall(["--target", "doubao-gui", "--prefix", home, "--profile", "Work"]);

    assert.equal(run.status, 0, run.stderr);
    assert.deepEqual(readdirSync(doubaoUserSkills(home, "Work")).sort(), [...HOSTED].sort());
    assert.deepEqual(readdirSync(doubaoUserSkills(home, "Default")), []);
  });

  it("refuses an unknown --profile instead of creating it", () => {
    const home = makeTempDir();
    makeDoubaoHome(home, { profiles: ["Default"] });
    const run = runInstall(["--target", "doubao-gui", "--prefix", home, "--profile", "Nope"]);

    assert.equal(run.status, 1, run.stdout);
    assert.match(run.stderr, /no Doubao profile 'Nope'/);
    assert.equal(existsSync(join(doubaoBase(home), "Nope")), false, "the unknown profile must not be created");
    assert.deepEqual(readdirSync(doubaoUserSkills(home, "Default")), []);
  });

  it("reports the missing client and the bundle fallback, writing nothing", () => {
    const home = makeTempDir();
    const run = runInstall(["--target", "doubao-gui", "--prefix", home]);

    assert.equal(run.status, 1, run.stdout);
    assert.match(run.stderr, /Doubao client not found/);
    assert.match(run.stderr, /skill-bundle\.mjs --out/, "the failure names the import-bundle command");
    assert.equal(existsSync(join(home, "Library")), false, "nothing is created when the client is absent");
  });

  it("does not touch .skills/ or an existing .user_skills/ entry", () => {
    const home = makeTempDir();
    makeDoubaoHome(home, { profiles: ["Default"] });
    const systemSkill = join(doubaoWorkspace(home), ".skills", "media-to-ima-note", "SKILL.md");
    mkdirSync(dirname(systemSkill), { recursive: true });
    writeFileSync(systemSkill, "system\n");
    const existing = join(doubaoUserSkills(home), "my-own-skill", "SKILL.md");
    mkdirSync(dirname(existing), { recursive: true });
    writeFileSync(existing, "mine\n");

    assert.equal(runInstall(["--target", "doubao-gui", "--prefix", home]).status, 0);
    assert.equal(readFileSync(systemSkill, "utf8"), "system\n");
    assert.equal(readFileSync(existing, "utf8"), "mine\n");
    assert.deepEqual(
      readdirSync(doubaoUserSkills(home)).sort(),
      ["meerkat-cli", "meerkat-chat", "my-own-skill"].sort(),
    );
  });

  it("accepts a comma-separated list of skill hosts", () => {
    const home = makeTempDir();
    const run = runInstall(["--target", "openclaw,workbuddy", "--prefix", home]);

    assert.equal(run.status, 0, run.stderr);
    assert.deepEqual(readdirSync(join(home, SIMPLE.openclaw)).sort(), [...HOSTED].sort());
    assert.deepEqual(readdirSync(join(home, SIMPLE.workbuddy)).sort(), [...HOSTED].sort());
    assert.equal(existsSync(doubaoBase(home)), false, "an unnamed surface must not be installed");
  });

  it("is idempotent: a re-run exits 0 and leaves the copy unchanged", () => {
    const home = makeTempDir();
    const args = ["--target", "doubao-gui", "--prefix", home];
    makeDoubaoHome(home);
    assert.equal(runInstall(args).status, 0);

    const skillFile = join(doubaoUserSkills(home), "meerkat-cli", "SKILL.md");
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

    const skillFile = join(home, SIMPLE.openclaw, "meerkat-cli", "SKILL.md");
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
    const run = runInstall(["--target", "workbuddy", "--prefix", home, "--dry-run"]);

    assert.equal(run.status, 0, run.stderr);
    const dest = join(home, SIMPLE.workbuddy, "meerkat-cli");
    assert.ok(
      run.stdout.split("\n").some((line) => line.startsWith("would copy") && line.endsWith(dest)),
      "the dry run must name the destination it would copy to",
    );
    assert.equal(existsSync(join(home, ".workbuddy")), false, "a dry run must not create the surface directory");
  });

  it("doubao-gui --dry-run resolves the profile and writes nothing", () => {
    const home = makeTempDir();
    makeDoubaoHome(home);
    const run = runInstall(["--target", "doubao-gui", "--prefix", home, "--dry-run"]);

    assert.equal(run.status, 0, run.stderr);
    const dest = join(doubaoUserSkills(home), "meerkat-cli");
    assert.ok(
      run.stdout.split("\n").some((line) => line.startsWith("would copy") && line.endsWith(dest)),
      "the dry run must name the profile destination",
    );
    assert.deepEqual(readdirSync(doubaoUserSkills(home)), [], "a dry run must not write the profile");
  });

  it("combines with an agent kind without changing its install", () => {
    const home = makeTempDir();
    const run = runInstall(["--target", "claude,openclaw", "--prefix", home]);

    assert.equal(run.status, 0, run.stderr);
    assert.ok(existsSync(join(home, ".claude", "skills", "meerkat-cli", "SKILL.md")), "the agent kind still installs");
    assert.deepEqual(readdirSync(join(home, SIMPLE.openclaw)).sort(), [...HOSTED].sort());
    for (const skill of HOSTED) assertTreeEqual(join(home, SIMPLE.openclaw, skill), join(SKILLS, skill));
  });

  it("rejects an unknown surface with a usage error listing the accepted targets", () => {
    const run = runInstall(["--target", "openclaw2", "--dry-run"]);
    assert.equal(run.status, 2);
    assert.match(run.stderr, /invalid --target: openclaw2/);
    assert.match(run.stderr, /openclaw\|workbuddy\|doubao-gui/);
  });

  it("rejects --profile without --target doubao-gui", () => {
    const run = runInstall(["--target", "openclaw", "--profile", "Default", "--dry-run"]);
    assert.equal(run.status, 2);
    assert.match(run.stderr, /--profile only applies to --target doubao-gui/);
  });

  it("removes nothing when uninstalled by hand, and a later install restores it", () => {
    // No uninstall command is promised for v1; the documented removal is `rm -rf` of the two
    // directories, and a re-install must recreate exactly them.
    const home = makeTempDir();
    assert.equal(runInstall(["--target", "workbuddy", "--prefix", home]).status, 0);
    rmSync(join(home, SIMPLE.workbuddy, "meerkat-cli"), { recursive: true, force: true });
    rmSync(join(home, SIMPLE.workbuddy, "meerkat-chat"), { recursive: true, force: true });

    const run = runInstall(["--target", "workbuddy", "--prefix", home]);
    assert.equal(run.status, 0, run.stderr);
    assert.deepEqual(readdirSync(join(home, SIMPLE.workbuddy)).sort(), [...HOSTED].sort());
  });
});

describe("doubao-profile: cross-platform roots (macOS / Windows / Linux)", () => {
  it("lists platform-specific candidate roots and isolates sandboxed --prefix homes", () => {
    assert.deepEqual(doubaoCandidateDirs({ home: "/Users/alice", platform: "darwin" }), [
      join("/Users/alice", "Library", "Application Support", "Doubao"),
    ]);

    assert.deepEqual(
      doubaoCandidateDirs({
        home: "/Users/alice",
        defaultHome: "/Users/alice",
        platform: "win32",
        env: { APPDATA: "/custom/roaming", LOCALAPPDATA: "/custom/local" },
      }),
      [
        join("/custom/roaming", "Doubao"),
        join("/Users/alice", "AppData", "Roaming", "Doubao"),
        join("/custom/local", "Doubao"),
        join("/Users/alice", "AppData", "Local", "Doubao"),
      ],
    );

    // When `--prefix` points at a sandbox home different from the real OS home,
    // ambient APPDATA / LOCALAPPDATA / XDG_CONFIG_HOME must NOT leak into the sandbox.
    assert.deepEqual(
      doubaoCandidateDirs({
        home: "/tmp/sandbox",
        defaultHome: "/Users/alice",
        platform: "win32",
        env: { APPDATA: "/real/roaming", LOCALAPPDATA: "/real/local" },
      }),
      [
        join("/tmp/sandbox", "AppData", "Roaming", "Doubao"),
        join("/tmp/sandbox", "AppData", "Local", "Doubao"),
      ],
    );

    assert.deepEqual(
      doubaoCandidateDirs({
        home: "/home/alice",
        defaultHome: "/home/alice",
        platform: "linux",
        env: { XDG_CONFIG_HOME: "/home/alice/.xdg" },
      }),
      [
        join("/home/alice/.xdg", "Doubao"),
        join("/home/alice/.xdg", "doubao"),
        join("/home/alice", ".config", "Doubao"),
        join("/home/alice", ".config", "doubao"),
      ],
    );
  });

  it("resolves a Doubao profile under Windows AppData/Roaming and AppData/Local", () => {
    const home = makeTempDir();
    const roamingRoot = join(home, "AppData", "Roaming", "Doubao");
    const roamingWorkspace = join(roamingRoot, "Default", ".doubao", "agent_mode", "workspace");
    mkdirSync(join(roamingWorkspace, ".user_skills"), { recursive: true });
    writeFileSync(join(roamingRoot, "Local State"), JSON.stringify({ profile: { last_used: "Default" } }));

    const resolvedRoaming = resolveDoubaoProfile({ home, platform: "win32", env: {} });
    assert.equal(resolvedRoaming.profile, "Default");
    assert.equal(resolvedRoaming.workspace, roamingWorkspace);

    const localHome = makeTempDir();
    const localRoot = join(localHome, "AppData", "Local", "Doubao");
    const localWorkspace = join(localRoot, "Profile 1", ".doubao", "agent_mode", "workspace");
    mkdirSync(join(localWorkspace, ".user_skills"), { recursive: true });

    const resolvedLocal = resolveDoubaoProfile({ home: localHome, platform: "win32", env: {} });
    assert.equal(resolvedLocal.profile, "Profile 1");
    assert.equal(resolvedLocal.workspace, localWorkspace);
  });

  it("resolves a Doubao profile under Linux XDG_CONFIG_HOME and ~/.config", () => {
    const home = makeTempDir();
    const linuxRoot = join(home, ".config", "Doubao");
    const linuxWorkspace = join(linuxRoot, "Default", ".doubao", "agent_mode", "workspace");
    mkdirSync(join(linuxWorkspace, ".user_skills"), { recursive: true });
    writeFileSync(join(linuxRoot, "Local State"), JSON.stringify({ profile: { last_used: "Default" } }));

    const resolved = resolveDoubaoProfile({ home, platform: "linux", env: {} });
    assert.equal(resolved.profile, "Default");
    assert.equal(resolved.workspace, linuxWorkspace);

    const xdgBase = makeTempDir();
    const xdgRoot = join(xdgBase, "Doubao");
    const xdgWorkspace = join(xdgRoot, "Profile 2", ".doubao", "agent_mode", "workspace");
    mkdirSync(join(xdgWorkspace, ".user_skills"), { recursive: true });

    const resolvedXdg = resolveDoubaoProfile({
      home,
      defaultHome: home,
      platform: "linux",
      env: { XDG_CONFIG_HOME: xdgBase },
    });
    assert.equal(resolvedXdg.profile, "Profile 2");
    assert.equal(resolvedXdg.workspace, xdgWorkspace);
  });
});
