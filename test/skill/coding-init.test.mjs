/**
 * The coding-init skill's deterministic surface.
 *
 * coding-init is command-only: it turns an approved architecture package into the
 * project scaffold, documents, agent instructions, security toolchain and CI gates.
 * Linus designs the architecture; this skill instantiates it.
 *
 * Run with: node --test test/skill/coding-init.test.mjs
 */

import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, it } from "node:test";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const SKILL = join(ROOT, "skills", "coding-init");
const read = (rel = "SKILL.md") => readFileSync(join(SKILL, rel), "utf8");

describe("coding-init: a command-only system-initialization skill", () => {
  it("opens with its own frontmatter and is command-only", () => {
    const text = read();
    const frontmatter = text.slice(0, text.indexOf("\n---", 4));
    assert.match(frontmatter, /^---\n/);
    assert.match(frontmatter, /\nname: coding-init\n/);
    const description = frontmatter.match(/\ndescription: ([^\n]+)/)?.[1] ?? "";
    assert.ok(description.length >= 20, "the description invites the run");
    assert.match(frontmatter, /\ndisable-model-invocation: true/);
  });

  it("works the seven steps in order and routes every reference", () => {
    const text = read();
    const glance = text.slice(text.indexOf("## Steps at a glance"), text.indexOf("\n## ", text.indexOf("## Steps at a glance") + 1));
    const listed = [...glance.matchAll(/^(\d+)\. /gm)].map((match) => Number(match[1]));
    assert.deepEqual(listed, [1, 2, 3, 4, 5, 6, 7], "the skill lists seven steps");
    for (const rel of [
      "references/scaffold.md",
      "references/project-documents.md",
      "references/agent-instructions.md",
      "references/security-tools.md",
      "references/ci-gates.md",
      "references/release-deploy.md",
      "references/self-check.md",
    ]) {
      assert.ok(text.includes(rel), `SKILL.md routes to ${rel}`);
      assert.ok(existsSync(join(SKILL, rel)), `${rel} exists`);
    }
  });

  it("ships the scaffold, CI template and the security toolchain", () => {
    for (const rel of [
      "scripts/security-tools.mjs",
      "scripts/lib/atomic.mjs",
      "scripts/lib/entry-guard.mjs",
      "assets/security/toolchain.json",
      "assets/security/github/dependency-audit.yml",
      "assets/security/github/secret-scan.yml",
      "assets/security/github/sast.yml",
      "assets/security/github/sbom.yml",
      "assets/ci/github-test.yml",
    ]) {
      assert.ok(existsSync(join(SKILL, rel)), `${rel} ships with coding-init`);
    }
  });

  it("makes the remote push the full-suite and security gate", () => {
    const gates = read("references/ci-gates.md");
    assert.match(gates, /push and pull request/i, "CI runs on a remote push and a pull request");
    assert.match(gates, /full test suite/i, "the full suite runs in CI");
    assert.match(gates, /coverage floor/i, "the coverage floor is CI's");
    assert.match(gates, /security arms/i, "the security arms are CI's");
    assert.match(gates, /ci-success/, "the suite has one aggregate check");
    assert.match(gates, /separate workflows/i, "each security arm is its own check");
    assert.match(gates, /local gate/i, "the local gate stays fast and static");

    const template = read("assets/ci/github-test.yml");
    assert.match(template, /^name: check$/m);
    assert.match(template, /test:coverage/);
    assert.match(template, /ci-success:/);
    assert.match(template, /contains\(needs\.\*\.result, 'failure'\)/);
  });

  it("initializes the documents, baseline and release/deploy paths", () => {
    const docs = read("references/project-documents.md");
    for (const name of ["README.md", "GLOSSARY.md", "CONTRIBUTING.md", "CHANGELOG.md"]) {
      assert.ok(docs.includes(name), `the document set names ${name}`);
    }
    const instructions = read("references/agent-instructions.md");
    assert.match(instructions, /init/i, "the host's init step writes the baseline");
    assert.match(instructions, /task entry/i, "the task entry stays with the install skill");
    const release = read("references/release-deploy.md");
    assert.match(release, /healthcheck/i);
    assert.match(release, /rollback/i);
    assert.match(release, /post-deploy check/i);
  });
});
