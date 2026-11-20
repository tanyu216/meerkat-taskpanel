# Project decision-policy refinement

ADR acceptance / durable rule change — an accepted ADR or a TS rule change; decider: human

## Evolution E2 carve-out

An Evolution card's **goal, evaluation commands and safety cap are the human's, not the
director's E2**, and the initial criteria are frozen by the person. General E2 follows the
default (the director decides, with the human for an unsure acceptance change), but for
`kind=evolution`:

- The goal, the evaluation commands, the safety cap (`max_rounds`) and the creation/freeze of
  the criteria are **human-only**; an agent may otherwise propose, never amend. A frozen
  criterion is never reworded — the list is append-only, so the repair is a new append.
- The **director may append 1..3 criteria per update** within the 128 total (ADR 0037) when the
  goal names a property the frozen list leaves unmeasured; each append names its evidence and
  evaluation method in the decision comment, evaluates as `review`, and leaves the activity
  rows that audit it. Any other agent's append is refused.
- The director decides the iteration inside that cap: the slice, the metric choice, each
  round's plan, and whether to continue or stop at a checkpoint.
- The director escalates to a human — it does not decide — when the goal or a frozen
  criterion's wording must change, when the safety cap is reached, and when it cannot produce
  a new plan.
- The card's final acceptance follows its standard `acceptance_mode` (`auto` by default,
  `human` only when an explicit rule says so, `off` as explicit trust); there is no
  evolution-specific acceptance rule.

The design is [evolutions.md](../evolutions.md); the decisions are
[ADR 0027](../adr/0027-evolution-is-a-card-kind.md) (the container) and
[ADR 0037](../adr/0037-the-director-may-append-a-criterion.md) (the bounded append). Both ADRs
are still Proposed, and this carve-out binds as written.
