/**
 * Failure-reason classification (BM-03): every turn failure names one stable
 * `failure_reason`, and only infrastructure-class reasons are auto-retried.
 * The phrase table is the classifier — each entry is one of the adapters' own
 * emitted strings, never a parse of arbitrary text.
 *
 * Run with: node --test
 */

import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
  FAILURE_REASON,
  NO_DELIVERY_SUBREASON,
  RETRYABLE_FAILURE_REASONS,
  classifyNoDeliverySubreason,
  classifyTurnError,
  formatLastToolSummary,
  formatTurnEndDiagnostic,
  holdPolicyForFailureReason,
  isRetryableFailureReason,
  isTransientTurnError,
} from "../../src/orchestrator/turn-errors.mjs";

describe("turn errors — every reason classifies from a real sample", () => {
  const samples = [
    ["claude exited (code=0, signal=null)", FAILURE_REASON.CLEAN_EXIT],
    ["codex app-server exited (code=0, signal=null)", FAILURE_REASON.CLEAN_EXIT],
    ["pi exited (code=0, signal=null)", FAILURE_REASON.CLEAN_EXIT],
    ["antigravity acp exited (code=0, signal=null)", FAILURE_REASON.CLEAN_EXIT],
    ["session: card T-1 failed: claude exited (code=0, signal=null)", FAILURE_REASON.CLEAN_EXIT],
    ["worker session resume/replay failed: claude exited (code=0, signal=null)", FAILURE_REASON.CLEAN_EXIT],
    ["turn timed out after 1800000ms", FAILURE_REASON.TURN_TIMEOUT],
    ["session stdin closed: EPIPE", FAILURE_REASON.STREAM_BROKEN],
    ["session is closed", FAILURE_REASON.SESSION_DIED],
    ["claude exited (code=1, signal=null)", FAILURE_REASON.SESSION_DIED],
    ["pi exited (code=0, signal=SIGKILL)", FAILURE_REASON.SESSION_DIED],
    ["antigravity acp exited (code=1, signal=null)", FAILURE_REASON.SESSION_DIED],
    ["thread could not be opened", FAILURE_REASON.SESSION_DIED],
    ["initialize failed: connect ECONNREFUSED", FAILURE_REASON.SESSION_DIED],
    ["a turn is already in flight", FAILURE_REASON.TURN_IN_FLIGHT],
    ["spawn error: spawn claude ENOENT", FAILURE_REASON.SPAWN_FAILED],
    ["error_max_turns", FAILURE_REASON.AGENT_TURN_ERROR],
    ["error_during_execution", FAILURE_REASON.AGENT_TURN_ERROR],
    ["is_error with subtype success", FAILURE_REASON.AGENT_TURN_ERROR],
    ["worker turn ended without delivering or asking", FAILURE_REASON.AGENT_NO_DELIVERY],
    ["review turn ended without delivering a verdict", FAILURE_REASON.AGENT_NO_DELIVERY],
    // Raw adapter/pool texts name no enumerated phrase: the default is deny.
    ["boom", FAILURE_REASON.UNKNOWN],
    ["error", FAILURE_REASON.UNKNOWN],
    ["card turn failed", FAILURE_REASON.UNKNOWN],
    ["review turn failed", FAILURE_REASON.UNKNOWN],
    ["turn failed", FAILURE_REASON.UNKNOWN],
    ["codex error", FAILURE_REASON.UNKNOWN],
    ["resumed thread id mismatch (s-1 != s-2)", FAILURE_REASON.UNKNOWN],
    ["code=1", FAILURE_REASON.UNKNOWN],
    ["", FAILURE_REASON.UNKNOWN],
  ];
  for (const [sample, expected] of samples) {
    it(`${JSON.stringify(sample)} → ${expected}`, () => {
      assert.equal(classifyTurnError(sample), expected);
    });
  }

  it("classifies Error objects, TurnOutcome objects, and non-strings without throwing", () => {
    assert.equal(
      classifyTurnError(new Error("session: card T-1 failed: pi exited (code=0, signal=null)")),
      FAILURE_REASON.CLEAN_EXIT,
    );
    assert.equal(
      classifyTurnError({ ok: false, cleanExit: true, error: "future-kind exited cleanly" }),
      FAILURE_REASON.CLEAN_EXIT,
    );
    assert.equal(
      classifyTurnError({ ok: false, cleanExit: false, error: "claude exited (code=0, signal=null)" }),
      FAILURE_REASON.SESSION_DIED,
    );
    assert.equal(
      classifyTurnError({ ok: false, cleanExit: false, error: "error_max_turns" }),
      FAILURE_REASON.AGENT_TURN_ERROR,
    );
    assert.equal(
      classifyTurnError({ ok: false, error: "antigravity acp exited (code=0, signal=null)" }),
      FAILURE_REASON.CLEAN_EXIT,
    );
    assert.equal(classifyTurnError({ ok: false, error: "boom" }), FAILURE_REASON.UNKNOWN);
    assert.equal(classifyTurnError(null), FAILURE_REASON.UNKNOWN);
    assert.equal(classifyTurnError(undefined), FAILURE_REASON.UNKNOWN);
    assert.equal(classifyTurnError(42), FAILURE_REASON.UNKNOWN);
  });

  it("the reason map is frozen and complete", () => {
    assert.equal(Object.isFrozen(FAILURE_REASON), true);
    const classified = new Set(samples.map(([, reason]) => reason));
    for (const value of Object.values(FAILURE_REASON)) {
      assert.ok(
        classified.has(value) || value === FAILURE_REASON.UNKNOWN,
        `${value} has no sample`,
      );
    }
  });
});

