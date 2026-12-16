/**
 * Cross-platform graceful shutdown control channel for long-lived daemons
 * (`taskd` and the `supervisor` resident processes).
 *
 * On POSIX, `SIGTERM`/`SIGINT` trigger in-process shutdown handlers directly.
 * On Windows, `process.kill(pid, "SIGTERM")` invokes `TerminateProcess`, which
 * kills the process immediately without flushing SQLite WAL, releasing locks,
 * or removing runtime pointers.
 *
 * This module provides a local, owner-only control-file channel (`<name>.shutdown`
 * inside the daemon's own state/data directory) verified against the target
 * process's `pid` and `pidStart` token:
 *
 *   1. **Server side** (`watchShutdownControl`): polls a single file path on an
 *      `unref()`ed timer, ignores stale/foreign PIDs, removes the file upon
 *      consuming a matching request, and invokes `onShutdown(reason)` once.
 *   2. **Client side** (`requestGracefulShutdown`): on POSIX sends `SIGTERM`,
 *      waits up to `timeoutMs`, and escalates to `SIGKILL`; on Windows writes
 *      the PID/start-token-authenticated control file, waits up to `timeoutMs`
 *      for clean exit, removes the control file, and escalates to force-kill
 *      only if the process outlived the grace budget.
 *
 * Leaf module in `src/foundation/`: Node builtins and `daemon-state.mjs` only.
 */

import { existsSync } from "node:fs";
import { dirname, join } from "node:path";

import {
  ensurePrivateDir,
  pidAlive,
  pidMatches,
  processStartToken,
  readJsonFile,
  removeFile,
  writeJsonFile,
} from "./daemon-state.mjs";
import { sleepSync } from "./fs-atomic.mjs";

/** Default control-file poll cadence (ms). */
export const SHUTDOWN_CONTROL_POLL_MS = 200;

/** Default grace wait for a cooperative graceful shutdown before escalation. */
export const SHUTDOWN_CONTROL_TIMEOUT_MS = 5_000;

/** Default wait after force-kill escalation for the OS to reap the process. */
export const SHUTDOWN_FORCE_KILL_TIMEOUT_MS = 2_000;

const POLL_WAIT_STEP_MS = 50;

/**
 * Canonical path for one daemon's shutdown control file inside `dir`.
 *
 * @param {string} dir
 * @param {string} [name]
 * @returns {string}
 */
export function shutdownControlPath(dir, name = "shutdown") {
  const safe = String(name || "shutdown").replace(/[^A-Za-z0-9._-]+/g, "-");
  return join(dir, `${safe}.shutdown`);
}

/**
 * Write an owner-only, PID-targeted shutdown request atomically.
 *
 * @param {string} path
 * @param {{pid: number, pidStart?: string|null, reason?: string}} request
 */
export function writeShutdownRequest(path, request) {
  ensurePrivateDir(dirname(path));
  writeJsonFile(path, {
    version: 1,
    pid: request.pid,
    pidStart: request.pidStart ?? null,
    reason: typeof request.reason === "string" && request.reason !== "" ? request.reason : "shutdown_control",
    requestedAt: new Date().toISOString(),
  });
}

/**
 * Whether a control-file record targets this specific live process instance.
 *
 * @param {unknown} record
 * @param {number} pid
 * @param {string|null} pidStart
 * @returns {boolean}
 */
function matchesTarget(record, pid, pidStart) {
  if (record === null || typeof record !== "object" || Array.isArray(record)) return false;
  if (record.pid !== pid) return false;
  if (record.pidStart && pidStart && String(record.pidStart) !== String(pidStart)) return false;
  return true;
}

/**
 * Watch `<dir>/<name>.shutdown` for a verified graceful-shutdown request targeting `pid`.
 *
 * Stale control files left by a previous PID are cleared on arming so a new
 * daemon instance never inherits an old stop request. The poll timer is
 * `unref()`ed so it never holds a process open on its own.
 *
 * @param {{
 *   dir: string,
 *   name?: string,
 *   pid?: number,
 *   pidStart?: string|null,
 *   pollMs?: number,
 *   onShutdown: (reason: string) => void,
 * }} options
 * @returns {{path: string, stop: () => void}}
 */
