/**
 * The loop's option surface — one parser for the scheduler and every entry.
 *
 * Flags are declared in `FLAGS`; the parse loop is generic. There is no child
 * prompt to re-serialise: the tick runs the passes in-process.
 */

import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { ROLE_LANE } from "../foundation/board-vocabulary.mjs";
import {
  DEFAULT_BOARD_LIMIT,
  EVENT_CONTINUE_MIN_MS,
  EVENT_DEBOUNCE_MAX_MS,
  EVENT_DEBOUNCE_MS,
  LOOP_ENV,
  MAX_ORPHAN_RECOVERIES_ENV,
  MODEL_SYNC_MS_ENV,
  NO_DELIVERY_RESUME_ENV,
  ORPHAN_IDLE_REAP_MS_ENV,
  RUNTIME_GC_ENV,
  SSE_SUBSCRIBE_IDLE_MS,
  SUPPLEMENT_MAX_ATTEMPTS_DEFAULT,
  SUPPLEMENT_MAX_ATTEMPTS_ENV,
  TURN_IDLE_MS_ENV,
  TURN_TOOL_MS_ENV,
} from "../foundation/constants.mjs";
import {
  DEFAULT_CONTINUE_SECONDS,
  DEFAULT_MAX_CONCURRENCY,
  DEFAULT_PATROL_SECONDS,
  DEFAULT_PING_SECONDS,
  parseEnvFile,
  parseYesNo,
  resolveClaimUnassigned,
  resolveContinueEnabled,
  resolveNoDeliveryResume,
  resolveRecoverStale,
  resolveRecoverWedged,
  resolveIntervalSeconds,
  resolveWorkflowConfig,
} from "../foundation/scheduling.mjs";
import {
  DEFAULT_TRAIL_LIMIT,
  PEER_LIVENESS_K,
  PEER_MECHANISM,
  PEER_PERIOD_MIN,
} from "../foundation/sla-patrol.mjs";
import { defaultProjectsJson } from "../foundation/project-dir.mjs";

/** The one retirement message, shared by the flag and the env/config path. */
export const BACKGROUND_RETIRED =
  "background subagents are retired — no adapter reports per-subagent completion; " +
  "remove --subagent-background / MEERKAT_TASKPANEL_SUBAGENT_BACKGROUND";

// The agent-directory and path vocabulary is shared with the orchestrator and
// the installer now; re-exported because this module was its first home.
export { AGENT_DIRS, agentPaths } from "../foundation/agent-paths.mjs";
import { loopActorKindPipe } from "../foundation/actor-kinds.mjs";
import {
  AGENT_DIRS,
  loopLogPath,
  resolveConfigDir,
  resolveKindConfigPath,
} from "../foundation/agent-paths.mjs";
import {
  CONTROL_MODE,
  DEFAULT_CPU_PAUSE_PCT,
  DEFAULT_DISK_PAUSE_FREE_GB,
  DEFAULT_DISK_RESUME_FREE_GB,
  DEFAULT_DISK_WARN_FREE_GB,
  DEFAULT_MAX_ORPHAN_RECOVERIES,
  DEFAULT_MODEL_SYNC_MS,
  DEFAULT_NO_DELIVERY_RESUME,
  DEFAULT_ORPHAN_IDLE_REAP_MS,
  DEFAULT_TURN_IDLE_MS,
  DEFAULT_TURN_TOOL_MS,
  MAX_ORPHAN_RECOVERIES_CAP,
  STATE_FILES,
  statePathsForDir,
} from "../foundation/loop-state.mjs";
import { resolveLoopState } from "../foundation/state-dir.mjs";

/** Parse a `KEY=value` env file, or `{}` when it is absent/unreadable. */
function readConfigFile(path) {
  try {
    return parseEnvFile(readFileSync(path, "utf8"));
  } catch {
    return {};
  }
}

/**
 * The checkout whose `taskctl` this supervisor drives, for a run that was not told.
 *
 * There are two places a supervisor can run from, and they need different answers:
 *
 *   * **from the checkout** (`taskctl …`, the documented dev run
 *     and every test) — the board sits beside the executor, so the relative answer is
 *     the right one and nothing else is consulted. This branch is why a dev run never
 *     depends on the machine's per-kind config.
 *   * **from the agent** — `install.sh` records the runtime tree under
 *     `<agent-dir>/meerkat-taskpanel/` so a loaded scheduling unit survives the
 *     checkout moving. That copy has no board of its own, so it falls back to the
 *     location the installer recorded in the per-kind config (`MEERKAT_TASKPANEL_REPO`).
 *
 * An unreadable or key-less config falls back to the executor's own location, which
 * is what a copy written by an older installer has — the tick still runs, and
 * re-running `install.sh` records the path.
 *
 * @param {string | null} configPath the per-kind config file to consult
 * @param {string} [beside] the executor's own directory — injectable so the
 *   agent-installed branch is testable without a second checkout on disk
 * @returns {string} an absolute directory
 */
export function defaultRepo(configPath, beside = resolve(dirname(fileURLToPath(import.meta.url)), "../..")) {
  if (existsSync(join(beside, "src", "cli", "index.mjs"))) return beside;
  const recorded = configPath === null ? null : readConfigFile(configPath).MEERKAT_TASKPANEL_REPO;
  return recorded ? resolve(recorded) : beside;
}

/**
 * One flag declaration.
 *
 * `kind`:
 *   * `"value"` (default) — `--flag value` or `--flag=value`;
 *   * `"switch"` — no value, and `--flag=value` is refused;
 *   * `"toggle"` — bare form means on; `=yes|no` also accepted.
 */
const FLAGS = new Map();

/** @param {string} name @param {(opts: object, value?: string) => void} set @param {"value"|"switch"|"toggle"} [kind] */
function flag(name, set, kind = "value") {
  FLAGS.set(name, { set, kind });
}

/** Split a repeatable/comma-separated value. */
function list(value) {
  return value.split(",").map((part) => part.trim()).filter(Boolean);
}

/** @param {string} name @param {string} raw */
function number(name, raw) {
  const value = Number(raw);
  if (!Number.isFinite(value) || value < 0) throw new Error(`${name} requires a number, got '${raw}'`);
  return value;
}

/** First valid non-negative integer among flag > env > config, else fallback. */
function resolveNonNegative(input, fallback) {
  for (const value of [input.flag, input.env, input.file]) {
    if (value === undefined || value === null || value === "") continue;
    const parsed = typeof value === "number" ? value : Number.parseInt(String(value).trim(), 10);
    if (Number.isInteger(parsed) && parsed >= 0) return parsed;
  }
  return fallback;
}

/** First valid positive integer among flag > env > config, else fallback. */
function resolvePositive(input, fallback) {
  for (const value of [input.flag, input.env, input.file]) {
    if (value === undefined || value === null || value === "") continue;
    const parsed = typeof value === "number" ? value : Number.parseInt(String(value).trim(), 10);
    if (Number.isInteger(parsed) && parsed > 0) return parsed;
  }
  return fallback;
}

