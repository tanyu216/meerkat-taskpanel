/**
 * The per-dispatch skill catalog, and the pure path/command helpers the actor
 * adapters use to describe skill evidence (TP-0419 · P4).
 *
 * The drawer's Skills row answers **"whose instructions entered the
 * conversation context"**. A tool call names a path; the catalog is the one
 * place that turns that path into a skill name (plan §3.5, §6.5):
 *
 *   * the kind's own skill root — `<home>/<agent-dir>/skills`;
 *   * the project's `.claude/skills`, `.pi/skills` and `.agents/skills`, from the
 *     session cwd up to the repository root (bounded);
 *   * bounded plugin roots under the agent directory (marketplace plugins, the
 *     sources tree), because a plugin skill is still a skill.
 *
 * A path outside the catalog is not dropped: the caller records it with
 * `catalog: false` and the resolved raw path. Discovery is bounded in depth and
 * in entry count, follows no unreadable directory into a throw, and resolves
 * symlinks so one skill is one entry.
 *
 * Structured evidence only: this module never reads a SKILL.md body, never
 * matches prose, and never looks at a system prompt. A read of any file other
 * than a `SKILL.md` is not evidence, so `isSkillDocumentPath` gates every
 * adapter observation. The one exception in spirit is `dirHash` (TP-0589):
 * it reads a skill directory's files to fingerprint them — identity for the
 * delivery receipt — and interprets none of the bytes.
 *
 * Node builtins only; no network, no dependencies.
 */

import { existsSync, readdirSync, realpathSync, statSync } from "node:fs";
import { basename, dirname, isAbsolute, join, resolve, win32 } from "node:path";

import { projectSkillRoots as catalogProjectSkillRoots } from "../foundation/actor-kinds.mjs";
import { AGENT_DIRS } from "../foundation/agent-paths.mjs";
import { normalizePathForCompare } from "../foundation/fs-atomic.mjs";
import { skillFingerprint } from "../foundation/roles.mjs";

/** The one file whose body is a skill's instructions. */
export const SKILL_DOCUMENT = "SKILL.md";

/** Where each kind keeps its installed skills under the agent home. */
const KIND_SKILLS_DIR = "skills";

/** The project-relative roots the runtimes discover from their cwd. */
export const PROJECT_SKILL_ROOTS = catalogProjectSkillRoots();

/** Bounded by design: a catalog is a lookup aid, never a filesystem walk. */
export const SKILL_CATALOG_LIMITS = Object.freeze({
  maxDepth: 4,
  maxSkills: 5_000,
  maxRoots: 128,
  projectAncestors: 6,
});

/** The commands that put a file's body into the tool output (plan §3.5). */
const READER_COMMANDS = new Set(["cat", "sed", "head", "type", "more", "get-content", "gc"]);

/**
 * Does this path name a skill's `SKILL.md`? The adapters gate every file-read
 * observation on it: a read of any other file is not a skill load.
 *
 * Uses `win32.basename` so both `/` and `\` separators resolve identically on
 * POSIX and Windows.
 *
 * @param {unknown} path
 * @returns {boolean}
 */
export function isSkillDocumentPath(path) {
  return typeof path === "string" && win32.basename(path) === SKILL_DOCUMENT;
}

/** Normalize a command token across POSIX/Windows paths, casing, and `.exe`/`.cmd`/`.bat`. */
function readerCommandName(word) {
  return win32.basename(word).toLowerCase().replace(/\.(?:exe|cmd|bat|com)$/i, "");
}

/** Characters that POSIX shells escape with `\` outside quotes (not Windows path letters). */
const POSIX_SEGMENT_ESCAPED = new Set([";", "|", "&", "\n", "\r", '"', "'", " ", "\t"]);

/**
 * Split one shell command into simple command segments, respecting single and
 * double quotes while preserving Windows backslash paths.
 *
 * @param {string} command
 * @returns {string[]}
 */
