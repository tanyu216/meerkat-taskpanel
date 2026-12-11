/**
 * The optional team-role layer — discovered from installed role skills.
 *
 * A role is a standalone skill: `skills/<role>/` carries `SKILL.md` (the workflow
 * entry), `role.json` (its machine-readable identity) and `references/` (branch
 * workflows, self-check, reviewer handoff). The supervisor does not read a team
 * manifest and does not own a roles root. It scans every installed agent kind's
 * skills tree:
 *
 *   1. an explicit `--roles-dir` / `MEERKAT_TASKPANEL_ROLES_DIR` (a directory of
 *      role directories) replaces the scanned set;
 *   2. otherwise `<home>/<agent-dir>/skills/* /role.json` for every loop kind
 *      (`claude`, `codex`, `pi`, `antigravity`).
 *
 * Each hit records the kind that carries the skill in `installedOn` and stores
 * that kind's carrier files and config in `variants[kind]` (ADR 0052). Actual
 * execution routing is governed by LLM routing rules (ADR 0055) and per-card
 * `assignee_kind`, falling back to primary kind then `MEERKAT_TASKPANEL_AGENT_KIND_ORDER`
 * across `installedOn`.
 *
 * Decision authority is **not** part of the role layer. The director skill is
 * discovered by its `SKILL.md`; its own references stay the skill's business, and
 * a role skill or an explicit roles directory can never override it.
 *
 * Failure is deliberately soft. A missing role.json means "not a role"; a
 * malformed file is reported and skipped, never an exception that could wedge a
 * poll or a wake. A bad path degrades that role's path to `null` and warns, so the
 * role remains visible for reporting.
 */

import { createHash } from "node:crypto";
import {
  existsSync,
  readFileSync,
  readdirSync,
  realpathSync,
  statSync,
} from "node:fs";
import { extname, isAbsolute, join, sep } from "node:path";

import {
  LOOP_ACTOR_KINDS,
  inlineSkillKinds,
  skillOpenerKinds,
} from "./actor-kinds.mjs";
import { AGENT_DIRS } from "./agent-paths.mjs";
import { ROLE_LANE } from "./board-vocabulary.mjs";
import { DIRECTOR_SKILL_NAME } from "./constants.mjs";
import { normalizePathForCompare } from "./fs-atomic.mjs";

/** The marker every role skill carries; anything else is not a role. */
const ROLE_SCHEMA = "meerkat-role";

/** The kinds the supervisor scans and may dispatch on, in fixed preference order. */
export const ROLE_KINDS = LOOP_ACTOR_KINDS;

/**
 * A full preference permutation from a configured order. Unknown entries are
 * dropped, duplicates are removed, and every kind the order omits is appended
 * in the fixed order, so a later-installed kind is never lost from discovery.
 *
 * @param {string|string[]|null|undefined} value
 * @returns {string[]}
 */
export function normalizeKindOrder(value) {
  const raw = Array.isArray(value)
    ? value
    : typeof value === "string"
      ? value.split(/[,\s]+/)
      : [];
  const listed = [];
  for (const entry of raw) {
    const kind = String(entry ?? "").trim().toLowerCase();
    if (ROLE_KINDS.includes(kind) && !listed.includes(kind)) listed.push(kind);
  }
  return [...listed, ...ROLE_KINDS.filter((kind) => !listed.includes(kind))];
}

/**
 * The order the supervisor actually scans: its own primary kind first, then the
 * configured order for the rest. Install writes the primary as the first
 * configured element, so the two agree in the normal case.
 *
 * @param {string|null|undefined} primaryKind
 * @param {string|string[]|null|undefined} kindOrder
 * @returns {string[]}
 */
export function effectiveKindOrder(primaryKind, kindOrder) {
  const primary = ROLE_KINDS.includes(primaryKind) ? primaryKind : "claude";
  return [primary, ...normalizeKindOrder(kindOrder).filter((kind) => kind !== primary)];
}

