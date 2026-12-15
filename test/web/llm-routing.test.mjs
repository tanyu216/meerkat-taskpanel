/**
 * B28.3 · LLM routing rules — pure projection, validation, combobox & store tests (TP-0750).
 *
 * Browser-free unit tests covering:
 *   1. Model ID validation mirroring SQLite CHECK constraints (blocking `-` flag injection).
 *   2. Rule draft normalization, equality (dirty detection), and wire serialization.
 *   3. Draft validation (Role/Kind or non-empty natural-language prompt required; valid model ID;
 *      max rules & max condition chars limits).
 *   4. 4-platform model catalog strip projection (`claude, codex, pi, antigravity`; unavailable
 *      or unreported renders unavailable with `available: false` and never fabricates `0`).
 *   5. Platform-filtered model combobox options + validated custom gateway model ID option.
 *   6. Capsule summary formatting (`All roles` / single / `first +N`) and role option derivation.
 */
import assert from "node:assert/strict";
import { register } from "node:module";
import { afterEach, describe, it } from "node:test";

import {
  ROUTING_KIND_OPTIONS,
  areRoutingDraftsEqual,
  buildModelComboboxOptions,
  buildPlatformCatalogCards,
  createEmptyRoutingRule,
  deriveBootstrapUiState,
  deriveRoutingLabelOptions,
  deriveRoutingRoleOptions,
  formatCapsuleSummary,
  isValidRoutingModelId,
  normalizeWireBootstrap,
  normalizeWireRule,
  serializeRulesForSave,
  validateRoutingDraft,
} from "../../web/src/lib/llm-routing.js";

register("./support/vue-loader.mjs", import.meta.url);

describe("web/llm-routing — model id validation", () => {
  it("accepts standard and custom gateway model IDs", () => {
    for (const id of [
      "claude-opus-4-6",
      "gpt-5.3-codex",
      "gateway/qwen-3-max",
      "openrouter:anthropic/claude-3.7@latest",
      "a",
      "A".repeat(128),
    ]) {
      assert.equal(isValidRoutingModelId(id), true, `expected valid: ${id}`);
    }
  });

  it("rejects empty, leading-dash (CLI flag injection), whitespace, and over-length values", () => {
    for (const bad of ["", "   ", "--evil-flag", "-m", "bad model", "A".repeat(129), null, undefined, 42]) {
      assert.equal(isValidRoutingModelId(bad), false, `expected invalid: ${String(bad)}`);
    }
  });
});

describe("web/llm-routing — normalization, dirty equality & wire serialization", () => {
  it("normalizes wire rules and detects draft changes accurately", () => {
    const wire = [
      {
        id: "rule_01",
        rank: 0,
        enabled: true,
        name: "Review codex",
        match_roles: [],
        match_kinds: ["review"],
        match_labels: [],
        condition_prompt: "",
        target_actor_kind: "codex",
        target_model: "gpt-5.3-codex",
      },
      {
        id: "rule_02",
        rank: 1,
        enabled: false,
        name: "",
        match_roles: ["linus"],
        match_kinds: ["task"],
        match_labels: ["Security", "security", "  bug "],
        condition_prompt: "SQLite triggers",
        target_actor_kind: "auto",
        target_model: "claude-opus-4-6",
      },
    ];
    const saved = wire.map((rule, index) => normalizeWireRule(rule, index));
    const draft = wire.map((rule, index) => normalizeWireRule(rule, index));

    assert.deepEqual(saved[1].matchLabels, ["Security", "bug"]);
    assert.equal(areRoutingDraftsEqual(draft, saved), true);

    draft[1].enabled = true;
    assert.equal(areRoutingDraftsEqual(draft, saved), false);

    draft[1].enabled = false;
    assert.equal(areRoutingDraftsEqual(draft, saved), true);

    draft[1].matchLabels = ["Security"];
    assert.equal(areRoutingDraftsEqual(draft, saved), false);
    draft[1].matchLabels = ["Security", "bug"];
    assert.equal(areRoutingDraftsEqual(draft, saved), true);

    // Reordering marks dirty
    assert.equal(areRoutingDraftsEqual([draft[1], draft[0]], saved), false);

    // Serialization produces canonical wire shape
    const payload = serializeRulesForSave(draft);
    assert.deepEqual(payload, [
      {
        id: "rule_01",
        enabled: true,
        name: "Review codex",
        match_roles: [],
        match_kinds: ["review"],
        match_labels: [],
        condition_prompt: "",
        target_actor_kind: "codex",
        target_model: "gpt-5.3-codex",
      },
      {
        id: "rule_02",
        enabled: false,
        name: "",
        match_roles: ["linus"],
        match_kinds: ["task"],
        match_labels: ["Security", "bug"],
        condition_prompt: "SQLite triggers",
        target_actor_kind: "auto",
        target_model: "claude-opus-4-6",
      },
    ]);
  });

  it("creates an enabled empty rule defaulting to auto platform", () => {
    const rule = createEmptyRoutingRule("rule_new_1");
    assert.equal(rule.id, "rule_new_1");
    assert.equal(rule.enabled, true);
    assert.deepEqual(rule.matchRoles, []);
    assert.deepEqual(rule.matchKinds, []);
    assert.deepEqual(rule.matchLabels, []);
    assert.equal(rule.conditionPrompt, "");
    assert.equal(rule.targetActorKind, "auto");
    assert.equal(rule.targetModel, "");
    assert.deepEqual([...ROUTING_KIND_OPTIONS], ["task", "review", "evolution"]);
  });
});

