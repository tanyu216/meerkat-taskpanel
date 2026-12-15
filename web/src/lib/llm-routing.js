/**
 * B28.3 · LLM routing rules — pure projection, validation, and combobox helpers (TP-0750).
 *
 * Pure: no Vue, no DOM, no I/O — unit-tested directly in Node (`test/web/llm-routing.test.mjs`).
 * All business-vocabulary literals come from `board-enums.js` (TS-12).
 */
import {
  LLM_MODEL_ACTOR_KINDS,
  LLM_ROUTING_BOOTSTRAP_LANG,
  LLM_ROUTING_BOOTSTRAP_LANGS,
  LLM_ROUTING_BOOTSTRAP_STATUS,
  LLM_ROUTING_BOOTSTRAP_STATUSES,
  LLM_ROUTING_TARGET_AUTO,
  LLM_ROUTING_TARGET_KINDS,
  TASK_KIND,
} from "./board-enums.js";

/** Default ceiling on rules when the server has not yet reported `limits`. */
export const ROUTING_DEFAULT_MAX_RULES = 64;
/** Default maximum character length of `condition_prompt`. */
export const ROUTING_DEFAULT_MAX_CONDITION_CHARS = 1000;
/** Maximum length of a model identifier (`target_model`). */
export const ROUTING_MAX_MODEL_ID_CHARS = 128;

/**
 * Valid model identifier pattern mirroring `src/foundation/llm-routing.mjs#LLM_MODEL_ID_PATTERN`
 * and migration `0017_llm_routing.sql`: leading character is alphanumeric so a leading `-`
 * cannot reach SQLite or a CLI adapter's argv.
 */
export const ROUTING_MODEL_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:/@-]{0,127}$/;

/** The three claimable/routable card kinds exposed in the Kind pre-filter capsule. */
export const ROUTING_KIND_OPTIONS = Object.freeze([
  TASK_KIND.TASK,
  TASK_KIND.REVIEW,
  TASK_KIND.EVOLUTION,
]);

/** Target platform selector options: `auto` followed by the four loop platforms. */
export const ROUTING_TARGET_OPTIONS = LLM_ROUTING_TARGET_KINDS;

/**
 * True iff `value` is a safe, valid model identifier (`1..128` chars, not starting with `-`).
 *
 * @param {unknown} value
 * @returns {boolean}
 */
export function isValidRoutingModelId(value) {
  if (typeof value !== "string") return false;
  if (value.length === 0 || value.length > ROUTING_MAX_MODEL_ID_CHARS) return false;
  if (value.startsWith("-")) return false;
  return ROUTING_MODEL_ID_PATTERN.test(value);
}

/** Deduplicate and trim a list of string tags, preserving first-appearance order. */
function cleanStringList(list) {
  if (!Array.isArray(list)) return [];
  const out = [];
  const seen = new Set();
  for (const item of list) {
    const trimmed = typeof item === "string" ? item.trim() : "";
    if (trimmed === "" || seen.has(trimmed)) continue;
    seen.add(trimmed);
    out.push(trimmed);
  }
  return out;
}

/** Deduplicate and trim a list of labels case-insensitively, preserving first-appearance spelling. */
function cleanLabelList(list) {
  if (!Array.isArray(list)) return [];
  const out = [];
  const seen = new Set();
  for (const item of list) {
    const trimmed = typeof item === "string" ? item.trim() : "";
    if (trimmed === "") continue;
    const norm = trimmed.toLowerCase();
    if (seen.has(norm)) continue;
    seen.add(norm);
    out.push(trimmed);
  }
  return out;
}

/**
 * Normalize a wire rule (`GET|PUT /api/v1/llm-routing`) into an editable draft row.
 *
 * @param {object} rule
 * @param {number} [index]
 */
