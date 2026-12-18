/**
 * Four-platform CLI available model discovery & idempotent sync (ADR 0055 §4.1).
 *
 * Uses a unified four-layer discovery funnel (`cli_probe > config > observed > builtin`):
 *   - L1 (`cli_probe`): live CLI probing for `codex` (JSON-RPC `model/list`),
 *     `antigravity` (ACP `session/new` `availableModels`), and `pi` (`--list-models`).
 *     When L1 succeeds, L1 is authoritative and L2 only enriches missing metadata
 *     (`is_default`, and for `pi` `display_name`) without injecting extra models or
 *     duplicate defaults.
 *   - L2 (`config`):
 *     - `claude`: merges `process.env > ~/.claude/settings.local.json > ~/.claude/settings.json`,
 *       dereferences remapped alias defaults (`ANTHROPIC_DEFAULT_*_MODEL` + `*_MODEL_NAME`,
 *       `ANTHROPIC_MODEL`, `settings.model`, `ANTHROPIC_SMALL_FAST_MODEL`,
 *       `CLAUDE_CODE_SUBAGENT_MODEL`), and deduplicates by `model_id`.
 *     - `codex`: parses `<home>/.codex/config.toml` (top-level `model`, `model_provider`,
 *       `[profiles.<name>].model`, `[model_providers.<name>].base_url`) + `env.CODEX_MODEL`.
 *     - `pi`: correlates `settings.json` `defaultProvider` / `defaultModel` with `models.json`
 *       provider definitions and inherits `name` as `display_name`.
 *   - L3 (`observed`): unified `readObservedKindModels(kind, ...)` over board sessions across
 *     all four platforms without `claude-` prefix restrictions, validating `isValidModelId`
 *     and filtering remapped bare aliases.
 *   - L4 (`builtin`): `claude` official aliases (`opus`, `sonnet`, `haiku`, `opusplan`),
 *     fully suppressed on custom gateways (`ANTHROPIC_BASE_URL` host !== `api.anthropic.com`)
 *     and selectively suppressed per remapped tier on official direct connections (`opusplan`
 *     suppressed when both `opus` and `sonnet` are remapped).
 *
 * Probes are bounded by `modelProbeTimeoutMs(kind)` (`5000ms` default, `20000ms` for
 * `antigravity`), sanitize every model ID through `isValidModelId`, never persist secrets
 * or gateway URLs, and publish idempotently via `taskctl llm models sync --file -` using
 * SHA-256 content hashes (`<stateDir>/model-catalog.cache.json`).
 *
 * Node builtins only; speaks to the board only through `taskctl` (TS-10).
 */

import { spawn } from "node:child_process";

