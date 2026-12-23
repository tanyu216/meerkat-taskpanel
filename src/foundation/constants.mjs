/**
 * Shared constants for Meerkat TaskPanel.
 *
 * These are the single source of truth for names used across the CLI, the skill,
 * the plugin manifests and the HTTP surface. `SKILL_NAME` is kept in sync with
 * `skills/meerkat-cli/SKILL.md` by hand. `VERSION` is a **checked carrier**,
 * not an independent number: `scripts/verify/version.mjs` and `npm run release:bump`
 * read it as the fourth member of the board's version group, so write it on one line,
 * double-quoted, at column 0 — `export const VERSION = "x.y.z";` — the form both tools
 * locate.
 *
 * `src/core/**` imports its tunables from here (never from `process.env` in
 * `domain/`, which must stay free of Node I/O) so a single edit moves the
 * runtime defaults. Path handling lives in `src/core/storage/paths.mjs`.
 */

import { ACTIVITY_EVENT } from "./board-vocabulary.mjs";

export const CLI_NAME = "taskctl";
export const SKILL_NAME = "meerkat-cli";
export const VERSION = "0.5.5";

/**
 * The board's **contract schema generation** — which generation of the API/wire
 * contract this provider speaks, independent of the release `VERSION` above.
 *
 * This is the single source of truth for the number a *client* binds to: the
 * contract snapshot freezes it as the committed snapshot's own `schema_version`
 * (`scripts/verify/contract.mjs` reads it, it is not a second copy), and
 * `taskctl --version --json` publishes it, so a consumer can read the provider's
 * declared number **at runtime** instead of hard-coding one that silently drifts.
 * Bump it when the contract breaks a client — a layout change, or a wire field
 * renamed rather than added — see `docs/maintenance/contract.md`.
 */
export const CONTRACT_SCHEMA_VERSION = 5;

// ---------------------------------------------------------------------------
// Data directory & files (ARCHITECTURE §7.1, plan §2 F8)
// ---------------------------------------------------------------------------

/** Env override for the data directory. */
export const DATA_DIR_ENV = "TASKD_DATA_DIR";
/** Env override for the database file (absolute path wins over `DATA_DIR_ENV`). */
export const DB_PATH_ENV = "TASKD_DB";
/** Env override for the HTTP port (D10: default 9527). */
export const PORT_ENV = "TASKD_PORT";
/** Env override for the listen host. */
export const HOST_ENV = "TASKD_HOST";
/**
 * Env override for the runtime pointer *file* (M2).
 *
 * The pointer is normally per-user (§7.1). The override exists so the test suite
 * can run a board in a temp directory without touching the developer's own
 * pointer — see `test/cli/helpers/cli-harness.mjs`.
 */
export const RUNTIME_POINTER_ENV = "TASKD_RUNTIME_POINTER";

/** Env override for the access token (M2, §7.1: `--token` > this > token file). */
export const TOKEN_ENV = "TASKD_TOKEN";

/**
 * A token kept in a file, as an alternative to `TASKD_TOKEN`.
 *
 * `TASKD_TOKEN` outranks it: a shell can export the token for one command
 * without rewriting the config file. The file is read only when it is the
 * winning source.
 */
export const TOKEN_FILE_ENV = "TASKD_TOKEN_FILE";

/**
 * The preferred board address. Unlike `--url` it is not a pin: it is probed,
 * and a dead *loopback* address may still fall through to the machine's
 * running board or a lazy start. A dead non-loopback address is an error.
 */
export const URL_ENV = "TASKD_URL";

/** Set to `1` to stop the CLI from spawning `taskd` (M2, §F-A1). */
export const NO_AUTOSTART_ENV = "TASKD_NO_AUTOSTART";

/**
 * The one client/server config file, at the program install root.
 *
 * `MEERKAT_TASKPANEL_ENV_FILE` overrides the path (tests, containers, a
 * read-only package root). It is *not* a secret and is inherited by a spawned
 * `taskd`.
 */
export const ENV_FILE_ENV = "MEERKAT_TASKPANEL_ENV_FILE";
/** Default config file name at the program root. */
export const ENV_FILE_FILENAME = ".env";
/** The URL a fresh install seeds into `.env`; a default value, not a code fallback. */
export const DEFAULT_BOARD_URL = "http://localhost:9527";

// ---------------------------------------------------------------------------
// SLA configuration (`docs/sla.md` §2)
// ---------------------------------------------------------------------------

/**
 * The SLA measurement period, seconds — the deployment default (`P`). The
 * loop's `--patrol-interval` overrides it per pass; it schedules nothing.
 */
export const DEFAULT_PATROL_SECONDS = 300;

/**
 * Every `TASKD_SLA_*` key, grouped the way the contract's table is: one
 * `limit`/`further` pair per limited row, plus the mechanism's own parameters.
 *
 * Declared here, **before** `CLIENT_CONFIG_KEYS`, because that allowlist is
 * built from `SLA_ENV_KEY_LIST` and an ESM constant cannot be read before its
 * declaration. `src/foundation/sla-config.mjs` owns parsing and defaults.
 */
export const SLA_ENV_KEYS = Object.freeze({
  periodSeconds: "TASKD_SLA_PERIOD_SECONDS",
  leaderLookbackDays: "TASKD_SLA_LEADER_LOOKBACK_DAYS",
  peerPeriodMin: "TASKD_SLA_PEER_PERIOD_MIN",
  peerLivenessK: "TASKD_SLA_PEER_LIVENESS_K",
  rows: Object.freeze({
    blocked_clarification: Object.freeze({
      limitMin: "TASKD_SLA_BLOCKED_CLARIFICATION_LIMIT_MIN",
      furtherMin: "TASKD_SLA_BLOCKED_CLARIFICATION_FURTHER_MIN",
    }),
    confirmation_gate: Object.freeze({
      limitMin: "TASKD_SLA_CONFIRMATION_GATE_LIMIT_MIN",
      furtherMin: "TASKD_SLA_CONFIRMATION_GATE_FURTHER_MIN",
    }),
    defect_card_creation: Object.freeze({
      limitMin: "TASKD_SLA_DEFECT_CARD_CREATION_LIMIT_MIN",
      furtherMin: "TASKD_SLA_DEFECT_CARD_CREATION_FURTHER_MIN",
    }),
    acceptance_card_creation: Object.freeze({
      limitMin: "TASKD_SLA_ACCEPTANCE_CARD_CREATION_LIMIT_MIN",
      furtherMin: "TASKD_SLA_ACCEPTANCE_CARD_CREATION_FURTHER_MIN",
    }),
    heartbeat_stale: Object.freeze({
      limitMin: "TASKD_SLA_HEARTBEAT_STALE_LIMIT_MIN",
      furtherMin: "TASKD_SLA_HEARTBEAT_STALE_FURTHER_MIN",
    }),
    question_stale: Object.freeze({
      limitMin: "TASKD_SLA_QUESTION_STALE_LIMIT_MIN",
      furtherMin: "TASKD_SLA_QUESTION_STALE_FURTHER_MIN",
    }),
    leader_stalled: Object.freeze({
      limitMin: "TASKD_SLA_LEADER_STALLED_LIMIT_MIN",
      furtherMin: "TASKD_SLA_LEADER_STALLED_FURTHER_MIN",
    }),
  }),
});

/** The rows that carry a configurable threshold pair. */
export const SLA_ROW_KEYS = Object.freeze(Object.keys(SLA_ENV_KEYS.rows));

/** Every SLA key, flat — what the `.env` allowlist and the template use. */
export const SLA_ENV_KEY_LIST = Object.freeze([
  SLA_ENV_KEYS.periodSeconds,
  SLA_ENV_KEYS.leaderLookbackDays,
  SLA_ENV_KEYS.peerPeriodMin,
  SLA_ENV_KEYS.peerLivenessK,
  ...SLA_ROW_KEYS.flatMap((row) => [
    SLA_ENV_KEYS.rows[row].limitMin,
    SLA_ENV_KEYS.rows[row].furtherMin,
  ]),
]);

