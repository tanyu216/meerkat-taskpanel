/**
 * Pure domain tests for LLM routing rules, anti-injection model validation,
 * and the 0 ms Gate 1 / Gate 3 pre-filter (`src/core/domain/llm-routing.mjs`).
 */

import assert from "node:assert/strict";
import test, { describe, it } from "node:test";

import {
  LLM_MODEL_ACTOR_KINDS,
  LLM_MODEL_SOURCE,
  LLM_MODEL_SOURCES,
  LLM_ROUTING_LIMITS,
  LLM_ROUTING_MAX_CONDITION_CHARS,
  LLM_ROUTING_MAX_MODEL_ID_CHARS,
  LLM_ROUTING_MAX_NAME_CHARS,
  LLM_ROUTING_MAX_RULES,
  LLM_ROUTING_TARGET_AUTO,
  LLM_ROUTING_TARGET_KINDS,
  assertValidModelActorKind,
  assertValidModelId,
  catalogAvailabilitySignature,
  computeFeasibleCarriers,
  findUnavailableRoutingRules,
  groupModelsByKind,
  isValidModelId,
  normalizeBootstrapFailureReason,
  normalizeBootstrapLang,
  normalizeBootstrapStatus,
  normalizeKindModel,
  normalizeKindModelsSync,
  normalizeRoutingRule,
  normalizeRoutingRules,
  normalizeSessionRouting,
  prefilterRoutingRules,
  resolveRuleTargetKind,
} from "../../../src/core/domain/llm-routing.mjs";
import { DomainError, ERROR_CODE } from "../../../src/foundation/errors.mjs";

function expectValidation(fn, match) {
  assert.throws(fn, (err) => {
    assert.ok(err instanceof DomainError);
    assert.equal(err.code, ERROR_CODE.VALIDATION_FAILED);
    if (match) assert.match(err.message, match);
    return true;
  });
}

describe("domain/llm-routing — model identifier validation", () => {
  it("accepts canonical vendor, alias, and gateway model ids", () => {
    for (const id of [
      "claude-opus-4-6",
      "claude-sonnet-4-6",
      "opus",
      "sonnet",
      "gpt-5.3-codex",
      "o3",
      "openai/gpt-4.1:latest",
      "gemini-2.5-pro@preview",
      "a",
      "A".repeat(LLM_ROUTING_MAX_MODEL_ID_CHARS),
    ]) {
      assert.equal(isValidModelId(id), true, id);
      assert.equal(assertValidModelId(id), id);
    }
    assert.equal(assertValidModelId("  claude-opus-4-6  "), "claude-opus-4-6");
  });

  it("rejects leading hyphen (CLI flag injection), empty, overlong, and malformed ids", () => {
    for (const bad of [
      "",
      "   ",
      "-p",
      "--model=evil",
      "--dangerously-skip-permissions",
      "  -flag",
      "claude opus",
      "model;rm -rf /",
      "model\nnewline",
      ".hidden",
      "/slash",
      "a".repeat(LLM_ROUTING_MAX_MODEL_ID_CHARS + 1),
      null,
      123,
    ]) {
      assert.equal(isValidModelId(bad), false, JSON.stringify(bad));
      expectValidation(() => assertValidModelId(bad));
    }
  });

  it("validates actor_kind against loop platforms", () => {
    for (const kind of LLM_MODEL_ACTOR_KINDS) {
      assert.equal(assertValidModelActorKind(kind), kind);
    }
    expectValidation(() => assertValidModelActorKind("human"));
    expectValidation(() => assertValidModelActorKind("auto"));
    expectValidation(() => assertValidModelActorKind("openclaw"));
    expectValidation(() => assertValidModelActorKind(""));
  });
});

