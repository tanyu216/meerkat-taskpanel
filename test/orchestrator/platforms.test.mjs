/**
 * Cross-platform CLI discovery (`src/orchestrator/platforms.mjs`).
 *
 * Covers both POSIX (real temp binaries + non-directory check) and injected
 * `platform: "win32"` resolution (`PATHEXT`, case-insensitive `Path`, quoted
 * PATH entries, backslash paths, and rejecting directories / extensionless
 * POSIX shims on Windows).
 */

import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, it } from "node:test";

import {
  DEFAULT_WIN32_PATHEXT,
  availableKinds,
  isKindAvailable,
  resolveCommand,
} from "../../src/orchestrator/platforms.mjs";
import { chmodPosix, joinPathEntries, skipOnWindows, writeFakeCli } from "../helpers/cross-platform.mjs";

const tempDirs = [];
function makeTempDir() {
  const dir = mkdtempSync(join(tmpdir(), "tp-platforms-"));
  tempDirs.push(dir);
  return dir;
}

after(() => {
  for (const dir of tempDirs) rmSync(dir, { recursive: true, force: true });
});

describe("platforms — POSIX CLI discovery", () => {
  it("finds executable regular files on PATH and ignores directories with the same name", (t) => {
    if (skipOnWindows(t, "real-FS POSIX X_OK and colon-delimited PATH discovery")) return;
    const base = makeTempDir();
    const binA = join(base, "binA");
    const binB = join(base, "binB");
    mkdirSync(join(binA, "claude"), { recursive: true });
    mkdirSync(binB, { recursive: true });

    const realBin = writeFakeCli(binB, "claude", "process.exit(0);");
    const pathEnv = joinPathEntries([binA, binB], { delimiter: ":" });

    const resolved = resolveCommand("claude", {
      platform: "linux",
      env: { PATH: pathEnv },
    });
    assert.equal(resolved, realBin);
    assert.equal(isKindAvailable("claude", { platform: "linux", env: { PATH: pathEnv } }), true);
    assert.equal(isKindAvailable("claude", { platform: "linux", env: { PATH: binA } }), false);
  });

  it("ignores non-executable files on POSIX", (t) => {
    if (skipOnWindows(t, "POSIX executable permission bit is not enforced on win32")) return;
    const dir = makeTempDir();
    const nonExec = join(dir, "codex");
    writeFileSync(nonExec, "not executable\n", "utf8");
    chmodPosix(nonExec, 0o644);

    assert.equal(resolveCommand("codex", { platform: "linux", env: { PATH: dir } }), null);
  });
});

describe("platforms — Windows CLI discovery (injected win32)", () => {
  function fakeStat(files, dirs = new Set()) {
    const fileSet = new Set([...files].map((p) => p.toLowerCase()));
    const dirSet = new Set([...dirs].map((p) => p.toLowerCase()));
    return (p) => {
      const key = String(p).toLowerCase();
      if (fileSet.has(key)) return { isFile: () => true };
      if (dirSet.has(key)) return { isFile: () => false };
      const err = new Error(`ENOENT: ${p}`);
      err.code = "ENOENT";
      throw err;
    };
  }

  it("reads Path case-insensitively, applies PATHEXT, skips extensionless shims and directories", () => {
    const stat = fakeStat(
      [
        "C:\\Users\\tester\\AppData\\Roaming\\npm\\claude",
        "C:\\Users\\tester\\AppData\\Roaming\\npm\\claude.cmd",
        "C:\\Program Files\\Codex\\codex.exe",
      ],
      new Set(["C:\\Tools\\claude.exe"]),
    );
    const env = {
      Path: '"C:\\Tools";"C:\\Users\\tester\\AppData\\Roaming\\npm";C:\\Program Files\\Codex',
      PathExt: ".COM;.EXE;.BAT;.CMD",
    };

    assert.equal(
      resolveCommand("claude", { platform: "win32", env, stat }),
      "C:\\Users\\tester\\AppData\\Roaming\\npm\\claude.cmd",
    );
    assert.equal(
      resolveCommand("codex", { platform: "win32", env, stat }),
      "C:\\Program Files\\Codex\\codex.exe",
    );

    const kinds = availableKinds({ platform: "win32", env, stat });
    assert.equal(kinds.has("claude"), true);
    assert.equal(kinds.has("codex"), true);
    assert.equal(kinds.has("pi"), false);
  });

  it("supports backslash-qualified relative and absolute paths with PATHEXT on win32", () => {
    const stat = fakeStat([
      "D:\\custom\\bin\\pi.bat",
      ".\\tools\\agy.cmd",
    ]);
    assert.equal(
      resolveCommand("D:\\custom\\bin\\pi", { platform: "win32", env: {}, stat }),
      "D:\\custom\\bin\\pi.bat",
    );
    assert.equal(
      resolveCommand(".\\tools\\agy.cmd", { platform: "win32", env: {}, stat }),
      ".\\tools\\agy.cmd",
    );
    assert.deepEqual([...DEFAULT_WIN32_PATHEXT], [".com", ".exe", ".bat", ".cmd"]);
  });
});
