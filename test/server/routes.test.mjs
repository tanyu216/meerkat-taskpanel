/**
 * Step 8: every route, over real HTTP (V1/V3 for the service half).
 *
 * The board runs in-process on `127.0.0.1:0` and the tests drive it with
 * `fetch` — the same transport the CLI uses, against the same handlers. Nothing
 * is mocked: the responses come out of the SQLite board.
 *
 * Two contracts are asserted for *all* of them, because a client depends on
 * them more than on any individual payload:
 *
 *   * the envelope is `{ok:true,data}` / `{ok:false,error}`;
 *   * an error body equals `toErrorPayload` — the same document `--json` prints.
 */

import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { after, before, describe, it } from "node:test";
import { rmSyncSafe } from "../helpers/cross-platform.mjs";

import { HTTP_TIMEOUTS, actorFromRequest, createTaskd } from "../../src/server/index.mjs";
import { intOrUndefined, truthy } from "../../src/server/requests.mjs";
import { SSE_NOISE_EVENTS } from "../../src/foundation/constants.mjs";

const tempDirs = [];
let taskd;
let base;

before(async () => {
  const dir = mkdtempSync(join(tmpdir(), "meerkat-taskpanel-server-"));
  tempDirs.push(dir);
  taskd = await createTaskd({ dataDir: dir, host: "127.0.0.1", port: 0, env: {} });
  base = taskd.url;
});

after(async () => {
  if (taskd) await taskd.close();
  for (const dir of tempDirs) rmSyncSafe(dir);
});

