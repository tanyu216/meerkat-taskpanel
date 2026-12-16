import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";

import {
  buildNpmSpawnSpec,
  quoteWin32CmdArg,
  validateInstallVersion,
} from "../../scripts/verify/published-smoke.mjs";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const SCRIPT = join(ROOT, "scripts", "verify", "published-smoke.mjs");

describe("verify/published-smoke — semver validation & Windows cmd.exe hardening", () => {
  it("accepts strict semver versions and rejects shell metacharacters or non-semver specs", () => {
    for (const ok of ["0.1.0", "1.2.3", "1.2.3-rc.1", "2.0.0-alpha.1+build.42", " 1.0.0 "]) {
      assert.equal(validateInstallVersion(ok), ok.trim(), `expected ${ok} to be valid`);
    }
    for (const bad of [
      "",
      "   ",
      null,
      undefined,
      "latest",
      "1.2",
      "v1.2.3",
      "1.2.3&calc",
      "1.2.3|whoami",
      "1.2.3%COMSPEC%",
      "1.2.3^&echo",
      "1.2.3;id",
      "1.2.3 $(id)",
      "1.2.3\necho hi",
      "../1.2.3",
      "file:./pkg.tgz",
    ]) {
      assert.equal(validateInstallVersion(bad), null, `expected ${String(bad)} to be rejected`);
    }
  });

  it("builds a BatBadBut-hardened cmd.exe spawn spec on win32 and direct npm on POSIX", () => {
    const win = buildNpmSpawnSpec(["install", "--no-audit", "--no-fund", "meerkat-taskpanel@1.2.3"], {
      platform: "win32",
      env: { ComSpec: "C:\\Windows\\System32\\cmd.exe" },
    });
    assert.equal(win.command, "C:\\Windows\\System32\\cmd.exe");
    assert.deepEqual(win.args.slice(0, 3), ["/d", "/s", "/c"]);
    assert.equal(win.options.windowsVerbatimArguments, true);
    assert.equal(win.options.windowsHide, true);
    assert.ok(win.args[3].startsWith('"npm.cmd '));
    assert.ok(!win.args[3].includes('"npm.cmd"'), "bare npm.cmd must stay unquoted so %~dp0 resolves on Windows");
    assert.ok(win.args[3].includes("meerkat-taskpanel@1.2.3"));

    // Metacharacters are double-caret escaped; NUL/CR/LF throw.
    const quoted = quoteWin32CmdArg("a&b|c%d");
    assert.ok(quoted.includes("^^^&"));
    assert.ok(quoted.includes("^^^|"));
    assert.ok(quoted.includes("^^^%"));
    assert.throws(() => quoteWin32CmdArg("bad\narg"), TypeError);
    assert.throws(() => quoteWin32CmdArg("bad\rarg"), TypeError);
    assert.throws(() => quoteWin32CmdArg("bad\0arg"), TypeError);

    const posix = buildNpmSpawnSpec(["install", "meerkat-taskpanel@1.2.3"], { platform: "linux" });
    assert.equal(posix.command, "npm");
    assert.deepEqual(posix.args, ["install", "meerkat-taskpanel@1.2.3"]);
    assert.deepEqual(posix.options, {});
  });

  it("exits 2 on malicious --install-version or VERSION env without spawning npm", () => {
    for (const bad of ["1.2.3&calc", "1.2.3|whoami", "1.2.3%PATH%", "latest"]) {
      const byFlag = spawnSync(process.execPath, [SCRIPT, "--install-version", bad], {
        cwd: ROOT,
        encoding: "utf8",
      });
      assert.equal(byFlag.status, 2, `flag ${bad} must exit 2, got ${byFlag.status}: ${byFlag.stderr}`);
      assert.match(byFlag.stderr, /invalid version/i);

      const byEnv = spawnSync(process.execPath, [SCRIPT, "--install-from-env"], {
        cwd: ROOT,
        env: { ...process.env, VERSION: bad },
        encoding: "utf8",
      });
      assert.equal(byEnv.status, 2, `env ${bad} must exit 2, got ${byEnv.status}: ${byEnv.stderr}`);
      assert.match(byEnv.stderr, /invalid version/i);
    }
  });

  it("imports nothing from src/ so release workflow sparse checkout stays self-contained", () => {
    const source = readFileSync(SCRIPT, "utf8");
    assert.doesNotMatch(source, /from\s+["'][^"']*src\//);
  });
});