/**
 * The kinds whose host is verified to expand a `/<skill>` opener as a user
 * message. Resident lanes on every other kind keep the full handoff with the
 * skill path, so an unexpanded command cannot run as a stray instruction.
 *
 * Empty today: every kind the loop ships loads its role skill inside the
 * adapter (see `INLINE_SKILL_KINDS`), so no lane spends a model turn on a
 * message opener. The send path stays for a future host with no injection
 * point; adding one here is the only way to reach it.
 */
export const SKILL_OPENER_KINDS = skillOpenerKinds();

/**
 * The kinds whose adapter loads the role skill into the session when it opens
 * (Claude and Pi `--append-system-prompt`, Codex `developerInstructions`), so
 * no message command is sent.
 */
export const INLINE_SKILL_KINDS = inlineSkillKinds();

/** @param {unknown} kind */
export function supportsSkillOpener(kind) {
  return SKILL_OPENER_KINDS.includes(String(kind ?? ""));
}

/** @param {unknown} kind */
export function supportsInlineSkill(kind) {
  return INLINE_SKILL_KINDS.includes(String(kind ?? ""));
}

/**
 * How a resident lane loads its role skill: a `/<skill>` message (`opener`), at
 * session open inside the adapter (`inline`), or not at all (`none`).
 *
 * @param {unknown} kind
 * @returns {"opener"|"inline"|"none"}
 */
export function skillLoadMode(kind) {
  const value = String(kind ?? "");
  if (SKILL_OPENER_KINDS.includes(value)) return "opener";
  if (INLINE_SKILL_KINDS.includes(value)) return "inline";
  return "none";
}

export const ROLES_LIMITS = Object.freeze({
  roleJsonBytes: 32 * 1024,
  workflowBytes: 64 * 1024,
  roles: 32,
  responsibilities: 16,
  boundaries: 16,
  shapes: 16,
  // The static card-session system prompt is pasted into every session's argv
  // on claude/pi; 8 KiB keeps a careless role file from crowding the context.
  systemPromptBytes: 8 * 1024,
});

export const ROLE_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;

/**
 * The two **role lanes**. A card's dispatch runs in one of them; the word names a lane,
 * not a landing tier (`LANDING_TIER.WORKER`, where a conflicted landing falls back to the
 * Worker role). Same spelling, another meaning — docs/agents/string-literals.md,
 * do-not-bind. The literal lives in the pure `board-vocabulary` module so a pure domain
 * reader can name a lane without pulling this module's filesystem imports.
 */
export { ROLE_LANE };
export const ROLE_LANES = Object.freeze(Object.values(ROLE_LANE));

const ROLE_ID = ROLE_ID_PATTERN;
const LANES = ROLE_LANES;

/** @param {unknown} value */
const isObject = (value) => value !== null && typeof value === "object" && !Array.isArray(value);

/** @param {unknown} value */
const nonEmptyString = (value) => typeof value === "string" && value.trim() !== "";

/**
 * A trimmed string bounded by **bytes**, since the value reaches a process argv.
 *
 * @param {unknown} value
 * @param {number} maxBytes
 * @returns {string}
 */
function boundedString(value, maxBytes) {
  if (!nonEmptyString(value)) return "";
  const text = value.trim();
  if (Buffer.byteLength(text, "utf8") <= maxBytes) return text;
  let cut = text;
  while (Buffer.byteLength(cut, "utf8") > maxBytes) cut = cut.slice(0, -1);
  return cut.trimEnd();
}

/** Read at most `limit` bytes; returns `{ text, truncated }`. */
function readBounded(path, limit) {
  const text = readFileSync(path, "utf8");
  if (Buffer.byteLength(text, "utf8") <= limit) return { text, truncated: false };
  return { text: text.slice(0, limit), truncated: true };
}

/** A role path is a safe relative path with one of the allowed extensions. */
function safeRelative(rel, extensions = [".md"]) {
  if (!nonEmptyString(rel)) return false;
  if (isAbsolute(rel)) return false;
  if (rel.includes("\0") || rel.includes("\\")) return false;
  if (/^[A-Za-z]:/.test(rel)) return false;
  if (rel.startsWith("~")) return false;
  if (!extensions.includes(extname(rel).toLowerCase())) return false;
  const parts = rel.split("/");
  return parts.every((part) => part !== "" && part !== "." && part !== "..");
}

