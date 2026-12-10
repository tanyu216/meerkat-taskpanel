/**
 * The one process-level crash boundary.
 *
 * A long-lived entry (the supervisor, the resident pool, the daemon, a
 * subscriber) has no caller to hand an escaped failure to. Without this module
 * an `uncaughtException` or an `unhandledRejection` is a silent death: the
 * process ends, nothing is recorded, and no lock, child or buffer is released.
 * Since P0 the epic (TP-0025) pins those shapes in
 * `test/orchestrator/resilience.test.mjs`; this is the S1 fix.
 *
 * The rule is **loud, bounded and clean — not swallowed**:
 *
 *   * exactly one `process_crash` record, at `error`, carrying the reason and
 *     the error;
 *   * `onFatal()` gets a chance to release locks, close children and flush;
 *   * the whole exit is bounded at {@link CRASH_FATAL_TIMEOUT_MS}, because a
 *     cleanup that hangs must not keep a dead process alive;
 *   * the exit code is 1, so a service manager restarts the process.
 *
 * A write to a closed pipe is the one failure that is not a crash: `| head`
 * closes the reader on purpose, and the next `process.stdout.write` would
 * otherwise end a working entry. `EPIPE` (and `ENOTCONN` on macOS/libuv
 * socketpair pipes) is swallowed; **any other** stream error is re-thrown,
 * exactly as it would be without a listener.
 *
 * A long-lived entry says so through {@link registerLongLivedEntry}, because the
 * CLI installs this one boundary for every command it dispatches and its own
 * one-shot stream rule (stop quietly, exit 0) must not end a process that has no
 * caller to restart it.
 *
 * `beforeExit` is deliberately not used: it never fires on an uncaught
 * exception and it is not an exit path.
 *
 * The module is installed only by a process entry point — the five
 * `src/orchestrator/*.mjs` tails, the CLI's dispatcher and `taskd`
 * (`src/server/main.mjs`); importing it changes nothing.
 */

import { createLogger } from "./log.mjs";

/** How long `onFatal` gets before the process exits anyway. */
export const CRASH_FATAL_TIMEOUT_MS = 1500;

/** Installations already live, so a second call cannot double-report. */
const installed = new WeakSet();

/**
 * Entry-specific cleanup hooks, run inside the crash timebox.
 *
 * A long-lived entry is not always the process entry: `taskctl pool`
 * starts through the CLI's dispatcher, so the CLI installs the one crash
 * boundary. The entry still needs its own last words (the boot ledger's failure
 * record and its restart delay), so it registers here instead of installing a
 * second boundary.
 */
const fatalHooks = new Set();

/**
 * @param {() => unknown} hook run inside the crash timebox; a returned promise
 *   is awaited, so an entry's asynchronous cleanup (a board close) still gets
 *   the window before the exit
 * @returns {() => void} the unregister
 */
export function registerFatalHook(hook) {
  if (typeof hook !== "function") return () => {};
  fatalHooks.add(hook);
  return () => fatalHooks.delete(hook);
}

/**
 * Pipe-closed write error codes: the reader asked for no more, so there is no
 * failure. POSIX raises `EPIPE`; on macOS/libuv a child stdio pipe backed by a
 * Unix domain socketpair can also surface `ENOTCONN` when the reader closes
 * while a write is in flight.
 */
const CLOSED_PIPE_CODES = new Set(["EPIPE", "ENOTCONN"]);

/**
 * Whether a stream write error means the downstream reader closed the pipe
 * early (`EPIPE`, or `ENOTCONN` on macOS/libuv socketpair pipes).
 *
 * @param {unknown} error
 * @returns {boolean}
 */
export function isClosedPipeError(error) {
  return typeof error?.code === "string" && CLOSED_PIPE_CODES.has(error.code);
}

/** Live registrations marking this process as a long-lived entry. */
let longLivedEntries = 0;

/**
 * Declare that this process is a long-lived entry — the supervisor, the resident
 * pool, the daemon, a subscriber.
 *
 * The entry knows its own lifetime; the CLI does not before it parses the
 * command, and it installs one stream-error rule for every command. A one-shot
 * command's closed reader is a silent exit 0 (`… | head`), while a long-lived
 * process must keep the guard's swallow: there is no caller to restart it.
 *
 * @returns {() => void} the unregister (idempotent); a long-lived entry normally
 *   keeps the marker for the life of the process, so only a resolved run or a
 *   test needs it
 */
export function registerLongLivedEntry() {
  longLivedEntries += 1;
  let registered = true;
  return () => {
    if (!registered) return;
    registered = false;
    longLivedEntries -= 1;
  };
}

/** Whether a live registration marks this process as a long-lived entry. */
export function isLongLivedEntry() {
  return longLivedEntries > 0;
}

