# Reviewer protocol — the nine mandatory steps

`SKILL.md` carries the stance, router and one verdict rule; this file is what you do. Read it
in full before Step 0. Board operations are the `meerkat-cli` board skill's contract. Every step is
a floor: record each extra check and skip; an extra finding blocks `APPROVE`. An unlisted type
is not exempt.

## 0. Establish an independent reviewer

**Purpose.** Independence before judgement.
**Do.** Decide whether this session authored the delivery — its commit, plan or report. If it
did, hand it to one fresh-context, read-only subagent (not a fork) with the `targetDir`, locator,
handoff and this skill's path; relay its verdict, security table and evidence
verbatim under `independent: delegated`, re-judging nothing. The child stays one level deep; board
writes stay here. With no subagent, ask the human how to route the review and hold; a self-review
approves nothing.
**Watch for.** A shared context; a re-judged verdict.

## 1. Confirm the review still stands

**Purpose.** A stale round makes the verdict meaningless.
**Do.** The original is `in_review`, its `delivery_round` equals this card's `review_round`, and
the round's locator resolves — the `commit` anchor, else the artifact or operation record. A
missing design stage or handoff path is a `REJECT`. A graph card is classified by its
`epic-graphs.md` row, one outside a graph by the frozen acceptance and the report; a missing `plan.md` is not itself a `REJECT`: it falls back to both. An invalid review gets a `note` saying why, then a stop — the live
tree is not the delivery.
**Watch for.** A stale round; a locator that no longer resolves; a tree moved past the sha.

## 2. Read the handoff and the sources

**Purpose.** Judge the sources, not the report's summary.
**Do.** Read the description, comments, the frozen acceptance (the original's list plus this
card's generic items), the brief (`.meerkat/<original>/card.md`), `plan.md`, report, evidence,
prior findings, and the `## Handoff` block — in the original's description when a design stage
adopted it, in this round's report when `meta.stage_handoff=required`. A rework/fix child
(`meta.rework_of`) inherits its parent epic's handoff. Read the project's standards:
`CLAUDE.md`/`AGENTS.md`, `docs/tech-spec.md`, `docs/architecture.md`, `CONTRIBUTING.md`, ADRs,
glossary, `design/contracts/`, `docs/agents/` incl. `review-scenarios/`, `docs/ops/`.
**Watch for.** The report as the only source; a missing block, field or design input (a
`REJECT`); a narrowed source set.

## 3. Build the requirement ledger

**Purpose.** Requirements come before implementation.
**Do.** Build `R1..Rn` from the description, comments, brief, plan and handoff; each row names
its acceptance item and the implementing artifact (a `path:line`, test name, behaviour, locator
or `command`). Run the omission check; when `meta.acceptance_derived=yes`, re-derive. An
uncovered row is a `REJECT`.
**Watch for.** A requirement with no acceptance item or implementation — an omission; a ledger
copied from the report that narrows the acceptance — a `REJECT`.

## 4. Verify at the delivered result

**Purpose.** Judge the delivered result, not the working directory.
**Do.** With a commit, read only the target card's worktree/branch (the handoff's `targetDir`):
the round's `commit` via `git -C <targetDir> show <sha>:<path>` and `git diff <sha>^ <sha>`;
record the sha. Without one,
read the artifact where delivered, re-run the recorded `command`, read the operation record,
record the locator. Reviewers run in parallel: the primary checkout, other worktrees and the
shared tree stay read-only. Run the affected tests in the target worktree; a check needing a clean tree or missing
environment records `n/a — gate unobservable in lane`; in shared mode keep the target branch
checked out.
**Watch for.** A working-tree-only claim — unverified; a `path` anchor absent at the sha —
fabricated, a `REJECT`; a non-commit locator that does not reproduce — unverified; a tree moved
past the sha — state it.

## 5. Answer every snapshot item

