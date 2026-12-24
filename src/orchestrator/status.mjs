#!/usr/bin/env node
/**
 * The supervisor's runtime status — and the one explicit takeover a live
 * session may perform.
 *
 * The supervisor runs its passes itself; the resident pool is the one dispatcher.
 * This entry answers "who is driving it right now?" from facts, never from a guess:
 *
 *   * the pool's own state file (`sessions.state.json`) through the shared
 *     `poolVerdict`: the pid and its start token decide "gone", the phase and
 *     timestamps decide which kind of live the pool is;
 *   * `session.lock` (the pool is starting);
 *   * the tick lock (a one-shot tick is in flight);
 *   * the subscriber state (the event daemon is alive);
 *   * the installed units (launchd / systemd / cron) — "configured but idle"
 *     must not be mistaken for "absent", or a session would race the service
 *     manager for the same pool.
 *
 * `--take-over` starts the pool for this session (external mode: the session
 * owns it). There is no control turn in either mode — the supervisor's tick runs
 * the passes. It refuses whenever anything else could own the loop, and it
 * records the pid so `--stop` only ever stops what this command started.
 *
 * Node builtins only.
 */

import { spawn, spawnSync } from "node:child_process";
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { ROLE_LANE } from "../foundation/board-vocabulary.mjs";
import { CLI_EXIT, UNKNOWN_VALUE } from "../foundation/constants.mjs";
import { installEntryCrashGuard } from "../foundation/crash-guard.mjs";
import { pidMatches, processStartToken } from "../foundation/daemon-state.mjs";
import { isEntryPoint } from "../foundation/entry-guard.mjs";
import { sampleCpuPctMs } from "../foundation/host-cpu.mjs";
import {
  checkDiskGate,
  evaluateDiskSpace,
  formatHostDiskSummary,
  resolveDiskWarnFreeGb,
  resolveDiskWatchPath,
  sampleDiskSpace,
} from "../foundation/host-disk.mjs";
import { requestGracefulShutdown } from "../foundation/shutdown-control.mjs";
import {
  CONTROL_MODE,
  DEFAULT_CPU_PAUSE_PCT,
  DEFAULT_DISK_PAUSE_FREE_GB,
  DEFAULT_DISK_RESUME_FREE_GB,
  POOL_VERDICT,
  SUPERVISOR_VERDICT,
  statePathsForDir,
} from "../foundation/loop-state.mjs";

import {
  AGENT_DIRS,
  effectiveScanAgents,
  parseArgs,
} from "./options.mjs";
import { loadRoles, normalizeKindOrder } from "../foundation/roles.mjs";
import { describeRolePlatforms } from "../foundation/role-platforms.mjs";
import { availableKinds } from "./platforms.mjs";
import { detectOrphanedChildren } from "./process-reaper.mjs";
import {
  isProcessAlive,
  loadContinueLock,
  loadSubscribeState,
  subscribeStatePath,
} from "./runtime.mjs";
import { SESSION_LOCK_FILE, poolStatus } from "./session.mjs";
import { workerRecordIsRunning } from "./worker-session.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const SUPERVISOR = join(HERE, "supervisor.mjs");
const SESSION_RECORD = "supervisor.session.json";
const UNITS = Object.freeze(["session", "ping", "continue", "subscribe"]);

const USAGE = `Usage: taskctl loop [--json] [--agent <name>] [--actor-kind <kind>]
         [--state <path>] [--log <path>] [--config <path>]
         [--take-over | --stop]

Reports whether a supervisor/pool is running and what is driving it, including the
agent platform (--actor-kind) and the scan set its discovered roles produce.
  --take-over  start the pool for this session (explicit; refuses unless absent)
  --stop       stop the pool this session started
Nothing here is a scheduler: status only reads, and a takeover is one pool.`;

function readJson(path) {
  try {
    return JSON.parse(readFileSync(path, "utf8"));
  } catch {
    return null;
  }
}

function writeJson(path, value) {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, `${JSON.stringify(value, null, 2)}\n`);
}