function shellSegments(command) {
  const segments = [];
  let current = "";
  let quote = null;
  for (let index = 0; index < command.length; index += 1) {
    const char = command[index];
    if (quote === "'") {
      current += char;
      if (char === "'") quote = null;
      continue;
    }
    if (quote === '"') {
      if (char === "\\" && index + 1 < command.length && command[index + 1] === '"') {
        current += '\\"';
        index += 1;
      } else {
        current += char;
        if (char === '"') quote = null;
      }
      continue;
    }
    if (char === "'" || char === '"') {
      quote = char;
      current += char;
      continue;
    }
    if (char === "\\" && index + 1 < command.length && POSIX_SEGMENT_ESCAPED.has(command[index + 1])) {
      index += 1;
      current += `\\${command[index]}`;
      continue;
    }
    if (char === ";" || char === "\n" || char === "\r") {
      segments.push(current);
      current = "";
      continue;
    }
    if ((char === "|" || char === "&") && command[index + 1] === char) {
      segments.push(current);
      current = "";
      index += 1;
      continue;
    }
    if (char === "|") {
      segments.push(current);
      current = "";
      continue;
    }
    if (char === "&") {
      const prev = index > 0 ? command[index - 1] : "";
      const next = index + 1 < command.length ? command[index + 1] : "";
      // Preserve redirections (`&>`, `>&`, `<&`); split on cmd.exe / POSIX `&` separator.
      if (next !== ">" && prev !== ">" && prev !== "<") {
        segments.push(current);
        current = "";
        continue;
      }
    }
    current += char;
  }
  segments.push(current);
  return segments;
}

/**
 * Split one shell segment into words, removing quotes while keeping Windows
 * backslash paths intact. Redirection operators are their own word, so
 * `cat < x` still yields `x` as a candidate path.
 *
 * @param {string} segment
 * @returns {string[]}
 */
function shellWords(segment) {
  const words = [];
  let current = "";
  let quote = null;
  let started = false;
  const flush = () => {
    if (started) words.push(current);
    current = "";
    started = false;
  };
  for (let index = 0; index < segment.length; index += 1) {
    const char = segment[index];
    if (quote === "'") {
      if (char === "'") quote = null;
      else current += char;
      started = true;
      continue;
    }
    if (quote === '"') {
      if (char === "\\" && index + 1 < segment.length && segment[index + 1] === '"') {
        index += 1;
        current += '"';
      } else if (char === '"') {
        quote = null;
      } else {
        current += char;
      }
      started = true;
      continue;
    }
    if (char === "'" || char === '"') {
      quote = char;
      started = true;
      continue;
    }
    if (
      char === "\\" &&
      index + 1 < segment.length &&
      (segment[index + 1] === " " || segment[index + 1] === "\t")
    ) {
      index += 1;
      current += segment[index];
      started = true;
      continue;
    }
    if (char === " " || char === "\t" || char === "\r") {
      flush();
      continue;
    }
    current += char;
    started = true;
  }
  flush();
  return words;
}

/** A redirection operator or a redirect with its target attached (`>file`, `2>file`). */
function isRedirectWord(word) {
  return /^(?:\d*|&)?[<>]/.test(word);
}

/** An output redirection whose target is a separate word (`> file`, `2> file`). */
function isOutputRedirectOperator(word) {
  return /^(?:\d*|&)>>?\|?$/.test(word);
}

/** An output redirection whose target is attached (`>file`, `2>file`, `&>>file`). */
function isAttachedOutputRedirect(word) {
  return /^(?:\d*|&)>>?[^>|]/.test(word);
}

/**
 * The file an input redirection with an attached target reads (`<file`,
 * `0<file`), or `null` when the word is not one. A heredoc (`<<`), a herestring
 * (`<<<`), an fd duplication (`<&`) or a process substitution (`<(`) reads no
 * file argument and answers `null`.
 */
