# 0026 — Parent fan-in is 32

- **Status:** Accepted (2026-11-16)
- **Context:** `RELATION_FANIN_MAX` was 8, so a ninth child forced a nested container. The
  evolution design (ADR 0027) reuses the existing container and rollup model; 8 is smaller than
  the review/rollup budget can safely carry, and the human chose 32 so a container can hold a
  realistic increment without a sub-container. The cap is still a **structural** bound on one
  parent's direct children, not a budget on total cards or rounds.
- **Decision:** `RELATION_FANIN_MAX` is **32**, enforced in `src/foundation/constants.mjs` and in
  the `tr_rel_parent_guard` trigger (migration `0008_relation_fanin_32.sql`). The chain-depth cap
  stays 8 (`RELATION_CHAIN_MAX`). A rollup has at most 32 evidence anchors, one per done child
  (ADR 0024); 32 child lines plus up to 20 criteria stay under `REPORT_MAX_ITEMS = 64`.
- **Why:** It keeps the rollup/review proof shape bounded and provenance-bearing while removing
  the need for a sub-container at nine children. The board already refuses more than one parent
  per child, cycles, and chains deeper than 8; fan-in is the one degree bound that makes a
  container's rollup finite.
- **Consequences:**
  - Existing containers may now hold up to 32 direct children; the UI/tree and a reviewer see
    more rows, still bounded by 32.
  - `FANIN_TOO_HIGH` remains the refusal, at 32; `RELATION_CHAIN_MAX` and the chain tests are
    unchanged.
  - ADR 0024's bound is now 32 evidence items; its decision is otherwise unchanged.
  - No data migration: existing edges are untouched; only the trigger is replaced.
- **Alternatives:**
  - **Keep 8.** Rejected by the human: the ninth card forces a nested container for no product
    benefit.
  - **Remove the cap.** Rejected: a rollup would have no finite evidence bound; the report
    limits (64 items / 64 KiB) would truncate it and lose child provenance — the failure ADR
    0024 exists to prevent.
  - **Raise to 64.** Rejected: 64 children plus criteria/checklist would reach the report and
    review-acceptance limits; 32 is the largest round number that still fits.
