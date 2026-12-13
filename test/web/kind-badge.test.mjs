/**
 * TP-0259 — the kind badge on every board card, its drawer word and the
 * drawer's reopen button.
 *
 * The board's `.td-card-top` used to draw a kind chip for every kind **except**
 * `task` (TP-0234), so an ordinary card never said what it was. This card
 * reverses that exemption: every card states its kind in words, the evolution
 * container keeps its glyph, and the drawer's `data-detail-kind` speaks the
 * catalogue's capitalised word rather than a raw value.
 *
 * Static text reading plus the real lookup table — no browser, no build, so it
 * runs in the container. The rendered hooks themselves are the browser leg's job
 * (`web/scripts/dom-smoke.mjs`, run by `test/web/blocks.dom.test.mjs`); this file
 * is the half a lane can prove before a `web/dist` exists. Same precedent as
 * `test/web/side-rail-short-code.test.mjs`.
 *
 * The reopen half: the control is implementation-only (the prototype's terminal
 * drawer offers no action), and it used to wear the kind badge's own class list,
 * so a button and a marker were indistinguishable. TP-0259 gives it a real
 * button appearance while keeping the hook, `aria-expanded`, the terminal-card
 * hidden condition and the >= 8-character reason flow.
 */

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, it } from "node:test";

import { CATALOGUE } from "../../web/src/i18n/catalogue.mjs";
import { EXTRA } from "../../web/src/i18n/extra.mjs";
import { resolveText } from "../../web/src/i18n/messages.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const SRC = resolve(HERE, "../../web/src");

const CARD = readFileSync(resolve(SRC, "components/board/Card.vue"), "utf8");
const HEADER = readFileSync(resolve(SRC, "components/detail/DetailHeader.vue"), "utf8");
const DRAWER = readFileSync(resolve(SRC, "components/detail/DetailDrawer.vue"), "utf8");

/** The card's kind chip span — the one `span` wearing the `td-kind` class. */
const chipTag = CARD.match(/<span\b[^>]*\bclass="[^"]*\btd-kind\b[^"]*"[^>]*>/)?.[0] ?? "";

/** The drawer's reopen button opening tag. */
const reopenTag = HEADER.match(/<button\b[^>]*\bdata-detail-reopen\b[^>]*>/)?.[0] ?? "";

/** True when `key` resolves in `language` from either table (extra first). */
function hasCopy(language, key) {
  return (
    Object.prototype.hasOwnProperty.call(EXTRA[language] ?? {}, key) ||
    Object.prototype.hasOwnProperty.call(CATALOGUE[language] ?? {}, key)
  );
}

const KINDS = ["task", "epic", "evolution", "review"];
const EN_WORDS = { task: "Task", epic: "Epic", evolution: "Evolution", review: "Review" };

describe("web · TP-0259 — every card states its kind", () => {
  it("renders the kind chip unconditionally (no task exemption)", () => {
    assert.ok(chipTag, "Card.vue no longer carries a `span.td-kind` chip");
    assert.doesNotMatch(
      chipTag,
      /\bv-if\b/,
      "the chip is conditional again — every card must draw its kind word",
    );
    assert.doesNotMatch(
      CARD,
      /kind\s*!==\s*['"]task['"]/,
      "Card.vue still exempts `task` from the kind chip",
    );
    assert.match(chipTag, /:data-kind="kind"/, "the chip must carry the stored kind on `data-kind`");
  });

  it("reads every word from the catalogue and keeps the evolution glyph", () => {
    assert.match(
      CARD,
      /\{\{\s*\$t\(`kind\.\$\{kind\}`\)\s*\}\}/,
      "the chip's word must be the catalogue's `kind.<kind>`",
    );
    const glyph = CARD.match(/<svg\b[^>]*\btd-kind-glyph\b[^>]*>/)?.[0] ?? "";
    assert.match(glyph, /v-if="isEvolutionCard"/, "the glyph is the evolution container's alone");
  });

  it("names all four kinds in English and keeps en/zh parity", () => {
    for (const kind of KINDS) {
      const key = `kind.${kind}`;
      assert.ok(hasCopy("en", key), `the en catalogue is missing ${key}`);
      assert.ok(hasCopy("zh", key), `the zh catalogue is missing ${key}`);
      assert.equal(resolveText("en", key), EN_WORDS[kind], `en ${key} does not read ${EN_WORDS[kind]}`);
    }
  });
});

describe("web · TP-0259 — the drawer's kind word", () => {
  it("draws the chip for every kind, task included (no task exemption)", () => {
    const drawerChip = HEADER.match(/<span\b[^>]*\bdata-detail-kind(?=[\s>])[^>]*>/s)?.[0] ?? "";
    assert.ok(drawerChip, "DetailHeader.vue no longer carries a [data-detail-kind] chip");
    assert.doesNotMatch(
      drawerChip,
      /:hidden="kindValue === 'task'"|(?<!\S)hidden(?=[\s>])/,
      "the drawer still exempts `task` from the kind chip",
    );
  });

  it("resolves the capitalised Epic, never the raw lowercase value", () => {
    assert.equal(resolveText("en", "kind.epic"), "Epic");
    assert.match(
      HEADER,
      /\{\{\s*\$t\(`kind\.\$\{kindValue\}`\)\s*\}\}/,
      "the drawer's [data-detail-kind-label] must read the catalogue, not the stored value",
    );
  });
});

describe("web · TP-0259 — the reopen control is a button, not a badge", () => {
  it("drops the badge look and keeps a real button appearance", () => {
    assert.ok(reopenTag, "DetailHeader.vue no longer carries [data-detail-reopen]");
    for (const cls of ["badge", "badge-sm", "td-chip"]) {
      assert.doesNotMatch(
        reopenTag,
        new RegExp(`\\b${cls}\\b`),
        `[data-detail-reopen] still wears the badge class \`${cls}\``,
      );
    }
    assert.match(reopenTag, /\bbtn\b/, "[data-detail-reopen] must wear a button class");
    assert.match(reopenTag, /\bbtn-sm\b/, "[data-detail-reopen] must keep the head row's compact size");
    assert.match(reopenTag, /type="button"/);
  });

  it("keeps the hook, the expansion state and the terminal-only condition", () => {
    assert.match(reopenTag, /data-detail-reopen\b/);
    assert.match(reopenTag, /:aria-expanded="reopenOpen \? 'true' : 'false'"/);
    assert.match(reopenTag, /:hidden="!\(readonly && open\)"/);
    assert.match(reopenTag, /@click="openReopen"/);
  });

  it("keeps the >= 8-character reason flow", () => {
    const detailStore = readFileSync(
      new URL("../../web/src/stores/detail.js", import.meta.url),
      "utf8",
    );
    assert.match(
      detailStore,
      /reopenReady\s*=\s*computed\(\(\)\s*=>\s*reopenReason\.value\.trim\(\)\.length\s*>=\s*8\)/,
      "the reopen readiness must still require a reason of at least 8 characters",
    );
    assert.match(
      DRAWER,
      /:disabled="!reopenReady \|\| reopenBusy"/,
      "the confirm stays disabled until the reason is long enough",
    );
  });
});
