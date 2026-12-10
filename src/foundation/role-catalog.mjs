/**
 * The local role catalog — the discovered roles, projected for humans and the
 * `meerkat-cli` skill. A **local projection**, never board state.
 *
 * The supervisor is the discovery authority: it scans each installed kind's
 * `skills/* /role.json`, routes by that result, and publishes the set it will
 * actually use. `taskctl role sync` writes the file and `taskctl role list` reads
 * it; both are mailboxes between the supervisor and the caller, not a second
 * source of truth. `taskd` never learns roles, and no migration, route or event
 * carries this document.
 *
 * The shape is deliberately narrower than a role skill: only the fields a caller
 * can act on (`agent`, `id`, lanes, shapes, `summary`). The role contract's prose
 * (`responsibilities`, `boundaries`, `system_prompt`) stays in each
 * `skills/<id>/role.json` — the catalog is a routing projection and never carries
 * it. Host paths (`skillDir`, the workflow/self-check files) stay on the machine
 * that discovered them.
 *
 * Validation reuses `roles.mjs`'s limits so the reader of `role.json` and the
 * reader of `roles.json` cannot drift. A malformed or newer-schema file is
 * reported and treated as **absent**, never half-applied: a stale assignee range
 * that silently drops a role is worse than falling back to the open range.
 */

import { DICTIONARY_KIND, ROLE_LANE } from "./board-vocabulary.mjs";
import { HUMAN_KIND } from "./constants.mjs";
import { DomainError, ERROR_CODE } from "./errors.mjs";
import {
  ROLE_ID_PATTERN,
  ROLE_LANES,
  ROLES_LIMITS,
  ROLE_KINDS,
} from "./roles.mjs";

/** The schema marker every catalog carries. A different one is "not ours". */
export const ROLE_CATALOG_SCHEMA = "meerkat-role-catalog/1";

/** The payload `taskctl role record --file -` accepts. */
export const ROLE_RECORD_SCHEMA = "meerkat-role-record/1";

/** The one file name under the config root. */
export const ROLE_CATALOG_FILENAME = "roles.json";

/** A bounded read: this document is a projection, never a payload store. */
export const ROLE_CATALOG_MAX_BYTES = 64 * 1024;

/** The text fields and their caps. `summary` is prose; the rest are short lines. */
const TEXT_LIMITS = Object.freeze({ agent: 128, nativeAgent: 128, title: 256, summary: 2048 });

/** @param {unknown} value */
const isObject = (value) => value !== null && typeof value === "object" && !Array.isArray(value);

/** @param {unknown} value */
const nonEmptyString = (value) => typeof value === "string" && value.trim() !== "";

/**
 * A string list with the loader's cap: enough for a role's declared shape, never
 * an unbounded payload.
 *
 * @param {unknown} value
 * @param {number} cap
 * @param {string} field
 * @param {string[]} errors
 * @returns {string[]|null}
 */
function catalogStringList(value, cap, field, errors) {
  if (value === undefined) return [];
  if (!Array.isArray(value)) {
    errors.push(`${field} must be an array of strings`);
    return null;
  }
  const kept = [];
  for (const entry of value) {
    if (!nonEmptyString(entry)) {
      errors.push(`${field} entries must be non-empty strings`);
      return null;
    }
    kept.push(entry.trim());
  }
  if (kept.length > cap) {
    errors.push(`${field} carries more than ${cap} entries`);
    return null;
  }
  return kept;
}

/** @param {unknown} value @param {string} field @param {string[]} errors */
function catalogText(value, field, errors, { required = false, cap } = {}) {
  if (value === undefined || value === null) {
    if (required) errors.push(`${field} is required`);
    return "";
  }
  if (typeof value !== "string") {
    errors.push(`${field} must be a string`);
    return null;
  }
  const text = value.trim();
  if (required && text === "") {
    errors.push(`${field} is required`);
    return null;
  }
  if (cap !== undefined && text.length > cap) {
    errors.push(`${field} is longer than ${cap} characters`);
    return null;
  }
  return text;
}

/**
 * One role, projected and validated. Returns `null` after recording why.
 *
 * @param {unknown} raw
 * @param {number} index
 * @param {string[]} errors
 * @returns {object|null}
 */
