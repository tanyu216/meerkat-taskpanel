/**
 * LLM routing rules & per-platform model catalog — pure domain model (ADR 0055).
 *
 * Pure: no `node:` builtins, no I/O, no clock. Every failure is a coded
 * `DomainError` (`VALIDATION_FAILED`) so storage, commands, HTTP, and CLI
 * enforce identical validation rules.
 *
 * Owns:
 *   1. Anti-injection model identifier validation (`^[A-Za-z0-9][A-Za-z0-9._:/@-]{0,127}$`,
 *      rejecting leading `-` so CLI flags can never be smuggled into adapter argv);
 *   2. Normalizers for `agent_kind_models` sync batches, `llm_routing_rules`
 *      whole-table rewrites (rank 0..N-1, cap 64, non-empty condition invariant),
 *      and `agent_sessions` dispatch-time routing provenance columns;
 *   3. Pure 0 ms Gate 1 / Gate 3 pre-filter (`prefilterRoutingRules`):
 *      feasible carrier intersection, `Role` / `Kind` / carrier filtering,
 *      0-candidate short-circuit, top pure-tag 0 ms direct hit, and ceiling
 *      truncation before any LLM semantic routing call.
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
  TASK_KINDS,
} from "../../foundation/board-vocabulary.mjs";
import { DomainError, ERROR_CODE } from "../../foundation/errors.mjs";
import {
  LLM_MODEL_ID_PATTERN,
  LLM_ROUTING_BOOTSTRAP_MAX_ERROR_CHARS,
  LLM_ROUTING_BOOTSTRAP_MAX_RULES,
  LLM_ROUTING_BOOTSTRAP_TIMEOUT_MS,
  LLM_ROUTING_LIMITS,
  LLM_ROUTING_MAX_CONDITION_CHARS,
  LLM_ROUTING_MAX_DISPLAY_NAME_CHARS,
  LLM_ROUTING_MAX_MODEL_ID_CHARS,
  LLM_ROUTING_MAX_NAME_CHARS,
  LLM_ROUTING_MAX_REASON_CHARS,
  LLM_ROUTING_MAX_RULES,
  LLM_ROUTING_MAX_RULE_ID_CHARS,
  catalogAvailabilitySignature,
  computeFeasibleCarriers,
  findUnavailableRoutingRules,
  isValidModelId,
  prefilterRoutingRules,
  resolveRuleTargetKind,
} from "../../foundation/llm-routing.mjs";

export {
  LLM_MODEL_ACTOR_KINDS,
  LLM_MODEL_ID_PATTERN,
  LLM_MODEL_SOURCE,
  LLM_MODEL_SOURCES,
  LLM_ROUTING_BOOTSTRAP_LANG,
  LLM_ROUTING_BOOTSTRAP_LANGS,
  LLM_ROUTING_BOOTSTRAP_MAX_ERROR_CHARS,
  LLM_ROUTING_BOOTSTRAP_MAX_RULES,
  LLM_ROUTING_BOOTSTRAP_STATUS,
  LLM_ROUTING_BOOTSTRAP_STATUSES,
  LLM_ROUTING_BOOTSTRAP_TIMEOUT_MS,
  LLM_ROUTING_LIMITS,
  LLM_ROUTING_MAX_CONDITION_CHARS,
  LLM_ROUTING_MAX_DISPLAY_NAME_CHARS,
  LLM_ROUTING_MAX_MODEL_ID_CHARS,
  LLM_ROUTING_MAX_NAME_CHARS,
  LLM_ROUTING_MAX_REASON_CHARS,
  LLM_ROUTING_MAX_RULES,
  LLM_ROUTING_MAX_RULE_ID_CHARS,
  LLM_ROUTING_TARGET_AUTO,
  LLM_ROUTING_TARGET_KINDS,
  catalogAvailabilitySignature,
  computeFeasibleCarriers,
  findUnavailableRoutingRules,
  isValidModelId,
  prefilterRoutingRules,
  resolveRuleTargetKind,
};

/** Pure validation refusal helper. */
function invalid(field, message, extra = {}) {
  throw new DomainError(ERROR_CODE.VALIDATION_FAILED, {
    message,
    details: { field, ...extra },
  });
}

