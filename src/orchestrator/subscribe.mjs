#!/usr/bin/env node
/**
 * The event subscriber — the loop's ears.
 *
 * Spawns `taskctl events follow` — the local event hub's client — and asks for
 * a `continue` turn when a dispatch-relevant event arrives. The hub owns the
 * host's shared board connection; the loop still never speaks HTTP itself, because
 * board discovery, the token and the stream all live behind `taskctl`, and this
 * file only decides when to reconnect and when to wake the agent.
 *
 * It never claims, moves or wakes anything: the tick rescans, so
 * replay, duplicate frames and bursts are harmless and there is only one
 * dispatch path. A turn is requested only while a resident pool is live — with
 * no pool, poll could not dispatch anything, so the event path logs and skips
 * and the continue timer remains the patrol + workflow path.
 *
 * A burst is debounced (300 ms, capped at 2 s), at most one turn starts per
 * minute, and a turn refused by the continue lock is retried (5 s), not
 * dropped. The process publishes `subscribe.state.json` beside the other loop
 * state so `--supervisor=status` can tell streaming from reconnect-looping.
 */

import { readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";

import { installEntryCrashGuard, registerLongLivedEntry } from "../foundation/crash-guard.mjs";
import { processStartToken } from "../foundation/daemon-state.mjs";
import { isEntryPoint } from "../foundation/entry-guard.mjs";
import { watchShutdownControl } from "../foundation/shutdown-control.mjs";
import {
  STATUS_AWAITING,
  STATUS_BACKLOG,
  STATUS_BLOCKED,
  STATUS_CANCELED,
  STATUS_DONE,
  STATUS_IN_PROGRESS,
  STATUS_IN_REVIEW,
  STATUS_TODO,
  BOARD_ACTOR_ID,
  DIRECTOR_ACTOR_ID,
  EVENT_CONTINUE_MIN_MS,
  EVENT_DEBOUNCE_MAX_MS,
  EVENT_DEBOUNCE_MS,
  HUMAN_KIND,
  SSE_SUBSCRIBE_IDLE_MS,
  SUBSCRIBE_BACKOFF_MAX_MS,
  SUBSCRIBE_RETRY_MS,
  SUBSCRIBE_STATE_WRITE_MIN_MS,
  VERSION,
} from "../foundation/constants.mjs";
import { CLI_EXIT } from "../foundation/constants.mjs";
import { ACTIVITY_EVENT, COMMENT_KIND, PROJECT_STATUS } from "../foundation/board-vocabulary.mjs";
import { STATE_FILES, statePathsForDir } from "../foundation/loop-state.mjs";
import { localProjectIdentities } from "../foundation/project-dir.mjs";

import { beginBootHealth } from "./boot-health.mjs";
import { createSupervisorConfigManager } from "./config-reload.mjs";
import { isInterruptActivity, requestInterrupt } from "./interrupts.mjs";
import {
  belongsToLoop,
  enqueueSupplement,
  isSupplementRequestedActivity,
} from "./supplements.mjs";
import { parseArgs, resolveLoopConfig, selectMode, USAGE } from "./options.mjs";
import { createLogger, saveSubscribeState, streamCli, subscribeStatePath } from "./runtime.mjs";
import { runContinueOnce } from "./passes.mjs";

/** The reconnect ladder: 1 s, 2 s, 4 s … capped at 30 s. */
export function nextBackoff(current) {
  const next = current <= 0 ? 1000 : current * 2;
  return Math.min(next, SUBSCRIBE_BACKOFF_MAX_MS);
}

// ---------------------------------------------------------------------------
// Which events wake the loop
// ---------------------------------------------------------------------------

/**
 * Events that can make work newly actionable or complete. Everything else is
 * either noise for dispatch (comments, sessions, progress, attachments) or a
 * project-level change the UI reloads but the loop does not act on.
 */
export const DISPATCH_EVENTS = Object.freeze([
  ACTIVITY_EVENT.TASK_CREATED,
  ACTIVITY_EVENT.TASK_MOVED,
  ACTIVITY_EVENT.TASK_REOPENED,
  ACTIVITY_EVENT.TASK_DELIVERED,
  ACTIVITY_EVENT.TASK_RESUMED,
  ACTIVITY_EVENT.REPORT_WRITTEN,
  ACTIVITY_EVENT.REPORT_WAIVED,
  ACTIVITY_EVENT.RELATION_ADDED,
  ACTIVITY_EVENT.RELATION_REMOVED,
  ACTIVITY_EVENT.IMPORT_COMPLETED,
  // 0007 — a human's free-text work request is work to discover: the poll pass
  // reads pending intake and hands it to the decision lane.
  ACTIVITY_EVENT.INTAKE_REQUESTED,
  // 0018 — one-click LLM routing bootstrap requested from an empty rule table:
  // wake the supervisor so poll collects host agents/roles/models and synthesizes rules.
  ACTIVITY_EVENT.LLM_ROUTING_BOOTSTRAP_REQUESTED,
]);

/**
 * Events whose decision is **field-dependent**, handled before the two lists.
 *
 * `task_updated` is field-dependent (below). `comment_added` is the question
 * lane's wake: an agent `question` must reach the director even though the
 * worker authored it, and a human comment is always worth a re-scan. A plain
 * agent `note` stays suppressed.
 *
 * `test/contract/activity-consumers.test.mjs` asserts that every declared,
 * non-historical event is in exactly one of `DISPATCH_EVENTS`, `IGNORED_EVENTS`
 * or this set — a new board event cannot be forgotten here.
 */
export const CONDITIONAL_EVENTS = Object.freeze([
  ACTIVITY_EVENT.TASK_UPDATED,
  ACTIVITY_EVENT.COMMENT_ADDED,
  ACTIVITY_EVENT.PROJECT_UPDATED,
]);

/**
 * The declared events that deliberately do not wake a turn.
 *
 * `epic_auto_start` is board-authored (`Board`), which `isOwnWrite` already
 * suppresses; listing it as a dispatch was a contradiction, not a behaviour.
 */
export const IGNORED_EVENTS = Object.freeze([
  ACTIVITY_EVENT.PROJECT_CREATED,
  ACTIVITY_EVENT.TASK_CLAIMED,
  ACTIVITY_EVENT.TASK_HEARTBEAT,
  ACTIVITY_EVENT.TASK_ARCHIVED,
  ACTIVITY_EVENT.ACCEPTANCE_CHANGED,
  ACTIVITY_EVENT.ACCEPTANCE_PRUNED,
  ACTIVITY_EVENT.ACCEPTANCE_OVERRIDE,
  ACTIVITY_EVENT.EPIC_AUTO_START,
  ACTIVITY_EVENT.LABEL_GC,
  ACTIVITY_EVENT.SESSION_REGISTERED,
  ACTIVITY_EVENT.SESSION_CLOSED,
  ACTIVITY_EVENT.PROGRESS,
  ACTIVITY_EVENT.ATTACHMENT_ADDED,
  ACTIVITY_EVENT.ATTACHMENT_UPDATED,
  ACTIVITY_EVENT.ATTACHMENT_REMOVED,
  // The two terminal decisions are written by the decision lane/Board itself;
  // the request they settle is no longer pending, so there is nothing to wake.
  ACTIVITY_EVENT.INTAKE_CONSUMED,
  ACTIVITY_EVENT.INTAKE_FAILED,
  // 0017 / ADR 0055 — routing rules or model catalog updated; next dispatch reads
  // the fresh table without forcing an immediate continue turn.
  ACTIVITY_EVENT.LLM_ROUTING_UPDATED,
  // 0019 / BM-12 — mid-run supplements travel via the local `supplements/` mailbox
  // to the resident pool; neither event triggers a `continue` dispatch turn.
  ACTIVITY_EVENT.SUPPLEMENT_REQUESTED,
  ACTIVITY_EVENT.SUPPLEMENT_RECEIPT,
]);

/**
 * `task_updated` is field-dependent: a title edit is not a dispatch, a
 * reassignment or a workflow `meta` flag is.
 */
export const TASK_UPDATED_DISPATCH_FIELDS = Object.freeze([
  "assigneeId",
  "assigneeKind",
  "kind",
  "labels",
  "meta",
]);

const DISPATCH = new Set(DISPATCH_EVENTS);
const UPDATED_FIELDS = new Set(TASK_UPDATED_DISPATCH_FIELDS);

/**
 * Did this loop (or the board itself) write the activity?
 *
 * Suppression is by author **id**, not by kind: a human's event is never
 * suppressed; the board's own housekeeping, the workflow pass and every other
 * automated write carry the one identity `Board` (ADR 0018) and are our echo; an
 * event authored by one of `opts.agents` is ours too. `import_completed` is
 * authored under `md-import`, so it survives — an import is work to discover.
 * That is why the rule stays on ids rather than "any `system` write": a
 * historical importer's rows are `system` too, and suppressing them would hide
 * the import.
 *
 * @param {object} activity an `activityToWire` payload
 * @param {{agents: string[]}} context
 * @returns {boolean}
 */
/**
 * The ids the loop writes under: the board's one automation identity `Board`,
 * the decision lane's `Director`, and — for rows recorded before 2026-10-30 — the
 * retired `taskd` id. History is never rewritten, so a replay from a lost cursor
 * still sees it, and the loop's own deliveries must not wake it.
 *
 * `system` is absent on purpose: it is the kind of every automation write, not
 * an id any more, so it suppresses nothing (ADR 0018). The *kind* is deliberately
 * not consulted: `md-import` also wrote `system`, and an import is work to
 * discover. The `in_progress → todo` release is classified before this set, so a
 * Director release still wakes the worker.
 */
const BOARD_ACTOR_IDS = Object.freeze(new Set([BOARD_ACTOR_ID, DIRECTOR_ACTOR_ID, "taskd"]));

export function isOwnWrite(activity, context) {
  if (activity?.actor_kind === HUMAN_KIND) return false;
  const id = activity?.actor_id;
  if (typeof id !== "string" || id === "") return false;
  if (BOARD_ACTOR_IDS.has(id)) return true;
  return Array.isArray(context?.agents) && context.agents.includes(id);
}

/**
 * Does this frame's project belong to this host?
 *
 * The frame's `changes.project_id` is compared against the host's
 * `projects.json` entries — the same ownership rule the poll uses. A frame
 * without the field (an older board, an imported row) or a caller with no
 * predicate fails open, because a silent loop is worse than a rescan the poll
 * discards.
 *
 * @param {object} changes
 * @param {{isLocalProject?: ((project: string) => boolean}} context
 * @returns {boolean}
 */
function isForLocalProject(changes, context) {
  const project = typeof changes?.project_id === "string" ? changes.project_id.trim() : "";
  if (project === "" || typeof context?.isLocalProject !== "function") return true;
  return context.isLocalProject(project) !== false;
}

/**
 * `"dispatch"` asks for a continue turn; `"ignore"` does nothing.
 *
 * A name neither list knows is a newer board, not an error: it is ignored. A
 * throw here would kill the subscriber and reconnect-loop it against a board
 * that is working correctly.
 *
 * @param {object} activity
 * @param {{agents: string[], isLocalProject?: ((project: string) => boolean)}} context
 *   `isLocalProject` is optional on purpose: a caller that does not supply it
 *   (or a frame without a project) keeps the pre-filter behaviour.
 * @returns {"dispatch"|"ignore"}
 */
export function classify(activity, context) {
  const event = activity?.event;
  const changes = activity?.changes ?? {};
  // The question lane's wake. A worker's own `question` must reach the director
  // even though `isOwnWrite` would suppress it — the loop never writes a
  // worker's question, so this is a handoff, not an echo. A human comment is
  // always worth a re-scan; a plain agent `note` stays suppressed.
  if (event === ACTIVITY_EVENT.COMMENT_ADDED) {
    if (changes.kind === COMMENT_KIND.QUESTION) return "dispatch";
    if (String(activity?.actor_kind ?? "").toLowerCase() === HUMAN_KIND) return "dispatch";
    return "ignore";
  }
  // A card returned to the queue by the director's own release. Without this,
  // a note+release turn would only be picked up by the next continue clock.
  // A `to: "awaiting"` escalation is not a wake: the worker is parked and only
  // a human comment resumes the card (`task_resumed`).
  if (event === ACTIVITY_EVENT.TASK_MOVED && changes.from === STATUS_IN_PROGRESS && changes.to === STATUS_TODO) {
    return "dispatch";
  }
  // An intake request is a handoff, like a worker's question, not an echo: a
  // person in the composer and a worker's `taskctl intake create` both write it,
  // and the actor suppression must not hide the latter from the supervisor that
  // is supposed to answer it. The project filter is the whole decision — it is
  // the routing rule: the host that carries the project opens the decision
  // lane, and every other host leaves the request to it.
  if (event === ACTIVITY_EVENT.INTAKE_REQUESTED) {
    return isForLocalProject(changes, context) ? "dispatch" : "ignore";
  }
  // 0018 — a routing bootstrap request is a board-wide handoff to the supervisor,
  // whether triggered by a human in B28 or via `taskctl`, never an echo to suppress.
  if (event === ACTIVITY_EVENT.LLM_ROUTING_BOOTSTRAP_REQUESTED) {
    return "dispatch";
  }
  // TP-0852 — resuming a paused or archived project to `active` makes its queued
  // `todo` cards immediately claimable; wake only the host that carries the project.
  if (event === ACTIVITY_EVENT.PROJECT_UPDATED) {
    if (changes.to !== PROJECT_STATUS.ACTIVE || changes.from === PROJECT_STATUS.ACTIVE) {
      return "ignore";
    }
    const projectId =
      typeof changes.project_id === "string" && changes.project_id.trim() !== ""
        ? changes.project_id
        : changes.project;
    return isForLocalProject({ project_id: projectId }, context) ? "dispatch" : "ignore";
  }
  if (isOwnWrite(activity, context)) return "ignore";
  // A new card names its project on `changes`, so the same ownership rule
  // narrows its wake. A frame without the field fails open (see
  // `isForLocalProject`).
  if (event === ACTIVITY_EVENT.TASK_CREATED) {
    if (!isForLocalProject(changes, context)) return "ignore";
  }
  if (event === ACTIVITY_EVENT.TASK_UPDATED) {
    const fields = Array.isArray(activity?.changes?.fields) ? activity.changes.fields : [];
    return fields.some((field) => UPDATED_FIELDS.has(field)) ? "dispatch" : "ignore";
  }
  return DISPATCH.has(event) ? "dispatch" : "ignore";
}

/**
 * The reconnect cursor is the largest `id:` seen. It is a revision, and the
 * server replays rows strictly newer than it.
 *
 * @param {number|null} cursor
 * @param {{id: number|string|null}} frame
 * @returns {number|null}
 */
export function advanceCursor(cursor, frame) {
  const next = Number.parseInt(frame?.id ?? "", 10);
  if (!Number.isFinite(next)) return cursor;
  return cursor === null || next > cursor ? next : cursor;
}

/**
 * A coalescing scheduler, exported so its timing is testable without a socket.
 *
 * The timing mirrors `src/cli/watch-core.mjs#createWatchScheduler` in exactly
 * two expressions: the debounce cap
 * `min(debounceMs, firstPendingAt + maxWaitMs - now)` and the interval floor
 * `lastRunAt + minIntervalMs - now`. Fire times are identical, arm counts are
 * not: this one arms the debounce and re-arms at the floor in `pump()`, whereas
 * the watcher folds the floor into the same arm. The stop/retry semantics also
 * differ on purpose — this one drops pending work on `stop()` and retries a
 * skipped turn with `retryMs`. Do not merge the two state machines.
 *
 * @param {{
 *   run: (hooks: {onSkip: () => void}) => Promise<unknown>,
 *   now?: () => number,
 *   setTimer?: Function,
 *   clearTimer?: Function,
 *   debounceMs?: number,
 *   maxWaitMs?: number,
 *   minIntervalMs?: number,
 *   retryMs?: number,
 *   log?: (line: string) => void,
 * }} input
 */
export function createDispatchScheduler(input) {
  const {
    run,
    now = Date.now,
    setTimer = setTimeout,
    clearTimer = clearTimeout,
    debounceMs = EVENT_DEBOUNCE_MS,
    maxWaitMs = EVENT_DEBOUNCE_MAX_MS,
    minIntervalMs = EVENT_CONTINUE_MIN_MS,
    retryMs = SUBSCRIBE_RETRY_MS,
    log = () => {},
  } = input;

  let pending = false;
  let timer = null;
  // `null`, not 0: a manual clock legitimately starts at 0, and a 0 sentinel
  // would restart the max-wait window on every event.
  let firstPendingAt = null;
  let running = false;
  let lastRunAt = null;
  let stopped = false;

  const clear = () => {
    if (timer !== null) {
      clearTimer(timer);
      timer = null;
    }
  };
  const arm = (delay) => {
    clear();
    timer = setTimer(() => {
      timer = null;
      pump();
    }, Math.max(0, delay));
  };

  async function pump() {
    if (stopped || !pending || running) return;
    if (lastRunAt !== null) {
      const wait = lastRunAt + minIntervalMs - now();
      if (wait > 0) {
        arm(wait);
        return;
      }
    }
    pending = false;
    firstPendingAt = null;
    running = true;
    let skipped = false;
    try {
      await run({ onSkip: () => { skipped = true; } });
    } catch (err) {
      log(`subscribe: dispatch failed: ${err.message}`, { level: "error" });
    } finally {
      running = false;
      if (skipped) {
        pending = true;
        arm(retryMs);
      } else {
        lastRunAt = now();
        if (pending) arm(0);
      }
    }
  }

  return {
    /** A dispatch-relevant event arrived. */
    notify() {
      if (stopped) return;
      pending = true;
      const at = now();
      if (firstPendingAt === null) firstPendingAt = at;
      // Debounce, but never hold the first event longer than maxWaitMs.
      arm(Math.max(0, Math.min(debounceMs, firstPendingAt + maxWaitMs - at)));
    },
    stop() {
      stopped = true;
      clear();
    },
    get pending() {
      return pending;
    },
    get running() {
      return running;
    },
  };
}

/** An abortable sleep: SIGTERM must not wait out a 30 s backoff. */
function sleep(ms, signal) {
  return new Promise((resolve) => {
    if (signal.aborted) return resolve();
    const timer = setTimeout(done, ms);
    function done() {
      clearTimeout(timer);
      signal.removeEventListener("abort", done);
      resolve();
    }
    signal.addEventListener("abort", done, { once: true });
  });
}

/**
 * The CLI invocation for one follow attempt.
 *
 * `events follow` consumes the local event hub, which owns the shared unfiltered
 * board connection. `events tail` would open a second SSE stream on the board — the
 * duplication the hub exists to remove.
 *
 * @param {{idleMs: number, after?: number|null}} input
 * @returns {string[]}
 */
export function followArgs(input) {
  const after = input?.after;
  return [
    "events",
    "follow",
    "--idle",
    String(input.idleMs),
    ...(after === null || after === undefined ? [] : ["--after", String(after)]),
  ];
}

/**
 * Keep a subscriber alive until the signal aborts.
 *
 * @param {object} opts
 * @param {NodeJS.ProcessEnv} [env]
 * @param {object} [deps] injectable seams for tests
 * @returns {Promise<number>} exit code
 */
export async function runSubscribe(opts, env = process.env, deps = {}) {
  const baseEnv = deps.processEnv ?? opts?.rawEnv ?? env;
  const log = deps.log ?? createLogger(opts, baseEnv);
  const controller = deps.controller ?? new AbortController();
  const signal = controller.signal;
  const now = deps.now ?? Date.now;
  const sleepFor = deps.sleep ?? ((ms) => sleep(ms, signal));

  const loopConfig = deps.loopConfig ?? resolveLoopConfig(opts, baseEnv);
  let dispatchEnabled =
    deps.dispatchEnabled ?? (loopConfig.continueEnabled && loopConfig.eventContinueEnabled);
  if (!dispatchEnabled) {
    log("subscribe: event dispatch is disabled (--continue=no or --event-continue=no)");
  }

  // `task_created` names a project, and this host wakes only for the projects
  // its own `projects.json` registers. The map is re-read per event (it is
  // small) so a `taskctl project map set` applies without a restart; a map that
  // cannot be read turns the filter **off** and says so once, because failing
  // closed would silently stop the whole loop.
  const readLocalProjects = deps.localProjectIdentities ?? localProjectIdentities;
  let mapFailureLogged = false;
  const isLocalProject = (project) => {
    const map = readLocalProjects({ projectsJson: opts.projectsJson });
    if (!map.ok) {
      if (!mapFailureLogged) {
        mapFailureLogged = true;
        log(
          `subscribe: ${map.message ?? "the project map is unreadable"}; the local-project filter is off`,
          { level: "warn" },
        );
      }
      return true;
    }
    mapFailureLogged = false;
    return map.projects.has(project);
  };

  let configWatch = { stop: () => {}, sharedEnv: () => env };

  const scheduler = createDispatchScheduler({
    run:
      deps.runContinue ??
      ((hooks) =>
        (deps.runContinueOnce ?? runContinueOnce)(opts, configWatch.sharedEnv(), { ...hooks, requirePool: true })),
    now,
    setTimer: deps.setTimer,
    clearTimer: deps.clearTimer,
    debounceMs: opts.eventDebounceMs ?? EVENT_DEBOUNCE_MS,
    maxWaitMs: opts.eventDebounceMaxMs ?? EVENT_DEBOUNCE_MAX_MS,
    minIntervalMs: opts.eventContinueMinMs ?? EVENT_CONTINUE_MIN_MS,
    retryMs: deps.retryMs ?? SUBSCRIBE_RETRY_MS,
    log,
  });

  // The directory the subscriber's own state file lives in; the briefs are the
  // hub's business now, not this process's.
  const stateDir =
    deps.stateDir ??
    (typeof opts.state === "string" && opts.state !== "" ? dirname(opts.state) : null);
  const localLoopId = (() => {
    if (typeof deps.loopId === "string" && deps.loopId.trim() !== "") return deps.loopId.trim();
    if (stateDir === null || stateDir === undefined || stateDir === "") return null;
    try {
      const stored = readFileSync(join(stateDir, STATE_FILES.loopId), "utf8").trim();
      if (stored !== "") return stored;
    } catch {
      // Older state dir without loop.id falls back to its resolved path (matches board-session.mjs).
    }
    return resolve(stateDir);
  })();

  // What `--supervisor=status` reads. A quiet board produces no events, so the
  // useful liveness facts are "when did we last open a stream" and "are we
  // waiting to reconnect" — both forced flushes; traffic only updates the rest.
  const subscribePath =
    deps.subscribeStatePath ??
    (stateDir === null || stateDir === undefined || stateDir === ""
      ? null
      : subscribeStatePath(stateDir));
  const writeState = deps.writeSubscribeState ?? saveSubscribeState;
  const state = {
    version: 1,
    pid: process.pid,
    pidStart: processStartToken(process.pid),
    startedAt: new Date(now()).toISOString(),
    connectedAt: null,
    lastEventAt: null,
    lastEventId: null,
    reconnects: 0,
    lastError: null,
    lastErrorAt: null,
    nextAttemptAt: null,
    dispatchEnabled,
    updatedAt: null,
  };
  let lastWritten = null;
  let lastWriteAt = null;
  let stateWriteFailed = false;
  const flushState = (force = false) => {
    if (subscribePath === null) return;
    const at = now();
    if (!force && lastWriteAt !== null && at - lastWriteAt < SUBSCRIBE_STATE_WRITE_MIN_MS) return;
    state.updatedAt = new Date(at).toISOString();
    const serialized = `${JSON.stringify(state, null, 2)}\n`;
    if (serialized === lastWritten) return;
    try {
      writeState(subscribePath, { ...state });
      lastWritten = serialized;
      lastWriteAt = at;
    } catch (err) {
      // Observability is never allowed to break the stream; say it once.
      if (!stateWriteFailed) {
        stateWriteFailed = true;
        log(`subscribe: could not write state: ${err.message}`);
      }
    }
  };
  flushState(true);

  configWatch = createSupervisorConfigManager({
    opts,
    env,
    processEnv: deps.processEnv,
    log,
    intervalMs: deps.configWatchIntervalMs ?? opts?.configWatchIntervalMs,
    onKindReload: ({ loopConfig: reloadedLoop }) => {
      const nextDispatchEnabled =
        deps.dispatchEnabled !== undefined
          ? Boolean(deps.dispatchEnabled)
          : Boolean(reloadedLoop.continueEnabled && reloadedLoop.eventContinueEnabled);
      if (nextDispatchEnabled !== dispatchEnabled) {
        dispatchEnabled = nextDispatchEnabled;
        state.dispatchEnabled = dispatchEnabled;
        flushState(true);
        log(
          dispatchEnabled
            ? "subscribe: event dispatch enabled after config reload"
            : "subscribe: event dispatch disabled after config reload (--continue=no or --event-continue=no)",
        );
      }
    },
  });

  // One connection attempt = one `taskctl events follow` child. It talks to the
  // local event hub, which owns the shared unfiltered board SSE connection (and
  // its reconnect ladder) for every unfiltered consumer on this host. Board discovery, the
  // token and `.env` still belong to the CLI; the loop keeps only its own
  // reconnect ladder for the local stream and the dispatch decision.
  const streamEvents =
    deps.streamEvents ??
    ((input) =>
      streamCli(
        opts,
        opts.agents[0],
        followArgs(input),
        {
          signal: input.signal,
          onOpen: input.onOpen,
          onEvent: input.onEvent,
          log,
        },
      ));

  let cursor = deps.initialCursor ?? null;
  let backoff = 1000;
  let firstTickDone = false;

  try {
    while (!signal.aborted) {
      let result;
      try {
        result = await streamEvents({
          after: cursor,
          idleMs: opts.sseIdleMs ?? SSE_SUBSCRIBE_IDLE_MS,
          signal,
          onOpen: () => {
            backoff = 1000;
            state.connectedAt = new Date(now()).toISOString();
            state.nextAttemptAt = null;
            flushState(true);
            log("subscribe: connected");
            // The boot worked: the subscriber reached the hub. A later crash is
            // not a failed boot and is never delayed.
            if (!firstTickDone) {
              firstTickDone = true;
              deps.onFirstTick?.();
            }
          },
          onEvent: ({ id, data }) => {
            cursor = advanceCursor(cursor, { id });
            state.lastEventAt = new Date(now()).toISOString();
            state.lastEventId = cursor;
            flushState(false);
            // TP-0125 — a card that left its claim cycle has an orphaned turn in
            // the pool. The marker is written **unconditionally**: `classify` is
            // only consulted while dispatch is enabled, and `isOwnWrite` would
            // suppress the loop's own cancellation — both would leave a turn
            // running after its card stopped being claimed. It is written before
            // `scheduler.notify()` so the continue turn sees it; a write failure
            // is a debug line, never a broken event stream.
            if (stateDir !== null && stateDir !== undefined && stateDir !== "" && isInterruptActivity(data)) {
              const written = requestInterrupt(stateDir, {
                taskId: typeof data.task_id === "string" ? data.task_id : null,
                card: null,
                from: data.changes?.from ?? null,
                to: data.changes?.to ?? null,
                round: Number.isInteger(data.changes?.deliveryRound) ? data.changes.deliveryRound : null,
                reason: "claim-cycle exit",
                requestedBy: "subscribe",
                requestedAt:
                  typeof data.created_at === "string" && data.created_at !== ""
                    ? data.created_at
                    : new Date(now()).toISOString(),
              });
              if (!written.ok) {
                log(`subscribe: could not write an interrupt request: ${written.error}`, { level: "debug" });
              }
            }
            // BM-12 — a mid-run supplement targets one running session on one host.
            // Enqueue unconditionally (before `classify`/`isOwnWrite`, because Director
            // writes are in `BOARD_ACTOR_IDS`), filtered strictly by `loop_id` so a
            // second host never touches another host's run.
            if (
              stateDir !== null &&
              stateDir !== undefined &&
              stateDir !== "" &&
              isSupplementRequestedActivity(data) &&
              belongsToLoop(data.changes, { loopId: localLoopId, isLocalProject })
            ) {
              const enqueued = enqueueSupplement(stateDir, {
                supplementId: data.changes?.supplement_id ?? null,
                taskId: typeof data.task_id === "string" ? data.task_id : null,
                sessionId: data.changes?.session_id ?? null,
                dispatchGen: data.changes?.dispatch_gen ?? null,
                seq: data.changes?.seq ?? null,
                loopId: data.changes?.loop_id ?? null,
                projectId: data.changes?.project_id ?? null,
                requestedAt:
                  typeof data.created_at === "string" && data.created_at !== ""
                    ? data.created_at
                    : new Date(now()).toISOString(),
              });
              if (!enqueued.ok) {
                log(`subscribe: could not enqueue supplement mailbox entry: ${enqueued.error}`, { level: "debug" });
              }
            }
            if (
              dispatchEnabled &&
              classify(data, { agents: opts.agents, isLocalProject }) === "dispatch"
            ) {
              scheduler.notify();
            }
          },
        });
      } catch (err) {
        result = { reason: "error", error: err instanceof Error ? err : new Error(String(err)) };
      }

      if (signal.aborted || result.reason === "aborted") break;
      if (result.reason === "shutdown") {
        backoff = 1000;
        log("subscribe: the board is shutting down; reconnecting");
      } else if (result.reason === "idle") {
        log("subscribe: idle timeout; reconnecting");
      } else if (result.reason === "error") {
        log(`subscribe: ${result.error?.message ?? "connection failed"}`);
      }
      state.reconnects += 1;
      if (result.reason === "error") {
        state.lastError = result.error?.message ?? "connection failed";
        state.lastErrorAt = new Date(now()).toISOString();
      }
      state.nextAttemptAt = new Date(now() + backoff).toISOString();
      flushState(true);
      await sleepFor(backoff);
      backoff = nextBackoff(backoff);
    }
  } finally {
    configWatch.stop();
    state.nextAttemptAt = null;
    flushState(true);
    scheduler.stop();
  }
  return 0;
}

/** One subscriber process, owning SIGINT/SIGTERM and the Windows shutdown control channel. */
export async function runOnce(opts, env = process.env, deps = {}) {
  const controller = new AbortController();
  const stop = () => controller.abort();
  const stateDir =
    deps.stateDir ??
    (typeof opts.state === "string" && opts.state !== "" ? dirname(opts.state) : null);
  const localLoopId = (() => {
    if (typeof deps.loopId === "string" && deps.loopId.trim() !== "") return deps.loopId.trim();
    if (stateDir === null || stateDir === undefined || stateDir === "") return null;
    try {
      const stored = readFileSync(join(stateDir, STATE_FILES.loopId), "utf8").trim();
      if (stored !== "") return stored;
    } catch {
      // Older state dir without loop.id falls back to its resolved path (matches board-session.mjs).
    }
    return resolve(stateDir);
  })();
  const control =
    stateDir !== null && stateDir !== ""
      ? watchShutdownControl({
          dir: stateDir,
          name: "subscribe",
          pid: process.pid,
          ...(deps.shutdownPollMs === undefined ? {} : { pollMs: deps.shutdownPollMs }),
          onShutdown: stop,
        })
      : null;
  process.on("SIGINT", stop);
  process.on("SIGTERM", stop);
  try {
    return await runSubscribe(opts, env, { ...deps, controller });
  } finally {
    control?.stop();
    process.removeListener("SIGINT", stop);
    process.removeListener("SIGTERM", stop);
  }
}

/**
 * @param {string[]} argv
 * @param {NodeJS.ProcessEnv} [env]
 * @returns {Promise<number>}
 */
export async function main(argv, env = process.env, io = {}) {
  const writeOut = io.out ?? ((text) => process.stdout.write(text));
  const writeErr = io.err ?? ((text) => process.stderr.write(text));
  let opts;
  try {
    opts = parseArgs(argv, env);
  } catch (error) {
    writeErr(`subscribe: ${error.message}\n`);
    return CLI_EXIT.VALIDATION;  }
  if (opts.help) {
    writeOut(USAGE);
    return 0;
  }
  if (selectMode(opts) !== "subscribe") {
    writeErr("subscribe: pass --subscribe (a daemon mode, not an --once entry)\n");
    return CLI_EXIT.VALIDATION;  }
  // The long-lived entry keeps the boot ledger: a start that never reaches the
  // hub is delayed before the service manager restarts it. It also declares its
  // lifetime to the crash guard: the CLI dispatches this entry, and its one-shot
  // stream rule must not exit 0 on a closed reader.
  const processEnv = io.processEnv ?? env;
  const log = createLogger(opts, processEnv);
  const boot = beginBootHealth({
    path: statePathsForDir(dirname(String(opts.state))).health,
    log,
    version: VERSION,
  });
  const unregisterLongLived = registerLongLivedEntry();
  try {
    const code = await runOnce(opts, env, { log, onFirstTick: boot.noteFirstTick, processEnv });
    const { delayMs } = boot.settle(code);
    if (delayMs > 0) {
      // `settle` has already logged `crash_loop`; the sleep delays the restart.
      await new Promise((resolve) => setTimeout(resolve, delayMs));
    }
    return code;
  } catch (err) {
    // An escaped throw is a failed boot too; the dispatcher renders it after
    // the ladder's delay.
    const { delayMs } = boot.settle(1);
    if (delayMs > 0) await new Promise((resolve) => setTimeout(resolve, delayMs));
    throw err;
  } finally {
    unregisterLongLived();
  }
}

if (isEntryPoint(import.meta.url)) {
  installEntryCrashGuard("subscribe");
  main(process.argv.slice(2)).then((code) => process.exit(code));
}
