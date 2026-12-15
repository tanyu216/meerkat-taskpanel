#!/usr/bin/env node
/**
 * The `taskd` executable — what the CLI spawns when no board is running.
 *
 * It is a thin wrapper over `createTaskd` that adds the five things only a real
 * daemon needs:
 *
 *   1. **the write lock** (R1), taken *before* the database is opened: one owner
 *      per data directory, so a second daemon is refused instead of becoming a
 *      second writer (`storage/writer-lock.mjs`);
 *   2. **the runtime pointer**, written *after* `listen` and with the port the
 *      OS actually assigned. Writing it at startup is the classic bug: with
 *      `TASKD_PORT=0` the pointer would say `:0` and nothing could ever find the
 *      board;
 *   3. **signal handling**, so `SIGTERM` closes the connection and removes the
 *      pointer rather than leaving a stale one behind for the next `taskctl` —
 *      and removes it *only while it still names this process **and this data
 *      directory*** (R1), so an exiting instance can never unplug a live one;
 *   4. **the address on stdout**, so a human who started it by hand can see
 *      where it went;
 *   5. **the process-level crash boundary** (`foundation/crash-guard.mjs`), so
 *      an escaped exception or rejection is one `process_crash` record plus the
 *      same bounded cleanup (close, release the lock, remove this board's
 *      pointer) and exit 1 — never a silent death with both files left behind.
 *
 * Started like any other module: `node src/server/main.mjs`.
 */

import { acquireWriterLock, removeRuntimePointer, resolveDataDir, writeRuntimePointer } from "../core/index.mjs";
import {
  DEFAULT_HOST,
  DEFAULT_PORT,
  HOST_ENV,
  LOG_KEEP_DEFAULT,
  LOG_KEEP_ENV,
  LOG_MAX_BYTES_DEFAULT,
  LOG_MAX_BYTES_ENV,
  PORT_ENV,
  RUNTIME_POINTER_ENV,
  VERSION,
  WRITER_LOCK_FILENAME,
} from "../foundation/constants.mjs";
import { readJsonFile } from "../foundation/daemon-state.mjs";
import { loadEnvFile } from "../foundation/env-config.mjs";
import {
  requestGracefulShutdown,
  watchShutdownControl,
} from "../foundation/shutdown-control.mjs";
import {
  createFileSink,
  createLogger,
  envPositiveInt,
  levelFromEnv,
  stderrSink,
} from "../foundation/log.mjs";
import { logFilePath, repoRoot } from "../foundation/runtime-locator.mjs";
import {
  installEntryCrashGuard,
  registerFatalHook,
  registerLongLivedEntry,
} from "../foundation/crash-guard.mjs";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { createTaskd } from "./index.mjs";
import { isEntryPoint } from "../foundation/entry-guard.mjs";

const SELF_ENTRY_PATH = fileURLToPath(import.meta.url);

/** Default poll interval for the daemon's own orphan guard (5 seconds). */
export const ORPHAN_GUARD_POLL_MS = 5_000;

/** Consecutive misses required before shutting down (guards against atomic replace blips). */
export const ORPHAN_GUARD_CONSECUTIVE_MISSES = 2;

/**
 * Watch for signs that this `taskd` process has been orphaned — its data
 * directory, write lock, or entry script disappeared (e.g. a deleted worktree,
 * scratch tree, or temp test directory), or another process took over the lock.
 *
 * Requires `consecutiveMisses` checks in a row before firing `onOrphan(reason)`
 * so a single transient rename/replace never triggers a spurious shutdown.
 *
 * @param {{
 *   dataDir: string,
 *   lockPath: string,
 *   entryPath?: string|null,
 *   pid?: number,
 *   pollMs?: number,
 *   consecutiveMisses?: number,
 *   exists?: (path: string) => boolean,
 *   readJson?: (path: string) => object|null,
 *   onOrphan: (reason: string) => void,
 * }} options
 * @returns {{check: () => string|null, stop: () => void}}
 */
