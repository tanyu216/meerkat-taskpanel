# Jobs — self-check before delivery

This is the role's **pre-delivery audit**, not the delivery itself; it is not the `## Handoff` block.
Run this audit in both modes — a card delivery or a standalone run; it is mandatory before the
report. With a card, call the `meerkat-cli` board skill to refresh the card brief first. Name the mode:
product planning only, product planning plus UI on one card, a direct UI card, or standalone. The
requirement → evidence table lives in `plan.md`; without a card there is no `plan.md`, so it
lives in the artifact — the spec, or the PRD when one exists — and this check audits it there,
it does not write it from memory. A card-only item is recorded `not_applicable — no card`.

## Direction check (product flow)

1. `.meerkat/<id>/spec.md` is the working source and `design/specs/<content-slug>.md` the
   archived one; `plan.md` links the spec and carries the acceptance mapping, risks and open
   questions.
2. The problem, evidence, users and their jobs, goals/non-goals/metrics, register and
   anti-patterns are written; every metric has a baseline, target, window, guardrail and owner;
   assumptions and risks have owners and the evidence that would change the decision.
3. The surface ledger names every capability the request carried, every number classified as
   constraint, expectation or example, the first screen and each cross-cutting read-only view;
   no confirmed constraint is missing and no expectation has become a cap.
4. The **E3** product direction is recorded and the decision round is closed; no frontier item
   is open.
5. The spec has `## Terminology` agreeing with `design/glossary.md`; product ADRs, if any, live
   under `design/adr/`.
6. The validation brief exists with 1–3 questions and a decision rule, or the skip reason is
   recorded.

## Prototype check (prototype flow)

### Prototype plan

1. The brief's questions, hypotheses, decision rules, success/stop conditions, constraints and
   evidence types are written.
2. Fidelity and why it is enough, the test protocol and task list, participants or proxy and
   sample, metrics/thresholds, order/analysis, timebox and the concept-to-variant mapping are
   written; no decision rule means planning is not done.

### Prototype design

1. `3 variants` (max 5) differ structurally in at least two of layout, hierarchy, affordance
   and navigation; each maps to a hypothesis; colour-only is not a variant.
2. An existing brand guideline, visual identity or marketing asset is applied, or its absence
   is recorded as `none — <reason>`.
3. The page type and the register it selected are named; a static route's design philosophy and
   its `.png`/`.pdf` artifacts are archived.
4. One token source carries the three layers (primitive → semantic → component) with a spacing
   and typography scale and the shared component spec; every variant value traces to it.
5. The chosen interface reaches high craft: layout hierarchy, typography, colour, surfaces and
   every state (empty, loading, error, permission denied, long content, partial, success);
   accessibility meets the WCAG target; motion includes `prefers-reduced-motion`; generic or
   templated tells are fixed or waived in writing.
6. The throwaway route, when used, records its artifact and the answer it gave.
7. The real shell and representative data are used; `?variant=` switching works; the smoke check
   is clean.
8. The test record, proxy kind and limitations, per-hypothesis
   `confirmed`/`refuted`/`provisional`, the chosen and rejected variants, and the mixed-variant
   retest are present.
9. The four quality gates have evidence, any waiver is written, and the evidence is bound to
   the commit.
10. The verdict is recorded; no evidence means an open question, not a `confirmed`, and a
    `not_applicable` names the evidence it substituted and what a runnable prototype would have
    caught.

## PRD check (product flow)

When `.meerkat/<id>/prd.md` exists, check it and `design/prds/<content-slug>.md`:

1. Every Must has a testable acceptance (Given/When/Then) and a priority; no untestable words.
2. Every requirement traces to the card, the frozen acceptance or a prototype finding; every
   goal has a requirement; orphans are deleted.
3. Terms, scope and direction agree with the card, acceptance and prototype verdict; the design
   system's single source is referenced.
4. Boundaries cover empty, error, loading, partial, permission denied, concurrency, offline,
   long content, i18n and dark theme; NFRs have thresholds.
5. Dependencies, risks and open questions have owner and deadline; rollout/flag/back-out and
   post-launch measurement are written; prototype links resolve; the decision log says what was
   rejected.
6. The prototype verdict is folded in, or the PRD records `not_applicable` with the reason.

## Archive check

1. One content slug is chosen; it describes the topic, contains no task id, and is the same
   for both flows.
2. `design/specs/<content-slug>.md`, `design/prototype/<content-slug>/` and, when a PRD exists,
   `design/prds/<content-slug>.md` match the working copies.
3. A same-topic artifact was updated, with the revision in the decision log; `plan.md` links
   the archived paths, the working copies stay in `.meerkat/<id>/`, and the handoff names the
   same paths.

## Handoff block and delivery check

1. `plan.md` carries a requirement → artifact table for every requirement, decision, acceptance
   item and user-visible state. Every row ends in one disposition:
   - **met** — falsifiable: the artifact path plus the check that resolves, renders or reads it.
   - **not_applicable** — only with `n/a — <reason>`; a bare `n/a` is an omission.
   - **partial** / **not_met** — a blocker: finish it or ask; a baseline item with either stays
     out of the delivery.
   - **leftover** — outside the frozen acceptance, with the item, its owner and the follow-up.
     An out-of-scope defect is filed by its finder as a `todo` card, bug-labelled and `meta.fixes`
     = this card, and named here. A blocker, not a leftover: a red gate, a security finding, a
     missing acceptance item, a missing handoff path, or a published contract or migration change.
2. The report's `conclusion` starts with `Outcome:` and contains the `## Handoff` block; the
   product card names Design card, Validation brief, Spec, Prototype, Prototype card, Verdict
   and commit, PRD, Glossary, Product ADRs, `Acceptance source`, `Delivery shape`, proposed
   implementation and verification, and open questions; every path resolves or says `none`.
3. `Acceptance source` seeds the next card once; `Delivery shape` agrees with the scopes (one
   task, or an epic whose children are landable deliverables: `one child per layer` is a mis-size).
4. A split prototype card's handoff names its product card or brief, questions, verdict, path,
   evidence, rejected variants, commit, limitations and open questions.
5. The delivered tree is committed on the card's branch and the report carries the `commit` anchor;
   the integration branch was merged into the lane before delivery (conflicts resolved, checks
   re-run), and `nothing was merged, rebased or pushed` from this card.
6. The director creates downstream cards; the handoff proposes their shape. One card delivers
   once unless the flow is split.
7. A known red is fixed **inside this turn**: the card's acceptance items are run before the
   delivery call, and a red one continues the turn (edit, run, fix, re-run) rather than being
   delivered with a blocker note. The turn has no wall-clock bound; a stopped turn is the outer
   loop's, not a delivery.

## Standalone mode

Without a card the flow is the same and the record is the artifact. A plan capture runs
Direction, PRD, Archive and the handoff summary over `design/specs/<content-slug>.md`,
`design/prds/<content-slug>.md` and the glossary/ADRs. A prototype or UI revision takes its brief
from `design/specs/<content-slug>.md`, puts evidence in `design/prototype/<content-slug>/`, and
writes a PRD only when product-scoped. No board state is written.

## Skip rules

- Product flow without a prototype: Direction, PRD, Archive and Handoff apply; the PRD's
  prototype item is `not_applicable` with the reason.
- Product and prototype on one card: both check sets run before the single delivery.
- Prototype card: Direction and PRD are out of scope; Prototype plan/design, Archive and (as
  its own card) Delivery apply.
- Product acceptance: its own workflow's Must ledger is the audit; the Handoff and delivery
  check above still apply.
- Standalone: the blocks of the flows that ran (§ Standalone mode); no board.
