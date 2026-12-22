/**
 * Supervisor runtime configuration hot reload (TP-0819 / TS-29).
 *
 * Watches both the per-kind configuration file (`<program root>/.env.<actor-kind>`)
 * and the shared `.env` file (`TASKD_LOG_LEVEL`, `TASKD_LOG_MAX_BYTES`,
 * `TASKD_LOG_KEEP`, `TASKD_URL`) via `src/foundation/config-watch.mjs`
 * (1 s stat-polling, never `fs.watch`).
 *
 * **Atomic semantics (TS-29):** syntax errors, duplicate keys, unknown keys in
 * `CONFIG_NAMESPACES`, invalid values, or a deleted file decline the entire
 * reload, keep the last applied values in place, and log `config_reload_failed`
 * at `warn`. Valid changes atomically update the live shared `opts` view and
 * log `config_reloaded` at `info` with the `changed` key list.
 *
 * **Process-location keys** (`MEERKAT_TASKPANEL_STATE_DIR`,
 * `MEERKAT_TASKPANEL_REPO`) cannot be re-pointed in a running process: edits to
 * them log `config_restart_required` (`warn`) without blocking other keys from
 * taking effect.
 */

import { readFileSync } from "node:fs";

import { createConfigWatcher } from "../foundation/config-watch.mjs";
import {
  AGENT_ENV,
  CONFIG_NAMESPACES,
  CONFIG_WATCH_INTERVAL_MS,
  ENV_FILE_ENV,
  HUMAN_ENV,
  LOG_KEEP_DEFAULT,
  LOG_KEEP_ENV,
  LOG_LEVEL_ENV,
  LOG_MAX_BYTES_DEFAULT,
  LOG_MAX_BYTES_ENV,
  LOOP_CONFIG_KEYS,
  LOOP_ENV,
  MAX_ORPHAN_RECOVERIES_ENV,
  MODEL_SYNC_MS_ENV,
  NO_DELIVERY_RESUME_ENV,
  ORPHAN_IDLE_REAP_MS_ENV,
  PER_KIND_CONFIG_KEYS,
  REPO_ENV,
  RUNTIME_GC_ENV,
  STATE_DIR_ENV,
  SUPPLEMENT_MAX_ATTEMPTS_ENV,
  TURN_IDLE_MS_ENV,
  TURN_TOOL_MS_ENV,
} from "../foundation/constants.mjs";
import { loadEnvFile, parseEnvConfig } from "../foundation/env-config.mjs";
import { DomainError, ERROR_CODE } from "../foundation/errors.mjs";
import { envPositiveInt, levelFromEnv } from "../foundation/log.mjs";
import { MAX_ORPHAN_RECOVERIES_CAP } from "../foundation/loop-state.mjs";
import { parseYesNo } from "../foundation/scheduling.mjs";

import { BACKGROUND_RETIRED, resolveLoopConfig, resolveRuntimeConfig } from "./options.mjs";
import { resolveSharedEnvPath } from "./runtime.mjs";

/** Process-location keys in `.env.<actor-kind>` that require a process restart. */
export const RESTART_REQUIRED_KIND_KEYS = Object.freeze([STATE_DIR_ENV, REPO_ENV]);

/** Allowed keys in `.env.<actor-kind>`: loop policy + per-kind board defaults. */
const KIND_CONFIG_ALLOWED = new Set([...LOOP_CONFIG_KEYS, ...PER_KIND_CONFIG_KEYS]);

const BOOL_YES_NO_KEYS = new Set([
  LOOP_ENV.CLAIM_UNASSIGNED,
  LOOP_ENV.CONTINUE,
  LOOP_ENV.EVENT_CONTINUE,
  LOOP_ENV.RECOVER_STALE,
  LOOP_ENV.RECOVER_WEDGED,
  LOOP_ENV.WORKFLOW,
]);

const NON_NEGATIVE_INT_KEYS = new Set([
  LOOP_ENV.MAX_CONCURRENCY,
  LOOP_ENV.SESSION_MAX_AGE,
  LOOP_ENV.SESSION_POLL_MS,
  LOOP_ENV.PROJECT_IDLE_MS,
  TURN_IDLE_MS_ENV,
  TURN_TOOL_MS_ENV,
  ORPHAN_IDLE_REAP_MS_ENV,
  MODEL_SYNC_MS_ENV,
]);

