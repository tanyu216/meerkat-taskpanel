/**
 * LLM routing rules & per-platform model catalog — pure foundation primitives (ADR 0055).
 *
 * Pure: no `node:` builtins, no I/O, no clock. Shared by both `src/core/domain/`
 * (re-exported for domain/HTTP/CLI callers) and `src/orchestrator/` (which may
 * import only `src/foundation/**`, TS-10).
 */

import {
  LLM_MODEL_ACTOR_KINDS,
  LLM_MODEL_SOURCE,
  LLM_MODEL_SOURCES,
  LLM_ROUTING_BOOTSTRAP_LANG,
  LLM_ROUTING_BOOTSTRAP_LANGS,
  LLM_ROUTING_BOOTSTRAP_STATUS,
  LLM_ROUTING_BOOTSTRAP_STATUSES,
  LLM_ROUTING_TARGET_AUTO,
  LLM_ROUTING_TARGET_KINDS,
} from "./board-vocabulary.mjs";

export {
  LLM_MODEL_ACTOR_KINDS,
  LLM_MODEL_SOURCE,
  LLM_MODEL_SOURCES,
  LLM_ROUTING_BOOTSTRAP_LANG,
  LLM_ROUTING_BOOTSTRAP_LANGS,
  LLM_ROUTING_BOOTSTRAP_STATUS,
  LLM_ROUTING_BOOTSTRAP_STATUSES,
  LLM_ROUTING_TARGET_AUTO,
  LLM_ROUTING_TARGET_KINDS,
};

/** Hard ceiling on stored routing rules (enforced in core and SQLite `tr_llm_routing_rules_limit`). */
export const LLM_ROUTING_MAX_RULES = 64;
/** Maximum length of a rule's display name (`llm_routing_rules.name`). */
export const LLM_ROUTING_MAX_NAME_CHARS = 80;
/** Maximum length of a natural-language condition (`llm_routing_rules.condition_prompt`). */
export const LLM_ROUTING_MAX_CONDITION_CHARS = 1000;
/** Maximum length of a model identifier (`agent_kind_models.model_id`, `target_model`, `requested_model`). */
export const LLM_ROUTING_MAX_MODEL_ID_CHARS = 128;
/** Maximum length of a model's display name (`agent_kind_models.display_name`). */
export const LLM_ROUTING_MAX_DISPLAY_NAME_CHARS = 128;
/** Maximum length of a rule id (`llm_routing_rules.id`). */
export const LLM_ROUTING_MAX_RULE_ID_CHARS = 64;
/** Maximum length of `agent_sessions.routing_reason`. */
export const LLM_ROUTING_MAX_REASON_CHARS = 1000;
/** Hard timeout for the zero-tool primary-agent bootstrap synthesis session (TP-0751). */
export const LLM_ROUTING_BOOTSTRAP_TIMEOUT_MS = 45_000;
/** Maximum number of generated rules accepted from a single bootstrap synthesis (3–8 recommended). */
export const LLM_ROUTING_BOOTSTRAP_MAX_RULES = 8;
/** Maximum length of `llm_routing_bootstraps.last_error`. */
export const LLM_ROUTING_BOOTSTRAP_MAX_ERROR_CHARS = 1000;

/** Published limits object returned on `GET|PUT /api/v1/llm-routing`. */
export const LLM_ROUTING_LIMITS = Object.freeze({
  max_rules: LLM_ROUTING_MAX_RULES,
  max_condition_chars: LLM_ROUTING_MAX_CONDITION_CHARS,
});

/** Per-platform CLI model discovery hard timeout (ADR 0055 §4.1). */
export const MODEL_PROBE_TIMEOUT_MS = 5_000;
/** Hard timeout for `antigravity` ACP model discovery (boots `agy acp --stdio` + language server). */
export const ANTIGRAVITY_MODEL_PROBE_TIMEOUT_MS = 20_000;
/** Batched primary-agent semantic routing fail-soft hard timeout (ADR 0055 D2 / §3.2). */
export const SEMANTIC_ROUTER_TIMEOUT_MS = 20_000;

