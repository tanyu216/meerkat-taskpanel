/**
 * `taskctl board` — the local read of the board's runtime pointer.
 *
 * Three properties are the whole point of the command, and each has a case here:
 *
 *   * it needs **no identity** and never autostarts (it must work on a machine
 *     with no board, which is exactly when an agent asks);
 *   * "not running" is an **answer**, not a failure — exit 0;
 *   * `--url` is a pin: the runtime pointer is not consulted behind it.
 */

import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import test, { after, describe, it } from "node:test";

import { cleanupTempDirs, closedPortUrl, dataOf, makeTempDir, runCli, withCli } from "./helpers/cli-harness.mjs";

after(cleanupTempDirs);

describe("cli/board — no board", () => {
  it("answers running:false, exit 0, with no --actor-kind and no autostart", () => {
    const run = runCli(["board", "--json"], { noIdentity: true, env: { TASKD_NO_AUTOSTART: "1" } });
    assert.equal(run.status, 0, run.stderr);
    assert.equal(run.stderr, "");
    const data = dataOf(run);
    assert.deepEqual(Object.keys(data).sort(), ["runtime", "schema_version", "version"]);
    assert.equal(data.runtime.running, false);
    assert.equal(data.runtime.pointer, null);
    assert.equal(typeof data.runtime.data_dir, "string");
    assert.match(data.runtime.note, /no readable runtime pointer/);
  });

  it("prints the human form without failing", () => {
    const run = runCli(["board"], { noIdentity: true });
    assert.equal(run.status, 0, run.stderr);
    assert.match(run.stdout, /^board: not running$/m);
  });

  it("shows its own help", () => {
    const run = runCli(["board", "--help"], { noUrl: true });
    assert.equal(run.status, 0, run.stderr);
    assert.match(run.stdout, /^Usage: taskctl board /m);
    assert.match(run.stdout, /Global options:/);
  });
});

describe("cli/board — a live board", () => {
  it("reports the pointer the client actually uses", async () => {
    await withCli(async ({ runNoUrl, url, dataDir, taskd }) => {
      const run = runNoUrl(["board", "--json"]);
      assert.equal(run.status, 0, run.stderr);
      const runtime = dataOf(run).runtime;
      assert.equal(runtime.running, true);
      assert.equal(runtime.url, url);
      assert.equal(runtime.pointer, taskd.pointerPath);
      assert.equal(runtime.data_dir, dataDir);
      assert.equal(runtime.pid, taskd.pid);
      assert.equal(runtime.note, null);
    });
  });

  it("treats --url as a pin and does not fall back to the pointer", async () => {
    await withCli(async ({ run, url }) => {
      const pinned = dataOf(run(["board", "--json"])).runtime;
      assert.equal(pinned.pointer, null, "--url: the pointer is not consulted");
      assert.equal(pinned.url, url);
      assert.equal(pinned.running, true);
    });
  });

  it("reports a closed --url as not running, exit 0", async () => {
    const dead = await closedPortUrl();
    const run = runCli(["board", "--json"], { url: dead, noIdentity: true });
    assert.equal(run.status, 0, run.stderr);
    const runtime = dataOf(run).runtime;
    assert.equal(runtime.url, dead);
    assert.equal(runtime.running, false);
    assert.equal(runtime.pointer, null);
  });

  it("prints human output for a live board and notes a stale pointer with no URL", async () => {
    await withCli(async ({ runNoUrl }) => {
      const human = runNoUrl(["board"]);
      assert.equal(human.status, 0, human.stderr);
      assert.match(human.stdout, /^board: running$/m);
      assert.match(human.stdout, /url:/);
      assert.match(human.stdout, /pid:/);
      assert.match(human.stdout, /pointer:/);
    });

    const dir = makeTempDir("meerkat-board-stale-");
    const pointerPath = join(dir, "runtime.json");
    writeFileSync(pointerPath, JSON.stringify({ pid: 99999999, dataDir: dir }));
    const stale = runCli(["board", "--json"], {
      noIdentity: true,
      env: { TASKD_RUNTIME_POINTER: pointerPath, TASKD_DATA_DIR: dir, TASKD_NO_AUTOSTART: "1" },
    });
    assert.equal(stale.status, 0, stale.stderr);
    const runtime = dataOf(stale).runtime;
    assert.equal(runtime.running, false);
    assert.match(runtime.note, /names no board URL/);
    assert.match(runtime.note, /stale pointer/);
  });
});
