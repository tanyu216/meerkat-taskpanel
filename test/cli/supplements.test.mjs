/**
 * Run steering CLI surface (`taskctl steer`, `taskctl supplement list|get|receipt`).
 */

import assert from "node:assert/strict";
import { after, describe, it } from "node:test";

import {
  AGENT_TURN_ENV,
  BOARD_ACTOR_ID,
  HUMAN_KIND,
  SYSTEM_KIND,
} from "../../src/foundation/constants.mjs";
import { ERROR_CODE } from "../../src/foundation/errors.mjs";
import { COMMANDS as SUPPLEMENT_COMMANDS, TOP_LEVEL_COMMANDS as STEER_COMMANDS } from "../../src/cli/commands/supplement.mjs";
import { cleanupTempDirs, dataOf, errorOf, withCli } from "./helpers/cli-harness.mjs";

after(cleanupTempDirs);

async function setupRunningCard(fn) {
  return withCli(async (ctx) => {
    ctx.run(["project", "create", "--id", "TP", "--name", "TaskPanel", "--json"]);
    const created = dataOf(
      ctx.run([
        "issue",
        "create",
        "--project",
        "TP",
        "--title",
        "Steerable CLI card",
        "--assignee",
        "Developer",
        "--as-human",
        "--json",
      ]),
    );
    const ref = created.task.identifier;
    dataOf(
      ctx.run([
        "issue",
        "claim",
        ref,
        "--agent",
        "Developer",
        "--actor-kind",
        "claude",
        "--json",
      ]),
    );
    const sess = dataOf(
      ctx.run([
        "session",
        "set",
        ref,
        "--seg",
        "worker",
        "--owner",
        "Developer",
        "--owner-kind",
        "claude",
        "--pid",
        String(process.pid),
        "--meta",
        "can_supplement=true",
        "--agent",
        BOARD_ACTOR_ID,
        "--actor-kind",
        SYSTEM_KIND,
        "--json",
      ]),
    );
    return fn({ ...ctx, ref, session: sess.session });
  });
}