/**
 * First strict non-negative integer (digits only) among flag > env > config,
 * else fallback. Rejects partial prefixes like `100ms` or decimals like `12.5`
 * so a typo falls back cleanly instead of silently truncating.
 */
function resolveStrictNonNegative(input, fallback) {
  for (const value of [input.flag, input.env, input.file]) {
    if (value === undefined || value === null || value === "") continue;
    if (typeof value === "number") {
      if (Number.isInteger(value) && value >= 0) return value;
      continue;
    }
    const text = String(value).trim();
    if (!/^\d+$/.test(text)) continue;
    const parsed = Number(text);
    if (Number.isSafeInteger(parsed) && parsed >= 0) return parsed;
  }
  return fallback;
}

/**
 * First integer in [1, 100] among flag > env > config, else fallback. A
 * percentage is clamped to a range, not merely bounded below: 0 would mean
 * "always paused" and 101 would mean "never", and both are configuration
 * mistakes the operator did not intend to write.
 */
function resolvePercent(input, fallback) {
  for (const value of [input.flag, input.env, input.file]) {
    if (value === undefined || value === null || value === "") continue;
    const text = String(value).trim();
    if (!/^\d+$/.test(text)) continue;
    const parsed = Number(text);
    if (parsed >= 1 && parsed <= 100) return parsed;
  }
  return fallback;
}

/**
 * First finite non-negative number (integer or decimal, e.g. `5`, `1.5`, `0`)
 * among flag > env > config, else fallback. Rejects negatives, scientific
 * notation, and unit suffixes like `5gb` so a typo falls back safely.
 */
function resolveNonNegativeFloat(input, fallback) {
  for (const value of [input.flag, input.env, input.file]) {
    if (value === undefined || value === null || value === "") continue;
    if (typeof value === "number") {
      if (Number.isFinite(value) && value >= 0) return value;
      continue;
    }
    const text = String(value).trim();
    if (!/^\d+(?:\.\d+)?$/.test(text)) continue;
    const parsed = Number(text);
    if (Number.isFinite(parsed) && parsed >= 0) return parsed;
  }
  return fallback;
}

// Runtime commands forward the CLI's global `--json`; the loop entries use it
// only where they emit a document (status/console). Accept and ignore it here.
flag("--json", () => {});
flag("--agent", (opts, value) => opts.agents.push(...list(value)));
flag("--roles-dir", (opts, value) => { opts.rolesDir = resolve(value); });
flag("--actor-kind", (opts, value) => { opts.actorKind = value; });
flag("--repo", (opts, value) => { opts.repo = resolve(value); });
flag("--ping-interval", (opts, value) => { opts.pingInterval = number("--ping-interval", value); });
flag("--continue-interval", (opts, value) => { opts.continueInterval = number("--continue-interval", value); });
flag("--continue", (opts, value) => { opts.continue = value; });
// 0034 — the origin of this loop, which decides *where* an unanswerable question
// goes. `supervisor` is the default because systemd/launchd/cron are the normal
// entries; a human running it by hand says so.
flag("--opened-by", (opts, value) => {
  if (value !== "human" && value !== "supervisor") {
    throw new Error("--opened-by must be human or supervisor");
  }
  opts.openedBy = value;
});
flag("--continue-state", (opts, value) => { opts.continueState = value; });
flag("--session", (opts) => { opts.session = true; }, "switch");
flag("--control", (opts, value) => { opts.control = value; });
flag("--resident", (opts, value) => { opts.resident = value; });
flag("--session-state", (opts, value) => { opts.sessionState = resolve(value); });
flag("--session-max-age", (opts, value) => { opts.sessionMaxAge = number("--session-max-age", value); });
flag("--session-poll-ms", (opts, value) => { opts.sessionPollMs = number("--session-poll-ms", value); });
flag("--session-pool-max", (opts, value) => { opts.sessionPoolMax = number("--session-pool-max", value); });
flag("--project-concurrency", (opts, value) => { opts.projectConcurrency = number("--project-concurrency", value); });
flag("--workspace", (opts, value) => {
  const mode = String(value ?? "").trim();
  if (mode !== "worktree" && mode !== "shared") {
    throw new Error(`--workspace must be worktree or shared, got '${value}'`);
  }
  opts.workspace = mode;
});
flag("--landing", (opts, value) => {
  const mode = String(value ?? "").trim();
  if (mode !== "integration" && mode !== "checkout") {
    throw new Error(`--landing must be integration or checkout, got '${value}'`);
  }
  opts.landing = mode;
});
flag("--project-idle-ms", (opts, value) => { opts.projectIdleMs = number("--project-idle-ms", value); });
// Retired: no adapter reports a per-subagent completion, so a background row
// could never release its slot. `=no` stays accepted for the installed config;
// anything that asks for the old behavior fails loudly.
flag("--subagent-background", (opts, value) => {
  const on = value === undefined ? true : /^(yes|true|1|y|on)$/i.test(value);
  if (on) throw new Error(BACKGROUND_RETIRED);
  opts.subagentBackground = false;
}, "toggle");
flag("--patrol-interval", (opts, value) => {
  opts.patrolInterval = number("--patrol-interval", value);
  // The default is also 300, so the value alone cannot say whether this was the
  // operator's explicit choice. Without the marker a supervisor invoked with
  // `--patrol-interval 300` could not override a board configured with 600.
  opts.patrolIntervalExplicit = true;
});
flag("--max-concurrency", (opts, value) => { opts.maxConcurrency = number("--max-concurrency", value); });
flag("--claim-unassigned", (opts, value) => { opts.claimUnassigned = value; });
flag("--assignee-only", (opts) => { opts.claimUnassigned = "no"; }, "switch");
flag("--recover-stale", (opts, value) => { opts.recoverStale = value; });
flag("--recover-wedged", (opts, value) => { opts.recoverWedged = value; });
flag("--no-delivery-resume", (opts, value) => {
  const text = String(value ?? "").trim();
  if (text !== "0" && text !== "1") {
    throw new Error(`--no-delivery-resume must be 0 or 1, got '${value}'`);
  }
  opts.noDeliveryResume = Number(text);
});
flag("--workflow", (opts, value) => { opts.workflow = value; });
// Deprecated no-op for one release: installed units still pass it. The review
// card's assignee selects the reviewer role; this value is never consulted.
flag("--reviewer", (opts, value) => { opts.reviewerDeprecated = value; });
flag("--workflow-max-actions", (opts, value) => { opts.workflowMaxActions = value; });
flag("--review-aging-minutes", (opts, value) => { opts.reviewAgingMinutes = value; });
flag("--rework-max-rounds", (opts, value) => { opts.reworkMaxRounds = number("--rework-max-rounds", value); });
// ADR 0027 §6.3 — the evolution loop defaults. Range-checked in
// `resolveWorkflowConfig`, not here: a value out of [1,12] / [1,64] is a refusal,
// and the flag parser only has to carry the raw number.
flag("--evolution-slice-rounds", (opts, value) => { opts.evolutionSliceRounds = number("--evolution-slice-rounds", value); });
flag("--evolution-max-rounds", (opts, value) => { opts.evolutionMaxRounds = number("--evolution-max-rounds", value); });
flag("--once", (opts) => { opts.once = true; }, "switch");
flag("--ping-only", (opts) => { opts.pingOnly = true; }, "switch");
flag("--continue-only", (opts) => { opts.continueOnly = true; }, "switch");
flag("--patrol-only", (opts) => { opts.patrolOnly = true; }, "switch");
flag("--subscribe", (opts) => { opts.subscribe = true; }, "switch");
flag("--url", (opts, value) => { opts.url = value; });
flag("--env-file", (opts, value) => { opts.envFile = value; });
flag("--token", (opts, value) => { opts.token = value; });
flag("--sse-idle-ms", (opts, value) => { opts.sseIdleMs = number("--sse-idle-ms", value); });
flag("--event-debounce-ms", (opts, value) => { opts.eventDebounceMs = number("--event-debounce-ms", value); });
flag("--event-debounce-max-ms", (opts, value) => { opts.eventDebounceMaxMs = number("--event-debounce-max-ms", value); });
flag("--event-continue", (opts, value) => { opts.eventContinue = value; });
flag("--event-continue-min-ms", (opts, value) => { opts.eventContinueMinMs = number("--event-continue-min-ms", value); });
flag("--patrol-llm", (opts, value) => {
  opts.patrolLlm = value === undefined ? true : /^(yes|true|1|y|on)$/i.test(value);
}, "toggle");
flag("--notify", (opts, value) => { opts.notify = value; });
flag("--dry-run", (opts) => { opts.dryRun = true; }, "switch");
flag("--log", (opts, value) => { opts.log = value; });
flag("--state", (opts, value) => { opts.state = value; });
flag("--sla-ledger", (opts, value) => { opts.slaLedger = value; });
flag("--workflow-ledger", (opts, value) => { opts.workflowLedger = value; });
flag("--sla-leader", (opts, value) => { opts.slaLeader = value; });
flag("--sla-last-ok", (opts, value) => { opts.slaLastOk = value; });
flag("--sla-peer", (opts, value) => { opts.slaPeer = value; });
flag("--board-limit", (opts, value) => { opts.boardLimit = number("--board-limit", value); });
flag("--trail-limit", (opts, value) => { opts.trailLimit = number("--trail-limit", value); });
flag("--config", (opts, value) => { opts.config = value; });
flag("--home", (opts, value) => { opts.home = resolve(value); });
flag("--cli", (opts, value) => { opts.cli = value; });

