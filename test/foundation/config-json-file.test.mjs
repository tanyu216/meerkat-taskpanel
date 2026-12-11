import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, it } from "node:test";

import {
  readConfigJsonFile,
  writeConfigJsonFile,
} from "../../src/foundation/config-json-file.mjs";
import { ERROR_CODE } from "../../src/foundation/errors.mjs";
import { assertPosixMode, chmodPosix } from "../helpers/cross-platform.mjs";

const temps = [];
function makeTempDir() {
  const dir = mkdtempSync(join(tmpdir(), "meerkat-config-json-"));
  temps.push(dir);
  return dir;
}

after(() => {
  for (const dir of temps) rmSync(dir, { recursive: true, force: true });
});

describe("foundation/config-json-file — bounded tri-state read and atomic write", () => {
  const normalize = (raw) => {
    if (raw === null || typeof raw !== "object" || Array.isArray(raw)) {
      return { ok: false, code: "bad_shape", message: "expected object" };
    }
    return { ok: true, value: { ...raw, normalized: true } };
  };

  it("reports missing files as present=false and valid files as normalized", () => {
    const dir = makeTempDir();
    const file = join(dir, "sample.json");

    const missing = readConfigJsonFile(file, { label: "sample doc", maxBytes: 1024, normalize });
    assert.deepEqual(missing, { ok: true, present: false, value: null, file });

    writeFileSync(file, JSON.stringify({ hello: "world" }), "utf8");
    const valid = readConfigJsonFile(file, { label: "sample doc", maxBytes: 1024, normalize });
    assert.deepEqual(valid, {
      ok: true,
      present: true,
      value: { hello: "world", normalized: true },
      file,
    });
  });

  it("rejects oversized, malformed JSON, and schema-invalid documents with coded errors", () => {
    const dir = makeTempDir();
    const file = join(dir, "bad.json");

    writeFileSync(file, "x".repeat(200), "utf8");
    const big = readConfigJsonFile(file, { label: "sample doc", maxBytes: 50, normalize });
    assert.equal(big.ok, false);
    assert.equal(big.code, "too_large");

    writeFileSync(file, "{not-json", "utf8");
    const malformed = readConfigJsonFile(file, { label: "sample doc", maxBytes: 1024, normalize });
    assert.equal(malformed.ok, false);
    assert.equal(malformed.code, "malformed");

    writeFileSync(file, "[]", "utf8");
    const invalid = readConfigJsonFile(file, { label: "sample doc", maxBytes: 1024, normalize });
    assert.equal(invalid.ok, false);
    assert.equal(invalid.code, "bad_shape");
  });

  it("writes atomically, preserves existing file mode, and cleans up temp files on failure", () => {
    const dir = makeTempDir();
    const file = join(dir, "nested", "state.json");

    const created = writeConfigJsonFile(file, { a: 1 }, { label: "sample doc" });
    assert.equal(created.ok, true);
    assert.ok(existsSync(file));

    chmodPosix(file, 0o600);
    const updated = writeConfigJsonFile(file, { a: 2 }, { label: "sample doc" });
    assert.equal(updated.ok, true);
    assertPosixMode(file, 0o600);

    const failed = writeConfigJsonFile(
      file,
      { a: 3 },
      {
        label: "sample doc",
        deps: {
          renameSync() {
            const err = new Error("simulated rename error");
            err.code = "EACCES";
            throw err;
          },
        },
      },
    );
    assert.equal(failed.ok, false);
    assert.equal(failed.code, ERROR_CODE.CLI_IO);
    assert.deepEqual(readdirSync(join(dir, "nested")), ["state.json"], "temp file is cleaned up");
  });
});