/**
 * Logging controls (`src/foundation/log.mjs`).
 *
 * The level is a server *and* loop input, so it lives in the shared `.env`
 * allowlist; the two rotation numbers belong to the file sink the daemon owns
 * (`<dataDir>/logs/taskd.log`). A value that is not a level, or not a positive
 * integer, is a `CONFIG_FILE_INVALID` refusal rather than a silent fallback.
 */
export const LOG_LEVEL_ENV = "TASKD_LOG_LEVEL";
/** Largest `taskd.log` before it is rotated. */
export const LOG_MAX_BYTES_ENV = "TASKD_LOG_MAX_BYTES";
/** How many rotated files are kept (`taskd.log.1` … `.N`). */
export const LOG_KEEP_ENV = "TASKD_LOG_KEEP";
export const LOG_LEVEL_DEFAULT = "info";
export const LOG_MAX_BYTES_DEFAULT = 10 * 1024 * 1024;
export const LOG_KEEP_DEFAULT = 5;

// ---------------------------------------------------------------------------
// Configuration key names
// ---------------------------------------------------------------------------
//
// One spelling per key. Several keys land in more than one inventory array
// below (`TASKCTL_AGENT` in the shared, per-kind and spawn-omit sets; the
// state/config locators in the loop and locator sets), and the modules that
// read a key import it from here rather than restating it. Declared together
// **before** the arrays because an ESM constant cannot be read before its
// declaration — the reason the SLA keys have always sat above `CLIENT_CONFIG_KEYS`.

/**
 * Comma/space separated **CIDR allow-list** for non-loopback callers.
 *
 * Unset (the default) means "allow every address" — the board is local-first and
 * welcomes the LAN. Setting it *tightens* the board: once the variable is
 * present, only addresses inside one of its prefixes are served, and everything
 * else is answered `403`. Loopback is always allowed, so an over-tight list
 * cannot lock the owner out of their own machine.
 */
export const ALLOW_CIDRS_ENV = "TASKD_ALLOW_CIDRS";
/** The allow-list's master switch (`src/server/access-config.mjs`). */
export const ALLOW_LIST_ENABLED_ENV = "TASKD_ALLOW_LIST_ENABLED";

/** Set to `off` to stop `taskd` from running the label GC at all. */
export const LABEL_GC_ENV = "TASKD_LABEL_GC";
/**
 * The switch word `LABEL_GC_ENV` compares against (TS-11). It spells the same word as the
 * acceptance mode's `off` and is a different meaning — the GC switch carries its own
 * constant, and readers reference this one, never the word.
 */
export const LABEL_GC_OFF = "off";
/** Env override for the label TTL, in days. */
export const LABEL_TTL_DAYS_ENV = "TASKD_LABEL_TTL_DAYS";

/**
 * The agent identity a shim exports for its own writes (`--agent`'s fallback).
 * A lane session's env pins it to the dispatching row's agent at spawn
 * (`openWorkerSession`, TP-0567), so an omitted `--agent` resolves to the row,
 * never to a shim default.
 */
export const AGENT_ENV = "TASKCTL_AGENT";
/** The human identity `--as-human` writes under. */
export const HUMAN_ENV = "TASKCTL_HUMAN";
/** The per-kind config's project directory fact. */
export const REPO_ENV = "MEERKAT_TASKPANEL_REPO";

/** Identity injected by the agent shim on every call. */
export const ACTOR_KIND_ENV = "TASKCTL_ACTOR_KIND";
export const SESSION_ID_ENV = "TASKCTL_SESSION_ID";
/**
 * The lane identity the loop pins on a restricted lane's session at spawn
 * (`foundation/role-tools.mjs`); the CLI front door reads it to hold the lane
 * to its board surface. Like `TASKCTL_AGENT` (TP-0567), it is an environment
 * fact of the session, never a prompt convention — and not a `.env` key.
 */
export const LANE_ENV = "TASKCTL_LANE";
/** The machine-local config root override (`foundation/agent-paths.mjs`). */
export const CONFIG_DIR_ENV = "MEERKAT_TASKPANEL_CONFIG_DIR";
/** The loop's state directory override (`foundation/state-dir.mjs`). */
export const STATE_DIR_ENV = "MEERKAT_TASKPANEL_STATE_DIR";
/**
 * Set to `off` to stop the loop's runtime directory GC (TP-0585) entirely —
 * the sweeper that retires `.meerkat/<id>/` task dirs and `loop/` debris under
 * the advisory-lock liveness rule. A GC that removes directories must have a
 * kill switch; everything else about it is a recorded constant.
 */
export const RUNTIME_GC_ENV = "MEERKAT_TASKPANEL_RUNTIME_GC";
/**
 * Semantic turn watchdog idle budget, in milliseconds (BM-10 / TP-0583).
 * Bounds awake silence while no tool call is in flight; 0 disables it.
 */
export const TURN_IDLE_MS_ENV = "MEERKAT_TASKPANEL_TURN_IDLE_MS";
/**
 * Semantic turn watchdog tool-in-flight budget, in milliseconds (BM-10 / TP-0583).
 * Independent larger budget while at least one tool call is in flight; 0 disables it.
 */
export const TURN_TOOL_MS_ENV = "MEERKAT_TASKPANEL_TURN_TOOL_MS";
/**
 * Orphaned zombie-session idle threshold, in milliseconds (TP-0829).
 * A `processing` session with a live child PID is eligible for controlled reaping
 * only when BOTH the board `heartbeat_at` is expired AND session output/event
 * activity has been idle for at least this duration. 0 disables auto-reaping.
 */
export const ORPHAN_IDLE_REAP_MS_ENV = "MEERKAT_TASKPANEL_ORPHAN_IDLE_REAP_MS";
/**
 * Per-card cap on automatic orphan-session recoveries before escalating the card
 * to `blocked` (`blocked_reason=decision`) for human intervention (TP-0829).
 * Range 0..10, default 2.
 */
export const MAX_ORPHAN_RECOVERIES_ENV = "MEERKAT_TASKPANEL_MAX_ORPHAN_RECOVERIES";
/**
 * Contextual one-shot resume on `agent_no_delivery` (TP-0854).
 * `1` (default) resumes the same live session once with the last assistant
 * message and pending-work context before parking; `0` parks immediately.
 */
export const NO_DELIVERY_RESUME_ENV = "MEERKAT_TASKPANEL_NO_DELIVERY_RESUME";
/**
 * Low-frequency periodic fallback interval for background CLI model catalog
 * probing (ms; 0 disables periodic fallback while fast-path local config
 * watching stays active). Default: 120000 (2 min).
 */
export const MODEL_SYNC_MS_ENV = "MEERKAT_TASKPANEL_MODEL_SYNC_MS";
/**
 * Maximum effective mid-run supplements per run `(session_id, dispatch_gen)` (BM-12 / ADR 0056).
 * Effective count excludes terminal `failed` rows; range 1..10, default 3.
 */
export const MAX_SUPPLEMENTS_PER_RUN_ENV = "MEERKAT_TASKPANEL_MAX_SUPPLEMENTS_PER_RUN";
export const MAX_SUPPLEMENTS_PER_RUN_DEFAULT = 3;
export const MAX_SUPPLEMENTS_PER_RUN_MIN = 1;
export const MAX_SUPPLEMENTS_PER_RUN_MAX = 10;
/**
 * Maximum delivery attempts per supplement before a `retryable` failure escalates to `failed` (BM-12).
 */
export const SUPPLEMENT_MAX_ATTEMPTS_ENV = "MEERKAT_TASKPANEL_SUPPLEMENT_MAX_ATTEMPTS";
export const SUPPLEMENT_MAX_ATTEMPTS_DEFAULT = 3;
/**
 * Set to `1` by the resident pool on Worker/Reviewer child processes (BM-12).
 * `taskctl steer` refuses locally when this marker is set, preventing agents from steering
 * themselves even if they pass `--as-human`. Never written by hand; stripped from spawned `taskd`.
 */
