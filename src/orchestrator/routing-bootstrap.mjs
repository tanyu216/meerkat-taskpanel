/**
 * Supervisor one-click LLM routing bootstrap synthesizer (0018 / ADR 0055 / TP-0751).
 *
 * Consumes `pending` rows from `llm_routing_bootstraps` via `taskctl`:
 *   1. Collects live host truth (`BootstrapContext`):
 *        - `agents`: `primary_kind`, `effective_kind_order`, and online loop CLIs;
 *        - `roles`: discovered roles from `loadRoles()` (`lanes`, `installed_on`,
 *          `available_carriers`, `single_platform_carrier`, `summary`, `shapes`,
 *          `responsibilities`);
 *        - `models_by_kind`: if the board's `agent_kind_models` is empty or
 *          missing any online platform, immediately runs `syncModelCatalog()`
 *          before synthesis (eliminating cold-start empty catalogs).
 *   2. Calls the primary agent (`opts.actorKind` default model) in an isolated,
 *      zero-tool read-only session (hard timeout `45s`, reusing
 *      `invokePrimaryRouter`) to generate 3–8 ordered rules in the requested
 *      `lang` (`zh` | `en`).
 *   3. Runs deterministic post-validation to block hallucinated roles, infeasible
 *      carriers, unreported models, and leading-`-` CLI flag injection.
 *   4. Settles atomically via `taskctl llm bootstrap complete <id> --file -`
 *      (CAS empty-table guard) or `taskctl llm bootstrap fail <id> --reason ...`.
 *
 * Node builtins only; speaks to the board exclusively through `taskctl` (TS-10).
 */

import { homedir } from "node:os";

import {
  LLM_MODEL_ACTOR_KINDS,
  LLM_ROUTING_BOOTSTRAP_LANG,
  LLM_ROUTING_BOOTSTRAP_LANGS,
  LLM_ROUTING_BOOTSTRAP_STATUS,
  LLM_ROUTING_TARGET_AUTO,
  TASK_KIND,
} from "../foundation/board-vocabulary.mjs";
import { BOARD_ACTOR_ID, SYSTEM_KIND, UNKNOWN_VALUE } from "../foundation/constants.mjs";
import { ERROR_CODE } from "../foundation/errors.mjs";
import {
  LLM_ROUTING_BOOTSTRAP_MAX_ERROR_CHARS,
  LLM_ROUTING_BOOTSTRAP_MAX_RULES,
  LLM_ROUTING_BOOTSTRAP_TIMEOUT_MS,
  LLM_ROUTING_MAX_CONDITION_CHARS,
  LLM_ROUTING_MAX_NAME_CHARS,
  LLM_ROUTING_MAX_RULE_ID_CHARS,
  computeFeasibleCarriers,
  isValidModelId,
} from "../foundation/llm-routing.mjs";
import { effectiveKindOrder, loadRoles } from "../foundation/roles.mjs";

import { syncModelCatalog } from "./model-catalog.mjs";
import { availableKinds } from "./platforms.mjs";
import { runCli, runCliAsync } from "./runtime.mjs";
import { invokePrimaryRouter } from "./semantic-router.mjs";

export { LLM_ROUTING_BOOTSTRAP_MAX_RULES, LLM_ROUTING_BOOTSTRAP_TIMEOUT_MS };

/** Routable card kinds allowed in generated `match_kinds`. */
const BOOTSTRAP_ALLOWED_KINDS = Object.freeze([
  TASK_KIND.TASK,
  TASK_KIND.REVIEW,
  TASK_KIND.EVOLUTION,
]);

/** Clip a string to a maximum character bound. */
function clipText(value, max) {
  const text = String(value ?? "").trim();
  return text.length > max ? text.slice(0, max) : text;
}

/** Filter a platform's model list down to available, valid model entries. */
function availableModelsOf(list) {
  if (!Array.isArray(list)) return [];
  const out = [];
  const seen = new Set();
  for (const entry of list) {
    if (entry === null || typeof entry !== "object") continue;
    if (entry.available === false || entry.available === 0) continue;
    const modelId = String(entry.model_id ?? entry.modelId ?? "").trim();
    if (!isValidModelId(modelId) || seen.has(modelId)) continue;
    seen.add(modelId);
    out.push({
      model_id: modelId,
      display_name: String(entry.display_name ?? entry.displayName ?? modelId).trim() || modelId,
      is_default: entry.is_default === true || entry.isDefault === true || entry.is_default === 1,
      source: String(entry.source ?? "").trim() || "cli_probe",
    });
  }
  return out;
}

