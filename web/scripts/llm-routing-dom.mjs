#!/usr/bin/env node
/**
 * TP-0750 · B28 Routing rules editor, model combobox, SSE sync & B16 drawer
 * provenance — real-browser verification leg run inside `test/web/blocks.dom.test.mjs`.
 *
 * Host-only (Chromium/Playwright); exits 2 when `web/dist` or Playwright is absent
 * so `test/web/blocks.dom.test.mjs` records a skip in browserless containers.
 * Reuses `dom-smoke.mjs`'s fixture server (`startServer`, `resolvePlaywright`)
 * so there is one fixture contract and zero duplicate server plumbing.
 */
import { existsSync } from "node:fs";
import { join } from "node:path";

import { DIST, resolvePlaywright, startServer } from "./dom-smoke.mjs";

if (!existsSync(join(DIST, "index.html"))) {
  console.error("web/dist is not built — run `npm -w web run build`");
  process.exit(2);
}

const pw = await resolvePlaywright();
if (!pw) {
  console.error("Playwright not installed on this host — skipping browser leg");
  process.exit(2);
}

const failures = [];
const check = (ok, msg) => {
  if (!ok) failures.push(msg);
};

const { server, port } = await startServer();
const baseUrl = `http://127.0.0.1:${port}`;
let browser = null;

