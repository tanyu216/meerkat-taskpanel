# The card lifecycle: flow A, flow B and the workflow pass

A card moves through a whitelisted set of statuses, accumulates evidence for exactly one
delivery round at a time, and is closed by an authority check that reads the card's own mode.
Two flows share that machinery: a **flow-A** card is the work; a **flow-B** card is the
independent review of one delivery of it. This page is the design of both flows and of the
workflow channel that joins them.

It is a design page, not a procedure. The state model is stated here; the installed board
skill ships the board's side of it as its **deployed contracts**
([`lifecycle/transitions.md`](../skills/meerkat-cli/references/lifecycle/transitions.md) and its
sibling `lifecycle/` pages, including
[`lifecycle/review.md`](../skills/meerkat-cli/references/lifecycle/review.md)), and the `reviewer`
role skill ships the reviewer's own protocol. The acceptance model
is [acceptance.md](acceptance.md); when the passes run is [scheduling.md](scheduling.md); the
wait-time watcher is [sla.md](sla.md). This page states what each mechanism guarantees, where
the guarantee lives, and why it is shaped that way.

The design stance, in four sentences:

- **One whitelist, enforced twice.** Every status move comes from one table in
  `src/core/domain/status.mjs`, and the schema re-encodes the same table as triggers. A raw
  writer meets the machine guarantee, not just the command layer.
- **Evidence belongs to a delivery round.** A report, a waiver and a review card each cover
  one `(card, delivery_round)` pair; when work comes back, the previous round's evidence is
  history rather than proof.
- **A review is a card, not a flag.** The audited card and round are immutable columns, and
  the review travels through the same lifecycle as the work — claimable, retryable and
  crash-recoverable.
- **The board decides, the loop writes.** `issue reconcile --workflow` returns a plan and
  performs no review write; the loop applies it, and closes the review card last.

## Design at a glance

| Component | Home | Invariant it upholds |
|---|---|---|
| **status whitelist** | `src/core/domain/status.mjs`, `tr_tasks_transition` | every ordered pair not in the table is refused |
| **delivery round** | `bumpsDeliveryRound`, `tr_tasks_round_bump` | evidence expires exactly when work comes back |
| **delivery gate** | `src/core/domain/delivery-gate.mjs`, `tr_deliver_gate` | `in_review` needs evidence for the current round |
| **acceptance snapshot** | `src/core/domain/acceptance.mjs`, the acceptance triggers | append-only, locked in review, checked on `done` |
| **claim** | `CLAIM_HOLDING_STATUSES`, `repositories/tasks.mjs#moveCas` | the execution lock lives with the attempt, not the column |
| **review identity** | `src/foundation/review-identity.mjs`, `review_of_id` / `review_round`, the review triggers | one reader, immutable columns, no review of a review |
| **handoff round marker** | `src/foundation/handoff-round.mjs`, `meta.handoff_consumed_round` / `handoff_declined_round` | one reader; the round leads the value and the created refs may follow it |
| **workflow plan** | `src/core/domain/workflow.mjs` | decisions only: reconcile, outcomes, auto-accept, dispatch |
| **workflow executor** | `src/orchestrator/runners.mjs` | bounded writes; the review card closes last |
| **container rules** | `src/core/commands/rollup.mjs` | the board starts and closes an epic; a container is never claimed |

## 1. The record

A card has three independent axes:

- **`status`** — the stage. Seven are stages on the board; `awaiting` is an eighth literal that
  is an *overlay* on an in-progress card, displayed under `in_progress`.
- **`kind`** — `task`, `epic`, `review` or `evolution` (ADR 0014; the fourth kind is [ADR 0027](adr/0027-evolution-is-a-card-kind.md), designed in [evolutions.md](evolutions.md)). A container kind
  (`epic`, `evolution`) changes one edge (`todo → in_review`) and the claim rule (a container is
  never claimable); `review` is tied to the review marker below, and `evolution` carries a frozen
  brief and is create-only. Nothing else.
- **`role`** — the readable word on the wire: `task`, `epic`, `review` or `evolution`. Since
  ADR 0014 it equals the stored `kind` for every new row; only an unresolvable legacy
  `meta.review_of` row keeps `kind=task` while `role` reads `review`.

| Stage | Meaning |
|---|---|
| `backlog` | Not released for work. |
| `todo` | Released and waiting. The only status a card can be claimed from. |
| `in_progress` | Being worked; holds the claim. |
| `in_review` | Delivery evidence attached, awaiting a verdict. |
| `blocked` | Stopped on something external; `blocked_reason` says what. |
| `awaiting` | The same attempt, paused on a human question. Not a board column. |
| `done` | Accepted. Terminal, with one audited exit: reopen to `todo`. |
| `canceled` | Abandoned. Terminal, with the same one exit. |