/** Normalize a `models_by_kind` map across all four loop platforms. */
function normalizeModelsMap(rawMap) {
  const source = rawMap !== null && typeof rawMap === "object" ? rawMap : {};
  /** @type {Record<string, Array<{model_id: string, display_name: string, is_default: boolean, source: string}>>} */
  const out = {};
  for (const kind of LLM_MODEL_ACTOR_KINDS) {
    out[kind] = availableModelsOf(source[kind]);
  }
  return out;
}

/** True iff every online platform has at least one reported available model. */
function modelsCoverOnlineKinds(modelsByKind, onlineKinds) {
  if (!Array.isArray(onlineKinds) || onlineKinds.length === 0) {
    return LLM_MODEL_ACTOR_KINDS.some((kind) => availableModelsOf(modelsByKind?.[kind]).length > 0);
  }
  return onlineKinds.every((kind) => availableModelsOf(modelsByKind?.[kind]).length > 0);
}

/**
 * Collect live host `agents + roles + models_by_kind` for one-click routing
 * bootstrap (TP-0751 §3).
 *
 * When `models_by_kind` is empty or does not cover every online platform, runs
 * `syncModelCatalog` immediately before returning so cold-start hosts never
 * synthesize against an empty model list.
 *
 * @param {{
 *   opts?: object,
 *   home?: string,
 *   env?: NodeJS.ProcessEnv,
 *   rolesDir?: string|null,
 *   primaryKind?: string,
 *   kindOrder?: string|string[]|null,
 *   stateDir?: string|null,
 *   modelsByKind?: Record<string, object[]>|null,
 *   availableKindsOverride?: readonly string[]|null,
 *   roleSet?: object|null,
 *   dryRun?: boolean,
 *   bins?: Record<string, string>,
 *   installed?: Record<string, boolean>,
 *   timeoutMs?: number,
 *   spawn?: Function,
 *   run?: typeof runCli,
 *   runAsync?: typeof runCliAsync,
 *   syncModels?: typeof syncModelCatalog,
 *   log?: (line: string, meta?: object) => void,
 * }} [input]
 */
