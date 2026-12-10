/**
 * DB-first invariants and SQL↔JS parity for 0017_llm_routing.sql (ADR 0055, TP-0748).
 *
 * Every writer (including raw SQL bypassing the command layer) must be held to:
 *   1. Leading-hyphen, empty, and >128-char model IDs refused on
 *      `agent_kind_models.model_id`, `llm_routing_rules.target_model`, and
 *      `agent_sessions.requested_model`;
 *   2. Empty-condition rules (blank `condition_prompt` + empty `match_roles_json`
 *      + empty `match_kinds_json`) refused by `llm_routing_rules` CHECK;
 *   3. Inserting a 65th rule refused by `tr_llm_routing_rules_limit` with
 *      `VALIDATION_FAILED`;
 *   4. SQL `CASE` literals for `actor_kind`, `source`, and `target_actor_kind`
 *      match `LLM_MODEL_ACTOR_KINDS`, `LLM_MODEL_SOURCES`, and
 *      `LLM_ROUTING_TARGET_KINDS` in both directions.
 */

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import test, { describe, it } from "node:test";

import {
  LLM_MODEL_ACTOR_KINDS,
  LLM_MODEL_SOURCES,
  LLM_ROUTING_MAX_RULES,
  LLM_ROUTING_TARGET_KINDS,
} from "../../src/core/domain/llm-routing.mjs";
import { mapSqliteError } from "../../src/core/storage/sqlite-errors.mjs";
import { ERROR_CODE } from "../../src/foundation/errors.mjs";
import { TS, insertProject, insertTask, withBoard } from "../helpers/sqlite-fixture.mjs";

const ROOT = fileURLToPath(new URL("../../", import.meta.url));
const MIGRATION_0017 = readFileSync(
  resolve(ROOT, "src/core/storage/migrations/0017_llm_routing.sql"),
  "utf8",
);

/** Extract `WHEN '<lit>' THEN 1` literals inside a `CHECK (CASE <col> ... END)` block. */
function caseLiterals(sql, column) {
  const re = new RegExp(`CHECK\\s*\\(\\s*CASE\\s+${column}\\b([\\s\\S]*?)END\\s*\\)`, "i");
  const match = re.exec(sql);
  assert.ok(match, `expected CHECK (CASE ${column} ... END) in 0017_llm_routing.sql`);
  return [...match[1].matchAll(/WHEN\s+'([^']+)'\s+THEN\s+1/gi)].map((m) => m[1]);
}

describe("contract/llm-routing — 0017 SQL↔JS parity", () => {
  it("matches actor_kind, source, and target_actor_kind literals in both directions", () => {
    assert.deepEqual(caseLiterals(MIGRATION_0017, "actor_kind"), [...LLM_MODEL_ACTOR_KINDS]);
    assert.deepEqual(caseLiterals(MIGRATION_0017, "source"), [...LLM_MODEL_SOURCES]);
    assert.deepEqual(caseLiterals(MIGRATION_0017, "target_actor_kind"), [...LLM_ROUTING_TARGET_KINDS]);
  });
});