describe("cli/supplements — steer & supplement commands", () => {
  it("blocks taskctl steer locally when MEERKAT_TASKPANEL_AGENT_TURN=1 even with --as-human", async () => {
    await setupRunningCard(async ({ run, ref }) => {
      const blocked = run(["steer", ref, "self-steer", "--as-human", "--json"], {
        env: { [AGENT_TURN_ENV]: "1" },
      });
      assert.equal(blocked.status, 3);
      assert.equal(errorOf(blocked).code, ERROR_CODE.SUPPLEMENT_SELF_STEER_FORBIDDEN);
    });
  });

  it("blocks taskctl steer with --agent or without --as-human/--as-director", async () => {
    await setupRunningCard(async ({ run, ref }) => {
      const withAgent = run([
        "steer",
        ref,
        "from agent",
        "--agent",
        "Developer",
        "--actor-kind",
        "claude",
        "--json",
      ]);
      assert.equal(withAgent.status, 3);
      assert.equal(errorOf(withAgent).code, ERROR_CODE.SUPPLEMENT_SELF_STEER_FORBIDDEN);

      const withAgentAndHuman = run([
        "steer",
        ref,
        "sneaky",
        "--as-human",
        "--agent",
        "Developer",
        "--json",
      ]);
      assert.equal(withAgentAndHuman.status, 3);
      assert.equal(errorOf(withAgentAndHuman).code, ERROR_CODE.SUPPLEMENT_SELF_STEER_FORBIDDEN);
    });
  });

  it("steers as human & director, lists, gets, and records Board receipts", async () => {
    await setupRunningCard(async ({ run, ref, session }) => {
      const h = dataOf(
        run(["steer", ref, "Focus on unit tests", "--as-human", "--idem", "cli-1", "--json"]),
      );
      assert.equal(h.supplement.seq, 1);
      assert.equal(h.run_cap.used, 1);

      const d = dataOf(
        run(["steer", ref, "Director: check migration parity", "--as-director", "--json"]),
      );
      assert.equal(d.supplement.seq, 2);
      assert.equal(d.supplement.author_kind, SYSTEM_KIND);

      const listed = dataOf(run(["supplement", "list", ref, "--as-human", "--json"]));
      assert.equal(listed.supplements.length, 2);
      assert.equal(listed.active_run.session_id, session.id);
      assert.equal(listed.active_run.used, 2);

      const got = dataOf(run(["supplement", "get", h.supplement.id, "--as-human", "--json"]));
      assert.equal(got.supplement.body, "Focus on unit tests");

      const rec = dataOf(
        run([
          "supplement",
          "receipt",
          h.supplement.id,
          "--status",
          "delivered",
          "--dispatch-gen",
          String(session.dispatch_gen),
          "--agent",
          BOARD_ACTOR_ID,
          "--actor-kind",
          SYSTEM_KIND,
          "--json",
        ]),
      );
      assert.equal(rec.supplement.status, "delivered");
      assert.equal(rec.supplement.attempts, 1);

      const noAttempt = dataOf(
        run([
          "supplement",
          "receipt",
          d.supplement.id,
          "--status",
          "failed",
          "--dispatch-gen",
          String(session.dispatch_gen),
          "--reason",
          "run_ended",
          "--no-attempt",
          "--agent",
          BOARD_ACTOR_ID,
          "--actor-kind",
          SYSTEM_KIND,
          "--json",
        ]),
      );
      assert.equal(noAttempt.supplement.status, "failed");
      assert.equal(noAttempt.supplement.attempts, 0);
    });
  });

  it("covers supplement CLI unit branches (conflict flags, actor guards, human rendering)", async () => {
    const steer = STEER_COMMANDS[0];
    const listCmd = SUPPLEMENT_COMMANDS.find((c) => c.name === "list");
    const getCmd = SUPPLEMENT_COMMANDS.find((c) => c.name === "get");
    const receiptCmd = SUPPLEMENT_COMMANDS.find((c) => c.name === "receipt");

    await assert.rejects(
      () => steer.run({ env: { [AGENT_TURN_ENV]: "1" }, flags: { asHuman: true }, args: { ref: "TP-1", message: "x" } }),
      (err) => err.code === ERROR_CODE.SUPPLEMENT_SELF_STEER_FORBIDDEN,
    );
    await assert.rejects(
      () => steer.run({ env: {}, flags: { asHuman: true, asDirector: true }, args: { ref: "TP-1", message: "x" } }),
      (err) => err.code === ERROR_CODE.CLI_USAGE,
    );
    await assert.rejects(
      () => steer.run({ env: {}, flags: { asHuman: true, agent: "Developer" }, args: { ref: "TP-1", message: "x" } }),
      (err) => err.code === ERROR_CODE.SUPPLEMENT_SELF_STEER_FORBIDDEN,
    );
    await assert.rejects(
      () => steer.run({ env: {}, flags: {}, actor: { kind: "claude", id: "Developer" }, args: { ref: "TP-1", message: "x" } }),
      (err) => err.code === ERROR_CODE.SUPPLEMENT_SELF_STEER_FORBIDDEN,
    );
    await assert.rejects(
      () => steer.run({ env: {}, flags: {}, actor: { kind: HUMAN_KIND, id: "Terry" }, args: { ref: "TP-1", message: "x" } }),
      (err) => err.code === ERROR_CODE.CLI_USAGE,
    );

    const longBody = "a".repeat(80);
    const emptyList = await listCmd.run({
      args: { ref: "TP-1" },
      flags: {},
      client: { get: async () => ({ supplements: [], active_run: null }) },
    });
    assert.equal(emptyList.human, "no supplements");

    const fullList = await listCmd.run({
      args: { ref: "TP-1" },
      flags: { session: "s1", dispatchGen: 1, status: "pending", limit: 10 },
      client: {
        get: async () => ({
          supplements: [
            { seq: 1, status: "pending", attempts: 0, failure_reason: null, author_id: "Terry", author_kind: HUMAN_KIND, body: longBody },
            { seq: 2, status: "failed", failure_reason: "timeout", author: { display_name: "Director" }, author_kind: SYSTEM_KIND, body: "short" },
          ],
          active_run: null,
        }),
      },
    });
    assert.ok(fullList.human.includes("..."));
    assert.ok(fullList.human.includes("timeout"));

    const got = await getCmd.run({
      args: { id: "sup-1" },
      flags: {},
      client: { get: async () => ({ supplement: { id: "sup-1", seq: 1, status: "pending", body: "hi" } }) },
    });
    assert.ok(got.human.includes("sup-1"));

    let postedBody = null;
    const rec = await receiptCmd.run({
      args: { id: "sup-1" },
      flags: { status: "failed", dispatchGen: 1, reason: "timeout", error: "late", noAttempt: true },
      client: {
        post: async (_path, body) => {
          postedBody = body;
          return { supplement: { id: "sup-1", status: "failed", attempts: 0 } };
        },
      },
    });
    assert.deepEqual(postedBody, { status: "failed", dispatch_gen: 1, reason: "timeout", error: "late", attempted: false });
    assert.ok(rec.human.includes("status=failed"));
  });
});
