/**
 * The local role catalog's pure half — validation, projection and the assignee
 * range. The file's I/O is `role-catalog-file.test.mjs`; the CLI is
 * `test/cli/role.test.mjs`.
 *
 * Run with: node --test
 */

import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
  ROLE_CATALOG_SCHEMA,
  ROLE_RECORD_SCHEMA,
  applyRoleRecord,
  buildRoleCatalog,
  catalogAgentNames,
  catalogHasAssignee,
  catalogRoleNamed,
  mergeDiscoveredCatalog,
  normalizeRoleCatalog,
  normalizeRoleRecordPayload,
  projectRole,
  roleRecordDrift,
  resolveCatalogAssignment,
  sameCatalog,
} from "../../src/foundation/role-catalog.mjs";
import { DomainError, ERROR_CODE } from "../../src/foundation/errors.mjs";

const role = (overrides = {}) => ({
  id: "jobs",
  agent: "Jobs",
  nativeAgent: "jobs",
  title: "Product design",
  summary: "Owns the product brief",
  lanes: ["worker"],
  shapes: ["product brief"],
  responsibilities: ["write the brief"],
  boundaries: ["no implementation"],
  installedOn: ["claude"],
  defaultReviewer: false,
  // Host-only fields the projection must drop.
  skillDir: "/home/tester/.claude/skills/jobs",
  workflow: "/home/tester/.claude/skills/jobs/SKILL.md",
  selfCheck: null,
  reviewerHandoff: null,
  variants: { claude: { skillDir: "/home/tester/.claude/skills/jobs" } },
  ...overrides,
});

const doc = (roles = [role()]) => ({
  schema: ROLE_CATALOG_SCHEMA,
  source: "skills",
  primary_kind: "claude",
  updated_at: "2026-01-01T00:00:00.000Z",
  roles: roles.map(projectRole),
});

describe("role-catalog — validation", () => {
  it("accepts a minimal well-formed document and fills the defaults", () => {
    const result = normalizeRoleCatalog({
      schema: ROLE_CATALOG_SCHEMA,
      source: "skills",
      primary_kind: "claude",
      updated_at: "2026-01-01T00:00:00.000Z",
      roles: [{ id: "worker", agent: "Worker" }],
    });
    assert.equal(result.ok, true);
    assert.equal(result.catalog.source, "skills");
    assert.equal(result.catalog.primary_kind, "claude");
    assert.equal(result.catalog.record, null);
    assert.deepEqual(result.catalog.roles, [
      {
        id: "worker",
        agent: "Worker",
        title: "",
        summary: "",
        lanes: [],
        shapes: [],
        installed_on: [],
        recorded_on: [],
        default_reviewer: false,
      },
    ]);
  });

  it("an empty role list is a valid catalog", () => {
    const result = normalizeRoleCatalog({
      schema: ROLE_CATALOG_SCHEMA,
      source: null,
      primary_kind: null,
      updated_at: null,
      roles: [],
    });
    assert.equal(result.ok, true);
    assert.deepEqual(result.catalog.roles, []);
  });

  it("rejects a wrong or newer schema marker", () => {
    for (const schema of [undefined, "meerkat-role-catalog/2", "meerkat-role"]) {
      const result = normalizeRoleCatalog({ schema, roles: [] });
      assert.equal(result.ok, false);
      assert.equal(result.code, "schema");
    }
  });

  it("rejects an invalid id, a duplicate id and a duplicate agent", () => {
    const badId = normalizeRoleCatalog(doc([role({ id: "../escape" })]));
    assert.equal(badId.ok, false);
    assert.match(badId.message, /not a valid role id/);

    const duplicateId = normalizeRoleCatalog(doc([role(), role({ agent: "Other" })]));
    assert.equal(duplicateId.ok, false);
    assert.match(duplicateId.message, /duplicate role id/);

    const duplicateAgent = normalizeRoleCatalog(doc([role(), role({ id: "jobs-2" })]));
    assert.equal(duplicateAgent.ok, false);
    assert.match(duplicateAgent.message, /duplicate role agent/);
  });

  it("rejects a bad lane, a bad installed kind and a bad boolean", () => {
    const raw = (overrides) => ({
      schema: ROLE_CATALOG_SCHEMA,
      source: "skills",
      primary_kind: "claude",
      updated_at: null,
      roles: [{ id: "jobs", agent: "Jobs", ...overrides }],
    });
    assert.equal(normalizeRoleCatalog(raw({ lanes: ["reviewer", "admin"] })).ok, false);
    assert.equal(normalizeRoleCatalog(raw({ installed_on: ["vim"] })).ok, false);
    assert.equal(normalizeRoleCatalog(raw({ default_reviewer: "yes" })).ok, false);
  });

  it("discards responsibilities and boundaries an older supervisor still sends", () => {
    const result = normalizeRoleCatalog({
      schema: ROLE_CATALOG_SCHEMA,
      source: "skills",
      primary_kind: "claude",
      updated_at: null,
      // The pre-shrink payload: the two prose lists were part of the wire shape.
      roles: [{
        id: "jobs",
        agent: "Jobs",
        responsibilities: ["write the brief"],
        boundaries: ["no implementation"],
      }],
    });
    assert.equal(result.ok, true);
    assert.equal(Object.hasOwn(result.catalog.roles[0], "responsibilities"), false);
    assert.equal(Object.hasOwn(result.catalog.roles[0], "boundaries"), false);
    assert.equal(JSON.stringify(result.catalog.roles[0]).includes("write the brief"), false);
  });

  it("bounds the role count and the text lists", () => {
    const tooMany = normalizeRoleCatalog(
      doc(Array.from({ length: 33 }, (_, index) => role({ id: `r${index}`, agent: `R${index}` }))),
    );
    assert.equal(tooMany.ok, false);
    assert.equal(tooMany.code, "too_many");

    const tooManyShapes = normalizeRoleCatalog(
      doc([role({ shapes: Array.from({ length: 17 }, (_, index) => `shape ${index}`) })]),
    );
    assert.equal(tooManyShapes.ok, false);
    assert.match(tooManyShapes.message, /shapes carries more than 16/);

    const longSummary = normalizeRoleCatalog(doc([role({ summary: "x".repeat(2049) })]));
    assert.equal(longSummary.ok, false);
    assert.match(longSummary.message, /summary is longer than 2048/);
  });
});