export function watchShutdownControl(options) {
  const {
    dir,
    name = "shutdown",
    pid = process.pid,
    pidStart = processStartToken(pid),
    pollMs = SHUTDOWN_CONTROL_POLL_MS,
    onShutdown,
  } = options;
  const path = shutdownControlPath(dir, name);
  let stopped = false;
  let triggered = false;

  // Discard a leftover request from an earlier PID so a freshly started daemon
  // cannot be stopped by a fossil file.
  if (existsSync(path)) {
    const existing = readJsonFile(path);
    if (!matchesTarget(existing, pid, pidStart)) {
      removeFile(path);
    }
  }

  const check = () => {
    if (stopped || triggered) return;
    if (!existsSync(path)) return;
    const record = readJsonFile(path);
    if (!matchesTarget(record, pid, pidStart)) return;
    triggered = true;
    stop();
    removeFile(path);
    const reason = typeof record.reason === "string" && record.reason !== "" ? record.reason : "shutdown_control";
    onShutdown(reason);
  };

  const interval = Math.max(10, Number(pollMs) || SHUTDOWN_CONTROL_POLL_MS);
  const timer = setInterval(check, interval);
  if (typeof timer.unref === "function") timer.unref();

  const stop = () => {
    if (stopped) return;
    stopped = true;
    clearInterval(timer);
    if (existsSync(path)) {
      const existing = readJsonFile(path);
      if (existing === null || matchesTarget(existing, pid, pidStart)) {
        removeFile(path);
      }
    }
  };

  return { path, stop };
}

function sendKillSignal(kill, pid, signal) {
  try {
    kill(pid, signal);
    return { ok: true, esrch: false };
  } catch (err) {
    if (err?.code === "ESRCH") return { ok: true, esrch: true };
    return { ok: false, esrch: false, message: err instanceof Error ? err.message : String(err) };
  }
}

/**
 * Stop a daemon gracefully across POSIX and Windows, escalating to force-kill
 * only after `timeoutMs` expires.
 *
 * @param {{
 *   dir?: string|null,
 *   name?: string,
 *   pid: number,
 *   pidStart?: string|null,
 *   reason?: string,
 *   timeoutMs?: number,
 *   killTimeoutMs?: number,
 *   pollMs?: number,
 *   escalate?: boolean,
 *   platform?: string,
 *   isAlive?: (pid: number) => boolean,
 *   isGone?: () => boolean,
 *   kill?: (pid: number, signal?: string) => void,
 *   sleep?: (ms: number) => Promise<void>,
 *   now?: () => number,
 * }} options
 * @returns {Promise<{ok: boolean, already: boolean, method: string, reason?: string}>}
 */
export async function requestGracefulShutdown(options) {
  const {
    dir = null,
    name = "shutdown",
    pid,
    pidStart = null,
    reason = "shutdown_control",
    timeoutMs = SHUTDOWN_CONTROL_TIMEOUT_MS,
    killTimeoutMs = SHUTDOWN_FORCE_KILL_TIMEOUT_MS,
    pollMs = POLL_WAIT_STEP_MS,
    escalate = true,
    platform = process.platform,
    isAlive = pidAlive,
    isGone = null,
    startToken = undefined,
    kill = (targetPid, signal) => process.kill(targetPid, signal),
    sleep = (ms) => new Promise((done) => setTimeout(done, ms)),
    now = Date.now,
  } = options;

  if (!Number.isInteger(pid) || pid <= 1) {
    return { ok: false, already: false, method: "none", reason: "invalid pid" };
  }

  const checkGone = () => (typeof isGone === "function" ? isGone() : !isAlive(pid));

  if (!pidMatches(pid, pidStart, { isAlive, ...(typeof startToken === "function" ? { startToken } : {}) })) {
    return { ok: true, already: true, method: "already-gone" };
  }

  const waitUntilGone = async (budgetMs) => {
    const deadline = now() + Math.max(0, budgetMs);
    while (now() < deadline) {
      if (checkGone()) return true;
      await sleep(pollMs);
    }
    return checkGone();
  };

  if (platform === "win32") {
    let controlFile = null;
    if (typeof dir === "string" && dir !== "") {
      controlFile = shutdownControlPath(dir, name);
      try {
        writeShutdownRequest(controlFile, { pid, pidStart, reason });
      } catch {
        controlFile = null;
      }
    }
    try {
      if (controlFile !== null && (await waitUntilGone(timeoutMs))) {
        return { ok: true, already: false, method: "control-file" };
      }
    } finally {
      if (controlFile !== null) removeFile(controlFile);
    }
    if (!escalate) {
      return { ok: false, already: false, method: "control-file", reason: `pid ${pid} did not stop` };
    }
    const forced = sendKillSignal(kill, pid, "SIGTERM");
    if (!forced.ok) {
      return { ok: false, already: false, method: "force-kill", reason: forced.message };
    }
    if (forced.esrch || (await waitUntilGone(killTimeoutMs))) {
      return { ok: true, already: false, method: "force-kill" };
    }
    return { ok: false, already: false, method: "force-kill", reason: `pid ${pid} did not stop` };
  }

  const sigterm = sendKillSignal(kill, pid, "SIGTERM");
  if (!sigterm.ok) {
    return { ok: false, already: false, method: "signal", reason: sigterm.message };
  }
  if (sigterm.esrch || (await waitUntilGone(timeoutMs))) {
    return { ok: true, already: false, method: "signal" };
  }
  if (!escalate) {
    return { ok: false, already: false, method: "signal", reason: `pid ${pid} did not stop` };
  }
  const sigkill = sendKillSignal(kill, pid, "SIGKILL");
  if (!sigkill.ok) {
    return { ok: false, already: false, method: "force-kill", reason: sigkill.message };
  }
  if (sigkill.esrch || (await waitUntilGone(killTimeoutMs))) {
    return { ok: true, already: false, method: "force-kill" };
  }
  return { ok: false, already: false, method: "force-kill", reason: `pid ${pid} did not stop` };
}