export function watchOrphanGuard(options) {
  const {
    dataDir,
    lockPath,
    entryPath = SELF_ENTRY_PATH,
    pid = process.pid,
    pollMs = ORPHAN_GUARD_POLL_MS,
    consecutiveMisses = ORPHAN_GUARD_CONSECUTIVE_MISSES,
    exists = existsSync,
    readJson = readJsonFile,
    onOrphan,
  } = options;

  const threshold = Math.max(1, Number(consecutiveMisses) || ORPHAN_GUARD_CONSECUTIVE_MISSES);
  let stopped = false;
  let triggered = false;
  let misses = 0;
  let timer = null;

  const probe = () => {
    if (!exists(dataDir)) return "data_dir_missing";
    if (!exists(lockPath)) return "lock_missing";
    const lock = readJson(lockPath);
    if (lock !== null && Number.isInteger(lock.pid) && lock.pid !== pid) {
      return "lock_reassigned";
    }
    if (typeof entryPath === "string" && entryPath !== "" && !exists(entryPath)) {
      return "entry_missing";
    }
    return null;
  };

  const stop = () => {
    if (stopped) return;
    stopped = true;
    if (timer !== null) {
      clearInterval(timer);
      timer = null;
    }
  };

  const check = () => {
    if (stopped || triggered) return null;
    const reason = probe();
    if (reason === null) {
      misses = 0;
      return null;
    }
    misses += 1;
    if (misses >= threshold) {
      triggered = true;
      stop();
      onOrphan(reason);
      return reason;
    }
    return null;
  };

  if (Number.isFinite(pollMs) && pollMs > 0) {
    timer = setInterval(check, Math.max(10, pollMs));
    if (typeof timer.unref === "function") timer.unref();
  }

  return { check, stop };
}

/**
 * Parse optional CLI flags passed directly to `src/server/main.mjs` (used by
 * Windows Task Scheduler XML `<Arguments>`, which has no native per-task
 * `<EnvironmentVariables>` block).
 *
 * @param {string[]} argv
 * @returns {{dataDir?: string, runtimePointer?: string, envFile?: string}}
 */
export function parseServerArgs(argv = []) {
  const out = {};
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--data-dir" && argv[i + 1]) {
      out.dataDir = argv[++i];
    } else if (arg === "--runtime-pointer" && argv[i + 1]) {
      out.runtimePointer = argv[++i];
    } else if (arg === "--env-file" && argv[i + 1]) {
      out.envFile = argv[++i];
    }
  }
  return out;
}

/**
 * Stop a running `taskd` daemon gracefully across POSIX (`SIGTERM`) and
 * Windows (`<dataDir>/taskd.shutdown` control file), escalating to force-kill
 * only after `timeoutMs` expires.
 *
 * @param {{
 *   dataDir: string,
 *   pid?: number|null,
 *   pidStart?: string|null,
 *   timeoutMs?: number,
 *   killTimeoutMs?: number,
 *   platform?: string,
 *   isAlive?: (pid: number) => boolean,
 *   kill?: (pid: number, signal?: string) => void,
 *   sleep?: (ms: number) => Promise<void>,
 *   now?: () => number,
 * }} options
 */
export async function stopTaskd(options) {
  const { dataDir } = options;
  const lock = readJsonFile(join(dataDir, WRITER_LOCK_FILENAME));
  const pid = Number.isInteger(options.pid) ? options.pid : (Number.isInteger(lock?.pid) ? lock.pid : null);
  const pidStart = options.pidStart !== undefined ? options.pidStart : (lock?.pidStart ?? null);
  if (pid === null) {
    return { ok: true, already: true, method: "already-gone" };
  }
  return requestGracefulShutdown({
    dir: dataDir,
    name: "taskd",
    pid,
    pidStart,
    reason: "taskd_shutdown",
    timeoutMs: options.timeoutMs,
    killTimeoutMs: options.killTimeoutMs,
    pollMs: options.pollMs,
    escalate: options.escalate,
    platform: options.platform,
    isAlive: options.isAlive,
    isGone: options.isGone,
    kill: options.kill,
    sleep: options.sleep,
    now: options.now,
  });
}

/**
 * The daemon's logger: stderr for the console, `<dataDir>/logs/taskd.log` for
 * the durable record, rotated by size.
 *
 * The application owns the file. The service manager and the CLI's lazy start
 * deliberately do not redirect into it any more — one writer, one history.
 *
 * The level and the rotation bound are re-derived per config reload
 * (`env-config.mjs`), so this constructor only states the start-time values.
 *
 * @param {NodeJS.ProcessEnv} env
 * @param {string} dataDir
 */
export function createDaemonLogger(env, dataDir) {
  const level = levelFromEnv(env);
  const logger = createLogger({
    level: level.level,
    sinks: [
      stderrSink,
      createFileSink({
        path: logFilePath(dataDir),
        maxBytes: envPositiveInt(env[LOG_MAX_BYTES_ENV], LOG_MAX_BYTES_DEFAULT),
        keep: envPositiveInt(env[LOG_KEEP_ENV], LOG_KEEP_DEFAULT),
      }),
    ],
    meta: { service: "taskd", version: VERSION, pid: process.pid, data_dir: dataDir },
  });
  if (!level.valid) {
    logger({ event: "log_level_invalid", value: level.raw, fallback: level.level });
  }
  return logger;
}

