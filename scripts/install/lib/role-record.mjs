#!/usr/bin/env node
/**
 * Read the install record out of `<config root>/roles.json` for the shell
 * installer. **Read-only**: the installer must never write the record; setup
 * Step 5 owns it, and the supervisor preserves it.
 *
 * The output is a tab-separated stream so bash can read it without a JSON
 * parser:
 *
 *   record<TAB>present|absent|malformed
 *   role<TAB><id><TAB><recorded_csv>
 *   orphan<TAB><id><TAB><recorded_csv>
 *   warning<TAB><message>
 *
 * A malformed file is reported, not fatal: the installer falls back to disk
 * discovery exactly as before. `--json` is for tests and other Node callers.
 *
 * Usage:
 *   node role-record.mjs --file <roles.json> [--roles <csv>] [--json]
 *
 * Node builtins only.
 */

import { isEntryPoint } from "../../../src/foundation/entry-guard.mjs";
import { readRoleCatalog } from "../../../src/foundation/role-catalog-file.mjs";

const USAGE = `Usage: node role-record.mjs --file <roles.json> [--roles <csv>] [--json]`;

function parse(argv) {
  const opts = { file: null, roles: null, json: false, help: false };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    const take = () => {
      const value = argv[++i];
      if (value === undefined) throw new Error(`${arg} requires a value`);
      return value;
    };
    switch (arg) {
      case "--file": opts.file = take(); break;
      case "--roles": opts.roles = take(); break;
      case "--json": opts.json = true; break;
      case "-h":
      case "--help": opts.help = true; break;
      default: throw new Error(`unknown option: ${arg}`);
    }
  }
  return opts;
}

function main(argv) {
  let opts;
  try {
    opts = parse(argv);
  } catch (err) {
    console.error(`role-record: ${err instanceof Error ? err.message : String(err)}`);
    console.error(USAGE);
    return 2;
  }
  if (opts.help) {
    console.log(USAGE);
    return 0;
  }
  if (typeof opts.file !== "string" || opts.file.trim() === "") {
    console.error("role-record: --file is required");
    console.error(USAGE);
    return 2;
  }

  const read = readRoleCatalog(opts.file.trim());
  const warnings = read.ok ? [] : [read.message];
  const roles = new Map();
  const orphans = [];
  let state;
  if (!read.ok) {
    state = "malformed";
  } else if (!read.present) {
    state = "absent";
  } else {
    state = "present";
    for (const role of read.catalog.roles) {
      roles.set(role.id, [...(role.recorded_on ?? [])]);
    }
    for (const orphan of read.catalog.record?.orphans ?? []) {
      orphans.push({ id: orphan.id, recorded_on: [...orphan.recorded_on] });
      if (!roles.has(orphan.id)) roles.set(orphan.id, [...orphan.recorded_on]);
    }
  }

  const requested = opts.roles === null
    ? null
    : [...new Set(opts.roles.split(",").map((id) => id.trim()).filter(Boolean))];
  const ids = requested ?? [...roles.keys()].sort();

  if (opts.json) {
    console.log(JSON.stringify({
      ok: true,
      file: opts.file.trim(),
      state,
      roles: Object.fromEntries(ids.map((id) => [id, roles.get(id) ?? []])),
      orphans,
      warnings,
    }, null, 2));
    return 0;
  }

  console.log(`record\t${state}`);
  for (const id of ids) {
    console.log(`role\t${id}\t${(roles.get(id) ?? []).join(",")}`);
  }
  for (const orphan of orphans) {
    if (requested !== null && requested.includes(orphan.id)) continue;
    console.log(`orphan\t${orphan.id}\t${orphan.recorded_on.join(",")}`);
  }
  for (const warning of warnings) {
    console.log(`warning\t${warning}`);
  }
  return 0;
}

if (isEntryPoint(import.meta.url)) {
  try {
    process.exit(main(process.argv.slice(2)));
  } catch (err) {
    console.error(`role-record: ${err instanceof Error ? err.message : String(err)}`);
    process.exit(2);
  }
}
