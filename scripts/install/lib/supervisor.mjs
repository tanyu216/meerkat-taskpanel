#!/usr/bin/env node
/**
 * The `meerkat-director` supervisor's **enable / disable / status** actions, plus the
 * installer-only `restart-if-changed` (an `INTERNAL_ACTIONS` member, not part of the
 * documented user surface).
 *
 * `install.sh` writes the loop's scheduling units and, by default, stops there: it prints
 * the load command and never starts a daemon. `restart-if-changed` is not a start: when the
 * server target replaced the tree under a running supervisor, it re-runs the loaded
 * `session`/`subscribe` units (`kickstart -k` / `systemctl --user restart`) and leaves a
 * stopped unit, and the two one-shot timers, untouched. This module is the one deliberate exception
 * — the opt-in path the contract fixes in `docs/scheduling.md` §"Enabling the supervisor
 * (opt-in)" — run by `scripts/install/lib/orchestrator.mjs` for each loop agent kind when the user asked
 * for it (`--supervisor=enable|disable|status`, `MEERKAT_TASKPANEL_SUPERVISOR`, or a `y`
 * to the one-time TTY question, whose default is **N**).
 *
 * One mechanism per agent kind, chosen by `--scheduler` (default `auto`: launchd on macOS,
 * systemd `--user` on Linux, cron anywhere else). Every action is **idempotent**: a repeat
 * enable never loads a unit twice, and disabling something that is not loaded is a no-op.
 * "Never twice" is not "never again": a unit already loaded with a **different definition**
 * is booted out and bootstrapped again, because a loaded unit keeps the flags it was read
 * with (a stale `--agent` outranks the per-kind config forever). An unchanged unit is left
 * alone; one that cannot be compared is left alone *and reported*.
 * Enabling a mechanism takes down any *other* one already loaded for the same agent kind first —
 * the contract's "never leave two loaded", which also means this module only ever touches
 * the units it names (its own labels, its own unit files, its own cron marker block).
 *
 * Each mechanism's commands are assembled as **data** (`supervisorPlan`) rather than run
 * inline, so both platforms' plans are readable against the docs and testable on either
 * platform with the service manager faked on PATH — the `taskd-guard.mjs` precedent, which
 * also supplies `runStep` (runs one step, reporting a missing binary as a plain failure)
 * and `systemdUserDir` (where a `systemd --user` unit must live; never restated here).
 *
 * Node builtins only; no network, no dependencies.
 */

import { spawnSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join, resolve, win32 } from "node:path";
import { fileURLToPath } from "node:url";

import { LOOP_ACTOR_KINDS } from "../../../src/foundation/actor-kinds.mjs";
import { AGENT_DIRS, resolveKindConfigPath } from "../../../src/foundation/agent-paths.mjs";
import { loadRoles } from "../../../src/foundation/roles.mjs";
import { effectiveScanAgents } from "../../../src/orchestrator/options.mjs";
import {
  POOL_VERDICT,
  QUEUE_FILES,
  QUEUE_KIND,
  QUEUE_STATUS,
  poolVerdict,
} from "../../../src/foundation/loop-state.mjs";

import { runStep, systemdUserDir } from "./taskd-guard.mjs";
import {
  hasLegacyState,
  liveHolders,
  migrateLoopState,
  recordLegacyLoopIds,
  selectLegacySource,
} from "./state-dir-migration.mjs";
import { unitPath } from "./unit-path.mjs";

/** The three actions of the single entry point. */
export const ACTIONS = Object.freeze(["enable", "disable", "status"]);
/**
 * Actions the installer drives, never the operator: the machine view, and the
 * restart an install runs when it replaced the tree under a live supervisor.
 * Kept out of `ACTIONS` because that list is the documented user surface.
 */
export const INTERNAL_ACTIONS = Object.freeze(["machine-status", "restart-if-changed", "relocate-state"]);
/** The mechanisms `--scheduler` may name, plus `auto` (this platform's one). */
export const SCHEDULERS = Object.freeze(["auto", "launchd", "systemd", "cron", "schtasks"]);
/**
 * Actions that start, stop or reload a job in the **machine's** service domain. None of
 * them may run from an install root that is not the login user's home (TP-0541).
 */
const GUARDED_ACTIONS = new Set(["enable", "disable", "restart-if-changed"]);
/** The actor kinds that run the supervisor. */
export const LOOP_KINDS = LOOP_ACTOR_KINDS;
/** Every systemd user unit the loop installs — copied before `daemon-reload`. */
export const SYSTEMD_UNITS = Object.freeze([
  "meerkat-taskpanel-ping.service",
  "meerkat-taskpanel-ping.timer",
  "meerkat-taskpanel-continue.service",
  "meerkat-taskpanel-continue.timer",
  "meerkat-taskpanel-subscribe.service",
  "meerkat-taskpanel-session.service",
]);
/** The timers `enable --now` / `disable --now` act on. */
export const SYSTEMD_TIMERS = Object.freeze([
  "meerkat-taskpanel-ping.timer",
  "meerkat-taskpanel-continue.timer",
]);
/**
 * The long-lived services beside the two timers: the resident session pool (the
 * dispatcher) and the optional event subscriber.
 */
export const SYSTEMD_SERVICES = Object.freeze([
  "meerkat-taskpanel-session.service",
  "meerkat-taskpanel-subscribe.service",
]);
/**
 * The loop's resident pool, its two clocks and the optional event daemon, in
 * write/bootstrap order. The pool comes first: the continue turn enqueues its
 * judgment turn for the pool, and a timer that fires before the pool exists
 * would fall back to "no resident — dispatch paused".
 */
export const KINDS = Object.freeze(["session", "ping", "continue", "subscribe"]);

/** Is `pid` a live process? `EPERM` means it exists and belongs to someone else. */
function pidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err?.code === "EPERM";
  }
}

/** One `KEY=value` from the per-kind config, or `null`. */
function agentConfigValue(path, key) {
  try {
    const lines = readFileSync(path, "utf8").split("\n");
    for (let index = lines.length - 1; index >= 0; index -= 1) {
      const line = lines[index].trim();
      if (!line.startsWith(`${key}=`)) continue;
      return line.slice(key.length + 1).trim();
    }
  } catch {
    // No config file yet.
  }
  return null;
}

/**
 * The scan set one agent kind's loop will actually use: every role skill
 * discovered under the install's agent kinds, in the worker or reviewer lane.
 *
 * There is no scan-set key and no reviewer key any more, so this reads the
 * target home rather than the per-kind config — the same discovery the loop
 * performs at runtime. `none` is the finding: no role skill is installed, so
 * nothing can be claimed.
 *
 * @param {string} path the per-kind config (`<program root>/.env.<kind>`)
 * @param {{home?: string|null, actorKind?: string|null}} [options]
 * @returns {{agents: string[], source: "discovered"|"none"}}
 */
export function scanSetFromConfig(path, options = {}) {
  let roleSet = null;
  try {
    roleSet = loadRoles({
      home: options.home ?? null,
      primaryKind: options.actorKind ?? null,
      explicitDir: agentConfigValue(path, "MEERKAT_TASKPANEL_ROLES_DIR"),
    });
  } catch {
    // Discovery is deliberately soft; an unreadable tree means no roles.
  }
  const agents = effectiveScanAgents({ roleSet });
  return agents.length > 0 ? { agents, source: "discovered" } : { agents: [], source: "none" };
}

/**
 * The resident pool's runtime state, for `--supervisor=status`. Best effort: a
 * missing or unreadable file reads as "not running", never as a failure.
 *
 * @param {string} stateDir the directory holding `sessions.state.json` etc.
 * @param {{isAlive?: (pid: number) => boolean, now?: () => number}} [options]
 * @returns {{live: boolean, verdict: string, pid: number|null, heartbeatAgeMs: number|null,
 *            runningSessions: number, cardsQueued: number, reason: string}}
 */
export function poolReport(stateDir, options = {}) {
  const isAlive = options.isAlive ?? pidAlive;
  const now = options.now ?? Date.now;
  const readJson = (name) => {
    try {
      return JSON.parse(readFileSync(join(stateDir, name), "utf8"));
    } catch {
      return null;
    }
  };
  // The state-file names and the live-status set come from the loop itself: a
  // status line that re-derives either drifts the moment the pool adds one.
  const sessions = readJson(QUEUE_FILES.sessions);
  const cards = readJson(QUEUE_FILES.cards);
  // A running card session is the pool's real load: worker and reviewer alike.
  const runningSessions = Object.values(
    sessions?.projects !== null && typeof sessions?.projects === "object" ? sessions.projects : {},
  ).filter((record) => String(record?.status ?? "") === "running").length;
  const cardsQueued = Array.isArray(cards?.cards)
    ? cards.cards.filter(
        (row) =>
          (row?.status === QUEUE_STATUS.PENDING || row?.status === QUEUE_STATUS.PROCESSING) &&
          // A question row is a director decision row, not a queued handoff.
          String(row?.queue_kind ?? QUEUE_KIND.HANDOFF) === QUEUE_KIND.HANDOFF,
      ).length
    : 0;
  if (sessions === null || typeof sessions !== "object") {
    return {
      live: false,
      verdict: POOL_VERDICT.GONE,
      pid: null,
      heartbeatAgeMs: null,
      runningSessions,
      cardsQueued,
      reason: "no session state",
    };
  }
  const pid = Number.isInteger(sessions.poolPid) ? sessions.poolPid : null;
  const beat = Date.parse(String(sessions.heartbeatAt ?? ""));
  const heartbeatAgeMs = Number.isFinite(beat) ? Math.max(0, now() - beat) : null;
  // The one shared verdict: `live` is `verdict !== "gone"`, so an unresponsive
  // or wedged pool is still a pool and this report never calls it absent.
  const verdict = poolVerdict({
    poolPid: pid,
    poolPidStart: sessions.poolPidStart ?? null,
    phase: sessions.phase,
    startStartedAt: sessions.startStartedAt ?? null,
    heartbeatAt: sessions.heartbeatAt ?? null,
    isAlive,
    now,
  });
  return {
    live: verdict.live,
    verdict: verdict.verdict,
    pid,
    heartbeatAgeMs,
    runningSessions,
    cardsQueued,
    reason: verdict.reason ?? "",
  };
}

/**
 * The event subscriber's runtime state, for `--supervisor=status`. Best effort:
 * a missing or unreadable file reads as "not running", never as a failure.
 *
 * `unitLoaded` is the mechanism probe's answer; it distinguishes "the process
 * died" from "the unit was never loaded" in the printed verdict.
 *
 * @param {string} stateDir the directory holding `subscribe.state.json`
 * @param {{scheduler?: string, isAlive?: (pid: number) => boolean, now?: () => number,
 *          unitLoaded?: boolean|null}} [options]
 */
