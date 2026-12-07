/**
 * Transient-turn classification: a clean exit after an interrupt is not a card
 * failure. The predicate is the only thing that decides; the queue, the pool and
 * the hold path all read it.
 *
 * Run with: node --test
 */

import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { isTransientTurnError } from "../../src/orchestrator/turn-errors.mjs";

describe("turn errors — transient or real", () => {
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
});
