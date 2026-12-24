#!/usr/bin/env node
/**
 * The loop's local runtime primitives.
 *
 * These are the things a one-shot entry and the scheduler both need: the
 * process-liveness probe, the worker registry, the log, the `taskctl` shell-out,
 * the SLA ledger / liveness marker, and the continue lock. None of it decides
 * anything — the decisions live in `src/foundation/`.
 *
 * Node builtins only; no dependencies. The one network call is the ping's
 * read-only `/health` liveness probe through the shared foundation transport —
 * no board operation ever goes through here (those stay `taskctl`'s).
 */

import { spawn, spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import {
  closeSync,
  mkdirSync,
  openSync,
  readFileSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { dirname, join, resolve } from "node:path";

import { SESSION_STATUS } from "../foundation/board-vocabulary.mjs";
import {
  CLI_MAX_OUTPUT_BYTES,
  CLI_TIMEOUT_MS,
  ENV_FILE_ENV,
  EVENT_STREAM_LINE,
  HEARTBEAT_FRESH_MS,
  LOG_KEEP_DEFAULT,
  LOG_KEEP_ENV,
  LOG_LEVEL_ENV,
  LOG_MAX_BYTES_DEFAULT,
  LOG_MAX_BYTES_ENV,
  UNKNOWN_VALUE,
  URL_ENV,
} from "../foundation/constants.mjs";
import { pidMatches, processStartToken } from "../foundation/daemon-state.mjs";
import { loadEnvFile } from "../foundation/env-config.mjs";
import { ERROR_CODE } from "../foundation/errors.mjs";
import { renameSyncWithRetry } from "../foundation/fs-atomic.mjs";
import { STOP_DRAIN_MS, wedgeKillAction } from "../foundation/loop-state.mjs";
import { resolveEnvFilePath } from "../foundation/runtime-locator.mjs";
import { probeHealth } from "../foundation/transport/autostart.mjs";
import { readPointer } from "../foundation/transport/runtime.mjs";
import {
  createFileSink,
  createLogger as createFoundationLogger,
  envPositiveInt,
  levelFromEnv,
  stderrSink,
} from "../foundation/log.mjs";
import { pruneRegistry } from "../foundation/scheduling.mjs";
import { emptySlaLedger } from "../foundation/sla-patrol.mjs";

// ---------------------------------------------------------------------------
// Registry (crash survival) + process liveness
// ---------------------------------------------------------------------------

/**
 * Wait for an in-flight pass to settle, but never longer than `timeoutMs`.
 *
 * The daemon's SIGTERM handler and `runSession.stop()` both need the same
 * bound: a restart must not be held hostage by a pass that will not finish.
 * A rejected or absent pass counts as drained — its outcome is already the
 * caller's concern.
 *
 * @param {Promise<unknown>|null|undefined} pending
 * @param {number} [timeoutMs]
 * @returns {Promise<boolean>} true when it settled, false at the bound
 */
export async function drainInFlight(pending, timeoutMs = STOP_DRAIN_MS) {
  if (pending === null || pending === undefined) return true;
  // An explicit 0 means "do not wait" (a test seam); an invalid value falls
  // back to the shared bound.
  const requested = Number(timeoutMs);
  const bound = Number.isFinite(requested) && requested >= 0 ? requested : STOP_DRAIN_MS;
  let timer = null;
  const timeout = new Promise((resolveTimeout) => {
    // The bound must keep the event loop alive for its own duration: when the
    // in-flight pass holds no handle of its own, an unref'd timer lets the
    // process exit before the bound can fire, so the drain (and its
    // stop_drain_timeout record) never happens.
    timer = setTimeout(() => resolveTimeout(false), bound);
  });
  try {
    return await Promise.race([
      Promise.resolve(pending).then(
        () => true,
        () => true,
      ),
      timeout,
    ]);
  } finally {
    if (timer !== null) clearTimeout(timer);
  }
}

/** @returns {boolean} whether a pid is still alive. */
export function isProcessAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    // EPERM means it exists but is owned by another user — still alive.
    return err?.code === "EPERM";
  }
}

/** Read the running registry; a missing/corrupt file is an empty registry, never a crash. */
export function loadRegistry(path) {
  try {
    const parsed = JSON.parse(readFileSync(path, "utf8"));
    if (parsed && typeof parsed === "object" && parsed.running && typeof parsed.running === "object") return parsed;
  } catch {
    // Missing or unreadable — start clean.
  }
  return { version: 1, running: {} };
}

/**
 * Persist the running registry.
 *
 * Temp + rename, because ping (a separate process, every minute) and poll both
 * read-modify-write this file. A torn write would read as "no workers" and let
 * the concurrency gate over-admit.
 */
export function saveRegistry(path, registry) {
  mkdirSync(dirname(path), { recursive: true });
  const tmp = `${path}.${process.pid}.tmp`;
  writeFileSync(tmp, `${JSON.stringify(registry, null, 2)}\n`);
  renameSyncWithRetry(tmp, path);
}

// ---------------------------------------------------------------------------
// Event-subscriber liveness (`--supervisor=status` reads this)
// ---------------------------------------------------------------------------

/** Where the subscriber publishes its connection facts, beside the other loop state. */
export function subscribeStatePath(stateDir) {
  return join(stateDir, "subscribe.state.json");
}

/** Read the subscriber's state; a missing/corrupt file is `null`, never a crash. */
export function loadSubscribeState(path) {
  try {
    const parsed = JSON.parse(readFileSync(path, "utf8"));
    if (parsed && typeof parsed === "object" && parsed.version === 1) return parsed;
  } catch {
    // Missing or unreadable — status says "not running".
  }
  return null;
}

/**
 * Publish the subscriber's state. Temp + rename, like the registry: `status` runs
 * in another process and must never read a torn file.
 */
export function saveSubscribeState(path, state) {
  mkdirSync(dirname(path), { recursive: true });
  const tmp = `${path}.${process.pid}.tmp`;
  writeFileSync(tmp, `${JSON.stringify(state, null, 2)}\n`);
  renameSyncWithRetry(tmp, path);
}

/**
 * Run the taskctl CLI and parse its `--json` envelope. Returns `{ok, data|error}`.
 *
 * The CLI requires an identity on every call: reads and claims use the agent kind
 * (`claude`/`codex`/`pi`), workflow writes pass the board's kind `system` (and
 * the id `Board`) so an automated acceptance is attributable. `--env-file` and
 * `--url` are forwarded; the token rides in the child environment, never argv.
 */
