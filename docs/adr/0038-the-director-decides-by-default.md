# 0038 — The director decides by default

- **Status:** Proposed (2026-11-21)
- **Numbering note:** the source tree also uses `0038` in comments for the acceptance-mode
  design section. That is a separate internal reference; this ADR is the next free entry in the
  ADR index.
- **Supersedes:** the "a proposed child that expands scope is E1 and goes to the human" clause of
  [ADR 0010](0010-director-consumes-the-required-handoff.md), for the scope-expansion case only.
  The handoff decision, the round marker and the graph adoption stand; ADR 0010's status line
  points here.
- **Relates to:** ADR 0007 (the director decides), ADR 0008 (the ladder), ADR 0023 (the director
  is read-only), ADR 0027 (the evolution kind), ADR 0037 (the bounded criterion append),
  `docs/scheduling.md` § The director lane, and the project's `docs/agents/decision-policy.md`.

## Context

The ladder exists to keep routine decisions with the director. The default decision map
inverted that: every E1–E5 subject and a long reserved list stopped for the human, and the
policy said "when in doubt, escalate." In practice the human became the bottleneck for
decisions the director had the context and the evidence to make.

## Decision

- The director decides every open matter. It gathers the facts, takes the most correct solution
  and records the reasoning.
- It reserves the human for one case: the matter is one it is **unsure** of — after the facts are
  looked up, two or more answers stay defensible — and the matter is in one of three categories:
  business strategy, technical architecture, or the technical implementation approach.
- A matter outside those categories is the director's even when it is unsure. A matter inside
  them that the facts decide is the director's too.
- The E1–E5 subjects and the `awaiting_reason` vocabulary stay fixed. The default decider is
  `director`: `E1`, `E2`, `E4` and `E5` add the human backstop above when the director is unsure;
  `E3` (design / aesthetic direction) has no default backstop.
- Two actions stay with the human whatever the decision: a destructive or irreversible
  operation, and release/deploy.
- A project's `docs/agents/decision-policy.md` refines the map item by item. An unnamed item
  keeps the conditional default; `decider: human` makes it always human; `decider: director`
  makes it the director's even when unsure.
- The evolution carve-out is unchanged: the goal, the evaluation commands and the safety cap
  stay human-only, and the director keeps the bounded criterion append (ADR 0037).
- The director skill's shared core is `references/core.md` (renamed from
  `references/decision-policy.md`). The runner discovers the skill by its `SKILL.md` and does
  not name any file under `references/`.

## Why

- The human's attention belongs on genuine uncertainty, not on every subject label. The three
  categories are the directions a project cannot recover from cheaply; the rest is execution
  the director has the context to settle.
- "Unsure" has a checkable meaning: after the facts are gathered, more than one answer stays
  defensible. The decision comment carries the reasoning, so a later reader sees why.
- The per-item project hook preserves the old behaviour for any project that wants it, without
  forcing every project to pay the human's attention for every decision.

## Consequences

- The default map, the role prompts, the role skills, the chat console and the `coding-init`
  template change together; the decision-policy tests pin the new default.
- This repository keeps ADR acceptance and durable rule changes human through a narrow
  `docs/agents/decision-policy.md` entry; other projects take the new default.
- Security-risk acceptance follows the ladder: the director accepts a sure risk, and the human
  accepts an unsure one.
- The cost is that the director's "sure" judgment is now the human's only filter. An unsure
  design decision has no default human backstop; a project that wants one writes
  `E3 — …; decider: human`.
- There is no database, API or CLI-contract change: `awaiting_reason` stays `E1`–`E5`, and
  `loop_hold_e_code` stays the evolution hold's own code.
