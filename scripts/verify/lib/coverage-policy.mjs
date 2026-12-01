/**
 * The shared vocabulary of a **failed coverage measurement**.
 *
 * Node's test runner builds the coverage table by `JSON.parse`-ing every `coverage-*.json`
 * in the run's temp directory. Every process in the run's tree writes there — including the
 * real `taskd`s and racers the CLI and concurrency suites spawn and kill — so one file still
 * being written (or left truncated) aborts the *whole* aggregation. The runner then prints
 *
 *   `Warning: Could not report code coverage. … coverage file is empty: …`
 *
 * with **no table** and exits non-zero, while the same run reports `# fail 0`. That is a
 * failed *measurement*, not a failed bar.
 *
 * The busiest exposure is `src/core/commands` (measured: 32 coverage files for 14 test files
 * — `test/concurrency/**` starts `node -e` claim racers and a real `taskd`), then `src/cli` /
 * `src/server` via the `taskctl`/`taskd` harness. The recorded partial writes are whole pages
 * (offsets 8192, 12288, 49152), i.e. a file caught mid-write, which is why the red is
 * load-dependent and clears on a second run. The same failure reds the release run
 * `46663205146` twice with `# fail 0`.
 *
 * Two callers share this vocabulary and must agree on it:
 *
 *   * the per-tree gate (`test/core/coverage-gate.test.mjs`) re-measures its nested run;
 *   * the outer runner (`scripts/verify/coverage.mjs`) re-measures `npm run test:coverage`
 *     for the Node 24 CI leg, whose exit code nothing inside the suite can retry.
 *
 * `nestedCoverageEnv` is the other half: it keeps a nested run's files out of the outer run's
 * aggregation in the first place (see its comment — deleting `NODE_V8_COVERAGE` does the
 * opposite of what it looks like).
 */

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

/** How many times a run is measured before its answer is believed. */
export const MAX_ATTEMPTS = 2;

/** Node's own signature for a coverage *collection* failure, not a coverage *shortfall*. */
export const COVERAGE_REPORTER_FAILED = /Warning: Could not report code coverage\./;

/**
 * Node's test reporter prefixes every line of captured output with `ℹ ` (or a `# ` TAP
 * marker). The coverage table has to be read through that.
 *
 * @param {string} line
 */
export function stripReporterMarker(line) {
  return line.replace(/^\s*(?:[ℹ✔✖﹣│]+|#)\s?/, "");
}

/**
 * The reporter's own words for a failed collection, from the first line that carries them.
 *
 * @param {string} output
 * @returns {string|null}
 */
export function firstReporterWarning(output) {
  const warned = output
    .split("\n")
    .map(stripReporterMarker)
    .find((line) => COVERAGE_REPORTER_FAILED.test(line));
  return warned ? warned.trim() : null;
}

/**
 * One line saying why an attempt produced no table — the reporter's own words when it
 * spoke, the exit status when it did not.
 *
 * @param {{status: number, output: string}} attempt
 * @returns {string}
 */
export function noTableReason(attempt) {
  return (
    firstReporterWarning(attempt.output) ??
    `the run exited ${attempt.status} without printing a coverage table`
  );
}

/**
 * Classify one captured coverage run.
 *
 * `hasTable` is the question the runner exists to answer: did this run print a coverage
 * table at all? `failCount` is the top-level TAP/spec summary's failing-test count (the
 * last match wins, so nested output cannot shadow it). `warning` is the collection failure
 * when the reporter spoke.
 *
 * @param {{status?: unknown, output?: unknown}} run
 * @returns {{status: number, output: string, hasTable: boolean, failCount: number|null, warning: string|null}}
 */
export function classifyCoverageRun(run) {
  const status = Number.isInteger(run?.status) ? /** @type {number} */ (run.status) : 1;
  const output = typeof run?.output === "string" ? run.output : "";
  const lines = output.split("\n");

  // The table's last row is `all files`; a report is present only when that row is.
  const hasTable = lines.some((line) => /^all files\s*\|/.test(stripReporterMarker(line)));

  let failCount = null;
  for (const line of lines) {
    const match = /^(?:# |ℹ )?fail (\d+)\s*$/.exec(line);
    if (match) failCount = Number.parseInt(match[1], 10);
  }

  return { status, output, hasTable, failCount, warning: firstReporterWarning(output) };
}

/**
 * Should this attempt be measured again?
 *
 * Only a run that printed **no table** is a failed measurement. A table with a failing
 * exit is a real threshold miss, and a run whose tests failed is a real red — retrying
 * either would waste a second full suite and could mask it.
 *
 * @param {{hasTable: boolean, failCount: number|null}} attempt
 * @returns {boolean}
 */
export function shouldRemeasure(attempt) {
  if (attempt.hasTable) return false;
  return !(typeof attempt.failCount === "number" && attempt.failCount > 0);
}

/**
 * The environment for a **nested coverage run**, isolated from the run that started it.
 *
 * A `node --test` started from inside a `node --test` is refused outright ("run() is being
 * called recursively"), so the marker variables that identify this process as a test child
 * are removed. `NODE_V8_COVERAGE` is *not* one of them, and deleting it is the trap:
 * `child_process` force-propagates the parent's `NODE_V8_COVERAGE` whenever the caller's env
 * lacks the key (`copyProcessEnvToEnv` in Node's `internal/child_process`). A deleted key
 * therefore makes the nested runner adopt the **outer** coverage directory as its
 * `originalCoverageDirectory`, and at cleanup it copies every file it produced — including a
 * truncated `coverage-*.json` a killed child left behind — into that directory. The outer
 * aggregator then reads the bad file and throws: no table, `# fail 0`, exit 1.
 *
 * Pointing the key at a fresh throwaway directory instead satisfies the propagation, and the
 * nested run's files land there, outside the outer run's aggregation. The caller disposes of
 * it with {@link discardNestedCoverageEnv}.
 *
 * @param {NodeJS.ProcessEnv} [env]
 * @returns {NodeJS.ProcessEnv}
 */
export function nestedCoverageEnv(env = process.env) {
  const copy = { ...env };
  for (const key of ["NODE_TEST_CONTEXT", "NODE_OPTIONS"]) delete copy[key];
  copy.NODE_V8_COVERAGE = mkdtempSync(join(tmpdir(), "meerkat-coverage-nested-"));
  return copy;
}

/**
 * Remove the throwaway coverage directory {@link nestedCoverageEnv} created.
 *
 * @param {NodeJS.ProcessEnv} env
 */
export function discardNestedCoverageEnv(env) {
  const dir = env?.NODE_V8_COVERAGE;
  if (typeof dir === "string" && dir !== "") {
    rmSync(dir, { recursive: true, force: true });
  }
}