/** The files that live beside the worker registry. */
function statePaths(state) {
  return statePathsForDir(dirname(state));
}

/** @param {NodeJS.ProcessEnv} env */
function defaultOptions(env) {
  return {
    agents: [],
    actorKind: "claude",
    kindOrder: null,
    repo: null,   // resolved below: --repo, else defaultRepo()
    pingInterval: undefined,     // resolved below: flag > env > per-kind config > 60
    continueInterval: undefined, // resolved below: flag > env > per-kind config > 600
    continue: undefined,
    continueState: null,
    session: false,
    control: CONTROL_MODE.INTERNAL,
    resident: "auto",
    sessionState: null,
    sessionMaxAge: undefined,
    sessionPollMs: undefined,
    sessionPoolMax: undefined,
    projectConcurrency: undefined,
    projectIdleMs: undefined,
    // 0034 — who opened this loop. `supervisor` (systemd/launchd/cron) must
    // escalate questions to the board; a human-opened session may ask in its own
    // conversation first.
    openedBy: "supervisor",
    patrolInterval: DEFAULT_PATROL_SECONDS, // the SLA measurement period, not a schedule
    patrolIntervalExplicit: false, // true only when `--patrol-interval` was given
    maxConcurrency: undefined, // resolved below: flag > env > per-kind config > 8
    // The host CPU gate's threshold. No flag: install/environment policy, like
    // the kind order — a per-invocation value would make a pause unreproducible.
    cpuPausePct: undefined,
    // Host data-volume free-space low-watermark alert threshold in GiB (TP-0826).
    // Install/env policy (`MEERKAT_TASKPANEL_DISK_WARN_FREE_GB`); 0 disables.
    diskWarnFreeGb: undefined,
    // The host disk low-water hysteresis thresholds (GiB; 0 disables, TP-0828). Install/env policy.
    diskPauseFreeGb: undefined,
    diskResumeFreeGb: undefined,
    // BM-10 semantic turn watchdog budgets (ms; 0 disables). Install/env policy.
    turnIdleMs: undefined,
    turnToolMs: undefined,
    // TP-0829 orphan-session controlled auto-reap idle threshold (ms; 0 disables)
    // and per-card automatic recovery cap (0..10, default 2).
    orphanIdleReapMs: undefined,
    maxOrphanRecoveries: undefined,
    noDeliveryResume: undefined,
    modelSyncMs: undefined,
    claimUnassigned: undefined,
    recoverStale: undefined,
    recoverWedged: undefined,
    workflow: undefined,
    workflowMaxActions: undefined,
    reviewAgingMinutes: undefined,
    reworkMaxRounds: undefined,
    evolutionSliceRounds: undefined,
    evolutionMaxRounds: undefined,
    once: false,
    pingOnly: false,
    continueOnly: false,
    patrolOnly: false,
    subscribe: false,
    url: null,
    envFile: null,
    token: null,
    sseIdleMs: undefined,
    eventDebounceMs: undefined,
    eventDebounceMaxMs: undefined,
    eventContinue: undefined,
    eventContinueMinMs: undefined,
    patrolLlm: false,
    notify: null,
    dryRun: false,
    log: null,
    state: null,
    // Which input named the state directory: explicit | env | config | default | legacy.
    stateSource: null,
    slaLedger: null,
    workflowLedger: null,
    slaLeader: null,
    slaLastOk: null,
    slaPeer: null,
    boardLimit: DEFAULT_BOARD_LIMIT,
    trailLimit: DEFAULT_TRAIL_LIMIT,
    config: null,
    home: env.HOME || env.USERPROFILE || homedir(),
    cli: null,
    projectsJson: null,
    help: false,
    rolesDir: null,
    workspace: undefined,
    landing: undefined,
  };
}

/** Non-empty trimmed string, or `null` when absent/blank. */
function nonEmptyString(value) {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return trimmed === "" ? null : trimmed;
}

/**
 * Pure runtime-configuration resolver shared by startup (`parseArgs`) and
 * live hot reload (`config-reload.mjs`).
 *
 * Strictly enforces `flag > env > configFile > default` and recomputes derived
 * values (such as `projectConcurrency` falling back to `maxConcurrency`).
 *
 * @param {{
 *   rawFlags?: Record<string, unknown>,
 *   env?: NodeJS.ProcessEnv,
 *   configFile?: Record<string, string>,
 * }} [input]
 */