function normalizeCatalogRole(raw, index, errors) {
  if (!isObject(raw)) {
    errors.push(`roles[${index}] is not an object`);
    return null;
  }
  const id = typeof raw.id === "string" ? raw.id.trim() : "";
  if (!ROLE_ID_PATTERN.test(id)) {
    errors.push(`roles[${index}].id ${JSON.stringify(raw.id)} is not a valid role id`);
    return null;
  }
  const before = errors.length;
  const agent = catalogText(raw.agent, `roles[${index}].agent`, errors, {
    required: true,
    cap: TEXT_LIMITS.agent,
  });
  const nativeAgent = raw.native_agent === undefined
    ? null
    : catalogText(raw.native_agent, `roles[${index}].native_agent`, errors, { cap: TEXT_LIMITS.nativeAgent });
  const title = catalogText(raw.title, `roles[${index}].title`, errors, { cap: TEXT_LIMITS.title });
  const summary = catalogText(raw.summary, `roles[${index}].summary`, errors, { cap: TEXT_LIMITS.summary });

  let lanes = [];
  if (raw.lanes !== undefined) {
    if (!Array.isArray(raw.lanes) || raw.lanes.some((lane) => !ROLE_LANES.includes(lane))) {
      errors.push(`roles[${index}].lanes must be a subset of ${ROLE_LANES.join("|")}`);
    } else {
      lanes = [...new Set(raw.lanes)];
    }
  }

  let installedOn = [];
  if (raw.installed_on !== undefined) {
    if (!Array.isArray(raw.installed_on) || raw.installed_on.some((kind) => !ROLE_KINDS.includes(kind))) {
      errors.push(`roles[${index}].installed_on must be a subset of ${ROLE_KINDS.join("|")}`);
    } else {
      installedOn = [...new Set(raw.installed_on)];
    }
  }

  // The record is metadata, not routing: a malformed `recorded_on` is filtered
  // down to known kinds instead of rejecting the role. `installed_on` stays the
  // strict, routing-facing field.
  let recordedOn = [];
  if (Array.isArray(raw.recorded_on)) {
    recordedOn = [
      ...new Set(raw.recorded_on.filter((kind) => typeof kind === "string" && ROLE_KINDS.includes(kind))),
    ];
  }

  const shapes = catalogStringList(raw.shapes, ROLES_LIMITS.shapes, `roles[${index}].shapes`, errors);

  let defaultReviewer = false;
  if (raw.default_reviewer !== undefined) {
    if (typeof raw.default_reviewer !== "boolean") {
      errors.push(`roles[${index}].default_reviewer must be a boolean`);
    } else {
      defaultReviewer = raw.default_reviewer;
    }
  }

  if (errors.length > before) return null;

  return {
    id,
    agent,
    ...(nativeAgent === null ? {} : { native_agent: nativeAgent }),
    title,
    summary,
    lanes,
    shapes: shapes ?? [],
    installed_on: installedOn,
    recorded_on: recordedOn,
    default_reviewer: defaultReviewer,
  };
}

/**
 * The catalog's record metadata. Non-fatal by design: a malformed record is
 * narrowed (`null` or filtered entries), never a reason to discard the roles.
 * An orphan with no recorded kind carries no intent, so it is dropped.
 *
 * @param {unknown} raw
 * @returns {{updated_at: string|null, updated_by: string, orphans: object[]}|null}
 */
function normalizeRoleRecord(raw) {
  if (!isObject(raw)) return null;
  const updatedAt = typeof raw.updated_at === "string" && raw.updated_at.trim() !== ""
    ? raw.updated_at.trim()
    : null;
  const updatedBy = typeof raw.updated_by === "string"
    ? raw.updated_by.trim().slice(0, TEXT_LIMITS.agent)
    : "";
  const byId = new Map();
  if (Array.isArray(raw.orphans)) {
    for (const entry of raw.orphans) {
      if (!isObject(entry)) continue;
      const id = typeof entry.id === "string" ? entry.id.trim() : "";
      if (!ROLE_ID_PATTERN.test(id)) continue;
      const agent = typeof entry.agent === "string" && entry.agent.trim() !== ""
        ? entry.agent.trim().slice(0, TEXT_LIMITS.agent)
        : id;
      const recordedOn = Array.isArray(entry.recorded_on)
        ? [...new Set(entry.recorded_on.filter((kind) => typeof kind === "string" && ROLE_KINDS.includes(kind)))]
        : [];
      if (recordedOn.length === 0) continue;
      byId.set(id, { id, agent, recorded_on: recordedOn });
    }
  }
  return {
    updated_at: updatedAt,
    updated_by: updatedBy,
    orphans: [...byId.values()].sort((a, b) => a.id.localeCompare(b.id)).slice(0, ROLES_LIMITS.roles),
  };
}

