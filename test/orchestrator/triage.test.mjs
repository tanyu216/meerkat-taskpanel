/**
 * The director's triage decision: the prompt that consumes an accepted card's
 * required handoff and the marker-only completion rule.
 *
 * The producer is `done`, so a triage row must not be judged by the question
 * lane's "left in_progress" rule. The marker is the decision; a linked child is
 * only a hint for the doctor.
 *
 * Run with: node --test
 */

import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, it } from "node:test";

import { readTriageOutcome } from "../../src/orchestrator/board-port.mjs";
import { buildQuestionPrompt } from "../../src/foundation/scheduling.mjs";

const dirs = [];
function tempDir() {
  const dir = mkdtempSync(join(tmpdir(), "tp-triage-"));
  dirs.push(dir);
  return dir;
}
after(() => {
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
});

const noopLog = () => {};

function sentinel(dir, task) {
  const script = join(dir, "triage-cli.mjs");
  writeFileSync(
    script,
    `process.stdout.write(JSON.stringify({ ok: true, data: { task: ${JSON.stringify(task)} } }));`,
  );
  return script;
}

function optsFor(script) {
  return { cli: script, actorKind: "claude", agents: ["alice"], boardLimit: 50 };
}

describe("director triage: the prompt", () => {
  it("asks for the handoff, the idempotent children and the marker — not a release", () => {
    const prompt = buildQuestionPrompt(
      [
        {
          triage: true,
          card: "P-1",
          agent: "alice",
          round: 2,
          title: "design",
          project: "P",
          target_dir: "/tmp/project",
        },
      ],
      {
        actorKind: "claude",
        routing: "| Work shape | Accountable role |\n|---|---|\n| brief | Jobs |",
      },
    );

    assert.match(prompt, /You are the Director/);
    assert.match(prompt, /--agent Director --actor-kind claude/);
    assert.doesNotMatch(prompt, /--agent alice/);
    assert.match(prompt, /accepted producer, required handoff \(round 2\)/);
    assert.match(prompt, /docs\/agents\/epic-graphs\.md/, "the graph is read before card creation");
    assert.match(prompt, /adopt this producer as its matching stage/);
    assert.match(prompt, /--parent <epic> --target <stage-id>/, "the recipe's idempotency convention");
    assert.match(prompt, /Epic mode/, "the graph's epic mode is honored");
    assert.match(prompt, /When no graph\s+matches, keep the per-deliverable behavior below/);
    assert.equal(
      (prompt.match(/taskctl relation add/g) ?? []).length,
      1,
      "the prompt carries one edge command, not a second recipe",
    );
    assert.match(prompt, /handoff_of=P-1:r2/);
    assert.match(prompt, /loop-handoff\|P-1\|r2\|<n>/);
    assert.match(prompt, /taskctl issue create/);
    assert.match(prompt, /taskctl relation add/);
    assert.match(prompt, /handoff_consumed_round=2/);
    assert.match(prompt, /handoff_declined_round=2/);
    assert.match(prompt, /close-out ledger/, "the ledger is the close-out's input");
    assert.match(prompt, /leftovers/, "the report leftovers join the ledger");
    assert.match(prompt, /review observations/, "the round's review observations join the ledger");
    assert.match(prompt, /--review-of P-1/, "the review card that carries them is named");
    assert.match(prompt, /reuse, create, decline or escalate/, "every ledger item gets one disposition");
    assert.match(prompt, /--meta fixes=P-1/, "filed defect follow-ups join the deduplication check");
    assert.match(prompt, /docs\/agents\/decision-policy\.md/, "triage checks project decision policy for E1");
    assert.match(
      prompt,
      /expands scope is E1[\s\S]{0,140}create it when sure[\s\S]{0,120}unsure/i,
      "ADR 0038: scope expansion is created when sure and escalated when unsure or reserved by project policy",
    );
    assert.doesNotMatch(
      prompt,
      /escalate instead of creating it/i,
      "pre-ADR-0038 unconditional scope-expansion escalation is retired",
    );
    assert.match(prompt, /must not be reopened or moved/);
    assert.doesNotMatch(prompt, /status is not `in_progress`/);
    assert.doesNotMatch(prompt, /release the card to the queue/);
  });
});

describe("director triage: the marker is the completion", () => {
  it("settles on a numeric or string marker for this round", () => {
    for (const meta of [{ handoff_consumed_round: 2 }, { handoff_consumed_round: "2" }]) {
      const dir = tempDir();
      const result = readTriageOutcome(
        optsFor(sentinel(dir, {
          identifier: "P-1",
          status: "done",
          delivery_round: 2,
          meta,
        })),
        "P-1",
        2,
        noopLog,
      );
      assert.equal(result.ok, true);
      assert.equal(result.settled, true, JSON.stringify(meta));
      assert.equal(result.stale, false);
    }
  });

  it("settles when the marker carries the created refs after its round", () => {
    const dir = tempDir();
    const result = readTriageOutcome(
      optsFor(sentinel(dir, {
        identifier: "P-1",
        status: "done",
        delivery_round: 2,
        meta: { handoff_consumed_round: "2 (TP-0082)" },
      })),
      "P-1",
      2,
      noopLog,
    );
    assert.equal(result.ok, true);
    assert.equal(result.settled, true, "the prompt tells the director to record the refs in the value");
    assert.equal(result.consumed, true);
  });

  it("accepts a declined handoff as a decision", () => {
    for (const meta of [{ handoff_declined_round: "2" }, { handoff_declined_round: "2 — no follow-up" }]) {
      const dir = tempDir();
      const result = readTriageOutcome(
        optsFor(sentinel(dir, {
          identifier: "P-1",
          status: "done",
          delivery_round: 2,
          meta,
        })),
        "P-1",
        2,
        noopLog,
      );
      assert.equal(result.settled, true, JSON.stringify(meta));
      assert.equal(result.declined, true);
    }
  });

  it("does not settle without a marker, and does not count a child as proof", () => {
    const dir = tempDir();
    const result = readTriageOutcome(
      optsFor(sentinel(dir, {
        identifier: "P-1",
        status: "done",
        delivery_round: 2,
        meta: {},
      })),
      "P-1",
      2,
      noopLog,
    );
    assert.equal(result.settled, false);
    assert.equal(result.stale, false);
  });

  it("marks a producer that moved off done or past the round stale", () => {
    const dir = tempDir();
    const moved = readTriageOutcome(
      optsFor(sentinel(dir, { identifier: "P-1", status: "todo", delivery_round: 2, meta: {} })),
      "P-1",
      2,
      noopLog,
    );
    assert.equal(moved.stale, true);
    assert.equal(moved.settled, false);

    const later = readTriageOutcome(
      optsFor(sentinel(dir, {
        identifier: "P-1",
        status: "done",
        delivery_round: 3,
        meta: { handoff_consumed_round: "2" },
      })),
      "P-1",
      2,
      noopLog,
    );
    assert.equal(later.stale, true);
  });
});
