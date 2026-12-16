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
 * Exit: 0 ok · 1 a check failed · 2 usage / invalid version.
 *
 * Node builtins only.
 */

import { spawnSync } from "node:child_process";
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";

import { smokeInstalledBoard } from "./lib/installed-board.mjs";
import { scrubEnv } from "./lib/scrub-env.mjs";

const PACKAGE_NAME = "meerkat-taskpanel";

/**
 * Strict SemVer 2.0.0 whitelist (major.minor.patch with optional prerelease and
 * build metadata). Rejects whitespace, dist-tags, file/URL specs, and shell
 * metacharacters before any value can reach `npm install`.
 */
export const STRICT_SEMVER_RE =
  /^(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)(?:-(?:0|[1-9]\d*|\d*[A-Za-z-][0-9A-Za-z-]*)(?:\.(?:0|[1-9]\d*|\d*[A-Za-z-][0-9A-Za-z-]*))*)?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/;

const WIN32_CMD_META_RE = /[()%!^"<>&|]/g;

/**
 * Validate a release version string against strict SemVer 2.0.0.
 *
 * @param {unknown} raw
 * @returns {string|null} trimmed valid semver, or null
 */
export function validateInstallVersion(raw) {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (!STRICT_SEMVER_RE.test(trimmed)) return null;
  return trimmed;
}

/**
 * Quote and double-caret-escape one argument for Windows `cmd.exe /d /s /c`
 * invoking `npm.cmd` (mirrors `prepareWin32BatchSpawn` without importing `src/`,
 * mitigating BatBadBut / CVE-2024-24576).
 *
 * @param {string} arg
 * @returns {string}
 */
export function quoteWin32CmdArg(arg) {
  const text = String(arg);
  if (/[\0\r\n]/.test(text)) {
    throw new TypeError("Windows batch arguments cannot contain NUL, CR, or LF characters");
  }
  const crtQuoted = `"${text.replace(/(\\*)"/g, '$1$1\\"').replace(/(\\*)$/, "$1$1")}"`;
  return crtQuoted.replace(WIN32_CMD_META_RE, "^$&").replace(WIN32_CMD_META_RE, "^$&");
}

/**
 * Build a safe cross-platform `spawnSync` spec for `npm` without importing `src/`.
 *
 * @param {readonly string[]} args
 * @param {{platform?: string, env?: NodeJS.ProcessEnv}} [options]
 */
export function buildNpmSpawnSpec(args, { platform = process.platform, env = process.env } = {}) {
  if (platform === "win32") {
    const comspec = env.ComSpec || env.COMSPEC || "cmd.exe";
    const escapedArgs = args.map((arg) => quoteWin32CmdArg(arg));
    // Leave bare `npm.cmd` unquoted: quoting a PATH-resolved batch name causes
    // Windows `cmd.exe` to resolve `%~dp0` inside `npm.cmd` to the working
    // directory instead of Node's bin directory (mirrors prepareWin32BatchSpawn).
    const inner = ["npm.cmd", ...escapedArgs].join(" ");
    return {
      command: comspec,
      args: ["/d", "/s", "/c", `"${inner}"`],
      options: { windowsVerbatimArguments: true, windowsHide: true },
    };
  }
  return {
    command: "npm",
    args: [...args],
    options: {},
  };
}

/** Invoke `npm` cross-platform without importing `src/`. */
function runNpm(args, cwd, env) {
  const spec = buildNpmSpawnSpec(args, { env });
  return spawnSync(spec.command, spec.args, {
    cwd,
    env,
    encoding: "utf8",
    ...spec.options,
  });
}

function isMain(metaUrl) {
  const entry = process.argv[1];
  if (typeof entry !== "string" || entry === "") return false;
  const canonical = (p) => {
    try {
      return realpathSync(p);
    } catch {
      return resolve(p);
    }
  };
  const a = canonical(entry);
  const b = canonical(fileURLToPath(metaUrl));
  return process.platform === "win32" ? a.toLowerCase() === b.toLowerCase() : a === b;
}

async function main(argv) {
  const { values } = parseArgs({
    args: argv,
    options: {
      "package-root": { type: "string" },
      "install-version": { type: "string" },
      "install-from-env": { type: "boolean", default: false },
      "expected-version": { type: "string" },
      help: { type: "boolean", short: "h", default: false },
    },
    allowPositionals: false,
  });

  const hasInstallRequest = values["install-version"] !== undefined || values["install-from-env"];
  const rawInstallVersion =
    values["install-version"] ??
    (values["install-from-env"] ? (process.env.VERSION ?? "") : undefined);

  if (values.help || (values["package-root"] === undefined && !hasInstallRequest)) {
    process.stderr.write(
      "Usage:\n" +
        "  node scripts/verify/published-smoke.mjs --package-root <dir> [--expected-version <x.y.z>]\n" +
        "  node scripts/verify/published-smoke.mjs --install-version <x.y.z> [--expected-version <x.y.z>]\n" +
        "  VERSION=<x.y.z> node scripts/verify/published-smoke.mjs --install-from-env\n",
    );
    return values.help ? 0 : 2;
  }

  let installVersion = null;
  if (values["package-root"] === undefined) {
    installVersion = validateInstallVersion(rawInstallVersion);
    if (installVersion === null) {
      process.stderr.write(
        `published-smoke: invalid version '${String(rawInstallVersion ?? "")}' (expected strict semver x.y.z)\n`,
      );
      return 2;
    }
  }

  let tempDir = null;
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
    return 0;
  } catch (error) {
    process.stderr.write(`published-smoke: FAIL — ${error.message}\n`);
    return 1;
  } finally {
    if (tempDir !== null) {
      rmSync(tempDir, { recursive: true, force: true });
    }
  }
}

if (isMain(import.meta.url)) {
  process.exit(await main(process.argv.slice(2)));
}