const POSITIVE_INT_KEYS = new Set([
  LOOP_ENV.PING_INTERVAL,
  LOOP_ENV.CONTINUE_INTERVAL,
  LOOP_ENV.SESSION_POOL_MAX,
  LOOP_ENV.PROJECT_CONCURRENCY,
  LOOP_ENV.REVIEW_AGING_MINUTES,
  LOOP_ENV.WORKFLOW_MAX_ACTIONS,
  LOOP_ENV.REWORK_MAX_ROUNDS,
]);

const NON_NEGATIVE_FLOAT_KEYS = new Set([
  LOOP_ENV.DISK_PAUSE_FREE_GB,
  LOOP_ENV.DISK_RESUME_FREE_GB,
  LOOP_ENV.DISK_WARN_FREE_GB,
]);

const BOUNDED_INT_KEYS = Object.freeze({
  [LOOP_ENV.CPU_PAUSE_PCT]: [1, 100],
  [MAX_ORPHAN_RECOVERIES_ENV]: [0, MAX_ORPHAN_RECOVERIES_CAP],
  [NO_DELIVERY_RESUME_ENV]: [0, 1],
  [SUPPLEMENT_MAX_ATTEMPTS_ENV]: [1, 10],
  [LOOP_ENV.EVOLUTION_SLICE_ROUNDS]: [1, 12],
  [LOOP_ENV.EVOLUTION_MAX_ROUNDS]: [1, 64],
});

const OPTIONAL_STRING_KEYS = new Set([
  LOOP_ENV.AGENT_KIND_ORDER,
  LOOP_ENV.ROLES_DIR,
  LOOP_ENV.SLA_LEADER,
  LOOP_ENV.SLA_PEER,
]);

const NON_EMPTY_STRING_KEYS = new Set([
  REPO_ENV,
  STATE_DIR_ENV,
  AGENT_ENV,
  HUMAN_ENV,
]);

/** @param {string} message @param {object} [details] */
function configError(message, details = {}) {
  return new DomainError(ERROR_CODE.CONFIG_FILE_INVALID, { message, details });
}

/** @param {string} key */
function inOurNamespace(key) {
  return CONFIG_NAMESPACES.some((prefix) => key.startsWith(prefix));
}

/** @param {string} key @param {string} value */
function validateKindValue(key, value) {
  const text = String(value ?? "").trim();

  if (BOOL_YES_NO_KEYS.has(key)) {
    if (parseYesNo(text) === null) {
      throw configError(`${key} must be yes or no`, { key });
    }
    return text;
  }

  if (key === LOOP_ENV.SUBAGENT_BACKGROUND) {
    const parsed = parseYesNo(text);
    if (parsed === null) throw configError(`${key} must be no`, { key });
    if (parsed === true) throw configError(BACKGROUND_RETIRED, { key });
    return text;
  }

  if (key === RUNTIME_GC_ENV) {
    if (!/^(on|off)$/i.test(text)) {
      throw configError(`${key} must be on or off`, { key });
    }
    return text.toLowerCase();
  }

  if (key === LOOP_ENV.WORKSPACE) {
    if (text !== "worktree" && text !== "shared") {
      throw configError(`${key} must be worktree or shared`, { key });
    }
    return text;
  }

  if (key === LOOP_ENV.LANDING) {
    if (text !== "integration" && text !== "checkout") {
      throw configError(`${key} must be integration or checkout`, { key });
    }
    return text;
  }

  if (NON_NEGATIVE_INT_KEYS.has(key)) {
    if (!/^\d+$/.test(text) || !Number.isSafeInteger(Number(text))) {
      throw configError(`${key} must be a non-negative integer`, { key });
    }
    return text;
  }

  if (POSITIVE_INT_KEYS.has(key)) {
    const parsed = Number(text);
    if (!/^\d+$/.test(text) || !Number.isSafeInteger(parsed) || parsed <= 0) {
      throw configError(`${key} must be a positive integer`, { key });
    }
    return text;
  }

  if (NON_NEGATIVE_FLOAT_KEYS.has(key)) {
    const parsed = Number(text);
    if (!/^\d+(?:\.\d+)?$/.test(text) || !Number.isFinite(parsed) || parsed < 0) {
      throw configError(`${key} must be a non-negative number`, { key });
    }
    return text;
  }

  if (Object.hasOwn(BOUNDED_INT_KEYS, key)) {
    const [min, max] = BOUNDED_INT_KEYS[key];
    const parsed = Number(text);
    if (!/^\d+$/.test(text) || !Number.isInteger(parsed) || parsed < min || parsed > max) {
      throw configError(`${key} must be an integer ${min}–${max}`, { key });
    }
    return text;
  }

  if (OPTIONAL_STRING_KEYS.has(key)) {
    return text;
  }

  if (NON_EMPTY_STRING_KEYS.has(key)) {
    if (text === "") throw configError(`${key} is empty`, { key });
    return text;
  }

  throw configError(`unknown configuration key "${key}"`, { key });
}

