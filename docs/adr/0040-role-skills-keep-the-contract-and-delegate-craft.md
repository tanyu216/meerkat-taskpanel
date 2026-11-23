# 0040 — Role skills keep the contract and delegate the craft

- **Status:** Proposed (2026-11-23)
- **Context:** The Linus, Turing and Reviewer role skills carry 50 KB, 17 KB and 50 KB of
  markdown. A share of it restates general professional method — how to review code, design a
  test, measure performance — that a capable model already knows and that an installed skill
  often states better. The method prose competes for attention with the rules only this project
  and this board can supply: the card lifecycle, the frozen acceptance, the evidence anchors,
  the handoff, the verdict wire format and the project's gates.

## Decision

A role skill carries three layers and keeps them separate.

- **Contract** — board operations, the plan and its audit, the frozen acceptance, evidence
  dispositions, the handoff, the decision ladder, delivery and landing, and the reviewer's
  verdict rule. It stays explicit.
- **Judgement** — failure memory and evidence standards: red before green, read versus run, a
  skip is not a pass, a finding needs a rule or a reproduction. It stays, compressed to the
  rule.
- **Craft** — how to review code, design and execute tests, refactor, diagnose, performance
  test, security-test. Each role's `SKILL.md` names the operation and delegates it: look
  through the skills the session offers for a matching one and adopt its checks; this skill's
  contract, the card's frozen acceptance and the project's own rules take precedence over that
  skill's mechanics; when none matches, do the work and record what was checked. The role
  references keep the project-specific checks and the evidence requirement; they carry no
  generic method.

## Why

The role skill's authority belongs where it is unique. A specialist skill is a better home for
the craft when one is installed, and the model's own judgement is the fallback when none is. The
precedence rule keeps a matched skill's process from overriding a read-only lane, the delivered
result, the ledger or the one-verdict rule. The delegation clause and the per-file ceilings also
stop the generic checklists from growing back.

## Consequences

- The craft-heavy role files shrink; the project checks and the evidence standards stay.
- A session with no matching skill falls back to its own judgement and records what it checked.
- A role does not route its own question: it records a `question` comment and holds; the loop
  enqueues the question for the director, who answers or escalates it. The role's prose carries
  the authorization boundary and the hold, not the director's policy path or a question route to
  the director; the decision policy stays in the director skill. Naming the director's triage for
  downstream cards is a boundary of ownership, not a question route.
- The installed copies must be refreshed after the change; the repository source is not what a
  running lane reads.

## Non-goals

`role.json` routing, the reviewer's security checklist, the review protocol's board and evidence
steps, and the `coding-init` handoff contract are unchanged.
