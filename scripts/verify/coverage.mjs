#!/usr/bin/env node
/**
 * The Node 24 CI leg's **outer coverage runner**: run `npm run test:coverage`, and when the
 * run produced no coverage table, measure it once more instead of failing the job.
 *
 * Node's coverage table is aggregated from a temp directory every process in the run's tree
 * writes; one file still being written (a `taskd` or a racer a suite spawns and kills)
 * aborts the summary. The run then prints no table, `# fail 0`, and exits 1 — the red that
 * failed the v0.4.0 release twice (run `46663205146`, job `check (24)`).
 *
 * The per-tree gate (`test/core/coverage-gate.test.mjs`) already re-measures its *nested*
 * runs. This is the same policy for the *outer* run, whose exit code nothing inside the
 * suite can retry: a run that printed no table is a failed **measurement**, so it is asked
 * again rather than reported as a coverage shortfall. A table (with any exit code) and a
 * run whose tests failed are returned untouched — the suite, the thresholds and the fail-0
 * rule are unchanged, and this script restates no number: the floors live once, in
 * `package.json`'s `test:coverage` script.
 *
 * A second run with no table is a real failed measurement: it is printed with the
 * reporter's own warning and exits non-zero, never as a below-threshold red.
 *
 *   node scripts/verify/coverage.mjs      # exit 0 when the suite and its table are produced
 *
 * Node builtins only; no network, no dependencies.
 */

import { spawnSync } from "node:child_process";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { isEntryPoint } from "../../src/foundation/entry-guard.mjs";
import { npmSpawnSpec } from "../../src/foundation/fs-atomic.mjs";
import {
  MAX_ATTEMPTS,
  classifyCoverageRun,
  noTableReason,
  shouldRemeasure,
} from "./lib/coverage-policy.mjs";

/** Repository root, resolved from this file (`scripts/verify/`). */
export const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../..");

/**
 * The nested run's capture limit. `spawnSync` stops at 1 MiB by default and returns a
 * truncated buffer; the coverage table is the last thing the run prints, so a cut capture
 * and "no table" would look identical. The gate uses the same explicit limit.
 */
const OUTPUT_LIMIT = 64 * 1024 * 1024;

/** Where the wrapper reports; injectable so the policy can be tested without a console. */
export const defaultOut = {
  /** @param {string} text raw run output, replayed verbatim */
  write: (text) => process.stdout.write(text),
  /** @param {string} line one diagnostic line, no trailing newline */
  warn: (line) => process.stderr.write(`${line}\n`),
};

/**
 * Run the project's own coverage command. The floors and the trees stay in `package.json`;
 * this only supplies the process wrapper.
 *
 * @param {{cwd?: string, env?: NodeJS.ProcessEnv, command?: string, args?: string[]}} [options]
 * @returns {{status: number, output: string}}
 */
export function runNpmCoverage(options = {}) {
  const {
    cwd = ROOT,
    env = process.env,
    command,
    args = ["run", "test:coverage"],
  } = options;
  const spec =
    command === undefined
      ? npmSpawnSpec(args, { env })
      : { command, args, options: {} };
  const result = spawnSync(spec.command, spec.args, {
    cwd,
    env,
    encoding: "utf8",
    maxBuffer: OUTPUT_LIMIT,
    ...spec.options,
  });
  return {
    status: Number.isInteger(result.status) ? /** @type {number} */ (result.status) : 1,
    output: `${result.stdout ?? ""}${result.stderr ?? ""}`,
  };
}

/**
 * Measure the outer run, re-measuring once when it printed no table.
 *
 * @param {{
 *   runOnce?: () => {status?: unknown, output?: unknown},
 *   maxAttempts?: number,
 *   out?: {write: (text: string) => void, warn: (line: string) => void},
 * }} [options]
 * @returns {{status: number, attempts: Array<ReturnType<typeof classifyCoverageRun>>}}
 */
export function runOuterCoverage(options = {}) {
  const { runOnce = runNpmCoverage, maxAttempts = MAX_ATTEMPTS, out = defaultOut } = options;
  const attempts = [];

  for (let index = 1; index <= maxAttempts; index += 1) {
    const attempt = classifyCoverageRun(runOnce());
    attempts.push(attempt);

    if (!shouldRemeasure(attempt)) {
      // A table (clean or a real shortfall) or failing tests: the run's own verdict stands.
      out.write(attempt.output);
      return { status: attempt.status, attempts };
    }

    if (index < maxAttempts) {
      out.warn(
        `coverage: attempt ${index} of ${maxAttempts} printed no table — re-measuring: ` +
          `${noTableReason(attempt)}`,
      );
    }
  }

  const last = attempts[attempts.length - 1];
  out.warn(
    `coverage: FAILED MEASUREMENT after ${attempts.length} attempts — no coverage table ` +
      `was printed, so no threshold was evaluated: ${noTableReason(last)}`,
  );
  out.write(last.output);
  return { status: last.status === 0 ? 1 : last.status, attempts };
}

if (isEntryPoint(import.meta.url)) {
  // `process.exitCode`, not `process.exit()`: the replayed TAP output is written to a pipe
  // in CI, and an immediate exit can truncate a write that has not drained yet.
  process.exitCode = runOuterCoverage().status;
}
