/**
 * Cross-platform filesystem, path and Windows batch-launch primitives.
 *
 * Leaf module in `src/foundation/`: Node builtins only, no board/surface imports.
 *
 *   * `sleepSync`: pure synchronous wait via `Atomics.wait` (no external `sleep` binary).
 *   * `renameSyncWithRetry`: atomic file replacement with short backoff retries on
 *     `win32` when antivirus, indexers or concurrent readers transiently lock the
 *     destination (`EPERM` / `EACCES` / `EBUSY`).
 *   * `isAbsoluteForPlatform`, `isCaseInsensitivePlatform`, `normalizePathForCompare`,
 *     `pathsEqual`: platform-aware path checks injectable for unit tests.
 *   * `npmCommand`, `quoteWin32CmdArg`, `prepareWin32BatchSpawn`: safe Windows
 *     `.cmd`/`.bat` launching without `shell: true` (avoids Node 22+ `EINVAL` and
 *     `DEP0190` while neutralizing `cmd.exe` metacharacters).
 */

import { chmodSync, readdirSync, renameSync, rmSync } from "node:fs";
import { join, posix, win32 } from "node:path";

/** Error codes Windows raises when a rename target is transiently locked. */
export const WINDOWS_RETRYABLE_RENAME_CODES = Object.freeze(["EPERM", "EACCES", "EBUSY"]);

/** Short exponential-ish retry delays (ms) for Windows `renameSync` contention. */
export const DEFAULT_RENAME_RETRY_DELAYS_MS = Object.freeze([10, 25, 50, 100, 200]);

const SLEEP_BUFFER = new SharedArrayBuffer(4);
const SLEEP_VIEW = new Int32Array(SLEEP_BUFFER);

/**
 * Synchronous sleep via `Atomics.wait` — pure Node builtin, no external process.
 *
 * @param {number} ms
 */
export function sleepSync(ms) {
  const duration = Number(ms);
  if (!Number.isFinite(duration) || duration <= 0) return;
  Atomics.wait(SLEEP_VIEW, 0, 0, Math.ceil(duration));
}

/**
 * Atomically replace `to` with `from`, retrying transient Windows file locks.
 *
 * On non-Windows platforms `rename` runs once with no retry loop. On `win32`,
 * `EPERM`, `EACCES` and `EBUSY` are retried after short backoff delays before
 * rethrowing the final error.
 *
 * @param {string} from
 * @param {string} to
 * @param {{
 *   platform?: string,
 *   rename?: (from: string, to: string) => void,
 *   sleep?: (ms: number) => void,
 *   delaysMs?: readonly number[],
 * }} [options]
 */
export function renameSyncWithRetry(from, to, options = {}) {
  const platform = options.platform ?? process.platform;
  const rename = typeof options.rename === "function" ? options.rename : renameSync;
  if (platform !== "win32") {
    rename(from, to);
    return;
  }
  const sleep = typeof options.sleep === "function" ? options.sleep : sleepSync;
  const delays = Array.isArray(options.delaysMs) ? options.delaysMs : DEFAULT_RENAME_RETRY_DELAYS_MS;
  for (let attempt = 0; ; attempt += 1) {
    try {
      rename(from, to);
      return;
    } catch (err) {
      const retryable = WINDOWS_RETRYABLE_RENAME_CODES.includes(err?.code);
      if (!retryable || attempt >= delays.length) throw err;
      sleep(delays[attempt]);
    }
  }
}

function clearReadOnlyTree(target) {
  try {
    chmodSync(target, 0o700);
  } catch {
    /* ignore */
  }
  let entries;
  try {
    entries = readdirSync(target, { withFileTypes: true });
  } catch {
    return;
  }
  for (const entry of entries) {
    const child = join(target, entry.name);
    if (entry.isDirectory()) {
      clearReadOnlyTree(child);
    } else {
      try {
        chmodSync(child, 0o600);
      } catch {
        /* ignore */
      }
    }
  }
}

/**
 * Remove a file or directory tree with transient-lock retries on Windows
 * (including read-only `.git/objects` packfiles that raise `EPERM` on `win32`).
 *
 * @param {string} target
 * @param {{
 *   recursive?: boolean,
 *   force?: boolean,
 *   maxRetries?: number,
 *   retryDelay?: number,
 *   platform?: string,
 *   rm?: typeof rmSync,
 * }} [options]
 */
export function rmSyncWithRetry(target, options = {}) {
  const platform = options.platform ?? process.platform;
  const rm = typeof options.rm === "function" ? options.rm : rmSync;
  const rmOpts = {
    recursive: options.recursive ?? true,
    force: options.force ?? true,
    ...(platform === "win32"
      ? { maxRetries: options.maxRetries ?? 6, retryDelay: options.retryDelay ?? 50 }
      : {}),
  };
  try {
    rm(target, rmOpts);
  } catch (err) {
    if (platform !== "win32" || !WINDOWS_RETRYABLE_RENAME_CODES.includes(err?.code)) throw err;
    clearReadOnlyTree(target);
    rm(target, rmOpts);
  }
}

/**
 * Whether `platform` typically uses a case-insensitive filesystem.
 *
 * @param {string} [platform]
 * @returns {boolean}
 */
export function isCaseInsensitivePlatform(platform = process.platform) {
  return platform === "win32" || platform === "darwin";
}

/**
 * Normalize a path string for equality/prefix comparison on `platform`.
 *
 * @param {string} value
 * @param {string} [platform]
 * @returns {string}
 */
