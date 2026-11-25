/**
 * The Sessions tab's telemetry strip — the numbers, formatted (TP-0416 · P1).
 *
 * The design round (TP-0415) fixed the strip's structure and copy; this module
 * owns the **values** the drawer renders and nothing else, so the formatting
 * rules are unit-tested without a browser:
 *
 *   * compact numbers — `1.2k`, `187.8k`, `43.5M`, one decimal, and a positive
 *     value never rounds to `0` (plan §8.3);
 *   * the tokens row — four counters split as in / out / cached plus the cost
 *     estimate; an unknown is `null`, a reported `0` stays `0`, and no scalar
 *     total is ever computed (so two runtimes' counters are never compared);
 *   * durations — `<1m`, `4m`, `2h 14m`, `3d 4h`, at most two units;
 *   * the model **set** — primary first, `+N` for the rest, the full list on
 *     `title` (never the harness: `owner_kind` is not the model);
 *   * skill chips — the role skill leads, then the evidence trail, five chips
 *     and `+N`; a failed call is not a load, a partial read still is;
 *   * the three duration readings, state-dependent.
 *
 * Missing values are `null` here, never `0` and never `"—"`: the component owns
 * the em dash and its `title`, so "unknown" cannot be confused with a real zero.
 *
 * Pure: no Vue, no DOM, no I/O.
 */

import { relativeTime } from "./activity.js";

/** The strip shows at most five skill chips; the rest are `+N` (plan §8.1). */
export const SKILL_CHIP_LIMIT = 5;

/**
 * The source precedence a chip's visible word comes from: the strongest
 * structured evidence the runtime gave (plan §3.5).
 */
const SOURCE_PRECEDENCE = Object.freeze([
  ["host-inject", "skillsInjected"],
  ["opener", "skillsOpener"],
  ["skill-tool", "skillsInvoked"],
  ["slash", "skillsInvoked"],
  ["file-read", "skillsRead"],
]);

/**
 * `1.2k` / `187.8k` / `43.5M` — one decimal at k and M, never a rounded-away
 * positive value.
 *
 * @param {unknown} value
 * @returns {string|null}
 */
export function formatCompactNumber(value) {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) return null;
  if (value < 1000) return String(Math.round(value));
  if (value < 1_000_000) return `${(value / 1000).toFixed(1)}k`;
  return `${(value / 1_000_000).toFixed(1)}M`;
}

/**
 * A wall-clock duration as `<1m` / `4m` / `2h 14m` / `3d 4h`.
 *
 * At most two units: a day of idle time must not print as `24h 0m`, and an
 * unknown (`null`) stays `null` so the caller can render `—`.
 *
 * @param {unknown} ms
 * @returns {string|null}
 */
export function formatDuration(ms) {
  if (typeof ms !== "number" || !Number.isFinite(ms) || ms < 0) return null;
  const minutes = Math.floor(ms / 60_000);
  if (minutes < 1) return "<1m";
  if (minutes < 60) return `${minutes}m`;
  const hours = Math.floor(minutes / 60);
  const restMinutes = minutes % 60;
  if (hours < 24) return restMinutes === 0 ? `${hours}h` : `${hours}h ${restMinutes}m`;
  const days = Math.floor(hours / 24);
  const restHours = hours % 24;
  return restHours === 0 ? `${days}d` : `${days}d ${restHours}h`;
}

/**
 * A cost estimate — always two decimals, never a currency symbol (the label
 * carries `est.`, and the locale is the catalogue's).
 *
 * @param {unknown} value
 * @returns {string|null}
 */
export function formatCost(value) {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) return null;
  return `$${value.toFixed(2)}`;
}

/**
 * The `since` stamp — `MM-DD HH:mm` in the reader's own zone, the prototype's
 * shape. An unparseable value is `null`, never `NaN`.
 *
 * @param {unknown} iso
 * @returns {string|null}
 */