export function resolveRuntimeConfig({ rawFlags = {}, env = {}, configFile = {} } = {}) {
  const file = configFile && typeof configFile === "object" ? configFile : {};
  const slaLeader =
    nonEmptyString(rawFlags.slaLeader) ??
    nonEmptyString(env.MEERKAT_TASKPANEL_SLA_LEADER) ??
    nonEmptyString(file.MEERKAT_TASKPANEL_SLA_LEADER) ??
    null;
  const slaPeer =
    nonEmptyString(rawFlags.slaPeer) ??
    nonEmptyString(env.MEERKAT_TASKPANEL_SLA_PEER) ??
    nonEmptyString(file.MEERKAT_TASKPANEL_SLA_PEER) ??
    null;
  // The install-time kind order: process env wins, then the per-kind config.
  // `loadRoles` normalizes it to a full permutation; an absent/empty value is
  // the fixed default. There is deliberately no flag: install writes the order.
  const kindOrder =
    nonEmptyString(env.MEERKAT_TASKPANEL_AGENT_KIND_ORDER) ??
    nonEmptyString(file.MEERKAT_TASKPANEL_AGENT_KIND_ORDER) ??
    null;
  const rawRolesDir =
    nonEmptyString(rawFlags.rolesDir) ??
    nonEmptyString(env.MEERKAT_TASKPANEL_ROLES_DIR) ??
    nonEmptyString(file.MEERKAT_TASKPANEL_ROLES_DIR);
  const rolesDir = rawRolesDir !== null ? resolve(rawRolesDir) : null;
  // One concurrency cap for the whole fleet of card sessions: worker and review
  // share it and compete for the slots by demand. Zero is meaningful ("claim
  // nothing"), so this uses the non-negative resolver.
  const maxConcurrency = resolveNonNegative(
    {
      flag: rawFlags.maxConcurrency,
      env: env.MEERKAT_TASKPANEL_MAX_CONCURRENCY,
      file: file.MEERKAT_TASKPANEL_MAX_CONCURRENCY,
    },
    DEFAULT_MAX_CONCURRENCY,
  );
  // Cadences follow the same precedence as every other policy: flag > env >
  // the per-kind config the installer wrote > default. Invalid values are ignored,
  // never allowed to wedge a clock.
  const pingInterval = resolveIntervalSeconds({
    flag: rawFlags.pingInterval,
    env: env.MEERKAT_TASKPANEL_PING_INTERVAL,
    file: file.MEERKAT_TASKPANEL_PING_INTERVAL,
    fallback: DEFAULT_PING_SECONDS,
  });
  const continueInterval = resolveIntervalSeconds({
    flag: rawFlags.continueInterval,
    env: env.MEERKAT_TASKPANEL_CONTINUE_INTERVAL,
    file: file.MEERKAT_TASKPANEL_CONTINUE_INTERVAL,
    fallback: DEFAULT_CONTINUE_SECONDS,
  });
  const sessionMaxAgeMs =
    resolveNonNegative(
      {
        flag: rawFlags.sessionMaxAge,
        env: env.MEERKAT_TASKPANEL_SESSION_MAX_AGE,
        file: file.MEERKAT_TASKPANEL_SESSION_MAX_AGE,
      },
      24 * 60 * 60,
    ) * 1000;
  const sessionPollMs = Math.max(
    50,
    resolveNonNegative(
      {
        flag: rawFlags.sessionPollMs,
        env: env.MEERKAT_TASKPANEL_SESSION_POLL_MS,
        file: file.MEERKAT_TASKPANEL_SESSION_POLL_MS,
      },
      1000,
    ),
  );
  const sessionPoolMax = Math.max(
    1,
    resolvePositive(
      {
        flag: rawFlags.sessionPoolMax,
        env: env.MEERKAT_TASKPANEL_SESSION_POOL_MAX,
        file: file.MEERKAT_TASKPANEL_SESSION_POOL_MAX,
      },
      8,
    ),
  );
  const projectConcurrency = Math.max(
    1,
    resolvePositive(
      {
        flag: rawFlags.projectConcurrency,
        env: env.MEERKAT_TASKPANEL_PROJECT_CONCURRENCY,
        file: file.MEERKAT_TASKPANEL_PROJECT_CONCURRENCY,
      },
      maxConcurrency,
    ),
  );
  const projectIdleMs = resolveNonNegative(
    {
      flag: rawFlags.projectIdleMs,
      env: env.MEERKAT_TASKPANEL_PROJECT_IDLE_MS,
      file: file.MEERKAT_TASKPANEL_PROJECT_IDLE_MS,
    },
    30 * 60 * 1000,
  );
  // The whole-host CPU threshold. An invalid value falls back to the default:
  // a typo must never pause the board (or disable the brake) silently.
  const cpuPausePct = resolvePercent(
    {
      flag: rawFlags.cpuPausePct,
      env: env.MEERKAT_TASKPANEL_CPU_PAUSE_PCT,
      file: file.MEERKAT_TASKPANEL_CPU_PAUSE_PCT,
    },
    DEFAULT_CPU_PAUSE_PCT,
  );
  // Host data-volume low-watermark read-only alert threshold in GiB (TP-0826).
  // 0 disables alerting; an invalid value falls back to DEFAULT_DISK_WARN_FREE_GB.
  const diskWarnFreeGb = resolveNonNegativeFloat(
    {
      flag: rawFlags.diskWarnFreeGb,
      env: env[LOOP_ENV.DISK_WARN_FREE_GB],
      file: file[LOOP_ENV.DISK_WARN_FREE_GB],
    },
    DEFAULT_DISK_WARN_FREE_GB,
  );
  // The host disk low-water hysteresis thresholds (GiB; 0 disables pause gate, TP-0828).
  // Clamp resume >= pause so an operator raising the pause mark never inverts
  // the hysteresis band.
  const diskPauseFreeGb = resolveNonNegativeFloat(
    {
      flag: rawFlags.diskPauseFreeGb,
      env: env[LOOP_ENV.DISK_PAUSE_FREE_GB],
      file: file[LOOP_ENV.DISK_PAUSE_FREE_GB],
    },
    DEFAULT_DISK_PAUSE_FREE_GB,
  );
  const rawDiskResumeFreeGb = resolveNonNegativeFloat(
    {
      flag: rawFlags.diskResumeFreeGb,
      env: env[LOOP_ENV.DISK_RESUME_FREE_GB],
      file: file[LOOP_ENV.DISK_RESUME_FREE_GB],
    },
    DEFAULT_DISK_RESUME_FREE_GB,
  );
  const diskResumeFreeGb =
    diskPauseFreeGb > 0 ? Math.max(diskPauseFreeGb, rawDiskResumeFreeGb) : rawDiskResumeFreeGb;
  // BM-10 semantic turn watchdog budgets: idle silence vs tool-in-flight (ms;
  // 0 disables that leg). Invalid values fall back to the recorded defaults.
  const turnIdleMs = resolveStrictNonNegative(
    {
      flag: rawFlags.turnIdleMs,
      env: env[TURN_IDLE_MS_ENV],
      file: file[TURN_IDLE_MS_ENV],
    },
    DEFAULT_TURN_IDLE_MS,
  );
  const turnToolMs = resolveStrictNonNegative(
    {
      flag: rawFlags.turnToolMs,
      env: env[TURN_TOOL_MS_ENV],
      file: file[TURN_TOOL_MS_ENV],
    },
    DEFAULT_TURN_TOOL_MS,
  );
  // TP-0829 orphan-session controlled auto-reap threshold (ms; 0 disables)
  // and per-card automatic recovery cap (0..10, default 2).
  const orphanIdleReapMs = resolveStrictNonNegative(
    {
      flag: rawFlags.orphanIdleReapMs,
      env: env[ORPHAN_IDLE_REAP_MS_ENV],
      file: file[ORPHAN_IDLE_REAP_MS_ENV],
    },
    DEFAULT_ORPHAN_IDLE_REAP_MS,
  );
  const rawMaxOrphanRecoveries =
    rawFlags.maxOrphanRecoveries ??
    nonEmptyString(env[MAX_ORPHAN_RECOVERIES_ENV]) ??
    nonEmptyString(file[MAX_ORPHAN_RECOVERIES_ENV]);
  const rawOrphanText = String(rawMaxOrphanRecoveries ?? "").trim();
  const parsedOrphanRecoveries = /^\d+$/.test(rawOrphanText) ? Number.parseInt(rawOrphanText, 10) : Number.NaN;
  const maxOrphanRecoveries =
    Number.isInteger(parsedOrphanRecoveries) &&
    parsedOrphanRecoveries >= 0 &&
    parsedOrphanRecoveries <= MAX_ORPHAN_RECOVERIES_CAP
      ? parsedOrphanRecoveries
      : DEFAULT_MAX_ORPHAN_RECOVERIES;
  const noDeliveryResume = resolveNoDeliveryResume({
    flag: rawFlags.noDeliveryResume,
    env: env[NO_DELIVERY_RESUME_ENV],
    file,
    fallback: DEFAULT_NO_DELIVERY_RESUME,
  });
  // TP-0837 — slow-path periodic fallback interval for model catalog probing (ms; 0 disables).
  const modelSyncMs = resolveStrictNonNegative(
    {
      flag: rawFlags.modelSyncMs,
      env: env[MODEL_SYNC_MS_ENV],
      file: file[MODEL_SYNC_MS_ENV],
    },
    DEFAULT_MODEL_SYNC_MS,
  );
  // BM-12 run steering retry cap before `retryable` escalates to `failed`.
  const rawMaxAttempts =
    rawFlags.supplementMaxAttempts ??
    nonEmptyString(env[SUPPLEMENT_MAX_ATTEMPTS_ENV]) ??
    nonEmptyString(file[SUPPLEMENT_MAX_ATTEMPTS_ENV]);
  const parsedMaxAttempts = Number.parseInt(String(rawMaxAttempts ?? "").trim(), 10);
  const supplementMaxAttempts =
    Number.isInteger(parsedMaxAttempts) && parsedMaxAttempts >= 1 && parsedMaxAttempts <= 10
      ? parsedMaxAttempts
      : SUPPLEMENT_MAX_ATTEMPTS_DEFAULT;
  // A git project's cards get their own worktree by default. `shared` is the
  // explicit old behaviour: every card in the project's checkout.
  const workspaceMode = String(
    rawFlags.workspace ??
      nonEmptyString(env.MEERKAT_TASKPANEL_WORKSPACE) ??
      nonEmptyString(file.MEERKAT_TASKPANEL_WORKSPACE) ??
      "worktree",
  ).trim();
  if (workspaceMode !== "worktree" && workspaceMode !== "shared") {
    throw new Error(
      `--workspace / MEERKAT_TASKPANEL_WORKSPACE must be worktree or shared, got '${workspaceMode}'`,
    );
  }
  // How acceptance lands a lane. `integration` (the default) merges in the
  // project's own integration worktree and advances the ref, leaving the
  // human's checkout untouched; `checkout` is the old in-checkout merge.
  const landing = String(
    rawFlags.landing ??
      nonEmptyString(env.MEERKAT_TASKPANEL_LANDING) ??
      nonEmptyString(file.MEERKAT_TASKPANEL_LANDING) ??
      "integration",
  ).trim();
  if (landing !== "integration" && landing !== "checkout") {
    throw new Error(
      `--landing / MEERKAT_TASKPANEL_LANDING must be integration or checkout, got '${landing}'`,
    );
  }
  // TP-0585 — the runtime directory GC's kill switch: `off` stops the sweeper
  // entirely, every other value (or none) runs it on the patrol pass.
  const rawRuntimeGc = String(
    rawFlags.runtimeGc ??
      nonEmptyString(env[RUNTIME_GC_ENV]) ??
      nonEmptyString(file[RUNTIME_GC_ENV]) ??
      "on",
  )
    .trim()
    .toLowerCase();
  if (rawRuntimeGc !== "on" && rawRuntimeGc !== "off") {
    throw new Error(`MEERKAT_TASKPANEL_RUNTIME_GC must be on or off, got '${rawRuntimeGc}'`);
  }
  const runtimeGc = rawRuntimeGc !== "off";
  // The flag is a retirement shim: `=no` is inert, anything else threw above.
  // Environment/config keep flag > env > config without resurrecting the mode.
  const flagValue = rawFlags.subagentBackground; // undefined, or false from `=no`
  const envValue = parseYesNo(env.MEERKAT_TASKPANEL_SUBAGENT_BACKGROUND);
  const configValue = parseYesNo(file.MEERKAT_TASKPANEL_SUBAGENT_BACKGROUND);
  const background = flagValue === false ? false : envValue ?? configValue ?? false;
  if (background === true) throw new Error(BACKGROUND_RETIRED);
  const subagentBackground =
    flagValue === false || envValue === false || configValue === false ? false : undefined;

  return {
    slaLeader,
    slaPeer,
    kindOrder,
    rolesDir,
    maxConcurrency,
    pingInterval,
    continueInterval,
    sessionMaxAgeMs,
    sessionPollMs,
    sessionPoolMax,
    projectConcurrency,
    projectIdleMs,
    cpuPausePct,
    diskWarnFreeGb,
    diskPauseFreeGb,
    diskResumeFreeGb,
    turnIdleMs,
    turnToolMs,
    orphanIdleReapMs,
    maxOrphanRecoveries,
    noDeliveryResume,
    modelSyncMs,
    supplementMaxAttempts,
    workspace: workspaceMode,
    landing,
    runtimeGc,
    ...(subagentBackground === undefined ? {} : { subagentBackground }),
  };
}

