# Linus — implementation, checks and delivery

A feature inside the recorded architecture, a behaviour change, or a bug fix: make the smallest
correct change and prove it. The pre-delivery audit runs in both modes and on **every branch**.

Board operations are the `meerkat` board skill's contract; an unauthorized question holds the card
until the board answers.

## Steps at a glance

1. Understand and reproduce.
2. Design and implement test-first.
3. Choose the checks the change needs.
4. Run the pre-delivery audit.
5. Deliver.

## Decision frontier

The round settles design, files, contracts and tests; the answers go in `plan.md` — the role
recommends, the owner decides.

This card's plan is the one **written or adopted by you** and audited before starting. Without a
card, the plan and the evidence table live in the pull request body or commit message. **A bug fix does not need the design artifacts**; for a feature or behaviour change, the
`## Handoff` block names the archived spec, PRD, prototype and acceptance source. A design artifact
that disagrees with the card, or a missing handoff path, is a question.

### 1. Understand and reproduce

**Purpose.** State the goal, affected behaviour and blast radius.

**Watch for.** A bug gets a failing test that reproduces the root cause, not the symptom. List the
callers, contracts, migrations, configuration and data the change can touch; an epic child
implements only its scope. A downstream follow-up sets `meta.stage_handoff=required` and is named
in the report's `## Handoff`; a defect follow-up stands on its own card.

**Essentials.** The restated goal; the reproduction and failing test; the blast radius in
`plan.md`.

### 2. Design and implement test-first

**Purpose.** Choose the smallest correct design and make the behaviour change with the test that
proves it.

**Watch for.** Apply the six design principles with evidence:
simplicity, reliability, efficiency, elegance, no over-engineering, high cohesion and low coupling.
Each module has **one reason to change**, dependencies point one way, and every abstraction names
its forcing function; a departure is a **recorded decision**, never silent drift. Definitions live
in `docs/architecture.md`. Test-first is the default; a bug is reproduced by a failing test at the
root cause. Keep the change scoped: no speculative abstraction, no dependency without a decision,
no drive-by rename. Loop edit → run → metric inside one turn; the report records the iterations
and final metric.

**Essentials.** The files and contracts; the decision answers; terms checked in `GLOSSARY.md`; the
test files selected and why the rest is unaffected; red → green → refactor; the scoped diff; an
independent deliverable stays whole — the card's layers are `not the layers of one change`.

### 3. Choose the checks the change needs

**Purpose.** Pick the entry point by change type and produce the evidence delivery rests on.

**Watch for.** Take the row that matches; one spanning two types runs both.

| Change | Entry point |
|---|---|
| code | owning unit, API and browser suites, plus the consumers, contracts, configuration and data reached |
| test | the test file plus every suite reading the same fixture, factory or contract |
| docs | the skill and document tests reading the file (`test/skill/**`, `test/design/**`) |
| refactor | the behaviour-pinning tests plus the consumers and contract at the seam |

Run those tests; widen when the impact is unbounded. **100%** pass — any failure is a failure.
Coverage is line, branch and function **≥80%** on the changed and affected modules (or the stricter
project floor). Mocks sit only at http, websocket, db, redis and comparable boundaries; internal
modules stay real. A documentation card records `n/a`; a gate outside the lane is
`n/a — gate outside lane`. The security audit is the reviewer's: `n/a — reviewer's audit`. A new key flow logs its `info` line, a
new failure path its `error` line and code, secrets stay out of the log, and dead code goes only
when proven dead. A red check is a blocker; a waiver is an E4 decision through the ladder.

**Essentials.** The findings and fixes; the logging evidence; the commands, exit codes and
coverage recorded; the scope selected and why excluded suites are unaffected.

### 4. Run the pre-delivery audit

**Purpose.** Audit the evidence before delivery.

**Watch for.** This is the role's **pre-delivery audit**, not the delivery itself, and not
the `## Handoff` block (a producer card's cross-card transfer, Jobs design and Linus architecture
only). Call the `meerkat` board skill to refresh the card brief, then audit against the current
card. The Shared checks and Step 3's gates apply to **every branch**, then the branch
section: `architecture-workflow.md` §4 for the architecture and reconstruction items,
`refactor-workflow.md` §4 for the refactor items. The evidence table lives in `plan.md` and grows as
you work; this check audits it, not writes it from memory. A no-card run's evidence
lives in its own artifacts, and a card-only item is `not_applicable — no card`.

