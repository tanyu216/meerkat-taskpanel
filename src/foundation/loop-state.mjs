/**
 * The loop's state-file vocabulary, resident-pool defaults and the one liveness
 * verdict.
 *
 * One source for names the orchestrator, the installer's status probe and the
 * loop's own tests read: a rename here changes every reader at once. The values
 * are file names, never paths — `statePathsForDir` joins them onto a directory.
 *
 * `poolVerdict` is the one decision every reader of `sessions.state.json` makes.
 * It takes facts (pid, phase, the three timestamps) and the clock's injected
 * seams, and decides; the caller owns the file I/O. `live` is `verdict !==
 * "gone"`: a stale heartbeat can make a pool unresponsive, never absent.
 *
 * Node builtins only; no I/O beyond the injected `isAlive` check.
 */

import { join } from "node:path";

import { pidAlive, pidMatches } from "./daemon-state.mjs";

/** The files a queue row and the pool's registry live in. */
export const QUEUE_FILES = Object.freeze({
  cards: "cards.queue.json",
  ledger: "subagents.state.json",
  sessions: "sessions.state.json",
  // Per-card worktree/branch records (`orchestrator/workspace.mjs`).
  workspaces: "workspaces.json",
});

/**
 * The loop's state directory: `<config root>/loop`.
 *
 * The config root is the machine-local root that already holds `.env.<kind>` and
 * `projects.json` (`resolveConfigDir`), so a checkout install keeps the loop's
 * queue, session records, locks and transcripts inside the project, and an
 * installed tree keeps them beside `logs/` and `scheduling/`. It is deliberately
 * not under the board's `.data`: the database and the loop have independent
 * backup, teardown and permission lifecycles.
 *
 * Pure path arithmetic — the caller passes the config root.
 *
 * @param {string} configRoot
 * @returns {string} absolute directory (not created)
 */
export function loopStateDir(configRoot) {
  return join(String(configRoot), "loop");
}

/** Every other file the loop keeps beside its state directory. */
export const STATE_FILES = Object.freeze({
  supervisor: "supervisor.state.json",
  // A stable loop identity, independent of the state directory path: moving or
  // renaming the checkout must not strand the board rows keyed by `meta.loop`.
  loopId: "loop.id",
  // The installer writes the pre-migration directories here; the pool's first
  // reconcile closes their `running` board rows and drops the marker.
  legacyLoopIds: "legacy-loop-ids.json",
  log: "supervisor.log",
  continueState: "continue.state.json",
  slaLedger: "sla-ledger.json",
  workflowLedger: "workflow-ledger.json",
  slaLastOk: "loop-patrol-last-ok.json",
  deferrals: "deferrals.json",
  // The loop's landing-hold ledger (`orchestrator/landing-holds.mjs`): one
  // entry per card whose acceptance merge keeps finding the target checkout
  // dirty, so the human's console and the doctor can name it.
  landingHolds: "landing-holds.json",
  // The stall watchdog's notification ledger (`orchestrator/stall-notify.mjs`):
  // the last (card, round, reason) already written on the card, so a tick that
  // sees the same stall stays silent. The marker itself is mirrored into the
  // card's `meta.stall` for the wire; this file keeps the retry bookkeeping out
  // of a metadata bag the user can edit.
  stallNotified: "stall-notified.json",
  subscribe: "subscribe.state.json",
  sessionLock: "session.lock",
  runLock: "run.lock",
  sessionRecord: "supervisor.session.json",
  // Ping-owned: the last wedge it acted on (`wedgedKillAt`). Kept out of
  // `sessions.state.json` because the pool's heartbeat rewrites that file.
  poolWedge: "pool-wedge.json",
  // The long-lived entries' boot ledger: the last start, the last crash, the
  // recent starts and the consecutive boot-failure streak (`orchestrator/
  // boot-health.mjs`). One record per state directory, because one supervisor
  // runs per machine.
  health: "supervisor.health.json",
  // The ping's board-liveness streak (`orchestrator/runtime.mjs`). The installed
  // ping is one-shot, so the consecutive `/health` failure count has to outlive
  // the process that measured it.
  boardHealth: "board-health.json",
  // TP-0826 · the patrol's host-disk low-watermark alert dedup/recovery state
  // (`orchestrator/host-disk-patrol.mjs`). Strictly read-only monitoring.
  diskAlert: "disk-alert.json",
  // TP-0125 · the cross-process turn-interrupt channel (`orchestrator/
  // interrupts.mjs`). A directory, not a file: one request per card target.
  interrupts: "interrupts",
  // TP-0576 · the 待交付 (pending delivery) store (`orchestrator/
  // deliveries.mjs`). A directory, like `interrupts/`: one record per queue
  // row, written before the row walks terminal, consumed by the
  // 补交付 (redelivery) drain.
  deliveries: "deliveries",
  // TP-0804 / BM-12 · the cross-process run-steering mailbox (`orchestrator/
  // supplements.mjs`). One file per pending/retryable supplement id.
  supplements: "supplements",
  // TP-0749 / ADR 0055 · Gate 4 bounded LRU semantic-routing decision cache.
  llmRoutesCache: "llm-routes.cache.json",
  // TP-0749 / ADR 0055 · per-platform CLI model discovery hash/snapshot cache.
  modelCatalogCache: "model-catalog.cache.json",
  // TP-0829 · per-card orphan-session recovery counters and bounded audit trail
  // (`orchestrator/orphan-recovery.mjs`), read by `session`, `doctor`, and `console`.
  orphanRecoveries: "orphan-recoveries.json",
  // TP-0862 · per-card bounded cross-session auto-recovery ledger for
  // `agent_no_delivery` (`orchestrator/no-delivery-recovery.mjs`).
  noDeliveryRecoveries: "no-delivery-recoveries.json",
  // TP-0828 · cross-process disk low-water hysteresis gate marker (written only on transitions).
  diskGate: "disk-gate.json",
});