/**
 * The argv and environment for one `taskctl` call.
 *
 * Identity is required on every CLI call: the loop's actor kind (claude/codex/pi) is
 * the platform for its agent actions; the board's own workflow pass names its
 * kind `system` explicitly. A caller that forgot gets the `system` kind, never `human`.
 * A token never goes on argv (it would be visible in `ps`).
 */
export function cliInvocation(opts, agent, args, { actorKind = null } = {}) {
  const kind = actorKind ?? opts.actorKind ?? "system";
  const argv = [
    opts.cli,
    "--json",
    "--agent",
    agent,
    "--actor-kind",
    kind,
    ...(opts.envFile ? ["--env-file", opts.envFile] : []),
    ...(opts.url ? ["--url", opts.url] : []),
    ...args,
  ];
  // `cliEnv` is the caller's own additions (never a CLI flag): the doctor uses it
  // to forbid autostart, so an inspection cannot start a board as a side effect.
  // The token is applied last — a caller may not shadow it by accident.
  const env = { ...process.env };
  const cliEnv = opts.cliEnv ?? {};
  if (process.platform === "win32") {
    const overrideUpper = new Set(Object.keys(cliEnv).map((k) => k.toUpperCase()));
    for (const key of Object.keys(env)) {
      if (overrideUpper.has(key.toUpperCase()) && !Object.hasOwn(cliEnv, key)) {
        delete env[key];
      }
    }
  }
  Object.assign(env, cliEnv);
  if (opts.token) env.TASKD_TOKEN = opts.token;
  return { argv, env };
}

/**
 * Parse one `taskctl --json` envelope. Shared by the blocking and async callers
 * so their shapes cannot drift: `{ok, data}` on success, `{ok:false, error}`
 * plus the board's `code`/`details`/`hint` on a refusal.
 *
 * @param {string|null|undefined} stdout
 * @param {string|null|undefined} stderr
 * @param {number|null} status
 * @returns {{ok: boolean, data?: object, error?: string, code?: string, details?: *, hint?: *}}
 */
function parseCliResult(stdout, stderr, status) {
  try {
    const parsed = JSON.parse(stdout ?? "");
    if (parsed?.ok === true) return { ok: true, data: parsed.data ?? {} };
    // The board's code is what lets the loop classify a refusal (a re-plan next
    // tick vs. a state no tick can fix). `error` stays the readable message.
    const error = parsed?.error ?? null;
    return {
      ok: false,
      error: error?.message ?? `exit ${status}`,
      ...(typeof error?.code === "string" ? { code: error.code } : {}),
      ...(error?.details === undefined ? {} : { details: error.details }),
      ...(error?.hint === undefined ? {} : { hint: error.hint }),
    };
  } catch {
    return { ok: false, error: (stderr ?? "").trim() || `exit ${status}` };
  }
}

export function runCli(opts, agent, args, { input = null, actorKind = null } = {}) {
  const { argv, env } = cliInvocation(opts, agent, args, { actorKind });
  // A bound on the child, not on the board call it makes: a `taskctl` that
  // hangs before or after its 30 s HTTP call would otherwise hold the tick (and
  // its continue lock) until the two-hour staleness bound.
  const run = spawnSync(process.execPath, argv, {
    encoding: "utf8",
    input,
    env,
    // Node's default is 1 MiB; a whole-board read is past that. The bound is
    // explicit so an overflow fails as ENOBUFS rather than silently truncating.
    maxBuffer: Number(opts.cliMaxBuffer ?? CLI_MAX_OUTPUT_BYTES),
    timeout: Number(opts.cliTimeoutMs ?? CLI_TIMEOUT_MS),
    killSignal: "SIGKILL",
  });
  if (run.error) {
    if (run.error.code === "ETIMEDOUT") {
      return {
        ok: false,
        error: `taskctl timed out after ${opts.cliTimeoutMs ?? CLI_TIMEOUT_MS}ms`,
        code: "ETIMEDOUT",
      };
    }
    return {
      ok: false,
      error: run.error.message,
      ...(typeof run.error.code === "string" ? { code: run.error.code } : {}),
    };
  }
  return parseCliResult(run.stdout, run.stderr, run.status);
}

/**
 * The same `taskctl` call without blocking the event loop.
 *
 * `spawnSync` holds the pool for up to a minute; the card heartbeat pulses
 * *during* a turn, so it must not stop the turn's own timers or the pool's
 * heartbeat while it runs. Same argv, same environment, same result shape as
 * `runCli`; the bound SIGKILLs the child and returns the timeout as a failure.
 *
 * @param {object} opts
 * @param {string} agent
 * @param {string[]} args
 * @param {{
 *   input?: string|null,
 *   actorKind?: string|null,
 *   timeoutMs?: number|null,
 *   signal?: AbortSignal|null,
 *   killGraceMs?: number|null,
 *   spawnFn?: Function|null,
 * }} [options]
 * @returns {Promise<ReturnType<typeof parseCliResult>>}
 */