/**
 * Validate and normalize a catalog document — the one reader of the shape.
 *
 * Unknown top-level keys are dropped (the projection is the contract); an
 * unknown role field is dropped too, so an older reader accepts a newer writer's
 * additive field. A structural error rejects the whole document.
 *
 * @param {unknown} raw
 * @returns {{ok: true, catalog: object} | {ok: false, message: string, code: string}}
 */
export function normalizeRoleCatalog(raw) {
  if (!isObject(raw)) {
    return { ok: false, code: "schema", message: "the role catalog is not a JSON object" };
  }
  if (raw.schema !== ROLE_CATALOG_SCHEMA) {
    return {
      ok: false,
      code: "schema",
      message: `the role catalog does not carry the "${ROLE_CATALOG_SCHEMA}" marker`,
    };
  }
  const source = raw.source === undefined || raw.source === null
    ? null
    : typeof raw.source === "string"
      ? raw.source.trim()
      : null;
  if (source !== null && source !== "skills" && source !== "explicit") {
    return { ok: false, code: "schema", message: `unknown catalog source ${JSON.stringify(raw.source)}` };
  }
  const primaryKind = ROLE_KINDS.includes(raw.primary_kind) ? raw.primary_kind : null;
  const updatedAt = typeof raw.updated_at === "string" && raw.updated_at.trim() !== ""
    ? raw.updated_at.trim()
    : null;
  const record = normalizeRoleRecord(raw.record);

  if (raw.roles !== undefined && !Array.isArray(raw.roles)) {
    return { ok: false, code: "schema", message: "roles must be an array" };
  }
  const entries = raw.roles ?? [];
  if (entries.length > ROLES_LIMITS.roles) {
    return {
      ok: false,
      code: "too_many",
      message: `the role catalog carries more than ${ROLES_LIMITS.roles} roles`,
    };
  }

  const errors = [];
  const roles = [];
  for (let index = 0; index < entries.length; index += 1) {
    const role = normalizeCatalogRole(entries[index], index, errors);
    if (role !== null) roles.push(role);
  }
  const byId = new Map();
  const byAgent = new Map();
  for (const role of roles) {
    const idKey = role.id.toLowerCase();
    const agentKey = role.agent.toLowerCase();
    if (byId.has(idKey)) {
      errors.push(`duplicate role id ${role.id}`);
      break;
    }
    if (byAgent.has(agentKey)) {
      errors.push(`duplicate role agent ${role.agent}`);
      break;
    }
    byId.set(idKey, role);
    byAgent.set(agentKey, role);
  }
  if (errors.length > 0) {
    return { ok: false, code: "schema", message: errors.join("; ") };
  }

  roles.sort((a, b) => a.id.localeCompare(b.id));
  return {
    ok: true,
    catalog: {
      schema: ROLE_CATALOG_SCHEMA,
      source,
      primary_kind: primaryKind,
      updated_at: updatedAt,
      record,
      roles,
    },
  };
}

/**
 * Project one discovered role into the catalog's narrower shape. Host paths and
 * per-kind file variants are deliberately dropped.
 *
 * @param {object} role
 * @returns {object}
 */
export function projectRole(role) {
  return {
    id: role.id,
    agent: role.agent,
    native_agent: role.nativeAgent,
    title: role.title,
    summary: role.summary,
    lanes: [...(role.lanes ?? [])],
    shapes: [...(role.shapes ?? [])],
    installed_on: [...(role.installedOn ?? [])],
    default_reviewer: role.defaultReviewer === true,
  };
}

/**
 * The document the supervisor publishes for one discovery result.
 *
 * @param {{roleSet: object, now?: Date}} input
 * @returns {object}
 */
