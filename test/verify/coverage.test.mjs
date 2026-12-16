/**
 * Tests for `scripts/verify/coverage.mjs` — the outer coverage runner's re-measure policy.
 *
 * Node aggregates a coverage run's table from a directory every process in the tree writes,
 * so one file still being written (a `taskd` or a racer a suite spawns and kills) aborts the
 * whole summary: no table, `# fail 0`, exit 1. The per-tree gate re-measures its *nested*
 * runs; this wrapper is the same policy for the *outer* `npm run test:coverage` run, whose
 * exit code nothing inside the suite can retry.
 *
 * Two levels of proof, deliberately:
 *
 *   * the policy cases inject a runner, so every branch (clean, healed, still blind, a real
 *     threshold miss, a real test failure) is pinned without running a suite;
 *   * the integration cases drive the **real** `node --test` coverage runner over
 *     `test/fixtures/coverage-runner/poison-entry.mjs`, so the classification is proven against
 *     Node's own warning and exit code on the runtime CI uses, not against a fixture of
 *     our own invention.
 */

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFileSync, readdirSync } from "node:fs";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { after, describe, it } from "node:test";

import { ROOT, runOuterCoverage } from "../../scripts/verify/coverage.mjs";
import { COVERAGE_INCLUDES, buildCoverageArgs, runCoverage } from "../../scripts/verify/run-coverage.mjs";
import {
  MAX_ATTEMPTS,
  classifyCoverageRun,
  discardNestedCoverageEnv,
  nestedCoverageEnv,
  shouldRemeasure,
} from "../../scripts/verify/lib/coverage-policy.mjs";

const TABLE = [
  "# start of coverage report",
  "# ----------------------------------------------------------",
  "# file      | line % | branch % | funcs % | uncovered lines",
  "# ----------------------------------------------------------",
  "# a.mjs     |  91.30 |   80.00  |  100.00 | 12-13",
  "# ----------------------------------------------------------",
  "# all files |  91.30 |   80.00  |  100.00 |",
  "# end of coverage report",
].join("\n");

const WARNING =
  "# Warning: Could not report code coverage. Error [ERR_OPERATION_FAILED]: " +
  "Operation failed: coverage file is empty: /tmp/node-coverage-abc/coverage-4242-1796136312983-0.json";

const SUMMARY = ["# tests 12", "# pass 12", "# fail 0"].join("\n");

/** A blind run: the reporter warned, no table was printed, and no test failed. */
const BLIND = [WARNING, SUMMARY].join("\n");

/** A runner that replays `results`, repeating the last one forever, and records the calls. */
function fakeRunner(results) {
  const calls = [];
  const runOnce = () => {
    const result = results[Math.min(calls.length, results.length - 1)];
    calls.push(result);
    return result;
  };
  return { calls, runOnce };
}

/** Collects what the wrapper prints, in order, with the stream it used. */
function collector() {
  const writes = [];
  return {
    writes,
    write: (text) => writes.push(["out", text]),
    warn: (text) => writes.push(["warn", text]),
    warnings: () => writes.filter(([stream]) => stream === "warn").map(([, text]) => text).join("\n"),
    output: () => writes.filter(([stream]) => stream === "out").map(([, text]) => text).join(""),
  };
}

