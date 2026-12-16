/**
 * The lane → tool surface: one source for the session adapters and the installer.
 *
 * Worker lanes run with every tool, so they pass no tool list at all. The
 * director and reviewer lanes are read-only: their write tools are denied, and
 * that one deny list is rendered both into the adapters' argv and into the
 * generated native agent definitions.
 *
 * The kind names match the adapters' actor kinds. Node builtins only; this file
 * must not import from `src/orchestrator`.
 */

import { actorKindDescriptor, readOnlyDeniedToolsTable } from "./actor-kinds.mjs";

/** The lanes that may not write. Every other lane passes no tool list at all. */
export const READ_ONLY_LANES = Object.freeze(["director", "reviewer"]);

/** The write tools each actor kind can deny. */
export const READ_ONLY_DENIED_TOOLS = readOnlyDeniedToolsTable();

/**
 * Whether a lane is read-only.
 *
 * @param {string} [lane]
 * @returns {boolean}
 */
export function isReadOnlyLane(lane) {
  return READ_ONLY_LANES.includes(String(lane ?? ""));
}

/**
 * A read-only lane's deny list for one actor kind, or `null` when the lane may
 * write or the kind has no per-role tool surface (Codex, and any future kind
 * that cannot enforce one).
 *
 * @param {string} [lane]
 * @param {string} kind
 * @returns {string|null}
 */
export function readOnlyDeniedTools(lane, kind) {
  if (!isReadOnlyLane(lane)) return null;
  return READ_ONLY_DENIED_TOOLS[kind] ?? null;
}

/**
 * The native agent definition's tool lines for a lane. A full lane adds none:
 * omitting `tools` is what makes Claude and Pi inherit their whole tool pool.
 * A read-only lane carries a deny line instead of an allowlist.
 *
 * @param {string} [lane]
 * @param {string} kind
 * @returns {string[]}
 */
export function nativeAgentToolLines(lane, kind) {
  if (!isReadOnlyLane(lane)) return [];
  const deny = actorKindDescriptor(kind)?.readOnlyDeny ?? null;
  if (deny === null || !deny.nativeFrontmatterKey) return [];
  return [`${deny.nativeFrontmatterKey}: ${deny.tools}`];
}

/**
 * The board surface of a restricted lane: the `taskctl` command paths the lane
 * may run, as `commandPath` spells them (`issue get`, `comment add`). A lane
 * absent here has no board gate — the worker's surface is the whole board and a
 * human terminal carries no lane identity at all.
 *
 * The director's entry is the decision whitelist (TP-0594): the reads its
 * decisions gather facts from and the writes its five decisions need — create
 * and seed a card, record the decision, move the card (release to `todo`,
 * escalate to `awaiting`), route it, mark the round, append a criterion. The
 * work verbs stay off it: a claim, a delivery, a heartbeat are a card lane's
 * life, and the machine-map and role-catalog writes are the loop's and the
 * installer's. It is fail-closed — a command the decisions start needing is
 * *added here*, and until then the lane's refusal says so.
 *
 * The lane identity rides the session environment (`TASKCTL_LANE`, pinned at
 * spawn like `TASKCTL_AGENT` in TP-0567); the CLI front door reads it.
 */
export const LANE_BOARD_VERBS = Object.freeze({
  director: Object.freeze([
    // reads — the decision's facts
    "issue get",
    "issue list",
    "comment list",
    "relation list",
    "intake get",
    "intake list",
    "project dir",
    "role list",
    "supplement list",
    "supplement get",
    // writes — the decision and the release
    "issue create",
    "issue update",
    "issue meta",
    "issue move",
    "issue assign",
    "comment add",
    "relation add",
    "intake complete",
    "intake fail",
    "steer",
  ]),
});

/**
 * A lane's board surface, or `null` when the lane has none (unrestricted).
 *
 * @param {string} [lane]
 * @returns {ReadonlyArray<string>|null}
 */
export function laneBoardVerbs(lane) {
  return LANE_BOARD_VERBS[String(lane ?? "")] ?? null;
}
