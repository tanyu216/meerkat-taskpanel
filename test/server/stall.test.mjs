/**
 * `task.stall` — the card wire's projection of the loop's stall marker.
 *
 * The loop writes `meta.stall` as a compact JSON string (`issue meta` carries
 * strings); the board projects it to a top-level `stall` object so the drawer
 * never parses a metadata bag. A card that is making progress carries `null`,
 * and junk in the bag must never break the read.
 *
 * Drives the real HTTP surface, so the single-card and list reads are pinned
 * against the same projection.
 */

import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { after, before, describe, it } from "node:test";
import { rmSyncSafe } from "../helpers/cross-platform.mjs";

import { createTaskd } from "../../src/server/index.mjs";

const PROJECT = "STL";

const tempDirs = [];
let taskd;
let base;

before(async () => {
  const dir = mkdtempSync(join(tmpdir(), "meerkat-taskpanel-stall-"));
  tempDirs.push(dir);
  taskd = await createTaskd({ dataDir: dir, host: "127.0.0.1", port: 0, env: {} });
  base = taskd.url;
});

after(async () => {
  if (taskd) await taskd.close();
  for (const dir of tempDirs) rmSyncSafe(dir);
});

async function call(method, path, body) {
  const response = await fetch(`${base}${path}`, {
    method,
    headers: { "content-type": "application/json" },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const text = await response.text();
  return { status: response.status, body: text === "" ? null : JSON.parse(text) };
}

function dataOf(result) {
  assert.equal(result.body.ok, true, JSON.stringify(result.body));
  return result.body.data;
}

async function createCard(title) {
  return dataOf(
    await call("POST", "/api/v1/tasks", { project_id: PROJECT, title, status: "todo" }),
  ).task;
}

async function readCard(ref) {
  return dataOf(await call("GET", `/api/v1/tasks/${ref}`)).task;
}

describe("server/task.stall — the derived wire field", () => {
  before(async () => {
    dataOf(await call("POST", "/api/v1/projects", { id: PROJECT, name: "Stall" }));
  });

  it("is null when the loop has marked nothing", async () => {
    const card = await createCard("Healthy card");
    assert.equal((await readCard(card.identifier)).stall, null);
  });

  it("projects the loop's marker as a readable object, on both reads", async () => {
    const card = await createCard("Stalled card");
    const marker = JSON.stringify({
      reason: "landing_hold",
      since: "2026-11-24T09:00:00.000Z",
      next_action: "commit or stash the listed paths",
      paths: [" M README.md"],
      project_dir: "/repo/app",
      hold_code: "WORKSPACE_TARGET_BUSY",
      count: 4,
      needs_human: true,
    });
    dataOf(await call("PATCH", `/api/v1/tasks/${card.identifier}`, { meta: { stall: marker } }));

    const wire = await readCard(card.identifier);
    assert.deepEqual(wire.stall, {
      reason: "landing_hold",
      since: "2026-11-24T09:00:00.000Z",
      next_action: "commit or stash the listed paths",
      paths: [" M README.md"],
      project_dir: "/repo/app",
      hold_code: "WORKSPACE_TARGET_BUSY",
      count: 4,
      needs_human: true,
    });

    const list = dataOf(
      await call("GET", `/api/v1/tasks?project=${PROJECT}&status=in_progress`),
    );
    assert.equal(list.tasks.length, 0, "the card is still todo — the list scope is the contract");
    const listed = dataOf(
      await call("GET", `/api/v1/tasks?project=${PROJECT}&status=todo`),
    ).tasks.find((task) => task.identifier === card.identifier);
    assert.deepEqual(listed.stall, wire.stall, "the list read and the single read agree");
  });

  it("clears with the empty marker, and never fails on junk", async () => {
    const card = await createCard("Recovered card");
    dataOf(
      await call("PATCH", `/api/v1/tasks/${card.identifier}`, {
        meta: { stall: JSON.stringify({ reason: "unknown_stall" }) },
      }),
    );
    assert.equal((await readCard(card.identifier)).stall.reason, "unknown_stall");

    dataOf(await call("PATCH", `/api/v1/tasks/${card.identifier}`, { meta: { stall: "" } }));
    assert.equal((await readCard(card.identifier)).stall, null, "the empty marker is the clear");

    dataOf(await call("PATCH", `/api/v1/tasks/${card.identifier}`, { meta: { stall: "{not json" } }));
    assert.equal((await readCard(card.identifier)).stall, null, "junk reads as clear, never a 500");
  });
});