/**
 * Validate a parsed per-kind config map under TS-29 strictness: external keys
 * are ignored; unknown keys in our namespaces and invalid values throw
 * `CONFIG_FILE_INVALID`.
 *
 * @param {Map<string, string>} raw
 * @returns {Map<string, string>}
 */
export function validateKindConfigVars(raw) {
  const vars = new Map();
  for (const [key, value] of raw) {
    if (!KIND_CONFIG_ALLOWED.has(key)) {
      if (inOurNamespace(key)) {
        throw configError(`unknown per-kind configuration key "${key}"`, { key });
      }
      continue;
    }
    vars.set(key, validateKindValue(key, value));
  }
  return vars;
}

/**
 * Strictly load and validate a per-kind `.env.<actor-kind>` file.
 *
 * Missing file (`ENOENT`) returns `{ present: false, vars: new Map(), configFile: {} }`;
 * any syntax error, duplicate key, unknown namespaced key, invalid value, or
 * unreadable file throws `DomainError(CONFIG_FILE_INVALID)`.
 *
 * @param {string} file
 * @returns {{present: boolean, vars: Map<string, string>, configFile: Record<string, string>}}
 */
export function loadKindConfigFile(file) {
  let text;
  try {
    text = readFileSync(file, "utf8");
  } catch (err) {
    if (err?.code === "ENOENT") {
      return { present: false, vars: new Map(), configFile: {} };
    }
    throw configError(
      `cannot read the per-kind configuration file ${file}: ${err?.code ?? err?.message ?? String(err)}`,
      { file },
    );
  }
  const vars = validateKindConfigVars(parseEnvConfig(text));
  return { present: true, vars, configFile: Object.fromEntries(vars) };
}

/**
 * Load the shared `.env` file merged under `baseEnv`, without polluting the
 * returned `env` with a synthetic `MEERKAT_TASKPANEL_ENV_FILE` when `baseEnv`
 * did not carry one.
 *
 * @param {string} file
 * @param {NodeJS.ProcessEnv} baseEnv
 */
export function loadSharedEnvFile(file, baseEnv) {
  const rawBase = baseEnv ?? {};
  const hadEnvFileKey = Object.hasOwn(rawBase, ENV_FILE_ENV);
  const loaded = loadEnvFile({
    env: { ...rawBase, [ENV_FILE_ENV]: file },
  });
  if (!hadEnvFileKey) {
    delete loaded.env[ENV_FILE_ENV];
  }
  return loaded;
}

/**
 * Apply resolved runtime fields onto the shared live `opts` view in-place so
 * every module holding a reference to `opts` sees the new values immediately.
 *
 * @param {object} opts
 * @param {Record<string, unknown>} nextRuntime
 * @param {Record<string, string>} configFile
 */
function applyRuntimeSnapshot(opts, nextRuntime, configFile) {
  opts.configFile = configFile;
  for (const [key, value] of Object.entries(nextRuntime)) {
    opts[key] = value;
  }
  if (!Object.hasOwn(nextRuntime, "subagentBackground")) {
    delete opts.subagentBackground;
  }
}

/**
 * Build a fresh config snapshot for a deterministic pass (`passes.mjs`).
 *
 * Re-reads `opts.config` when `opts` came from `parseArgs` (`opts.rawFlags` is
 * present) so repeated pass invocations never stay pinned to a stale startup
 * `opts.configFile`. On an absent or invalid file, returns `opts` unchanged
 * (preserving the last valid applied state).
 *
 * @param {object} opts
 * @param {NodeJS.ProcessEnv} [env]
 * @returns {object}
 */
