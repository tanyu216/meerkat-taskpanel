/**
 * The resident kind-session harness and seam.
 *
 * External seam (`session.mjs`): `createKindPool({ actorKind, opts, log, bin, env, onEvent })`
 * returns a `KindPool` whose `openSession(...)` returns a `SessionHandle` with single-flight
 * `send(prompt, { timeoutMs })`, `interrupt()`, and `close()`.
 *
 * Internal orthogonal seams (shared by all 4 resident adapters):
 *   - `createSessionHarness`: transport-agnostic single-flight turn state machine, opener
 *     timeout, resume mismatch/failure tracking, exact-once settlement, and per-turn skill
 *     evidence reset.
 *   - `createSkillEvidenceTracker`: TP-0419 structured `SKILL.md` read correlation.
 *   - `composeRoleSystemPrompt`: canonical `"Skill directory: ..."` preamble + system prompt.
 *   - `createStdioProcess`: child spawn with `TP_NODE` + `agentEnv`, UTF-8 `lineSplitter`,
 *     stdin EPIPE protection, and structured `{ code, signal, cleanExit }` exit facts.
 *   - `createJsonRpcServerPool`: per-canonical-`agentEnv` multiplexed JSON-RPC 2.0 server pool
 *     built on `createStdioProcess` (isolating `TASKCTL_AGENT`, `TASKCTL_LANE`, and combined
 *     lane identities).
 *
 * Adapter-authoring factories (zero dead fields, zero manual EPIPE/`cleanExit` glue):
 *   - `createPerSessionAdapter(spec)` — for 1-process-per-session CLIs (`claude`, `pi`).
 *   - `createJsonRpcAdapter(spec)` — for multiplexed JSON-RPC 2.0 CLIs (`codex`, `antigravity`).
 *
 * Node builtins only; no network, no dependencies.
 */

import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { dirname, isAbsolute, resolve, win32 } from "node:path";

import { ROLE_LANE, SESSION_STATUS } from "../foundation/board-vocabulary.mjs";
import { SESSION_TOKEN_ENV, UNKNOWN_VALUE } from "../foundation/constants.mjs";
import { pidAlive, processStartToken } from "../foundation/daemon-state.mjs";
import { DomainError, ERROR_CODE } from "../foundation/errors.mjs";
import { isWindowsBatchCommand, prepareWin32BatchSpawn } from "../foundation/fs-atomic.mjs";
import { DEFAULT_TURN_IDLE_MS, DEFAULT_TURN_TOOL_MS } from "../foundation/loop-state.mjs";
import { resolveCommand } from "./platforms.mjs";
import {
  findProcessesByEnvTokens,
  listDescendantPids,
  reapProcessesByEnvTokens,
} from "./process-reaper.mjs";
import { RESUME_REJECTED, isResumeRejectedState } from "./resume-lifecycle.mjs";
import {
  CAPABILITY_REASON,
  RESUME_REJECTION_UNDETECTABLE_KINDS,
  RESUME_VERDICT,
  SESSION_CAPABILITIES,
  createSessionCapabilities,
  describeSessionCapabilities,
  invokeInterrupt,
  invokeResumeRejected,
  invokeSupplement,
  invokeTerminalObserved,
  isResumeRejectionUndetectable,
} from "./adapter-capabilities.mjs";
import { isSkillDocumentPath, skillDocumentPathsInCommand } from "./skill-catalog.mjs";
import { createTurnWatchdog } from "./turn-watchdog.mjs";

import { createAntigravityPool } from "./actor-kinds/antigravity.mjs";
import { createClaudePool } from "./actor-kinds/claude.mjs";
import { createCodexPool } from "./actor-kinds/codex.mjs";
import { createPiPool } from "./actor-kinds/pi.mjs";

export {
  CAPABILITY_REASON,
  RESUME_REJECTION_UNDETECTABLE_KINDS,
  RESUME_VERDICT,
  SESSION_CAPABILITIES,
  createSessionCapabilities,
  describeSessionCapabilities,
  invokeInterrupt,
  invokeResumeRejected,
  invokeSupplement,
  invokeTerminalObserved,
  isResumeRejectionUndetectable,
};

/** Split a stream into LF-delimited lines, preserving no partial line. */
export function lineSplitter(onLine) {
  let buffer = "";
  return (chunk) => {
    buffer += String(chunk);
    let index = buffer.indexOf("\n");
    while (index !== -1) {
      const line = buffer.slice(0, index).replace(/\r$/, "");
      buffer = buffer.slice(index + 1);
      if (line !== "") onLine(line);
      index = buffer.indexOf("\n");
    }
  };
}

/** Write one JSONL record. */
export function writeJsonLine(stream, value) {
  return stream.write(`${JSON.stringify(value)}\n`);
}

/** Poll a predicate without a dependency. */
function waitFor(predicate, timeoutMs, stepMs = 50) {
  const deadline = Date.now() + timeoutMs;
  return new Promise((done) => {
    const tick = () => {
      if (predicate()) return done(true);
      if (Date.now() >= deadline) return done(false);
      setTimeout(tick, stepMs);
    };
    tick();
  });
}

const CLOSE_STDIN_GRACE_MS = 5_000;
const CLOSE_TERM_GRACE_MS = 2_000;
const CLOSE_KILL_GRACE_MS = 2_000;
const ORPHAN_GROUP_KILL_GRACE_MS = 200;

/**
 * Short bounded window during which a crashed child's `MEERKAT_SESSION_TOKEN`
 * remains eligible for fail-closed escaped-grandchild reaping (TP-0850).
 */
export const RETIRED_SESSION_TOKEN_TTL_MS = 5 * 60_000;

/** Hard upper bound on retained retired session tokens to prevent memory growth. */
export const MAX_RETIRED_SESSION_TOKENS = 256;

const activeSessionTokens = new Set();
const retiredSessionTokens = new Map();

/**
 * Prune expired and over-capacity entries from the retired session-token window.
 *
 * @param {number} [nowMs]
 * @param {{ttlMs?: number, maxEntries?: number}} [options]
 * @returns {number} number of removed entries
 */
export function pruneRetiredSessionTokens(nowMs = Date.now(), options = {}) {
  const ttlMs =
    Number.isFinite(Number(options.ttlMs)) && Number(options.ttlMs) >= 0
      ? Number(options.ttlMs)
      : RETIRED_SESSION_TOKEN_TTL_MS;
  const maxEntries =
    Number.isInteger(options.maxEntries) && options.maxEntries >= 0
      ? options.maxEntries
      : MAX_RETIRED_SESSION_TOKENS;
  let removed = 0;
  for (const [token, entry] of retiredSessionTokens.entries()) {
    if (activeSessionTokens.has(token) || nowMs - entry.retiredAt > ttlMs) {
      retiredSessionTokens.delete(token);
      removed += 1;
    }
  }
  while (retiredSessionTokens.size > maxEntries) {
    const oldest = retiredSessionTokens.keys().next().value;
    if (oldest === undefined) break;
    retiredSessionTokens.delete(oldest);
    removed += 1;
  }
  return removed;
}

/**
 * Mark a session token as retired (eligible for fail-closed escaped-grandchild
 * reaping within the bounded window). Removes it from the active set first.
 *
 * @param {string} token
 * @param {{nowMs?: number, pid?: number|null, label?: string}} [meta]
 * @returns {boolean}
 */
export function retireSessionToken(token, meta = {}) {
  if (typeof token !== "string" || token === "") return false;
  activeSessionTokens.delete(token);
  const nowMs = Number.isFinite(Number(meta.nowMs)) ? Number(meta.nowMs) : Date.now();
  pruneRetiredSessionTokens(nowMs);
  retiredSessionTokens.delete(token);
  retiredSessionTokens.set(token, {
    retiredAt: nowMs,
    pid: Number.isInteger(meta.pid) && meta.pid > 1 ? meta.pid : null,
    label: typeof meta.label === "string" && meta.label !== "" ? meta.label : "session",
  });
  pruneRetiredSessionTokens(nowMs);
  return true;
}

/** List currently active `createStdioProcess` session tokens (read-only snapshot). */
export function listActiveSessionTokens() {
  return [...activeSessionTokens];
}

/**
 * List currently non-expired retired session tokens (read-only snapshot),
 * excluding any token currently active.
 *
 * @param {number} [nowMs]
 * @param {{ttlMs?: number, maxEntries?: number}} [options]
 * @returns {string[]}
 */
export function listRetiredSessionTokens(nowMs = Date.now(), options = {}) {
  pruneRetiredSessionTokens(nowMs, options);
  return [...retiredSessionTokens.keys()].filter((tok) => !activeSessionTokens.has(tok));
}

/**
 * Remove retired tokens that have been verified drained (zero surviving processes).
 *
 * @param {Iterable<string>} tokens
 */
export function clearRetiredSessionTokens(tokens) {
  if (!tokens) return;
  for (const token of tokens) {
    if (typeof token === "string" && token !== "") {
      retiredSessionTokens.delete(token);
    }
  }
}

function boundedGrace(raw, fallback) {
  const value = Number(raw);
  return Number.isFinite(value) && value >= 0 ? value : fallback;
}

function pollStepFor(budgetMs) {
  return Math.min(50, Math.max(10, Math.floor(budgetMs / 4) || 10));
}

function isSafeChildPid(pid) {
  return Number.isInteger(pid) && pid > 1 && pid !== process.pid;
}

/**
 * Whether a detached POSIX child's process group (`-pid`) still has at least
 * one live process (e.g. a grandchild that outlived its parent).
 *
 * Returns `false` on Windows, for non-detached children, and for unsafe PIDs
 * (`<= 1` or `process.pid`) so the pool never probes its own process group.
 *
 * @param {unknown} pid
 * @param {{detached?: boolean, platform?: string, killProcess?: typeof process.kill}} [options]
 * @returns {boolean}
 */
export function isProcessGroupAlive(pid, options = {}) {
  const platform = options.platform ?? process.platform;
  if (platform === "win32" || options.detached !== true) return false;
  if (!isSafeChildPid(pid)) return false;
  const killProcess = typeof options.killProcess === "function" ? options.killProcess : process.kill;
  try {
    killProcess(-pid, 0);
    return true;
  } catch (err) {
    return err?.code === "EPERM";
  }
}

/**
 * Deliver a signal to a managed child process — targeting its independent POSIX
 * process group (`-pid`) when spawned detached, and falling back cleanly on
 * Windows or when the group is already gone.
 *
 * Guards against `pid <= 1` and `pid === process.pid` so the pool can never
 * signal itself or its own process group (`0` / `-1`).
 *
 * @param {{
 *   pid?: unknown,
 *   signal: string,
 *   detached?: boolean,
 *   platform?: string,
 *   killProcess?: typeof process.kill,
 *   killChild?: ((sig: string) => void)|null,
 * }} [input]
 */
export function signalProcessTarget(input = {}) {
  const {
    pid,
    signal,
    detached = false,
    platform = process.platform,
    killProcess = process.kill,
    killChild = null,
  } = input;
  if (pid === process.pid) return;
  if (platform !== "win32" && detached === true && isSafeChildPid(pid)) {
    try {
      killProcess(-pid, signal);
      return;
    } catch {
      // Group already exited (ESRCH) or partial EPERM — fall back to direct child handle.
    }
  }
  if (typeof killChild === "function") {
    try {
      killChild(signal);
    } catch {
      // Already gone.
    }
  }
}

/**
 * Terminate a managed child process (and its POSIX process group) with real OS
 * exit verification:
 *   `endStdin` (5 s) → `SIGTERM` (2 s, warn) → `SIGKILL` (2 s, warn) →
 *   `error` log + `DomainError(SESSION_CLOSE_FAILED)`.
 *
 * When a custom `spec.closeSession` hook already sent `SIGTERM`, the stdin wait
 * is skipped and the function proceeds straight into `SIGTERM` exit verification
 * and `SIGKILL` escalation.
 *
 * @param {{pid?: number|null, exited: boolean, groupAlive?: boolean, sigtermSent?: boolean, sigkillSent?: boolean, markTerminating?: () => void, endStdin?: () => void, kill: (sig: string) => void}|null|undefined} proc
 * @param {{
 *   label?: string,
 *   log?: (line: string, meta?: object) => void,
 *   opts?: object,
 *   stdinGraceMs?: number,
 *   termGraceMs?: number,
 *   killGraceMs?: number,
 *   skipEndStdin?: boolean,
 * }} [options]
 * @returns {Promise<{ok: true, exited: true, method: "clean"|"sigterm"|"sigkill", durationMs: number}>}
 */
