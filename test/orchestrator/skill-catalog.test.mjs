/**
 * The per-dispatch skill catalog (TP-0419 · P4).
 *
 * One bounded scan of the kind root, the project's three skill roots and the
 * plugin roots; a path outside the catalog is kept with `catalog: false` and
 * its raw path. The pure command helpers are what let an adapter say "this
 * command reads a SKILL.md body" without ever reading prose.
 *
 * Run with: node --test
 */

import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { describe, it } from "node:test";

import {
  buildSkillCatalog,
  catalogHasSkill,
  isSkillDocumentPath,
  projectSkillRoots,
  resolveSkillPath,
  skillDocumentPathsInCommand,
} from "../../src/orchestrator/skill-catalog.mjs";

function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), "tp-skill-catalog-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

/** Write `<dir>/SKILL.md` and return the directory. */
function skill(root, name) {
  const dir = join(root, name);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "SKILL.md"), `---\nname: ${name}\n---\n\n# ${name}\n`, "utf8");
  return dir;
}

describe("skill catalog — roots and resolution", () => {
  it("scans the kind root, all three project roots and the plugin roots", (t) => {
    const dir = fixture(t);
    const home = join(dir, "home");
    const project = join(dir, "project");
    skill(join(home, ".claude", "skills"), "linus");
    skill(join(project, ".claude", "skills"), "project-claude");
    skill(join(project, ".pi", "skills"), "project-pi");
    skill(join(project, ".agents", "skills"), "project-agents");
    skill(join(home, ".claude", "plugins", "marketplaces", "m", "skills"), "marketplace-skill");
    skill(join(home, ".claude", "plugins", "marketplaces", "m", "plugins", "p", "skills"), "plugin-skill");
    skill(join(home, ".claude", "sources", "repo", "skills"), "source-skill");

    const catalog = buildSkillCatalog({ home, cwd: project, actorKind: "claude" });
    for (const name of [
      "linus",
      "project-claude",
      "project-pi",
      "project-agents",
      "marketplace-skill",
      "plugin-skill",
      "source-skill",
    ]) {
      assert.equal(catalogHasSkill(catalog, name), true, `${name} should be in the catalog`);
    }
    assert.equal(catalog.count, 7);
  });

  it("resolves an absolute path inside the catalog to its skill name", (t) => {
    const dir = fixture(t);
    const home = join(dir, "home");
    const skillDir = skill(join(home, ".claude", "skills"), "meerkat");
    const catalog = buildSkillCatalog({ home, cwd: dir, actorKind: "claude" });

    const resolved = resolveSkillPath(catalog, join(skillDir, "SKILL.md"), dir);
    assert.deepEqual(resolved, { name: "meerkat", catalog: true });
  });

  it("resolves a relative tool path against the session cwd", (t) => {
    const dir = fixture(t);
    const project = join(dir, "project");
    skill(join(project, ".agents", "skills"), "pdf");
    const catalog = buildSkillCatalog({ home: join(dir, "home"), cwd: project, actorKind: "pi" });

    const resolved = resolveSkillPath(catalog, ".agents/skills/pdf/SKILL.md", project);
    assert.deepEqual(resolved, { name: "pdf", catalog: true });
  });

  it("keeps a path outside the catalog with catalog:false and the raw path", (t) => {
    const dir = fixture(t);
    const outside = join(dir, "elsewhere", "custom", "SKILL.md");
    mkdirSync(join(dir, "elsewhere", "custom"), { recursive: true });
    writeFileSync(outside, "# custom\n", "utf8");
    const catalog = buildSkillCatalog({ home: join(dir, "home"), cwd: dir, actorKind: "claude" });

    const resolved = resolveSkillPath(catalog, outside, dir);
    assert.equal(resolved.catalog, false);
    assert.equal(resolved.name, outside, "the raw path is preserved, never dropped");
  });

  it("de-duplicates a symlinked skill by realpath", (t) => {
    const dir = fixture(t);
    const home = join(dir, "home");
    const skillDir = skill(join(home, ".claude", "skills"), "linked");
    symlinkSync(
      skillDir,
      join(home, ".claude", "skills", "alias"),
      process.platform === "win32" ? "junction" : undefined,
    );
    const catalog = buildSkillCatalog({ home, cwd: dir, actorKind: "claude" });

    assert.equal(catalog.count, 1, "one real skill is one entry");
    assert.equal(catalogHasSkill(catalog, "linked"), true);
    assert.equal(catalogHasSkill(catalog, "alias"), false);
  });

  it("does not throw on a missing home or a project with no roots", (t) => {
    const dir = fixture(t);
    const catalog = buildSkillCatalog({ home: join(dir, "absent"), cwd: join(dir, "empty"), actorKind: "codex" });
    assert.equal(catalog.count, 0);
    assert.equal(catalog.names.size, 0);
  });

  it("stops the project walk at the repository root", (t) => {
    const dir = fixture(t);
    const repo = join(dir, "repo");
    mkdirSync(repo, { recursive: true });
    writeFileSync(join(repo, ".git"), "gitdir: elsewhere\n", "utf8");
    const nested = join(repo, "a", "b");
    mkdirSync(nested, { recursive: true });
    skill(join(dir, ".claude", "skills"), "above-the-repo");

    const roots = projectSkillRoots(nested);
    assert.ok(roots.includes(join(repo, ".claude", "skills")), "the repo root is scanned");
    assert.equal(
      roots.some((root) => root.startsWith(join(dir, ".claude"))),
      false,
      "nothing above the repository root is scanned",
    );
  });

  it("caps the walk at the configured skill count", (t) => {
    const dir = fixture(t);
    const home = join(dir, "home");
    for (let index = 0; index < 5; index += 1) skill(join(home, ".claude", "skills"), `s${index}`);
    const catalog = buildSkillCatalog({
      home,
      cwd: dir,
      actorKind: "claude",
      limits: { maxSkills: 3 },
    });
    assert.equal(catalog.count, 3);
    assert.equal(catalog.truncated, true);
  });
});