describe("role-catalog — projection", () => {
  it("drops host paths, the role contract's prose and everything else undeclared", () => {
    const projected = projectRole(role());
    assert.deepEqual(Object.keys(projected), [
      "id",
      "agent",
      "native_agent",
      "title",
      "summary",
      "lanes",
      "shapes",
      "installed_on",
      "default_reviewer",
    ]);
    // The long-form contract lives in `skills/<id>/role.json`, never in the projection.
    assert.equal(Object.hasOwn(projected, "responsibilities"), false);
    assert.equal(Object.hasOwn(projected, "boundaries"), false);
    assert.equal(JSON.stringify(projected).includes("write the brief"), false);
    assert.equal(projected.skill_dir, undefined);
    assert.equal(JSON.stringify(projected).includes("/home/tester"), false);
  });

  it("sorts roles by id when building a payload", () => {
    const built = buildRoleCatalog({
      roleSet: {
        source: "skills",
        primaryKind: "claude",
        roles: [role({ id: "worker", agent: "Worker" }), role({ id: "jobs", agent: "Jobs" })],
      },
      now: new Date("2026-01-01T00:00:00.000Z"),
    });
    assert.deepEqual(built.roles.map((entry) => entry.id), ["jobs", "worker"]);
    assert.equal(built.updated_at, "2026-01-01T00:00:00.000Z");
  });
});

describe("role-catalog — the assignee range", () => {
  it("matches an agent or a role id, case-insensitively", () => {
    const catalog = doc([role(), role({ id: "reviewer", agent: "Reviewer", lanes: ["reviewer"] })]);
    assert.equal(catalogHasAssignee(catalog, "Jobs"), true);
    assert.equal(catalogHasAssignee(catalog, "jobs"), true);
    assert.equal(catalogHasAssignee(catalog, "  reviewer  "), true);
    assert.equal(catalogHasAssignee(catalog, "Reviewer"), true);
    assert.equal(catalogHasAssignee(catalog, "Nobody"), false);
    assert.equal(catalogHasAssignee(catalog, ""), false);
    assert.equal(catalogHasAssignee(null, "Jobs"), false);
  });

  // ADR 0041 — the range lookup hands back the roster record itself, because
  // the assignment snapshot's platform comes from its `installed_on`.
  it("returns the roster entry the assignee names, or null", () => {
    const catalog = doc([role(), role({ id: "reviewer", agent: "Reviewer", lanes: ["reviewer"] })]);
    assert.equal(catalogRoleNamed(catalog, "jobs").id, "jobs");
    assert.equal(catalogRoleNamed(catalog, "  Reviewer ").id, "reviewer");
    assert.equal(catalogRoleNamed(catalog, "Nobody"), null);
    assert.equal(catalogRoleNamed(null, "Jobs"), null);
  });

  it("lists the agent names in catalog order", () => {
    const catalog = doc([role(), role({ id: "reviewer", agent: "Reviewer", lanes: ["reviewer"] })]);
    assert.deepEqual(catalogAgentNames(catalog), ["Jobs", "Reviewer"]);
    assert.deepEqual(catalogAgentNames(null), []);
  });
});

