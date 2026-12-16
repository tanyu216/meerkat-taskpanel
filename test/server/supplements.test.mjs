/**
 * Run steering HTTP routes over real HTTP (BM-12 · ADR 0056).
 */

import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";
import { rmSyncSafe } from "../helpers/cross-platform.mjs";

import { createTaskd } from "../../src/server/index.mjs";
import {
  SUPPLEMENT_FAILURE_REASON,
  SUPPLEMENT_STATUS,
} from "../../src/foundation/board-vocabulary.mjs";
import { BOARD_ACTOR_ID, DIRECTOR_ACTOR_ID, HUMAN_KIND, SYSTEM_KIND } from "../../src/foundation/constants.mjs";
import { ERROR_CODE } from "../../src/foundation/errors.mjs";

const tempDirs = [];
let taskd;
let base;

before(async () => {
  const dir = mkdtempSync(join(tmpdir(), "meerkat-taskpanel-supplements-"));
  tempDirs.push(dir);
  taskd = await createTaskd({
    dataDir: dir,
    host: "127.0.0.1",
    port: 0,
    env: { TASKCTL_HUMAN: "Terry" },
  });
  base = taskd.url;
  await call("POST", "/api/v1/projects", { id: "TP", name: "TaskPanel" });
});

after(async () => {
  if (taskd) await taskd.close();
  for (const dir of tempDirs) rmSyncSafe(dir);
});

