/**
 * CLI integration tests for `taskctl llm models|rules` (0017 / ADR 0055, TP-0748).
 */

import assert from "node:assert/strict";
import { chmodSync, mkdirSync, writeFileSync } from "node:fs";
import { delimiter, join } from "node:path";
import test, { after, describe, it } from "node:test";

import { ERROR_CODE } from "../../src/foundation/errors.mjs";
import { cleanupTempDirs, dataOf, errorOf, withCli } from "./helpers/cli-harness.mjs";

after(cleanupTempDirs);

describe("cli/llm — models list|sync and rules list|set", () => {
  it("lists empty models and rules, then syncs models from file and stdin idempotently", async () => {
    await withCli(async ({ run, dataDir }) => {
      const initialModels = dataOf(run(["llm", "models", "list", "--json"]));
      assert.deepEqual(initialModels.models, []);
      assert.deepEqual(initialModels.models_by_kind, {
        claude: [],
        codex: [],
        pi: [],
        antigravity: [],
      });
      assert.equal(run(["llm", "models", "list"]).stdout.trim(), "no models");

      const initialRules = dataOf(run(["llm", "rules", "list", "--json"]));
      assert.deepEqual(initialRules.rules, []);
      assert.equal(run(["llm", "rules", "list"]).stdout.trim(), "no routing rules");

      const modelsFile = join(dataDir, "models.json");
      writeFileSync(
        modelsFile,
        JSON.stringify({
          actor_kind: "codex",
          models: [
            { model_id: "o3", display_name: "OpenAI o3", is_default: true, source: "cli_probe" },
            { model_id: "gpt-5.3-codex", source: "cli_probe" },
          ],
        }),
        "utf8",
      );

      const synced = dataOf(run(["llm", "models", "sync", "--file", modelsFile, "--json"]));
      assert.equal(synced.changed, true);
      assert.equal(synced.models_by_kind.codex.length, 2);

      // Idempotent repeat from stdin (`--file -`) with `--kind`
      const repeat = dataOf(
        run(["llm", "models", "sync", "--kind", "codex", "--file", "-", "--json"], {
          input: JSON.stringify([
            { model_id: "gpt-5.3-codex", source: "cli_probe" },
            { model_id: "o3", display_name: "OpenAI o3", is_default: true, source: "cli_probe" },
          ]),
        }),
      );
      assert.equal(repeat.changed, false);

      // Human table + `--kind` filter
      const human = run(["llm", "models", "list", "--kind", "codex"]);
      assert.equal(human.status, 0);
      assert.match(human.stdout, /codex\s+o3/);
      assert.match(human.stdout, /gpt-5\.3-codex/);

      const claudeOnly = dataOf(run(["llm", "models", "list", "--kind", "claude", "--json"]));
      assert.deepEqual(claudeOnly.models, []);
    });
  });

  it("sets and lists routing rules from file/stdin and rejects bad usage or invalid rules", async () => {
    await withCli(async ({ run, dataDir }) => {
      const rulesFile = join(dataDir, "rules.json");
      writeFileSync(
        rulesFile,
        JSON.stringify({
          rules: [
            {
              id: "r-review",
              name: "Cross-check reviews",
              match_kinds: ["review"],
              target_actor_kind: "codex",
              target_model: "o3",
            },
            {
              id: "r-linus",
              match_roles: ["Linus"],
              condition_prompt: "SQLite migration or locking",
              target_actor_kind: "claude",
              target_model: "claude-opus-4-6",
            },
          ],
        }),
        "utf8",
      );

      const saved = dataOf(run(["llm", "rules", "set", "--file", rulesFile, "--json"]));
      assert.equal(saved.rules.length, 2);
      assert.equal(saved.rules[0].rank, 0);
      assert.equal(saved.rules[1].rank, 1);

      const human = run(["llm", "rules", "list"]);
      assert.equal(human.status, 0);
      assert.match(human.stdout, /#1\s+r-review\s+yes\s+\*\s+review\s+codex:o3/);
      assert.match(human.stdout, /#2\s+r-linus\s+yes\s+Linus\s+\*\s+claude:claude-opus-4-6/);

      // Stdin array shorthand replaces rules atomically
      const replaced = dataOf(
        run(["llm", "rules", "set", "--file", "-", "--json"], {
          input: JSON.stringify([
            { id: "r-only", match_kinds: ["task"], target_actor_kind: "auto", target_model: "sonnet" },
          ]),
        }),
      );
      assert.deepEqual(replaced.rules.map((r) => r.id), ["r-only"]);

      // Validation errors from the board surface cleanly
      const badModel = run(["llm", "rules", "set", "--file", "-", "--json"], {
        input: JSON.stringify([{ match_kinds: ["task"], target_model: "--flag" }]),
      });
      assert.equal(badModel.status, 5);
      assert.equal(errorOf(badModel).code, ERROR_CODE.VALIDATION_FAILED);

      // CLI usage errors (unknown action, missing --file, bad JSON, --file on list)
      assert.equal(errorOf(run(["llm", "models", "nope", "--json"])).code, ERROR_CODE.CLI_USAGE);
      assert.equal(errorOf(run(["llm", "models", "sync", "--json"])).code, ERROR_CODE.CLI_USAGE);
      assert.equal(errorOf(run(["llm", "models", "list", "--file", rulesFile, "--json"])).code, ERROR_CODE.CLI_USAGE);
      assert.equal(errorOf(run(["llm", "rules", "nope", "--json"])).code, ERROR_CODE.CLI_USAGE);
      assert.equal(errorOf(run(["llm", "rules", "set", "--json"])).code, ERROR_CODE.CLI_USAGE);
      assert.equal(errorOf(run(["llm", "rules", "list", "--file", rulesFile, "--json"])).code, ERROR_CODE.CLI_USAGE);
      assert.equal(
        errorOf(run(["llm", "rules", "set", "--file", "-", "--json"], { input: "{not-json" })).code,
        ERROR_CODE.CLI_USAGE,
      );
    });
  });

  it("diagnoses pure-tag and semantic routing via `taskctl llm match <identifier>`", async () => {
    await withCli(async ({ run, dataDir }) => {
      const proj = dataOf(run(["project", "create", "--id", "M", "--name", "MatchProj", "--prefix", "MT", "--json"])).project;
      const taskCard = dataOf(
        run(["issue", "create", "--project", proj.id, "--title", "Refactor lock state machine", "--kind", "task", "--assignee", "Linus", "--force-create", "--json"]),
      ).task;
      const pureCard = dataOf(
        run([
          "issue",
          "create",
          "--project",
          proj.id,
          "--title",
          "Run regression verification suite",
          "--kind",
          "task",
          "--assignee",
          "Turing",
          "--force-create",
          "--json",
        ]),
      ).task;

      // Sync codex model catalog so auto/concrete carrier lookup sees o3
      dataOf(
        run(["llm", "models", "sync", "--kind", "codex", "--file", "-", "--json"], {
          input: JSON.stringify([{ model_id: "o3", source: "cli_probe", is_default: true }]),
        }),
      );

      // Save one pure-tag role rule and one semantic task rule
      dataOf(
        run(["llm", "rules", "set", "--file", "-", "--json"], {
          input: JSON.stringify([
            { id: "r-turing", name: "Turing on codex", match_roles: ["Turing"], target_actor_kind: "codex", target_model: "o3" },
            { id: "r-arch", name: "Arch on opus", match_kinds: ["task"], condition_prompt: "state machine or locks", target_actor_kind: "claude", target_model: "claude-opus-4-6" },
          ]),
        }),
      );

      // Fake bins on PATH so availableKinds sees claude + codex and primary router returns deterministic JSON
      const binDir = join(dataDir, "fake-bin");
      const homeDir = join(dataDir, "fake-home");
      mkdirSync(binDir, { recursive: true });
      mkdirSync(homeDir, { recursive: true });
      const fakeClaude = join(binDir, "claude");
      writeFileSync(
        fakeClaude,
        `#!/usr/bin/env node
process.stdout.write(JSON.stringify({
  type: "result",
  result: JSON.stringify({ decisions: [{ card: ${JSON.stringify(taskCard.identifier)}, rule_id: "r-arch", reason: "Involves lock state machine" }] }),
}) + "\\n");
`,
        "utf8",
      );
      chmodSync(fakeClaude, 0o755);
      const fakeCodex = join(binDir, "codex");
      writeFileSync(fakeCodex, "#!/usr/bin/env node\n", "utf8");
      chmodSync(fakeCodex, 0o755);
      const env = { PATH: `${binDir}${delimiter}${process.env.PATH ?? ""}` };

      // 1. Pure-tag 0 ms match on Turing's card (no LLM needed)
      const pure = dataOf(
        run(["llm", "match", pureCard.identifier, "--kind", "claude", "--home", homeDir, "--no-cache", "--json"], { env }),
      );
      assert.equal(pure.prefilter.outcome, "direct_match");
      assert.equal(pure.decision.gate, "gate3_pure_tag");
      assert.equal(pure.decision.actor_kind, "codex");
      assert.equal(pure.decision.requested_model, "o3");
      assert.equal(pure.decision.routing_rule_id, "r-turing");

      // 2. Semantic match on Linus's task card via primary zero-tool router
      const sem = dataOf(
        run(["llm", "match", taskCard.identifier, "--kind", "claude", "--home", homeDir, "--no-cache", "--json"], { env }),
      );
      assert.equal(sem.prefilter.outcome, "semantic_candidates");
      assert.equal(sem.decision.gate, "gate5_semantic_match");
      assert.equal(sem.decision.actor_kind, "claude");
      assert.equal(sem.decision.requested_model, "claude-opus-4-6");
      assert.equal(sem.decision.routing_rule_id, "r-arch");
      assert.match(sem.decision.routing_reason, /lock state machine/i);

      // 3. Human output & invalid --kind refusal
      const human = run(["llm", "match", pureCard.identifier, "--kind", "claude", "--home", homeDir, "--no-cache"], { env });
      assert.equal(human.status, 0);
      assert.match(human.stdout, /codex:o3/);

      assert.equal(
        errorOf(run(["llm", "match", pureCard.identifier, "--kind", "bogus", "--json"])).code,
        ERROR_CODE.CLI_USAGE,
      );

      // 4. Review identity is resolved via reviewIdentityOf (reviewer lane selection)
      const rolesDir = join(dataDir, "roles");
      mkdirSync(join(rolesDir, "worker"), { recursive: true });
      writeFileSync(
        join(rolesDir, "worker", "role.json"),
        JSON.stringify({ schema: "meerkat-role", id: "worker", agent: "Worker", lanes: ["worker"] }),
        "utf8",
      );
      writeFileSync(join(rolesDir, "worker", "SKILL.md"), "---\nname: worker\n---\nWorker\n", "utf8");
      mkdirSync(join(rolesDir, "reviewer"), { recursive: true });
      writeFileSync(
        join(rolesDir, "reviewer", "role.json"),
        JSON.stringify({
          schema: "meerkat-role",
          id: "reviewer",
          agent: "Reviewer",
          lanes: ["reviewer"],
          default_reviewer: true,
        }),
        "utf8",
      );
      writeFileSync(join(rolesDir, "reviewer", "SKILL.md"), "---\nname: reviewer\n---\nReviewer\n", "utf8");
      // Move taskCard to in_review so a real review card can reference it
      dataOf(run(["issue", "claim", taskCard.identifier, "--agent", "Linus", "--json"]));
      dataOf(
        run(["issue", "deliver", taskCard.identifier, "--agent", "Linus", "--report-file", "-", "--json"], {
          input: JSON.stringify({
            conclusion: "Delivered for review test.",
            acceptance: [{ text: "Ready for review", status: "met", note: "done (evidence[1])" }],
            evidence: [{ kind: "command", cmd: "echo ok", exit_code: 0 }],
            leftovers: "",
          }),
        }),
      );
      const reviewCard = dataOf(
        run([
          "issue",
          "create",
          "--project",
          proj.id,
          "--title",
          "Review task card",
          "--kind",
          "review",
          "--assignee",
          "Reviewer",
          "--meta",
          `review_of=${taskCard.identifier}`,
          "--force-create",
          "--json",
        ]),
      ).task;
      dataOf(
        run(["llm", "rules", "set", "--file", "-", "--json"], {
          input: JSON.stringify([
            {
              id: "r-rev",
              name: "Reviewer on opus",
              match_roles: ["Reviewer"],
              match_kinds: ["review"],
              target_actor_kind: "claude",
              target_model: "claude-opus-4-6",
            },
          ]),
        }),
      );
      const revMatch = dataOf(
        run(
          [
            "llm",
            "match",
            reviewCard.identifier,
            "--kind",
            "claude",
            "--home",
            homeDir,
            "--roles-dir",
            rolesDir,
            "--no-cache",
            "--json",
          ],
          { env },
        ),
      );
      assert.equal(revMatch.card.role, "Reviewer");
      assert.equal(revMatch.decision.routing_rule_id, "r-rev");
      assert.equal(revMatch.decision.requested_model, "claude-opus-4-6");
    });
  });

  it("handles edge payloads, disabled/unavailable rows, and llm match fallback/default branches", async () => {
    await withCli(async ({ run, dataDir }) => {
      // 1. Models sync payload errors & unavailable model human table rendering
      assert.equal(
        errorOf(run(["llm", "models", "sync", "--file", "-", "--json"], { input: "42" })).code,
        ERROR_CODE.CLI_USAGE,
      );
      assert.equal(
        errorOf(
          run(["llm", "models", "sync", "--file", "-", "--json"], {
            input: JSON.stringify([{ model_id: "o3", source: "cli_probe" }]),
          }),
        ).code,
        ERROR_CODE.VALIDATION_FAILED,
      );
      assert.equal(
        errorOf(
          run(["llm", "models", "sync", "--file", "-", "--json"], {
            input: JSON.stringify({ models: [{ model_id: "o3", source: "cli_probe" }] }),
          }),
        ).code,
        ERROR_CODE.VALIDATION_FAILED,
      );

      dataOf(
        run(["llm", "models", "sync", "--kind", "codex", "--file", "-", "--json"], {
          input: JSON.stringify([
            { model_id: "o3", display_name: "OpenAI o3", source: "cli_probe", available: false },
          ]),
        }),
      );
      const modelsHuman = run(["llm", "models", "list", "--kind", "codex"]);
      assert.equal(modelsHuman.status, 0);
      assert.match(modelsHuman.stdout, /codex\s+o3\s+OpenAI o3\s+-\s+cli_probe\s+no/);

      // 2. Rules set invalid shape & disabled rule human table rendering
      assert.equal(
        errorOf(run(["llm", "rules", "set", "--file", "-", "--json"], { input: JSON.stringify({}) })).code,
        ERROR_CODE.CLI_USAGE,
      );
      dataOf(
        run(["llm", "rules", "set", "--file", "-", "--json"], {
          input: JSON.stringify([
            {
              id: "r-disabled",
              enabled: false,
              match_kinds: ["task"],
              target_actor_kind: "codex",
              target_model: "o3",
            },
          ]),
        }),
      );
      const rulesHuman = run(["llm", "rules", "list"]);
      assert.equal(rulesHuman.status, 0);
      assert.match(rulesHuman.stdout, /#1\s+r-disabled\s+no\s+\*\s+task\s+codex:o3\s+-/);

      // 3. `llm match` default primaryKind (agent actor vs human fallback), --state-dir, cache enabled,
      // empty PATH fallback, unassigned card, reviewer-only roles dir (carriers=none), and semantic fallback rule
      const proj = dataOf(run(["project", "create", "--id", "E", "--name", "EdgeProj", "--prefix", "ED", "--json"])).project;
      const unassigned = dataOf(
        run(["issue", "create", "--project", proj.id, "--title", "Unassigned routine card", "--kind", "task", "--force-create", "--json"]),
      ).task;
      const workerCard = dataOf(
        run([
          "issue",
          "create",
          "--project",
          proj.id,
          "--title",
          "Worker assigned card",
          "--kind",
          "task",
          "--assignee",
          "Worker",
          "--force-create",
          "--json",
        ]),
      ).task;

      const emptyBin = join(dataDir, "empty-bin");
      const stateDir = join(dataDir, "custom-state");
      const homeDir = join(dataDir, "edge-home");
      mkdirSync(emptyBin, { recursive: true });
      mkdirSync(stateDir, { recursive: true });
      mkdirSync(homeDir, { recursive: true });

      // Agent actor kind without --kind, explicit --state-dir, cache enabled (no --no-cache), empty PATH
      const agentDefault = dataOf(
        run(
          ["llm", "match", unassigned.identifier, "--state-dir", stateDir, "--json"],
          { actorKind: "codex", env: { HOME: homeDir, PATH: emptyBin } },
        ),
      );
      assert.equal(agentDefault.primary_kind, "codex");
      assert.equal(agentDefault.card.role, null);
      assert.equal(agentDefault.decision.routing_rule_id, null);
      assert.equal(agentDefault.decision.requested_model, null);

      // Human actor without --kind or --home falls back to primaryKind="claude" and env.HOME; human output renders "-" & "<cli-default>"
      const humanNoMatch = run(
        ["llm", "match", unassigned.identifier, "--state-dir", stateDir],
        { env: { HOME: homeDir, PATH: emptyBin } },
      );
      assert.equal(humanNoMatch.status, 0);
      assert.match(humanNoMatch.stdout, /role=-\)/);
      assert.match(humanNoMatch.stdout, /primary=claude/);
      assert.match(humanNoMatch.stdout, /<cli-default>/);
      assert.match(humanNoMatch.stdout, /rule=-/);

      // Roles dir with only a reviewer role leaves non-review card with roleObj=null and installedOn=[] -> carriers: none
      const revOnlyDir = join(dataDir, "roles-rev-only");
      mkdirSync(join(revOnlyDir, "reviewer"), { recursive: true });
      writeFileSync(
        join(revOnlyDir, "reviewer", "role.json"),
        JSON.stringify({ schema: "meerkat-role", id: "reviewer", agent: "Reviewer", lanes: ["reviewer"], default_reviewer: true }),
        "utf8",
      );
      writeFileSync(join(revOnlyDir, "reviewer", "SKILL.md"), "---\nname: reviewer\n---\nReviewer\n", "utf8");
      const noCarrierHuman = run(
        ["llm", "match", unassigned.identifier, "--roles-dir", revOnlyDir, "--home", homeDir, "--no-cache"],
        { env: { PATH: emptyBin } },
      );
      assert.equal(noCarrierHuman.status, 0);
      assert.match(noCarrierHuman.stdout, /carriers: none/);
      assert.match(noCarrierHuman.stdout, /target=-:<cli-default>/);

      // Roles dir with worker role: explicit Worker assignee and unassigned default-worker fallback
      const workerRolesDir = join(dataDir, "roles-worker");
      mkdirSync(join(workerRolesDir, "worker"), { recursive: true });
      writeFileSync(
        join(workerRolesDir, "worker", "role.json"),
        JSON.stringify({ schema: "meerkat-role", id: "worker", agent: "Worker", lanes: ["worker"], default_worker: true }),
        "utf8",
      );
      writeFileSync(join(workerRolesDir, "worker", "SKILL.md"), "---\nname: worker\n---\nWorker\n", "utf8");
      const workerMatch = dataOf(
        run(
          ["llm", "match", workerCard.identifier, "--roles-dir", workerRolesDir, "--home", homeDir, "--no-cache", "--json"],
          { env: { PATH: emptyBin } },
        ),
      );
      assert.equal(workerMatch.card.role, "Worker");

      // Semantic candidate + pure-tag fallback rule behind it, rendered in human mode (covers fallback_rule & reason line)
      const binDir = join(dataDir, "sem-bin");
      mkdirSync(binDir, { recursive: true });
      const fakeClaude = join(binDir, "claude");
      writeFileSync(
        fakeClaude,
        `#!/usr/bin/env node
process.stdout.write(JSON.stringify({
  type: "result",
  result: JSON.stringify({ decisions: [{ card: ${JSON.stringify(workerCard.identifier)}, rule_id: "r-sem", reason: "Matches semantic condition" }] }),
}) + "\\n");
`,
        "utf8",
      );
      chmodSync(fakeClaude, 0o755);
      dataOf(
        run(["llm", "rules", "set", "--file", "-", "--json"], {
          input: JSON.stringify([
            {
              id: "r-sem",
              match_kinds: ["task"],
              condition_prompt: "worker assigned",
              target_actor_kind: "claude",
              target_model: "claude-opus-4-6",
            },
            {
              id: "r-fallback",
              match_kinds: ["task"],
              target_actor_kind: "claude",
              target_model: "claude-sonnet-4-6",
            },
          ]),
        }),
      );
      const semJson = dataOf(
        run(
          ["llm", "match", workerCard.identifier, "--kind", "claude", "--home", homeDir, "--no-cache", "--json"],
          { env: { PATH: `${binDir}${delimiter}${process.env.PATH ?? ""}` } },
        ),
      );
      assert.equal(semJson.prefilter.fallback_rule, "r-fallback");
      assert.equal(semJson.decision.routing_rule_id, "r-sem");
      const semHuman = run(
        ["llm", "match", workerCard.identifier, "--kind", "claude", "--home", homeDir, "--no-cache"],
        { env: { PATH: `${binDir}${delimiter}${process.env.PATH ?? ""}` } },
      );
      assert.equal(semHuman.status, 0);
      assert.match(semHuman.stdout, /reason: Matches semantic condition/);
    });
  });

  it("supports `llm bootstrap list|complete|fail|cancel|run` end-to-end with CAS, dry-run, and CLI usage validation", async () => {
    await withCli(async ({ run, dataDir, url, token }) => {
      const apiPost = async (path, body = {}) => {
        const res = await fetch(`${url}${path}`, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            authorization: `Bearer ${token}`,
            "x-actor-kind": "human",
            "x-actor-id": "Terry",
          },
          body: JSON.stringify(body),
        });
        return res.json();
      };
      // Seed reported models on claude
      dataOf(
        run(["llm", "models", "sync", "--kind", "claude", "--file", "-", "--json"], {
          input: JSON.stringify([
            { model_id: "claude-opus-4-6", display_name: "Claude Opus 4.6", is_default: true, source: "config" },
            { model_id: "claude-sonnet-4-6", display_name: "Claude Sonnet 4.6", is_default: false, source: "builtin" },
          ]),
        }),
      );

      // Initially no bootstrap requests (both JSON and human output)
      assert.deepEqual(dataOf(run(["llm", "bootstrap", "list", "--json"])).bootstraps, []);
      const emptyHuman = run(["llm", "bootstrap", "list"]);
      assert.equal(emptyHuman.status, 0);
      assert.match(emptyHuman.stdout, /no routing bootstrap requests/);

      // CLI usage error branches
      assert.equal(errorOf(run(["llm", "bootstrap", "unknown-action", "--json"])).code, ERROR_CODE.CLI_USAGE);
      assert.equal(errorOf(run(["llm", "bootstrap", "list", "extra-id", "--json"])).code, ERROR_CODE.CLI_USAGE);
      assert.equal(errorOf(run(["llm", "bootstrap", "complete", "--json"])).code, ERROR_CODE.CLI_USAGE);
      assert.equal(errorOf(run(["llm", "bootstrap", "complete", "b-1", "--json"])).code, ERROR_CODE.CLI_USAGE);
      assert.equal(
        errorOf(run(["llm", "bootstrap", "complete", "b-1", "--file", "-", "--json"], { input: "42" })).code,
        ERROR_CODE.CLI_USAGE,
      );
      assert.equal(errorOf(run(["llm", "bootstrap", "fail", "--json"])).code, ERROR_CODE.CLI_USAGE);
      assert.equal(errorOf(run(["llm", "bootstrap", "fail", "b-1", "--json"])).code, ERROR_CODE.CLI_USAGE);
      assert.equal(errorOf(run(["llm", "bootstrap", "cancel", "--json"])).code, ERROR_CODE.CLI_USAGE);
      assert.equal(errorOf(run(["llm", "bootstrap", "run", "extra-id", "--json"])).code, ERROR_CODE.CLI_USAGE);
      assert.equal(errorOf(run(["llm", "bootstrap", "run", "--kind", "bogus", "--json"])).code, ERROR_CODE.CLI_USAGE);
      assert.equal(errorOf(run(["llm", "bootstrap", "run", "--lang", "fr", "--json"])).code, ERROR_CODE.CLI_USAGE);

      // Fake claude CLI on PATH + role dir so `llm bootstrap run` can synthesize deterministically
      const binDir = join(dataDir, "boot-bin");
      const homeDir = join(dataDir, "boot-home");
      const rolesDir = join(dataDir, "boot-roles");
      mkdirSync(binDir, { recursive: true });
      mkdirSync(homeDir, { recursive: true });
      mkdirSync(join(rolesDir, "developer"), { recursive: true });
      writeFileSync(
        join(rolesDir, "developer", "role.json"),
        JSON.stringify({ schema: "meerkat-role", id: "developer", agent: "Developer", lanes: ["worker"] }),
        "utf8",
      );
      writeFileSync(join(rolesDir, "developer", "SKILL.md"), "---\nname: developer\n---\nDev\n", "utf8");

      const fakeClaude = join(binDir, "claude");
      writeFileSync(
        fakeClaude,
        `#!${process.execPath}
process.stdout.write(JSON.stringify({
  type: "result",
  result: JSON.stringify({
    rules: [
      {
        id: "boot_01",
        name: "复杂架构任务",
        match_roles: ["Developer"],
        match_kinds: ["task"],
        condition_prompt: "涉及架构设计或数据库迁移",
        target_actor_kind: "claude",
        target_model: "claude-opus-4-6"
      },
      {
        id: "boot_bad",
        name: "Hallucinated",
        match_roles: ["GhostRole"],
        match_kinds: [],
        condition_prompt: "should be dropped",
        target_actor_kind: "claude",
        target_model: "claude-opus-4-6"
      }
    ]
  })
}) + "\\n");
`,
        "utf8",
      );
      chmodSync(fakeClaude, 0o755);
      const env = { PATH: binDir };

      // 1. Dry-run previews filtered rules (both JSON and human output) without touching board
      const dry = dataOf(
        run(
          [
            "llm",
            "bootstrap",
            "run",
            "--lang",
            "zh",
            "--dry-run",
            "--kind",
            "claude",
            "--home",
            homeDir,
            "--roles-dir",
            rolesDir,
            "--json",
          ],
          { env },
        ),
      );
      assert.equal(dry.dry_run, true);
      assert.equal(dry.rules.length, 1);
      assert.equal(dry.rules[0].id, "boot_01");
      assert.equal(dry.dropped.length, 1);
      assert.deepEqual(dataOf(run(["llm", "rules", "list", "--json"])).rules, []);

      const dryHuman = run(
        ["llm", "bootstrap", "run", "--lang", "zh", "--dry-run", "--kind", "claude", "--home", homeDir, "--roles-dir", rolesDir],
        { env },
      );
      assert.equal(dryHuman.status, 0);
      assert.match(dryHuman.stdout, /dry-run: generated 1 recommended rule/);

      // 2. Real `run` creates & completes bootstrap atomically
      const live = dataOf(
        run(
          [
            "llm",
            "bootstrap",
            "run",
            "--lang",
            "zh",
            "--kind",
            "claude",
            "--home",
            homeDir,
            "--roles-dir",
            rolesDir,
            "--json",
          ],
          { env },
        ),
      );
      assert.equal(live.dry_run, false);
      assert.equal(live.bootstrap.status, "completed");
      assert.equal(live.rules.length, 1);
      assert.equal(dataOf(run(["llm", "rules", "list", "--json"])).rules.length, 1);

      // 3. Running again while rules are non-empty refuses ROUTING_RULES_NOT_EMPTY
      assert.equal(
        errorOf(
          run(
            ["llm", "bootstrap", "run", "--kind", "claude", "--home", homeDir, "--roles-dir", rolesDir, "--json"],
            { env },
          ),
        ).code,
        ERROR_CODE.ROUTING_RULES_NOT_EMPTY,
      );

      // 4. `list` (JSON + human table), `complete`, `fail`, `cancel` on missing id
      const listed = dataOf(run(["llm", "bootstrap", "list", "--status", "completed", "--json"]));
      assert.equal(listed.bootstraps.length, 1);
      const listHuman = run(["llm", "bootstrap", "list", "--status", "completed"]);
      assert.equal(listHuman.status, 0);
      assert.match(listHuman.stdout, /completed/);

      assert.equal(
        errorOf(
          run(["llm", "bootstrap", "complete", "missing-id", "--file", "-", "--json"], {
            input: JSON.stringify([{ match_kinds: ["review"], target_actor_kind: "claude", target_model: "claude-opus-4-6" }]),
          }),
        ).code,
        ERROR_CODE.ROUTING_BOOTSTRAP_NOT_FOUND,
      );
      assert.equal(
        errorOf(run(["llm", "bootstrap", "fail", "missing-id", "--reason", "boom", "--json"])).code,
        ERROR_CODE.ROUTING_BOOTSTRAP_NOT_FOUND,
      );
      assert.equal(
        errorOf(run(["llm", "bootstrap", "cancel", "missing-id", "--json"])).code,
        ERROR_CODE.ROUTING_BOOTSTRAP_NOT_FOUND,
      );

      // 5. Happy-path `cancel`, `fail`, and `complete` (with `{ rules }` envelope) on real pending rows
      dataOf(run(["llm", "rules", "set", "--file", "-", "--json"], { input: "[]" }));
      const bCancel = (await apiPost("/api/v1/llm-routing/bootstrap", { lang: "en" })).data.bootstrap;
      const canceled = dataOf(run(["llm", "bootstrap", "cancel", bCancel.id, "--json"]));
      assert.equal(canceled.bootstrap.status, "canceled");

      const bFail = (await apiPost("/api/v1/llm-routing/bootstrap", { lang: "zh" })).data.bootstrap;
      const failed = dataOf(run(["llm", "bootstrap", "fail", bFail.id, "--reason", "timed out", "--json"]));
      assert.equal(failed.bootstrap.status, "failed");
      assert.equal(failed.bootstrap.last_error, "timed out");

      const bComp = (await apiPost("/api/v1/llm-routing/bootstrap", { lang: "en" })).data.bootstrap;
      const completed = dataOf(
        run(["llm", "bootstrap", "complete", bComp.id, "--file", "-", "--json"], {
          input: JSON.stringify({
            rules: [
              { id: "cli_boot_1", match_kinds: ["review"], target_actor_kind: "claude", target_model: "claude-opus-4-6" },
            ],
          }),
        }),
      );
      assert.equal(completed.bootstrap.status, "completed");
      assert.equal(completed.rules.length, 1);

      // 6. `run --dry-run` surfaces VALIDATION_FAILED cleanly when primary agent returns invalid output
      const badBinDir = join(dataDir, "bad-boot-bin");
      mkdirSync(badBinDir, { recursive: true });
      const badClaude = join(badBinDir, "claude");
      writeFileSync(badClaude, `#!${process.execPath}\nprocess.stdout.write('not json');\n`, "utf8");
      chmodSync(badClaude, 0o755);
      const badEnv = { PATH: badBinDir };
      assert.equal(
        errorOf(
          run(
            ["llm", "bootstrap", "run", "--dry-run", "--kind", "claude", "--home", homeDir, "--roles-dir", rolesDir, "--json"],
            { env: badEnv },
          ),
        ).code,
        ERROR_CODE.VALIDATION_FAILED,
      );
    });
  });

  it("runs cold-start `llm bootstrap run` (non-dry-run) with empty board models via ctx.client without spawning node undefined (TP-0751 R2)", async () => {
    await withCli(async ({ run, dataDir }) => {
      // Confirm board starts with completely empty models_by_kind and rules
      const before = dataOf(run(["llm", "models", "list", "--json"]));
      assert.deepEqual(before.models_by_kind.claude, []);

      const binDir = join(dataDir, "cold-bin");
      const homeDir = join(dataDir, "cold-home");
      const rolesDir = join(dataDir, "cold-roles");
      mkdirSync(binDir, { recursive: true });
      mkdirSync(join(homeDir, ".claude"), { recursive: true });
      mkdirSync(join(rolesDir, "developer"), { recursive: true });
      writeFileSync(
        join(homeDir, ".claude", "settings.json"),
        JSON.stringify({ model: "claude-opus-4-6" }),
        "utf8",
      );
      writeFileSync(
        join(rolesDir, "developer", "role.json"),
        JSON.stringify({ schema: "meerkat-role", id: "developer", agent: "Developer", lanes: ["worker"] }),
        "utf8",
      );
      writeFileSync(join(rolesDir, "developer", "SKILL.md"), "---\nname: developer\n---\nDev\n", "utf8");

      const fakeClaude = join(binDir, "claude");
      writeFileSync(
        fakeClaude,
        `#!${process.execPath}
process.stdout.write(JSON.stringify({
  type: "result",
  result: JSON.stringify({
    rules: [
      {
        id: "cold_01",
        name: "架构与迁移",
        match_roles: ["Developer"],
        match_kinds: ["task"],
        condition_prompt: "架构设计与数据库迁移",
        target_actor_kind: "claude",
        target_model: "claude-opus-4-6"
      }
    ]
  })
}) + "\\n");
`,
        "utf8",
      );
      chmodSync(fakeClaude, 0o755);

      // Isolate PATH to only our fake claude binary so no host CLIs interfere
      const coldRes = run(
        [
          "llm",
          "bootstrap",
          "run",
          "--lang",
          "zh",
          "--kind",
          "claude",
          "--home",
          homeDir,
          "--roles-dir",
          rolesDir,
          "--json",
        ],
        { env: { PATH: binDir } },
      );
      const cold = dataOf(coldRes);
      assert.equal(cold.dry_run, false);
      assert.equal(cold.probed_models, true, "cold start must probe and sync models");
      assert.equal(cold.bootstrap.status, "completed");
      assert.equal(cold.rules.length, 1);
      assert.equal(cold.rules[0].id, "cold_01");
      assert.equal(coldRes.stderr.trim(), "", "must not emit stderr from a stray `node undefined` child");

      // Board model catalog was persisted by the cold-start probe
      const afterModels = dataOf(run(["llm", "models", "list", "--json"]));
      assert.ok(
        afterModels.models_by_kind.claude.some((m) => m.model_id === "claude-opus-4-6"),
        "cold-start probe persisted claude-opus-4-6 to the board",
      );
    });
  });
});
