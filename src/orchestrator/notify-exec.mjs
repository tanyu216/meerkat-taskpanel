#!/usr/bin/env node
/**
 * Bounded child-process runner for `--notify` alert commands.
 *
 * `spawnSync` only supports a single `killSignal`: with `SIGTERM` it blocks
 * indefinitely if the child ignores `SIGTERM`, and with `shell: true` it only
 * signals `/bin/sh` while leaving spawned grandchildren alive as orphans.
 *
 * This module runs the notify command asynchronously so it can enforce
 * `SIGTERM → SIGKILL` escalation and (on POSIX) isolate the command in its own
 * process group (`detached: true`) and signal `-pid` until every member exits.
 * `runners.mjs#notifyReal` invokes this entry synchronously via `spawnSync`.
 */

import { spawn, spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";

import { isEntryPoint } from "../foundation/entry-guard.mjs";

/** Default grace period between SIGTERM and SIGKILL for a timed-out notify command. */
export const NOTIFY_KILL_GRACE_MS = 500;

/** Default wait after SIGKILL for the OS to reap the process group. */
const NOTIFY_REAP_WAIT_MS = 500;

const POLL_MS = 20;

/**
 * Run one notify command with a hard timeout, `SIGTERM → SIGKILL` escalation,
 * and POSIX process-group cleanup.
 *
 * @param {{
 *   command: string,
 *   args?: string[]|null,
 *   shell?: boolean,
 *   input?: string,
 *   timeoutMs?: number,
 *   killGraceMs?: number,
 *   reapWaitMs?: number,
 *   pollMs?: number,
 *   platform?: string,
 * }} spec
 * @param {{
 *   spawnFn?: typeof spawn,
 *   killFn?: (pid: number, signal: string | number) => void,
 * }} [deps]
 * @returns {Promise<{
 *   status: number|null,
 *   signal: string|null,
 *   timedOut: boolean,
 *   escalated: boolean,
 *   error: {code: string|null, message: string}|null,
 * }>}
 */
export function runNotifyCommand(spec, deps = {}) {
  const {
    command,
    args = null,
    shell = false,
    input = "",
    timeoutMs = 10_000,
    killGraceMs = NOTIFY_KILL_GRACE_MS,
    reapWaitMs = NOTIFY_REAP_WAIT_MS,
    pollMs = POLL_MS,
    platform = process.platform,
  } = spec;
  const spawnFn = deps.spawnFn ?? spawn;
  const killFn = deps.killFn ?? ((targetPid, sig) => process.kill(targetPid, sig));
  const useProcessGroup = platform !== "win32";

  return new Promise((resolve) => {
    const spawnOpts = {
      stdio: ["pipe", "ignore", "ignore"],
      windowsHide: true,
      ...(shell ? { shell: true } : {}),
      ...(useProcessGroup ? { detached: true } : {}),
    };

    let child;
    try {
      child = Array.isArray(args)
        ? spawnFn(command, args, spawnOpts)
        : spawnFn(command, spawnOpts);
    } catch (err) {
      resolve({
        status: null,
        signal: null,
        timedOut: false,
        escalated: false,
        error: {
          code: typeof err?.code === "string" ? err.code : null,
          message: err instanceof Error ? err.message : String(err),
        },
      });
      return;
    }

    const pid = Number.isInteger(child?.pid) && child.pid > 1 ? child.pid : null;
    let settled = false;
    let timedOut = false;
    let escalated = false;
    let childExited = false;
    let exitCode = null;
    let exitSignal = null;
    let timeoutTimer = null;
    let graceTimer = null;
    let reapTimer = null;
    let pollTimer = null;

    const clearTimers = () => {
      if (timeoutTimer !== null) clearTimeout(timeoutTimer);
      if (graceTimer !== null) clearTimeout(graceTimer);
      if (reapTimer !== null) clearTimeout(reapTimer);
      if (pollTimer !== null) clearInterval(pollTimer);
      timeoutTimer = null;
      graceTimer = null;
      reapTimer = null;
      pollTimer = null;
    };

    const finish = (outcome) => {
      if (settled) return;
      settled = true;
      clearTimers();
      resolve(outcome);
    };

    const finishTimeout = () => {
      finish({
        status: exitCode,
        signal: exitSignal,
        timedOut: true,
        escalated,
        error: {
          code: "ETIMEDOUT",
          message: `notify timed out after ${timeoutMs}ms`,
        },
      });
    };

    const groupAlive = () => {
      if (!useProcessGroup || pid === null) return false;
      try {
        killFn(-pid, 0);
        return true;
      } catch (err) {
        return err?.code === "EPERM";
      }
    };

    const sendSignal = (sig) => {
      let sent = false;
      if (useProcessGroup && pid !== null) {
        try {
          killFn(-pid, sig);
          sent = true;
        } catch (err) {
          if (err?.code === "ESRCH") {
            // Process group may already be empty; still fall back to child if not exited.
          }
        }
      }
      if (!sent && !childExited) {
        if (platform === "win32" && pid !== null && deps.killFn === undefined) {
          try {
            spawnSync("taskkill", ["/pid", String(pid), "/T", "/F"], {
              stdio: "ignore",
              windowsHide: true,
              timeout: 2_000,
            });
            sent = true;
          } catch {
            // Fall through to child.kill below.
          }
        }
        if (!sent) {
          try {
            if (typeof child.kill === "function") {
              child.kill(sig);
              sent = true;
            } else if (pid !== null) {
              killFn(pid, sig);
              sent = true;
            }
          } catch {
            // Already exited.
          }
        }
      }
      return sent;
    };

    const checkCleanupComplete = () => {
      if (!timedOut || settled) return;
      if (childExited && !groupAlive()) {
        finishTimeout();
      }
    };

    if (child.stdin) {
      child.stdin.on?.("error", () => {});
      child.stdin.end?.(String(input ?? ""));
    }

    child.on?.("error", (err) => {
      if (timedOut) {
        childExited = true;
        checkCleanupComplete();
        return;
      }
      finish({
        status: null,
        signal: null,
        timedOut: false,
        escalated: false,
        error: {
          code: typeof err?.code === "string" ? err.code : null,
          message: err instanceof Error ? err.message : String(err),
        },
      });
    });

    child.on?.("exit", (code, sig) => {
      childExited = true;
      exitCode = code ?? null;
      exitSignal = sig ?? null;
      if (!timedOut) {
        finish({
          status: exitCode,
          signal: exitSignal,
          timedOut: false,
          escalated: false,
          error: null,
        });
        return;
      }
      checkCleanupComplete();
    });

    const escalate = () => {
      if (settled) return;
      if (childExited && !groupAlive()) {
        finishTimeout();
        return;
      }
      escalated = true;
      sendSignal("SIGKILL");
      checkCleanupComplete();
      if (settled) return;
      reapTimer = setTimeout(() => finishTimeout(), Math.max(1, reapWaitMs));
    };

    timeoutTimer = setTimeout(() => {
      if (settled || childExited) return;
      timedOut = true;
      child.stdin?.destroy?.();
      sendSignal("SIGTERM");
      checkCleanupComplete();
      if (settled) return;
      pollTimer = setInterval(checkCleanupComplete, Math.max(5, pollMs));
      graceTimer = setTimeout(escalate, Math.max(1, killGraceMs));
    }, Math.max(1, timeoutMs));
  });
}

if (isEntryPoint(import.meta.url)) {
  const raw = readFileSync(0, "utf8");
  const spec = JSON.parse(raw);
  const result = await runNotifyCommand(spec);
  process.stdout.write(JSON.stringify(result));
}
