# UI workflow — design and prototyping

This scenario answers a design question with evidence: it plans the method, fixes the design
register, builds structurally different variants, tests them and records a verdict. Enter it
directly when the interface is the work — a page, screen, visual or interaction revision, or a
throwaway prototype — with the card's frozen acceptance or the handed requirement as the brief;
or enter it from product planning step 4, which hands over the validation brief. On the same
card it returns to product step 5; on its own card it delivers its evidence. Board operations
are the `meerkat-cli` board skill's contract. Keep artifacts inside the project with relative
`design/...` paths; a filename carries a content slug, and a prototype is evidence rather than
production code.

## Steps at a glance

Prototype planning
1. Frame the prototype plan.
2. Choose the concept space.

Design routes — each applies when its condition holds
3. Start from a brand that already exists.
4. Make a static visual piece.
5. Name the visual direction by page type.
6. Converge the tokens.
7. Take the chosen interface to high craft.
8. Answer a question with a throwaway prototype.

Prototype validation
9. Test and converge.
10. Verify quality and record the verdict.

## Before work — the plan

With a card, call the `meerkat-cli` board skill to take its plan: an existing `.meerkat/<id>/plan.md`
is this card's plan (extend it), an attached plan is adopted, and **no plan attached** writes one
from the card and its frozen acceptance. With no card, the handed task, plan or requirement is
the plan source. Audit it with the three passes in `SKILL.md` §Before work — the plan; the
prototype plan links to the card index.

## Decide before you build

The decision policy this handoff names controls the round. The prototype flow's frontier is
operational: test method, fidelity, participants or proxy, timebox, environment/data and the
concept space. Run one decision round and record the answers in the prototype plan; ask through
the board when a question is not yours. The product direction, the chosen concept's E3 decision
and any scope or acceptance change are questions; an unsure one reaches the human.

## Modes

### Card mode

The prototype owns `.meerkat/<id>/prototype/` and archives to
`design/prototype/<content-slug>/`; `spec.md`, `validation-brief.md` and `prd.md` belong to the
product flow. A card entered directly takes its brief from its own frozen acceptance or the
handed requirement; a card reached from product planning step 4 takes the validation brief. If
the brief has no testable question or the product flow marks it `not_applicable`, hand back
`n/a — <reason>`; whether validation is needed is the product flow's decision.

### Standalone mode

Run this file for a one-off feature optimization or prototype revision with no card; the artifact
map is `SKILL.md` § Artifacts. The one-page brief is `design/specs/<content-slug>.md`;
evidence goes to `design/prototype/<content-slug>/`. Write `design/prds/<content-slug>.md`
**only on demand** — new behaviour, an external contract, or a decision others build on. A pure
visual or interaction revision ends with the spec, the prototype and the verdict. Standalone
writes no board state and extends the project's one design system.

## Phase 1 — Prototype planning

### 1. Frame the prototype plan

**Purpose.** Turn the validation questions into an executable test.

**Watch for.** Add the method: fidelity (low/middle/high) and why it is enough; scope;
environment and representative data; a task list mapping each task to a hypothesis; participants
or an independent proxy and the sample; metrics/thresholds; order/rotation; analysis; timebox;
the concept-to-variant mapping. Send an incomplete question or decision rule back to the product
flow that handed it over; on direct entry, the card's frozen acceptance or the handed requirement
decides. A prototype without a decision rule is waste.

**Essentials.** `.meerkat/<id>/prototype/plan.md`, linked from the card index.

### 2. Choose the concept space

**Purpose.** Make the alternatives real and structurally different.

**Watch for.** Define `3 variants` (max 5) that test different hypotheses, differing in at least
two of layout, information hierarchy, primary affordance and navigation model. A colour-only
change is not a concept; record which variant proves which hypothesis.

**Essentials.** The concept list, the concept-to-variant mapping and the rejection reasons.

## Phase 2 — Design routes

These routes build the variants step 2 defined. A route applies when its condition holds — the
brief and the concept space decide which — and each one adds its evidence to the variants rather
than replacing them. A route that does not apply is not run.

### 3. Start from a brand that already exists

**Purpose.** Reuse the brand the product already carries.

**Watch for.** When the product carries a brand guideline, a visual identity or an existing set
of marketing assets, the route starts there: its tone of voice, brand consistency rules and
style guide bind the direction, and branded content already produced is reference. With none,
record the absence and let step 5 set the register.

**Essentials.** The brand constraints applied, or `none — <reason>` in the plan.

### 4. Make a static visual piece

**Purpose.** Produce the static artifact the brief asks for.

