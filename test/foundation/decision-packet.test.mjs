/**
 * The director's decision packet: one bounded, pure snapshot of the round.
 *
 * The packet is what a replan/checkpoint turn used to have to reconstruct from
 * three reads (card, increment, last review). It is a **snapshot**, never a
 * source of truth: the card and the row's own read commands stay the truth and
 * the fallback. These cases pin its sections, its bounds and its tolerance of
 * malformed input.
 *
 * Run with: node --test
 */

import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
  DECISION_PACKET_MAX_CHARS,
  DECISION_PACKET_MUST_FIX_CHARS,
  DECISION_PACKET_MUST_FIX_MAX,
  DECISION_PACKET_REFS_MAX,
  buildDecisionPacket,
  renderDecisionPacket,
} from "../../src/foundation/decision-packet.mjs";

const digest = (overrides = {}) => ({
  round: 1,
  met: 1,
  partial: 1,
  not_met: 2,
  metric: 0.75,
  plan_hash: "0123456789abcdef",
  must_fix: ["tighten two", "name the evidence"],
  ...overrides,
});

const card = (overrides = {}) => ({
  identifier: "E-1",
  delivery_round: 2,
  evolution: { goal: "reach the goal", slice_rounds: 4, max_rounds: 12 },
  meta: {
    checkpoint_round: "1",
    round_plan: JSON.stringify({ round: 1, refs: ["PROJ-0001", "PROJ-0002"] }),
    round_digest: JSON.stringify(digest()),
  },
  ...overrides,
});

const child = (ref, status) => ({ identifier: ref, status });

