#!/usr/bin/env node
/**
 * Every business string has one source, and this is the gate that keeps it that way.
 *
 * ---------------------------------------------------------------------------
 * The rule
 * ---------------------------------------------------------------------------
 *
 * TS-11 says a literal a second module needs is a named constant; TS-12 says a closed
 * enumeration has one definition. Until this gate existed both were review advice. A
 * review is a person looking at one diff; it cannot tell whether the tree already
 * grows a second copy of a word, still less whether today's commit grew one more.
 *
 * So the measurement is mechanical and the judgement stays editorial:
 *
 *   1. **The candidate values are derived, never listed.** They are read from the modules
 *      that already own them — the domain enumerations, the acceptance vocabulary, the
 *      error-code table, the configuration inventory and the foundation vocabularies the
 *      orchestrator imports (a foundation module may host the one literal of a value the
 *      domain declares, because the orchestrator may import only `src/foundation/**`). A
 *      hand-written list of values here would be the second source this gate exists to
 *      prevent.
 *   2. **The scanner reads JS source text** — `src/**` and `web/src/**`, `.mjs`, `.js` and
 *      a `.vue` file's `<script>` block. It asks one narrow question: does a string
 *      literal *equal to* a candidate value appear in a file other than the module that
 *      declares it? It does not try to understand whether the use is good; it counts.
 *   3. **The committed baseline is the ceiling.** This card does not refactor the
 *      existing copies — a sweep card follows. It records today's (value, file) counts in
 *      `test/fixtures/business-strings.baseline.json`; the gate fails when any pair grows
 *      above its baseline, naming the file and the value. A new constant reference adds
 *      nothing, so the rule is enforceable from the day the baseline lands.
 *
 * ---------------------------------------------------------------------------
 * What is *not* a second source — the language-necessary categories
 * ---------------------------------------------------------------------------
 *
 * A string can be spelled somewhere without being a second source of the value:
 *
 *   * **Import specifiers and object property keys** are syntactic positions, not values.
 *     The scanner skips a specifier (`import … from "./x.mjs"`, `import "x"`) and a quoted
 *     key (`{ "blocked": 1 }`). A ternary's arms are values and are counted;
 *   * **SQL text** is a separate language: the enum literals in a `CHECK (… IN (…))` clause
 *     are its own spelling, and a SQL statement cannot reference a JS constant. The
 *     scanner's surface is JS source, and `.sql` files are never read;
 *   * **Test descriptions** live under `test/`, outside the scan surface. A test that says
 *     `"blocked"` is describing the behaviour, not declaring a second value;
 *   * **User-visible copy** is translation, not a source. In the two named copy files
 *     (`web/src/i18n/catalogue.mjs`, `web/src/i18n/extra.mjs`) an object *value* is exempt;
 *     a code literal in the same file is still counted.
 *
 * The categories are written here and in `docs/agents/string-literals.md`; there is no
 * directory glob and no self-certifying "mirror" exemption. The one browser mirror is a
 * named entry in `NAMED_MIRRORS`, with the modules it mirrors: `web/src/lib/board-enums.js`
 * (TS-12's recorded copy, held in lockstep by `test/web/enums.drift.test.mjs`).
 *
 * ---------------------------------------------------------------------------
 * The baseline
 * ---------------------------------------------------------------------------
 *
 * `test/fixtures/business-strings.baseline.json` carries `{generated, counts}`, one
 * `{value, file, count}` row per pair. `--update` rewrites it from the current tree and
 * **refuses to raise** any count unless `--allow-increase` is passed: lowering the
 * baseline is the visible, reviewable action; raising it is a deliberate one.
 *
 * Exit: 0 = within the baseline · 1 = a pair grew (or --update refused a raise) ·
 *       2 = bad usage / unreadable root.
 *
 * Usage: node scripts/verify/business-strings.mjs [--update [--allow-increase]] [--root <dir>]
 */

