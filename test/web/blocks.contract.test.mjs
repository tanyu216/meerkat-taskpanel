/**
 * The block contract's own test: it validates the **module**, not the DOM.
 *
 * `blocks.contract.mjs` transcribes `design/BLOCKS.md` (B01–B25 + the ten
 * consistency items) into assertion data. Nothing here needs a browser or a build:
 * this suite must be green today, before `web/` exists, and it runs in the container
 * as part of the ordinary `node --test` pass. The assertions that need a live DOM live
 * in `BROWSER_LAYER_RULES` and are executed later by the browser-layer suite.
 *
 * ## The BLOCKS.md header-count discrepancy (why no prose number is ever asserted)
 *
 * BLOCKS.md's header contradicts its own body and the shipped DOM. The two claims
 * `STALE_PROSE_COUNTS` keeps — "**252** `data-i18n*` hooks" and "**198** catalogue
 * keys" — were already wrong when they were written; measured today against
 * `design/prototype/index.html` and `design/prototype/app.js`, the document carries **890**
 * `data-i18n*` attributes (583 `data-i18n` + 195 `-arg` + 88 `-aria-label` +
 * 17 `-title` + 7 `-placeholder`) and the prototype's `MESSAGES` holds **339 keys per
 * language** (en = 339, zh = 339, exact parity; the shipped extraction drops the
 * prototype-only keys). Only the
 * "7 columns · 18 cards · 18 detail templates" line survives measurement. A contract
 * that quoted "252" or "198" would be wrong the day it was written, and one that
 * asserted "18 cards" would freeze a demo fixture into the spec. So every count in the
 * contract is either a domain-fixed multiplicity (7 statuses ⇒ 7 columns, 3 nav items,
 * 2 views, 2 languages, 3 editor modes), a relation the rule kind expresses without a
 * number, or a `manual` note; the stale claims are exported as `STALE_PROSE_COUNTS` and
 * this suite proves none of them leaked into a rule.
 *
 * **Those recorded numbers are re-measured, never restated.** The counts in
 * `STALE_PROSE_COUNTS` are claims about two files, so the suite reads those files and
 * compares — see "the recorded counts are re-measured". The earlier form compared the
 * records against a literal written beside them in this file, so when the prototype
 * grew a hook and a key the record drifted with nothing to catch it (review D1 of
 * 2da2a89: recorded 606/389/214 against a measured 607/390/215).
 */

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import test, { describe, it } from "node:test";

import * as contract from "./blocks.contract.mjs";
import { applyPxVerdicts, parsePxValue, pxVerdict } from "../../web/scripts/px-assert.mjs";
import {
  ALL_CONTRACT_ITEMS,
  AUXILIARY_HOOKS,
  BLOCK_CONTRACT,
  BROWSER_LAYER_RULES,
  CONSISTENCY_CONTRACT,
  CONTRACT_SOURCE,
  DOMAINS,
  IMPLEMENTED_CONTRACT_ITEMS,
  MANUAL_RULES,
  PROTOTYPE_ONLY_STATUS,
  RULE_KINDS,
  SCOPES,
  SOURCE_CHECKS,
  SOURCE_LAYER_RULES,
  STALE_PROSE_COUNTS,
  allSelectors,
  implementationSelectors,
  isHookSelector,
  parseHookSelector,
  validateContract,
} from "./blocks.contract.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const MODULE_PATH = resolve(HERE, "blocks.contract.mjs");

/** The inventory BLOCKS.md defines: 25 numbered blocks plus 10 consistency items. */
// R12x adds B26 (the Activity view) and B27 (the Waiting view): the inventory
// grows by two, exactly as C6 grew the nav domain, and the series stays
// continuous with no gap or duplicate.
const EXPECTED_BLOCK_IDS = Array.from({ length: 28 }, (_, i) => `B${String(i + 1).padStart(2, "0")}`);
const EXPECTED_CONSISTENCY_IDS = Array.from({ length: 10 }, (_, i) => `C${String(i + 1).padStart(2, "0")}`);

/** The three kinds the plan names, plus the vocabulary this contract adds around them. */
const PLAN_KINDS = ["count", "order", "identical-hookset"];

const BLOCK_FIELDS = ["id", "title", "root", "scope", "status", "required", "states", "rules"];

/** Every selector a rule or a block declares, paired with where it came from. */
function declaredSelectors() {
  const out = [];
  for (const item of ALL_CONTRACT_ITEMS) {
    if (item.root !== null) out.push({ at: `${item.id}.root`, selector: item.root });
    item.required.forEach((selector, i) => out.push({ at: `${item.id}.required[${i}]`, selector }));
    item.states.forEach((selector, i) => out.push({ at: `${item.id}.states[${i}]`, selector }));
    item.rules.forEach((rule, i) => {
      for (const field of ["selector", "equalsSelector", "within"]) {
        if (typeof rule[field] === "string") out.push({ at: `${item.id}.rules[${i}].${field}`, selector: rule[field] });
      }
    });
  }
  for (const hook of AUXILIARY_HOOKS) out.push({ at: "AUXILIARY_HOOKS", selector: hook.selector });
  return out;
}

/* ------------------------------------------------ re-measuring the recorded counts */