export function refreshOptsSnapshot(opts, env = process.env) {
  if (!opts || typeof opts !== "object") return opts;
  const kindFile = typeof opts.config === "string" && opts.config.trim() !== "" ? opts.config.trim() : null;
  if (kindFile === null || opts.rawFlags === undefined) return opts;
  const baseEnv = opts.rawEnv ?? env ?? process.env;
  let loaded;
  try {
    loaded = loadKindConfigFile(kindFile);
  } catch {
    return opts;
  }
  if (!loaded.present) return opts;
  try {
    const nextRuntime = resolveRuntimeConfig({
      rawFlags: opts.rawFlags,
      env: baseEnv,
      configFile: loaded.configFile,
    });
    // Validate workflow / loop policy atomically before adopting the snapshot.
    resolveLoopConfig({ ...opts, ...nextRuntime, configFile: loaded.configFile }, baseEnv);
    const snapshot = { ...opts, ...nextRuntime, configFile: loaded.configFile };
    if (!Object.hasOwn(nextRuntime, "subagentBackground")) {
      delete snapshot.subagentBackground;
    }
    return snapshot;
  } catch {
    return opts;
  }
}

/**
 * Adapt `createConfigWatcher`'s event-object logger to the supervisor's
 * `(line, meta)` logging convention.
 *
 * @param {((line: string, meta?: object) => void)|undefined} log
 */
function adaptWatcherLogger(log) {
  if (typeof log !== "function") return undefined;
  return (record) => {
    const event = record?.event;
    if (event === "config_watch_scheduled") {
      log(`config: watching ${record.file} every ${record.interval_ms}ms`, {
        level: "info",
        event,
        interval_ms: record.interval_ms,
        file: record.file,
      });
      return;
    }
    if (event === "config_reloaded") {
      const changed = Array.isArray(record.changed) ? record.changed : [];
      log(`config: reloaded ${record.file} (${changed.join(", ")})`, {
        level: "info",
        event,
        changed,
        file: record.file,
      });
      return;
    }
    if (event === "config_reload_failed") {
      log(`config: reload failed for ${record.file}: ${record.message}`, {
        level: "warn",
        event,
        code: record.code ?? null,
        reason: record.message,
        file: record.file,
      });
    }
  };
}

/**
 * Start the dual-file hot-reload watchers for a long-lived supervisor process
 * (`pool`, `subscribe`, or `run` daemon).
 *
 * Bare `opts` with neither `opts.config` nor a shared `.env` locator safely
 * degrade to a no-op watcher (preserving unit-test compatibility).
 *
 * @param {{
 *   opts: object,
 *   env?: NodeJS.ProcessEnv,
 *   processEnv?: NodeJS.ProcessEnv,
 *   log?: (line: string, meta?: object) => void,
 *   intervalMs?: number,
 *   onKindReload?: (payload: {opts: object, previous: object, loopConfig: object, changed: string[], loaded: object}) => void,
 *   onSharedReload?: (payload: {opts: object, env: NodeJS.ProcessEnv, changed: string[], loaded: object}) => void,
 * }} input
 * @returns {{
 *   stop: () => void,
 *   sharedEnv: () => NodeJS.ProcessEnv,
 *   kindFile: string|null,
 *   sharedFile: string|null,
 * }}
 */