export function buildRoleCatalog({ roleSet, now = new Date() }) {
  const roles = (Array.isArray(roleSet?.roles) ? roleSet.roles : [])
    .map(projectRole)
    .sort((a, b) => a.id.localeCompare(b.id));
  return {
    schema: ROLE_CATALOG_SCHEMA,
    source: roleSet?.source ?? null,
    primary_kind: roleSet?.primaryKind ?? null,
    updated_at: now.toISOString(),
    roles,
  };
}

/** A kind list in the fixed kind order, deduped; unknown entries are dropped. */
function uniqueKinds(value) {
  const list = Array.isArray(value) ? value : [];
  return [...new Set(list.filter((kind) => typeof kind === "string" && ROLE_KINDS.includes(kind)))]
    .sort((a, b) => ROLE_KINDS.indexOf(a) - ROLE_KINDS.indexOf(b));
}

/**
 * The part of the catalog a record write owns: placement, never prose. An
 * unchanged write leaves `record.updated_at` alone even if a role's title or
 * summary was refreshed by a sync.
 */
function recordFingerprint(roles, orphans) {
  const roleKeys = [...roles]
    .map((role) => ({
      id: role.id,
      installed_on: [...(role.installed_on ?? [])].sort(),
      recorded_on: [...(role.recorded_on ?? [])].sort(),
    }))
    .sort((a, b) => a.id.localeCompare(b.id));
  const orphanKeys = [...orphans]
    .map((orphan) => ({ id: orphan.id, recorded_on: [...(orphan.recorded_on ?? [])].sort() }))
    .sort((a, b) => a.id.localeCompare(b.id));
  return JSON.stringify({ roles: roleKeys, orphans: orphanKeys });
}

/**
 * Validate the `taskctl role record --file -` payload. Unlike catalog reads,
 * this is a caller's write: an unknown kind or a bad id is an error, not a
 * silent drop.
 *
 * @param {unknown} raw
 * @returns {{ok: true, payload: {roles: object[], forget: string[], updated_by: string}}
 *   | {ok: false, message: string}}
 */
export function normalizeRoleRecordPayload(raw) {
  if (!isObject(raw)) return { ok: false, message: "the role record payload is not a JSON object" };
  if (raw.schema !== ROLE_RECORD_SCHEMA) {
    return { ok: false, message: `the role record payload does not carry the "${ROLE_RECORD_SCHEMA}" marker` };
  }
  if (raw.roles !== undefined && !Array.isArray(raw.roles)) {
    return { ok: false, message: "roles must be an array" };
  }
  if (raw.forget !== undefined && !Array.isArray(raw.forget)) {
    return { ok: false, message: "forget must be an array of role ids" };
  }
  const errors = [];
  const byId = new Map();
  for (const [index, entry] of (raw.roles ?? []).entries()) {
    if (!isObject(entry)) {
      errors.push(`roles[${index}] is not an object`);
      continue;
    }
    const id = typeof entry.id === "string" ? entry.id.trim() : "";
    if (!ROLE_ID_PATTERN.test(id)) {
      errors.push(`roles[${index}].id ${JSON.stringify(entry.id)} is not a valid role id`);
      continue;
    }
    const recordedOn = entry.recorded_on ?? [];
    if (!Array.isArray(recordedOn) || recordedOn.some((kind) => typeof kind !== "string" || !ROLE_KINDS.includes(kind))) {
      errors.push(`roles[${index}].recorded_on must be a subset of ${ROLE_KINDS.join("|")}`);
      continue;
    }
    byId.set(id, { id, recorded_on: uniqueKinds(recordedOn) });
  }
  const forget = [];
  for (const [index, entry] of (raw.forget ?? []).entries()) {
    const id = typeof entry === "string" ? entry.trim() : "";
    if (!ROLE_ID_PATTERN.test(id)) {
      errors.push(`forget[${index}] is not a valid role id`);
      continue;
    }
    forget.push(id);
  }
  if (byId.size > ROLES_LIMITS.roles || forget.length > ROLES_LIMITS.roles) {
    return { ok: false, message: `the payload carries more than ${ROLES_LIMITS.roles} roles` };
  }
  if (errors.length > 0) return { ok: false, message: errors.join("; ") };
  return {
    ok: true,
    payload: {
      roles: [...byId.values()].sort((a, b) => a.id.localeCompare(b.id)),
      forget: [...new Set(forget)].sort(),
      updated_by: typeof raw.updated_by === "string"
        ? raw.updated_by.trim().slice(0, TEXT_LIMITS.agent)
        : "",
    },
  };
}