import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { isEntryPoint } from "../../src/foundation/entry-guard.mjs";
import * as enums from "../../src/core/domain/enums.mjs";
import { CARD_ACCEPTANCE_MODES } from "../../src/core/domain/acceptance-mode.mjs";
import { ERROR_CODES } from "../../src/foundation/errors.mjs";
import * as boardVocabulary from "../../src/foundation/board-vocabulary.mjs";
import * as hostDisk from "../../src/foundation/host-disk.mjs";
import * as loopState from "../../src/foundation/loop-state.mjs";
import {
  ALL_CONFIG_KEYS,
  CLI_NAME,
  HUMAN_KIND,
  LABEL_GC_OFF,
  SKILL_NAME,
  STATUS_AWAITING,
  STATUS_BACKLOG,
  STATUS_BLOCKED,
  STATUS_CANCELED,
  STATUS_DONE,
  STATUS_IN_PROGRESS,
  STATUS_IN_REVIEW,
  STATUS_TODO,
  UNKNOWN_VALUE,
} from "../../src/foundation/constants.mjs";

/** Repository root, resolved from this file (`scripts/verify/`). */
export const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../..");

/** The committed baseline: `{ generated, counts: [{value, file, count}] }`. */
export const BASELINE_FILE = "test/fixtures/business-strings.baseline.json";

/** The directories the scan reads, as repository-relative prefixes. */
export const SWEEP_DIRS = Object.freeze(["src/", "web/src/"]);

/** The file types that carry JS source. A `.vue` file contributes only its script blocks. */
const SOURCE_EXTENSIONS = Object.freeze([".mjs", ".js", ".vue"]);

/**
 * Named user-visible-copy files. A literal that is the *value* of an object entry here is a
 * translation, not a second source. Named as files, never as a directory glob.
 */
export const COPY_FILES = Object.freeze([
  "web/src/i18n/catalogue.mjs",
  "web/src/i18n/extra.mjs",
]);

/**
 * Named browser mirrors (TS-12). The entry is one file and the modules it mirrors; a value
 * is exempt only when one of those modules owns it. The TS-12 drift test keeps the copy
 * honest, so this is not a self-certification.
 */
export const NAMED_MIRRORS = Object.freeze([
  Object.freeze({
    file: "web/src/lib/board-enums.js",
    mirrors: Object.freeze([
      "src/core/domain/enums.mjs",
      "src/core/domain/acceptance-mode.mjs",
      // TP-0524 — the remaining closed vocabularies the browser reads. The wire
      // literals live in foundation; the enumerations' definitions stay in core.
      "src/foundation/board-vocabulary.mjs",
      "src/foundation/constants.mjs",
      "src/foundation/errors.mjs",
      "src/core/domain/evolution.mjs",
    ]),
    reason: "TS-12 — web/ cannot import src/, so the browser copy is the recorded mirror",
  }),
]);

const ENUM_SOURCE = "src/core/domain/enums.mjs";
const ACCEPTANCE_SOURCE = "src/core/domain/acceptance-mode.mjs";
const ERRORS_SOURCE = "src/foundation/errors.mjs";
const CONSTANTS_SOURCE = "src/foundation/constants.mjs";

/**
 * Foundation vocabularies that host a **domain-declared** wire value.
 *
 * `src/orchestrator/**` may import only `src/foundation/**` (machine-checked by
 * `test/orchestrator/imports.test.mjs`), so a value the orchestrator must name lives as one
 * literal in a foundation vocabulary and the core enumeration derives from it (TS-12 keeps
 * the enumeration's definition in `core/domain`). That foundation module is therefore a
 * legitimate owner of the value: its literal is the source, not a copy.
 *
 * Only a value the domain already declares gains a foundation owner. A word that exists
 * **only** in a foundation vocabulary (a queue/ledger internal such as `processing`) is not
 * a candidate and not policed — extending the source model must not silently grow the set
 * of values the gate sweeps.
 */
