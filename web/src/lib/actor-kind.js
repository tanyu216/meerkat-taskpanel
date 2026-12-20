/**
 * Reading an actor's kind.
 *
 * A kind is a **platform** (`claude`, `codex`, …), the word `human`, the board's
 * own `system`, or **nothing** (`null` — the reference recorded none). Since the server-side
 * `0023`, the kind lives on the *reference* (a card's `assignee_kind`, a
 * comment's `author_kind`) rather than on the person's registry row: one row per
 * person cannot hold "worked from `claude` on Tuesday, from `codex` on Friday".
 *
 * The design, though, asks two-valued questions, and both of its attributes are
 * **closed domains** (`DOMAINS` in `test/web/blocks.contract.mjs`, and the
 * stylesheet keys on them):
 *
 *   * `data-assignee-kind` is `agent | human` — the category, not the platform;
 *   * `data-agent-platform` is one of the host platforms the board gives a
 *     badge and a brand colour to.
 *
 * So neither may carry the kind verbatim. `kindLabel` answers the first by
 * **"is this *not* the human?"**, and `platformOfKind` answers the second by
 * naming the platform, or nothing when the kind does not name one the design has
 * a face for.
 *
 * It lives in `lib/`, not in the store, so the pure row builders
 * (`waiting-queue.js`, `activity-feed.js`) can read a kind without pulling Vue
 * into their unit tests.
 */

import { HUMAN_KIND } from "./board-enums.js";

/**
 * The platforms the design gives a badge and a colour to (`DOMAINS.PLATFORM`).
 * A kind is an *open* string on the wire — a kind may call itself anything — so
 * this is where the board decides which of them it can render, and anything else
 * leaves the badge **absent** rather than putting an unstyled value into a
 * closed attribute.
 *
 * The list carries the mainstream agent platforms the sidebar pre-styles: the
 * four original kinds plus the five the roster may name today. A platform is an
 * identity, not an install target — `cursor` here does not imply a cursor
 * installer.
 */
export const DESIGN_PLATFORMS = Object.freeze([
  "claude",
  "codex",
  "cursor",
  "opencode",
  "pi",
  "openclaw",
  "grok",
  "hermes",
  "gemini",
  "antigravity",
]);

const DESIGN_PLATFORM_SET = new Set(DESIGN_PLATFORMS);

/**
 * Is this actor anything other than the person?
 *
 * The rule is the schema's own: **`human` is the one reserved value, and
 * everything else is an agent** (`0018` dropped the enumeration for exactly that
 * reason). That includes the literal `agent` — a card that names an assignee and
 * no platform records `agent`, which is the *category*, and reading it as "not
 * an agent" would make every imported card a person's.
 *
 * `null`, `undefined` and `""` read as **not an agent**: nothing was recorded, and
 * the repo's prior is that a misread handle is the cheaper error — reading a
 * person as an agent opens the agent-only affordances, where reading an agent as
 * a person only costs a badge.
 *
 * @param {unknown} kind
 */
export function isAgentKind(kind) {
  const text = typeof kind === "string" ? kind.trim() : "";
  return text !== "" && text !== HUMAN_KIND;
}

/** The kind as `data-assignee-kind`'s two-valued domain. */
export function kindLabel(kind) {
  return isAgentKind(kind) ? "agent" : HUMAN_KIND;
}

/**
 * Is this actor the board itself?
 *
 * `system` is the board's own kind — the writes no agent and no person made
 * (epic rollup, the label GC, the loop's automation). It is a third *word* in
 * the drawer, not a third `data-assignee-kind`: an assignee is always a person
 * or an agent, and the closed two-valued attribute stays closed.
 *
 * @param {unknown} kind
 */
export function isSystemKind(kind) {
  return typeof kind === "string" && kind.trim().toLowerCase() === "system";
}

/**
 * The word a **comment's** meta line shows for its author.
 *
 * Three values, unlike `kindLabel`: the line states who wrote the comment, and
 * the board's own writes are neither a person's nor an agent's. It returns a
 * catalogue key suffix (`comment.<label>`), so the three translations live in
 * one place.
 *
 * @param {unknown} kind
 * @returns {"human"|"system"|"agent"}
 */
export function authorLabel(kind) {
  if (isSystemKind(kind)) return "system";
  return isAgentKind(kind) ? "agent" : HUMAN_KIND;
}

/**
 * The platform a kind names, or `null` when it names none the design can render.
 *
 * @param {unknown} kind
 */
export function platformOfKind(kind) {
  const text = typeof kind === "string" ? kind.trim() : "";
  return DESIGN_PLATFORM_SET.has(text) ? text : null;
}

