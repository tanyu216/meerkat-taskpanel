/**
 * Reading an actor's platform (`web/src/lib/actor-kind.js`).
 *
 * Two rules are worth pinning here, because both are new with the nine-platform
 * roster and both are easy to get subtly wrong:
 *
 *   * a platform **kind** is an agent, and `platformOfKind` returns it;
 *   * a **name** that happens to be a platform slug is an agent's platform only
 *     when the actor is an agent — a human called `cursor` must not wear a
 *     platform badge.
 */

import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
  LOOP_ACTOR_KINDS,
} from "../../src/foundation/actor-kinds.mjs";
import {
  DESIGN_PLATFORMS,
  authorLabel,
  cardBadgeOf,
  displayActorOf,
  isAgentKind,
  isSystemKind,
  kindLabel,
  ownerTooltipText,
  platformForActor,
  platformOfKind,
} from "../../web/src/lib/actor-kind.js";

const PLATFORMS = ["claude", "codex", "cursor", "opencode", "pi", "openclaw", "grok", "hermes", "gemini", "antigravity"];

describe("DESIGN_PLATFORMS", () => {
  it("names the ten platforms the board gives a badge and a colour to", () => {
    assert.deepEqual([...DESIGN_PLATFORMS], PLATFORMS);
  });

  it("covers every loop actor kind plus openclaw from foundation/actor-kinds", () => {
    for (const kind of [...LOOP_ACTOR_KINDS, "openclaw"]) {
      assert.ok(DESIGN_PLATFORMS.includes(kind), `DESIGN_PLATFORMS missing ${kind}`);
    }
  });
});

describe("platformOfKind", () => {
  it("returns every platform, and nothing for the generic kinds", () => {
    for (const platform of PLATFORMS) {
      assert.equal(platformOfKind(platform), platform);
      assert.equal(kindLabel(platform), "agent");
      assert.equal(isAgentKind(platform), true);
    }
    for (const kind of ["agent", "human", "unknown", "", null, undefined]) assert.equal(platformOfKind(kind), null);
  });
});

describe("cardBadgeOf — a card badge reads the card's own snapshot", () => {
  it("states the platform the snapshot names", () => {
    for (const platform of PLATFORMS) {
      assert.deepEqual(cardBadgeOf(platform), { platform });
    }
  });

  it("falls back to the generic marker when the snapshot names no platform", () => {
    // `agent` is the 96% case on the live board: the assignment recorded the
    // category, not the platform. Any other kind the design has no face for
    // reads the same — the badge never guesses a platform.
    for (const kind of ["agent", "unknown", "worker", "  agent  "]) {
      assert.deepEqual(cardBadgeOf(kind), { platform: null });
    }
  });

  it("hides the badge for a person", () => {
    for (const kind of ["human", "", " ", null, undefined]) assert.equal(cardBadgeOf(kind), null);
  });

  it("takes only the kind: there is no name argument to infer a platform from", () => {
    // The signature is the guarantee. An assignee who moves between platforms
    // must not repaint cards assigned earlier, and the roster's identity
    // projection (`platformForActor`, below) is a different question.
    assert.equal(cardBadgeOf.length, 1);
    assert.deepEqual(cardBadgeOf("agent"), { platform: null });
  });
});

describe("the author word a comment's meta line shows", () => {
  it("names the board's own writes `system`, not an agent's and not a person's", () => {
    assert.equal(isSystemKind("system"), true);
    assert.equal(isSystemKind(" System "), true);
    assert.equal(isSystemKind("claude"), false);
    assert.equal(isSystemKind(null), false);

    assert.equal(authorLabel("system"), "system");
    assert.equal(authorLabel("claude"), "agent");
    assert.equal(authorLabel("agent"), "agent");
    assert.equal(authorLabel("human"), "human");
    // Nothing recorded reads as a person's, the repo's long-standing prior.
    assert.equal(authorLabel(null), "human");
    assert.equal(authorLabel(""), "human");

    // The assignee domain stays two-valued: `system` is a writer, not an assignee.
    assert.equal(kindLabel("system"), "agent");
  });
});

describe("platformForActor", () => {
  it("prefers the kind when it names a platform", () => {
    assert.equal(platformForActor("linus", "claude"), "claude");
    assert.equal(platformForActor("gemini", "codex"), "codex");
  });

  it("falls back to a platform-shaped name for an agent-kind actor", () => {
    assert.equal(platformForActor("Gemini", "agent"), "gemini");
    assert.equal(platformForActor(" cursor ", "agent"), "cursor");
    assert.equal(platformForActor("linus", "agent"), null);
  });

  it("never gives a human a platform, even one named after a platform", () => {
    assert.equal(platformForActor("cursor", "human"), null);
    assert.equal(platformForActor("linus", ""), null);
  });
});