/**
 * Whether `realTarget` sits inside `realRoot` (or equals it), applying
 * case-insensitive comparison on `win32`/`darwin` while blocking sibling
 * prefix escapes (`/root2` vs `/root`).
 *
 * @param {string} realRoot
 * @param {string} realTarget
 * @param {{platform?: string, sep?: string}} [options]
 * @returns {boolean}
 */
export function isPathInsideRoot(realRoot, realTarget, options = {}) {
  const platform = options.platform ?? process.platform;
  const pathSep = options.sep ?? (platform === "win32" ? "\\" : sep);
  const targetKey = normalizePathForCompare(realTarget, platform);
  const rootKey = normalizePathForCompare(realRoot, platform);
  const prefix = rootKey.endsWith(pathSep) ? rootKey : rootKey + pathSep;
  return targetKey === rootKey || targetKey.startsWith(prefix);
}

/**
 * Resolve a file inside `root`, refusing absolute paths, traversal and symlink
 * escapes. Returns the canonical absolute path, or `null`.
 */
function resolveInside(root, rel, extensions) {
  if (!safeRelative(rel, extensions)) return null;
  const candidate = join(root, rel);
  let realRoot;
  let realTarget;
  try {
    realRoot = realpathSync(root);
    if (!statSync(candidate).isFile()) return null;
    realTarget = realpathSync(candidate);
  } catch {
    return null;
  }
  if (!isPathInsideRoot(realRoot, realTarget)) return null;
  return realTarget;
}

/**
 * Resolve a role-relative markdown file (workflow, self-check, reviewer handoff).
 * Returns the canonical absolute path, or `null`.
 */
function resolveRoleFile(root, rel) {
  return resolveInside(root, rel, [".md"]);
}

/** The carrier files and per-platform config one installed copy contributes. */
function variantOf(role) {
  return {
    skillDir: role.skillDir ?? null,
    workflow: role.workflow ?? null,
    selfCheck: role.selfCheck ?? null,
    reviewerHandoff: role.reviewerHandoff ?? null,
    nativeAgent: nonEmptyString(role.nativeAgent) ? role.nativeAgent.trim() : (role.id ?? null),
    systemPrompt: typeof role.systemPrompt === "string" ? role.systemPrompt : "",
  };
}

/**
 * The carrier files and per-platform config for one axis of dispatch: the
 * selected kind's copy when it was discovered, else the role's own (useful for
 * hand-built test fixtures and for an explicit roles directory, which is
 * primary-kind by definition).
 *
 * @param {object} role
 * @param {string|null|undefined} kind
 * @returns {{skillDir: string|null, workflow: string|null, selfCheck: string|null, reviewerHandoff: string|null, nativeAgent: string|null, systemPrompt: string}}
 */
export function roleVariant(role, kind) {
  const variant = typeof kind === "string" ? role?.variants?.[kind] : null;
  return variant ?? variantOf(role ?? {});
}

/** @param {unknown} value @param {number} cap @returns {string[]} */
function stringList(value, cap) {
  if (!Array.isArray(value)) return [];
  return value.filter(nonEmptyString).slice(0, cap).map((entry) => entry.trim());
}

/** @param {unknown} value @returns {("worker"|"reviewer")[]} */
function lanesOf(value) {
  const lanes = Array.isArray(value)
    ? value.filter((lane) => LANES.includes(lane))
    : [];
  return lanes.length > 0 ? [...new Set(lanes)] : [ROLE_LANE.WORKER];
}

/**
 * The agent kinds to scan, primary first then the configured order. This is a
 * full permutation: a role moved to a kind the order omits is still discovered,
 * because omission is a preference, not an exclusion.
 *
 * @param {string|null|undefined} primaryKind
 * @param {string|string[]|null|undefined} kindOrder
 * @returns {string[]}
 */
