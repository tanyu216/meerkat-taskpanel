/**
 * The server materializer: what lands in `<tree>/`, what survives a re-run, and
 * what `--force` refreshes versus what it must never touch.
 *
 * `server.sh` owns the `.env` seed and `install.sh` owns dispatch; this file
 * exercises the copy half directly with a synthetic source root, so it runs
 * without a checkout's `web/` toolchain.
 */

import assert from "node:assert/strict";
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import test, { after, describe, it } from "node:test";
import { IS_WINDOWS, assertPosixMode } from "../helpers/cross-platform.mjs";

import {
  installServer,
  launcherFileName,
  planWebInstall,
  readInstallState,
  srcDigest,
  verifySrcCopy,
} from "../../scripts/install/lib/server-install.mjs";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const dirs = [];

after(() => {
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
});

function tempDir(name) {
  const dir = mkdtempSync(join(tmpdir(), `tp-${name}-`));
  dirs.push(dir);
  return dir;
}

/** A minimal source root that looks like the package/checkout. */
function sourceRoot({ web = false } = {}) {
  const root = tempDir("server-src");
  mkdirSync(join(root, "src", "server"), { recursive: true });
  mkdirSync(join(root, "src", "cli"), { recursive: true });
  mkdirSync(join(root, "src", "core", "storage", "migrations"), { recursive: true });
  writeFileSync(join(root, "src", "server", "main.mjs"), "// server\n");
  writeFileSync(join(root, "src", "cli", "index.mjs"), "// cli\n");
  writeFileSync(join(root, "src", "core", "storage", "migrations", "0001_init.sql"), "-- migration\n");
  for (const name of ["package.json", "README.md", "README.zh-CN.md", "LICENSE"]) {
    writeFileSync(join(root, name), `${name}\n`);
  }
  mkdirSync(join(root, "scripts", "install", "templates"), { recursive: true });
  cpTree(join(ROOT, "scripts", "install", "templates", "server"), join(root, "scripts", "install", "templates", "server"));
  if (web) {
    mkdirSync(join(root, "web", "dist"), { recursive: true });
    writeFileSync(join(root, "web", "dist", "index.html"), "<html></html>\n");
  }
  return root;
}

function cpTree(from, to) {
  // `cp -R` semantics without importing cpSync into every helper.
  mkdirSync(to, { recursive: true });
  for (const name of ["taskd", "taskctl", "taskd.cmd", "taskctl.cmd"]) {
    writeFileSync(join(to, name), readFileSync(join(from, name)));
  }
}

describe("server-install — planWebInstall", () => {
  it("copies a built dist, builds when modules exist, otherwise warns", () => {
    const root = tempDir("web-plan");
    const dist = join(root, "dist");
    const modules = join(root, "node_modules");
    mkdirSync(dist, { recursive: true });
    writeFileSync(join(dist, "index.html"), "<html></html>\n");
    assert.deepEqual(planWebInstall({ distDir: dist, nodeModulesDir: modules }), {
      action: "copy",
      source: dist,
    });

    const empty = tempDir("web-empty");
    mkdirSync(join(empty, "node_modules"), { recursive: true });
    assert.equal(
      planWebInstall({ distDir: join(empty, "dist"), nodeModulesDir: join(empty, "node_modules") }).action,
      "build",
    );
    assert.equal(
      planWebInstall({ distDir: join(empty, "dist"), nodeModulesDir: join(empty, "node_modules"), skipBuild: true }).action,
      "warn",
    );
    assert.equal(
      planWebInstall({ distDir: join(root, "none"), nodeModulesDir: join(root, "none-modules") }).action,
      "warn",
    );
  });
});