export const AGENT_TURN_ENV = "MEERKAT_TASKPANEL_AGENT_TURN";
/**
 * Unique per-process session token injected into resident agent child processes
 * (`createStdioProcess`) so escaped detached grandchildren that reparent to PID 1
 * on an unexpected parent crash can be identified and reaped fail-closed (TP-0850).
 * Internal runtime tag only (outside `CONFIG_NAMESPACES`); stripped from spawned `taskd`.
 */
export const SESSION_TOKEN_ENV = "MEERKAT_SESSION_TOKEN";

/**
 * Keys `.env` may carry. Anything else in our namespaces is a typo; keys
 * outside them (Vite's `VITE_*`, `NODE_ENV`, …) are ignored and never merged.
 */
export const CLIENT_CONFIG_KEYS = Object.freeze([
  URL_ENV,
  TOKEN_ENV,
  TOKEN_FILE_ENV,
  NO_AUTOSTART_ENV,
  DATA_DIR_ENV,
  DB_PATH_ENV,
  RUNTIME_POINTER_ENV,
  HOST_ENV,
  PORT_ENV,
  ALLOW_CIDRS_ENV,
  ALLOW_LIST_ENABLED_ENV,
  LABEL_GC_ENV,
  LABEL_TTL_DAYS_ENV,
  LOG_LEVEL_ENV,
  LOG_MAX_BYTES_ENV,
  LOG_KEEP_ENV,
  AGENT_ENV,
  HUMAN_ENV,
  MAX_SUPPLEMENTS_PER_RUN_ENV,
  ...SLA_ENV_KEY_LIST,
]);

/** Namespaces that belong to this project; an unknown key in one is an error. */
export const CONFIG_NAMESPACES = Object.freeze(["TASKD_", "TASKCTL_", "MEERKAT_TASKPANEL_"]);

/**
 * Keys the per-kind config (`<program root>/.env.<actor-kind>`) contributes to
 * the board path.
 *
 * That file also carries loop policy, which the board loader deliberately
 * ignores: the two readers share a grammar but not a key set. `REPO` is a
 * per-kind deployment fact even though no non-loop command consumes it today.
 */
export const PER_KIND_CONFIG_KEYS = Object.freeze([
  AGENT_ENV,
  HUMAN_ENV,
  REPO_ENV,
]);

/**
 * Loop policy the per-kind config carries and the board loader ignores.
 *
 * `src/orchestrator/options.mjs` and `src/foundation/scheduling.mjs` read these
 * from the file, the process environment or a flag; `docs/ops/install.md` is the
 * operator's prose for them and `.env.example` is the inventory. Listed here so
 * that inventory has one machine-readable home — `PER_KIND_CONFIG_KEYS` above is
 * only the board path's subset of this surface.
 */
export const LOOP_ENV = Object.freeze({
  AGENT_KIND_ORDER: "MEERKAT_TASKPANEL_AGENT_KIND_ORDER",
  CLAIM_UNASSIGNED: "MEERKAT_TASKPANEL_CLAIM_UNASSIGNED",
  CONTINUE: "MEERKAT_TASKPANEL_CONTINUE",
  CONTINUE_INTERVAL: "MEERKAT_TASKPANEL_CONTINUE_INTERVAL",
  CPU_PAUSE_PCT: "MEERKAT_TASKPANEL_CPU_PAUSE_PCT",
  DISK_PAUSE_FREE_GB: "MEERKAT_TASKPANEL_DISK_PAUSE_FREE_GB",
  DISK_RESUME_FREE_GB: "MEERKAT_TASKPANEL_DISK_RESUME_FREE_GB",
  DISK_WARN_FREE_GB: "MEERKAT_TASKPANEL_DISK_WARN_FREE_GB",
  EVENT_CONTINUE: "MEERKAT_TASKPANEL_EVENT_CONTINUE",
  EVOLUTION_MAX_ROUNDS: "MEERKAT_TASKPANEL_EVOLUTION_MAX_ROUNDS",
  EVOLUTION_SLICE_ROUNDS: "MEERKAT_TASKPANEL_EVOLUTION_SLICE_ROUNDS",
  LANDING: "MEERKAT_TASKPANEL_LANDING",
  MAX_CONCURRENCY: "MEERKAT_TASKPANEL_MAX_CONCURRENCY",
  MAX_ORPHAN_RECOVERIES: MAX_ORPHAN_RECOVERIES_ENV,
  MODEL_SYNC_MS: MODEL_SYNC_MS_ENV,
  NO_DELIVERY_RESUME: NO_DELIVERY_RESUME_ENV,
  ORPHAN_IDLE_REAP_MS: ORPHAN_IDLE_REAP_MS_ENV,
  PING_INTERVAL: "MEERKAT_TASKPANEL_PING_INTERVAL",
  PROJECT_CONCURRENCY: "MEERKAT_TASKPANEL_PROJECT_CONCURRENCY",
  PROJECT_IDLE_MS: "MEERKAT_TASKPANEL_PROJECT_IDLE_MS",
  RECOVER_STALE: "MEERKAT_TASKPANEL_RECOVER_STALE",
  RECOVER_WEDGED: "MEERKAT_TASKPANEL_RECOVER_WEDGED",
  REPO: REPO_ENV,
  REVIEW_AGING_MINUTES: "MEERKAT_TASKPANEL_REVIEW_AGING_MINUTES",
  REWORK_MAX_ROUNDS: "MEERKAT_TASKPANEL_REWORK_MAX_ROUNDS",
  ROLES_DIR: "MEERKAT_TASKPANEL_ROLES_DIR",
  RUNTIME_GC: RUNTIME_GC_ENV,
  SESSION_MAX_AGE: "MEERKAT_TASKPANEL_SESSION_MAX_AGE",
  SESSION_POLL_MS: "MEERKAT_TASKPANEL_SESSION_POLL_MS",
  SESSION_POOL_MAX: "MEERKAT_TASKPANEL_SESSION_POOL_MAX",
  SLA_LEADER: "MEERKAT_TASKPANEL_SLA_LEADER",
  SLA_PEER: "MEERKAT_TASKPANEL_SLA_PEER",
  STATE_DIR: STATE_DIR_ENV,
  SUBAGENT_BACKGROUND: "MEERKAT_TASKPANEL_SUBAGENT_BACKGROUND",
  SUPPLEMENT_MAX_ATTEMPTS: SUPPLEMENT_MAX_ATTEMPTS_ENV,
  TURN_IDLE_MS: TURN_IDLE_MS_ENV,
  TURN_TOOL_MS: TURN_TOOL_MS_ENV,
  WORKFLOW: "MEERKAT_TASKPANEL_WORKFLOW",
  WORKFLOW_MAX_ACTIONS: "MEERKAT_TASKPANEL_WORKFLOW_MAX_ACTIONS",
  WORKSPACE: "MEERKAT_TASKPANEL_WORKSPACE",
});

export const LOOP_CONFIG_KEYS = Object.freeze(Object.values(LOOP_ENV));

/**
 * Locators: a path to a *file*, not a value in one, so they cannot be written
 * inside the file they locate. Read from the process environment only.
 */
export const LOCATOR_CONFIG_KEYS = Object.freeze([ENV_FILE_ENV, CONFIG_DIR_ENV]);

/**
 * Identity injected by the agent shim on every call — never written by hand, and
 * stripped from a spawned `taskd`'s environment.
 */
export const SHIM_CONFIG_KEYS = Object.freeze([
  ACTOR_KIND_ENV,
  SESSION_ID_ENV,
  "TASKCTL_AGENT_PLATFORM",
]);

/**
 * The restricted-lane identity the loop pins on a session at spawn (TP-0594).
 * Never written by an installer template or by hand — the pool injects it.
 */
export const LANE_CONFIG_KEYS = Object.freeze([LANE_ENV, AGENT_TURN_ENV]);