export async function collectBootstrapContext(input = {}) {
  const opts = input.opts ?? {};
  const env = input.env ?? process.env;
  const primaryKind = LLM_MODEL_ACTOR_KINDS.includes(input.primaryKind ?? opts.actorKind)
    ? (input.primaryKind ?? opts.actorKind)
    : "claude";
  const kindOrder = input.kindOrder ?? opts.kindOrder ?? null;
  const order = effectiveKindOrder(primaryKind, kindOrder);
  const home =
    typeof input.home === "string" && input.home !== ""
      ? input.home
      : typeof opts.home === "string" && opts.home !== ""
        ? opts.home
        : env.HOME || env.USERPROFILE || homedir();
  const rolesDir = input.rolesDir ?? opts.rolesDir ?? null;
  const dryRun = input.dryRun === true || opts.dryRun === true;
  const hasOptsCli = typeof opts.cli === "string" && opts.cli !== "";
  const run = typeof input.run === "function" ? input.run : hasOptsCli ? runCli : null;
  const runAsync =
    typeof input.runAsync === "function"
      ? input.runAsync
      : hasOptsCli
        ? runCliAsync
        : async () => ({ ok: false, error: "no board CLI runner configured" });
  const readBoardModels = async () => {
    if (typeof input.run === "function") {
      return input.run(opts, BOARD_ACTOR_ID, ["llm", "models", "list"], {
        actorKind: SYSTEM_KIND,
      });
    }
    if (typeof input.runAsync === "function") {
      return await input.runAsync(opts, BOARD_ACTOR_ID, ["llm", "models", "list"], {
        actorKind: SYSTEM_KIND,
      });
    }
    if (run !== null) {
      return run(opts, BOARD_ACTOR_ID, ["llm", "models", "list"], {
        actorKind: SYSTEM_KIND,
      });
    }
    return { ok: false, error: "no board CLI runner configured" };
  };
  const syncModels = typeof input.syncModels === "function" ? input.syncModels : syncModelCatalog;
  const log = typeof input.log === "function" ? input.log : () => {};

  let onlineSet;
  if (Array.isArray(input.availableKindsOverride)) {
    onlineSet = new Set(
      input.availableKindsOverride.filter((k) => LLM_MODEL_ACTOR_KINDS.includes(k)),
    );
  } else if (input.installed !== undefined && input.installed !== null) {
    onlineSet = new Set(
      LLM_MODEL_ACTOR_KINDS.filter((k) => input.installed[k] === true),
    );
  } else if (typeof opts.kindAvailable === "function") {
    onlineSet = new Set(LLM_MODEL_ACTOR_KINDS.filter((k) => opts.kindAvailable(k) === true));
  } else {
    onlineSet = availableKinds({ env });
  }

  const onlineKinds = order.filter((kind) => onlineSet.has(kind));
  const platforms = order.map((kind) => ({
    actor_kind: kind,
    available: onlineSet.has(kind),
    is_primary: kind === primaryKind,
  }));

  const roleSet =
    input.roleSet ??
    loadRoles({
      home,
      primaryKind,
      kindOrder,
      explicitDir: rolesDir,
    });

  const roles = (Array.isArray(roleSet?.roles) ? roleSet.roles : []).map((role) => {
    const installedOn = Array.isArray(role.installedOn) ? [...role.installedOn] : [];
    const carriers = computeFeasibleCarriers({
      installedOn,
      availableKinds: onlineKinds,
    });
    return {
      id: String(role.id ?? ""),
      agent: String(role.agent ?? ""),
      title: String(role.title ?? role.agent ?? ""),
      lanes: Array.isArray(role.lanes) ? [...role.lanes] : [],
      installed_on: installedOn,
      available_carriers: carriers,
      single_platform_carrier: installedOn.length === 1 ? installedOn[0] : null,
      summary: clipText(role.summary ?? "", 240),
      shapes: Array.isArray(role.shapes) ? role.shapes.slice(0, 12) : [],
      responsibilities: Array.isArray(role.responsibilities)
        ? role.responsibilities.slice(0, 12).map((item) => clipText(item, 200))
        : [],
    };
  });

  // Read existing board model catalog if caller did not supply one.
  let rawModelsByKind = input.modelsByKind ?? null;
  if (rawModelsByKind === null) {
    const read = await readBoardModels();
    rawModelsByKind = read?.ok === true ? read.data?.models_by_kind ?? {} : {};
  }
  let modelsByKind = normalizeModelsMap(rawModelsByKind);

  // Cold-start guard: if models are empty or miss any online platform, probe & sync now.
  let probed = false;
  if (!modelsCoverOnlineKinds(modelsByKind, onlineKinds)) {
    probed = true;
    const syncRes = await syncModels({
      opts: dryRun ? { ...opts, dryRun: true } : opts,
      stateDir: input.stateDir ?? null,
      kinds: LLM_MODEL_ACTOR_KINDS,
      home,
      env,
      bins: input.bins,
      installed:
        input.installed ??
        Object.fromEntries(LLM_MODEL_ACTOR_KINDS.map((k) => [k, onlineSet.has(k)])),
      timeoutMs: input.timeoutMs,
      minIntervalMs: 0,
      spawn: input.spawn,
      runAsync,
      log,
    });

    // Prefer fresh board state when synced; fall back to probed results in memory (and in dry-run).
    if (!dryRun) {
      const refreshed = await readBoardModels();
      if (refreshed?.ok === true && refreshed.data?.models_by_kind !== undefined) {
        modelsByKind = normalizeModelsMap(refreshed.data.models_by_kind);
      }
    }
    if (syncRes?.results && typeof syncRes.results === "object") {
      for (const kind of LLM_MODEL_ACTOR_KINDS) {
        if (modelsByKind[kind].length === 0 && Array.isArray(syncRes.results[kind]?.models)) {
          modelsByKind[kind] = availableModelsOf(syncRes.results[kind].models);
        }
      }
    }
  }

  return {
    agents: {
      primary_kind: primaryKind,
      effective_kind_order: order,
      available_kinds: onlineKinds,
      platforms,
    },
    roles,
    models_by_kind: modelsByKind,
    probed,
  };
}

/**
 * Build the zero-tool synthesis system and user prompts for generating 3–8
 * ordered routing rules from `BootstrapContext` (TP-0751 §4).
 *
 * @param {object} context
 * @param {string} [lang]
 * @returns {{systemPrompt: string, userPrompt: string}}
 */