function kindsToScan(primaryKind, kindOrder) {
  return effectiveKindOrder(primaryKind, kindOrder);
}

/**
 * A skill directory carrying a role.json.
 *
 * @param {string} skillDir
 * @param {string} kind
 * @param {string[]} warnings
 * @returns {object|null}
 */
function readRoleSkill(skillDir, kind, warnings) {
  const roleJson = resolveInside(skillDir, "role.json", [".json"]);
  if (roleJson === null) return null;
  let raw;
  try {
    const { text, truncated } = readBounded(roleJson, ROLES_LIMITS.roleJsonBytes);
    if (truncated) {
      warnings.push(`${skillDir}: role.json is too large; skipped`);
      return null;
    }
    raw = JSON.parse(text);
  } catch (err) {
    warnings.push(`${skillDir}: cannot read role.json (${err instanceof Error ? err.message : String(err)}); skipped`);
    return null;
  }
  return normalizeRole(raw, skillDir, kind, warnings);
}

/** @param {object} raw @param {string} skillDir @param {string} kind @param {string[]} warnings */
function normalizeRole(raw, skillDir, kind, warnings) {
  if (!isObject(raw)) {
    warnings.push(`${skillDir}: role.json is not an object; skipped`);
    return null;
  }
  if (raw.schema !== ROLE_SCHEMA) {
    warnings.push(`${skillDir}: role.json lacks the "${ROLE_SCHEMA}" marker; skipped`);
    return null;
  }
  const id = typeof raw.id === "string" ? raw.id.trim() : "";
  if (!ROLE_ID.test(id)) {
    warnings.push(`${skillDir}: role id ${JSON.stringify(raw.id)} is not valid; skipped`);
    return null;
  }
  const agent = nonEmptyString(raw.agent) ? raw.agent.trim() : id;
  const nativeAgent = nonEmptyString(raw.native_agent) ? raw.native_agent.trim() : id;
  const lanes = lanesOf(raw.lanes);
  const workflow = resolveRoleFile(skillDir, "SKILL.md");
  if (workflow === null) warnings.push(`role ${id}: SKILL.md is missing or escapes the skill directory`);
  const selfCheck = nonEmptyString(raw.self_check) ? resolveRoleFile(skillDir, raw.self_check) : null;
  if (nonEmptyString(raw.self_check) && selfCheck === null) {
    warnings.push(`role ${id}: self_check is missing or escapes the skill directory`);
  }
  const reviewerHandoff = nonEmptyString(raw.reviewer_handoff)
    ? resolveRoleFile(skillDir, raw.reviewer_handoff)
    : null;
  if (nonEmptyString(raw.reviewer_handoff) && reviewerHandoff === null) {
    warnings.push(`role ${id}: reviewer_handoff is missing or escapes the skill directory`);
  }
  // The old key is retired: an install that predates the rename keeps its skill
  // directory (the installer never clobbers), so name the fix instead of
  // silently dropping the handoff excerpt.
  if (nonEmptyString(raw.reviewer_prompt)) {
    warnings.push(`role ${id}: reviewer_prompt is not read; rename it to reviewer_handoff`);
  }

  const systemPrompt = boundedString(raw.system_prompt, ROLES_LIMITS.systemPromptBytes);
  return {
    id,
    agent,
    nativeAgent,
    lanes,
    // The per-kind files and carrier config (`nativeAgent`, `systemPrompt`), so
    // a dispatch on a secondary or fallback kind uses that kind's copy instead
    // of being overwritten by the first scanned platform (ADR 0052).
    variants: {
      [kind]: variantOf({
        id,
        skillDir,
        workflow,
        selfCheck,
        reviewerHandoff,
        nativeAgent,
        systemPrompt,
      }),
    },
    title: nonEmptyString(raw.title) ? raw.title.trim() : agent,
    summary: nonEmptyString(raw.summary) ? raw.summary.trim() : "",
    responsibilities: stringList(raw.responsibilities, ROLES_LIMITS.responsibilities),
    boundaries: stringList(raw.boundaries, ROLES_LIMITS.boundaries),
    shapes: stringList(raw.shapes, ROLES_LIMITS.shapes),
    // The static half of the card-session system prompt; top-level keeps the
    // first-hit default while each kind's own value lives in `variants[kind]`.
    systemPrompt,
    skillDir,
    platform: kind,
    installedOn: [kind],
    workflow,
    selfCheck,
    reviewerHandoff,
    defaultReviewer: raw.default_reviewer === true,
  };
}

