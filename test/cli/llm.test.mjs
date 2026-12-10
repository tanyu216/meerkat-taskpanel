/**
 * CLI integration tests for `taskctl llm models|rules` (0017 / ADR 0055, TP-0748).
 */

import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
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
});
