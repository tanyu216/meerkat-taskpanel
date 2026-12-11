/**
 * M0 scaffold smoke / contract tests.
 *
 * These assert the engineering scaffold is real and importable: manifests parse, the
 * skill is a single source of truth kept in sync, the CLI stub behaves, and the
 * repository-level guard files are present. No business logic is exercised — there is
 * none yet.
 *
 * Run with: node --test
 */

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdir, mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import { existsSync, readFileSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import test, { after, describe, it } from "node:test";

import { MANIFESTS, validateManifests } from "../scripts/verify/manifests.mjs";
import { validateSkills } from "../scripts/verify/skill.mjs";
import { VERSION } from "../src/foundation/constants.mjs";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");

/** Temp dirs created by these tests, removed in the `after` hook. */
const tempDirs = [];

async function makeTempDir(prefix = "meerkat-taskpanel-test-") {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

after(async () => {
  for (const dir of tempDirs) {
    await rm(dir, { recursive: true, force: true });
  }
});

/**
 * Every directory named `skills` under `rootDir`, repository-relative and sorted.
 * Skips the trees that are output rather than content (`dist/`, `node_modules/`, `.git/`)
 * and the runtime directories that can hold a copy of this checkout (`.worktrees/`,
 * `.meerkat/`).
 *
 * @param {string} dir
 * @param {string} [rel]
 * @returns {Promise<string[]>}
 */
async function skillDirsUnder(dir, rel = "") {
  const out = [];
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    // `.worktrees/` holds parallel-task checkouts *inside* this checkout (CLAUDE.md
    // Branch & worktree workflow). It is gitignored, so nothing under it can be a
    // committed skill copy — but the walk would otherwise find
    // `.worktrees/<lane>/skills` and read it as one, reding this gate for as long as
    // any lane is running.
    //
    // `.meerkat/` is the loop's per-card process directory (CLAUDE.md Repository layout),
    // likewise gitignored. A reviewer's reproduction script extracts the delivered commit
    // under `.meerkat/<id>/scratch/parent/`, so the walk would find that clone's `skills/`
    // and red the guard above for as long as the scratch exists — while nothing under a
    // runtime directory can be a committed skill copy.
    if (
      entry.name === ".git" ||
      entry.name === ".worktrees" ||
      entry.name === ".meerkat" ||
      entry.name === "node_modules" ||
      entry.name === "dist"
    ) {
      continue;
    }
    const child = rel === "" ? entry.name : `${rel}/${entry.name}`;
    if (entry.name === "skills") out.push(child);
    out.push(...(await skillDirsUnder(join(dir, entry.name), child)));
  }
  return out.sort();
}

describe("plugin manifests", () => {
  it("the board, Pi and marketplace manifests parse and carry required keys", async () => {
    // Two board manifests (the repository-root board plugin and the Pi package) + the
    // marketplace. Codex has no manifest of its own: it installs the same `./` bundle as
    // Claude Code through the repository-root marketplace.
    assert.equal(MANIFESTS.length, 3);

    const report = await validateManifests(ROOT);
    const failures = report.results.filter((r) => !r.ok);
    assert.deepEqual(
      failures.map((f) => `${f.label}: ${f.error}`),
      [],
      "every manifest must be valid JSON with its required keys",
    );
    assert.equal(report.ok, true);
  });

  it("every agent-kind manifest points its skills field at ./skills (or [./skills])", async () => {
    // Codex is absent on purpose: it ships no manifest, and installs the same
    // repository-root bundle as Claude Code (KIND_BUNDLES.codex names that manifest).
    // Pi's manifest is the repository's own `package.json`, whose `pi` field declares the
    // skills path — hence the `files`/`skills` fallback in the assertion below.
    const kinds = ["claude", "pi"];
    const paths = {
      claude: ".claude-plugin/plugin.json",
      pi: "package.json",
    };

    for (const kind of kinds) {
      const data = JSON.parse(await readFile(join(ROOT, paths[kind]), "utf8"));
      // Claude declares `skills`; Pi's carrier is the root package's `files`.
      const value = data.skills ?? data.files;
      assert.ok(
        JSON.stringify(value).includes("./skills") ||
          JSON.stringify(value).includes("skills"),
        `${kind} manifest should reference its skills directory`,
      );
    }
  });
});

describe("skill distribution", () => {
  it("keeps exactly one skills tree: nothing is distributed as a copy", async () => {
    // The invariant the whole distribution story exists for, asserted against the
    // checkout rather than a table — a table can only describe the copies it knows about.
    // Every harness (claude, codex, pi) reads the repository's
    // own `skills/` tree through its own manifest, so there is no generated copy anywhere.
    //
    // There is no generator to notice an orphan `plugins/` tree, so this is the guard:
    // a harness that reintroduces one fails here
    // (design/plugin-distribution-plan.md §3.1 / §5.3, reversed for the floor by
    // design/plugin-distribution-plan.md's 2026-10-17 decision note).
    assert.deepEqual(await skillDirsUnder(ROOT), ["skills"]);

    assert.equal(
      existsSync(join(ROOT, "plugins")),
      false,
      "plugins/ must not exist — no skill may be distributed as a committed copy",
    );
  });

  it("skips runtime process directories: a reviewer's scratch clone is not a skill copy", async () => {
    // `.meerkat/<id>/` is the loop's per-card process directory (CLAUDE.md § Repository
    // layout) and is gitignored. A reviewer's reproduction script extracts the delivered
    // commit under `.meerkat/<id>/scratch/parent/`, which carries the whole repository —
    // `skills/` included. Nothing under a runtime directory can be a committed skill copy,
    // so the walk must not read that one as a second tree; the fixture below is the exact
    // shape that reded the guard in TP-0210's rework round.
    const root = await makeTempDir();
    for (const dir of [
      "skills",
      ".meerkat/TP-9999/scratch/parent/skills",
      ".worktrees/lane/skills",
      "node_modules/pkg/skills",
      "dist/skills",
    ]) {
      await mkdir(join(root, dir), { recursive: true });
    }

    assert.deepEqual(await skillDirsUnder(root), ["skills"]);
  });
});

describe("skill definitions", () => {
  it("every SKILL.md names its directory and carries a real description", async () => {
    const { ok, results } = await validateSkills(ROOT);
    assert.equal(ok, true, results.filter((result) => !result.ok).map((result) => result.error).join("\n"));
    // The product team is these nine; role skills are otherwise discovered, so a
    // sixth role is validated and installed without editing this list.
    const names = results.map((result) => result.name);
    for (const required of [
      "meerkat-cli",
      "meerkat-chat",
      "director",
      "meerkat-setup",
      "coding-init",
      "developer",
      "tester",
      "reviewer",
      "worker",
    ]) {
      assert.ok(names.includes(required), `${required} must be present`);
    }
    for (const retired of ["meerkat-director", "jobs", "linus", "turing"]) {
      assert.equal(names.includes(retired), false, `${retired} must be retired`);
    }
    for (const result of results) {
      assert.ok(
        typeof result.description === "string" && result.description.length >= 20,
        `${result.skill}: description must be non-empty and at least 20 characters`,
      );
    }
  });
});

describe("package manifest", () => {
  it("exposes the installer, taskctl and taskd as bins, and ships web/dist", async () => {
    const pkg = JSON.parse(await readFile(join(ROOT, "package.json"), "utf8"));

    assert.equal(pkg.type, "module");
    assert.ok(pkg.bin, "package.json must declare a bin");
    for (const [name, target] of [
      ["meerkat-taskpanel", "./scripts/install/cli.mjs"],
      ["taskctl", "./src/cli/index.mjs"],
      ["taskd", "./src/server/main.mjs"],
    ]) {
      assert.equal(pkg.bin[name], target, `bin.${name}`);
      const entry = join(ROOT, target);
      assert.ok(existsSync(entry), `bin.${name} target must exist`);
      assert.match(readFileSync(entry, "utf8"), /^#!\/usr\/bin\/env node\n/, `bin.${name} needs a shebang`);
      assert.ok(
        (statSync(entry).mode & 0o111) !== 0,
        `bin.${name} must be executable (\`chmod +x\`)`,
      );
    }
    assert.ok(pkg.files.includes("web/dist"), "the packaged server needs the built frontend");

    // Host-local runtime state must never enter a commit or the image context.
    for (const file of [".gitignore", ".dockerignore"]) {
      assert.match(
        readFileSync(join(ROOT, file), "utf8"),
        /^\/roles\.json$/m,
        `${file} must ignore the host-local role catalog`,
      );
    }

    const range = String(pkg.engines?.node ?? "");
    const major = Number(range.match(/\d+/)?.[0]);
    assert.ok(Number.isFinite(major), `cannot parse node engines range: ${range}`);
    assert.ok(major >= 22, `engines.node must be >= 22, got ${range}`);
  });

  it("exposes the CLI as a bin that is ready to run", async () => {
    // `taskctl` is a *program*, not just a library: a agent config or an installer
    // has to be able to start it without knowing where it lives. So it is a bin,
    // and a bin has to actually be runnable — two separate facts, both of them
    // easy to lose and neither visible from here without being written down.
    const pkg = JSON.parse(await readFile(join(ROOT, "package.json"), "utf8"));

    const entry = join(ROOT, pkg.bin.taskctl);
    assert.ok(existsSync(entry), "bin target must exist");
    assert.match(readFileSync(entry, "utf8"), /^#!\/usr\/bin\/env node\n/, "a bin needs a shebang");
    assert.ok(
      (statSync(entry).mode & 0o111) !== 0,
      "a bin must be executable (`chmod +x`), or the launcher cannot run it",
    );
  });
});

describe("install.sh", () => {
  it("install.sh is a thin forwarder to scripts/install/cli.mjs and the Node orchestrator documents every --target", async () => {
    const script = await readFile(join(ROOT, "install.sh"), "utf8");
    const orchestrator = await readFile(join(ROOT, "scripts/install/lib/orchestrator.mjs"), "utf8");

    // Thin backward-compatible shell wrapper delegating to Node ESM.
    assert.match(script, /scripts\/install\/cli\.mjs/, "install.sh must delegate to scripts/install/cli.mjs");
    assert.match(script, /command -v node/, "install.sh must fail fast when node is absent");

    for (const target of ["claude", "codex", "pi", "antigravity", "server", "openclaw", "workbuddy", "doubao-gui", "all"]) {
      assert.ok(orchestrator.includes(target), `orchestrator must mention target "${target}"`);
    }

    assert.match(orchestrator, /--target/, "installer must accept --target");
    assert.match(orchestrator, /--dry-run/, "installer must accept --dry-run");
    assert.match(orchestrator, /--prefix/, "installer must accept --prefix");
    assert.match(orchestrator, /--link/, "installer must accept --link");
    assert.match(orchestrator, /--force/, "installer must accept --force");
    assert.match(orchestrator, /--interactive/, "installer must offer the wizard");
    assert.match(orchestrator, /--yes/, "installer must let CI skip the wizard");
    assert.match(orchestrator, /wizard\.mjs/, "installer must import the Node wizard helpers");
  });

  it("--dry-run prints destinations and creates nothing", async () => {
    const fakeHome = await makeTempDir();

    const run = spawnSync("bash", [join(ROOT, "install.sh"), "--target", "all", "--dry-run"], {
      cwd: ROOT,
      encoding: "utf8",
      env: { ...process.env, MEERKAT_TASKPANEL_TARGET_HOME: fakeHome },
    });

    assert.equal(run.status, 0, run.stderr);
    for (const agentDir of [".claude", ".codex", ".agents"]) {
      // Match the whole destination line, not a substring: `skills/meerkat-cli` is a prefix
      // of `skills/meerkat-director`, so a bare `includes` would pass on the director alone.
      const dest = join(fakeHome, agentDir, "skills", "meerkat-cli");
      assert.ok(
        run.stdout.split("\n").some((line) => line.endsWith(dest)),
        `dry run must print the ${agentDir} destination path`,
      );
    }
    assert.equal(existsSync(join(fakeHome, ".claude")), false, "dry run must not write");
    assert.equal(existsSync(join(fakeHome, ".agents")), false, "dry run must not write");
  });

  it("--target server --dry-run prints the runtime tree and creates nothing", async () => {
    const fakeHome = await makeTempDir();
    const run = spawnSync(
      "bash",
      [join(ROOT, "install.sh"), "--target", "server", "--dry-run", "--skip-node-check", "--skip-web-build"],
      {
        cwd: ROOT,
        encoding: "utf8",
        env: {
          ...process.env,
          MEERKAT_TASKPANEL_TARGET_HOME: fakeHome,
          MEERKAT_TASKPANEL_SKIP_TASKD_SERVICE: "1",
        },
      },
    );
    assert.equal(run.status, 0, run.stderr);
    const tree = join(fakeHome, ".meerkat-taskpanel");
    assert.ok(run.stdout.includes(tree), "dry run must print the server root");
    assert.ok(run.stdout.includes(join(tree, "bin", "taskd")), "dry run must print the launchers");
    assert.equal(existsSync(tree), false, "dry run must not write the tree");
  });

  it("installs into a temp home and re-installs idempotently", async () => {
    const fakeHome = await makeTempDir();
    const dest = join(fakeHome, ".claude", "skills", "meerkat-cli");
    const env = {
      ...process.env,
      MEERKAT_TASKPANEL_TARGET_HOME: fakeHome,
      MEERKAT_TASKPANEL_CONFIG_DIR: join(fakeHome, "kind-config"),
    };

    const first = spawnSync(
      process.execPath,
      [join(ROOT, "scripts/install/cli.mjs"), "--target", "claude", "--supervisor=none"],
      {
        cwd: ROOT,
        encoding: "utf8",
        env: { ...env, MEERKAT_TASKPANEL_SKIP_TASKD_SERVICE: "1" },
      },
    );
    assert.equal(first.status, 0, first.stderr);
    assert.ok(existsSync(join(dest, "SKILL.md")), "SKILL.md must be installed");

    // Re-install without --force is now the desired end state, not an error: it keeps
    // the existing install and reports it (merge, never clobber).
    const second = spawnSync(
      process.execPath,
      [join(ROOT, "scripts/install/cli.mjs"), "--target", "claude", "--supervisor=none"],
      {
        cwd: ROOT,
        encoding: "utf8",
        env: { ...env, MEERKAT_TASKPANEL_SKIP_TASKD_SERVICE: "1" },
      },
    );
    assert.equal(second.status, 0, second.stderr);
    assert.match(second.stdout, /already installed/);

    const forced = spawnSync(
      process.execPath,
      [join(ROOT, "scripts/install/cli.mjs"), "--target", "claude", "--supervisor=none", "--force"],
      {
        cwd: ROOT,
        encoding: "utf8",
        env: { ...env, MEERKAT_TASKPANEL_SKIP_TASKD_SERVICE: "1" },
      },
    );
    assert.equal(forced.status, 0, forced.stderr);
  });
});

describe("repository guard files", () => {
  it(".gitignore covers build output, runtime data, nested worktrees, the config file and OS noise", async () => {
    const ignore = await readFile(join(ROOT, ".gitignore"), "utf8");
    const entries = ignore.split("\n").map((line) => line.trim());
    for (const entry of ["node_modules/", "dist/", ".data/", ".worktrees/", ".DS_Store", ".env", ".env.*", "/projects.json", "/logs/"]) {
      assert.ok(entries.includes(entry), `.gitignore must contain ${entry}`);
    }
    const dockerIgnore = await readFile(join(ROOT, ".dockerignore"), "utf8");
    const dockerEntries = dockerIgnore.split("\n").map((line) => line.trim());
    for (const entry of [".env.*", "/projects.json", "/logs"]) {
      assert.ok(dockerEntries.includes(entry), `.dockerignore must contain ${entry}`);
    }
  });

  it("LICENSE is MIT with the expected copyright line", async () => {
    const license = await readFile(join(ROOT, "LICENSE"), "utf8");
    assert.match(license, /^MIT License/m);
    assert.ok(license.includes("Copyright (c) 2026 tanyu216"));
    assert.match(license, /THE SOFTWARE IS PROVIDED "AS IS"/);
  });

  it("ships English and Chinese READMEs plus a privacy note", async () => {
    for (const file of ["README.md", "README.zh-CN.md", "PRIVACY.md"]) {
      assert.ok(existsSync(join(ROOT, file)), `${file} must exist`);
    }
  });

  it("ships the contribution contract: CONTRIBUTING, CODEOWNERS, PR and issue templates", () => {
    for (const file of [
      "CONTRIBUTING.md",
      join(".github", "CODEOWNERS"),
      join(".github", "PULL_REQUEST_TEMPLATE.md"),
      join(".github", "ISSUE_TEMPLATE", "bug_report.md"),
      join(".github", "ISSUE_TEMPLATE", "feature_request.md"),
      ".mailmap",
    ]) {
      assert.ok(existsSync(join(ROOT, file)), `${file} must exist`);
    }
  });

  it("CONTRIBUTING names the gate a contribution actually has to pass", async () => {
    /* Non-vacuity: a CONTRIBUTING.md that only says "be nice" would satisfy an
     * existence check. Pin the two facts a contributor cannot guess — the container
     * gate and the commit-before-you-run-it ordering — plus the generated-skills rule. */
    const text = await readFile(join(ROOT, "CONTRIBUTING.md"), "utf8");
    for (const needle of ["npm run verify:docker", "commit", "skills", "contract"]) {
      assert.ok(text.includes(needle), `CONTRIBUTING.md must mention ${needle}`);
    }
  });

  it("ships the community document group the project's posture requires", () => {
    /* Step 1 of the architecture flow records this project as community open-source
     * (MIT, public npm, a private-advisory path), so the group is real files rather
     * than an `n/a` in the standard. */
    for (const file of ["SECURITY.md", "CODE_OF_CONDUCT.md", "LICENSE", ".github/CODEOWNERS"]) {
      assert.ok(existsSync(join(ROOT, file)), `${file} must exist`);
    }
    const security = readFileSync(join(ROOT, "SECURITY.md"), "utf8");
    assert.match(security, /advisory/i, "SECURITY.md must name the disclosure channel");
  });

  it("CODEOWNERS routes the repository, not just some paths", async () => {
    /* A CODEOWNERS file with only narrow rules leaves everything else unreviewed, which
     * is the exact opposite of what the file is for. Require the catch-all rule. */
    const text = await readFile(join(ROOT, ".github", "CODEOWNERS"), "utf8");
    const rules = text
      .split("\n")
      .map((line) => line.trim())
      .filter((line) => line !== "" && !line.startsWith("#"));
    assert.ok(rules.length >= 1, "CODEOWNERS must carry at least one rule");
    assert.ok(
      rules.some((rule) => rule.startsWith("*")),
      "CODEOWNERS must have a catch-all rule so no path is left unowned",
    );
    for (const rule of rules) {
      assert.match(rule, /@[A-Za-z0-9-]+/, `every CODEOWNERS rule needs an owner: ${rule}`);
    }
  });
});

describe("foundation documents", () => {
  it("records the architecture: one architecture document and an ADR home", () => {
    const architecture = readFileSync(join(ROOT, "docs", "architecture.md"), "utf8");
    for (const heading of [
      "## Purpose and boundary",
      "## Architecture style",
      "## Module boundaries",
      "## Data model and migrations",
      "## External contract",
      "## Configuration surface",
      "## Logging and observability",
      "## Security boundaries",
      "## Directory tree",
      "## Dispositions",
    ]) {
      assert.ok(architecture.includes(heading), `docs/architecture.md must carry "${heading}"`);
    }
    // The provenance survives acceptance: a reader must be able to tell a derived
    // fact from an inherited one. Acceptance is recorded, so it is not still pending.
    assert.match(architecture, /Reconstructed from .+/, "the record must keep its provenance");
    assert.doesNotMatch(architecture, /E5 pending/, "the accepted record must not still read as pending");

    const adrIndex = readFileSync(join(ROOT, "docs", "adr", "README.md"), "utf8");
    assert.match(adrIndex, /0001-architecture-style\.md/);
    for (const adr of ["0001-architecture-style.md", "0002-stack-bundle.md"]) {
      const text = readFileSync(join(ROOT, "docs", "adr", adr), "utf8");
      assert.match(text, /^# /m, `${adr} needs a title`);
      assert.match(text, /^## Status$/m, `${adr} needs a Status section`);
      assert.match(text, /^## Decision$/m, `${adr} needs a Decision section`);
      const status = /^## Status\n+([^\n]+)/m.exec(text)?.[1] ?? "";
      assert.match(status, /^Accepted/, `${adr} must record an accepted status, found: ${status}`);
      assert.doesNotMatch(status, /E5 pending/, `${adr} must not still read as pending`);
    }
  });

  it("completes the standard: every section present and the stack table owned here", () => {
    const spec = readFileSync(join(ROOT, "docs", "tech-spec.md"), "utf8");
    for (const heading of [
      "## Authority and change",
      "## Tech stack",
      "## Structure and dependencies",
      "## Naming",
      "## Errors and contract",
      "## Configuration",
      "## Logging",
      "## Tests and gates",
      "## Security toolchain",
      "## Release and delivery",
      "## Project documents",
    ]) {
      assert.ok(spec.includes(heading), `docs/tech-spec.md must carry "${heading}"`);
    }
    // The stack table has one row per layer, and the container image must match the
    // runtime the manifest pins.
    for (const layer of ["Frontend", "Backend", "Persistence", "Container / build", "Contracts"]) {
      assert.match(spec, new RegExp(`\\|\\s*${layer}\\s*\\|`), `the stack table needs a ${layer} row`);
    }
    assert.match(spec, /node:22-bookworm-slim/);
    // Rules are numbered so a card or a review can cite one.
    assert.match(spec, /TS-01/);
  });

  it("inventories the configuration surface at the root and tracks it", async () => {
    assert.ok(existsSync(join(ROOT, ".env.example")), ".env.example must exist");
    const ignored = spawnSync("git", ["check-ignore", "-q", ".env.example"], { cwd: ROOT });
    assert.notEqual(ignored.status, 0, ".env.example must not be gitignored");
  });

  it("gives the glossary its product-language pointer", () => {
    const glossary = readFileSync(join(ROOT, "GLOSSARY.md"), "utf8");
    assert.match(glossary, /^## Product language$/m);
  });
});

describe("taskctl CLI", () => {
  const cli = join(ROOT, "src", "cli", "index.mjs");

  it("--version exits 0 and prints the shared VERSION", () => {
    const run = spawnSync(process.execPath, [cli, "--version"], { encoding: "utf8" });
    assert.equal(run.status, 0, run.stderr);
    assert.equal(run.stdout.trim(), VERSION);
  });

  it("--help and no arguments exit 0 with usage", () => {
    for (const args of [["--help"], []]) {
      const run = spawnSync(process.execPath, [cli, ...args], { encoding: "utf8" });
      assert.equal(run.status, 0, run.stderr);
      assert.match(run.stdout, /Usage:/);
    }
  });

  // M2 replaced the M0 stub: a command that does not exist is now a *usage*
  // error (exit 5, CLI_EXIT.VALIDATION) against the real registry, not a
  // "not implemented" notice. The full command surface is exercised in
  // `test/cli/**`; this case only pins that the entry point still refuses
  // nonsense the same way.
  it("an unknown command exits 5 with a usage error on stderr", () => {
    const run = spawnSync(process.execPath, [cli, "claim", "T-1"], { encoding: "utf8" });
    assert.equal(run.status, 5, run.stderr);
    assert.match(run.stderr, /CLI_USAGE/);
    assert.match(run.stderr, /unknown command "claim"/);
  });

  it("the skill wrapper forwards to the same CLI", () => {
    const run = spawnSync(
      process.execPath,
      [join(ROOT, "skills", "meerkat-cli", "scripts", "run.mjs"), "--version"],
      { encoding: "utf8", cwd: tmpdir() },
    );
    assert.equal(run.status, 0, run.stderr);
    assert.equal(run.stdout.trim(), VERSION);
  });
});
