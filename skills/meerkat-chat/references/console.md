# The console: one read of the board, one read of the loop

Two commands answer "what is happening" and "what needs the human". Both are read-only, both
are local, and neither needs `--actor-kind` or a session identity. Run them with `--json`; the
human output is for a person reading a terminal, not for a decision.

```bash
taskctl console --json   # questions waiting on a human + delivered cards
taskctl doctor --json    # the daily inspection: attention, stuck, looping, workers
```

## `taskctl console --json`

The human-owned queue, already filtered to what is actually unanswered.

```json
{
  "ok": true,
  "supervisor": { "...": "the same verdict `taskctl loop` prints" },
  "questions": [
    {
      "ref": "PROJ-0042",
      "title": "…",
      "status": "awaiting",
      "awaiting_reason": "E3",
      "question": "…",
      "asked_at": "2026-11-01T09:12:00.000Z",
      "kind": "awaiting",
      "age_ms": 3720000,
      "answered_pending_release": false
    }
  ],
  "pending_acceptance": [{ "ref": "PROJ-0041", "title": "…", "priority": "medium" }],
  "pending_intake": [{ "id": "…", "project": "PROJ", "created_by": "…", "created_at": "…", "age_ms": 120000, "text": "…" }],
  "dispatch": { "checked": true, "candidates": 0, "todo": 2, "roots": [{ "ref": "PROJ-0010", "status": "blocked" }] },
  "errors": []
}
```

- `kind: "awaiting"` — the card is parked on a human question. A human comment resumes it: the
  turn is interrupted and the next claim is fresh (ADR 0017).