const FOUNDATION_VOCABULARIES = Object.freeze([
  Object.freeze({
    file: "src/foundation/board-vocabulary.mjs",
    values: Object.freeze([
      boardVocabulary.TASK_KIND,
      boardVocabulary.TASK_KINDS,
      boardVocabulary.REVIEW_CARD_LABEL,
      boardVocabulary.COMMENT_KIND,
      boardVocabulary.COMMENT_KINDS,
      boardVocabulary.BLOCKED_REASON,
      boardVocabulary.BLOCKED_REASONS,
      boardVocabulary.ACCEPTANCE_MODE,
      boardVocabulary.CARD_ACCEPTANCE_MODES,
      boardVocabulary.INTAKE_STATUS,
      boardVocabulary.INTAKE_STATUSES,
      boardVocabulary.ACTIVITY_EVENT,
      boardVocabulary.ACTIVITY_EVENTS,
      // TP-0522 — the closed domain vocabularies the orchestrator must spell, with one
      // literal per value in foundation and the enumeration's definition in core.
      boardVocabulary.SESSION_STATUS,
      boardVocabulary.SESSION_STATUSES,
      boardVocabulary.DICTIONARY_KIND,
      boardVocabulary.DICTIONARY_KINDS,
      boardVocabulary.EVIDENCE_KIND,
      boardVocabulary.EVIDENCE_KINDS,
      boardVocabulary.ATTACHMENT_KIND,
      boardVocabulary.ATTACHMENT_KINDS,
      boardVocabulary.ACCEPTANCE_STATUS,
      boardVocabulary.ACCEPTANCE_STATUSES,
      boardVocabulary.AWAITING_REASON,
      boardVocabulary.AWAITING_REASONS,
      boardVocabulary.PRIORITY,
      boardVocabulary.PRIORITIES,
      boardVocabulary.RELATION_TYPE,
      boardVocabulary.RELATION_TYPES,
      boardVocabulary.LANDING_TIER,
      boardVocabulary.LANDING_TIERS,
      // The role-lane vocabulary: `worker` is the same spelling as the landing tier and
      // a different meaning; each has its own constant here.
      boardVocabulary.ROLE_LANE,
      boardVocabulary.ROLE_LANES,
      // TP-0611 — the settle analytics' turn outcome vocabulary: `failed` shares a
      // spelling with `SESSION_STATUS.FAILED` (claimed here); `completed` and
      // `interrupted` are foundation-only and stay outside the business-strings sweep.
      boardVocabulary.TURN_OUTCOME,
      boardVocabulary.TURN_OUTCOMES,
      // 0017 / ADR 0055 — `auto` target platform wildcard shares a spelling with
      // `ACCEPTANCE_MODE.AUTO` (claimed here); loop platform names and model sources
      // remain foundation-only and stay outside the business-strings sweep.
      boardVocabulary.LLM_ROUTING_TARGET_AUTO,
      // 0018 / TP-0751 — routing bootstrap statuses share spellings with intake/session/card
      // statuses (`pending`, `failed`, `canceled`, `completed`); claimed here.
      boardVocabulary.LLM_ROUTING_BOOTSTRAP_STATUS,
      boardVocabulary.LLM_ROUTING_BOOTSTRAP_STATUSES,
      // 0019 / BM-12 — run supplement statuses & author kinds share spellings with
      // intake/session/human vocabularies (`pending`, `failed`, `human`); claimed here.
      boardVocabulary.SUPPLEMENT_STATUS,
      boardVocabulary.SUPPLEMENT_STATUSES,
      boardVocabulary.SUPPLEMENT_AUTHOR_KIND,
      boardVocabulary.SUPPLEMENT_AUTHOR_KINDS,
      // 0021 — project lifecycle status vocabulary (`active`, `paused`, `archived`).
      boardVocabulary.PROJECT_STATUS,
      boardVocabulary.PROJECT_STATUSES,
    ]),
  }),
  Object.freeze({
    file: "src/foundation/loop-state.mjs",
    values: Object.freeze([
      loopState.QUEUE_KIND,
      loopState.QUEUE_KINDS,
      loopState.QUESTION_LANE_ROLE,
      loopState.QUEUE_STATUS,
      loopState.QUEUE_STATUSES,
      loopState.LEDGER_STATUS,
      loopState.LEDGER_STATUSES,
      // TP-0637 — the 待交付 record's outcome vocabulary, declared beside the row
      // vocabularies it orders (claim-only: a loop-internal word the domain does
      // not declare, such as `completed`, stays outside the sweep).
      loopState.DELIVERY_OUTCOME,
      loopState.DELIVERY_OUTCOMES,
      loopState.CONTROL_MODE,
      loopState.CONTROL_MODES,
      loopState.POOL_VERDICT,
      loopState.POOL_VERDICTS,
      loopState.SUPERVISOR_VERDICT,
      loopState.SUPERVISOR_VERDICTS,
    ]),
  }),
  Object.freeze({
    file: "src/foundation/host-disk.mjs",
    // TP-0826 — host data-volume low-watermark status vocabulary (`ok`/`low`/`unknown`/`disabled`).
    // `low` shares a spelling with `PRIORITY.LOW` (claimed here so `host-disk.mjs` is the
    // single owner of its status vocabulary); `ok` and `disabled` stay foundation-only and
    // outside the business-strings sweep.
    values: Object.freeze([hostDisk.DISK_STATUS]),
  }),
  Object.freeze({
    file: "src/foundation/constants.mjs",
    // TP-0491 — the card statuses' wire literals (TS-11); `enums.mjs` composes the
    // enumeration from them (TS-12), so the domain declares the value first.
    values: Object.freeze([
      UNKNOWN_VALUE,
      // TP-0522 — the actor kind's one reserved value. It is declared here and the
      // acceptance mode spells the same word; the declaration is a source, not a copy.
      HUMAN_KIND,
      STATUS_BACKLOG,
      STATUS_TODO,
      STATUS_IN_PROGRESS,
      STATUS_IN_REVIEW,
      STATUS_BLOCKED,
      STATUS_DONE,
      STATUS_CANCELED,
      STATUS_AWAITING,
      // TP-0605 — the `TASKD_LABEL_GC=off` switch word. It spells the acceptance mode's
      // `off` with a different meaning, so the switch carries its own constant beside
      // `LABEL_GC_ENV` (LABEL_GC_OFF); the declaration is a source, not a copy.
      LABEL_GC_OFF,
    ]),
  }),
]);

