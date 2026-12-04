/**
 * The skill origin ledger's file — `<config root>/skills.json`, beside
 * `roles.json` and `projects.json` (TP-0589 · BM-15).
 *
 * Host-local state, not a board table: `MEERKAT_TASKPANEL_CONFIG_DIR` relocates
 * it, `/skills.json` is gitignored and dockerignored, and nothing here contacts
 * a board. The rules are `role-catalog-file.mjs`'s, on purpose: reads are
 * bounded, writes are atomic (temp file then rename), a missing file is the
 * bootstrap state, and a malformed or oversized one is reported and treated as
 * absent — never half-applied.
 */

import {
  mkdirSync,
  readFileSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";

import { resolveConfigDir } from "./agent-paths.mjs";
import { ERROR_CODE } from "./errors.mjs";
import {
  SKILL_ORIGIN_FILENAME,
  SKILL_ORIGIN_MAX_BYTES,
  normalizeSkillOriginLedger,
} from "./skill-origin.mjs";

/**
 * The one machine-local ledger path: under the config root (the program root,
 * or `MEERKAT_TASKPANEL_CONFIG_DIR`).
 *
 * @param {NodeJS.ProcessEnv} [env]
 * @param {{cwd?: string, root?: string}} [options]
 * @returns {string} an absolute path
 */
export function defaultSkillOriginPath(env = process.env, options = {}) {
  return join(resolveConfigDir({ env, cwd: options.cwd, root: options.root }), SKILL_ORIGIN_FILENAME);
}

/**
 * Read and validate the ledger — the three shapes `readRoleCatalog` answers:
 * not written yet, valid, or present but unusable.
 *
 * @param {string} file
 * @param {{
 *   readFile?: (path: string) => string,
 *   stat?: (path: string) => {size: number},
 *   maxBytes?: number,
 * }} [deps]
 */
export function readSkillOriginLedger(file, deps = {}) {
  const readFile = deps.readFile ?? ((path) => readFileSync(path, "utf8"));
  const stat = deps.stat ?? ((path) => statSync(path));
  const maxBytes = deps.maxBytes ?? SKILL_ORIGIN_MAX_BYTES;

  let size;
  try {
    size = stat(file).size;
  } catch (err) {
    if (err?.code === "ENOENT") return { ok: true, present: false, ledger: null, file };
    return {
      ok: false,
      present: true,
      code: "unreadable",
      message: `cannot read the skill origin ledger at ${file} (${err?.code ?? err?.message ?? "unknown error"})`,
      file,
    };
  }
  if (size > maxBytes) {
    return {
      ok: false,
      present: true,
      code: "too_large",
      message: `the skill origin ledger at ${file} is larger than ${maxBytes} bytes`,
      file,
    };
  }

  let text;
  try {
    text = readFile(file);
  } catch (err) {
    return {
      ok: false,
      present: true,
      code: "unreadable",
      message: `cannot read the skill origin ledger at ${file} (${err?.code ?? err?.message ?? "unknown error"})`,
      file,
    };
  }

  let raw;
  try {
    raw = JSON.parse(text);
  } catch (err) {
    return {
      ok: false,
      present: true,
      code: "malformed",
      message: `the skill origin ledger at ${file} is not valid JSON (${err instanceof Error ? err.message : String(err)})`,
      file,
    };
  }

  const normalized = normalizeSkillOriginLedger(raw);
  if (!normalized.ok) {
    return {
      ok: false,
      present: true,
      code: normalized.code,
      message: `the skill origin ledger at ${file} is unusable: ${normalized.message}`,
      file,
    };
  }
  return { ok: true, present: true, ledger: normalized.ledger, file };
}

/** Distinguishes concurrent temp files in one process. */
let writeCounter = 0;

/**
 * Write the ledger atomically: a same-directory temp file, then a rename over
 * the target. An existing file's mode is preserved.
 *
 * @param {string} file
 * @param {object} ledger
 * @param {{deps?: {
 *   mkdirSync?: Function, writeFileSync?: Function, renameSync?: Function,
 *   unlinkSync?: Function, statSync?: Function,
 * }}} [options]
 */
export function writeSkillOriginLedger(file, ledger, options = {}) {
  const deps = {
    mkdirSync,
    writeFileSync,
    renameSync,
    unlinkSync,
    statSync,
    ...(options.deps ?? {}),
  };
  const text = `${JSON.stringify(ledger, null, 2)}\n`;
  const temp = `${file}.tmp-${process.pid}-${writeCounter}`;
  writeCounter += 1;

  let mode;
  try {
    mode = deps.statSync(file).mode & 0o777;
  } catch {
    mode = null;
  }

  try {
    deps.mkdirSync(dirname(file), { recursive: true });
    deps.writeFileSync(temp, text, mode === null ? "utf8" : { encoding: "utf8", mode });
    deps.renameSync(temp, file);
    return { ok: true, file, bytes: Buffer.byteLength(text, "utf8") };
  } catch (err) {
    try {
      deps.unlinkSync(temp);
    } catch {
      // The temp file was never created (or is already gone): nothing to clean.
    }
    return {
      ok: false,
      code: ERROR_CODE.CLI_IO,
      message:
        `cannot write the skill origin ledger at ${file} (${err?.code ?? err?.message ?? "unknown error"}). ` +
        "Point MEERKAT_TASKPANEL_CONFIG_DIR at a writable directory, or fix the file's permissions.",
      file,
    };
  }
}
