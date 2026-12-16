/**
 * Static UI-primitive guard for `web/src/` (TP-0779 · Step 1, TP-0780 · Step 2,
 * TP-0781 · Step 3, TP-0782 · Step 4, TP-0783 · Step 5, TP-0786 · Step 6,
 * TP-0787 · Step 8).
 *
 * Browser-free, millisecond-fast checks over authored Vue templates and CSS
 * stylesheets so form controls, toggle switches, selects, modals, floating menus,
 * icons, modal close buttons and modular stylesheets stay on one canonical pattern
 * and cannot silently drift back:
 *
 *   1. `<textarea>` — every textarea carries `td-textarea` (except the
 *      highlight-overlay `MarkdownEditor.vue` which carries `td-md-source`) and
 *      never mixes in `td-input` or daisyUI's bare `textarea` classes.
 *   2. `<input type="text|search">` — every text/search input carries
 *      `input input-sm td-input` with zero whitelist (`ComboField.vue` also
 *      carries `td-input-flat`).
 *   3. Toggle switches — every `<input type="checkbox">` with `toggle` uses the
 *      single canonical `toggle toggle-sm td-toggle` size.
 *   4. Form CSS overrides — `.td-input`, `.td-input-flat`, `.td-textarea`, and
 *      `.td-label-trigger` never use the `background:` shorthand (which wipes out
 *      daisyUI's `background-image` caret), `.td-icon` declares its 16×16px
 *      default, `.td-textarea` declares `:focus-visible` + `[aria-invalid="true"]`,
 *      `.td-input-flat` and `.td-label-trigger` declare `:focus-visible`.
 *   5. `td-icon-*` classes — every `td-icon-*` modifier used in `.vue`
 *      templates has a definition in `web/src/styles/`.
 *   6. Modal close buttons — every `[data-modal-close]` button uses `td-iconbtn`
 *      with an inline `<svg class="td-icon">`, never a bare `✕` character.
 *   7. Native `<select>` & `.td-select` retired (TP-0780) — zero `<select>` tags
 *      across `web/src/` `.vue` templates, zero `.td-select` / `.td-routing-kind-select`
 *      CSS rules in `web/src/styles/`, and `UiSelect.vue` owns the shared
 *      `<details class="dropdown" data-dismiss-on-outside>` + `.td-label-trigger`
 *      + `.td-details-menu` shell with `[aria-selected="true"]` highlighting.
 *   8. Unified modal shell & floating menu composable (TP-0781) — `UiModal.vue`
 *      backs all five modal surfaces (`ConfirmDialog`, `CreateProjectModal`,
 *      `CreateTaskModal`, `AccessPanel`, `DetailDrawer` reopen/send-back),
 *      redundant `.td-access-scrim` / `.td-scrim` CSS rules are absent, and
 *      `useFloatingMenu.js` is shared by `RoutingRulesPanel`, `ComboField`, and
 *      `DetailDetailsTab`.
 *   9. Modular CSS & bidirectional `.td-*` guard (TP-0782) — `app.css` is a
 *      pure `@import`/`@plugin` entry, `primitives.css` uses `@layer components`,
 *      zero `background:` shorthands exist in `web/src/styles/`, every `td-*`
 *      class referenced in Vue templates or JS HTML builders is defined in CSS
 *      (no ghost classes), and every `.td-*` defined in CSS is referenced (no
 *      dead classes).
 *  10. DetailDrawer modular split & rule-doc closure (TP-0783) — `DetailDrawer.vue`
 *      stays a slim shell/orchestrator delegating header, 7 tab panels, and
 *      attachment preview to 9 subcomponents under `web/src/components/detail/`,
 *      and `AGENTS.md` + `docs/agents/rule-enforcement-map.md` register the
 *      frontend UI primitive rules and their mechanical guards.
 *  11. Feedback, icon-button & activity-detail convergence + retained exceptions
 *      (TP-0786) — `ToastRegion.vue` uses daisyUI `.toast` + `.alert`, error
 *      alerts (`.td-error`, `.td-routing-bootstrap-error`) use `.alert.alert-vertical`,
 *      all `.td-iconbtn` buttons carry `.btn.btn-ghost.btn-square` (preserving
 *      32/28/26/24px size contracts), `ActivityView.vue` `[data-activity-detail]`
 *      aligns `<details>` onto `.collapse` / `.collapse-title` / `.collapse-content`,
 *      and the 3 intentional non-daisyUI exceptions (`DetailDetailsTab` `sr-only`
 *      `<input type="file">`, `MarkdownEditor` transparent overlay `<textarea>`,
 *      and `.td-drawer` overlay drawer) are explicitly frozen in
 *      `RETAINED_NON_DAISYUI_EXCEPTIONS`.
 *  12. DaisyUI `.tooltip` & anti-clipping boundary (TP-0787) — non-clipping
 *      toolbar/action controls upgrade native `title` onto daisyUI `.tooltip`
 *      with explicit anti-overflow direction (`tooltip-bottom` / `tooltip-top` /
 *      `tooltip-left`), reactive `:data-tip`, preserved `aria-label` /
 *      `data-i18n-title`, and zero duplicate native `title`; truncation/scroll
 *      containers explicitly retain native `title` without CSS `.tooltip`
 *      clipping, and `.td-sidebar` / `.td-cidr-list` keep non-clipping geometry.
 */

import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { dirname, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, it } from "node:test";

import { readStyleFiles } from "./support/read-styles.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(HERE, "../..");
const WEB_SRC = resolve(ROOT, "web/src");

/**
 * Explicit boundary list of the 3 intentional non-daisyUI UI elements retained
 * after TP-0786. Any new non-daisyUI control outside this frozen list is a
 * regression and must either adopt a daisyUI primitive or record an explicit
 * decision here.
 */
const RETAINED_NON_DAISYUI_EXCEPTIONS = Object.freeze([
  Object.freeze({
    id: "detail-sr-only-file-input",
    file: "web/src/components/detail/DetailDetailsTab.vue",
    tag: "input",
    hook: "data-attachment-file",
    reason: "Programmatically triggered hidden sr-only <input type=\"file\">; daisyUI file-input renders visible chrome.",
  }),
  Object.freeze({
    id: "markdown-editor-overlay-textarea",
    file: "web/src/components/create/MarkdownEditor.vue",
    tag: "textarea",
    hook: "data-md-source",
    reason: "Transparent syntax-highlight overlay <textarea> stacked pixel-for-pixel over <pre data-md-highlight>.",
  }),
  Object.freeze({
    id: "detail-overlay-drawer",
    file: "web/src/components/detail/DetailDrawer.vue",
    tag: "aside",
    hook: "data-detail-drawer",
    reason: "Fixed overlay slide-in task detail drawer (.td-drawer); daisyUI .drawer is a full-page layout wrapper.",
  }),
]);

/**
 * Explicit boundary catalogue of surfaces that intentionally retain native
 * `title` attributes (TP-0787). Every entry sits inside an `overflow: hidden` /
 * `overflow-x: auto` / `overflow-y: auto` / `overflow: clip` truncation or
 * scroll container, is an HTML accessibility attribute (`<iframe title>`), or
 * carries a DOM-contract-pinned native `title` (`C-RAIL-2 P5`, R8 `.td-id`,
 * B16 telemetry / `—` missing explanations). CSS `.tooltip` must NOT be applied
 * to these clipped elements.
 */
