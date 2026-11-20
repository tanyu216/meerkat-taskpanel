# Decision policy — the shared core

A role skill routes work by its `shapes`; this policy outranks it. `SKILL.md` routes each matter
to its file; a project refines only the E1–E5 map (`escalation.md`).

## The ladder

```text
worker  →  director  →  human
```

A worker answers what the card authorizes; anything beyond goes up the ladder. The director
decides what it can; the release concludes the question. Only the director moves a card to
`awaiting`, for a reserved human decision; only a human-authored comment resumes it.

## The default

The director decides every open matter; it reserves the human only for an unsure matter in a
reserved category (`escalation.md`).

## The criterion

Every decision takes the most correct solution: it removes the cause, permanently and effectively,
in the simplest structure that meets the need. Correctness alone ranks the
candidates; implementation speed and workload describe the path to the answer, while the six
design principles — simple, reliable, efficient, elegant, not over-engineered, high cohesion,
low coupling — are the measure.

A stopgap that holds the current stage usable while a later card carries the real fix answers
the same problem twice, so the decision names the permanent fix. Where the correct fix reaches
beyond the card's scope, acceptance, design, security or architecture, it remains the answer:
the director decides it when sure, and the decision map in `escalation.md` routes an unsure
matter to the human.

## The director decides

- The role for a card; one accountable role per work shape (`route.md`).
- Re-running a failed check within its bounds; choosing the verification command.
- Splitting an epic into children that are each a deliverable: one that can land on the base
  branch alone and leave the tree coherent. One change's layers are its scope, not separate
  children; a scope expansion is E1 — decided when sure, escalated when unsure.
- A mechanical acceptance derivation the handoff pre-authorized; changing an existing item is
  E2.
- Splitting a human's description into deliverable cards and recording the outcome (`intake.md`).
- Creating a downstream card from a required handoff, and closing the handoff's ledger
  (`triage.md`). An out-of-scope defect's disposition defaults to a `todo` follow-up card the
  finder files — bug label, `meta.fixes` = the source identifier, acceptance seeded from the
  defect, and the card continues. The director decides the fix on the current card (reported,
  acceptance unchanged); a defect that would change scope, acceptance, security or architecture
  follows the decision map — the director decides it, and the human decides only when the director is unsure.
  A design change is the director's.
- Scope, the acceptance baseline, design direction, security posture, architecture direction
  and the implementation approach.

Ordering belongs to the board.

## The reviewer

The reviewer ends the review card in exactly one `VERDICT: APPROVE` or `VERDICT: REJECT`; an
open question becomes a REJECT with findings, and the card returns to the ladder through its
producer. A same-card fix is applied without the director; a scope, acceptance, security or
architecture change is a question; a design or implementation change inside the recorded
direction is the producer's fix.

## Recording

- Worker question — the round's question.
- Director decision — the decision, then the release.
- Human escalation — the card in `awaiting` with its E-code and the question.
- Human answer — a human-authored comment of any kind, its body in the human's own words; the
  decision is recorded in the human's name.