async function call(method, path, body, headers = {}) {
  const response = await fetch(`${base}${path}`, {
    method,
    headers: { "content-type": "application/json", ...headers },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const text = await response.text();
  return { status: response.status, body: text === "" ? null : JSON.parse(text) };
}

function actorHeader(kind, id) {
  return { "x-taskctl-actor": JSON.stringify({ kind, id }) };
}

const dataOf = (result) => {
  assert.equal(result.body.ok, true, JSON.stringify(result.body));
  return result.body.data;
};

const errorOf = (result) => {
  assert.equal(result.body.ok, false, JSON.stringify(result.body));
  return result.body.error;
};

describe("server/routes/supplements — HTTP API", () => {
  it("supports create, list (with active_run), get, Board-only receipt, and keeps task.live_session boolean", async () => {
    const { task } = dataOf(
      await call("POST", "/api/v1/tasks", {
        project_id: "TP",
        title: "Live steered card",
        assignee: "Developer",
      }),
    );
    await call("POST", `/api/v1/tasks/${task.identifier}/claim`, {}, actorHeader("claude", "Developer"));
    const { session } = dataOf(
      await call(
        "POST",
        `/api/v1/tasks/${task.identifier}/sessions`,
        {
          seg: "worker",
          owner: "Developer",
          owner_kind: "claude",
          session_id: "sess-http-1",
          phase: "worker",
          pid: process.pid,
          status: "running",
          meta: { loop: "loop-a", can_supplement: "true", native_session_id: "native-http-1" },
        },
        actorHeader(SYSTEM_KIND, BOARD_ACTOR_ID),
      ),
    );
    assert.equal(session.dispatch_gen, 1);

    // task.live_session stays a strict boolean.
    const fetchedTask = dataOf(await call("GET", `/api/v1/tasks/${task.identifier}`)).task;
    assert.equal(typeof fetchedTask.live_session, "boolean");
    assert.equal(fetchedTask.live_session, true);

    // Agent cannot steer -> 403 SUPPLEMENT_SELF_STEER_FORBIDDEN.
    const agentAttempt = await call(
      "POST",
      `/api/v1/tasks/${task.identifier}/supplements`,
      { body: "self steer" },
      actorHeader("claude", "Developer"),
    );
    assert.equal(agentAttempt.status, 403);
    assert.equal(errorOf(agentAttempt).code, ERROR_CODE.SUPPLEMENT_SELF_STEER_FORBIDDEN);

    // Human creates supplement with idem.
    const created = dataOf(
      await call("POST", `/api/v1/tasks/${task.identifier}/supplements`, {
        body: "Keep the migration additive",
        idem: "web-uuid-1",
      }),
    );
    assert.equal(created.supplement.seq, 1);
    assert.equal(created.supplement.status, SUPPLEMENT_STATUS.PENDING);
    assert.equal(created.supplement.author_kind, HUMAN_KIND);
    assert.equal(created.supplement.author.display_name, "Terry");
    assert.deepEqual(created.run_cap, { used: 1, limit: 3 });

    // Director creates #2.
    const dirCreated = dataOf(
      await call(
        "POST",
        `/api/v1/tasks/${task.identifier}/supplements`,
        { body: "Director: verify edge case" },
        actorHeader(SYSTEM_KIND, DIRECTOR_ACTOR_ID),
      ),
    );
    assert.equal(dirCreated.supplement.seq, 2);
    assert.equal(dirCreated.supplement.author_kind, SYSTEM_KIND);

    // GET list returns supplements + active_run.
    const listed = dataOf(await call("GET", `/api/v1/tasks/${task.identifier}/supplements`));
    assert.equal(listed.supplements.length, 2);
    assert.deepEqual(listed.active_run, {
      session_id: session.id,
      dispatch_gen: 1,
      owner: "Developer",
      owner_kind: "claude",
      seg: "worker",
      can_supplement: true,
      used: 2,
      limit: 3,
    });

    // GET by id returns single supplement.
    const single = dataOf(await call("GET", `/api/v1/supplements/${created.supplement.id}`));
    assert.equal(single.supplement.body, "Keep the migration additive");

    // Human cannot forge receipt -> 403.
    const forgedReceipt = await call(
      "POST",
      `/api/v1/supplements/${created.supplement.id}/receipt`,
      { status: SUPPLEMENT_STATUS.DELIVERED, dispatch_gen: 1 },
    );
    assert.equal(forgedReceipt.status, 403);
    assert.equal(errorOf(forgedReceipt).code, ERROR_CODE.SUPPLEMENT_SELF_STEER_FORBIDDEN);

    // Board records delivered receipt -> 200.
    const receipt = dataOf(
      await call(
        "POST",
        `/api/v1/supplements/${created.supplement.id}/receipt`,
        { status: SUPPLEMENT_STATUS.DELIVERED, dispatch_gen: 1 },
        actorHeader(SYSTEM_KIND, BOARD_ACTOR_ID),
      ),
    );
    assert.equal(receipt.supplement.status, SUPPLEMENT_STATUS.DELIVERED);
    assert.equal(receipt.supplement.attempts, 1);
    assert.ok(receipt.supplement.delivered_at);

    // Board records retryable then failed on #2 with attempted=false -> attempts stays 1.
    const r2 = dataOf(
      await call(
        "POST",
        `/api/v1/supplements/${dirCreated.supplement.id}/receipt`,
        {
          status: SUPPLEMENT_STATUS.RETRYABLE,
          dispatch_gen: 1,
          reason: SUPPLEMENT_FAILURE_REASON.TURN_NOT_READY,
        },
        actorHeader(SYSTEM_KIND, BOARD_ACTOR_ID),
      ),
    );
    assert.equal(r2.supplement.attempts, 1);
    const f2 = dataOf(
      await call(
        "POST",
        `/api/v1/supplements/${dirCreated.supplement.id}/receipt`,
        {
          status: SUPPLEMENT_STATUS.FAILED,
          dispatch_gen: 1,
          reason: SUPPLEMENT_FAILURE_REASON.RUN_ENDED,
          attempted: false,
        },
        actorHeader(SYSTEM_KIND, BOARD_ACTOR_ID),
      ),
    );
    assert.equal(f2.supplement.status, SUPPLEMENT_STATUS.FAILED);
    assert.equal(f2.supplement.attempts, 1);
  });
});