export function formatSince(iso) {
  if (typeof iso !== "string" || iso === "") return null;
  const at = Date.parse(iso);
  if (!Number.isFinite(at)) return null;
  const date = new Date(at);
  const pad = (n) => String(n).padStart(2, "0");
  return `${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

/** The first present member of `candidates`, or null. */
function firstOf(...candidates) {
  for (const value of candidates) {
    if (typeof value === "string" && value !== "") return value;
  }
  return null;
}

/** A reported token counter: a non-negative integer, else null. */
function countOf(value) {
  return Number.isInteger(value) && value >= 0 ? value : null;
}

/** A reported amount (the cost estimate may be fractional), else null. */
function amountOf(value) {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : null;
}

/**
 * The tokens row: the four counters split and the cost estimate (TP-0418).
 *
 * The visible segments are the prototype's `in` / `out` / `cached` plus `est.`;
 * `cache_write` and the raw values, with the row's `token_source`, live on
 * `title`. A counter the runtime never reported is `null` (the drawer renders
 * `—`), never `0`; a reported `0` is a value. The row is a **snapshot of one
 * runtime's own counters** — no scalar total is computed, so a Codex cumulative
 * total and a Pi sum are never presented as one comparable number (plan §3.3).
 *
 * @param {object} telemetry the wire telemetry object
 * @returns {{segments: Array<{key: string, value: string|null}>, title: string}|null}
 */
export function telemetryTokensView(telemetry) {
  const tokens = telemetry?.tokens ?? {};
  const input = countOf(tokens.input);
  const output = countOf(tokens.output);
  const cacheRead = countOf(tokens.cache_read);
  const cacheWrite = countOf(tokens.cache_write);
  const cost = amountOf(telemetry?.cost_usd);
  const segments = [
    { key: "tokensIn", value: formatCompactNumber(input) },
    { key: "tokensOut", value: formatCompactNumber(output) },
    { key: "tokensCached", value: formatCompactNumber(cacheRead) },
    { key: "costEstimate", value: formatCost(cost) },
  ];
  if (segments.every((segment) => segment.value === null)) return null;
  const source =
    typeof telemetry?.token_source === "string" && telemetry.token_source !== ""
      ? telemetry.token_source
      : null;
  const part = (name, value) => (value === null ? `${name} not reported` : `${name} ${value}`);
  return {
    segments,
    title: [
      part("input", input),
      part("output", output),
      part("cache read", cacheRead),
      part("cache write", cacheWrite),
      source ?? "token source not reported",
    ].join(" · "),
  };
}

/**
 * The model row: the primary plus `+N`, and the whole set on `title`.
 *
 * @param {object} telemetry the wire telemetry object
 * @returns {{primary: string|null, more: number, title: string}|null}
 */
export function telemetryModelView(telemetry) {
  const models = Array.isArray(telemetry?.models) ? telemetry.models.filter((m) => typeof m === "string" && m !== "") : [];
  const primary = models[0] ?? firstOf(telemetry?.model);
  if (primary === null) return null;
  const set = models.length > 0 ? models : [primary];
  return {
    primary,
    more: Math.max(0, set.length - 1),
    title: set.join(" · "),
  };
}

/** Is this evidence entry a load the strip may show? */
function isShown(skill) {
  return skill !== null && typeof skill === "object" && typeof skill.name === "string" && skill.name !== "";
}

/** The strongest source a chip's visible word names, or null. */
function primarySource(sources) {
  const list = Array.isArray(sources) ? sources : [];
  for (const [source, key] of SOURCE_PRECEDENCE) {
    if (list.includes(source)) return { source, key };
  }
  return null;
}

/**
 * The title's evidence line for one skill: sources, counts, `via`, the last
 * observation and whether the path resolved through the catalog (plan §8.1).
 *
 * @param {string} name
 * @param {object} entry
 */
function skillTitle(name, entry) {
  const parts = [name];
  if (entry.invocations > 0) parts.push(`invoked ${entry.invocations}`);
  if (entry.reads > 0) parts.push(`read ${entry.reads}`);
  if (entry.partial_reads > 0) parts.push(`partial reads ${entry.partial_reads}`);
  const via = Array.isArray(entry.via) && entry.via.length > 0 ? entry.via.join(", ") : null;
  if (via !== null) parts.push(via);
  if (typeof entry.last_at === "string" && entry.last_at !== "") parts.push(entry.last_at);
  if (entry.catalog === false) parts.push("outside catalog");
  else parts.push("catalog");
  return parts.join(" · ");
}

/**
 * The skills row: the role skill first (with its load source), then every other
 * skill in the evidence trail. A skill named both ways is **one** chip carrying
 * all its sources; a failed call is dropped; a partial read keeps `read` with
 * the partial marker only in the title.
 *
 * @param {object} telemetry the wire telemetry object
 * @returns {{chips: Array<object>, more: number, title: string}|null}
 */
export function telemetrySkillView(telemetry) {
  const roleName = firstOf(telemetry?.role_skill);
  const evidence = Array.isArray(telemetry?.skills) ? telemetry.skills.filter(isShown) : [];
  /** @type {Map<string, object>} */
  const byName = new Map();
  for (const entry of evidence) {
    // A failed call is not a load; the adapter should not have sent it, but the
    // strip never shows one as loaded either way.
    if (entry.failed === true) continue;
    const sources = Array.isArray(entry.sources) ? [...entry.sources] : [];
    byName.set(entry.name, {
      name: entry.name,
      sources,
      invocations: Number.isInteger(entry.invocations) ? entry.invocations : 0,
      reads: Number.isInteger(entry.reads) ? entry.reads : 0,
      partial_reads: Number.isInteger(entry.partial_reads) ? entry.partial_reads : 0,
      last_at: typeof entry.last_at === "string" ? entry.last_at : null,
      via: Array.isArray(entry.via) ? entry.via : [],
      catalog: entry.catalog !== false,
    });
  }
  if (roleName !== null) {
    const role = byName.get(roleName) ?? {
      name: roleName,
      sources: [],
      invocations: 0,
      reads: 0,
      partial_reads: 0,
      last_at: null,
      via: [],
      catalog: true,
    };
    const source = firstOf(telemetry?.role_skill_source);
    if (source !== null && !role.sources.includes(source)) role.sources.unshift(source);
    role.role = true;
    byName.delete(roleName);
    // The role skill leads; the rest keep the runtime's order.
    return finishSkillView([role, ...byName.values()]);
  }
  return byName.size === 0 ? null : finishSkillView([...byName.values()]);
}

/** @param {object[]} entries */
function finishSkillView(entries) {
  const chips = entries.map((entry) => {
    const source = primarySource(entry.sources);
    const sourceKey = source?.key ?? "skillsRead";
    const partial = entry.partial_reads > 0 && entry.invocations === 0;
    const count = entry.invocations > 0 ? entry.invocations : entry.reads;
    return {
      name: entry.name,
      sourceKey: partial ? "skillsPartial" : sourceKey,
      sources: entry.sources.join(" "),
      count: count > 0 && entry.invocations > 0 ? count : null,
      title: skillTitle(entry.name, entry),
      partial: entry.partial_reads > 0,
    };
  });
  const shown = chips.slice(0, SKILL_CHIP_LIMIT);
  return {
    chips: shown,
    more: chips.length - shown.length,
    // The caveat is a catalogue string, not a literal: the list is observed
    // from runtime events and is not exhaustive (plan §3.5, §8.1).
    titleKey: "drawer.session.skillsNotExhaustive",
  };
}

/**
 * The duration row's segments, state-dependent (plan §8.1):
 *
 *   * running            — `active` · `since`;
 *   * closed / failed    — `active` · `last turn` · `last active`;
 *
 * Each segment's value is `null` when the runtime never reported it.
 *
 * @param {object} telemetry
 * @param {{status?: string, ts?: string, now?: number}} row
 * @returns {{segments: Array<{key: string, value: string|null}>, title: string}|null}
 */
export function telemetryDurationView(telemetry, row = {}) {
  const duration = telemetry?.duration ?? {};
  const active = formatDuration(duration.active_ms);
  const lastTurn = formatDuration(duration.last_turn_ms);
  const since = formatSince(duration.started_at);
  const lastActive = row.ts ? relativeTime(row.ts, row.now) : null;
  if (active === null && lastTurn === null && since === null) return null;
  const segments = [{ key: "durationActive", value: active }];
  if (row.status === "running") {
    segments.push({ key: "durationSince", value: since });
  } else {
    segments.push({ key: "durationLastTurn", value: lastTurn });
    segments.push({ key: "durationLastActive", value: lastActive === null ? null : { time: lastActive } });
  }
  const turns = Number.isInteger(duration.turns) ? duration.turns : null;
  const title = [
    active === null ? "active not reported" : `active ${active}`,
    lastTurn === null ? "last turn not reported" : `last turn ${lastTurn}`,
    turns === null ? "turns not reported" : `${turns} turn${turns === 1 ? "" : "s"}`,
  ].join(" · ");
  return { segments, title };
}

/**
 * Everything one session row's strip needs, or `null` when the row carries no
 * telemetry — the drawer then draws nothing at all (no empty skeleton).
 *
 * The strip is the prototype's four rows; a row whose view is `null` still has
 * its seat (the drawer renders `—`), so the definition list is stable.
 *
 * @param {object} session a wire session row
 * @param {{now?: number}} [options]
 * @returns {{model: object|null, tokens: object|null, skills: object|null, duration: object|null}|null}
 */
export function sessionTelemetryView(session, options = {}) {
  const telemetry = session?.telemetry;
  if (telemetry === null || typeof telemetry !== "object") return null;
  const model = telemetryModelView(telemetry);
  const tokens = telemetryTokensView(telemetry);
  const skills = telemetrySkillView(telemetry);
  const duration = telemetryDurationView(telemetry, {
    status: session.status,
    ts: session.ts,
    now: options.now,
  });
  if (model === null && tokens === null && skills === null && duration === null) return null;
  return { model, tokens, skills, duration };
}
