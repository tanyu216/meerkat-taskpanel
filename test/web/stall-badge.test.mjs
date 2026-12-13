/**
 * The stall watchdog's drawer marker — source half.
 *
 * TP-0392: the loop writes `meta.stall`, the wire projects `task.stall`, and
 * the drawer shows the reason, the paths and the next step. The rendered hooks
 * are the browser layer's job (`web/scripts/dom-smoke.mjs`); this file owns the
 * half a lane can prove before `web/dist` exists (same precedent as
 * `test/web/live-badge.test.mjs`): the two hooks exist, are gated on the same
 * field, and the reason vocabulary has copy in both languages.
 */

import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, it } from "node:test";

import { EXTRA } from "../../web/src/i18n/extra.mjs";
import { readAllStyles } from "./support/read-styles.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(HERE, "../..");
const SRC = resolve(ROOT, "web/src");
const HEADER = readFileSync(resolve(SRC, "components/detail/DetailHeader.vue"), "utf8");
const DETAILS_TAB = readFileSync(resolve(SRC, "components/detail/DetailDetailsTab.vue"), "utf8");
const CSS = readAllStyles();
const SMOKE = readFileSync(resolve(ROOT, "web/scripts/dom-smoke.mjs"), "utf8");
// `design/` is excluded from the container image (`.dockerignore`): the design
// record is host-only, like every other design-derived check. The contract half
// of this file runs in both trees, so this reads "" where the record is absent
// and the one test that needs it says so instead of failing the file (the
// "absent source ⇒ skip with a reason" precedent, `test/design/**`).
const BLOCKS = existsSync(resolve(ROOT, "design/BLOCKS.md"))
  ? readFileSync(resolve(ROOT, "design/BLOCKS.md"), "utf8")
  : "";
const CONTRACT = readFileSync(resolve(ROOT, "test/web/blocks.contract.mjs"), "utf8");

/** The six hooks the stall marker owns, in both design records. */
const STALL_HOOKS = [
  "data-detail-stall-badge",
  "data-detail-stall-badge-label",
  "data-detail-stall",
  "data-detail-stall-reason",
  "data-detail-stall-paths",
  "data-detail-stall-next",
];

/** The opening tag that carries `attribute`, wherever it is in `markup`. */
function tagCarrying(markup, attribute) {
  const pattern = new RegExp(`<[a-z]+\\b[^>]*\\b${attribute}(?=[\\s>])[^>]*>`, "s");
  return markup.match(pattern)?.[0] ?? "";
}

const REASONS = [
  "landing_hold",
  "review_unapplied",
  "awaiting_question",
  "blocked_clarify",
  "blocked_decision",
  "blocked_dependency",
  "blocked_out_of_bounds",
  "blocked_defect",
  "blocked_external",
  "blocked_resource",
  "blocked_unknown",
  "unknown_stall",
];

describe("web · the stall marker", () => {
  it("draws the head badge and the notice, both gated on task.stall", () => {
    const badge = tagCarrying(HEADER, "data-detail-stall-badge");
    assert.ok(badge, "the drawer head carries no stall badge");
    assert.match(badge, /v-if="stall"/, "the badge renders only while a stall is active");
    assert.match(badge, /role="status"/);
    assert.match(badge, /\$t\('drawer\.stall\.badge'\)/, "the badge carries the translated name");

    const notice = tagCarrying(DETAILS_TAB, "data-detail-stall");
    assert.ok(notice, "the drawer body carries no stall notice");
    assert.match(notice, /v-if="stall"/);
    for (const attribute of [
      "data-detail-stall-reason",
      "data-detail-stall-paths",
      "data-detail-stall-next",
    ]) {
      assert.ok(DETAILS_TAB.includes(attribute), `the notice is missing ${attribute}`);
    }
  });

  it("has translated labels for every reason in both languages", () => {
    for (const language of ["en", "zh"]) {
      for (const key of ["drawer.stall.badge", "drawer.stall.paths"]) {
        const value = EXTRA[language]?.[key];
        assert.ok(typeof value === "string" && value !== "", `${language} is missing ${key}`);
      }
      for (const reason of REASONS) {
        const key = `drawer.stall.reason.${reason}`;
        const value = EXTRA[language]?.[key];
        assert.ok(typeof value === "string" && value !== "", `${language} is missing ${key}`);
      }
    }
  });

  it("records every hook in the design block and its hand transcription", (t) => {
    // The review round 1 finding: the drawer grew six hooks while neither
    // `design/BLOCKS.md` B09 nor `test/web/blocks.contract.mjs` named them.
    if (BLOCKS === "") {
      t.diagnostic("design/ is not in this tree — the design-block half is host-only");
    }
    for (const hook of STALL_HOOKS) {
      if (BLOCKS !== "") assert.ok(BLOCKS.includes(hook), `design/BLOCKS.md B09 is missing ${hook}`);
      assert.ok(
        CONTRACT.includes(`"[${hook}]"`),
        `test/web/blocks.contract.mjs B09 does not require ${hook}`,
      );
    }
  });

  it("wears existing tokens, and the fixture serves the field", () => {
    assert.match(CSS, /\.td-stall\s*\{[^}]*--color-warning/s, "the notice uses the warning token");
    assert.match(CSS, /\.td-stall-chip\s*\{[^}]*--color-warning/s);
    assert.match(SMOKE, /stall: overrides\.stall \?\? null/, "the fixture states the wire field");
    assert.match(SMOKE, /data-detail-stall-reason/, "the browser leg reads the reason hook");
  });
});
