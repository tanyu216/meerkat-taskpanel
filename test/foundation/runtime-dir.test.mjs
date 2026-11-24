/**
 * The loop's runtime directory and the local git exclude.
 *
 * `.meerkat/` is the loop's state, not the project's source. When the project
 * does not version it, the first card write hides the whole directory in the
 * clone's `info/exclude` — local, never committed — so the board's own export
 * cannot make `git status` dirty. A project that tracks any path under it chose
 * otherwise, and the exclude is skipped.
 *
 * The git half is a command runner injected into the module; the excluded file
 * is real, in a temp "common dir", so the append is asserted on disk.
 */

import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, beforeEach, describe, it } from "node:test";

import {
  ensureRuntimeExcluded,
  resetRuntimeExcludeCache,
  runtimeProjectDir,
} from "../../src/foundation/runtime-dir.mjs";

const OK = (stdout = "") => ({ status: 0, stdout, stderr: "" });
const FAIL = (stderr = "boom", status = 1) => ({ status, stdout: "", stderr });

const dirs = [];
function tempDir() {
  const dir = mkdtempSync(join(tmpdir(), "tp-runtime-dir-"));
  dirs.push(dir);
  return dir;
}
after(() => {
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
});
beforeEach(() => resetRuntimeExcludeCache());

/** A runner that answers by the joined argv; `common` is the repo's .git dir. */
function recorder(common, responses = []) {
  const calls = [];
  const run = (cmd, argv) => {
    calls.push({ cmd, argv });
    const key = `${cmd} ${argv.join(" ")}`;
    for (const [match, result] of responses) {
      if (key.includes(match)) return typeof result === "function" ? result() : result;
    }
    return OK("");
  };
  return { run, calls, common };
}

function excludeText(common) {
  try {
    return readFileSync(join(common, "info", "exclude"), "utf8");
  } catch {
    return null;
  }
}

describe("runtime-dir — the path the card write names", () => {
  it("derives the project directory only from the loop's own brief path", () => {
    assert.equal(runtimeProjectDir("/p/.meerkat/TP-1/card.md"), "/p");
    assert.equal(runtimeProjectDir("/p/sub/.meerkat/TP-1/card.md"), "/p/sub");
    assert.equal(runtimeProjectDir("/p/.meerkat/TP-1/plan.md"), null, "only card.md is the writer's");
    assert.equal(runtimeProjectDir("/p/cards/TP-1/card.md"), null, "a plain export target is not the brief");
    assert.equal(runtimeProjectDir("/p/.meerkat/card.md"), null, "no task directory");
    assert.equal(runtimeProjectDir(""), null);
  });
});