/**
 * The host CPU gate's two numbers. The window absorbs a momentary spike (a
 * build, an editor) without adding the hysteresis band the design rejects: the
 * load that matters changes on the scale of a turn, not a second. The threshold
 * is the default; `MEERKAT_TASKPANEL_CPU_PAUSE_PCT` overrides it.
 */
export const CPU_SAMPLE_WINDOW_MS = 5_000;
export const DEFAULT_CPU_PAUSE_PCT = 90;

/**
 * Host data-volume free-space low-watermark alert threshold in GiB (TP-0826).
 * `0` disables the alert; `MEERKAT_TASKPANEL_DISK_WARN_FREE_GB` overrides it.
 * Strictly read-only alerting — never triggers host cleanup or dispatch gating.
 */
export const DEFAULT_DISK_WARN_FREE_GB = 5;

/**
 * The host disk low-water hysteresis gate defaults (TP-0828).
 *
 * When available space on the loop state filesystem falls below
 * `DEFAULT_DISK_PAUSE_FREE_GB`, `poll` and the resident pool pause new card
 * dispatch (`host.disk_paused = true`) and remain paused until free space
 * recovers to at least `DEFAULT_DISK_RESUME_FREE_GB`. Setting
 * `MEERKAT_TASKPANEL_DISK_PAUSE_FREE_GB=0` disables the watermark check.
 */
export const DEFAULT_DISK_PAUSE_FREE_GB = 2;
export const DEFAULT_DISK_RESUME_FREE_GB = 4;

/**
 * Retry backoff schedule for deferred in-memory card settlements
 * (`pendingSettlements`, TP-0828) on transient I/O or lock errors.
 */
export const SETTLEMENT_RETRY_BACKOFF_MS = Object.freeze([1_000, 2_000, 5_000, 10_000, 30_000]);

/**
 * Low-frequency disk recovery probe cadence while the ENOSPC circuit breaker
 * is open (TP-0828): throttles 1 s disk writes and error-log storms until
 * space recovers.
 */
export const ENOSPC_PROBE_BACKOFF_MS = Object.freeze([15_000, 30_000, 60_000]);

/**
 * BM-10 semantic turn watchdog defaults (TP-0583).
 *
 * A card turn keeps no default wall-clock bound (ADR 0039): productive long
 * runs are never cut for running long. Instead, the semantic watchdog bounds
 * *awake* silence: 2 h when no tool call is in flight (`DEFAULT_TURN_IDLE_MS`),
 * and an independent 4 h budget while at least one tool call is in flight
 * (`DEFAULT_TURN_TOOL_MS`). Host sleep/suspend gaps above
 * `WATCHDOG_SUSPEND_THRESHOLD_MS` are excluded from accumulated silence.
 */
export const DEFAULT_TURN_IDLE_MS = 2 * 60 * 60 * 1000;
export const DEFAULT_TURN_TOOL_MS = 4 * 60 * 60 * 1000;
export const WATCHDOG_TICK_MS = 5_000;
export const WATCHDOG_SUSPEND_THRESHOLD_MS = 30_000;

/**
 * Controlled orphan-session recovery bounds (TP-0829).
 *
 * A `processing` row whose worker child PID is still alive is never reaped by
 * age alone: BOTH the board `heartbeat_at` must be expired (> `HEARTBEAT_FRESH_MS`)
 * AND session output/event activity must be idle for at least
 * `DEFAULT_ORPHAN_IDLE_REAP_MS` (30 min; `0` disables). Each card is allowed at
 * most `DEFAULT_MAX_ORPHAN_RECOVERIES` (2) automatic recoveries before the loop
 * escalates it to `blocked` (`blocked_reason=decision`) for a human.
 */