import { prepareSpawn } from "./kind-session.mjs";
import { createHash } from "node:crypto";
import { existsSync, readFileSync, statSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";

import { kindCommands } from "../foundation/actor-kinds.mjs";
import {
  LLM_MODEL_ACTOR_KINDS,
  LLM_MODEL_SOURCE,
} from "../foundation/board-vocabulary.mjs";
import { BOARD_ACTOR_ID, SYSTEM_KIND, UNKNOWN_VALUE } from "../foundation/constants.mjs";
import {
  ANTIGRAVITY_MODEL_PROBE_TIMEOUT_MS,
  CLAUDE_BUILTIN_MODELS,
  LLM_ROUTING_MAX_DISPLAY_NAME_CHARS,
  MODEL_PROBE_TIMEOUT_MS,
  isValidModelId,
  modelProbeTimeoutMs,
} from "../foundation/llm-routing.mjs";
import { STATE_FILES } from "../foundation/loop-state.mjs";

import { lineSplitter } from "./kind-session.mjs";
import { readJsonFile, writeJsonFile } from "./loop-store.mjs";
import { isKindAvailable } from "./platforms.mjs";
import { runCliAsync } from "./runtime.mjs";

export { ANTIGRAVITY_MODEL_PROBE_TIMEOUT_MS, MODEL_PROBE_TIMEOUT_MS, modelProbeTimeoutMs };

const CLIENT_INFO = Object.freeze({ name: "meerkat-taskpanel-loop", version: "1.0.0" });
const ACP_PROTOCOL_VERSION = 1;
const KIND_COMMANDS = kindCommands();

const SOURCE_PRIORITY = Object.freeze({
  [LLM_MODEL_SOURCE.CLI_PROBE]: 4,
  [LLM_MODEL_SOURCE.CONFIG]: 3,
  [LLM_MODEL_SOURCE.OBSERVED]: 2,
  [LLM_MODEL_SOURCE.BUILTIN]: 1,
});

/** Strip ANSI CSI escape codes from CLI output. */
function stripAnsi(text) {
  return String(text ?? "").replace(/\x1b\[[0-9;]*[A-Za-z]/g, "");
}

/** Normalize and clamp a display name. */
function cleanDisplayName(raw, fallback) {
  if (typeof raw !== "string") return fallback;
  const trimmed = raw.trim();
  if (trimmed === "") return fallback;
  return trimmed.length > LLM_ROUTING_MAX_DISPLAY_NAME_CHARS
    ? trimmed.slice(0, LLM_ROUTING_MAX_DISPLAY_NAME_CHARS)
    : trimmed;
}

/**
 * Deduplicate, sanitize (`isValidModelId`), and deterministically sort a
 * platform's model entries so content hashes are order-independent.
 *
 * @param {string} actorKind
 * @param {Array<object>} rawEntries
 * @returns {Array<{actor_kind: string, model_id: string, display_name: string, is_default: boolean, source: string, available: boolean}>}
 */
export function normalizeProbedModels(actorKind, rawEntries) {
  const byId = new Map();
  for (const raw of Array.isArray(rawEntries) ? rawEntries : []) {
    if (raw === null || typeof raw !== "object") continue;
    const rawId = raw.model_id ?? raw.modelId ?? raw.id ?? raw.model;
    if (typeof rawId !== "string") continue;
    const modelId = rawId.trim();
    if (!isValidModelId(modelId)) continue;

    const source = raw.source ?? LLM_MODEL_SOURCE.CLI_PROBE;
    const isDefault = raw.is_default === true || raw.isDefault === true || raw.is_default === 1;
    const available = raw.available !== false && raw.available !== 0;
    const displayName = cleanDisplayName(
      raw.display_name ?? raw.displayName ?? raw.name ?? raw.label,
      modelId,
    );

    const existing = byId.get(modelId);
    if (existing === undefined) {
      byId.set(modelId, {
        actor_kind: actorKind,
        model_id: modelId,
        display_name: displayName,
        is_default: isDefault,
        source,
        available,
      });
      continue;
    }

    const incomingRank = SOURCE_PRIORITY[source] ?? 0;
    const existingRank = SOURCE_PRIORITY[existing.source] ?? 0;
    if (incomingRank > existingRank) {
      existing.source = source;
      if (displayName !== modelId) existing.display_name = displayName;
    } else if (existing.display_name === modelId && displayName !== modelId) {
      existing.display_name = displayName;
    }
    if (isDefault) existing.is_default = true;
    if (available) existing.available = true;
  }

  return [...byId.values()].sort((a, b) => (a.model_id < b.model_id ? -1 : a.model_id > b.model_id ? 1 : 0));
}

/**
 * Deterministic SHA-256 content hash for one platform's normalized model list.
 *
 * @param {string} actorKind
 * @param {Array<object>} models
 * @returns {string}
 */
export function modelCatalogHash(actorKind, models) {
  const normalized = normalizeProbedModels(actorKind, models);
  return createHash("sha256")
    .update(JSON.stringify({ actor_kind: actorKind, models: normalized }))
    .digest("hex");
}

/** Safely read UTF-8 text from a local file, returning null on any failure. */
function readTextIfExists(filePath) {
  try {
    if (!existsSync(filePath)) return null;
    return readFileSync(filePath, "utf8");
  } catch {
    return null;
  }
}

/** Safely read JSON from a local file, returning null on any failure. */
function readJsonIfExists(filePath) {
  const raw = readTextIfExists(filePath);
  if (raw === null) return null;
  try {
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

/** Local LLM config files grouped by `actor_kind` (configless kinds like `antigravity` map to `[]`). */
export function modelCatalogConfigPathsByKind(home) {
  return {
    claude: [
      join(home, ".claude", "settings.json"),
      join(home, ".claude", "settings.local.json"),
    ],
    codex: [
      join(home, ".codex", "config.toml"),
    ],
    pi: [
      join(home, ".pi", "agent", "settings.json"),
      join(home, ".pi", "settings.json"),
      join(home, ".pi", "agent", "models.json"),
      join(home, ".pi", "models.json"),
      join(home, ".agents", "settings.json"),
      join(home, ".agents", "pi.json"),
    ],
    antigravity: [],
  };
}

/** Local LLM config files watched for one `actor_kind`. */
export function modelCatalogConfigPathsForKind(home, kind) {
  const byKind = modelCatalogConfigPathsByKind(home);
  return Array.isArray(byKind[kind]) ? [...byKind[kind]] : [];
}

/** Local config files watched by `configMtimeFingerprint` for cooldown invalidation. */
export function modelCatalogConfigPaths(home) {
  return Object.values(modelCatalogConfigPathsByKind(home)).flat();
}

/** Best-effort mtime/ctime/size fingerprint for local config files (for cheap freshness checks). */
export function configMtimeFingerprint(paths) {
  const parts = [];
  for (const filePath of paths) {
    try {
      const st = statSync(filePath);
      parts.push(`${filePath}:${st.mtimeMs}:${st.ctimeMs}:${st.size}`);
    } catch {
      parts.push(`${filePath}:absent`);
    }
  }
  return createHash("sha256").update(parts.join("|")).digest("hex");
}

/** Parse hostname from a base URL string without retaining or logging the URL. */
function extractUrlHostname(rawUrl) {
  if (typeof rawUrl !== "string") return null;
  const trimmed = rawUrl.trim();
  if (trimmed === "") return null;
  try {
    return new URL(trimmed).hostname.toLowerCase();
  } catch {
    try {
      return new URL(`http://${trimmed}`).hostname.toLowerCase();
    } catch {
      return "";
    }
  }
}

/**
 * True iff `baseUrl` is non-empty and points to a host other than `api.anthropic.com`.
 * Used only as a boolean signal; the URL itself is never written to catalogs or caches.
 *
 * @param {unknown} baseUrl
 * @returns {boolean}
 */
export function isCustomAnthropicGateway(baseUrl) {
  const host = extractUrlHostname(baseUrl);
  if (host === null) return false;
  return host !== "api.anthropic.com";
}

/** True iff `baseUrl` is non-empty and points to a non-OpenAI endpoint. */
function isCustomOpenAiBaseUrl(baseUrl) {
  const host = extractUrlHostname(baseUrl);
  if (host === null) return false;
  return host !== "api.openai.com" && host !== "chatgpt.com";
}

/** Strip TOML `#` comments outside single/double quotes. */
function stripTomlComment(rawLine) {
  let quote = null;
  let escaped = false;
  for (let i = 0; i < rawLine.length; i += 1) {
    const ch = rawLine[i];
    if (quote !== null) {
      if (quote === '"' && escaped) {
        escaped = false;
      } else if (quote === '"' && ch === "\\") {
        escaped = true;
      } else if (ch === quote) {
        quote = null;
      }
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
    } else if (ch === "#") {
      return rawLine.slice(0, i);
    }
  }
  return rawLine;
}

/** Parse a quoted TOML string value (`"..."` or `'...'`). */
function parseTomlQuotedValue(rawVal) {
  const match = /^(?:"([^"]*)"|'([^']*)')$/.exec(rawVal.trim());
  if (match === null) return null;
  return (match[1] ?? match[2] ?? "").trim();
}

/** Extract the `<name>` segment from a TOML section header like `profiles.fast` or `profiles."my-fast"`. */
function parseTomlSubSection(section, prefix) {
  if (!section.startsWith(`${prefix}.`)) return null;
  const rest = section.slice(prefix.length + 1).trim();
  if (rest === "") return null;
  const quoted = parseTomlQuotedValue(rest);
  if (quoted !== null) return quoted;
  return rest.includes(".") ? null : rest;
}

/**
 * Parse `<home>/.codex/config.toml` and optional `env.CODEX_MODEL`.
 *
 * Supports top-level `model`, `model_provider`, `profile`, `[profiles.<name>].model`,
 * `[model_providers.<name>].base_url`, and `env.CODEX_MODEL`. Never exposes raw
 * `base_url` or secrets in the returned object.
 *
 * @param {string|null|undefined} tomlText
 * @param {NodeJS.ProcessEnv|Record<string, string>|null} [env]
 * @returns {{
 *   defaultModel: string|null,
 *   modelProvider: string|null,
 *   hasCustomBaseUrl: boolean,
 *   models: Array<{model_id: string, display_name: string, is_default: boolean, source: string}>,
 * }}
 */
export function parseCodexConfig(tomlText, env = null) {
  let topModel = null;
  let modelProvider = null;
  let activeProfile = null;
  /** @type {Map<string, {model: string|null, modelProvider: string|null}>} */
  const profiles = new Map();
  /** @type {Map<string, boolean>} */
  const providerCustomBaseUrl = new Map();

  if (typeof tomlText === "string" && tomlText.trim() !== "") {
    let section = "";
    for (const rawLine of tomlText.split(/\r?\n/)) {
      const line = stripTomlComment(rawLine).trim();
      if (line === "") continue;
      if (line.startsWith("[")) {
        const secMatch = /^\[\[?([^\]]+?)\]\]?$/.exec(line);
        section = secMatch !== null ? secMatch[1].trim() : "__other__";
        continue;
      }
      const kvMatch = /^([A-Za-z0-9_-]+)\s*=\s*(.+)$/.exec(line);
      if (kvMatch === null) continue;
      const key = kvMatch[1];
      const val = parseTomlQuotedValue(kvMatch[2]);
      if (val === null) continue;

      if (section === "") {
        if (key === "model" && isValidModelId(val)) topModel = val;
        else if (key === "model_provider" && val !== "") modelProvider = val;
        else if (key === "profile" && val !== "") activeProfile = val;
        continue;
      }

      const profileName = parseTomlSubSection(section, "profiles");
      if (profileName !== null) {
        const entry = profiles.get(profileName) ?? { model: null, modelProvider: null };
        if (key === "model" && isValidModelId(val)) entry.model = val;
        else if (key === "model_provider" && val !== "") entry.modelProvider = val;
        profiles.set(profileName, entry);
        continue;
      }

      const providerName = parseTomlSubSection(section, "model_providers");
      if (providerName !== null && key === "base_url") {
        providerCustomBaseUrl.set(providerName, isCustomOpenAiBaseUrl(val));
      }
    }
  }

  const rawEnvModel = typeof env?.CODEX_MODEL === "string" ? env.CODEX_MODEL.trim() : "";
  const envModel = rawEnvModel !== "" && isValidModelId(rawEnvModel) ? rawEnvModel : null;
  const activeProfileEntry = activeProfile !== null ? profiles.get(activeProfile) ?? null : null;
  const activeProvider = activeProfileEntry?.modelProvider ?? modelProvider;
  const hasCustomBaseUrl =
    activeProvider !== null && providerCustomBaseUrl.get(activeProvider) === true;

  const defaultModel = envModel ?? topModel ?? activeProfileEntry?.model ?? null;
  const seen = new Set();
  const models = [];
  const addModel = (modelId, isDefault) => {
    if (modelId === null || !isValidModelId(modelId) || seen.has(modelId)) return;
    seen.add(modelId);
    models.push({
      model_id: modelId,
      display_name: modelId,
      is_default: isDefault,
      source: LLM_MODEL_SOURCE.CONFIG,
    });
  };

  if (defaultModel !== null) addModel(defaultModel, true);
  if (topModel !== null) addModel(topModel, false);
  for (const entry of profiles.values()) {
    if (entry.model !== null) addModel(entry.model, false);
  }

  return {
    defaultModel,
    modelProvider: activeProvider,
    hasCustomBaseUrl,
    models,
  };
}

/**
 * Parse the effective default model from `<home>/.codex/config.toml` (and optional `env.CODEX_MODEL`).
 *
 * @param {string|null|undefined} tomlText
 * @param {NodeJS.ProcessEnv|Record<string, string>|null} [env]
 * @returns {string|null}
 */
export function parseCodexConfigModel(tomlText, env = null) {
  return parseCodexConfig(tomlText, env).defaultModel;
}

/**
 * Parse `pi --list-models` stdout (JSON array/object, tabular lines, or plain model IDs).
 *
 * @param {string} stdout
 * @returns {Array<{model_id: string, display_name?: string, is_default?: boolean, source: string}>}
 */
export function parsePiListModelsOutput(stdout) {
  const cleaned = stripAnsi(stdout).trim();
  if (cleaned === "") return [];

  // 1. Structured JSON output (array or `{ models: [...] }` / `{ data: [...] }`).
  if (cleaned.startsWith("[") || cleaned.startsWith("{")) {
    try {
      const parsed = JSON.parse(cleaned);
      const list = Array.isArray(parsed)
        ? parsed
        : Array.isArray(parsed?.models)
          ? parsed.models
          : Array.isArray(parsed?.data)
            ? parsed.data
            : [];
      const entries = [];
      for (const item of list) {
        if (typeof item === "string") {
          if (isValidModelId(item.trim())) {
            entries.push({ model_id: item.trim(), source: LLM_MODEL_SOURCE.CLI_PROBE });
          }
          continue;
        }
        if (item !== null && typeof item === "object") {
          const id = String(item.model_id ?? item.modelId ?? item.id ?? item.model ?? "").trim();
          if (!isValidModelId(id)) continue;
          entries.push({
            model_id: id,
            display_name: item.display_name ?? item.displayName ?? item.name ?? id,
            is_default: item.is_default === true || item.isDefault === true || item.default === true,
            source: LLM_MODEL_SOURCE.CLI_PROBE,
          });
        }
      }
      if (entries.length > 0) return entries;
    } catch {
      // Not valid JSON; fall through to line parser.
    }
  }

  // 2. Tabular or line-oriented CLI output.
  // Typical `pi --list-models` prints a header (`provider  model  context  ...`) followed
  // by rows like `anthropic  claude-sonnet-4-6  200k ...` or `provider/model`.
  const HEADER_WORDS = new Set(["provider", "model", "models", "id", "name", "context", "max", "thinking", "images"]);
  const entries = [];
  let modelColIndex = -1;
  for (const rawLine of cleaned.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (line === "" || /^[-=─━]+$/.test(line)) continue;
    const isDefault = /\(default\)|\*$/.test(line);
    const stripped = line.replace(/\(default\)/gi, "").replace(/\*$/, "").trim();
    const cols = stripped.split(/\s{2,}|\t/).map((c) => c.trim()).filter(Boolean);
    if (cols.length >= 2) {
      const lowers = cols.map((c) => c.toLowerCase());
      if (HEADER_WORDS.has(lowers[0]) && HEADER_WORDS.has(lowers[1])) {
        const idx = lowers.findIndex((c) => c === "model" || c === "model_id" || c === "id");
        if (idx !== -1) modelColIndex = idx;
        continue;
      }
      const chosen = modelColIndex !== -1 ? cols[modelColIndex] : cols[1];
      if (
        typeof chosen === "string" &&
        !chosen.startsWith("-") &&
        isValidModelId(chosen) &&
        !HEADER_WORDS.has(chosen.toLowerCase())
      ) {
        entries.push({
          model_id: chosen,
          display_name: chosen,
          is_default: isDefault,
          source: LLM_MODEL_SOURCE.CLI_PROBE,
        });
      }
      continue;
    }
    const tokens = stripped.split(/\s+/).filter(Boolean);
    if (tokens.length === 0) continue;
    if (tokens.length === 1) {
      const candidate = tokens[0];
      if (!HEADER_WORDS.has(candidate.toLowerCase()) && isValidModelId(candidate)) {
        entries.push({ model_id: candidate, is_default: isDefault, source: LLM_MODEL_SOURCE.CLI_PROBE });
      }
    } else {
      const lowers = tokens.map((c) => c.toLowerCase());
      if (HEADER_WORDS.has(lowers[0]) && HEADER_WORDS.has(lowers[1])) {
        const idx = lowers.findIndex((c) => c === "model" || c === "model_id" || c === "id");
        if (idx !== -1) modelColIndex = idx;
        continue;
      }
      const chosen = modelColIndex !== -1 ? tokens[modelColIndex] : tokens[1];
      if (
        typeof chosen === "string" &&
        !chosen.startsWith("-") &&
        isValidModelId(chosen) &&
        !HEADER_WORDS.has(chosen.toLowerCase())
      ) {
        entries.push({ model_id: chosen, is_default: isDefault, source: LLM_MODEL_SOURCE.CLI_PROBE });
      }
    }
  }
  return entries;
}

/** Extract safe `(model_id, display_name)` pairs from a Pi provider/doc `models` array. */
function extractPiModelList(rawList) {
  const items = [];
  if (!Array.isArray(rawList)) return items;
  for (const item of rawList) {
    const rawId = typeof item === "string" ? item : item?.id ?? item?.model_id ?? item?.modelId;
    if (typeof rawId !== "string") continue;
    const id = rawId.trim();
    if (!isValidModelId(id)) continue;
    const rawName =
      typeof item === "object" && item !== null
        ? item.name ?? item.display_name ?? item.displayName
        : null;
    const displayName = cleanDisplayName(rawName, id);
    items.push({ model_id: id, display_name: displayName });
  }
  return items;
}

/**
 * Parse fallback Pi model configuration from `<home>/.pi` or `<home>/.agents`.
 * Correlates `settings.json` `defaultProvider` / `defaultModel` with `models.json`
 * provider entries to inherit `name` as `display_name`. Never retains API keys or URLs.
 *
 * @param {string} home
 * @returns {Array<{model_id: string, display_name?: string, is_default?: boolean, source: string}>}
 */
export function readPiConfigModels(home) {
  const settingsCandidates = [
    join(home, ".pi", "agent", "settings.json"),
    join(home, ".pi", "settings.json"),
    join(home, ".agents", "settings.json"),
    join(home, ".agents", "pi.json"),
  ];
  const modelsCandidates = [
    join(home, ".pi", "agent", "models.json"),
    join(home, ".pi", "models.json"),
  ];

  let defaultProvider = null;
  let defaultModel = null;
  /** @type {Map<string, Array<{model_id: string, display_name: string}>>} */
  const providerModels = new Map();
  /** @type {Array<{model_id: string, display_name: string}>} */
  const topLevelModels = [];

  const collectDocModels = (doc) => {
    for (const item of extractPiModelList(doc.models)) {
      topLevelModels.push(item);
    }
    if (doc.providers !== null && typeof doc.providers === "object" && !Array.isArray(doc.providers)) {
      for (const [providerName, provider] of Object.entries(doc.providers)) {
        const list = extractPiModelList(provider?.models);
        if (list.length === 0) continue;
        const existing = providerModels.get(providerName) ?? [];
        providerModels.set(providerName, [...existing, ...list]);
      }
    }
  };

  for (const filePath of settingsCandidates) {
    const doc = readJsonIfExists(filePath);
    if (doc === null || typeof doc !== "object") continue;
    if (defaultProvider === null) {
      const rawProv = doc.defaultProvider ?? doc.default_provider ?? doc.provider;
      if (typeof rawProv === "string" && rawProv.trim() !== "") {
        defaultProvider = rawProv.trim();
      }
    }
    if (defaultModel === null) {
      const rawModel = doc.defaultModel ?? doc.default_model ?? doc.model;
      if (typeof rawModel === "string" && isValidModelId(rawModel.trim())) {
        defaultModel = rawModel.trim();
      }
    }
    collectDocModels(doc);
  }

  for (const filePath of modelsCandidates) {
    const doc = readJsonIfExists(filePath);
    if (doc === null || typeof doc !== "object") continue;
    collectDocModels(doc);
  }

  const findPiDisplayName = (modelId) => {
    // 1. Prefer the exact provider named by `defaultProvider`.
    if (defaultProvider !== null && providerModels.has(defaultProvider)) {
      const hit = providerModels.get(defaultProvider).find((m) => m.model_id === modelId);
      if (hit !== undefined && hit.display_name !== hit.model_id) return hit.display_name;
    }
    // 2. If `modelId` is `<provider>/<id>`, check that provider directly.
    const slashIdx = modelId.indexOf("/");
    if (slashIdx > 0) {
      const provKey = modelId.slice(0, slashIdx);
      const shortId = modelId.slice(slashIdx + 1);
      if (providerModels.has(provKey)) {
        const hit = providerModels
          .get(provKey)
          .find((m) => m.model_id === modelId || m.model_id === shortId);
        if (hit !== undefined && hit.display_name !== hit.model_id) return hit.display_name;
      }
    }
    // 3. Fallback across all providers and top-level models.
    for (const list of providerModels.values()) {
      const hit = list.find((m) => m.model_id === modelId);
      if (hit !== undefined && hit.display_name !== hit.model_id) return hit.display_name;
    }
    const topHit = topLevelModels.find((m) => m.model_id === modelId);
    if (topHit !== undefined && topHit.display_name !== topHit.model_id) return topHit.display_name;
    return modelId;
  };

  const entries = [];
  if (defaultModel !== null) {
    entries.push({
      model_id: defaultModel,
      display_name: findPiDisplayName(defaultModel),
      is_default: true,
      source: LLM_MODEL_SOURCE.CONFIG,
    });
  }

  // Emit `defaultProvider`'s models before other providers so its `display_name` takes priority.
  if (defaultProvider !== null && providerModels.has(defaultProvider)) {
    for (const item of providerModels.get(defaultProvider)) {
      entries.push({
        model_id: item.model_id,
        display_name: item.display_name,
        is_default: false,
        source: LLM_MODEL_SOURCE.CONFIG,
      });
    }
  }
  for (const [providerName, list] of providerModels.entries()) {
    if (providerName === defaultProvider) continue;
    for (const item of list) {
      entries.push({
        model_id: item.model_id,
        display_name: item.display_name,
        is_default: false,
        source: LLM_MODEL_SOURCE.CONFIG,
      });
    }
  }
  for (const item of topLevelModels) {
    entries.push({
      model_id: item.model_id,
      display_name: item.display_name,
      is_default: false,
      source: LLM_MODEL_SOURCE.CONFIG,
    });
  }

  return entries;
}

/**
 * Enrich authoritative L1 (`cli_probe`) models with L2 (`config`) metadata without
 * appending extra models or creating duplicate `is_default: true` entries.
 */
function enrichProbedWithConfig(probedModels, configModels, { fillDisplayName = false } = {}) {
  if (!Array.isArray(probedModels) || probedModels.length === 0) return probedModels;
  const cfgList = Array.isArray(configModels) ? configModels : [];
  if (cfgList.length === 0) return probedModels;

  const displayNameById = new Map();
  let configDefaultId = null;
  for (const entry of cfgList) {
    const id = typeof entry?.model_id === "string" ? entry.model_id.trim() : "";
    if (id === "") continue;
    if (configDefaultId === null && entry.is_default === true) {
      configDefaultId = id;
    }
    if (
      fillDisplayName &&
      !displayNameById.has(id) &&
      typeof entry.display_name === "string" &&
      entry.display_name.trim() !== "" &&
      entry.display_name.trim() !== id
    ) {
      displayNameById.set(id, entry.display_name.trim());
    }
  }

  const hasDefault = probedModels.some((m) => m.is_default === true);
  let appliedDefault = hasDefault;

  return probedModels.map((entry) => {
    let next = entry;
    if (fillDisplayName && next.display_name === next.model_id && displayNameById.has(next.model_id)) {
      next = { ...next, display_name: displayNameById.get(next.model_id) };
    }
    if (!appliedDefault && configDefaultId !== null && next.model_id === configDefaultId) {
      appliedDefault = true;
      next = { ...next, is_default: true };
    }
    return next;
  });
}

/** Normalize a `suppressedAliases` iterable into a lowercase Set. */
function toLowerAliasSet(suppressedAliases) {
  if (suppressedAliases === null || suppressedAliases === undefined) return null;
  const set = new Set();
  for (const item of suppressedAliases) {
    if (typeof item === "string" && item.trim() !== "") {
      set.add(item.trim().toLowerCase());
    }
  }
  return set.size > 0 ? set : null;
}

/** Resolve L3 (`observed`) model entries for any platform with `isValidModelId` + alias suppression. */
async function resolveObservedEntries(options, { available, suppressedAliases = null }) {
  const suppressed = toLowerAliasSet(suppressedAliases);
  let observed = Array.isArray(options.observedModels) ? options.observedModels : null;
  if (observed === null && typeof options.readObservedModels === "function") {
    try {
      observed = await options.readObservedModels(suppressed);
    } catch {
      observed = [];
    }
  }
  const entries = [];
  for (const rawId of Array.isArray(observed) ? observed : []) {
    const id = typeof rawId === "string" ? rawId.trim() : "";
    if (!isValidModelId(id)) continue;
    if (suppressed !== null && suppressed.has(id.toLowerCase())) continue;
    entries.push({
      model_id: id,
      display_name: id,
      is_default: false,
      source: LLM_MODEL_SOURCE.OBSERVED,
      available,
    });
  }
  return entries;
}

/** Terminate a spawned child process forcefully and silently. */
function terminateChild(child) {
  if (child === null || child === undefined) return;
  try {
    child.stdin?.end();
  } catch {
    // Already closed.
  }
  try {
    child.kill("SIGTERM");
  } catch {
    // Already gone.
  }
  const killTimer = setTimeout(() => {
    try {
      child.kill("SIGKILL");
    } catch {
      // Already gone.
    }
  }, 200);
  killTimer.unref?.();
}

/**
 * Run a bounded one-shot JSON-RPC 2.0 session over stdio, executing `drive(rpc)`
 * within `timeoutMs` and always terminating the child before resolving.
 *
 * @param {{bin: string, args: string[], env: NodeJS.ProcessEnv, timeoutMs: number, spawnFn?: typeof spawn}} input
 * @param {(rpc: {request: (method: string, params?: object) => Promise<object>, notify: (method: string, params?: object) => void}) => Promise<T>} drive
 * @returns {Promise<{ok: true, value: T} | {ok: false, timedOut: boolean, error: string}>}
 * @template T
 */
async function runBoundedJsonRpc(input, drive) {
  const { bin, args, env, timeoutMs, spawnFn = spawn } = input;
  const bound = Math.max(10, Number(timeoutMs ?? MODEL_PROBE_TIMEOUT_MS));

  let child;
  try {
    const spec = spawnFn === spawn ? prepareSpawn(bin, args, { env }) : { command: bin, args, options: {} };
    child = spawnFn(spec.command, spec.args, { env, stdio: ["pipe", "pipe", "pipe"], ...spec.options });
  } catch (err) {
    return { ok: false, timedOut: false, error: err?.message ?? String(err) };
  }

  let settled = false;
  let timedOut = false;
  let nextId = 1;
  const pending = new Map();

  const rejectAll = (message) => {
    const err = new Error(message);
    for (const [, entry] of pending) entry.reject(err);
    pending.clear();
  };

  child.stdout?.setEncoding("utf8");
  child.stderr?.setEncoding("utf8");
  child.stdin?.on("error", () => {});

  child.stdout?.on(
    "data",
    lineSplitter((line) => {
      let msg;
      try {
        msg = JSON.parse(line);
      } catch {
        return;
      }
      if (msg.id !== undefined && msg.method === undefined) {
        const entry = pending.get(msg.id);
        if (entry === undefined) return;
        pending.delete(msg.id);
        if (msg.error !== undefined && msg.error !== null) {
          entry.reject(new Error(String(msg.error.message ?? "json-rpc error")));
        } else {
          entry.resolve(msg.result ?? {});
        }
      }
    }),
  );

  child.on("error", (err) => {
    rejectAll(err?.message ?? "spawn error");
  });
  child.on("exit", (code, signal) => {
    rejectAll(`process exited (code=${code ?? "null"}, signal=${signal ?? "null"})`);
  });

  const rpc = {
    request(method, params) {
      const id = nextId++;
      return new Promise((resolveReq, rejectReq) => {
        pending.set(id, { resolve: resolveReq, reject: rejectReq });
        try {
          child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
        } catch (err) {
          pending.delete(id);
          rejectReq(err);
        }
      });
    },
    notify(method, params) {
      const msg = params === undefined ? { jsonrpc: "2.0", method } : { jsonrpc: "2.0", method, params };
      try {
        child.stdin.write(`${JSON.stringify(msg)}\n`);
      } catch {
        // Ignore write error on closing pipe.
      }
    },
  };

  return await new Promise((resolveProbe) => {
    const finish = (result) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      rejectAll("probe finished");
      terminateChild(child);
      resolveProbe(result);
    };

    const timer = setTimeout(() => {
      timedOut = true;
      finish({ ok: false, timedOut: true, error: `probe timed out after ${bound}ms` });
    }, bound);
    timer.unref?.();

    Promise.resolve()
      .then(() => drive(rpc))
      .then((value) => finish({ ok: true, value }))
      .catch((err) =>
        finish({
          ok: false,
          timedOut,
          error: err instanceof Error ? err.message : String(err),
        }),
      );
  });
}

/**
 * Run a bounded one-shot CLI process and collect stdout within `timeoutMs`.
 */
async function runBoundedCommand({ bin, args, env, timeoutMs, spawnFn = spawn }) {
  const bound = Math.max(10, Number(timeoutMs ?? MODEL_PROBE_TIMEOUT_MS));
  let child;
  try {
    const spec = spawnFn === spawn ? prepareSpawn(bin, args, { env }) : { command: bin, args, options: {} };
    child = spawnFn(spec.command, spec.args, { env, stdio: ["ignore", "pipe", "pipe"], ...spec.options });
  } catch (err) {
    return { ok: false, timedOut: false, stdout: "", error: err?.message ?? String(err) };
  }

  return await new Promise((resolveCmd) => {
    let settled = false;
    let stdout = "";
    let stderr = "";
    const finish = (result) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolveCmd(result);
    };

    child.stdout?.setEncoding("utf8");
    child.stderr?.setEncoding("utf8");
    child.stdout?.on("data", (chunk) => {
      stdout += chunk;
    });
    child.stderr?.on("data", (chunk) => {
      stderr += chunk;
    });
    child.on("error", (err) => {
      finish({ ok: false, timedOut: false, stdout, error: err?.message ?? String(err) });
    });
    child.on("close", (code) => {
      if (code === 0) finish({ ok: true, timedOut: false, stdout, error: null });
      else finish({ ok: false, timedOut: false, stdout, error: stderr.trim() || `exit ${code}` });
    });

    const timer = setTimeout(() => {
      terminateChild(child);
      finish({ ok: false, timedOut: true, stdout, error: `probe timed out after ${bound}ms` });
    }, bound);
    timer.unref?.();
  });
}

