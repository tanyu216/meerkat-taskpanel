/**
 * Cross-platform filesystem, path and Windows batch-launch primitives
 * (`src/foundation/fs-atomic.mjs`).
 *
 * Pure and injected-seam unit tests so Windows behavior (`win32` rename retry
 * backoff, drive-letter/UNC absolute paths, case-insensitive comparison,
 * `npm.cmd` and safe `cmd.exe` quoting) is verified on every host OS.
 */

import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, it } from "node:test";

import {
  DEFAULT_RENAME_RETRY_DELAYS_MS,
  WINDOWS_RETRYABLE_RENAME_CODES,
  isAbsoluteForPlatform,
  isCaseInsensitivePlatform,
  isWindowsBatchCommand,
  normalizePathForCompare,
  npmCommand,
  npmSpawnSpec,
  pathsEqual,
  prepareWin32BatchSpawn,
  quoteWin32CmdArg,
  renameSyncWithRetry,
  sleepSync,
} from "../../src/foundation/fs-atomic.mjs";

const tempDirs = [];
function makeTempDir() {
  const dir = mkdtempSync(join(tmpdir(), "tp-fs-atomic-"));
  tempDirs.push(dir);
  return dir;
}

after(() => {
  for (const dir of tempDirs) rmSync(dir, { recursive: true, force: true });
});

describe("renameSyncWithRetry", () => {
  it("replaces a real file atomically on the host filesystem", () => {
    const dir = makeTempDir();
    const from = join(dir, "tmp.txt");
    const to = join(dir, "final.txt");
    writeFileSync(from, "new-value\n", "utf8");
    writeFileSync(to, "old-value\n", "utf8");

    renameSyncWithRetry(from, to);
    assert.equal(readFileSync(to, "utf8"), "new-value\n");
  });

  it("retries EPERM, EACCES and EBUSY on win32 with backoff and succeeds once unlocked", () => {
    for (const code of WINDOWS_RETRYABLE_RENAME_CODES) {
      let calls = 0;
      const slept = [];
      renameSyncWithRetry("a.tmp", "a.json", {
        platform: "win32",
        delaysMs: [5, 15, 30],
        sleep: (ms) => slept.push(ms),
        rename: () => {
          calls += 1;
          if (calls <= 2) {
            const err = new Error(`${code} busy`);
            err.code = code;
            throw err;
          }
        },
      });
      assert.equal(calls, 3, `${code} should retry until success`);
      assert.deepEqual(slept, [5, 15], `${code} should sleep between attempts`);
    }
  });

  it("rethrows after exhausting retries on win32", () => {
    let calls = 0;
    const slept = [];
    assert.throws(
      () =>
        renameSyncWithRetry("a.tmp", "a.json", {
          platform: "win32",
          delaysMs: [1, 2],
          sleep: (ms) => slept.push(ms),
          rename: () => {
            calls += 1;
            const err = new Error("still locked");
            err.code = "EBUSY";
            throw err;
          },
        }),
      (err) => err.code === "EBUSY",
    );
    assert.equal(calls, 3);
    assert.deepEqual(slept, [1, 2]);
  });

  it("does not retry non-retryable errors on win32", () => {
    let calls = 0;
    const slept = [];
    assert.throws(
      () =>
        renameSyncWithRetry("a.tmp", "a.json", {
          platform: "win32",
          delaysMs: [1, 2],
          sleep: (ms) => slept.push(ms),
          rename: () => {
            calls += 1;
            const err = new Error("missing");
            err.code = "ENOENT";
            throw err;
          },
        }),
      (err) => err.code === "ENOENT",
    );
    assert.equal(calls, 1);
    assert.deepEqual(slept, []);
  });

  it("does not retry EPERM/EBUSY on POSIX platforms", () => {
    let calls = 0;
    assert.throws(
      () =>
        renameSyncWithRetry("a.tmp", "a.json", {
          platform: "linux",
          rename: () => {
            calls += 1;
            const err = new Error("permission denied");
            err.code = "EPERM";
            throw err;
          },
        }),
      (err) => err.code === "EPERM",
    );
    assert.equal(calls, 1);
  });

  it("exposes bounded default retry delays and pure sleepSync", () => {
    assert.ok(DEFAULT_RENAME_RETRY_DELAYS_MS.length >= 3);
    sleepSync(0);
    sleepSync(-5);
    const start = Date.now();
    sleepSync(5);
    assert.ok(Date.now() - start >= 0);
  });
});

