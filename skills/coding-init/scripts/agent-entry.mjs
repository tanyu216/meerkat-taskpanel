#!/usr/bin/env node
/**
 * Render and verify the agent entry's pointers to the project's review scenarios.
 *
 * The scenario directory is the inventory. The entry carries one line per file,
 *
 *     - `docs/agents/review-scenarios/<file>.md` — <the file's Applies to: line>
 *
 * so a session can route to the right scenario without opening every file, and the summary
 * has exactly one source: the file's own `Applies to:` line. The script never writes the
 * entry — the host's init step is its only writer.
 *
 * `--print` emits the bullets to hand to that init call. `--check` (the default) reads each
 * entry — `CLAUDE.md` and `AGENTS.md` when both exist — and fails when a scenario file is
 * unnamed, its summary differs from the file's `Applies to:` line, or the entry names a file
 * that no longer exists. A project with no scenario directory has no project scenarios, and
 * that is not an error.
 *
 * Exit: 0 in sync (or nothing to check), 1 drift, an unreadable file or a malformed
 * scenario, 2 usage, 3 scenarios exist and neither CLAUDE.md nor AGENTS.md does.
 */

import { existsSync, readFileSync, readdirSync } from "node:fs";
import { join, relative, resolve, sep } from "node:path";

import { isEntryPoint } from "./lib/entry-guard.mjs";

export const SCENARIO_DIR = "docs/agents/review-scenarios";
export const ENTRY_CANDIDATES = ["CLAUDE.md", "AGENTS.md"];

const EXIT = { OK: 0, DRIFT: 1, USAGE: 2, NO_ENTRY: 3 };

const USAGE = `usage: agent-entry.mjs [--check | --print] [--project <dir>] [--dir <path>] [--entry <file>]

  --check      verify every scenario file is named in the entry with its Applies to: summary
               (the default)
  --print      print the bullets to hand to the host's init step; writes nothing
  --project    project root (default: the working directory)
  --dir        scenario directory (default: <project>/${SCENARIO_DIR})
  --entry      one instruction entry (default: every existing <project>/CLAUDE.md and AGENTS.md)
  --help       this text`;

/** The first `**Applies to:**` line's text, or "" when the file has none. */
function appliesTo(text) {
  for (const line of text.split("\n")) {
    const match = /^\s*\*\*applies to:\*\*\s*(.*?)\s*$/i.exec(line);
    if (match !== null && match[1] !== "") return match[1];
  }
  return "";
}

const squeeze = (text) => text.replace(/\s+/g, " ").trim();

/** A file's path as the entry writes it: forward slashes, project-relative when possible. */
function displayPath(root, path) {
  const rel = relative(root, path).split(sep).join("/");
  return rel.startsWith("../") ? path.split(sep).join("/") : rel;
}

/**
 * Read every `*.md` under `dir`.
 * @returns {{ok: boolean, files: {name: string, path: string, summary: string}[],
 *            problems: string[]}}
 */
export function readScenarios(dir) {
  if (!existsSync(dir)) return { ok: true, files: [], problems: [] };
  let names;
  try {
    names = readdirSync(dir, { withFileTypes: true })
      .filter((entry) => entry.isFile() && entry.name.endsWith(".md"))
      .map((entry) => entry.name)
      .sort();
  } catch (err) {
    return {
      ok: false,
      files: [],
      problems: [`${dir}: ${err instanceof Error ? err.message : String(err)}`],
    };
  }
  const files = [];
  const problems = [];
  for (const name of names) {
    const path = join(dir, name);
    let text;
    try {
      text = readFileSync(path, "utf8");
    } catch (err) {
      problems.push(`${name}: unreadable (${err instanceof Error ? err.message : String(err)})`);
      continue;
    }
    const summary = appliesTo(text);
    if (summary === "") {
      problems.push(`${name}: missing an Applies to: line`);
      continue;
    }
    files.push({ name, path, summary });
  }
  return { ok: problems.length === 0, files, problems };
}

/** The markdown block the entry carries. Empty when there are no scenarios. */
export function renderBlock(files, root) {
  return files
    .map((file) => `- \`${displayPath(root, file.path)}\` — ${file.summary}`)
    .join("\n");
}

/**
 * Compare the entry with the scenario files. A file must be named and carry its summary on
 * the same line; a scenario path in the entry with no file behind it is drift too.
 * @returns {{problems: string[]}}
 */