export function subscribeReport(stateDir, options = {}) {
  const scheduler = options.scheduler;
  if (scheduler === "cron") {
    return { state: "unavailable", reason: "scheduler=cron has no long-lived process" };
  }
  const isAlive = options.isAlive ?? pidAlive;
  const now = options.now ?? Date.now;
  const unitLoaded = options.unitLoaded;
  let file = null;
  try {
    file = JSON.parse(readFileSync(join(stateDir, "subscribe.state.json"), "utf8"));
  } catch {
    file = null;
  }
  if (!file || typeof file !== "object" || file.version !== 1) return { state: "missing", unitLoaded };
  const pid = Number.isInteger(file.pid) ? file.pid : null;
  if (pid === null || !isAlive(pid)) return { state: "dead", pid, unitLoaded };
  const dispatchEnabled = file.dispatchEnabled !== false;
  if (file.nextAttemptAt) {
    const next = Date.parse(String(file.nextAttemptAt));
    return {
      state: "reconnecting",
      pid,
      reconnects: Number.isInteger(file.reconnects) ? file.reconnects : 0,
      nextInMs: Number.isFinite(next) ? Math.max(0, next - now()) : null,
      lastError: typeof file.lastError === "string" ? file.lastError : null,
      lastErrorAt: typeof file.lastErrorAt === "string" ? file.lastErrorAt : null,
      dispatchEnabled,
    };
  }
  if (!file.connectedAt) return { state: "starting", pid, dispatchEnabled };
  return {
    state: "streaming",
    pid,
    connectedAt: file.connectedAt,
    lastEventAt: typeof file.lastEventAt === "string" ? file.lastEventAt : null,
    lastEventId: Number.isInteger(file.lastEventId) ? file.lastEventId : null,
    reconnects: Number.isInteger(file.reconnects) ? file.reconnects : 0,
    dispatchEnabled,
  };
}

/** The one-line verdict `--supervisor=status` prints for the subscriber. */
export function subscribeStatusLine(report, now = Date.now) {
  const at = typeof now === "function" ? now() : now;
  const prefix = "supervisor:   subscribe: ";
  const dispatch =
    report.dispatchEnabled === false
      ? "dispatch off (--continue=no or --event-continue=no)"
      : "dispatch on";
  const since = (iso) => {
    const at0 = Date.parse(String(iso ?? ""));
    if (!Number.isFinite(at0)) return null;
    const ms = Math.max(0, at - at0);
    if (ms < 60_000) return `${Math.round(ms / 1000)}s ago`;
    if (ms < 3_600_000) return `${Math.round(ms / 60_000)}m ago`;
    return `${Math.round(ms / 3_600_000)}h ago`;
  };
  const unitNote = report.unitLoaded === false ? "; unit not loaded" : "";
  switch (report.state) {
    case "unavailable":
      return `${prefix}not available (${report.reason})`;
    case "missing":
      return `${prefix}not running (no subscribe state${unitNote})`;
    case "dead":
      return `${prefix}not running (pid ${report.pid} is gone${unitNote})`;
    case "starting":
      return `${prefix}running (starting; pid ${report.pid}, no connection yet, ${dispatch})`;
    case "reconnecting": {
      const parts = [`pid ${report.pid}`, `attempt ${report.reconnects}`];
      if (report.nextInMs !== null) parts.push(`next in ${Math.max(0, Math.round(report.nextInMs / 1000))}s`);
      if (report.lastError) {
        const ago = since(report.lastErrorAt);
        parts.push(`last error${ago === null ? "" : ` ${ago}`}: ${report.lastError}`);
      }
      return `${prefix}running (reconnecting; ${parts.join(", ")})`;
    }
    case "streaming": {
      const parts = [`pid ${report.pid}`, `connected ${since(report.connectedAt) ?? "unknown"}`];
      if (report.lastEventAt) parts.push(`last event ${since(report.lastEventAt)}`);
      if (report.lastEventId !== null) parts.push(`id ${report.lastEventId}`);
      parts.push(`reconnects ${report.reconnects}`, dispatch);
      return `${prefix}running (streaming; ${parts.join(", ")})`;
    }
    default:
      return `${prefix}unknown (${report.state})`;
  }
}

/**
 * The launchd label / systemd-name stem for one agent kind — `com.meerkat-taskpanel.<agent>.<actor-kind>`.
 *
 * @param {string} agent
 * @param {string} actorKind
 */
export function supervisorBase(agent, actorKind) {
  return `com.meerkat-taskpanel.${agent}.${actorKind}`;
}

/**
 * The launchd Label of one tick, exactly as the installer's unit template renders it
 * (`com.meerkat-taskpanel.{{AGENT}}.{{ACTOR_KIND}}.{{poll|patrol}}`).
 *
 * @param {string} agent
 * @param {string} actorKind
 * @param {string} unit
 */
export function supervisorLabel(agent, actorKind, unit) {
  return `${supervisorBase(agent, actorKind)}.${unit}`;
}

/**
 * The Windows Task Scheduler task-name stem for one agent kind —
 * `MeerkatTaskPanel.<agent>.<actor-kind>`. Flat root-folder names avoid
 * Task Scheduler subfolder creation permissions so standard users need no UAC.
 *
 * @param {string} agent
 * @param {string} actorKind
 */
export function supervisorSchtaskBase(agent, actorKind) {
  return `MeerkatTaskPanel.${agent}.${actorKind}`;
}

/**
 * The Windows Task Scheduler task name for one supervisor unit
 * (`MeerkatTaskPanel.<agent>.<actor-kind>.<session|ping|continue|subscribe>`).
 *
 * @param {string} agent
 * @param {string} actorKind
 * @param {string} unit
 */
export function supervisorSchtaskName(agent, actorKind, unit) {
  return `${supervisorSchtaskBase(agent, actorKind)}.${unit}`;
}

/**
 * Convert an interval in seconds to a Windows Task Scheduler ISO-8601 duration
 * (`PT1M`, `PT10M`, `PT90S`). Task Scheduler enforces a 1-minute repetition floor.
 *
 * @param {number|string} seconds
 * @param {{minSeconds?: number}} [options]
 * @returns {string}
 */
export function isoDurationFromSeconds(seconds, options = {}) {
  const minSeconds = Number.isFinite(options.minSeconds) && options.minSeconds > 0 ? options.minSeconds : 60;
  const parsed = Number.parseInt(String(seconds ?? ""), 10);
  const clamped = Number.isFinite(parsed) && parsed > 0 ? Math.max(minSeconds, parsed) : minSeconds;
  if (clamped % 3600 === 0) return `PT${clamped / 3600}H`;
  if (clamped % 60 === 0) return `PT${clamped / 60}M`;
  return `PT${clamped}S`;
}

/**
 * `auto` means this platform's native mechanism; anything else is taken verbatim.
 *
 * @param {string} requested
 * @param {string} platform
 * @returns {string}
 */
export function resolveScheduler(requested, platform) {
  if (requested !== undefined && requested !== null && requested !== "" && requested !== "auto") {
    return requested;
  }
  if (platform === "darwin") return "launchd";
  if (platform === "linux") return "systemd";
  if (platform === "win32") return "schtasks";
  return "cron";
}

/**
 * The login user's home as the operating system's **account database** has it, for `uid`
 * (or the Windows user profile on `win32`).
 *
 * Never `$HOME`: an install may be pointed at a temporary or alternate home by its caller,
 * and the supervisor's service domain is the *login user's* — a launchd label is global
 * inside `gui/<uid>`, `systemd --user` and the user's crontab are the login session's,
 * and Windows Task Scheduler tasks belong to the current logon session.
 * `null` when the machine cannot answer; the caller fails closed.
 *
 * @param {{platform?: string, uid?: number|null, env?: NodeJS.ProcessEnv, homedir?: () => string, run?: typeof spawnSync}} [options]
 * @returns {string|null}
 */
export function realLoginHome(options = {}) {
  const platform = options.platform ?? process.platform;
  if (platform === "win32") {
    const env = options.env ?? process.env;
    const profile = typeof env.USERPROFILE === "string" ? env.USERPROFILE.trim() : "";
    if (profile !== "") return profile;
    const homeDrive = typeof env.HOMEDRIVE === "string" ? env.HOMEDRIVE.trim() : "";
    const homePath = typeof env.HOMEPATH === "string" ? env.HOMEPATH.trim() : "";
    if (homeDrive !== "" && homePath !== "") return `${homeDrive}${homePath}`;
    const readHome = typeof options.homedir === "function" ? options.homedir : homedir;
    try {
      const fallback = readHome();
      return typeof fallback === "string" && fallback.trim() !== "" ? fallback.trim() : null;
    } catch {
      return null;
    }
  }
  const uid = options.uid ?? process.getuid?.() ?? null;
  const run = options.run ?? spawnSync;
  if (uid === null) return null;
  if (platform === "darwin") {
    // macOS has no getent: the short name first, then the record's home field.
    const who = runStep({ command: "id", args: ["-un"] }, run);
    const user = who.stdout.trim();
    if (!who.ok || user === "") return null;
    const record = runStep(
      { command: "dscl", args: [".", "-read", `/Users/${user}`, "NFSHomeDirectory"] },
      run,
    );
    if (!record.ok) return null;
    const match = /NFSHomeDirectory:\s*(.+)/.exec(record.stdout);
    return match ? match[1].trim() : null;
  }
  // Linux and the other POSIX systems with glibc: the passwd entry for the uid.
  const entry = runStep({ command: "getent", args: ["passwd", String(uid)] }, run);
  if (!entry.ok) return null;
  const fields = entry.stdout.trim().split(":");
  return fields.length >= 6 && fields[5] !== "" ? fields[5] : null;
}

/**
 * May supervisor actions run from `installRoot`?
 *
 * Allowed only when the root **is** the login user's home as the account database reports
 * it — or when the operator passed the explicit switch, which exists for a machine whose
 * login home deliberately lives elsewhere. An unresolved account record refuses rather
 * than guesses: this gate exists because getting it wrong takes the real loop down.
 *
 * @param {{installRoot?: string|null, realHome?: string|null, allowNonLogin?: boolean, platform?: string}} options
 * @returns {{allowed: boolean, reason: string}}
 */
export function installRootVerdict({ installRoot, realHome, allowNonLogin = false, platform = process.platform }) {
  if (allowNonLogin) return { allowed: true, reason: "" };
  const resolveForPlatform = platform === "win32" ? win32.resolve : resolve;
  const root =
    typeof installRoot === "string" && installRoot.trim() !== "" ? resolveForPlatform(installRoot.trim()) : null;
  if (root === null) {
    return { allowed: false, reason: "the install root could not be determined" };
  }
  if (typeof realHome !== "string" || realHome.trim() === "") {
    return { allowed: false, reason: "the login user's home could not be resolved from the account database" };
  }
  const home = resolveForPlatform(realHome.trim());
  const same = platform === "win32" ? home.toLowerCase() === root.toLowerCase() : home === root;
  if (!same) {
    return { allowed: false, reason: `the install root ${root} is not the login user's home ${home}` };
  }
  return { allowed: true, reason: "" };
}

/**
 * The lines an action prints when the login-home guard refuses it: what was not done, why
 * the service domain is not this install's to touch, and the two safe ways forward.
 *
 * @param {ReturnType<typeof supervisorPaths>} paths
 * @param {string} action
 * @param {{reason: string}} verdict
 * @returns {string[]}
 */
function loginHomeRefusalLines(paths, action, verdict) {
  const verb = action === "disable" ? "disabled" : action === "restart-if-changed" ? "restarted" : "enabled";
  return [
    `supervisor: not ${verb} (kind=${paths.actorKind}) — ${verdict.reason}`,
    "supervisor:   the service domain is the login user's and machine-wide (a launchd label is global inside gui/<uid>,",
    "supervisor:   systemd --user and the user's crontab are the login session's), so an install from a temporary,",
    "supervisor:   alternate or overridden home would stop, replace or reload the real supervisor carrying the same label",
    "supervisor:   nothing was started or stopped — install under the login home, or pass",
    "supervisor:   --supervisor-allow-non-login-home only when this root really is that home",
  ];
}

