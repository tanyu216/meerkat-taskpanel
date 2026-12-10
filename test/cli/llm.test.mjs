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
});
