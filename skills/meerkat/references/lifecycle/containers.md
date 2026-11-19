# Containers (`epic`, `evolution`)

> Section 6. Claims are `claims.md`; acceptance is `acceptance.md`.

## 6. Containers

Two container kinds exist: `epic` and `evolution` (ADR 0027); `isContainerKind` is both. The
bullets below are the container rule; the evolution's differences are at the end; its full
behaviour is `docs/evolutions.md`.

- **Sizing is not schema-enforced.** The board enforces children and depth, not whether a
  child is a deliverable. A child must land on the base branch alone and leave the tree
  coherent; one change's core, CLI, web, docs and fixtures are its scope, not five children.
  The four questions:
  [`../scenarios/create.md` §A child is a deliverable, not a layer](../scenarios/create.md#a-child-is-a-deliverable-not-a-layer).
- **Never claimable.** `issue move <epic> in_progress` is `not_claimable`.
- **The board starts it.** The first child to enter the work moves the container
  `todo → in_progress` (actor kind `system`, no claim), with an `epic_auto_start` activity and
  a `kind=note` comment naming the child; a `backlog` epic is not auto-started.
- **The board closes it to `in_review`, never `done`.** When every child is terminal, at least
  one is `done`, and there is evidence to roll up, it writes the **rollup report**
  (`is_rollup = 1`) and moves the epic, from `todo`, `in_progress` or `blocked`; acceptance
  stays separate.
- **An epic is reviewed like any other card.** Its default mode is `auto`, so the workflow
  pass dispatches its review in the tick that rolls it up: `APPROVE` closes the container
  (both cards), `REJECT` creates a fix child and reworks it, and an explicit `off` epic is
  auto-accepted by the loop.
- **An epic's delivery is a rollup, always.** A report on an epic is marked as its rollup;
  `--no-report` cannot deliver a container. The rollup names **every live child** by `ref`: a
  `done` child is `met`, a `canceled` child `not_applicable` with its reason, and at least one
  child must be `done`. Each `done` line cites that child's anchor (`evidence[n]`); an uncited
  child, or one pointing outside the rollup's evidence, is `ROLLUP_STALE`, and a missing
  current-round rollup is `ROLLUP_REQUIRED`. An empty epic cannot be delivered; close one by
  hand with `report template <epic>` and `issue deliver <epic> --report-file -`.
- **The epic's own `acceptance` snapshot is informational for the delivery/done gate.**
  `done` checks the current-round rollup, not `acceptance_json`. The review-verdict gate
  (`assertReviewEvidence`) does enforce it: an `APPROVE` must cover the epic's frozen
  `acceptance` plus the review card's own baseline.
- **A stale rollup blocks acceptance, not the board.** `issue reconcile` reports an
  `in_review` epic whose rollup no longer matches its children (`rollup_stale`) without moving
  it; rework the epic (`in_review → in_progress`) and the sweep writes a fresh rollup.
- **`todo → in_review` is the epic-only repair edge** for a child attached after the container
  finished; it still passes the delivery gate.
- **No parent closes over an open child.** `CHILDREN_OPEN` guards both `in_review` and `done`.
- **Evidence is the children's, not the container's.** The rollup carries one representative
  anchor per `done` child, read from that child's **current-round delivery report** (strongest
  kind: `commit > path > command > coverage`); the container's own earlier reports prove
  nothing. A `--no-report` child contributes no anchor and its line says `no delivery evidence
  on the child card`; with no child evidence at all the container stays open. The list is
  bounded by the fan-in cap, not by how much one child reported.
- **A terminal container never rolls up.** The sweep scans non-terminal epics only, so a
  `done`/`canceled` card promoted to an epic never closes over children attached later; a
  delivered card starts a new container instead.
- **Status at promotion.** A `backlog` or `awaiting` epic needs a move to `todo` first, and an
  `in_review` epic that gains a child needs a rework back to `in_progress`.

`issue reconcile` replays the start/close rules over every non-terminal epic and is
idempotent; the ordinary path does not need it.

### Choosing the hierarchy

`epic → task` aggregates deliverables all listable now (the rollup is the acceptance).
`epic → evolution → task` groups phases whose outcomes each iterate over rounds, the epic's
rollup citing the evolution's. `evolution → task`: one outcome, no phase above it.
By the outcome: a list writable now is an `epic`; an outcome judged against criteria
over unknown `plan → execute → evaluate` rounds is an `evolution`; both puts the phases in an
`epic`. An evolution's parent may only be an `epic`; it never parents an `epic` or another
`evolution`.

### The evolution container

- **Never claimable**: the workflow pass starts it on the first increment.
- **A round is a review.** The board rolls up the increment and dispatches its review; the
  reviewer judges the **frozen** criteria, and a `REJECT` triggers the next increment
  (replan), not a same-card rework.
- **The rollup** names the current increment's children and one line per frozen criterion
  without a `ref`; a criterion may not be `not_applicable`; a canceled child never counts.
- **Budget**: `slice_rounds` stops for a director checkpoint, `max_rounds` at the safety cap;
  the holds are `evolution_*`, raised only by the person (or their grant).