/**
 * Scan one directory of role directories (the explicit `--roles-dir` form).
 *
 * @param {string} dir
 * @param {string} kind
 * @param {string[]} warnings
 * @returns {object[]}
 */
function scanRoleDirectory(dir, kind, warnings) {
  let entries;
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch (err) {
    warnings.push(`roles: cannot read ${dir} (${err instanceof Error ? err.message : String(err)})`);
    return [];
  }
  const roles = [];
  for (const entry of entries) {
    if (!entry.isDirectory() || entry.name.startsWith(".")) continue;
    const role = readRoleSkill(join(dir, entry.name), kind, warnings);
    if (role !== null) roles.push(role);
  }
  return roles;
}

/**
 * Load the effective role set.
 *
 * @param {{
 *   home?: string|null,
 *   primaryKind?: string|null,
 *   explicitDir?: string|null,
 *   kindOrder?: string|string[]|null,
 * }} input
 * @returns {{
 *   ok: boolean,
 *   source: string|null,
 *   root: string|null,
 *   primaryKind: string,
 *   roles: object[],
 *   byAgent: Map<string, object>,
 *   defaultReviewer: object|null,
 *   routing: {source: string|null, text: string|null},
 *   director: {kind: string, skillDir: string|null, exists: boolean},
 *   warnings: string[],
 *   error?: string,
 * }}
 */
export function loadRoles(input = {}) {
  const warnings = [];
  const primaryKind = ROLE_KINDS.includes(input.primaryKind) ? input.primaryKind : "claude";
  const kinds = kindsToScan(primaryKind, input.kindOrder);

  const collected = [];
  let source = null;
  let root = null;

  if (nonEmptyString(input.explicitDir)) {
    const dir = input.explicitDir.trim();
    if (existsSync(dir)) {
      source = "explicit";
      root = dir;
      collected.push(...scanRoleDirectory(dir, primaryKind, warnings));
    } else {
      warnings.push(`roles: ${dir} does not exist; no roles loaded`);
    }
  } else if (nonEmptyString(input.home)) {
    const home = input.home.trim();
    source = "skills";
    root = join(home, AGENT_DIRS[primaryKind] ?? ".claude", "skills");
    for (const kind of kinds) {
      const skillsDir = join(home, AGENT_DIRS[kind] ?? `.${kind}`, "skills");
      if (!existsSync(skillsDir)) continue;
      let entries;
      try {
        entries = readdirSync(skillsDir, { withFileTypes: true });
      } catch (err) {
        warnings.push(`roles: cannot read ${skillsDir} (${err instanceof Error ? err.message : String(err)})`);
        continue;
      }
      for (const entry of entries) {
        if (!entry.isDirectory() || entry.name.startsWith(".")) continue;
        const role = readRoleSkill(join(skillsDir, entry.name), kind, warnings);
        if (role !== null) collected.push(role);
      }
    }
  }

  // Merge by id, preferring the first hit (the scan is primary-first). Each
  // cross-kind hit adds its kind to `installedOn` and stores its own variant
  // (including `nativeAgent` and `systemPrompt`, ADR 0052); a duplicate inside
  // the same kind warns and keeps the first copy.
  const roles = [];
  const byId = new Map();
  const byAgent = new Map();
  for (const role of collected) {
    const seen = byId.get(role.id);
    if (seen) {
      if (Object.hasOwn(seen.variants, role.platform)) {
        warnings.push(
          `duplicate role ${role.id} on ${role.platform} (agent ${role.agent}); keeping the first copy`,
        );
        continue;
      }
      if (!seen.installedOn.includes(role.platform)) seen.installedOn.push(role.platform);
      seen.variants[role.platform] = variantOf(role);
      if (seen.agent.toLowerCase() !== role.agent.toLowerCase()) {
        warnings.push(
          `role ${role.id}: agent name differs on ${role.platform} (${role.agent} vs ${seen.agent}); keeping ${seen.platform}`,
        );
      }
      continue;
    }
    if (roles.length >= ROLES_LIMITS.roles) {
      warnings.push(`more than ${ROLES_LIMITS.roles} roles; the extras are ignored`);
      break;
    }
    const agentKey = role.agent.toLowerCase();
    const idKey = role.id.toLowerCase();
    if (byAgent.has(agentKey) || byAgent.has(idKey)) {
      const first = byAgent.get(agentKey) ?? byAgent.get(idKey);
      warnings.push(`duplicate agent ${role.agent}; keeping the first role (${first.id})`);
      continue;
    }
    roles.push(role);
    byId.set(role.id, role);
    byAgent.set(agentKey, role);
    byAgent.set(idKey, role);
  }

  const defaultReviewer =
    roles.find((role) => role.defaultReviewer && role.lanes.includes("reviewer")) ??
    roles.find((role) => role.lanes.includes("reviewer")) ??
    null;
  if (roles.some((role) => role.defaultReviewer) && defaultReviewer?.defaultReviewer !== true) {
    warnings.push("no role marked default_reviewer has the reviewer lane; using the first reviewer role");
  }

  return {
    ok: true,
    source,
    root,
    primaryKind,
    roles,
    byAgent,
    defaultReviewer,
    routing: {
      source: roles.length > 0 ? source : null,
      text: roles.length > 0 ? renderRoutingTable(roles) : null,
    },
    director: resolveDirectorSkill(input.home ?? null, primaryKind, input.kindOrder),
    warnings,
  };
}

