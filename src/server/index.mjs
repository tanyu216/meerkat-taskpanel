/**
 * `taskd` — the local API server (§5.1).
 *
 * One process owns the SQLite file (single-writer), and every surface talks to
 * it over loopback HTTP. Since M6 the whole §5.1 table is here — the command
 * surface, `/health` and `/meta`, plus the three things only a *board* needs:
 *
 *   * **`/api/v1/events`** — SSE over the `task_activities` cursor (`sse.mjs`);
 *   * **static hosting** of `web/dist` when the frontend has been built
 *     (`static.mjs`); absence is normal and must not be an error;
 *   * **the board projection** — `/projects` ordered by the DESIGN.md §20 weight
 *     algorithm server-side, so clients consume an order they did not compute.
 *
 * `createTaskd` is library-shaped so the tests can start a board *in-process* on
 * an ephemeral port with no runtime pointer and no ports left open
 * (`test/cli/helpers/cli-harness.mjs`). `main.mjs` is the executable that adds
 * the missing pieces a real daemon needs: the pointer, signals and logging.
 *
 * Nothing here writes a runtime pointer — the pointer has to name the *actual*
 * bound port, and only the caller knows that after `listen`.
 *
 * Besides the routes, the daemon owns the **label GC** (ruling F1-C): one sweep at
 * startup and then on a 24h `unref()`ed timer. It lives here rather than in a
 * route because `taskd` is the single writer — the one process that may prune the
 * registry. See `startLabelGc` below.
 */

import { randomUUID } from "node:crypto";
import { createServer } from "node:http";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import {
  CARD_ACCEPTANCE_MODES,
  FALLBACK_CARD_ACCEPTANCE,
  currentRevision,
  openBoard,
  readToken,
} from "../core/index.mjs";
import {
  CONFIG_WATCH_INTERVAL_MS,
  LABEL_GC_ENV,
  HUMAN_KIND,
  LABEL_GC_INTERVAL_MS,
  LABEL_GC_OFF,
  LABEL_TTL_DAYS_DEFAULT,
  LABEL_TTL_DAYS_ENV,
  LOG_KEEP_DEFAULT,
  LOG_KEEP_ENV,
  LOG_MAX_BYTES_DEFAULT,
  LOG_MAX_BYTES_ENV,
  SESSION_REAP_GRACE_MS,
  SESSION_REAP_INTERVAL_MS,
  SSE_HEARTBEAT_MS,
  SSE_MAX_CONCURRENT_STREAMS,
  SSE_POLL_MS,
  SSE_STREAM_MAX_BUFFERED_BYTES,
  SSE_STREAM_MAX_BUFFERED_FRAMES,
  SSE_STREAM_SLOW_MS,
  STATIC_DIR_REL,
  TASK_ORDER_CAPABILITY,
  TASKD_MAX_OPEN_FDS,
  TASKD_MAX_RSS_BYTES,
  VERSION,
} from "../foundation/constants.mjs";
import { SESSION_STATUS } from "../foundation/board-vocabulary.mjs";
import { DomainError, ERROR_CODE } from "../foundation/errors.mjs";
import { envPositiveInt, levelFromEnv, withLogContext } from "../foundation/log.mjs";
import { loadEnvFile } from "../foundation/env-config.mjs";
import { slaConfigToWire } from "../foundation/wire.mjs";
import { allowListFrom, readAccessConfig } from "./access-config.mjs";
import { authorize } from "./auth.mjs";
import { createConfigWatcher, watchFileChanges } from "../foundation/config-watch.mjs";
import { createHealthProbe } from "./health.mjs";
import { shape, str } from "./requests.mjs";
import { countOpenFds, streamAdmission } from "./resource-bounds.mjs";
import { createRouter, errorResponse, readJsonBody, sendJson } from "./router.mjs";
import { registerAccessRoutes } from "./routes/access.mjs";
import { registerActivityRoutes } from "./routes/activities.mjs";
import { handleAttachmentContent, registerAttachmentRoutes } from "./routes/attachments.mjs";
import { registerCommentRoutes } from "./routes/comments.mjs";
import { registerDictionaryRoutes } from "./routes/dictionary.mjs";
import { registerExportRoutes } from "./routes/export.mjs";
import { registerIntakeRoutes } from "./routes/intake.mjs";
import { registerLabelRoutes } from "./routes/labels.mjs";
import { registerLlmRoutingRoutes } from "./routes/llm-routing.mjs";
import { registerProjectRoutes } from "./routes/projects.mjs";
import { registerRelationRoutes } from "./routes/relations.mjs";
import { registerSessionRoutes } from "./routes/sessions.mjs";
import { registerSlaRoutes } from "./routes/sla.mjs";
import { registerSupplementRoutes } from "./routes/supplements.mjs";
import { registerTaskRoutes } from "./routes/tasks.mjs";
import { registerTokenRoutes } from "./routes/token.mjs";
import { openEventStream, revisionFromRequest } from "./sse.mjs";
import { createStaticHost } from "./static.mjs";

/**
 * The HTTP timeouts, stated once.
 *
 * Node's defaults are inherited silently, which hides the fact that a stalled
 * peer is bounded at all. These are explicit:
 *
 *   * `requestTimeout` — the whole request (headers + body) must arrive within
 *     the same 30 s the board's own client allows itself;
 *   * `headersTimeout` — a peer that cannot even send its headers is gone
 *     sooner (Node requires this to be at most `requestTimeout`);
 *   * `keepAliveTimeout` — an idle keep-alive socket is retired after Node's
 *     default 5 s, named here so it is a decision rather than a default.
 *
 * An SSE response is not affected: `requestTimeout` measures receiving the
 * request, not sending the response.
 */
export const HTTP_TIMEOUTS = Object.freeze({
  requestTimeout: 30_000,
  headersTimeout: 10_000,
  keepAliveTimeout: 5_000,
});

/** `/api/v1/attachments/<id>/content` — handled outside the JSON router. */
const ATTACHMENT_CONTENT_PATH = /^\/api\/v1\/attachments\/([^/]+)\/content$/;
/** The repository root, so a checkout serves its own `web/dist` without config. */
const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../..");

/** Kept for the M0 scaffold contract test; the surface is real now. */
export const STAGE = "taskd";

/**
 * The per-request id and path, carried on the response.
 *
 * The error exit in `createServer` is outside `handle`, so the id has to travel
 * with the response; a symbol keeps it out of the way of `node:http`'s own
 * properties.
 */
const REQUEST_ID = Symbol("meerkat.requestId");

/** An inbound `x-request-id` is believed only in this shape. */
const REQUEST_ID_SHAPE = /^[A-Za-z0-9._-]{1,64}$/;