describe("web/llm-routing — draft validation", () => {
  it("passes when Role/Kind is picked with empty prompt, or when prompt is non-empty with no Role/Kind", () => {
    const result = validateRoutingDraft([
      {
        id: "r1",
        enabled: true,
        matchRoles: [],
        matchKinds: ["review"],
        conditionPrompt: "",
        targetActorKind: "codex",
        targetModel: "gpt-5.3-codex",
      },
      {
        id: "r2",
        enabled: false,
        matchRoles: [],
        matchKinds: [],
        matchLabels: [],
        conditionPrompt: "Minor UI wording tweaks",
        targetActorKind: "auto",
        targetModel: "gateway/qwen-3-max",
      },
      {
        id: "r3",
        enabled: true,
        matchRoles: [],
        matchKinds: [],
        matchLabels: ["security"],
        conditionPrompt: "",
        targetActorKind: "claude",
        targetModel: "claude-opus-4-6",
      },
    ]);
    assert.equal(result.valid, true);
    assert.equal(result.firstErrorKey, null);
    assert.deepEqual(result.rowErrors, [
      { promptInvalid: false, modelInvalid: false },
      { promptInvalid: false, modelInvalid: false },
      { promptInvalid: false, modelInvalid: false },
    ]);
  });

  it("flags empty condition (no Role/Kind and blank prompt) and CLI-flag target models", () => {
    const emptyCond = validateRoutingDraft([
      {
        id: "r1",
        enabled: true,
        matchRoles: [],
        matchKinds: [],
        conditionPrompt: "   ",
        targetActorKind: "auto",
        targetModel: "gpt-5.3-codex",
      },
    ]);
    assert.equal(emptyCond.valid, false);
    assert.equal(emptyCond.firstErrorKey, "routing.draft.invalidCondition");
    assert.equal(emptyCond.rowErrors[0].promptInvalid, true);
    assert.equal(emptyCond.rowErrors[0].modelInvalid, false);

    const badModel = validateRoutingDraft([
      {
        id: "r2",
        enabled: true,
        matchRoles: [],
        matchKinds: ["evolution"],
        conditionPrompt: "",
        targetActorKind: "codex",
        targetModel: "--evil-flag",
      },
    ]);
    assert.equal(badModel.valid, false);
    assert.equal(badModel.firstErrorKey, "routing.draft.invalidModel");
    assert.equal(badModel.rowErrors[0].promptInvalid, false);
    assert.equal(badModel.rowErrors[0].modelInvalid, true);
  });
});

