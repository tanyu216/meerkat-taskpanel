/**
 * B28.3 · LLM routing rules & model catalog store (0017 / ADR 0055 / TP-0750).
 *
 * Owns:
 *   * `GET /api/v1/llm-routing` snapshot (`savedRules`, `modelsByKind`, `limits`);
 *   * editable `draftRules` + dirty detection (`areRoutingDraftsEqual`), client validation,
 *     discard, and single atomic `PUT /api/v1/llm-routing` save;
 *   * SSE `llm_routing.updated` subscription via `onActivityStream` (zero second EventSource):
 *     silently updates `draftRules` when clean, preserves `draftRules` when dirty while still
 *     refreshing `savedRules` and `modelsByKind`.
 */
import { reactive } from "vue";

import { errorTextKey } from "../i18n/messages.mjs";
import {
  ERROR_CODE,
  LLM_MODEL_ACTOR_KINDS,
  LLM_ROUTING_BOOTSTRAP_LANG,
  LLM_ROUTING_BOOTSTRAP_LANGS,
  LLM_ROUTING_BOOTSTRAP_STATUS,
  LLM_ROUTING_TARGET_KINDS,
} from "../lib/board-enums.js";
import { invalidatesLlmRouting } from "../lib/events.js";
import {
  ROUTING_DEFAULT_MAX_CONDITION_CHARS,
  ROUTING_DEFAULT_MAX_RULES,
  areRoutingDraftsEqual,
  cloneDraftRules,
  createEmptyRoutingRule,
  normalizeWireBootstrap,
  normalizeWireRule,
  serializeRulesForSave,
  validateRoutingDraft,
} from "../lib/llm-routing.js";
import { api } from "../services/api.js";

import { onActivityStream } from "./board.js";
import { view } from "./ui.js";

const SSE_DEBOUNCE_MS = 250;

function emptyModelsByKind() {
  return Object.fromEntries(LLM_MODEL_ACTOR_KINDS.map((kind) => [kind, []]));
}

function normalizeModelsByKind(raw) {
  const source = raw && typeof raw === "object" ? raw : {};
  return Object.fromEntries(
    LLM_MODEL_ACTOR_KINDS.map((kind) => [kind, Array.isArray(source[kind]) ? source[kind] : []]),
  );
}

/** @type {{savedRules: object[], draftRules: object[], modelsByKind: Record<string, object[]>, limits: {max_rules: number, max_condition_chars: number}, bootstrap: object|null, bootstrapSubmitting: boolean, bootstrapCanceling: boolean, bootstrapEvent: {seq: number, kind: string|null, count: number}, loading: boolean, loaded: boolean, saving: boolean, stale: boolean, errorKey: string|null, rowErrors: Array<{promptInvalid: boolean, modelInvalid: boolean}>}} */
export const llmRouting = reactive({
  savedRules: [],
  draftRules: [],
  modelsByKind: emptyModelsByKind(),
  limits: {
    max_rules: ROUTING_DEFAULT_MAX_RULES,
    max_condition_chars: ROUTING_DEFAULT_MAX_CONDITION_CHARS,
  },
  bootstrap: null,
  bootstrapSubmitting: false,
  bootstrapCanceling: false,
  bootstrapEvent: { seq: 0, kind: null, count: 0 },
  loading: false,
  loaded: false,
  saving: false,
  stale: false,
  errorKey: null,
  rowErrors: [],
});

let loadToken = 0;
let nextDraftId = 1;
let refreshTimer = null;

/** Generate a fresh unique client rule id (not colliding with existing saved/draft ids). */
function allocateRuleId() {
  const used = new Set([
    ...llmRouting.savedRules.map((r) => r.id),
    ...llmRouting.draftRules.map((r) => r.id),
  ]);
  while (used.has(`rule_${String(nextDraftId).padStart(2, "0")}`)) nextDraftId += 1;
  const id = `rule_${String(nextDraftId).padStart(2, "0")}`;
  nextDraftId += 1;
  return id;
}

/** True iff the editable draft diverges from the last saved snapshot. */
export function isRoutingDirty() {
  return !areRoutingDraftsEqual(llmRouting.draftRules, llmRouting.savedRules);
}

/** Map of `rule_id -> 1-based rank` for B16 drawer provenance display (`routed #N`). */
export function routingRuleRankMap() {
  const map = new Map();
  llmRouting.savedRules.forEach((rule, index) => {
    if (typeof rule?.id === "string" && rule.id !== "") map.set(rule.id, index + 1);
  });
  return map;
}

function clearValidation() {
  llmRouting.errorKey = null;
  llmRouting.rowErrors = llmRouting.draftRules.map(() => ({
    promptInvalid: false,
    modelInvalid: false,
  }));
}

