/**
 * The install preflight (BM-18): a check that can fail must fail *before any
 * state is written*, with a message that names the remedy.
 *
 * Two families, both anchored on this repo's own surface:
 *
 * - **Paths** — a destination that is a regular file where a directory must go,
 *   or a prefix that cannot be written, fails the run before the `.env` seed or
 *   the first skill copy (bash level, portable).
 * - **Port occupation** — when the run would load the taskd guard, a port held
 *   by something that does not answer `/health` as a board refuses the run
 *   before any write; a board-shaped listener is left to the guard step's own
 *   "already serving" report, exactly as an upgrade with a running board needs.
 *
 * The refuse leg is the only end-to-end wiring test: it exits before the guard
 * step could ever run, so no service manager is touched. Every other port leg
 * exercises the helper directly with injected probes, which is why they are
 * safe on a machine where the guard would really load.
 */

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createServer } from "node:http";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { once } from "node:events";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { after, describe, it } from "node:test";

import { readPortSetting, portPreflight } from "../../scripts/install/lib/port-preflight.mjs";
import { createInstallHarness } from "./helpers/install-harness.mjs";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const dirs = [];

after(() => {
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
});

function tempDir(prefix) {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  dirs.push(dir);
  return dir;
}

/** Listen on an ephemeral port; resolves [server, port]. Caller closes. */
async function listen(makeServer) {
  const server = makeServer();
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  return [server, server.address().port];
}

// ---------------------------------------------------------------------------
// The env-file port setting
// ---------------------------------------------------------------------------

describe("readPortSetting", () => {
  it("reads TASKD_PORT from the file the board will read", () => {
    const file = join(tempDir("tp-preflight-env-"), ".env");
    writeFileSync(file, "# TASKD_PORT=9527\nTASKD_PORT=9999\n", "utf8");
    assert.deepEqual(readPortSetting(file), { ok: true, port: 9999 });
  });

  it("accepts the export spelling, strips quotes and inline comments, and uses last-write-wins", () => {
    const file = join(tempDir("tp-preflight-env-"), ".env");
    writeFileSync(file, 'TASKD_PORT=9527\nexport TASKD_PORT="9777" # override\n', "utf8");
    assert.deepEqual(readPortSetting(file), { ok: true, port: 9777 });
  });

  it("answers no port for a missing file or an absent setting", () => {
    assert.deepEqual(readPortSetting(join(tempDir("tp-preflight-env-"), "absent.env")), { ok: true, port: null });
    const file = join(tempDir("tp-preflight-env-"), ".env");
    writeFileSync(file, "TASKD_URL=http://127.0.0.1:9527\n", "utf8");
    assert.deepEqual(readPortSetting(file), { ok: true, port: null });
  });

  it("refuses a non-numeric setting instead of probing a made-up port", () => {
    const file = join(tempDir("tp-preflight-env-"), ".env");
    writeFileSync(file, "TASKD_PORT=not-a-port\n", "utf8");
    const answer = readPortSetting(file);
    assert.equal(answer.ok, false);
    assert.match(answer.error, /TASKD_PORT/);
    assert.match(answer.error, /not-a-port/);
  });
});

// ---------------------------------------------------------------------------
// The helper's decision, with injected probes
// ---------------------------------------------------------------------------

describe("portPreflight — the decision", () => {
  const proceed = (answer) => assert.deepEqual(answer, { status: "proceed" });

  it("skips where no service manager exists (the guard cannot load)", async () => {
    const answer = await portPreflight({ planFn: () => null, portProbe: async () => true });
    assert.deepEqual(answer, { status: "skip", reason: "no service manager" });
  });

  it("proceeds when the port is free", async () => {
    proceed(await portPreflight({ planFn: () => ({ manager: "fake" }), portProbe: async () => false }));
  });

  it("proceeds when a board answers /health on the port (the guard step owns it)", async () => {
    proceed(
      await portPreflight({
        planFn: () => ({ manager: "fake" }),
        portProbe: async () => true,
        healthProbe: async () => true,
      }),
    );
  });

  it("refuses a port held by something that is not a board, with both remedies", async () => {
    const answer = await portPreflight({
      planFn: () => ({ manager: "fake" }),
      portProbe: async () => true,
      healthProbe: async () => false,
      envFile: "/some/.env",
      port: 9527,
    });
    assert.equal(answer.status, "refuse");
    assert.match(answer.reason, /9527/);
    assert.match(answer.reason, /TASKD_PORT/);
    assert.match(answer.reason, /\/some\/\.env/);
  });

  it("refuses an invalid TASKD_PORT before probing anything", async () => {
    const file = join(tempDir("tp-preflight-env-"), ".env");
    writeFileSync(file, "TASKD_PORT=nope\n", "utf8");
    let probed = false;
    const answer = await portPreflight({
      planFn: () => ({ manager: "fake" }),
      portProbe: async () => {
        probed = true;
        return false;
      },
      envFile: file,
    });
    assert.equal(answer.status, "refuse");
    assert.equal(probed, false, "nothing was probed");
    assert.match(answer.reason, /TASKD_PORT/);
  });

  it("the real probes agree with the helpers: free is free, a plain HTTP server is not a board", async () => {
    const [dead, freePort] = await listen(() => createServer((_req, res) => {
      res.writeHead(404, { "content-type": "text/html" });
      res.end("<html>not a board</html>\n");
    }));
    try {
      const answer = await portPreflight({
        planFn: () => ({ manager: "fake" }),
        envFile: join(tempDir("tp-preflight-env-"), ".env"),
        port: freePort,
      });
      assert.equal(answer.status, "refuse");
      assert.match(answer.reason, new RegExp(String(freePort)));
    } finally {
      dead.close();
    }
    // A port nothing holds, right next to the one that was occupied.
    const answer = await portPreflight({
      planFn: () => ({ manager: "fake" }),
      envFile: join(tempDir("tp-preflight-env-"), ".env"),
      port: freePort + 1,
    });
    proceed(answer);
  });
});

