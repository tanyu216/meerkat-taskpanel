/**
 * The evolution's decision rows: how the loop proves a director settled one.
 *
 * A replan or checkpoint row is a decision row, so the question lane's "the card
 * is not `in_progress`" rule says nothing (ADR 0027 §6.2). The proof is on the
 * card: a planned round with a current increment, or a checkpoint decision for
 * the row's round. A turn that writes nothing must stay **unsettled** — that is
 * the whole retry path.
 *
 * Run with: node --test
 */

import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, it } from "node:test";

import { buildQuestionPrompt } from "../../src/foundation/scheduling.mjs";
import { readCheckpointOutcome, readReplanOutcome } from "../../src/orchestrator/runtime.mjs";

const dirs = [];
function tempDir() {
  const dir = mkdtempSync(join(tmpdir(), "tp-evolution-replan-"));
  dirs.push(dir);
  return dir;
}
after(() => {
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
});

const noopLog = () => {};

/**
 * A `taskctl` stand-in: `issue get` answers `task`, `issue list` answers
 * `tasks`. `argv` is what the loop actually passes, so the two reads are told
 * apart the way the real CLI is.
 */
function sentinel(dir, { task = {}, tasks = [] } = {}) {
  const script = join(dir, "replan-cli.mjs");
  writeFileSync(
    script,
    [
      "const args = process.argv.slice(2);",
      `const task = ${JSON.stringify(task)};`,
      `const tasks = ${JSON.stringify(tasks)};`,
      "const listing = args.includes('list');",
      "process.stdout.write(JSON.stringify({ ok: true, data: listing ? { tasks } : { task } }));",
    ].join("\n"),
  );
  return script;
}

function optsFor(script) {
  return { cli: script, actorKind: "claude", agents: ["alice"], boardLimit: 50 };
}

const child = (planRound, extra = {}) => ({
  id: `T-${planRound}-${extra.n ?? 0}`,
  identifier: `PROJ-00${planRound}${extra.n ?? 0}`,
  status: "todo",
  meta: planRound === null ? {} : { plan_round: String(planRound) },
});

describe("evolution replan: the increment is the proof", () => {
  it("stays unsettled when the director planned nothing", () => {
    const dir = tempDir();
    const result = readReplanOutcome(
      optsFor(sentinel(dir, { task: { status: "todo", delivery_round: 2, meta: {} } })),
      { card: "E-1", round: 2 },
      noopLog,
    );
    assert.equal(result.ok, true);
    assert.equal(result.settled, false);
    assert.equal(result.stale, false);
  });

  it("settles on a plan marker plus at least one current child", () => {
    const dir = tempDir();
    const result = readReplanOutcome(
      optsFor(
        sentinel(dir, {
          task: {
            status: "todo",
            delivery_round: 2,
            meta: { round_plan: JSON.stringify({ round: 2, refs: ["PROJ-0001"] }) },
          },
          tasks: [child(2)],
        }),
      ),
      { card: "E-1", round: 2 },
      noopLog,
    );
    assert.equal(result.ok, true);
    assert.equal(result.settled, true);
    assert.equal(result.children, 1);
  });

  it("reads the same marker as an object (a domain-written meta)", () => {
    const dir = tempDir();
    const result = readReplanOutcome(
      optsFor(
        sentinel(dir, {
          task: { status: "todo", delivery_round: 2, meta: { round_plan: { round: 2 } } },
          tasks: [child(2)],
        }),
      ),
      { card: "E-1", round: 2 },
      noopLog,
    );
    assert.equal(result.settled, true);
  });

  it("stays unsettled while a child from an older round is still attached", () => {
    const dir = tempDir();
    const result = readReplanOutcome(
      optsFor(
        sentinel(dir, {
          task: {
            status: "todo",
            delivery_round: 3,
            meta: { round_plan: JSON.stringify({ round: 3 }) },
          },
          tasks: [child(3), child(2, { n: 1 })],
        }),
      ),
      { card: "E-1", round: 3 },
      noopLog,
    );
    assert.equal(result.settled, false, "the finished increment was not detached before planning");
  });

  it("marks a row stale when the card already moved past its round", () => {
    const dir = tempDir();
    const result = readReplanOutcome(
      optsFor(
        sentinel(dir, {
          task: {
            status: "todo",
            delivery_round: 3,
            meta: { round_plan: JSON.stringify({ round: 3 }) },
          },
          tasks: [child(3)],
        }),
      ),
      { card: "E-1", round: 2 },
      noopLog,
    );
    assert.equal(result.ok, true);
    assert.equal(result.settled, false);
    assert.equal(result.stale, true, "a newer delivery owns the decision");
  });

  it("survives a failed read without throwing", () => {
    const dir = tempDir();
    const script = join(dir, "broken-cli.mjs");
    writeFileSync(script, "process.stdout.write('not json'); process.exit(1);");
    const result = readReplanOutcome(optsFor(script), { card: "E-1", round: 1 }, noopLog);
    assert.equal(result.ok, false);
    assert.match(result.error, /./);
  });
});