/**
 * Probe `codex` available models via `codex app-server` JSON-RPC `model/list` (L1),
 * enriching missing `is_default` from `<home>/.codex/config.toml` + `env.CODEX_MODEL`,
 * and falling back to L2 (`config`) then L3 (`observed`) on failure.
 */
export async function probeCodexModels(options = {}) {
  const env = options.env ?? process.env;
  const home = options.home ?? (env.HOME || env.USERPROFILE || homedir());
  const timeoutMs = Number(options.timeoutMs ?? MODEL_PROBE_TIMEOUT_MS);
  const bin = options.bin ?? KIND_COMMANDS.codex ?? "codex";
  const installed = options.installed ?? isKindAvailable("codex", { env, bins: { codex: bin } });

  const readConfig = () => parseCodexConfig(readTextIfExists(join(home, ".codex", "config.toml")), env);

  const fallback = async (availableFlag, status, error = null) => {
    const config = readConfig();
    let models = normalizeProbedModels(
      "codex",
      config.models.map((entry) => ({ ...entry, available: availableFlag })),
    );
    if (models.length === 0) {
      const observed = await resolveObservedEntries(options, { available: availableFlag });
      models = normalizeProbedModels("codex", observed);
    }
    return {
      actor_kind: "codex",
      ok: models.length > 0,
      status,
      timedOut: status === "timeout",
      models,
      ...(error === null ? {} : { error }),
    };
  };

  if (!installed) {
    return fallback(false, "not_installed");
  }

  const probe = await runBoundedJsonRpc(
    {
      bin,
      args: ["app-server", "--listen", "stdio://"],
      env,
      timeoutMs,
      spawnFn: options.spawn,
    },
    async (rpc) => {
      await rpc.request("initialize", {
        clientInfo: CLIENT_INFO,
        capabilities: { experimentalApi: true },
      });
      rpc.notify("initialized");
      const listed = await rpc.request("model/list", {});
      return listed;
    },
  );

  if (probe.ok) {
    const rawList = Array.isArray(probe.value)
      ? probe.value
      : Array.isArray(probe.value?.data)
        ? probe.value.data
        : Array.isArray(probe.value?.models)
          ? probe.value.models
          : [];
    const mapped = rawList.map((item) => {
      if (typeof item === "string") {
        return { model_id: item, source: LLM_MODEL_SOURCE.CLI_PROBE, available: true };
      }
      return {
        model_id: item?.id ?? item?.model ?? item?.model_id ?? item?.modelId,
        display_name: item?.displayName ?? item?.display_name ?? item?.name,
        is_default: item?.isDefault === true || item?.is_default === true || item?.default === true,
        source: LLM_MODEL_SOURCE.CLI_PROBE,
        available: item?.available !== false,
      };
    });
    const probed = normalizeProbedModels("codex", mapped);
    if (probed.length > 0) {
      const config = readConfig();
      const models = enrichProbedWithConfig(probed, config.models, { fillDisplayName: false });
      return { actor_kind: "codex", ok: true, status: "probed", timedOut: false, models };
    }
  }

  return fallback(true, probe.timedOut ? "timeout" : "fallback", probe.ok ? null : probe.error);
}