/** @param {string[]} argv */
export function parseArgs(argv, env = process.env) {
  const opts = defaultOptions(env);

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    const equals = arg.startsWith("--") ? arg.indexOf("=") : -1;
    const name = equals === -1 ? arg : arg.slice(0, equals);

    if (name === "-h" || name === "--help") {
      opts.help = true;
      continue;
    }

    const spec = FLAGS.get(name);
    if (spec === undefined) throw new Error(`unknown option: ${arg}`);

    if (spec.kind === "switch" || (spec.kind === "toggle" && equals === -1)) {
      if (spec.kind === "switch" && equals !== -1) throw new Error(`unknown option: ${arg}`);
      spec.set(opts);
      continue;
    }

    let value;
    if (equals !== -1) value = arg.slice(equals + 1);
    else {
      value = argv[++i];
      if (value === undefined) throw new Error(`${name} requires a value`);
    }
    spec.set(opts, value);
  }

  if (!(opts.actorKind in AGENT_DIRS)) {
    throw new Error(`unknown actor kind '${opts.actorKind}' (expected ${Object.keys(AGENT_DIRS).join("|")})`);
  }

  // Snapshot the raw CLI flag inputs and startup environment before merging
  // file/default values so hot reload can re-run `resolveRuntimeConfig` with
  // exact `flag > env > configFile > default` precedence.
  const rawFlags = {
    rolesDir: opts.rolesDir,
    pingInterval: opts.pingInterval,
    continueInterval: opts.continueInterval,
    continue: opts.continue,
    sessionMaxAge: opts.sessionMaxAge,
    sessionPollMs: opts.sessionPollMs,
    sessionPoolMax: opts.sessionPoolMax,
    projectConcurrency: opts.projectConcurrency,
    projectIdleMs: opts.projectIdleMs,
    maxConcurrency: opts.maxConcurrency,
    cpuPausePct: opts.cpuPausePct,
    diskWarnFreeGb: opts.diskWarnFreeGb,
    diskPauseFreeGb: opts.diskPauseFreeGb,
    diskResumeFreeGb: opts.diskResumeFreeGb,
    turnIdleMs: opts.turnIdleMs,
    turnToolMs: opts.turnToolMs,
    orphanIdleReapMs: opts.orphanIdleReapMs,
    maxOrphanRecoveries: opts.maxOrphanRecoveries,
    noDeliveryResume: opts.noDeliveryResume,
    supplementMaxAttempts: opts.supplementMaxAttempts,
    claimUnassigned: opts.claimUnassigned,
    recoverStale: opts.recoverStale,
    recoverWedged: opts.recoverWedged,
    workflow: opts.workflow,
    workflowMaxActions: opts.workflowMaxActions,
    reviewAgingMinutes: opts.reviewAgingMinutes,
    reworkMaxRounds: opts.reworkMaxRounds,
    evolutionSliceRounds: opts.evolutionSliceRounds,
    evolutionMaxRounds: opts.evolutionMaxRounds,
    eventContinue: opts.eventContinue,
    slaLeader: opts.slaLeader,
    slaPeer: opts.slaPeer,
    workspace: opts.workspace,
    landing: opts.landing,
    runtimeGc: opts.runtimeGc,
    subagentBackground: opts.subagentBackground,
  };
  opts.rawFlags = rawFlags;
  opts.rawEnv = { ...env };

  // The per-kind config is read before the state default: it may name the state
  // directory (`MEERKAT_TASKPANEL_STATE_DIR`).
  // `--config` is the explicit override and fills the value first.
  opts.kindConfigDefault = resolveKindConfigPath({ actorKind: opts.actorKind, env });
  opts.config ??= opts.kindConfigDefault;
  opts.configFile = readConfigFile(opts.config);

  // One log for every actor kind, at the program root: the file answers "where
  // are this product's logs" without the agent-kind table. `--home` moves the
  // roles; it no longer moves the log or the loop state.
  opts.log ??= loopLogPath(resolveConfigDir({ env }));
  const loopState = resolveLoopState({
    stateFile: opts.state,
    home: opts.home,
    actorKind: opts.actorKind,
    env,
    config: opts.configFile,
  });
  opts.stateSource = loopState.source;
  opts.state ??= join(loopState.dir, STATE_FILES.supervisor);
  // The lock and the ledgers sit beside the worker registry, never inside it: an
  // entry there would consume a worker slot.
  const beside = statePaths(opts.state);
  opts.continueState ??= beside.continueState;
  opts.slaLedger ??= beside.slaLedger;
  opts.workflowLedger ??= beside.workflowLedger;
  opts.slaLastOk ??= beside.slaLastOk;
  opts.agents = resolveWriterIdentity(opts.agents, env);
  // The resident pool. State files sit beside --state; `--session-state` names
  // the sessions file itself, for an operator who needs it elsewhere.
  opts.sessionState ??= join(dirname(opts.state), "sessions.state.json");
  Object.assign(opts, resolveRuntimeConfig({ rawFlags, env, configFile: opts.configFile }));
  const resident = String(opts.resident ?? "auto").trim().toLowerCase();
  if (resident !== "auto" && resident !== "no") throw new Error("--resident must be auto or no");
  opts.resident = resident;
  const control = String(opts.control ?? CONTROL_MODE.INTERNAL).trim().toLowerCase();
  if (control !== CONTROL_MODE.INTERNAL && control !== CONTROL_MODE.EXTERNAL) {
    throw new Error("--control must be internal or external");
  }
  if (control === CONTROL_MODE.EXTERNAL && opts.session !== true) {
    throw new Error("--control=external requires --session");
  }
  opts.control = control;
  opts.repo ??= defaultRepo(opts.config);
  opts.cli ??= join(opts.repo, "src", "cli", "index.mjs");
  opts.projectsJson ??= defaultProjectsJson(env);
  opts.sseIdleMs ??= SSE_SUBSCRIBE_IDLE_MS;
  opts.eventDebounceMs ??= EVENT_DEBOUNCE_MS;
  opts.eventDebounceMaxMs ??= EVENT_DEBOUNCE_MAX_MS;
  opts.eventContinueMinMs ??= EVENT_CONTINUE_MIN_MS;
  return opts;
}