export function normalizeWireRule(rule, index = 0) {
  const id = typeof rule?.id === "string" && rule.id.trim() !== "" ? rule.id.trim() : `rule_${index + 1}`;
  const rawKind = typeof rule?.target_actor_kind === "string" ? rule.target_actor_kind.trim() : "";
  const targetActorKind = LLM_ROUTING_TARGET_KINDS.includes(rawKind) ? rawKind : LLM_ROUTING_TARGET_AUTO;
  return {
    id,
    enabled: rule?.enabled !== false && rule?.enabled !== 0,
    name: typeof rule?.name === "string" ? rule.name : "",
    matchRoles: cleanStringList(rule?.match_roles),
    matchKinds: cleanStringList(rule?.match_kinds).filter((kind) => ROUTING_KIND_OPTIONS.includes(kind)),
    matchLabels: cleanLabelList(rule?.match_labels),
    conditionPrompt: typeof rule?.condition_prompt === "string" ? rule.condition_prompt : "",
    targetActorKind,
    targetModel: typeof rule?.target_model === "string" ? rule.target_model : "",
  };
}

/**
 * Clone a draft rule list so edits never alias the saved snapshot.
 *
 * @param {readonly object[]} rules
 */
export function cloneDraftRules(rules) {
  if (!Array.isArray(rules)) return [];
  return rules.map((rule) => ({
    id: String(rule.id ?? ""),
    enabled: Boolean(rule.enabled),
    name: String(rule.name ?? ""),
    matchRoles: [...(Array.isArray(rule.matchRoles) ? rule.matchRoles : [])],
    matchKinds: [...(Array.isArray(rule.matchKinds) ? rule.matchKinds : [])],
    matchLabels: [...(Array.isArray(rule.matchLabels) ? rule.matchLabels : [])],
    conditionPrompt: String(rule.conditionPrompt ?? ""),
    targetActorKind: String(rule.targetActorKind ?? LLM_ROUTING_TARGET_AUTO),
    targetModel: String(rule.targetModel ?? ""),
  }));
}

/**
 * Create a fresh, enabled draft rule row defaulting to `auto` platform.
 *
 * @param {string} id
 */
export function createEmptyRoutingRule(id) {
  return {
    id: String(id),
    enabled: true,
    name: "",
    matchRoles: [],
    matchKinds: [],
    matchLabels: [],
    conditionPrompt: "",
    targetActorKind: LLM_ROUTING_TARGET_AUTO,
    targetModel: "",
  };
}

/**
 * Serialize editable draft rules into the canonical `PUT /api/v1/llm-routing` body `rules[]`.
 *
 * @param {readonly object[]} rules
 */
export function serializeRulesForSave(rules) {
  if (!Array.isArray(rules)) return [];
  return rules.map((rule) => {
    const id = typeof rule?.id === "string" ? rule.id.trim() : "";
    const rawKind = typeof rule?.targetActorKind === "string" ? rule.targetActorKind.trim() : "";
    const targetActorKind = LLM_ROUTING_TARGET_KINDS.includes(rawKind) ? rawKind : LLM_ROUTING_TARGET_AUTO;
    const out = {
      enabled: rule?.enabled !== false,
      name: typeof rule?.name === "string" ? rule.name.trim() : "",
      match_roles: cleanStringList(rule?.matchRoles),
      match_kinds: cleanStringList(rule?.matchKinds).filter((kind) => ROUTING_KIND_OPTIONS.includes(kind)),
      match_labels: cleanLabelList(rule?.matchLabels),
      condition_prompt: typeof rule?.conditionPrompt === "string" ? rule.conditionPrompt.trim() : "",
      target_actor_kind: targetActorKind,
      target_model: typeof rule?.targetModel === "string" ? rule.targetModel.trim() : "",
    };
    if (id !== "") out.id = id;
    return out;
  });
}

/**
 * True iff two draft rule arrays represent the exact same ordered rule set.
 * Used for dirty-state detection so reverting an edit clears the dirty indicator.
 *
 * @param {readonly object[]} a
 * @param {readonly object[]} b
 * @returns {boolean}
 */
