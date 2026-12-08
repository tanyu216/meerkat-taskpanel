/**
 * The dispatch receipt's pure half — the delivered / not verified / not
 * delivered tri-state, derived at the wire boundary from the session row's
 * stored facts (the observed skill evidence and the lane's role skill).
 *
 * TP-0589 · BM-15: "what skills did this run bring" gets one answer — a list
 * with a state per row and the delivered content hash pinned at delivery time.
 *
 * Run with: node --test
 */

import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
  SKILL_DELIVERY_STATES,
  buildDeliveryReceipt,
} from "../../src/foundation/skill-delivery.mjs";

const HASH_A = "a".repeat(64);
const HASH_B = "b".repeat(64);

/** Observed evidence entries as the session row stores them. */
const observed = (name, overrides = {}) => ({
  name,
  sources: ["skill-tool"],
  invocations: 1,
  reads: 0,
  partial_reads: 0,
  last_at: null,
  via: ["main"],
  catalog: true,
  hash: null,
  ...overrides,
});

describe("skill-delivery — the tri-state vocabulary", () => {
  it("is the closed set the acceptance names", () => {
    assert.deepEqual([...SKILL_DELIVERY_STATES], ["delivered", "not_verified", "not_delivered"]);
  });
});

describe("skill-delivery — the receipt", () => {
  it("a observed skill with a hash reads delivered, carrying the hash", () => {
    const receipt = buildDeliveryReceipt({
      skills: [observed("meerkat-cli", { hash: HASH_A })],
      roleSkill: "meerkat-cli",
    });
    assert.deepEqual(receipt, [
      { name: "meerkat-cli", hash: HASH_A, delivery: "delivered" },
    ]);
  });

  it("an observed skill whose content could not be fingerprinted reads not_verified", () => {
    const receipt = buildDeliveryReceipt({
      skills: [observed("raw-path", { catalog: false, hash: null })],
      roleSkill: null,
    });
    assert.deepEqual(receipt, [
      { name: "raw-path", hash: null, delivery: "not_verified" },
    ]);
  });

  it("a role skill that was never observed reads not_delivered", () => {
    const receipt = buildDeliveryReceipt({
      skills: [observed("other-skill", { hash: HASH_B })],
      roleSkill: "linus",
    });
    assert.deepEqual(receipt, [
      { name: "linus", hash: null, delivery: "not_delivered" },
      { name: "other-skill", hash: HASH_B, delivery: "delivered" },
    ]);
  });

  it("the receipt is sorted by name, delivered rows before derived ones", () => {
    const receipt = buildDeliveryReceipt({
      skills: [observed("zeta", { hash: HASH_A }), observed("alpha", { hash: null })],
      roleSkill: "mid",
    });
    assert.deepEqual(receipt.map((row) => [row.name, row.delivery]), [
      ["alpha", "not_verified"],
      ["mid", "not_delivered"],
      ["zeta", "delivered"],
    ]);
  });

  it("a host-injected role skill is delivered — the injection is the delivery", () => {
    const receipt = buildDeliveryReceipt({
      skills: [observed("linus", { sources: ["host-inject"], invocations: 0, hash: HASH_A })],
      roleSkill: "linus",
    });
    assert.deepEqual(receipt, [
      { name: "linus", hash: HASH_A, delivery: "delivered" },
    ]);
  });

  it("no role skill and no observations is an empty receipt, not an error", () => {
    assert.deepEqual(buildDeliveryReceipt({ skills: [], roleSkill: null }), []);
    assert.deepEqual(buildDeliveryReceipt({ skills: null, roleSkill: null }), []);
    assert.deepEqual(buildDeliveryReceipt({ skills: undefined, roleSkill: "linus" }), [
      { name: "linus", hash: null, delivery: "not_delivered" },
    ]);
  });
});
