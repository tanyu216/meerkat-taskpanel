/**
 * LLM routing rules & per-platform model catalog routes (0017 / ADR 0055).
 *
 *   * `GET  /api/v1/llm-routing`        — rules, models_by_kind, limits
 *   * `PUT  /api/v1/llm-routing`        — atomic whole-table rules rewrite (rank 0..N-1)
 *   * `POST /api/v1/llm-routing/models` — idempotent per-platform model catalog sync
 *
 * All three use standard board Bearer Token authorization (D4: not loopback-only;
 * no secrets travel on the wire). Writes append one `llm_routing.updated` activity
 * in the same transaction so connected SSE clients observe the update.
 */

import {
  LLM_MODEL_ACTOR_KINDS,
  LLM_MODEL_SOURCES,
  LLM_ROUTING_TARGET_KINDS,
} from "../../core/index.mjs";
import { llmRoutingToWire } from "../../foundation/wire.mjs";
import { arr, bool, oneOf, REQUEST, shape, str } from "../requests.mjs";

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
}
