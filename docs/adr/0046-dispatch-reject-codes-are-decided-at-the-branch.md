# ADR 0046: Dispatch reject codes are decided at the branch

**Status**: Proposed
**Date**: 2026-12-04
**Card**: TP-0601 (BM-03b)

## Context

The loop refuses to dispatch a card in three places — the poll's claim-identity gates, project
admission, and the dispatch/handoff refusals — and the reasons were carried inconsistently:
admission wrote ad-hoc `ADMISSION_*` strings onto the deferral ledger (with raw
`PROJECT_DIR_*` / `WORKSPACE_*` domain codes passing straight through), dispatch wrote
`DISPATCH_FAILED` / `REASSIGN_FAILED` / `CLAIM_RELEASE_FAILED`, and the whole session-gating
half (`planClaimIdentity` defers, the authorize verdict, `executorReady = false`,
`actorKind === null`, the session-recovery parks) was prose in a log line with no code at all.
Nothing could ask the loop "why is this card not being dispatched" and get a machine answer.

## Decision

One frozen vocabulary, `DISPATCH_REJECT_REASON` in `src/foundation/loop-state.mjs`, names every
dispatch rejection (22 members). The code is named **at the branch that decides the refusal** —
never recovered later by parsing prose. The deferral ledger's `code` is always a member
(`ADMISSION_PROJECT_DIR` / `ADMISSION_WORKSPACE` fold the pass-through domain codes; the
underlying cause survives in the ledger's `reason` prose). The gating codes ride the plan, the
authorize verdict and the refusal outcomes as decision codes; they do not write the ledger, so
no deferral streak or hold bound moves. A parked card takes the code onto `meta.loop_hold_code`
(with `loop_hold_at`), which the doctor's `looping.held` rows and the card wire read; workflow
hold codes keep their spellings on the same marker.

## Why

- **One face.** Multica's `dispatch.ReasonCode` is the benchmark: stable codes judged at the
  branch point, enum-safe (they name decisions, not private facts — no code exposes which
  agent or platform failed to exist). The existing spellings stay: in-flight ledgers carry
  them, and `deferralHoldBound` keys the tighter dispatch bound on `DISPATCH_FAILED`, so a
  rename would silently flip held-streak bounds on state the previous build wrote.
- **Foundation owns it.** The claim-identity gates live in `foundation/scheduling.mjs`, which
  may import nothing from `src/` outside foundation; `loop-state.mjs` is already the loop
  vocabulary's one source and the literal guard's owner
  (`test/verify/loop-vocabulary-literals.test.mjs` now derives seven vocabularies).
- **The hold marker is the wire face.** The board write a refusal can produce is the park;
  stamping its code there makes the rejection machine-readable where a human must act, and
  closes the doctor's documented gap (holds without `loop_hold_code` were invisible to
  `looping.held`). No route, wire shape, error code or migration changes.

## Consequences

- A new rejection site names a member (or adds one to the enum) — the literal guard rejects a
  re-spelled string, and `ADMISSION_FAILED` denies anything unmapped by default.
- The two folded ledger codes change what new deferral rows and doctor rows show; the prose
  keeps the `PROJECT_DIR_*` / `WORKSPACE_*` cause. All folded codes ride the default hold bound
  (five), as every pass-through code already did.
- The turn-failure `failure_reason` (BM-03's settled-turn classifier) is a **different family**
  on the same organizational face: one frozen vocabulary, a code named at the deciding branch,
  an unknown denied by default. The two must not merge.
- Workflow-channel hold codes (`rework_cap`, `no_progress`, …) are still literals beside their
  writers; converging them is a separate card — they are workflow decisions, not dispatch
  rejections.
