/**
 * The atomic-replace discipline shared by the loop's brief exporter and the
 * CLI watchers.
 *
 * The two writers obtain markdown differently (a `taskctl export md` child vs.
 * the board's in-memory export) but must agree on the file contract: a unique
 * `.tmp.md` beside the target, an unchanged file left untouched, and no temp
 * left behind on any path.
 */

import assert from "node:assert/strict";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import test, { after, describe, it } from "node:test";

import { TASK_GC_META_FILE } from "../../src/foundation/card-brief.mjs";
import {
  cardTempPath,
  commitCardTemp,
  removeCardTemp,
  writeCardFileAtomic,
} from "../../src/foundation/card-write.mjs";

const dirs = [];
after(() => {
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
});

function tempDir() {
  const dir = mkdtempSync(join(tmpdir(), "tp-card-write-"));
  dirs.push(dir);
  return dir;
}

describe("card-write — cardTempPath", () => {
  it("names a unique .tmp.md beside the final file and creates nothing", () => {
    const dir = tempDir();
    const final = join(dir, "card.md");
    const first = cardTempPath(final);
    const second = cardTempPath(final);

    assert.match(basename(first), /^card\.[^.]+\.\w+\.\w+\.tmp\.md$/);
    assert.equal(dirname(first), dir);
    assert.notEqual(first, second, "two temps never collide");
    assert.equal(existsSync(first), false, "naming a path creates nothing");
  });
});

describe("card-write — commitCardTemp", () => {
  it("reports a producer that wrote no temp", () => {
    const dir = tempDir();
    const final = join(dir, "card.md");

    assert.deepEqual(commitCardTemp({ temp: join(dir, "missing.tmp.md"), final }), {
      ok: false,
      reason: "missing",
    });
    assert.equal(existsSync(final), false);
  });

  it("rejects an empty temp, removes it, and leaves the previous brief", () => {
    const dir = tempDir();
    const final = join(dir, "card.md");
    const temp = join(dir, "empty.tmp.md");
    writeFileSync(final, "old\n", "utf8");
    writeFileSync(temp, "", "utf8");

    assert.deepEqual(commitCardTemp({ temp, final }), { ok: false, reason: "empty" });
    assert.equal(existsSync(temp), false);
    assert.equal(readFileSync(final, "utf8"), "old\n");
  });

  it("renames the temp over a missing final", () => {
    const dir = tempDir();
    const final = join(dir, "card.md");
    const temp = join(dir, "new.tmp.md");
    writeFileSync(temp, "# Card\n", "utf8");

    assert.deepEqual(commitCardTemp({ temp, final }), { ok: true, path: final, changed: true });
    assert.equal(readFileSync(final, "utf8"), "# Card\n");
    assert.equal(existsSync(temp), false);
  });

  it("leaves a byte-identical brief untouched", () => {
    const dir = tempDir();
    const final = join(dir, "card.md");
    const temp = join(dir, "same.tmp.md");
    writeFileSync(final, "same\n", "utf8");
    writeFileSync(temp, "same\n", "utf8");

    assert.deepEqual(commitCardTemp({ temp, final }), { ok: true, path: final, changed: false });
    assert.equal(readFileSync(final, "utf8"), "same\n");
    assert.equal(existsSync(temp), false);
  });

  it("replaces a different brief", () => {
    const dir = tempDir();
    const final = join(dir, "card.md");
    const temp = join(dir, "next.tmp.md");
    writeFileSync(final, "old\n", "utf8");
    writeFileSync(temp, "new\n", "utf8");

    assert.deepEqual(commitCardTemp({ temp, final }), { ok: true, path: final, changed: true });
    assert.equal(readFileSync(final, "utf8"), "new\n");
    assert.equal(existsSync(temp), false);
  });
});