/**
 * The boot ledger the long-lived entries write (`orchestrator/boot-health.mjs`),
 * projected for a report. Absent or malformed reads as `null` — a status read
 * never fails on a state file.
 *
 * `bootFailures` is the **consecutive** count of starts that never completed a
 * first tick; a completed first tick resets it (TP-0032's restart ladder).
 *
 * @param {string} stateDir
 */
function readBootHealth(stateDir) {
  const record = readJson(statePathsForDir(stateDir).health);
  if (record === null || typeof record !== "object" || Array.isArray(record)) return null;
  return {
    startedAt: typeof record.startedAt === "string" ? record.startedAt : null,
    pid: Number.isInteger(record.pid) ? record.pid : null,
    version: typeof record.version === "string" ? record.version : null,
    lastCrash: typeof record.lastCrash === "string" ? record.lastCrash : null,
    starts: Array.isArray(record.starts)
      ? record.starts.filter((entry) => typeof entry === "string")
      : [],
    bootFailures:
      Number.isInteger(record.bootFailures) && record.bootFailures > 0 ? record.bootFailures : 0,
  };
}

/** `<stateDir>/supervisor.session.json` — the pool this session started. */
function recordPath(opts) {
  return join(dirname(String(opts.state)), SESSION_RECORD);
}

function defaultRun(command, args) {
  const out = spawnSync(command, args, { encoding: "utf8" });
  return {
    status: out.status,
    stdout: out.stdout ?? "",
    stderr: out.stderr ?? "",
    error: out.error ?? null,
  };
}

/**
 * Unit load state, dispatched by platform so no cross-platform service manager
 * is probed unnecessarily:
 *   - macOS (`darwin`): `launchctl`
 *   - Linux (`linux`): `systemctl --user` and `crontab`
 *   - Windows (`win32`): `schtasks`
 *   - Other POSIX: `crontab`
 *
 * A missing binary or manager is "not loaded", never an error.
 *
 * @param {object} opts
 * @param {{run?: (command: string, args: string[]) => object, platform?: string, uid?: number}} [deps]
 */
export function probeUnits(opts, deps = {}) {
  const run = deps.run ?? defaultRun;
  const platform = deps.platform ?? process.platform;
  const agent = Array.isArray(opts.agents) && opts.agents.length > 0 ? opts.agents[0] : "agent";
  const kind = opts.actorKind ?? "claude";
  const uid = deps.uid ?? process.getuid?.() ?? 0;
  const agentDirName = AGENT_DIRS[kind] ?? AGENT_DIRS.claude;
  const marker = `# >>> meerkat-taskpanel (~/${agentDirName}) >>>`;

  const launchdUnits = Object.fromEntries(UNITS.map((unit) => [unit, false]));
  const systemdUnits = Object.fromEntries(UNITS.map((unit) => [unit, false]));
  const schtasksUnits = Object.fromEntries(UNITS.map((unit) => [unit, false]));
  let cronBlock = false;

  if (platform === "darwin") {
    const label = (unit) => `com.meerkat-taskpanel.${agent}.${kind}.${unit}`;
    for (const unit of UNITS) {
      launchdUnits[unit] = run("launchctl", ["print", `gui/${uid}/${label(unit)}`]).status === 0;
    }
  } else if (platform === "linux") {
    const systemdNames = {
      session: "meerkat-taskpanel-session.service",
      ping: "meerkat-taskpanel-ping.timer",
      continue: "meerkat-taskpanel-continue.timer",
      subscribe: "meerkat-taskpanel-subscribe.service",
    };
    for (const [unit, name] of Object.entries(systemdNames)) {
      systemdUnits[unit] = run("systemctl", ["--user", "is-enabled", name]).status === 0;
    }
    const crontab = run("crontab", ["-l"]);
    cronBlock = crontab.status === 0 && String(crontab.stdout ?? "").includes(marker);
  } else if (platform === "win32") {
    for (const unit of UNITS) {
      const taskName = `MeerkatTaskPanel.${agent}.${kind}.${unit}`;
      schtasksUnits[unit] = run("schtasks", ["/Query", "/TN", taskName]).status === 0;
    }
  } else {
    const crontab = run("crontab", ["-l"]);
    cronBlock = crontab.status === 0 && String(crontab.stdout ?? "").includes(marker);
  }

  const any = (units) => Object.values(units).some(Boolean);
  return {
    agent,
    kind,
    platform,
    launchd: { loaded: launchdUnits, any: any(launchdUnits) },
    systemd: { loaded: systemdUnits, any: any(systemdUnits) },
    cron: { loaded: { block: cronBlock }, any: cronBlock },
    schtasks: { loaded: schtasksUnits, any: any(schtasksUnits) },
    any: any(launchdUnits) || any(systemdUnits) || cronBlock || any(schtasksUnits),
  };
}