describe("evolution checkpoint: the decision marker is the proof", () => {
  it("settles only on a decision for this round", () => {
    const dir = tempDir();
    const settled = readCheckpointOutcome(
      optsFor(
        sentinel(dir, {
          task: {
            status: "todo",
            delivery_round: 12,
            meta: { checkpoint: JSON.stringify({ round: 12, decision: "continue" }) },
          },
        }),
      ),
      { card: "E-1", round: 12 },
      noopLog,
    );
    assert.equal(settled.ok, true);
    assert.equal(settled.settled, true);
    assert.equal(settled.decision, "continue");

    const undecided = readCheckpointOutcome(
      optsFor(
        sentinel(dir, {
          task: {
            status: "todo",
            delivery_round: 12,
            meta: { checkpoint: JSON.stringify({ round: 12 }) },
          },
        }),
      ),
      { card: "E-1", round: 12 },
      noopLog,
    );
    assert.equal(undecided.settled, false, "a marker with no decision is not a decision");

    // A typo is not one of the four decisions: it must not settle the row, or
    // the phase would read it as `continue` and the director's intent would be
    // silently discarded.
    const unknown = readCheckpointOutcome(
      optsFor(
        sentinel(dir, {
          task: {
            status: "todo",
            delivery_round: 12,
            meta: { checkpoint: JSON.stringify({ round: 12, decision: "stopp" }) },
          },
        }),
      ),
      { card: "E-1", round: 12 },
      noopLog,
    );
    assert.equal(unknown.ok, true);
    assert.equal(unknown.settled, false, "an unknown decision does not settle the row");
    assert.equal(unknown.decision, null);
    assert.equal(unknown.invalid, true);

    const otherRound = readCheckpointOutcome(
      optsFor(
        sentinel(dir, {
          task: {
            status: "todo",
            delivery_round: 12,
            meta: { checkpoint: JSON.stringify({ round: 6, decision: "continue" }) },
          },
        }),
      ),
      { card: "E-1", round: 12 },
      noopLog,
    );
    assert.equal(otherRound.settled, false, "another round's decision does not settle this row");
  });

  it("stays unsettled, not stale, when the card is still at the row's round", () => {
    const dir = tempDir();
    const result = readCheckpointOutcome(
      optsFor(sentinel(dir, { task: { status: "todo", delivery_round: 4, meta: {} } })),
      { card: "E-1", round: 4 },
      noopLog,
    );
    assert.equal(result.settled, false);
    assert.equal(result.stale, false);
    assert.equal(result.decision, null);
  });
});