export function createSupervisorConfigManager(input) {
  const {
    opts,
    env = process.env,
    processEnv,
    log,
    intervalMs = CONFIG_WATCH_INTERVAL_MS,
    onKindReload,
    onSharedReload,
  } = input;

  const baseEnv = processEnv ?? opts?.rawEnv ?? env ?? process.env;
  const rawFlags = opts?.rawFlags ?? {};
  const kindFile = typeof opts?.config === "string" && opts.config.trim() !== "" ? opts.config.trim() : null;
  const sharedFile = resolveSharedEnvPath(opts, baseEnv);
  const watcherLogger = adaptWatcherLogger(log);

  // Initial shared `.env` snapshot (best-effort; absent file yields baseEnv).
  let initialSharedVars = new Map();
  let liveSharedEnv = { ...baseEnv };
  if (sharedFile !== null) {
    try {
      const initial = loadSharedEnvFile(sharedFile, baseEnv);
      if (initial.present) {
        initialSharedVars = initial.vars;
        liveSharedEnv = initial.env;
      }
    } catch {
      // Keep baseEnv when startup shared file is unreadable/invalid.
    }
    if (opts && typeof opts === "object") {
      opts.sharedEnv = liveSharedEnv;
    }
  }

  // Initial per-kind diff baseline: matches what startup applied.
  let appliedKindVars = new Map();
  if (kindFile !== null) {
    if (opts?.configFile && typeof opts.configFile === "object") {
      appliedKindVars = new Map(Object.entries(opts.configFile));
    } else {
      try {
        const initialKind = loadKindConfigFile(kindFile);
        if (initialKind.present) appliedKindVars = initialKind.vars;
      } catch {
        // Leave baseline empty if absent or leniently skipped at start.
      }
    }
  }

  const kindWatcher =
    kindFile !== null
      ? createConfigWatcher({
          file: kindFile,
          intervalMs,
          vars: appliedKindVars,
          logger: watcherLogger,
          load: () => loadKindConfigFile(kindFile),
          apply: (loaded, changed) => {
            // Phase 1 — pure derivation & validation before mutating live state.
            const nextRuntime = resolveRuntimeConfig({
              rawFlags,
              env: baseEnv,
              configFile: loaded.configFile,
            });
            const nextLoop = resolveLoopConfig(
              { ...opts, ...nextRuntime, configFile: loaded.configFile },
              baseEnv,
            );

            // Flag process-location keys that require restart without blocking
            // the remaining reloadable keys from taking effect.
            for (const key of RESTART_REQUIRED_KIND_KEYS) {
              if (appliedKindVars.get(key) !== loaded.vars.get(key)) {
                log?.(
                  `config: ${key} changed in ${kindFile} — restart required for process-location changes to take effect`,
                  {
                    level: "warn",
                    event: "config_restart_required",
                    key,
                    file: kindFile,
                  },
                );
              }
            }

            // Phase 2 — atomically update the shared live `opts` view.
            const previous = { ...opts };
            applyRuntimeSnapshot(opts, nextRuntime, loaded.configFile);
            appliedKindVars = loaded.vars;
            onKindReload?.({ opts, previous, loopConfig: nextLoop, changed, loaded });
          },
        })
      : { stop: () => {} };

  const sharedWatcher =
    sharedFile !== null
      ? createConfigWatcher({
          file: sharedFile,
          intervalMs,
          vars: initialSharedVars,
          logger: watcherLogger,
          load: () => loadSharedEnvFile(sharedFile, baseEnv),
          apply: (loaded, changed) => {
            // Phase 1 — derive log level & rotation bounds before mutating.
            const nextLevel = levelFromEnv(loaded.env);
            const nextMaxBytes = envPositiveInt(loaded.env[LOG_MAX_BYTES_ENV], LOG_MAX_BYTES_DEFAULT);
            const nextKeep = envPositiveInt(loaded.env[LOG_KEEP_ENV], LOG_KEEP_DEFAULT);

            // Phase 2 — apply to live logger & live shared env.
            if (typeof log?.setLevel === "function") {
              log.setLevel(nextLevel.level);
              if (!nextLevel.valid) {
                log(`config: invalid ${LOG_LEVEL_ENV}=${nextLevel.raw}; using ${nextLevel.level}`, {
                  level: "warn",
                  event: "log_level_invalid",
                  value: nextLevel.raw,
                  fallback: nextLevel.level,
                });
              }
            }
            if (typeof log?.setSinkParams === "function") {
              log.setSinkParams({ maxBytes: nextMaxBytes, keep: nextKeep });
            }
            liveSharedEnv = loaded.env;
            if (opts && typeof opts === "object") {
              opts.sharedEnv = liveSharedEnv;
            }
            onSharedReload?.({ opts, env: liveSharedEnv, changed, loaded });
          },
        })
      : { stop: () => {} };

  return {
    stop() {
      kindWatcher.stop();
      sharedWatcher.stop();
    },
    sharedEnv() {
      return liveSharedEnv;
    },
    kindFile,
    sharedFile,
  };
}