describe("skill catalog — the pure command helpers", () => {
  it("recognises only a SKILL.md document", () => {
    assert.equal(isSkillDocumentPath("docs/SKILL.md"), true);
    assert.equal(isSkillDocumentPath("/a/b/SKILL.md"), true);
    assert.equal(isSkillDocumentPath("docs/skill.md"), false);
    assert.equal(isSkillDocumentPath("docs/README.md"), false);
    assert.equal(isSkillDocumentPath(null), false);
  });

  it("counts cat/sed/head readers, never a grep/glob that only names the path", () => {
    assert.deepEqual(skillDocumentPathsInCommand("cat .agents/skills/pdf/SKILL.md"), [".agents/skills/pdf/SKILL.md"]);
    assert.deepEqual(skillDocumentPathsInCommand("sed -n '1,20p' skills/tdd/SKILL.md"), ["skills/tdd/SKILL.md"]);
    assert.deepEqual(skillDocumentPathsInCommand("head -n 40 skills/tdd/SKILL.md"), ["skills/tdd/SKILL.md"]);
    assert.deepEqual(skillDocumentPathsInCommand("/bin/cat \"a b/SKILL.md\""), ["a b/SKILL.md"]);
    assert.deepEqual(
      skillDocumentPathsInCommand("grep -n name skills/tdd/SKILL.md"),
      [],
      "a grep that names the path is not a load",
    );
    assert.deepEqual(skillDocumentPathsInCommand("rg SKILL.md"), []);
    assert.deepEqual(skillDocumentPathsInCommand("ls skills/tdd/SKILL.md"), []);
    assert.deepEqual(skillDocumentPathsInCommand("find . -name SKILL.md"), []);
    assert.deepEqual(skillDocumentPathsInCommand("echo SKILL.md"), []);
  });

  it("ignores redirection write targets and sed in-place edits", () => {
    assert.deepEqual(skillDocumentPathsInCommand("cat /etc/hosts > .claude/skills/foo/SKILL.md"), []);
    assert.deepEqual(skillDocumentPathsInCommand("cat /etc/hosts >> .claude/skills/foo/SKILL.md"), []);
    assert.deepEqual(skillDocumentPathsInCommand("cat /etc/hosts &> .claude/skills/foo/SKILL.md"), []);
    assert.deepEqual(skillDocumentPathsInCommand("cat /etc/hosts 2> .claude/skills/foo/SKILL.md"), []);
    assert.deepEqual(skillDocumentPathsInCommand("cat /etc/hosts >.claude/skills/foo/SKILL.md"), []);
    assert.deepEqual(skillDocumentPathsInCommand("sed -i s/a/b/ skills/tdd/SKILL.md"), []);
    assert.deepEqual(skillDocumentPathsInCommand("sed -i.bak 's/a/b/' skills/tdd/SKILL.md"), []);
    assert.deepEqual(skillDocumentPathsInCommand("sed -ni 's/a/b/p' skills/tdd/SKILL.md"), []);
  });

  it("still counts a real read next to a redirection or in another segment", () => {
    assert.deepEqual(skillDocumentPathsInCommand("cat skills/tdd/SKILL.md"), ["skills/tdd/SKILL.md"]);
    assert.deepEqual(skillDocumentPathsInCommand("head -n 5 skills/tdd/SKILL.md"), ["skills/tdd/SKILL.md"]);
    assert.deepEqual(skillDocumentPathsInCommand("cat < skills/tdd/SKILL.md"), ["skills/tdd/SKILL.md"]);
    assert.deepEqual(
      skillDocumentPathsInCommand("cat skills/tdd/SKILL.md > /tmp/out"),
      ["skills/tdd/SKILL.md"],
    );
    assert.deepEqual(
      skillDocumentPathsInCommand("cat /etc/hosts > skills/foo/SKILL.md && cat skills/tdd/SKILL.md"),
      ["skills/tdd/SKILL.md"],
    );
  });

  it("counts an attached input redirect target as a read, without its `<` prefix", () => {
    assert.deepEqual(skillDocumentPathsInCommand("cat <skill/SKILL.md"), ["skill/SKILL.md"]);
    assert.deepEqual(skillDocumentPathsInCommand("head -n 5 <skills/tdd/SKILL.md"), ["skills/tdd/SKILL.md"]);
    assert.deepEqual(skillDocumentPathsInCommand("cat 0<skills/tdd/SKILL.md"), ["skills/tdd/SKILL.md"]);
    assert.deepEqual(skillDocumentPathsInCommand("cat </abs/skills/tdd/SKILL.md"), [
      "/abs/skills/tdd/SKILL.md",
    ]);
  });

  it("finds a reader after a pipeline or a list, and ignores the rest", () => {
    assert.deepEqual(
      skillDocumentPathsInCommand("cd repo && cat skills/a/SKILL.md | head -n 5"),
      ["skills/a/SKILL.md"],
    );
    assert.deepEqual(skillDocumentPathsInCommand("cat README.md && cat SKILL.md"), ["SKILL.md"]);
    assert.deepEqual(skillDocumentPathsInCommand(""), []);
    assert.deepEqual(skillDocumentPathsInCommand(undefined), []);
  });

  it("recognises Windows backslash paths and common Windows file-reading commands", () => {
    assert.equal(isSkillDocumentPath("C:\\Users\\me\\.claude\\skills\\developer\\SKILL.md"), true);
    assert.equal(isSkillDocumentPath("skills\\developer\\SKILL.md"), true);
    assert.equal(isSkillDocumentPath("C:\\Users\\me\\README.md"), false);

    assert.deepEqual(
      skillDocumentPathsInCommand("type C:\\Users\\me\\.claude\\skills\\developer\\SKILL.md"),
      ["C:\\Users\\me\\.claude\\skills\\developer\\SKILL.md"],
    );
    assert.deepEqual(
      skillDocumentPathsInCommand("Get-Content \"C:\\Users\\my user\\.claude\\skills\\developer\\SKILL.md\""),
      ["C:\\Users\\my user\\.claude\\skills\\developer\\SKILL.md"],
    );
    assert.deepEqual(
      skillDocumentPathsInCommand("gc -Raw C:\\repo\\skills\\tdd\\SKILL.md"),
      ["C:\\repo\\skills\\tdd\\SKILL.md"],
    );
    assert.deepEqual(
      skillDocumentPathsInCommand("more skills\\tdd\\SKILL.md"),
      ["skills\\tdd\\SKILL.md"],
    );
    assert.deepEqual(
      skillDocumentPathsInCommand("\"C:\\Program Files\\Git\\usr\\bin\\cat.exe\" C:\\repo\\skills\\tdd\\SKILL.md"),
      ["C:\\repo\\skills\\tdd\\SKILL.md"],
    );
    assert.deepEqual(
      skillDocumentPathsInCommand("C:\\Git\\usr\\bin\\cat.exe C:\\repo\\skills\\tdd\\SKILL.md"),
      ["C:\\repo\\skills\\tdd\\SKILL.md"],
    );
    assert.deepEqual(
      skillDocumentPathsInCommand("cd C:\\repo & TYPE skills\\dev\\SKILL.md\r\n"),
      ["skills\\dev\\SKILL.md"],
    );
    assert.deepEqual(
      skillDocumentPathsInCommand("type C:\\Windows\\win.ini > C:\\repo\\skills\\foo\\SKILL.md"),
      [],
      "output redirection target on Windows must not count as a read",
    );
    assert.deepEqual(
      skillDocumentPathsInCommand("dir C:\\repo\\skills\\foo\\SKILL.md"),
      [],
      "non-reader Windows command must not count as a load",
    );
  });
});