describe("domain/llm-routing — model catalog and rule normalizers", () => {
  it("normalizes single-platform and multi-platform model sync batches", () => {
    const scoped = normalizeKindModelsSync({
      actor_kind: "codex",
      models: [
        { model_id: "o3", display_name: "OpenAI o3", is_default: true, source: LLM_MODEL_SOURCE.CLI_PROBE },
        { model_id: "gpt-5.3-codex", source: LLM_MODEL_SOURCE.CONFIG, available: false },
      ],
    });
    assert.deepEqual(scoped.actorKinds, ["codex"]);
    assert.equal(scoped.entries.length, 2);
    assert.deepEqual(scoped.entries[0], {
      actorKind: "codex",
      modelId: "o3",
      displayName: "OpenAI o3",
      isDefault: true,
      source: "cli_probe",
      available: true,
    });
    assert.deepEqual(scoped.entries[1], {
      actorKind: "codex",
      modelId: "gpt-5.3-codex",
      displayName: "gpt-5.3-codex",
      isDefault: false,
      source: "config",
      available: false,
    });

    const multi = normalizeKindModelsSync({
      models: [
        { actor_kind: "pi", model_id: "claude-sonnet-4-6", source: "cli_probe" },
        { actor_kind: "claude", model_id: "opus", source: "builtin", is_default: 1, available: 1 },
      ],
    });
    assert.deepEqual(multi.actorKinds, ["claude", "pi"]);

    // Scoped empty array is valid (clears that platform's snapshot)
    const emptyScoped = normalizeKindModelsSync({ actor_kind: "antigravity", models: [] });
    assert.deepEqual(emptyScoped, { actorKinds: ["antigravity"], entries: [] });
  });

  it("rejects duplicate, mismatched, or malformed model sync entries", () => {
    expectValidation(() => normalizeKindModelsSync(null));
    expectValidation(() => normalizeKindModelsSync({ models: "nope" }));
    expectValidation(() => normalizeKindModelsSync({ models: [] }));
    expectValidation(() =>
      normalizeKindModelsSync({
        actor_kind: "codex",
        models: [{ actor_kind: "claude", model_id: "opus", source: "builtin" }],
      }),
    );
    expectValidation(() =>
      normalizeKindModelsSync({
        actor_kind: "codex",
        models: [
          { model_id: "o3", source: "cli_probe" },
          { model_id: "o3", source: "config" },
        ],
      }),
    );
    expectValidation(() => normalizeKindModel({ actor_kind: "codex", model_id: "-bad", source: "cli_probe" }));
    expectValidation(() => normalizeKindModel({ actor_kind: "codex", model_id: "o3", source: "network" }));
    expectValidation(() => normalizeKindModel({ actor_kind: "codex", model_id: "o3", source: "cli_probe", available: "yes" }));
  });

  it("normalizes ordered rules with rank 0..N-1, deduped tags, and enforces non-empty conditions and 64 cap", () => {
    let seq = 0;
    const rules = normalizeRoutingRules(
      [
        {
          name: "Review cross-check",
          match_kinds: ["review", "review"],
          target_actor_kind: "codex",
          target_model: "o3",
        },
        {
          id: "r-complex",
          enabled: false,
          match_roles: ["Linus", "linus", "Turing"],
          match_labels: [" Security ", "security", "bug"],
          condition_prompt: "  SQLite trigger or concurrency lock  ",
          target_model: "claude-opus-4-6",
        },
        {
          id: "r-label-only",
          match_labels: ["docs"],
          target_actor_kind: "claude",
          target_model: "claude-sonnet-4-6",
        },
      ],
      { idFactory: () => `gen-${++seq}` },
    );

    assert.deepEqual(rules, [
      {
        id: "gen-1",
        rank: 0,
        enabled: true,
        name: "Review cross-check",
        matchRoles: [],
        matchKinds: ["review"],
        matchLabels: [],
        conditionPrompt: "",
        targetActorKind: "codex",
        targetModel: "o3",
      },
      {
        id: "r-complex",
        rank: 1,
        enabled: false,
        name: "",
        matchRoles: ["Linus", "Turing"],
        matchKinds: [],
        matchLabels: ["Security", "bug"],
        conditionPrompt: "SQLite trigger or concurrency lock",
        targetActorKind: LLM_ROUTING_TARGET_AUTO,
        targetModel: "claude-opus-4-6",
      },
      {
        id: "r-label-only",
        rank: 2,
        enabled: true,
        name: "",
        matchRoles: [],
        matchKinds: [],
        matchLabels: ["docs"],
        conditionPrompt: "",
        targetActorKind: "claude",
        targetModel: "claude-sonnet-4-6",
      },
    ]);

    // Empty condition rejected (all 4 empty)
    expectValidation(
      () =>
        normalizeRoutingRule(
          { target_model: "opus", condition_prompt: "   ", match_roles: [], match_kinds: [], match_labels: [] },
          0,
        ),
      /match_labels/,
    );
    // Invalid match_labels rejected
    expectValidation(() => normalizeRoutingRule({ match_labels: "bug", target_model: "opus" }, 0));
    expectValidation(() => normalizeRoutingRule({ match_labels: ["  "], target_model: "opus" }, 0));
    // > 64 rules rejected
    const sixtyFive = Array.from({ length: LLM_ROUTING_MAX_RULES + 1 }, (_, i) => ({
      id: `r-${i}`,
      match_kinds: ["task"],
      target_model: "opus",
    }));
    expectValidation(() => normalizeRoutingRules(sixtyFive), /64/);
    // Duplicate id rejected
    expectValidation(
      () =>
        normalizeRoutingRules([
          { id: "dup", match_kinds: ["task"], target_model: "opus" },
          { id: "dup", match_kinds: ["review"], target_model: "sonnet" },
        ]),
      /duplicate/,
    );
    // Overlong name & condition_prompt rejected
    expectValidation(() =>
      normalizeRoutingRule({ name: "x".repeat(LLM_ROUTING_MAX_NAME_CHARS + 1), match_kinds: ["task"], target_model: "opus" }, 0),
    );
    expectValidation(() =>
      normalizeRoutingRule({ condition_prompt: "x".repeat(LLM_ROUTING_MAX_CONDITION_CHARS + 1), target_model: "opus" }, 0),
    );
    // Unknown kind / target_actor_kind / leading-hyphen target_model rejected
    expectValidation(() => normalizeRoutingRule({ match_kinds: ["bug"], target_model: "opus" }, 0));
    expectValidation(() => normalizeRoutingRule({ match_kinds: ["task"], target_actor_kind: "openclaw", target_model: "opus" }, 0));
    expectValidation(() => normalizeRoutingRule({ match_kinds: ["task"], target_model: "--exec=bad" }, 0));
  });

  it("normalizes optional session routing provenance and groups models by loop kind", () => {
    assert.deepEqual(normalizeSessionRouting({}), {});
    assert.deepEqual(
      normalizeSessionRouting({
        requestedModel: " claude-opus-4-6 ",
        routingRuleId: " rule_1 ",
        routingReason: " complex migration ",
      }),
      {
        requestedModel: "claude-opus-4-6",
        routingRuleId: "rule_1",
        routingReason: "complex migration",
      },
    );
    assert.deepEqual(
      normalizeSessionRouting({ requestedModel: null, routingRuleId: null, routingReason: "   " }),
      { requestedModel: null, routingRuleId: null, routingReason: null },
    );
    expectValidation(() => normalizeSessionRouting({ requestedModel: "--bad" }));
    expectValidation(() => normalizeSessionRouting({ routingRuleId: "" }));

    const grouped = groupModelsByKind([
      { actorKind: "codex", modelId: "o3" },
      { actorKind: "claude", modelId: "opus" },
    ]);
    assert.deepEqual(Object.keys(grouped), [...LLM_MODEL_ACTOR_KINDS]);
    assert.equal(grouped.codex.length, 1);
    assert.equal(grouped.claude.length, 1);
    assert.equal(grouped.pi.length, 0);
    assert.equal(grouped.antigravity.length, 0);
    assert.deepEqual(LLM_ROUTING_LIMITS, { max_rules: 64, max_condition_chars: 1000 });
    assert.deepEqual([...LLM_MODEL_SOURCES], ["cli_probe", "config", "builtin", "observed"]);
    assert.deepEqual([...LLM_ROUTING_TARGET_KINDS], ["auto", "claude", "codex", "pi", "antigravity"]);
  });
});

