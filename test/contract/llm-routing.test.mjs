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
  LLM_ROUTING_BOOTSTRAP_LANGS,
  LLM_ROUTING_BOOTSTRAP_STATUSES,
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
const MIGRATION_0018 = readFileSync(
  resolve(ROOT, "src/core/storage/migrations/0018_llm_routing_bootstrap.sql"),
  "utf8",
);
const MIGRATION_0020 = readFileSync(
  resolve(ROOT, "src/core/storage/migrations/0020_llm_routing_match_labels.sql"),
  "utf8",
);

/** Extract `WHEN '<lit>' THEN 1` literals inside a `CHECK (CASE <col> ... END)` block. */
function caseLiterals(sql, column) {
  const re = new RegExp(`CHECK\\s*\\(\\s*CASE\\s+${column}\\b([\\s\\S]*?)END\\s*\\)`, "i");
  const match = re.exec(sql);
  assert.ok(match, `expected CHECK (CASE ${column} ... END) in 0017_llm_routing.sql`);
  return [...match[1].matchAll(/WHEN\s+'([^']+)'\s+THEN\s+1/gi)].map((m) => m[1]);
}

describe("contract/llm-routing — 0017 / 0020 SQL↔JS parity", () => {
  it("matches actor_kind, source, and target_actor_kind literals in both directions", () => {
    assert.deepEqual(caseLiterals(MIGRATION_0017, "actor_kind"), [...LLM_MODEL_ACTOR_KINDS]);
    assert.deepEqual(caseLiterals(MIGRATION_0017, "source"), [...LLM_MODEL_SOURCES]);
    assert.deepEqual(caseLiterals(MIGRATION_0017, "target_actor_kind"), [...LLM_ROUTING_TARGET_KINDS]);
    assert.deepEqual(caseLiterals(MIGRATION_0020, "target_actor_kind"), [...LLM_ROUTING_TARGET_KINDS]);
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

  it("blocks rules whose condition_prompt, match_roles_json, match_kinds_json, and match_labels_json are all empty", async () => {
    await withBoard(({ db }) => {
      const insertRule = db.prepare(
        `INSERT INTO llm_routing_rules(id, rank, enabled, name, match_roles_json, match_kinds_json, match_labels_json, condition_prompt, target_actor_kind, target_model, created_at, updated_at)
         VALUES (?, ?, 1, 'empty', ?, ?, ?, ?, 'auto', 'claude-opus-4-6', ?, ?)`,
      );
      for (const [roles, kinds, labels, prompt] of [
        ["[]", "[]", "[]", ""],
        ["[]", "[]", "[]", "   \t\n  "],
        ["[ ]", "[]", "[ ]", ""],
      ]) {
        assert.throws(
          () => insertRule.run(`empty-${Math.random()}`, 0, roles, kinds, labels, prompt, TS, TS),
          (err) => mapSqliteError(err).code === ERROR_CODE.VALIDATION_FAILED,
          `rejected all-empty condition (${roles}, ${kinds}, ${labels}, ${JSON.stringify(prompt)})`,
        );
      }

      // Malformed / non-array match_labels_json is rejected
      for (const badLabels of ["not-json", "{}", '"bug"', "123"]) {
        assert.throws(
          () => insertRule.run(`bad-labels-${Math.random()}`, 0, "[]", "[]", badLabels, "cond", TS, TS),
          (err) => mapSqliteError(err).code === ERROR_CODE.VALIDATION_FAILED,
          `rejected non-array match_labels_json ${badLabels}`,
        );
      }

      // Each single non-empty condition alone is allowed (including pure match_labels)
      insertRule.run("r-role", 0, '["Linus"]', "[]", "[]", "", TS, TS);
      insertRule.run("r-kind", 1, "[]", '["review"]', "[]", "", TS, TS);
      insertRule.run("r-label", 2, "[]", "[]", '["security"]', "", TS, TS);
      insertRule.run("r-prompt", 3, "[]", "[]", "[]", "high complexity", TS, TS);
      assert.equal(db.prepare("SELECT COUNT(*) AS n FROM llm_routing_rules").get().n, 4);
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

describe("contract/llm-routing — 0018 bootstrap SQL↔JS parity & DB-first invariants", () => {
  it("matches bootstrap status and lang CASE literals in both directions", () => {
    assert.deepEqual(caseLiterals(MIGRATION_0018, "status"), [...LLM_ROUTING_BOOTSTRAP_STATUSES]);
    assert.deepEqual(caseLiterals(MIGRATION_0018, "lang"), [...LLM_ROUTING_BOOTSTRAP_LANGS]);
  });

  it("enforces single-flight pending unique index and allows multiple settled rows (raw SQL)", async () => {
    await withBoard(({ db }) => {
      const insertPending = db.prepare(
        `INSERT INTO llm_routing_bootstraps(id, status, lang, created_by, created_kind, created_at)
         VALUES (?, 'pending', 'en', 'Terry', 'human', ?)`,
      );
      insertPending.run("boot-1", TS);

      // Second pending row is refused by `ux_llm_routing_bootstrap_pending`
      assert.throws(
        () => insertPending.run("boot-2", TS),
        /UNIQUE constraint failed/i,
      );

      // Settling boot-1 frees the single-flight slot
      db.prepare(
        `UPDATE llm_routing_bootstraps
         SET status = 'canceled', settled_at = ?, settled_by = 'Terry', settled_by_kind = 'human'
         WHERE id = 'boot-1'`,
      ).run(TS);

      insertPending.run("boot-2", TS);
      db.prepare(
        `UPDATE llm_routing_bootstraps
         SET status = 'failed', settled_at = ?, settled_by = 'Board', settled_by_kind = 'system', last_error = 'timeout'
         WHERE id = 'boot-2'`,
      ).run(TS);
      insertPending.run("boot-3", TS);
      assert.equal(db.prepare("SELECT COUNT(*) AS n FROM llm_routing_bootstraps").get().n, 3);
    });
  });

  it("refuses inserting pending or completing bootstrap when llm_routing_rules is non-empty (DB triggers)", async () => {
    await withBoard(({ db }) => {
      const insertRule = db.prepare(
        `INSERT INTO llm_routing_rules(id, rank, enabled, name, match_roles_json, match_kinds_json, condition_prompt, target_actor_kind, target_model, created_at, updated_at)
         VALUES (?, ?, 1, 'existing', '[]', '["review"]', '', 'codex', 'gpt-5.3-codex', ?, ?)`,
      );
      const insertPending = db.prepare(
        `INSERT INTO llm_routing_bootstraps(id, status, lang, created_by, created_kind, created_at)
         VALUES (?, 'pending', 'zh', 'Terry', 'human', ?)`,
      );

      // Create pending while rules are empty
      insertPending.run("boot-cas", TS);

      // Concurrently write a rule before settlement
      insertRule.run("r-existing", 0, TS, TS);

      // Attempting to insert a new pending bootstrap while non-empty raises ROUTING_RULES_NOT_EMPTY
      db.prepare(
        `UPDATE llm_routing_bootstraps
         SET status = 'canceled', settled_at = ?, settled_by = 'Terry', settled_by_kind = 'human'
         WHERE id = 'boot-cas'`,
      ).run(TS);
      assert.throws(
        () => insertPending.run("boot-blocked", TS),
        (err) => {
          const mapped = mapSqliteError(err, { op: "raw.insert", table: "llm_routing_bootstraps" });
          assert.equal(mapped.code, ERROR_CODE.ROUTING_RULES_NOT_EMPTY);
          assert.equal(mapped.http, 409);
          return true;
        },
      );

      // Clear rules, insert pending, re-add rule, then attempt raw UPDATE → completed (CAS trigger)
      db.prepare("DELETE FROM llm_routing_rules").run();
      insertPending.run("boot-cas-2", TS);
      insertRule.run("r-concurrent", 0, TS, TS);
      assert.throws(
        () =>
          db
            .prepare(
              `UPDATE llm_routing_bootstraps
               SET status = 'completed', settled_at = ?, settled_by = 'Board', settled_by_kind = 'system',
                   generated_rules_json = '[{"id":"b1"}]'
               WHERE id = 'boot-cas-2'`,
            )
            .run(TS),
        (err) => {
          const mapped = mapSqliteError(err, { op: "raw.update", table: "llm_routing_bootstraps" });
          assert.equal(mapped.code, ERROR_CODE.ROUTING_RULES_NOT_EMPTY);
          assert.equal(mapped.http, 409);
          return true;
        },
      );
    });
  });

  it("enforces row consistency CHECKs across pending/completed/failed/canceled states", async () => {
    await withBoard(({ db }) => {
      // completed without generated rules rejected
      assert.throws(
        () =>
          db
            .prepare(
              `INSERT INTO llm_routing_bootstraps(id, status, lang, created_by, created_kind, created_at, settled_at, settled_by, settled_by_kind, generated_rules_json)
               VALUES ('bad-complete', 'completed', 'en', 'Terry', 'human', ?, ?, 'Board', 'system', '[]')`,
            )
            .run(TS, TS),
        (err) => mapSqliteError(err).code === ERROR_CODE.VALIDATION_FAILED,
      );

      // failed without last_error rejected
      assert.throws(
        () =>
          db
            .prepare(
              `INSERT INTO llm_routing_bootstraps(id, status, lang, created_by, created_kind, created_at, settled_at, settled_by, settled_by_kind, last_error)
               VALUES ('bad-fail', 'failed', 'en', 'Terry', 'human', ?, ?, 'Board', 'system', '   ')`,
            )
            .run(TS, TS),
        (err) => mapSqliteError(err).code === ERROR_CODE.VALIDATION_FAILED,
      );

      // invalid lang rejected
      assert.throws(
        () =>
          db
            .prepare(
              `INSERT INTO llm_routing_bootstraps(id, status, lang, created_by, created_kind, created_at)
               VALUES ('bad-lang', 'pending', 'fr', 'Terry', 'human', ?)`,
            )
            .run(TS),
        (err) => mapSqliteError(err).code === ERROR_CODE.VALIDATION_FAILED,
      );
    });
  });
});