/**
 * Resolve the default CLI model-discovery hard timeout (ms) for `kind`.
 * `antigravity` receives `ANTIGRAVITY_MODEL_PROBE_TIMEOUT_MS` (20 s); all other
 * platforms stay at `MODEL_PROBE_TIMEOUT_MS` (5 s).
 *
 * @param {unknown} kind
 * @returns {number}
 */
export function modelProbeTimeoutMs(kind) {
  return String(kind ?? "").trim() === "antigravity"
    ? ANTIGRAVITY_MODEL_PROBE_TIMEOUT_MS
    : MODEL_PROBE_TIMEOUT_MS;
}
/** Bounded LRU capacity for `<stateDir>/llm-routes.cache.json` (ADR 0055 §3.2). */
export const ROUTE_CACHE_MAX_ENTRIES = 512;
/** Maximum characters of card description included in a semantic-router Card Digest. */
export const CARD_DIGEST_MAX_DESCRIPTION_CHARS = 1_500;
/** Maximum characters of card acceptance included in a semantic-router Card Digest. */
export const CARD_DIGEST_MAX_ACCEPTANCE_CHARS = 1_500;

/** Official stable Claude Code model aliases (fallback baseline when no CLI probe exists). */
export const CLAUDE_BUILTIN_MODELS = Object.freeze([
  Object.freeze({ model_id: "opus", display_name: "Claude Opus (alias)", source: LLM_MODEL_SOURCE.BUILTIN }),
  Object.freeze({ model_id: "sonnet", display_name: "Claude Sonnet (alias)", source: LLM_MODEL_SOURCE.BUILTIN }),
  Object.freeze({ model_id: "haiku", display_name: "Claude Haiku (alias)", source: LLM_MODEL_SOURCE.BUILTIN }),
  Object.freeze({ model_id: "opusplan", display_name: "Claude OpusPlan (alias)", source: LLM_MODEL_SOURCE.BUILTIN }),
]);

/**
 * Valid model identifier pattern (ADR 0055 §1).
 * Leading character is alphanumeric — a leading `-` is rejected to block CLI
 * argument injection before any value reaches SQLite or an adapter's argv.
 */
export const LLM_MODEL_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:/@-]{0,127}$/;

/**
 * True iff `value` is a safe, valid model identifier (`1..128` chars,
 * matching `LLM_MODEL_ID_PATTERN` and not starting with `-`).
 *
 * @param {unknown} value
 * @returns {boolean}
 */
export function isValidModelId(value) {
  if (typeof value !== "string") return false;
  if (value.length === 0 || value.length > LLM_ROUTING_MAX_MODEL_ID_CHARS) return false;
  if (value.startsWith("-")) return false;
  return LLM_MODEL_ID_PATTERN.test(value);
}

/**
 * Compute feasible carriers in platform preference order:
 * `Carriers = AvailableKinds ∩ Role.installedOn (∩ concrete card.assignee_kind)`.
 *
 * Preserves the caller's `availableKinds` ordering (`effectiveKindOrder` filtered
 * to online platforms). Never admits an uninstalled or offline platform.
 *
 * @param {{
 *   installedOn?: readonly string[],
 *   availableKinds?: readonly string[],
 *   assigneeKind?: string|null,
 * }} [input]
 * @returns {string[]}
 */
export function computeFeasibleCarriers(input = {}) {
  const available = Array.isArray(input.availableKinds) ? input.availableKinds : [];
  const installed = new Set(
    (Array.isArray(input.installedOn) ? input.installedOn : [])
      .map((kind) => String(kind ?? "").trim())
      .filter((kind) => LLM_MODEL_ACTOR_KINDS.includes(kind)),
  );
  const rawPinned = typeof input.assigneeKind === "string" ? input.assigneeKind.trim() : "";
  const pinned = LLM_MODEL_ACTOR_KINDS.includes(rawPinned) ? rawPinned : null;

  const seen = new Set();
  const carriers = [];
  for (const rawKind of available) {
    const kind = String(rawKind ?? "").trim();
    if (!LLM_MODEL_ACTOR_KINDS.includes(kind) || seen.has(kind)) continue;
    seen.add(kind);
    if (!installed.has(kind)) continue;
    if (pinned !== null && kind !== pinned) continue;
    carriers.push(kind);
  }
  return carriers;
}

