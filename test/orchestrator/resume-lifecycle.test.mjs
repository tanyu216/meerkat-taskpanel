/**
 * BM-09 resume/session lifecycle policy unit tests:
 *   - ResumeRejected tri-state (rejected / not_rejected / unknown)
 *   - Positive-evidence poison classification & retirement list
 *   - In-place fresh rerun gate (resumeRejected === rejected && toolsObserved === 0, once)
 *   - Retry session inheritance by toxicity
 *
 * Run with: node --test test/orchestrator/resume-lifecycle.test.mjs
 */

import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { UNKNOWN_VALUE } from "../../src/foundation/constants.mjs";
import { FAILURE_REASON } from "../../src/orchestrator/turn-errors.mjs";
import {
  POISONED_SESSION_HISTORY_LIMIT,
  POISONOUS_FAILURE_REASONS,
  RESUME_REJECTED,
  RESUME_REJECTED_STATES,
  canInPlaceFreshRerun,
  decideRetrySessionInheritance,
  evaluateSessionPoison,
  isPoisonedSession,
  isResumeRejectedState,
  mergePoisonedSessions,
  resolveResumeRejected,
  retirePoisonedSession,
} from "../../src/orchestrator/resume-lifecycle.mjs";

describe("RESUME_REJECTED tri-state contract", () => {
  it("exposes exactly the three frozen states (rejected / not_rejected / unknown)", () => {
    assert.equal(Object.isFrozen(RESUME_REJECTED), true);
    assert.deepEqual(RESUME_REJECTED_STATES, ["rejected", "not_rejected", UNKNOWN_VALUE]);
    assert.equal(isResumeRejectedState(RESUME_REJECTED.REJECTED), true);
    assert.equal(isResumeRejectedState(RESUME_REJECTED.NOT_REJECTED), true);
    assert.equal(isResumeRejectedState(RESUME_REJECTED.UNKNOWN), true);
    assert.equal(isResumeRejectedState(true), false);
    assert.equal(isResumeRejectedState(false), false);
    assert.equal(isResumeRejectedState("other"), false);
    assert.equal(isResumeRejectedState(null), false);
  });

  it("classifies positive rejection (正面拒绝)", () => {
    assert.equal(
      resolveResumeRejected(
        { ok: false, resumeRejected: RESUME_REJECTED.REJECTED, error: "session not found" },
        { wasResume: true },
      ),
      RESUME_REJECTED.REJECTED,
    );
    assert.equal(
      resolveResumeRejected(
        { ok: false, resumeMismatch: true, error: "resumed thread id mismatch (a != b)" },
        { wasResume: true },
      ),
      RESUME_REJECTED.REJECTED,
    );
    assert.equal(
      resolveResumeRejected(
        { ok: false, error: "opaque" },
        { wasResume: true, probe: () => RESUME_REJECTED.REJECTED },
      ),
      RESUME_REJECTED.REJECTED,
    );
    // Legacy test double compatibility when explicit tri-state is omitted.
    assert.equal(
      resolveResumeRejected(
        { ok: false, resumeFailed: true, error: "session not found" },
        { wasResume: true },
      ),
      RESUME_REJECTED.REJECTED,
    );
  });

  it("classifies checked non-rejection (查过非拒绝)", () => {
    assert.equal(
      resolveResumeRejected(
        { ok: false, resumeRejected: RESUME_REJECTED.NOT_REJECTED, error: "rate limit" },
        { wasResume: true },
      ),
      RESUME_REJECTED.NOT_REJECTED,
    );
    assert.equal(
      resolveResumeRejected({ ok: true }, { wasResume: true }),
      RESUME_REJECTED.NOT_REJECTED,
    );
    assert.equal(
      resolveResumeRejected({ ok: false, error: "anything" }, { wasResume: false }),
      RESUME_REJECTED.NOT_REJECTED,
    );
    assert.equal(
      resolveResumeRejected(
        { ok: false, error: "opaque" },
        { wasResume: true, probe: () => RESUME_REJECTED.NOT_REJECTED },
      ),
      RESUME_REJECTED.NOT_REJECTED,
    );
    // Known non-rejection BM-03 classes are checked non-rejections even if legacy resumeFailed=true.
    for (const error of [
      "claude exited (code=0, signal=null)",
      "turn timed out after 1800000ms",
      "session stdin closed: EPIPE",
      "a turn is already in flight",
      "spawn error: ENOENT",
      "error_max_turns",
      "worker turn ended without delivering or asking",
    ]) {
      assert.equal(
        resolveResumeRejected({ ok: false, resumeFailed: true, error }, { wasResume: true }),
        RESUME_REJECTED.NOT_REJECTED,
        `${error} is checked non-rejection`,
      );
    }
  });

  it("classifies indeterminate failures fail-closed as unknown (无法判断)", () => {
    assert.equal(
      resolveResumeRejected(
        { ok: false, resumeFailed: true, resumeRejected: RESUME_REJECTED.UNKNOWN, error: "claude exited (code=1, signal=null)" },
        { wasResume: true },
      ),
      RESUME_REJECTED.UNKNOWN,
      "explicit unknown overrides legacy resumeFailed=true",
    );
    assert.equal(
      resolveResumeRejected({ ok: false, error: "claude exited (code=1, signal=null)" }, { wasResume: true }),
      RESUME_REJECTED.UNKNOWN,
    );
    assert.equal(
      resolveResumeRejected({ ok: false, error: "opaque adapter error" }, { wasResume: true }),
      RESUME_REJECTED.UNKNOWN,
    );
    assert.equal(
      resolveResumeRejected(
        { ok: false, error: "opaque" },
        { wasResume: true, probe: () => RESUME_REJECTED.UNKNOWN },
      ),
      RESUME_REJECTED.UNKNOWN,
    );
    // A throwing or malformed probe fails closed to unknown.
    assert.equal(
      resolveResumeRejected(
        { ok: false, error: "opaque" },
        { wasResume: true, probe: () => { throw new Error("probe boom"); } },
      ),
      RESUME_REJECTED.UNKNOWN,
    );
    assert.equal(
      resolveResumeRejected(
        { ok: false, error: "opaque" },
        { wasResume: true, probe: () => "invalid-value" },
      ),
      RESUME_REJECTED.UNKNOWN,
    );
  });

  it("reconciles BM-11 outcome.resumeVerdict (rejected / not_rejected / unknown)", () => {
    // Verified BM-11 rejection wins even when resumeRejected is absent or unknown.
    assert.equal(
      resolveResumeRejected(
        { ok: false, resumeVerdict: RESUME_REJECTED.REJECTED, error: "thread not found" },
        { wasResume: true },
      ),
      RESUME_REJECTED.REJECTED,
    );
    assert.equal(
      resolveResumeRejected(
        {
          ok: false,
          resumeRejected: RESUME_REJECTED.UNKNOWN,
          resumeVerdict: RESUME_REJECTED.REJECTED,
          error: "thread not found",
        },
        { wasResume: true },
      ),
      RESUME_REJECTED.REJECTED,
    );
    // Verified BM-11 not_rejected reconciles when there is no mismatch.
    assert.equal(
      resolveResumeRejected(
        {
          ok: false,
          resumeRejected: RESUME_REJECTED.UNKNOWN,
          resumeVerdict: RESUME_REJECTED.NOT_REJECTED,
          error: "claude exited (code=1, signal=null)",
        },
        { wasResume: true },
      ),
      RESUME_REJECTED.NOT_REJECTED,
    );
    // resumeMismatch still beats not_rejected.
    assert.equal(
      resolveResumeRejected(
        {
          ok: false,
          resumeMismatch: true,
          resumeVerdict: RESUME_REJECTED.NOT_REJECTED,
          error: "mismatch",
        },
        { wasResume: true },
      ),
      RESUME_REJECTED.REJECTED,
    );
    // Unverified BM-11 unknown stays fail-closed unknown.
    assert.equal(
      resolveResumeRejected(
        { ok: false, resumeVerdict: RESUME_REJECTED.UNKNOWN, error: "opaque crash" },
        { wasResume: true },
      ),
      RESUME_REJECTED.UNKNOWN,
    );
  });
});

