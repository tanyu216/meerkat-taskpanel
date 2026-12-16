/**
 * The temp-directory + `install.sh` runner every install suite shares.
 *
 * Fifteen suites had grown their own `makeTempDir` (identical bodies, different
 * prefixes) and nine their own `runInstall` (two shapes: one defaulting the
 * taskd-guard bypass, one taking the env verbatim). Both are one behaviour, so
 * this module owns them and a suite names only what actually differs: its temp
 * prefix, and whether it wants the install defaults.
 *
 * `node-check.test.mjs` keeps its own runner on purpose — it builds `HOME`,
 * `PATH` and `MEERKAT_TASKPANEL_TARGET_HOME` around a fake toolchain, which is a
 * different question rather than a variation of this one.
 */

import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { baseEnv } from "../../helpers/base-env.mjs";

/** The repository root — `test/install/helpers/` is three levels down. */
export const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../../..");

const INSTALL_CLI = join(ROOT, "scripts", "install", "cli.mjs");

/**
 * @param {{prefix?: string, installDefaults?: Record<string, string>}} [options]
 * @returns {{makeTempDir: (prefix?: string) => string, kindConfigDirFor: (home: string) => string, runInstall: (args: string[], env?: Record<string, string>) => import('node:child_process').SpawnSyncReturns<string>, runInstallWithInput: (args: string[], input: string, env?: Record<string, string>) => import('node:child_process').SpawnSyncReturns<string>, cleanup: () => void}}
 */
export function createInstallHarness({
  prefix = "meerkat-taskpanel-",
  // The contract's test-only bypasses (`docs/scheduling.md`, `docs/events.md`):
  // an install really does load an OS unit for the taskd guard, and its hub stop
  // resolves a board and signals a process — a test must never do either. A suite
  // that tests one of those steps overrides the matching key with "".
  installDefaults = {
    MEERKAT_TASKPANEL_SKIP_TASKD_SERVICE: "1",
    MEERKAT_TASKPANEL_SKIP_HUB_STOP: "1",
    // The installer enables the supervisor by default, and a test must never load a real
    // OS unit. `none` is the installer's own "write the units, start nothing" action, so a
    // suite that is not about the enable path keeps the old plain-install behaviour without
    // a hidden switch. `supervisor-enable.test.mjs` opts out (installDefaults: {}) and runs
    // the real plans against a fake manager.
    MEERKAT_TASKPANEL_SUPERVISOR: "none",
  },
} = {}) {
  const dirs = [];

  // The installer seeds `<repo>/.env` by default, and writes one per-kind config
  // beside the program root. Every test gets its own temp paths instead, so a
  // run never writes the checkout (or reads a developer's real config). A suite
  // can still override either through `env`.
  const envDir = mkdtempSync(join(tmpdir(), "meerkat-taskpanel-env-"));
  dirs.push(envDir);
  const defaults = {
    ...installDefaults,
    MEERKAT_TASKPANEL_ENV_FILE: join(envDir, ".env"),
  };

  // One config dir per target home, created on demand. Agent-only installs would
  // otherwise write into the checkout (their program root); keying by home keeps
  // two installs in one test apart and keeps the home itself clean.
  const kindDirs = new Map();
  const kindConfigDirFor = (home) => {
    const key = resolve(home);
    let dir = kindDirs.get(key);
    if (dir === undefined) {
      dir = mkdtempSync(join(tmpdir(), "meerkat-taskpanel-kind-config-"));
      dirs.push(dir);
      kindDirs.set(key, dir);
    }
    return dir;
  };

  /** The home an install targets: `--prefix` first, then the env spelling. */
  const targetHomeOf = (args, env) => {
    const index = args.indexOf("--prefix");
    if (index !== -1 && typeof args[index + 1] === "string" && args[index + 1] !== "") {
      return resolve(args[index + 1]);
    }
    const fromEnv = env.MEERKAT_TASKPANEL_TARGET_HOME;
    return typeof fromEnv === "string" && fromEnv !== "" ? resolve(fromEnv) : null;
  };

  /** Point the installer at a temp per-kind dir unless the caller named one. */
  const withKindConfig = (args, env) => {
    const merged = { ...defaults, ...env };
    if (Object.hasOwn(merged, "MEERKAT_TASKPANEL_CONFIG_DIR")) return merged;
    const home = targetHomeOf(args, merged);
    if (home !== null) merged.MEERKAT_TASKPANEL_CONFIG_DIR = kindConfigDirFor(home);
    return merged;
  };

  const makeTempDir = (override = prefix) => {
    const dir = mkdtempSync(join(tmpdir(), override));
    dirs.push(dir);
    return dir;
  };

  const runInstall = (args, env = {}) =>
    spawnSync(process.execPath, [INSTALL_CLI, ...args], {
      cwd: ROOT,
      encoding: "utf8",
      env: baseEnv({
        MEERKAT_TASKPANEL_INVOKED_VIA: "install.sh",
        ...withKindConfig(args, env),
      }),
    });

  /**
   * Like `runInstall`, but feeds stdin. `install.sh --interactive` reads its
   * answers from stdin even when it is a pipe, which is how the wizard is
   * tested without a pty. EOF cancels, so a truncated input cannot hang.
   */
  const runInstallWithInput = (args, input, env = {}) =>
    spawnSync(process.execPath, [INSTALL_CLI, ...args], {
      cwd: ROOT,
      encoding: "utf8",
      input,
      env: baseEnv({
        MEERKAT_TASKPANEL_INVOKED_VIA: "install.sh",
        ...withKindConfig(args, env),
      }),
    });

  const cleanup = () => {
    for (const dir of dirs) rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  };

  return { makeTempDir, kindConfigDirFor, runInstall, runInstallWithInput, cleanup };
}
