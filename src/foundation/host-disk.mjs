/**
 * Whole-host free disk space sensor, hysteresis gate and ENOSPC / transient
 * I/O classifiers — the supervisor's disk backpressure and recovery primitives.
 *
 * Mirrors `host-cpu.mjs`:
 *   * `readDiskFreeGb` uses `node:fs` `statfsSync` (Node >= 22, zero runtime
 *     dependencies, cross-platform) and returns `null` on any measurement error
 *     so a broken sensor fails open instead of permanently wedging dispatch.
 *   * `evaluateDiskGate` implements hysteresis (`pauseFreeGb` / `resumeFreeGb`):
 *     pauses when free space drops below `pauseFreeGb`, stays paused through
 *     `[pauseFreeGb, resumeFreeGb)`, and resumes once free space reaches
 *     `resumeFreeGb`.
 *   * `checkDiskGate` shares hysteresis across one-shot `poll` invocations, the
 *     resident `pool`, and read-only `status`/`doctor`/`console` probes via a
 *     small transition-only marker (`disk-gate.json`), performing zero writes
 *     in steady state.
 *
 * Node builtins and foundation primitives only.
 */

import { existsSync, statfsSync } from "node:fs";
import { dirname, join } from "node:path";

import { ensurePrivateDir, readJsonFile, writeJsonFile } from "./daemon-state.mjs";
import { STATE_FILES } from "./loop-state.mjs";

export const BYTES_PER_GB = 1024 * 1024 * 1024;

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

/**
 * Walk `targetPath` upward until an existing directory/path is found so
 * `statfsSync` can probe the target filesystem before `stateDir` is created.
 *
 * @param {string} targetPath
 * @param {{exists?: (path: string) => boolean}} [deps]
 * @returns {string | null}
 */
export function resolveProbePath(targetPath, deps = {}) {
  const exists = typeof deps.exists === "function" ? deps.exists : existsSync;
  if (typeof targetPath !== "string" || targetPath.trim() === "") return UNKNOWN;
  let current = targetPath;
  for (let depth = 0; depth < 64; depth += 1) {
    try {
      if (exists(current)) return current;
    } catch {
      return UNKNOWN;
    }
    const parent = dirname(current);
    if (parent === current) break;
    current = parent;
  }
  return UNKNOWN;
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
 * Evaluate the disk low-water hysteresis gate.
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
