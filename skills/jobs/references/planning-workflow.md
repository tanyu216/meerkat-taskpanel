# Product planning — the six-step flow

This scenario turns a handed task, plan, requirement or card into an evidenced brief, one
product direction, the validation brief and the PRD. Board operations are the `meerkat-cli` board skill's
contract; `SKILL.md` carries the rules the three scenarios share, and this file carries the
product flow's own steps. Artifact paths: `SKILL.md` § Artifacts.

## Steps at a glance

1. Frame the problem.
2. Define the outcome and the constraints.
3. Decide the product direction.
4. Plan validation; enter the prototype flow when it will be runnable.
5. Converge the solution and specify the PRD.
6. Deliver.

## Before work — the plan

Take and audit the plan as `SKILL.md` § Before work — the plan describes: an existing
`.meerkat/<id>/plan.md` is this card's plan, an attachment is adopted, and a card without one
gets one written from the card and its frozen acceptance.

## Decide before you build

The shared frontier rule is `SKILL.md` § Decide before you build. This scenario's frontier is
the product direction — problem framing, outcome, constraints, design register, terminology and
anything that needs E3.

**Settle the surface with the frontier.** The frontier also carries the product's surface, and a
missing page is what the user actually notices. Turn the request into a ledger: every capability
it names, and, for every number it gives, which kind it is — a **constraint** (they said limit, or
it binds a write), an **expectation** (how they expect to work: "generally no more than three"),
or an **example**. Only a confirmed constraint becomes a rule; an expectation written down as a
cap ships a product that fights its user. Name surfaces the same way: the first screen the
operator opens, and every cross-cutting read-only view aggregating another object's data. A
missing page costs more to find after the PRD; an invented gate costs more to take back out.

## Standalone mode

With no card, the handed task, plan or requirement is the plan source and the human in the
conversation is the decision authority, so a question goes to them directly. There is no
`.meerkat/<id>/`, no board call, no delivery gate and no card field in the `## Handoff`; the
artifact is the deliverable. Write straight to `design/` per `SKILL.md` § Artifacts and keep the
requirement → evidence table there: a plan file the project does not carry does not survive the
session.

## Steps

### 1. Frame the problem

**Purpose.** Establish what problem the card solves, for whom, and on what evidence.

**Watch for.** Use the card, data, interviews, support records, competitors and the code; the
users and their **jobs-to-be-done** are the frame. Record evidence freshness and confidence;
when there is none, plan the research or mark the claim unverified. Constraints include
technical, legal/compliance, budget/time, brand, accessibility, privacy/security and platform
limits. Candidates belong to step 3.

**Essentials.** The problem statement and evidence list in `.meerkat/<id>/spec.md`.

### 2. Define the outcome and the constraints

**Purpose.** Make success measurable and the scope falsifiable.

**Watch for.** Name goals, non-goals, scope and constraints. Every metric carries a baseline,
target, measurement window, guardrail and owner; every assumption is a sentence evidence can
refute; every risk names its owner, trigger, mitigation and the evidence that would change the
decision.

**Essentials.** The product brief in `.meerkat/<id>/spec.md`, plus the surface ledger and the
assumption and risk table.

### 3. Decide the product direction

**Purpose.** Freeze one product direction the prototype and the PRD can be built against.

**Watch for.** Run the decision round first; a direction frozen over an open frontier is not
frozen. Decide the problem framing, outcome, constraints, design register, terminology and
non-goals. Record IA, flows, states, affordance and navigation as solution hypotheses for the
prototype. A hard-to-reverse, surprising or real-trade-off direction is **E3**; a refuted
product direction returns here after the prototype verdict.

**Essentials.** The product direction, the solution-hypothesis table, the decision record and
the `## Terminology` section in `.meerkat/<id>/spec.md`.

### 4. Plan validation and enter the prototype flow

**Purpose.** Turn the assumptions that need evidence into a brief the prototype flow can
execute.

**Watch for.** Write `.meerkat/<id>/validation-brief.md`: the 1–3 questions, hypotheses, a
**decision rule** for each (what evidence means continue, change direction or stop), the
product-level success and stop conditions, constraints and the evidence type needed. Choose
**one content slug** and reuse it across both flows. Enter `references/ui-workflow.md` when the
work will produce a **runnable** prototype: its design routes fix the register, the tokens and
the craft, and its three structurally different variants and four quality gates are that flow's
floor — they bind the prototype deliverable, not every plan that happens to have a UI. A
plan-only deliverable records `prototype: not_applicable — <reason>`, names the lower-fidelity
evidence it substitutes (ASCII wireframes, a walkthrough script), and names what a runnable
prototype would have caught; its verdict stays `provisional`, because `confirmed` needs evidence
that was actually gathered. When the director splits the work, hand the brief
over for a prototype card, keep moving on this card while it runs, and let the director sequence
the two before step 5. Method, fidelity, participants and thresholds belong to the prototype
flow. No assumption to test: record why and go to step 5.

**Essentials.** The validation brief, the chosen mode (same card or split), and the link from
`plan.md` (standalone: from the spec).

### 5. Converge the solution and specify the PRD

**Purpose.** Turn the validated evidence into one solution and a testable requirements
contract.

**Watch for.** Fold the prototype verdict into IA, flows, states and affordance; a refuted
product direction returns to step 3. Write the PRD by user task: goals/non-goals/metrics; users
and their jobs; the chosen approach and why alternatives lost; requirements (ID, Must/Should/
Could, Given/When/Then, states and exceptions, dependencies, instrumentation); flows and IA
linked to the prototype; the design system by reference; boundaries (empty, error, loading,
partial, permission denied, concurrency, offline, long content, i18n, dark theme); NFR
thresholds; analytics; rollout, flag and back-out; post-launch measurement; risks/open
questions with owner and deadline; milestones and "not this time"; an appendix. Every
requirement traces to the card, the frozen acceptance or a prototype finding; an orphan is
deleted or asked. Pixels come from the prototype and the design system. A card too small for a
full PRD keeps the requirement → evidence table in `plan.md` (standalone: in the spec).

**Essentials.** `.meerkat/<id>/prd.md`; every Must is testable; every goal has a requirement;
every requirement traces.

### 6. Deliver

**Purpose.** Hand the validated design to the independent reviewer and the director.

**Watch for.** Archive `spec.md` and `prd.md` under the content slug; run
`references/self-check.md` in both modes — it is mandatory before the report — and commit
before you report. A report citing a path carries the `commit` anchor; the board's delivery gate
(`DELIVERY_NEEDS_COMMIT`) refuses one that does not. Set `meta.stage_handoff=required`, a card
field. Open `conclusion` with `Outcome:`, then `## Handoff`. Without a card there is no gate and
no `meta`: commit the artifact once the human has approved it, and until then say plainly that
the tree is uncommitted and exactly what you propose to commit. In split mode the block names
the prototype card, path and `commit`; the reviewer reads that anchor, or you fold the verdict
into the spec/PRD appendix and commit it here. When the card is a stage in a project epic graph,
the downstream cards already exist: name them in the `## Handoff` (`Downstream cards:`) and
leave `stage_handoff` unset for them. Otherwise the director's triage decision creates
downstream cards; propose the delivery shape and next scopes, per the `meerkat-cli` board skill's
card and plan lifecycle. Stop at `in_review`; acceptance is not yours. Deliver the committed
tree; the supervisor's acceptance pass merges, rebases, pushes and lands it.

**Essentials.** Archived paths, the findings table, the complete handoff, and a delivery shape
whose children can land alone (`not one card per layer`). A card outside a graph that needs no
design archive input says so in its description and report.