describe("displayActorOf — prefers claimed_by_actor over assignee", () => {
  it("returns claimed_by_actor with its claim-time platform when claimed", () => {
    const task = {
      assignee: { id: "a1", display_name: "Developer", kind: "agent" },
      claimed_by_actor: { id: "a2", display_name: "linus", kind: "antigravity" },
    };
    assert.deepEqual(displayActorOf(task), {
      actor: task.claimed_by_actor,
      name: "linus",
      kind: "antigravity",
      kindLabel: "agent",
      badge: { platform: "antigravity" },
      isAgent: true,
      claimed: true,
      assigneeName: "Developer",
    });
  });

  it("reads a human claimer as human with no agent badge even when assignee was an agent", () => {
    const task = {
      assignee: { id: "a1", display_name: "Developer", kind: "claude" },
      claimed_by_actor: { id: "h1", display_name: "Terry", kind: "human" },
    };
    const info = displayActorOf(task);
    assert.equal(info.claimed, true);
    assert.equal(info.name, "Terry");
    assert.equal(info.kindLabel, "human");
    assert.equal(info.isAgent, false);
    assert.equal(info.badge, null);
    assert.equal(info.assigneeName, "Developer");
  });

  it("falls back to assignee when unclaimed or claimed_by_actor is null", () => {
    const task = {
      assignee: { id: "a1", display_name: "Developer", kind: "codex" },
      claimed_by_actor: null,
    };
    assert.deepEqual(displayActorOf(task), {
      actor: task.assignee,
      name: "Developer",
      kind: "codex",
      kindLabel: "agent",
      badge: { platform: "codex" },
      isAgent: true,
      claimed: false,
      assigneeName: "Developer",
    });
  });

  it("handles generic agent kind, human assignee, and nullish tasks safely", () => {
    const generic = displayActorOf({ assignee: { id: "a4", display_name: "assistant", kind: "agent" } });
    assert.equal(generic.claimed, false);
    assert.equal(generic.isAgent, true);
    assert.deepEqual(generic.badge, { platform: null });

    const human = displayActorOf({ assignee: { id: "h1", display_name: "Terry", kind: "human" } });
    assert.equal(human.claimed, false);
    assert.equal(human.isAgent, false);
    assert.equal(human.badge, null);
    assert.equal(human.kindLabel, "human");

    const empty = displayActorOf(null);
    assert.equal(empty.name, "");
    assert.equal(empty.claimed, false);
    assert.equal(empty.isAgent, false);
    assert.equal(empty.badge, null);
    assert.equal(empty.kindLabel, "human");
    assert.equal(empty.assigneeName, "");
  });
});

describe("ownerTooltipText — preserves claimer and original assignee provenance", () => {
  const EN = {
    "owner.claimedBy": "Claimed by %s",
    "owner.assignedTo": "Assigned to %s",
    "owner.originallyAssigned": "Assigned to %s",
  };
  const ZH = {
    "owner.claimedBy": "认领者：%s",
    "owner.assignedTo": "指派给：%s",
    "owner.originallyAssigned": "原指派：%s",
  };
  const makeT = (table) => (key, ...args) => {
    let out = table[key] ?? key;
    for (const arg of args) out = out.replace("%s", String(arg));
    return out;
  };
  const tEn = makeT(EN);
  const tZh = makeT(ZH);

  it("shows claimer + platform and omits duplicate assignee when names match", () => {
    const display = displayActorOf({
      assignee: { display_name: "Developer", kind: "agent" },
      claimed_by_actor: { display_name: "Developer", kind: "antigravity" },
    });
    assert.equal(ownerTooltipText(display, tEn), "Claimed by Developer (antigravity)");
    assert.equal(ownerTooltipText(display, tZh), "认领者：Developer (antigravity)");
  });

  it("includes original assignee provenance when claimer differs from assignee", () => {
    const display = displayActorOf({
      assignee: { display_name: "Developer", kind: "agent" },
      claimed_by_actor: { display_name: "linus", kind: "claude" },
    });
    assert.equal(ownerTooltipText(display, tEn), "Claimed by linus (claude) · Assigned to Developer");
    assert.equal(ownerTooltipText(display, tZh), "认领者：linus (claude) · 原指派：Developer");
  });

  it("shows assigned provenance when unclaimed and empty string when unassigned", () => {
    const agent = displayActorOf({ assignee: { display_name: "jobs", kind: "codex" } });
    assert.equal(ownerTooltipText(agent, tEn), "Assigned to jobs (codex)");
    assert.equal(ownerTooltipText(agent, tZh), "指派给：jobs (codex)");

    const human = displayActorOf({ assignee: { display_name: "Terry", kind: "human" } });
    assert.equal(ownerTooltipText(human, tEn), "Assigned to Terry");

    assert.equal(ownerTooltipText(displayActorOf(null), tEn), "");
  });
});