export function buildBootstrapPrompts(context, lang = LLM_ROUTING_BOOTSTRAP_LANG.EN) {
  const normalizedLang = LLM_ROUTING_BOOTSTRAP_LANGS.includes(lang)
    ? lang
    : LLM_ROUTING_BOOTSTRAP_LANG.EN;
  const langInstruction =
    normalizedLang === LLM_ROUTING_BOOTSTRAP_LANG.ZH
      ? "Write every rule `name` (<= 80 chars) and `condition_prompt` (<= 1000 chars) in concise Simplified Chinese (简体中文)."
      : "Write every rule `name` (<= 80 chars) and `condition_prompt` (<= 1000 chars) in concise English.";

  const systemPrompt = [
    "You are an isolated, zero-tool LLM routing rule architect for Meerkat TaskPanel.",
    "You have NO tools and must NOT attempt to run commands or read files.",
    "Output ONLY a valid JSON object matching this exact schema (no prose outside JSON):",
    '{"rules":[{"id":"boot_01","enabled":true,"name":"<short title>","match_roles":[],"match_kinds":[],"match_labels":[],"condition_prompt":"<natural language traits or empty string for pure Role/Kind/Label rules>","target_actor_kind":"auto|claude|codex|pi|antigravity","target_model":"<exact model_id>"}]}',
    "",
    "Strict design & physical feasibility rules:",
    "1. Generate 3 to 8 ordered rules from most specific / highest-complexity at rank #1 to more general rules below. Leave unmatched fallback to the system's built-in Default fallback row (do NOT emit an empty catch-all rule).",
    `2. ${langInstruction}`,
    "3. Every entry in `match_roles` MUST be an exact `agent` name from `roles[]` in the provided context. Never invent roles.",
    '4. Every entry in `match_kinds` MUST be from ["task", "review", "evolution"].',
    "5. `match_labels` is an optional array of non-empty label strings (empty `[]` matches any card); every rule MUST specify at least one of `match_roles`, `match_kinds`, `match_labels`, or non-empty `condition_prompt`.",
    "6. `target_actor_kind` MUST be 'auto' or an online platform from `agents.available_kinds`. When `match_roles` is non-empty, `target_actor_kind` MUST be inside the intersection of those roles' `available_carriers` (or 'auto' with a model hosted by a shared available carrier).",
    "7. `target_model` MUST be copied verbatim from `models_by_kind[target_actor_kind]` (or from a feasible carrier when `target_actor_kind` is 'auto'). NEVER invent a model ID and NEVER start a model ID with '-'.",
    "8. Honor existing single-platform role distribution (`single_platform_carrier` / `installed_on`) as an important baseline so existing platform assignments (for example a role currently installed on one specific platform) remain smooth and predictable.",
    "9. Use 0ms pre-filters wisely: e.g. `match_kinds: [\"review\"]` for independent reviews (preferring strong reasoning or cross-platform review when available), flagship models for architecture/migrations/concurrency/debugging, and faster/lighter models for routine docs/copy/UI tweaks.",
  ].join("\n");

  const payload = {
    lang: normalizedLang,
    agents: context?.agents ?? {},
    roles: context?.roles ?? [],
    models_by_kind: context?.models_by_kind ?? {},
  };

  const userPrompt = [
    "Generate recommended ordered LLM routing rules for this host environment.",
    "Return ONLY the JSON object `{\"rules\": [...]}`.",
    "",
    JSON.stringify(payload, null, 2),
  ].join("\n");

  return { systemPrompt, userPrompt };
}

/**
 * Extract the JSON `rules` array from a raw primary-agent response string,
 * stripping optional markdown code fences safely.
 *
 * @param {string} rawText
 * @returns {{ok: true, rules: unknown[]} | {ok: false, error: string}}
 */
export function parseBootstrapOutput(rawText) {
  let text = String(rawText ?? "").trim();
  if (text === "") return { ok: false, error: "primary agent returned empty bootstrap output" };

  // Unwrap Claude CLI `--output-format json` envelope (`{ type: "result", result: "..." }`).
  try {
    const outer = JSON.parse(text);
    if (Array.isArray(outer)) return { ok: true, rules: outer };
    if (outer !== null && typeof outer === "object") {
      if (Array.isArray(outer.rules)) return { ok: true, rules: outer.rules };
      if (typeof outer.result === "string" && outer.result.trim() !== "") {
        text = outer.result.trim();
      } else if (typeof outer.text === "string" && outer.text.trim() !== "") {
        text = outer.text.trim();
      }
    }
  } catch {
    // Raw text may contain markdown fences or trailing prose; try extraction below.
  }

  const candidates = [text];
  const fenceMatch = text.match(/```(?:json)?\s*([\s\S]*?)```/i);
  if (fenceMatch) candidates.push(fenceMatch[1].trim());
  const firstBrace = text.indexOf("{");
  const lastBrace = text.lastIndexOf("}");
  if (firstBrace !== -1 && lastBrace > firstBrace) {
    candidates.push(text.slice(firstBrace, lastBrace + 1));
  }

  for (const snippet of candidates) {
    if (!snippet) continue;
    try {
      const parsed = JSON.parse(snippet);
      if (Array.isArray(parsed)) return { ok: true, rules: parsed };
      if (parsed !== null && typeof parsed === "object" && Array.isArray(parsed.rules)) {
        return { ok: true, rules: parsed.rules };
      }
    } catch {
      // Try next extracted candidate.
    }
  }
  return { ok: false, error: "primary agent did not return valid JSON with a rules array" };
}