/**
 * Fold a supervisor discovery result into an existing catalog.
 *
 * The discovered set is the full replacement for `roles[]` — the supervisor is
 * the discovery authority. The record survives: each discovered role keeps its
 * prior `recorded_on`, and a role that vanished from disk but carried a record
 * becomes an orphan. A newly discovered role is **not** auto-recorded: setup
 * Step 5 records the approved placement, so a hand copy stays visibly
 * `unrecorded` instead of looking approved.
 *
 * @param {{discovered: object, existing?: object|null, now?: Date}} input
 * @returns {object}
 */
export function mergeDiscoveredCatalog({ discovered, existing = null, now = new Date() }) {
  const priorRoles = new Map((existing?.roles ?? []).map((role) => [role.id, role]));
  const priorOrphans = new Map((existing?.record?.orphans ?? []).map((orphan) => [orphan.id, orphan]));
  const discoveredIds = new Set((discovered.roles ?? []).map((role) => role.id));

  const roles = (discovered.roles ?? []).map((role) => {
    const prior = priorRoles.get(role.id) ?? priorOrphans.get(role.id) ?? null;
    const fromPayload = uniqueKinds(role.recorded_on);
    return {
      ...role,
      recorded_on: fromPayload.length > 0 ? fromPayload : uniqueKinds(prior?.recorded_on),
    };
  });

  const orphans = new Map();
  for (const [id, prior] of priorRoles) {
    if (discoveredIds.has(id)) continue;
    const recordedOn = uniqueKinds(prior.recorded_on);
    if (recordedOn.length > 0) orphans.set(id, { id, agent: prior.agent, recorded_on: recordedOn });
  }
  for (const [id, prior] of priorOrphans) {
    if (discoveredIds.has(id) || orphans.has(id)) continue;
    const recordedOn = uniqueKinds(prior.recorded_on);
    if (recordedOn.length > 0) {
      orphans.set(id, { id, agent: String(prior.agent ?? id), recorded_on: recordedOn });
    }
  }

  const nextOrphans = [...orphans.values()]
    .sort((a, b) => a.id.localeCompare(b.id))
    .slice(0, ROLES_LIMITS.roles);
  const record = existing?.record === null || existing?.record === undefined
    ? (nextOrphans.length > 0 ? { updated_at: null, updated_by: "", orphans: nextOrphans } : null)
    : { ...existing.record, orphans: nextOrphans };

  return {
    schema: ROLE_CATALOG_SCHEMA,
    source: discovered.source ?? null,
    primary_kind: discovered.primary_kind ?? null,
    updated_at: now.toISOString(),
    record,
    roles,
  };
}

/**
 * Apply a record patch. Only the listed roles change; unlisted records survive.
 * `diskRoles` is the caller's current discovery (`Map<id, projectedRole>` where
 * `installed_on` is the disk carrier list), so `installed_on` is recomputed from
 * disk rather than copied out of a possibly stale catalog.
 *
 * A role with no disk carrier is not left in `roles[]`: a non-empty record moves
 * it to `record.orphans`, an empty one removes it. Orphans are never assignable.
 *
 * @param {{
 *   catalog?: object|null,
 *   entries?: Array<{id: string, recorded_on: string[]}>,
 *   forget?: string[],
 *   diskRoles?: Map<string, object>,
 *   now?: Date,
 *   updatedBy?: string,
 * }} input
 * @returns {{catalog: object, changed: boolean, unknown: string[]}}
 */