/**
 * The runtime verdict. `verdict` is one of:
 * `running | busy | starting | unresponsive | wedged | configured-idle |
 * partial | absent`. `running | starting | unresponsive | wedged` are the
 * pool's own `poolVerdict`; `busy` is a live one-shot continue lock. A live pid
 * is never reported `absent` because its heartbeat is stale.
 *
 * @param {object} opts
 * @param {{isAlive?: Function, now?: Function, run?: Function, cpuPct?: number|null}} [deps]
 */
export function probeSupervisor(opts, deps = {}) {
  const isAlive = deps.isAlive ?? isProcessAlive;
  const now = deps.now ?? Date.now;
  const stateDir = dirname(String(opts.state));

  const pool = poolStatus({ opts, isAlive, now });
  const sessions =
    readJson(opts.sessionState ?? join(stateDir, "sessions.state.json")) ?? null;
  const controlMode =
    sessions?.controlMode === CONTROL_MODE.EXTERNAL ? CONTROL_MODE.EXTERNAL : CONTROL_MODE.INTERNAL;
  const lock = readJson(join(stateDir, SESSION_LOCK_FILE));
  const starting =
    pool.live !== true &&
    Number.isInteger(lock?.pid) &&
    pidMatches(lock.pid, lock.pidStart, { isAlive });

  const oneShot = loadContinueLock(opts.continueState);
  const oneShotLive = oneShot !== null && pidMatches(oneShot.pid, oneShot.pidStart, { isAlive });
  const subscribeState = loadSubscribeState(subscribeStatePath(stateDir));
  const subscribeLive = pidMatches(subscribeState?.pid, subscribeState?.pidStart, { isAlive });

  const units = probeUnits(opts, deps);
  const record = readJson(recordPath(opts));
  const recordLive =
    record !== null && Number.isInteger(record.poolPid) && isAlive(record.poolPid);
  // The boot ledger is the only record of *why* a long-lived entry kept dying;
  // `poolStatus` reports the current tick, this reports the last crash.
  const health = readBootHealth(stateDir);
  const orphanedChildren = detectOrphanedChildren({
    projects: pool.projects ?? {},
    managedPids: Array.isArray(sessions?.managedPids)
      ? sessions.managedPids
      : (pool.managedPids ?? []),
    retiredTokens: Array.isArray(sessions?.retiredTokens) ? sessions.retiredTokens : [],
    activeTokens: Array.isArray(sessions?.activeTokens) ? sessions.activeTokens : [],
    poolPid: pool.poolPid ?? null,
    poolLive: pool.live === true,
    isAlive,
    startToken: typeof deps.startToken === "function" ? deps.startToken : undefined,
    listChildren:
      typeof deps.listChildProcesses === "function" ? deps.listChildProcesses : undefined,
    listProcessTable:
      typeof deps.listProcessTable === "function" ? deps.listProcessTable : undefined,
    findEnvTokenProcesses:
      typeof deps.findEnvTokenProcesses === "function" ? deps.findEnvTokenProcesses : undefined,
    readProcessInfo:
      typeof deps.readProcessInfo === "function" ? deps.readProcessInfo : undefined,
    nowMs: typeof now === "function" ? now() : Date.now(),
  });
  // TP-0278 / TP-0826 / TP-0828 — the host CPU and disk gates, as read-only
  // facts. `cpuPct` is sampled by `main` (a short window, one reading) and
  // injected; host disk space is read synchronously via `statfsSync` (or
  // injected via `deps.disk` / `deps.diskFreeGb` / `deps.readDiskFreeGb` /
  // `deps.statfs`), evaluated against both the read-only warn watermark
  // (`disk_warn_free_gb`) and the persisted hysteresis pause gate
  // (`disk-gate.json`, read-only).
  const cpuPct = Number.isFinite(deps.cpuPct) ? Number(deps.cpuPct) : null;
  const cpuPausePct = Number(opts.cpuPausePct ?? DEFAULT_CPU_PAUSE_PCT);
  const diskWarnFreeGb = resolveDiskWarnFreeGb(opts.diskWarnFreeGb);
  const diskPauseFreeGb = Number(opts.diskPauseFreeGb ?? DEFAULT_DISK_PAUSE_FREE_GB);
  const rawDiskResumeFreeGb = Number(opts.diskResumeFreeGb ?? DEFAULT_DISK_RESUME_FREE_GB);
  const diskResumeFreeGb =
    diskPauseFreeGb > 0 ? Math.max(diskPauseFreeGb, rawDiskResumeFreeGb) : rawDiskResumeFreeGb;
  const diskTarget = resolveDiskWatchPath(opts, deps.env ?? opts.rawEnv ?? process.env, deps);
  const enospcOpen = sessions?.enospcCircuit?.open === true;
  const gateInjected =
    deps.disk === undefined &&
    (deps.diskFreeGb !== undefined || typeof deps.readDiskFreeGb === "function");

  let disk;
  let diskGate;
  if (gateInjected) {
    diskGate = checkDiskGate({
      stateDir,
      pauseFreeGb: diskPauseFreeGb,
      resumeFreeGb: diskResumeFreeGb,
      freeGb: deps.diskFreeGb,
      readFreeGb: deps.readDiskFreeGb,
      enospcOpen,
      persist: false,
      now,
    });
    const synthesizedReading =
      diskGate.freeGb === null ? null : { path: diskTarget, free_gb: diskGate.freeGb };
    disk = evaluateDiskSpace(synthesizedReading, diskWarnFreeGb);
  } else {
    const diskReading =
      deps.disk !== undefined
        ? deps.disk
        : sampleDiskSpace(diskTarget, { statfs: deps.statfs, exists: deps.exists });
    disk = evaluateDiskSpace(diskReading, diskWarnFreeGb);
    const reuseSampledFreeGb =
      deps.disk !== undefined ||
      deps.statfs !== undefined ||
      deps.exists !== undefined ||
      diskTarget === stateDir;
    diskGate = checkDiskGate({
      stateDir,
      pauseFreeGb: diskPauseFreeGb,
      resumeFreeGb: diskResumeFreeGb,
      freeGb:
        deps.diskFreeGb !== undefined
          ? deps.diskFreeGb
          : typeof deps.readDiskFreeGb === "function"
            ? undefined
            : reuseSampledFreeGb
              ? disk.disk_free_gb
              : undefined,
      readFreeGb: deps.readDiskFreeGb,
      enospcOpen,
      persist: false,
      now,
    });
  }
  const host = {
    cpu_pct: cpuPct,
    cpu_pause_pct: cpuPausePct,
    cpu_paused: cpuPct !== null && cpuPct >= cpuPausePct,
    ...disk,
    ...(gateInjected ? { disk_free_gb: diskGate.freeGb } : {}),
    disk_pause_free_gb: diskGate.pauseFreeGb,
    disk_resume_free_gb: diskGate.resumeFreeGb,
    disk_paused: diskGate.paused,
  };

  let verdict;
  if (oneShotLive) verdict = SUPERVISOR_VERDICT.BUSY;
  // The pool's own state is `poolStatus`'s verdict, which comes from the one
  // shared `poolVerdict`: running / starting / unresponsive / wedged. A live
  // pid is never reported as absent because its heartbeat is stale.
  else if (pool.live === true) verdict = pool.verdict ?? POOL_VERDICT.RUNNING;
  else if (starting) verdict = SUPERVISOR_VERDICT.STARTING;
  else if (units.any) verdict = SUPERVISOR_VERDICT.CONFIGURED_IDLE;
  else if (subscribeLive) verdict = SUPERVISOR_VERDICT.PARTIAL;
  else verdict = SUPERVISOR_VERDICT.ABSENT;

  // The role set is read once: it is both the scan set and the platform report.
  // Installation location is the routing, so a role silently stranded on a kind
  // whose CLI is missing must be visible here — not discovered when a card strands.
  let roleSet = null;
  try {
    roleSet = loadRoles({
      home: typeof opts.home === "string" ? opts.home : null,
      primaryKind: opts.actorKind,
      kindOrder: opts.kindOrder,
      explicitDir: opts.rolesDir ?? null,
    });
  } catch {
    // A status read never fails on a bad role tree; the absence is the report.
  }

  // The scan set the loop will use, resolved exactly as the loop resolves it:
  // every discovered worker-lane role, plus the configured reviewer. This is what
  // tells a team install whether its roles can ever be claimed — a name outside
  // this list is never scanned, and its cards strand. `--agent` here names the
  // units (the shim supplies one), never the claim set.
  // The scan set is every discovered worker-lane and reviewer-lane role.
  const agents = effectiveScanAgents({ roleSet });

  let roles = [];
  try {
    roles = describeRolePlatforms(roleSet?.roles ?? [], {
      primaryKind: opts.actorKind,
      order: opts.kindOrder,
      available: availableKinds(),
    });
  } catch {
    // The absence is the report.
  }

  return {
    verdict,
    // Which agent platform this loop is. `units.kind` carries it too, but a human or a
    // script reading the verdict needs it next to the scan set: a machine can run more
    // than one loop kind, and this report answers for one of them.
    platform: opts.actorKind ?? "claude",
    kindOrder: normalizeKindOrder(opts.kindOrder),
    agents,
    roles,
    pool: {
      ...pool,
      starting,
      controlMode,
      lockPid: Number.isInteger(lock?.pid) ? lock.pid : null,
      ...(sessions?.enospcCircuit ? { enospcCircuit: sessions.enospcCircuit } : {}),
      ...(Number.isInteger(sessions?.pendingSettlements)
        ? { pendingSettlements: sessions.pendingSettlements }
        : {}),
      ...(sessions?.runtimeWatch && typeof sessions.runtimeWatch === "object"
        ? { runtimeWatch: sessions.runtimeWatch }
        : {}),
    },
    continue: {
      oneShot: oneShot === null ? null : { pid: oneShot.pid ?? null, startedAt: oneShot.startedAt ?? null },
    },
    subscribe: {
      live: subscribeLive,
      pid: subscribeState?.pid ?? null,
      connectedAt: subscribeState?.connectedAt ?? null,
      nextAttemptAt: subscribeState?.nextAttemptAt ?? null,
    },
    units,
    host,
    sessionStarted: record === null ? null : { ...record, live: recordLive },
    // Last crash, the consecutive failed-start streak and the recent starts —
    // `supervisor.health.json` projected, `null` when the ledger has never been
    // written (a loop that never ran a long-lived entry).
    health,
    orphaned_children: orphanedChildren,
  };
}

