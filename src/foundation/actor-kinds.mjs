/**
 * Canonical static descriptors for every installable external actor kind and
 * personal-assistant skill host.
 *
 * One source of truth for static capability facts that previously lived across
 * `agent-paths.mjs`, `roles.mjs`, `role-tools.mjs`, `scheduling.mjs`,
 * `platforms.mjs`, `skill-catalog.mjs`, `session.mjs`, `cli/commands/role.mjs`,
 * and `scripts/install/lib/supervisor.mjs`.
 *
 * Two distinct target categories share this catalog:
 *   - Loop-capable actor kinds (`loop: true`) — full install targets that can
 *     host roles, run resident sessions, and execute headless wakes.
 *   - Personal-assistant skill hosts (`skillHost: true`) — copy-only skill
 *     targets (`meerkat-cli` + `meerkat-chat`) that never run the loop.
 *
 * Node builtins + `errors.mjs` only; no I/O.
 */

import { join } from "node:path";

import { DomainError, ERROR_CODE } from "./errors.mjs";

const freeze = Object.freeze;

/** @type {Readonly<Record<string, Readonly<object>>>} */
export const ACTOR_KIND_CATALOG = freeze({
  claude: freeze({
    id: "claude",
    loop: true,
    skillHost: false,
    agentDir: ".claude",
    cliCommand: "claude",
    interactiveResumePrefix: "claude --resume",
    inlineSkill: true,
    skillOpener: false,
    projectSkillDirs: freeze([join(".claude", "skills")]),
    readOnlyDeny: freeze({
      tools: "Edit,Write,NotebookEdit",
      nativeFrontmatterKey: "disallowedTools",
    }),
    nativeAgent: freeze({ dir: ".claude/agents", ext: "md" }),
    wakeArgs: (prompt, resumeSid) =>
      resumeSid ? ["-p", prompt, "--resume", String(resumeSid)] : ["-p", prompt],
  }),
  codex: freeze({
    id: "codex",
    loop: true,
    skillHost: false,
    agentDir: ".codex",
    cliCommand: "codex",
    interactiveResumePrefix: "codex resume",
    inlineSkill: true,
    skillOpener: false,
    projectSkillDirs: freeze([]),
    readOnlyDeny: null,
    nativeAgent: freeze({ dir: ".codex/agents", ext: "toml" }),
    wakeArgs: (prompt, resumeSid) =>
      resumeSid ? ["exec", "resume", String(resumeSid), prompt] : ["exec", prompt],
  }),
  pi: freeze({
    id: "pi",
    loop: true,
    skillHost: false,
    agentDir: ".agents",
    cliCommand: "pi",
    interactiveResumePrefix: "pi --session-id",
    inlineSkill: true,
    skillOpener: false,
    projectSkillDirs: freeze([join(".pi", "skills"), join(".agents", "skills")]),
    readOnlyDeny: freeze({
      tools: "edit,write",
      nativeFrontmatterKey: "excludeTools",
    }),
    nativeAgent: freeze({ dir: ".pi/agent/agents", ext: "md" }),
    wakeArgs: (prompt, resumeSid) =>
      resumeSid ? ["--print", "--session", String(resumeSid), prompt] : ["--print", prompt],
  }),
  antigravity: freeze({
    id: "antigravity",
    loop: true,
    skillHost: false,
    agentDir: ".gemini/config",
    cliCommand: "agy",
    interactiveResumePrefix: "agy --resume",
    inlineSkill: true,
    skillOpener: false,
    projectSkillDirs: freeze([join(".gemini", "skills")]),
    readOnlyDeny: null,
    nativeAgent: null,
    wakeArgs: (prompt, resumeSid) =>
      resumeSid ? ["-p", prompt, "--resume", String(resumeSid)] : ["-p", prompt],
  }),
  openclaw: freeze({
    id: "openclaw",
    loop: false,
    skillHost: true,
    agentDir: ".openclaw",
    cliCommand: null,
    interactiveResumePrefix: null,
    inlineSkill: false,
    skillOpener: false,
    projectSkillDirs: freeze([]),
    readOnlyDeny: null,
    nativeAgent: null,
    wakeArgs: null,
  }),
  workbuddy: freeze({
    id: "workbuddy",
    loop: false,
    skillHost: true,
    agentDir: ".workbuddy",
    cliCommand: null,
    interactiveResumePrefix: null,
    inlineSkill: false,
    skillOpener: false,
    projectSkillDirs: freeze([]),
    readOnlyDeny: null,
    nativeAgent: null,
    wakeArgs: null,
  }),
  "doubao-gui": freeze({
    id: "doubao-gui",
    loop: false,
    skillHost: true,
    agentDir: null,
    cliCommand: null,
    interactiveResumePrefix: null,
    inlineSkill: false,
    skillOpener: false,
    projectSkillDirs: freeze([]),
    readOnlyDeny: null,
    nativeAgent: null,
    wakeArgs: null,
  }),
});