export function checkEntry(entryText, files, root, dir = join(root, SCENARIO_DIR)) {
  const problems = [];
  const lines = entryText.split("\n").map(squeeze);
  for (const file of files) {
    const rel = displayPath(root, file.path);
    const named = lines.filter((line) => line.includes(rel));
    if (named.length === 0) {
      problems.push(`not named: ${rel}`);
      continue;
    }
    const summary = squeeze(file.summary);
    if (!named.some((line) => line.includes(summary))) {
      problems.push(
        `summary differs: ${rel} (the line naming it must carry the file's Applies to: line verbatim)`,
      );
    }
  }
  const prefix = displayPath(root, dir).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const referenced = entryText.match(new RegExp(`${prefix}/([^\\s\`)]+\\.md)`, "g")) ?? [];
  const known = new Set(files.map((file) => file.name));
  for (const ref of new Set(referenced)) {
    const name = ref.slice(ref.lastIndexOf("/") + 1);
    if (!known.has(name)) problems.push(`names a missing file: ${ref}`);
  }
  return { problems };
}

function parse(argv) {
  const opts = { mode: "check", project: process.cwd(), dir: null, entry: null, help: false };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    const take = () => {
      const value = argv[++i];
      if (value === undefined) throw new Error(`${arg} requires a value`);
      return value;
    };
    switch (arg) {
      case "--check": opts.mode = "check"; break;
      case "--print": opts.mode = "print"; break;
      case "--project": opts.project = resolve(take()); break;
      case "--dir": opts.dir = resolve(take()); break;
      case "--entry": opts.entry = resolve(take()); break;
      case "-h":
      case "--help": opts.help = true; break;
      default: throw new Error(`unknown option: ${arg}`);
    }
  }
  opts.dir = opts.dir ?? join(opts.project, SCENARIO_DIR);
  return opts;
}

/** Every entry the hosts read: CLAUDE.md for Claude, AGENTS.md for the others. */
function defaultEntries(project) {
  return ENTRY_CANDIDATES.map((name) => join(project, name)).filter((path) => existsSync(path));
}

export function main(argv) {
  let opts;
  try {
    opts = parse(argv);
  } catch (err) {
    console.error(`agent-entry: ${err instanceof Error ? err.message : String(err)}`);
    console.error(USAGE);
    return EXIT.USAGE;
  }
  if (opts.help) {
    console.log(USAGE);
    return EXIT.OK;
  }

  const scan = readScenarios(opts.dir);
  if (!scan.ok) {
    for (const problem of scan.problems) console.error(`agent-entry: ${problem}`);
    return EXIT.DRIFT;
  }

  if (opts.mode === "print") {
    if (scan.files.length > 0) console.log(renderBlock(scan.files, opts.project));
    return EXIT.OK;
  }

  const entryPaths = opts.entry === null ? defaultEntries(opts.project) : [opts.entry];
  if (entryPaths.length === 0) {
    if (scan.files.length === 0) {
      console.log("agent-entry: ok (no project scenarios)");
      return EXIT.OK;
    }
    console.error(
      `agent-entry: no ${ENTRY_CANDIDATES.join(" or ")} in ${opts.project}, but ${scan.files.length} scenario(s) exist`,
    );
    return EXIT.NO_ENTRY;
  }

  const problems = [];
  for (const entryPath of entryPaths) {
    const label = displayPath(opts.project, entryPath);
    let entryText;
    try {
      entryText = readFileSync(entryPath, "utf8");
    } catch (err) {
      problems.push(`${label}: ${err instanceof Error ? err.message : String(err)}`);
      continue;
    }
    for (const problem of checkEntry(entryText, scan.files, opts.project, opts.dir).problems) {
      problems.push(`${label}: ${problem}`);
    }
  }
  if (problems.length > 0) {
    for (const problem of problems) console.error(`agent-entry: ${problem}`);
    return EXIT.DRIFT;
  }
  if (scan.files.length === 0) console.log("agent-entry: ok (no project scenarios)");
  else if (entryPaths.length === 1) console.log(`agent-entry: ok (${scan.files.length} scenario(s) in sync)`);
  else
    console.log(
      `agent-entry: ok (${scan.files.length} scenario(s) in sync across ${entryPaths.length} entries)`,
    );
  return EXIT.OK;
}

if (isEntryPoint(import.meta.url)) {
  process.exitCode = main(process.argv.slice(2));
}
