/**
 * The Live marker — one badge, two seats.
 *
 * A card whose `live_session` is true has a conversation running on it. TP-0260
 * put the marker (`Live` plus a green dot) in the board card's foot; this file
 * owns its second seat — the drawer head, ahead of every other badge — and the
 * dot's motion.
 *
 * The mark is **one component, not two**: both seats wear `.td-card-live` and
 * the dot `.td-card-live-dot`, so a change to the badge's face or its animation
 * cannot reach one seat and miss the other. The rendered hooks themselves are
 * the browser layer's job (`web/scripts/dom-smoke.mjs`); this is the half a lane
 * can prove from source, before `web/dist` exists (same precedent as
 * `test/web/kind-badge.test.mjs`).
 *
 * The dot is solid and still; a ring of its own colour leaves it, growing
 * outward and fading. Neither the dot nor its box moves, so the card foot and
 * the head row never reflow. `prefers-reduced-motion` states the resting face.
 */

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, it } from "node:test";

import { CATALOGUE } from "../../web/src/i18n/catalogue.mjs";
import { EXTRA } from "../../web/src/i18n/extra.mjs";
import { readAllStyles } from "./support/read-styles.mjs";

const SRC = resolve(dirname(fileURLToPath(import.meta.url)), "../../web/src");
const CARD = readFileSync(resolve(SRC, "components/board/Card.vue"), "utf8");
const DRAWER = readFileSync(resolve(SRC, "components/detail/DetailHeader.vue"), "utf8");
const CSS = readAllStyles();

/** The body of the first CSS block whose prelude starts with `marker`. */
function blockAt(source, marker) {
  const start = source.indexOf(marker);
  if (start === -1) return null;
  const open = source.indexOf("{", start + marker.length);
  if (open === -1) return null;
  let depth = 0;
  for (let index = open; index < source.length; index += 1) {
    if (source[index] === "{") depth += 1;
    else if (source[index] === "}") {
      depth -= 1;
      if (depth === 0) return source.slice(open + 1, index);
    }
  }
  return null;
}

/** The opening tag that carries `attribute`, wherever it is in `markup`. */
function tagCarrying(markup, attribute) {
  const pattern = new RegExp(`<span\\b[^>]*\\b${attribute}(?=[\\s>])[^>]*>`, "s");
  return markup.match(pattern)?.[0] ?? "";
}

/** True when `key` resolves in `language` from either table (extra first). */
function hasCopy(language, key) {
  return (
    Object.prototype.hasOwnProperty.call(EXTRA[language] ?? {}, key) ||
    Object.prototype.hasOwnProperty.call(CATALOGUE[language] ?? {}, key)
  );
}

const CARD_BADGE = tagCarrying(CARD, "data-card-live");
const DRAWER_BADGE = tagCarrying(DRAWER, "data-detail-live");

describe("web · the Live marker", () => {
  it("draws the same badge on the board card and in the drawer head", () => {
    for (const [seat, tag] of [
      ["Card.vue", CARD_BADGE],
      ["DetailHeader.vue", DRAWER_BADGE],
    ]) {
      assert.ok(tag, `${seat} carries no badge span`);
      assert.match(tag, /\bclass="[^"]*\btd-card-live\b[^"]*"/, `${seat}'s badge must wear .td-card-live`);
      assert.match(tag, /role="status"/, `${seat}'s badge states its role`);
      assert.match(tag, /:aria-label="\$t\('card\.live'\)"/, `${seat}'s badge carries the translated name`);
    }

    // The dot and the word are the two halves of one mark: the dot is
    // decorative (colour is never the only signal), the word is the product
    // term and stays `Live` in every language.
    assert.match(CARD, /<span class="td-card-live-dot" data-card-live-dot aria-hidden="true"><\/span>/);
    assert.match(CARD, /<span data-card-live-label>Live<\/span>/);
    assert.match(DRAWER, /<span class="td-card-live-dot" data-detail-live-dot aria-hidden="true"><\/span>/);
    assert.match(DRAWER, /<span data-detail-live-label>Live<\/span>/);

    for (const language of ["en", "zh"]) {
      assert.ok(hasCopy(language, "card.live"), `card.live is missing from ${language}`);
    }
  });

  it("puts the drawer's badge in the head, ahead of every other badge", () => {
    const headStart = DRAWER.indexOf('<header v-else class="td-drawer-head');
    assert.ok(headStart > -1, "the drawer's real head is gone");
    const headEnd = DRAWER.indexOf("</header>", headStart);
    const head = DRAWER.slice(headStart, headEnd);

    const status = head.indexOf("data-detail-status-chip");
    const live = head.indexOf("data-detail-live");
    const kind = head.indexOf("data-detail-kind");
    const readonly = head.indexOf("data-detail-readonly");
    assert.ok(
      status > -1 && live > -1 && kind > -1 && readonly > -1,
      "the head lost one of status / live / kind / readonly",
    );
    assert.ok(live < status, "the Live badge must precede the status chip");
    assert.ok(live < kind, "the Live badge must precede the kind badge");
    assert.ok(live < readonly, "the Live badge must precede the read-only badge");
  });

  it("shows the drawer's badge only while the card's conversation runs", () => {
    assert.ok(DRAWER_BADGE, "DetailHeader.vue carries no [data-detail-live] badge");
    assert.match(
      DRAWER_BADGE,
      /v-if="[^"]*live_session/,
      "the badge is gated on the derived `live_session` field, not on status or a claim",
    );
  });

  it("ripples: the solid dot keeps its seat and a ring leaves it", () => {
    const dot = blockAt(CSS, ".td-card-live-dot");
    assert.ok(dot, "web/src/styles/ lost the .td-card-live-dot rule");
    // The dot is the anchor: it must not animate or move.
    assert.doesNotMatch(dot, /animation:/, "the dot itself must stay still");

    const ring = blockAt(CSS, ".td-card-live-dot::after");
    assert.ok(ring, "web/src/styles/ declares no ::after on the live dot — that is the wave");
    const name = ring.match(/animation:\s*([A-Za-z0-9_-]+)/)?.[1];
    assert.ok(name, "the ring declares no animation");
    assert.match(ring, /animation:[^;]*\binfinite\b/, "the wave must loop");
    assert.match(ring, /border:[^;]*currentColor/, "the ring's colour is the dot's own, never a literal");

    const keyframes = blockAt(CSS, `@keyframes ${name}`);
    assert.ok(keyframes, `web/src/styles/ declares no @keyframes ${name}`);
    // Scale out and fade: both interpolate on the compositor. A box-shadow
    // whose colour came from color-mix() was measured NOT to interpolate in
    // Chromium (it jumped to the transparent end frame and looked static).
    assert.match(keyframes, /transform:\s*scale\(/, "the ring must grow");
    assert.match(keyframes, /opacity:/, "the ring must fade as it travels");
    assert.doesNotMatch(keyframes, /box-shadow:/, "a box-shadow ring does not interpolate — do not go back to it");
  });

  it("rests under prefers-reduced-motion", () => {
    const reduced = blockAt(CSS, "@media (prefers-reduced-motion: reduce)");
    assert.ok(reduced, "web/src/styles/ declares no reduced-motion face");
    assert.match(
      reduced,
      /\.td-card-live-dot::after\s*\{[^}]*animation:\s*none/,
      "the wave must stop when motion is reduced",
    );
  });
});
