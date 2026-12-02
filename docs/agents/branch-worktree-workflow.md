# Branch & worktree workflow

The ref values live in the project map, not here; `CLAUDE.md` states them for orientation.

## The branches

- The integration branch is the only development branch, and both the ref a change starts from
  and the ref it lands on.
- The release line is protected: it advances only by merging the integration branch, and only
  after the user confirms.
- `CHANGELOG.md` is written only on the release branch (`release/vX.Y.Z`), never on the
  integration branch and never on a feature branch; `[Unreleased]` stays empty between releases.

## The worktree rules

1. Parallel work never happens in the primary checkout; it happens under `.worktrees/`.
2. Ownership partition: `lane/<ref>[-r<round>][-<slug>]` belongs to the loop. The slug is the
   card title as lower-case ASCII words (at most 40 characters); a title with no ASCII word
   leaves the identifier-only name. A session never creates, reuses, commits to or deletes a
   lane worktree. Human work uses `<type>/<slug>`; never name a session worktree after a card
   id.
3. Cards branch from the project's declared `base_ref` and land on `merge_ref`; read both with
   `taskctl project map show <id> --json`. Landing happens in the loop's own
   `.worktrees/.integration` worktree on the `integration` strategy (the default), then the
   `merge_ref` branch advances; the primary checkout is never merged into, so an uncommitted
   change there cannot block the merge or leave a conflict. It is fast-forwarded only while it
   holds `merge_ref` and the write touches none of the human's work — no dirty path, tracked or
   untracked, that the incoming delta writes; any dirty path outside that delta is left in place.
   A checkout carrying a path the delta writes is left untouched and the landing retries later.
   `--landing=checkout` restores the old in-checkout merge. A **rework** round
   (the loop rejected the delivery the round before) reuses the rejected round's
   `lane/<ref>` worktree, branch and uncommitted work instead of creating
   `lane/<ref>-r<round>`; do not create or move that tree by hand.
4. Landing order: merge first, then `git worktree remove`, then the lane branch. A worktree with
   uncommitted changes is never removed. After the merge the loop's patrol closes the lane out:
   a clean, merged lane is removed within a tick, directory, `.git/worktrees/<slug>` entry and
   `lane/…` branch together. A dirty or unmerged lane is kept and reported with its card and
   owner. A card that is gone from the board leaves an orphan lane, removed only after a one-hour
   grace and only while it is clean and merged. A half-cleaned state — a `prunable` registration,
   a directory whose `.git` link is dangling, or a lane branch without its worktree — is repaired
   on the next patrol, under the same card-state rule: its directory and branch are removed only
   when the card is terminal (branch proven merged) or confirmed gone past the grace; a live
   card's or an unknown card's broken lane is kept and reported. `taskctl worktree sweep --dry-run` reports what the loop would remove and
   what it keeps; a session's own sweep never removes a lane.
5. `.worktrees/` and `.claude/worktrees/` belong in `.gitignore` and `.dockerignore`; a session
   worktree is never registered in the loop's `workspaces.json`.
6. **Off switch:** deleting this file removes the project from the guard's protected set;
   existing worktrees are never deleted by that act.
