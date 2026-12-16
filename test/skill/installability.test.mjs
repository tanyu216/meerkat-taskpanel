/**
 * Installed skills must stay self-contained.
 *
 * A skill is copied into an agent home; this repository's design record is not.
 * A reference from a skill to a repository-only design page therefore dangles
 * after installation, and a skill that treats that page as its authority breaks
 * the documentation layers in `docs/README.md`.
 *
 * Target-project documents are allowed: every project a role runs in supplies
 * its own `docs/tech-spec.md`, `docs/architecture.md`, `docs/adr/`,
 * `docs/agents/`, `docs/ops/`, `CLAUDE.md`, `AGENTS.md` and `GLOSSARY.md`.
 *
 * `docs/agents/` and `docs/ops/` are project-discovery surfaces, not denied
 * prefixes. This repository's maintainer-only files inside them are denied by
 * exact filename.
 *
 * Run with: node --test
 */

import assert from "node:assert/strict";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, it } from "node:test";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const SKILLS = join(ROOT, "skills");

/**
 * Pages and project docs that exist only in the Meerkat source repository,
 * never in a target project's install. `docs/agents/` and `docs/ops/` are
 * project-discovery surfaces; `docs/maintenance/` is entirely repository-only,
 * so it is denied as a prefix.
 */
const REPOSITORY_ONLY = [
  "docs/scheduling.md",
  "docs/lifecycle.md",
  "docs/acceptance.md",
  "docs/sla.md",
  "docs/projects.md",
  "docs/access.md",
  "docs/events.md",
  "docs/evolutions.md",
  "docs/roles.md",
  "docs/im-integration.md",
  "docs/README.md",
  "docs/maintenance/",
  "docs/ops/install.md",
  "docs/ops/observability.md",
  "docs/ops/publishing.md",
  "docs/ops/crash-contract.md",
  "ARCHITECTURE.md",
];

const SCANNED = new Set([".md", ".json", ".mjs", ".sh", ".yml", ".yaml"]);

function findRepositoryOnlyRefs(text) {
  return REPOSITORY_ONLY.filter((name) => text.includes(name));
}

function filesUnder(dir) {
  const out = [];
  for (const entry of readdirSync(dir)) {
    const path = join(dir, entry);
    if (statSync(path).isDirectory()) out.push(...filesUnder(path));
    else if (SCANNED.has(path.slice(path.lastIndexOf(".")))) out.push(path);
  }
  return out;
}