/**
 * `TASKD_PORT` may be 0 (ephemeral) — do not treat it as "unset".
 *
 * Digits only: `-1`, `abc` and `12.5` are typos, and `parseInt` would happily
 * turn the last one into `12` and bind a port nobody asked for. An unusable
 * value falls back to the default, which is a visible, explainable port.
 */
export function portFromEnv(env) {
  const raw = env[PORT_ENV];
  if (raw === undefined || raw === "") return undefined;
  if (!/^\d+$/.test(raw)) return undefined;
  const parsed = Number.parseInt(raw, 10);
  return parsed >= 0 && parsed <= 65535 ? parsed : undefined;
}

export async function main(env = process.env, options = {}) {
  const { register = true, exit } = options;

  // `.env` is a *server* input too: host/port/data dir/allow-list.
  // The process environment wins key by key, so an operator's override is
  // unchanged. The raw `env` is kept separately for the two readers whose
  // `source` the Access panel shows. The load is a value so the hot reload
  // (TP-0561) repeats exactly this shape — same path resolution, same
  // strictness — rather than a near-copy that could drift.
  const loadConfig = () =>
    loadEnvFile({
      env,
      root: repoRoot(),
      ...(options.envFile === undefined ? {} : { flag: options.envFile }),
    });
  const config = loadConfig();
  const effectiveEnv = config.env;

  // R1 — the write lock comes first: it must be held *before* a second
  // connection to the same board can be opened. A refusal here is a clean
  // `BOARD_ALREADY_RUNNING` (the caller prints it and exits non-zero), which is
  // what turns "two daemons fight over the pointer" into "the second one never
  // started".
  const dataDir = resolveDataDir({ dataDir: options.dataDir ?? null, env: effectiveEnv });
  // Before the lock: a stale-lock takeover is the first event worth recording,
  // and it is raised by the lock itself.
  const logger = createDaemonLogger(effectiveEnv, dataDir);
  const lock = acquireWriterLock(dataDir, { logger });

  let taskd;
  try {
    taskd = await createTaskd({
      host: effectiveEnv[HOST_ENV] ?? DEFAULT_HOST,
      port: portFromEnv(effectiveEnv) ?? DEFAULT_PORT,
      env: effectiveEnv,
      processEnv: env,
      // The resolved path even when the file does not exist yet: an Access-panel
      // save creates it (0600), which is how a board started before `install.sh`
      // seeded one still gets a writable policy file.
      envFile: config.file,
      envVars: config.vars,
      reloadEnv: loadConfig,
      logger,
      ...(options.dataDir === undefined ? {} : { dataDir: options.dataDir }),
    });
  } catch (err) {
    // Nothing is listening, so nothing may keep the lock.
    lock.release();
    throw err;
  }

  // The lock lives exactly as long as the board does. Wrapping `close` (rather
  // than adding a step to `createShutdown`) keeps the two entry points — the
  // signal handler and a library caller that closes the board itself — on one
  // path, so there is no way to close a board and leave its lock behind.
  // The crash hook is armed once the board, the lock and the pointer all exist
  // (below) and disarmed as soon as the board closes: a hook left behind would
  // try to close an already-closed board on some later, unrelated crash.
  let unregisterFatal = () => {};
  let stopShutdownWatch = () => {};
  let stopOrphanWatch = () => {};
  let unregisterSignals = () => {};
  let shuttingDown = false;
  const boardClose = taskd.close.bind(taskd);
  taskd.close = async () => {
    unregisterFatal();
    stopShutdownWatch();
    stopOrphanWatch();
    try {
      await boardClose();
    } finally {
      // Keep the idempotent signal handler armed while a graceful shutdown is
      // already in flight so a second SIGTERM cannot terminate the process
      // before close/pointer-removal/exit completes.
      if (!shuttingDown) unregisterSignals();
      lock.release();
    }
  };

  // The pointer records `pid`, and `pid` + `dataDir` together are what let the
  // daemon remove *its own* pointer on exit and nobody else's (R1). `written.path`
  // is the file it actually owns: the machine-wide one, or the data directory's
  // own when a live board with another data directory held that slot.
  //
  // It is the first thing after `listen` that can fail while the process holds
  // real resources. A throw here used to exit 1 with the port still bound, the
  // write lock still held and the board never closed; the catch closes it all
  // before the failure reaches the entry's `startup_failed` record.
  let written;
  let pointerOptions;
  try {
    written = writeRuntimePointer(
      {
        url: taskd.url,
        host: taskd.host,
        port: taskd.port,
        dataDir: taskd.board.dataDir,
        tokenFile: taskd.board.token?.file ?? null,
        pid: process.pid,
      },
      { env: effectiveEnv, pid: process.pid },
    );
    pointerOptions = { path: written.path, pid: process.pid, dataDir: taskd.board.dataDir };

    // One record per fact: the address a human needs, where the pointer went, and
    // which lock this process owns. `url` is a bare field so it stays parseable.
    logger({
      event: "startup",
      url: taskd.url,
      host: taskd.host,
      port: taskd.port,
      message: `listening on ${taskd.url}`,
    });
    logger({
      event: "runtime_pointer",
      path: written.path,
      ...(written.heldBy === undefined ? {} : { held_by: written.heldBy }),
    });
    logger({ event: "write_lock", path: lock.path });
  } catch (err) {
    // Closing is best-effort: the pointer failure is the one worth reporting.
    try {
      await taskd.close();
    } catch {
      /* the lock still releases in the close wrapper's own finally */
    }
    throw err;
  }

  const runShutdown = createShutdown({
    taskd,
    pointerOptions,
    logger,
    ...(exit === undefined ? {} : { exit }),
  });
  const shutdown = (signal, code) => {
    shuttingDown = true;
    return runShutdown(signal, code);
  };

  // The process-level boundary's last words. Re-entering `shutdown` is what
  // makes the cleanup one path: the board closes, the write lock is released by
  // the close wrapper, and only a pointer that still names this process *and*
  // this data directory is removed. A cleanup that throws is caught inside
  // `shutdown` and still exits 1; a cleanup that hangs is cut off by the
  // guard's CRASH_FATAL_TIMEOUT_MS.
  unregisterFatal = registerFatalHook(() => shutdown("process_crash", 1));

  // `createTaskd` removes its one-shot `error` listener on a successful listen,
  // which left a post-listen socket error with no listener at all — the process
  // died as an uncaught event with the pointer and lock still in place. This
  // listener is permanent: one record, then the same graceful close a signal
  // gets, with a non-zero code so a service manager restarts a daemon that
  // cannot serve.
  taskd.server.on("error", (err) => {
    logger({
      event: "server_error",
      level: "error",
      code: err?.code ?? null,
      message: err?.message ?? String(err),
    });
    void shutdown("server_error", 1);
  });

  if (register) {
    // One handler for both signals: the signal name is a label, not behaviour.
    const onSignal = (signal) => {
      void shutdown(signal);
    };
    process.on("SIGTERM", onSignal);
    process.on("SIGINT", onSignal);
    unregisterSignals = () => {
      process.off("SIGTERM", onSignal);
      process.off("SIGINT", onSignal);
    };
    // Cross-platform graceful shutdown channel: on Windows, SIGTERM calls
    // TerminateProcess immediately; watching `<dataDir>/taskd.shutdown` lets
    // local tools request a clean SQLite checkpoint + pointer/lock cleanup.
    const control = watchShutdownControl({
      dir: dataDir,
      name: "taskd",
      pid: process.pid,
      ...(options.shutdownPollMs === undefined ? {} : { pollMs: options.shutdownPollMs }),
      onShutdown: (reason) => {
        void shutdown(reason);
      },
    });
    stopShutdownWatch = control.stop;

    // Self-terminate if our data directory, lock, or entry script disappears
    // (e.g. a deleted worktree, scratch tree, or temp test directory).
    if (options.orphanPollMs !== 0) {
      const orphan = watchOrphanGuard({
        dataDir,
        lockPath: lock.path,
        ...(options.orphanEntryPath === undefined ? {} : { entryPath: options.orphanEntryPath }),
        ...(options.orphanPollMs === undefined ? {} : { pollMs: options.orphanPollMs }),
        ...(options.orphanMisses === undefined ? {} : { consecutiveMisses: options.orphanMisses }),
        onOrphan: (reason) => {
          logger({
            event: "orphan_shutdown",
            level: "warn",
            reason,
            data_dir: dataDir,
            message: `taskd orphaned (${reason}) — shutting down`,
          });
          void shutdown(`orphan:${reason}`, 0);
        },
      });
      stopOrphanWatch = orphan.stop;
    }
  }

  return taskd;
}

