/**
 * The command registry — the single list of what `taskctl` can do.
 *
 * `argv.mjs` validates against it, `usage.mjs` prints it, and `index.mjs`
 * dispatches through it. Adding a command means adding an entry here and
 * nothing else, which is what keeps `--help` honest.
 *
 * The groups are the card's vocabulary (§A1): `project`, `issue`, `comment`,
 * `relation`, `attachment`, `session`, `actors`, `labels`, `report`,
 * `export`, `token`, plus `sla` — the board's computed SLA read, which is also
 * the patrol pass's transport. `attachment` is T-20261014-212017-4's: the drawer's file
 * surface needed a writer, and the CLI is the board's second front door.
 * Note what is *not* here: `actors add`, `actors rm`, `actors rename`.
 * The dictionary has no management surface by design, so those are not "not
 * implemented" — they are not commands.
 */

import { GLOBAL_FLAGS } from "../argv.mjs";
import { COMMANDS as attachmentCommands } from "./attachment.mjs";
import { COMMANDS as boardCommands } from "./board.mjs";
import { COMMANDS as commentCommands } from "./comment.mjs";
import { COMMANDS as actorCommands } from "./dict.mjs";
import { COMMANDS as eventCommands } from "./events.mjs";
import { COMMANDS as exportCommands } from "./export.mjs";
import { COMMANDS as intakeCommands } from "./intake.mjs";
import { COMMANDS as issueCommands } from "./issue.mjs";
import { COMMANDS as labelCommands } from "./labels.mjs";
import { COMMANDS as llmCommands } from "./llm.mjs";
import { COMMANDS as loopCommands } from "./loop.mjs";
import { COMMANDS as projectCommands } from "./project.mjs";
import { COMMANDS as relationCommands } from "./relation.mjs";
import { COMMANDS as reportCommands } from "./report.mjs";
import { COMMANDS as roleCommands } from "./role.mjs";
import { COMMANDS as sessionCommands } from "./session.mjs";
import { COMMANDS as skillCommands } from "./skill.mjs";
import { COMMANDS as slaCommands } from "./sla.mjs";
import { COMMANDS as supplementCommands, TOP_LEVEL_COMMANDS as steerCommands } from "./supplement.mjs";
import { COMMANDS as tokenCommands } from "./token.mjs";
import { COMMANDS as worktreeCommands } from "./worktree.mjs";

export const groups = Object.freeze([
  { name: "project", summary: "Projects and their metadata.", commands: projectCommands },
  { name: "issue", summary: "Tasks: create, move, deliver.", commands: issueCommands },
  { name: "comment", summary: "The append-only discussion trail.", commands: commentCommands },
  { name: "relation", summary: "Parent/child, blocks, related.", commands: relationCommands },
  { name: "intake", summary: "Free-text work requests: submit, read, settle.", commands: intakeCommands },
  { name: "attachment", summary: "A card's files: add, list, download, remove.", commands: attachmentCommands },
  { name: "session", summary: "Agent sessions per task.", commands: sessionCommands },
  { name: "supplement", summary: "Mid-run steering supplements and delivery receipts.", commands: supplementCommands },
  { name: "actors", summary: "Read-only dictionary of actors (assignees and reporters).", commands: actorCommands },
  { name: "labels", summary: "Read-only registry of labels.", commands: labelCommands },
  { name: "report", summary: "Write reports; generate templates.", commands: reportCommands },
  {
    name: "export",
    summary: "Cards as markdown.",
    commands: exportCommands,
    // `taskctl export --md --out cards` (the card's spelling) is the same thing
    // as `taskctl export md --out cards`. The default only applies when the
    // caller passed a flag the command owns — bare `taskctl export` still prints
    // help rather than writing files into the current directory.
    defaultCommand: "md",
  },
  { name: "token", summary: "The board's access token.", commands: tokenCommands },
  { name: "sla", summary: "The board's computed SLA rows (read-only).", commands: slaCommands },
  {
    name: "events",
    summary: "The board's live activity stream (read-only, NDJSON).",
    commands: eventCommands,
  },
  {
    name: "role",
    summary: "The local role catalog the supervisor discovers (never board state).",
    commands: roleCommands,
  },
  {
    name: "skill",
    summary: "The local foreign-skill origin ledger (never board state).",
    commands: skillCommands,
  },
  {
    name: "worktree",
    summary: "Session worktrees: create, inspect, leave and sweep (local, never board state).",
    commands: worktreeCommands,
  },
  {
    name: "llm",
    summary: "LLM routing rules and per-platform model catalog.",
    commands: llmCommands,
  },
]);

/**
 * Commands that are one word, not `group command`.
 *
 * `board` belongs here because it reads the *client's* view of the board (the
 * runtime pointer) without talking to it — there is no group it would honestly
 * sit inside, and inventing one (`taskd`) would name the server process for a
 * read the server never sees.
 *
 * The loop's ten verbs are here for the same reason after the flattening: they
 * were a `loop` group with no second caller, sat beside the board read, and each
 * is a subject of its own (`patrol`, `workflow`, `poll`, …). `loop` itself stays
 * a command — it is the one word covering supervisor, pool, subscriber and
 * units — and reads the loop's runtime verdict. The parser matches this list
 * before `groups`, so a name may not appear in both; the registry test pins that.
 */
export const topLevel = Object.freeze([...boardCommands, ...loopCommands, ...steerCommands]);

export const registry = Object.freeze({ globals: GLOBAL_FLAGS, groups, topLevel });

/**
 * Every registered command, flattened — what the registry/help tests walk.
 *
 * A top-level command carries `group: null`. `commandPath` is how help and flag
 * checks spell either shape as one string.
 */
export function allCommands() {
  return [
    ...topLevel.map((command) => ({ group: null, command })),
    ...groups.flatMap((group) => group.commands.map((command) => ({ group, command }))),
  ];
}

/** `taskctl board` / `taskctl issue get` — the spelling shared by both shapes. */
export function commandPath(group, command) {
  return group === null ? command.name : `${group.name} ${command.name}`;
}
