#!/usr/bin/env node
/**
 * Bundled installer self-test (BM-18): pure Node.js cross-platform replacement
 * for `scripts/install/test.sh`.
 *
 *   node scripts/install/test.mjs                 # temp sandbox, removed on exit
 *   node scripts/install/test.mjs --prefix <dir>  # your directory, left in place
 *
 * Runs a full `--target all` install into a sandbox prefix, asserts every
 * artifact landed (board skills, primary-kind team skills, server tree,
 * platform launchers, install state, `.data`), then re-runs and asserts
 * idempotence (`srcDigest` unchanged and `"already installed"` reported).
 *
 * Touches no service manager, builds no web bundle, and writes nothing outside
 * the sandbox. Exit: 0 pass · 1 fail · 2 usage error.
 */

import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, parse as parsePath, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { isEntryPoint } from "../../src/foundation/entry-guard.mjs";
import { launcherFileName } from "./lib/server-install.mjs";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const CLI = join(ROOT, "scripts", "install", "cli.mjs");

const USAGE = `Usage: node scripts/install/test.mjs [--prefix <dir>]

Run a full installer run into a sandbox prefix, assert the artifacts, re-run and
assert idempotence. --prefix uses the given directory (left in place) instead
of a temp sandbox (removed on exit).
`;

function parseArgs(argv) {
  const out = { prefix: null, help: false };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "-h" || arg === "--help") {
      out.help = true;
    } else if (arg === "--prefix") {
      const value = argv[++i];
      if (!value) throw new Error("--prefix requires a directory");
      out.prefix = value;
    } else if (arg.startsWith("--prefix=")) {
      out.prefix = arg.slice("--prefix=".length);
    } else {
      throw new Error(`unknown option: ${arg}`);
    }
  }
  return out;
}

function readDigest(statePath) {
  const parsed = JSON.parse(readFileSync(statePath, "utf8"));
  if (!parsed || typeof parsed.srcDigest !== "string" || parsed.srcDigest === "") {
    throw new Error("the recorded install state carries no src digest");
  }
  return parsed.srcDigest;
}

