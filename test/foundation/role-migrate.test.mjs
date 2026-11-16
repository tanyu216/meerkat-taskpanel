/**
 * `role-migrate.mjs` — moving one role skill between agent platforms.
 *
 * Installation location is the routing, so a move is a copy plus, only on an
 * explicit confirmation, a deletion of the source skill and the generated
 * native definition that belongs to it. These tests pin the safety rules: never
 * delete without `confirmRemove`, never touch a role that was not named, never
 * delete an unmarked native file, and never overwrite a differing target
 * without `force`.
 *
 * Run with: node --test
 */

import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, it } from "node:test";

import { NATIVE_AGENT_MARKER, nativeAgentPath } from "../../src/foundation/agent-paths.mjs";
import { carryingKinds, migrateRole, roleSkillDir } from "../../src/foundation/role-migrate.mjs";

const dirs = [];
function fixture() {
  const home = mkdtempSync(join(tmpdir(), "tp-role-migrate-"));
  dirs.push(home);
  return home;
}

function writeRole(home, agentDir, dirName, id = dirName, extra = {}) {
  const skill = join(home, agentDir, "skills", dirName);
  mkdirSync(skill, { recursive: true });
  writeFileSync(
    join(skill, "role.json"),
    JSON.stringify({ schema: "meerkat-role", id, agent: id, native_agent: id, lanes: ["worker"], ...extra }),
  );
  writeFileSync(join(skill, "SKILL.md"), `# ${id}\n${extra.body ?? ""}`);
  return skill;
}

function writeNative(home, kind, name, id, marked = true) {
  const path = nativeAgentPath(home, kind, name);
  mkdirSync(join(path, ".."), { recursive: true });
  writeFileSync(path, marked ? `# ${NATIVE_AGENT_MARKER} (${id})\n` : "# hand written by the operator\n");
  return path;
}

after(() => {
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
});

