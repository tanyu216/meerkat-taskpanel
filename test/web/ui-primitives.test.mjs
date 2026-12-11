/**
 * Static UI-primitive guard for `web/src/` (TP-0779 · Step 1).
 *
 * Browser-free, millisecond-fast checks over authored Vue templates and CSS
 * stylesheets so form controls, toggle switches, icons and modal close buttons
 * stay on one canonical pattern and cannot silently drift back:
 *
 *   1. `<textarea>` — every textarea carries `td-textarea` (except the
 *      highlight-overlay `MarkdownEditor.vue` which carries `td-md-source`) and
 *      never mixes in `td-input` or daisyUI's bare `textarea` classes.
 *   2. `<input type="text|search">` — every text/search input carries
 *      `input input-sm td-input` (`ComboField.vue` is a temporary explicit
 *      whitelist retired in TP-0781).
 *   3. Toggle switches — every `<input type="checkbox">` with `toggle` uses the
 *      single canonical `toggle toggle-sm td-toggle` size.
 *   4. Form CSS overrides — `.td-input`, `.td-textarea`, `.td-select`, and
 *      `.td-label-trigger` never use the `background:` shorthand (which wipes
 *      out daisyUI's `background-image` caret), `.td-icon` declares its 16×16px
 *      default, and `.td-textarea` declares `:focus-visible` + `[aria-invalid="true"]`.
 *   5. `td-icon-*` classes — every `td-icon-*` modifier used in `.vue`
 *      templates has a definition in `web/src/styles/`.
 *   6. Modal close buttons — every `[data-modal-close]` button uses `td-iconbtn`
 *      with an inline `<svg class="td-icon">`, never a bare `✕` character.
 */

import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { dirname, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, it } from "node:test";

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(HERE, "../..");
const WEB_SRC = resolve(ROOT, "web/src");
const STYLE_DIR = resolve(ROOT, "web/src/styles");

/**
 * Temporary explicit whitelist for `ComboField.vue`, whose `<input>` receives
 * its class list via `v-bind="inputAttrs"` and is converged in TP-0781.
 */
const COMBO_INPUT_WHITELIST = new Set(["web/src/components/combo/ComboField.vue"]);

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

const CSS_FILES = walkFiles(STYLE_DIR, ".css").map((file) => ({
  ...file,
  css: readFileSync(file.abs, "utf8"),
}));

const ALL_CSS = CSS_FILES.map((file) => file.css).join("\n");
const ALL_CSS_RULES = CSS_FILES.flatMap((file) =>
  parseLeafCssRules(file.css).map((rule) => ({ ...rule, file: file.rel })),
);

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

  it("unifies every text/search <input> onto input input-sm td-input (ComboField temporarily whitelisted)", () => {
    const violations = [];
    let count = 0;
    for (const file of VUE_FILES) {
      if (COMBO_INPUT_WHITELIST.has(file.rel)) continue;
      for (const tag of scanOpenTags(file.template, ["input"])) {
        const type = (readStaticAttr(tag.raw, "type") ?? "text").toLowerCase();
        if (type !== "text" && type !== "search") continue;
        count += 1;
        const classes = classTokens(tag.raw);
        const missing = ["input", "input-sm", "td-input"].filter((cls) => !classes.has(cls));
        if (missing.length > 0) {
          violations.push(`${file.rel}: <input type="${type}"> missing [${missing.join(", ")}] (${tag.raw})`);
        }
      }
    }
    assert.ok(count >= 9, `expected to scan all text/search inputs, found ${count}`);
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

  it("forbids background: shorthand on form override classes and requires .td-icon 16px default + .td-textarea focus-visible/aria-invalid", () => {
    const formClassRe = /\.(?:td-input|td-textarea|td-select|td-label-trigger)(?![\w-])/;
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
        if (!/\bdata-modal-close\b/.test(openTag.raw)) continue;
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
    assert.ok(count >= 2, `expected to scan modal close buttons, found ${count}`);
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
      const match = scanOpenTags(file.template, [tagName]).find((tag) => new RegExp(`\\b${hook}\\b`).test(tag.raw));
      if (!match) {
        violations.push(`${rel}: missing <${tagName} ${hook}>`);
      } else if (!/(?:^|\s)(?::|v-bind:)aria-invalid=/.test(match.raw)) {
        violations.push(`${rel}: <${tagName} ${hook}> must bind :aria-invalid`);
      }
    }
    assert.deepEqual(violations, [], `aria-invalid binding violations:\n${violations.join("\n")}`);
  });
});
