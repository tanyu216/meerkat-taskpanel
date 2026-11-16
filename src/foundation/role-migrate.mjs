/**
 * Move one role skill between agent platforms.
 *
 * Installation location is the routing: a role skill under
 * `<home>/<agent-dir>/skills/<id>/` runs on that kind. A move copies the skill
 * to another kind and — only when `confirmRemove` is given — deletes the source
 * copy and the source kind's **generated** native agent definition. A native
 * file without the installer marker is an operator's file and is never deleted.
 *
 * The target kind's native definition is deliberately not written here: the
 * installer derives it from the checkout's `role.json`, so the caller runs
 * `install.sh --target <kind>` afterwards, exactly as for a fresh install.
 *
 * The source is resolved by `role.json.id`, not by the directory name, so a
 * custom role directory keeps working. A re-run is idempotent: an identical
 * target is `unchanged`, and a differing target is a conflict unless `force`.
 *
 * Node builtins only; no board, no identity.
 */

import {
  cpSync,
  existsSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  statSync,
} from "node:fs";
import { join } from "node:path";

import {
  AGENT_DIRS,
  NATIVE_AGENT_MARKER,
  nativeAgentPath,
} from "./agent-paths.mjs";
import { ROLE_ID_PATTERN, ROLE_KINDS } from "./roles.mjs";

const ROLE_SCHEMA = "meerkat-role";

/** Distinguishes concurrent temp directories in one process. */
let copyCounter = 0;

/**
 * The role's skill directory on one kind, when it carries a marked role.json
 * whose id matches. A malformed or unmarked file is skipped, never fatal.
 *
 * @param {string} home
 * @param {string} kind
 * @param {string} id
 * @returns {string|null} the skill directory
 */