export const DEFAULT_ORPHAN_IDLE_REAP_MS = 30 * 60 * 1000;
export const DEFAULT_MAX_ORPHAN_RECOVERIES = 2;
export const MAX_ORPHAN_RECOVERIES_CAP = 10;

/**
 * Contextual one-shot resume on `agent_no_delivery` (TP-0854).
 *
 * `1` (default) resumes the same live session once with the last assistant
 * message and pending-work context before parking; `0` parks immediately.
 */
export const DEFAULT_NO_DELIVERY_RESUME = 1;

/**
 * Bounded cross-session auto-recovery for `agent_no_delivery` (TP-0862).
 *
 * Constitution constants: keeps ADR 0050's `RETRYABLE_FAILURE_REASONS` narrow
 * while letting clean, exited `blocked/worker_no_delivery` cards auto-release
 * back to `todo` at most twice per delivery round with backoff before staying
 * parked for a human.
 */
export const DEFAULT_MAX_NO_DELIVERY_RECOVERIES = 2;
export const NO_DELIVERY_RECOVERY_BACKOFF_MS = Object.freeze([60_000, 180_000]);

/**
 * Real-time platform / role-skill / LLM-config watch and slow-path model
 * catalog sync bounds (TP-0837).
 *
 * Fast-path stat polling checks local LLM config files (`claude`, `codex`,
 * `pi`), CLI availability (`availableKinds`), and role skill directories every
 * `PLATFORM_WATCH_INTERVAL_MS` (1.5 s, never `fs.watch`, TS-29), coalescing
 * rapid edits through `PLATFORM_WATCH_DEBOUNCE_MS` (400 ms). Configless and
 * dynamic platforms (e.g. `antigravity`) fall back to `DEFAULT_MODEL_SYNC_MS`
 * (2 min, configurable via `MEERKAT_TASKPANEL_MODEL_SYNC_MS`).
 */
export const DEFAULT_MODEL_SYNC_MS = 2 * 60 * 1000;
export const PLATFORM_WATCH_INTERVAL_MS = 1_500;
export const PLATFORM_WATCH_DEBOUNCE_MS = 400;

/** The resident pool's defaults; every CLI flag overrides one. */
export const SESSION_DEFAULTS = Object.freeze({
  maxConcurrency: 8,
  projectConcurrency: 8,
  poolMax: 8,
  projectIdleMs: 30 * 60 * 1000,
  sessionMaxAgeMs: 24 * 60 * 60 * 1000,
  pollMs: 1000,
  cpuPausePct: DEFAULT_CPU_PAUSE_PCT,
  diskPauseFreeGb: DEFAULT_DISK_PAUSE_FREE_GB,
  diskResumeFreeGb: DEFAULT_DISK_RESUME_FREE_GB,
  turnIdleMs: DEFAULT_TURN_IDLE_MS,
  turnToolMs: DEFAULT_TURN_TOOL_MS,
  orphanIdleReapMs: DEFAULT_ORPHAN_IDLE_REAP_MS,
  maxOrphanRecoveries: DEFAULT_MAX_ORPHAN_RECOVERIES,
  noDeliveryResume: DEFAULT_NO_DELIVERY_RESUME,
  modelSyncMs: DEFAULT_MODEL_SYNC_MS,
});

/** The pool's exclusive lock, beside the queue files. */
export const SESSION_LOCK_FILE = STATE_FILES.sessionLock;

/**
 * The pool rewrites `sessions.state.json` on this cadence while a turn is in
 * flight, so another process can tell "busy" from "gone".
 */
export const POOL_HEARTBEAT_MS = 15_000;

/**
 * Six missed heartbeats: a live pid with an older heartbeat is *unresponsive*,
 * not gone. Four beats is too tight under load; the heartbeat only separates the
 * kinds of live, never liveness itself.
 */
export const POOL_STALE_MS = 6 * POOL_HEARTBEAT_MS;

/** How long the startup phase may last before it is wedged, not starting. */
export const POOL_START_BUDGET_MS = 5 * 60_000;

/**
 * The skill opener's own turn bound. It only loads a role skill, so ten minutes
 * is ample; the opener is optional and a timeout reopens the session instead of
 * spending the card's turn. A tick's in-flight window includes it.
 */
export const OPENER_TIMEOUT_MS = 10 * 60_000;

/** The most the background reattach pass may spend, even on a long turn. */
export const POOL_REATTACH_MAX_MS = 2 * 60_000;

/**
 * A card turn has no wall-clock bound: its child runs until it exits. This is
 * the age at which the doctor *names* a processing row as a long turn — a
 * display threshold, never a kill. It is the old turn default, so a turn past
 * an hour is the one a human should see.
 */
export const LONG_TURN_VISIBLE_MS = 60 * 60_000;

/**
 * The age at which a `processing` row whose process is gone is requeued by
 * `recoverStaleCards`. It used to be `2 × turn`; with no turn bound it is a
 * fixed two-hour fallback beside the 1 s dead-row scan.
 */