/** Call the API. Returns `{status, body}` — never throws on a non-2xx. */
async function call(method, path, body, headers = {}) {
  const response = await fetch(`${base}${path}`, {
    method,
    headers: { "content-type": "application/json", ...headers },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const text = await response.text();
  return { status: response.status, body: text === "" ? null : JSON.parse(text) };
}

const dataOf = (result) => {
  assert.equal(result.body.ok, true, JSON.stringify(result.body));
  return result.body.data;
};

/** Put a card in `in_review`; a review card may only be created for one. */
async function deliverCard(ref) {
  dataOf(await call("POST", `/api/v1/tasks/${ref}/move`, { to: "in_progress" }));
  return dataOf(
    await call("POST", `/api/v1/tasks/${ref}/deliver`, {
      report: {
        conclusion: "delivered",
        acceptance: [{ text: "a", status: "met", note: "ran it (evidence[1])" }],
        evidence: [
          { kind: "commit", sha: "abc1234" },
          { kind: "path", path: "x" },
        ],
      },
    }),
  );
}

describe("server/routes — health and meta", () => {
  it("keeps the /health contract the compose healthcheck depends on", async () => {
    const result = await call("GET", "/health");
    assert.equal(result.status, 200);
    const data = dataOf(result);
    assert.equal(data.status, "ok");
    assert.equal(data.stage, "taskd");
    assert.equal(typeof data.uptimeMs, "number");
    // The truthful half: the database answered, when it last did, and how late
    // this process's own 1 s timer fired. `status` keeps its old meaning.
    assert.equal(data.db, "ok");
    assert.equal(typeof data.lastOkAt, "string");
    assert.equal(typeof data.eventLoopLagMs, "number");
    assert.equal(typeof data.revision, "number");
  });

  it("declares the HTTP timeouts instead of inheriting them", () => {
    assert.equal(taskd.server.requestTimeout, HTTP_TIMEOUTS.requestTimeout);
    assert.equal(taskd.server.headersTimeout, HTTP_TIMEOUTS.headersTimeout);
    assert.equal(taskd.server.keepAliveTimeout, HTTP_TIMEOUTS.keepAliveTimeout);
    assert.ok(
      taskd.server.headersTimeout <= taskd.server.requestTimeout,
      "Node requires headersTimeout <= requestTimeout",
    );
  });

  it("reports the schema position on /meta", async () => {
    const meta = dataOf(await call("GET", "/meta"));
    assert.equal(meta.stage, "taskd");
    assert.ok(Array.isArray(meta.migration.applied) || Array.isArray(meta.migration.skipped));
    assert.equal(typeof meta.dbPath, "string");
  });

  it("answers 404 with the standard envelope, not an HTML page", async () => {
    const result = await call("GET", "/api/v1/nope");
    assert.equal(result.status, 404);
    assert.equal(result.body.ok, false);
    assert.equal(result.body.error.code, "NOT_FOUND");
    assert.equal(result.body.error.http, 404);
  });
});

describe("server/routes — projects", () => {
  it("creates, lists, patches and round-trips the readme", async () => {
    const created = dataOf(
      await call("POST", "/api/v1/projects", {
        id: "demo",
        name: "Demo",
        meta: { team: "panel" },
      }),
    );
    assert.equal(created.project.id, "demo");
    assert.equal(Object.hasOwn(created.project, "workspace_path"), false, "the board holds no directory");
    assert.deepEqual(created.project.meta, { team: "panel" });

    const listed = dataOf(await call("GET", "/api/v1/projects"));
    assert.deepEqual(listed.projects.map((p) => p.id), ["demo"]);

    const patched = dataOf(await call("PATCH", "/api/v1/projects/demo", { name: "Demo Board" }));
    assert.equal(patched.project.name, "Demo Board");

    const readme = dataOf(await call("PUT", "/api/v1/projects/demo/readme", { readme: "# Demo\n" }));
    assert.equal(readme.readme, "# Demo\n");
    assert.equal(dataOf(await call("GET", "/api/v1/projects/demo/readme")).readme, "# Demo\n");

    const one = dataOf(await call("GET", "/api/v1/projects/demo"));
    assert.equal(one.project.readme, "# Demo\n");
  });

  it("has no `current` endpoint — the directory resolver is gone (O3)", async () => {
    // `/api/v1/projects/current` is no longer a route, so the request falls
    // through to `/:id`. There is no project called `current`, and the old
    // resolver answer (`matched` / `hint`) is gone.
    const gone = await call("GET", `/api/v1/projects/current?path=${encodeURIComponent("/tmp/demo/sub")}`);
    assert.equal(gone.status, 200);
    const data = dataOf(gone);
    assert.equal(data.project, null, "`current` reads as an unknown project id now");
    assert.equal(Object.hasOwn(data, "matched"), false, "the resolver's shape is gone");

    // A read must not have created anything.
    const listed = dataOf(await call("GET", "/api/v1/projects"));
    assert.deepEqual(listed.projects.map((p) => p.id), ["demo"]);
  });

  it("ensures a project: creates once, then returns the existing row untouched", async () => {
    const fresh = dataOf(
      await call("PUT", "/api/v1/projects/ens", {
        name: "Ensured",
        meta: { team: "panel" },
      }),
    );
    assert.equal(fresh.created, true);
    assert.equal(fresh.project.id, "ens");
    assert.deepEqual(fresh.project.meta, { team: "panel" });

    const again = dataOf(
      await call("PUT", "/api/v1/projects/ens", {
        name: "Renamed",
        meta: { team: "other" },
      }),
    );
    assert.equal(again.created, false);
    assert.equal(again.project.name, "Ensured", "an existing project is not updated");
    assert.deepEqual(again.project.meta, { team: "panel" });
  });
});

describe("server/routes — tasks, the gate and deliver", () => {
  let identifier;

  it("creates a task with an acceptance list and a free-text assignee", async () => {
    const created = dataOf(
      await call("POST", "/api/v1/tasks", {
        project_id: "demo",
        title: "Ship M2",
        priority: "high",
        labels: ["m2"],
        meta: { acceptance: ["cli works", "gate visible"] },
        assignee: "linus",
        assignee_kind: "agent",
      }),
    );
    identifier = created.task.identifier;
    assert.equal(identifier, "DEMO-0001");
    assert.equal(created.task.status, "todo");
    assert.equal(created.task.assignee.display_name, "linus");
    assert.equal(typeof created.task.assignee.id, "string");
    assert.deepEqual(created.task.meta.acceptance, ["cli works", "gate visible"]);
  });

  it("lists, filters and fetches a task by identifier", async () => {
    const listed = dataOf(await call("GET", "/api/v1/tasks?project_id=demo&status=todo"));
    assert.equal(listed.tasks.length, 1);
    assert.equal(listed.tasks[0].identifier, identifier);

    const byRef = dataOf(await call("GET", `/api/v1/tasks/${identifier}`));
    assert.equal(byRef.task.id, listed.tasks[0].id);
    assert.deepEqual(byRef.report_waivers, []);
  });

  it("refuses an illegal transition, then the gate, each with its own code", async () => {
    const illegal = await call("POST", `/api/v1/tasks/${identifier}/move`, { to: "done" });
    assert.equal(illegal.status, 409, JSON.stringify(illegal.body));
    assert.equal(illegal.body.error.code, "INVALID_TRANSITION");

    // todo → in_progress is a claim, so it must come from the assignee (linus);
    // in_progress → in_review then hits the gate.
    dataOf(
      await call("POST", `/api/v1/tasks/${identifier}/move`, { to: "in_progress" }, {
        "x-taskctl-actor": JSON.stringify({ kind: "agent", id: "linus" }),
      }),
    );
    const gated = await call("POST", `/api/v1/tasks/${identifier}/move`, { to: "in_review" });
    assert.equal(gated.status, 422, JSON.stringify(gated.body));
    assert.equal(gated.body.error.code, "REPORT_REQUIRED");
    assert.equal(gated.body.error.details.round, 1);
    assert.match(gated.body.error.hint.command, /issue deliver DEMO-0001/);
    assert.match(gated.body.error.hint.alternative, /--no-report --reason/);
  });

  it("delivers atomically and reports the report id", async () => {
    const result = await call("POST", `/api/v1/tasks/${identifier}/deliver`, {
      report: {
        conclusion: "M2 landed.",
        acceptance: [{ text: "cli works", status: "met", note: "ran it (evidence[1])" }],
        evidence: [
          { kind: "commit", sha: "abc1234" },
          { kind: "path", path: "src/cli/index.mjs" },
        ],
      },
    });
    const data = dataOf(result);
    assert.equal(data.status, "in_review");
    assert.equal(typeof data.report_id, "number");
    assert.equal(data.task.report_latest_id, data.report_id);
    assert.equal(data.task.delivery_round, 1);
    assert.equal(data.waived, false);

    const reports = dataOf(await call("GET", `/api/v1/tasks/${identifier}/reports`));
    assert.equal(reports.reports.length, 1);
  });

  it("delivers with an audited waiver when there is no report", async () => {
    // Back to in_progress: the round bumps to 2.
    dataOf(await call("POST", `/api/v1/tasks/${identifier}/move`, { to: "in_progress" }));
    const waived = dataOf(
      await call("POST", `/api/v1/tasks/${identifier}/deliver`, {
        no_report: true,
        reason: "hotfix: report follows in a change comment",
      }),
    );
    assert.equal(waived.waived, true);
    assert.equal(waived.report_id, null);
    assert.equal(waived.status, "in_review");
    assert.equal(waived.task.report_waiver.round, 2);
    assert.equal(waived.report_waivers.length, 1);
    assert.equal(waived.report_waivers[0].round, 2);

    await call("POST", `/api/v1/tasks/${identifier}/move`, { to: "in_progress" });
    const bad = await call("POST", `/api/v1/tasks/${identifier}/deliver`, { no_report: true, reason: "nah" });
    assert.equal(bad.status, 400);
    assert.equal(bad.body.error.code, "VALIDATION_FAILED");
  });

  it("refuses a status patch instead of silently ignoring it", async () => {
    const result = await call("PATCH", `/api/v1/tasks/${identifier}`, { status: "done" });
    assert.equal(result.status, 409);
    assert.equal(result.body.error.code, "INVALID_TRANSITION");
    assert.match(result.body.error.hint.fix, /issue move/);
  });

  it("reopens a done card to todo with a reason — and only that way", async () => {
    const created = dataOf(
      await call("POST", "/api/v1/tasks", {
        project_id: "demo",
        title: "Reopen me",
        acceptance_mode: "off",
      }),
    );
    const ref = created.task.identifier;
    dataOf(await call("POST", `/api/v1/tasks/${ref}/move`, { to: "in_progress" }));
    dataOf(
      await call("POST", `/api/v1/tasks/${ref}/deliver`, {
        report: {
          conclusion: "landed",
          acceptance: [{ text: "works", status: "met", note: "ran it (evidence[1])" }],
          evidence: [
            { kind: "commit", sha: "abc1234" },
            { kind: "path", path: "x" },
          ],
        },
      }),
    );
    dataOf(await call("POST", `/api/v1/tasks/${ref}/move`, { to: "done" }));

    // `/deliver` is not a reasonless reopen backdoor.
    const backdoor = await call("POST", `/api/v1/tasks/${ref}/deliver`, {
      to: "todo",
      report: {
        conclusion: "sneaky",
        acceptance: [{ text: "works", status: "met", note: "ran it (evidence[1])" }],
        evidence: [
          { kind: "commit", sha: "abc1234" },
          { kind: "path", path: "x" },
        ],
      },
    });
    assert.equal(backdoor.status, 409, JSON.stringify(backdoor.body));
    assert.equal(backdoor.body.error.code, "TERMINAL_STATE");

    const noReason = await call("POST", `/api/v1/tasks/${ref}/reopen`, {});
    assert.equal(noReason.status, 400, JSON.stringify(noReason.body));
    assert.equal(noReason.body.error.code, "VALIDATION_FAILED");

    const reopened = dataOf(
      await call("POST", `/api/v1/tasks/${ref}/reopen`, { reason: "customer found a regression" }),
    );
    assert.equal(reopened.status, "todo");
    assert.equal(reopened.task.delivery_round, 2);
    assert.equal(reopened.task.archived_at, null);

    // The dedicated route is terminal-only: an already-open card is refused.
    const again = await call("POST", `/api/v1/tasks/${ref}/reopen`, { reason: "still open" });
    assert.equal(again.status, 409, JSON.stringify(again.body));
    assert.equal(again.body.error.code, "INVALID_TRANSITION");
  });

  it("appends --acceptance to the frozen baseline without clobbering meta", async () => {
    const updated = dataOf(
      await call("PATCH", `/api/v1/tasks/${identifier}`, { acceptance: ["a", "b"], title: "Ship M2 (final)" }),
    );
    assert.deepEqual(updated.task.acceptance, ["cli works", "gate visible", "a", "b"]);
    assert.deepEqual(updated.task.meta.acceptance, ["cli works", "gate visible"]);
    assert.equal(updated.task.title, "Ship M2 (final)");
  });
});

describe("server/routes — the assignee kind on assignment (TP-0441)", () => {
  const createCard = async (title) =>
    dataOf(
      await call("POST", "/api/v1/tasks", {
        project_id: "demo",
        title,
        assignee: "starter",
        assignee_kind: "agent",
        allow_dup: true,
      }),
    ).task;

  it("PATCH /tasks/:ref writes the assignee_kind the caller states", async () => {
    const card = await createCard("Kind on patch");
    const patched = dataOf(
      await call("PATCH", `/api/v1/tasks/${card.identifier}`, {
        assignee: "patched-person",
        assignee_kind: "claude",
      }),
    );
    assert.equal(patched.task.assignee.display_name, "patched-person");
    assert.equal(patched.task.assignee.kind, "claude");
  });

  it("POST /tasks/:ref/assign writes the stated kind and keeps the reporter default human", async () => {
    const card = await createCard("Kind on assign");
    const assigned = dataOf(
      await call("POST", `/api/v1/tasks/${card.identifier}/assign`, {
        assignee: "assign-person",
        assignee_kind: "codex",
        reporter: "Sam",
      }),
    );
    assert.equal(assigned.task.assignee.kind, "codex");
    assert.equal(assigned.task.reporter.display_name, "Sam");
    assert.equal(assigned.task.reporter.kind, "human", "an unstated reporter kind keeps the human default");
  });

  // Round 1 review — the structural id spelling is a way to assign, not a way
  // to skip the snapshot: the stated kind lands, and with none stated the old
  // snapshot is replaced by the honest unknown.
  it("POST /tasks/:ref/assign writes the kind stated beside an assignee_id, and agent when none", async () => {
    const card = await createCard("Kind by id");
    const holder = dataOf(
      await call("POST", "/api/v1/tasks", {
        project_id: "demo",
        title: "Id holder",
        assignee: "id-holder",
        assignee_kind: "claude",
        allow_dup: true,
      }),
    ).task;

    const stated = dataOf(
      await call("POST", `/api/v1/tasks/${card.identifier}/assign`, {
        assignee_id: holder.assignee.id,
        assignee_kind: "codex",
      }),
    );
    assert.equal(stated.task.assignee.id, holder.assignee.id);
    assert.equal(stated.task.assignee.kind, "codex", "the explicit kind travels with the id");

    const unknown = dataOf(
      await call("POST", `/api/v1/tasks/${card.identifier}/assign`, { assignee_id: holder.assignee.id }),
    );
    assert.equal(unknown.task.assignee.kind, "agent", "an id-only reassignment overwrites the old snapshot");
  });

  it("POST /tasks writes agent for an id-only assignee and the stated kind otherwise", async () => {
    const holder = dataOf(
      await call("POST", "/api/v1/tasks", {
        project_id: "demo",
        title: "Create id holder",
        assignee: "create-holder",
        assignee_kind: "claude",
        allow_dup: true,
      }),
    ).task;

    const byId = dataOf(
      await call("POST", "/api/v1/tasks", {
        project_id: "demo",
        title: "Created by id",
        assignee_id: holder.assignee.id,
        allow_dup: true,
      }),
    ).task;
    assert.equal(byId.assignee.id, holder.assignee.id);
    assert.equal(byId.assignee.kind, "agent", "a create by id with no kind records the honest unknown");

    const stated = dataOf(
      await call("POST", "/api/v1/tasks", {
        project_id: "demo",
        title: "Created by id, stated",
        assignee_id: holder.assignee.id,
        assignee_kind: "codex",
        allow_dup: true,
      }),
    ).task;
    assert.equal(stated.assignee.kind, "codex");
  });

  it("PATCH /tasks/:ref applies a kind stated on its own to the assignee already on the card", async () => {
    const card = await createCard("Kind only");
    const patched = dataOf(
      await call("PATCH", `/api/v1/tasks/${card.identifier}`, { assignee_kind: "pi" }),
    );
    assert.equal(patched.task.assignee.display_name, "starter");
    assert.equal(patched.task.assignee.kind, "pi", "a kind-only patch describes the reference already there");
  });
});

describe("server/routes — the evolution kind (ADR 0027)", () => {
  const HUMAN_HEADERS = { "x-taskctl-actor": JSON.stringify({ kind: "human", id: "Terry" }) };
  const AGENT_HEADERS = { "x-taskctl-actor": JSON.stringify({ kind: "agent", id: "linus" }) };
  let ref;
  const PROJECT = "evo";

  it("creates an evolution, reads it back and lists it by kind", async () => {
    await call("POST", "/api/v1/projects", { id: PROJECT, name: "Evolution" });
    const created = dataOf(
      await call(
        "POST",
        "/api/v1/tasks",
        {
          project_id: PROJECT,
          title: "Reach the goal",
          kind: "evolution",
          goal: "the goal is reached",
          criterion: ["first criterion", "second criterion"],
          max_rounds: 20,
        },
        HUMAN_HEADERS,
      ),
    );
    ref = created.task.identifier;
    assert.equal(created.task.kind, "evolution");
    assert.equal(created.task.role, "evolution");
    assert.equal(created.task.status, "todo");
    assert.equal(created.task.evolution.goal, "the goal is reached");
    assert.deepEqual(created.task.evolution.criteria, ["first criterion", "second criterion"]);
    assert.equal(created.task.evolution.max_rounds, 20);
    assert.deepEqual(created.task.acceptance, created.task.evolution.criteria);

    const byRef = dataOf(await call("GET", `/api/v1/tasks/${ref}`));
    assert.equal(byRef.task.role, "evolution");
    assert.equal(byRef.task.evolution.goal, "the goal is reached");

    const listed = dataOf(await call("GET", "/api/v1/tasks?project_id=" + PROJECT + "&kind=evolution"));
    assert.deepEqual(listed.tasks.map((task) => task.identifier), [ref]);
  });

  it("appends a criterion and keeps the baseline in step", async () => {
    const updated = dataOf(
      await call(
        "PATCH",
        `/api/v1/tasks/${ref}`,
        { criterion: ["third criterion"] },
        HUMAN_HEADERS,
      ),
    );
    assert.deepEqual(updated.task.evolution.criteria, [
      "first criterion",
      "second criterion",
      "third criterion",
    ]);
    assert.deepEqual(updated.task.acceptance, updated.task.evolution.criteria);
  });

  it("lets a director record the slice cadence but refuses an agent's goal", async () => {
    const sliced = dataOf(
      await call("PATCH", `/api/v1/tasks/${ref}`, { slice_rounds: 6 }, AGENT_HEADERS),
    );
    assert.equal(sliced.task.evolution.slice_rounds, 6);

    const refused = await call("PATCH", `/api/v1/tasks/${ref}`, { goal: "an agent's goal" }, AGENT_HEADERS);
    assert.equal(refused.status, 400, JSON.stringify(refused.body));
    assert.equal(refused.body.error.code, "VALIDATION_FAILED");
  });

  it("refuses an agent creating the human's brief", async () => {
    const refused = await call(
      "POST",
      "/api/v1/tasks",
      { project_id: PROJECT, title: "agent draft", kind: "evolution", goal: "x", criterion: ["c"] },
      AGENT_HEADERS,
    );
    assert.equal(refused.status, 400, JSON.stringify(refused.body));
    assert.equal(refused.body.error.code, "VALIDATION_FAILED");
  });

  it("lets a human raise the safety cap and refuses an agent", async () => {
    const raised = dataOf(
      await call("PATCH", `/api/v1/tasks/${ref}`, { max_rounds: 40 }, HUMAN_HEADERS),
    );
    assert.equal(raised.task.evolution.max_rounds, 40);
    const refused = await call("PATCH", `/api/v1/tasks/${ref}`, { max_rounds: 40 }, AGENT_HEADERS);
    assert.equal(refused.status, 400, JSON.stringify(refused.body));
    assert.equal(refused.body.error.code, "VALIDATION_FAILED");
  });

  it("carries an intake draft to a frozen, released evolution", async () => {
    const created = dataOf(
      await call(
        "POST",
        "/api/v1/tasks",
        {
          project_id: PROJECT,
          title: "Intake outcome",
          kind: "evolution",
          status: "backlog",
          meta: { intake_request: "IN-1" },
          goal: "the outcome",
          criterion: ["the person's criterion"],
        },
        AGENT_HEADERS,
      ),
    );
    const draft = created.task;
    assert.equal(draft.status, "backlog");
    assert.equal(draft.evolution.frozen_at, undefined);

    await call("POST", `/api/v1/tasks/${draft.identifier}/comments`, {
      body: "please confirm",
      kind: "confirm_request",
    }, AGENT_HEADERS);
    const early = await call("PATCH", `/api/v1/tasks/${draft.identifier}`, { evolution_freeze: true }, AGENT_HEADERS);
    assert.equal(early.status, 400, JSON.stringify(early.body));
    assert.equal(early.body.error.code, "VALIDATION_FAILED");

    await call("POST", `/api/v1/tasks/${draft.identifier}/comments`, {
      body: "confirmed",
      kind: "confirm",
    }, HUMAN_HEADERS);
    const frozen = dataOf(
      await call("PATCH", `/api/v1/tasks/${draft.identifier}`, { evolution_freeze: true }, AGENT_HEADERS),
    );
    assert.equal(frozen.task.evolution.frozen_by, "Terry");

    const released = dataOf(
      await call(
        "POST",
        `/api/v1/tasks/${draft.identifier}/move`,
        { to: "todo", if_version: frozen.task.version },
        AGENT_HEADERS,
      ),
    );
    assert.equal(released.task.status, "todo");
  });
});

describe("server/routes — the workflow plan on reconcile", () => {
  let originalRef;
  let reviewRef;
  const asReviewer = { "x-taskctl-actor": JSON.stringify({ kind: "agent", id: "jobs" }) };

  it("sets up an original in review and a review card that approved it", async () => {
    const original = dataOf(
      await call("POST", "/api/v1/tasks", {
        project_id: "demo",
        title: "Work awaiting review",
        assignee: "ada",
        assignee_kind: "agent",
        acceptance_mode: "auto",
      }),
    );
    originalRef = original.task.identifier;
    dataOf(
      await call("POST", `/api/v1/tasks/${originalRef}/move`, { to: "in_progress" }, {
        "x-taskctl-actor": JSON.stringify({ kind: "agent", id: "ada" }),
      }),
    );
    dataOf(
      await call("POST", `/api/v1/tasks/${originalRef}/deliver`, {
        report: {
          conclusion: "Done.",
          acceptance: [{ text: "works", status: "met", note: "ran it (evidence[1])" }],
          evidence: [
            { kind: "commit", sha: "abc1234" },
            { kind: "path", path: "src/cli/index.mjs" },
          ],
        },
      }, { "x-taskctl-actor": JSON.stringify({ kind: "agent", id: "ada" }) }),
    );

    const review = dataOf(
      await call("POST", "/api/v1/tasks", {
        project_id: "demo",
        title: `Review ${originalRef}`,
        assignee: "jobs",
        assignee_kind: "agent",
        review_of: originalRef,
        review_round: 1,
      }),
    );
    reviewRef = review.task.identifier;
    dataOf(await call("POST", `/api/v1/tasks/${reviewRef}/move`, { to: "in_progress" }, asReviewer));
    dataOf(
      await call("POST", `/api/v1/tasks/${reviewRef}/deliver`, {
        report: {
          conclusion: "VERDICT: APPROVE\n\nLooks right.",
          acceptance: [{ text: "reviewed", status: "met", note: "evidence[2] — the run" }],
          evidence: [
            { kind: "path", path: "src/core/domain/workflow.mjs" },
            { kind: "command", cmd: "node --test test/core/domain/workflow.test.mjs", exit_code: 0 },
          ],
        },
      }, asReviewer),
    );
  });

  it("keeps the legacy reconcile response unchanged", async () => {
    const data = dataOf(await call("POST", "/api/v1/tasks/reconcile", { dry_run: true }));
    assert.equal(data.dry_run, true);
    assert.ok(Array.isArray(data.actions));
    assert.equal(Object.hasOwn(data, "workflow"), false);
  });

  it("returns the plan as a snake_case wire object, and writes nothing", async () => {
    const data = dataOf(
      await call("POST", "/api/v1/tasks/reconcile", { workflow: true, dry_run: true }),
    );
    const plan = data.workflow;
    assert.ok(plan !== null && typeof plan === "object", JSON.stringify(data));
    assert.ok(Array.isArray(plan.alerts));
    assert.ok(Array.isArray(plan.actions));
    assert.ok(Array.isArray(plan.changes));
    assert.equal(typeof plan.summary, "object");

    const approve = plan.actions.find((action) => action.type === "approve");
    assert.ok(approve, JSON.stringify(plan));
    assert.equal(approve.original_ref, originalRef);
    assert.equal(approve.review_ref, reviewRef);
    assert.equal(approve.accepted_by, "loop-review");
    assert.equal(approve.review_status, "in_review");
    // The wire is snake_case end to end — the deep conversion is what the
    // loop executor reads, so a camelCase field here would be invisible to it.
    assert.equal(Object.hasOwn(approve, "originalRef"), false);

    // A plan is a decision, never an effect: both cards are where they were.
    assert.equal(dataOf(await call("GET", `/api/v1/tasks/${originalRef}`)).task.status, "in_review");
    assert.equal(dataOf(await call("GET", `/api/v1/tasks/${reviewRef}`)).task.status, "in_review");
  });
});

describe("server/routes — the heartbeat write surface (T-20261017-063818)", () => {
  /** The caller identity every write below carries, as the CLI sends it. */
  const LINUS = { "x-taskctl-actor": JSON.stringify({ kind: "agent", id: "linus" }) };

  /**
   * `demo` is this suite's working project. The cases used to lean on the
   * `projects` describe above having created it; running one case alone filters
   * that fixture out and every write here 404s with `no project demo`. Stand it
   * up in this describe instead — the create is idempotent for our purpose (a
   * full run already has the row, a focused run gets it now), so no case below
   * depends on another describe's side effects.
   */
  const PROJECT = "demo";

  before(async () => {
    const created = await call("POST", "/api/v1/projects", { id: PROJECT, name: "Demo" });
    if (created.body.ok !== true) {
      assert.equal(created.body.error.code, "ID_CONFLICT", JSON.stringify(created.body));
    }
  });

  /** A card `linus` has claimed, ready to pulse. */
  async function claimedCard(title) {
    // `allow_dup` on purpose: the idempotency key is `kind|assignee|source|target`
    // and does **not** look at the title, so three fixture cards for one assignee
    // would otherwise collapse onto the first.
    const created = dataOf(
      await call("POST", "/api/v1/tasks", {
        project_id: PROJECT,
        title,
        assignee: "linus",
        assignee_kind: "agent",
        allow_dup: true,
      }),
    );
    const ref = created.task.identifier;
    const moved = dataOf(await call("POST", `/api/v1/tasks/${ref}/move`, { to: "in_progress" }, LINUS));
    return { ref, task: moved.task };
  }

  it("pulses the claim without touching status or the claimer, and bumps the revision", async () => {
    const { ref, task } = await claimedCard("Pulse me");
    const pulsed = dataOf(await call("POST", `/api/v1/tasks/${ref}/heartbeat`, {}, LINUS));

    assert.equal(pulsed.task.status, "in_progress", "a pulse never moves the card");
    assert.equal(pulsed.task.claimed_by_actor.display_name, "linus", "…nor changes who holds it");
    assert.equal(pulsed.task.claimed_at, task.claimed_at, "the claim itself is not re-stamped");
    assert.equal(pulsed.task.version, task.version + 1, "the pulse is exactly one write");
    assert.ok(
      new Date(pulsed.task.heartbeat_at).getTime() >= new Date(task.heartbeat_at).getTime(),
      `the heartbeat moved forward: ${task.heartbeat_at} → ${pulsed.task.heartbeat_at}`,
    );
  });

  it("records a task_heartbeat activity, which the SSE stream classifies as noise", async () => {
    const { ref } = await claimedCard("Noisy");
    await call("POST", `/api/v1/tasks/${ref}/heartbeat`, {}, LINUS);

    const activities = dataOf(await call("GET", `/api/v1/tasks/${ref}/activities`));
    assert.deepEqual(
      activities.activities.map((activity) => activity.event),
      ["task_created", "task_claimed", "task_heartbeat"],
    );
    assert.ok(SSE_NOISE_EVENTS.includes("task_heartbeat"), "a pulse must not wake the board");
  });

  it("refuses a card that is not in_progress — there is nothing to pulse", async () => {
    const created = dataOf(
      await call("POST", "/api/v1/tasks", { project_id: PROJECT, title: "Still todo", allow_dup: true }),
    );
    const result = await call("POST", `/api/v1/tasks/${created.task.identifier}/heartbeat`, {}, LINUS);

    assert.equal(result.status, 409, JSON.stringify(result.body));
    assert.equal(result.body.error.code, "INVALID_TRANSITION");
    assert.match(result.body.error.message, /nothing to pulse/);
  });

  it("refuses a card that reached a terminal state under the holder — a pulse is not an un-cancel", async () => {
    const { ref, task } = await claimedCard("Canceled under me");
    dataOf(await call("POST", `/api/v1/tasks/${ref}/move`, { to: "canceled" }, LINUS));

    const result = await call("POST", `/api/v1/tasks/${ref}/heartbeat`, {}, LINUS);
    assert.equal(result.status, 409, JSON.stringify(result.body));
    assert.equal(result.body.error.code, "INVALID_TRANSITION");
    assert.match(result.body.error.message, /canceled, not in_progress/);
    // The holder is the one who canceled it, so this is not a permissions
    // refusal — it is the status guard, and the card stays where it was.
    const after = dataOf(await call("GET", `/api/v1/tasks/${ref}`));
    assert.equal(after.task.status, "canceled");
    assert.equal(after.task.version, task.version + 1, "the cancel, and no pulse write");
  });

  it("refuses a non-holder with EXECUTION_ACTIVE, naming the holder rather than their id", async () => {
    const { ref } = await claimedCard("Somebody else's");
    const result = await call("POST", `/api/v1/tasks/${ref}/heartbeat`, {}, {
      "x-taskctl-actor": JSON.stringify({ kind: "agent", id: "elon" }),
    });

    assert.equal(result.status, 409, JSON.stringify(result.body));
    assert.equal(result.body.error.code, "EXECUTION_ACTIVE");
    assert.match(result.body.error.message, /linus/);
    assert.doesNotMatch(result.body.error.message, /[0-9a-f]{8}-[0-9a-f]{4}/, "…and not their uuid");
  });
});

describe("server/routes — comments, relations, sessions, dictionary, export", () => {
  const REF = "DEMO-0001";
  let sibling;
  let epic;

  it("appends and lists comments", async () => {
    const added = dataOf(
      await call("POST", `/api/v1/tasks/${REF}/comments`, { body: "looks good", kind: "decision" }),
    );
    assert.equal(added.comment.kind, "decision");
    assert.equal(added.comment.author_kind, "human", "an anonymous caller is a local human");

    const listed = dataOf(await call("GET", `/api/v1/tasks/${REF}/comments`));
    assert.equal(listed.comments.length, 1);
  });

  it("records the actor the CLI declares", async () => {
    const added = dataOf(
      await call(
        "POST",
        `/api/v1/tasks/${REF}/comments`,
        { body: "from linus", kind: "note" },
        { "x-taskctl-actor": JSON.stringify({ kind: "agent", id: "linus" }) },
      ),
    );
    assert.equal(added.comment.author_kind, "agent");
    assert.equal(added.comment.author.display_name, "linus");
    assert.equal(added.comment.author.kind, "agent", "the ref carries the actor's kind");
  });

  it("re-queues an awaiting card on any human comment, including the UI's discuss kind", async () => {
    const linus = { "x-taskctl-actor": JSON.stringify({ kind: "agent", id: "linus" }) };
    const created = dataOf(
      await call("POST", "/api/v1/tasks", {
        project_id: "demo",
        title: "Any human answer",
        assignee: "linus",
        assignee_kind: "agent",
        allow_dup: true,
      }, linus),
    );
    const ref = created.task.identifier;
    dataOf(await call("POST", `/api/v1/tasks/${ref}/move`, { to: "in_progress" }, linus));
    dataOf(await call("POST", `/api/v1/tasks/${ref}/move`, {
      to: "awaiting",
      awaiting_reason: "E2",
      question: "which schema?",
    }, linus));

    // No actor header: `actorFromRequest` treats the browser as the local human.
    const added = dataOf(
      await call("POST", `/api/v1/tasks/${ref}/comments`, { body: "use v2", kind: "discuss" }),
    );
    assert.equal(added.comment.author_kind, "human");

    const after = dataOf(await call("GET", `/api/v1/tasks/${ref}`));
    assert.equal(after.task.status, "todo");
    assert.equal(after.task.claimed_by, null);
    assert.equal(after.task.awaiting_reason, null);
  });

  it("reads comments newest first with ?order=desc, and limit takes the newest N", async () => {
    const created = dataOf(
      await call("POST", "/api/v1/tasks", { project_id: "demo", title: "Comment order", allow_dup: true }),
    );
    const ref = created.task.identifier;
    dataOf(await call("POST", `/api/v1/tasks/${ref}/comments`, { body: "first", kind: "note" }));
    // A distinct millisecond, so the newest-first assertion does not hinge on
    // the id tie-break the repository uses for equal timestamps.
    await new Promise((resolve) => setTimeout(resolve, 5));
    dataOf(await call("POST", `/api/v1/tasks/${ref}/comments`, { body: "second", kind: "note" }));

    const asc = dataOf(await call("GET", `/api/v1/tasks/${ref}/comments`)).comments;
    const desc = dataOf(await call("GET", `/api/v1/tasks/${ref}/comments?order=desc`)).comments;
    assert.deepEqual(desc.map((c) => c.id), asc.map((c) => c.id).reverse());
    assert.equal(desc[0].body, "second", "the newest comment is first");

    const newest = dataOf(await call("GET", `/api/v1/tasks/${ref}/comments?order=desc&limit=1`)).comments;
    assert.deepEqual(newest.map((c) => c.body), ["second"], "--limit takes the newest N");
  });

  it("adds, lists and removes a relation", async () => {
    // Only an `epic` may be a parent (§4.2), so the fixture is an epic + a child.
    sibling = dataOf(
      await call("POST", "/api/v1/tasks", { project_id: "demo", title: "Child" }),
    ).task;
    epic = dataOf(
      await call("POST", "/api/v1/tasks", { project_id: "demo", title: "Epic", kind: "epic" }),
    ).task;

    // For `parent`, the task the relation hangs off is the *parent* (source) and
    // `target` is the child — the direction the single-parent index assumes.
    const added = dataOf(
      await call("POST", `/api/v1/tasks/${epic.identifier}/relations`, {
        type: "parent",
        target: sibling.identifier,
      }),
    );
    assert.equal(added.relation.type, "parent");
    assert.equal(added.relation.source, epic.id);
    assert.equal(added.relation.target, sibling.id);

    const listed = dataOf(await call("GET", `/api/v1/tasks/${epic.identifier}/relations`));
    assert.equal(listed.children.length, 1);
    assert.equal(listed.children[0].target, sibling.id, "source is the parent, target the child");
    // T-20261015-104813 — each card's own read carries the chain the drawer's
    // prerequisite picker subtracts from its roster, and the chain runs **both
    // ways**: the epic reads its child below it, the child reads its epic above.
    assert.deepEqual(listed.parent_chain, [sibling.id], "the parent's chain is its descendant");
    const onChild = dataOf(await call("GET", `/api/v1/tasks/${sibling.identifier}/relations`));
    assert.deepEqual(onChild.parent_chain, [epic.id], "the child's chain is its ancestor");

    const removed = dataOf(
      await call("DELETE", `/api/v1/tasks/${epic.identifier}/relations/${added.relation.id}`),
    );
    assert.equal(removed.removed, true);
    assert.equal(dataOf(await call("GET", `/api/v1/tasks/${epic.identifier}/relations`)).children.length, 0);
  });

  it("serves an epic's whole descendant tree, a card row per descendant", async () => {
    // Self-contained: the suite's other blocks run in declaration order, but a
    // test picked out by name must still stand on its own project.
    dataOf(await call("POST", "/api/v1/projects", { id: "dsc", name: "Descendants" }));
    const make = async (title, kind) =>
      dataOf(await call("POST", "/api/v1/tasks", { project_id: "dsc", title, kind, allow_dup: true })).task;
    const root = await make("Descendant root", "epic");
    const mid = await make("Descendant middle", "epic");
    const leaf = await make("Descendant leaf", "task");
    const grandchild = await make("Descendant grandchild", "task");
    for (const [parent, child] of [
      [root, mid],
      [root, leaf],
      [mid, grandchild],
    ]) {
      dataOf(
        await call("POST", `/api/v1/tasks/${parent.identifier}/relations`, {
          type: "parent",
          target: child.identifier,
        }),
      );
    }

    const listed = dataOf(await call("GET", `/api/v1/tasks/${root.identifier}/relations`));
    // Breadth first — both children before the grandchild — and each row is the
    // card row the drawer renders (id + identifier + title + status + kind),
    // not a relation edge.
    assert.deepEqual(
      listed.descendants.map((row) => row.identifier),
      [mid.identifier, leaf.identifier, grandchild.identifier],
    );
    assert.deepEqual(Object.keys(listed.descendants[0]).sort(), ["id", "identifier", "kind", "status", "title"]);
    assert.equal(listed.descendants[0].title, "Descendant middle");
    assert.equal(listed.descendants[0].kind, "epic");
    assert.equal(listed.children.length, 2, "the one-hop `children` field is unchanged");

    const leafListing = dataOf(await call("GET", `/api/v1/tasks/${leaf.identifier}/relations`));
    assert.deepEqual(leafListing.descendants, [], "a leaf has no descendants");
  });

  it("registers, lists and closes an agent session", async () => {
    const registered = dataOf(
      await call("POST", `/api/v1/tasks/${REF}/sessions`, {
        seg: "seg2",
        owner: "linus",
        owner_kind: "claude",
        session_id: "d144dea1-f923-5ed8-8e6e-6e889abf76e5",
        goal: "ship the drawer ordering",
        meta: { harness: "claude" },
      }),
    );
    assert.equal(registered.session.status, "running");
    assert.equal(registered.session.goal, "ship the drawer ordering");
    assert.deepEqual(registered.session.meta, { harness: "claude" });

    // A row registered without telemetry reports `telemetry: null` — the drawer
    // hides the strip rather than drawing an empty skeleton.
    assert.equal(registered.session.telemetry, null);

    // A re-registration that omits the goal keeps the one already recorded; a
    // partial meta merges into the recorded object; the telemetry snapshot joins
    // it in the same write.
    dataOf(
      await call("POST", `/api/v1/tasks/${REF}/sessions`, {
        seg: "seg2",
        owner: "linus",
        owner_kind: "claude",
        session_id: "d144dea1-f923-5ed8-8e6e-6e889abf76e5",
        phase: "verify",
        meta: { thread_id: "t1" },
        telemetry: {
          usage_session: "native-abc",
          models: ["deepseek-flash"],
          role_skill: "linus",
          role_skill_source: "host-inject",
          started_at: "2026-11-24T18:49:49.294Z",
          active_ms: 60_000,
          last_turn_ms: 30_000,
          turns: 1,
        },
      }),
    );

    const listed = dataOf(await call("GET", `/api/v1/tasks/${REF}/sessions`));
    assert.equal(listed.sessions.length, 1);
    assert.equal(listed.sessions[0].goal, "ship the drawer ordering");
    assert.equal(listed.sessions[0].phase, "verify");
    assert.deepEqual(listed.sessions[0].meta, { harness: "claude", thread_id: "t1" });
    assert.deepEqual(listed.sessions[0].telemetry, {
      usage_session: "native-abc",
      model: "deepseek-flash",
      models: ["deepseek-flash"],
      role_skill: "linus",
      role_skill_source: "host-inject",
      skills: [],
      // TP-0589 · BM-15 — the receipt is derived at the wire boundary: a role
      // skill with no observed evidence reads `not_delivered`.
      delivery_receipt: [{ name: "linus", hash: null, delivery: "not_delivered" }],
      tokens: { input: null, output: null, cache_read: null, cache_write: null },
      cost_usd: null,
      duration: {
        started_at: "2026-11-24T18:49:49.294Z",
        active_ms: 60_000,
        last_turn_ms: 30_000,
        turns: 1,
      },
      token_source: null,
      runtime_version: null,
    });

    const closed = dataOf(
      await call("POST", `/api/v1/tasks/${REF}/sessions/${registered.session.id}/close`, {
        // TP-0611 — the settle analytics ride the close's `meta`; they join the
        // recorded keys instead of replacing them.
        meta: { role: "Linus", duration_ms: "30000", outcome: "completed" },
        telemetry: { active_ms: 90_000, last_turn_ms: 30_000, turns: 2 },
      }),
    );
    assert.equal(closed.session.status, "closed");
    assert.equal(closed.session.telemetry.duration.active_ms, 90_000, "close carries the final snapshot");
    assert.equal(closed.session.telemetry.usage_session, "native-abc", "an omitted field keeps its value");
    assert.deepEqual(closed.session.meta, {
      harness: "claude",
      thread_id: "t1",
      role: "Linus",
      duration_ms: "30000",
      outcome: "completed",
    }, "the close's meta merges over the registration keys");

    // The natural-key close, and the board-wide read. A second session makes
    // the owner filter non-vacuous. A row written before the analytics keys
    // existed (no meta at all) closes untouched by a meta-less close.
    const second = dataOf(
      await call("POST", `/api/v1/tasks/${REF}/sessions`, {
        seg: "seg3",
        owner: "linus",
        owner_kind: "codex",
        session_id: "c0ffee00-0000-5000-8000-000000000003",
      }),
    );
    assert.equal(second.session.telemetry, null, "a row with no telemetry reports null");
    const closedByKey = dataOf(
      await call("POST", `/api/v1/tasks/${REF}/sessions/close`, { seg: "seg3", owner: "linus" }),
    );
    assert.equal(closedByKey.session.id, second.session.id);
    assert.equal(closedByKey.session.status, "closed");
    assert.equal(closedByKey.session.telemetry, null, "a close with no snapshot leaves the row's null");
    assert.deepEqual(closedByKey.session.meta, {}, "a legacy row's meta is left alone");

    const boardWide = dataOf(await call("GET", "/api/v1/sessions?owner=linus"));
    assert.deepEqual(boardWide.sessions.map((s) => s.id).sort(), [registered.session.id, second.session.id].sort());
    assert.ok(boardWide.sessions.every((s) => s.task_identifier === REF && typeof s.task_title === "string" && s.task_title.length > 0));
    assert.equal((await call("GET", "/api/v1/sessions")).body.error.code, "VALIDATION_FAILED");
  });

  it("refuses a non-object meta on the registration path, with or without a pid", async () => {
    // A pid makes `registerSession` build the meta object itself; a spread over
    // a string or an array would hide the caller's value from the repository's
    // guard, so the refusal has to hold on both paths.
    for (const [label, extra] of [["with a pid", { pid: process.pid }], ["without a pid", {}]]) {
      for (const meta of ["oops", ["a", "b"]]) {
        const refused = await call("POST", `/api/v1/tasks/${REF}/sessions`, {
          seg: `meta-guard-${label === "with a pid" ? "pid" : "nopid"}-${Array.isArray(meta) ? "array" : "string"}`,
          owner: "linus",
          owner_kind: "claude",
          session_id: "s-1",
          meta,
          ...extra,
        });
        assert.equal(refused.status, 400, label);
        assert.equal(refused.body.error.code, "VALIDATION_FAILED", label);
        assert.equal(refused.body.error.details.field, "meta", label);
      }
    }
    const listed = dataOf(await call("GET", `/api/v1/tasks/${REF}/sessions`)).sessions;
    assert.deepEqual(
      listed.filter((session) => session.seg.startsWith("meta-guard")),
      [],
      "a refused registration stores no row",
    );
  });

  it("reads the dictionary, and offers no way to write it", async () => {
    const actors = dataOf(await call("GET", "/api/v1/actors?q=lin"));
    assert.equal(actors.entries.length, 1);
    assert.equal(actors.entries[0].display_name, "linus");
    assert.equal(typeof actors.entries[0].id, "string");

    // The management surface does not exist, so it cannot be reached.
    assert.equal((await call("POST", "/api/v1/actors", { name: "x" })).status, 404);
    assert.equal((await call("DELETE", "/api/v1/actors/x")).status, 404);
  });

  it("reads the label registry, and offers no way to write it", async () => {
    const labels = dataOf(await call("GET", "/api/v1/labels"));
    assert.equal(labels.labels.length, 1, "the one label a task named");
    assert.equal(labels.labels[0].display_name, "m2");
    assert.equal(labels.labels[0].norm, "m2");
    assert.equal(labels.labels[0].use_count, 1);
    assert.match(labels.labels[0].color, /^#[0-9a-f]{6}$/i);
    assert.equal(labels.labels[0].archived_at, null);

    assert.deepEqual(dataOf(await call("GET", "/api/v1/labels?q=nope")).labels, []);
    assert.equal(dataOf(await call("GET", "/api/v1/labels?q=M2")).labels.length, 1, "case-insensitive");
    assert.equal(dataOf(await call("GET", "/api/v1/labels?project_id=demo&limit=1")).labels.length, 1);
    assert.equal(dataOf(await call("GET", "/api/v1/labels?project_id=other")).labels.length, 0);
    assert.equal(dataOf(await call("GET", "/api/v1/labels?include_archived=1")).labels.length, 1);
    // Labels have no management surface, so there is nowhere to write one.
    assert.equal((await call("POST", "/api/v1/labels", { name: "x" })).status, 404);
    assert.equal((await call("DELETE", "/api/v1/labels/x")).status, 404);
  });

  it("returns markdown from /export rather than writing files", async () => {
    const exported = dataOf(await call("POST", "/api/v1/export", { project_id: "demo" }));
    // Against the board's own count rather than a literal: the export must cover
    // every card of the project, and a fixture added anywhere above moves that
    // number without saying anything about the export.
    const listed = dataOf(await call("GET", "/api/v1/tasks?project_id=demo&include_archived=1"));
    assert.equal(exported.cards.length, listed.tasks.length);
    const card = exported.cards.find((c) => c.identifier === REF);
    assert.match(card.markdown, /^---\n/);
    assert.match(card.markdown, /id: DEMO-0001/);
  });
});

describe("server/routes — the edges a happy path never reaches", () => {
  it("reads query parameters: filters, limits, offsets and archived rows", async () => {
    const listed = dataOf(
      await call("GET", "/api/v1/tasks?include_archived=1&offset=0&limit=100&assignee_id=nobody"),
    );
    assert.equal(listed.tasks.length, 0, "an unknown assignee matches nothing");

    const everything = dataOf(await call("GET", "/api/v1/tasks?include_archived=1"));
    assert.ok(everything.tasks.length >= 2);

    const commented = dataOf(await call("GET", "/api/v1/tasks/DEMO-0001/comments?kind=note&limit=1"));
    assert.equal(commented.comments.length, 1);
    assert.equal(commented.comments[0].kind, "note");
    const after = dataOf(
      await call("GET", `/api/v1/tasks/DEMO-0001/comments?after=${encodeURIComponent("2999-01-01T00:00:00.000Z")}`),
    );
    assert.equal(after.comments.length, 0, "nothing is newer than the future");

    const dictionary = dataOf(await call("GET", "/api/v1/actors?q=lin&limit=1"));
    assert.equal(dictionary.entries.length, 1);
    assert.equal(dataOf(await call("GET", "/api/v1/projects?include_archived=1")).projects.length >= 1, true);
  });

  it("patches a project's labels and readme, and 404s an unknown one", async () => {
    const patched = dataOf(
      await call("PATCH", "/api/v1/projects/demo", {
        labels: ["a"],
        readme: "hello",
      }),
    );
    assert.deepEqual(patched.project.labels, ["a"]);
    assert.equal(patched.project.readme, "hello");

    const missing = await call("PATCH", "/api/v1/projects/nope", { name: "X" });
    assert.equal(missing.status, 404);
    assert.equal(missing.body.error.code, "NOT_FOUND");

    const conflict = await call("POST", "/api/v1/projects", { id: "demo", name: "Dup" });
    assert.equal(conflict.status, 409);
    assert.equal(conflict.body.error.code, "ID_CONFLICT");
  });

  it("creates a task with the less common fields, and refuses a second project id", async () => {
    const epic = dataOf(
      await call("POST", "/api/v1/tasks", {
        project_id: "demo",
        title: "An epic",
        kind: "epic",
        status: "backlog",
        description: "…",
        identifier: "DEMO-9001",
        source_path: "cards/epic.md",
        reporter: "elon",
        reporter_kind: "human",
      }),
    );
    assert.equal(epic.task.identifier, "DEMO-9001");
    assert.equal(epic.task.kind, "epic");
    assert.equal(epic.task.status, "backlog");
    assert.equal(epic.task.source_path, "cards/epic.md");
    assert.equal(epic.task.reporter.display_name, "elon");

    const again = await call("POST", "/api/v1/tasks", { project_id: "demo", title: "x", identifier: "DEMO-9001" });
    assert.equal(again.status, 409);
    assert.equal(again.body.error.code, "IDENTIFIER_CONFLICT");
  });

  it("patches the remaining task fields and honours if_version", async () => {
    const current = dataOf(await call("GET", "/api/v1/tasks/DEMO-9001")).task;
    const patched = dataOf(
      await call("PATCH", "/api/v1/tasks/DEMO-9001", {
        description: "written",
        priority: "urgent",
        labels: ["x", "y"],
        if_version: current.version,
      }),
    );
    assert.equal(patched.task.description, "written");
    assert.equal(patched.task.priority, "urgent");
    assert.deepEqual(patched.task.labels, ["x", "y"]);

    const conflict = await call("PATCH", "/api/v1/tasks/DEMO-9001", { title: "nope", if_version: 1 });
    assert.equal(conflict.status, 409);
    assert.equal(conflict.body.error.code, "VERSION_CONFLICT");
  });

  it("moves with if_version, and records seg/session on a delivered report", async () => {
    // DEMO-9001 is an epic (a grouping card) and an epic may not be claimed, so
    // the move/deliver path uses a plain card.
    const movable = dataOf(await call("POST", "/api/v1/tasks", { project_id: "demo", title: "Movable" })).task;
    dataOf(
      await call("POST", `/api/v1/tasks/${movable.identifier}/move`, {
        to: "in_progress",
        if_version: movable.version,
      }),
    );

    const delivered = dataOf(
      await call("POST", `/api/v1/tasks/${movable.identifier}/deliver`, {
        report: {
          conclusion: "done",
          acceptance: [{ text: "a", status: "met", note: "ran it (evidence[1])" }],
          evidence: [
            { kind: "commit", sha: "abc1234" },
            { kind: "path", path: "x" },
          ],
        },
        seg: "seg9",
        session_id: "session-9",
      }),
    );
    assert.equal(delivered.report.seg, "seg9");
    assert.equal(delivered.report.session_id, "session-9");
  });

  it("adds a relation with force/origin, and 404s an unknown relation on remove", async () => {
    const tasks = dataOf(await call("GET", "/api/v1/tasks?include_archived=1")).tasks;
    const [first, second] = tasks;
    const added = dataOf(
      await call("POST", `/api/v1/tasks/${first.identifier}/relations`, {
        type: "blocks",
        target: second.identifier,
        force: true,
        origin: "imported",
      }),
    );
    assert.equal(added.relation.origin, "imported");

    const missing = await call("DELETE", `/api/v1/tasks/${first.identifier}/relations/999999`);
    assert.equal(missing.status, 404);
    assert.equal(missing.body.error.code, "NOT_FOUND");
  });

  it("registers a session with phase/pid, closes as failed, and 404s an unknown session", async () => {
    const registered = dataOf(
      await call("POST", "/api/v1/tasks/DEMO-0001/sessions", {
        seg: "s-extra",
        owner: "linus",
        owner_kind: "claude",
        session_id: "session-x",
        phase: "review",
        pid: 4242,
      }),
    );
    assert.equal(registered.session.phase, "review");
    assert.equal(registered.session.pid, 4242);

    const closed = dataOf(
      await call("POST", `/api/v1/tasks/DEMO-0001/sessions/${registered.session.id}/close`, { status: "failed" }),
    );
    assert.equal(closed.session.status, "failed");

    const unknown = await call("POST", "/api/v1/tasks/DEMO-0001/sessions/nope/close", {});
    assert.equal(unknown.status, 404);
  });

  it("treats a missing body as an empty object, and refuses a body that is not one", async () => {
    // `readJsonBody` sees zero bytes and answers `{}`; the handler then decides.
    const empty = await fetch(`${base}/api/v1/tasks/DEMO-0001/comments`, {
      method: "POST",
      headers: { "content-type": "application/json" },
    });
    assert.equal(empty.status, 400, "no body ⇒ no comment body");

    const arrayBody = await fetch(`${base}/api/v1/tasks/DEMO-0001/comments`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: "[1,2,3]",
    });
    assert.equal(arrayBody.status, 400);
    assert.match((await arrayBody.json()).error.message, /must be a JSON object/);

    const notJson = await fetch(`${base}/api/v1/tasks/DEMO-0001/comments`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: "{oops",
    });
    assert.equal(notJson.status, 400);
    assert.match((await notJson.json()).error.message, /not JSON/);
  });

  it("refuses a body larger than the limit instead of buffering it", async () => {
    const huge = JSON.stringify({ body: "x".repeat(1024 * 1024 + 64) });
    const response = await fetch(`${base}/api/v1/tasks/DEMO-0001/comments`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: huge,
    });
    assert.equal(response.status, 413);
    assert.match((await response.json()).error.message, /exceeds/);
  });

  it("falls back to a local human when the actor header is malformed", async () => {
    const added = dataOf(
      await call("POST", "/api/v1/tasks/DEMO-0001/comments", { body: "x" }, { "x-taskctl-actor": "{not json" }),
    );
    assert.equal(added.comment.author_kind, "human");
    assert.equal(added.comment.author.display_name, "local");
    assert.equal(added.comment.author.kind, "human");

    const odd = dataOf(
      await call("POST", "/api/v1/tasks/DEMO-0001/comments", { body: "y" }, { "x-taskctl-actor": JSON.stringify({ kind: "wizard", id: "z" }) }),
    );
    assert.equal(odd.comment.author_kind, "wizard", "an unfamiliar kind reaches the board as itself");
    assert.equal(odd.comment.author.display_name, "z");
  });

  it("exports without archived rows when asked", async () => {
    const exported = dataOf(await call("POST", "/api/v1/export", { project_id: "demo", include_archived: false }));
    assert.equal(exported.cards.every((card) => typeof card.markdown === "string"), true);
  });
});