export function areRoutingDraftsEqual(a, b) {
  const left = Array.isArray(a) ? a : [];
  const right = Array.isArray(b) ? b : [];
  if (left.length !== right.length) return false;
  for (let i = 0; i < left.length; i += 1) {
    const x = left[i];
    const y = right[i];
    if (
      String(x?.id ?? "") !== String(y?.id ?? "") ||
      Boolean(x?.enabled) !== Boolean(y?.enabled) ||
      String(x?.name ?? "") !== String(y?.name ?? "") ||
      String(x?.conditionPrompt ?? "") !== String(y?.conditionPrompt ?? "") ||
      String(x?.targetActorKind ?? LLM_ROUTING_TARGET_AUTO) !==
        String(y?.targetActorKind ?? LLM_ROUTING_TARGET_AUTO) ||
      String(x?.targetModel ?? "") !== String(y?.targetModel ?? "")
    ) {
      return false;
    }
    const xRoles = Array.isArray(x?.matchRoles) ? x.matchRoles : [];
    const yRoles = Array.isArray(y?.matchRoles) ? y.matchRoles : [];
    if (xRoles.length !== yRoles.length || xRoles.some((v, idx) => v !== yRoles[idx])) return false;
    const xKinds = Array.isArray(x?.matchKinds) ? x.matchKinds : [];
    const yKinds = Array.isArray(y?.matchKinds) ? y.matchKinds : [];
    if (xKinds.length !== yKinds.length || xKinds.some((v, idx) => v !== yKinds[idx])) return false;
    const xLabels = Array.isArray(x?.matchLabels) ? x.matchLabels : [];
    const yLabels = Array.isArray(y?.matchLabels) ? y.matchLabels : [];
    if (xLabels.length !== yLabels.length || xLabels.some((v, idx) => v !== yLabels[idx])) return false;
  }
  return true;
}

/**
 * Validate every draft rule before `PUT /api/v1/llm-routing`.
 * Mirrors SQLite `CHECK` constraints (`design/fidelity-llm-routing.md` R3):
 *   * at least one Role, Kind, Label, or non-empty natural-language `conditionPrompt`;
 *   * `conditionPrompt` within `maxConditionChars`;
 *   * `targetModel` satisfies `isValidRoutingModelId` (no leading `-`).
 *
 * @param {readonly object[]} rules
 * @param {{max_rules?: number, max_condition_chars?: number}} [limits]
 * @returns {{valid: boolean, firstErrorKey: string|null, rowErrors: Array<{promptInvalid: boolean, modelInvalid: boolean}>}}
 */
export function validateRoutingDraft(rules, limits = {}) {
  const list = Array.isArray(rules) ? rules : [];
  const maxConditionChars = Number(limits?.max_condition_chars ?? ROUTING_DEFAULT_MAX_CONDITION_CHARS);
  let valid = true;
  let firstErrorKey = null;
  const rowErrors = list.map((rule) => {
    const roles = Array.isArray(rule?.matchRoles) ? rule.matchRoles : [];
    const kinds = Array.isArray(rule?.matchKinds) ? rule.matchKinds : [];
    const labels = cleanLabelList(rule?.matchLabels);
    const prompt = typeof rule?.conditionPrompt === "string" ? rule.conditionPrompt.trim() : "";
    const model = typeof rule?.targetModel === "string" ? rule.targetModel.trim() : "";

    const condOk =
      (prompt.length > 0 || roles.length > 0 || kinds.length > 0 || labels.length > 0) &&
      prompt.length <= maxConditionChars;
    if (!condOk && valid) {
      valid = false;
      firstErrorKey = "routing.draft.invalidCondition";
    }

    const modelOk = isValidRoutingModelId(model);
    if (!modelOk && valid) {
      valid = false;
      firstErrorKey = "routing.draft.invalidModel";
    }

    return {
      promptInvalid: !condOk,
      modelInvalid: !modelOk,
    };
  });

  return { valid, firstErrorKey, rowErrors };
}

/**
 * Project the four platform model catalog cards in canonical order (`claude, codex, pi, antigravity`).
 * An unavailable/unreported platform always returns `available: false` and `count: null` so the
 * component renders em dash `—` + `title` and never fabricates `0` (fidelity R2).
 *
 * @param {Record<string, readonly object[]>|null|undefined} modelsByKind
 */