export async function terminateChildProcess(proc, options = {}) {
  const startedAt = Date.now();
  const label = options.label ?? "session";
  const log = typeof options.log === "function" ? options.log : () => {};
  const opts = options.opts ?? {};
  const stdinGraceMs = boundedGrace(options.stdinGraceMs ?? opts.closeStdinGraceMs, CLOSE_STDIN_GRACE_MS);
  const termGraceMs = boundedGrace(options.termGraceMs ?? opts.closeTermGraceMs, CLOSE_TERM_GRACE_MS);
  const killGraceMs = boundedGrace(options.killGraceMs ?? opts.closeKillGraceMs, CLOSE_KILL_GRACE_MS);

  const elapsed = () => Math.max(0, Date.now() - startedAt);
  const listDescendantsFn =
    typeof options.listDescendants === "function"
      ? options.listDescendants
      : (roots) => listDescendantPids(roots, { captureStartTokens: true });
  const findByTokensFn =
    typeof options.findProcessesByEnvTokens === "function"
      ? options.findProcessesByEnvTokens
      : findProcessesByEnvTokens;
  const isPidAliveFn = typeof options.isAlive === "function" ? options.isAlive : pidAlive;
  const getStartTokenFn =
    typeof options.startToken === "function"
      ? options.startToken
      : (pid) => processStartToken(pid, { noCache: true });
  const killProcessFn =
    typeof options.killProcess === "function" ? options.killProcess : process.kill;
  const isGroupAliveFn =
    typeof options.isGroupAlive === "function"
      ? options.isGroupAlive
      : (pid) => isProcessGroupAlive(pid, { detached: true });

  // TP-0847 / TP-0854: capture POSIX descendants BOTH by recursive `ppid` tree
  // AND by this session's unique `MEERKAT_SESSION_TOKEN` (catching background
  // tasks like `docker buildx build` that called `setsid` / double-forked and
  // already reparented to PID 1 before `close()` ran). Fail closed: discard any
  // descendant whose `pidStart` could not be verified.
  const detachedDescendants = [];
  const capturedDescPids = new Set();
  const procSessionToken =
    typeof proc?.sessionToken === "string" && proc.sessionToken !== "" ? proc.sessionToken : null;
  const addCapturedDescendant = (d) => {
    if (!isSafeChildPid(d?.pid) || d.pid === proc?.pid) return;
    if (capturedDescPids.has(d.pid)) return;
    if (typeof d?.pidStart !== "string" || d.pidStart === "") return;
    capturedDescPids.add(d.pid);
    detachedDescendants.push({
      pid: d.pid,
      pgid: d.pgid ?? null,
      pidStart: d.pidStart,
      useOwnGroup: Number.isInteger(d.pgid) && d.pgid === d.pid && isSafeChildPid(d.pgid),
    });
  };
  const refreshDescendants = () => {
    if (proc === null || proc === undefined || process.platform === "win32") return;
    if (isSafeChildPid(proc.pid) && proc.exited !== true) {
      const fromTree = listDescendantsFn([proc.pid]) ?? [];
      for (const d of fromTree) {
        if (proc.detached === true && d.pgid === proc.pid) continue;
        addCapturedDescendant(d);
      }
    }
    if (procSessionToken !== null) {
      const otherActive = [...activeSessionTokens].filter((tok) => tok !== procSessionToken);
      let byToken = [];
      try {
        byToken =
          findByTokensFn([procSessionToken], {
            activeTokens: otherActive,
            excludePids: isSafeChildPid(proc.pid) ? [proc.pid] : [],
            startToken: getStartTokenFn,
          }) ?? [];
      } catch {
        byToken = [];
      }
      for (const d of byToken) {
        addCapturedDescendant(d);
      }
    }
  };
  refreshDescendants();

  const isDescendantOwnedAndAlive = (desc) => {
    if (!isSafeChildPid(desc.pid)) return false;
    if (typeof desc.pidStart !== "string" || desc.pidStart === "") return false;
    if (isPidAliveFn(desc.pid)) {
      const liveToken = getStartTokenFn(desc.pid);
      return liveToken !== null && String(liveToken) === String(desc.pidStart);
    }
    return desc.useOwnGroup && isGroupAliveFn(desc.pid);
  };

  const signalDetachedDescendants = (sig) => {
    for (const desc of detachedDescendants) {
      if (typeof desc.pidStart !== "string" || desc.pidStart === "") continue;
      if (!isDescendantOwnedAndAlive(desc)) continue;
      if (desc.useOwnGroup) {
        try {
          killProcessFn(-desc.pid, sig);
          continue;
        } catch {
          // Group gone — fall back to single pid below if still owned.
        }
      }
      if (!isPidAliveFn(desc.pid)) continue;
      const liveToken = getStartTokenFn(desc.pid);
      if (liveToken === null || String(liveToken) !== String(desc.pidStart)) continue;
      try {
        killProcessFn(desc.pid, sig);
      } catch {
        // Already exited.
      }
    }
  };

  const isProcessTreeGone = () =>
    proc.exited === true &&
    proc.groupAlive !== true &&
    !detachedDescendants.some(isDescendantOwnedAndAlive);
  if (proc === null || proc === undefined || isProcessTreeGone()) {
    const method =
      proc?.sigkillSent === true ? "sigkill" : proc?.sigtermSent === true ? "sigterm" : "clean";
    return { ok: true, exited: true, method, durationMs: elapsed() };
  }

  proc.markTerminating?.();

  if (options.skipEndStdin !== true && proc.sigtermSent !== true && proc.exited !== true) {
    try {
      proc.endStdin?.();
    } catch {
      // Stdin already closed.
    }
    const clean = await waitFor(() => proc.exited === true, stdinGraceMs, pollStepFor(stdinGraceMs));
    refreshDescendants();
    if ((clean || proc.exited === true) && isProcessTreeGone()) {
      return { ok: true, exited: true, method: "clean", durationMs: elapsed() };
    }
  }

  refreshDescendants();
  if (proc.sigtermSent !== true || detachedDescendants.some(isDescendantOwnedAndAlive)) {
    log(`${label} did not exit after stdin close (${stdinGraceMs}ms), sending SIGTERM`, {
      level: "warn",
      event: "session_close_sigterm",
      pid: proc.pid ?? null,
    });
    if (proc.sigtermSent !== true) {
      try {
        proc.kill("SIGTERM");
      } catch {
        // Already gone.
      }
    }
    signalDetachedDescendants("SIGTERM");
  }

  await waitFor(isProcessTreeGone, termGraceMs, pollStepFor(termGraceMs));
  refreshDescendants();
  if (isProcessTreeGone()) {
    return { ok: true, exited: true, method: "sigterm", durationMs: elapsed() };
  }

  log(`${label} did not exit after SIGTERM (${termGraceMs}ms), escalating to SIGKILL`, {
    level: "warn",
    event: "session_close_sigkill",
    pid: proc.pid ?? null,
  });
  try {
    proc.kill("SIGKILL");
  } catch {
    // Already gone.
  }
  signalDetachedDescendants("SIGKILL");

  await waitFor(isProcessTreeGone, killGraceMs, pollStepFor(killGraceMs));
  if (isProcessTreeGone()) {
    return { ok: true, exited: true, method: "sigkill", durationMs: elapsed() };
  }

  const durationMs = elapsed();
  log(
    `${label} child process pid=${proc.pid ?? UNKNOWN_VALUE} did not exit after SIGTERM and SIGKILL (${durationMs}ms)`,
    {
      level: "error",
      event: "session_close_failed",
      pid: proc.pid ?? null,
      durationMs,
    },
  );
  throw new DomainError(ERROR_CODE.SESSION_CLOSE_FAILED, {
    message: `${label} child process (pid ${proc.pid ?? UNKNOWN_VALUE}) did not exit after SIGTERM and SIGKILL`,
    details: {
      label,
      pid: proc.pid ?? null,
      method: "leaked",
      durationMs,
    },
  });
}

/**
 * Canonical role-skill directory preamble + inline text composition.
 *
 * Missing or unreadable `skillPath` degrades to `fallbackSkillText` (when
 * provided) while preserving `systemPrompt`.
 *
 * @param {{skillPath?: string|null, systemPrompt?: string|null, fallbackSkillText?: string|null}} [input]
 * @returns {{directoryNote: string|null, inlineText: string|null, fileRefArgs: string[], skillLoaded: boolean}}
 */
export function composeRoleSystemPrompt(input = {}) {
  const skillPath = typeof input.skillPath === "string" && input.skillPath !== "" ? input.skillPath : null;
  const systemPrompt =
    typeof input.systemPrompt === "string" && input.systemPrompt !== "" ? input.systemPrompt : null;
  const fallbackSkillText =
    typeof input.fallbackSkillText === "string" && input.fallbackSkillText.trim() !== ""
      ? input.fallbackSkillText.trim()
      : null;

  let directoryNote = null;
  let skillBlock = null;
  let skillLoaded = false;
  const fileRefArgs = [];

  if (skillPath !== null) {
    directoryNote =
      `Skill directory: ${dirname(skillPath)}.\n` +
      "Relative paths in this skill resolve against that directory.";
    if (existsSync(skillPath)) {
      fileRefArgs.push(directoryNote, skillPath);
      try {
        const body = readFileSync(skillPath, "utf8");
        skillBlock = `${directoryNote}\n\n${body}`;
        skillLoaded = true;
      } catch {
        // Missing/unreadable skill file falls back below; card prompt still lands.
      }
    }
  }

  const parts = [];
  if (skillBlock !== null) {
    parts.push(skillBlock);
  } else if (fallbackSkillText !== null && (systemPrompt === null || !systemPrompt.includes(fallbackSkillText))) {
    parts.push(fallbackSkillText);
  }
  if (systemPrompt !== null) parts.push(systemPrompt);
  return {
    directoryNote,
    inlineText: parts.length === 0 ? null : parts.join("\n\n"),
    fileRefArgs,
    skillLoaded,
  };
}

/**
 * TP-0419 structured `SKILL.md` read correlator.
 *
 * Tracks in-flight tool calls per turn, drops failed calls, checks `isSkillDocumentPath`
 * and `skillDocumentPathsInCommand`, and clears stale pending entries at each new `send()`.
 */
function createSkillEvidenceTracker({ cwd, emit, onToolCall = null }) {
  const pendingTools = new Map();

  const normalizePath = (rawPath, baseCwd, resolveRelative) => {
    if (!resolveRelative) return rawPath;
    return isAbsolute(rawPath) ? rawPath : resolve(baseCwd || cwd, rawPath);
  };

  const emitObs = (obs) => {
    if (!obs || typeof obs !== "object") return;
    const via = obs.via ?? "main";
    const catalogExtra = obs.catalog === false ? { catalog: false } : {};

    if (obs.kind === "skill-tool") {
      const name = typeof obs.name === "string" ? obs.name.trim() : "";
      if (name !== "") emit({ type: "skill", source: "skill-tool", name, via, ...catalogExtra });
      return;
    }

    if (obs.kind === "file-read") {
      const rawPath = obs.filePath ?? obs.path;
      if (!isSkillDocumentPath(rawPath)) return;
      emit({
        type: "skill",
        source: "file-read",
        path: normalizePath(rawPath, obs.cwd, obs.resolveRelative === true),
        ...(obs.partial === true ? { partial: true } : {}),
        ...catalogExtra,
        via,
      });
      return;
    }

    if (obs.kind === "shell") {
      const cmd = obs.cmd;
      if (typeof cmd !== "string") return;
      for (const hit of skillDocumentPathsInCommand(cmd)) {
        emit({
          type: "skill",
          source: "file-read",
          path: normalizePath(hit, obs.cwd, obs.resolveRelative === true),
          ...catalogExtra,
          via,
        });
      }
    }
  };

  return {
    beginTool(id, obs) {
      if (typeof id !== "string" || id === "") return;
      onToolCall?.(id);
      pendingTools.set(id, obs);
    },
    getTool(id) {
      return typeof id === "string" ? pendingTools.get(id) : undefined;
    },
    dropTool(id) {
      if (typeof id === "string") pendingTools.delete(id);
    },
    completeTool(id, result = {}) {
      if (typeof id !== "string") return;
      const pending = pendingTools.get(id);
      if (pending === undefined) return;
      pendingTools.delete(id);
      if (result.ok !== true) return;
      emitObs(result.obs ?? pending);
    },
    recordCompleted(obs) {
      emitObs(obs);
    },
    recordSlash(name, opts = {}) {
      const trimmed = typeof name === "string" ? name.trim() : "";
      if (trimmed === "") return;
      emit({ type: "skill", source: "slash", name: trimmed, via: opts.via ?? "main" });
    },
    resetTurn() {
      pendingTools.clear();
    },
  };
}

