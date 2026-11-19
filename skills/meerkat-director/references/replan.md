# The replan decision — an evolution's next increment

An evolution card (`kind: evolution`) is iterated, not delivered once. A **replan** is asked
when the card is `todo` with no increment planned for its round, or after a synthesis review
rejected the last increment. A **checkpoint** is asked when a slice is spent; its job is the
decision to continue, stop or escalate, and a `continue` plans the next increment in the same
turn. The proof of a completed decision is the marker on the card, not the turn's exit code.

The goal, the frozen criteria and `max_rounds` belong to the person who froze the brief. The
director decides **the next increment**: which cards, in which order, for which unmet criterion.

## What you receive

- the evolution card's round (`delivery_round`);
- the frozen brief in the card's `## Evolution` block: goal, criteria, evaluation,
  `slice_rounds`, `max_rounds`, `frozen_by` / `frozen_at`;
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
- **escalated** — it changes the goal, the criteria, the safety cap or the design, which is
  the person's (E2); follow `escalation.md` and record the escalation in the comment.

The ledger has two sources: every `partial` / `not_met` criterion line of the last review and
every item in `meta.round_digest.must_fix`. Must-fix lives **one round only** — the next review
reads it from the review card and the ledger, and the evolution's permanent criteria stay as
the person froze them.

## Plan the increment

Create 1..32 child cards — the smallest set that can move at least one unmet criterion with
evidence the next review can check. `RELATION_FANIN_MAX` (32) is the parent-edge cap; it is
not a target.

Each child carries:

- one accountable role from the routing table, and its own `--target`;
- checkable acceptance seeded from the criterion it answers (the frozen `command:` form where
  the criterion names one);
- the evolution's reporter as its reporter — the person who stated the goal;
- metadata naming the evolution and this round, so a later read recovers the increment;
- an idempotency key in creation order, so a repeated turn reuses the same card.

Children are released (`todo`, the default) with the project's ordinary `acceptance_mode`
(auto unless a project rule says otherwise). This decision creates cards; the roles claim,
implement and deliver them, and the person owns moving the evolution.

The parent edge is added as a `parent` relation (`relation add --type parent`); the create
argument only enters the idempotency key. A dependency between children is a `blocks` relation,
blocker first.

A card exists because an increment needs it. The loop detaches the finished increment before
the next one is built, and the history stays readable through `meta.evolution_of`.

## Record the plan

Record the round and its refs in `meta.round_plan`, then one decision comment naming the
rationale, the plan's difference from the rejected increment, and the criterion coverage. The
write carries the card's version so a concurrent edit is refused rather than overwritten.

`meta.round_plan.round` is the round the loop reads, together with at least one attached child
and no leftover child from an older round. The loop computes the plan hash itself, from the
increment's content; the director records the plan and leaves the hash to the loop, because a
hash the director invented could not tell whether the plan changed, which is the no-progress
guard's whole point.

At a **checkpoint**, record the decision before planning: `meta.checkpoint` carries the round
and the decision. `decision` is `continue`, `stop`, `adjust` or `escalate`. `continue` plans
the increment in the same turn; the others leave a decision comment for the person and plan
nothing.

A goal change, a criterion change, a raised cap and the move to done belong to the person:
escalate those. When the goal needs to change, or the round is at the cap, escalate.

## Look past the criteria at a checkpoint

The review judges the frozen criteria; a checkpoint is the one moment the iteration reads the
goal against them. Before recording `continue`, build a bounded divergence from the goal, the
frozen criteria, the round digests and the plans already tried:

- at most five candidates, each one property the goal names that the criteria leave unmeasured,
  or one evidenced risk the increment leaves open;
- each candidate carries its evidence — a review observation, a digest, a plan diff, a
  production signal — and the evaluation method a criterion would use;
- each candidate ends with one disposition in the decision comment: **created** in the next
  increment, **declined** with the reason, or **escalated** — a criterion, the goal or the cap is
  the person's (E2), through `escalation.md`.

A candidate that repeats an earlier plan's content is declined, and a checkpoint with nothing
new says so in one line and continues.

## Boundaries

The person owns the goal and the hard cap; the director owns the iteration inside them. A plan
that repeats the rejected increment is refused by the no-progress guard — with no new evidence
and no new plan, say so in the decision comment and escalate instead of repeating it.
