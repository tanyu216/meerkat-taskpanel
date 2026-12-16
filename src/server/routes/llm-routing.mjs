/**
 * LLM routing rules, per-platform model catalog, and one-click bootstrap
 * routes (0017 / 0018 / ADR 0055 / TP-0751).
 *
 *   * `GET  /api/v1/llm-routing`                      — rules, models_by_kind, limits, latest bootstrap
 *   * `PUT  /api/v1/llm-routing`                      — atomic whole-table rules rewrite (rank 0..N-1)
 *   * `POST /api/v1/llm-routing/models`               — idempotent per-platform model catalog sync
 *   * `POST /api/v1/llm-routing/bootstrap`            — trigger single-flight empty-table bootstrap
 *   * `GET  /api/v1/llm-routing/bootstraps`           — list bootstrap requests (supervisor queue)
 *   * `POST /api/v1/llm-routing/bootstrap/:id/complete` — CAS settle & write generated rules
 *   * `POST /api/v1/llm-routing/bootstrap/:id/fail`     — settle failed with reason
 *   * `POST /api/v1/llm-routing/bootstrap/:id/cancel`   — cancel a pending bootstrap request
 *
 * All routes use standard board Bearer Token authorization (D4: not loopback-only;
 * no secrets travel on the wire). Writes append activity rows in the same
 * transaction so connected SSE clients and supervisors observe updates atomically.
 */

import {
  LLM_MODEL_ACTOR_KINDS,
  LLM_MODEL_SOURCES,
  LLM_ROUTING_BOOTSTRAP_LANGS,
  LLM_ROUTING_BOOTSTRAP_STATUSES,
  LLM_ROUTING_TARGET_KINDS,
} from "../../core/index.mjs";
import { llmRoutingBootstrapToWire, llmRoutingToWire } from "../../foundation/wire.mjs";
import { arr, bool, intOrUndefined, oneOf, REQUEST, shape, str } from "../requests.mjs";

const GET_QUERY = shape({
  actor_kind: oneOf(LLM_MODEL_ACTOR_KINDS),
});

const RULE_BODY = shape(
  {
    id: str(),
    enabled: bool(),
    name: str(),
    match_roles: arr(str()),
    match_kinds: arr(REQUEST.taskKind),
    match_labels: arr(str()),
    condition_prompt: str(),
    target_actor_kind: oneOf(LLM_ROUTING_TARGET_KINDS),
    target_model: str(),
  },
  ["target_model"],
);

const SET_RULES_BODY = shape({ rules: arr(RULE_BODY) }, ["rules"]);

const MODEL_BODY = shape(
  {
    actor_kind: oneOf(LLM_MODEL_ACTOR_KINDS),
    model_id: str(),
    display_name: str(),
    is_default: bool(),
    source: oneOf(LLM_MODEL_SOURCES),
    available: bool(),
  },
  ["model_id", "source"],
);

const SYNC_MODELS_BODY = shape(
  {
    actor_kind: oneOf(LLM_MODEL_ACTOR_KINDS),
    models: arr(MODEL_BODY),
  },
  ["models"],
);

const CREATE_BOOTSTRAP_BODY = shape({
  lang: oneOf(LLM_ROUTING_BOOTSTRAP_LANGS),
});

const LIST_BOOTSTRAPS_QUERY = shape({
  status: oneOf(LLM_ROUTING_BOOTSTRAP_STATUSES),
  limit: str(),
});

const COMPLETE_BOOTSTRAP_BODY = shape({ rules: arr(RULE_BODY) }, ["rules"]);
const FAIL_BOOTSTRAP_BODY = shape({ reason: str() }, ["reason"]);

/** @param {object} router @param {{board: object}} surface */
export function registerLlmRoutingRoutes(router, surface) {
  const { commands } = surface.board;

  router.get(
    "/api/v1/llm-routing",
    ({ query }) => {
      const actorKind = query.get("actor_kind");
      const snapshot = commands.getLlmRouting({
        ...(actorKind === null || actorKind === "" ? {} : { actorKind }),
      });
      return llmRoutingToWire(snapshot);
    },
    { query: GET_QUERY },
  );

  router.put(
    "/api/v1/llm-routing",
    ({ body, actor }) => {
      const saved = commands.setLlmRoutingRules({
        rules: body.rules,
        actor,
      });
      return llmRoutingToWire(saved);
    },
    { body: SET_RULES_BODY },
  );

  router.post(
    "/api/v1/llm-routing/models",
    ({ body, actor }) => {
      const synced = commands.syncLlmKindModels({
        actorKind: body.actor_kind,
        models: body.models,
        actor,
      });
      return {
        changed: synced.changed,
        ...llmRoutingToWire(synced),
      };
    },
    { body: SYNC_MODELS_BODY },
  );

  router.post(
    "/api/v1/llm-routing/bootstrap",
    ({ body, actor }) => {
      const res = commands.createLlmRoutingBootstrap({
        lang: body.lang,
        actor,
      });
      return {
        created: res.created,
        bootstrap: llmRoutingBootstrapToWire(res.bootstrap),
      };
    },
    { body: CREATE_BOOTSTRAP_BODY },
  );

  router.get(
    "/api/v1/llm-routing/bootstraps",
    ({ query }) => {
      const bootstraps = commands
        .listLlmRoutingBootstraps({
          status: query.get("status"),
          limit: intOrUndefined(query.get("limit")),
        })
        .map(llmRoutingBootstrapToWire);
      return { bootstraps };
    },
    { query: LIST_BOOTSTRAPS_QUERY },
  );

  router.post(
    "/api/v1/llm-routing/bootstrap/:id/complete",
    ({ params, body, actor }) => {
      const settled = commands.completeLlmRoutingBootstrap({
        id: params.id,
        rules: body.rules,
        actor,
      });
      return llmRoutingToWire(settled);
    },
    { body: COMPLETE_BOOTSTRAP_BODY },
  );

  router.post(
    "/api/v1/llm-routing/bootstrap/:id/fail",
    ({ params, body, actor }) => {
      const settled = commands.failLlmRoutingBootstrap({
        id: params.id,
        reason: body.reason,
        actor,
      });
      return {
        bootstrap: llmRoutingBootstrapToWire(settled.bootstrap),
      };
    },
    { body: FAIL_BOOTSTRAP_BODY },
  );

  router.post("/api/v1/llm-routing/bootstrap/:id/cancel", ({ params, actor }) => {
    const settled = commands.cancelLlmRoutingBootstrap({
      id: params.id,
      actor,
    });
    return {
      bootstrap: llmRoutingBootstrapToWire(settled.bootstrap),
    };
  });
}