describe("positive-evidence poison classification and retirement", () => {
  it("poisons only on positive evidence (resume_rejected or poisonous BM-03 enum)", () => {
    assert.deepEqual(
      evaluateSessionPoison({ resumeRejected: RESUME_REJECTED.REJECTED, failureReason: FAILURE_REASON.UNKNOWN }),
      { poisoned: true, reason: "resume_rejected" },
    );
    for (const reason of [
      FAILURE_REASON.TURN_TIMEOUT,
      FAILURE_REASON.STREAM_BROKEN,
      FAILURE_REASON.SESSION_DIED,
      FAILURE_REASON.AGENT_TURN_ERROR,
    ]) {
      assert.equal(POISONOUS_FAILURE_REASONS.has(reason), true);
      assert.deepEqual(
        evaluateSessionPoison({ failureReason: reason, resumeRejected: RESUME_REJECTED.NOT_REJECTED }),
        { poisoned: true, reason },
      );
    }
    // Non-poisonous reasons and unknown states NEVER poison.
    for (const reason of [
      FAILURE_REASON.CLEAN_EXIT,
      FAILURE_REASON.TURN_IN_FLIGHT,
      FAILURE_REASON.SPAWN_FAILED,
      FAILURE_REASON.AGENT_NO_DELIVERY,
      FAILURE_REASON.UNKNOWN,
    ]) {
      assert.deepEqual(
        evaluateSessionPoison({ failureReason: reason, resumeRejected: RESUME_REJECTED.UNKNOWN }),
        { poisoned: false, reason: null },
        `${reason} + unknown must not poison`,
      );
      assert.deepEqual(
        evaluateSessionPoison({ failureReason: reason, resumeRejected: RESUME_REJECTED.NOT_REJECTED }),
        { poisoned: false, reason: null },
        `${reason} + not_rejected must not poison`,
      );
    }
  });

  it("retires poisoned session ids deduplicated and bounded", () => {
    let list = [];
    const first = retirePoisonedSession(list, "sid-1", {
      reason: "resume_rejected",
      at: "2026-12-08T00:00:00.000Z",
    });
    assert.equal(first.added, true);
    assert.equal(isPoisonedSession(first.list, "sid-1"), true);
    assert.equal(isPoisonedSession(first.list, "sid-2"), false);

    const dup = retirePoisonedSession(first.list, "sid-1", {
      reason: "session_died",
      at: "2026-12-08T00:01:00.000Z",
    });
    assert.equal(dup.added, false);
    assert.equal(dup.list.length, 1);
    assert.equal(dup.list[0].reason, "resume_rejected");

    list = first.list;
    for (let i = 2; i <= POISONED_SESSION_HISTORY_LIMIT + 5; i += 1) {
      list = retirePoisonedSession(list, `sid-${i}`, { reason: "turn_timeout" }).list;
    }
    assert.equal(list.length, POISONED_SESSION_HISTORY_LIMIT);
    assert.equal(isPoisonedSession(list, `sid-${POISONED_SESSION_HISTORY_LIMIT + 5}`), true);

    const merged = mergePoisonedSessions(
      [{ sessionId: "a", reason: "turn_timeout", retiredAt: "2026-12-08T00:00:00.000Z" }],
      [
        { sessionId: "a", reason: "other", retiredAt: "2026-12-08T00:01:00.000Z" },
        { sessionId: "b", reason: "resume_rejected", retiredAt: "2026-12-08T00:02:00.000Z" },
      ],
    );
    assert.deepEqual(
      merged.map((item) => item.sessionId),
      ["a", "b"],
    );
  });
});