describe("server-install — the tree", () => {
  it("copies src, metadata and the launchers; creates .data 0700; never seeds .env", () => {
    const source = sourceRoot({ web: true });
    const dest = join(tempDir("server-dest"), ".meerkat-taskpanel");

    const report = installServer({ root: source, dest, skipWebBuild: true });
    assert.equal(report.ok, true, report.error);
    assert.ok(existsSync(join(dest, "src", "server", "main.mjs")));
    assert.ok(existsSync(join(dest, "src", "core", "storage", "migrations", "0001_init.sql")));
    assert.ok(existsSync(join(dest, "package.json")));
    assert.ok(existsSync(join(dest, "web", "dist", "index.html")));
    assertPosixMode(join(dest, ".data"), 0o700);

    for (const name of ["taskd", "taskctl"]) {
      const launcher = join(dest, "bin", IS_WINDOWS ? `${name}.cmd` : name);
      assertPosixMode(launcher, 0o755);
      const text = readFileSync(launcher, "utf8");
      if (IS_WINDOWS) {
        assert.match(text, /^@echo off/i);
        assert.ok(text.includes(name === "taskd" ? "src\\server\\main.mjs" : "src\\cli\\index.mjs"));
      } else {
        assert.match(text, /^#!\/usr\/bin\/env bash/);
        assert.ok(text.includes("BASH_SOURCE"));
        assert.ok(text.includes(name === "taskd" ? "src/server/main.mjs" : "src/cli/index.mjs"));
      }
    }
    assert.equal(existsSync(join(dest, ".env")), false, "server.sh owns the .env seed");
  });

  it("is idempotent and --force refreshes managed bytes without touching .data", () => {
    const source = sourceRoot();
    const dest = join(tempDir("server-idem"), ".meerkat-taskpanel");
    assert.equal(installServer({ root: source, dest, skipWebBuild: true }).ok, true);

    writeFileSync(join(dest, ".data", "sentinel"), "keep me\n");
    writeFileSync(join(dest, "src", "stale.mjs"), "// gone after --force\n");
    writeFileSync(join(dest, "src", "server", "main.mjs"), "// drifted\n");

    const again = installServer({ root: source, dest, skipWebBuild: true });
    assert.equal(again.ok, true);
    assert.equal(readFileSync(join(dest, "src", "server", "main.mjs"), "utf8"), "// server\n");
    assert.ok(existsSync(join(dest, "src", "stale.mjs")), "without --force a stale file is kept");
    assert.equal(readFileSync(join(dest, ".data", "sentinel"), "utf8"), "keep me\n");

    const forced = installServer({ root: source, dest, force: true, skipWebBuild: true });
    assert.equal(forced.ok, true);
    assert.equal(existsSync(join(dest, "src", "stale.mjs")), false, "--force prunes stale src files");
    assert.equal(readFileSync(join(dest, ".data", "sentinel"), "utf8"), "keep me\n");
  });

  // The copy runs unconditionally, so "did anything change?" is the digest's job —
  // it is what decides whether a live board and pool must be restarted.
  it("reports whether the copied source changed", () => {
    const source = sourceRoot();
    const dest = join(tempDir("server-digest"), ".meerkat-taskpanel");

    const first = installServer({ root: source, dest, skipWebBuild: true });
    assert.equal(first.ok, true);
    assert.equal(first.changed, true, "a fresh install has nothing to match");

    const same = installServer({ root: source, dest, skipWebBuild: true });
    assert.equal(same.changed, false, "the same bytes are not a change");
    assert.equal(same.srcDigest, first.srcDigest);

    writeFileSync(join(source, "src", "cli", "index.mjs"), "// cli changed\n");
    const changed = installServer({ root: source, dest, skipWebBuild: true });
    assert.equal(changed.changed, true);
    assert.notEqual(changed.srcDigest, first.srcDigest);
    assert.equal(changed.previousSrcDigest, first.srcDigest);
  });

  it("--dry-run writes nothing", () => {
    const source = sourceRoot();
    const dest = join(tempDir("server-dry"), ".meerkat-taskpanel");
    const report = installServer({ root: source, dest, dryRun: true, skipWebBuild: true });
    assert.equal(report.ok, true);
    assert.equal(existsSync(dest), false);
  });

  it("fails when the source has no src/", () => {
    const source = tempDir("server-empty");
    const dest = join(tempDir("server-empty-dest"), ".meerkat-taskpanel");
    const report = installServer({ root: source, dest, skipWebBuild: true });
    assert.equal(report.ok, false);
    assert.match(report.error, /src is missing|is missing/);
  });
});

// BM-18: the install reconciles after the write — the digest that gates every
// restart decision must describe the tree that actually landed, not the tree
// the copy was asked to produce (the Multica "read the commit back after the
// checkout" discipline; here the digest is the commit-number analogue).
describe("server-install — reconciliation (BM-18)", () => {
  it("records the destination tree's digest, not just the source's intent", () => {
    const source = sourceRoot();
    const dest = join(tempDir("server-recon"), ".meerkat-taskpanel");
    const report = installServer({ root: source, dest, skipWebBuild: true });
    assert.equal(report.ok, true, report.error);
    assert.equal(
      srcDigest(join(dest, "src")),
      report.srcDigest,
      ".install-state.json's digest must match the copied tree on disk",
    );
    assert.equal(readInstallState(dest)?.srcDigest, report.srcDigest);
  });

  it("verifySrcCopy: every source file landed; extras are allowed, divergence is not", () => {
    const source = tempDir("server-recon-src");
    const tree = tempDir("server-recon-dest");
    mkdirSync(join(source, "server"), { recursive: true });
    mkdirSync(join(tree, "server"), { recursive: true });
    writeFileSync(join(source, "server", "main.mjs"), "// server\n");
    writeFileSync(join(source, "cli.mjs"), "// cli\n");
    cpSync(join(source), join(tree), { recursive: true, force: true });

    // Extra files are legitimate — a non-`--force` upgrade keeps stale files.
    writeFileSync(join(tree, "stale.mjs"), "// extra\n");
    const good = verifySrcCopy(source, tree);
    assert.equal(good.ok, true, good.error);

    // A drifted managed file is a refusal, named.
    writeFileSync(join(tree, "server", "main.mjs"), "// drifted\n");
    const drifted = verifySrcCopy(source, tree);
    assert.equal(drifted.ok, false);
    assert.match(drifted.error, /reconciliation failed/);
    assert.match(drifted.error, /server\/main\.mjs/);
    assert.match(drifted.error, /re-run/);

    // A missing managed file is a refusal, named.
    rmSync(join(tree, "cli.mjs"));
    writeFileSync(join(tree, "server", "main.mjs"), "// server\n");
    const missing = verifySrcCopy(source, tree);
    assert.equal(missing.ok, false);
    assert.match(missing.error, /cli\.mjs/);
    assert.match(missing.error, /missing/);
  });

  it("the digest answers for the bytes on disk after every run, including a repair", () => {
    const source = sourceRoot();
    const dest = join(tempDir("server-recon-fail"), ".meerkat-taskpanel");
    const first = installServer({ root: source, dest, skipWebBuild: true });
    assert.equal(first.ok, true, first.error);

    // Drift the installed tree under the installer (the failure this discipline
    // exists to catch would look like this from the outside). The next install's
    // unconditional copy repairs it, and the record must describe the repaired
    // bytes — never a stale intent.
    writeFileSync(join(dest, "src", "server", "main.mjs"), "// drifted on the target\n");
    assert.notEqual(srcDigest(join(dest, "src")), first.srcDigest);

    const repaired = installServer({ root: source, dest, skipWebBuild: true });
    assert.equal(repaired.ok, true, repaired.error);
    assert.equal(srcDigest(join(dest, "src")), repaired.srcDigest);
    assert.equal(readInstallState(dest)?.srcDigest, repaired.srcDigest);
  });
});

describe("installServer: cross-platform launchers (POSIX + Windows .cmd)", () => {
  it("picks .cmd launcher names on win32 and bare names on POSIX", () => {
    assert.equal(launcherFileName("taskd", "win32"), "taskd.cmd");
    assert.equal(launcherFileName("taskctl", "win32"), "taskctl.cmd");
    assert.equal(launcherFileName("taskd", "darwin"), "taskd");
    assert.equal(launcherFileName("taskctl", "linux"), "taskctl");
  });

  it("emits CRLF .cmd launchers for taskd and taskctl when platform is win32", () => {
    const source = sourceRoot();
    const dest = join(tempDir("server-win32"), ".meerkat-taskpanel");
    const result = installServer({
      root: source,
      dest,
      skipWebBuild: true,
      platform: "win32",
      node: "C:\\Program Files\\nodejs\\node.exe",
    });

    assert.equal(result.ok, true, result.error);
    assert.equal(existsSync(join(dest, "bin", "taskd.cmd")), true, "taskd.cmd must be created on win32");
    assert.equal(existsSync(join(dest, "bin", "taskctl.cmd")), true, "taskctl.cmd must be created on win32");
    assert.equal(existsSync(join(dest, "bin", "taskd")), false, "POSIX taskd must not be emitted on win32");
    assert.equal(existsSync(join(dest, "bin", "taskctl")), false, "POSIX taskctl must not be emitted on win32");

    const taskdCmd = readFileSync(join(dest, "bin", "taskd.cmd"), "utf8");
    const taskctlCmd = readFileSync(join(dest, "bin", "taskctl.cmd"), "utf8");

    for (const [name, content, entry] of [
      ["taskd.cmd", taskdCmd, "src\\server\\main.mjs"],
      ["taskctl.cmd", taskctlCmd, "src\\cli\\index.mjs"],
    ]) {
      assert.ok(content.includes("\r\n"), `${name} must use CRLF line endings`);
      assert.ok(content.includes("%~dp0"), `${name} must resolve root relative to %~dp0`);
      assert.ok(content.includes("%TASKD_NODE%"), `${name} must honour TASKD_NODE`);
      assert.ok(content.includes("C:\\Program Files\\nodejs\\node.exe"), `${name} must bake install-time node path`);
      assert.ok(content.includes(entry), `${name} must point at ${entry}`);
      assert.ok(!content.includes("{{"), `${name} must have no unrendered template tokens`);
    }
  });
});
