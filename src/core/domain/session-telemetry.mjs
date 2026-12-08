/**
 * Session telemetry — the closed vocabularies and the one normaliser.
 *
 * An `agent_sessions` row is the board's record of one lane; the telemetry beside
 * it is the snapshot of what the runtime reported for that lane's **current
 * native conversation** (plan §3.1, §5.3 of the session-telemetry plan):
 *
 *   * the model **set** (never the harness — `owner_kind` is `claude`/`codex`/`pi`,
 *     a gateway can route a `claude` session to any model, plan §3.4);
 *   * three durations (`started_at`, `active_ms`, `last_turn_ms`, `turns`);
 *   * the role skill and how it was loaded (`host-inject` / `opener`).
 *
 * Token counters and the skill-evidence array are part of the same frozen
 * contract but are filled by the later phases (P2/P3/P4); this module defines
 * their shape now so nothing has to move when they start arriving.
 *
 * Pure: no Node builtins, no I/O. The command layer owns the transaction; this
 * module owns the words and the validation, so the CLI, the HTTP body and the
 * repository all refuse the same bad value with the same code.
 */

import { DomainError, ERROR_CODE } from "../../foundation/errors.mjs";

/** How the role skill entered the conversation (plan §3.5). */
export const ROLE_SKILL_SOURCES = Object.freeze(["host-inject", "opener"]);

/** Where the token numbers came from (plan §7.2). */
export const TOKEN_SOURCES = Object.freeze(["runtime-report", "host-measured", "mixed"]);

/**
 * TP-0612 — the session-summary aggregation window vocabulary.
 *
 * Fixed to `7d` by product decision (TP-0610): no switchable time range.
 * Declared once here so the HTTP route's request schema (`oneOf`), the command
 * layer and tests all bind to the same closed set (TS-12 / TS-13).
 */
export const SESSION_SUMMARY_WINDOW_7D = "7d";
export const SESSION_SUMMARY_WINDOWS = Object.freeze([SESSION_SUMMARY_WINDOW_7D]);
export const SESSION_SUMMARY_WINDOW_MS = Object.freeze({
  [SESSION_SUMMARY_WINDOW_7D]: 7 * 24 * 60 * 60 * 1000,
});

/**
 * The telemetry fields, in camelCase — the DTO names the repository and the
 * command layer carry. The HTTP body and the wire are snake_case; the mapping
 * lives in `normalizeSessionTelemetry` (in) and `sessionToWire` (out).
 *
 * `roleSkill` / `roleSkillSource` are **lane-scoped**: a role keeps its skill
 * across a new native conversation, so a `usage_session` change does not clear
 * them. Every other value is conversation-scoped (plan §5.3).
 */
export const TELEMETRY_FIELDS = Object.freeze([
  "usageSession",
  "model",
  "models",
  "roleSkill",
  "roleSkillSource",
  "skills",
  "tokensInput",
  "tokensOutput",
  "tokensCacheRead",
  "tokensCacheWrite",
  "costUsd",
  "startedAt",
  "activeMs",
  "lastTurnMs",
  "turns",
  "tokenSource",
  "runtimeVersion",
]);

/** Survive a new native conversation. */
export const TELEMETRY_LANE_FIELDS = Object.freeze(["roleSkill", "roleSkillSource"]);

/**
 * Cleared when the supplied `usage_session` differs from the recorded one —
 * the only path that may overwrite a known value with an empty one.
 */
export const TELEMETRY_RESET_FIELDS = Object.freeze(
  TELEMETRY_FIELDS.filter(
    (field) => field !== "usageSession" && !TELEMETRY_LANE_FIELDS.includes(field),
  ),
);

/** wire (snake_case) → DTO (camelCase). */
const WIRE_KEY = Object.freeze({
  usage_session: "usageSession",
  model: "model",
  models: "models",
  role_skill: "roleSkill",
  role_skill_source: "roleSkillSource",
  skills: "skills",
  tokens_input: "tokensInput",
  tokens_output: "tokensOutput",
  tokens_cache_read: "tokensCacheRead",
  tokens_cache_write: "tokensCacheWrite",
  cost_usd: "costUsd",
  started_at: "startedAt",
  active_ms: "activeMs",
  last_turn_ms: "lastTurnMs",
  turns: "turns",
  token_source: "tokenSource",
  runtime_version: "runtimeVersion",
});

