/**
 * The upgrade red lines are written down and anchored to the code (BM-18).
 *
 * `docs/maintenance/install.md` states what an install preserves, what it
 * restarts, and what it removes. Prose drifts; this suite pins the page to the
 * facts the code owns: every name the installer writes or preserves must be
 * named by the page, and every fact the page claims must still exist in the
 * installer. A rename that outdates the page fails here, in the same suite run
 * that renamed it.
 */

import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { join, resolve } from "node:path";
import { dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, it } from "node:test";

import { INSTALL_STATE_FILE, LAUNCHERS } from "../../scripts/install/lib/server-install.mjs";
import { TASKD_LABEL, TASKD_UNIT } from "../../scripts/install/lib/taskd-guard.mjs";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const DOC = join(ROOT, "docs", "maintenance", "install.md");
const README = join(ROOT, "docs", "README.md");

const doc = readFileSync(DOC, "utf8");
const orchestrator = readFileSync(join(ROOT, "scripts", "install", "lib", "orchestrator.mjs"), "utf8");
const skillsLib = readFileSync(join(ROOT, "scripts", "install", "lib", "skills.mjs"), "utf8");

/** Every scheduling unit file the installer renders, launchd + systemd + cron. */
function schedulingUnitNames() {
  const names = [];
  for (const mechanism of ["launchd", "systemd", "cron"]) {
    const dir = join(ROOT, "scripts", "install", "templates", "scheduling", mechanism);
    for (const name of readdirSync(dir)) names.push(name);
  }
  return names.sort();
}

describe("docs/maintenance/install.md — the upgrade red lines are anchored (BM-18)", () => {
  it("exists and is indexed in docs/README.md's maintenance table", () => {
    assert.ok(doc.length > 1000, "the red-lines page is empty");
    assert.match(
      readFileSync(README, "utf8"),
      /maintenance\/install\.md/,
      "docs/README.md must index the red-lines page",
    );
  });

  it("names what an install preserves, even under --force", () => {
    for (const fact of [
      ".env",
      ".data",
      "roles",
      "projects.json",
      "TASKCTL_HUMAN",
      "keepUnlistedEnvKeys",
      "0700",
      "CONFIG_FILE_INSECURE",
    ]) {
      assert.ok(doc.includes(fact), `the page must name the preserved fact: ${fact}`);
    }
    // The claim must still be true: the installer really keeps these.
    assert.match(skillsLib, /OPERATOR_DATA_ENTRIES = Object\.freeze\(\["roles", "projects\.json"\]\)/, "installSkill still spares operator data on --force");
    assert.match(orchestrator, /keepUnlistedEnvKeys/, "the per-kind config still carries unlisted keys across --force");
    assert.match(orchestrator, /chmodSync\(tmp, mode\)/, "stripEnvKey still preserves the file mode");
    assert.match(orchestrator, /already exists/, "seedEnvFile still never overwrites the board .env");
  });

  it("names what restarts on a changed tree, and names every unit", () => {
    assert.ok(doc.includes(TASKD_LABEL), `the page must name the guard label: ${TASKD_LABEL}`);
    assert.ok(doc.includes(TASKD_UNIT), `the page must name the guard unit: ${TASKD_UNIT}`);
    assert.ok(doc.includes(INSTALL_STATE_FILE), `the page must name the digest record: ${INSTALL_STATE_FILE}`);
    for (const unit of schedulingUnitNames()) {
      assert.ok(doc.includes(unit), `the page must name the scheduling unit: ${unit}`);
    }
    for (const launcher of LAUNCHERS) {
      assert.ok(doc.includes(launcher.name), `the page must name the launcher: ${launcher.name}`);
    }
    // The claim must still be true: restart-if-changed and its limits exist.
    assert.match(orchestrator, /restart-if-changed/, "the supervisor restart path still exists");
    assert.match(orchestrator, /--restart-if-changed/, "the taskd guard restart path still exists");
    assert.match(orchestrator, /"events", "hub", "--stop"/, "the hub stop step still exists");
  });

  it("names what an install removes, and the removals still exist", () => {
    assert.ok(doc.includes("MEERKAT_TASKPANEL_PROJECTS_JSON"), "the page must name the one retired key an install strips");
    assert.match(orchestrator, /stripEnvKey\(.*, "MEERKAT_TASKPANEL_PROJECTS_JSON"/, "the retired-key strip still exists in orchestrator.mjs");
    assert.match(skillsLib, /migrateOneLegacySkill/, "the legacy skill migration still exists");
    assert.ok(doc.includes("retireLegacyTeamSkills"), "the page must name the retired team/role skill cleanup");
    assert.match(skillsLib, /retireLegacyTeamSkills/, "the retired team/role skill cleanup still exists in skills.mjs");
  });

  it("names the preflight, the reconciliation and the bundled self-test", () => {
    assert.ok(doc.includes("scripts/install/test.mjs"), "the page must name the bundled self-test");
    assert.ok(doc.includes("port-preflight.mjs"), "the page must name the port preflight helper");
    assert.ok(doc.includes("verifySrcCopy"), "the page must name the server reconciliation");
    assert.ok(doc.includes("verifySkillCopy"), "the page must name the skill reconciliation");
    assert.ok(doc.includes("requireNode"), "the page must name the dependency preflight");
    assert.ok(doc.includes(".gemini/config/skills"), "the page must name the antigravity preflight destination");
    // And the named artifacts exist.
    assert.ok(doc.length > 0);
    assert.match(orchestrator, /portPreflight/, "orchestrator.mjs still calls the port preflight");
    assert.match(skillsLib, /verifySkillCopy/, "skills.mjs still reconciles the skill copy");
  });

  it("records the Multica audit disposition for the port-read-back lesson", () => {
    assert.match(doc, /runtime pointer/i, "the page must record that the serving address is read from the runtime pointer, never derived");
  });
});