/**
 * Start the pool in external-control mode. Refuses unless the verdict is
 * `absent`; the caller (the skill) owns the human confirmation.
 *
 * @param {object} opts
 * @param {{spawn?: Function, isAlive?: Function, now?: Function, sleep?: Function,
 *          waitMs?: number, pollMs?: number, run?: Function}} [deps]
 */
export async function takeOver(opts, deps = {}) {
  const isAlive = deps.isAlive ?? isProcessAlive;
  const now = deps.now ?? Date.now;
  const sleep = deps.sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
  const spawnFn = deps.spawn ?? spawn;
  const kill = deps.kill ?? ((pid, signal) => process.kill(pid, signal));
  const platform = deps.platform ?? process.platform;
  const readStartToken = deps.startToken ?? processStartToken;
  const report = probeSupervisor(opts, deps);
  if (report.verdict !== SUPERVISOR_VERDICT.ABSENT) {
    return { ok: false, reason: `supervisor is ${report.verdict}` };
  }

  const agent = Array.isArray(opts.agents) && opts.agents.length > 0 ? opts.agents[0] : "agent";
  const args = [
    SUPERVISOR,
    "--session",
    "--control=external",
    "--actor-kind",
    opts.actorKind,
    "--agent",
    agent,
    "--log",
    opts.log,
    "--state",
    opts.state,
  ];
  if (opts.config) args.push("--config", opts.config);
  if (opts.repo) args.push("--repo", opts.repo);

  const child = spawnFn(process.execPath, args, {
    detached: true,
    windowsHide: true,
    stdio: "ignore",
    cwd: opts.repo ?? process.cwd(),
    env: process.env,
  });
  let childExited =
    (child.exitCode !== null && child.exitCode !== undefined) ||
    (child.signalCode !== null && child.signalCode !== undefined);
  child.once?.("exit", () => {
    childExited = true;
  });
  child.unref?.();

  const path = recordPath(opts);
  const record = {
    version: 1,
    poolPid: child.pid,
    pidStart: readStartToken(child.pid),
    controlMode: CONTROL_MODE.EXTERNAL,
    startedAt: new Date(now()).toISOString(),
    log: opts.log,
    config: opts.config ?? null,
  };
  writeJson(path, record);

  const deadline = now() + (deps.waitMs ?? 30_000);
  while (now() < deadline) {
    if (poolStatus({ opts, isAlive, now }).live === true) {
      return { ok: true, poolPid: child.pid, log: opts.log, stop: "status.mjs --stop" };
    }
    if (childExited || !isAlive(child.pid)) break;
    await sleep(deps.pollMs ?? 200);
  }

  let rolledBack = true;
  if (!childExited && Number.isInteger(child.pid) && child.pid > 1) {
    const shutdown = await requestGracefulShutdown({
      dir: dirname(String(opts.state)),
      name: "session",
      pid: child.pid,
      pidStart: record.pidStart,
      reason: "takeover_timeout_rollback",
      timeoutMs: deps.rollbackWaitMs ?? 2_000,
      killTimeoutMs: deps.killWaitMs ?? 2_000,
      pollMs: deps.pollMs ?? 200,
      platform,
      isAlive,
      kill,
      sleep,
      now,
    });
    rolledBack = shutdown.ok;
  }
  if (rolledBack) {
    rmSync(path, { force: true });
  }
  return {
    ok: false,
    reason: "the pool did not come up",
    poolPid: child.pid,
    log: opts.log,
    stop: "status.mjs --stop",
  };
}