/** True iff `list` contains an available model entry matching `modelId`. */
function catalogHasModel(list, modelId) {
  if (!Array.isArray(list)) return false;
  return list.some((entry) => {
    const id = entry?.modelId ?? entry?.model_id;
    const available = entry?.available !== false && entry?.available !== 0;
    return id === modelId && available;
  });
}

/** True iff `list` explicitly records `modelId` as unavailable (`available: false`). */
function catalogMarksModelUnavailable(list, modelId) {
  if (!Array.isArray(list) || catalogHasModel(list, modelId)) return false;
  return list.some((entry) => {
    const id = entry?.modelId ?? entry?.model_id;
    const available = entry?.available !== false && entry?.available !== 0;
    return id === modelId && !available;
  });
}

/** True iff `list` is non-empty and every entry is marked unavailable (`available: false`). */
function catalogAllModelsUnavailable(list) {
  if (!Array.isArray(list) || list.length === 0) return false;
  return list.every((entry) => entry?.available === false || entry?.available === 0);
}

/** True iff `list` carries authoritative live `cli_probe` entries. */
function catalogIsAuthoritativeProbe(list) {
  if (!Array.isArray(list) || list.length === 0) return false;
  return list.some((entry) => entry?.source === LLM_MODEL_SOURCE.CLI_PROBE);
}

/**
 * Deterministic, pure availability signature for `modelsByKind` across `carriers`.
 * Included in Gate 4 route cache keys so any model availability change (offline,
 * removed, or switched provider) invalidates stale cached routing decisions.
 *
 * @param {Record<string, readonly object[]>|null|undefined} modelsByKind
 * @param {readonly string[]} [carriers]
 * @returns {Record<string, string[]>|null}
 */
export function catalogAvailabilitySignature(modelsByKind, carriers = LLM_MODEL_ACTOR_KINDS) {
  if (modelsByKind === null || modelsByKind === undefined || typeof modelsByKind !== "object") {
    return null;
  }
  const kinds = Array.isArray(carriers) ? carriers : LLM_MODEL_ACTOR_KINDS;
  const sig = {};
  for (const kind of kinds) {
    const list = modelsByKind[kind];
    if (!Array.isArray(list)) continue;
    const entries = [];
    for (const item of list) {
      const id = String(item?.modelId ?? item?.model_id ?? "").trim();
      if (id === "") continue;
      const available = item?.available !== false && item?.available !== 0 ? "1" : "0";
      const source = typeof item?.source === "string" ? item.source : "";
      entries.push(`${id}:${available}:${source}`);
    }
    entries.sort();
    sig[kind] = entries;
  }
  return sig;
}

/**
 * Resolve a rule's `(targetActorKind, targetModel)` against feasible `carriers`
 * and an optional `modelsByKind` catalog.
 *
 * Rejects offline platforms, models explicitly marked `available: false`,
 * platforms whose entire catalog is marked unavailable, and targets absent from
 * an authoritative `cli_probe` catalog — while preserving custom gateway models
 * entered on `auto` / config-based platforms.
 *
 * @param {object} rule
 * @param {readonly string[]} carriers
 * @param {Record<string, readonly object[]>|null} [modelsByKind]
 * @returns {string|null}
 */