/**
 * The work→role routing table, generated from each role's `shapes`.
 *
 * @param {object[]} roles
 * @returns {string}
 */
export function renderRoutingTable(roles) {
  const lines = [
    "| Work shape | Accountable role | Skill |",
    "|---|---|---|",
  ];
  for (const role of roles) {
    // A reviewer-lane role never takes ordinary work: a review card is created
    // and assigned by the supervisor, not routed by the director.
    const workerCapable = Array.isArray(role.lanes) ? role.lanes.includes(ROLE_LANE.WORKER) : true;
    if (!workerCapable) continue;
    for (const shape of role.shapes) {
      lines.push(`| ${shape} | ${role.agent} | ${role.workflow ?? `${role.skillDir}/SKILL.md`} |`);
    }
  }
  lines.push(
    "",
    "One accountable role per work shape. A shape the table does not describe goes to the Worker role.",
    "Reviewer roles are never routed; review cards are created and assigned by the supervisor.",
    "The card's assignee still selects the executing role; this table routes, it never decides.",
  );
  return lines.join("\n");
}

/**
 * Where the `director` skill actually lives.
 *
 * Installation location is the routing for the director too: `install.sh` places it on
 * the primary kind, but the runtime finds it wherever it is installed (primary first,
 * then the configured kind order). No config key records this path.
 *
 * The director is not a role, so the role scan (a `role.json` marker) does not see
 * it; this scan is the director's own discovery. It names only the skill entry
 * point: any internal files belong to the skill, not to the runner.
 *
 * @param {string|null} home
 * @param {string} primaryKind
 * @param {string|string[]|null|undefined} [kindOrder]
 * @returns {{kind: string, skillDir: string|null, exists: boolean}}
 */