/** @param {unknown} value */
function isPlainObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

/**
 * Boolean-or-0/1 normalizer for SQLite-backed boolean fields.
 *
 * @param {unknown} value
 * @param {boolean} fallback
 * @param {string} field
 * @returns {boolean}
 */
function normalizeFlag(value, fallback, field) {
  if (value === undefined || value === null) return fallback;
  if (typeof value === "boolean") return value;
  if (value === 0 || value === 1) return value === 1;
  invalid(field, `${field} must be a boolean`, { received: value });
}

/**
 * Validate and return a trimmed model identifier, or throw `VALIDATION_FAILED`.
 *
 * @param {unknown} value
 * @param {string} [field]
 * @returns {string}
 */
export function assertValidModelId(value, field = "model_id") {
  if (typeof value !== "string") {
    invalid(field, `${field} must be a non-empty string`, { received: value });
  }
  const trimmed = value.trim();
  if (trimmed === "") {
    invalid(field, `${field} must not be empty`, { received: value });
  }
  if (trimmed.startsWith("-")) {
    invalid(field, `${field} must not start with '-'`, { received: value, reason: "leading_hyphen" });
  }
  if (trimmed.length > LLM_ROUTING_MAX_MODEL_ID_CHARS) {
    invalid(field, `${field} must be at most ${LLM_ROUTING_MAX_MODEL_ID_CHARS} characters`, {
      received: value,
      max: LLM_ROUTING_MAX_MODEL_ID_CHARS,
    });
  }
  if (!LLM_MODEL_ID_PATTERN.test(trimmed)) {
    invalid(
      field,
      `${field} must match ${LLM_MODEL_ID_PATTERN.source}`,
      { received: value, pattern: LLM_MODEL_ID_PATTERN.source },
    );
  }
  return trimmed;
}

/**
 * Validate a loop actor kind for the model catalog (`claude|codex|pi|antigravity`).
 *
 * @param {unknown} value
 * @param {string} [field]
 * @returns {string}
 */
export function assertValidModelActorKind(value, field = "actor_kind") {
  if (typeof value !== "string" || !LLM_MODEL_ACTOR_KINDS.includes(value.trim())) {
    invalid(field, `${field} must be one of ${LLM_MODEL_ACTOR_KINDS.join(", ")}`, {
      received: value,
      allowed: [...LLM_MODEL_ACTOR_KINDS],
    });
  }
  return value.trim();
}

/**
 * Validate and normalize one `agent_kind_models` entry (snake_case or camelCase).
 *
 * @param {unknown} input
 * @param {{index?: number, defaultActorKind?: string|null}} [options]
 * @returns {{actorKind: string, modelId: string, displayName: string, isDefault: boolean, source: string, available: boolean}}
 */
export function normalizeKindModel(input, options = {}) {
  const prefix = options.index === undefined ? "model" : `models[${options.index}]`;
  if (!isPlainObject(input)) {
    invalid(prefix, `${prefix} must be an object`, { received: input });
  }

  const rawKind = input.actor_kind ?? input.actorKind ?? options.defaultActorKind;
  const actorKind = assertValidModelActorKind(rawKind, `${prefix}.actor_kind`);
  if (
    options.defaultActorKind !== undefined &&
    options.defaultActorKind !== null &&
    actorKind !== options.defaultActorKind
  ) {
    invalid(
      `${prefix}.actor_kind`,
      `${prefix}.actor_kind (${actorKind}) does not match top-level actor_kind (${options.defaultActorKind})`,
      { received: actorKind, expected: options.defaultActorKind },
    );
  }

  const modelId = assertValidModelId(input.model_id ?? input.modelId, `${prefix}.model_id`);

  const rawDisplay = input.display_name ?? input.displayName;
  let displayName = modelId;
  if (rawDisplay !== undefined && rawDisplay !== null) {
    if (typeof rawDisplay !== "string") {
      invalid(`${prefix}.display_name`, `${prefix}.display_name must be a string`, { received: rawDisplay });
    }
    const trimmed = rawDisplay.trim();
    if (trimmed.length > LLM_ROUTING_MAX_DISPLAY_NAME_CHARS) {
      invalid(
        `${prefix}.display_name`,
        `${prefix}.display_name must be at most ${LLM_ROUTING_MAX_DISPLAY_NAME_CHARS} characters`,
        { max: LLM_ROUTING_MAX_DISPLAY_NAME_CHARS },
      );
    }
    displayName = trimmed === "" ? modelId : trimmed;
  }

  const rawSource = input.source;
  if (typeof rawSource !== "string" || !LLM_MODEL_SOURCES.includes(rawSource.trim())) {
    invalid(`${prefix}.source`, `${prefix}.source must be one of ${LLM_MODEL_SOURCES.join(", ")}`, {
      received: rawSource,
      allowed: [...LLM_MODEL_SOURCES],
    });
  }
  const source = rawSource.trim();

  const isDefault = normalizeFlag(input.is_default ?? input.isDefault, false, `${prefix}.is_default`);
  const available = normalizeFlag(input.available, true, `${prefix}.available`);

  return {
    actorKind,
    modelId,
    displayName,
    isDefault,
    source,
    available,
  };
}

