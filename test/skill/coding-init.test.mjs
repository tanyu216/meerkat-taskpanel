/**
 * The coding-init skill's deterministic surface.
 *
 * coding-init is command-only: it designs (or reads, extends, reconstructs or audits)
 * the system architecture and turns it into the project scaffold (with a Makefile build
 * entry), documents, docs/agents project rules, agent instructions, worktree rules and
 * guard, security toolchain and CI gates.
 *
 * Run with: node --test test/skill/coding-init.test.mjs
 */

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync, statSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, it } from "node:test";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const SKILL = join(ROOT, "skills", "coding-init");
const read = (rel = "SKILL.md") => readFileSync(join(SKILL, rel), "utf8");

describe("coding-init: a command-only project-initialization skill", () => {
  it("opens with its own frontmatter and is command-only", () => {
    const text = read();
    const frontmatter = text.slice(0, text.indexOf("\n---", 4));
    assert.match(frontmatter, /^---\n/);
    assert.match(frontmatter, /\nname: coding-init\n/);
    const description = frontmatter.match(/\ndescription: ([^\n]+)/)?.[1] ?? "";
    assert.ok(description.length >= 20, "the description invites the run");
    assert.match(frontmatter, /\ndisable-model-invocation: true/);
  });

  it("works the nine steps in order and routes every reference", () => {
    const text = read();
    const glance = text.slice(text.indexOf("## Steps at a glance"), text.indexOf("\n## ", text.indexOf("## Steps at a glance") + 1));
    const listed = [...glance.matchAll(/^(\d+)\. /gm)].map((match) => Number(match[1]));
    assert.deepEqual(listed, [1, 2, 3, 4, 5, 6, 7, 8, 9], "the skill lists nine steps");
    for (const rel of [
      "references/architecture.md",
      "references/scaffold.md",
      "references/project-documents.md",
      "references/project-rules.md",
      "references/decision-policy.md",
      "references/matt-pocock.md",
      "references/agent-instructions.md",
      "references/security-tools.md",
      "references/ci-gates.md",
      "references/release-deploy.md",
      "references/branch-worktree-workflow.md",
      "references/self-check.md",
    ]) {
      assert.ok(text.includes(rel), `SKILL.md routes to ${rel}`);
      assert.ok(existsSync(join(SKILL, rel)), `${rel} exists`);
    }
    for (const rel of ["references/evals.md", "evals/evals.json"]) {
      assert.ok(existsSync(join(SKILL, rel)), `${rel} ships`);
    }
  });

  it("lets a later run be scoped to the steps the change touches", () => {
    const text = read();
    assert.match(text, /--only architecture/);
    assert.match(text, /--only project-rules,agent-instructions/);
    assert.match(text, /idempotent/i, "a scoped re-run reports state, it does not restate it");
  });

  it("ships the scaffold, CI template, security toolchain, project-rule assets and the guard", () => {
    for (const rel of [
      "scripts/agent-entry.mjs",
      "scripts/security-tools.mjs",
      "scripts/worktree-init.mjs",
      "scripts/lib/atomic.mjs",
      "scripts/lib/entry-guard.mjs",
      "assets/security/toolchain.json",
      "assets/security/github/dependency-audit.yml",
      "assets/security/github/secret-scan.yml",
      "assets/security/github/sast.yml",
      "assets/security/github/sbom.yml",
      "assets/ci/github-test.yml",
      "assets/ci/gitlab-ci.yml",
      "assets/hooks/pre-commit",
      "assets/hooks/pre-push",
      "assets/hooks/pre-tag",
      "assets/epic-graphs.md",
      "assets/build/Makefile",
      "evals/evals.json",
    ]) {
      assert.ok(existsSync(join(SKILL, rel)), `${rel} ships with coding-init`);
    }
    assert.equal(existsSync(join(ROOT, "skills", "meerkat-setup", "assets", "epic-graphs.md")), false);
    assert.equal(existsSync(join(ROOT, "skills", "meerkat-setup", "scripts", "worktree-init.mjs")), false);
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
    assert.match(gates, /`make check`/, "the local gate has one entry");

    const template = read("assets/ci/github-test.yml");
    assert.match(template, /^name: check$/m);
    assert.match(template, /make test-full/, "the coverage leg is the same target the hooks call");
    assert.match(template, /make check/);
    assert.match(template, /ci-success:/);
    assert.match(template, /contains\(needs\.\*\.result, 'failure'\)/);

    const skill = read();
    const stepSeven = skill.slice(
      skill.indexOf("## 7. Initialize the CI"),
      skill.indexOf("## 8. Record release"),
    );
    assert.match(stepSeven, /ci-success/, "step 7 names the suite's aggregate check");
    assert.match(stepSeven, /every security arm's own check/i, "step 7 requires each arm's check");
    assert.match(stepSeven, /separate workflow/i, "step 7 says the arms are separate workflows");
    assert.doesNotMatch(
      stepSeven,
      /behind one required aggregate check/i,
      "step 7 does not claim one check covers the security arms",
    );
  });

  it("generates a Makefile build entry that delegates", () => {
    const scaffold = read("references/scaffold.md");
    assert.match(scaffold, /Build entry/);
    assert.match(scaffold, /`Makefile`/);
    assert.match(scaffold, /delegates to the stack's own command|Delegate, never reimplement/i);
    assert.match(scaffold, /`make check` is the local gate/);
    assert.match(scaffold, /n\/a — <reason>/, "a platform without make records n/a");
    assert.match(scaffold, /assets\/hooks\//, "the scaffold names the hook templates");

    const makefile = read("assets/build/Makefile");
    for (const target of [
      "install",
      "install-hooks",
      "check",
      "test",
      "test-full",
      "build",
      "run",
      "fmt",
      "release-check",
      "security",
    ]) {
      assert.match(makefile, new RegExp(`^${target}:`, "m"), `the template carries ${target}`);
    }
    assert.match(makefile, /delegates to the\s+stack's own command/);
    assert.match(makefile, /make check/i);
  });

  it("requires the standard to use named constants or enums instead of bare string literals", () => {
    const scaffold = read("references/scaffold.md");
    assert.match(scaffold, /string literal/i, "the scaffold names the bare string literal");
    assert.match(scaffold, /named constant|enum member/i, "the scaffold names the replacement");
    assert.match(scaffold, /docs\/tech-spec\.md/, "the rule lands in the project standard");

    const check = read("references/self-check.md");
    assert.match(
      check,
      /string literal|named constant|enum member/i,
      "the self-check audits the standard's rule",
    );
  });

  it("defines one gate list and three local layers", () => {
    const gates = read("references/ci-gates.md");
    for (const layer of ["pre-commit", "pre-push", "pre-tag"]) {
      assert.match(gates, new RegExp(layer, "i"), `the layers name ${layer}`);
    }
    assert.match(gates, /staged/i, "pre-commit is staged-only");
    assert.match(gates, /`make check`/, "pre-push runs the local gate");
    assert.match(gates, /make release-check/, "a tag push runs the release check");
    assert.match(gates, /the same (?:commands|targets)|same gate list/i, "one gate list");
    assert.match(gates, /--no-verify/, "the escape hatch is named");
    assert.match(gates, /fresh clone|no hooks/i, "a fresh clone has no hooks");
    assert.match(gates, /never only in a hook|CI is the authorit|authoritative gate/i);
  });

  it("maps the hosts and their aggregate checks", () => {
    const gates = read("references/ci-gates.md");
    for (const host of ["GitHub", "GitLab", "Gitea", "Forgejo", "Bitbucket", "Jenkins"]) {
      assert.match(gates, new RegExp(host), `the matrix names ${host}`);
    }
    assert.match(gates, /ci-success/, "GitHub's aggregate is named");
    assert.match(gates, /Pipelines must succeed/i, "GitLab's aggregate is named");
    assert.match(gates, /required builds|required checks|branch protection/i);
    assert.match(gates, /assets\/ci\/gitlab-ci\.yml/, "the GitLab template is routed");
    assert.match(gates, /n\/a — <reason>|n\/a — no CI/i, "a host without CI is recorded, not claimed");
  });

  it("ships hook templates that fail closed and never rewrite", () => {
    const preCommit = read("assets/hooks/pre-commit");
    assert.match(preCommit, /git diff --cached/, "pre-commit reads the staged set");
    assert.match(preCommit, /--no-verify/, "the skip switch is documented");
    assert.doesNotMatch(preCommit, /\bgit add\b/, "a hook never restages a rewrite");
    assert.match(preCommit, /secret/i, "the staged secret scan is named");

    const prePush = read("assets/hooks/pre-push");
    assert.match(prePush, /while read/, "pre-push reads the pushed refs from stdin");
    assert.match(prePush, /make check/);
    assert.match(prePush, /make release-check/);
    assert.match(prePush, /refs\/tags\//, "a tag push takes the release branch");

    const preTag = read("assets/hooks/pre-tag");
    assert.match(preTag, /make release-check/);

    for (const name of ["pre-commit", "pre-push", "pre-tag"]) {
      const path = join(SKILL, "assets", "hooks", name);
      const parsed = spawnSync("sh", ["-n", path], { encoding: "utf8" });
      assert.equal(parsed.status, 0, `${name} parses as sh: ${parsed.stderr}`);
      assert.ok((statSync(path).mode & 0o111) !== 0, `${name} is executable`);
    }
  });

  it("ships a GitLab pipeline for the same gate list", () => {
    const gitlab = read("assets/ci/gitlab-ci.yml");
    assert.match(gitlab, /^stages:/m);
    assert.match(gitlab, /merge_request_event/);
    assert.match(gitlab, /coverage_report/);
    assert.match(gitlab, /make check/);
    assert.match(gitlab, /make test-full/);
    assert.doesNotMatch(gitlab, /ci-success/, "GitLab has no aggregate job");
    assert.doesNotMatch(gitlab, /latest/, "nothing runs from an unpinned latest");
  });

  it("initializes the documents, baseline and release/deploy paths", () => {
    const docs = read("references/project-documents.md");
    for (const name of ["README.md", "GLOSSARY.md", "CONTRIBUTING.md", "CHANGELOG.md"]) {
      assert.ok(docs.includes(name), `the document set names ${name}`);
    }
    const instructions = read("references/agent-instructions.md");
    assert.match(instructions, /init/i, "the host's init step writes the baseline");
    assert.match(instructions, /carry every line it already has/i, "an existing entry is carried forward");
    assert.match(instructions, /docs\/agents\//, "the baseline points at the project rules");
    assert.match(instructions, /review-scenarios\//, "the baseline names the scenario directory");
    assert.match(instructions, /every file in it by name/i, "the baseline names every scenario file");
    assert.match(instructions, /Applies to:/, "the baseline takes each file's Applies to line");
    assert.match(instructions, /agent-entry\.mjs --print/);
    assert.match(instructions, /agent-entry\.mjs --check/);
    assert.match(instructions, /directory is the inventory/i, "the directory pointer replaces a rule inventory");
    assert.match(instructions, /A directory pointer names no files/i, "the pointer names no rule file beside it");
    assert.match(instructions, /docs\/agents\/` directory \(no file list\)/i, "the pointer sits in the Pointers section");
    assert.match(instructions, /Resolve a build target at\s+both levels/i, "a target resolves at the make and manifest levels");
    assert.match(instructions, /the script must exist there/i, "the delegated script name is checked");
    assert.match(instructions, /never write it into the entry/i, "an unresolved command is a blocked row, not entry content");
    assert.match(instructions, /Change and integration policy/i, "the worktree policy is carried, not pointed at");
    assert.match(instructions, /\.worktrees\//, "the entry isolates parallel work under .worktrees/");
    assert.match(
      instructions,
      /branch (&|and) worktree rule in `docs\/agents\/`/,
      "the entry points at the project rule page without naming its file",
    );
    assert.match(instructions, /project map declares\s+the\s+same values/i, "the map is the refs' authority");
    const release = read("references/release-deploy.md");
    assert.match(release, /healthcheck/i);
    assert.match(release, /rollback/i);
    assert.match(release, /post-deploy check/i);
  });

  it("binds the standard to the agent entry before coding", () => {
    const instructions = read("references/agent-instructions.md");
    assert.match(instructions, /docs\/tech-spec\.md/, "the entry points at the standard");
    assert.match(instructions, /before\s+writing code/i, "the entry says when to read the standard");
    assert.match(instructions, /technical standard/i, "the entry names the standard's authority");

    const skill = read();
    assert.match(skill, /before\s+writing code/i, "SKILL.md carries the before-coding rule");
    assert.match(skill, /technical standard/i, "SKILL.md names the standard's authority");

    const scaffold = read("references/scaffold.md");
    assert.match(scaffold, /agent-instruction/i, "the scaffold routes the standard to the entry");
    assert.match(scaffold, /before\s+writing code/i, "the scaffold states the before-coding rule");
    assert.match(scaffold, /technical standard/i, "the scaffold names the standard's authority");

    const check = read("references/self-check.md");
    assert.match(check, /before\s+writing code/i, "C8 audits the before-coding rule");
    assert.match(check, /technical standard/i, "C8 audits the standard's authority");
  });

  it("owns the project rules under docs/agents", () => {
    const skill = read();
    const reference = read("references/project-rules.md");
    for (const name of ["create-card.md", "issue-tracker.md", "triage-labels.md", "domain.md", "epic-graphs.md"]) {
      assert.ok(reference.includes(name), `project-rules.md names ${name}`);
    }
    assert.match(reference, /coding-init is the only writer of project scenarios/i);
    assert.match(reference, /references\/scenarios\/README\.md/, "the installed scenario manual is named");
    assert.match(reference, /No \(recommended\)/, "the gate defaults to skip");
    assert.match(reference, /only for a type the user selected/i, "only selected types are written");
    assert.match(reference, /the user's answers only/i, "the file records answers, not a template");
    assert.match(reference, /augments the reviewer's built-in floors and never weakens/i);
    assert.match(reference, /## Checks/, "the template names its checks");
    assert.match(reference, /## Blocks APPROVE/, "the template names the blocking list");
    assert.match(reference, /<project>\.md/, "a project-wide file is named after the project");
    assert.match(reference, /no project default/i, "acceptance has no project default");
    assert.match(reference, /outside the roles is outside the board/i, "the card scope has a rule");
    assert.match(reference, /references\/scenarios\/create\.md/, "the default manual is named");
    assert.match(reference, /copies differ/i, "a multi-kind divergence is surfaced");
    assert.match(reference, /only their answers/i, "the page records choices, not a copy");
    assert.match(reference, /earlier (?:run|setup)/i, "an existing project's pair is migrated");
    assert.doesNotMatch(reference, /card-scope\.md/, "card scope is not a separate document");
    assert.match(skill, /assets\/epic-graphs\.md/, "the bundled default template is named");
    const asset = read("assets/epic-graphs.md");
    for (const graph of ["dev-verify", "requirement"]) {
      assert.match(asset, new RegExp(`^## ${graph}$`, "m"), `the default template carries ${graph}`);
    }
    for (const stage of ["design", "test-design", "test-exec", "product-acceptance"]) {
      assert.match(asset, new RegExp(`### stage ${stage}`), `requirement carries the ${stage} stage`);
    }
    assert.match(asset, /^Epic mode: auto$/m, "the default template carries the epic mode");
  });

  it("keeps the director policy a pointer, never a copy", () => {
    const skill = read();
    const reference = read("references/decision-policy.md");
    assert.match(skill, /docs\/agents\/decision-policy\.md/);
    assert.match(skill, /never copy/i, "the policy is a pointer");
    assert.match(reference, /E1[–-]E5/);
    assert.match(reference, /only the items the user changed/i, "only changed items are written");
    assert.match(reference, /never the full default table|never a wholesale copy/i);
    assert.match(reference, /never copy the installed/i, "the installed policy is not copied");
    assert.match(reference, /director decides/i, "the director is the default decider");
    assert.match(reference, /unsure/i, "the human takes an unsure matter");
    assert.match(reference, /always human/i, "a project can make an item always human");
    assert.match(reference, /always director/i, "a project can make an item always director");
    assert.doesNotMatch(reference, /references\/core\.md/, "no dangling pointer to retired meerkat-director/references/core.md");
  });

  it("owns the branch and worktree workflow, the project map and the guard", () => {
    const skill = read();
    const reference = read("references/branch-worktree-workflow.md");
    assert.match(skill, /docs\/agents\/branch-worktree-workflow\.md/);
    assert.match(skill, /taskctl project map set/);
    assert.match(skill, /branch (&|and) worktree workflow/i, "the step is named for branches as well as worktrees");
    assert.match(reference, /release line/i, "the protected release line is stated");
    assert.match(
      reference,
      /`CHANGELOG\.md`[\s\S]{0,160}release branch[\s\S]{0,160}never on (the )?(integration|`dev`)/i,
      "the changelog is written on the release branch and never on the integration branch",
    );
    assert.match(
      read("references/agent-instructions.md"),
      /`CHANGELOG\.md`[\s\S]{0,160}release branch/i,
      "the entry carries the changelog rule",
    );
    assert.match(reference, /taskctl project map set/);
    assert.match(reference, /never hand-edit\s+`projects\.json`/, "the map is the only writer");
    assert.match(reference, /Ask which branch cards start from/, "the ref is a human decision");
    assert.match(reference, /branch --show-current/, "the current branch is the default");
    assert.match(reference, /never the default/i, "an undeclared rule is not the default");
    assert.match(reference, /Development work only/, "the step is gated on development work");
    assert.match(
      reference,
      /Default: a non-development project does not get branch management/,
      "no branches are the non-development default",
    );
    assert.match(
      read("references/self-check.md"),
      /non-development project/i,
      "C14 accepts a project without a branch workflow",
    );
    assert.match(skill, /development work/i, "step 9 asks whether the cards are development work");
    assert.match(reference, /Install it last/i, "the guard is written last");
    assert.match(reference, /worktree-init\.mjs/, "the bundled writer is named");
    assert.match(reference, /--dry-run/, "the writer is previewed");
    assert.match(reference, /`written`\s*\/\s*`unchanged`\s*\/\s*`skipped`\s*\/\s*`conflict`/);
    assert.match(reference, /Codex/, "the Codex trust step is named");
    assert.match(reference, /\/hooks/, "the trust happens in /hooks");
    assert.match(reference, /from `\.worktrees\/<slug>`/i, "a mid-run arming has a path");
    assert.match(
      reference,
      /An earlier run's page name[\s\S]{0,600}`git mv`/i,
      "an earlier run's page is moved with git mv",
    );
    assert.match(
      reference,
      /Both names[\s\S]{0,200}conflict/i,
      "both page names are reported as a conflict, not merged",
    );
    assert.match(
      reference,
      /rewrite every reference to the former path[\s\S]{0,200}CONTRIBUTING\.md/i,
      "the project's pointers to the former path are rewritten",
    );
    const selfCheck = read("references/self-check.md");
    assert.match(
      selfCheck,
      /the refs\s+the entry states equal the declared map values/i,
      "the self-check closes the entry-vs-map ref drift",
    );
    assert.match(
      selfCheck,
      /`CHANGELOG\.md`[\s\S]{0,160}release branch/i,
      "the self-check closes the changelog rule",
    );
    assert.match(reference, /Off switch/i);
    assert.match(reference, /never add this wiring to the installer|only initialization point/i);
    assert.match(reference, /worktree-scope\.json/, "the scope file is named");
    assert.match(reference, /"enforce"/, "the scope file's enforce switch is shown");
    assert.match(reference, /free/, "the free paths are named");
    assert.match(reference, /before the rules page/i, "the scope file is written before the page");
    assert.match(selfCheck, /worktree-scope\.json/, "the self-check verifies the scope file");
    assert.match(
      selfCheck,
      /`docs\/agents\/worktrees\.md`[\s\S]{0,200}conflict/i,
      "the self-check closes the former page name",
    );
    assert.match(skill, /worktree-scope\.json/, "the step writes the scope file");
    assert.match(
      skill,
      /earlier run's `docs\/agents\/worktrees\.md`[\s\S]{0,160}conflict/i,
      "step 9 names the page migration",
    );
  });

  it("records the project type in step 1 and consumes it in steps 3, 5 and 9", () => {
    const skill = read();
    const step1 = skill.slice(skill.indexOf("## 1. Design or read the system architecture"), skill.indexOf("## 2. "));
    assert.match(step1, /Record the project type/i, "step 1 records the type");
    assert.match(step1, /development[\s\S]{0,200}non-development/i, "step 1 names both kinds");
    assert.match(step1, /references\/architecture\.md/, "step 1 routes to the architecture reference");
    assert.match(step1, /never\s+inferred from the card scope/i, "card scope is not the source");
    assert.match(step1, /ask (?:the human )?once/i, "a missing fact is one question");
    assert.match(
      step1,
      /Steps 3, 5 and 9[\s\S]{0,200}C7, C8 and C14/i,
      "one record feeds every consumer, including the self-check",
    );

    const step3 = skill.slice(skill.indexOf("## 3. Initialize the project documents"), skill.indexOf("## 4. "));
    assert.match(step3, /non-development/i, "step 3 consumes the record");
    const step5 = skill.slice(skill.indexOf("## 5. Initialize the agent instructions"), skill.indexOf("## 6. "));
    assert.match(step5, /non-development/i, "step 5 consumes the record");
    const step9 = skill.slice(skill.indexOf("## 9. Initialize the branch"), skill.indexOf("## Boundaries"));
    assert.match(step9, /recorded in step 1/i, "step 9 reads step 1's record");
    assert.match(step9, /self-check\.md` in full/i, "the self-check always runs in full");
    assert.match(step9, /n\/a — non-development project/i, "C14 is n/a, not skipped");
    assert.match(
      step9,
      /never\s+run `scripts\/worktree-init\.mjs`/i,
      "the non-development path never runs the guard installer",
    );
  });

  it("designs the system architecture surface before scaffolding", () => {
    const arch = read("references/architecture.md");
    const agentInstructions = read("references/agent-instructions.md");
    const scaffold = read("references/scaffold.md");

    assert.match(arch, /system architecture design/i, "the flow is architecture design");
    assert.match(arch, /feature or module design/i, "the flow says what it is not");
    assert.match(arch, /foundation decision/i, "the inclusion test is a foundation decision");

    assert.match(arch, /design stance/i, "the design principles are a stance, not a slogan");
    for (const principle of [
      "simple|simplicity",
      "reliab",
      "efficien",
      "elegan",
      "over-?engineer",
      "high cohesion",
      "low coupling",
    ]) {
      assert.match(arch, new RegExp(principle, "i"), `the design stance covers ${principle}`);
    }
    assert.match(arch, /boundary is not traded for speed/i, "the sixth principle has its conflict rule");
    assert.match(
      agentInstructions,
      /Design principles[\s\S]{0,400}every agent/i,
      "the agent-instruction baseline carries the principles",
    );

    assert.match(arch, /domain-driven design|DDD/i, "the style decision names DDD");
    assert.match(arch, /bounded context/i, "the style decision names bounded contexts");

    assert.match(arch, /RESTful/, "the API default is RESTful");
    assert.match(arch, /envelope/i, "the API contract designs one envelope");
    for (const key of ["code", "message", "data", "errors"]) {
      assert.match(arch, new RegExp(`"${key}"`), `the envelope carries ${key}`);
    }
    assert.match(arch, /pagination/i, "collections define pagination");
    assert.match(arch, /hot.?reload/i, "the configuration surface defines reload");
    assert.match(
      arch,
      /configuration (or|versus|vs\.?) constant/i,
      "the configuration surface separates deployment configuration from code constants",
    );
    assert.match(arch, /closed set/i, "an enumeration is a closed set");
    assert.match(arch, /unknown[- ]value/i, "an enumeration records its unknown-value policy");
    assert.match(arch, /constants? and enumerations?/i, "the standard carries constants and enumerations");
    assert.match(arch, /directory tree|directory structure/i, "the tree is planned");
    assert.match(arch, /one logging module/i, "logging is one module, not console calls");
    assert.match(arch, /key flows?[^\n]*\binfo\b/i, "key flows must log at info");
    assert.match(arch, /exceptions?[^\n]*\berror\b/i, "exceptions must log at error");
    assert.match(scaffold, /^\| Logging \|/m, "the scaffold checklist carries a logging row");
    assert.match(
      scaffold,
      /^\| Constants and enumerations \|/m,
      "the scaffold checklist carries a constants and enumerations row",
    );

    const design = arch.slice(arch.indexOf("### 3."), arch.indexOf("### 4."));
    assert.match(design, /^#### Observability$/m, "observability has its own design section");
    assert.match(design, /^#### Security boundaries$/m, "security boundaries have their own design section");
    assert.match(design, /enforcement point/i, "every rule names its enforcement point");
    assert.match(design, /docs\/tech-spec\.md/, "Step 3 completes the technical specification");

    const selfCheckStep = arch.slice(arch.indexOf("### 4."), arch.indexOf("### 5."));
    assert.match(selfCheckStep, /- \*\*A1\.\*\*/, "Step 4 carries the A1..A20 architecture checklist");
    const ids = [...selfCheckStep.matchAll(/^- \*\*([AR])(\d+)\.\*\*/gm)].map((m) => [m[1], Number(m[2])]);
    const seen = new Set();
    for (const [prefix, number] of ids) {
      const key = `${prefix}${number}`;
      assert.ok(!seen.has(key), `architecture self-check ID ${key} is unique`);
      seen.add(key);
    }
    for (const [prefix, expectedCount] of [["A", 20], ["R", 6]]) {
      const numbers = ids.filter(([p]) => p === prefix).map(([, n]) => n).sort((a, b) => a - b);
      assert.equal(numbers.length, expectedCount, `${prefix} carries ${expectedCount} items`);
      assert.deepEqual(numbers, numbers.map((_, i) => i + 1), `${prefix} IDs are contiguous`);
    }
  });

  it("supports read, create, extend, reconstruct and conformance-audit modes in architecture.md", () => {
    const arch = read("references/architecture.md");
    const selfCheck = read("references/self-check.md");

    assert.match(arch, /^## Run modes$/m, "the flow names its run modes");
    for (const mode of ["read", "create", "extend", "reconstruct", "conformance audit"]) {
      assert.match(arch, new RegExp(mode, "i"), `the run modes cover ${mode}`);
    }
    assert.match(arch, /reconstructed — <evidence>/, "a reconstruction records its evidence");
    assert.match(arch, /not recorded — review question/, "an unsettled decision stays open");
    assert.match(arch, /blast radius/i, "an exposure-widening default records its blast radius");
    assert.match(arch, /worst-case path that blocks/i, "observability names the blocking path");
    assert.match(arch, /upgrade path/i, "a squashed baseline records its upgrade path");
    assert.match(arch, /one rule names one enforcement point/i, "granularity counts enforcement points");
    assert.match(arch, /two enforcement points/i, "an invariant with two homes stays one rule");
    assert.match(arch, /URL or query string/i, "a credential in a URL is a finding");
    assert.match(arch, /E5 pending/i, "a reconstruction records E5 pending");
    assert.match(arch, /not run — <reason>/, "an unexecuted gate is recorded");
    assert.match(arch, /only by an observed exit code/i, "an audit never claims a gate");

    const step2 = arch.slice(arch.indexOf("### 2."), arch.indexOf("### 3."));
    assert.match(step2, /Create[^.]*chooses and records/i, "Create chooses the stack");
    assert.match(step2, /Extend[^.]*foundation gap/i, "Extend catches a missing stack table");

    assert.match(selfCheck, /C1\. Architecture foundation\./, "C1 audits the architecture foundation");
    assert.match(selfCheck, /references\/architecture\.md/, "C1 points at references/architecture.md");
    assert.ok(Buffer.byteLength(arch, "utf8") < 60 * 1024, "architecture.md stays under 60 KiB");
    assert.ok(arch.split("\n").length <= 300, "architecture.md stays under 300 lines");
  });

  it("carries the non-development variant into CONTRIBUTING and the agent entry", () => {
    const docs = read("references/project-documents.md");
    assert.match(docs, /non-development/i, "the document step knows the variant");
    assert.match(docs, /cards run without branches/i);
    assert.match(docs, /n\/a — <reason>/, "the branch content is recorded n/a with a reason");

    const instructions = read("references/agent-instructions.md");
    assert.match(instructions, /non-development/i, "the entry step knows the variant");
    assert.match(instructions, /cards run without branches/i);
    assert.match(instructions, /step 1/i, "the entry takes the record, it does not decide it");
  });

  it("runs the self-check in full for a non-development project", () => {
    const check = read("references/self-check.md");
    assert.match(check, /no row is skipped/i, "a row is n/a, never skipped");
    assert.match(check, /C7\.[\s\S]{0,500}cards\s+run\s+without branches/i, "C7 audits CONTRIBUTING");
    assert.match(check, /C8\.[\s\S]{0,500}cards\s+run\s+without branches/i, "C8 audits the entry");
    assert.match(check, /C14\.[\s\S]{0,400}non-development project/i, "C14 is n/a for a non-development project");
    assert.match(check, /n\/a — <reason>/i, "the disposition carries a reason");
  });

  it("gates the branch page on step 1's record", () => {
    const reference = read("references/branch-worktree-workflow.md");
    assert.match(reference, /Development work only/, "the page states its scope");
    assert.match(reference, /step 1/i, "the page reads step 1's record");
    assert.match(reference, /non-development[\s\S]{0,300}stop/i, "a non-development project stops before the page");
    assert.doesNotMatch(reference, /card-scope step recorded/i, "the type is not inferred from card scope");
  });

  it("keeps the six internally consistent rules the audit named", () => {
    const instructions = read("references/agent-instructions.md");
    assert.doesNotMatch(
      instructions,
      /docs\/agents\/[a-z0-9-]+\.md/,
      "§6 names no rule file beside the directory pointer",
    );
    assert.match(
      instructions,
      /`n\/a — no release line`/,
      "§6 records n/a for a project with no release line",
    );

    const check = read("references/self-check.md");
    assert.match(check, /`n\/a — no release line`/, "C14 records the same n/a");
    const c5 = check.slice(check.indexOf("- **C5."), check.indexOf("- **C6."));
    const c10 = check.slice(check.indexOf("- **C10."), check.indexOf("- **C11."));
    const c15 = check.slice(check.indexOf("- **C15."), check.indexOf("## Delivery"));
    assert.match(
      c10,
      /ci-success[\s\S]{0,120}every security arm's own check/i,
      "C10 states the same required checks as step 7",
    );
    assert.match(c5, /n\/a — <reason>/, "C5 allows the build entry's n/a");
    assert.match(c15, /n\/a — <reason>/, "C15 allows the same n/a when make or hooks are absent");

    const scaffold = read("references/scaffold.md");
    const scaffoldDone = scaffold.slice(scaffold.indexOf("## Done when"));
    assert.match(scaffoldDone, /n\/a — <reason>/, "the scaffold's Done when accepts the same n/a");

    const skill = read();
    const stepTwo = skill.slice(skill.indexOf("## 2. Scaffold"), skill.indexOf("## 3. Initialize"));
    assert.match(stepTwo, /make check` resolves, or/, "step 2 accepts a stack without make");

    const rules = read("references/project-rules.md");
    assert.match(
      rules,
      /documents it owns[\s\S]{0,160}optional and skippable/i,
      "optionality is scoped to the documents this step owns",
    );
    assert.match(rules, /Step 9's, not this step's/, "the branch page is step 9's, not this step's");

    const docs = read("references/project-documents.md");
    assert.match(docs, /`CONTRIBUTING\.md`\*\*[^\n]*steps a person executes/i, "CONTRIBUTING carries human steps");
    assert.match(docs, /points at the branch & worktree rule page/i, "CONTRIBUTING points at the rule page");
    assert.doesNotMatch(
      docs,
      /the ref a change starts from and the ref acceptance lands into/,
      "the refs are not restated beside the pointer",
    );
  });

  it("keeps the eval prompts parseable and trigger coding-init", () => {
    const evals = JSON.parse(read("evals/evals.json"));
    assert.equal(evals.skill_name, "coding-init");
    assert.equal(evals.evals.length, 9);
    for (const entry of evals.evals) {
      assert.equal(typeof entry.prompt, "string");
      assert.ok(entry.prompt.length > 20, `eval ${entry.id}: prompt`);
      assert.ok(Array.isArray(entry.assertions) && entry.assertions.length > 0, `eval ${entry.id}: assertions`);
      assert.match(entry.prompt, /\/coding-init/, `eval ${entry.id}: the prompt names the command`);
    }
    const names = new Set(evals.evals.map((entry) => entry.name));
    for (const name of [
      "project-card-scope",
      "project-review-scenarios",
      "worktree-rules-and-guard",
      "existing-tracker",
      "makefile-build-entry",
      "project-rules-entry",
      "branch-default",
      "non-development-no-branches",
      "system-architecture-design",
    ]) {
      assert.ok(names.has(name), `eval ${name} must exist`);
    }
    const archEval = evals.evals.find((entry) => entry.name === "system-architecture-design");
    for (const pattern of [/docs\/architecture\.md/, /docs\/tech-spec\.md/, /ADR/i, /E5/]) {
      assert.ok(
        archEval.assertions.some((line) => pattern.test(line)),
        `eval 9 covers ${pattern}`,
      );
    }
    const nonDevEval = evals.evals.find((entry) => entry.name === "non-development-no-branches");
    for (const pattern of [
      /step 1/i,
      /architecture/i,
      /cards run without branches/i,
      /CONTRIBUTING\.md/i,
      /self-check/i,
      /n\/a/i,
      /worktree-init\.mjs/,
    ]) {
      assert.ok(
        nonDevEval.assertions.some((line) => pattern.test(line)),
        `eval 8 covers ${pattern}`,
      );
    }
    const worktreeEval = evals.evals.find((entry) => entry.name === "worktree-rules-and-guard");
    assert.ok(
      worktreeEval.assertions.some((line) => /`CHANGELOG\.md`[\s\S]*release branch/i.test(line)),
      "the worktree eval covers the release-line changelog rule",
    );
    assert.ok(
      worktreeEval.assertions.some((line) => /worktree-scope\.json/i.test(line)),
      "the worktree eval covers the scope file",
    );
    const index = read("references/evals.md");
    assert.match(index, /## 1\. Project card scope/);
    assert.match(index, /## 6\. Project rules entry/);
    assert.match(index, /## 7\. Branch default/);
    assert.match(index, /## 8\. Non-development project/);
    assert.match(index, /## 9\. System architecture design/);
    assert.match(index, /meerkat-setup/, "the index points at the other skill's eval set");
  });
});
