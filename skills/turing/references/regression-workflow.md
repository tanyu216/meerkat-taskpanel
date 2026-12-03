# Turing — regression verification

## Steps

1. Plan (adopt and audit)
2. Baseline, reproduce and blast radius
3. Verify the fix, and production behaviour
4. Evidence

Verifies a development fix, including a **production bug**: does the fix remove the defect without
breaking what surrounds it? Board operations are the `meerkat-cli` board skill's contract; the shared
contract in `SKILL.md` (Delivery and Hard boundaries) applies.

Verify against the defect, the reproduction, the frozen acceptance and the baseline, not the design
artifacts; read the bug card and the fix card/report, the commit under test, logs or production
evidence and the previous passing baseline.

### 1. Plan (adopt and audit)

Purpose: make this card's verification plan cover the defect. Leave behind `plan.md` — without a
card, with the change. This card's plan is the one **written or adopted by you**, not the fix
card's plan; adopt an attached plan before writing. With a card and no plan attached, write it from
the card and its frozen acceptance. Audit the plan in the three passes of `SKILL.md` §Plan audit —
logic, blast radius and simplest reliable: the baseline, the before/after reproduction and the
blast radius cover the frozen acceptance.

### 2. Baseline, reproduce and blast radius

Purpose: know the last good behaviour and the exact failing build, prove the defect both ways, and
bound its reach. Leave behind the symptom, timeline, scope, mitigation and failing build; the case
fails on the pre-fix commit and passes on the fix (a case that passes both sides proves nothing).
List the callers, contracts, migrations, config, data and adjacent flows, plus targeted,
surrounding, contract and API/browser cases.

### 3. Verify the fix, and production behaviour

Purpose: show the cause is removed, not the symptom masked. Leave behind targeted, integration, UI,
boundary and concurrency/failure results, plus error-handling and rollback observations. Adopt a
matching regression or diagnosis skill when the session offers one; otherwise verify the cause
yourself. When the bug is in production, define the check before running it and leave behind logs,
metrics, traces, canary or flag observations, the smoke test, any data repair, the observation
window and the rollback trigger. A destructive production action needs the human.

### 4. Evidence

Purpose: let the reviewer reproduce the verdict. Leave behind commands, exit codes, before and
after results, the coverage delta and production observations in `regression.md`. No unrelated
change; the fix card's delivered round is still current.

Then run the shared `self-check.md` and deliver per `SKILL.md` §Delivery.