// ---------------------------------------------------------------------------
// The install.sh wiring — refusal happens before any state is written
// ---------------------------------------------------------------------------

describe("install.sh preflight — fails before any write (BM-18)", () => {
  const { makeTempDir, cleanup } = createInstallHarness({ prefix: "meerkat-taskpanel-preflight-" });
  after(cleanup);

  /**
   * Run install.sh the way the guard step would really run (no taskd bypass),
   * with the supervisor inert and every writable location in the sandbox.
   */
  function runInstall(args, env = {}) {
    return spawnSync("bash", [join(ROOT, "install.sh"), ...args], {
      cwd: ROOT,
      encoding: "utf8",
      env: {
        ...process.env,
        MEERKAT_TASKPANEL_SUPERVISOR: "none",
        MEERKAT_TASKPANEL_SKIP_HUB_STOP: "1",
        ...env,
      },
    });
  }

  it("a foreign listener on the configured port refuses the run before anything is written", async () => {
    const [foreign, port] = await listen(() => createServer((_req, res) => {
      res.writeHead(404);
      res.end("nope\n");
    }));
    try {
      const home = makeTempDir();
      const envFile = join(makeTempDir(), ".env");
      const seededEnv = `TASKD_PORT=${port}\n`;
      writeFileSync(envFile, seededEnv, "utf8");
      const run = runInstall(["--target", "claude", "--prefix", home, "--yes"], {
        MEERKAT_TASKPANEL_ENV_FILE: envFile,
        MEERKAT_TASKPANEL_SKIP_TASKD_SERVICE: "",
      });
      assert.notEqual(run.status, 0);
      assert.match(run.stderr, /preflight/);
      assert.match(run.stderr, new RegExp(String(port)));
      assert.match(run.stderr, /TASKD_PORT/);
      // Nothing was written: no skill tree, and the env file the run was given
      // carries only what it carried before — the seed never ran.
      assert.equal(spawnSync("bash", ["-c", `[ ! -e "$1" ]`, "_", join(home, ".claude")]).status, 0, "no skills were installed");
      assert.equal(readFileSync(envFile, "utf8"), seededEnv, "the .env seed never ran");
    } finally {
      foreign.close();
    }
  });

  it("a file where a skill directory must go refuses the run before anything is written", () => {
    const home = makeTempDir();
    const envFile = join(makeTempDir(), ".env");
    mkdirSync(join(home, ".claude"), { recursive: true });
    writeFileSync(join(home, ".claude", "skills"), "not a directory\n", "utf8");
    const run = runInstall(["--target", "claude", "--prefix", home, "--yes"], {
      MEERKAT_TASKPANEL_ENV_FILE: envFile,
    });
    assert.notEqual(run.status, 0);
    assert.match(run.stderr, /preflight/);
    assert.match(run.stderr, /not a directory/);
    assert.match(run.stderr, /--prefix/);
    assert.equal(spawnSync("bash", ["-c", `[ ! -e "$1" ]`, "_", envFile]).status, 0, "the .env seed never ran");
  });

  it("a file blocking an ancestor of a skill directory (e.g. antigravity) refuses before any write", () => {
    const home = makeTempDir();
    const envFile = join(makeTempDir(), ".env");
    mkdirSync(join(home, ".gemini"), { recursive: true });
    writeFileSync(join(home, ".gemini", "config"), "not a directory\n", "utf8");
    const run = runInstall(["--target", "antigravity", "--prefix", home, "--yes"], {
      MEERKAT_TASKPANEL_ENV_FILE: envFile,
    });
    assert.notEqual(run.status, 0);
    assert.match(run.stderr, /preflight/);
    assert.match(run.stderr, /not a directory/);
    assert.match(run.stderr, /\.gemini\/config/);
    assert.equal(spawnSync("bash", ["-c", `[ ! -e "$1" ]`, "_", envFile]).status, 0, "the .env seed never ran");
  });

  it("an unwritable prefix refuses the run before anything is written", (t) => {
    if (process.getuid?.() === 0) {
      t.skip("root bypasses POSIX mode 0555");
      return;
    }
    const home = makeTempDir();
    const envFile = join(makeTempDir(), ".env");
    const locked = join(home, "locked-home");
    mkdirSync(locked, { recursive: true });
    chmodSync(locked, 0o555);
    try {
      const run = runInstall(["--target", "claude", "--prefix", locked, "--yes"], {
        MEERKAT_TASKPANEL_ENV_FILE: envFile,
      });
      assert.notEqual(run.status, 0);
      assert.match(run.stderr, /preflight/);
      assert.match(run.stderr, /not writable|writable/);
      assert.equal(spawnSync("bash", ["-c", `[ ! -e "$1" ]`, "_", envFile]).status, 0, "the .env seed never ran");
    } finally {
      chmodSync(locked, 0o755);
    }
  });

  it("a server tree blocked by a regular file refuses the run before anything is written", () => {
    const home = makeTempDir();
    const envFile = join(makeTempDir(), ".env");
    writeFileSync(join(home, ".meerkat-taskpanel"), "occupied\n", "utf8");
    const run = runInstall(["--target", "claude,server", "--prefix", home, "--yes", "--skip-web-build"], {
      MEERKAT_TASKPANEL_ENV_FILE: envFile,
    });
    assert.notEqual(run.status, 0);
    assert.match(run.stderr, /preflight/);
    assert.match(run.stderr, /\.meerkat-taskpanel/);
  });
});