/**
 * Validate and normalize a `POST /api/v1/llm-routing/models` sync batch.
 *
 * Accepts either a single-platform scoped sync (`{ actor_kind: "codex", models: [...] }`)
 * or a multi-platform batch (`{ models: [{ actor_kind, model_id, ... }, ...] }`).
 *
 * @param {unknown} input
 * @returns {{actorKinds: string[], entries: Array<{actorKind: string, modelId: string, displayName: string, isDefault: boolean, source: string, available: boolean}>}}
 */
export function normalizeKindModelsSync(input) {
  if (!isPlainObject(input)) {
    invalid("body", "models sync payload must be an object", { received: input });
  }
  const rawTopKind = input.actor_kind ?? input.actorKind;
  const scopedKind =
    rawTopKind === undefined || rawTopKind === null || rawTopKind === ""
      ? null
      : assertValidModelActorKind(rawTopKind, "actor_kind");

  if (!Array.isArray(input.models)) {
    invalid("models", "models must be an array", { received: input.models });
  }
  if (scopedKind === null && input.models.length === 0) {
    invalid("models", "models must not be empty unless actor_kind is specified");
  }

  const seen = new Set();
  const entries = [];
  const kindSet = new Set();
  if (scopedKind !== null) kindSet.add(scopedKind);

  for (const [index, raw] of input.models.entries()) {
    const entry = normalizeKindModel(raw, { index, defaultActorKind: scopedKind });
    const key = `${entry.actorKind}\0${entry.modelId}`;
    if (seen.has(key)) {
      invalid(
        `models[${index}].model_id`,
        `duplicate model entry (${entry.actorKind}, ${entry.modelId}) in sync payload`,
        { actorKind: entry.actorKind, modelId: entry.modelId },
      );
    }
    seen.add(key);
    kindSet.add(entry.actorKind);
    entries.push(entry);
  }

  const actorKinds = LLM_MODEL_ACTOR_KINDS.filter((kind) => kindSet.has(kind));
  return { actorKinds, entries };
}

/**
 * Validate and normalize one routing rule for atomic whole-table save.
 *
 * @param {unknown} input
 * @param {number} rank 0-based sequential rank
 * @param {{idFactory?: () => string}} [options]
 * @returns {{id: string, rank: number, enabled: boolean, name: string, matchRoles: string[], matchKinds: string[], matchLabels: string[], conditionPrompt: string, targetActorKind: string, targetModel: string}}
 */
