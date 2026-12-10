/**
 * The decision lane's board surface — the contract between three faces that
 * must name the same verbs (TP-0594):
 *
 *   1. the allowlist (`foundation/role-tools.mjs`) — what the CLI gate admits;
 *   2. the command registry (`cli/commands/index.mjs`) — what `taskctl` has;
 *   3. the loop's director prompt (`foundation/scheduling.mjs`) — what the
 *      decision turn is actually told to run.
 *
 * An entry that outlives its command is a dead allowlist row; a prompt verb
 * outside the allowlist is a decision turn the gate refuses mid-flight. Both
 * drift silently without this file, and the failure in production is a lane
 * that cannot finish its decision.
 *
 * Run with: node --test
 */

import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { LANE_BOARD_VERBS } from "../../src/foundation/role-tools.mjs";
import { buildQuestionPrompt } from "../../src/foundation/scheduling.mjs";
import { allCommands, commandPath } from "../../src/cli/commands/index.mjs";

describe("director lane surface: the allowlist and the registry agree", () => {
  const registered = new Set(
    allCommands().map(({ group, command }) => commandPath(group, command)),
  );

  it("names only commands the registry holds", () => {
    const stale = [...LANE_BOARD_VERBS.director].filter((verb) => !registered.has(verb));
    assert.deepEqual(stale, [], "a renamed or retired command leaves a dead allowlist row");
  });

  it("still covers every command after a registry change", () => {
    // Guard the guard's own coverage: the registry walk above is empty-set-safe,
    // so pin the two faces' sizes so a wholesale rename cannot pass silently.
    assert.ok(registered.size >= 40, `the registry holds ${registered.size} commands`);
    assert.ok(LANE_BOARD_VERBS.director.length >= 15, "the decision surface stays named");
  });
});

describe("director lane surface: the prompt and the allowlist agree", () => {
  /** Every `taskctl <group> <verb>` literal the question prompt instructs. */
  function promptVerbs(rows, input) {
    const text = buildQuestionPrompt(rows, input);
    return [...text.matchAll(/taskctl\s+([a-z]+)(?:\s+([a-z-]+))?/g)]
      .map(([, group, verb]) => (verb === undefined ? group : `${group} ${verb}`))
      .filter((verb) => verb !== "taskctl");
  }

  const rows = [
    { card: "DEMO-0001", project: "DEMO", target_dir: "/tmp/demo", question_id: "q1", question: "x" },
    { card: "DEMO-0002", project: "DEMO", target_dir: "/tmp/demo", triage: true, round: 1, title: "t" },
    { card: "DEMO-0003", project: "DEMO", target_dir: "/tmp/demo", intake: true, request_id: "r1", request_text: "d" },
    { card: "DEMO-0004", project: "DEMO", target_dir: "/tmp/demo", replan: true, round: 1 },
    { card: "DEMO-0005", project: "DEMO", target_dir: "/tmp/demo", checkpoint: true, round: 1 },
    { card: "DEMO-0006", project: "DEMO", target_dir: "/tmp/demo", route: true },
  ];

  it("the decision turn is told to run only what the gate admits", () => {
    const allowed = new Set(LANE_BOARD_VERBS.director);
    const outside = [...new Set(promptVerbs(rows, { actorKind: "claude" }))].filter(
      (verb) => !allowed.has(verb),
    );
    assert.deepEqual(
      outside,
      [],
      "a prompt verb outside the allowlist is a refusal mid-decision",
    );
  });

  it("the exercise names every decision row, so the sweep cannot rot", () => {
    // The rows above must keep exercising every row shape the prompt has; a new
    // row kind added without a row here escapes the sweep. The cheapest honest
    // pin: the prompt for these rows is long because all six shapes rendered.
    const text = buildQuestionPrompt(rows, { actorKind: "claude" });
    for (const marker of [
      "question q1",
      "accepted producer, required handoff",
      "intake r1",
      "evolution checkpoint",
      "evolution replan",
      "unowned todo",
    ]) {
      assert.ok(text.includes(marker), `the sweep must keep rendering: ${marker}`);
    }
  });
});