/**
 * Deterministic post-validation over primary-agent generated rules (TP-0751 §4).
 *
 * Strictly filters out any rule that:
 *   - is malformed or violates field length / empty-condition invariants;
 *   - references a role not present in `context.roles`;
 *   - references an invalid card kind;
 *   - uses an invalid or leading-`-` `target_model`;
 *   - targets an offline platform or a carrier that does not host the matched role(s);
 *   - names a `target_model` not present in the reported `models_by_kind` for a feasible carrier.
 *
 * @param {unknown[]} rawRules
 * @param {object} context
 * @returns {{validRules: object[], dropped: Array<{index: number, reason: string}>}}
 */
export function validateGeneratedBootstrapRules(rawRules, context) {
  const list = Array.isArray(rawRules) ? rawRules : [];
  const onlineKinds = Array.isArray(context?.agents?.available_kinds)
    ? context.agents.available_kinds.filter((k) => LLM_MODEL_ACTOR_KINDS.includes(k))
    : [];
  const onlineSet = new Set(onlineKinds);

  const roles = Array.isArray(context?.roles) ? context.roles : [];
  const roleLookup = new Map();
  for (const role of roles) {
    if (!role || typeof role !== "object") continue;
    const agent = String(role.agent ?? "").trim();
    const id = String(role.id ?? "").trim();
    if (agent !== "") roleLookup.set(agent.toLowerCase(), role);
    if (id !== "") roleLookup.set(id.toLowerCase(), role);
  }

  /** @type {Record<string, Set<string>>} */
  const reportedByKind = {};
  for (const kind of LLM_MODEL_ACTOR_KINDS) {
    reportedByKind[kind] = new Set(
      availableModelsOf(context?.models_by_kind?.[kind]).map((m) => m.model_id),
    );
  }

  const validRules = [];
  const dropped = [];
  const seenIds = new Set();

  for (const [index, raw] of list.entries()) {
    if (validRules.length >= LLM_ROUTING_BOOTSTRAP_MAX_RULES) break;
    if (raw === null || typeof raw !== "object" || Array.isArray(raw)) {
      dropped.push({ index, reason: "rule is not an object" });
      continue;
    }

    const targetModel = String(raw.target_model ?? raw.targetModel ?? "").trim();
    if (!isValidModelId(targetModel)) {
      dropped.push({ index, reason: `invalid target_model ${JSON.stringify(targetModel)}` });
      continue;
    }

    const rawTargetKind = String(
      raw.target_actor_kind ?? raw.targetActorKind ?? LLM_ROUTING_TARGET_AUTO,
    ).trim();
    if (rawTargetKind !== LLM_ROUTING_TARGET_AUTO && !onlineSet.has(rawTargetKind)) {
      dropped.push({
        index,
        reason: `target_actor_kind ${JSON.stringify(rawTargetKind)} is offline or unsupported`,
      });
      continue;
    }

    // Validate `match_roles` strictly against discovered host roles.
    const rawRoles = raw.match_roles ?? raw.matchRoles ?? [];
    if (!Array.isArray(rawRoles)) {
      dropped.push({ index, reason: "match_roles must be an array" });
      continue;
    }
    const matchRoles = [];
    const matchedRoleObjs = [];
    const seenRoles = new Set();
    let roleInvalid = null;
    for (const entry of rawRoles) {
      if (typeof entry !== "string" || entry.trim() === "") {
        roleInvalid = "match_roles contains an empty entry";
        break;
      }
      const found = roleLookup.get(entry.trim().toLowerCase());
      if (found === undefined) {
        roleInvalid = `unknown role ${JSON.stringify(entry.trim())}`;
        break;
      }
      const canonical = String(found.agent ?? found.id).trim();
      const norm = canonical.toLowerCase();
      if (!seenRoles.has(norm)) {
        seenRoles.add(norm);
        matchRoles.push(canonical);
        matchedRoleObjs.push(found);
      }
    }
    if (roleInvalid !== null) {
      dropped.push({ index, reason: roleInvalid });
      continue;
    }

    // Validate `match_kinds` strictly against routable card kinds.
    const rawKinds = raw.match_kinds ?? raw.matchKinds ?? [];
    if (!Array.isArray(rawKinds)) {
      dropped.push({ index, reason: "match_kinds must be an array" });
      continue;
    }
    const matchKinds = [];
    const seenKinds = new Set();
    let kindInvalid = null;
    for (const entry of rawKinds) {
      if (typeof entry !== "string" || !BOOTSTRAP_ALLOWED_KINDS.includes(entry.trim())) {
        kindInvalid = `invalid match_kind ${JSON.stringify(entry)}`;
        break;
      }
      const kind = entry.trim();
      if (!seenKinds.has(kind)) {
        seenKinds.add(kind);
        matchKinds.push(kind);
      }
    }
    if (kindInvalid !== null) {
      dropped.push({ index, reason: kindInvalid });
      continue;
    }

    // Validate optional `match_labels` (non-empty strings, case-insensitively deduped).
    const rawLabels = raw.match_labels ?? raw.matchLabels ?? [];
    if (!Array.isArray(rawLabels)) {
      dropped.push({ index, reason: "match_labels must be an array" });
      continue;
    }
    const matchLabels = [];
    const seenLabels = new Set();
    let labelInvalid = null;
    for (const entry of rawLabels) {
      if (typeof entry !== "string" || entry.trim() === "") {
        labelInvalid = "match_labels contains an empty entry";
        break;
      }
      const trimmed = entry.trim();
      const norm = trimmed.toLowerCase();
      if (!seenLabels.has(norm)) {
        seenLabels.add(norm);
        matchLabels.push(trimmed);
      }
    }
    if (labelInvalid !== null) {
      dropped.push({ index, reason: labelInvalid });
      continue;
    }

    const rawPrompt = raw.condition_prompt ?? raw.conditionPrompt ?? "";
    if (typeof rawPrompt !== "string") {
      dropped.push({ index, reason: "condition_prompt must be a string" });
      continue;
    }
    const conditionPrompt = clipText(rawPrompt, LLM_ROUTING_MAX_CONDITION_CHARS);
    if (
      conditionPrompt === "" &&
      matchRoles.length === 0 &&
      matchKinds.length === 0 &&
      matchLabels.length === 0
    ) {
      dropped.push({ index, reason: "empty condition (no roles, kinds, labels, or condition_prompt)" });
      continue;
    }

    // Compute feasible carriers for this rule (intersection across matched roles, or all online kinds).
    let feasibleCarriers = [...onlineKinds];
    if (matchedRoleObjs.length > 0) {
      for (const roleObj of matchedRoleObjs) {
        const carriers = Array.isArray(roleObj.available_carriers)
          ? roleObj.available_carriers
          : computeFeasibleCarriers({
              installedOn: roleObj.installed_on ?? roleObj.installedOn,
              availableKinds: onlineKinds,
            });
        const carrierSet = new Set(carriers);
        feasibleCarriers = feasibleCarriers.filter((k) => carrierSet.has(k));
      }
    }
    if (feasibleCarriers.length === 0) {
      dropped.push({ index, reason: "no feasible online carrier hosts the matched roles" });
      continue;
    }

    // Verify carrier + reported model catalog membership (anti-hallucination).
    if (rawTargetKind !== LLM_ROUTING_TARGET_AUTO) {
      if (!feasibleCarriers.includes(rawTargetKind)) {
        dropped.push({
          index,
          reason: `target_actor_kind ${JSON.stringify(rawTargetKind)} cannot carry matched roles`,
        });
        continue;
      }
      if (!reportedByKind[rawTargetKind]?.has(targetModel)) {
        dropped.push({
          index,
          reason: `target_model ${JSON.stringify(targetModel)} is not in reported models for ${rawTargetKind}`,
        });
        continue;
      }
    } else {
      const hostKind = feasibleCarriers.find((kind) => reportedByKind[kind]?.has(targetModel));
      if (hostKind === undefined) {
        dropped.push({
          index,
          reason: `target_model ${JSON.stringify(targetModel)} is not reported on any feasible carrier`,
        });
        continue;
      }
    }

    // Sanitize id & name cleanly.
    const rawName = typeof raw.name === "string" ? raw.name : "";
    const name = clipText(rawName, LLM_ROUTING_MAX_NAME_CHARS);

    let candidateId =
      typeof raw.id === "string" ? raw.id.trim().slice(0, LLM_ROUTING_MAX_RULE_ID_CHARS) : "";
    if (candidateId === "" || seenIds.has(candidateId)) {
      let n = validRules.length + 1;
      candidateId = `boot_${String(n).padStart(2, "0")}`;
      while (seenIds.has(candidateId)) {
        n += 1;
        candidateId = `boot_${String(n).padStart(2, "0")}`;
      }
    }
    seenIds.add(candidateId);

    validRules.push({
      id: candidateId,
      enabled: raw.enabled !== false && raw.enabled !== 0,
      name,
      match_roles: matchRoles,
      match_kinds: matchKinds,
      match_labels: matchLabels,
      condition_prompt: conditionPrompt,
      target_actor_kind: rawTargetKind,
      target_model: targetModel,
    });
  }

  return { validRules, dropped };
}

