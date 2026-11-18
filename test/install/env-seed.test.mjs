/**
 * `install.sh` seeds one install-root `.env`, never per agent kind and never over an
 * existing file.
 *
 * The file is the only place a fresh install's default board URL lives, so this
 * suite pins the three things that keep it safe: 0600, idempotence (a token may
 * be inside), and the `MEERKAT_TASKPANEL_ENV_FILE` escape hatch used by the test
 * suite and a read-only package root.
 */

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { availableParallelism } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { after, describe, it } from "node:test";

import { loadEnvFile } from "../../src/foundation/env-config.mjs";
import { slaEnvDefaults } from "../../src/foundation/sla-config.mjs";
import { createInstallHarness } from "./helpers/install-harness.mjs";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const { makeTempDir, kindConfigDirFor, runInstall, cleanup } = createInstallHarness({ prefix: "meerkat-taskpanel-env-seed-" });

after(cleanup);

function fakeCli(binDir) {
  const dest = join(binDir, "claude");
  writeFileSync(dest, "#!/usr/bin/env bash\nexit 0\n", "utf8");
  chmodSync(dest, 0o755);
}

function install(home, dataDir, envFile, extra = []) {
  const bin = makeTempDir();
  fakeCli(bin);
  return runInstall(["--target", "claude", "--prefix", home, ...extra], {
    PATH: `${bin}:${process.env.PATH}`,
    TASKD_DATA_DIR: dataDir,
    MEERKAT_TASKPANEL_ENV_FILE: envFile,
  });
}

/** Run one line of shell that sources `_common.sh` (the claim-unassigned idiom). */
function runCommon(snippet, { args = [], env = {} } = {}) {
  return spawnSync(
    "bash",
    ["-c", `. "$1/scripts/install/_common.sh"\n${snippet}`, "_", ROOT, ...args],
    { encoding: "utf8", env: { ...process.env, ...env } },
  );
}

describe("_common.sh: the install-time fleet cap follows the host", () => {
  it("maps the vCPU count to one card session per core, clamped to 2..16", () => {
    const run = runCommon(
      'for n in 1 2 4 8 16 32 64; do printf "%s=%s\\n" "$n" "$(max_concurrency_for_cpus "$n")"; done',
    );
    assert.equal(run.status, 0, run.stderr);
    assert.equal(run.stdout.trim(), "1=2\n2=2\n4=4\n8=8\n16=16\n32=16\n64=16");
  });

  it("declines an unreadable count instead of inventing one", () => {
    const run = runCommon('max_concurrency_for_cpus "" || echo fallback', { args: [] });
    assert.equal(run.status, 0, run.stderr);
    assert.equal(run.stdout.trim(), "fallback");
  });
});

describe("_common.sh: ensure_file_key keeps an existing .env intact", () => {
  it("appends a missing key", () => {
    const file = join(makeTempDir(), ".env");
    writeFileSync(file, "TASKD_URL=http://localhost:9527\n", "utf8");
    const run = runCommon('ensure_file_key "$2" TASKCTL_HUMAN alice', { args: [file] });
    assert.equal(run.status, 0, run.stderr);
    assert.match(readFileSync(file, "utf8"), /^TASKCTL_HUMAN=alice$/m);
  });

  it("keeps an existing key, even an empty one", () => {
    const file = join(makeTempDir(), ".env");
    writeFileSync(file, "TASKCTL_HUMAN=\nTASKD_URL=http://localhost:9527\n", "utf8");
    const run = runCommon('ensure_file_key "$2" TASKCTL_HUMAN alice', { args: [file] });
    assert.equal(run.status, 0, run.stderr);
    const text = readFileSync(file, "utf8");
    assert.equal(text.match(/^TASKCTL_HUMAN=/gm).length, 1);
    assert.doesNotMatch(text, /TASKCTL_HUMAN=alice/);
  });

  it("never creates a missing file", () => {
    const file = join(makeTempDir(), ".env");
    const run = runCommon('ensure_file_key "$2" TASKCTL_HUMAN alice', { args: [file] });
    assert.equal(run.status, 0, run.stderr);
    assert.equal(existsSync(file), false);
  });

  it("reports the write and changes nothing under --dry-run", () => {
    const file = join(makeTempDir(), ".env");
    writeFileSync(file, "TASKD_URL=http://localhost:9527\n", "utf8");
    const run = runCommon('ensure_file_key "$2" TASKCTL_HUMAN alice', {
      args: [file],
      env: { DRY_RUN: "1" },
    });
    assert.equal(run.status, 0, run.stderr);
    assert.match(run.stdout, /would ensure TASKCTL_HUMAN/);
    assert.doesNotMatch(readFileSync(file, "utf8"), /TASKCTL_HUMAN/);
  });
});