function ensureRowError(index) {
  while (llmRouting.rowErrors.length < llmRouting.draftRules.length) {
    llmRouting.rowErrors.push({ promptInvalid: false, modelInvalid: false });
  }
  return llmRouting.rowErrors[index] ?? null;
}

function applySnapshot(data, { preserveDirty = true } = {}) {
  const wasDirty = llmRouting.loaded && isRoutingDirty();
  const prevBootstrapStatus = llmRouting.bootstrap?.status ?? null;
  const nextSaved = (Array.isArray(data?.rules) ? data.rules : []).map((rule, index) =>
    normalizeWireRule(rule, index),
  );
  const nextBootstrap = normalizeWireBootstrap(data?.bootstrap);

  llmRouting.savedRules = nextSaved;
  llmRouting.modelsByKind = normalizeModelsByKind(data?.models_by_kind);
  llmRouting.limits = {
    max_rules: Number(data?.limits?.max_rules ?? ROUTING_DEFAULT_MAX_RULES),
    max_condition_chars: Number(
      data?.limits?.max_condition_chars ?? ROUTING_DEFAULT_MAX_CONDITION_CHARS,
    ),
  };
  llmRouting.bootstrap = nextBootstrap;
  llmRouting.loaded = true;
  llmRouting.stale = false;

  if (!preserveDirty || !wasDirty) {
    llmRouting.draftRules = cloneDraftRules(nextSaved);
    clearValidation();
  }

  if (
    prevBootstrapStatus === LLM_ROUTING_BOOTSTRAP_STATUS.PENDING &&
    nextBootstrap?.status === LLM_ROUTING_BOOTSTRAP_STATUS.COMPLETED &&
    nextSaved.length > 0
  ) {
    llmRouting.bootstrapEvent = {
      seq: llmRouting.bootstrapEvent.seq + 1,
      kind: LLM_ROUTING_BOOTSTRAP_STATUS.COMPLETED,
      count: nextSaved.length,
    };
  }
}

/**
 * Fetch `GET /api/v1/llm-routing`.
 * When `draftRules` is clean (or not yet loaded), silently syncs `draftRules`;
 * when dirty, updates `savedRules` and `modelsByKind` without clobbering user input.
 *
 * @param {{silent?: boolean}} [options]
 */
export async function loadLlmRouting(options = {}) {
  const token = ++loadToken;
  if (!options.silent) llmRouting.loading = true;
  try {
    const data = await api.llmRouting();
    if (token !== loadToken) return llmRouting.savedRules;
    applySnapshot(data, { preserveDirty: true });
  } catch (err) {
    if (token === loadToken && !options.silent) {
      llmRouting.errorKey = errorTextKey(err);
    }
  } finally {
    if (token === loadToken && !options.silent) llmRouting.loading = false;
  }
  return llmRouting.savedRules;
}

/** Append a new empty enabled rule to the draft (bounded by `limits.max_rules`). */
export function addRoutingRule() {
  if (llmRouting.draftRules.length >= llmRouting.limits.max_rules) return null;
  const created = createEmptyRoutingRule(allocateRuleId());
  llmRouting.draftRules.push(created);
  llmRouting.rowErrors.push({ promptInvalid: false, modelInvalid: false });
  llmRouting.errorKey = null;
  return created;
}

/** Delete a draft rule at `index`. */
export function deleteRoutingRule(index) {
  if (index < 0 || index >= llmRouting.draftRules.length) return;
  llmRouting.draftRules.splice(index, 1);
  llmRouting.rowErrors.splice(index, 1);
  llmRouting.errorKey = null;
}

/** Reorder a draft rule by `delta` (`-1` up, `+1` down). */
export function moveRoutingRule(index, delta) {
  const nextIndex = index + delta;
  if (
    index < 0 ||
    index >= llmRouting.draftRules.length ||
    nextIndex < 0 ||
    nextIndex >= llmRouting.draftRules.length
  ) {
    return;
  }
  const [item] = llmRouting.draftRules.splice(index, 1);
  llmRouting.draftRules.splice(nextIndex, 0, item);
  const [err] = llmRouting.rowErrors.splice(index, 1);
  llmRouting.rowErrors.splice(nextIndex, 0, err ?? { promptInvalid: false, modelInvalid: false });
  llmRouting.errorKey = null;
}

/** Toggle a draft rule's enabled switch. */
export function toggleRoutingRuleEnabled(index, enabled) {
  const rule = llmRouting.draftRules[index];
  if (!rule) return;
  rule.enabled = Boolean(enabled);
  llmRouting.errorKey = null;
}

