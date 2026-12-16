/**
 * The team-role layer (`src/foundation/roles.mjs`) — discovery by installed skill.
 *
 * A role is a skill: `<kind>/skills/<role>/role.json` carries a schema marker and
 * references that must stay inside the skill directory. The supervisor scans the
 * kinds in preference order and records where each role is installed; discovery
 * is fail-soft, so a malformed skill warns and is skipped rather than wedging a
 * poll or a wake.
 *
 * Decision authority is the director skill's, never a role's and never an
 * explicit roles directory's.
 */

import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import {
  mkdirSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";

import { DIRECTOR_SKILL_NAME } from "../../src/foundation/constants.mjs";
import { createFileLinkOrSkip } from "../helpers/cross-platform.mjs";
import {
  isPathInsideRoot,
  loadRoles,
  renderRoutingTable,
  roleVariant,
  selectRole,
  selectWorkerRole,
  skillFingerprint,
  skillLoadMode,
  supportsInlineSkill,
  supportsSkillOpener,
} from "../../src/foundation/roles.mjs";

/** A temp home with claude/codex/pi/antigravity skill trees. */
function fixture() {
  const base = mkdtempSync(join(tmpdir(), "tp-roles-"));
  const home = join(base, "home");
  const kinds = { claude: ".claude", codex: ".codex", pi: ".agents", antigravity: ".gemini/config" };
  for (const dir of Object.values(kinds)) {
    mkdirSync(join(home, dir, "skills"), { recursive: true });
  }
  const write = (dir, rel, text) => {
    const path = join(dir, rel);
    mkdirSync(join(path, ".."), { recursive: true });
    writeFileSync(path, text, "utf8");
    return path;
  };
  const cleanup = () => rmSync(base, { recursive: true, force: true });
  return { base, home, kinds, write, cleanup };
}

/** A role skill under one kind, with a valid role.json and SKILL.md. */
function writeRole(f, kind, id, overrides = {}) {
  const dir = join(f.home, f.kinds[kind], "skills", id);
  mkdirSync(join(dir, "references"), { recursive: true });
  writeFileSync(join(dir, "SKILL.md"), `# ${id}\n`, "utf8");
  writeFileSync(join(dir, "references", "self-check.md"), "# check\n", "utf8");
  const role = {
    schema: "meerkat-role",
    id,
    agent: id[0].toUpperCase() + id.slice(1),
    native_agent: id,
    lanes: ["worker"],
    title: id,
    summary: `${id} role`,
    shapes: [`${id} work`],
    responsibilities: [],
    boundaries: [],
    self_check: "references/self-check.md",
    ...overrides,
  };
  writeFileSync(join(dir, "role.json"), JSON.stringify(role), "utf8");
  return dir;
}

/** A director skill. The runner discovers it by its `SKILL.md` entry point. */
function writeDirector(f, kind) {
  const dir = join(f.home, f.kinds[kind], "skills", DIRECTOR_SKILL_NAME);
  mkdirSync(join(dir, "references"), { recursive: true });
  writeFileSync(join(dir, "SKILL.md"), "# director\n", "utf8");
  return dir;
}

describe("loadRoles — discovery", () => {
  it("returns no roles for a home with no role skills, without a warning", () => {
    const f = fixture();
    try {
      const result = loadRoles({ home: f.home, primaryKind: "claude" });
      assert.equal(result.ok, true);
      assert.equal(result.source, "skills");
      assert.deepEqual(result.roles, []);
      assert.equal(result.defaultReviewer, null);
      assert.equal(result.routing.text, null);
      assert.deepEqual(result.warnings, []);
    } finally {
      f.cleanup();
    }
  });

  it("discovers a role on one kind and records that platform", () => {
    const f = fixture();
    try {
      writeRole(f, "codex", "turing");
      const result = loadRoles({ home: f.home, primaryKind: "claude" });
      assert.equal(result.roles.length, 1);
      const role = result.roles[0];
      assert.equal(role.id, "turing");
      assert.equal(role.platform, "codex");
      assert.deepEqual(role.installedOn, ["codex"]);
      assert.match(role.workflow, /\.codex[/\\]skills[/\\]turing[/\\]SKILL\.md$/);
    } finally {
      f.cleanup();
    }
  });

  it("prefers the primary kind when a role is installed on several kinds", () => {
    const f = fixture();
    try {
      writeRole(f, "claude", "jobs");
      writeRole(f, "codex", "jobs");
      const result = loadRoles({ home: f.home, primaryKind: "codex" });
      assert.equal(result.roles.length, 1);
      assert.equal(result.roles[0].platform, "codex");
      assert.deepEqual(result.roles[0].installedOn, ["codex", "claude"]);
    } finally {
      f.cleanup();
    }
  });

  it("uses the fixed order when the primary kind does not carry the role", () => {
    const f = fixture();
    try {
      writeRole(f, "codex", "linus");
      writeRole(f, "pi", "linus");
      const result = loadRoles({ home: f.home, primaryKind: "claude" });
      assert.equal(result.roles[0].platform, "codex");
      assert.deepEqual(result.roles[0].installedOn, ["codex", "pi"]);
    } finally {
      f.cleanup();
    }
  });

  it("uses the configured kind order when the primary kind does not carry the role", () => {
    const f = fixture();
    try {
      writeRole(f, "codex", "linus");
      writeRole(f, "pi", "linus");
      const result = loadRoles({
        home: f.home,
        primaryKind: "claude",
        kindOrder: ["pi", "claude", "codex"],
      });
      assert.equal(result.roles[0].platform, "pi");
      assert.deepEqual(result.roles[0].installedOn, ["pi", "codex"]);
    } finally {
      f.cleanup();
    }
  });

  it("appends missing kinds and still discovers a role on an unlisted kind", () => {
    const f = fixture();
    try {
      writeRole(f, "codex", "linus");
      const result = loadRoles({ home: f.home, primaryKind: "claude", kindOrder: ["pi"] });
      assert.equal(result.roles.length, 1);
      assert.equal(result.roles[0].platform, "codex");
      assert.deepEqual(result.roles[0].installedOn, ["codex"]);
    } finally {
      f.cleanup();
    }
  });

  it("falls back to the fixed order for an invalid configured order", () => {
    const f = fixture();
    try {
      writeRole(f, "codex", "linus");
      const result = loadRoles({
        home: f.home,
        primaryKind: "claude",
        kindOrder: ["nope", "claude"],
      });
      assert.equal(result.roles[0].platform, "codex");
      assert.deepEqual(result.roles[0].installedOn, ["codex"]);
    } finally {
      f.cleanup();
    }
  });

  it("keeps each kind's copy so a fallback dispatch points at that copy", () => {
    const f = fixture();
    try {
      writeRole(f, "claude", "jobs");
      writeRole(f, "codex", "jobs");
      const result = loadRoles({ home: f.home, primaryKind: "claude" });
      const role = result.roles[0];
      assert.match(roleVariant(role, "claude").workflow, /\.claude[/\\]skills[/\\]jobs[/\\]SKILL\.md$/);
      assert.match(roleVariant(role, "codex").workflow, /\.codex[/\\]skills[/\\]jobs[/\\]SKILL\.md$/);
      // An unknown kind falls back to the role's own (primary) files.
      assert.equal(roleVariant(role, "pi").workflow, role.workflow);
    } finally {
      f.cleanup();
    }
  });

  it("preserves per-platform nativeAgent and systemPrompt inside variants[kind] across kinds (ADR 0052)", () => {
    const f = fixture();
    try {
      writeRole(f, "claude", "linus", {
        native_agent: "claude-linus",
        system_prompt: "Claude prompt for Linus.",
      });
      writeRole(f, "codex", "linus", {
        native_agent: "codex-linus",
        system_prompt: "Codex prompt for Linus.",
      });
      writeRole(f, "pi", "linus", {
        native_agent: "pi-linus",
      });
      const result = loadRoles({ home: f.home, primaryKind: "claude" });
      assert.equal(result.roles.length, 1);
      assert.deepEqual(result.warnings, []);
      const role = result.roles[0];
      assert.deepEqual(role.installedOn, ["claude", "codex", "pi"]);

      const claude = roleVariant(role, "claude");
      const codex = roleVariant(role, "codex");
      const pi = roleVariant(role, "pi");
      assert.equal(claude.nativeAgent, "claude-linus");
      assert.equal(claude.systemPrompt, "Claude prompt for Linus.");
      assert.equal(codex.nativeAgent, "codex-linus");
      assert.equal(codex.systemPrompt, "Codex prompt for Linus.");
      assert.equal(pi.nativeAgent, "pi-linus");
      assert.equal(pi.systemPrompt, "", "a platform without system_prompt must not inherit the first platform's");

      // Unknown/uninstalled kind falls back to the role's primary defaults.
      const fallback = roleVariant(role, "antigravity");
      assert.equal(fallback.nativeAgent, "claude-linus");
      assert.equal(fallback.systemPrompt, "Claude prompt for Linus.");
    } finally {
      f.cleanup();
    }
  });

  it("discovers all four loop platforms (claude, codex, pi, antigravity) when roles are installed across all of them", () => {
    const f = fixture();
    try {
      for (const kind of ["claude", "codex", "pi", "antigravity"]) {
        writeRole(f, kind, "developer", { agent: "Developer" });
        writeRole(f, kind, "tester", { agent: "Tester" });
        writeRole(f, kind, "worker", { agent: "Worker" });
        writeRole(f, kind, "reviewer", { agent: "Reviewer", lanes: ["reviewer"], default_reviewer: true });
      }
      const result = loadRoles({ home: f.home, primaryKind: "claude" });
      assert.equal(result.ok, true);
      assert.deepEqual(result.warnings, []);
      assert.deepEqual(
        result.roles.map((r) => r.id).sort(),
        ["developer", "reviewer", "tester", "worker"],
      );
      for (const role of result.roles) {
        assert.deepEqual(role.installedOn, ["claude", "codex", "pi", "antigravity"]);
        for (const kind of ["claude", "codex", "pi", "antigravity"]) {
          assert.ok(role.variants[kind]?.workflow, `${role.id} must have a variant for ${kind}`);
        }
      }
    } finally {
      f.cleanup();
    }
  });

  it("an explicit roles directory replaces the scanned set", () => {
    const f = fixture();
    try {
      writeRole(f, "claude", "jobs");
      const explicit = join(f.base, "team", "custom");
      mkdirSync(explicit, { recursive: true });
      writeFileSync(join(explicit, "SKILL.md"), "# custom\n", "utf8");
      writeFileSync(
        join(explicit, "role.json"),
        JSON.stringify({ schema: "meerkat-role", id: "custom", agent: "Custom", shapes: ["x"] }),
        "utf8",
      );
      const result = loadRoles({ home: f.home, primaryKind: "claude", explicitDir: join(f.base, "team") });
      assert.equal(result.source, "explicit");
      assert.deepEqual(result.roles.map((role) => role.id), ["custom"]);
      assert.equal(result.roles[0].platform, "claude");
    } finally {
      f.cleanup();
    }
  });
});

describe("loadRoles — fail-soft validation", () => {
  it("skips a role without the schema marker", () => {
    const f = fixture();
    try {
      writeRole(f, "claude", "jobs", { schema: undefined });
      const result = loadRoles({ home: f.home, primaryKind: "claude" });
      assert.deepEqual(result.roles, []);
      assert.ok(result.warnings.some((warning) => /marker/.test(warning)));
    } finally {
      f.cleanup();
    }
  });

  it("skips malformed JSON and invalid ids without throwing", () => {
    const f = fixture();
    try {
      const broken = join(f.home, ".claude", "skills", "broken");
      mkdirSync(broken, { recursive: true });
      writeFileSync(join(broken, "SKILL.md"), "# broken\n", "utf8");
      writeFileSync(join(broken, "role.json"), "{not json", "utf8");
      writeRole(f, "claude", "bad id");
      const result = loadRoles({ home: f.home, primaryKind: "claude" });
      assert.deepEqual(result.roles, []);
      assert.ok(result.warnings.length >= 2);
    } finally {
      f.cleanup();
    }
  });

  it("refuses a self-check that escapes the skill directory through a symlink", (t) => {
    const f = fixture();
    try {
      const dir = writeRole(f, "claude", "jobs", { self_check: "references/check.md" });
      const outside = join(f.base, "outside.md");
      writeFileSync(outside, "# outside\n", "utf8");
      if (!createFileLinkOrSkip(t, outside, join(dir, "references", "check.md"))) return;
      const result = loadRoles({ home: f.home, primaryKind: "claude" });
      assert.equal(result.roles.length, 1);
      assert.equal(result.roles[0].selfCheck, null);
      assert.ok(result.warnings.some((warning) => /self_check/.test(warning)));
    } finally {
      f.cleanup();
    }
  });

  it("keeps the first role when two skills claim the same agent, and warns", () => {
    const f = fixture();
    try {
      writeRole(f, "claude", "jobs");
      writeRole(f, "claude", "jobs-copy", { id: "jobs-copy", agent: "Jobs" });
      const result = loadRoles({ home: f.home, primaryKind: "claude" });
      assert.deepEqual(result.roles.map((role) => role.id), ["jobs"]);
      assert.ok(result.warnings.some((warning) => /duplicate agent/.test(warning)));
    } finally {
      f.cleanup();
    }
  });

  it("warns and keeps the first copy when two directories in the same kind share role.id", () => {
    const f = fixture();
    try {
      writeRole(f, "claude", "a-linus", {
        id: "linus",
        agent: "Linus",
        native_agent: "first-linus",
        system_prompt: "First copy.",
      });
      writeRole(f, "claude", "b-linus", {
        id: "linus",
        agent: "Linus",
        native_agent: "second-linus",
        system_prompt: "Second copy.",
      });
      const result = loadRoles({ home: f.home, primaryKind: "claude" });
      assert.equal(result.roles.length, 1);
      assert.equal(roleVariant(result.roles[0], "claude").nativeAgent, "first-linus");
      assert.equal(roleVariant(result.roles[0], "claude").systemPrompt, "First copy.");
      assert.ok(result.warnings.some((warning) => /duplicate/i.test(warning)));
    } finally {
      f.cleanup();
    }
  });
});

describe("loadRoles — reviewer handoff", () => {
  const HANDOFF = "references/reviewer-handoff.md";
  /** The reviewer's handoff excerpt, written inside its skill directory. */
  const writeHandoff = (dir) => writeFileSync(join(dir, HANDOFF), "# Reviewer protocol\n", "utf8");
  const warning = (result) => result.warnings.find((line) => /reviewer_handoff|reviewer_prompt/.test(line));

  it("resolves reviewer_handoff to the file it names", () => {
    const f = fixture();
    try {
      const dir = writeRole(f, "claude", "reviewer", { lanes: ["reviewer"], reviewer_handoff: HANDOFF });
      writeHandoff(dir);
      const result = loadRoles({ home: f.home, primaryKind: "claude" });
      assert.equal(result.roles.length, 1);
      assert.match(result.roles[0].reviewerHandoff, /[/\\]references[/\\]reviewer-handoff\.md$/);
      assert.equal(warning(result), undefined);
    } finally {
      f.cleanup();
    }
  });

  it("does not read the retired reviewer_prompt key and warns to rename it", () => {
    const f = fixture();
    try {
      const dir = writeRole(f, "claude", "reviewer", { lanes: ["reviewer"], reviewer_prompt: HANDOFF });
      writeHandoff(dir);
      const result = loadRoles({ home: f.home, primaryKind: "claude" });
      assert.equal(result.roles.length, 1);
      assert.equal(result.roles[0].reviewerHandoff, null);
      assert.match(
        warning(result) ?? "",
        /reviewer_prompt is not read; rename it to reviewer_handoff/,
      );
    } finally {
      f.cleanup();
    }
  });

  it("uses reviewer_handoff when both keys are present, still warning about the old one", () => {
    const f = fixture();
    try {
      const dir = writeRole(f, "claude", "reviewer", {
        lanes: ["reviewer"],
        reviewer_handoff: HANDOFF,
        reviewer_prompt: HANDOFF,
      });
      writeHandoff(dir);
      const result = loadRoles({ home: f.home, primaryKind: "claude" });
      assert.match(result.roles[0].reviewerHandoff, /[/\\]references[/\\]reviewer-handoff\.md$/);
      assert.match(
        warning(result) ?? "",
        /reviewer_prompt is not read; rename it to reviewer_handoff/,
      );
    } finally {
      f.cleanup();
    }
  });

  it("warns when reviewer_handoff is missing or escapes the skill directory", () => {
    const f = fixture();
    try {
      writeRole(f, "claude", "reviewer", {
        lanes: ["reviewer"],
        reviewer_handoff: "references/missing.md",
      });
      const result = loadRoles({ home: f.home, primaryKind: "claude" });
      assert.equal(result.roles[0].reviewerHandoff, null);
      assert.match(warning(result) ?? "", /reviewer_handoff is missing or escapes the skill directory/);
    } finally {
      f.cleanup();
    }
  });
});

describe("roles — selection and routing", () => {
  it("selects by agent or id, respecting the lane", () => {
    const f = fixture();
    try {
      writeRole(f, "claude", "jobs");
      writeRole(f, "claude", "reviewer", { lanes: ["reviewer"], default_reviewer: true });
      const result = loadRoles({ home: f.home, primaryKind: "claude" });
      assert.equal(selectRole(result, "Jobs", "worker")?.id, "jobs");
      assert.equal(selectRole(result, "reviewer", "worker"), null);
    } finally {
      f.cleanup();
    }
  });

  it("selects the worker fallback by id or agent", () => {
    const f = fixture();
    try {
      writeRole(f, "claude", "worker", { agent: "Worker" });
      const result = loadRoles({ home: f.home, primaryKind: "claude" });
      assert.equal(selectWorkerRole(result)?.id, "worker");
    } finally {
      f.cleanup();
    }
  });

  it("generates the routing table from shapes", () => {
    const roles = [
      { agent: "Jobs", shapes: ["brief", "prototype"], workflow: "/s/jobs/SKILL.md" },
      { agent: "Turing", shapes: ["tests"], workflow: "/s/turing/SKILL.md" },
    ];
    const text = renderRoutingTable(roles);
    assert.match(text, /\| brief \| Jobs \|/);
    assert.match(text, /\| prototype \| Jobs \|/);
    assert.match(text, /\| tests \| Turing \|/);
    assert.match(text, /goes to the Worker role/);
  });

  it("keeps reviewer-lane roles out of the work routing table", () => {
    const roles = [
      { agent: "Linus", lanes: ["worker"], shapes: ["implementation"], workflow: "/s/linus/SKILL.md" },
      { agent: "Reviewer", lanes: ["reviewer"], shapes: ["independent review"], workflow: "/s/reviewer/SKILL.md" },
    ];
    const text = renderRoutingTable(roles);
    assert.match(text, /\| implementation \| Linus \|/);
    assert.doesNotMatch(text, /\| independent review \| Reviewer \|/);
    assert.match(text, /Reviewer roles are never routed/);
  });
});

describe("director discovery", () => {
  it("discovers the director skill from the primary kind", () => {
    const f = fixture();
    try {
      const dir = writeDirector(f, "claude");
      const result = loadRoles({ home: f.home, primaryKind: "claude" });
      assert.equal(result.director.kind, "claude");
      assert.equal(result.director.skillDir, dir);
      assert.equal(result.director.exists, true);
    } finally {
      f.cleanup();
    }
  });

  it("finds the director on a non-primary kind", () => {
    const f = fixture();
    try {
      const dir = writeDirector(f, "codex");
      const result = loadRoles({ home: f.home, primaryKind: "claude" });
      assert.equal(result.director.kind, "codex");
      assert.equal(result.director.skillDir, dir);
      assert.equal(result.director.exists, true);
    } finally {
      f.cleanup();
    }
  });

  it("prefers the primary kind when several kinds carry the director", () => {
    const f = fixture();
    try {
      const claudeDir = writeDirector(f, "claude");
      writeDirector(f, "codex");
      const result = loadRoles({ home: f.home, primaryKind: "claude" });
      assert.equal(result.director.kind, "claude");
      assert.equal(result.director.skillDir, claudeDir);
    } finally {
      f.cleanup();
    }
  });

  it("keeps director discovery independent of a role skill or explicit directory", () => {
    const f = fixture();
    try {
      const dir = writeDirector(f, "claude");
      const explicit = join(f.base, "team", "jobs");
      mkdirSync(explicit, { recursive: true });
      writeFileSync(join(explicit, "SKILL.md"), "# custom\n", "utf8");
      writeFileSync(
        join(explicit, "role.json"),
        JSON.stringify({ schema: "meerkat-role", id: "custom", agent: "Custom", shapes: ["x"] }),
        "utf8",
      );
      const result = loadRoles({ home: f.home, primaryKind: "claude", explicitDir: join(f.base, "team") });
      assert.equal(result.director.skillDir, dir);
      assert.equal(result.director.exists, true);
    } finally {
      f.cleanup();
    }
  });

  it("reports an absent director rather than failing when the skill is missing", () => {
    const f = fixture();
    try {
      const result = loadRoles({ home: f.home, primaryKind: "claude" });
      assert.equal(result.director.exists, false);
      assert.equal(result.director.kind, "claude", "the primary kind is the fallback kind");
      assert.equal(result.director.skillDir, join(f.home, ".claude", "skills", DIRECTOR_SKILL_NAME));
    } finally {
      f.cleanup();
    }
  });

  it("reports an absent director when there is no home to scan", () => {
    const result = loadRoles({ primaryKind: "pi" });
    assert.equal(result.director.exists, false);
    assert.equal(result.director.skillDir, null);
    assert.equal(result.director.kind, "pi");
  });
});

describe("skill loading support", () => {
  it("names no host that expands a `/skill` opener, and fails closed", () => {
    // Every kind the loop ships now loads its role skill inside the adapter, so
    // the message-opener list is empty. The predicate stays for the future host
    // that has no injection point.
    assert.equal(supportsSkillOpener("claude"), false);
    assert.equal(supportsSkillOpener("codex"), false);
    assert.equal(supportsSkillOpener("pi"), false);
    assert.equal(supportsSkillOpener(undefined), false);
    assert.equal(supportsSkillOpener(null), false);
  });

  it("loads the skill inside the adapter on every kind", () => {
    assert.equal(supportsInlineSkill("claude"), true);
    assert.equal(supportsInlineSkill("codex"), true);
    assert.equal(supportsInlineSkill("pi"), true);
    assert.equal(supportsInlineSkill("openclaw"), false);
  });

  it("has one mode per kind", () => {
    assert.equal(skillLoadMode("claude"), "inline");
    assert.equal(skillLoadMode("codex"), "inline");
    assert.equal(skillLoadMode("pi"), "inline");
    assert.equal(skillLoadMode("openclaw"), "none");
    assert.equal(skillLoadMode(undefined), "none");
  });
});

describe("role.json — static system prompt", () => {
  it("reads system_prompt as a role-level field", () => {
    const f = fixture();
    try {
      writeRole(f, "claude", "linus", {
        system_prompt: "Read the card first.\nHeartbeat and deliver.",
      });
      const result = loadRoles({ home: f.home, primaryKind: "claude" });
      assert.equal(result.roles[0].systemPrompt, "Read the card first.\nHeartbeat and deliver.");
    } finally {
      f.cleanup();
    }
  });

  it("reads a missing system_prompt as an empty string so an old role.json still loads", () => {
    const f = fixture();
    try {
      writeRole(f, "claude", "linus");
      const result = loadRoles({ home: f.home, primaryKind: "claude" });
      assert.equal(result.roles.length, 1);
      assert.equal(result.roles[0].systemPrompt, "");
      assert.deepEqual(result.warnings, []);
    } finally {
      f.cleanup();
    }
  });

  it("caps system_prompt at the byte limit", () => {
    const f = fixture();
    try {
      writeRole(f, "claude", "linus", { system_prompt: "x".repeat(9000) });
      const role = loadRoles({ home: f.home, primaryKind: "claude" }).roles[0];
      assert.ok(Buffer.byteLength(role.systemPrompt, "utf8") <= 8 * 1024);
      assert.equal(role.systemPrompt.length, 8 * 1024);
    } finally {
      f.cleanup();
    }
  });
});

describe("skill fingerprint", () => {
  it("changes when any installed skill file changes, and is null for a missing directory", () => {
    const f = fixture();
    try {
      const dir = writeDirector(f, "claude", "# policy\n");
      const first = skillFingerprint(dir);
      assert.equal(typeof first, "string");
      assert.equal(skillFingerprint(dir), first, "the fingerprint is stable");
      writeFileSync(join(dir, "references", "core.md"), "# changed\n", "utf8");
      assert.notEqual(skillFingerprint(dir), first, "a changed file changes the fingerprint");
      assert.equal(skillFingerprint(null), null);
      assert.equal(skillFingerprint(join(f.home, "missing")), null);
      assert.equal(skillFingerprint(join(dir, "SKILL.md")), null, "a file is not a skill directory");
    } finally {
      f.cleanup();
    }
  });

  it("hashes files in deterministic UTF-16 code-point order rather than locale order", () => {
    const f = fixture();
    try {
      const dir = join(f.base, "codepoint-skill");
      mkdirSync(dir, { recursive: true });
      // In UTF-16 code-point order: "B.md" (0x42) < "_a.md" (0x5F) < "a.md" (0x61).
      // en-US localeCompare sorts "_a.md", "a.md", "B.md" differently.
      writeFileSync(join(dir, "a.md"), "alpha\n", "utf8");
      writeFileSync(join(dir, "B.md"), "beta\n", "utf8");
      writeFileSync(join(dir, "_a.md"), "under\n", "utf8");

      const expected = createHash("sha256");
      for (const [rel, body] of [
        ["B.md", "beta\n"],
        ["_a.md", "under\n"],
        ["a.md", "alpha\n"],
      ]) {
        expected.update(rel);
        expected.update("\0");
        expected.update(body);
        expected.update("\0");
      }

      assert.equal(skillFingerprint(dir), expected.digest("hex"));
    } finally {
      f.cleanup();
    }
  });

  it("compares resolved role paths case-insensitively on win32/darwin and rejects sibling escapes", () => {
    assert.equal(
      isPathInsideRoot("C:\\Users\\tester\\Skills\\dev", "c:\\users\\tester\\skills\\dev\\SKILL.md", {
        platform: "win32",
      }),
      true,
    );
    assert.equal(
      isPathInsideRoot("C:\\Users\\tester\\Skills\\dev", "C:\\Users\\tester\\Skills\\dev2\\SKILL.md", {
        platform: "win32",
      }),
      false,
    );
    assert.equal(
      isPathInsideRoot("/tmp/Skills/dev", "/tmp/skills/dev/SKILL.md", {
        platform: "darwin",
        sep: "/",
      }),
      true,
    );
    assert.equal(
      isPathInsideRoot("/tmp/Skills/dev", "/tmp/skills/dev/SKILL.md", {
        platform: "linux",
        sep: "/",
      }),
      false,
    );
  });
});