/**
 * `x-request-id`, when a client supplied a usable one, else a fresh UUID.
 *
 * A supplied value becomes part of a log line, so it is bounded and stripped of
 * whitespace and separators — a header must not be able to forge a second line.
 *
 * @param {import('node:http').IncomingMessage} req
 */
function requestIdOf(req) {
  const header = req.headers["x-request-id"];
  const supplied = Array.isArray(header) ? header[0] : header;
  return typeof supplied === "string" && REQUEST_ID_SHAPE.test(supplied)
    ? supplied
    : randomUUID();
}

/**
 * Endpoints the daemon answers **outside** the JSON router.
 *
 * Three things cannot wear the `{ok, data}` envelope: `/health` is a bare
 * liveness probe the CLI's autostart polls before a token exists, `events` is an
 * SSE stream that owns its response for as long as the client stays connected,
 * and attachment content is raw bytes in and out. They are declared here, in the
 * place that registers the rest of the surface, so the contract snapshot
 * (`scripts/verify/contract.mjs`) sees them too rather than carrying its own
 * copy of the list.
 */
export const OUT_OF_ROUTER_ENDPOINTS = Object.freeze([
  { method: "GET", path: "/health", request: { query: null, body: null } },
  { method: "GET", path: "/meta", request: { query: null, body: null } },
  // `?after=<revision>` replays from a revision; the header `Last-Event-ID` is the
  // same request fact (see `sse.mjs`), so it is named in prose, not in the schema.
  // `?project=<id>` is the optional project projection: the log is joined to the
  // task row here, so a consumer watching one project reads no task per event.
  { method: "GET", path: "/api/v1/events", request: { query: shape({ after: str(), project: str() }), body: null } },
  // Bytes in, bytes out: the content endpoints take no JSON request at all, which
  // is exactly what a `null` schema says.
  { method: "GET", path: "/api/v1/attachments/:id/content", request: { query: null, body: null } },
  { method: "PUT", path: "/api/v1/attachments/:id/content", request: { query: null, body: null } },
]);

/**
 * The JSON route table, registered in one place.
 *
 * `createTaskd` calls this with the live surface; the contract snapshot calls it
 * with a stub to *enumerate* the routes (nothing runs the handlers at
 * registration time). Both read the same list, so a route can never be added to
 * the server without appearing in the snapshot — the drift guard is the shared
 * function, not a convention.
 *
 * @param {ReturnType<typeof createRouter>} router
 * @param {{board: object, token: string|null}} surface
 */
export function registerApiRoutes(router, surface) {
  registerTokenRoutes(router, surface);
  registerAccessRoutes(router, surface);
  registerProjectRoutes(router, surface);
  registerTaskRoutes(router, surface);
  registerActivityRoutes(router, surface);
  registerCommentRoutes(router, surface);
  registerRelationRoutes(router, surface);
  registerSessionRoutes(router, surface);
  registerSupplementRoutes(router, surface);
  registerSlaRoutes(router, surface);
  registerDictionaryRoutes(router, surface);
  registerLabelRoutes(router, surface);
  registerIntakeRoutes(router, surface);
  registerLlmRoutingRoutes(router, surface);
  registerExportRoutes(router, surface);
  // The attachment **metadata** routes are JSON like every other route; the byte
  // pair next to them is not, and is matched before dispatch (`handle` below).
  registerAttachmentRoutes(router, surface);
}

/**
 * Who is calling. The CLI sends `X-Taskctl-Actor: {"kind":"claude","id":"linus"}`;
 * a header-less request (the browser UI, `curl`) is the configured human named by
 * `TASKCTL_HUMAN`, or `human:local` when that key is unset.
 *
 * **The kind is passed through.** It used to be narrowed to
 * `agent|human|system`, with anything else rewritten to `human` — which, now
 * that a kind is the platform an agent runs on, would silently turn every
 * agent's write into a person's. That matters downstream in one direction only:
 * the board reads `kind === human` to decide whether a comment goes on the
 * record as a decision (I5), whether an `awaiting` card resumes, and whether the
 * patrol counts the leader as acting. A rewrite here forges all three.
 *
 * What is refused is a *blank* kind, and the id being anything but a string —
 * those are malformed, not merely unfamiliar.
 *
 * A header-less request is the configured human: `TASKCTL_HUMAN` from the
 * install-root `.env` names the person at this keyboard, so the browser UI and
 * `curl` are recorded under that name. With no configured name it stays the
 * anonymous `human:local` it has always been. An explicit header always wins.
 *
 * @param {import('node:http').IncomingMessage} req
 * @param {NodeJS.ProcessEnv} [env] the effective environment (file under process)
 */
export function actorFromRequest(req, env = {}) {
  const raw = req.headers["x-taskctl-actor"];
  if (typeof raw === "string" && raw.trim() !== "") {
    try {
      const parsed = JSON.parse(raw);
      if (parsed !== null && typeof parsed === "object" && typeof parsed.id === "string") {
        // A missing or blank kind defaults; an unfamiliar one is the caller's to
        // name, and this end has no business editing it.
        const kind = typeof parsed.kind === "string" && parsed.kind.trim() !== "" ? parsed.kind : HUMAN_KIND;
        return { kind, id: parsed.id };
      }
    } catch {
      /* A malformed header is not worth failing a request over; fall through. */
    }
  }
  const configured = typeof env.TASKCTL_HUMAN === "string" ? env.TASKCTL_HUMAN.trim() : "";
  return { kind: HUMAN_KIND, id: configured !== "" ? configured : "local" };
}

/** @param {import('node:http').IncomingMessage} req @param {string} name */
function headerOf(req, name) {
  const value = req.headers[name];
  return typeof value === "string" && value !== "" ? value : null;
}