describe("coverage runner policy", () => {
  it("reads a table, a failed-measurement warning and the fail count out of TAP", () => {
    const clean = classifyCoverageRun({ status: 0, output: `${TABLE}\n${SUMMARY}` });
    assert.equal(clean.hasTable, true);
    assert.equal(clean.failCount, 0);
    assert.equal(clean.warning, null);

    const blind = classifyCoverageRun({ status: 1, output: BLIND });
    assert.equal(blind.hasTable, false);
    assert.equal(blind.failCount, 0);
    assert.match(blind.warning, /Could not report code coverage/);

    // The spec reporter prefixes the same lines with `ℹ `; the policy sees through it.
    const spec = classifyCoverageRun({
      status: 1,
      output: ["ℹ Warning: Could not report code coverage. Error [ERR_OPERATION_FAILED]: x", "ℹ fail 0"].join("\n"),
    });
    assert.match(spec.warning, /Could not report code coverage/);
    assert.equal(spec.failCount, 0);
  });

  it("re-measures a table-less run, and never a table or a run with failing tests", () => {
    assert.equal(shouldRemeasure(classifyCoverageRun({ status: 1, output: BLIND })), true);
    // A threshold miss prints its table: that is a real red, not a failed measurement.
    assert.equal(
      shouldRemeasure(classifyCoverageRun({ status: 1, output: `${TABLE}\n# fail 0` })),
      false,
    );
    // Failing tests are the red; a retry cannot change them.
    assert.equal(
      shouldRemeasure(classifyCoverageRun({ status: 1, output: `${WARNING}\n# fail 3` })),
      false,
    );
  });

  it("believes a table on the first attempt and never re-measures", () => {
    const runner = fakeRunner([{ status: 0, output: `${TABLE}\n${SUMMARY}` }]);
    const out = collector();
    const result = runOuterCoverage({ runOnce: runner.runOnce, out });

    assert.equal(result.status, 0);
    assert.equal(result.attempts.length, 1);
    assert.deepEqual(runner.calls.length, 1);
    assert.match(out.output(), /all files/);
    assert.equal(out.warnings(), "");
  });

  it("re-measures once when the first run printed no table, and takes the second run", () => {
    const runner = fakeRunner([
      { status: 1, output: BLIND },
      { status: 0, output: `${TABLE}\n${SUMMARY}` },
    ]);
    const out = collector();
    const result = runOuterCoverage({ runOnce: runner.runOnce, out });

    assert.equal(result.status, 0);
    assert.equal(result.attempts.length, MAX_ATTEMPTS);
    assert.equal(result.attempts[0].hasTable, false);
    assert.equal(result.attempts[1].hasTable, true);
    assert.match(out.warnings(), /attempt 1 of 2 printed no table — re-measuring/);
    assert.match(out.warnings(), /Could not report code coverage/);
  });

  it("reports a still-missing table as a named failed measurement, never as a shortfall", () => {
    const runner = fakeRunner([{ status: 1, output: BLIND }]);
    const out = collector();
    const result = runOuterCoverage({ runOnce: runner.runOnce, out });

    assert.equal(result.status, 1);
    assert.equal(result.attempts.length, MAX_ATTEMPTS);
    assert.equal(runner.calls.length, MAX_ATTEMPTS);
    assert.match(out.warnings(), /FAILED MEASUREMENT after 2 attempts/);
    assert.match(out.warnings(), /no threshold was evaluated/);
    assert.match(out.warnings(), /Could not report code coverage/);
    assert.doesNotMatch(out.warnings(), /below|does not meet/i);
    // The raw run is replayed so the failure can be read, but there is no table in it.
    assert.doesNotMatch(out.output(), /all files/);
  });

  it("returns a threshold miss and a failing test run untouched, without a retry", () => {
    const shortfall = fakeRunner([{ status: 1, output: `${TABLE}\n# fail 0` }]);
    const shortfallOut = collector();
    const shortfallResult = runOuterCoverage({ runOnce: shortfall.runOnce, out: shortfallOut });
    assert.equal(shortfallResult.status, 1);
    assert.equal(shortfall.calls.length, 1);
    assert.equal(shortfallOut.warnings(), "");

    const failing = fakeRunner([{ status: 1, output: `${WARNING}\n# tests 12\n# fail 3` }]);
    const failingOut = collector();
    const failingResult = runOuterCoverage({ runOnce: failing.runOnce, out: failingOut });
    assert.equal(failingResult.status, 1);
    assert.equal(failing.calls.length, 1);
    assert.equal(failingOut.warnings(), "");
  });

  it("re-measures a zero-status run that still printed no table", () => {
    const runner = fakeRunner([
      { status: 0, output: "# tests 1\n# fail 0" },
      { status: 0, output: `${TABLE}\n${SUMMARY}` },
    ]);
    const out = collector();
    const result = runOuterCoverage({ runOnce: runner.runOnce, out });
    assert.equal(result.status, 0);
    assert.equal(runner.calls.length, 2);
  });
});

