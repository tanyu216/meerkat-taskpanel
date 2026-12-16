/**
 * Shared cross-platform test utilities (macOS, Linux, Windows).
 *
 * Centralizes the four POSIX assumptions that break native Windows test runs:
 *
 *   1. `PATH` assembly using `path.delimiter` (`:` on POSIX, `;` on Windows).
 *   2. Fake CLI generation: executable `#!/usr/bin/env node` on POSIX, and a
 *      `.mjs`/`.cjs` script paired with an npm-style `.cmd` wrapper on Windows
 *      (recognized by `extractNpmCmdTarget` in `kind-session.mjs` and directly
 *      runnable via `cmd.exe` / `prepareWin32BatchSpawn`).
 *   3. Platform-guarded POSIX mode assertions (`0o600` / `0o700` / `0o755`) and
 *      unprivileged Windows directory junctions.
 *   4. Cross-platform graceful child shutdown (POSIX `SIGTERM` -> `SIGKILL`;
 *      Windows control-file graceful stop -> force-kill fallback).
 *
 * Not a test file itself (`node --test` only discovers `*.test.mjs`).
 */

import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdirSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { delimiter, join } from "node:path";

import { requestGracefulShutdown } from "../../src/foundation/shutdown-control.mjs";
import { rmSyncWithRetry } from "../../src/foundation/fs-atomic.mjs";

export const IS_WINDOWS = process.platform === "win32";
export const IS_POSIX = !IS_WINDOWS;

/**
 * Join `PATH` segments with the platform delimiter, dropping empty entries.
 *
 * @param {...(string|null|undefined)} entries
 * @returns {string}
 */
export function joinPathEnv(...entries) {
  return joinPathEntries(entries);
}

/**
 * Join an array of `PATH` segments with an explicit or platform delimiter.
 *
 * @param {readonly (string|null|undefined)[]} entries
 * @param {{delimiter?: string}} [options]
 * @returns {string}
 */
export function joinPathEntries(entries, options = {}) {
  const sep = options.delimiter ?? delimiter;
  return entries
    .filter((entry) => typeof entry === "string" && entry.length > 0)
    .join(sep);
}

/**
 * Prepend `dir` ahead of an existing `PATH` value using `path.delimiter`.
 *
 * @param {string} dir
 * @param {string|undefined} [currentPath]
 * @param {{delimiter?: string}} [options]
 * @returns {string}
 */
export function prependPath(dir, currentPath = process.env.PATH, options = {}) {
  return joinPathEntries([dir, currentPath], options);
}

/**
 * Split a `PATH` string on the platform (or specified) delimiter.
 *
 * @param {string|undefined} value
 * @param {{delimiter?: string}} [options]
 * @returns {string[]}
 */
export function splitPathEnv(value, options = {}) {
  if (typeof value !== "string" || value.length === 0) return [];
  const sep = options.delimiter ?? delimiter;
  return value.split(sep).filter(Boolean);
}

/**
 * Merge `overrides` into `base`, removing case-colliding keys on `win32`
 * (e.g. `Path` when overriding `PATH`, `LocalAppData` when overriding `LOCALAPPDATA`)
 * so spawned Windows children do not receive duplicate keys in their env block.
 *
 * @param {Record<string, string|undefined>} base
 * @param {Record<string, string|undefined>} [overrides]
 * @param {{platform?: string}} [options]
 * @returns {Record<string, string|undefined>}
 */
export function mergeEnv(base, overrides = {}, options = {}) {
  const platform = options.platform ?? process.platform;
  const out = { ...base };
  if (platform === "win32") {
    const overrideUpper = new Set(Object.keys(overrides).map((k) => k.toUpperCase()));
    for (const key of Object.keys(out)) {
      if (overrideUpper.has(key.toUpperCase()) && !Object.hasOwn(overrides, key)) {
        delete out[key];
      }
    }
  }
  for (const [key, value] of Object.entries(overrides)) {
    if (value === undefined) delete out[key];
    else out[key] = value;
  }
  return out;
}

/**
 * Best-effort recursive removal with retries and read-only cleanup on Windows.
 *
 * @param {string} target
 * @param {{maxRetries?: number, retryDelay?: number}} [options]
 */
export function rmSyncSafe(target, options = {}) {
  try {
    rmSyncWithRetry(target, options);
  } catch {
    /* best-effort test cleanup */
  }
}

