/**
 * Supervisor one-click LLM routing bootstrap tests (0018 / TP-0751).
 *
 * Covers:
 *   1. Cold-start auto model probe: triggers `syncModelCatalog` when board
 *      `models_by_kind` is empty or missing an online platform, and skips
 *      probing when all online platforms already have models;
 *   2. Full `BootstrapContext` collection: `agents` (`primary_kind`,
 *      `effective_kind_order`, online CLIs) + `roles` (`loadRoles` `lanes`,
 *      `installed_on`, `available_carriers`, `single_platform_carrier`,
 *      `shapes`, `responsibilities`) + `models_by_kind`;
 *   3. Prompt construction (`zh` and `en`) including TP-0760 single-platform
 *      role continuity guidance;
 *   4. Deterministic post-validation: intercepts hallucinated roles, invalid
 *      kinds, offline platforms, infeasible role carriers, unreported models,
 *      leading-`-` CLI flag injection, and empty conditions;
 *   5. Timeout / error / 0-surviving-rules fail-soft reporting;
 *   6. End-to-end `processPendingRoutingBootstraps` (`list` → `collect` →
 *      `generate` → `complete` / `fail` on CAS `ROUTING_RULES_NOT_EMPTY`) and
 *      `subscribe.mjs` classifying `llm_routing_bootstrap_requested` as dispatch.
 */

import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { describe, it } from "node:test";

import { ACTIVITY_EVENT } from "../../src/foundation/board-vocabulary.mjs";
import {
  buildBootstrapPrompts,
  collectBootstrapContext,
  generateBootstrapRules,
  parseBootstrapOutput,
  processPendingRoutingBootstraps,
  validateGeneratedBootstrapRules,
} from "../../src/orchestrator/routing-bootstrap.mjs";
import { classify } from "../../src/orchestrator/subscribe.mjs";

function makeRolesHome() {
  const root = mkdtempSync(join(tmpdir(), "tp0751-bootstrap-"));
  const writeRole = (kindDir, slug, meta) => {
    const dir = join(root, kindDir, "skills", slug);
    mkdirSync(dir, { recursive: true });
    writeFileSync(
      join(dir, "role.json"),
      JSON.stringify({ schema: "meerkat-role", id: slug, ...meta }),
      "utf8",
    );
    writeFileSync(join(dir, "SKILL.md"), `---\nname: ${slug}\n---\nRole ${slug}\n`, "utf8");
  };

  // Single-platform Developer on claude, single-platform Reviewer on antigravity,
  // multi-platform Worker on claude + antigravity (matching Terry's TP-0760 continuity note).
  writeRole(".claude", "developer", {
    agent: "Developer",
    title: "Software Developer",
    lanes: ["worker"],
    summary: "Implements backend and frontend features",
    shapes: ["feature", "bugfix"],
    responsibilities: ["TDD implementation", "Database migrations"],
  });
  writeRole(".claude", "worker", {
    agent: "Worker",
    title: "General Worker",
    lanes: ["worker"],
    summary: "General tasks and docs",
    shapes: ["chore"],
    responsibilities: ["Docs and routine tasks"],
  });
  writeRole(".gemini/config", "worker", {
    agent: "Worker",
    title: "General Worker",
    lanes: ["worker"],
    summary: "General tasks and docs",
    shapes: ["chore"],
    responsibilities: ["Docs and routine tasks"],
  });
  writeRole(".gemini/config", "reviewer", {
    agent: "Reviewer",
    title: "Independent Reviewer",
    lanes: ["reviewer"],
    default_reviewer: true,
    summary: "Audits delivered cards",
    shapes: ["review"],
    responsibilities: ["Code review", "Contract verification"],
  });
  return root;
}

