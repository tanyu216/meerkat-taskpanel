# Worktrees and branches in this project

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
   holds `merge_ref` and the write touches none of the human's work — no tracked change, and no
   untracked file the incoming delta writes; any other untracked file is left in place. A
   checkout carrying a tracked change is left untouched and the landing retries later.
   `--landing=checkout` restores the old in-checkout merge. A **rework** round
   (the loop rejected the delivery the round before) reuses the rejected round's
   `lane/<ref>` worktree, branch and uncommitted work instead of creating
   `lane/<ref>-r<round>`; do not create or move that tree by hand.
4. Landing order: merge first, then `git worktree remove`, then `git branch -d`. A worktree with
   uncommitted changes is never removed.
5. `.worktrees/` and `.claude/worktrees/` belong in `.gitignore` and `.dockerignore`; a session
   worktree is never registered in the loop's `workspaces.json`.
6. **Off switch:** deleting this file removes the project from the guard's protected set;
   existing worktrees are never deleted by that act.
