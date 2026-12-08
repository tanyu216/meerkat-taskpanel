/**
 * The loop’s workflow configuration (`src/foundation/scheduling.mjs`): flag > env >
 * file > default. Pure; no board, no clock.
 */

import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
  DEFAULT_REVIEW_AGING_MINUTES,
  DEFAULT_WORKFLOW_MAX_ACTIONS as LOOP_MAX_ACTIONS,
  resolveWorkflowConfig,
} from "../../src/foundation/scheduling.mjs";
import {
  DEFAULT_BOARD_LIMIT,
  DEFAULT_REVIEW_AGING_MS,
  DEFAULT_WORKFLOW_MAX_ACTIONS,
  EVOLUTION_MAX_ROUNDS_CAP,
  EVOLUTION_MAX_ROUNDS_DEFAULT,
  EVOLUTION_SLICE_ROUNDS_DEFAULT,
  EVOLUTION_SLICE_ROUNDS_MAX,
} from "../../src/foundation/constants.mjs";
import {
  DEFAULT_REVIEW_AGING_MS as BOARD_AGING_MS,
  DEFAULT_WORKFLOW_MAX_ACTIONS as BOARD_MAX_ACTIONS,
} from "../../src/core/domain/workflow.mjs";

describe("resolveWorkflowConfig", () => {
  it("shares one set of workflow defaults with the board's planner", () => {
    // The board decides with these numbers and the loop resolves them; a second
    // copy is how the two sides drift into disagreeing about "aged" or "capped".
    assert.equal(LOOP_MAX_ACTIONS, BOARD_MAX_ACTIONS);
    assert.equal(BOARD_MAX_ACTIONS, DEFAULT_WORKFLOW_MAX_ACTIONS);
    assert.equal(BOARD_AGING_MS, DEFAULT_REVIEW_AGING_MS);
    assert.equal(DEFAULT_REVIEW_AGING_MINUTES * 60_000, DEFAULT_REVIEW_AGING_MS);
    assert.equal(DEFAULT_BOARD_LIMIT, 500);

    const config = resolveWorkflowConfig();
    assert.equal(config.maxActions, DEFAULT_WORKFLOW_MAX_ACTIONS);
    assert.equal(config.reviewAgingMs, DEFAULT_REVIEW_AGING_MS);
    assert.equal(EVOLUTION_SLICE_ROUNDS_DEFAULT, 12);
    assert.equal(EVOLUTION_SLICE_ROUNDS_MAX, 12);
    assert.equal(EVOLUTION_MAX_ROUNDS_DEFAULT, 12);
    assert.equal(EVOLUTION_MAX_ROUNDS_CAP, 64);
  });

  it("defaults to on, 20 writes", () => {
    // The evolution pair is the whole evolution configuration: a slice cadence
    // and one safety cap. No card-count, batch or wall-clock key exists — the
    // deepEqual is the guard against adding one by accident.
    assert.deepEqual(resolveWorkflowConfig(), {
      workflow: true,
      maxActions: 20,
      reviewAgingMs: 3_600_000,
      reworkMaxRounds: 4,
      evolutionSliceRounds: 12,
      evolutionMaxRounds: 12,
    });
  });

  it("prefers flag > env > file > default, with every breaker clamped to its constant", () => {
    // TP-0595 — the three breaker bounds (rework rounds, per-pass write cap,
    // evolution default cap) resolve **tighten-only**: a stored value at or
    // below the constant is honored, anything above it clamps back to the
    // constant. The slice stays a free cadence inside its band.
    const file = {
      MEERKAT_TASKPANEL_WORKFLOW: "no",
      MEERKAT_TASKPANEL_WORKFLOW_MAX_ACTIONS: "7",
      MEERKAT_TASKPANEL_REWORK_MAX_ROUNDS: "3",
      MEERKAT_TASKPANEL_EVOLUTION_SLICE_ROUNDS: "4",
      MEERKAT_TASKPANEL_EVOLUTION_MAX_ROUNDS: "6",
    };
    const env = {
      MEERKAT_TASKPANEL_WORKFLOW: "yes",
      MEERKAT_TASKPANEL_WORKFLOW_MAX_ACTIONS: "9",
      MEERKAT_TASKPANEL_REWORK_MAX_ROUNDS: "2",
      MEERKAT_TASKPANEL_EVOLUTION_SLICE_ROUNDS: "3",
      MEERKAT_TASKPANEL_EVOLUTION_MAX_ROUNDS: "5",
    };
    assert.deepEqual(resolveWorkflowConfig({ env, file }), {
      workflow: true,
      maxActions: 9,
      reviewAgingMs: 3_600_000,
      reworkMaxRounds: 2,
      evolutionSliceRounds: 3,
      evolutionMaxRounds: 5,
    });
    assert.deepEqual(
      resolveWorkflowConfig({
        flags: {
          workflow: "no",
          workflowMaxActions: "3",
          reviewAgingMinutes: "30",
          reworkMaxRounds: "2",
          evolutionSliceRounds: 2,
          evolutionMaxRounds: 4,
        },
        env,
        file,
      }),
      {
        workflow: false,
        maxActions: 3,
        reviewAgingMs: 1_800_000,
        reworkMaxRounds: 2,
        evolutionSliceRounds: 2,
        evolutionMaxRounds: 4,
      },
    );
    assert.deepEqual(resolveWorkflowConfig({ file }), {
      workflow: false,
      maxActions: 7,
      reviewAgingMs: 3_600_000,
      reworkMaxRounds: 3,
      evolutionSliceRounds: 4,
      evolutionMaxRounds: 6,
    });
  });

  it("clamps a relax attempt to the breaker's constant; a tightening is honored", () => {
    // Old deployments keep the keys (installed units still pass them); a
    // stored value past the constant is absorbed, never applied (TP-0595:
    // keep reading, never relax). The schema band [1,64] below still refuses
    // malformed values — only the *relax direction* is clamped.
    assert.equal(
      resolveWorkflowConfig({ env: { MEERKAT_TASKPANEL_REWORK_MAX_ROUNDS: "999" } }).reworkMaxRounds,
      4,
    );
    assert.equal(
      resolveWorkflowConfig({ flags: { reworkMaxRounds: "10" } }).reworkMaxRounds,
      4,
    );
    assert.equal(
      resolveWorkflowConfig({ env: { MEERKAT_TASKPANEL_WORKFLOW_MAX_ACTIONS: "50" } }).maxActions,
      20,
    );
    assert.equal(resolveWorkflowConfig({ flags: { workflowMaxActions: 999 } }).maxActions, 20);
    assert.equal(
      resolveWorkflowConfig({ file: { MEERKAT_TASKPANEL_EVOLUTION_MAX_ROUNDS: "13" } })
        .evolutionMaxRounds,
      12,
      "a default-fill above 12 is the operator minting a safety cap nobody froze",
    );
    assert.equal(
      resolveWorkflowConfig({ env: { MEERKAT_TASKPANEL_EVOLUTION_MAX_ROUNDS: "64" } })
        .evolutionMaxRounds,
      12,
      "even the band's end clamps: 64 stays reachable only through a person's freeze on the card",
    );
    // Tightening still works — that is the retained operator channel.
    assert.equal(resolveWorkflowConfig({ flags: { reworkMaxRounds: "1" } }).reworkMaxRounds, 1);
    assert.equal(resolveWorkflowConfig({ flags: { workflowMaxActions: "1" } }).maxActions, 1);
    assert.equal(
      resolveWorkflowConfig({ env: { MEERKAT_TASKPANEL_EVOLUTION_MAX_ROUNDS: "1" } })
        .evolutionMaxRounds,
      1,
    );
  });

  it("refuses an out-of-range evolution value instead of clamping it", () => {
    // A clamp makes an unbounded run look bounded (ADR 0027 §6.3). The refusal
    // names the field and the band so the operator can fix the invocation.
    for (const [key, value, min, max] of [
      ["MEERKAT_TASKPANEL_EVOLUTION_SLICE_ROUNDS", "0", 1, 12],
      ["MEERKAT_TASKPANEL_EVOLUTION_SLICE_ROUNDS", "13", 1, 12],
      ["MEERKAT_TASKPANEL_EVOLUTION_MAX_ROUNDS", "0", 1, 64],
      ["MEERKAT_TASKPANEL_EVOLUTION_MAX_ROUNDS", "65", 1, 64],
      ["MEERKAT_TASKPANEL_EVOLUTION_MAX_ROUNDS", "1.5", 1, 64],
      ["MEERKAT_TASKPANEL_EVOLUTION_MAX_ROUNDS", "twelve", 1, 64],
    ]) {
      assert.throws(
        () => resolveWorkflowConfig({ env: { [key]: value } }),
        (error) => {
          assert.equal(error.code, "VALIDATION_FAILED");
          assert.equal(error.details.field, key === "MEERKAT_TASKPANEL_EVOLUTION_SLICE_ROUNDS"
            ? "evolution_slice_rounds"
            : "evolution_max_rounds");
          assert.equal(error.details.min, min);
          assert.equal(error.details.max, max);
          return true;
        },
        `${key}=${value} must be refused`,
      );
    }
    // The slice cadence band's end is inclusive.
    assert.equal(
      resolveWorkflowConfig({ env: { MEERKAT_TASKPANEL_EVOLUTION_SLICE_ROUNDS: "1" } })
        .evolutionSliceRounds,
      1,
    );
    // The max_rounds band end is clamped by the constitutional default (the
    // relax-clamp test above); only malformed values refuse here.
  });

  it("ignores an unreadable value and falls through", () => {
    const resolved = resolveWorkflowConfig({
      flags: { workflow: "maybe", workflowMaxActions: "0" },
      file: { MEERKAT_TASKPANEL_WORKFLOW: "no" },
    });
    assert.equal(resolved.workflow, false, "the file's value is the next readable one");
    assert.equal(resolved.maxActions, 20, "a non-positive cap is not a cap");
  });
});

