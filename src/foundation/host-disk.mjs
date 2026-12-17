/**
 * Host disk space sensor, low-watermark read-only patrol alerting (TP-0826),
 * dispatch backpressure hysteresis gate and ENOSPC / transient I/O classifiers
 * (TP-0828).
 *
 *   * Monitoring & patrol (`sampleDiskSpace`, `evaluateDiskSpace`,
 *     `planDiskAlert`, `diskInspectionHints`): strictly read-only via
 *     `fs.statfsSync` (Node >= 22 builtin, macOS/Linux/Windows). Never creates,
 *     modifies, truncates or deletes any host file or directory. An unreadable
 *     reading is `null` (`disk_status: "unknown"`, `disk_low: false`), never a
 *     fabricated zero; threshold `0` disables alerting (`disk_status: "disabled"`).
 *   * Dispatch backpressure (`readDiskFreeGb`, `evaluateDiskGate`,
 *     `checkDiskGate`): hysteresis (`pauseFreeGb` / `resumeFreeGb`) shared across
 *     one-shot `poll`, resident `pool`, and read-only `status`/`doctor`/`console`
 *     probes via transition-only `disk-gate.json` (zero writes in steady state;
 *     fails open on unreadable sensor unless `enospcOpen` is true).
 *   * Error classifiers (`isEnospcError`, `isTransientIoError`): identify disk
 *     exhaustion and transient I/O / lock contention for circuit-breaking and
 *     settlement auto-retry.
 *
 * Node builtins and foundation primitives only.
 */

import { existsSync, statfsSync } from "node:fs";
import { tmpdir as osTmpdir } from "node:os";
import { dirname, join } from "node:path";

import { DATA_DIR_ENV, DB_PATH_ENV, UNKNOWN_VALUE } from "./constants.mjs";
import { ensurePrivateDir, readJsonFile, writeJsonFile } from "./daemon-state.mjs";
import { DEFAULT_DISK_WARN_FREE_GB, STATE_FILES } from "./loop-state.mjs";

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

const UNKNOWN = null;

const ENOSPC_CODES = new Set(["ENOSPC", "EDQUOT"]);
const TRANSIENT_IO_CODES = new Set([
  "ENOSPC",
  "EDQUOT",
  "EIO",
  "EAGAIN",
  "EBUSY",
  "EMFILE",
  "ENFILE",
  "EROFS",
  "ESTALE",
  "EPERM",
  "EACCES",
  "ENOENT",
]);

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
  const exists = typeof deps.exists === "function" ? deps.exists : existsSync;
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
 * Walk `targetPath` upward until an existing directory/path is found so
 * `statfsSync` can probe the target filesystem before `stateDir` is created.
 *
 * @param {string} targetPath
 * @param {{exists?: (path: string) => boolean}} [deps]
 * @returns {string | null}
 */
