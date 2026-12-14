/**
 * The four standalone role skills — Developer, Tester, Worker and Reviewer.
 *
 * Each role is a concise, single-file workflow skill (`SKILL.md` + `role.json`),
 * grouped strictly into two lanes:
 *   - `worker`: Developer, Tester, Worker
 *   - `reviewer`: Reviewer (`default_reviewer: true`)
 *
 * Run with: node --test test/skill/roles.test.mjs
 */

import assert from "node:assert/strict";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, it } from "node:test";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const SKILLS = join(ROOT, "skills");
const ROLES = ["developer", "tester", "worker", "reviewer"];
const WORKER_ROLES = ["developer", "tester", "worker"];

const roleDir = (role) => join(SKILLS, role);
const read = (role, rel = "SKILL.md") => readFileSync(join(roleDir(role), rel), "utf8");
const roleJson = (role) => JSON.parse(read(role, "role.json"));

describe("role skills: identity, discovery and model invocation", () => {
  it("discovers exactly the four standard roles and no retired role directories", () => {
    const discovered = readdirSync(SKILLS, { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .map((entry) => entry.name)
      .filter((name) => existsSync(join(SKILLS, name, "role.json")))
      .sort();
    assert.deepEqual(discovered, [...ROLES].sort());
    for (const retired of ["jobs", "linus", "turing", "meerkat-director"]) {
      assert.equal(existsSync(join(SKILLS, retired)), false, `${retired} is retired`);
    }
  });

  it("ships concise SKILL.md and role.json for every role, plus reviewer's security checklist", () => {
    for (const role of ROLES) {
      assert.ok(existsSync(join(roleDir(role), "SKILL.md")), `${role}: SKILL.md must exist`);
      assert.ok(existsSync(join(roleDir(role), "role.json")), `${role}: role.json must exist`);
      assert.ok(read(role).startsWith("---\n"), `${role}: SKILL.md opens with frontmatter`);
      if (role === "reviewer") {
        const refs = readdirSync(join(roleDir(role), "references")).sort();
        assert.deepEqual(
          refs,
          ["security-checklist.md"],
          "reviewer carries only references/security-checklist.md",
        );
      } else {
        assert.equal(existsSync(join(roleDir(role), "references")), false, `${role}: no references/ subtree`);
      }
    }
  });

  it("declares valid meerkat-role identities grouped into Worker and Reviewer lanes", () => {
    const expectedAgents = {
      developer: "Developer",
      tester: "Tester",
      worker: "Worker",
      reviewer: "Reviewer",
    };

    for (const role of ROLES) {
      const identity = roleJson(role);
      assert.equal(identity.schema, "meerkat-role", `${role}: schema marker`);
      assert.equal(identity.id, role, `${role}: id matches directory`);
      assert.equal(identity.agent, expectedAgents[role], `${role}: capitalized agent name`);
      assert.equal(identity.native_agent, role, `${role}: lowercase native_agent`);
      assert.ok(Array.isArray(identity.shapes) && identity.shapes.length > 0, `${role}: shapes`);
      assert.equal(identity.self_check, null, `${role}: self_check is null in single-file layout`);
      assert.equal(identity.reviewer_handoff, null, `${role}: reviewer_handoff is null in single-file layout`);
    }

    for (const role of WORKER_ROLES) {
      assert.deepEqual(roleJson(role).lanes, ["worker"], `${role}: worker lane`);
    }
    const reviewer = roleJson("reviewer");
    assert.deepEqual(reviewer.lanes, ["reviewer"]);
    assert.equal(reviewer.default_reviewer, true);
  });

  it("is model-invocable and its frontmatter is valid YAML", () => {
    const shapeWords = {
      developer: /development|implementation|feature|bug/i,
      tester: /test|verification|regression/i,
      worker: /default|executor|general|outside specialist/i,
      reviewer: /review/i,
    };
    for (const role of ROLES) {
      const text = read(role);
      const frontmatter = text.slice(0, text.indexOf("\n---", 4));
      assert.match(frontmatter, new RegExp(`\\nname: ${role}\\n`), `${role}: frontmatter name`);
      assert.doesNotMatch(
        frontmatter,
        /disable-model-invocation/,
        `${role}: a role is model-invocable, never command-only`,
      );
      const description = frontmatter.match(/\ndescription: ([^\n]+)/)?.[1] ?? "";
      assert.ok(description.length >= 20, `${role}: description is substantial`);
      assert.match(description, shapeWords[role], `${role}: description names its shapes`);
      if (!/^["']/.test(description)) {
        assert.doesNotMatch(description, /: /, `${role}: no unquoted colon-space in YAML frontmatter`);
      }
    }
  });
});

describe("role workflows: concise, workflow-only steps", () => {
  it("defines Developer's five-step workflow without a separate refactor branch", () => {
    const text = read("developer");
    const identity = roleJson("developer");
    assert.match(text, /Read or establish the plan/i);
    assert.match(text, /docs\/tech-spec\.md/);
    assert.match(text, /TDD/i);
    assert.match(text, /Code review/i);
    assert.match(text, /Handoff/i);
    assert.doesNotMatch(text, /\brefactor\b/i, "refactor branch is removed from Developer");
    assert.doesNotMatch(identity.shapes.join("\n"), /\brefactor\b/i, "no refactor shape in role.json");
    assert.doesNotMatch(text, /\btaskctl\b/, "no low-level CLI commands in workflow prose");
  });

  it("defines Tester's streamlined verification workflow", () => {
    const text = read("tester");
    assert.match(text, /test plan/i);
    assert.match(text, /docs\/tech-spec\.md/);
    assert.match(text, /Design and author tests/i);
    assert.match(text, /Execute and verify/i);
    assert.match(text, /Handoff/i);
    assert.doesNotMatch(text, /\btaskctl\b/, "no low-level CLI commands in workflow prose");
  });

  it("defines Worker's streamlined general-executor workflow", () => {
    const text = read("worker");
    assert.match(text, /Read or establish the plan/i);
    assert.match(text, /Execute/i);
    assert.match(text, /Self-check/i);
    assert.match(text, /Handoff/i);
    assert.doesNotMatch(text, /\btaskctl\b/, "no low-level CLI commands in workflow prose");
  });

  it("defines Reviewer's read-only workflow with development, testing, generic and project scenarios", () => {
    const text = read("reviewer");
    assert.match(text, /Development review/i);
    assert.match(text, /Testing review/i);
    assert.match(text, /Generic review/i);
    assert.match(text, /docs\/agents\/review-scenarios\//);
    assert.match(text, /references\/security-checklist\.md/);
    assert.match(text, /VERDICT: APPROVE/);
    assert.match(text, /VERDICT: REJECT/);
    assert.doesNotMatch(text, /product planning|product prototype/i, "removed non-default product scenarios");
    assert.doesNotMatch(text, /\btaskctl\b/, "no low-level CLI commands in workflow prose");
  });

  it("restores the security checklist and makes it mandatory in Reviewer's development review", () => {
    const text = read("reviewer");
    const devStart = text.indexOf("**Development review**");
    const testStart = text.indexOf("**Testing review**");
    assert.ok(devStart >= 0 && testStart > devStart, "Development review section precedes Testing review");
    const devSection = text.slice(devStart, testStart);
    assert.match(devSection, /references\/security-checklist\.md/, "Development review cites security-checklist.md");
    assert.match(devSection, /mandatory|required/i, "Security checklist is explicitly mandatory in Development review");

    const checklist = read("reviewer", "references/security-checklist.md");
    assert.match(checklist, /## Tier 1 — core/);
    for (const id of ["C1", "C2", "C3", "C4", "C5", "C6"]) {
      assert.match(checklist, new RegExp(`\\|\\s*${id}\\s*\\|`), `Tier 1 includes ${id}`);
    }
    assert.match(checklist, /## Tier 2 — OWASP Top 10 \(2025\)/);
    for (const id of ["A01", "A02", "A03", "A04", "A05", "A06", "A07", "A08", "A09", "A10"]) {
      assert.match(checklist, new RegExp(`\\|\\s*${id}\\s*\\|`), `Tier 2 includes ${id}`);
    }
    assert.match(checklist, /## Tier 3 — OWASP ASVS/);
    for (let i = 1; i <= 14; i += 1) {
      assert.match(checklist, new RegExp(`\\|\\s*V${i}\\s*\\|`), `Tier 3 includes V${i}`);
    }
    assert.match(checklist, /## Recording a finding/);
    assert.match(checklist, /REJECT/);
    assert.doesNotMatch(checklist, /\btaskctl\b/, "security checklist stays free of taskctl CLI details");
  });
});

describe("card-session system prompts: one static body per lane", () => {
  it("keeps all worker-lane static prompts identical and the reviewer's distinct", () => {
    const workerPrompts = WORKER_ROLES.map((role) => roleJson(role).system_prompt);
    for (let i = 1; i < workerPrompts.length; i += 1) {
      assert.equal(workerPrompts[i], workerPrompts[0], `${WORKER_ROLES[i]} matches worker-lane static prompt`);
    }
    const reviewerPrompt = roleJson("reviewer").system_prompt;
    assert.notEqual(reviewerPrompt, workerPrompts[0]);
    assert.match(reviewerPrompt, /VERDICT: APPROVE/);
    assert.match(reviewerPrompt, /Step 0/);
  });
});

describe("role skill wording: context, not authority", () => {
  it("is recorded once in the role-layer page", () => {
    const doc = readFileSync(join(ROOT, "docs/roles.md"), "utf8");
    assert.match(doc, /## The skills' wording: context, not authority/);
    assert.match(doc, /Injection is not authorization/i);
  });

  it("keeps capability-grant vocabulary off every discovered role and the chat page", () => {
    const forbidden = /\byou (?:can|are allowed to|have permission to|have access to)\b/i;
    for (const role of ROLES) {
      assert.doesNotMatch(read(role), forbidden, `${role}/SKILL.md uses duties/boundaries, not capability grants`);
      assert.doesNotMatch(read(role, "role.json"), forbidden, `${role}/role.json uses duties/boundaries`);
    }
    assert.doesNotMatch(
      read("reviewer", "references/security-checklist.md"),
      forbidden,
      "reviewer/references/security-checklist.md uses duties/boundaries",
    );
    assert.doesNotMatch(
      readFileSync(join(SKILLS, "meerkat-chat", "SKILL.md"), "utf8"),
      forbidden,
      "meerkat-chat/SKILL.md uses duties/boundaries",
    );
  });
});