export const STALE_CLAIM_FALLBACK_MS = 2 * 60 * 60_000;

/**
 * How often the resident pool scans for dead rows. A `processing` row whose
 * worker process is gone returns to `pending` on this clock instead of waiting
 * for `recoverStaleCards`'s `2 × turn` fallback; a live process is never
 * touched. It is a dead-worker bound, not a turn bound: one second keeps the
 * recovery inside the card's stated promise and well below the pool heartbeat.
 */
export const DEAD_ROW_SCAN_MS = 1_000;

/**
 * How often the resident pool scans for leaked or untracked orphaned agent
 * child processes (TP-0799). Infrequent enough to keep OS inspection negligible
 * and frequent enough to bound any orphan accumulation to one minute.
 */
export const ORPHAN_SCAN_MS = 60_000;

/**
 * The grace an outside authority gives a wedged start before it acts. The
 * verdict calls a start `wedged` at its budget; the ping waits one more minute
 * so a process that is merely slow to finish starting is never killed. It is
 * the only kill grace in the loop: a live pool whose heartbeat stalls is
 * reported `unresponsive`, never stopped.
 */
export const POOL_KILL_GRACE_MS = 60_000;

/**
 * How long a shutdown waits for an in-flight pass before it exits anyway. The
 * daemon's SIGTERM handler and `runSession.stop()` share this bound: a service
 * manager gives a few seconds, not the turn timeout, and one stuck continue
 * must not delay a restart.
 */
export const STOP_DRAIN_MS = 10_000;

// ---------------------------------------------------------------------------
// The loop's queue / ledger / verdict vocabulary (one literal per meaning)
// ---------------------------------------------------------------------------
//
// The orchestrator may import only `src/foundation/**`, so the words its state files carry
// are declared here once. Two vocabularies may share a spelling without sharing a meaning:
// `QUEUE_STATUS.FAILED` (a queue row) is not `LEDGER_STATUS.FAILED` (a subagent row), and
// neither is the card status `failed`. Do not alias one to the other.

/** What kind of work a queue row hands off (`row.queue_kind`). */
export const QUEUE_KIND = Object.freeze({
  HANDOFF: "handoff",
  QUESTION: "question",
});

export const QUEUE_KINDS = Object.freeze(Object.values(QUEUE_KIND));

/**
 * The `role` field of a question-lane row. **Not** `QUEUE_KIND.QUESTION`: the row type and
 * the lane that handles it are two fields, and only the queue kind drives dedupe/dispatch.
 */
export const QUESTION_LANE_ROLE = "question";

/** A queue row's lifecycle (`cards.queue.json`). `interrupted` is terminal, on purpose. */
export const QUEUE_STATUS = Object.freeze({
  PENDING: "pending",
  PROCESSING: "processing",
  DISPATCHED: "dispatched",
  DONE: "done",
  FAILED: "failed",
  INTERRUPTED: "interrupted",
});

export const QUEUE_STATUSES = Object.freeze(Object.values(QUEUE_STATUS));

/**
 * Allowed `from -> to` status transitions on a `cards.queue.json` row (BM-08).
 *
 * Terminal rows (`done`, `failed`, `interrupted`) have no outgoing edge: once a
 * row settles, no racing cancel, complete, requeue, or stale dispatch can flip
 * it to another terminal state or resurrect it. `dispatched` is the retired
 * legacy state and transitions one-way to `done` only.
 */
export const QUEUE_ALLOWED_TRANSITIONS = Object.freeze({
  [QUEUE_STATUS.PENDING]: Object.freeze([
    QUEUE_STATUS.PENDING,
    QUEUE_STATUS.PROCESSING,
    QUEUE_STATUS.DONE,
    QUEUE_STATUS.FAILED,
    QUEUE_STATUS.INTERRUPTED,
  ]),
  [QUEUE_STATUS.PROCESSING]: Object.freeze([
    QUEUE_STATUS.PENDING,
    QUEUE_STATUS.PROCESSING,
    QUEUE_STATUS.DONE,
    QUEUE_STATUS.FAILED,
    QUEUE_STATUS.INTERRUPTED,
  ]),
  [QUEUE_STATUS.DISPATCHED]: Object.freeze([QUEUE_STATUS.DONE]),
  [QUEUE_STATUS.DONE]: Object.freeze([]),
  [QUEUE_STATUS.FAILED]: Object.freeze([]),
  [QUEUE_STATUS.INTERRUPTED]: Object.freeze([]),
});

/**
 * Whether moving a queue row `from -> to` is permitted by `QUEUE_ALLOWED_TRANSITIONS`.
 *
 * @param {unknown} from
 * @param {unknown} to
 * @returns {boolean}
 */