describe("server/routes — the authorization rejection, over a real socket", () => {
  it("answers 401/403 with the standard envelope when authorization denies", async () => {
    // `authorize` is injectable for exactly this reason: a test process cannot
    // genuinely arrive from a non-loopback address, so the *decision* is faked
    // while the delivery of its result goes over a real HTTP connection.
    const dir = mkdtempSync(join(tmpdir(), "meerkat-taskpanel-denied-"));
    tempDirs.push(dir);
    const denied = await createTaskd({
      dataDir: dir,
      host: "127.0.0.1",
      port: 0,
      env: {},
      authorize: () => ({
        ok: false,
        status: 401,
        payload: {
          ok: false,
          error: {
            code: "VALIDATION_FAILED",
            message: "this board requires an access token for non-local requests",
            http: 401,
            details: { reason: "missing_token" },
            hint: null,
          },
        },
      }),
    });
    try {
      const response = await fetch(`${denied.url}/api/v1/projects`);
      assert.equal(response.status, 401);
      const body = await response.json();
      assert.equal(body.ok, false);
      assert.equal(body.error.details.reason, "missing_token");

      // `/health` stays open: it is the liveness probe, and it exposes nothing.
      const health = await fetch(`${denied.url}/health`);
      assert.equal(health.status, 200);
    } finally {
      await denied.close();
    }
  });
});

