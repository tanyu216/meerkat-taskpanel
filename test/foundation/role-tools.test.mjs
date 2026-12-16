/**
 * The lane → tool surface: one source for the session adapters and the installer.
 *
 * The director and reviewer lanes may not write. Every other lane passes no tool
 * list at all.
 *
 * Run with: node --test
 */

import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
  LANE_BOARD_VERBS,
  READ_ONLY_DENIED_TOOLS,
  READ_ONLY_LANES,
  isReadOnlyLane,
  laneBoardVerbs,
  nativeAgentToolLines,
  readOnlyDeniedTools,
} from "../../src/foundation/role-tools.mjs";

describe("lane tool surface", () => {
  it("pins the read-only lanes and their denied tools per kind", () => {
    assert.deepEqual(READ_ONLY_LANES, ["director", "reviewer"]);
    assert.deepEqual(READ_ONLY_DENIED_TOOLS, {
      claude: "Edit,Write,NotebookEdit",
      pi: "edit,write",
    });

    for (const lane of ["director", "reviewer"]) {
      assert.equal(isReadOnlyLane(lane), true);
      assert.equal(readOnlyDeniedTools(lane, "claude"), "Edit,Write,NotebookEdit");
      assert.equal(readOnlyDeniedTools(lane, "pi"), "edit,write");
    }
  });

  it("carries no restriction for the full lanes", () => {
    for (const lane of ["worker", "mystery", undefined]) {
      assert.equal(isReadOnlyLane(lane), false);
      assert.equal(readOnlyDeniedTools(lane, "claude"), null);
      assert.deepEqual(nativeAgentToolLines(lane, "claude"), []);
      assert.deepEqual(nativeAgentToolLines(lane, "pi"), []);
    }
  });

  it("renders a read-only lane's native frontmatter line per kind", () => {
    for (const lane of ["director", "reviewer"]) {
      assert.deepEqual(nativeAgentToolLines(lane, "claude"), [
        "disallowedTools: Edit,Write,NotebookEdit",
      ]);
      assert.deepEqual(nativeAgentToolLines(lane, "pi"), ["excludeTools: edit,write"]);
    }
  });

  it("returns nothing for a kind with no native tool surface", () => {
    assert.deepEqual(nativeAgentToolLines("reviewer", "codex"), []);
    assert.deepEqual(nativeAgentToolLines("director", "codex"), []);
    assert.equal(readOnlyDeniedTools("director", "codex"), null);
  });
});

describe("lane board surface", () => {
  it("is keyed by lane and carries only the decision lane today", () => {
    assert.deepEqual(Object.keys(LANE_BOARD_VERBS), ["director"]);
    assert.equal(laneBoardVerbs("director"), LANE_BOARD_VERBS.director);
  });

  it("gates nothing for the lanes without a board surface", () => {
    // A missing entry is an unrestricted lane — the worker's surface is the whole
    // board, and a human terminal never carries the lane env at all.
    for (const lane of ["worker", "reviewer", "mystery", undefined, ""]) {
      assert.equal(laneBoardVerbs(lane), null, `${lane}: no gate`);
    }
  });

  it("is the decision whitelist: the decisions' reads and writes, nothing else", () => {
    // The audit's result (TP-0594): every command the loop's question prompt and
    // the director skill name, and none of the work verbs. Frozen so a new
    // command cannot join by drift.
    assert.deepEqual([...LANE_BOARD_VERBS.director].sort(), [
      // reads — the decision's facts
      "comment list",
      "intake get",
      "intake list",
      "issue get",
      "issue list",
      "project dir",
      "relation list",
      "role list",
      "supplement get",
      "supplement list",
      // writes — the decision and the release
      "comment add",
      "intake complete",
      "intake fail",
      "issue assign",
      "issue create",
      "issue meta",
      "issue move",
      "issue update",
      "relation add",
      "steer",
    ].sort());
  });

  it("keeps the work verbs off the decision surface", () => {
    const surface = LANE_BOARD_VERBS.director;
    for (const verb of [
      "issue claim",
      "issue deliver",
      "issue heartbeat",
      "issue wait",
      "issue archive",
      "issue reopen",
      "issue reconcile",
      "attachment add",
      "project map",
      "role sync",
      "worktree create",
      "session set",
      "report template",
      "export md",
    ]) {
      assert.equal(surface.includes(verb), false, `${verb} is not a decision verb`);
    }
  });
});