let candidates = null;

/**
 * Every candidate business value, mapped to the source files that declare it.
 *
 * Derived from the modules themselves: the domain enumerations' string-valued arrays and
 * objects, the acceptance vocabulary, the error-code *keys* (the wire code, not its prose
 * message), the configuration inventory plus the CLI names, and the foundation vocabularies
 * the orchestrator imports. The card statuses have two owners by design: the `STATUS_*`
 * wire literals in `constants.mjs` (TS-11) and the `STATUSES`/`STATUS` enumeration composed
 * from them in `enums.mjs` (TS-12). A bare string export is skipped on purpose — `enums.mjs`
 * re-exports `HUMAN_KIND` from `constants.mjs`, and the re-export is not a second
 * declaration.
 *
 * @returns {Map<string, Set<string>>}
 */
export function candidateValues() {
  if (candidates) return candidates;
  const found = new Map();
  const add = (value, owner) => {
    if (typeof value !== "string" || value === "") return;
    if (!found.has(value)) found.set(value, new Set());
    found.get(value).add(owner);
  };
  /** A foundation owner is added only where the domain already declared the value. */
  const claim = (value, owner) => {
    if (typeof value !== "string" || value === "") return;
    if (!found.has(value)) return;
    found.get(value).add(owner);
  };
  const walk = (value, owner, claimOnly = false) => {
    const visit = claimOnly ? claim : add;
    if (typeof value === "string") visit(value, owner);
    else if (Array.isArray(value)) value.forEach((member) => walk(member, owner, claimOnly));
    else if (value && typeof value === "object") Object.values(value).forEach((member) => walk(member, owner, claimOnly));
  };

  for (const value of Object.values(enums)) {
    if (typeof value === "string" || typeof value === "function") continue;
    walk(value, ENUM_SOURCE);
  }
  for (const value of CARD_ACCEPTANCE_MODES) add(value, ACCEPTANCE_SOURCE);
  for (const code of Object.keys(ERROR_CODES)) add(code, ERRORS_SOURCE);
  for (const value of [CLI_NAME, SKILL_NAME, ...ALL_CONFIG_KEYS]) add(value, CONSTANTS_SOURCE);
  for (const vocabulary of FOUNDATION_VOCABULARIES) {
    for (const group of vocabulary.values) walk(group, vocabulary.file, true);
  }

  candidates = found;
  return found;
}