/** Toggle a role inside `matchRoles` (`"all"` clears all selected roles). */
export function toggleRoutingRuleRole(index, roleOrAll) {
  const rule = llmRouting.draftRules[index];
  if (!rule) return;
  if (roleOrAll === "all") {
    rule.matchRoles = [];
  } else {
    const pos = rule.matchRoles.indexOf(roleOrAll);
    if (pos === -1) rule.matchRoles.push(roleOrAll);
    else rule.matchRoles.splice(pos, 1);
  }
  const rowErr = ensureRowError(index);
  if (rowErr) rowErr.promptInvalid = false;
  llmRouting.errorKey = null;
}

/** Toggle a card kind inside `matchKinds` (`"all"` clears all selected kinds). */
export function toggleRoutingRuleKind(index, kindOrAll) {
  const rule = llmRouting.draftRules[index];
  if (!rule) return;
  if (kindOrAll === "all") {
    rule.matchKinds = [];
  } else {
    const pos = rule.matchKinds.indexOf(kindOrAll);
    if (pos === -1) rule.matchKinds.push(kindOrAll);
    else rule.matchKinds.splice(pos, 1);
  }
  const rowErr = ensureRowError(index);
  if (rowErr) rowErr.promptInvalid = false;
  llmRouting.errorKey = null;
}

/** Toggle a card label inside `matchLabels` (`"all"` clears all selected labels). */
export function toggleRoutingRuleLabel(index, labelOrAll) {
  const rule = llmRouting.draftRules[index];
  if (!rule) return;
  if (!Array.isArray(rule.matchLabels)) rule.matchLabels = [];
  if (labelOrAll === "all") {
    rule.matchLabels = [];
  } else {
    const trimmed = typeof labelOrAll === "string" ? labelOrAll.trim() : "";
    if (trimmed === "") return;
    const needle = trimmed.toLowerCase();
    const pos = rule.matchLabels.findIndex((entry) => String(entry ?? "").trim().toLowerCase() === needle);
    if (pos === -1) rule.matchLabels.push(trimmed);
    else rule.matchLabels.splice(pos, 1);
  }
  const rowErr = ensureRowError(index);
  if (rowErr) rowErr.promptInvalid = false;
  llmRouting.errorKey = null;
}

/** Update a draft rule's natural-language condition prompt. */
export function setRoutingRulePrompt(index, value) {
  const rule = llmRouting.draftRules[index];
  if (!rule) return;
  rule.conditionPrompt = String(value ?? "");
  const rowErr = ensureRowError(index);
  if (rowErr) rowErr.promptInvalid = false;
  llmRouting.errorKey = null;
}

/** Update a draft rule's target platform (`auto` or one of the 4 loop kinds). */
export function setRoutingRuleTargetKind(index, kind) {
  const rule = llmRouting.draftRules[index];
  if (!rule) return;
  if (!LLM_ROUTING_TARGET_KINDS.includes(kind)) return;
  rule.targetActorKind = kind;
  llmRouting.errorKey = null;
}

/** Update a draft rule's target model ID. */
export function setRoutingRuleTargetModel(index, value) {
  const rule = llmRouting.draftRules[index];
  if (!rule) return;
  rule.targetModel = String(value ?? "");
  const rowErr = ensureRowError(index);
  if (rowErr) rowErr.modelInvalid = false;
  llmRouting.errorKey = null;
}

/** Revert the draft back to the latest saved snapshot. */
export function discardRoutingDraft() {
  llmRouting.draftRules = cloneDraftRules(llmRouting.savedRules);
  clearValidation();
}

/**
 * Validate the current draft and persist atomically via `PUT /api/v1/llm-routing`.
 *
 * @returns {Promise<{ok: boolean, error?: unknown}>}
 */
export async function saveLlmRouting() {
  const validation = validateRoutingDraft(llmRouting.draftRules, llmRouting.limits);
  llmRouting.rowErrors = validation.rowErrors;
  if (!validation.valid) {
    llmRouting.errorKey = validation.firstErrorKey;
    return { ok: false };
  }

  llmRouting.saving = true;
  llmRouting.errorKey = null;
  try {
    const saved = await api.saveLlmRouting({
      rules: serializeRulesForSave(llmRouting.draftRules),
    });
    applySnapshot(saved, { preserveDirty: false });
    return { ok: true };
  } catch (err) {
    if (err?.code === ERROR_CODE.VALIDATION_FAILED) {
      const field = String(err?.details?.field ?? "");
      if (field.includes("target_model")) llmRouting.errorKey = "routing.draft.invalidModel";
      else if (field.includes("condition") || field.includes("match_")) {
        llmRouting.errorKey = "routing.draft.invalidCondition";
      } else {
        llmRouting.errorKey = errorTextKey(err);
      }
    } else {
      llmRouting.errorKey = errorTextKey(err);
    }
    return { ok: false, error: err };
  } finally {
    llmRouting.saving = false;
  }
}

