#!/usr/bin/env node
/**
 * Boot an installed published package and check it answers.
 *
 * The release workflow runs this after `npm publish`, either:
 *   - inside a throwaway Linux container where `npm install meerkat-taskpanel@<version>`
 *     has already run (`--package-root <dir> --expected-version <x.y.z>`), or
 *   - directly on a macOS / Windows runner (`--install-version <x.y.z>` or
 *     `--install-from-env`, reading `VERSION`), installing the published package
 *     into a throwaway directory outside the repository and booting it.
 *
 * The script deliberately imports nothing from `src/`: the workflow checks out
 * only `scripts/verify`, so anything outside this directory would not exist.
 *
 * Exit: 0 ok · 1 a check failed · 2 usage.
 *
 * Node builtins only.
 */

import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";

import { smokeInstalledBoard } from "./lib/installed-board.mjs";
import { scrubEnv } from "./lib/scrub-env.mjs";

const PACKAGE_NAME = "meerkat-taskpanel";

/** Invoke `npm` cross-platform without importing `src/`. */
function runNpm(args, cwd, env) {
  if (process.platform === "win32") {
    const comspec = env.ComSpec || env.COMSPEC || "cmd.exe";
    return spawnSync(comspec, ["/d", "/s", "/c", "npm.cmd", ...args], {
      cwd,
      env,
      encoding: "utf8",
      windowsHide: true,
    });
  }
  return spawnSync("npm", args, { cwd, env, encoding: "utf8" });
}

const { values } = parseArgs({
  args: process.argv.slice(2),
  options: {
    "package-root": { type: "string" },
    "install-version": { type: "string" },
    "install-from-env": { type: "boolean", default: false },
    "expected-version": { type: "string" },
    help: { type: "boolean", short: "h", default: false },
  },
  allowPositionals: false,
});

const installVersion =
  values["install-version"] ??
  (values["install-from-env"] ? (process.env.VERSION ?? "").trim() : undefined);

if (
  values.help ||
  (values["package-root"] === undefined && (installVersion === undefined || installVersion === ""))
) {
  process.stderr.write(
    "Usage:\n" +
      "  node scripts/verify/published-smoke.mjs --package-root <dir> [--expected-version <x.y.z>]\n" +
      "  node scripts/verify/published-smoke.mjs --install-version <x.y.z> [--expected-version <x.y.z>]\n" +
      "  VERSION=<x.y.z> node scripts/verify/published-smoke.mjs --install-from-env\n",
  );
  process.exit(values.help ? 0 : 2);
}

let tempDir = null;
let exitCode = 0;
try {
  let packageRoot;
  let expectedVersion = values["expected-version"];

  if (values["package-root"] !== undefined) {
    packageRoot = resolve(values["package-root"]);
  } else {
    expectedVersion = expectedVersion ?? installVersion;
    tempDir = mkdtempSync(join(tmpdir(), "meerkat-published-smoke-"));
    writeFileSync(
      join(tempDir, "package.json"),
      `${JSON.stringify({ name: "meerkat-published-smoke", private: true, version: "0.0.0" }, null, 2)}\n`,
      "utf8",
    );
    const installEnv = scrubEnv();
    const spec = `${PACKAGE_NAME}@${installVersion}`;
    const installed = runNpm(["install", "--no-audit", "--no-fund", spec], tempDir, installEnv);
    if (installed.status !== 0) {
      const detail = (installed.stderr || installed.stdout || "").trim().slice(0, 800);
      throw new Error(`npm install ${spec} exited ${installed.status ?? "null"} (${detail})`);
    }
    packageRoot = join(tempDir, "node_modules", PACKAGE_NAME);
  }

  const result = await smokeInstalledBoard({
    packageRoot,
    expectedVersion,
    log: (line) => process.stdout.write(`  ${line}\n`),
  });
  process.stdout.write(`published-smoke: OK — ${result.version} at ${result.url}\n`);
  exitCode = 0;
} catch (error) {
  process.stderr.write(`published-smoke: FAIL — ${error.message}\n`);
  exitCode = 1;
} finally {
  if (tempDir !== null) {
    rmSync(tempDir, { recursive: true, force: true });
  }
}
process.exit(exitCode);