export function resolveRuleTargetKind(rule, carriers, modelsByKind = null) {
  if (!Array.isArray(carriers) || carriers.length === 0) return null;
  const targetKind = rule.targetActorKind ?? rule.target_actor_kind ?? LLM_ROUTING_TARGET_AUTO;
  const targetModel = rule.targetModel ?? rule.target_model;
  const hasCatalog = modelsByKind !== null && typeof modelsByKind === "object";

  if (targetKind !== LLM_ROUTING_TARGET_AUTO) {
    if (!carriers.includes(targetKind)) return null;
    if (hasCatalog) {
      const list = modelsByKind[targetKind];
      if (catalogMarksModelUnavailable(list, targetModel)) return null;
      if (catalogAllModelsUnavailable(list)) return null;
      if (catalogIsAuthoritativeProbe(list) && !catalogHasModel(list, targetModel)) return null;
    }
    return targetKind;
  }

  if (hasCatalog) {
    for (const kind of carriers) {
      if (catalogHasModel(modelsByKind[kind], targetModel)) return kind;
    }
    const knownElsewhere = Object.entries(modelsByKind).some(
      ([kind, list]) => !carriers.includes(kind) && catalogHasModel(list, targetModel),
    );
    if (knownElsewhere) return null;
    const explicitlyUnavailableAnywhere = Object.values(modelsByKind).some((list) =>
      catalogMarksModelUnavailable(list, targetModel),
    );
    if (explicitlyUnavailableAnywhere) return null;
    const allCarriersClosed = carriers.every((kind) => {
      const list = modelsByKind[kind];
      return catalogAllModelsUnavailable(list) || catalogIsAuthoritativeProbe(list);
    });
    if (allCarriersClosed) return null;
  }
  return carriers[0];
}

/**
 * Identify enabled routing rules whose target platform or target model is
 * currently offline, explicitly unavailable, or absent from the latest
 * populated model catalog. Pure diagnostic: never mutates or deletes rules.
 *
 * @param {{
 *   rules?: readonly object[],
 *   modelsByKind?: Record<string, readonly object[]>|null,
 *   availableKinds?: Iterable<string>|null,
 * }} [input]
 * @returns {Array<{ruleId: string, ruleName: string, targetActorKind: string, targetModel: string, reason: "platform_unavailable"|"model_unavailable"|"model_not_in_catalog"}>}
 */
export function findUnavailableRoutingRules(input = {}) {
  const rules = Array.isArray(input.rules) ? input.rules : [];
  const modelsByKind =
    input.modelsByKind !== null && typeof input.modelsByKind === "object"
      ? input.modelsByKind
      : null;
  const availableSet =
    input.availableKinds !== null && input.availableKinds !== undefined
      ? new Set([...input.availableKinds].map((k) => String(k ?? "").trim()).filter(Boolean))
      : null;
  const onlineKinds =
    availableSet !== null
      ? LLM_MODEL_ACTOR_KINDS.filter((kind) => availableSet.has(kind))
      : [...LLM_MODEL_ACTOR_KINDS];

  const warnings = [];
  for (const raw of rules) {
    if (raw === null || typeof raw !== "object") continue;
    if (raw.enabled === false || raw.enabled === 0) continue;
    const ruleId = String(raw.id ?? "").trim();
    const ruleName = String(raw.name ?? "").trim();
    const targetKind = String(
      raw.targetActorKind ?? raw.target_actor_kind ?? LLM_ROUTING_TARGET_AUTO,
    ).trim();
    const targetModel = String(raw.targetModel ?? raw.target_model ?? "").trim();
    if (targetModel === "") continue;

    if (targetKind !== LLM_ROUTING_TARGET_AUTO) {
      if (availableSet !== null && !availableSet.has(targetKind)) {
        warnings.push({
          ruleId,
          ruleName,
          targetActorKind: targetKind,
          targetModel,
          reason: "platform_unavailable",
        });
        continue;
      }
      if (modelsByKind !== null) {
        const list = modelsByKind[targetKind];
        if (catalogMarksModelUnavailable(list, targetModel) || catalogAllModelsUnavailable(list)) {
          warnings.push({
            ruleId,
            ruleName,
            targetActorKind: targetKind,
            targetModel,
            reason: "model_unavailable",
          });
        } else if (Array.isArray(list) && list.length > 0 && !catalogHasModel(list, targetModel)) {
          warnings.push({
            ruleId,
            ruleName,
            targetActorKind: targetKind,
            targetModel,
            reason: "model_not_in_catalog",
          });
        }
      }
      continue;
    }

    // target_actor_kind === "auto"
    if (availableSet !== null && onlineKinds.length === 0) {
      warnings.push({
        ruleId,
        ruleName,
        targetActorKind: targetKind,
        targetModel,
        reason: "platform_unavailable",
      });
      continue;
    }
    if (modelsByKind !== null) {
      const availableOnOnline = onlineKinds.some((kind) =>
        catalogHasModel(modelsByKind[kind], targetModel),
      );
      if (availableOnOnline) continue;
      const markedUnavailable = Object.values(modelsByKind).some((list) =>
        catalogMarksModelUnavailable(list, targetModel),
      );
      const onlyOnOfflinePlatform = Object.entries(modelsByKind).some(
        ([kind, list]) => !onlineKinds.includes(kind) && catalogHasModel(list, targetModel),
      );
      const allOnlineUnavailable =
        onlineKinds.length > 0 &&
        onlineKinds.every((kind) => catalogAllModelsUnavailable(modelsByKind[kind]));
      if (markedUnavailable || onlyOnOfflinePlatform || allOnlineUnavailable) {
        warnings.push({
          ruleId,
          ruleName,
          targetActorKind: targetKind,
          targetModel,
          reason: "model_unavailable",
        });
        continue;
      }
      const allOnlinePopulated =
        onlineKinds.length > 0 &&
        onlineKinds.every((kind) => Array.isArray(modelsByKind[kind]) && modelsByKind[kind].length > 0);
      if (allOnlinePopulated) {
        warnings.push({
          ruleId,
          ruleName,
          targetActorKind: targetKind,
          targetModel,
          reason: "model_not_in_catalog",
        });
      }
    }
  }
  return warnings;
}

