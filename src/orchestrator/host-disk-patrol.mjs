/**
 * Patrol-pass host disk low-watermark monitor (TP-0826).
 *
 * Strictly read-only detection and deduplicated alerting:
 *   - samples available disk space on the host data volume via `statfsSync`
 *     (macOS / Linux / Windows);
 *   - emits ONE deduplicated alert (log + optional `--notify` command) with
 *     strictly read-only inspection directions when free space falls below
 *     `disk_warn_free_gb`;
 *   - stays silent while disk remains low (no alert/log spam, no extra writes);
 *   - clears the alert state and logs recovery once free space rises back to or
 *     above the threshold (or alerting is disabled via `0`).
 *
 * Never cleans, truncates, deletes or modifies any host cache, temp directory,
 * log file, worktree or volume, and never terminates any process.
 *
 * Node builtins only.
 */

import { UNKNOWN_VALUE } from "../foundation/constants.mjs";
import {
  emptyDiskAlertState,
  evaluateDiskSpace,
  planDiskAlert,
  resolveDiskWatchPath,
  sampleDiskSpace,
} from "../foundation/host-disk.mjs";
import {
  DEFAULT_DISK_WARN_FREE_GB,
  statePathsForDir,
} from "../foundation/loop-state.mjs";
import { readJsonFile, writeJsonFile } from "./loop-store.mjs";
import { notifyReal } from "./runners.mjs";

/** @param {string} stateDir */
export function diskAlertPath(stateDir) {
  return statePathsForDir(stateDir).diskAlert;
}

/**
 * Read the persisted disk-alert state. A missing file is the fresh-install
 * inactive state, not an error.
 *
 * @param {string} stateDir
 * @returns {{value: ReturnType<typeof emptyDiskAlertState>, error: string|null}}
 */
export function readDiskAlertState(stateDir) {
  const read = readJsonFile(diskAlertPath(stateDir), emptyDiskAlertState());
  const raw = read.value;
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) {
    return { value: emptyDiskAlertState(), error: read.error };
  }
  return {
    value: { ...emptyDiskAlertState(), ...raw },
    error: read.error,
  };
}

/**
 * Persist the disk-alert state atomically. Write errors (including `ENOSPC`)
 * are returned rather than thrown so patrol never crashes on a full disk.
 *
 * @param {string} stateDir
 * @param {object} state
 * @returns {{ok: boolean, error: string|null, code: string|null}}
 */
export function writeDiskAlertState(stateDir, state) {
  return writeJsonFile(diskAlertPath(stateDir), state);
}

/**
 * Run one strictly read-only host disk low-watermark check for the patrol pass.
 *
 * @param {{
 *   opts: object,
 *   stateDir: string,
 *   env?: NodeJS.ProcessEnv,
 *   log?: (line: string, meta?: object) => void,
 *   notify?: ((alert: object) => boolean | void) | null,
 *   disk?: object | null,
 *   statfs?: (path: string) => object,
 *   exists?: (path: string) => boolean,
 *   now?: () => string,
 *   platform?: string,
 *   dryRun?: boolean,
 * }} input
 */
