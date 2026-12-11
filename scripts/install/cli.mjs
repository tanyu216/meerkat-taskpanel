#!/usr/bin/env node
/**
 * `meerkat-taskpanel` — the pure Node.js cross-platform installer entry point.
 *
 * Works natively on macOS, Linux, and Windows with Node >= 22 and zero runtime
 * dependencies (no `bash` required). Both `npx meerkat-taskpanel` and the
 * backward-compatible `install.sh` thin wrapper execute this module directly.
 *
 *   npx meerkat-taskpanel                 # server + taskctl + every agent-kind skill
 *   npx meerkat-taskpanel install --target server
 *   npx meerkat-taskpanel install --target claude,server,pi
 *   npx meerkat-taskpanel install --target openclaw   # personal-assistant skill host
 *   npx meerkat-taskpanel install --no-server
 */

import { join } from "node:path";

import { isEntryPoint } from "../../src/foundation/entry-guard.mjs";
import { parseInstallArgs, runInstaller } from "./lib/orchestrator.mjs";

/**
 * Parse installer arguments into the normalized wrapper summary shape.
 *
 * @param {string[]} argv
 */
export function parse(argv) {
  const parsed = parseInstallArgs(argv, { allowSubcommand: true });
  return {
    command: parsed.command,
    targets: parsed.target === "" ? null : parsed.target,
    noServer: parsed.noServer,
    prefix: parsed.prefixHome === "" ? null : parsed.prefixHome,
    force: parsed.force,
    dryRun: parsed.dryRun,
    skipWebBuild: parsed.skipWebBuild,
    interactive: parsed.interactive,
    yes: parsed.yes,
    options: parsed.optionCount,
    help: parsed.help,
  };
}

/** Split/normalise a comma target list, preserving order and dropping blanks. */
export function splitTargets(value) {
  return String(value ?? "")
    .split(",")
    .map((entry) => entry.trim())
    .filter((entry) => entry !== "");
}

/**
 * Compute the planned target list and whether the server target is included.
 *
 * @param {{targets?: string|null, noServer?: boolean}} options
 * @returns {{targets: string, server: boolean}}
 */
export function planTargets(options) {
  const explicit = options.targets !== null && options.targets !== undefined;
  const requested = explicit ? splitTargets(options.targets) : ["all"];
  if (requested.length === 0) throw new Error("no targets selected");
  const agents = requested.filter((entry) => entry !== "server");
  if (options.noServer && agents.length === 0) {
    throw new Error("no targets selected — --no-server leaves no agent to install");
  }
  const wantsServer = requested.includes("server") || requested.includes("all");
  const server = wantsServer && !options.noServer;
  const list = requested.includes("server") && !options.noServer ? ["server", ...agents] : requested;
  return { targets: list.join(","), server };
}

/**
 * Compute the normalized orchestrator argv + env for a parsed wrapper call.
 *
 * When the interactive wizard may run, no `--target` or `--prefix` is injected
 * so the orchestrator sees the user's exact argument-free invocation.
 *
 * @param {ReturnType<typeof parse>} args
 * @param {{targets: string, server: boolean}} plan
 * @param {string} home
 * @returns {{argv: string[], env: Record<string, string>, wizardMayRun: boolean}}
 */
export function buildInstallArgs(args, plan, home) {
  const env = { ...process.env };
  const wizardMayRun = !args.yes && !args.dryRun && (args.interactive || args.options === 0);

  if (wizardMayRun) {
    const argv = [];
    if (args.interactive) argv.push("--interactive");
    if (args.targets !== null) argv.push("--target", args.targets);
    if (args.prefix !== null) argv.push("--prefix", home);
    if (args.noServer) argv.push("--no-server");
    if (args.force) argv.push("--force");
    if (args.skipWebBuild) argv.push("--skip-web-build");
    env.MEERKAT_TASKPANEL_TARGET_HOME = home;
    return { argv, env, wizardMayRun };
  }

  const argv = ["--target", plan.targets, "--prefix", home];
  if (args.noServer) argv.push("--no-server");
  if (args.force) argv.push("--force");
  if (args.dryRun) argv.push("--dry-run");
  if (args.skipWebBuild) argv.push("--skip-web-build");
  if (args.yes) argv.push("--yes");
  if (args.interactive) argv.push("--interactive");

  if (plan.server) {
    env.MEERKAT_TASKPANEL_REPO = join(home, ".meerkat-taskpanel");
    env.MEERKAT_TASKPANEL_ENV_FILE = join(home, ".meerkat-taskpanel", ".env");
  }
  return { argv, env, wizardMayRun };
}

async function main(argv) {
  return runInstaller(argv);
}

if (isEntryPoint(import.meta.url)) {
  main(process.argv.slice(2)).then((code) => process.exit(code));
}