describe("role-catalog — idempotent comparison", () => {
  it("ignores updated_at and detects a changed role", () => {
    const first = doc();
    const later = { ...first, updated_at: "2026-02-02T00:00:00.000Z" };
    assert.equal(sameCatalog(first, later), true);

    const changed = doc([role({ title: "Renamed" })]);
    assert.equal(sameCatalog(first, changed), false);

    const added = doc([role(), role({ id: "worker", agent: "Worker", lanes: ["worker"] })]);
    assert.equal(sameCatalog(first, added), false);
    assert.equal(sameCatalog(null, null), true);
    assert.equal(sameCatalog(null, first), false);
  });

  it("ignores record metadata but notices an orphan change", () => {
    const first = normalizeRoleCatalog({
      schema: ROLE_CATALOG_SCHEMA,
      source: "skills",
      primary_kind: "claude",
      updated_at: null,
      record: { updated_at: "2026-01-01T00:00:00.000Z", updated_by: "setup", orphans: [] },
      roles: [{ id: "jobs", agent: "Jobs", installed_on: ["claude"], recorded_on: ["claude"] }],
    }).catalog;
    const later = { ...first, record: { ...first.record, updated_at: "2026-02-02T00:00:00.000Z" } };
    assert.equal(sameCatalog(first, later), true);

    const orphaned = {
      ...first,
      record: { ...first.record, orphans: [{ id: "old", agent: "Old", recorded_on: ["codex"] }] },
    };
    assert.equal(sameCatalog(first, orphaned), false);
  });
});

/** A normalized catalog document, the shape every record function consumes. */
function catalogOf(roles, record = null) {
  const result = normalizeRoleCatalog({
    schema: ROLE_CATALOG_SCHEMA,
    source: "skills",
    primary_kind: "claude",
    updated_at: "2026-01-01T00:00:00.000Z",
    ...(record === null ? {} : { record }),
    roles,
  });
  assert.equal(result.ok, true, result.message);
  return result.catalog;
}

const catalogRole = (id, agent, installedOn, recordedOn = null) => ({
  id,
  agent,
  lanes: ["worker"],
  installed_on: installedOn,
  ...(recordedOn === null ? {} : { recorded_on: recordedOn }),
});