/**
 * Cross-platform signal interrupt helper for per-session adapters that
 * explicitly declare signal-based interruption.
 *
 *   - POSIX: sends `SIGINT`, waits up to `graceMs` for the turn or process to
 *     settle; when termination is required, escalates `SIGTERM` (2 s) →
 *     `SIGKILL` (2 s) on real OS process exit (`ctx.exited`), logging `error`
 *     and throwing `DomainError(SESSION_CLOSE_FAILED)` if still alive.
 *   - Windows (`win32`): `child.kill("SIGINT")` invokes `TerminateProcess`
 *     immediately rather than delivering a soft interrupt. Degrade gracefully
 *     by closing stdin (`endStdin`) first within a bounded grace window,
 *     escalating to `SIGTERM` → `SIGKILL` on real `ctx.exited`, and throwing
 *     `DomainError(SESSION_CLOSE_FAILED)` if still alive.
 *
 * Adapters must opt in by wiring `interrupt: interruptWithSignal`; omitting
 * `interrupt` leaves the capability `null` (fail-closed, BM-11).
 *
 * @param {{pid?: number|null, label?: string, log?: (line: string, meta?: object) => void, opts?: object, closed?: boolean, exited?: boolean, inFlight: boolean, kill: (sig: string) => void, endStdin?: () => void}} ctx
 * @param {{graceMs?: number, exitWaitMs?: number, termGraceMs?: number, killGraceMs?: number, forceExit?: boolean, platform?: string, label?: string, log?: (line: string, meta?: object) => void}} [options]
 */
export async function interruptWithSignal(ctx, options = {}) {
  const isExited = () =>
    (typeof ctx.exited === "boolean" ? ctx.exited : ctx.closed === true) && ctx.groupAlive !== true;
  if (isExited()) return { ok: true, exited: true, method: "clean" };

  const platform = options.platform ?? process.platform;
  const graceMs = boundedGrace(options.graceMs ?? ctx.opts?.interruptGraceMs, 10_000);
  const termGraceMs = boundedGrace(
    options.termGraceMs ?? options.exitWaitMs ?? ctx.opts?.closeTermGraceMs,
    CLOSE_TERM_GRACE_MS,
  );
  const killGraceMs = boundedGrace(
    options.killGraceMs ?? ctx.opts?.closeKillGraceMs,
    CLOSE_KILL_GRACE_MS,
  );
  const log = typeof options.log === "function" ? options.log : (typeof ctx.log === "function" ? ctx.log : () => {});
  const label = options.label ?? ctx.label ?? "session";

  // When called after timeout/finish (`!ctx.inFlight`), `!ctx.inFlight` is already
  // true — waiting on it would immediately skip SIGTERM/SIGKILL escalation and
  // leak a SIGINT-ignoring hung child. Wait for real process exit instead.
  const waitForExit = options.forceExit === true || !ctx.inFlight;
  const startedAt = Date.now();

  const escalateKill = async (reasonLabel) => {
    log(`${label} interrupt (${reasonLabel}) sending SIGTERM`, {
      level: "warn",
      event: "session_interrupt_sigterm",
      pid: ctx.pid ?? null,
    });
    try {
      ctx.kill("SIGTERM");
    } catch {
      // Already gone.
    }
    if (isExited() || (await waitFor(isExited, termGraceMs, pollStepFor(termGraceMs)))) {
      return { ok: true, exited: true, method: "sigterm", durationMs: Math.max(0, Date.now() - startedAt) };
    }
    log(`${label} interrupt did not exit after SIGTERM (${termGraceMs}ms), escalating to SIGKILL`, {
      level: "warn",
      event: "session_interrupt_sigkill",
      pid: ctx.pid ?? null,
    });
    try {
      ctx.kill("SIGKILL");
    } catch {
      // Already gone.
    }
    if (isExited() || (await waitFor(isExited, killGraceMs, pollStepFor(killGraceMs)))) {
      return { ok: true, exited: true, method: "sigkill", durationMs: Math.max(0, Date.now() - startedAt) };
    }
    const durationMs = Math.max(0, Date.now() - startedAt);
    log(
      `${label} interrupt child process pid=${ctx.pid ?? UNKNOWN_VALUE} did not exit after SIGTERM and SIGKILL (${durationMs}ms)`,
      {
        level: "error",
        event: "session_interrupt_failed",
        pid: ctx.pid ?? null,
        durationMs,
      },
    );
    throw new DomainError(ERROR_CODE.SESSION_CLOSE_FAILED, {
      message: `${label} child process (pid ${ctx.pid ?? UNKNOWN_VALUE}) did not exit after interrupt SIGTERM and SIGKILL`,
      details: {
        label,
        pid: ctx.pid ?? null,
        method: "leaked",
        durationMs,
      },
    });
  };

  if (platform === "win32") {
    const winGraceMs = options.graceMs !== undefined ? graceMs : Math.min(graceMs, 2_000);
    if (typeof ctx.endStdin === "function") {
      try {
        ctx.endStdin();
      } catch {
        // Stdin already closed.
      }
      const cooperative = await waitFor(
        () => (waitForExit ? isExited() : !ctx.inFlight || isExited()),
        winGraceMs,
        pollStepFor(winGraceMs),
      );
      if (cooperative || isExited()) {
        return { ok: true, exited: isExited(), method: "clean", durationMs: Math.max(0, Date.now() - startedAt) };
      }
    }
    return await escalateKill(`win32 stdin grace ${winGraceMs}ms expired`);
  }

  try {
    ctx.kill("SIGINT");
  } catch {
    // Already gone.
  }
  const finished = await waitFor(
    () => (waitForExit ? isExited() : !ctx.inFlight || isExited()),
    graceMs,
    pollStepFor(graceMs),
  );
  if (finished || isExited()) {
    return { ok: true, exited: isExited(), method: "sigint", durationMs: Math.max(0, Date.now() - startedAt) };
  }
  return await escalateKill(`SIGINT grace ${graceMs}ms expired`);
}

function declaredCapabilitiesOf(spec) {
  const caps = spec?.capabilities !== null && typeof spec?.capabilities === "object" ? spec.capabilities : {};
  const undetectable = isResumeRejectionUndetectable(spec?.actorKind);
  return Object.freeze({
    supplement: typeof caps.supplement === "function",
    terminalObserved: caps.terminalObserved === true || typeof caps.terminalObserved === "function",
    resumeRejected:
      !undetectable && (caps.resumeRejected === true || typeof caps.resumeRejected === "function"),
    interrupt: typeof spec?.interrupt === "function" || typeof caps.interrupt === "function",
    resumeRejectionUndetectable: undetectable,
  });
}

/**
 * Transport-agnostic single-flight turn lifecycle harness.
 */
function describeSessionExit({ exitInfo = null, ok = false, closed = false, exited = false, timedOut = false, error = null }) {
  if (exitInfo && typeof exitInfo === "object") {
    if (typeof exitInfo.signal === "string" && exitInfo.signal !== "") {
      return `signal(${exitInfo.signal})`;
    }
    if (typeof exitInfo.code === "number" && Number.isFinite(exitInfo.code)) {
      return exitInfo.code === 0 ? "clean_exit(code=0)" : `exit(code=${exitInfo.code})`;
    }
  }
  if (timedOut === true) return "turn_timeout";
  if (exited === true) return "exited";
  if (closed === true) return SESSION_STATUS.CLOSED;
  if (ok === true) return "alive";
  if (typeof error === "string" && error.trim() !== "") return error.replace(/\s+/g, " ").trim().slice(0, 120);
  return "error";
}