/**
 * The two documents `STALE_PROSE_COUNTS` records numbers *about* — the only place its
 * `measured` values can be checked against something other than themselves.
 *
 * `.dockerignore` excludes `design/`, so the tests that read them self-skip inside the
 * container image ("absent tool ⇒ SKIP, never FAIL", as in `i18n.catalogue.test.mjs`)
 * and run on every full checkout — which is where the CI `check` job measures them.
 */
const PROTOTYPE_INDEX = resolve(HERE, "../../design/prototype/index.html");
const PROTOTYPE_APP = resolve(HERE, "../../design/prototype/app.js");
const HAS_PROTOTYPE = existsSync(PROTOTYPE_INDEX) && existsSync(PROTOTYPE_APP);

/**
 * `design/prototype/README.md` — the third document, and the one whose prose quotes a
 * count of its own. Its Coverage table states the language count ("N key pairs,
 * mirrored"), the same quantity the `MESSAGES` scan measures, so it is held to the same
 * re-measurement as the two documents rather than trusted. Review R2-D1a of
 * `1bbc84f`: the README still said 214 when the documents carried 215, and nothing bit
 * because no assertion reached this file.
 *
 * Its absence guard is deliberately **its own** rather than folded into `HAS_PROTOTYPE`:
 * `design/` is dropped from the image wholesale, so the two agree everywhere the
 * container runs, and keeping them apart means a README that goes missing cannot also
 * silence the two reads that do not need it.
 */
const PROTOTYPE_README = resolve(HERE, "../../design/prototype/README.md");
const HAS_PROTOTYPE_README = existsSync(PROTOTYPE_README);

/** The five attributes that make up the document's `data-i18n*` hook surface. */
const I18N_HOOK_ATTRIBUTES = [
  "data-i18n",
  "data-i18n-arg",
  "data-i18n-aria-label",
  "data-i18n-placeholder",
  "data-i18n-title",
];

/**
 * How many `attribute="…"` seats a document carries. The `="` is part of the match, so
 * `data-i18n` never counts the `data-i18n-arg` seats beside it — the same scan the
 * catalogue suite runs over the same file.
 */
function countHookSeats(html, attribute) {
  return [...html.matchAll(new RegExp(`${attribute}="`, "g"))].length;
}

/**
 * The `{ … }` literal starting at the first `{` at or after `from`, brace-matched.
 * Mirrors the extractor in `i18n.catalogue.test.mjs`: string bodies and comments are
 * stepped over, so a brace inside a translated string cannot end the literal early.
 */
function objectLiteralAt(source, from) {
  const start = source.indexOf("{", from);
  assert.notEqual(start, -1, "no object literal found at the requested offset");
  let depth = 0;
  for (let i = start; i < source.length; i++) {
    const c = source[i];
    if (c === '"' || c === "'") {
      i += 1;
      while (i < source.length && source[i] !== c) i += source[i] === "\\" ? 2 : 1;
      continue;
    }
    if (c === "/" && source[i + 1] === "*") {
      i = source.indexOf("*/", i + 2);
      if (i === -1) break;
      i += 1;
      continue;
    }
    if (c === "/" && source[i + 1] === "/") {
      i = source.indexOf("\n", i);
      if (i === -1) break;
      continue;
    }
    if (c === "{") depth += 1;
    else if (c === "}" && --depth === 0) return source.slice(start, i + 1);
  }
  assert.fail("unterminated object literal");
}

