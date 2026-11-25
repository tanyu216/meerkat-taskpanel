/**
 * The evolution card's observable facts: one pure derivation for doctor,
 * console and the SLA patrol (TP-0233).
 *
 * Run with: node --test
 */

import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
  EVOLUTION_HISTORY_LIMIT,
  EVOLUTION_HOLD_CODES,
  evolutionFactsOf,
} from "../../src/foundation/evolution-facts.mjs";

const card = (overrides = {}) => ({
  identifier: "E-1",
  kind: "evolution",
  status: "todo",
  delivery_round: 5,
  evolution: {
    goal: "reach the goal",
    criteria: ["one", "two"],
    evaluation: { one: "review", two: "review" },
    slice_rounds: 4,
    max_rounds: 12,
    frozen_by: "Terry",
    frozen_at: "2026-11-17T00:00:00.000Z",
  },
  meta: {},
  ...overrides,
});

const child = (overrides = {}) => ({
  id: "c-1",
  identifier: "T-1",
  status: "done",
  parent_id: "e-1",
  ...overrides,
});

describe("evolutionFactsOf", () => {
  it("reads the round, the cadence and the absolute safety position", () => {
    const facts = evolutionFactsOf(card());
    assert.equal(facts.ref, "E-1");
    assert.equal(facts.round, 5);
    assert.equal(facts.slice_rounds, 4);
    assert.equal(facts.max_rounds, 12);
    assert.equal(facts.remaining, 7);
    assert.equal(facts.held, false);
    assert.equal(facts.draft, false);
    assert.equal(facts.stopped, false);
    assert.equal(facts.no_done, false);
    assert.equal(facts.checkpoint, null);
    assert.equal(facts.history, null, "no history read means unknown, not zero");
  });

  it("reads the cadence a list card carries instead of the brief", () => {
    // TP-0475 — `issue list` answers `evolution_cadence`, not the whole brief.
    const facts = evolutionFactsOf(
      card({ evolution: undefined, evolution_cadence: { slice_rounds: 6, max_rounds: 20 } }),
    );
    assert.equal(facts.slice_rounds, 6);
    assert.equal(facts.max_rounds, 20);
    assert.equal(facts.remaining, 15);
  });

  it("falls back to the code defaults for a legacy brief", () => {
    const facts = evolutionFactsOf(card({ evolution: {}, meta: {} }));
    assert.equal(facts.slice_rounds, 12);
    assert.equal(facts.max_rounds, 12);
    assert.equal(facts.remaining, 7);
  });

  it("says why the card stopped: hold, checkpoint decision, escalation", () => {
    const held = evolutionFactsOf(
      card({
        status: "blocked",
        meta: {
          loop_hold_code: "evolution_cap",
          loop_hold_round: "13",
          loop_hold_at: "2026-11-18T00:00:00.000Z",
          loop_hold_e_code: "E2",
        },
      }),
    );
    assert.equal(held.held, true);
    assert.equal(held.escalated, false);
    assert.deepEqual(held.hold, {
      code: "evolution_cap",
      round: 13,
      at: "2026-11-18T00:00:00.000Z",
      e_code: "E2",
    });

    const escalated = evolutionFactsOf(
      card({
        status: "blocked",
        meta: {
          loop_hold_code: "escalation",
          loop_hold_round: "5",
          loop_hold_at: "2026-11-18T00:00:00.000Z",
        },
      }),
    );
    assert.equal(escalated.held, true);
    assert.equal(escalated.escalated, true);

    // A generic breaker code is not an evolution stop.
    const rework = evolutionFactsOf(
      card({ status: "blocked", meta: { loop_hold_code: "rework_cap", loop_hold_round: "5" } }),
    );
    assert.equal(rework.held, false);

    const stopped = evolutionFactsOf(
      card({ meta: { checkpoint: JSON.stringify({ round: 5, decision: "stop" }) } }),
    );
    assert.equal(stopped.stopped, true);
    assert.equal(stopped.checkpoint.decision, "stop");

    // A decision from an earlier round binds nothing now.
    const stale = evolutionFactsOf(
      card({ meta: { checkpoint: JSON.stringify({ round: 4, decision: "stop" }) } }),
    );
    assert.equal(stale.stopped, false);
  });

  it("reads a hold marker a person's later move released as audit, not as held", () => {
    const marker = {
      loop_hold_code: "evolution_cap",
      loop_hold_round: "13",
      loop_hold_at: "2026-10-01T00:00:00.000Z",
    };

    // A move newer than the hold is the person's release: the code stays as
    // audit, but it no longer holds the card — the same clock `assessClose` and
    // `planEvolutionPhase` read.
    const released = evolutionFactsOf(
      card({
        status: "todo",
        delivery_round: 13,
        status_changed_at: "2026-10-02T00:00:00.000Z",
        meta: marker,
      }),
    );
    assert.equal(released.held, false);
    assert.equal(released.released, true);
    assert.deepEqual(released.hold, {
      code: "evolution_cap",
      round: 13,
      at: "2026-10-01T00:00:00.000Z",
      e_code: null,
    });

    // The loop never releases a blocked card itself, whatever the clocks say.
    const blocked = evolutionFactsOf(
      card({
        status: "blocked",
        delivery_round: 13,
        status_changed_at: "2026-10-02T00:00:00.000Z",
        meta: marker,
      }),
    );
    assert.equal(blocked.held, true);
    assert.equal(blocked.released, false);

    // A marker with no readable stamp is the hold's crash window, not a release.
    const unstamped = evolutionFactsOf(
      card({
        status: "todo",
        delivery_round: 13,
        status_changed_at: "2026-10-02T00:00:00.000Z",
        meta: { loop_hold_code: "evolution_cap", loop_hold_round: "13" },
      }),
    );
    assert.equal(unstamped.held, true);
    assert.equal(unstamped.released, false);

    // A move older than the hold cannot be the release that lifted it.
    const older = evolutionFactsOf(
      card({
        status: "todo",
        delivery_round: 13,
        status_changed_at: "2026-09-30T00:00:00.000Z",
        meta: marker,
      }),
    );
    assert.equal(older.held, true);
    assert.equal(older.released, false);

    // A released escalation is audit too: nothing is holding the card now.
    const escalation = evolutionFactsOf(
      card({
        status: "todo",
        delivery_round: 13,
        status_changed_at: "2026-10-02T00:00:00.000Z",
        meta: { ...marker, loop_hold_code: "escalation" },
      }),
    );
    assert.equal(escalation.held, false);
    assert.equal(escalation.released, true);
    assert.equal(escalation.escalated, false);
  });

  it("carries the digest and the newest evaluation's unmet criteria", () => {
    const facts = evolutionFactsOf(
      card({
        meta: {
          round_digest: JSON.stringify({
            round: 4,
            met: 1,
            partial: 1,
            not_met: 0,
            metric: 0.75,
            plan_hash: "abc",
            must_fix: ["tighten two"],
          }),
        },
      }),
      {
        reviewReport: {
          round: 4,
          conclusion: "close, but not yet",
          acceptance: [
            { text: "one", status: "met" },
            { text: "two", status: "partial", note: "half" },
            { text: "three", status: "not_met" },
          ],
        },
      },
    );
    assert.deepEqual(facts.digest, {
      round: 4,
      met: 1,
      partial: 1,
      not_met: 0,
      metric: 0.75,
      plan_hash: "abc",
      must_fix: ["tighten two"],
    });
    assert.deepEqual(facts.unmet, ["two", "three"]);
    assert.deepEqual(facts.last_review, {
      round: 4,
      conclusion: "close, but not yet",
      met: 1,
      partial: 1,
      not_met: 1,
    });
  });

  it("reads the previous round's plan refs, and nothing from a malformed marker", () => {
    const planned = evolutionFactsOf(
      card({ meta: { round_plan: JSON.stringify({ round: 4, refs: ["T-1", "T-2"] }) } }),
    );
    assert.deepEqual(planned.last_plan, { round: 4, refs: ["T-1", "T-2"] });

    // A domain-written marker is an object, not JSON text.
    const objectPlan = evolutionFactsOf(
      card({ meta: { round_plan: { round: 5, refs: ["T-3"] } } }),
    );
    assert.deepEqual(objectPlan.last_plan, { round: 5, refs: ["T-3"] });

    // No marker, no round, or a marker from a person's hand: unknown, not zero.
    assert.equal(evolutionFactsOf(card()).last_plan, null);
    assert.equal(
      evolutionFactsOf(card({ meta: { round_plan: JSON.stringify({ refs: ["T-1"] }) } })).last_plan,
      null,
    );
    assert.deepEqual(
      evolutionFactsOf(card({ meta: { round_plan: "{not json" } })).last_plan,
      null,
    );
    assert.deepEqual(
      evolutionFactsOf(card({ meta: { round_plan: JSON.stringify({ round: 3, refs: [1, null, " "] }) } }))
        .last_plan,
      { round: 3, refs: [] },
      "only readable refs are named",
    );
  });

  it("counts the current increment and the historical one separately", () => {
    const facts = evolutionFactsOf(card(), {
      children: [
        child({ id: "c-1", status: "done" }),
        child({ id: "c-2", identifier: "T-2", status: "in_progress" }),
      ],
      history: [
        child({ id: "c-1", status: "done" }),
        child({ id: "c-2", identifier: "T-2", status: "in_progress" }),
        child({ id: "old-1", identifier: "T-90", status: "done" }),
        child({ id: "old-2", identifier: "T-91", status: "canceled" }),
      ],
    });
    assert.deepEqual(facts.increment, {
      attached: 2,
      done: 1,
      canceled: 0,
      terminal: 1,
      open: 1,
    });
    assert.deepEqual(facts.history, { total: 2, done: 1, canceled: 1, open: 0 });
    assert.deepEqual(facts.orphans, []);
  });

  it("names a detached child that is still live as an orphan, and a no-done increment", () => {
    const facts = evolutionFactsOf(
      card(),
      {
        children: [child({ id: "c-1", status: "canceled" })],
        history: [
          child({ id: "c-1", status: "canceled" }),
          child({ id: "old-1", identifier: "T-90", status: "todo", meta: { plan_round: "3" } }),
        ],
      },
    );
    assert.equal(facts.no_done, true, "every attached child is finished, none achieved");
    assert.deepEqual(facts.orphans, [{ ref: "T-90", status: "todo", round: 3 }]);
  });

  it("exposes the hold-code inventory and the history read bound", () => {
    assert.deepEqual(EVOLUTION_HOLD_CODES, [
      "evolution_cap",
      "no_progress",
      "no_plan",
      "escalation",
    ]);
    assert.equal(EVOLUTION_HISTORY_LIMIT, 500);
  });
});