/**
 * Start the board service.
 *
 * @param {{
 *   dataDir?: string|null, dbPath?: string|null, host?: string, port?: number,
 *   env?: NodeJS.ProcessEnv, logger?: Function,
 *   clock?: () => Date|string, idFactory?: () => string,
 *   gcIntervalMs?: number,   // label GC period; 0 = startup sweep only (F1-C)
 *   gcTtlDays?: number,      // label GC TTL in days
 *   gc?: boolean,            // false = no label GC at all
 *   containerSweep?: boolean,// false = no startup container reconcile
 *   sessionReaper?: boolean, // false = no dead-session reaper at all
 *   sessionReapIntervalMs?: number, // reaper period; tests shrink it
 *   sessionReapGraceMs?: number,    // row age before a row may be judged
 *   authorize?: Function,    // override for tests; defaults to the real check
 *   allowCidrs?: string,     // §7 allow-list; overrides TASKD_ALLOW_CIDRS
 *   staticDir?: string|null, // where `web/dist` lives; null = repo default, false = off
 *   eventsPollMs?: number,   // SSE poll period (tests shrink it)
 *   eventsHeartbeatMs?: number,
 *   eventsMaxStreams?: number, eventsMaxFds?: number, eventsMaxRssBytes?: number, // TP-0344 bounds
 *   eventsStreamMaxFrames?: number, eventsStreamMaxBytes?: number, eventsStreamSlowMs?: number,
 *   openFdCount?: () => number|null, rssUsage?: () => number, // the probes (tests inject)
 *   busyTimeoutMs?: number,  // override the pinned 5000ms lock wait (tests)
 *   processEnv?: NodeJS.ProcessEnv|null, // the unmerged environment (source decisions)
 *   envFile?: string|null,   // the config file path (Access panel / errors)
 *   envVars?: Map<string,string>|Record<string,string>|null, // the parsed `.env` layer
 *   configWatchIntervalMs?: number, // TP-0561 hot-reload poll period (tests shrink it)
 *   reloadEnv?: () => object, // the start-shaped config load (main); a direct caller's
 *                             // explicit `envFile` is loaded flag-named by default
 * }} [options]
 * @returns {Promise<{server: import('node:http').Server, url: string, port: number, host: string, board: object, token: string, close: () => Promise<void>}>}
 */