export function normalizeRoutingRule(input, rank, options = {}) {
  const prefix = `rules[${rank}]`;
  if (!isPlainObject(input)) {
    invalid(prefix, `${prefix} must be an object`, { received: input });
  }

  let id;
  if (input.id === undefined || input.id === null || (typeof input.id === "string" && input.id.trim() === "")) {
    id = typeof options.idFactory === "function" ? String(options.idFactory()) : `rule_${rank + 1}`;
  } else if (typeof input.id === "string") {
    id = input.id.trim();
  } else {
    invalid(`${prefix}.id`, `${prefix}.id must be a string`, { received: input.id });
  }
  if (id.length === 0 || id.length > LLM_ROUTING_MAX_RULE_ID_CHARS) {
    invalid(`${prefix}.id`, `${prefix}.id must be 1..${LLM_ROUTING_MAX_RULE_ID_CHARS} characters`, {
      received: input.id,
      max: LLM_ROUTING_MAX_RULE_ID_CHARS,
    });
  }

  const enabled = normalizeFlag(input.enabled, true, `${prefix}.enabled`);

  const rawName = input.name;
  let name = "";
  if (rawName !== undefined && rawName !== null) {
    if (typeof rawName !== "string") {
      invalid(`${prefix}.name`, `${prefix}.name must be a string`, { received: rawName });
    }
    name = rawName.trim();
    if (name.length > LLM_ROUTING_MAX_NAME_CHARS) {
      invalid(`${prefix}.name`, `${prefix}.name must be at most ${LLM_ROUTING_MAX_NAME_CHARS} characters`, {
        max: LLM_ROUTING_MAX_NAME_CHARS,
        length: name.length,
      });
    }
  }

  const rawRoles = input.match_roles ?? input.matchRoles;
  const matchRoles = [];
  if (rawRoles !== undefined && rawRoles !== null) {
    if (!Array.isArray(rawRoles)) {
      invalid(`${prefix}.match_roles`, `${prefix}.match_roles must be an array of non-empty strings`, {
        received: rawRoles,
      });
    }
    const seenRoles = new Set();
    for (const [i, item] of rawRoles.entries()) {
      if (typeof item !== "string" || item.trim() === "") {
        invalid(`${prefix}.match_roles[${i}]`, `${prefix}.match_roles[${i}] must be a non-empty string`, {
          received: item,
        });
      }
      const trimmed = item.trim();
      const norm = trimmed.toLowerCase();
      if (seenRoles.has(norm)) continue;
      seenRoles.add(norm);
      matchRoles.push(trimmed);
    }
  }

  const rawKinds = input.match_kinds ?? input.matchKinds;
  const matchKinds = [];
  if (rawKinds !== undefined && rawKinds !== null) {
    if (!Array.isArray(rawKinds)) {
      invalid(`${prefix}.match_kinds`, `${prefix}.match_kinds must be an array of task kinds`, {
        received: rawKinds,
      });
    }
    const seenKinds = new Set();
    for (const [i, item] of rawKinds.entries()) {
      if (typeof item !== "string" || !TASK_KINDS.includes(item.trim())) {
        invalid(
          `${prefix}.match_kinds[${i}]`,
          `${prefix}.match_kinds[${i}] must be one of ${TASK_KINDS.join(", ")}`,
          { received: item, allowed: [...TASK_KINDS] },
        );
      }
      const kind = item.trim();
      if (seenKinds.has(kind)) continue;
      seenKinds.add(kind);
      matchKinds.push(kind);
    }
  }

  const rawLabels = input.match_labels ?? input.matchLabels;
  const matchLabels = [];
  if (rawLabels !== undefined && rawLabels !== null) {
    if (!Array.isArray(rawLabels)) {
      invalid(`${prefix}.match_labels`, `${prefix}.match_labels must be an array of non-empty strings`, {
        received: rawLabels,
      });
    }
    const seenLabels = new Set();
    for (const [i, item] of rawLabels.entries()) {
      if (typeof item !== "string" || item.trim() === "") {
        invalid(`${prefix}.match_labels[${i}]`, `${prefix}.match_labels[${i}] must be a non-empty string`, {
          received: item,
        });
      }
      const trimmed = item.trim();
      const norm = trimmed.toLowerCase();
      if (seenLabels.has(norm)) continue;
      seenLabels.add(norm);
      matchLabels.push(trimmed);
    }
  }

  const rawPrompt = input.condition_prompt ?? input.conditionPrompt;
  let conditionPrompt = "";
  if (rawPrompt !== undefined && rawPrompt !== null) {
    if (typeof rawPrompt !== "string") {
      invalid(`${prefix}.condition_prompt`, `${prefix}.condition_prompt must be a string`, {
        received: rawPrompt,
      });
    }
    conditionPrompt = rawPrompt.trim();
    if (conditionPrompt.length > LLM_ROUTING_MAX_CONDITION_CHARS) {
      invalid(
        `${prefix}.condition_prompt`,
        `${prefix}.condition_prompt must be at most ${LLM_ROUTING_MAX_CONDITION_CHARS} characters`,
        { max: LLM_ROUTING_MAX_CONDITION_CHARS, length: conditionPrompt.length },
      );
    }
  }

  if (
    conditionPrompt.length === 0 &&
    matchRoles.length === 0 &&
    matchKinds.length === 0 &&
    matchLabels.length === 0
  ) {
    invalid(
      prefix,
      `${prefix} must specify at least one of condition_prompt, match_roles, match_kinds, or match_labels`,
      { reason: "empty_condition" },
    );
  }

  const rawTargetKind = input.target_actor_kind ?? input.targetActorKind;
  let targetActorKind = LLM_ROUTING_TARGET_AUTO;
  if (rawTargetKind !== undefined && rawTargetKind !== null && rawTargetKind !== "") {
    if (typeof rawTargetKind !== "string" || !LLM_ROUTING_TARGET_KINDS.includes(rawTargetKind.trim())) {
      invalid(
        `${prefix}.target_actor_kind`,
        `${prefix}.target_actor_kind must be one of ${LLM_ROUTING_TARGET_KINDS.join(", ")}`,
        { received: rawTargetKind, allowed: [...LLM_ROUTING_TARGET_KINDS] },
      );
    }
    targetActorKind = rawTargetKind.trim();
  }

  const targetModel = assertValidModelId(
    input.target_model ?? input.targetModel,
    `${prefix}.target_model`,
  );

  return {
    id,
    rank,
    enabled,
    name,
    matchRoles,
    matchKinds,
    matchLabels,
    conditionPrompt,
    targetActorKind,
    targetModel,
  };
}