/**
 * Probe `antigravity` available models via `agy acp --stdio` `session/new`
 * (`models.availableModels[]` & `currentModelId`).
 * On offline / not-logged-in / timeout, retains previous snapshot with `available: false`,
 * falling back to L3 (`observed`, `available: false`) when no previous snapshot exists.
 */
export async function probeAntigravityModels(options = {}) {
  const env = options.env ?? process.env;
  const timeoutMs = Number(options.timeoutMs ?? ANTIGRAVITY_MODEL_PROBE_TIMEOUT_MS);
  const bin = options.bin ?? KIND_COMMANDS.antigravity ?? "agy";
  const installed =
    options.installed ?? isKindAvailable("antigravity", { env, bins: { antigravity: bin } });
  const previousModels = Array.isArray(options.previousModels) ? options.previousModels : [];

  const offlineFallback = async (status, error = null) => {
    let models = normalizeProbedModels(
      "antigravity",
      previousModels.map((entry) => ({ ...entry, available: false })),
    );
    if (models.length === 0) {
      const observed = await resolveObservedEntries(options, { available: false });
      models = normalizeProbedModels("antigravity", observed);
    }
    return {
      actor_kind: "antigravity",
      ok: false,
      status,
      timedOut: status === "timeout",
      models,
      ...(error === null ? {} : { error }),
    };
  };

  if (!installed) {
    return offlineFallback("not_installed");
  }

  const probe = await runBoundedJsonRpc(
    {
      bin,
      args: ["acp", "--stdio"],
      env,
      timeoutMs,
      spawnFn: options.spawn,
    },
    async (rpc) => {
      await rpc.request("initialize", {
        protocolVersion: ACP_PROTOCOL_VERSION,
        clientInfo: CLIENT_INFO,
        clientCapabilities: {},
      });
      const created = await rpc.request("session/new", {
        cwd: options.cwd ?? tmpdir(),
        mcpServers: [],
      });
      const sid = created?.sessionId ?? created?.session_id ?? null;
      if (typeof sid === "string" && sid !== "") {
        void rpc.request("session/close", { sessionId: sid }).catch(() => {});
      }
      return created;
    },
  );

  if (probe.ok) {
    const modelsBox = probe.value?.models ?? {};
    const currentId =
      typeof modelsBox?.currentModelId === "string"
        ? modelsBox.currentModelId.trim()
        : typeof modelsBox?.current_model_id === "string"
          ? modelsBox.current_model_id.trim()
          : null;
    const rawList = Array.isArray(modelsBox?.availableModels)
      ? modelsBox.availableModels
      : Array.isArray(modelsBox?.available_models)
        ? modelsBox.available_models
        : [];
    const mapped = rawList.map((item) => {
      if (typeof item === "string") {
        return {
          model_id: item,
          is_default: currentId !== null && item.trim() === currentId,
          source: LLM_MODEL_SOURCE.CLI_PROBE,
          available: true,
        };
      }
      const id = String(item?.modelId ?? item?.model_id ?? item?.id ?? "").trim();
      return {
        model_id: id,
        display_name: item?.name ?? item?.displayName ?? item?.display_name ?? id,
        is_default:
          item?.isDefault === true ||
          item?.is_default === true ||
          (currentId !== null && id === currentId),
        source: LLM_MODEL_SOURCE.CLI_PROBE,
        available: item?.available !== false,
      };
    });
    if (currentId !== null && isValidModelId(currentId)) {
      mapped.push({
        model_id: currentId,
        display_name: currentId,
        is_default: true,
        source: LLM_MODEL_SOURCE.CLI_PROBE,
        available: true,
      });
    }
    const models = normalizeProbedModels("antigravity", mapped);
    if (models.length > 0) {
      return { actor_kind: "antigravity", ok: true, status: "probed", timedOut: false, models };
    }
  }

  return offlineFallback(probe.timedOut ? "timeout" : "offline", probe.ok ? null : probe.error);
}