describe("installed skills: self-contained references", () => {
  it("does not cite a page only the Meerkat source repository has", () => {
    const hits = [];
    for (const file of filesUnder(SKILLS)) {
      const text = readFileSync(file, "utf8");
      for (const name of findRepositoryOnlyRefs(text)) {
        hits.push(`${relative(ROOT, file)}: ${name}`);
      }
    }
    assert.deepEqual(
      hits,
      [],
      "an installed skill points at a page only the Meerkat source repository has; " +
        "state the rule in the skill or point at an installed artifact instead",
    );
  });

  it("separates project documents from repository-only pages", () => {
    for (const allowed of [
      "docs/agents/issue-tracker.md",
      "docs/agents/issue-tracer.md",
      "docs/agents/domain.md",
      "docs/agents/triage-labels.md",
      "docs/tech-spec.md",
      "docs/architecture.md",
      "docs/adr/0001-architecture-style.md",
      "docs/agents/decision-policy.md",
      "docs/agents/create-card.md",
      "Discover docs/agents/ and docs/ops/",
    ]) {
      assert.deepEqual(findRepositoryOnlyRefs(allowed), [], `${allowed} is a project document`);
    }

    assert.deepEqual(findRepositoryOnlyRefs("docs/maintenance/development.md"), [
      "docs/maintenance/",
    ]);
    assert.deepEqual(findRepositoryOnlyRefs("docs/scheduling.md"), ["docs/scheduling.md"]);
    assert.deepEqual(findRepositoryOnlyRefs("docs/ops/install.md"), ["docs/ops/install.md"]);
  });

  it("uses the runtime-neutral call form for the meerkat-cli board skill", () => {
    // Codex and pi have no `Skill` tool: their skills are reached by
    // `$name`, `/skill:name` or a read, and the Claude worker/reviewer lanes do
    // not carry the tool either. The shared call is therefore "Call the
    // `meerkat-cli` board skill …", never a Claude mechanism name.
    const old = [];
    const claudeOnly = [];
    let canonical = 0;
    for (const file of filesUnder(SKILLS)) {
      const text = readFileSync(file, "utf8");
      const rel = relative(ROOT, file);
      if (/through the `meerkat-cli` board skill/i.test(text)) old.push(rel);
      if (/\bLoad it before the first write\b/i.test(text)) old.push(rel);
      if (/Skill tool/.test(text)) claudeOnly.push(rel);
      canonical += (text.match(/call the `meerkat-cli` board skill/gi) ?? []).length;
    }
    assert.deepEqual(old, [], "the old call-through wording is gone");
    assert.deepEqual(claudeOnly, [], "a shipped skill names a Claude-only tool");
    assert.ok(canonical >= 1, "the canonical call form is used where board calls are mentioned");
  });

  it("keeps every role's prose inside its own skill tree", () => {
    // Roles are installed per kind; a path into a sibling role dangles on a kind
    // that installed only this one. The board and director are named, not pathed.
    const roles = ["developer", "tester", "reviewer", "worker"];
    const foreign = roles.map((role) => `skills/${role}/`);
    for (const role of roles) {
      for (const file of filesUnder(join(SKILLS, role))) {
        const text = readFileSync(file, "utf8");
        for (const path of foreign) {
          if (path === `skills/${role}/`) continue;
          assert.ok(!text.includes(path), `${relative(ROOT, file)} points into ${path}`);
        }
      }
    }
  });

  it("keeps the decision policy out of a role's tree", () => {
    // The director's policy is the director lane's input. A role raises a
    // question and holds; its prose names neither the policy file nor its path,
    // and it does not route the question to a decider by name.
    for (const role of ["developer", "tester", "reviewer", "worker"]) {
      for (const file of filesUnder(join(SKILLS, role))) {
        const text = readFileSync(file, "utf8");
        const rel = relative(ROOT, file);
        assert.doesNotMatch(
          text,
          /(?:meerkat-)?director\/references\/|references\/core\.md|references\/rounds\.md/,
          `${rel} points at another skill's references`,
        );
        assert.doesNotMatch(
          text,
          /question to the director|route (?:it|a [^.]*?) to the director/i,
          `${rel} routes a question to a named decider`,
        );
      }
    }
  });

  it("keeps the role scaffold's question path board-mediated", () => {
    const surfaces = [
      ["role template", join(SKILLS, "meerkat-setup", "assets", "role-template", "SKILL.md")],
      ["role template identity", join(SKILLS, "meerkat-setup", "assets", "role-template", "role.json")],
      ["scaffold", join(SKILLS, "meerkat-setup", "scripts", "scaffold-role.mjs")],
    ];
    for (const [name, file] of surfaces) {
      const text = readFileSync(file, "utf8");
      assert.doesNotMatch(
        text,
        /references\/core\.md|route it to the director|question to the director/i,
        `${name}: the question path is board-mediated`,
      );
    }
    assert.match(readFileSync(surfaces[0][1], "utf8"), /## Craft/, "the template ships the craft clause");
    assert.match(readFileSync(surfaces[2][1], "utf8"), /## Craft/, "the scaffold generates the craft clause");
  });

  it("scans YAML assets as well as prose and code", () => {
    assert.ok(SCANNED.has(".yml"));
    assert.ok(SCANNED.has(".yaml"));
    const scanned = filesUnder(SKILLS).map((file) => relative(ROOT, file));
    assert.ok(scanned.includes("skills/coding-init/assets/security/github/sbom.yml"));
  });

  it("contains no retired role names in meerkat-cli or meerkat-chat", () => {
    const retired = /\b(linus|jobs|turing|meerkat-director)\b/i;
    const hits = [];
    for (const skill of ["meerkat-cli", "meerkat-chat"]) {
      for (const file of filesUnder(join(SKILLS, skill))) {
        const text = readFileSync(file, "utf8");
        const match = retired.exec(text);
        if (match !== null) hits.push(`${relative(ROOT, file)}: ${match[0]}`);
      }
    }
    assert.deepEqual(hits, [], "retired role names must not remain in meerkat-cli or meerkat-chat");
  });
});