export function canTransitionQueueStatus(from, to) {
  const targets = QUEUE_ALLOWED_TRANSITIONS[String(from ?? "")];
  return Array.isArray(targets) && targets.includes(String(to ?? ""));
}

/** A subagent ledger row's lifecycle (`subagents.state.json`). */
export const LEDGER_STATUS = Object.freeze({
  SPAWNED: "spawned",
  RUNNING: "running",
  COMPLETED: "completed",
  FAILED: "failed",
  INTERRUPTED: "interrupted",
  STALE: "stale",
});

export const LEDGER_STATUSES = Object.freeze(Object.values(LEDGER_STATUS));

/**
 * The 待交付 record's outcome (`deliveries/<row id>.json`, TP-0576): the terminal
 * walk the record witnesses before the row takes it — `completed` re-walks the
 * row done, `failed` re-walks it failed and holds the card. **Not**
 * `QUEUE_STATUS.FAILED` (the row's own lifecycle) and not `LEDGER_STATUS.FAILED`
 * (the ledger row's): the record orders a walk, it is not the walk.
 */
export const DELIVERY_OUTCOME = Object.freeze({
  COMPLETED: "completed",
  FAILED: "failed",
});

export const DELIVERY_OUTCOMES = Object.freeze(Object.values(DELIVERY_OUTCOME));

/**
 * Statuses a legacy ledger row may carry while it still claims a concurrency slot.
 *
 * The two ordinary members derive from `LEDGER_STATUS`. `reattaching` has no writer in
 * this tree: it is a live status an older pool could leave in `subagents.state.json`, kept
 * readable (so such a row still holds its slot) without becoming a `LEDGER_STATUS` member
 * a new writer could produce.
 */
export const LIVE_STATUSES = Object.freeze([
  LEDGER_STATUS.SPAWNED,
  LEDGER_STATUS.RUNNING,
  "reattaching",
]);

/**
 * Who started the resident pool, as `sessions.state.json` records it — an observational
 * marker only. Not the `blocked_reason` `external`.
 */
export const CONTROL_MODE = Object.freeze({
  INTERNAL: "internal",
  EXTERNAL: "external",
});

export const CONTROL_MODES = Object.freeze(Object.values(CONTROL_MODE));

/** The five pool-liveness states, in one closed list. */
export const POOL_VERDICT = Object.freeze({
  RUNNING: "running",
  STARTING: "starting",
  UNRESPONSIVE: "unresponsive",
  WEDGED: "wedged",
  GONE: "gone",
});

export const POOL_VERDICTS = Object.freeze(Object.values(POOL_VERDICT));

/**
 * The supervisor's reported verdict (`--supervisor=status`). It overlays the pool's own
 * verdict with the continue lock and the other units; `partial` means only the event
 * subscriber is live. Not the acceptance status `partial`.
 */
export const SUPERVISOR_VERDICT = Object.freeze({
  RUNNING: "running",
  BUSY: "busy",
  STARTING: "starting",
  UNRESPONSIVE: "unresponsive",
  WEDGED: "wedged",
  CONFIGURED_IDLE: "configured-idle",
  PARTIAL: "partial",
  ABSENT: "absent",
});

export const SUPERVISOR_VERDICTS = Object.freeze(Object.values(SUPERVISOR_VERDICT));

/**
 * Why the loop refused to dispatch a card — the one closed vocabulary for every
 * poll / admission / session-gating rejection (TP-0601).
 *
 * The code is named **at the branch that decides** the rejection; nothing
 * reverse-parses prose to recover one. The deferral ledger's `code`, the
 * claim-identity plan, the authorize verdict and the dispatch refusals all name
 * a member; `ADMISSION_FAILED` is the deny-by-default fallback (an unmapped
 * refusal is this member, never a new string). A held card carries the code on
 * `meta.loop_hold_code`, which is also what the wire projects.
 *
 * The spellings are SCREAMING_SNAKE and frozen by history: in-flight ledgers on
 * user machines carry them, and `deferralHoldBound` keys the tighter dispatch
 * bound on `DISPATCH_FAILED` — a rename would flip held-streak bounds on state
 * the previous build wrote. They are a *different family* from the turn-failure
 * `failure_reason` (an orchestrator enum over settled turns, snake_case): same
 * organizational face — one frozen vocabulary, codes at branches, deny by
 * default — not the same words.
 */