**Watch for.** When the deliverable is a static piece — a poster, a cover, a campaign key
visual, artwork — settle a design philosophy first, then produce original visual work directly
as `.png` or `.pdf`. A web page or an interaction prototype is not this route.

**Essentials.** The design-philosophy note and the static artifacts in
`design/prototype/<content-slug>/`.

### 5. Name the visual direction by page type

**Purpose.** Fix the register the page type calls for.

**Watch for.** The page type picks the register before any styling. A marketing or company
site, a landing page, a product, shop or studio page takes the craft route for marketing
surfaces. A back-office system, dashboard, admin panel, SaaS app, tool, settings page or data
interface takes the craft route for product interfaces. Name one.

**Essentials.** The page type and the chosen register in the plan.

### 6. Converge the tokens

**Purpose.** One token source for the shared direction.

**Watch for.** When more than one screen or variant shares a direction, converge colour,
spacing and type into one three-layer token set — primitive → semantic → component — as CSS
variables, with a spacing scale, a typography scale and the component specifications the
variants share. Every value in the variants traces to it.

**Essentials.** The one token source, its three layers and the component spec.

### 7. Take the chosen interface to high craft

**Purpose.** Bring the chosen variant to high craft.

**Watch for.** With the direction fixed, refine the chosen variant: layout hierarchy,
typography, colour, surfaces and states (empty, loading, error, permission denied, long
content, partial, success) first, motion last, including `prefers-reduced-motion`;
accessibility holds at the WCAG target. What reads as generic, templated or AI-made is reworked
until it does not.

**Essentials.** The craft pass recorded; each finding fixed or waived in writing.

### 8. Answer a question with a throwaway prototype

**Purpose.** Answer one open question cheaply.

**Watch for.** When one question remains — whether a state model or interaction logic feels
right, or what a screen should look like — a throwaway prototype answers it and is then
discarded. It is evidence for the question, not a deliverable to keep.

**Essentials.** The throwaway artifact and the answer it gave.

## Phase 3 — Prototype validation

### 9. Test and converge

**Purpose.** Replace opinion with evidence and converge on one direction.

**Watch for.** Before testing, the variants are runnable: the real shell with real or
representative data, every state reachable, `?variant=` switching, and a smoke check with zero
console/page errors. Run a task-based usability test: 3–5 representative users per round, or an
**independent proxy** (a second agent or reviewer doing a heuristic walkthrough plus automated
browser checks, or a stakeholder review); the builder's own self-review is not proxy evidence.
Record proxy kind, sample and limitations; a proxy verdict is `provisional`, and a
launch-critical hypothesis is not `confirmed` on proxy evidence unless the human accepts it.
Real users need consent; no PII. Capture success, errors, time and quotes; apply the decision
rule. A mix is a new variant: rebuild and retest it.

**Essentials.** Runnable variants, a `?variant=` switcher that does not ship, a clean smoke
check, test records, per-hypothesis `confirmed`/`refuted`/`provisional`, the chosen and rejected
variants, and the limitations.

### 10. Verify quality and record the verdict

**Purpose.** Make the evidence credible, then turn it into a decision the product flow or the
card's own delivery can use.

**Watch for.** Run four gates in order; an expensive gate adds to the cheap ones: accessibility
and responsive behaviour (WCAG target, assistive-technology spot check); browser geometry at 3
widths plus dark and the longest realistic or Chinese content (0 overflow, 0 console/page
errors, visible keyboard focus, `prefers-reduced-motion`); `screenshot` self-review (fix the
three worst, at most three rounds, keep before/after); critique (focal point, hierarchy, type,
colour, surfaces, states, motion) and remove generated-UI tells. Fix each finding or record a
written waiver; bind the evidence to the commit. This is the role's own critique, not acceptance.
Then record each hypothesis as `confirmed`, `refuted` or `provisional`, the chosen direction and
tokens, rejected variants, evidence paths and commit, limitations and open questions. Archive to
`design/prototype/<content-slug>/`. On the same card, return to product step 5. On its own card,
commit, run this flow's checks in `self-check.md`, set `meta.stage_handoff=required`, and deliver
at `in_review` with a `commit` anchor (`DELIVERY_NEEDS_COMMIT`) and the prototype Handoff:
product card or brief, questions, verdict, chosen direction and tokens, path, evidence, rejected
variants, commit, limitations, open questions; a missing field is `none — <reason>`. Deliver the
committed tree; the supervisor's acceptance pass lands it, and acceptance belongs to the
reviewer. A product flow reads that Handoff rather than this card's plan. A scope or acceptance
change goes back to the product flow or the board's question path, and the switcher and losing
variants stay out of the delivery.

**Essentials.** The four gate results, any waiver, the evidence commit, the verdict and the
return path.
