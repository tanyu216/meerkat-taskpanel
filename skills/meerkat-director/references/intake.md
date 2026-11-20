# Intake — a human's description becomes work

A human submits a description instead of a filled form. The matter is a decision:
what work does this description name, and which role owns each piece?

## What you receive

- the description, in the human's own words;
- the project it was submitted to;
- the submitting human, who is the reporter of every card you file.

## Decide the work

Adopt the project's canonical shape when it has one: its graph document names the
epic, the stages and the edges, and an existing instance is the pattern to reuse.
Otherwise split the description into one or more **deliverables** — each one thing
a role can land alone and leave the tree coherent. A scope of work the description
leaves outside itself is business strategy (E1): file what the description names, and escalate
the extra scope only when the director is unsure whether it belongs.

Each card carries:

- one accountable role from the routing table;
- a target, so two cards claim two scopes;
- acceptance seeded from the outcome the description asks for;
- the acceptance mode only where the rule names one: a product planning or design deliverable
  is `off`, and every other card omits it and resolves to `auto`;
- the submitting human as reporter;
- the request's id in its metadata, so a later pass finds the card again.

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
what they confirmed). A `backlog` evolution is then planned by a replan row, exactly like a
task card's work — `replan.md` is the program. A single-deliverable description keeps the task
behavior above: an evolution is for an outcome reached over several deliveries, and one card's
work is a task.

## Record the outcome

When the cards exist, record the request as consumed with their identifiers. The
request's id in each card's metadata is what lets a later pass recover cards from
an interrupted decision; complete a partial result, and reuse it.

A description that names no work is a recorded refusal: state what the human can
send instead. The refusal is the human's answer, so make it specific.

## Boundaries

The cards are the decision. Claims, execution and closure belong to the roles and
the board. The human's own submission is the authorization to file cards; record
it and move on.
