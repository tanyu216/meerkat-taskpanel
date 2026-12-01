/**
 * A coverage-runner fixture: it poisons the enclosing coverage aggregation.
 *
 * `NODE_V8_COVERAGE` is the directory the enclosing `node --test` run aggregates. Every
 * process in the run's tree writes there, so writing an empty file with the runner's own
 * name pattern makes `TestCoverage.summary()` throw exactly as a process caught mid-write
 * does — the failure the Node 24 CI leg sees: `# fail 0`, no coverage table, exit 1.
 *
 * `TP0547_POISON=once` poisons the first invocation only (a marker file records it), so a
 * re-measuring runner sees a clean second run; `TP0547_POISON=always` poisons every run.
 * Unset (the default) the fixture does nothing at all: Node's default test discovery
 * includes every file under `test/`, so a discovered run of this file is a passing no-op —
 * which is also what makes `TP0547_POISON=once` a full-suite reproduction of the CI red.
 */
import { existsSync, writeFileSync } from "node:fs";
import test from "node:test";

test("a passing test whose coverage file was truncated during the run", () => {
  const mode = process.env.TP0547_POISON;
  if (mode !== "once" && mode !== "always") return;

  const marker = process.env.TP0547_MARKER;
  if (mode === "once" && marker && existsSync(marker)) return;
  if (marker) writeFileSync(marker, "");

  const dir = process.env.NODE_V8_COVERAGE;
  // The runner only reads `coverage-<pid>-<13-digit timestamp>-<thread>.json`.
  if (dir) writeFileSync(`${dir}/coverage-4242-${Date.now()}-0.json`, "");
});