/**
 * The configuration surface, grouped by the file (or channel) each key lands in.
 *
 * This is the machine-readable side of `.env.example`; `test/contract/config-keys.test.mjs`
 * compares the two in both directions. A new key is added here first, then to the
 * inventory, then to its installer template (if the installer writes it).
 */
export const CONFIG_KEY_GROUPS = Object.freeze({
  shared: CLIENT_CONFIG_KEYS,
  loop: LOOP_CONFIG_KEYS,
  locator: LOCATOR_CONFIG_KEYS,
  shim: SHIM_CONFIG_KEYS,
  lane: LANE_CONFIG_KEYS,
});

/** Every key this project reads, deduplicated — the inventory's closed set. */
export const ALL_CONFIG_KEYS = Object.freeze([
  ...new Set(Object.values(CONFIG_KEY_GROUPS).flat()),
]);

/**
 * Client-only keys stripped from a spawned `taskd`'s environment.
 *
 * `MEERKAT_TASKPANEL_ENV_FILE` is deliberately *not* here: the child must read
 * the same config file, including a test/container override.
 */
export const SPAWN_ENV_OMIT = Object.freeze([
  TOKEN_ENV,
  TOKEN_FILE_ENV,
  URL_ENV,
  NO_AUTOSTART_ENV,
  AGENT_ENV,
  ...SHIM_CONFIG_KEYS,
  ...LANE_CONFIG_KEYS,
  SESSION_TOKEN_ENV,
  HUMAN_ENV,
]);

/** `<repo>/.data` — gitignored; overridden by `TASKD_DATA_DIR`. */
export const DEFAULT_DATA_DIR = ".data";
/** Board database file name (ARCHITECTURE §1: `.data/board.sqlite`). */
export const DB_FILENAME = "board.sqlite";
/** Access token file name inside the data directory. */
export const TOKEN_FILENAME = "token";
/** Log directory name inside the data directory. */
export const LOGS_DIRNAME = "logs";
/**
 * The daemon's log file name, inside the log directory.
 *
 * One name for one file: the CLI's lazy start writes it (`spawnTaskd`) and the
 * OS-level `taskd` keepalive unit appends to it, so a reader sees one history
 * whichever way the server was started. The installer renders the unit's log
 * path from this constant rather than restating the literal.
 */
export const LOG_FILENAME = "taskd.log";
/**
 * The single-writer lock's file name inside the data directory (R1).
 *
 * One `taskd` owns a data directory: the lock makes a second instance a
 * *refusal* rather than a race over the runtime pointer. See
 * `src/core/storage/writer-lock.mjs`.
 */
export const WRITER_LOCK_FILENAME = "writer.lock";
/**
 * A board's *own* address file, inside its data directory (§7.1).
 *
 * That is where the runtime pointer goes when the machine-wide one is held by
 * another live board — the same reasoning as the write lock beside it: a board
 * with this data directory and a board with another one are different boards,
 * and the second must not be able to unplug the first. See
 * `src/core/storage/secrets/runtime-pointer.mjs`.
 */
export const RUNTIME_FILENAME = "runtime.json";
/** Default HTTP port (D10 — 4 digits, avoids common dev ports). */
export const DEFAULT_PORT = 9527;
/** Default listen host (ARCHITECTURE §7: welcome LAN access). */
export const DEFAULT_HOST = "0.0.0.0";

/** How long the CLI waits for a freshly spawned `taskd` to answer `/health`. */
export const AUTOSTART_TIMEOUT_MS = 5_000;
/** How often it retries while waiting. */
export const AUTOSTART_POLL_MS = 100;

// ---------------------------------------------------------------------------
// Write-path resilience (R2: lock contention is not a server error)
// ---------------------------------------------------------------------------

/**
 * How many times an **outermost** transaction is attempted before lock
 * contention is reported (`DB_BUSY`, HTTP 503) instead of retried.
 *
 * `busy_timeout` already waits 5s inside SQLite; these attempts are the margin
 * past it, for the writer that holds the lock a little longer than that (a big
 * migration, a slow trigger, a stalled disk). Three attempts is bounded and
 * small: the worst case — every attempt waiting out the full `busy_timeout` —
 * is a ~15s synchronous wait, which is the honest price of a single-threaded
 * synchronous driver. A nested transaction is never retried: the connection
 * already holds the write lock, so a savepoint cannot hit `SQLITE_BUSY`.
 */
export const DB_BUSY_MAX_ATTEMPTS = 3;
/** Pause between attempts. Small: SQLite's own `busy_timeout` is the real wait. */
export const DB_BUSY_BACKOFF_MS = 25;

// ---------------------------------------------------------------------------
// CLI exits (§F-C2: 0 ok | 1 general | 2 network | 3 auth | 4 not-found
// | 5 validation | 6 notable outcome | 78 permanent startup fault)
// ---------------------------------------------------------------------------

/**
 * Process exit codes — the ladder an agent or script branches on.
 *
 * The failure classes (1–5) are derived from the error: the CLI's own
 * vocabulary by code (`CLI_IO` → network, `CLI_USAGE` → validation), every
 * other `DomainError` by its HTTP status (`transport/errors.mjs#exitCodeFor`).
 * `OUTCOME` (6) is not a failure: it is a completed command whose result is
 * worth a distinct code (`export md --check` found stale cards; `issue wait`
 * timed out, escalated or the card moved — read `outcome` from `--json`).
 *
 * `CONFIG` is the sysexits `EX_CONFIG` code (78): "this can never succeed as
 * configured" — a missing skill, an unsupported Node. A service manager must
 * not restart it, and systemd is told so with `RestartPreventExitStatus=78`.
 */
export const CLI_EXIT = Object.freeze({
  OK: 0,
  ERROR: 1,
  NETWORK: 2,
  AUTH: 3,
  NOT_FOUND: 4,
  VALIDATION: 5,
  OUTCOME: 6,
  CONFIG: 78,
});

// ---------------------------------------------------------------------------
// Secrets (ARCHITECTURE §7.1)
// ---------------------------------------------------------------------------

/** Every access token starts with this. */
export const TOKEN_PREFIX = "td_";
/** 32 random bytes ⇒ 64 hex chars after the prefix. */
export const TOKEN_BYTES = 32;
/** Directory mode for the data dir / runtime-pointer dir. */
export const SECRET_DIR_MODE = 0o700;
/** File mode for the token / runtime pointer. */
export const SECRET_FILE_MODE = 0o600;

// ---------------------------------------------------------------------------
// Task lifecycle (plan §3.9, ARCHITECTURE §4.3)
// ---------------------------------------------------------------------------

/**
 * The card statuses' **wire values** — the one place these eight literals are
 * spelled (TS-11). The closed enumeration is still `src/core/domain/enums.mjs`
 * (TS-12): it composes `STATUSES`/`STATUS` from these names, and keeps the board
 * order and the named access keys.
 *
 * They live here because two layers cannot reach `core`: `foundation` modules
 * (`card-brief`, `sla-patrol`, `evolution-facts`) must not import `src/core`
 * (TS-08), and `src/orchestrator/**` may not either. Both read the wire value;
 * only the domain layer needs the enumeration.
 */
export const STATUS_BACKLOG = "backlog";
export const STATUS_TODO = "todo";
export const STATUS_IN_PROGRESS = "in_progress";
export const STATUS_IN_REVIEW = "in_review";
export const STATUS_BLOCKED = "blocked";
export const STATUS_DONE = "done";
export const STATUS_CANCELED = "canceled";
export const STATUS_AWAITING = "awaiting";

/**
 * The finished statuses (I3), shared by every layer that asks "is this card
 * over?". `src/core/domain/status.mjs` derives the domain set from the same
 * named values, and `test/foundation/card-brief.test.mjs` holds the two equal.
 */
export const TERMINAL_STATUSES = Object.freeze([STATUS_DONE, STATUS_CANCELED]);