const RETAINED_NATIVE_TITLE_BOUNDARIES = Object.freeze([
  Object.freeze({
    file: "web/src/components/board/Card.vue",
    reason: "Cards live inside scrollable [data-column-body] (`overflow-y: auto`) and `[data-board]` (`overflow-x: auto; overflow-y: hidden`); `.td-id` also asserts native `title` (R8).",
  }),
  Object.freeze({
    file: "web/src/components/board/ListView.vue",
    reason: "Truncated identifier cells inside `.td-list` (`overflow: hidden`) assert native `title` (R8).",
  }),
  Object.freeze({
    file: "web/src/components/board/AgentsView.vue",
    reason: "Truncated table/pulse cells, timestamps, and `.td-st-missing` `—` tooltips inside `overflow: hidden` / `overflow-x: auto` containers.",
  }),
  Object.freeze({
    file: "web/src/components/board/RoutingRulesPanel.vue",
    reason: "Platform inventory summary, `.td-st-missing` `—`, and truncated `.td-routing-platform-models` (`overflow: hidden; text-overflow: ellipsis`) retain native `title`; rule row actions use `.tooltip`.",
  }),
  Object.freeze({
    file: "web/src/components/board/ActivityView.vue",
    reason: "Burst count badge and relative `<time>` sit inside 30px scrollable `.td-activity-feed` rows; `[data-activity-open]` uses `.tooltip`.",
  }),
  Object.freeze({
    file: "web/src/components/board/WaitingView.vue",
    reason: "Truncated project/task cells, timestamps, and watch-rail items sit inside `overflow: hidden` containers.",
  }),
  Object.freeze({
    file: "web/src/components/shell/Sidebar.vue",
    reason: "Nav/project items and roster rows live inside `.td-sidebar-scroll` (`overflow-y: auto`) and 64px rail (`overflow: clip` `[data-side-icon]` P5 + `[data-project]` A11y fallback).",
  }),
  Object.freeze({
    file: "web/src/components/combo/ComboField.vue",
    reason: "`.td-chip` (`overflow: hidden`), `.td-chip > .td-chip-remove` (clipped by `.td-chip`), and `.td-combo-menu` options (`overflow-y: auto`) retain native `title`; `.td-combo-clear` uses `.tooltip`.",
  }),
  Object.freeze({
    file: "web/src/components/detail/DetailHeader.vue",
    reason: "`[data-detail-identifier]` retains native `title` for the R8/R12 identifier contract; `[data-detail-close]` uses `.tooltip`.",
  }),
  Object.freeze({
    file: "web/src/components/detail/DetailRelationsTab.vue",
    reason: "`.td-dv-card-title` cells carry `overflow: hidden; text-overflow: ellipsis`; `[data-detail-depends-remove]` uses `.tooltip`.",
  }),
  Object.freeze({
    file: "web/src/components/detail/DetailAcceptanceTab.vue",
    reason: "`.td-dv-card-title` review rows carry `overflow: hidden; text-overflow: ellipsis`.",
  }),
  Object.freeze({
    file: "web/src/components/detail/DetailReportsTab.vue",
    reason: "Absolute timestamp spans inside `.td-drawer-body` (`overflow-y: auto`).",
  }),
  Object.freeze({
    file: "web/src/components/detail/DetailActivityTab.vue",
    reason: "Comment/activity timestamp spans pinned by `dom-smoke.mjs` `[title]` checks inside `.td-drawer-body`.",
  }),
  Object.freeze({
    file: "web/src/components/detail/DetailSessionsTab.vue",
    reason: "B16 telemetry cells, skill chips, routing provenance, timestamps, and `.td-st-missing` `—` spans pinned by native `title` contracts.",
  }),
  Object.freeze({
    file: "web/src/components/detail/DetailAttachmentPreview.vue",
    reason: "`<iframe :title>` is a required HTML accessibility attribute, not a hover tooltip; `[data-attachment-preview-close]` uses `.tooltip`.",
  }),
]);

/** Recursively collect files ending with `ext`, sorted in POSIX relative form. */
function walkFiles(dir, ext) {
  const out = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const abs = resolve(dir, entry.name);
    if (entry.isDirectory()) {
      out.push(...walkFiles(abs, ext));
    } else if (entry.name.endsWith(ext)) {
      out.push({ abs, rel: relative(ROOT, abs).replaceAll("\\", "/") });
    }
  }
  return out.sort((a, b) => a.rel.localeCompare(b.rel));
}

/** Extract the outer `<template>...</template>` block with HTML comments stripped. */
function readTemplate(vueSource) {
  const start = vueSource.indexOf("<template>");
  const end = vueSource.lastIndexOf("</template>");
  if (start === -1 || end === -1 || end <= start) return "";
  return vueSource.slice(start + "<template>".length, end).replace(/<!--[\s\S]*?-->/g, "");
}

/**
 * Quote-aware scanner for opening tags `<tag ...>` in a Vue template.
 * Handles `>` inside quoted attribute expressions like `@click="a => b"`.
 */
function scanOpenTags(html, tagNames) {
  const wanted = new Set(tagNames.map((name) => name.toLowerCase()));
  const tags = [];
  let i = 0;
  while (i < html.length) {
    const open = html.indexOf("<", i);
    if (open === -1) break;
    const nameMatch = /^<([A-Za-z][A-Za-z0-9-]*)(?=[\s/>])/.exec(html.slice(open));
    if (!nameMatch) {
      i = open + 1;
      continue;
    }
    const tag = nameMatch[1].toLowerCase();
    let j = open + nameMatch[0].length;
    let quote = null;
    while (j < html.length) {
      const ch = html[j];
      if (quote) {
        if (ch === quote) quote = null;
      } else if (ch === '"' || ch === "'") {
        quote = ch;
      } else if (ch === ">") {
        break;
      }
      j += 1;
    }
    if (j >= html.length) break;
    if (wanted.has(tag)) {
      tags.push({ tag, raw: html.slice(open, j + 1), start: open, end: j + 1 });
    }
    i = j + 1;
  }
  return tags;
}

/** Read static `name="value"` attribute from an opening tag (null when absent). */
function readStaticAttr(tagRaw, name) {
  const re = new RegExp(`(?:^|\\s)${name}=(?:"([^"]*)"|'([^']*)')`);
  const match = re.exec(tagRaw);
  if (!match) return null;
  return match[1] ?? match[2] ?? "";
}

/**
 * Return true when `tagRaw` declares an exact HTML attribute name.
 * Uses HTML attribute whitespace/delimiter boundaries rather than JS `\b`
 * so hyphenated `data-*` attributes never prefix-match a sibling attribute
 * (e.g. `data-detail` must not match `data-detail-drawer`).
 */
function hasHtmlAttr(tagRaw, name) {
  const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return new RegExp(`(?:^|\\s)${escaped}(?=[\\s/>=])`).test(tagRaw);
}

/** Split static `class="..."` attribute into a Set of class tokens. */
function classTokens(tagRaw) {
  const value = readStaticAttr(tagRaw, "class");
  if (!value) return new Set();
  return new Set(value.trim().split(/\s+/).filter(Boolean));
}

/**
 * Parse leaf CSS rules `{ selector, body }` from a stylesheet, handling
 * `@layer` / `@media` nesting without matching outer wrapper blocks.
 */
