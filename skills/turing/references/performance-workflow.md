# Turing — performance testing (optional)

## Steps

1. Plan (adopt and audit)
2. Measure
3. Gate

Optional: only when the card, the acceptance or the director asks, and only with a
threshold. Board operations are the `meerkat-cli` board skill's contract; the shared contract in
`SKILL.md` (Delivery and Hard boundaries) applies; performance is a decision aid, not a
correctness gate.

### 1. Plan (adopt and audit)

This card's plan is the one **written or adopted by you**; adopt an attached plan before
writing. With a card and no plan attached, write it from the card and its frozen acceptance.
Audit the plan in the three passes of `SKILL.md` §Plan audit — logic, blast radius and
simplest reliable: metric, load, baseline, threshold and a reproducible environment. Leave
behind `plan.md` — without a card, with the change (the pull request body, or the commit message).

### 2. Measure

Name the metric, the load and the threshold; without one there is only a measurement. Measure
the current build, then the change, under the same isolated workload and environment; leave
behind p50/p95/p99, throughput, error rate, resources, raw results and the variance across repeated
runs — a single run is an anecdote. Adopt a matching performance skill when the session offers one;
otherwise measure and analyse the bottleneck yourself, checking leaks and soak behaviour.

### 3. Gate

Compare against the threshold/SLO; a regression beyond it blocks delivery. Leave behind the
result, environment and evidence in `performance.md`.

Then run the shared `self-check.md` and deliver per `SKILL.md` §Delivery.