/**
 * Derive the install root (`<home>`) from an agent directory (`<home>/<agent-dir>`),
 * accounting for multi-segment dirs such as `.gemini/config`.
 */
function installHomeFor(agentBase, actorKind) {
  const rel = AGENT_DIRS[actorKind];
  if (typeof rel !== "string" || rel === "") return dirname(agentBase);
  const depth = rel.split("/").filter(Boolean).length;
  let dir = agentBase;
  for (let i = 0; i < depth; i += 1) dir = dirname(dir);
  return dir;
}

/**
 * Every path and name the action needs, from the agent kind's own directory (`<home>/<agent-dir>`,
 * e.g. `~/.claude`). Pure arithmetic — nothing is created here.
 *
 * @param {{agentBase: string, agent: string, actorKind: string, env?: NodeJS.ProcessEnv,
 *          home?: string, config?: string|null}} options
 */
export function supervisorPaths(options) {
  const agentBase = resolve(options.agentBase);
  const env = options.env ?? process.env;
  const home = options.home ?? homedir();
  const agentDir = AGENT_DIRS[options.actorKind] ?? basename(agentBase);
  const installHome = installHomeFor(agentBase, options.actorKind);

  const config = options.config
    ? resolve(options.config)
    : resolveKindConfigPath({ actorKind: options.actorKind, env });
  // The installer's config root, where the one loop log lives. `TP_CONFIG_DIR` is the
  // shell's own resolution (`MEERKAT_TASKPANEL_CONFIG_DIR` -> `MEERKAT_TASKPANEL_REPO` ->
  // the checkout); the JS `resolveConfigDir` does not reproduce it — it ignores
  // `MEERKAT_TASKPANEL_REPO`, so for a combined install it would name the source checkout.
  // `dirname(config)` is the same root by construction when the shell's answer is absent.
  const configRoot = env.TP_CONFIG_DIR || (typeof config === "string" ? dirname(config) : agentBase);

  return {
    agentBase,
    agentDir,
    installHome,
    agent: options.agent,
    actorKind: options.actorKind,
    env,
    home,
    configRoot,
    // The pre-migration state directory; the read probes fall back to it and the
    // relocation action uses it as its source.
    loopDir: join(agentBase, "meerkat-taskpanel"),
    legacyStateDir:
      options.legacyStateDir !== undefined
        ? resolve(options.legacyStateDir)
        : join(agentBase, "meerkat-taskpanel"),
    // Whether the operator named a source other than the per-kind default. The
    // installer always passes the default, so comparing (not mere presence) is
    // what keeps the cross-kind scan available.
    legacyStateDirGiven:
      options.legacyStateDir !== undefined &&
      resolve(options.legacyStateDir) !== resolve(join(agentBase, "meerkat-taskpanel")),
    // The loop is `taskctl run`, shipped by the runtime tree. `install.sh` exports
    // `TP_CLI` (the CLI entry) so the cron preview matches the rendered unit; without
    // it the agent-local shim is the honest fallback (it needs no interpreter).
    cli: env.TP_CLI || join(agentBase, "bin", "taskctl"),
    cliNeedsNode: typeof env.TP_CLI === "string" && env.TP_CLI !== "",
    // One state directory per board installation, at the config root. `TP_STATE_DIR`
    // is the installer's explicit override (persisted in the per-kind config when it
    // differs from the default).
    stateDir:
      options.stateDir !== undefined
        ? resolve(options.stateDir)
        : typeof env.TP_STATE_DIR === "string" && env.TP_STATE_DIR.trim() !== ""
          ? resolve(env.TP_STATE_DIR)
          : join(configRoot, "loop"),
    // One log for every actor kind, at the config root.
    log: join(configRoot, "logs", "supervisor.log"),
    config,
    legacyConfig: join(agentBase, "meerkat-taskpanel.env"),
    launchd: KINDS.map((kind) => ({
      kind,
      label: supervisorLabel(options.agent, options.actorKind, kind),
      plist: join(agentBase, "scheduling", "launchd", `com.meerkat-taskpanel.${kind}.plist`),
    })),
    schtasks: KINDS.map((kind) => ({
      kind,
      taskName: supervisorSchtaskName(options.agent, options.actorKind, kind),
      xml: join(agentBase, "scheduling", "schtasks", `meerkat-taskpanel-${kind}.xml`),
    })),
    systemdSrcDir: join(agentBase, "scheduling", "systemd"),
    systemdUnitDir: systemdUserDir(env, home),
    cronFile: join(agentBase, "scheduling", "cron", "meerkat-taskpanel.cron"),
    // The marker key the docs name — `~/.claude`, the agent *directory*, so each agent kind gets
    // its own block and the three never collide.
    marker: `~/${agentDir}`,
  };
}

// ---------------------------------------------------------------------------
// The cron managed block — the idempotency key (cron has no other "enabled" state)
// ---------------------------------------------------------------------------

/** The begin/end marker pair for one agent kind's block. */
export function cronMarkers(marker) {
  return {
    begin: `# >>> meerkat-taskpanel (${marker}) >>>`,
    end: `# <<< meerkat-taskpanel (${marker}) <<<`,
  };
}

/**
 * Remove a marker block from crontab text. A half-written block (one marker missing)
 * is left **untouched** — swallowing the rest of a user's crontab would be worse than
 * not finding the block.
 *
 * @param {string} text
 * @param {string} begin
 * @param {string} end
 * @returns {{text: string, found: boolean}}
 */
export function stripBlock(text, begin, end) {
  const lines = text.split("\n");
  const start = lines.findIndex((line) => line.trim() === begin);
  const stop = lines.findIndex((line) => line.trim() === end);
  if (start === -1 || stop < start) return { text, found: false };
  return { text: [...lines.slice(0, start), ...lines.slice(stop + 1)].join("\n"), found: true };
}

/**
 * The cron lines the block carries: the *rendered* unit the installer wrote (so the
 * enable path and the manual `crontab <file>` path can never drift apart), else — in a
 * `--dry-run`, where nothing has been written yet — the same lines built from the paths
 * the units name.
 *
 * "The same lines" includes the `PATH=` setting line and the absolute interpreter
 * (T-20261014-020103-2): a preview that showed `/usr/bin/env node` would be advertising
 * the line the unit no longer carries. `install.sh` exports `TP_NODE` /
 * `TP_UNIT_PATH_CRON` before it calls this, so the preview and the written file are the
 * same bytes; the fallbacks below exist for a caller that has neither (a test).
 *
 * @param {ReturnType<typeof supervisorPaths>} paths
 * @returns {string[]}
 */
export function cronContentLines(paths) {
  if (existsSync(paths.cronFile)) {
    const lines = readFileSync(paths.cronFile, "utf8")
      .split("\n")
      .map((line) => line.trimEnd())
      .filter((line) => line.trim() !== "" && !line.trimStart().startsWith("#"));
    if (lines.length > 0) return lines;
  }

  const env = paths.env ?? {};
  const node = env.TP_NODE || process.execPath;
  const cronPath = env.TP_UNIT_PATH_CRON || unitPath(dirname(node), { scheduler: "cron" });

  // The unit runs `taskctl run …`; a bare shim needs no interpreter, a `.mjs`
  // entry is named through the pinned node above. The continue turn runs
  // patrol + workflow, so it carries the alert notifier the units point at
  // (`TP_NOTIFY`, exported beside the rest); ping emits no alerts.
  const line = (schedule, once, notify) =>
    [
      schedule,
      ...(paths.cliNeedsNode ? [node, paths.cli] : [paths.cli]),
      "run",
      once,
      `--actor-kind ${paths.actorKind}`,
      // The loop's writer identity. A unit started by cron has no shell
      // `TASKCTL_AGENT` to inherit, so the flag is what keeps its writes attributable.
      `--agent ${paths.agent}`,
      `--log ${paths.log}`,
      `--state-dir ${paths.stateDir}`,
      ...(notify ? [`--notify ${notify}`] : []),
      ">/dev/null 2>&1",
    ].join(" ");
  const pingCron = env.TP_PING_CRON || "* * * * *";
  const continueCron = env.TP_CONTINUE_CRON || "*/10 * * * *";
  return [
    `PATH=${cronPath}`,
    line(pingCron, "--ping-once"),
    line(continueCron, "--continue-once", env.TP_NOTIFY),
  ];
}

/** The full cron block (markers + content lines). */
export function cronBlock(paths) {
  const { begin, end } = cronMarkers(paths.marker);
  return [begin, ...cronContentLines(paths), end].join("\n");
}

// ---------------------------------------------------------------------------
// The mechanisms — each one probes, enables and disables its own artefacts
// ---------------------------------------------------------------------------

/** First line of a command's stderr, for a one-line reason. */
function firstLine(text) {
  return (text ?? "").trim().split("\n")[0] ?? "";
}

/** launchd's way of saying "it is already there": an *idempotent success*, not an error. */
function launchdAlready(stderr) {
  return /already (bootstrapped|loaded|running)/i.test(stderr);
}

/** launchd's "no Aqua session" refusal — reported, never papered over with a fallback. */
function launchdNoSession(text) {
  return /input\/output error/i.test(text);
}

/** A synchronous pause — `Atomics.wait`, so no child process and no dependency. */
function settle(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

/** XML text as launchd reads it (`&amp;` and friends unescaped). */
function unescapeXml(text) {
  return text
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&amp;/g, "&");
}

/**
 * The `ProgramArguments` a plist declares — what a bootstrap would load *now*.
 *
 * `null` when the file cannot be read or carries no such array. Null is not empty:
 * an absent array means "cannot compare", and the caller must not read that as a
 * change (nor as a match).
 *
 * @param {string} plistPath
 * @returns {string[]|null}
 */
export function plistArguments(plistPath) {
  let text;
  try {
    text = readFileSync(plistPath, "utf8");
  } catch {
    return null;
  }
  const block = /<key>ProgramArguments<\/key>\s*<array>([\s\S]*?)<\/array>/.exec(text);
  if (block === null) return null;
  const args = [...block[1].matchAll(/<string>([\s\S]*?)<\/string>/g)].map((match) => unescapeXml(match[1]));
  return args.length > 0 ? args : null;
}

/**
 * The arguments `launchctl print` reports as loaded.
 *
 * This is the only place the *loaded* definition is visible: `print` answering at all
 * says "loaded", never "loaded from this file". `null` when the output carries no
 * block — an older format, not an empty definition.
 *
 * @param {string} printOutput
 * @returns {string[]|null}
 */
export function loadedArguments(printOutput) {
  const block = /^[ \t]*arguments = \{([\s\S]*?)^[ \t]*\}/m.exec(printOutput ?? "");
  if (block === null) return null;
  const args = block[1]
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line !== "");
  return args.length > 0 ? args : null;
}

/**
 * Does the job launchd is running match the unit file just written?
 *
 * Returns `"same"`, `"changed"` or `"unknown"`. Only `"changed"` may cause a reload:
 * a definition that cannot be compared is left exactly as it is, because guessing
 * here means restarting a live supervisor on a parse failure.
 *
 * @param {string} plistPath
 * @param {string} printOutput
 * @returns {"same"|"changed"|"unknown"}
 */
export function definitionDrift(plistPath, printOutput) {
  const rendered = plistArguments(plistPath);
  const loaded = loadedArguments(printOutput);
  if (rendered === null || loaded === null) return "unknown";
  if (rendered.length !== loaded.length) return "changed";
  return rendered.every((arg, index) => arg === loaded[index]) ? "same" : "changed";
}

