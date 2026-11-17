# Project decision-policy refinement

E2 — the acceptance baseline; decider: director
E4 — security / data safety; decider: director

## Evolution E2 carve-out

An Evolution card's **aim and criteria are the human's goal, not the director's E2**. General
E2 stays with the director, but for `kind=evolution`:

- The aim, the criteria and the safety cap (`max_rounds`) are **human-only**; an agent may
  propose, never amend. A frozen criterion can only be appended to — changing one is adding a
  new criterion, and that too is a human act.
- The director decides the iteration inside that cap: the slice, the metric choice, each
  round's plan, and whether to continue or stop at a checkpoint.
- The director escalates to a human — it does not decide — when the aim or a criterion must
  change, when the safety cap is reached, and when it cannot produce a new plan.
- The card's final acceptance follows its standard `acceptance_mode` (`auto` by default,
  `human` only when an explicit rule says so, `off` as explicit trust); there is no
  evolution-specific acceptance rule.

The design is [evolutions.md](../evolutions.md); the decision is
[ADR 0027](../adr/0027-evolution-is-a-card-kind.md). Both are proposed: this carve-out binds
once the ADR is accepted and the implementation cards land.
