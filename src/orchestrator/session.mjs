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
import { basename, dirname, isAbsolute, join, resolve } from "node:path";

import {
  BLOCKED_REASON,
  COMMENT_KIND,
  ROLE_LANE,
  SESSION_STATUS,
} from "../foundation/board-vocabulary.mjs";
import { cardDirRel, cardFileRel } from "../foundation/card-brief.mjs";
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
  BOARD_ACTOR_ID, DIRECTOR_ACTOR_ID, SYSTEM_KIND, UNKNOWN_VALUE,
} from "../foundation/constants.mjs";
import { pidMatches, processStartToken } from "../foundation/daemon-state.mjs";
import { ERROR_CODE } from "../foundation/errors.mjs";
import { createCpuSampler } from "../foundation/host-cpu.mjs";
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
  buildQuestionPrompt,
  buildSessionSystemPrompt,
  REVIEWER_SYSTEM_PROMPT_FALLBACK,
  WORKER_SYSTEM_PROMPT_FALLBACK,
} from "../foundation/scheduling.mjs";
import { holdCard } from "./holds.mjs";
import { readDeliveryRecords, removeDeliveryRecord } from "./deliveries.mjs";
import {
  holdsClaim,
  INTERRUPT_TOMBSTONE_MS,
  interruptRequestsForRow,
  interruptRequestForRow,
  pruneInterruptRequests,
  readInterruptRequestIndex,
  removeInterruptRequest,
} from "./interrupts.mjs";
import { createKindPool } from "./kind-session.mjs";
import { agentPaths } from "./options.mjs";
import {
  buildSkillCatalog,
  catalogHasSkill,
  resolveSkillPath,
} from "./skill-catalog.mjs";
import { drainInFlight, readCardForRedispatch, readCheckpointOutcome, readIntakeOutcome, readOpenQuestionForCard, readQuestionOutcome, readRedispatchContext, readReplanOutcome, readRouteOutcome, readTriageOutcome, runCli, runCliAsync, settleIntakeExhausted } from "./runtime.mjs";
import {
  NATIVE_SESSION_META_BRANCH,
  NATIVE_SESSION_META_CWD,
  NATIVE_SESSION_META_ID,
  createBoardSession,
} from "./board-session.mjs";
import {
  classifyTurnError,
  isRetryableFailureReason,
  isTransientTurnError,
} from "./turn-errors.mjs";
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
  retireWorkerGenerations,
  roundOf,
  transcriptFile,
  workerKey,
} from "./worker-session.mjs";

/** Role warnings are configuration noise; say each one once per process. */
const loggedRoleWarnings = new Set();
import {
  claimCards,
  completeCards,
  DEFAULT_CARD_MAX_ATTEMPTS,
  ensureStateDir,
  pruneCards,
  readCards,
  readJsonFile,
  recoverDeadRows,
  recoverStaleCards,
  requeueCards,
  resumeCards,
  retireLegacyDispatched,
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
  DISPATCH_REJECT_REASON,
  LEDGER_STATUS,
  OPENER_TIMEOUT_MS,
  POOL_HEARTBEAT_MS,
  POOL_REATTACH_MAX_MS,
  POOL_STALE_MS,
  POOL_VERDICT,
  QUEUE_KIND,
  QUEUE_STATUS,
  SESSION_DEFAULTS,
  SESSION_LOCK_FILE,
  STATE_FILES,
  STALE_CLAIM_FALLBACK_MS,
  STOP_DRAIN_MS,
  poolVerdict,
} from "../foundation/loop-state.mjs";

/** Actor kinds whose adapter can enforce a read-only lane's deny list. */
const READ_ONLY_DENY_KINDS = new Set(["claude", "pi"]);

/**
 * How long a reaped orphan gets between SIGTERM and SIGKILL. A child that will
 * not stop within the grace is killed; the restart must not wait on it longer.
 */
export const REAP_GRACE_MS = 5_000;

/** Startup/shutdown budget for reconciling board session rows. */
export const RECONCILE_BOARD_BUDGET_MS = 10_000;

/** Questions answered in one project-session turn. */
const QUESTION_BATCH_MAX = 8;

/**
 * How long an unsettled question row waits before the director's retry turn.
 *
 * A turn that wrote a note but did not release the card must not be retried in
 * the same second (a tight LLM loop), and it must not wait for the next poll
 * (ten minutes, past the worker's hold). 30s fits inside the default 110s wait.
 */
const QUESTION_RETRY_BACKOFF_MS = 30_000;

/**
 * The director lane's own dispatch bound: a question or route row gets two
 * turns, then the card is parked for a human. Named and exported because it is
 * a different bound from the worker handoff's three, and
 * `test/contract/recovery-inventory.test.mjs` pins it.
 */
export const DIRECTOR_MAX_ATTEMPTS = 2;

/**
 * How often the loop pulses a claimed card while its turn is in flight. Below
 * the board's 10-minute fresh window (and the 30-minute stale window), so a long
 * turn is never mistaken for a stale claim. `opts.cardHeartbeatMs` is a test
 * seam, never a configuration key.
 */
export const CARD_HEARTBEAT_MS = 5 * 60_000;

/**
 * How long an interrupt waits for the adapter to settle a turn, and then for
 * the handle to close (TP-0125). Both are bounded separately: a hung
 * `interrupt()` must not hang the 1 s drain clock, and a hung `close()` must not
 * keep the marker served forever. The pool never signals a shared process
 * (Codex's app-server); the adapter's own `interrupt()`/`close()` are the only
 * levers.
 */
export const INTERRUPT_SETTLE_MS = 10_000;

/** A queue row on the question lane (everything else is a card handoff). */
const isQuestionRow = (row) => String(row?.queue_kind ?? QUEUE_KIND.HANDOFF) === QUEUE_KIND.QUESTION;