/**
 * launchd (macOS).
 *
 * @param {{paths: ReturnType<typeof supervisorPaths>, uid: number|null, run: typeof spawnSync}} options
 */
export function launchdMechanism({ paths, uid, run }) {
  const domain = `gui/${uid}`;
  const jobId = (unit) => `${domain}/${unit.label}`;
  // `launchctl bootstrap` loads a job into the **current login session** only: launchd
  // re-reads `~/Library/LaunchAgents` at login and knows nothing about a plist that was
  // bootstrapped from the agent directory. Without this copy the loop is gone after the
  // next reboot (the outage this fixes), so every enabled unit is registered there too,
  // named by Label (one supervisor per machine; the file name must not collide across
  // kinds). `disable` removes what it registered.
  const launchAgentsDir = join(homedir(), "Library", "LaunchAgents");
  const loginPlist = (unit) => join(launchAgentsDir, `${unit.label}.plist`);

  /**
   * Boot out a set of jobs. `Could not find service` (and a machine with no
   * launchctl at all) means the job was not loaded: the documented idempotent
   * no-op, not a failure.
   */
  const takeDown = (units) => {
    let removed = false;
    for (const unit of units) {
      const outcome = runStep({ command: "launchctl", args: ["bootout", jobId(unit)] }, run);
      if (outcome.ok) {
        removed = true;
        continue;
      }
      if (outcome.missing || /could not find service|not found|no such process/i.test(outcome.stderr)) continue;
      return { ok: false, reason: `launchctl exited ${outcome.status}: ${firstLine(outcome.stderr)}` };
    }
    return { ok: true, already: !removed };
  };

  const probeUnits = (units) => {
    const states = units.map((unit) => ({
      unit: unit.label,
      loaded: runStep({ command: "launchctl", args: ["print", jobId(unit)] }, run).ok,
    }));
    return { loaded: states.every((state) => state.loaded), units: states };
  };

  /**
   * `launchctl bootstrap`, with the take-down race handled.
   *
   * `bootout` returns before the job is really gone, and a bootstrap inside that window
   * fails with "5: Input/output error" — the same text as a missing GUI session, so the
   * message cannot tell the two apart. Only a unit **this call itself took down** is
   * retried: a first load that answers this way is a real environment problem and is
   * reported, exactly as before.
   */
  const bootstrapUnit = (unit, afterBootout) => {
    let outcome = runStep({ command: "launchctl", args: ["bootstrap", domain, unit.plist] }, run);
    for (let attempt = 1; afterBootout && attempt <= 3; attempt++) {
      if (outcome.ok || launchdAlready(outcome.stderr) || !launchdNoSession(outcome.stderr)) return outcome;
      settle(500);
      outcome = runStep({ command: "launchctl", args: ["bootstrap", domain, unit.plist] }, run);
    }
    return outcome;
  };

  return {
    name: "launchd",
    unitsReport: `${supervisorBase(paths.agent, paths.actorKind)}.session,.ping,.continue,.subscribe`,

    plan() {
      return [
        `mkdir -p ${launchAgentsDir}`,
        ...paths.launchd.flatMap((unit) => [
          `cp ${unit.plist} ${loginPlist(unit)}`,
          `launchctl bootstrap ${domain} ${unit.plist}`,
        ]),
      ];
    },

    probe() {
      return probeUnits(paths.launchd);
    },

    enable() {
      let allAlready = true;
      const reloaded = [];
      const uncompared = [];
      // The login registration comes first: it is what makes the enable survive a
      // reboot, and it is refreshed even when the job is already loaded so a rewritten
      // unit does not leave a stale copy behind for the next login.
      try {
        mkdirSync(launchAgentsDir, { recursive: true });
        for (const unit of paths.launchd) copyFileSync(unit.plist, loginPlist(unit));
      } catch (err) {
        return { ok: false, reason: `could not register the units for login: ${err.message}` };
      }
      for (const unit of paths.launchd) {
        const printed = runStep({ command: "launchctl", args: ["print", jobId(unit)] }, run);
        if (printed.ok) {
          // A loaded job keeps the definition launchd read at bootstrap — a rewritten
          // plist is inert until the job is loaded again. That is how a unit ends up
          // running with an `--agent` flag the file no longer has, which outranks the
          // per-kind config forever. So compare, and reload only a real difference.
          const drift = definitionDrift(unit.plist, printed.stdout);
          if (drift === "same") continue;
          if (drift === "unknown") {
            // Cannot compare → do not touch a live job. Reported at the end.
            uncompared.push(unit.label);
            allAlready = false;
            continue;
          }
          const down = runStep({ command: "launchctl", args: ["bootout", jobId(unit)] }, run);
          if (
            !down.ok &&
            !down.missing &&
            !/could not find service|not found|no such process/i.test(down.stderr)
          ) {
            return { ok: false, reason: `launchctl bootout exited ${down.status}: ${firstLine(down.stderr)}` };
          }
          allAlready = false;
          reloaded.push(unit.label);
        } else {
          allAlready = false;
        }

        let outcome = bootstrapUnit(unit, reloaded.includes(unit.label));
        // The fallback is for a `bootstrap` this macOS does not have — **not** for a
        // refusal. A no-GUI-session error is reported below, exactly as the docs say it
        // must be ("the enable must not claim success on this").
        if (!outcome.ok && !launchdAlready(outcome.stderr) && !launchdNoSession(outcome.stderr)) {
          outcome = runStep({ command: "launchctl", args: ["load", "-w", unit.plist] }, run);
        }
        if (outcome.ok || launchdAlready(outcome.stderr)) continue;

        if (outcome.missing) return { ok: false, reason: "launchctl is not available on this machine" };
        if (launchdNoSession(outcome.stderr)) {
          return {
            ok: false,
            reason:
              "no GUI login session (bootstrap failed: 5: Input/output error) — retry from a GUI " +
              "session, or load it with `launchctl load -w`",
          };
        }
        return { ok: false, reason: `launchctl exited ${outcome.status}: ${firstLine(outcome.stderr)}` };
      }
      return { ok: true, already: allAlready, reloaded, uncompared };
    },

    disable() {
      const outcome = takeDown(paths.launchd);
      if (!outcome.ok) return outcome;
      // The login registration is part of the enabled state: a job that is not loaded
      // now would otherwise come back at the next login.
      for (const unit of paths.launchd) rmSync(loginPlist(unit), { force: true });
      return outcome;
    },

    /**
     * Re-run the **long-lived** units that are already loaded, after the code
     * they execute was replaced. A restart, never a load: an unloaded unit is
     * left alone (the operator decides when to start one), and the two timers
     * are skipped because they are one-shot and pick up the new code on their
     * next fire.
     */
    restartLoaded() {
      const restarted = [];
      for (const unit of paths.launchd) {
        if (unit.kind !== "session" && unit.kind !== "subscribe") continue;
        const printed = runStep({ command: "launchctl", args: ["print", jobId(unit)] }, run);
        if (!printed.ok) continue;
        // `kickstart -k` reuses the loaded ProgramArguments. If the rendered
        // definition changed (a relocated --state-dir, a changed flag), a
        // kickstart would keep writing the old path — reload it through
        // `enable` instead.
        if (definitionDrift(unit.plist, printed.stdout) === "changed") {
          return {
            ok: true,
            restarted: [],
            reason: "the loaded unit's definition changed (state dir or flags); run install.sh --supervisor=enable to reload it",
          };
        }
        const outcome = runStep({ command: "launchctl", args: ["kickstart", "-k", jobId(unit)] }, run);
        if (!outcome.ok) {
          return { ok: false, reason: `launchctl kickstart exited ${outcome.status}: ${firstLine(outcome.stderr)}` };
        }
        restarted.push(unit.kind);
      }
      return { ok: true, restarted };
    },
  };
}

/**
 * systemd `--user` (Linux). The units must be copied into the user unit directory **and**
 * reloaded before they can be enabled — the ordering the contract calls load-bearing.
 *
 * @param {{paths: ReturnType<typeof supervisorPaths>, run: typeof spawnSync}} options
 */
export function systemdMechanism({ paths, run }) {
  return {
    name: "systemd",
    unitsReport: [...SYSTEMD_TIMERS, ...SYSTEMD_SERVICES].join(","),

    plan() {
      return [
        `mkdir -p ${paths.systemdUnitDir}`,
        `cp ${paths.systemdSrcDir}/* ${paths.systemdUnitDir}/`,
        "systemctl --user daemon-reload",
        `systemctl --user enable --now ${[...SYSTEMD_TIMERS, ...SYSTEMD_SERVICES].join(" ")}`,
      ];
    },

    /**
     * Copy the units where systemd reads them, then reload — nothing works before this.
     *
     * `changed` reports whether any copied file differed from the installed one: an
     * enabled unit keeps running the `ExecStart` it started with, so a rewrite needs a
     * restart, and `daemon-reload` alone is not one.
     */
    install() {
      mkdirSync(paths.systemdUnitDir, { recursive: true });
      let changed = false;
      for (const name of SYSTEMD_UNITS) {
        const source = join(paths.systemdSrcDir, name);
        if (!existsSync(source)) continue;
        const dest = join(paths.systemdUnitDir, name);
        let same = false;
        try {
          same = readFileSync(dest, "utf8") === readFileSync(source, "utf8");
        } catch {
          same = false;
        }
        if (same) continue;
        copyFileSync(source, dest);
        changed = true;
      }
      return { ...runStep({ command: "systemctl", args: ["--user", "daemon-reload"] }, run), changed };
    },

    probe() {
      const states = [...SYSTEMD_TIMERS, ...SYSTEMD_SERVICES].map((unit) => ({
        unit,
        loaded: runStep({ command: "systemctl", args: ["--user", "is-enabled", unit] }, run).ok,
      }));
      return { loaded: states.every((state) => state.loaded), units: states };
    },

    disableTimers(timers) {
      const outcome = runStep(
        { command: "systemctl", args: ["--user", "disable", "--now", ...timers] },
        run,
      );
      if (outcome.ok) return { ok: true };
      if (outcome.missing) return { ok: true, already: true };
      if (/not found|no such file|does not exist/i.test(outcome.stderr)) return { ok: true, already: true };
      return { ok: false, reason: `systemctl exited ${outcome.status}: ${firstLine(outcome.stderr)}` };
    },

    enable() {
      const prepared = this.install();
      if (prepared.missing) return { ok: false, reason: "systemctl is not available on this machine" };

      const wasEnabled = this.probe().loaded;
      // Unchanged file + enabled = the idempotent no-op. A rewritten unit needs the
      // service restarted for systemd to read it; `daemon-reload` only re-reads files.
      if (wasEnabled && !prepared.changed) return { ok: true, already: true };
      if (wasEnabled) this.disableTimers([...SYSTEMD_TIMERS, ...SYSTEMD_SERVICES]);
      const outcome = runStep(
        { command: "systemctl", args: ["--user", "enable", "--now", ...SYSTEMD_TIMERS, ...SYSTEMD_SERVICES] },
        run,
      );
      if (outcome.ok) {
        return {
          ok: true,
          already: false,
          reloaded: wasEnabled ? [...SYSTEMD_TIMERS, ...SYSTEMD_SERVICES] : [],
          uncompared: [],
        };
      }

      if (/failed to connect to bus/i.test(outcome.stderr)) {
        return {
          ok: false,
          reason: "no user D-Bus session, so `systemd --user` is unavailable here — re-run with `--scheduler=cron`",
        };
      }
      if (outcome.missing) return { ok: false, reason: "systemctl is not available on this machine" };
      if (/not found|no such file|does not exist/i.test(outcome.stderr)) {
        return {
          ok: false,
          reason:
            `unit not found: copy it first — \`cp ${paths.systemdSrcDir}/* ` +
            `${paths.systemdUnitDir}/\` then \`systemctl --user daemon-reload\``,
        };
      }
      return { ok: false, reason: `systemctl exited ${outcome.status}: ${firstLine(outcome.stderr)}` };
    },

    disable() {
      // `is-enabled` first: `systemctl disable` is happy to be told to disable something
      // that was never enabled, and calling that "disabled" would overstate what happened.
      const wasEnabled = this.probe().loaded;
      const outcome = this.disableTimers([...SYSTEMD_TIMERS, ...SYSTEMD_SERVICES]);
      if (outcome.ok) return { ok: true, already: !wasEnabled };
      return outcome;
    },

    /** See `launchdMechanism.restartLoaded`: active services only, never the timers. */
    restartLoaded() {
      const sessionUnit = "meerkat-taskpanel-session.service";
      try {
        if (
          readFileSync(join(paths.systemdUnitDir, sessionUnit), "utf8") !==
          readFileSync(join(paths.systemdSrcDir, sessionUnit), "utf8")
        ) {
          return {
            ok: true,
            restarted: [],
            reason: "the installed unit changed (state dir or flags); run install.sh --supervisor=enable to reload it",
          };
        }
      } catch {
        // A missing installed/source unit falls through to the normal restart.
      }
      const active = SYSTEMD_SERVICES.filter(
        (unit) => runStep({ command: "systemctl", args: ["--user", "is-active", unit] }, run).ok,
      );
      if (active.length === 0) return { ok: true, restarted: [] };
      const outcome = runStep({ command: "systemctl", args: ["--user", "restart", ...active] }, run);
      if (!outcome.ok) return { ok: false, reason: `systemctl exited ${outcome.status}: ${firstLine(outcome.stderr)}` };
      return {
        ok: true,
        restarted: active.map((unit) => unit.replace(/^meerkat-taskpanel-/, "").replace(/\.service$/, "")),
      };
    },
  };
}

