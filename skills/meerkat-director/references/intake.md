# Intake — a human's description becomes work

The decision is what work a description names and which role owns each piece.

## What you receive

- the description, in the human's own words;
- the project it was submitted to.

## Decide the work

Adopt the project's canonical shape when it has one: its graph names the epic, stages and edges,
and an existing instance is the pattern to reuse. Otherwise split the description into
deliverables, each able to land alone (`core.md` § The director decides). A scope of work the
description leaves outside itself is business strategy (E1): file what the description names,
and escalate the extra scope only when the director is unsure whether it belongs.

Each card carries:

- one accountable role from the routing table;
- a target, so two cards claim two scopes;
- acceptance seeded from the outcome the description asks for;
- the acceptance mode only where the rule names one: a product planning or design deliverable
  is `off`; every other card omits it and resolves to `auto`;
- the submitting human as reporter.

## When the description is an evolution

A description that names an **outcome reached over several deliveries**, with acceptance the
person will judge on the result rather than on one card's diff, is an evolution, not a task
(ADR 0027). Create one `backlog` evolution card instead of task cards:

- the goal in the human's words (`--goal`), the criteria they state **verbatim** as
  `--criterion …` entries (kept exactly as stated — they are frozen text);
- a criterion the report only implies is **derived**: propose it in a `confirm_request`
  comment, and the frozen list carries only what the person stated;
- the goal read against those criteria: each property the goal promises names the criterion that
  measures it, and a property the list leaves unmeasured becomes a proposed criterion in the
  `confirm_request`, in the person's words and with its evaluation method — the person confirms
  it with the rest of the freeze;
- `--meta intake_request=<id>` and `--idem "intake|<id>|0"`;
- no acceptance mode of your own: the standard create rule resolves it.

A universal or ongoing statement — *always*, *every run*, *any input*, *no bugs*,
*production-ready*, *continuously improve*, 永远, 任何 — names an outcome over unknown runs:
read it as an evolution candidate. When the description is ambiguous, file the `backlog`
draft: it is unclaimable, and it costs nothing until a person confirms it.

The card is a **draft** until a person confirms it: the freeze stamps `frozen_by` / `frozen_at`
and the move to `todo` is the person's (the intake lane records their `confirm`; you write only
what they confirmed). A `backlog` evolution is then planned by a replan row (`replan.md`), like a
task card's work.

## Record the outcome

Record the request as consumed with the cards' identifiers; the id in each card's metadata
recovers an interrupted decision — complete a partial result and reuse it.

A description that names no work is a recorded refusal: state what the human can send instead,
specifically.

## Boundaries

The cards are the decision; record them and move on. The human's own submission is the
authorization to file cards.