/**
 * The JS text of one file. A Vue single-file component's template and style are markup and
 * CSS, not where a callback writes a business literal; only its script blocks are read.
 *
 * @param {string} file repository-relative path
 * @param {string} text the file's contents
 */
export function scriptText(file, text) {
  if (!file.endsWith(".vue")) return text;
  return [...String(text).matchAll(/<script\b[^>]*>([\s\S]*?)<\/script>/g)].map((match) => match[1]).join("\n");
}

const IDENT_START = /[A-Za-z_$]/;
const IDENT = /[A-Za-z0-9_$]/;
/** After these words a `/` opens a regex, not a division. */
const REGEX_PRECEDING_WORDS = new Set([
  "return", "case", "typeof", "instanceof", "in", "of", "new", "delete", "void", "yield", "await", "else", "do",
]);
/** A `/` after one of these characters is a division, so it opens no regex. */
const DIVISION_PRECEDING = /[A-Za-z0-9_$)\]}'"`]/;

/** A module specifier is a location, not a business value. */
function isPathLike(value) {
  return /^(?:\.{1,2}\/|\/|node:|#)/.test(value) || /\.(?:mjs|cjs|js|json|css|vue|wasm)$/.test(value);
}

/**
 * The string literals one file carries, after the syntactic exemptions. A leading shebang
 * line, comments, regex bodies, module specifiers and object property keys are skipped; a
 * template's static chunks are kept, so a pure `` `blocked` `` is a literal and an
 * interpolated one is not.
 *
 * @param {string} file repository-relative path (it selects the copy-file rule)
 * @param {string} text the file's contents
 * @returns {string[]}
 */
export function literalsIn(file, text) {
  const body = scriptText(file, text);
  const n = body.length;
  const literals = [];
  // `mode` is the lexer's state; the stack tracks `${ … }` inside template literals.
  let mode = "code";
  // A shebang is not JS. Its slashes would otherwise open a regex that eats the file's first
  // comment or quote, so the scan starts after that line.
  let i = 0;
  if (body.startsWith("#!")) {
    const newline = body.indexOf("\n");
    i = newline === -1 ? n : newline + 1;
  }
  let quoteStart = -1;
  let chunkStart = -1;
  let inClass = false;
  let prevSignificant = "";
  let lastWord = "";
  const stack = [];

  const remember = (value, open, close, word) => {
    literals.push({ value, open, close, word });
  };
  const flushChunk = (end) => {
    if (chunkStart !== -1 && end > chunkStart) remember(body.slice(chunkStart, end), chunkStart - 1, end, "");
    chunkStart = -1;
  };

  while (i < n) {
    const char = body[i];

    if (mode === "line") {
      if (char === "\n") mode = "code";
      i += 1;
      continue;
    }
    if (mode === "block") {
      if (char === "*" && body[i + 1] === "/") {
        mode = "code";
        i += 2;
      } else i += 1;
      continue;
    }
    if (mode === "single" || mode === "double") {
      if (char === "\\") {
        i += 2;
        continue;
      }
      if (char === (mode === "single" ? "'" : '"')) {
        remember(body.slice(quoteStart + 1, i), quoteStart, i, lastWord);
        mode = "code";
        prevSignificant = char;
        lastWord = "";
      }
      i += 1;
      continue;
    }
    if (mode === "regex") {
      if (char === "\\") {
        i += 2;
        continue;
      }
      if (char === "[") inClass = true;
      else if (char === "]") inClass = false;
      else if (char === "/" && !inClass) {
        i += 1;
        while (i < n && IDENT.test(body[i])) i += 1; // flags
        mode = "code";
        prevSignificant = "/";
        lastWord = "";
        continue;
      }
      i += 1;
      continue;
    }
    if (mode === "template") {
      if (char === "\\") {
        i += 2;
        continue;
      }
      if (char === "`") {
        flushChunk(i);
        mode = "code";
        prevSignificant = "`";
        lastWord = "";
        i += 1;
        continue;
      }
      if (char === "$" && body[i + 1] === "{") {
        flushChunk(i);
        stack.push({ kind: "expr", braces: 0 });
        mode = "code";
        prevSignificant = "{";
        lastWord = "";
        i += 2;
        continue;
      }
      i += 1;
      continue;
    }

    // code
    if (char === "/" && body[i + 1] === "/") {
      mode = "line";
      i += 2;
      continue;
    }
    if (char === "/" && body[i + 1] === "*") {
      mode = "block";
      i += 2;
      continue;
    }
    if (char === "'" || char === '"') {
      mode = char === "'" ? "single" : "double";
      quoteStart = i;
      i += 1;
      continue;
    }
    if (char === "`") {
      mode = "template";
      chunkStart = i + 1;
      i += 1;
      continue;
    }
    if (char === "/" && regexAllowed(prevSignificant, lastWord)) {
      mode = "regex";
      inClass = false;
      i += 1;
      continue;
    }
    if (char === "}" && stack.length > 0 && stack[stack.length - 1].kind === "expr") {
      if (stack[stack.length - 1].braces === 0) {
        stack.pop();
        mode = "template";
        chunkStart = i + 1;
        prevSignificant = "}";
        i += 1;
        continue;
      }
      stack[stack.length - 1].braces -= 1;
      prevSignificant = char;
      i += 1;
      continue;
    }
    if (char === "{" && stack.length > 0 && stack[stack.length - 1].kind === "expr") {
      stack[stack.length - 1].braces += 1;
    }
    if (IDENT_START.test(char)) {
      let end = i + 1;
      while (end < n && IDENT.test(body[end])) end += 1;
      lastWord = body.slice(i, end);
      prevSignificant = body[end - 1];
      i = end;
      continue;
    }
    if (!/\s/.test(char)) {
      prevSignificant = char;
      lastWord = "";
    }
    i += 1;
  }

  return literals.filter((literal) => countsIn(file, body, literal)).map((literal) => literal.value);
}

function regexAllowed(prevSignificant, lastWord) {
  if (lastWord !== "" && REGEX_PRECEDING_WORDS.has(lastWord)) return true;
  if (prevSignificant === "") return true;
  return !DIVISION_PRECEDING.test(prevSignificant);
}

/** The non-space character before `open`, and the one after `close`. */
function neighbours(body, literal) {
  let before = literal.open - 1;
  while (before >= 0 && /\s/.test(body[before])) before -= 1;
  let after = literal.close + 1;
  while (after < body.length && /\s/.test(body[after])) after += 1;
  return { previous: before >= 0 ? body[before] : "", next: after < body.length ? body[after] : "" };
}

/** Whether one literal is a business value rather than one of the exempt syntactic positions. */
function countsIn(file, body, literal) {
  const { value, word } = literal;
  if (isPathLike(value)) return false; // a module specifier
  if (word === "from" || word === "import" || word === "require") return false; // import / require
  const { previous, next } = neighbours(body, literal);
  if (next === ":" && (previous === "{" || previous === "," || previous === "[")) return false; // property key
  if (COPY_FILES.includes(file) && previous === ":") return false; // translation value
  return true;
}

/** The mirror entry whose file this is, or null. */
function mirrorFor(file) {
  return NAMED_MIRRORS.find((mirror) => mirror.file === file) ?? null;
}

/**
 * The source files the scan reads. Git's tracked set when there is a checkout; otherwise a
 * walk of the two sweep directories (the verification image carries no `.git`).
 *
 * @param {string} root
 * @returns {string[]}
 */
export function listSourceFiles(root = ROOT) {
  const wanted = (file) => SWEEP_DIRS.some((dir) => file.startsWith(dir)) && SOURCE_EXTENSIONS.some((ext) => file.endsWith(ext));
  try {
    const out = execFileSync("git", ["ls-files", "-z"], { cwd: root, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] });
    const tracked = out.split("\0").filter((file) => file !== "" && wanted(file));
    if (tracked.length > 0) return tracked;
  } catch {
    /* no git — fall through to the walk */
  }
  const found = [];
  const walk = (dir) => {
    let entries;
    try {
      entries = readdirSync(join(root, dir), { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (entry.name === "node_modules" || entry.name.startsWith(".")) continue;
      const child = `${dir}/${entry.name}`;
      if (entry.isDirectory()) walk(child);
      else if (entry.isFile() && wanted(child)) found.push(child);
    }
  };
  for (const dir of SWEEP_DIRS) walk(dir.replace(/\/$/, ""));
  return found.sort();
}

/** The `value\0file` key a scan row and a baseline row are joined on. */
const rowKey = (value, file) => `${value}\0${file}`;

/**
 * The duplicated literals in one tree: `{ rows, totals }`, rows keyed by (value, file).
 *
 * A literal in the module that declares the value is the first source, not a duplicate; a
 * value in a named mirror file that mirrors its owner is the recorded copy. Everything else
 * is counted.
 *
 * @param {string} root
 * @returns {{rows: Map<string, {value: string, file: string, count: number}>, totals: Map<string, number>}}
 */
export function scan(root = ROOT) {
  const values = candidateValues();
  const rows = new Map();
  for (const file of listSourceFiles(root)) {
    let text;
    try {
      text = readFileSync(join(root, file), "utf8");
    } catch {
      continue; // unreadable or a dangling symlink: not a text file, not our business
    }
    const mirror = mirrorFor(file);
    for (const value of literalsIn(file, text)) {
      const owners = values.get(value);
      if (!owners) continue;
      if (owners.has(file)) continue; // the declaring module
      if (mirror !== null && mirror.mirrors.some((source) => owners.has(source))) continue; // the named mirror
      const key = rowKey(value, file);
      const row = rows.get(key) ?? { value, file, count: 0 };
      row.count += 1;
      rows.set(key, row);
    }
  }
  const totals = new Map();
  for (const row of rows.values()) totals.set(row.value, (totals.get(row.value) ?? 0) + row.count);
  return { rows, totals };
}

function readBaseline(root) {
  const path = join(root, BASELINE_FILE);
  if (!existsSync(path)) return { entries: [], problems: [] };
  let doc;
  try {
    doc = JSON.parse(readFileSync(path, "utf8"));
  } catch (err) {
    return { entries: [], problems: [`${BASELINE_FILE}: ${err.message}`] };
  }
  if (!Array.isArray(doc.counts)) {
    return { entries: [], problems: [`${BASELINE_FILE}: needs a \`counts\` array of \`{value, file, count}\` rows`] };
  }
  const entries = [];
  const problems = [];
  const seen = new Set();
  for (const entry of doc.counts) {
    if (
      entry === null ||
      typeof entry !== "object" ||
      typeof entry.value !== "string" ||
      typeof entry.file !== "string" ||
      !Number.isInteger(entry.count) ||
      entry.count < 1
    ) {
      problems.push(`${BASELINE_FILE}: every row needs a string \`value\`, a string \`file\` and a positive integer \`count\``);
      continue;
    }
    const key = rowKey(entry.value, entry.file);
    if (seen.has(key)) {
      problems.push(`${BASELINE_FILE}: "${entry.value}" in "${entry.file}" appears twice — one row per (value, file)`);
      continue;
    }
    seen.add(key);
    entries.push({ value: entry.value, file: entry.file, count: entry.count });
  }
  return { entries, problems };
}

/**
 * Compare the tree with its baseline.
 *
 * @param {string} root
 * @returns {{ok: boolean, problems: string[], rows: object[], totals: Map<string, number>, stale: object[]}}
 */
export function analyze(root = ROOT) {
  const { rows, totals } = scan(root);
  const baseline = readBaseline(root);
  const problems = [...baseline.problems];

  const recorded = new Map();
  for (const entry of baseline.entries) recorded.set(rowKey(entry.value, entry.file), entry.count);

  for (const row of rows.values()) {
    const limit = recorded.get(rowKey(row.value, row.file)) ?? 0;
    if (row.count <= limit) continue;
    problems.push(
      `${row.file}: "${row.value}" appears ${row.count} time(s) (baseline ${limit}). A business string has ` +
        `one source — reference it through the module that declares it (a named enum member, or the owning ` +
        `constant) instead of spelling the literal again. Where no such reference exists yet, a deliberate ` +
        `new copy is \`--update --allow-increase\` with a reason in the review.`,
    );
  }

  const stale = baseline.entries.filter((entry) => (rows.get(rowKey(entry.value, entry.file))?.count ?? 0) < entry.count);
  problems.sort();
  return { ok: problems.length === 0, problems, rows: [...rows.values()], totals, stale };
}

/** The counts to write, sorted so the file's diff is reviewable. */
function currentCounts(root) {
  const { rows } = scan(root);
  return [...rows.values()]
    .map((row) => ({ value: row.value, file: row.file, count: row.count }))
    .sort((a, b) => (a.value < b.value ? -1 : a.value > b.value ? 1 : a.file < b.file ? -1 : 1));
}

/** @param {string[]} args — the arguments after `node <file>`; see the guard at the end. */
function main(args) {
  if (args.includes("--help") || args.includes("-h")) {
    console.log("usage: node scripts/verify/business-strings.mjs [--update [--allow-increase]] [--root <dir>]");
    return 0;
  }
  const known = new Set(["--update", "--allow-increase", "--root"]);
  const unknown = args.filter((arg) => arg.startsWith("-") && !known.has(arg));
  if (unknown.length > 0) {
    console.error(`unknown option ${unknown[0]}; usage: node scripts/verify/business-strings.mjs [--update [--allow-increase]] [--root <dir>]`);
    return 2;
  }
  const rootFlag = args.indexOf("--root");
  if (rootFlag !== -1 && args[rootFlag + 1] === undefined) {
    console.error("--root needs a directory");
    return 2;
  }
  const root = rootFlag === -1 ? ROOT : resolve(args[rootFlag + 1]);

  if (args.includes("--update") && !args.includes("--allow-increase")) {
    const baseline = readBaseline(root);
    const recorded = new Map(baseline.entries.map((entry) => [rowKey(entry.value, entry.file), entry.count]));
    const raised = currentCounts(root).filter((row) => row.count > (recorded.get(rowKey(row.value, row.file)) ?? 0));
    if (raised.length > 0) {
      console.error(`business-strings: refusing to raise the baseline for ${raised.length} (value, file) pair(s):`);
      for (const row of raised) console.error(`  ✗ ${row.file}: "${row.value}" ${recorded.get(rowKey(row.value, row.file)) ?? 0} → ${row.count}`);
      console.error("\nthe baseline may only go down. A deliberate new copy needs `--allow-increase`, and a reason in the review.");
      return 1;
    }
  }

  if (args.includes("--update")) {
    const counts = currentCounts(root);
    const doc = { generated: new Date().toISOString().slice(0, 10), counts };
    writeFileSync(join(root, BASELINE_FILE), `${JSON.stringify(doc, null, 2)}\n`);
    console.log(`business-strings: baseline written — ${counts.length} (value, file) pair(s), ${doc.generated}`);
    return 0;
  }

  let result;
  try {
    result = analyze(root);
  } catch (err) {
    console.error(`business-strings: ${err.message}`);
    return 2;
  }

  if (!result.ok) {
    for (const problem of result.problems) console.error(`  ✗ ${problem}`);
    console.error(`\nbusiness-strings: ${result.problems.length} problem(s). TS-11/TS-12: a business string has one source.`);
    return 1;
  }

  const values = [...result.totals.entries()].sort((a, b) => (a[0] < b[0] ? -1 : 1));
  for (const [value, total] of values) console.log(`${value}\t${total}`);
  const stale = result.stale.length > 0
    ? ` — ${result.stale.length} baseline row(s) now sit below their recorded count; \`--update\` lowers it`
    : "";
  console.log(
    `business-strings: OK — ${result.rows.length} (value, file) pair(s) within the baseline, ` +
      `${values.length} value(s) outside their source module${stale}`,
  );
  return 0;
}

// Guarded so the test suite can import the module without running the gate against whatever
// tree the importer happens to be in.
if (isEntryPoint(import.meta.url)) {
  process.exit(main(process.argv.slice(2)));
}
