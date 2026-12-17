/**
 * Host data-volume disk space sensor, low-watermark evaluation and read-only
 * patrol alert planning (TP-0826).
 *
 * Strictly read-only: uses `fs.statfsSync` (Node >= 22 builtin, supported on
 * macOS, Linux and Windows via libuv `uv_statfs`) and never creates, modifies,
 * truncates or deletes any host file or directory.
 *
 * An unreadable reading is `null` (`disk_status: "unknown"`, `disk_low: false`),
 * never a fabricated zero. Threshold `0` disables low-disk alerting explicitly
 * (`disk_status: "disabled"`, `disk_low: false`).
 *
 * Node builtins only.
 */

import { existsSync, statfsSync } from "node:fs";
import { tmpdir as osTmpdir } from "node:os";
import { dirname } from "node:path";

import { DATA_DIR_ENV, DB_PATH_ENV, UNKNOWN_VALUE } from "./constants.mjs";
import { DEFAULT_DISK_WARN_FREE_GB } from "./loop-state.mjs";

/** Binary GiB unit (1024^3 bytes), matching the repository's byte constants. */
export const BYTES_PER_GB = 1024 * 1024 * 1024;

/** Closed status vocabulary for the host disk sensor. */
export const DISK_STATUS = Object.freeze({
  OK: "ok",
  LOW: "low",
  UNKNOWN: UNKNOWN_VALUE,
  DISABLED: "disabled",
});

/** Closed action vocabulary returned by `planDiskAlert` and `runHostDiskPatrol`. */
export const DISK_ALERT_ACTION = Object.freeze({
  ALERT: "alert",
  SUPPRESSED: "suppressed",
  CLEAR: "clear",
  NOOP: "noop",
  UNKNOWN: UNKNOWN_VALUE,
});

export const DISK_ALERT_STATE_VERSION = 1;

/** Round bytes to GiB with up to two decimal places for human/JSON display. */
function roundGb(bytes) {
  return Math.round((bytes / BYTES_PER_GB) * 100) / 100;
}

/** Non-empty trimmed string, or `null`. */
function nonEmptyPath(value) {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return trimmed === "" ? null : trimmed;
}

/**
 * Normalize a configured `disk_warn_free_gb` threshold.
 *
 * Accepts a finite non-negative number (including `0`, which disables alerts)
 * or a non-blank numeric string. Rejects `undefined`, `null`, booleans
 * (`false` must not coerce to `0` / disabled), blank strings (`""`, `"   "`),
 * NaN, Infinity, negative numbers and other non-numeric values by returning
 * `fallback` (`DEFAULT_DISK_WARN_FREE_GB`).
 *
 * @param {unknown} value
 * @param {number} [fallback]
 * @returns {number}
 */
export function resolveDiskWarnFreeGb(value, fallback = DEFAULT_DISK_WARN_FREE_GB) {
  if (typeof value === "number") {
    return Number.isFinite(value) && value >= 0 ? value : fallback;
  }
  if (typeof value === "string") {
    const trimmed = value.trim();
    if (trimmed === "") return fallback;
    const parsed = Number(trimmed);
    return Number.isFinite(parsed) && parsed >= 0 ? parsed : fallback;
  }
  return fallback;
}

/**
 * Walk upward from `targetPath` until an existing directory/path is found.
 * Never creates any directory. Returns `null` when no ancestor exists.
 *
 * @param {unknown} targetPath
 * @param {{exists?: (path: string) => boolean}} [deps]
 * @returns {string | null}
 */
export function resolveExistingAncestor(targetPath, deps = {}) {
  const exists = deps.exists ?? existsSync;
  let current = nonEmptyPath(targetPath);
  if (current === null) return null;
  // Bounded loop guards against custom path mocks or cyclic roots.
  for (let depth = 0; depth < 128; depth += 1) {
    try {
      if (exists(current)) return current;
    } catch {
      return null;
    }
    const parent = dirname(current);
    if (parent === current) break;
    current = parent;
  }
  return null;
}

/**
 * Resolve which host path anchors the data volume check.
 *
 * Precedence: explicit `deps.diskPath` > `dirname(TASKD_DB)` (from `env`, then
 * `opts.sharedEnv`) > `TASKD_DATA_DIR` (from `env`, then `opts.sharedEnv`) >
 * `dirname(opts.state)` (loop state dir) > `opts.repo` > `cwd`.
 *
 * @param {object} [opts]
 * @param {NodeJS.ProcessEnv} [env]
 * @param {{diskPath?: string|null, cwd?: string}} [deps]
 * @returns {string}
 */
