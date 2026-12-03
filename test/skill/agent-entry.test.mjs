/**
 * `skills/coding-init/scripts/agent-entry.mjs` — the scenario pointers in the agent entry.
 *
 * The scenario directory is the inventory; the entry carries one line per file, and that
 * line's summary is the file's own `Applies to:` line, so the summary has one source and
 * the check can prove it. The script prints and verifies; it never writes the entry,
 * which the host's init step owns.
 *
 * Run with: node --test test/skill/agent-entry.test.mjs
 */

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { after, describe, it } from "node:test";

import {
  checkEntry,
  main,
  readScenarios,
  renderBlock,
} from "../../skills/coding-init/scripts/agent-entry.mjs";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const SCRIPT = join(ROOT, "skills", "coding-init", "scripts", "agent-entry.mjs");

const tempDirs = [];
function tempDir() {
  const dir = mkdtempSync(join(tmpdir(), "agent-entry-"));
  tempDirs.push(dir);
  return dir;
}
after(() => {
  for (const dir of tempDirs) rmSync(dir, { recursive: true, force: true });
});

/** A project with a scenario directory and, optionally, a CLAUDE.md. */
function project(files = {}, entry = null) {
  const root = tempDir();
  const dir = join(root, "docs", "agents", "review-scenarios");
  mkdirSync(dir, { recursive: true });
  for (const [name, body] of Object.entries(files)) writeFileSync(join(dir, name), body);
  if (entry !== null) writeFileSync(join(root, "CLAUDE.md"), entry);
  return { root, dir };
}

const SCENARIO = (summary) =>
  `# Scenario — x\n\n**Applies to:** ${summary}\n\n## Checks\n- the snapshot names the field\n\n` +
  "## Blocks APPROVE\n- none\n";

function run(args) {
  return spawnSync(process.execPath, [SCRIPT, ...args], { encoding: "utf8" });
}

describe("readScenarios", () => {
  it("reads every markdown file, sorted, with its Applies to line", () => {
    const { dir } = project({
      "meerkat-cli.md": SCENARIO("every card reviewed in this repository."),
      "evolution.md": SCENARIO("a `kind: evolution` card's synthesis review."),
      "notes.txt": "not a scenario",
    });
    const result = readScenarios(dir);
    assert.equal(result.ok, true);
    assert.deepEqual(
      result.files.map((file) => file.name),
      ["evolution.md", "meerkat-cli.md"],
    );
    assert.equal(result.files[0].summary, "a `kind: evolution` card's synthesis review.");
  });

  it("reports a file with no Applies to line instead of guessing a summary", () => {
    const { dir } = project({ "broken.md": "# Scenario\n\n## Checks\n- x\n" });
    const result = readScenarios(dir);
    assert.equal(result.ok, false);
    assert.match(result.problems.join("\n"), /broken\.md: missing an Applies to: line/);
  });

  it("treats a missing directory as no scenarios, not an error", () => {
    const result = readScenarios(join(tempDir(), "docs", "agents", "review-scenarios"));
    assert.equal(result.ok, true);
    assert.deepEqual(result.files, []);
  });
});

describe("renderBlock", () => {
  it("renders one bullet per file with the summary verbatim in backticks", () => {
    const { root, dir } = project({
      "meerkat-cli.md": SCENARIO("every card reviewed in this repository."),
      "evolution.md": SCENARIO("a `kind: evolution` card's synthesis review."),
    });
    const block = renderBlock(readScenarios(dir).files, root);
    assert.equal(
      block,
      [
        "- `docs/agents/review-scenarios/evolution.md` — a `kind: evolution` card's synthesis review.",
        "- `docs/agents/review-scenarios/meerkat-cli.md` — every card reviewed in this repository.",
      ].join("\n"),
    );
  });
});

