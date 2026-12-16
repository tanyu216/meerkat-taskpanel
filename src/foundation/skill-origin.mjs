/**
 * The skill origin ledger — where a foreign skill came from and what its
 * content hashed at record time (TP-0589 · BM-15).
 *
 * A foreign skill is a point-in-time snapshot of some upstream tree. Three
 * questions about it have no answer without a record: did upstream move (the
 * copy silently rots), did a hand edit fork it (no way to tell intent from
 * accident), and is the source still alive. This module owns the vocabulary
 * and the decisions; `skill-origin-file.mjs` owns the file; the `taskctl
 * skill` verbs own the I/O and the resolver.
 *
 * The ledger is **machine-local state at the config root** — `skills.json`,
 * beside `roles.json` — and deliberately *outside* every skills tree: the
 * repository's `skills/` is the only authored tree and carries no manifest
 * (`test/scaffold.test.mjs`). `taskctl` is its single writer, the same rule
 * the role catalog follows; the board never learns skills.
 *
 * The one hash definition is `roles.mjs`'s `skillFingerprint` (sha256 over the
 * dir's sorted `rel\0content\0`): the same number the session pool uses to
 * detect a role-skill change, so the delivery receipt and the refresh guard
 * speak one language. This module is pure — callers compute hashes and hand
 * them in.
 *
 * Trust posture: origin+hash is the minimal increment. No signing, no review,
 * no central registry, no auto refresh — an unresolvable origin is a state
 * (`source_dead`), never a guess.
 *
 * Node builtins only; no I/O.
 */

import { isAbsoluteForPlatform } from "./fs-atomic.mjs";

/** The schema marker every ledger carries. A different one is "not ours". */
export const SKILL_ORIGIN_SCHEMA = "meerkat-skill-origin/1";

/** The one file name under the config root, beside `roles.json`. */
export const SKILL_ORIGIN_FILENAME = "skills.json";

/** The origin types a record may name. A type outside the set is refused. */
export const SKILL_ORIGIN_TYPES = Object.freeze(["git"]);

/** A bounded read: this document is a record, never a payload store. */
export const SKILL_ORIGIN_MAX_BYTES = 256 * 1024;

/** A record per foreign skill, keyed by name — not a catalog of every skill. */
export const SKILL_ORIGIN_LIMITS = Object.freeze({ maxSkills: 500, url: 2048, path: 512, ref: 256 });

/**
 * The verify states, closed. The first three are BM-15's acceptance tri-state
 * (来源失效 / 本地有意分叉 / 上游有更新); `current` and `missing` are the honest
 * defaults around them.
 */
export const SKILL_VERIFY_STATES = Object.freeze([
  "source_dead",
  "local_fork",
  "upstream_update",
  "current",
  "missing",
]);

/** A skill name is one path segment: it names a directory, never a path. */
const SKILL_NAME_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;

/** sha256 hex, the shape `skillFingerprint` emits. */
const HASH_PATTERN = /^[0-9a-f]{64}$/;

/** An ISO timestamp a caller recorded. */
function isoOrNull(value) {
  if (value === undefined || value === null) return null;
  if (typeof value !== "string" || value.trim() === "" || Number.isNaN(Date.parse(value))) {
    return undefined;
  }
  return value;
}

/** @param {unknown} value */
const isObject = (value) => value !== null && typeof value === "object" && !Array.isArray(value);

/** @param {unknown} value */
const nonEmpty = (value) => typeof value === "string" && value.trim() !== "";

/**
 * The `origin{type,url,path?,ref?}` of one record, normalized; `undefined` when
 * the record is unusable (`errors` says why).
 *
 * @param {unknown} raw
 * @param {string} field the error prefix
 * @param {string[]} errors
 */