export function applyRoleRecord({
  catalog = null,
  entries = [],
  forget = [],
  diskRoles = new Map(),
  now = new Date(),
  updatedBy = "",
}) {
  const base = catalog ?? {
    schema: ROLE_CATALOG_SCHEMA,
    source: null,
    primary_kind: null,
    updated_at: null,
    record: null,
    roles: [],
  };
  const roles = new Map(
    (base.roles ?? []).map((role) => [
      role.id,
      {
        ...role,
        installed_on: uniqueKinds(role.installed_on),
        recorded_on: uniqueKinds(role.recorded_on),
      },
    ]),
  );
  const orphans = new Map(
    (base.record?.orphans ?? []).map((orphan) => [
      orphan.id,
      { ...orphan, recorded_on: uniqueKinds(orphan.recorded_on) },
    ]),
  );
  const unknown = [];
  const known = (id) => roles.has(id) || orphans.has(id) || diskRoles.has(id);
  const land = (id, recordedOn, agent) => {
    roles.delete(id);
    if (recordedOn.length === 0) orphans.delete(id);
    else orphans.set(id, { id, agent: String(agent ?? id), recorded_on: recordedOn });
  };

  for (const id of forget) {
    if (!known(id)) {
      unknown.push(id);
      continue;
    }
    const role = roles.get(id);
    const disk = diskRoles.get(id);
    if (role === undefined) {
      orphans.delete(id);
      continue;
    }
    const carriers = disk === undefined ? [] : uniqueKinds(disk.installed_on);
    if (carriers.length === 0) land(id, [], role.agent);
    else {
      role.installed_on = carriers;
      role.recorded_on = [];
      orphans.delete(id);
    }
  }

  for (const entry of entries) {
    if (!known(entry.id)) {
      unknown.push(entry.id);
      continue;
    }
    const recordedOn = uniqueKinds(entry.recorded_on);
    const disk = diskRoles.get(entry.id);
    const role = roles.get(entry.id);
    const carriers = disk === undefined ? [] : uniqueKinds(disk.installed_on);
    if (carriers.length === 0) {
      const agent = disk?.agent ?? role?.agent ?? orphans.get(entry.id)?.agent ?? entry.id;
      land(entry.id, recordedOn, agent);
      continue;
    }
    const next = role === undefined
      ? { ...disk, installed_on: carriers, recorded_on: recordedOn }
      : { ...role, installed_on: carriers, recorded_on: recordedOn };
    roles.set(entry.id, next);
    orphans.delete(entry.id);
  }

  const nextRoles = [...roles.values()]
    .map((role) => ({
      ...role,
      lanes: [...(role.lanes ?? [])],
      shapes: [...(role.shapes ?? [])],
      installed_on: uniqueKinds(role.installed_on),
      recorded_on: uniqueKinds(role.recorded_on),
    }))
    .sort((a, b) => a.id.localeCompare(b.id))
    .slice(0, ROLES_LIMITS.roles);
  const nextOrphans = [...orphans.values()]
    .map((orphan) => ({
      id: orphan.id,
      agent: String(orphan.agent ?? orphan.id),
      recorded_on: uniqueKinds(orphan.recorded_on),
    }))
    .filter((orphan) => orphan.recorded_on.length > 0)
    .sort((a, b) => a.id.localeCompare(b.id))
    .slice(0, ROLES_LIMITS.roles);

  const changed = recordFingerprint(base.roles ?? [], base.record?.orphans ?? [])
    !== recordFingerprint(nextRoles, nextOrphans);
  const record = changed
    ? { updated_at: now.toISOString(), updated_by: updatedBy, orphans: nextOrphans }
    : base.record === null || base.record === undefined
      ? null
      : { ...base.record, orphans: nextOrphans };

  return {
    catalog: {
      schema: ROLE_CATALOG_SCHEMA,
      source: base.source ?? null,
      primary_kind: base.primary_kind ?? null,
      updated_at: base.updated_at ?? null,
      record,
      roles: nextRoles,
    },
    changed,
    unknown,
  };
}

/**
 * The record/disk diff for one discovered role. `installed_on` is the routing
 * truth; this only describes how far the intent has drifted from it.
 *
 * @param {{installed_on?: string[], recorded_on?: string[]}} role
 * @returns {{state: "in-sync"|"unrecorded"|"drift", missing: string[], unrecorded: string[]}}
 */
export function roleRecordDrift(role) {
  const installed = uniqueKinds(role?.installed_on);
  const recorded = uniqueKinds(role?.recorded_on);
  const missing = recorded.filter((kind) => !installed.includes(kind));
  const unrecorded = installed.filter((kind) => !recorded.includes(kind));
  if (recorded.length === 0) return { state: "unrecorded", missing, unrecorded };
  if (missing.length === 0 && unrecorded.length === 0) return { state: "in-sync", missing, unrecorded };
  return { state: "drift", missing, unrecorded };
}