describe("server/routes — a session registered from headers only", () => {
  it("falls back to the CLI's session/seg headers when the body leaves them out", async () => {
    const registered = dataOf(
      await call(
        "POST",
        "/api/v1/tasks/DEMO-0001/sessions",
        { owner_kind: "codex", owner: "linus" },
        { "x-taskctl-session": "session-from-header", "x-taskctl-seg": "seg-from-header" },
      ),
    );
    assert.equal(registered.session.session_id, "session-from-header");
    assert.equal(registered.session.seg, "seg-from-header");
  });
});

// Last on purpose: earlier "edges" tests read the *global* task list and assume
// its first two rows share a project. This one adds a second project, so it runs
// after them (M3fix D1).
describe("server/routes — task_create cannot enter a delivery state (M3fix D1)", () => {
  before(async () => {
    dataOf(await call("POST", "/api/v1/projects", { id: "cg", name: "Create Gate" }));
  });

  it("refuses in_review/done exactly as a reportless move is refused", async () => {
    for (const status of ["in_review", "done"]) {
      const refused = await call("POST", "/api/v1/tasks", { project_id: "cg", title: "Too soon", status });
      assert.equal(refused.status, 422, JSON.stringify(refused.body));
      assert.equal(refused.body.error.code, "REPORT_REQUIRED");
      assert.equal(refused.body.error.details.round, 1);
      assert.deepEqual(refused.body.error.details.existingRounds, []);
      assert.match(refused.body.error.hint.command, /issue deliver CG-0001/);
      assert.match(refused.body.error.hint.alternative, /--no-report --reason/);
    }

    // Nothing was written, and the serial was not burned.
    assert.deepEqual(dataOf(await call("GET", "/api/v1/tasks?project_id=cg")).tasks, []);
  });

  it("still creates a task in the states it may start in", async () => {
    const created = dataOf(await call("POST", "/api/v1/tasks", { project_id: "cg", title: "Fine", status: "todo" }));
    assert.equal(created.task.status, "todo");
    assert.equal(created.task.identifier, "CG-0001", "a refused create did not burn the serial");

    const backlog = dataOf(await call("POST", "/api/v1/tasks", { project_id: "cg", title: "Later", status: "backlog" }));
    assert.equal(backlog.task.status, "backlog");
  });
});

// Also last, for the same reason as the block above: it adds a project and tasks
// that the earlier global-list assertions must not see.
describe("server/routes — creation idempotency (T-20261009-175500)", () => {
  before(async () => {
    dataOf(await call("POST", "/api/v1/projects", { id: "idem", name: "Idem" }));
  });

  it("re-uses the existing task for a repeated idem key (HTTP 200, same id)", async () => {
    const first = dataOf(await call("POST", "/api/v1/tasks", { project_id: "idem", title: "Ship it", idem: "k-http-1" }));
    assert.equal(first.task.identifier, "IDEM-0001");

    const again = await call("POST", "/api/v1/tasks", { project_id: "idem", title: "Ship it (retry)", idem: "k-http-1" });
    assert.equal(again.status, 200, "a reuse is a success, not a conflict");
    assert.equal(again.body.ok, true);
    assert.equal(again.body.data.task.id, first.task.id);
    assert.equal(again.body.data.task.identifier, "IDEM-0001");

    const listed = dataOf(await call("GET", "/api/v1/tasks?project_id=idem"));
    assert.equal(listed.tasks.length, 1, "no second row");
  });

  it("creates a second task when allow_dup is set", async () => {
    const first = dataOf(await call("POST", "/api/v1/tasks", { project_id: "idem", title: "A", idem: "k-http-2" }));
    const dup = dataOf(await call("POST", "/api/v1/tasks", { project_id: "idem", title: "B", idem: "k-http-2", allow_dup: true }));
    assert.notEqual(dup.task.id, first.task.id);
  });
});

// Last on purpose, for the same reason as the two blocks above: it adds a
// project and tasks that the earlier global-list assertions must not see.
describe("server/routes — candidates (the poll read)", () => {
  it("lists claimable cards and excludes unmet deps and epics", async () => {
    await call("POST", "/api/v1/projects", { id: "cand", name: "Cand" });

    // `allow_dup` keeps the four cards distinct: they share one assignee, so the
    // creation idempotency key would otherwise converge them onto one card.
    const ready = dataOf(
      await call("POST", "/api/v1/tasks", { project_id: "cand", title: "Ready", assignee: "pollbot", assignee_kind: "agent", allow_dup: true }),
    );
    dataOf(
      await call("POST", "/api/v1/tasks", { project_id: "cand", title: "Epic", kind: "epic", assignee: "pollbot", assignee_kind: "agent", allow_dup: true }),
    );
    const blocked = dataOf(
      await call("POST", "/api/v1/tasks", { project_id: "cand", title: "Blocked", assignee: "pollbot", assignee_kind: "agent", allow_dup: true }),
    );
    const blocker = dataOf(
      await call("POST", "/api/v1/tasks", { project_id: "cand", title: "Blocker", assignee: "pollbot", assignee_kind: "agent", allow_dup: true }),
    );
    // `blocks` source = blocker, target = blocked — the blocked card's depends_on.
    dataOf(await call("POST", `/api/v1/tasks/${blocker.task.identifier}/relations`, { type: "blocks", target: blocked.task.identifier }));

    const candidates = dataOf(await call("GET", "/api/v1/tasks/candidates?assignee=pollbot"));
    // The read is weight-ordered by default, so the two surviving cards may
    // arrive in either order (the blocker unblocks an open card, so it leads).
    // The point of this test is the exclusion, not the intra-bucket order.
    assert.deepEqual(
      candidates.candidates.map((c) => c.identifier).sort(),
      [ready.task.identifier, blocker.task.identifier].sort(),
      "the blocked card is excluded (depends_on unmet) and so is the epic",
    );
    assert.deepEqual(
      Object.keys(candidates.candidates[0]).sort(),
      [
        "assignee",
        "assignee_id",
        "assignee_kind",
        "created_at",
        "delivery_round",
        "id",
        "identifier",
        "meta",
        "priority",
        "project",
        "reason",
        "review_of",
        "review_round",
        "sort",
        "status",
        "target",
        "title",
        "version",
      ],
      "the card's fields, its opaque meta, and `reason`",
    );
    // ADR 0015: the poll routes by the card's assignee, so the read carries it.
    assert.equal(candidates.candidates[0].assignee, "pollbot");
    assert.equal(candidates.candidates[0].assignee_kind, "agent");
    assert.equal(typeof candidates.candidates[0].assignee_id, "string");
    assert.equal(candidates.candidates[0].status, "todo");
    assert.equal(candidates.candidates[0].project, "cand");
    assert.equal(candidates.candidates[0].reason, "ready");
  });

  it("answers an empty list for an unknown assignee, and 400 without one", async () => {
    const none = dataOf(await call("GET", "/api/v1/tasks/candidates?assignee=nobody"));
    assert.deepEqual(none.candidates, []);

    const missing = await call("GET", "/api/v1/tasks/candidates");
    assert.equal(missing.status, 400, JSON.stringify(missing.body));
    assert.equal(missing.body.error.code, "VALIDATION_FAILED");
    assert.equal(missing.body.error.details.field, "assignee");
  });
});