describe("in-place fresh rerun gate (resumeRejected === rejected && toolsObserved === 0)", () => {
  it("allows exactly once when resume was positively rejected and toolsObserved === 0", () => {
    assert.deepEqual(
      canInPlaceFreshRerun({
        wasResume: true,
        resumeRejected: RESUME_REJECTED.REJECTED,
        toolsObserved: 0,
        alreadyReran: false,
      }),
      { allowed: true, reason: "resume_rejected_no_side_effects" },
    );
  });

  it("denies when toolsObserved > 0 (side effects observed)", () => {
    const res = canInPlaceFreshRerun({
      wasResume: true,
      resumeRejected: RESUME_REJECTED.REJECTED,
      toolsObserved: 1,
      alreadyReran: false,
    });
    assert.equal(res.allowed, false);
    assert.equal(res.reason, "tools_observed");
  });

  it("denies fail-closed when toolsObserved is missing, null, NaN, or negative", () => {
    for (const bad of [undefined, null, NaN, -1, "0", false]) {
      const res = canInPlaceFreshRerun({
        wasResume: true,
        resumeRejected: RESUME_REJECTED.REJECTED,
        toolsObserved: bad,
        alreadyReran: false,
      });
      assert.equal(res.allowed, false, `toolsObserved=${String(bad)} must fail closed`);
      assert.equal(res.reason, "tools_count_unknown");
    }
  });

  it("denies when resumeRejected is not_rejected or unknown, or when not a resume, or already reran", () => {
    assert.equal(
      canInPlaceFreshRerun({
        wasResume: true,
        resumeRejected: RESUME_REJECTED.NOT_REJECTED,
        toolsObserved: 0,
        alreadyReran: false,
      }).allowed,
      false,
    );
    assert.equal(
      canInPlaceFreshRerun({
        wasResume: true,
        resumeRejected: RESUME_REJECTED.UNKNOWN,
        toolsObserved: 0,
        alreadyReran: false,
      }).allowed,
      false,
    );
    assert.equal(
      canInPlaceFreshRerun({
        wasResume: false,
        resumeRejected: RESUME_REJECTED.REJECTED,
        toolsObserved: 0,
        alreadyReran: false,
      }).allowed,
      false,
    );
    assert.equal(
      canInPlaceFreshRerun({
        wasResume: true,
        resumeRejected: RESUME_REJECTED.REJECTED,
        toolsObserved: 0,
        alreadyReran: true,
      }).allowed,
      false,
    );
  });
});