/** A telemetry refusal — one code (`VALIDATION_FAILED`), one field for the caller. */
function invalid(field, received, expectation) {
  throw new DomainError(ERROR_CODE.VALIDATION_FAILED, {
    message: `session telemetry ${field} ${expectation}`,
    details: { field: `telemetry.${field}`, received },
  });
}

/** @param {unknown} value */
function isPlainObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

/** An optional non-empty string; `undefined` when the key is absent. */
function optionalText(input, key, field) {
  const value = input[key];
  if (value === undefined || value === null) return undefined;
  if (typeof value !== "string" || value.trim() === "") invalid(field, value, "must be a non-empty string");
  return value.trim();
}

/** An optional non-negative integer; `undefined` when the key is absent. */
function optionalCount(input, key, field) {
  const value = input[key];
  if (value === undefined || value === null) return undefined;
  if (!Number.isInteger(value) || value < 0) invalid(field, value, "must be a non-negative integer");
  return value;
}

/** An optional non-negative finite number. */
function optionalAmount(input, key, field) {
  const value = input[key];
  if (value === undefined || value === null) return undefined;
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) {
    invalid(field, value, "must be a non-negative number");
  }
  return value;
}

/** A closed vocabulary member. */
function optionalMember(input, key, field, allowed) {
  const value = input[key];
  if (value === undefined || value === null) return undefined;
  if (typeof value !== "string" || !allowed.includes(value)) {
    invalid(field, value, `must be one of ${allowed.join(", ")}`);
  }
  return value;
}

/**
 * One skill-evidence entry, normalised to the documented members.
 *
 * The evidence model is plan §3.5: a name, every source that loaded it, the
 * counters, the last observation and whether the path resolved through the
 * catalog. `hash` (TP-0589 · BM-15) is the skill directory's content
 * fingerprint **at delivery time** — the one `skillFingerprint` sha256, so the
 * dispatch receipt and the origin ledger speak the same number; `null` when
 * the content could not be fingerprinted (a path outside the catalog, a
 * vanished dir). Unknown keys are dropped — a later phase may add a member
 * without teaching this validator, but only the documented ones reach the
 * board.
 *
 * @param {unknown} entry
 * @param {number} index
 * @returns {{name: string, sources: string[], invocations: number, reads: number,
 *   partial_reads: number, last_at: string|null, via: string[], catalog: boolean,
 *   hash: string|null}}
 */
const SKILL_HASH_PATTERN = /^[0-9a-f]{64}$/;

function normalizeSkill(entry, index) {
  if (!isPlainObject(entry)) invalid(`skills[${index}]`, entry, "must be an object");
  const name = typeof entry.name === "string" ? entry.name.trim() : "";
  if (name === "") invalid(`skills[${index}].name`, entry.name, "must be a non-empty string");
  const strings = (value, field) => {
    if (value === undefined || value === null) return [];
    if (!Array.isArray(value) || value.some((item) => typeof item !== "string" || item === "")) {
      invalid(`skills[${index}].${field}`, value, "must be an array of non-empty strings");
    }
    return [...new Set(value)];
  };
  const count = (value, field) => {
    if (value === undefined || value === null) return 0;
    if (!Number.isInteger(value) || value < 0) invalid(`skills[${index}].${field}`, value, "must be a non-negative integer");
    return value;
  };
  const lastAt = entry.last_at ?? null;
  if (lastAt !== null && (typeof lastAt !== "string" || Number.isNaN(Date.parse(lastAt)))) {
    invalid(`skills[${index}].last_at`, lastAt, "must be an ISO timestamp or null");
  }
  const hash = entry.hash ?? null;
  if (hash !== null && (typeof hash !== "string" || !SKILL_HASH_PATTERN.test(hash))) {
    invalid(`skills[${index}].hash`, entry.hash, "must be a sha256 hex digest or null");
  }
  return {
    name,
    sources: strings(entry.sources, "sources"),
    invocations: count(entry.invocations, "invocations"),
    reads: count(entry.reads, "reads"),
    partial_reads: count(entry.partial_reads, "partial_reads"),
    last_at: lastAt,
    via: strings(entry.via, "via"),
    catalog: entry.catalog !== false,
    hash,
  };
}

/**
 * Validate and normalise one `telemetry` object from a caller.
 *
 * Accepts the snake_case wire shape (what `session set|close` sends) and returns
 * the flat camelCase DTO the repository writes. `null` / `undefined` means "no
 * telemetry in this call" — every field then keeps its recorded value.
 *
 * @param {unknown} input
 * @returns {Record<string, unknown>|undefined}
 */