export const DISPATCH_REJECT_REASON = Object.freeze({
  // ---- admission (project admission, pre-claim) ------------------------------------
  /** The card names no project. */
  ADMISSION_NO_PROJECT: "ADMISSION_NO_PROJECT",
  /** The project is at its per-project concurrency cap (backpressure, unaccounted). */
  ADMISSION_CONCURRENCY_CAP: "ADMISSION_CONCURRENCY_CAP",
  /** The card brief watch could not be registered. */
  ADMISSION_BRIEF_WATCH_FAILED: "ADMISSION_BRIEF_WATCH_FAILED",
  /** The card was written once and is already terminal — claiming it wins nothing. */
  ADMISSION_CARD_TERMINAL: "ADMISSION_CARD_TERMINAL",
  /** The project map refused the card's project (any `PROJECT_DIR_*` cause; the prose keeps which). */
  ADMISSION_PROJECT_DIR: "ADMISSION_PROJECT_DIR",
  /** The card's lane workspace is not usable (any `WORKSPACE_*` cause; the prose keeps which). */
  ADMISSION_WORKSPACE: "ADMISSION_WORKSPACE",
  /** An unmapped admission refusal — deny by default, never a new string. */
  ADMISSION_FAILED: "ADMISSION_FAILED",
  // ---- dispatch (post-claim) --------------------------------------------------------
  /** The dispatch could not start a worker; the claim goes back. Parked at the tighter bound. */
  DISPATCH_FAILED: "DISPATCH_FAILED",
  /** The audited Worker-fallback reassignment was refused. */
  REASSIGN_FAILED: "REASSIGN_FAILED",
  /** A claimed card could not be moved back to `todo` after a failed dispatch. */
  CLAIM_RELEASE_FAILED: "CLAIM_RELEASE_FAILED",
  // ---- session recovery (the pool cannot restore the dispatch's session) -------------
  /** The card's worker session could not be restored; the recovery bound parked it. */
  WORKER_SESSION_UNRESTORABLE: "WORKER_SESSION_UNRESTORABLE",
  /** The card's reviewer session could not be restored; the recovery bound parked it. */
  REVIEW_SESSION_UNRESTORABLE: "REVIEW_SESSION_UNRESTORABLE",
  /** A dead row whose attempt bound ran out before a live owner appeared. */
  STALE_CLAIM_EXHAUSTED: "STALE_CLAIM_EXHAUSTED",
  /** An orphaned zombie session exceeded its per-card automatic recovery cap and escalated to blocked(decision). */
  ORPHAN_RECOVERY_EXHAUSTED: "ORPHAN_RECOVERY_EXHAUSTED",
  /** A worker/reviewer turn ended without delivering or asking (after optional contextual resume) and awaits human action. */
  WORKER_NO_DELIVERY: "WORKER_NO_DELIVERY",
  // ---- session gating (claim identity / role routing, pre-claim) ---------------------
  /** Nobody can claim it: no scan/default identity, or a patrol alert age that cannot be read. */
  CLAIM_IDENTITY_MISSING: "CLAIM_IDENTITY_MISSING",
  /** An unassigned review card has no reviewer to run it. */
  REVIEW_UNASSIGNED: "REVIEW_UNASSIGNED",
  /** A person owns the card; the loop never claims or re-routes it. */
  ASSIGNEE_HUMAN: "ASSIGNEE_HUMAN",
  /** The assignee names the other lane's role — a misroute for the director, never a swap. */
  ASSIGNEE_WRONG_LANE: "ASSIGNEE_WRONG_LANE",
  /** Inside the 10 min–6 h window only the live holder may re-claim (`stale_same`). */
  HOLDER_ONLY_WINDOW: "HOLDER_ONLY_WINDOW",
  /** The review card's assignee is no installed reviewer-lane role. */
  REVIEWER_ROLE_MISSING: "REVIEWER_ROLE_MISSING",
  /** The role that could run the card is not installed (the assignee's, or the Worker fallback's). */
  ROLE_NOT_INSTALLED: "ROLE_NOT_INSTALLED",
  /** The role is installed on no available kind — no platform carries it (`actorKind === null`). */
  ROLE_NO_PLATFORM: "ROLE_NO_PLATFORM",
  /** The dispatch would run as a role the card's assignee does not name (ADR 0015). */
  ASSIGNMENT_MISMATCH: "ASSIGNMENT_MISMATCH",
});

export const DISPATCH_REJECT_REASONS = Object.freeze(Object.values(DISPATCH_REJECT_REASON));

/**
 * When the outside authority may act on a pool stuck in the starting phase —
 * the only kill deadline in the loop.
 *
 * @returns {number}
 */
export function startKillDeadlineMs() {
  return POOL_START_BUDGET_MS + POOL_KILL_GRACE_MS;
}

/**
 * @param {unknown} value
 * @returns {number|null}
 */
function integerOrNull(value) {
  const number = Number(value);
  return Number.isInteger(number) && number > 0 ? number : null;
}

/**
 * @param {unknown} value
 * @param {number} nowMs
 * @returns {number|null}
 */
function ageMs(value, nowMs) {
  if (value === null || value === undefined || value === "") return null;
  const at = typeof value === "number" ? value : Date.parse(String(value));
  if (!Number.isFinite(at)) return null;
  return Math.max(0, nowMs - at);
}