describe("retry row session inheritance by toxicity", () => {
  it("inherits session_id for clean failures (clean_exit, turn_in_flight, unknown without poison)", () => {
    for (const failureReason of [
      FAILURE_REASON.CLEAN_EXIT,
      FAILURE_REASON.TURN_IN_FLIGHT,
      FAILURE_REASON.UNKNOWN,
    ]) {
      const decision = decideRetrySessionInheritance({
        sessionId: "sid-healthy",
        failureReason,
        resumeRejected: RESUME_REJECTED.NOT_REJECTED,
        poisonedSessions: [],
      });
      assert.equal(decision.inherit, true, `${failureReason} should inherit clean session`);
      assert.equal(decision.sessionId, "sid-healthy");
      assert.equal(decision.poisoned, false);
    }
  });

  it("drops session_id for toxic failures and already-poisoned sessions", () => {
    for (const input of [
      { failureReason: FAILURE_REASON.TURN_TIMEOUT, resumeRejected: RESUME_REJECTED.NOT_REJECTED },
      { failureReason: FAILURE_REASON.STREAM_BROKEN, resumeRejected: RESUME_REJECTED.NOT_REJECTED },
      { failureReason: FAILURE_REASON.SESSION_DIED, resumeRejected: RESUME_REJECTED.UNKNOWN },
      { failureReason: FAILURE_REASON.AGENT_TURN_ERROR, resumeRejected: RESUME_REJECTED.NOT_REJECTED },
      { failureReason: FAILURE_REASON.UNKNOWN, resumeRejected: RESUME_REJECTED.REJECTED },
    ]) {
      const decision = decideRetrySessionInheritance({
        sessionId: "sid-toxic",
        ...input,
        poisonedSessions: [],
      });
      assert.equal(decision.inherit, false);
      assert.equal(decision.sessionId, null);
      assert.equal(decision.poisoned, true);
    }

    const already = decideRetrySessionInheritance({
      sessionId: "sid-old",
      failureReason: FAILURE_REASON.CLEAN_EXIT,
      resumeRejected: RESUME_REJECTED.NOT_REJECTED,
      poisonedSessions: [{ sessionId: "sid-old", reason: "resume_rejected", retiredAt: "2026-12-08T00:00:00.000Z" }],
    });
    assert.equal(already.inherit, false);
    assert.equal(already.sessionId, null);
    assert.equal(already.poisoned, true);
    assert.equal(already.reason, "already_poisoned");
  });

  it("returns no_session_id when parent row has no pinned session", () => {
    const empty = decideRetrySessionInheritance({
      sessionId: null,
      failureReason: FAILURE_REASON.CLEAN_EXIT,
    });
    assert.deepEqual(empty, {
      inherit: false,
      sessionId: null,
      poisoned: false,
      reason: "no_session_id",
    });
  });
});