/** Extract camelCase/snake_case fields from a rule uniformly so callers can pass either shape. */
function ruleView(rule) {
  const matchRoles = Array.isArray(rule.matchRoles)
    ? rule.matchRoles
    : Array.isArray(rule.match_roles)
      ? rule.match_roles
      : [];
  const matchKinds = Array.isArray(rule.matchKinds)
    ? rule.matchKinds
    : Array.isArray(rule.match_kinds)
      ? rule.match_kinds
      : [];
  const matchLabels = Array.isArray(rule.matchLabels)
    ? rule.matchLabels
    : Array.isArray(rule.match_labels)
      ? rule.match_labels
      : [];
  const conditionPrompt = String(rule.conditionPrompt ?? rule.condition_prompt ?? "").trim();
  const targetActorKind = String(
    rule.targetActorKind ?? rule.target_actor_kind ?? LLM_ROUTING_TARGET_AUTO,
  ).trim();
  const targetModel = String(rule.targetModel ?? rule.target_model ?? "").trim();
  const enabled = rule.enabled !== false && rule.enabled !== 0;
  const rank = Number.isInteger(rule.rank) ? rule.rank : 0;
  return {
    rule,
    rank,
    enabled,
    matchRoles,
    matchKinds,
    matchLabels,
    conditionPrompt,
    targetActorKind,
    targetModel,
  };
}

/**
 * Pure 0 ms Gate 1 / Gate 3 pre-filter over ordered routing rules (ADR 0055 §3.2).
 *
 * @param {{
 *   card?: {role?: string|null, kind?: string|null, labels?: readonly unknown[]|null, assigneeKind?: string|null, assignee_kind?: string|null},
 *   installedOn?: readonly string[],
 *   availableKinds?: readonly string[],
 *   rules?: readonly object[],
 *   modelsByKind?: Record<string, readonly object[]>|null,
 * }} [input]
 */