describe("role-catalog — the install record", () => {
  it("normalizes recorded_on and filters unknown kinds without rejecting the role", () => {
    const catalog = catalogOf([
      { id: "jobs", agent: "Jobs", installed_on: ["claude"], recorded_on: ["codex", "vim", "codex"] },
    ]);
    assert.deepEqual(catalog.roles[0].recorded_on, ["codex"]);
    assert.deepEqual(catalog.roles[0].installed_on, ["claude"]);
  });

  it("normalizes record metadata, drops empty orphans and keeps the rest", () => {
    const catalog = catalogOf([], {
      updated_at: "2026-01-01T00:00:00.000Z",
      updated_by: "meerkat-setup",
      orphans: [
        { id: "old", agent: "Old", recorded_on: ["codex"] },
        { id: "empty", agent: "Empty", recorded_on: [] },
        { id: "../escape", agent: "Bad", recorded_on: ["claude"] },
      ],
    });
    assert.equal(catalog.record.updated_at, "2026-01-01T00:00:00.000Z");
    assert.equal(catalog.record.updated_by, "meerkat-setup");
    assert.deepEqual(catalog.record.orphans, [{ id: "old", agent: "Old", recorded_on: ["codex"] }]);
  });

  it("a sync preserves the record and moves a vanished role to orphans", () => {
    const existing = catalogOf(
      [
        catalogRole("jobs", "Jobs", ["claude"], ["claude"]),
        catalogRole("old", "Old", ["codex"], ["codex"]),
      ],
      { updated_at: "2026-01-01T00:00:00.000Z", updated_by: "meerkat-setup", orphans: [] },
    );
    const discovered = catalogOf([catalogRole("jobs", "Jobs", ["claude"])]);
    const merged = mergeDiscoveredCatalog({
      discovered,
      existing,
      now: new Date("2026-02-02T00:00:00.000Z"),
    });
    assert.deepEqual(merged.roles[0].recorded_on, ["claude"]);
    assert.deepEqual(merged.record.orphans, [{ id: "old", agent: "Old", recorded_on: ["codex"] }]);
    assert.equal(merged.record.updated_by, "meerkat-setup");
    assert.equal(merged.updated_at, "2026-02-02T00:00:00.000Z");
  });

  it("a sync does not auto-record a newly discovered role", () => {
    const discovered = catalogOf([catalogRole("jobs", "Jobs", ["claude"])]);
    const merged = mergeDiscoveredCatalog({ discovered });
    assert.deepEqual(merged.roles[0].recorded_on, []);
    assert.equal(merged.record, null);
  });

  it("patches one role and leaves the others alone", () => {
    const catalog = catalogOf([
      catalogRole("jobs", "Jobs", ["claude"], ["claude"]),
      catalogRole("linus", "Linus", ["claude"], ["claude"]),
    ]);
    const diskRoles = new Map([
      ["jobs", { ...projectRole(role()), installed_on: ["codex"] }],
    ]);
    const result = applyRoleRecord({
      catalog,
      entries: [{ id: "jobs", recorded_on: ["codex"] }],
      diskRoles,
      now: new Date("2026-02-02T00:00:00.000Z"),
      updatedBy: "meerkat-setup",
    });
    assert.equal(result.changed, true);
    assert.deepEqual(result.unknown, []);
    const jobs = result.catalog.roles.find((entry) => entry.id === "jobs");
    const linus = result.catalog.roles.find((entry) => entry.id === "linus");
    assert.deepEqual(jobs.installed_on, ["codex"]);
    assert.deepEqual(jobs.recorded_on, ["codex"]);
    assert.deepEqual(linus.recorded_on, ["claude"]);
    assert.equal(result.catalog.record.updated_by, "meerkat-setup");
  });

  it("records a role with no disk carrier as an orphan, and forget clears it", () => {
    const catalog = catalogOf([catalogRole("old", "Old", ["codex"], ["codex"])]);
    const moved = applyRoleRecord({
      catalog,
      entries: [{ id: "old", recorded_on: ["codex"] }],
      diskRoles: new Map(),
      updatedBy: "meerkat-setup",
    });
    assert.equal(moved.catalog.roles.length, 0);
    assert.deepEqual(moved.catalog.record.orphans, [{ id: "old", agent: "Old", recorded_on: ["codex"] }]);

    const forgotten = applyRoleRecord({
      catalog: moved.catalog,
      forget: ["old"],
      diskRoles: new Map(),
      updatedBy: "meerkat-setup",
    });
    assert.deepEqual(forgotten.catalog.record.orphans, []);
  });

  it("is idempotent: an unchanged patch keeps the record timestamp", () => {
    const catalog = catalogOf(
      [catalogRole("jobs", "Jobs", ["claude"], ["claude"])],
      { updated_at: "2026-01-01T00:00:00.000Z", updated_by: "meerkat-setup", orphans: [] },
    );
    const diskRoles = new Map([["jobs", { ...projectRole(role()), installed_on: ["claude"] }]]);
    const result = applyRoleRecord({
      catalog,
      entries: [{ id: "jobs", recorded_on: ["claude"] }],
      diskRoles,
      now: new Date("2026-02-02T00:00:00.000Z"),
      updatedBy: "meerkat-setup",
    });
    assert.equal(result.changed, false);
    assert.equal(result.catalog.record.updated_at, "2026-01-01T00:00:00.000Z");
  });

  it("reports in-sync, unrecorded and drift", () => {
    assert.deepEqual(roleRecordDrift({ installed_on: ["claude"], recorded_on: ["claude"] }), {
      state: "in-sync",
      missing: [],
      unrecorded: [],
    });
    assert.deepEqual(roleRecordDrift({ installed_on: ["claude"], recorded_on: [] }), {
      state: "unrecorded",
      missing: [],
      unrecorded: ["claude"],
    });
    assert.deepEqual(roleRecordDrift({ installed_on: ["codex"], recorded_on: ["claude", "codex"] }), {
      state: "drift",
      missing: ["claude"],
      unrecorded: [],
    });
  });

  it("validates the role record payload strictly", () => {
    const ok = normalizeRoleRecordPayload({
      schema: ROLE_RECORD_SCHEMA,
      updated_by: "meerkat-setup",
      roles: [{ id: "jobs", recorded_on: ["claude"] }],
      forget: ["old"],
    });
    assert.equal(ok.ok, true);
    assert.deepEqual(ok.payload.roles, [{ id: "jobs", recorded_on: ["claude"] }]);
    assert.deepEqual(ok.payload.forget, ["old"]);

    assert.equal(normalizeRoleRecordPayload({ schema: "wrong" }).ok, false);
    const badKind = normalizeRoleRecordPayload({
      schema: ROLE_RECORD_SCHEMA,
      roles: [{ id: "jobs", recorded_on: ["vim"] }],
    });
    assert.equal(badKind.ok, false);
    assert.match(badKind.message, /recorded_on/);
    const badId = normalizeRoleRecordPayload({
      schema: ROLE_RECORD_SCHEMA,
      roles: [{ id: "../escape", recorded_on: [] }],
    });
    assert.equal(badId.ok, false);
  });
});

