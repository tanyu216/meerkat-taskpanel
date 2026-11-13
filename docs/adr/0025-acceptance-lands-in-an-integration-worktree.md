# 0025 — Acceptance lands in the project's integration worktree

- **Status:** Proposed
- **Context:** The loop merged a lane branch into the project checkout's current
  branch. That checkout is the human's own tree, so any uncommitted change there
  (`WORKSPACE_TARGET_DIRTY`) refused every landing, and a retry could not happen
  without touching the human's work. A content conflict was also staged in that
  same tree until it was aborted.
- **Decision:** Landing has two strategies, selected by
  `MEERKAT_TASKPANEL_LANDING` / `--landing`:
  - `integration` (the default) merges the lane in the loop's own detached
    worktree at `<project>/.worktrees/.integration`, synced to the integration
    branch (`merge_ref`, else the checkout's current branch), then advances that
    branch to the merge commit. When the primary checkout holds the branch the
    loop fast-forwards it (`git merge --ff-only`); git itself refuses when a
    local change would be overwritten, which is an environmental retry, not a
    forced write. When the checkout is on another branch the loop moves the ref
    with an old-value-checked `git update-ref` and writes no checkout. A branch
    checked out in a *third* worktree is left alone
    (`WORKSPACE_TARGET_IN_USE`).
  - `checkout` is the old behaviour, kept as an opt-out: merge directly in the
    project checkout and refuse a dirty one (`WORKSPACE_TARGET_DIRTY`).
- **Why:** The human's uncommitted work no longer blocks a landing and is never
  overwritten; a merge conflict is aborted inside the loop's own tree, so it
  never reaches the human's checkout. The merge is idempotent, so an
  environmental failure (`TARGET_BUSY`, `TARGET_IN_USE`, `TARGET_UNREADABLE`) is
  retried by recomputing the same landing on the next tick.
- **Considered options:**
  - *Always move the ref with `update-ref`* — rejected: a branch cannot be moved
    under a checkout that holds it without desynchronising the index and working
    tree (git then stages the landing's reversal). The fast-forward is the only
    operation that moves the ref, the index and the tree together while refusing
    to overwrite a local change.
  - *A fresh worktree per landing* — rejected: rebuilding a checkout per card is
    too expensive; the one tree is reused and force-synced before each merge,
    which also clears a merge state a crashed landing left behind.
  - *Keep the in-checkout merge only* — rejected: it is the failure this card
    removes; it survives as the `checkout` strategy.
- **Consequences:**
  - The integration worktree persists under `.worktrees/`, so `.worktrees/` must
    be ignored by the project; it appears in `git worktree list` and in
    `taskctl worktree list` (detached, not loop-branch-owned).
  - `meta.landed_sha` is the merge commit the integration worktree produced, and
    `taskctl doctor` judges `unlanded` against the integration branch
    (`merge_ref`, else `HEAD`), not against the checkout's branch.
  - A `checkout`-strategy project keeps the old failure semantics; the two are
    never mixed within one landing.
  - The per-card lane lifecycle (create, rework reuse, cleanup order) is
    unchanged.
