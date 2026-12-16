/**
 * Step 20: the public surface, and the module inventory behind it.
 *
 * A missing module is the sort of thing that only shows up when somebody
 * imports it from `src/cli` in the next milestone, so the planned file list is
 * asserted here rather than assumed.
 */

import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import test, { describe, it } from "node:test";

import * as core from "../../src/core/index.mjs";
import { listModuleFiles } from "../helpers/source-scan.mjs";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../..");

/** Every module the M1 plan calls for, relative to `src/core`. */
const PLANNED = [
  "index.mjs",
  "bootstrap.mjs",
  "domain/enums.mjs",
  "domain/status.mjs",
  "domain/awaiting.mjs",
  "domain/blocked-reason.mjs",
  "domain/priority.mjs",
  "domain/task.mjs",
  // 0032 — the frozen acceptance baseline's normalisation and coverage gate.
  "domain/acceptance.mjs",
  "domain/idem.mjs",
  "domain/comment.mjs",
  "domain/relation.mjs",
  "domain/report.mjs",
  "domain/delivery-gate.mjs",
  "domain/dictionary.mjs",
  "domain/labels.mjs",
  "domain/claim.mjs",
  "domain/invariants.mjs",
  "domain/workflow.mjs",
  // 0038 — the single acceptance vocabulary and the card/project resolvers.
  "domain/acceptance-mode.mjs",
  // ADR 0027 — the evolution container's frozen brief.
  "domain/evolution.mjs",
  // TP-0416 — the session telemetry vocabularies and normaliser.
  "domain/session-telemetry.mjs",
  // TP-0581 / BM-08 — agent-session CAS state machine and dispatch generation rules (0016).
  "domain/session-state.mjs",
  // TP-0748 / ADR 0055 — LLM routing rules, model catalog validation, and pure 0 ms pre-filter (0017).
  "domain/llm-routing.mjs",
  // TP-0804 / BM-12 / ADR 0056 — run steering supplement validation & receipt CAS state machine (0019).
  "domain/supplement.mjs",
  "domain/index.mjs",
  "storage/paths.mjs",
  "storage/driver.mjs",
  "storage/schema.mjs",
  "storage/sqlite-errors.mjs",
  "storage/unit-of-work.mjs",
  "storage/writer-lock.mjs",
  "storage/migrations-runner.mjs",
  "storage/repositories/projects.mjs",
  "storage/repositories/tasks.mjs",
  "storage/repositories/relations.mjs",
  "storage/repositories/comments.mjs",
  "storage/repositories/reports.mjs",
  "storage/repositories/dictionary.mjs",
  "storage/repositories/labels.mjs",
  "storage/repositories/agent-sessions.mjs",
  "storage/repositories/attachments.mjs",
  "storage/repositories/activities.mjs",
  // 0007 — the intake request's state (a human's description before any card).
  "storage/repositories/intake.mjs",
  // 0017 / ADR 0055 — LLM routing rules and per-platform model catalog.
  "storage/repositories/llm-routing.mjs",
  // 0019 / BM-12 / ADR 0056 — run steering supplements & CAS receipt persistence.
  "storage/repositories/supplements.mjs",
  "storage/repositories/index.mjs",
  "storage/md/frontmatter.mjs",
  "storage/md/sections.mjs",
  "storage/md/export.mjs",
  "storage/secrets/token-store.mjs",
  "storage/secrets/runtime-pointer.mjs",
  "commands/context.mjs",
  "commands/projects.mjs",
  "commands/tasks.mjs",
  "commands/tasks-input.mjs",
  "commands/reports.mjs",
  // The one delivery-shaped report insert, shared by reports/ and rollup/.
  "commands/delivery-report.mjs",
  // M6 — the acceptance guards shared by moveStatus and deliver.
  "commands/acceptance.mjs",
  "commands/comments.mjs",
  // 0007 — submit, read and settle an intake request.
  "commands/intake.mjs",
  // 0017 / ADR 0055 — read/save LLM routing rules and sync platform model catalogs.
  "commands/llm-routing.mjs",
  // 0019 / BM-12 / ADR 0056 — create, read and settle mid-run steering supplements.
  "commands/supplements.mjs",
  "commands/relations.mjs",
  "commands/rollup.mjs",
  "commands/workflow.mjs",
  // The board's SLA read (`docs/sla.md`): the six card/board rows.
  "commands/sla.mjs",
  "commands/dictionary.mjs",
  "commands/labels.mjs",
  "commands/agent-sessions.mjs",
  // The attachment surface's write half (bytes + row, one transaction).
  "commands/attachments.mjs",
  // The one logging wrapper over the command table (success=debug, refusal=warn,
  // fault=error) — see `src/foundation/log.mjs`.
  "commands/logging.mjs",
  "commands/index.mjs",
];

describe("core/index — the surface", () => {
  it("ships every planned module", () => {
    const missing = PLANNED.filter((rel) => !existsSync(join(ROOT, "src/core", rel)));
    assert.deepEqual(missing, []);
  });

  it("exports the public surface a surface layer needs", () => {
    const expected = [
      "STAGE",
      "openBoard",
      "createCommands",
      "createContext",
      "createRepositories",
      "openDatabase",
      "applyMigrations",
      "assertSchemaCurrent",
      "ensureToken",
      "exportMd",
      // domain, re-exported wholesale
      "ALLOWED_TRANSITIONS",
      "assertTransition",
      "checkDeliveryGate",
      "assertDeliveryGate",
      "normalizeTaskCreate",
      "validateReport",
      "normalizeReportCreate",
      "resolveDictionaryEntry",
      "decideClaim",
      "INVARIANTS",
      "STATUSES",
      "TABLES",
    ];
    const missing = expected.filter((name) => !(name in core));
    assert.deepEqual(missing, [], `missing exports: ${missing.join(", ")}`);
    assert.ok(Object.keys(core).length > 100, `suspiciously few exports: ${Object.keys(core).length}`);
  });

  it("does not leak the dictionary management surface", () => {
    for (const name of Object.keys(core)) {
      assert.equal(
        /^(add|remove|rename|create)(Assignee|Reporter)/.test(name),
        false,
        `${name} must not exist`,
      );
    }
  });

  it("keeps `STAGE` so the M0 scaffold tests stay meaningful", () => {
    assert.equal(core.STAGE, "core");
  });

  it("has no stray modules beyond the planned set", () => {
    const found = listModuleFiles(join(ROOT, "src/core"))
      .map((file) => file.slice(join(ROOT, "src/core").length + 1).replaceAll("\\", "/"))
      .sort();
    const unplanned = found.filter((rel) => !PLANNED.includes(rel));
    assert.deepEqual(unplanned, [], "a module exists that nobody planned or documented");
  });
});