export function runCliAsync(
  opts,
  agent,
  args,
  { input = null, actorKind = null, timeoutMs = null, signal = null, killGraceMs = 2_000, spawnFn = null } = {},
) {
  if (signal?.aborted) {
    return Promise.resolve({ ok: false, error: "taskctl aborted", code: "ABORT_ERR", aborted: true });
  }
  const { argv, env } = cliInvocation(opts, agent, args, { actorKind });
  const bound = Number(timeoutMs ?? opts.cliTimeoutMs ?? CLI_TIMEOUT_MS);
  const graceMs = Number.isFinite(Number(killGraceMs)) && Number(killGraceMs) >= 0 ? Number(killGraceMs) : 2_000;
  const hasInput = input !== null && input !== undefined;
  return new Promise((resolveRun) => {
    let settled = false;
    let aborted = false;
    let timer = null;
    let killTimer = null;
    let stdout = "";
    let stderr = "";
    let child = null;

    const terminateForAbort = () => {
      if (settled || aborted) return;
      aborted = true;
      if (timer !== null) {
        clearTimeout(timer);
        timer = null;
      }
      if (child === null) {
        finish({ ok: false, error: "taskctl aborted", code: "ABORT_ERR", aborted: true });
        return;
      }
      try {
        child.kill("SIGTERM");
      } catch {
        // Already gone; close handler will settle.
      }
      killTimer = setTimeout(() => {
        try {
          child.kill("SIGKILL");
        } catch {
          // Already gone.
        }
      }, Math.max(1, graceMs));
    };

    const finish = (result) => {
      if (settled) return;
      settled = true;
      if (timer !== null) {
        clearTimeout(timer);
        timer = null;
      }
      if (killTimer !== null) {
        clearTimeout(killTimer);
        killTimer = null;
      }
      signal?.removeEventListener("abort", terminateForAbort);
      resolveRun(result);
    };

    try {
      const spawnOpts = { stdio: [hasInput ? "pipe" : "ignore", "pipe", "pipe"], env };
      child =
        typeof spawnFn === "function"
          ? spawnFn(process.execPath, argv, spawnOpts)
          : spawn(process.execPath, argv, spawnOpts);
    } catch (err) {
      finish({ ok: false, error: err.message });
      return;
    }
    if (hasInput && child.stdin) {
      child.stdin.on("error", () => {});
      child.stdin.end(String(input));
    }
    child.stdout?.setEncoding("utf8");
    child.stderr?.setEncoding("utf8");
    child.stdout?.on("data", (chunk) => {
      stdout += chunk;
    });
    child.stderr?.on("data", (chunk) => {
      stderr += chunk;
    });
    child.on("error", (err) => {
      finish(
        aborted
          ? { ok: false, error: "taskctl aborted", code: "ABORT_ERR", aborted: true }
          : { ok: false, error: err.message },
      );
    });
    child.on("close", (code) => {
      if (aborted || signal?.aborted) {
        finish({ ok: false, error: "taskctl aborted", code: "ABORT_ERR", aborted: true });
        return;
      }
      finish(parseCliResult(stdout, stderr, code));
    });
    if (signal?.aborted) {
      terminateForAbort();
    } else {
      signal?.addEventListener("abort", terminateForAbort, { once: true });
      timer = setTimeout(() => {
        try {
          child.kill("SIGKILL");
        } catch {
          // Already gone; the close handler still settles the promise.
        }
        finish({ ok: false, error: `taskctl timed out after ${bound}ms` });
      }, Math.max(1, bound));
      timer.unref?.();
    }
  });
}



/**
 * Run a streaming `taskctl` command (`events follow`) and consume its NDJSON.
 *
 * The child is a normal `taskctl` process: it resolves the board, the token and
 * `.env` itself, so the loop carries no transport code. `TASKD_NO_AUTOSTART=1`
 * keeps the subscriber's old semantics — a missing board is a reason to
 * reconnect, not to start `taskd` from a timer.
 *
 * The returned reason is one of `open|eof|shutdown|idle|aborted|error`; the
 * caller owns the reconnect ladder. A failure *before* the stream opens arrives
 * as a multi-line `{ok:false,error}` document, which cannot be line-parsed — it
 * is recovered from the whole stdout tail on close.
 *
 * @param {object} opts
 * @param {string} agent
 * @param {string[]} args
 * @param {{
 *   signal?: AbortSignal|null,
 *   onOpen?: (() => void)|null,
 *   onEvent?: ((event: {id: number|null, data: object}) => void)|null,
 *   spawnFn?: Function,
 *   killGraceMs?: number,
 *   maxLineBytes?: number,
 *   log?: (line: string) => void,
 * }} [hooks]
 * @returns {Promise<{reason: string, error?: object|Error|null, data?: object|null,
 *   exitCode: number|null, stderr: string}>}
 */
export function streamCli(opts, agent, args, hooks = {}) {
  const {
    signal = null,
    onOpen = null,
    onEvent = null,
    spawnFn = spawn,
    killGraceMs = 2_000,
    maxLineBytes = 1024 * 1024,
    log = () => {},
  } = hooks;

  const { argv, env } = cliInvocation(opts, agent, args);
  env.TASKD_NO_AUTOSTART = "1";

  return new Promise((resolve) => {
    let child;
    try {
      child = spawnFn(process.execPath, argv, { stdio: ["ignore", "pipe", "pipe"], env });
    } catch (error) {
      resolve({ reason: "error", error, exitCode: null, stderr: "" });
      return;
    }

    let pending = "";
    let stdoutTail = "";
    let stderrTail = "";
    let terminal = null;
    let settled = false;
    let terminating = false;
    let killTimer = null;

    function terminateChild() {
      if (terminating || settled) return;
      terminating = true;
      try {
        child.kill("SIGTERM");
      } catch {
        // Already exited.
      }
      // Keep `killTimer` referenced while actively terminating so parent exit
      // cannot abandon a SIGTERM-ignoring child before SIGKILL escalation fires;
      // `finish()` clears it as soon as the child closes (TP-0847).
      killTimer = setTimeout(() => {
        try {
          child.kill("SIGKILL");
        } catch {
          // Already exited.
        }
      }, Math.max(1, killGraceMs));
    }

    function onAbort() {
      terminateChild();
    }

    const finish = (outcome) => {
      if (settled) return;
      settled = true;
      if (killTimer !== null) clearTimeout(killTimer);
      signal?.removeEventListener("abort", onAbort);
      resolve(outcome);
    };

    const handleLine = (line) => {
      if (line.trim() === "") return;
      let record;
      try {
        record = JSON.parse(line);
      } catch {
        // A pre-open failure's pretty-printed envelope is not NDJSON; the close
        // handler recovers its message from the whole stdout tail.
        return;
      }
      switch (record?.type) {
        case EVENT_STREAM_LINE.OPEN:
          onOpen?.();
          break;
        case EVENT_STREAM_LINE.EVENT:
          onEvent?.({ id: Number.isFinite(record.id) ? record.id : null, data: record.data });
          break;
        case EVENT_STREAM_LINE.SHUTDOWN:
          terminal = { reason: "shutdown", data: record.data ?? null };
          break;
        case EVENT_STREAM_LINE.IDLE:
          terminal = { reason: "idle", data: record.data ?? null };
          break;
        case EVENT_STREAM_LINE.EOF:
          terminal = { reason: "eof", data: null };
          break;
        case EVENT_STREAM_LINE.ERROR:
          terminal = { reason: "error", error: record.data ?? null };
          break;
        default:
          log(`stream: ignoring an unknown line type ${JSON.stringify(record?.type)}`);
      }
    };

    child.stdout?.setEncoding("utf8");
    child.stdout?.on("data", (chunk) => {
      if (terminating) return;
      pending += chunk;
      stdoutTail = `${stdoutTail}${chunk}`.slice(-65_536);
      if (pending.length > maxLineBytes) {
        terminal = {
          reason: "error",
          error: { code: ERROR_CODE.CLI_IO, message: `a stream line exceeded ${maxLineBytes} bytes` },
        };
        pending = "";
        terminateChild();
        return;
      }
      let newline = pending.indexOf("\n");
      while (newline !== -1) {
        const line = pending.slice(0, newline).replace(/\r$/, "");
        pending = pending.slice(newline + 1);
        handleLine(line);
        newline = pending.indexOf("\n");
      }
    });

    child.stderr?.setEncoding("utf8");
    child.stderr?.on("data", (chunk) => {
      stderrTail = `${stderrTail}${chunk}`.slice(-8_192);
    });

    if (signal?.aborted) onAbort();
    else signal?.addEventListener("abort", onAbort, { once: true });

    child.on("error", (error) => {
      finish({ reason: "error", error, exitCode: null, stderr: stderrTail });
    });

    child.on("close", (code) => {
      if (pending.trim() !== "") handleLine(pending.replace(/\r$/, ""));
      pending = "";
      if (signal?.aborted) {
        finish({ reason: "aborted", exitCode: code, stderr: stderrTail });
        return;
      }
      if (terminal !== null) {
        finish({
          reason: terminal.reason,
          error: terminal.error ?? null,
          data: terminal.data ?? null,
          exitCode: code,
          stderr: stderrTail,
        });
        return;
      }
      if (code === 0) {
        finish({ reason: "eof", error: null, data: null, exitCode: 0, stderr: stderrTail });
        return;
      }
      let message = null;
      try {
        const document = JSON.parse(stdoutTail.trim());
        if (document?.ok === false) message = document.error?.message ?? null;
      } catch {
        // Not the envelope either; fall back to stderr.
      }
      finish({
        reason: "error",
        error: new Error(message ?? (stderrTail.trim() || `taskctl exited ${code}`)),
        exitCode: code,
        stderr: stderrTail,
      });
    });
  });
}