export async function createTaskd(options = {}) {
  const {
    host = "127.0.0.1",
    port = 0,
    env = process.env,
    logger,
    // Injectable so the *rejection* path can be exercised over a real socket:
    // a test process cannot genuinely arrive from a non-loopback address
    // (test/server/auth.test.mjs says the same thing in prose).
    authorize: authorizeRequest = authorize,
    processEnv = null,
    envFile = null,
    envVars = null,
  } = options;

  // The pointer is *never* written here: it must carry the port the OS actually
  // assigned, which is only known after `listen`.
  const board = await openBoard({
    dataDir: options.dataDir ?? null,
    dbPath: options.dbPath ?? null,
    env,
    pointer: false,
    envFile,
    envVars,
    processEnv,
    ...(logger === undefined ? {} : { logger }),
    ...(options.clock === undefined ? {} : { clock: options.clock }),
    ...(options.idFactory === undefined ? {} : { idFactory: options.idFactory }),
    ...(options.busyTimeoutMs === undefined ? {} : { busyTimeoutMs: options.busyTimeoutMs }),
  });

  // One record for "the board is open and at the schema this build expects" —
  // the first thing an operator wants when a restart goes wrong.
  if (typeof logger === "function") {
    logger({
      event: "board_opened",
      db_path: board.dbPath,
      data_dir: board.dataDir,
      migrations_applied: board.migration?.applied?.length ?? 0,
      schema_ok: board.schema?.ok ?? true,
    });
  }

  // §7 / the Access panel: the allow-list is *optional*. It comes from the
  // process environment when an operator set one, else from the install-root
  // `.env`, else the safe defaults (off + two private ranges). The policy is
  // mutable because a loopback save applies without a restart; `allowList` is
  // the parsed projection `auth.mjs` reads on every request.
  let access = readAccessConfig({
    env: processEnv ?? env,
    envFile,
    envVars,
    ...(options.allowCidrs === undefined ? {} : { allowCidrs: options.allowCidrs }),
  });
  let allowList = allowListFrom(access);
  if (access.invalid?.length > 0 && typeof logger === "function") {
    logger({ event: "allow_list_invalid", entries: access.invalid });
  }
  const accessState = {
    get: () => access,
    set: (next) => {
      access = next;
      allowList = allowListFrom(next);
    },
  };

  // The label GC (F1-C): one sweep now, then on a timer. `taskd` is the single
  // writer, so it is the one process that may prune the registry.
  const labelGc = startLabelGc({ board, env, logger, options });

  // The container reconciler: one sweep at startup. The event hook closes an
  // epic in the same transaction as its last child's move, so this is the
  // *backstop* — it repairs a container whose children were finished by a
  // writer that bypassed the service layer, and a child attached after the
  // fact (relations added later fire no status transition). The manual path is
  // `POST /api/v1/tasks/reconcile` (`taskctl issue reconcile`).
  const containerSweep = startContainerSweep({ board, logger, options });

  // The dead-session reaper (ADR 0035): the board is the one writer that is
  // still standing when a conversation's process is gone, so it closes those
  // rows itself on a timer. It is armed before `listen` but does not sweep at
  // startup — the first tick is one interval away, which is inside the recorded
  // upper bound, and skipping it leaves the start path free of writes.
  const sessionReaper = startSessionReaper({ board, logger, options });

  const token = board.token === null ? null : readToken(board.dataDir);
  const startedAt = Date.now();
  // The health probe is the one owner of "is the database answering" and "how
  // late did our own timer fire". It starts before `listen`, so the first
  // request has a real revision, and it is stopped before the board closes.
  const healthProbe = createHealthProbe({ db: board.db, logger });
  healthProbe.start();
  const router = createRouter();
  const surface = { board, token, logger, access: accessState };

  // TP-0561 — the config hot reload. `liveEnv` is what the request path reads
  // (an unnamed actor defaults to the live `TASKCTL_HUMAN`); `accessState`,
  // `surface.token`, the logger and the label GC are the owners a reload
  // re-derives. The watcher (below) turns a hand edit of `.env` into the same
  // setters a panel save and a rotate already drive.
  let liveEnv = env;
  const applyConfigReload = (loaded) => {
    // Phase 1 — derive everything first. One throw declines the whole reload
    // before any live state moves: a half-applied reload would be a state no
    // restart could produce.
    const nextAccess = readAccessConfig({
      env: processEnv ?? env,
      envFile,
      envVars: loaded.vars,
      ...(options.allowCidrs === undefined ? {} : { allowCidrs: options.allowCidrs }),
    });
    const nextLevel = levelFromEnv(loaded.env);
    const nextMaxBytes = envPositiveInt(loaded.env[LOG_MAX_BYTES_ENV], LOG_MAX_BYTES_DEFAULT);
    const nextKeep = envPositiveInt(loaded.env[LOG_KEEP_ENV], LOG_KEEP_DEFAULT);

    // Phase 2 — apply, through the owners' own setters.
    accessState.set(nextAccess);
    if (nextAccess.invalid?.length > 0 && typeof logger === "function") {
      logger({ event: "allow_list_invalid", entries: nextAccess.invalid });
    }
    liveEnv = loaded.env;
    if (typeof logger?.setLevel === "function") {
      logger.setLevel(nextLevel.level);
      // Parity with a start: the raw process environment's bad value is
      // refused to the fallback, and said so, exactly like `createDaemonLogger`.
      if (!nextLevel.valid) {
        logger({ event: "log_level_invalid", value: nextLevel.raw, fallback: nextLevel.level });
      }
    }
    if (Array.isArray(logger?.sinks)) {
      for (const sink of logger.sinks) sink.setParams?.({ maxBytes: nextMaxBytes, keep: nextKeep });
    }
    labelGc.reconfigure(loaded.env);
  };

  const watchIntervalMs = options.configWatchIntervalMs ?? CONFIG_WATCH_INTERVAL_MS;
  const configWatch = envFile
    ? createConfigWatcher({
        file: envFile,
        // The same load a start performed — same path resolution, same
        // strictness. `main` passes the shape it loaded with (default vs
        // `--env-file`); a direct caller named the file explicitly.
        load: options.reloadEnv ?? (() => loadEnvFile({ flag: envFile, env: processEnv ?? env })),
        intervalMs: watchIntervalMs,
        apply: applyConfigReload,
        logger,
        // The diff baseline is the state a start applied, so the first reload
        // reports the keys that really changed since then.
        vars: envVars instanceof Map ? envVars : new Map(Object.entries(envVars ?? {})),
      })
    : { stop: () => {} };

  // The served credential lives in the data directory, not in `.env`; a hand
  // edit of that file takes the same path a rotate does — re-read, swap the
  // live token, keep the last known one on any failure. The token itself
  // never reaches the log.
  const tokenWatch = board.token
    ? watchFileChanges({
        file: board.token.file,
        intervalMs: watchIntervalMs,
        onChange: () => {
          let next = null;
          let failure = null;
          try {
            next = readToken(board.dataDir);
            if (next === null) {
              failure = {
                code: null,
                message: "the token file is gone; the board keeps accepting the last known credential",
              };
            }
          } catch (err) {
            failure = { code: err?.code ?? null, message: err?.message ?? String(err) };
          }
          if (failure !== null) {
            if (typeof logger === "function") {
              logger({
                event: "token_reload_failed",
                code: failure.code,
                message: failure.message,
                token_file: board.token.file,
              });
            }
            return;
          }
          if (next === surface.token) return; // a no-op touch of the file
          surface.token = next;
          if (typeof logger === "function") {
            logger({ event: "token_reloaded", token_file: board.token.file });
          }
        },
      })
    : { stop: () => {} };

  const staticHost = createStaticHost({
    root: options.staticDir === undefined || options.staticDir === null
      ? resolve(REPO_ROOT, STATIC_DIR_REL)
      : options.staticDir,
  });
  const events = {
    pollMs: options.eventsPollMs ?? SSE_POLL_MS,
    heartbeatMs: options.eventsHeartbeatMs ?? SSE_HEARTBEAT_MS,
    // TP-0344 — the declared bounds (values and reasons: `constants.mjs`,
    // `docs/events.md` §4.4). Every probe is injectable so a test can drive each
    // refusal over a real socket: no test can genuinely exhaust descriptors or
    // RSS. Defaults are the constants and the live process.
    maxStreams: options.eventsMaxStreams ?? SSE_MAX_CONCURRENT_STREAMS,
    maxFds: options.eventsMaxFds ?? TASKD_MAX_OPEN_FDS,
    maxRssBytes: options.eventsMaxRssBytes ?? TASKD_MAX_RSS_BYTES,
    streamMaxFrames: options.eventsStreamMaxFrames ?? SSE_STREAM_MAX_BUFFERED_FRAMES,
    streamMaxBytes: options.eventsStreamMaxBytes ?? SSE_STREAM_MAX_BUFFERED_BYTES,
    streamSlowMs: options.eventsStreamSlowMs ?? SSE_STREAM_SLOW_MS,
    openFds: options.openFdCount ?? countOpenFds,
    rss: options.rssUsage ?? (() => process.memoryUsage().rss),
  };
  /**
   * One structured record per over-limit **episode**, not per refused request: a
   * client retrying against a saturated board must not flood the log. Reset when
   * a stream is admitted again.
   */
  let streamLimitEpisode = false;
  /**
   * The SSE streams that are open right now.
   *
   * They are held here because shutdown has to end them *itself*: a stream is an
   * **active** request, so `server.close()` waits on it for as long as the
   * client cares to stay connected, and `closeIdleConnections()` will not touch
   * it. Without this set a signal was answered with a hang
   * (T-20261014-213238).
   */
  const streams = new Set();

  router.get("/health", () => {
    // The live read is deliberate: a cache that is up to one probe interval
    // stale would report a healthy database a moment after it went away.
    const health = healthProbe.check();
    return {
      status: "ok",
      stage: STAGE,
      version: VERSION,
      uptimeMs: Date.now() - startedAt,
      revision: health.revision,
      db: health.db,
      lastOkAt: health.lastOkAt,
      eventLoopLagMs: health.eventLoopLagMs,
    };
  });

  router.get("/meta", async () => ({
    version: VERSION,
    stage: STAGE,
    dbPath: board.dbPath,
    dataDir: board.dataDir,
    revision: currentRevision(board.db),
    migration: board.migration,
    schema: board.schema,
    // "能力" (§5.1): what this board can do, so a client can feature-detect
    // instead of probing.
    capabilities: {
      sse: true,
      events: "/api/v1/events",
      static_hosting: await staticHost.probe(),
      project_order: "weights-v1",
      // C-WEIGHT-1: the assignee task weight order is the **only** order of
      // `/tasks` and `/tasks/candidates`. A client probes this rather than
      // guessing whether `order_debug` does anything.
      task_order: TASK_ORDER_CAPABILITY,
      // G7 (T-20261014-212017-2/4): the attachment write surface — create, list
      // and remove — so a client feature-detects it instead of probing for a
      // 404. The bytes pair (`GET|PUT /attachments/:id/content`) predates it and
      // is what this capability's `upload_url` points at.
      attachments: true,
      allow_list: allowList.configured,
      // 0038/0002 — the acceptance vocabulary, stated once: one card word,
      // defaulting to `auto`. A client feature-detects the field instead of
      // assuming it.
      acceptance: ACCEPTANCE_CAPABILITY,
      // The effective SLA table (`GET /api/v1/sla` publishes the same values
      // with the alerts). A client feature-detects the configured thresholds
      // instead of assuming the defaults; an unreadable table reports `error`
      // here while the SLA read itself fails closed.
      sla: slaCapability(board),
    },
  }));

  registerApiRoutes(router, surface);

  const server = createServer((req, res) => {
    handle(req, res).catch((err) => {
      // A static asset or an SSE stream may already have written its head; an
      // error envelope cannot follow it, so end the response instead of throwing
      // a second time from inside the error path.
      if (res.headersSent || res.writableEnded) {
        try {
          res.end();
        } catch {
          /* already gone */
        }
        return;
      }
      const { status, payload, headers } = errorResponse(err);
      // One owner for `error`: only a failure the caller could not fix (a 5xx or
      // an unmapped throw) is logged here. A 4xx is the caller's error and the
      // command layer already marked the refusal; the `request` line carries the
      // status either way.
      if (typeof logger === "function" && status >= 500) {
        logger({
          event: "request_failed",
          level: "error",
          method: req.method ?? "GET",
          path: res[REQUEST_ID]?.path ?? null,
          status,
          request_id: res[REQUEST_ID]?.id ?? null,
          code: payload.error?.code ?? null,
          message: payload.error?.message ?? null,
        });
      }
      sendJson(res, status, payload, headers);
    });
  });

  // Explicit, not inherited: a stalled peer must not sit on a socket for
  // Node's silent defaults (see `HTTP_TIMEOUTS`).
  server.requestTimeout = HTTP_TIMEOUTS.requestTimeout;
  server.headersTimeout = HTTP_TIMEOUTS.headersTimeout;
  server.keepAliveTimeout = HTTP_TIMEOUTS.keepAliveTimeout;

  async function handle(req, res) {
    const url = new URL(req.url ?? "/", `http://${req.headers.host ?? `${host}`}`);
    const pathname = url.pathname.replace(/\/+$/, "") || "/";

    // One id per request, echoed to the client and carried into every command
    // record through `withLogContext`. An inbound id is believed only when it is
    // a bounded, separator-free token, so a client cannot smuggle a log line.
    const requestId = requestIdOf(req);
    // The **live** merged environment: a config reload replaced it, and the
    // next request must judge with the new values (an unnamed actor's
    // `TASKCTL_HUMAN` among them).
    const actor = actorFromRequest(req, liveEnv);
    if (typeof logger === "function") {
      const started = Date.now();
      res[REQUEST_ID] = { id: requestId, path: pathname };
      res.setHeader("x-request-id", requestId);
      let logged = false;
      const record = (aborted) => {
        if (logged) return;
        logged = true;
        logger({
          event: "request",
          // A liveness probe and a static asset are traffic, not signal.
          level: pathname === "/health" || !pathname.startsWith("/api/") ? "debug" : "info",
          method: req.method ?? "GET",
          path: pathname,
          status: res.statusCode,
          duration_ms: Date.now() - started,
          request_id: requestId,
          actor: `${actor.kind}:${actor.id}`,
          ...(aborted ? { aborted: true } : {}),
          ...(pathname === "/api/v1/events" ? { stream: "sse" } : {}),
        });
      };
      res.once("finish", () => record(false));
      // `close` without `finish` is a client that hung up mid-response.
      res.once("close", () => record(!res.writableEnded));
    }

    // One refusal for the whole request target: a malformed escape is the
    // caller's mistake wherever it sits, and answering it here keeps it out of
    // the 5xx path (and its error log) entirely. Deliberately after the logger
    // hook: the `request` line still records the 400.
    if (malformedPercentEncoding(url)) {
      throw new DomainError(ERROR_CODE.VALIDATION_FAILED, {
        message: "request target has malformed percent-encoding",
      });
    }

    // `/health` is deliberately unauthenticated: it is the liveness probe the
    // CLI's autostart polls, and it exposes nothing but "I am here".
    if (pathname === "/health") {
      sendJson(res, 200, { ok: true, data: router.match("GET", "/health").handler({}) });
      return;
    }

    const decision = authorizeRequest({
      req,
      url,
      // Read the **live** copy: a loopback rotate/save replaces `surface.token`
      // and this same process must accept the new credential immediately.
      token: surface.token,
      rotate: pathname === "/api/v1/token",
      // Both access verbs read or replace the bearer credential's policy, so
      // they are the owner's console, exactly like `token rotate`.
      loopbackOnly: pathname === "/api/v1/token" || pathname === "/api/v1/access",
      allowList,
    });
    if (!decision.ok) {
      sendJson(res, decision.status, decision.payload);
      return;
    }

    // Bytes in / bytes out: an attachment's content endpoint cannot use the JSON
    // envelope, so it is matched and handled before the router (see the module).
    const attachment = ATTACHMENT_CONTENT_PATH.exec(pathname);
    if (attachment !== null && (req.method === "GET" || req.method === "PUT")) {
      await withLogContext({ request_id: requestId, actor }, () =>
        handleAttachmentContent(req, res, board, safeDecode(attachment[1]), actor));
      return;
    }

    // The SSE stream owns its response for as long as the client stays connected;
    // it never returns a value for the envelope to wrap.
    if (pathname === "/api/v1/events" && req.method === "GET") {
      const after = revisionFromRequest(url, req);
      // An empty `?project=` is "no filter", matching the activity route's
      // empty `?task_id=`. An unknown project is a valid filter that matches
      // nothing — no project-name registry is consulted here either.
      const rawProject = url.searchParams.get("project");
      const project = rawProject === null || rawProject.trim() === "" ? null : rawProject;

      // TP-0344 — the admission bounds. A stream is one socket plus one buffer,
      // so the concurrent-stream, descriptor and memory ceilings all gate the
      // same moment. One record per episode; the process keeps serving.
      const refusal = streamAdmission({
        streams: streams.size,
        maxStreams: events.maxStreams,
        fds: events.openFds(),
        maxFds: events.maxFds,
        rss: events.rss(),
        maxRssBytes: events.maxRssBytes,
      });
      if (refusal !== null) {
        if (!streamLimitEpisode && typeof logger === "function") {
          logger({
            event: "sse_stream_limited",
            reason: refusal.reason,
            limit: refusal.limit,
            observed: refusal.observed,
            streams: streams.size,
            request_id: requestId,
          });
        }
        streamLimitEpisode = true;
        const { status, payload, headers } = errorResponse(
          new DomainError(ERROR_CODE.SSE_LIMIT_REACHED, { details: { ...refusal } }),
        );
        sendJson(res, status, payload, { ...headers, "retry-after": "5" });
        return;
      }
      streamLimitEpisode = false;

      const openedAt = Date.now();
      let closeLogged = false;
      const stream = openEventStream({
        res,
        board,
        after,
        project,
        pollMs: events.pollMs,
        heartbeatMs: events.heartbeatMs,
        maxBufferedFrames: events.streamMaxFrames,
        maxBufferedBytes: events.streamMaxBytes,
        slowMs: events.streamSlowMs,
        // The per-stream bound's one record. The engine closes the slow stream
        // itself; this is the server's only job left.
        onLimit: (limit) => {
          if (typeof logger !== "function") return;
          logger({
            event: "sse_stream_limited",
            reason: limit.reason,
            request_id: requestId,
            after,
            project,
            frames: limit.frames,
            bytes: limit.bytes,
            paused_ms: limit.pausedMs,
            max_frames: limit.maxFrames,
            max_bytes: limit.maxBytes,
            slow_ms: limit.slowMs,
          });
        },
        // Registered so `close()` can end it deliberately; forgotten by the
        // stream itself, whichever side ends it.
        onClose: () => {
          streams.delete(stream);
          // `close()` may be called more than once (the response's own `close`
          // re-enters it); the record is emitted once.
          if (closeLogged) return;
          closeLogged = true;
          // The `request` line records the end too, but without the stream's
          // own lifetime; this pairs with `sse_stream_opened`.
          if (typeof logger === "function") {
            logger({
              event: "sse_stream_closed",
              request_id: requestId,
              duration_ms: Date.now() - openedAt,
              after,
              project,
            });
          }
        },
        // A read failure must not become an unhandled exception in the poll
        // timer; the stream closes itself and the client reconnects.
        ...(typeof logger === "function"
          ? {
              onError: (err) =>
                logger({
                  event: "sse_stream_failed",
                  request_id: requestId,
                  code: err?.code ?? null,
                  message: err?.message ?? String(err),
                }),
            }
          : {}),
      });
      if (typeof logger === "function") {
        logger({
          event: "sse_stream_opened",
          request_id: requestId,
          after,
          project,
          poll_ms: events.pollMs,
          heartbeat_ms: events.heartbeatMs,
        });
      }
      streams.add(stream);
      // The response may have ended between `openEventStream` and this line (a
      // client that hung up at exactly the wrong moment); `close` is idempotent
      // and this is what keeps the set free of dead entries.
      if (res.writableEnded || res.destroyed) stream.close();
      return;
    }

    const route = router.match(req.method ?? "GET", pathname);
    if (route === null) {
      // Not an API route: it may be a static asset or an SPA deep link. Absence
      // of a build is normal — `serve` answers false and we fall through to 404.
      if ((req.method === "GET" || req.method === "HEAD") && !pathname.startsWith("/api/")) {
        const served = await staticHost.serve(res, pathname, req.method);
        if (served) return;
      }
      sendJson(res, 404, {
        ok: false,
        error: {
          code: ERROR_CODE.NOT_FOUND,
          message: `no route for ${req.method} ${pathname}`,
          http: 404,
          details: { method: req.method, path: pathname },
          hint: null,
        },
      });
      return;
    }

    const body = ["POST", "PATCH", "PUT", "DELETE"].includes(req.method ?? "")
      ? await readJsonBody(req)
      : {};

    const session = headerOf(req, "x-taskctl-session");
    const seg = headerOf(req, "x-taskctl-seg");
    // The ambient context is what lets a command logged deeper in the stack
    // carry `request_id` without every handler passing it down by hand.
    const data = await withLogContext({ request_id: requestId, actor, session, seg }, () =>
      route.handler({
        params: route.params,
        query: url.searchParams,
        body,
        actor,
        session,
        seg,
        board,
        token: surface.token,
      }),
    );
    sendJson(res, 200, { ok: true, data: data === undefined ? null : data });
  }

  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, host, () => {
      server.removeListener("error", reject);
      resolve(undefined);
    });
  });

  const address = server.address();
  const boundPort = typeof address === "object" && address !== null ? address.port : port;
  const url = boardUrl(host, boundPort);

  return {
    server,
    board,
    host,
    port: boundPort,
    url,
    /** The live token: a rotate through either owner verb is visible here at once. */
    get token() {
      return surface.token;
    },
    /** The label GC, exposed so a test can trigger a sweep without waiting out the timer. */
    labelGc,
    /** The startup container reconcile, exposed so a test can read what it did. */
    containerSweep,
    /** The dead-session reaper, exposed so a test can trigger a tick without waiting. */
    sessionReaper,
    /**
     * Stop the board.
     *
     * The order is the fix for T-20261014-213238. An SSE stream is an *active*
     * request: `server.close()` stops accepting new connections, but it settles
     * only when every socket is gone, and a stream has no reason to ever go —
     * so it is ended here, deliberately, before the server is asked to close.
     * The client is told why (`SSE_SHUTDOWN_EVENT`), which is what lets it
     * reconnect on a defined schedule rather than in a loop.
     *
     * The database is released last: a connection that was still in flight
     * during the close must not write to a closed board.
     */
    async close() {
      // The watchers go first: a change landing mid-close must not re-derive
      // against a closing board. The probe and the reaper read and write the
      // database; both must stop before the connection closes.
      configWatch.stop();
      tokenWatch.stop();
      healthProbe.stop();
      labelGc.stop();
      sessionReaper.stop();
      for (const stream of streams) stream.close("server_shutdown");
      streams.clear();
      await closeServer(server);
      board.close();
    },
  };
}

