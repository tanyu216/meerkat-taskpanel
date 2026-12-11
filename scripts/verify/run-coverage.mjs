#!/usr/bin/env node
/**
 * Cross-platform wrapper for `npm run test:coverage`.
 *
 * Passing `--test-coverage-include='src/core/**'` directly in a `package.json`
 * script works on POSIX `/bin/sh` but fails on Windows `cmd.exe`, which does
 * not strip single quotes and hands `'src/core/**'` literally to Node. Spawning
 * `process.execPath` directly from Node avoids shell-specific quoting while
 * keeping the threshold numbers in `package.json` (TS-35).
 *
 *   node scripts/verify/run-coverage.mjs --lines=80 --branches=80 --functions=80
 *
 * Node builtins only; no dependencies, no network.
 */

import { spawnSync } from "node:child_process";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";

import { isEntryPoint } from "../../src/foundation/entry-guard.mjs";

/** Repository root, resolved from this file (`scripts/verify/`). */
export const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../..");

/** Covered source trees (TS-35). */
export const COVERAGE_INCLUDES = Object.freeze([
  "src/core/**",
  "src/foundation/**",
  "src/cli/**",
  "src/server/**",
]);

/**
 * Translate CLI flags into the exact `node --test` coverage argv array.
 *
 * @param {string[]} [argv]
 * @returns {string[]}
 */
export function buildCoverageArgs(argv = []) {
  const { values, positionals } = parseArgs({
    args: argv,
    options: {
      lines: { type: "string", default: "80" },
      branches: { type: "string", default: "80" },
      functions: { type: "string", default: "80" },
      reporter: { type: "string", default: "tap" },
      include: { type: "string", multiple: true },
    },
    allowPositionals: true,
  });

  const includes =
    Array.isArray(values.include) && values.include.length > 0 ? values.include : COVERAGE_INCLUDES;

  return [
    "--test",
    `--test-reporter=${values.reporter}`,
    "--experimental-test-coverage",
    ...includes.map((pattern) => `--test-coverage-include=${pattern}`),
    `--test-coverage-lines=${values.lines}`,
    `--test-coverage-branches=${values.branches}`,
    `--test-coverage-functions=${values.functions}`,
    ...positionals,
  ];
}

/**
 * Spawn Node's built-in test runner with coverage flags and no intermediate shell.
 *
 * @param {string[]} [argv]
 * @param {{cwd?: string, env?: NodeJS.ProcessEnv, spawn?: typeof spawnSync}} [options]
 * @returns {number}
 */
export function runCoverage(argv = process.argv.slice(2), options = {}) {
  const cwd = options.cwd ?? ROOT;
  const env = options.env ?? process.env;
  const spawn = typeof options.spawn === "function" ? options.spawn : spawnSync;
  const args = buildCoverageArgs(argv);
  const result = spawn(process.execPath, args, { cwd, env, stdio: "inherit" });
  return Number.isInteger(result.status) ? /** @type {number} */ (result.status) : 1;
}

if (isEntryPoint(import.meta.url)) {
  process.exitCode = runCoverage(process.argv.slice(2));
}