// Last, like the blocks above: it adds a project the earlier global reads must
// not see.
describe("server/routes — claim enforces the assignee (T-20261009-230500)", () => {
  const asAgent = (id) => ({ "x-taskctl-actor": JSON.stringify({ kind: "agent", id }) });
  const assignedCard = (title) =>
    call("POST", "/api/v1/tasks", {
      project_id: "clm",
      title,
      assignee: "linus",
      assignee_kind: "agent",
      allow_dup: true,
    }).then(dataOf);

  before(async () => {
    dataOf(await call("POST", "/api/v1/projects", { id: "clm", name: "Claim" }));
  });

  it("lets the assignee move their card to in_progress (200)", async () => {
    const card = await assignedCard("For linus");
    const moved = dataOf(
      await call("POST", `/api/v1/tasks/${card.task.identifier}/move`, { to: "in_progress" }, asAgent("linus")),
    );
    assert.equal(moved.task.status, "in_progress");
    assert.equal(moved.task.claimed_by_actor.display_name, "linus");
  });

  it("refuses a different actor with 409 not_assignee", async () => {
    const card = await assignedCard("For linus 2");
    const refused = await call(
      "POST",
      `/api/v1/tasks/${card.task.identifier}/move`,
      { to: "in_progress" },
      asAgent("elon"),
    );
    assert.equal(refused.status, 409, JSON.stringify(refused.body));
    assert.equal(refused.body.error.code, "not_assignee");
    assert.match(refused.body.error.hint.fix, /--allow-steal/);
  });

  it("takes it with allow_steal, and the takeover is readable as a change comment", async () => {
    const card = await assignedCard("For linus 3");
    const moved = dataOf(
      await call(
        "POST",
        `/api/v1/tasks/${card.task.identifier}/move`,
        { to: "in_progress", allow_steal: true, reason: "linus is on another card" },
        asAgent("elon"),
      ),
    );
    assert.equal(moved.task.claimed_by_actor.display_name, "elon");

    const comments = dataOf(await call("GET", `/api/v1/tasks/${card.task.identifier}/comments`));
    assert.equal(comments.comments.length, 1);
    assert.equal(comments.comments[0].kind, "change");
    assert.match(comments.comments[0].body, /linus/);
    assert.match(comments.comments[0].body, /elon/);
  });

  it("refuses allow_steal without a reason", async () => {
    const card = await assignedCard("For linus 4");
    const refused = await call(
      "POST",
      `/api/v1/tasks/${card.task.identifier}/move`,
      { to: "in_progress", allow_steal: true },
      asAgent("elon"),
    );
    assert.equal(refused.status, 400, JSON.stringify(refused.body));
    assert.equal(refused.body.error.code, "VALIDATION_FAILED");
    assert.equal(refused.body.error.details.field, "reason");
  });

  it("refuses a non-assignee takeover past six hours, and takes it with allow_steal", async () => {
    const card = await assignedCard("For linus stale");
    const ref = card.task.identifier;
    dataOf(await call("POST", `/api/v1/tasks/${ref}/move`, { to: "in_progress" }, asAgent("linus")));
    taskd.board.db
      .prepare("UPDATE tasks SET heartbeat_at = ? WHERE identifier = ?")
      .run("2020-01-01T00:00:00.000Z", ref);

    // The lock has rotted; the route has not. A bare takeover is refused.
    const refused = await call("POST", `/api/v1/tasks/${ref}/claim`, {}, asAgent("elon"));
    assert.equal(refused.status, 409, JSON.stringify(refused.body));
    assert.equal(refused.body.error.code, "not_assignee");

    const took = dataOf(
      await call(
        "POST",
        `/api/v1/tasks/${ref}/claim`,
        { allow_steal: true, reason: "linus is unavailable" },
        asAgent("elon"),
      ),
    );
    assert.equal(took.task.claimed_by_actor.display_name, "elon");
    assert.equal(took.task.assignee.display_name, "linus", "the route stands across the override");
  });
});

describe("server/routes — blocked_reason over HTTP (0016)", () => {
  // The regression this pins: `blocked_reason` was readable everywhere and
  // writable nowhere — `moveCas` and `moveStatus` took it, but neither entry
  // point (the CLI flag, this body) carried it, so `git grep blocked_reason
  // src/server/` was empty. These assertions go to the *column*, not only to the
  // response, because a wire field that is echoed back proves nothing landed.
  // Captured from the create response rather than hardcoded: the identifier's
  // prefix is the project's own business (`projectPrefix()`), not this test's.
  let REF;
  const columnOf = (identifier) =>
    taskd.board.db
      .prepare("SELECT blocked_reason FROM tasks WHERE identifier = ?")
      .get(identifier).blocked_reason;

  before(async () => {
    dataOf(await call("POST", "/api/v1/projects", { id: "blk", name: "Block" }));
    const created = dataOf(await call("POST", "/api/v1/tasks", { project_id: "blk", title: "Waiting on a dep" }));
    REF = created.task.identifier;
  });

  it("writes the class into the column on a move into `blocked`, and clears it on the move out", async () => {
    const blocked = dataOf(
      await call("POST", `/api/v1/tasks/${REF}/move`, { to: "blocked", blocked_reason: "dependency" }),
    );
    assert.equal(blocked.task.status, "blocked");
    assert.equal(blocked.task.blocked_reason, "dependency", "the wire projection carries it");
    assert.equal(columnOf(REF), "dependency", "and the row itself does — not merely the response");

    const back = dataOf(await call("POST", `/api/v1/tasks/${REF}/move`, { to: "in_progress" }));
    assert.equal(back.task.status, "in_progress");
    assert.equal(back.task.blocked_reason, null);
    assert.equal(columnOf(REF), null, "the reason describes the current block, so leaving clears it");
  });

  it("accepts a block with no stated class, and refuses a value that is not a literal", async () => {
    const anonymous = dataOf(await call("POST", `/api/v1/tasks/${REF}/move`, { to: "blocked" }));
    assert.equal(anonymous.task.blocked_reason, null, "an unstated class is legal and stays null");
    assert.equal(columnOf(REF), null);
    dataOf(await call("POST", `/api/v1/tasks/${REF}/move`, { to: "in_progress" }));

    const refused = await call(
      "POST",
      `/api/v1/tasks/${REF}/move`,
      { to: "blocked", blocked_reason: "deps" },
    );
    assert.equal(refused.status, 400, JSON.stringify(refused.body));
    assert.equal(refused.body.error.code, "VALIDATION_FAILED");
    assert.equal(refused.body.error.details.field, "blocked_reason");
    assert.deepEqual(refused.body.error.details.allowed, [
      "clarify",
      "decision",
      "dependency",
      "out_of_bounds",
      "defect",
      "external",
      "resource",
      "worker_no_delivery",
      "unknown",
    ]);
    assert.equal(columnOf(REF), null, "a refused move wrote nothing");
    assert.equal(dataOf(await call("GET", `/api/v1/tasks/${REF}`)).task.status, "in_progress");
  });

  it("still ignores an unknown body key, so the declaration did not tighten the shape", async () => {
    const moved = dataOf(
      await call("POST", `/api/v1/tasks/${REF}/move`, { to: "blocked", blocked_reason: "resource", nonsense: true }),
    );
    assert.equal(moved.task.blocked_reason, "resource");
    dataOf(await call("POST", `/api/v1/tasks/${REF}/move`, { to: "canceled" }));
    assert.equal(columnOf(REF), null);
  });

  it("writes the question on an agent's awaiting move, and refuses one without it (0034)", async () => {
    const AS = { "x-taskctl-actor": JSON.stringify({ kind: "agent", id: "linus" }) };
    dataOf(await call("POST", "/api/v1/projects", { id: "ask", name: "Ask" }));
    const created = dataOf(
      await call("POST", "/api/v1/tasks", {
        project_id: "ask",
        title: "Ask me",
        assignee: "linus",
        assignee_kind: "agent",
        // The idem key is kind|assignee|source|target; an earlier test's card
        // has the same shape, so opt out of the reuse.
        allow_dup: true,
      }),
    );
    const ref = created.task.identifier;
    dataOf(await call("POST", `/api/v1/tasks/${ref}/move`, { to: "in_progress" }, AS));

    const refused = await call(
      "POST",
      `/api/v1/tasks/${ref}/move`,
      { to: "awaiting", awaiting_reason: "E2" },
      AS,
    );
    assert.equal(refused.status, 422, JSON.stringify(refused.body));
    assert.equal(refused.body.error.code, "QUESTION_REQUIRED");

    const waiting = dataOf(
      await call(
        "POST",
        `/api/v1/tasks/${ref}/move`,
        { to: "awaiting", awaiting_reason: "E2", question: "which schema?" },
        AS,
      ),
    );
    assert.equal(waiting.task.status, "awaiting");
    const comments = dataOf(await call("GET", `/api/v1/tasks/${ref}/comments?kind=question`));
    assert.deepEqual(comments.comments.map((comment) => comment.body), ["which schema?"]);
  });
});

describe("server/routes — leaving `blocked` over HTTP (TP-0127)", () => {
  // The browser gains a `blocked` exit in this card. The server's half is that
  // the move is one reasonless write, and the row it lands is the one the
  // state machine describes: no class, the stop's timestamp kept, no claim and
  // no new delivery round. Asserted at the column, because the projection could
  // echo a field the row never took.
  const AS = { "x-taskctl-actor": JSON.stringify({ kind: "agent", id: "linus" }) };
  let REF;
  const rowOf = () =>
    taskd.board.db
      .prepare(
        "SELECT status, blocked_reason, blocked_at, claimed_by, delivery_round FROM tasks WHERE identifier = ?",
      )
      .get(REF);

  before(async () => {
    dataOf(await call("POST", "/api/v1/projects", { id: "ublk", name: "Unblock" }));
    const created = dataOf(
      await call("POST", "/api/v1/tasks", { project_id: "ublk", title: "Stop and release", allow_dup: true }),
    );
    REF = created.task.identifier;
  });

  it("moves blocked → backlog with no reason, and the row reflects the exit", async () => {
    dataOf(await call("POST", `/api/v1/tasks/${REF}/move`, { to: "in_progress" }, AS));
    const stopped = dataOf(
      await call("POST", `/api/v1/tasks/${REF}/move`, { to: "blocked", blocked_reason: "dependency" }, AS),
    );
    assert.equal(stopped.task.status, "blocked");
    const before = rowOf();
    assert.equal(before.blocked_reason, "dependency");
    assert.notEqual(before.claimed_by, null, "a blocked card is still the same executor's card");

    const released = dataOf(await call("POST", `/api/v1/tasks/${REF}/move`, { to: "backlog" }, AS));
    assert.equal(released.task.status, "backlog");
    assert.equal(released.task.version, stopped.task.version + 1, "one CAS write");

    const after = rowOf();
    assert.equal(after.blocked_reason, null, "the class described the block, and the block ended");
    assert.equal(after.blocked_at, before.blocked_at, "the stop's timestamp is history and stays");
    assert.equal(after.claimed_by, null, "backlog holds no claim (the CHECK depends on it)");
    assert.equal(after.delivery_round, before.delivery_round, "leaving blocked is not a new round");
  });
});

// Last, and on its own project: T-20261015-063755 asked for the wire-level
// half of the ancestor ruling — the defect was reported through the API (N10b
// and N10c both answered HTTP 200), so the regression is asserted where it was
// seen, not only in the schema.
describe("server/routes — a blocks edge may not join an ancestor and a descendant (T-20261015-063755)", () => {
  let epic;
  let child;
  let grandchild;
  let sibling;

  before(async () => {
    dataOf(await call("POST", "/api/v1/projects", { id: "chn", name: "Chain" }));
    const card = (title, kind) =>
      call("POST", "/api/v1/tasks", { project_id: "chn", title, ...(kind ? { kind } : {}), allow_dup: true }).then(
        (r) => dataOf(r).task,
      );
    epic = await card("Epic", "epic");
    child = await card("Child", "epic");
    grandchild = await card("Grandchild");
    sibling = await card("Sibling");
    // `parent` hangs off the *parent*, and `target` is the child.
    for (const [parent, kid] of [[epic, child], [child, grandchild], [epic, sibling]]) {
      dataOf(await call("POST", `/api/v1/tasks/${parent.identifier}/relations`, { type: "parent", target: kid.identifier }));
    }
  });

  /** `POST …/relations` with `source` = the blocker, as the wire defines it. */
  const depend = (blocker, blocked) =>
    call("POST", `/api/v1/tasks/${blocker.identifier}/relations`, { type: "blocks", target: blocked.identifier });

  it("refuses the descendant depending on its own parent (N10b), 422", async () => {
    const refused = await depend(grandchild, epic);
    assert.equal(refused.status, 422, JSON.stringify(refused.body));
    assert.equal(refused.body.error.code, "RELATION_CYCLE");
    assert.match(refused.body.error.message, /ancestor and a descendant cannot depend on each other/);
  });

  it("refuses the epic depending on its own descendant, immediate or not (N10c), 422", async () => {
    for (const descendant of [child, grandchild]) {
      const refused = await depend(epic, descendant);
      assert.equal(refused.status, 422, JSON.stringify(refused.body));
      assert.equal(refused.body.error.code, "RELATION_CYCLE");
      assert.match(refused.body.error.message, /parent chain/);
    }
  });

  it("still orders two siblings of the same epic (200)", async () => {
    const accepted = dataOf(await depend(sibling, child));
    assert.equal(accepted.relation.type, "blocks");
    assert.equal(accepted.relation.source, sibling.id);
    assert.equal(accepted.relation.target, child.id);
  });

  it("wrote no edge for any of the refused ones", async () => {
    // Every refused pair named the epic as one end, so an edge left behind by
    // any of them would be listed on it.
    const onEpic = dataOf(await call("GET", `/api/v1/tasks/${epic.identifier}/relations`));
    assert.deepEqual(
      onEpic.relations.filter((r) => r.type === "blocks"),
      [],
      "a refused edge must leave no row behind",
    );
    const onChild = dataOf(await call("GET", `/api/v1/tasks/${child.identifier}/relations`));
    assert.deepEqual(
      onChild.relations.filter((r) => r.type === "blocks").map((r) => [r.source, r.target]),
      [[sibling.id, child.id]],
      "only the sibling edge the previous case accepted was written",
    );
  });
});