export function resolveDirectorSkill(home, primaryKind, kindOrder) {
  const primary = ROLE_KINDS.includes(primaryKind) ? primaryKind : "claude";
  if (!nonEmptyString(home)) {
    return { kind: primary, skillDir: null, exists: false };
  }
  for (const kind of kindsToScan(primary, kindOrder)) {
    const skillDir = join(home, AGENT_DIRS[kind] ?? `.${kind}`, "skills", DIRECTOR_SKILL_NAME);
    if (!existsSync(join(skillDir, "SKILL.md"))) continue;
    return { kind, skillDir, exists: true };
  }
  // Keep the old fallback shape: a caller that reports the expected location
  // still names the primary kind's path, even when nothing is installed.
  const fallback = join(home, AGENT_DIRS[primary] ?? `.${primary}`, "skills", DIRECTOR_SKILL_NAME);
  return { kind: primary, skillDir: fallback, exists: false };
}

/**
 * A stable fingerprint of one installed skill: every regular file under it, by
 * relative path and content. The pool uses it to decide whether a resident
 * session still holds the skill it was opened with; a change reopens the session
 * and re-sends the opener.
 *
 * @param {string|null} skillDir
 * @returns {string|null}
 */
export function skillFingerprint(skillDir) {
  if (!nonEmptyString(skillDir) || !existsSync(skillDir)) return null;
  let root;
  try {
    root = statSync(skillDir);
  } catch {
    return null;
  }
  if (!root.isDirectory()) return null;
  const files = [];
  const walk = (dir, prefix) => {
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (entry.name.startsWith(".")) continue;
      const rel = prefix === "" ? entry.name : `${prefix}/${entry.name}`;
      const full = join(dir, entry.name);
      if (entry.isDirectory()) {
        walk(full, rel);
        continue;
      }
      if (entry.isFile()) files.push({ rel, full });
    }
  };
  walk(skillDir, "");
  files.sort((a, b) => (a.rel < b.rel ? -1 : a.rel > b.rel ? 1 : 0));
  const hash = createHash("sha256");
  for (const file of files) {
    hash.update(file.rel);
    hash.update("\0");
    try {
      hash.update(readFileSync(file.full));
    } catch {
      return null;
    }
    hash.update("\0");
  }
  return hash.digest("hex");
}

/**
 * Select the role named by a card's assignee, restricted to one lane.
 *
 * @param {object|null} roleSet
 * @param {unknown} agent
 * @param {"worker"|"reviewer"} lane
 * @returns {object|null}
 */
export function selectRole(roleSet, agent, lane = ROLE_LANE.WORKER) {
  if (!roleSet || !Array.isArray(roleSet.roles) || !nonEmptyString(agent)) return null;
  const key = String(agent).trim().toLowerCase();
  return (
    roleSet.roles.find(
      (role) =>
        (Array.isArray(role.lanes) ? role.lanes : []).includes(lane) &&
        (role.agent.toLowerCase() === key || role.id.toLowerCase() === key),
    ) ?? null
  );
}

/**
 * The fallback role when a card names no role: the Worker skill.
 *
 * @param {object|null} roleSet
 * @returns {object|null}
 */
export function selectWorkerRole(roleSet) {
  if (!roleSet || !Array.isArray(roleSet.roles)) return null;
  return (
    roleSet.roles.find((role) => role.id === ROLE_LANE.WORKER && role.lanes.includes(ROLE_LANE.WORKER)) ??
    roleSet.roles.find((role) => role.agent.toLowerCase() === ROLE_LANE.WORKER && role.lanes.includes(ROLE_LANE.WORKER)) ??
    null
  );
}

/**
 * The catalog's default review-card assignee: the declared `default_reviewer`,
 * else the first reviewer-lane role. `null` means no reviewer role is installed.
 *
 * @param {object|null} roleSet
 * @returns {string|null}
 */
export function defaultReviewerAgent(roleSet) {
  const declared = roleSet?.defaultReviewer;
  if (declared && typeof declared.agent === "string" && declared.agent.trim() !== "") {
    return declared.agent.trim();
  }
  const role = (Array.isArray(roleSet?.roles) ? roleSet.roles : []).find(
    (candidate) => Array.isArray(candidate.lanes) && candidate.lanes.includes("reviewer"),
  );
  return role && typeof role.agent === "string" && role.agent.trim() !== "" ? role.agent.trim() : null;
}