/** An append fd for the log, or `null` when it cannot be opened. Never throws. */
function openAppendFd(path) {
  try {
    mkdirSync(dirname(path), { recursive: true });
    return openSync(path, "a");
  } catch {
    return null;
  }
}

/**
 * The SLA de-duplication ledger — a file beside the state, not a card.
 *
 * Fail-soft: an unreadable ledger reads as empty, so the pass notifies rather
 * than suppresses. A duplicate is admissible; a lost alert is not.
 */
export function loadSlaLedger(path) {
  try {
    const parsed = JSON.parse(readFileSync(path, "utf8"));
    if (parsed && typeof parsed === "object" && parsed.seen && typeof parsed.seen === "object") {
      return { version: 1, seen: parsed.seen };
    }
  } catch {
    // Missing or unreadable — start clean and notify (never suppress on a failed read).
  }
  return emptySlaLedger();
}

/** Persist the ledger. A failure here can only cost a duplicate, never an alert. */
export function saveSlaLedger(path, ledger) {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, `${JSON.stringify(ledger, null, 2)}\n`);
}

/**
 * The liveness watchdog's marker: `{mechanism, last_ok, …}`, written atomically
 * so a reader never sees half a file. An unreadable peer marker reads as null;
 * interpreting that is the decision half's job.
 */
export function saveLastOk(path, { mechanism, at, actor = null, periodSeconds = null } = {}) {
  mkdirSync(dirname(path), { recursive: true });
  const tmp = `${path}.${process.pid}.tmp`;
  writeFileSync(
    tmp,
    `${JSON.stringify({ mechanism, last_ok: at, mechanism_actor: actor, cadence_period_min: periodSeconds === null ? null : periodSeconds / 60 }, null, 2)}\n`,
  );
  renameSyncWithRetry(tmp, path);
}

/** The peer's last-successful-run marker, with the cadence it declares. */
export function readPeerMarker(path) {
  if (path === null || path === undefined) return null;
  try {
    const parsed = JSON.parse(readFileSync(path, "utf8"));
    const value = parsed?.last_ok ?? parsed?.lastOk ?? null;
    if (typeof value !== "string" || value === "") return null;
    const cadence = parsed?.cadence_period_min ?? parsed?.cadencePeriodMin ?? null;
    const periodMinutes =
      typeof cadence === "number" && Number.isFinite(cadence) && cadence > 0 ? cadence : null;
    return { lastOk: value, periodMinutes };
  } catch {
    // Absent, unreadable or malformed all mean the same thing here: the peer has
    // not published a usable marker. Whether that is an alarm or a dependency is
    // decided above this line.
    return null;
  }
}

/** The peer's last-successful-run marker's `last_ok`, or `null` when unreadable. */
export function readPeerLastOk(path) {
  return readPeerMarker(path)?.lastOk ?? null;
}

// ---------------------------------------------------------------------------
// The log
// ---------------------------------------------------------------------------

/**
 * One process's log sink: stderr always, the loop log unless this is a dry run.
 *
 * The formatter, the level filter, the rotation and the redaction all come from
 * `foundation/log.mjs`; this wrapper only keeps the loop's calling convention —
 * `log(line)` — and its `supervisor: ` prefix, which the loop's own tests read.
 * A failure site may mark its line with a second argument
 * (`log(line, { level: "warn" })`); an injected plain function ignores it.
 * **Every field the caller names rides into the record** as a logfmt field —
 * `{ event: "skill_opener", outcome: "ok", duration_ms: 42 }` is parsed, not
 * folded into `msg` — so an existing event's call-site fields
 * (`reattach_timeout.cards`, `pool_killed.{phase,age_ms,pool_pid}`,
 * `crash_loop.{boot_failures,delay_ms,started_at,health_path}`) are on the line
 * without an extra registry. `level` and `event` are the only keys the logger
 * interprets: `level` defaults to `info`, and `event` is emitted only when it is
 * a non-empty name. `message` always wins over a caller-supplied `message`.
 *
 * Logging must never take the loop down: a failed write is swallowed by the
 * sinks, and the file is rotated rather than growing without bound.
 *
 * @param {{log: string, dryRun?: boolean, logLevel?: string, actorKind?: string}} opts
 * @returns {((line: string, meta?: {level?: string, event?: string, [field: string]: unknown}) => void) & {close: () => void}}
 */
/**
 * Locate the shared `.env` file for a supervisor process, or `null` when bare
 * options carry no path/repo locator (tests that construct minimal `opts`).
 *
 * Precedence mirrors `taskctl`: `--env-file` (`opts.envFile`) >
 * `MEERKAT_TASKPANEL_ENV_FILE` > `<opts.repo>/.env`.
 *
 * @param {object} [opts]
 * @param {NodeJS.ProcessEnv} [env]
 * @returns {string|null}
 */
