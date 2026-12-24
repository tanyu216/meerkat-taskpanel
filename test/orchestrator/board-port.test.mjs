/**
 * Seam 1 tests for the orchestrator's leaf Board port (`src/orchestrator/board-port.mjs`).
 *
 * Exercises `createBoardPort({ opts, run, log })` against an in-memory fake `run`
 * adapter so every Board settlement reader and intake settler is verified without
 * spawning `taskctl` or touching the pass/runner/session modules.
 */

import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { createBoardPort } from "../../src/orchestrator/board-port.mjs";

const OPTS = { agents: ["linus"], boardLimit: 200 };

describe("orchestrator/board-port — leaf Board settlement seam", () => {
  it("reads card status for redispatch and degrades softly when the board read fails", () => {
    const okPort = createBoardPort({
      opts: OPTS,
      run: () => ({ ok: true, data: { task: { status: "in_review" } } }),
    });
    assert.deepEqual(okPort.readCardForRedispatch("TP-1"), {
      ok: true,
      status: "in_review",
      meta: {},
      heartbeat_at: null,
      claimed_at: null,
      error: null,
    });

    const failPort = createBoardPort({
      opts: OPTS,
      run: () => ({ ok: false, error: "board unreachable" }),
    });
    assert.deepEqual(failPort.readCardForRedispatch("TP-1"), {
      ok: false,
      status: null,
      error: "board unreachable",
    });
  });

  it("evaluates route, triage, replan, checkpoint, and intake settlement outcomes", () => {
    const responses = new Map([
      ["issue get TP-10 --json", { ok: true, data: { task: { status: "todo", assignee: { id: "linus" } } } }],
      [
        "issue get TP-11 --json",
        { ok: true, data: { task: { status: "done", delivery_round: 2, meta: { handoff_consumed_round: "2:TP-12" } } } },
      ],
      [
        "issue get TP-12 --json",
        { ok: true, data: { task: { status: "in_progress", delivery_round: 3, meta: { round_plan: '{"round":3}' } } } },
      ],
      [
        "issue list --parent TP-12 --json --limit 100",
        { ok: true, data: { tasks: [{ identifier: "TP-13", meta: { plan_round: "3" } }] } },
      ],
      [
        "issue get TP-14 --json",
        {
          ok: true,
          data: { task: { status: "in_progress", delivery_round: 4, meta: { checkpoint: '{"round":4,"decision":"continue"}' } } },
        },
      ],
      ["intake get req-1 --json", { ok: true, data: { request: { status: "consumed" } } }],
    ]);

    const port = createBoardPort({
      opts: OPTS,
      run: (_opts, _agent, args) => responses.get(args.join(" ")) ?? { ok: false, error: "unexpected" },
    });

    assert.equal(port.readRouteOutcome("TP-10").settled, true);
    const triage = port.readTriageOutcome("TP-11", 2);
    assert.equal(triage.settled, true);
    assert.equal(triage.consumed, true);

    const replan = port.readReplanOutcome({ card: "TP-12", round: 3 });
    assert.equal(replan.settled, true);
    assert.equal(replan.children, 1);

    const checkpoint = port.readCheckpointOutcome({ card: "TP-14", round: 4 });
    assert.equal(checkpoint.settled, true);
    assert.equal(checkpoint.decision, "continue");

    const intake = port.readIntakeOutcome("req-1");
    assert.equal(intake.settled, true);
    assert.equal(intake.status, "consumed");
  });

  it("recovers created cards or records refusal when an intake exhausts its turns", () => {
    const calls = [];
    const port = createBoardPort({
      opts: OPTS,
      run: (_opts, agent, args, extra) => {
        calls.push({ agent, args, extra });
        if (args[0] === "issue" && args[1] === "list") {
          return { ok: true, data: { tasks: [{ identifier: "TP-20" }] } };
        }
        return { ok: true, data: {} };
      },
    });

    const recovered = port.settleIntakeExhausted({ request_id: "req-9" });
    assert.equal(recovered.ok, true);
    assert.equal(recovered.outcome, "consumed");
    assert.deepEqual(recovered.refs, ["TP-20"]);
    assert.equal(calls[1].agent, "Board");
    assert.equal(calls[1].extra?.actorKind, "system");
  });

  it("reads card liveness (status, heartbeat_at, claimed_at, status_changed_at, delivery_round) and fails closed on error", () => {
    const okPort = createBoardPort({
      opts: OPTS,
      run: () => ({
        ok: true,
        data: {
          task: {
            status: "in_progress",
            heartbeat_at: "2026-12-17T03:00:00.000Z",
            claimed_at: "2026-12-17T02:50:00.000Z",
            status_changed_at: "2026-12-17T02:50:00.000Z",
            delivery_round: 2,
            blocked_reason: null,
            title: "Orphan check card",
          },
        },
      }),
    });
    assert.deepEqual(okPort.readCardLiveness("TP-829"), {
      ok: true,
      status: "in_progress",
      heartbeat_at: "2026-12-17T03:00:00.000Z",
      claimed_at: "2026-12-17T02:50:00.000Z",
      status_changed_at: "2026-12-17T02:50:00.000Z",
      delivery_round: 2,
      blocked_reason: null,
      meta: {},
      title: "Orphan check card",
      error: null,
    });

    const failPort = createBoardPort({
      opts: OPTS,
      run: () => ({ ok: false, error: "board unreachable" }),
    });
    const failed = failPort.readCardLiveness("TP-829");
    assert.equal(failed.ok, false);
    assert.equal(failed.status, null);
    assert.equal(failed.heartbeat_at, null);
    assert.equal(failed.error, "board unreachable");
  });
});