/** A claim is "fresh" for 10 minutes; a fresher claim blocks other actors. */
export const HEARTBEAT_FRESH_MS = 600_000;
/** A claim older than 30 minutes is stale for its own holder (re-claimable by the same assignee). */
export const CLAIM_STALE_SAME_MS = 30 * 60 * 1000;
/**
 * Explicit hold-while-waiting heartbeat threshold (TP-0862): an `in_progress`
 * card that declared `heartbeat --waiting yes` stays exempt from
 * `agent_no_delivery` while pulsed within 30 minutes, and trips the breaker
 * once silent past this bound.
 */
export const HEARTBEAT_WAITING_STALE_MS = CLAIM_STALE_SAME_MS;
export const HEARTBEAT_WAITING_META_KEY = "heartbeat_waiting";
export const HEARTBEAT_WAITING_SINCE_META_KEY = "heartbeat_waiting_since";
export const HEARTBEAT_WAITING_REASON_META_KEY = "heartbeat_waiting_reason";
/**
 * A claim older than 6 hours has rotted: its assignee re-claims it (audited),
 * anyone else only with `--allow-steal --reason` (ADR 0015).
 */
export const CLAIM_STALE_ANY_MS = 6 * 60 * 60 * 1000;
/** Terminal tasks become archivable after 7 days (I6). */
export const ARCHIVE_AFTER_DAYS = 7;

// ---------------------------------------------------------------------------
// Labels (ARCHITECTURE §4.1 / §4.4, rulings F1/F2/F5)
// ---------------------------------------------------------------------------

/**
 * The label colour palette (F2-A): fixed, project-scoped, no user choice.
 *
 * A new label takes the first colour **not currently used by a non-archived
 * label in the same project**; once the palette is exhausted the least-used
 * colour wins (ties broken by palette order). A colour, once assigned, is never
 * recomputed — a label that is archived and later revives keeps the colour it
 * had.
 *
 * These are placeholders pending brand alignment (`design/` is out of scope for
 * this card); the palette lives here so the algorithm and the tones are one edit
 * apart.
 */
export const LABEL_PALETTE = Object.freeze([
  "#e5484d", // red
  "#f76b15", // orange
  "#f5a623", // amber
  "#eab308", // yellow
  "#46a758", // green
  "#12a594", // teal
  "#0091ff", // blue
  "#3e63dd", // indigo
  "#8e4ec6", // purple
  "#e93d82", // pink
  "#8b8d98", // slate
  "#ad7f58", // brown
]);

/**
 * Default TTL: an unused label is collectable after this many days (30).
 * The override key is `LABEL_TTL_DAYS_ENV`, declared with the inventory above.
 */
export const LABEL_TTL_DAYS_DEFAULT = 30;
/** `taskd`'s label-GC period (F1-C): once at startup, then every 24h.
 * `LABEL_GC_ENV=off` (declared above) disables both the sweep and the timer. */
export const LABEL_GC_INTERVAL_MS = 24 * 60 * 60 * 1000;
/** Maximum length of a label (display) name. */
export const LABEL_MAX_LEN = 64;

// ---------------------------------------------------------------------------
// Configuration hot reload (TP-0561)
// ---------------------------------------------------------------------------

/**
 * How often `taskd` stats the install-root `.env` (and the token file it
 * serves) for a change (1 s). A deliberate constant, not a config key: the
 * bound within which a hand edit applies is stated in `.env.example` and
 * docs/ops/install.md, and the poll itself costs one stat per tick. Tests
 * shrink it through `createTaskd`'s `configWatchIntervalMs`.
 */
export const CONFIG_WATCH_INTERVAL_MS = 1_000;

// ---------------------------------------------------------------------------
// Sessions — the board's own dead-row reaper (ADR 0035)
// ---------------------------------------------------------------------------

/** How often `taskd` closes a `running` session row whose process is gone (15 s). */
export const SESSION_REAP_INTERVAL_MS = 15_000;
/**
 * How old a `running` row must be before the reaper may judge it (30 s): two
 * missed pool heartbeats, so a registration whose pid the platform could not
 * read yet is not closed on the first tick.
 */
export const SESSION_REAP_GRACE_MS = 30_000;

// ---------------------------------------------------------------------------
// Relations (ARCHITECTURE §4.2)
// ---------------------------------------------------------------------------

/** Maximum parent/child chain length, counting both endpoints. */
export const RELATION_CHAIN_MAX = 8;
/** Maximum number of children a single parent may have. */
export const RELATION_FANIN_MAX = 32;
/** Recursion guard for the ancestor CTE in SQL and in `domain/relation.mjs`. */
export const RELATION_ANCESTOR_CAP = 64;

// ---------------------------------------------------------------------------
// The acceptance baseline (0032) and reports (plan §3.5)
// ---------------------------------------------------------------------------

/**
 * The hard ceiling on one card's frozen acceptance baseline
 * (`tasks.acceptance_json`). It is global — every kind, not only an evolution —
 * because the baseline is one list with one reader.
 *
 * 192 is the evolution ceiling plus room for the review checklist: a card may
 * freeze at most 128 evolution criteria (`EVOLUTION_CRITERIA_MAX`), and a review
 * card's own baseline is the original's snapshot plus the generic checklist.
 */
export const ACCEPTANCE_MAX_ITEMS = 192;

/**
 * A non-review card's creation and append ceiling: four slots stay free for the
 * checklist a review card adds to its copy of the baseline.
 */
export const ACCEPTANCE_AUTHOR_MAX_ITEMS = ACCEPTANCE_MAX_ITEMS - 4;

/** Maximum serialised size of `acceptance_json` + `evidence_json`. */
export const REPORT_MAX_BYTES = 256 * 1024;
/** Maximum number of acceptance items / evidence anchors per report. */
export const REPORT_MAX_ITEMS = 192;
/** Maximum length of a report conclusion (characters). */
export const REPORT_MAX_CONCLUSION_CHARS = 16_384;
/**
 * The explicit marker a rollup item carries when its `done` child has no
 * current-round delivery evidence to cite (delivered under `--no-report`).
 * One spelling for the writer, the gate and the CLI template: an epic may
 * close without inventing an anchor, never without saying so.
 */
export const ROLLUP_NO_EVIDENCE_NOTE = "no delivery evidence on the child card";

/**
 * The marker a frozen acceptance criterion carries when it had to be shortened
 * (a reject's must-fix item can exceed the per-item bound). One spelling for
 * the writer (`domain/workflow.mjs`) and the reader (`commands/acceptance.mjs`):
 * a criterion later reports must reproduce character for character, so a cut
 * one may never be silent. ASCII on purpose — NFKC leaves it untouched.
 */
export const ACCEPTANCE_TRUNCATION_MARKER = " [truncated]";

// ---------------------------------------------------------------------------
// md export
// ---------------------------------------------------------------------------

/** Rewriting a card may not grow it beyond input × this factor. */
export const MD_GROWTH_FACTOR = 4;

// ---------------------------------------------------------------------------
// IDs
// ---------------------------------------------------------------------------

/** UUIDv5 namespace for deterministic agent-session ids. */
export const SESSION_ID_NAMESPACE = "4f3d9c2a-1b77-5e0c-9a4d-8f6e2b1c0d5a";
/** Zero-padding for the numeric part of a generated task identifier. */
export const IDENTIFIER_PAD = 4;
/** Permissive identifier shape: legacy imported ids must keep working (F2). */
export const IDENTIFIER_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;

// ---------------------------------------------------------------------------
// SSE event stream (ARCHITECTURE §4.3 / §5.4, M6a)
// ---------------------------------------------------------------------------

/** How often the stream sends a `: ping` comment so a dead peer is noticed. */
export const SSE_HEARTBEAT_MS = 15_000;
/** How often the stream polls `task_activities` for new increments. */
export const SSE_POLL_MS = 500;
/** The `retry:` hint an EventSource should honour after a dropped connection. */
export const SSE_RETRY_MS = 3_000;
/** At most this many activity rows are replayed for a `?after=<rev>` reconnect. */
export const SSE_REPLAY_LIMIT = 500;
/**
 * Activity events that carry no board state (§4.3: "排除纯心跳").
 *
 * A heartbeat touches `heartbeat_at` and bumps the revision, but nothing a board
 * renders changes, so it is filtered out of the stream. The row still exists in
 * `task_activities` — this is a *projection* rule, not a storage one.
 */