describe("domain/llm-routing — Gate 1 & Gate 3 pure 0 ms pre-filter", () => {
  const CATALOG = {
    claude: [{ modelId: "claude-opus-4-6", available: true }, { modelId: "claude-sonnet-4-6", available: true }],
    codex: [{ modelId: "gpt-5.3-codex", available: true }, { modelId: "o3", available: true }],
    pi: [{ modelId: "pi-fast", available: true }],
    antigravity: [{ modelId: "gemini-2.5-pro", available: true }],
  };

  it("computes feasible carriers = availableKinds ∩ installedOn (∩ pinned assigneeKind) preserving order", () => {
    assert.deepEqual(
      computeFeasibleCarriers({
        availableKinds: ["codex", "claude", "pi"],
        installedOn: ["claude", "codex"],
      }),
      ["codex", "claude"],
    );
    assert.deepEqual(
      computeFeasibleCarriers({
        availableKinds: ["claude", "codex"],
        installedOn: ["claude", "codex"],
        assigneeKind: "codex",
      }),
      ["codex"],
    );
    // Pinned platform not installed -> empty carriers
    assert.deepEqual(
      computeFeasibleCarriers({
        availableKinds: ["claude", "codex"],
        installedOn: ["claude"],
        assigneeKind: "codex",
      }),
      [],
    );
    // Non-platform assigneeKind (e.g. null or human) does not restrict carriers
    assert.deepEqual(
      computeFeasibleCarriers({
        availableKinds: ["claude", "codex"],
        installedOn: ["claude"],
        assigneeKind: "human",
      }),
      ["claude"],
    );
  });

  it("short-circuits at Gate 1 when zero rules or all rules are disabled, and when no carrier is feasible", () => {
    const empty = prefilterRoutingRules({
      card: { role: "Linus", kind: "task" },
      installedOn: ["claude", "codex"],
      availableKinds: ["claude", "codex"],
      rules: [],
    });
    assert.equal(empty.outcome, "default");
    assert.equal(empty.reason, "no_enabled_rules");
    assert.deepEqual(empty.resolvedTarget, { actorKind: "claude", model: null });
    assert.deepEqual(empty.candidates, []);

    const disabledOnly = prefilterRoutingRules({
      card: { role: "Linus", kind: "task" },
      installedOn: ["claude"],
      availableKinds: ["claude"],
      rules: [{ id: "r1", rank: 0, enabled: false, matchRoles: ["Linus"], conditionPrompt: "", targetActorKind: "claude", targetModel: "opus" }],
    });
    assert.equal(disabledOnly.outcome, "default");
    assert.equal(disabledOnly.reason, "no_enabled_rules");

    const noCarrier = prefilterRoutingRules({
      card: { role: "Linus", kind: "task", assigneeKind: "codex" },
      installedOn: ["claude"],
      availableKinds: ["claude", "codex"],
      rules: [{ id: "r1", rank: 0, enabled: true, matchRoles: ["Linus"], conditionPrompt: "", targetActorKind: "claude", targetModel: "opus" }],
    });
    assert.equal(noCarrier.outcome, "default");
    assert.equal(noCarrier.reason, "no_feasible_carrier");
    assert.deepEqual(noCarrier.carriers, []);
    assert.equal(noCarrier.resolvedTarget, null);
  });

  it("filters by Role (case-insensitive), Kind, and feasible target platform, short-circuiting on 0 survivors", () => {
    const rules = [
      { id: "r-jobs", rank: 0, enabled: true, matchRoles: ["Jobs"], matchKinds: [], conditionPrompt: "UI", targetActorKind: "claude", targetModel: "opus" },
      { id: "r-review", rank: 1, enabled: true, matchRoles: [], matchKinds: ["review"], conditionPrompt: "", targetActorKind: "codex", targetModel: "o3" },
      { id: "r-offline", rank: 2, enabled: true, matchRoles: ["Linus"], matchKinds: ["task"], conditionPrompt: "", targetActorKind: "pi", targetModel: "pi-fast" },
    ];

    const res = prefilterRoutingRules({
      card: { role: "linus", kind: "task" },
      installedOn: ["claude", "codex"],
      availableKinds: ["claude", "codex"],
      rules,
      modelsByKind: CATALOG,
    });
    assert.equal(res.outcome, "default");
    assert.equal(res.reason, "no_matching_rules");
    assert.deepEqual(res.candidates, []);
    assert.deepEqual(res.resolvedTarget, { actorKind: "claude", model: null });
  });

  it("0 ms direct hit when highest-ranked surviving rule has no condition_prompt (pure Role/Kind rule)", () => {
    const rules = [
      { id: "r-review", rank: 0, enabled: true, matchRoles: [], matchKinds: ["review"], conditionPrompt: "", targetActorKind: "codex", targetModel: "o3" },
      { id: "r-semantic", rank: 1, enabled: true, matchRoles: ["Reviewer"], matchKinds: ["review"], conditionPrompt: "security audit", targetActorKind: "claude", targetModel: "claude-opus-4-6" },
    ];

    const res = prefilterRoutingRules({
      card: { role: "Reviewer", kind: "review" },
      installedOn: ["claude", "codex"],
      availableKinds: ["claude", "codex"],
      rules,
      modelsByKind: CATALOG,
    });
    assert.equal(res.outcome, "direct_match");
    assert.equal(res.reason, "pure_tag_direct_match");
    assert.equal(res.matchedRule.id, "r-review");
    assert.deepEqual(res.resolvedTarget, { actorKind: "codex", model: "o3" });
    assert.deepEqual(res.candidates, []);
    assert.equal(res.truncatedCount, 1);
  });

  it("filters by match_labels (OR within labels, case-insensitive + trim, cross-field AND, empty card labels miss) and supports 0 ms pure-label direct hit", () => {
    const rules = [
      {
        id: "r-sec-combo",
        rank: 0,
        enabled: true,
        matchRoles: ["Developer"],
        matchKinds: ["task"],
        matchLabels: ["Security", "auth"],
        conditionPrompt: "",
        targetActorKind: "claude",
        targetModel: "claude-opus-4-6",
      },
      {
        id: "r-docs-only",
        rank: 1,
        enabled: true,
        matchRoles: [],
        matchKinds: [],
        matchLabels: ["docs", "copy"],
        conditionPrompt: "",
        targetActorKind: "codex",
        targetModel: "gpt-5.3-codex",
      },
    ];

    // Cross-field AND + OR within labels + case-insensitive & trim match
    const comboHit = prefilterRoutingRules({
      card: { role: "developer", kind: "task", labels: ["  AUTH  ", "frontend"] },
      installedOn: ["claude", "codex"],
      availableKinds: ["claude", "codex"],
      rules,
      modelsByKind: CATALOG,
    });
    assert.equal(comboHit.outcome, "direct_match");
    assert.equal(comboHit.reason, "pure_tag_direct_match");
    assert.equal(comboHit.matchedRule.id, "r-sec-combo");
    assert.deepEqual(comboHit.resolvedTarget, { actorKind: "claude", model: "claude-opus-4-6" });

    // Wrong role fails cross-field AND for r-sec-combo, no docs label -> misses all rules
    const wrongRole = prefilterRoutingRules({
      card: { role: "Tester", kind: "task", labels: ["security"] },
      installedOn: ["claude", "codex"],
      availableKinds: ["claude", "codex"],
      rules,
      modelsByKind: CATALOG,
    });
    assert.equal(wrongRole.outcome, "default");
    assert.equal(wrongRole.reason, "no_matching_rules");

    // Pure-label rule hits in 0 ms regardless of role/kind (supports object-shaped labels too)
    const pureLabelHit = prefilterRoutingRules({
      card: { role: "Writer", kind: "evolution", labels: [{ display_name: "Docs" }] },
      installedOn: ["claude", "codex"],
      availableKinds: ["claude", "codex"],
      rules,
      modelsByKind: CATALOG,
    });
    assert.equal(pureLabelHit.outcome, "direct_match");
    assert.equal(pureLabelHit.reason, "pure_tag_direct_match");
    assert.equal(pureLabelHit.matchedRule.id, "r-docs-only");
    assert.deepEqual(pureLabelHit.resolvedTarget, { actorKind: "codex", model: "gpt-5.3-codex" });

    // Card with empty/missing labels never matches non-empty matchLabels
    const noLabels = prefilterRoutingRules({
      card: { role: "Developer", kind: "task", labels: [] },
      installedOn: ["claude", "codex"],
      availableKinds: ["claude", "codex"],
      rules,
      modelsByKind: CATALOG,
    });
    assert.equal(noLabels.outcome, "default");
    assert.equal(noLabels.reason, "no_matching_rules");
  });

  it("truncates unreachable rules below the first pure-tag ceiling rule (Ceiling Truncation)", () => {
    const rules = [
      { id: "R1", rank: 0, enabled: true, matchRoles: ["Linus"], matchKinds: ["task"], conditionPrompt: "SQLite trigger or lock", targetActorKind: "claude", targetModel: "claude-opus-4-6" },
      { id: "R2", rank: 1, enabled: true, matchRoles: ["Linus"], matchKinds: [], conditionPrompt: "CSS or copy polish", targetActorKind: "claude", targetModel: "claude-sonnet-4-6" },
      { id: "R3", rank: 2, enabled: true, matchRoles: ["Linus"], matchKinds: [], conditionPrompt: "", targetActorKind: "auto", targetModel: "gpt-5.3-codex" },
      { id: "R4", rank: 3, enabled: true, matchRoles: ["Linus"], matchKinds: [], conditionPrompt: "never reachable", targetActorKind: "claude", targetModel: "claude-opus-4-6" },
      { id: "R5", rank: 4, enabled: true, matchRoles: [], matchKinds: ["task"], conditionPrompt: "", targetActorKind: "claude", targetModel: "claude-sonnet-4-6" },
    ];

    const res = prefilterRoutingRules({
      card: { role: "Linus", kind: "task" },
      installedOn: ["claude", "codex"],
      availableKinds: ["claude", "codex"],
      rules,
      modelsByKind: CATALOG,
    });
    assert.equal(res.outcome, "semantic_candidates");
    assert.equal(res.reason, "semantic_with_ceiling_fallback");
    assert.deepEqual(res.candidates.map((r) => r.id), ["R1", "R2"]);
    assert.equal(res.fallbackRule.id, "R3");
    assert.deepEqual(res.fallbackTarget, { actorKind: "codex", model: "gpt-5.3-codex" });
    assert.equal(res.truncatedCount, 2);
  });

  it("resolves target_actor_kind=auto via catalog match, custom gateway fallback, and drops exclusive foreign-platform models", () => {
    // 1. Auto selects secondary carrier that reports the model
    assert.equal(
      resolveRuleTargetKind({ targetActorKind: "auto", targetModel: "gpt-5.3-codex" }, ["claude", "codex"], CATALOG),
      "codex",
    );
    // 2. Custom gateway model not in any platform catalog -> carriers[0]
    assert.equal(
      resolveRuleTargetKind({ targetActorKind: "auto", targetModel: "my-gateway/custom-v2" }, ["claude", "codex"], CATALOG),
      "claude",
    );
    // 3. Model exclusively known on codex when only claude is a carrier -> infeasible (null)
    assert.equal(
      resolveRuleTargetKind({ targetActorKind: "auto", targetModel: "gpt-5.3-codex" }, ["claude"], CATALOG),
      null,
    );
    // 4. Without catalog -> carriers[0]
    assert.equal(
      resolveRuleTargetKind({ targetActorKind: "auto", targetModel: "gpt-5.3-codex" }, ["claude", "codex"], null),
      "claude",
    );
  });

  it("rejects explicitly unavailable models, all-offline catalogs, and models missing from authoritative cli_probe catalogs (TP-0837)", () => {
    const offlineCatalog = {
      claude: [{ modelId: "claude-sonnet-4-6", available: true, source: "config" }],
      codex: [
        { modelId: "o3", available: false, source: "cli_probe" },
        { modelId: "gpt-5.3-codex", available: true, source: "cli_probe" },
      ],
      antigravity: [{ modelId: "gemini-3-pro", available: false, source: "cli_probe" }],
    };

    assert.equal(
      resolveRuleTargetKind({ targetActorKind: "codex", targetModel: "o3" }, ["claude", "codex"], offlineCatalog),
      null,
    );
    assert.equal(
      resolveRuleTargetKind({ targetActorKind: "codex", targetModel: "removed-model" }, ["claude", "codex"], offlineCatalog),
      null,
    );
    assert.equal(
      resolveRuleTargetKind({ targetActorKind: "antigravity", targetModel: "gemini-3-pro" }, ["antigravity"], offlineCatalog),
      null,
    );
    assert.equal(
      resolveRuleTargetKind({ targetActorKind: "auto", targetModel: "o3" }, ["claude", "codex"], offlineCatalog),
      null,
    );
    assert.equal(
      resolveRuleTargetKind({ targetActorKind: "auto", targetModel: "custom/gw-v1" }, ["claude", "codex"], offlineCatalog),
      "claude",
    );
    assert.equal(
      resolveRuleTargetKind({ targetActorKind: "codex", targetModel: "gpt-5.3-codex" }, ["claude", "codex"], offlineCatalog),
      "codex",
    );

    const warnings = findUnavailableRoutingRules({
      rules: [
        { id: "r-disabled", enabled: false, target_actor_kind: "pi", target_model: "gone" },
        { id: "r-ok", enabled: true, target_actor_kind: "codex", target_model: "gpt-5.3-codex" },
        { id: "r-offline-plat", enabled: true, name: "Pi fast", target_actor_kind: "pi", target_model: "pi-fast" },
        { id: "r-unavail", enabled: true, name: "Codex o3", target_actor_kind: "codex", target_model: "o3" },
        { id: "r-missing", enabled: true, name: "Removed", target_actor_kind: "claude", target_model: "old-claude" },
      ],
      modelsByKind: offlineCatalog,
      availableKinds: ["claude", "codex"],
    });
    assert.deepEqual(
      warnings.map((w) => [w.ruleId, w.reason]),
      [
        ["r-offline-plat", "platform_unavailable"],
        ["r-unavail", "model_unavailable"],
        ["r-missing", "model_not_in_catalog"],
      ],
    );

    const sigBefore = catalogAvailabilitySignature(
      { codex: [{ model_id: "o3", available: true, source: "cli_probe" }] },
      ["codex"],
    );
    const sigAfter = catalogAvailabilitySignature(
      { codex: [{ model_id: "o3", available: false, source: "cli_probe" }] },
      ["codex"],
    );
    assert.notDeepEqual(sigBefore, sigAfter);
  });

  it("detects unavailable target_actor_kind=auto rules across offline, marked-unavailable, and missing catalog states (TP-0837)", () => {
    // 1. No online platforms -> platform_unavailable
    const noOnline = findUnavailableRoutingRules({
      rules: [{ id: "auto-no-online", enabled: true, name: "Any", target_actor_kind: "auto", target_model: "claude-sonnet-4-6" }],
      modelsByKind: { claude: [{ modelId: "claude-sonnet-4-6", available: true }] },
      availableKinds: [],
    });
    assert.deepEqual(noOnline.map((w) => [w.ruleId, w.reason]), [["auto-no-online", "platform_unavailable"]]);

    // 2. Mixed online/offline catalog covering: available on online, marked unavailable,
    //    only on offline platform, and absent from all populated online catalogs.
    const mixedCatalog = {
      claude: [{ modelId: "claude-sonnet-4-6", available: true, source: "config" }],
      codex: [
        { modelId: "o3", available: false, source: "cli_probe" },
        { modelId: "gpt-5.3-codex", available: true, source: "cli_probe" },
      ],
      pi: [{ modelId: "pi-exclusive", available: true, source: "config" }],
    };
    const mixedWarnings = findUnavailableRoutingRules({
      rules: [
        { id: "auto-ok", enabled: true, target_actor_kind: "auto", target_model: "gpt-5.3-codex" },
        { id: "auto-unavail", enabled: true, target_actor_kind: "auto", target_model: "o3" },
        { id: "auto-offline-only", enabled: true, target_actor_kind: "auto", target_model: "pi-exclusive" },
        { id: "auto-missing", enabled: true, target_actor_kind: "auto", target_model: "unknown-model" },
      ],
      modelsByKind: mixedCatalog,
      availableKinds: ["claude", "codex"],
    });
    assert.deepEqual(
      mixedWarnings.map((w) => [w.ruleId, w.reason]),
      [
        ["auto-unavail", "model_unavailable"],
        ["auto-offline-only", "model_unavailable"],
        ["auto-missing", "model_not_in_catalog"],
      ],
    );

    // 3. All online platforms report every model unavailable -> model_unavailable
    const allDownWarnings = findUnavailableRoutingRules({
      rules: [{ id: "auto-all-down", enabled: true, target_actor_kind: "auto", target_model: "custom-model" }],
      modelsByKind: {
        codex: [{ modelId: "o3", available: false }],
      },
      availableKinds: ["codex"],
    });
    assert.deepEqual(allDownWarnings.map((w) => [w.ruleId, w.reason]), [["auto-all-down", "model_unavailable"]]);

    // 4. At least one online platform has an empty/unpopulated catalog -> do not false-positive missing
    const partialCatalogWarnings = findUnavailableRoutingRules({
      rules: [{ id: "auto-unpopulated", enabled: true, target_actor_kind: "auto", target_model: "gateway-custom" }],
      modelsByKind: {
        claude: [{ modelId: "claude-sonnet-4-6", available: true }],
        codex: [],
      },
      availableKinds: ["claude", "codex"],
    });
    assert.deepEqual(partialCatalogWarnings, []);
  });
});