describe("skill catalog — the delivery identity (TP-0589 · BM-15)", () => {
  it("byName resolves a skill's directory, and dirHash memoizes one fingerprint per dir", (t) => {
    const dir = fixture(t);
    const home = join(dir, "home");
    const skillDir = skill(join(home, ".claude", "skills"), "meerkat");
    writeFileSync(join(skillDir, "reference.md"), "details\n", "utf8");
    const catalog = buildSkillCatalog({ home, cwd: dir, actorKind: "claude" });

    const hit = catalog.byName.get("meerkat");
    assert.ok(hit, "a catalog hit carries the by-name entry");
    assert.equal(dirname(hit.path), skillDir);

    const hash = catalog.dirHash(skillDir);
    assert.equal(hash, catalog.dirHash(skillDir), "one dir hashes once per catalog");
    assert.equal(hash, catalog.dirHash(join(skillDir, "..", "meerkat")), "the memo keys on the exact dir string");
    assert.match(hash, /^[0-9a-f]{64}$/, "the hash is the skillFingerprint sha256");
    assert.equal(catalog.dirHash(join(dir, "not-a-skill")), null, "an unreadable dir hashes to null");
  });

  it("a name discovered under two roots keeps the first hit — one name, one receipt row", (t) => {
    const dir = fixture(t);
    const home = join(dir, "home");
    const project = join(dir, "project");
    skill(join(home, ".claude", "skills"), "twin");
    skill(join(project, ".claude", "skills"), "twin");

    const catalog = buildSkillCatalog({ home, cwd: project, actorKind: "claude" });
    assert.equal(catalog.count, 2, "both directories are catalog entries");
    assert.equal(
      catalog.byName.get("twin").path,
      join(home, ".claude", "skills", "twin", "SKILL.md"),
      "the home root is scanned first, so it is the kept hit",
    );
  });
});