describe("card-write — writeCardFileAtomic", () => {
  it("creates the parent tree and leaves no temp behind", () => {
    const dir = tempDir();
    const file = join(dir, "a", "b", "card.md");

    assert.deepEqual(writeCardFileAtomic({ file, content: "# Card\n" }), {
      path: file,
      changed: true,
    });
    assert.equal(readFileSync(file, "utf8"), "# Card\n");
    assert.deepEqual(readdirSync(dirname(file)), ["card.md"]);
  });

  it("skips an identical file without touching the directory", () => {
    const dir = tempDir();
    const file = join(dir, "card.md");
    writeFileSync(file, "# Card\n", "utf8");

    assert.deepEqual(writeCardFileAtomic({ file, content: "# Card\n" }), {
      path: file,
      changed: false,
    });
    assert.deepEqual(readdirSync(dir), ["card.md"]);
  });

  it("replaces different content", () => {
    const dir = tempDir();
    const file = join(dir, "card.md");
    writeFileSync(file, "old\n", "utf8");

    assert.deepEqual(writeCardFileAtomic({ file, content: "new\n" }), {
      path: file,
      changed: true,
    });
    assert.equal(readFileSync(file, "utf8"), "new\n");
    assert.deepEqual(readdirSync(dir), ["card.md"]);
  });

  it("refuses empty or non-string content", () => {
    const dir = tempDir();
    const file = join(dir, "card.md");

    assert.throws(() => writeCardFileAtomic({ file, content: "" }), TypeError);
    assert.throws(() => writeCardFileAtomic({ file, content: null }), TypeError);
    assert.equal(existsSync(file), false);
  });

  describe("task metadata (TP-0585)", () => {
    it("writes .gc_meta.json once when the caller names the card", () => {
      const dir = tempDir();
      const file = join(dir, "card.md");

      writeCardFileAtomic({ file, content: "# Card\n", task: "TP-0585" });
      const meta = JSON.parse(readFileSync(join(dir, TASK_GC_META_FILE), "utf8"));
      assert.equal(meta.version, 1);
      assert.equal(meta.task, "TP-0585");
      assert.notEqual(meta.created_at, undefined);
      assert.notEqual(Number.isNaN(Date.parse(meta.created_at)), true);
    });

    it("keeps the original metadata on a refresh — created_at is the age anchor", () => {
      const dir = tempDir();
      const file = join(dir, "card.md");
      writeCardFileAtomic({ file, content: "# v1\n", task: "TP-0585" });
      const before = readFileSync(join(dir, TASK_GC_META_FILE), "utf8");

      writeCardFileAtomic({ file, content: "# v2\n", task: "TP-0585" });
      assert.equal(readFileSync(join(dir, TASK_GC_META_FILE), "utf8"), before);
    });

    it("never overwrites a foreign metadata file", () => {
      const dir = tempDir();
      const file = join(dir, "card.md");
      writeFileSync(join(dir, TASK_GC_META_FILE), '{"version":99,"task":"X"}\n', "utf8");

      writeCardFileAtomic({ file, content: "# Card\n", task: "TP-0585" });
      const meta = JSON.parse(readFileSync(join(dir, TASK_GC_META_FILE), "utf8"));
      assert.equal(meta.version, 99);
    });

    it("writes no metadata when the caller names no card", () => {
      const dir = tempDir();
      const file = join(dir, "card.md");

      writeCardFileAtomic({ file, content: "# Card\n" });
      assert.deepEqual(readdirSync(dir), ["card.md"]);
    });

    it("leaves a bad task value as a written-but-honest directory name", () => {
      // The identifier goes through the same sanitization as the dir name, so
      // the metadata always names what the directory actually is.
      const dir = tempDir();
      const file = join(dir, "card.md");

      writeCardFileAtomic({ file, content: "# Card\n", task: "../escape" });
      const meta = JSON.parse(readFileSync(join(dir, TASK_GC_META_FILE), "utf8"));
      assert.equal(meta.task, ".._escape");
    });
  });
});

describe("card-write — removeCardTemp", () => {
  it("removes a temp and never throws when it is gone", () => {
    const dir = tempDir();
    const temp = join(dir, "gone.tmp.md");
    mkdirSync(dir, { recursive: true });
    writeFileSync(temp, "x", "utf8");

    removeCardTemp(temp);
    assert.equal(existsSync(temp), false);
    removeCardTemp(temp);
  });
});
