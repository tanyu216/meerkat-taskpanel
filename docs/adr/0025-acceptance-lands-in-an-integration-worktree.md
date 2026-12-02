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
    branch to the merge commit. When the primary checkout holds the branch and
    the fast-forward touches none of the human's work — no dirty path, tracked
    or untracked, that the incoming delta writes — the loop fast-forwards it
    (`git merge --ff-only`); any dirty path outside that delta is left in place.
    When it holds the branch with a path the delta would overwrite, the checkout
    is **not written**: the landing defers (`WORKSPACE_TARGET_BUSY`), an
    environmental retry, because a fast-forward — even one git judges safe
    against that path — would move HEAD and the index under the human's work.
    When the checkout is on another branch the loop moves the
    ref with an old-value-checked `git update-ref` and writes no checkout. A
    branch checked out in a *third* worktree is left alone
    (`WORKSPACE_TARGET_IN_USE`).
  - `checkout` is the old behaviour, kept as an opt-out: merge directly in the
    project checkout and refuse a tracked change or an untracked file the
    incoming diff would overwrite (`WORKSPACE_TARGET_DIRTY`).

  The dirt test is one predicate shared by both strategies: a dirty path,
  tracked or untracked, blocks only where the incoming diff writes it, beneath
  it or in a parent directory; anything else is left in place and git's own
  refusal is the last safety net. TP-0295 narrowed this from "any uncommitted
  line" for untracked files, which let a runtime's or editor's untracked
  dot-file stall approved landings for hours. TP-0553 applied the same rule to
  tracked paths, which had stayed "always blocks": a bulk tooling update in
  `.claude/skills/` stalled eleven landings for a day because the merge never
  wrote those files. A path the diff cannot be read for, or one the reader
  cannot parse, still blocks.
- **Why:** The human's uncommitted work never blocks the *merge* and is never
  overwritten; a merge conflict is aborted inside the loop's own tree, so it
  never reaches the human's checkout. A tracked change the delta writes can
  still postpone the *publish* while the checkout holds the integration branch,
  which is the price of never writing over the human's work; a tracked change
  the delta does not write no longer does. The merge is idempotent, so an environmental failure
  (`TARGET_BUSY`, `TARGET_IN_USE`, `TARGET_UNREADABLE`) is retried by recomputing
  the same landing on the next tick.
- **Considered options:**
  - *Always move the ref with `update-ref`* — rejected: a branch cannot be moved
    under a checkout that holds it without desynchronising the index and working
    tree (git then stages the landing's reversal). The fast-forward is the only
    operation that moves the ref, the index and the tree together, so it is used
    only when the checkout carries no work the fast-forward would disturb.
  - *A fresh worktree per landing* — rejected: rebuilding a checkout per card is
    too expensive; the one tree is reused and force-synced before each merge,
    which also clears a merge state a crashed landing left behind.
  - *Keep the in-checkout merge only* — rejected: it is the failure this card
    removes; it survives as the `checkout` strategy.
- **Consequences:**
  - The integration worktree persists under `.worktrees/`, so `.worktrees/` must
    be ignored by the project; it appears in `git worktree list` and in
    `taskctl worktree list` (detached, not loop-branch-owned). The cleanliness
    read excludes `.worktrees/` so that a project missing the ignore entry does
    not read as permanently dirty.
  - While the primary checkout holds the integration branch with a tracked
    change the incoming delta writes, landings defer. A human who wants the loop
    to keep landing either commits/stashes that path, or moves the primary
    checkout to another branch (the publish then goes by `update-ref` and the
    checkout is not written at all). A tracked or untracked path outside the
    delta no longer defers: the fast-forward leaves it dirty, as git would.
  - `meta.landed_sha` is the merge commit the integration worktree produced, and
    `taskctl doctor` judges `unlanded` against the integration branch
    (`merge_ref`, else `HEAD`), not against the checkout's branch.
  - A `checkout`-strategy project keeps the old failure semantics; the two are
    never mixed within one landing.
  - The per-card lane lifecycle (create, rework reuse, cleanup order) is
    unchanged.