/**
 * Validate and normalize a full ordered rule list (`PUT /api/v1/llm-routing`).
 *
 * @param {unknown} rules
 * @param {{idFactory?: () => string}} [options]
 */
export function normalizeRoutingRules(rules, options = {}) {
  if (!Array.isArray(rules)) {
    invalid("rules", "rules must be an array", { received: rules });
  }
  if (rules.length > LLM_ROUTING_MAX_RULES) {
    invalid("rules", `at most ${LLM_ROUTING_MAX_RULES} routing rules are allowed (got ${rules.length})`, {
      max: LLM_ROUTING_MAX_RULES,
      count: rules.length,
    });
  }

  const seenIds = new Set();
  const normalized = [];
  for (const [rank, raw] of rules.entries()) {
    const rule = normalizeRoutingRule(raw, rank, options);
    if (seenIds.has(rule.id)) {
      invalid(`rules[${rank}].id`, `duplicate routing rule id ${JSON.stringify(rule.id)}`, { id: rule.id });
    }
    seenIds.add(rule.id);
    normalized.push(rule);
  }
  return normalized;
}

/**
 * Validate optional dispatch-time routing provenance fields on `agent_sessions`.
 *
 * Omitted (`undefined`) fields remain `undefined` so re-registrations preserve
 * previously stored values; explicit `null` clears the field.
 *
 * @param {{requestedModel?: unknown, routingRuleId?: unknown, routingReason?: unknown}} [input]
 * @returns {{requestedModel?: string|null, routingRuleId?: string|null, routingReason?: string|null}}
 */