/**
 * cron (the portable fallback). The marker block **is** the enabled-state: there is no
 * other machine-readable flag, so enable replaces the block and disable strips it.
 *
 * @param {{paths: ReturnType<typeof supervisorPaths>, run: typeof spawnSync}} options
 */
export function cronMechanism({ paths, run }) {
  const { begin, end } = cronMarkers(paths.marker);

  const read = () => {
    const outcome = runStep({ command: "crontab", args: ["-l"] }, run);
    if (outcome.ok) return { ok: true, text: outcome.stdout };
    if (outcome.missing) return { ok: false, reason: "crontab is not available on this machine" };
    // `no crontab for <user>` is an empty crontab, not a failure (the documented case).
    if (/no crontab for/i.test(outcome.stderr)) return { ok: true, text: "" };
    return { ok: false, reason: `crontab -l exited ${outcome.status}: ${firstLine(outcome.stderr)}` };
  };

  const write = (text) => runStep({ command: "crontab", args: ["-"], input: text }, run);

  return {
    name: "cron",
    unitsReport: `crontab block (${paths.marker})`,

    plan() {
      return ["crontab - (replace the managed block with:)", ...cronBlock(paths).split("\n").map((l) => `  ${l}`)];
    },

    probe() {
      const current = read();
      if (!current.ok) return { loaded: false, units: [{ unit: paths.marker, loaded: false }] };
      const loaded = current.text.includes(begin) && current.text.includes(end);
      return { loaded, units: [{ unit: paths.marker, loaded }] };
    },

    enable() {
      const current = read();
      if (!current.ok) return { ok: false, reason: current.reason };

      const stripped = stripBlock(current.text, begin, end);
      // Only the trailing run of blank lines the strip left behind is dropped: anything
      // *inside* the table is the user's, and rewriting their crontab to reflow it would
      // be a change nobody asked for.
      const lines = stripped.text.split("\n");
      while (lines.length > 0 && lines.at(-1).trim() === "") lines.pop();
      const next = `${[...lines, cronBlock(paths), ""].join("\n")}`;
      // Re-enabling replaces the block, never duplicates it — and when nothing at all
      // changed, it does not write either (a no-op crontab rewrite would re-run every job).
      if (next === current.text) return { ok: true, already: true };

      const outcome = write(next);
      if (outcome.ok) return { ok: true, already: false };
      return { ok: false, reason: `crontab exited ${outcome.status}: ${firstLine(outcome.stderr)}` };
    },

    disable() {
      const current = read();
      if (!current.ok) return { ok: false, reason: current.reason };
      const stripped = stripBlock(current.text, begin, end);
      if (!stripped.found) return { ok: true, already: true };
      const next = stripped.text === "" ? "" : `${stripped.text.replace(/\n+$/, "")}\n`;
      const outcome = write(next);
      if (outcome.ok) return { ok: true, already: false };
      return { ok: false, reason: `crontab exited ${outcome.status}: ${firstLine(outcome.stderr)}` };
    },

    // cron cannot host a long-lived process: its two entries are one-shot and the
    // next fire executes the new code. Nothing to restart, and nothing to run.
    restartLoaded() {
      return { ok: true, restarted: [], reason: "cron runs one-shot entries — the next fire uses the new code" };
    },
  };
}

/** Escape XML special characters for Task Scheduler XML nodes. */
function escapeXml(value) {
  return String(value)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
}

/**
 * Extract normalized `<Command>` and `<Arguments>` from a Windows Task Scheduler
 * XML document, or `null` when either tag cannot be read.
 *
 * @param {string} xmlText
 * @returns {{command: string, args: string}|null}
 */
export function schtasksExecSpec(xmlText) {
  if (typeof xmlText !== "string" || xmlText.trim() === "") return null;
  const cmdMatch = /<Command>([\s\S]*?)<\/Command>/i.exec(xmlText);
  const argsMatch = /<Arguments>([\s\S]*?)<\/Arguments>/i.exec(xmlText);
  if (cmdMatch === null || argsMatch === null) return null;
  return {
    command: unescapeXml(cmdMatch[1]).trim(),
    args: unescapeXml(argsMatch[1]).trim().replace(/\s+/g, " "),
  };
}

/**
 * Compare the rendered Task Scheduler XML on disk against `schtasks /Query /XML` output.
 *
 * @param {string} xmlPath
 * @param {string} queryXml
 * @returns {"same"|"changed"|"unknown"}
 */
export function schtasksDefinitionDrift(xmlPath, queryXml) {
  let renderedText;
  try {
    renderedText = readFileSync(xmlPath, "utf8");
  } catch {
    return "unknown";
  }
  const rendered = schtasksExecSpec(renderedText);
  const loaded = schtasksExecSpec(queryXml);
  if (rendered === null || loaded === null) return "unknown";
  return rendered.command === loaded.command && rendered.args === loaded.args ? "same" : "changed";
}

/**
 * Render a user-mode Windows Task Scheduler XML definition for one supervisor unit
 * (`session`, `ping`, `continue`, or `subscribe`).
 *
 * @param {{
 *   kind: "session"|"ping"|"continue"|"subscribe",
 *   agent: string,
 *   actorKind: string,
 *   node: string,
 *   cli: string,
 *   log: string,
 *   stateDir: string,
 *   configDir: string,
 *   notify?: string|null,
 *   pingInterval?: number,
 *   continueInterval?: number,
 * }} spec
 * @returns {string}
 */
export function schtasksUnitXml(spec) {
  const { kind, agent, actorKind, node, cli, log, stateDir, configDir, notify = null } = spec;
  const isDaemon = kind === "session" || kind === "subscribe";
  const descriptions = {
    session: `Meerkat TaskPanel resident session pool (${agent} / ${actorKind})`,
    ping: `Meerkat TaskPanel ping clock (${agent} / ${actorKind})`,
    continue: `Meerkat TaskPanel continue clock (${agent} / ${actorKind})`,
    subscribe: `Meerkat TaskPanel event subscriber (${agent} / ${actorKind})`,
  };
  let args;
  if (kind === "session") {
    args = `"${cli}" pool --actor-kind ${actorKind} --agent ${agent} --log "${log}" --state-dir "${stateDir}"${notify ? ` --notify "${notify}"` : ""}`;
  } else if (kind === "subscribe") {
    args = `"${cli}" subscribe --actor-kind ${actorKind} --agent ${agent} --log "${log}" --state-dir "${stateDir}"`;
  } else if (kind === "ping") {
    args = `"${cli}" run --ping-once --actor-kind ${actorKind} --agent ${agent} --log "${log}" --state-dir "${stateDir}"`;
  } else {
    args = `"${cli}" run --continue-once --actor-kind ${actorKind} --agent ${agent} --log "${log}" --state-dir "${stateDir}"${notify ? ` --notify "${notify}"` : ""}`;
  }
  const intervalIso =
    kind === "ping"
      ? isoDurationFromSeconds(spec.pingInterval ?? 60)
      : kind === "continue"
        ? isoDurationFromSeconds(spec.continueInterval ?? 600)
        : null;
  const triggerXml = isDaemon
    ? [
        "    <LogonTrigger>",
        "      <Enabled>true</Enabled>",
        "    </LogonTrigger>",
      ].join("\n")
    : [
        "    <LogonTrigger>",
        "      <Enabled>true</Enabled>",
        "      <Repetition>",
        `        <Interval>${intervalIso}</Interval>`,
        "        <StopAtDurationEnd>false</StopAtDurationEnd>",
        "      </Repetition>",
        "    </LogonTrigger>",
      ].join("\n");
  const limitXml = isDaemon ? "PT0S" : kind === "ping" ? "PT5M" : "PT10M";
  const restartBlock = isDaemon
    ? [
        "    <RestartOnFailure>",
        "      <Interval>PT1M</Interval>",
        "      <Count>999</Count>",
        "    </RestartOnFailure>",
      ].join("\n")
    : null;

  return [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<Task version="1.2" xmlns="http://schemas.microsoft.com/windows/2004/02/mit/task">',
    "  <RegistrationInfo>",
    `    <Description>${escapeXml(descriptions[kind] ?? descriptions.continue)}</Description>`,
    "  </RegistrationInfo>",
    "  <Triggers>",
    triggerXml,
    "  </Triggers>",
    "  <Principals>",
    '    <Principal id="Author">',
    "      <LogonType>InteractiveToken</LogonType>",
    "      <RunLevel>LeastPrivilege</RunLevel>",
    "    </Principal>",
    "  </Principals>",
    "  <Settings>",
    "    <MultipleInstancesPolicy>IgnoreNew</MultipleInstancesPolicy>",
    "    <DisallowStartIfOnBatteries>false</DisallowStartIfOnBatteries>",
    "    <StopIfGoingOnBatteries>false</StopIfGoingOnBatteries>",
    "    <AllowHardTerminate>true</AllowHardTerminate>",
    "    <StartWhenAvailable>true</StartWhenAvailable>",
    "    <RunOnlyIfNetworkAvailable>false</RunOnlyIfNetworkAvailable>",
    "    <IdleSettings>",
    "      <StopOnIdleEnd>false</StopOnIdleEnd>",
    "      <RestartOnIdle>false</RestartOnIdle>",
    "    </IdleSettings>",
    "    <AllowStartOnDemand>true</AllowStartOnDemand>",
    "    <Enabled>true</Enabled>",
    "    <Hidden>true</Hidden>",
    "    <RunOnlyIfIdle>false</RunOnlyIfIdle>",
    "    <WakeToRun>false</WakeToRun>",
    `    <ExecutionTimeLimit>${limitXml}</ExecutionTimeLimit>`,
    "    <Priority>7</Priority>",
    ...(restartBlock ? [restartBlock] : []),
    "  </Settings>",
    '  <Actions Context="Author">',
    "    <Exec>",
    `      <Command>${escapeXml(node)}</Command>`,
    `      <Arguments>${escapeXml(args)}</Arguments>`,
    `      <WorkingDirectory>${escapeXml(configDir)}</WorkingDirectory>`,
    "    </Exec>",
    "  </Actions>",
    "</Task>",
    "",
  ].join("\n");
}

