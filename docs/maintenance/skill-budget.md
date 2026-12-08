# The board skill's markdown budget

`test/skill/skill-layout.test.mjs` holds the markdown under `skills/meerkat-cli/` to one size bound
— currently **248,000 B**. The test comment names only the current cap; this page owns the
history and the rule.

## The rule

The cap bounds growth; it is not a target. When a change would exceed it:

1. **Trim.** Prefer cross-file duplicates — the same sentence in a scenario page and a deep
   reference, or a command synopsis repeated from `references/cli.md`. A trim must leave the
   skill's tests green at the delivered sha.
2. **Record a waiver.** If trimming cannot reach the cap inside the card that needs the
   growth, write a row in § Waivers below — the card, the measured bytes, the cap, and the
   reason — and leave the test's bound unchanged. The waiver is an E4 decision recorded by the
   human or the director, never a silent edit to the test.

Raising the bound itself is a recorded decision, not a work step: it needs the same E4 waiver
row, and the new bound is the measured union, never a round number chosen ahead of the tree.

## Measured raises

The bound follows the measured tree at each accepted union. This is the history the test
comment used to carry, kept here so a later raise has its precedent:

| Raised | Cause | Measured |
|---|---|---|
| 230 → 232 KB | TP-0033 (loop fields, 456 B) and TP-0125 (claim-cycle exits, 947 B) documented themselves in the skill | — |
| 232 → 233 KB | merge `5691d78a` unioned `1ea1d7b4` (231,799 B) and `8b0405e8` (231,807 B) into 232,046 B; neither parent crossed the cap | 232,046 B |
| 233 → 234 KB | merge `1ea44ee7` unioned `7ef49a5a` (232,744 B) and `790124b6` (232,891 B) into 233,580 B; trimmed to 233,416 B | 233,580 B |
| 234 → 235 KB | TP-0175 named the landing hold in `capabilities.md` and `cli/ops.md` (+315 B) on a tree already 17 B under | — |
| 235 → 236 KB | TP-0212 documented the scoped `issue list` reads (`--active`, `--counts`, `--identifier`) | — |
| 236 → 239 KB | TP-0229 documented the fourth card kind (ADR 0027) across four pages | — |
| 236 → 237.5 KB (parallel) | `role record` / `role migrate` named in the CLI reference | — |
| 239 → 241 KB | merge union of the two lanes above | 240,879 B |
| 241 → 242 KB | TP-0242 documented `acceptance_ready`; the union was 411 B over | 241,411 B |
| 242 → 245 KB | TP-0231 added the evolution evaluation gate (`--criterion-command`, `reject_evolution`) across four pages | 244,054 B |
| 245 → 246 KB | merge `a6df0fe9` unioned `8898ba93` (244,593 B) and `d04da144` (244,636 B) into 245,175 B; neither parent crossed | 245,175 B |
| 246 KB held | TP-0236 trimmed cross-file duplicates (command synopses in `cli/*.md`, the duplicated claim block, repeated ADR 0017 prose) to this size | 242,639 B |
| 246 KB held (again) | TP-0594's refusal row reached 370 B over on a tree 1 B under; r1 raised the bound and was rejected — a raise is a recorded E4 decision, not a work step. R2 trimmed instead: the `capabilities.md` §3a `issue wait` prose restated the deep row in `cli/issue.md` (−551 B), so the cap stands with no waiver | 245,819 B |
| 246 → 248 KB | TP-0589 documented the origin ledger and the dispatch receipt (`wire.md`, `cli.md`) on a tree already 1 B under the cap | 247,648 B |

## Waivers

None on record.
