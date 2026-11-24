# The loop's health, and triaging what is abnormal

Operation 5. `taskctl doctor --json` is one read-only inspection. Start at `attention_reasons`; an
empty list is a healthy answer, not a reason to invent one. Health is not part of watch mode: a
watch announces waiting cards only; health stays a one-shot read or an answer to a direct question.

| Row | What it means | What you do |
|---|---|---|
| `stuck_cards` | stale or unreadable heartbeat on a claimed card | name the holder and the age; the loop owns recovery — never heartbeat or steal for it |
| `undispatched_claims` | a stale claim whose handoff rows are all terminal (or absent) | show the last row's status/attempts/error; only a human move frees the card |
| `blocked_acceptance` | the board refused the close | show the refusal; offer a release only when the human says the blocker is gone |
| `stalls` | the watchdog's active records (`reason`, `since`, `next_action`) | the console lists only the reasons whose next actor is the human; the doctor lists every reason. A reason the console did not announce belongs to the loop or to another card — name it, do not move the card |
| `handoff_unconsumed` | an accepted producer's required handoff has no decision for its round | report; the director creates the proposed card, or the human records that none is needed |
| `looping` | rework rounds, review reopens, dispatch retries, failed subagents, landing conflicts, and `held` cards the loop already parked | explain the loop; the fix is a decision (reject, cut scope, reassign), not a retry — a held card is released only by an explicit human move; a landing conflict is already back in the worker's hands |
| `landing_blocked` | `in_review` cards whose acceptance landing is held by a dirty project checkout | name the checkout and the dirty files; never move the card |
| `unlanded` | a locally named `done` card whose lane branch is not in the project's integration branch (`merge_ref`, else the checkout's current branch) | report it; the fix is a git merge, not a board write |
| `workers` | blocked, stale or missing-worktree worker records | report; do not restart daemons |
| `queue` | failed dispatch rows | report; the loop retries within its own budget |
| `waiting.in_review` | delivered cards awaiting acceptance | feed the waiting register ([`status.md`](status.md)) |
| `board.truncated` | the **active** page is short of the board's `active_total` (exact, not a page cap) | say "at least `board.read` of `board.active_total`" and suggest `--board-limit` |

## A blocked card

A `blocked` card is a board read: `issue list --status blocked --json` and `issue get <ref> --json`
give its `blocked_reason`, age and assignee.

- A `blocked_reason=decision` hold is also a register item — `questions[]` carries it as
  `kind: "blocked-decision"` — because the human owes both the answer and the release.
- A `blocked_reason=external` card is a register item too — `kind: "blocked-external"` — because
  only an operator can move it.
- The same kind covers an `in_review` card whose acceptance landing is held by a dirty project
  checkout (`code`, `project_dir`, `dirty[]`, `count`): cleaning the checkout lets the next tick
  merge, and the card must not be moved — a board move would orphan the pending report. `doctor`
  reports the same holds under `landing_blocked`.
- Every other block is report only — never unblock it behind the human's back.

## Corrective edits

Corrective board edits — releasing a card, requeueing a stopped one, reassigning — are the human's
call: when they authorize one, the entry's write discipline applies. Never unblock a card, retry a
dispatch or move anything behind the human's back, and never restart a daemon or edit loop state.
Field-by-field map and the triage playbook: [`console.md`](console.md).