/**
 * Probe `pi` available models via `pi --list-models` (L1), enriching missing
 * `display_name` / `is_default` from local config, and falling back to L2 (`config`)
 * then L3 (`observed`) on failure.
 */
export async function probePiModels(options = {}) {
  const env = options.env ?? process.env;
  const home = options.home ?? (env.HOME || env.USERPROFILE || homedir());
  const timeoutMs = Number(options.timeoutMs ?? MODEL_PROBE_TIMEOUT_MS);
  const bin = options.bin ?? KIND_COMMANDS.pi ?? "pi";
  const installed = options.installed ?? isKindAvailable("pi", { env, bins: { pi: bin } });

  const fallback = async (availableFlag, status, error = null) => {
    let models = normalizeProbedModels(
      "pi",
      readPiConfigModels(home).map((entry) => ({ ...entry, available: availableFlag })),
    );
    if (models.length === 0) {
      const observed = await resolveObservedEntries(options, { available: availableFlag });
      models = normalizeProbedModels("pi", observed);
    }
    return {
      actor_kind: "pi",
      ok: models.length > 0,
      status,
      timedOut: status === "timeout",
      models,
      ...(error === null ? {} : { error }),
    };
  };

  if (!installed) {
    return fallback(false, "not_installed");
  }

  const cmd = await runBoundedCommand({
    bin,
    args: ["--list-models"],
    env,
    timeoutMs,
    spawnFn: options.spawn,
  });

  if (cmd.ok) {
    const parsed = parsePiListModelsOutput(cmd.stdout).map((entry) => ({
      ...entry,
      available: true,
    }));
    const probed = normalizeProbedModels("pi", parsed);
    if (probed.length > 0) {
      const fromConfig = readPiConfigModels(home);
      const models = enrichProbedWithConfig(probed, fromConfig, { fillDisplayName: true });
      return { actor_kind: "pi", ok: true, status: "probed", timedOut: false, models };
    }
  }

  return fallback(true, cmd.timedOut ? "timeout" : "fallback", cmd.ok ? null : cmd.error);
}