/**
 * Trigger one-click empty-table routing bootstrap (`POST /api/v1/llm-routing/bootstrap`).
 *
 * @param {string} [lang]
 * @returns {Promise<{ok: boolean, bootstrap?: object|null, error?: unknown}>}
 */
export async function triggerLlmRoutingBootstrap(lang = LLM_ROUTING_BOOTSTRAP_LANG.EN) {
  const normalizedLang = LLM_ROUTING_BOOTSTRAP_LANGS.includes(lang)
    ? lang
    : LLM_ROUTING_BOOTSTRAP_LANG.EN;
  llmRouting.bootstrapSubmitting = true;
  llmRouting.errorKey = null;
  try {
    const res = await api.bootstrapLlmRouting({ lang: normalizedLang });
    const bootstrap = normalizeWireBootstrap(res?.bootstrap);
    llmRouting.bootstrap = bootstrap;
    return { ok: true, bootstrap };
  } catch (err) {
    if (err?.code === ERROR_CODE.ROUTING_RULES_NOT_EMPTY) {
      await loadLlmRouting({ silent: true });
      llmRouting.errorKey = "routing.bootstrap.rulesNotEmpty";
    } else {
      llmRouting.errorKey = errorTextKey(err);
    }
    return { ok: false, error: err };
  } finally {
    llmRouting.bootstrapSubmitting = false;
  }
}

/**
 * Cancel the currently pending routing bootstrap (`POST /api/v1/llm-routing/bootstrap/:id/cancel`).
 *
 * @returns {Promise<{ok: boolean, bootstrap?: object|null, error?: unknown}>}
 */
export async function cancelLlmRoutingBootstrap() {
  const id = llmRouting.bootstrap?.id;
  if (!id) return { ok: false };
  llmRouting.bootstrapCanceling = true;
  llmRouting.errorKey = null;
  try {
    const res = await api.cancelLlmRoutingBootstrap(id);
    const bootstrap = normalizeWireBootstrap(res?.bootstrap);
    llmRouting.bootstrap = bootstrap;
    return { ok: true, bootstrap };
  } catch (err) {
    await loadLlmRouting({ silent: true });
    llmRouting.errorKey = errorTextKey(err);
    return { ok: false, error: err };
  } finally {
    llmRouting.bootstrapCanceling = false;
  }
}

/**
 * React to an incoming SSE activity frame:
 *   * ignores non-`llm_routing.updated` frames;
 *   * off-view events mark `stale` without background traffic;
 *   * on-view events coalesce into one trailing debounced silent refresh
 *     (which silently updates clean drafts and preserves dirty drafts).
 *
 * @param {object} activity
 * @param {{schedule?: (fn: () => void, ms: number) => unknown, cancel?: (timer: unknown) => void, delayMs?: number}} [options]
 */
export function handleLlmRoutingActivity(activity, options = {}) {
  if (!invalidatesLlmRouting(activity?.event)) return;
  if (view.value !== "agents") {
    llmRouting.stale = true;
    return;
  }
  const schedule =
    options.schedule ??
    ((fn, ms) => {
      const timer = setTimeout(fn, ms);
      timer?.unref?.();
      return timer;
    });
  const cancel = options.cancel ?? ((timer) => clearTimeout(timer));
  const delayMs = options.delayMs ?? SSE_DEBOUNCE_MS;

  if (refreshTimer !== null) cancel(refreshTimer);
  refreshTimer = schedule(async () => {
    refreshTimer = null;
    if (view.value !== "agents") {
      llmRouting.stale = true;
      return;
    }
    await loadLlmRouting({ silent: true });
  }, delayMs);
}

/* Subscribe once to the board's single live stream (zero second EventSource). */
onActivityStream((activity) => handleLlmRoutingActivity(activity));

/** Reset store state (used by unit tests). */
export function resetLlmRoutingStore() {
  loadToken += 1;
  nextDraftId = 1;
  if (refreshTimer !== null) {
    clearTimeout(refreshTimer);
    refreshTimer = null;
  }
  llmRouting.savedRules = [];
  llmRouting.draftRules = [];
  llmRouting.modelsByKind = emptyModelsByKind();
  llmRouting.limits = {
    max_rules: ROUTING_DEFAULT_MAX_RULES,
    max_condition_chars: ROUTING_DEFAULT_MAX_CONDITION_CHARS,
  };
  llmRouting.bootstrap = null;
  llmRouting.bootstrapSubmitting = false;
  llmRouting.bootstrapCanceling = false;
  llmRouting.bootstrapEvent = { seq: 0, kind: null, count: 0 };
  llmRouting.loading = false;
  llmRouting.loaded = false;
  llmRouting.saving = false;
  llmRouting.stale = false;
  llmRouting.errorKey = null;
  llmRouting.rowErrors = [];
}