export function resolveSharedEnvPath(opts = {}, env = process.env) {
  if (typeof opts?.envFile === "string" && opts.envFile.trim() !== "") {
    return resolve(opts.envFile.trim());
  }
  const envOverride = env?.[ENV_FILE_ENV];
  if (typeof envOverride === "string" && envOverride.trim() !== "") {
    return resolve(envOverride.trim());
  }
  if (typeof opts?.repo === "string" && opts.repo.trim() !== "") {
    return resolveEnvFilePath({ root: opts.repo.trim(), env });
  }
  return null;
}

/**
 * Best-effort read of the shared `.env` merged under `env` for initial logger
 * setup. Never throws: logging must not fail a caller on a bad or absent file.
 *
 * @param {object} [opts]
 * @param {NodeJS.ProcessEnv} [env]
 * @returns {NodeJS.ProcessEnv}
 */
function effectiveSharedEnvForLogger(opts = {}, env = process.env) {
  const sharedFile = resolveSharedEnvPath(opts, env);
  if (sharedFile === null) return env ?? {};
  try {
    const loaded = loadEnvFile({
      env: { ...(env ?? {}), [ENV_FILE_ENV]: sharedFile },
    });
    return loaded.env;
  } catch {
    return env ?? {};
  }
}

export function createLogger(opts, env = process.env) {
  const effectiveEnv = effectiveSharedEnvForLogger(opts, env);
  const levelInfo =
    opts.logLevel !== undefined
      ? { level: opts.logLevel, valid: true, raw: null }
      : levelFromEnv(effectiveEnv);
  const maxBytes = envPositiveInt(effectiveEnv[LOG_MAX_BYTES_ENV], LOG_MAX_BYTES_DEFAULT);
  const keep = envPositiveInt(effectiveEnv[LOG_KEEP_ENV], LOG_KEEP_DEFAULT);
  const file = opts.dryRun ? null : createFileSink({ path: opts.log, maxBytes, keep });
  const base = createFoundationLogger({
    level: levelInfo.level,
    component: "supervisor",
    // One file holds every actor kind's lines, so each line names its kind.
    // `unknown` keeps the field shaped for a caller that has no parsed opts.
    meta: { actor_kind: opts.actorKind ?? UNKNOWN_VALUE },
    ...(file === null ? {} : { sinks: [stderrSink, file] }),
  });

  // The line logger keeps its `(line, fields)` shape; everything a caller names
  // rides into the record, so a structured event (`event=skill_opener` with its
  // key, outcome and duration) is parseable logfmt rather than prose in `msg`.
  // `event` is emitted only when it is a non-empty name; `message` always wins.
  const log = (line, meta) => {
    const { level = "info", event, ...fields } = meta ?? {};
    return base({
      ...fields,
      level,
      ...(typeof event === "string" && event !== "" ? { event } : {}),
      message: String(line),
    });
  };
  log.setLevel = (next) => base.setLevel(next);
  log.setSinkParams = (params) => file?.setParams?.(params);
  log.sinkParams = () => file?.params?.() ?? null;
  Object.defineProperty(log, "level", {
    get: () => base.level,
    enumerable: true,
  });
  log.sinks = base.sinks;
  log.close = () => base.close();
  if (!levelInfo.valid) {
    log(`invalid ${LOG_LEVEL_ENV}=${levelInfo.raw}; using ${levelInfo.level}`, {
      level: "warn",
      event: "log_level_invalid",
      value: levelInfo.raw,
      fallback: levelInfo.level,
    });
  }
  return log;
}

// ---------------------------------------------------------------------------
// Ping — the liveness clock
// ---------------------------------------------------------------------------

/**
 * The ping's only enforcement: stop a pool stuck in its starting phase past the
 * budget plus the one-minute grace.
 *
 * This is the **single kill authority** in the loop. It runs in the ping
 * process, so it still works when the pool's event loop is blocked and no
 * in-process timer can fire. A running pool is never stopped — a stale
 * heartbeat is `unresponsive` in the verdict and nothing more. The pure decision
 * (`wedgeKillAction`) owns the threshold and the once-per-wedge identity; this
 * function signals, records the marker and logs. A failed signal logs one
 * `error` and leaves the marker unwritten, so the next ping retries; a failed
 * marker write costs a repeated SIGTERM, never a second process.
 *
 * @param {{
 *   state?: object|null,
 *   marker?: object|null,
 *   now?: () => number,
 *   isAlive?: (pid: number) => boolean,
 *   kill?: (pid: number, signal: string) => void,
 *   saveMarker?: (marker: object) => void,
 *   log?: (line: string, meta?: object) => void,
 * }} [input]
 * @returns {{acted: boolean, action: string, signal?: string, poolPid?: number, phase?: string, ageMs?: number, reason?: string, error?: string}}
 */
export function killWedgedPool(input = {}) {
  const {
    state = null,
    marker = null,
    now = Date.now,
    isAlive = isProcessAlive,
    kill = (pid, signal) => process.kill(pid, signal),
    saveMarker = () => {},
    log = () => {},
  } = input;
  const decision = wedgeKillAction({
    ...(state !== null && typeof state === "object" ? state : {}),
    marker,
    now,
    isAlive,
  });
  if (decision.action === "none") {
    return { acted: false, action: "none", reason: decision.reason };
  }
  const signal = decision.action === "sigterm" ? "SIGTERM" : "SIGKILL";
  // Every `pool_killed` record carries the same three facts whatever its
  // outcome, so an alert reader parses one shape: who was judged, in which
  // phase and how old the wedge was.
  const fields = { phase: decision.phase, age_ms: decision.ageMs, pool_pid: decision.poolPid };
  try {
    kill(decision.poolPid, signal);
  } catch (err) {
    log(`ping: could not stop wedged pool ${decision.poolPid} with ${signal}: ${err.message}`, {
      level: "error",
      event: "pool_killed",
      ...fields,
    });
    return {
      acted: false,
      action: decision.action,
      signal,
      poolPid: decision.poolPid,
      error: err.message,
    };
  }
  try {
    saveMarker(decision.marker);
  } catch (err) {
    log(`ping: could not record the wedge for pid ${decision.poolPid}: ${err.message}`, {
      level: "error",
      event: "pool_killed",
      ...fields,
    });
  }
  log(
    decision.action === "sigterm"
      ? `ping: pool pid ${decision.poolPid} is wedged (${decision.reason}) — ` +
          "sent SIGTERM; the service manager restarts it"
      : `ping: pool pid ${decision.poolPid} survived SIGTERM (${decision.reason}) — sent SIGKILL`,
    { level: "error", event: "pool_killed", ...fields },
  );
  return {
    acted: true,
    action: decision.action,
    signal,
    poolPid: decision.poolPid,
    phase: decision.phase,
    ageMs: decision.ageMs,
  };
}