describe("runtime-dir — the local exclude", () => {
  it("appends the whole .meerkat/ directory once", () => {
    const project = tempDir();
    const common = join(project, ".git");
    mkdirSync(common, { recursive: true });
    const { run, calls } = recorder(common, [
      ["rev-parse --show-toplevel", OK(`${project}\n`)],
      ["ls-files -- .meerkat", OK("")],
      ["check-ignore -q .meerkat", FAIL("", 1)],
      ["rev-parse --path-format=absolute --git-common-dir", OK(`${common}\n`)],
    ]);
    const result = ensureRuntimeExcluded({ projectDir: project, run });
    assert.equal(result.ok, true);
    assert.equal(result.added, true);
    assert.equal(result.pattern, ".meerkat/");
    assert.equal(excludeText(common), ".meerkat/\n");
    assert.ok(calls.some((call) => call.argv.includes("--path-format=absolute")));
  });

  it("is idempotent, and appends past a file without a trailing newline", () => {
    const project = tempDir();
    const common = join(project, ".git");
    mkdirSync(join(common, "info"), { recursive: true });
    writeFileSync(join(common, "info", "exclude"), "# keep me");
    const { run } = recorder(common, [
      ["rev-parse --show-toplevel", OK(`${project}\n`)],
      ["ls-files -- .meerkat", OK("")],
      ["check-ignore -q .meerkat", FAIL("", 1)],
      ["rev-parse --path-format=absolute --git-common-dir", OK(`${common}\n`)],
    ]);
    assert.equal(ensureRuntimeExcluded({ projectDir: project, run }).added, true);
    assert.equal(excludeText(common), "# keep me\n.meerkat/\n");
    resetRuntimeExcludeCache();
    const second = ensureRuntimeExcluded({ projectDir: project, run });
    assert.equal(second.added, false);
    assert.equal(second.reason, "excluded");
    assert.equal(excludeText(common), "# keep me\n.meerkat/\n", "no second line");
  });

  it("skips a project that tracks any .meerkat/ path", () => {
    const project = tempDir();
    const common = join(project, ".git");
    mkdirSync(common, { recursive: true });
    const { run } = recorder(common, [
      ["rev-parse --show-toplevel", OK(`${project}\n`)],
      ["ls-files -- .meerkat", OK(".meerkat/TP-1/card.md\n")],
    ]);
    const result = ensureRuntimeExcluded({ projectDir: project, run });
    assert.equal(result.added, false);
    assert.equal(result.reason, "tracked");
    assert.equal(excludeText(common), null, "the project's choice is respected");
  });

  it("skips an already ignored directory and a non-repository directory", () => {
    const project = tempDir();
    const common = join(project, ".git");
    mkdirSync(common, { recursive: true });
    const ignored = recorder(common, [
      ["rev-parse --show-toplevel", OK(`${project}\n`)],
      ["ls-files -- .meerkat", OK("")],
      ["check-ignore -q .meerkat", OK("")],
    ]);
    assert.equal(ensureRuntimeExcluded({ projectDir: project, run: ignored.run }).reason, "ignored");

    resetRuntimeExcludeCache();
    const notGit = recorder(common, [["rev-parse --show-toplevel", FAIL("not a repo", 128)]]);
    assert.equal(ensureRuntimeExcluded({ projectDir: project, run: notGit.run }).reason, "not-git");
  });

  it("prefixes the pattern when the project is a subdirectory of its repository", () => {
    const repo = tempDir();
    const common = join(repo, ".git");
    mkdirSync(common, { recursive: true });
    const project = join(repo, "sub");
    mkdirSync(project, { recursive: true });
    const { run } = recorder(common, [
      ["rev-parse --show-toplevel", OK(`${repo}\n`)],
      ["ls-files -- .meerkat", OK("")],
      ["check-ignore -q .meerkat", FAIL("", 1)],
      ["rev-parse --path-format=absolute --git-common-dir", OK(`${common}\n`)],
    ]);
    const result = ensureRuntimeExcluded({ projectDir: project, run });
    assert.equal(result.added, true);
    assert.equal(result.pattern, "sub/.meerkat/", "repo-root-relative");
    assert.equal(excludeText(common), "sub/.meerkat/\n");
  });

  it("is best-effort: a write failure is reported, never thrown", () => {
    const project = tempDir();
    const common = join(project, ".git");
    mkdirSync(common, { recursive: true });
    const { run } = recorder(common, [
      ["rev-parse --show-toplevel", OK(`${project}\n`)],
      ["ls-files -- .meerkat", OK("")],
      ["check-ignore -q .meerkat", FAIL("", 1)],
      ["rev-parse --path-format=absolute --git-common-dir", OK(`${common}\n`)],
    ]);
    const result = ensureRuntimeExcluded({
      projectDir: project,
      run,
      appendFile: () => {
        throw new Error("read-only file system");
      },
    });
    assert.equal(result.ok, false);
    assert.match(result.error, /read-only/);
  });
});

describe("writeCardFile — the brief write owns the exclude", () => {
  it("adds the exclude for the brief path and leaves a custom --out alone", async () => {
    const { writeCardFile } = await import("../../src/cli/watch-core.mjs");
    const project = tempDir();
    const common = join(project, ".git");
    mkdirSync(common, { recursive: true });
    const responses = [
      ["rev-parse --show-toplevel", OK(`${project}\n`)],
      ["ls-files -- .meerkat", OK("")],
      ["check-ignore -q .meerkat", FAIL("", 1)],
      ["rev-parse --path-format=absolute --git-common-dir", OK(`${common}\n`)],
    ];
    const brief = join(project, ".meerkat", "TP-1", "card.md");
    const written = writeCardFile(brief, "# Card\n", { run: recorder(common, responses).run });
    assert.equal(written.changed, true);
    assert.equal(written.exclude.added, true);
    assert.equal(readFileSync(brief, "utf8"), "# Card\n");
    assert.equal(excludeText(common), ".meerkat/\n");

    resetRuntimeExcludeCache();
    const custom = join(project, "cards", "card.md");
    mkdirSync(join(project, "cards"), { recursive: true });
    const plain = writeCardFile(custom, "# Plain\n", { run: recorder(common, responses).run });
    assert.equal(plain.exclude, null, "a custom target is not the loop's brief");
  });
});
