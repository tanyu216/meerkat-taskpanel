/**
 * Native agent definitions are derived from `role.json`.
 *
 * The installer used to copy static templates; a role edit could leave a stale
 * definition behind. These tests pin the derivation, the per-kind format and the
 * idempotence contract: a re-run changes nothing, and a hand-written file
 * without the generated marker is reported instead of being clobbered.
 *
 * Run with: node --test
 */

import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, it } from "node:test";

import { defaultHomeDir, writeNativeAgents } from "../../scripts/install/lib/native-agents.mjs";

const dirs = [];
function fixture() {
  const dir = mkdtempSync(join(tmpdir(), "tp-native-agents-"));
  dirs.push(dir);
  const repo = join(dir, "repo");
  const role = join(repo, "skills", "jobs");
  mkdirSync(role, { recursive: true });
  writeFileSync(join(role, "SKILL.md"), "---\nname: jobs\n---\n");
  writeFileSync(
    join(role, "role.json"),
    JSON.stringify({
      schema: "meerkat-role",
      id: "jobs",
      agent: "Jobs",
      native_agent: "jobs",
      lanes: ["worker"],
      summary: "Product design",
      description: "Product design and the brief.",
    }),
  );
  return { dir, repo, home: join(dir, "home") };
}

after(() => {
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
});