describe("turn errors — the retry whitelist is infrastructure only", () => {
  it("whitelists exactly the five infrastructure reasons", () => {
    assert.deepEqual(
      [...RETRYABLE_FAILURE_REASONS].sort(),
      [
        FAILURE_REASON.CLEAN_EXIT,
        FAILURE_REASON.SESSION_DIED,
        FAILURE_REASON.STREAM_BROKEN,
        FAILURE_REASON.TURN_IN_FLIGHT,
        FAILURE_REASON.TURN_TIMEOUT,
      ].sort(),
    );
  });

  it("never retries agent-class failures", () => {
    for (const sample of [
      "error_max_turns",
      "error_during_execution",
      "is_error with subtype success",
      "worker turn ended without delivering or asking",
      "review turn ended without delivering a verdict",
    ]) {
      const reason = classifyTurnError(sample);
      assert.equal(
        isRetryableFailureReason(reason),
        false,
        `${sample} (${reason}) must not enter the auto-retry whitelist`,
      );
    }
  });

  it("never retries config failures, and denies the unknown by default", () => {
    for (const sample of ["spawn error: spawn claude ENOENT", "boom", "", null, undefined]) {
      assert.equal(
        isRetryableFailureReason(classifyTurnError(sample)),
        false,
        `${JSON.stringify(sample)} must not be auto-retried`,
      );
    }
  });

  it("retries the infrastructure reasons", () => {
    for (const sample of [
      "turn timed out after 1800000ms",
      "session stdin closed: EPIPE",
      "session is closed",
      "claude exited (code=1, signal=null)",
      "a turn is already in flight",
    ]) {
      assert.equal(
        isRetryableFailureReason(classifyTurnError(sample)),
        true,
        `${sample} is an infrastructure failure`,
      );
    }
  });
});

describe("turn errors — transient or real (existing contract)", () => {
  it("recognises the clean exit an interrupted turn leaves behind", () => {
    assert.equal(isTransientTurnError("claude exited (code=0, signal=null)"), true);
    assert.equal(isTransientTurnError("codex app-server exited (code=0, signal=null)"), true);
    assert.equal(isTransientTurnError("pi exited (code=0, signal=null)"), true);
    assert.equal(isTransientTurnError("antigravity acp exited (code=0, signal=null)"), true);
    assert.equal(
      isTransientTurnError("session: card T-1 failed: claude exited (code=0, signal=null)"),
      true,
      "the phrase may be embedded in a larger message",
    );
    assert.equal(
      isTransientTurnError(new Error("session: card T-1 failed: pi exited (code=0, signal=null)")),
      true,
      "an Error is stringified before matching",
    );
  });

  it("never classifies a real failure as transient", () => {
    for (const value of [
      "code=1",
      "boom",
      "spawn error: ENOENT",
      "claude exited (code=1, signal=null)",
      "pi exited (code=0, signal=SIGKILL)",
      // A turn timeout is gone (ADR 0039), so its old text is just a failure.
      "turn timed out after 1800000ms",
      "session is closed",
      "a turn is already in flight",
      "",
      null,
      undefined,
      42,
    ]) {
      assert.equal(isTransientTurnError(value), false, `${JSON.stringify(value)} is a real failure`);
    }
  });

  it("prefers structured cleanExit on a TurnOutcome over prose regex matching", () => {
    assert.equal(
      isTransientTurnError({ ok: false, cleanExit: true, error: "future-kind exited cleanly" }),
      true,
    );
    assert.equal(
      isTransientTurnError({ ok: false, cleanExit: false, error: "claude exited (code=0, signal=null)" }),
      false,
    );
    assert.equal(
      isTransientTurnError({ ok: false, error: "antigravity acp exited (code=0, signal=null)" }),
      true,
    );
    assert.equal(isTransientTurnError({ ok: false, error: "boom" }), false);
  });

  it("classifies BM-10 semantic watchdog timeouts (string and structured timedOut) as retryable turn_timeout", () => {
    for (const sample of [
      "turn timed out after 7200000ms (idle watchdog)",
      "turn timed out after 14400000ms (tool watchdog)",
      { ok: false, timedOut: true, timeoutKind: "idle", error: "turn timed out after 7200000ms (idle watchdog)" },
      { ok: false, timedOut: true, timeoutKind: "tool", error: "custom watchdog message" },
    ]) {
      const reason = classifyTurnError(sample);
      assert.equal(reason, FAILURE_REASON.TURN_TIMEOUT);
      assert.equal(isRetryableFailureReason(reason), true);
      assert.equal(isTransientTurnError(sample), false);
    }
  });

  it("maps agent_no_delivery to dedicated worker_no_delivery blocked_reason and WORKER_NO_DELIVERY hold_code (TP-0854)", () => {
    const noDelivery = holdPolicyForFailureReason(FAILURE_REASON.AGENT_NO_DELIVERY);
    assert.equal(noDelivery.blockedReason, "worker_no_delivery");
    assert.notEqual(noDelivery.blockedReason, "resource");
    assert.equal(noDelivery.holdCode, "WORKER_NO_DELIVERY");
    assert.notEqual(noDelivery.holdCode, "HANDOFF_FAILED");

    const infra = holdPolicyForFailureReason(FAILURE_REASON.SESSION_DIED);
    assert.equal(infra.blockedReason, "resource");
    assert.equal(infra.holdCode, "HANDOFF_FAILED");
  });
});