export function normalizeSessionRouting(input = {}) {
  /** @type {{requestedModel?: string|null, routingRuleId?: string|null, routingReason?: string|null}} */
  const out = {};

  if (input.requestedModel !== undefined) {
    out.requestedModel =
      input.requestedModel === null
        ? null
        : assertValidModelId(input.requestedModel, "requested_model");
  }

  if (input.routingRuleId !== undefined) {
    if (input.routingRuleId === null) {
      out.routingRuleId = null;
    } else if (typeof input.routingRuleId !== "string" || input.routingRuleId.trim() === "") {
      invalid("routing_rule_id", "routing_rule_id must be a non-empty string or null", {
        received: input.routingRuleId,
      });
    } else {
      const trimmed = input.routingRuleId.trim();
      if (trimmed.length > LLM_ROUTING_MAX_RULE_ID_CHARS) {
        invalid("routing_rule_id", `routing_rule_id must be at most ${LLM_ROUTING_MAX_RULE_ID_CHARS} characters`, {
          max: LLM_ROUTING_MAX_RULE_ID_CHARS,
        });
      }
      out.routingRuleId = trimmed;
    }
  }

  if (input.routingReason !== undefined) {
    if (input.routingReason === null) {
      out.routingReason = null;
    } else if (typeof input.routingReason !== "string") {
      invalid("routing_reason", "routing_reason must be a string or null", {
        received: input.routingReason,
      });
    } else {
      const trimmed = input.routingReason.trim();
      if (trimmed.length > LLM_ROUTING_MAX_REASON_CHARS) {
        invalid("routing_reason", `routing_reason must be at most ${LLM_ROUTING_MAX_REASON_CHARS} characters`, {
          max: LLM_ROUTING_MAX_REASON_CHARS,
        });
      }
      out.routingReason = trimmed === "" ? null : trimmed;
    }
  }

  return out;
}

/**
 * Group a flat list of `agent_kind_models` DTOs into a map keyed by every
 * loop actor kind (`claude`, `codex`, `pi`, `antigravity`).
 *
 * @param {Array<{actorKind: string}>} models
 * @returns {Record<string, Array<object>>}
 */
export function groupModelsByKind(models) {
  /** @type {Record<string, Array<object>>} */
  const grouped = {};
  for (const kind of LLM_MODEL_ACTOR_KINDS) grouped[kind] = [];
  for (const model of Array.isArray(models) ? models : []) {
    if (Object.hasOwn(grouped, model.actorKind)) grouped[model.actorKind].push(model);
  }
  return grouped;
}

/**
 * Validate and normalize the `lang` parameter for a bootstrap request (`"en" | "zh"`).
 * Omitted / null / empty defaults to `"en"`.
 *
 * @param {unknown} value
 * @param {string} [field]
 * @returns {string}
 */
export function normalizeBootstrapLang(value, field = "lang") {
  if (value === undefined || value === null || value === "") return LLM_ROUTING_BOOTSTRAP_LANG.EN;
  if (typeof value !== "string") {
    invalid(field, `${field} must be one of ${LLM_ROUTING_BOOTSTRAP_LANGS.join(", ")}`, {
      received: value,
      allowed: [...LLM_ROUTING_BOOTSTRAP_LANGS],
    });
  }
  const normalized = value.trim().toLowerCase();
  if (normalized === "") return LLM_ROUTING_BOOTSTRAP_LANG.EN;
  if (!LLM_ROUTING_BOOTSTRAP_LANGS.includes(normalized)) {
    invalid(field, `${field} must be one of ${LLM_ROUTING_BOOTSTRAP_LANGS.join(", ")}`, {
      received: value,
      allowed: [...LLM_ROUTING_BOOTSTRAP_LANGS],
    });
  }
  return normalized;
}

/**
 * Validate an optional bootstrap `status` filter (`pending|completed|failed|canceled`).
 *
 * @param {unknown} value
 * @param {string} [field]
 * @returns {string|null}
 */
export function normalizeBootstrapStatus(value, field = "status") {
  if (value === undefined || value === null || value === "") return null;
  if (typeof value !== "string" || !LLM_ROUTING_BOOTSTRAP_STATUSES.includes(value.trim())) {
    invalid(field, `${field} must be one of ${LLM_ROUTING_BOOTSTRAP_STATUSES.join(", ")}`, {
      received: value,
      allowed: [...LLM_ROUTING_BOOTSTRAP_STATUSES],
    });
  }
  return value.trim();
}

/**
 * Validate a non-empty failure reason for `llm bootstrap fail`.
 *
 * @param {unknown} value
 * @param {string} [field]
 * @returns {string}
 */
export function normalizeBootstrapFailureReason(value, field = "reason") {
  const reason = typeof value === "string" ? value.trim() : "";
  if (reason === "") {
    invalid(field, "a failure reason is required", { received: value });
  }
  return reason.length > LLM_ROUTING_BOOTSTRAP_MAX_ERROR_CHARS
    ? reason.slice(0, LLM_ROUTING_BOOTSTRAP_MAX_ERROR_CHARS)
    : reason;
}