export function resolveDiskWatchPath(opts = {}, env = {}, deps = {}) {
  const explicit = nonEmptyPath(deps.diskPath);
  if (explicit !== null) return explicit;
  const sharedEnv = opts?.sharedEnv && typeof opts.sharedEnv === "object" ? opts.sharedEnv : null;
  const dbPath = nonEmptyPath(env?.[DB_PATH_ENV]) ?? nonEmptyPath(sharedEnv?.[DB_PATH_ENV]);
  if (dbPath !== null) return dirname(dbPath);
  const dataDir = nonEmptyPath(env?.[DATA_DIR_ENV]) ?? nonEmptyPath(sharedEnv?.[DATA_DIR_ENV]);
  if (dataDir !== null) return dataDir;
  const statePath = nonEmptyPath(opts?.state);
  if (statePath !== null) return dirname(statePath);
  const repoPath = nonEmptyPath(opts?.repo);
  if (repoPath !== null) return repoPath;
  return nonEmptyPath(deps.cwd) ?? process.cwd();
}

/**
 * Read available and total space on the volume containing `targetPath`.
 *
 * Strictly read-only. Returns `null` when the volume cannot be queried or the
 * kernel returns malformed counters.
 *
 * @param {string | null | undefined} targetPath
 * @param {{statfs?: (path: string) => object, exists?: (path: string) => boolean}} [deps]
 * @returns {{path: string, free_bytes: number, free_gb: number, total_bytes: number|null, total_gb: number|null} | null}
 */
export function sampleDiskSpace(targetPath, deps = {}) {
  const statfs = deps.statfs ?? statfsSync;
  const resolved = resolveExistingAncestor(targetPath, deps);
  if (resolved === null) return null;
  let stats;
  try {
    stats = statfs(resolved);
  } catch {
    return null;
  }
  if (stats === null || typeof stats !== "object") return null;
  const bsize = Number(stats.bsize);
  const frsize = Number(stats.frsize);
  const blockSize =
    Number.isFinite(bsize) && bsize > 0
      ? bsize
      : Number.isFinite(frsize) && frsize > 0
        ? frsize
        : 0;
  const bavail = Number(stats.bavail);
  if (blockSize <= 0 || !Number.isFinite(bavail) || bavail < 0) return null;

  const freeBytes = blockSize * bavail;
  if (!Number.isFinite(freeBytes) || freeBytes < 0) return null;

  const blocks = Number(stats.blocks);
  const totalBytes =
    Number.isFinite(blocks) && blocks > 0 && Number.isFinite(blockSize * blocks)
      ? blockSize * blocks
      : null;

  return {
    path: resolved,
    free_bytes: freeBytes,
    free_gb: roundGb(freeBytes),
    total_bytes: totalBytes,
    total_gb: totalBytes === null ? null : roundGb(totalBytes),
  };
}

/**
 * Normalize a disk reading and evaluate it against `warnFreeGb`.
 *
 * Exact byte comparison (`free_bytes < warnFreeGb * BYTES_PER_GB`) avoids
 * rounding drift near the threshold boundary.
 *
 * @param {{path?: string|null, free_bytes?: number|null, free_gb?: number|null, total_bytes?: number|null, total_gb?: number|null} | null | undefined} reading
 * @param {number} warnFreeGb non-negative threshold in GiB (`0` disables alerts)
 */