describe("web/llm-routing — 4-platform model catalog strip", () => {
  it("projects all four platforms in canonical order and marks empty/unavailable platforms honestly", () => {
    const cards = buildPlatformCatalogCards({
      claude: [
        { model_id: "claude-opus-4-6", source: "config", available: true },
        { model_id: "claude-sonnet-4-6", source: "observed", available: true },
        { model_id: "claude-haiku-4-5", source: "builtin", available: true },
        { model_id: "opusplan", source: "builtin", available: true },
      ],
      codex: [
        { model_id: "gpt-5.3-codex", source: "cli_probe", available: true },
        { model_id: "gpt-5.1-codex-mini", source: "cli_probe", available: false },
      ],
      pi: [],
      antigravity: [{ model_id: "gemini-3-pro", source: "cli_probe", available: false }],
    });

    assert.deepEqual(
      cards.map((c) => c.platform),
      ["claude", "codex", "pi", "antigravity"],
    );

    assert.equal(cards[0].available, true);
    assert.equal(cards[0].count, 4);
    assert.equal(cards[0].previewText, "claude-opus-4-6 · claude-sonnet-4-6 · +2");
    assert.equal(cards[0].allModelsTitle, "claude-opus-4-6, claude-sonnet-4-6, claude-haiku-4-5, opusplan");
    assert.equal(cards[0].sourcesTitle, "config · observed · builtin");

    // Unavailable models excluded from available count
    assert.equal(cards[1].available, true);
    assert.equal(cards[1].count, 1);
    assert.equal(cards[1].previewText, "gpt-5.3-codex");

    // Empty and all-unavailable platforms report available=false and count=null (renders —, never 0)
    assert.equal(cards[2].available, false);
    assert.equal(cards[2].count, null);
    assert.equal(cards[3].available, false);
    assert.equal(cards[3].count, null);
  });
});

describe("web/llm-routing — platform-filtered model combobox & capsule helpers", () => {
  const modelsByKind = {
    claude: [
      { model_id: "claude-opus-4-6", source: "config", available: true },
      { model_id: "claude-sonnet-4-6", source: "observed", available: true },
    ],
    codex: [
      { model_id: "gpt-5.3-codex", source: "cli_probe", available: true },
      { model_id: "gpt-5.1-codex-mini", source: "cli_probe", available: true },
    ],
    pi: [{ model_id: "claude-sonnet-4-6", source: "cli_probe", available: true }],
    antigravity: [],
  };

  it("filters reported models by concrete platform and lists all platforms for auto", () => {
    const codexOpts = buildModelComboboxOptions("codex", "", modelsByKind);
    assert.deepEqual(
      codexOpts.map((o) => [o.modelId, o.platform, o.isCustom]),
      [
        ["gpt-5.3-codex", "codex", false],
        ["gpt-5.1-codex-mini", "codex", false],
      ],
    );

    const autoOpts = buildModelComboboxOptions("auto", "sonnet", modelsByKind);
    assert.deepEqual(
      autoOpts.map((o) => [o.modelId, o.platform, o.isCustom]),
      [
        ["claude-sonnet-4-6", "claude", false],
        ["claude-sonnet-4-6", "pi", false],
        ["sonnet", null, true],
      ],
    );
  });

  it("offers custom gateway model ID when valid and not an exact match, and rejects leading dash", () => {
    const custom = buildModelComboboxOptions("codex", "gateway/qwen-3-max", modelsByKind);
    assert.deepEqual(
      custom.map((o) => [o.modelId, o.isCustom]),
      [["gateway/qwen-3-max", true]],
    );

    const exact = buildModelComboboxOptions("codex", "gpt-5.3-codex", modelsByKind);
    assert.deepEqual(
      exact.map((o) => [o.modelId, o.isCustom]),
      [["gpt-5.3-codex", false]],
    );

    const flag = buildModelComboboxOptions("codex", "--evil-flag", modelsByKind);
    assert.deepEqual(flag, []);
  });

  it("formats capsule summaries and derives deduplicated role options", () => {
    assert.equal(formatCapsuleSummary([], "All roles"), "All roles");
    assert.equal(formatCapsuleSummary(["linus"], "All roles"), "linus");
    assert.equal(formatCapsuleSummary(["linus", "turing"], "All roles"), "linus +1");
    assert.equal(formatCapsuleSummary(["linus", "turing", "jobs"], "All roles"), "linus +2");

    const roles = deriveRoutingRoleOptions(
      [{ name: "jobs" }, { name: "linus" }],
      [{ matchRoles: ["linus", "reviewer-extra"] }],
    );
    assert.deepEqual(roles, ["jobs", "linus", "reviewer-extra"]);

    const labels = deriveRoutingLabelOptions(
      [{ display_name: "Security", norm: "security" }, { display_name: "bug", norm: "bug" }],
      [{ labels: ["docs", "BUG", "  "] }, { labels: [{ display_name: "api" }] }],
      [{ matchLabels: ["security", "custom-tag"] }],
    );
    assert.deepEqual(labels, ["api", "bug", "custom-tag", "docs", "Security"]);
  });
});