export function runHostDiskPatrol(input) {
  const {
    opts = {},
    stateDir,
    env = process.env,
    log = () => {},
    notify = null,
    disk,
    statfs,
    exists,
    now = () => new Date().toISOString(),
    platform = process.platform,
    dryRun = opts?.dryRun === true,
  } = input;

  const rawWarn = opts?.diskWarnFreeGb;
  const warnFreeGb =
    rawWarn !== undefined &&
    rawWarn !== null &&
    Number.isFinite(Number(rawWarn)) &&
    Number(rawWarn) >= 0
      ? Number(rawWarn)
      : DEFAULT_DISK_WARN_FREE_GB;

  const targetPath = resolveDiskWatchPath(opts, env);
  const reading =
    disk !== undefined
      ? disk
      : sampleDiskSpace(targetPath, { statfs, exists });
  const evaluated = evaluateDiskSpace(reading, warnFreeGb);

  const prior = readDiskAlertState(stateDir);
  if (prior.error !== null) {
    log(`patrol: host disk alert state unreadable (${prior.error}) — treating as inactive`, {
      level: "warn",
    });
  }

  const plan = planDiskAlert({
    state: prior.value,
    disk: evaluated,
    now: now(),
    platform,
    stateDir,
    logPath: opts?.log ?? null,
  });

  if (plan.action === "noop") {
    return { action: "noop", reason: plan.reason, disk: evaluated, alert: null, notified: false };
  }

  if (plan.action === "unknown") {
    log(`patrol: host disk space unreadable on ${targetPath} — skipping low-disk alert`, {
      level: "warn",
      event: "host_disk_unreadable",
      path: targetPath,
    });
    return { action: "unknown", reason: plan.reason, disk: evaluated, alert: null, notified: false };
  }

  if (plan.action === "suppressed") {
    log(
      `patrol: host disk still low on ${evaluated.disk_path ?? UNKNOWN_VALUE} ` +
        `(${evaluated.disk_free_gb} GB free < ${evaluated.disk_warn_free_gb} GB) — alert already active`,
      {
        level: "debug",
        event: "host_disk_low_suppressed",
        path: evaluated.disk_path,
        free_gb: evaluated.disk_free_gb,
        warn_free_gb: evaluated.disk_warn_free_gb,
      },
    );
    return { action: "suppressed", reason: plan.reason, disk: evaluated, alert: null, notified: false };
  }

  if (plan.action === "clear") {
    const detail =
      plan.reason === "disabled"
        ? "alerting disabled (disk_warn_free_gb=0)"
        : `${evaluated.disk_free_gb} GB free >= ${evaluated.disk_warn_free_gb} GB threshold`;
    log(
      `patrol: host disk recovered on ${evaluated.disk_path ?? prior.value.path ?? UNKNOWN_VALUE} ` +
        `(${detail}) — low-disk alert cleared`,
      {
        level: "info",
        event: "host_disk_recovered",
        reason: plan.reason,
        path: evaluated.disk_path ?? prior.value.path,
        free_gb: evaluated.disk_free_gb,
        warn_free_gb: evaluated.disk_warn_free_gb,
      },
    );
    if (!dryRun) {
      const saved = writeDiskAlertState(stateDir, plan.nextState);
      if (!saved.ok) {
        log(`patrol: could not persist cleared host disk alert state (${saved.error})`, {
          level: "warn",
        });
      }
    }
    return {
      action: "clear",
      reason: plan.reason,
      dryRun,
      disk: evaluated,
      alert: null,
      notified: false,
    };
  }

  // plan.action === "alert"
  const alert = plan.alert;
  log(
    `patrol: ${alert.message}${dryRun ? " [dry-run]" : ""}; hints: ${alert.hints.join(" | ")}`,
    {
      level: "warn",
      event: "host_disk_low",
      path: alert.path,
      free_gb: alert.free_gb,
      warn_free_gb: alert.warn_free_gb,
      read_only: true,
    },
  );
  if (dryRun) {
    return { action: "alert", reason: plan.reason, dryRun: true, disk: evaluated, alert, notified: false };
  }

  let delivered = true;
  if (typeof notify === "function") {
    delivered = notify(alert) !== false;
  } else if (opts?.notify) {
    delivered = notifyReal(opts, log)(alert) !== false;
  }

  if (!delivered) {
    log("patrol: host disk alert delivery failed — leaving alert unrecorded to retry next pass", {
      level: "warn",
      event: "host_disk_alert_undelivered",
    });
    return { action: "alert", reason: plan.reason, disk: evaluated, alert, notified: false };
  }

  const saved = writeDiskAlertState(stateDir, plan.nextState);
  if (!saved.ok) {
    log(
      `patrol: could not persist host disk alert state (${saved.error}) — a duplicate is possible, a lost alert is not`,
      { level: "warn" },
    );
  }
  return { action: "alert", reason: plan.reason, disk: evaluated, alert, notified: true };
}