/**
 * Windows Task Scheduler (`schtasks /Create /XML`, user-mode, no UAC).
 *
 * @param {{paths: ReturnType<typeof supervisorPaths>, run: typeof spawnSync}} options
 */
export function schtasksMechanism({ paths, run }) {
  const missingTask = (stderr) => /cannot find the file specified|does not exist|not found|cannot find/i.test(stderr);

  return {
    name: "schtasks",
    unitsReport: `${supervisorSchtaskBase(paths.agent, paths.actorKind)}.session,.ping,.continue,.subscribe`,

    plan() {
      return paths.schtasks.flatMap((unit) => {
        const steps = [`schtasks /Create /TN "${unit.taskName}" /XML "${unit.xml}" /F`];
        if (unit.kind === "session" || unit.kind === "subscribe") {
          steps.push(`schtasks /Run /TN "${unit.taskName}"`);
        }
        return steps;
      });
    },

    probe() {
      const states = paths.schtasks.map((unit) => ({
        unit: unit.taskName,
        loaded: runStep({ command: "schtasks", args: ["/Query", "/TN", unit.taskName, "/XML"] }, run).ok,
      }));
      return { loaded: states.every((state) => state.loaded), units: states };
    },

    enable() {
      let allAlready = true;
      const reloaded = [];
      const uncompared = [];
      for (const unit of paths.schtasks) {
        const queried = runStep({ command: "schtasks", args: ["/Query", "/TN", unit.taskName, "/XML"] }, run);
        if (queried.missing) {
          return { ok: false, reason: "schtasks is not available on this machine" };
        }
        if (queried.ok) {
          const drift = schtasksDefinitionDrift(unit.xml, queried.stdout);
          if (drift === "same") continue;
          if (drift === "unknown") {
            uncompared.push(unit.taskName);
            allAlready = false;
            continue;
          }
          runStep({ command: "schtasks", args: ["/End", "/TN", unit.taskName] }, run);
          allAlready = false;
          reloaded.push(unit.taskName);
        } else {
          allAlready = false;
        }

        const created = runStep(
          { command: "schtasks", args: ["/Create", "/TN", unit.taskName, "/XML", unit.xml, "/F"] },
          run,
        );
        if (created.missing) {
          return { ok: false, reason: "schtasks is not available on this machine" };
        }
        if (!created.ok) {
          return { ok: false, reason: `schtasks exited ${created.status}: ${firstLine(created.stderr)}` };
        }
        if (unit.kind === "session" || unit.kind === "subscribe") {
          const started = runStep({ command: "schtasks", args: ["/Run", "/TN", unit.taskName] }, run);
          if (!started.ok) {
            return { ok: false, reason: `schtasks /Run exited ${started.status}: ${firstLine(started.stderr)}` };
          }
        }
      }
      return { ok: true, already: allAlready, reloaded, uncompared };
    },

    disable() {
      let removed = false;
      for (const unit of paths.schtasks) {
        runStep({ command: "schtasks", args: ["/End", "/TN", unit.taskName] }, run);
        const outcome = runStep({ command: "schtasks", args: ["/Delete", "/TN", unit.taskName, "/F"] }, run);
        if (outcome.ok) {
          removed = true;
          continue;
        }
        if (outcome.missing || missingTask(outcome.stderr)) continue;
        return { ok: false, reason: `schtasks exited ${outcome.status}: ${firstLine(outcome.stderr)}` };
      }
      return { ok: true, already: !removed };
    },

    restartLoaded() {
      const restarted = [];
      for (const unit of paths.schtasks) {
        if (unit.kind !== "session" && unit.kind !== "subscribe") continue;
        const queried = runStep({ command: "schtasks", args: ["/Query", "/TN", unit.taskName, "/XML"] }, run);
        if (!queried.ok) continue;
        if (schtasksDefinitionDrift(unit.xml, queried.stdout) === "changed") {
          return {
            ok: true,
            restarted: [],
            reason:
              "the loaded unit's definition changed (state dir or flags); run meerkat-taskpanel --supervisor=enable to reload it",
          };
        }
        runStep({ command: "schtasks", args: ["/End", "/TN", unit.taskName] }, run);
        const outcome = runStep({ command: "schtasks", args: ["/Run", "/TN", unit.taskName] }, run);
        if (!outcome.ok) {
          return { ok: false, reason: `schtasks /Run exited ${outcome.status}: ${firstLine(outcome.stderr)}` };
        }
        restarted.push(unit.kind);
      }
      return { ok: true, restarted };
    },
  };
}

/** The mechanisms this module can act on, keyed by name (built fresh: they close over `run`). */
export function mechanisms(context) {
  return {
    launchd: launchdMechanism(context),
    systemd: systemdMechanism(context),
    cron: cronMechanism(context),
    schtasks: schtasksMechanism(context),
  };
}

/**
 * Every loop kind loaded on this machine — the machine-level view `--supervisor=status` adds,
 * and the check that catches a stray a previous install left behind. Read-only: the probes
 * are the ones `runSupervisorAction` uses.
 *
 * **launchd and cron are per kind** (the label and the agent-directory marker carry it), so
 * each one answers for its own kind. **systemd's unit names carry no kind** — the installer
 * copies the same six files into `~/.config/systemd/user` for every kind — so its loaded set
 * is the machine's one supervisor; the kind is read back from the installed unit's
 * `--actor-kind`, never guessed by probing three times. Reporting three hits there would be
 * the false alarm this rule exists to avoid.
 *
 * One loop supervisor per machine is the rule; this function only reports. Which kinds the
 * current action covers is `enabled`, so the caller can say which loaded ones are outside it.
 *
 * @param {{home?: string, agent?: string, enabled?: string[]|string,
 *          env?: NodeJS.ProcessEnv, run?: typeof spawnSync, uid?: number|null}} [options]
 * @returns {{kinds: Array<{kind: string, mechanisms: string[], loaded: boolean}>,
 *            loadedKinds: string[], systemd: {loaded: boolean, kind: string|null, unitDir: string},
 *            enabled: string[]}}
 */
export function machineStatus(options = {}) {
  const home = options.home ?? homedir();
  const platform = options.platform ?? process.platform;
  // The installer's own default (`agentName()` in `orchestrator.mjs`); an empty flag must not
  // build a label with an empty segment, which would match nothing.
  const agent = options.agent || "Worker";
  const run = options.run ?? spawnSync;
  const env = options.env ?? process.env;
  const uid = options.uid ?? process.getuid?.() ?? null;
  const enabled = Array.isArray(options.enabled)
    ? options.enabled
    : typeof options.enabled === "string"
      ? options.enabled.split(/[,\s]+/).map((part) => part.trim()).filter(Boolean)
      : [];
  const pathsFor = (kind) =>
    supervisorPaths({
      agentBase: join(home, AGENT_DIRS[kind]),
      agent,
      actorKind: kind,
      env,
      home,
      stateDir: options.stateDir,
      legacyStateDir: options.legacyStateDir,
    });

  const perKindMechanisms = platform === "win32" ? ["schtasks"] : ["launchd", "cron"];
  const kinds = LOOP_KINDS.map((kind) => {
    const all = mechanisms({ paths: pathsFor(kind), uid, run });
    const loaded = perKindMechanisms.filter((name) => all[name].probe().loaded);
    return { kind, mechanisms: loaded, loaded: loaded.length > 0 };
  });

  // systemd: one set of machine-wide unit names. Probe it once on POSIX, then read the kind back from
  // the installed definition (the file systemd loads); an unreadable unit leaves the kind
  // unknown rather than inventing one.
  const systemdPaths = pathsFor(LOOP_KINDS[0]);
  const systemdLoaded =
    platform === "win32" ? false : mechanisms({ paths: systemdPaths, uid, run }).systemd.probe().loaded;
  let systemdKind = null;
  if (systemdLoaded) {
    try {
      const unit = readFileSync(join(systemdPaths.systemdUnitDir, "meerkat-taskpanel-session.service"), "utf8");
      const match = /--actor-kind\s+(\w+)/.exec(unit);
      systemdKind = match ? match[1] : null;
    } catch {
      systemdKind = null;
    }
  }

  const loadedKinds = new Set(kinds.filter((row) => row.loaded).map((row) => row.kind));
  if (systemdLoaded && systemdKind !== null) loadedKinds.add(systemdKind);
  return {
    kinds,
    loadedKinds: [...loadedKinds],
    systemd: { loaded: systemdLoaded, kind: systemdKind, unitDir: systemdPaths.systemdUnitDir },
    enabled,
  };
}

/**
 * Is lingering on for this user? A `systemd --user` manager is torn down with the last
 * session, so without it the "enabled" units stop the moment the login session closes
 * (`docs/scheduling.md` §Linux — the headless caveat). `"unknown"` covers a machine with
 * no `loginctl` to ask.
 *
 * @param {{user?: string, run?: typeof spawnSync}} [options]
 */
export function lingerState(options = {}) {
  const run = options.run ?? spawnSync;
  const user = options.user ?? "";
  if (user === "") return "unknown";
  const outcome = runStep({ command: "loginctl", args: ["show-user", user, "--property", "Linger"] }, run);
  if (!outcome.ok) return "unknown";
  return /Linger=yes/.test(outcome.stdout) ? "on" : "off";
}

// ---------------------------------------------------------------------------
// The action
// ---------------------------------------------------------------------------

/**
 * The line that tells a user how to undo what this just did — the exact disable command,
 * carrying `--scheduler` only when the mechanism enabled is *not* what `auto` would pick
 * (without it, a `--scheduler=cron` enable on macOS would be undone on launchd).
 */
function disableHint(paths, chosen, platform) {
  const base = `install.sh --supervisor=disable --supervisor-actor-kinds ${paths.actorKind}`;
  return chosen === resolveScheduler("auto", platform) ? base : `${base} --scheduler=${chosen}`;
}

/**
 * The lines an install prints when it just rewrote units a service manager already has
 * loaded: the live definition is now stale, and only a reload re-reads the file.
 *
 * Read-only, and deliberately the same shape as `taskd-guard.mjs`'s drift report — say
 * what is true and name the one command that fixes it.
 *
 * @param {ReturnType<typeof supervisorPaths>} paths
 * @param {string} mechanismName
 * @param {string} platform
 * @returns {string[]}
 */