function createSessionHarness({
  actorKind = null,
  cwd,
  opts = {},
  resumeId = null,
  onEvent = null,
  getPid = () => null,
  getExited = null,
  getExitInfo = null,
  getSessionToken = null,
  ownsProcess = true,
  open = null,
  dispatchTurn,
  interrupt = null,
  capabilitySpec = {},
  getCtx = null,
  close,
}) {
  let sessionId = resumeId;
  let resumeMismatch = false;
  let everSettledTerminal = false;
  let turnTerminalObserved = false;
  let resumeVerdict = RESUME_VERDICT.UNKNOWN;
  let resumeVerdictReason =
    resumeId === null ? CAPABILITY_REASON.NOT_A_RESUME : CAPABILITY_REASON.RESUME_NOT_VERIFIED;
  let isClosed = false;
  let current = null;
  let awaitingReady = false;
  let drainAfterTurn = false;
  let drainAutoClose = false;
  let toolsObservedInTurn = 0;
  const seenToolIdsInTurn = new Set();
  let lastAssistantTextInTurn = null;
  let lastToolInTurn = null;
  const inFlightToolsInTurn = new Map();
  const backgroundTasksInTurn = new Map();
  let lastActivityAt = new Date().toISOString();

  const touchActivity = () => {
    lastActivityAt = new Date().toISOString();
  };

  const recordAssistantText = (text) => {
    if (typeof text !== "string") return;
    const trimmed = text.trim();
    if (trimmed !== "") lastAssistantTextInTurn = trimmed.slice(0, 8_000);
  };

  const markBackgroundTaskStart = (id, info = {}) => {
    touchActivity();
    const key = typeof id === "string" && id.trim() !== "" ? id.trim() : `bg-${backgroundTasksInTurn.size + 1}`;
    backgroundTasksInTurn.set(key, {
      id: key,
      name: typeof info.name === "string" && info.name.trim() !== "" ? info.name.trim() : "background",
      command: typeof info.command === "string" && info.command.trim() !== "" ? info.command.trim().slice(0, 200) : null,
      completed: false,
    });
  };

  const markBackgroundTaskEnd = (id) => {
    touchActivity();
    if (id === "*") {
      for (const task of backgroundTasksInTurn.values()) task.completed = true;
      return;
    }
    if (typeof id !== "string" || id.trim() === "") return;
    const key = id.trim();
    const existing = backgroundTasksInTurn.get(key);
    if (existing !== undefined) existing.completed = true;
  };

  const recordToolCall = (id = null) => {
    touchActivity();
    if (typeof id === "string" && id !== "") {
      if (seenToolIdsInTurn.has(id)) return;
      seenToolIdsInTurn.add(id);
    }
    toolsObservedInTurn += 1;
  };

  const activity = (kind) => {
    touchActivity();
    if (current !== null && current.terminalObserved !== true) {
      current.watchdog?.recordActivity(kind);
    }
  };

  const toolStart = (id, name, details = null) => {
    touchActivity();
    const toolName = typeof name === "string" && name.trim() !== "" ? name.trim() : "tool";
    const command =
      typeof details?.command === "string" && details.command.trim() !== ""
        ? details.command.replace(/\s+/g, " ").trim().slice(0, 200)
        : null;
    if (typeof id === "string" && id !== "") {
      inFlightToolsInTurn.set(id, {
        id,
        name: toolName,
        command,
      });
    }
    lastToolInTurn = {
      id: typeof id === "string" && id !== "" ? id : null,
      name: toolName,
      command,
      exitCode: null,
      isError: false,
      completed: false,
    };
    if (current !== null && current.terminalObserved !== true) {
      current.watchdog?.toolStart(id, name);
    }
  };

  const toolEnd = (id, details = null) => {
    touchActivity();
    const inFlight = typeof id === "string" && id !== "" ? inFlightToolsInTurn.get(id) : null;
    if (typeof id === "string" && id !== "") {
      inFlightToolsInTurn.delete(id);
    }
    const rawExit = details?.exitCode;
    const exitCode =
      typeof rawExit === "number" && Number.isFinite(rawExit) ? Math.trunc(rawExit) : null;
    const isError = details?.isError === true || (exitCode !== null && exitCode !== 0);
    if (inFlight !== undefined && inFlight !== null) {
      lastToolInTurn = {
        id: inFlight.id,
        name: inFlight.name,
        command: inFlight.command,
        exitCode,
        isError,
        completed: true,
      };
    } else if (lastToolInTurn !== null && (id === null || id === undefined || lastToolInTurn.id === id)) {
      lastToolInTurn = {
        ...lastToolInTurn,
        exitCode: exitCode !== null ? exitCode : lastToolInTurn.exitCode,
        isError: isError || lastToolInTurn.isError,
        completed: true,
      };
    }
    if (current !== null && current.terminalObserved !== true) {
      current.watchdog?.toolEnd(id);
    }
  };

  const observeTerminal = () => {
    turnTerminalObserved = true;
    if (current === null) return;
    current.terminalObserved = true;
    current.watchdog?.markTerminalObserved();
    if (current.timer !== null) {
      clearTimeout(current.timer);
      current.timer = null;
    }
  };

  const emit = (event) => {
    activity(event?.type);
    if (event?.type === "assistant") {
      const full =
        typeof event.fullText === "string" && event.fullText.trim() !== ""
          ? event.fullText
          : event.text;
      recordAssistantText(full);
    }
    onEvent?.({
      ...event,
      sessionId,
      ...(resumeMismatch === true ? { resumeMismatch: true, resumeId } : {}),
    });
  };

  const skills = createSkillEvidenceTracker({ cwd, emit, onToolCall: recordToolCall });

  const recordResumeVerdict = (verdict, reason = null) => {
    if (resumeId === null) return;
    if (resumeVerdict === RESUME_VERDICT.REJECTED) return;
    if (verdict === RESUME_VERDICT.REJECTED) {
      resumeVerdict = RESUME_VERDICT.REJECTED;
      resumeVerdictReason = reason ?? CAPABILITY_REASON.RESUME_RPC_REJECTED;
      return;
    }
    if (verdict === RESUME_VERDICT.NOT_REJECTED) {
      resumeVerdict = RESUME_VERDICT.NOT_REJECTED;
      resumeVerdictReason = reason ?? CAPABILITY_REASON.RESUME_CONFIRMED;
      return;
    }
    if (verdict === RESUME_VERDICT.UNKNOWN && resumeVerdict === RESUME_VERDICT.UNKNOWN && reason !== null) {
      resumeVerdictReason = reason;
    }
  };

  const markTerminalObserved = observeTerminal;

  const rawCaps =
    capabilitySpec !== null && typeof capabilitySpec === "object" ? capabilitySpec : {};
  const interruptFn =
    typeof interrupt === "function"
      ? interrupt
      : typeof rawCaps.interrupt === "function"
        ? () => rawCaps.interrupt(getCtx?.())
        : null;

  const capabilities = createSessionCapabilities(
    {
      supplement:
        typeof rawCaps.supplement === "function"
          ? async (input) => {
              const res = await rawCaps.supplement(input, getCtx?.());
              if (res && typeof res === "object" && res.ok === true) {
                // BM-10 × BM-12: a delivered mid-run supplement is real turn activity;
                // refresh the awake silence timer so the watchdog never kills a steered turn.
                activity("supplement");
              }
              return res;
            }
          : null,
      terminalObserved:
        typeof rawCaps.terminalObserved === "function"
          ? () => rawCaps.terminalObserved(getCtx?.())
          : rawCaps.terminalObserved === true
            ? () => turnTerminalObserved
            : null,
      resumeRejected:
        typeof rawCaps.resumeRejected === "function"
          ? () => rawCaps.resumeRejected(getCtx?.())
          : rawCaps.resumeRejected === true
            ? () => ({ verdict: resumeVerdict, reason: resumeVerdictReason })
            : null,
      interrupt:
        interruptFn !== null
          ? async () => {
              const exited = typeof getExited === "function" ? getExited() === true : isClosed;
              if (isClosed && exited) return { ok: false, reason: CAPABILITY_REASON.SESSION_CLOSED };
              return await interruptFn();
            }
          : null,
    },
    { actorKind },
  );

  const resolveHarnessResumeRejected = (
    explicit,
    {
      capVerdict = RESUME_VERDICT.UNKNOWN,
      terminal = false,
      ok = false,
      timedOut = false,
      cleanExit = false,
      resumeFailed = undefined,
      includeEverSettled = false,
    } = {},
  ) => {
    if (isResumeRejectedState(explicit)) return explicit;
    if (resumeMismatch === true || capVerdict === RESUME_VERDICT.REJECTED) {
      return RESUME_REJECTED.REJECTED;
    }
    if (resumeId === null) return RESUME_REJECTED.NOT_REJECTED;
    if (capVerdict === RESUME_VERDICT.NOT_REJECTED) {
      return RESUME_REJECTED.NOT_REJECTED;
    }
    if (
      terminal === true ||
      ok === true ||
      timedOut === true ||
      cleanExit === true ||
      resumeFailed === false ||
      (includeEverSettled === true && everSettledTerminal === true)
    ) {
      return RESUME_REJECTED.NOT_REJECTED;
    }
    return RESUME_REJECTED.UNKNOWN;
  };

  const finish = (outcome) => {
    if (outcome?.terminal === true) {
      everSettledTerminal = true;
      observeTerminal();
    }
    if (current === null) return;
    const active = current;
    current = null;
    if (active.timer !== null) clearTimeout(active.timer);
    active.watchdog?.stop();
    const { terminal, ...rest } = outcome;
    const capResume = invokeResumeRejected(handle);
    const resolvedResumeRejected = resolveHarnessResumeRejected(rest.resumeRejected, {
      capVerdict: capResume.verdict,
      terminal: terminal === true,
      ok: rest.ok === true,
      timedOut: rest.timedOut === true,
      cleanExit: rest.cleanExit === true,
      resumeFailed: rest.resumeFailed,
    });
    const shouldAutoClose = drainAfterTurn && drainAutoClose;
    const collectedPending = [];
    const seenPendingIds = new Set();
    for (const task of backgroundTasksInTurn.values()) {
      if (task.completed === true) continue;
      seenPendingIds.add(task.id);
      collectedPending.push({ id: task.id, name: task.name, command: task.command });
    }
    for (const tool of inFlightToolsInTurn.values()) {
      if (seenPendingIds.has(tool.id)) continue;
      seenPendingIds.add(tool.id);
      collectedPending.push({ id: tool.id, name: tool.name, command: tool.command });
    }
    const pendingBackgroundTasks = Array.isArray(rest.pendingBackgroundTasks)
      ? rest.pendingBackgroundTasks
      : collectedPending;
    const pendingWork =
      typeof rest.pendingWork === "boolean"
        ? rest.pendingWork
        : pendingBackgroundTasks.length > 0;
    const lastAssistantText =
      typeof rest.lastAssistantText === "string" && rest.lastAssistantText.trim() !== ""
        ? rest.lastAssistantText.trim().slice(0, 8_000)
        : lastAssistantTextInTurn ??
          (typeof rest.result === "string" && rest.result.trim() !== ""
            ? rest.result.trim().slice(0, 8_000)
            : null);
    const lastTool =
      rest.lastTool !== undefined
        ? rest.lastTool
        : lastToolInTurn !== null
          ? { ...lastToolInTurn }
          : null;
    const exitInfo =
      rest.exitInfo !== undefined
        ? rest.exitInfo
        : typeof getExitInfo === "function"
          ? getExitInfo()
          : null;
    const exitedNow = typeof getExited === "function" ? getExited() === true : isClosed;
    const sessionExit =
      typeof rest.sessionExit === "string" && rest.sessionExit.trim() !== ""
        ? rest.sessionExit.trim()
        : describeSessionExit({
            exitInfo,
            ok: rest.ok === true,
            closed: isClosed,
            exited: exitedNow,
            timedOut: rest.timedOut === true,
            error: rest.error,
          });
    const turnDurationMs =
      Number.isFinite(Number(rest.turnDurationMs)) && Number(rest.turnDurationMs) >= 0
        ? Math.round(Number(rest.turnDurationMs))
        : Math.max(0, Date.now() - active.startedAt);
    active.resolve({
      ...rest,
      resumeFailed: rest.resumeFailed === true || resumeMismatch === true,
      resumeMismatch,
      resumeRejected: resolvedResumeRejected,
      toolsObserved:
        typeof rest.toolsObserved === "number" ? rest.toolsObserved : toolsObservedInTurn,
      terminalObserved: invokeTerminalObserved(handle).observed,
      resumeVerdict: capResume.verdict,
      ...(lastAssistantText === null ? {} : { lastAssistantText }),
      ...(lastTool === null ? {} : { lastTool }),
      ...(exitInfo === null ? {} : { exitInfo }),
      sessionExit,
      turnDurationMs,
      ...(pendingWork ? { pendingWork: true, pendingBackgroundTasks } : {}),
      sessionId,
      cwd,
    });
    if (shouldAutoClose && !isClosed) {
      Promise.resolve()
        .then(() => {
          if (!isClosed && current === null && !awaitingReady) {
            return handle.close();
          }
        })
        .catch(() => {});
    }
  };

  const learnSessionId = (id, options = {}) => {
    if (typeof id !== "string" || id === "") return false;
    const previous = sessionId;
    sessionId = id;
    const expected = options.verify ?? id;
    if (resumeId !== null && expected !== resumeId) {
      resumeMismatch = true;
      recordResumeVerdict(RESUME_VERDICT.REJECTED, CAPABILITY_REASON.RESUME_SESSION_ID_MISMATCH);
      if (options.strict === true) {
        isClosed = true;
        return false;
      }
    }
    if (previous !== id && resumeMismatch !== true) {
      emit({ type: "session_id", cwd });
    }
    return true;
  };

  const markClosed = (exitInfo = {}) => {
    isClosed = true;
    const capResume = invokeResumeRejected(handle);
    const resolvedResumeRejected = resolveHarnessResumeRejected(exitInfo.resumeRejected, {
      capVerdict: capResume.verdict,
      cleanExit: exitInfo.cleanExit === true,
      resumeFailed: exitInfo.resumeFailed,
      includeEverSettled: true,
    });
    finish({
      ok: false,
      resumeFailed: exitInfo.resumeFailed ?? (resumeId !== null && !everSettledTerminal),
      resumeRejected: resolvedResumeRejected,
      error: exitInfo.error ?? "session is closed",
      ...(typeof exitInfo.cleanExit === "boolean" ? { cleanExit: exitInfo.cleanExit } : {}),
    });
  };

  const ready = open ? Promise.resolve().then(() => open(resumeId)) : null;

  const handle = {
    get actorKind() {
      return actorKind;
    },
    get capabilities() {
      return capabilities;
    },
    get pid() {
      return getPid();
    },
    get sessionToken() {
      return typeof getSessionToken === "function" ? getSessionToken() : null;
    },
    get exited() {
      return typeof getExited === "function" ? getExited() === true : isClosed;
    },
    get exitInfo() {
      return typeof getExitInfo === "function" ? getExitInfo() : null;
    },
    get ownsProcess() {
      return ownsProcess === true;
    },
    get sessionId() {
      return sessionId;
    },
    get resumeId() {
      return resumeId;
    },
    get resumeMismatch() {
      return resumeMismatch;
    },
    get closed() {
      return isClosed;
    },
    set closed(value) {
      isClosed = Boolean(value);
    },
    get inFlight() {
      return current !== null || awaitingReady;
    },
    get draining() {
      return drainAfterTurn;
    },
    markDrainAfterTurn({ autoClose = true } = {}) {
      if (isClosed) return false;
      if (current === null && !awaitingReady) return false;
      drainAfterTurn = true;
      if (autoClose) drainAutoClose = true;
      return true;
    },
    get ready() {
      return ready;
    },
    get lastActivityAt() {
      return lastActivityAt;
    },
    async send(prompt, options = {}) {
      if (isClosed) {
        const capResume = invokeResumeRejected(handle);
        return {
          ok: false,
          error: "session is closed",
          resumeRejected: resolveHarnessResumeRejected(undefined, {
            capVerdict: capResume.verdict,
            includeEverSettled: true,
          }),
          terminalObserved: invokeTerminalObserved(handle).observed,
          resumeVerdict: capResume.verdict,
          sessionId,
          cwd,
        };
      }
      if (current !== null || awaitingReady) {
        return {
          ok: false,
          error: "a turn is already in flight",
          terminalObserved: invokeTerminalObserved(handle).observed,
          resumeVerdict: invokeResumeRejected(handle).verdict,
          sessionId,
          cwd,
        };
      }
      if (ready !== null) {
        awaitingReady = true;
        let opened;
        try {
          opened = await ready;
        } finally {
          awaitingReady = false;
        }
        if (opened?.ok !== true) {
          isClosed = true;
          const capResume = invokeResumeRejected(handle);
          const resolvedResumeRejected = resolveHarnessResumeRejected(opened?.resumeRejected, {
            capVerdict: capResume.verdict,
            cleanExit: opened?.cleanExit === true,
          });
          return {
            ok: false,
            resumeFailed: resumeId !== null,
            resumeMismatch,
            resumeRejected: resolvedResumeRejected,
            toolsObserved: 0,
            terminalObserved: invokeTerminalObserved(handle).observed,
            resumeVerdict: capResume.verdict,
            error: opened?.error ?? "session could not be opened",
            ...(typeof opened?.cleanExit === "boolean" ? { cleanExit: opened.cleanExit } : {}),
            sessionId,
            cwd,
          };
        }
        if (isClosed) {
          const capResume = invokeResumeRejected(handle);
          return {
            ok: false,
            error: "session is closed",
            resumeRejected: resolveHarnessResumeRejected(undefined, {
              capVerdict: capResume.verdict,
              includeEverSettled: true,
            }),
            toolsObserved: 0,
            terminalObserved: invokeTerminalObserved(handle).observed,
            resumeVerdict: capResume.verdict,
            sessionId,
            cwd,
          };
        }
      }
      const timeoutMs = Number(options.timeoutMs);
      const bounded = Number.isFinite(timeoutMs) && timeoutMs > 0;
      const idleTimeoutMs =
        options.idleTimeoutMs !== undefined
          ? Number(options.idleTimeoutMs)
          : bounded
            ? 0
            : opts.turnIdleMs !== undefined
              ? Number(opts.turnIdleMs)
              : DEFAULT_TURN_IDLE_MS;
      const toolTimeoutMs =
        options.toolTimeoutMs !== undefined
          ? Number(options.toolTimeoutMs)
          : bounded
            ? 0
            : opts.turnToolMs !== undefined
              ? Number(opts.turnToolMs)
              : DEFAULT_TURN_TOOL_MS;
      toolsObservedInTurn = 0;
      seenToolIdsInTurn.clear();
      lastAssistantTextInTurn = null;
      lastToolInTurn = null;
      inFlightToolsInTurn.clear();
      backgroundTasksInTurn.clear();
      turnTerminalObserved = false;
      skills.resetTurn();
      return new Promise((resolveTurn) => {
        const active = {
          resolve: resolveTurn,
          startedAt: Date.now(),
          timer: null,
          watchdog: null,
          terminalObserved: false,
        };
        active.watchdog = createTurnWatchdog({
          idleTimeoutMs,
          toolTimeoutMs,
          tickMs: options.watchdogTickMs ?? opts.watchdogTickMs,
          suspendThresholdMs: options.watchdogSuspendThresholdMs ?? opts.watchdogSuspendThresholdMs,
          now: options.watchdogNow ?? opts.watchdogNow,
          onTimeout(info) {
            if (current !== active || active.terminalObserved === true) return;
            finish({
              ok: false,
              timedOut: true,
              timeoutKind: info.kind,
              error: info.error,
            });
            if (typeof capabilities.interrupt === "function") {
              Promise.resolve(invokeInterrupt(handle)).catch(() => {});
            }
          },
        });
        active.timer = bounded
          ? setTimeout(() => {
              if (current !== active || active.terminalObserved === true) return;
              finish({ ok: false, timedOut: true, error: `turn timed out after ${timeoutMs}ms` });
              if (typeof capabilities.interrupt === "function") {
                Promise.resolve(invokeInterrupt(handle)).catch(() => {});
              }
            }, timeoutMs)
          : null;
        const turn = {
          isCurrentTurn: () => current === active,
          activity: (kind) => {
            if (current === active) activity(kind);
          },
          toolStart: (id, name, details) => {
            if (current === active) toolStart(id, name, details);
          },
          toolEnd: (id, details) => {
            if (current === active) toolEnd(id, details);
          },
          observeTerminal: () => {
            if (current === active) observeTerminal();
          },
          markTerminalObserved: () => {
            if (current === active) observeTerminal();
          },
          emit: (event) => {
            if (current === active) emit(event);
          },
          finish: (outcome) => {
            if (current === active) finish(outcome);
          },
        };
        current = active;
        touchActivity();
        active.watchdog.start();
        try {
          const maybePromise = dispatchTurn(prompt, turn);
          if (maybePromise && typeof maybePromise.catch === "function") {
            maybePromise.catch((err) => {
              if (current !== active) return;
              finish({
                ok: false,
                error: err instanceof Error ? err.message : String(err),
                ...(typeof err?.cleanExit === "boolean" ? { cleanExit: err.cleanExit } : {}),
              });
            });
          }
        } catch (err) {
          if (current === active) {
            finish({ ok: false, error: err instanceof Error ? err.message : String(err) });
          }
        }
      });
    },
    async interrupt() {
      return invokeInterrupt(handle);
    },
    async close() {
      return await close?.();
    },
  };

  const driver = {
    get sessionId() {
      return sessionId;
    },
    get resumeId() {
      return resumeId;
    },
    get resumeMismatch() {
      return resumeMismatch;
    },
    get closed() {
      return isClosed;
    },
    get inFlight() {
      return current !== null;
    },
    get terminalObserved() {
      return turnTerminalObserved;
    },
    get resumeVerdict() {
      return { verdict: resumeVerdict, reason: resumeVerdictReason };
    },
    setSessionIdDirect(id) {
      sessionId = id;
    },
    learnSessionId,
    recordToolCall,
    recordAssistantText,
    markBackgroundTaskStart,
    markBackgroundTaskEnd,
    activity,
    toolStart,
    toolEnd,
    observeTerminal,
    markTerminalObserved,
    recordResumeVerdict,
    emit,
    finish,
    markClosed,
    skills,
  };

  return { handle, driver };
}