- `kind: "agent-question"` — an `in_progress` card carries a worker question the director has
  not settled. The card needs a requeue after the answer (see
  [`answer.md`](answer.md#answer-an-in_progress-agent-question)).
- `kind: "blocked-decision"` — a `blocked` card whose `blocked_reason` is `decision`: the loop
  parked it (rework cap or review-reopen exhaustion) and posted its question there. The row
  carries `status: "blocked"` and `blocked_reason: "decision"`. **A comment does not resume a
  blocked card** — record the answer and then release it `blocked → todo` in the same act. The
  row disappears once the card is moved.
- `kind: "stall"` — the watchdog's notice that a card stopped making progress and a person is the
  next actor. It is **not a question**: there is no comment to answer. Three fields mislead a
  reader who expects a question row — `question` is a `"<reason>: <next action>"` string,
  `asked_at` is `stall.since`, and `blocked_reason` is `null`; read the reason from the `stall`
  object. It covers a `todo` card nobody claimed, a clarify to answer, a decision still open, an
  out-of-bounds request and an unknown block.
  The console lists only the reasons whose next actor is the human — an **allowlist**:
  `unknown_stall`, `blocked_clarify`, `blocked_decision`, `blocked_out_of_bounds`,
  `blocked_worker_no_delivery`, `blocked_unknown`. A new watchdog reason stays silent until someone decides it warrants waking
  a person.
  Out of the reminder scope: `landing_hold` (the scheduler's; the landing hold's own
  `blocked-external` row is the operator signal and is unaffected), `review_unapplied` (the loop
  recovers it), `awaiting_question` (the awaiting row already carries it), `dependency_stall`
  (dependency waits stay out of `questions` so landing conflicts and real decisions are not
  drowned out; `dispatch` surfaces blocked roots), `blocked_dependency`
  (the blocker card owns it), `blocked_defect` (the fix card), `blocked_external` (the external
  block row), `blocked_resource` (environment and dispatch). `taskctl doctor` still reports every
  one of them under `stalls`.
- `kind: "blocked-external"` — operator work no agent and no board decision can move (a real
  host, a manual acceptance, a restart, a project checkout that must be cleaned). It has two
  origins:
  - a `blocked` card whose `blocked_reason` is `external`: `status: "blocked"`,
    `blocked_reason: "external"`, `question: null`, and `age_ms` measured from `blocked_at`.
    It is listed whether or not a question is present, and it leaves the list only when the
    operator records the result and releases the card.
  - an `in_review` card whose acceptance landing keeps failing because the project checkout is
    dirty (`WORKSPACE_TARGET_DIRTY` under `checkout`, `WORKSPACE_TARGET_BUSY` under the default
    `integration` strategy) or hit a merge conflict: `status: "in_review"`, a non-null `question`
    naming the target directory and files, plus `code`, `project_dir`, `dirty[]`, `conflicts[]`,
    `count` and `age_ms` measured from the hold's `first_at`. Clean the checkout — the next loop
    tick merges and the row clears. **Do not move the card**: a board move bumps the delivery round
    and orphans the report the pending acceptance is bound to.
- `kind: "evolution-confirm"` — a `backlog` evolution draft waiting for a person to freeze its
  goal and criteria; carries an `evolution` facts object. Show the goal and every criterion
  verbatim, then follow [`edit.md`](edit.md#confirm-an-evolution-draft).
- `kind: "evolution-stopped"` — a `todo` evolution the director stopped at a checkpoint round;
  carries `evolution`. Report its rationale and do not resume it on your own.
- `pending_intake[]` — descriptions submitted via intake that the decision lane has not settled
  yet (`id`, `project`, `created_by`, `created_at`, `age_ms`, truncated `text`). Read-only status;
  never a question to answer and never part of watch mode.
- `dispatch` — candidate count and open dependency roots (`checked`, `candidates`, `todo`, `roots[]`, `blocked[]`), populated whenever `todo` cards are blocked even when `candidates > 0` so `canceled` / `in_review` / `blocked` roots stay visible.
- `age_ms` is how long the question has waited (working time in the SLA sense is the
  board's, not this field). `answered_pending_release: true` means a later human comment
  exists but the card is still `in_progress` — the **director owes the release**; do not
  answer the human's reply again.
- `pending_acceptance` is already the human's set: only a `human` card the board marks
  `acceptance_ready` is listed, so `auto`/`off` deliveries and a `human` card whose review round
  is still open never appear. Treat a listed card as ready to accept — the board's own close
  gate derived the field.
- `errors[]` is non-empty when a board read failed. Say that; do not fill the gap with a guess.

A question answered in the board UI is already settled. If a stale snapshot still lists it,
`comment list` shows the human comment; do not ask again.

## `taskctl doctor --json`

One read-only inspection. Start with `attention` and `attention_reasons`; read the specific rows
only for what the human asks about or what the reasons name.

| Key | Meaning | Chat's move |
|---|---|---|
| `attention` / `attention_reasons` | any row below is non-empty | lead with the reasons, in the human's language |
| `ok` | false when a read failed or a project was skipped | report the failure, not health |
| `supervisor` | the loop's verdict (`healthy`, `partial`, `absent`, …) | absent/partial means the loop is not fully running; report, never start it |
| `agents`, `roles` | the resolved scan set and where each role is installed | report a stranded role only when the human asks |
| `patrol` | last-successful patrol marker, age, cadence, `overdue` | `overdue` is a health finding; report it |
| `board` | `total`, `counts` by status, `truncated`, `error`, `code` | `truncated` makes every count a lower bound; `board.code` names a failed read's class (`ENOBUFS`, `ETIMEDOUT`) — a board that outgrew the read is not a board that is down |
| `log` | the bounded tail of the loop log | quote only the lines that explain the finding |
| `queue` | `depth`, `pending`, `processing`, `failed` | failed rows are the loop's to retry; report |
| `dispatch` | candidate count per scan role and the root cards holding blocked `todo` work (`roots[].ref`/`status`, `blocked[]`), explained even when `candidates > 0` | answers `poll: 0 action(s)` and surfaces non-waiting roots (`canceled`, `in_review`, `blocked`) while other work runs; for a `canceled` root, advise removing the `blocks` edge or reopening; `truncated` means more may be blocked |
| `subagents` | live and total subagent rows | context for a stalled fleet |
| `stuck_cards` | stale or unreadable heartbeat on claimed cards | name holder and age; never heartbeat or steal |
| `undispatched_claims` | a stale claim whose handoff rows are all terminal (or absent): nothing left to dispatch it | show the last row's status/attempts/`last_error`; this card waits for a human, not for the stale recovery |
| `looping` | cards going round the same loop, including `held` cards the loop already parked (`meta.loop_hold_code`, blocked) | explain the pattern; the fix is a decision — never move a held card back without one |
| `looping.awaiting` | cards parked on a human question (`awaiting_reason`, age) | surface them in the human's waiting register |
| `looping.question_lane` | director rows that exhausted their two attempts (question, route or triage) | explain the failed turn; a route card is parked, a question card still waits, a triage leaves the producer `done` |
| `looping.unowned` | `todo` cards nobody owns past the route window | the routing table has no shape for them — ask the human to assign |
| `looping.orphaned` | processing rows whose agent child outlived the two-hour stale-claim fallback | report; do **not** re-dispatch the card under a live child |
| `looping.landing_conflicts` | a card whose lane conflicted at landing twice or more (`rounds`, `last_round`) | the loop already reopened it for a merge-resolution round; the fix is the worker's merge, not a board move |
| `landing_blocked` | `in_review` cards whose acceptance landing is held by a dirty project checkout (`code`, `project_dir`, `dirty`, `count`, `age_ms` from `first_at`) | name the checkout and the dirty files; cleaning it lets the next tick merge — never move the card |
| `waiting.in_review` | delivered cards awaiting acceptance | feed the human's waiting register |
| `review_unapplied` | `in_review` review cards carrying a delivered report for their own round past the threshold (`round`, `age_ms`) | a verdict the loop never applied or re-dispatched — report it; do not apply it yourself |
| `blocked_acceptance` | the board refused a close; the card still carries the marker | show the refusal and what it demands |
| `stalls` | the watchdog's active records (`ref`, `status`, `reason`, `since`, `age_ms`, `next_action`, `paths`) | the console lists only the reasons whose next actor is the human; the doctor lists every reason. A reason the console did not announce belongs to the loop or to another card — report it, never move the card on your own |
| `handoff_unconsumed` | an accepted producer's required handoff has no decision for its round | report; the director creates the proposed card, or the human records that none is needed |
| `unlanded` | `done` cards whose lane branch is not in the project's branch | report; the fix is a git merge |
| `workspaces` | stale workspace registry records | report |
| `workers` | blocked, stale, missing-worktree worker records | report; never restart a daemon |
| `errors`, `skipped` | reads that failed, projects that could not be inspected | these are findings too |

## The abnormal-card playbook

**Stuck (`stuck_cards`).** The holder's heartbeat is older than the stale bound, or unreadable.
Show the card, the holder, the last heartbeat and what is left. The thresholds (re-claim by the
holder, the stale pool, takeover) are the board skill's
[§5](../../meerkat-cli/references/lifecycle/claims.md#5-claims-and-heartbeats); quote them rather
than inventing a number. Do not heartbeat, re-claim or steal — the loop owns stale recovery,
and a chat-side pulse would hide the problem. If the human asks to recover it, the director's
operational rules apply, not yours.

**Undispatched (`undispatched_claims`).** The card is claimed, its heartbeat is stale, and every
handoff row for it is terminal (or there is no row): the stale recovery has nothing to re-dispatch
and only a human move frees it. Show the last row's `status`, `attempts` and `last_error` — a
`failed` row at its attempt bound is the loop's execution hold, not a transient hiccup. Report it;
releasing the card is the human's explicit act.

**Blocked.** Read `issue list --status blocked --json`; for each, `issue get <ref> --json` and
`relation list <ref> --json`. Show `blocked_reason`, the open `blocked_by` predecessor and the
age. Never unblock a card behind the human's back: when they confirm the blocker is gone,
`taskctl --as-human issue move <ref> todo`.

**Blocked acceptance (`blocked_acceptance`).** The card was moved toward `done` but the gate
refused, and the marker stayed. Read the current report and the last comments; name the missing
or failing acceptance item. The fix is evidence or a rework, not a retry of the move.

**Looping (`looping`).** The heuristics are review thresholds, not verdicts: a rework round
count, repeated review reopens, repeated dispatch rows, repeated failed subagents, repeated
landing conflicts. Explain which pattern fired and what it usually means (a requirement nobody
can satisfy, a review disagreeing with the plan, a worker that cannot start, a lane that no
longer merges the integration branch). The next act is a human decision — reject, cut scope,
reassign, or fix the environment; a landing conflict is already back in the worker's hands.

**Unlanded (`unlanded`).** A card is `done` but its lane branch is not in the project's current
branch. Report the branch and the worktree path. The fix is a merge in git; chat never merges.

**Workers (`workers`).** A worker record that is blocked, stale, or points at a missing worktree.
Report the key, card and last error. Do not stop, start or restart the pool from here.

**Queue (`queue.failed`).** Handoffs that exhausted their attempts. Report the card and the
error; the loop's budget owns the retry.

**Truncated board.** `board.truncated: true` means the **active** page is short of the board's
`active_total` — an exact reading, not a page-cap heuristic. Say "at least `board.read` of
`board.active_total`" and name `--board-limit`; never present the page as the complete board.

## Presentation

Keep the digest short enough that the human reads it:

```text
Waiting on you:
- PROJ-0042 (awaiting, E3, 3 hours) — question: …; answering it returns the card to todo.
- PROJ-0041 (in_review, acceptance_mode=human) — current-round report covers 4/4 items; waiting for your acceptance.

Stuck (needs you):
- PROJ-0039 (todo, unknown_stall, 5 hours) — nobody claimed it; dispatch or release it.
- PROJ-0044 (blocked, blocked_clarify, 2 hours) — an open question only you can answer.

Worth a look:
- PROJ-0038 heartbeat stopped 41 minutes ago (assignee=developer); the loop's stale recovery owns it, I did not touch it.
- PROJ-0035 is done, but lane/PROJ-0035-fix-rail is not merged into dev.
```

The order is the human's attention order: questions, acceptance, stalled cards, then health.
Each line names the card, the state and the next act — never just a status word. A stalled card
is announced once per `(reason, since)`; it does not wait its turn behind the one-card-at-a-time
answer flow, because there is nothing to answer. The example is English for readability; write
the report in the human's language.