const CLAUDE_DEFAULT_TIER_ORDER = Object.freeze(["OPUS", "SONNET", "HAIKU", "FABLE"]);
const CLAUDE_DEFAULT_MODEL_KEY_RE = /^ANTHROPIC_DEFAULT_([A-Z0-9_]+)_MODEL$/;
const CLAUDE_BUILTIN_ALIAS_IDS = Object.freeze(CLAUDE_BUILTIN_MODELS.map((m) => m.model_id.toLowerCase()));

/**
 * Merge Claude `env` layers in ascending precedence (`settings.json` < `settings.local.json` < `process.env`).
 * When a higher layer changes `*_MODEL` without providing its companion `*_MODEL_NAME`,
 * any stale `*_MODEL_NAME` from a lower layer is cleared.
 */
function mergeClaudeEnvLayers(layers) {
  /** @type {Record<string, string>} */
  const merged = {};
  for (const layer of layers) {
    if (layer === null || layer === undefined || typeof layer !== "object" || Array.isArray(layer)) {
      continue;
    }
    const entries = Object.entries(layer);
    const layerHasKey = new Set(entries.map(([k]) => k));
    for (const [key, rawVal] of entries) {
      if (typeof rawVal !== "string") continue;
      const val = rawVal.trim();
      const prev = merged[key];
      if (val === "") {
        delete merged[key];
      } else {
        merged[key] = val;
      }
      if (key.endsWith("_MODEL") && prev !== undefined && prev !== val) {
        const nameKey = `${key}_NAME`;
        if (!layerHasKey.has(nameKey)) {
          delete merged[nameKey];
        }
      }
    }
  }
  return merged;
}

/**
 * Probe `claude` models using L2 (`process.env > ~/.claude/settings.local.json > ~/.claude/settings.json`),
 * L3 (`observed`, without `claude-` prefix restriction and filtering remapped aliases),
 * and L4 (`builtin`, suppressed on custom gateways or per remapped tier).
 */