describe("role-catalog — assignment validation and assignee_kind snapshot (ADR 0013 & ADR 0041)", () => {
  const sampleCatalog = {
    roles: [
      { id: "linus", agent: "Linus", lanes: ["worker"], installed_on: ["claude"] },
      { id: "turing", agent: "Turing", lanes: ["worker"], installed_on: ["claude", "codex"] },
      { id: "reviewer", agent: "Reviewer", lanes: ["reviewer"], installed_on: ["codex"], default_reviewer: true },
    ],
  };

  it("validates normal card assignees, honours escapes, and derives single-carrier assignee_kind", () => {
    const single = resolveCatalogAssignment(sampleCatalog, { assignee: "Linus" });
    assert.equal(single.assignee, "Linus");
    assert.equal(single.assigneeKind, "claude");

    const multi = resolveCatalogAssignment(sampleCatalog, { assignee: "Turing" });
    assert.equal(multi.assignee, "Turing");
    assert.equal(multi.assigneeKind, undefined);

    const explicit = resolveCatalogAssignment(sampleCatalog, { assignee: "Linus", assigneeKind: "codex" });
    assert.equal(explicit.assigneeKind, "codex");

    assert.equal(resolveCatalogAssignment(sampleCatalog, { assignee: "Ghost", forceCreate: true }).assignee, "Ghost");
    assert.equal(resolveCatalogAssignment(sampleCatalog, { assignee: "Terry", assigneeKind: "human" }).assigneeKind, "human");
    assert.equal(resolveCatalogAssignment(null, { assignee: "Anyone" }).assignee, "Anyone");

    assert.throws(
      () => resolveCatalogAssignment(sampleCatalog, { assignee: "Ghost" }),
      (err) => err instanceof DomainError && err.code === ERROR_CODE.ASSIGNEE_NOT_IN_CATALOG,
    );
  });

  it("enforces reviewer-lane rules on review cards and falls back to default_reviewer", () => {
    const defaulted = resolveCatalogAssignment(sampleCatalog, { reviewOf: "TP-0001" });
    assert.equal(defaulted.assignee, "Reviewer");
    assert.equal(defaulted.assigneeKind, "codex");

    assert.equal(resolveCatalogAssignment(null, { reviewOf: "TP-0001" }).assignee, "Reviewer");

    assert.throws(
      () => resolveCatalogAssignment(sampleCatalog, { assignee: "Linus", reviewOf: "TP-0001" }),
      (err) => err instanceof DomainError && err.code === ERROR_CODE.ASSIGNEE_NOT_REVIEWER,
    );
    assert.throws(
      () => resolveCatalogAssignment(sampleCatalog, { assignee: "Terry", assigneeKind: "human", reviewOf: "TP-0001" }),
      (err) => err instanceof DomainError && err.code === ERROR_CODE.ASSIGNEE_NOT_REVIEWER,
    );
    assert.throws(
      () => resolveCatalogAssignment(sampleCatalog, { assignee: "Reviewer", forceCreate: true, reviewOf: "TP-0001" }),
      (err) => err instanceof DomainError && err.code === ERROR_CODE.ASSIGNEE_NOT_REVIEWER,
    );
    assert.throws(
      () => resolveCatalogAssignment(sampleCatalog, { assigneeId: "act-1", reviewOf: "TP-0001" }),
      (err) => err instanceof DomainError && err.code === ERROR_CODE.ASSIGNEE_NOT_REVIEWER,
    );
  });
});
