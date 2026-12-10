#!/usr/bin/env node
/**
 * Build the Doubao Work GUI import archive: a zip whose two top-level directories are
 * `meerkat-cli/` and `meerkat-chat/`, copied from `skills/` — the single source. Nothing is
 * committed: the archive is generated on demand, so no second skills copy exists.
 *
 * The GUI cannot run a local `taskctl`; this archive is for import / read-only use (the
 * docs say so). It carries no credential and no machine path — every entry name is relative
 * to the skill root and every byte comes straight from `skills/`.
 *
 * Deterministic: entries are sorted, the DOS timestamp is fixed, and compression is a fixed
 * zlib level, so the same source always produces the same bytes. Node builtins only.
 *
 * Usage:
 *   node scripts/install/lib/skill-bundle.mjs --out <file.zip> [--root <repo>] [--help]
 */

import { mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { dirname, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { deflateRawSync } from "node:zlib";

import { isEntryPoint } from "../../../src/foundation/entry-guard.mjs";

/** The two skills a personal-assistant skill host loads. */
export const BUNDLED_SKILLS = Object.freeze(["meerkat-cli", "meerkat-chat"]);

const USAGE = "usage: skill-bundle.mjs --out <file.zip> [--root <repo>]";

/** CRC-32 (IEEE 802.3), the checksum a zip entry carries. */
const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let index = 0; index < 256; index += 1) {
    let value = index;
    for (let bit = 0; bit < 8; bit += 1) value = value & 1 ? 0xedb88320 ^ (value >>> 1) : value >>> 1;
    table[index] = value >>> 0;
  }
  return table;
})();

function crc32(buffer) {
  let crc = 0xffffffff;
  for (const byte of buffer) crc = CRC_TABLE[(crc ^ byte) & 0xff] ^ (crc >>> 8);
  return (crc ^ 0xffffffff) >>> 0;
}

/** 1980-01-01 00:00:00 in DOS date/time form — a fixed timestamp keeps the archive stable. */
const DOS_DATE = ((1980 - 1980) << 9) | (1 << 5) | 1;
const DOS_TIME = 0;
const VERSION_MADE_BY = (3 << 8) | 20; // Unix, zip 2.0
const VERSION_NEEDED = 20;

/** Collect every entry for one skill, directories first and names sorted. */
function collectSkill(root, skill) {
  const base = join(root, "skills", skill);
  const entries = [{ name: `${skill}/`, kind: "dir", data: Buffer.alloc(0) }];
  const walk = (dir) => {
    const children = readdirSync(dir, { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    for (const child of children) {
      const path = join(dir, child.name);
      const rel = relative(base, path).split(sep).join("/");
      if (child.isDirectory()) {
        entries.push({ name: `${skill}/${rel}/`, kind: "dir", data: Buffer.alloc(0) });
        walk(path);
      } else if (child.isFile()) {
        entries.push({ name: `${skill}/${rel}`, kind: "file", data: readFileSync(path) });
      }
      // A symlink is not part of a skill (the source has none); leaving it out keeps the
      // archive a pure copy of regular files rather than following a link outside the tree.
    }
  };
  walk(base);
  return entries;
}

/** Render the entries into a zip buffer. */
function buildZip(entries) {
  const locals = [];
  const central = [];
  let offset = 0;

  for (const entry of entries) {
    const name = Buffer.from(entry.name, "utf8");
    const method = entry.kind === "file" ? 8 : 0;
    const compressed = method === 8 ? deflateRawSync(entry.data, { level: 9 }) : entry.data;
    const crc = crc32(entry.data);

    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(VERSION_NEEDED, 4);
    local.writeUInt16LE(0, 6); // flags
    local.writeUInt16LE(method, 8);
    local.writeUInt16LE(DOS_TIME, 10);
    local.writeUInt16LE(DOS_DATE, 12);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(compressed.length, 18);
    local.writeUInt32LE(entry.data.length, 22);
    local.writeUInt16LE(name.length, 26);
    local.writeUInt16LE(0, 28); // extra length
    locals.push(local, name, compressed);

    const record = Buffer.alloc(46);
    record.writeUInt32LE(0x02014b50, 0);
    record.writeUInt16LE(VERSION_MADE_BY, 4);
    record.writeUInt16LE(VERSION_NEEDED, 6);
    record.writeUInt16LE(0, 8); // flags
    record.writeUInt16LE(method, 10);
    record.writeUInt16LE(DOS_TIME, 12);
    record.writeUInt16LE(DOS_DATE, 14);
    record.writeUInt32LE(crc, 16);
    record.writeUInt32LE(compressed.length, 20);
    record.writeUInt32LE(entry.data.length, 24);
    record.writeUInt16LE(name.length, 28);
    record.writeUInt16LE(0, 30); // extra length
    record.writeUInt16LE(0, 32); // comment length
    record.writeUInt16LE(0, 34); // disk number
    record.writeUInt16LE(0, 36); // internal attributes
    record.writeUInt32LE((entry.kind === "dir" ? 0o040755 : 0o100644) * 0x10000, 38);
    record.writeUInt32LE(offset, 42);
    central.push(record, name);

    offset += local.length + name.length + compressed.length;
  }

  const centralSize = central.reduce((sum, part) => sum + part.length, 0);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(0, 4); // disk number
  end.writeUInt16LE(0, 6); // disk with central directory
  end.writeUInt16LE(entries.length, 8);
  end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(centralSize, 12);
  end.writeUInt32LE(offset, 16);
  end.writeUInt16LE(0, 20); // comment length

  return Buffer.concat([...locals, ...central, end]);
}

/**
 * Build the archive into <out>.
 *
 * @param {{out: string, root?: string}} options
 * @returns {{out: string, files: number, bytes: number}}
 */
export function buildSkillBundle({ out, root = resolve(dirname(fileURLToPath(import.meta.url)), "../../..") }) {
  const entries = [];
  for (const skill of BUNDLED_SKILLS) entries.push(...collectSkill(root, skill));
  const zip = buildZip(entries);
  mkdirSync(dirname(resolve(out)), { recursive: true });
  writeFileSync(out, zip);
  return { out, files: entries.filter((entry) => entry.kind === "file").length, bytes: zip.length };
}

/** @param {string[]} argv */
export function main(argv = process.argv.slice(2)) {
  const options = { out: null, root: undefined };
  for (let index = 0; index < argv.length; index += 1) {
    const token = argv[index];
    if (token === "--help" || token === "-h") {
      process.stdout.write(`${USAGE}\n`);
      return 0;
    }
    if (token === "--out" || token === "--root") {
      const value = argv[index + 1];
      if (value === undefined || value.startsWith("-")) {
        process.stderr.write(`${token} requires a value\n${USAGE}\n`);
        return 2;
      }
      options[token.slice(2)] = value;
      index += 1;
      continue;
    }
    process.stderr.write(`unknown argument '${token}'\n${USAGE}\n`);
    return 2;
  }
  if (options.out === null) {
    process.stderr.write(`${USAGE}\n`);
    return 2;
  }
  const result = buildSkillBundle(options);
  process.stdout.write(`wrote ${result.out} (${result.files} files, ${result.bytes} bytes)\n`);
  return 0;
}

if (isEntryPoint(import.meta.url)) process.exit(main());
