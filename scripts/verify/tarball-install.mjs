#!/usr/bin/env node
/**
 * Install the packed tarball into a throwaway prefix and run it.
 *
 * `npm pack` proves what a tarball *contains*; this proves it *installs and boots*
 * — the layer npm users actually meet. The install is offline by construction: a
 * dead registry is pinned in the environment, so anything the tarball forgot to
 * carry fails here instead of being quietly fetched from the network.
 *
 *   node scripts/verify/tarball-install.mjs                       # pack, install, boot
 *   node scripts/verify/tarball-install.mjs --tarball dist/x.tgz  # reuse another build's tarball
 *   node scripts/verify/tarball-install.mjs --expected-version 0.1.2
 *
 * Interactive on the host is fine only if `npm pack` and `npm install` can run
 * (they use the host's npm); the authoritative run is the container suite.
 *
 * Exit: 0 ok · 1 a check failed · 2 usage or an unreadable input.
 *
 * Node builtins only; no dependencies, no network.
 */

import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";

import { isEntryPoint } from "../../src/foundation/entry-guard.mjs";
import { npmSpawnSpec } from "../../src/foundation/fs-atomic.mjs";
import { scrubEnv } from "./lib/scrub-env.mjs";
import { smokeInstalledBoard } from "./lib/installed-board.mjs";

/** Repository root, resolved from this file (`scripts/verify/`). */
export const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../..");

const PACK_MANIFEST = join(ROOT, "scripts", "release", "pack-manifest.mjs");

/**
 * Run the whole check.
 *
 * @param {{tarball?: string, expectedVersion?: string, stubWebDist?: boolean, keep?: boolean, log?: (line: string) => void}} options
 * @returns {Promise<{version: string, tarball: string, prefix: string}>}
 */
export async function verifyTarballInstall({
  tarball,
  expectedVersion,
  stubWebDist = false,
  keep = false,
  log = () => {},
}) {
  const check = (condition, label) => {
    if (!condition) throw new Error(label);
    log(`OK ${label}`);
  };

  let createdWebDistDir = false;
  let createdWebIndex = false;
  let autoPackedTarball = null;
  let prefix = null;

  const webDistDir = join(ROOT, "web", "dist");
  const webIndex = join(webDistDir, "index.html");

  try {
    let file = tarball === undefined ? null : resolve(tarball);
    if (file !== null && existsSync(file) && statSync(file).isDirectory()) {
      const tgzs = readdirSync(file)
        .filter((entry) => entry.endsWith(".tgz"))
        .sort();
      check(tgzs.length === 1, `tarball directory contains exactly one .tgz (found ${tgzs.length} in ${file})`);
      file = join(file, tgzs[0]);
    }
    if (file === null) {
      if (stubWebDist && !existsSync(webIndex)) {
        createdWebDistDir = !existsSync(webDistDir);
        mkdirSync(webDistDir, { recursive: true });
        writeFileSync(webIndex, '<!doctype html><div id="app"></div>\n', "utf8");
        createdWebIndex = true;
      }
      const packSpec = npmSpawnSpec(["pack", "--silent", "--ignore-scripts"]);
      const packed = spawnSync(packSpec.command, packSpec.args, {
        cwd: ROOT,
        encoding: "utf8",
        env: scrubEnv(),
        ...packSpec.options,
      });
      check(packed.status === 0, `npm pack exits 0 (${(packed.stderr ?? "").trim()})`);
      const name = (packed.stdout ?? "").trim().split(/\r?\n/).pop()?.trim();
      check(typeof name === "string" && name.endsWith(".tgz"), `npm pack names a tarball (got '${name}')`);
      file = join(ROOT, name);
      autoPackedTarball = file;
    }

    const manifestArgs = [PACK_MANIFEST, file];
    if (expectedVersion !== undefined) manifestArgs.push("--expected-version", expectedVersion);
    const manifest = spawnSync(process.execPath, manifestArgs, { cwd: ROOT, encoding: "utf8", env: scrubEnv() });
    check(manifest.status === 0, `the tarball's manifest check passes (${(manifest.stderr ?? "").trim()})`);

    prefix = mkdtempSync(join(tmpdir(), "meerkat-tarball-install-"));
    writeFileSync(
      join(prefix, "package.json"),
      `${JSON.stringify({ name: "meerkat-tarball-smoke", private: true, version: "0.0.0" }, null, 2)}\n`,
      "utf8",
    );

    // Offline twice over: `--offline` forbids the cache-fetch path, and the registry
    // points at a closed port, so a tarball that depends on anything remote fails
    // here rather than succeeding on the runner's network.
    const installEnv = {
      ...scrubEnv(),
      npm_config_registry: "http://127.0.0.1:9",
      npm_config_audit: "false",
      npm_config_fund: "false",
    };
    const installArgs = ["install", "--prefix", prefix, "--no-save", "--ignore-scripts", "--no-audit", "--no-fund", file];
    const offlineSpec = npmSpawnSpec([...installArgs, "--offline"], { env: installEnv });
    let install = spawnSync(offlineSpec.command, offlineSpec.args, {
      cwd: prefix,
      encoding: "utf8",
      env: installEnv,
      ...offlineSpec.options,
    });
    if (install.status !== 0) {
      log(`the offline install failed; retrying without --offline against a dead registry`);
      const retrySpec = npmSpawnSpec(installArgs, { env: installEnv });
      install = spawnSync(retrySpec.command, retrySpec.args, {
        cwd: prefix,
        encoding: "utf8",
        env: installEnv,
        ...retrySpec.options,
      });
    }
    check(install.status === 0, `npm install from the tarball exits 0 (${(install.stderr ?? "").trim().slice(0, 800)})`);

    const packageRoot = join(prefix, "node_modules", "meerkat-taskpanel");
    const installed = JSON.parse(readFileSync(join(packageRoot, "package.json"), "utf8"));
    if (expectedVersion !== undefined) {
      check(installed.version === expectedVersion, `the installed package is ${expectedVersion} (got '${installed.version}')`);
    }

    const smoke = await smokeInstalledBoard({ packageRoot, expectedVersion, log });
    check(smoke.version === installed.version, "the installed CLI and the installed manifest agree");

    return { version: installed.version, tarball: file, prefix };
  } finally {
    if (!keep && prefix !== null) rmSync(prefix, { recursive: true, force: true });
    if (!keep && stubWebDist && autoPackedTarball !== null) rmSync(autoPackedTarball, { force: true });
    if (createdWebDistDir) rmSync(webDistDir, { recursive: true, force: true });
    else if (createdWebIndex) rmSync(webIndex, { force: true });
  }
}