/**
 * Which clock (or one-shot entry) this invocation selects.
 *
 * `null` means daemon: ping + continue. A bare `--once` remains the old
 * supervisor's behaviour on purpose — an upgrade without `--force` leaves the
 * previously installed poll unit in place, and that unit must keep discovering
 * work rather than silently becoming a ping. The installed units are explicit
 * (`--ping-only` / `--continue-only`).
 *
 * @param {object} opts
 * @returns {"ping"|"continue"|"patrol"|"poll"|"subscribe"|"session"|null}
 */
export function selectMode(opts) {
  if (opts.session) {
    if (opts.once || opts.pingOnly || opts.continueOnly || opts.patrolOnly || opts.subscribe || opts.dryRun) {
      throw new Error(
        "--session is a daemon mode; it cannot be combined with --once, --dry-run, --subscribe or another selector",
      );
    }
    return "session";
  }
  if (opts.subscribe) {
    if (opts.once || opts.pingOnly || opts.continueOnly || opts.patrolOnly) {
      throw new Error("--subscribe is a daemon mode; it cannot be combined with --once or another selector");
    }
    if (opts.dryRun) {
      throw new Error("--subscribe is a daemon mode; --dry-run is not supported");
    }
    return "subscribe";
  }
  const selectors = [
    opts.pingOnly ? "ping" : null,
    opts.continueOnly ? "continue" : null,
    opts.patrolOnly ? "patrol" : null,
  ].filter(Boolean);
  if (selectors.length > 1) {
    throw new Error("choose one of --ping-only, --continue-only, --patrol-only");
  }
  if (selectors.length === 1) {
    if (!opts.once) throw new Error(`${selectors[0]} requires --once`);
    return selectors[0];
  }
  if (opts.once) return "poll";
  return null;
}

/**
 * The worker-lane agents discovery found on this host, in discovery order.
 *
 * @param {object|null} roleSet
 * @returns {string[]}
 */