describe("install.sh: the install-root .env", () => {
  it("creates it 0600 with the default board URL", () => {
    const home = makeTempDir();
    const dataDir = makeTempDir();
    const envFile = join(dataDir, ".env");
    const run = install(home, dataDir, envFile);
    assert.equal(run.status, 0, run.stderr);
    assert.equal(existsSync(envFile), true);
    assert.equal(statSync(envFile).mode & 0o777, 0o600);
    assert.match(readFileSync(envFile, "utf8"), /^TASKD_URL=http:\/\/localhost:9527$/m);
  });

  it("seeds the fleet cap from this host's vCPU count into the per-kind config", () => {
    const home = makeTempDir();
    const dataDir = makeTempDir();
    const envFile = join(dataDir, ".env");
    assert.equal(install(home, dataDir, envFile).status, 0);
    const expected = Math.max(2, Math.min(16, availableParallelism()));
    assert.match(
      readFileSync(join(kindConfigDirFor(home), ".env.claude"), "utf8"),
      new RegExp(`^MEERKAT_TASKPANEL_MAX_CONCURRENCY=${expected}$`, "m"),
    );
    // The board `.env` must not carry it: its loader refuses loop keys.
    assert.doesNotMatch(readFileSync(envFile, "utf8"), /MEERKAT_TASKPANEL_MAX_CONCURRENCY/);
  });

  it("keeps an existing file, even with --force", () => {
    const home = makeTempDir();
    const dataDir = makeTempDir();
    const envFile = join(dataDir, ".env");
    writeFileSync(envFile, "TASKD_URL=http://board.example:9600\n", "utf8");
    const run = install(home, dataDir, envFile, ["--force"]);
    assert.equal(run.status, 0, run.stderr);
    const text = readFileSync(envFile, "utf8");
    assert.match(text, /^TASKD_URL=http:\/\/board\.example:9600$/m, "the operator's value survives");
    assert.doesNotMatch(text, /^TASKD_URL=http:\/\/localhost:9527$/m);
    assert.doesNotMatch(text, /MEERKAT_TASKPANEL_MAX_CONCURRENCY/, "an existing file is never seeded");
  });

  it("--dry-run prints the path and writes nothing", () => {
    const home = makeTempDir();
    const dataDir = makeTempDir();
    const envFile = join(dataDir, ".env");
    const run = install(home, dataDir, envFile, ["--dry-run"]);
    assert.equal(run.status, 0, run.stderr);
    assert.equal(existsSync(envFile), false);
    assert.match(run.stdout, /would create .*\.env/);
  });

  it("the generated template parses with the client loader", () => {
    const home = makeTempDir();
    const dataDir = makeTempDir();
    const envFile = join(dataDir, ".env");
    assert.equal(install(home, dataDir, envFile).status, 0);
    const config = loadEnvFile({ flag: envFile, env: {} });
    assert.equal(config.present, true);
    assert.equal(config.vars.get("TASKD_URL"), "http://localhost:9527");
  });

  it("lists every SLA key with its default, commented out and inert", () => {
    const home = makeTempDir();
    const dataDir = makeTempDir();
    const envFile = join(dataDir, ".env");
    assert.equal(install(home, dataDir, envFile).status, 0);
    const text = readFileSync(envFile, "utf8");
    const defaults = slaEnvDefaults();
    for (const [key, value] of Object.entries(defaults)) {
      assert.match(text, new RegExp(`^# ${key}=${value}$`, "m"), key);
    }
    // Commented means the loader sees none of them: the code defaults apply.
    const config = loadEnvFile({ flag: envFile, env: {} });
    assert.equal([...config.vars.keys()].some((key) => key.startsWith("TASKD_SLA_")), false);
  });

  it("does not write the checkout when the override names another path", () => {
    const rootEnv = join(ROOT, ".env");
    const hadRootEnv = existsSync(rootEnv);
    const home = makeTempDir();
    const dataDir = makeTempDir();
    const envFile = join(dataDir, ".env");
    assert.equal(install(home, dataDir, envFile).status, 0);
    assert.equal(existsSync(envFile), true);
    if (!hadRootEnv) assert.equal(existsSync(rootEnv), false, "the default path was not touched");
  });
});