describe("server/routes — the acceptance wire (M6)", () => {
  it("projects parent_id and the structural review marker", async () => {
    const epic = dataOf(
      await call("POST", "/api/v1/tasks", {
        project_id: "demo",
        title: "Wire container",
        kind: "epic",
        allow_dup: true,
      }),
    ).task;
    const child = dataOf(
      await call("POST", "/api/v1/tasks", {
        project_id: "demo",
        title: "Wire child",
        allow_dup: true,
      }),
    ).task;
    dataOf(
      await call("POST", `/api/v1/tasks/${epic.identifier}/relations`, {
        type: "parent",
        target: child.id,
      }),
    );
    await deliverCard(child.identifier);
    const review = dataOf(
      await call("POST", "/api/v1/tasks", {
        project_id: "demo",
        title: "Wire review",
        allow_dup: true,
        review_of: child.identifier,
        meta: { review_round: 1, flow: "B" },
      }),
    ).task;

    assert.equal(child.review_of_id, null, "an ordinary card carries no marker");
    assert.equal(epic.parent_id, null);

    const listed = dataOf(await call("GET", "/api/v1/tasks?project_id=demo&limit=500"));
    const byId = new Map(listed.tasks.map((task) => [task.id, task]));
    assert.equal(byId.get(child.id).parent_id, epic.id, "the child names its container");
    assert.equal(byId.get(epic.id).parent_id, null);
    assert.equal(byId.get(review.id).review_of_id, child.id, "the id, not the identifier");
    assert.equal(byId.get(review.id).review_round, 1);
    assert.equal(byId.get(review.id).parent_id, null);
    // The target as a card row, batched for the page: the reviewed card may sit
    // in a column whose page is not loaded.
    assert.deepEqual(byId.get(review.id).review_target, {
      id: child.id,
      identifier: child.identifier,
      title: child.title,
      // The local `child` row predates `deliverCard`; the page row is current.
      status: byId.get(child.id).status,
    });
    assert.equal(byId.get(child.id).review_target, null, "an ordinary card has no target");
    assert.equal(review.meta.review_of, child.identifier, "creation stamps the identifier into meta");
    assert.equal(review.meta.review_round, 1, "and the integer round");
    assert.equal(review.meta.flow, "B", "other meta keys survive");

    const single = dataOf(await call("GET", `/api/v1/tasks/${child.identifier}`));
    assert.equal(single.task.parent_id, epic.id, "the single read projects it too");
    const reviewItem = dataOf(await call("GET", `/api/v1/tasks/${review.identifier}`));
    assert.equal(
      reviewItem.task.review_target?.identifier,
      child.identifier,
      "the item read resolves the target too, so the drawer needs no board page",
    );
  });

  it("accepts review_round as a top-level create field", async () => {
    const original = dataOf(
      await call("POST", "/api/v1/tasks", {
        project_id: "demo",
        title: "Wire original",
        allow_dup: true,
      }),
    ).task;
    await deliverCard(original.identifier);
    const review = dataOf(
      await call("POST", "/api/v1/tasks", {
        project_id: "demo",
        title: "Wire review round",
        allow_dup: true,
        review_of: original.identifier,
        review_round: 1,
      }),
    ).task;

    assert.equal(review.review_of_id, original.id);
    assert.equal(review.review_round, 1, "the top-level field reached the marker resolver");
    assert.equal(review.meta.review_of, original.identifier);
    assert.equal(review.meta.review_round, 1);
  });
});

describe("server/routes — exporting one card", () => {
  let original;
  let archived;

  before(async () => {
    dataOf(await call("POST", "/api/v1/projects", { id: "exf", name: "Export ref" }));
    dataOf(await call("POST", "/api/v1/projects", { id: "exg", name: "Export ref two" }));
    original = dataOf(
      await call("POST", "/api/v1/tasks", { project_id: "exf", title: "Original" }),
    ).task;
    dataOf(await call("POST", "/api/v1/tasks", { project_id: "exf", title: "Other" }));
    archived = dataOf(
      await call("POST", "/api/v1/tasks", { project_id: "exf", title: "Archived" }),
    ).task;
    dataOf(await call("POST", `/api/v1/tasks/${archived.identifier}/move`, { to: "canceled" }));
    dataOf(await call("POST", `/api/v1/tasks/${archived.identifier}/archive`, { days: 0 }));
  });

  it("returns exactly the referenced card, by identifier and by uuid", async () => {
    for (const ref of [original.identifier, original.id]) {
      const exported = dataOf(await call("POST", "/api/v1/export", { ref }));
      assert.equal(exported.cards.length, 1);
      assert.equal(exported.cards[0].identifier, original.identifier);
      assert.equal(exported.cards[0].task_id, original.id);
      assert.equal(exported.cards[0].status, original.status);
      assert.match(exported.cards[0].markdown, /^---\n/);
      assert.match(exported.cards[0].markdown, new RegExp(`id: ${original.identifier}`));
    }
  });

  it("exports an archived card by ref even when include_archived is false", async () => {
    const exported = dataOf(
      await call("POST", "/api/v1/export", { ref: archived.identifier, include_archived: false }),
    );
    assert.equal(exported.cards.length, 1);
    assert.equal(exported.cards[0].identifier, archived.identifier);
  });

  it("refuses ref with project_id, a missing ref, and an ambiguous identifier", async () => {
    const both = await call("POST", "/api/v1/export", {
      ref: original.identifier,
      project_id: "exf",
    });
    assert.equal(both.status, 400, JSON.stringify(both.body));
    assert.equal(both.body.error.code, "VALIDATION_FAILED");

    const missing = await call("POST", "/api/v1/export", { ref: "NOPE-9999" });
    assert.equal(missing.status, 404);
    assert.equal(missing.body.error.code, "NOT_FOUND");

    dataOf(
      await call("POST", "/api/v1/tasks", {
        project_id: "exf",
        title: "Ambiguous one",
        identifier: "AMBIG-EXP-7777",
      }),
    );
    dataOf(
      await call("POST", "/api/v1/tasks", {
        project_id: "exg",
        title: "Ambiguous two",
        identifier: "AMBIG-EXP-7777",
      }),
    );
    const ambiguous = await call("POST", "/api/v1/export", { ref: "AMBIG-EXP-7777" });
    assert.equal(ambiguous.status, 400);
    assert.equal(ambiguous.body.error.code, "VALIDATION_FAILED");
  });

  it("keeps the whole-project export when no ref is given", async () => {
    const exported = dataOf(await call("POST", "/api/v1/export", { project_id: "exf" }));
    const listed = dataOf(await call("GET", "/api/v1/tasks?project_id=exf&include_archived=1"));
    assert.equal(exported.cards.length, listed.tasks.length);
  });
});

describe("server/routes — the review filter", () => {
  let original;
  let review;

  before(async () => {
    dataOf(await call("POST", "/api/v1/projects", { id: "rvf", name: "Review filter" }));
    dataOf(await call("POST", "/api/v1/projects", { id: "rvg", name: "Review filter two" }));
    original = dataOf(
      await call("POST", "/api/v1/tasks", { project_id: "rvf", title: "Original" }),
    ).task;
    await deliverCard(original.identifier);
    review = dataOf(
      await call("POST", "/api/v1/tasks", {
        project_id: "rvf",
        title: "Review",
        review_of: original.identifier,
        review_round: 1,
        assignee: "linus",
      }),
    ).task;
    dataOf(await call("POST", "/api/v1/tasks", { project_id: "rvf", title: "Unrelated" }));
  });

  it("returns the review cards by identifier and by uuid", async () => {
    const byIdentifier = dataOf(
      await call("GET", `/api/v1/tasks?review_of=${encodeURIComponent(original.identifier)}`),
    );
    assert.deepEqual(byIdentifier.tasks.map((task) => task.identifier), [review.identifier]);

    const byId = dataOf(await call("GET", `/api/v1/tasks?review_of=${original.id}`));
    assert.deepEqual(byId.tasks.map((task) => task.identifier), [review.identifier]);
  });

  it("intersects with the other list filters", async () => {
    const scoped = dataOf(
      await call(
        "GET",
        `/api/v1/tasks?review_of=${original.id}&project_id=rvf&status=todo&assignee_id=${review.assignee.id}`,
      ),
    );
    assert.deepEqual(scoped.tasks.map((task) => task.identifier), [review.identifier]);

    const empty = dataOf(await call("GET", `/api/v1/tasks?review_of=${original.id}&status=done`));
    assert.deepEqual(empty.tasks, []);
  });

  it("reads kind literally: review returns reviews, task excludes them", async () => {
    // ADR 0014 — `kind` is the stored type, not an alias over the marker.
    const reviews = dataOf(await call("GET", "/api/v1/tasks?project_id=rvf&kind=review"));
    assert.deepEqual(reviews.tasks.map((task) => task.identifier), [review.identifier]);

    const tasks = dataOf(await call("GET", "/api/v1/tasks?project_id=rvf&kind=task"));
    assert.ok(!tasks.tasks.some((task) => task.identifier === review.identifier), "kind=task no longer returns a review");
    assert.ok(tasks.tasks.some((task) => task.identifier === original.identifier));

    // The readable word stays the wire's discriminant.
    assert.equal(reviews.tasks[0].role, "review");
    assert.equal(tasks.tasks.find((task) => task.identifier === original.identifier).role, "task");
  });

  it("reports a missing ref, and refuses an ambiguous identifier", async () => {
    for (const ref of ["NOPE-9999", ""]) {
      const result = await call("GET", `/api/v1/tasks?review_of=${encodeURIComponent(ref)}`);
      assert.equal(result.status, 404, JSON.stringify(result.body));
      assert.equal(result.body.error.code, "NOT_FOUND");
    }

    dataOf(
      await call("POST", "/api/v1/tasks", {
        project_id: "rvf",
        title: "Ambiguous one",
        identifier: "AMBIG-7777",
      }),
    );
    dataOf(
      await call("POST", "/api/v1/tasks", {
        project_id: "rvg",
        title: "Ambiguous two",
        identifier: "AMBIG-7777",
      }),
    );
    const ambiguous = await call("GET", "/api/v1/tasks?review_of=AMBIG-7777");
    assert.equal(ambiguous.status, 400, JSON.stringify(ambiguous.body));
    assert.equal(ambiguous.body.error.code, "VALIDATION_FAILED");
  });
});

describe("server/requests — query-string coercions", () => {
  it("reads the liberal boolean vocabulary", () => {
    for (const word of ["1", "true", "yes", "on"]) assert.equal(truthy(word), true, word);
    for (const word of ["0", "false", "no", "off", "", null, undefined]) {
      assert.equal(truthy(word), false, String(word));
    }
  });

  it("parses an integer or says nothing", () => {
    assert.equal(intOrUndefined("12"), 12);
    assert.equal(intOrUndefined(" 7 "), 7);
    for (const value of ["", null, undefined, "x"]) {
      assert.equal(intOrUndefined(value), undefined, String(value));
    }
  });
});

// ---------------------------------------------------------------------------
// 0031 — no project reviewer override, no project acceptance
// ---------------------------------------------------------------------------

describe("server/routes — no project reviewer or acceptance (0031/0002)", () => {
  const AGENT = { "x-taskctl-actor": JSON.stringify({ kind: "agent", id: "agent-a" }) };

  it("drops the retired reviewer and acceptance fields", async () => {
    const created = dataOf(
      await call("POST", "/api/v1/projects", {
        id: "frq",
        name: "Flow Required",
        acceptance: "agent",
        reviewer: "jobs",
      }),
    );
    assert.equal(created.project.acceptance, undefined);
    assert.equal(created.project.reviewer, undefined);

    const updated = dataOf(
      await call("PATCH", "/api/v1/projects/frq", {
        name: "Flow Required (renamed)",
        acceptance: "off",
        reviewer: "",
      }),
    );
    assert.equal(updated.project.acceptance, undefined);
    assert.equal(updated.project.reviewer, undefined);
  });

  it("defaults the card to auto and lets an explicit value win", async () => {
    dataOf(await call("POST", "/api/v1/projects", { id: "frd", name: "Required" }));
    const omitted = dataOf(
      await call("POST", "/api/v1/tasks", { project_id: "frd", title: "omitted" }, AGENT),
    );
    assert.equal(omitted.task.acceptance_mode, "auto");

    const stated = dataOf(
      await call(
        "POST",
        "/api/v1/tasks",
        { project_id: "frd", title: "stated", acceptance_mode: "off" },
        AGENT,
      ),
    );
    assert.equal(stated.task.acceptance_mode, "off");
  });

  it("plans an auto_accept for a delivered off card", async () => {
    dataOf(await call("POST", "/api/v1/projects", { id: "fof", name: "Off" }));
    const created = dataOf(
      await call("POST", "/api/v1/tasks", {
        project_id: "fof",
        title: "no review",
        acceptance_mode: "off",
      }),
    );
    assert.equal(created.task.acceptance_mode, "off");
    const delivered = await deliverCard(created.task.identifier);
    assert.equal(delivered.task.status, "in_review");

    const plan = dataOf(
      await call("POST", "/api/v1/tasks/reconcile", { workflow: true, reviewer: "jobs" }),
    );
    const action = plan.workflow.actions.find(
      (item) => item.type === "auto_accept" && item.original_ref === created.task.identifier,
    );
    assert.ok(action, JSON.stringify(plan.workflow.actions));
    assert.equal(action.accepted_by, "loop-auto");
  });
});

describe("server/routes — the board read's filters (GET /api/v1/tasks)", () => {
  /** One project whose cards differ on exactly one filter each. */
  async function filterBoard() {
    dataOf(await call("POST", "/api/v1/projects", { id: "flt", name: "Filters" }));
    // Only an epic may be a parent (`tr_rel_parent_epic`).
    const parent = dataOf(
      await call("POST", "/api/v1/tasks", { project_id: "flt", title: "Parent", kind: "epic" }),
    ).task;
    const child = dataOf(
      await call("POST", "/api/v1/tasks", {
        project_id: "flt",
        title: "Child",
        labels: ["ui", "api"],
        meta: { target: "app", flow: "review", count: 3 },
      }),
    ).task;
    const other = dataOf(
      await call("POST", "/api/v1/tasks", {
        project_id: "flt",
        title: "Other",
        labels: ["api"],
        meta: { target: "lib" },
      }),
    ).task;
    dataOf(
      await call("POST", `/api/v1/tasks/${parent.identifier}/relations`, {
        type: "parent",
        target: child.identifier,
      }),
    );
    return { parent, child, other };
  }

  const ids = (data) => data.tasks.map((task) => task.id).sort();

  it("filters by parent, kind, label, target and meta, and combines them", async () => {
    const { parent, child, other } = await filterBoard();

    assert.deepEqual(ids(dataOf(await call("GET", `/api/v1/tasks?project_id=flt&parent=${parent.identifier}`))), [child.id]);
    assert.deepEqual(ids(dataOf(await call("GET", "/api/v1/tasks?project_id=flt&kind=task"))), [child.id, other.id].sort());
    assert.deepEqual(ids(dataOf(await call("GET", "/api/v1/tasks?project_id=flt&kind=epic"))), [parent.id]);
    assert.deepEqual(ids(dataOf(await call("GET", "/api/v1/tasks?project_id=flt&label=ui"))), [child.id]);
    assert.deepEqual(ids(dataOf(await call("GET", "/api/v1/tasks?project_id=flt&label=ui&label=api"))), [child.id]);
    assert.deepEqual(ids(dataOf(await call("GET", "/api/v1/tasks?project_id=flt&label=ui&label=nope"))), []);
    assert.deepEqual(ids(dataOf(await call("GET", "/api/v1/tasks?project_id=flt&target=lib"))), [other.id]);
    // `count` is stored as a JSON number; the comparison is textual, so the
    // caller's `3` matches it.
    assert.deepEqual(
      ids(dataOf(await call("GET", "/api/v1/tasks?project_id=flt&meta=flow%3Dreview&meta=count%3D3"))),
      [child.id],
    );
    assert.deepEqual(ids(dataOf(await call("GET", "/api/v1/tasks?project_id=flt&meta=flow%3Dnope"))), []);
  });

  it("resolves --assignee through the dictionary, and refuses it beside assignee_id", async () => {
    await call("POST", "/api/v1/tasks", {
      project_id: "flt",
      title: "Assigned",
      assignee: "grace",
      assignee_kind: "agent",
    });
    assert.equal(dataOf(await call("GET", "/api/v1/tasks?project_id=flt&assignee=grace")).tasks.length, 1);
    // An unknown name is the empty scope, never "no filter".
    assert.deepEqual(dataOf(await call("GET", "/api/v1/tasks?project_id=flt&assignee=nobody")).tasks, []);

    const both = await call("GET", "/api/v1/tasks?project_id=flt&assignee=grace&assignee_id=abc");
    assert.equal(both.status, 400);
    assert.equal(both.body.error.code, "VALIDATION_FAILED");
  });

  it("refuses an unknown kind and a malformed meta pair", async () => {
    const kind = await call("GET", "/api/v1/tasks?kind=nope");
    assert.equal(kind.status, 400);
    assert.equal(kind.body.error.code, "VALIDATION_FAILED");

    const meta = await call("GET", "/api/v1/tasks?meta=naked");
    assert.equal(meta.status, 400);
    assert.equal(meta.body.error.code, "VALIDATION_FAILED");
    assert.equal(meta.body.error.details.field, "meta");
  });

  it("keeps the filter under the limit: the page is filtered, not truncated first", async () => {
    // `limit=1` after the filter must still find the matching card even though a
    // non-matching card was created first (so a page cut before the filter would
    // have spent its one slot on the wrong card).
    const filtered = dataOf(await call("GET", "/api/v1/tasks?project_id=flt&target=lib&limit=1"));
    assert.equal(filtered.tasks.length, 1);
    assert.equal(filtered.tasks[0].meta.target, "lib");
  });
});

