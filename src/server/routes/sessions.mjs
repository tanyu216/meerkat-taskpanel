/**
 * Agent-session routes — "which conversation was working on this card" (§4.1).
 *
 * The session id is deterministic from `(task, owner, seg)` (`shared/ids.mjs`),
 * so a resumed conversation keeps its id without a lookup; the CLI derives it
 * when `--session-id` is omitted.
 */

import { sessionToWire } from "../../foundation/wire.mjs";
import { ROLE_SKILL_SOURCES, TOKEN_SOURCES } from "../../core/index.mjs";
import { arr, int, intOrUndefined, obj, oneOf, REQUEST, shape, str } from "../requests.mjs";
import { resolveTask, sessionsWire } from "../task-view.mjs";

// Declared request schemas, frozen by the contract snapshot (`routes[].request`)
// — see `src/server/requests.mjs` for the vocabulary.

/**
 * TP-0416 — the telemetry snapshot both session writes accept (plan §7.2).
 *
 * One nested object, never a flat spray of body fields: the loop sends the
 * values it observed together, and `session set` / `session close` share the
 * shape so a snapshot can be written at either boundary. Every member is
 * optional — an omitted one keeps the recorded value (0013's merge rule).
 */
const TELEMETRY_BODY = shape({
  usage_session: str(),
  model: str(),
  models: arr(str()),
  role_skill: str(),
  role_skill_source: oneOf(ROLE_SKILL_SOURCES),
  skills: arr(obj()),
  tokens_input: int(),
  tokens_output: int(),
  tokens_cache_read: int(),
  tokens_cache_write: int(),
  cost_usd: { type: "number" },
  started_at: str(),
  active_ms: int(),
  last_turn_ms: int(),
  turns: int(),
  token_source: oneOf(TOKEN_SOURCES),
  runtime_version: str(),
});

/** `POST /api/v1/tasks/:ref/sessions` — register (or resume) a conversation. */
const REGISTER_BODY = shape({
  seg: str(),
  owner: str(),
  owner_kind: str(),
  session_id: str(),
  phase: str(),
  pid: int(),
  status: REQUEST.sessionStatus,
  goal: str(),
  meta: obj(),
  telemetry: TELEMETRY_BODY,
});

/**
 * `POST /api/v1/tasks/:ref/sessions/:sessionId/close` — `status` defaults to
 * `closed`. `meta` is the close's metadata merge (TP-0611 — the settle
 * analytics ride here); an omitted object keeps the recorded keys.
 */
const CLOSE_BODY = shape({ status: REQUEST.sessionStatus, meta: obj(), telemetry: TELEMETRY_BODY });

/** `POST /api/v1/tasks/:ref/sessions/close` — close by the natural key. */
const CLOSE_BY_KEY_BODY = shape({
  seg: str(),
  owner: str(),
  owner_kind: str(),
  status: REQUEST.sessionStatus,
  meta: obj(),
  telemetry: TELEMETRY_BODY,
});

/** `GET /api/v1/sessions` — the board-wide read; at least one filter is required. */
const LIST_QUERY = shape({
  owner: str(),
  owner_kind: str(),
  status: REQUEST.sessionStatus,
  limit: str(),
});

/** @param {object} router @param {{board: object}} surface */
export function registerSessionRoutes(router, surface) {
  const { commands, repos } = surface.board;

  router.get("/api/v1/sessions", ({ query }) => {
    const sessions = commands.listSessions({
      ...(query.get("owner") === null ? {} : { owner: query.get("owner") }),
      ...(query.get("owner_kind") === null ? {} : { ownerKind: query.get("owner_kind") }),
      ...(query.get("status") === null ? {} : { status: query.get("status") }),
      ...(intOrUndefined(query.get("limit")) === undefined ? {} : { limit: intOrUndefined(query.get("limit")) }),
    });
    return { sessions: sessions.map(sessionToWire) };
  }, { query: LIST_QUERY });

  router.get("/api/v1/tasks/:ref/sessions", ({ params }) => {
    const task = resolveTask(repos, params.ref);
    return { sessions: sessionsWire(repos, task.id) };
  });

  router.post("/api/v1/tasks/:ref/sessions", ({ params, body, actor, session, seg }) => {
    const task = resolveTask(repos, params.ref);
    const registered = commands.registerSession({
      taskId: task.id,
      seg: body.seg ?? seg,
      owner: body.owner,
      ownerKind: body.owner_kind,
      sessionId: body.session_id ?? session,
      phase: body.phase,
      pid: body.pid,
      status: body.status,
      goal: body.goal,
      meta: body.meta,
      telemetry: body.telemetry,
      actor,
    });
    return { session: sessionToWire(registered) };
  }, { body: REGISTER_BODY });

  router.post("/api/v1/tasks/:ref/sessions/close", ({ params, body, actor }) => {
    const task = resolveTask(repos, params.ref);
    const closed = commands.closeSession({
      taskId: task.id,
      seg: body.seg,
      owner: body.owner ?? actor?.id,
      ownerKind: body.owner_kind,
      status: body.status,
      meta: body.meta,
      telemetry: body.telemetry,
      actor,
    });
    return { session: sessionToWire(closed) };
  }, { body: CLOSE_BY_KEY_BODY });

  router.post("/api/v1/tasks/:ref/sessions/:sessionId/close", ({ params, body, actor }) => {
    resolveTask(repos, params.ref);
    const closed = commands.closeSession({
      sessionId: params.sessionId,
      status: body.status,
      meta: body.meta,
      telemetry: body.telemetry,
      actor,
    });
    return { session: sessionToWire(closed) };
  }, { body: CLOSE_BODY });
}