describe("evolution replan: the director prompt", () => {
  it("names the increment, the parent edge and the round marker — never a placeholder", () => {
    const prompt = buildQuestionPrompt(
      [
        {
          replan: true,
          card: "E-1",
          agent: "alice",
          round: 2,
          project: "P",
          target_dir: "/tmp/project",
        },
      ],
      { actorKind: "claude" },
    );
    assert.match(prompt, /--agent Director --actor-kind claude/);
    assert.match(prompt, /evolution replan \(round 2\)/);
    assert.match(prompt, /issue get E-1 .*--include relations --include reports/);
    assert.match(prompt, /taskctl issue list --parent E-1/);
    assert.match(prompt, /meta\.round_digest/);
    assert.match(prompt, /must-fix/);
    assert.match(prompt, /--meta evolution_of=E-1 --meta plan_round=2/);
    assert.match(prompt, /--idem "evolution\|E-1\|r2\|<n>"/);
    assert.match(prompt, /taskctl relation add E-1 --type parent --target <child>/, "the edge, not --parent");
    assert.match(prompt, /round_plan=\{"round":2/);
    assert.match(prompt, /Never append must-fix to the card's acceptance/);
    assert.match(prompt, /never create placeholder cards/, "the loop expects no placeholder card");
  });

  it("renders the decision packet above the decision lines, and keeps the reads", () => {
    const prompt = buildQuestionPrompt(
      [
        {
          replan: true,
          card: "E-1",
          agent: "alice",
          round: 2,
          project: "P",
          target_dir: "/tmp/project",
          decision_packet: {
            version: 1,
            round: 2,
            max_rounds: 12,
            slice_rounds: 4,
            checkpoint_round: 1,
            digest: {
              round: 1,
              met: 1,
              partial: 1,
              not_met: 2,
              metric: 0.5,
              plan_hash: "abc123",
              must_fix: ["tighten two"],
            },
            increment: [{ ref: "PROJ-0001", status: "done" }],
            plan_refs: ["PROJ-0009"],
            last_review: { round: 1, verdict: "REJECT" },
          },
        },
      ],
      { actorKind: "claude" },
    );
    assert.match(prompt, /Decision packet \(snapshot taken when this row was queued/);
    assert.match(prompt, /round 2\/12, slice 4, checkpoint round 1/);
    assert.match(prompt, /must-fix: tighten two/);
    assert.match(prompt, /increment: PROJ-0001 done/);
    assert.match(prompt, /previous plan: PROJ-0009/);
    assert.match(prompt, /last review: r1 REJECT/);
    assert.ok(
      prompt.indexOf("Decision packet (") < prompt.indexOf("The evolution card is"),
      "the snapshot comes before the instructions it supports",
    );
    // The packet is a snapshot: the row's own reads stay the truth and the
    // fallback, so they are not replaced by it.
    assert.match(prompt, /taskctl issue get E-1 .*--include relations --include reports/);
    assert.match(prompt, /taskctl issue list --parent E-1/);
    assert.match(prompt, /meta\.round_digest/);
  });

  it("renders a checkpoint row's packet too", () => {
    const prompt = buildQuestionPrompt(
      [
        {
          checkpoint: true,
          card: "E-2",
          agent: "alice",
          round: 13,
          project: "P",
          target_dir: "/tmp/project",
          decision_packet: {
            round: 13,
            max_rounds: 30,
            slice_rounds: 12,
            checkpoint_round: 12,
            digest: null,
            increment: [],
            plan_refs: [],
            last_review: null,
          },
        },
      ],
      { actorKind: "claude" },
    );
    assert.match(prompt, /evolution checkpoint \(round 13\)/);
    assert.match(prompt, /Decision packet \(snapshot/);
    assert.match(prompt, /round 13\/30, slice 12, checkpoint round 12/);
  });

  it("ignores a malformed packet instead of failing the turn", () => {
    for (const decision_packet of [{ round: "nope" }, "junk", 42, null]) {
      const prompt = buildQuestionPrompt(
        [
          {
            replan: true,
            card: "E-3",
            agent: "alice",
            round: 2,
            project: "P",
            target_dir: "/tmp/project",
            decision_packet,
          },
        ],
        { actorKind: "claude" },
      );
      assert.doesNotMatch(prompt, /Decision packet \(snapshot/, `${JSON.stringify(decision_packet)}`);
      assert.match(prompt, /taskctl issue list --parent E-3/, "the fallback reads stay");
    }
  });

  it("asks a checkpoint row for its decision before the next slice", () => {
    const prompt = buildQuestionPrompt(
      [
        {
          checkpoint: true,
          card: "E-1",
          agent: "alice",
          round: 13,
          project: "P",
          target_dir: "/tmp/project",
        },
      ],
      { actorKind: "claude" },
    );
    assert.match(prompt, /evolution checkpoint \(round 13\)/);
    assert.match(prompt, /checkpoint=\{"round":13,"decision":"continue"/);
    assert.match(prompt, /continue \| stop \| adjust \| escalate/);
    assert.match(prompt, /never edit the goal, reword a\s+criterion or change max_rounds/);
    assert.match(prompt, /1\.\.3 criterion append is the exception/, "the bounded append is named");
  });

  for (const [name, row] of [
    ["replan", { replan: true, round: 2 }],
    ["checkpoint", { checkpoint: true, round: 13 }],
  ]) {
    it(`grants at most three one-shot lenses on a ${name} row`, () => {
      const prompt = buildQuestionPrompt(
        [{ ...row, card: "E-1", agent: "alice", project: "P", target_dir: "/tmp/project" }],
        { actorKind: "claude" },
      );
      assert.match(prompt, /start nothing for this row/);
      assert.match(prompt, /Bounded delegation \(this row only\)/);
      assert.match(prompt, /at most three one-shot subagents, one lens\s+each/);
      assert.match(prompt, /goal coverage, operational failure, falsification/);
      assert.match(prompt, /at most two\s+candidates/);
      assert.match(prompt, /\{candidate, evidence anchor, evaluation method, why now\}/);
      assert.match(prompt, /Verify every\s+anchor/, "the parent checks the evidence");
      assert.match(prompt, /disposition every candidate in the decision comment/);
      assert.match(prompt, /perform every board write/);
      assert.match(prompt, /lens, candidate and adopted counts/);
      assert.match(prompt, /runs each lens in-turn/, "the no-subagent fallback");
    });
  }

  it("keeps the delegation grant off every other row kind", () => {
    const prompt = buildQuestionPrompt(
      [
        {
          card: "T-1",
          agent: "alice",
          project: "P",
          target_dir: "/tmp/project",
          question_id: "q-1",
          question: "Which option?",
          asked_at: "2026-01-01T00:00:00Z",
        },
        { route: true, card: "T-2", project: "P", target_dir: "/tmp/project" },
        { triage: true, card: "T-3", project: "P", target_dir: "/tmp/project", round: 1 },
        {
          intake: true,
          request_id: "r-1",
          project: "P",
          target_dir: "/tmp/project",
          request_text: "Build it",
        },
      ],
      { actorKind: "claude" },
    );
    assert.doesNotMatch(prompt, /Bounded delegation/, "question, route, triage and intake start nothing");
    for (const row of ["question q-1", "unowned todo", "intake r-1", "accepted producer"]) {
      assert.match(prompt, new RegExp(row));
    }
    assert.equal(
      (prompt.match(/start nothing for this row/g) ?? []).length,
      1,
      "the boundary is stated once in the shared header",
    );
  });
});