/**
 * The shutdown handler, as a value.
 *
 * Extracted from `main` for one reason: "SIGTERM closes the connection *and*
 * removes the pointer" is the promise the CLI's autostart depends on, and a
 * promise reachable only by signalling a live process is a promise nobody tests.
 * The injected `exit`/`write` make it a plain function.
 *
 * Two rules the abort path depends on:
 *
 *   * the exit code is derived from the close — 0 when the board closed, 1 when
 *     it threw; a caller may pass its own code for a fatal reason (a post-listen
 *     server error), but a failed close always wins with 1;
 *   * it **never rejects**. The signal handler calls it as `void shutdown(…)`;
 *     when this function threw, that turned a failed close into an unhandled
 *     rejection on top of the failure. Every path now ends in exactly one
 *     `exit`.
 *
 * `pointerOptions` carries the daemon's `pid`, its `dataDir` and — via `path` —
 * the file it wrote (R1), so the removal is ownership-checked on all three: this
 * process removes the pointer while it still names this process *and this
 * board*, and leaves a stranger's pointer alone.
 *
 * @param {{taskd: {close: Function}, pointerOptions: object, exit?: Function, logger?: Function}} input
 * @returns {(signal: string, code?: number) => Promise<void>}
 */
export function createShutdown(input) {
  const {
    taskd,
    pointerOptions,
    exit = (code) => process.exit(code),
    // A caller that supplied no logger (a library close) gets silence rather
    // than an unexpected stderr line.
    logger = () => {},
  } = input;
  let inFlight = null;
  let exited = false;
  let failure = null;

  const fail = (err) => {
    if (failure !== null) return;
    failure = err;
    logger({
      event: "shutdown_failed",
      level: "error",
      code: err?.code ?? null,
      message: err?.message ?? String(err),
    });
  };

  return function shutdown(signal, code = 0) {
    // One close, however many reasons arrive — a second signal while the first
    // is still closing (closed twice, the pointer would be removed after a
    // fresh board had rewritten it), and the crash hook, which is awaited
    // inside its own timebox and must wait for the close already in flight
    // rather than race a second one.
    if (inFlight !== null) return inFlight;
    inFlight = (async () => {
      const started = Date.now();
      logger({ event: "shutdown_signal", signal, message: `${signal} — closing` });
      try {
        await taskd.close();
      } catch (err) {
        fail(err);
      }
      try {
        removeRuntimePointer(pointerOptions);
      } catch (err) {
        // A pointer that cannot be removed is a fossil for the next start, not a
        // reason to skip the exit.
        fail(err);
      }
      logger({ event: "shutdown_complete", duration_ms: Date.now() - started });
      if (exited) return;
      exited = true;
      exit(failure === null ? code : 1);
    })();
    return inFlight;
  };
}