/**
 * Run primary-agent zero-tool synthesis and deterministic post-validation for
 * a collected `BootstrapContext`.
 *
 * @param {{
 *   context: object,
 *   lang?: string,
 *   primaryKind?: string,
 *   timeoutMs?: number,
 *   env?: NodeJS.ProcessEnv,
 *   bins?: Record<string, string>,
 *   spawnFn?: Function,
 *   invokeGenerator?: (req: {primaryKind: string, systemPrompt: string, userPrompt: string, timeoutMs: number}) => Promise<{ok: boolean, text?: string, timedOut?: boolean, error?: string}>,
 * }} input
 */
export async function generateBootstrapRules(input) {
  const context = input.context ?? {};
  const lang = LLM_ROUTING_BOOTSTRAP_LANGS.includes(input.lang)
    ? input.lang
    : LLM_ROUTING_BOOTSTRAP_LANG.EN;
  const primaryKind = LLM_MODEL_ACTOR_KINDS.includes(
    input.primaryKind ?? context?.agents?.primary_kind,
  )
    ? (input.primaryKind ?? context.agents.primary_kind)
    : "claude";
  const timeoutMs = Math.max(10, Number(input.timeoutMs ?? LLM_ROUTING_BOOTSTRAP_TIMEOUT_MS));

  const onlineKinds = Array.isArray(context?.agents?.available_kinds)
    ? context.agents.available_kinds
    : [];
  if (onlineKinds.length === 0) {
    return {
      ok: false,
      timedOut: false,
      error: "no online agent CLI platform detected on this host",
      rules: [],
      dropped: [],
    };
  }
  const hasAnyModel = onlineKinds.some(
    (kind) => availableModelsOf(context?.models_by_kind?.[kind]).length > 0,
  );
  if (!hasAnyModel) {
    return {
      ok: false,
      timedOut: false,
      error: "no available models reported on any online platform",
      rules: [],
      dropped: [],
    };
  }

  const { systemPrompt, userPrompt } = buildBootstrapPrompts(context, lang);
  const invoker =
    typeof input.invokeGenerator === "function"
      ? input.invokeGenerator
      : (req) =>
          invokePrimaryRouter({
            ...req,
            env: input.env ?? process.env,
            bins: input.bins ?? {},
            ...(input.spawnFn === undefined ? {} : { spawnFn: input.spawnFn }),
          });

  let response;
  try {
    response = await invoker({
      primaryKind,
      systemPrompt,
      userPrompt,
      timeoutMs,
    });
  } catch (err) {
    return {
      ok: false,
      timedOut: false,
      error: clipText(
        `primary agent invocation failed: ${err instanceof Error ? err.message : String(err)}`,
        LLM_ROUTING_BOOTSTRAP_MAX_ERROR_CHARS,
      ),
      rules: [],
      dropped: [],
    };
  }

  if (response?.ok !== true) {
    const reason =
      response?.timedOut === true
        ? `primary agent timed out after ${timeoutMs}ms`
        : `primary agent failed: ${String(response?.error ?? UNKNOWN_VALUE)}`;
    return {
      ok: false,
      timedOut: response?.timedOut === true,
      error: clipText(reason, LLM_ROUTING_BOOTSTRAP_MAX_ERROR_CHARS),
      rules: [],
      dropped: [],
    };
  }

  const parsed = parseBootstrapOutput(response.text);
  if (parsed.ok !== true) {
    return {
      ok: false,
      timedOut: false,
      error: clipText(parsed.error, LLM_ROUTING_BOOTSTRAP_MAX_ERROR_CHARS),
      rules: [],
      dropped: [],
    };
  }

  const { validRules, dropped } = validateGeneratedBootstrapRules(parsed.rules, context);
  if (validRules.length === 0) {
    const sample = dropped
      .slice(0, 3)
      .map((d) => `#${d.index + 1}: ${d.reason}`)
      .join("; ");
    const detail = sample ? ` (${sample})` : "";
    return {
      ok: false,
      timedOut: false,
      error: clipText(
        `no valid routing rules survived validation (dropped ${dropped.length})${detail}`,
        LLM_ROUTING_BOOTSTRAP_MAX_ERROR_CHARS,
      ),
      rules: [],
      dropped,
    };
  }

  return {
    ok: true,
    timedOut: false,
    rules: validRules,
    dropped,
  };
}

