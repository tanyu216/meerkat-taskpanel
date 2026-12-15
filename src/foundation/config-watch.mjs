/**
 * The config hot reload (TP-0561 / TP-0819) — shared stat-polling watcher used
 * by both `taskd` (tracking the install-root `.env` and served token file) and
 * the long-lived supervisor processes (`pool`, `subscribe`, `run` daemon —
 * tracking `.env.<actor-kind>` and the shared `.env`).
 *
 * **The contract, in one line:** a reload lands exactly the state a restart
 * would produce, within one poll interval — except process-location keys
 * (`TASKD_HOST`, `TASKD_PORT`, `TASKD_DATA_DIR`, `TASKD_DB` for `taskd`;
 * `MEERKAT_TASKPANEL_STATE_DIR`, `MEERKAT_TASKPANEL_REPO` for the supervisor),
 * which a running process cannot re-point and which stay restart-required, and
 * except a *vanishing* file, which is not an instruction (see below).
 *
 * **Mechanism: stat polling.** The alternative, `fs.watch`, loses the writers
 * that matter most: the Access panel and `install.sh` both save with a temp
 * file renamed over the target, which detaches a file watcher, and its event
 * semantics differ per platform (FSEvents/inotify) with asynchronous delivery
 * that no deterministic test can wait on. Polling the *path* sees every writer
 * uniformly, costs one stat per tick and reads the file only when the stat
 * signature (mtime + ctime + size — ctime because a chmod-only fix, the
 * follow-up to an inline-token mode refusal, changes neither mtime nor size)
 * has moved. The interval is a constant (`CONFIG_WATCH_INTERVAL_MS`), so the
 * bound within which an edit applies is stated in `.env.example`, not hidden in
 * a config key.
 *
 * **Failure semantics.** The reload is all-or-nothing: the whole file is
 * re-validated (`CONFIG_FILE_INVALID` for an unknown key or a bad value), and
 * the consumer's own derivation runs before anything is mutated — one bad field
 * declines the whole reload. A declined reload keeps the last applied values
 * and says so (`config_reload_failed`, warn); it never crashes the process, and
 * it never spins: the observed signature advances on every attempt, so only a
 * *further* change (such as a torn write completing) triggers another read. A
 * file that disappears is declined the same way — absence is not an
 * instruction, and "revert to defaults" would silently widen policy.
 */

import { statSync } from "node:fs";

/**
 * Fire `onChange` whenever `file`'s stat signature moves.
 *
 * The signature is a string compare of mtime, ctime and size, with a missing
 * file as its own (`"absent"`) state — so creating a file the process started
 * without is observed like any other change. A stat that fails for any other
 * reason is not a change: the tick skips and the next one retries. `onChange`
 * is a boundary the tick cannot let escape (a throw from a timer callback
 * would be an uncaught exception in the daemon), so it is swallowed here;
 * every consumer reports its own failures before returning.
 *
 * @param {{
 *   file: string, intervalMs: number, onChange: () => void,
 *   stat?: (file: string) => {mtimeMs: number, ctimeMs: number, size: number},
 * }} input
 * @returns {{stop(): void, lastSeen: string|null}}
 */
export function watchFileChanges({ file, intervalMs, onChange, stat = statSync }) {
  const readSignature = () => {
    try {
      const info = stat(file);
      return `${info.mtimeMs}:${info.ctimeMs}:${info.size}`;
    } catch (err) {
      if (err?.code === "ENOENT") return "absent";
      throw err;
    }
  };

  // A zero/negative interval would have `setInterval` spin; callers that want
  // the watcher off pass no file at all, and tests pass a small positive one.
  if (!(Number.isFinite(intervalMs) && intervalMs > 0)) {
    return { stop: () => {}, get lastSeen() { return null; } };
  }

  let lastSeen = readSignature();
  const timer = setInterval(() => {
    let next;
    try {
      next = readSignature();
    } catch {
      return; // an unreadable stat is not a change; the next tick retries
    }
    if (next === lastSeen) return;
    lastSeen = next;
    try {
      onChange();
    } catch {
      /* the consumer owns its failure reporting — see above */
    }
  }, intervalMs);
  // Housekeeping, not a reason for the process to stay alive.
  if (typeof timer.unref === "function") timer.unref();

  return {
    stop() {
      clearInterval(timer);
    },
    get lastSeen() {
      return lastSeen;
    },
  };
}

/**
 * The `.env` watcher: re-load, diff against the last applied key set, hand the
 * fresh state to `apply`, and put both outcomes on the log.
 *
 * `load` must be the *same load a start performed* — same path resolution and
 * the same strictness — so a reload's validation refuses exactly what a start
 * would have refused. `apply` runs before the applied set is swapped, so a
 * derivation that throws declines the whole reload atomically.
 *
 * @param {{
 *   file: string,
 *   load: () => {present: boolean, vars: Map<string,string>, env?: NodeJS.ProcessEnv},
 *   apply: (loaded: object, changed: string[]) => void,
 *   intervalMs: number,
 *   logger?: Function,
 *   vars?: Map<string,string>,   // the state a start applied (the diff baseline)
 * }} input
 * @returns {{stop(): void, lastSeen: string|null}}
 */
export function createConfigWatcher({
  file,
  load,
  apply,
  intervalMs,
  logger,
  vars: initialVars = new Map(),
}) {
  // Disabled is silent: only an armed watcher promises a schedule on the log.
  if (!(Number.isFinite(intervalMs) && intervalMs > 0)) {
    return { stop: () => {}, get lastSeen() { return null; } };
  }

  let appliedVars = initialVars;
  if (typeof logger === "function") {
    logger({ event: "config_watch_scheduled", interval_ms: intervalMs, file });
  }

  const watcher = watchFileChanges({
    file,
    intervalMs,
    onChange: () => {
      let loaded;
      try {
        loaded = load();
      } catch (err) {
        declined(err);
        return;
      }
      // The default path resolution tolerates an absent file at start; at
      // runtime the same shape means "the file is gone", which is not an
      // instruction to fall back to defaults.
      if (!loaded?.present) {
        declined(null, "the configuration file is gone; keeping the last applied values");
        return;
      }
      const changed = diffVars(appliedVars, loaded.vars);
      if (changed.length === 0) return; // a no-op save: apply nothing, log nothing
      try {
        apply(loaded, changed);
      } catch (err) {
        declined(err);
        return;
      }
      appliedVars = loaded.vars;
      if (typeof logger === "function") {
        logger({ event: "config_reloaded", changed, file });
      }
    },
  });

  function declined(err, message) {
    if (typeof logger !== "function") return;
    logger({
      event: "config_reload_failed",
      code: err?.code ?? null,
      message: message ?? err?.message ?? String(err),
      file,
    });
  }

  return {
    stop: () => watcher.stop(),
    get lastSeen() {
      return watcher.lastSeen;
    },
  };
}

/**
 * The file-layer keys that differ between two applied states, in stable order.
 * @param {Map<string,string>} previous
 * @param {Map<string,string>} next
 * @returns {string[]}
 */
function diffVars(previous, next) {
  const keys = new Set([...previous.keys(), ...next.keys()]);
  const changed = [];
  for (const key of keys) {
    if (previous.get(key) !== next.get(key)) changed.push(key);
  }
  return changed.sort();
}