export const SSE_NOISE_EVENTS = Object.freeze([ACTIVITY_EVENT.TASK_HEARTBEAT]);

/**
 * The one **named** SSE frame: the server's notice that it is ending the stream
 * on purpose. A named frame is invisible to `onmessage`, which is the point —
 * it is not an activity and must never be mistaken for one.
 */
export const SSE_SHUTDOWN_EVENT = "shutdown";

// ---------------------------------------------------------------------------
// SSE resource bounds (TP-0344; the reliability evolution's criterion 5)
// ---------------------------------------------------------------------------
//
// Four declared ceilings and one slow-consumer threshold. They are **fixed**,
// not configuration keys: this is a local-first, single-process board, and a
// safety ceiling is not a per-deployment tuning knob. Every key is a new
// contract surface (TS-26), so the numbers live here once and `docs/events.md`
// §4.4 records the reason. The degrade for every bound is recorded once and the
// process carries on — never an exit and never `process_crash`.

/**
 * Most **activity frames** one stream may write ahead of its peer before it
 * pauses. 256 is a little over half a replay page (`SSE_REPLAY_LIMIT` = 500) at
 * a typical frame size, so a healthy catch-up burst pauses at most once, while a
 * stalled peer holds at most this many frames.
 */
export const SSE_STREAM_MAX_BUFFERED_FRAMES = 256;

/**
 * Most bytes one stream may leave un-drained. ~3x one replay page's typical
 * bytes, and small enough that 64 streams (`SSE_MAX_CONCURRENT_STREAMS`) of
 * stalled buffers stay far inside the memory ceiling below.
 */
export const SSE_STREAM_MAX_BUFFERED_BYTES = 256 * 1024;

/**
 * How long a stream paused at its buffer bound may go without draining before
 * it is closed and recorded. Two heartbeat intervals (`SSE_HEARTBEAT_MS`): a
 * peer that took nothing for two beats is gone, not merely slow.
 */
export const SSE_STREAM_SLOW_MS = 30_000;

/**
 * Concurrent SSE streams the board serves. Above the realistic number of local
 * observers (a tab, the hub's per-projection connections, a CLI tail) and below
 * the descriptor budget: each stream is one socket.
 */
export const SSE_MAX_CONCURRENT_STREAMS = 64;

/**
 * Open file descriptors the board allows itself before it refuses a new stream.
 * Below macOS launchd's 256 soft default (`launchctl limit maxfiles`) and above
 * the 64 stream sockets plus the board's own ~12 (SQLite, the listen socket,
 * the log) — so the refusal happens before the process nears EMFILE.
 */
export const TASKD_MAX_OPEN_FDS = 192;

/**
 * Resident memory the board allows itself before it refuses a new stream.
 * ~8x the ~45 MiB an idle board uses, so it is a growth ceiling rather than a
 * working-set limit; a stream's own growth is bounded by the two bounds above.
 */
export const TASKD_MAX_RSS_BYTES = 512 * 1024 * 1024;

/**
 * The terminal/control line types the event-stream commands (`events tail`,
 * `events follow`) write as NDJSON.
 *
 * Shared with the loop's `streamCli` so the producer and the consumer cannot
 * drift on a string literal.
 */
export const EVENT_STREAM_LINE = Object.freeze({
  OPEN: "open",
  EVENT: "event",
  IDLE: "idle",
  SHUTDOWN: "shutdown",
  EOF: "eof",
  ERROR: "error",
});

/**
 * How long the loop's SSE subscriber tolerates a silent stream before it
 * reconnects. Three missed 15 s heartbeats is a dead connection, not a quiet
 * board.
 */
export const SSE_SUBSCRIBE_IDLE_MS = 45_000;
/** Coalesce a burst of board events into one dispatch decision. */
export const EVENT_DEBOUNCE_MS = 300;
/** ...but never delay a dispatch longer than this, however busy the stream is. */
export const EVENT_DEBOUNCE_MAX_MS = 2_000;
/** At most one event-triggered tick per this interval. */
export const EVENT_CONTINUE_MIN_MS = 60_000;
/**
 * At most one event-triggered **card-brief refresh** batch per this interval.
 *
 * The brief is a file, not an LLM turn: it can follow events far more cheaply
 * than a tick, while still coalescing a worker's comment/report burst.
 */
export const CARD_REFRESH_MIN_MS = 5_000;
/** How soon to retry a dispatch whose tick was already in flight. */
export const SUBSCRIBE_RETRY_MS = 5_000;
/** The reconnect ladder's ceiling, matching the web client's 30 s. */
export const SUBSCRIBE_BACKOFF_MAX_MS = 30_000;
/**
 * At most one `subscribe.state.json` write per this interval from traffic. A
 * quiet board writes nothing; `--supervisor=status` still sees the last open or
 * the pending reconnect because those flushes are forced.
 */
export const SUBSCRIBE_STATE_WRITE_MIN_MS = 2_000;

// ---------------------------------------------------------------------------
// Static hosting (ARCHITECTURE §8, M6a)
// ---------------------------------------------------------------------------

/** Where a built frontend lives, relative to the repository root. Absent is fine. */
export const STATIC_DIR_REL = "web/dist";
/** `index.html` — the SPA shell a deep link falls back to. */
export const STATIC_INDEX = "index.html";

// ---------------------------------------------------------------------------
// Attachments (ARCHITECTURE §5.1 / §13, M6a)
// ---------------------------------------------------------------------------

/** Content bytes live here, under the data directory; the row stays metadata. */
export const ATTACHMENTS_DIRNAME = "attachments";
/**
 * Upper bound on an uploaded attachment body (64 MiB).
 *
 * Sized for what the drawer now previews: a PDF or a short screen recording.
 * At the old 8 MiB a video attachment was a few tens of seconds of 720p — a
 * preview that could be uploaded but was almost never worth watching.
 */
export const ATTACHMENT_MAX_BYTES = 64 * 1024 * 1024;

// ---------------------------------------------------------------------------
// Intake requests (0007)
// ---------------------------------------------------------------------------

/**
 * Upper bound on a human's free-text intake description (20 000 chars).
 *
 * The description travels into the director's turn prompt, which already bounds
 * its own body (`QUESTION_PROMPT_BODY_MAX`); this is the write-side bound, so a
 * request that could never be asked is refused at submit instead of stored and
 * truncated later. 20k is deliberately generous — a short brief, not a file.
 */
export const INTAKE_TEXT_MAX = 20_000;

/**
 * How long an intake request may stay `pending` while the supervisor reading it
 * cannot route it (30 minutes — three 10-minute continue ticks).
 *
 * A request is routed by its `project_id` to the host whose `projects.json`
 * carries the project; a host with no useful entry for it is not the owner.
 * After this window any supervisor that still reads the request settles it
 * `failed` with the reason, so a request no supervisor can route (or a project
 * whose registered directory is unusable) never stays pending forever. The
 * window gives the owning host — and a peer that settles it first on a shared
 * board — several ticks before a non-owner writes the terminal state.
 */
export const INTAKE_ROUTE_TIMEOUT_MS = 30 * 60 * 1000;

/**
 * The `content_type` values an attachment row may declare (T-20261014-212017-4).
 *
 * Before this list existed `content_type` was whatever the caller sent and it was
 * echoed back verbatim on download, so a caller could store `text/html` and have
 * the board serve it from its own origin. The list is the **closed** set the
 * board will store, and the download path states `content-disposition:
 * attachment` + `X-Content-Type-Options: nosniff` beside it, so a stored type is
 * never a type the browser gets to *interpret* as same-origin active content.
 *
 * Two deliberate omissions: `text/html`/`application/xhtml+xml` (a stored page)
 * and `image/svg+xml` (an SVG is a script host). Both remain uploadable as
 * `application/octet-stream`, which is what "we do not know what this is"
 * already means on this board.
 *
 * A missing `content_type` is allowed and stored as `null`; the download path
 * then serves `application/octet-stream`.
 */