describe("server/routes — the board read's totals (GET /api/v1/tasks)", () => {
  it("answers `total` and `active_total` beside every list page", async () => {
    dataOf(await call("POST", "/api/v1/projects", { id: "cnt", name: "Counts" }));
    const first = dataOf(await call("POST", "/api/v1/tasks", { project_id: "cnt", title: "one" })).task;
    const second = dataOf(await call("POST", "/api/v1/tasks", { project_id: "cnt", title: "two" })).task;

    const plain = dataOf(await call("GET", "/api/v1/tasks?project_id=cnt&limit=1"));
    assert.equal(plain.total, 2, "the whole scoped set, not the page");
    assert.equal(plain.active_total, 2);
    assert.equal(plain.tasks.length, 1);

    // A terminal card moves from `active_total` to the terminal remainder but
    // stays in `total` (`todo → canceled` is on the whitelist).
    dataOf(await call("POST", `/api/v1/tasks/${first.identifier}/move`, { to: "canceled" }));
    const after = dataOf(await call("GET", "/api/v1/tasks?project_id=cnt"));
    assert.equal(after.total, 2);
    assert.equal(after.active_total, 1);
    assert.ok(after.tasks.some((task) => task.id === second.id));
  });

  it("answers the scoped counts and the active scope past the old page cap", async () => {
    // TP-0212 — the read a caller needs without the page: `counts` is counted over
    // the whole scoped set (505 terminal cards here, past the retired 500-card
    // cap), `active` narrows to the non-terminal half, and `identifier` is one
    // batched read of the refs a local file names. Everything is pushed into SQL;
    // none of it is page arithmetic.
    const commands = taskd.board.commands;
    const actor = { kind: "agent", id: "fixture" };
    const DONE = 505;
    dataOf(await call("POST", "/api/v1/projects", { id: "agg", name: "Aggregate" }));
    for (let index = 0; index < DONE; index += 1) {
      const task = commands.createTask({
        projectId: "agg",
        title: `finished ${index}`,
        actor,
        allowDup: true,
      });
      commands.moveStatus({ id: task.id, to: "canceled", actor });
    }
    const active = [0, 1, 2].map((index) =>
      commands.createTask({ projectId: "agg", title: `active ${index}`, actor, allowDup: true }),
    );

    const aggregate = dataOf(await call("GET", "/api/v1/tasks?project_id=agg&counts=1&limit=0"));
    assert.equal(aggregate.total, DONE + active.length, "the whole scoped set, not the page");
    assert.equal(aggregate.active_total, active.length);
    assert.deepEqual(aggregate.counts, { canceled: DONE, todo: active.length });
    assert.deepEqual(aggregate.tasks, [], "`limit=0` is the aggregate-only read");

    const activePage = dataOf(await call("GET", "/api/v1/tasks?project_id=agg&active=1&limit=2"));
    assert.equal(activePage.total, active.length, "the active scope, not the whole board");
    assert.equal(activePage.active_total, active.length);
    assert.equal(activePage.tasks.length, 2);
    assert.ok(
      activePage.tasks.every((task) => task.status !== "canceled"),
      "a terminal card never enters the active scope",
    );

    const named = dataOf(
      await call(
        "GET",
        `/api/v1/tasks?project_id=agg&identifier=${active[0].identifier}&identifier=${active[1].identifier}`,
      ),
    );
    assert.deepEqual(
      named.tasks.map((task) => task.identifier).sort(),
      [active[0].identifier, active[1].identifier].sort(),
      "one batched read of the named refs",
    );

    const plain = dataOf(await call("GET", "/api/v1/tasks?project_id=agg&limit=1"));
    assert.equal("counts" in plain, false, "the aggregate is opt-in, so every old response is unchanged");
  });
});

describe("actorFromRequest — the configured human default", () => {
  it("uses TASKCTL_HUMAN when the request carries no actor header", () => {
    assert.deepEqual(
      actorFromRequest({ headers: {} }, { TASKCTL_HUMAN: "Alice" }),
      { kind: "human", id: "Alice" },
    );
  });

  it("falls back to local when the key is absent or blank", () => {
    assert.deepEqual(actorFromRequest({ headers: {} }, {}), { kind: "human", id: "local" });
    assert.deepEqual(actorFromRequest({ headers: {} }, { TASKCTL_HUMAN: "  " }), {
      kind: "human",
      id: "local",
    });
  });

  it("keeps an explicit header authoritative", () => {
    const req = { headers: { "x-taskctl-actor": JSON.stringify({ kind: "agent", id: "linus" }) } };
    assert.deepEqual(actorFromRequest(req, { TASKCTL_HUMAN: "Alice" }), {
      kind: "agent",
      id: "linus",
    });
  });
});

describe("server — the configured human name reaches header-less writes", () => {
  it("attributes a comment to TASKCTL_HUMAN when no X-Taskctl-Actor is sent", async () => {
    const dir = mkdtempSync(join(tmpdir(), "meerkat-taskpanel-human-"));
    tempDirs.push(dir);
    const board = await createTaskd({
      dataDir: dir,
      host: "127.0.0.1",
      port: 0,
      env: { TASKCTL_HUMAN: "Alice" },
    });
    const callAt = async (method, path, body, headers = {}) => {
      const response = await fetch(`${board.url}${path}`, {
        method,
        headers: { "content-type": "application/json", ...headers },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      });
      return { status: response.status, body: await response.json() };
    };
    try {
      await callAt("POST", "/api/v1/projects", { id: "demo", name: "Demo" });
      const task = dataOf(await callAt("POST", "/api/v1/tasks", { project_id: "demo", title: "Human card" })).task;
      const added = dataOf(await callAt("POST", `/api/v1/tasks/${task.identifier}/comments`, { body: "hi" }));
      assert.equal(added.comment.author_kind, "human");
      assert.equal(added.comment.author.display_name, "Alice");
    } finally {
      await board.close();
    }
  });
});

describe("server/routes — the two card shapes (TP-0475)", () => {
  let card;

  before(async () => {
    dataOf(await call("POST", "/api/v1/projects", { id: "shp", name: "Shapes" }));
    card = dataOf(
      await call("POST", "/api/v1/tasks", {
        project_id: "shp",
        title: "Two shapes",
        description: "the item's content, never the collection's",
        // The create path seeds the frozen baseline from `meta.acceptance`; the
        // `acceptance_legacy` seed is the other content key a summary strips.
        meta: {
          acceptance: ["first item", "second item"],
          acceptance_legacy: ["seed two"],
          team: "panel",
        },
      }),
    ).task;
    for (const body of ["oldest", "middle", "newest"]) {
      dataOf(await call("POST", `/api/v1/tasks/${card.identifier}/comments`, { body }));
    }
  });

  it("answers the collection with status and routing only", async () => {
    const list = dataOf(await call("GET", "/api/v1/tasks?project_id=shp"));
    const row = list.tasks.find((task) => task.identifier === card.identifier);
    assert.ok(row, "the card is on the collection page");
    assert.equal(row.title, "Two shapes");
    assert.equal(row.acceptance_count, 2);
    assert.deepEqual(row.evolution_cadence, { max_rounds: 12, slice_rounds: 12 });
    // The card has no children; the batched count says so rather than omitting
    // the fields (a consumer reads numbers, never presence).
    assert.deepEqual(
      [row.subtask_total, row.subtask_done, row.subtask_canceled],
      [0, 0, 0],
      "a childless summary states zero direct children",
    );
    assert.equal(row.review_target, null, "an ordinary card names no review target");
    for (const field of ["description", "acceptance", "evolution"]) {
      assert.equal(Object.hasOwn(row, field), false, `a summary must not carry ${field}`);
    }
    assert.equal(Object.hasOwn(row.meta, "acceptance"), false, "the meta seed is stripped");
    assert.equal(Object.hasOwn(row.meta, "acceptance_legacy"), false);
    assert.equal(row.meta.team, "panel", "the rest of the routing bag stays");
    for (const field of ["comments", "reports", "relations", "sessions", "attachments"]) {
      assert.equal(Object.hasOwn(row, field), false, `the collection must not carry ${field}`);
    }
  });

  it("states a card's direct-child progress from one batched read", async () => {
    const parent = dataOf(
      await call("POST", "/api/v1/tasks", { project_id: "shp", title: "A container", kind: "epic" }),
    ).task;
    const children = [];
    for (const title of ["child one", "child two", "child three"]) {
      const child = dataOf(
        await call("POST", "/api/v1/tasks", { project_id: "shp", title }),
      ).task;
      // `create`'s `parent` feeds the idempotency key only; the edge is the
      // relations route's (the same one the CLI's `relation add` writes).
      dataOf(
        await call("POST", `/api/v1/tasks/${parent.identifier}/relations`, {
          type: "parent",
          target: child.identifier,
        }),
      );
      children.push(child);
    }
    // Cancel two of the three: the summary must keep `canceled` apart from
    // `done`, because the epic line closes on both while the generic meter
    // counts `done` only.
    for (const child of children.slice(0, 2)) {
      dataOf(
        await call("POST", `/api/v1/tasks/${child.identifier}/move`, {
          to: "canceled",
          if_version: child.version,
        }),
      );
    }

    const list = dataOf(await call("GET", "/api/v1/tasks?project_id=shp"));
    const row = list.tasks.find((task) => task.identifier === parent.identifier);
    assert.ok(row, "the container is on the collection page");
    assert.deepEqual(
      [row.subtask_total, row.subtask_done, row.subtask_canceled],
      [3, 0, 2],
      "direct children by status, batched for the page",
    );

    // The item read states the same numbers, so the drawer and the card cannot
    // disagree about a container's progress.
    const item = dataOf(await call("GET", `/api/v1/tasks/${parent.identifier}`));
    assert.deepEqual(
      [item.task.subtask_total, item.task.subtask_done, item.task.subtask_canceled],
      [3, 0, 2],
    );
  });

  it("keeps a summary under 4 KiB even when the description is 64 KiB", async () => {
    const big = dataOf(
      await call("POST", "/api/v1/tasks", {
        project_id: "shp",
        title: "Big description",
        description: "x".repeat(64 * 1024),
      }),
    ).task;
    const list = dataOf(await call("GET", "/api/v1/tasks?project_id=shp"));
    const row = list.tasks.find((task) => task.identifier === big.identifier);
    assert.ok(row, "the card is on the collection page");
    assert.ok(
      JSON.stringify(row).length < 4 * 1024,
      `a summary card must stay under 4 KiB: ${JSON.stringify(row).length} bytes`,
    );
  });

  it("answers the item with the full card and its direct collections", async () => {
    const item = dataOf(await call("GET", `/api/v1/tasks/${card.identifier}`));
    assert.deepEqual(
      Object.keys(item).sort(),
      ["attachments", "comments", "relations", "report_waivers", "reports", "sessions", "task"],
    );
    assert.equal(item.task.description, "the item's content, never the collection's");
    assert.deepEqual(item.task.acceptance, ["first item", "second item"]);
    assert.deepEqual(item.task.evolution, {});
    assert.equal(item.comments.length, 3);
    assert.equal(Object.hasOwn(item, "activities"), false, "activities stays its own route");
  });

  it("caps the comment trail with comment_limit; 0 = no cap; default 50", async () => {
    const one = dataOf(await call("GET", `/api/v1/tasks/${card.identifier}?comment_limit=1`));
    assert.equal(one.comments.length, 1);
    assert.equal(one.comments[0].body, "newest", "newest first");

    const all = dataOf(await call("GET", `/api/v1/tasks/${card.identifier}?comment_limit=0`));
    assert.equal(all.comments.length, 3);

    const byDefault = dataOf(await call("GET", `/api/v1/tasks/${card.identifier}`));
    assert.equal(byDefault.comments.length, 3);
  });

  it("caps the default trail at 50 on a card that has more than 50", async () => {
    // A three-comment fixture would pass under an unlimited default; 60 makes
    // the 50 falsifiable and proves the newest 50 are the ones kept.
    const many = dataOf(
      await call("POST", "/api/v1/tasks", { project_id: "shp", title: "Many comments" }),
    ).task;
    for (let index = 1; index <= 60; index += 1) {
      dataOf(
        await call("POST", `/api/v1/tasks/${many.identifier}/comments`, { body: `c${index}` }),
      );
    }
    const byDefault = dataOf(await call("GET", `/api/v1/tasks/${many.identifier}`));
    assert.equal(byDefault.comments.length, 50, "the route default is 50");
    assert.equal(byDefault.comments[0].body, "c60", "newest first");
    assert.equal(byDefault.comments.at(-1).body, "c11", "the newest 50, not the oldest 50");

    const raised = dataOf(
      await call("GET", `/api/v1/tasks/${many.identifier}?comment_limit=60`),
    );
    assert.equal(raised.comments.length, 60);

    const all = dataOf(await call("GET", `/api/v1/tasks/${many.identifier}?comment_limit=0`));
    assert.equal(all.comments.length, 60, "0 means no cap");
  });

  it("reads comment_limit=0 as the whole trail, past the 500-row storage default", async () => {
    // The repository's omitted-limit default is 500; 0 must not inherit it.
    const bulk = dataOf(
      await call("POST", "/api/v1/tasks", { project_id: "shp", title: "Past 500" }),
    ).task;
    for (let index = 1; index <= 505; index += 1) {
      dataOf(
        await call("POST", `/api/v1/tasks/${bulk.identifier}/comments`, { body: `c${index}` }),
      );
    }
    const all = dataOf(await call("GET", `/api/v1/tasks/${bulk.identifier}?comment_limit=0`));
    assert.equal(all.comments.length, 505, "0 is no cap, not the 500-row default");
    assert.equal(new Set(all.comments.map((comment) => comment.body)).size, 505);

    const explicit = dataOf(
      await call("GET", `/api/v1/tasks/${bulk.identifier}?comment_limit=505`),
    );
    assert.equal(explicit.comments.length, 505);

    const byDefault = dataOf(await call("GET", `/api/v1/tasks/${bulk.identifier}`));
    assert.equal(byDefault.comments.length, 50, "the default still returns the newest 50");

    // The standalone read shares the repository, and therefore the spelling.
    const standalone = dataOf(
      await call("GET", `/api/v1/tasks/${bulk.identifier}/comments?limit=0`),
    );
    assert.equal(standalone.comments.length, 505);
  });

  it("refuses a negative or unparseable trail limit", async () => {
    for (const path of [
      `/api/v1/tasks/${card.identifier}?comment_limit=-1`,
      `/api/v1/tasks/${card.identifier}?comment_limit=nope`,
    ]) {
      const refused = await call("GET", path);
      assert.equal(refused.status, 400, path);
      assert.equal(refused.body.error.code, "VALIDATION_FAILED", path);
      assert.equal(refused.body.error.details.field, "comment_limit", path);
    }
    const standalone = await call(
      "GET",
      `/api/v1/tasks/${card.identifier}/comments?limit=-1`,
    );
    assert.equal(standalone.status, 400, "the standalone read refuses the same spelling");
    assert.equal(standalone.body.error.code, "VALIDATION_FAILED");
  });

  it("serves the same relations object its own route does, minus task_id", async () => {
    const item = dataOf(await call("GET", `/api/v1/tasks/${card.identifier}`));
    const { task_id: _taskId, ...edges } = dataOf(
      await call("GET", `/api/v1/tasks/${card.identifier}/relations`),
    );
    assert.deepEqual(item.relations, edges);
  });
});