describe("native agent definitions", () => {
  it("writes a Claude markdown definition from role.json", () => {
    const f = fixture();
    const result = writeNativeAgents({ kind: "claude", home: f.home, repo: f.repo });
    assert.equal(result.written.length, 1);
    const text = readFileSync(join(f.home, ".claude", "agents", "jobs.md"), "utf8");
    assert.match(text, /^---\nname: jobs\n/);
    assert.doesNotMatch(text, /^tools:/m, "a full lane omits the field and inherits every tool");
    assert.doesNotMatch(text, /^disallowedTools:/m);
    assert.match(text, /skills\/jobs\/SKILL\.md/);
  });

  it("gives a reviewer-lane role a read-only tool set", () => {
    const f = fixture();
    const role = join(f.repo, "skills", "reviewer");
    mkdirSync(role, { recursive: true });
    writeFileSync(join(role, "SKILL.md"), "---\nname: reviewer\n---\n");
    writeFileSync(
      join(role, "role.json"),
      JSON.stringify({
        schema: "meerkat-role",
        id: "reviewer",
        agent: "Reviewer",
        native_agent: "reviewer",
        lanes: ["reviewer"],
        description: "Independent review",
      }),
    );
    writeNativeAgents({ kind: "claude", home: f.home, repo: f.repo });
    const text = readFileSync(join(f.home, ".claude", "agents", "reviewer.md"), "utf8");
    assert.match(text, /^disallowedTools: Edit,Write,NotebookEdit$/m);
    assert.doesNotMatch(text, /^tools:/m, "a deny list replaces the allowlist");
  });

  // TP-0146 P2.3: the installer and the session adapters render the same table.
  it("renders each kind's tools from the shared table", () => {
    const f = fixture();
    const reviewer = join(f.repo, "skills", "reviewer");
    mkdirSync(reviewer, { recursive: true });
    writeFileSync(join(reviewer, "SKILL.md"), "---\nname: reviewer\n---\n");
    writeFileSync(
      join(reviewer, "role.json"),
      JSON.stringify({
        schema: "meerkat-role",
        id: "reviewer",
        agent: "Reviewer",
        native_agent: "reviewer",
        lanes: ["reviewer"],
        description: "Independent review",
      }),
    );
    writeNativeAgents({ kind: "claude", home: f.home, repo: f.repo });
    writeNativeAgents({ kind: "pi", home: f.home, repo: f.repo });

    const claudeWorker = readFileSync(join(f.home, ".claude", "agents", "jobs.md"), "utf8");
    const claudeReviewer = readFileSync(join(f.home, ".claude", "agents", "reviewer.md"), "utf8");
    const piWorker = readFileSync(join(f.home, ".pi", "agent", "agents", "jobs.md"), "utf8");
    const piReviewer = readFileSync(join(f.home, ".pi", "agent", "agents", "reviewer.md"), "utf8");

    assert.doesNotMatch(claudeWorker, /^tools:/m, "a Claude worker inherits every tool");
    assert.match(claudeReviewer, /^disallowedTools: Edit,Write,NotebookEdit$/m);
    assert.doesNotMatch(piWorker, /^tools:/m, "a Pi worker inherits its normal builtins");
    assert.match(piReviewer, /^excludeTools: edit,write$/m);
    assert.doesNotMatch(piReviewer, /^tools:/m);
  });

  it("writes TOML for codex and markdown under .pi for pi", () => {
    const f = fixture();
    writeNativeAgents({ kind: "codex", home: f.home, repo: f.repo });
    writeNativeAgents({ kind: "pi", home: f.home, repo: f.repo });
    assert.match(readFileSync(join(f.home, ".codex", "agents", "jobs.toml"), "utf8"), /name = "jobs"/);
    assert.match(
      readFileSync(join(f.home, ".pi", "agent", "agents", "jobs.md"), "utf8"),
      /^---\nname: jobs\n/,
    );
  });

  it("is idempotent: a second run rewrites nothing", () => {
    const f = fixture();
    writeNativeAgents({ kind: "claude", home: f.home, repo: f.repo });
    const result = writeNativeAgents({ kind: "claude", home: f.home, repo: f.repo });
    assert.equal(result.written.length, 0);
    assert.equal(result.unchanged.length, 1);
  });

  it("reports a file it did not generate instead of overwriting it", () => {
    const f = fixture();
    const dir = join(f.home, ".claude", "agents");
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "jobs.md"), "hand-written\n");
    const result = writeNativeAgents({ kind: "claude", home: f.home, repo: f.repo });
    assert.deepEqual(result.conflicts, [join(dir, "jobs.md")]);
    assert.equal(readFileSync(join(dir, "jobs.md"), "utf8"), "hand-written\n");
  });

  it("reports a kind with no native format instead of failing", () => {
    const f = fixture();
    const result = writeNativeAgents({ kind: "openclaw", home: f.home, repo: f.repo });
    assert.equal(result.written.length, 0);
    assert.match(result.skipped[0], /no native agent format/);
  });

  /** A second role, so a role filter has something to leave out. */
  function addReviewer(repo) {
    const role = join(repo, "skills", "reviewer");
    mkdirSync(role, { recursive: true });
    writeFileSync(join(role, "SKILL.md"), "---\nname: reviewer\n---\n");
    writeFileSync(
      join(role, "role.json"),
      JSON.stringify({
        schema: "meerkat-role",
        id: "reviewer",
        agent: "Reviewer",
        native_agent: "reviewer",
        lanes: ["reviewer"],
        description: "Independent review",
      }),
    );
  }

  it("writes only the roles assigned to this kind", () => {
    const f = fixture();
    addReviewer(f.repo);
    const result = writeNativeAgents({
      kind: "claude",
      home: f.home,
      repo: f.repo,
      roles: ["jobs"],
    });
    assert.deepEqual(result.written, [join(f.home, ".claude", "agents", "jobs.md")]);
    assert.equal(existsSync(join(f.home, ".claude", "agents", "reviewer.md")), false);
  });

  it("reports a generated definition for a role this kind no longer carries", () => {
    const f = fixture();
    addReviewer(f.repo);
    writeNativeAgents({ kind: "claude", home: f.home, repo: f.repo });
    const reviewer = join(f.home, ".claude", "agents", "reviewer.md");

    const result = writeNativeAgents({
      kind: "claude",
      home: f.home,
      repo: f.repo,
      roles: ["jobs"],
    });
    assert.deepEqual(result.stale, [reviewer]);
    assert.equal(existsSync(reviewer), true, "stale is reported, never deleted");
  });

  it("an empty role list writes nothing and reports every generated definition stale", () => {
    const f = fixture();
    writeNativeAgents({ kind: "claude", home: f.home, repo: f.repo });
    const jobs = join(f.home, ".claude", "agents", "jobs.md");

    const result = writeNativeAgents({ kind: "claude", home: f.home, repo: f.repo, roles: [] });
    assert.deepEqual(result.written, []);
    assert.deepEqual(result.stale, [jobs]);
    assert.equal(existsSync(jobs), true);
  });

  it("removes retired generated native definitions while preserving user-authored files", () => {
    const f = fixture();
    // Build a repo with only the new developer role (jobs/linus/turing are retired).
    const repo = join(f.home, "new-repo");
    const devDir = join(repo, "skills", "developer");
    mkdirSync(devDir, { recursive: true });
    writeFileSync(join(devDir, "SKILL.md"), "---\nname: developer\n---\n");
    writeFileSync(
      join(devDir, "role.json"),
      JSON.stringify({
        schema: "meerkat-role",
        id: "developer",
        agent: "Developer",
        native_agent: "developer",
        lanes: ["worker"],
        description: "Development",
      }),
    );

    const agentsDir = join(f.home, ".claude", "agents");
    mkdirSync(agentsDir, { recursive: true });
    const generatedLinus = join(agentsDir, "linus.md");
    const customJobs = join(agentsDir, "jobs.md");
    writeFileSync(generatedLinus, "<!-- generated by meerkat-taskpanel install from role.json (linus) -->\n");
    writeFileSync(customJobs, "# My custom user-authored jobs agent\n");

    const result = writeNativeAgents({ kind: "claude", home: f.home, repo });
    assert.deepEqual(result.removed, [generatedLinus]);
    assert.equal(existsSync(generatedLinus), false, "generated retired agent is removed");
    assert.equal(existsSync(customJobs), true, "user-authored file without marker is preserved");
  });

  it("defaultHomeDir falls back from HOME to USERPROFILE and os.homedir()", () => {
    assert.equal(defaultHomeDir({ HOME: "/home/tester", USERPROFILE: "C:\\Users\\tester" }), "/home/tester");
    assert.equal(defaultHomeDir({ USERPROFILE: "C:\\Users\\tester" }), "C:\\Users\\tester");
    assert.equal(defaultHomeDir({}, () => "C:\\Users\\fallback"), "C:\\Users\\fallback");
  });
});