/** Loop-capable actor kinds, in fixed preference order. */
export const LOOP_ACTOR_KINDS = freeze(
  Object.values(ACTOR_KIND_CATALOG)
    .filter((entry) => entry.loop)
    .map((entry) => entry.id),
);

/** Personal-assistant skill host targets (copy-only, never run the loop). */
export const SKILL_HOST_TARGETS = freeze(
  Object.values(ACTOR_KIND_CATALOG)
    .filter((entry) => entry.skillHost)
    .map((entry) => entry.id),
);

/**
 * Look up one descriptor by exact id, or `null` when absent.
 *
 * @param {unknown} kind
 */
export function actorKindDescriptor(kind) {
  if (typeof kind !== "string") return null;
  return Object.hasOwn(ACTOR_KIND_CATALOG, kind) ? ACTOR_KIND_CATALOG[kind] : null;
}

/** @param {unknown} kind */
export function isLoopActorKind(kind) {
  return actorKindDescriptor(kind)?.loop === true;
}

/** @param {unknown} kind */
export function isSkillHostTarget(kind) {
  return actorKindDescriptor(kind)?.skillHost === true;
}

/** Pipe-joined loop actor kinds for CLI usage and validation hints. */
export function loopActorKindPipe() {
  return LOOP_ACTOR_KINDS.join("|");
}

/** Loop actor kind -> home-relative config directory (`AGENT_DIRS`). */
export function agentDirs() {
  const out = {};
  for (const kind of LOOP_ACTOR_KINDS) {
    out[kind] = ACTOR_KIND_CATALOG[kind].agentDir;
  }
  return freeze(out);
}

/** Loop actor kind -> native agent definition `{ dir, ext }` for kinds that carry one. */
export function nativeAgentPaths() {
  const out = {};
  for (const kind of LOOP_ACTOR_KINDS) {
    const spec = ACTOR_KIND_CATALOG[kind].nativeAgent;
    if (spec !== null) out[kind] = spec;
  }
  return freeze(out);
}

/** Loop actor kind -> default CLI binary spawned when `--cli` is absent. */
export function kindCommands() {
  const out = {};
  for (const kind of LOOP_ACTOR_KINDS) {
    out[kind] = ACTOR_KIND_CATALOG[kind].cliCommand;
  }
  return freeze(out);
}

/** Loop actor kind -> read-only lane denied tools string for kinds that enforce one. */
export function readOnlyDeniedToolsTable() {
  const out = {};
  for (const kind of LOOP_ACTOR_KINDS) {
    const deny = ACTOR_KIND_CATALOG[kind].readOnlyDeny;
    if (deny !== null) out[kind] = deny.tools;
  }
  return freeze(out);
}

/** Loop actor kinds whose adapter loads the role skill at session open. */
export function inlineSkillKinds() {
  return freeze(
    LOOP_ACTOR_KINDS.filter((kind) => ACTOR_KIND_CATALOG[kind].inlineSkill === true),
  );
}

/** Loop actor kinds whose host expands a `/<skill>` opener message. */
export function skillOpenerKinds() {
  return freeze(
    LOOP_ACTOR_KINDS.filter((kind) => ACTOR_KIND_CATALOG[kind].skillOpener === true),
  );
}

/** Project-relative skill roots discovered by runtimes, deduplicated in catalog order. */
export function projectSkillRoots() {
  const seen = new Set();
  const out = [];
  for (const kind of LOOP_ACTOR_KINDS) {
    for (const dir of ACTOR_KIND_CATALOG[kind].projectSkillDirs) {
      if (seen.has(dir)) continue;
      seen.add(dir);
      out.push(dir);
    }
  }
  return freeze(out);
}

/** Loop actor kind -> copyable interactive resume command prefix. */
export function interactiveResumeCommands() {
  const out = {};
  for (const kind of LOOP_ACTOR_KINDS) {
    const prefix = ACTOR_KIND_CATALOG[kind].interactiveResumePrefix;
    if (prefix !== null) out[kind] = prefix;
  }
  return freeze(out);
}

/**
 * Headless single-turn wake or resume command for a loop-capable actor kind.
 *
 * @param {{actorKind?: string, prompt?: string, resumeSid?: string|null}} [input]
 * @returns {{command: string, args: string[]}}
 */
export function buildWakeCommand(input = {}) {
  const prompt = String(input.prompt ?? "");
  const resumeSid = input.resumeSid ?? null;
  const desc = actorKindDescriptor(input.actorKind);
  if (desc === null || !desc.loop || typeof desc.wakeArgs !== "function") {
    throw new DomainError(ERROR_CODE.VALIDATION_FAILED, {
      message: `unknown agent kind '${input.actorKind}'`,
      details: { field: "actorKind", value: input.actorKind },
      hint: { fix: `--actor-kind ${loopActorKindPipe()}` },
    });
  }
  return {
    command: desc.cliCommand,
    args: desc.wakeArgs(prompt, resumeSid),
  };
}