function attachedInputRedirectTarget(word) {
  const match = /^0?<([^<&(].*)$/.exec(word);
  return match === null ? null : match[1];
}

/** `-i`, `-i.bak`, `-ni`, `--in-place`: sed writes the file, its body is not printed. */
function isSedInPlaceFlag(word) {
  return /^--in-place/.test(word) || /^-[A-Za-z]*i/.test(word);
}

/**
 * The `SKILL.md` paths a shell command actually reads (plan §3.5).
 *
 * Only a reader segment — `cat`, `sed`, `head` — counts: a `grep`, `rg`, `ls`,
 * `find` or a glob that merely names the path does not put the body into the
 * context and is not a load. Redirection-only segments and non-reader segments
 * are ignored. A quoted path with spaces survives the tokenizer.
 *
 * A path written rather than read is not a load: an output redirection target
 * (`cat x > SKILL.md`, `>>`, `&>`, `2>`) and the file of a `sed` in-place edit
 * (`sed -i … SKILL.md`) never enter the context, so neither is counted. Input
 * redirection still is — spaced (`cat < SKILL.md`) or attached without a space
 * (`cat <SKILL.md`), whose `<` prefix is stripped before the path is counted.
 *
 * @param {unknown} command
 * @returns {string[]}
 */
export function skillDocumentPathsInCommand(command) {
  if (typeof command !== "string" || command.trim() === "") return [];
  const found = [];
  for (const segment of shellSegments(command)) {
    const words = shellWords(segment);
    let reader = null;
    for (const word of words) {
      if (isRedirectWord(word)) continue;
      reader = readerCommandName(word);
      break;
    }
    if (reader === null || !READER_COMMANDS.has(reader)) continue;
    if (reader === "sed" && words.some(isSedInPlaceFlag)) continue;
    for (let index = 0; index < words.length; index += 1) {
      const word = words[index];
      if (isAttachedOutputRedirect(word)) continue;
      if (isOutputRedirectOperator(word)) {
        index += 1;
        continue;
      }
      const target = attachedInputRedirectTarget(word) ?? word;
      if (isSkillDocumentPath(target)) found.push(target);
    }
  }
  return [...new Set(found)];
}

/** A directory/file stat that never throws. */
function safeStat(path) {
  try {
    return statSync(path);
  } catch {
    return null;
  }
}

/** `realpathSync` that degrades to the absolute path. */
function safeRealpath(path) {
  try {
    return realpathSync(path);
  } catch {
    return resolve(path);
  }
}

/** Is this a directory, following a symlink? */
function isDirectory(path) {
  const stat = safeStat(path);
  return stat !== null && stat.isDirectory();
}

/** Is this a regular file? */
function isFile(path) {
  const stat = safeStat(path);
  return stat !== null && stat.isFile();
}

/** A directory entry as a directory, including a symlink to one. */
function isDirectoryEntry(entry, path) {
  if (entry.isDirectory()) return true;
  if (!entry.isSymbolicLink()) return false;
  return isDirectory(path);
}

/**
 * The project roots for one cwd: walk up to the repository root, bounded.
 *
 * The runtimes discover project skills from their working directory; a card
 * runs in a worktree, so scanning the cwd's ancestors up to the first `.git`
 * (a directory, or the worktree's `.git` file) is what makes a project skill
 * visible from the lane that uses it.
 *
 * @param {string} cwd
 * @param {number} [limit]
 * @returns {string[]}
 */
export function projectSkillRoots(cwd, limit = SKILL_CATALOG_LIMITS.projectAncestors) {
  if (typeof cwd !== "string" || cwd.trim() === "") return [];
  const roots = [];
  let dir = resolve(cwd);
  for (let depth = 0; depth < limit; depth += 1) {
    for (const relative of PROJECT_SKILL_ROOTS) roots.push(join(dir, relative));
    if (existsSync(join(dir, ".git"))) break;
    const parent = dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return roots;
}

/**
 * The bounded plugin roots for one agent directory.
 *
 * A marketplace checkout keeps skills at `<marketplace>/skills` or under a
 * plugin (`plugins/<name>/skills`, `external_plugins/<name>/skills`); the
 * operator's `sources/` tree is the same shape. All three are bounded lists,
 * never a recursive search of the home directory.
 *
 * @param {string} agentDir
 * @returns {string[]}
 */
export function pluginSkillRoots(agentDir) {
  const roots = [];
  const list = (dir) => {
    try {
      return readdirSync(dir, { withFileTypes: true })
        .filter((entry) => isDirectoryEntry(entry, join(dir, entry.name)))
        .map((entry) => entry.name)
        .sort();
    } catch {
      return [];
    }
  };
  const marketplaces = join(agentDir, "plugins", "marketplaces");
  for (const marketplace of list(marketplaces)) {
    const root = join(marketplaces, marketplace);
    roots.push(join(root, "skills"));
    for (const kind of ["plugins", "external_plugins"]) {
      for (const plugin of list(join(root, kind))) {
        roots.push(join(root, kind, plugin, "skills"));
      }
    }
  }
  for (const source of list(join(agentDir, "sources"))) {
    roots.push(join(agentDir, "sources", source, "skills"));
  }
  return roots;
}

/**
 * One skill found on disk.
 * @typedef {{name: string, path: string, catalog: true}} CatalogSkill
 */

/**
 * Build the skill catalog for one dispatch (plan §6.5).
 *
 * The returned `byName` map answers "which directory is this skill" for an
 * observation that carries only a name (`skill-tool`, `slash`, the role
 * skill), and `dirHash` fingerprints a skill directory **once per catalog**
 * — the dispatch's lifetime — so a delivery receipt's hash (TP-0589 · BM-15)
 * is the delivery-time identity of the content, computed at most once per
 * skill per dispatch and never re-derived from a tree that may have moved on.
 * A name discovered under two roots keeps the first hit; one skill has one
 * receipt row.
 *
 * @param {{home?: string|null, cwd?: string|null, actorKind?: string|null,
 *   roots?: string[], limits?: object, log?: (line: string, meta?: object) => void}} [input]
 * @returns {{byPath: Map<string, CatalogSkill>, byName: Map<string, CatalogSkill>, names: Set<string>, count: number, roots: number, truncated: boolean, dirHash: (dir: string) => string|null}}
 */
export function buildSkillCatalog(input = {}) {
  const limits = { ...SKILL_CATALOG_LIMITS, ...(input.limits ?? {}) };
  const byPath = new Map();
  const byName = new Map();
  const names = new Set();
  const visited = new Set();
  const hashes = new Map();
  let count = 0;
  let truncated = false;

  const addSkill = (dir) => {
    if (count >= limits.maxSkills) {
      truncated = true;
      return;
    }
    const path = join(dir, SKILL_DOCUMENT);
    if (!isFile(path)) return;
    const real = safeRealpath(path);
    const key = normalizePathForCompare(real);
    if (byPath.has(real) || byPath.has(key)) return;
    // The real directory's name, not a symlink alias's: one skill has one name
    // even when the tree exposes it through a linked path.
    const name = basename(dirname(real)) || basename(dir);
    if (name === "") return;
    const skill = { name, path, catalog: true };
    byPath.set(real, skill);
    if (key !== real) byPath.set(key, skill);
    if (!byName.has(name)) byName.set(name, skill);
    names.add(name);
    count += 1;
  };

  /** The skill dir's content fingerprint, memoized for this dispatch. */
  const dirHash = (dir) => {
    const cached = hashes.get(dir);
    if (cached !== undefined) return cached;
    const hash = skillFingerprint(dir);
    hashes.set(dir, hash);
    return hash;
  };

  const walk = (root) => {
    if (count >= limits.maxSkills) {
      truncated = true;
      return;
    }
    if (!isDirectory(root)) return;
    const realRoot = safeRealpath(root);
    if (visited.has(realRoot)) return;
    visited.add(realRoot);
    // Breadth-first with an explicit depth: a skill directory may sit anywhere
    // under a root (Pi discovers directories containing SKILL.md recursively),
    // but the walk stops at `maxDepth` and at the entry cap.
    const queue = [{ dir: root, depth: 0 }];
    while (queue.length > 0) {
      const { dir, depth } = queue.shift();
      addSkill(dir);
      if (depth >= limits.maxDepth) continue;
      let entries;
      try {
        entries = readdirSync(dir, { withFileTypes: true });
      } catch {
        continue;
      }
      entries.sort((a, b) => a.name.localeCompare(b.name));
      for (const entry of entries) {
        const child = join(dir, entry.name);
        if (!isDirectoryEntry(entry, child)) continue;
        const realChild = safeRealpath(child);
        if (visited.has(realChild)) continue;
        visited.add(realChild);
        queue.push({ dir: child, depth: depth + 1 });
      }
    }
  };

  const roots = [];
  const home = typeof input.home === "string" ? input.home.trim() : "";
  if (home !== "") {
    const kind = typeof input.actorKind === "string" && input.actorKind !== "" ? input.actorKind : "claude";
    const agentDir = join(home, AGENT_DIRS[kind] ?? `.${kind}`);
    roots.push(join(agentDir, KIND_SKILLS_DIR));
    roots.push(...pluginSkillRoots(agentDir));
  }
  roots.push(...projectSkillRoots(input.cwd ?? null, limits.projectAncestors));
  if (Array.isArray(input.roots)) roots.push(...input.roots.filter((root) => typeof root === "string" && root !== ""));

  let seenRoots = 0;
  for (const root of roots) {
    if (seenRoots >= limits.maxRoots) {
      truncated = true;
      break;
    }
    seenRoots += 1;
    walk(root);
  }

  if (truncated && typeof input.log === "function") {
    input.log(
      `session: skill catalog capped at ${limits.maxSkills} entries / depth ${limits.maxDepth} — later skills are not observed`,
      { level: "debug", event: "skill_catalog_capped" },
    );
  }
  return { byPath, byName, names, count, roots: seenRoots, truncated, dirHash };
}

/**
 * Resolve one observed `SKILL.md` path through the catalog.
 *
 * A path inside the catalog answers its skill name and `catalog: true`; a path
 * outside it answers the resolved raw path and `catalog: false` — never
 * dropped (plan §3.5). A relative tool path resolves against the session cwd.
 *
 * @param {{byPath: Map<string, CatalogSkill>}|null|undefined} catalog
 * @param {unknown} path
 * @param {string|null|undefined} cwd
 * @returns {{name: string, catalog: boolean}}
 */
export function resolveSkillPath(catalog, path, cwd) {
  if (typeof path !== "string" || path.trim() === "") return { name: "", catalog: false };
  const absolute = isAbsolute(path) ? resolve(path) : resolve(cwd ?? process.cwd(), path);
  if (catalog !== null && catalog !== undefined) {
    const real = safeRealpath(absolute);
    const hit =
      catalog.byPath.get(real) ??
      catalog.byPath.get(normalizePathForCompare(real)) ??
      catalog.byPath.get(absolute) ??
      catalog.byPath.get(normalizePathForCompare(absolute));
    if (hit !== undefined) return { name: hit.name, catalog: true };
  }
  return { name: absolute, catalog: false };
}

/**
 * Is this name a skill the catalog knows? Used to keep a built-in CLI command
 * (`/help`, `/clear`) from being counted as a skill load.
 *
 * @param {{names: Set<string>}|null|undefined} catalog
 * @param {unknown} name
 * @returns {boolean}
 */
export function catalogHasSkill(catalog, name) {
  return catalog !== null && catalog !== undefined && typeof name === "string" && catalog.names.has(name);
}