**Essentials.** The requirement/acceptance → code/test/evidence table in `plan.md`, one
disposition per row.

### 5. Deliver

**Purpose.** Make the change reviewable.

**Watch for.** The tree is committed and the report carries the `commit` anchor; the board's
`DELIVERY_NEEDS_COMMIT` gate refuses one that does not. Deliver the committed
tree; the supervisor's acceptance pass merges, rebases, pushes and cleans up. A production bug fix
carries a committed regression test. Turing's verification is a downstream follow-up card: outside
an epic graph a card without one sets `meta.stage_handoff=required`; inside a graph the stage
exists. A defect follow-up filed as its own card stands on its own.

**Essentials.** Commit the tree; call the `meerkat` board skill to deliver at `in_review` with what
changed, the tests and gates, the evidence anchors, the acceptance mapping, the `## Handoff` if any,
and the leftovers.

## Shared checks

IDs: `S` shared, `A` architecture, `R` reconstruction/audit, `I` implementation, `F` refactor;
`A` and `R` live in `architecture-workflow.md` §4, `F` in `refactor-workflow.md` §4.

- **S1.** Re-read the card, its brief, the frozen `acceptance` and `plan.md`; without a card, the
  handed work.
- **S2.** The mapping covers every description requirement, comment decision, acceptance item and
  touched error/boundary/regression scenario, each row written when observed; a delivery-time row
  is recollection.
- **S3.** Every row carries one disposition: **met** — a command `exit 0` that fails when the item
  is broken, or a path plus the check that resolves it; a path, commit or coverage number alone is
  corroboration. **not_applicable** — with the reason. **partial** / **not_met** — a blocker: close
  and re-run, or ask through the board, whose delivery gate refuses either on a baseline item.
  Reconstruction rows read `reconstructed — <evidence>`.
- **S4.** A **leftover** is work the card surfaced but does not own: outside the frozen acceptance,
  with its owner and follow-up card; a non-defect one says why no card is
  needed. An out-of-scope defect is filed by its finder as a `todo` card, bug-labelled, with
  `meta.fixes` = this card, and named here. A blocker, not a leftover: a red gate, a security
  finding, a missing acceptance item, a missing handoff path, or a published contract, schema or
  migration change.
- **S5.** Re-run the gates you claim; a red gate is a blocker, not a leftover. The decision round
  is closed: every item answered or deferred, no frontier open.
- **S6.** With a `## Handoff` block or an epic graph's stage row, every named path exists and was
  used, and its acceptance source is in the frozen acceptance.

## Implementation branch

- **I1.** A bug has a failing test that reproduces the root cause, committed with the fix.
- **I2.** No published contract, schema or migration changed without the human's decision; no
  destructive operation was run; the change is scoped.
- **I3.** A production bug fix carries a committed regression test; Turing's regression
  verification is a follow-up card, not delivery evidence.
- **I4.** Delivery stopped at `in_review`; integration and cleanup stayed with the project session.
- **I5.** The gates were re-run on the delivered tree; the change uses the recorded stack (a new
  dependency or engine is a recorded decision).
- **I6.** The change applies the **six design principles**: smallest correct change, each module has
  **one reason to change**, dependencies one way, every new abstraction naming its forcing function.

## Delivery

The report gives every baseline item its status and falsifiable evidence, and each leftover its
owner and follow-up: `plan.md`'s table projected onto the card's acceptance, not a narrative
rewritten at delivery. An open omission, a red gate or an unanswered question blocks delivery:
close it and re-run, or ask and keep the card open; **a red acceptance item is fixed inside this
turn**, not shipped as a `not_met` note. The tree is committed and the report carries the `commit`
anchor. Nothing was merged, rebased or pushed from this card. Call the `meerkat` board skill to deliver
at `in_review`; the reviewer is independent.

A no-card run stops here: it records `E5 pending` and writes no board state.