/** The `en` / `zh` key counts of the prototype's `var MESSAGES = { … }` literal. */
function messageKeyCounts(appSource) {
  const marker = "var MESSAGES = ";
  const at = appSource.indexOf(marker);
  assert.notEqual(at, -1, "design/prototype/app.js no longer declares MESSAGES");
  const literal = objectLiteralAt(appSource, at + marker.length);

  const enAt = literal.search(/\n\s*en:\s*\{/);
  const zhAt = literal.search(/\n\s*zh:\s*\{/);
  assert.ok(enAt !== -1 && zhAt !== -1 && enAt < zhAt, "MESSAGES must declare en before zh");

  const keyLines = (body) => [...body.matchAll(/^\s*"([^"]+)"\s*:/gm)].map((m) => m[1]);
  const en = keyLines(literal.slice(enAt, zhAt));
  const zh = keyLines(literal.slice(zhAt));
  assert.ok(en.length > 0 && zh.length > 0, "the MESSAGES scan found no keys — it is broken");
  return { en, zh };
}

/**
 * The key-pair count `design/prototype/README.md` states in prose. Exactly one such
 * claim must exist: a second one (or a rewording that drops the phrase) would leave the
 * README half-checked, so the scan fails loudly rather than quietly measuring nothing.
 */
function readmeKeyPairClaim(readme) {
  const claims = [...readme.matchAll(/(\d+)\s+key pairs?\b/g)];
  assert.equal(
    claims.length,
    1,
    `design/prototype/README.md must state exactly one key-pair count, found ${claims.length}`,
  );
  return Number(claims[0][1]);
}

describe("web/blocks.contract — module hygiene", () => {
  it("loads without side effects: importing it in a fresh process prints nothing", () => {
    const url = pathToFileURL(MODULE_PATH).href;
    const stdout = execFileSync(
      process.execPath,
      ["--input-type=module", "--eval", `await import(${JSON.stringify(url)});`],
      { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] },
    );
    assert.equal(stdout, "", "importing the contract module must not print anything");
  });

  it("is pure data + frozen exports", () => {
    assert.equal(CONTRACT_SOURCE, "design/BLOCKS.md");
    for (const value of [
      SCOPES,
      BLOCK_CONTRACT,
      CONSISTENCY_CONTRACT,
      ALL_CONTRACT_ITEMS,
      IMPLEMENTED_CONTRACT_ITEMS,
      BROWSER_LAYER_RULES,
      SOURCE_LAYER_RULES,
      MANUAL_RULES,
      STALE_PROSE_COUNTS,
      AUXILIARY_HOOKS,
      allSelectors(),
      implementationSelectors(),
    ]) {
      assert.ok(Object.isFrozen(value), "exported collections must be frozen");
    }
    for (const item of ALL_CONTRACT_ITEMS) {
      assert.ok(Object.isFrozen(item), `${item.id} must be frozen`);
      assert.ok(Object.isFrozen(item.required), `${item.id}.required must be frozen`);
      assert.ok(Object.isFrozen(item.states), `${item.id}.states must be frozen`);
      assert.ok(Object.isFrozen(item.rules), `${item.id}.rules must be frozen`);
    }
    for (const domain of Object.values(DOMAINS)) {
      assert.ok(Object.isFrozen(domain) && domain.every((v) => typeof v === "string"), "domains are frozen string lists");
    }
  });

  it("re-importing yields the same module instance (no per-import work)", async () => {
    const again = await import("./blocks.contract.mjs");
    assert.equal(again.BLOCK_CONTRACT, BLOCK_CONTRACT);
  });
});

describe("web/blocks.contract — inventory completeness", () => {
  it("covers B01–B25 with no gap and no duplicate", () => {
    assert.deepEqual(
      BLOCK_CONTRACT.map((item) => item.id),
      EXPECTED_BLOCK_IDS,
    );
  });

  it("covers the ten consistency items C01–C10", () => {
    assert.deepEqual(
      CONSISTENCY_CONTRACT.map((item) => item.id),
      EXPECTED_CONSISTENCY_IDS,
    );
  });

  it("gives every item the prescribed shape", () => {
    for (const item of ALL_CONTRACT_ITEMS) {
      assert.deepEqual(
        Object.keys(item),
        BLOCK_FIELDS,
        `${item.id} must carry exactly ${BLOCK_FIELDS.join(", ")}`,
      );
      assert.equal(typeof item.title, "string");
      assert.ok(item.title.length > 0, `${item.id} needs a title`);
      assert.ok(SCOPES.includes(item.scope), `${item.id} scope ${item.scope}`);
      assert.ok(["active", PROTOTYPE_ONLY_STATUS, "retired"].includes(item.status), `${item.id} status`);
      assert.ok(Array.isArray(item.required) && Array.isArray(item.states) && Array.isArray(item.rules));
    }
  });

  it("keeps retired blocks rootless and free of positive assertions", () => {
    const retired = ALL_CONTRACT_ITEMS.filter((item) => item.status === "retired");
    assert.deepEqual(retired.map((item) => item.id), ["B20", "B21", "B24"]);
    for (const item of retired) {
      assert.equal(item.root, null, `${item.id} was removed, so it has no root`);
      assert.equal(item.scope, "retired");
      assert.deepEqual(item.required, [], `${item.id} declares no owned hooks`);
      assert.ok(item.rules.length > 0, `${item.id} must still assert its absence`);
      for (const rule of item.rules) {
        assert.ok(["absent", "manual"].includes(rule.kind), `${item.id} may only assert absence, not ${rule.kind}`);
      }
    }
  });

  it("transcribes the prototype-only blocks in full but holds them out of the implementation", () => {
    const prototypeOnly = ALL_CONTRACT_ITEMS.filter((item) => item.status === PROTOTYPE_ONLY_STATUS);
    // The design brief's ruling of 2026-10-12: the sidebar legend (B15) and the
    // states gallery (B18) are demonstrations, not requirements. TP-0613's B28
    // joins them as pending — P4 (TP-0614) is the card that ships it, and the
    // flip to `active` is part of that card's landing.
    assert.deepEqual(prototypeOnly.map((item) => item.id), ["B15", "B18", "B28"]);

    for (const item of prototypeOnly) {
      // Transcribed, not gutted: the baseline stays reviewable in one place …
      assert.notEqual(item.root, null, `${item.id} keeps the root the prototype gives it`);
      assert.ok(item.required.length > 0, `${item.id} keeps the hooks the prototype owns`);
      assert.ok(item.rules.length > 0, `${item.id} keeps its assertions`);
      assert.ok(item.scope !== "retired", `${item.id} is not retired — the prototype still holds it`);
      // … and it is the *implementation* view that drops it.
      assert.ok(!IMPLEMENTED_CONTRACT_ITEMS.includes(item), `${item.id} must not be in the implemented view`);
    }

    // The auxiliary table carries the same distinction for the one hook that
    // belonged to B18 alone.
    const prototypeOnlyHooks = AUXILIARY_HOOKS.filter((hook) => hook.status === PROTOTYPE_ONLY_STATUS);
    assert.deepEqual(prototypeOnlyHooks.map((hook) => hook.selector), ["[data-states-overlay]"]);
    assert.ok(
      implementationSelectors().includes("[data-access-overlay]"),
      "B19's scrim is shipped and must stay in the implementation surface",
    );
    for (const hook of prototypeOnlyHooks) {
      assert.ok(!implementationSelectors().includes(hook.selector), `${hook.selector} is prototype-only`);
      assert.ok(allSelectors().includes(hook.selector), `${hook.selector} must stay declared`);
    }
  });

  it("derives the implementation surface as a strict subset of the declared one", () => {
    const declared = allSelectors();
    const implemented = implementationSelectors();
    assert.ok(Object.isFrozen(implemented) && Array.isArray(implemented));
    assert.deepEqual(implemented, [...implemented].sort(), "the implementation surface must be sorted");
    assert.equal(new Set(implemented).size, implemented.length, "it must deduplicate");

    for (const selector of implemented) {
      assert.ok(declared.includes(selector), `${selector} is implemented but not declared`);
    }
    const removed = declared.filter((selector) => !implemented.includes(selector));
    assert.ok(removed.length > 0, "the prototype-only removal must actually remove something");

    // Each removed selector belonged to a prototype-only item …
    const prototypeOnlySelectors = new Set();
    for (const item of ALL_CONTRACT_ITEMS.filter((entry) => entry.status === PROTOTYPE_ONLY_STATUS)) {
      for (const selector of [item.root, ...item.required, ...item.states]) if (selector) prototypeOnlySelectors.add(selector);
      for (const rule of item.rules) {
        for (const field of ["selector", "equalsSelector", "within"]) {
          if (typeof rule[field] === "string") prototypeOnlySelectors.add(rule[field]);
        }
      }
    }
    for (const selector of removed) {
      assert.ok(
        prototypeOnlySelectors.has(selector) || selector === "[data-states-overlay]",
        `${selector} left the implementation surface without a prototype-only owner`,
      );
    }

    // … and a hook a *shipped* block also declares survives (B17 and the states
    // gallery both carried the error state; only the gallery leaves).
    assert.ok(declared.includes("[data-error-state]"));
    assert.ok(implemented.includes("[data-error-state]"), "B17 keeps the error state in the implementation");
    assert.ok(!implemented.includes("[data-legend]"), "B15's legend leaves");
    assert.ok(!implemented.includes("[data-states-panel]"), "B18's gallery leaves");
  });

  it("gives the C-items no root and the global scope (they are cross-cutting)", () => {
    for (const item of CONSISTENCY_CONTRACT) {
      assert.equal(item.root, null, `${item.id} is cross-cutting`);
      assert.equal(item.scope, "global");
      assert.equal(item.status, "active");
    }
  });

  it("records BLOCKS.md's auxiliary hooks (outside the numbered blocks) as hooks too", () => {
    assert.ok(AUXILIARY_HOOKS.length > 0);
    for (const hook of AUXILIARY_HOOKS) {
      assert.ok(isHookSelector(hook.selector), `${hook.selector} must be a data-* hook`);
      assert.ok(hook.purpose.length > 0, `${hook.selector} needs a purpose`);
    }
  });
});

describe("web/blocks.contract — selectors are semantic hooks", () => {
  it("parses the hook grammar and rejects classes, ids and combinators", () => {
    assert.ok(parseHookSelector("[data-card]"));
    assert.deepEqual(parseHookSelector("html[data-theme]")?.dataAttributes, ["data-theme"]);
    assert.deepEqual(parseHookSelector("[data-column][data-status]")?.dataAttributes, ["data-column", "data-status"]);
    assert.equal(parseHookSelector('[data-i18n="error.title"]')?.attributes[0].value, "error.title");
    assert.deepEqual(
      parseHookSelector("[data-detail-drawer][data-state=\"open\"]")?.dataAttributes,
      ["data-detail-drawer", "data-state"],
    );

    // Class, id and combinator forms do not parse at all: the grammar has no way to express them.
    for (const bad of [
      ".td-card",
      "div.p-4[data-card]",
      "#board",
      "[data-card] .child",
      "[data-card] > [data-label]",
      "section.td-col[data-column]",
      "",
      null,
      undefined,
    ]) {
      assert.equal(parseHookSelector(bad), null, `${String(bad)} must not parse as a hook selector`);
      assert.equal(isHookSelector(bad), false, `${String(bad)} must not be a hook selector`);
    }

    // Attribute-only compounds parse, but a selector without a `data-*` name is not a hook:
    // ARIA and HTML attributes are real, they are just never the contract's anchor.
    for (const notAHook of ["[aria-label]", "[hidden]", "[role=\"dialog\"]", "[draggable=\"true\"]"]) {
      assert.ok(parseHookSelector(notAHook), `${notAHook} is a legal attribute selector`);
      assert.equal(isHookSelector(notAHook), false, `${notAHook} is not a data-* hook`);
    }
  });

  it("declares nothing but data-* hooks — no Tailwind class, no id, no descendant combinator", () => {
    const forbidden = /(^|[^"'])\.|(^|[^"'])#|[\s>+~]/;
    for (const { at, selector } of declaredSelectors()) {
      const withoutQuotedValues = selector.replace(/"[^"]*"/g, '""').replace(/'[^']*'/g, "''");
      assert.ok(
        !forbidden.test(withoutQuotedValues),
        `${at}: ${selector} carries a class/id/combinator token — the contract is hooks only`,
      );
      assert.ok(isHookSelector(selector), `${at}: ${selector} is not a data-* hook`);
    }
  });

  it("never relies on a Tailwind utility class by name", () => {
    const raw = JSON.stringify(ALL_CONTRACT_ITEMS);
    // A handful of utility prefixes would be unmistakable if they ever leaked in as selectors.
    for (const utility of ["p-4", "flex ", "text-sm", "grid-cols-", "min-w-", "rounded-", "bg-", "gap-"]) {
      assert.ok(!raw.includes(`"${utility}`), `contract text must not contain a Tailwind utility (${utility})`);
    }
  });
});

describe("web/blocks.contract — counts and orders live only in rules", () => {
  it("carries no numeric value outside `rules`", () => {
    for (const item of ALL_CONTRACT_ITEMS) {
      for (const [key, value] of Object.entries(item)) {
        if (key === "rules") continue;
        assert.notEqual(typeof value, "number", `${item.id}.${key} must not be a magic number — state it as a rule`);
      }
    }
  });

  it("states no count in a title (titles name the block, they do not quantify it)", () => {
    for (const item of ALL_CONTRACT_ITEMS) {
      assert.doesNotMatch(item.title, /\d/, `${item.id} title quotes a number: ${item.title}`);
    }
  });

  it("expresses every count/order assertion as a typed rule", () => {
    const counted = [];
    for (const item of ALL_CONTRACT_ITEMS) {
      for (const rule of item.rules) {
        assert.ok(Object.keys(RULE_KINDS).includes(rule.kind), `${item.id}: unknown kind ${rule.kind}`);
        if (rule.kind === "count" || rule.kind === "order" || rule.kind === "sequence") counted.push(rule);
      }
    }
    assert.ok(counted.length > 0, "the contract must actually assert multiplicities somewhere");
  });

  it("passes its own schema validation", () => {
    assert.deepEqual(validateContract(), []);
  });

  it("keeps the plan's three named kinds in service", () => {
    const kindsUsed = new Set(ALL_CONTRACT_ITEMS.flatMap((item) => item.rules.map((rule) => rule.kind)));
    for (const kind of PLAN_KINDS) {
      assert.ok(kindsUsed.has(kind), `${kind} is named by the plan and must be used`);
    }
    for (const kind of Object.keys(RULE_KINDS)) {
      assert.ok(kindsUsed.has(kind), `rule kind ${kind} is declared but unused (dead vocabulary)`);
    }
  });

  it("validates each rule kind's payload shape", () => {
    for (const { block, rule } of BROWSER_LAYER_RULES) {
      if (rule.kind === "count") {
        const bounds = ["equals", "min", "max"].filter((key) => rule[key] !== undefined);
        assert.ok(bounds.length >= 1, `${block} count needs a bound`);
        for (const key of bounds) assert.ok(Number.isInteger(rule[key]), `${block} count.${key}`);
      }
      if (rule.kind === "domain") {
        const values = rule.subset ?? rule.equals;
        assert.ok(Array.isArray(values) && values.length > 0, `${block} domain needs values`);
        assert.ok(Object.values(DOMAINS).includes(values), `${block}: enumerations must come from DOMAINS`);
      }
      if (rule.kind === "order") {
        assert.ok(Object.values(DOMAINS).includes(rule.equals), `${block}: ordered enumerations must come from DOMAINS`);
      }
      if (rule.kind === "identical-hookset" || rule.kind === "absent" || rule.kind === "count") {
        if (rule.within !== undefined) {
          assert.ok(isHookSelector(rule.within), `${block}: within must be a hook selector`);
        }
      }
      if (rule.when !== undefined) {
        assert.equal(typeof rule.when, "string", `${block}: when must be a string precondition`);
      }
    }
  });
});

describe("web/blocks.contract — the browser layer is a separate export", () => {
  it("splits every rule into exactly one layer", () => {
    const total = ALL_CONTRACT_ITEMS.reduce((sum, item) => sum + item.rules.length, 0);
    assert.equal(BROWSER_LAYER_RULES.length + SOURCE_LAYER_RULES.length + MANUAL_RULES.length, total);
  });

  it("tags each rule with its declared kind's layer", () => {
    for (const { block, rule } of [...BROWSER_LAYER_RULES, ...SOURCE_LAYER_RULES, ...MANUAL_RULES]) {
      const layer = RULE_KINDS[rule.kind].layer;
      assert.ok(["dom", "source", "manual"].includes(layer), `${block}: ${rule.kind} has layer ${layer}`);
    }
    assert.ok(BROWSER_LAYER_RULES.every(({ rule }) => RULE_KINDS[rule.kind].layer === "dom"));
    assert.ok(SOURCE_LAYER_RULES.every(({ rule }) => RULE_KINDS[rule.kind].layer === "source"));
    assert.ok(MANUAL_RULES.every(({ rule }) => RULE_KINDS[rule.kind].layer === "manual"));
  });

  it("keeps something checkable on each side of the browser boundary", () => {
    assert.ok(BROWSER_LAYER_RULES.length > 0, "DOM rules are the browser layer's job");
    assert.ok(SOURCE_LAYER_RULES.length > 0, "browser-free rules must exist so the container suite can act");
    assert.ok(MANUAL_RULES.length > 0, "some invariants are honestly review-only");
  });

  it("references only registered source checks, and names the one the suite derives instead", () => {
    const referenced = new Set(SOURCE_LAYER_RULES.map(({ rule }) => rule.check));
    for (const check of referenced) {
      assert.ok(Object.prototype.hasOwnProperty.call(SOURCE_CHECKS, check), `${check} is not registered`);
    }
    const registered = Object.keys(SOURCE_CHECKS);
    const unused = registered.filter((check) => !referenced.has(check));
    // `selector-literal-present` is not a per-block rule: the L1 suite derives it from
    // `allSelectors()` (every declared hook, once), so it is deliberately unreferenced here.
    assert.deepEqual(unused, ["selector-literal-present"]);
  });

  it("gives every manual rule a note and no selector-shaped claim", () => {
    for (const { block, rule } of MANUAL_RULES) {
      assert.equal(typeof rule.note, "string", `${block}: manual rule needs a note`);
      assert.ok(rule.note.length > 20, `${block}: a manual note must say something checkable by a human`);
      assert.equal(rule.selector, undefined, `${block}: a manual rule must not pretend to be a selector rule`);
    }
  });

  it("keeps the browser-free exports stable across calls", () => {
    // `allSelectors()` is pure and returns a fresh frozen list, so stability means equal
    // contents, not a shared reference.
    assert.deepEqual(allSelectors(), allSelectors());
    assert.deepEqual(validateContract(), validateContract());
  });
});

/** The stale record whose claim matches `pattern`, or a failure naming the pattern. */
function staleEntry(pattern) {
  const entry = STALE_PROSE_COUNTS.find((record) => pattern.test(record.claim));
  assert.ok(entry, `STALE_PROSE_COUNTS must record the claim matching ${pattern}`);
  return entry;
}

/** The per-attribute numbers a hooks `detail` spells out (`390 \`data-i18n\` + …`). */
function recordedBreakdown(detail) {
  const parts = [...detail.matchAll(/(\d+)\s*`/g)].map((match) => Number(match[1]));
  assert.ok(parts.length >= 2, `the hooks detail must break the total down: ${detail}`);
  return parts;
}

describe("web/blocks.contract — the stale prose counts never became assertions", () => {
  it("documents the discrepancy rather than repeating it", () => {
    assert.ok(STALE_PROSE_COUNTS.length >= 2);
    for (const entry of STALE_PROSE_COUNTS) {
      assert.equal(typeof entry.claim, "string");
      assert.equal(typeof entry.measured, "number");
      assert.ok(["stale", "confirmed-but-unasserted"].includes(entry.verdict), entry.claim);
    }
    const stale = STALE_PROSE_COUNTS.filter((entry) => entry.verdict === "stale");
    assert.ok(stale.length >= 2, "the i18n and catalogue counts are both stale");
    // The recorded values themselves are *not* asserted here: they are claims about
    // two files, so they are checked against those files below.
    assert.ok(staleEntry(/data-i18n\*/) && staleEntry(/catalogue keys/), "both stale claims must be recorded");
  });

  it("does not quote a stale number in any rule", () => {
    const staleNumbers = STALE_PROSE_COUNTS.filter((entry) => entry.verdict === "stale").map((entry) => entry.measured);
    for (const item of ALL_CONTRACT_ITEMS) {
      for (const rule of item.rules) {
        for (const value of Object.values(rule)) {
          if (typeof value === "number") {
            assert.ok(!staleNumbers.includes(value), `${item.id}: rule quotes the stale count ${value}`);
          }
        }
      }
    }
    // …and the smallest structural count is nowhere near them, so the check is not vacuous.
    const numbers = ALL_CONTRACT_ITEMS.flatMap((item) =>
      item.rules.flatMap((rule) => Object.values(rule).filter((value) => typeof value === "number")),
    );
    assert.ok(Math.max(...numbers) < Math.min(...staleNumbers), "no structural bound may reach the stale range");
  });
});

/**
 * The recorded counts are re-measured from the documents they describe.
 *
 * This is what keeps the record honest, and the reason it is not a `deepEqual`
 * against a list of numbers written beside it: a literal in this file is the same
 * source as the record it checks, so the two drift together and the suite stays
 * green. Review D1 of 2da2a89 is exactly that — the record said 606/389/214 while the
 * documents carried 607/390/215, and every assertion still passed. Here the numbers
 * come only from `design/prototype/index.html`, `design/prototype/app.js` and
 * `design/prototype/README.md`, so a document that grows a hook or a key — or a README
 * that quotes the wrong one — fails the suite until the record follows.
 */
describe(
  "web/blocks.contract — the recorded counts are re-measured against the documents",
  { skip: HAS_PROTOTYPE ? false : "design/prototype/ is not present" },
  () => {
    it("counts the data-i18n* seats in design/prototype/index.html", (t) => {
      const html = readFileSync(PROTOTYPE_INDEX, "utf8");
      const measured = new Map(I18N_HOOK_ATTRIBUTES.map((attribute) => [attribute, countHookSeats(html, attribute)]));
      const total = [...measured.values()].reduce((sum, count) => sum + count, 0);
      t.diagnostic(`re-measured data-i18n* seats: ${total} (${[...measured].map(([a, n]) => `${n} ${a}`).join(" + ")})`);

      const entry = staleEntry(/data-i18n\*/);
      assert.equal(entry.measured, total, "the recorded hook total is not what the document carries");
      // The breakdown is part of the record, so it is measured too: the recorded
      // numbers must *be* the per-attribute counts, not merely sum to the same total
      // — the half-updated "389 beside 606" is precisely the case that slips past a
      // sum.
      assert.deepEqual(
        recordedBreakdown(entry.detail).sort((a, b) => a - b),
        [...measured.values()].sort((a, b) => a - b),
        `the recorded breakdown is not the document's: ${entry.detail}`,
      );
    });

    it("counts the MESSAGES keys in design/prototype/app.js", (t) => {
      const { en, zh } = messageKeyCounts(readFileSync(PROTOTYPE_APP, "utf8"));
      t.diagnostic(`re-measured prototype MESSAGES keys: en ${en.length} / zh ${zh.length}`);

      assert.deepEqual(en, zh, "the prototype's two languages must mirror key for key, in order");
      assert.equal(staleEntry(/catalogue keys/).measured, en.length, "the recorded key count is not the prototype's");
    });

    it(
      "states the prototype's MESSAGES count in design/prototype/README.md",
      { skip: HAS_PROTOTYPE_README ? false : "design/prototype/README.md is not present" },
      (t) => {
        // The README's prose is a claim *about* `app.js`, so it is measured against
        // `app.js` — never against a number written beside it in this file. R2-D1a:
        // the Coverage table said 214 key pairs while `MESSAGES` held 215, and the
        // stale value survived a fix that only reached the `test/web/` records.
        const claim = readmeKeyPairClaim(readFileSync(PROTOTYPE_README, "utf8"));
        const { en } = messageKeyCounts(readFileSync(PROTOTYPE_APP, "utf8"));
        t.diagnostic(`re-measured README's key-pair claim: ${claim} (design/prototype/app.js carries ${en.length})`);

        assert.equal(
          claim,
          en.length,
          "design/prototype/README.md's prose count is not the prototype's — the README has drifted",
        );
      },
    );
  },
);

/**
 * The same record, checked with no document at all — the half that still runs in the
 * container image, where `design/` is absent. It cannot see the documents, so it
 * proves the two halves of each record agree with each other rather than with the
 * files; the document-derived block above is what pins them to reality.
 */
describe("web/blocks.contract — the record is internally consistent without the documents", () => {
  it("states a breakdown that adds up to the recorded hook total", () => {
    const entry = staleEntry(/data-i18n\*/);
    const parts = recordedBreakdown(entry.detail);
    assert.equal(parts.reduce((sum, count) => sum + count, 0), entry.measured, "the stated breakdown no longer sums to the recorded total");
  });

  it("states a per-language key count equal to the recorded one", () => {
    const entry = staleEntry(/catalogue keys/);
    const stated = [...entry.detail.matchAll(/\ben = (\d+) and zh = (\d+)\b/g)];
    assert.equal(stated.length, 1, `the keys detail must state both languages: ${entry.detail}`);
    assert.deepEqual(
      stated[0].slice(1).map(Number),
      [entry.measured, entry.measured],
      "the stated en/zh counts must be the recorded one",
    );
  });
});

describe("web/blocks.contract — the derived selector surface", () => {
  it("collects every declared selector once, sorted", () => {
    const selectors = allSelectors();
    assert.equal(new Set(selectors).size, selectors.length, "allSelectors must deduplicate");
    assert.deepEqual([...selectors], [...selectors].sort(), "allSelectors must be sorted");
    for (const { at, selector } of declaredSelectors()) {
      assert.ok(selectors.includes(selector), `${at}: ${selector} is missing from allSelectors()`);
    }
  });

  it("exposes the surface the browser-free literal scan needs", () => {
    // The L1 bundle check greps for these as literals; a few representative ones must be present.
    for (const selector of ["[data-app-shell]", "[data-card]", "[data-detail-drawer]", "[data-create-task]", "[data-detail-label-option]"]) {
      assert.ok(allSelectors().includes(selector), `${selector} must be part of the declared surface`);
    }
  });

  it("keeps the retired hooks out of the required surface but inside the absence assertions", () => {
    const selectors = new Set(allSelectors());
    for (const retired of ["[data-theme-modal]", "[data-lang-modal]", "[data-theme-toggle]", "[data-lang-toggle]"]) {
      assert.ok(selectors.has(retired), `${retired} must stay declared so its absence is asserted`);
      for (const item of ALL_CONTRACT_ITEMS) {
        assert.ok(!item.required.includes(retired), `${item.id} must not require the retired ${retired}`);
      }
    }
  });

  it("names the module's whole public surface (nothing accidental escapes)", () => {
    assert.deepEqual(
      Object.keys(contract).sort(),
      [
        "ALL_CONTRACT_ITEMS",
        "AUXILIARY_HOOKS",
        "BLOCK_CONTRACT",
        "BROWSER_LAYER_RULES",
        "CONSISTENCY_CONTRACT",
        "CONTRACT_SOURCE",
        "DOMAINS",
        "IMPLEMENTED_CONTRACT_ITEMS",
        "MANUAL_RULES",
        "PROTOTYPE_ONLY_STATUS",
        "RULE_KINDS",
        "SCOPES",
        "SOURCE_CHECKS",
        "SOURCE_LAYER_RULES",
        "STALE_PROSE_COUNTS",
        "allSelectors",
        "implementationSelectors",
        "isHookSelector",
        "parseHookSelector",
        "validateContract",
      ],
    );
  });
});

/* ---------------------------------------- the px comparators are not vacuous */

/**
 * `equalsPx` / `minPx` / `maxPx` mean "this computed value is *this many pixels*".
 * The old evaluator ran `Math.abs(parseFloat(actual) - expected) > 0.5` (and the
 * `<` / `>` siblings) with no unit check, so a computed `auto` became `NaN` and
 * every comparison was false — a **green assertion that measured nothing** — while
 * `100%` became the fake length `100`. T-20261016-130046-3.
 *
 * The judgement lives in `web/scripts/px-assert.mjs` and runs in Node (the page
 * only reports the raw computed value and whether the element has a layout box),
 * so it is testable without a browser. These cases are the reproduction: the
 * values are the raw readings the browser produced for a rendered inline box, a
 * closed (`display:none`) subtree and a percentage.
 */
describe("web/blocks.contract — a px comparator measures a px length, never NaN", () => {
  const rule = (value) => ({ kind: "computed", property: "width", ...value });
  const reading = (value, hasBox) => ({ value, hasBox });

  it("reads only a px-unit computed value as a length", () => {
    assert.equal(parsePxValue("20px"), 20);
    assert.equal(parsePxValue("0px"), 0);
    assert.equal(parsePxValue("1.5px"), 1.5);
    assert.equal(parsePxValue("-2px"), -2);
    for (const notPx of ["auto", "100%", "normal", "none", "calc(1px + 1em)", "20", ""]) {
      assert.equal(parsePxValue(notPx), null, `${JSON.stringify(notPx)} is not a px length`);
    }
  });

  it("fails a rendered box whose computed value is auto (the NaN silent pass)", () => {
    const verdict = pxVerdict(rule({ equalsPx: 20 }), reading("auto", true));
    assert.equal(verdict.ok, false, "equalsPx against a rendered `width:auto` must fail, not pass");
    assert.match(verdict.detail, /not a px length/);
    for (const comparator of [{ minPx: 20 }, { maxPx: 20 }]) {
      assert.equal(pxVerdict(rule(comparator), reading("auto", true)).ok, false);
    }
  });

  it("fails a rendered box whose computed value is a percentage, not its parseFloat (100% ≠ 100px)", () => {
    const verdict = pxVerdict(rule({ equalsPx: 100 }), reading("100%", true));
    assert.equal(verdict.ok, false, "100% must not read as 100px");
    assert.match(verdict.detail, /"100%"/);
  });

  it("does not turn a closed subtree into a false red: no box ⇒ the existence half stands, the length is not measured", () => {
    for (const actual of ["auto", "100%"]) {
      const verdict = pxVerdict(rule({ equalsPx: 20 }), reading(actual, false));
      assert.equal(verdict.ok, true, `${actual} in a non-rendered subtree must not red`);
      assert.match(verdict.note, /not measured/);
      assert.match(verdict.note, /no layout box/);
    }
  });

  it("keeps the 0.5px tolerance on a real length", () => {
    assert.equal(pxVerdict(rule({ equalsPx: 20 }), reading("20.4px", true)).ok, true);
    assert.equal(pxVerdict(rule({ equalsPx: 20 }), reading("20.6px", true)).ok, false);
    assert.equal(pxVerdict(rule({ maxPx: 20 }), reading("20.5px", true)).ok, false);
    assert.equal(pxVerdict(rule({ minPx: 20 }), reading("19.5px", true)).ok, false);
  });

  it("applies the verdicts to the harness's records and leaves no px payload behind", () => {
    const rules = [
      { block: "B24", rule: rule({ equalsPx: 20 }) },
      { block: "B24", rule: rule({ equalsPx: 20 }) },
    ];
    const records = [
      { index: 0, block: "B24", ok: true, detail: "", px: [reading("auto", true)] },
      { index: 1, block: "B24", ok: true, detail: "", px: [reading("auto", false)] },
    ];
    applyPxVerdicts(records, rules);
    assert.equal(records[0].ok, false, "the rendered auto must red");
    assert.equal(records[1].ok, true, "the closed subtree must stay green");
    assert.match(records[1].detail, /not measured/);
    assert.equal(records[1].notMeasured, true, "the degradation is reported, not silent");
    assert.equal(records[0].notMeasured, undefined, "a real failure is not also a not-measured pass");
    assert.ok(records.every((record) => record.px === undefined), "px readings are consumed, not left on the record");
  });

  it("does not overwrite a failure another comparator already found", () => {
    const rules = [{ block: "B01", rule: rule({ equalsPx: 20 }) }];
    const records = [{ index: 0, block: "B01", ok: false, detail: "count 0 != 1", px: [reading("20px", true)] }];
    applyPxVerdicts(records, rules);
    assert.equal(records[0].detail, "count 0 != 1");
  });
});