describe("server/routes — sessions summary (TP-0612)", () => {
  let summaryDir;
  let summaryTaskd;
  let now = "2026-12-08T12:00:00.000Z";

  async function sc(method, path, body) {
    const response = await fetch(`${summaryTaskd.url}${path}`, {
      method,
      headers: { "content-type": "application/json" },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    const text = await response.text();
    return { status: response.status, body: text === "" ? null : JSON.parse(text) };
  }

  before(async () => {
    summaryDir = mkdtempSync(join(tmpdir(), "meerkat-taskpanel-sessions-summary-"));
    summaryTaskd = await createTaskd({
      dataDir: summaryDir,
      host: "127.0.0.1",
      port: 0,
      env: {},
      clock: () => new Date(now),
    });
    dataOf(await sc("POST", "/api/v1/projects", { id: "obs", name: "Observability" }));
  });

  after(async () => {
    if (summaryTaskd) await summaryTaskd.close();
    if (summaryDir) rmSync(summaryDir, { recursive: true, force: true });
  });

  it("aggregates 7d turns, outcomes, duration p50/p90, cost_usd (null when missing), last_active_at and running_tasks", async () => {
    // 1) Row 1ms outside 7d window -> excluded.
    now = "2026-12-01T11:59:59.999Z";
    const tOld = dataOf(await sc("POST", "/api/v1/tasks", { project_id: "obs", title: "Old run" })).task;
    const sOld = dataOf(await sc("POST", `/api/v1/tasks/${tOld.identifier}/sessions`, {
      seg: "worker", owner: "Jobs", owner_kind: "claude", session_id: "s-old",
    })).session;
    dataOf(await sc("POST", `/api/v1/tasks/${tOld.identifier}/sessions/${sOld.id}/close`, {
      meta: { role: "Jobs", duration_ms: "50000", cost_usd: "9.99", outcome: "completed" },
    }));

    // 2) Four settled turns for Jobs@claude inside 7d (including exact boundary 7d ago).
    const samples = [
      { ts: "2026-12-01T12:00:00.000Z", dur: "1000", cost: "0.15", outcome: "completed" },
      { ts: "2026-12-03T12:00:00.000Z", dur: "2000", cost: "0.25", outcome: "completed" },
      { ts: "2026-12-05T12:00:00.000Z", dur: "3000", cost: "0.35", outcome: "failed" },
      { ts: "2026-12-07T12:00:00.000Z", dur: "4000", cost: "0.45", outcome: "interrupted" },
    ];
    for (let i = 0; i < samples.length; i += 1) {
      now = samples[i].ts;
      const card = dataOf(await sc("POST", "/api/v1/tasks", { project_id: "obs", title: `Jobs ${i}` })).task;
      const sess = dataOf(await sc("POST", `/api/v1/tasks/${card.identifier}/sessions`, {
        seg: "worker", owner: "Jobs", owner_kind: "claude", session_id: `s-jobs-${i}`,
      })).session;
      dataOf(await sc("POST", `/api/v1/tasks/${card.identifier}/sessions/${sess.id}/close`, {
        status: samples[i].outcome === "failed" ? "failed" : "closed",
        meta: {
          role: "Jobs",
          duration_ms: samples[i].dur,
          cost_usd: samples[i].cost,
          outcome: samples[i].outcome,
        },
      }));
    }

    // 3) Running card for Jobs@claude.
    now = "2026-12-08T11:00:00.000Z";
    const tRun = dataOf(await sc("POST", "/api/v1/tasks", { project_id: "obs", title: "Jobs active" })).task;
    dataOf(await sc("POST", `/api/v1/tasks/${tRun.identifier}/sessions`, {
      seg: "worker", owner: "Jobs", owner_kind: "claude", session_id: "s-jobs-run",
    }));

    // 4) Non-claude role (codex) with no cost_usd -> cost_usd must be null, never 0.
    now = "2026-12-06T08:00:00.000Z";
    const tCodex = dataOf(await sc("POST", "/api/v1/tasks", { project_id: "obs", title: "Turing codex" })).task;
    const sCodex = dataOf(await sc("POST", `/api/v1/tasks/${tCodex.identifier}/sessions`, {
      seg: "worker", owner: "Turing", owner_kind: "codex", session_id: "s-codex",
    })).session;
    dataOf(await sc("POST", `/api/v1/tasks/${tCodex.identifier}/sessions/${sCodex.id}/close`, {
      meta: { role: "Turing", duration_ms: "2500", outcome: "completed" },
    }));

    // Query with explicit ?window=7d and omitted window — both return the exact same shape.
    now = "2026-12-08T12:00:00.000Z";
    const explicit = await sc("GET", "/api/v1/tasks/sessions/summary?window=7d");
    assert.equal(explicit.status, 200);
    const data = dataOf(explicit);
    assert.equal(data.window, "7d");
    assert.equal(data.since, "2026-12-01T12:00:00.000Z");
    assert.equal(data.until, "2026-12-08T12:00:00.000Z");
    assert.equal(data.entries.length, 2);

    const [jobs, turing] = data.entries;
    assert.deepEqual(jobs, {
      role: "Jobs",
      owner_kind: "claude",
      turns: 4,
      outcomes: { completed: 2, failed: 1, interrupted: 1 },
      // N=4 sorted [1000, 2000, 3000, 4000] -> ceil(0.5*4)=2 (2000), ceil(0.9*4)=4 (4000)
      duration_ms: { p50: 2000, p90: 4000 },
      cost_usd: 1.2,
      last_active_at: "2026-12-08T11:00:00.000Z",
      running_tasks: [
        {
          task_id: tRun.id,
          identifier: tRun.identifier,
          title: "Jobs active",
          session_id: "s-jobs-run",
          seg: "worker",
          ts: "2026-12-08T11:00:00.000Z",
        },
      ],
    });
    assert.deepEqual(turing, {
      role: "Turing",
      owner_kind: "codex",
      turns: 1,
      outcomes: { completed: 1, failed: 0, interrupted: 0 },
      duration_ms: { p50: 2500, p90: 2500 },
      cost_usd: null,
      last_active_at: "2026-12-06T08:00:00.000Z",
      running_tasks: [],
    });

    const defaulted = dataOf(await sc("GET", "/api/v1/tasks/sessions/summary"));
    assert.deepEqual(defaulted, data);

    // Ensure the per-card route /api/v1/tasks/:ref/sessions still resolves normally.
    const perCard = dataOf(await sc("GET", `/api/v1/tasks/${tRun.identifier}/sessions`));
    assert.equal(perCard.sessions.length, 1);
    assert.equal(perCard.sessions[0].session_id, "s-jobs-run");
  });

  it("refuses non-7d window values with 400 VALIDATION_FAILED", async () => {
    const refused = await sc("GET", "/api/v1/tasks/sessions/summary?window=30d");
    assert.equal(refused.status, 400);
    assert.equal(refused.body.ok, false);
    assert.equal(refused.body.error.code, "VALIDATION_FAILED");
    assert.equal(refused.body.error.details.field, "window");
  });
});

describe("server/routes — hold & settle preserve existing task meta (TP-0839)", () => {
  const SYSTEM = { "x-taskctl-actor": JSON.stringify({ kind: "system", id: "Board" }) };
  const AGENT_HDR = { "x-taskctl-actor": JSON.stringify({ kind: "agent", id: "dev" }) };
  const REV_HDR = { "x-taskctl-actor": JSON.stringify({ kind: "agent", id: "reviewer" }) };

  it("POST /hold preserves Delta review meta and acceptance alongside loop_hold_* markers", async () => {
    dataOf(await call("POST", "/api/v1/projects", { id: "hmet", name: "Hold Meta" }));
    const orig = dataOf(
      await call("POST", "/api/v1/tasks", {
        project_id: "hmet",
        title: "Original card",
        acceptance_mode: "human",
        meta: {
          acceptance: ["a"],
          target: "src/core",
          flow: "B",
        },
        allow_dup: true,
      }),
    ).task;
    await deliverCard(orig.identifier);

    const deltaMeta = {
      review_scope: "merge_resolution",
      landing_resolution_ref: "HMET-0099",
      landing_resolution_round: "1",
      review_lane: "lane/HMET-0099",
      review_base_sha: "aaaa111",
      review_target_sha: "bbbb222",
      flow: "B",
      target: "src/core",
    };
    const rev = dataOf(
      await call(
        "POST",
        "/api/v1/tasks",
        {
          project_id: "hmet",
          title: "Delta review",
          review_of: orig.identifier,
          review_round: 1,
          assignee: "reviewer",
          assignee_kind: "agent",
          meta: deltaMeta,
        },
        SYSTEM,
      ),
    ).task;
    dataOf(await call("POST", `/api/v1/tasks/${rev.identifier}/claim`, {}, REV_HDR));

    const held = dataOf(
      await call(
        "POST",
        `/api/v1/tasks/${rev.identifier}/hold`,
        {
          code: "agent_no_delivery",
          blocked_reason: "resource",
          body: "No delivery on delta review.",
          hold_at: "2026-12-18T10:00:00.000Z",
        },
        SYSTEM,
      ),
    ).task;

    assert.equal(held.status, "blocked");
    assert.equal(held.meta.loop_hold_code, "agent_no_delivery");
    assert.equal(held.meta.loop_hold_at, "2026-12-18T10:00:00.000Z");
    assert.equal(held.meta.review_of, orig.identifier);
    assert.equal(held.meta.review_round, 1);
    for (const [k, v] of Object.entries(deltaMeta)) {
      assert.equal(held.meta[k], v, `POST /hold must preserve meta.${k}`);
    }

    // POST /settle on the original card preserves its pre-existing meta (acceptance, target, flow).
    const settled = dataOf(
      await call(
        "POST",
        `/api/v1/tasks/${orig.identifier}/settle`,
        {
          outcome: "record_verdict",
          meta: { review_verdict: "approve", review_verdict_round: "1" },
          body: "Verdict recorded over HTTP.",
        },
        SYSTEM,
      ),
    ).task;

    assert.equal(settled.status, "in_review");
    assert.deepEqual(settled.meta.acceptance, ["a"]);
    assert.equal(settled.meta.target, "src/core");
    assert.equal(settled.meta.flow, "B");
    assert.equal(settled.meta.review_verdict, "approve");
    assert.equal(settled.meta.review_verdict_round, "1");

    // Regular card with frozen meta.acceptance survives POST /hold as well.
    const regular = dataOf(
      await call(
        "POST",
        "/api/v1/tasks",
        {
          project_id: "hmet",
          title: "Regular held card",
          assignee: "dev",
          assignee_kind: "agent",
          meta: { acceptance: ["item 1"], target: "src/server", custom: "yes" },
          allow_dup: true,
        },
        AGENT_HDR,
      ),
    ).task;
    dataOf(await call("POST", `/api/v1/tasks/${regular.identifier}/claim`, {}, AGENT_HDR));
    const heldRegular = dataOf(
      await call(
        "POST",
        `/api/v1/tasks/${regular.identifier}/hold`,
        { code: "HANDOFF_FAILED", hold_at: "2026-12-18T10:15:00.000Z" },
        SYSTEM,
      ),
    ).task;
    assert.deepEqual(heldRegular.meta.acceptance, ["item 1"]);
    assert.equal(heldRegular.meta.target, "src/server");
    assert.equal(heldRegular.meta.custom, "yes");
    assert.equal(heldRegular.meta.loop_hold_code, "HANDOFF_FAILED");
    assert.equal(heldRegular.meta.loop_hold_at, "2026-12-18T10:15:00.000Z");
  });
});

describe("server/routes — project status lifecycle (TP-0852)", () => {
  it("supports PATCH status, GET ?status filter, and refuses claims with 409 PROJECT_NOT_ACTIVE", async () => {
    const p1 = dataOf(await call("POST", "/api/v1/projects", { id: "st1", name: "Status One" })).project;
    const p2 = dataOf(await call("POST", "/api/v1/projects", { id: "st2", name: "Status Two" })).project;
    assert.equal(p1.status, "active");
    assert.equal(p1.archived_at, null);

    // Pause st1, archive st2
    const paused = dataOf(await call("PATCH", "/api/v1/projects/st1", { status: "paused" })).project;
    assert.equal(paused.status, "paused");
    assert.equal(paused.archived_at, null);

    const archived = dataOf(await call("PATCH", "/api/v1/projects/st2", { status: "archived" })).project;
    assert.equal(archived.status, "archived");
    assert.ok(typeof archived.archived_at === "string");

    // Invalid status returns 400 VALIDATION_FAILED
    const bad = await call("PATCH", "/api/v1/projects/st1", { status: "stopped" });
    assert.equal(bad.status, 400);
    assert.equal(bad.body.error.code, "VALIDATION_FAILED");

    // GET ?status= filtering
    const onlyPaused = dataOf(await call("GET", "/api/v1/projects?status=paused")).projects;
    assert.deepEqual(onlyPaused.map((p) => p.id), ["st1"]);

    const pausedAndArchived = dataOf(await call("GET", "/api/v1/projects?status=paused,archived")).projects;
    assert.deepEqual(pausedAndArchived.map((p) => p.id), ["st1", "st2"]);

    const badFilter = await call("GET", "/api/v1/projects?status=bogus");
    assert.equal(badFilter.status, 400);
    assert.equal(badFilter.body.error.code, "VALIDATION_FAILED");

    // Default list excludes archived (st2) but includes paused (st1); include_archived=1 includes both.
    const defaultIds = dataOf(await call("GET", "/api/v1/projects")).projects.map((p) => p.id);
    assert.ok(defaultIds.includes("st1"));
    assert.ok(!defaultIds.includes("st2"));
    const allIds = dataOf(await call("GET", "/api/v1/projects?include_archived=1")).projects.map((p) => p.id);
    assert.ok(allIds.includes("st1") && allIds.includes("st2"));

    // Creating a task in a paused project succeeds, but claiming or moving todo->in_progress returns 409 PROJECT_NOT_ACTIVE.
    const created = dataOf(
      await call("POST", "/api/v1/tasks", {
        project_id: "st1",
        title: "Paused task",
        assignee: "dev",
        assignee_kind: "agent",
        allow_dup: true,
      }),
    ).task;

    const AGENT_HDR = { "x-taskctl-actor": JSON.stringify({ kind: "agent", id: "dev" }) };
    const claimRes = await call("POST", `/api/v1/tasks/${created.identifier}/claim`, {}, AGENT_HDR);
    assert.equal(claimRes.status, 409);
    assert.equal(claimRes.body.error.code, "PROJECT_NOT_ACTIVE");

    const moveRes = await call("POST", `/api/v1/tasks/${created.identifier}/move`, { to: "in_progress" }, AGENT_HDR);
    assert.equal(moveRes.status, 409);
    assert.equal(moveRes.body.error.code, "PROJECT_NOT_ACTIVE");

    // Non-claim moves still work on paused project.
    const toBacklog = dataOf(
      await call("POST", `/api/v1/tasks/${created.identifier}/move`, { to: "backlog" }, AGENT_HDR),
    ).task;
    assert.equal(toBacklog.status, "backlog");
    dataOf(await call("POST", `/api/v1/tasks/${created.identifier}/move`, { to: "todo" }, AGENT_HDR));

    // Resume st1 -> claim succeeds immediately.
    const resumed = dataOf(await call("PATCH", "/api/v1/projects/st1", { status: "active" })).project;
    assert.equal(resumed.status, "active");
    const claimed = dataOf(
      await call("POST", `/api/v1/tasks/${created.identifier}/claim`, {}, AGENT_HDR),
    ).task;
    assert.equal(claimed.status, "in_progress");
  });
});