/**
 * The pool's one liveness verdict.
 *
 * Five states, and one relation: `live === (verdict !== "gone")`. The heartbeat
 * only decides between `running` and `unresponsive`; a live pid with a stale
 * heartbeat is still a live pool, so a second tick must not start beside it.
 *
 * There is no tick phase: a card turn runs until its child exits, so a turn in
 * flight is not a liveness fact. The verdict is process level — pid, starting
 * phase, heartbeat.
 *
 * Order matters: pid liveness, then the startup phase, then the heartbeat. A
 * `starting` phase inside its budget outranks everything except a dead pid.
 *
 * @param {{
 *   poolPid?: unknown,
 *   poolPidStart?: unknown,
 *   phase?: unknown,
 *   startStartedAt?: unknown,
 *   heartbeatAt?: unknown,
 *   now?: () => number,
 *   isAlive?: (pid: number) => boolean,
 * }} [input]
 * @returns {{
 *   verdict: "running"|"starting"|"unresponsive"|"wedged"|"gone",
 *   live: boolean,
 *   reason: string|null,
 *   phase: string|null,
 *   startAgeMs: number|null,
 *   heartbeatAgeMs: number|null,
 * }}
 */
export function poolVerdict(input = {}) {
  const now = input.now ?? Date.now;
  const isAlive = input.isAlive ?? pidAlive;
  const nowMs = typeof now === "function" ? now() : Number(now);
  const poolPid = integerOrNull(input.poolPid);
  const phase = typeof input.phase === "string" ? input.phase : null;
  const startAge = ageMs(input.startStartedAt, nowMs);
  const heartbeatAge = ageMs(input.heartbeatAt, nowMs);
  const base = {
    phase,
    startAgeMs: startAge,
    heartbeatAgeMs: heartbeatAge,
  };

  // Liveness is the pid and its start token. The heartbeat is deliberately not
  // part of this test.
  if (poolPid === null) {
    return { ...base, verdict: POOL_VERDICT.GONE, live: false, reason: "no pool pid" };
  }
  if (!pidMatches(poolPid, input.poolPidStart ?? null, { isAlive })) {
    return { ...base, verdict: POOL_VERDICT.GONE, live: false, reason: `pool pid ${poolPid} is gone` };
  }

  if (phase === POOL_VERDICT.STARTING) {
    if (startAge === null || startAge <= POOL_START_BUDGET_MS) {
      return { ...base, verdict: POOL_VERDICT.STARTING, live: true, reason: null };
    }
    return {
      ...base,
      verdict: POOL_VERDICT.WEDGED,
      live: true,
      reason: `starting for ${Math.round(startAge / 1000)}s`,
    };
  }

  if (heartbeatAge === null || heartbeatAge > POOL_STALE_MS) {
    return {
      ...base,
      verdict: POOL_VERDICT.UNRESPONSIVE,
      live: true,
      reason:
        heartbeatAge === null
          ? "no heartbeat"
          : `heartbeat ${Math.round(heartbeatAge / 1000)}s old`,
    };
  }
  return { ...base, verdict: POOL_VERDICT.RUNNING, live: true, reason: null };
}

/** A timestamp as canonical ISO, or `null` when it is not a time. */
function isoOf(value) {
  if (value === null || value === undefined || value === "") return null;
  const at = typeof value === "number" ? value : Date.parse(String(value));
  return Number.isFinite(at) ? new Date(at).toISOString() : null;
}

/**
 * The ping's one kill decision — the only authority allowed to stop a pool.
 *
 * The only kill authority is a pool stuck in the starting phase past
 * `POOL_START_BUDGET_MS`: a process that never finished claiming to work. A
 * running pool is never killed, however stale its heartbeat — a stale heartbeat
 * makes the verdict `unresponsive` and is shown, not acted on (a card turn has
 * no wall-clock bound, and the pool's own heartbeat is not a work clock).
 * `lastTickOkAt` and `heartbeatAt` are deliberately not inputs.
 *
 * The ping acts only after one more `POOL_KILL_GRACE_MS`, so a process merely
 * slow to finish starting is never killed. The marker makes the decision act at
 * most once per wedge. A wedge's identity is the pool (`poolPid` + start token)
 * and the start timestamp; a restarted pool or a new start is a new wedge, so a
 * stale marker never applies. The first due ping returns `sigterm`; a later
 * ping for the same live wedge returns `sigkill`, and after that the wedge is
 * closed.
 *
 * @param {{
 *   poolPid?: unknown,
 *   poolPidStart?: unknown,
 *   phase?: unknown,
 *   startStartedAt?: unknown,
 *   marker?: object|null,
 *   now?: () => number,
 *   isAlive?: (pid: number) => boolean,
 * }} [input]
 * @returns {{
 *   action: "none"|"sigterm"|"sigkill",
 *   reason: string,
 *   poolPid: number|null,
 *   phase: "starting"|null,
 *   startedAt: string|null,
 *   ageMs: number|null,
 *   deadlineMs: number|null,
 *   marker: object|null,
 * }}
 */