describe("buildDecisionPacket", () => {
  it("carries every section the director's turn needs", () => {
    const packet = buildDecisionPacket({
      card: card(),
      action: { rework_round: 2, round: 1, decision: "replan" },
      increment: [child("PROJ-0001", "done"), child("PROJ-0002", "todo")],
      reviewReport: { round: 1, conclusion: "VERDICT: REJECT\nfindings follow" },
    });

    assert.equal(packet.round, 2);
    assert.equal(packet.max_rounds, 12);
    assert.equal(packet.slice_rounds, 4);
    assert.equal(packet.checkpoint_round, 1);
    assert.deepEqual(packet.digest, digest());
    assert.deepEqual(packet.increment, [
      { ref: "PROJ-0001", status: "done" },
      { ref: "PROJ-0002", status: "todo" },
    ]);
    assert.deepEqual(packet.plan_refs, ["PROJ-0001", "PROJ-0002"]);
    assert.deepEqual(packet.last_review, { round: 1, verdict: "REJECT" });

    const text = renderDecisionPacket(packet);
    assert.match(text, /round 2\/12/);
    assert.match(text, /slice 4/);
    assert.match(text, /checkpoint round 1/);
    assert.match(text, /digest: r1 1 met \/ 1 partial \/ 2 not met/);
    assert.match(text, /plan 0123456789abcdef/);
    assert.match(text, /must-fix: tighten two \| name the evidence/);
    assert.match(text, /increment: PROJ-0001 done, PROJ-0002 todo/);
    assert.match(text, /previous plan: PROJ-0001, PROJ-0002/);
    assert.match(text, /last review: r1 REJECT/);
  });

  it("prefers the action's fresh digest over the card's stored one", () => {
    const packet = buildDecisionPacket({
      card: card(),
      action: { rework_round: 2, digest: digest({ round: 1, met: 3, not_met: 0 }) },
    });
    assert.equal(packet.digest.met, 3);
  });

  it("reads the checkpoint path's digest from the card meta", () => {
    const packet = buildDecisionPacket({
      card: card(),
      action: { round: 5, decision: "checkpoint" },
    });
    assert.equal(packet.round, 5);
    assert.equal(packet.digest.round, 1);
  });

  it("says nothing it does not know on the first round", () => {
    const packet = buildDecisionPacket({
      card: card({ delivery_round: 1, meta: {} }),
      action: { round: 1 },
      increment: [],
      reviewReport: null,
    });
    assert.equal(packet.round, 1);
    assert.equal(packet.digest, null);
    assert.deepEqual(packet.increment, []);
    assert.deepEqual(packet.plan_refs, []);
    assert.equal(packet.last_review, null);
    assert.equal(packet.checkpoint_round, null);
    const text = renderDecisionPacket(packet);
    assert.match(text, /round 1\/12/);
    assert.doesNotMatch(text, /must-fix/);
    assert.doesNotMatch(text, /increment:/);
    assert.doesNotMatch(text, /last review/);
  });

  it("binds must-fix to five items of 160 characters", () => {
    const long = "x".repeat(DECISION_PACKET_MUST_FIX_CHARS + 50);
    const packet = buildDecisionPacket({
      card: card(),
      action: { rework_round: 2, digest: digest({ must_fix: Array(7).fill(long) }) },
    });
    assert.equal(packet.digest.must_fix.length, DECISION_PACKET_MUST_FIX_MAX);
    for (const item of packet.digest.must_fix) {
      assert.ok(item.length <= DECISION_PACKET_MUST_FIX_CHARS, `bounded item: ${item.length}`);
    }
  });

  it("binds the increment and the previous plan to twelve refs", () => {
    const many = Array.from({ length: 20 }, (_, index) => `PROJ-${String(index).padStart(4, "0")}`);
    const packet = buildDecisionPacket({
      card: card({
        meta: {
          ...card().meta,
          round_plan: JSON.stringify({ round: 1, refs: many }),
        },
      }),
      action: { rework_round: 2 },
      increment: many.map((ref) => child(ref, "done")),
    });
    assert.equal(packet.increment.length, DECISION_PACKET_REFS_MAX);
    assert.equal(packet.plan_refs.length, DECISION_PACKET_REFS_MAX);
  });

  it("renders under the character cap with an in-cap truncation marker", () => {
    const longRef = `PROJ-${"9".repeat(80)}`;
    const packet = buildDecisionPacket({
      card: card({
        meta: {
          checkpoint_round: "1",
          round_plan: JSON.stringify({ round: 1, refs: Array(12).fill(longRef) }),
          round_digest: JSON.stringify(
            digest({ must_fix: Array(5).fill("y".repeat(DECISION_PACKET_MUST_FIX_CHARS)) }),
          ),
        },
      }),
      action: { rework_round: 2 },
      increment: Array.from({ length: 12 }, (_, index) => child(`${longRef}${index}`, "in_review")),
      reviewReport: { round: 1, conclusion: "VERDICT: REJECT" },
    });
    const text = renderDecisionPacket(packet);
    assert.ok(text.length <= DECISION_PACKET_MAX_CHARS, `rendered ${text.length}`);
    assert.match(text, /\[truncated\]/);
    assert.ok(
      text.endsWith("[truncated]"),
      "the marker is the last thing the reader sees, inside the cap",
    );
  });
});

describe("decision packet tolerance", () => {
  it("never throws on missing or malformed input", () => {
    for (const input of [
      undefined,
      {},
      { card: null, action: null, increment: "nope", reviewReport: "nope" },
      { card: { meta: { round_digest: "{not json", round_plan: 42 } }, action: [] },
      { card: card({ meta: { round_digest: JSON.stringify({ must_fix: "x" }) } }) },
    ]) {
      const packet = buildDecisionPacket(input);
      assert.equal(typeof packet, "object");
      assert.ok(renderDecisionPacket(packet).length <= DECISION_PACKET_MAX_CHARS);
    }
    assert.equal(renderDecisionPacket(null), "");
    assert.equal(renderDecisionPacket("packet"), "");
    assert.equal(renderDecisionPacket(42), "");
  });

  it("is deterministic for the same input", () => {
    const input = () => ({
      card: card(),
      action: { rework_round: 2, decision: "replan" },
      increment: [child("PROJ-0001", "done")],
      reviewReport: { round: 1, conclusion: "VERDICT: APPROVE" },
    });
    assert.deepEqual(buildDecisionPacket(input()), buildDecisionPacket(input()));
  });

  it("reads a verdict only from a readable first line", () => {
    const packet = buildDecisionPacket({
      card: card(),
      action: { rework_round: 2 },
      reviewReport: { round: 1, conclusion: "no verdict here" },
    });
    assert.deepEqual(packet.last_review, { round: 1, verdict: null });
    assert.match(renderDecisionPacket(packet), /last review: r1 unknown/);
  });
});