export function normalizeSessionTelemetry(input) {
  if (input === undefined || input === null) return undefined;
  if (!isPlainObject(input)) invalid("telemetry", input, "must be an object");

  /** @type {Record<string, unknown>} */
  const out = {};
  const set = (wireKey, value) => {
    if (value === undefined) return;
    out[WIRE_KEY[wireKey]] = value;
  };

  set("usage_session", optionalText(input, "usage_session", "usage_session"));
  set("role_skill", optionalText(input, "role_skill", "role_skill"));
  set("role_skill_source", optionalMember(input, "role_skill_source", "role_skill_source", ROLE_SKILL_SOURCES));
  set("runtime_version", optionalText(input, "runtime_version", "runtime_version"));
  set("token_source", optionalMember(input, "token_source", "token_source", TOKEN_SOURCES));

  // Models: the set is authoritative; `model` is its primary (plan §3.4).
  let models;
  if (input.models !== undefined && input.models !== null) {
    if (!Array.isArray(input.models) || input.models.some((m) => typeof m !== "string" || m.trim() === "")) {
      invalid("models", input.models, "must be an array of non-empty strings");
    }
    models = [...new Set(input.models.map((m) => m.trim()))];
  }
  const model = optionalText(input, "model", "model");
  if (models !== undefined) {
    out.models = models;
    out.model = models[0] ?? model;
  } else if (model !== undefined) {
    out.model = model;
  }

  if (input.skills !== undefined && input.skills !== null) {
    if (!Array.isArray(input.skills)) invalid("skills", input.skills, "must be an array");
    const seen = new Set();
    out.skills = [];
    for (const [index, entry] of input.skills.entries()) {
      const skill = normalizeSkill(entry, index);
      if (seen.has(skill.name)) continue;
      seen.add(skill.name);
      out.skills.push(skill);
    }
  }

  set("tokens_input", optionalCount(input, "tokens_input", "tokens_input"));
  set("tokens_output", optionalCount(input, "tokens_output", "tokens_output"));
  set("tokens_cache_read", optionalCount(input, "tokens_cache_read", "tokens_cache_read"));
  set("tokens_cache_write", optionalCount(input, "tokens_cache_write", "tokens_cache_write"));
  set("cost_usd", optionalAmount(input, "cost_usd", "cost_usd"));
  set("active_ms", optionalCount(input, "active_ms", "active_ms"));
  set("last_turn_ms", optionalCount(input, "last_turn_ms", "last_turn_ms"));
  set("turns", optionalCount(input, "turns", "turns"));

  if (input.started_at !== undefined && input.started_at !== null) {
    if (typeof input.started_at !== "string" || Number.isNaN(Date.parse(input.started_at))) {
      invalid("started_at", input.started_at, "must be an ISO timestamp");
    }
    out.startedAt = input.started_at;
  }

  return out;
}

/**
 * Decode a stored JSON list (`models_json` / `skills_json`) — a broken value
 * reads as an empty list, the same rule `meta_json` follows: a bad value must
 * not break a read.
 *
 * @param {unknown} text
 * @returns {unknown[]}
 */
export function decodeTelemetryList(text) {
  if (typeof text !== "string" || text === "") return [];
  try {
    const parsed = JSON.parse(text);
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

/** @param {unknown} value @returns {unknown[]} */
export function asTelemetryList(value) {
  return Array.isArray(value) ? value : [];
}

/**
 * Validate the `window` parameter for `GET /api/v1/tasks/sessions/summary`.
 *
 * Omitted or blank defaults to `7d`; any other value is refused loudly with
 * `VALIDATION_FAILED` naming `field: "window"` (TS-13).
 *
 * @param {unknown} raw
 * @returns {string}
 */
export function normalizeSessionSummaryWindow(raw) {
  if (raw === undefined || raw === null) return SESSION_SUMMARY_WINDOW_7D;
  if (typeof raw === "string") {
    const trimmed = raw.trim();
    if (trimmed === "") return SESSION_SUMMARY_WINDOW_7D;
    if (SESSION_SUMMARY_WINDOWS.includes(trimmed)) return trimmed;
  }
  throw new DomainError(ERROR_CODE.VALIDATION_FAILED, {
    message: `window must be one of ${SESSION_SUMMARY_WINDOWS.join(", ")}, got ${JSON.stringify(raw)}`,
    details: { field: "window", received: raw, allowed: [...SESSION_SUMMARY_WINDOWS] },
    hint: { fix: `pass window=${SESSION_SUMMARY_WINDOW_7D} or omit it` },
  });
}