export async function probeClaudeModels(options = {}) {
  const env = options.env ?? process.env;
  const home = options.home ?? (env.HOME || env.USERPROFILE || homedir());
  const bin = options.bin ?? KIND_COMMANDS.claude ?? "claude";
  const installed = options.installed ?? isKindAvailable("claude", { env, bins: { claude: bin } });

  const settings = readJsonIfExists(join(home, ".claude", "settings.json"));
  const localSettings = readJsonIfExists(join(home, ".claude", "settings.local.json"));
  const mergedEnv = mergeClaudeEnvLayers([settings?.env, localSettings?.env, env]);

  const isCustomGateway = isCustomAnthropicGateway(mergedEnv.ANTHROPIC_BASE_URL);

  // Collect all `ANTHROPIC_DEFAULT_<TIER>_MODEL` mappings in deterministic order.
  const tierEntries = [];
  for (const [key, val] of Object.entries(mergedEnv)) {
    const match = CLAUDE_DEFAULT_MODEL_KEY_RE.exec(key);
    if (match === null) continue;
    if (!isValidModelId(val)) continue;
    const tier = match[1];
    const displayName = cleanDisplayName(mergedEnv[`${key}_NAME`], val);
    tierEntries.push({ tier, alias: tier.toLowerCase(), modelId: val, displayName });
  }
  tierEntries.sort((a, b) => {
    const ia = CLAUDE_DEFAULT_TIER_ORDER.indexOf(a.tier);
    const ib = CLAUDE_DEFAULT_TIER_ORDER.indexOf(b.tier);
    if (ia !== -1 && ib !== -1) return ia - ib;
    if (ia !== -1) return -1;
    if (ib !== -1) return 1;
    return a.tier < b.tier ? -1 : a.tier > b.tier ? 1 : 0;
  });

  /** @type {Map<string, {modelId: string, displayName: string}>} */
  const aliasMap = new Map();
  const remappedAliases = new Set();
  for (const item of tierEntries) {
    aliasMap.set(item.alias, { modelId: item.modelId, displayName: item.displayName });
    remappedAliases.add(item.alias);
  }

  /** Dereference a bare alias (`opus`/`sonnet`/`haiku`/`fable`/`opusplan`) through `aliasMap`. */
  const dereference = (rawModel, fallbackName) => {
    const lower = rawModel.toLowerCase();
    if (aliasMap.has(lower)) {
      const mapped = aliasMap.get(lower);
      return {
        modelId: mapped.modelId,
        displayName:
          mapped.displayName !== mapped.modelId
            ? mapped.displayName
            : cleanDisplayName(fallbackName, mapped.modelId),
      };
    }
    if (lower === "opusplan" && aliasMap.has("opus") && aliasMap.has("sonnet")) {
      const opusMapped = aliasMap.get("opus");
      const sonnetMapped = aliasMap.get("sonnet");
      const chosen = opusMapped.modelId === sonnetMapped.modelId
        ? {
            modelId: opusMapped.modelId,
            displayName:
              opusMapped.displayName !== opusMapped.modelId
                ? opusMapped.displayName
                : sonnetMapped.displayName,
          }
        : opusMapped;
      return chosen;
    }
    return { modelId: rawModel, displayName: cleanDisplayName(fallbackName, rawModel) };
  };

  const configEntries = [];

  // Default model slot: `ANTHROPIC_MODEL` > `settings.local.json.model` > `settings.json.model`.
  const localModel = typeof localSettings?.model === "string" ? localSettings.model.trim() : "";
  const baseModel = typeof settings?.model === "string" ? settings.model.trim() : "";
  const settingsModel = localModel !== "" ? localModel : baseModel;
  const envModel = typeof mergedEnv.ANTHROPIC_MODEL === "string" ? mergedEnv.ANTHROPIC_MODEL : "";
  const defaultRaw = envModel !== "" ? envModel : settingsModel;
  let hasDefault = false;

  if (defaultRaw !== "") {
    const resolved = dereference(defaultRaw, envModel !== "" ? mergedEnv.ANTHROPIC_MODEL_NAME : null);
    if (isValidModelId(resolved.modelId)) {
      hasDefault = true;
      configEntries.push({
        model_id: resolved.modelId,
        display_name: resolved.displayName,
        is_default: true,
        source: LLM_MODEL_SOURCE.CONFIG,
        available: installed,
      });
    }
  }

  // Remapped tier models (`ANTHROPIC_DEFAULT_*_MODEL`).
  for (const item of tierEntries) {
    configEntries.push({
      model_id: item.modelId,
      display_name: item.displayName,
      is_default: false,
      source: LLM_MODEL_SOURCE.CONFIG,
      available: installed,
    });
  }

  // Secondary model env vars (`ANTHROPIC_SMALL_FAST_MODEL`, `CLAUDE_CODE_SUBAGENT_MODEL`).
  for (const envKey of ["ANTHROPIC_SMALL_FAST_MODEL", "CLAUDE_CODE_SUBAGENT_MODEL"]) {
    const rawVal = mergedEnv[envKey];
    if (typeof rawVal !== "string" || rawVal === "") continue;
    const resolved = dereference(rawVal, mergedEnv[`${envKey}_NAME`]);
    if (!isValidModelId(resolved.modelId)) continue;
    configEntries.push({
      model_id: resolved.modelId,
      display_name: resolved.displayName,
      is_default: false,
      source: LLM_MODEL_SOURCE.CONFIG,
      available: installed,
    });
  }

  // When no explicit default was configured on a custom gateway, promote `sonnet` mapping or sole model.
  if (!hasDefault && isCustomGateway && configEntries.length > 0) {
    const implicitDefaultId =
      aliasMap.get("sonnet")?.modelId ??
      (() => {
        const uniqueIds = new Set(configEntries.map((e) => e.model_id));
        return uniqueIds.size === 1 ? [...uniqueIds][0] : null;
      })();
    if (implicitDefaultId !== null) {
      for (const entry of configEntries) {
        if (entry.model_id === implicitDefaultId) {
          entry.is_default = true;
          break;
        }
      }
    }
  }

  // Compute suppressed aliases for L3 (`observed`) and L4 (`builtin`).
  const suppressedAliases = new Set(remappedAliases);
  if (remappedAliases.has("opus") && remappedAliases.has("sonnet")) {
    suppressedAliases.add("opusplan");
  }
  if (isCustomGateway) {
    for (const id of CLAUDE_BUILTIN_ALIAS_IDS) suppressedAliases.add(id);
  }

  // L3: Observed session models (no `claude-` prefix limit, filtered against suppressed aliases).
  const observedEntries = await resolveObservedEntries(options, {
    available: installed,
    suppressedAliases,
  });

  // L4: Official stable aliases (`builtin`) — suppressed on custom gateway or per remapped tier.
  const builtinEntries = [];
  if (!isCustomGateway) {
    for (const alias of CLAUDE_BUILTIN_MODELS) {
      if (suppressedAliases.has(alias.model_id.toLowerCase())) continue;
      builtinEntries.push({
        ...alias,
        is_default: false,
        available: installed,
      });
    }
  }

  const models = normalizeProbedModels("claude", [
    ...configEntries,
    ...observedEntries,
    ...builtinEntries,
  ]);
  return {
    actor_kind: "claude",
    ok: installed,
    status: installed ? "probed" : "not_installed",
    timedOut: false,
    models,
  };
}

/**
 * Probe one platform's available models with a strict hard timeout.
 *
 * @param {"claude"|"codex"|"pi"|"antigravity"} kind
 * @param {object} [options]
 */
export async function probeKindModels(kind, options = {}) {
  switch (kind) {
    case "codex":
      return probeCodexModels(options);
    case "antigravity":
      return probeAntigravityModels(options);
    case "pi":
      return probePiModels(options);
    case "claude":
      return probeClaudeModels(options);
    default:
      return {
        actor_kind: String(kind),
        ok: false,
        status: "unsupported",
        timedOut: false,
        models: [],
      };
  }
}

/**
 * Read observed runtime models for any loop platform (`claude`, `codex`, `pi`, `antigravity`)
 * from the board via `taskctl session list --owner-kind <kind> --limit 200`.
 *
 * Accepts any model ID passing `isValidModelId` (no vendor prefix restriction) while
 * excluding bare aliases in `suppressedAliases`. Best-effort; returns `[]` on any failure.
 *
 * @param {string} kind
 * @param {object} opts
 * @param {typeof runCliAsync} runAsync
 * @param {number} timeoutMs
 * @param {Iterable<string>|null} [suppressedAliases]
 * @returns {Promise<string[]>}
 */
export async function readObservedKindModels(kind, opts, runAsync, timeoutMs, suppressedAliases = null) {
  const actorKind = typeof kind === "string" ? kind.trim() : "";
  if (actorKind === "" || opts === undefined || opts === null || opts.dryRun === true) return [];
  const res = await runAsync(
    opts,
    BOARD_ACTOR_ID,
    ["session", "list", "--owner-kind", actorKind, "--limit", "200"],
    { actorKind: SYSTEM_KIND, timeoutMs },
  );
  if (res?.ok !== true) return [];
  const sessions = Array.isArray(res.data?.sessions) ? res.data.sessions : [];
  const suppressed = toLowerAliasSet(suppressedAliases);
  const found = new Set();
  const collect = (raw) => {
    if (typeof raw !== "string") return;
    const trimmed = raw.trim();
    if (!isValidModelId(trimmed)) return;
    if (suppressed !== null && suppressed.has(trimmed.toLowerCase())) return;
    found.add(trimmed);
  };
  for (const session of sessions) {
    // Wire shape (`sessionToWire`): runtime-observed models live under `session.telemetry`.
    collect(session?.telemetry?.model);
    if (Array.isArray(session?.telemetry?.models)) {
      for (const model of session.telemetry.models) collect(model);
    }
    // Keep top-level fallback for compatibility with flat session fixtures.
    collect(session?.model);
    if (Array.isArray(session?.models)) {
      for (const model of session.models) collect(model);
    }
  }
  return [...found];
}