function parseLeafCssRules(css) {
  const clean = css.replace(/\/\*[\s\S]*?\*\//g, "");
  const rules = [];
  const stack = [];
  let tokenStart = 0;
  for (let i = 0; i < clean.length; i += 1) {
    const ch = clean[i];
    if (ch === "{") {
      const header = clean.slice(tokenStart, i).trim();
      stack.push({ header, bodyStart: i + 1, hasChildBlock: false });
      if (stack.length >= 2) stack[stack.length - 2].hasChildBlock = true;
      tokenStart = i + 1;
    } else if (ch === "}") {
      const frame = stack.pop();
      if (frame && !frame.hasChildBlock && !frame.header.startsWith("@")) {
        rules.push({
          selector: frame.header.replace(/\s+/g, " "),
          body: clean.slice(frame.bodyStart, i),
        });
      }
      tokenStart = i + 1;
    } else if (ch === ";" && stack.length === 0) {
      tokenStart = i + 1;
    }
  }
  return rules;
}

const VUE_FILES = walkFiles(WEB_SRC, ".vue").map((file) => ({
  ...file,
  source: readFileSync(file.abs, "utf8"),
  template: readTemplate(readFileSync(file.abs, "utf8")),
}));

const JS_FILES = [...walkFiles(WEB_SRC, ".js"), ...walkFiles(WEB_SRC, ".mjs")].map((file) => ({
  ...file,
  source: readFileSync(file.abs, "utf8"),
}));

const CSS_FILES = readStyleFiles();

const ALL_CSS = CSS_FILES.map((file) => file.css).join("\n");
const ALL_CSS_RULES = CSS_FILES.flatMap((file) =>
  parseLeafCssRules(file.css).map((rule) => ({ ...rule, file: file.rel })),
);

/**
 * Extract every `td-*` class name referenced in static `class="..."`,
 * component `*-class="..."` props (e.g. `UiModal` `header-class`, `UiSelect`
 * `menu-class`), or dynamic `:class="..."` / `v-bind:class="..."`.
 * Deliberately ignores `id=`, `for=`, `title-id=`, and `aria-*` anchors.
 */
function extractTemplateTdClasses(template) {
  const classes = new Set();
  for (const match of template.matchAll(/(?:^|[\s:]|v-bind:)(?:[a-z0-9-]+-)?class=(?:"([^"]*)"|'([^']*)')/g)) {
    const value = match[1] ?? match[2] ?? "";
    for (const token of value.matchAll(/\b(td-[a-z0-9-]+)\b/g)) {
      classes.add(token[1]);
    }
  }
  return classes;
}

/** Extract `td-*` class names emitted into HTML strings by JS modules (e.g. `markdown-lite.js`). */
function extractJsHtmlTdClasses(source) {
  const clean = source.replace(/\/\*[\s\S]*?\*\//g, "").replace(/\/\/.*$/gm, "");
  const classes = new Set();
  for (const match of clean.matchAll(/class=(?:"([^"]*)"|'([^']*)')/g)) {
    const value = match[1] ?? match[2] ?? "";
    for (const token of value.matchAll(/\b(td-[a-z0-9-]+)\b/g)) {
      classes.add(token[1]);
    }
  }
  return classes;
}

describe("web/ui-primitives — static guard for forms, toggles, icons and modal close buttons", () => {
  it("unifies every <textarea> onto td-textarea (except MarkdownEditor) with no td-input or bare textarea class", () => {
    const violations = [];
    let count = 0;
    for (const file of VUE_FILES) {
      for (const tag of scanOpenTags(file.template, ["textarea"])) {
        count += 1;
        const classes = classTokens(tag.raw);
        const isMarkdownEditor = file.rel === "web/src/components/create/MarkdownEditor.vue";
        if (classes.has("td-input")) {
          violations.push(`${file.rel}: <textarea> mixes in td-input (${tag.raw})`);
        }
        if (classes.has("textarea") || classes.has("textarea-sm")) {
          violations.push(`${file.rel}: <textarea> carries daisyUI textarea class instead of td-textarea (${tag.raw})`);
        }
        if (isMarkdownEditor) {
          if (!classes.has("td-md-source")) {
            violations.push(`${file.rel}: MarkdownEditor <textarea> must carry td-md-source`);
          }
        } else if (!classes.has("td-textarea")) {
          violations.push(`${file.rel}: <textarea> missing td-textarea (${tag.raw})`);
        }
      }
    }
    assert.ok(count >= 5, `expected to scan all app textareas, found ${count}`);
    assert.deepEqual(violations, [], `textarea primitive violations:\n${violations.join("\n")}`);
  });

  it("unifies every text/search <input> onto input input-sm td-input with zero whitelist (TP-0781)", () => {
    const violations = [];
    let count = 0;
    for (const file of VUE_FILES) {
      for (const tag of scanOpenTags(file.template, ["input"])) {
        const type = (readStaticAttr(tag.raw, "type") ?? "text").toLowerCase();
        if (type !== "text" && type !== "search") continue;
        count += 1;
        const classes = classTokens(tag.raw);
        const missing = ["input", "input-sm", "td-input"].filter((cls) => !classes.has(cls));
        if (missing.length > 0) {
          violations.push(`${file.rel}: <input type="${type}"> missing [${missing.join(", ")}] (${tag.raw})`);
        }
        if (file.rel === "web/src/components/combo/ComboField.vue" && !classes.has("td-input-flat")) {
          violations.push(`${file.rel}: ComboField <input> must carry td-input-flat (${tag.raw})`);
        }
      }
    }
    assert.ok(count >= 11, `expected to scan all text/search inputs including ComboField, found ${count}`);
    assert.deepEqual(violations, [], `input primitive violations:\n${violations.join("\n")}`);
  });

  it("unifies every toggle checkbox onto toggle toggle-sm td-toggle", () => {
    const violations = [];
    let count = 0;
    for (const file of VUE_FILES) {
      for (const tag of scanOpenTags(file.template, ["input"])) {
        const type = (readStaticAttr(tag.raw, "type") ?? "text").toLowerCase();
        if (type !== "checkbox") continue;
        const classes = classTokens(tag.raw);
        if (!classes.has("toggle") && !classes.has("td-toggle")) continue;
        count += 1;
        const missing = ["toggle", "toggle-sm", "td-toggle"].filter((cls) => !classes.has(cls));
        if (missing.length > 0 || classes.has("toggle-xs")) {
          violations.push(`${file.rel}: toggle must use toggle toggle-sm td-toggle (${tag.raw})`);
        }
      }
    }
    assert.ok(count >= 2, `expected to scan all toggle switches, found ${count}`);
    assert.deepEqual(violations, [], `toggle primitive violations:\n${violations.join("\n")}`);
  });

  it("forbids background: shorthand on form override classes and requires .td-icon 16px default + .td-textarea/.td-input-flat/.td-label-trigger focus-visible", () => {
    const formClassRe = /\.(?:td-input|td-input-flat|td-textarea|td-label-trigger)(?![\w-])/;
    const shorthandViolations = [];
    for (const rule of ALL_CSS_RULES) {
      if (!formClassRe.test(rule.selector)) continue;
      if (/(?:^|[;\s])background\s*:/.test(rule.body)) {
        shorthandViolations.push(`${rule.file}: "${rule.selector}" uses background: shorthand (use background-color:)`);
      }
    }
    assert.deepEqual(shorthandViolations, [], `CSS background shorthand violations:\n${shorthandViolations.join("\n")}`);

    const iconRules = ALL_CSS_RULES.filter((rule) => /(?:^|[\s,>])\.td-icon(?![\w-])/.test(rule.selector));
    const iconHasDefaultSize = iconRules.some(
      (rule) => /\bwidth\s*:\s*16px\b/.test(rule.body) && /\bheight\s*:\s*16px\b/.test(rule.body),
    );
    assert.ok(iconHasDefaultSize, ".td-icon must declare default width: 16px and height: 16px in web/src/styles/");

    const textareaFocusVisible = ALL_CSS_RULES.some((rule) => /\.td-textarea:focus-visible\b/.test(rule.selector));
    assert.ok(textareaFocusVisible, ".td-textarea must define :focus-visible in web/src/styles/");

    const textareaInvalid = ALL_CSS_RULES.some(
      (rule) => /\.td-textarea\[aria-invalid=["']?true["']?\]/.test(rule.selector) && /border-color\s*:/.test(rule.body),
    );
    assert.ok(textareaInvalid, ".td-textarea must define [aria-invalid=\"true\"] border-color in web/src/styles/");

    const inputFlatFocusVisible = ALL_CSS_RULES.some(
      (rule) => /\.td-input-flat:focus-visible\b/.test(rule.selector) && /box-shadow\s*:\s*0\s+0\s+0\s+3px\s+var\(--brand-focus-ring\)/.test(rule.body),
    );
    assert.ok(inputFlatFocusVisible, ".td-input-flat must define :focus-visible with 3px --brand-focus-ring halo in web/src/styles/");

    const triggerFocusVisible = ALL_CSS_RULES.some((rule) => /\.td-label-trigger:focus-visible\b/.test(rule.selector));
    assert.ok(triggerFocusVisible, ".td-label-trigger must define :focus-visible in web/src/styles/");

    const menuSelectedHighlight = ALL_CSS_RULES.some(
      (rule) => /\.td-details-menu\s+button\[aria-selected=["']?true["']?\]/.test(rule.selector),
    );
    assert.ok(menuSelectedHighlight, ".td-details-menu must style button[aria-selected=\"true\"] in web/src/styles/");
  });

  it("verifies every td-icon-* modifier referenced in templates exists in web/src/styles/", () => {
    const cssWithoutComments = ALL_CSS.replace(/\/\*[\s\S]*?\*\//g, "");
    const defined = new Set(cssWithoutComments.match(/\.td-icon-[a-z0-9-]+\b/g)?.map((s) => s.slice(1)) ?? []);
    const missing = [];
    for (const file of VUE_FILES) {
      const refs = new Set(file.template.match(/\btd-icon-[a-z0-9-]+\b/g) ?? []);
      for (const cls of refs) {
        if (!defined.has(cls)) {
          missing.push(`${file.rel}: references undefined icon class .${cls}`);
        }
      }
    }
    assert.ok(defined.size > 0, "expected .td-icon-* modifiers to be defined in web/src/styles/");
    assert.deepEqual(missing, [], `undefined td-icon-* classes:\n${missing.join("\n")}`);
  });

  it("unifies every [data-modal-close] button onto td-iconbtn + <svg class=\"td-icon\"> with no bare ✕ glyph", () => {
    const violations = [];
    let count = 0;
    for (const file of VUE_FILES) {
      for (const openTag of scanOpenTags(file.template, ["button"])) {
        if (!hasHtmlAttr(openTag.raw, "data-modal-close")) continue;
        count += 1;
        const closeIdx = file.template.indexOf("</button>", openTag.end);
        const inner = closeIdx === -1 ? "" : file.template.slice(openTag.end, closeIdx);
        const classes = classTokens(openTag.raw);
        if (!classes.has("td-iconbtn")) {
          violations.push(`${file.rel}: [data-modal-close] button must carry td-iconbtn (${openTag.raw})`);
        }
        const svgs = scanOpenTags(inner, ["svg"]);
        const hasTdIconSvg = svgs.some((svg) => classTokens(svg.raw).has("td-icon"));
        if (!hasTdIconSvg) {
          violations.push(`${file.rel}: [data-modal-close] button must contain <svg class="td-icon">`);
        }
        if (/[✕×✖]|&times;/.test(inner)) {
          violations.push(`${file.rel}: [data-modal-close] button must not contain bare close character ✕`);
        }
      }
    }
    assert.ok(count >= 1, `expected to scan modal close buttons, found ${count}`);
    assert.deepEqual(violations, [], `modal close button violations:\n${violations.join("\n")}`);
  });

  it("binds :aria-invalid on validated form fields across drawer, access, create-project and routing panels", () => {
    const required = [
      ["web/src/components/detail/DetailDrawer.vue", "textarea", "data-detail-reopen-reason"],
      ["web/src/components/detail/DetailDrawer.vue", "textarea", "data-detail-send-back-note"],
      ["web/src/components/review/AccessPanel.vue", "input", "data-cidr-value"],
      ["web/src/components/create/CreateProjectModal.vue", "input", "data-create-project-name"],
      ["web/src/components/create/CreateProjectModal.vue", "input", "data-create-project-prefix"],
      ["web/src/components/board/RoutingRulesPanel.vue", "textarea", "data-routing-prompt"],
      ["web/src/components/board/RoutingRulesPanel.vue", "input", "data-routing-target-model"],
    ];
    const violations = [];
    for (const [rel, tagName, hook] of required) {
      const file = VUE_FILES.find((entry) => entry.rel === rel);
      assert.ok(file, `missing Vue file ${rel}`);
      const match = scanOpenTags(file.template, [tagName]).find((tag) => hasHtmlAttr(tag.raw, hook));
      if (!match) {
        violations.push(`${rel}: missing <${tagName} ${hook}>`);
      } else if (!/(?:^|\s)(?::|v-bind:)aria-invalid=/.test(match.raw)) {
        violations.push(`${rel}: <${tagName} ${hook}> must bind :aria-invalid`);
      }
    }
    assert.deepEqual(violations, [], `aria-invalid binding violations:\n${violations.join("\n")}`);
  });

  it("forbids native <select> in web/src/**/*.vue, retires .td-select CSS, and verifies UiSelect.vue shell (TP-0780)", () => {
    const selectViolations = [];
    for (const file of VUE_FILES) {
      for (const tag of scanOpenTags(file.template, ["select"])) {
        selectViolations.push(`${file.rel}: native <select> is forbidden — use UiSelect.vue (${tag.raw})`);
      }
    }
    assert.deepEqual(selectViolations, [], `native <select> violations:\n${selectViolations.join("\n")}`);

    const retiredCssRe = /\.(?:td-select|td-routing-kind-select)(?![\w-])/;
    const cssViolations = [];
    for (const rule of ALL_CSS_RULES) {
      if (retiredCssRe.test(rule.selector)) {
        cssViolations.push(`${rule.file}: retired selector "${rule.selector}" must be removed`);
      }
    }
    assert.deepEqual(cssViolations, [], `retired .td-select CSS violations:\n${cssViolations.join("\n")}`);

    const uiSelect = VUE_FILES.find((entry) => entry.rel === "web/src/components/ui/UiSelect.vue");
    assert.ok(uiSelect, "web/src/components/ui/UiSelect.vue must exist");

    const detailsTags = scanOpenTags(uiSelect.template, ["details"]);
    assert.equal(detailsTags.length, 1, "UiSelect.vue must render a single root <details>");
    const detailsClasses = classTokens(detailsTags[0].raw);
    assert.ok(detailsClasses.has("dropdown"), "UiSelect.vue <details> must carry class dropdown");
    assert.ok(hasHtmlAttr(detailsTags[0].raw, "data-dismiss-on-outside"), "UiSelect.vue <details> must carry data-dismiss-on-outside");

    const summaryTags = scanOpenTags(uiSelect.template, ["summary"]);
    assert.equal(summaryTags.length, 1, "UiSelect.vue must render one <summary>");
    const summaryClasses = classTokens(summaryTags[0].raw);
    for (const cls of ["btn", "btn-sm", "td-label-trigger"]) {
      assert.ok(summaryClasses.has(cls), `UiSelect.vue <summary> must carry class ${cls}`);
    }

    const svgTags = scanOpenTags(uiSelect.template, ["svg"]);
    assert.ok(
      svgTags.some((tag) => {
        const cls = classTokens(tag.raw);
        return cls.has("td-icon") && cls.has("td-icon-sm");
      }),
      "UiSelect.vue must include a 14px <svg class=\"td-icon td-icon-sm\"> caret",
    );

    const ulTags = scanOpenTags(uiSelect.template, ["ul"]);
    assert.equal(ulTags.length, 1, "UiSelect.vue must render one <ul> menu");
    const ulClasses = classTokens(ulTags[0].raw);
    for (const cls of ["dropdown-content", "menu", "td-details-menu"]) {
      assert.ok(ulClasses.has(cls), `UiSelect.vue <ul> must carry class ${cls}`);
    }
  });

  it("unifies all five modal surfaces onto UiModal.vue, retires .td-access-scrim/.td-scrim, and shares useFloatingMenu.js (TP-0781)", () => {
    const uiModal = VUE_FILES.find((entry) => entry.rel === "web/src/components/ui/UiModal.vue");
    assert.ok(uiModal, "web/src/components/ui/UiModal.vue must exist");

    const closeButtons = scanOpenTags(uiModal.template, ["button"]).filter((tag) => classTokens(tag.raw).has("td-iconbtn"));
    assert.ok(closeButtons.length >= 1, "UiModal.vue must render a .td-iconbtn close button");
    const modalSvgs = scanOpenTags(uiModal.template, ["svg"]);
    assert.ok(
      modalSvgs.some((tag) => classTokens(tag.raw).has("td-icon")),
      "UiModal.vue close button must contain <svg class=\"td-icon\">",
    );

    const darkBorderRule = ALL_CSS_RULES.some(
      (rule) => /html\[data-theme="dark"\]\s+\.td-modal-panel\b/.test(rule.selector) && /border-color\s*:\s*var\(--brand-border-strong\)/.test(rule.body),
    );
    assert.ok(darkBorderRule, ".td-modal-panel must define dark-theme --brand-border-strong border in web/src/styles/");

    const retiredScrimRe = /\.(?:td-access-scrim|td-scrim)(?![\w-])/;
    const scrimViolations = [];
    for (const rule of ALL_CSS_RULES) {
      if (retiredScrimRe.test(rule.selector)) {
        scrimViolations.push(`${rule.file}: retired scrim selector "${rule.selector}" must be removed`);
      }
    }
    assert.deepEqual(scrimViolations, [], `retired modal scrim CSS violations:\n${scrimViolations.join("\n")}`);

    const modalConsumers = [
      ["web/src/components/common/ConfirmDialog.vue", 1],
      ["web/src/components/create/CreateProjectModal.vue", 1],
      ["web/src/components/create/CreateTaskModal.vue", 1],
      ["web/src/components/review/AccessPanel.vue", 1],
      ["web/src/components/detail/DetailDrawer.vue", 2],
    ];
    for (const [rel, minCount] of modalConsumers) {
      const file = VUE_FILES.find((entry) => entry.rel === rel);
      assert.ok(file, `missing modal consumer ${rel}`);
      assert.match(file.source, /import\s+UiModal\s+from\s+["'][^"']*UiModal\.vue["']/, `${rel} must import UiModal.vue`);
      const usages = scanOpenTags(file.template, ["UiModal"]);
      assert.ok(usages.length >= minCount, `${rel} must render at least ${minCount} <UiModal> instance(s), found ${usages.length}`);

      // No hand-rolled modal scrim wrappers left in modal consumers (DetailDrawer's own drawer scrim [data-detail-overlay] is excluded).
      for (const divTag of scanOpenTags(file.template, ["div"])) {
        if (hasHtmlAttr(divTag.raw, "data-detail-overlay")) continue;
        const classes = classTokens(divTag.raw);
        if (classes.has("fixed") && classes.has("inset-0") && (classes.has("bg-(--brand-scrim)") || classes.has("td-scrim") || classes.has("td-access-scrim"))) {
          assert.fail(`${rel}: hand-rolled modal scrim must be replaced by UiModal.vue (${divTag.raw})`);
        }
      }
    }

    const floatingMenuPath = resolve(WEB_SRC, "composables/useFloatingMenu.js");
    assert.ok(existsSync(floatingMenuPath), "web/src/composables/useFloatingMenu.js must exist");

    const floatingConsumers = [
      "web/src/components/board/RoutingRulesPanel.vue",
      "web/src/components/combo/ComboField.vue",
      "web/src/components/detail/DetailDetailsTab.vue",
    ];
    for (const rel of floatingConsumers) {
      const file = VUE_FILES.find((entry) => entry.rel === rel);
      assert.ok(file, `missing floating-menu consumer ${rel}`);
      assert.match(file.source, /import\s+\{[^}]*\buseFloatingMenu\b[^}]*\}\s+from\s+["'][^"']*useFloatingMenu\.js["']/, `${rel} must import useFloatingMenu`);
    }

    const routingPanel = VUE_FILES.find((entry) => entry.rel === "web/src/components/board/RoutingRulesPanel.vue");
    assert.equal(
      /document\.addEventListener\(\s*["'](?:click|keydown)["']/.test(routingPanel.source),
      false,
      "RoutingRulesPanel.vue must delegate document click/keydown listeners to useFloatingMenu",
    );
  });

  it("enforces modular stylesheet layout, @layer components in primitives.css, and zero background: shorthands (TP-0782)", () => {
    const requiredStyles = [
      "app.css",
      "tokens.css",
      "base.css",
      "primitives.css",
      "shell.css",
      "views/board.css",
      "views/list.css",
      "views/activity.css",
      "views/waiting.css",
      "views/agents.css",
      "views/routing.css",
      "views/access.css",
    ];
    const present = new Set(CSS_FILES.map((file) => file.name));
    const missingFiles = requiredStyles.filter((name) => !present.has(name));
    assert.deepEqual(missingFiles, [], `missing modular stylesheets: ${missingFiles.join(", ")}`);

    const appCss = CSS_FILES.find((file) => file.name === "app.css");
    const appRules = parseLeafCssRules(appCss.css);
    assert.deepEqual(
      appRules.map((rule) => rule.selector),
      [],
      "web/src/styles/app.css must be a pure @import/@plugin entry with no leaf CSS rules",
    );

    const primitivesCss = CSS_FILES.find((file) => file.name === "primitives.css");
    assert.match(
      primitivesCss.css,
      /@layer\s+components\s*\{/,
      "web/src/styles/primitives.css must declare brand primitives inside @layer components",
    );

    const shorthandViolations = [];
    for (const rule of ALL_CSS_RULES) {
      if (/(?:^|[;\s])background\s*:/.test(rule.body)) {
        shorthandViolations.push(`${rule.file}: "${rule.selector}" uses background: shorthand (use background-color:)`);
      }
    }
    assert.deepEqual(
      shorthandViolations,
      [],
      `authored CSS background: shorthand violations:\n${shorthandViolations.join("\n")}`,
    );
  });

  it("enforces bidirectional .td-* class guard: zero ghost classes in templates/JS and zero dead classes in CSS (TP-0782)", () => {
    const cssWithoutComments = ALL_CSS.replace(/\/\*[\s\S]*?\*\//g, "");
    const defined = new Set(
      [...cssWithoutComments.matchAll(/\.(td-[a-z0-9-]+)(?![\w-])/g)].map((match) => match[1]),
    );

    const referenced = new Set();
    const ghostViolations = [];

    for (const file of VUE_FILES) {
      for (const cls of extractTemplateTdClasses(file.template)) {
        referenced.add(cls);
        if (!defined.has(cls)) {
          ghostViolations.push(`${file.rel}: template references undefined .${cls}`);
        }
      }
    }

    for (const file of JS_FILES) {
      for (const cls of extractJsHtmlTdClasses(file.source)) {
        referenced.add(cls);
        if (!defined.has(cls)) {
          ghostViolations.push(`${file.rel}: HTML builder references undefined .${cls}`);
        }
      }
    }

    const deadClasses = [...defined].filter((cls) => !referenced.has(cls)).sort();

    assert.ok(defined.size > 0, "expected defined .td-* classes in web/src/styles/");
    assert.deepEqual(ghostViolations, [], `ghost .td-* class violations:\n${ghostViolations.join("\n")}`);
    assert.deepEqual(
      deadClasses,
      [],
      `dead .td-* CSS classes (defined in web/src/styles/ but unreferenced in web/src/):\n${deadClasses.join("\n")}`,
    );
  });

  it("splits DetailDrawer.vue into 9 focused subcomponents and keeps the shell slim (TP-0783)", () => {
    const requiredSubcomponents = [
      ["DetailHeader", "data-detail-tabs"],
      ["DetailDetailsTab", 'data-detail-panel="details"'],
      ["DetailRelationsTab", 'data-detail-panel="relations"'],
      ["DetailActivityTab", 'data-detail-panel="activity"'],
      ["DetailReportsTab", 'data-detail-panel="reports"'],
      ["DetailAcceptanceTab", 'data-detail-panel="acceptance"'],
      ["DetailLeftoversTab", 'data-detail-panel="leftovers"'],
      ["DetailSessionsTab", 'data-detail-panel="sessions"'],
      ["DetailAttachmentPreview", "data-attachment-preview"],
    ];

    const drawer = VUE_FILES.find((entry) => entry.rel === "web/src/components/detail/DetailDrawer.vue");
    assert.ok(drawer, "web/src/components/detail/DetailDrawer.vue must exist");

    for (const [name, hook] of requiredSubcomponents) {
      const rel = `web/src/components/detail/${name}.vue`;
      const file = VUE_FILES.find((entry) => entry.rel === rel);
      assert.ok(file, `missing split subcomponent ${rel}`);
      assert.ok(file.template.includes(hook), `${rel} must own ${hook}`);
      assert.match(
        drawer.source,
        new RegExp(`import\\s+${name}\\s+from\\s+["']\\./${name}\\.vue["']`),
        `DetailDrawer.vue must import ${name}.vue`,
      );
      assert.ok(
        scanOpenTags(drawer.template, [name]).length >= 1,
        `DetailDrawer.vue must render <${name}>`,
      );
    }

    const lineCount = drawer.source.split("\n").length;
    assert.ok(
      lineCount <= 700,
      `DetailDrawer.vue must remain a slim shell/orchestrator (<= 700 lines), found ${lineCount}`,
    );
  });

  it("documents frontend UI primitive rules and guards in AGENTS.md and rule-enforcement-map.md (TP-0783)", () => {
    const agentsMd = readFileSync(resolve(ROOT, "AGENTS.md"), "utf8");
    for (const token of [
      "UiSelect.vue",
      "<select>",
      "td-textarea",
      "td-iconbtn",
      "background:",
      ".td-*",
      "test/web/ui-primitives.test.mjs",
      "web/scripts/dom-smoke.mjs",
    ]) {
      assert.ok(agentsMd.includes(token), `AGENTS.md must document ${token}`);
    }

    const mapMd = readFileSync(resolve(ROOT, "docs/agents/rule-enforcement-map.md"), "utf8");
    for (const token of [
      "UiSelect.vue",
      "UiModal.vue",
      "useFloatingMenu.js",
      "@layer components",
      "background:",
      ".td-*",
      "DetailDetailsTab",
      "DetailHeader.vue",
      "test/web/ui-primitives.test.mjs",
      "web/scripts/dom-smoke.mjs",
    ]) {
      assert.ok(mapMd.includes(token), `docs/agents/rule-enforcement-map.md must document ${token}`);
    }
  });

  it("converges ToastRegion, error alerts, icon buttons and ActivityView detail collapse onto daisyUI toast/alert/btn/collapse (TP-0786)", () => {
    // 1. ToastRegion.vue → daisyUI .toast + .alert
    const toastFile = VUE_FILES.find((entry) => entry.rel === "web/src/components/shell/ToastRegion.vue");
    assert.ok(toastFile, "missing web/src/components/shell/ToastRegion.vue");

    const toastRegions = scanOpenTags(toastFile.template, ["div"]).filter((tag) => hasHtmlAttr(tag.raw, "data-toast-region"));
    assert.equal(toastRegions.length, 1, "ToastRegion.vue must render one [data-toast-region]");
    for (const cls of ["toast", "toast-end", "toast-bottom"]) {
      assert.ok(classTokens(toastRegions[0].raw).has(cls), `ToastRegion [data-toast-region] must carry daisyUI class ${cls}`);
    }

    const toastItems = scanOpenTags(toastFile.template, ["div"]).filter((tag) => hasHtmlAttr(tag.raw, "data-toast"));
    assert.ok(toastItems.length >= 2, `ToastRegion.vue must render template + live [data-toast] items, found ${toastItems.length}`);
    for (const item of toastItems) {
      const classes = classTokens(item.raw);
      for (const cls of ["alert", "td-toast"]) {
        assert.ok(classes.has(cls), `ToastRegion [data-toast] must carry class ${cls} (${item.raw})`);
      }
    }

    const toastBaseRule = ALL_CSS_RULES.find((rule) => rule.selector === ".td-toast");
    assert.ok(toastBaseRule, ".td-toast rule must exist in web/src/styles/");
    assert.equal(/\bdisplay\s*:\s*flex\b/.test(toastBaseRule.body), false, ".td-toast must inherit layout from daisyUI .alert instead of hand-rolling display: flex");
    assert.equal(/\bborder-radius\s*:/.test(toastBaseRule.body), false, ".td-toast must inherit border-radius from daisyUI .alert");

    // 2. Error alerts (.td-error and .td-routing-bootstrap-error) → daisyUI .alert.alert-vertical
    const appFile = VUE_FILES.find((entry) => entry.rel === "web/src/App.vue");
    assert.ok(appFile, "missing web/src/App.vue");
    const errorEl = scanOpenTags(appFile.template, ["div"]).find((tag) => hasHtmlAttr(tag.raw, "data-error-state"));
    assert.ok(errorEl, "App.vue must render [data-error-state]");
    for (const cls of ["alert", "alert-vertical", "td-error"]) {
      assert.ok(classTokens(errorEl.raw).has(cls), `App.vue [data-error-state] must carry class ${cls}`);
    }

    const routingFile = VUE_FILES.find((entry) => entry.rel === "web/src/components/board/RoutingRulesPanel.vue");
    assert.ok(routingFile, "missing web/src/components/board/RoutingRulesPanel.vue");
    const bootstrapErrEl = scanOpenTags(routingFile.template, ["div"]).find((tag) => hasHtmlAttr(tag.raw, "data-routing-bootstrap-error"));
    assert.ok(bootstrapErrEl, "RoutingRulesPanel.vue must render [data-routing-bootstrap-error]");
    for (const cls of ["alert", "alert-vertical", "td-routing-bootstrap-error"]) {
      assert.ok(classTokens(bootstrapErrEl.raw).has(cls), `RoutingRulesPanel [data-routing-bootstrap-error] must carry class ${cls}`);
    }

    for (const selector of [".td-error", ".td-routing-bootstrap-error"]) {
      const rule = ALL_CSS_RULES.find((entry) => entry.selector === selector);
      assert.ok(rule, `${selector} rule must exist in web/src/styles/`);
      assert.equal(/\bdisplay\s*:\s*flex\b/.test(rule.body), false, `${selector} must inherit layout from daisyUI .alert instead of display: flex`);
      assert.equal(/\bflex-direction\s*:\s*column\b/.test(rule.body), false, `${selector} must inherit vertical stack from daisyUI .alert-vertical`);
    }

    // 3. Icon buttons (.td-iconbtn) → daisyUI .btn.btn-ghost.btn-square + 32/28/26/24px contracts
    const iconBtnViolations = [];
    let iconBtnCount = 0;
    for (const file of VUE_FILES) {
      for (const tag of scanOpenTags(file.template, ["button"])) {
        const classes = classTokens(tag.raw);
        if (!classes.has("td-iconbtn")) continue;
        iconBtnCount += 1;
        const missing = ["btn", "btn-ghost", "btn-square"].filter((cls) => !classes.has(cls));
        if (missing.length > 0) {
          iconBtnViolations.push(`${file.rel}: .td-iconbtn missing [${missing.join(", ")}] (${tag.raw})`);
        }
      }
    }
    assert.ok(iconBtnCount >= 18, `expected to scan all .td-iconbtn buttons, found ${iconBtnCount}`);
    assert.deepEqual(iconBtnViolations, [], `.td-iconbtn daisyUI violations:\n${iconBtnViolations.join("\n")}`);

    const iconBtnRule = ALL_CSS_RULES.find((rule) => rule.selector === ".td-iconbtn");
    assert.ok(iconBtnRule, ".td-iconbtn rule must exist in web/src/styles/");
    assert.match(iconBtnRule.body, /--size\s*:\s*32px\b/, ".td-iconbtn must declare 32px default via daisyUI --size token");
    assert.equal(/\bdisplay\s*:\s*inline-flex\b/.test(iconBtnRule.body), false, ".td-iconbtn must inherit display from daisyUI .btn");
    assert.equal(/\bcursor\s*:\s*pointer\b/.test(iconBtnRule.body), false, ".td-iconbtn must inherit cursor from daisyUI .btn");
    assert.equal(
      ALL_CSS_RULES.some((rule) => /\.td-iconbtn:disabled:hover\b/.test(rule.selector)),
      false,
      "redundant .td-iconbtn:disabled:hover rule must be removed (daisyUI .btn:disabled handles pointer-events: none)",
    );
    assert.ok(
      ALL_CSS_RULES.some(
        (rule) =>
          /\.td-iconbtn:focus-visible\b/.test(rule.selector) &&
          /outline\s*:\s*2px\s+solid\s+var\(--brand-accent\)/.test(rule.body) &&
          /box-shadow\s*:\s*0\s+0\s+0\s+4px\s+var\(--brand-focus-ring\)/.test(rule.body),
      ),
      ".td-iconbtn:focus-visible must preserve the brand 2px --brand-accent outline and 4px --brand-focus-ring halo",
    );

    const sizeContracts = [
      [".td-cidr-row .td-iconbtn", /--size\s*:\s*28px\b/],
      [".td-routing-act", /--size\s*:\s*26px\b/],
      [".td-col-add", /--size\s*:\s*24px\b/],
      [".td-activity-open", /--size\s*:\s*24px\b/],
      [".td-waiting-open", /\bheight\s*:\s*24px\b/],
    ];
    for (const [selector, pattern] of sizeContracts) {
      const matched = ALL_CSS_RULES.some((rule) => rule.selector === selector && pattern.test(rule.body));
      assert.ok(matched, `${selector} must preserve its icon button size contract (${pattern})`);
    }

    // 4. ActivityView [data-activity-detail] → daisyUI .collapse / .collapse-title / .collapse-content
    const activityFile = VUE_FILES.find((entry) => entry.rel === "web/src/components/board/ActivityView.vue");
    assert.ok(activityFile, "missing web/src/components/board/ActivityView.vue");

    const detailTags = scanOpenTags(activityFile.template, ["details"]).filter((tag) => hasHtmlAttr(tag.raw, "data-activity-detail"));
    assert.equal(detailTags.length, 1, "ActivityView.vue must render one native <details data-activity-detail>");
    for (const cls of ["collapse", "td-activity-detail"]) {
      assert.ok(classTokens(detailTags[0].raw).has(cls), `ActivityView [data-activity-detail] must carry class ${cls}`);
    }

    const detailCloseIdx = activityFile.template.indexOf("</details>", detailTags[0].end);
    assert.ok(detailCloseIdx > detailTags[0].end, "ActivityView [data-activity-detail] must have closing </details>");
    const detailInner = activityFile.template.slice(detailTags[0].end, detailCloseIdx);

    const detailSummary = scanOpenTags(detailInner, ["summary"])[0];
    assert.ok(detailSummary, "ActivityView [data-activity-detail] must contain <summary>");
    assert.ok(classTokens(detailSummary.raw).has("collapse-title"), "ActivityView detail <summary> must carry daisyUI class collapse-title");

    const detailList = scanOpenTags(detailInner, ["ul"]).find((tag) => classTokens(tag.raw).has("td-activity-changes"));
    assert.ok(detailList, "ActivityView [data-activity-detail] must contain <ul class=\"... td-activity-changes\">");
    assert.ok(classTokens(detailList.raw).has("collapse-content"), "ActivityView .td-activity-changes must carry daisyUI class collapse-content");

    assert.equal(
      ALL_CSS_RULES.some((rule) => /\.td-activity-detail\s*>\s*summary::-webkit-details-marker/.test(rule.selector)),
      false,
      "redundant .td-activity-detail > summary::-webkit-details-marker must be removed (inherited from daisyUI .collapse)",
    );
  });

  it("codifies the 3 retained non-daisyUI exceptions (sr-only file input, MarkdownEditor overlay textarea, .td-drawer) (TP-0786)", () => {
    assert.equal(RETAINED_NON_DAISYUI_EXCEPTIONS.length, 3, "retained non-daisyUI exceptions list must contain exactly 3 items");
    assert.deepEqual(
      RETAINED_NON_DAISYUI_EXCEPTIONS.map((item) => item.id),
      [
        "detail-sr-only-file-input",
        "markdown-editor-overlay-textarea",
        "detail-overlay-drawer",
      ],
    );

    // Exact HTML attribute boundary check: hyphenated `data-*` attributes must never prefix-match sibling hooks.
    assert.equal(hasHtmlAttr('<aside class="td-drawer" data-detail-drawer tabindex="-1">', "data-detail-drawer"), true);
    assert.equal(hasHtmlAttr('<aside class="td-drawer" data-detail-drawer tabindex="-1">', "data-detail"), false);
    assert.equal(hasHtmlAttr('<aside class="td-drawer" data-detail-foo tabindex="-1">', "data-detail-drawer"), false);
    assert.equal(hasHtmlAttr('<div class="toast" data-toast-region>', "data-toast"), false);
    assert.equal(hasHtmlAttr('<div class="alert td-toast" data-toast>', "data-toast"), true);
    assert.equal(hasHtmlAttr('<div :data-detail-drawer="open">', "data-detail-drawer"), false);

    // Every whitelisted exception exists with its exact non-daisyUI contract.
    for (const exception of RETAINED_NON_DAISYUI_EXCEPTIONS) {
      const file = VUE_FILES.find((entry) => entry.rel === exception.file);
      assert.ok(file, `missing retained exception file ${exception.file}`);
      const match = scanOpenTags(file.template, [exception.tag]).find((tag) => hasHtmlAttr(tag.raw, exception.hook));
      assert.ok(match, `${exception.file}: missing <${exception.tag} ${exception.hook}> for retained exception ${exception.id}`);
    }

    // 1. Every <input type="file"> across web/src must be the single whitelisted sr-only file input (no daisyUI file-input drift).
    const fileInputViolations = [];
    let fileInputCount = 0;
    for (const file of VUE_FILES) {
      for (const tag of scanOpenTags(file.template, ["input"])) {
        const type = (readStaticAttr(tag.raw, "type") ?? "text").toLowerCase();
        if (type !== "file") continue;
        fileInputCount += 1;
        const classes = classTokens(tag.raw);
        if (file.rel !== "web/src/components/detail/DetailDetailsTab.vue" || !classes.has("sr-only") || !hasHtmlAttr(tag.raw, "data-attachment-file")) {
          fileInputViolations.push(`${file.rel}: unexpected <input type="file"> outside retained exception (${tag.raw})`);
        }
        if (classes.has("file-input")) {
          fileInputViolations.push(`${file.rel}: hidden sr-only file input must not mix in daisyUI file-input (${tag.raw})`);
        }
      }
    }
    assert.equal(fileInputCount, 1, `expected exactly 1 retained sr-only <input type="file">, found ${fileInputCount}`);
    assert.deepEqual(fileInputViolations, [], `file input exception violations:\n${fileInputViolations.join("\n")}`);

    // 2. MarkdownEditor transparent overlay <textarea> stays stacked over <pre data-md-highlight> without daisyUI textarea.
    const mdFile = VUE_FILES.find((entry) => entry.rel === "web/src/components/create/MarkdownEditor.vue");
    const mdTextarea = scanOpenTags(mdFile.template, ["textarea"]).find((tag) => hasHtmlAttr(tag.raw, "data-md-source"));
    const mdClasses = classTokens(mdTextarea.raw);
    assert.ok(mdClasses.has("td-md-text") && mdClasses.has("td-md-source"), "MarkdownEditor <textarea> must keep td-md-text td-md-source overlay classes");
    assert.equal(mdClasses.has("textarea"), false, "MarkdownEditor overlay <textarea> must not carry daisyUI textarea");
    assert.ok(scanOpenTags(mdFile.template, ["pre"]).some((tag) => hasHtmlAttr(tag.raw, "data-md-highlight")), "MarkdownEditor must keep paired <pre data-md-highlight>");

    // 3. DetailDrawer stays a fixed overlay .td-drawer (never daisyUI .drawer page wrapper).
    const drawerFile = VUE_FILES.find((entry) => entry.rel === "web/src/components/detail/DetailDrawer.vue");
    const drawerAside = scanOpenTags(drawerFile.template, ["aside"]).find((tag) => hasHtmlAttr(tag.raw, "data-detail-drawer"));
    assert.ok(drawerAside, "DetailDrawer.vue must render <aside data-detail-drawer>");
    const drawerClasses = classTokens(drawerAside.raw);
    assert.ok(drawerClasses.has("td-drawer"), "DetailDrawer <aside data-detail-drawer> must keep .td-drawer");
    assert.equal(drawerClasses.has("drawer"), false, "DetailDrawer overlay <aside> must not adopt daisyUI .drawer layout wrapper");
  });

  it("upgrades non-clipping toolbar & action icon controls onto daisyUI .tooltip with direction, reactive :data-tip and zero duplicate title (TP-0787)", () => {
    const DIRECTIONS = ["tooltip-top", "tooltip-bottom", "tooltip-left", "tooltip-right"];

    // 1. Global invariant on every `.tooltip` element in `web/src/**/*.vue`:
    //    explicit direction + reactive `:data-tip` + zero native `title`/`:title`.
    const tooltipViolations = [];
    let tooltipCount = 0;
    for (const file of VUE_FILES) {
      for (const tag of scanOpenTags(file.template, ["button", "span", "a", "div"])) {
        const classes = classTokens(tag.raw);
        if (!classes.has("tooltip")) continue;
        tooltipCount += 1;
        if (!DIRECTIONS.some((dir) => classes.has(dir))) {
          tooltipViolations.push(`${file.rel}: .tooltip missing explicit direction modifier (${tag.raw})`);
        }
        if (!/(?:^|\s)(?::|v-bind:)data-tip=/.test(tag.raw)) {
          tooltipViolations.push(`${file.rel}: .tooltip must bind reactive :data-tip for en/zh switching (${tag.raw})`);
        }
        if (/(?:^|\s)(?::|v-bind:)?title=/.test(tag.raw)) {
          tooltipViolations.push(`${file.rel}: .tooltip must not keep native title/:title (causes double tooltips) (${tag.raw})`);
        }
        if (tag.tag === "button" && !/(?:^|\s)(?::|v-bind:)?aria-label=/.test(tag.raw)) {
          tooltipViolations.push(`${file.rel}: <button class="... tooltip"> must preserve aria-label (${tag.raw})`);
        }
      }
    }
    assert.ok(tooltipCount >= 24, `expected >= 24 upgraded .tooltip elements across toolbar/action surfaces, found ${tooltipCount}`);
    assert.deepEqual(tooltipViolations, [], `daisyUI .tooltip violations:\n${tooltipViolations.join("\n")}`);

    // 2. Explicit surface matrix: every non-clipping toolbar & action control carries expected direction + reactive `:data-tip`.
    const requiredTooltips = [
      ["web/src/components/shell/TopBar.vue", "button", "data-filter-toggle", ["tooltip-bottom"]],
      ["web/src/components/shell/TopBar.vue", "span", "data-revision-label", ["tooltip-bottom", "tooltip-end"]],
      ["web/src/components/shell/SidebarFooter.vue", "button", "data-theme-switch", ["tooltip-top", "tooltip-start"]],
      ["web/src/components/shell/SidebarFooter.vue", "button", "data-lang-select", ["tooltip-top"]],
      ["web/src/components/shell/SidebarFooter.vue", "button", "data-access-open", ["tooltip-top", "tooltip-end"]],
      ["web/src/components/board/Column.vue", "button", "data-column-add", ["tooltip-bottom"]],
      ["web/src/components/board/RoutingRulesPanel.vue", "button", "data-routing-move-up", ["tooltip-left"]],
      ["web/src/components/board/RoutingRulesPanel.vue", "button", "data-routing-move-down", ["tooltip-left"]],
      ["web/src/components/board/RoutingRulesPanel.vue", "button", "data-routing-delete", ["tooltip-left"]],
      ["web/src/components/review/AccessPanel.vue", "button", "data-cidr-add", ["tooltip-left"]],
      ["web/src/components/review/AccessPanel.vue", "button", "data-cidr-remove", ["tooltip-left"]],
      ["web/src/components/review/AccessPanel.vue", "button", "data-token-reveal", ["tooltip-left"]],
      ["web/src/components/review/AccessPanel.vue", "button", "data-token-copy", ["tooltip-left"]],
      ["web/src/components/review/AccessPanel.vue", "button", "data-token-reset", ["tooltip-left"]],
      ["web/src/components/detail/DetailHeader.vue", "button", "data-detail-close", ["tooltip-left"]],
      ["web/src/components/detail/DetailAttachmentPreview.vue", "button", "data-attachment-preview-close", ["tooltip-left"]],
      ["web/src/components/detail/DetailDetailsTab.vue", "button", "data-detail-description-edit", ["tooltip-left"]],
      ["web/src/components/detail/DetailDetailsTab.vue", "button", "data-attachment-open", ["tooltip-left"]],
      ["web/src/components/detail/DetailDetailsTab.vue", "button", "data-attachment-download", ["tooltip-left"]],
      ["web/src/components/detail/DetailDetailsTab.vue", "button", "data-attachment-remove", ["tooltip-left"]],
      ["web/src/components/detail/DetailRelationsTab.vue", "button", "data-detail-depends-remove", ["tooltip-left"]],
      ["web/src/components/board/ActivityView.vue", "button", "data-activity-open", ["tooltip-left"]],
    ];
    for (const [rel, tagName, hook, expectedDirs] of requiredTooltips) {
      const file = VUE_FILES.find((entry) => entry.rel === rel);
      assert.ok(file, `missing Vue file ${rel}`);
      const matches = scanOpenTags(file.template, [tagName]).filter((tag) => hasHtmlAttr(tag.raw, hook));
      assert.ok(matches.length >= 1, `${rel}: missing <${tagName} ${hook}>`);
      for (const match of matches) {
        const classes = classTokens(match.raw);
        for (const cls of ["tooltip", ...expectedDirs]) {
          assert.ok(classes.has(cls), `${rel}: <${tagName} ${hook}> must carry class ${cls} (${match.raw})`);
        }
        assert.match(match.raw, /(?:^|\s)(?::|v-bind:)data-tip=/, `${rel}: <${tagName} ${hook}> must bind :data-tip`);
      }
    }

    // 3. RoutingRulesPanel row actions preserve their `data-i18n-title` hooks alongside `:data-tip`.
    const routingFile = VUE_FILES.find((entry) => entry.rel === "web/src/components/board/RoutingRulesPanel.vue");
    for (const [hook, key] of [
      ["data-routing-move-up", "routing.rule.moveUp"],
      ["data-routing-move-down", "routing.rule.moveDown"],
      ["data-routing-delete", "routing.rule.delete"],
    ]) {
      const btn = scanOpenTags(routingFile.template, ["button"]).find((tag) => hasHtmlAttr(tag.raw, hook));
      assert.equal(readStaticAttr(btn.raw, "data-i18n-title"), key, `RoutingRulesPanel [${hook}] must preserve data-i18n-title="${key}"`);
    }

    // 4. Every `UiModal.vue` close button and `ComboField.vue` `.td-combo-clear` carry `.tooltip.tooltip-left` + `:data-tip`.
    const uiModal = VUE_FILES.find((entry) => entry.rel === "web/src/components/ui/UiModal.vue");
    const modalCloseBtns = scanOpenTags(uiModal.template, ["button"]).filter((tag) => classTokens(tag.raw).has("td-iconbtn"));
    assert.equal(modalCloseBtns.length, 3, `UiModal.vue must have 3 close button template branches, found ${modalCloseBtns.length}`);
    for (const btn of modalCloseBtns) {
      const cls = classTokens(btn.raw);
      assert.ok(cls.has("tooltip") && cls.has("tooltip-left"), `UiModal close button must carry tooltip tooltip-left (${btn.raw})`);
      assert.match(btn.raw, /(?:^|\s):data-tip=/, `UiModal close button must bind :data-tip (${btn.raw})`);
    }

    const comboFile = VUE_FILES.find((entry) => entry.rel === "web/src/components/combo/ComboField.vue");
    const comboClear = scanOpenTags(comboFile.template, ["button"]).find((tag) => classTokens(tag.raw).has("td-combo-clear"));
    assert.ok(comboClear, "ComboField.vue must render .td-combo-clear");
    assert.ok(
      classTokens(comboClear.raw).has("tooltip") && classTokens(comboClear.raw).has("tooltip-left"),
      "ComboField .td-combo-clear must carry tooltip tooltip-left",
    );
    // `.td-chip-remove` inside `.td-chip` (`overflow: hidden`) MUST stay native `title` (no `.tooltip`).
    const comboChipRemove = scanOpenTags(comboFile.template, ["button"]).find((tag) => classTokens(tag.raw).has("td-chip-remove"));
    assert.ok(comboChipRemove, "ComboField.vue must render .td-chip-remove");
    assert.equal(classTokens(comboChipRemove.raw).has("tooltip"), false, "ComboField .td-chip-remove sits inside overflow:hidden .td-chip and must retain native title");
    assert.match(comboChipRemove.raw, /(?:^|\s):title=/, "ComboField .td-chip-remove must retain native :title");
  });

  it("enforces anti-clipping container rules and freezes retained native title boundaries (TP-0787)", () => {
    // 1. Clipped / scrollable data views must NOT apply CSS `.tooltip` inside overflow-clipped containers.
    const clippedNoTooltipFiles = [
      "web/src/components/board/Card.vue",
      "web/src/components/board/ListView.vue",
      "web/src/components/board/AgentsView.vue",
      "web/src/components/board/WaitingView.vue",
      "web/src/components/detail/DetailSessionsTab.vue",
      "web/src/components/detail/DetailAcceptanceTab.vue",
      "web/src/components/detail/DetailReportsTab.vue",
      "web/src/components/detail/DetailActivityTab.vue",
      "web/src/components/shell/Sidebar.vue",
    ];
    for (const rel of clippedNoTooltipFiles) {
      const file = VUE_FILES.find((entry) => entry.rel === rel);
      assert.ok(file, `missing Vue file ${rel}`);
      const hasTooltip = scanOpenTags(file.template, ["button", "span", "div", "a", "time", "dd"]).some((tag) =>
        classTokens(tag.raw).has("tooltip"),
      );
      assert.equal(hasTooltip, false, `${rel} contains overflow-clipped content and must not apply CSS .tooltip`);
    }

    // 2. Every file with remaining native `title`/`:title` on HTML elements is accounted for in `RETAINED_NATIVE_TITLE_BOUNDARIES`.
    const allowedNativeFiles = new Set(RETAINED_NATIVE_TITLE_BOUNDARIES.map((entry) => entry.file));
    const nativeTitleUnexpected = [];
    for (const file of VUE_FILES) {
      for (const tag of scanOpenTags(file.template, ["button", "span", "div", "a", "time", "dd", "iframe"])) {
        if (!/(?:^|\s)(?::|v-bind:)?title=/.test(tag.raw)) continue;
        if (!allowedNativeFiles.has(file.rel)) {
          nativeTitleUnexpected.push(`${file.rel}: unexpected native title outside RETAINED_NATIVE_TITLE_BOUNDARIES (${tag.raw})`);
        }
      }
    }
    assert.deepEqual(nativeTitleUnexpected, [], `unclassified native title attributes:\n${nativeTitleUnexpected.join("\n")}`);

    // 3. Anti-clipping CSS guarantees: `.td-sidebar` is overflow:visible (`.td-sidebar-scroll` scrolls),
    //    `.td-cidr-list` drops `overflow: hidden`, and `primitives.css` hides inactive tooltip pseudo-elements.
    const sidebarRule = ALL_CSS_RULES.find((rule) => rule.selector === ".td-sidebar");
    assert.ok(sidebarRule, ".td-sidebar rule must exist");
    assert.match(sidebarRule.body, /\boverflow\s*:\s*visible\b/, ".td-sidebar must use overflow: visible so SidebarFooter tooltips are never clipped");
    const sidebarScrollRule = ALL_CSS_RULES.find((rule) => rule.selector === ".td-sidebar-scroll");
    assert.ok(sidebarScrollRule && /\boverflow-y\s*:\s*auto\b/.test(sidebarScrollRule.body), ".td-sidebar-scroll must own overflow-y: auto");

    const cidrListRule = ALL_CSS_RULES.find((rule) => rule.selector === ".td-cidr-list");
    assert.ok(cidrListRule, ".td-cidr-list rule must exist");
    assert.equal(/\boverflow\s*:\s*hidden\b/.test(cidrListRule.body), false, ".td-cidr-list must not use overflow: hidden (clips [data-cidr-remove] tooltip)");

    const tooltipHideRule = ALL_CSS_RULES.find(
      (rule) => /\.tooltip:not\(:hover\)/.test(rule.selector) && /\bdisplay\s*:\s*none\b/.test(rule.body),
    );
    assert.ok(tooltipHideRule, "primitives.css must hide inactive .tooltip pseudo-elements from layout to prevent horizontal overflow at rest");

    const tooltipFocusRule = ALL_CSS_RULES.find(
      (rule) => /\.tooltip\[data-tip\][^,]*:focus-visible::before/.test(rule.selector) && /\bopacity\s*:\s*(?:100%|1)(?=[;\s}]|$)/.test(rule.body),
    );
    assert.ok(tooltipFocusRule, "primitives.css must activate .tooltip on direct :focus-visible");

    // 4. Tooltip anti-clipping rule is registered in AGENTS.md & docs/agents/rule-enforcement-map.md.
    const agentsMd = readFileSync(resolve(ROOT, "AGENTS.md"), "utf8");
    assert.ok(agentsMd.includes("data-tip"), "AGENTS.md must document daisyUI tooltip (data-tip) anti-clipping rule");
    const mapMd = readFileSync(resolve(ROOT, "docs/agents/rule-enforcement-map.md"), "utf8");
    assert.ok(mapMd.includes("data-tip") && mapMd.includes("TP-0787"), "docs/agents/rule-enforcement-map.md must document TP-0787 tooltip & anti-clipping guard");
  });
});
