# Scenario — epic / evolution / rollup

Refines the universal floor in `SKILL.md` and `references/review-protocol.md`; read those first.
Board operations are the `meerkat-cli` board skill's contract.

**Applies to:** an epic, an evolution, a rollup of child cards, or a parent whose conclusion
depends on its children.

## Checks

- Every child has a conclusion: done with evidence, or an explicit disposition.
- Scope coverage: every child the epic promised exists; no silent scope loss and no orphan.
- The rollup is current at the delivered sha, and names each child's conclusion and the
  aggregate.
- Each `done` child's line cites its own `evidence[n]` (or states explicitly that the child had
  no delivery evidence); the rollup's evidence list has one representative anchor per done
  child, not a union of everything they reported.
- A fix child links to the finding that created it; a dropped child is explained.
- Dependency order: a child's conclusion does not rest on an unfinished dependency.

## Blocks APPROVE

- A dropped or orphan child.
- A stale rollup.
- A child with no conclusion.
- A dependency claimed done while it is still open.
- (Evolution) a criterion answered `not_applicable`, `partial` or `not_met`; a `command:`
  criterion with no successful run in the report's anchors.

## Evolution — synthesis, not a child re-review

- The original is `kind: evolution`: judge its **frozen criteria** at this height; the
  children's own reviews already judged their diffs.
- Run each `command:<cmd>` criterion verbatim in the **project directory** (the evolution has
  no lane), inside the review turn's timeout; record the exit code and the observed output.
- A frozen criterion is never `not_applicable`; a cancelled child is not proof.
- `APPROVE` needs every criterion `met`, every command exiting 0, and the rollup faithful to
  the current children and criteria.
- The metric (`meta.metric`/`metric_command`/`metric_round` on the review card) is optional
  observation, never a verdict condition.
- A `REJECT`'s must-fix list belongs to this round; it is not a new frozen criterion.

## Beyond

Cross-epic dependency risk.