/**
 * Consecutive failed `/health` probes that make the board unresponsive.
 *
 * The ping is the loop's external evidence that the board is reachable: it runs
 * in its own process, so a blocked or dead board cannot report on itself.
 */
export const BOARD_UNRESPONSIVE_AFTER = 3;

/** The ping's probe timeout — the card's one-second bound. */
export const BOARD_PROBE_TIMEOUT_MS = 1_000;

/**
 * Where the ping probes: `--url`, then `TASKD_URL`, then the runtime pointer.
 *
 * No autostart: "no board" is a failed probe, not a reason to start a second
 * writer. `pointer` is injectable so a test never reads the machine's slot.
 *
 * @param {{opts?: object, env?: NodeJS.ProcessEnv, pointer?: Function}} [input]
 * @returns {string|null}
 */
export function boardProbeUrl({ opts = {}, env = process.env, pointer = readPointer } = {}) {
  if (typeof opts?.url === "string" && opts.url.trim() !== "") return opts.url.trim();
  const configured = env?.[URL_ENV];
  if (typeof configured === "string" && configured.trim() !== "") return configured.trim();
  const fromShared = opts?.sharedEnv?.[URL_ENV];
  if (typeof fromShared === "string" && fromShared.trim() !== "") return fromShared.trim();
  try {
    const found = pointer({ env: opts?.sharedEnv ?? env });
    return typeof found?.url === "string" && found.url.trim() !== "" ? found.url.trim() : null;
  } catch {
    return null;
  }
}

/**
 * One `/health` probe, and the consecutive-failure streak it maintains.
 *
 * The installed ping is a **one-shot** process, so the streak cannot live in
 * memory: the caller passes the record it read last and saves the one returned.
 * A successful probe resets the streak; a failed one (including a missing URL,
 * a timeout, a non-`ok` answer or a thrown probe) grows it. The event is written
 * once when the streak reaches {@link BOARD_UNRESPONSIVE_AFTER} — staying down
 * does not repeat it every minute.
 *
 * This is observability and nothing else. The ping's single kill authority is
 * `killWedgedPool`; this function has no pid, signal or kill seam, because a
 * board that answers /health slowly is not a board that may be stopped — single
 * writer and data safety leave that decision to the guard/operator.
 *
 * Never throws: a probe, a state write or a log sink that fails must not fail
 * the ping clock.
 *
 * @param {{
 *   url?: string|null,
 *   state?: object|null,             // the record from the previous ping
 *   now?: () => number,
 *   probe?: (url: string, options: object) => Promise<boolean>,
 *   timeoutMs?: number,
 *   save?: (record: object) => void,
 *   log?: (line: string, meta?: object) => void,
 * }} [input]
 * @returns {Promise<{ok: boolean, version: number, failures: number, lastOkAt: string|null, lastFailureAt: string|null, unresponsive: boolean}>}
 */
export async function probeBoardHealth(input = {}) {
  const {
    url = null,
    state = null,
    now = Date.now,
    probe = probeHealth,
    timeoutMs = BOARD_PROBE_TIMEOUT_MS,
    save = () => {},
    log = () => {},
  } = input;

  const previous = state !== null && typeof state === "object" ? state : {};
  const failuresBefore =
    Number.isInteger(previous.failures) && previous.failures > 0 ? previous.failures : 0;
  const at = new Date(Number(now())).toISOString();

  let ok = false;
  if (typeof url === "string" && url.trim() !== "") {
    try {
      ok = (await probe(url, { timeoutMs })) === true;
    } catch {
      ok = false;
    }
  }

  const failures = ok ? 0 : failuresBefore + 1;
  const record = {
    version: 1,
    failures,
    lastOkAt: ok
      ? at
      : typeof previous.lastOkAt === "string"
        ? previous.lastOkAt
        : null,
    lastFailureAt: ok
      ? typeof previous.lastFailureAt === "string"
        ? previous.lastFailureAt
        : null
      : at,
    unresponsive: failures >= BOARD_UNRESPONSIVE_AFTER,
  };

  try {
    save(record);
  } catch {
    /* the count is best-effort; a read-only state directory must not fail the ping */
  }

  if (!ok && failures === BOARD_UNRESPONSIVE_AFTER && typeof log === "function") {
    try {
      log(
        `ping: board /health failed ${failures} times in a row at ${url ?? "(no url)"} — ` +
          `the board is unresponsive (last ok ${record.lastOkAt ?? "never"})`,
        {
          event: "board_unresponsive",
          level: "error",
          failures,
          url,
          last_ok_at: record.lastOkAt,
        },
      );
    } catch {
      /* see above: logging must not fail the caller */
    }
  }

  return { ok, ...record };
}

/**
 * Inspect live resident worker sessions from `sessions.state.json` without
 * conflating process liveness with heartbeat freshness (TP-0854 A5).
 *
 * A worker whose OS process is alive is ALWAYS counted in `live`, even when
 * its heartbeat has exceeded `heartbeatFreshMs`; heartbeat staleness is
 * reported separately in `stale_heartbeat` / `stale_workers`.
 *
 * @param {object|null|undefined} sessionState
 * @param {{
 *   isAlive?: (pid: number) => boolean,
 *   startToken?: (pid: number) => string|null,
 *   now?: () => number,
 *   heartbeatFreshMs?: number,
 *   boardHeartbeats?: Map<string, {heartbeatAt: string|null, startedAt?: string|null}>|null,
 *   seenPids?: Set<number>,
 * }} [options]
 * @returns {{
 *   live: number,
 *   workers: Array<{key: string, card: string|null, pid: number, heartbeat_at: string|null, age_ms: number|null, stale: boolean}>,
 *   stale_heartbeat: number,
 *   stale_workers: Array<{key: string, card: string|null, pid: number, heartbeat_at: string|null, age_ms: number, threshold_ms: number, reason: string}>,
 *   threshold_ms: number,
 * }}
 */