export function normalizePathForCompare(value, platform = process.platform) {
  const text = String(value);
  return isCaseInsensitivePlatform(platform) ? text.toLowerCase() : text;
}

/**
 * Compare two resolved paths with case-folding on case-insensitive platforms.
 *
 * @param {string} a
 * @param {string} b
 * @param {string} [platform]
 * @returns {boolean}
 */
export function pathsEqual(a, b, platform = process.platform) {
  return normalizePathForCompare(a, platform) === normalizePathForCompare(b, platform);
}

/**
 * Platform-aware `path.isAbsolute`, injectable for unit tests.
 *
 * @param {unknown} value
 * @param {string} [platform]
 * @returns {boolean}
 */
export function isAbsoluteForPlatform(value, platform = process.platform) {
  if (typeof value !== "string" || value.length === 0) return false;
  return platform === "win32" ? win32.isAbsolute(value) : posix.isAbsolute(value);
}

/**
 * Return the platform's npm executable name (`npm.cmd` on Windows, `npm` elsewhere).
 *
 * @param {string} [platform]
 * @returns {string}
 */
export function npmCommand(platform = process.platform) {
  return platform === "win32" ? "npm.cmd" : "npm";
}

/**
 * Whether a command path refers to a Windows batch script (`.cmd` or `.bat`).
 *
 * @param {string} command
 * @returns {boolean}
 */
export function isWindowsBatchCommand(command) {
  return typeof command === "string" && /\.(cmd|bat)$/i.test(command.trim());
}

const WIN32_CMD_META_RE = /[()%!^"<>&|]/g;

/**
 * Quote and double-caret-escape one argument for a Windows `.cmd`/`.bat`
 * invoked via `cmd.exe /d /s /c`.
 *
 * Applies MSVC CRT double-quote escaping followed by two passes of `cmd.exe`
 * metacharacter `^`-escaping (`( ) % ! ^ " < > & |`):
 *
 *   1. Pass 1 (`ComSpec /d /s /c`) strips the outer `^` layer without entering
 *      quote mode or executing shell operators, passing a still-escaped tail
 *      into the batch script's `%*`.
 *   2. Pass 2 (batch expansion of `%*`) strips the inner `^` layer without
 *      letting `\"` prematurely close a quote and expose `&`/`|`/`<`/`>`
 *      (prevents BatBadBut / CVE-2024-24576), delivering the CRT-quoted literal
 *      to the child executable.
 *
 * @param {string} arg
 * @returns {string}
 */
export function quoteWin32CmdArg(arg) {
  const text = String(arg);
  if (/[\0\r\n]/.test(text)) {
    throw new TypeError("Windows batch arguments cannot contain NUL, CR, or LF characters");
  }
  const crtQuoted = `"${text.replace(/(\\*)"/g, '$1$1\\"').replace(/(\\*)$/, "$1$1")}"`;
  return crtQuoted.replace(WIN32_CMD_META_RE, "^$&").replace(WIN32_CMD_META_RE, "^$&");
}

/**
 * Build a safe `spawn`/`spawnSync` specification for a Windows `.cmd`/`.bat` file.
 *
 * Uses `ComSpec /d /s /c` with `windowsVerbatimArguments: true` and `windowsHide: true`
 * rather than `shell: true`, avoiding Node >= 22's `EINVAL` on direct batch spawn and
 * `DEP0190` warnings while safely escaping every argument.
 *
 * @param {string} command
 * @param {readonly string[]} args
 * @param {{env?: NodeJS.ProcessEnv}} [options]
 * @returns {{command: string, args: string[], options: {windowsVerbatimArguments: true, windowsHide: true}}}
 */
export function prepareWin32BatchSpawn(command, args = [], options = {}) {
  const env = options.env ?? process.env;
  const cmdText = String(command);
  if (/[\0\r\n"%]/.test(cmdText)) {
    throw new TypeError("Windows batch command path cannot contain quotes, percent signs, or control characters");
  }
  const comspec = env.ComSpec || env.COMSPEC || "cmd.exe";
  const escapedArgs = args.map((arg) => quoteWin32CmdArg(arg));
  // Quoting a bare PATH-resolved batch name (`"npm.cmd"`) triggers a Windows
  // cmd.exe quirk where `%~dp0` inside the batch script expands to `cwd`
  // instead of the script's own directory. Leave simple bare names unquoted;
  // paths with directories or spaces stay quoted (their drive/dir fixes `%~dp0`).
  const quotedCmd = /^[A-Za-z0-9._-]+$/.test(cmdText) ? cmdText : `"${cmdText}"`;
  const inner = [quotedCmd, ...escapedArgs].join(" ");
  return {
    command: comspec,
    args: ["/d", "/s", "/c", `"${inner}"`],
    options: { windowsVerbatimArguments: true, windowsHide: true },
  };
}

/**
 * Build a cross-platform `spawn`/`spawnSync` specification for `npm`.
 *
 * @param {readonly string[]} args
 * @param {{platform?: string, env?: NodeJS.ProcessEnv}} [options]
 * @returns {{command: string, args: string[], options: Record<string, unknown>}}
 */
export function npmSpawnSpec(args = [], options = {}) {
  const platform = options.platform ?? process.platform;
  if (platform === "win32") {
    return prepareWin32BatchSpawn(npmCommand("win32"), args, { env: options.env });
  }
  return {
    command: npmCommand(platform),
    args: [...args],
    options: {},
  };
}