export function evaluateDiskSpace(reading, warnFreeGb) {
  const threshold = Number.isFinite(warnFreeGb) && warnFreeGb >= 0 ? Number(warnFreeGb) : 0;
  let path = null;
  let freeBytes = null;
  let freeGb = null;
  let totalBytes = null;
  let totalGb = null;

  if (reading !== null && typeof reading === "object") {
    path = nonEmptyPath(reading.path);
    const rawFreeBytes = Number(reading.free_bytes);
    const rawFreeGb = Number(reading.free_gb);
    if (reading.free_bytes !== null && reading.free_bytes !== undefined && Number.isFinite(rawFreeBytes) && rawFreeBytes >= 0) {
      freeBytes = rawFreeBytes;
      freeGb = roundGb(rawFreeBytes);
    } else if (reading.free_gb !== null && reading.free_gb !== undefined && Number.isFinite(rawFreeGb) && rawFreeGb >= 0) {
      freeGb = Math.round(rawFreeGb * 100) / 100;
      freeBytes = Math.round(rawFreeGb * BYTES_PER_GB);
    }

    const rawTotalBytes = Number(reading.total_bytes);
    const rawTotalGb = Number(reading.total_gb);
    if (reading.total_bytes !== null && reading.total_bytes !== undefined && Number.isFinite(rawTotalBytes) && rawTotalBytes > 0) {
      totalBytes = rawTotalBytes;
      totalGb = roundGb(rawTotalBytes);
    } else if (reading.total_gb !== null && reading.total_gb !== undefined && Number.isFinite(rawTotalGb) && rawTotalGb > 0) {
      totalGb = Math.round(rawTotalGb * 100) / 100;
      totalBytes = Math.round(rawTotalGb * BYTES_PER_GB);
    }
  }

  let diskStatus;
  let diskLow = false;
  if (threshold === 0) {
    diskStatus = DISK_STATUS.DISABLED;
  } else if (freeBytes === null) {
    diskStatus = DISK_STATUS.UNKNOWN;
  } else if (freeBytes < threshold * BYTES_PER_GB) {
    diskStatus = DISK_STATUS.LOW;
    diskLow = true;
  } else {
    diskStatus = DISK_STATUS.OK;
  }

  return {
    disk_path: path,
    disk_free_bytes: freeBytes,
    disk_free_gb: freeGb,
    disk_total_bytes: totalBytes,
    disk_total_gb: totalGb,
    disk_warn_free_gb: threshold,
    disk_low: diskLow,
    disk_status: diskStatus,
  };
}

/**
 * Strictly read-only troubleshooting directions attached to low-disk alerts and
 * operator reports. Never suggests or executes any file deletion or cleanup.
 *
 * @param {{platform?: string, stateDir?: string|null, logPath?: string|null, tmpDir?: string|null}} [input]
 * @returns {string[]}
 */
export function diskInspectionHints(input = {}) {
  const platform = input.platform ?? process.platform;
  const tmp = nonEmptyPath(input.tmpDir) ?? (platform === "win32" ? "%TEMP%" : osTmpdir());
  const logTarget = nonEmptyPath(input.logPath);
  const stateDir = nonEmptyPath(input.stateDir);

  const cacheLocation =
    platform === "darwin"
      ? "~/Library/Caches, ~/.npm, Docker/container images"
      : platform === "win32"
        ? "%LOCALAPPDATA%\\Temp, %LOCALAPPDATA%\\npm-cache, Docker/WSL virtual disks"
        : "~/.cache, ~/.npm, /var/cache, Docker/container images";

  return [
    `Temporary directories (${tmp}): inspect large or stale test/build temp files (read-only check)`,
    `System & tool caches (${cacheLocation}): inspect cache disk usage before manual action`,
    `Logs (${logTarget ?? "supervisor.log / taskd.log"}): inspect log directory size and rotation state`,
    `Git worktrees & runtime dirs (.worktrees/${stateDir ? `, loop state ${stateDir}` : ""}): run \`taskctl worktree sweep --dry-run\` to inspect open/merged lanes`,
  ];
}

/** Empty (inactive) disk-alert persistence record. */
export function emptyDiskAlertState() {
  return {
    version: DISK_ALERT_STATE_VERSION,
    active: false,
    path: null,
    first_seen: null,
    last_seen: null,
    notified_at: null,
    cleared_at: null,
    warn_free_gb: null,
    free_gb: null,
    free_bytes: null,
  };
}

/**
 * Pure deduplication and recovery transition for the patrol disk alert.
 *
 * - `low` + inactive → `action: "alert"` (emits one alert with read-only hints)
 * - `low` + active → `action: "suppressed"` (stays silent while still low)
 * - `ok` + active → `action: "clear"` (clears active state on recovery)
 * - `disabled` + active → `action: "clear"` (clears active state when disabled)
 * - `unknown` → `action: "unknown"` (preserves prior state; never false-alerts)
 * - otherwise → `action: "noop"`
 *
 * @param {{
 *   state?: object|null,
 *   disk: ReturnType<typeof evaluateDiskSpace>,
 *   now?: string,
 *   hints?: string[]|null,
 *   platform?: string,
 *   stateDir?: string|null,
 *   logPath?: string|null,
 * }} input
 */
