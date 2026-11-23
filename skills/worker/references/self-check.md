# Worker — pre-delivery self-check

Run this audit in both modes — a card delivery or a no-card report — before delivering the work.
A card-only item is recorded `not_applicable — no card`. Every item ends with one of `met`,
`not_applicable`, `partial`, `not_met` or `leftover` and a pointer to its evidence. A `partial` is
closed and re-run; a `leftover` names its owner and its follow-up — the filing card, or
why no card is needed. An out-of-scope defect is filed by its finder as a `todo` card (bug-labelled,
`meta.fixes` = this card), linked in a `kind=defect` comment, and named in the report. Card
operations (brief, report, delivery) are the `meerkat` board skill's contract; decisions are the
`meerkat-director` skill's — this file audits the work, not those contracts.

## Contract and plan

- **W1.** The card brief (`card.md`) and the live card were re-read at their current version;
  without a card, the handed work and its plan.
- **W2.** The plan exists (written or adopted), covers every step, and was audited against the
  acceptance before the first action — `.meerkat/<ref>/plan.md` with a card, with the work
  without one.
- **W3.** Every frozen acceptance item maps to a step and a verification, or is recorded as
  `not_applicable` with the reason.

## Work

- **W4.** The deliverable is the smallest correct one; no unrelated change rides along.
- **W5.** Every artifact the report cites exists in the state the report describes.
- **W6.** The checks the card or project declares were run against the delivered result; the
  security audit is the reviewer's; a red is a blocker, not a leftover. A red acceptance item is
  fixed **inside this turn** and its check re-run before delivery. The turn has no wall-clock
  bound — a turn that stops is the outer loop's interruption, not a delivery.
- **W7.** The work stayed inside the card's scope; a scope expansion is a question to the
  director.

## Delivery

- **W8.** The deliverable is committed when it lives in a repository and the report carries the
  `commit` anchor; otherwise the report carries a `command` that reproduces the artifact or
  operation record, or a `path` together with its `commit`.
- **W9.** The report maps each acceptance item to its evidence, names every check run, and
  records any waiver with who granted it.
- **W10.** When the work lives on a branch, the integration branch was merged into it, the
  conflicts (if any) resolved, and the checks re-run on the result.
- **W11.** The card is at `in_review` and the work is delivered, not landed: `done` and integration
  belong to the card's closer. Without a card, the report is the delivery and the human closes it.
- **W12.** The report is a digest, not a transcript; links point at the delivered result.
