#!/usr/bin/env node
/**
 * Run the core cross-platform unit/integration test subset on macOS, Linux,
 * and Windows without relying on POSIX shell glob expansion.
 *
 * Used by the lightweight native `cross-platform` jobs in `.github/workflows/check.yml`
 * and `.github/workflows/release.yml`, and available locally for host runs.
 * Linux `ubuntu-latest` (`check` + `docker`) remains the authoritative full gate
 * (coverage floors, Docker e2e, web DOM/bundle, security scans).
 *
 *   node scripts/verify/cross-platform-tests.mjs          # run the subset
 *   node scripts/verify/cross-platform-tests.mjs --list   # print selected files
 *
 * Node builtins only; zero dependencies.
 */

import { spawnSync } from "node:child_process";
import { existsSync, readdirSync, statSync } from "node:fs";
import { dirname, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";

import { isEntryPoint } from "../../src/foundation/entry-guard.mjs";

export const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../..");

/** Directories included in the native cross-platform core subset. */
export const CROSS_PLATFORM_TEST_DIRS = Object.freeze([
  "test/foundation",
  "test/core",
  "test/cli",
  "test/server",
  "test/orchestrator",
  "test/install",
]);

/** Individual test files outside the directories above that also run cross-platform. */
export const CROSS_PLATFORM_EXTRA_FILES = Object.freeze([
  "test/verify/coverage.test.mjs",
  "test/verify/published-smoke.test.mjs",
  "test/verify/tarball-install.test.mjs",
]);

/**
 * Files excluded from the lightweight native runner (covered by Linux full gates).
 * Paths are POSIX-normalized repo-relative strings.
 */
export const CROSS_PLATFORM_EXCLUDES = Object.freeze([
  // Spawns 5 nested full-tree coverage sweeps; owned by Linux `check (24)` and `docker`.
  "test/core/coverage-gate.test.mjs",
]);

/**
 * Legacy POSIX-assuming tests temporarily skipped on native Windows (`win32`)
 * while tracked by TP-0821. macOS and Linux still run the full set.
 */
export const WIN32_POSIX_BACKLOG_EXCLUDES = Object.freeze([
  "test/cli/client.test.mjs",
  "test/cli/pointer-fallback.test.mjs",
  "test/cli/skill.test.mjs",
  "test/cli/worktree.test.mjs",
  "test/core/index.test.mjs",
  "test/core/storage/migrations.test.mjs",
  "test/foundation/actor-kinds.test.mjs",
  "test/foundation/base-env.test.mjs",
  "test/foundation/dir-lock.test.mjs",
  "test/foundation/roles.test.mjs",
  "test/foundation/skill-origin-resolve.test.mjs",
  "test/foundation/state-dir.test.mjs",
  "test/foundation/worktree-guard.test.mjs",
  "test/foundation/worktree.test.mjs",
  "test/install/install.test.mjs",
  "test/install/installed-copy.test.mjs",
  "test/install/kind-bundle.test.mjs",
  "test/install/kindbundle-polish.test.mjs",
  "test/install/scheduling-units.test.mjs",
  "test/install/skill-bundle.test.mjs",
  "test/install/supervisor-enable.test.mjs",
  "test/install/supervisor-plan.test.mjs",
  "test/install/taskd-guard.test.mjs",
  "test/install/unit-path.test.mjs",
  "test/install/wizard.test.mjs",
]);

/** Subtrees skipped on `win32` due to POSIX process/hang backlog (tracked by TP-0821). */
export const WIN32_POSIX_BACKLOG_PREFIXES = Object.freeze([
  "test/orchestrator/",
  "test/server/",
]);

/** Filter `files` for execution on `platform` (macOS/Linux run all; Windows skips TP-0821 backlog). */
export function filterRunnableCrossPlatformTests(files, platform = process.platform) {
  if (platform !== "win32") return [...files];
  const excluded = new Set(WIN32_POSIX_BACKLOG_EXCLUDES);
  return files.filter(
    (file) => !excluded.has(file) && !WIN32_POSIX_BACKLOG_PREFIXES.some((prefix) => file.startsWith(prefix)),
  );
}

/** Discover every selected `.test.mjs` file in deterministic sorted order. */
export function discoverCrossPlatformTests(root = ROOT) {
  const excluded = new Set(CROSS_PLATFORM_EXCLUDES);
  const found = new Set();

  const walk = (dir) => {
    for (const entry of readdirSync(dir)) {
      const abs = resolve(dir, entry);
      if (statSync(abs).isDirectory()) {
        walk(abs);
      } else if (entry.endsWith(".test.mjs")) {
        const rel = relative(root, abs).replace(/\\/g, "/");
        if (!excluded.has(rel)) found.add(rel);
      }
    }
  };

  for (const dir of CROSS_PLATFORM_TEST_DIRS) {
    const abs = resolve(root, dir);
    if (existsSync(abs)) walk(abs);
  }
  for (const file of CROSS_PLATFORM_EXTRA_FILES) {
    const abs = resolve(root, file);
    if (existsSync(abs) && !excluded.has(file)) found.add(file);
  }

  return [...found].sort();
}

function main(argv) {
  const { values } = parseArgs({
    args: argv,
    options: {
      list: { type: "boolean", default: false },
      help: { type: "boolean", short: "h", default: false },
    },
    allowPositionals: false,
  });

  if (values.help) {
    process.stdout.write(
      "Usage: node scripts/verify/cross-platform-tests.mjs [--list]\n\n" +
        "Discovers and runs the core cross-platform test subset natively via `node --test`.\n",
    );
    return 0;
  }

  const files = filterRunnableCrossPlatformTests(discoverCrossPlatformTests(ROOT));
  if (values.list) {
    for (const file of files) process.stdout.write(`${file}\n`);
    return 0;
  }

  if (files.length === 0) {
    process.stderr.write("cross-platform-tests: no test files discovered\n");
    return 1;
  }

  const result = spawnSync(process.execPath, ["--test", ...files], {
    cwd: ROOT,
    stdio: "inherit",
    env: process.env,
  });
  if (result.error) {
    process.stderr.write(`cross-platform-tests: ${result.error.message}\n`);
    return 1;
  }
  return result.status ?? 1;
}

if (isEntryPoint(import.meta.url)) {
  process.exit(main(process.argv.slice(2)));
}