describe("contract/llm-routing — SQLite CHECK and trigger enforcement (raw SQL)", () => {
  it("blocks hyphen-prefixed, empty, and >128-char model IDs across all three tables", async () => {
    await withBoard(({ db }) => {
      const insertModel = db.prepare(
        `INSERT INTO agent_kind_models(actor_kind, model_id, display_name, is_default, source, available, updated_at)
         VALUES (?, ?, ?, 0, 'cli_probe', 1, ?)`,
      );
      for (const bad of ["", "-p", "--dangerously-skip-permissions", "a".repeat(129)]) {
        assert.throws(
          () => insertModel.run("claude", bad, "bad", TS),
          (err) => mapSqliteError(err).code === ERROR_CODE.VALIDATION_FAILED,
          `agent_kind_models rejected ${JSON.stringify(bad)}`,
        );
      }
      // Valid insert succeeds
      insertModel.run("claude", "claude-opus-4-6", "Claude Opus 4.6", TS);

      const insertRule = db.prepare(
        `INSERT INTO llm_routing_rules(id, rank, enabled, name, match_roles_json, match_kinds_json, condition_prompt, target_actor_kind, target_model, created_at, updated_at)
         VALUES (?, ?, 1, 'r', '["Linus"]', '[]', '', 'claude', ?, ?, ?)`,
      );
      for (const bad of ["", "-flag", "--exec", "m".repeat(129)]) {
        assert.throws(
          () => insertRule.run(`bad-${bad.length}`, 0, bad, TS, TS),
          (err) => mapSqliteError(err).code === ERROR_CODE.VALIDATION_FAILED,
          `llm_routing_rules rejected target_model ${JSON.stringify(bad)}`,
        );
      }

      insertProject(db);
      insertTask(db, { id: "t1", identifier: "PROJ-0001" });
      const insertSession = db.prepare(
        `INSERT INTO agent_sessions(id, task_id, seg, owner, owner_kind, session_id, status, ts, requested_model)
         VALUES (?, 't1', 'worker', 'Linus', 'claude', 'sid-1', 'running', ?, ?)`,
      );
      for (const bad of ["", "-model", "--flag", "x".repeat(129)]) {
        assert.throws(
          () => insertSession.run(`s-${bad.length}`, TS, bad),
          (err) => mapSqliteError(err).code === ERROR_CODE.VALIDATION_FAILED,
          `agent_sessions rejected requested_model ${JSON.stringify(bad)}`,
        );
      }
      // NULL and valid requested_model succeed
      insertSession.run("s-ok", TS, "claude-opus-4-6");
    });
  });

  it("blocks rules whose condition_prompt, match_roles_json, and match_kinds_json are all empty", async () => {
    await withBoard(({ db }) => {
      const insertRule = db.prepare(
        `INSERT INTO llm_routing_rules(id, rank, enabled, name, match_roles_json, match_kinds_json, condition_prompt, target_actor_kind, target_model, created_at, updated_at)
         VALUES (?, ?, 1, 'empty', ?, ?, ?, 'auto', 'claude-opus-4-6', ?, ?)`,
      );
      for (const [roles, kinds, prompt] of [
        ["[]", "[]", ""],
        ["[]", "[]", "   \t\n  "],
        ["[ ]", "[]", ""],
      ]) {
        assert.throws(
          () => insertRule.run(`empty-${Math.random()}`, 0, roles, kinds, prompt, TS, TS),
          (err) => mapSqliteError(err).code === ERROR_CODE.VALIDATION_FAILED,
          `rejected all-empty condition (${roles}, ${kinds}, ${JSON.stringify(prompt)})`,
        );
      }

      // Each single non-empty condition alone is allowed
      insertRule.run("r-role", 0, '["Linus"]', "[]", "", TS, TS);
      insertRule.run("r-kind", 1, "[]", '["review"]', "", TS, TS);
      insertRule.run("r-prompt", 2, "[]", "[]", "high complexity", TS, TS);
      assert.equal(db.prepare("SELECT COUNT(*) AS n FROM llm_routing_rules").get().n, 3);
    });
  });

  it("enforces the 64-rule ceiling via tr_llm_routing_rules_limit raising VALIDATION_FAILED", async () => {
    await withBoard(({ db }) => {
      const insertRule = db.prepare(
        `INSERT INTO llm_routing_rules(id, rank, enabled, name, match_roles_json, match_kinds_json, condition_prompt, target_actor_kind, target_model, created_at, updated_at)
         VALUES (?, ?, 1, 'cap', '["Linus"]', '[]', '', 'claude', 'claude-opus-4-6', ?, ?)`,
      );
      for (let i = 0; i < LLM_ROUTING_MAX_RULES; i += 1) {
        insertRule.run(`rule-${i}`, i, TS, TS);
      }
      assert.equal(db.prepare("SELECT COUNT(*) AS n FROM llm_routing_rules").get().n, 64);

      assert.throws(
        () => insertRule.run("rule-64", 64, TS, TS),
        (err) => {
          const mapped = mapSqliteError(err, { op: "raw.insert", table: "llm_routing_rules" });
          assert.equal(mapped.code, ERROR_CODE.VALIDATION_FAILED);
          assert.equal(mapped.http, 400);
          return true;
        },
      );
    });
  });
});
