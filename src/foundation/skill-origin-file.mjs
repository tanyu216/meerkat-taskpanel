/**
 * The skill origin ledger's file — `<config root>/skills.json`, beside
 * `roles.json` and `projects.json` (TP-0589 · BM-15).
 *
 * Delegates bounded tri-state reading and mode-preserving atomic writes to
 * `config-json-file.mjs`.
 */

import { join } from "node:path";

import { resolveConfigDir } from "./agent-paths.mjs";
import { readConfigJsonFile, writeConfigJsonFile } from "./config-json-file.mjs";
import {
  SKILL_ORIGIN_FILENAME,
  SKILL_ORIGIN_MAX_BYTES,
  normalizeSkillOriginLedger,
} from "./skill-origin.mjs";

const LABEL = "skill origin ledger";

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
 * Read and validate the ledger.
 *
 * @param {string} file
 * @param {{
 *   readFile?: (path: string) => string,
 *   stat?: (path: string) => {size: number},
 *   maxBytes?: number,
 * }} [deps]
 */
export function readSkillOriginLedger(file, deps = {}) {
  const read = readConfigJsonFile(file, {
    label: LABEL,
    maxBytes: deps.maxBytes ?? SKILL_ORIGIN_MAX_BYTES,
    readFile: deps.readFile,
    stat: deps.stat,
    normalize(raw) {
      const res = normalizeSkillOriginLedger(raw);
      return res.ok ? { ok: true, value: res.ledger } : res;
    },
  });
  if (!read.ok) return read;
  return { ok: true, present: read.present, ledger: read.value, file: read.file };
}

/**
 * Write the ledger atomically: a same-directory temp file, then a rename over
 * the target. An existing file's mode is preserved.
 *
 * @param {string} file
 * @param {object} ledger
 * @param {{deps?: object}} [options]
 */
export function writeSkillOriginLedger(file, ledger, options = {}) {
  return writeConfigJsonFile(file, ledger, { label: LABEL, deps: options.deps });
}