/**
 * Platform executable filename for a fake CLI created by `writeFakeCli`.
 *
 * @param {string} name
 * @param {string} [platform]
 * @returns {string}
 */
export function fakeCliName(name, platform = process.platform) {
  const stem = String(name).replace(/\.(?:cmd|bat|mjs|cjs|js)$/i, "");
  return platform === "win32" ? `${stem}.cmd` : name;
}

/**
 * Write a cross-platform fake Node-backed CLI into `dir`.
 *
 * On POSIX, writes an executable `#!/usr/bin/env node` file at `<dir>/<name>`.
 * On Windows, writes `<dir>/<stem>.mjs` (or `.cjs` when `require(` is used) and
 * an npm-compatible CRLF wrapper `<dir>/<stem>.cmd` that invokes `nodePath` on
 * that script.
 *
 * @param {string} dir
 * @param {string} name
 * @param {string} jsBody JavaScript body (with or without a leading `#!/usr/bin/env node` line)
 * @param {{platform?: string, nodePath?: string, moduleType?: "esm"|"cjs"|"auto"}} [options]
 * @returns {string} Absolute path to the runnable CLI (`<dir>/<name>` on POSIX, `<dir>/<stem>.cmd` on Windows)
 */
export function writeFakeCli(dir, name, jsBody, options = {}) {
  const platform = options.platform ?? process.platform;
  const nodePath = options.nodePath ?? process.execPath;
  const moduleType = options.moduleType ?? "auto";
  mkdirSync(dir, { recursive: true });

  const rawBody = String(jsBody);
  const strippedBody = rawBody.replace(/^#![^\r\n]*\r?\n/, "");

  if (platform !== "win32") {
    const binPath = join(dir, name);
    // Prefer the absolute `nodePath` shebang when short and whitespace-free so
    // fake CLIs still execute under isolated `PATH: binDir` environments.
    const defaultShebang =
      !/\s/.test(nodePath) && nodePath.length <= 100 ? `#!${nodePath}` : "#!/usr/bin/env node";
    const content = rawBody.startsWith("#!") ? rawBody : `${defaultShebang}\n${rawBody}`;
    writeFileSync(binPath, content.endsWith("\n") ? content : `${content}\n`, "utf8");
    chmodSync(binPath, 0o755);
    return binPath;
  }

  const stem = String(name).replace(/\.(?:cmd|bat|mjs|cjs|js)$/i, "");
  let ext;
  if (moduleType === "esm") ext = ".mjs";
  else if (moduleType === "cjs") ext = ".cjs";
  else if (/^\s*import\b/m.test(strippedBody)) ext = ".mjs";
  else if (/\brequire\s*\(/.test(strippedBody)) ext = ".cjs";
  else ext = ".mjs";

  const scriptFile = `${stem}${ext}`;
  const scriptPath = join(dir, scriptFile);
  writeFileSync(scriptPath, strippedBody.endsWith("\n") ? strippedBody : `${strippedBody}\n`, "utf8");

  const cmdPath = join(dir, `${stem}.cmd`);
  // Matches the npm/cmd-shim pattern recognized by `extractNpmCmdTarget` in
  // `src/orchestrator/kind-session.mjs`, so Windows sessions invoke Node
  // directly while `cmd.exe` / `prepareWin32BatchSpawn` callers also work.
  const cmdContent = [
    "@ECHO off",
    "SETLOCAL",
    'SET "dp0=%~dp0"',
    `SET "_prog=${nodePath}"`,
    `"%_prog%" "%dp0%\\${scriptFile}" %*`,
    "ENDLOCAL & EXIT /B %ERRORLEVEL%",
    "",
  ].join("\r\n");
  writeFileSync(cmdPath, cmdContent, "utf8");
  return cmdPath;
}

/**
 * Assert POSIX permission bits on POSIX; assert file existence on Windows.
 *
 * @param {string} filePath
 * @param {number} expectedMode e.g. `0o600`, `0o700`, `0o755`
 * @param {string} [message]
 * @param {{platform?: string}} [options]
 */
export function assertPosixMode(filePath, expectedMode, message, options = {}) {
  const platform = options.platform ?? process.platform;
  if (platform === "win32") {
    assert.ok(existsSync(filePath), message ?? `expected ${filePath} to exist`);
    return;
  }
  assert.equal(statSync(filePath).mode & 0o777, expectedMode, message);
}

/**
 * Apply `chmodSync` on POSIX; no-op on Windows.
 *
 * @param {string} filePath
 * @param {number} mode
 * @param {{platform?: string}} [options]
 */
export function chmodPosix(filePath, mode, options = {}) {
  const platform = options.platform ?? process.platform;
  if (platform === "win32") return;
  chmodSync(filePath, mode);
}

/**
 * Skip a POSIX-only test cleanly on Windows (e.g. `chmod 0o555` read-only dir or
 * `0o644` world-readable rejection).
 *
 * @param {{skip: (reason?: string) => void}} t
 * @param {string} [reason]
 * @returns {boolean} `true` if skipped
 */
export function skipOnWindows(t, reason = "POSIX file permissions are not enforced on win32") {
  if (!IS_WINDOWS) return false;
  t.skip(reason);
  return true;
}

/**
 * Create a directory symlink on POSIX or an unprivileged directory junction on Windows.
 *
 * @param {string} target
 * @param {string} linkPath
 */
export function createDirLink(target, linkPath) {
  symlinkSync(target, linkPath, IS_WINDOWS ? "junction" : undefined);
}

/**
 * Create a file symlink; on Windows without Developer Mode/elevation, skip the
 * test cleanly when `EPERM` is raised rather than failing on host policy.
 *
 * @param {{skip: (reason?: string) => void}} t
 * @param {string} target
 * @param {string} linkPath
 * @returns {boolean} `true` if the symlink was created, `false` if skipped
 */
export function createFileLinkOrSkip(t, target, linkPath) {
  try {
    symlinkSync(target, linkPath);
    return true;
  } catch (err) {
    if (IS_WINDOWS && err?.code === "EPERM") {
      t.skip("file symlinks require Developer Mode or elevated privileges on win32");
      return false;
    }
    throw err;
  }
}

/**
 * Stop a spawned child process cleanly across POSIX and Windows.
 *
 * When `shutdownDir` is supplied on Windows, writes the cooperative shutdown
 * control file (`<shutdownDir>/<shutdownName>.shutdown`) via
 * `requestGracefulShutdown` so daemons like `taskd` or `supervisor` flush
 * SQLite WAL and delete runtime pointers before exiting; escalates to force
 * termination if the process outlives `timeoutMs`.
 *
 * @param {import("node:child_process").ChildProcess|null|undefined} child
 * @param {{
 *   timeoutMs?: number,
 *   shutdownDir?: string|null,
 *   shutdownName?: string,
 *   pidStart?: string|null,
 *   signal?: NodeJS.Signals,
 *   forceSignal?: NodeJS.Signals,
 *   platform?: string,
 * }} [options]
 */
export async function stopChildGracefully(child, options = {}) {
  if (child === null || child === undefined) return;
  if (child.exitCode !== null || child.signalCode !== null) return;

  const {
    timeoutMs = 5_000,
    shutdownDir = null,
    shutdownName = "shutdown",
    pidStart = null,
    signal = "SIGTERM",
    forceSignal = "SIGKILL",
    platform = process.platform,
  } = options;

  const exited = new Promise((resolveExit) => {
    if (child.exitCode !== null || child.signalCode !== null) {
      resolveExit();
      return;
    }
    child.once("exit", () => resolveExit());
  });

  if (platform === "win32" && typeof shutdownDir === "string" && shutdownDir !== "" && Number.isInteger(child.pid)) {
    await requestGracefulShutdown({
      dir: shutdownDir,
      name: shutdownName,
      pid: child.pid,
      pidStart,
      timeoutMs,
      platform: "win32",
      isGone: () => child.exitCode !== null || child.signalCode !== null,
      kill: () => {
        try {
          child.kill();
        } catch {
          /* already exited */
        }
      },
    });
    await exited;
    return;
  }

  try {
    child.kill(platform === "win32" ? undefined : signal);
  } catch {
    /* already exited */
  }
  const timer = setTimeout(() => {
    try {
      child.kill(platform === "win32" ? undefined : forceSignal);
    } catch {
      /* already exited */
    }
  }, timeoutMs);
  timer.unref?.();
  await exited;
  clearTimeout(timer);
}
