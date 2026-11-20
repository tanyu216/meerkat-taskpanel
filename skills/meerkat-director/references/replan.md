# The replan decision — an evolution's next increment

An evolution card (`kind: evolution`) is iterated. A **replan** is asked when the card is
`todo` with no increment planned for its round, or after a synthesis review rejected the last
increment. A **checkpoint** is asked when a slice is spent; its job is the decision to continue,
stop, adjust or escalate, and a `continue` plans the next increment in the same turn.

The goal, the way each criterion is evaluated and `max_rounds` belong to the person who froze
the brief; the criteria are append-only, and **you may append 1..3 per update** when the goal
names an unmeasured property (ADR 0037 — *Append a criterion*). The director decides **the next
increment**: which cards, in which order, for which unmet criterion.

## What you receive

- the round (`delivery_round`) and the frozen `## Evolution` brief: goal, criteria, evaluation,
  `slice_rounds`, `max_rounds`, `frozen_by` / `frozen_at`;
- `meta.round_digest` — the last rejected round's counts, evaluation digest, metric, plan hash
  and bounded must-fix list.

## Build the ledger

Read: the evolution with relations, the current increment, earlier increments through
`meta.evolution_of`, and the last review's verdict and report.

Every line ends in exactly one disposition:

- **covered** — an existing card or an increment child answers it;
- **created** — the next increment creates one card for it;
- **declined** — it needs no card, and the decision comment says why;
- **escalated** — it changes the goal, rewords a frozen criterion, raises the safety cap or
  moves the card to done, which is the person's (E2); follow `escalation.md` and record the
  escalation in the comment. A design or implementation change inside the goal is the director's.

Two sources: every `partial` / `not_met` criterion line of the last review and every item in
`meta.round_digest.must_fix`. Must-fix lives **one round only** — the next review reads it from
the review card and the ledger; the permanent criteria stay the person's freeze plus any bounded
append.

## Append a criterion (ADR 0037)

The one gap you may close yourself is a property the **goal** names that the frozen list does
not measure: append it with `issue update <ref> --criterion "<text>"`, 1..3 in one update,
inside the 128 total; a fourth is refused and the list only grows. At the cap, escalate.

- **Condition.** Tie it to the goal's wording or the evidence; a goal-unstated property goes
  to the person as a proposal.
- **Evidence and method.** Name in the decision comment the goal property, the evidence it is
  unmeasured today and the review's evaluation method; an appended criterion evaluates as
  `review`, while a `command:` stays the person's freeze.
- **Audit and repair.** Write the decision comment in the same turn: the append writes the
  brief and the baseline and leaves activity rows naming the Director. A wrong append stays
  visible — the repair is a superseding criterion in meaning, or a new evolution.

## Plan the increment

Create 1..32 child cards — the smallest set that moves at least one unmet criterion with
evidence the next review can check. `RELATION_FANIN_MAX` (32) is the parent-edge cap, not a
target.

Each child carries one accountable role and its own `--target`; checkable acceptance seeded
from the criterion it answers (its frozen `command:` form where named); the evolution's reporter
as reporter; and metadata naming the evolution, this round and an idempotency key in creation
order.

Children are released (`todo`, the default) with the project's ordinary `acceptance_mode`
(auto unless a project rule says otherwise); the roles deliver them, and the person owns moving
the evolution.

The parent edge is a `parent` relation (`relation add --type parent`); the create argument only
enters the idempotency key. A dependency between children is a `blocks` relation, blocker first.

## Record the plan

Record the round and its refs in `meta.round_plan`, then one decision comment naming the
rationale, the plan's difference and the criterion coverage; the write carries the card's version.

`meta.round_plan.round` is the round the loop reads, with at least one attached child and no
leftover child from an older round. The loop computes the plan hash from the increment's
content; the director leaves it there — an invented hash could not tell whether the plan
changed, the no-progress guard's whole point.

At a **checkpoint**, record the decision before planning: `meta.checkpoint` carries the round
and the decision. `continue` plans the increment in the same turn; the others leave a decision
comment for the person and plan nothing.

## Look past the criteria at a checkpoint and a replan

The review judges the frozen criteria; a checkpoint, and a replan a `REJECT` starts, read the
goal against them. Before recording `continue` or planning the rejected round again, build a
bounded divergence from the goal, the criteria, the digests and the plans already tried, as
at most three one-shot lens children — goal coverage, operational failure, falsification —
one lens each, run in-turn where the kind has no child mechanism:

- each lens receives the goal, the criteria, the digest and the evidence anchors and returns
  at most two candidates; the ledger keeps at most five — a goal property the criteria leave
  unmeasured, or an evidenced risk the increment leaves open;
- each candidate carries its evidence — a review observation, a digest, a plan diff, a
  production signal — the evaluation method, and why now;
- you verify every anchor, disposition every candidate in the decision comment — **created**,
  **declined** with the reason, **appended** as a goal-implied criterion (≤3 per update,
  ADR 0037), or **escalated** (the goal, a frozen criterion's wording or the cap is the
  person's, E2, through `escalation.md`) — perform every board write yourself, and record the
  lens, candidate and adopted counts there.

A candidate repeating an earlier plan is declined; a round with nothing new says so in one line
and continues. The rejected round's must-fix list and ledger stay the base; the lenses add to
it.

## Boundaries

The director owns the iteration and the bounded append inside the person's goal, evaluation
commands and hard cap. The no-progress guard refuses a repeated plan — with no new evidence and
no new plan, say so in the decision comment and escalate.
