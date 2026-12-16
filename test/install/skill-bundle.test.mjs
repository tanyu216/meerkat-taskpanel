/**
 * The Doubao Work GUI import bundle: `scripts/install/lib/skill-bundle.mjs`.
 *
 * The GUI cannot run a local `taskctl`, so the only thing it gets is an importable archive
 * of the two skills. The archive is generated from `skills/` — the single source — never
 * committed, and it must carry no credential and no machine path. This suite reads the zip
 * itself (central directory + inflate) so the layout and bytes are asserted without any
 * external tool.
 */

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { inflateRawSync } from "node:zlib";
import test, { after, describe, it } from "node:test";

import { createInstallHarness } from "./helpers/install-harness.mjs";

const { makeTempDir, cleanup } = createInstallHarness({ prefix: "meerkat-taskpanel-bundle-" });

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const SKILLS = join(ROOT, "skills");
const GENERATOR = join(ROOT, "scripts", "install", "lib", "skill-bundle.mjs");
const HOSTED = ["meerkat-cli", "meerkat-chat"];

after(cleanup);

/** Read a stored-or-deflated zip into a Map of entry name → Buffer (directories: empty). */
function readZip(buffer) {
  const EOCD = 0x06054b50;
  let eocd = -1;
  for (let index = buffer.length - 22; index >= 0; index -= 1) {
    if (buffer.readUInt32LE(index) === EOCD) {
      eocd = index;
      break;
    }
  }
  assert.notEqual(eocd, -1, "not a zip: no end-of-central-directory record");

  const count = buffer.readUInt16LE(eocd + 10);
  let offset = buffer.readUInt32LE(eocd + 16);
  const entries = new Map();
  for (let index = 0; index < count; index += 1) {
    assert.equal(buffer.readUInt32LE(offset), 0x02014b50, "bad central directory record");
    const method = buffer.readUInt16LE(offset + 10);
    const compressedSize = buffer.readUInt32LE(offset + 20);
    const nameLength = buffer.readUInt16LE(offset + 28);
    const extraLength = buffer.readUInt16LE(offset + 30);
    const commentLength = buffer.readUInt16LE(offset + 32);
    const localOffset = buffer.readUInt32LE(offset + 42);
    const name = buffer.toString("utf8", offset + 46, offset + 46 + nameLength);

    assert.equal(buffer.readUInt32LE(localOffset), 0x04034b50, `bad local header for ${name}`);
    const localNameLength = buffer.readUInt16LE(localOffset + 26);
    const localExtraLength = buffer.readUInt16LE(localOffset + 28);
    const dataStart = localOffset + 30 + localNameLength + localExtraLength;
    const raw = buffer.subarray(dataStart, dataStart + compressedSize);
    let data;
    if (method === 0) data = Buffer.from(raw);
    else if (method === 8) data = inflateRawSync(raw);
    else assert.fail(`unsupported compression method ${method} for ${name}`);
    entries.set(name, data);

    offset += 46 + nameLength + extraLength + commentLength;
  }
  return entries;
}

/** Every regular file under <dir>, keyed by path relative to <dir>. */
function filesUnder(dir, base = dir, found = new Map()) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) filesUnder(path, base, found);
    else if (entry.isFile()) found.set(relative(base, path).split(sep).join("/"), readFileSync(path));
  }
  return found;
}

function build(out) {
  const run = spawnSync(process.execPath, [GENERATOR, "--out", out], { cwd: ROOT, encoding: "utf8" });
  assert.equal(run.status, 0, `generator failed:\n${run.stdout}\n${run.stderr}`);
  assert.ok(existsSync(out), "the generator must write the archive");
  return readFileSync(out);
}

describe("skill bundle: Doubao Work GUI import archive", () => {
  it("holds exactly the two top-level skill directories", () => {
    const out = join(makeTempDir(), "skills.zip");
    const entries = readZip(build(out));

    const topLevel = new Set();
    for (const name of entries.keys()) {
      assert.ok(!name.startsWith("/") && !name.includes(".."), `entry must be a relative path: ${name}`);
      topLevel.add(name.split("/")[0]);
    }
    assert.deepEqual([...topLevel].sort(), [...HOSTED].sort(), "the archive holds two top-level skill directories");
    // The directory entries themselves are what an importer sees first.
    for (const skill of HOSTED) assert.ok(entries.has(`${skill}/`), `${skill}/ must be an explicit directory entry`);
  });

  it("carries every file byte-identical to skills/", () => {
    const out = join(makeTempDir(), "skills.zip");
    const entries = readZip(build(out));

    for (const skill of HOSTED) {
      const expected = filesUnder(join(SKILLS, skill));
      const actual = new Map(
        [...entries].filter(([name]) => name.startsWith(`${skill}/`) && !name.endsWith("/")),
      );
      assert.deepEqual([...actual.keys()].sort(), [...expected.keys()].map((rel) => `${skill}/${rel}`).sort());
      for (const [name, bytes] of actual) {
        const rel = name.slice(skill.length + 1);
        assert.ok(bytes.equals(expected.get(rel)), `${name} must be byte-identical to skills/${skill}/${rel}`);
      }
    }
  });

  it("carries no credential and no machine path", () => {
    const out = join(makeTempDir(), "skills.zip");
    const entries = readZip(build(out));

    // A real value, not the docs' placeholder: a token-looking assignment anywhere.
    const token = /\bTASKCTL_TOKEN\s*=\s*\S+/;
    const roots = [ROOT, homedir()].filter((p) => p.length > 1);
    for (const [name, bytes] of entries) {
      assert.doesNotMatch(name, token);
      const text = bytes.toString("utf8");
      assert.doesNotMatch(text, token, `${name} must not carry a credential`);
      for (const root of roots) {
        assert.ok(!text.includes(root), `${name} must not embed the machine path ${root}`);
      }
    }
  });

  it("is deterministic: two builds are byte-identical", () => {
    const dir = makeTempDir();
    const first = join(dir, "first.zip");
    const second = join(dir, "second.zip");
    assert.ok(build(first).equals(build(second)), "the same source must produce the same archive");
    assert.ok(statSync(first).size > 0);
  });
});
