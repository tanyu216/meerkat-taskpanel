/**
 * The cross-file seams between the role skills, the board skill and the director skill.
 *
 * Run with: node --test test/skill/team-roles.test.mjs
 */

import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, it } from "node:test";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const read = (rel) => readFileSync(join(ROOT, rel), "utf8");

describe("team roles: the cross-file seams", () => {
  it("keeps the board skill's claim and handoff contract intact", () => {
    const boardSkill = read("skills/meerkat-cli/SKILL.md");
    assert.match(boardSkill, /already claimed by the loop/i);
    assert.match(boardSkill, /stage_handoff=required/);
    assert.match(boardSkill, /meta\.review_gate/);
    assert.doesNotMatch(boardSkill, /design_stage|product_change/, "the research markers left the generic layer");
    assert.match(
      read("skills/meerkat-cli/references/lifecycle/review.md"),
      /the loop already claimed it/i,
    );
  });

  it("keeps retired skills removed and the new four roles + director present", () => {
    for (const retired of ["jobs", "linus", "turing", "meerkat-director"]) {
      assert.equal(existsSync(join(ROOT, "skills", retired)), false, `${retired} is removed`);
    }
    for (const active of ["developer", "tester", "worker", "reviewer", "director"]) {
      assert.ok(existsSync(join(ROOT, "skills", active, "SKILL.md")), `${active}/SKILL.md exists`);
    }
  });

  it("keeps role skills workflow-only without low-level CLI command spelling", () => {
    for (const role of ["developer", "tester", "worker", "reviewer", "director"]) {
      const text = read(`skills/${role}/SKILL.md`);
      assert.doesNotMatch(text, /\btaskctl\b/, `${role}/SKILL.md stays workflow-only (no taskctl CLI details)`);
      if (role === "reviewer") {
        assert.ok(
          existsSync(join(ROOT, "skills", role, "references", "security-checklist.md")),
          "reviewer carries references/security-checklist.md",
        );
      } else {
        assert.equal(
          existsSync(join(ROOT, "skills", role, "references")),
          false,
          `${role} has no fragmented references/ subtree`,
        );
      }
    }
  });

  it("aligns the director decision ladder with the worker-lane boundaries", () => {
    const director = read("skills/director/SKILL.md");
    assert.match(director, /worker\s+→\s+director\s+→\s+human/);
    assert.match(director, /E1/);
    assert.match(director, /E5/);

    for (const role of ["developer", "tester", "worker"]) {
      const text = read(`skills/${role}/SKILL.md`);
      assert.match(text, /question/i, `${role} raises unauthorized changes as a question`);
      assert.match(text, /in_review/i, `${role} stops at delivery (in_review)`);
    }
  });

  it("aligns reviewer's default scenarios with development, testing, generic and project extensions", () => {
    const reviewer = read("skills/reviewer/SKILL.md");
    assert.match(reviewer, /Development review/i);
    assert.match(reviewer, /Testing review/i);
    assert.match(reviewer, /Generic review/i);
    assert.match(reviewer, /docs\/agents\/review-scenarios\//);
    assert.match(reviewer, /VERDICT: APPROVE/);
    assert.match(reviewer, /VERDICT: REJECT/);
  });
});