export function inspectLiveWorkers(sessionState, options = {}) {
  const isAlive = typeof options.isAlive === "function" ? options.isAlive : isProcessAlive;
  const hasCustomIsAlive = isAlive !== isProcessAlive;
  const hasCustomStartToken = typeof options.startToken === "function";
  const nowMs = Number(typeof options.now === "function" ? options.now() : Date.now());
  const heartbeatFreshMs =
    Number.isFinite(Number(options.heartbeatFreshMs)) && Number(options.heartbeatFreshMs) > 0
      ? Number(options.heartbeatFreshMs)
      : HEARTBEAT_FRESH_MS;
  const boardHeartbeats = options.boardHeartbeats instanceof Map ? options.boardHeartbeats : null;
  const countedPids = new Set(options.seenPids ?? []);

  const projects =
    sessionState && typeof sessionState === "object" && sessionState.projects && typeof sessionState.projects === "object"
      ? sessionState.projects
      : {};

  const workers = [];
  const staleWorkers = [];

  for (const [key, record] of Object.entries(projects)) {
    if (!record || typeof record !== "object") continue;
    if (record.closedAt != null || record.leaked === true) continue;
    const pid = Number(record.pid);
    if (!Number.isInteger(pid) || pid <= 1) continue;
    if (countedPids.has(pid)) continue;

    const pidStart =
      typeof record.pidStart === "string" && record.pidStart !== "" ? record.pidStart : null;
    const alive =
      !hasCustomIsAlive || hasCustomStartToken
        ? pidMatches(pid, pidStart, {
            isAlive,
            startToken: hasCustomStartToken ? options.startToken : undefined,
          })
        : isAlive(pid) === true;
    if (!alive) continue;

    countedPids.add(pid);

    const card = typeof record.card === "string" && record.card.trim() !== "" ? record.card.trim() : null;
    const isIdle =
      typeof record.status === "string" &&
      record.status !== "" &&
      record.status !== SESSION_STATUS.RUNNING;
    const boardEntry = card !== null && boardHeartbeats !== null ? boardHeartbeats.get(card) ?? null : null;
    // Deliberately exclude `record.lastHeartbeatAt`: the pool manager overwrites
    // it every 15s (`POOL_HEARTBEAT_MS`) regardless of worker heartbeat or
    // activity (same rule as `orphan-recovery.mjs`). Read actual card
    // heartbeat (`lastCardHeartbeatAt`) or worker activity instead, and never
    // flag `idle` sessions that have no active turn.
    const heartbeatAt =
      boardEntry !== null
        ? boardEntry.heartbeatAt ?? null
        : (record.lastCardHeartbeatAt ??
            record.cardHeartbeatAt ??
            record.lastActivityAt ??
            record.lastUsedAt ??
            null);
    const startedAt = boardEntry?.startedAt ?? record.startedAt ?? null;

    let ageMs = null;
    let stale = false;
    let staleReason = null;

    if (!isIdle) {
      if (typeof heartbeatAt === "string" && heartbeatAt.trim() !== "") {
        const parsed = Date.parse(heartbeatAt);
        if (Number.isFinite(parsed)) {
          ageMs = Math.max(0, nowMs - parsed);
          if (ageMs > heartbeatFreshMs) {
            stale = true;
            staleReason = "heartbeat_stale";
          }
        }
      } else if (typeof startedAt === "string" && startedAt.trim() !== "") {
        const parsedStart = Date.parse(startedAt);
        if (Number.isFinite(parsedStart)) {
          const startAge = Math.max(0, nowMs - parsedStart);
          if (startAge > heartbeatFreshMs) {
            ageMs = startAge;
            stale = true;
            staleReason = "heartbeat_missing";
          }
        }
      }
    }

    workers.push({
      key,
      card,
      pid,
      heartbeat_at: typeof heartbeatAt === "string" ? heartbeatAt : null,
      age_ms: ageMs,
      stale,
    });
    if (stale) {
      staleWorkers.push({
        key,
        card,
        pid,
        heartbeat_at: typeof heartbeatAt === "string" ? heartbeatAt : null,
        age_ms: ageMs,
        threshold_ms: heartbeatFreshMs,
        reason: staleReason,
      });
    }
  }

  return {
    live: workers.length,
    workers,
    stale_heartbeat: staleWorkers.length,
    stale_workers: staleWorkers,
    threshold_ms: heartbeatFreshMs,
  };
}

/**
 * One ping pass: drop registry entries whose worker pid is gone, and report
 * live resident worker sessions from `sessions.state.json` alongside a
 * separate `stale_heartbeat` metric (TP-0854 A5).
 *
 * Ping reads and writes local state files only — no board read, no claim, no LLM.
 *
 * @param {{
 *   registry?: object,
 *   sessionState?: object|null,
 *   isAlive?: (pid: number) => boolean,
 *   startToken?: (pid: number) => string|null,
 *   now?: () => number,
 *   heartbeatFreshMs?: number,
 *   save?: (registry: object) => void,
 *   dryRun?: boolean,
 *   log?: (line: string, meta?: object) => void,
 * }} [input]
 * @returns {{pruned: number, live: number, stale_heartbeat: number, stale_workers: object[], saved: boolean}}
 */