describe("nested coverage isolation", () => {
  const tempDirs = [];
  after(async () => {
    await Promise.all(tempDirs.map((dir) => rm(dir, { recursive: true, force: true })));
  });

  const FIXTURE = "test/fixtures/coverage-runner/poison-entry.mjs";

  /** What a child process sees as `NODE_V8_COVERAGE` under `env`. */
  function childCoverageDir(env) {
    const result = spawnSync(
      process.execPath,
      ["-e", "process.stdout.write(process.env.NODE_V8_COVERAGE ?? '')"],
      { encoding: "utf8", env },
    );
    return result.stdout.trim();
  }

  it("sets an explicit directory, because a deleted key re-propagates the outer one", () => {
    // The trap the gate fell into: `child_process` force-copies the parent's
    // NODE_V8_COVERAGE when the caller's env omits the key, so deleting it does not isolate.
    const deleted = { ...process.env };
    delete deleted.NODE_V8_COVERAGE;
    assert.equal(childCoverageDir(deleted), process.env.NODE_V8_COVERAGE ?? "");

    // The fix: an explicit key survives, and it is not the outer run's directory.
    const env = nestedCoverageEnv();
    try {
      assert.notEqual(env.NODE_V8_COVERAGE, process.env.NODE_V8_COVERAGE ?? "");
      assert.equal(childCoverageDir(env), env.NODE_V8_COVERAGE);
      assert.equal(env.NODE_TEST_CONTEXT, undefined);
    } finally {
      discardNestedCoverageEnv(env);
    }
  });

  it("keeps a nested run's poisoned files in its own coverage directory", async () => {
    const dir = await mkdtemp(join(tmpdir(), "meerkat-taskpanel-nested-"));
    tempDirs.push(dir);
    const env = nestedCoverageEnv({
      ...process.env,
      TP0547_POISON: "always",
      TP0547_MARKER: join(dir, "poisoned"),
    });
    tempDirs.push(env.NODE_V8_COVERAGE);

    const result = spawnSync(
      process.execPath,
      [
        "--test",
        "--test-reporter=tap",
        "--experimental-test-coverage",
        `--test-coverage-include=${FIXTURE}`,
        "--test-coverage-lines=0",
        "--test-coverage-branches=0",
        "--test-coverage-functions=0",
        FIXTURE,
      ],
      { cwd: ROOT, encoding: "utf8", env, maxBuffer: 64 * 1024 * 1024 },
    );
    const output = `${result.stdout ?? ""}${result.stderr ?? ""}`;
    assert.notEqual(result.status, 0, "the nested run must really have lost its table");
    assert.match(output, /Could not report code coverage/);

    // The nested run's files — the truncated one included — are copied to the throwaway
    // directory named in its environment, which is not the directory of the run that
    // started it (the previous case pins that the child sees exactly this value).
    assert.ok(
      readdirSync(env.NODE_V8_COVERAGE).some((name) => name.startsWith("coverage-4242-")),
      "the nested run's files must be copied to its own coverage directory",
    );
  });

  it("does not copy a nested run's files into the parent coverage directory", async () => {
    // The old `childEnv()` deleted the key, so the nested run adopted the parent's
    // directory and copied its poison there. Reproduce that shape in a controlled outer
    // run: it finishes by copying its temp-directory files into `outerDir`; the nested
    // poison must not be among them.
    const dir = await mkdtemp(join(tmpdir(), "meerkat-taskpanel-outer-"));
    tempDirs.push(dir);
    const outerDir = join(dir, "outer");
    await mkdir(outerDir);
    const policyUrl = new URL(
      "../../scripts/verify/lib/coverage-policy.mjs",
      import.meta.url,
    ).href;
    const probe = join(dir, "outer-probe.fixture.mjs");
    await writeFile(
      probe,
      [
        'import { spawnSync } from "node:child_process";',
        'import test from "node:test";',
        `import { nestedCoverageEnv, discardNestedCoverageEnv } from ${JSON.stringify(policyUrl)};`,
        'test("spawn a nested coverage run over the poisoning fixture", () => {',
        '  const env = nestedCoverageEnv({',
        "    ...process.env,",
        '    TP0547_POISON: "always",',
        `    TP0547_MARKER: ${JSON.stringify(join(dir, "poisoned"))},`,
        "  });",
        "  // Snapshot it: on a regression `child_process` mutates the passed env object to",
        "  // force-propagate the parent directory, and discarding that would delete it.",
        "  const throwaway = env.NODE_V8_COVERAGE;",
        "  try {",
        "    spawnSync(process.execPath, [",
        '      "--test", "--test-reporter=tap", "--experimental-test-coverage",',
        `      "--test-coverage-include=${FIXTURE}",`,
        '      "--test-coverage-lines=0", "--test-coverage-branches=0", "--test-coverage-functions=0",',
        `      ${JSON.stringify(FIXTURE)},`,
        `    ], { cwd: ${JSON.stringify(ROOT)}, env, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });`,
        "  } finally {",
        "    discardNestedCoverageEnv({ NODE_V8_COVERAGE: throwaway });",
        "  }",
        "});",
        "",
      ].join("\n"),
    );

    // This probe runner must not look like a test child, or Node refuses the nested run.
    const outerEnv = { ...process.env, NODE_V8_COVERAGE: outerDir };
    for (const key of ["NODE_TEST_CONTEXT", "NODE_OPTIONS"]) delete outerEnv[key];
    const result = spawnSync(
      process.execPath,
      ["--test", "--test-reporter=tap", "--experimental-test-coverage", probe],
      { cwd: ROOT, encoding: "utf8", maxBuffer: 64 * 1024 * 1024, env: outerEnv },
    );
    assert.equal(result.status, 0, `the outer probe run failed:\n${result.stdout}\n${result.stderr}`);

    // The parent run's own cleanup has finished and copied its files here.
    assert.ok(
      readdirSync(outerDir).length > 0,
      "the parent run must have produced coverage files (the probe is meaningful)",
    );
    assert.ok(
      !readdirSync(outerDir).some((name) => name.startsWith("coverage-4242-")),
      "the nested run must not copy its files into the parent coverage directory",
    );
  });
});