/** A queue row that is history, not work (`queue.mjs#TERMINAL_CARD_STATUSES`). */
const CARD_ROW_TERMINAL = new Set([QUEUE_STATUS.DONE, QUEUE_STATUS.FAILED, QUEUE_STATUS.INTERRUPTED]);
const isTerminalCardRow = (row) => CARD_ROW_TERMINAL.has(String(row?.status ?? ""));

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
    projects,
    workers,
    capabilities,
    phase: verdict.phase,
    heartbeatAgeMs: verdict.heartbeatAgeMs,
    startAgeMs: verdict.startAgeMs,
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
  // `internal` is the installed supervisor; `external` marks a pool started by a
  // live session (`taskctl loop --take-over`). It is an observational marker only:
  // it changes neither the pool's lifetime nor what the pool dispatches, and
  // there is no control turn in either mode — the supervisor's tick runs the
  // passes, the pool dispatches.
  const controlMode =
    opts.control === CONTROL_MODE.EXTERNAL ? CONTROL_MODE.EXTERNAL : CONTROL_MODE.INTERNAL;
  const maxConcurrency = Number(opts.maxConcurrency ?? SESSION_DEFAULTS.maxConcurrency);
  const projectConcurrency = Number(opts.projectConcurrency ?? SESSION_DEFAULTS.projectConcurrency);
  const poolMax = Number(opts.sessionPoolMax ?? SESSION_DEFAULTS.poolMax);
  const projectIdleMs = Number(opts.projectIdleMs ?? SESSION_DEFAULTS.projectIdleMs);
  const sessionMaxAgeMs = Number(opts.sessionMaxAgeMs ?? SESSION_DEFAULTS.sessionMaxAgeMs);
  const pollMs = Number(opts.sessionPollMs ?? SESSION_DEFAULTS.pollMs);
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
  const cpuPausePct = Number(opts.cpuPausePct ?? DEFAULT_CPU_PAUSE_PCT);
  // Set while the gate holds; the resume line reports how long it held.
  let cpuPausedSince = null;

  // One session's kind environment: the kind's own `bin/` leads PATH so its
  // `taskctl` shim (which bakes `--actor-kind`) is the one a tool call finds, and
  // TASKCTL_ACTOR_KIND is pinned so a supervisor's own env cannot leak into a
  // role running on another platform.
  const kindHome = typeof opts.home === "string" ? opts.home : homedir();
  const kindEnvironment = (kind) => {
    const bin = join(kindHome, agentPaths(kindHome, kind).agentDir, "bin");
    const separator = process.platform === "win32" ? ";" : ":";
    const PATH = [bin, process.env.PATH ?? ""].filter((part) => part !== "").join(separator);
    return { ...process.env, PATH, TASKCTL_ACTOR_KIND: kind };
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
  const injectedKindPool = input.kindPool ?? null;
  const injectedKindPools = input.kindPools instanceof Map ? input.kindPools : new Map();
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
  let drainingInterrupts = false;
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
  const pendingSettlements = new Set();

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
    persistState();
  };

  const cardInFlight = (card) => inFlightCards.has(String(card ?? ""));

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
      return injectedKindPool;
    }
    const kind = typeof actorKind === "string" && actorKind !== "" ? actorKind : (opts.actorKind ?? "claude");
    if (injectedKindPools.has(kind)) return injectedKindPools.get(kind);
    if (!kindPools.has(kind)) {
      kindPools.set(kind, createKindPool({
        actorKind: kind,
        opts,
        log,
        onEvent: handleEvent,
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
    entry.pidStart = processStartToken(pid);
    return entry.pidStart;
  }

  /**
   * Capture who we are before the first state write: the previous
   * incarnation's pid and child records (so the next start can reap its
   * children) and our own start token. The file is read once, before any state
   * write replaces it. Idempotent — announce and start both call it.
   */
  let capturedPrior = false;
  let previousProjects = null;
  function captureOwnership() {
    if (!capturedPrior) {
      capturedPrior = true;
      const prior = readJsonFile(sessionsFile(stateDir), null).value;
      previousProjects =
        prior && typeof prior === "object" && prior.projects && typeof prior.projects === "object"
          ? prior.projects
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
   * Kill the previous incarnation's still-live children before the reattach
   * pass resumes their conversations. A SIGKILLed pool leaves its agent
   * children running; resuming the same session id opens a second process for
   * the same conversation and working directory, and the card runs twice.
   *
   * Only a child whose recorded start token still matches is killed: a pid
   * alone is not identity, because the OS reuses pids. A record without a
   * token is left alone — a wrong kill is worse than a missed reap, and the
   * stale-claim recovery still protects the card.
   *
   * @returns {Promise<{reaped: number, killed: number}>}
   */
  async function reapPreviousChildren() {
    // start() holds the pool lock; a live previous manager means the file is
    // not ours to clean up (and its children are not orphans). The manager is
    // identified by pid AND start token: a reused pid is a different process,
    // so the incarnation that recorded the children is gone and they are
    // orphans. A missing token degrades to pid-only liveness.
    if (
      previousPoolPid !== null &&
      pidMatches(previousPoolPid, previousPoolPidStart, { isAlive })
    ) {
      return { reaped: 0, killed: 0 };
    }
    const victims = [];
    for (const record of Object.values(previousProjects ?? {})) {
      const pid = Number(record?.pid);
      if (!Number.isInteger(pid) || pid <= 1 || pid === process.pid) continue;
      const token =
        typeof record?.pidStart === "string" && record.pidStart !== "" ? record.pidStart : null;
      if (token === null) continue;
      if (!isAlive(pid)) continue;
      if (processStartToken(pid) !== token) continue;
      victims.push(pid);
    }
    if (victims.length === 0) return { reaped: 0, killed: 0 };
    for (const pid of victims) {
      try {
        process.kill(pid, "SIGTERM");
      } catch {
        // Already gone.
      }
    }
    // Process timing is real even when the pool's state clock is injected.
    const deadline = Date.now() + reapGraceMs;
    const allGone = () => victims.every((pid) => !isAlive(pid));
    while (!allGone() && Date.now() < deadline) {
      await new Promise((resolveWait) => setTimeout(resolveWait, 20));
    }
    const survivors = victims.filter((pid) => isAlive(pid));
    for (const pid of survivors) {
      try {
        process.kill(pid, "SIGKILL");
      } catch {
        // Already gone.
      }
    }
    log(
      `session: reaped ${victims.length} orphaned child process(es) from pool ${
        previousPoolPid ?? UNKNOWN_VALUE
      }` + (survivors.length > 0 ? ` (${survivors.length} needed SIGKILL)` : ""),
      survivors.length > 0 ? { level: "warn" } : {},
    );
    return { reaped: victims.length, killed: survivors.length };
  }

  function workerPersistRecord(entry, previous = {}) {
    const worker = entry.worker ?? {};
    const pid = entry.handle?.pid ?? null;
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
      sessionId: entry.handle?.sessionId ?? entry.sessionId ?? null,
      pid,
      pidStart: startTokenFor(entry, pid),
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
      lastUsedAt: entry.lastUsedAt,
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

  const persistState = () => {
    // A stopped pool that no longer holds the lock must not publish: an
    // abandoned in-flight tick resumes after shutdown, and its state write
    // would clobber a new pool's file.
    if (phase === "stopped" && lockToken === null) return false;
    const projects = { ...(state.projects ?? {}) };
    for (const [key, entry] of sessions) {
      if (isWorkerKey(key)) {
        projects[key] = workerPersistRecord(entry, projects[key]);
        continue;
      }
      const pid = entry.handle.pid ?? null;
      projects[key] = {
        actorKind: entry.actorKind ?? opts.actorKind ?? "claude",
        cwd: entry.cwd,
        sessionId: entry.handle.sessionId ?? entry.sessionId ?? null,
        pid,
        pidStart: startTokenFor(entry, pid),
        startedAt: entry.startedAt,
        lastHeartbeatAt: nowIso(now),
        lastUsedAt: entry.lastUsedAt,
        openerFingerprint: entry.openerFingerprint ?? null,
        closedAt: null,
      };
    }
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
      projects,
    };
    state.projects = projects;
    const written = writeJsonFile(sessionsFile(stateDir), next);
    if (!written.ok) {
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
    return written.ok;
  };

  /** @param {string} key */
  function storedSession(key) {
    return state.projects?.[key] ?? null;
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
    let plan =
      worker.forceReplay === true
        ? {
            mode: "replay",
            generation: Number(stored?.generation ?? 1),
            reason: "native resume failed",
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
              maxAgeMs: sessionMaxAgeMs,
            });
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
        worktree: options.cwd,
        workspaceCreatedAt: worker.workspace?.created_at ?? null,
      });
      if (verdict.ok) {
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
      // A round bump starts a new generation; old records/transcripts retire.
      retireWorkerGenerations(stateDir, card, round);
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
    // system prompt this survives a resume, which never re-sends the prompt. A
    // row without an agent injects nothing — the ambient env decides.
    const agentEnv =
      typeof row?.agent === "string" && row.agent !== "" ? { [AGENT_ENV]: row.agent } : null;
    const handle = getKindPool(actorKind).openSession({
      cwd: options.cwd,
      sessionId: resumeId,
      role: laneRole,
      skillPath: options.skillPath ?? null,
      systemPrompt,
      ...(agentEnv === null ? {} : { agentEnv }),
    });
    const entry = {
      key,
      cwd: options.cwd,
      role: laneRole,
      actorKind,
      handle,
      sessionId: resumeId,
      startedAt: nowIso(now),
      lastUsedAt: nowIso(now),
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
  function openSession(key, options) {
    const open = sessions.get(key);
    if (open !== undefined) {
      // The session is already open: a second handoff for the same card is a
      // resume turn, not a fresh briefing. The live id comes from the adapter
      // once it has spoken; before that the first turn is still in flight.
      if (isWorkerKey(key) && open.worker !== undefined && open.worker.planMode !== "replay") {
        const liveId = open.handle?.sessionId ?? open.sessionId ?? null;
        if (liveId !== null && liveId !== undefined && liveId !== "") {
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
    const storedAge =
      !sameKind || stored?.startedAt === undefined
        ? Number.POSITIVE_INFINITY
        : now() - Date.parse(String(stored.startedAt));
    const resumeId =
      options.sessionId !== undefined && options.sessionId !== null && sameKind
        ? options.sessionId
        : storedAge < sessionMaxAgeMs
          ? stored?.sessionId ?? null
          : null;
    const handle = getKindPool(actorKind).openSession({
      cwd: options.cwd,
      sessionId: resumeId,
      role: options.role,
      skillPath: options.skillPath ?? null,
    });
    const entry = {
      key,
      cwd: options.cwd,
      role: options.role,
      actorKind,
      handle,
      sessionId: resumeId,
      startedAt: nowIso(now),
      lastUsedAt: nowIso(now),
      busy: false,
      fresh: resumeId === null,
      openerFingerprint:
        typeof stored?.openerFingerprint === "string" ? stored.openerFingerprint : null,
    };
    sessions.set(key, entry);
    if (
      (options.sessionId === undefined && storedAge >= sessionMaxAgeMs && stored !== null) ||
      !sameKind
    ) {
      // A fresh conversation supersedes the expired (or foreign-kind) handle.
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
    entry = entry ?? openSession(key, options);
    if (entry.handle.closed === true) {
      sessions.delete(key);
      return openSession(key, options);
    }
    return entry;
  }

  /** @param {object} event */
  function handleEvent(event) {
    const eventSession = matchEventSession(sessions.values(), event);
    if (eventSession !== null) {
      eventSession.lastUsedAt = nowIso(now);
      if (event.type === "init" && typeof event.sessionId === "string") {
        eventSession.sessionId = event.sessionId;
        // TP-0416 — the conversation switch happens **before** the model below
        // is recorded: a new native id restarts the counters (plan §5.3), and
        // the model the same `init` reports belongs to the new conversation,
        // not the one the reset discards.
        const telemetry = sessionTelemetryOf(eventSession);
        if (telemetry !== null) {
          const advanced = advanceUsageSession(telemetry, event.sessionId);
          if (advanced !== telemetry) eventSession.worker.telemetry = advanced;
        }
        persistState();
      }
      // TP-0416 — the runtime's model, on `init` (Claude/Codex) or the first
      // `message_end` (Pi). Kept as a set in first-seen order; P2 reorders by
      // output-token share once the cumulative usage is captured. Never derived
      // from `owner_kind`: a gateway can route one harness to any model.
      if ((event.type === "init" || event.type === "model")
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
      if (event.type === "init") {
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
      // TP-0417 · P2 / TP-0418 · P3 — one normalized usage event per runtime
      // report, at the turn boundary. The adapter says whether the reading is
      // cumulative (Claude/Codex) or per message (Pi); the accumulator applies
      // it, and the close that follows the turn carries the merged snapshot —
      // nothing is streamed mid-turn (plan §6.1, decision D5). A changed native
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
      log(`session: ${eventSession?.key ?? event.sessionId ?? "?"} assistant: ${event.text.slice(0, 200)}`);
    }
  }

  function writeLedgerState() {
    const written = writeLedger(stateDir, ledger);
    if (!written.ok) log(`session: could not write ledger: ${written.error}`);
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
  function rekeyWorkerEntry(entry, row, options = {}) {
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
        worktree: options.cwd,
        workspaceCreatedAt: options.workspaceCreatedAt ?? null,
      },
    );
    if (!verdict.ok) return { ok: false, reason: verdict.reason };

    const oldKey = entry.key;
    sessions.delete(oldKey);
    entry.key = newKey;
    entry.worker.card = row.card;
    entry.worker.round = roundOf(row);
    entry.worker.queueId = row.id ?? entry.worker.queueId;
    entry.worker.project = row.project ?? entry.worker.project;
    entry.worker.projectDir = row.project_dir ?? entry.worker.projectDir;
    entry.worker.agentRole = row.agent_role ?? entry.worker.agentRole;
    entry.worker.agent = row.agent ?? entry.worker.agent;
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
    // Rewrite the pool's own keying and leave no earlier-round record.
    moveWorkerTranscript(stateDir, oldKey, newKey);
    sessions.set(newKey, entry);
    delete state.projects[oldKey];
    dropOlderWorkerRecords(stateDir, state.projects, row.card, roundOf(row));
    persistState();
    log(`session: rekeyed ${oldKey} → ${newKey} — same conversation and workspace`);
    return { ok: true, key: newKey };
  }

  async function closeEntry(entry, { dropSession = false, boardStatus = SESSION_STATUS.CLOSED } = {}) {
    closeBoardSession(entry, boardStatus);
    try {
      await entry.handle.close();
    } catch (err) {
      log(`session: close ${entry.key} failed: ${err.message}`);
    }
    sessions.delete(entry.key);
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
      state.projects[entry.key] = {
        ...state.projects[entry.key],
        sessionId: entry.handle.sessionId ?? entry.sessionId ?? null,
        pid: null,
        closedAt: nowIso(now),
        // A closed conversation is not running. Without this a mid-turn snapshot
        // (`status:"running"`) keeps the card out of the stale re-claim.
        ...(isWorkerKey(entry.key) ? { status: "idle" } : {}),
      };
    }
    persistState();
  }

  /**
   * A card session's stable board segment: one row per card per lane, across
   * rounds. The reviewer's row names the round it audits, not the review card's
   * own delivery round.
   */
  function boardSegmentOf(entry) {
    return entry.role === "reviewer" ? "reviewer" : ROLE_LANE.WORKER;
  }

  /**
   * The runtime's own conversation id, once the handle has one.
   *
   * It is deliberately not the row's `session_id`: that value is derived from
   * `(task, owner, seg)` and no runtime resumes from it. On a resumed turn the
   * handle carries the id from the stored plan; on a fresh Claude conversation
   * it arrives with the first turn's `init` event.
   */
  function nativeSessionIdOf(entry) {
    const id = entry.handle?.sessionId ?? entry.sessionId ?? null;
    return typeof id === "string" && id.trim() !== "" ? id : null;
  }

  /** A stored counter: a non-negative integer, or `null` when unknown. */
  function telemetryCount(value) {
    return Number.isInteger(value) && value >= 0 ? value : null;
  }

  /** A stored amount (the cost estimate): a non-negative finite number, or `null`. */
  function telemetryAmount(value) {
    return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : null;
  }

  /**
   * The drawer's session metadata: the directory the conversation runs in, the
   * lane branch it is checked out on, and the runtime's own conversation id.
   *
   * Each key rides only when observed (TP-0500). The directory and the branch
   * exist from the moment the entry opens, so they are written even before the
   * runtime names its conversation; a row with no native id simply cannot build
   * a resume command from them. An entry with no workspace (`entry.worker.branch`
   * absent) writes no branch, and the drawer then shows no workspace.
   */
  function nativeSessionMeta(entry, nativeSessionId) {
    const meta = {};
    if (typeof entry.cwd === "string" && entry.cwd !== "") meta[NATIVE_SESSION_META_CWD] = entry.cwd;
    const branch = entry.worker?.branch;
    if (typeof branch === "string" && branch !== "") meta[NATIVE_SESSION_META_BRANCH] = branch;
    if (nativeSessionId !== null) meta[NATIVE_SESSION_META_ID] = nativeSessionId;
    return Object.keys(meta).length === 0 ? undefined : meta;
  }

  /**
   * A blank telemetry accumulator — one per `usage_session` (plan §3.2–§3.5).
   *
   * `activeMs`/`turns` are real counters from the moment they exist; `model`,
   * the durations and the id stay `null` until the runtime reports them. The
   * pool keeps the accumulator in the worker record, so a restart inside the
   * same conversation continues instead of restarting.
   */
  function blankTelemetry() {
    return {
      usageSession: null,
      startedAt: null,
      activeMs: 0,
      turns: 0,
      lastTurnMs: null,
      models: [],
      roleSkill: null,
      roleSkillSource: null,
      // Conversation-scoped, like the durations: a new native conversation
      // restarts them (TP-0417 · P2, TP-0418 · P3, plan §3.3, §5.3). The four
      // counters and the runtime's cost estimate stay `null` until one reports.
      tokensInput: null,
      tokensOutput: null,
      tokensCacheRead: null,
      tokensCacheWrite: null,
      costUsd: null,
      tokenSource: null,
      runtimeVersion: null,
      // TP-0419 — the aggregated skill evidence for this conversation. It is
      // reset with the counters (plan §5.3); the lane-scoped role skill is
      // re-observed at the next register.
      skills: [],
    };
  }

  /**
   * The bounded evidence array, one entry per skill name (plan §3.5).
   *
   * Every source that actually put the skill's instructions into the context is
   * unioned; a `skill-tool`/`slash` observation is an invocation, a `file-read`
   * is a read (a partial read increments both `reads` and `partial_reads`).
   * `via` records whether the main conversation or a subagent produced it.
   * A failed call never reaches this function.
   */
  const SKILL_SOURCES = Object.freeze(["host-inject", "opener", "slash", "skill-tool", "file-read"]);
  const SKILL_EVIDENCE_LIMIT = 100;
  let skillEvidenceWarned = false;

  /** The skill catalog for this lane, rebuilt at each dispatch. */
  function skillCatalogOf(entry) {
    if (entry?.skillCatalog !== undefined) return entry.skillCatalog;
    const catalog = buildSkillCatalog({
      home: kindHome,
      cwd: entry?.cwd ?? null,
      actorKind: entry?.actorKind ?? opts.actorKind,
      log,
    });
    if (entry !== null && entry !== undefined) entry.skillCatalog = catalog;
    return catalog;
  }

  /**
   * Add one structured observation to the conversation's skill evidence.
   *
   * @param {object} entry @param {{source: string, name?: string, path?: string,
   *   partial?: boolean, catalog?: boolean, via?: string}} observation
   * @returns {boolean} true when the observation was recorded
   */
  function recordSkillEvidence(entry, observation) {
    if (observation === null || typeof observation !== "object") return false;
    // A failed call is not a load (plan §3.5); the adapters already drop one,
    // and this second guard keeps a future adapter from crediting it.
    if (observation.failed === true) return false;
    const source = observation.source;
    if (!SKILL_SOURCES.includes(source)) return false;
    const telemetry = sessionTelemetryOf(entry);
    if (telemetry === null) return false;
    const catalog = skillCatalogOf(entry);

    let name;
    let catalogHit;
    if (source === "file-read") {
      if (typeof observation.path !== "string" || observation.path.trim() === "") return false;
      if (observation.catalog === false) {
        // Codex has no discovery root: the raw path is the honest name.
        name = isAbsolute(observation.path) ? resolve(observation.path) : resolve(entry.cwd ?? process.cwd(), observation.path);
        catalogHit = false;
      } else {
        const resolved = resolveSkillPath(catalog, observation.path, entry.cwd);
        if (resolved.name === "") return false;
        name = resolved.name;
        catalogHit = resolved.catalog;
      }
    } else {
      name = typeof observation.name === "string" ? observation.name.trim() : "";
      if (name === "") return false;
      catalogHit = catalogHasSkill(catalog, name);
      // A built-in CLI command expands through the same marker as a skill; only
      // a name the catalog knows is a load (plan §3.5).
      if (source === "slash" && !catalogHit) return false;
    }

    if (!Array.isArray(telemetry.skills)) telemetry.skills = [];
    let skill = telemetry.skills.find((candidate) => candidate.name === name);
    if (skill === undefined) {
      if (telemetry.skills.length >= SKILL_EVIDENCE_LIMIT) {
        if (!skillEvidenceWarned) {
          skillEvidenceWarned = true;
          log(`session: skill evidence capped at ${SKILL_EVIDENCE_LIMIT} names — later loads are not recorded`, {
            level: "debug",
            event: "skill_evidence_capped",
          });
        }
        return false;
      }
      skill = {
        name,
        sources: [],
        invocations: 0,
        reads: 0,
        partial_reads: 0,
        last_at: null,
        via: [],
        catalog: true,
      };
      telemetry.skills.push(skill);
    }
    if (!skill.sources.includes(source)) skill.sources.push(source);
    if (source === "skill-tool" || source === "slash") {
      skill.invocations += 1;
    } else if (source === "file-read") {
      skill.reads += 1;
      if (observation.partial === true) skill.partial_reads += 1;
    }
    const via = observation.via === "subagent" ? "subagent" : "main";
    if (!skill.via.includes(via)) skill.via.push(via);
    skill.last_at = nowIso(now);
    if (catalogHit === false) skill.catalog = false;
    return true;
  }

  /**
   * Recover the snapshot from the board row — the upgrade path for a worker
   * record written before the telemetry columns existed (plan §6.3).
   *
   * Only a **resumed** conversation asks: a fresh one must start its counters at
   * zero, and inheriting an older conversation's numbers would be a lie. Best
   * effort; the board being down answers `null`.
   */
  function adoptBoardTelemetry(entry) {
    const owner = String(entry.worker?.agent ?? "").trim();
    const card = entry.worker?.card ?? null;
    if (owner === "" || card === null) return null;
    const row = boardSession.read({ card, seg: boardSegmentOf(entry), owner });
    const snapshot = row?.telemetry;
    if (snapshot === null || typeof snapshot !== "object") return null;
    const duration = snapshot.duration ?? {};
    const tokens = snapshot.tokens ?? {};
    return {
      usageSession: snapshot.usage_session ?? null,
      startedAt: duration.started_at ?? null,
      activeMs: Number.isInteger(duration.active_ms) ? duration.active_ms : 0,
      turns: Number.isInteger(duration.turns) ? duration.turns : 0,
      lastTurnMs: Number.isInteger(duration.last_turn_ms) ? duration.last_turn_ms : null,
      models: Array.isArray(snapshot.models) ? [...snapshot.models] : [],
      roleSkill: snapshot.role_skill ?? null,
      roleSkillSource: snapshot.role_skill_source ?? null,
      // The token reading a restart inside the conversation must not lose:
      // Claude/Codex heal from the runtime's next cumulative report, but the
      // earlier totals are only here (TP-0417, plan §6.3); Pi has no cumulative
      // value to heal from, so the board row is its only recovery (TP-0418).
      tokensInput: telemetryCount(tokens.input),
      tokensOutput: telemetryCount(tokens.output),
      tokensCacheRead: telemetryCount(tokens.cache_read),
      tokensCacheWrite: telemetryCount(tokens.cache_write),
      costUsd: telemetryAmount(snapshot.cost_usd),
      tokenSource: snapshot.token_source ?? null,
      runtimeVersion: snapshot.runtime_version ?? null,
      skills: Array.isArray(snapshot.skills) ? snapshot.skills.map((skill) => ({ ...skill })) : [],
    };
  }

  /**
   * The entry's telemetry accumulator, created on first use.
   *
   * @param {object} entry
   * @param {{adopt?: boolean}} [options] `adopt` lets a resumed conversation
   *   recover an older record's snapshot from the board (one bounded read).
   */
  function sessionTelemetryOf(entry, options = {}) {
    if (entry?.worker === undefined || entry.worker === null) return null;
    const stored = entry.worker.telemetry;
    if (stored !== null && typeof stored === "object") {
      if (!Array.isArray(stored.models)) stored.models = [];
      if (!Array.isArray(stored.skills)) stored.skills = [];
      return stored;
    }
    const nativeId = nativeSessionIdOf(entry);
    const recovered = options.adopt === true && nativeId !== null ? adoptBoardTelemetry(entry) : null;
    const telemetry = recovered ?? blankTelemetry();
    entry.worker.telemetry = telemetry;
    return telemetry;
  }

  /**
   * Switch the accumulator to the runtime's current conversation.
   *
   * A different native id is a **new conversation**: the counters restart, the
   * start stamp is this dispatch, and only the lane-scoped role skill survives
   * (plan §5.3). A still-unknown id (`null`, a fresh Claude before `init`) leaves
   * the accumulator alone — the first `init` fills it in.
   *
   * @param {object} telemetry
   * @param {string|null} nativeSessionId
   */
  function advanceUsageSession(telemetry, nativeSessionId) {
    if (typeof nativeSessionId !== "string" || nativeSessionId === "") return telemetry;
    if (telemetry.usageSession === null || telemetry.usageSession === undefined) {
      telemetry.usageSession = nativeSessionId;
      return telemetry;
    }
    if (telemetry.usageSession === nativeSessionId) return telemetry;
    const reset = blankTelemetry();
    reset.usageSession = nativeSessionId;
    reset.startedAt = nowIso(now);
    reset.roleSkill = telemetry.roleSkill;
    reset.roleSkillSource = telemetry.roleSkillSource;
    return reset;
  }

  /**
   * Fold one adapter `usage` event into the accumulator (TP-0417 · P2,
   * TP-0418 · P3, plan §6.1).
   *
   * The adapter owns its runtime's parsing and says whether its numbers are
   * **cumulative** (Claude's result, Codex's `thread/tokenUsage/updated`) or
   * **per message** (Pi's `message_end`). A cumulative snapshot **replaces** a
   * per-message reading **adds** — adding cumulative readings up would multiply
   * the total (TP-0417 plan §4.1). An omitted counter never erases a known
   * value, and a per-message `null` contributes nothing. An event that omits
   * the flag is treated as cumulative: summing a running total would
   * double-count, the worse failure.
   *
   * A cumulative reading whose counters and cost are **all zero** is a crash or
   * a pre-2.1.277 resume's zeroed snapshot, not a measurement: it never
   * overwrites a positive snapshot, and a first all-zero reading stays `null` —
   * an unknown is never recorded as a fake `0` (TP-0417 plan §3.3 R5, §6.3;
   * TP-0418 plan §3.3). A per-message zero IS a measurement and is recorded.
   * A changed native id restarts the counters **before** the values land. The
   * board write that carries the snapshot is the close (or the next register),
   * so a live row updates at the turn boundary only.
   *
   * @param {object} entry
   * @param {object} event the adapter's `usage` event
   * @returns {boolean} whether the accumulator changed
   */
  function applyUsageEvent(entry, event) {
    if (event === null || typeof event !== "object") return false;
    let telemetry = sessionTelemetryOf(entry);
    if (telemetry === null) return false;
    const advanced = advanceUsageSession(telemetry, event.sessionId);
    if (advanced !== telemetry) {
      telemetry = advanced;
      entry.worker.telemetry = telemetry;
    }
    const tokens = event.tokens !== null && typeof event.tokens === "object" ? event.tokens : {};
    const cumulative = event.cumulative !== false;
    const readings = [
      ["tokensInput", telemetryCount(tokens.input)],
      ["tokensOutput", telemetryCount(tokens.output)],
      ["tokensCacheRead", telemetryCount(tokens.cacheRead)],
      ["tokensCacheWrite", telemetryCount(tokens.cacheWrite)],
    ];
    const cost = telemetryAmount(event.costUsd);
    // Nothing was measured (every counter unknown, no cost): keep the snapshot.
    if (readings.every(([, value]) => value === null) && cost === null) return false;
    // A cumulative all-zero reading is a crash or a zeroed resume, not a
    // measurement: it never erases a positive snapshot, and a first all-zero
    // reading is never recorded as a fake 0.
    if (
      cumulative
      && readings.every(([, value]) => value === null || value === 0)
      && (cost === null || cost === 0)
    ) {
      return false;
    }
    const models = Array.isArray(event.models) ? event.models : [];
    if (cumulative) {
      // The runtime's own set, ordered by output-token share: the primary is
      // the model that produced the most output (plan §3.4).
      const set = models
        .filter((name) => typeof name === "string" && name.trim() !== "")
        .map((name) => name.trim());
      if (set.length > 0) telemetry.models = [...new Set(set)];
    } else {
      for (const value of models) {
        if (typeof value !== "string" || value.trim() === "") continue;
        const model = value.trim();
        if (!telemetry.models.includes(model)) telemetry.models.push(model);
      }
    }
    for (const [field, value] of readings) {
      if (value === null) continue;
      if (cumulative) telemetry[field] = value;
      else telemetry[field] = (Number.isInteger(telemetry[field]) ? telemetry[field] : 0) + value;
    }
    if (cost !== null) {
      if (cumulative) telemetry.costUsd = cost;
      else telemetry.costUsd = (typeof telemetry.costUsd === "number" ? telemetry.costUsd : 0) + cost;
    }
    if (typeof event.tokenSource === "string" && event.tokenSource !== "") {
      telemetry.tokenSource = event.tokenSource;
    }
    if (typeof event.runtimeVersion === "string" && event.runtimeVersion !== "") {
      telemetry.runtimeVersion = event.runtimeVersion;
    }
    persistState();
    return true;
  }

  /** The accumulator as the board write's telemetry object (unknowns omitted). */
  function telemetryForBoard(telemetry) {
    if (telemetry === null || telemetry === undefined) return undefined;
    const count = (value) => (Number.isInteger(value) ? value : undefined);
    return {
      usageSession: telemetry.usageSession ?? undefined,
      models: Array.isArray(telemetry.models) && telemetry.models.length > 0 ? [...telemetry.models] : undefined,
      roleSkill: telemetry.roleSkill ?? undefined,
      roleSkillSource: telemetry.roleSkillSource ?? undefined,
      // One aggregated entry per name; an empty list is omitted, so a close
      // never blanks evidence it did not observe (the repository merges).
      skills: Array.isArray(telemetry.skills) && telemetry.skills.length > 0
        ? telemetry.skills.map((skill) => ({ ...skill }))
        : undefined,
      startedAt: telemetry.startedAt ?? undefined,
      activeMs: Number.isInteger(telemetry.activeMs) ? telemetry.activeMs : undefined,
      lastTurnMs: Number.isInteger(telemetry.lastTurnMs) ? telemetry.lastTurnMs : undefined,
      turns: Number.isInteger(telemetry.turns) ? telemetry.turns : undefined,
      // TP-0417 · P2 / TP-0418 · P3 — the token reading and its provenance. An
      // unknown is omitted, never a fake 0, so the board's merge keeps what it
      // recorded; a reported 0 is a value (plan §3.3).
      tokensInput: telemetryCount(telemetry.tokensInput) ?? undefined,
      tokensOutput: telemetryCount(telemetry.tokensOutput) ?? undefined,
      tokensCacheRead: telemetryCount(telemetry.tokensCacheRead) ?? undefined,
      tokensCacheWrite: telemetryCount(telemetry.tokensCacheWrite) ?? undefined,
      costUsd: telemetryAmount(telemetry.costUsd) ?? undefined,
      tokenSource: telemetry.tokenSource ?? undefined,
      runtimeVersion: telemetry.runtimeVersion ?? undefined,
    };
  }

  /**
   * The snapshot to write at register: what is known before the turn, plus the
   * role skill this dispatch opened with.
   *
   * @param {object} entry @param {object|null} job
   */
  function prepareBoardTelemetry(entry, job) {
    let telemetry = sessionTelemetryOf(entry, { adopt: true });
    if (telemetry === null) return null;
    telemetry = advanceUsageSession(telemetry, nativeSessionIdOf(entry));
    if (telemetry.startedAt === null || telemetry.startedAt === undefined) {
      telemetry.startedAt = nowIso(now);
    }
    // TP-0419 — one bounded catalog scan per dispatch: the runtime's discovery
    // roots are what a tool path is resolved against later in the turn.
    entry.skillCatalog = buildSkillCatalog({
      home: kindHome,
      cwd: entry.cwd,
      actorKind: entry.actorKind ?? opts.actorKind,
      log,
    });
    entry.worker.telemetry = telemetry;
    const name = job?.skill?.name;
    if (typeof name === "string" && name !== "") {
      telemetry.roleSkill = name;
      telemetry.roleSkillSource = job.skill.source ?? null;
      // The loop's own load is authoritative evidence: the adapter appended the
      // body to the system prompt (`host-inject`) or sent a `/<name>` opener.
      recordSkillEvidence(entry, {
        source: typeof telemetry.roleSkillSource === "string" ? telemetry.roleSkillSource : "host-inject",
        name,
        via: "main",
      });
    }
    return telemetry;
  }

  /**
   * Register the board-visible row for the turn that is about to run. Best
   * effort by construction: a missing agent or a down board only logs.
   *
   * @param {object} entry @param {object|null} row @param {object|null} job the
   *   dispatch, whose `skill` names the role skill this turn loaded.
   */
  function registerBoardSession(entry, row, job = null) {
    if (opts.dryRun === true) return;
    if (entry.boardSession?.status === SESSION_STATUS.RUNNING) return;
    const owner = String(entry.worker?.agent ?? "").trim();
    if (owner === "") {
      log(`session: ${entry.key} has no agent — no board session row is written`, { level: "warn" });
      return;
    }
    const seg = boardSegmentOf(entry);
    const round =
      entry.role === "reviewer"
        ? Number(entry.worker?.reviewRound ?? row?.review_round ?? roundOf(row))
        : roundOf(row);
    const nativeSessionId = nativeSessionIdOf(entry);
    const telemetry = prepareBoardTelemetry(entry, job);
    const registered = boardSession.register({
      card: row?.card ?? entry.worker?.card ?? null,
      seg,
      owner,
      ownerKind: entry.actorKind,
      phase: seg,
      pid: entry.handle?.pid ?? null,
      round,
      generation: entry.worker?.generation ?? 1,
      planMode: entry.worker?.planMode ?? "fresh",
      carry: entry.worker?.resumeState ?? null,
      meta: nativeSessionMeta(entry, nativeSessionId),
      telemetry: telemetryForBoard(telemetry),
    });
    if (registered.ok === true) {
      entry.boardSession = {
        seg,
        status: SESSION_STATUS.RUNNING,
        nativeSessionId,
        models: telemetry?.models?.join("|") ?? "",
        runtimeVersion: telemetry?.runtimeVersion ?? null,
      };
    }
  }

  /**
   * Publish the runtime conversation id the first turn learned.
   *
   * Claude reports its id on `init`, after the row was registered; without
   * this second write the drawer would only ever see the board's derived key
   * and could not offer a resume command. TP-0480 also runs it from the `init`
   * handler: the model and the runtime build land while the turn still runs,
   * and a changed native id carries the reset that clears the previous
   * conversation's counters. One write per conversation or per newly learned
   * field; a call with nothing new writes nothing.
   */
  function annotateBoardSession(entry) {
    if (opts.dryRun === true) return;
    if (entry.boardSession?.status !== SESSION_STATUS.RUNNING) return;
    const nativeSessionId = nativeSessionIdOf(entry);
    if (nativeSessionId === null) return;
    // The first `init` of a fresh conversation: the accumulator switches to the
    // id the runtime just named, which restarts the counters if this is not the
    // conversation the register wrote.
    let telemetry = sessionTelemetryOf(entry);
    if (telemetry === null) return;
    const advanced = advanceUsageSession(telemetry, nativeSessionId);
    if (advanced !== telemetry) {
      telemetry = advanced;
      entry.worker.telemetry = telemetry;
      persistState();
    }
    const modelsKey = telemetry.models.join("|");
    const runtimeKey = telemetry.runtimeVersion ?? null;
    const firstId = nativeSessionId !== entry.boardSession.nativeSessionId;
    const modelLearned = modelsKey !== (entry.boardSession.models ?? "");
    const versionLearned = runtimeKey !== (entry.boardSession.runtimeVersion ?? null);
    if (!firstId && !modelLearned && !versionLearned) return;
    const annotated = boardSession.annotate({
      card: entry.worker?.card ?? null,
      seg: entry.boardSession.seg,
      owner: entry.worker?.agent ?? null,
      ownerKind: entry.actorKind,
      phase: entry.boardSession.seg,
      pid: entry.handle?.pid ?? null,
      meta: nativeSessionMeta(entry, nativeSessionId),
      telemetry: telemetryForBoard(telemetry),
    });
    if (annotated.ok === true) {
      entry.boardSession.nativeSessionId = nativeSessionId;
      entry.boardSession.models = modelsKey;
      entry.boardSession.runtimeVersion = runtimeKey;
    }
  }

  /**
   * Close the row once per turn; every terminal branch may call this.
   *
   * The accumulated snapshot rides the close, so the final turn's duration and
   * counters land in the one write that changes the status (plan §6.2). The
   * board merges: a value this pool never observed keeps what it recorded.
   */
  function closeBoardSession(entry, status = SESSION_STATUS.CLOSED) {
    if (entry?.boardSession?.status !== SESSION_STATUS.RUNNING) return;
    entry.boardSession.status = "closing";
    const telemetry = sessionTelemetryOf(entry);
    boardSession.close({
      card: entry.worker?.card ?? null,
      seg: entry.boardSession.seg,
      owner: entry.worker?.agent ?? null,
      failed: status === SESSION_STATUS.FAILED,
      telemetry: telemetryForBoard(telemetry),
    });
    entry.boardSession.status = SESSION_STATUS.CLOSED;
  }

  /**
   * Close board rows this pool did not live to close. The natural key is
   * `taskId|seg|owner`; a row whose pid is still alive belongs to a live
   * conversation and is never closed from here.
   */
  async function reconcileBoardSessions(deadline) {
    const liveKeys = new Set();
    for (const entry of sessions.values()) {
      const taskId = entry.worker?.taskId;
      const owner = entry.worker?.agent;
      if (typeof taskId !== "string" || taskId === "" || typeof owner !== "string" || owner === "") continue;
      liveKeys.add(`${taskId}|${boardSegmentOf(entry)}|${owner}`);
    }
    const current = await boardSession.reconcile({ loopId: boardSession.loopId, liveKeys, deadline });

    // A relocated loop left its old board rows `running`: the old loop id is
    // the old state directory. The installer writes this marker once; close
    // those rows with the same reconciler, then drop it. A board that is down
    // keeps the marker for the next start.
    const marker = join(stateDir, STATE_FILES.legacyLoopIds);
    const legacy = readJsonFile(marker, null);
    const dirs = Array.isArray(legacy.value) ? legacy.value.filter((dir) => typeof dir === "string" && dir !== "") : [];
    let legacyOk = current.ok === true;
    for (const dir of dirs) {
      const previous = createBoardSession({
        opts: { ...opts, state: join(dir, STATE_FILES.supervisor) },
        log,
        isAlive,
      });
      const outcome = await previous.reconcile({ loopId: previous.loopId, liveKeys, deadline });
      if (outcome.ok !== true) legacyOk = false;
    }
    if (legacyOk && dirs.length > 0) {
      try {
        rmSync(marker, { force: true });
      } catch {
        // A marker we cannot remove is retried on the next start.
      }
    }
    return current;
  }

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
  function forgetSession(key) {
    if (typeof key !== "string" || key === "") return;
    sessions.delete(key);
    if (state.projects?.[key] !== undefined) delete state.projects[key];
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
  function recordInterrupt(row, key) {
    const review = String(row?.role ?? ROLE_LANE.WORKER) === "reviewer";
    ledger = upsertSubagent(ledger, {
      sessionKey: key ?? (typeof row?.worker_key === "string" ? row.worker_key : null),
      lane: review ? "reviewer" : ROLE_LANE.WORKER,
      actorKind: row?.actor_kind ?? opts.actorKind,
      subagentId: null,
      role: row?.role ?? ROLE_LANE.WORKER,
      agentRole: row?.agent_role ?? null,
      card: row?.card ?? null,
      type: "card-session",
      status: LEDGER_STATUS.INTERRUPTED,
      lastResult: "claim cycle exited — turn interrupted, the next claim starts fresh",
      queueId: row?.id ?? null,
      project: row?.project ?? null,
      projectDir: row?.project_dir ?? row?.target_dir ?? null,
      workspace: row?.workspace?.path ?? row?.target_dir ?? null,
      round: roundOf(row ?? {}),
    });
    writeLedgerState();
  }

  /** A bounded wait; the pool's drain clock must never hang on an adapter. */
  function boundedWait(ms) {
    return new Promise((resolveWait) => {
      const timer = setTimeout(resolveWait, ms);
      timer.unref?.();
    });
  }

  /**
   * Interrupt one live handoff and make its row terminal.
   *
   * Order is the plan's: **the token and `entry.interrupted` are set
   * synchronously before `interrupt()`**, so the send path and the settlement
   * path can never mistake this turn for a live delivery. Both waits are
   * bounded independently, so a hung adapter costs the drain clock at most
   * `2 × INTERRUPT_SETTLE_MS` and never signals a shared process.
   *
   * @param {object} entry the pool's live entry
   * @param {object} row the queue row it owns
   * @param {object|null} request the marker to unlink on success
   * @returns {Promise<{ok: boolean, error: string|null}>}
   */
  async function abortEntry(entry, row, request) {
    // The key may be reused by a later handoff; `queueId` is the precise
    // identity, with the worker key as the fallback for a row written before it.
    const sameHandoff =
      entry?.worker?.queueId === row?.id ||
      (typeof row?.worker_key === "string" && entry?.key === row.worker_key);
    if (!sameHandoff) return { ok: false, error: "entry does not own this handoff" };
    markRowInterrupted(row);
    entry.interrupted = true;
    if (typeof entry.handle?.interrupt === "function") {
      await Promise.race([
        Promise.resolve()
          .then(() => entry.handle.interrupt())
          .catch(() => {}),
        boundedWait(INTERRUPT_SETTLE_MS),
      ]);
    }
    await Promise.race([
      closeEntry(entry, { dropSession: true }).catch(() => {}),
      boundedWait(INTERRUPT_SETTLE_MS),
    ]);
    forgetSession(entry.key);
    const completed = completeCards(stateDir, [row.id], {
      status: QUEUE_STATUS.INTERRUPTED,
      error: "card left its claim cycle",
    });
    if (completed.ok !== true) {
      // The marker stays: the queue lock was busy, and the next tick retries.
      return { ok: false, error: completed.error ?? "queue write failed" };
    }
    recordInterrupt(row, entry.key);
    if (request !== null && request !== undefined) removeInterruptRequest(request);
    return { ok: true, error: null };
  }

  /**
   * The settlement path for a turn whose card already left its claim cycle.
   * Idempotent with `abortEntry`: the row may already be `interrupted`, and
   * `completeCards` skips a terminal row. The token is cleared only here, after
   * the row is terminal, so a missed marker cannot be resurrected.
   */
  function settleInterrupted(row, entry) {
    const key = entry?.key ?? (typeof row?.worker_key === "string" ? row.worker_key : null);
    forgetSession(key);
    const completed = completeCards(stateDir, [row.id], {
      status: QUEUE_STATUS.INTERRUPTED,
      error: "card left its claim cycle",
    });
    // A queue-lock refusal keeps the token: the row is still `processing`, and
    // the next tick must retry the same terminal write rather than let a later
    // tick resume or time it out (which would spend a counter).
    if (completed.ok === true) {
      recordInterrupt(row, key);
      clearRowInterrupted(row);
    }
    if (entry !== undefined && entry !== null) {
      entry.busy = false;
      entry.interrupted = true;
      entry.worker.status = "idle";
    }
    persistState();
    return completed;
  }

  /**
   * Consume `stateDir/interrupts/` on its own 1 s clock.
   *
   * Runs beside the question clock, never inside `tick()`: a tick awaits every
   * turn, and the whole point of an interrupt is to stop one. Question rows are
   * excluded — a director lane has no claim cycle and must never be killed by a
   * worker's marker.
   *
   * The row's state decides:
   *
   *   terminal (`done`/`failed`/`interrupted`) → forget the finished session,
   *   consume the marker; no state change. (The benign `in_review → done`.)
   *   `pending` → the turn has not started; mark and complete `interrupted`.
   *   `processing` + our live entry → `abortEntry`.
   *   `processing` + no live entry / a dead owner → complete `interrupted`.
   *   `processing` + another live pid → leave it to the owning pool.
   *   no matching row → keep as a tombstone (`INTERRUPT_TOMBSTONE_MS`).
   *
   * A queue read failure keeps every marker: the next tick retries. A failed
   * per-row `completeCards` keeps that marker too.
   *
   * @returns {Promise<{ok: boolean, interrupted: number, pending: number, skipped: number, error: string|null}>}
   */
  async function drainInterrupts() {
    if (drainingInterrupts) return { ok: true, interrupted: 0, pending: 0, skipped: 0, error: null };
    drainingInterrupts = true;
    try {
      const index = readInterruptRequestIndex(stateDir);
      for (const file of index.corrupt) {
        log(`session: discarded a corrupt interrupt request (${file})`, { level: "warn" });
      }
      if (index.files.length === 0) {
        return { ok: true, interrupted: 0, pending: 0, skipped: 0, error: null };
      }
      pruneInterruptRequests(stateDir, { now: now() });
      const read = readCards(stateDir);
      if (read.error !== null) {
        // Never treat an unreadable queue as "no matching row": that would
        // consume the marker and lose the interrupt.
        log(`session: interrupt drain could not read the card queue: ${read.error}`, { level: "warn" });
        return { ok: false, interrupted: 0, pending: 0, skipped: index.files.length, error: read.error };
      }
      const requests = new Map();
      for (const request of [...index.byTask.values(), ...index.byCard.values()].flat()) {
        requests.set(request.file, request);
      }
      const consumed = new Set();
      let interrupted = 0;
      let pending = 0;
      let skipped = 0;
      for (const row of read.value.cards) {
        if (isQuestionRow(row)) continue;
        const matches = interruptRequestsForRow(index, row);
        if (matches.length === 0) continue;
        const consume = () => {
          for (const match of matches) {
            consumed.add(match.file);
            removeInterruptRequest(match.file);
          }
        };
        if (isTerminalCardRow(row)) {
          // The turn (if any) already settled. Only the durable session is left
          // to forget; the board is untouched.
          forgetSession(row.worker_key);
          consume();
          continue;
        }
        if (row.status === QUEUE_STATUS.PENDING) {
          markRowInterrupted(row);
          const completed = completeCards(stateDir, [row.id], {
            status: QUEUE_STATUS.INTERRUPTED,
            error: "card left its claim cycle before its turn started",
          });
          if (completed.ok === true) {
            forgetSession(row.worker_key);
            recordInterrupt(row, row.worker_key);
            consume();
            pending += 1;
          } else {
            skipped += 1;
          }
          continue;
        }
        if (row.status !== QUEUE_STATUS.PROCESSING) continue;
        const key = typeof row.worker_key === "string" ? row.worker_key : null;
        const entry =
          (key === null ? undefined : sessions.get(key)) ??
          [...sessions.values()].find((session) => session.worker?.queueId === row.id);
        if (entry !== undefined) {
          const result = await abortEntry(entry, row, matches[0]);
          if (result.ok === true) {
            for (const match of matches.slice(1)) {
              consumed.add(match.file);
              removeInterruptRequest(match.file);
            }
            interrupted += 1;
          } else {
            skipped += 1;
          }
          continue;
        }
        // No in-process entry. Another live pool may own the row; only a dead
        // owner (or this pool, whose entry is gone) may be finalized here.
        const ownerPid = Number(row.claimedByPid);
        const ownedByAnotherLivePool =
          Number.isInteger(ownerPid) &&
          ownerPid > 0 &&
          ownerPid !== process.pid &&
          isAlive(ownerPid);
        if (ownedByAnotherLivePool) {
          skipped += 1;
          continue;
        }
        markRowInterrupted(row);
        const completed = completeCards(stateDir, [row.id], {
          status: QUEUE_STATUS.INTERRUPTED,
          error: "card left its claim cycle; no live turn to interrupt",
        });
        if (completed.ok === true) {
          forgetSession(row.worker_key);
          recordInterrupt(row, row.worker_key);
          consume();
          interrupted += 1;
        } else {
          skipped += 1;
        }
      }
      // Unmatched requests are tombstones: they catch a late first read of a
      // row that was already in the queue, and expire quickly. The absolute
      // prune above is the backstop.
      for (const [file, request] of requests) {
        if (consumed.has(file)) continue;
        const at = Date.parse(String(request.requested_at ?? ""));
        if (!Number.isFinite(at) || now() - at >= INTERRUPT_TOMBSTONE_MS) removeInterruptRequest(file);
      }
      if (interrupted > 0 || pending > 0) {
        log(`session: interrupted ${interrupted + pending} turn(s) whose card left its claim cycle`, {
          level: "info",
          event: "turn_interrupted",
          interrupted: interrupted + pending,
        });
      }
      return { ok: true, interrupted, pending, skipped, error: null };
    } finally {
      drainingInterrupts = false;
    }
  }

  /**
   * TP-0576 — 补交付 (redelivery): consume the 待交付 (pending delivery)
   * records a crash left behind.
   *
   * A record is the witness of a turn terminal state, written before the queue
   * walked terminal. Its application finishes what the crash interrupted, in
   * the live settlement's own order, and never advances a state twice: the
   * walk skips terminal rows, the ledger upsert runs only when no terminal row
   * exists for the session, and a hold applies only while the card is still
   * `in_progress`. Unlinking the record is the commit — a crash before it
   * replays idempotent steps; after it, nothing.
   *
   * The interrupted terminal state is deliberately absent here: its durable
   * pre-walk witness is the interrupt marker itself (`interrupts/`), consumed
   * by `drainInterrupts`. This drain runs once on the startup path — before
   * `reattachOnStart`, so a finished handoff is never resumed as a new turn —
   * and then on its own clock for a record whose application failed
   * transiently (a busy queue lock, an unreadable board).
   *
   * @returns {Promise<{ok: boolean, applied: number, dropped: number, error: string|null}>}
   */
  async function drainDeliveries() {
    const index = readDeliveryRecords(stateDir);
    for (const file of index.corrupt) {
      log(`session: discarded a corrupt delivery record (${file})`, { level: "warn" });
    }
    if (index.records.length === 0) return { ok: true, applied: 0, dropped: 0, error: null };
    const read = readCards(stateDir);
    if (read.error !== null) {
      // A queue read failure keeps every record: the next pass retries.
      return { ok: false, applied: 0, dropped: 0, error: read.error };
    }
    const rows = new Map(read.value.cards.map((entry) => [String(entry.id), entry]));
    let applied = 0;
    let dropped = 0;
    for (const record of index.records) {
      const row = rows.get(String(record.id));
      if (row === undefined) {
        // The queue is a work list, not a log: a pruned row's history lives on
        // the board, and a record for a row no reader can match is noise.
        removeDeliveryRecord(stateDir, record.id);
        dropped += 1;
        continue;
      }
      if (roundOf(row) > record.round) {
        // A newer handoff owns the row: the stale record must never
        // terminal-ize a round that is still live.
        removeDeliveryRecord(stateDir, record.id);
        dropped += 1;
        continue;
      }
      if (record.outcome === "completed") {
        if (isTerminalCardRow(row) !== true) {
          const walked = completeCards(stateDir, [row.id]);
          if (walked.ok !== true) continue;
        }
        upsertDeliveryLedger(record, row);
        removeDeliveryRecord(stateDir, record.id);
        applied += 1;
        log(`session: redelivered the completed turn for ${row.card} (round ${record.round})`, {
          event: "delivery_redelivered",
          outcome: "completed",
          card: row.card,
          round: record.round,
        });
        continue;
      }
      // failed — the local walk first, then the hold it exists to witness.
      if (isTerminalCardRow(row) !== true) {
        const walked = completeCards(stateDir, [row.id], {
          status: QUEUE_STATUS.FAILED,
          error: record.error ?? "handoff failed",
        });
        if (walked.ok !== true) continue;
      }
      if (record.hold !== null) {
        const live = revalidateCard === null ? null : await revalidateCard({ card: row.card, row });
        if (live !== null && live?.ok !== true) {
          // Fail-soft, like every board reader in the settle path: an
          // unreadable board keeps the record for the next pass. The local
          // walk above is already durable, so the retry re-checks only the
          // hold.
          continue;
        }
        if (live === null || live.status === STATUS_IN_PROGRESS) {
          const held = holdCard(opts, log, row.card, {
            code: record.hold.code,
            reason: record.error ?? undefined,
            blockedReason: record.hold.blockedReason,
            body: deliveryHoldBody(record),
          });
          if (held.ok !== true) continue;
        }
      }
      removeDeliveryRecord(stateDir, record.id);
      applied += 1;
      log(`session: redelivered the failed turn for ${row.card} (round ${record.round})`, {
        event: "delivery_redelivered",
        outcome: "failed",
        card: row.card,
        round: record.round,
      });
    }
    return { ok: true, applied, dropped, error: null };
  }

  /**
   * Rebuild the ledger row the live settlement would have written, without
   * inventing a second one. A terminal row for the session means the crash
   * landed after `writeLedgerState`: keep it verbatim — its subagent id is the
   * one fact the record cannot carry. A live row merges through the upsert,
   * which preserves its id; no row at all is the crash before the ledger
   * write, and the record rebuilds it with a null id, exactly like
   * `recordInterrupt` does for an interrupted turn.
   */
  function upsertDeliveryLedger(record, row) {
    const sessionKey = record.sessionKey ?? row.worker_key ?? null;
    const review = String(row.role ?? ROLE_LANE.WORKER) === "reviewer";
    const settled = (ledger?.subagents ?? []).some(
      (entry) =>
        String(entry.sessionKey ?? "") === String(sessionKey ?? "") &&
        String(entry.card ?? "") === String(row.card ?? "") &&
        String(entry.role ?? ROLE_LANE.WORKER) === String(row.role ?? ROLE_LANE.WORKER) &&
        isLive(entry) !== true,
    );
    if (settled) return;
    ledger = upsertSubagent(ledger, {
      sessionKey,
      lane: review ? "reviewer" : ROLE_LANE.WORKER,
      actorKind: record.actorKind ?? row.actor_kind ?? opts.actorKind,
      subagentId: null,
      role: row.role ?? ROLE_LANE.WORKER,
      agentRole: row.agent_role ?? null,
      card: row.card,
      type: "card-session",
      status: LEDGER_STATUS.COMPLETED,
      lastResult: `${review ? "review" : ROLE_LANE.WORKER} session turn completed`,
      queueId: row.id,
      project: row.project ?? null,
      projectDir: row.project_dir ?? null,
      workspace: row.workspace?.path ?? row.target_dir ?? null,
      round: roundOf(row),
    });
    writeLedgerState();
  }

  /**
   * The hold body a redelivered hold carries — the same two texts the live
   * park paths write (`settleFailedHandoff`'s attempt-cap hold and
   * `parkCard`'s unrestorable session), chosen by the hold code.
   */
  function deliveryHoldBody(record) {
    if (record.hold.code === "HANDOFF_FAILED") {
      return [
        `The loop stopped dispatching this card after ${record.attempts ?? DEFAULT_CARD_MAX_ATTEMPTS} failed handoff turn(s).`,
        "",
        String(record.error ?? "").slice(0, 500),
        "",
        "It will not be retried automatically. Fix the cause, then move this card back to `todo` (or `in_progress`).",
      ].join("\n");
    }
    if (record.hold.code === "WORKER_SESSION_UNRESTORABLE" || record.hold.code === "REVIEW_SESSION_UNRESTORABLE") {
      return [
        `The loop could not restore this card's session (${record.error ?? "unrestorable session"}).`,
        "",
        "It will not be dispatched again automatically. Fix the cause (the agent CLI, the session, the workspace), then move this card back to `todo` or `in_progress`.",
      ].join("\n");
    }
    return null;
  }

  /**
   * Answer the question lane: one project-session turn per directory.
   *
   * Questions ride the worker lane's conversation — it owns the card context,
   * and the answer is a board write done as the card's agent. A question row
   * spawns no child and writes no ledger row, and the subagent budget is
   * untouched; the director's lens children belong to a replan/checkpoint row
   * (ADR 0036), not here.
   */
  async function routeQuestions(rows) {
    // TP-0278 — a director turn is a new turn. Paused means no session opens
    // and no question row is claimed; the rows stay `pending`, their attempt
    // counter untouched, and are routed on the next interval.
    if (cpuGatePaused(rows.length)) return 0;
    const groups = new Map();
    for (const row of rows) {
      const dir = String(row.target_dir ?? "");
      if (dir === "" || !dir.startsWith("/") || !existsSync(dir)) {
        completeCards(stateDir, [row.id], { status: QUEUE_STATUS.FAILED, error: "target_dir missing or not absolute" });
        log(`session: question ${row.card} has no usable target_dir (${JSON.stringify(row.target_dir)}) — failed`);
        continue;
      }
      if (!groups.has(dir)) groups.set(dir, []);
      groups.get(dir).push(row);
    }
    let answered = 0;
    // The in-flight card sessions, counted from the queue: a processing row is
    // the slot. The question rows themselves are not card work.
    const processingByProject = new Map();
    for (const row of readCards(stateDir).value.cards) {
      if (row.status !== QUEUE_STATUS.PROCESSING || isQuestionRow(row)) continue;
      const key = String(row.project ?? row.project_dir ?? row.target_dir ?? "");
      processingByProject.set(key, (processingByProject.get(key) ?? 0) + 1);
    }
    for (const [dir, cards] of groups) {
      // The director lane draws no worker budget, but it is still bounded by the
      // project's concurrency cap: one decision conversation per project must not
      // pile on a project whose workers are already at the limit.
      const project = String(cards[0]?.project ?? cards[0]?.project_dir ?? dir);
      const projectLive = processingByProject.get(project) ?? 0;
      if (projectConcurrency > 0 && projectLive >= projectConcurrency) {
        log(`session: ${project} is at its project cap — leaving ${cards.length} decision row(s) pending`);
        continue;
      }
      // The director lane draws no worker slot, but it is still a session: the
      // pool's global bound applies before a new project lane is opened. Only
      // non-worker conversations hold lane slots — worker sessions are bounded
      // by `--max-concurrency` through their processing rows, and counting them
      // here would let card work starve the director lane. Recomputed per group
      // so a lane opened earlier in this loop fills the pool for the next one.
      const laneSessions = [...sessions.keys()].filter((key) => !isWorkerKey(key)).length;
      if (!sessions.has(dir) && poolMax > 0 && laneSessions >= poolMax) {
        log(`session: lane session pool is full (${poolMax}) — leaving ${cards.length} decision row(s) pending`);
        continue;
      }
      // The director skill is part of the lane's opening state, so it is
      // resolved before the lane opens: an inline adapter takes it at open.
      const roleSet = loadRoles({
        home: opts.home,
        primaryKind: opts.actorKind,
        kindOrder: opts.kindOrder,
        explicitDir: opts.rolesDir ?? null,
      });
      // Installation location is the routing for the director too: the skill may sit on
      // another kind (a codex-only install, or a copy that was not migrated). Use the
      // kind that actually carries it, so the lane opens with that CLI.
      const directorKind = String(
        roleSet?.director?.kind ?? opts.actorKind ?? roleSet?.primaryKind ?? "claude",
      );
      const directorSkillDir =
        roleSet?.director?.exists === true ? (roleSet.director.skillDir ?? null) : null;
      const directorFingerprint = skillFingerprint(directorSkillDir);
      const directorMode = skillLoadMode(directorKind);
      const directorSkillPath =
        directorMode === "inline" &&
        typeof directorSkillDir === "string" &&
        existsSync(join(directorSkillDir, "SKILL.md"))
          ? join(directorSkillDir, "SKILL.md")
          : null;
      const opener =
        directorMode === "opener"
          ? {
              command: "/meerkat-director",
              flags: `--agent ${DIRECTOR_ACTOR_ID} --actor-kind=${directorKind}`,
              fingerprint: directorFingerprint,
            }
          : null;
      let entry = await ensureSession(dir, {
        cwd: dir,
        role: "director",
        actorKind: directorKind,
        skillPath: directorSkillPath,
      });
      if (entry.busy === true) {
        log(`session: ${dir} is busy — leaving ${cards.length} decision row(s) pending`);
        continue;
      }
      const claimed = claimCards(stateDir, {
        claimedBy: dir,
        pid: process.pid,
        limit: Math.min(QUESTION_BATCH_MAX, cards.length),
        ids: cards.map((row) => row.id),
        queueKind: QUEUE_KIND.QUESTION,
        now: nowIso(now),
      });
      if (!claimed.ok || claimed.cards.length === 0) {
        if (!claimed.ok) log(`session: question claim failed: ${claimed.error}`);
        continue;
      }
      if (
        entry.fresh !== true &&
        typeof directorFingerprint === "string" &&
        entry.openerFingerprint !== directorFingerprint
      ) {
        await closeEntry(entry, { dropSession: true });
        entry = await ensureSession(dir, {
          cwd: dir,
          role: "director",
          actorKind: directorKind,
          skillPath: directorSkillPath,
        });
      }
      entry.busy = true;
      let outcome;
      try {
        const opened = await ensureOpener(entry, opener, directorFingerprint);
        // Only a skill that actually resolved makes the per-turn path
        // redundant; a missing or failed install keeps the old fallback.
        const charterLoaded =
          opened.ok === true &&
          (directorMode === "inline"
            ? directorSkillPath !== null
            : typeof directorFingerprint === "string");
        outcome = await entry.handle.send(
          buildQuestionPrompt(claimed.cards, {
            // The lane runs on the kind that carries the director skill, which
            // may not be the supervisor's primary kind: name the one that writes.
            actorKind: directorKind,
            directorSkillPath: charterLoaded
              ? null
              : (typeof directorSkillDir === "string"
                  ? join(directorSkillDir, "SKILL.md")
                  : null),
            routing: roleSet?.routing?.text ?? null,
          }),
        );
      } finally {
        entry.busy = false;
        entry.lastUsedAt = nowIso(now);
      }
      if (outcome?.ok === true) {
        // The turn exited 0; that is not proof it settled the board. Verify each
        // question row against the live card. A note-only turn leaves the card
        // in_progress and is requeued for one backoff retry (the row-level cap
        // still bounds it); a failed read is fail-soft — completing the row lets
        // the next poll re-enqueue it if the question is still open.
        const settled = [];
        const unsettled = [];
        for (const row of claimed.cards) {
          if (row.intake === true) {
            // The request's own status is the proof. A turn that exits 0 after
            // creating cards but before recording them stays unsettled until
            // the exhaustion path adopts what it created.
            if (intakeOutcome === null) {
              settled.push(row);
              continue;
            }
            const live = await intakeOutcome({ requestId: row.request_id, row });
            if (live?.ok === true && live.settled !== true) unsettled.push(row);
            else settled.push(row);
            continue;
          }
          if (row.triage === true) {
            // The producer is `done`: a question-style outcome would settle on
            // "not in_progress" before the director did anything. The marker is
            // the only proof, and a stale producer needs no decision at all.
            if (triageOutcome === null) {
              settled.push(row);
              continue;
            }
            const live = await triageOutcome({
              card: row.card,
              round: row.round ?? row.delivery_round,
              row,
            });
            if (live?.ok === true && live.settled !== true && live.stale !== true) {
              unsettled.push(row);
            } else {
              settled.push(row);
            }
            continue;
          }
          if (row.route === true) {
            // A route turn is settled only when the board shows an assignee (or
            // the card left `todo`). A turn that exits 0 without assigning is
            // retried, and the exhaustion path parks the card for a human.
            if (routeOutcome === null) {
              settled.push(row);
              continue;
            }
            const live = await routeOutcome({ card: row.card, row });
            if (live?.ok === true && live.settled !== true) unsettled.push(row);
            else settled.push(row);
            continue;
          }
          if (row.replan === true || row.checkpoint === true) {
            // The row is settled by the round's own marker, not by the turn. A
            // stale row (the card already moved past this round) is done — a
            // newer delivery owns the decision — and must not be retried.
            const probe = row.checkpoint === true ? checkpointOutcome : replanOutcome;
            if (probe === null) {
              settled.push(row);
              continue;
            }
            const live = await probe({ card: row.card, round: row.round, row });
            if (live?.ok === true && live.settled !== true && live.stale !== true) {
              unsettled.push(row);
            } else {
              // ADR 0027 §6.3 / TP-0233 — the settled checkpoint's decision is
              // applied here: `continue`/`adjust` start the new slice (the
              // epoch write the design names); `stop` and `escalate` need no
              // write — the workflow phase refuses to plan on `stop`, and turns
              // `escalate` into the one crash-safe `hold_card(escalation)` path.
              if (row.checkpoint === true && live?.ok === true && live.settled === true) {
                applyCheckpointEpoch(row, live.decision);
              }
              settled.push(row);
            }
            continue;
          }
          if (questionOutcome === null) {
            settled.push(row);
            continue;
          }
          const live = await questionOutcome({ card: row.card, questionId: row.question_id, row });
          if (live?.ok === true && live.settled !== true) unsettled.push(row);
          else settled.push(row);
        }
        if (settled.length > 0) completeCards(stateDir, settled.map((card) => card.id));
        if (unsettled.length > 0) {
          // Retry the same row after a short backoff instead of failing it and
          // waiting for the next poll: the director's first turn may have written
          // the answer and only missed the release, and the worker is holding for
          // one bounded wait. The attempt budget is two turns per question.
          const retried = requeueCards(stateDir, unsettled.map((card) => card.id), {
            maxAttempts: DIRECTOR_MAX_ATTEMPTS,
            error: "director turn did not settle the question",
            retryAt: new Date(now() + QUESTION_RETRY_BACKOFF_MS).toISOString(),
          });
          // The bound is the end of the automatic path. Parking the card is
          // what stops a permanently unowned card from being re-offered every
          // pass with nobody to act on it.
          for (const row of unsettled) {
            if (!(retried.failedIds ?? []).includes(String(row.id))) continue;
            if (row.intake === true) {
              // No card to park: adopt the cards the lane did create, or record
              // the refusal, so the request reaches a terminal state the human
              // can read.
              settleIntakeExhausted(opts, row, log);
              continue;
            }
            if (row.triage === true) {
              // The producer is terminal: parkCard would try a move the state
              // machine refuses (and write a `question` nobody can answer).
              // Record the failed decision on the card and leave it `done`.
              noteTriageFailed(
                row.card,
                "the director did not consume the required handoff",
              );
              continue;
            }
            if (row.replan === true || row.checkpoint === true) {
              // ADR 0027 §6.3 — an evolution whose decision row failed twice is
              // parked `no_plan`: the automatic path is spent, and the person
              // who owns the goal decides. The marker is what keeps the phase
              // from enqueueing the same row every tick.
              holdEvolutionNoPlan(row, "the director never settled the decision row");
              continue;
            }
            parkCard(
              row.card,
              row.route === true
                ? "the director never assigned this unowned card (routing-table gap)"
                : "the director never settled the question",
              BLOCKED_REASON.DECISION,
            );
          }
          log(
            `session: director did not settle ${unsettled
              .map((card) => card.card ?? card.request_id)
              .join(", ")} — ` +
              (retried.failed > 0 ? "row failed after 2 attempts" : "retry scheduled"),
          );
        }
        answered += settled.length;
        continue;
      }
      // A persistent spawn/turn failure must not spin: the question interval
      // runs every second, so the row waits out the same backoff as an unsettled
      // turn, with the same two-turn budget.
      const retried = requeueCards(stateDir, claimed.cards.map((card) => card.id), {
        maxAttempts: DIRECTOR_MAX_ATTEMPTS,
        error: outcome?.error ?? "question turn failed",
        retryAt: new Date(now() + QUESTION_RETRY_BACKOFF_MS).toISOString(),
      });
      // An intake row whose turn kept crashing has no card to park: adopt what
      // the lane created or record the refusal, then let the row go.
      for (const row of claimed.cards) {
        if (!(retried.failedIds ?? []).includes(String(row.id))) continue;
        if (row.intake === true) {
          settleIntakeExhausted(opts, row, log);
          continue;
        }
        // A replan/checkpoint row whose turn never ran is the same dead end as
        // one that ran and wrote nothing: the evolution waits for a person.
        if (row.replan === true || row.checkpoint === true) {
          holdEvolutionNoPlan(row, outcome?.error ?? "the director turn never ran");
        }
      }
      log(`session: question turn for ${dir} failed: ${outcome?.error ?? "unknown error"} — retry scheduled`);
      if (/closed|exited|spawn error|timed out/.test(String(outcome?.error ?? ""))) {
        await closeEntry(entry, { dropSession: false });
      }
    }
    return answered;
  }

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
   * Route pending question rows only.
   *
   * This runs on its own interval, not inside the dispatch tick: the tick awaits
   * every worker turn, and a worker holding in `issue wait` must not keep the
   * director lane from being routed until that turn ends. It reads the queue and
   * drives the director lane; it never claims a card and never moves one.
   */
  async function routeQuestionsNow() {
    const read = readCards(stateDir);
    if (read.error !== null) {
      log(`session: card queue unreadable: ${read.error}`);
      return 0;
    }
    const due = read.value.cards.filter((row) => {
      if (row.status !== QUEUE_STATUS.PENDING || !isQuestionRow(row)) return false;
      const retryAt = Date.parse(String(row.retry_at ?? ""));
      return Number.isNaN(retryAt) || retryAt <= now();
    });
    if (due.length === 0) return 0;
    return routeQuestions(due);
  }

  /**
   * Plan one dispatch pass: recover, read the queue, open sessions, claim and
   * hand each job to a concurrently started send. Returns as soon as every send
   * has been started; the turns settle elsewhere.
   *
   * @returns {Promise<{ok: boolean, error?: string, jobs: object[], sends: Promise<unknown>[]}>}
   */
  async function planCards() {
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
    });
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
    pruneCards(stateDir, { now: now() });
    retireLegacyDispatched(stateDir);
    let read = readCards(stateDir);
    if (read.error !== null) {
      log(`session: card queue unreadable: ${read.error}`);
      return { ok: false, error: read.error, jobs: [], sends: [] };
    }
    const pending = read.value.cards.filter((card) => card.status === QUEUE_STATUS.PENDING);
    // TP-0278 — the gate sits after recovery/prune and before any session opens
    // or any row is claimed: a paused pass leaves every row `pending` with its
    // counters untouched, and touches neither in-flight turns nor the
    // settlement chain. The reading is taken on every pass — even an empty
    // queue — so a pause/resume transition is never delayed by an idle board.
    const cpuPaused = cpuGatePaused(pending.length);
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
    if (cpuPaused) {
      // Nothing is claimed and no session is opened; the rows wait here with
      // `attempts`/`recoveries` unchanged — a pause is not a failed attempt.
      return { ok: true, jobs: [], sends: [] };
    }
    const questionCards = new Set(questionRows.map((row) => String(row.card ?? "")));
    const groups = new Map();
    for (const card of handoffRows) {
      const dir = String(card.target_dir ?? "");
      if (dir === "" || !dir.startsWith("/") || !existsSync(dir)) {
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
            error: `redispatch check failed: ${live.error ?? UNKNOWN_VALUE}`,
          });
          droppedIds.push(card.id);
          log(`session: ${card.card} redispatch check failed — requeued`);
          continue;
        }
        if (live?.status !== STATUS_TODO && live?.status !== STATUS_IN_PROGRESS) {
          completeCards(stateDir, [card.id], {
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
      if (cardInFlight(cards[0].card)) {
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
          const rekeyed = rekeyWorkerEntry(previous, cards[0], {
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
      const skillMode = skillLoadMode(sessionKind);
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
      const systemPrompt = buildSessionSystemPrompt({
        staticPrompt: role?.systemPrompt ?? null,
        fallbackPrompt:
          lane === "reviewer" ? REVIEWER_SYSTEM_PROMPT_FALLBACK : WORKER_SYSTEM_PROMPT_FALLBACK,
        lane: lane === "reviewer" ? "reviewer" : ROLE_LANE.WORKER,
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
      const stop = () => {
        if (stopped) return;
        stopped = true;
        clearInterval(timer);
      };
      const timer = setInterval(() => {
        // One pulse at a time: a slow board must not stack calls, and one
        // refusal must be the end of the timer, not the first of several.
        if (stopped || inFlight) return;
        inFlight = true;
        void runCliAsync(opts, agent, ["issue", "heartbeat", card], {
          actorKind: row.actor_kind ?? opts.actorKind,
        })
          .then((result) => {
            if (result.ok === true) return;
            stop();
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
            const key = typeof row.worker_key === "string" ? row.worker_key : job?.key ?? null;
            const entry = key === null ? undefined : sessions.get(key);
            if (entry === undefined) return;
            void abortEntry(entry, row, null).catch((err) =>
              log(`session: could not interrupt ${card} after a refused pulse: ${err.message}`, {
                level: "warn",
              }),
            );
          })
          .finally(() => {
            inFlight = false;
          });
      }, every);
      timer.unref?.();
      return { stop };
    };

    const sendCardTurn = async (job) => {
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
                isTransientTurnError(opened.error) ||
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
          // A card turn runs until its child exits; only the opener is timed.
          const result = await entry.handle.send(`${fallback}${prompt}`);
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
      if (outcome?.resumeFailed === true && usedPlan === "resume") {
        await closeEntry(entry, { dropSession: false });
        entry = openSession(job.key, {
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
      }
      return { outcome, plan: usedPlan };
    };

    // The pulse covers the opener and the card prompt, and is cleared whatever
    // path the turn takes.
    const sendCardJob = async (job) => {
      const pulse = startCardPulse(job);
      const startedAt = now();
      let outcome = "failed";
      let error = null;
      // A runtime's own turn duration (Codex's `Turn.durationMs`): an optional
      // cross-check on the log line, never the duration source (TP-0418, plan §4.2.3).
      let runtimeDurationMs = null;
      try {
        const result = await sendCardTurn(job);
        const turn = result?.outcome;
        // TP-0480 — a turn the pool stopped because the card left its claim
        // cycle is `interrupted`, not `failed`. The adapter's terminal error
        // (SIGINT's `error_during_execution`) is the exit's artifact; the exit's
        // own story is the claim-cycle exit, so neither the outcome nor the
        // line carries it.
        const interrupted = job.entry?.interrupted === true || isRowInterrupted(job.cards[0]);
        if (turn?.ok === true) outcome = "ok";
        else if (turn?.interrupted === true || interrupted) outcome = "interrupted";
        if (turn?.ok !== true && interrupted !== true && typeof turn?.error === "string") {
          error = turn.error;
        }
        if (Number.isInteger(turn?.runtimeDurationMs) && turn.runtimeDurationMs >= 0) {
          runtimeDurationMs = turn.runtimeDurationMs;
        }
        return result;
      } finally {
        pulse.stop();
        // A turn has no wall-clock bound; its duration is the fact that makes a
        // stalled pool visible. One `card_turn` record per finished turn, in
        // the same shape as `skill_opener`: the age distribution is computed
        // from these lines, never from a timer.
        const durationMs = Math.max(0, now() - startedAt);
        // TP-0416 — the same wall clock becomes the session's duration
        // telemetry: the last turn's reading, the running total and the count
        // (plan §3.2, §6.4). Recorded before settlement, so the close that
        // follows carries it; if the row was already closed (an interrupt), the
        // next register writes the accumulated counters.
        const telemetry = sessionTelemetryOf(job.entry ?? null);
        if (telemetry !== null) {
          telemetry.lastTurnMs = durationMs;
          telemetry.activeMs = (Number.isInteger(telemetry.activeMs) ? telemetry.activeMs : 0) + durationMs;
          telemetry.turns = (Number.isInteger(telemetry.turns) ? telemetry.turns : 0) + 1;
          persistState();
        }
        const timing = {
          key: job.key,
          card: job.cards[0]?.card ?? null,
          duration_ms: durationMs,
          outcome,
          ...(runtimeDurationMs === null ? {} : { runtime_duration_ms: runtimeDurationMs }),
          ...(error === null ? {} : { error }),
        };
        log(`session: ${job.key} card turn finished in ${durationMs}ms (${outcome})`, {
          // A claim-cycle exit is expected, not a failure (TP-0480).
          level: outcome === "ok" || outcome === "interrupted" ? "info" : "warn",
          event: "card_turn",
          ...timing,
        });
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
  async function settleOneJob(job, settledJob) {
    let dispatched = 0;
    const { dir, lane, entry, cards: batch } = job;
    const row = batch[0];
    const review = lane === "reviewer";
    // TP-0125 — settlement priority: a turn the pool (or the pulse, or a
    // marker consumer) declared dead never spends an attempt, a timeout or a
    // recovery, whether it resolved or rejected. `abortEntry` may already
    // have finalized the row; this path is the one that runs when the adapter
    // settled first.
    if (job.entry?.interrupted === true || entry.interrupted === true || isRowInterrupted(row)) {
      settleInterrupted(row, job.entry ?? entry);
      return dispatched;
    }
    if (settledJob.status === "rejected") {
      const error = String(settledJob.reason?.message ?? settledJob.reason ?? "card turn failed");
      // A rejection can race the interrupt: re-check the token before it
      // spends an attempt.
      if (job.entry?.interrupted === true || entry.interrupted === true || isRowInterrupted(row)) {
        settleInterrupted(row, job.entry ?? entry);
        return dispatched;
      }
      for (const failedCard of batch) {
        await settleFailedHandoff(failedCard, lane === "reviewer", error);
      }
      entry.worker.status = "idle";
      entry.worker.lastError = error;
      closeBoardSession(entry, SESSION_STATUS.FAILED);
      persistState();
      if (/closed|exited|spawn error|timed out/.test(error)) {
        await closeEntry(entry, { dropSession: false, boardStatus: SESSION_STATUS.FAILED });
      }
      return dispatched;
    }
    const { outcome, plan = null } = settledJob.value;
    if (outcome?.ok === true) {
      // A review turn's whole deliverable is the verdict, so a "successful"
      // turn that left the card in_progress did not do its job. Keep the row
      // for another turn instead of closing the handoff in silence.
      if (review && revalidateCard !== null) {
        const live = await revalidateCard({ card: row.card, row });
        if (live?.ok === true && live.status === STATUS_IN_PROGRESS) {
          const error = "review turn ended without delivering a verdict";
          await settleFailedHandoff(row, true, error);
          entry.worker.status = "idle";
          entry.worker.lastError = error;
          closeBoardSession(entry, SESSION_STATUS.FAILED);
          persistState();
          return dispatched;
        }
      }
      // P7 — a worker turn's deliverable is the card's move: delivered
      // (`in_review`), parked with a question, or handed off. Left
      // `in_progress`, the turn is checked for the one legitimate hold —
      // `issue wait` — before it is called a miss and requeued under the same
      // attempt bound as any other failed handoff. An unreadable card or
      // question read stays fail-soft: silence is not proof of a missing
      // delivery, so the row closes exactly as it did before.
      if (!review && revalidateCard !== null) {
        const live = await revalidateCard({ card: row.card, row });
        if (live?.ok === true && live.status === STATUS_IN_PROGRESS) {
          const question =
            readOpenQuestion === null ? null : await readOpenQuestion({ card: row.card, row });
          if (question === null || question.ok !== true) {
            log(
              `session: worker ${row.card} stayed in_progress and its question state is ` +
                `${question === null ? "not injected" : "unreadable"} — handoff closed`,
              { level: "warn" },
            );
          } else if (question.open === true) {
            log(`session: worker ${row.card} asked a question and held — handoff closed`);
          } else {
            const error = "worker turn ended without delivering or asking";
            await settleFailedHandoff(row, false, error);
            entry.worker.status = "idle";
            entry.worker.lastError = error;
            closeBoardSession(entry, SESSION_STATUS.FAILED);
            persistState();
            return dispatched;
          }
        }
      }
      appendWorkerTurn(stateDir, job.key, { kind: "result", text: String(outcome.result ?? "") });
      // One terminal row per card turn. A card session is the whole unit of
      // work now: the queue's processing row held the slot, so the ledger
      // records the finished turn and nothing live.
      //
      // TP-0576 — the walk carries its 待交付 witness (the terminal state and
      // the delivery report), written before the row moves; the redelivery
      // drain consumes it here within a beat, and from disk after a crash.
      const walked = completeCards(stateDir, [row.id], {
        delivery: {
          outcome: "completed",
          report: String(outcome.result ?? ""),
          sessionKey: job.key,
          actorKind: opts.actorKind,
        },
      });
      if (walked.ok !== true) {
        log(`session: ${job.key} could not walk its queue row terminal: ${walked.error ?? "unknown error"}`, {
          level: "error",
        });
      }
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
      closeBoardSession(entry, SESSION_STATUS.CLOSED);
      dispatched += 1;
      persistState();
      writeLedgerState();
      return dispatched;
    }
    const error = String(outcome?.error ?? `${review ? "review" : ROLE_LANE.WORKER} turn failed`);
    if (plan === "replay" || outcome?.resumeFailed === true) {
      entry.worker.lastError = error;
      // A resume/replay that left a clean exit is the same transient failure as
      // a first turn: it never parks the card.
      if (isTransientTurnError(error)) {
        const transientSettle = await settleTransientHandoff(
          row,
          review,
          `session resume/replay failed: ${error}`,
        );
        entry.worker.status = "idle";
        entry.worker.lastError = error;
        // At the crash-recovery bound the card is parked; the conversation that
        // produced the clean exit must not be resumed. Below it the session is
        // kept for the retry.
        await closeEntry(entry, {
          dropSession: transientSettle.terminal === true,
          boardStatus: SESSION_STATUS.FAILED,
        });
        persistState();
        return dispatched;
      }
      if (review) {
        // A review has no question lane of its own: the session record is not
        // marked blocked, and the queue's attempt budget is what stops it. At
        // the bound the card gets the same execution hold as a worker's.
        await settleFailedHandoff(row, true, `review session resume/replay failed: ${error}`);
        entry.worker.status = "idle";
        await closeEntry(entry, { dropSession: true, boardStatus: SESSION_STATUS.FAILED });
        persistState();
        return dispatched;
      }
      entry.worker.status = "stale";
      entry.worker.blocked = true;
      // TP-0576 — the row walks terminal and `parkCard` holds the card below;
      // the record lets a crash between the two redeliver the hold.
      completeCards(stateDir, [row.id], {
        status: QUEUE_STATUS.FAILED,
        error: `worker session resume/replay failed: ${error}`,
        failureReason: classifyTurnError(error),
        delivery: {
          outcome: "failed",
          report: error,
          error: `worker session resume/replay failed: ${error}`,
          hold: { code: "WORKER_SESSION_UNRESTORABLE", blockedReason: BLOCKED_REASON.RESOURCE },
        },
      });
      log(`session: worker ${row.card} is blocked after a failed resume: ${error}`, {
        level: "error",
      });
      // Stop the 30-minute re-dispatch loop: the card is parked for a human
      // instead of leaving the claim `in_progress` for the stale recovery.
      parkCard(row.card, error);
      closeBoardSession(entry, SESSION_STATUS.FAILED);
      persistState();
      return dispatched;
    }
    let stillWorkable = true;
    if (revalidateCard !== null) {
      const live = await revalidateCard({ card: row.card, row });
      if (
        live?.ok === true &&
        typeof live.status === "string" &&
        live.status !== STATUS_TODO &&
        live.status !== STATUS_IN_PROGRESS
      ) {
        completeCards(stateDir, [row.id], {
          status: QUEUE_STATUS.DONE,
          error: `not re-dispatched: card is ${live.status}`,
        });
        entry.worker.status = "idle";
        stillWorkable = false;
        log(
          `session: ${review ? "review " : "worker "}${row.card} is ${live.status} after a failed turn — handoff completed`,
        );
      }
    }
    let settleResult = { terminal: false };
    if (stillWorkable) {
      settleResult = await settleFailedHandoff(row, review, error);
    }
    closeBoardSession(entry, SESSION_STATUS.FAILED);
    if (/closed|exited|spawn error/.test(error)) {
      // TP-0125 — a transient exit that reached its bound parks the card; the
      // next claim is fresh. Every other close keeps the record for the
      // same-round retry (or the blocked hold).
      await closeEntry(entry, {
        dropSession: isTransientTurnError(error) && settleResult.terminal === true,
        boardStatus: SESSION_STATUS.FAILED,
      });
    }
    // The turn settled; the record must not keep saying `running` (a failed
    // turn is retried on the next tick, and the guard reads `busy`).
    entry.worker.status = "idle";
    entry.worker.lastError = error;
    persistState();
    return dispatched;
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
        dispatched += await settleOneJob(jobs[index], settled[index]);
      } finally {
        releaseDispatch(jobs[index]);
      }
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
              return await settleOneJob(job, settled);
            } finally {
              releaseDispatch(job);
            }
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
      pendingSettlements.add(done);
      void done.finally(() => pendingSettlements.delete(done));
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

  async function evictIdle() {
    for (const entry of [...sessions.values()]) {
      if (entry.busy === true) continue;
      // TP-0275 — the turn may be between claim and send (`busy` not set yet).
      if (inFlightKeys.has(entry.key)) continue;
      if (isWorkerKey(entry.key)) {
        if (entry.worker?.status === "running") continue;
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
        if (sessionMaxAgeMs > 0 && age > sessionMaxAgeMs) {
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
        } else if (projectIdleMs >= 0 && idle > projectIdleMs) {
          entry.worker.status = "idle";
          await closeEntry(entry, { dropSession: false });
          log(`session: worker ${entry.key} idle — closed; resume id kept`);
        }
        continue;
      }
      // A non-card key is a director lane: the key is its directory.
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
      if (sessionMaxAgeMs > 0 && age > sessionMaxAgeMs) {
        await closeEntry(entry, { dropSession: true });
        log(`session: lane session ${entry.key} reached max-age — fresh next batch`);
      } else if (projectIdleMs >= 0 && idle > projectIdleMs) {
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
  async function settleFailedHandoff(row, review, error) {
    // A transient exit has its own counter and its own interrupt re-check;
    // dispatch first so that arm is guarded by `settleTransientHandoff` alone.
    if (isTransientTurnError(error)) return settleTransientHandoff(row, review, error);
    // TP-0125 — a marker can arrive during the settle's own awaits (a board
    // re-read, a comment write). It outranks the failure: the card left the
    // claim cycle, so this turn must not spend an attempt.
    if (isRowInterrupted(row)) {
      settleInterrupted(row, sessions.get(row.worker_key));
      return { terminal: true };
    }
    const label = review ? "review " : "worker ";
    // BM-03 — the failure_reason decides the retry. A whitelisted
    // infrastructure failure rides the attempt bound below; an agent, config
    // or unknown failure parks the card at once, because a retry re-spends a
    // paid turn on a failure that will repeat (docs/adr/0047).
    const reason = classifyTurnError(error);
    if (!isRetryableFailureReason(reason)) {
      // The park re-reads the card first: a card the human moved while the
      // turn unwound is not held (the same guard the crash bound uses); an
      // unreadable board never moves a card, and the stale-claim recovery
      // owns the claim instead.
      const live = revalidateCard === null ? null : await revalidateCard({ card: row.card, row });
      const closed = { status: QUEUE_STATUS.FAILED, error, failureReason: reason };
      if (live?.ok === true && live.status !== STATUS_IN_PROGRESS) {
        completeCards(stateDir, [row.id], closed);
        log(`session: ${label}${row.card} is ${live.status} after a ${reason} failure — row failed, card not held`);
        return { terminal: true };
      }
      if (live?.ok === false) {
        completeCards(stateDir, [row.id], closed);
        log(
          `session: ${label}${row.card} failed (${reason}) and could not be re-checked — row failed, the stale-claim recovery owns the claim`,
          { level: "warn" },
        );
        return { terminal: true };
      }
      completeCards(stateDir, [row.id], closed);
      holdCard(opts, log, row.card, {
        code: "HANDOFF_FAILED",
        reason: error,
        body: [
          `The loop stopped dispatching this card: its turn failed with a \`${reason}\` failure, which is not retried automatically.`,
          "",
          String(error ?? "").slice(0, 500),
          "",
          "Fix the cause, then move this card back to `todo` (or `in_progress`).",
        ].join("\n"),
      });
      log(
        `session: ${label}${row.card} failed (${reason}): ${error} — not retried; card held blocked/resource`,
        { level: "error" },
      );
      return { terminal: true };
    }
    // TP-0576 — the cap arm walks the row terminal and then holds the card on
    // the board; the record carries both facts so a crash between them is
    // redelivered (the drain completes the walk and applies the hold).
    const result = requeueCards(stateDir, [row.id], {
      error,
      failureReason: reason,
      delivery: {
        outcome: "failed",
        report: error,
        hold: { code: "HANDOFF_FAILED", blockedReason: BLOCKED_REASON.RESOURCE },
      },
    });
    if (result.ok !== true) {
      log(`session: ${label}${row.card} could not record the failure: ${result.error ?? "unknown error"}`, {
        level: "error",
      });
      return { terminal: false };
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
      return { terminal: true };
    }
    if (result.requeued > 0) {
      log(`session: ${label}${row.card} failed (${reason}): ${error} — requeued`);
    } else {
      log(`session: ${label}${row.card} failed (${reason}): ${error} — no live row to requeue`, {
        level: "warn",
      });
    }
    return { terminal: false };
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
   * @returns {Promise<{terminal: boolean}>}
   */
  async function settleTransientHandoff(row, review, error) {
    // TP-0125 — a claim-cycle exit outranks the transient failure: it spends
    // neither an attempt nor a recovery.
    if (isRowInterrupted(row)) {
      settleInterrupted(row, sessions.get(row.worker_key));
      return { terminal: true };
    }
    const label = review ? "review " : "worker ";
    const result = resumeCards(stateDir, [row.id], {
      error,
      failureReason: classifyTurnError(error),
    });
    if (result.ok !== true) {
      log(
        `session: ${label}${row.card} could not record the clean exit: ${result.error ?? "unknown error"}`,
        { level: "error" },
      );
      return { terminal: false };
    }
    if (result.failed > 0) {
      const live = revalidateCard === null ? null : await revalidateCard({ card: row.card, row });
      if (live?.ok === true && live.status !== STATUS_IN_PROGRESS) {
        log(
          `session: ${label}${row.card} is ${live.status} after the clean exit — not parked`,
        );
        return { terminal: true };
      }
      if (live?.ok === false) {
        // Fail-soft: an unreadable board never moves a card. The row is closed
        // and the ordinary stale-claim recovery owns the claim.
        log(
          `session: ${label}${row.card} could not be re-checked after repeated clean exits — not parked`,
          { level: "warn" },
        );
        return { terminal: true };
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
      return { terminal: true };
    }
    if (result.resumed > 0) {
      log(`session: ${label}${row.card} clean exit: ${error} — requeued, no attempt spent`);
    } else {
      log(`session: ${label}${row.card} clean exit: ${error} — no live row to requeue`, {
        level: "warn",
      });
    }
    return { terminal: false };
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
      if (!started) {
        return {
          ok: true,
          scanned: 0,
          reowned: 0,
          resumed: 0,
          requeued: 0,
          parked: 0,
          failed: [],
          error: null,
        };
      }
      const skipIds = [...inFlightJobs.values()].map((job) => String(job.rowId));
      const skipKeys = [...inFlightKeys];
      for (const [key, entry] of sessions) {
        if (entry.busy === true) skipKeys.push(key);
      }
      const result = recoverDeadRows(stateDir, {
        isAlive,
        poolPid: process.pid,
        skipIds,
        skipKeys,
      });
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
      if (pendingSettlements.size > 0) {
        const drained = await drainInFlight(Promise.allSettled([...pendingSettlements]), drainMs);
        if (!drained) {
          log(`session: settlement chain outlived ${drainMs}ms — stopping anyway`, {
            level: "warn",
            event: "stop_drain_timeout",
          });
        }
      }
      // Every kind's pool is ours to close. An injected pool (tests) is not:
      // its owner decides when it ends.
      for (const pool of kindPools.values()) {
        try {
          await pool.close();
        } catch (err) {
          log(`session: pool close failed: ${err.message}`);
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
          closeBoardSession(entry, SESSION_STATUS.CLOSED);
        }
      }
      for (const entry of [...sessions.values()]) sessions.delete(entry.key);
      // Only the lock owner may publish the stopped state: a start that never
      // took the lock (another pool owns it) must not clobber that pool's file.
      if (lockToken !== null) {
        persistState();
        releaseLock();
      }
      return { ok: true };
    },
    async tick(options = {}) {
      // Liveness does not depend on the pass: the heartbeat timer keeps beating
      // even while a card turn runs, so a long turn is never a wedge.
      persistState();
      try {
        if (options.dispatchOnly === true) {
          // TP-0275 — the resident pool's shape: plan, start the sends, return.
          // The chain settles them as they finish.
          const planned = await planCards();
          if (planned.ok === true) scheduleSettlements(planned.jobs, planned.sends);
          else log(`session: dispatch plan failed: ${planned.error}`);
          await evictIdle();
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
        await evictIdle();
        // Display-only: the age of the last *successful* tick. A fast failing
        // tick is degradation, not a wedge, so it is not a kill signal.
        lastTickOkAt = nowIso(now);
        return { cards: cardResult };
      } finally {
        persistState();
      }
    },
    async routeCards(options = {}) {
      return routeCards(options);
    },
    async routeQuestionsNow() {
      return routeQuestionsNow();
    },
    /** TP-0125 — consume the cross-process interrupt requests. */
    async drainInterrupts() {
      return drainInterrupts();
    },
    /** TP-0576 — consume the pending-delivery records a crash left behind. */
    async drainDeliveries() {
      return drainDeliveries();
    },
    async evictIdle() {
      return evictIdle();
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
        liveSubagents: liveSubagents(ledger).length,
        cardPending: cards.filter((card) => card.status === QUEUE_STATUS.PENDING).length,
        cardProcessing: cards.filter((card) => card.status === QUEUE_STATUS.PROCESSING).length,
        questionPending: cards.filter(
          (card) => String(card.queue_kind ?? "") === QUEUE_KIND.QUESTION && card.status === QUEUE_STATUS.PENDING,
        ).length,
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
    revalidateCard: (input) => readCardForRedispatch(opts, input.card, log),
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
    // no record. 2 is the "cannot run as invoked" code the missing-skill path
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
    return 2;
  }
  if (!started.ok) {
    log(`session: ${started.error}`, { level: "error" });
    return 1;
  }
  log("session: pool started");
  let stopping = false;
  let ticking = false;
  let inFlightTick = null;
  let firstTickDone = false;
  const interval = setInterval(() => {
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
  }, Math.max(50, Number(opts.sessionPollMs ?? SESSION_DEFAULTS.pollMs)));
  // Questions have their own clock. The dispatch tick awaits worker turns, and a
  // worker holding for an answer is exactly when the director lane must still be
  // routed; sharing the tick would serialize the answer behind the very turn it
  // is meant to unblock.
  let routingQuestions = false;
  let inFlightQuestions = null;
  const questionInterval = setInterval(() => {
    if (stopping || routingQuestions) return;
    routingQuestions = true;
    inFlightQuestions = pool
      .routeQuestionsNow()
      .catch((err) => log(`session: question tick failed: ${err.message}`, { level: "error" }))
      .finally(() => {
        routingQuestions = false;
        inFlightQuestions = null;
      });
  }, Math.max(50, Number(opts.sessionPollMs ?? SESSION_DEFAULTS.pollMs)));
  // The heartbeat is independent of the tick: while a turn is in flight the
  // state file must still say "the pool is here". A failed write (a full disk,
  // an I/O error, a throwing clock) is one record, not a dead pool: the next
  // beat retries and every other clock keeps running.
  const heartbeatMs =
    Number.isFinite(deps.poolHeartbeatMs) && deps.poolHeartbeatMs > 0
      ? Number(deps.poolHeartbeatMs)
      : POOL_HEARTBEAT_MS;
  const heartbeat = setInterval(() => {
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
      .catch((err) => log(`session: interrupt tick failed: ${err.message}`, { level: "error" }))
      .finally(() => {
        drainingInterrupts = false;
        inFlightDrain = null;
      });
  };
  const interruptInterval = setInterval(
    interruptTick,
    Math.max(50, Number(opts.sessionPollMs ?? SESSION_DEFAULTS.pollMs)),
  );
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
  const deliveryScanMs =
    Number.isFinite(deps.deliveryScanMs) && deps.deliveryScanMs > 0
      ? deps.deliveryScanMs
      : Math.max(50, Number(opts.sessionPollMs ?? SESSION_DEFAULTS.pollMs));
  const deliveryInterval = setInterval(deliveryTick, deliveryScanMs);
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
      clearInterval(interval);
      clearInterval(questionInterval);
      clearInterval(interruptInterval);
      clearInterval(deliveryInterval);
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
