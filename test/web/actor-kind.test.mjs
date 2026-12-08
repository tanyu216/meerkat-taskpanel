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
  isAgentKind,
  isSystemKind,
  kindLabel,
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