describe("role-migrate", () => {
  it("copies the named role to the target kind and keeps the source by default", () => {
    const home = fixture();
    writeRole(home, ".claude", "turing");
    const report = migrateRole({ home, id: "turing", to: "codex" });
    assert.equal(report.ok, true, report.error ?? "");
    assert.equal(existsSync(join(home, ".codex", "skills", "turing", "SKILL.md")), true);
    assert.notEqual(roleSkillDir(home, "claude", "turing"), null, "the source is kept");
    assert.equal(report.kept, true);
    assert.deepEqual(carryingKinds(home, "turing"), ["claude", "codex"]);
  });

  it("requires --from when more than one kind carries the role", () => {
    const home = fixture();
    writeRole(home, ".claude", "turing");
    writeRole(home, ".codex", "turing");
    const ambiguous = migrateRole({ home, id: "turing", to: "pi" });
    assert.equal(ambiguous.ok, false);
    assert.match(ambiguous.error, /--from/);
    assert.equal(existsSync(join(home, ".agents", "skills", "turing")), false);

    const explicit = migrateRole({ home, id: "turing", to: "pi", from: "claude" });
    assert.equal(explicit.ok, true, explicit.error ?? "");
    assert.equal(existsSync(join(home, ".agents", "skills", "turing")), true);
  });

  it("removes the source skill and the marked native definition with confirmRemove", () => {
    const home = fixture();
    writeRole(home, ".claude", "turing");
    const native = writeNative(home, "claude", "turing", "turing");

    const report = migrateRole({ home, id: "turing", to: "codex", confirmRemove: true });
    assert.equal(report.ok, true, report.error ?? "");
    assert.notEqual(roleSkillDir(home, "codex", "turing"), null);
    assert.equal(existsSync(join(home, ".claude", "skills", "turing")), false);
    assert.equal(existsSync(native), false);
    assert.equal(report.nativeRemoved, native);
    assert.deepEqual(carryingKinds(home, "turing"), ["codex"]);
  });

  it("never removes an unmarked native definition", () => {
    const home = fixture();
    writeRole(home, ".claude", "turing");
    const native = writeNative(home, "claude", "turing", "turing", false);

    const report = migrateRole({ home, id: "turing", to: "codex", confirmRemove: true });
    assert.equal(report.ok, true, report.error ?? "");
    assert.equal(existsSync(native), true, "an operator file is kept");
    assert.equal(report.nativeKept, native);
    assert.match(report.warnings.join("\n"), /native definition.*not generated/i);
  });

  it("a dry run never copies, removes or prunes", () => {
    const home = fixture();
    writeRole(home, ".claude", "turing");
    const native = writeNative(home, "claude", "turing", "turing");

    const report = migrateRole({ home, id: "turing", to: "codex", dryRun: true, confirmRemove: true });
    assert.equal(report.ok, true, report.error ?? "");
    assert.equal(existsSync(join(home, ".codex", "skills", "turing")), false);
    assert.equal(existsSync(join(home, ".claude", "skills", "turing")), true);
    assert.equal(existsSync(native), true);
    assert.equal(report.removed, null);
    assert.equal(report.nativeRemoved, null);
  });

  it("reports an identical target as unchanged", () => {
    const home = fixture();
    writeRole(home, ".claude", "turing");
    writeRole(home, ".codex", "turing");
    const report = migrateRole({ home, id: "turing", to: "codex", from: "claude" });
    assert.equal(report.ok, true, report.error ?? "");
    assert.equal(report.changed.length, 0);
    assert.equal(report.unchanged.length, 1);
  });

  it("refuses a differing target without force and replaces it with force", () => {
    const home = fixture();
    writeRole(home, ".claude", "turing", "turing", { body: "source\n" });
    writeRole(home, ".codex", "turing", "turing", { body: "different\n" });

    const refused = migrateRole({ home, id: "turing", to: "codex", from: "claude" });
    assert.equal(refused.ok, false);
    assert.match(refused.error, /target differs/);
    assert.match(readFileSync(join(home, ".codex", "skills", "turing", "SKILL.md"), "utf8"), /different/);

    const replaced = migrateRole({ home, id: "turing", to: "codex", from: "claude", force: true });
    assert.equal(replaced.ok, true, replaced.error ?? "");
    assert.match(readFileSync(join(home, ".codex", "skills", "turing", "SKILL.md"), "utf8"), /source/);
  });

  it("resolves the role by role.json id, not by directory name", () => {
    const home = fixture();
    writeRole(home, ".claude", "turing-skill", "turing");
    assert.deepEqual(carryingKinds(home, "turing"), ["claude"]);
    const report = migrateRole({ home, id: "turing", to: "codex" });
    assert.equal(report.ok, true, report.error ?? "");
    assert.notEqual(roleSkillDir(home, "codex", "turing"), null);
    assert.equal(existsSync(join(home, ".codex", "skills", "turing", "role.json")), true);
  });

  it("prunes the codex native definition and knows the pi path", () => {
    const home = fixture();
    writeRole(home, ".codex", "turing");
    const native = writeNative(home, "codex", "turing", "turing");

    const report = migrateRole({ home, id: "turing", to: "pi", from: "codex", confirmRemove: true });
    assert.equal(report.ok, true, report.error ?? "");
    assert.equal(existsSync(native), false);
    assert.equal(report.nativeRemoved, native);
    assert.equal(nativeAgentPath(home, "pi", "turing"), join(home, ".pi", "agent", "agents", "turing.md"));
  });

  it("treats a same-kind move as unchanged", () => {
    const home = fixture();
    writeRole(home, ".claude", "turing");
    const report = migrateRole({ home, id: "turing", to: "claude" });
    assert.equal(report.ok, true, report.error ?? "");
    assert.equal(report.changed.length, 0);
    assert.equal(report.removed, null);
  });

  it("reports an unknown role and an unknown kind instead of throwing", () => {
    const home = fixture();
    writeRole(home, ".claude", "turing");
    assert.match(migrateRole({ home, id: "ghost", to: "codex" }).error, /no kind carries/);
    assert.match(migrateRole({ home, id: "turing", to: "openclaw" }).error, /unknown target kind/);
    assert.match(migrateRole({ home, id: "turing", to: "codex", from: "pi" }).error, /not installed on pi/);
  });
});