/**
 * Stop only the pool recorded by `takeOver`. An installed supervisor is never
 * touched: its service manager owns it.
 *
 * @param {object} opts
 * @param {{kill?: Function, isAlive?: Function, now?: Function, sleep?: Function,
 *          waitMs?: number, killWaitMs?: number, pollMs?: number, platform?: string}} [deps]
 */
export async function stopSupervisor(opts, deps = {}) {
  const isAlive = deps.isAlive ?? isProcessAlive;
  const now = deps.now ?? Date.now;
  const sleep = deps.sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
  const kill = deps.kill ?? ((pid, signal) => process.kill(pid, signal));
  const platform = deps.platform ?? process.platform;
  const path = recordPath(opts);
  const record = readJson(path);
  if (record === null || !Number.isInteger(record.poolPid)) {
    return { ok: false, reason: "no session-started supervisor" };
  }
  const outcome = await requestGracefulShutdown({
    dir: dirname(String(opts.state)),
    name: "session",
    pid: record.poolPid,
    pidStart: record.pidStart ?? null,
    reason: "supervisor_stop",
    timeoutMs: deps.waitMs ?? 15_000,
    killTimeoutMs: deps.killWaitMs ?? 2_000,
    pollMs: deps.pollMs ?? 200,
    platform,
    isAlive,
    kill,
    sleep,
    now,
  });
  if (!outcome.ok) {
    return { ok: false, reason: outcome.reason ?? `pid ${record.poolPid} did not stop` };
  }
  rmSync(path, { force: true });
  return {
    ok: true,
    ...(outcome.already ? { already: true } : {}),
    poolPid: record.poolPid,
    method: outcome.method,
  };
}