/**
 * How long `close()` waits for connections that are still *doing* something
 * before it destroys them. Well inside the 5 s a deploy allows a graceful stop.
 */
export const SHUTDOWN_GRACE_MS = 1_000;

/**
 * Close an HTTP server **with a bound**.
 *
 * Extracted from `createTaskd` because the rule is worth stating once: a signal
 * must never be answerable with a hang. `server.close()` stops *accepting* and
 * resolves once every socket is gone — but two kinds of socket never go on their
 * own, and neither is exotic:
 *
 *   * an **idle keep-alive** connection, which the peer sees no reason to end
 *     (`closeIdleConnections` retires it, once the responses just ended have
 *     been counted as idle rather than active);
 *   * an **in-flight response that is deliberately long-lived**, which is the
 *     SSE stream before the caller ended it — and any client that is simply
 *     slow.
 *
 * The second kind gets `graceMs` and is then destroyed (`closeAllConnections`),
 * so this promise always settles. A caller holding connections it wants ended
 * *gracefully* must end them before calling: this function's job is the bound,
 * not the courtesy.
 *
 * Timers are cleared on the way out whichever way the race went, so a fast close
 * leaves no handle behind to hold a process (or a test runner) open.
 *
 * @param {import('node:http').Server} server
 * @param {number} [graceMs]
 */
