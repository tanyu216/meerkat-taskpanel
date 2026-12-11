/**
 * `requireNode` boundary and `install.sh` thin-wrapper runtime check.
 *
 * The Node version check lives in `scripts/install/lib/orchestrator.mjs` so
 * `npx meerkat-taskpanel` and `bash install.sh` enforce the exact same floor
 * (Node >= 22, INT64-bounded validation, whitespace trimming, custom floor, and
 * `--skip-node-check` bypass). `install.sh` additionally fails loudly with
 * exit 2 when `node` is missing from `PATH`.
 */

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { after, describe, it } from "node:test";

import { requireNode, runInstaller } from "../../scripts/install/lib/orchestrator.mjs";
import { skipOnWindows, splitPathEnv } from "../helpers/cross-platform.mjs";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const INSTALL = join(ROOT, "install.sh");
const CLI = join(ROOT, "scripts", "install", "cli.mjs");

const tempDirs = [];
function makeTempDir(prefix) {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}
after(() => {
  for (const dir of tempDirs) rmSync(dir, { recursive: true, force: true });
});

function realTool(name) {
  for (const dir of splitPathEnv(process.env.PATH)) {
    const candidate = join(dir, name);
    if (existsSync(candidate)) return candidate;
  }
  throw new Error(`cannot find ${name} on PATH`);
}

function makeNoNodeBin(realBash, realDirname) {
  const dir = makeTempDir("meerkat-taskpanel-nonode-");
  symlinkSync(realBash, join(dir, "bash"));
  symlinkSync(realDirname, join(dir, "dirname"));
  return dir;
}

function checkNode(nodeVersion, { env = {}, skipCheck = false } = {}) {
  const errors = [];
  const res = requireNode({
    env,
    skipCheck,
    nodeVersion,
    err: (line) => errors.push(line),
  });
  return { ...res, stderr: errors.join("\n") };
}

describe("requireNode — pure Node runtime floor validation", () => {
  it("refuses a missing node version", () => {
    const res = checkNode(null);
    assert.equal(res.ok, false);
    assert.match(res.stderr, /no 'node' on PATH/);
  });

  it("refuses a node below the floor (v20.0.0 and v21.99.9)", () => {
    for (const ver of ["v20.0.0", "21.99.9"]) {
      const res = checkNode(ver);
      assert.equal(res.ok, false);
      assert.match(res.stderr, /too old/);
    }
  });

  it("accepts a node at the floor (v22.0.0)", () => {
    const res = checkNode("v22.0.0");
    assert.equal(res.ok, true);
    assert.equal(res.stderr, "");
  });

  it("rejects non-numeric and overflowing MEERKAT_TASKPANEL_MIN_NODE instead of failing open (D1a)", () => {
    for (const bad of ["abc", "999999999999999999999", "9223372036854775808"]) {
      const res = checkNode("v20.0.0", { env: { MEERKAT_TASKPANEL_MIN_NODE: bad } });
      assert.equal(res.ok, false);
      assert.match(res.stderr, /MEERKAT_TASKPANEL_MIN_NODE/);
    }
  });

  it("still compares correctly when MEERKAT_TASKPANEL_MIN_NODE is exactly INT64_MAX", () => {
    const res = checkNode("v20.0.0", { env: { MEERKAT_TASKPANEL_MIN_NODE: "9223372036854775807" } });
    assert.equal(res.ok, false);
    assert.match(res.stderr, /too old/);
  });

  it("rejects huge and unparseable node versions (D1a second face)", () => {
    for (const bad of ["v999999999999999999999", "not-a-version", ""]) {
      const res = checkNode(bad);
      assert.equal(res.ok, false);
      assert.match(res.stderr, /could not read the version/);
    }
  });

  it("honours a custom MEERKAT_TASKPANEL_MIN_NODE=24 (D-R2)", () => {
    const refused = checkNode("v23.0.0", { env: { MEERKAT_TASKPANEL_MIN_NODE: "24" } });
    assert.equal(refused.ok, false);
    assert.match(refused.stderr, /too old/);

    const accepted = checkNode("v24.0.0", { env: { MEERKAT_TASKPANEL_MIN_NODE: "24" } });
    assert.equal(accepted.ok, true);
  });

  it("treats an empty MEERKAT_TASKPANEL_MIN_NODE as the default floor (D-R1)", () => {
    const res = checkNode("v22.0.0", { env: { MEERKAT_TASKPANEL_MIN_NODE: "" } });
    assert.equal(res.ok, true);
  });

  it("parses a node version padded with leading whitespace (D1b)", () => {
    const res = checkNode("  v22.0.0  ");
    assert.equal(res.ok, true);
  });

  it("--skip-node-check and MEERKAT_TASKPANEL_SKIP_NODE_CHECK=1 bypass the floor", () => {
    assert.equal(checkNode("v18.0.0", { skipCheck: true }).ok, true);
    assert.equal(checkNode("v18.0.0", { env: { MEERKAT_TASKPANEL_SKIP_NODE_CHECK: "1" } }).ok, true);
  });
});

describe("install.sh and cli.mjs — runtime check end-to-end", () => {
  it("install.sh refuses a PATH with no node (exit 2)", (t) => {
    if (skipOnWindows(t, "install.sh is a POSIX-only wrapper; Windows runs scripts/install/cli.mjs directly")) {
      return;
    }
    const realBash = realTool("bash");
    const realDirname = realTool("dirname");
    const home = makeTempDir("meerkat-taskpanel-install-home-");
    const run = spawnSync(realBash, [INSTALL, "--target", "all", "--dry-run"], {
      cwd: ROOT,
      encoding: "utf8",
      env: {
        PATH: makeNoNodeBin(realBash, realDirname),
        HOME: home,
        MEERKAT_TASKPANEL_TARGET_HOME: home,
        MEERKAT_TASKPANEL_SUPERVISOR: "none",
      },
    });
    assert.equal(run.status, 2, run.stdout);
    assert.match(run.stderr, /no 'node' on PATH/);
  });

  it("runInstaller aborts with exit 2 when the runtime is below MEERKAT_TASKPANEL_MIN_NODE", async () => {
    const home = makeTempDir("meerkat-taskpanel-install-home-");
    let stdout = "";
    let stderr = "";
    const code = await runInstaller(["--target", "claude", "--prefix", home, "--dry-run"], {
      env: { ...process.env, MEERKAT_TASKPANEL_MIN_NODE: "99", MEERKAT_TASKPANEL_SUPERVISOR: "none" },
      nodeVersion: "22.0.0",
      stdout: (s) => { stdout += s; },
      stderr: (s) => { stderr += s; },
    });
    assert.equal(code, 2, stdout);
    assert.match(stderr, /too old/);
    assert.match(stderr, /--skip-node-check/);
  });

  it("cli.mjs completes a dry run when --skip-node-check bypasses a high floor", () => {
    const home = makeTempDir("meerkat-taskpanel-install-home-");
    const run = spawnSync(process.execPath, [CLI, "--target", "claude", "--prefix", home, "--dry-run", "--skip-node-check"], {
      cwd: ROOT,
      encoding: "utf8",
      env: {
        ...process.env,
        MEERKAT_TASKPANEL_MIN_NODE: "999",
        MEERKAT_TASKPANEL_SUPERVISOR: "none",
        MEERKAT_TASKPANEL_CONFIG_DIR: join(home, "cfg"),
        MEERKAT_TASKPANEL_ENV_FILE: join(home, "cfg", ".env"),
      },
    });
    assert.equal(run.status, 0, run.stderr);
    assert.match(run.stdout, /== install summary ==/);
  });
});