export const ATTACHMENT_CONTENT_TYPES = Object.freeze([
  "text/plain",
  "text/markdown",
  "text/csv",
  "text/tab-separated-values",
  "application/json",
  "application/pdf",
  "application/zip",
  "application/gzip",
  "application/octet-stream",
  "image/png",
  "image/jpeg",
  "image/gif",
  "image/webp",
  "image/bmp",
  // The two containers every target browser can play. QuickTime and Ogg are
  // deliberately absent: a `.mov` or `.ogv` may carry a codec no browser on this
  // board plays, which would mint a row that uploads and then cannot preview.
  "video/mp4",
  "video/webm",
  "application/msword",
  "application/vnd.ms-excel",
  "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
]);

/**
 * The `content_type` an attachment is stored with when the caller names none,
 * and the type the download path serves for a row that has none.
 */
export const ATTACHMENT_DEFAULT_CONTENT_TYPE = "application/octet-stream";

// ---------------------------------------------------------------------------
// Project ordering (DESIGN.md §20, M6a)
// ---------------------------------------------------------------------------

/**
 * The PROJECTS list weight algorithm: recency-weighted activity plus age.
 * `A7` (7-day activity) 0.50 · `A30` (30-day) 0.30 · `C` (created) 0.20.
 */
export const PROJECT_ORDER_WEIGHTS = Object.freeze({ a7: 0.5, a30: 0.3, created: 0.2 });
/** The two activity windows, in days (DESIGN.md §20). */
export const PROJECT_ACTIVITY_WINDOW_DAYS = Object.freeze({ a7: 7, a30: 30 });

// ---------------------------------------------------------------------------
// Assignee task ordering (C-WEIGHT-1, `design/contracts/assignee-weight-order.md`)
// ---------------------------------------------------------------------------

/**
 * The signed-off **assignee task weight** vector (Terry, 2026-10-14; contract §5.1):
 * `P .30 / W .25 / S .20 / A .10 / B .10 / L .05`, and `Σ = 1.00`.
 *
 * `P` priority · `W` dwell in the current status · `S` SLA pressure · `A` age ·
 * `B` open downstream · `L` severity (`sev:` labels). Each factor is normalised
 * into `[0,1]` before it is weighted, so a weight reads directly as "this
 * factor's share of the ordering decision" — which is why the numbers are worth
 * signing rather than inferring.
 */
export const TASK_ORDER_WEIGHTS = Object.freeze({ P: 0.3, W: 0.25, S: 0.2, A: 0.1, B: 0.1, L: 0.05 });

/**
 * Is the optional severity factor `L` in play? **No** (contract §4.2 / R9).
 *
 * `sev:*` is a documented convention, not a schema-checked column, so its
 * weight is not spent until Terry rules otherwise
 * (contract §5.4 question 3). While it is off the *factor* is forced to `0` for
 * every card: the optional factor's share is left **unused, not redistributed**,
 * so the other five weights stay exactly the signed numbers and the contract's
 * §9.4 worked examples reproduce to the digit. `Σ` of the enabled weights is
 * therefore `0.95` — the honest number, and the one difference from the
 * contract's "Σ = 1.00" that disabling an optional factor necessarily makes.
 */
export const TASK_ORDER_SEVERITY_ENABLED = false;

/**
 * The **saturation points** of the three ratio-clamped factors (contract §6.2).
 *
 * Unlike `PROJECT_ORDER_WEIGHTS`' rank normalisation, every factor here is
 * `min(value / cap, 1)`: a card's score depends on that card alone, which is
 * what lets the order be paginated and keeps one card's arrival from re-scoring
 * everybody else. `dwell`/`age` are hours; `unblocks` is a count of open
 * downstream cards, capped at 3 by `TASK_ORDER_CAPS.unblocks` below because
 * `0/1/2/3+` are the only meaningful buckets (the relation graph itself caps
 * parent fan-in at 32 and chain length at 8 — `RELATION_FANIN_MAX` /
 * `RELATION_CHAIN_MAX`).
 */
export const TASK_ORDER_CAPS = Object.freeze({ dwellHours: 72, ageHours: 720, unblocks: 3 });

/**
 * SLA thresholds in **hours of wall clock**, by card status (contract §5.2 / R3).
 *
 * There is no product-side SLA constant anywhere else in the tree; these mirror
 * the status-mappable rows of `docs/sla.md` §2. A status
 * **absent** from this table has no threshold and scores `S = 0` — not a skip,
 * not a `NaN` ("no definition" is reported, not faked). v1 measures wall clock;
 * the inspection contract's Asia/Shanghai working-hours basis (`docs/sla.md` §3)
 * is not applied here — that is a v2 extension, and the one place a strict
 * reading would add real engineering.
 */
export const TASK_ORDER_SLA_HOURS = Object.freeze({ blocked: 2, in_review: 24, awaiting: 24 });

/**
 * The board read's page size when a caller does not ask for one.
 *
 * Shared because two layers now page the same read: the repository puts it in
 * SQL's `LIMIT`, and the weight order — which has to see the whole scoped set
 * before it can order it — applies the same number when it slices the page in
 * JS. One constant, so the two cannot drift into "the default page is 200, and
 * sometimes 200 of something else".
 */
export const TASK_LIST_DEFAULT_LIMIT = 200;

/**
 * The capability bit a client probes instead of guessing (§7.1), published beside
 * `project_order` on `/meta`.
 *
 * The weight order is the **only** order a task-list read returns (operator
 * decision, Terry 2026-10-29): there is no `order=` parameter to opt out. The
 * repository's deterministic `sort_order, created_at, project_id, identifier`
 * order survives where it is the contract — the md export and the weight
 * order's own tie-break — and a client that wants it can rebuild it from the
 * fields already on the wire. The order is clock-dependent (R5) and it is what
 * `src/foundation/scheduling.mjs#planTick` dispatches on (§7.4), which is why
 * `order_debug` (this capability) must stay available for inspection.
 */
export const TASK_ORDER_CAPABILITY = "weights-v1";

/**
 * The placeholder a reader prints where a value is missing — "no detail available".
 *
 * **Not** `BLOCKED_REASON.UNKNOWN`: that is a writer classifying a real block, while this
 * is display text for an absent field (`pool.reason ?? UNKNOWN_VALUE`). The two spell the
 * same word and mean different things, so they are two constants.
 */
export const UNKNOWN_VALUE = "unknown";

/**
 * The one reserved actor kind — the only value any decision turns on.
 *
 * An actor's kind is otherwise an opaque string: `human`, or the platform an
 * agent runs on (`claude`, `codex`, `pi`, …), or `system` for the board itself.
 * Everywhere the board asks "was this a person?" — a decision comment going on
 * the record (I5), an `awaiting` card resuming, the patrol counting the leader
 * as active — the test is `kind === HUMAN_KIND`. Everything else is an agent.
 *
 * It lives here, in `foundation`, because the transport reads it too
 * (`foundation/transport/actor.mjs`) and `foundation` imports nothing from `src/`.
 * `src/core/domain/enums.mjs` re-exports it for the domain layer.
 */
export const HUMAN_KIND = "human";

/**
 * The board's own kind: the writes no agent and no person made.
 *
 * The board's housekeeping (rollup, the label GC) and the loop's automation both
 * write under this kind, so a reader can tell "the system did this" from "an
 * agent did this" without knowing our process names. It replaced `taskd`
 * (2026-10-30): `taskd` named the service process, which users could not read as
 * "the system", and it left the board mistaken for just another platform.
 *
 * **This is the one recorded reversal of the concrete-writer rule.** `system` is
 * a role word, not a platform, and any caller may still declare it — exactly as
 * they could declare `taskd`. That is affordable only because no rule trusts the
 * kind any more: acceptance is decided by the review evidence (an independent
 * current-round APPROVE, and never by the actor who wrote the verdict), so
 * claiming `system` buys no authority. See `docs/events.md` §9.
 */
