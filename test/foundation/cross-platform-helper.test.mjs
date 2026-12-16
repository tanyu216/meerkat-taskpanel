/**
 * Unit tests for `test/helpers/cross-platform.mjs`.
 */

import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";

import { extractNpmCmdTarget } from "../../src/orchestrator/kind-session.mjs";
import {
  IS_POSIX,
  IS_WINDOWS,
  assertPosixMode,
  chmodPosix,
  fakeCliName,
  joinPathEntries,
  joinPathEnv,
  mergeEnv,
  prependPath,
  rmSyncSafe,
  splitPathEnv,
  stopChildGracefully,
  writeFakeCli,
} from "../helpers/cross-platform.mjs";

function makeTempDir(t) {
  const dir = mkdtempSync(join(tmpdir(), "tp-xplat-helper-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

describe("cross-platform test helper", () => {
  it("joins, prepends, and splits PATH entries using the platform delimiter", () => {
    assert.equal(IS_WINDOWS, process.platform === "win32");
    assert.equal(IS_POSIX, process.platform !== "win32");

    assert.equal(joinPathEntries(["/a", "", null, undefined, "/b"], { delimiter: ":" }), "/a:/b");
    assert.equal(joinPathEntries(["C:\\a", "", "C:\\b"], { delimiter: ";" }), "C:\\a;C:\\b");
    assert.equal(prependPath("C:\\bin", "C:\\Windows", { delimiter: ";" }), "C:\\bin;C:\\Windows");
    assert.deepEqual(splitPathEnv("C:\\bin;C:\\Windows;", { delimiter: ";" }), ["C:\\bin", "C:\\Windows"]);
    assert.equal(joinPathEnv("/only"), "/only");
  });

  it("generates an executable POSIX fake CLI and a Windows .cmd + script wrapper recognized by extractNpmCmdTarget", (t) => {
    const dir = makeTempDir(t);

    // Windows shape (tested on every OS via explicit platform: "win32").
    const winEsm = writeFakeCli(
      dir,
      "fake-esm",
      'import process from "node:process";\nprocess.stdout.write("esm:" + process.argv.slice(2).join(","));',
      { platform: "win32" },
    );
    assert.equal(winEsm, join(dir, "fake-esm.cmd"));
    assert.equal(existsSync(join(dir, "fake-esm.mjs")), true);
    const cmdText = readFileSync(winEsm, "utf8");
    assert.match(cmdText, /\r\n/, "Windows .cmd wrapper uses CRLF");
    assert.equal(extractNpmCmdTarget(winEsm, { platform: "posix" }), join(dir, "fake-esm.mjs"));

    const winCjs = writeFakeCli(
      dir,
      "fake-cjs",
      'const fs = require("node:fs");\nprocess.stdout.write(typeof fs.readFileSync);',
      { platform: "win32" },
    );
    assert.equal(winCjs, join(dir, "fake-cjs.cmd"));
    assert.equal(existsSync(join(dir, "fake-cjs.cjs")), true);
    assert.equal(fakeCliName("claude", "win32"), "claude.cmd");
    assert.equal(fakeCliName("claude", "darwin"), "claude");

    // Native host execution of a generated fake CLI.
    const nativeCli = writeFakeCli(
      dir,
      "hello-cli",
      'process.stdout.write("ok:" + process.argv.slice(2).join(","));',
    );
    const run = IS_WINDOWS
      ? spawnSync(process.env.ComSpec || "cmd.exe", ["/d", "/s", "/c", `"${nativeCli}" a b`], {
          encoding: "utf8",
          windowsVerbatimArguments: true,
        })
      : spawnSync(nativeCli, ["a", "b"], { encoding: "utf8" });
    assert.equal(run.status, 0, run.stderr);
    assert.equal(run.stdout, "ok:a,b");
  });

  it("guards POSIX mode assertions and chmod on win32", (t) => {
    const dir = makeTempDir(t);
    const file = join(dir, "secret.txt");
    writeFileSync(file, "secret", "utf8");
    chmodPosix(file, 0o600);
    assertPosixMode(file, 0o600);
    // Win32 branch checks existence without inspecting POSIX mode bits.
    assertPosixMode(file, 0o700, "win32 ignores mode bits", { platform: "win32" });
    chmodPosix(file, 0o644, { platform: "win32" });
  });

  it("stops a live child process cleanly across platforms", async () => {
    const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });
    assert.equal(child.exitCode, null);
    await stopChildGracefully(child, { timeoutMs: 2_000 });
    assert.ok(child.exitCode !== null || child.signalCode !== null);
  });

  it("deduplicates case-colliding env keys on win32 and removes temp trees safely", () => {
    const merged = mergeEnv(
      { Path: "C:\\Windows", LocalAppData: "C:\\Old", KEEP: "1" },
      { PATH: "C:\\Custom", LOCALAPPDATA: undefined },
      { platform: "win32" },
    );
    assert.equal(merged.PATH, "C:\\Custom");
    assert.equal(Object.hasOwn(merged, "Path"), false);
    assert.equal(Object.hasOwn(merged, "LocalAppData"), false);
    assert.equal(Object.hasOwn(merged, "LOCALAPPDATA"), false);
    assert.equal(merged.KEEP, "1");

    const dir = mkdtempSync(join(tmpdir(), "tp-xplat-rmsafe-"));
    writeFileSync(join(dir, "a.txt"), "x", "utf8");
    rmSyncSafe(dir);
    assert.equal(existsSync(dir), false);
  });
});