export function staleWarningLines(paths, mechanismName, platform) {
  const suffix = mechanismName === resolveScheduler("auto", platform) ? "" : ` --scheduler=${mechanismName}`;
  return [
    `supervisor: warning (kind=${paths.actorKind}) — the scheduling units were just rewritten, but ${mechanismName} still has the old definition loaded`,
    "supervisor:   the running supervisor keeps its old flags until it is reloaded (an old --agent outranks the per-kind config)",
    `supervisor:   reload it with: install.sh --supervisor=enable --supervisor-actor-kinds ${paths.actorKind}${suffix}`,
  ];
}

/**
 * Run one action for one agent kind. Everything is reported on `log`; the return value is the
 * process exit code (non-zero only when an `enable`/`disable` the user asked for could
 * not be performed — a failure is never dressed up as a success).
 *
 * @param {{action: string, scheduler?: string, paths: ReturnType<typeof supervisorPaths>,
 *          platform?: string, uid?: number|null, user?: string, run?: typeof spawnSync,
 *          dryRun?: boolean, staleOnly?: boolean, log?: (line: string) => void,
 *          installRoot?: string, realHome?: string|null, allowNonLoginHome?: boolean}} options
 */
/**
 * Relocate the legacy state directory before an enable.
 *
 * Stops **every loaded loop kind** (an old multi-kind install could have more
 * than the requested one), waits for the pool/subscriber/locks to quiesce, then
 * copies + renames the state and leaves the source as a `.migrated-<ts>`
 * backup. It never starts anything: the `enable` action loads the rendered
 * definitions immediately after a successful relocation.
 *
 * @param {{paths: ReturnType<typeof supervisorPaths>, run: typeof spawnSync, platform: string,
 *          scheduler: string, log: (line: string) => void, dryRun: boolean}} options
 * @returns {{ok: boolean, moved: boolean, reason: string|null}}
 */
function relocateLegacyState(options) {
  const { paths, run, log, dryRun } = options;
  const home = paths.installHome ?? dirname(paths.agentBase);
  const candidates = Object.keys(AGENT_DIRS).map((kind) => ({
    kind,
    dir: join(home, AGENT_DIRS[kind], "meerkat-taskpanel"),
  }));
  // Nothing to move is the common case, and it must stay invisible: probing the
  // service managers for an answer nobody needs would make a plain enable — and
  // a dry run — ask them questions it never asked before.
  const explicitDir = paths.legacyStateDirGiven ? paths.legacyStateDir : null;
  const anyState =
    (explicitDir !== null && hasLegacyState(explicitDir)) ||
    candidates.some((entry) => hasLegacyState(entry.dir));
  if (!anyState) return { ok: true, moved: false, reason: "no legacy loop state" };

  const uid = process.getuid?.() ?? null;
  const report = machineStatus({ home, agent: paths.agent, env: paths.env, run, uid, platform: options.platform });
  const loadedKinds = report.kinds.filter((entry) => entry.loaded).map((entry) => entry.kind);
  // The state is board-level now, so the source may sit under any actor kind. A
  // loaded unit's directory is the live one; several leftovers are the
  // operator's call, never a merge.
  const selection = selectLegacySource({ candidates, loadedKinds, explicitDir });
  if (!selection.ok) {
    log(`supervisor: relocate-state — ${selection.reason}`);
    return { ok: false, moved: false, reason: selection.reason };
  }
  if (selection.dir === null) {
    return { ok: true, moved: false, reason: "no legacy loop state" };
  }
  if (resolve(selection.dir) === resolve(paths.stateDir)) {
    return { ok: true, moved: false, reason: "already at the target" };
  }
  if (dryRun) {
    log(`supervisor: dry-run — would relocate ${selection.dir} -> ${paths.stateDir}`);
    return { ok: true, moved: false, reason: "dry-run" };
  }

  for (const entry of report.kinds) {
    if (!entry.loaded) continue;
    const kindPaths = supervisorPaths({
      agentBase: join(home, AGENT_DIRS[entry.kind]),
      agent: paths.agent,
      actorKind: entry.kind,
      env: paths.env,
      home,
      stateDir: paths.stateDir,
      legacyStateDir: paths.legacyStateDir,
    });
    for (const name of entry.mechanisms) {
      const outcome = mechanisms({ paths: kindPaths, uid, run })[name].disable();
      if (!outcome.ok) {
        const reason = `could not stop ${entry.kind} (${name}): ${outcome.reason}`;
        log(`supervisor: relocate-state — ${reason}`);
        return { ok: false, moved: false, reason };
      }
    }
  }

  // The service manager returns before the child has drained; wait for the
  // pid/lock holders the migration itself refuses to move under.
  for (let attempt = 0; attempt < 40 && liveHolders(selection.dir).length > 0; attempt += 1) {
    settle(500);
  }
  const moved = migrateLoopState({ from: selection.dir, to: paths.stateDir, log });
  if (!moved.ok) return { ok: false, moved: false, reason: moved.reason };
  if (moved.moved) recordLegacyLoopIds([selection.dir], paths.stateDir);
  return { ok: true, moved: moved.moved, reason: moved.reason };
}

export function runSupervisorAction(options) {
  const { action, paths } = options;
  const run = options.run ?? spawnSync;
  const platform = options.platform ?? process.platform;
  const scheduler = options.scheduler ?? "auto";
  const log = options.log ?? ((line) => process.stdout.write(`${line}\n`));
  const requested = resolveScheduler(scheduler, platform);
  const uid = options.uid ?? process.getuid?.() ?? null;

  // The 2026-12-01 outage: a verification run with `HOME` and `--prefix` both a temp
  // directory took the real supervisor down, because the launchd label it booted out is
  // the login user's. A foreign install root may write units and print instructions, but
  // it must never reach a service manager — so this gate runs before any mechanism is
  // built or probed, and the status action (read-only) stays available.
  if (GUARDED_ACTIONS.has(action)) {
    const verdict = installRootVerdict({
      installRoot: options.installRoot ?? paths.installHome ?? dirname(paths.agentBase),
      realHome: options.realHome !== undefined ? options.realHome : realLoginHome({ platform, uid, env: paths.env, run }),
      allowNonLogin: options.allowNonLoginHome === true,
      platform,
    });
    if (!verdict.allowed) {
      for (const line of loginHomeRefusalLines(paths, action, verdict)) log(line);
      return action === "restart-if-changed" ? 0 : 1;
    }
  }

  const withUnits = (mechanism) =>
    `kind=${paths.actorKind}, scheduler=${mechanism.name}, units=${mechanism.unitsReport}`;
  const all = mechanisms({ paths, uid, run });
  const autoMechanisms = platform === "win32" ? ["schtasks"] : ["launchd", "systemd", "cron"];

  // An internal, read-only variant of `status`: report only whether a mechanism has this
  // kind's units loaded, for an install that just rewrote them. No daemon action.
  if (action === "status" && options.staleOnly) {
    const names = scheduler === "auto" ? autoMechanisms : [requested];
    for (const name of names) {
      if (!all[name].probe().loaded) continue;
      for (const line of staleWarningLines(paths, name, platform)) log(line);
    }
    return 0;
  }

  // The installed tree was replaced under a running supervisor. This is a
  // restart of what is already loaded, not a load: a unit that is not running is
  // left for the operator, and the timers are untouched (they are one-shot and
  // read the new code on their next fire).
  if (action === "restart-if-changed") {
    if (options.dryRun) {
      log(`supervisor: dry-run — would restart loaded session/subscribe units (${withUnits(all[requested])})`);
      return 0;
    }
    const outcome = all[requested].restartLoaded();
    if (!outcome.ok) {
      log(`supervisor: restart failed — ${outcome.reason}`);
      return 1;
    }
    if (outcome.restarted.length === 0) {
      log(
        "supervisor: nothing to restart" +
          (outcome.reason === undefined ? " — no long-lived unit is loaded" : ` — ${outcome.reason}`),
      );
    } else {
      log(`supervisor: restarted ${outcome.restarted.join(", ")} — the installed code had changed`);
    }
    return 0;
  }

  if (action === "status") {
    log(`supervisor: status (kind=${paths.actorKind})`);
    // The platform and the scan set are the two facts a user cannot infer from the unit
    // load state: which agent platform this loop is, and which board names it will claim.
    // The scan set is discovered from the target home (the same tree the loop scans),
    // never from the installer's process env.
    const scan = scanSetFromConfig(paths.config, {
      home: paths.installHome ?? dirname(paths.agentBase),
      actorKind: paths.actorKind,
    });
    log(`supervisor:   platform: ${paths.actorKind} (~/${paths.agentDir})`);
    log(
      scan.source === "discovered"
        ? `supervisor:   scan set: ${scan.agents.join(",")} (discovered worker and reviewer roles)`
        : "supervisor:   scan set: none — no role skill is installed (run meerkat-setup)",
    );
    const names = scheduler === "auto" ? autoMechanisms : [requested];
    let subscribeUnitLoaded = null;
    for (const name of names) {
      const probe = all[name].probe();
      if (name === requested) {
        const unit = probe.units.find((u) => /(^|[.-])subscribe(\.service)?$/.test(u.unit));
        subscribeUnitLoaded = unit === undefined ? null : unit.loaded;
      }
      const listed = probe.units.map((u) => `${u.unit}=${u.loaded ? "loaded" : "not loaded"}`).join(", ");
      log(`supervisor:   ${name}: ${probe.loaded ? "loaded" : "not loaded"} (${listed})`);
    }
    // The resident pool is a *runtime* fact, not a load state: say whether it is
    // actually alive and what it is carrying.
    const pool = poolReport(paths.stateDir, { now: options.now });
    const detail = pool.live
      ? `pid ${pool.pid}, ${pool.runningSessions} running session(s), ${pool.cardsQueued} card(s) queued` +
        `${pool.heartbeatAgeMs === null ? "" : `, heartbeat ${Math.round(pool.heartbeatAgeMs / 1000)}s`}`
      : pool.reason;
    log(`supervisor:   session: ${pool.live ? "running" : "not running"} (${detail})`);
    // The subscriber is a *runtime* fact too: loaded tells you the unit exists,
    // not whether it is streaming or stuck on the reconnect ladder.
    const subscriber = subscribeReport(paths.stateDir, {
      scheduler: requested,
      now: options.now,
      isAlive: options.isAlive,
      unitLoaded: subscribeUnitLoaded,
    });
    log(subscribeStatusLine(subscriber, options.now ?? Date.now));
    // Full access is the loop's posture, not a hidden opt-in; the director and
    // reviewer lanes are the only ones with a deny list.
    log("supervisor:   tools: full worker; read-only director and reviewer — the project directory is not an isolation boundary");
    return 0;
  }

  const mechanism = all[requested];

  if (action === "disable") {
    if (options.dryRun) {
      log(`supervisor: dry-run — would disable (${withUnits(mechanism)})`);
      for (const line of mechanism.plan()) log(`supervisor: would run: ${line}`);
      return 0;
    }
    const outcome = mechanism.disable();
    if (!outcome.ok) {
      log(`supervisor: not disabled (${withUnits(mechanism)}) — ${outcome.reason}`);
      return 1;
    }
    const word = outcome.already ? "already disabled" : "disabled";
    log(`supervisor: ${word} (${withUnits(mechanism)})`);
    return 0;
  }

  if (action === "relocate-state") {
    const relocated = relocateLegacyState({ paths, run, platform, scheduler, log, dryRun: options.dryRun });
    if (!relocated.ok) {
      log(`supervisor: relocate-state — ${relocated.reason}`);
      return 1;
    }
    log(`supervisor: relocate-state — ${relocated.moved ? "moved to " + paths.stateDir : relocated.reason}`);
    return 0;
  }

  // enable
  if (options.dryRun) {
    log(`supervisor: dry-run — would enable (${withUnits(mechanism)})`);
    for (const line of mechanism.plan()) log(`supervisor: would run: ${line}`);
    relocateLegacyState({ paths, run, platform, scheduler, log, dryRun: true });
    return 0;
  }

  // One mechanism per agent kind: take any *other* loaded one down first, so this can never
  // leave two racing for the same cards. Only this module's own labels / unit names /
  // marker block are touched, and a take-down that did not happen is said so — a silent
  // failure here would leave exactly the double-load this is meant to prevent.
  const otherMechanisms = platform === "win32" ? ["schtasks"] : ["launchd", "systemd", "cron"];
  for (const name of otherMechanisms) {
    if (name === requested) continue;
    const other = all[name];
    if (!other.probe().loaded) continue;
    const taken = other.disable();
    if (taken.ok) {
      log(`supervisor: disabled (kind=${paths.actorKind}, scheduler=${name}, units=${other.unitsReport}) — one mechanism per agent kind`);
    } else {
      log(
        `supervisor: warning — ${name} is also loaded (kind=${paths.actorKind}, units=${other.unitsReport}) and could not be ` +
          `taken down (${taken.reason}); two loaded units for one agent kind race for the same cards`,
      );
    }
  }

  // One loop supervisor per machine: take any *other* loaded loop kind down first so
  // switching primary kind never leaves two supervisors racing for the same cards.
  // Per-kind schedulers are launchd/cron on POSIX and schtasks on Windows; systemd is
  // machine-wide and already replaced in place above, so avoid probing systemd before `daemon-reload`.
  const machineHome = paths.installHome ?? dirname(paths.agentBase);
  const siblingMechanisms = platform === "win32" ? ["schtasks"] : ["launchd", "cron"];
  for (const kind of LOOP_KINDS) {
    if (kind === paths.actorKind) continue;
    const siblingPaths = supervisorPaths({
      agentBase: join(machineHome, AGENT_DIRS[kind]),
      agent: paths.agent,
      actorKind: kind,
      env: paths.env,
      home: machineHome,
      stateDir: paths.stateDir,
    });
    const siblingAll = mechanisms({ paths: siblingPaths, uid, run });
    for (const name of siblingMechanisms) {
      const other = siblingAll[name];
      if (!other.probe().loaded) continue;
      const taken = other.disable();
      if (taken.ok) {
        log(`supervisor: disabled (kind=${kind}, scheduler=${name}, units=${other.unitsReport}) — one loop supervisor per machine`);
      } else {
        log(
          `supervisor: warning — ${kind} (${name}) is also loaded and could not be ` +
            `taken down (${taken.reason}); two loop supervisors race for the same cards`,
        );
      }
    }
  }

  const relocated = relocateLegacyState({ paths, run, platform, scheduler, log, dryRun: false });
  if (!relocated.ok) {
    // Exit 2, not the OS refusal's 1: the installer treats 1 as "reported, not
    // fatal", and a half-migrated state is neither — the operator must act.
    log(`supervisor: not enabled — the state relocation failed: ${relocated.reason}`);
    return 2;
  }

  const outcome = mechanism.enable();
  if (!outcome.ok) {
    log(`supervisor: not enabled (${withUnits(mechanism)}) — ${outcome.reason}`);
    log(`supervisor: enable it with:`);
    for (const line of mechanism.plan()) log(`supervisor:   ${line}`);
    return 1;
  }

  const reloaded = outcome.reloaded ?? [];
  const uncompared = outcome.uncompared ?? [];
  const word = outcome.already ? "already enabled" : reloaded.length > 0 ? "reloaded" : "enabled";
  log(`supervisor: ${word} (${withUnits(mechanism)})`);
  if (reloaded.length > 0) {
    log(`supervisor:   reloaded ${reloaded.join(", ")} — the definition on disk had changed and a loaded unit is only read at bootstrap`);
  }
  if (uncompared.length > 0) {
    log(`supervisor: warning — could not compare the loaded definition of ${uncompared.join(", ")}; it was left exactly as it is`);
    log(
      `supervisor:   if its flags changed, reload it by hand: ` +
        `install.sh --supervisor=disable --supervisor-actor-kinds ${paths.actorKind} && ` +
        `install.sh --supervisor=enable --supervisor-actor-kinds ${paths.actorKind}`,
    );
  }
  if (requested === "systemd") {
    const linger = lingerState({ user: options.user ?? "", run });
    if (linger !== "on") {
      log(
        `supervisor: warning — lingering is ${linger === "off" ? "off" : "unknown"}, so the units stop when ` +
          `your last session ends; enable it with: loginctl enable-linger ${options.user ?? "$USER"}`,
      );
    }
  }
  log(`to disable:  ${disableHint(paths, requested, platform)}`);
  return 0;
}

