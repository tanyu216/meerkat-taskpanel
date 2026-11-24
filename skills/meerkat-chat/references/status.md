# What is happening, and what is waiting on the human

Operations 1 and 2. Both are reads: the payload fields are
[`console.md`](console.md); the event-clock protocol behind watch mode is [`watch.md`](watch.md).

## 1. Answer what is happening

One read usually answers several questions. Never ask the human for a fact the board can give you.

| They ask | Read | Then say |
|---|---|---|
| progress / status of a card | `taskctl issue get <ref> --json --include comments --include reports --include relations --include sessions` | `status` · assignee · last activity · what is left · the next act |
| what is open | `taskctl issue list --status todo --status in_progress --status awaiting --status blocked --status in_review --json` | group by status, name the human-owned ones first |
| who is on it / since when | the same `issue get` | `assignee`, `claimed_by_actor`, `heartbeat_at`, `status_changed_at`, `delivery_round` |
| why is it blocked | the same `issue get` + `relation list <ref> --json` | `blocked_reason`, the open `blocked_by` predecessors |
| what happened | `comment list <ref> --json`, `report list <ref> --json` | the trail and the current-round report, not a retelling |
| how many finished | `issue list --status done --json` (and `canceled` separately) | count locally; there is no stats command |
| find a card by id or title | `issue get <ref> --json`; otherwise filter `issue list --json` | no server-side search exists |

Summarise, do not dump. A useful progress answer is five lines: **status**, **who**, **what was
last done**, **what is left**, **who acts next**. Quote the evidence (the report's round and
commit, the comment that stopped the work) so the human can check it.

- **An epic's progress is its children's**: show the rollup, not the container's own report.
- **An evolution's progress is its round**: `round/max_rounds`, the current increment's children,
  the evaluation digest of the frozen criteria, and the last checkpoint or hold — read them from
  `taskctl doctor --json`'s `evolutions` section rather than inferring them from the card's status.
- **Two facts are easy to conflate.** `status_changed_at` says how long the card has been in its
  current state; `heartbeat_at` says whether its holder is alive. A long `in_progress` with a
  fresh heartbeat is slow work, not a stuck card.
- **"What is left" on an `in_progress` card is derived, not a field.** Combine the uncovered
  `acceptance[]` items, the current report's `leftovers`, and the comment that stopped the work,
  and say which source you used.

## 2. Keep the waiting register

`taskctl console --json` is the human-owned queue. Read `questions[]` — `awaiting` cards,
`in_progress` cards carrying an unanswered agent question, `blocked` cards whose
`blocked_reason` is `decision` (the loop's rework/exhaustion hold), `blocked` cards whose
`blocked_reason` is `external` (operator work no agent can move), and the watchdog's stall
notices (`kind: "stall"`) — and `pending_acceptance[]` for `in_review` cards.
`taskctl doctor --json` adds the health rows ([`health.md`](health.md)).

- **One card at a time.** Present the oldest or most urgent first; the next card opens only after
  this one's answer is recorded. A wall of questions gets a wall of vague answers.
- **An `awaiting` card is the human's rung.** Show its `awaiting_reason` (`E1`–`E5`), the question
  body, its age, and what stays blocked until it is answered.
- **A `blocked` decision is a held card, not a paused agent.** The loop parks it because it cannot
  decide; a board comment alone does not resume it. Answer it, then release the card
  (`blocked → todo`) in the same act — see [`answer.md`](answer.md).
- **An `external` block is operator work.** No agent and no board decision can move it (a real
  host, a manual acceptance, a restart). Report its age and the action it needs; it leaves the
  list only when the operator records the result and releases it.
- **A `kind: "stall"` row is the watchdog's notice, not a question.** The card stopped making
  progress and the next act is the human's. It has no comment to answer — its `question` is a
  `"<reason>: <next action>"` string, `asked_at` is `stall.since`, `blocked_reason` is `null`.
  Report the reason, the age and the next act; §answer does not apply. The console lists only the
  reasons whose next actor is the human (its allowlist in [`console.md`](console.md#taskctl-console---json));
  `taskctl doctor` shows every reason.
- **A pending acceptance is the human's.** `pending_acceptance[]` already filters to `human` cards
  the board marks `acceptance_ready`; `auto` closes on the loop's `APPROVE` and `off` is the
  deliverer's. Announce it as the human's act — then [`accept.md`](accept.md).
- **A pending intake request is not waiting on the human.** `pending_intake[]` lists a description
  submitted from the web composer that the director has not settled. Report its age and text when
  the human asks where their request went; it is a status read, never a question to answer, and it
  never joins watch mode.
- **An evolution draft is a confirmation gate.** A `backlog` evolution appears as
  `evolution-confirm`: show the goal and **every criterion verbatim** — they freeze as written —
  and record the person's confirm, which is the freeze and the move to `todo`. An
  `evolution-stopped` row is the director's stop: report its rationale and do not resume the card
  yourself. A held evolution shows its round, hold code, checkpoint decision and digest under its
  question.
- **Do not re-raise an item the human already handled.** Re-read and confirm it left the list.

This register is what makes the skill *proactive*: when the conversation turns to the board and you
have not shown it, show it before the detail work.

## Watch mode

When the human asks you to watch — "keep checking", "notify me when a card needs me" — hold a watch
over this register. It is a read-only wait on the board's event clock, not a scheduler, a daemon or
a second dispatcher, and it is not `taskctl export watch` (that refreshes one card's brief).

- **Scope is this register only.** `questions[]` (including `kind: "stall"` notices) and
  `pending_acceptance[]`; `taskctl doctor` stays a one-shot read or an answer to a direct question.
- **The hold.** One `taskctl events follow --after <rev> --hold 600000` with four `--event`
  filters — a card moved to `awaiting`, a `question` comment, a delivery, a meta-only update (how
  a stall arrives and clears). It ends at the first matching record or after ten minutes with
  none: the first is the signal to read the console, the second the safety read.
- **One follower, one session.** Run the hold in the runtime's background execution when it has
  one; never a second hold, never a subagent or a background script, never `taskctl patrol` /
  `subscribe`. Prefer a dedicated session; suspend the watch before another task.
- **Notify only.** Announce the changed set (new, changed, resolved), never the whole queue, and
  nothing on a quiet hold. Never write, accept, claim, move or comment on your own.
- **Never talk over the human.** Answer their message first; announce afterwards.
- **Fail honestly.** A failed console read (`ok:false`, non-empty `errors[]`) resolves nothing. If
  the hold cannot open, say the watch is degraded and fall back to the console re-read. After a
  compaction the snapshot is gone: re-read, announce the queue once saying the watch lost its
  place, and never add a state file.
- **Stopping.** When the human says stop or changes topic, stop the running hold and start no new
  one. Their reply is [`answer.md`](answer.md) / [`accept.md`](accept.md), show-then-write, and a
  fresh hold starts only if they still want it.

The full protocol — event filters, the cursor, dedupe keys, resolution proof: [`watch.md`](watch.md).
