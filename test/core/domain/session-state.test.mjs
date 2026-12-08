/**
 * Pure domain tests for `src/core/domain/session-state.mjs` (BM-08, migration 0016).
 */

import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
  SESSION_ALLOWED_TRANSITIONS,
  TERMINAL_SESSION_STATUSES,
  assertSessionTransition,
  canTransitionSession,
  isTerminalSessionStatus,
} from "../../../src/core/domain/session-state.mjs";

describe("domain/session-state — agent_sessions CAS state machine (0016)", () => {
  it("classifies terminal statuses and legal transitions", () => {
    assert.deepEqual([...TERMINAL_SESSION_STATUSES], ["closed", "failed"]);
    assert.equal(isTerminalSessionStatus("running"), false);
    assert.equal(isTerminalSessionStatus("closed"), true);
    assert.equal(isTerminalSessionStatus("failed"), true);

    assert.deepEqual([...SESSION_ALLOWED_TRANSITIONS.running], ["closed", "failed"]);
    assert.deepEqual([...SESSION_ALLOWED_TRANSITIONS.closed], ["running"]);
    assert.deepEqual([...SESSION_ALLOWED_TRANSITIONS.failed], ["running"]);

    assert.equal(canTransitionSession("running", "closed"), true);
    assert.equal(canTransitionSession("running", "failed"), true);
    assert.equal(canTransitionSession("closed", "running"), true);
    assert.equal(canTransitionSession("failed", "running"), true);
    assert.equal(canTransitionSession("running", "running"), true);
    assert.equal(canTransitionSession("closed", "closed"), true);
    assert.equal(canTransitionSession("failed", "failed"), true);

    assert.equal(canTransitionSession("closed", "failed"), false);
    assert.equal(canTransitionSession("failed", "closed"), false);
  });

  it("enforces monotonic dispatch_gen progression alongside legal transitions", () => {
    assert.doesNotThrow(() =>
      assertSessionTransition({ from: "running", to: "closed", prevGen: 1, nextGen: 1 }),
    );
    assert.doesNotThrow(() =>
      assertSessionTransition({ from: "closed", to: "running", prevGen: 1, nextGen: 2 }),
    );
    assert.doesNotThrow(() =>
      assertSessionTransition({ from: "running", to: "running", prevGen: 2, nextGen: 2 }),
    );

    assert.throws(
      () => assertSessionTransition({ from: "closed", to: "failed", prevGen: 1, nextGen: 1 }),
      (err) => err.code === "INVALID_TRANSITION",
    );
    assert.throws(
      () => assertSessionTransition({ from: "failed", to: "closed", prevGen: 1, nextGen: 1 }),
      (err) => err.code === "INVALID_TRANSITION",
    );
    assert.throws(
      () => assertSessionTransition({ from: "closed", to: "running", prevGen: 2, nextGen: 2 }),
      (err) => err.code === "SESSION_STALE_DISPATCH",
    );
    assert.throws(
      () => assertSessionTransition({ from: "running", to: "closed", prevGen: 1, nextGen: 2 }),
      (err) => err.code === "SESSION_STALE_DISPATCH",
    );
    assert.throws(
      () => assertSessionTransition({ from: "running", to: "running", prevGen: 2, nextGen: 1 }),
      (err) => err.code === "SESSION_STALE_DISPATCH",
    );
    assert.throws(
      () => assertSessionTransition({ from: "closed", to: "closed", prevGen: 1, nextGen: 2 }),
      (err) => err.code === "SESSION_STALE_DISPATCH",
    );
  });
});
