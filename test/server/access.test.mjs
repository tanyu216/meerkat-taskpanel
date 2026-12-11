/**
 * The Access panel's server half: the policy store and `GET|PUT /api/v1/access`.
 *
 * Three properties matter more than any payload:
 *
 *   * **the two defaults** — allow-list off, seeded with the two private ranges;
 *   * **persistence** — a save writes the install-root `.env`, and a fresh
 *     `taskd` on the same directory reads it back;
 *   * **locality** — the read returns the bearer token, so both verbs are
 *     loopback-only and an environment-owned policy refuses a save rather than
 *     letting the panel believe it stuck.
 */

import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { after, describe, it } from "node:test";

import { authorize } from "../../src/server/auth.mjs";
import { isAddressAllowed } from "../../src/server/cidr.mjs";
import {
  allowListFrom,
  readAccessConfig,
  validateCidrs,
  writeAccessConfig,
  writeEnvKeys,
} from "../../src/server/access-config.mjs";
import { createTaskd } from "../../src/server/index.mjs";
import { loadEnvFile } from "../../src/foundation/env-config.mjs";
import { assertPosixMode } from "../helpers/cross-platform.mjs";
import { ALLOW_CIDRS_ENV } from "../../src/foundation/constants.mjs";

const tempDirs = [];
const servers = [];

function tempDir() {
  const dir = mkdtempSync(join(tmpdir(), "meerkat-taskpanel-access-"));
  tempDirs.push(dir);
  return dir;
}

/** The parsed `.env` values a fresh board would see. */
function varsOf(envFile) {
  return existsSync(envFile) ? loadEnvFile({ flag: envFile, env: {} }).vars : new Map();
}

async function start(options = {}) {
  const dataDir = options.dataDir ?? tempDir();
  const envFile = join(dataDir, ".env");
  const taskd = await createTaskd({
    host: "127.0.0.1",
    port: 0,
    env: {},
    dataDir,
    envFile,
    envVars: varsOf(envFile),
    ...options,
  });
  servers.push(taskd);
  return taskd;
}

after(async () => {
  for (const taskd of servers) await taskd.close();
  for (const dir of tempDirs) rmSync(dir, { recursive: true, force: true });
});

