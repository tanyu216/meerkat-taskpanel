/**
 * The local role catalog's file — `<config root>/roles.json`, beside
 * `projects.json` and the per-kind `.env.<kind>` files.
 *
 * Delegates bounded tri-state reading and mode-preserving atomic writes to
 * `config-json-file.mjs`.
 */

import { join } from "node:path";

import { resolveConfigDir } from "./agent-paths.mjs";
import { readConfigJsonFile, writeConfigJsonFile } from "./config-json-file.mjs";
import {
  ROLE_CATALOG_FILENAME,
  ROLE_CATALOG_MAX_BYTES,
  normalizeRoleCatalog,
} from "./role-catalog.mjs";

const LABEL = "role catalog";

/**
 * The one machine-local catalog path: under the config root (the program root,
 * or `MEERKAT_TASKPANEL_CONFIG_DIR`).
 *
 * @param {NodeJS.ProcessEnv} [env]
 * @param {{cwd?: string, root?: string}} [options]
 * @returns {string} an absolute path
 */
export function defaultRoleCatalogPath(env = process.env, options = {}) {
  return join(resolveConfigDir({ env, cwd: options.cwd, root: options.root }), ROLE_CATALOG_FILENAME);
}

/**
 * Read and validate the catalog.
 *
 * @param {string} file
 * @param {{
 *   readFile?: (path: string) => string,
 *   stat?: (path: string) => {size: number},
 *   maxBytes?: number,
 * }} [deps]
 */
export function readRoleCatalog(file, deps = {}) {
  const read = readConfigJsonFile(file, {
    label: LABEL,
    maxBytes: deps.maxBytes ?? ROLE_CATALOG_MAX_BYTES,
    readFile: deps.readFile,
    stat: deps.stat,
    normalize(raw) {
      const res = normalizeRoleCatalog(raw);
      return res.ok ? { ok: true, value: res.catalog } : res;
    },
  });
  if (!read.ok) return read;
  return { ok: true, present: read.present, catalog: read.value, file: read.file };
}

/**
 * Write the catalog atomically: a same-directory temp file, then a rename over
 * the target. An existing file's mode is preserved.
 *
 * @param {string} file
 * @param {object} catalog
 * @param {{deps?: object}} [options]
 */
export function writeRoleCatalog(file, catalog, options = {}) {
  return writeConfigJsonFile(file, catalog, { label: LABEL, deps: options.deps });
}