const SAMPLE_MODELS = {
  claude: [
    { model_id: "claude-opus-4-6", display_name: "Claude Opus 4.6", is_default: true, source: "config", available: true },
    { model_id: "claude-sonnet-4-6", display_name: "Claude Sonnet 4.6", is_default: false, source: "builtin", available: true },
  ],
  codex: [
    { model_id: "gpt-5.3-codex", display_name: "GPT-5.3 Codex", is_default: true, source: "cli_probe", available: true },
  ],
  pi: [],
  antigravity: [
    { model_id: "gemini-2.5-pro", display_name: "Gemini 2.5 Pro", is_default: true, source: "cli_probe", available: true },
  ],
};

describe("orchestrator/routing-bootstrap — context collection & cold-start model probe", () => {
  it("triggers syncModelCatalog on cold start when an online platform has no reported models", async () => {
    const home = makeRolesHome();
    try {
      let syncCalls = 0;
      let boardModels = { claude: [], codex: [], pi: [], antigravity: [] };

      const context = await collectBootstrapContext({
        home,
        primaryKind: "claude",
        availableKindsOverride: ["claude", "antigravity"],
        run: (_opts, _agent, args) => {
          if (args[0] === "llm" && args[1] === "models" && args[2] === "list") {
            return { ok: true, data: { models_by_kind: boardModels } };
          }
          return { ok: false, error: "unexpected" };
        },
        syncModels: async () => {
          syncCalls += 1;
          boardModels = {
            claude: SAMPLE_MODELS.claude,
            codex: [],
            pi: [],
            antigravity: SAMPLE_MODELS.antigravity,
          };
          return { ok: true, synced: 2, unchanged: 2, failed: 0, results: {} };
        },
      });

      assert.equal(syncCalls, 1, "cold start must probe and sync models");
      assert.equal(context.probed, true);
      assert.equal(context.agents.primary_kind, "claude");
      assert.deepEqual(context.agents.available_kinds, ["claude", "antigravity"]);
      assert.equal(context.models_by_kind.claude.length, 2);
      assert.equal(context.models_by_kind.antigravity.length, 1);

      const dev = context.roles.find((r) => r.agent === "Developer");
      const rev = context.roles.find((r) => r.agent === "Reviewer");
      const worker = context.roles.find((r) => r.agent === "Worker");
      assert.ok(dev && rev && worker);
      assert.deepEqual(dev.installed_on, ["claude"]);
      assert.equal(dev.single_platform_carrier, "claude");
      assert.deepEqual(dev.available_carriers, ["claude"]);
      assert.deepEqual(dev.responsibilities, ["TDD implementation", "Database migrations"]);
      assert.deepEqual(rev.installed_on, ["antigravity"]);
      assert.equal(rev.single_platform_carrier, "antigravity");
      assert.deepEqual(rev.lanes, ["reviewer"]);
      assert.deepEqual(worker.available_carriers, ["claude", "antigravity"]);
      assert.equal(worker.single_platform_carrier, null);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  it("skips model probing when every online platform already has reported models", async () => {
    const home = makeRolesHome();
    try {
      let syncCalls = 0;
      const context = await collectBootstrapContext({
        home,
        primaryKind: "claude",
        availableKindsOverride: ["claude", "antigravity"],
        modelsByKind: SAMPLE_MODELS,
        syncModels: async () => {
          syncCalls += 1;
          return { ok: true, synced: 0, unchanged: 4, failed: 0, results: {} };
        },
      });
      assert.equal(syncCalls, 0);
      assert.equal(context.probed, false);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  it("refreshes cold-start models via runAsync when run and opts.cli are absent (TP-0751 R2)", async () => {
    const home = makeRolesHome();
    try {
      const asyncCalls = [];
      let boardModels = { claude: [], codex: [], pi: [], antigravity: [] };

      const context = await collectBootstrapContext({
        home,
        primaryKind: "claude",
        availableKindsOverride: ["claude"],
        modelsByKind: null,
        runAsync: async (_opts, _agent, args) => {
          asyncCalls.push(args);
          if (args[0] === "llm" && args[1] === "models" && args[2] === "list") {
            return { ok: true, data: { models_by_kind: boardModels } };
          }
          return { ok: false, error: "unexpected" };
        },
        syncModels: async () => {
          boardModels = {
            claude: SAMPLE_MODELS.claude,
            codex: [],
            pi: [],
            antigravity: [],
          };
          // Return empty in-memory results to prove models come from the runAsync board reread.
          return { ok: true, synced: 1, unchanged: 3, failed: 0, results: {} };
        },
      });

      assert.equal(context.probed, true);
      assert.equal(
        asyncCalls.filter((a) => a[0] === "llm" && a[1] === "models" && a[2] === "list").length,
        2,
        "must use runAsync for both initial read and post-sync refresh without falling back to runCli({})",
      );
      assert.deepEqual(
        context.models_by_kind.claude.map((m) => m.model_id),
        ["claude-opus-4-6", "claude-sonnet-4-6"],
      );
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });
});

describe("orchestrator/routing-bootstrap — deterministic post-validation & synthesis", () => {
  const CONTEXT = {
    agents: {
      primary_kind: "claude",
      effective_kind_order: ["claude", "codex", "pi", "antigravity"],
      available_kinds: ["claude", "antigravity"],
      platforms: [
        { actor_kind: "claude", available: true, is_primary: true },
        { actor_kind: "codex", available: false, is_primary: false },
        { actor_kind: "pi", available: false, is_primary: false },
        { actor_kind: "antigravity", available: true, is_primary: false },
      ],
    },
    roles: [
      {
        id: "developer",
        agent: "Developer",
        lanes: ["worker"],
        installed_on: ["claude"],
        available_carriers: ["claude"],
        single_platform_carrier: "claude",
      },
      {
        id: "reviewer",
        agent: "Reviewer",
        lanes: ["reviewer"],
        installed_on: ["antigravity"],
        available_carriers: ["antigravity"],
        single_platform_carrier: "antigravity",
      },
    ],
    models_by_kind: {
      claude: SAMPLE_MODELS.claude,
      codex: SAMPLE_MODELS.codex,
      pi: [],
      antigravity: SAMPLE_MODELS.antigravity,
    },
  };

  it("builds zh and en prompts referencing zero-tool rules and single-platform role continuity", () => {
    const zh = buildBootstrapPrompts(CONTEXT, "zh");
    assert.match(zh.systemPrompt, /简体中文/);
    assert.match(zh.systemPrompt, /single_platform_carrier/);
    assert.match(zh.userPrompt, /claude-opus-4-6/);
    assert.match(zh.userPrompt, /Developer/);

    const en = buildBootstrapPrompts(CONTEXT, "en");
    assert.match(en.systemPrompt, /English/);
  });

  it("parses JSON both raw and inside markdown code fences", () => {
    const fenced = parseBootstrapOutput("```json\n{\"rules\":[{\"id\":\"r1\"}]}\n```");
    assert.equal(fenced.ok, true);
    assert.equal(fenced.rules.length, 1);

    const bad = parseBootstrapOutput("not json at all");
    assert.equal(bad.ok, false);
  });

  it("filters hallucinated roles, infeasible carriers, unreported models, and CLI flag injections", () => {
    const { validRules, dropped } = validateGeneratedBootstrapRules(
      [
        // Valid 1: Reviewer on antigravity with reported model
        {
          id: "boot_rev",
          name: "Independent review",
          match_roles: ["reviewer"], // case-insensitive canonicalization -> "Reviewer"
          match_kinds: ["review"],
          condition_prompt: "",
          target_actor_kind: "antigravity",
          target_model: "gemini-2.5-pro",
        },
        // Valid 2: Developer complex work on auto (resolves to claude hosting claude-opus-4-6)
        {
          id: "boot_dev",
          name: "Complex development",
          match_roles: ["Developer"],
          match_kinds: ["task"],
          match_labels: [" Security ", "security", "db"],
          condition_prompt: "Architecture or SQLite migrations",
          target_actor_kind: "auto",
          target_model: "claude-opus-4-6",
        },
        // Valid 3: Pure match_labels rule
        {
          id: "boot_docs",
          name: "Docs fast path",
          match_roles: [],
          match_kinds: [],
          match_labels: ["docs"],
          condition_prompt: "",
          target_actor_kind: "claude",
          target_model: "claude-sonnet-4-6",
        },
        // Drop 1: Unknown/hallucinated role
        {
          match_roles: ["NonExistentArchitect"],
          match_kinds: [],
          condition_prompt: "Architecture",
          target_actor_kind: "claude",
          target_model: "claude-opus-4-6",
        },
        // Drop 2: Leading-hyphen CLI flag injection
        {
          match_roles: ["Developer"],
          match_kinds: [],
          condition_prompt: "Anything",
          target_actor_kind: "claude",
          target_model: "--dangerously-skip-permissions",
        },
        // Drop 3: Unreported / hallucinated model on claude
        {
          match_roles: ["Developer"],
          match_kinds: [],
          condition_prompt: "Fast task",
          target_actor_kind: "claude",
          target_model: "claude-99-ultra-hallucinated",
        },
        // Drop 4: Offline platform (codex is offline)
        {
          match_roles: [],
          match_kinds: ["review"],
          condition_prompt: "",
          target_actor_kind: "codex",
          target_model: "gpt-5.3-codex",
        },
        // Drop 5: Infeasible carrier (Developer is only on claude, not antigravity)
        {
          match_roles: ["Developer"],
          match_kinds: [],
          condition_prompt: "Work",
          target_actor_kind: "antigravity",
          target_model: "gemini-2.5-pro",
        },
        // Drop 6: Empty condition (all four empty)
        {
          match_roles: [],
          match_kinds: [],
          match_labels: [],
          condition_prompt: "   ",
          target_actor_kind: "claude",
          target_model: "claude-sonnet-4-6",
        },
        // Drop 7: Invalid match_labels entry
        {
          match_roles: [],
          match_kinds: [],
          match_labels: ["  "],
          condition_prompt: "",
          target_actor_kind: "claude",
          target_model: "claude-sonnet-4-6",
        },
      ],
      CONTEXT,
    );

    assert.equal(validRules.length, 3);
    assert.deepEqual(validRules[0].match_roles, ["Reviewer"]);
    assert.deepEqual(validRules[0].match_labels, []);
    assert.equal(validRules[0].target_actor_kind, "antigravity");
    assert.equal(validRules[1].target_model, "claude-opus-4-6");
    assert.deepEqual(validRules[1].match_labels, ["Security", "db"]);
    assert.deepEqual(validRules[2].match_labels, ["docs"]);
    assert.equal(dropped.length, 7);
  });

  it("returns a clear failure on primary-agent timeout or zero surviving rules", async () => {
    const timedOut = await generateBootstrapRules({
      context: CONTEXT,
      lang: "en",
      timeoutMs: 100,
      invokeGenerator: async () => ({ ok: false, timedOut: true, error: "timed out" }),
    });
    assert.equal(timedOut.ok, false);
    assert.equal(timedOut.timedOut, true);
    assert.match(timedOut.error, /timed out/i);

    const allHallucinated = await generateBootstrapRules({
      context: CONTEXT,
      lang: "en",
      invokeGenerator: async () => ({
        ok: true,
        text: JSON.stringify({
          rules: [
            {
              match_roles: ["FakeRole"],
              target_actor_kind: "claude",
              target_model: "claude-opus-4-6",
            },
          ],
        }),
      }),
    });
    assert.equal(allHallucinated.ok, false);
    assert.match(allHallucinated.error, /no valid routing rules survived/i);
  });
});

describe("orchestrator/routing-bootstrap — supervisor queue processing & subscribe wake", () => {
  it("subscribe.classify wakes on llm_routing_bootstrap_requested for both human and agent authors", () => {
    assert.equal(
      classify(
        {
          event: ACTIVITY_EVENT.LLM_ROUTING_BOOTSTRAP_REQUESTED,
          actor_kind: "human",
          actor_id: "Terry",
          changes: { bootstrap_id: "b1", lang: "zh" },
        },
        { agents: ["Developer"] },
      ),
      "dispatch",
    );
    assert.equal(
      classify(
        {
          event: ACTIVITY_EVENT.LLM_ROUTING_BOOTSTRAP_REQUESTED,
          actor_kind: "claude",
          actor_id: "Developer",
          changes: { bootstrap_id: "b2", lang: "en" },
        },
        { agents: ["Developer"] },
      ),
      "dispatch",
    );
  });

  it("processes pending requests to completion, and settles failed on CAS conflict or timeout", async () => {
    const home = makeRolesHome();
    try {
      const cliCalls = [];
      let completePayload = null;

      // 1. Happy path
      const okRes = await processPendingRoutingBootstraps({
        opts: { actorKind: "claude", home },
        availableKindsOverride: ["claude", "antigravity"],
        run: (_opts, _agent, args) => {
          cliCalls.push(args);
          if (args[0] === "llm" && args[1] === "bootstrap" && args[2] === "list") {
            return { ok: true, data: { bootstraps: [{ id: "b-ok", status: "pending", lang: "zh" }] } };
          }
          if (args[0] === "llm" && args[1] === "models" && args[2] === "list") {
            return { ok: true, data: { models_by_kind: SAMPLE_MODELS } };
          }
          return { ok: true, data: {} };
        },
        runAsync: async (_opts, _agent, args, options) => {
          cliCalls.push(args);
          if (args[0] === "llm" && args[1] === "bootstrap" && args[2] === "complete") {
            completePayload = JSON.parse(options.input);
            return { ok: true, data: { rules: completePayload.rules } };
          }
          return { ok: true, data: {} };
        },
        invokeGenerator: async () => ({
          ok: true,
          text: JSON.stringify({
            rules: [
              {
                id: "boot_01",
                name: "评审",
                match_roles: ["Reviewer"],
                match_kinds: ["review"],
                condition_prompt: "",
                target_actor_kind: "antigravity",
                target_model: "gemini-2.5-pro",
              },
            ],
          }),
        }),
      });
      assert.equal(okRes.completed, 1);
      assert.equal(okRes.failed, 0);
      assert.equal(completePayload.rules.length, 1);

      // 2. CAS conflict during complete -> settles failed with clear reason
      const failCalls = [];
      const casRes = await processPendingRoutingBootstraps({
        opts: { actorKind: "claude", home },
        availableKindsOverride: ["claude", "antigravity"],
        run: (_opts, _agent, args) => {
          if (args[0] === "llm" && args[1] === "bootstrap" && args[2] === "list") {
            return { ok: true, data: { bootstraps: [{ id: "b-cas", status: "pending", lang: "en" }] } };
          }
          if (args[0] === "llm" && args[1] === "models" && args[2] === "list") {
            return { ok: true, data: { models_by_kind: SAMPLE_MODELS } };
          }
          if (args[0] === "llm" && args[1] === "bootstrap" && args[2] === "fail") {
            failCalls.push(args);
            return { ok: true, data: {} };
          }
          return { ok: true, data: {} };
        },
        runAsync: async () => ({ ok: false, error: "ROUTING_RULES_NOT_EMPTY: rules already exist" }),
        invokeGenerator: async () => ({
          ok: true,
          text: JSON.stringify({
            rules: [
              {
                id: "boot_01",
                name: "Dev",
                match_roles: ["Developer"],
                condition_prompt: "complex",
                target_actor_kind: "claude",
                target_model: "claude-opus-4-6",
              },
            ],
          }),
        }),
      });
      assert.equal(casRes.completed, 0);
      assert.equal(casRes.failed, 1);
      assert.equal(failCalls.length, 1);
      assert.match(failCalls[0].join(" "), /already exist/i);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });
});