/**
 * Extract the Node.js script target from a standard npm/cmd-shim `.cmd` wrapper.
 *
 * Running the underlying JS entry with `process.execPath` avoids `cmd.exe`
 * entirely — preserving multi-line arguments (such as `--append-system-prompt`)
 * that `cmd.exe` cannot carry safely.
 *
 * @param {string} cmdFile
 * @param {{readFile?: typeof readFileSync, exists?: typeof existsSync, platform?: string}} [options]
 * @returns {string|null}
 */
export function extractNpmCmdTarget(cmdFile, options = {}) {
  const readFile = typeof options.readFile === "function" ? options.readFile : readFileSync;
  const exists = typeof options.exists === "function" ? options.exists : existsSync;
  const platform = options.platform ?? process.platform;
  let content;
  try {
    content = String(readFile(cmdFile, "utf8"));
  } catch {
    return null;
  }
  const match = /"%_prog%"\s+"%dp0%\\([^"]+\.(?:[cm]?js))"\s+%\*/i.exec(content)
    ?? /"?%dp0%\\([^"]+\.(?:[cm]?js))"?\s+%\*/i.exec(content);
  if (match === null) return null;
  const rel = match[1];
  const baseDir = platform === "win32" ? win32.dirname(cmdFile) : dirname(cmdFile);
  const target = platform === "win32" ? win32.resolve(baseDir, rel) : resolve(baseDir, rel.replace(/\\/g, "/"));
  return exists(target) ? target : null;
}

/**
 * Resolve and prepare child spawn arguments across POSIX and Windows.
 *
 * On Windows, bare command names are resolved via `PATHEXT`; `.cmd`/`.bat`
 * wrappers either invoke their underlying npm Node entrypoint directly or fall
 * back to `ComSpec /d /s /c` with safe argument quoting and `windowsHide: true`.
 *
 * @param {string} bin
 * @param {readonly string[]} args
 * @param {{
 *   env?: NodeJS.ProcessEnv,
 *   platform?: string,
 *   resolveBin?: typeof resolveCommand,
 *   nodeExecPath?: string,
 *   readFile?: typeof readFileSync,
 *   exists?: typeof existsSync,
 * }} [options]
 * @returns {{command: string, args: string[], options: Record<string, unknown>}}
 */
export function prepareSpawn(bin, args = [], options = {}) {
  const platform = options.platform ?? process.platform;
  const env = options.env ?? process.env;
  if (platform !== "win32") {
    return { command: bin, args: [...args], options: {} };
  }
  const resolveBin = typeof options.resolveBin === "function" ? options.resolveBin : resolveCommand;
  const nodeExecPath = options.nodeExecPath ?? process.execPath;
  const resolved = resolveBin(bin, { env, platform }) ?? bin;
  if (isWindowsBatchCommand(resolved)) {
    const jsTarget = extractNpmCmdTarget(resolved, {
      readFile: options.readFile,
      exists: options.exists,
      platform,
    });
    if (jsTarget !== null) {
      return {
        command: nodeExecPath,
        args: [jsTarget, ...args],
        options: { windowsHide: true },
      };
    }
    return prepareWin32BatchSpawn(resolved, args, { env });
  }
  return {
    command: resolved,
    args: [...args],
    options: { windowsHide: true },
  };
}

/**
 * Managed child-process stdio transport with independent POSIX process-group
 * isolation, EPIPE protection, and structured exit metadata.
 */