/**
 * Consume all `pending` routing bootstrap requests on the board via `taskctl`.
 *
 * Fail-soft on `llm bootstrap list` errors (for example against an older board
 * or a stub CLI) so poll passes are never blocked.
 *
 * @param {{
 *   opts: object,
 *   env?: NodeJS.ProcessEnv,
 *   stateDir?: string|null,
 *   log?: (line: string, meta?: object) => void,
 *   run?: typeof runCli,
 *   runAsync?: typeof runCliAsync,
 *   syncModels?: typeof syncModelCatalog,
 *   invokeGenerator?: Function,
 *   availableKindsOverride?: readonly string[]|null,
 *   roleSet?: object|null,
 *   timeoutMs?: number,
 *   bins?: Record<string, string>,
 *   installed?: Record<string, boolean>,
 *   spawn?: Function,
 * }} input
 */
export async function processPendingRoutingBootstraps(input) {
  const opts = input.opts ?? {};
  const env = input.env ?? process.env;
  const log = typeof input.log === "function" ? input.log : () => {};
  const run = typeof input.run === "function" ? input.run : runCli;
  const runAsync = typeof input.runAsync === "function" ? input.runAsync : runCliAsync;

  const listRes = run(
    opts,
    BOARD_ACTOR_ID,
    ["llm", "bootstrap", "list", "--status", LLM_ROUTING_BOOTSTRAP_STATUS.PENDING],
    { actorKind: SYSTEM_KIND },
  );
  if (listRes?.ok !== true) {
    return { ok: false, processed: 0, completed: 0, failed: 0 };
  }

  const pending = Array.isArray(listRes.data?.bootstraps) ? listRes.data.bootstraps : [];
  if (pending.length === 0) {
    return { ok: true, processed: 0, completed: 0, failed: 0 };
  }

  let completed = 0;
  let failed = 0;

  for (const request of pending) {
    const id = String(request?.id ?? "").trim();
    if (id === "") continue;
    const lang = LLM_ROUTING_BOOTSTRAP_LANGS.includes(request?.lang)
      ? request.lang
      : LLM_ROUTING_BOOTSTRAP_LANG.EN;

    log(`llm bootstrap ${id}: collecting host context (lang=${lang})`);
    let context;
    try {
      context = await collectBootstrapContext({
        opts,
        env,
        stateDir: input.stateDir ?? null,
        availableKindsOverride: input.availableKindsOverride ?? null,
        roleSet: input.roleSet ?? null,
        bins: input.bins,
        installed: input.installed,
        spawn: input.spawn,
        run,
        runAsync,
        syncModels: input.syncModels,
        log,
      });
    } catch (err) {
      const reason = clipText(
        `context collection failed: ${err instanceof Error ? err.message : String(err)}`,
        LLM_ROUTING_BOOTSTRAP_MAX_ERROR_CHARS,
      );
      log(`llm bootstrap ${id}: ${reason}`, { level: "warn" });
      run(opts, BOARD_ACTOR_ID, ["llm", "bootstrap", "fail", id, "--reason", reason], {
        actorKind: SYSTEM_KIND,
      });
      failed += 1;
      continue;
    }

    const generated = await generateBootstrapRules({
      context,
      lang,
      primaryKind: context.agents.primary_kind,
      timeoutMs: input.timeoutMs ?? LLM_ROUTING_BOOTSTRAP_TIMEOUT_MS,
      env,
      bins: input.bins,
      spawnFn: input.spawn,
      invokeGenerator: input.invokeGenerator,
    });

    if (!generated.ok) {
      log(`llm bootstrap ${id}: generation failed (${generated.error})`, { level: "warn" });
      run(opts, BOARD_ACTOR_ID, ["llm", "bootstrap", "fail", id, "--reason", generated.error], {
        actorKind: SYSTEM_KIND,
      });
      failed += 1;
      continue;
    }

    const payload = JSON.stringify({ rules: generated.rules });
    const completeRes = await runAsync(
      opts,
      BOARD_ACTOR_ID,
      ["llm", "bootstrap", "complete", id, "--file", "-"],
      { input: payload, actorKind: SYSTEM_KIND },
    );

    if (completeRes?.ok === true) {
      log(
        `llm bootstrap ${id}: saved ${generated.rules.length} recommended rule(s)` +
          (generated.dropped.length > 0 ? ` (filtered ${generated.dropped.length})` : ""),
      );
      completed += 1;
    } else {
      const errMsg = String(completeRes?.error ?? UNKNOWN_VALUE);
      log(`llm bootstrap ${id}: complete rejected (${errMsg})`, { level: "warn" });
      const failReason = clipText(
        errMsg.includes(ERROR_CODE.ROUTING_RULES_NOT_EMPTY)
          ? "Routing rules already exist; skipped bootstrap to preserve existing rules."
          : `Could not persist generated rules: ${errMsg}`,
        LLM_ROUTING_BOOTSTRAP_MAX_ERROR_CHARS,
      );
      run(opts, BOARD_ACTOR_ID, ["llm", "bootstrap", "fail", id, "--reason", failReason], {
        actorKind: SYSTEM_KIND,
      });
      failed += 1;
    }
  }

  return {
    ok: true,
    processed: completed + failed,
    completed,
    failed,
  };
}