export async function closeServer(server, graceMs = SHUTDOWN_GRACE_MS) {
  let settled = false;
  const closed = new Promise((resolve) => {
    server.close(() => {
      settled = true;
      resolve();
    });
  });

  const timers = [];
  const wait = (ms) => new Promise((resolve) => { timers.push(setTimeout(resolve, ms)); });
  const bounded = (async () => {
    // A turn, so the responses the caller just ended are seen as idle.
    await wait(0);
    server.closeIdleConnections?.();
    if (settled) return;
    await wait(graceMs);
    if (settled) return;
    // Still connected after the grace: a client that will not hang up.
    server.closeAllConnections?.();
  })();

  try {
    await Promise.race([closed, bounded]);
  } finally {
    for (const timer of timers) clearTimeout(timer);
  }
}

/**
 * Percent-decode a path segment, tolerating a malformed escape.
 *
 * `decodeURIComponent` throws on `%zz`; a URL a client mangled is a 404, not a
 * 500, so the raw text is returned and fails the id lookup instead.
 */
/**
 * The `/meta` view of the acceptance vocabulary (0038/0002).
 *
 * It is a constant: there is no board-level policy and no project default to
 * read. The card stores its own word; an omitted one falls back to `auto`.
 */
const ACCEPTANCE_CAPABILITY = Object.freeze({
  modes: [...CARD_ACCEPTANCE_MODES],
  default: FALLBACK_CARD_ACCEPTANCE,
  card_field: "acceptance_mode",
});