export function planDiskAlert(input) {
  const prior =
    input?.state !== null && typeof input?.state === "object"
      ? { ...emptyDiskAlertState(), ...input.state }
      : emptyDiskAlertState();
  const disk = input.disk;
  const stamp = typeof input.now === "string" && input.now !== "" ? input.now : new Date().toISOString();
  const wasActive = prior.active === true;

  if (disk.disk_status === DISK_STATUS.DISABLED) {
    if (wasActive) {
      return {
        action: DISK_ALERT_ACTION.CLEAR,
        reason: "disabled",
        alert: null,
        nextState: {
          ...prior,
          version: DISK_ALERT_STATE_VERSION,
          active: false,
          cleared_at: stamp,
          warn_free_gb: disk.disk_warn_free_gb,
          free_gb: disk.disk_free_gb,
          free_bytes: disk.disk_free_bytes,
        },
      };
    }
    return { action: DISK_ALERT_ACTION.NOOP, reason: "disabled", alert: null, nextState: prior };
  }

  if (disk.disk_status === DISK_STATUS.UNKNOWN) {
    return { action: DISK_ALERT_ACTION.UNKNOWN, reason: "unreadable", alert: null, nextState: prior };
  }

  if (disk.disk_status === DISK_STATUS.LOW) {
    if (wasActive) {
      return {
        action: DISK_ALERT_ACTION.SUPPRESSED,
        reason: "already_active",
        alert: null,
        nextState: prior,
      };
    }
    const hints =
      Array.isArray(input.hints) && input.hints.length > 0
        ? input.hints
        : diskInspectionHints({
            platform: input.platform,
            stateDir: input.stateDir,
            logPath: input.logPath,
          });
    const pathText = disk.disk_path ?? UNKNOWN_VALUE;
    const alert = {
      kind: "host_disk_low",
      severity: "warning",
      path: disk.disk_path,
      free_bytes: disk.disk_free_bytes,
      free_gb: disk.disk_free_gb,
      total_bytes: disk.disk_total_bytes,
      total_gb: disk.disk_total_gb,
      warn_free_gb: disk.disk_warn_free_gb,
      read_only: true,
      hints,
      message:
        `host disk low on ${pathText}: ${disk.disk_free_gb} GB free (< ${disk.disk_warn_free_gb} GB threshold) ` +
        "— read-only alert (no automatic cleanup); inspect temp dirs, system caches, logs and worktrees",
      at: stamp,
    };
    return {
      action: DISK_ALERT_ACTION.ALERT,
      reason: "below_threshold",
      alert,
      nextState: {
        version: DISK_ALERT_STATE_VERSION,
        active: true,
        path: disk.disk_path,
        first_seen: stamp,
        last_seen: stamp,
        notified_at: stamp,
        cleared_at: null,
        warn_free_gb: disk.disk_warn_free_gb,
        free_gb: disk.disk_free_gb,
        free_bytes: disk.disk_free_bytes,
      },
    };
  }

  // disk_status === DISK_STATUS.OK
  if (wasActive) {
    return {
      action: DISK_ALERT_ACTION.CLEAR,
      reason: "recovered",
      alert: null,
      nextState: {
        ...prior,
        version: DISK_ALERT_STATE_VERSION,
        active: false,
        path: disk.disk_path ?? prior.path,
        cleared_at: stamp,
        warn_free_gb: disk.disk_warn_free_gb,
        free_gb: disk.disk_free_gb,
        free_bytes: disk.disk_free_bytes,
      },
    };
  }
  return { action: DISK_ALERT_ACTION.NOOP, reason: "healthy", alert: null, nextState: prior };
}

/**
 * One-line human summary for `taskctl loop`, `taskctl doctor`, and `taskctl console`.
 *
 * @param {ReturnType<typeof evaluateDiskSpace>} host
 * @returns {string}
 */
export function formatHostDiskSummary(host) {
  const free = host?.disk_free_gb === null || host?.disk_free_gb === undefined
    ? UNKNOWN_VALUE
    : `${host.disk_free_gb} GB free`;
  const threshold = Number(host?.disk_warn_free_gb ?? 0);
  if (host?.disk_status === DISK_STATUS.DISABLED || threshold === 0) {
    return `disk ${free} (alerts disabled)`;
  }
  return `disk ${free} (warn < ${threshold} GB)${host?.disk_low ? " — LOW" : ""}`;
}