function createStdioProcess({
  bin,
  args,
  cwd,
  env,
  log,
  label,
  exitLabel,
  stderrFilter = null,
  onLine,
  onStdinError,
  onSpawnError,
  onExit,
}) {
  let exited = false;
  let lastExit = null;
  let sigtermSent = false;
  let sigkillSent = false;
  let terminating = false;
  let orphanGroupTimer = null;
  let escapedTokenTimer = null;
  const useProcessGroup = process.platform !== "win32";
  const sessionToken = randomUUID();
  const spawnEnv = {
    ...(env ?? {}),
    [SESSION_TOKEN_ENV]: sessionToken,
  };
  const prepared = prepareSpawn(bin, args, { env: spawnEnv });
  const spawnOptions = {
    env: spawnEnv,
    stdio: ["pipe", "pipe", "pipe"],
    windowsHide: true,
    ...(useProcessGroup ? { detached: true } : {}),
    ...prepared.options,
  };
  if (typeof cwd === "string" && cwd !== "") spawnOptions.cwd = cwd;

  const clearOrphanGroupTimer = () => {
    if (orphanGroupTimer !== null) {
      clearTimeout(orphanGroupTimer);
      orphanGroupTimer = null;
    }
  };

  activeSessionTokens.add(sessionToken);
  const child = spawn(prepared.command, prepared.args, spawnOptions);
  child.stdout.setEncoding("utf8");
  child.stderr.setEncoding("utf8");
  child.stdout.on("data", lineSplitter(onLine));
  child.stderr.on(
    "data",
    lineSplitter((line) => {
      if (stderrFilter === null || stderrFilter.test(line)) {
        log(`${label} ${line.slice(0, 300)}`);
      }
    }),
  );

  // Guard stdin against EPIPE when the child exits between turn start and write.
  child.stdin.on("error", (err) => {
    log(`${label} stdin error: ${err.message}`);
    onStdinError?.(err);
  });

  child.on("error", (err) => {
    exited = true;
    activeSessionTokens.delete(sessionToken);
    clearOrphanGroupTimer();
    log(`${label} spawn error: ${err.message}`, { level: "error", event: "turn_spawn_failed" });
    onSpawnError?.(err);
  });

  child.on("exit", (code, signal) => {
    exited = true;
    activeSessionTokens.delete(sessionToken);
    const unexpectedExit = !terminating;
    if (unexpectedExit) {
      retireSessionToken(sessionToken, { pid: child.pid ?? null, label });
    }
    // If the child exited outside terminateChildProcess (e.g. unexpected crash)
    // while grandchildren remain alive in its POSIX process group, reap the group
    // so descendants never escape to PID 1.
    if (unexpectedExit && isProcessGroupAlive(child.pid, { detached: useProcessGroup })) {
      const pgid = child.pid;
      signalProcessTarget({ pid: pgid, signal: "SIGTERM", detached: useProcessGroup });
      clearOrphanGroupTimer();
      orphanGroupTimer = setTimeout(() => {
        orphanGroupTimer = null;
        if (!terminating && isProcessGroupAlive(pgid, { detached: useProcessGroup })) {
          signalProcessTarget({ pid: pgid, signal: "SIGKILL", detached: useProcessGroup });
        }
      }, ORPHAN_GROUP_KILL_GRACE_MS);
      orphanGroupTimer.unref?.();
    }
    // TP-0850 — on abnormal unexpected exit (crash), grandchildren that called
    // `setsid()` / `detached: true` prior to exit already escaped `-pgid` to
    // PID 1. Schedule a non-blocking, fail-closed retired-token sweep; `scanOrphans()`
    // also sweeps the retired-token window as a durable backstop.
    if (unexpectedExit && useProcessGroup && (code !== 0 || signal !== null)) {
      escapedTokenTimer = setTimeout(() => {
        escapedTokenTimer = null;
        void reapProcessesByEnvTokens([sessionToken], {
          activeTokens: activeSessionTokens,
          termGraceMs: ORPHAN_GROUP_KILL_GRACE_MS,
          killGraceMs: ORPHAN_GROUP_KILL_GRACE_MS,
        })
          .then((res) => {
            if (res.matched.length > 0 && res.survivors.length === 0) {
              clearRetiredSessionTokens([sessionToken]);
            }
          })
          .catch(() => {
            // Fail-closed: leave in retired window for scanOrphans() / TTL expiry.
          });
      }, 20);
      escapedTokenTimer.unref?.();
    }
    const cleanExit = code === 0 && signal === null;
    lastExit = { code, signal, cleanExit };
    const message = `${exitLabel} exited (code=${code ?? "null"}, signal=${signal ?? "null"})`;
    onExit?.({ code, signal, cleanExit, message });
  });

  return {
    get pid() {
      return child.pid ?? null;
    },
    get sessionToken() {
      return sessionToken;
    },
    get detached() {
      return useProcessGroup;
    },
    get exited() {
      return exited || child.exitCode !== null || child.signalCode !== null;
    },
    get exitInfo() {
      return lastExit;
    },
    get groupAlive() {
      return isProcessGroupAlive(child.pid, { detached: useProcessGroup });
    },
    get sigtermSent() {
      return sigtermSent;
    },
    get sigkillSent() {
      return sigkillSent;
    },
    markTerminating() {
      terminating = true;
      clearOrphanGroupTimer();
    },
    writeJson(value) {
      writeJsonLine(child.stdin, value);
    },
    endStdin() {
      try {
        child.stdin.end();
      } catch {
        // Already closed.
      }
    },
    kill(sig) {
      if (sig === "SIGTERM") sigtermSent = true;
      if (sig === "SIGKILL") sigkillSent = true;
      signalProcessTarget({
        pid: child.pid,
        signal: sig,
        detached: useProcessGroup,
        killChild: (s) => child.kill(s),
      });
    },
  };
}

/**
 * Factory for 1-process-per-session adapters (`claude`, `pi`).
 *
 * Automatically wires `createStdioProcess` <-> `createSessionHarness` so every per-session
 * adapter inherits EPIPE safety, `TP_NODE` env merging, structured `cleanExit`, single-flight
 * turns, opener timeout, and TP-0419 skill tracking.
 *
 * @param {object} spec
 */
export function createPerSessionAdapter(spec) {
  const declaredCapabilities = declaredCapabilitiesOf(spec);
  return function createPool(poolInput = {}) {
    const sessions = new Set();
    const log = poolInput.log ?? (() => {});

    return {
      actorKind: spec.actorKind,
      declaredCapabilities,
      ownsProcess: true,
      sharedProcess: false,
      listSessions() {
        return [...sessions];
      },
      openSession(options) {
        const cwd = options.cwd;
        const role = options.role ?? ROLE_LANE.WORKER;
        const resumeId = options.sessionId ?? null;
        const composed = composeRoleSystemPrompt({
          skillPath: options.skillPath ?? null,
          systemPrompt: options.systemPrompt ?? null,
        });
        const state = spec.initState ? spec.initState({ cwd, role, opts: poolInput.opts ?? {} }) : {};
        let proc = null;

        const label = `${spec.actorKind}[${cwd}]`;
        const exitLabel = spec.exitLabel ?? spec.actorKind;

        const { handle, driver } = createSessionHarness({
          actorKind: spec.actorKind,
          cwd,
          opts: poolInput.opts ?? {},
          resumeId,
          onEvent: poolInput.onEvent ?? null,
          getPid: () => proc?.pid ?? null,
          getExited: () => proc === null || proc.exited,
          getExitInfo: () => proc?.exitInfo ?? null,
          getSessionToken: () => proc?.sessionToken ?? null,
          ownsProcess: true,
          dispatchTurn: (prompt, turn) => spec.send(prompt, Object.assign(Object.create(ctx), turn)),
          capabilitySpec: spec.capabilities ?? {},
          getCtx: () => ctx,
          interrupt: typeof spec.interrupt === "function" ? () => spec.interrupt(ctx) : null,
          close: async () => {
            try {
              if (spec.closeSession) {
                try {
                  await spec.closeSession(ctx);
                } catch (err) {
                  log(`${label} closeSession hook failed: ${err?.message ?? String(err)}`, {
                    level: "warn",
                    event: "session_close_hook_failed",
                    pid: proc?.pid ?? null,
                  });
                }
              }
              return await terminateChildProcess(proc, {
                label,
                log,
                opts: poolInput.opts ?? {},
              });
            } finally {
              if (!driver.closed) {
                driver.markClosed({ error: "session is closed", resumeFailed: false });
              }
              sessions.delete(handle);
            }
          },
        });

        const ctx = {
          cwd,
          role,
          opts: poolInput.opts ?? {},
          resumeId,
          state,
          log,
          label,
          get pid() {
            return proc?.pid ?? null;
          },
          get sessionId() {
            return driver.sessionId;
          },
          get closed() {
            return driver.closed;
          },
          get exited() {
            return proc === null || proc.exited;
          },
          get groupAlive() {
            return proc !== null && proc.groupAlive;
          },
          get inFlight() {
            return driver.inFlight;
          },
          skills: driver.skills,
          recordToolCall: driver.recordToolCall,
          recordAssistantText: driver.recordAssistantText,
          markBackgroundTaskStart: driver.markBackgroundTaskStart,
          markBackgroundTaskEnd: driver.markBackgroundTaskEnd,
          isCurrentTurn: () => driver.inFlight,
          activity: driver.activity,
          toolStart: driver.toolStart,
          toolEnd: driver.toolEnd,
          observeTerminal: driver.observeTerminal,
          emit: driver.emit,
          finish: driver.finish,
          learnSessionId: driver.learnSessionId,
          markTerminalObserved: driver.markTerminalObserved,
          recordResumeVerdict: driver.recordResumeVerdict,
          writeJson(value) {
            proc.writeJson(value);
          },
          markClosed(info) {
            driver.markClosed(info);
          },
          endStdin() {
            proc?.endStdin();
          },
          kill(sig) {
            proc?.kill(sig);
          },
        };

        const argv = spec.args({
          opts: poolInput.opts ?? {},
          cwd,
          role,
          sessionId: resumeId,
          model: options.model ?? null,
          skillPath: options.skillPath ?? null,
          systemPrompt: options.systemPrompt ?? null,
          composedPrompt: composed.inlineText,
          directoryNote: composed.directoryNote,
          fileRefArgs: composed.fileRefArgs,
        });

        proc = createStdioProcess({
          bin: poolInput.bin ?? spec.defaultBin,
          args: argv,
          cwd,
          env: {
            ...(poolInput.env ?? process.env),
            ...(options.agentEnv ?? {}),
            TP_NODE: process.execPath,
          },
          log,
          label,
          exitLabel,
          stderrFilter: spec.stderrFilter ?? null,
          onStdinError: (err) => {
            const msg = `session stdin closed: ${err.message}`;
            spec.onClosed?.(ctx, msg);
            driver.finish({ ok: false, error: msg, resumeRejected: RESUME_REJECTED.NOT_REJECTED });
          },
          onSpawnError: (err) => {
            const msg = `spawn error: ${err.message}`;
            spec.onClosed?.(ctx, msg);
            driver.markClosed({
              error: msg,
              cleanExit: false,
              resumeRejected: RESUME_REJECTED.NOT_REJECTED,
            });
            sessions.delete(handle);
          },
          onExit: (exit) => {
            spec.onClosed?.(ctx, exit.message);
            driver.markClosed({ error: exit.message, cleanExit: exit.cleanExit });
            sessions.delete(handle);
          },
          onLine(line) {
            let parsed;
            try {
              parsed = JSON.parse(line);
            } catch {
              log(`${label} non-JSON output: ${line.slice(0, 200)}`);
              return;
            }
            spec.onLine(parsed, ctx);
          },
        });

        spec.onSpawn?.(ctx);
        if (!driver.closed) sessions.add(handle);
        return handle;
      },
      async invalidate(options = {}) {
        const closeIdleSessions = options.closeIdleSessions !== false;
        const autoCloseDraining = options.autoCloseDraining !== false;
        let closed = 0;
        let draining = 0;
        for (const session of [...sessions]) {
          if (session.closed) continue;
          if (session.inFlight) {
            if (autoCloseDraining) session.markDrainAfterTurn({ autoClose: true });
            draining += 1;
            continue;
          }
          if (closeIdleSessions) {
            try {
              await session.close();
              closed += 1;
            } catch (err) {
              log(`${spec.actorKind}: invalidate close failed: ${err?.message ?? String(err)}`, {
                level: "warn",
                event: "pool_invalidate_close_failed",
                actorKind: spec.actorKind,
                pid: session.pid ?? null,
              });
            }
          }
        }
        return {
          ok: true,
          actorKind: spec.actorKind,
          closed,
          draining,
          serversClosed: 0,
          serversDraining: 0,
        };
      },
      async close() {
        const list = [...sessions];
        const settled = await Promise.allSettled(list.map((session) => session.close()));
        const errors = [];
        for (let i = 0; i < list.length; i += 1) {
          if (settled[i].status === "rejected") {
            errors.push(settled[i].reason);
          }
          sessions.delete(list[i]);
        }
        if (errors.length > 0) throw errors[0];
      },
      get pids() {
        return [...sessions]
          .filter(
            (session) =>
              !session.closed &&
              !session.exited &&
              Number.isInteger(session.pid) &&
              session.pid > 1,
          )
          .map((session) => session.pid);
      },
      get size() {
        return sessions.size;
      },
    };
  };
}