describe("path platform helpers", () => {
  it("checks absolute paths per platform (POSIX and win32 drive/UNC)", () => {
    assert.equal(isAbsoluteForPlatform("/repo/work", "linux"), true);
    assert.equal(isAbsoluteForPlatform("C:\\Users\\tester\\repo", "linux"), false);
    assert.equal(isAbsoluteForPlatform("C:\\Users\\tester\\repo", "win32"), true);
    assert.equal(isAbsoluteForPlatform("\\\\server\\share\\repo", "win32"), true);
    assert.equal(isAbsoluteForPlatform("C:relative\\repo", "win32"), false);
    assert.equal(isAbsoluteForPlatform("relative/path", "win32"), false);
    assert.equal(isAbsoluteForPlatform("", "win32"), false);
    assert.equal(isAbsoluteForPlatform(null, "win32"), false);
  });

  it("folds case on win32 and darwin, preserves case on linux", () => {
    assert.equal(isCaseInsensitivePlatform("win32"), true);
    assert.equal(isCaseInsensitivePlatform("darwin"), true);
    assert.equal(isCaseInsensitivePlatform("linux"), false);

    assert.equal(normalizePathForCompare("C:\\Users\\Tester", "win32"), "c:\\users\\tester");
    assert.equal(normalizePathForCompare("/Users/Tester", "linux"), "/Users/Tester");
    assert.equal(pathsEqual("C:\\Repo\\File.mjs", "c:\\repo\\file.mjs", "win32"), true);
    assert.equal(pathsEqual("/Repo/File.mjs", "/repo/file.mjs", "linux"), false);
  });
});

describe("Windows batch & npm launch helpers", () => {
  it("picks npm.cmd on win32 and npm on POSIX", () => {
    assert.equal(npmCommand("win32"), "npm.cmd");
    assert.equal(npmCommand("darwin"), "npm");
    assert.equal(npmCommand("linux"), "npm");
    assert.equal(isWindowsBatchCommand("C:\\tools\\codex.CMD"), true);
    assert.equal(isWindowsBatchCommand("run.bat"), true);
    assert.equal(isWindowsBatchCommand("claude.exe"), false);
  });

  it("escapes cmd.exe metacharacters and rejects control chars in quoteWin32CmdArg", () => {
    assert.equal(quoteWin32CmdArg("plain"), '^"plain^"');
    assert.equal(quoteWin32CmdArg("a & calc | %PATH%"), '^"a ^& calc ^| ^%PATH^%^"');
    assert.throws(() => quoteWin32CmdArg("line1\nline2"), TypeError);
    assert.throws(() => quoteWin32CmdArg("a\rb"), TypeError);
    assert.throws(() => quoteWin32CmdArg("a\0b"), TypeError);
  });

  it("wraps .cmd execution via ComSpec /d /s /c with windowsVerbatimArguments and windowsHide", () => {
    const spec = prepareWin32BatchSpawn("C:\\Program Files\\nodejs\\npm.cmd", ["run", "build & test"], {
      env: { ComSpec: "C:\\Windows\\System32\\cmd.exe" },
    });
    assert.equal(spec.command, "C:\\Windows\\System32\\cmd.exe");
    assert.deepEqual(spec.args.slice(0, 3), ["/d", "/s", "/c"]);
    assert.match(spec.args[3], /^""C:\\Program Files\\nodejs\\npm\.cmd" \^"run\^" \^"build \^& test\^""$/);
    assert.deepEqual(spec.options, { windowsVerbatimArguments: true, windowsHide: true });

    const posixNpm = npmSpawnSpec(["run", "build"], { platform: "linux" });
    assert.deepEqual(posixNpm, { command: "npm", args: ["run", "build"], options: {} });

    const winNpm = npmSpawnSpec(["run", "build"], { platform: "win32", env: {} });
    assert.equal(winNpm.command, "cmd.exe");
    assert.equal(winNpm.options.windowsVerbatimArguments, true);
    assert.equal(winNpm.options.windowsHide, true);
  });
});