/**
 * Install the crash boundary on a process-like emitter.
 *
 * @param {{
 *   name?: string,                       // entry name carried in the record
 *   log?: (record: object) => void,      // a `createLogger` value satisfies it
 *   onFatal?: () => unknown,             // release locks / close children / flush
 *   exit?: (code: number) => void,       // default `process.exit`
 *   timeoutMs?: number,                  // default {@link CRASH_FATAL_TIMEOUT_MS}
 *   target?: NodeJS.EventEmitter,        // the process object; injectable for tests
 *   streams?: NodeJS.EventEmitter[],     // streams whose closed-pipe errors are swallowed
 * }} [options]
 * @returns {{uninstall: () => void}}
 */
export function installCrashGuard(options = {}) {
  const {
    name = "process",
    log = () => {},
    onFatal = null,
    exit = (code) => process.exit(code),
    timeoutMs = CRASH_FATAL_TIMEOUT_MS,
    target = process,
    streams = [process.stdout, process.stderr],
  } = options;

  if (installed.has(target)) return { uninstall: () => {} };
  installed.add(target);

  // One incident, one record, one exit — however many failure events arrive.
  let crashed = false;
  let exited = false;

  const finish = () => {
    if (exited) return;
    exited = true;
    exit(1);
  };

  const crash = (reason, error) => {
    if (crashed) return;
    crashed = true;
    try {
      log({
        event: "process_crash",
        level: "error",
        entry: name,
        pid: target.pid ?? null,
        reason,
        error,
      });
    } catch {
      /* The crash is the fact to report; a broken sink must not replace it. */
    }

    // The bound is the contract. It stays ref'd on purpose: an `onFatal` that
    // never settles (or resolves the process's last handle) must still be cut
    // off, so this timer is what keeps the exit guaranteed.
    const timer = setTimeout(finish, Math.max(0, timeoutMs));
    if (typeof onFatal !== "function") {
      clearTimeout(timer);
      finish();
      return;
    }
    const done = () => {
      clearTimeout(timer);
      finish();
    };
    // A rejection or a throw from cleanup is already the crash being reported;
    // it must not escape a second time.
    Promise.resolve()
      .then(onFatal)
      .catch(() => {})
      .finally(done);
  };

  const onUncaught = (error, origin) =>
    crash(origin === "unhandledRejection" ? "unhandledRejection" : "uncaughtException", error);
  const onRejection = (reason) => crash("unhandledRejection", reason);

  /**
   * A closed reader is not a failure; anything else is. Re-throwing turns it
   * into an uncaught exception, which is exactly the behaviour without the
   * listener — and then the crash boundary above owns it.
   */
  const onStreamError = (error) => {
    if (isClosedPipeError(error)) return;
    throw error;
  };

  target.on("uncaughtException", onUncaught);
  target.on("unhandledRejection", onRejection);
  for (const stream of streams) {
    if (stream !== null && stream !== undefined && typeof stream.on === "function") {
      stream.on("error", onStreamError);
    }
  }

  return {
    uninstall() {
      target.removeListener("uncaughtException", onUncaught);
      target.removeListener("unhandledRejection", onRejection);
      for (const stream of streams) {
        if (stream !== null && stream !== undefined && typeof stream.removeListener === "function") {
          stream.removeListener("error", onStreamError);
        }
      }
      installed.delete(target);
    },
  };
}

/**
 * Install the boundary on this process with the tree's one logger.
 *
 * Every terminal entry — the five loop tails, the CLI dispatcher and `taskd` —
 * wants the same record in the same place (stderr, where the service manager
 * looks), so the destination is named once here rather than seven times; an
 * entry that needs a file sink can call {@link installCrashGuard} directly.
 *
 * @param {string} name the entry name carried in the `process_crash` record
 * @returns {{uninstall: () => void}}
 */
export function installEntryCrashGuard(name) {
  // `debug` is the construction threshold, not the record's severity: it turns
  // on the logger's stack rendering, and the one record this logger ever writes
  // is an explicit `error` anyway. A crash is the case where the stack is not
  // optional (the same rule `taskd`'s `startup_failed` follows).
  const log = createLogger({ component: name, level: "debug" });
  return installCrashGuard({
    name,
    log,
    onFatal: async () => {
      try {
        for (const hook of [...fatalHooks]) {
          // One broken cleanup must not rob the others of their last words.
          // Awaited: a long-lived entry's cleanup (a board close) is async, and
          // the guard's timer — not the cleanup — is what bounds the exit. A
          // synchronous hook still runs to completion before the next turn.
          try {
            await hook();
          } catch {
            /* the crash is already the fact being reported */
          }
        }
      } finally {
        log.close();
      }
    },
  });
}