/**
 * The `/meta` view of the SLA table.
 *
 * Read through the board's own resolver, so `/meta` reports exactly the table
 * `GET /api/v1/sla` would compute with (process env → install-root `.env` →
 * defaults), re-read per request. A malformed value reports `error` here
 * instead of failing the whole meta read; the SLA read is where it fails
 * closed.
 */
function slaCapability(board) {
  try {
    return slaConfigToWire(board.ctx.slaConfig());
  } catch (err) {
    // `/meta` still answers, so this is a degraded read, not a failed request:
    // a warn is the right weight, and without it the degradation is invisible.
    const logger = board.ctx?.logger;
    if (typeof logger === "function") {
      logger({
        event: "sla_config_invalid",
        level: "warn",
        code: err?.code ?? null,
        message: err?.message ?? String(err),
      });
    }
    return {
      version: 1,
      error: err?.code ?? ERROR_CODE.CONFIG_FILE_INVALID,
      message: err?.message ?? "invalid SLA configuration",
    };
  }
}

function safeDecode(segment) {
  try {
    return decodeURIComponent(segment);
  } catch {
    return segment;
  }
}

/**
 * Does the request target's percent-encoding fail to decode?
 *
 * `new URL` keeps `%ZZ` (and a syntactically valid but non-UTF-8 escape such
 * as `%E0%A4`) verbatim; the throw only surfaces later, in the router's
 * parameter decode, where it used to become a 500 and an error log. A target a
 * client mangled is the client's error: answer it once, before routing, as
 * `VALIDATION_FAILED` (400). Both halves are checked because `URLSearchParams`
 * silently tolerates what the path half throws on, so a guard that only
 * wrapped one decoder would leave the query string answering 200.
 */
function malformedPercentEncoding(url) {
  try {
    decodeURIComponent(url.pathname);
    decodeURIComponent(url.search);
    return false;
  } catch {
    return true;
  }
}

/** The GC period in ms: `0` disables it. `TASKD_LABEL_GC=off` is the env switch. */
export function labelGcIntervalMs(env, override) {
  if (Number.isFinite(override)) return Math.max(0, override);
  if (env[LABEL_GC_ENV] === LABEL_GC_OFF) return 0;
  return LABEL_GC_INTERVAL_MS;
}

/** The TTL in days; `TASKD_LABEL_TTL_DAYS` overrides the default (F1-C / §4.4). */
export function labelGcTtlDays(env, override) {
  if (Number.isFinite(override)) return override;
  const raw = env[LABEL_TTL_DAYS_ENV];
  if (raw === undefined || raw === "") return LABEL_TTL_DAYS_DEFAULT;
  const parsed = Number(raw);
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : LABEL_TTL_DAYS_DEFAULT;
}

/**
 * Run the container reconciler once, before the daemon starts serving.
 *
 * This is the backstop, not the trigger: the event hook in
 * `commands/rollup.mjs` drives both transitions. A sweep here is what makes a
 * missed event self-healing on restart (the profile the label GC established).
 * Like the GC, a failure is **logged, never fatal** — housekeeping must not
 * take the board down — and a sweep that finds nothing writes nothing.
 *
 * @param {{board: object, logger?: Function, options: object}} input
 * @returns {{ran: boolean, last: object|null}}
 */
export function startContainerSweep(input) {
  const { board, logger, options } = input;
  const enabled = options.containerSweep === undefined ? true : options.containerSweep !== false;
  const state = { ran: false, last: null };
  if (!enabled) return state;

  try {
    state.last = board.commands.reconcileContainers({});
    state.ran = true;
    const started = state.last.actions.filter((entry) => entry.action === "start").length;
    const closed = state.last.actions.filter((entry) => entry.action === "close").length;
    if ((started > 0 || closed > 0) && typeof logger === "function") {
      logger({ event: "container_sweep", scanned: state.last.scanned, started, closed });
    }
  } catch (err) {
    if (typeof logger === "function") {
      logger({
        event: "container_sweep_failed",
        code: err?.code ?? null,
        message: err?.message ?? String(err),
      });
    }
    state.last = { dryRun: false, scanned: 0, actions: [], failed: true };
  }
  return state;
}

/**
 * Run the label GC at startup and on a timer (ruling F1-C: default 24h, enabled
 * by default, timer `unref()`ed so it never holds the process open, interval
 * injectable so a test can disable or shorten it).
 *
 * The sweep is wrapped so a GC failure is **logged, never fatal**: housekeeping
 * must not take the board down. A sweep that collects nothing writes nothing, so
 * a fresh board costs one query and leaves no trace.
 *
 * @param {{board: object, env: NodeJS.ProcessEnv, logger?: Function, options: object}} input
 */