// ---------------------------------------------------------------------------
// CLI
// ---------------------------------------------------------------------------

const USAGE = `Usage: node scripts/install/lib/supervisor.mjs <enable|disable|status|restart-if-changed> --actor-kind <kind> \\
         --agent <name> --agent-base <dir> [--config <file>] \\
         [--scheduler auto|launchd|systemd|cron|schtasks] [--dry-run] [--allow-non-login-home]

Loads, unloads or reports one loop agent kind's supervisor units — the opt-in path
docs/scheduling.md defines. \`restart-if-changed\` re-runs the session/subscribe
units that are already loaded, so a pool that is still executing the previous
code picks up the freshly installed tree; it never loads a stopped unit.
\`enable\`, \`disable\` and \`restart-if-changed\` refuse to act unless the install
root is the login user's home (the account database's answer for the uid);
\`--allow-non-login-home\` is the explicit, documented override.
Called by scripts/install/lib/orchestrator.mjs; not meant to be run by hand.
`;

/**
 * `machine-status` — the read-only machine view `install.sh` prints after an action. Hidden
 * from `ACTIONS` on purpose: it is not a fourth user action, only the report that makes a
 * stray supervisor visible. It never loads or unloads anything.
 */
function machineStatusMain(argv) {
  const opts = {};
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    const value = () => argv[++i];
    if (arg === "--home") opts.home = value();
    else if (arg === "--agent") opts.agent = value();
    else if (arg === "--enabled") opts.enabled = value();
    else if (arg === "--action") opts.action = value();
    else if (arg === "--allow-non-login-home") opts.allowNonLoginHome = true;
    else if (arg === "--loaded-kinds") opts.loadedKindsOnly = true;
    else {
      process.stderr.write(`supervisor: unknown option: ${arg}\n`);
      return 2;
    }
  }
  // The same gate as the action itself: this report probes every mechanism on the
  // machine, so it is exactly as unsafe from a temporary/alternate install root.
  const verdict = installRootVerdict({
    installRoot: opts.home ?? homedir(),
    realHome: realLoginHome({}),
    allowNonLogin: opts.allowNonLoginHome === true,
  });
  if (!verdict.allowed) {
    if (!opts.loadedKindsOnly) {
      process.stdout.write(`supervisor: machine: not inspected — ${verdict.reason}\n`);
    }
    return 0;
  }
  const report = machineStatus(opts);
  const loaded = report.loadedKinds;
  if (opts.loadedKindsOnly) {
    if (loaded.length > 0) process.stdout.write(`${loaded.join("\n")}\n`);
    return 0;
  }
  const parts = [];
  if (loaded.length > 0) parts.push(`${loaded.length} loop kind(s) loaded (${loaded.join(", ")})`);
  if (report.systemd.loaded) parts.push("systemd units are machine-wide (one set of names)");
  if (parts.length === 0) {
    process.stdout.write("supervisor: machine: no loop kind loaded\n");
  } else {
    process.stdout.write(`supervisor: machine: ${parts.join("; ")}\n`);
  }
  const extras = loaded.filter((kind) => !report.enabled.includes(kind));
  if ((opts.action ?? "") === "enable" && extras.length > 0) {
    process.stdout.write(
      `supervisor: warning — ${extras.join(", ")} also loaded but outside this action's kinds; ` +
        `stop with: install.sh --supervisor=disable --supervisor-actor-kinds ${extras.join(",")}\n`,
    );
  }
  if (loaded.length > 1) {
    process.stdout.write(
      "supervisor:   one loop supervisor per machine is the rule; " +
        `stop the extras with: install.sh --supervisor=disable --supervisor-actor-kinds ${loaded.join(",")}\n`,
    );
  }
  return 0;
}

function main(argv) {
  const [action, ...rest] = argv;
  if (action === undefined || action === "-h" || action === "--help") {
    process.stdout.write(USAGE);
    return action === undefined ? 2 : 0;
  }
  if (action === "machine-status") return machineStatusMain(rest);
  if (!ACTIONS.includes(action) && !INTERNAL_ACTIONS.includes(action)) {
    process.stderr.write(`supervisor: unknown action: ${action} (expected ${ACTIONS.join("|")})\n`);
    return 2;
  }

  const opts = { dryRun: false, scheduler: "auto" };
  for (let i = 0; i < rest.length; i++) {
    const arg = rest[i];
    const value = () => rest[++i];
    if (arg === "--dry-run") opts.dryRun = true;
    else if (arg === "--stale-only") opts.staleOnly = true;
    else if (arg === "--allow-non-login-home") opts.allowNonLoginHome = true;
    else if (arg === "--actor-kind") opts.actorKind = value();
    else if (arg === "--agent") opts.agent = value();
    else if (arg === "--agent-base") opts.agentBase = value();
    else if (arg === "--config") opts.config = value();
    else if (arg === "--scheduler") opts.scheduler = value();
    else if (arg === "--state-dir") opts.stateDir = value();
    else if (arg === "--legacy-state-dir") opts.legacyStateDir = value();
    else {
      process.stderr.write(`supervisor: unknown option: ${arg}\n`);
      return 2;
    }
  }

  for (const required of ["actorKind", "agent", "agentBase"]) {
    if (opts[required] === undefined) {
      process.stderr.write(`supervisor: --${required.replace(/[A-Z]/g, (c) => `-${c.toLowerCase()}`)} is required\n`);
      return 2;
    }
  }
  if (!SCHEDULERS.includes(opts.scheduler)) {
    process.stderr.write(`supervisor: --scheduler must be ${SCHEDULERS.join("|")} (got '${opts.scheduler}')\n`);
    return 2;
  }

  const env = process.env;
  return runSupervisorAction({
    action,
    scheduler: opts.scheduler,
    paths: supervisorPaths({
      agentBase: opts.agentBase,
      agent: opts.agent,
      actorKind: opts.actorKind,
      config: opts.config,
      env,
      stateDir: opts.stateDir,
      legacyStateDir: opts.legacyStateDir,
    }),
    user: env.USER ?? env.LOGNAME ?? "",
    dryRun: opts.dryRun,
    staleOnly: opts.staleOnly === true,
    allowNonLoginHome: opts.allowNonLoginHome === true,
  });
}

/** Canonical (symlink-free) path for the self-dispatch guard — the `taskd-guard.mjs` trap. */
function canonicalPath(path) {
  try {
    return realpathSync(path);
  } catch {
    return resolve(path);
  }
}

if (process.argv[1] && canonicalPath(process.argv[1]) === canonicalPath(fileURLToPath(import.meta.url))) {
  process.exit(main(process.argv.slice(2)));
}
