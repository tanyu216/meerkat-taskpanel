/**
 * The stall watchdog's board, list, filters and drawer visibility — source &
 * projection half (TP-0392 / TP-0823).
 *
 * The rendered hooks are verified in the browser layer (`web/scripts/dom-smoke.mjs`);
 * this file owns the fast browser-free proof:
 *   1. `web/src/lib/stall.js` pure projections (reason labels, duration, tooltips,
 *      human-vs-auto distinction, localized guidance for `WORKSPACE_TARGET_BUSY`
 *      vs `WORKSPACE_MERGE_CONFLICT`, and shell-safe inspect commands).
 *   2. Component hook placement: `[data-detail-stall]` lives in `DetailHeader.vue`
 *      (below `[data-detail-title]` and above `[data-detail-tabs]`, never hidden
 *      inside `DetailDetailsTab.vue`), `Card.vue` carries `[data-card-stall]`,
 *      `ListView.vue` carries `[data-list-stall]`, and `FiltersBar.vue` carries
 *      `[data-filter-stall]`.
 *   3. Full `en` / `zh` translation coverage, design/contract registration, and
 *      token/smoke alignment.
 */

import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, it } from "node:test";

import { EXTRA } from "../../web/src/i18n/extra.mjs";
import {
  isStalled,
  shellQuotePath,
  stallCount,
  stallDurationText,
  stallGuidanceText,
  stallInspectCommand,
  stallNeedsHuman,
  stallShortReasonText,
  stallTooltipText,
} from "../../web/src/lib/stall.js";
import { readAllStyles } from "./support/read-styles.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(HERE, "../..");
const SRC = resolve(ROOT, "web/src");
const HEADER = readFileSync(resolve(SRC, "components/detail/DetailHeader.vue"), "utf8");
const DETAILS_TAB = readFileSync(resolve(SRC, "components/detail/DetailDetailsTab.vue"), "utf8");
const CARD = readFileSync(resolve(SRC, "components/board/Card.vue"), "utf8");
const LIST_VIEW = readFileSync(resolve(SRC, "components/board/ListView.vue"), "utf8");
const FILTERS_BAR = readFileSync(resolve(SRC, "components/board/FiltersBar.vue"), "utf8");
const CSS = readAllStyles();
const SMOKE = readFileSync(resolve(ROOT, "web/scripts/dom-smoke.mjs"), "utf8");
// `design/` is excluded from the container image (`.dockerignore`): the design
// record is host-only, like every other design-derived check.
const BLOCKS = existsSync(resolve(ROOT, "design/BLOCKS.md"))
  ? readFileSync(resolve(ROOT, "design/BLOCKS.md"), "utf8")
  : "";
const CONTRACT = readFileSync(resolve(ROOT, "test/web/blocks.contract.mjs"), "utf8");

/** Every stall hook recorded in both `design/BLOCKS.md` and `blocks.contract.mjs`. */
const STALL_HOOKS = [
  "data-filter-stall",
  "data-filter-stall-text",
  "data-filter-stall-count",
  "data-card-stall",
  "data-card-stall-label",
  "data-list-stall",
  "data-list-stall-label",
  "data-detail-stall-badge",
  "data-detail-stall-badge-label",
  "data-detail-stall",
  "data-detail-stall-reason",
  "data-detail-stall-kind",
  "data-detail-stall-duration",
  "data-detail-stall-count",
  "data-detail-stall-code",
  "data-detail-stall-project-dir",
  "data-detail-stall-paths",
  "data-detail-stall-next",
  "data-detail-stall-command-row",
  "data-detail-stall-command",
  "data-detail-stall-copy",
];

/** The opening tag that carries `attribute`, wherever it is in `markup`. */
function tagCarrying(markup, attribute) {
  const pattern = new RegExp(`<[a-z]+\\b[^>]*\\b${attribute}(?=[\\s>])[^>]*>`, "s");
  return markup.match(pattern)?.[0] ?? "";
}

/** Minimal positional `%s` translator backed by `EXTRA[lang]`. */
function makeT(lang) {
  const table = EXTRA[lang];
  return (key, ...args) => {
    const raw = table[key];
    if (typeof raw !== "string") return key;
    let index = 0;
    return raw.replace(/%s/g, () => (index < args.length ? String(args[index++]) : "%s"));
  };
}

const REASONS = [
  "landing_hold",
  "review_unapplied",
  "awaiting_question",
  "dependency_stall",
  "blocked_clarify",
  "blocked_decision",
  "blocked_dependency",
  "blocked_out_of_bounds",
  "blocked_defect",
  "blocked_external",
  "blocked_resource",
  "blocked_worker_no_delivery",
  "blocked_unknown",
  "unknown_stall",
];