export function startLabelGc(input) {
  const { board, env, logger, options } = input;
  // On by default (F1-C). `TASKD_LABEL_GC=off` — or an explicit `gc: false` —
  // turns off *both* the startup sweep and the timer; `gcIntervalMs: 0` only
  // silences the timer while keeping the startup sweep.
  const enabled = options.gc === undefined ? env[LABEL_GC_ENV] !== LABEL_GC_OFF : options.gc !== false;
  const state = {
    enabled,
    intervalMs: enabled ? labelGcIntervalMs(env, options.gcIntervalMs) : 0,
    ttlDays: labelGcTtlDays(env, options.gcTtlDays),
    last: null,
    timer: null,
  };

  // Whether housekeeping is on, and on what schedule, is a startup fact an
  // operator should be able to read back without inferring it from silence.
  if (typeof logger === "function") {
    logger({
      event: enabled ? "label_gc_scheduled" : "label_gc_disabled",
      interval_ms: state.intervalMs,
      ttl_days: state.ttlDays,
    });
  }

  const stopTimer = () => {
    if (state.timer !== null) {
      clearInterval(state.timer);
      state.timer = null;
    }
  };

  const arm = () => {
    if (state.timer !== null || !state.enabled || !(state.intervalMs > 0)) return;
    state.timer = setInterval(run, state.intervalMs);
    // Unref'd like every housekeeping timer: never a reason to stay alive.
    if (typeof state.timer.unref === "function") state.timer.unref();
  };

  const run = () => {
    let result;
    try {
      result = board.commands.collectUnusedLabels({ ttlDays: state.ttlDays });
      if ((result.archived.length > 0 || result.mismatched.length > 0) && typeof logger === "function") {
        logger({
          // A log event (`docs/ops/observability.md` § event catalogue), not the
          // `label_gc` activity row `labels.mjs` writes — same word, another vocabulary.
          event: "label_gc",
          archived: result.archived.length,
          kept: result.kept,
          mismatched: result.mismatched.length,
        });
      }
    } catch (err) {
      // Never let the GC break the daemon (§4.4: "GC 失败绝不允许阻断").
      if (typeof logger === "function") {
        logger({ event: "label_gc_failed", code: err?.code ?? null, message: err?.message ?? String(err) });
      }
      result = { archived: [], kept: 0, mismatched: [], failed: true };
    }
    state.last = result;
    return result;
  };

  if (enabled) run();
  arm();

  return {
    get enabled() {
      return state.enabled;
    },
    get intervalMs() {
      return state.intervalMs;
    },
    get ttlDays() {
      return state.ttlDays;
    },
    run,
    /**
     * The config hot reload's seam (TP-0561): re-derive the schedule from a
     * freshly loaded environment and re-arm to match — the same values a
     * restart with that environment would derive. A start-time test override
     * (`options.gcIntervalMs`) is deliberately *not* honoured here: it is a
     * test seam, not configuration. A TTL-only change swaps silently (the
     * next sweep already uses it); a schedule change is re-announced with the
     * same `label_gc_scheduled`/`label_gc_disabled` records a start emits.
     *
     * @param {NodeJS.ProcessEnv} nextEnv
     * @returns {boolean} whether anything changed
     */
    reconfigure(nextEnv) {
      const nextEnabled = nextEnv[LABEL_GC_ENV] !== LABEL_GC_OFF;
      const nextIntervalMs = nextEnabled ? labelGcIntervalMs(nextEnv) : 0;
      const nextTtlDays = labelGcTtlDays(nextEnv);
      if (
        nextEnabled === state.enabled
        && nextIntervalMs === state.intervalMs
        && nextTtlDays === state.ttlDays
      ) return false;
      const rescheduled = nextEnabled !== state.enabled || nextIntervalMs !== state.intervalMs;
      state.enabled = nextEnabled;
      state.intervalMs = nextIntervalMs;
      state.ttlDays = nextTtlDays;
      stopTimer();
      arm();
      if (rescheduled && typeof logger === "function") {
        logger({
          event: nextEnabled ? "label_gc_scheduled" : "label_gc_disabled",
          interval_ms: nextIntervalMs,
          ttl_days: nextTtlDays,
        });
      }
      return true;
    },
    get last() {
      return state.last;
    },
    /** Is a timer armed? (`close()` answers false afterwards.) */
    get running() {
      return state.timer !== null;
    },
    stop() {
      stopTimer();
    },
  };
}

/**
 * Close `running` session rows whose process is gone, on a timer (ADR 0035).
 *
 * Every other session edge has a writer: the loop registers, closes and
 * reconciles its own rows. The gap is the one where the writer is already dead
 * — a pool killed with `SIGKILL`, a board write that failed — and the row stays
 * `running` after its process is gone, so the card keeps showing Live. The
 * board is still standing, so it announces the death: `reapDeadSessions` closes
 * the row as `failed` through the ordinary command, and the existing SSE cursor
 * carries the `session_closed` frame to every client with no client change.
 *
 * The judgment is the display's own (`isSessionLive`: pid + start token), so a
 * reused pid is not live and the reaper does not spare it. A failure is
 * **logged, never fatal** — housekeeping must not take the board down — and the
 * next tick retries; a tick that closes nothing writes nothing.
 *
 * No startup sweep: the first tick is one interval away, inside the recorded
 * upper bound (30 s grace + 15 s scan + the client's 250 ms debounce), and the
 * start path stays write-free. `intervalMs: 0` keeps `run` available without a
 * timer (tests), exactly like the label GC.
 *
 * @param {{board: object, logger?: Function, options: object}} input
 */
export function startSessionReaper(input) {
  const { board, logger, options } = input;
  const enabled = options.sessionReaper === undefined ? true : options.sessionReaper !== false;
  const intervalMs = !enabled
    ? 0
    : Number.isFinite(options.sessionReapIntervalMs)
      ? Math.max(0, options.sessionReapIntervalMs)
      : SESSION_REAP_INTERVAL_MS;
  const graceMs = Number.isFinite(options.sessionReapGraceMs)
    ? Math.max(0, options.sessionReapGraceMs)
    : SESSION_REAP_GRACE_MS;
  const state = { last: null, timer: null };

  // The schedule is a startup fact an operator can read back without inferring
  // it from silence.
  if (typeof logger === "function") {
    logger({
      event: enabled ? "session_reaper_scheduled" : "session_reaper_disabled",
      interval_ms: intervalMs,
      grace_ms: graceMs,
    });
  }

  const run = () => {
    let result;
    try {
      result = board.commands.reapDeadSessions({ graceMs });
      if (result.reaped.length > 0 && typeof logger === "function") {
        logger({
          event: "session_reaped",
          scanned: result.scanned,
          reaped: result.reaped.length,
          status: SESSION_STATUS.FAILED,
        });
      }
    } catch (err) {
      // Never let housekeeping break the daemon; the next tick retries.
      if (typeof logger === "function") {
        logger({
          event: "session_reaper_failed",
          level: "error",
          code: err?.code ?? null,
          message: err?.message ?? String(err),
        });
      }
      result = { scanned: 0, reaped: [], failed: true };
    }
    state.last = result;
    return result;
  };

  if (enabled && intervalMs > 0) {
    state.timer = setInterval(run, intervalMs);
    // Unref'd like the label GC: a timer must never hold the process open.
    if (typeof state.timer.unref === "function") state.timer.unref();
  }

  return {
    enabled,
    intervalMs,
    graceMs,
    run,
    get last() {
      return state.last;
    },
    /** Is a timer armed? (`close()` answers false afterwards.) */
    get running() {
      return state.timer !== null;
    },
    stop() {
      if (state.timer !== null) {
        clearInterval(state.timer);
        state.timer = null;
      }
    },
  };
}

/**
 * The URL a client should use for a board listening on `host`.
 *
 * A wildcard bind is not an address anybody can dial, so it is reported as
 * loopback; an IPv6 literal needs brackets or the port reads as part of it.
 * Pure, and exported because both rules are worth a test each.
 *
 * @param {string} host @param {number} port
 */
export function boardUrl(host, port) {
  const dialable = host === "0.0.0.0" || host === "::" ? "127.0.0.1" : host;
  return `http://${dialable.includes(":") ? `[${dialable}]` : dialable}:${port}`;
}
