/**
 * The lane gate — a restricted lane's board surface is its allowlist (TP-0594).
 *
 * The loop pins `TASKCTL_LANE` on a decision lane's session environment; the
 * CLI front door reads it and refuses every command outside the lane's
 * whitelist (`foundation/role-tools.mjs`) before any board contact. The gate
 * is the board's authority behind ADR 0023's prompt rule: the director
 * decides and releases, and a work verb from the decision lane is a refusal,
 * not a habit.
 *
 * The refusal legs run in-process with no board configured — proof the gate
 * answers before `connectBoard` — and the round-trip legs run the real
 * `taskctl` + `taskd` pair through the shared harness.
 */

import assert from "node:assert/strict";
import test, { after, describe, it } from "node:test";

import { run as runCliInProcess } from "../../src/cli/index.mjs";
import {
  baseEnv,
  cleanupTempDirs,
  dataOf,
  errorOf,
  withCli,
} from "./helpers/cli-harness.mjs";

after(cleanupTempDirs);

const LANE_ENV = { TASKCTL_LANE: "director" };

/** An in-process run with a lane pinned and no board anywhere. */
async function runWithLane(args, env = LANE_ENV) {
  let stdout = "";
  let stderr = "";
  const exit = await runCliInProcess(args, {
    stdout: (text) => {
      stdout += text;
    },
    stderr: (text) => {
      stderr += text;
    },
    env: { ...baseEnv(), ...env },
  });
  return { exit, stdout, stderr };
}

describe("cli/lane-gate — the refusal precedes the board", () => {
  it("refuses a work verb from the decision lane with LANE_VERB_FORBIDDEN", async () => {
    // No `--url`, no token, no data dir: the only honest exit is the gate's —
    // a board error here would mean the gate never ran.
    const { exit, stdout } = await runWithLane([
      "issue", "claim", "DEMO-0001", "--actor-kind", "claude", "--agent", "Director", "--json",
    ]);
    assert.notEqual(exit, 0, "the write is refused");
    const failure = JSON.parse(stdout);
    assert.equal(failure.error?.code, "LANE_VERB_FORBIDDEN");
    assert.equal(failure.error.details.lane, "director");
    assert.equal(failure.error.details.command, "issue claim");
  });

  it("refuses every command the whitelist leaves off, reads included", async () => {
    for (const args of [
      ["issue", "deliver", "DEMO-0001", "--actor-kind", "claude", "--json"],
      ["project", "map", "set", "demo", "--local-path", "/tmp/demo", "--actor-kind", "claude", "--json"],
      ["role", "sync", "--actor-kind", "claude", "--json"],
    ]) {
      const { exit, stdout } = await runWithLane(args);
      assert.notEqual(exit, 0, `${args.join(" ")} is refused`);
      assert.match(stdout, /LANE_VERB_FORBIDDEN/, `${args.join(" ")}: the lane code`);
    }
  });

  it("answers --help for a gated command without refusing", async () => {
    const { exit, stdout } = await runWithLane(["issue", "claim", "--help"]);
    assert.equal(exit, 0, "help is not a board write");
    assert.match(stdout, /issue claim/);
  });

  it("leaves an unpinned caller unrestricted", async () => {
    // The refusal above ran with the lane pinned and no board; the same argv
    // without the env reaches the board path (and fails there as CLI_IO, not
    // as the lane gate).
    const { exit, stderr } = await runWithLane(
      ["issue", "claim", "DEMO-0001", "--actor-kind", "claude", "--json"],
      {},
    );
    assert.notEqual(exit, 0);
    assert.doesNotMatch(stderr, /LANE_VERB_FORBIDDEN/, "no lane identity, no lane gate");
  });
});

describe("cli/lane-gate — the round trip on a live board", () => {
  it("the decision surface writes, the work verb refuses, the board shows it", async () => {
    await withCli(async ({ run }) => {
      run(["project", "create", "--id", "demo", "--name", "Demo", "--json"]);
      const lane = { env: LANE_ENV, actorKind: "claude", agent: "Director" };
      // The decision writes go through: the director files a card, names a
      // role and records the decision.
      const created = dataOf(
        run(
          ["issue", "create", "--project", "demo", "--title", "Decided work", "--json"],
          lane,
        ),
      );
      const ref = created.task.identifier;
      dataOf(run(["issue", "assign", ref, "--assignee", "Worker", "--json"], lane));
      const note = dataOf(
        run(["comment", "add", ref, "--kind", "note", "--file", "-", "--json"], {
          ...lane,
          input: "decision: file as worker work",
        }),
      );
      assert.equal(note.comment.kind, "note");

      // The work verb is refused and writes nothing: the card stays unclaimed.
      const refused = run(["issue", "claim", ref, "--json"], lane);
      assert.notEqual(refused.status, 0, "issue claim is refused from the decision lane");
      assert.equal(errorOf(refused).code, "LANE_VERB_FORBIDDEN");
      const after = dataOf(run(["issue", "get", ref, "--json"], lane));
      assert.equal(after.task.status, "todo", "the refused claim claimed nothing");
      assert.equal(after.task.claimed_by, null);

      // The same claim without the lane pin is the worker's ordinary path —
      // the card was routed to the Worker role, so the claim names its steal.
      const claimed = dataOf(
        run(
          ["issue", "claim", ref, "--allow-steal", "--reason", "routed work", "--json"],
          { actorKind: "claude", agent: "w1" },
        ),
      );
      assert.equal(claimed.task.status, "in_progress");
    });
  });
});