// Only run when executed directly — importing this module (tests, tooling) must
// not bind a port.
if (isEntryPoint(import.meta.url)) {
  // The tree's single process-level boundary, installed by the entry itself.
  // An escaped `uncaughtException`/`unhandledRejection` is one `process_crash`
  // record at `error`, then `main`'s fatal hook (armed once the board, lock and
  // pointer exist) closes the board, releases the lock and removes this board's
  // pointer inside CRASH_FATAL_TIMEOUT_MS, then the process exits 1 so a
  // supervisor restarts it. `main()` never installs it: an in-process caller
  // (tests, tooling) keeps its own process.
  installEntryCrashGuard("taskd");
  // taskd is a long-lived entry; the marker is what a boundary dispatcher that
  // installs the guard for it (the CLI's) reads to keep the guard's EPIPE
  // swallow instead of turning a closed reader into a one-shot exit 0.
  registerLongLivedEntry();
  const cliArgs = parseServerArgs(process.argv.slice(2));
  const entryEnv =
    cliArgs.runtimePointer !== undefined
      ? { ...process.env, [RUNTIME_POINTER_ENV]: cliArgs.runtimePointer }
      : process.env;
  main(entryEnv, {
    ...(cliArgs.dataDir === undefined ? {} : { dataDir: cliArgs.dataDir }),
    ...(cliArgs.envFile === undefined ? {} : { envFile: cliArgs.envFile }),
  }).catch((err) => {
    // The daemon never came up, so this record is the only evidence. It gets the
    // same sinks as a running daemon when the data directory can be resolved;
    // otherwise stderr is still there. The stack is included here deliberately:
    // a startup crash is the one case where debug output is not optional.
    const failure = err instanceof Error
      ? {
          name: err.name,
          ...(typeof err.code === "string" ? { code: err.code } : {}),
          message: err.message,
          stack: err.stack,
        }
      : String(err);
    let logger;
    try {
      logger = createDaemonLogger(process.env, resolveDataDir({ env: process.env }));
    } catch {
      logger = createLogger({ level: levelFromEnv(process.env).level });
    }
    logger({ event: "startup_failed", level: "error", error: failure });
    process.exit(1);
  });
}