/** Path to the supervisor's model catalog sync cache file. */
export function modelCatalogCacheFile(stateDir) {
  return join(String(stateDir), STATE_FILES.modelCatalogCache);
}

/**
 * Probe all four platforms (or a specified subset) concurrently and sync only
 * changed catalogs via `taskctl llm models sync --kind <kind> --file -`.
 *
 * Content-hash idempotent: when a platform's normalized model list hash matches
 * the cached last-synced hash, `taskctl llm models sync` is skipped completely.
 *
 * @param {{
 *   opts?: object,
 *   stateDir?: string|null,
 *   kinds?: readonly string[],
 *   home?: string,
 *   env?: NodeJS.ProcessEnv,
 *   bins?: Record<string, string>,
 *   installed?: Record<string, boolean>,
 *   timeoutMs?: number,
 *   minIntervalMs?: number,
 *   now?: () => number,
 *   spawn?: typeof spawn,
 *   runAsync?: typeof runCliAsync,
 *   observedClaudeModels?: string[],
 *   observedModelsByKind?: Record<string, string[]>,
 *   log?: (line: string, meta?: object) => void,
 * }} [input]
 */
export async function syncModelCatalog(input = {}) {
  const opts = input.opts ?? {};
  const env = input.env ?? process.env;
  const home = input.home ?? (typeof opts.home === "string" && opts.home !== "" ? opts.home : (env.HOME || env.USERPROFILE || homedir()));
  const explicitTimeoutMs =
    input.timeoutMs !== undefined && input.timeoutMs !== null ? Number(input.timeoutMs) : null;
  const resolveKindTimeoutMs = (kind) =>
    explicitTimeoutMs !== null ? explicitTimeoutMs : modelProbeTimeoutMs(kind);
  const cliTimeoutMs = explicitTimeoutMs ?? MODEL_PROBE_TIMEOUT_MS;
  const kinds = Array.isArray(input.kinds) ? input.kinds : LLM_MODEL_ACTOR_KINDS;
  const runAsync = typeof input.runAsync === "function" ? input.runAsync : runCliAsync;
  const log = typeof input.log === "function" ? input.log : () => {};
  const now = typeof input.now === "function" ? input.now : () => Date.now();
  const stateDir = typeof input.stateDir === "string" && input.stateDir !== "" ? input.stateDir : null;
  const cachePath = stateDir !== null ? modelCatalogCacheFile(stateDir) : null;

  const cache = cachePath !== null
    ? readJsonFile(cachePath, { version: 1, kinds: {} }).value
    : { version: 1, kinds: {} };
  if (cache.kinds === null || typeof cache.kinds !== "object") cache.kinds = {};

  const minIntervalMs = Number(input.minIntervalMs ?? 0);
  const nowMs = now();
  const configFingerprint = configMtimeFingerprint(modelCatalogConfigPaths(home));

  if (
    minIntervalMs > 0 &&
    typeof cache.lastProbeAtMs === "number" &&
    nowMs - cache.lastProbeAtMs < minIntervalMs &&
    cache.configFingerprint === configFingerprint
  ) {
    return {
      ok: true,
      skipped: "cooldown",
      synced: 0,
      unchanged: kinds.length,
      failed: 0,
      results: {},
    };
  }

  const probeTasks = kinds.map(async (kind) => {
    const prevEntry = cache.kinds[kind] ?? null;
    const bin = input.bins?.[kind];
    const installedOverride = input.installed?.[kind];
    const kindTimeoutMs = resolveKindTimeoutMs(kind);
    const observedOverride =
      input.observedModelsByKind?.[kind] ??
      (kind === "claude" ? input.observedClaudeModels : undefined);
    const probed = await probeKindModels(kind, {
      env,
      home,
      timeoutMs: kindTimeoutMs,
      ...(bin === undefined ? {} : { bin }),
      ...(installedOverride === undefined ? {} : { installed: installedOverride }),
      ...(input.spawn === undefined ? {} : { spawn: input.spawn }),
      previousModels: Array.isArray(prevEntry?.models) ? prevEntry.models : [],
      ...(observedOverride === undefined ? {} : { observedModels: observedOverride }),
      readObservedModels: (suppressedAliases) =>
        readObservedKindModels(kind, opts, runAsync, kindTimeoutMs, suppressedAliases),
    });
    return { kind, probed, prevEntry };
  });

  const settled = await Promise.allSettled(probeTasks);
  const results = {};
  const changedKinds = [];
  const updatedKindEntries = {};
  let synced = 0;
  let unchanged = 0;
  let failed = 0;
  let cacheDirty = false;

  for (const item of settled) {
    if (item.status !== "fulfilled") {
      failed += 1;
      const errMsg = item.reason instanceof Error ? item.reason.message : String(item.reason ?? UNKNOWN_VALUE);
      log(`model catalog: probe failed (${errMsg})`, { level: "warn" });
      continue;
    }
    const { kind, probed, prevEntry } = item.value;
    if (probed.status !== "probed" && probed.status !== "not_installed") {
      const detail = probed.error ? `: ${probed.error}` : "";
      log(`model catalog: probe failed for ${kind} (status=${probed.status}${detail})`, {
        level: "warn",
      });
    }
    const hash = modelCatalogHash(kind, probed.models);

    if (prevEntry?.hash === hash) {
      unchanged += 1;
      results[kind] = {
        ...probed,
        hash,
        synced: false,
        skipped: "unchanged",
      };
      continue;
    }

    if (opts.dryRun === true) {
      results[kind] = {
        ...probed,
        hash,
        synced: false,
        skipped: "dry-run",
      };
      continue;
    }

    const payload = JSON.stringify({
      actor_kind: kind,
      models: probed.models,
    });
    const cliResult = await runAsync(
      opts,
      BOARD_ACTOR_ID,
      ["llm", "models", "sync", "--kind", kind, "--file", "-"],
      { input: payload, actorKind: SYSTEM_KIND, timeoutMs: cliTimeoutMs },
    );

    if (cliResult?.ok === true) {
      synced += 1;
      changedKinds.push(kind);
      const nextEntry = {
        hash,
        models: probed.models,
        syncedAt: new Date(now()).toISOString(),
        status: probed.status,
      };
      cache.kinds[kind] = nextEntry;
      updatedKindEntries[kind] = nextEntry;
      cacheDirty = true;
      results[kind] = {
        ...probed,
        hash,
        synced: true,
        changed: cliResult.data?.changed ?? true,
      };
    } else {
      failed += 1;
      const errMsg = cliResult?.error ?? UNKNOWN_VALUE;
      log(`model catalog: sync failed for ${kind} (${errMsg})`, { level: "warn" });
      results[kind] = {
        ...probed,
        hash,
        synced: false,
        error: errMsg,
      };
    }
  }

  const coversAllKinds = LLM_MODEL_ACTOR_KINDS.every((kind) => kinds.includes(kind));
  if (cachePath !== null && (cacheDirty || minIntervalMs > 0)) {
    // Re-read synchronously before writing so concurrent per-kind fast-path
    // syncs never clobber each other's updated `kinds` entries.
    const latest = readJsonFile(cachePath, { version: 1, kinds: {} }).value;
    if (latest.kinds === null || typeof latest.kinds !== "object") latest.kinds = {};
    for (const [kind, entry] of Object.entries(updatedKindEntries)) {
      latest.kinds[kind] = entry;
    }
    if (coversAllKinds || minIntervalMs > 0) {
      latest.lastProbeAtMs = nowMs;
      latest.configFingerprint = configFingerprint;
    }
    writeJsonFile(cachePath, latest);
  }

  return {
    ok: failed === 0,
    synced,
    unchanged,
    failed,
    changedKinds,
    results,
  };
}