/** The whole catalog's record projection, for `role list` and detection. */
export function catalogRecordReport(catalog) {
  return {
    recorded: catalog?.record !== null && catalog?.record !== undefined,
    updated_at: catalog?.record?.updated_at ?? null,
    updated_by: catalog?.record?.updated_by ?? "",
    roles: (catalog?.roles ?? []).map((role) => ({
      id: role.id,
      installed_on: uniqueKinds(role.installed_on),
      recorded_on: uniqueKinds(role.recorded_on),
      drift: roleRecordDrift(role),
    })),
    orphans: (catalog?.record?.orphans ?? []).map((orphan) => ({
      ...orphan,
      recorded_on: uniqueKinds(orphan.recorded_on),
    })),
  };
}

/**
 * Whether two catalogs carry the same content. `updated_at` and the record's
 * own metadata are stamps, not content: an unchanged sync leaves them alone.
 * The record's orphans are content: a role that disappears from disk must be
 * written even when the discovered set is otherwise identical.
 *
 * @param {object|null} a
 * @param {object|null} b
 * @returns {boolean}
 */
export function sameCatalog(a, b) {
  if (a === null || b === null) return a === b;
  return (
    a.source === b.source &&
    a.primary_kind === b.primary_kind &&
    JSON.stringify(a.roles) === JSON.stringify(b.roles) &&
    JSON.stringify(a.record?.orphans ?? []) === JSON.stringify(b.record?.orphans ?? [])
  );
}

/**
 * The roster entry an assignee names, or `null`. Membership is by the role's
 * `agent` or `id`, case-insensitively — the same spelling `selectRole` accepts.
 *
 * The role itself is returned rather than a boolean because the caller that
 * resolves the range also needs the record: the assignment snapshot's platform
 * comes from its `installed_on` (ADR 0041). One lookup serves both, and there is
 * one spelling of "does this catalog hold that assignee".
 *
 * @param {object|null} catalog
 * @param {unknown} assignee
 * @returns {object|null}
 */
export function catalogRoleNamed(catalog, assignee) {
  if (!nonEmptyString(assignee)) return null;
  const key = assignee.trim().toLowerCase();
  return (
    (catalog?.roles ?? []).find(
      (role) => role.agent.toLowerCase() === key || role.id.toLowerCase() === key,
    ) ?? null
  );
}

/**
 * The assignee-range predicate. Delegates to the roster reader above so the
 * membership spelling has one home.
 *
 * @param {object|null} catalog
 * @param {unknown} assignee
 * @returns {boolean}
 */
export function catalogHasAssignee(catalog, assignee) {
  return catalogRoleNamed(catalog, assignee) !== null;
}

/** The assignee names a caller may use, in catalog order. */
export function catalogAgentNames(catalog) {
  return (catalog?.roles ?? []).map((role) => role.agent);
}

/**
 * The catalog's default reviewer, else any reviewer-lane role, else the
 * conventional name `"Reviewer"`.
 *
 * @param {object|null} catalog
 * @returns {string}
 */
export function defaultReviewerAgent(catalog) {
  const roles = Array.isArray(catalog?.roles) ? catalog.roles : [];
  const role =
    roles.find((candidate) => candidate.default_reviewer === true) ??
    roles.find((candidate) => Array.isArray(candidate.lanes) && candidate.lanes.includes(ROLE_LANE.REVIEWER));
  return role?.agent ?? "Reviewer";
}

/**
 * Derive the assignment's `assignee_kind` snapshot (ADR 0041): an explicit kind
 * always wins; else a single-carrier catalog role yields its platform; else
 * `undefined` leaves the server's honest `agent` default in place.
 *
 * @param {string|undefined} explicitKind
 * @param {{installed_on?: string[]}|null} role
 * @returns {string|undefined}
 */
export function derivedAssigneeKind(explicitKind, role) {
  if (typeof explicitKind === "string" && explicitKind.trim() !== "") return explicitKind;
  const installed = Array.isArray(role?.installed_on) ? role.installed_on : [];
  return installed.length === 1 ? installed[0] : undefined;
}

/**
 * Validate a create/assign target against the local role catalog (ADR 0013) and
 * derive its `assignee_kind` snapshot (ADR 0041).
 *
 * Review cards carry stricter rules: their assignee must be an agent role in
 * the reviewer lane, and `--assignee-id`, `--force-create`, or a human assignee
 * cannot bypass that invariant.
 *
 * @param {object|null} catalog
 * @param {{
 *   assignee?: string,
 *   assigneeId?: string,
 *   assigneeKind?: string,
 *   forceCreate?: boolean,
 *   reviewOf?: string,
 * }} input
 * @returns {{assignee: string|undefined, assigneeKind: string|undefined, role: object|null}}
 */