export function prefilterRoutingRules(input = {}) {
  const card = input.card ?? {};
  const cardRole = typeof card.role === "string" ? card.role.trim().toLowerCase() : "";
  const cardKind = typeof card.kind === "string" ? card.kind.trim() : "";
  const cardLabelSet = new Set(
    (Array.isArray(card.labels) ? card.labels : [])
      .map((entry) => (typeof entry === "string" ? entry : entry?.name ?? entry?.display_name ?? entry?.id ?? ""))
      .map((label) => String(label).trim().toLowerCase())
      .filter(Boolean),
  );
  const assigneeKind = card.assigneeKind ?? card.assignee_kind ?? null;
  const modelsByKind = input.modelsByKind ?? null;

  const carriers = computeFeasibleCarriers({
    installedOn: input.installedOn,
    availableKinds: input.availableKinds,
    assigneeKind,
  });

  if (carriers.length === 0) {
    return {
      outcome: "default",
      reason: "no_feasible_carrier",
      carriers,
      candidates: [],
      matchedRule: null,
      fallbackRule: null,
      resolvedTarget: null,
      fallbackTarget: null,
      truncatedCount: 0,
    };
  }

  const defaultTarget = { actorKind: carriers[0], model: null };
  const ordered = (Array.isArray(input.rules) ? input.rules : [])
    .map(ruleView)
    .filter((entry) => entry.enabled)
    .sort((a, b) => a.rank - b.rank);

  // Gate 1: zero enabled rules -> 0 LLM fast path.
  if (ordered.length === 0) {
    return {
      outcome: "default",
      reason: "no_enabled_rules",
      carriers,
      candidates: [],
      matchedRule: null,
      fallbackRule: null,
      resolvedTarget: defaultTarget,
      fallbackTarget: defaultTarget,
      truncatedCount: 0,
    };
  }

  // Gate 3: Role / Kind / Label / carrier feasibility filter.
  const surviving = [];
  for (const entry of ordered) {
    if (entry.matchRoles.length > 0) {
      const roleMatch =
        cardRole !== "" &&
        entry.matchRoles.some((role) => String(role).trim().toLowerCase() === cardRole);
      if (!roleMatch) continue;
    }
    if (entry.matchKinds.length > 0) {
      if (cardKind === "" || !entry.matchKinds.includes(cardKind)) continue;
    }
    if (entry.matchLabels.length > 0) {
      const labelMatch =
        cardLabelSet.size > 0 &&
        entry.matchLabels.some((label) => {
          const norm = String(label ?? "").trim().toLowerCase();
          return norm !== "" && cardLabelSet.has(norm);
        });
      if (!labelMatch) continue;
    }
    const actorKind = resolveRuleTargetKind(entry, carriers, modelsByKind);
    if (actorKind === null) continue;
    surviving.push({
      ...entry,
      resolvedActorKind: actorKind,
    });
  }

  // 0 surviving candidates -> short-circuit to default (0 LLM).
  if (surviving.length === 0) {
    return {
      outcome: "default",
      reason: "no_matching_rules",
      carriers,
      candidates: [],
      matchedRule: null,
      fallbackRule: null,
      resolvedTarget: defaultTarget,
      fallbackTarget: defaultTarget,
      truncatedCount: 0,
    };
  }

  // Top surviving rule is pure-tag (empty condition_prompt) -> 0 ms direct hit (0 LLM).
  if (surviving[0].conditionPrompt === "") {
    const hit = surviving[0];
    const resolvedTarget = { actorKind: hit.resolvedActorKind, model: hit.targetModel };
    return {
      outcome: "direct_match",
      reason: "pure_tag_direct_match",
      carriers,
      candidates: [],
      matchedRule: hit.rule,
      fallbackRule: null,
      resolvedTarget,
      fallbackTarget: null,
      truncatedCount: Math.max(0, surviving.length - 1),
    };
  }

  // Ceiling truncation: collect semantic rules until the first pure-tag rule,
  // which becomes the deterministic fallback ceiling and drops every rule below it.
  const candidates = [];
  let fallbackEntry = null;
  let ceilingIndex = -1;
  for (let i = 0; i < surviving.length; i += 1) {
    const entry = surviving[i];
    if (entry.conditionPrompt === "") {
      fallbackEntry = entry;
      ceilingIndex = i;
      break;
    }
    candidates.push(entry.rule);
  }

  const truncatedCount = ceilingIndex === -1 ? 0 : surviving.length - ceilingIndex - 1;
  const fallbackRule = fallbackEntry === null ? null : fallbackEntry.rule;
  const fallbackTarget =
    fallbackEntry === null
      ? defaultTarget
      : { actorKind: fallbackEntry.resolvedActorKind, model: fallbackEntry.targetModel };

  return {
    outcome: "semantic_candidates",
    reason: fallbackRule !== null ? "semantic_with_ceiling_fallback" : "semantic_candidates",
    carriers,
    candidates,
    matchedRule: null,
    fallbackRule,
    resolvedTarget: null,
    fallbackTarget,
    truncatedCount,
  };
}