function originOf(raw, field, errors) {
  if (!isObject(raw)) {
    errors.push(`${field} must be an object`);
    return undefined;
  }
  const type = raw.type;
  if (typeof type !== "string" || !SKILL_ORIGIN_TYPES.includes(type)) {
    errors.push(`${field}.type must be one of ${SKILL_ORIGIN_TYPES.join(", ")}`);
    return undefined;
  }
  const url = typeof raw.url === "string" ? raw.url.trim() : "";
  if (url === "" || url.length > SKILL_ORIGIN_LIMITS.url) {
    errors.push(`${field}.url must be a non-empty url of at most ${SKILL_ORIGIN_LIMITS.url} characters`);
    return undefined;
  }
  // A subpath stays inside the resolved tree: relative, no `..` segment, no
  // drive-letter or root escape — a hand-edited record must not read elsewhere.
  let path = null;
  if (raw.path !== undefined && raw.path !== null) {
    if (typeof raw.path !== "string" || raw.path === "" || raw.path.length > SKILL_ORIGIN_LIMITS.path) {
      errors.push(`${field}.path must be a non-empty relative path`);
      return undefined;
    }
    const segments = raw.path.split("/");
    if (
      raw.path.startsWith("/") ||
      raw.path.includes("\\") ||
      /^[A-Za-z]:/.test(raw.path) ||
      isAbsoluteForPlatform(raw.path, "win32") ||
      segments.some((segment) => segment === "" || segment === "..")
    ) {
      errors.push(`${field}.path must be relative and stay inside the source`);
      return undefined;
    }
    path = raw.path;
  }
  let ref = null;
  if (raw.ref !== undefined && raw.ref !== null) {
    if (typeof raw.ref !== "string" || raw.ref.trim() === "" || raw.ref.length > SKILL_ORIGIN_LIMITS.ref) {
      errors.push(`${field}.ref must be a non-empty ref of at most ${SKILL_ORIGIN_LIMITS.ref} characters`);
      return undefined;
    }
    ref = raw.ref.trim();
  }
  return { type, url, path, ref };
}

/**
 * One skill record, normalized. Returns `undefined` after recording why.
 *
 * @param {unknown} raw
 * @param {number} index
 * @param {string[]} errors
 */
function normalizeEntry(raw, index, errors, options = {}) {
  if (!isObject(raw)) {
    errors.push(`skills[${index}] is not an object`);
    return undefined;
  }
  const name = typeof raw.name === "string" ? raw.name.trim() : "";
  if (!SKILL_NAME_PATTERN.test(name)) {
    errors.push(`skills[${index}].name ${JSON.stringify(raw.name)} is not a valid skill name`);
    return undefined;
  }
  const dir = typeof raw.dir === "string" ? raw.dir.trim() : "";
  // The ledger is machine-local state: an absolute path is what points at the
  // one installed copy, and a relative one would silently re-anchor to
  // whatever directory the next reader runs from.
  const platform = options.platform ?? process.platform;
  if (dir === "" || !isAbsoluteForPlatform(dir, platform)) {
    errors.push(`skills[${index}].dir must be an absolute path`);
    return undefined;
  }
  const origin = originOf(raw.origin, `skills[${index}].origin`, errors);
  if (origin === undefined) return undefined;
  const hash = typeof raw.hash === "string" ? raw.hash.trim() : "";
  if (!HASH_PATTERN.test(hash)) {
    errors.push(`skills[${index}].hash must be a sha256 hex digest`);
    return undefined;
  }
  const recordedAt = isoOrNull(raw.recorded_at);
  if (recordedAt === undefined) {
    errors.push(`skills[${index}].recorded_at must be an ISO timestamp or null`);
    return undefined;
  }
  const refreshedAt = isoOrNull(raw.refreshed_at);
  if (refreshedAt === undefined) {
    errors.push(`skills[${index}].refreshed_at must be an ISO timestamp or null`);
    return undefined;
  }
  const recordedBy = typeof raw.recorded_by === "string" ? raw.recorded_by.trim().slice(0, 128) : "";
  return { name, dir, origin, hash, recorded_at: recordedAt, recorded_by: recordedBy, refreshed_at: refreshedAt };
}

/**
 * Validate and normalize a ledger document — the one reader of the shape.
 * Unknown keys are dropped (the projection is the contract); a structural or
 * entry error rejects the whole document, which every reader treats as absent
 * and the next write heals — a hand-broken ledger must never be half-applied.
 *
 * @param {unknown} raw
 * @returns {{ok: true, ledger: object} | {ok: false, code: string, message: string}}
 */