describe("checkEntry", () => {
  it("passes when every file is named with its summary", () => {
    const { root, dir } = project({ "meerkat-cli.md": SCENARIO("every card reviewed in this repository.") });
    const entry = [
      "## Rules",
      "- `docs/agents/review-scenarios/meerkat-cli.md` — every card reviewed in this repository.",
    ].join("\n");
    assert.deepEqual(checkEntry(entry, readScenarios(dir).files, root).problems, []);
  });

  it("normalises whitespace, so a reflowed line still matches", () => {
    const { root, dir } = project({ "meerkat-cli.md": SCENARIO("every card reviewed in this repository.") });
    const entry = "- docs/agents/review-scenarios/meerkat-cli.md — every card   reviewed in this repository.";
    assert.deepEqual(checkEntry(entry, readScenarios(dir).files, root).problems, []);
  });

  it("fails a file the entry never names", () => {
    const { root, dir } = project({ "meerkat-cli.md": SCENARIO("every card reviewed in this repository.") });
    const result = checkEntry("## Rules\n- nothing here\n", readScenarios(dir).files, root);
    assert.match(result.problems.join("\n"), /not named: docs\/agents\/review-scenarios\/meerkat-cli\.md/);
  });

  it("fails a stale summary — the file's Applies to line is the source", () => {
    const { root, dir } = project({ "meerkat-cli.md": SCENARIO("every card reviewed in this repository.") });
    const entry = "- `docs/agents/review-scenarios/meerkat-cli.md` — only frontend cards.";
    const result = checkEntry(entry, readScenarios(dir).files, root);
    assert.match(result.problems.join("\n"), /summary differs: docs\/agents\/review-scenarios\/meerkat-cli\.md/);
  });

  it("fails an entry that names a file no longer in the directory", () => {
    const { root, dir } = project({});
    const entry = "- `docs/agents/review-scenarios/removed.md` — a stale pointer.";
    const result = checkEntry(entry, readScenarios(dir).files, root);
    assert.match(result.problems.join("\n"), /names a missing file: docs\/agents\/review-scenarios\/removed\.md/);
  });

  it("does not treat a directory-only mention as a scenario pointer", () => {
    const { root, dir } = project({ "meerkat-cli.md": SCENARIO("every card reviewed in this repository.") });
    const entry = [
      "Reviewer scenarios live in `docs/agents/review-scenarios/`.",
      "- `docs/agents/review-scenarios/meerkat-cli.md` — every card reviewed in this repository.",
    ].join("\n");
    assert.deepEqual(checkEntry(entry, readScenarios(dir).files, root).problems, []);
  });
});

describe("main", () => {
  it("--print emits the block and exits 0", () => {
    const { root } = project({ "meerkat-cli.md": SCENARIO("every card reviewed in this repository.") });
    const result = run(["--print", "--project", root]);
    assert.equal(result.status, 0, result.stderr);
    assert.equal(
      result.stdout.trim(),
      "- `docs/agents/review-scenarios/meerkat-cli.md` — every card reviewed in this repository.",
    );
  });

  it("--check passes on a synced entry and fails a drifted one", () => {
    const { root } = project({ "meerkat-cli.md": SCENARIO("every card reviewed in this repository.") }, [
      "- `docs/agents/review-scenarios/meerkat-cli.md` — every card reviewed in this repository.",
    ].join("\n"));
    const ok = run(["--check", "--project", root]);
    assert.equal(ok.status, 0, ok.stderr);
    assert.match(ok.stdout, /ok \(1 scenario/);

    writeFileSync(join(root, "CLAUDE.md"), "- a different line\n");
    const drift = run(["--check", "--project", root]);
    assert.equal(drift.status, 1);
    assert.match(drift.stderr, /not named:/);
  });

  it("checks every entry a host reads; a drifted AGENTS.md fails beside a synced CLAUDE.md", () => {
    const { root } = project({ "meerkat-cli.md": SCENARIO("every card reviewed in this repository.") }, [
      "- `docs/agents/review-scenarios/meerkat-cli.md` — every card reviewed in this repository.",
    ].join("\n"));
    writeFileSync(join(root, "AGENTS.md"), "- nothing\n");
    const result = run(["--check", "--project", root]);
    assert.equal(result.status, 1);
    assert.match(result.stderr, /AGENTS\.md: not named:/);
  });

  it("reports ok across both entries when both are in sync", () => {
    const entry = "- `docs/agents/review-scenarios/meerkat-cli.md` — every card reviewed in this repository.\n";
    const { root } = project(
      { "meerkat-cli.md": SCENARIO("every card reviewed in this repository.") },
      entry,
    );
    writeFileSync(join(root, "AGENTS.md"), entry);
    const result = run(["--check", "--project", root]);
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /across 2 entries/);
  });

  it("--check is the default and exits 3 when scenarios exist with no entry", () => {
    const { root } = project({ "meerkat-cli.md": SCENARIO("every card reviewed in this repository.") });
    const result = run(["--project", root]);
    assert.equal(result.status, 3);
    assert.match(result.stderr, /no CLAUDE\.md or AGENTS\.md/);
  });

  it("--check exits 0 when the project has no scenario directory", () => {
    const result = run(["--check", "--project", tempDir()]);
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /no project scenarios/);
  });

  it("rejects an unknown option with usage, exit 2", () => {
    const result = run(["--nope"]);
    assert.equal(result.status, 2);
    assert.match(result.stderr, /unknown option/);
  });

  it("is importable without running and prints usage on --help", () => {
    assert.equal(typeof main, "function");
    const result = run(["--help"]);
    assert.equal(result.status, 0);
    assert.match(result.stdout, /--print/);
  });
});