export const SYSTEM_KIND = "system";

/**
 * The board's one automation identity — an **actor id, never a kind**.
 *
 * It covers every automated write, whichever actor triggered it: core board
 * events (rollup, the label GC, agent sessions) and the loop's workflow pass
 * (create the review card, apply the verdict, close the review card). The kind
 * those writes carry is `SYSTEM_KIND`; the *identity* is `Board`, so a reader
 * sees one automation author and `system`/`Orchestrator` are identities no
 * longer (ADR 0018). Keeping the loop's writes out of the first worker's record
 * still matters: a review's verdict author may not close the card it reviewed.
 */
export const BOARD_ACTOR_ID = "Board";

/**
 * The Director lane's board identity — an **actor id, never a kind**.
 *
 * The lane runs on the kind that carries `director`, but every board
 * command it issues signs as `Director` — the same capitalized-role convention
 * as Developer, Tester, Reviewer and Worker. Identity is not authority: the
 * question settle is the release, never the author.
 */
export const DIRECTOR_ACTOR_ID = "Director";

/** The directory and skill name of the Director decision hub skill. */
export const DIRECTOR_SKILL_NAME = "director";

/**
 * The SLA mechanism label.
 *
 * Not an actor kind: it names *which mechanism* computed an SLA row, and it is
 * part of the alert's de-duplication key. It stays `taskd` because the board
 * process is what computes the row — renaming the actor kind must not silently
 * rename this, or every outstanding alert would look new.
 */
export const SLA_MECHANISM = "taskd";

/**
 * The `meta.accepted_by` marker the workflow pass writes when the board's
 * automated acceptance (not a human) closes a card after a review verdict.
 * One source for the core decision, the SLA patrol and the loop's executor.
 */
export const LOOP_ACCEPTOR = "loop-review";

/**
 * The `meta.accepted_by` marker an automatic acceptance writes when the card did
 * **not** need an independent review (`acceptance_mode = off`) and the loop closed
 * it directly after delivery. Kept distinct from `LOOP_ACCEPTOR` so the SLA
 * patrol and the activity trail can tell "a review approved this" from "no
 * review was required".
 */
export const LOOP_AUTO_ACCEPTOR = "loop-auto";

/** Every marker an automated (non-human) acceptance may write. */
export const AUTOMATED_ACCEPTORS = Object.freeze([LOOP_ACCEPTOR, LOOP_AUTO_ACCEPTOR]);

/**
 * Default cap on cards read in one pass — the loop's lane reads (question,
 * routing, stranded todos) and the SLA patrol share it.
 *
 * It is **not** the workflow decision snapshot's cap: that read must be
 * complete (`listWorkflowSnapshot`) or "no open review for this round" cannot
 * be proven, and a capped read would skip every dispatch and auto-accept on a
 * large board. A loop-only module may not be imported by `src/core`; the
 * foundation SDK may.
 */
export const DEFAULT_BOARD_LIMIT = 500;

/** Default cap on writes one workflow pass may perform (board plan and loop). */
export const DEFAULT_WORKFLOW_MAX_ACTIONS = 20;

/** How long an unassigned `todo` card waits for the director before it is the
 * route lane's, and before `taskctl doctor` reports it as unowned. One number, so
 * the lane and the inspection agree on the window. */
export const ROUTE_UNASSIGNED_MS = 30 * 60 * 1000;

/**
 * How many **review rejections** one card may take before the board parks it.
 *
 * The counter is `meta.review_rejects`, incremented only when an independent
 * review actually rejects a delivery. A landing conflict, an acceptance refusal,
 * a review re-dispatch and the hold itself never increment it, so an
 * environmental round cannot consume the budget. Four means four failed reviews.
 *
 * The board decides the hold; the loop only executes it. The hold writes the
 * count it parked at in `meta.loop_hold_retry_base`, so a human who moves the
 * card back starts a fresh epoch of the same size — never an unbounded one.
 */
export const DEFAULT_REWORK_MAX_ROUNDS = 4;

/**
 * The evolution container's two numbers (ADR 0027 §6.3, TP-0233).
 *
 * They live here — not in `core/domain/evolution.mjs` where they started — because
 * the loop's config resolver (`foundation/scheduling.mjs`) and the board's brief
 * builder must read one copy: the layer order forbids foundation importing core.
 * `core/domain/evolution.mjs` re-exports them under its old names.
 *
 * `slice_rounds` is the director **checkpoint cadence**, not a budget; `max_rounds`
 * is the **only** evolution budget (the safety cap a person freezes). Neither has
 * a card-count, batch or wall-clock sibling on purpose: the increment's ≤32 is the
 * parent fan-in (structural) and process liveness is the supervisor's.
 */
export const EVOLUTION_SLICE_ROUNDS_DEFAULT = 12;
export const EVOLUTION_SLICE_ROUNDS_MAX = 12;
export const EVOLUTION_MAX_ROUNDS_DEFAULT = 12;
/** The hard cap a person may raise `max_rounds` to; changing it needs an ADR. */
export const EVOLUTION_MAX_ROUNDS_CAP = 64;

/**
 * The `meta.loop_hold_code` values that park an evolution for a person.
 *
 * One list, read by three surfaces: the rollup refusal (`assessClose` returns
 * `held` for them — a blocked container would otherwise be re-closed into
 * `in_review` in the same tick), the doctor's held line, and the SLA evidence.
 * `escalation` is the director's checkpoint answer; the other three are the
 * loop's own stops.
 */
export const EVOLUTION_HOLD_CODES = Object.freeze([
  "evolution_cap",
  "no_progress",
  "no_plan",
  "escalation",
]);

/**
 * The decisions a director may write to `meta.checkpoint`.
 *
 * One inventory read by the checkpoint row's settle probe
 * (`readCheckpointOutcome`) and the workflow phase: a marker whose decision is
 * outside this list did not settle the row and must not be read as `continue`.
 * The doc (`docs/evolutions.md` § Budget and stopping) names the same four.
 */
export const EVOLUTION_CHECKPOINT_DECISIONS = Object.freeze([
  "continue",
  "stop",
  "adjust",
  "escalate",
]);

/**
 * How long one `taskctl` child may run before the loop kills and reports it.
 *
 * The CLI's own HTTP call is bounded at 30 s (`foundation/transport/http.mjs`),
 * so this is a second, outer bound: a `taskctl` that hangs before or after the
 * HTTP call must not wedge the tick, which would hold the continue lock until
 * its two-hour staleness bound. Twice the inner bound is the tolerance: a slow
 * board is not a hung one. No configuration key: a deployment that needs a
 * different value is a recorded decision, not a knob.
 */
export const CLI_TIMEOUT_MS = 60_000;

/**
 * How much `taskctl` output one child may produce before the loop stops reading.
 *
 * `spawnSync`'s default is 1 MiB, and the board has already outgrown it: one
 * `issue list --limit 500` on 2026-11-13 was 1.33 MB. Thirty-two MiB keeps a
 * whole-board read (500 cards, ~64 KiB each) inside one buffer while still
 * naming a finite bound; past it the child is killed and the failure carries
 * `ENOBUFS`, so an unexpectedly huge board is visible rather than silently
 * truncated. No configuration key, for the same reason as `CLI_TIMEOUT_MS`.
 */
export const CLI_MAX_OUTPUT_BYTES = 32 * 1024 * 1024;

/**
 * How long a review card may sit without a readable verdict before the loop
 * says so.
 *
 * This is a real gap the SLA pass cannot cover: creating the review card
 * suppresses the original's `acceptance_card_creation` row, so a reviewer that
 * is never woken (or keeps failing to report) would otherwise be silent. The
 * default is generous: an hour of wall clock is well inside the contract's day-long
 * acceptance limit, and a faster threshold would page on a normal queue.
 *
 * The board's planner and the loop's config resolver both read it — one number,
 * so a board that decides "aged" and a loop that decides "not yet" cannot
 * disagree.
 */
export const DEFAULT_REVIEW_AGING_MS = 60 * 60_000;