export function resolveProbePath(targetPath, deps = {}) {
  return resolveExistingAncestor(targetPath, deps);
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
 * Compute available GiB for unprivileged callers from a `statfsSync` result.
 *
 * @param {{bsize?: number, frsize?: number, bavail?: number} | null | undefined} stats
 * @returns {number | null}
 */
export function freeGbFromStatfs(stats) {
  if (stats === null || stats === undefined || typeof stats !== "object") return UNKNOWN;
  const rawBlockSize = Number(stats.bsize);
  const fallbackBlockSize = Number(stats.frsize);
  const blockSize =
    Number.isFinite(rawBlockSize) && rawBlockSize > 0
      ? rawBlockSize
      : Number.isFinite(fallbackBlockSize) && fallbackBlockSize > 0
        ? fallbackBlockSize
        : Number.NaN;
  const bavail = Number(stats.bavail);
  if (!Number.isFinite(blockSize) || blockSize <= 0) return UNKNOWN;
  if (!Number.isFinite(bavail) || bavail < 0) return UNKNOWN;
  const freeGb = (blockSize * bavail) / BYTES_PER_GB;
  if (!Number.isFinite(freeGb) || freeGb < 0) return UNKNOWN;
  return Math.round(freeGb * 1000) / 1000;
}

/**
 * Read available disk space (GiB) on the filesystem backing `targetPath`.
 * Returns `null` on any measurement error (fail-open).
 *
 * @param {string} targetPath
 * @param {{statfs?: (path: string) => object, exists?: (path: string) => boolean}} [deps]
 * @returns {number | null}
 */
export function readDiskFreeGb(targetPath, deps = {}) {
  const statfs = typeof deps.statfs === "function" ? deps.statfs : statfsSync;
  const probePath = resolveProbePath(targetPath, deps);
  if (probePath === null) return UNKNOWN;
  try {
    return freeGbFromStatfs(statfs(probePath));
  } catch {
    return UNKNOWN;
  }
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
  const statfs = typeof deps.statfs === "function" ? deps.statfs : statfsSync;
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

/**
 * Evaluate the disk low-water hysteresis gate (TP-0828).
 *
 * - `pauseFreeGb <= 0` disables the watermark check (unless `enospcOpen` is true).
 * - When not paused: pauses once `freeGb < pauseFreeGb`.
 * - When paused: remains paused until `freeGb >= max(resumeFreeGb, pauseFreeGb)`.
 * - An unreadable `freeGb === null` fails open unless `enospcOpen === true`.
 *
 * @param {{
 *   freeGb: number | null,
 *   pauseFreeGb: number,
 *   resumeFreeGb: number,
 *   previouslyPaused?: boolean,
 *   enospcOpen?: boolean,
 * }} input
 * @returns {{
 *   paused: boolean,
 *   transition: "paused" | "resumed" | "none",
 *   freeGb: number | null,
 *   pauseFreeGb: number,
 *   resumeFreeGb: number,
 * }}
 */
export function evaluateDiskGate(input) {
  const rawPause = Number(input?.pauseFreeGb);
  const pauseFreeGb = Number.isFinite(rawPause) && rawPause >= 0 ? rawPause : 0;
  const rawResume = Number(input?.resumeFreeGb);
  const resumeFreeGb =
    Number.isFinite(rawResume) && rawResume >= pauseFreeGb ? rawResume : pauseFreeGb;
  const previouslyPaused = input?.previouslyPaused === true;
  const enospcOpen = input?.enospcOpen === true;
  const freeGb =
    input?.freeGb !== null &&
    input?.freeGb !== undefined &&
    Number.isFinite(Number(input.freeGb)) &&
    Number(input.freeGb) >= 0
      ? Number(input.freeGb)
      : UNKNOWN;

  let paused;
  if (enospcOpen) {
    paused = true;
  } else if (pauseFreeGb <= 0) {
    paused = false;
  } else if (freeGb === null) {
    paused = false;
  } else if (previouslyPaused) {
    paused = freeGb < resumeFreeGb;
  } else {
    paused = freeGb < pauseFreeGb;
  }

  const transition =
    paused && !previouslyPaused ? "paused" : !paused && previouslyPaused ? "resumed" : "none";
  return { paused, transition, freeGb, pauseFreeGb, resumeFreeGb };
}

/**
 * Read persisted disk-gate state from `<stateDir>/disk-gate.json` (read-only).
 *
 * @param {string | null | undefined} stateDir
 * @returns {{paused: boolean, pausedAt: string | null, freeGb: number | null, updatedAt: string | null}}
 */
export function readDiskGateState(stateDir) {
  if (typeof stateDir !== "string" || stateDir.trim() === "") {
    return { paused: false, pausedAt: null, freeGb: null, updatedAt: null };
  }
  const raw = readJsonFile(join(stateDir, STATE_FILES.diskGate));
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) {
    return { paused: false, pausedAt: null, freeGb: null, updatedAt: null };
  }
  return {
    paused: raw.paused === true,
    pausedAt: typeof raw.pausedAt === "string" && raw.pausedAt !== "" ? raw.pausedAt : null,
    freeGb: Number.isFinite(Number(raw.freeGb)) ? Number(raw.freeGb) : null,
    updatedAt: typeof raw.updatedAt === "string" && raw.updatedAt !== "" ? raw.updatedAt : null,
  };
}

/**
 * Best-effort atomic write of `<stateDir>/disk-gate.json` on gate transition.
 * Never throws (on ENOSPC the live reading itself still keeps the gate paused).
 *
 * @param {string} stateDir
 * @param {object} record
 * @returns {boolean}
 */
export function writeDiskGateState(stateDir, record) {
  if (typeof stateDir !== "string" || stateDir.trim() === "") return false;
  try {
    ensurePrivateDir(stateDir);
    writeJsonFile(join(stateDir, STATE_FILES.diskGate), record);
    return true;
  } catch {
    return false;
  }
}

/**
 * Evaluate the host disk gate with cross-process hysteresis persistence.
 * Writes `disk-gate.json` only on a state transition (`paused` / `resumed`)
 * when `persist !== false`.
 *
 * @param {{
 *   stateDir?: string | null,
 *   pauseFreeGb: number,
 *   resumeFreeGb: number,
 *   freeGb?: number | null,
 *   readFreeGb?: ((path: string) => number | null) | null,
 *   previouslyPaused?: boolean,
 *   enospcOpen?: boolean,
 *   persist?: boolean,
 *   now?: () => number,
 * }} input
 */
export function checkDiskGate(input) {
  const stateDir = typeof input?.stateDir === "string" ? input.stateDir : null;
  const now = typeof input?.now === "function" ? input.now : Date.now;
  const stored = readDiskGateState(stateDir);
  const previouslyPaused =
    input?.previouslyPaused === true || stored.paused === true;

  let freeGb;
  if (input?.freeGb !== undefined) {
    freeGb =
      input.freeGb !== null && Number.isFinite(Number(input.freeGb)) && Number(input.freeGb) >= 0
        ? Number(input.freeGb)
        : UNKNOWN;
  } else if (typeof input?.readFreeGb === "function") {
    try {
      const sampled = input.readFreeGb(stateDir ?? process.cwd());
      freeGb =
        sampled !== null && sampled !== undefined && Number.isFinite(Number(sampled)) && Number(sampled) >= 0
          ? Number(sampled)
          : UNKNOWN;
    } catch {
      freeGb = UNKNOWN;
    }
  } else {
    freeGb = readDiskFreeGb(stateDir ?? process.cwd());
  }

  const verdict = evaluateDiskGate({
    freeGb,
    pauseFreeGb: input?.pauseFreeGb,
    resumeFreeGb: input?.resumeFreeGb,
    previouslyPaused,
    enospcOpen: input?.enospcOpen === true,
  });

  const nowIso = new Date(now()).toISOString();
  const pausedAt = verdict.paused ? (stored.pausedAt ?? nowIso) : null;

  if (input?.persist !== false && stateDir !== null && verdict.transition !== "none") {
    writeDiskGateState(stateDir, {
      version: 1,
      paused: verdict.paused,
      freeGb: verdict.freeGb,
      pauseFreeGb: verdict.pauseFreeGb,
      resumeFreeGb: verdict.resumeFreeGb,
      pausedAt,
      updatedAt: nowIso,
    });
  }

  return {
    ...verdict,
    previouslyPaused,
    pausedAt,
  };
}

/**
 * Extract errno code and message from an Error or `{ ok, code, error }` bag.
 *
 * @param {unknown} value
 * @returns {{code: string, message: string, ok: boolean | null}}
 */
function errorInfoOf(value) {
  if (value === null || value === undefined) return { code: "", message: "", ok: null };
  if (typeof value === "string") return { code: "", message: value, ok: false };
  if (typeof value !== "object") return { code: "", message: String(value), ok: false };
  const ok = typeof value.ok === "boolean" ? value.ok : null;
  const code = typeof value.code === "string" ? value.code.trim().toUpperCase() : "";
  const message = String(value.error ?? value.message ?? value.reason ?? "");
  return { code, message, ok };
}

/**
 * Whether an error or storage failure result represents disk exhaustion
 * (`ENOSPC` / `EDQUOT`).
 *
 * @param {unknown} value
 * @returns {boolean}
 */
export function isEnospcError(value) {
  const { code, message, ok } = errorInfoOf(value);
  if (ok === true) return false;
  if (ENOSPC_CODES.has(code)) return true;
  return /\b(?:ENOSPC|EDQUOT)\b|no space left on device|disk quota exceeded/i.test(message);
}

/**
 * Whether an error or storage failure result represents a transient I/O or
 * lock-contention error that warrants retrying settlement later instead of
 * dropping it.
 *
 * @param {unknown} value
 * @returns {boolean}
 */
export function isTransientIoError(value) {
  const { code, message, ok } = errorInfoOf(value);
  if (ok === true) return false;
  if (isEnospcError(value)) return true;
  if (TRANSIENT_IO_CODES.has(code)) return true;
  return (
    /locked by another loop process/i.test(message) ||
    /\b(?:EIO|EAGAIN|EBUSY|EMFILE|ENFILE|EROFS|ESTALE|EPERM|EACCES)\b/.test(message)
  );
}