function humanReport(report) {
  const pool = report.pool.live
    ? `${report.pool.verdict ?? POOL_VERDICT.RUNNING} (pid ${report.pool.poolPid}, heartbeat ${Math.round((report.pool.heartbeatAgeMs ?? 0) / 1000)}s)`
    : report.pool.starting
      ? `starting (lock pid ${report.pool.lockPid ?? "?"})`
      : `not running (${report.pool.reason})`;
  const unitParts =
    report.units.platform === "win32"
      ? Object.entries(report.units.schtasks?.loaded ?? {}).map(
          ([u, v]) => `schtasks:${u}=${v ? "loaded" : "not loaded"}`,
        )
      : report.units.platform === "darwin"
        ? Object.entries(report.units.launchd.loaded).map(([u, v]) => `launchd:${u}=${v ? "loaded" : "not loaded"}`)
        : [
            ...Object.entries(report.units.systemd.loaded).map(([u, v]) => `systemd:${u}=${v ? "enabled" : "not enabled"}`),
            `cron:block=${report.units.cron.any ? "present" : "absent"}`,
          ];
  const units = unitParts.join(", ");
  const workerRecords = Object.values(report.pool.workers ?? {});
  const runningCount = workerRecords.filter((record) => workerRecordIsRunning(record)).length;
  // A card session is a worker or a reviewer; the split says which lane is
  // actually running, without a second command.
  const reviewerRecords = workerRecords.filter(
    (record) => String(record?.role ?? ROLE_LANE.WORKER) === "reviewer",
  );
  const reviewerRunning = reviewerRecords.filter((record) => workerRecordIsRunning(record)).length;
  // The heartbeat age behind the `running`/`unresponsive` verdict is on the pool
  // line; the boot ledger is the evidence behind a restart loop. Both are
  // reported even when the pool is absent, because "no ledger" is itself a fact.
  const healthLine =
    report.health === null
      ? "no boot ledger"
      : `last crash ${report.health.lastCrash ?? "never"} · ` +
        `${report.health.bootFailures} consecutive failed starts · ` +
        `last start ${report.health.startedAt ?? UNKNOWN_VALUE}`;
  const workerLine =
    `${runningCount} running / ${workerRecords.length} total` +
    (reviewerRecords.length > 0
      ? ` · reviewer ${reviewerRunning}/${reviewerRecords.length}`
      : "") +
    (workerRecords.some((record) => record?.blocked === true)
      ? ` (blocked ${workerRecords.filter((record) => record?.blocked === true).length})`
      : "");
  // The CPU gate's live state: a human asking "why is nothing starting?" sees
  // the reading and the threshold on the same line as the rest of the verdict.
  const cpuLine =
    `cpu ${report.host.cpu_pct === null ? UNKNOWN_VALUE : `${Math.round(report.host.cpu_pct)}%`}` +
    ` (pause at ${report.host.cpu_pause_pct}%)` +
    (report.host.cpu_paused ? " — paused" : "");
  const diskGateSummary =
    `pause < ${report.host.disk_pause_free_gb} GB, resume >= ${report.host.disk_resume_free_gb} GB` +
    (report.host.disk_paused ? " — paused" : "");
  const diskLine = `${formatHostDiskSummary(report.host)} · ${diskGateSummary}`;
  return [
    `supervisor: ${report.verdict}`,
    `  platform:  ${report.platform} (~/${AGENT_DIRS[report.platform] ?? report.platform})`,
    `  scan set:  ${report.agents.length > 0 ? report.agents.join(",") : "(none)"}`,
    ...(Array.isArray(report.roles) ? report.roles.map((line) => `  ${line}`) : []),
    `  pool:      ${pool}`,
    `  host:      ${cpuLine}`,
    `  disk:      ${diskLine}`,
    `  health:    ${healthLine}`,
    ...((report.orphaned_children?.total ?? 0) > 0
      ? [
          `  orphans:   ${report.orphaned_children.total} orphaned/leaked child process(es) ` +
            `(leaked ${report.orphaned_children.leaked.length}, untracked ${report.orphaned_children.untracked.length})`,
        ]
      : []),
    ...((report.orphaned_children?.leaked_processes ?? 0) > 0
      ? [
          `  leaked:    leaked processes: ${report.orphaned_children.leaked_processes} ` +
            `(live children ${report.orphaned_children.live_children ?? 0}, ` +
            `running sessions ${report.orphaned_children.running_sessions ?? 0})`,
        ]
      : []),
    ...(workerRecords.length > 0 ? [`  sessions:  ${workerLine}`] : []),
    `  continue:  ${report.continue.oneShot ? `one-shot pid ${report.continue.oneShot.pid}` : "idle"}`,
    `  subscribe: ${report.subscribe.live ? `running (pid ${report.subscribe.pid})` : "not running"}`,
    `  units:     ${units}`,
    ...(report.sessionStarted === null
      ? []
      : [`  session:   started pid ${report.sessionStarted.poolPid}${report.sessionStarted.live ? "" : " (gone)"}`]),
  ].join("\n");
}