export function runPingTick(input = {}) {
  const {
    registry = { version: 1, running: {} },
    sessionState = null,
    isAlive = isProcessAlive,
    startToken,
    now = Date.now,
    heartbeatFreshMs = HEARTBEAT_FRESH_MS,
    save = () => {},
    dryRun = false,
    log = () => {},
  } = input;
  const before = registry?.running && typeof registry.running === "object" ? registry.running : {};
  const next = pruneRegistry({ version: registry?.version ?? 1, ...registry, running: before }, isAlive);
  const pruned = Object.keys(before).filter((identifier) => !(identifier in next.running));
  const legacyPids = new Set(
    Object.values(next.running)
      .map((entry) => Number(entry?.pid))
      .filter((pid) => Number.isInteger(pid) && pid > 1),
  );
  const sessionCheck = inspectLiveWorkers(sessionState, {
    isAlive,
    startToken,
    now,
    heartbeatFreshMs,
    seenPids: legacyPids,
  });
  const live = Object.keys(next.running).length + sessionCheck.live;
  const staleHeartbeat = sessionCheck.stale_heartbeat;
  const staleSuffix = staleHeartbeat > 0 ? ` (stale_heartbeat=${staleHeartbeat})` : "";
  const logMeta = {
    live,
    pruned: pruned.length,
    stale_heartbeat: staleHeartbeat,
  };

  if (dryRun) {
    for (const identifier of pruned) {
      log(`ping: would prune ${identifier} (pid ${before[identifier]?.pid} not alive)`);
    }
    log(`ping: would keep ${live} of ${Object.keys(before).length} entry(s)${staleSuffix}`, logMeta);
    return {
      pruned: pruned.length,
      live,
      stale_heartbeat: staleHeartbeat,
      stale_workers: sessionCheck.stale_workers,
      saved: false,
    };
  }
  if (pruned.length === 0) {
    log(`ping: ${live} live, no write${staleSuffix}`, logMeta);
    return {
      pruned: 0,
      live,
      stale_heartbeat: staleHeartbeat,
      stale_workers: sessionCheck.stale_workers,
      saved: false,
    };
  }
  save(next);
  for (const identifier of pruned) {
    log(`ping: pruned ${identifier} (pid ${before[identifier]?.pid} not alive)`);
  }
  log(`ping: ${live} live, ${pruned.length} pruned${staleSuffix}`, logMeta);
  return {
    pruned: pruned.length,
    live,
    stale_heartbeat: staleHeartbeat,
    stale_workers: sessionCheck.stale_workers,
    saved: true,
  };
}

// ---------------------------------------------------------------------------
// The tick's lock
// ---------------------------------------------------------------------------

/** The continue lock's contents, or `null` when absent/unreadable. */
export function loadContinueLock(path) {
  try {
    const parsed = JSON.parse(readFileSync(path, "utf8"));
    if (parsed && typeof parsed === "object") return parsed;
  } catch {
    // Missing, empty or half-written — treated as "not yet readable".
  }
  return null;
}

function lockAgeMs(path, now) {
  try {
    return Math.max(0, now() - statSync(path).mtimeMs);
  } catch {
    return null;
  }
}

/**
 * Take the continue lock atomically (`wx`, so two units cannot both start a
 * turn). The caller later rewrites it with the child's pid. A lock is
 * reclaimable when its pid is gone, when it outlived `maxAgeMs`, or when it is
 * an unreadable file older than a minute.
 *
 * @param {string} path
 * @param {{isAlive?: (pid:number)=>boolean, now?: ()=>number, maxAgeMs?: number}} [options]
 * @returns {{acquired: boolean, holder: object|null, reason?: string}}
 */
/** The owners this process holds, so a rewritten pid is still released by us. */
const continueLockTokens = new Map();

export function acquireContinueLock(path, options = {}) {
  const isAlive = options.isAlive ?? isProcessAlive;
  const now = options.now ?? Date.now;
  const maxAgeMs = Number.isFinite(options.maxAgeMs) && options.maxAgeMs > 0 ? options.maxAgeMs : 0;

  const claim = () => {
    mkdirSync(dirname(path), { recursive: true });
    const fd = openSync(path, "wx");
    const holder = {
      version: 1,
      pid: process.pid,
      pidStart: processStartToken(process.pid),
      token: randomUUID(),
      startedAt: new Date(now()).toISOString(),
    };
    writeFileSync(fd, `${JSON.stringify(holder, null, 2)}\n`);
    closeSync(fd);
    return holder;
  };

  const take = () => {
    const holder = claim();
    continueLockTokens.set(path, holder.token);
    return holder;
  };

  try {
    return { acquired: true, holder: take() };
  } catch (err) {
    if (err?.code !== "EEXIST") throw err;
  }

  const existing = loadContinueLock(path);
  if (existing === null) {
    const age = lockAgeMs(path, now);
    if (age !== null && age < 60_000) return { acquired: false, holder: null, reason: "starting" };
    try {
      unlinkSync(path);
      return { acquired: true, holder: take() };
    } catch {
      return { acquired: false, holder: null, reason: "raced" };
    }
  }

  const started = Date.parse(String(existing.startedAt ?? ""));
  const elapsed = Number.isFinite(started) ? now() - started : null;
  const alive = pidMatches(existing.pid, existing.pidStart, { isAlive });
  const tooOld = maxAgeMs > 0 && (elapsed === null || elapsed >= maxAgeMs);
  if (alive && !tooOld) return { acquired: false, holder: existing, reason: "running" };

  try {
    unlinkSync(path);
    return { acquired: true, holder: take() };
  } catch {
    return { acquired: false, holder: existing, reason: "raced" };
  }
}

/** Rewrite the lock with the running turn's pid, atomically. */
export function recordContinuePid(path, pid, startedAt, token = null) {
  mkdirSync(dirname(path), { recursive: true });
  const tmp = `${path}.${process.pid}.tmp`;
  const existing = loadContinueLock(path);
  const holder = { version: 1, pid, pidStart: processStartToken(pid), startedAt };
  // The owner token survives the pid rewrite, so the acquiring process can
  // still prove it is the holder when it releases.
  const owner = token ?? existing?.token ?? null;
  if (owner !== null) holder.token = owner;
  writeFileSync(tmp, `${JSON.stringify(holder, null, 2)}\n`);
  renameSyncWithRetry(tmp, path);
}

/**
 * Drop the lock after a failed spawn or a finished tick.
 *
 * Release is owner-checked: a slow ex-holder whose lock was reclaimed by the
 * next tick must not delete the new holder's file. Without a token the pid is
 * the ownership proof (the common case); a rewritten child pid is released by
 * passing it explicitly.
 *
 * @param {string} path
 * @param {{token?: string, pid?: number}} [options]
 * @returns {{released: boolean, holder?: object|null, foreign?: boolean}}
 */
export function releaseContinueLock(path, options = {}) {
  const holder = loadContinueLock(path);
  // An explicit token wins; otherwise the token this process acquired (which
  // survives `recordContinuePid`'s pid rewrite) is the proof.
  const token =
    typeof options.token === "string"
      ? options.token
      : continueLockTokens.get(path) ?? null;
  if (holder !== null) {
    const heldPid = Number(holder.pid);
    const owned =
      token !== null
        ? holder.token === token
        : heldPid === process.pid ||
          (Number.isInteger(options.pid) && heldPid === Number(options.pid));
    if (!owned) {
      continueLockTokens.delete(path);
      return { released: false, holder, foreign: true };
    }
  }
  continueLockTokens.delete(path);
  try {
    unlinkSync(path);
    return { released: true, holder };
  } catch {
    // Already gone is success.
    return { released: true, holder };
  }
}