export function normalizeSkillOriginLedger(raw, options = {}) {
  if (!isObject(raw)) {
    return { ok: false, code: "schema", message: "the skill origin ledger is not a JSON object" };
  }
  if (raw.schema !== SKILL_ORIGIN_SCHEMA) {
    return {
      ok: false,
      code: "schema",
      message: `the skill origin ledger does not carry the "${SKILL_ORIGIN_SCHEMA}" marker`,
    };
  }
  if (raw.skills !== undefined && !Array.isArray(raw.skills)) {
    return { ok: false, code: "schema", message: "skills must be an array" };
  }
  const entries = raw.skills ?? [];
  if (entries.length > SKILL_ORIGIN_LIMITS.maxSkills) {
    return {
      ok: false,
      code: "too_many",
      message: `the skill origin ledger carries more than ${SKILL_ORIGIN_LIMITS.maxSkills} skills`,
    };
  }
  const updatedAt = isoOrNull(raw.updated_at);
  if (updatedAt === undefined) {
    return { ok: false, code: "schema", message: "updated_at must be an ISO timestamp or null" };
  }
  const errors = [];
  const byName = new Map();
  for (const [index, rawEntry] of entries.entries()) {
    const skill = normalizeEntry(rawEntry, index, errors, options);
    if (skill === undefined) continue;
    if (byName.has(skill.name)) {
      errors.push(`duplicate skill name ${skill.name}`);
      break;
    }
    byName.set(skill.name, skill);
  }
  if (errors.length > 0) {
    return { ok: false, code: "schema", message: errors.join("; ") };
  }
  return {
    ok: true,
    ledger: {
      schema: SKILL_ORIGIN_SCHEMA,
      updated_at: updatedAt,
      updated_by: typeof raw.updated_by === "string" ? raw.updated_by.trim().slice(0, 128) : "",
      skills: [...byName.values()].sort((a, b) => a.name.localeCompare(b.name)),
    },
  };
}

/** The payload `taskctl skill record|forget` accepts. */
export const SKILL_ORIGIN_WRITE_SCHEMA = "meerkat-skill-origin-write/1";

/**
 * Validate a write payload strictly — this is a caller's write, so a bad record
 * is an error, not a silent drop.
 *
 * @param {unknown} raw
 * @returns {{ok: true, payload: {records: object[], forget: string[], updated_by: string}}
 *   | {ok: false, message: string}}
 */
export function normalizeSkillOriginWrite(raw, options = {}) {
  if (!isObject(raw)) return { ok: false, message: "the skill origin write payload is not a JSON object" };
  if (raw.schema !== SKILL_ORIGIN_WRITE_SCHEMA) {
    return { ok: false, message: `the payload does not carry the "${SKILL_ORIGIN_WRITE_SCHEMA}" marker` };
  }
  if (raw.records !== undefined && !Array.isArray(raw.records)) {
    return { ok: false, message: "records must be an array" };
  }
  if (raw.forget !== undefined && !Array.isArray(raw.forget)) {
    return { ok: false, message: "forget must be an array of skill names" };
  }
  const errors = [];
  const records = [];
  for (const [index, rawRecord] of (raw.records ?? []).entries()) {
    const record = normalizeEntry(rawRecord, index, errors, options);
    if (record !== undefined) records.push(record);
  }
  const forget = [];
  for (const [index, rawName] of (raw.forget ?? []).entries()) {
    const name = typeof rawName === "string" ? rawName.trim() : "";
    if (!SKILL_NAME_PATTERN.test(name)) {
      errors.push(`forget[${index}] is not a valid skill name`);
      continue;
    }
    forget.push(name);
  }
  if (records.length > SKILL_ORIGIN_LIMITS.maxSkills || forget.length > SKILL_ORIGIN_LIMITS.maxSkills) {
    return { ok: false, message: `the payload carries more than ${SKILL_ORIGIN_LIMITS.maxSkills} skills` };
  }
  if (errors.length > 0) return { ok: false, message: errors.join("; ") };
  return {
    ok: true,
    payload: {
      records: records.sort((a, b) => a.name.localeCompare(b.name)),
      forget: [...new Set(forget)].sort(),
      updated_by: typeof raw.updated_by === "string" ? raw.updated_by.trim().slice(0, 128) : "",
    },
  };
}

/**
 * Fold records and forgets into a ledger. A record replaces the entry of the
 * same name — the name is the identity — and stamps `recorded_at`/`updated_at`.
 * A re-record that changes the hash is an **adoption** (the fork's content
 * becomes the baseline), so `refreshed_at` resets; the same hash keeps it.
 *
 * @param {{ledger?: object|null, records?: object[], forget?: string[],
 *   now?: Date, updatedBy?: string}} input
 * @returns {{ledger: object, unknown: string[]}}
 */
