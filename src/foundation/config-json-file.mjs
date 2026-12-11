/**
 * Bounded tri-state JSON reader and atomic mode-preserving writer for
 * host-local config-root projections (`roles.json`, `skills.json`).
 *
 * Shared internal implementation eliminating duplicated file-I/O boilerplate:
 *   - bounded `stat` -> `readFile` -> `JSON.parse` -> `normalize`
 *   - tri-state result: missing (`present: false`), valid (`ok: true`), or unusable (`ok: false`)
 *   - atomic same-directory temp write + rename preserving an existing file's mode
 *
 * Node builtins + `constants.mjs` + `errors.mjs` only.
 */

import {
  mkdirSync,
  readFileSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { dirname } from "node:path";

import { CONFIG_DIR_ENV } from "./constants.mjs";
import { ERROR_CODE } from "./errors.mjs";
import { renameSyncWithRetry } from "./fs-atomic.mjs";

/** Distinguishes concurrent temp files in one process. */
let writeCounter = 0;

/**
 * Read, bound-check, parse, and normalize one host-local JSON config file.
 *
 * @param {string} file
 * @param {{
 *   label: string,
 *   maxBytes: number,
 *   normalize: (raw: unknown) => ({ok: true, value: any} | {ok: false, code: string, message: string}),
 *   readFile?: (path: string) => string,
 *   stat?: (path: string) => {size: number},
 * }} options
 */
export function readConfigJsonFile(file, options) {
  const label = options.label;
  const maxBytes = options.maxBytes;
  const normalize = options.normalize;
  const readFile = options.readFile ?? ((path) => readFileSync(path, "utf8"));
  const stat = options.stat ?? ((path) => statSync(path));

  let size;
  try {
    size = stat(file).size;
  } catch (err) {
    if (err?.code === "ENOENT") return { ok: true, present: false, value: null, file };
    return {
      ok: false,
      present: true,
      code: "unreadable",
      message: `cannot read the ${label} at ${file} (${err?.code ?? err?.message ?? "unknown error"})`,
      file,
    };
  }
  if (size > maxBytes) {
    return {
      ok: false,
      present: true,
      code: "too_large",
      message: `the ${label} at ${file} is larger than ${maxBytes} bytes`,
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
      message: `cannot read the ${label} at ${file} (${err?.code ?? err?.message ?? "unknown error"})`,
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
      message: `the ${label} at ${file} is not valid JSON (${err instanceof Error ? err.message : String(err)})`,
      file,
    };
  }

  const normalized = normalize(raw);
  if (!normalized.ok) {
    return {
      ok: false,
      present: true,
      code: normalized.code,
      message: `the ${label} at ${file} is unusable: ${normalized.message}`,
      file,
    };
  }
  return { ok: true, present: true, value: normalized.value, file };
}

/**
 * Write a host-local JSON config file atomically: same-directory temp file,
 * then rename over target, preserving an existing file's mode and cleaning up
 * the temp file on failure.
 *
 * @param {string} file
 * @param {object} document
 * @param {{
 *   label: string,
 *   deps?: {
 *     mkdirSync?: Function, writeFileSync?: Function, renameSync?: Function,
 *     unlinkSync?: Function, statSync?: Function,
 *   },
 * }} options
 */
export function writeConfigJsonFile(file, document, options) {
  const label = options.label;
  const deps = {
    mkdirSync,
    writeFileSync,
    renameSync: renameSyncWithRetry,
    unlinkSync,
    statSync,
    ...(options.deps ?? {}),
  };
  const text = `${JSON.stringify(document, null, 2)}\n`;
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
        `cannot write the ${label} at ${file} (${err?.code ?? err?.message ?? "unknown error"}). ` +
        `Point ${CONFIG_DIR_ENV} at a writable directory, or fix the file's permissions.`,
      file,
    };
  }
}