describe("coverage runner against the real Node test runner", () => {
  const tempDirs = [];
  after(async () => {
    await Promise.all(tempDirs.map((dir) => rm(dir, { recursive: true, force: true })));
  });

  const FIXTURE = "test/fixtures/coverage-runner/poison-entry.mjs";

  /** A runOnce that invokes the real runner over the poisoning fixture, from the repo root. */
  async function realRunner(mode) {
    const dir = await mkdtemp(join(tmpdir(), "meerkat-taskpanel-coverage-"));
    tempDirs.push(dir);
    const env = nestedCoverageEnv({
      ...process.env,
      TP0547_POISON: mode,
      TP0547_MARKER: join(dir, "poisoned"),
    });
    tempDirs.push(env.NODE_V8_COVERAGE);

    return () => {
      const result = spawnSync(
        process.execPath,
        [
          "--test",
          "--test-reporter=tap",
          "--experimental-test-coverage",
          `--test-coverage-include=${FIXTURE}`,
          "--test-coverage-lines=0",
          "--test-coverage-branches=0",
          "--test-coverage-functions=0",
          FIXTURE,
        ],
        { cwd: ROOT, encoding: "utf8", env, maxBuffer: 64 * 1024 * 1024 },
      );
      return { status: result.status ?? 1, output: `${result.stdout ?? ""}${result.stderr ?? ""}` };
    };
  }

  it("heals a first run whose aggregation lost its table, and exits 0", async () => {
    const out = collector();
    const result = runOuterCoverage({ runOnce: await realRunner("once"), out });

    assert.equal(result.attempts.length, 2);
    assert.equal(result.attempts[0].hasTable, false);
    // Node words the same failed collection differently: `coverage file is empty` on 24,
    // `Unexpected end of JSON input` on 22. The reporter's signature is the stable part.
    assert.match(result.attempts[0].warning, /Could not report code coverage/);
    assert.equal(result.attempts[1].hasTable, true);
    assert.equal(result.status, 0);
    assert.match(out.warnings(), /re-measuring/);
  });

  it("names a persistent missing table as a failed measurement, not a shortfall", async () => {
    const out = collector();
    const result = runOuterCoverage({ runOnce: await realRunner("always"), out });

    assert.equal(result.attempts.length, 2);
    assert.equal(result.attempts[1].hasTable, false);
    assert.equal(result.status, 1);
    assert.match(out.warnings(), /FAILED MEASUREMENT after 2 attempts/);
    assert.match(out.warnings(), /Could not report code coverage/);
    assert.doesNotMatch(out.warnings(), /below|does not meet/i);
  });
});

describe("cross-platform test:coverage script (Windows cmd.exe quoting)", () => {
  it("keeps thresholds in package.json without single-quoted globs that break cmd.exe", () => {
    const pkg = JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8"));
    const script = pkg.scripts["test:coverage"];
    assert.equal(typeof script, "string");
    assert.doesNotMatch(script, /'/, "package.json test:coverage must not use single quotes (cmd.exe passes them literally)");
    assert.match(script, /scripts\/verify\/run-coverage\.mjs/);
    assert.match(script, /--lines=80/);
    assert.match(script, /--branches=80/);
    assert.match(script, /--functions=80/);
  });

  it("builds unquoted Node coverage args for all four covered trees", () => {
    const args = buildCoverageArgs(["--lines=80", "--branches=80", "--functions=80"]);
    assert.deepEqual(args, [
      "--test",
      "--test-reporter=tap",
      "--experimental-test-coverage",
      ...COVERAGE_INCLUDES.map((pattern) => `--test-coverage-include=${pattern}`),
      "--test-coverage-lines=80",
      "--test-coverage-branches=80",
      "--test-coverage-functions=80",
    ]);
    for (const arg of args) {
      assert.equal(arg.includes("'"), false, `coverage arg must not contain literal single quotes: ${arg}`);
    }
  });

  it("spawns process.execPath directly without a shell and forwards positional test paths", () => {
    const calls = [];
    const status = runCoverage(["--lines=80", "--branches=80", "--functions=80", "test/foundation/log.test.mjs"], {
      spawn: (command, args, opts) => {
        calls.push({ command, args, opts });
        return { status: 0 };
      },
    });
    assert.equal(status, 0);
    assert.equal(calls.length, 1);
    assert.equal(calls[0].command, process.execPath);
    assert.equal(calls[0].args.at(-1), "test/foundation/log.test.mjs");
    assert.equal(calls[0].opts.shell, undefined);
  });
});