export function applySkillOriginWrite({ ledger = null, records = [], forget = [], now = new Date(), updatedBy = "" } = {}) {
  const byName = new Map((ledger?.skills ?? []).map((skill) => [skill.name, skill]));
  const unknown = [];
  for (const name of forget) {
    if (byName.delete(name)) continue;
    unknown.push(name);
  }
  for (const record of records) {
    const prior = byName.get(record.name);
    const keptRefresh = prior !== undefined && prior.hash === record.hash ? prior.refreshed_at : null;
    byName.set(record.name, {
      ...record,
      recorded_at: now.toISOString(),
      recorded_by: updatedBy,
      refreshed_at: keptRefresh,
    });
  }
  return {
    ledger: {
      schema: SKILL_ORIGIN_SCHEMA,
      updated_at: now.toISOString(),
      updated_by: updatedBy,
      skills: [...byName.values()].sort((a, b) => a.name.localeCompare(b.name)),
    },
    unknown,
  };
}

/**
 * Fold one refresh into the ledger: the delivered hash and the stamp only —
 * the name, dir and origin are the identity a refresh must never change.
 * `null` when the name is not recorded (the caller has already refused that).
 *
 * @param {{ledger: object|null, name: string, hash: string, now?: Date}} input
 * @returns {object|null}
 */
export function applySkillRefresh({ ledger, name, hash, now = new Date() } = {}) {
  const prior = (ledger?.skills ?? []).find((skill) => skill.name === name);
  if (prior === undefined) return null;
  const skills = (ledger?.skills ?? []).map((skill) =>
    skill.name === name
      ? { ...skill, hash, refreshed_at: now.toISOString() }
      : skill,
  );
  return {
    schema: SKILL_ORIGIN_SCHEMA,
    updated_at: now.toISOString(),
    updated_by: ledger?.updated_by ?? "",
    skills,
  };
}

/** Has this skill dir still got its document? Callers stat; this decides. */
export function hasSkillDocument(entry, { isFile } = {}) {
  if (typeof isFile !== "function") return true;
  try {
    return isFile(`${entry.dir}/SKILL.md`) === true;
  } catch {
    return false;
  }
}

/**
 * The verify state machine for one recorded skill — BM-15's answerable
 * tri-state plus the honest defaults.
 *
 * Precedence: a vanished skill dir answers `missing` and asks the network
 * nothing; a dead origin answers `source_dead`; a local hash that differs from
 * the recorded one answers `local_fork` (a hand edit — protected, whatever
 * upstream did; the row still carries the upstream hash so a human sees both
 * facts); a clean local copy under a moved upstream answers `upstream_update`;
 * everything equal answers `current`. An unreadable dir hashes to `null`,
 * which reads as `local_fork` — honest, since the recorded content can no
 * longer be confirmed.
 *
 * @param {object} entry a ledger entry
 * @param {{skillDir?: string, hasSkillDocument?: boolean, localHash: string|null,
 *   resolveOrigin: (origin: object) => {ok: true, hash: string} | {ok: false, reason: string}}} input
 * @returns {{name: string, state: string, recorded: string, local: string|null, upstream: string|null}}
 */
export function verifySkillEntry(entry, input) {
  const row = { name: entry.name, state: "current", recorded: entry.hash, local: null, upstream: null };
  if (input.hasSkillDocument === false) {
    row.state = "missing";
    return row;
  }
  row.local = input.localHash ?? null;
  const resolved = input.resolveOrigin(entry.origin);
  if (resolved.ok !== true) {
    row.state = "source_dead";
    return row;
  }
  row.upstream = resolved.hash;
  if (row.local !== entry.hash) row.state = "local_fork";
  else if (resolved.hash !== entry.hash) row.state = "upstream_update";
  return row;
}

/**
 * The refresh guard — the **pre-network** half of `skill refresh`.
 *
 * Multica's rule, adopted: a refresh is refused before any request when the
 * record does not still describe its source, a hand-edited record included.
 * The four refusals are local facts (the closed type set, the url, the dir,
 * the hash); only a `{ok: true}` answer may reach the resolver.
 *
 * @param {object} entry a ledger entry
 * @param {{localHash: string|null, hasSkillDocument: boolean}} input
 * @returns {{ok: true} | {ok: false, reason: "unknown_type"|"missing_url"|"missing_dir"|"local_drift"}}
 */
export function planSkillRefresh(entry, input) {
  if (typeof entry.origin?.type !== "string" || !SKILL_ORIGIN_TYPES.includes(entry.origin.type)) {
    return { ok: false, reason: "unknown_type" };
  }
  if (!nonEmpty(entry.origin?.url)) return { ok: false, reason: "missing_url" };
  if (input.hasSkillDocument !== true) return { ok: false, reason: "missing_dir" };
  if (input.localHash !== entry.hash) return { ok: false, reason: "local_drift" };
  return { ok: true };
}