export function wedgeKillAction(input = {}) {
  const now = input.now ?? Date.now;
  const isAlive = input.isAlive ?? pidAlive;
  const nowMs = typeof now === "function" ? now() : Number(now);
  const poolPid = integerOrNull(input.poolPid);
  const poolPidStart = input.poolPidStart ?? null;
  const marker = input.marker !== null && typeof input.marker === "object" ? input.marker : null;
  const none = (reason, extra = {}) => ({
    action: "none",
    reason,
    poolPid: poolPid ?? null,
    phase: null,
    startedAt: null,
    ageMs: null,
    deadlineMs: null,
    marker: null,
    ...extra,
  });

  if (poolPid === null || !pidMatches(poolPid, poolPidStart, { isAlive })) {
    return none("the pool is gone");
  }

  // Only a stuck start is a kill. A running pool is alive and its heartbeat
  // stalling is a display fact (`unresponsive`), never a signal to stop it.
  if (input.phase !== POOL_VERDICT.STARTING) {
    return none("the pool is not starting");
  }

  const wedge = POOL_VERDICT.STARTING;
  const startedAt = isoOf(input.startStartedAt);
  const age = ageMs(input.startStartedAt, nowMs);
  if (age === null || startedAt === null) {
    return none("no start time; the deadline cannot be proven");
  }
  const deadlineMs = POOL_START_BUDGET_MS + POOL_KILL_GRACE_MS;
  if (age <= POOL_START_BUDGET_MS) {
    return none("inside the start budget", { phase: wedge, startedAt, ageMs: age, deadlineMs });
  }
  if (age <= deadlineMs) {
    return none("inside the 60 s grace", { phase: wedge, startedAt, ageMs: age, deadlineMs });
  }

  const identity = { poolPid, poolPidStart, phase: wedge, startedAt };
  const sameWedge =
    marker !== null &&
    Number(marker.poolPid) === poolPid &&
    String(marker.poolPidStart ?? "") === String(poolPidStart ?? "") &&
    marker.phase === wedge &&
    marker.startedAt === startedAt;
  if (sameWedge) {
    if (typeof marker.wedgedSigkillAt === "string" && marker.wedgedSigkillAt !== "") {
      return none("already killed", { phase: wedge, startedAt, ageMs: age, deadlineMs });
    }
    const killedAt = Date.parse(String(marker.wedgedKillAt ?? ""));
    if (Number.isFinite(killedAt) && nowMs <= killedAt) {
      return none("waiting for the next ping", { phase: wedge, startedAt, ageMs: age, deadlineMs });
    }
    return {
      action: "sigkill",
      reason: `still alive ${Math.round(age / 1000)}s into the ${wedge} wedge`,
      poolPid,
      phase: wedge,
      startedAt,
      ageMs: age,
      deadlineMs,
      marker: {
        ...identity,
        wedgedKillAt: marker.wedgedKillAt,
        wedgedSigkillAt: new Date(nowMs).toISOString(),
      },
    };
  }

  return {
    action: "sigterm",
    reason: `${wedge} wedge for ${Math.round(age / 1000)}s`,
    poolPid,
    phase: wedge,
    startedAt,
    ageMs: age,
    deadlineMs,
    marker: { ...identity, wedgedKillAt: new Date(nowMs).toISOString() },
  };
}

/**
 * The state siblings that live beside `continue.state.json`.
 *
 * @param {string} stateDir
 * @returns {{continueState: string, slaLedger: string, workflowLedger: string, slaLastOk: string, deferrals: string, landingHolds: string, stallNotified: string, poolWedge: string, health: string, interrupts: string}}
 */
export function statePathsForDir(stateDir) {
  const dir = String(stateDir);
  return {
    continueState: join(dir, STATE_FILES.continueState),
    slaLedger: join(dir, STATE_FILES.slaLedger),
    workflowLedger: join(dir, STATE_FILES.workflowLedger),
    slaLastOk: join(dir, STATE_FILES.slaLastOk),
    deferrals: join(dir, STATE_FILES.deferrals),
    landingHolds: join(dir, STATE_FILES.landingHolds),
    stallNotified: join(dir, STATE_FILES.stallNotified),
    poolWedge: join(dir, STATE_FILES.poolWedge),
    health: join(dir, STATE_FILES.health),
    boardHealth: join(dir, STATE_FILES.boardHealth),
    diskAlert: join(dir, STATE_FILES.diskAlert),
    diskGate: join(dir, STATE_FILES.diskGate),
    interrupts: join(dir, STATE_FILES.interrupts),
    sessions: join(dir, QUEUE_FILES.sessions),
    orphanRecoveries: join(dir, STATE_FILES.orphanRecoveries),
    noDeliveryRecoveries: join(dir, STATE_FILES.noDeliveryRecoveries),
  };
}