A `blocked` card may also be **a loop hold**: the board's workflow plan parks a card that
kept coming back (`blocked_reason=decision`, plus a `question` comment,
`meta.loop_hold_round` and the reject-count epoch in `meta.loop_hold_retry_base`), and the
loop parks a card it repeatedly failed to run (`resource`/`external`). The rework hold counts
**review rejections only**, and it reads them from the **record rows**: every applied
rejection posts exactly one `change` comment opening
`VERDICT: REJECT (review <ref>, round <round>).` (`foundation/reject-record.mjs` owns the
shape), and `comments.countAppliedRejections` counts those rows — the comment trail is both
what a human reads and what the guard counts. `meta.review_rejects` stays written as the
migration mirror; a held retry writes neither the marker nor the comment, so landing
conflicts and acceptance refusals still never spend the budget, and a delivered round is
always reviewed before a hold. A hold is cleared only
by a human moving the card back (`blocked → todo|backlog|in_progress`); it never auto-resumes. See
[ADR 0009](adr/0009-a-cycle-stops-at-a-human-decision.md) and
[scheduling.md](scheduling.md#liveness-bounds-every-cycle-has-a-stop).

The whitelist is the whole state machine:

```text
backlog     → todo, canceled
todo        → backlog, in_progress, blocked, canceled        (a container also → in_review)
in_progress → in_review, blocked, todo, backlog, canceled, awaiting
awaiting    → in_progress, todo, canceled
in_review   → done, in_progress, blocked, canceled
blocked     → todo, backlog, in_progress, in_review, canceled
done        → todo
canceled    → todo
```

Three rules outside the table are load-bearing:

- **`x → x` is not a transition.** A stale `in_progress` is recovered with `issue claim`, not a
  self-move.
- **An unknown status is `VALIDATION_FAILED`**, not `INVALID_TRANSITION`.
- **`in_review → canceled` is one move** (TP-0125). It is terminal and does **not** start a new
  round; only the rework exits from `in_review` (`→ in_progress`, `→ blocked`) do.
- **Leaving the claim cycle interrupts the turn** (TP-0125). Any move out of
  `in_progress`/`awaiting`/`in_review`/`blocked` stops the loop's running turn, records the queue
  row `interrupted` (no attempt, timeout or recovery), and discards the worker session and
  transcript — the next claim is a **fresh** conversation (ADR 0017). `in_progress → backlog` is
  a direct edge for the same reason: the `todo` hop would re-enter dispatch on the way out.

The two overlays are additive, never replacements: the **container overlay** (`epic` or
`evolution`) adds one pair, and the **`off`-mode overlay** adds `in_progress → done`. Both are
keyed on an explicitly supplied
`kind`/mode, so a caller that has not read the card gets the base table. That is the
fail-closed direction: an unstated kind or mode is never *more* permissive.

## 2. Flow A: the work cycle

### 2.1 Creation

A card is born in a status that presupposes no work it has not done. `issue create` goes
through the same door for the CLI and HTTP, and applies an INSERT-shaped gate
(`assertCreationGate`):

| Initial status | Result |
|---|---|
| `backlog`, `todo`, `blocked`, `canceled` | allowed for a `task` |
| `in_progress` | `VALIDATION_FAILED` — it is a claim, and a create can neither claim nor be a system start |
| `awaiting` | `VALIDATION_FAILED` — a card is not born waiting |
| `in_review`, `done` | `REPORT_REQUIRED` — there is no evidence yet |
| an `epic` in anything but `backlog` / `todo` | `VALIDATION_FAILED` |

The gate is not a trigger because a create is an INSERT while the delivery gate fires on
UPDATE. The refusal is the *same structured error* a reportless move produces — same code,
same `details`, same repair hint — so the two paths cannot tell a caller different stories.

### 2.2 Claim and the work cycle

`todo → in_progress` **is** the claim: it stamps `claimed_by`/`claimed_at`/`heartbeat_at` in
the same write. Only `todo` is claimable; `issue claim` and `issue move … in_progress` are the
same path, and the assignment check (or an audited `--allow-steal`) runs before the write.

The claim is a lock on *this attempt*, so it lives exactly as long as the attempt:

| Status | Holds the claim? | Why |
|---|---|---|
| `in_progress` | yes | the work is running |
| `awaiting` | yes | the same attempt, paused on a human |
| `in_review` | yes | the same executor's card, handed over for review |
| `blocked` | yes | the same attempt, stopped on something external |
| `todo`, `backlog`, `done`, `canceled` | no — the write releases it | outside the attempt |

`in_review` and `blocked` are inside the cycle because both can be exited back into
`in_progress` (`rework`, `unblock`), and the card that comes back must still be the same
executor's card. Releasing on entry would silently hand the lock to whoever performed the
bounce, and the original executor's next heartbeat would be refused with `EXECUTION_ACTIVE`.

The release on leaving the cycle is not cosmetic: the schema refuses a claim on a `backlog`
card, while `in_progress → todo`, `todo → backlog` and (TP-0125) the direct
`in_progress → backlog` are legal. A leaked `claimed_by` across the two-leg path used to surface
as a raw `CHECK constraint failed` in the UI. A release also **interrupts the running turn** and
discards the session (ADR 0017): the claim and the conversation end together.

Heartbeats refresh `heartbeat_at` and nothing else, only in `in_progress`, only from the
holder. The thresholds are one clock with three readings: the holder may re-claim after ten
minutes, `issue candidates --stale` offers a card after thirty, and after six hours the claim
has rotted — its assignee takes it back as an audited takeover, while any other actor needs
`--allow-steal --reason` (ADR 0015). The six hours are a liveness bound, not a licence to take
somebody else's card.

The dependency rule is a **read** rule: `issue candidates` withholds a card whose `blocks`
predecessor is not `done` (literally `status !== "done"`, so a `canceled` predecessor withholds
too), while `issue claim` / `issue move` do not re-check it. A worker that skips the candidates
read can claim blocked work.

### 2.3 The waiting states

- **`blocked`** is an ordinary state with an optional `blocked_reason`. Entering it does not
  bump the round. `in_review → blocked` does — because the delivery came back, not because it
  was blocked.
- **`awaiting`** is the attention overlay. Only `in_progress → awaiting` enters it, with an
  enumeration (`E1`…`E5`) and, for an agent, a `question` comment written in the same
  transaction. **Any human comment answers it**, whatever its kind, and re-queues the card to
  `todo` in that transaction — the move leaves the claim cycle, so it **interrupts the parked
  turn** and the next claim is a **fresh worker** (same round, same workspace) that re-reads the
  answer from the comments (ADR 0017). The board does not read the prose; the new worker judges
  whether the answer is complete. A `decision`/`confirm`/`change` comment remains the explicit
  record, not the resume gate.

An agent question the **director** can decide is not `awaiting`: the card stays
`in_progress`, the worker holds the turn with `taskctl issue wait` (bounded). The director's
**release** (`in_progress → todo`) **interrupts that turn** — a `note` alone is not a settle —
and the card is claimed again by a fresh session, which reads the answer from the comments. The
same session continues in-turn on `answered` while the claim survives; `escalated`, `moved`,
`timeout` and `error` end the turn, and the session is resumed by id when the answer lands inside
the same claim.

`awaiting → in_progress` is a **resume of the same attempt**, not a rework: the round does not
move and the round's report, once written, still counts. The forbidden exits are the point:
`awaiting → in_review | done` is a delivery-gate bypass, and the whitelist and trigger both
refuse it.

### 2.4 Delivery

A card enters `in_review` only with evidence **for the current delivery round**: a `delivery`
report whose round is the card's current `delivery_round`, or an audited waiver
(`--no-report --reason "<why>"`, at least eight characters) that names the same round. The
waiver is stamped on the row, recorded as `report_waived`, and shown under `report_waivers[]`;
it excuses the delivery gate, not acceptance.

Four shape rules ride along:

- **A path anchor must name its commit.** A report with a `path` anchor and no `commit` anchor
  is `DELIVERY_NEEDS_COMMIT`, because a path is a claim about the working tree and the tree can
  be stashed before the reviewer reads it. Review cards and epics are exempt.
- **An `epic` delivers a rollup.** A report written on an epic is marked `is_rollup = 1`; a
  waiver cannot stand in, because a container has nothing to deliver but its children's work.
  The rollup must name every live child — `done` is `met`, `canceled` is `not_applicable` with
  a reason — and at least one child must be `done`. Each `done` line also cites that child's
  own anchor (`evidence[n]`): the rollup carries one representative anchor per done child,
  chosen by `commit > path > command > coverage`, and a child delivered under `--no-report`
  carries the explicit `no delivery evidence on the child card` marker instead. An uncited
  done child is `ROLLUP_STALE`.
- **A report is part of the move, not a separate step.** `issue deliver` writes the report and
  moves the card in one transaction. `--to done` is the `off` mode's direct acceptance and
  still consults the gate for a non-empty baseline.
- **Prose is Markdown.** A report's `conclusion` and `leftovers`, a comment's `body` and an
  acceptance item's `note` are Markdown and render as such in the drawer. An acceptance item's
  `text` stays plain text because it is the frozen matching key, and a review report's first
  line stays exactly `VERDICT: APPROVE` or `VERDICT: REJECT` — never bolded or headed.

The gate is implemented twice: `assertDeliveryGate` in the domain and `tr_deliver_gate` in the
schema. The trigger covers the UPDATE path; the domain adds the waiver's shape and the
creation gate. Both implementations are checked against each other in
`test/contract/state-machine.test.mjs`.

### 2.5 Acceptance

`done` is the board's acceptance act, and the card's own `acceptance_mode` names who may
perform it. The rules, the three modes and the enforcement layers are
[acceptance.md](acceptance.md)'s subject; the lifecycle-relevant half is:

- From `in_review`, `done` is the ordinary exit. From `in_progress`, it exists only in `off`
  mode.
- An `auto` card's `done` needs a current-round review card that has itself reached
  `in_review` or `done` (`REVIEW_REQUIRED`); a `human` card's needs it **done** (the loop has
  recorded the verdict and closed the review). The service layer additionally requires that
  review's `APPROVE` to cover the baseline. A person closing a `human` card while its review is
  still open gets `REVIEW_PENDING`; an `auto` card's human fallback is allowed once the
  current-round `APPROVE` exists.