export function runSelfTest(argv = process.argv.slice(2), options = {}) {
  const platform = options.platform ?? process.platform;
  const writeOut = options.stdout ?? ((s) => process.stdout.write(s));
  const writeErr = options.stderr ?? ((s) => process.stderr.write(s));

  let args;
  try {
    args = parseArgs(argv);
  } catch (error) {
    writeErr(`selftest: ${error instanceof Error ? error.message : String(error)}\n`);
    writeErr(USAGE);
    return 2;
  }

  if (args.help) {
    writeOut(USAGE);
    return 0;
  }

  const fail = (msg) => {
    writeErr(`selftest: FAIL — ${msg}\n`);
    return 1;
  };

  let sandbox;
  let cleanupSandbox = false;
  if (args.prefix !== null) {
    if (!existsSync(args.prefix)) {
      return fail(`--prefix directory does not exist: ${args.prefix}`);
    }
    sandbox = resolve(args.prefix);
    if (sandbox === "/" || parsePath(sandbox).root === sandbox) {
      return fail("--prefix must not be /");
    }
    for (const sub of ["home", "env", "config"]) {
      try {
        rmSync(join(sandbox, sub), { recursive: true, force: true });
      } catch {
        // read-only prefix is exercised by the red-leg test; let preflight report it
      }
    }
  } else {
    sandbox = mkdtempSync(join(tmpdir(), "meerkat-taskpanel-selftest-"));
    cleanupSandbox = true;
  }

  const homeDir = join(sandbox, "home");
  const envFile = join(sandbox, "env", ".env");
  const configDir = join(sandbox, "config");
  const tree = join(homeDir, ".meerkat-taskpanel");

  const runOnce = () =>
    spawnSync(
      process.execPath,
      [CLI, "--prefix", homeDir, "--yes", "--skip-web-build", "--target", "all"],
      {
        cwd: ROOT,
        encoding: "utf8",
        env: {
          ...process.env,
          MEERKAT_TASKPANEL_SKIP_TASKD_SERVICE: "1",
          MEERKAT_TASKPANEL_SKIP_HUB_STOP: "1",
          MEERKAT_TASKPANEL_SUPERVISOR: "none",
          MEERKAT_TASKPANEL_ENV_FILE: envFile,
          MEERKAT_TASKPANEL_CONFIG_DIR: configDir,
        },
      },
    );

  const tail40 = (text) =>
    text
      .split(/\r?\n/)
      .slice(-40)
      .join("\n");

  try {
    writeOut(`selftest: install (--target all, sandbox ${homeDir})\n`);
    const first = runOnce();
    if (first.status !== 0) {
      writeErr(`${tail40(`${first.stdout ?? ""}\n${first.stderr ?? ""}`)}\n`);
      return fail("the first install exited non-zero");
    }

    const required = [
      [join(homeDir, ".claude", "skills", "director", "SKILL.md"), "the director skill (primary kind)"],
      [join(tree, "src", "server", "main.mjs"), "the server tree"],
      [join(tree, "bin", launcherFileName("taskd", platform)), "the taskd launcher"],
      [join(tree, "bin", launcherFileName("taskctl", platform)), "the taskctl launcher"],
      [join(tree, ".install-state.json"), "the install state record"],
      [join(tree, ".data"), "the data directory"],
    ];

    for (const agentDir of [".claude", ".codex", ".agents", join(".gemini", "config")]) {
      for (const skill of [
        "meerkat-cli",
        "meerkat-chat",
        "meerkat-setup",
        "coding-init",
        "developer",
        "tester",
        "reviewer",
        "worker",
      ]) {
        required.push([join(homeDir, agentDir, "skills", skill, "SKILL.md"), `${agentDir} ${skill} skill`]);
      }
    }

    for (const [nativeDir, ext] of [
      [join(".claude", "agents"), "md"],
      [join(".codex", "agents"), "toml"],
      [join(".pi", "agent", "agents"), "md"],
    ]) {
      for (const role of ["developer", "tester", "reviewer", "worker"]) {
        required.push([join(homeDir, nativeDir, `${role}.${ext}`), `${nativeDir}/${role}.${ext}`]);
      }
    }

    for (const [path, what] of required) {
      if (!existsSync(path)) return fail(`${what} is missing: ${path}`);
    }

    for (const agentDir of [".codex", ".agents", join(".gemini", "config")]) {
      const nonPrimaryDirector = join(homeDir, agentDir, "skills", "director");
      if (existsSync(nonPrimaryDirector)) {
        return fail(`director must only install on primaryKind, found at ${nonPrimaryDirector}`);
      }
    }

    const statePath = join(tree, ".install-state.json");
    let digestBefore;
    try {
      digestBefore = readDigest(statePath);
    } catch (error) {
      return fail(error instanceof Error ? error.message : String(error));
    }

    writeOut("selftest: idempotent re-run\n");
    const second = runOnce();
    if (second.status !== 0) {
      writeErr(`${tail40(`${second.stdout ?? ""}\n${second.stderr ?? ""}`)}\n`);
      return fail("the re-run exited non-zero — the install is not idempotent");
    }

    let digestAfter;
    try {
      digestAfter = readDigest(statePath);
    } catch {
      return fail("the re-run lost the install state record");
    }

    if (digestBefore !== digestAfter) {
      return fail(`the re-run changed the recorded src digest (${digestBefore} -> ${digestAfter})`);
    }

    if (!(second.stdout ?? "").includes("already installed")) {
      writeErr(`${tail40(second.stdout ?? "")}\n`);
      return fail("the re-run re-wrote the skills instead of leaving them (no 'already installed' line)");
    }

    writeOut(`selftest: PASS — install + idempotent re-run (sandbox ${sandbox})\n`);
    return 0;
  } finally {
    if (cleanupSandbox) {
      rmSync(sandbox, { recursive: true, force: true });
    }
  }
}

if (isEntryPoint(import.meta.url)) {
  process.exit(runSelfTest(process.argv.slice(2)));
}