export function workerAgents(roleSet) {
  return (Array.isArray(roleSet?.roles) ? roleSet.roles : [])
    .filter((role) => !Array.isArray(role.lanes) || role.lanes.includes(ROLE_LANE.WORKER))
    .map((role) => role.agent)
    .filter((agent) => typeof agent === "string" && agent.trim() !== "");
}

/**
 * Whether a board identity is a worked role — the review lane and the work lane
 * share one identity when it is.
 *
 * @param {object|null} roleSet
 * @param {string|null} agent
 * @returns {boolean}
 */
export function roleIsWorker(roleSet, agent) {
  if (typeof agent !== "string" || agent.trim() === "") return false;
  const key = agent.trim().toLowerCase();
  return (Array.isArray(roleSet?.roles) ? roleSet.roles : []).some(
    (role) =>
      (!Array.isArray(role.lanes) || role.lanes.includes(ROLE_LANE.WORKER)) &&
      (role.agent.toLowerCase() === key || role.id.toLowerCase() === key),
  );
}

/** The reviewer-lane agents discovery found on this host, in discovery order. */
export function reviewerAgents(roleSet) {
  return (Array.isArray(roleSet?.roles) ? roleSet.roles : [])
    .filter((role) => Array.isArray(role.lanes) && role.lanes.includes("reviewer"))
    .map((role) => role.agent)
    .filter((agent) => typeof agent === "string" && agent.trim() !== "");
}

/** Whether a board identity names an installed reviewer-lane role. */
export function roleIsReviewer(roleSet, agent) {
  if (typeof agent !== "string" || agent.trim() === "") return false;
  const key = agent.trim().toLowerCase();
  return (Array.isArray(roleSet?.roles) ? roleSet.roles : []).some(
    (role) =>
      Array.isArray(role.lanes) &&
      role.lanes.includes("reviewer") &&
      (role.agent.toLowerCase() === key || role.id.toLowerCase() === key),
  );
}

/**
 * The board identities a poll may claim for: every discovered worker-lane role,
 * plus every discovered reviewer-lane role.
 *
 * Discovery is the routing, so this is the one scan-set reader: the key that
 * used to list the names by hand is gone, and a writer identity with no role
 * skill can write without ever making its name claimable.
 *
 * @param {{roleSet?: object|null}} [input]
 * @returns {string[]}
 */
export function effectiveScanAgents({ roleSet = null } = {}) {
  const scan = [];
  const add = (value) => {
    if (typeof value !== "string") return;
    const name = value.trim();
    if (name !== "" && !scan.includes(name)) scan.push(name);
  };
  for (const agent of workerAgents(roleSet)) add(agent);
  for (const agent of reviewerAgents(roleSet)) add(agent);
  return scan;
}

/**
 * Resolve the policies every entry shares, from the same flag/env/config
 * precedence the original supervisor used.
 *
 * @param {object} opts
 * @param {NodeJS.ProcessEnv} [env]
 * @returns {{config: object, continueEnabled: boolean, eventContinueEnabled: boolean}}
 */
/**
 * The loop's own board identity — the writer, never the claim set.
 *
 * Explicit `--agent` flags win (the installer renders one into every scheduling
 * unit); else `TASKCTL_AGENT` (the shim supplies it); else the OS user. A writer
 * identity with no role skill still writes, but its name is not scanned: what
 * the loop claims for is {@link effectiveScanAgents}.
 *
 * @param {string[]|undefined} agents the `--agent` flags already parsed
 * @param {NodeJS.ProcessEnv} [env]
 * @returns {string[]}
 */
export function resolveWriterIdentity(agents, env = process.env) {
  if (Array.isArray(agents) && agents.length > 0) return [...agents];
  return [env.TASKCTL_AGENT || env.USER || env.LOGNAME || "agent"];
}

export function resolveLoopConfig(opts, env = process.env) {
  const configFile = opts.configFile ?? readConfigFile(opts.config);
  const claimUnassigned = resolveClaimUnassigned({
    flag: opts.claimUnassigned,
    // legacy-name-compat: accept the pre-rename env var too.
    env: env.MEERKAT_TASKPANEL_CLAIM_UNASSIGNED,
    file: configFile,
  });
  const recoverStale = resolveRecoverStale({
    flag: opts.recoverStale,
    env: env.MEERKAT_TASKPANEL_RECOVER_STALE,
    file: configFile,
  });
  const recoverWedged = resolveRecoverWedged({
    flag: opts.recoverWedged,
    env: env.MEERKAT_TASKPANEL_RECOVER_WEDGED,
    file: configFile,
  });
  const workflow = resolveWorkflowConfig({
    flags: {
      workflow: opts.workflow,
      workflowMaxActions: opts.workflowMaxActions,
      reviewAgingMinutes: opts.reviewAgingMinutes,
      reworkMaxRounds: opts.reworkMaxRounds,
      evolutionSliceRounds: opts.evolutionSliceRounds,
      evolutionMaxRounds: opts.evolutionMaxRounds,
    },
    env,
    file: configFile,
  });
  const config = {
    maxConcurrency: opts.maxConcurrency,
    claimUnassigned,
    recoverStale,
    recoverWedged,
    patrolLlm: opts.patrolLlm,
    actorKind: opts.actorKind,
    workflow: workflow.workflow,
    maxActions: workflow.maxActions,
    reviewAgingMs: workflow.reviewAgingMs,
    reworkMaxRounds: workflow.reworkMaxRounds,
    evolutionSliceRounds: workflow.evolutionSliceRounds,
    evolutionMaxRounds: workflow.evolutionMaxRounds,
  };
  return {
    config,
    continueEnabled: resolveContinueEnabled({
      flag: opts.continue,
      env: env.MEERKAT_TASKPANEL_CONTINUE,
      file: configFile,
    }),
    eventContinueEnabled: resolveContinueEnabled({
      flag: opts.eventContinue,
      env: env.MEERKAT_TASKPANEL_EVENT_CONTINUE,
      file: configFile,
      key: LOOP_ENV.EVENT_CONTINUE,
    }),
  };
}