try {
  try {
    browser = await pw.chromium.launch({ headless: true });
  } catch (err) {
    console.error(`Chromium unavailable: ${err.message}`);
    process.exit(2);
  }

  const context = await browser.newContext({ viewport: { width: 1512, height: 950 } });
  const page = await context.newPage();

  const consoleErrors = [];
  const pageErrors = [];
  page.on("console", (msg) => {
    if (msg.type() === "error") consoleErrors.push(msg.text());
  });
  page.on("pageerror", (err) => pageErrors.push(err.message));

  /* 1. Deep-link `/?tab=routing` → lands on `/agents?tab=routing` with B28 routing tab active */
  await page.goto(`${baseUrl}/?tab=routing`, { waitUntil: "networkidle" });
  await page.waitForSelector('[data-agents-view][data-agents-active-tab="routing"]');
  await page.waitForSelector("[data-routing-rule]");

  const initial = await page.evaluate(() => {
    const root = document.querySelector("[data-agents-view]");
    const platforms = [...document.querySelectorAll("[data-routing-platform]")].map((el) => ({
      id: el.getAttribute("data-routing-platform"),
      available: el.getAttribute("data-routing-available"),
      countText: el.querySelector("[data-routing-platform-count]")?.textContent?.trim() ?? "",
      missingTitle: el.querySelector(".td-st-missing")?.getAttribute("title") ?? null,
    }));
    const rules = [...document.querySelectorAll("[data-routing-rule]")].map((el) => ({
      id: el.getAttribute("data-routing-rule"),
      rank: el.querySelector("[data-routing-rank]")?.textContent?.trim() ?? "",
      enabled: el.getAttribute("data-routing-rule-enabled"),
      rolesSummary: el.querySelector("[data-routing-roles-summary]")?.textContent?.trim() ?? "",
      kindsSummary: el.querySelector("[data-routing-kinds-summary]")?.textContent?.trim() ?? "",
      labelsSummary: el.querySelector("[data-routing-labels-summary]")?.textContent?.trim() ?? "",
      labelsAfterKinds:
        el.querySelector("[data-routing-kinds]")?.nextElementSibling?.hasAttribute("data-routing-labels") ?? false,
      promptPlaceholder: el.querySelector("[data-routing-prompt]")?.getAttribute("data-i18n-placeholder") ?? "",
      targetKind: el.querySelector("[data-routing-target-kind]")?.getAttribute("data-routing-target-kind-value") ?? "",
      targetModel: el.querySelector("[data-routing-target-model]")?.value ?? "",
    }));
    return {
      pathname: location.pathname,
      search: location.search,
      navCount: document.querySelectorAll("[data-nav-item]").length,
      viewToggleCount: document.querySelectorAll("[data-view-toggle] [data-view]").length,
      activeTab: root?.getAttribute("data-agents-active-tab"),
      overviewHidden: document.querySelector('[data-agents-panel="overview"]')?.hasAttribute("hidden"),
      routingHidden: document.querySelector('[data-agents-panel="routing"]')?.hasAttribute("hidden"),
      routingPressed: document.querySelector('[data-agents-tab="routing"]')?.getAttribute("aria-pressed"),
      platforms,
      rules,
      hasDefaultRow: document.querySelector("[data-routing-default]") !== null,
      saveDisabled: document.querySelector("[data-routing-save]")?.disabled ?? null,
      discardHidden: document.querySelector("[data-routing-discard]")?.hasAttribute("hidden"),
      dirty: document.querySelector("[data-routing-draft-state]")?.getAttribute("data-routing-dirty"),
    };
  });

  check(initial.pathname === "/agents" && initial.search === "?tab=routing", `C2 URL: ${initial.pathname}${initial.search}`);
  check(initial.navCount === 5 && initial.viewToggleCount === 2, `A1 nav=${initial.navCount} viewToggle=${initial.viewToggleCount}`);
  check(initial.activeTab === "routing" && initial.overviewHidden === true && initial.routingHidden === false, `A2/C2 activeTab=${initial.activeTab}`);
  check(initial.routingPressed === "true", `C2 routingPressed=${initial.routingPressed}`);
  check(
    JSON.stringify(initial.platforms.map((p) => p.id)) === JSON.stringify(["claude", "codex", "pi", "antigravity"]),
    `A3 platform order: ${JSON.stringify(initial.platforms.map((p) => p.id))}`,
  );
  const agy = initial.platforms.find((p) => p.id === "antigravity");
  check(
    agy?.available === "false" && agy?.countText === "—" && Boolean(agy?.missingTitle),
    `A3/R2 antigravity unavailable must render em dash + title, got ${JSON.stringify(agy)}`,
  );
  check(initial.rules.length === 3 && initial.hasDefaultRow && initial.saveDisabled === true && initial.discardHidden === true && initial.dirty === "false", `A4 initial ledger: ${JSON.stringify({ count: initial.rules.length, saveDisabled: initial.saveDisabled, dirty: initial.dirty })}`);
  check(
    initial.rules.every((r) => r.labelsSummary === "All labels" && r.labelsAfterKinds === true),
    `TP-0816 labels capsule must appear after kinds defaulting to 'All labels', got ${JSON.stringify(initial.rules)}`,
  );

  /* 1b. Form alignment: capsule chevrons are 12x12px (not unsized SVG defaults),
     focused fields suppress daisyUI's outer 2px outline in favour of the 3px brand halo,
     and the platform select + model input share the 32px field height. */
  const capsuleChevrons = await page.evaluate(() =>
    [...document.querySelectorAll("[data-routing-roles] svg.td-icon-xs, [data-routing-kinds] svg.td-icon-xs, [data-routing-labels] svg.td-icon-xs")].map((el) => {
      const r = el.getBoundingClientRect();
      return { w: Math.round(r.width * 10) / 10, h: Math.round(r.height * 10) / 10 };
    }),
  );
  check(
    capsuleChevrons.length === 9 && capsuleChevrons.every((c) => c.w === 12 && c.h === 12),
    `B28 capsule chevrons must be 12x12px (9 across roles/kinds/labels), got ${JSON.stringify(capsuleChevrons)}`,
  );

  for (const [label, sel] of [
    ["prompt", "[data-routing-prompt]"],
    ["target-kind", "[data-routing-target-kind] > summary"],
    ["target-model", "[data-routing-target-model]"],
  ]) {
    await page.focus(sel);
    const st = await page.evaluate((s) => {
      const el = document.querySelector(s);
      const cs = getComputedStyle(el);
      return { outlineStyle: cs.outlineStyle, boxShadow: cs.boxShadow, h: Math.round(el.getBoundingClientRect().height * 10) / 10 };
    }, sel);
    check(
      st.outlineStyle === "none" && /0px 0px 0px 3px/.test(st.boxShadow),
      `B28 ${label} focus must use 3px halo with outline:none, got ${JSON.stringify(st)}`,
    );
    if (label !== "prompt") {
      check(st.h === 32, `B28 ${label} height must match 32px field family, got ${st.h}`);
    }
  }
  await page.keyboard.press("Escape");

  /* 1c. Platform `UiSelect` (`<details>` + `.td-label-trigger` + `.td-details-menu`)
     renders a 14x14px `svg.td-icon.td-icon-sm` caret with right padding, marks its active
     option with `aria-selected="true"`, closes on Escape, and the page carries zero native
     `<select>` elements. Model combobox exposes a dropdown toggle button that lists all
     known models even when a model is already filled in. */
  const selectCaret = await page.evaluate(() => {
    const details = document.querySelector("[data-routing-target-kind]");
    const summary = details?.querySelector(":scope > summary");
    const svg = summary?.querySelector("svg.td-icon.td-icon-sm");
    if (!details || !summary || !svg) return null;
    const cs = getComputedStyle(summary);
    const r = svg.getBoundingClientRect();
    return {
      tag: details.tagName,
      dismiss: details.hasAttribute("data-dismiss-on-outside"),
      nativeSelects: document.querySelectorAll("select").length,
      w: Math.round(r.width * 10) / 10,
      h: Math.round(r.height * 10) / 10,
      padRight: parseFloat(cs.paddingRight),
      selectedCount: details.querySelectorAll('[data-ui-select-option][aria-selected="true"]').length,
    };
  });
  check(
    selectCaret !== null &&
      selectCaret.tag === "DETAILS" &&
      selectCaret.dismiss === true &&
      selectCaret.nativeSelects === 0 &&
      selectCaret.w === 14 &&
      selectCaret.h === 14 &&
      selectCaret.padRight >= 24 &&
      selectCaret.selectedCount === 1,
    `B28 target-kind UiSelect must render <details> + 14x14px caret + aria-selected + 0 native <select>, got ${JSON.stringify(selectCaret)}`,
  );

  // Opening platform UiSelect and pressing Escape closes it cleanly
  await page.click('[data-routing-rule="rule_02"] [data-routing-target-kind] > summary');
  const kindMenuOpened = await page.evaluate(
    () => document.querySelector('[data-routing-rule="rule_02"] [data-routing-target-kind]')?.hasAttribute("open") ?? false,
  );
  await page.keyboard.press("Escape");
  const kindMenuClosed = await page.evaluate(
    () => !(document.querySelector('[data-routing-rule="rule_02"] [data-routing-target-kind]')?.hasAttribute("open") ?? true),
  );
  check(kindMenuOpened && kindMenuClosed, `B28 target-kind UiSelect open/Escape failed: opened=${kindMenuOpened} closed=${kindMenuClosed}`);

  const toggleCheck = await page.evaluate(() => {
    const btn = document.querySelector('[data-routing-rule="rule_02"] [data-routing-model-toggle]');
    const svg = btn?.querySelector("svg.td-icon-sm");
    if (!btn || !svg) return null;
    const r = svg.getBoundingClientRect();
    return { w: Math.round(r.width * 10) / 10, h: Math.round(r.height * 10) / 10 };
  });
  check(
    toggleCheck !== null && toggleCheck.w === 14 && toggleCheck.h === 14,
    `B28 model combobox must render a 14x14px dropdown toggle chevron, got ${JSON.stringify(toggleCheck)}`,
  );

  await page.click('[data-routing-rule="rule_02"] [data-routing-model-toggle]');
  const browseAllMenu = await page.evaluate(() => {
    const menu = document.querySelector('[data-routing-rule="rule_02"] [data-routing-model-menu]');
    const opts = [...(menu?.querySelectorAll("[data-routing-model-opt]") ?? [])].map((b) => ({
      id: b.getAttribute("data-routing-model-opt"),
      selected: b.getAttribute("aria-selected"),
    }));
    return { hidden: menu?.hasAttribute("hidden"), opts };
  });
  check(
    browseAllMenu.hidden === false &&
      browseAllMenu.opts.length >= 2 &&
      browseAllMenu.opts.some((o) => o.id === "claude-opus-4-6" && o.selected === "true") &&
      browseAllMenu.opts.some((o) => o.id === "claude-sonnet-4-6"),
    `B28 model toggle must list all known platform models with active selection, got ${JSON.stringify(browseAllMenu)}`,
  );
  await page.click('[data-routing-rule="rule_02"] [data-routing-model-toggle]');
  const closedAfterSecondToggle = await page.evaluate(
    () => document.querySelector('[data-routing-rule="rule_02"] [data-routing-model-menu]')?.hasAttribute("hidden"),
  );
  check(closedAfterSecondToggle === true, "B28 second toggle click must close model menu");

  /* 2. Tab switching Overview ↔ Routing rules syncs `?tab=routing` */
  await page.click('[data-agents-tab="overview"]');
  await page.waitForTimeout(100);
  const overviewState = await page.evaluate(() => ({
    search: location.search,
    activeTab: document.querySelector("[data-agents-view]")?.getAttribute("data-agents-active-tab"),
    overviewHidden: document.querySelector('[data-agents-panel="overview"]')?.hasAttribute("hidden"),
    routingHidden: document.querySelector('[data-agents-panel="routing"]')?.hasAttribute("hidden"),
  }));
  check(overviewState.search === "" && overviewState.activeTab === "overview" && overviewState.overviewHidden === false && overviewState.routingHidden === true, `C1 overview tab: ${JSON.stringify(overviewState)}`);

  await page.click('[data-agents-tab="routing"]');
  await page.waitForTimeout(100);
  const backToRouting = await page.evaluate(() => ({
    search: location.search,
    activeTab: document.querySelector("[data-agents-view]")?.getAttribute("data-agents-active-tab"),
  }));
  check(backToRouting.search === "?tab=routing" && backToRouting.activeTab === "routing", `C1 back to routing: ${JSON.stringify(backToRouting)}`);

  /* 3. Enable toggle + Role multi-select capsule (`linus +1` → `All roles`) */
  await page.click('[data-routing-rule="rule_03"] [data-routing-enabled]');
  const afterToggle = await page.evaluate(() => ({
    enabled: document.querySelector('[data-routing-rule="rule_03"]')?.getAttribute("data-routing-rule-enabled"),
    dirty: document.querySelector("[data-routing-draft-state]")?.getAttribute("data-routing-dirty"),
    saveDisabled: document.querySelector("[data-routing-save]")?.disabled,
    discardHidden: document.querySelector("[data-routing-discard]")?.hasAttribute("hidden"),
  }));
  check(afterToggle.enabled === "true" && afterToggle.dirty === "true" && afterToggle.saveDisabled === false && afterToggle.discardHidden === false, `C3 toggle: ${JSON.stringify(afterToggle)}`);

  await page.click('[data-routing-rule="rule_01"] [data-routing-roles] summary');
  await page.click('[data-routing-rule="rule_01"] [data-routing-role-opt="linus"]');
  await page.click('[data-routing-rule="rule_01"] [data-routing-role-opt="jobs"]');
  const afterRoles = await page.evaluate(() => ({
    summary: document.querySelector('[data-routing-rule="rule_01"] [data-routing-roles-summary]')?.textContent?.trim(),
    scoped: document.querySelector('[data-routing-rule="rule_01"] [data-routing-roles]')?.getAttribute("data-routing-scoped"),
  }));
  check(afterRoles.summary === "linus +1" && afterRoles.scoped === "true", `C4 multi-role capsule: ${JSON.stringify(afterRoles)}`);

  await page.click('[data-routing-rule="rule_01"] [data-routing-role-opt="all"]');
  const resetRoles = await page.evaluate(() => ({
    summary: document.querySelector('[data-routing-rule="rule_01"] [data-routing-roles-summary]')?.textContent?.trim(),
    scoped: document.querySelector('[data-routing-rule="rule_01"] [data-routing-roles]')?.getAttribute("data-routing-scoped"),
  }));
  check(resetRoles.summary === "All roles" && resetRoles.scoped === "false", `C4 reset all roles: ${JSON.stringify(resetRoles)}`);
  // Close details cleanly
  await page.keyboard.press("Escape");

  /* 3b. TP-0816: Label multi-select capsule (`bug +1` -> `All labels`) */
  await page.click('[data-routing-rule="rule_01"] [data-routing-labels] summary');
  await page.click('[data-routing-rule="rule_01"] [data-routing-label-opt="bug"]');
  await page.click('[data-routing-rule="rule_01"] [data-routing-label-opt="security"]');
  const afterLabels = await page.evaluate(() => ({
    summary: document.querySelector('[data-routing-rule="rule_01"] [data-routing-labels-summary]')?.textContent?.trim(),
    scoped: document.querySelector('[data-routing-rule="rule_01"] [data-routing-labels]')?.getAttribute("data-routing-scoped"),
  }));
  check(afterLabels.summary === "bug +1" && afterLabels.scoped === "true", `TP-0816 multi-label capsule: ${JSON.stringify(afterLabels)}`);

  await page.click('[data-routing-rule="rule_01"] [data-routing-label-opt="all"]');
  const resetLabels = await page.evaluate(() => ({
    summary: document.querySelector('[data-routing-rule="rule_01"] [data-routing-labels-summary]')?.textContent?.trim(),
    scoped: document.querySelector('[data-routing-rule="rule_01"] [data-routing-labels]')?.getAttribute("data-routing-scoped"),
  }));
  check(resetLabels.summary === "All labels" && resetLabels.scoped === "false", `TP-0816 reset all labels: ${JSON.stringify(resetLabels)}`);
  await page.keyboard.press("Escape");

  /* 4. Add rule #4, dynamic placeholder, empty-condition & `--evil-flag` validation */
  await page.click("[data-routing-add]");
  const newRuleId = await page.evaluate(() => {
    const rows = document.querySelectorAll("[data-routing-rule]");
    return rows[rows.length - 1]?.getAttribute("data-routing-rule") ?? "";
  });
  check(newRuleId !== "", "C5 add rule created row #4");

  const reqPlaceholder = await page.getAttribute(`[data-routing-rule="${newRuleId}"] [data-routing-prompt]`, "data-i18n-placeholder");
  check(reqPlaceholder === "routing.rule.promptRequired", `C5 unscoped placeholder=${reqPlaceholder}`);

  // Direct save blocked with prompt aria-invalid + visible error
  await page.click("[data-routing-save]");
  const condInvalid = await page.evaluate((id) => ({
    promptInvalid: document.querySelector(`[data-routing-rule="${id}"] [data-routing-prompt]`)?.getAttribute("aria-invalid"),
    errorHidden: document.querySelector("[data-routing-error]")?.hasAttribute("hidden"),
  }), newRuleId);
  check(condInvalid.promptInvalid === "true" && condInvalid.errorHidden === false, `C5 empty condition blocked: ${JSON.stringify(condInvalid)}`);

  // Pick pure Label=security (no Role/Kind) → placeholder flips to optional; then also pick Kind=evolution; enter `--evil-flag` → blocked on model
  await page.click(`[data-routing-rule="${newRuleId}"] [data-routing-labels] summary`);
  await page.click(`[data-routing-rule="${newRuleId}"] [data-routing-label-opt="security"]`);
  await page.keyboard.press("Escape");

  const labelOnlyPlaceholder = await page.getAttribute(`[data-routing-rule="${newRuleId}"] [data-routing-prompt]`, "data-i18n-placeholder");
  check(labelOnlyPlaceholder === "routing.rule.promptOptional", `TP-0816 pure-label scoped placeholder=${labelOnlyPlaceholder}`);

  await page.click(`[data-routing-rule="${newRuleId}"] [data-routing-kinds] summary`);
  await page.click(`[data-routing-rule="${newRuleId}"] [data-routing-kind-opt="evolution"]`);
  await page.keyboard.press("Escape");

  const optPlaceholder = await page.getAttribute(`[data-routing-rule="${newRuleId}"] [data-routing-prompt]`, "data-i18n-placeholder");
  check(optPlaceholder === "routing.rule.promptOptional", `C5 scoped placeholder=${optPlaceholder}`);

  await page.fill(`[data-routing-rule="${newRuleId}"] [data-routing-target-model]`, "--evil-flag");
  await page.click("[data-routing-save]");
  const modelInvalid = await page.evaluate((id) => ({
    modelInvalid: document.querySelector(`[data-routing-rule="${id}"] [data-routing-target-model]`)?.getAttribute("aria-invalid"),
    errorHidden: document.querySelector("[data-routing-error]")?.hasAttribute("hidden"),
  }), newRuleId);
  check(modelInvalid.modelInvalid === "true" && modelInvalid.errorHidden === false, `C5 --evil-flag blocked: ${JSON.stringify(modelInvalid)}`);

  /* 5. Platform-filtered model combobox, Escape dismiss, custom gateway ID & atomic PUT save */
  await page.click(`[data-routing-rule="${newRuleId}"] [data-routing-target-kind] > summary`);
  await page.click(`[data-routing-rule="${newRuleId}"] [data-routing-target-kind] [data-ui-select-option="codex"]`);
  const chosenPlatform = await page.evaluate((id) => {
    const host = document.querySelector(`[data-routing-rule="${id}"] [data-routing-target-kind]`);
    return {
      value: host?.getAttribute("data-routing-target-kind-value") ?? "",
      open: host?.hasAttribute("open") ?? false,
      codexSelected: host?.querySelector('[data-ui-select-option="codex"]')?.getAttribute("aria-selected") ?? null,
    };
  }, newRuleId);
  check(
    chosenPlatform.value === "codex" && chosenPlatform.open === false && chosenPlatform.codexSelected === "true",
    `C6 platform UiSelect codex selection failed: ${JSON.stringify(chosenPlatform)}`,
  );
  await page.fill(`[data-routing-rule="${newRuleId}"] [data-routing-target-model]`, "");
  await page.focus(`[data-routing-rule="${newRuleId}"] [data-routing-target-model]`);
  const codexOpts = await page.evaluate((id) => {
    const menu = document.querySelector(`[data-routing-rule="${id}"] [data-routing-model-menu]`);
    return {
      hidden: menu?.hasAttribute("hidden"),
      options: [...(menu?.querySelectorAll("[data-routing-model-opt]") ?? [])].map((b) => b.getAttribute("data-routing-model-opt")),
    };
  }, newRuleId);
  check(
    codexOpts.hidden === false &&
      codexOpts.options.includes("gpt-5.3-codex") &&
      !codexOpts.options.includes("claude-opus-4-6"),
    `C6 codex combobox filter: ${JSON.stringify(codexOpts)}`,
  );

  // C9: Escape closes combobox menu immediately
  await page.keyboard.press("Escape");
  const menuHiddenAfterEsc = await page.evaluate(
    (id) => document.querySelector(`[data-routing-rule="${id}"] [data-routing-model-menu]`)?.hasAttribute("hidden"),
    newRuleId,
  );
  check(menuHiddenAfterEsc === true, "C9 Escape must close model combobox menu");

  // Type custom gateway ID, pick custom option, move up, and atomically save
  await page.focus(`[data-routing-rule="${newRuleId}"] [data-routing-target-model]`);
  await page.fill(`[data-routing-rule="${newRuleId}"] [data-routing-target-model]`, "gateway/qwen-3-max");
  await page.click(`[data-routing-rule="${newRuleId}"] [data-routing-model-opt="gateway/qwen-3-max"]`);
  await page.click(`[data-routing-rule="${newRuleId}"] [data-routing-move-up]`);

  const beforeSaveRanks = await page.evaluate(() =>
    [...document.querySelectorAll("[data-routing-rule]")].map((r) => [
      r.querySelector("[data-routing-rank]")?.textContent?.trim(),
      r.getAttribute("data-routing-rule"),
    ]),
  );
  check(beforeSaveRanks.length === 4 && beforeSaveRanks[2][1] === newRuleId && beforeSaveRanks[2][0] === "#3", `C7 move-up ranks: ${JSON.stringify(beforeSaveRanks)}`);

  await page.click("[data-routing-save]");
  await page.waitForFunction(() => document.querySelector("[data-routing-draft-state]")?.getAttribute("data-routing-dirty") === "false");
  const afterSave = await page.evaluate((id) => ({
    dirty: document.querySelector("[data-routing-draft-state]")?.getAttribute("data-routing-dirty"),
    saveDisabled: document.querySelector("[data-routing-save]")?.disabled,
    errorHidden: document.querySelector("[data-routing-error]")?.hasAttribute("hidden"),
    ruleCount: document.querySelectorAll("[data-routing-rule]").length,
    savedLabels: document.querySelector(`[data-routing-rule="${id}"] [data-routing-labels]`)?.getAttribute("data-routing-values") ?? "",
    savedLabelsSummary: document.querySelector(`[data-routing-rule="${id}"] [data-routing-labels-summary]`)?.textContent?.trim() ?? "",
  }), newRuleId);
  check(
    afterSave.dirty === "false" &&
      afterSave.saveDisabled === true &&
      afterSave.errorHidden === true &&
      afterSave.ruleCount === 4 &&
      afterSave.savedLabels === "security" &&
      afterSave.savedLabelsSummary === "security",
    `C6/TP-0816 save result: ${JSON.stringify(afterSave)}`,
  );

  /* 6. Delete all → empty state → Discard restores all 4 saved rules */
  for (let i = 0; i < 4; i += 1) {
    await page.click("[data-routing-rule] [data-routing-delete]");
  }
  const emptyState = await page.evaluate(() => ({
    count: document.querySelectorAll("[data-routing-rule]").length,
    emptyHidden: document.querySelector("[data-routing-empty]")?.hasAttribute("hidden"),
    discardHidden: document.querySelector("[data-routing-discard]")?.hasAttribute("hidden"),
  }));
  check(emptyState.count === 0 && emptyState.emptyHidden === false && emptyState.discardHidden === false, `C7 empty state: ${JSON.stringify(emptyState)}`);

  await page.click("[data-routing-discard]");
  const afterDiscard = await page.evaluate(() => ({
    count: document.querySelectorAll("[data-routing-rule]").length,
    dirty: document.querySelector("[data-routing-draft-state]")?.getAttribute("data-routing-dirty"),
  }));
  check(afterDiscard.count === 4 && afterDiscard.dirty === "false", `C7 discard restore: ${JSON.stringify(afterDiscard)}`);

  /* 7. SSE `llm_routing.updated`: clean draft silently syncs; dirty draft preserves unsaved input */
  await page.evaluate(async () => {
    await fetch("/__control/llm-routing-push", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        rules: [
          {
            id: "rule_01",
            enabled: true,
            name: "",
            match_roles: [],
            match_kinds: ["review"],
            condition_prompt: "",
            target_actor_kind: "codex",
            target_model: "gpt-5.3-codex",
          },
          {
            id: "rule_02",
            enabled: true,
            name: "",
            match_roles: ["linus"],
            match_kinds: ["task"],
            condition_prompt: "Synced via SSE",
            target_actor_kind: "claude",
            target_model: "claude-opus-4-6",
          },
        ],
      }),
    });
  });
  await page.waitForFunction(() => document.querySelectorAll("[data-routing-rule]").length === 2, { timeout: 5000 });
  const afterCleanSse = await page.evaluate(() => ({
    count: document.querySelectorAll("[data-routing-rule]").length,
    prompt2: document.querySelector('[data-routing-rule="rule_02"] [data-routing-prompt]')?.value ?? "",
    dirty: document.querySelector("[data-routing-draft-state]")?.getAttribute("data-routing-dirty"),
  }));
  check(afterCleanSse.count === 2 && afterCleanSse.prompt2 === "Synced via SSE" && afterCleanSse.dirty === "false", `SSE clean sync: ${JSON.stringify(afterCleanSse)}`);

  // Make draft dirty, then push SSE update → user input must NOT be clobbered, while platform catalog updates
  await page.fill('[data-routing-rule="rule_02"] [data-routing-prompt]', "Local unsaved edit");
  await page.evaluate(async () => {
    await fetch("/__control/llm-routing-push", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        models_by_kind: {
          antigravity: [
            { actor_kind: "antigravity", model_id: "gemini-4-neon-high", display_name: "gemini-4-neon-high", is_default: true, source: "cli_probe", available: true },
          ],
        },
      }),
    });
  });
  await page.waitForFunction(
    () => document.querySelector('[data-routing-platform="antigravity"]')?.getAttribute("data-routing-available") === "true",
    { timeout: 5000 },
  );
  const afterDirtySse = await page.evaluate(() => ({
    prompt2: document.querySelector('[data-routing-rule="rule_02"] [data-routing-prompt]')?.value ?? "",
    dirty: document.querySelector("[data-routing-draft-state]")?.getAttribute("data-routing-dirty"),
    agyCount: document.querySelector('[data-routing-platform="antigravity"] [data-routing-platform-count]')?.textContent?.trim() ?? "",
  }));
  check(
    afterDirtySse.prompt2 === "Local unsaved edit" && afterDirtySse.dirty === "true" && afterDirtySse.agyCount === "1 models",
    `SSE dirty preserve: ${JSON.stringify(afterDirtySse)}`,
  );
  await page.click("[data-routing-discard]");

  /* 8. Responsive viewports (`1512 / 980 / 760 / 430`) zero horizontal overflow + zh i18n */
  for (const width of [1512, 980, 760, 430]) {
    await page.setViewportSize({ width, height: 900 });
    await page.waitForTimeout(60);
    const overflow = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
    check(overflow <= 0, `Viewport ${width}px overflow ${overflow}px`);
  }
  await page.setViewportSize({ width: 1512, height: 950 });

  await page.click("[data-lang-select]");
  await page.click('[data-lang-option="zh"]');
  await page.waitForTimeout(80);
  const zhCopy = await page.evaluate(() => ({
    tab: document.querySelector('[data-agents-tab="routing"]')?.textContent?.trim(),
    fallbackTag: document.querySelector("[data-routing-default] .td-routing-default-tag")?.textContent?.trim(),
    saveBtn: document.querySelector("[data-routing-save]")?.textContent?.trim(),
    labelsK: document.querySelector('[data-routing-labels] .td-routing-capsule-k')?.textContent?.trim(),
    labelsAll: document.querySelector('[data-routing-labels] [data-routing-labels-summary]')?.textContent?.trim(),
  }));
  check(
    zhCopy.tab === "路由规则" &&
      zhCopy.fallbackTag === "默认兜底" &&
      zhCopy.saveBtn === "保存路由规则" &&
      zhCopy.labelsK === "标签" &&
      zhCopy.labelsAll === "全部标签",
    `C8/TP-0816 zh copy: ${JSON.stringify(zhCopy)}`,
  );
  // Switch back to en
  await page.click("[data-lang-select]");
  await page.click('[data-lang-option="en"]');
  await page.waitForTimeout(80);

  /* 9. B16 DetailDrawer session telemetry routing provenance (routed vs unrouted vs no-telemetry) */
  await page.click('[data-nav-item="board"]');
  await page.waitForSelector('[data-card][data-identifier="TD-1"]');
  await page.click('[data-card][data-identifier="TD-1"]');
  await page.waitForSelector('[data-detail-tab="sessions"]');
  await page.click('[data-detail-tab="sessions"]');
  await page.waitForSelector("[data-session-telemetry]");

  const drawerProvenance = await page.evaluate(() => {
    const rows = [...document.querySelectorAll("[data-detail-agent-session-body] [data-agent-session]")];
    return rows.map((row) => {
      const route = row.querySelector("[data-session-routing]");
      return {
        status: row.querySelector("[data-session-status]")?.getAttribute("data-session-status"),
        hasStrip: row.querySelector("[data-session-telemetry]") !== null,
        labels: [...row.querySelectorAll("[data-session-telemetry] dt")].map((d) => d.textContent.trim()),
        modelChip: row.querySelector("[data-session-model] .td-st-chip")?.textContent?.trim() ?? null,
        routeText: route?.textContent?.trim() ?? null,
        routeRuleId: route?.getAttribute("data-routing-rule-id") ?? null,
        routeTitle: route?.getAttribute("title") ?? null,
      };
    });
  });

  const [unroutedRow, routedRow] = drawerProvenance;
  check(
    unroutedRow?.hasStrip === true && unroutedRow?.routeText === null && unroutedRow?.routeRuleId === null,
    `B16 unrouted row must show zero routing tag: ${JSON.stringify(unroutedRow)}`,
  );
  check(
    routedRow?.hasStrip === true &&
      JSON.stringify(routedRow?.labels) === JSON.stringify(["Model", "Tokens", "Time", "Skills"]) &&
      routedRow?.modelChip === "deepseek-flash" &&
      routedRow?.routeText === "routed #2" &&
      routedRow?.routeRuleId === "rule_02" &&
      /Requested: claude-opus-4-6/.test(routedRow?.routeTitle ?? "") &&
      /Rule #2/.test(routedRow?.routeTitle ?? "") &&
      /SQLite trigger/.test(routedRow?.routeTitle ?? ""),
    `B16 routed row provenance mismatch: ${JSON.stringify(routedRow)}`,
  );

  // Also check TD-3 (no-telemetry row with routing fields) renders NO empty telemetry strip
  await page.keyboard.press("Escape");
  await page.waitForTimeout(100);
  await page.click('[data-card][data-identifier="TD-3"]');
  await page.waitForSelector('[data-detail-tab="sessions"]');
  await page.click('[data-detail-tab="sessions"]');
  await page.waitForSelector("[data-detail-agent-session-body] [data-agent-session]");
  const noTelCount = await page.evaluate(
    () => document.querySelectorAll("[data-detail-agent-session-body] [data-session-telemetry]").length,
  );
  check(noTelCount === 0, `B16 no-telemetry row must render 0 telemetry strips, got ${noTelCount}`);

  /* 10. TP-0751 — B28 empty-state one-click bootstrap (idle -> pending -> reload -> cancel -> failed -> retry -> completed) */
  await page.keyboard.press("Escape");
  await page.goto(`${baseUrl}/agents?tab=routing`, { waitUntil: "networkidle" });
  await page.waitForSelector('[data-agents-view][data-agents-active-tab="routing"]');

  // Clear saved rules via control endpoint so B28 enters the empty idle state
  await page.evaluate(async () => {
    await fetch("/__control/llm-routing-push", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ rules: [], bootstrap: null }),
    });
  });
  await page.waitForFunction(
    () => {
      const el = document.querySelector("[data-routing-empty]");
      return el && !el.hasAttribute("hidden") && el.getAttribute("data-routing-bootstrap-state") === "idle";
    },
    { timeout: 5000 },
  );

  const bootIdle = await page.evaluate(() => ({
    state: document.querySelector("[data-routing-empty]")?.getAttribute("data-routing-bootstrap-state"),
    bootstrapDisabled: document.querySelector("[data-routing-bootstrap]")?.disabled ?? null,
    pendingHidden: document.querySelector("[data-routing-bootstrap-pending]")?.hasAttribute("hidden"),
    errorHidden: document.querySelector("[data-routing-bootstrap-error]")?.hasAttribute("hidden"),
    actionsHidden: document.querySelector("[data-routing-empty-actions]")?.hasAttribute("hidden"),
  }));
  check(
    bootIdle.state === "idle" &&
      bootIdle.bootstrapDisabled === false &&
      bootIdle.pendingHidden === true &&
      bootIdle.errorHidden === true &&
      bootIdle.actionsHidden === false,
    `TP-0751 idle empty state: ${JSON.stringify(bootIdle)}`,
  );

  // Click one-click bootstrap -> pending
  await page.click("[data-routing-bootstrap]");
  await page.waitForFunction(
    () => document.querySelector("[data-routing-empty]")?.getAttribute("data-routing-bootstrap-state") === "pending",
    { timeout: 5000 },
  );

  // Page reload preserves pending state (backed by GET /api/v1/llm-routing bootstrap)
  await page.reload({ waitUntil: "networkidle" });
  await page.waitForSelector('[data-agents-view][data-agents-active-tab="routing"]');
  await page.waitForFunction(
    () => document.querySelector("[data-routing-empty]")?.getAttribute("data-routing-bootstrap-state") === "pending",
    { timeout: 5000 },
  );
  const afterReloadPending = await page.evaluate(() => ({
    state: document.querySelector("[data-routing-empty]")?.getAttribute("data-routing-bootstrap-state"),
    pendingHidden: document.querySelector("[data-routing-bootstrap-pending]")?.hasAttribute("hidden"),
    actionsHidden: document.querySelector("[data-routing-empty-actions]")?.hasAttribute("hidden"),
  }));
  check(
    afterReloadPending.state === "pending" &&
      afterReloadPending.pendingHidden === false &&
      afterReloadPending.actionsHidden === true,
    `TP-0751 pending persists across reload: ${JSON.stringify(afterReloadPending)}`,
  );

  // Cancel returns to idle and allows manual rule addition
  await page.click("[data-routing-bootstrap-cancel]");
  await page.waitForFunction(
    () => document.querySelector("[data-routing-empty]")?.getAttribute("data-routing-bootstrap-state") === "idle",
    { timeout: 5000 },
  );
  await page.click("[data-routing-empty-add]");
  const manualAfterCancel = await page.evaluate(() => document.querySelectorAll("[data-routing-rule]").length);
  check(manualAfterCancel === 1, `TP-0751 manual fallback after cancel: expected 1 rule, got ${manualAfterCancel}`);
  await page.click("[data-routing-discard]");
  await page.waitForFunction(
    () => document.querySelectorAll("[data-routing-rule]").length === 0,
    { timeout: 5000 },
  );

  // Trigger again, then simulate Supervisor failure via SSE -> failed state renders last_error + retry
  await page.click("[data-routing-bootstrap]");
  await page.waitForFunction(
    () => document.querySelector("[data-routing-empty]")?.getAttribute("data-routing-bootstrap-state") === "pending",
    { timeout: 5000 },
  );
  await page.evaluate(async () => {
    await fetch("/__control/llm-routing-push", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        rules: [],
        bootstrap: {
          id: "boot-fail-dom",
          status: "failed",
          lang: "en",
          created_by: "Terry",
          created_kind: "human",
          created_at: new Date().toISOString(),
          settled_at: new Date().toISOString(),
          settled_by: "Board",
          settled_by_kind: "system",
          generated_rules: [],
          last_error: "primary agent timed out after 45000ms",
        },
      }),
    });
  });
  await page.waitForFunction(
    () => document.querySelector("[data-routing-empty]")?.getAttribute("data-routing-bootstrap-state") === "failed",
    { timeout: 5000 },
  );
  const failedUi = await page.evaluate(() => ({
    errorHidden: document.querySelector("[data-routing-bootstrap-error]")?.hasAttribute("hidden"),
    errorDetail: document.querySelector("[data-routing-bootstrap-error-detail]")?.textContent?.trim() ?? "",
    retryLabelKey: document.querySelector("[data-routing-bootstrap] [data-i18n]")?.getAttribute("data-i18n"),
  }));
  check(
    failedUi.errorHidden === false &&
      failedUi.errorDetail === "primary agent timed out after 45000ms" &&
      failedUi.retryLabelKey === "routing.bootstrap.retry",
    `TP-0751 failed UI: ${JSON.stringify(failedUi)}`,
  );

  // Click retry -> pending -> simulate Supervisor completion via SSE -> rules auto-render & empty hides
  await page.click("[data-routing-bootstrap]");
  await page.waitForFunction(
    () => document.querySelector("[data-routing-empty]")?.getAttribute("data-routing-bootstrap-state") === "pending",
    { timeout: 5000 },
  );
  const generatedRules = [
    {
      id: "boot_01",
      rank: 0,
      enabled: true,
      name: "Independent review",
      match_roles: [],
      match_kinds: ["review"],
      condition_prompt: "",
      target_actor_kind: "codex",
      target_model: "gpt-5.3-codex",
      created_at: new Date().toISOString(),
      updated_at: new Date().toISOString(),
    },
    {
      id: "boot_02",
      rank: 1,
      enabled: true,
      name: "Architecture & migrations",
      match_roles: ["linus"],
      match_kinds: ["task"],
      condition_prompt: "Complex architecture or SQLite schema migrations",
      target_actor_kind: "claude",
      target_model: "claude-opus-4-6",
      created_at: new Date().toISOString(),
      updated_at: new Date().toISOString(),
    },
  ];
  await page.evaluate(async (rules) => {
    await fetch("/__control/llm-routing-push", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        rules,
        bootstrap: {
          id: "boot-ok-dom",
          status: "completed",
          lang: "en",
          created_by: "Terry",
          created_kind: "human",
          created_at: new Date().toISOString(),
          settled_at: new Date().toISOString(),
          settled_by: "Board",
          settled_by_kind: "system",
          generated_rules: rules,
          last_error: null,
        },
      }),
    });
  }, generatedRules);
  await page.waitForFunction(
    () =>
      document.querySelectorAll("[data-routing-rule]").length === 2 &&
      document.querySelector("[data-routing-empty]")?.hasAttribute("hidden"),
    { timeout: 5000 },
  );
  const completedUi = await page.evaluate(() => ({
    ruleIds: [...document.querySelectorAll("[data-routing-rule]")].map((el) => el.getAttribute("data-routing-rule")),
    emptyHidden: document.querySelector("[data-routing-empty]")?.hasAttribute("hidden"),
    dirty: document.querySelector("[data-routing-draft-state]")?.getAttribute("data-routing-dirty"),
  }));
  check(
    JSON.stringify(completedUi.ruleIds) === JSON.stringify(["boot_01", "boot_02"]) &&
      completedUi.emptyHidden === true &&
      completedUi.dirty === "false",
    `TP-0751 completed SSE render: ${JSON.stringify(completedUi)}`,
  );

  check(consoleErrors.length === 0, `consoleErrors: ${JSON.stringify(consoleErrors)}`);
  check(pageErrors.length === 0, `pageErrors: ${JSON.stringify(pageErrors)}`);

  if (failures.length > 0) {
    console.error(`TP-0750/TP-0751 llm-routing-dom failed (${failures.length}):\n - ${failures.join("\n - ")}`);
    process.exitCode = 1;
  } else {
    console.log("TP-0750/TP-0751 llm-routing-dom: PASS (B28 routing editor, combobox, SSE clean/dirty sync, empty-state one-click bootstrap, responsive/zh, B16 drawer provenance)");
  }
} finally {
  if (browser) await browser.close();
  server.close();
}
