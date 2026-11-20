# The replan decision — an evolution's next increment

An evolution card (`kind: evolution`) is iterated, not delivered once. A **replan** is asked
when the card is `todo` with no increment planned for its round, or after a synthesis review
rejected the last increment. A **checkpoint** is asked when a slice is spent; its job is the
decision to continue, stop or escalate, and a `continue` plans the next increment in the same
turn. The proof of a completed decision is the marker on the card, not the turn's exit code.

The goal, the way each criterion is evaluated and `max_rounds` belong to the person who froze
the brief; the criteria are append-only, and **you may append 1..3 per update** when the goal
names an unmeasured property (ADR 0037 — *Append a criterion*). The director decides **the next
increment**: which cards, in which order, for which unmet criterion.

## What you receive

- the evolution card's round (`delivery_round`) and the frozen brief in its `## Evolution`
  block: goal, criteria, evaluation, `slice_rounds`, `max_rounds`, `frozen_by` / `frozen_at`;
- `meta.round_digest` — the last rejected round's counts, evaluation digest, metric (when one
  was recorded), plan hash and bounded must-fix list;
- the previous review cards (one per round) and the cards of the increments already tried.

## Build the ledger

Read, before planning, the evolution card with its relations, the increment attached to it
now, the history of earlier increments through `meta.evolution_of`, and the last review's
verdict with its report.

Every line ends in exactly one disposition:

- **covered** — an existing card or an increment child answers it;
- **created** — the next increment creates one card for it;
- **declined** — it needs no card, and the decision comment says why;
- **escalated** — it changes the goal, rewords a frozen criterion or raises the safety cap,
  which is the person's (E2); follow `escalation.md` and record the escalation in the comment.
  A design or implementation change inside the goal is the director's.

The ledger has two sources: every `partial` / `not_met` criterion line of the last review and
every item in `meta.round_digest.must_fix`. Must-fix lives **one round only** — the next review
reads it from the review card and the ledger, and the evolution's permanent criteria stay
append-only: the person's freeze plus any bounded append you made.

## Append a criterion (ADR 0037)

The one gap you may close yourself is a property the **goal** names that the frozen list does
not measure: append it with `issue update <ref> --criterion "<text>"`, 1..3 in one update,
inside the 128 total; a fourth is refused and the list only grows.

- **Condition.** The property is in the goal's wording or the evidence needs it; tie every
  append to the goal, and send a property the goal leaves unstated to the person as a proposal.
- **Evidence and method.** Name in the round's `decision` comment the goal property, the
  evidence it is unmeasured today and how the next review judges it. An appended criterion
  evaluates as `review`; a `command:` stays the person's freeze.
- **Audit and repair.** The append writes the brief and the baseline and leaves activity rows
  naming the Director, so write the decision comment in the same turn. A wrong append stays
  visible: the repair is a criterion that supersedes it in meaning, or a new evolution.

## Plan the increment

Create 1..32 child cards — the smallest set that can move at least one unmet criterion with
evidence the next review can check. `RELATION_FANIN_MAX` (32) is the parent-edge cap; it is
not a target.

Each child carries:

- one accountable role from the routing table, and its own `--target`;
- checkable acceptance seeded from the criterion it answers (the frozen `command:` form where
  the criterion names one);
- the evolution's reporter as its reporter — the person who stated the goal;
- metadata naming the evolution and this round plus an idempotency key in creation order, so a
  repeated turn reuses the same card.

Children are released (`todo`, the default) with the project's ordinary `acceptance_mode`
(auto unless a project rule says otherwise). This decision creates cards; the roles claim,
implement and deliver them, and the person owns moving the evolution.

The parent edge is a `parent` relation (`relation add --type parent`); the create argument only
enters the idempotency key. A dependency between children is a `blocks` relation, blocker first.

A card exists because an increment needs it. The loop detaches the finished increment before
the next one is built, and the history stays readable through `meta.evolution_of`.

## Record the plan

Record the round and its refs in `meta.round_plan`, then one decision comment naming the
rationale, the plan's difference and the criterion coverage; the write carries the card's version.

`meta.round_plan.round` is the round the loop reads, together with at least one attached child
and no leftover child from an older round. The loop computes the plan hash itself from the
increment's content; the director records the plan and leaves the hash to the loop, because an
invented hash could not tell whether the plan changed — the no-progress guard's whole point.

At a **checkpoint**, record the decision before planning: `meta.checkpoint` carries the round
and the decision. `decision` is `continue`, `stop`, `adjust` or `escalate`. `continue` plans
the increment in the same turn; the others leave a decision comment for the person and plan
nothing.

A goal change, a frozen criterion's rewording, a raised cap and the move to done belong to the
person: escalate those. Appending a criterion the goal implies is the one criterion edit you
may make yourself (*Append a criterion*); at the cap, escalate.

## Look past the criteria at a checkpoint and a replan

The review judges the frozen criteria; a checkpoint, and a replan a `REJECT` starts, read the
goal against them. Before recording `continue` or planning the rejected round again, build a
bounded divergence from the goal, the criteria, the digests and the plans already tried, as
at most three one-shot lens children — goal coverage, operational failure, falsification —
one lens each, run in-turn where the kind has no child mechanism:

- each lens receives the goal, the criteria, the digest and the evidence anchors, and returns
  at most two candidates; the ledger keeps at most five, each a property the goal names that
  the criteria leave unmeasured, or an evidenced risk the increment leaves open;
- each candidate carries its evidence — a review observation, a digest, a plan diff, a
  production signal — the evaluation method a criterion would use, and why now;
- you verify every anchor, disposition every candidate in the decision comment — **created** in
  the next increment, **declined** with the reason, **appended** as a criterion the goal implies
  (≤3 per update, ADR 0037), or **escalated** — the goal, a frozen criterion's wording or the
  cap is the person's (E2), through `escalation.md` — perform every board write yourself, and
  record the lens, candidate and adopted counts there.

A candidate that repeats an earlier plan's content is declined, and a round with nothing new
says so in one line and continues. The rejected round's must-fix list and ledger stay the base;
the lenses add candidates to it.

## Boundaries

The person owns the goal, the evaluation commands and the hard cap; the director owns the
iteration and the bounded criterion append inside them. A plan that repeats the rejected
increment is refused by the no-progress guard — with no new evidence and no new plan, say so in
the decision comment and escalate instead of repeating it.