/**
 * @param {string[]} argv
 * @param {NodeJS.ProcessEnv} [env]
 * @param {object} [deps]
 * @returns {Promise<number>}
 */
export async function main(argv, env = process.env, deps = {}, io = {}) {
  const writeOut = io.out ?? ((text) => process.stdout.write(text));
  const writeErr = io.err ?? ((text) => process.stderr.write(text));
  const own = new Set(["--json", "--take-over", "--stop"]);
  const flags = argv.filter((arg) => own.has(arg));
  const rest = argv.filter((arg) => !own.has(arg));
  if (flags.includes("--take-over") && flags.includes("--stop")) {
    writeErr("status: choose one of --take-over or --stop\n");
    return CLI_EXIT.VALIDATION;  }

  let opts;
  try {
    opts = parseArgs(rest, env);
  } catch (error) {
    writeErr(`status: ${error.message}\n`);
    return CLI_EXIT.VALIDATION;  }
  if (opts.help) {
    writeOut(`${USAGE}\n`);
    return 0;
  }

  const json = flags.includes("--json");
  const emit = (value, human) => {
    writeOut(json ? `${JSON.stringify(value, null, 2)}\n` : `${human}\n`);
  };

  if (flags.includes("--take-over")) {
    const result = await takeOver(opts, deps);
    emit(
      result,
      result.ok
        ? `supervisor: started pool pid ${result.poolPid} (external control)\n  log: ${result.log}\n  stop: ${result.stop}`
        : `supervisor: takeover refused — ${result.reason}`,
    );
    return result.ok ? 0 : 1;
  }
  if (flags.includes("--stop")) {
    const result = await stopSupervisor(opts, deps);
    emit(
      result,
      result.ok
        ? `supervisor: stopped pool pid ${result.poolPid}${result.already ? " (already gone)" : ""}`
        : `supervisor: not stopped — ${result.reason}`,
    );
    return result.ok ? 0 : 1;
  }

  const report = probeSupervisor(opts, {
    ...deps,
    env: deps.env ?? env,
    // TP-0278 — one short-window reading for the report. A caller that already
    // has a reading (or a test that must not touch the real CPU) injects
    // `deps.cpuPct`; `undefined` means "sample now".
    cpuPct: deps.cpuPct !== undefined ? deps.cpuPct : await sampleCpuPctMs(),
  });
  emit(report, humanReport(report));
  return 0;
}

if (isEntryPoint(import.meta.url)) {
  installEntryCrashGuard("status");
  main(process.argv.slice(2)).then((code) => process.exit(code));
}
