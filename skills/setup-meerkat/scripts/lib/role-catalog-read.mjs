/**
 * Read `<config root>/roles.json` from the setup skill.
 *
 * The setup skill runs from its installed skill directory, where the toolkit's
 * `src/` tree is not a sibling, so it cannot import `src/foundation/role-catalog.mjs`.
 * This module is the minimal mirror of the parts detection needs: the record,
 * the drift between `recorded_on` and the discovered `installed_on`, and the
 * payload `taskctl role record --file -` accepts. `test/skill/setup-meerkat.test.mjs`
 * compares its answers with the toolkit's for the same fixtures.
 *
 * Read-only. Node builtins only.
 */

import { readFileSync, statSync } from "node:fs";

import { LOOP_KINDS } from "./agent-kinds.mjs";

/** The one file name under the config root. */
export const ROLE_CATALOG_FILENAME = "roles.json";

/** The catalog marker every file carries. */
export const ROLE_CATALOG_SCHEMA = "meerkat-role-catalog/1";

/** The payload `taskctl role record --file -` accepts. */
export const ROLE_RECORD_SCHEMA = "meerkat-role-record/1";

/** The toolkit's bounded read, mirrored so a hostile file cannot be loaded. */
const MAX_BYTES = 64 * 1024;

const ROLE_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;

/** A kind list in the fixed kind order, deduped; unknown entries are dropped. */
function uniqueKinds(value) {
  const list = Array.isArray(value) ? value : [];
  return [...new Set(list.filter((kind) => typeof kind === "string" && LOOP_KINDS.includes(kind)))]
    .sort((a, b) => LOOP_KINDS.indexOf(a) - LOOP_KINDS.indexOf(b));
}

/**
 * The record/disk diff for one role. `installed_on` is the discovery truth; the
 * record is intent only.
 *
 * @param {{installed_on?: string[], recorded_on?: string[]}} role
 * @returns {{state: "in-sync"|"unrecorded"|"drift", missing: string[], unrecorded: string[]}}
 */
export function roleDrift(role) {
  const installed = uniqueKinds(role?.installed_on);
  const recorded = uniqueKinds(role?.recorded_on);
  const missing = recorded.filter((kind) => !installed.includes(kind));
  const unrecorded = installed.filter((kind) => !recorded.includes(kind));
  if (recorded.length === 0) return { state: "unrecorded", missing, unrecorded };
  if (missing.length === 0 && unrecorded.length === 0) return { state: "in-sync", missing, unrecorded };
  return { state: "drift", missing, unrecorded };
}

/**
 * Read and narrow the install record. A missing file is the bootstrap state; a
 * malformed one is reported and treated as unusable, never half-read.
 *
 * @param {string} file
 * @returns {{
 *   present: boolean, usable: boolean, path: string, error: string|null,
 *   updated_at: string|null, updated_by: string,
 *   roles: Array<{id: string, agent: string, installed_on: string[], recorded_on: string[]}>,
 *   orphans: Array<{id: string, agent: string, recorded_on: string[]}>,
 * }}
 */
export function readInstallRecord(file) {
  const empty = {
    present: false,
    usable: false,
    path: file,
    error: null,
    updated_at: null,
    updated_by: "",
    roles: [],
    orphans: [],
  };
  let size;
  try {
    size = statSync(file).size;
  } catch (err) {
    if (err?.code === "ENOENT") return empty;
    return { ...empty, present: true, error: `cannot read ${file} (${err?.code ?? "unknown error"})` };
  }
  if (size > MAX_BYTES) {
    return { ...empty, present: true, error: `${file} is larger than ${MAX_BYTES} bytes` };
  }
  let raw;
  try {
    raw = JSON.parse(readFileSync(file, "utf8"));
  } catch (err) {
    return {
      ...empty,
      present: true,
      error: `${file} is not valid JSON (${err instanceof Error ? err.message : String(err)})`,
    };
  }
  if (raw === null || typeof raw !== "object" || Array.isArray(raw) || raw.schema !== ROLE_CATALOG_SCHEMA) {
    return { ...empty, present: true, error: `${file} does not carry the "${ROLE_CATALOG_SCHEMA}" marker` };
  }

  const roles = [];
  for (const role of Array.isArray(raw.roles) ? raw.roles : []) {
    if (role === null || typeof role !== "object") continue;
    const id = typeof role.id === "string" ? role.id.trim() : "";
    if (!ROLE_ID.test(id)) continue;
    roles.push({
      id,
      agent: typeof role.agent === "string" && role.agent.trim() !== "" ? role.agent.trim() : id,
      installed_on: uniqueKinds(role.installed_on),
      recorded_on: uniqueKinds(role.recorded_on),
    });
  }
  const orphans = [];
  const record = raw.record;
  for (const orphan of Array.isArray(record?.orphans) ? record.orphans : []) {
    if (orphan === null || typeof orphan !== "object") continue;
    const id = typeof orphan.id === "string" ? orphan.id.trim() : "";
    if (!ROLE_ID.test(id)) continue;
    const recordedOn = uniqueKinds(orphan.recorded_on);
    if (recordedOn.length === 0) continue;
    orphans.push({
      id,
      agent: typeof orphan.agent === "string" && orphan.agent.trim() !== "" ? orphan.agent.trim() : id,
      recorded_on: recordedOn,
    });
  }

  return {
    present: true,
    usable: true,
    path: file,
    error: null,
    updated_at: typeof record?.updated_at === "string" ? record.updated_at : null,
    updated_by: typeof record?.updated_by === "string" ? record.updated_by : "",
    roles: roles.sort((a, b) => a.id.localeCompare(b.id)),
    orphans: orphans.sort((a, b) => a.id.localeCompare(b.id)),
  };
}

/**
 * The payload setup Step 5 pipes to `taskctl role record --file -`: record the
 * placement detection just observed, so the next run can report drift.
 *
 * @param {Array<{id: string, installedOn?: string[], installed_on?: string[]}>} roles
 * @param {string} [updatedBy]
 * @returns {{schema: string, updated_by: string, roles: Array<{id: string, recorded_on: string[]}>}}
 */
export function buildRecordPayload(roles, updatedBy = "setup-meerkat") {
  return {
    schema: ROLE_RECORD_SCHEMA,
    updated_by: updatedBy,
    roles: (Array.isArray(roles) ? roles : [])
      .filter((role) => typeof role?.id === "string" && ROLE_ID.test(role.id))
      .map((role) => ({
        id: role.id,
        recorded_on: uniqueKinds(role.installedOn ?? role.installed_on),
      }))
      .sort((a, b) => a.id.localeCompare(b.id)),
  };
}