describe("domain/llm-routing — bootstrap validators (0018 / TP-0751)", () => {
  it("normalizes lang, status, and failure reason with strict validation", () => {
    assert.equal(normalizeBootstrapLang(undefined), "en");
    assert.equal(normalizeBootstrapLang(""), "en");
    assert.equal(normalizeBootstrapLang("ZH"), "zh");
    assert.equal(normalizeBootstrapLang("en"), "en");
    assert.throws(
      () => normalizeBootstrapLang("fr"),
      (err) => err.code === ERROR_CODE.VALIDATION_FAILED && err.details.field === "lang",
    );

    assert.equal(normalizeBootstrapStatus(undefined), null);
    assert.equal(normalizeBootstrapStatus("pending"), "pending");
    assert.equal(normalizeBootstrapStatus("canceled"), "canceled");
    assert.throws(
      () => normalizeBootstrapStatus("bogus"),
      (err) => err.code === ERROR_CODE.VALIDATION_FAILED && err.details.field === "status",
    );

    assert.equal(normalizeBootstrapFailureReason("  timeout  "), "timeout");
    assert.throws(
      () => normalizeBootstrapFailureReason("   "),
      (err) => err.code === ERROR_CODE.VALIDATION_FAILED && err.details.field === "reason",
    );
  });
});
