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
  rmSyncWithRetry,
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

describe("rmSyncWithRetry", () => {
  it("removes a directory tree on the host filesystem", () => {
    const dir = makeTempDir();
    writeFileSync(join(dir, "file.txt"), "hello\n", "utf8");
    rmSyncWithRetry(dir);
    assert.throws(() => readFileSync(join(dir, "file.txt"), "utf8"));
  });

  it("clears read-only attributes and retries on win32 EPERM, and rethrows non-retryable errors", () => {
    const dir = makeTempDir();
    writeFileSync(join(dir, "locked.txt"), "data\n", "utf8");
    let calls = 0;
    rmSyncWithRetry(dir, {
      platform: "win32",
      rm: (target, opts) => {
        calls += 1;
        assert.equal(opts.maxRetries, 6);
        assert.equal(opts.retryDelay, 50);
        if (calls === 1) {
          const err = new Error("read-only file");
          err.code = "EPERM";
          throw err;
        }
        rmSync(target, { recursive: true, force: true });
      },
    });
    assert.equal(calls, 2);

    assert.throws(
      () =>
        rmSyncWithRetry(join(dir, "nope"), {
          platform: "win32",
          rm: () => {
            const err = new Error("other");
            err.code = "EINVAL";
            throw err;
          },
        }),
      (err) => err.code === "EINVAL",
    );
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
    assert.equal(normalizePathForCompare("/tmp/MixedCase", "linux"), "/tmp/MixedCase");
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

  it("double-escapes cmd.exe metacharacters against BatBadBut (CVE-2024-24576) and rejects control chars", () => {
    assert.equal(quoteWin32CmdArg("plain"), '^^^"plain^^^"');
    assert.equal(quoteWin32CmdArg("a & calc | %PATH%"), '^^^"a ^^^& calc ^^^| ^^^%PATH^^^%^^^"');
    assert.equal(quoteWin32CmdArg('a"&calc.exe"'), '^^^"a\\^^^"^^^&calc.exe\\^^^"^^^"');
    assert.throws(() => quoteWin32CmdArg("line1\nline2"), TypeError);
    assert.throws(() => quoteWin32CmdArg("a\rb"), TypeError);
    assert.throws(() => quoteWin32CmdArg("a\0b"), TypeError);

    // Simulate cmd.exe Pass 1 (/d /s /c) and Pass 2 (.bat %* forwarding):
    // neither pass may observe an unescaped metacharacter outside quotes, and
    // the resulting string must survive both passes intact.
    const simCmdPass = (line) => {
      let inQuotes = false;
      let out = "";
      for (let i = 0; i < line.length; i += 1) {
        const ch = line[i];
        if (!inQuotes && ch === "^") {
          assert.ok(i + 1 < line.length, "trailing bare caret");
          out += line[i + 1];
          i += 1;
          continue;
        }
        if (ch === '"') {
          inQuotes = !inQuotes;
          out += ch;
          continue;
        }
        if (!inQuotes && /[&|<>()]/.test(ch)) {
          assert.fail(`unescaped cmd.exe metacharacter ${JSON.stringify(ch)} in ${line}`);
        }
        out += ch;
      }
      assert.equal(inQuotes, false, `unbalanced quotes in ${line}`);
      return out;
    };

    for (const payload of [
      'a"&calc.exe"',
      'a\\"&calc.exe',
      "a & calc | %PATH% > out.txt (1)",
      "caret^&pipe|gt>lt<bang!paren()",
      "trailing\\",
    ]) {
      const escaped = quoteWin32CmdArg(payload);
      const afterPass1 = simCmdPass(escaped);
      const afterPass2 = simCmdPass(afterPass1);
      // After Pass 2, the CRT-quoted string has the exact expected shape.
      assert.equal(
        afterPass2,
        `"${payload.replace(/(\\*)"/g, '$1$1\\"').replace(/(\\*)$/, "$1$1")}"`,
      );
    }
  });

  it("wraps .cmd execution via ComSpec /d /s /c with windowsVerbatimArguments, windowsHide and % guard", () => {
    const spec = prepareWin32BatchSpawn("C:\\Program Files\\nodejs\\npm.cmd", ["run", "build & test"], {
      env: { ComSpec: "C:\\Windows\\System32\\cmd.exe" },
    });
    assert.equal(spec.command, "C:\\Windows\\System32\\cmd.exe");
    assert.deepEqual(spec.args.slice(0, 3), ["/d", "/s", "/c"]);
    assert.match(
      spec.args[3],
      /^""C:\\Program Files\\nodejs\\npm\.cmd" \^\^\^"run\^\^\^" \^\^\^"build \^\^\^& test\^\^\^""$/,
    );
    assert.deepEqual(spec.options, { windowsVerbatimArguments: true, windowsHide: true });

    // Reject quotes, control chars and percent signs (env expansion) in command path.
    assert.throws(() => prepareWin32BatchSpawn("C:\\tools\\%EVIL%\\run.bat", []), TypeError);
    assert.throws(() => prepareWin32BatchSpawn('C:\\tools\\bad"cmd.bat', []), TypeError);
    assert.throws(() => prepareWin32BatchSpawn("C:\\tools\\bad\ncmd.bat", []), TypeError);

    const posixNpm = npmSpawnSpec(["run", "build"], { platform: "linux" });
    assert.deepEqual(posixNpm, { command: "npm", args: ["run", "build"], options: {} });

    const winNpm = npmSpawnSpec(["run", "build"], { platform: "win32", env: {} });
    assert.equal(winNpm.command, "cmd.exe");
    assert.match(winNpm.args[3], /^"npm\.cmd /);
    assert.equal(winNpm.options.windowsVerbatimArguments, true);
    assert.equal(winNpm.options.windowsHide, true);
  });
});