/**
 * What a **card's** platform badge shows, from that card's own assignee
 * snapshot and nothing else.
 *
 * The card states what the card recorded at assignment time (`assignee.kind`,
 * the snapshot the wire projects from `tasks.assignee_kind`):
 *
 *   * `null` — a person's badge is hidden;
 *   * `{ platform }` — the platform the snapshot names;
 *   * `{ platform: null }` — the snapshot names no platform the design has a
 *     face for (the generic `agent` above all). The card badge says the generic
 *     marker; it never guesses.
 *
 * It deliberately takes **only** the kind: there is no handle to infer a
 * platform from. An assignee moves between platforms, and the snapshot is what
 * this card recorded — `platformForActor` below answers the roster's different
 * question ("who is this, today") and must not leak into the card.
 *
 * @param {unknown} kind
 * @returns {null | { platform: string|null }}
 */
export function cardBadgeOf(kind) {
  return isAgentKind(kind) ? { platform: platformOfKind(kind) } : null;
}

/**
 * The platform an **actor row** belongs to, from its kind or — for an agent
 * whose kind is only the generic `agent` — from a handle that names a platform.
 *
 * The board's actors are often written by automation that records the category
 * (`agent`) rather than the platform, so a roster of agents named `claude`,
 * `codex`, … would otherwise all fall into one anonymous row. The name fallback
 * is deliberately agent-only: a human who happens to be called `cursor` is a
 * person, and giving them an agent platform badge would be a lie the rest of the
 * UI (the badge, the colour) then repeats.
 *
 * @param {string|null|undefined} displayName
 * @param {unknown} kind
 * @returns {string|null}
 */
export function platformForActor(displayName, kind) {
  const fromKind = platformOfKind(kind);
  if (fromKind !== null) return fromKind;
  if (!isAgentKind(kind)) return null;
  const key = typeof displayName === "string" ? displayName.trim().toLowerCase() : "";
  return DESIGN_PLATFORM_SET.has(key) ? key : null;
}

/**
 * Extract a non-empty actor wire object (`{ id, display_name, kind }`), or `null`.
 *
 * @param {unknown} value
 * @returns {{ id?: string, display_name?: string, kind?: string|null } | null}
 */
function nonEmptyActor(value) {
  if (!value || typeof value !== "object") return null;
  const name = typeof value.display_name === "string" ? value.display_name.trim() : "";
  const id = typeof value.id === "string" ? value.id.trim() : "";
  return name !== "" || id !== "" ? value : null;
}

/** @param {{ id?: string, display_name?: string } | null} actor */
function actorDisplayName(actor) {
  if (!actor) return "";
  if (typeof actor.display_name === "string" && actor.display_name.trim() !== "") {
    return actor.display_name;
  }
  return typeof actor.id === "string" ? actor.id : "";
}

/**
 * Resolve the effective display actor for a task card: prefer `claimed_by_actor`
 * when claimed (carrying its claim-time agent platform), and fall back to
 * `assignee` when unclaimed.
 *
 * Single source of truth across Board cards, List view, Waiting view, Agents
 * view, and Review summaries so every surface agrees on who is currently
 * holding a card.
 *
 * @param {object|null|undefined} task
 * @returns {{
 *   actor: { id?: string, display_name?: string, kind?: string|null } | null,
 *   name: string,
 *   kind: string | null,
 *   kindLabel: "agent" | "human",
 *   badge: null | { platform: string | null },
 *   isAgent: boolean,
 *   claimed: boolean,
 *   assigneeName: string,
 * }}
 */
export function displayActorOf(task) {
  const claimedActor = nonEmptyActor(task?.claimed_by_actor);
  const assigneeActor = nonEmptyActor(task?.assignee);
  const claimed = claimedActor !== null;
  const actor = claimed ? claimedActor : assigneeActor;
  const name = actorDisplayName(actor);
  const kind = typeof actor?.kind === "string" && actor.kind.trim() !== "" ? actor.kind.trim() : null;
  const badge = cardBadgeOf(kind);
  return {
    actor,
    name,
    kind,
    kindLabel: kindLabel(kind),
    badge,
    isAgent: badge !== null,
    claimed,
    assigneeName: actorDisplayName(assigneeActor),
  };
}

/**
 * Native `title` tooltip preserving claimer / original assignee provenance for
 * scrollable card and list cells (TP-0787: native `title`, never CSS `.tooltip`).
 *
 * @param {ReturnType<typeof displayActorOf>|null|undefined} display
 * @param {(key: string, ...args: unknown[]) => string} t
 * @returns {string}
 */
export function ownerTooltipText(display, t) {
  if (!display || !display.name) return "";
  const label = display.badge?.platform ? `${display.name} (${display.badge.platform})` : display.name;
  if (display.claimed) {
    const claimedText = t("owner.claimedBy", label);
    if (display.assigneeName && display.assigneeName !== display.name) {
      return `${claimedText} · ${t("owner.originallyAssigned", display.assigneeName)}`;
    }
    return claimedText;
  }
  return t("owner.assignedTo", label);
}