async function call(taskd, method, path, body) {
  const response = await fetch(`${taskd.url}${path}`, {
    method,
    headers: body === undefined ? {} : { "content-type": "application/json" },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const text = await response.text();
  return { status: response.status, body: text === "" ? null : JSON.parse(text) };
}

const dataOf = (result) => {
  assert.equal(result.body.ok, true, JSON.stringify(result.body));
  return result.body.data;
};

describe("server/access-config — defaults and validation", () => {
  it("defaults to an off list seeded with the two private ranges", () => {
    const envFile = join(tempDir(), ".env");
    const config = readAccessConfig({ envFile, envVars: new Map(), env: {} });
    assert.deepEqual(config, {
      enabled: false,
      cidrs: ["192.168.0.0/16", "10.0.0.0/8"],
      source: "default",
      file: envFile,
    });
    assert.deepEqual(allowListFrom(config), { configured: false, rules: [], invalid: [] });
  });

  it("keeps an enabled empty list as deny-all, not as 'no list'", () => {
    const parsed = allowListFrom({ enabled: true, cidrs: [] });
    assert.deepEqual(parsed, { configured: true, rules: [], invalid: [] });
    assert.equal(isAddressAllowed("10.0.0.7", parsed), false);
  });

  it("treats a process-environment list as env-owned", () => {
    const config = readAccessConfig({
      envFile: join(tempDir(), ".env"),
      envVars: new Map(),
      env: { [ALLOW_CIDRS_ENV]: "10.0.0.0/8, 2001:db8::/32" },
    });
    assert.equal(config.source, "env");
    assert.equal(config.enabled, true);
    assert.deepEqual(config.cidrs, ["10.0.0.0/8", "2001:db8::/32"]);
    assert.equal(config.file, null);
  });

  it("reads the file layer and keeps an explicitly empty list as deny-all", () => {
    const envFile = join(tempDir(), ".env");
    const config = readAccessConfig({
      envFile,
      envVars: new Map([
        ["TASKD_ALLOW_LIST_ENABLED", "true"],
        ["TASKD_ALLOW_CIDRS", ""],
      ]),
      env: {},
    });
    assert.equal(config.source, "file");
    assert.equal(config.enabled, true);
    assert.deepEqual(config.cidrs, []);
    assert.equal(isAddressAllowed("10.0.0.7", allowListFrom(config)), false);
  });

  it("refuses an invalid range instead of dropping it", () => {
    assert.throws(() => validateCidrs(["10.0.0.0/8", "not-a-range"]), (err) => {
      assert.equal(err.code, "VALIDATION_FAILED");
      assert.equal(err.details.field, "allow_list.cidrs");
      return true;
    });
    assert.throws(() => validateCidrs([""]), (err) => err.code === "VALIDATION_FAILED");
    assert.throws(() => validateCidrs("10.0.0.0/8"), (err) => err.code === "VALIDATION_FAILED");
  });

  it("trims and de-duplicates a valid list, preserving order", () => {
    assert.deepEqual(validateCidrs([" 10.0.0.0/8 ", "192.168.0.0/16", "10.0.0.0/8"]), [
      "10.0.0.0/8",
      "192.168.0.0/16",
    ]);
  });
});

describe("server/access — the HTTP surface", () => {
  it("answers the persisted token and the default policy", async () => {
    const dataDir = tempDir();
    const taskd = await start({ dataDir });
    const data = dataOf(await call(taskd, "GET", "/api/v1/access"));
    assert.equal(data.token, taskd.token);
    assert.equal(data.source, "default");
    assert.deepEqual(data.allow_list, {
      enabled: false,
      cidrs: ["192.168.0.0/16", "10.0.0.0/8"],
    });
    assert.equal(data.config_file, join(dataDir, ".env"));
  });

  it("saves the switch and the ranges, and a fresh taskd reads them back", async () => {
    const dataDir = tempDir();
    const envFile = join(dataDir, ".env");
    const first = await start({ dataDir });
    const saved = dataOf(
      await call(first, "PUT", "/api/v1/access", {
        allow_list: { enabled: true, cidrs: ["10.0.0.0/8"] },
      }),
    );
    assert.deepEqual(saved.allow_list, { enabled: true, cidrs: ["10.0.0.0/8"] });
    assert.equal(saved.source, "file");

    assert.equal(existsSync(envFile), true);
    const text = readFileSync(envFile, "utf8");
    assert.match(text, /^TASKD_ALLOW_LIST_ENABLED=true$/m);
    assert.match(text, /^TASKD_ALLOW_CIDRS=10\.0\.0\.0\/8$/m);
    assertPosixMode(envFile, 0o600);

    // The running policy took effect without a restart.
    const meta = dataOf(await call(first, "GET", "/meta"));
    assert.equal(meta.capabilities.allow_list, true);

    await first.close();
    servers.splice(servers.indexOf(first), 1);

    const second = await start({ dataDir });
    const restored = dataOf(await call(second, "GET", "/api/v1/access"));
    assert.equal(restored.source, "file");
    assert.deepEqual(restored.allow_list, { enabled: true, cidrs: ["10.0.0.0/8"] });
    assert.equal(dataOf(await call(second, "GET", "/meta")).capabilities.allow_list, true);
  });

  it("does not chmod the install root when it writes the config file", async () => {
    const dataDir = tempDir();
    const before = statSync(dataDir).mode & 0o777;
    const taskd = await start({ dataDir });
    await call(taskd, "PUT", "/api/v1/access", {
      allow_list: { enabled: false, cidrs: ["10.0.0.0/8"] },
    });
    assert.equal(statSync(dataDir).mode & 0o777, before, "the parent directory keeps its mode");
  });

  it("skips chmodSync on win32 and calls chmodSync on POSIX when writing access config", () => {
    const dir = tempDir();
    const envFile = join(dir, ".env");

    // On win32, an injected chmod that throws EPERM must never be called.
    const winCalls = [];
    const failChmod = (target, mode) => {
      winCalls.push({ target, mode });
      throw Object.assign(new Error("chmod unsupported on win32"), { code: "EPERM" });
    };
    writeAccessConfig({ envFile, enabled: true, cidrs: ["10.0.0.0/8"], platform: "win32", chmod: failChmod });
    assert.match(readFileSync(envFile, "utf8"), /TASKD_ALLOW_LIST_ENABLED=true/);
    writeEnvKeys(envFile, { TASKD_ALLOW_LIST_ENABLED: "false" }, { platform: "win32", chmod: failChmod });
    assert.match(readFileSync(envFile, "utf8"), /TASKD_ALLOW_LIST_ENABLED=false/);
    assert.deepEqual(winCalls, [], "win32 must not call chmodSync");

    // On POSIX, the injected chmod seam must be invoked with 0o600.
    const posixCalls = [];
    const spyChmod = (target, mode) => {
      posixCalls.push({ target, mode });
    };
    writeAccessConfig({ envFile, enabled: true, cidrs: ["10.0.0.0/8"], platform: "linux", chmod: spyChmod });
    assert.equal(posixCalls.length >= 1, true, "POSIX writeAccessConfig must invoke chmodSync");
    assert.equal(posixCalls[0].mode, 0o600);
    const beforeKeys = posixCalls.length;
    writeEnvKeys(envFile, { TASKD_ALLOW_LIST_ENABLED: "false" }, { platform: "linux", chmod: spyChmod });
    assert.equal(posixCalls.length > beforeKeys, true, "POSIX writeEnvKeys must invoke chmodSync");
  });

  it("refuses an invalid range and leaves the saved policy untouched", async () => {
    const dataDir = tempDir();
    const taskd = await start({ dataDir });
    const result = await call(taskd, "PUT", "/api/v1/access", {
      allow_list: { enabled: true, cidrs: ["10.0.0.0/8", "10.0.0.0/99"] },
    });
    assert.equal(result.status, 400);
    assert.equal(result.body.error.code, "VALIDATION_FAILED");
    assert.equal(existsSync(join(dataDir, ".env")), false);

    const current = dataOf(await call(taskd, "GET", "/api/v1/access"));
    assert.deepEqual(current.allow_list, {
      enabled: false,
      cidrs: ["192.168.0.0/16", "10.0.0.0/8"],
    });
  });

  it("rotates the token in the same save when asked", async () => {
    const taskd = await start({ dataDir: tempDir() });
    const before = taskd.token;
    const saved = dataOf(
      await call(taskd, "PUT", "/api/v1/access", {
        allow_list: { enabled: false, cidrs: ["192.168.0.0/16", "10.0.0.0/8"] },
        rotate_token: true,
      }),
    );
    assert.equal(saved.rotated, true);
    assert.notEqual(saved.token, before);
    assert.equal(saved.token, taskd.token);
    assert.equal(dataOf(await call(taskd, "GET", "/api/v1/access")).token, saved.token);
  });

  it("refuses a save when the process environment owns the policy", async () => {
    const dataDir = tempDir();
    const taskd = await start({
      dataDir,
      env: { [ALLOW_CIDRS_ENV]: "10.0.0.0/8" },
    });
    const current = dataOf(await call(taskd, "GET", "/api/v1/access"));
    assert.equal(current.source, "env");
    assert.deepEqual(current.allow_list, { enabled: true, cidrs: ["10.0.0.0/8"] });

    const refused = await call(taskd, "PUT", "/api/v1/access", {
      allow_list: { enabled: false, cidrs: [] },
    });
    assert.equal(refused.status, 400);
    assert.equal(refused.body.error.code, "VALIDATION_FAILED");
    assert.equal(refused.body.error.details.reason, "env_managed");
    assert.equal(existsSync(join(dataDir, ".env")), false);
  });

  it("keeps both verbs loopback-only", () => {
    const remote = { socket: { remoteAddress: "10.0.0.7" }, headers: {} };
    const verdict = authorize({
      req: remote,
      url: new URL("http://board/api/v1/access"),
      token: "td_x",
      loopbackOnly: true,
      allowList: { configured: false, rules: [], invalid: [] },
    });
    assert.equal(verdict.ok, false);
    assert.equal(verdict.status, 403);
    assert.equal(verdict.payload.error.details.reason, "loopback_only");
  });
});