export const USAGE = `Usage: taskctl <patrol|workflow|poll|tick|console|doctor|loop|run|subscribe|pool> [options]

Every runtime command is top-level; this page lists the shared options. The
names map onto the entries below: \`pool\` is the resident pool, \`subscribe\` the
event daemon, \`run --ping-once\` / \`--continue-once\` the one-shot clocks.

The loop's scheduler. In its default resident shape it owns a session pool:
  session    long-lived — one card session per card (worker or review, cwd = the
             card's directory) plus one director lane per project directory.
It also owns two clocks:
  ping       every ${DEFAULT_PING_SECONDS}s — prune dead worker pids; no board read, no LLM.
  continue   every ${DEFAULT_CONTINUE_SECONDS}s — run patrol → workflow → poll in-process
             "Continue" prompt; that turn runs the poll, patrol and workflow entries.
             With no resident pool it runs patrol + workflow one-shot and claims nothing.

--subscribe adds an optional event daemon beside those clocks: it follows the
hub's shared stream and asks for a tick when a dispatch-relevant event arrives.
The clocks stay as the fallback (and as the only path for time-based work).

Options:
  --agent <name>            The loop's own board identity — the writer, not the
                            claim set. Repeatable / comma-separated. Default:
                            $TASKCTL_AGENT, then $USER. What the loop claims for
                            is every discovered worker role (plus the reviewer).
  --roles-dir <path>        Optional team roles root. Default: the project's
                            .meerkat/roles, then the loop skill's roles/.
  --actor-kind ${loopActorKindPipe()}
                            Which actor kind to wake (default: claude).
  --repo <path>             Repository root (default: this checkout; an agent-installed
                            copy takes it from --config — MEERKAT_TASKPANEL_REPO).
  --ping-interval <sec>     Liveness clock (default: ${DEFAULT_PING_SECONDS}).
  --continue-interval <sec> Judgment clock (default: ${DEFAULT_CONTINUE_SECONDS} = 10 minutes).
  --continue=yes|no         Enable the tick (default: yes). A tick runs patrol,
                            workflow and poll in-process under one lock.
  --continue-state <path>   Tick lock (default: continue.state.json beside --state).
  --control=internal|external
                            Marks a pool started by a live session (external);
                            it changes neither the pool's lifetime nor what it
                            dispatches, and there is no LLM control turn.
  --resident=auto|no        Use a live resident pool for continue (default: auto);
                            no forces the one-shot fallback with poll skipped.
  --session-state <path>    Sessions state file (default: sessions.state.json beside --state).
  --session-max-age <sec>   Fresh conversation after this age (default: 86400; 0 = never).
  --opened-by human|supervisor  Who started this loop (default: supervisor).
                            A supervisor-started loop escalates questions to the
                            board; a human-opened one may ask its own operator.
  --session-poll-ms <ms>    Queue poll interval (default: 1000).
  --session-pool-max <n>    Max resident lane sessions (default: 8).
  --project-concurrency <n> Max live card sessions per project (default: --max-concurrency).
  --workspace <worktree|shared>
                            Per-card git worktree for a git project (default: worktree).
  --landing <integration|checkout>
                            Where acceptance merges: the project's integration
                            worktree, advancing merge_ref (default), or the
                            project checkout.
  --project-idle-ms <ms>    Close an idle lane session after this (default: 1800000).
  --once                    Internal one-shot switch; the documented form is
                            \`taskctl run --ping-once|--continue-once\`.
  --ping-only               With --once, prune the worker registry and exit.
  --continue-only           With --once, run one tick.
  --url <url>               Board URL (default: TASKD_URL in the process env or
                            install-root .env, then the runtime pointer).
  --env-file <path>         Config file (default: MEERKAT_TASKPANEL_ENV_FILE,
                            then <repo>/.env).
  --token <token>           Board token (default: $TASKD_TOKEN / TASKD_TOKEN_FILE
                            / pointer tokenFile).
  --sse-idle-ms <ms>        Reconnect after this much stream silence (default: 45000).
  --event-debounce-ms <ms>  Coalesce a burst of events (default: 300).
  --event-debounce-max-ms <ms>
                            Never delay the first pending event past this (default: 2000).
  --event-continue=yes|no   Let events wake a tick (default: yes).
  --event-continue-min-ms <ms>
                            At most one event-triggered turn per interval (default: 60000).
  --patrol-interval <sec>   SLA measurement period P (default: the board's
                            TASKD_SLA_PERIOD_SECONDS, else ${DEFAULT_PATROL_SECONDS}). It no longer
                            schedules anything; an explicit value overrides the board.
  --max-concurrency <n>     Max concurrent card sessions. Worker and review sessions
                            share this cap and compete for slots by demand; no per-role
                            reservation (default: ${DEFAULT_MAX_CONCURRENCY}; at 8 the nominal
                            working set is 6 workers + 2 reviews).
  --claim-unassigned=yes|no Also claim unassigned cards (default: yes).
  --assignee-only           Alias for --claim-unassigned=no.
  --recover-stale=yes|no    Also recover stale in_progress claims (default: yes).
  --recover-wedged=yes|no   Stop a pool stuck in the starting phase (5 min +
                            60 s grace) (default: yes). A running pool is never
                            stopped; a stale heartbeat is only reported.
  --workflow=yes|no         Run the workflow pass in each tick (default: yes).
  --reviewer <agent>        Deprecated no-op (the review card's assignee picks the role).
  --workflow-max-actions <n> Max workflow writes per pass (constant 20; a larger
                            value clamps back — breaker, not knob).
  --review-aging-minutes <n> Report a silent review card after this long (default: 60).
  --rework-max-rounds <n>   Park a card after this many review rejections since
                            its last hold (constant 4; a larger value clamps back).
  --evolution-slice-rounds <n>
                            Default checkpoint cadence for an evolution with no
                            frozen slice (1..12, default 12).
  --evolution-max-rounds <n>
                            Default safety cap for an evolution with no frozen cap
                            (default 12; 13..64 clamps back — only a card's own
                            frozen max_rounds may exceed it).
  --patrol-llm=yes|no       Allow patrol to start an LLM turn (default: no).
  --notify <cmd>            Run <cmd> with each patrol alert as JSON on stdin.
  --dry-run                 Print intended actions; write nothing, spawn nothing.
  --log <path>              Append log lines here (default: <config root>/logs/supervisor.log — one file for every actor kind).
  --state <path>            Worker registry (default: <config root>/loop/supervisor.state.json;
                            env: MEERKAT_TASKPANEL_STATE_DIR).
  --sla-ledger <path>       SLA de-duplication ledger (default: a sibling of --state).
  --workflow-ledger <path>  Workflow alert de-duplication ledger (default: a sibling of --state).
  --sla-leader <id>         The author id the leader writes under (default: the board's human
                            decision authority). Passed to sla list|get.
  --sla-last-ok <path>      This mechanism's last-successful-run marker.
  --sla-peer <path>         The peer inspector's last-ok marker (a local file; the board cannot
                            see it, so this one row is computed here).
  --board-limit <n>         Max cards a lane reads (default: ${DEFAULT_BOARD_LIMIT}); the workflow
                            decision snapshot and the SLA snapshot are complete and not capped.
  --trail-limit <n>         Max comment trails per SLA read (default: ${DEFAULT_TRAIL_LIMIT}); passed
                            to sla list.
  --config <path>           Per-kind config (default: <program root>/.env.<actor-kind>;
                            env: MEERKAT_TASKPANEL_CONFIG_DIR).
  --home <path>             Home the agent directories (skills, roles) derive from (default: $HOME);
                            it does not select the log or the loop state.
  --cli <path>              taskctl entry (default: <repo>/src/cli/index.mjs).
  -h, --help                Show this help

The deterministic passes are also runnable on their own:
  taskctl patrol     notify-only SLA rows (${PEER_MECHANISM}; peer watchdog ${PEER_LIVENESS_K}x${PEER_PERIOD_MIN}min)
  taskctl workflow   apply the board's workflow plan
  taskctl poll       scan → atomic claim → enqueue the handoff;
                                          the resident pool spawns the worker session`;

