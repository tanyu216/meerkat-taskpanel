/**
 * The shared reader for every CLI flag whose value is `<path|->` (TP-0563).
 *
 * Five commands used to copy the same ternary — `-` reads stdin, anything else
 * is a path — and each drift was a separate bug. This module is that ternary,
 * once: `readTextSource` is the bare read the older call sites refactor to,
 * and `readTextSourceNamed` is the `CLI_IO`-wrapped read the `--*-file` body
 * flags use, because a missing file must be named (the `parseReport` precedent)
 * rather than surface as a bare ENOENT stack.
 */

import assert from "node:assert/strict";
import test, { describe, it } from "node:test";

import { DomainError, ERROR_CODE } from "../../src/foundation/errors.mjs";
import { readTextSource, readTextSourceNamed } from "../../src/cli/commands/text-source.mjs";

/** A ctx like `src/cli/index.mjs` builds: sync readFile, stdin injectable. */
function fakeCtx({ stdin = "", files = {}, syncRead = false } = {}) {
  const read = (file) => {
    if (Object.hasOwn(files, file)) return files[file];
    const err = new Error(`ENOENT: no such file or directory, open '${file}'`);
    err.code = "ENOENT";
    throw err;
  };
  return {
    readStdin: async () => stdin,
    readFile: syncRead ? read : async (file) => read(file),
  };
}

describe("cli/text-source", () => {
  it("reads `-` from stdin and a path from readFile", async () => {
    const ctx = fakeCtx({ stdin: "from stdin", files: { "body.md": "from a file" } });
    assert.equal(await readTextSource(ctx, "-"), "from stdin");
    assert.equal(await readTextSource(ctx, "body.md"), "from a file");
  });

  it("accepts a sync readFile, like the injected readFileSync", async () => {
    const ctx = fakeCtx({ files: { "body.md": "sync" }, syncRead: true });
    assert.equal(await readTextSource(ctx, "body.md"), "sync");
    assert.equal(await readTextSourceNamed(ctx, "body.md", "comment body"), "sync");
  });

  it("passes a successful read through unchanged under the named wrapper", async () => {
    const ctx = fakeCtx({ stdin: "piped", files: { "d.md": "described" } });
    assert.equal(await readTextSourceNamed(ctx, "-", "comment body"), "piped");
    assert.equal(await readTextSourceNamed(ctx, "d.md", "description"), "described");
  });

  it("wraps a failed read in CLI_IO with the source named", async () => {
    const ctx = fakeCtx({ files: {} });
    for (const [value, what] of [["nope.md", "description"], ["nope.md", "comment body"]]) {
      await assert.rejects(
        readTextSourceNamed(ctx, value, what),
        (err) => {
          assert.ok(err instanceof DomainError);
          assert.equal(err.code, ERROR_CODE.CLI_IO);
          assert.match(err.message, new RegExp(what));
          assert.match(err.message, /nope\.md/);
          assert.match(err.message, /ENOENT/);
          return true;
        },
      );
    }
  });

  it("names stdin when `-` cannot be read", async () => {
    const ctx = { readStdin: async () => { throw new Error("stdin closed"); } };
    await assert.rejects(
      readTextSourceNamed(ctx, "-", "comment body"),
      (err) => {
        assert.equal(err.code, ERROR_CODE.CLI_IO);
        assert.match(err.message, /stdin/);
        assert.match(err.message, /stdin closed/);
        return true;
      },
    );
  });
});