async function main(argv) {
  const { values } = parseArgs({
    args: argv,
    options: {
      tarball: { type: "string" },
      "expected-version": { type: "string" },
      "expected-version-env": { type: "string" },
      "stub-web-dist": { type: "boolean", default: false },
      keep: { type: "boolean", default: false },
      help: { type: "boolean", short: "h", default: false },
    },
    allowPositionals: false,
  });

  if (values.help) {
    process.stdout.write(
      "Usage: node scripts/verify/tarball-install.mjs [--tarball <file.tgz|dir>] [--expected-version <x.y.z> | --expected-version-env <VAR>] [--stub-web-dist] [--keep]\n\n" +
        "Packs (or reuses) the release tarball, installs it into a throwaway prefix with no\n" +
        "network, then boots the installed board and checks /health and the static shell.\n",
    );
    return 0;
  }

  let expectedVersion = values["expected-version"];
  if (expectedVersion === undefined && values["expected-version-env"] !== undefined) {
    const envVal = (process.env[values["expected-version-env"]] ?? "").trim();
    if (envVal === "") {
      process.stderr.write(`tarball-install: FAIL — env var ${values["expected-version-env"]} is unset or empty\n`);
      return 2;
    }
    expectedVersion = envVal;
  }

  try {
    const result = await verifyTarballInstall({
      tarball: values.tarball,
      expectedVersion,
      stubWebDist: values["stub-web-dist"],
      keep: values.keep,
      log: (line) => process.stdout.write(`  ${line}\n`),
    });
    process.stdout.write(`tarball-install: OK — ${result.version} from ${result.tarball}\n`);
    return 0;
  } catch (error) {
    process.stderr.write(`tarball-install: FAIL — ${error.message}\n`);
    return 1;
  }
}

// Guarded so the module can be imported by the test suite without installing anything.
if (isEntryPoint(import.meta.url)) {
  process.exit(await main(process.argv.slice(2)));
}