/**
 * Synchronous sibling of `requestGracefulShutdown` for CLI installers and
 * service-manager adapters that operate synchronously (such as `supervisor.mjs`).
 *
 * Uses `sleepSync` (`Atomics.wait`) to poll between checks so no child process
 * or external tool is needed.
 *
 * @param {{
 *   dir?: string|null,
 *   name?: string,
 *   pid: number,
 *   pidStart?: string|null,
 *   reason?: string,
 *   timeoutMs?: number,
 *   killTimeoutMs?: number,
 *   pollMs?: number,
 *   escalate?: boolean,
 *   platform?: string,
 *   isAlive?: (pid: number) => boolean,
 *   isGone?: () => boolean,
 *   kill?: (pid: number, signal?: string) => void,
 *   wait?: (ms: number) => void,
 *   now?: () => number,
 * }} options
 * @returns {{ok: boolean, already: boolean, method: string, reason?: string}}
 */
export function requestGracefulShutdownSync(options) {
  const {
    dir = null,
    name = "shutdown",
    pid,
    pidStart = null,
    reason = "shutdown_control",
    timeoutMs = SHUTDOWN_CONTROL_TIMEOUT_MS,
    killTimeoutMs = SHUTDOWN_FORCE_KILL_TIMEOUT_MS,
    pollMs = POLL_WAIT_STEP_MS,
    escalate = true,
    platform = process.platform,
    isAlive = pidAlive,
    isGone = null,
    startToken = undefined,
    kill = (targetPid, signal) => process.kill(targetPid, signal),
    wait = sleepSync,
    now = Date.now,
  } = options;

  if (!Number.isInteger(pid) || pid <= 1) {
    return { ok: false, already: false, method: "none", reason: "invalid pid" };
  }

  const checkGone = () => (typeof isGone === "function" ? isGone() : !isAlive(pid));

  if (!pidMatches(pid, pidStart, { isAlive, ...(typeof startToken === "function" ? { startToken } : {}) })) {
    return { ok: true, already: true, method: "already-gone" };
  }

  const waitUntilGone = (budgetMs) => {
    const deadline = now() + Math.max(0, budgetMs);
    while (now() < deadline) {
      if (checkGone()) return true;
      wait(pollMs);
    }
    return checkGone();
  };

  if (platform === "win32") {
    let controlFile = null;
    if (typeof dir === "string" && dir !== "") {
      controlFile = shutdownControlPath(dir, name);
      try {
        writeShutdownRequest(controlFile, { pid, pidStart, reason });
      } catch {
        controlFile = null;
      }
    }
    try {
      if (controlFile !== null && waitUntilGone(timeoutMs)) {
        return { ok: true, already: false, method: "control-file" };
      }
    } finally {
      if (controlFile !== null) removeFile(controlFile);
    }
    if (!escalate) {
      return { ok: false, already: false, method: "control-file", reason: `pid ${pid} did not stop` };
    }
    const forced = sendKillSignal(kill, pid, "SIGTERM");
    if (!forced.ok) {
      return { ok: false, already: false, method: "force-kill", reason: forced.message };
    }
    if (forced.esrch || waitUntilGone(killTimeoutMs)) {
      return { ok: true, already: false, method: "force-kill" };
    }
    return { ok: false, already: false, method: "force-kill", reason: `pid ${pid} did not stop` };
  }

  const sigterm = sendKillSignal(kill, pid, "SIGTERM");
  if (!sigterm.ok) {
    return { ok: false, already: false, method: "signal", reason: sigterm.message };
  }
  if (sigterm.esrch || waitUntilGone(timeoutMs)) {
    return { ok: true, already: false, method: "signal" };
  }
  if (!escalate) {
    return { ok: false, already: false, method: "signal", reason: `pid ${pid} did not stop` };
  }
  const sigkill = sendKillSignal(kill, pid, "SIGKILL");
  if (!sigkill.ok) {
    return { ok: false, already: false, method: "force-kill", reason: sigkill.message };
  }
  if (sigkill.esrch || waitUntilGone(killTimeoutMs)) {
    return { ok: true, already: false, method: "force-kill" };
  }
  return { ok: false, already: false, method: "force-kill", reason: `pid ${pid} did not stop` };
}
