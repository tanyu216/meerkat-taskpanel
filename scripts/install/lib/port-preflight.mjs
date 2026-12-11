#!/usr/bin/env node
/**
 * BM-18 occupation preflight for the port the taskd guard's board will bind —
 * one check, run by `install.sh` **before any state is written**.
 *
 * The guard step already refuses to load over a live board and reports honestly
 * when a loaded unit does not serve. What it cannot do is refuse early: it runs
 * after the server tree and the agent kinds have written, and a port held by a
 * *foreign* process is only discovered as an `EADDRINUSE` restart loop that the
 * readiness probe turns into "loaded … /health did not answer". This preflight
 * closes that gap with the same signal the CLI trusts:
 *
 *   1. On platforms where `enablePlan` returns `null` (neither darwin nor
 *      linux), the guard cannot load and the port check is skipped (one
 *      definition shared with the guard). On darwin/linux containers without a
 *      live service manager, callers bypass the guard with
 *      `MEERKAT_TASKPANEL_SKIP_TASKD_SERVICE=1` or `--no-automation`.
 *   2. The port is read the way the board will read it: `TASKD_PORT` from the
 *      env file this install seeds/keeps, else the engine default.
 *   3. Port free → proceed. Port held **and** `/health` there answers as a
 *      board (`status: "ok"`) → proceed: that is a live board, and the guard
 *      step's own "a board is already serving" report owns it — refusing here
 *      would break every upgrade with the board running. Port held and no
 *      board-shaped answer → refuse, with both remedies named.
 *
 * Exit: 0 proceed or skip · 1 refuse (the reason is on stderr).
 *
 * Node builtins only; the one outbound call is the loopback `/health` probe.
 */

import { connect } from "node:net";
import { readFileSync } from "node:fs";
import { homedir } from "node:os";

import { DEFAULT_PORT, PORT_ENV } from "../../../src/foundation/constants.mjs";
import { parseEnvText } from "../../../src/foundation/env-file.mjs";
import { probeHealth } from "../../../src/foundation/transport/runtime.mjs";
import { isEntryPoint } from "../../../src/foundation/entry-guard.mjs";
import { enablePlan, guardPaths } from "./taskd-guard.mjs";

/**
 * Read `TASKD_PORT` from the env file the board will load — the same file this
 * install seeds or keeps, so the preflight and the daemon can never disagree
 * about which address is at stake. Uses `parseEnvText` (last-write-wins,
 * `export ` and quotes handled); a commented line is no setting; a present but
 * invalid one is a refusal, because a daemon cannot bind it either.
 *
 * @param {string} envFile
 * @returns {{ok: true, port: number|null} | {ok: false, error: string}}
 */