- A non-empty acceptance baseline must be covered by the current round's delivery report
  (`ACCEPTANCE_UNVERIFIED` / `ACCEPTANCE_INCOMPLETE`). A waiver excuses the delivery gate, not
  this.
- Both children rules are shared with `in_review`: no child may still be open (`CHILDREN_OPEN`).

`canceled` is abandonment, never acceptance. It is legal from most stages, has no child guard
and needs no evidence, so treating it as "closing" a card silently orphans the work.

`done` and `canceled` are terminal, with one audited exit: **reopen to `todo`**. The reopen
requires a reason, clears the archive, releases the idempotency key and starts a new delivery
round. `in_progress` is deliberately not a reopen target: a reopened card has no claim holder,
and landing there would create an `in_progress` row with `claimed_by IS NULL` — the corruption
the claim invariant exists to prevent.

## 3. The delivery round

A round is the unit of evidence. It is bumped by exactly two families of move:

| Move | Round |
|---|---|
| create | `1` |
| entering `in_review` | unchanged |
| `in_review → in_progress` | **+1** |
| `in_review → blocked` | **+1** |
| `in_review → done` | unchanged |
| `in_review → canceled` | unchanged — terminal, not a rework (TP-0125) |
| `awaiting → in_progress` | unchanged |
| `awaiting → todo` | unchanged |
| `done`/`canceled → todo` | **+1** |
| everything else | unchanged |

The two `+1` families mean the same thing: **the delivery came back**. A rework voids the
previous report *and* waiver; the next delivery needs fresh evidence. A terminal reopen must
bump too, or the old round's report would satisfy the gate for the first delivery after a
reopen.

A round is what four mechanisms key on, and they must agree:

1. the delivery gate (a report for the current round),
2. the review card (`review_round` is the original's audited round),
3. the dispatch idempotency key (`loop-review|<ref>|r<round>`),
4. the SLA suppression (an open review card silences `acceptance_card_creation` for that round
   only).

`taskctl doctor` reads this counter as one of its `looping` signals: a card whose `delivery_round`
has reached the rework threshold is reported (never moved). The round is also the baseline's
lock boundary: the acceptance snapshot is append-only and
frozen in `in_review`/terminal; a rework re-opens it, which is how a rejection's must-fix
items can be appended before the card is re-queued.

An evolution ([ADR 0027](adr/0027-evolution-is-a-card-kind.md)) reuses this counter
as its **evolution round** — one `plan → execute → evaluate → decide` pass — rather than adding
a second counter. Its **safety** cap counts `delivery_round - 1` against `max_rounds` (default
12, hard 64) and never resets; its **slice** counts the rounds since `meta.checkpoint_round`
and only schedules a director checkpoint. Unlike a work card, its per-card rework breaker is
switched off, so only that checkpoint and the no-progress guard stop it
([evolutions.md](evolutions.md)). A review's must-fix items stay in that round's digest and
ledger; they are not appended to an evolution's permanent acceptance.

## 4. Flow B: the review card

### 4.1 Identity

A review card is `kind='review'` (ADR 0014). Its identity is still two immutable columns:

| Column | Meaning |
|---|---|
| `review_of_id` | the internal id of the card it audits |
| `review_round` | the original's `delivery_round` it audits, or `NULL` for a round-agnostic review |

`meta.review_of` / `meta.review_round` mirror the columns for export and readability. The
mirror is **not** a policy input; `meta.flow=B` is a discovery convention, not the predicate.
Every reader — dispatch, outcomes, the SLA patrol, the CLI — goes through
`src/foundation/review-identity.mjs`, so "is this a review card" has one answer.

The structural rules are enforced at creation, in the domain and in triggers:

- the original must be `in_review` at creation, and a supplied `review_round` must equal the
  original's current round;
- a review card is always `acceptance_mode = off` — flow B is never reviewed again;
- a review card is created as `kind='review'` by the `review_of` resolver — an epic cannot be
  claimed, so an epic review would never be woken; a later promotion is unsupported. It may not
  be either end of a `parent`
  edge (the trigger refuses both ends, promoted or not);
- a review cannot be created against a review (`tr_tasks_review_not_review`);
- the marker columns are immutable, so a later PATCH cannot re-point the audit.

A review card also has **its own** `delivery_round`, starting at `1`; the two rounds are
deliberately different. The original's round is `review_round`; the review card's round is the
round its own verdict report is stamped with. A re-dispatch after an unreadable verdict is a
rework of the review card, so its own round bumps and the second verdict needs a fresh report.

On the board it runs the ordinary cycle, with one difference at the end — who applies the last
move:

```text
dispatch                 todo
  claim                  in_progress
  verdict report         in_review
  the loop (or a human)  done
```

`done` is reachable only from `in_review`, so a verdict is a delivery like any other and the
report gate applies to it. The card can also be canceled (its original was canceled), sent back
to `todo` for another review attempt, or canceled in one move (which also interrupts a running
reviewer turn); it can never be reopened, and it is never reviewed again.

### 4.2 Dispatch

The workflow pass dispatches **one review card per `(original, delivery round)`** with the
deterministic idempotency key `loop-review|<ref>|r<round>`. The dispatch predicate is:

- flow A (not a review card), status `in_review`;
- `acceptance_mode` is `auto` or `human` — review is mode-independent; `off` is the one mode
  with no review;
- no non-terminal review card already covers this round (a `done` one is the
  "review finished, original still open" finding; a `canceled` one no longer blocks);
- a reviewer-lane role exists in the local role catalog (its `default_reviewer`, else the
  first reviewer-lane role);
- the reviewer is not the card's own assignee/holder (`self_review_not_independent`).

The review card is assigned to that role. A board with `auto` or `human` cards and no
installed reviewer-lane role reports `dispatch_skipped` (reason `reviewer_not_configured`)
once, naming the projects that are waiting — not silently.

Candidates are ordered by `status_changed_at`, then ref, and sliced by the pass cap. The
decision snapshot is complete by construction (live cards, live reviews, live-epic children
and a live original's resolution cards), so a partial read is not a state the planner handles.
A missing reviewer, a self-review and a capped dispatch are standing states, not findings an
operator can act on in a single tick, so they are logged (or alerted once) rather than notified
every period.

### 4.3 The verdict

The reviewer reports; it moves nothing. It delivers a report **on the review card** whose first
line is exactly `VERDICT: APPROVE` or `VERDICT: REJECT`; everything after that line, plus
`leftovers`, carries the findings.

An `APPROVE` is checked against two baselines before it can close anything:

- the original's frozen acceptance snapshot, and
- the review card's own snapshot (the original's list plus the generic review checklist).

Every item must be answered; each `met` must cite an `evidence[n]` that resolves inside the
report (`no_anchor` / `dangling_anchor` are `ACCEPTANCE_INCOMPLETE`), and the report must carry
at least one `command` anchor, because the reviewer runs the affected checks itself
(`details.reason = "no_command_evidence"`). The gate is the project's declared one
(`project.meta.review_gate`, copied into the review card's description) when there is one;
the reviewer runs the subset the change needs and records the targeted checks. A full gate the
lane cannot run — the push-time container gate (TS-34) — is `n/a — gate outside lane`: an
environmental gap, not a must-fix REJECT. For an epic,
the current-round rollup must still match the children (`rollup_unverified` / `rollup_stale`).

A `REJECT` is never checked for coverage — `partial` / `not_met` is its normal shape — but its
findings must survive the round. A numbered list is appended to the original's frozen
baseline; prose or no findings still appends one pointer item, because silence is the one
outcome a rejection may not have.

### 4.4 What the loop does with each verdict

The board's plan is a function of the **original's mode** and the verdict:

| Original | APPROVE | REJECT |
|---|---|---|
| `auto` | `approve`: close the original, close the review | `reject_task` / `reject_epic` / `replan_evolution`, then close the review |
| `human` | `record_verdict`: record the round-scoped verdict, close the review, leave the original `in_review` | same rejection path; a later `APPROVE` is recorded, never applied |
| `off` | `close_review` only (an ad-hoc review card; the mode owns acceptance) | same |

The executor sequences each one so a crash leaves a recoverable, re-plannable state:

- **`approve`** — write `meta.accepted_by=loop-review`, comment the verdict on the original,
  move the original `in_review → done`, then close the review card. The marker is written before
  the comment so a crash between them is recovered by the `held` marker instead of re-posting the
  note on every pass. When the loop runs with
  per-card worktree lanes, a **landing** step runs first. The default `integration` strategy
  merges the lane in the project's own `.worktrees/.integration` worktree and advances the
  integration branch (`merge_ref`); the human's checkout is fast-forwarded only when it holds
  that branch and the fast-forward touches none of the human's work (no dirty path — tracked or
  untracked — that the delta writes), and is otherwise not written — a path the delta writes
  postpones the landing instead (an environmental retry). A dirty path outside the delta is left
  in place. `--landing=checkout` restores the old direct merge into the project checkout. A **content conflict** is deterministic — re-planning
  re-runs the same merge — so the card is routed back for a merge-resolution round (see below);
  the environmental failures (a dirty checkout holding the integration branch, a checkout that
  cannot fast-forward, a detached or unreadable tree, a branch checked out in another worktree)
  keep the card in `in_review` with its verdict recorded and retry on the next tick (see
  [scheduling.md](scheduling.md)). The acceptance
  then records that merge as `meta.landed_sha` / `landed_at`; a card with no **registered**
  lane has nothing to merge, so it carries neither key — absence means unknown, and
  `taskctl doctor` reports the ones git still finds outside the branch. An `auto_accept`
  lands the same way before its `done` write.
- **`record_verdict`** — comment, write `meta.review_verdict=approve` with
  `meta.review_verdict_round`, close the review card, stop. The person closes the original
  through the ordinary acceptance gate.
- **`reject_task`** — comment the findings with `kind=change`, write `meta.rework_round`, move
  `in_review → in_progress` (the bump is what unlocks the baseline), append the must-fix items,
  move to `todo`, then close the review card.
- **`reject_epic`** — create and link a non-terminal **fix child** first, then reopen the
  container. Without the child, the very next `reconcile` would see every child terminal and
  re-close the container before the fix could be worked.
- **`replan_evolution`** — detach the round's children, write `meta.rework_round` and
  `meta.round_digest`, comment the findings, move the evolution `in_review → in_progress →
  todo`, enqueue the director's `replan` row, then close the review card. A frozen evolution's
  criteria are its permanent baseline, so the must-fix items are **not** appended: they ride
  the action into the replan's `meta.round_digest` (ADR 0027 §6.2). A crash after the markers
  landed but before the moves re-emits the action with `held` and replays only the two-hop and
  the close; the evolution phase re-enqueues a lost row.

The loop always closes the review card it dispatched. A `canceled` original cancels the
review. A review that audited a round the original has moved past is closed as history
(`round_mismatch`) unless the move was its own half-applied rework, in which case the rework is
finished (`reject_task_finish` / `rework_applied`) rather than re-judged.

### 4.5 When there is no outcome: recovery and alerts

The design rule is **alert, never guess**. A verdict the loop cannot apply leaves the review
card in place and raises an alert; the next tick re-plans.

| State | Handling |
|---|---|
| the report has no readable verdict | `verdict_unreadable`, re-dispatch (`reopen_review`) |
| an `APPROVE` that fails coverage or anchor checks | `verdict_incomplete` / `verdict_unsupported`, same bounded re-dispatch |
| the report's author is not the review card's assignee | `review_report_not_by_reviewer`, same bounded re-dispatch |
| the original is not in the snapshot | `original_unseen` — an invariant finding: the complete snapshot always carries a live review's original |
| the original is `done`, the verdict is `REJECT` | `verdict_conflict`, no write |
| the review card is not `in_review` (todo / in_progress / blocked / awaiting) past the aging threshold | `review_aging` |
| the re-dispatch bound (`meta.review_retry`, default two) is exhausted | `review_retries_exhausted`, left for a human |
| the board refuses the acceptance: the original's delivery report cannot close the card | `acceptance_blocked`, routed back as a new round (below) |
| the lane merge conflicts while landing an `approve` / `auto_accept` | `landing_conflict`, routed back as a new round (below) |

**A landing conflict is rework, not a retry.** The merge is aborted before any acceptance
marker is written, and the same two trees and hunks re-plan to the same failure. The executor
comments the conflicting files on the original with `kind=change`, writes
`meta.rework_round = round + 1`, reopens it through the same two-hop
`in_review → in_progress → todo` `reject_task` uses, and closes the review card. The marker is
the round the card is on **after** the first hop: it is what lets the planner finish a
half-applied route, and what makes the next round reuse the same worktree and branch — the
place the worker resolves the merge. An environmental landing failure (dirty, detached or
unreadable checkout) is not a conflict and keeps the card in `in_review` for the next tick.
A **dirty target checkout** (`WORKSPACE_TARGET_DIRTY` under `checkout`,
`WORKSPACE_TARGET_BUSY` under `integration`) that stays dirty is also not silent: the loop
records one hold per card round (target directory and dirty paths) and, after three consecutive
failures, lists it
in `taskctl console` as external operator work and in `taskctl doctor` as a `landing_blocked`
row. The card is not moved — `in_review → blocked` would bump the delivery round and orphan the
report the pending acceptance is bound to. The retry is the recovery probe: a clean checkout
merges on the next tick and clears the hold.

**The loop's own `.meerkat/` is not the human's work.** The board rewrites
`.meerkat/<identifier>/card.md` from the event stream, so a project that tracks the export would
otherwise read the board's own bookkeeping as an uncommitted change and defer every landing
(TP-0392). The dirt predicate drops any tracked path the incoming delta does not write — the
export and an unrelated in-flight edit alike (TP-0553) — and the hold's path list names only the
paths the merge would touch. A process-directory path the delta touches still defers (the merge
would overwrite it), and an unreadable delta or an unparseable status record still blocks. When the
project tracks **no** path under `.meerkat/`, the first card write appends the whole directory to
the clone's `info/exclude` — local, never committed, shared by every linked worktree. A project
that tracks any path opts out of the exclude; `taskctl doctor` reports those paths as
`runtime_tracked[]` informationally, with no hold and no attention. The board never commits the
directory, and no user action is required for the default.

**A stall is visible at the symptom level.** The patrol's watchdog names the reason and writes one
note per (card, round, reason) with a `task.stall` marker the drawer, `taskctl console` and
`taskctl doctor` all read. The dirty-checkout hold above is one of its reasons (`landing_hold`);
the vocabulary, the bounds and the `unknown_stall` fallback are in
[scheduling.md](scheduling.md#the-stall-watchdog-the-symptom-layer).

**A refused acceptance is routed, not retried.** `ACCEPTANCE_INCOMPLETE` on an `approve` /
`auto_accept` is not a plan race: the delivery report binds its round, so re-planning produces
the same move. The executor comments the refused items on the original with `kind=change`,
reopens it through the same two-hop `in_review → in_progress → todo` `reject_task` uses (the
first hop bumps the round and unfreezes the baseline), and then closes the review card.
Landing already happened by then, so the work is not rolled back — the new round owes evidence,
not a rebuild. The `meta.accepted_by` marker written before the refused move stays; the round
bump makes it a mark from an earlier round, which is how `held` already reads one.

The reviewer's half of the same rule runs earlier, at the writer: on an `auto` or `human` card a
`VERDICT: APPROVE` is refused when the original's current-round report cannot close it, with a
hint to `REJECT` instead (`assertOriginalDeliverable` in `src/core/commands/acceptance.mjs`).
The loop's routing is the recovery for verdicts written before that check existed.

A re-dispatch writes the retry marker **before** the two-hop `in_review → in_progress → todo`,
so a crash between the hops is finished on the next pass. An `in_progress` review card whose
heartbeat is newer than the marker was genuinely re-claimed and is left alone.

The author check is the loop's half of reviewer identity. The board has no per-agent ACL, so a
report written by anybody other than the review card's assignee is not a verdict, whatever it
says.

### 4.6 Why the review card closes last

Every outcome ends with the review card's close, after the original's write. A crash between
the two leaves the original in its final state and the review card open; the next pass reads
the original and completes the close (`already_approved`, `rework_applied`, `reject_task_finish`).
The reverse order would leave nothing to recover from: the card was the only artefact
carrying the verdict.

That is also why the review card is a card: it is claimable, heartbeatable and retryable, and
its report has a durable home. A flag on the original could not be re-claimed by a fresh
reviewer after a crash.

### 4.7 The exchange in one picture

```text
worker      todo ──claim──▶ in_progress ──report──▶ in_review              (round N)
board       in_review + auto|human ──dispatch──▶ review card              (audits round N)
reviewer    todo ──claim──▶ in_progress ──VERDICT report──▶ in_review
loop        APPROVE · auto   original → done, review card → done
            APPROVE · human  verdict recorded, review card → done, original stays in_review
            REJECT           original → in_progress (round N+1) → todo, review card → done
```

An `off` card skips the dispatch and verdict rows: the delivery pass auto-accepts it, or the
deliverer closes it directly with `issue deliver --to done`. Everything else — the gate, the
round, the claim, the report — is shared between the two flows.

## 5. The workflow pass

`taskctl issue reconcile --workflow` returns a plan in four parts, and the loop executes it in
that order:

1. **reconcile** — the container rules (`commands/rollup.mjs`) replayed; normal in-flight
   verdicts are silent, while `empty_epic`, `no_delivery_evidence`, `no_child_done` and
   `dangling_child_edge` are notices.
2. **outcomes** — one action per readable verdict (the table in §4.4).
3. **auto-accept** — every flow-A, `off` card in `in_review` with no non-canceled
   current-round review. The loop writes `meta.accepted_by=loop-auto` and
   `meta.accepted_round`, then moves the card to `done`. Guards: the decision read is a
   complete snapshot of live work, never a capped read (see *Bounded* below), so the absence
   of a current-round review is provable; the baseline must be covered (or empty); an epic
   needs a current-round rollup.
4. **dispatch** — §4.2, told which originals outcomes and auto-accept already handled, so a
   card approved in this pass is not immediately re-dispatched.

The plan is pure: no I/O, no clock (the time is an input), no board. That is what lets one
implementation serve the board's `issue reconcile --workflow` and the loop without the two
drifting.

Three properties make the pass safe to run repeatedly:

- **Bounded.** At most `--workflow-max-actions` (default 20) writes per pass. The snapshot read
  is complete by construction — live cards, live reviews, a live original's resolution cards
  and live-epic children, never the historical archive — so board size cannot truncate the
  plan. The SLA snapshot is scoped the same way. The question and routing lane reads keep
  `--board-limit` (default 500) as their cost bound. When the combined slice drops work, the
  plan carries one `actions_capped`; dispatch-only overflow is the log-only `dispatch_capped`.
- **Idempotent.** The dispatch key plus the partial unique index make a second card impossible;
  both `done` and `canceled` release the key. Overlapping passes are wasteful, never
  duplicating — the state machine refuses the illegal second move.
- **Failure-isolated.** One action failing never stops the rest. A plan that outlived its
  snapshot (`ACCEPTANCE_*`, `ROLLUP_*`, `REVIEW_PENDING`) is *skipped* and re-planned, not
  counted as a failure; a repeated refusal is a standing alarm
  (`workflow_action_failed`), because it means the deployment's policy and the board's state
  disagree. A refusal that outlives a 24-hour window is escalated as
  `workflow_action_failed_escalated` — once per bucket, under a new ledger key built from the
  original `first_seen` — so a card cannot sit refused forever with the alarm sent only once.
  The window is a module constant (`runners.mjs#WORKFLOW_ACTION_ESCALATE_MS`), not a config key.

Alerts split into two channels: findings an operator can act on are notified, standing state
(no reviewer-lane role installed, a dispatch cap, a `human` card waiting for its person) is logged.
The ledger de-duplicates by state, so a standing condition does not re-notify every period.

## 6. Containers (`epic`, `evolution`)

An epic is a card whose job is to aggregate other cards. It is never claimed and never
`in_progress` by a claim; its `in_progress` is written by the board itself when its first child
starts (`epic_auto_start`). That one departure is why it needs the extra `todo → in_review`
edge: `todo` is its ready state, and without an exit there a container could never be
delivered.

The board also performs the container's delivery: when every child is terminal, at least one is
`done`, and at least one done child has current-round evidence to roll up, `rollup.mjs` writes
the rollup report and moves the epic to `in_review`. Acceptance stays separate — the epic is
reviewed like any other card and closed only after an `APPROVE`, unless its mode is the explicit
`off`.

The rules that make that safe:

- **A container is never claimed**, and the claim gate refuses one by kind, not by a role.
- **No parent closes over an open child** (`CHILDREN_OPEN`, domain and trigger).
- **A rollup is the only delivery evidence.** A missing current-round rollup is
  `ROLLUP_REQUIRED`; one that no longer matches the children is `ROLLUP_STALE`. A stale rollup
  blocks acceptance, not the board: repair is a rework, which starts a new round.
- **One anchor per done child.** The rollup's evidence is not a union: each `done` child
  contributes its strongest current-round anchor, and its acceptance line cites that anchor
  (`evidence[n]`). The list is therefore bounded by the fan-in cap, never by how much any one
  child reported. A child with no report carries the explicit no-evidence marker, so silence is
  never read as proof.
- **An empty epic cannot be delivered.** No children means no rollup; cancel it or give it
  work.
- **A rejected epic gets a fix child first**, so `reconcile` cannot re-close the container
  before the fix is worked.
- **A terminal container never rolls up.** The sweep scans non-terminal epics only; a card
  promoted to an epic after it was delivered will not close over children attached later.
  Start a new container instead.

### The second container kind

[ADR 0027](adr/0027-evolution-is-a-card-kind.md) makes `kind='evolution'` a second container
kind that reuses every rule above: it is never claimed, the board writes its
`in_progress` when the first child starts, it rolls up when the children are terminal, it is
reviewed and closed by its acceptance mode, and it may not close over an open child. Four
rules differ:

1. **Its children are `task` cards only** (an epic is a sibling container, never an evolution
   child), and an evolution may itself hang under an epic (`epic → evolution → task`). A task
   already attached to an evolution may not be upgraded to an epic.
2. **One synthesis review per round evaluates frozen criteria**, not only the children's
   terminal states. `off` remains a standard explicit trust opt-out; under it the rollup's
   criterion lines are the deliverer's declaration.
3. **A `REJECT` detaches the current increment and plans the next one** instead of reworking
   one card. Only the current increment (at most the parent fan-in, 32) stays attached; the
   detached cards, reports and reviews are kept and found by `meta.evolution_of`.
4. **The round is bounded by a safety cap plus a slice checkpoint**, not the per-card rework
   breaker: `max_rounds` (default 12, hard 64) is the only budget and the director renews at
   each slice; a no-progress guard stops a repeated plan. A blocked evolution whose hold code
   is `evolution_cap`/`no_progress`/`no_plan` is not re-rolled by `reconcile`.

The full design — lifecycle, gate, replan and budgets — is [evolutions.md](evolutions.md).
It is implemented; ADR 0027's own status stays *Proposed* until a person accepts it (E5).

## 7. Enforcement: layers and order

The same rules are enforced wherever a writer can enter:

| Layer | What it sees | What it guarantees |
|---|---|---|
| **domain** (`src/core/domain/`) | the intended move, the card, the actor | the whitelist, the round, the gate shape, the reason vocabulary |
| **use-cases** (`src/core/commands/`) | the board, the actor's declared kind | acceptance authority, review evidence, children, the snapshot, the audit |
| **storage** (`0001_init.sql` triggers + repositories) | rows, not actors or prose | the whitelist, the round bump, the evidence row, the marker, the baseline |

The **web UI** is a narrower writer, not a fourth enforcement layer: it offers only the
human-facing subset — release (`backlog ↔ todo`), abandon (`backlog`/`todo`/`in_progress`/
`in_review`/`blocked` → `canceled`, confirmed first), release from a claimed card
(`in_progress → todo|backlog`), unqueue a blocked card (`blocked → todo|backlog`), the audited
reopen (`done`/`canceled → todo`) and
acceptance/send-back (`in_review → done` / `in_progress`) — and disables every other status
row. `in_progress → in_review|done` is deliberately absent: delivery is the agent's `taskctl`
act. It never widens what the three layers above permit; `src/core/domain/status.mjs` remains
the whitelist.

The triggers that carry the lifecycle:

| Trigger | Guarantee |
|---|---|
| `tr_tasks_transition` | the whitelist, including the epic overlay and the `off` direct edge |
| `tr_tasks_terminal` | a terminal card may leave only to `todo` |
| `tr_tasks_round_bump` | the two round-bumping families |
| `tr_deliver_gate` / `tr_deliver_gate_done` | current-round evidence for `in_review` / `off`-direct `done` |
| `tr_tasks_acceptance_review_done` | `REVIEW_REQUIRED` on an `auto`/`human` card |
| `tr_tasks_children_terminal` | `CHILDREN_OPEN` |
| `tr_tasks_epic_rollup_done` | `ROLLUP_REQUIRED` |
| `tr_tasks_acceptance_mode_ins` / `tr_tasks_acceptance_mode_upd` | a review card is always `off` |
| `tr_tasks_review_marker_immutable` | `review_of_id` / `review_round` never change |
| `tr_tasks_review_not_review` | no review of a review |
| `tr_tasks_review_no_reopen` | a review card cannot be reopened |
| `tr_rel_review_no_parent` | a review card is neither parent nor child |
| `tr_tasks_acceptance_revision` / `tr_tasks_acceptance_prune_audited` | the baseline is append-only and every removal is audited |

The service layer runs its guards in a fixed order, so the error a caller sees is stable:

1. waiver shape → 2. the `awaiting`/`blocked` vocabulary → 3. the whitelist → 3a. the reopen
reason and the review-card refusal → 4. acceptance authority → 5. children terminal →
5a. acceptance coverage → 6. the claim gate → 7. the delivery gate → 8. review evidence →
9. the compare-and-swap (`VERSION_CONFLICT`).

The installed board skill publishes the refusal table, with the HTTP status of each code, as
its **deployed contract**
([`lifecycle/refusals.md` §9](../skills/meerkat-cli/references/lifecycle/refusals.md#9-refusals)). The
point of the order is not the list but the property: the first refusal wins, so a caller gets
the same actionable answer for the same state every time.

## 8. Standing states

Not every non-terminal state is a finding. Some are designed and must be read as such; the
others are findings an operator can act on:

| State | Meaning |
|---|---|
| a current-round review is open | normal, in flight |
| the review is finished, an `auto` card is still `in_review` | the loop has not applied the verdict — a finding |
| the review is finished, a `human` card is still `in_review` | the designed wait for its person; recorded, not alerted |
| `awaiting`, with a question on the card | normal, in flight; the SLA row is the watcher |
| `in_review` with no reviewer-lane role installed | `dispatch_skipped` (`reviewer_not_configured`) names the projects waiting |
| a live review whose original is missing | `original_unseen` — an invariant finding, not a read cut-off |

The SLA patrol keeps the review states watched: an open review card suppresses the original's
`acceptance_card_creation` row, a finished review turns it into an acceptance reminder, and a
canceled review leaves the standard action. A closed review must never be the original's only
watcher.

## 9. Decisions, alternatives and costs

- **D1 — `done` only through `in_review`, except an explicit `off`.** *Why:* "no delivery
  without review" is a property of the machine, not a habit; the `off` exception is an
  explicit opt-out, not a forgotten mode. *Cost:* an `epic` needed an overlay edge because its
  ready state is `todo`, and a trivial internal card must state `off` to skip review.
- **D2 — evidence is scoped to a round, not to a card.** *Why:* a rework means the previous
  conclusion is history; a card-level "has ever reported" gate would accept work the reviewer
  never saw. *Cost:* every consumer must be round-aware — dispatch, SLA suppression, review
  identity, crash recovery.
- **D3 — a review is a card.** *Why:* it is claimable and retryable, it records the verdict on
  the artefact the reviewer owns, and a crash between the verdict and the close is
  recoverable. *Cost:* a second claimable row per delivery, a cancel that must also interrupt a
  running reviewer turn (ADR 0017), and the no-parent/no-reopen/no-review-of-review constraints
  that keep its shape from drifting.
- **D4 — the board plans, the loop writes.** *Why:* one decision implementation cannot disagree
  with itself, and the write path stays where the host-local ledger and supervisor live.
  *Cost:* the loop must be running; without it `in_review` is a parking state.
- **D5 — the review card closes last.** *Why:* a half-applied outcome is re-planned from the
  original's state; the card is the only artefact that can carry the verdict forward. *Cost:*
  the "review done, original open" state exists and needs a watcher.
- **D6 — alert, never guess.** *Why:* a card closed on an unreadable verdict is not recoverable;
  a review card left open is. *Cost:* alerts and a liveness watch for the reviewer.
- **D7 — cancellation is not acceptance.** *Why:* `canceled` is legal from most stages, has no
  child guard and needs no evidence; allowing it to close a container would silently orphan
  work. *Cost:* abandoning a review is one move, but it must interrupt the reviewer's turn and
  discard its session (ADR 0017).
- **D8 — the mode selects the closer, not the review.** *Why:* a person choosing to close their
  own card must not lose the second pair of eyes. *Cost:* a `human` card legitimately waits in
  `in_review` with a finished review, and silence is the implemented behaviour.
- **D9 — the board never re-derives a container close.** *Why:* `rollup.mjs` is the single
  start/close predicate; a second copy in the planner would drift. *Cost:* the workflow pass
  can only classify what reconcile reported, never decide a new close itself.

Rejected alternatives:

- **Let the reviewer close the card.** It would make the reviewer both producer and acceptor,
  and leave no artefact to retry after a crash.
- **A `status=reviewing` stage.** It would double the state machine for a fact the marker
  columns already carry.
- **Move the card in the same transaction as the verdict report.** The reviewer would need
  acceptance authority, and a crash would leave no review artefact.

ADR 0014 supersedes the earlier rejection of a `kind=review`: review is now a stored kind,
while identity stays in the marker so every claim/heartbeat/report path remains shared.

## 10. Known limits

- **Acceptance attribution is declared, not proven.** The service check reads the actor's
  declared kind; loopback callers are trusted, `--actor-kind human` is reserved, but an agent
  that omits a kind writes as `human`. This is an authentication gap, not a missing rule — see
  [access.md](access.md).
- **The actor is not a column, so no trigger sees it.** `REVIEW_REQUIRED`, `CHILDREN_OPEN` and
  the round gates are database guarantees; acceptance authority is not.
- **A raw SQL reopen needs no reason.** The trigger allows `done|canceled → todo`; the reason
  is an audit rule in the service layer, like `--allow-steal`.
- **A round-agnostic review card (`review_round` NULL) suppresses every round.** That is the
  conservative reading for a row written before the column existed; the loop always writes the
  round.
- **An unreadable verdict over an already-`done` original is left for a human**, and so is a
  review card whose retry budget is exhausted. The loop raises an alert rather than inventing
  an outcome.
- **A transient SLA alert is possible.** In the tick that dispatches a review, the SLA pass may
  not yet see the card and can emit one `acceptance_card_creation`; the next tick suppresses
  it. The reverse ordering would delay every dispatch by a tick.
- **The reviewer runs on the kind that carries its role.** One supervisor process holds
  sessions of every loop kind, so a reviewer installed on another loop kind is dispatched
  normally; a reviewer installed only on a kind that does not run a loop is not.
  Install the role on a loop kind — a second supervisor does not help
  ([scheduling.md](scheduling.md)).
- **The reviewer's tool surface is adapter-dependent.** Claude and Pi deny the write tools;
  other adapters have no per-role tool surface, where the boundary is the prompt plus the
  board's authority and the loop's report-attribution check.

## 11. Where the rules live

| Question | Authority |
|---|---|
| What moves are legal? | `src/core/domain/status.mjs`; `tr_tasks_transition` |
| What does a round cover? | `bumpsDeliveryRound`; `tr_tasks_round_bump` |
| May this card be delivered? | `src/core/domain/delivery-gate.mjs`; `tr_deliver_gate` |
| Who may close it? | `src/core/domain/acceptance-mode.mjs`; `src/core/commands/acceptance.mjs`; [acceptance.md](acceptance.md) |
| Is this card a review? | `src/foundation/review-identity.mjs`; `review_of_id` / `review_round` |
| What happens after a delivery? | `src/core/domain/workflow.mjs` |
| Who performs the writes? | `src/orchestrator/runners.mjs` |
| When do the passes run? | [scheduling.md](scheduling.md) |
| What does the agent do? | Its **deployed contracts**: [`lifecycle/transitions.md`](../skills/meerkat-cli/references/lifecycle/transitions.md) and its sibling `lifecycle/` pages (including [`lifecycle/review.md`](../skills/meerkat-cli/references/lifecycle/review.md)), [`cli.md`](../skills/meerkat-cli/references/cli.md) |

## See also

- [`../GLOSSARY.md`](../GLOSSARY.md) — the canonical vocabulary: status, claim, delivery round,
  review card.
- [`../skills/meerkat-cli/SKILL.md`](../skills/meerkat-cli/SKILL.md) — the board rules an agent follows.
- [acceptance.md](acceptance.md) — who closes a card, and the known limits.
- [evolutions.md](evolutions.md) — the `evolution` container: its round, gate, replan
  and budget.
- [scheduling.md](scheduling.md) — the clocks and passes that run this channel.
- [sla.md](sla.md) — the wait-time inspector and the acceptance row.
- [events.md](events.md) — the activity log, the revision cursor and the consumers.