describe("web/stores/llm-routing — draft lifecycle, atomic PUT save & SSE sync", () => {
  afterEach(() => {
    delete globalThis.fetch;
  });

  it("loads snapshot, tracks dirty edits, validates, saves atomically, and syncs SSE without clobbering dirty drafts", async () => {
    const calls = [];
    let serverSnapshot = {
      rules: [
        {
          id: "rule_01",
          rank: 0,
          enabled: true,
          name: "",
          match_roles: [],
          match_kinds: ["review"],
          condition_prompt: "",
          target_actor_kind: "codex",
          target_model: "gpt-5.3-codex",
        },
      ],
      models_by_kind: {
        claude: [{ model_id: "claude-opus-4-6", source: "config", available: true }],
        codex: [{ model_id: "gpt-5.3-codex", source: "cli_probe", available: true }],
        pi: [],
        antigravity: [],
      },
      limits: { max_rules: 64, max_condition_chars: 1000 },
    };

    globalThis.fetch = async (url, init = {}) => {
      calls.push({ method: init.method ?? "GET", url, body: init.body ? JSON.parse(init.body) : null });
      if (init.method === "PUT" && url === "/api/v1/llm-routing") {
        const nextRules = (JSON.parse(init.body).rules ?? []).map((r, idx) => ({ ...r, rank: idx }));
        serverSnapshot = { ...serverSnapshot, rules: nextRules };
        return { status: 200, json: async () => ({ ok: true, data: serverSnapshot }) };
      }
      if (url === "/api/v1/llm-routing") {
        return { status: 200, json: async () => ({ ok: true, data: serverSnapshot }) };
      }
      return { status: 200, json: async () => ({ ok: true, data: {} }) };
    };

    const ui = await import("../../web/src/stores/ui.js");
    const store = await import("../../web/src/stores/llm-routing.js");

    store.resetLlmRoutingStore();
    ui.mirrorView("agents");

    await store.loadLlmRouting();
    assert.equal(store.llmRouting.loaded, true);
    assert.equal(store.llmRouting.draftRules.length, 1);
    assert.equal(store.isRoutingDirty(), false);
    assert.equal(store.routingRuleRankMap().get("rule_01"), 1);

    // Add an empty rule → dirty, fails client validation before hitting network
    store.addRoutingRule();
    assert.equal(store.llmRouting.draftRules.length, 2);
    assert.equal(store.isRoutingDirty(), true);
    const badRes = await store.saveLlmRouting();
    assert.equal(badRes.ok, false);
    assert.equal(store.llmRouting.errorKey, "routing.draft.invalidCondition");
    assert.equal(store.llmRouting.rowErrors[1].promptInvalid, true);
    assert.equal(calls.filter((c) => c.method === "PUT").length, 0);

    // Toggle labels on draft rule, verify pure-label validity and save round-trip
    store.toggleRoutingRuleLabel(1, "security");
    store.toggleRoutingRuleLabel(1, "bug");
    assert.deepEqual(store.llmRouting.draftRules[1].matchLabels, ["security", "bug"]);
    assert.equal(store.llmRouting.rowErrors[1].promptInvalid, false);
    // Case-insensitive toggle removes existing label; "all" clears all labels
    store.toggleRoutingRuleLabel(1, "SECURITY");
    assert.deepEqual(store.llmRouting.draftRules[1].matchLabels, ["bug"]);
    store.toggleRoutingRuleLabel(1, "all");
    assert.deepEqual(store.llmRouting.draftRules[1].matchLabels, []);
    store.toggleRoutingRuleLabel(1, "security");

    // Populate valid prompt + custom gateway model, move up, and save atomically
    store.setRoutingRulePrompt(1, "Architecture review");
    store.setRoutingRuleTargetModel(1, "gateway/qwen-3-max");
    store.moveRoutingRule(1, -1);
    assert.equal(store.llmRouting.draftRules[0].targetModel, "gateway/qwen-3-max");
    assert.deepEqual(store.llmRouting.draftRules[0].matchLabels, ["security"]);

    const okRes = await store.saveLlmRouting();
    assert.equal(okRes.ok, true);
    assert.equal(store.isRoutingDirty(), false);
    assert.equal(store.llmRouting.errorKey, null);
    assert.equal(calls.filter((c) => c.method === "PUT").length, 1);
    assert.equal(store.llmRouting.savedRules.length, 2);
    assert.deepEqual(store.llmRouting.savedRules[0].matchLabels, ["security"]);

    // SSE llm_routing.updated while clean → silently syncs new server snapshot into draft
    serverSnapshot = {
      ...serverSnapshot,
      rules: [
        {
          id: "rule_sse",
          rank: 0,
          enabled: true,
          name: "",
          match_roles: ["linus"],
          match_kinds: [],
          condition_prompt: "",
          target_actor_kind: "claude",
          target_model: "claude-opus-4-6",
        },
      ],
    };
    let pendingFn = null;
    store.handleLlmRoutingActivity(
      { event: "llm_routing.updated" },
      { schedule: (fn) => { pendingFn = fn; return Symbol("t"); }, cancel: () => {} },
    );
    assert.ok(pendingFn, "on-view llm_routing.updated schedules debounced refresh");
    await pendingFn();
    assert.deepEqual(
      store.llmRouting.draftRules.map((r) => r.id),
      ["rule_sse"],
      "clean draft silently adopts SSE update",
    );

    // SSE llm_routing.updated while dirty → updates savedRules & catalog without overwriting draft!
    store.setRoutingRulePrompt(0, "Unsaved user edit");
    assert.equal(store.isRoutingDirty(), true);
    serverSnapshot = {
      ...serverSnapshot,
      rules: [
        {
          id: "rule_remote",
          rank: 0,
          enabled: false,
          name: "",
          match_roles: [],
          match_kinds: ["evolution"],
          condition_prompt: "",
          target_actor_kind: "codex",
          target_model: "gpt-5.3-codex",
        },
      ],
      models_by_kind: {
        ...serverSnapshot.models_by_kind,
        pi: [{ model_id: "deepseek-r1", source: "cli_probe", available: true }],
      },
    };
    pendingFn = null;
    store.handleLlmRoutingActivity(
      { event: "llm_routing.updated" },
      { schedule: (fn) => { pendingFn = fn; return Symbol("t"); }, cancel: () => {} },
    );
    await pendingFn();
    assert.equal(store.llmRouting.draftRules[0].conditionPrompt, "Unsaved user edit", "dirty draft is preserved");
    assert.equal(store.llmRouting.savedRules[0].id, "rule_remote", "saved snapshot updated behind dirty draft");
    assert.equal(store.llmRouting.modelsByKind.pi.length, 1, "model catalog refreshed behind dirty draft");

    // Discard restores the latest saved snapshot
    store.discardRoutingDraft();
    assert.equal(store.isRoutingDirty(), false);
    assert.equal(store.llmRouting.draftRules[0].id, "rule_remote");

    // Off-view SSE marks stale without fetching
    ui.mirrorView("board");
    pendingFn = null;
    store.handleLlmRoutingActivity(
      { event: "llm_routing.updated" },
      { schedule: (fn) => { pendingFn = fn; return Symbol("t"); }, cancel: () => {} },
    );
    assert.equal(pendingFn, null);
    assert.equal(store.llmRouting.stale, true);
  });

  it("manages empty-state one-click bootstrap idle/pending/cancel/failed/completed states (TP-0751)", async () => {
    assert.equal(deriveBootstrapUiState(null), "idle");
    assert.equal(deriveBootstrapUiState({ status: "canceled" }), "idle");
    assert.equal(deriveBootstrapUiState({ status: "pending" }), "pending");
    assert.equal(deriveBootstrapUiState(null, true), "pending");
    assert.equal(deriveBootstrapUiState({ status: "failed" }), "failed");
    assert.equal(normalizeWireBootstrap(null), null);
    assert.equal(
      normalizeWireBootstrap({ id: "b1", status: "failed", lang: "zh", last_error: "timed out" }).lastError,
      "timed out",
    );

    const store = await import("../../web/src/stores/llm-routing.js");
    const ui = await import("../../web/src/stores/ui.js");
    store.resetLlmRoutingStore();
    ui.mirrorView("agents");

    let serverSnapshot = {
      rules: [],
      models_by_kind: { claude: [], codex: [], pi: [], antigravity: [] },
      limits: { max_rules: 64, max_condition_chars: 1000 },
      bootstrap: null,
    };

    globalThis.fetch = async (url, init = {}) => {
      const method = (init.method ?? "GET").toUpperCase();
      if (method === "GET" && String(url).startsWith("/api/v1/llm-routing")) {
        return new Response(JSON.stringify({ ok: true, data: serverSnapshot }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      if (method === "POST" && url === "/api/v1/llm-routing/bootstrap") {
        const body = JSON.parse(init.body ?? "{}");
        if (serverSnapshot.rules.length > 0) {
          return new Response(
            JSON.stringify({
              ok: false,
              error: { code: "ROUTING_RULES_NOT_EMPTY", message: "rules exist", http: 409, details: {} },
            }),
            { status: 409, headers: { "content-type": "application/json" } },
          );
        }
        serverSnapshot = {
          ...serverSnapshot,
          bootstrap: {
            id: "boot-1",
            status: "pending",
            lang: body.lang ?? "en",
            created_at: "2026-12-11T00:00:00Z",
            generated_rules: [],
            last_error: null,
          },
        };
        return new Response(JSON.stringify({ ok: true, data: { created: true, bootstrap: serverSnapshot.bootstrap } }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      if (method === "POST" && url === "/api/v1/llm-routing/bootstrap/boot-1/cancel") {
        serverSnapshot = {
          ...serverSnapshot,
          bootstrap: { ...serverSnapshot.bootstrap, status: "canceled" },
        };
        return new Response(JSON.stringify({ ok: true, data: { bootstrap: serverSnapshot.bootstrap } }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      throw new Error(`unexpected fetch ${method} ${url}`);
    };

    await store.loadLlmRouting();
    assert.equal(store.llmRouting.bootstrap, null);

    // Trigger -> pending
    const started = await store.triggerLlmRoutingBootstrap("zh");
    assert.equal(started.ok, true);
    assert.equal(store.llmRouting.bootstrap.status, "pending");
    assert.equal(store.llmRouting.bootstrap.lang, "zh");

    // Cancel -> canceled
    const canceled = await store.cancelLlmRoutingBootstrap();
    assert.equal(canceled.ok, true);
    assert.equal(store.llmRouting.bootstrap.status, "canceled");

    // Re-trigger -> pending, then SSE completion populates rules & emits bootstrapEvent
    await store.triggerLlmRoutingBootstrap("en");
    serverSnapshot = {
      ...serverSnapshot,
      rules: [
        {
          id: "boot_01",
          rank: 0,
          enabled: true,
          name: "Review",
          match_roles: [],
          match_kinds: ["review"],
          condition_prompt: "",
          target_actor_kind: "codex",
          target_model: "gpt-5.3-codex",
        },
      ],
      bootstrap: { ...serverSnapshot.bootstrap, status: "completed", generated_rules: [{}] },
    };
    let pendingFn = null;
    store.handleLlmRoutingActivity(
      { event: "llm_routing.updated" },
      { schedule: (fn) => { pendingFn = fn; return Symbol("t"); }, cancel: () => {} },
    );
    await pendingFn();
    assert.equal(store.llmRouting.draftRules.length, 1);
    assert.equal(store.llmRouting.bootstrapEvent.kind, "completed");
    assert.equal(store.llmRouting.bootstrapEvent.count, 1);

    // Triggering when rules are non-empty maps ROUTING_RULES_NOT_EMPTY
    const refused = await store.triggerLlmRoutingBootstrap("en");
    assert.equal(refused.ok, false);
    assert.equal(store.llmRouting.errorKey, "routing.bootstrap.rulesNotEmpty");
  });

  it("maps error codes via errorTextKey(err) and preserves cancel failure errorKey after silent reload (TP-0751 R2)", async () => {
    const store = await import("../../web/src/stores/llm-routing.js");
    const ui = await import("../../web/src/stores/ui.js");
    store.resetLlmRoutingStore();
    ui.mirrorView("agents");

    let mode = "ok";
    const serverSnapshot = {
      rules: [],
      models_by_kind: { claude: [], codex: [], pi: [], antigravity: [] },
      limits: { max_rules: 64, max_condition_chars: 1000 },
      bootstrap: {
        id: "boot-err-1",
        status: "pending",
        lang: "en",
        created_at: "2026-12-11T00:00:00Z",
        generated_rules: [],
        last_error: null,
      },
    };

    const jsonErr = (status, code) =>
      new Response(JSON.stringify({ ok: false, error: { code, message: code, http: status, details: {} } }), {
        status,
        headers: { "content-type": "application/json" },
      });

    globalThis.fetch = async (url, init = {}) => {
      const method = (init.method ?? "GET").toUpperCase();
      if (method === "GET" && String(url).startsWith("/api/v1/llm-routing")) {
        if (mode === "load-busy") return jsonErr(503, "DB_BUSY");
        return new Response(JSON.stringify({ ok: true, data: serverSnapshot }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      if (method === "PUT" && url === "/api/v1/llm-routing") {
        return jsonErr(503, "DB_BUSY");
      }
      if (method === "POST" && url === "/api/v1/llm-routing/bootstrap") {
        return jsonErr(503, "DB_BUSY");
      }
      if (method === "POST" && url === "/api/v1/llm-routing/bootstrap/boot-err-1/cancel") {
        if (mode === "cancel-missing") return jsonErr(404, "ROUTING_BOOTSTRAP_NOT_FOUND");
        return jsonErr(503, "DB_BUSY");
      }
      throw new Error(`unexpected fetch ${method} ${url}`);
    };

    // 1. loadLlmRouting non-silent failure resolves DB_BUSY -> error.busy
    mode = "load-busy";
    await store.loadLlmRouting();
    assert.equal(store.llmRouting.errorKey, "error.busy");

    // Load clean snapshot with pending bootstrap
    mode = "ok";
    await store.loadLlmRouting();
    assert.equal(store.llmRouting.errorKey, null);

    // 2. triggerLlmRoutingBootstrap non-409 failure resolves DB_BUSY -> error.busy
    const trigFail = await store.triggerLlmRoutingBootstrap("en");
    assert.equal(trigFail.ok, false);
    assert.equal(store.llmRouting.errorKey, "error.busy");

    // 3. cancelLlmRoutingBootstrap failure preserves errorKey after silent reload (not wiped to null)
    const cancelBusy = await store.cancelLlmRoutingBootstrap();
    assert.equal(cancelBusy.ok, false);
    assert.equal(store.llmRouting.errorKey, "error.busy");

    // 4. cancelLlmRoutingBootstrap 404 maps ROUTING_BOOTSTRAP_NOT_FOUND cleanly
    mode = "cancel-missing";
    const cancelMissing = await store.cancelLlmRoutingBootstrap();
    assert.equal(cancelMissing.ok, false);
    assert.equal(store.llmRouting.errorKey, "error.routingBootstrapNotFound");

    // 5. saveLlmRouting 503 failure resolves DB_BUSY -> error.busy
    store.addRoutingRule();
    store.setRoutingRulePrompt(0, "Complex debugging");
    store.setRoutingRuleTargetModel(0, "claude-opus-4-6");
    const saveFail = await store.saveLlmRouting();
    assert.equal(saveFail.ok, false);
    assert.equal(store.llmRouting.errorKey, "error.busy");
  });
});