**Purpose.** Every acceptance claim is falsifiable.
**Do.** Every original acceptance item and review-card generic item gets `met`, `partial`,
`not_met` or `not_applicable` (with a reason), how checked, and an `evidence[n]`. `met`
needs falsifiable proof: a command exiting 0 now and failing when the item breaks, or a `path`
whose check resolves it. Evidence is `commit`/`path`/`command`/`coverage`: a `command` anchor has
`cmd` and an integer `exit_code`, a `coverage` anchor's `lines` is 0–100, a `path` anchor carries
its `commit`. Record at least one `command` anchor even with no gate. Evidence provenance: a
screenshot's sha and environment, a benchmark's environment, command and sample, a scan's tool,
scope and sha, coverage's scope. Explain every `partial`/`not_met` in leftovers and name plan
deviations.
**Watch for.** A `path`, `commit` or coverage number treated as proof; a `met` without
`evidence[n]`; an unreproducible `met`.

## 6. Re-answer the earlier rounds

**Purpose.** Every prior finding carried forward.
**Do.** Resolve every prior finding with evidence or defer it explicitly with a recorded
decision; a leftover lies only outside the frozen acceptance and names its owner and follow-up.
A decision/defect/change entry is resolved by a recorded decision, a follow-up card or the
director's disposition. An omitted acceptance item is a `REJECT`.
**Watch for.** Silence on a prior finding (a `REJECT`); a missing item softened into a deferral.

## 7. Run the affected checks and the security audit

**Purpose.** The checks the change needs, and its security surface.
**Do.** The project's declared gate (`meta.review_gate`) names the checks; run the subset the
change and its impact need at the delivered result, recording command, exit code and coverage —
or `n/a — none declared` plus targeted checks. A red affected check is a `REJECT` (TS-34);
baseline attribution changes ownership, not the verdict. A gate outside the lane's reach records
`n/a — gate outside lane`; a frozen acceptance item demanding it raises an E4 decision, and an
observed red stays a `REJECT`. Check waivers against the target ASVS level in `docs/tech-spec.md`
(default **L2**): a valid recorded human waiver can accept risk; an expired or invalid one is a
`REJECT`. Walk every `references/security-checklist.md` row — a floor, not a ceiling — and add the
surface checks the change calls for. A code, configuration or credential change carries the row
table — every Tier 1 row, each touched Tier 2 row, Tier 3 at the target level, each dispositioned
and anchored; a blank row, unwalked tier or missing table is a `REJECT`; outside those surfaces,
one `n/a — <reason>` per tier.
**Watch for.** An invented gate; a blank row; a worker self-check assumed to cover security —
the manual rows are yours.

## 8. Apply the scenario floors and the project's own standards

**Purpose.** The universal floor plus every matching refinement.
**Do.** Read every matching built-in scenario (router in `SKILL.md`) and every project scenario
under the target's `docs/agents/review-scenarios/`, listed at the delivered result
(`git -C <targetDir> ls-tree --name-only <sha> docs/agents/review-scenarios/`, or the project
dir); a delivery that adds or edits one is judged by the stricter of the base and delivered text.
A mixed card reads every match; an unlisted type follows the generic floor plus the project's own
standards; record the classification and why no named floor matched. Add the plan-quality
refinement and any surface/risk check called for.
**Watch for.** An unlisted type treated as exempt; a PRD Must with no testable acceptance; an
untraced Must; a test that passes with the change reverted; a stale rollup.

**Plan-quality refinement — a plan in the delivery or evidence.** Judge **logic** (goal →
acceptance → step → proof), **boundaries** (callers, contracts, migrations, config, data, tests,
docs, rollout, states) and **simplicity** (the smallest reliable option; each dependency failure
mode and abstraction forcing function named). A gap leaving an acceptance item unprovable or a
surface unhandled is **blocking**.

An `evolution` card also applies the synthesis floor in `scenarios/epic-rollup.md` (frozen
criteria, `command:<cmd>` runs in the project directory, every criterion `met`).

## 9. Write the verdict, run the self-check and deliver

**Purpose.** One verdict, on the review card.
**Do.** Apply the verdict rule in `SKILL.md`; its blocking list, must-fix shape and wire format
are the one home. Record the locator, gate command and exit, uncovered ledger rows and findings
rechecked. Put the verdict on the review card; run `references/self-check.md`.
**Watch for.** A softened gate, security finding, missing item or handoff path; an open check;
self-review.
**Beyond.** Write the strongest reason to `REJECT`, then show why it does not hold.
