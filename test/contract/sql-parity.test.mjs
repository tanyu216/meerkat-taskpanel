/**
 * Step 3 (turns green with the SQL in steps 5–6): the migration SQL and the JS
 * vocabulary must agree, in both directions.
 *
 * Read from the files — never from the runner — so this is a genuine second
 * opinion. If a table, an enum literal or a `RAISE` code lives on only one
 * side, the test names it.
 */

import assert from "node:assert/strict";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import test, { describe, it } from "node:test";

import { SQL_ENUM_SETS, STATUSES } from "../../src/core/domain/enums.mjs";
import { REVISION_TABLES, TABLES, revisionTriggerNames } from "../../src/core/storage/schema.mjs";
import { DB_RAISE_CODES, ERROR_CODES } from "../../src/foundation/errors.mjs";
import {
  addedColumns,
  checkInSets,
  indexNames,
  raisedCodes,
  readMigrationFiles,
  tableNames,
  triggerNames,
} from "../helpers/sql-parse.mjs";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const MIGRATIONS_DIR = resolve(ROOT, "src/core/storage/migrations");

const files = readMigrationFiles(MIGRATIONS_DIR);
const allSql = files.map((f) => f.sql).join("\n");

describe("contract/sql-parity — migration files", () => {
  it("finds the migration set and names every file NNNN_lower_snake.sql", () => {
    assert.ok(files.length >= 1, `expected at least 1 migration, found ${files.length}`);
    for (const file of files) {
      assert.match(
        file.file,
        /^\d{4}_[a-z0-9]+(?:_[a-z0-9]+)*\.sql$/,
        `${file.file} must be NNNN_lower_snake.sql`,
      );
    }
  });

  it("numbers migrations from 0001 with no gaps and no duplicates", () => {
    const versions = files.map((f) => f.version);
    assert.deepEqual(versions, versions.slice().sort(), "files must sort by version");
    assert.equal(new Set(versions).size, versions.length, "duplicate version number");
    assert.equal(versions[0], "0001");
    versions.forEach((version, i) => {
      assert.equal(version, String(i + 1).padStart(4, "0"), `gap before ${version}`);
    });
  });

  it("creates every declared table exactly once over the whole set", () => {
    // `tableNames` follows `ALTER TABLE … RENAME TO`, so a table rebuilt to
    // widen a `CHECK` (SQLite has no `ALTER TABLE … MODIFY`) is reported once,
    // under the name it ends up with — it is one table, not two.
    const created = tableNames(allSql).sort();
    assert.deepEqual(
      [...new Set(created)].sort(),
      [...TABLES].sort(),
      "SQL tables must equal schema.mjs TABLES (both directions)",
    );
    assert.equal(created.length, new Set(created).size, "a table is created twice");
  });

  it("keeps the baseline in place; a later migration may rebuild", () => {
    assert.deepEqual(files.map((f) => f.file), [
      "0001_init.sql",
      "0002_card_acceptance_model.sql",
      "0003_drop_project_reviewer.sql",
      "0004_review_kind.sql",
      "0005_transition_edges.sql",
      "0006_blocked_to_backlog.sql",
      "0007_intake_requests.sql",
      "0008_relation_fanin_32.sql",
      "0009_evolution.sql",
      "0010_evolution_freeze.sql",
      "0011_evolution_container_guards.sql",
      "0012_evolution_goal_and_criteria_128.sql",
      "0013_session_telemetry.sql",
      "0014_one_inflight_run_per_card.sql",
      "0015_sessions_natural_key_owner_kind.sql",
      "0016_session_cas_dispatch_gen.sql",
      "0017_llm_routing.sql",
      "0018_llm_routing_bootstrap.sql",
      "0019_run_supplements.sql",
      "0020_llm_routing_match_labels.sql",
      "0021_project_status.sql",
      "0022_worker_no_delivery_blocked_reason.sql",
    ]);
    const baseline = files.find((f) => f.file === "0001_init.sql");
    assert.deepEqual(addedColumns(baseline.sql), [], "the baseline declares every column in its CREATE TABLE");
    assert.equal(/DROP\s+TABLE/i.test(baseline.sql), false, "the baseline drops no table");
    assert.equal(/ALTER\s+TABLE\s+\S+\s+RENAME\s+TO/i.test(baseline.sql), false, "the baseline renames no table");
    // Every post-baseline rebuild says so on its face.
    assert.match(files.find((f) => f.file === "0002_card_acceptance_model.sql").sql, /^-- @foreign-keys: off$/m);
    assert.match(files.find((f) => f.file === "0003_drop_project_reviewer.sql").sql, /^-- @foreign-keys: off$/m);
    assert.match(files.find((f) => f.file === "0004_review_kind.sql").sql, /^-- @foreign-keys: off$/m);
    assert.match(files.find((f) => f.file === "0021_project_status.sql").sql, /^-- @foreign-keys: off$/m);
    assert.match(files.find((f) => f.file === "0022_worker_no_delivery_blocked_reason.sql").sql, /^-- @foreign-keys: off$/m);
    assert.match(allSql, /report_latest_id/);
    assert.match(allSql, /delivery_round/);
    // 0031 — the project reviewer column is retired; neither the live table nor
    // its revision trigger names it.
    const rebuiltDdl = files
      .find((f) => f.file === "0003_drop_project_reviewer.sql")
      .sql.replace(/--[^\n]*/g, " ");
    assert.doesNotMatch(rebuiltDdl, /\breviewer\b/i);
  });

  it("wires a revision trigger for every write table", () => {
    const triggers = triggerNames(allSql);
    for (const name of revisionTriggerNames()) {
      assert.ok(triggers.includes(name), `missing ${name}`);
    }
    // and does not invent revision triggers for the two excluded tables
    for (const excluded of ["global_revision", "schema_migrations"]) {
      assert.equal(
        triggers.some((t) => t === `tr_rev_${excluded}_ins`),
        false,
        `revision trigger must not exist for ${excluded}`,
      );
    }
    // The baseline owns the merged `actors` table: 12 tables total, ten of them
    // carrying the revision cursor.
    assert.equal(REVISION_TABLES.length, 10);
  });
});