export function roleSkillDir(home, kind, id) {
  const agentDir = AGENT_DIRS[kind];
  if (agentDir === undefined || typeof home !== "string" || home.trim() === "") return null;
  const skillsDir = join(home, agentDir, "skills");
  if (!existsSync(skillsDir)) return null;
  let entries;
  try {
    entries = readdirSync(skillsDir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
  } catch {
    return null;
  }
  for (const entry of entries) {
    if (!entry.isDirectory() || entry.name.startsWith(".")) continue;
    const dir = join(skillsDir, entry.name);
    const meta = readRoleMeta(dir);
    if (meta !== null && meta.id === id) return dir;
  }
  return null;
}

/** The kinds carrying the role, in the supervisor's fixed order. */
export function carryingKinds(home, id) {
  return ROLE_KINDS.filter((kind) => roleSkillDir(home, kind, id) !== null);
}

/** A role's identity and native name, or null when the directory is not a role. */
function readRoleMeta(dir) {
  const path = join(dir, "role.json");
  if (!existsSync(path)) return null;
  let raw;
  try {
    raw = JSON.parse(readFileSync(path, "utf8"));
  } catch {
    return null;
  }
  if (raw?.schema !== ROLE_SCHEMA) return null;
  const id = typeof raw.id === "string" ? raw.id.trim() : "";
  if (!ROLE_ID_PATTERN.test(id)) return null;
  const nativeAgent = typeof raw.native_agent === "string" && raw.native_agent.trim() !== ""
    ? raw.native_agent.trim()
    : id;
  return { id, nativeAgent };
}

/** Compare two directories by file set and bytes. */
export function sameRoleTree(a, b) {
  const walk = (root, prefix = "") => {
    const out = new Map();
    for (const entry of readdirSync(join(root, prefix), { withFileTypes: true })) {
      const rel = prefix === "" ? entry.name : `${prefix}/${entry.name}`;
      if (entry.isDirectory()) for (const [key, value] of walk(root, rel)) out.set(key, value);
      else if (entry.isFile()) out.set(rel, readFileSync(join(root, rel)));
    }
    return out;
  };
  let left;
  let right;
  try {
    left = statSync(a).isDirectory() ? walk(a) : new Map();
    right = statSync(b).isDirectory() ? walk(b) : new Map();
  } catch {
    return false;
  }
  if (left.size !== right.size) return false;
  for (const [key, value] of left) {
    if (!right.has(key) || !value.equals(right.get(key))) return false;
  }
  return true;
}

/** Copy a directory into place with a sibling temp, so a target is never half-written. */
function copyInto(sourceDir, targetDir) {
  const temp = `${targetDir}.tmp-${process.pid}-${copyCounter}`;
  copyCounter += 1;
  rmSync(temp, { recursive: true, force: true });
  try {
    cpSync(sourceDir, temp, { recursive: true });
    rmSync(targetDir, { recursive: true, force: true });
    renameSync(temp, targetDir);
  } catch (err) {
    rmSync(temp, { recursive: true, force: true });
    throw err;
  }
}

function failed(id, to, error) {
  return {
    ok: false,
    id,
    from: null,
    to,
    changed: [],
    unchanged: [],
    removed: null,
    nativeRemoved: null,
    nativeKept: null,
    source: null,
    target: "",
    kept: true,
    error,
    warnings: [],
  };
}

/**
 * Move one role between kinds.
 *
 * @param {{
 *   home: string,
 *   id: string,
 *   to: string,
 *   from?: string|null,
 *   dryRun?: boolean,
 *   confirmRemove?: boolean,
 *   force?: boolean,
 * }} input
 * @returns {{
 *   ok: boolean, id: string, from: string|null, to: string,
 *   changed: string[], unchanged: string[], removed: string|null,
 *   nativeRemoved: string|null, nativeKept: string|null,
 *   source: string|null, target: string, kept: boolean,
 *   error: string|null, warnings: string[],
 * }}
 */
export function migrateRole({
  home,
  id,
  to,
  from = null,
  dryRun = false,
  confirmRemove = false,
  force = false,
}) {
  if (!ROLE_KINDS.includes(to)) return failed(id, to, `unknown target kind ${JSON.stringify(to)}`);
  const carriers = carryingKinds(home, id);
  if (carriers.length === 0) return failed(id, to, `no kind carries role ${JSON.stringify(id)} under ${home}`);

  let sourceKind = from;
  if (sourceKind === null || sourceKind === undefined) {
    if (carriers.length > 1) {
      return failed(
        id,
        to,
        `role ${id} is installed on ${carriers.join(", ")}; name the source with --from <kind>`,
      );
    }
    sourceKind = carriers[0];
  }
  if (!ROLE_KINDS.includes(sourceKind)) {
    return failed(id, to, `unknown source kind ${JSON.stringify(sourceKind)}`);
  }
  if (!carriers.includes(sourceKind)) {
    return failed(id, to, `role ${id} is not installed on ${sourceKind}`);
  }

  const sourceDir = roleSkillDir(home, sourceKind, id);
  const targetDir = join(home, AGENT_DIRS[to], "skills", id);
  const meta = readRoleMeta(sourceDir);
  if (meta === null) return failed(id, to, `cannot read role ${id} at ${sourceDir}`);

  const report = {
    ok: true,
    id,
    from: sourceKind,
    to,
    changed: [],
    unchanged: [],
    removed: null,
    nativeRemoved: null,
    nativeKept: null,
    source: sourceDir,
    target: targetDir,
    kept: !confirmRemove,
    error: null,
    warnings: [],
  };

  if (sourceKind === to) {
    report.unchanged.push(targetDir);
    return report;
  }

  try {
    if (existsSync(targetDir)) {
      if (sameRoleTree(sourceDir, targetDir)) {
        report.unchanged.push(targetDir);
      } else if (!force) {
        return {
          ...report,
          ok: false,
          error: `target differs: ${targetDir} (pass --force to replace it)`,
        };
      } else {
        if (!dryRun) copyInto(sourceDir, targetDir);
        report.changed.push(targetDir);
      }
    } else if (dryRun) {
      report.changed.push(targetDir);
    } else {
      copyInto(sourceDir, targetDir);
      report.changed.push(targetDir);
    }

    // The source goes only on an explicit confirmation, and only after the
    // target exists. A dry run never removes even when confirmRemove was given.
    if (confirmRemove && !dryRun && existsSync(targetDir)) {
      rmSync(sourceDir, { recursive: true, force: true });
      report.removed = sourceDir;
      report.kept = false;

      const native = nativeAgentPath(home, sourceKind, meta.nativeAgent);
      if (native !== null && existsSync(native)) {
        const body = readFileSync(native, "utf8");
        if (body.includes(`${NATIVE_AGENT_MARKER} (${id})`)) {
          rmSync(native, { force: true });
          report.nativeRemoved = native;
        } else {
          report.nativeKept = native;
          report.warnings.push(
            `native definition ${native} is not generated for ${id}; left in place`,
          );
        }
      }
    }
  } catch (err) {
    return {
      ...report,
      ok: false,
      error: err instanceof Error ? err.message : String(err),
    };
  }

  return report;
}
