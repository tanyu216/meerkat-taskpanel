/**
 * The resident session pool — the loop's long-lived agent conversations.
 *
 * One **card** session per card — worker or review — plus one **director** lane
 * per project directory for every decision row. The director decision turn runs
 * in the directory's project context; at a replan or checkpoint it may spawn at
 * most three one-shot lens children (ADR 0036), which stay untracked.
 *
 * The pool manager owns the queues, routing, ledger, concurrency, heartbeat,
 * idle eviction and resume. It never speaks the board's HTTP API: the
 * supervisor's tick runs `taskctl patrol|workflow|poll`, the poll pass
 * writes the card queue, and the pool's one board write is the card's session
 * row through `taskctl session set|close` (`board-session.mjs`).
 *
 * Node builtins only; no network, no dependencies.
 */

import { randomUUID } from "node:crypto";
import { accessSync, constants, existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, delimiter, dirname, join } from "node:path";

import {
  BLOCKED_REASON,
  COMMENT_KIND,
  ROLE_LANE,
  SESSION_STATUS,
  TURN_OUTCOME,
} from "../foundation/board-vocabulary.mjs";
import { MEERKAT_PROCESS_DIR, cardDirRel, cardFileRel, taskDirName } from "../foundation/card-brief.mjs";
import { acquireDirLock } from "../foundation/dir-lock.mjs";
import {
  STATUS_AWAITING,
  STATUS_BACKLOG,
  STATUS_BLOCKED,
  STATUS_CANCELED,
  STATUS_DONE,
  STATUS_IN_PROGRESS,
  STATUS_IN_REVIEW,
  STATUS_TODO,
  AGENT_ENV,
  AGENT_TURN_ENV,
  HEARTBEAT_FRESH_MS,
  HEARTBEAT_WAITING_META_KEY,
  HEARTBEAT_WAITING_STALE_MS,
  LANE_ENV,
  BOARD_ACTOR_ID, SYSTEM_KIND, UNKNOWN_VALUE,
} from "../foundation/constants.mjs";
import { CLI_EXIT } from "../foundation/constants.mjs";
import { pidMatches, processStartToken } from "../foundation/daemon-state.mjs";
import { ERROR_CODE } from "../foundation/errors.mjs";
import { isAbsoluteForPlatform } from "../foundation/fs-atomic.mjs";
import { createCpuSampler } from "../foundation/host-cpu.mjs";
import { checkDiskGate, isEnospcError, isTransientIoError, readDiskFreeGb } from "../foundation/host-disk.mjs";
import { acquireFileLock, releaseFileLock } from "../foundation/file-lock.mjs";
import {
  loadRoles,
  resolveDirectorSkill,
  roleVariant,
  selectRole,
  selectWorkerRole,
  skillFingerprint,
  skillLoadMode,
} from "../foundation/roles.mjs";
import {
  buildSessionSystemPrompt,
  resolveNoDeliveryResume,
  REVIEWER_SYSTEM_PROMPT_FALLBACK,
  WORKER_SYSTEM_PROMPT_FALLBACK,
} from "../foundation/scheduling.mjs";
import { invokeInterrupt } from "./adapter-capabilities.mjs";
import { createSupervisorConfigManager } from "./config-reload.mjs";
import { holdCard } from "./holds.mjs";
import {
  holdsClaim,
  interruptRequestForRow,
  readInterruptRequestIndex,
  removeInterruptRequest,
} from "./interrupts.mjs";
import {
  clearRetiredSessionTokens,
  createKindPool,
  invokeResumeRejected,
  listActiveSessionTokens,
  listRetiredSessionTokens,
} from "./kind-session.mjs";
import { createRuntimeWatcher } from "./runtime-watch.mjs";
import { agentPaths } from "./options.mjs";
import {
  ORPHAN_RECOVERY_ACTION,
  ORPHAN_RECOVERY_EVENT,
  classifyOrphanedSession,
  evaluateHeartbeatStale,
  formatOrphanEscalationBody,
  latestActivityMs,
  readOrphanRecoveryLedger,
  recordOrphanRecoveryEvent,
} from "./orphan-recovery.mjs";
import {
  findProcessesByEnvTokens,
  isAgentCliCommand,
  isSharedAgentServerCommand,
  listChildProcesses,
  readProcessInfo,
  reapVerifiedPids,
  verifyRecordReapEligibility,
} from "./process-reaper.mjs";
import { createQuestionLane } from "./question-lane.mjs";
import { createSessionDrains, INTERRUPT_SETTLE_MS } from "./session-drains.mjs";
import {
  advanceUsageSession,
  createSessionTelemetry,
  TELEMETRY_SYNC_MS,
} from "./session-telemetry.mjs";
import {
  readCardForRedispatch,
  readCardLiveness,
  readCheckpointOutcome,
  readIntakeOutcome,
  readOpenQuestionForCard,
  readQuestionOutcome,
  readRedispatchContext,
  readReplanOutcome,
  readRouteOutcome,
  readTriageOutcome,
} from "./board-port.mjs";
import { drainInFlight, runCli, runCliAsync } from "./runtime.mjs";
import { createBoardSession } from "./board-session.mjs";
import {
  FAILURE_REASON,
  classifyNoDeliverySubreason,
  classifyTurnError,
  formatLastToolSummary,
  formatTurnEndDiagnostic,
  holdPolicyForFailureReason,
  isRetryableFailureReason,
  isTransientTurnError,
} from "./turn-errors.mjs";
import {
  RESUME_REJECTED,
  canInPlaceFreshRerun,
  evaluateSessionPoison,
  isPoisonedSession,
  mergePoisonedSessions,
  resolveResumeRejected,
  retirePoisonedSession,
} from "./resume-lifecycle.mjs";
import {
  appendWorkerTurn,
  buildWorkerDispatchPrompt,
  buildWorkerReplayPrompt,
  buildWorkerResumePrompt,
  buildWorkerReworkPrompt,
  copyWorkerTranscript,
  dropOlderWorkerRecords,
  isWorkerKey,
  moveWorkerTranscript,
  parseWorkerKey,
  planWorkerCarry,
  planWorkerOpen,
  readWorkerSessions,
  readWorkerTranscript,
  roundOf,
  transcriptFile,
  workerKey,
} from "./worker-session.mjs";
import {
  claimCards,
  completeCards,
  DEFAULT_CARD_MAX_ATTEMPTS,
  dispatchFenceOf,
  enqueueCard,
  ensureStateDir,
  isQuestionRow,
  isTerminalCardRow,
  pinCardSession,
  pruneCards,
  readCards,
  readJsonFile,
  recoverDeadRows,
  recoverStaleCards,
  requeueCards,
  resumeCards,
  retireLegacyDispatched,
  startCardDispatch,
  writeJsonFile,
} from "./queue.mjs";
import {
  liveSubagents,
  prune,
  readLedger,
  upsertSubagent,
  writeLedger,
  isLive,
} from "./ledger.mjs";

/** Role warnings are configuration noise; say each one once per process. */
const loggedRoleWarnings = new Set();

function describePendingTasks(pendingTasks) {
  if (!Array.isArray(pendingTasks) || pendingTasks.length === 0) return "";
  return pendingTasks
    .slice(0, 5)
    .map((task) => {
      const name = typeof task?.name === "string" && task.name.trim() !== "" ? task.name.trim() : "background_job";
      const cmd = typeof task?.command === "string" && task.command.trim() !== ""
        ? ` (${task.command.trim().slice(0, 120)})`
        : "";
      return `${name}${cmd}`;
    })
    .join("; ");
}

/**
 * Build the one-shot contextual resume prompt sent on the same live session
 * when a turn exits cleanly without delivering or asking (`agent_no_delivery`,
 * TP-0854).
 *
 * @param {{
 *   lastAssistantText?: string|null,
 *   pendingWork?: boolean,
 *   pendingBackgroundTasks?: Array<{id?: string, name?: string, command?: string|null}>,
 *   review?: boolean,
 * }} [input]
 * @returns {string}
 */
export function buildNoDeliveryResumePrompt(input = {}) {
  const lastText =
    typeof input.lastAssistantText === "string" && input.lastAssistantText.trim() !== ""
      ? input.lastAssistantText.trim().slice(0, 4_000)
      : null;
  const pendingTasks = Array.isArray(input.pendingBackgroundTasks) ? input.pendingBackgroundTasks : [];
  const hasPending = input.pendingWork === true || pendingTasks.length > 0;
  const lines = [];
  if (lastText !== null) {
    lines.push("Your previous assistant message was:", "", lastText, "");
  }
  if (input.review === true) {
    lines.push(
      "Your previous review turn ended without delivering a verdict.",
      "Finish your review and deliver your verdict (`taskctl issue deliver ...`), or if blocked ask a question with `taskctl comment add ... --kind question` and `taskctl issue wait`.",
    );
  } else {
    lines.push(
      "Your previous turn ended without delivering or asking a question.",
      "If you have background work still running, poll or wait for its result first; if you still cannot finish within this turn, deliver a partial report with logs or ask a question (`taskctl comment add ... --kind question` + `taskctl issue wait`).",
    );
  }
  if (hasPending) {
    const summary = describePendingTasks(pendingTasks);
    lines.push(
      "",
      `Pending background work detected (${pendingTasks.length || 1})${summary ? `: ${summary}` : ""}.`,
    );
  }
  return lines.join("\n");
}

/**
 * Build the diagnostic system `question` comment body written when a card is
 * parked for `agent_no_delivery` (`blocked_reason=worker_no_delivery`,
 * `hold_code=WORKER_NO_DELIVERY`, TP-0854 / TP-0862).
 *
 * @param {{
 *   error?: string|null,
 *   lastAssistantText?: string|null,
 *   pendingWork?: boolean,
 *   pendingBackgroundTasks?: Array<{id?: string, name?: string, command?: string|null}>,
 *   resumeAttempted?: boolean,
 *   subreason?: string|null,
 *   lastTool?: object|null,
 *   sessionExit?: string|null,
 *   durationMs?: number|null,
 *   delivered?: boolean,
 * }} [input]
 * @returns {string}
 */
export function formatNoDeliveryHoldBody(input = {}) {
  const errorText = String(input.error ?? "worker turn ended without delivering or asking").slice(0, 500);
  const lastText =
    typeof input.lastAssistantText === "string" && input.lastAssistantText.trim() !== ""
      ? input.lastAssistantText.trim().slice(0, 2_000)
      : null;
  const pendingTasks = Array.isArray(input.pendingBackgroundTasks) ? input.pendingBackgroundTasks : [];
  const hasPending = input.pendingWork === true || pendingTasks.length > 0;
  const summary = describePendingTasks(pendingTasks);
  const subreason =
    typeof input.subreason === "string" && input.subreason.trim() !== ""
      ? input.subreason.trim()
      : classifyNoDeliverySubreason({
          error: errorText,
          lastAssistantText: lastText,
          lastTool: input.lastTool ?? null,
          sessionExit: input.sessionExit ?? null,
        });
  const turnEndLine = formatTurnEndDiagnostic({
    reason: FAILURE_REASON.AGENT_NO_DELIVERY,
    subreason,
    lastTool: input.lastTool ?? null,
    sessionExit: input.sessionExit ?? null,
    durationMs: input.durationMs ?? null,
    delivered: input.delivered === true,
  });
  const resumeLine =
    input.resumeAttempted === true
      ? "The loop attempted one contextual resume in the same session, and the turn still ended without delivering or asking."
      : "The loop stopped dispatching this card: its turn failed with an `agent_no_delivery` failure, which is not retried automatically.";
  return [
    resumeLine,
    "",
    turnEndLine,
    "",
    errorText,
    "",
    `Pending background tasks: ${hasPending ? `yes (${pendingTasks.length || 1}${summary ? `: ${summary}` : ""})` : "none"}`,
    "",
    "Last assistant message:",
    lastText ?? "(none captured)",
    "",
    "Inspect the turn_end diagnostic, last assistant message and background-task status, then move this card back to `todo` (or `in_progress`) to release or resume.",
  ].join("\n");
}

/**
 * Prepend `binDir` to an environment's PATH variable without creating duplicate
 * `PATH`/`Path` keys on Windows.
 *
 * @param {NodeJS.ProcessEnv} baseEnv
 * @param {string} binDir
 * @param {{platform?: string, delimiter?: string}} [options]
 * @returns {NodeJS.ProcessEnv}
 */
export function prependPathEnv(baseEnv, binDir, options = {}) {
  const platform = options.platform ?? process.platform;
  const sep = options.delimiter ?? (platform === "win32" ? ";" : delimiter);
  const next = { ...(baseEnv ?? {}) };
  let key = "PATH";
  let existing = "";
  if (platform === "win32") {
    const matches = Object.keys(next).filter((k) => k.toUpperCase() === "PATH");
    if (matches.length > 0) {
      key = matches[0];
      existing = String(next[key] ?? "");
      for (const extra of matches.slice(1)) delete next[extra];
    }
  } else {
    existing = String(next.PATH ?? "");
  }
  next[key] = [binDir, existing].filter((part) => part !== "").join(sep);
  return next;
}

/**
 * Whether `dir` is an existing absolute directory for `platform`.
 *
 * @param {unknown} dir
 * @param {{platform?: string, exists?: (path: string) => boolean}} [options]
 * @returns {boolean}
 */
export function isUsableTargetDir(dir, options = {}) {
  const text = String(dir ?? "");
  const platform = options.platform ?? process.platform;
  const exists = typeof options.exists === "function" ? options.exists : existsSync;
  return text !== "" && isAbsoluteForPlatform(text, platform) && exists(text);
}

// The pool's timing and lock vocabulary is shared with the installer and the
// status probe; re-exported because this module was its first home.
export {
  DEAD_ROW_SCAN_MS,
  POOL_HEARTBEAT_MS,
  POOL_REATTACH_MAX_MS,
  POOL_STALE_MS,
  POOL_START_BUDGET_MS,
  POOL_VERDICTS,
  SESSION_DEFAULTS,
  SESSION_LOCK_FILE,
  STATE_FILES,
  poolVerdict,
} from "../foundation/loop-state.mjs";
import { resolveLoopState } from "../foundation/state-dir.mjs";
import {
  CONTROL_MODE,
  CPU_SAMPLE_WINDOW_MS,
  DEAD_ROW_SCAN_MS,
  DEFAULT_CPU_PAUSE_PCT,
  DEFAULT_DISK_PAUSE_FREE_GB,
  DEFAULT_DISK_RESUME_FREE_GB,
  DEFAULT_MODEL_SYNC_MS,
  DELIVERY_OUTCOME,
  DISPATCH_REJECT_REASON,
  ENOSPC_PROBE_BACKOFF_MS,
  LEDGER_STATUS,
  OPENER_TIMEOUT_MS,
  ORPHAN_SCAN_MS,
  POOL_HEARTBEAT_MS,
  POOL_REATTACH_MAX_MS,
  POOL_STALE_MS,
  POOL_VERDICT,
  QUEUE_KIND,
  QUEUE_STATUS,
  SESSION_DEFAULTS,
  SESSION_LOCK_FILE,
  SETTLEMENT_RETRY_BACKOFF_MS,
  STATE_FILES,
  STALE_CLAIM_FALLBACK_MS,
  STOP_DRAIN_MS,
  SUPERVISOR_VERDICT,
  poolVerdict,
} from "../foundation/loop-state.mjs";
import { readOnlyDeniedToolsTable } from "../foundation/actor-kinds.mjs";

/** Actor kinds whose adapter can enforce a read-only lane's deny list. */
const READ_ONLY_DENY_KINDS = new Set(Object.keys(readOnlyDeniedToolsTable()));

/**
 * How long a reaped orphan gets between SIGTERM and SIGKILL. A child that will
 * not stop within the grace is killed; the restart must not wait on it longer.
 */
export const REAP_GRACE_MS = 5_000;

/** Startup/shutdown budget for reconciling board session rows. */
export const RECONCILE_BOARD_BUDGET_MS = 10_000;

export { DIRECTOR_MAX_ATTEMPTS } from "./question-lane.mjs";
export { INTERRUPT_SETTLE_MS } from "./session-drains.mjs";

/**
 * How often the loop pulses a claimed card while its turn is in flight. Below
 * the board's 10-minute fresh window (and the 30-minute stale window), so a long
 * turn is never mistaken for a stale claim. `opts.cardHeartbeatMs` is a test
 * seam, never a configuration key.
 */
export const CARD_HEARTBEAT_MS = 5 * 60_000;

/**
 * The session an event belongs to.
 *
 * Two lanes share a cwd, so a session id is the only unambiguous routing key.
 * `cwd` is a fallback for an event that carries no id, and only when exactly one
 * open session runs there — otherwise the event is dropped rather than guessed
 * onto the wrong lane.
 *
 * @param {Iterable<object>} entries open pool sessions (`{cwd, handle}`)
 * @param {{sessionId?: string, cwd?: string}} event
 * @returns {object|null}
 */
export function matchEventSession(entries, event) {
  const list = [...entries];
  if (event?.sessionId !== undefined) {
    return list.find((entry) => entry.handle?.sessionId === event.sessionId) ?? null;
  }
  if (event?.cwd !== undefined) {
    const matches = list.filter((entry) => entry.cwd === event.cwd);
    if (matches.length === 1) return matches[0];
  }
  return null;
}


function nowIso(now = Date.now) {
  return new Date(now()).toISOString();
}

function isProcessAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err?.code === "EPERM";
  }
}

/**
 * Whether a path an adapter was handed at open is still a readable file. An
 * inline host loaded the role skill from exactly this path, so a missing or
 * unreadable one means the conversation does not hold it.
 *
 * @param {unknown} path
 * @returns {boolean}
 */
function isReadableFile(path) {
  if (typeof path !== "string" || path === "") return false;
  try {
    accessSync(path, constants.R_OK);
    return true;
  } catch {
    return false;
  }
}

/** @param {string} stateDir */
function sessionsFile(stateDir) {
  return join(stateDir, "sessions.state.json");
}

/** @param {string} stateDir */
function lockFile(stateDir) {
  return join(stateDir, SESSION_LOCK_FILE);
}

/** @param {string} stateDir */
function readSessionsState(stateDir) {
  const empty = { version: 3, projects: {} };
  const read = readJsonFile(sessionsFile(stateDir), empty);
  if (read.error !== null) return { value: { ...empty }, error: read.error };
  const value = read.value && typeof read.value === "object" ? read.value : {};
  return {
    // v1/v2 files are read for their `projects` map; the version is
    // informational, not a gate. v3 adds `worker:` records to `projects`. An old
    // `control` record is ignored: no control session exists any more.
    value: {
      version: 3,
      projects: value.projects && typeof value.projects === "object" ? value.projects : {},
    },
    error: null,
  };
}

/**
 * Is a resident pool running? The answer lives in `sessions.state.json`, so a
 * pass in another process (the supervisor's `passes.mjs poll`) asks the
 * same question the pool answers — no IPC, no network.
 *
 * Liveness is the shared pool verdict: a live pid whose start token still matches
 * is live, and the phase and heartbeat decide which kind of live it is
 * (`starting`, `unresponsive`, `wedged`); only a dead pid or a mismatched start
 * token is `gone`. A stale heartbeat makes a live pool `unresponsive`; it never
 * turns a live pid into an absent one.
 *
 * @param {{
 *   opts?: object,
 *   isAlive?: (pid: number) => boolean,
 *   now?: () => number,
 * }} [input]
 * @returns {{
 *   live: boolean,
 *   verdict: string|null,
 *   reason: string|null,
 *   file: string,
 *   poolPid: number|null,
 *   projects: Record<string, object>,
 *   workers: Record<string, object>,
 *   capabilities: string[],
 *   phase: string|null,
 *   heartbeatAgeMs?: number,
 *   startAgeMs?: number,
 * }}
 */
export function poolStatus(input = {}) {
  const opts = input.opts ?? {};
  const isAlive = input.isAlive ?? isProcessAlive;
  const now = input.now ?? Date.now;
  const resolvedState =
    typeof opts.state === "string" && opts.state !== ""
      ? opts.state
      : join(resolveLoopState({ home: opts.home, actorKind: opts.actorKind, env: process.env }).dir, STATE_FILES.supervisor);
  const stateDir = dirname(String(resolvedState));
  const file = opts.sessionState ?? sessionsFile(stateDir);
  const empty = {
    live: false,
    verdict: null,
    reason: null,
    file,
    poolPid: null,
    managedPids: [],
    projects: {},
    workers: {},
    capabilities: [],
  };

  // `--resident=no` is a deployment decision, not a liveness read.
  if (String(opts.resident ?? "auto").trim().toLowerCase() === "no") {
    return { ...empty, reason: "--resident=no" };
  }
  const read = readJsonFile(file, null);
  if (read.error !== null) return { ...empty, reason: read.error };
  const value = read.value;
  if (value === null || typeof value !== "object") return { ...empty, reason: "no session state" };
  const projects = value.projects && typeof value.projects === "object" ? value.projects : {};
  const workers = {};
  for (const [key, record] of Object.entries(projects)) {
    if (isWorkerKey(key)) workers[key] = record;
  }
  const capabilities = Array.isArray(value.capabilities)
    ? value.capabilities.filter((entry) => typeof entry === "string")
    : [];
  const managedPids = Array.isArray(value.managedPids)
    ? value.managedPids
        .map((entry) => Number(entry))
        .filter((pid) => Number.isInteger(pid) && pid > 1)
    : [];
  const rawPid = Number(value.poolPid);
  const poolPid = Number.isInteger(rawPid) && rawPid > 0 ? rawPid : null;
  // One verdict, shared with `taskctl loop` and the installer's pool report: the
  // pid and its start token decide "gone"; the phase and the timestamps decide
  // which kind of live this is. A stale heartbeat never turns a live pid into
  // an absent pool.
  const verdict = poolVerdict({
    poolPid,
    poolPidStart: value.poolPidStart ?? null,
    phase: value.phase,
    startStartedAt: value.startStartedAt ?? null,
    heartbeatAt: value.heartbeatAt ?? null,
    now,
    isAlive,
  });
  return {
    ...empty,
    live: verdict.live,
    verdict: verdict.verdict,
    reason: verdict.reason,
    poolPid: verdict.verdict === POOL_VERDICT.GONE ? null : poolPid,
    managedPids: verdict.verdict === POOL_VERDICT.GONE ? [] : managedPids,
    projects,
    workers,
    capabilities,
    phase: verdict.phase,
    heartbeatAgeMs: verdict.heartbeatAgeMs,
    startAgeMs: verdict.startAgeMs,
    ...(value.enospcCircuit && typeof value.enospcCircuit === "object"
      ? { enospcCircuit: value.enospcCircuit }
      : {}),
    ...(Number.isInteger(value.pendingSettlements)
      ? { pendingSettlements: value.pendingSettlements }
      : {}),
    ...(value.runtimeWatch && typeof value.runtimeWatch === "object"
      ? { runtimeWatch: value.runtimeWatch }
      : {}),
  };
}

/**
 * Create the pool. The returned object is usable in-process, which is how the
 * tests drive it; `runSession` below is the long-running entry.
 *
 * @param {{
 *   opts: object,
 *   log?: (line: string) => void,
 *   kindPool?: object,
 *   kindPools?: Map<string, object>,
 *   now?: () => number,
 *   isAlive?: (pid: number) => boolean,
 * }} input
 */
export function createSessionPool(input = {}) {
  const opts = input.opts ?? {};
  const log = input.log ?? (() => {});
  const now = input.now ?? Date.now;
  const isAlive = input.isAlive ?? isProcessAlive;
  // A retry must re-read the board: a worker can deliver (or a human can move
  // the card) while the turn that was about to be retried is still unwinding.
  const revalidateCard = typeof input.revalidateCard === "function" ? input.revalidateCard : null;
  const readCardLivenessFn =
    typeof input.readCardLiveness === "function" ? input.readCardLiveness : null;
  // A successful worker turn has to prove it moved the card. `issue wait` is
  // the one legitimate reason a worker leaves it `in_progress`, so the card's
  // open question is read before a still-`in_progress` turn is called a miss.
  // Null in tests that do not inject a board.
  const readOpenQuestion =
    typeof input.readOpenQuestion === "function" ? input.readOpenQuestion : null;
  // A director turn's exit code is not evidence: the card must be re-read to
  // prove it was released. Null in tests that do not inject a board.
  const questionOutcome =
    typeof input.readQuestionOutcome === "function" ? input.readQuestionOutcome : null;
  // A route row has the same "prove it" rule: the card must be assigned (or
  // have left `todo`), not merely have had a turn.
  const routeOutcome = typeof input.routeOutcome === "function" ? input.routeOutcome : null;
  // A triage row's producer is already `done`; its decision is the marker, and
  // a producer that moved on makes the row stale rather than unsettled.
  const triageOutcome = typeof input.triageOutcome === "function" ? input.triageOutcome : null;
  // An intake row is settled by the request's own status, never by the turn's
  // exit code: the decision lane may have created the cards and stopped early.
  const intakeOutcome =
    typeof input.intakeOutcome === "function" ? input.intakeOutcome : null;
  // ADR 0027 — a replan/checkpoint row is a decision row with its own proof:
  // the round marker and the increment (or the checkpoint decision), never "the
  // card is not in_progress". A director turn that writes nothing stays
  // unsettled and is retried once; the second failure parks the evolution.
  const replanOutcome =
    typeof input.replanOutcome === "function" ? input.replanOutcome : null;
  const checkpointOutcome =
    typeof input.checkpointOutcome === "function" ? input.checkpointOutcome : null;
  const stateDir = dirname(String(opts.state));
  const reapGraceMs = Number.isFinite(input.reapGraceMs) && input.reapGraceMs >= 0
    ? Number(input.reapGraceMs)
    : REAP_GRACE_MS;
  const orphanScanMs = Number.isFinite(input.orphanScanMs) && input.orphanScanMs >= 0
    ? Number(input.orphanScanMs)
    : ORPHAN_SCAN_MS;
  const orphanGraceMs = Number.isFinite(input.orphanGraceMs) && input.orphanGraceMs >= 0
    ? Number(input.orphanGraceMs)
    : Math.min(reapGraceMs, 2_000);
  const orphanKillGraceMs = Number.isFinite(input.orphanKillGraceMs) && input.orphanKillGraceMs >= 0
    ? Number(input.orphanKillGraceMs)
    : 2_000;
  const inspector = input.processInspector ?? {};
  const inspectChildren =
    typeof inspector.listChildProcesses === "function"
      ? inspector.listChildProcesses
      : listChildProcesses;
  const inspectProcessInfo =
    typeof inspector.readProcessInfo === "function"
      ? inspector.readProcessInfo
      : readProcessInfo;
  const getStartToken =
    typeof inspector.startToken === "function"
      ? inspector.startToken
      : (pid) => processStartToken(pid, { noCache: true });
  const sendKill =
    typeof inspector.kill === "function"
      ? inspector.kill
      : (pid, signal) => process.kill(pid, signal);
  const hasFakeProcessInspector =
    typeof inspector.listChildProcesses === "function" ||
    typeof inspector.kill === "function" ||
    typeof input.isAlive === "function";
  const inspectEnvTokenProcesses =
    typeof inspector.findProcessesByEnvTokens === "function"
      ? inspector.findProcessesByEnvTokens
      : hasFakeProcessInspector
        ? () => []
        : findProcessesByEnvTokens;
  const reapPidsOptions = (termGraceMs, killGraceMs) => ({
    termGraceMs,
    killGraceMs,
    ...(typeof input.isAlive === "function" ? { isAlive } : {}),
    ...(typeof inspector.kill === "function" ? { kill: sendKill } : {}),
    ...(typeof inspector.isGroupAlive === "function"
      ? { isGroupAlive: inspector.isGroupAlive }
      : {}),
    ...(typeof inspector.startToken === "function" ? { startToken: getStartToken } : {}),
    ...(typeof inspector.listProcessTable === "function"
      ? { listProcessTable: inspector.listProcessTable }
      : {}),
  });
  let lastOrphanScanAt = null;
  let scanningOrphans = false;
  let reapingOrphanSessions = false;
  const orphanStats = {
    lastScanAt: null,
    reapedTotal: 0,
    killedTotal: 0,
    activeOrphans: 0,
    sessionsSettled: 0,
    sessionsRecovered: 0,
    sessionsEscalated: 0,
  };
  // `internal` is the installed supervisor; `external` marks a pool started by a
  // live session (`taskctl loop --take-over`). It is an observational marker only:
  // it changes neither the pool's lifetime nor what the pool dispatches, and
  // there is no control turn in either mode — the supervisor's tick runs the
  // passes, the pool dispatches.
  const controlMode =
    opts.control === CONTROL_MODE.EXTERNAL ? CONTROL_MODE.EXTERNAL : CONTROL_MODE.INTERNAL;
  // TP-0819 — live config getters read from the shared `opts` view so hot
  // reloads take effect immediately without restarting the resident pool.
  const getMaxConcurrency = () => Number(opts.maxConcurrency ?? SESSION_DEFAULTS.maxConcurrency);
  const getProjectConcurrency = () => Number(opts.projectConcurrency ?? SESSION_DEFAULTS.projectConcurrency);
  const getPoolMax = () => Number(opts.sessionPoolMax ?? SESSION_DEFAULTS.poolMax);
  const getProjectIdleMs = () => Number(opts.projectIdleMs ?? SESSION_DEFAULTS.projectIdleMs);
  const getSessionMaxAgeMs = () => Number(opts.sessionMaxAgeMs ?? SESSION_DEFAULTS.sessionMaxAgeMs);
  const getTurnIdleMs = () => Number(opts.turnIdleMs ?? SESSION_DEFAULTS.turnIdleMs);
  const getTurnToolMs = () => Number(opts.turnToolMs ?? SESSION_DEFAULTS.turnToolMs);
  const getOrphanIdleReapMs = () => Number(opts.orphanIdleReapMs ?? SESSION_DEFAULTS.orphanIdleReapMs);
  const getMaxOrphanRecoveries = () =>
    Number(opts.maxOrphanRecoveries ?? SESSION_DEFAULTS.maxOrphanRecoveries);
  const getNoDeliveryResume = () =>
    resolveNoDeliveryResume({
      flag: opts.noDeliveryResume,
      fallback: SESSION_DEFAULTS.noDeliveryResume,
    });
  const getCpuPausePct = () => Number(opts.cpuPausePct ?? DEFAULT_CPU_PAUSE_PCT);
  const getDiskPauseFreeGb = () => Number(opts.diskPauseFreeGb ?? DEFAULT_DISK_PAUSE_FREE_GB);
  const getDiskResumeFreeGb = () => Number(opts.diskResumeFreeGb ?? DEFAULT_DISK_RESUME_FREE_GB);
  const readDiskFree =
    typeof input.readDiskFreeGb === "function"
      ? () => input.readDiskFreeGb(stateDir)
      : typeof opts.readDiskFreeGb === "function"
        ? () => opts.readDiskFreeGb(stateDir)
        : input.diskFreeGb !== undefined
          ? () => input.diskFreeGb
          : opts.diskFreeGb !== undefined
            ? () => opts.diskFreeGb
            : () => readDiskFreeGb(stateDir);
  const storeFs = input.fs ?? opts.fs ?? undefined;
  const storeOpts = storeFs ? { fs: storeFs } : {};
  const settlementRetryBackoffMs =
    Array.isArray(input.settlementRetryBackoffMs) && input.settlementRetryBackoffMs.length > 0
      ? input.settlementRetryBackoffMs
      : SETTLEMENT_RETRY_BACKOFF_MS;
  const enospcProbeBackoffMs =
    Array.isArray(input.enospcProbeBackoffMs) && input.enospcProbeBackoffMs.length > 0
      ? input.enospcProbeBackoffMs
      : Number.isFinite(input.enospcProbeMs) && input.enospcProbeMs > 0
        ? [Number(input.enospcProbeMs)]
        : ENOSPC_PROBE_BACKOFF_MS;
  const backoffFor = (attempt, ladder) =>
    ladder[Math.min(Math.max(0, attempt - 1), ladder.length - 1)];
  const skillModeFor = typeof input.skillModeFor === "function" ? input.skillModeFor : skillLoadMode;
  // TP-0278 — the whole-host CPU gate. One reading per planning pass; the
  // threshold is a percentage of the machine, and an unreadable reading opens
  // the gate. `input.cpuSampler` wins, then `opts.cpuSampler` (the tests'
  // seam), and a real 5 s sampler is the production default.
  const cpuSampler =
    typeof input.cpuSampler?.sample === "function"
      ? input.cpuSampler
      : typeof opts.cpuSampler?.sample === "function"
        ? opts.cpuSampler
        : createCpuSampler({ windowMs: CPU_SAMPLE_WINDOW_MS });
  // Set while the gate holds; the resume line reports how long it held.
  let cpuPausedSince = null;
  let diskPausedSince = null;
  let lastDiskGate = {
    paused: false,
    freeGb: null,
    pauseFreeGb: getDiskPauseFreeGb(),
    resumeFreeGb: getDiskResumeFreeGb(),
  };
  let stateDirty = false;
  let ledgerDirty = false;
  let lastStateWriteEnospc = false;
  let lastLedgerWriteEnospc = false;
  // TP-0828 — ENOSPC circuit breaker: trips on disk-full write failures to stop
  // 1 s write/log storms and probes disk recovery at low frequency before
  // prioritizing `pendingSettlements` replay.
  const enospcCircuit = {
    open: false,
    openedAt: null,
    nextProbeAt: null,
    probeFailures: 0,
    trips: 0,
    lastError: null,
    lastCode: null,
  };
  let probingEnospc = false;

  // One session's kind environment: the kind's own `bin/` leads PATH so its
  // `taskctl` shim (which bakes `--actor-kind`) is the one a tool call finds, and
  // TASKCTL_ACTOR_KIND is pinned so a supervisor's own env cannot leak into a
  // role running on another platform.
  const kindHome = typeof opts.home === "string" ? opts.home : homedir();
  const kindEnvironment = (kind) => {
    const bin = join(kindHome, agentPaths(kindHome, kind).agentDir, "bin");
    return { ...prependPathEnv(process.env, bin), TASKCTL_ACTOR_KIND: kind };
  };

  const sessions = new Map();
  // The board-visible session row (one stable row per card and segment). The
  // writes are best-effort: a board that is down must never fail a turn.
  // One stable loop identity in the state directory. A relocated checkout keeps
  // its board rows; a pre-id directory falls back to the path identity.
  const loopIdFile = join(stateDir, STATE_FILES.loopId);
  if (!existsSync(loopIdFile)) {
    try {
      mkdirSync(stateDir, { recursive: true, mode: 0o700 });
      writeFileSync(loopIdFile, `${randomUUID()}\n`, { encoding: "utf8", mode: 0o600 });
    } catch {
      // The path identity remains the fallback; a failed write is not fatal.
    }
  }
  const boardSession = createBoardSession({ opts, log, isAlive });
  const stateRead = readSessionsState(stateDir);
  const state = stateRead.value;
  if (stateRead.error !== null) log(`session: ${stateRead.error} — starting from empty state`);
  let ledger = readLedger(stateDir).value;
  const kindPools = new Map();
  const kindGenerations = new Map();
  let poolAbortController = new AbortController();
  const activeCardHeartbeats = new Set();
  const managedPidTokens = new Map();
  const RETIRED_TOKEN_PERSIST_TTL_MS = 60 * 60_000;
  const RETIRED_TOKEN_PERSIST_MAX = 64;
  const recordPersistedRetiredToken = (entry, pid = null) => {
    const token =
      typeof entry?.handle?.sessionToken === "string" && entry.handle.sessionToken !== ""
        ? entry.handle.sessionToken
        : null;
    if (token === null) return;
    const nowMs = now();
    const list = Array.isArray(state.retiredTokens) ? state.retiredTokens : [];
    const filtered = list.filter((item) => {
      if (!item || typeof item !== "object" || typeof item.token !== "string" || item.token === "") return false;
      if (item.token === token) return false;
      const at = Date.parse(String(item.retiredAt ?? ""));
      return !Number.isFinite(at) || nowMs - at <= RETIRED_TOKEN_PERSIST_TTL_MS;
    });
    filtered.push({
      token,
      key: typeof entry.key === "string" ? entry.key : null,
      card: typeof entry.worker?.card === "string" ? entry.worker.card : null,
      actorKind: entry.actorKind ?? opts.actorKind ?? "claude",
      pid: Number.isInteger(pid) && pid > 1 ? pid : null,
      cwd: typeof entry.cwd === "string" ? entry.cwd : null,
      retiredAt: new Date(nowMs).toISOString(),
    });
    state.retiredTokens = filtered.slice(-RETIRED_TOKEN_PERSIST_MAX);
  };
  const prunePersistedRetiredTokens = (drainedTokens = []) => {
    const drainedSet = new Set(drainedTokens);
    const nowMs = now();
    const activeSet = new Set();
    for (const entry of sessions.values()) {
      const tok = entry?.handle?.sessionToken;
      if (typeof tok === "string" && tok !== "") activeSet.add(tok);
    }
    const list = Array.isArray(state.retiredTokens) ? state.retiredTokens : [];
    const next = list.filter((item) => {
      if (!item || typeof item !== "object" || typeof item.token !== "string" || item.token === "") return false;
      if (activeSet.has(item.token) || drainedSet.has(item.token)) return false;
      const at = Date.parse(String(item.retiredAt ?? ""));
      return !Number.isFinite(at) || nowMs - at <= RETIRED_TOKEN_PERSIST_TTL_MS;
    });
    state.retiredTokens = next.slice(-RETIRED_TOKEN_PERSIST_MAX);
  };
  let runtimeWatchSnapshot = null;
  let lastRecycle = null;
  const injectedKindPool = input.kindPool ?? null;
  const injectedKindPools = input.kindPools instanceof Map ? input.kindPools : new Map();
  const kindPoolFactory =
    typeof input.createKindPool === "function" ? input.createKindPool : createKindPool;
  let started = false;
  // The liveness verdict's inputs. `phase` is the pool's own lifecycle; the
  // heartbeat is its proof that the event loop still turns. `startStartedAt`,
  // `poolPidStart` and `previousPoolPid` are published before `start()` so the
  // startup window is visible to every reader. A card turn has no wall-clock
  // bound, so a turn in flight is not a liveness fact and is not published.
  let phase = POOL_VERDICT.STARTING;
  let startStartedAt = null;
  let lastTickOkAt = null;
  let poolPidStart = null;
  let previousPoolPid = null;
  // The previous incarnation's own start token, beside its pid: a pid alone is
  // not identity, because the OS reuses pids.
  let previousPoolPidStart = null;
  let warnedReviewerDeny = false;
  // TP-0125 — the interrupt tokens of the rows this pool has declared dead.
  // `<row.id>\u0000<row.enqueuedAt>` because a row id is reused when a card is
  // re-enqueued; the timestamp makes the token name *this* handoff. The set is
  // the synchronous "do not send / do not settle normally" guard that must be
  // true before `interrupt()` is called.
  const interruptedTokens = new Set();
  const interruptToken = (row) => `${String(row?.id ?? "")}\u0000${String(row?.enqueuedAt ?? "")}`;
  const markRowInterrupted = (row) => {
    if (row !== null && row !== undefined) interruptedTokens.add(interruptToken(row));
  };
  const isRowInterrupted = (row) =>
    row !== null && row !== undefined && interruptedTokens.has(interruptToken(row));
  const clearRowInterrupted = (row) => {
    if (row !== null && row !== undefined) interruptedTokens.delete(interruptToken(row));
  };

  // TP-0275 — planning is decoupled from turns. Every claimed row records a
  // dispatch entry before any await, so a second pass, the idle eviction and the
  // generation close can all see that the card already owns a live turn. The
  // map is process memory only — a restart loses it and reattach/stale recovery
  // take over, as before.
  let dispatchSeq = 0;
  const inFlightJobs = new Map();
  const inFlightCards = new Set();
  const inFlightKeys = new Set();
  let settlementChain = Promise.resolve();
  const activeSettlements = new Set();
  // TP-0828 — in-memory retry queue for card settlements whose durable queue
  // write failed (ENOSPC or transient I/O / lock failure). Replayed with
  // backoff (and prioritized immediately on ENOSPC recovery) until settled.
  const pendingSettlements = new Map();
  let drainingPendingSettlements = false;

  const pendingSettlementRowIds = () =>
    [...pendingSettlements.values()].map((entry) => String(entry.rowId));
  const pendingSettlementKeys = () =>
    [...pendingSettlements.values()].map((entry) => String(entry.key));
  const pendingSettlementCards = () =>
    new Set([...pendingSettlements.values()].map((entry) => String(entry.card)));

  function openEnospcCircuit({ reason, code = "ENOSPC", source = "write" }) {
    enospcCircuit.lastError = String(reason ?? "ENOSPC");
    enospcCircuit.lastCode = typeof code === "string" && code !== "" ? code : "ENOSPC";
    stateDirty = true;
    if (enospcCircuit.open) return;
    enospcCircuit.open = true;
    enospcCircuit.openedAt = now();
    enospcCircuit.probeFailures = 0;
    enospcCircuit.trips += 1;
    const probeMs = backoffFor(1, enospcProbeBackoffMs);
    enospcCircuit.nextProbeAt = now() + probeMs;
    if (diskPausedSince === null) diskPausedSince = now();
    lastDiskGate = {
      ...lastDiskGate,
      paused: true,
    };
    log(
      `session: ENOSPC circuit breaker opened (${source}: ${enospcCircuit.lastError}) — ` +
        `throttling disk writes; next recovery probe in ${probeMs}ms`,
      {
        level: "error",
        event: "enospc_circuit_opened",
        source,
        reason: enospcCircuit.lastError,
        code: enospcCircuit.lastCode,
        probeMs,
        pendingSettlements: pendingSettlements.size,
      },
    );
  }

  function advanceEnospcProbe(reason, freeGb) {
    enospcCircuit.probeFailures += 1;
    const probeMs = backoffFor(enospcCircuit.probeFailures + 1, enospcProbeBackoffMs);
    enospcCircuit.nextProbeAt = now() + probeMs;
    log(
      `session: ENOSPC recovery probe still blocked (${reason}, free ${
        freeGb === null ? UNKNOWN_VALUE : `${freeGb}GB`
      }) — next probe in ${probeMs}ms`,
      {
        level: "debug",
        event: "enospc_probe_deferred",
        reason,
        freeGb,
        probeMs,
        pendingSettlements: pendingSettlements.size,
      },
    );
  }

  /** A token is process-local and unique; a queue row id is not (requeue). */
  const registerDispatch = ({ rowId, key, card }) => {
    const token = `dispatch-${(dispatchSeq += 1)}`;
    const cardRef = String(card ?? "");
    inFlightJobs.set(token, { rowId, key, card: cardRef, send: null });
    inFlightCards.add(cardRef);
    inFlightKeys.add(key);
    return token;
  };

  const releaseDispatchToken = (token) => {
    const entry = inFlightJobs.get(token);
    if (entry === undefined) return;
    inFlightJobs.delete(token);
    const live = [...inFlightJobs.values()];
    if (!live.some((job) => job.card === entry.card)) inFlightCards.delete(entry.card);
    if (!live.some((job) => job.key === entry.key)) inFlightKeys.delete(entry.key);
  };

  const releaseDispatch = (job) => {
    for (const token of job.tokens ?? []) releaseDispatchToken(token);
    if (enospcCircuit.open) {
      stateDirty = true;
      return;
    }
    persistState();
  };

  /**
   * Release any in-flight dispatch tokens owned by `rowId`. Idempotent: when
   * an orphan reaper takes settlement ownership of a live in-memory turn,
   * releasing here unblocks immediate resume while the late `finally` block's
   * `releaseDispatch(job)` remains a safe no-op.
   */
  const releaseInFlightRow = (rowId) => {
    const target = String(rowId ?? "");
    if (target === "") return;
    for (const [token, info] of [...inFlightJobs.entries()]) {
      if (String(info?.rowId ?? "") === target) {
        releaseDispatchToken(token);
      }
    }
  };

  const cardInFlight = (card) => inFlightCards.has(String(card ?? ""));

  /**
   * Immediately persist a `leaked: true` tombstone for a shared JSON-RPC server
   * whose close failed (during `invalidate()`, idle eviction, or `stop()`), so
   * `scanOrphans()`, `doctor`, and crash-restart reaping never lose track of it
   * (TP-0847).
   */
  function recordLeakedServerTombstone({
    actorKind = null,
    kind = null,
    pid = null,
    pidStart = null,
    error = null,
    persist = true,
  } = {}) {
    const resolvedPid = Number(pid);
    if (!Number.isInteger(resolvedPid) || resolvedPid <= 1 || resolvedPid === process.pid) {
      return null;
    }
    const resolvedKind =
      typeof actorKind === "string" && actorKind !== ""
        ? actorKind
        : typeof kind === "string" && kind !== ""
          ? kind
          : (opts.actorKind ?? "codex");
    const cachedMeta = managedPidTokens.get(resolvedPid);
    const resolvedPidStart =
      typeof pidStart === "string" && pidStart !== ""
        ? pidStart
        : (cachedMeta?.pidStart ?? getStartToken(resolvedPid));
    if (!pidMatches(resolvedPid, resolvedPidStart, { isAlive, startToken: getStartToken })) {
      return null;
    }
    const leakKey = `leaked:server:${resolvedKind}:${resolvedPid}`;
    const message =
      typeof error === "string" && error !== ""
        ? error
        : `${resolvedKind} server child process still alive after close`;
    state.projects[leakKey] = {
      actorKind: resolvedKind,
      cwd: process.cwd(),
      pid: resolvedPid,
      pidStart: resolvedPidStart,
      leaked: true,
      dropped: true,
      leakedAt: state.projects?.[leakKey]?.leakedAt ?? nowIso(now),
      closeMethod: "leaked",
      lastCloseError: message,
      closedAt: nowIso(now),
    };
    log(`session: persisted leaked shared server tombstone pid=${resolvedPid} for ${leakKey}`, {
      level: "error",
      event: "session_close_leaked",
      key: leakKey,
      actorKind: resolvedKind,
      pid: resolvedPid,
      pidStart: resolvedPidStart,
    });
    if (persist) persistState();
    return leakKey;
  }

  /**
   * The pool for one actor kind. One process holds several: a role runs on the
   * kind that carries its skill. An injected pool (tests) serves every kind
   * unless the test injects one pool per kind.
   *
   * @param {string|null|undefined} actorKind
   */
  const getKindPool = (actorKind) => {
    if (injectedKindPool !== null) {
      // An injected kind pool is the same seam the real one is: it publishes
      // its runtime events to this pool's handler, so a test can drive an
      // `init` (and the telemetry it carries) through the real path.
      injectedKindPool.onEvent = handleEvent;
      if ("onServerLeaked" in injectedKindPool) {
        injectedKindPool.onServerLeaked = (info) => recordLeakedServerTombstone(info);
      }
      return injectedKindPool;
    }
    const kind = typeof actorKind === "string" && actorKind !== "" ? actorKind : (opts.actorKind ?? "claude");
    if (injectedKindPools.has(kind)) {
      const injected = injectedKindPools.get(kind);
      if (injected && typeof injected === "object" && "onServerLeaked" in injected) {
        injected.onServerLeaked = (info) => recordLeakedServerTombstone({ actorKind: kind, ...info });
      }
      return injected;
    }
    if (!kindPools.has(kind)) {
      kindPools.set(kind, kindPoolFactory({
        actorKind: kind,
        opts,
        log,
        onEvent: handleEvent,
        onServerLeaked: (info) => recordLeakedServerTombstone({ actorKind: kind, ...info }),
        env: kindEnvironment(kind),
      }));
    }
    return kindPools.get(kind);
  };

  /**
   * The start token for a session's pid, or null when there is no pid (or the
   * platform cannot report one — pid-only liveness is then the rule). Cached on
   * the entry: a heartbeat every 15 s must not spawn `ps` for every session.
   *
   * @param {object} entry
   * @param {unknown} pid
   * @returns {string|null}
   */
  function startTokenFor(entry, pid) {
    if (!Number.isInteger(pid) || pid <= 1) return null;
    if (entry.pidStartPid === pid) return entry.pidStart ?? null;
    entry.pidStartPid = pid;
    entry.pidStart = getStartToken(pid);
    return entry.pidStart;
  }

  /**
   * Preserve an uncleaned `leaked: true` record under a dedicated `leaked:` key
   * before its original key is overwritten or deleted, so its `pid`/`pidStart`
   * are never lost while the leaked child is still alive.
   */
  function preserveLeakedRecord(projectsMap, key, replacementPid = null) {
    if (!projectsMap || typeof projectsMap !== "object") return;
    const existing = projectsMap[key];
    if (existing?.leaked !== true) return;
    const oldPid = Number(existing?.pid);
    if (!Number.isInteger(oldPid) || oldPid <= 1 || oldPid === process.pid) return;
    if (replacementPid !== null && oldPid === replacementPid) return;
    const preservedKey = key.startsWith("leaked:") ? key : `leaked:${key}:${oldPid}`;
    if (preservedKey !== key && projectsMap[preservedKey] === undefined) {
      projectsMap[preservedKey] = {
        ...existing,
        originalKey: existing.originalKey ?? key,
        sessionId: null,
        dropped: true,
        leaked: true,
      };
    }
  }

  /** Clear a reaped/exited leaked marker from `state.projects`. */
  function clearReapedRecord(key) {
    const existing = state.projects?.[key];
    if (existing === undefined) return false;
    if (key.startsWith("leaked:") || existing?.dropped === true) {
      delete state.projects[key];
      return true;
    }
    state.projects[key] = {
      ...existing,
      pid: null,
      pidStart: null,
      leaked: false,
      reapedAt: nowIso(now),
    };
    return true;
  }

  /** Whether a kindPool spawns one dedicated child process per session (e.g. `claude`, `pi`). */
  function isPerSessionKindPool(pool) {
    if (!pool || typeof pool !== "object") return false;
    if (pool.ownsProcess === true || pool.sharedProcess === false) return true;
    return false;
  }

  function allRegisteredKindPools() {
    const pools = [];
    const seen = new Set();
    const push = (pool) => {
      if (pool && typeof pool === "object" && !seen.has(pool)) {
        seen.add(pool);
        pools.push(pool);
      }
    };
    push(injectedKindPool);
    for (const pool of injectedKindPools.values()) push(pool);
    for (const pool of kindPools.values()) push(pool);
    return pools;
  }

  /**
   * Collect live PIDs currently recorded under `leaked: true` tombstones that
   * are NOT owned by an active `sessions` entry. Excluding these from
   * `activeTrackedPids()` ensures `managedPids` never advertises leaked servers
   * as healthy and `scanOrphans()` can actively reap them (TP-0847).
   */
  function leakedOnlyPids(activeSessionPids) {
    const leaked = new Set();
    for (const record of Object.values(state.projects ?? {})) {
      if (record?.leaked !== true) continue;
      const pid = Number(record?.pid);
      if (Number.isInteger(pid) && pid > 1 && !activeSessionPids.has(pid)) {
        leaked.add(pid);
      }
    }
    return leaked;
  }

  /**
   * Collect live tracked PID entries (`{ pid, pidStart, actorKind, shared }`)
   * owned by active `sessions` or shared-server `kindPools`.
   *
   * Per-session adapters (`ownsProcess: true`) are tracked strictly through `sessions`
   * Map so a detached/dangling handle in `kindPool` can never pollute `tracked` or
   * `managedPids`, leaked tombstones are excluded so `scanOrphans()` can reap them,
   * and dead PIDs are filtered out via `isAlive`.
   */
  function activeManagedPidEntries() {
    if (phase === "stopped") return [];
    const byPid = new Map();
    const activeSessionPids = new Set();

    const recordEntry = (raw, { pidStart = null, actorKind = null, shared = false } = {}) => {
      const pid = Number(raw);
      if (!Number.isInteger(pid) || pid <= 1 || pid === process.pid || !isAlive(pid)) return;
      const existing = byPid.get(pid);
      if (existing !== undefined) {
        if (shared) existing.shared = true;
        if (existing.actorKind === null && actorKind !== null) existing.actorKind = actorKind;
        if (existing.pidStart === null && pidStart !== null) existing.pidStart = pidStart;
        return;
      }
      const cached = managedPidTokens.get(pid);
      const token =
        typeof pidStart === "string" && pidStart !== ""
          ? pidStart
          : typeof cached?.pidStart === "string" && cached.pidStart !== ""
            ? cached.pidStart
            : getStartToken(pid);
      const resolved = {
        pid,
        pidStart: typeof token === "string" && token !== "" ? token : null,
        actorKind:
          typeof actorKind === "string" && actorKind !== ""
            ? actorKind
            : (cached?.actorKind ?? null),
        shared: shared === true,
      };
      managedPidTokens.set(pid, resolved);
      byPid.set(pid, resolved);
    };

    for (const entry of sessions.values()) {
      if (entry.handle?.exited === true || entry.handle?.closed === true) continue;
      const pid = Number(entry.handle?.pid);
      if (Number.isInteger(pid) && pid > 1 && pid !== process.pid && isAlive(pid)) {
        activeSessionPids.add(pid);
        recordEntry(pid, {
          pidStart: startTokenFor(entry, pid),
          actorKind: entry.actorKind ?? opts.actorKind ?? null,
          shared: entry.handle?.ownsProcess === false || entry.handle?.sharedProcess === true,
        });
      }
    }

    const leakedPids = leakedOnlyPids(activeSessionPids);
    for (const pool of allRegisteredKindPools()) {
      if (isPerSessionKindPool(pool)) continue;
      const kind = typeof pool.actorKind === "string" && pool.actorKind !== "" ? pool.actorKind : null;
      const pids = Array.isArray(pool.pids) ? pool.pids : [pool.pid];
      for (const raw of pids) {
        const pid = Number(raw);
        if (leakedPids.has(pid)) continue;
        recordEntry(pid, { actorKind: kind, shared: true });
      }
    }

    // Prune dead PIDs from the in-memory token cache so it stays bounded.
    for (const cachedPid of [...managedPidTokens.keys()]) {
      if (!byPid.has(cachedPid) && !isAlive(cachedPid)) {
        managedPidTokens.delete(cachedPid);
      }
    }

    return [...byPid.values()].sort((a, b) => a.pid - b.pid);
  }

  function activeTrackedPids() {
    const tracked = new Set();
    for (const item of activeManagedPidEntries()) {
      tracked.add(item.pid);
    }
    return tracked;
  }

  /**
   * Collect sorted unique live managed child/server PIDs owned by this pool
   * (active sessions and live kind pools, including idle shared JSON-RPC
   * servers) for persistence in `sessions.state.json`.
   *
   * @returns {number[]}
   */
  function activeManagedPids() {
    if (phase === "stopped") return [];
    return activeManagedPidEntries().map((item) => item.pid);
  }

  /**
   * Capture who we are before the first state write: the previous
   * incarnation's pid, child records, and `managedPids`/`managedPidMeta` (so
   * the next start can reap its children and shared servers after a SIGKILL)
   * and our own start token. The file is read once, before any state write
   * replaces it. Idempotent — announce and start both call it.
   */
  let capturedPrior = false;
  let previousProjects = null;
  let previousManagedPids = [];
  let previousManagedPidMeta = {};
  function captureOwnership() {
    if (!capturedPrior) {
      capturedPrior = true;
      const prior = readJsonFile(sessionsFile(stateDir), null).value;
      previousProjects =
        prior && typeof prior === "object" && prior.projects && typeof prior.projects === "object"
          ? prior.projects
          : {};
      previousManagedPids = Array.isArray(prior?.managedPids)
        ? prior.managedPids
            .map((entry) => Number(entry))
            .filter((pid) => Number.isInteger(pid) && pid > 1 && pid !== process.pid)
        : [];
      previousManagedPidMeta =
        prior && typeof prior === "object" && prior.managedPidMeta && typeof prior.managedPidMeta === "object"
          ? prior.managedPidMeta
          : {};
      const priorPid = Number(prior?.poolPid);
      if (Number.isInteger(priorPid) && priorPid > 1 && priorPid !== process.pid) {
        previousPoolPid = priorPid;
        // A missing token (a state file written before `poolPidStart`) degrades
        // to pid-only liveness inside `pidMatches`, which is the old behaviour.
        previousPoolPidStart =
          typeof prior?.poolPidStart === "string" && prior.poolPidStart !== ""
            ? prior.poolPidStart
            : null;
      }
    }
    if (startStartedAt === null) startStartedAt = nowIso(now);
    if (poolPidStart === null) poolPidStart = processStartToken(process.pid);
  }

  /**
   * Kill the previous incarnation's still-live children (both `projects` records
   * and `managedPids` / shared JSON-RPC servers) before the reattach pass
   * resumes their conversations. A SIGKILLed pool leaves its agent children and
   * shared servers running; resuming the same session id opens a second process
   * for the same conversation and working directory, and idle shared servers
   * reparented to PID 1 would otherwise leak permanently (TP-0847).
   *
   * Strictly fail-closed:
   *   - When `pidStart` is recorded, a mismatch (PID reuse) is NEVER killed.
   *   - When `pidStart` is absent (legacy state file), `projects` records
   *     require BOTH agent CLI cmdline AND cwd match, while `managedPids`
   *     entries require a verified agent CLI cmdline match.
   *
   * @returns {Promise<{reaped: number, killed: number, survivors: number}>}
   */
  async function reapPreviousChildren() {
    // start() holds the pool lock; a live previous manager means the file is
    // not ours to clean up (and its children are not orphans). The manager is
    // identified by pid AND start token: a reused pid is a different process,
    // so the incarnation that recorded the children is gone and they are
    // orphans. A missing token degrades to pid-only liveness.
    if (
      previousPoolPid !== null &&
      pidMatches(previousPoolPid, previousPoolPidStart, { isAlive, startToken: getStartToken })
    ) {
      return { reaped: 0, killed: 0, survivors: 0 };
    }
    const victims = [];
    const evaluatedPids = new Set();
    // TP-0847 R2: record `previousProjects` legacy rejections (`cwd_mismatch`,
    // `cmdline_mismatch`, `process_unreadable`, `missing_cwd`) so the weaker
    // `recordedToken === null` fallback in `managedPids` never overrides them
    // (while an explicit matching `managedPidMeta.pidStart` is still honored).
    const legacyRejectedPids = new Set();
    for (const [key, record] of Object.entries(previousProjects ?? {})) {
      const recPid = Number(record?.pid);
      const verdict = verifyRecordReapEligibility(record, {
        isAlive,
        startToken: getStartToken,
        readProcessInfo: inspectProcessInfo,
      });
      if (verdict.eligible === true) {
        evaluatedPids.add(verdict.pid);
        victims.push({ key, pid: verdict.pid, proof: verdict.proof, leaked: record?.leaked === true });
      } else {
        if (Number.isInteger(recPid) && recPid > 1) {
          if (verdict.reason === "pidStart_mismatch" || verdict.reason === "not_alive") {
            // A `pidStart_mismatch` in `projects` proves PID reuse; never override it via `managedPids`.
            evaluatedPids.add(recPid);
          } else if (
            verdict.reason === "cwd_mismatch" ||
            verdict.reason === "cmdline_mismatch" ||
            verdict.reason === "process_unreadable" ||
            verdict.reason === "missing_cwd"
          ) {
            legacyRejectedPids.add(recPid);
          }
        }
        if (
          record?.leaked === true &&
          (verdict.reason === "not_alive" ||
            verdict.reason === "pidStart_mismatch" ||
            verdict.reason === "invalid_pid")
        ) {
          clearReapedRecord(key);
        }
      }
    }

    // TP-0847: also reap previous `managedPids` / `managedPidMeta` (such as
    // idle shared JSON-RPC servers or processes without an active `projects`
    // record left behind when the previous pool was SIGKILLed).
    const managedCandidates = new Set(previousManagedPids);
    for (const rawKey of Object.keys(previousManagedPidMeta ?? {})) {
      const pid = Number(rawKey);
      if (Number.isInteger(pid) && pid > 1 && pid !== process.pid) {
        managedCandidates.add(pid);
      }
    }
    for (const pid of managedCandidates) {
      if (evaluatedPids.has(pid)) continue;
      evaluatedPids.add(pid);
      if (!isAlive(pid)) continue;
      const meta = previousManagedPidMeta?.[String(pid)] ?? null;
      const recordedToken =
        typeof meta?.pidStart === "string" && meta.pidStart !== "" ? meta.pidStart : null;
      const actorKind =
        typeof meta?.actorKind === "string" && meta.actorKind !== "" ? meta.actorKind : null;
      const shared = meta?.shared === true;

      if (recordedToken !== null) {
        const liveToken = getStartToken(pid);
        if (liveToken !== null && String(liveToken) === recordedToken) {
          victims.push({
            key: null,
            pid,
            proof: "pidStart",
            leaked: false,
            fromManagedPids: true,
            pidStart: recordedToken,
            actorKind,
            shared,
          });
        }
        // Fail-closed on pidStart mismatch / unreadable token: never kill reused PID.
        continue;
      }

      // Never let the weaker legacy `recordedToken === null` fallback override
      // an explicit rejection from `previousProjects` (`cwd_mismatch` /
      // `cmdline_mismatch` / `process_unreadable` / `missing_cwd`).
      if (legacyRejectedPids.has(pid)) continue;

      // Legacy `managedPids` entry without `pidStart`: fail-closed on agent CLI cmdline check.
      const info = inspectProcessInfo(pid);
      if (info !== null && isAgentCliCommand(info.command, actorKind)) {
        victims.push({
          key: null,
          pid,
          proof: "cmdline",
          leaked: false,
          fromManagedPids: true,
          pidStart: info.pidStart ?? getStartToken(pid),
          actorKind,
          shared: shared || isSharedAgentServerCommand(info.command),
        });
      }
    }

    if (victims.length === 0) return { reaped: 0, killed: 0, survivors: 0 };
    const result = await reapVerifiedPids(
      victims.map((v) => v.pid),
      reapPidsOptions(reapGraceMs, orphanKillGraceMs),
    );
    const reapedSet = new Set(result.reaped);
    const survivorSet = new Set(result.survivors);
    for (const victim of victims) {
      if (victim.fromManagedPids === true) {
        if (survivorSet.has(victim.pid)) {
          const kind = victim.actorKind ?? opts.actorKind ?? "codex";
          const leakKey = victim.shared
            ? `leaked:server:${kind}:${victim.pid}`
            : `leaked:managed:${victim.pid}`;
          state.projects[leakKey] = {
            actorKind: kind,
            cwd: process.cwd(),
            pid: victim.pid,
            pidStart: victim.pidStart ?? getStartToken(victim.pid),
            leaked: true,
            dropped: true,
            leakedAt: nowIso(now),
            closeMethod: "leaked",
            lastCloseError: "previous pool managed child survived SIGKILL during startup reap",
            closedAt: nowIso(now),
          };
        }
        continue;
      }
      if (reapedSet.has(victim.pid)) {
        clearReapedRecord(victim.key);
      } else if (survivorSet.has(victim.pid)) {
        const existing = state.projects?.[victim.key] ?? previousProjects?.[victim.key] ?? {};
        state.projects[victim.key] = {
          ...existing,
          pid: victim.pid,
          leaked: true,
          leakedAt: existing.leakedAt ?? nowIso(now),
        };
      }
    }
    if (result.reaped.length > 0) {
      log(
        `session: reaped ${result.reaped.length} orphaned child process(es) from pool ${
          previousPoolPid ?? UNKNOWN_VALUE
        }` + (result.killed.length > 0 ? ` (${result.killed.length} needed SIGKILL)` : ""),
        result.killed.length > 0 ? { level: "warn" } : {},
      );
    }
    if (result.survivors.length > 0) {
      log(
        `session: ${result.survivors.length} orphaned child process(es) survived SIGKILL during startup reap (pids=${result.survivors.join(",")})`,
        { level: "error", event: "startup_reap_survivors", pids: result.survivors },
      );
    }
    return {
      reaped: result.reaped.length,
      killed: result.killed.length,
      survivors: result.survivors.length,
    };
  }

  /**
   * Periodic runtime orphan scan (TP-0799): compares this pool's live OS child
   * processes and persisted `leaked: true` records against active tracked
   * sessions/pools, verifies ownership (`pidStart` or `ppid` + agent CLI
   * command line / `cmdline+cwd`), and reaps orphans via `SIGTERM` → `SIGKILL`.
   *
   * @returns {Promise<{scanned: boolean, reaped: number, killed: number, survivors: number, leaked: number, untracked: number}>}
   */
  async function scanOrphans() {
    if (scanningOrphans) {
      return { scanned: false, reaped: 0, killed: 0, survivors: 0, leaked: 0, untracked: 0, escaped: 0 };
    }
    scanningOrphans = true;
    lastOrphanScanAt = now();
    let dirty = false;
    try {
      // TP-0843: proactively close any dangling per-session handles lingering
      // in `kindPool.listSessions()` that are no longer tracked in `sessions`.
      const managedHandles = new Set();
      for (const entry of sessions.values()) {
        if (entry?.handle) managedHandles.add(entry.handle);
      }
      let danglingReaped = 0;
      let danglingKilled = 0;
      const danglingEscalations = [];
      for (const pool of allRegisteredKindPools()) {
        if (!isPerSessionKindPool(pool) || typeof pool.listSessions !== "function") continue;
        const handles = pool.listSessions();
        if (!Array.isArray(handles)) continue;
        for (const handle of handles) {
          if (!handle || managedHandles.has(handle)) continue;
          if (handle.closed === true && handle.exited === true) continue;
          const rawPid = Number(handle.pid);
          const pid = Number.isInteger(rawPid) && rawPid > 1 && rawPid !== process.pid ? rawPid : null;
          const wasAlive = pid !== null && isAlive(pid);
          const pidStart = pid !== null ? getStartToken(pid) : null;
          let closeResult = null;
          let closeFailed = false;
          try {
            closeResult = await handle.close();
          } catch {
            closeFailed = true;
          }
          const stillAlive =
            pid !== null &&
            pidMatches(pid, pidStart, { isAlive, startToken: getStartToken });
          if (!closeFailed && !stillAlive) {
            if (wasAlive) {
              danglingReaped += 1;
              if (closeResult?.method === "sigkill") danglingKilled += 1;
            }
            dirty = true;
          } else if (stillAlive) {
            danglingEscalations.push({
              pid,
              pidStart,
              actorKind: handle.actorKind ?? pool.actorKind ?? opts.actorKind ?? "claude",
              cwd: typeof handle.cwd === "string" ? handle.cwd : null,
            });
          }
        }
      }

      const tracked = activeTrackedPids();
      const leakedVictims = [];
      for (const [key, record] of Object.entries(state.projects ?? {})) {
        if (record?.leaked !== true) continue;
        const pid = Number(record?.pid);
        if (Number.isInteger(pid) && tracked.has(pid)) continue;
        const verdict = verifyRecordReapEligibility(record, {
          isAlive,
          startToken: getStartToken,
          readProcessInfo: inspectProcessInfo,
        });
        if (verdict.eligible === true) {
          leakedVictims.push({ key, pid: verdict.pid, proof: verdict.proof });
        } else if (
          verdict.reason === "not_alive" ||
          verdict.reason === "pidStart_mismatch" ||
          verdict.reason === "invalid_pid"
        ) {
          if (clearReapedRecord(key)) dirty = true;
        }
      }

      const leakedPidSet = new Set(leakedVictims.map((v) => v.pid));
      const danglingPidSet = new Set(danglingEscalations.map((v) => v.pid));
      const untrackedVictims = [];
      let directChildren = [];
      try {
        directChildren = inspectChildren(process.pid) ?? [];
      } catch {
        directChildren = [];
      }
      for (const child of directChildren) {
        const pid = Number(child?.pid);
        const ppid = Number(child?.ppid);
        if (!Number.isInteger(pid) || pid <= 1 || pid === process.pid) continue;
        if (ppid !== process.pid) continue;
        if (tracked.has(pid) || leakedPidSet.has(pid) || danglingPidSet.has(pid)) continue;
        if (!isAgentCliCommand(child?.command)) continue;
        const token =
          typeof child?.pidStart === "string" && child.pidStart !== ""
            ? child.pidStart
            : getStartToken(pid);
        untrackedVictims.push({ pid, command: String(child.command ?? ""), pidStart: token });
      }

      const untrackedPidSet = new Set(untrackedVictims.map((v) => v.pid));
      // TP-0850 — fail-closed retired-token sweep for escaped detached
      // grandchildren whose parent crashed and reparented them to PID 1.
      const retiredTokens = listRetiredSessionTokens(now());
      const activeTokens = listActiveSessionTokens();
      let escapedVictims = [];
      if (retiredTokens.length > 0) {
        try {
          escapedVictims =
            inspectEnvTokenProcesses(retiredTokens, {
              activeTokens,
              excludePids: new Set([
                ...tracked,
                ...leakedPidSet,
                ...danglingPidSet,
                ...untrackedPidSet,
              ]),
              startToken: getStartToken,
            }) ?? [];
        } catch {
          escapedVictims = [];
        }
      }

      // Re-check live tracking and start tokens right before signaling.
      const trackedNow = activeTrackedPids();
      const verifiedLeaked = leakedVictims.filter((v) => !trackedNow.has(v.pid));
      const verifiedDangling = danglingEscalations.filter((v) => {
        if (trackedNow.has(v.pid)) return false;
        if (!isAlive(v.pid)) return false;
        if (v.pidStart !== null) {
          const liveToken = getStartToken(v.pid);
          if (liveToken !== null && String(liveToken) !== String(v.pidStart)) return false;
        }
        return true;
      });
      const verifiedUntracked = untrackedVictims.filter((v) => {
        if (trackedNow.has(v.pid)) return false;
        if (!isAlive(v.pid)) return false;
        if (v.pidStart !== null) {
          const liveToken = getStartToken(v.pid);
          if (liveToken !== null && String(liveToken) !== String(v.pidStart)) return false;
        }
        return true;
      });
      const alreadyTargetedPids = new Set([
        ...verifiedLeaked.map((v) => v.pid),
        ...verifiedDangling.map((v) => v.pid),
        ...verifiedUntracked.map((v) => v.pid),
      ]);
      const verifiedEscaped = escapedVictims.filter((v) => {
        const pid = Number(v?.pid);
        if (!Number.isInteger(pid) || pid <= 1 || pid === process.pid) return false;
        if (trackedNow.has(pid) || alreadyTargetedPids.has(pid)) return false;
        if (typeof v?.pidStart !== "string" || v.pidStart === "") return false;
        if (!isAlive(pid)) return false;
        const liveToken = getStartToken(pid);
        if (liveToken === null || String(liveToken) !== String(v.pidStart)) return false;
        alreadyTargetedPids.add(pid);
        return true;
      });

      const targetPids = [
        ...verifiedLeaked.map((v) => v.pid),
        ...verifiedDangling.map((v) => v.pid),
        ...verifiedUntracked.map((v) => v.pid),
        ...verifiedEscaped.map((v) => v.pid),
      ];
      const result =
        targetPids.length === 0
          ? { reaped: [], killed: [], survivors: [] }
          : await reapVerifiedPids(targetPids, reapPidsOptions(orphanGraceMs, orphanKillGraceMs));

      const reapedSet = new Set(result.reaped);
      const survivorSet = new Set(result.survivors);
      if (retiredTokens.length > 0) {
        const survivingTokens = new Set();
        for (const victim of verifiedEscaped) {
          if (survivorSet.has(victim.pid) && typeof victim.token === "string") {
            survivingTokens.add(victim.token);
          }
        }
        const drainedTokens = retiredTokens.filter((tok) => !survivingTokens.has(tok));
        if (drainedTokens.length > 0) {
          clearRetiredSessionTokens(drainedTokens);
          prunePersistedRetiredTokens(drainedTokens);
          dirty = true;
        }
      }
      for (const victim of verifiedLeaked) {
        if (reapedSet.has(victim.pid)) {
          if (clearReapedRecord(victim.key)) dirty = true;
        }
      }
      for (const victim of verifiedDangling) {
        if (survivorSet.has(victim.pid)) {
          const leakKey = `leaked:dangling:${victim.pid}`;
          state.projects[leakKey] = {
            actorKind: victim.actorKind,
            cwd: victim.cwd,
            pid: victim.pid,
            pidStart: victim.pidStart,
            leaked: true,
            dropped: true,
            leakedAt: nowIso(now),
            closeMethod: "leaked",
            lastCloseError: "dangling per-session handle survived close and SIGKILL",
          };
          dirty = true;
        }
      }
      for (const victim of verifiedUntracked) {
        if (survivorSet.has(victim.pid)) {
          const leakKey = `leaked:orphan:${victim.pid}`;
          state.projects[leakKey] = {
            actorKind: opts.actorKind ?? "claude",
            cwd: null,
            pid: victim.pid,
            pidStart: victim.pidStart,
            command: victim.command.slice(0, 200),
            leaked: true,
            dropped: true,
            leakedAt: nowIso(now),
            closeMethod: "leaked",
          };
          dirty = true;
        }
      }

      const totalReaped = danglingReaped + result.reaped.length;
      const totalKilled = danglingKilled + result.killed.length;
      orphanStats.lastScanAt = nowIso(now);
      orphanStats.reapedTotal += totalReaped;
      orphanStats.killedTotal += totalKilled;
      orphanStats.activeOrphans = result.survivors.length;

      if (totalReaped > 0) {
        log(
          `session: orphan scan reaped ${totalReaped} orphaned child process(es)` +
            ` (leaked=${verifiedLeaked.length}, dangling=${danglingReaped + verifiedDangling.length}, untracked=${verifiedUntracked.length}, escaped=${verifiedEscaped.length}` +
            (totalKilled > 0 ? `, sigkill=${totalKilled}` : "") +
            ")",
          {
            level: totalKilled > 0 ? "warn" : "info",
            event: "orphan_scan_reaped",
            reaped: totalReaped,
            killed: totalKilled,
            leaked: verifiedLeaked.length,
            dangling: danglingReaped + verifiedDangling.length,
            untracked: verifiedUntracked.length,
            escaped: verifiedEscaped.length,
          },
        );
      }
      if (result.survivors.length > 0) {
        log(
          `session: orphan scan could not terminate ${result.survivors.length} child process(es) after SIGKILL (pids=${result.survivors.join(",")})`,
          {
            level: "error",
            event: "orphan_scan_survivors",
            survivors: result.survivors,
          },
        );
      }

      if (dirty) persistState();
      // TP-0847: during ENOSPC circuit-open, skip `reapOrphanedSessions()`
      // which mutates queue/ledger/orphan-recovery JSON files on disk, while
      // keeping OS-level dangling/leaked/untracked process reaping active above.
      const sessionReap = enospcCircuit.open
        ? { settled: 0, recovered: 0, escalated: 0 }
        : await reapOrphanedSessions();
      return {
        scanned: true,
        reaped: totalReaped,
        killed: totalKilled,
        survivors: result.survivors.length,
        leaked: verifiedLeaked.length,
        dangling: danglingReaped + verifiedDangling.length,
        untracked: verifiedUntracked.length,
        escaped: verifiedEscaped.length,
        sessionsSettled: sessionReap.settled,
        sessionsRecovered: sessionReap.recovered,
        sessionsEscalated: sessionReap.escalated,
      };
    } finally {
      scanningOrphans = false;
    }
  }

  function closeOrphanBoardSession(entry, row, record, { failed = false, outcome = null } = {}) {
    if (opts?.dryRun === true) return;
    if (entry !== null && entry !== undefined) {
      closeBoardSession(
        entry,
        failed ? SESSION_STATUS.FAILED : SESSION_STATUS.CLOSED,
        outcome ? settleAnalytics(entry, outcome) : undefined,
      );
      return;
    }
    const card = String(row?.card ?? record?.card ?? "").trim();
    const owner = String(row?.agent ?? record?.agent ?? row?.agent_role ?? record?.agentRole ?? "").trim();
    if (card === "" || owner === "") return;
    const seg =
      String(row?.role ?? record?.role ?? ROLE_LANE.WORKER) === ROLE_LANE.REVIEWER
        ? ROLE_LANE.REVIEWER
        : ROLE_LANE.WORKER;
    const ownerKind = row?.actor_kind ?? record?.actorKind ?? opts?.actorKind ?? null;
    boardSession.close({
      card,
      seg,
      owner,
      ...(ownerKind ? { ownerKind } : {}),
      failed,
    });
  }

  function recordOrphanLedger(row, key, status, lastResult) {
    const isReviewer = String(row?.role ?? ROLE_LANE.WORKER) === "reviewer";
    ledger = upsertSubagent(ledger, {
      sessionKey: key ?? (typeof row?.worker_key === "string" ? row.worker_key : null),
      lane: isReviewer ? "reviewer" : ROLE_LANE.WORKER,
      actorKind: row?.actor_kind ?? opts.actorKind,
      subagentId: null,
      role: row?.role ?? ROLE_LANE.WORKER,
      agentRole: row?.agent_role ?? null,
      card: row?.card ?? null,
      type: "card-session",
      status,
      lastResult,
      queueId: row?.id ?? null,
      project: row?.project ?? null,
      projectDir: row?.project_dir ?? row?.target_dir ?? null,
      workspace: row?.workspace?.path ?? row?.target_dir ?? null,
      round: roundOf(row ?? {}),
    });
    writeLedgerState();
  }

  const boundedOrphanWait = (ms) =>
    new Promise((resolve) => {
      const timer = setTimeout(resolve, ms);
      if (typeof timer.unref === "function") timer.unref();
    });

  async function interruptHandleBounded(handle) {
    if (!handle) return;
    if (handle.capabilities !== undefined && handle.capabilities !== null) {
      await Promise.race([
        Promise.resolve(invokeInterrupt(handle)).catch(() => null),
        boundedOrphanWait(INTERRUPT_SETTLE_MS).then(() => null),
      ]);
    } else if (typeof handle.interrupt === "function") {
      await Promise.race([
        Promise.resolve()
          .then(() => handle.interrupt())
          .catch(() => null),
        boundedOrphanWait(INTERRUPT_SETTLE_MS),
      ]);
    }
  }

  /**
   * Controlled automatic recovery of orphaned zombie sessions (TP-0829).
   *
   * Scans `processing` handoff rows whose worker/reviewer child PID is still
   * alive yet has produced no output/event activity for `>= orphanIdleReapMs`.
   * Checks the real board status and `heartbeat_at` before taking any action:
   *   - Already delivered/terminal/parked → settle directly and free the row.
   *   - Returned to `todo` → verify PID (or session-level interrupt on shared
   *     servers), reap, mark `interrupted`, drop session.
   *   - Still `in_progress` with fresh heartbeat → skip (never kill slow tasks).
   *   - Still `in_progress` with expired heartbeat → for shared-server adapters
   *     (`ownsProcess === false`) interrupt/close only that session without
   *     signaling the shared server PID; otherwise verify PID+pidStart and that
   *     the PID is not shared with any other active session/pool/row, then reap
   *     via `SIGTERM` → grace → `SIGKILL`:
   *       - below `maxOrphanRecoveries`: mark `interrupted`, record recovery,
   *         and re-enqueue for automatic `resume`;
   *       - at/over `maxOrphanRecoveries`: mark `failed` with hold witness and
   *         escalate to `blocked` (`blocked_reason=decision`) with diagnostics.
   */
  async function reapOrphanedSessions() {
    const empty = {
      scanned: false,
      checked: 0,
      settled: 0,
      interrupted: 0,
      recovered: 0,
      escalated: 0,
      skippedPidMismatch: 0,
      skippedSharedPid: 0,
      survivors: 0,
    };
    if (reapingOrphanSessions) return empty;
    const orphanIdleReapMs = getOrphanIdleReapMs();
    if (!Number.isFinite(orphanIdleReapMs) || orphanIdleReapMs <= 0) return empty;
    reapingOrphanSessions = true;
    let dirty = false;
    try {
      const read = readCards(stateDir);
      if (read.error !== null) {
        log(`session: orphan session scan could not read card queue: ${read.error}`, {
          level: "warn",
          event: "orphan_session_scan_failed",
        });
        return empty;
      }
      const maxOrphanRecoveries = getMaxOrphanRecoveries();
      const diskProjects = readSessionsState(stateDir)?.value?.projects ?? {};
      const allProjects = { ...(state.projects ?? {}), ...diskProjects };
      for (const [k] of sessions) {
        if (state.projects?.[k] !== undefined) allProjects[k] = state.projects[k];
      }
      const ledgerState = readOrphanRecoveryLedger(stateDir).value;
      const queueRows = read.value.cards;
      let checked = 0;
      let settled = 0;
      let interrupted = 0;
      let recovered = 0;
      let escalated = 0;
      let skippedPidMismatch = 0;
      let skippedSharedPid = 0;
      let survivors = 0;

      const cardOfRecord = (rec, liveEntry) => {
        if (typeof rec?.card === "string" && rec.card.trim() !== "") return rec.card.trim();
        if (typeof liveEntry?.worker?.card === "string" && liveEntry.worker.card.trim() !== "") {
          return liveEntry.worker.card.trim();
        }
        return null;
      };

      const roleOfRecord = (rec, liveEntry) => {
        if (typeof rec?.role === "string" && rec.role !== "") return rec.role;
        if (typeof liveEntry?.role === "string" && liveEntry.role !== "") return liveEntry.role;
        return null;
      };

      const findSessionRecord = (row) => {
        const rowCard = typeof row?.card === "string" && row.card.trim() !== "" ? row.card.trim() : null;
        const rowRole = row?.role === "reviewer" || row?.review === true ? "reviewer" : ROLE_LANE.WORKER;
        const keyCardMatches = (rec, liveEntry) => {
          const recCard = cardOfRecord(rec, liveEntry);
          return recCard === null || rowCard === null || recCard === rowCard;
        };

        // 1. Direct `worker_key` (`allProjects` then live `sessions`).
        const directKey =
          typeof row?.worker_key === "string" && row.worker_key !== "" ? row.worker_key : null;
        if (directKey !== null) {
          const liveEntry = sessions.get(directKey) ?? null;
          if (Object.hasOwn(allProjects, directKey)) {
            const rec = allProjects[directKey];
            if (keyCardMatches(rec, liveEntry)) return { key: directKey, record: rec };
          }
          if (liveEntry !== null) {
            const rec = state.projects?.[directKey] ?? null;
            if (keyCardMatches(rec, liveEntry)) return { key: directKey, record: rec };
          }
        }

        // 2. Exact `claimedBy` key (`allProjects` then live `sessions`), never cross-card.
        const claimedBy =
          typeof row?.claimedBy === "string" && row.claimedBy !== "" ? row.claimedBy : null;
        if (claimedBy !== null) {
          const liveEntry = sessions.get(claimedBy) ?? null;
          if (Object.hasOwn(allProjects, claimedBy)) {
            const rec = allProjects[claimedBy];
            if (keyCardMatches(rec, liveEntry)) return { key: claimedBy, record: rec };
          }
          if (liveEntry !== null) {
            const rec = state.projects?.[claimedBy] ?? null;
            if (keyCardMatches(rec, liveEntry)) return { key: claimedBy, record: rec };
          }
        }

        // 3. `target_dir` fallback ONLY when `rec.card === row.card` and role is
        //    compatible — never mis-attributing another card's session in
        //    `workspace=shared` or a shared worker/reviewer worktree.
        const targetDir =
          typeof row?.target_dir === "string" && row.target_dir !== "" ? row.target_dir : null;
        if (targetDir !== null && rowCard !== null) {
          for (const [k, rec] of Object.entries(allProjects)) {
            if (!rec || typeof rec !== "object") continue;
            if (rec.cwd !== targetDir) continue;
            const liveEntry = sessions.get(k) ?? null;
            if (cardOfRecord(rec, liveEntry) !== rowCard) continue;
            const recRole = roleOfRecord(rec, liveEntry);
            if (recRole !== null && recRole !== rowRole) continue;
            return { key: k, record: rec };
          }
          for (const [k, liveEntry] of sessions) {
            if (liveEntry?.cwd !== targetDir) continue;
            const rec = state.projects?.[k] ?? null;
            if (cardOfRecord(rec, liveEntry) !== rowCard) continue;
            const recRole = roleOfRecord(rec, liveEntry);
            if (recRole !== null && recRole !== rowRole) continue;
            return { key: k, record: rec };
          }
        }

        return { key: directKey, record: null };
      };

      const poolTracksPid = (pool, targetPid) => {
        if (!pool || typeof pool !== "object") return false;
        if (Array.isArray(pool.pids)) {
          return pool.pids.some((p) => Number(p) === targetPid);
        }
        return Number(pool.pid) === targetPid;
      };

      /**
       * Guard against collateral kills: verify `targetPid` is not shared by any
       * other live tracked session, shared-server kind pool, active `processing`
       * queue row, or running persisted session record.
       */
      const checkSharedPid = (targetPid, { selfKey, selfRowId, selfEntry, selfActorKind }) => {
        if (selfEntry === null) {
          if (activeTrackedPids().has(targetPid)) {
            return { shared: true, reason: "active_tracked_pid" };
          }
        } else {
          for (const [otherKey, otherEntry] of sessions) {
            if (otherKey === selfKey) continue;
            if (otherEntry.handle?.exited === true || otherEntry.handle?.closed === true) continue;
            if (Number(otherEntry.handle?.pid) === targetPid) {
              return { shared: true, reason: "shared_live_session" };
            }
          }
          const checkPool = (pool, kind) => {
            if (!pool || typeof pool !== "object") return false;
            if (!poolTracksPid(pool, targetPid)) return false;
            if (pool.ownsProcess === false || pool.sharedProcess === true) return true;
            if (kind !== null && selfActorKind !== null && kind !== selfActorKind) return true;
            return false;
          };
          if (checkPool(injectedKindPool, null)) {
            return { shared: true, reason: "shared_kind_pool" };
          }
          for (const [kind, pool] of injectedKindPools) {
            if (checkPool(pool, kind)) return { shared: true, reason: "shared_kind_pool" };
          }
          for (const [kind, pool] of kindPools) {
            if (checkPool(pool, kind)) return { shared: true, reason: "shared_kind_pool" };
          }
        }
        for (const otherRow of queueRows) {
          if (String(otherRow?.id ?? "") === String(selfRowId ?? "")) continue;
          if (otherRow?.status !== QUEUE_STATUS.PROCESSING) continue;
          const otherMatch = findSessionRecord(otherRow);
          if (otherMatch.key !== null && selfKey !== null && otherMatch.key === selfKey) continue;
          const otherEntry = otherMatch.key !== null ? (sessions.get(otherMatch.key) ?? null) : null;
          const otherPid = Number(otherEntry?.handle?.pid ?? otherMatch.record?.pid ?? NaN);
          if (otherPid === targetPid) {
            return { shared: true, reason: "shared_processing_row" };
          }
        }
        for (const [otherKey, otherRec] of Object.entries(allProjects)) {
          if (otherKey === selfKey) continue;
          if (!otherRec || typeof otherRec !== "object") continue;
          if (Number(otherRec.pid) !== targetPid) continue;
          if (otherRec.status === SESSION_STATUS.RUNNING) {
            return { shared: true, reason: "shared_persisted_session" };
          }
        }
        return { shared: false, reason: null };
      };

      for (const row of queueRows) {
        if (row?.status !== QUEUE_STATUS.PROCESSING) continue;
        if (isQuestionRow(row)) continue;
        const card = String(row?.card ?? "").trim();
        if (card === "") continue;

        const { key, record } = findSessionRecord(row);
        const entry = key !== null ? (sessions.get(key) ?? null) : null;
        const rawPid = entry?.handle?.pid ?? record?.pid ?? null;
        const pid = Number(rawPid);
        if (!Number.isInteger(pid) || pid <= 1 || pid === process.pid) continue;
        if (!isAlive(pid)) continue;

        // Pre-filter on session output/event inactivity before making any board CLI call.
        const nowMs = now();
        const lastActMs = latestActivityMs({
          entry,
          record,
          row,
          statMtimeMs: input.statMtimeMs,
        });
        if (lastActMs === null || nowMs - lastActMs < orphanIdleReapMs) continue;

        checked += 1;
        const board =
          readCardLivenessFn !== null
            ? await readCardLivenessFn({ card, row })
            : revalidateCard !== null
              ? await revalidateCard({ card, row })
              : null;

        const cardRecord = ledgerState.cards?.[card] ?? null;
        const decision = classifyOrphanedSession({
          row,
          record,
          entry,
          board,
          cardRecord,
          orphanIdleReapMs,
          maxOrphanRecoveries,
          heartbeatStaleMs: HEARTBEAT_FRESH_MS,
          nowMs: now(),
          statMtimeMs: input.statMtimeMs,
        });
        if (decision.action === ORPHAN_RECOVERY_ACTION.SKIP) continue;

        const pidStart =
          entry !== null
            ? (startTokenFor(entry, pid) ?? record?.pidStart ?? null)
            : (record?.pidStart ?? null);
        const actorKind =
          entry?.actorKind ?? record?.actorKind ?? row.actor_kind ?? opts.actorKind ?? null;
        const verifyRec = {
          ...(record ?? {}),
          pid,
          pidStart,
          cwd: entry?.cwd ?? record?.cwd ?? row.target_dir ?? null,
          worktree: entry?.worker?.worktree ?? record?.worktree ?? row.target_dir ?? null,
          actorKind,
        };
        const round = decision.boardStatus !== null && Number.isInteger(board?.delivery_round)
          ? board.delivery_round
          : roundOf(row);
        const at = nowIso(now);
        const isSharedServerEntry = entry !== null && entry.handle?.ownsProcess === false;
        const isSharedRecord = record?.sharedProcess === true || record?.ownsProcess === false;

        if (decision.action === ORPHAN_RECOVERY_ACTION.SETTLE) {
          const completed = completeCards(stateDir, [row.id], {
            ...dispatchFenceOf(row),
            status: QUEUE_STATUS.DONE,
            error: `orphan recovery: card already ${decision.boardStatus}`,
          });
          if (!completedOwnRow(completed, row.id)) continue;
          const isTerminal =
            decision.boardStatus === STATUS_DONE || decision.boardStatus === STATUS_CANCELED;
          let signalPath = "none";
          if (entry !== null) {
            entry.orphanReaping = true;
            entry.interrupted = true;
            entry.busy = false;
            if (entry.worker) entry.worker.status = "idle";
            if (isSharedServerEntry) {
              await interruptHandleBounded(entry.handle);
              signalPath = "session_interrupt";
            }
            await closeEntry(entry, {
              dropSession: isTerminal,
              boardStatus: SESSION_STATUS.CLOSED,
              analytics: settleAnalytics(entry, TURN_OUTCOME.COMPLETED),
            }).catch((err) => {
              markEntryLeaked(entry, {
                dropSession: isTerminal,
                reason: err?.message ?? String(err),
              });
            });
            releaseInFlightRow(row.id);
          } else {
            closeOrphanBoardSession(null, row, record, { failed: false });
            const sharedCheck = isSharedRecord
              ? { shared: true, reason: "shared_server_record" }
              : checkSharedPid(pid, {
                  selfKey: key,
                  selfRowId: row.id,
                  selfEntry: null,
                  selfActorKind: actorKind,
                });
            if (sharedCheck.shared) {
              signalPath = "skipped_shared_pid";
              if (key !== null && (state.projects?.[key] !== undefined || record !== null)) {
                state.projects[key] = {
                  ...(state.projects?.[key] ?? record ?? {}),
                  pid: null,
                  pidStart: null,
                  leaked: false,
                  status: "idle",
                  closedAt: at,
                };
                dirty = true;
              }
            } else {
              const verdict = verifyRecordReapEligibility(verifyRec, {
                isAlive,
                startToken: getStartToken,
                readProcessInfo: inspectProcessInfo,
              });
              if (verdict.eligible === true) {
                const reap = await reapVerifiedPids(
                  [verdict.pid],
                  reapPidsOptions(orphanGraceMs, orphanKillGraceMs),
                );
                if (reap.killed.includes(verdict.pid)) signalPath = "sigkill";
                else if (reap.reaped.includes(verdict.pid)) signalPath = "sigterm";
                if (key !== null && (state.projects?.[key] !== undefined || record !== null)) {
                  state.projects[key] = {
                    ...(state.projects?.[key] ?? record ?? {}),
                    ...(reap.survivors.includes(verdict.pid)
                      ? { leaked: true, leakedAt: at }
                      : { pid: null, pidStart: null, leaked: false }),
                    status: "idle",
                    closedAt: at,
                  };
                  dirty = true;
                }
              }
            }
          }
          recordOrphanLedger(
            row,
            key,
            LEDGER_STATUS.COMPLETED,
            `orphan recovery: card already ${decision.boardStatus} — settled`,
          );
          recordOrphanRecoveryEvent(stateDir, {
            at,
            card,
            round,
            action: ORPHAN_RECOVERY_EVENT.SETTLED,
            pid,
            pid_start: pidStart,
            signal_path: signalPath,
            board_status: decision.boardStatus,
            heartbeat_age_ms: decision.heartbeatAgeMs,
            idle_ms: decision.idleMs,
            prior_recoveries: decision.priorRecoveries,
            max_recoveries: maxOrphanRecoveries,
            queue_transition: "processing->done",
            reason: decision.reason,
          });
          settled += 1;
          orphanStats.sessionsSettled += 1;
          log(
            `session: orphan recovery settled ${card} (board is ${decision.boardStatus}, pid=${pid}, signal=${signalPath})`,
            {
              level: "info",
              event: "orphan_session_settled",
              card,
              pid,
              board_status: decision.boardStatus,
              signal_path: signalPath,
              idle_ms: decision.idleMs,
            },
          );
          continue;
        }

        // Capture session ID before any session-level close mutates/evicts `entry`.
        const preservedSessionId =
          (entry !== null ? effectiveEntrySessionId(entry) : null) ??
          (typeof record?.sessionId === "string" && record.sessionId !== "" ? record.sessionId : null) ??
          (typeof row?.session_id === "string" && row.session_id !== "" ? row.session_id : null);

        // Guard shared-server adapters (`ownsProcess === false`) and shared PIDs
        // BEFORE any OS-level signal can ever be sent!
        const sharedCheck = isSharedServerEntry
          ? { shared: true, reason: "shared_server_adapter" }
          : isSharedRecord
            ? { shared: true, reason: "shared_server_record" }
            : checkSharedPid(pid, {
                selfKey: key,
                selfRowId: row.id,
                selfEntry: entry,
                selfActorKind: actorKind,
              });

        const prevOrphanReaping = entry !== null ? entry.orphanReaping === true : false;
        const prevInterrupted = entry !== null ? entry.interrupted === true : false;
        const restoreEntryFlags = () => {
          if (entry !== null) {
            entry.orphanReaping = prevOrphanReaping;
            entry.interrupted = prevInterrupted;
          }
        };

        let targetPid = pid;
        let survived = false;
        let signalPath = "none";
        let boardSessionClosed = false;

        if (sharedCheck.shared) {
          if (entry !== null) {
            // Live session on a shared server (`antigravity`/`codex`) or shared
            // PID: interrupt & close ONLY this session, never signaling the
            // shared server PID so active sibling workers are untouched.
            entry.orphanReaping = true;
            entry.interrupted = true;
            await interruptHandleBounded(entry.handle);
            const dropOnClose = decision.action === ORPHAN_RECOVERY_ACTION.INTERRUPT_ONLY;
            const closeBoardStatus =
              decision.action === ORPHAN_RECOVERY_ACTION.INTERRUPT_ONLY
                ? SESSION_STATUS.CLOSED
                : SESSION_STATUS.FAILED;
            const closeOutcome =
              decision.action === ORPHAN_RECOVERY_ACTION.ESCALATE
                ? TURN_OUTCOME.FAILED
                : TURN_OUTCOME.INTERRUPTED;
            const closeRes = await closeEntry(entry, {
              dropSession: dropOnClose,
              boardStatus: closeBoardStatus,
              analytics: settleAnalytics(entry, closeOutcome),
            });
            boardSessionClosed = true;
            if (closeRes?.ok !== true) {
              survived = true;
              signalPath = "session_close_failed";
            } else {
              entry.busy = false;
              if (entry.worker) entry.worker.status = "idle";
              signalPath = "session_interrupt";
            }
          } else {
            // Disk-only record pointing at a PID owned by another active session
            // or shared server: never signal the shared PID.
            skippedSharedPid += 1;
            log(
              `session: orphan recovery skipped signaling ${card} pid=${pid}: shared PID (${sharedCheck.reason})`,
              {
                level: "warn",
                event: "orphan_reap_shared_pid_skipped",
                card,
                pid,
                pid_start: pidStart,
                reason: sharedCheck.reason,
              },
            );
            if (decision.action !== ORPHAN_RECOVERY_ACTION.ESCALATE) {
              recordOrphanRecoveryEvent(stateDir, {
                at,
                card,
                round,
                action: ORPHAN_RECOVERY_EVENT.SKIPPED_SHARED_PID,
                pid,
                pid_start: pidStart,
                signal_path: "skipped_shared_pid",
                board_status: decision.boardStatus,
                heartbeat_age_ms: decision.heartbeatAgeMs,
                idle_ms: decision.idleMs,
                prior_recoveries: decision.priorRecoveries,
                max_recoveries: maxOrphanRecoveries,
                reason: `shared PID (${sharedCheck.reason}) — signaling refused to protect sibling workers`,
              });
              continue;
            }
            signalPath = "skipped_shared_pid";
          }
        } else {
          // Exclusive per-session process: verify PID + start token BEFORE sending
          // any OS signal!
          const verdict = verifyRecordReapEligibility(verifyRec, {
            isAlive,
            startToken: getStartToken,
            readProcessInfo: inspectProcessInfo,
          });
          if (verdict.eligible !== true) {
            if (verdict.reason === "not_alive") continue;
            skippedPidMismatch += 1;
            recordOrphanRecoveryEvent(stateDir, {
              at,
              card,
              round,
              action: ORPHAN_RECOVERY_EVENT.SKIPPED_PID_MISMATCH,
              pid,
              pid_start: pidStart,
              signal_path: "none",
              board_status: decision.boardStatus,
              heartbeat_age_ms: decision.heartbeatAgeMs,
              idle_ms: decision.idleMs,
              prior_recoveries: decision.priorRecoveries,
              max_recoveries: maxOrphanRecoveries,
              reason: verdict.reason,
            });
            log(
              `session: orphan recovery skipped signaling ${card} pid=${pid}: identity check refused (${verdict.reason})`,
              {
                level: "warn",
                event: "orphan_reap_pid_mismatch",
                card,
                pid,
                pid_start: pidStart,
                reason: verdict.reason,
              },
            );
            continue;
          }
          targetPid = verdict.pid;

          if (entry !== null) {
            entry.orphanReaping = true;
            entry.interrupted = true;
          }

          const reap = await reapVerifiedPids(
            [targetPid],
            reapPidsOptions(orphanGraceMs, orphanKillGraceMs),
          );
          survived = reap.survivors.includes(targetPid);
          signalPath = survived
            ? "sigkill_survivor"
            : reap.killed.includes(targetPid)
              ? "sigkill"
              : "sigterm";
          if (reap.reaped.includes(targetPid)) orphanStats.reapedTotal += 1;
          if (reap.killed.includes(targetPid)) orphanStats.killedTotal += 1;
          if (!survived && entry !== null) {
            entry.busy = false;
            if (entry.worker) entry.worker.status = "idle";
            const dropOnClose = decision.action === ORPHAN_RECOVERY_ACTION.INTERRUPT_ONLY;
            const closeBoardStatus = dropOnClose ? SESSION_STATUS.CLOSED : SESSION_STATUS.FAILED;
            const closeOutcome =
              decision.action === ORPHAN_RECOVERY_ACTION.ESCALATE
                ? TURN_OUTCOME.FAILED
                : TURN_OUTCOME.INTERRUPTED;
            // TP-0847: finalize via `closeEntry` rather than bare `sessions.delete`
            // so `kindPool` drops the handle immediately even before the OS `exit`
            // event fires and `sessions` never desyncs.
            await closeEntry(entry, {
              dropSession: dropOnClose,
              boardStatus: closeBoardStatus,
              analytics: settleAnalytics(entry, closeOutcome),
            }).catch((err) => {
              markEntryLeaked(entry, {
                dropSession: dropOnClose,
                reason: err?.message ?? String(err),
              });
            });
            boardSessionClosed = true;
          }
        }

        if (decision.action === ORPHAN_RECOVERY_ACTION.INTERRUPT_ONLY) {
          if (survived) {
            restoreEntryFlags();
            survivors += 1;
            if (key !== null) {
              state.projects[key] = {
                ...(state.projects?.[key] ?? record ?? {}),
                pid: targetPid,
                pidStart,
                leaked: true,
                leakedAt: at,
                lastCloseError:
                  signalPath === "session_close_failed"
                    ? "orphaned shared-server session failed to close"
                    : "orphaned session survived SIGKILL",
              };
              dirty = true;
            }
            recordOrphanRecoveryEvent(stateDir, {
              at,
              card,
              round,
              action: ORPHAN_RECOVERY_EVENT.REAP_SURVIVOR,
              pid: targetPid,
              pid_start: pidStart,
              signal_path: signalPath,
              board_status: decision.boardStatus,
              heartbeat_age_ms: decision.heartbeatAgeMs,
              idle_ms: decision.idleMs,
              prior_recoveries: decision.priorRecoveries,
              max_recoveries: maxOrphanRecoveries,
              reason:
                signalPath === "session_close_failed"
                  ? "orphaned shared-server session failed to close"
                  : "orphaned session survived SIGKILL",
            });
            log(`session: orphan recovery could not terminate ${card} pid=${targetPid} (${signalPath})`, {
              level: "error",
              event: "orphan_reap_survivor",
              card,
              pid: targetPid,
              signal_path: signalPath,
            });
            continue;
          }
          const completed = completeCards(stateDir, [row.id], {
            ...dispatchFenceOf(row),
            status: QUEUE_STATUS.INTERRUPTED,
            error: "orphan recovery: card returned to todo",
          });
          if (!boardSessionClosed) {
            closeOrphanBoardSession(entry, row, record, {
              failed: false,
              outcome: TURN_OUTCOME.INTERRUPTED,
            });
          }
          if (key !== null) await forgetSession(key);
          releaseInFlightRow(row.id);
          dirty = true;
          if (completedOwnRow(completed, row.id)) {
            recordOrphanLedger(
              row,
              key,
              LEDGER_STATUS.INTERRUPTED,
              "orphan recovery: card returned to todo — interrupted",
            );
            recordOrphanRecoveryEvent(stateDir, {
              at,
              card,
              round,
              action: ORPHAN_RECOVERY_EVENT.INTERRUPTED,
              pid: targetPid,
              pid_start: pidStart,
              signal_path: signalPath,
              board_status: decision.boardStatus,
              heartbeat_age_ms: decision.heartbeatAgeMs,
              idle_ms: decision.idleMs,
              prior_recoveries: decision.priorRecoveries,
              max_recoveries: maxOrphanRecoveries,
              queue_transition: "processing->interrupted",
              reason: decision.reason,
            });
            interrupted += 1;
            log(
              `session: orphan recovery interrupted ${card} (board is todo, pid=${targetPid}, signal=${signalPath})`,
              {
                level: "warn",
                event: "orphan_session_interrupted",
                card,
                pid: targetPid,
                signal_path: signalPath,
              },
            );
          }
          continue;
        }

        if (decision.action === ORPHAN_RECOVERY_ACTION.RECOVER_RESUME) {
          if (survived) {
            restoreEntryFlags();
            survivors += 1;
            if (key !== null) {
              state.projects[key] = {
                ...(state.projects?.[key] ?? record ?? {}),
                pid: targetPid,
                pidStart,
                leaked: true,
                leakedAt: at,
                lastCloseError:
                  signalPath === "session_close_failed"
                    ? "orphaned shared-server session failed to close"
                    : "orphaned session survived SIGKILL",
              };
              dirty = true;
            }
            recordOrphanRecoveryEvent(stateDir, {
              at,
              card,
              round,
              action: ORPHAN_RECOVERY_EVENT.REAP_SURVIVOR,
              pid: targetPid,
              pid_start: pidStart,
              signal_path: signalPath,
              board_status: decision.boardStatus,
              heartbeat_age_ms: decision.heartbeatAgeMs,
              idle_ms: decision.idleMs,
              prior_recoveries: decision.priorRecoveries,
              max_recoveries: maxOrphanRecoveries,
              reason:
                signalPath === "session_close_failed"
                  ? "orphaned shared-server session failed to close — resume refused to prevent double-run"
                  : "orphaned session survived SIGKILL — resume refused to prevent double-run",
            });
            log(
              `session: orphan recovery could not terminate ${card} pid=${targetPid} (${signalPath}) — resume refused`,
              {
                level: "error",
                event: "orphan_reap_survivor",
                card,
                pid: targetPid,
                signal_path: signalPath,
              },
            );
            continue;
          }

          if (!boardSessionClosed) {
            closeOrphanBoardSession(entry, row, record, {
              failed: true,
              outcome: TURN_OUTCOME.INTERRUPTED,
            });
          }
          if (key !== null) {
            state.projects[key] = {
              ...(state.projects?.[key] ?? record ?? {}),
              kind: "worker-session",
              card,
              round,
              sessionId: preservedSessionId,
              pid: null,
              pidStart: null,
              leaked: false,
              blocked: false,
              status: "idle",
              closedAt: at,
              lastError: "orphaned session reaped; resuming",
            };
            dirty = true;
          }

          const nextCount = decision.priorRecoveries + 1;
          const completed = completeCards(stateDir, [row.id], {
            ...dispatchFenceOf(row),
            status: QUEUE_STATUS.INTERRUPTED,
            error: `orphaned session reaped (${nextCount}/${maxOrphanRecoveries}); resuming`,
          });
          releaseInFlightRow(row.id);
          if (!completedOwnRow(completed, row.id)) continue;

          recordOrphanLedger(
            row,
            key,
            LEDGER_STATUS.INTERRUPTED,
            `orphaned session reaped (${nextCount}/${maxOrphanRecoveries}, ${signalPath}); resuming`,
          );
          const recorded = recordOrphanRecoveryEvent(stateDir, {
            at,
            card,
            round,
            action: ORPHAN_RECOVERY_EVENT.REAPED_RESUMED,
            pid: targetPid,
            pid_start: pidStart,
            signal_path: signalPath,
            board_status: decision.boardStatus,
            heartbeat_age_ms: decision.heartbeatAgeMs,
            idle_ms: decision.idleMs,
            prior_recoveries: decision.priorRecoveries,
            max_recoveries: maxOrphanRecoveries,
            queue_transition: "processing->interrupted->pending",
            board_status_changed_at: board?.status_changed_at ?? null,
            board_claimed_at: board?.claimed_at ?? null,
            reason: `board heartbeat expired and session idle >= ${orphanIdleReapMs}ms`,
          });

          const {
            status: _prevStatus,
            completedAt: _prevCompletedAt,
            claimedAt: _prevClaimedAt,
            claimedBy: _prevClaimedBy,
            claimedByPid: _prevClaimedByPid,
            ...resumeSeed
          } = row;
          const enqueued = enqueueCard(stateDir, {
            ...resumeSeed,
            enqueuedAt: at,
            dispatchedAt: null,
            startedAt: null,
            session_id: preservedSessionId,
            session_inherited: preservedSessionId !== null ? true : null,
            retry_of_id: String(row.id),
            orphan_recoveries: recorded.ok ? recorded.count : nextCount,
            resumed_from_orphan: true,
          });
          if (enqueued.ok !== true) {
            log(
              `session: orphan recovery interrupted ${card} but could not re-enqueue resume: ${enqueued.error}`,
              {
                level: "warn",
                event: "orphan_resume_enqueue_failed",
                card,
                error: enqueued.error,
              },
            );
          }

          recovered += 1;
          orphanStats.sessionsRecovered += 1;
          log(
            `session: orphan recovery reaped ${card} pid=${targetPid} (${signalPath}) and scheduled resume (${nextCount}/${maxOrphanRecoveries})`,
            {
              level: signalPath === "sigkill" ? "warn" : "info",
              event: "orphan_session_recovered",
              card,
              pid: targetPid,
              pid_start: pidStart,
              signal_path: signalPath,
              heartbeat_age_ms: decision.heartbeatAgeMs,
              idle_ms: decision.idleMs,
              recovery_count: nextCount,
              max_recoveries: maxOrphanRecoveries,
            },
          );
          continue;
        }

        if (decision.action === ORPHAN_RECOVERY_ACTION.ESCALATE) {
          if (survived) survivors += 1;
          if (!boardSessionClosed) {
            closeOrphanBoardSession(entry, row, record, {
              failed: true,
              outcome: TURN_OUTCOME.FAILED,
            });
          }
          if (survived && entry !== null && sessions.get(entry.key) === entry) {
            markEntryLeaked(entry, {
              dropSession: false,
              reason:
                signalPath === "session_close_failed"
                  ? "orphaned shared-server session failed to close during escalation"
                  : "orphaned session survived SIGKILL during escalation",
            });
          }
          if (key !== null) {
            state.projects[key] = {
              ...(state.projects?.[key] ?? record ?? {}),
              kind: "worker-session",
              card,
              round,
              ...(survived
                ? {
                    pid: targetPid,
                    pidStart,
                    leaked: true,
                    leakedAt: at,
                    lastCloseError:
                      signalPath === "session_close_failed"
                        ? "orphaned shared-server session failed to close during escalation"
                        : "orphaned session survived SIGKILL during escalation",
                  }
                : { pid: null, pidStart: null, leaked: false }),
              blocked: true,
              status: "stale",
              closedAt: at,
              lastError: `orphan session recovery exhausted (${decision.priorRecoveries}/${maxOrphanRecoveries})`,
            };
            dirty = true;
          }

          const diagnosticBody = formatOrphanEscalationBody({
            card,
            round,
            pid: targetPid,
            pidStart,
            signalPath,
            survivedSigkill: survived,
            heartbeatAgeMs: decision.heartbeatAgeMs,
            idleMs: decision.idleMs,
            priorRecoveries: decision.priorRecoveries,
            maxOrphanRecoveries,
            orphanIdleReapMs,
            heartbeatAt: board?.heartbeat_at ?? null,
            lastActivityAt: lastActMs !== null ? new Date(lastActMs).toISOString() : null,
          });
          const completed = completeCards(stateDir, [row.id], {
            ...dispatchFenceOf(row),
            status: QUEUE_STATUS.FAILED,
            error: `orphan session recovery limit exceeded (${decision.priorRecoveries}/${maxOrphanRecoveries})`,
            delivery: {
              outcome: DELIVERY_OUTCOME.FAILED,
              report: diagnosticBody,
              error: `orphan session recovery limit exceeded (${decision.priorRecoveries}/${maxOrphanRecoveries})`,
              hold: {
                code: DISPATCH_REJECT_REASON.ORPHAN_RECOVERY_EXHAUSTED,
                blockedReason: BLOCKED_REASON.DECISION,
              },
            },
          });
          releaseInFlightRow(row.id);
          if (!completedOwnRow(completed, row.id)) continue;

          recordOrphanLedger(
            row,
            key,
            LEDGER_STATUS.FAILED,
            `orphan session recovery limit exceeded (${decision.priorRecoveries}/${maxOrphanRecoveries}) — escalated to blocked(decision)`,
          );
          holdCard(opts, log, card, {
            code: DISPATCH_REJECT_REASON.ORPHAN_RECOVERY_EXHAUSTED,
            blockedReason: BLOCKED_REASON.DECISION,
            reason: `orphan session recovery limit exceeded (${decision.priorRecoveries}/${maxOrphanRecoveries})`,
            body: diagnosticBody,
            now: () => at,
          });
          recordOrphanRecoveryEvent(stateDir, {
            at,
            card,
            round,
            action: ORPHAN_RECOVERY_EVENT.ESCALATED,
            pid: targetPid,
            pid_start: pidStart,
            signal_path: signalPath,
            board_status: decision.boardStatus,
            heartbeat_age_ms: decision.heartbeatAgeMs,
            idle_ms: decision.idleMs,
            prior_recoveries: decision.priorRecoveries,
            max_recoveries: maxOrphanRecoveries,
            queue_transition: "processing->failed",
            reason: `orphan recovery limit exceeded (${decision.priorRecoveries}/${maxOrphanRecoveries}); escalated to blocked(decision)`,
          });
          escalated += 1;
          orphanStats.sessionsEscalated += 1;
          log(
            `session: orphan recovery escalated ${card} to blocked(decision) after ${decision.priorRecoveries}/${maxOrphanRecoveries} recoveries (pid=${targetPid}, signal=${signalPath})`,
            {
              level: "error",
              event: "orphan_session_escalated",
              card,
              pid: targetPid,
              pid_start: pidStart,
              signal_path: signalPath,
              survived_sigkill: survived,
              heartbeat_age_ms: decision.heartbeatAgeMs,
              idle_ms: decision.idleMs,
              recovery_count: decision.priorRecoveries,
              max_recoveries: maxOrphanRecoveries,
              blocked_reason: BLOCKED_REASON.DECISION,
              code: DISPATCH_REJECT_REASON.ORPHAN_RECOVERY_EXHAUSTED,
            },
          );
        }
      }

      if (dirty) persistState();
      return {
        scanned: true,
        checked,
        settled,
        interrupted,
        recovered,
        escalated,
        skippedPidMismatch,
        skippedSharedPid,
        survivors,
      };
    } finally {
      reapingOrphanSessions = false;
    }
  }

  function effectiveEntrySessionId(entry) {
    if (entry?.handle?.resumeMismatch === true) return entry.sessionId ?? null;
    return entry?.handle?.sessionId ?? entry?.sessionId ?? null;
  }

  function isResumeMismatchEvent(entry, event) {
    if (event?.resumeMismatch === true || entry?.handle?.resumeMismatch === true) return true;
    const requested = entry?.handle?.resumeId ?? entry?.resumeId ?? null;
    return (
      typeof requested === "string" &&
      requested !== "" &&
      typeof event?.sessionId === "string" &&
      event.sessionId !== "" &&
      event.sessionId !== requested
    );
  }

  function workerPersistRecord(entry, previous = {}) {
    if (entry.busy === true) sampleActiveTurnDuration(entry);
    const worker = entry.worker ?? {};
    const pid = entry.handle?.pid ?? null;
    const poisonedSessions = mergePoisonedSessions(
      previous.poisonedSessions,
      worker.poisonedSessions,
    );
    const rawSessionId = effectiveEntrySessionId(entry);
    const sessionId = isPoisonedSession(poisonedSessions, rawSessionId) ? null : rawSessionId;
    return {
      ...previous,
      kind: "worker-session",
      actorKind: entry.actorKind ?? opts.actorKind ?? "claude",
      // The card's lane. A card session is a worker or a reviewer; the status
      // probe splits its report on this field.
      role: entry.role === "reviewer" ? "reviewer" : ROLE_LANE.WORKER,
      cwd: entry.cwd,
      worktree: worker.worktree ?? entry.cwd,
      workspace_created_at: worker.workspace_created_at ?? previous.workspace_created_at ?? null,
      card: worker.card ?? previous.card ?? null,
      // The board UUID and the reviewed round let the startup reconciliation
      // build the natural key of the row it owns (`taskId|seg|owner`).
      taskId: worker.taskId ?? previous.taskId ?? null,
      reviewRound: worker.reviewRound ?? previous.reviewRound ?? null,
      round: worker.round ?? previous.round ?? 1,
      project: worker.project ?? previous.project ?? null,
      projectDir: worker.projectDir ?? previous.projectDir ?? null,
      agent: worker.agent ?? previous.agent ?? null,
      agentRole: worker.agentRole ?? previous.agentRole ?? null,
      queueId: worker.queueId ?? previous.queueId ?? null,
      // ADR 0055 — dispatch-time routing provenance locked for this delivery round.
      requestedModel:
        worker.requestedModel !== undefined
          ? worker.requestedModel
          : (previous.requestedModel ?? null),
      routingRuleId:
        worker.routingRuleId !== undefined
          ? worker.routingRuleId
          : (previous.routingRuleId ?? null),
      routingReason:
        worker.routingReason !== undefined
          ? worker.routingReason
          : (previous.routingReason ?? null),
      sessionId,
      poisonedSessions,
      pid,
      pidStart: startTokenFor(entry, pid),
      lastPid: pid ?? previous.lastPid ?? null,
      lastPidStart: startTokenFor(entry, pid) ?? previous.lastPidStart ?? null,
      sessionToken:
        typeof entry.handle?.sessionToken === "string" && entry.handle.sessionToken !== ""
          ? entry.handle.sessionToken
          : (previous.sessionToken ?? null),
      ...(entry.handle?.ownsProcess === false ? { sharedProcess: true } : {}),
      leaked: false,
      dropped: false,
      generation: worker.generation ?? previous.generation ?? 1,
      status: entry.busy === true ? "running" : worker.status ?? previous.status ?? "idle",
      resumeState: worker.resumeState ?? previous.resumeState ?? "fresh",
      needsReplay: worker.needsReplay === true,
      worktree_gone: worker.worktree_gone === true,
      blocked: worker.blocked === true,
      transcriptPath: worker.transcriptPath ?? transcriptFile(stateDir, entry.key),
      lastBoardStatus: worker.lastBoardStatus ?? previous.lastBoardStatus ?? null,
      startedAt: entry.startedAt,
      lastHeartbeatAt: nowIso(now),
      lastCardHeartbeatAt:
        entry.lastCardHeartbeatAt !== undefined
          ? entry.lastCardHeartbeatAt
          : (previous.lastCardHeartbeatAt ?? null),
      lastUsedAt: entry.lastUsedAt,
      lastActivityAt: (() => {
        const candidates = [
          entry.handle?.lastActivityAt,
          entry.lastActivityAt,
          previous.lastActivityAt,
          entry.lastUsedAt,
        ].filter((v) => typeof v === "string" && Number.isFinite(Date.parse(v)));
        if (candidates.length === 0) return null;
        return candidates.sort((a, b) => Date.parse(b) - Date.parse(a))[0];
      })(),
      lastResumeAt: worker.lastResumeAt ?? previous.lastResumeAt ?? null,
      lastError: worker.lastError ?? null,
      openerFingerprint: entry.openerFingerprint ?? previous.openerFingerprint ?? null,
      // TP-0416 — the per-conversation accumulator survives a pool restart, so
      // `active_ms`/`turns` continue instead of restarting (plan §6.3). It is
      // also what re-keying a rework carries into the next round's key.
      telemetry: worker.telemetry ?? previous.telemetry ?? null,
      closedAt: null,
    };
  }

  const persistState = (options = {}) => {
    // A stopped pool that no longer holds the lock must not publish: an
    // abandoned in-flight tick resumes after shutdown, and its state write
    // would clobber a new pool's file.
    if (phase === "stopped" && lockToken === null) return false;
    const projects = { ...(state.projects ?? {}) };
    for (const [key, entry] of sessions) {
      const pid = entry.handle.pid ?? null;
      preserveLeakedRecord(projects, key, pid);
      if (isWorkerKey(key)) {
        projects[key] = workerPersistRecord(entry, projects[key]);
        continue;
      }
      projects[key] = {
        actorKind: entry.actorKind ?? opts.actorKind ?? "claude",
        cwd: entry.cwd,
        sessionId: entry.handle.sessionId ?? entry.sessionId ?? null,
        pid,
        pidStart: startTokenFor(entry, pid),
        leaked: false,
        dropped: false,
        startedAt: entry.startedAt,
        lastHeartbeatAt: nowIso(now),
        lastUsedAt: entry.lastUsedAt,
        openerFingerprint: entry.openerFingerprint ?? null,
        closedAt: null,
      };
    }
    state.projects = projects;
    // TP-0828 — while the ENOSPC circuit breaker is open, suppress routine
    // writes and error-log storms; keep in-memory state dirty for the probe.
    if (enospcCircuit.open && options.fromProbe !== true) {
      stateDirty = true;
      return false;
    }
    const managedEntries = activeManagedPidEntries();
    const managedPidMeta = Object.fromEntries(
      managedEntries.map((item) => [
        String(item.pid),
        {
          pidStart: item.pidStart,
          actorKind: item.actorKind,
          shared: item.shared,
        },
      ]),
    );
    prunePersistedRetiredTokens();
    const persistedActiveTokens = [...sessions.values()]
      .map((entry) => entry?.handle?.sessionToken)
      .filter((tok) => typeof tok === "string" && tok !== "");
    const next = {
      // 3 — worker sessions. The question lane is unchanged; a poll from this
      // release only enqueues question rows when the live pool advertises the
      // capability, and worker rows carry their own `worker:` session key.
      version: 3,
      capabilities: ["question-lane", "worker-sessions", "intake-lane"],
      // The pool manager's own pid, not an agent child's: an orphaned agent process
      // would otherwise keep answering "resident" after its manager died. A
      // stopping pool publishes no pid, so the next start is not refused by a
      // process that is only waiting to exit.
      poolPid: phase === "stopped" ? null : process.pid,
      poolPidStart: phase === "stopped" ? null : poolPidStart,
      // The incarnation whose children the next start must reap before it
      // reattaches.
      previousPoolPid,
      phase,
      startStartedAt,
      lastTickOkAt,
      heartbeatAt: nowIso(now),
      // An observational marker only: it records who started the pool and changes
      // neither its lifetime nor its dispatch. It is not a session.
      controlMode,
      managedPids: managedEntries.map((item) => item.pid),
      managedPidMeta,
      ...(persistedActiveTokens.length > 0 ? { activeTokens: persistedActiveTokens } : {}),
      ...(Array.isArray(state.retiredTokens) && state.retiredTokens.length > 0
        ? { retiredTokens: state.retiredTokens }
        : {}),
      orphanScan: { ...orphanStats },
      enospcCircuit: {
        open: enospcCircuit.open,
        openedAt: enospcCircuit.openedAt === null ? null : new Date(enospcCircuit.openedAt).toISOString(),
        trips: enospcCircuit.trips,
        lastCode: enospcCircuit.lastCode,
      },
      pendingSettlements: pendingSettlements.size,
      ...(runtimeWatchSnapshot !== null || kindGenerations.size > 0 || lastRecycle !== null
        ? {
            runtimeWatch: {
              ...(runtimeWatchSnapshot ?? {}),
              kindGenerations: Object.fromEntries(kindGenerations),
              ...(lastRecycle !== null ? { lastRecycle } : {}),
            },
          }
        : {}),
      projects,
    };
    const written = writeJsonFile(sessionsFile(stateDir), next, storeFs);
    if (!written.ok) {
      stateDirty = true;
      lastStateWriteEnospc = isEnospcError(written);
      if (options.suppressFailureLog !== true) {
        // TP-0347 — a full disk or an I/O error is reported, not thrown, so the
        // heartbeat's `catch` never sees it. The write boundary is the one place
        // that knows the failure: record it once, with its reason and errno,
        // instead of a bare line (TS-32 — one record per incident).
        log(`session: could not write state: ${written.error}`, {
          level: "error",
          event: "pool_heartbeat_failed",
          reason: written.error,
          code: written.code ?? null,
        });
      }
      if (lastStateWriteEnospc && options.fromProbe !== true) {
        openEnospcCircuit({
          reason: written.error,
          code: written.code ?? "ENOSPC",
          source: "sessions.state.json",
        });
      }
      return false;
    }
    stateDirty = false;
    lastStateWriteEnospc = false;
    return true;
  };

  /** @param {string} key */
  function storedSession(key) {
    return state.projects?.[key] ?? null;
  }

  /**
   * Retire a poisoned native session id on both the live worker entry and
   * durable `state.projects` so it can never be resumed a second time (BM-09).
   */
  function retireEntrySession(entry, sessionId, reason) {
    const sid = typeof sessionId === "string" && sessionId.trim() !== "" ? sessionId.trim() : null;
    if (sid === null || entry === null || entry === undefined) return false;
    const at = nowIso(now);
    const key = entry.key;
    const stored = state.projects?.[key];
    const current = mergePoisonedSessions(stored?.poisonedSessions, entry.worker?.poisonedSessions);
    const retired = retirePoisonedSession(current, sid, { reason, at });
    if (entry.worker !== undefined && entry.worker !== null) {
      entry.worker.poisonedSessions = retired.list;
      entry.worker.needsReplay = true;
    }
    if (entry.sessionId === sid) entry.sessionId = null;
    if (stored !== undefined) {
      state.projects[key] = {
        ...stored,
        poisonedSessions: retired.list,
        ...(stored.sessionId === sid ? { sessionId: null } : {}),
        needsReplay: true,
      };
    }
    if (retired.added) {
      log(`session: ${key} retired poisoned session ${sid} (${reason})`, {
        level: "warn",
        event: "session_poisoned",
        key,
        card: entry.worker?.card ?? null,
        sessionId: sid,
        reason,
      });
    }
    return retired.added;
  }

  /**
   * Asynchronously pin an adapter-emitted session id into the queue row's
   * empty `session_id` slot (BM-09). Serialized per entry and drained before
   * settlement/close; works even if the row already became `interrupted`.
   */
  function pinEntrySessionAsync(entry, sessionId) {
    const sid = typeof sessionId === "string" && sessionId.trim() !== "" ? sessionId.trim() : null;
    const queueId = entry?.worker?.queueId ?? null;
    if (sid === null || queueId === null) return;
    const expectedGeneration = Number(entry?.worker?.dispatchGen ?? 0);
    const fence =
      Number.isInteger(expectedGeneration) && expectedGeneration > 0
        ? { expectedGeneration }
        : {};
    const prev = entry.pinPromise ?? Promise.resolve();
    const next = prev
      .catch(() => {})
      .then(() => {
        const res = pinCardSession(stateDir, queueId, sid, fence);
        if (res.ok !== true) {
          log(`session: ${entry.key} async session pin failed: ${res.error ?? "unknown error"}`, {
            level: "warn",
            event: "session_pin_failed",
            key: entry.key,
            queueId,
            sessionId: sid,
          });
        }
      });
    entry.pinPromise = next;
  }

  /** Wait for any in-flight async session pin before settling or closing. */
  async function drainSessionPin(entry) {
    if (entry?.pinPromise !== undefined && entry?.pinPromise !== null) {
      await entry.pinPromise.catch(() => {});
    }
  }

  /**
   * Record that a session has loaded its skill. The opener is sent once per
   * fresh process; the fingerprint lets a later skill change reopen it.
   *
   * @param {object} entry
   * @param {string|null} fingerprint
   */
  function markOpener(entry, fingerprint) {
    entry.fresh = false;
    entry.openerFingerprint = fingerprint;
    const record = state.projects?.[entry.key];
    if (record !== undefined) record.openerFingerprint = fingerprint ?? null;
    persistState();
  }

  /**
   * Send the resident session's opener (`/<skill>` + Flags) when the session is
   * fresh or its installed skill changed. A resume with the same fingerprint
   * skips it: the skill is in the conversation history.
   *
   * A lane whose adapter loaded the skill at open (`opener` is null) sends no
   * message but still records the fingerprint, so the next tick does not mistake
   * the lane for one whose skill changed.
   *
   * @param {object} entry
   * @param {{command: string, flags: string, fingerprint: string|null}|null} opener
   * @param {string|null} [fingerprint] the skill fingerprint for an inline lane
   * @returns {Promise<{ok: boolean, sent: boolean, timedOut?: boolean, error?: string}>}
   */
  async function ensureOpener(entry, opener, fingerprint = null) {
    if (opener === null || typeof opener.command !== "string" || opener.command === "") {
      if (entry.fresh === true && typeof fingerprint === "string") {
        markOpener(entry, fingerprint);
      }
      return { ok: true, sent: false };
    }
    const needed =
      entry.fresh === true ||
      (typeof opener.fingerprint === "string" && entry.openerFingerprint !== opener.fingerprint);
    if (!needed) return { ok: true, sent: false };
    const text = `${opener.command}\nFlags: ${opener.flags}`;
    // Loading a skill is not a card turn: it keeps its own bound — the only
    // timer the pool arms any more.
    const startedAt = now();
    const outcome = await entry.handle.send(text, {
      timeoutMs: OPENER_TIMEOUT_MS,
      idleTimeoutMs: 0,
      toolTimeoutMs: 0,
    });
    const durationMs = Math.max(0, now() - startedAt);
    // P3a — one `skill_opener` record per send, with the outcome and how long it
    // took: the threshold decision reads these instead of guessing. Instrumentation
    // only — the send, its bound and the fallback below are unchanged.
    const timing = { key: entry.key, command: opener.command, duration_ms: durationMs };
    if (outcome?.ok !== true) {
      const error = String(outcome?.error ?? "unknown error");
      log(`session: ${entry.key} skill opener failed (${error}) — falling back to paths`, {
        level: "warn",
        event: "skill_opener",
        ...timing,
        outcome: "failed",
        error,
      });
      return { ok: false, sent: true, timedOut: outcome?.timedOut === true, error };
    }
    markOpener(entry, opener.fingerprint ?? null);
    log(`session: ${entry.key} opened with ${opener.command}`, {
      level: "info",
      event: "skill_opener",
      ...timing,
      outcome: "ok",
    });
    return { ok: true, sent: true };
  }

  /**
   * Open (or resume/replay) a card's own worker session.
   *
   * @param {string} key
   * @param {{cwd: string, role: string, skillPath?: string|null, systemPrompt?: string|null,
   *   worker?: {row?: object, workspace?: object|null, forceReplay?: boolean}}} options
   */
  function openWorkerSession(key, options) {
    const stored = storedSession(key);
    const worker = options.worker ?? {};
    const row = worker.row ?? null;
    const parsed = parseWorkerKey(key);
    const card = row?.card ?? parsed?.card ?? stored?.card ?? null;
    const round = roundOf(row ?? stored ?? {});
    const actorKind =
      (typeof row?.actor_kind === "string" && row.actor_kind !== "" ? row.actor_kind : null) ??
      (typeof stored?.actorKind === "string" ? stored.actorKind : null) ??
      opts.actorKind ??
      "claude";
    // A role migrated to another platform is a new generation: never resume a
    // native session id on a CLI that did not create it.
    const sameKind = typeof stored?.actorKind !== "string" || stored.actorKind === actorKind;
    const forceFresh = row?.force_fresh === true;
    // ADR 0055 §4.2 — same-round resume locks the first resolved (actorKind, requestedModel)
    // so a mid-round rule edit never drifts the native conversation's model.
    // `meta.session_reset=yes` (`row.force_fresh === true`) explicitly unlocks the
    // stored session and honors the newly routed model/rule on `row`.
    const lockFromStored = !forceFresh && stored !== null && sameKind;
    const rowRequestedModel =
      typeof row?.requested_model === "string" && row.requested_model.trim() !== ""
        ? row.requested_model.trim()
        : null;
    const requestedModel =
      lockFromStored && stored.requestedModel !== undefined
        ? stored.requestedModel
        : rowRequestedModel;
    const routingRuleId =
      lockFromStored && stored.routingRuleId !== undefined
        ? stored.routingRuleId
        : (typeof row?.routing_rule_id === "string" && row.routing_rule_id.trim() !== ""
            ? row.routing_rule_id.trim()
            : null);
    const routingReason =
      lockFromStored && stored.routingReason !== undefined
        ? stored.routingReason
        : (typeof row?.routing_reason === "string" && row.routing_reason.trim() !== ""
            ? row.routing_reason.trim()
            : null);
    const poisonedSessions = mergePoisonedSessions(
      stored?.poisonedSessions,
      row?.poisoned_sessions,
    );
    let plan =
      worker.forceReplay === true
        ? {
            mode: "replay",
            generation: Number(stored?.generation ?? 1),
            reason: "native resume failed",
          }
        : forceFresh
          ? {
              mode: "fresh",
              generation: stored !== null ? Number(stored.generation ?? 1) + 1 : 1,
              reason: "session_reset requested",
              transcriptReset: true,
            }
        : !sameKind
          ? {
              mode: "fresh",
              generation: Number(stored?.generation ?? 1) + 1,
              reason: `role moved from ${stored?.actorKind} to ${actorKind}`,
            }
          : planWorkerOpen(stored, {
              targetDir: options.cwd,
              workspaceCreatedAt: worker.workspace?.created_at ?? null,
              now: now(),
              maxAgeMs: getSessionMaxAgeMs(),
              poisonedSessions,
            });
    // BM-09 — a retry row that declined session inheritance or whose stored id
    // was retired as poisoned must never resume that session id.
    if (
      plan.mode === "resume" &&
      (isPoisonedSession(poisonedSessions, plan.sessionId) ||
        (row?.session_inherited === false && (row?.session_id ?? null) === null))
    ) {
      plan = {
        mode: "replay",
        generation: plan.generation,
        reason: isPoisonedSession(poisonedSessions, plan.sessionId)
          ? "session poisoned (retired)"
          : "retry declined session inheritance",
        poisoned: isPoisonedSession(poisonedSessions, plan.sessionId),
      };
    }
    // A rework whose live process is gone replays the previous round's bounded
    // transcript in a new native session; the full native history is never
    // loaded. A one-shot reset, or a previous record from another agent, actor
    // kind or worktree, falls back to the ordinary fresh path.
    let carry = null;
    const carryFromRound = Number(row?.carry_from_round);
    if (
      plan.mode === "fresh" &&
      row?.rework === true &&
      row?.force_fresh !== true &&
      card !== null &&
      Number.isInteger(carryFromRound) &&
      carryFromRound > 0
    ) {
      const sourceKey = workerKey(card, carryFromRound);
      const source = storedSession(sourceKey);
      const verdict = planWorkerCarry(source, {
        card,
        agent: row?.agent,
        actorKind,
        requestedModel,
        worktree: options.cwd,
        workspaceCreatedAt: worker.workspace?.created_at ?? null,
      });
      if (verdict.ok || verdict.replayTranscript === true) {
        carry = { source, sourceKey, reason: verdict.reason };
        plan = {
          mode: "replay",
          generation: Number(source.generation ?? 1) + 1,
          reason: verdict.reason,
          transcriptReset: false,
        };
      } else if (source !== null) {
        log(`session: ${key} does not carry the previous round: ${verdict.reason}`);
      }
    }
    if (plan.mode === "blocked") {
      throw new Error(`worker session ${key} is blocked: ${plan.reason}`);
    }
    if (plan.mode === "fresh" && stored !== null && card !== null) {
      // A round bump starts a new generation; old records/transcripts retire
      // from the pool's in-memory state so the next persistState cannot
      // resurrect them.
      dropOlderWorkerRecords(stateDir, state.projects, card, round);
    }
    if (plan.transcriptReset === true) {
      try {
        rmSync(transcriptFile(stateDir, key), { force: true });
      } catch {
        // A missing transcript is already the reset state.
      }
    }
    if (carry !== null) copyWorkerTranscript(stateDir, carry.sourceKey, key);
    const resumeId = plan.mode === "resume" ? plan.sessionId ?? null : null;
    const laneRole = options.role === "reviewer" ? "reviewer" : ROLE_LANE.WORKER;
    // A resumed native session already carries the system prompt from the turn
    // that opened it; only a fresh or replayed native session is injected.
    const systemPrompt = plan.mode === "resume" ? null : options.systemPrompt ?? null;
    // TP-0567 — the lane's identity is an environment fact, not a prompt
    // convention: the row's agent is pinned as TASKCTL_AGENT on the session
    // process at spawn, so a board write stays attributed when the model omits
    // `--agent` (the shim's fallback must never win a lane write). Unlike the
    // system prompt this survives a resume, which never re-sends the prompt.
    // BM-12 — Worker and Reviewer sessions also carry MEERKAT_TASKPANEL_AGENT_TURN=1
    // so `taskctl steer` refuses self-steering locally even with `--as-human`.
    const agentEnv = {
      ...(typeof row?.agent === "string" && row.agent !== "" ? { [AGENT_ENV]: row.agent } : {}),
      [AGENT_TURN_ENV]: "1",
    };
    const handle = getKindPool(actorKind).openSession({
      cwd: options.cwd,
      sessionId: resumeId,
      role: laneRole,
      model: requestedModel,
      skillPath: options.skillPath ?? null,
      systemPrompt,
      agentEnv,
    });
    const entry = {
      key,
      cwd: options.cwd,
      role: laneRole,
      actorKind,
      handle,
      resumeId,
      sessionId: resumeId,
      startedAt: nowIso(now),
      lastUsedAt: nowIso(now),
      lastActivityAt: nowIso(now),
      busy: false,
      fresh: plan.mode !== "resume",
      openerFingerprint:
        typeof stored?.openerFingerprint === "string"
          ? stored.openerFingerprint
          : typeof carry?.source?.openerFingerprint === "string"
            ? carry.source.openerFingerprint
            : null,
      worker: {
        ...(stored ?? {}),
        kind: "worker-session",
        role: laneRole,
        worktree: options.cwd,
        // TP-0500 — the lane branch the workspace is checked out on, so the
        // board row can name it. Absent when the card runs in the shared tree
        // (no workspace): the drawer then shows no workspace for the row.
        branch: worker.workspace?.branch ?? null,
        workspace_created_at:
          worker.workspace?.created_at ?? stored?.workspace_created_at ?? null,
        card,
        round,
        taskId: row?.task_id ?? stored?.taskId ?? null,
        reviewRound: row?.review_round ?? stored?.reviewRound ?? null,
        project: row?.project ?? stored?.project ?? null,
        projectDir: row?.project_dir ?? stored?.projectDir ?? null,
        agent: row?.agent ?? stored?.agent ?? null,
        agentRole: row?.agent_role ?? stored?.agentRole ?? null,
        queueId: row?.id ?? stored?.queueId ?? null,
        requestedModel,
        routingRuleId,
        routingReason,
        generation: plan.generation,
        planMode: plan.mode,
        reason: plan.reason,
        transcriptPath: transcriptFile(stateDir, key),
        status: "idle",
        resumeState:
          carry !== null
            ? "replayed_after_rework"
            : plan.mode === "replay"
              ? "resumed_by_replay"
              : "fresh",
        needsReplay: plan.mode === "replay",
        poisonedSessions,
        blocked: false,
        lastResumeAt: stored?.lastResumeAt ?? carry?.source?.lastResumeAt ?? null,
        lastError: stored?.lastError ?? null,
        lastBoardStatus: stored?.lastBoardStatus ?? null,
      },
    };
    sessions.set(key, entry);
    persistState();
    if (carry !== null || (row?.force_fresh === true && card !== null)) {
      // The source round is consumed: one record per card, current round only.
      // This mutates the in-memory map so the next persist cannot restore it.
      dropOlderWorkerRecords(stateDir, state.projects, card, round);
      persistState();
    }
    log(
      `session: opened worker ${key} (cwd=${options.cwd}, ` +
        `${plan.mode === "resume" ? `resume=${resumeId}` : plan.mode === "replay" ? `replay=${plan.reason}` : "fresh"})`,
    );
    return entry;
  }

  /**
   * @param {string} key
   * @param {{cwd: string, role: string, sessionId?: string|null, worker?: object}} options
   */
  async function openSession(key, options) {
    const open = sessions.get(key);
    if (open !== undefined) {
      // The session is already open: a second handoff for the same card is a
      // resume turn, not a fresh briefing. The live id comes from the adapter
      // once it has spoken; before that the first turn is still in flight.
      if (isWorkerKey(key) && open.worker !== undefined) {
        const liveId = effectiveEntrySessionId(open);
        const poisoned = mergePoisonedSessions(
          open.worker.poisonedSessions,
          state.projects?.[key]?.poisonedSessions,
          options?.worker?.row?.poisoned_sessions,
        );
        if (
          open.handle?.resumeMismatch === true ||
          (liveId !== null && isPoisonedSession(poisoned, liveId)) ||
          (options?.worker?.row?.session_inherited === false && open.worker.planMode === "resume")
        ) {
          await closeEntry(open, { dropSession: false });
          return openWorkerSession(key, options);
        }
        if (open.worker.planMode !== "replay" && liveId !== null && liveId !== undefined && liveId !== "") {
          open.worker.planMode = "resume";
          open.worker.reason = "same-round re-dispatch";
        }
      }
      return open;
    }
    if (isWorkerKey(key)) return openWorkerSession(key, options);
    const stored = storedSession(key);
    const storedKind = typeof stored?.actorKind === "string" ? stored.actorKind : null;
    const actorKind =
      (typeof options.actorKind === "string" && options.actorKind !== "" ? options.actorKind : null) ??
      storedKind ??
      opts.actorKind ??
      "claude";
    // A role migrated between platforms starts a new conversation: the old
    // kind's native session id is meaningless, and possibly a different CLI.
    const sameKind = storedKind === null || storedKind === actorKind;
    if (!sameKind) {
      log(`session: ${key} role moved from ${storedKind} to ${actorKind} — starting a fresh conversation`);
    }
    const currentSessionMaxAgeMs = getSessionMaxAgeMs();
    const storedAge =
      !sameKind || stored?.startedAt === undefined
        ? Number.POSITIVE_INFINITY
        : now() - Date.parse(String(stored.startedAt));
    const resumeId =
      options.sessionId !== undefined && options.sessionId !== null && sameKind
        ? options.sessionId
        : storedAge < currentSessionMaxAgeMs
          ? stored?.sessionId ?? null
          : null;
    // TP-0594 — a restricted lane's board surface rides the session environment:
    // the CLI gate reads TASKCTL_LANE, so the pin is an environment fact like
    // TASKCTL_AGENT (TP-0567), present on every turn of the lane including the
    // resumed ones.
    const laneEnv =
      options.role === "director" ? { [LANE_ENV]: "director" } : null;
    const handle = getKindPool(actorKind).openSession({
      cwd: options.cwd,
      sessionId: resumeId,
      role: options.role,
      skillPath: options.skillPath ?? null,
      systemPrompt: options.systemPrompt ?? null,
      ...(laneEnv === null ? {} : { agentEnv: laneEnv }),
    });
    const entry = {
      key,
      cwd: options.cwd,
      role: options.role,
      actorKind,
      handle,
      resumeId,
      sessionId: resumeId,
      startedAt: nowIso(now),
      lastUsedAt: nowIso(now),
      lastActivityAt: nowIso(now),
      busy: false,
      fresh: resumeId === null,
      openerFingerprint:
        typeof stored?.openerFingerprint === "string" ? stored.openerFingerprint : null,
    };
    sessions.set(key, entry);
    if (
      (options.sessionId === undefined && storedAge >= currentSessionMaxAgeMs && stored !== null) ||
      !sameKind
    ) {
      // A fresh conversation supersedes the expired (or foreign-kind) handle,
      // but never drops a live leaked child's pid/pidStart tombstone.
      preserveLeakedRecord(state.projects, key, entry.handle?.pid ?? null);
      delete state.projects[key];
    }
    persistState();
    log(
      `session: opened ${key} (cwd=${options.cwd}` +
        `${resumeId === null ? ", fresh" : `, resume=${resumeId}`})`,
    );
    return entry;
  }

  /** @param {string} key @param {{cwd: string, role: string, actorKind?: string|null}} options */
  async function ensureSession(key, options) {
    const requested =
      typeof options.actorKind === "string" && options.actorKind !== "" ? options.actorKind : null;
    let entry = sessions.get(key) ?? null;
    // A role moved between platforms while its session was open: the open
    // conversation belongs to the old CLI, so it is closed and never reused.
    if (entry !== null && requested !== null && entry.actorKind !== undefined && entry.actorKind !== requested) {
      log(`session: ${key} moved from ${entry.actorKind} to ${requested} — starting a fresh conversation`);
      await closeEntry(entry, { dropSession: true });
      entry = null;
    }
    // TP-0837 — if a config change marked this session for recycle and it is now
    // idle, close it gracefully (keeping resume id for ADR 0055 same-round resume)
    // so the next turn starts on a fresh process/server carrying the new config.
    if (entry !== null && entry.recycleAfterTurn !== null && entry.recycleAfterTurn !== undefined && entry.busy !== true) {
      const pending = entry.recycleAfterTurn;
      entry.recycleAfterTurn = null;
      await closeEntry(entry, { dropSession: false });
      log(`session: recycled ${key} before dispatch (${pending.reason})`, {
        level: "info",
        event: "session_recycled_after_turn",
        actorKind: entry.actorKind ?? opts.actorKind ?? "claude",
        key,
        reason: pending.reason,
        generation: pending.generation,
      });
      entry = null;
    }
    if (entry !== null && isWorkerKey(key) && entry.worker !== undefined) {
      const liveId = effectiveEntrySessionId(entry);
      const poisoned = mergePoisonedSessions(
        entry.worker.poisonedSessions,
        state.projects?.[key]?.poisonedSessions,
        options?.worker?.row?.poisoned_sessions,
      );
      if (
        entry.handle?.resumeMismatch === true ||
        (liveId !== null && isPoisonedSession(poisoned, liveId)) ||
        (options?.worker?.row?.force_fresh === true &&
          entry.worker.queueId !== options.worker.row.id) ||
        entry.worker.blocked === true ||
        entry.worker.status === "stale" ||
        (options?.worker?.row?.session_inherited === false && entry.worker.planMode === "resume")
      ) {
        await closeEntry(entry, { dropSession: options?.worker?.row?.force_fresh === true });
        entry = null;
      }
    }
    entry = entry ?? (await openSession(key, options));
    if (entry.handle.closed === true) {
      await closeEntry(entry, { dropSession: false });
      return await openSession(key, options);
    }
    return entry;
  }

  /** @param {object} event */
  function handleEvent(event) {
    const eventSession = matchEventSession(sessions.values(), event);
    if (eventSession !== null) {
      const activityIso = nowIso(now);
      // Only a busy turn refreshes the idle-eviction clock; stray output from a
      // detached background child after turn end must not keep an idle session alive.
      if (eventSession.busy === true) {
        eventSession.lastUsedAt = activityIso;
      }
      eventSession.lastActivityAt = activityIso;
      // BM-09 — as soon as the adapter emits a session id, pin it into the
      // empty slot asynchronously (non-blocking, fill-empty-slot only). Never
      // overwrite or pin a mismatched session id emitted after a rejected resume.
      const resumeMismatched = isResumeMismatchEvent(eventSession, event);
      if (
        event.type === "session_id" &&
        typeof event.sessionId === "string" &&
        event.sessionId !== "" &&
        !resumeMismatched
      ) {
        if (typeof eventSession.sessionId !== "string" || eventSession.sessionId === "") {
          eventSession.sessionId = event.sessionId;
          const telemetry = sessionTelemetryOf(eventSession);
          if (telemetry !== null && telemetry.usageSession === null) {
            const advanced = advanceUsageSession(telemetry, event.sessionId, now);
            if (advanced !== telemetry) eventSession.worker.telemetry = advanced;
          }
          persistState();
        }
        pinEntrySessionAsync(eventSession, event.sessionId);
      }
      if (event.type === "tool_use" || event.type === "tool") {
        eventSession.turnToolsObserved = Number(eventSession.turnToolsObserved ?? 0) + 1;
      }
      if (event.type === "init" && typeof event.sessionId === "string" && !resumeMismatched) {
        eventSession.sessionId = event.sessionId;
        // TP-0416 — the conversation switch happens **before** the model below
        // is recorded: a new native id restarts the counters (plan §5.3), and
        // the model the same `init` reports belongs to the new conversation,
        // not the one the reset discards.
        const telemetry = sessionTelemetryOf(eventSession);
        if (telemetry !== null) {
          const advanced = advanceUsageSession(telemetry, event.sessionId, now);
          if (advanced !== telemetry) eventSession.worker.telemetry = advanced;
        }
        persistState();
        if (event.sessionId !== "") {
          pinEntrySessionAsync(eventSession, event.sessionId);
        }
      }
      // TP-0416 — the runtime's model, on `init` (Claude/Codex) or the first
      // `message_end` (Pi). Kept as a set in first-seen order; P2 reorders by
      // output-token share once the cumulative usage is captured. Never derived
      // from `owner_kind`: a gateway can route one harness to any model.
      if (((event.type === "init" && !resumeMismatched) || event.type === "model")
        && typeof event.model === "string"
        && event.model.trim() !== "") {
        const model = event.model.trim();
        const telemetry = sessionTelemetryOf(eventSession);
        if (telemetry !== null && !telemetry.models.includes(model)) {
          telemetry.models.push(model);
          persistState();
        }
      }
      // TP-0480 — the runtime build rides `init` too, so the row can be complete
      // (model, conversation, build) while the turn still runs. The board write
      // is best-effort by construction: a refusal or a down board only logs.
      if (event.type === "init" && !resumeMismatched) {
        const telemetry = sessionTelemetryOf(eventSession);
        if (
          telemetry !== null
          && typeof event.runtimeVersion === "string"
          && event.runtimeVersion !== ""
          && telemetry.runtimeVersion !== event.runtimeVersion
        ) {
          telemetry.runtimeVersion = event.runtimeVersion;
          persistState();
        }
        try {
          annotateBoardSession(eventSession);
        } catch (err) {
          log(`session: ${eventSession.key} board annotation at init failed: ${err.message}`, {
            level: "warn",
          });
        }
      }
      // TP-0417 · P2 / TP-0418 · P3 / TP-0666 — one normalized usage event per
      // runtime report. The adapter says whether the reading is cumulative
      // (Claude/Codex/Antigravity) or per message (Pi); the accumulator applies
      // it immediately in memory and flushes to `sessions.state.json` and the
      // board session on a throttled cadence while the turn runs, with the
      // terminal close carrying the final settled snapshot. A changed native
      // id restarts the counters **before** the values land, the same order the
      // `init` branch uses.
      if (event.type === "usage") applyUsageEvent(eventSession, event);
      if (event.type === "subagent" && typeof event.subagentId === "string") {
        // A card session owns its whole card; it spawns nothing. The director
        // lane's lens children are one-shot and untracked (ADR 0036), so this
        // event is legacy state worth a line only.
        log(
          `session: ${eventSession.key} reported a subagent ${event.subagentId} — no card session spawns one`,
        );
      }
      // TP-0419 — one structured skill load from the runtime (a Skill
      // invocation, a slash command, or a read of a `SKILL.md` body). The pool
      // resolves a path through the catalog and aggregates by name; nothing is
      // inferred from prose, and a failed call never reaches here.
      if (event.type === "skill") recordSkillEvidence(eventSession, event);
    }
    if (event.type === "assistant" && typeof event.text === "string" && event.text !== "") {
      if (eventSession !== null) {
        const full =
          typeof event.fullText === "string" && event.fullText.trim() !== ""
            ? event.fullText
            : event.text;
        if (full.trim() !== "") {
          eventSession.lastAssistantText = full.trim().slice(0, 8_000);
        }
      }
      log(`session: ${eventSession?.key ?? event.sessionId ?? "?"} assistant: ${event.text.slice(0, 200)}`);
    }
  }

  function writeLedgerState(options = {}) {
    if (enospcCircuit.open && options.fromProbe !== true) {
      ledgerDirty = true;
      return false;
    }
    const written = writeLedger(stateDir, ledger, storeOpts);
    if (!written.ok) {
      ledgerDirty = true;
      lastLedgerWriteEnospc = isEnospcError(written);
      if (options.suppressFailureLog !== true) {
        log(`session: could not write ledger: ${written.error}`, {
          level: "error",
          code: written.code ?? null,
        });
      }
      if (lastLedgerWriteEnospc && options.fromProbe !== true) {
        openEnospcCircuit({
          reason: written.error,
          code: written.code ?? "ENOSPC",
          source: "subagents.state.json",
        });
      }
      return false;
    }
    ledgerDirty = false;
    lastLedgerWriteEnospc = false;
    return true;
  }

  /**
   * Close the card's older generations. A rework keeps the records: the pool
   * still needs the previous round's transcript to replay when the live process
   * is gone, and the identity fields are what a carry validates.
   */
  async function closeOlderWorkerGenerations(card, round, { keepRecords = false } = {}) {
    for (const entry of [...sessions.values()]) {
      if (!isWorkerKey(entry.key)) continue;
      // TP-0275 — a job between claim and its send has not set `busy` yet; its
      // in-flight key is the guard that keeps this generation alive.
      if (inFlightKeys.has(entry.key)) continue;
      const parsed = parseWorkerKey(entry.key);
      if (parsed === null || parsed.card !== card || parsed.round >= round) continue;
      await closeEntry(entry, { dropSession: !keepRecords });
    }
  }

  /**
   * Move a live worker entry from the rejected round's key to this round's,
   * in place: no spawn, no re-brief. The native conversation and the worktree
   * are already the right ones, so only the pool's identity changes.
   *
   * @param {object} entry @param {object} row
   * @param {{cwd: string, workspaceCreatedAt?: string|null}} options
   * @returns {{ok: true, key: string} | {ok: false, deferred?: boolean, reason: string}}
   */
  async function rekeyWorkerEntry(entry, row, options = {}) {
    const newKey = workerKey(row.card, roundOf(row));
    if (newKey === entry.key) return { ok: false, reason: "already the current round" };
    if (entry.role === "reviewer") return { ok: false, reason: "a review is not a rework" };
    if (entry.busy === true) return { ok: false, deferred: true, reason: "the session is still running" };
    if (entry.handle?.closed === true) return { ok: false, reason: "the native session is closed" };
    const stored = state.projects?.[entry.key] ?? {};
    const verdict = planWorkerCarry(
      {
        card: entry.worker?.card ?? stored.card,
        agent: entry.worker?.agent ?? stored.agent,
        actorKind: entry.actorKind ?? stored.actorKind,
        requestedModel:
          entry.worker?.requestedModel !== undefined
            ? entry.worker.requestedModel
            : (stored.requestedModel ?? null),
        worktree: entry.worker?.worktree ?? entry.cwd,
        workspace_created_at:
          entry.worker?.workspace_created_at ?? stored.workspace_created_at ?? null,
        blocked: entry.worker?.blocked === true || stored.blocked === true,
        worktree_gone: entry.worker?.worktree_gone === true || stored.worktree_gone === true,
      },
      {
        card: row.card,
        agent: row.agent,
        actorKind: row.actor_kind ?? entry.actorKind,
        requestedModel: row.requested_model ?? null,
        worktree: options.cwd,
        workspaceCreatedAt: options.workspaceCreatedAt ?? null,
      },
    );
    if (!verdict.ok) return { ok: false, reason: verdict.reason };

    const oldKey = entry.key;
    // TP-0847: never overwrite an existing live entry at `newKey` without
    // checking busy state and closing an idle conflict via `closeEntry`.
    const conflict = sessions.get(newKey);
    if (conflict !== undefined && conflict !== entry) {
      const conflictBusy =
        conflict.busy === true ||
        inFlightKeys.has(newKey) ||
        conflict.worker?.status === SESSION_STATUS.RUNNING;
      if (conflictBusy) {
        return { ok: false, deferred: true, reason: "target round session is still running" };
      }
      await closeEntry(conflict, { dropSession: false });
      if (sessions.get(oldKey) !== entry || entry.busy === true || entry.handle?.closed === true) {
        return { ok: false, reason: "source session changed while closing conflicting target" };
      }
      if (sessions.has(newKey)) {
        return { ok: false, deferred: true, reason: "target round session reappeared during rekey" };
      }
    }

    sessions.delete(oldKey);
    entry.key = newKey;
    entry.worker.card = row.card;
    entry.worker.round = roundOf(row);
    entry.worker.queueId = row.id ?? entry.worker.queueId;
    entry.worker.project = row.project ?? entry.worker.project;
    entry.worker.projectDir = row.project_dir ?? entry.worker.projectDir;
    entry.worker.agentRole = row.agent_role ?? entry.worker.agentRole;
    entry.worker.agent = row.agent ?? entry.worker.agent;
    if (row.routing_rule_id !== undefined) entry.worker.routingRuleId = row.routing_rule_id;
    if (row.routing_reason !== undefined) entry.worker.routingReason = row.routing_reason;
    entry.worker.generation = Number(entry.worker.generation ?? 1) + 1;
    entry.worker.planMode = "resume";
    entry.worker.resumeState = "rekeyed_rework";
    entry.worker.reason = verdict.reason;
    entry.worker.status = "idle";
    entry.worker.transcriptPath = transcriptFile(stateDir, newKey);
    entry.worker.lastResumeAt = nowIso(now);
    entry.worker.lastUsedAt = nowIso(now);
    // A running session's max-age clock is per generation: leaving the old
    // start would let `evictIdle` retire a conversation that just continued.
    entry.startedAt = nowIso(now);
    entry.lastUsedAt = nowIso(now);
    entry.fresh = false;
    // Rewrite the pool's own keying and leave no earlier-round record, while
    // preserving any leaked tombstone from a conflict close under `leaked:...`.
    preserveLeakedRecord(state.projects, newKey, entry.handle?.pid ?? null);
    preserveLeakedRecord(state.projects, oldKey, entry.handle?.pid ?? null);
    moveWorkerTranscript(stateDir, oldKey, newKey);
    sessions.set(newKey, entry);
    delete state.projects[oldKey];
    dropOlderWorkerRecords(stateDir, state.projects, row.card, roundOf(row));
    persistState();
    log(`session: rekeyed ${oldKey} → ${newKey} — same conversation and workspace`);
    return { ok: true, key: newKey };
  }

  /**
   * Persist a `leaked: true` tombstone for an entry whose child process could
   * not be confirmed exited (close error, live survivor, or close timeout).
   * Never clobbers a newer replacement entry occupying `sessions.get(entry.key)`.
   */
  function persistLeakedEntryTombstone(
    entry,
    {
      dropSession = true,
      reason = "child process still alive after close",
      closeDurationMs = 0,
      closeErrorCode = null,
      stored = undefined,
      pid = undefined,
      pidStart = undefined,
      replaced = false,
    } = {},
  ) {
    const prev = stored !== undefined ? stored : state.projects?.[entry.key];
    const resolvedPid =
      pid !== undefined
        ? pid
        : (() => {
            const raw = entry.handle?.pid ?? prev?.pid ?? null;
            return Number.isInteger(raw) && raw > 1 ? raw : null;
          })();
    const resolvedPidStart =
      pidStart !== undefined
        ? pidStart
        : resolvedPid !== null
          ? (startTokenFor(entry, resolvedPid) ?? prev?.pidStart ?? null)
          : null;

    log(
      `session: close ${entry.key} failed: ${reason} (pid=${resolvedPid ?? UNKNOWN_VALUE}, method=leaked, duration=${closeDurationMs}ms)`,
      {
        level: "error",
        event: "session_close_leaked",
        key: entry.key,
        pid: resolvedPid,
        pidStart: resolvedPidStart,
        closeMethod: "leaked",
        closeDurationMs,
        dropSession,
        ...(closeErrorCode ? { code: closeErrorCode } : {}),
      },
    );
    if (dropSession && !replaced) {
      try {
        rmSync(transcriptFile(stateDir, entry.key), { force: true });
      } catch {
        // The transcript is best-effort state; a failed unlink must not block.
      }
    }
    const baseRecord =
      prev !== undefined && !replaced
        ? { ...prev }
        : {
            ...(isWorkerKey(entry.key) ? { kind: "worker-session" } : {}),
            actorKind: entry.actorKind ?? opts.actorKind ?? "claude",
            cwd: entry.cwd ?? null,
            ...(entry.worker?.worktree ? { worktree: entry.worker.worktree } : {}),
            ...(entry.worker?.card ? { card: entry.worker.card } : {}),
          };
    const poisonedSessions =
      !dropSession && !replaced && isWorkerKey(entry.key)
        ? mergePoisonedSessions(prev?.poisonedSessions, entry.worker?.poisonedSessions)
        : undefined;
    const rawSessionId = effectiveEntrySessionId(entry);
    const safeSessionId =
      dropSession || replaced
        ? null
        : poisonedSessions !== undefined && isPoisonedSession(poisonedSessions, rawSessionId)
          ? null
          : rawSessionId;
    const record = {
      ...baseRecord,
      sessionId: safeSessionId,
      pid: resolvedPid,
      pidStart: resolvedPidStart,
      leaked: true,
      leakedAt: nowIso(now),
      closeMethod: "leaked",
      closeDurationMs,
      lastCloseError: reason,
      closedAt: nowIso(now),
      ...(dropSession || replaced ? { dropped: true } : {}),
      ...(replaced ? { originalKey: entry.key } : {}),
      ...(isWorkerKey(entry.key) && !dropSession && !replaced
        ? {
            status: "idle",
            poisonedSessions,
            needsReplay: entry.worker?.needsReplay === true || prev?.needsReplay === true,
          }
        : {}),
    };
    if (replaced) {
      if (resolvedPid !== null && resolvedPid !== process.pid) {
        const leakKey = entry.key.startsWith("leaked:")
          ? entry.key
          : `leaked:${entry.key}:${resolvedPid}`;
        state.projects[leakKey] = record;
      }
    } else {
      state.projects[entry.key] = record;
    }
    persistState();
    return { pid: resolvedPid, pidStart: resolvedPidStart };
  }

  /**
   * Mark an entry whose bounded close timed out as `leaked: true` and remove it
   * from `sessions` without losing its `pid`/`pidStart` tombstone.
   */
  function markEntryLeaked(entry, { dropSession = true, reason = "session close timed out" } = {}) {
    if (entry === null || entry === undefined) return;
    const replaced = sessions.has(entry.key) && sessions.get(entry.key) !== entry;
    if (sessions.get(entry.key) === entry) {
      sessions.delete(entry.key);
    }
    persistLeakedEntryTombstone(entry, { dropSession, reason, replaced });
  }

  async function closeEntry(entry, { dropSession = false, boardStatus = SESSION_STATUS.CLOSED, analytics } = {}) {
    await drainSessionPin(entry);
    await drainBoardSessionSync(entry);
    closeBoardSession(entry, boardStatus, analytics);
    const stored = state.projects?.[entry.key];
    const rawPid = entry.handle?.pid ?? stored?.pid ?? null;
    const pid = Number.isInteger(rawPid) && rawPid > 1 ? rawPid : null;
    const pidStart =
      pid !== null ? (startTokenFor(entry, pid) ?? stored?.pidStart ?? null) : null;
    const closeStartedAt = Date.now();
    let closeResult = null;
    let closeError = null;
    try {
      closeResult = await entry.handle.close();
    } catch (err) {
      closeError = err;
    }
    const closeDurationMs = Math.max(0, Date.now() - closeStartedAt);
    const sharedProcess =
      entry.handle?.ownsProcess === false || closeResult?.sharedProcess === true;
    let confirmedExited;
    if (closeError !== null) {
      confirmedExited = false;
    } else if (sharedProcess) {
      confirmedExited = true;
    } else if (entry.handle?.exited === false) {
      confirmedExited = false;
    } else if (pid !== null && pid !== process.pid) {
      confirmedExited = !pidMatches(pid, pidStart, { isAlive, startToken: getStartToken });
    } else {
      confirmedExited = true;
    }
    const closeMethod = !confirmedExited
      ? "leaked"
      : closeResult?.method === "clean" ||
          closeResult?.method === "sigterm" ||
          closeResult?.method === "sigkill"
        ? closeResult.method
        : "clean";

    const replaced = sessions.has(entry.key) && sessions.get(entry.key) !== entry;
    if (sessions.get(entry.key) === entry) {
      sessions.delete(entry.key);
    }

    if (!confirmedExited) {
      const reason = closeError?.message ?? "child process still alive after close";
      recordPersistedRetiredToken(entry, pid);
      persistLeakedEntryTombstone(entry, {
        dropSession,
        reason,
        closeDurationMs,
        closeErrorCode: closeError?.code ?? null,
        stored,
        pid,
        pidStart,
        replaced,
      });
      return { ok: false, leaked: true, method: "leaked", durationMs: closeDurationMs, pid };
    }

    recordPersistedRetiredToken(entry, pid);
    log(`session: closed ${entry.key} (method=${closeMethod}, duration=${closeDurationMs}ms)`, {
      level: closeMethod === "sigkill" ? "warn" : "info",
      event: "session_close_completed",
      key: entry.key,
      pid,
      closeMethod,
      closeDurationMs,
      dropSession,
    });

    if (replaced) {
      persistState();
      return { ok: true, leaked: false, method: closeMethod, durationMs: closeDurationMs, pid };
    }

    if (dropSession) {
      delete state.projects[entry.key];
      // TP-0125 — dropping a session is also dropping its transcript, at once.
      // Waiting for the next `planWorkerOpen` leaves the old conversation
      // readable while the next claim is already racing to open fresh.
      try {
        rmSync(transcriptFile(stateDir, entry.key), { force: true });
      } catch {
        // The transcript is best-effort state; a failed unlink must not block.
      }
    } else if (state.projects?.[entry.key] !== undefined) {
      const poisonedSessions = isWorkerKey(entry.key)
        ? mergePoisonedSessions(
            state.projects[entry.key].poisonedSessions,
            entry.worker?.poisonedSessions,
          )
        : undefined;
      const rawSessionId = effectiveEntrySessionId(entry);
      const safeSessionId =
        poisonedSessions !== undefined && isPoisonedSession(poisonedSessions, rawSessionId)
          ? null
          : rawSessionId;
      state.projects[entry.key] = {
        ...state.projects[entry.key],
        sessionId: safeSessionId,
        pid: null,
        pidStart: null,
        leaked: false,
        closeMethod,
        closeDurationMs,
        closedAt: nowIso(now),
        // A closed conversation is not running. Without this a mid-turn snapshot
        // (`status:"running"`) keeps the card out of the stale re-claim.
        ...(isWorkerKey(entry.key)
          ? {
              status: entry.worker?.status === "stale" ? "stale" : "idle",
              ...(entry.worker?.blocked === true ? { blocked: true } : {}),
              ...(entry.worker?.lastError !== undefined ? { lastError: entry.worker.lastError } : {}),
              poisonedSessions,
              needsReplay:
                entry.worker?.needsReplay === true || state.projects[entry.key].needsReplay === true,
            }
          : {}),
      };
    }
    persistState();
    return { ok: true, leaked: false, method: closeMethod, durationMs: closeDurationMs, pid };
  }

  /**
   * A card session's stable board segment: one row per card per lane, across
   * rounds. The reviewer's row names the round it audits, not the review card's
   * own delivery round.
   */
  const {
    sessionTelemetryOf,
    beginTurnTelemetry,
    sampleActiveTurnDuration,
    syncLiveTurnTelemetry,
    finishTurnTelemetry,
    drainBoardSessionSync,
    recordSkillEvidence,
    applyUsageEvent,
    registerBoardSession,
    annotateBoardSession,
    settleAnalytics,
    closeBoardSession,
    reconcileBoardSessions,
  } = createSessionTelemetry({
    opts,
    stateDir,
    kindHome,
    sessions,
    boardSession,
    isAlive,
    now,
    log,
    persistState,
  });

  /**
   * TP-0125 — a claim-cycle exit is a new attempt: the stored worker session
   * and its transcript are gone, so the next `planWorkerOpen` returns `fresh`.
   *
   * This must run even when there is no live entry (`abortEntry` may be too
   * late to own the handle, and a card can be released while its turn is
   * between processes). Deleting only one of the record and the transcript is
   * the bug the plan calls out: `planWorkerOpen` reads the record, replay reads
   * the transcript.
   *
   * @param {string|null|undefined} key a `worker:<card>:r<round>` key
   */
  async function forgetSession(key) {
    if (typeof key !== "string" || key === "") return;
    const liveEntry = sessions.get(key);
    if (liveEntry !== undefined) {
      await closeEntry(liveEntry, { dropSession: true }).catch((err) => {
        markEntryLeaked(liveEntry, {
          dropSession: true,
          reason: err?.message ?? String(err),
        });
      });
      return;
    }
    const existing = state.projects?.[key];
    if (existing !== undefined) {
      const pid = Number(existing?.pid);
      const pidStart =
        typeof existing?.pidStart === "string" && existing.pidStart !== ""
          ? existing.pidStart
          : null;
      const isShared = existing?.sharedProcess === true || existing?.ownsProcess === false;
      const hasSafePid = Number.isInteger(pid) && pid > 1 && pid !== process.pid;
      const livePersistedChild =
        hasSafePid &&
        !isShared &&
        pidMatches(pid, pidStart, { isAlive, startToken: getStartToken });
      if ((existing?.leaked === true && hasSafePid) || livePersistedChild) {
        state.projects[key] = {
          ...existing,
          sessionId: null,
          dropped: true,
          leaked: true,
          leakedAt: existing.leakedAt ?? nowIso(now),
          closedAt: existing.closedAt ?? nowIso(now),
          closeMethod: existing.closeMethod ?? "leaked",
          lastCloseError:
            existing.lastCloseError ??
            "session forgotten without live handle while child process remained alive",
        };
      } else {
        delete state.projects[key];
      }
    }
    try {
      rmSync(transcriptFile(stateDir, key), { force: true });
    } catch {
      // The transcript is best-effort state; a failed unlink must not block.
    }
    persistState();
  }

  /**
   * Record one interrupted turn in the ledger. `interrupted` is already part of
   * the ledger's vocabulary; without the row an interruption is invisible in
   * `taskctl doctor` and in the reconcile trail.
   */
  const {
    recordInterrupt,
    abortEntry,
    settleInterrupted,
    drainInterrupts,
    drainDeliveries,
    drainSupplements,
    reconcileSupplements,
  } = createSessionDrains({
    opts,
    stateDir,
    sessions,
    now,
    log,
    isAlive,
    revalidateCard,
    getLedger: () => ledger,
    setLedger: (next) => {
      ledger = next;
    },
    writeLedgerState,
    persistState,
    markRowInterrupted,
    clearRowInterrupted,
    forgetSession,
    closeEntry,
    markEntryLeaked,
    closeBoardSession,
    settleAnalytics,
    boardSession,
    fs: storeFs,
  });

  /**
   * Take one whole-host CPU reading and say whether new turns are paused.
   *
   * Called once per planning pass and once per question-routing pass. `null`
   * (an unreadable reading) opens the gate: a failed measurement must never
   * stop the board. Transitions are `info`; a pass that is merely still paused
   * is `debug`, so a long pause leaves two informative lines, not a flood. The
   * gate only stops *starting* a turn — in-flight turns, settlements,
   * interrupts and recovery are untouched.
   *
   * @param {number} pendingRows rows still waiting to dispatch, for the report
   * @returns {boolean} true when no new turn may start
   */
  function cpuGatePaused(pendingRows) {
    const cpuPausePct = getCpuPausePct();
    const usage = cpuSampler.sample();
    const usageText = usage === null ? UNKNOWN_VALUE : `${Math.round(usage)}%`;
    const paused = usage !== null && usage >= cpuPausePct;
    if (!paused) {
      if (cpuPausedSince !== null) {
        const pausedMs = Math.max(0, now() - cpuPausedSince);
        cpuPausedSince = null;
        log(
          `session: cpu gate resumed (usage ${usageText} < ${cpuPausePct}%) — ` +
            `dispatching again (paused_ms ${pausedMs}, ${pendingRows} row(s) pending)`,
        );
      }
      return false;
    }
    if (cpuPausedSince === null) {
      cpuPausedSince = now();
      log(
        `session: cpu gate paused (usage ${usageText} >= ${cpuPausePct}%, ` +
          `window ${CPU_SAMPLE_WINDOW_MS / 1000}s) — no new sessions`,
      );
    } else {
      log(
        `session: cpu gate held (usage ${usageText} >= ${cpuPausePct}%) — ` +
          `${pendingRows} row(s) pending, ${Math.max(0, now() - cpuPausedSince)}ms paused`,
        { level: "debug" },
      );
    }
    return true;
  }

  /**
   * TP-0828 — host disk low-water hysteresis gate. Mirrors `cpuGatePaused`:
   * only blocks *starting* new sessions/turns; in-flight turns, settlements,
   * `pendingSettlements` replay, interrupts, and recovery are untouched.
   *
   * @param {number} pendingRows
   * @returns {boolean}
   */
  function diskGatePaused(pendingRows) {
    const pauseFreeGb = getDiskPauseFreeGb();
    const rawResumeFreeGb = getDiskResumeFreeGb();
    const resumeFreeGb = pauseFreeGb > 0 ? Math.max(pauseFreeGb, rawResumeFreeGb) : rawResumeFreeGb;
    const verdict = checkDiskGate({
      stateDir,
      pauseFreeGb,
      resumeFreeGb,
      readFreeGb: readDiskFree,
      previouslyPaused: diskPausedSince !== null,
      enospcOpen: enospcCircuit.open,
      persist: !enospcCircuit.open,
      now,
    });
    lastDiskGate = verdict;
    const freeText = verdict.freeGb === null ? UNKNOWN_VALUE : `${verdict.freeGb}GB`;
    if (!verdict.paused) {
      if (diskPausedSince !== null || verdict.transition === "resumed") {
        const pausedMs = diskPausedSince === null ? 0 : Math.max(0, now() - diskPausedSince);
        diskPausedSince = null;
        log(
          `session: disk gate resumed (free ${freeText} >= ${verdict.resumeFreeGb}GB) — ` +
            `dispatching again (paused_ms ${pausedMs}, ${pendingRows} row(s) pending)`,
          {
            level: "info",
            event: "disk_gate_resumed",
            freeGb: verdict.freeGb,
            pauseFreeGb: verdict.pauseFreeGb,
            resumeFreeGb: verdict.resumeFreeGb,
            pausedMs,
          },
        );
      }
      return false;
    }
    if (diskPausedSince === null) {
      diskPausedSince = now();
      log(
        `session: disk gate paused (free ${freeText} < ${verdict.pauseFreeGb}GB, ` +
          `resume >= ${verdict.resumeFreeGb}GB) — no new sessions`,
        {
          level: "warn",
          event: "disk_gate_paused",
          freeGb: verdict.freeGb,
          pauseFreeGb: verdict.pauseFreeGb,
          resumeFreeGb: verdict.resumeFreeGb,
        },
      );
    } else {
      log(
        `session: disk gate held (free ${freeText}, resume >= ${verdict.resumeFreeGb}GB) — ` +
          `${pendingRows} row(s) pending, ${Math.max(0, now() - diskPausedSince)}ms paused`,
        { level: "debug", event: "disk_gate_held" },
      );
    }
    return true;
  }

  const { routeQuestions, routeQuestionsNow } = createQuestionLane({
    opts,
    stateDir,
    sessions,
    projectConcurrency: getProjectConcurrency,
    poolMax: getPoolMax,
    now,
    log,
    cpuGatePaused,
    diskGatePaused,
    ensureSession,
    closeEntry,
    ensureOpener,
    onEntryIdle: (entry) => maybeRecycleEntry(entry),
    questionOutcome,
    routeOutcome,
    triageOutcome,
    replanOutcome,
    checkpointOutcome,
    intakeOutcome,
    applyCheckpointEpoch,
    noteTriageFailed,
    holdEvolutionNoPlan,
    parkCard,
  });

  /**
   * Check whether a turn that exited `ok` actually delivered or asked on the board.
   * Returned once per turn so `card_turn` logs both `exit` and `delivered` and
   * `settleOneJob` does not re-read the board unnecessarily (TP-0854).
   */
  async function checkDeliveryAfterTurn(row, review) {
    if (revalidateCard === null) {
      return { delivered: true, liveStatus: null, checked: false, openQuestion: false };
    }
    const live = await revalidateCard({ card: row.card, row });
    const liveStatus =
      live?.ok === true && typeof live.status === "string" ? live.status : null;
    if (live?.ok !== true || live.status !== STATUS_IN_PROGRESS) {
      return { delivered: true, liveStatus, checked: true, openQuestion: false };
    }
    // TP-0862 — explicit hold-while-waiting (`heartbeat --waiting yes`):
    // while pulsed inside `HEARTBEAT_WAITING_STALE_MS` (30 min), the card is
    // intentionally holding and must NOT be classified as `agent_no_delivery`.
    // Only once the heartbeat expires past the threshold does the breaker trip.
    if (live.meta?.[HEARTBEAT_WAITING_META_KEY] === "yes") {
      const staleCheck = evaluateHeartbeatStale({
        heartbeatAt: live.heartbeat_at ?? null,
        claimedAt: live.claimed_at ?? null,
        rowClaimedAt: row?.claimedAt ?? null,
        startedAt: row?.startedAt ?? null,
        nowMs: now(),
        heartbeatStaleMs: HEARTBEAT_WAITING_STALE_MS,
      });
      if (staleCheck.stale !== true) {
        log(
          `session: ${review ? "review " : "worker "}${row.card} declared heartbeat waiting=yes — holding card (not agent_no_delivery)`,
          {
            level: "info",
            event: "heartbeat_waiting_hold",
            card: row.card,
            heartbeat_age_ms: staleCheck.ageMs,
          },
        );
        return { delivered: true, liveStatus, checked: true, openQuestion: false, waitingHold: true };
      }
      log(
        `session: ${review ? "review " : "worker "}${row.card} heartbeat waiting=yes expired (age=${staleCheck.ageMs}ms > ${HEARTBEAT_WAITING_STALE_MS}ms) — tripping breaker`,
        {
          level: "warn",
          event: "heartbeat_waiting_expired",
          card: row.card,
          heartbeat_age_ms: staleCheck.ageMs,
          threshold_ms: HEARTBEAT_WAITING_STALE_MS,
        },
      );
      return { delivered: false, liveStatus, checked: true, openQuestion: false, waitingExpired: true };
    }
    if (review) {
      return { delivered: false, liveStatus, checked: true, openQuestion: false };
    }
    const question =
      readOpenQuestion === null ? null : await readOpenQuestion({ card: row.card, row });
    if (question === null || question.ok !== true) {
      log(
        `session: worker ${row.card} stayed in_progress and its question state is ` +
          `${question === null ? "not injected" : "unreadable"} — handoff closed`,
        { level: "warn" },
      );
      return { delivered: true, liveStatus, checked: true, openQuestion: false };
    }
    if (question.open === true) {
      log(`session: worker ${row.card} asked a question and held — handoff closed`);
      return { delivered: true, liveStatus, checked: true, openQuestion: true };
    }
    return { delivered: false, liveStatus, checked: true, openQuestion: false };
  }

  /**
   * Plan one dispatch pass: recover, read the queue, open sessions, claim and
   * hand each job to a concurrently started send. Returns as soon as every send
   * has been started; the turns settle elsewhere.
   *
   * @returns {Promise<{ok: boolean, error?: string, jobs: object[], sends: Promise<unknown>[]}>}
   */
  async function planCards() {
    if (enospcCircuit.open) {
      return { ok: true, jobs: [], sends: [] };
    }
    const workerRecords = readWorkerSessions(stateDir).workers;
    const recovered = recoverStaleCards(stateDir, {
      isAlive,
      now: now(),
      maxAgeMs: STALE_CLAIM_FALLBACK_MS,
      // A live orphan's claim is re-pointed at this pool, not at a dead pid.
      poolPid: process.pid,
      // A worker with a durable record is recovered by `recoverWorkerSessions`
      // and resumed; requeueing it here would put a second worker on the card.
      isResumableWorker: (row) =>
        typeof row?.worker_key === "string" &&
        row.worker_key !== "" &&
        workerRecords[row.worker_key] !== undefined &&
        workerRecords[row.worker_key].blocked !== true,
      ...storeOpts,
    });
    if (recovered.ok === false && isEnospcError(recovered)) {
      openEnospcCircuit({ reason: recovered.error, code: recovered.code ?? "ENOSPC", source: "recoverStaleCards" });
      return { ok: true, jobs: [], sends: [] };
    }
    // A silent requeue hides a dead worker; one line, only when something moved.
    if (recovered.recovered > 0) {
      log(`session: recovered ${recovered.recovered} stale claim(s)`, { level: "debug" });
    }
    if (recovered.reowned > 0) {
      log(`session: re-owned ${recovered.reowned} live orphan claim(s)`, { level: "debug" });
    }
    // A row the stale-claim recovery failed has no owner and no pending handoff:
    // leaving the card in_progress would strand it with no loop process behind it.
    for (const failed of recovered.failedRows ?? []) {
      if (failed.card === "") continue;
      await holdCard(opts, log, failed.card, {
        code: DISPATCH_REJECT_REASON.STALE_CLAIM_EXHAUSTED,
        reason: "stale claim recovery exhausted its attempts",
        blockedReason: BLOCKED_REASON.RESOURCE,
      });
      log(`session: parked ${failed.card} after stale-claim recovery exhausted`, { level: "warn" });
    }
    // The queue is a work list, not a log: a terminal row is dropped after its
    // retention, and the board's card remains the durable record.
    const pruned = pruneCards(stateDir, { now: now(), ...storeOpts });
    if (pruned.ok === false && isEnospcError(pruned)) {
      openEnospcCircuit({ reason: pruned.error, code: pruned.code ?? "ENOSPC", source: "pruneCards" });
      return { ok: true, jobs: [], sends: [] };
    }
    retireLegacyDispatched(stateDir);
    let read = readCards(stateDir);
    if (read.error !== null) {
      log(`session: card queue unreadable: ${read.error}`);
      return { ok: false, error: read.error, jobs: [], sends: [] };
    }
    const pending = read.value.cards.filter((card) => card.status === QUEUE_STATUS.PENDING);
    // TP-0278 / TP-0828 — both host gates sit after recovery/prune and before
    // any session opens or any row is claimed: a paused pass leaves every row
    // `pending` with its counters untouched, and touches neither in-flight
    // turns nor the settlement chain.
    const cpuPaused = cpuGatePaused(pending.length);
    const diskPaused = diskGatePaused(pending.length);
    if (pending.length === 0) {
      return { ok: true, jobs: [], sends: [] };
    }
    // Question rows are routed by their own interval (routeQuestionsNow). Here
    // they only gate handoffs for the same worker card: a worker whose question
    // is still unsettled must not be re-prompted by a second handoff. A review
    // card never asks, so it is never gated on one.
    // A timed-out row waits out its backoff. Question rows are never filtered:
    // an unsettled question must keep blocking its card's handoff.
    const due = (row) => {
      const at = Date.parse(String(row.retry_at ?? ""));
      return Number.isNaN(at) || at <= now();
    };
    const questionRows = pending.filter(isQuestionRow);
    const handoffRows = pending.filter((row) => !isQuestionRow(row) && due(row));
    if (handoffRows.length === 0) {
      return { ok: true, jobs: [], sends: [] };
    }
    if (cpuPaused || diskPaused) {
      // Nothing is claimed and no session is opened; the rows wait here with
      // `attempts`/`recoveries` unchanged — a pause is not a failed attempt.
      return { ok: true, jobs: [], sends: [] };
    }
    const questionCards = new Set(questionRows.map((row) => String(row.card ?? "")));
    const groups = new Map();
    for (const card of handoffRows) {
      const dir = String(card.target_dir ?? "");
      if (!isUsableTargetDir(dir, { platform: opts?.platform })) {
        completeCards(stateDir, [card.id], { status: QUEUE_STATUS.FAILED, error: "target_dir missing or not absolute" });
        log(`session: card ${card.card} has no usable target_dir (${JSON.stringify(card.target_dir)}) — failed`);
        continue;
      }
      // Every card — review or worker — is its own top-level session, keyed by
      // card + round; the role skill loads when it opens. While a worker's
      // question row is open, the director lane owns the card; the handoff
      // waits one tick rather than racing a second writer.
      const review = String(card.role ?? ROLE_LANE.WORKER) === "reviewer";
      if (!review && questionCards.has(String(card.card ?? ""))) {
        log(`session: worker ${card.card} has an open question — leaving its handoff pending`);
        continue;
      }
      const key = typeof card.worker_key === "string" && card.worker_key !== ""
        ? card.worker_key
        : workerKey(card.card, roundOf(card));
      groups.set(key, {
        key,
        dir,
        lane: review ? "reviewer" : "worker-session",
        cards: [card],
      });
    }
    /**
     * Drop retried rows whose card already left the work state. Returns the
     * rows still worth dispatching, how many slots to give back, and the ids the
     * caller must release from the in-flight registry.
     */
    const revalidateBatch = async (cards) => {
      if (revalidateCard === null) return { batch: cards, dropped: 0, droppedIds: [] };
      const kept = [];
      const droppedIds = [];
      for (const card of cards) {
        // A first dispatch needs no re-check; a retry of either kind does.
        if (Number(card.attempts ?? 0) === 0 && Number(card.recoveries ?? 0) === 0) {
          kept.push(card);
          continue;
        }
        const live = await revalidateCard({ card: card.card, row: card });
        if (live?.ok === false) {
          requeueCards(stateDir, [card.id], {
            ...dispatchFenceOf(card),
            error: `redispatch check failed: ${live.error ?? UNKNOWN_VALUE}`,
          });
          droppedIds.push(card.id);
          log(`session: ${card.card} redispatch check failed — requeued`);
          continue;
        }
        if (live?.status !== STATUS_TODO && live?.status !== STATUS_IN_PROGRESS) {
          completeCards(stateDir, [card.id], {
            ...dispatchFenceOf(card),
            status: QUEUE_STATUS.DONE,
            error: `not re-dispatched: card is ${live?.status ?? UNKNOWN_VALUE}`,
          });
          droppedIds.push(card.id);
          log(
            `session: ${card.card} is ${live?.status ?? UNKNOWN_VALUE} — ` +
              "handoff completed without a re-dispatch",
          );
          continue;
        }
        kept.push(card);
      }
      return { batch: kept, dropped: droppedIds.length, droppedIds };
    };
    // The global cap is per tick, not per directory: planning is sequential and
    // the budget is fixed before any turn starts. A card session holds its slot
    // through its queue row — every turn is one card, so the processing rows
    // are the live sessions. `claimedByProject` keeps `--project-concurrency`
    // honest across a project's worktrees, whose turns overlap.
    const maxConcurrency = getMaxConcurrency();
    const processingRows = read.value.cards.filter(
      (row) => row.status === QUEUE_STATUS.PROCESSING && !isQuestionRow(row),
    ).length;
    let globalBudget = Math.max(0, maxConcurrency - processingRows);
    const claimedByProject = new Map();
    const jobs = [];
    for (const { key, dir, lane, cards } of groups.values()) {
      if (globalBudget === 0) {
        log(`session: global concurrency cap reached (${maxConcurrency}) — leaving ${cards.length} card(s) pending`);
        break;
      }
      // TP-0275 — planning no longer waits for the turns it just started, so a
      // card whose turn is in flight (any round, any queue row) must not get a
      // second one. This guard binds before the per-key `busy` check: an r1
      // turn in flight holds the card, not merely its worker key.
      if (cardInFlight(cards[0].card) || pendingSettlementCards().has(String(cards[0].card ?? ""))) {
        log(`session: card ${cards[0].card} has a turn in flight — leaving its handoff pending`);
        continue;
      }
      // A session that is still in a turn — including a worker holding on
      // `issue wait` — must not receive a second prompt. The queue row waits;
      // the director's release may have re-claimed the card in the meantime,
      // and `revalidateBatch` drops the row if the worker already moved it.
      {
        const existing = sessions.get(key);
        // `busy` is the in-process truth; the persisted status can lag a failed
        // turn and must not be used as a lock.
        if (existing?.busy === true) {
          log(`session: card ${cards[0].card} is still running — leaving its handoff pending`);
          continue;
        }
        // `meta.session_reset=yes` (`force_fresh === true`) must drop an idle live
        // session for the same key so `openWorkerSession` opens a fresh session
        // with the newly routed `(actor_kind, requested_model)`.
        if (existing !== undefined && cards[0].force_fresh === true) {
          await closeEntry(existing, { dropSession: true });
        }
      }
      // A rework continues the rejected round's live conversation in place: the
      // key moves to this round, nothing is spawned and the opener is skipped.
      // A busy entry is deferred untouched — a rekey must never interrupt an
      // in-flight turn, and `closeOlderWorkerGenerations` must not close it.
      if (lane !== "reviewer" && cards[0].rework === true && cards[0].force_fresh !== true) {
        const carryFrom = Number(cards[0].carry_from_round);
        const previous =
          Number.isInteger(carryFrom) && carryFrom > 0
            ? [...sessions.values()].find((candidate) => {
                const parsedPrevious = parseWorkerKey(candidate.key);
                return parsedPrevious?.card === cards[0].card && parsedPrevious.round === carryFrom;
              })
            : undefined;
        if (previous !== undefined) {
          const rekeyed = await rekeyWorkerEntry(previous, cards[0], {
            cwd: dir,
            workspaceCreatedAt: cards[0].workspace?.created_at ?? null,
          });
          if (rekeyed.deferred === true) {
            log(`session: rework ${cards[0].card} is still running — deferring the rekey`);
            continue;
          }
          if (
            rekeyed.ok !== true &&
            !/native session is closed|current round/.test(rekeyed.reason)
          ) {
            log(`session: rework ${cards[0].card} does not rekey: ${rekeyed.reason}`);
          }
        }
      }
      if (!sessions.has(key)) {
        const openCards = [...sessions.values()].filter((session) => isWorkerKey(session.key));
        if (openCards.length >= maxConcurrency) {
          const victim = openCards
            .filter((session) => session.busy !== true && session.worker?.status !== "running")
            .sort((a, b) => Date.parse(a.lastUsedAt) - Date.parse(b.lastUsedAt))[0];
          if (victim === undefined) {
            log(`session: card session cap reached (${maxConcurrency}) — leaving ${cards[0].card} pending`);
            continue;
          }
          await closeEntry(victim, { dropSession: false });
        }
      }
      {
        const parsed = parseWorkerKey(key);
        if (parsed !== null) {
          // A rework keeps the older record even when its live entry closes:
          // the record is the bounded replay source for the new session.
          await closeOlderWorkerGenerations(parsed.card, parsed.round, {
            keepRecords: cards[0].rework === true && cards[0].force_fresh !== true,
          });
        }
        // A parked session must become runnable again once a human has cleared
        // the hold. Without this the stored `blocked` flag outlives the board
        // state and every dispatch throws for ever.
        const stored = state.projects?.[key];
        if (stored?.blocked === true && revalidateCard !== null) {
          const live = await revalidateCard({ card: cards[0].card, row: cards[0] });
          if (live?.ok === true && (live.status === STATUS_TODO || live.status === STATUS_IN_PROGRESS)) {
            const staleEntry = sessions.get(key);
            if (staleEntry !== undefined && staleEntry.busy !== true && !inFlightKeys.has(key)) {
              await closeEntry(staleEntry, { dropSession: true });
            }
            delete state.projects[key];
            persistState();
            log(
              `session: card ${cards[0].card} was parked; the board cleared the hold — opening a fresh session`,
            );
          }
        }
      }
      // The role skill is part of the session's opening state, so the role is
      // selected before the session is opened: an inline host
      // (`developerInstructions`, `--append-system-prompt`) can only take the
      // skill at open time, not in a later message.
      const roleSet = loadRoles({
        home: opts.home,
        primaryKind: opts.actorKind,
        kindOrder: opts.kindOrder,
        explicitDir: opts.rolesDir ?? null,
      });
      for (const warning of roleSet.warnings) {
        if (loggedRoleWarnings.has(warning)) continue;
        loggedRoleWarnings.add(warning);
        log(`roles: ${warning}`);
      }
      const row = cards[0];
      // The card data states the lane; the assignee selects the role within it.
      // A review card never falls back to a different role.
      const role =
        lane === "reviewer"
          ? selectRole(roleSet, row.agent, "reviewer")
          : (selectRole(roleSet, row.agent, ROLE_LANE.WORKER) ?? selectWorkerRole(roleSet));
      const sessionKind = String(row.actor_kind ?? opts.actorKind ?? "claude");
      if (lane === "reviewer" && !READ_ONLY_DENY_KINDS.has(sessionKind) && !warnedReviewerDeny) {
        warnedReviewerDeny = true;
        log(
          `session: ${sessionKind} has no per-role tool surface — ` +
            "the reviewer's read-only boundary is prompt-only for this actor kind",
        );
      }
      const skillMode = skillModeFor(sessionKind);
      const files = role === null ? null : roleVariant(role, sessionKind);
      const skillReady = typeof files?.workflow === "string";
      const roleSkillPath = files?.skillDir ? join(files.skillDir, "SKILL.md") : null;
      const fingerprint = files?.skillDir ? skillFingerprint(files.skillDir) : null;
      // The attribution every write carries; the opener and the system prompt
      // are built from this one value so they cannot drift.
      const flags =
        `${row.agent ? `--agent ${row.agent} ` : ""}` + `--actor-kind=${sessionKind}`;
      const skill =
        role === null || !skillReady
          ? null
          : {
              path: roleSkillPath,
              fingerprint,
              // TP-0416 — the telemetry identity of the role skill: the skill's
              // own name and **how its body entered the context** (plan §3.5).
              // An inline host (`--append-system-prompt`, developerInstructions)
              // injects it; an opener host expands `/<name>` as the first turn.
              name: basename(files.skillDir),
              source: skillMode === "opener" ? "opener" : "host-inject",
              opener:
                skillMode === "opener"
                  ? {
                      command: `/${basename(files.skillDir)}`,
                      flags,
                      fingerprint,
                      skillPath: roleSkillPath,
                    }
                  : null,
              // The adapter receives this only when it loads the skill itself.
              skillPath: skillMode === "inline" ? roleSkillPath : null,
            };
      // The card context rides the system prompt, so it reaches the agent at
      // `openSession` time — before, and independent of, the opener's turn.
      // Read the selected platform's variant prompt first (ADR 0052) so a
      // secondary or fallback kind never inherits the primary kind's prompt.
      const systemPrompt = buildSessionSystemPrompt({
        staticPrompt: files?.systemPrompt ?? role?.systemPrompt ?? null,
        fallbackPrompt:
          lane === "reviewer" ? REVIEWER_SYSTEM_PROMPT_FALLBACK : WORKER_SYSTEM_PROMPT_FALLBACK,
        lane: lane === "reviewer" ? "reviewer" : ROLE_LANE.WORKER,
        skillLoaded: skill !== null && (skillMode === "opener" || skill.skillPath !== null),
        agent: row.agent ?? null,
        project: row.project ?? null,
        cardRef: String(row.card),
        cardPath: join(dir, cardFileRel(row.card)),
        planPath: join(dir, cardDirRel(row.card), "plan.md"),
        processDir: join(dir, cardDirRel(row.card)),
        flags,
        reviewRef: row.review_of ?? null,
        reviewPath: row.review_of ? join(dir, cardFileRel(row.review_of)) : null,
        reviewPlanPath: row.review_of ? join(dir, cardDirRel(row.review_of), "plan.md") : null,
        // A review row's `round` is the review card's own delivery round (1 for
        // a fresh review card); the audited round is `review_round`, and a
        // missing one stays null so the prompt omits `(round N)`.
        round: lane === "reviewer" ? (row.review_round ?? null) : (row.round ?? 1),
      });
      const openOptions = {
        cwd: dir,
        role: lane === "reviewer" ? "reviewer" : ROLE_LANE.WORKER,
        actorKind: cards[0].actor_kind ?? null,
        skillPath: skill?.skillPath ?? null,
        systemPrompt,
        worker: { row: cards[0], workspace: cards[0].workspace ?? null },
      };
      let entry;
      try {
        entry = await ensureSession(key, openOptions);
      } catch (err) {
        if (String(cards[0].role ?? ROLE_LANE.WORKER) === "reviewer") {
          // A review has no human to wake; a failed open is retried by the queue
          // on a later tick, and held at the row's attempt bound.
          await settleFailedHandoff(cards[0], true, err.message);
        } else {
          // An unrestorable worker session is not retried: the row fails and the
          // card is parked at once (docs/scheduling.md, "worker session
          // unrestorable"), never left `in_progress` for a stale recovery.
          completeCards(stateDir, [cards[0].id], { status: QUEUE_STATUS.FAILED, error: err.message });
          log(`session: worker ${cards[0].card} could not open a session: ${err.message} — failed`);
          parkCard(cards[0].card, err.message);
        }
        continue;
      }
      // A project's cards may run in several worktrees; the cap is on the
      // project, not on one directory. A row written before worktrees carries
      // no project and falls back to the directory it runs in. The processing
      // rows are the live card sessions (this tick claims after this read).
      const project = String(cards[0]?.project ?? cards[0]?.project_dir ?? dir);
      const projectLive =
        read.value.cards.filter(
          (row) =>
            row.status === QUEUE_STATUS.PROCESSING &&
            !isQuestionRow(row) &&
            String(row.project ?? row.project_dir ?? row.target_dir ?? "") === project,
        ).length + (claimedByProject.get(project) ?? 0);
      const projectConcurrency = getProjectConcurrency();
      const budget = Math.max(0, Math.min(globalBudget, projectConcurrency - projectLive));
      if (budget === 0) {
        log(`session: ${dir} is at its project concurrency cap — leaving ${cards.length} card(s) pending`);
        continue;
      }
      const claimed = claimCards(stateDir, {
        claimedBy: dir,
        pid: process.pid,
        limit: Math.min(budget, cards.length),
        // Claim exactly this group's rows. A first-come scan would let one
        // directory (or lane) take another's handoffs.
        ids: cards.map((card) => card.id),
        now: nowIso(now),
      });
      if (!claimed.ok || claimed.cards.length === 0) {
        if (!claimed.ok) log(`session: card claim failed: ${claimed.error}`);
        continue;
      }
      globalBudget -= claimed.cards.length;
      // TP-0275 — register the claim in-process before the first await below.
      // The next planner pass, `evictIdle` and `closeOlderWorkerGenerations`
      // read this registry, and the retry re-check may take a board round-trip.
      const claimTokens = new Map();
      for (const claimedRow of claimed.cards) {
        claimTokens.set(
          claimedRow.id,
          registerDispatch({
            rowId: claimedRow.id,
            key,
            card: claimedRow.card,
            startedAt: nowIso(now),
          }),
        );
      }
      try {
        // A retried handoff is re-checked against the board before it is sent:
        // the previous turn may have delivered (or a human may have moved the
        // card) after the turn that produced this retry had already been
        // interrupted.
        const revalidated = await revalidateBatch(claimed.cards);
        for (const id of revalidated.droppedIds) releaseDispatchToken(claimTokens.get(id));
        if (revalidated.dropped > 0) globalBudget += revalidated.dropped;
        const batch = revalidated.batch;
        if (batch.length === 0) continue;
        claimedByProject.set(project, (claimedByProject.get(project) ?? 0) + batch.length);
        if (
          skill !== null &&
          entry.fresh !== true &&
          typeof skill.fingerprint === "string" &&
          entry.openerFingerprint !== skill.fingerprint
        ) {
          await closeEntry(entry, { dropSession: true });
          entry = await ensureSession(key, openOptions);
        }
        jobs.push({
          key,
          dir,
          lane,
          entry,
          cards: batch,
          roleSet,
          skill,
          openOptions,
          tokens: batch.map((batchRow) => claimTokens.get(batchRow.id)),
        });
      } catch (err) {
        // A planning failure after the claim leaves no turn behind; the registry
        // must not keep the card or its key blocked for the pool's lifetime.
        // Earlier jobs of this pass have no send yet either — the sends start
        // after the loop — so their registrations go back too.
        for (const token of claimTokens.values()) releaseDispatchToken(token);
        for (const planned of jobs) {
          for (const token of planned.tokens ?? []) releaseDispatchToken(token);
        }
        throw err;
      }
    }

    // Fan out: each job owns a distinct card session, so no two sends share a
    // handle. Planning and claiming finished before the first send, so the
    // per-tick budget is fixed. Results are applied serially — the ledger and
    // the queue are single files.
    /**
     * Pulse the claimed card as its holder for the life of the turn.
     *
     * A 60-minute turn cannot beat the board's 10-minute fresh window from
     * inside the agent, so the loop writes the heartbeat itself. The pulse is
     * best-effort: a refusal stops it, and it never changes the turn's outcome.
     *
     * TP-0125 adds the refusal arm: a pulse refused because the card is no
     * longer in a claim-holding status (or because another actor now holds it)
     * is a claim-cycle exit the marker channel may have missed. The pulse is
     * the ≤5-minute backstop when no subscriber or workflow pass is installed.
     *
     * @param {{cards: object[], key?: string}} job the group's handoff
     * @returns {{stop: () => void}}
     */
    const startCardPulse = (job) => {
      const row = job?.cards?.[0] ?? null;
      const agent = typeof row?.agent === "string" ? row.agent.trim() : "";
      const card = String(row?.card ?? "");
      if (opts.dryRun || agent === "" || card === "") return { stop: () => {} };
      const every = Math.max(1, Number(opts.cardHeartbeatMs ?? CARD_HEARTBEAT_MS));
      let stopped = false;
      let inFlight = false;
      const poolSignal = poolAbortController.signal;
      const pulseAbort = new AbortController();
      const stop = () => {
        if (stopped) return;
        stopped = true;
        clearInterval(timer);
        poolSignal.removeEventListener("abort", onPoolAbort);
        pulseAbort.abort();
      };
      const onPoolAbort = () => stop();
      const timer = setInterval(() => {
        // One pulse at a time: a slow board must not stack calls, and one
        // refusal must be the end of the timer, not the first of several.
        if (stopped || inFlight) return;
        inFlight = true;
        const pulsePromise = runCliAsync(opts, agent, ["issue", "heartbeat", card], {
          actorKind: row.actor_kind ?? opts.actorKind,
          signal: pulseAbort.signal,
        });
        activeCardHeartbeats.add(pulsePromise);
        void pulsePromise
          .then((result) => {
            const key = typeof row.worker_key === "string" ? row.worker_key : job?.key ?? null;
            const entry = key === null ? undefined : sessions.get(key);
            if (result.ok === true) {
              if (entry !== undefined) {
                entry.lastCardHeartbeatAt = nowIso(now);
                persistState();
              }
              return;
            }
            stop();
            if (result.aborted === true) return;
            log(
              `session: card heartbeat for ${card} refused (${result.code ?? result.error ?? UNKNOWN_VALUE}) — pulse stopped`,
              { level: "debug" },
            );
            // The board's refusal is evidence about the claim: `details.status`
            // outside the claim cycle is an exit, and `EXECUTION_ACTIVE` means
            // another actor has taken the card while this turn runs (the
            // double-run the interrupt exists to prevent).
            const status = result.details?.status;
            const leftClaimCycle = typeof status === "string" && !holdsClaim(status);
            if (!leftClaimCycle && result.code !== ERROR_CODE.EXECUTION_ACTIVE) return;
            if (entry === undefined) return;
            void abortEntry(entry, row, null).catch((err) =>
              log(`session: could not interrupt ${card} after a refused pulse: ${err.message}`, {
                level: "warn",
              }),
            );
          })
          .finally(() => {
            activeCardHeartbeats.delete(pulsePromise);
            inFlight = false;
          });
      }, every);
      timer.unref?.();
      if (poolSignal.aborted) stop();
      else poolSignal.addEventListener("abort", onPoolAbort, { once: true });
      return { stop };
    };

    /**
     * Periodically flush live `active_ms` and accumulated mid-turn usage to
     * `sessions.state.json` and the board session row during a long turn.
     */
    const startTurnTelemetrySync = (job) => {
      const every = Math.max(1, Number(opts.telemetrySyncMs ?? TELEMETRY_SYNC_MS));
      let stopped = false;
      const stop = () => {
        if (stopped) return;
        stopped = true;
        clearInterval(timer);
      };
      const timer = setInterval(() => {
        if (stopped) return;
        const entry = job.entry;
        if (entry === undefined || entry === null || entry.busy !== true) return;
        syncLiveTurnTelemetry(entry, { minIntervalMs: Math.floor(every / 2) });
      }, every);
      timer.unref?.();
      return { stop };
    };

    const sendCardTurn = async (job, turnStartedAt = now()) => {
      const row = job.cards[0];
      const plan = job.entry.worker?.planMode ?? "fresh";
      // A rework is not a question-lane resume: its delta prompt is the answer,
      // and reading the human answer would make it look like a same-round retry.
      const rework = row.rework === true && row.force_fresh !== true;
      let answer = null;
      if (plan !== "fresh" && !rework) {
        const context = await readRedispatchContext(opts, row.card, log);
        answer = context.ok === true ? context.answer : null;
      }
      const run = async (entry, planMode, { skipOpener = false } = {}) => {
        entry.busy = true;
        entry.lastActivityAt = nowIso(now);
        entry.lastCardHeartbeatAt = null;
        entry.lastAssistantText = null;
        entry.turnToolsObserved = 0;
        entry.worker.queueId = row.id;
        entry.worker.dispatchGen = Number(row.dispatch_gen ?? 0);
        entry.worker.status = "running";
        persistState();
        try {
          // TP-0125 — the double check before the first byte: the row may have
          // been marked between the claim and this call. Never open a card
          // prompt for a card that already left its claim cycle.
          if (entry.interrupted === true || isRowInterrupted(row)) {
            return {
              ok: false,
              interrupted: true,
              error: "card left its claim cycle",
              sessionId: entry.sessionId,
              cwd: entry.cwd,
            };
          }
          // A closed handle answers every send with `session is closed`; sending
          // the card prompt into it would spend the row's attempt budget on a
          // dead pipe. Report it so the caller can open a fresh conversation.
          if (entry.handle?.closed === true) {
            return {
              ok: false,
              error: "session is closed",
              sessionId: entry.sessionId,
              cwd: entry.cwd,
            };
          }
          // The board row mirrors the turn: running while it is in flight and
          // closed/failed on every terminal branch below. The job names the role
          // skill this dispatch opened with.
          registerBoardSession(entry, row, job);
          beginTurnTelemetry(entry, turnStartedAt);
          let opened = { ok: true, sent: false };
          if (!skipOpener) {
            opened = await ensureOpener(
              entry,
              job.skill?.opener ?? null,
              job.skill?.fingerprint ?? null,
            );
            // The opener is optional: a timeout or a closed handle is transient.
            // Report it so the caller reopens a conversation instead of spending
            // the card's attempt on a turn it never received.
            if (
              opened.ok !== true &&
              (opened.timedOut === true ||
                isTransientTurnError(opened) ||
                entry.handle?.closed === true)
            ) {
              return {
                ok: false,
                error: opened.error ?? "session is closed",
                openerTimedOut: true,
                sessionId: entry.sessionId,
                cwd: entry.cwd,
              };
            }
          }
          // TP-0125 — the opener is an await; the marker may have arrived while
          // it ran. Check again before spending the card's prompt (and before
          // reopening a conversation for a card nobody holds any more).
          if (entry.interrupted === true || isRowInterrupted(row)) {
            return {
              ok: false,
              interrupted: true,
              error: "card left its claim cycle",
              sessionId: entry.sessionId,
              cwd: entry.cwd,
            };
          }
          // BM-08 — verify the triple dispatch fence `(id, dispatch_gen, dispatchedAt)`
          // right before starting the turn: a stale generation superseded during
          // earlier awaits (`revalidateBatch`, `ensureSession`, `ensureOpener`), or
          // a queue lock/IO failure that leaves the fence unverified (OWASP A10),
          // must fail closed and never start the turn.
          const fence = dispatchFenceOf(row);
          if (fence.expectedGeneration !== undefined) {
            const started = startCardDispatch(stateDir, row.id, {
              ...fence,
              now: nowIso(now),
            });
            if (started.started !== true) {
              const confirmedStale = started.ok === true;
              log(
                `session: ${row.card} ${confirmedStale ? "stale dispatch" : "dispatch start fence failed"} (gen ${fence.expectedGeneration}) refused before turn start (${started.reason})`,
                {
                  level: "warn",
                  event: confirmedStale ? "stale_dispatch_refused" : "dispatch_start_refused",
                  card: row.card,
                  gen: fence.expectedGeneration,
                  reason: started.reason,
                  ...(started.error ? { error: started.error } : {}),
                },
              );
              return {
                ok: false,
                interrupted: confirmedStale,
                staleDispatch: confirmedStale,
                startRefused: !confirmedStale,
                error: confirmedStale
                  ? `stale dispatch generation (${started.reason})`
                  : `dispatch start fence failed (${started.reason}${started.error ? `: ${started.error}` : ""})`,
                sessionId: entry.sessionId,
                cwd: entry.cwd,
              };
            }
          }
          const prompt =
            planMode === "replay"
              ? buildWorkerReplayPrompt({
                  row,
                  handoff: row.handoff,
                  reason: entry.worker?.reason,
                  answer,
                  transcript: readWorkerTranscript(stateDir, job.key),
                  nativeError: entry.worker?.lastError,
                  rework,
                })
              : planMode === "resume"
                ? rework
                  ? buildWorkerReworkPrompt({
                      row,
                      handoff: row.handoff,
                      carryFromRound: row.carry_from_round,
                    })
                  : buildWorkerResumePrompt({
                      row,
                      handoff: row.handoff,
                      reason: entry.worker?.reason,
                      answer,
                      sessionId: entry.sessionId,
                    })
                : buildWorkerDispatchPrompt({ row, handoff: row.handoff });
          // A skipped opener (the reopen path) reopens the conversation with the
          // same open options, so an inline host has already loaded the role
          // skill into the system prompt; repeating the path would only make the
          // agent read it a second time. A host with no injection point
          // (opener/none), or a skill path that no longer resolves, still needs
          // the pointer.
          const fallback =
            (skipOpener || opened.ok !== true) &&
            typeof job.skill?.path === "string" &&
            !isReadableFile(job.openOptions.skillPath)
              ? `Role skill: ${job.skill.path} — read it before acting.\n\n`
              : "";
          appendWorkerTurn(stateDir, job.key, { kind: "dispatch", text: `${planMode} ${row.card}` });
          // BM-09 — if the session already holds a native id (e.g. opened via
          // JSON-RPC `open()` or inherited), pin the empty slot asynchronously
          // before the turn runs; fill-empty-slot semantics prevent overwrite.
          const preTurnSid = effectiveEntrySessionId(entry);
          if (typeof preTurnSid === "string" && preTurnSid !== "") {
            pinEntrySessionAsync(entry, preTurnSid);
          }
          // No default wall-clock bound (ADR 0039); semantic watchdog bounds awake
          // idle silence vs tool-in-flight independently (BM-10 / TP-0583).
          const rawResult = await entry.handle.send(`${fallback}${prompt}`, {
            idleTimeoutMs: getTurnIdleMs(),
            toolTimeoutMs: getTurnToolMs(),
          });
          const observedEvents = Number(entry.turnToolsObserved ?? 0);
          let result = rawResult;
          if (rawResult !== null && typeof rawResult === "object") {
            const hasExplicitTools = Object.hasOwn(rawResult, "toolsObserved");
            if (hasExplicitTools) {
              const toolsObserved =
                typeof rawResult.toolsObserved === "number" &&
                Number.isInteger(rawResult.toolsObserved) &&
                rawResult.toolsObserved >= 0
                  ? Math.max(rawResult.toolsObserved, observedEvents)
                  : observedEvents > 0
                    ? observedEvents
                    : rawResult.toolsObserved;
              result = { ...rawResult, toolsObserved };
            } else if (observedEvents > 0) {
              // Only positive observed tool events prove side effects when the
              // adapter omitted `toolsObserved`; never synthesize `0` (fail closed).
              result = { ...rawResult, toolsObserved: observedEvents };
            }
            if (
              typeof rawResult.sessionId === "string" &&
              rawResult.sessionId !== "" &&
              rawResult.resumeMismatch !== true
            ) {
              pinEntrySessionAsync(entry, rawResult.sessionId);
            }
          }
          if (result?.ok === true && skipOpener === true) {
            // The reopened conversation holds the skill (the adapter loaded it
            // at open) or the card prompt pointed at it; either way record it as
            // loaded so this session's next retry does not spend another opener.
            markOpener(entry, job.skill?.opener?.fingerprint ?? null);
          }
          return result;
        } finally {
          // Claude only names its conversation on the first turn's `init`, so
          // the row's resume metadata is completed here, after the turn.
          annotateBoardSession(entry);
          entry.busy = false;
          entry.lastUsedAt = nowIso(now);
        }
      };
      // Normalize through the one seam that replaces a closed handle: a session
      // that died between ticks must not cost the card a turn. A timed-out
      // opener takes the same path — the opener holds the skill, not the card.
      let entry = await ensureSession(job.key, job.openOptions);
      job.entry = entry;
      let usedPlan = entry.worker?.planMode ?? plan;
      let reopened = false;
      const runTurn = async (current, planMode) => {
        const result = await run(current, planMode);
        if (
          (result?.error !== "session is closed" && result?.openerTimedOut !== true) ||
          reopened === true
        ) {
          return { result, current, planMode };
        }
        reopened = true;
        await closeEntry(current, { dropSession: true });
        const next = await ensureSession(job.key, job.openOptions);
        job.entry = next;
        const nextPlan = next.worker?.planMode ?? "fresh";
        return {
          result: await run(next, nextPlan, { skipOpener: true }),
          current: next,
          planMode: nextPlan,
        };
      };
      let turn = await runTurn(entry, usedPlan);
      entry = turn.current;
      usedPlan = turn.planMode;
      let outcome = turn.result;
      const wasResume = usedPlan === "resume";
      const kindPoolForProbe = getKindPool(entry.actorKind);
      const capResume = invokeResumeRejected(entry.handle);
      const probeResumeRejected =
        typeof kindPoolForProbe?.probeResumeRejected === "function"
          ? (res) => kindPoolForProbe.probeResumeRejected(res)
          : capResume.checked === true
            ? (res) =>
                res?.resumeMismatch === true || res?.resumeRejected === RESUME_REJECTED.REJECTED
                  ? RESUME_REJECTED.REJECTED
                  : capResume.verdict
            : null;
      const resumeRejected = resolveResumeRejected(outcome, {
        wasResume,
        probe: probeResumeRejected,
      });
      if (outcome !== null && typeof outcome === "object") {
        outcome = { ...outcome, resumeRejected };
      }
      const attemptedSessionId =
        entry.handle?.resumeId ??
        entry.resumeId ??
        entry.sessionId ??
        state.projects?.[job.key]?.sessionId ??
        null;
      if (resumeRejected === RESUME_REJECTED.REJECTED) {
        retireEntrySession(entry, attemptedSessionId, "resume_rejected");
        persistState();
      }
      let alreadyReran = false;
      const rerunGate = canInPlaceFreshRerun({
        wasResume,
        resumeRejected,
        toolsObserved: outcome?.toolsObserved,
        alreadyReran,
      });
      if (rerunGate.allowed === true) {
        alreadyReran = true;
        log(`session: ${job.key} resume rejected with tools=0 — retrying once in a fresh session`, {
          level: "info",
          event: "resume_in_place_fresh_rerun",
          card: row.card,
          retiredSessionId: attemptedSessionId,
        });
        await closeEntry(entry, { dropSession: false });
        entry = await openSession(job.key, {
          cwd: job.dir,
          role: job.lane === "reviewer" ? "reviewer" : ROLE_LANE.WORKER,
          skillPath: job.skill?.skillPath ?? null,
          // A replay opens a fresh native session; it needs the context again.
          systemPrompt: job.openOptions.systemPrompt ?? null,
          worker: { row, workspace: row.workspace ?? null, forceReplay: true },
        });
        job.entry = entry;
        turn = await runTurn(entry, "replay");
        entry = turn.current;
        usedPlan = turn.planMode;
        outcome = turn.result;
        entry.worker.resumeState = "resumed_by_replay";
        persistState();
      } else if (wasResume && outcome?.ok !== true && resumeRejected === RESUME_REJECTED.REJECTED) {
        log(
          `session: ${job.key} resume rejected but in-place fresh rerun denied (${rerunGate.reason}, tools=${String(outcome?.toolsObserved)})`,
          {
            level: "warn",
            event: "resume_in_place_rerun_denied",
            card: row.card,
            reason: rerunGate.reason,
            toolsObserved: outcome?.toolsObserved ?? null,
            retiredSessionId: attemptedSessionId,
          },
        );
        if (outcome !== null && typeof outcome === "object") {
          outcome = { ...outcome, inPlaceRerunDeniedReason: rerunGate.reason };
        }
      }
      return { outcome, plan: usedPlan, inPlaceReran: alreadyReran };
    };

    /**
     * TP-0585 — the advisory lock for the card's runtime directory, held from
     * dispatch until settle. Every card turn names a card and a working
     * directory (`<dir>/.meerkat/<card>/` is where the brief and the card's
     * process files live), so the target is well-defined for the worker,
     * reviewer and director lanes alike; a dispatch without either names no
     * dir and locks nothing.
     *
     * @param {{dir?: string, cards?: Array<{card?: unknown}>}} job
     * @returns {{release: () => boolean}|null}
     */
    function cardDirLockFor(job) {
      const row = job?.cards?.[0];
      if (typeof row?.card !== "string" || row.card === "") return null;
      if (typeof job?.dir !== "string" || job.dir === "") return null;
      const lock = acquireDirLock(join(job.dir, MEERKAT_PROCESS_DIR, taskDirName(row.card)));
      if (lock.acquired) return lock;
      log(
        `session: ${row.card} runtime dir is held elsewhere (${lock.reason}) — dispatching without the GC lock`,
        { level: "warn" },
      );
      return null;
    }

    const emitCardTurnLog = ({
      job,
      durationMs,
      exit,
      delivered,
      runtimeDurationMs = null,
      error = null,
      noDeliveryResume = false,
      pendingWork = false,
      subreason = null,
      lastTool = null,
      sessionExit = null,
    }) => {
      const outcome = exit === "ok" && delivered === false ? "no_delivery" : exit;
      const timing = {
        key: job.key,
        card: job.cards[0]?.card ?? null,
        duration_ms: durationMs,
        exit,
        delivered,
        outcome,
        ...(runtimeDurationMs === null ? {} : { runtime_duration_ms: runtimeDurationMs }),
        ...(error === null ? {} : { error }),
        ...(noDeliveryResume ? { no_delivery_resume: true } : {}),
        ...(pendingWork ? { pending_work: true } : {}),
        ...(subreason === null ? {} : { subreason }),
        ...(lastTool === null ? {} : { last_tool: formatLastToolSummary(lastTool) }),
        ...(sessionExit === null ? {} : { session_exit: sessionExit }),
      };
      log(
        `session: ${job.key} card turn finished in ${durationMs}ms (exit=${exit} delivered=${delivered})`,
        {
          // A claim-cycle exit is expected, not a failure (TP-0480); an exit=ok
          // turn that did not deliver is warned so it never reads as healthy ok.
          level: (exit === "ok" && delivered === true) || exit === "interrupted" ? "info" : "warn",
          event: "card_turn",
          ...timing,
        },
      );
    };

    const resolveSessionExitLabel = (turn, entry, extra = {}) => {
      if (extra.resumeRefusedClosed === true) return "exited_before_resume";
      if (typeof turn?.sessionExit === "string" && turn.sessionExit.trim() !== "") {
        return turn.sessionExit.trim();
      }
      const exitInfo = turn?.exitInfo ?? entry?.handle?.exitInfo ?? null;
      if (exitInfo && typeof exitInfo === "object") {
        if (typeof exitInfo.signal === "string" && exitInfo.signal !== "") {
          return `signal(${exitInfo.signal})`;
        }
        if (typeof exitInfo.code === "number" && Number.isFinite(exitInfo.code)) {
          return exitInfo.code === 0 ? "clean_exit(code=0)" : `exit(code=${exitInfo.code})`;
        }
      }
      if (entry?.handle?.exited === true) return "exited";
      if (entry?.handle?.closed === true) return SESSION_STATUS.CLOSED;
      if (turn?.ok === true) return "alive";
      if (typeof turn?.error === "string" && turn.error.trim() !== "") {
        return turn.error.replace(/\s+/g, " ").trim().slice(0, 120);
      }
      return UNKNOWN_VALUE;
    };

    const extractTurnDiagnostics = (turn, entry, fallbackAssistant = null, meta = {}) => {
      const assistantFromTurn =
        typeof turn?.lastAssistantText === "string" && turn.lastAssistantText.trim() !== ""
          ? turn.lastAssistantText.trim()
          : null;
      const assistantFromEntry =
        typeof entry?.lastAssistantText === "string" && entry.lastAssistantText.trim() !== ""
          ? entry.lastAssistantText.trim()
          : null;
      const assistantFromResult =
        typeof turn?.result === "string" && turn.result.trim() !== ""
          ? turn.result.trim()
          : null;
      const lastAssistantText =
        assistantFromTurn ?? assistantFromEntry ?? assistantFromResult ?? fallbackAssistant;
      const pendingBackgroundTasks = Array.isArray(turn?.pendingBackgroundTasks)
        ? turn.pendingBackgroundTasks
        : [];
      const pendingWork = turn?.pendingWork === true || pendingBackgroundTasks.length > 0;
      const lastTool =
        turn?.lastTool && typeof turn.lastTool === "object"
          ? turn.lastTool
          : (meta.fallbackLastTool ?? null);
      const exitInfo = turn?.exitInfo ?? entry?.handle?.exitInfo ?? null;
      const sessionExit = resolveSessionExitLabel(turn, entry, meta);
      const durationMs =
        Number.isFinite(Number(meta.durationMs)) && Number(meta.durationMs) >= 0
          ? Math.round(Number(meta.durationMs))
          : Number.isFinite(Number(turn?.turnDurationMs)) && Number(turn.turnDurationMs) >= 0
            ? Math.round(Number(turn.turnDurationMs))
            : null;
      const delivered = meta.delivered === true;
      const subreason = classifyNoDeliverySubreason({
        outcome: turn,
        error: meta.error ?? turn?.error ?? null,
        sessionExit,
        exitInfo,
        lastTool,
        lastAssistantText,
        exited: entry?.handle?.exited === true,
        closed: entry?.handle?.closed === true,
        resumeRefusedClosed: meta.resumeRefusedClosed === true,
      });
      return {
        lastAssistantText,
        pendingWork,
        pendingBackgroundTasks,
        lastTool,
        exitInfo,
        sessionExit,
        durationMs,
        delivered,
        subreason,
      };
    };

    // The pulse covers the opener and the card prompt, and is cleared whatever
    // path the turn takes.
    const sendCardJob = async (job) => {
      // TP-0585 — the loop holds the card's runtime dir advisory lock for the
      // whole turn: the runtime GC (runtime-gc.mjs) never reclaims a held dir,
      // and a dead pool's lock is released by the kernel, so the next round
      // sees the truth without any pid or age bookkeeping. A refusal means a
      // foreign loop process is running this card's turn: its holder protects
      // the dir, the board's EXECUTION_ACTIVE guard owns double dispatch, and
      // the turn proceeds unlocked (a warn line names the anomaly).
      const dirLock = cardDirLockFor(job);
      const pulse = startCardPulse(job);
      const telemetrySync = startTurnTelemetrySync(job);
      const row = job.cards[0];
      const review = job.lane === "reviewer";
      const startedAt = now();
      let exit = TURN_OUTCOME.FAILED;
      let delivered = false;
      let error = null;
      let loggedPrimary = false;
      // A runtime's own turn duration (Codex's `Turn.durationMs`): an optional
      // cross-check on the log line, never the duration source (TP-0418, plan §4.2.3).
      let runtimeDurationMs = null;
      try {
        const result = await sendCardTurn(job, startedAt);
        const turn = result?.outcome;
        // TP-0480 — a turn the pool stopped because the card left its claim
        // cycle is `interrupted`, not `failed`. The adapter's terminal error
        // (SIGINT's `error_during_execution`) is the exit's artifact; the exit's
        // own story is the claim-cycle exit, so neither the outcome nor the
        // line carries it.
        const interrupted = job.entry?.interrupted === true || isRowInterrupted(row);
        if (turn?.ok === true) exit = "ok";
        else if (turn?.interrupted === true || interrupted) exit = "interrupted";
        if (turn?.ok !== true && interrupted !== true && typeof turn?.error === "string") {
          error = turn.error;
        }
        if (Number.isInteger(turn?.runtimeDurationMs) && turn.runtimeDurationMs >= 0) {
          runtimeDurationMs = turn.runtimeDurationMs;
        }
        const primaryDurationMs = Math.max(0, now() - startedAt);
        let deliveryCheck = null;
        if (exit === "ok" && interrupted !== true) {
          deliveryCheck = await checkDeliveryAfterTurn(row, review);
          delivered = deliveryCheck.delivered === true;
        }
        const diag = extractTurnDiagnostics(turn, job.entry, null, {
          durationMs: primaryDurationMs,
          delivered,
          error,
        });
        emitCardTurnLog({
          job,
          durationMs: primaryDurationMs,
          exit,
          delivered,
          runtimeDurationMs,
          error,
          pendingWork: diag.pendingWork,
          subreason: exit === "ok" && delivered === false ? diag.subreason : null,
          lastTool: diag.lastTool,
          sessionExit: diag.sessionExit,
        });
        loggedPrimary = true;

        if (exit === "ok" && delivered === false && interrupted !== true) {
          const resumeLimit = getNoDeliveryResume();
          if (diag.pendingWork === true) {
            log(
              `session: ${review ? "review " : "worker "}${row.card} turn ended with ${diag.pendingBackgroundTasks.length || 1} pending background task(s)`,
              {
                level: "warn",
                event: "ended_with_pending_work",
                key: job.key,
                card: row.card,
                pending_count: diag.pendingBackgroundTasks.length || 1,
                pending_tasks: diag.pendingBackgroundTasks,
                no_delivery_resume: resumeLimit,
              },
            );
          }
          const entry = job.entry;
          const canResume =
            resumeLimit === 1 &&
            entry !== undefined &&
            entry !== null &&
            entry.interrupted !== true &&
            !isRowInterrupted(row) &&
            entry.handle?.closed !== true &&
            entry.handle?.exited !== true;
          if (canResume) {
            const resumePrompt = buildNoDeliveryResumePrompt({
              lastAssistantText: diag.lastAssistantText,
              pendingWork: diag.pendingWork,
              pendingBackgroundTasks: diag.pendingBackgroundTasks,
              review,
            });
            log(
              `session: ${review ? "review " : "worker "}${row.card} ended without delivering — resuming once in same session`,
              {
                level: "info",
                event: "no_delivery_resume",
                key: job.key,
                card: row.card,
                pending_work: diag.pendingWork,
              },
            );
            const resumeStartedAt = now();
            let resumeTurn = null;
            entry.busy = true;
            entry.lastActivityAt = nowIso(now);
            entry.lastAssistantText = null;
            if (entry.worker) entry.worker.status = SESSION_STATUS.RUNNING;
            persistState();
            try {
              appendWorkerTurn(stateDir, job.key, {
                kind: "dispatch",
                text: `no_delivery_resume ${row.card}`,
              });
              resumeTurn = await entry.handle.send(resumePrompt, {
                idleTimeoutMs: getTurnIdleMs(),
                toolTimeoutMs: getTurnToolMs(),
              });
            } finally {
              annotateBoardSession(entry);
              entry.busy = false;
              entry.lastUsedAt = nowIso(now);
            }
            const resumeInterrupted = entry.interrupted === true || isRowInterrupted(row);
            const resumeExit =
              resumeTurn?.ok === true
                ? "ok"
                : resumeTurn?.interrupted === true || resumeInterrupted
                  ? TURN_OUTCOME.INTERRUPTED
                  : TURN_OUTCOME.FAILED;
            const resumeError =
              resumeTurn?.ok !== true && resumeInterrupted !== true && typeof resumeTurn?.error === "string"
                ? resumeTurn.error
                : null;
            const resumeRuntimeDurationMs =
              Number.isInteger(resumeTurn?.runtimeDurationMs) && resumeTurn.runtimeDurationMs >= 0
                ? resumeTurn.runtimeDurationMs
                : null;
            const resumeDurationMs = Math.max(0, now() - resumeStartedAt);
            const resumeDelivery =
              resumeExit === "ok" && resumeInterrupted !== true
                ? await checkDeliveryAfterTurn(row, review)
                : { delivered: false, liveStatus: null, checked: false, openQuestion: false };
            const resumeDiag = extractTurnDiagnostics(resumeTurn, entry, diag.lastAssistantText, {
              durationMs: resumeDurationMs,
              delivered: resumeDelivery.delivered === true,
              error: resumeError,
              fallbackLastTool: diag.lastTool,
            });
            emitCardTurnLog({
              job,
              durationMs: resumeDurationMs,
              exit: resumeExit,
              delivered: resumeDelivery.delivered === true,
              runtimeDurationMs: resumeRuntimeDurationMs,
              error: resumeError,
              noDeliveryResume: true,
              pendingWork: resumeDiag.pendingWork,
              subreason: resumeExit === "ok" && resumeDelivery.delivered === false ? resumeDiag.subreason : null,
              lastTool: resumeDiag.lastTool,
              sessionExit: resumeDiag.sessionExit,
            });
            if (
              resumeExit === "ok" &&
              resumeDelivery.delivered === false &&
              resumeInterrupted !== true &&
              resumeDiag.pendingWork === true
            ) {
              log(
                `session: ${review ? "review " : "worker "}${row.card} resumed turn ended with ${resumeDiag.pendingBackgroundTasks.length || 1} pending background task(s)`,
                {
                  level: "warn",
                  event: "ended_with_pending_work",
                  key: job.key,
                  card: row.card,
                  pending_count: resumeDiag.pendingBackgroundTasks.length || 1,
                  pending_tasks: resumeDiag.pendingBackgroundTasks,
                  after_resume: true,
                },
              );
            }
            // If the session exited/closed before accepting the resume turn, do
            // not misclassify the original `agent_no_delivery` as retryable
            // `session_died` / `resource` / `HANDOFF_FAILED` (TP-0854 R2).
            const resumeRefusedClosed =
              resumeTurn?.ok !== true &&
              resumeInterrupted !== true &&
              (entry.handle?.exited === true ||
                entry.handle?.closed === true ||
                resumeError === "session is closed");
            if (resumeRefusedClosed) {
              const closedDiag = extractTurnDiagnostics(turn, entry, diag.lastAssistantText, {
                durationMs: primaryDurationMs,
                delivered: false,
                error: resumeError ?? error,
                fallbackLastTool: diag.lastTool,
                resumeRefusedClosed: true,
              });
              return {
                ...result,
                deliveryCheck,
                noDeliveryContext: {
                  lastAssistantText: closedDiag.lastAssistantText,
                  pendingWork: closedDiag.pendingWork,
                  pendingBackgroundTasks: closedDiag.pendingBackgroundTasks,
                  lastTool: closedDiag.lastTool,
                  sessionExit: closedDiag.sessionExit,
                  durationMs: primaryDurationMs,
                  delivered: false,
                  subreason: closedDiag.subreason,
                  resumeAttempted: false,
                },
              };
            }
            return {
              ...result,
              outcome: resumeTurn,
              deliveryCheck: resumeDelivery,
              noDeliveryContext: {
                lastAssistantText: resumeDiag.lastAssistantText,
                pendingWork: resumeDiag.pendingWork,
                pendingBackgroundTasks: resumeDiag.pendingBackgroundTasks,
                lastTool: resumeDiag.lastTool,
                sessionExit: resumeDiag.sessionExit,
                durationMs: primaryDurationMs + resumeDurationMs,
                delivered: resumeDelivery.delivered === true,
                subreason: resumeDiag.subreason,
                resumeAttempted: true,
              },
            };
          }
          return {
            ...result,
            deliveryCheck,
            noDeliveryContext: {
              lastAssistantText: diag.lastAssistantText,
              pendingWork: diag.pendingWork,
              pendingBackgroundTasks: diag.pendingBackgroundTasks,
              lastTool: diag.lastTool,
              sessionExit: diag.sessionExit,
              durationMs: primaryDurationMs,
              delivered: false,
              subreason: diag.subreason,
              resumeAttempted: false,
            },
          };
        }
        return {
          ...result,
          turnEndDiag: {
            lastTool: diag.lastTool,
            sessionExit: diag.sessionExit,
            durationMs: primaryDurationMs,
            delivered,
          },
          ...(deliveryCheck === null ? {} : { deliveryCheck }),
        };
      } finally {
        pulse.stop();
        telemetrySync.stop();
        if (dirLock !== null) dirLock.release();
        await drainBoardSessionSync(job.entry ?? null);
        // A turn has no wall-clock bound; its duration is the fact that makes a
        // stalled pool visible. One `card_turn` record per finished turn, in
        // the same shape as `skill_opener`: the age distribution is computed
        // from these lines, never from a timer.
        const durationMs = Math.max(0, now() - startedAt);
        // TP-0416 / TP-0666 — settle the wall clock onto the session's duration
        // telemetry without double-counting mid-turn live snapshots. Recorded
        // before settlement, so the close that follows carries it; if the row
        // was already closed (an interrupt), the next register writes the
        // accumulated counters.
        if (finishTurnTelemetry(job.entry ?? null, durationMs)) {
          persistState();
        }
        if (!loggedPrimary) {
          emitCardTurnLog({
            job,
            durationMs,
            exit,
            delivered,
            runtimeDurationMs,
            error,
          });
        }
      }
    };
    const sends = jobs.map((job) => sendCardJob(job));
    jobs.forEach((job, index) => {
      job.send = sends[index];
      for (const token of job.tokens ?? []) {
        const dispatch = inFlightJobs.get(token);
        if (dispatch !== undefined) dispatch.send = sends[index];
      }
    });
    // Planning ends here: every send has been started, nothing is awaited. The
    // default `tick()` settles them in job order; the resident pool settles
    // them on the chain when they finish.
    return { ok: true, jobs, sends };
  }

  /**
   * Apply one finished job to the ledger, the queue and the session record.
   * Returns 1 when a turn completed, so the caller can still count dispatches.
   *
   * @param {object} job
   * @param {{status: "fulfilled", value: unknown} | {status: "rejected", reason: unknown}} settledJob
   * @returns {Promise<number>}
   */
  /** Whether a queue CAS mutation (`completeCards` / `requeueCards` / `resumeCards`) hit the generation fence. */
  function isStaleCasResult(result) {
    return Array.isArray(result?.staleIds) && result.staleIds.length > 0;
  }

  /** Whether `completeCards` actually walked this generation's row terminal (not stale, not already settled, not IO error). */
  function completedOwnRow(result, rowId = null) {
    if (result?.ok !== true) return false;
    if (rowId !== null && rowId !== undefined && Array.isArray(result.updatedIds)) {
      return result.updatedIds.includes(String(rowId));
    }
    return Number(result.updated ?? 0) > 0 && !isStaleCasResult(result);
  }

  /**
   * Apply one finished job to the ledger, the queue and the session record.
   * Returns `{ dispatched, retryable?, error?, code? }`: `retryable: true`
   * signals that the durable queue mutation failed (ENOSPC or transient I/O /
   * lock failure) so the caller retains the job in `pendingSettlements` instead
   * of dropping it.
   *
   * @param {object} job
   * @param {{status: "fulfilled", value: unknown} | {status: "rejected", reason: unknown}} settledJob
   * @returns {Promise<{dispatched: number, retryable?: boolean, error?: string|null, code?: string|null}>}
   */
  async function settleOneJob(job, settledJob) {
    const retryableFail = (error, code = null) => ({
      dispatched: 0,
      retryable: true,
      error: String(error ?? "settlement persistence failed"),
      code: code ?? null,
    });
    let dispatched = 0;
    const { dir, lane, entry, cards: batch } = job;
    const row = batch[0];
    const review = lane === "reviewer";
    // BM-09 — flush any in-flight async session pin before settlement reads or
    // mutates `row.session_id` (toxicity inheritance & provenance).
    await drainSessionPin(job.entry ?? entry);
    // TP-0829 — a turn actively being reaped by `reapOrphanedSessions` yields
    // settlement to the orphan reaper so `settleInterrupted` cannot race it
    // and wipe the resumable session via `forgetSession`.
    if (job.entry?.orphanReaping === true || entry?.orphanReaping === true) {
      return { dispatched };
    }
    // TP-0125 — settlement priority: a turn the pool (or the pulse, or a
    // marker consumer) declared dead never spends an attempt, a timeout or a
    // recovery, whether it resolved or rejected. `abortEntry` may already
    // have finalized the row; this path is the one that runs when the adapter
    // settled first.
    if (job.entry?.interrupted === true || entry.interrupted === true || isRowInterrupted(row)) {
      const done = await settleInterrupted(row, job.entry ?? entry);
      if (done?.ok !== true) return retryableFail(done?.error, done?.code);
      return { dispatched };
    }
    if (settledJob.status === "rejected") {
      const error = String(settledJob.reason?.message ?? settledJob.reason ?? "card turn failed");
      // A rejection can race the interrupt: re-check the token before it
      // spends an attempt.
      if (job.entry?.interrupted === true || entry.interrupted === true || isRowInterrupted(row)) {
        const done = await settleInterrupted(row, job.entry ?? entry);
        if (done?.ok !== true) return retryableFail(done?.error, done?.code);
        return { dispatched };
      }
      let stale = false;
      let terminal = false;
      for (const failedCard of batch) {
        const res = await settleFailedHandoff(failedCard, lane === "reviewer", error);
        if (res.ioFailed === true) {
          entry.worker.status = "idle";
          return retryableFail(res.error, res.code);
        }
        if (res.stale === true) stale = true;
        if (res.terminal === true) terminal = true;
      }
      entry.worker.status = "idle";
      if (!stale) {
        entry.worker.lastError = error;
        if (terminal || /closed|exited|spawn error|timed out/.test(error)) {
          await closeEntry(entry, {
            dropSession: false,
            boardStatus: SESSION_STATUS.FAILED,
            analytics: settleAnalytics(entry, TURN_OUTCOME.FAILED),
          });
        } else {
          closeBoardSession(entry, SESSION_STATUS.FAILED, settleAnalytics(entry, TURN_OUTCOME.FAILED));
          persistState();
        }
      }
      return { dispatched };
    }
    const {
      outcome,
      plan = null,
      inPlaceReran = false,
      deliveryCheck = null,
      noDeliveryContext = null,
      turnEndDiag = null,
    } = settledJob.value;
    // BM-08 — a stale dispatch that lost its generation fence before turn start
    // leaves the newer generation's queue row and board session untouched.
    if (outcome?.staleDispatch === true) {
      entry.busy = false;
      if (entry.worker !== undefined && entry.worker !== null) {
        entry.worker.status = "idle";
      }
      persistState();
      return { dispatched };
    }
    // BM-08 — fail-closed when `startCardDispatch` could not verify the fence
    // (lock contention or queue read/write failure): no turn was sent, the card
    // is never held/parked, and we release our own row only if our fence still matches.
    if (outcome?.startRefused === true) {
      const error = String(outcome.error ?? "dispatch start fence failed");
      const released = resumeCards(stateDir, [row.id], {
        ...dispatchFenceOf(row),
        error,
        ...storeOpts,
      });
      if (released.ok !== true) {
        entry.busy = false;
        if (entry.worker !== undefined && entry.worker !== null) {
          entry.worker.status = "idle";
        }
        return retryableFail(released.error, released.code);
      }
      if (released.resumed > 0 || released.failed > 0) {
        closeBoardSession(entry, SESSION_STATUS.FAILED, settleAnalytics(entry, TURN_OUTCOME.FAILED));
      }
      entry.busy = false;
      if (entry.worker !== undefined && entry.worker !== null) {
        entry.worker.status = "idle";
        entry.worker.lastError = error;
      }
      if (!isStaleCasResult(released)) persistState();
      return { dispatched };
    }
    if (outcome?.ok === true) {
      let liveStatus = deliveryCheck?.liveStatus ?? null;
      // A review turn's whole deliverable is the verdict, so a "successful"
      // turn that left the card in_progress did not do its job. Keep the row
      // for another turn instead of closing the handoff in silence.
      if (review && revalidateCard !== null) {
        const checked =
          deliveryCheck?.checked === true
            ? deliveryCheck
            : await checkDeliveryAfterTurn(row, true);
        if (checked.liveStatus !== null) liveStatus = checked.liveStatus;
        if (checked.delivered === false) {
          const error = "review turn ended without delivering a verdict";
          const settleRes = await settleFailedHandoff(row, true, error, null, {
            noDeliveryContext,
          });
          entry.worker.status = "idle";
          if (settleRes.ioFailed === true) return retryableFail(settleRes.error, settleRes.code);
          if (settleRes.stale !== true) {
            entry.worker.lastError = error;
            if (settleRes.terminal === true) {
              await closeEntry(entry, {
                dropSession: false,
                boardStatus: SESSION_STATUS.FAILED,
                analytics: settleAnalytics(entry, TURN_OUTCOME.FAILED),
              });
            } else {
              closeBoardSession(entry, SESSION_STATUS.FAILED, settleAnalytics(entry, TURN_OUTCOME.FAILED));
              persistState();
            }
          }
          return { dispatched };
        }
      }
      // P7 — a worker turn's deliverable is the card's move: delivered
      // (`in_review`), parked with a question, or handed off. Left
      // `in_progress`, the turn is checked for the one legitimate hold —
      // `issue wait` — before it is called a miss and parked with dedicated
      // `worker_no_delivery` / `WORKER_NO_DELIVERY` classification (TP-0854).
      if (!review && revalidateCard !== null) {
        const checked =
          deliveryCheck?.checked === true
            ? deliveryCheck
            : await checkDeliveryAfterTurn(row, false);
        if (checked.liveStatus !== null) liveStatus = checked.liveStatus;
        if (checked.delivered === false) {
          const error = "worker turn ended without delivering or asking";
          const settleRes = await settleFailedHandoff(row, false, error, null, {
            noDeliveryContext,
          });
          entry.worker.status = "idle";
          if (settleRes.ioFailed === true) return retryableFail(settleRes.error, settleRes.code);
          if (settleRes.stale !== true) {
            entry.worker.lastError = error;
            if (settleRes.terminal === true) {
              await closeEntry(entry, {
                dropSession: false,
                boardStatus: SESSION_STATUS.FAILED,
                analytics: settleAnalytics(entry, TURN_OUTCOME.FAILED),
              });
            } else {
              closeBoardSession(entry, SESSION_STATUS.FAILED, settleAnalytics(entry, TURN_OUTCOME.FAILED));
              persistState();
            }
          }
          return { dispatched };
        }
      }
      // One terminal row per card turn. A card session is the whole unit of
      // work now: the queue's processing row held the slot, so the ledger
      // records the finished turn and nothing live.
      //
      // TP-0576 — the walk carries its 待交付 witness (the terminal state and
      // the delivery report), written before the row moves; the redelivery
      // drain consumes it here within a beat, and from disk after a crash.
      const walked = completeCards(stateDir, [row.id], {
        ...dispatchFenceOf(row),
        delivery: {
          outcome: DELIVERY_OUTCOME.COMPLETED,
          report: String(outcome.result ?? ""),
          sessionKey: job.key,
          actorKind: opts.actorKind,
        },
        ...storeOpts,
      });
      if (walked.ok !== true) {
        entry.worker.status = "idle";
        return retryableFail(walked.error, walked.code);
      }
      // BM-08 — if queue CAS rejected our completion (stale generation or already
      // settled), never overwrite the ledger or close the newer generation's board session.
      if (!completedOwnRow(walked, row.id)) {
        log(
          `session: ${row.card} stale or already-settled completion skipped (gen ${row.dispatch_gen ?? 0}, updated=${walked.updated ?? 0}, stale=${walked.staleIds?.length ?? 0})`,
          { level: "warn", event: "stale_dispatch_settle_skipped", card: row.card, gen: row.dispatch_gen ?? 0 },
        );
        entry.worker.status = "idle";
        return { dispatched };
      }
      appendWorkerTurn(stateDir, job.key, { kind: "result", text: String(outcome.result ?? "") }, storeOpts);
      ledger = upsertSubagent(ledger, {
        sessionKey: job.key,
        lane: review ? "reviewer" : ROLE_LANE.WORKER,
        actorKind: opts.actorKind,
        subagentId: entry.sessionId,
        role: row.role ?? ROLE_LANE.WORKER,
        agentRole: row.agent_role ?? null,
        card: row.card,
        type: "card-session",
        status: LEDGER_STATUS.COMPLETED,
        lastResult: `${review ? "review" : ROLE_LANE.WORKER} session turn completed`,
        queueId: row.id,
        project: row.project ?? null,
        projectDir: row.project_dir ?? job.dir,
        workspace: row.workspace?.path ?? row.target_dir,
        round: roundOf(row),
      });
      entry.worker.status = "idle";
      entry.worker.planMode = "resume";
      entry.worker.resumeState =
        plan === "resume" ? "resumed" : plan === "replay" ? "resumed_by_replay" : "fresh";
      entry.worker.lastResumeAt = nowIso(now);
      if (liveStatus !== null) entry.worker.lastBoardStatus = liveStatus;
      const completedAnalytics = settleAnalytics(entry, TURN_OUTCOME.COMPLETED);
      dispatched += 1;
      // TP-0850 — once a worker/reviewer turn moves the card out of active
      // editing (`in_progress` / `awaiting`), shrink the resident CLI child
      // immediately while keeping `sessionId` and worker metadata for same-round
      // resume or rework carry (`dropSession: false`).
      const shouldShrinkResident =
        liveStatus !== null &&
        liveStatus !== STATUS_IN_PROGRESS &&
        liveStatus !== STATUS_AWAITING;
      if (shouldShrinkResident) {
        if (isWorkerKey(entry.key) && sessions.get(entry.key) === entry) {
          state.projects[entry.key] = workerPersistRecord(entry, state.projects[entry.key]);
        }
        await closeEntry(entry, {
          dropSession: false,
          boardStatus: SESSION_STATUS.CLOSED,
          analytics: completedAnalytics,
        });
      } else {
        closeBoardSession(entry, SESSION_STATUS.CLOSED, completedAnalytics);
        persistState();
      }
      writeLedgerState();
      return { dispatched };
    }
    const error = String(outcome?.error ?? `${review ? "review" : ROLE_LANE.WORKER} turn failed`);
    const failureReason = classifyTurnError(outcome ?? error);
    const resumeRejected = resolveResumeRejected(outcome, { wasResume: plan === "resume" });
    const poison = evaluateSessionPoison({ failureReason, resumeRejected });
    const activeSessionId =
      resumeRejected === RESUME_REJECTED.REJECTED || outcome?.resumeMismatch === true
        ? (entry.handle?.resumeId ??
          entry.resumeId ??
          entry.sessionId ??
          state.projects?.[entry.key]?.sessionId ??
          null)
        : (effectiveEntrySessionId(entry) ?? state.projects?.[entry.key]?.sessionId ?? null);
    if (
      inPlaceReran === true ||
      resumeRejected === RESUME_REJECTED.REJECTED ||
      (plan === "replay" && !isRetryableFailureReason(failureReason))
    ) {
      // A resume/replay that left a clean exit is the same transient failure as
      // a first turn: it never parks the card.
      if (isTransientTurnError(outcome)) {
        const transientSettle = await settleTransientHandoff(
          row,
          review,
          `session resume/replay failed: ${error}`,
          outcome,
          { resumeRejected },
        );
        entry.worker.status = "idle";
        if (transientSettle.ioFailed === true) {
          return retryableFail(transientSettle.error, transientSettle.code);
        }
        if (transientSettle.stale === true) return { dispatched };
        entry.worker.lastError = error;
        // At the crash-recovery bound the card is parked; the conversation that
        // produced the clean exit must not be resumed. Below it the session is
        // kept for the retry.
        await closeEntry(entry, {
          dropSession: transientSettle.terminal === true,
          boardStatus: SESSION_STATUS.FAILED,
          analytics: settleAnalytics(entry, TURN_OUTCOME.FAILED),
        });
        persistState();
        return { dispatched };
      }
      if (review) {
        // A review has no question lane of its own: the session record is not
        // marked blocked, and the queue's attempt budget is what stops it. At
        // the bound the card gets the same execution hold as a worker's.
        const failedSettle = await settleFailedHandoff(
          row,
          true,
          `review session resume/replay failed: ${error}`,
          outcome,
          { resumeRejected, turnEndDiag },
        );
        entry.worker.status = "idle";
        if (failedSettle.ioFailed === true) {
          return retryableFail(failedSettle.error, failedSettle.code);
        }
        if (failedSettle.stale === true) return { dispatched };
        if (poison.poisoned) retireEntrySession(entry, activeSessionId, poison.reason);
        entry.worker.lastError = error;
        await closeEntry(entry, {
          dropSession: true,
          boardStatus: SESSION_STATUS.FAILED,
          analytics: settleAnalytics(entry, TURN_OUTCOME.FAILED),
        });
        persistState();
        return { dispatched };
      }
      // TP-0576 — the row walks terminal and `parkCard` holds the card below;
      // the record lets a crash between the two redeliver the hold.
      const walked = completeCards(stateDir, [row.id], {
        ...dispatchFenceOf(row),
        status: QUEUE_STATUS.FAILED,
        error: `worker session resume/replay failed: ${error}`,
        failureReason,
        delivery: {
          outcome: DELIVERY_OUTCOME.FAILED,
          report: error,
          error: `worker session resume/replay failed: ${error}`,
          hold: {
            code: DISPATCH_REJECT_REASON.WORKER_SESSION_UNRESTORABLE,
            blockedReason: BLOCKED_REASON.RESOURCE,
          },
        },
        ...storeOpts,
      });
      if (walked.ok !== true) {
        entry.worker.status = "idle";
        return retryableFail(walked.error, walked.code);
      }
      if (!completedOwnRow(walked, row.id)) {
        log(
          `session: worker ${row.card} stale or unwalked failed-resume skipped (gen ${row.dispatch_gen ?? 0}, ok=${walked.ok}, updated=${walked.updated ?? 0}, stale=${walked.staleIds?.length ?? 0})`,
          { level: "warn", event: "stale_dispatch_settle_skipped", card: row.card, gen: row.dispatch_gen ?? 0 },
        );
        entry.worker.status = "idle";
        return { dispatched };
      }
      if (poison.poisoned) retireEntrySession(entry, activeSessionId, poison.reason);
      entry.worker.lastError = error;
      entry.worker.status = "stale";
      entry.worker.blocked = true;
      log(`session: worker ${row.card} is blocked after a failed resume: ${error}`, {
        level: "error",
      });
      // Stop the 30-minute re-dispatch loop: the card is parked for a human
      // instead of leaving the claim `in_progress` for the stale recovery.
      parkCard(row.card, error);
      await closeEntry(entry, {
        dropSession: false,
        boardStatus: SESSION_STATUS.FAILED,
        analytics: settleAnalytics(entry, TURN_OUTCOME.FAILED),
      });
      return { dispatched };
    }
    let stillWorkable = true;
    let staleSettlement = false;
    if (revalidateCard !== null) {
      const live = await revalidateCard({ card: row.card, row });
      if (
        live?.ok === true &&
        typeof live.status === "string" &&
        live.status !== STATUS_TODO &&
        live.status !== STATUS_IN_PROGRESS
      ) {
        const walked = completeCards(stateDir, [row.id], {
          ...dispatchFenceOf(row),
          status: QUEUE_STATUS.DONE,
          error: `not re-dispatched: card is ${live.status}`,
          ...storeOpts,
        });
        if (walked.ok !== true) {
          entry.worker.status = "idle";
          return retryableFail(walked.error, walked.code);
        }
        staleSettlement = !completedOwnRow(walked, row.id);
        entry.worker.status = "idle";
        stillWorkable = false;
        if (!staleSettlement) {
          log(
            `session: ${review ? "review " : "worker "}${row.card} is ${live.status} after a failed turn — handoff completed`,
          );
        }
      }
    }
    let settleResult = { terminal: false, stale: false, ioFailed: false };
    if (stillWorkable) {
      settleResult = await settleFailedHandoff(row, review, error, outcome, {
        resumeRejected,
        turnEndDiag,
      });
      if (settleResult.ioFailed === true) {
        entry.worker.status = "idle";
        return retryableFail(settleResult.error, settleResult.code);
      }
      if (settleResult.stale === true) staleSettlement = true;
    }
    if (staleSettlement) {
      log(
        `session: ${row.card} stale or unwalked failure settlement skipped (gen ${row.dispatch_gen ?? 0})`,
        { level: "warn", event: "stale_dispatch_settle_skipped", card: row.card, gen: row.dispatch_gen ?? 0 },
      );
      entry.worker.status = "idle";
      return { dispatched };
    }
    if (poison.poisoned) {
      retireEntrySession(entry, activeSessionId, poison.reason);
    }
    // The turn settled; the record must not keep saying `running` (a failed
    // turn is retried on the next tick, and the guard reads `busy`).
    entry.worker.status = "idle";
    entry.worker.lastError = error;
    if (
      !stillWorkable ||
      settleResult.terminal === true ||
      poison.poisoned ||
      /closed|exited|spawn error|timed out/.test(error) ||
      outcome?.cleanExit === true ||
      outcome?.timedOut === true
    ) {
      // TP-0125 / BM-09 / BM-10 — terminal/parked/non-workable failures,
      // poisoned sessions, and timed-out/exited handles close the child process
      // immediately (keeping the resume id unless the transient crash bound
      // dropped it) so parked or finished cards never leak a resident CLI child.
      await closeEntry(entry, {
        dropSession: isTransientTurnError(outcome) && settleResult.terminal === true,
        boardStatus: SESSION_STATUS.FAILED,
        analytics: settleAnalytics(entry, TURN_OUTCOME.FAILED),
      });
    } else {
      closeBoardSession(entry, SESSION_STATUS.FAILED, settleAnalytics(entry, TURN_OUTCOME.FAILED));
      persistState();
    }
    return { dispatched };
  }

  /** Build a stable deduplication key for a deferred settlement entry. */
  function pendingSettlementKey(job) {
    const row = job?.cards?.[0] ?? null;
    const rowId = String(row?.id ?? job?.key ?? UNKNOWN_VALUE);
    const gen = Number(row?.dispatch_gen ?? 0);
    return `${rowId}:${gen}`;
  }

  /**
   * Retain a failed card settlement in the in-memory `pendingSettlements`
   * queue for backoff retry (and trip the ENOSPC circuit breaker on disk-full).
   */
  function enqueuePendingSettlement(job, settledJob, failure) {
    const row = job?.cards?.[0] ?? null;
    const id = pendingSettlementKey(job);
    const card = String(row?.card ?? job?.key ?? "");
    const rowId = String(row?.id ?? "");
    const error = String(failure?.error ?? "settlement persistence failed");
    const code = typeof failure?.code === "string" && failure.code !== "" ? failure.code : null;
    const enospc = isEnospcError({ error, code });
    const existing = pendingSettlements.get(id);
    const attempts = (existing?.attempts ?? 0) + 1;
    const delayMs = backoffFor(attempts, settlementRetryBackoffMs);
    const record = {
      id,
      rowId,
      card,
      key: job.key,
      job,
      settledJob,
      attempts,
      enqueuedAt: existing?.enqueuedAt ?? now(),
      nextRetryAt: now() + delayMs,
      lastError: error,
      lastCode: code,
      enospc,
    };
    pendingSettlements.set(id, record);
    if (existing === undefined) {
      log(
        `session: deferred settlement for ${card || job.key} (row ${rowId || "?"}) into pendingSettlements: ${error}`,
        {
          level: enospc ? "error" : "warn",
          event: "settlement_deferred",
          card,
          rowId,
          code,
          enospc,
          retryInMs: delayMs,
          pendingSettlements: pendingSettlements.size,
        },
      );
    }
    if (enospc) {
      openEnospcCircuit({ reason: error, code: code ?? "ENOSPC", source: `settlement:${card || job.key}` });
    }
    return record;
  }

  /**
   * Execute one settlement attempt and classify persistence errors into
   * `pendingSettlements` (never dropping a finished card turn on I/O failure).
   */
  async function runSettlementAttempt(job, settledJob, options = {}) {
    const isRetry = options.isRetry === true;
    try {
      const outcome = await settleOneJob(job, settledJob);
      if (outcome?.retryable === true) {
        const enospc = isEnospcError(outcome);
        if (!isRetry) {
          enqueuePendingSettlement(job, settledJob, outcome);
        }
        return {
          settled: false,
          dispatched: 0,
          error: outcome.error ?? "settlement persistence failed",
          code: outcome.code ?? null,
          enospc,
        };
      }
      return {
        settled: true,
        dispatched: Number(outcome?.dispatched ?? 0),
        error: null,
        code: null,
        enospc: false,
      };
    } catch (err) {
      const error = err?.message ?? String(err);
      const code = err?.code ?? null;
      const enospc = isEnospcError(err);
      if (enospc || isTransientIoError(err)) {
        if (!isRetry) {
          enqueuePendingSettlement(job, settledJob, { error, code });
        }
        return { settled: false, dispatched: 0, error, code, enospc };
      }
      throw err;
    }
  }

  /**
   * Replay due entries from the in-memory `pendingSettlements` queue in FIFO
   * order. Idempotent under BM-08's generation fence and terminal transitions.
   */
  async function drainPendingSettlements(options = {}) {
    const force = options.force === true;
    const fromProbe = options.fromProbe === true;
    if (drainingPendingSettlements || pendingSettlements.size === 0) {
      return {
        ok: true,
        replayed: 0,
        remaining: pendingSettlements.size,
        enospc: false,
      };
    }
    if (enospcCircuit.open && !fromProbe) {
      return {
        ok: false,
        replayed: 0,
        remaining: pendingSettlements.size,
        enospc: true,
      };
    }
    drainingPendingSettlements = true;
    let replayed = 0;
    let hitEnospc = false;
    try {
      for (const item of [...pendingSettlements.values()]) {
        if (!force && item.nextRetryAt > now()) continue;
        const result = await runSettlementAttempt(item.job, item.settledJob, { isRetry: true });
        if (result.settled === true) {
          pendingSettlements.delete(item.id);
          replayed += 1;
          log(
            `session: pending settlement replayed for ${item.card || item.key} (row ${item.rowId}, after ${item.attempts} deferred attempt(s))`,
            {
              level: "info",
              event: "settlement_replayed",
              card: item.card,
              rowId: item.rowId,
              attempts: item.attempts,
              remaining: pendingSettlements.size,
            },
          );
          continue;
        }
        item.attempts += 1;
        item.lastError = result.error;
        item.lastCode = result.code;
        item.enospc = result.enospc;
        if (result.enospc) {
          hitEnospc = true;
          if (!fromProbe) {
            openEnospcCircuit({
              reason: result.error,
              code: result.code ?? "ENOSPC",
              source: `settlement_replay:${item.card || item.key}`,
            });
          }
          break;
        }
        const delayMs = backoffFor(item.attempts, settlementRetryBackoffMs);
        item.nextRetryAt = now() + delayMs;
        log(
          `session: pending settlement retry #${item.attempts} deferred for ${item.card || item.key}: ${result.error}`,
          {
            level: "debug",
            event: "settlement_retry_deferred",
            card: item.card,
            rowId: item.rowId,
            code: result.code,
            retryInMs: delayMs,
          },
        );
      }
      if (replayed > 0 && !hitEnospc && !enospcCircuit.open) {
        ledger = prune(ledger, { now: now() });
        writeLedgerState({ fromProbe });
        persistState({ fromProbe });
      }
      return {
        ok: !hitEnospc && pendingSettlements.size === 0,
        replayed,
        remaining: pendingSettlements.size,
        enospc: hitEnospc,
      };
    } finally {
      drainingPendingSettlements = false;
    }
  }

  /**
   * Low-frequency ENOSPC recovery probe: checks free disk space first (zero
   * writes while still below `diskResumeFreeGb`), then prioritizes replaying
   * `pendingSettlements` and flushing dirty state/ledger before closing the
   * circuit breaker and resuming normal scheduling.
   */
  async function probeEnospcRecovery() {
    if (!enospcCircuit.open) {
      return { ok: true, open: false, replayed: 0, freeGb: lastDiskGate.freeGb };
    }
    if (probingEnospc) {
      return { ok: false, open: true, replayed: 0, freeGb: lastDiskGate.freeGb };
    }
    probingEnospc = true;
    try {
      const pauseGb = getDiskPauseFreeGb();
      const rawResumeGb = getDiskResumeFreeGb();
      const resumeGb = pauseGb > 0 ? Math.max(pauseGb, rawResumeGb) : rawResumeGb;
      let freeGb = null;
      try {
        const sampled = readDiskFree();
        freeGb =
          sampled !== null && sampled !== undefined && Number.isFinite(Number(sampled)) && Number(sampled) >= 0
            ? Number(sampled)
            : null;
      } catch {
        freeGb = null;
      }
      if (freeGb !== null && pauseGb > 0 && freeGb < resumeGb) {
        lastDiskGate = { paused: true, freeGb, pauseFreeGb: pauseGb, resumeFreeGb: resumeGb };
        advanceEnospcProbe("below_resume_watermark", freeGb);
        return { ok: false, open: true, replayed: 0, freeGb };
      }

      // Priority 1: replay pendingSettlements before resuming any new dispatch.
      let replayed = 0;
      if (pendingSettlements.size > 0) {
        const drained = await drainPendingSettlements({ force: true, fromProbe: true });
        replayed = drained.replayed;
        if (drained.enospc) {
          advanceEnospcProbe("settlement_enospc", freeGb);
          return { ok: false, open: true, replayed, freeGb };
        }
      }

      // Priority 2: verify `sessions.state.json` is writable and flush dirty state.
      const stateOk = persistState({ suppressFailureLog: true, fromProbe: true });
      if (!stateOk && lastStateWriteEnospc) {
        advanceEnospcProbe("state_write_enospc", freeGb);
        return { ok: false, open: true, replayed, freeGb };
      }

      // Priority 3: flush dirty subagent ledger if needed.
      if (ledgerDirty) {
        const ledgerOk = writeLedgerState({ suppressFailureLog: true, fromProbe: true });
        if (!ledgerOk && lastLedgerWriteEnospc) {
          advanceEnospcProbe("ledger_write_enospc", freeGb);
          return { ok: false, open: true, replayed, freeGb };
        }
      }

      // Recovery confirmed — close circuit breaker and publish clean state!
      const durationMs = Math.max(0, now() - (enospcCircuit.openedAt ?? now()));
      enospcCircuit.open = false;
      enospcCircuit.openedAt = null;
      enospcCircuit.nextProbeAt = null;
      enospcCircuit.probeFailures = 0;
      enospcCircuit.lastError = null;
      enospcCircuit.lastCode = null;
      diskGatePaused(0);
      persistState({ suppressFailureLog: true });
      if (ledgerDirty) writeLedgerState({ suppressFailureLog: true });
      log(
        `session: ENOSPC circuit breaker closed after ${durationMs}ms` +
          (replayed > 0 ? ` — replayed ${replayed} pending settlement(s)` : "") +
          (freeGb !== null ? ` (free ${freeGb}GB)` : ""),
        {
          level: "info",
          event: "enospc_circuit_closed",
          durationMs,
          replayed,
          freeGb,
          remainingPendingSettlements: pendingSettlements.size,
        },
      );
      return { ok: true, open: false, replayed, freeGb };
    } finally {
      probingEnospc = false;
    }
  }

  /** Turn a send promise into the settled shape `settleOneJob` reads. */
  const settledOf = (promise) =>
    promise.then(
      (value) => ({ status: "fulfilled", value }),
      (reason) => ({ status: "rejected", reason }),
    );

  /**
   * The default path (and `pool.routeCards`): wait for every send, then settle
   * in job order. This is the pre-TP-0275 semantics and stays the contract of
   * a plain `tick()`.
   */
  async function settleJobsInOrder(jobs, sends) {
    const settled = await Promise.allSettled(sends);
    let dispatched = 0;
    for (let index = 0; index < jobs.length; index += 1) {
      try {
        const res = await runSettlementAttempt(jobs[index], settled[index]);
        dispatched += res.dispatched;
      } finally {
        releaseDispatch(jobs[index]);
      }
      await maybeRecycleEntry(jobs[index].entry);
    }
    ledger = prune(ledger, { now: now() });
    writeLedgerState();
    return dispatched;
  }

  /**
   * TP-0275 — settle each job as soon as its own turn finishes, one at a time
   * on a single chain, and release its slot in the same step. Appending at
   * completion (not at schedule time) is what lets a fast card give its slot
   * back before a slow card in the same wave has ended.
   */
  function scheduleSettlements(jobs, sends) {
    jobs.forEach((job, index) => {
      const done = settledOf(sends[index]).then((settled) => {
        const link = settlementChain
          .then(async () => {
            try {
              const res = await runSettlementAttempt(job, settled);
              return res.dispatched;
            } finally {
              releaseDispatch(job);
            }
          })
          .then(async () => {
            await maybeRecycleEntry(job.entry);
          })
          .catch((err) => {
            log(
              `session: settlement for ${job.cards?.[0]?.card ?? job.key} failed: ${err.message}`,
              { level: "error" },
            );
          })
          .then(() => {
            ledger = prune(ledger, { now: now() });
            writeLedgerState();
          });
        settlementChain = link;
        return link;
      });
      activeSettlements.add(done);
      void done.finally(() => activeSettlements.delete(done));
    });
  }

  /**
   * Route pending card handoffs to their lane sessions. The default entry point
   * keeps the pre-TP-0275 semantics: plan, then settle everything in order.
   */
  async function routeCards() {
    const planned = await planCards();
    if (planned.ok !== true) return { ok: false, error: planned.error, dispatched: 0 };
    const dispatched = await settleJobsInOrder(planned.jobs, planned.sends);
    return { ok: true, dispatched };
  }

  const evictSkipReasons = new Map();

  /**
   * Close a session that was marked `recycleAfterTurn` once its turn finishes
   * and no settlement is pending, keeping `sessionId` (`dropSession: false`) so
   * ADR 0055 same-round resume semantics stay intact on the fresh process.
   */
  async function maybeRecycleEntry(entry) {
    if (!entry || entry.recycleAfterTurn === null || entry.recycleAfterTurn === undefined) {
      return false;
    }
    if (sessions.get(entry.key) !== entry) {
      entry.recycleAfterTurn = null;
      return false;
    }
    if (entry.busy === true || inFlightKeys.has(entry.key)) return false;
    if (pendingSettlementKeys().includes(entry.key)) return false;
    if (isWorkerKey(entry.key) && entry.worker?.status === SESSION_STATUS.RUNNING) return false;

    const pending = entry.recycleAfterTurn;
    entry.recycleAfterTurn = null;
    await closeEntry(entry, { dropSession: false });
    log(`session: recycled ${entry.key} after turn completed (${pending.reason})`, {
      level: "info",
      event: "session_recycled_after_turn",
      actorKind: entry.actorKind ?? opts.actorKind ?? "claude",
      key: entry.key,
      reason: pending.reason,
      generation: pending.generation,
    });
    return true;
  }

  /**
   * Drain-on-config-change for one platform (`actorKind`):
   *   1. Bump the platform's config generation and detach/evict idle JSON-RPC
   *      servers in its `KindPool` so new turns spawn fresh processes.
   *   2. Immediately and gracefully close idle worker/director sessions for
   *      that `actorKind` (`dropSession: false`, preserving same-round resume).
   *   3. Never interrupt or kill in-flight turns; mark busy entries with
   *      `recycleAfterTurn` so they close cleanly as soon as the turn settles.
   *
   * @param {string} actorKind
   * @param {{reason?: string}} [options]
   */
  async function invalidateKind(actorKind, options = {}) {
    const targetKind = typeof actorKind === "string" ? actorKind.trim() : "";
    if (targetKind === "") {
      return {
        ok: false,
        actorKind: targetKind,
        generation: 0,
        closedSessions: 0,
        drainingSessions: 0,
        serversClosed: 0,
        serversDraining: 0,
      };
    }
    const reason = typeof options.reason === "string" && options.reason !== "" ? options.reason : "config_changed";
    const generation = (kindGenerations.get(targetKind) ?? 0) + 1;
    kindGenerations.set(targetKind, generation);

    let serversClosed = 0;
    let serversDraining = 0;
    let untrackedServersDraining = 0;
    const trackedDrainingPools = [];
    const targetPools = new Set();
    if (kindPools.has(targetKind)) targetPools.add(kindPools.get(targetKind));
    if (injectedKindPools.has(targetKind)) targetPools.add(injectedKindPools.get(targetKind));
    if (
      injectedKindPool !== null &&
      (injectedKindPool.actorKind === undefined || injectedKindPool.actorKind === targetKind)
    ) {
      targetPools.add(injectedKindPool);
    }

    for (const targetPool of targetPools) {
      if (typeof targetPool?.invalidate !== "function") continue;
      try {
        const res = await targetPool.invalidate({
          reason,
          closeIdleSessions: false,
          autoCloseDraining: false,
        });
        const closedCount = Number(res?.serversClosed ?? 0);
        const drainingCount = Number(res?.serversDraining ?? 0);
        serversClosed += closedCount;
        serversDraining += drainingCount;
        if (Array.isArray(res?.leakedServers)) {
          for (const leaked of res.leakedServers) {
            recordLeakedServerTombstone({
              actorKind: leaked?.actorKind ?? targetKind,
              pid: leaked?.pid,
              error: leaked?.error,
              persist: false,
            });
          }
        }
        if (drainingCount > 0) {
          if (typeof targetPool.drainingServerCount === "number") {
            trackedDrainingPools.push({
              pool: targetPool,
              drainingBefore: targetPool.drainingServerCount,
              reportedDraining: drainingCount,
            });
          } else {
            untrackedServersDraining += drainingCount;
          }
        }
      } catch (err) {
        log(`session: kind pool invalidate failed for ${targetKind}: ${err?.message ?? String(err)}`, {
          level: "warn",
          event: "pool_invalidate_failed",
          actorKind: targetKind,
          reason,
        });
      }
    }

    const deferredKeys = new Set(pendingSettlementKeys());
    let closedSessions = 0;
    let drainingSessions = 0;
    for (const entry of [...sessions.values()]) {
      const entryKind = entry.actorKind ?? opts.actorKind ?? "claude";
      if (entryKind !== targetKind) continue;
      const isBusy =
        entry.busy === true ||
        inFlightKeys.has(entry.key) ||
        deferredKeys.has(entry.key) ||
        (isWorkerKey(entry.key) && entry.worker?.status === SESSION_STATUS.RUNNING);
      if (isBusy) {
        entry.recycleAfterTurn = { reason, generation, markedAt: nowIso(now) };
        drainingSessions += 1;
        continue;
      }
      entry.recycleAfterTurn = null;
      await closeEntry(entry, { dropSession: false });
      closedSessions += 1;
    }

    // Closing idle sessions on draining JSON-RPC servers may have evicted some
    // or all of them via `onIdle()` even while other servers stay busy.
    for (const tracked of trackedDrainingPools) {
      const after = Math.max(0, Number(tracked.pool.drainingServerCount ?? 0));
      const evicted = Math.max(0, Math.min(tracked.reportedDraining, tracked.drainingBefore - after));
      serversClosed += evicted;
      serversDraining -= evicted;
    }
    if (untrackedServersDraining > 0 && drainingSessions === 0) {
      serversClosed += untrackedServersDraining;
      serversDraining -= untrackedServersDraining;
    }

    lastRecycle = {
      actorKind: targetKind,
      reason,
      generation,
      at: nowIso(now),
      closedSessions,
      drainingSessions,
      serversClosed,
      serversDraining,
    };

    const touched = closedSessions + drainingSessions + serversClosed + serversDraining;
    log(
      `session: invalidated ${targetKind} (reason=${reason}, gen=${generation}) — ` +
        `closed=${closedSessions}, draining=${drainingSessions}, ` +
        `serversClosed=${serversClosed}, serversDraining=${serversDraining}`,
      {
        level: touched > 0 ? "info" : "debug",
        event: "pool_kind_invalidated",
        actorKind: targetKind,
        reason,
        generation,
        closedSessions,
        drainingSessions,
        serversClosed,
        serversDraining,
      },
    );
    persistState();
    return {
      ok: true,
      actorKind: targetKind,
      generation,
      closedSessions,
      drainingSessions,
      serversClosed,
      serversDraining,
    };
  }

  async function evictIdle() {
    const deferredKeys = new Set(pendingSettlementKeys());
    const noteSkip = (entry, reason) => {
      if (evictSkipReasons.get(entry.key) === reason) return;
      evictSkipReasons.set(entry.key, reason);
      log(`session: evictIdle skipped ${entry.key} (reason=${reason})`, {
        level: "debug",
        event: "evict_idle_skipped",
        key: entry.key,
        reason,
        pid: entry.handle?.pid ?? null,
      });
    };
    for (const key of [...evictSkipReasons.keys()]) {
      if (!sessions.has(key)) evictSkipReasons.delete(key);
    }
    for (const entry of [...sessions.values()]) {
      if (entry.busy === true) {
        noteSkip(entry, SUPERVISOR_VERDICT.BUSY);
        continue;
      }
      // TP-0275 — the turn may be between claim and send (`busy` not set yet).
      if (inFlightKeys.has(entry.key)) {
        noteSkip(entry, "in_flight");
        continue;
      }
      // TP-0828 — keep sessions whose settlement is awaiting retry intact.
      if (deferredKeys.has(entry.key)) {
        noteSkip(entry, "deferred_settlement");
        continue;
      }
      if (isWorkerKey(entry.key)) {
        if (entry.worker?.status === "running") {
          noteSkip(entry, "worker_running");
          continue;
        }
        evictSkipReasons.delete(entry.key);
        if (entry.recycleAfterTurn !== null && entry.recycleAfterTurn !== undefined) {
          await maybeRecycleEntry(entry);
          continue;
        }
        const dir = entry.worker?.worktree ?? entry.cwd;
        const age = now() - Date.parse(String(entry.startedAt));
        const idle = now() - Date.parse(String(entry.lastUsedAt));
        if (!existsSync(dir)) {
          entry.worker.worktree_gone = true;
          entry.worker.status = "idle";
          await closeEntry(entry, { dropSession: false });
          const record = state.projects?.[entry.key];
          if (record !== undefined) {
            record.worktree_gone = true;
            record.sessionId = null;
            record.status = "idle";
          }
          persistState();
          log(`session: worker ${entry.key} — its workspace is gone; will start fresh`);
          continue;
        }
        const currentSessionMaxAgeMs = getSessionMaxAgeMs();
        const currentProjectIdleMs = getProjectIdleMs();
        if (currentSessionMaxAgeMs > 0 && age > currentSessionMaxAgeMs) {
          entry.worker.needsReplay = true;
          entry.worker.status = "idle";
          await closeEntry(entry, { dropSession: false });
          const record = state.projects?.[entry.key];
          if (record !== undefined) {
            record.needsReplay = true;
            record.sessionId = null;
            record.status = "idle";
          }
          persistState();
          log(`session: worker ${entry.key} reached max-age — will replay on the next dispatch`);
        } else if (currentProjectIdleMs >= 0 && idle > currentProjectIdleMs) {
          entry.worker.status = "idle";
          await closeEntry(entry, { dropSession: false });
          log(`session: worker ${entry.key} idle — closed; resume id kept`);
        }
        continue;
      }
      // A non-card key is a director lane: the key is its directory.
      if (entry.recycleAfterTurn !== null && entry.recycleAfterTurn !== undefined) {
        await maybeRecycleEntry(entry);
        continue;
      }
      const dir = entry.key;
      const age = now() - Date.parse(String(entry.startedAt));
      const idle = now() - Date.parse(String(entry.lastUsedAt));
      // A swept worktree takes its session with it; a stale key must not be
      // reused for a path that no longer exists.
      if (!existsSync(dir)) {
        await closeEntry(entry, { dropSession: true });
        log(`session: lane session ${entry.key} — its directory is gone; closed`);
        continue;
      }
      const currentSessionMaxAgeMs = getSessionMaxAgeMs();
      const currentProjectIdleMs = getProjectIdleMs();
      if (currentSessionMaxAgeMs > 0 && age > currentSessionMaxAgeMs) {
        await closeEntry(entry, { dropSession: true });
        log(`session: lane session ${entry.key} reached max-age — fresh next batch`);
      } else if (currentProjectIdleMs >= 0 && idle > currentProjectIdleMs) {
        await closeEntry(entry, { dropSession: false });
        log(`session: lane session ${entry.key} idle — closed; resume id kept`);
      }
    }
  }

  /**
   * Park a card whose worker session cannot be restored.
   *
   * A blocked session record is skipped by recovery and every re-dispatch
   * throws again, so the claim would sit `in_progress` until the board's stale
   * recovery — a 30-minute loop. `blocked/resource` is the honest state: the
   * loop could not run it, and a human must clear the cause and move it back.
   */
  /**
   * A triage that exhausted its turns. The producer is `done`, so there is no
   * legal move and no question to answer; record the failure on the card and
   * let `taskctl doctor` surface the unconsumed handoff.
   */
  function noteTriageFailed(ref, reason) {
    const card = String(ref ?? "");
    if (card === "") return;
    const body = [
      `The director could not consume this card's required handoff (${reason}).`,
      "",
      "The card stays `done`. Create the proposed downstream card, record `handoff_declined_round`, or clear `stage_handoff` if the handoff was withdrawn.",
    ].join("\n");
    runCli(
      opts,
      BOARD_ACTOR_ID,
      ["comment", "add", card, "--kind", COMMENT_KIND.NOTE, "--file", "-"],
      { actorKind: SYSTEM_KIND, input: body },
    );
  }

  /**
   * Settle a failed card handoff. A clean exit after an interrupt is transient
   * and takes the crash-recovery path; everything else keeps the attempt bound.
   * Below the bound the same claim is retried; at the bound the row is
   * terminal, so the card gets the execution hold instead of being left
   * `in_progress` for a stale recovery that may never come
   * (docs/scheduling.md, ADR 0009).
   *
   * @param {object} row queue row (one card)
   * @param {boolean} review
   * @param {string} error
   * @returns {Promise<{terminal: boolean}>}
   */
  async function settleFailedHandoff(row, review, error, outcome = null, options = {}) {
    // A transient exit has its own counter and its own interrupt re-check;
    // dispatch first so that arm is guarded by `settleTransientHandoff` alone.
    if (isTransientTurnError(outcome ?? error)) {
      return settleTransientHandoff(row, review, error, outcome, options);
    }
    // TP-0125 — a marker can arrive during the settle's own awaits (a board
    // re-read, a comment write). It outranks the failure: the card left the
    // claim cycle, so this turn must not spend an attempt.
    if (isRowInterrupted(row)) {
      const done = await settleInterrupted(row, sessions.get(row.worker_key));
      if (done?.ok !== true) {
        return { terminal: false, stale: false, ioFailed: true, error: done?.error, code: done?.code ?? null };
      }
      return { terminal: true, stale: isStaleCasResult(done) };
    }
    const label = review ? "review " : "worker ";
    // BM-03 — the failure_reason decides the retry. A whitelisted
    // infrastructure failure rides the attempt bound below; an agent, config
    // or unknown failure parks the card at once, because a retry re-spends a
    // paid turn on a failure that will repeat (docs/adr/0050).
    const reason = classifyTurnError(outcome ?? error);
    if (!isRetryableFailureReason(reason)) {
      // The park re-reads the card first: a card the human moved while the
      // turn unwound is not held (the same guard the crash bound uses); an
      // unreadable board never moves a card, and the stale-claim recovery
      // owns the claim instead.
      const live = revalidateCard === null ? null : await revalidateCard({ card: row.card, row });
      const closed = {
        ...dispatchFenceOf(row),
        status: QUEUE_STATUS.FAILED,
        error,
        failureReason: reason,
        ...storeOpts,
      };
      if (live?.ok === true && live.status !== STATUS_IN_PROGRESS) {
        const walked = completeCards(stateDir, [row.id], closed);
        if (walked.ok !== true) {
          return { terminal: false, stale: false, ioFailed: true, error: walked.error, code: walked.code ?? null };
        }
        if (!completedOwnRow(walked, row.id)) return { terminal: false, stale: true };
        log(`session: ${label}${row.card} is ${live.status} after a ${reason} failure — row failed, card not held`);
        return { terminal: true, stale: false };
      }
      if (live?.ok === false) {
        const walked = completeCards(stateDir, [row.id], closed);
        if (walked.ok !== true) {
          return { terminal: false, stale: false, ioFailed: true, error: walked.error, code: walked.code ?? null };
        }
        if (!completedOwnRow(walked, row.id)) return { terminal: false, stale: true };
        log(
          `session: ${label}${row.card} failed (${reason}) and could not be re-checked — row failed, the stale-claim recovery owns the claim`,
          { level: "warn" },
        );
        return { terminal: true, stale: false };
      }
      const walked = completeCards(stateDir, [row.id], closed);
      if (walked.ok !== true) {
        return { terminal: false, stale: false, ioFailed: true, error: walked.error, code: walked.code ?? null };
      }
      if (!completedOwnRow(walked, row.id)) {
        log(
          `session: ${label}${row.card} stale or unwalked ${reason} failure skipped (gen ${row.dispatch_gen ?? 0}, ok=${walked.ok}, updated=${walked.updated ?? 0}, stale=${walked.staleIds?.length ?? 0})`,
          { level: "warn", event: "stale_dispatch_settle_skipped", card: row.card, gen: row.dispatch_gen ?? 0 },
        );
        return { terminal: false, stale: true };
      }
      const policy = holdPolicyForFailureReason(reason);
      const subreason =
        reason === FAILURE_REASON.AGENT_NO_DELIVERY
          ? (options.noDeliveryContext?.subreason ??
            classifyNoDeliverySubreason({
              outcome,
              error,
              lastAssistantText: options.noDeliveryContext?.lastAssistantText ?? null,
              lastTool: options.noDeliveryContext?.lastTool ?? outcome?.lastTool ?? null,
              sessionExit: options.noDeliveryContext?.sessionExit ?? outcome?.sessionExit ?? null,
            }))
          : null;
      const lastTool = options.noDeliveryContext?.lastTool ?? options.turnEndDiag?.lastTool ?? outcome?.lastTool ?? null;
      const sessionExit =
        options.noDeliveryContext?.sessionExit ??
        options.turnEndDiag?.sessionExit ??
        outcome?.sessionExit ??
        null;
      const durationMs =
        options.noDeliveryContext?.durationMs ??
        options.turnEndDiag?.durationMs ??
        outcome?.turnDurationMs ??
        null;
      const turnEndLine = formatTurnEndDiagnostic({
        reason,
        subreason,
        lastTool,
        sessionExit,
        durationMs,
        delivered: false,
      });
      const holdBody =
        reason === FAILURE_REASON.AGENT_NO_DELIVERY
          ? formatNoDeliveryHoldBody({
              error,
              lastAssistantText: options.noDeliveryContext?.lastAssistantText ?? null,
              pendingWork: options.noDeliveryContext?.pendingWork === true,
              pendingBackgroundTasks: options.noDeliveryContext?.pendingBackgroundTasks ?? [],
              resumeAttempted: options.noDeliveryContext?.resumeAttempted === true,
              subreason,
              lastTool,
              sessionExit,
              durationMs,
              delivered: false,
            })
          : [
              `The loop stopped dispatching this card: its turn failed with a \`${reason}\` failure, which is not retried automatically.`,
              "",
              turnEndLine,
              "",
              String(error ?? "").slice(0, 500),
              "",
              "Fix the cause, then move this card back to `todo` (or `in_progress`).",
            ].join("\n");
      holdCard(opts, log, row.card, {
        code: policy.holdCode,
        blockedReason: policy.blockedReason,
        reason: error,
        body: holdBody,
      });
      log(
        `session: ${label}${row.card} failed (${reason}${subreason ? `/${subreason}` : ""}): ${error} — not retried; card held blocked/${policy.blockedReason}`,
        {
          level: "error",
          hold_code: policy.holdCode,
          blocked_reason: policy.blockedReason,
          ...(subreason === null ? {} : { subreason }),
          last_tool: formatLastToolSummary(lastTool),
          ...(sessionExit === null ? {} : { session_exit: sessionExit }),
          ...(durationMs === null ? {} : { duration_ms: durationMs }),
          delivered: false,
        },
      );
      return { terminal: true, stale: false };
    }
    // TP-0576 — the cap arm walks the row terminal and then holds the card on
    // the board; the record carries both facts so a crash between them is
    // redelivered (the drain completes the walk and applies the hold).
    const result = requeueCards(stateDir, [row.id], {
      ...dispatchFenceOf(row),
      error,
      failureReason: reason,
      resumeRejected: options.resumeRejected ?? null,
      delivery: {
        outcome: DELIVERY_OUTCOME.FAILED,
        report: error,
        hold: { code: "HANDOFF_FAILED", blockedReason: BLOCKED_REASON.RESOURCE },
      },
      ...storeOpts,
    });
    if (result.ok !== true) {
      return {
        terminal: false,
        stale: false,
        ioFailed: true,
        error: result.error ?? "unknown error",
        code: result.code ?? null,
      };
    }
    if (isStaleCasResult(result)) {
      log(`session: ${label}${row.card} stale failure requeue skipped (gen ${row.dispatch_gen ?? 0})`, {
        level: "warn",
        event: "stale_dispatch_settle_skipped",
        card: row.card,
        gen: row.dispatch_gen ?? 0,
      });
      return { terminal: false, stale: true };
    }
    if (result.failed > 0) {
      const attempts = Number(result.attempts?.[String(row.id)] ?? 0);
      log(
        `session: ${label}${row.card} failed (${reason}): ${error} — row failed after ${attempts} attempt(s); card held blocked/resource`,
        { level: "error" },
      );
      holdCard(opts, log, row.card, {
        code: "HANDOFF_FAILED",
        reason: error,
        body: [
          `The loop stopped dispatching this card after ${attempts} failed handoff turn(s) (last failure: \`${reason}\`).`,
          "",
          String(error ?? "").slice(0, 500),
          "",
          "It will not be retried automatically. Fix the cause, then move this card back to `todo` (or `in_progress`).",
        ].join("\n"),
      });
      return { terminal: true, stale: false };
    }
    if (result.requeued > 0) {
      log(`session: ${label}${row.card} failed (${reason}): ${error} — requeued`);
      return { terminal: false, stale: false };
    }
    log(`session: ${label}${row.card} failed (${reason}): ${error} — no live row to requeue`, {
      level: "warn",
    });
    return { terminal: false, stale: true };
  }

  /**
   * Settle a transient turn — the clean exit an interrupted child leaves
   * behind. It is a crash, not a delivery failure: the row is returned to
   * pending without spending an attempt, and the crash-recovery counter bounds
   * it (three in a row park the card, exactly as an unrestorable session does).
   *
   * At the bound the card is re-read **before** it is parked: the turn may have
   * delivered (or a human may have moved it) while it was unwinding. Only a
   * card still `in_progress` is held; a card that moved is left alone.
   *
   * @param {object} row queue row (one card)
   * @param {boolean} review
   * @param {string} error
   * @returns {Promise<{terminal: boolean, stale?: boolean}>}
   */
  async function settleTransientHandoff(row, review, error, outcome = null, options = {}) {
    // TP-0125 — a claim-cycle exit outranks the transient failure: it spends
    // neither an attempt nor a recovery.
    if (isRowInterrupted(row)) {
      const done = await settleInterrupted(row, sessions.get(row.worker_key));
      if (done?.ok !== true) {
        return { terminal: false, stale: false, ioFailed: true, error: done?.error, code: done?.code ?? null };
      }
      return { terminal: true, stale: isStaleCasResult(done) };
    }
    const label = review ? "review " : "worker ";
    const result = resumeCards(stateDir, [row.id], {
      ...dispatchFenceOf(row),
      error,
      failureReason: classifyTurnError(outcome ?? error),
      resumeRejected: options.resumeRejected ?? null,
      ...storeOpts,
    });
    if (result.ok !== true) {
      return {
        terminal: false,
        stale: false,
        ioFailed: true,
        error: result.error ?? "unknown error",
        code: result.code ?? null,
      };
    }
    if (isStaleCasResult(result)) {
      log(`session: ${label}${row.card} stale clean-exit resume skipped (gen ${row.dispatch_gen ?? 0})`, {
        level: "warn",
        event: "stale_dispatch_settle_skipped",
        card: row.card,
        gen: row.dispatch_gen ?? 0,
      });
      return { terminal: false, stale: true };
    }
    if (result.failed > 0) {
      const live = revalidateCard === null ? null : await revalidateCard({ card: row.card, row });
      if (live?.ok === true && live.status !== STATUS_IN_PROGRESS) {
        log(
          `session: ${label}${row.card} is ${live.status} after the clean exit — not parked`,
        );
        return { terminal: true, stale: false };
      }
      if (live?.ok === false) {
        // Fail-soft: an unreadable board never moves a card. The row is closed
        // and the ordinary stale-claim recovery owns the claim.
        log(
          `session: ${label}${row.card} could not be re-checked after repeated clean exits — not parked`,
          { level: "warn" },
        );
        return { terminal: true, stale: false };
      }
      parkCard(
        row.card,
        `the turn exited cleanly without a result: ${error}`,
        BLOCKED_REASON.RESOURCE,
        review
          ? DISPATCH_REJECT_REASON.REVIEW_SESSION_UNRESTORABLE
          : DISPATCH_REJECT_REASON.WORKER_SESSION_UNRESTORABLE,
      );
      log(
        `session: ${label}${row.card} parked after repeated clean exits: ${error}`,
        { level: "error" },
      );
      return { terminal: true, stale: false };
    }
    if (result.resumed > 0) {
      log(`session: ${label}${row.card} clean exit: ${error} — requeued, no attempt spent`);
      return { terminal: false, stale: false };
    }
    log(`session: ${label}${row.card} clean exit: ${error} — no live row to requeue`, {
      level: "warn",
    });
    return { terminal: false, stale: true };
  }

  /**
   * Park an evolution whose decision row spent its two attempts, `no_plan`.
   *
   * The marker is written before the move (the same order every hold uses): it
   * is what stops the evolution phase from enqueueing the same round again, and
   * what tells the person which round stopped. `loop_hold_at` is the crash
   * witness: without it the phase cannot tell a marker whose move never landed
   * (replay the move) from a hold the person released (leave it to them). A
   * failed marker write does not stop the park — the question is the human's,
   * and the phase's own marker check is a second guard.
   */
  function holdEvolutionNoPlan(row, reason) {
    const ref = String(row?.card ?? "");
    if (ref === "") return;
    const round = Number(row?.round ?? row?.delivery_round ?? 1);
    const marked = runCli(
      opts,
      BOARD_ACTOR_ID,
      [
        "issue", "meta", ref,
        "--meta", "loop_hold_code=no_plan",
        "--meta", `loop_hold_round=${Number.isFinite(round) ? round : 1}`,
        "--meta", `loop_hold_at=${nowIso(now)}`,
      ],
      { actorKind: SYSTEM_KIND },
    );
    if (!marked.ok) {
      log(`hold ${ref}: the no_plan marker could not be written (${marked.error})`, { level: "warn" });
    }
    const what = row.checkpoint === true ? "checkpoint" : "replan";
    const body = [
      `The loop could not get a ${what} for this evolution (${reason}).`,
      "",
      "Its decision row ended the automatic path. The evolution's goal and its next increment are a",
      "person's to decide: repair the director lane or plan by hand, then move this card back to",
      "`todo` (or `in_progress`), or cancel the evolution.",
    ].join("\n");
    holdCard(opts, log, ref, {
      code: "no_plan",
      reason,
      blockedReason: BLOCKED_REASON.DECISION,
      body,
    });
  }

  /**
   * Apply a settled checkpoint's **epoch** decision (ADR 0027 §6.3, TP-0233).
   *
   * `continue` and `adjust` renew the slice: the loop writes
   * `meta.checkpoint_round = round - 1` (the round before the one the decision
   * audited), so the next slice's replan is not immediately another checkpoint.
   * The write is idempotent (a replay writes the same value) and best-effort: a
   * concurrent edit that loses the CAS is logged, and the decision itself is
   * already the board's record. `stop` and `escalate` write nothing here — the
   * workflow phase owns both (no plan; one `escalation` hold).
   *
   * @param {object} row the settled queue row (`card`, `round`)
   * @param {unknown} decision the probe's decision
   */
  function applyCheckpointEpoch(row, decision) {
    const what = typeof decision === "string" ? decision.trim() : "";
    if (what !== "continue" && what !== "adjust") return;
    const ref = String(row?.card ?? "");
    const round = Number(row?.round ?? row?.delivery_round);
    if (ref === "" || !Number.isFinite(round) || round < 1) return;
    const written = runCli(
      opts,
      BOARD_ACTOR_ID,
      ["issue", "meta", ref, "--meta", `checkpoint_round=${round - 1}`],
      { actorKind: SYSTEM_KIND },
    );
    if (!written.ok) {
      log(
        `checkpoint ${ref}: the new slice baseline could not be written (${written.error})`,
        { level: "warn" },
      );
    }
  }

  function parkCard(
    ref,
    reason,
    blockedReason = BLOCKED_REASON.RESOURCE,
    code = DISPATCH_REJECT_REASON.WORKER_SESSION_UNRESTORABLE,
  ) {
    const card = String(ref ?? "");
    if (card === "") return;
    const body = [
      `The loop could not restore this card's session (${reason}).`,
      "",
      "It will not be dispatched again automatically. Fix the cause (the agent CLI, the session, the workspace), then move this card back to `todo` or `in_progress`.",
    ].join("\n");
    holdCard(opts, log, card, { code, reason, blockedReason, body });
  }

  /**
   * A crash leaves a worker row `processing` and its session record durable.
   * Return the row to pending **without** an attempt so the next tick resumes
   * the same conversation; a replay or a fresh open is never a second worker.
   *
   * Runs as the background reattach pass, after the tick and heartbeat start.
   * The optional deadline is the whole pass's bound: a group that would begin
   * after it is recorded as `reattach_timeout` and left to the stale-claim
   * recovery, never allowed to hold the startup window open.
   *
   * @param {{deadline?: number|null}} [options]
   */
  async function recoverWorkerSessions(options = {}) {
    const deadline = Number.isFinite(options.deadline) ? options.deadline : null;
    const read = readCards(stateDir);
    if (read.error !== null) {
      log(`session: reattach could not read the card queue: ${read.error}`, { level: "warn" });
      return { ok: false, resumed: 0, timedOut: 0, failed: 0, failedIds: [], error: read.error };
    }
    const workers = readWorkerSessions(stateDir).workers;
    // TP-0125 — a row named by an interrupt marker is the drain's, not the
    // reattach pass's. Resuming it here would open the very conversation the
    // marker exists to discard; the startup drain runs first, and this skip is
    // the second guard for the window between them.
    const interruptIndex = readInterruptRequestIndex(stateDir);
    const ids = [];
    const timedOut = [];
    for (const row of read.value.cards) {
      if (row.status !== QUEUE_STATUS.PROCESSING) continue;
      if (typeof row.worker_key !== "string" || row.worker_key === "") continue;
      if (interruptRequestForRow(interruptIndex, row) !== null) continue;
      const record = workers[row.worker_key];
      if (record === undefined || record.blocked === true) continue;
      if (!started) break;
      if (deadline !== null && now() > deadline) {
        timedOut.push(String(row.card ?? ""));
        continue;
      }
      // The turn may have delivered just before the crash. Resuming it would
      // re-prompt a card that already left the work state; complete the row
      // locally instead (the board is the durable record).
      if (revalidateCard !== null) {
        const live = await revalidateCard({ card: row.card, row });
        if (live?.ok === true && live.status !== STATUS_TODO && live.status !== STATUS_IN_PROGRESS) {
          completeCards(stateDir, [row.id], {
            status: QUEUE_STATUS.DONE,
            error: `not resumed: card is ${live.status ?? UNKNOWN_VALUE}`,
          });
          log(`session: ${row.card} is ${live.status ?? UNKNOWN_VALUE} — recovered row completed without a resume`);
          continue;
        }
      }
      ids.push(String(row.id));
    }
    if (timedOut.length > 0) {
      // One record for the whole pass; the startup continues, and these rows
      // are recoverable work, not a failure.
      log(
        `session: reattach timed out for ${timedOut.join(", ")} — the stale-claim recovery owns them`,
        { level: "warn", event: "reattach_timeout", cards: timedOut },
      );
    }
    if (ids.length === 0) {
      return { ok: true, resumed: 0, timedOut: timedOut.length, failed: 0, failedIds: [], error: null };
    }
    const resumed = resumeCards(stateDir, ids, { error: "worker session recovered; resuming" });
    for (const row of read.value.cards) {
      if (!ids.includes(String(row.id))) continue;
      const key = row.worker_key;
      if (typeof key === "string" && state.projects?.[key] !== undefined) {
        state.projects[key] = {
          ...state.projects[key],
          status: "idle",
          lastError: null,
        };
      }
    }
    persistState();
    if (resumed.failed > 0) {
      for (const id of resumed.failedIds ?? []) {
        const row = read.value.cards.find((entry) => String(entry.id) === id);
        if (row === undefined) continue;
        // A review gets a code of its own so the hold is legible, but it is
        // parked like a worker: leaving it un-owned lets the next poll plan a
        // fresh review for the same round and the crash loop never ends.
        parkCard(
          row.card,
          "repeated crash recoveries",
          BLOCKED_REASON.RESOURCE,
          String(row.role ?? ROLE_LANE.WORKER) === "reviewer"
            ? DISPATCH_REJECT_REASON.REVIEW_SESSION_UNRESTORABLE
            : DISPATCH_REJECT_REASON.WORKER_SESSION_UNRESTORABLE,
        );
      }
      log(
        `session: ${resumed.failed} worker row(s) stopped after repeated crash recoveries — ` +
          "the cards are parked for a human",
        { level: "error" },
      );
    }
    log(`session: recovered ${resumed.resumed} worker session(s) for resume`, { level: "debug" });
    return { ...resumed, timedOut: timedOut.length };
  }

  let lockToken = null;

  async function acquireLock() {
    const ready = ensureStateDir(stateDir);
    if (!ready.ok) {
      return { ok: false, holder: null, error: `state directory is not writable — ${ready.error}` };
    }
    // The same `wx` lock the queue uses: the pool lock is never stolen from a
    // live pid, so a wedged-but-alive pool is one process, not two. A dead
    // holder (a crash) is reclaimed without waiting for a timeout.
    const lock = acquireFileLock(lockFile(stateDir), {
      retries: 0,
      stealAlive: false,
      // Two pools in one process are two owners: the second is refused, not
      // admitted through the re-entry shortcut.
      reentrant: false,
    });
    if (!lock.acquired) {
      const pid = lock.holder?.pid ?? null;
      return {
        ok: false,
        holder: lock.holder,
        error: pid === null ? "session pool already running" : `session pool already running (pid ${pid})`,
      };
    }
    lockToken = lock.token;
    return { ok: true, holder: null };
  }

  function releaseLock() {
    if (lockToken === null) return;
    releaseFileLock(lockFile(stateDir), lockToken);
    lockToken = null;
  }

  return {
    get sessions() {
      return sessions;
    },
    get ledger() {
      return ledger;
    },
    async start() {
      poolAbortController = new AbortController();
      captureOwnership();
      const lock = await acquireLock();
      if (!lock.ok) return lock;
      // The previous incarnation's children die before anything resumes their
      // conversations; otherwise `--resume` opens a second process for the same
      // session and the card executes twice.
      const reaped = await reapPreviousChildren();
      // The lock is the ownership fact; the phase now says the pool is up. The
      // slow reattach pass is not part of start(): `runSession` starts the tick
      // and heartbeat first, then runs it in the background, so a board read in
      // reattach never holds the startup window open.
      phase = POOL_VERDICT.RUNNING;
      started = true;
      lastOrphanScanAt = now();
      persistState();
      return { ok: true, reaped: reaped.reaped };
    },
    /**
     * Publish `phase:starting` before `start()` is attempted, so the startup
     * window is a live pool to every reader instead of an absent one. Never
     * clobber a live pool's state; `start()` will refuse the lock anyway.
     *
     * @returns {{ok: boolean, reason?: string, previousPoolPid?: number|null}}
     */
    announceStarting() {
      const prior = readJsonFile(sessionsFile(stateDir), null).value;
      if (prior !== null && typeof prior === "object") {
        const priorVerdict = poolVerdict({
          poolPid: prior.poolPid,
          poolPidStart: prior.poolPidStart ?? null,
          phase: prior.phase,
          startStartedAt: prior.startStartedAt ?? null,
          heartbeatAt: prior.heartbeatAt ?? null,
          now,
          isAlive,
        });
        if (priorVerdict.live) {
          return { ok: false, reason: `a pool is already ${priorVerdict.verdict}` };
        }
      }
      captureOwnership();
      phase = POOL_VERDICT.STARTING;
      persistState();
      return { ok: true, previousPoolPid };
    },
    /**
     * TP-0277 — the 1 s fast path beside `recoverStaleCards`'s `2 × turn`
     * fallback. A `processing` row whose worker process is gone returns to
     * `pending` here, so a dead card is not stalled for two hours.
     *
     * A turn this pool is really running is skipped twice over — its row is in
     * the in-flight registry and its session is busy — and another live pool's
     * claim is skipped inside the executor, so a live process is never
     * preempted. A row at a counter's cap is parked exactly as the startup
     * recovery parks it. This pass never consults dispatch gating: it only
     * makes work available, it never starts a turn.
     *
     * @returns {ReturnType<typeof recoverDeadRows>}
     */
    recoverDeadRowsNow() {
      if (!started || enospcCircuit.open) {
        return {
          ok: true,
          scanned: 0,
          reowned: 0,
          resumed: 0,
          requeued: 0,
          parked: 0,
          failed: [],
          error: null,
          ...(enospcCircuit.open ? { enospcPaused: true } : {}),
        };
      }
      const skipIds = [
        ...[...inFlightJobs.values()].map((job) => String(job.rowId)),
        ...pendingSettlementRowIds(),
      ];
      const skipKeys = [...inFlightKeys, ...pendingSettlementKeys()];
      for (const [key, entry] of sessions) {
        if (entry.busy === true) skipKeys.push(key);
      }
      const result = recoverDeadRows(stateDir, {
        isAlive,
        poolPid: process.pid,
        skipIds,
        skipKeys,
        ...storeOpts,
      });
      if (result.ok === false && isEnospcError(result)) {
        openEnospcCircuit({
          reason: result.error,
          code: result.code ?? "ENOSPC",
          source: "recoverDeadRows",
        });
        return result;
      }
      for (const failed of result.failed) {
        parkCard(failed.card, failed.reason, BLOCKED_REASON.RESOURCE, failed.code);
        log(`session: parked ${failed.card} after dead-row recovery: ${failed.code}`, {
          level: "warn",
          event: "dead_row_parked",
        });
      }
      if (result.resumed + result.requeued + result.reowned + result.parked > 0) {
        log(
          `session: dead-row scan recovered ${result.resumed} resumable, ` +
            `${result.requeued} requeued, ${result.reowned} re-owned, ${result.parked} parked`,
          { level: "debug", event: "dead_row_recovery" },
        );
      }
      if (result.ok === false && result.error !== null) {
        log(`session: dead-row scan failed: ${result.error}`, { level: "warn" });
      }
      return result;
    },
    /**
     * The background reattach pass. Bounded per group: one slow board read is
     * enough to fill the budget, so the rest are recorded as `reattach_timeout`
     * and left for the stale-claim recovery instead of holding startup open.
     */
    async reattachOnStart() {
      if (!started) return { ok: true, resumed: 0, timedOut: 0, failed: 0, failedIds: [] };
      const recovered = await recoverWorkerSessions({ deadline: now() + POOL_REATTACH_MAX_MS });
      // The board rows a dead pool left `running` are closed from the same
      // startup pass; the recovery above may have resumed some of them, so it
      // runs after. Its own independent budget keeps it off the reattach path.
      try {
        await reconcileBoardSessions(now() + RECONCILE_BOARD_BUDGET_MS);
      } catch (err) {
        log(`session: board session reconciliation failed: ${err.message}`, { level: "warn" });
      }
      return recovered;
    },
    async stop(options = {}) {
      started = false;
      phase = "stopped";
      poolAbortController.abort();
      // TP-0850 — wait briefly for aborted in-flight card heartbeat `runCliAsync`
      // children to terminate (SIGTERM -> SIGKILL) so none survive pool shutdown.
      if (activeCardHeartbeats.size > 0) {
        await drainInFlight(Promise.allSettled([...activeCardHeartbeats]), 2_500);
      }
      // TP-0275 — the turns live outside the planner now, so the planner's drain
      // is no longer enough: give every in-flight send and its settlement the
      // same bounded window. The drain runs before the pools close, exactly as
      // the planner drain does, so a turn that finishes inside the window
      // settles normally instead of being killed and counted as a failure. An
      // unsettled turn is abandoned exactly as before.
      const drainMs =
        Number.isFinite(options.drainMs) && options.drainMs >= 0
          ? Number(options.drainMs)
          : STOP_DRAIN_MS;
      if (activeSettlements.size > 0) {
        const drained = await drainInFlight(Promise.allSettled([...activeSettlements]), drainMs);
        if (!drained) {
          log(`session: settlement chain outlived ${drainMs}ms — stopping anyway`, {
            level: "warn",
            event: "stop_drain_timeout",
          });
        }
      }
      if (pendingSettlements.size > 0 && !enospcCircuit.open) {
        await drainInFlight(drainPendingSettlements({ force: true }), Math.min(drainMs, 2_000));
      }
      // Every kind's pool is ours to close. An injected pool (tests) is not:
      // its owner decides when it ends.
      let poolCloseFailed = false;
      const leakedServers = [];
      const readPoolPids = (target) => {
        if (Array.isArray(target?.pids)) {
          return target.pids
            .map(Number)
            .filter((pid) => Number.isInteger(pid) && pid > 1 && pid !== process.pid);
        }
        const single = Number(target?.pid);
        return Number.isInteger(single) && single > 1 && single !== process.pid ? [single] : [];
      };
      for (const [kind, pool] of kindPools.entries()) {
        const preClosePids = readPoolPids(pool);
        const preCloseTokens = new Map();
        for (const pid of preClosePids) {
          preCloseTokens.set(pid, getStartToken(pid));
        }
        let closeErr = null;
        try {
          await pool.close();
        } catch (err) {
          closeErr = err;
          poolCloseFailed = true;
          log(`session: pool close failed: ${err.message}`, {
            level: "error",
            event: "pool_close_failed",
            actorKind: kind,
            ...(err?.code ? { code: err.code } : {}),
          });
        }
        const postClosePids =
          closeErr !== null || Array.isArray(pool?.pids) ? readPoolPids(pool) : [];
        const candidatePids = new Set(postClosePids);
        const errPid = Number(closeErr?.details?.pid);
        if (closeErr !== null && Number.isInteger(errPid) && errPid > 1 && errPid !== process.pid) {
          candidatePids.add(errPid);
        }
        if (closeErr !== null && candidatePids.size === 0) {
          for (const pid of preClosePids) candidatePids.add(pid);
        }
        for (const pid of candidatePids) {
          const pidStart = preCloseTokens.get(pid) ?? getStartToken(pid);
          if (pidMatches(pid, pidStart, { isAlive, startToken: getStartToken })) {
            leakedServers.push({
              kind:
                typeof pool?.actorKind === "string" && pool.actorKind !== ""
                  ? pool.actorKind
                  : kind,
              pid,
              pidStart,
              error: closeErr?.message ?? `${kind} server child process still alive after pool stop`,
            });
          }
        }
      }
      kindPools.clear();
      // A stopped pool owns no live turn: close any board row still saying
      // running, within a bounded window so shutdown cannot hang the service.
      // Only the lock owner may write, like the state file itself.
      if (lockToken !== null) {
        const deadline = Date.now() + RECONCILE_BOARD_BUDGET_MS;
        for (const entry of [...sessions.values()]) {
          if (Date.now() > deadline) break;
          await drainBoardSessionSync(entry);
          closeBoardSession(entry, SESSION_STATUS.CLOSED);
        }
      }
      const recordedLeakedPids = new Set();
      for (const record of Object.values(state.projects ?? {})) {
        if (record?.leaked === true) {
          const pid = Number(record?.pid);
          if (Number.isInteger(pid) && pid > 1) recordedLeakedPids.add(pid);
        }
      }
      for (const entry of [...sessions.values()]) {
        const stored = state.projects?.[entry.key];
        const rawPid = entry.handle?.pid ?? stored?.pid ?? null;
        const pid = Number.isInteger(rawPid) && rawPid > 1 ? rawPid : null;
        const pidStart = pid !== null ? (startTokenFor(entry, pid) ?? stored?.pidStart ?? null) : null;
        const ownedProcess = entry.handle?.ownsProcess !== false;
        const stillAlive =
          ownedProcess &&
          ((typeof entry.handle?.exited === "boolean" && entry.handle.exited === false) ||
            (pid !== null &&
              pid !== process.pid &&
              (poolCloseFailed || injectedKindPool === null) &&
              pidMatches(pid, pidStart, { isAlive, startToken: getStartToken })));
        if (stillAlive && pid !== null) {
          recordedLeakedPids.add(pid);
          state.projects[entry.key] = {
            ...(stored ?? { actorKind: entry.actorKind ?? opts.actorKind ?? "claude", cwd: entry.cwd ?? null }),
            pid,
            pidStart,
            leaked: true,
            leakedAt: nowIso(now),
            closeMethod: "leaked",
            closedAt: nowIso(now),
          };
          log(`session: pool stop left leaked child pid=${pid} for ${entry.key}`, {
            level: "error",
            event: "session_close_leaked",
            key: entry.key,
            pid,
            pidStart,
          });
        } else if (stored !== undefined && stored.leaked !== true) {
          state.projects[entry.key] = {
            ...stored,
            pid: null,
            pidStart: null,
            leaked: false,
            closedAt: nowIso(now),
          };
        }
        sessions.delete(entry.key);
      }
      for (const server of leakedServers) {
        if (recordedLeakedPids.has(server.pid)) continue;
        recordedLeakedPids.add(server.pid);
        const leakKey = `leaked:server:${server.kind}:${server.pid}`;
        state.projects[leakKey] = {
          actorKind: server.kind,
          cwd: process.cwd(),
          pid: server.pid,
          pidStart: server.pidStart,
          leaked: true,
          dropped: true,
          leakedAt: nowIso(now),
          closeMethod: "leaked",
          lastCloseError: server.error,
          closedAt: nowIso(now),
        };
        log(`session: pool stop left leaked shared server pid=${server.pid} for ${leakKey}`, {
          level: "error",
          event: "session_close_leaked",
          key: leakKey,
          actorKind: server.kind,
          pid: server.pid,
          pidStart: server.pidStart,
        });
      }
      // Only the lock owner may publish the stopped state: a start that never
      // took the lock (another pool owns it) must not clobber that pool's file.
      if (lockToken !== null) {
        persistState();
        releaseLock();
      }
      return { ok: true };
    },
    async tick(options = {}) {
      // TP-0847: run idle eviction and OS orphan reaping even while ENOSPC is
      // open (zero disk writes — `persistState()` defers via `stateDirty` and
      // `scanOrphans()` skips disk-mutating `reapOrphanedSessions()`).
      const runMaintenanceReap = async () => {
        await evictIdle();
        if (orphanScanMs > 0) {
          if (lastOrphanScanAt === null) lastOrphanScanAt = now();
          else if (now() - lastOrphanScanAt >= orphanScanMs) await scanOrphans();
        }
      };

      // TP-0828 — when the ENOSPC circuit breaker is open, suppress 1 s disk
      // writes and error-log storms; probe disk recovery at low frequency and
      // prioritize replaying `pendingSettlements` once space returns.
      if (enospcCircuit.open) {
        if (enospcCircuit.nextProbeAt !== null && now() < enospcCircuit.nextProbeAt) {
          await runMaintenanceReap();
          return {
            cards: { ok: true, dispatched: 0, scheduled: 0, enospcPaused: true },
            pendingSettlements: pendingSettlements.size,
          };
        }
        const probe = await probeEnospcRecovery();
        if (probe.open) {
          await runMaintenanceReap();
          return {
            cards: { ok: true, dispatched: 0, scheduled: 0, enospcPaused: true },
            pendingSettlements: pendingSettlements.size,
          };
        }
      }
      // Prioritize replaying any deferred in-memory settlements before claiming
      // or dispatching new work.
      if (pendingSettlements.size > 0) {
        await drainPendingSettlements();
        if (enospcCircuit.open) {
          await runMaintenanceReap();
          return {
            cards: { ok: true, dispatched: 0, scheduled: 0, enospcPaused: true },
            pendingSettlements: pendingSettlements.size,
          };
        }
      }
      // Liveness does not depend on the pass: the heartbeat timer keeps beating
      // even while a card turn runs, so a long turn is never a wedge.
      persistState();
      if (enospcCircuit.open) {
        await runMaintenanceReap();
        return {
          cards: { ok: true, dispatched: 0, scheduled: 0, enospcPaused: true },
          pendingSettlements: pendingSettlements.size,
        };
      }
      try {
        if (options.dispatchOnly === true) {
          // TP-0275 — the resident pool's shape: plan, start the sends, return.
          // The chain settles them as they finish.
          const planned = await planCards();
          if (planned.ok === true) scheduleSettlements(planned.jobs, planned.sends);
          else log(`session: dispatch plan failed: ${planned.error}`);
          await runMaintenanceReap();
          lastTickOkAt = nowIso(now);
          return {
            cards: {
              ok: planned.ok,
              ...(planned.ok === true ? {} : { error: planned.error }),
              dispatched: 0,
              scheduled: planned.jobs?.length ?? 0,
            },
          };
        }
        const cardResult = await routeCards();
        await runMaintenanceReap();
        // Display-only: the age of the last *successful* tick. A fast failing
        // tick is degradation, not a wedge, so it is not a kill signal.
        lastTickOkAt = nowIso(now);
        return { cards: cardResult };
      } finally {
        if (!enospcCircuit.open) persistState();
      }
    },
    async routeCards(options = {}) {
      return routeCards(options);
    },
    async routeQuestionsNow() {
      if (enospcCircuit.open) return 0;
      return routeQuestionsNow();
    },
    /** TP-0125 — consume the cross-process interrupt requests. */
    async drainInterrupts() {
      if (enospcCircuit.open) return { ok: true, interrupted: 0, pending: 0, skipped: 0, error: null };
      return drainInterrupts();
    },
    /** TP-0576 — consume the pending-delivery records a crash left behind. */
    async drainDeliveries() {
      if (enospcCircuit.open) return { ok: true, delivered: 0, remaining: 0, error: null };
      return drainDeliveries();
    },
    /** BM-12 — consume cross-process mid-run steering supplements (always after drainInterrupts). */
    async drainSupplements() {
      if (enospcCircuit.open) return { ok: true, delivered: 0, deferred: 0, failed: 0 };
      return drainSupplements();
    },
    /** TP-0828 — replay deferred in-memory settlements. */
    async drainPendingSettlements(options = {}) {
      return drainPendingSettlements(options);
    },
    /** TP-0828 — run one ENOSPC recovery probe. */
    async probeEnospcRecovery() {
      return probeEnospcRecovery();
    },
    /** TP-0828 — whether the ENOSPC circuit breaker is currently open. */
    isEnospcOpen() {
      return enospcCircuit.open === true;
    },
    /** TP-0828 — latest evaluated host disk gate snapshot. */
    diskGateStatus() {
      return { ...lastDiskGate };
    },
    /** BM-12 — backstop pull of open supplements for live runs (covers missed SSE frames). */
    async reconcileSupplements() {
      return reconcileSupplements();
    },
    async evictIdle() {
      return evictIdle();
    },
    /** TP-0837 — drain-on-config-change recycling for one actor kind. */
    async invalidateKind(actorKind, options = {}) {
      return invalidateKind(actorKind, options);
    },
    /** TP-0837 — update the persisted runtime-watch observability snapshot. */
    setRuntimeWatchSnapshot(snapshot) {
      runtimeWatchSnapshot =
        snapshot && typeof snapshot === "object" ? { ...snapshot } : null;
      persistState();
    },
    /** TP-0837 — current per-kind config generations. */
    kindGenerations() {
      return Object.fromEntries(kindGenerations);
    },
    /** TP-0799 — scan for and reap leaked or untracked orphaned agent child processes. */
    async scanOrphans() {
      return scanOrphans();
    },
    /** TP-0829 — scan for stalled orphaned sessions and settle, reap+resume, or escalate. */
    async reapOrphanedSessions() {
      return reapOrphanedSessions();
    },
    persistState,
    status() {
      const cards = readCards(stateDir).value.cards;
      const workerEntries = [...sessions.values()].filter((entry) => isWorkerKey(entry.key));
      const workerState = {
        open: workerEntries.length,
        running: 0,
        paused: 0,
        stale: 0,
        blocked: 0,
        byRole: { worker: 0, reviewer: 0 },
        byResumeState: { fresh: 0, resumed: 0, resumed_by_replay: 0, stale: 0 },
      };
      for (const entry of workerEntries) {
        const status = String(entry.worker?.status ?? "idle");
        if (Object.hasOwn(workerState, status)) workerState[status] += 1;
        const role = entry.role === "reviewer" ? "reviewer" : ROLE_LANE.WORKER;
        workerState.byRole[role] += 1;
        const resumeState = String(entry.worker?.resumeState ?? "fresh");
        if (Object.hasOwn(workerState.byResumeState, resumeState)) {
          workerState.byResumeState[resumeState] += 1;
        }
      }
      return {
        running: started,
        controlMode,
        projects: state.projects ?? {},
        workers: workerState,
        openSessions: [...sessions.keys()],
        orphanScan: { ...orphanStats },
        liveSubagents: liveSubagents(ledger).length,
        cardPending: cards.filter((card) => card.status === QUEUE_STATUS.PENDING).length,
        cardProcessing: cards.filter((card) => card.status === QUEUE_STATUS.PROCESSING).length,
        questionPending: cards.filter(
          (card) => String(card.queue_kind ?? "") === QUEUE_KIND.QUESTION && card.status === QUEUE_STATUS.PENDING,
        ).length,
        pendingSettlements: pendingSettlements.size,
        enospcCircuit: {
          open: enospcCircuit.open,
          openedAt: enospcCircuit.openedAt === null ? null : new Date(enospcCircuit.openedAt).toISOString(),
          nextProbeAt: enospcCircuit.nextProbeAt === null ? null : new Date(enospcCircuit.nextProbeAt).toISOString(),
          trips: enospcCircuit.trips,
          lastError: enospcCircuit.lastError,
          lastCode: enospcCircuit.lastCode,
        },
        diskGate: { ...lastDiskGate },
        runtimeWatch: {
          ...(runtimeWatchSnapshot ?? {}),
          kindGenerations: Object.fromEntries(kindGenerations),
          lastRecycle,
        },
      };
    },
  };
}

/**
 * The long-running `--session` entry. `deps` is the in-process seam the tests
 * use; production passes only `opts`.
 *
 * @param {object} opts
 * @param {{log?: (line: string, meta?: object) => void, kindPool?: object, now?: () => number,
 *   isAlive?: (pid: number) => boolean, signal?: AbortSignal, onFirstTick?: () => void,
 *   deadRowScanMs?: number, poolHeartbeatMs?: number, stopDrainMs?: number,
 *   deliveryScanMs?: number}} [deps]
 */
export async function runSession(opts, deps = {}) {
  const log = deps.log ?? (() => {});
  // The resident sessions load skills by name: the director lane runs
  // `meerkat-director`, and workers/reviewers use the board skill. A missing
  // install is a hard error, not a session that silently cannot work. The director
  // is found wherever its skill is installed (the primary kind first): its location
  // is routing, not a config value.
  const home = opts.home ?? homedir();
  const paths = agentPaths(home, opts.actorKind ?? "claude");
  const director = resolveDirectorSkill(home, opts.actorKind ?? "claude", opts.kindOrder);
  const missing = [
    director.exists ? null : director.skillDir,
    existsSync(join(paths.boardSkill, "SKILL.md")) ? null : paths.boardSkill,
  ].filter((dir) => dir !== null);
  if (missing.length > 0) {
    log(
      `session: missing skill(s): ${missing.join(", ")} — run ` +
        `\`install.sh --target ${opts.actorKind ?? "claude"}\` first`,
    );
    // EX_CONFIG: no restart can install a skill. systemd is told not to restart
    // this exit (`RestartPreventExitStatus=78`); launchd has no equivalent and
    // leans on its throttle.
    return 78;
  }
  const pool = createSessionPool({
    opts,
    log,
    kindPool: deps.kindPool,
    now: deps.now,
    isAlive: deps.isAlive,
    orphanScanMs: deps.orphanScanMs,
    processInspector: deps.processInspector,
    fs: deps.fs,
    diskFreeGb: deps.diskFreeGb,
    readDiskFreeGb: deps.readDiskFreeGb,
    enospcProbeMs: deps.enospcProbeMs,
    enospcProbeBackoffMs: deps.enospcProbeBackoffMs,
    settlementRetryBackoffMs: deps.settlementRetryBackoffMs,
    revalidateCard: (input) => readCardForRedispatch(opts, input.card, log),
    readCardLiveness: (input) => readCardLiveness(opts, input.card, log),
    readOpenQuestion: (input) => readOpenQuestionForCard(opts, input.card, log),
    readQuestionOutcome: (input) =>
      readQuestionOutcome(opts, input.card, input.questionId, log),
    routeOutcome: (input) => readRouteOutcome(opts, input.card, log),
    triageOutcome: (input) => readTriageOutcome(opts, input.card, input.round, log),
    intakeOutcome: (input) => readIntakeOutcome(opts, input.requestId, log),
    replanOutcome: (input) => readReplanOutcome(opts, input, log),
    checkpointOutcome: (input) => readCheckpointOutcome(opts, input, log),
  });
  let started;
  try {
    // The startup window is published before `start()`: another reader must
    // see a live `starting` pool, never an absent one, between this process
    // claiming the loop and its first heartbeat.
    pool.announceStarting();
    started = await pool.start();
  } catch (err) {
    // A throw used to escape as an unhandled rejection and kill the pool with
    // no record. 5 is the "cannot run as invoked" code the missing-skill path
    // above already returns; the record names the failed phase.
    log(`session: pool start failed: ${err?.message ?? String(err)}`, {
      level: "error",
      event: "pool_start_failed",
    });
    // `start()` may have taken the lock (and opened a session) before it threw;
    // a failed start must not leave either behind.
    try {
      await pool.stop();
    } catch {
      /* the start failure is the one to report */
    }
    return CLI_EXIT.VALIDATION;  }
  if (!started.ok) {
    log(`session: ${started.error}`, { level: "error" });
    return 1;
  }
  log("session: pool started");
  let stopping = false;
  let ticking = false;
  let inFlightTick = null;
  let firstTickDone = false;
  const runMainTick = () => {
    // A turn can outlive many poll intervals; a second concurrent tick would
    // re-read the same queues for no gain. A stopping pool accepts no new tick.
    if (stopping || ticking) return;
    ticking = true;
    inFlightTick = pool
      // TP-0275 — the planner returns at once; the settlement chain owns the
      // turns, so one long turn no longer holds the 1 s poll.
      .tick({ dispatchOnly: true })
      .catch((err) => log(`session: tick failed: ${err.message}`, { level: "error" }))
      .finally(() => {
        ticking = false;
        inFlightTick = null;
        // The boot succeeded once the first tick settled: the process is alive
        // and doing work. A crash after this point is never delayed.
        if (!firstTickDone) {
          firstTickDone = true;
          deps.onFirstTick?.();
        }
      });
  };
  // Questions have their own clock. The dispatch tick awaits worker turns, and a
  // worker holding for an answer is exactly when the director lane must still be
  // routed; sharing the tick would serialize the answer behind the very turn it
  // is meant to unblock.
  let routingQuestions = false;
  let inFlightQuestions = null;
  const runQuestionTick = () => {
    if (stopping || routingQuestions) return;
    routingQuestions = true;
    inFlightQuestions = pool
      .routeQuestionsNow()
      .catch((err) => log(`session: question tick failed: ${err.message}`, { level: "error" }))
      .finally(() => {
        routingQuestions = false;
        inFlightQuestions = null;
      });
  };
  // The heartbeat is independent of the tick: while a turn is in flight the
  // state file must still say "the pool is here". A failed write (a full disk,
  // an I/O error, a throwing clock) is one record, not a dead pool: the next
  // beat retries and every other clock keeps running.
  const heartbeatMs =
    Number.isFinite(deps.poolHeartbeatMs) && deps.poolHeartbeatMs > 0
      ? Number(deps.poolHeartbeatMs)
      : POOL_HEARTBEAT_MS;
  const heartbeat = setInterval(() => {
    if (pool.isEnospcOpen()) return;
    try {
      // A reported failure records its own `pool_heartbeat_failed` at the write
      // boundary; only a thrown one (a throwing clock) reaches this `catch`.
      pool.persistState();
    } catch (err) {
      const reason = err?.message ?? String(err);
      log(`session: pool heartbeat failed: ${reason}`, {
        level: "error",
        event: "pool_heartbeat_failed",
        reason,
        code: err?.code ?? null,
      });
    }
  }, heartbeatMs);
  // TP-0125 — the interrupt clock. It is deliberately its own interval: a tick
  // awaits every turn, and a turn is exactly what an interrupt must stop. It
  // runs on the same cadence as the question router (1 s by default).
  let drainingInterrupts = false;
  let inFlightDrain = null;
  const interruptTick = () => {
    if (stopping || drainingInterrupts) return;
    drainingInterrupts = true;
    inFlightDrain = pool
      .drainInterrupts()
      .then(() =>
        stopping
          ? null
          : pool
              .drainSupplements()
              .catch((err) => log(`session: supplement drain failed: ${err.message}`, { level: "error" })),
      )
      .catch((err) => log(`session: interrupt tick failed: ${err.message}`, { level: "error" }))
      .finally(() => {
        drainingInterrupts = false;
        inFlightDrain = null;
      });
  };
  // TP-0576 — the redelivery clock, on the interrupt clock's cadence: the
  // common pass is one readdir of an empty directory, and a record that could
  // not be applied (a busy queue lock, an unreadable board) waits one beat,
  // not a backoff curve. The boot drain below owns the restart path.
  let drainingDeliveries = false;
  let inFlightDeliveries = null;
  const deliveryTick = () => {
    if (stopping || drainingDeliveries) return;
    drainingDeliveries = true;
    inFlightDeliveries = pool
      .drainDeliveries()
      .catch((err) => log(`session: delivery tick failed: ${err.message}`, { level: "error" }))
      .finally(() => {
        drainingDeliveries = false;
        inFlightDeliveries = null;
      });
  };
  const hasExplicitDeliveryScanMs = Number.isFinite(deps.deliveryScanMs) && deps.deliveryScanMs > 0;
  let currentPollMs = Math.max(50, Number(opts.sessionPollMs ?? SESSION_DEFAULTS.pollMs));
  let interval = null;
  let questionInterval = null;
  let interruptInterval = null;
  let deliveryInterval = hasExplicitDeliveryScanMs
    ? setInterval(deliveryTick, Number(deps.deliveryScanMs))
    : null;
  const armPollTimers = (pollMs) => {
    if (interval !== null) clearInterval(interval);
    if (questionInterval !== null) clearInterval(questionInterval);
    if (interruptInterval !== null) clearInterval(interruptInterval);
    if (!hasExplicitDeliveryScanMs && deliveryInterval !== null) clearInterval(deliveryInterval);
    interval = null;
    questionInterval = null;
    interruptInterval = null;
    if (!hasExplicitDeliveryScanMs) deliveryInterval = null;
    if (stopping) return;
    interval = setInterval(runMainTick, pollMs);
    questionInterval = setInterval(runQuestionTick, pollMs);
    interruptInterval = setInterval(interruptTick, pollMs);
    if (!hasExplicitDeliveryScanMs) {
      deliveryInterval = setInterval(deliveryTick, pollMs);
    }
  };
  armPollTimers(currentPollMs);

  // TP-0837 / ADR 0055 — real-time watcher for per-kind local LLM config files,
  // Agent CLI availability, Role Skills changes, and configurable slow-path
  // model catalog fallback (e.g. antigravity), wired to pool drain-on-config-change.
  let runtimeWatch = null;
  const shouldWatchRuntime =
    deps.watchRuntime !== false && (deps.syncModels === true || deps.watchRuntime === true);
  if (shouldWatchRuntime) {
    const stateDir = dirname(String(opts.state));
    const configuredModelSyncMs =
      deps.modelCatalogSyncMs !== undefined && deps.modelCatalogSyncMs !== null
        ? Number(deps.modelCatalogSyncMs)
        : Number(opts.modelSyncMs ?? DEFAULT_MODEL_SYNC_MS);
    runtimeWatch = createRuntimeWatcher({
      opts,
      stateDir,
      home,
      env: deps.env ?? opts?.rawEnv ?? process.env,
      bins: deps.bins,
      log,
      now: deps.now,
      watchIntervalMs: deps.runtimeWatchIntervalMs ?? opts?.runtimeWatchIntervalMs,
      debounceMs: deps.runtimeWatchDebounceMs ?? opts?.runtimeWatchDebounceMs,
      modelSyncMs: configuredModelSyncMs,
      syncModels: deps.syncModels === true,
      syncRoles: deps.syncRoles !== false,
      initialSync: deps.initialModelSync !== false,
      slowPathKinds: deps.slowPathKinds,
      probeAvailableKinds: deps.probeAvailableKinds,
      syncModelCatalogFn: deps.syncModelCatalog,
      syncRoleCatalogFn: deps.syncRoleCatalog,
      readRoutingRulesFn: deps.readRoutingRules,
      onInvalidateKind: (kind, info) => pool.invalidateKind(kind, info),
      onSnapshot: (snapshot) => pool.setRuntimeWatchSnapshot(snapshot),
    });
  }

  const configWatch = createSupervisorConfigManager({
    opts,
    env: deps.env ?? opts?.rawEnv ?? process.env,
    processEnv: deps.processEnv,
    log,
    intervalMs: deps.configWatchIntervalMs ?? opts?.configWatchIntervalMs,
    onKindReload: ({ opts: updated, changed }) => {
      if (stopping) return;
      const nextPollMs = Math.max(50, Number(updated.sessionPollMs ?? SESSION_DEFAULTS.pollMs));
      if (nextPollMs !== currentPollMs) {
        currentPollMs = nextPollMs;
        armPollTimers(currentPollMs);
        log(`session: rescheduled poll clocks to ${currentPollMs}ms`);
      }
      runtimeWatch?.onConfigReload({ changed });
    },
  });
  // TP-0799 — periodic runtime orphan-child scan clock.
  let inFlightOrphanScan = null;
  const orphanScanCadenceMs =
    Number.isFinite(deps.orphanScanMs) && deps.orphanScanMs > 0
      ? Number(deps.orphanScanMs)
      : ORPHAN_SCAN_MS;
  const orphanScanInterval = setInterval(() => {
    if (stopping || inFlightOrphanScan !== null) return;
    inFlightOrphanScan = pool
      .scanOrphans()
      .catch((err) => log(`session: orphan scan failed: ${err?.message ?? String(err)}`, { level: "error" }))
      .finally(() => {
        inFlightOrphanScan = null;
      });
  }, orphanScanCadenceMs);
  orphanScanInterval.unref?.();
  runtimeWatch?.start();
  // TP-0277 — the dead-row clock. It is armed only after the startup reattach
  // and post-drain pass have finished (inside the startup IIFE below), so it
  // never races the pass that owns the same rows. The pass is synchronous and
  // only returns rows to `pending`; it never starts a turn, so no dispatch gate
  // can or should pause it.
  let deadRowScanning = false;
  let deadRowInterval = null;
  const deadRowScanMs =
    Number.isFinite(deps.deadRowScanMs) && deps.deadRowScanMs > 0
      ? deps.deadRowScanMs
      : DEAD_ROW_SCAN_MS;
  const deadRowTick = () => {
    if (stopping || deadRowScanning) return;
    deadRowScanning = true;
    try {
      pool.recoverDeadRowsNow();
    } catch (err) {
      log(`session: dead-row scan failed: ${err?.message ?? String(err)}`, { level: "error" });
    } finally {
      deadRowScanning = false;
    }
  };
  // Reattach is a background pass, started only after the tick and heartbeat
  // own the pool's liveness. A slow board read here must not keep the startup
  // window open; the pass is bounded and records `reattach_timeout`.
  //
  // TP-0125 — **drain before recovering**: a card canceled while the pool was
  // down must not be resumed on the way back up. The pass skips marked rows too
  // (belt and braces); the second drain catches a marker written while the
  // recovery itself ran.
  if (deps.signal === undefined || !deps.signal.aborted) {
    void (async () => {
      await pool
        .drainInterrupts()
        .catch((err) => log(`session: startup interrupt drain failed: ${err?.message ?? String(err)}`, { level: "warn" }));
      // TP-0576 — redeliver before reattach: a completed record settles its
      // row here, so the reattach pass below never resumes a conversation
      // whose handoff already ended.
      await pool
        .drainDeliveries()
        .catch((err) => log(`session: startup delivery drain failed: ${err?.message ?? String(err)}`, { level: "warn" }));
      await pool
        .reattachOnStart()
        .catch((err) => log(`session: reattach failed: ${err?.message ?? String(err)}`, { level: "warn" }));
      await pool
        .drainInterrupts()
        .catch((err) => log(`session: post-reattach interrupt drain failed: ${err?.message ?? String(err)}`, { level: "warn" }));
      await pool
        .reconcileSupplements()
        .then(() => pool.drainSupplements())
        .catch((err) => log(`session: post-reattach supplement drain failed: ${err?.message ?? String(err)}`, { level: "warn" }));
      // Only now: the startup pass and its drains own these rows until they
      // finish, and a shutdown may have begun while they ran.
      if (stopping) return;
      deadRowInterval = setInterval(deadRowTick, deadRowScanMs);
    })();
  }
  // These timers are the pool's lifetime in every deployment shape: the
  // installed daemon, a `--take-over` pool, and a hand-run `taskctl pool`. Agent
  // children are created lazily, so a fully idle board has none and cannot be
  // relied on to hold the loop. The service manager's KeepAlive / Restart=always
  // is recovery, not residency. `stop()` clears all three synchronously before
  // its first await, so a signalled supervisor still exits once the pool closes.
  let stopPromise = null;
  const stop = () =>
    (stopPromise ??= (async () => {
      // Stop accepting new ticks first, then give the in-flight passes the same
      // bounded drain the daemon gives a continue. A pass that outlives the
      // bound is abandoned: a restart must not wait out a 30-minute turn.
      stopping = true;
      configWatch.stop();
      runtimeWatch?.stop();
      if (interval !== null) clearInterval(interval);
      if (questionInterval !== null) clearInterval(questionInterval);
      if (interruptInterval !== null) clearInterval(interruptInterval);
      if (deliveryInterval !== null) clearInterval(deliveryInterval);
      clearInterval(orphanScanInterval);
      clearInterval(heartbeat);
      // The dead-row clock is armed asynchronously after reattach; it may still
      // be null here, and `stopping` keeps the startup IIFE from arming it late.
      clearInterval(deadRowInterval);
      const drainMs =
        Number.isFinite(deps.stopDrainMs) && deps.stopDrainMs >= 0
          ? Number(deps.stopDrainMs)
          : STOP_DRAIN_MS;
      const drained = await Promise.all([
        drainInFlight(inFlightTick, drainMs),
        drainInFlight(inFlightQuestions, drainMs),
        drainInFlight(inFlightDrain, drainMs),
        drainInFlight(inFlightDeliveries, drainMs),
        drainInFlight(inFlightOrphanScan, drainMs),
        ...(runtimeWatch !== null ? [runtimeWatch.drain(drainMs)] : []),
      ]);
      if (drained.includes(false)) {
        log(`session: an in-flight pass outlived ${drainMs}ms — stopping anyway`, {
          level: "warn",
          event: "stop_drain_timeout",
        });
      }
      // The same bound covers the pool's settlement chain (TP-0275), so a
      // caller's `stopDrainMs` seam applies to turns, not only planners.
      await pool.stop({ drainMs });
      log("session: pool stopped");
    })());
  const signal = deps.signal;
  if (signal !== undefined) {
    if (signal.aborted) await stop();
    else
      signal.addEventListener(
        "abort",
        () => void stop().catch((err) => log(`session: stop failed: ${err.message}`, { level: "error" })),
        { once: true },
      );
  }
  // Without a signal the process stays alive on the interval. With one, the
  // caller (the supervisor's SIGTERM handler) closes the pool cleanly.
  if (signal === undefined) {
    await new Promise(() => {});
  } else {
    await new Promise((resolve) => {
      if (signal.aborted) resolve();
      else signal.addEventListener("abort", resolve, { once: true });
    });
    await stop();
  }
  return 0;
}
