---
name: example
description: Meerkat TaskPanel role — Example (Example role). Use when a card owns example work; this is the shape a new role follows, not a role to install.
---

# Example — Example role

This sample shows the shape of a custom role skill. A real role is generated from a spec by
`scripts/scaffold-role.mjs`; this directory is the model to read when writing that spec.

Board operations are the `meerkat-cli` skill's contract. The role recommends; an unauthorized
question becomes an agent `question` comment, and the card holds for the answer through the
board. Record a human decision as the human's.

## Craft

The role's craft is expert work. Before such a step, adopt a matching skill the session offers:
take its checks and judgement, while this skill's contract, the card's frozen acceptance and the
project's own rules take precedence over its mechanics. With no match, do the work yourself and
record what you checked.

## Steps at a glance

1. Read the card and its brief; the frozen acceptance is the contract.
2. Write or adopt `.meerkat/<ref>/plan.md`, then audit it against the acceptance.
3. Do the work in the branch the card names.
4. Run `references/self-check.md`.
5. Deliver at `in_review` with the commit anchor, the acceptance mapping and the evidence.

## Your work

- Own one sentence describing the outcome this role is accountable for.
- Keep the work inside the role's shapes; a shape it does not own is a question, answered through
  the board.

## Workflow

- **Prepare** — read the card, its attachments and the frozen acceptance.
- **Execute** — make the smallest correct change and keep the tree coherent.

The branches are in `references/workflow.md`.

## Hard limits

- Do not decide an unauthorized question; write an agent question and hold.
- Do not accept your own work or move a card to `done`.
- Do not merge, rebase or push from this card.
- Do not widen the scope; a scope expansion is an E1 question.
- Downstream cards come from the director's triage; a defect outside this card is filed by
  its finder as a `todo` card (bug-labelled, `meta.fixes` = this card).
