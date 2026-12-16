/**
 * Shared stat-polling config watcher tests (`src/foundation/config-watch.mjs`).
 *
 * Covers the foundation primitives shared by `taskd` and the supervisor daemons
 * (TS-29 / TP-0561 / TP-0819): file-change stat polling, absent-at-start
 * creation, vanished-file atomic decline, validation/apply failure rollback,
 * no-op touch suppression, and clean `stop()`.
 */

import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, it } from "node:test";

import { rmSyncSafe } from "../helpers/cross-platform.mjs";

import { createConfigWatcher, watchFileChanges } from "../../src/foundation/config-watch.mjs";
import { parseEnvConfig } from "../../src/foundation/env-config.mjs";

const tempDirs = [];
const watchers = [];

function tempDir() {
  const dir = mkdtempSync(join(tmpdir(), "meerkat-taskpanel-foundation-config-watch-"));
  tempDirs.push(dir);
  return dir;
}

function track(watcher) {
  watchers.push(watcher);
  return watcher;
}

after(() => {
  for (const watcher of watchers) watcher.stop?.();
  for (const dir of tempDirs) rmSyncSafe(dir);
});

async function waitFor(check, { timeoutMs = 2000, stepMs = 10 } = {}) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    if (check()) return;
    if (Date.now() > deadline) throw new Error("condition not met within the deadline");
    await new Promise((resolve) => setTimeout(resolve, stepMs));
  }
}

let touchTick = 0;

function touch(file) {
  touchTick += 2;
  const future = new Date(Date.now() + touchTick * 1000);
  utimesSync(file, future, future);
}

describe("foundation/config-watch — watchFileChanges & createConfigWatcher", () => {
  it("observes file creation, edits, unreadable stat recovery, and stops cleanly", async () => {
    const dir = tempDir();
    const file = join(dir, ".env.claude");
    let fires = 0;
    let failing = false;
    const watcher = track(
      watchFileChanges({
        file,
        intervalMs: 15,
        onChange: () => {
          fires += 1;
        },
        stat: (target) => {
          if (failing) throw Object.assign(new Error("denied"), { code: "EACCES" });
          return statSync(target);
        },
      }),
    );

    assert.equal(watcher.lastSeen, "absent");
    writeFileSync(file, "A=1\n");
    await waitFor(() => fires >= 1);

    failing = true;
    writeFileSync(file, "A=22\n");
    await new Promise((resolve) => setTimeout(resolve, 60));
    const whileFailing = fires;
    failing = false;
    await waitFor(() => fires > whileFailing);

    watcher.stop();
    const atStop = fires;
    writeFileSync(file, "A=333\n");
    await new Promise((resolve) => setTimeout(resolve, 60));
    assert.equal(fires, atStop);
  });

  it("applies diffs with changed keys, declines invalid/vanished edits atomically, and skips no-op saves", async () => {
    const dir = tempDir();
    const file = join(dir, ".env.claude");
    const applied = [];
    const events = [];

    const fsLoad = () => {
      let text;
      try {
        text = readFileSync(file, "utf8");
      } catch (err) {
        if (err?.code === "ENOENT") return { present: false, vars: new Map() };
        throw err;
      }
      return { present: true, vars: parseEnvConfig(text) };
    };

    const watcher = track(
      createConfigWatcher({
        file,
        intervalMs: 15,
        load: fsLoad,
        apply: (loaded, changed) => {
          if (loaded.vars.get("BAD") === "1") {
            throw Object.assign(new Error("bad value"), { code: "CONFIG_FILE_INVALID" });
          }
          applied.push({ vars: loaded.vars, changed });
        },
        logger: (event) => events.push(event),
      }),
    );

    assert.equal(events[0].event, "config_watch_scheduled");
    assert.equal(watcher.lastSeen, "absent");

    // Create file after start.
    writeFileSync(file, "K=1\n");
    await waitFor(() => applied.length === 1);
    assert.deepEqual(applied[0].changed, ["K"]);
    assert.deepEqual(events.find((e) => e.event === "config_reloaded")?.changed, ["K"]);

    // No-op touch does not re-apply.
    touch(file);
    await new Promise((resolve) => setTimeout(resolve, 60));
    assert.equal(applied.length, 1);

    // Invalid apply declines atomically without moving baseline.
    writeFileSync(file, "K=2\nBAD=1\n");
    await waitFor(() => events.some((e) => e.event === "config_reload_failed" && e.code === "CONFIG_FILE_INVALID"));
    assert.equal(applied.length, 1);

    // Vanished file declines atomically.
    rmSync(file);
    await waitFor(() => events.some((e) => e.event === "config_reload_failed" && /gone/.test(e.message)));
    assert.equal(applied.length, 1);

    // Valid edit after recovery lands cleanly against last applied baseline.
    writeFileSync(file, "K=33\n");
    await waitFor(() => applied.length === 2);
    assert.deepEqual(applied[1].changed, ["K"]);
    assert.equal(applied[1].vars.get("K"), "33");
  });

  it("arms nothing when intervalMs <= 0", () => {
    const dir = tempDir();
    const file = join(dir, ".env");
    const events = [];
    const watcher = createConfigWatcher({
      file,
      intervalMs: 0,
      load: () => ({ present: true, vars: new Map() }),
      apply: () => {},
      logger: (event) => events.push(event),
    });
    assert.equal(watcher.lastSeen, null);
    assert.deepEqual(events, []);
    watcher.stop();
  });
});