describe("agent_no_delivery subreasons and structured turn_end diagnostics (TP-0862)", () => {
  it("exports frozen subreasons covering turn_ended_idle, session_killed, and provider_error", () => {
    assert.equal(Object.isFrozen(NO_DELIVERY_SUBREASON), true);
    assert.equal(NO_DELIVERY_SUBREASON.TURN_ENDED_IDLE, "turn_ended_idle");
    assert.equal(NO_DELIVERY_SUBREASON.SESSION_KILLED, "session_killed");
    assert.equal(NO_DELIVERY_SUBREASON.PROVIDER_ERROR, "provider_error");
  });

  it("classifies turn_ended_idle, session_killed, and provider_error accurately", () => {
    // Normal idle end without delivery
    assert.equal(
      classifyNoDeliverySubreason({
        outcome: { ok: true, result: "Finished updating tests." },
        sessionExit: "alive",
        lastTool: { name: "Bash", command: "npm test", exitCode: 0, isError: false, completed: true },
      }),
      NO_DELIVERY_SUBREASON.TURN_ENDED_IDLE,
    );

    // Session killed by signal, non-zero exit, exited before resume, or SIGTERM tool exit (143/137)
    assert.equal(
      classifyNoDeliverySubreason({
        exitInfo: { code: null, signal: "SIGTERM", cleanExit: false },
        sessionExit: "signal(SIGTERM)",
      }),
      NO_DELIVERY_SUBREASON.SESSION_KILLED,
    );
    assert.equal(
      classifyNoDeliverySubreason({
        exitInfo: { code: 137, signal: null, cleanExit: false },
      }),
      NO_DELIVERY_SUBREASON.SESSION_KILLED,
    );
    assert.equal(
      classifyNoDeliverySubreason({
        resumeRefusedClosed: true,
        sessionExit: "exited_before_resume",
      }),
      NO_DELIVERY_SUBREASON.SESSION_KILLED,
    );
    assert.equal(
      classifyNoDeliverySubreason({
        sessionExit: "alive",
        lastTool: { name: "Bash", command: "npm run verify:docker", exitCode: 143, isError: true, completed: true },
      }),
      NO_DELIVERY_SUBREASON.SESSION_KILLED,
    );

    // Upstream provider error
    assert.equal(
      classifyNoDeliverySubreason({
        outcome: { ok: true, providerError: true },
      }),
      NO_DELIVERY_SUBREASON.PROVIDER_ERROR,
    );
    assert.equal(
      classifyNoDeliverySubreason({
        lastAssistantText: "API Error: 529 overloaded_error — upstream provider overloaded",
        sessionExit: "alive",
      }),
      NO_DELIVERY_SUBREASON.PROVIDER_ERROR,
    );
    assert.equal(
      classifyNoDeliverySubreason({
        error: "HTTP 429 rate_limit exceeded",
      }),
      NO_DELIVERY_SUBREASON.PROVIDER_ERROR,
    );
  });

  it("formats last tool summary and structured turn_end diagnostic line", () => {
    assert.equal(formatLastToolSummary(null), "none");
    assert.equal(
      formatLastToolSummary({ name: "Bash", command: "npm test\n--watch", exitCode: 143 }),
      "Bash(cmd=npm test --watch, exit=143)",
    );
    assert.equal(
      formatLastToolSummary({ name: "Read", command: "src/app.mjs", completed: false }),
      "Read(cmd=src/app.mjs, exit=in_flight)",
    );

    const line = formatTurnEndDiagnostic({
      reason: FAILURE_REASON.AGENT_NO_DELIVERY,
      subreason: NO_DELIVERY_SUBREASON.SESSION_KILLED,
      lastTool: { name: "Bash", command: "docker buildx build .", exitCode: 143 },
      sessionExit: "signal(SIGTERM)",
      durationMs: 12345,
      delivered: false,
    });
    assert.equal(
      line,
      "turn_end: reason=agent_no_delivery subreason=session_killed | delivered=false | duration=12345ms | session_exit=signal(SIGTERM) | last_tool=Bash(cmd=docker buildx build ., exit=143)",
    );
  });
});