export function readPortSetting(envFile) {
  let text;
  try {
    text = readFileSync(envFile, "utf8");
  } catch {
    return { ok: true, port: null };
  }
  const values = parseEnvText(text, { quoteMinLength: 2, skipEmptyKey: true });
  if (!values.has(PORT_ENV)) return { ok: true, port: null };
  const raw = values.get(PORT_ENV).replace(/\s+#.*$/, "").replace(/^["']|["']$/g, "").trim();
  if (!/^\d+$/.test(raw) || Number(raw) < 1 || Number(raw) > 65535) {
    return {
      ok: false,
      error:
        `${PORT_ENV} in ${envFile} is not a usable port (got '${raw}') — ` +
        `set ${PORT_ENV}=<1-65535> there, or remove the line to use the default ${DEFAULT_PORT}`,
    };
  }
  return { ok: true, port: Number(raw) };
}

/**
 * Is something listening on loopback `<port>`? A connect that succeeds means
 * bound; a refusal, an error or a timeout means the address is free for the
 * board. Loopback connects resolve in one handshake, so the bound case is the
 * only one that ever waits.
 *
 * @param {number} port
 * @param {{host?: string, timeoutMs?: number}} [options]
 * @returns {Promise<boolean>}
 */
export function probePort(port, { host = "127.0.0.1", timeoutMs = 750 } = {}) {
  return new Promise((resolveProbe) => {
    const socket = connect({ host, port });
    const settle = (bound) => {
      socket.destroy();
      resolveProbe(bound);
    };
    socket.setTimeout(timeoutMs);
    socket.once("connect", () => settle(true));
    socket.once("timeout", () => settle(false));
    socket.once("error", () => settle(false));
  });
}

/**
 * The decision, as data (the CLI below prints it). Injected probes keep the
 * non-refuse legs testable on a machine where the guard would really load.
 *
 * @param {{
 *   envFile?: string, port?: number, prefix?: string, home?: string,
 *   platform?: string, uid?: number|null, env?: NodeJS.ProcessEnv,
 *   planFn?: (options: object) => unknown,
 *   portProbe?: (port: number) => Promise<boolean>,
 *   healthProbe?: (url: string) => Promise<boolean>,
 * }} [options]
 * @returns {Promise<{status: "proceed"} | {status: "skip", reason: string} |
 *                     {status: "refuse", reason: string}>}
 */
export async function portPreflight(options = {}) {
  const planFn = options.planFn ?? ((planOptions) => {
    const platform = planOptions.platform ?? process.platform;
    const paths = guardPaths({
      prefix: planOptions.prefix,
      env: planOptions.env,
      home: planOptions.home,
    });
    return enablePlan({
      platform,
      uid: planOptions.uid ?? process.getuid?.() ?? null,
      home: planOptions.home ?? homedir(),
      env: planOptions.env ?? process.env,
      launchdUnit: paths.launchdUnit,
      launchAgentUnit: paths.launchAgentUnit,
      systemdUnit: paths.systemdUnit,
      schtasksUnit: paths.schtasksUnit,
    });
  });
  if (planFn({ platform: options.platform, uid: options.uid, home: options.home, env: options.env, prefix: options.prefix }) === null) {
    return { status: "skip", reason: "no service manager" };
  }

  const envFile = options.envFile ?? "";
  let port = options.port ?? null;
  if (port === null) {
    if (envFile !== "") {
      const setting = readPortSetting(envFile);
      if (!setting.ok) return { status: "refuse", reason: setting.error };
      port = setting.port;
    }
    if (port === null) port = DEFAULT_PORT;
  }

  const portProbe = options.portProbe ?? probePort;
  const healthProbe = options.healthProbe ?? probeHealth;
  if (!(await portProbe(port))) return { status: "proceed" };
  if (await healthProbe(`http://127.0.0.1:${port}`)) return { status: "proceed" };

  return {
    status: "refuse",
    reason:
      `port ${port} is in use and does not answer /health as a Meerkat board — ` +
      "the taskd guard's server would crash-loop against it (EADDRINUSE). " +
      `Stop that process, or set ${PORT_ENV} to a free port in ${envFile === "" ? "the board .env" : envFile}, then re-run.`,
  };
}

// ---------------------------------------------------------------------------
// CLI (called by install.sh; not a public bin)
// ---------------------------------------------------------------------------

function parse(argv) {
  const out = { help: false, envFile: "", prefix: "" };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "-h" || arg === "--help") out.help = true;
    else if (arg === "--board-env") out.envFile = argv[++i] ?? "";
    else if (arg === "--prefix") out.prefix = argv[++i] ?? "";
    else return null;
  }
  return out;
}

const USAGE = `Usage: node scripts/install/lib/port-preflight.mjs --board-env <board .env> [--prefix <install root>]

Refuse before anything is written when the port the taskd guard's board would
bind is held by something that is not a Meerkat board. Exit 0 proceed or skip;
exit 1 refuse, with the reason and both remedies on stderr.
`;

async function main() {
  const args = parse(process.argv.slice(2));
  if (args === null) {
    process.stderr.write(USAGE);
    return 2;
  }
  if (args.help) {
    process.stdout.write(USAGE);
    return 0;
  }
  const answer = await portPreflight({ envFile: args.envFile, prefix: args.prefix });
  if (answer.status === "skip") {
    process.stdout.write(`install.sh: preflight: the port check is skipped (${answer.reason})\n`);
    return 0;
  }
  if (answer.status === "refuse") {
    process.stderr.write(`install.sh: preflight: ${answer.reason}\n`);
    return 1;
  }
  return 0;
}

if (isEntryPoint(import.meta.url)) {
  main().then((code) => process.exit(code));
}