export function buildPlatformCatalogCards(modelsByKind) {
  const map = modelsByKind && typeof modelsByKind === "object" ? modelsByKind : {};
  return LLM_MODEL_ACTOR_KINDS.map((platform) => {
    const rows = Array.isArray(map[platform]) ? map[platform] : [];
    const availableRows = rows.filter(
      (entry) =>
        entry !== null &&
        typeof entry === "object" &&
        typeof entry.model_id === "string" &&
        entry.model_id.trim() !== "" &&
        entry.available !== false &&
        entry.available !== 0,
    );
    if (availableRows.length === 0) {
      return {
        platform,
        available: false,
        count: null,
        previewText: null,
        allModelsTitle: null,
        sourcesTitle: null,
      };
    }

    const ids = availableRows.map((entry) => entry.model_id.trim());
    const preview = ids.slice(0, 2);
    const rest = ids.length - preview.length;
    const previewText = rest > 0 ? `${preview.join(" · ")} · +${rest}` : preview.join(" · ");

    const sources = [];
    for (const entry of availableRows) {
      const src = typeof entry.source === "string" ? entry.source.trim() : "";
      if (src !== "" && !sources.includes(src)) sources.push(src);
    }

    return {
      platform,
      available: true,
      count: ids.length,
      previewText,
      allModelsTitle: ids.join(", "),
      sourcesTitle: sources.length > 0 ? sources.join(" · ") : null,
    };
  });
}

/**
 * Build filtered combobox options for a rule's target model input.
 * Filters reported models by `targetKind` (or all 4 platforms when `auto`),
 * matches against `query` case-insensitively, and appends a validated custom
 * model ID option when `query` is valid and not already an exact match.
 *
 * @param {string} targetKind
 * @param {string} query
 * @param {Record<string, readonly object[]>|null|undefined} modelsByKind
 * @returns {Array<{key: string, modelId: string, platform: string|null, isCustom: boolean}>}
 */
export function buildModelComboboxOptions(targetKind, query, modelsByKind) {
  const map = modelsByKind && typeof modelsByKind === "object" ? modelsByKind : {};
  const kinds =
    targetKind === LLM_ROUTING_TARGET_AUTO || !LLM_MODEL_ACTOR_KINDS.includes(targetKind)
      ? LLM_MODEL_ACTOR_KINDS
      : [targetKind];
  const trimmed = typeof query === "string" ? query.trim() : "";
  const needle = trimmed.toLowerCase();

  const seen = new Set();
  const options = [];
  let exact = false;

  for (const kind of kinds) {
    const rows = Array.isArray(map[kind]) ? map[kind] : [];
    for (const entry of rows) {
      if (!entry || entry.available === false || entry.available === 0) continue;
      const modelId = typeof entry.model_id === "string" ? entry.model_id.trim() : "";
      if (modelId === "") continue;
      const dedupeKey = `${kind}::${modelId}`;
      if (seen.has(dedupeKey)) continue;
      seen.add(dedupeKey);

      const lowerModel = modelId.toLowerCase();
      if (needle !== "" && lowerModel === needle) exact = true;
      const display = typeof entry.display_name === "string" ? entry.display_name.toLowerCase() : "";
      if (
        needle !== "" &&
        !lowerModel.includes(needle) &&
        !display.includes(needle) &&
        !kind.includes(needle)
      ) {
        continue;
      }
      options.push({ key: dedupeKey, modelId, platform: kind, isCustom: false });
    }
  }

  if (trimmed !== "" && !exact && isValidRoutingModelId(trimmed)) {
    options.push({ key: `custom::${trimmed}`, modelId: trimmed, platform: null, isCustom: true });
  }

  return options;
}

/**
 * Format a multi-select pre-filter capsule summary (`All roles`, single item, or `first +N`).
 *
 * @param {readonly string[]} values
 * @param {string} allLabel
 * @returns {string}
 */
export function formatCapsuleSummary(values, allLabel) {
  const list = Array.isArray(values) ? values : [];
  if (list.length === 0) return allLabel;
  if (list.length === 1) return list[0];
  return `${list[0]} +${list.length - 1}`;
}

/**
 * Derive deduplicated role options for the Role pre-filter capsule:
 * board-derived roster roles first, followed by any roles referenced in existing draft rules.
 *
 * @param {readonly {name?: string}[]} roster
 * @param {readonly {matchRoles?: readonly string[]}[]} draftRules
 * @returns {string[]}
 */