export function resolveCatalogAssignment(
  catalog,
  { assignee, assigneeId, assigneeKind, forceCreate, reviewOf } = {},
) {
  const hasCatalog = catalog !== null && catalog !== undefined && Array.isArray(catalog.roles) && catalog.roles.length > 0;
  const isReview = typeof reviewOf === "string" && reviewOf.trim() !== "";

  if (isReview) {
    if (assigneeKind === HUMAN_KIND) {
      throw new DomainError(ERROR_CODE.ASSIGNEE_NOT_REVIEWER, {
        message: "a review card must be assigned to an agent role in the reviewer lane",
        details: { field: DICTIONARY_KIND.ASSIGNEE, assignee_kind: HUMAN_KIND },
      });
    }
    if (typeof assigneeId === "string" && assigneeId.trim() !== "") {
      throw new DomainError(ERROR_CODE.ASSIGNEE_NOT_REVIEWER, {
        message: "a review card cannot be assigned by --assignee-id; name a reviewer-lane role",
        details: { field: "assignee_id" },
      });
    }
    if (forceCreate === true) {
      throw new DomainError(ERROR_CODE.ASSIGNEE_NOT_REVIEWER, {
        message: "--force-create cannot bypass the reviewer-lane rule on a review card",
        details: { field: "force_create" },
      });
    }
    const effective =
      typeof assignee === "string" && assignee.trim() !== ""
        ? assignee.trim()
        : defaultReviewerAgent(catalog);
    let reviewerRole = null;
    if (hasCatalog) {
      const role = catalogRoleNamed(catalog, effective);
      reviewerRole = role;
      if (role === null) {
        throw new DomainError(ERROR_CODE.ASSIGNEE_NOT_IN_CATALOG, {
          message: `assignee ${JSON.stringify(effective)} is not a role in the local role catalog`,
          details: { field: DICTIONARY_KIND.ASSIGNEE, assignee: effective, roles: catalogAgentNames(catalog) },
          hint: { fix: "use a discovered role name from `taskctl role list`" },
        });
      }
      if (!Array.isArray(role.lanes) || !role.lanes.includes(ROLE_LANE.REVIEWER)) {
        throw new DomainError(ERROR_CODE.ASSIGNEE_NOT_REVIEWER, {
          message: `assignee ${JSON.stringify(effective)} is not a reviewer-lane role`,
          details: {
            field: DICTIONARY_KIND.ASSIGNEE,
            assignee: effective,
            lanes: role.lanes ?? [],
            roles: catalog.roles
              .filter((candidate) => (candidate.lanes ?? []).includes(ROLE_LANE.REVIEWER))
              .map((candidate) => candidate.agent),
          },
          hint: { fix: "assign a reviewer-lane role (for example Reviewer)" },
        });
      }
    }
    return {
      assignee: effective,
      assigneeKind: derivedAssigneeKind(assigneeKind, reviewerRole),
      role: reviewerRole,
    };
  }

  if (
    forceCreate === true ||
    (typeof assigneeId === "string" && assigneeId.trim() !== "") ||
    assigneeKind === HUMAN_KIND ||
    typeof assignee !== "string" ||
    assignee.trim() === "" ||
    !hasCatalog
  ) {
    return { assignee, assigneeKind: derivedAssigneeKind(assigneeKind, null), role: null };
  }

  const role = catalogRoleNamed(catalog, assignee);
  if (role !== null) {
    return { assignee, assigneeKind: derivedAssigneeKind(assigneeKind, role), role };
  }

  throw new DomainError(ERROR_CODE.ASSIGNEE_NOT_IN_CATALOG, {
    message: `assignee ${JSON.stringify(assignee)} is not a role in the local role catalog`,
    details: {
      field: DICTIONARY_KIND.ASSIGNEE,
      assignee,
      roles: catalogAgentNames(catalog),
    },
    hint: {
      fix:
        "use a discovered role name from `taskctl role list`, or pass --force-create " +
        "to allow an assignee outside the catalog",
    },
  });
}