describe("contract/sql-parity — enums", () => {
  it("CHECK (... IN (...)) literal sets match domain/enums.mjs exactly", () => {
    const fromSql = checkInSets(allSql);
    const expected = new Map(
      Object.entries(SQL_ENUM_SETS).map(([key, values]) => [key, [...values].sort()]),
    );

    const missing = [...expected.keys()].filter((k) => !fromSql.has(k));
    const extra = [...fromSql.keys()].filter((k) => !expected.has(k));
    assert.deepEqual(missing, [], "declared in JS but no CHECK in SQL");
    assert.deepEqual(extra, [], "CHECK in SQL but not declared in domain/enums.mjs");

    for (const [key, literals] of expected) {
      assert.deepEqual(fromSql.get(key), literals, `enum drift at ${key}`);
    }
  });

  it("rejects any status literal in SQL that the state machine does not know", () => {
    // Derived from the fact source rather than written out again: a literal that
    // only one side knows is drift, and a hand-copied list cannot see it.
    const statusLiterals = [...new Set(checkInSets(allSql).get("tasks.status") ?? [])].sort();
    assert.deepEqual(statusLiterals, [...STATUSES].sort());
    // The baseline declares the widened set directly.
    assert.equal(statusLiterals.includes("awaiting"), true, "the baseline must include awaiting");
  });
});

describe("contract/sql-parity — reason codes", () => {
  it("RAISE codes in SQL are exactly the DB_RAISE_CODES bucket", () => {
    const fromSql = [...new Set(raisedCodes(allSql))].sort();
    assert.deepEqual(fromSql, [...DB_RAISE_CODES].sort());
  });

  it("every raised code is a declared error code with an HTTP status", () => {
    for (const code of raisedCodes(allSql)) {
      assert.ok(Object.hasOwn(ERROR_CODES, code), `${code} raised by SQL but unknown to errors.mjs`);
      assert.equal(typeof ERROR_CODES[code].http, "number", code);
    }
  });

  it("names indexes with the ux_/ix_ prefixes the error mapper relies on", () => {
    const indexes = indexNames(allSql);
    assert.ok(indexes.length >= 8, `suspiciously few indexes: ${indexes.length}`);
    for (const name of indexes) {
      assert.match(name, /^(ux|ix)_[a-z0-9_]+$/, `${name} must be ux_*/ix_*`);
    }
  });
});