function normalizeAgentEnv(agentEnv) {
  if (agentEnv === null || agentEnv === undefined || typeof agentEnv !== "object") return [];
  return Object.entries(agentEnv)
    .filter(([, value]) => value !== undefined && value !== null && String(value) !== "")
    .map(([key, value]) => [key, String(value)])
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
}

/**
 * Canonical server-pool cache key for a session's `agentEnv`.
 *
 * Absent or empty `agentEnv` maps to `""` so unpinned sessions keep the default
 * slot (`pool.pid`). Non-empty maps sort all defined non-empty entries into a
 * deterministic JSON array so distinct `TASKCTL_AGENT`, `TASKCTL_LANE`, or
 * combined lane identities never share a multiplexed JSON-RPC server process.
 *
 * @param {Record<string, unknown>|null|undefined} agentEnv
 * @returns {string}
 */
export function agentEnvKey(agentEnv) {
  const entries = normalizeAgentEnv(agentEnv);
  return entries.length === 0 ? "" : JSON.stringify(entries);
}

/**
 * Factory for multiplexed JSON-RPC 2.0 stdio server adapters (`codex`, `antigravity`).
 *
 * Manages one server process per canonical `agentEnv` identity (TP-0567 / TP-0594:
 * isolating `TASKCTL_AGENT`, `TASKCTL_LANE`, and combined lane identities), handshake gating,
 * request/response correlation preserving numeric `err.code`, server-initiated request
 * auto-replies, notification routing, EPIPE safety, and structured `cleanExit` propagation.
 *
 * @param {object} spec
 */
