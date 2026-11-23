# Linus — implementation and bug fixes

A feature inside the recorded architecture, a behaviour change, or a bug fix. The design is
decided; make the smallest correct change and prove it.

Board operations are the `meerkat` board skill's contract. The role recommends; an unauthorized
question holds the card, and the answer returns through the board.

## Steps at a glance

1. Understand and reproduce.
2. Design and implement test-first.
3. Review and verify the gates.
4. Run the self-check.
5. Deliver.

## Decision frontier

The round settles the smallest design, files and contracts, test selection and any dependency.
Record the answers in `plan.md`; the role recommends; the decision is not the role's.

This card's plan is the one **written or adopted by you** and audited before starting. Without a
card there is no `.meerkat/<id>/`: the plan and the requirement → evidence table live with the
change — the pull request body, or the commit message — and the report projects it.
**A bug fix does not need the design artifacts**: use the report, the reproduction and any
production evidence; for a feature or behaviour change, the `## Handoff` block names the
archived spec, PRD and prototype and the acceptance source. A design artifact that disagrees
with the card is a question, not a choice. Read `docs/tech-spec.md`, the architecture document
and the ADRs when present; a missing handoff path is a question, not a guessed slug.

### 1. Understand and reproduce

**Purpose.** State the goal, affected behaviour and blast radius before changing code.

**Watch for.** A bug gets a failing test that reproduces the root cause, not the symptom. List
the callers, contracts, migrations, configuration and data the change can touch. An epic child
implements only its scope.

**Essentials.** The restated goal; the failing test and reproduction for a bug; the blast radius
in `plan.md`.

### 2. Design and implement test-first

**Purpose.** Choose the smallest correct design and make the behaviour change with the test that
proves it.

**Watch for.** Apply the six principles (`SKILL.md` §Six principles) with evidence for this
change — simple, reliable, efficient, elegant, not over-engineered, high cohesion and low coupling.
Each module or function has **one reason to change**, dependencies point one way, and every
abstraction names its forcing function. Simplicity and reliability first; efficiency needs a
measurement; elegance constrains how, never adds machinery. A departure is a **recorded
decision**, never silent drift. Definitions live in `docs/architecture.md`; `docs/tech-spec.md`
carries the enforceable rules. Test-first is the default; a bug is reproduced by a failing test at
the root cause before the fix. Keep the change scoped: no speculative abstraction, dependency
without a decision, or drive-by rename.

**Inner micro-iteration.** Inside one turn, loop edit → run → (metric, when the project has one) →
edit as often as the work needs. There is no wall-clock bound on the turn, and an interrupted turn
is the outer loop's checkpoint, not a new card round; the per-card rework cap does not count these
iterations. The delivery report records the iteration count and the final metric, when one exists.

**Essentials.** The files and contracts; the decision answers; terms checked in `GLOSSARY.md`; the
test files selected and why the rest is unaffected; the red → green → refactor cycle; a test that
fails without the change; the scoped diff; an independent deliverable stays whole — the card's
layers are `not the layers of one change`, so ask through the board.

### 3. Review and verify the gates

**Purpose.** Catch the gaps the tests leave, then produce the evidence the delivery rests on.

**Watch for.** Review the change and its tests against the Craft clause in `SKILL.md`; adopt a
matching code-review skill when the session offers one, otherwise review them yourself. Keep the
project's contract, logging and dead-code rules: a new key flow logs its `info` line and a new
failure path one `error` line with its code, secrets stay out of the log, and dead code goes only
when it is proven dead. Then run the tests that cover the change and its reachable impact — the
owning tests plus the consumers, contracts, configuration and data the change touches — and the
gates in `self-check.md`: **100%** pass; line/branch/function coverage **≥80%** on the changed and
affected modules; mocks only at http, websocket, db, redis and comparable external boundaries, with
internal modules real. Keep the scope to what the change needs; widen when the impact is unbounded.
Record a gate outside the lane as
`n/a — gate outside lane`. The security audit is the reviewer's; this card records
`n/a — reviewer's audit`. A red check is a blocker; a waiver is an E4 decision through the ladder.

**Essentials.** The findings and fixes; the logging evidence; the commands, exit codes and coverage
recorded; the scope selected and why each excluded suite is unaffected; a red check is not
delivered.

### 4. Self-check

**Purpose.** Audit the evidence before delivery.

**Watch for.** `self-check.md` (Implementation branch) is the authoritative checklist; every
requirement and acceptance item maps to code, a test or evidence.

**Essentials.** The requirement/acceptance → code/test/evidence table in `plan.md`, one
disposition per row.

### 5. Deliver

**Purpose.** Make the change reviewable and auditable.

**Watch for.** The tree is committed and the report carries the `commit` anchor; the board's
delivery gate (`DELIVERY_NEEDS_COMMIT`) refuses a report that does not. Deliver the committed
tree; the supervisor's acceptance pass merges, rebases, pushes and cleans up. A production bug fix
carries a committed regression test. Turing's verification is a downstream follow-up card: outside
a project epic graph a card without a verification card sets `meta.stage_handoff=required` and
names the verification scope; inside a graph the verification stage already exists and the report
names it. A defect follow-up filed as its own card stands on its own.

**Essentials.** Commit the delivered tree; call the `meerkat` board skill to deliver at `in_review`
with what changed, the tests and gates, the evidence anchors, the acceptance mapping, the
`## Handoff` when the card has one, and the leftovers.

## Boundaries

- No restructuring here; a refactor card runs `refactor-workflow.md`.
- A published contract, schema or migration change needs the human.
- A scope or acceptance change is a question.
- Stop at `in_review`; the reviewer is independent.
