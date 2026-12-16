/**
 * The installer's bundled self-test (BM-18): `scripts/install/test.mjs` runs a
 * full sandboxed install, asserts the artifacts, then re-runs it and asserts
 * idempotence. This suite keeps the script honest — it must pass on a healthy
 * installer and fail on a broken one — without duplicating what it covers.
 *
 * The green leg is the real run (a temp prefix, no service manager, no web
 * build — the same bypasses the script sets itself). The red leg points the
 * script at a read-only prefix, which the installer's preflight refuses before
 * any write, so the script must exit non-zero and say the install failed.
 */

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { chmodPosix, skipOnWindows } from "../helpers/cross-platform.mjs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { after, describe, it } from "node:test";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const SELF_TEST = join(ROOT, "scripts", "install", "test.mjs");
const dirs = [];

after(() => {
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
});

function tempDir() {
  const dir = mkdtempSync(join(tmpdir(), "meerkat-taskpanel-selftest-spec-"));
  dirs.push(dir);
  return dir;
}

function runSelfTest(args = []) {
  return spawnSync(process.execPath, [SELF_TEST, ...args], {
    cwd: ROOT,
    encoding: "utf8",
    timeout: 10 * 60 * 1000,
  });
}

describe("scripts/install/test.mjs — the installer's own test (BM-18)", () => {
  it("installs into a sandbox and passes, including the idempotent re-run", () => {
    const run = runSelfTest();
    assert.equal(run.status, 0, `stdout:\n${run.stdout}\nstderr:\n${run.stderr}`);
    assert.match(run.stdout, /PASS/);
    assert.match(run.stdout, /idempotent re-run/);
  }, 10 * 60 * 1000);

  it("fails with a named sandbox when the install cannot run (read-only prefix)", (t) => {
    if (skipOnWindows(t)) return;
    if (process.getuid?.() === 0) {
      t.skip("root bypasses POSIX mode 0555");
      return;
    }
    const outer = tempDir();
    const locked = join(outer, "locked-prefix");
    mkdirSync(locked, { recursive: true });
    chmodPosix(locked, 0o555);
    try {
      const run = runSelfTest(["--prefix", locked]);
      assert.notEqual(run.status, 0);
      assert.match(run.stdout + run.stderr, /preflight/);
      assert.match(run.stdout + run.stderr, /not writable/);
      assert.match(run.stdout + run.stderr, /FAIL/);
    } finally {
      chmodPosix(locked, 0o755);
    }
  }, 5 * 60 * 1000);

  it("refuses --prefix / instead of cleaning root directories", () => {
    const run = runSelfTest(["--prefix", "/"]);
    assert.notEqual(run.status, 0);
    assert.match(run.stderr, /must not be \//);
  });
});