export function createJsonRpcAdapter(spec) {
  const declaredCapabilities = declaredCapabilitiesOf(spec);
  function createServer(serverInput) {
    const log = serverInput.log;
    const opts = serverInput.opts;
    const onDead = typeof serverInput.onDead === "function" ? serverInput.onDead : null;
    const onIdle = typeof serverInput.onIdle === "function" ? serverInput.onIdle : null;
    const sessions = new Set();
    const pending = new Map();
    let nextId = 1;
    let initError = null;
    let initCleanExit = false;
    let closing = false;
    let retired = false;
    let closePromise = null;
    const serverMeta = { runtimeVersion: null };
    const exitLabel = spec.exitLabel ?? spec.actorKind;

    const makeError = (message, extra = {}) => {
      const err = new Error(message);
      if (typeof extra.code === "number") err.code = extra.code;
      if (typeof extra.cleanExit === "boolean") err.cleanExit = extra.cleanExit;
      if (extra.fromServer === true) err.fromServer = true;
      if (typeof extra.rpcMethod === "string") err.rpcMethod = extra.rpcMethod;
      return err;
    };

    const failAll = (error, cleanExit = false) => {
      for (const [, entry] of pending) entry.reject(makeError(error, { cleanExit }));
      pending.clear();
      const active = [...sessions];
      sessions.clear();
      for (const item of active) {
        item.driver.markClosed({ error, cleanExit, resumeFailed: false });
      }
    };

    const proc = createStdioProcess({
      bin: serverInput.bin ?? spec.defaultBin,
      args: spec.serverArgs(opts),
      env: serverInput.env,
      log,
      label: `${spec.actorKind}:`,
      exitLabel,
      stderrFilter: spec.stderrFilter ?? /ERROR|WARN/i,
      onStdinError: (err) => {
        failAll(`session stdin closed: ${err.message}`, false);
      },
      onSpawnError: (err) => {
        initError = `spawn error: ${err.message}`;
        initCleanExit = false;
        failAll(initError, false);
        onDead?.();
      },
      onExit: (exit) => {
        initError = exit.message;
        initCleanExit = exit.cleanExit;
        log(`${spec.actorKind}: ${initError}`);
        failAll(initError, exit.cleanExit);
        onDead?.();
      },
      onLine(line) {
        let message;
        try {
          message = JSON.parse(line);
        } catch {
          log(`${spec.actorKind}: non-JSON output: ${line.slice(0, 200)}`);
          return;
        }
        // Response to our request.
        if (message.id !== undefined && message.method === undefined) {
          const entry = pending.get(message.id);
          if (entry === undefined) return;
          pending.delete(message.id);
          if (message.error !== undefined && message.error !== null) {
            entry.reject(
              makeError(String(message.error.message ?? `${exitLabel} error`), {
                code: message.error.code,
                fromServer: true,
                rpcMethod: entry.method,
              }),
            );
          } else {
            entry.resolve(message.result ?? {});
          }
          return;
        }
        // Server-to-client request: auto-answer so unattended turns never stall.
        if (message.id !== undefined && typeof message.method === "string") {
          const reply = spec.onServerRequest ? spec.onServerRequest(message.method, message.params) : {};
          write({ jsonrpc: "2.0", id: message.id, result: reply });
          return;
        }
        // Notification.
        if (typeof message.method === "string") {
          const params = message.params ?? {};
          const key = spec.routeKey(message.method, params);
          if (key === null) return;
          for (const item of sessions) {
            if (item.routeId !== null && (key === undefined || item.routeId === key)) {
              spec.onNotification(message.method, params, item.ctx);
            }
          }
        }
      },
    });

    const write = (value) => {
      try {
        proc.writeJson(value);
      } catch (err) {
        log(`${spec.actorKind}: write failed: ${err.message}`);
      }
    };

    const requestRaw = (method, params) => {
      if (initError !== null) return Promise.reject(makeError(initError, { cleanExit: initCleanExit }));
      const id = nextId++;
      return new Promise((resolveReq, rejectReq) => {
        pending.set(id, { method, resolve: resolveReq, reject: rejectReq });
        write({ jsonrpc: "2.0", id, method, params });
      });
    };

    const notifyRaw = (method, params) => {
      if (initError !== null) return;
      const msg = params === undefined ? { jsonrpc: "2.0", method } : { jsonrpc: "2.0", method, params };
      write(msg);
    };

    const handshake = Promise.resolve()
      .then(() => spec.handshake({ requestRaw, notifyRaw, meta: serverMeta }))
      .then((res) => {
        if (res && typeof res === "object" && res.runtimeVersion !== undefined) {
          serverMeta.runtimeVersion = res.runtimeVersion;
        }
        return res;
      })
      .catch((err) => {
        initError = `initialize failed: ${err.message}`;
        log(`${spec.actorKind}: ${initError}`);
        throw err;
      });
    // Suppress unhandledRejection if no session ever awaits `handshake` before teardown.
    handshake.catch(() => {});

    const rpc = {
      async request(method, params) {
        await handshake;
        return requestRaw(method, params);
      },
      notify(method, params) {
        notifyRaw(method, params);
      },
    };

    return {
      get pid() {
        return proc.pid;
      },
      get exited() {
        return proc.exited;
      },
      get closing() {
        return closing;
      },
      get retired() {
        return retired;
      },
      markRetired() {
        retired = true;
      },
      listSessions() {
        return [...sessions].map((entry) => entry.handle).filter(Boolean);
      },
      get initFailed() {
        return initError !== null;
      },
      get dead() {
        return closing || proc.exited || initError !== null;
      },
      get size() {
        return sessions.size;
      },
      openSession(options) {
        const cwd = options.cwd;
        const role = options.role ?? ROLE_LANE.WORKER;
        const resumeId = options.sessionId ?? null;
        const composed = composeRoleSystemPrompt({
          skillPath: options.skillPath ?? null,
          systemPrompt: options.systemPrompt ?? null,
        });
        const state = spec.initState ? spec.initState({ cwd, role, opts }) : {};

        const item = { routeId: null, driver: null, ctx: null, handle: null };

        const maybeEvictAfterOpenFailure = async () => {
          const removed = sessions.delete(item);
          if (proc.exited) return;
          try {
            if (closePromise !== null) {
              await closePromise;
            } else if (removed && sessions.size === 0 && !closing) {
              await onIdle?.();
            }
          } catch {
            // Eviction failure is already logged by terminateChildProcess;
            // any still-alive leaked server remains visible in pool.pids.
          }
        };

        const { handle, driver } = createSessionHarness({
          actorKind: spec.actorKind,
          cwd,
          opts,
          resumeId,
          onEvent: serverInput.onEvent ?? null,
          getPid: () => proc.pid,
          getExited: () => proc.exited,
          getExitInfo: () => proc.exitInfo ?? null,
          ownsProcess: false,
          open: async (id) => {
            try {
              const res = await spec.open(
                {
                  opts,
                  cwd,
                  role,
                  sessionId: id,
                  model: options.model ?? null,
                  skillPath: options.skillPath ?? null,
                  systemPrompt: options.systemPrompt ?? null,
                  composedPrompt: composed.inlineText,
                },
                ctx,
              );
              if (res && typeof res === "object" && res.ok === false) {
                await maybeEvictAfterOpenFailure();
                return res;
              }
              return { ok: true };
            } catch (err) {
              await maybeEvictAfterOpenFailure();
              return {
                ok: false,
                error: err instanceof Error ? err.message : String(err),
                ...(typeof err?.cleanExit === "boolean" ? { cleanExit: err.cleanExit } : {}),
              };
            }
          },
          dispatchTurn: (prompt, turn) => spec.send(prompt, Object.assign(Object.create(ctx), turn)),
          capabilitySpec: spec.capabilities ?? {},
          getCtx: () => ctx,
          interrupt: typeof spec.interrupt === "function" ? () => spec.interrupt(ctx) : null,
          close: async () => {
            const startedAt = Date.now();
            const sid = driver.sessionId;
            const wasTracked = sessions.has(item);
            try {
              driver.markClosed({ error: "session is closed", resumeFailed: false });
              if (spec.closeSession) {
                try {
                  await spec.closeSession(ctx, sid);
                } catch (err) {
                  log(`${spec.actorKind}: closeSession hook failed: ${err?.message ?? String(err)}`, {
                    level: "warn",
                    event: "session_close_hook_failed",
                    pid: proc.pid ?? null,
                  });
                }
              }
            } finally {
              sessions.delete(item);
            }
            let serverEvicted = false;
            let method = "clean";
            if (wasTracked && sessions.size === 0 && !proc.exited) {
              if (closePromise !== null) {
                const res = await closePromise;
                serverEvicted = true;
                if (typeof res?.method === "string") method = res.method;
              } else if (!closing) {
                const evictRes = await onIdle?.();
                if (evictRes?.evicted === true) {
                  serverEvicted = true;
                  if (typeof evictRes.method === "string") method = evictRes.method;
                }
              }
            }
            return {
              ok: true,
              exited: proc.exited,
              sharedProcess: true,
              serverEvicted,
              method,
              durationMs: Math.max(0, Date.now() - startedAt),
            };
          },
        });

        const ctx = {
          cwd,
          role,
          opts,
          resumeId,
          state,
          log,
          rpc,
          serverMeta,
          get sessionId() {
            return driver.sessionId;
          },
          get routeId() {
            return item.routeId;
          },
          get closed() {
            return driver.closed;
          },
          setRouteId(id) {
            item.routeId = id;
          },
          skills: driver.skills,
          recordToolCall: driver.recordToolCall,
          recordAssistantText: driver.recordAssistantText,
          markBackgroundTaskStart: driver.markBackgroundTaskStart,
          markBackgroundTaskEnd: driver.markBackgroundTaskEnd,
          isCurrentTurn: () => driver.inFlight,
          activity: driver.activity,
          toolStart: driver.toolStart,
          toolEnd: driver.toolEnd,
          observeTerminal: driver.observeTerminal,
          emit: driver.emit,
          finish: driver.finish,
          learnSessionId: driver.learnSessionId,
          markTerminalObserved: driver.markTerminalObserved,
          recordResumeVerdict: driver.recordResumeVerdict,
        };

        item.driver = driver;
        item.ctx = ctx;
        item.handle = handle;
        if (!driver.closed && !closing && !proc.exited) sessions.add(item);
        return handle;
      },
      async close() {
        if (closePromise !== null) return await closePromise;
        closing = true;
        const run = (async () => {
          for (const item of [...sessions]) {
            const sid = item.driver.sessionId;
            item.driver.markClosed({ error: "session is closed", resumeFailed: false });
            if (spec.closeSession) {
              try {
                await spec.closeSession(item.ctx, sid);
              } catch (err) {
                log(`${spec.actorKind}[server] closeSession hook failed: ${err?.message ?? String(err)}`, {
                  level: "warn",
                  event: "session_close_hook_failed",
                  pid: proc.pid ?? null,
                });
              }
            }
          }
          sessions.clear();
          return await terminateChildProcess(proc, {
            label: `${spec.actorKind}[server]`,
            log,
            opts,
          });
        })();
        closePromise = run;
        try {
          return await run;
        } catch (err) {
          // Keep `closing = true` (unusable for reuse), but allow pool.close() to retry if still alive.
          if (!proc.exited && closePromise === run) {
            closePromise = null;
          }
          throw err;
        }
      },
    };
  }

  return function createPool(poolInput = {}) {
    const opts = poolInput.opts ?? {};
    const servers = new Map();
    const idleTimers = new Map();
    const drainingServers = new Set();
    const evictingServers = new Map();
    const leakedServers = new Set();
    const idleGraceMs = boundedGrace(opts.serverIdleGraceMs, 0);

    const clearIdleTimer = (key) => {
      const timer = idleTimers.get(key);
      if (timer !== undefined) {
        clearTimeout(timer);
        idleTimers.delete(key);
      }
    };

    const evictServer = (key, targetServer) => {
      if (servers.get(key) === targetServer) {
        clearIdleTimer(key);
        servers.delete(key);
      }
      drainingServers.delete(targetServer);
      const existing = evictingServers.get(targetServer);
      if (existing !== undefined) return existing;
      const closeTask = targetServer.close();
      evictingServers.set(targetServer, closeTask);
      // Track settle without creating a secondary unhandled rejection, preserving live leaked PIDs.
      closeTask.then(
        () => {
          evictingServers.delete(targetServer);
          leakedServers.delete(targetServer);
        },
        (err) => {
          evictingServers.delete(targetServer);
          if (!targetServer.exited) {
            leakedServers.add(targetServer);
            if (isSafeChildPid(targetServer.pid)) {
              poolInput.onServerLeaked?.({
                actorKind: spec.actorKind,
                pid: targetServer.pid,
                error: err?.message ?? String(err),
              });
            }
          } else {
            leakedServers.delete(targetServer);
          }
        },
      );
      return closeTask;
    };

    const serverFor = (agentEnv) => {
      const entries = normalizeAgentEnv(agentEnv);
      const key = entries.length === 0 ? "" : JSON.stringify(entries);
      let server = servers.get(key);
      if (server !== undefined && server.dead) {
        clearIdleTimer(key);
        if (server.exited) {
          servers.delete(key);
        } else {
          evictServer(key, server).catch(() => {});
        }
        server = undefined;
      } else if (server !== undefined) {
        clearIdleTimer(key);
      }
      if (server === undefined) {
        let created = null;
        created = createServer({
          opts,
          log: poolInput.log ?? (() => {}),
          bin: poolInput.bin,
          onEvent: poolInput.onEvent ?? null,
          env: {
            ...(poolInput.env ?? process.env),
            ...Object.fromEntries(entries),
            TP_NODE: process.execPath,
          },
          onDead: () => {
            if (servers.get(key) === created) {
              clearIdleTimer(key);
              servers.delete(key);
            }
            drainingServers.delete(created);
            leakedServers.delete(created);
          },
          onIdle: async () => {
            const isActiveSlot = servers.get(key) === created;
            const isDraining = drainingServers.has(created);
            if ((!isActiveSlot && !isDraining) || created.size > 0 || created.closing) {
              return { evicted: false };
            }
            if (created.exited) {
              if (isActiveSlot) {
                clearIdleTimer(key);
                servers.delete(key);
              }
              drainingServers.delete(created);
              return { evicted: false };
            }
            if (isDraining || created.retired || idleGraceMs <= 0 || created.initFailed) {
              drainingServers.delete(created);
              const res = await evictServer(key, created);
              return { evicted: true, method: res?.method ?? "clean" };
            }
            clearIdleTimer(key);
            const timer = setTimeout(() => {
              idleTimers.delete(key);
              if (servers.get(key) !== created || created.size > 0 || created.closing) return;
              if (created.exited) {
                servers.delete(key);
                return;
              }
              evictServer(key, created).catch(() => {});
            }, idleGraceMs);
            timer.unref?.();
            idleTimers.set(key, timer);
            return { evicted: false, scheduled: true };
          },
        });
        servers.set(key, created);
        server = created;
      }
      return server;
    };

    return {
      actorKind: spec.actorKind,
      declaredCapabilities,
      ownsProcess: false,
      sharedProcess: true,
      get pid() {
        return servers.get("")?.pid ?? null;
      },
      get drainingServerCount() {
        return drainingServers.size;
      },
      openSession(options) {
        return serverFor(options.agentEnv).openSession({
          cwd: options.cwd,
          sessionId: options.sessionId ?? null,
          role: options.role,
          model: options.model ?? null,
          skillPath: options.skillPath ?? null,
          systemPrompt: options.systemPrompt ?? null,
        });
      },
      async invalidate(options = {}) {
        const closeIdleSessions = options.closeIdleSessions !== false;
        const autoCloseDraining = options.autoCloseDraining !== false;
        const log = poolInput.log ?? (() => {});
        const detached = [...servers.entries()];
        servers.clear();
        for (const [key] of detached) clearIdleTimer(key);

        let closed = 0;
        let draining = 0;
        let serversClosed = 0;
        let serversDraining = 0;
        const invalidateLeaked = [];
        const recordInvalidateLeak = (server, err) => {
          if (!server.exited && isSafeChildPid(server.pid)) {
            if (!invalidateLeaked.some((item) => item.pid === server.pid)) {
              invalidateLeaked.push({
                actorKind: spec.actorKind,
                pid: server.pid,
                error: typeof err === "string" ? err : (err?.message ?? String(err)),
              });
            }
          }
        };

        for (const [key, server] of detached) {
          server.markRetired();
          if (server.exited) continue;
          if (server.size === 0) {
            try {
              await evictServer(key, server);
              serversClosed += 1;
            } catch (err) {
              recordInvalidateLeak(server, err);
              log(`${spec.actorKind}: invalidate server close failed: ${err?.message ?? String(err)}`, {
                level: "warn",
                event: "pool_invalidate_close_failed",
                actorKind: spec.actorKind,
                pid: server.pid ?? null,
              });
            }
            continue;
          }
          drainingServers.add(server);
          if (closeIdleSessions) {
            for (const session of server.listSessions()) {
              if (session.closed) continue;
              if (session.inFlight) {
                if (autoCloseDraining) session.markDrainAfterTurn({ autoClose: true });
                draining += 1;
                continue;
              }
              try {
                await session.close();
                closed += 1;
              } catch (err) {
                log(`${spec.actorKind}: invalidate session close failed: ${err?.message ?? String(err)}`, {
                  level: "warn",
                  event: "pool_invalidate_close_failed",
                  actorKind: spec.actorKind,
                  pid: server.pid ?? null,
                });
              }
            }
          } else {
            for (const session of server.listSessions()) {
              if (!session.closed && session.inFlight) draining += 1;
            }
          }
          if (server.size === 0 && !server.exited && !server.closing) {
            try {
              await evictServer(key, server);
              serversClosed += 1;
            } catch (err) {
              recordInvalidateLeak(server, err);
              log(`${spec.actorKind}: invalidate server close failed: ${err?.message ?? String(err)}`, {
                level: "warn",
                event: "pool_invalidate_close_failed",
                actorKind: spec.actorKind,
                pid: server.pid ?? null,
              });
            }
          } else if (!server.exited && leakedServers.has(server)) {
            recordInvalidateLeak(server, "shared server failed to exit during invalidate");
          } else if (server.exited || !drainingServers.has(server)) {
            serversClosed += 1;
          } else {
            serversDraining += 1;
          }
        }

        for (const server of [...drainingServers]) {
          if (server.exited) {
            drainingServers.delete(server);
          } else if (server.size === 0 && !server.closing) {
            try {
              await evictServer("", server);
              serversClosed += 1;
            } catch (err) {
              recordInvalidateLeak(server, err);
            }
          }
        }

        return {
          ok: true,
          actorKind: spec.actorKind,
          closed,
          draining,
          serversClosed,
          serversDraining,
          leakedServers: invalidateLeaked,
        };
      },
      async close() {
        for (const timer of idleTimers.values()) clearTimeout(timer);
        idleTimers.clear();
        for (const server of [...leakedServers]) {
          if (server.exited) leakedServers.delete(server);
        }
        const entries = [...servers.entries()];
        const drainingList = [...drainingServers].filter((server) => !server.exited && !evictingServers.has(server));
        drainingServers.clear();
        const inFlight = [...evictingServers.entries()];
        const leaked = [...leakedServers].filter((server) => !server.exited && !evictingServers.has(server));
        const settled = await Promise.allSettled([
          ...entries.map(([, server]) => server.close()),
          ...drainingList.map((server) => server.close()),
          ...inFlight.map(([, task]) => task),
          ...leaked.map((server) => server.close()),
        ]);
        const errors = [];
        let idx = 0;
        for (const [key, server] of entries) {
          const outcome = settled[idx++];
          if (outcome.status === "rejected") {
            errors.push(outcome.reason);
            if (servers.get(key) === server) servers.delete(key);
            if (!server.exited) leakedServers.add(server);
            else leakedServers.delete(server);
          } else {
            if (servers.get(key) === server) servers.delete(key);
            leakedServers.delete(server);
          }
        }
        for (const server of drainingList) {
          const outcome = settled[idx++];
          if (outcome.status === "rejected") {
            errors.push(outcome.reason);
            if (!server.exited) leakedServers.add(server);
            else leakedServers.delete(server);
          } else {
            leakedServers.delete(server);
          }
        }
        for (const [server] of inFlight) {
          const outcome = settled[idx++];
          if (outcome.status === "rejected") {
            errors.push(outcome.reason);
            if (!server.exited) leakedServers.add(server);
            else leakedServers.delete(server);
          } else {
            leakedServers.delete(server);
          }
        }
        for (const server of leaked) {
          const outcome = settled[idx++];
          if (outcome.status === "rejected") {
            errors.push(outcome.reason);
            if (server.exited) leakedServers.delete(server);
          } else {
            leakedServers.delete(server);
          }
        }
        if (errors.length > 0) throw errors[0];
      },
      get pids() {
        const live = new Set();
        const collect = (server) => {
          if (!server.exited && Number.isInteger(server.pid) && server.pid > 1) {
            live.add(server.pid);
          }
        };
        for (const server of servers.values()) collect(server);
        for (const server of drainingServers) collect(server);
        for (const server of evictingServers.keys()) collect(server);
        for (const server of leakedServers) collect(server);
        return [...live];
      },
      get size() {
        let total = 0;
        for (const server of servers.values()) total += server.size;
        for (const server of drainingServers) total += server.size;
        return total;
      },
    };
  };
}

/**
 * The actor kinds with a resident adapter. A kind that is not here keeps the one-shot
 * path: patrol + workflow run, dispatch is paused ("no resident pool").
 */
export const RESIDENT_KINDS = Object.freeze({
  claude: createClaudePool,
  codex: createCodexPool,
  pi: createPiPool,
  antigravity: createAntigravityPool,
});

/**
 * Create the resident pool for one actor kind.
 *
 * `bin` is an escape hatch for tests and for an operator whose CLI is not named
 * like the default. The production supervisor passes no `bin`.
 *
 * @param {{actorKind: string, opts: object, log: (line: string) => void, bin?: string, onEvent?: (event: object) => void}} input
 */
export function createKindPool(input = {}) {
  const factory = RESIDENT_KINDS[String(input.actorKind ?? "")];
  if (factory === undefined) {
    throw new Error(`no resident-session adapter for actor kind '${input.actorKind}'`);
  }
  return factory(input);
}