export function deriveRoutingRoleOptions(roster, draftRules = []) {
  const seen = new Set();
  const out = [];
  const push = (raw) => {
    const name = typeof raw === "string" ? raw.trim() : "";
    if (name === "" || seen.has(name)) return;
    seen.add(name);
    out.push(name);
  };
  for (const row of Array.isArray(roster) ? roster : []) push(row?.name);
  for (const rule of Array.isArray(draftRules) ? draftRules : []) {
    for (const role of Array.isArray(rule?.matchRoles) ? rule.matchRoles : []) push(role);
  }
  return out;
}

/**
 * Derive deduplicated, sorted label options for the Label pre-filter capsule:
 * merges `board.labels`, task card labels, and any labels referenced in existing
 * draft rules (case-insensitively deduplicated, preserving first-seen display name).
 *
 * @param {readonly (string|{display_name?: string, name?: string})[]} [boardLabels]
 * @param {readonly {labels?: readonly (string|{display_name?: string, name?: string})[]}[]} [tasks]
 * @param {readonly {matchLabels?: readonly string[]}[]} [draftRules]
 * @returns {string[]}
 */
export function deriveRoutingLabelOptions(boardLabels = [], tasks = [], draftRules = []) {
  const byNorm = new Map();
  const push = (raw) => {
    const label =
      typeof raw === "string"
        ? raw.trim()
        : typeof raw?.display_name === "string"
          ? raw.display_name.trim()
          : typeof raw?.name === "string"
            ? raw.name.trim()
            : "";
    if (label === "") return;
    const norm = label.toLowerCase();
    if (!byNorm.has(norm)) byNorm.set(norm, label);
  };
  for (const entry of Array.isArray(boardLabels) ? boardLabels : []) push(entry);
  for (const task of Array.isArray(tasks) ? tasks : []) {
    for (const label of Array.isArray(task?.labels) ? task.labels : []) push(label);
  }
  for (const rule of Array.isArray(draftRules) ? draftRules : []) {
    for (const label of Array.isArray(rule?.matchLabels) ? rule.matchLabels : []) push(label);
  }
  return [...byNorm.values()].sort((a, b) => a.localeCompare(b, undefined, { sensitivity: "base" }));
}

/** Elapsed pending threshold (ms) after which B28 displays the supervisor slow hint. */
export const ROUTING_BOOTSTRAP_SLOW_MS = 30_000;

/**
 * Normalize a wire `bootstrap` object from `GET /api/v1/llm-routing` or
 * `POST /api/v1/llm-routing/bootstrap` (0018 / TP-0751).
 *
 * @param {object|null|undefined} raw
 */
export function normalizeWireBootstrap(raw) {
  if (!raw || typeof raw !== "object" || typeof raw.id !== "string" || raw.id.trim() === "") {
    return null;
  }
  const status = LLM_ROUTING_BOOTSTRAP_STATUSES.includes(raw.status)
    ? raw.status
    : LLM_ROUTING_BOOTSTRAP_STATUS.PENDING;
  const lang = LLM_ROUTING_BOOTSTRAP_LANGS.includes(raw.lang)
    ? raw.lang
    : LLM_ROUTING_BOOTSTRAP_LANG.EN;
  return {
    id: raw.id.trim(),
    status,
    lang,
    createdAt: typeof raw.created_at === "string" ? raw.created_at : null,
    settledAt: typeof raw.settled_at === "string" ? raw.settled_at : null,
    lastError: typeof raw.last_error === "string" && raw.last_error.trim() !== "" ? raw.last_error.trim() : null,
    generatedCount: Array.isArray(raw.generated_rules) ? raw.generated_rules.length : 0,
  };
}

/**
 * Derive the empty-state bootstrap UI phase (`"idle" | "pending" | "failed"`)
 * for `[data-routing-empty][data-routing-bootstrap-state]`.
 *
 * @param {{status?: string}|null|undefined} bootstrap
 * @param {boolean} [submitting]
 * @returns {"idle"|"pending"|"failed"}
 */
export function deriveBootstrapUiState(bootstrap, submitting = false) {
  if (submitting || bootstrap?.status === LLM_ROUTING_BOOTSTRAP_STATUS.PENDING) {
    return LLM_ROUTING_BOOTSTRAP_STATUS.PENDING;
  }
  if (bootstrap?.status === LLM_ROUTING_BOOTSTRAP_STATUS.FAILED) {
    return LLM_ROUTING_BOOTSTRAP_STATUS.FAILED;
  }
  return "idle";
}