describe("web · the stall marker", () => {
  it("promotes the stall action banner into DetailHeader (below title, above tabs) and removes it from DetailDetailsTab", () => {
    const badge = tagCarrying(HEADER, "data-detail-stall-badge");
    assert.ok(badge, "the drawer head carries no stall badge");
    assert.match(badge, /v-if="stall"/, "the badge renders only while a stall is active");
    assert.match(badge, /role="status"/);
    assert.match(badge, /\$t\('drawer\.stall\.badge'\)/, "the badge carries the translated name");

    const notice = tagCarrying(HEADER, "data-detail-stall");
    assert.ok(notice, "DetailHeader must own [data-detail-stall] so it stays visible across all tabs");
    assert.match(notice, /v-if="stall"/);
    const titlePos = HEADER.indexOf("data-detail-title");
    const noticePos = HEADER.indexOf("data-detail-stall\n") !== -1
      ? HEADER.indexOf("data-detail-stall\n")
      : HEADER.indexOf('data-detail-stall"');
    const stallBannerPos = HEADER.indexOf('class="td-stall"');
    const tabsPos = HEADER.indexOf("data-detail-tabs");
    assert.ok(titlePos !== -1 && stallBannerPos !== -1 && tabsPos !== -1);
    assert.ok(
      titlePos < stallBannerPos && stallBannerPos < tabsPos,
      "the stall action banner must sit below [data-detail-title] and above [data-detail-tabs]",
    );
    assert.equal(
      DETAILS_TAB.includes("data-detail-stall"),
      false,
      "DetailDetailsTab must no longer hide [data-detail-stall] inside the Details tab",
    );
    for (const attribute of [
      "data-detail-stall-reason",
      "data-detail-stall-kind",
      "data-detail-stall-duration",
      "data-detail-stall-count",
      "data-detail-stall-code",
      "data-detail-stall-project-dir",
      "data-detail-stall-paths",
      "data-detail-stall-next",
      "data-detail-stall-command",
      "data-detail-stall-copy",
    ]) {
      assert.ok(HEADER.includes(attribute), `DetailHeader is missing ${attribute}`);
    }
  });

  it("renders stall badges on Card.vue and ListView.vue, and the quick-filter pill on FiltersBar.vue", () => {
    const cardBadge = tagCarrying(CARD, "data-card-stall");
    assert.ok(cardBadge, "Card.vue must render [data-card-stall]");
    assert.match(cardBadge, /role="status"/);
    assert.match(cardBadge, /:title="stallTooltip"/, "Card.vue retains native :title inside scrollable column");
    assert.ok(CARD.includes("data-card-stall-label"));

    const listBadge = tagCarrying(LIST_VIEW, "data-list-stall");
    assert.ok(listBadge, "ListView.vue must render [data-list-stall]");
    assert.match(listBadge, /v-if="row\.stall"/);
    assert.match(listBadge, /role="status"/);
    assert.match(listBadge, /:title="row\.stallTooltip"/, "ListView.vue retains native :title inside overflow container");
    assert.ok(LIST_VIEW.includes("data-list-stall-label"));

    const filterBtn = tagCarrying(FILTERS_BAR, "data-filter-stall");
    assert.ok(filterBtn, "FiltersBar.vue must render [data-filter-stall]");
    assert.match(filterBtn, /:aria-pressed=/);
    assert.ok(FILTERS_BAR.includes("data-filter-stall-text"));
    assert.ok(FILTERS_BAR.includes("data-filter-stall-count"));
  });

  it("projects localized short labels, tooltips, guidance and inspect commands via web/src/lib/stall.js", () => {
    const tEn = makeT("en");
    const tZh = makeT("zh");
    const now = Date.parse("2026-12-16T12:00:00.000Z");

    const busyStall = {
      reason: "landing_hold",
      hold_code: "WORKSPACE_TARGET_BUSY",
      project_dir: "/repo/my app",
      count: 4,
      needs_human: true,
      since: "2026-12-16T10:00:00.000Z",
      paths: [" M README.md", "?? tmp.log"],
      next_action: "fallback",
    };
    assert.equal(isStalled({ stall: busyStall }), true);
    assert.equal(isStalled({ stall: null }), false);
    assert.equal(stallNeedsHuman(busyStall), true);
    assert.equal(stallCount(busyStall), 4);
    assert.equal(stallShortReasonText(busyStall, tEn), "Landing paused");
    assert.equal(stallShortReasonText(busyStall, tZh), "落地暂停");
    assert.equal(stallDurationText(busyStall.since, tEn, now), "2h");
    assert.equal(stallDurationText(busyStall.since, tZh, now), "2 小时");

    const tipEn = stallTooltipText(busyStall, tEn, now);
    assert.match(tipEn, /Landing paused/);
    assert.match(tipEn, /Needs action/);
    assert.match(tipEn, /Stalled 2h/);
    assert.match(tipEn, /2 files/);
    assert.match(tipEn, /4 retries/);

    const tipZh = stallTooltipText(busyStall, tZh, now);
    assert.match(tipZh, /落地暂停/);
    assert.match(tipZh, /需人工介入/);
    assert.match(tipZh, /已持续 2 小时/);
    assert.match(tipZh, /2 个文件/);
    assert.match(tipZh, /重试 4 次/);

    const busyGuideZh = stallGuidanceText(busyStall, tZh);
    assert.match(busyGuideZh, /非合入分支/);
    assert.match(busyGuideZh, /请勿手动移动卡片状态/);
    const busyGuideEn = stallGuidanceText(busyStall, tEn);
    assert.match(busyGuideEn, /commit, stash or clean/);
    assert.match(busyGuideEn, /away from the integration branch/i);
    assert.match(busyGuideEn, /Do not manually move/i);

    assert.equal(shellQuotePath("/repo/app"), "/repo/app");
    assert.equal(shellQuotePath("/repo/my app"), "'/repo/my app'");
    assert.equal(stallInspectCommand(busyStall), "cd '/repo/my app' && git status");

    const conflictAuto = {
      reason: "landing_hold",
      hold_code: "WORKSPACE_MERGE_CONFLICT",
      project_dir: "/repo/app",
      count: 1,
      needs_human: false,
      since: "2026-12-16T11:45:00.000Z",
      paths: ["src/a.mjs"],
    };
    assert.equal(stallNeedsHuman(conflictAuto), false);
    assert.equal(stallShortReasonText(conflictAuto, tEn), "Merge conflict");
    assert.equal(stallShortReasonText(conflictAuto, tZh), "合入冲突");
    assert.match(stallGuidanceText(conflictAuto, tZh), /冲突解决卡/);
    assert.match(stallGuidanceText(conflictAuto, tEn), /conflict resolution card/i);
    assert.equal(stallInspectCommand(conflictAuto), "cd /repo/app && git status");

    const conflictManual = { ...conflictAuto, needs_human: true };
    assert.equal(stallNeedsHuman(conflictManual), true);
    assert.match(stallGuidanceText(conflictManual, tZh), /无运行中的冲突解决卡/);
    assert.match(stallGuidanceText(conflictManual, tEn), /no active conflict resolution card/i);
  });

  it("has translated labels and guidance for every reason in both languages", () => {
    const requiredKeys = [
      "drawer.stall.badge",
      "drawer.stall.paths",
      "drawer.stall.pathsSummary",
      "drawer.stall.projectDir",
      "drawer.stall.commandLabel",
      "drawer.stall.copyCommand",
      "drawer.stall.kind.human",
      "drawer.stall.kind.auto",
      "drawer.stall.sinceDuration",
      "drawer.stall.duration.ltMinute",
      "drawer.stall.duration.minutes",
      "drawer.stall.duration.hours",
      "drawer.stall.duration.days",
      "drawer.stall.files.one",
      "drawer.stall.files.many",
      "drawer.stall.retries",
      "drawer.stall.short.landing_conflict",
      "drawer.stall.short.landing_unlanded",
      "drawer.stall.guide.landing_busy",
      "drawer.stall.guide.landing_conflict_auto",
      "drawer.stall.guide.landing_conflict_manual",
      "drawer.stall.guide.landing_unlanded",
      "filters.stall.label",
      "filters.stall.aria",
    ];
    for (const language of ["en", "zh"]) {
      for (const key of requiredKeys) {
        const value = EXTRA[language]?.[key];
        assert.ok(typeof value === "string" && value !== "", `${language} is missing ${key}`);
      }
      for (const reason of REASONS) {
        const reasonKey = `drawer.stall.reason.${reason}`;
        const reasonValue = EXTRA[language]?.[reasonKey];
        assert.ok(typeof reasonValue === "string" && reasonValue !== "", `${language} is missing ${reasonKey}`);
        if (reason !== "landing_hold") {
          const guideKey = `drawer.stall.guide.${reason}`;
          const guideValue = EXTRA[language]?.[guideKey];
          assert.ok(typeof guideValue === "string" && guideValue !== "", `${language} is missing ${guideKey}`);
        }
      }
    }
  });

  it("records every hook in the design block and its hand transcription", (t) => {
    if (BLOCKS === "") {
      t.diagnostic("design/ is not in this tree — the design-block half is host-only");
    }
    for (const hook of STALL_HOOKS) {
      if (BLOCKS !== "") assert.ok(BLOCKS.includes(hook), `design/BLOCKS.md is missing ${hook}`);
      assert.ok(
        CONTRACT.includes(`"[${hook}]"`),
        `test/web/blocks.contract.mjs does not require ${hook}`,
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
