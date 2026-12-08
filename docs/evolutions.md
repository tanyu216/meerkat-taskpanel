# Evolutions: a container that iterates on a goal

**Status**: implemented. The fourth kind, the evaluation gate, replan, the budgets and the web
view ship in the engine, CLI, contract and board; the decision is
[ADR 0027](adr/0027-evolution-is-a-card-kind.md) (whose own status stays *Proposed* until a
person accepts it). The director's criterion append is
[ADR 0037](adr/0037-the-director-may-append-a-criterion.md), also *Proposed*. This page
describes current behaviour.

An **evolution** is a fourth card kind (`kind='evolution'`): a non-claimable container that
carries a goal, a frozen criterion list, how each criterion is evaluated, and a safety cap. It
exists because a human's goal can take more than one deliverable to reach, and the
board needs an object that keeps planning, evaluating and improving until the goal is met —
without becoming a second loop or a second source of truth.

An evolution is not a bigger card. It never executes work itself:

| Dimension | `task` | `epic` | `evolution` |
|---|---|---|---|
| Claim | yes — claiming is executing | no | no |
| Worker session / lane | yes | no | no |
| Where its work comes from | the worker delivers it | a human, the director or triage creates children | **the director plans an increment from the last evaluation** |
| Children | none | `task` or `evolution` | **`task` only, and only the current increment (≤32)** |
| `in_progress` | written by the claim | the board, when the first child starts | the board, when the first child starts |
| Delivery evidence | the worker's report | a rollup written by the board | a rollup written by the board (current children + criterion pointers) |
| Review gate | acceptance coverage | rollup completeness + acceptance | **every criterion `met`, evaluation commands run, no `n/a`**; `off` is the producer's declaration |
| After `REJECT` | same-card rework (must-fix, cap 4) | one fix child, then reopen | **detach the current increment, then plan the next (1..32 cards) + a no-progress guard** |
| Stopping point | rework / attempts caps | rework cap | **safety `max_rounds`, slice checkpoints and no-progress; the increment's 32 is structural** |
| Round counter | `delivery_round` | `delivery_round` | `delivery_round` (the same counter) |
| Waiting for a human | `awaiting` or `blocked` | `blocked` | **standard rules — `awaiting` is neither forced nor forbidden** |

The one sentence: **an epic aggregates cards that already exist; an evolution replans the next
set of cards from an evaluation.**

## Vocabulary

| Term | Meaning |
|---|---|
| **Evolution** | A `kind='evolution'` card: a self-iterating container carrying a goal, frozen criteria, their evaluation methods and a safety cap. |
| **Goal (evolution)** | The one sentence saying what the evolution is trying to reach, stored as `evolution_json.goal` and shown as “Goal” / “目标”. It is not the kind name. |
| **Evolution round** | One `plan → execute → evaluate → decide` pass; it **is** the evolution card's `delivery_round`. |
| **Increment** | The 1..N child cards one evolution round produces, planned by the director. It is the *current* set only; earlier increments are detached. |
| **Slice** | The number of consecutive rounds between two director checkpoints (`slice_rounds`, default 12). A decision cadence, not a budget. |
| **Evaluation** | The independent review's `met \| partial \| not_met` judgement per criterion, with evidence and the result of each declared evaluation command. |
| **Evolution epoch** | The rounds between a hold (or creation) and the next stop; one epoch is a sequence of slices. A person moving the card out of a hold starts a new epoch; the epoch is never renewed automatically (ADR 0009). |

What these are not:

- A **Goal (evolution)** is a field of the evolution's brief, not a new field on every card.
  Every card has a goal in the ordinary sense; the evolution is the container *around* one,
  which is why the kind is not called `objective` or `goal`.
- An **Evolution round** is not a **delivery round**. A delivery round is one card's evidence
  counter; a decision round is the director's question frontier; an evolution round is the
  plan-evaluate loop above both. The evolution round reuses `delivery_round` as its storage,
  not its meaning.
- An **Evolution round** is not an **Iteration**. `Iteration` in the glossary names time-boxed
  grouping, a roadmap item that does not exist; an evolution round is bounded by frozen
  criteria and a safety cap, not by a calendar.
- A **Slice** is not a rework budget. It schedules a checkpoint; the director decides there
  whether the next slice starts at all.
- `loop` is not a synonym for `evolution`. `taskctl loop` is a command, `loop/` is the loop's
  runtime state directory, and "the loop" is the supervisor in every other page. The word is
  not reused for the card kind.

## Card kind and data model

### The kind and its invariants

- `TASK_KINDS` becomes `task | epic | review | evolution`. The creation vocabulary
  (`CREATABLE_KINDS`) becomes `task | epic | evolution`; **the update vocabulary stays
  `task | epic`**. `review` remains marker-derived and is not creatable directly.
- **`kind` is immutable.** `issue create --kind evolution` is the only entry.
  `issue update --kind` refuses `evolution` as a source or a target; the database
  `tr_tasks_kind_downgrade` is only the backstop.
- `isContainerKind(kind)` is `epic | evolution`. Every container rule reads it: the claim
  gate, auto-start, `CHILDREN_OPEN`, rollup, review dispatch and the scan skips.
- **A container is never claimable.** The claim gate refuses one by kind, and a database
  trigger keeps `kind IN ('epic','evolution') ⇒ claimed_by IS NULL`.
- **The parent matrix is directional**: `epic → task`, `epic → evolution`, `evolution → task`.
  An evolution may have an epic parent and may not have a `task` or `evolution` parent; an
  evolution's children are only `task` cards; a `task` already attached to an evolution may
  not be upgraded to an epic. A review card remains neither parent nor child.
- **`role` is derived from the kind.** `taskToWire` gains `evolution`; otherwise an evolution
  card reads as `task` on the wire, in `issue get`, in `card.md` and in every consumer.
- **`acceptance_mode` follows the standard creation rules** — an explicit value, the
  project's `docs/agents/create-card.md`, or the epic graph's mode; `auto` is the fallback,
  `off` is an explicit trust opt-out, `human` needs an explicit rule. There is no
  evolution-specific mode rule. A review card is still `off`.
- **`awaiting` follows the standard state machine.** It is the attention overlay on an
  in-progress card; the evolution is a container and gets neither a special rule nor a
  prohibition. It is neither forced nor forbidden.
- **No new children once delivered or in review** — for an evolution only. A parent edge added
  while the evolution is `in_review`/terminal is refused; the new card belongs to the next
  round. An epic keeps today's behaviour: an `in_review` epic may receive a child and return
  to `in_progress` to roll up again.
- **Cancelling does not cascade.** An evolution with a non-terminal child refuses `canceled`;
  a person disposes of the children first. An evolution is `canceled` as abandonment, never as
  achievement.
- **Detaching is not deleting.** A replan removes the terminal children's parent edges; the
  cards, reports and reviews stay, carrying `meta.evolution_of` and `meta.plan_round`.

### `evolution_json`

```json
{
  "goal": "one sentence",
  "criteria": ["criterion 1 verbatim", "criterion 2 verbatim"],
  "evaluation": {
    "criterion 1 verbatim": "command: npm test",
    "criterion 2 verbatim": "review"
  },
  "slice_rounds": 12,
  "max_rounds": 12,
  "frozen_by": "Terry",
  "frozen_at": "2026-11-16T…"
}
```

- `acceptance_json` stays the **coverage authority** for the delivery gate and the review
  baseline, and reuses the existing freeze/append/prune rules. `evolution_json.criteria` is
  the **frozen key list**; it is what separates an evolution criterion from a review must-fix
  item. The service writes one string to both places and a trigger keeps them in step.
- **At most 128 criteria.** Acceptance totals 192 and `reviewAcceptance` truncates the original
  acceptance to `192 - checklist`; a longer criterion list would silently drop items. Creation
  and freeze fail fast above 128. The acceptance baseline is 192 items, a report is 192 items
  and 256 KiB, so a round can answer every criterion and still carry evidence.
- `evaluation` is keyed by `acceptanceKey(criterion)` — NFKC, whitespace collapsed, lowercased
  — so a criterion and its evaluation cannot drift by spelling. Only two forms exist:
  `command:<command>` (the command's result is the evidence) and `review` (the reviewer's
  judgement, the default).
- `frozen_by` / `frozen_at` are written when a human freezes the criteria. An intake-created
  draft carries none: the criteria are a `confirm_request` until a person confirms, and the
  director writes the freeze and releases the card. Before the freeze an evolution may be
  rewritten (the service updates both `criteria` and `acceptance_json`); afterwards criteria
  are **append-only**, enforced by a trigger. Changing an existing criterion is appending a new
  one, never editing the old text — this holds for humans too. A person may append any number
  within the 128 ceiling; the **director may append 1..3 criteria per update** (ADR 0037),
  each evaluated by the review (`review`, never a `command:`), and each append writes both
  places as before.
- **The shape carries no card-count, batch or wall-clock field.** There is no
  `max_plan_cards`, `max_total_cards` or `max_wall_clock_ms`. `slice_rounds ∈ [1,12]` and
  `max_rounds ∈ [1,64]` are the only two numbers; both fail fast out of range, never clamp.
- A non-evolution card carries `evolution_json = '{}'`.
- **No evolution counters.** The round, the hold, the plan, the slice origin and the result all
  live on the existing state; see the next section.

### One round / hold state

| Concern | The one source | How an evolution uses it |
|---|---|---|
| Round | `tasks.delivery_round` | the evolution round; a rollup → review is one round, a `REJECT` bumps it twice |
| Hold epoch | `meta.loop_hold_round` | the same key as a work card; a human move back starts the epoch from here |
| Slice origin | `meta.checkpoint_round` | `delivery_round - 1` as of the last checkpoint/release; the slice budget counts from here |
| Hold reason | `meta.loop_hold_code` / `meta.loop_hold_e_code` | new values `evolution_cap`, `no_progress`, `no_plan`, `escalation`; no new key |
| Plan record | `meta.round_plan {round, refs, hash}` + `round_digest.plan_hash` | the current round's plan; the previous hash sits in the digest so the guard does not depend on archived cards |
| Current increment | each child's `meta.evolution_of` / `meta.plan_round`; the parent edge is removed after the round closes | the parent holds only the current increment (≤32); earlier cards, reports and reviews survive |
| Evaluation history | the previous round's review report + `meta.round_digest` (counts, optional metric, plan hash, refs, must-fix) | no full `evolution_last` summary is stored; the digest is a bounded cache, the report is the semantic truth |
| Decision input | the replan/checkpoint row's `decision_packet` (queue state, never board state) | the bounded snapshot the director's prompt renders: round/max/slice/checkpoint, the digest, the increment's refs and statuses, the previous plan's refs and the newest review's verdict and round |
| Outcome | `meta.accepted_by` + `delivery_round` + the review report | no `evolution_result` field |

`meta.checkpoint` has the fixed shape
`{round, decision, slice_rounds?, metric?, rationale?}` with
`decision ∈ continue | stop | adjust | escalate` (one inventory,
`EVOLUTION_CHECKPOINT_DECISIONS`). `readCheckpointOutcome` treats it as settled only when
`meta.checkpoint.round === round` and the decision is one of those four: any other value (a
typo, a marker written before the decision) settles nothing, the row retries once, and the
session's bounded path parks the evolution `no_plan` rather than reading the marker as
`continue`. The workflow phase applies the same rule, so a malformed marker never silently
discards what the director wrote. Like `meta.round_plan`, it is the
loop's record of a decision, not a second round source.

The budgets use different formulas per kind but the same keys:

- a work card: applied rejections since the epoch base — read from the record rows
  (`comments.countAppliedRejections`; `meta.review_rejects` is the migration mirror,
  TP-0597) minus `meta.loop_hold_retry_base`, capped by `--rework-max-rounds`;
- an evolution, **safety** (absolute): `delivery_round - 1 >= evolution_json.max_rounds`. It is
  a total cap; no checkpoint or release resets it. At the bound the card holds
  `evolution_cap`;
- an evolution, **slice** (relative):
  `(delivery_round - 1) - meta.checkpoint_round >= evolution_json.slice_rounds`. At the bound
  the loop enqueues a director checkpoint row; a `continue` writes
  `meta.checkpoint_round = delivery_round - 1` and starts the next slice.

A release and a reopen also write `meta.checkpoint_round = delivery_round - 1` and
`meta.loop_hold_round = delivery_round`, opening a new epoch; **the safety cap is never
reset**. The board writes both in the move's own transaction (one `UPDATE`, one version bump),
and clears the previous epoch's `meta.checkpoint` — a `stop` or `escalate` binds the epoch it
decided, and its text stays on the decision comment. `meta.loop_hold_code` is kept as audit.
An evolution round includes the round bumps a failed acceptance causes. That is
deliberate: the evolution round is a **planning** round, not a rework patch round.
`in_review → blocked` is a round-bumping edge, so safety and slice count the bumped
`delivery_round`; do not subtract again before the hold.

Once a checkpoint row settles, the loop applies its decision — the row's probe only proves the
marker was written:

- `continue` and `adjust` renew the slice: the loop writes
  `meta.checkpoint_round = round - 1` (idempotent on replay), and the next tick asks for the
  next round's plan;
- `stop` writes nothing more. The evolution phase refuses to plan that round, and the card
  stays `todo` for a person: the console lists it as `evolution-stopped` and the doctor marks
  it `STOPPED`. An increment that is attached and terminal still goes through the ordinary
  rollup — that is the "send it to review" half of the design;
- `escalate` becomes the one crash-safe hold path (`hold_card(escalation)`,
  `blocked/decision`, E2), exactly as the loop's own stops do.

A card released at the safety cap is stopped again by the next tick: the cap is absolute, so
releasing without raising `max_rounds` (a human-only edit, ≤64) does not buy a round.

## Lifecycle

An evolution uses the ordinary task state machine with container semantics:

| Evolution status | Meaning |
|---|---|
| `backlog` | A draft: criteria or evaluation not frozen; a `confirm_request` waits for a person. |
| `todo` | Active: waiting for the next increment's plan. |
| `in_progress` | An increment is executing (the board writes this when the first child starts; no claim produced it). |
| `in_review` | Every child is terminal, the rollup is delivered, and the synthesis review is in flight. |
| `blocked` | Parked: a decision (safety cap, no progress, criterion change) or a resource/external stop. |
| `done` | Reached: every criterion `met` and `APPROVE` (at the card's acceptance mode). |
| `canceled` | Abandoned (never achievement). |

```text
backlog ── a person freezes the criteria ──▶ todo ── director plans ──▶ in_progress (children run)
                                                                          │
                                            every child terminal ─────────┘
                                                                          ▼
                                                                     in_review (rollup + synthesis review)
                                              ├─ APPROVE: done (auto) / record verdict (human) / auto-accept (off)
                                              ├─ REJECT, inside safety, with progress: detach increment → replan → todo
                                              ├─ slice boundary reached: director checkpoint (not a stop)
                                              ├─ max_rounds reached: blocked(decision) / evolution_cap
                                              ├─ plan and evaluation both unchanged: blocked(decision) / no_progress
                                              └─ a child blocked(decision) or awaiting: evolution waits
```

- The container overlay is the epic's: `todo → in_review`, `in_review → in_progress` for a
  replan (bumping the round), `in_review → blocked` for a hold, `blocked → todo|backlog` for a
  person's release. `blocked → in_progress` stays on the existing transition whitelist — it is
  not a new evolution entry, and an `in_progress` with no plan does not start a round.
- **Release and reopen start a new epoch.** A release and a terminal reopen write
  `meta.loop_hold_round = delivery_round` and `meta.checkpoint_round = delivery_round - 1`.
  The criteria stay frozen; the safety cap does not reset.
- **A director stop resumes through an epoch, not through a raw edit.** A `stop` leaves the
  card `todo` with `meta.checkpoint` binding the round it decided, so the phase refuses to
  plan that round. The supported resume is the ordinary release: move the card `todo →
  blocked → todo` (`issue move <ref> blocked`, then `issue move <ref> todo`); a terminal card
  uses `issue reopen <ref>`. That move clears `meta.checkpoint`, writes
  `meta.checkpoint_round = delivery_round - 1`, and the next tick plans the round again.
  Editing `meta.checkpoint` by hand is not the supported path.
- **A hold is never lifted automatically** (ADR 0009). Only a person moves the card out.
- **A hold survives reconcile.** `reconcileContainers` re-rolls a blocked container whose
  children are all terminal into `in_review`. An evolution carrying `evolution_cap`,
  `no_progress`, `no_plan` or `escalation` is `held`: `assessClose` skips it, so the stop
  stays visible until a person acts. A release keeps the code as audit, so a `todo` card whose
  move is newer than `loop_hold_at` is read as released and is closeable again; a marker with
  no move after it is the hold's crash window and stays held.
- **An empty round does not enter review.** When every child is terminal but none is `done`
  (all cancelled), the evolution holds `no_progress` instead of rolling up.
- **A child that stops stops the round.** A child in `blocked(decision)` or `awaiting` pauses
  automatic progress; the console and the SLA rows make it visible, and the loop never routes
  around it.
- **The per-card rework breaker is off.** The generic `review_rejects` cap and the looping
  thresholds in `planLoopBreakers`/`doctor` do not hold an evolution; only its slice/safety
  checkpoint and no-progress guard stop it.
- **Auto-start propagates up the parent chain**: a task starts → its evolution parent starts →
  its epic parent starts. `reconcile` handles the chain bottom-up, or checks each container's
  first child.

## The workflow pass

The evolution is a **planning phase inside the existing workflow pass**, not a controller:

1. **reconcile** — the container rules replay; an evolution rolls up exactly like an epic when
   its children are all terminal.
2. **evolutions** — for every evolution card:
   - `backlog`: leave it alone (waiting for the criteria freeze);
   - `todo` with no plan for this round (`meta.round_plan.round !== delivery_round`): at the
     safety cap → `hold_card(evolution_cap)`; at a slice boundary → enqueue a **checkpoint**
     row; otherwise → enqueue a director `replan` row;
   - `todo` with a plan pending or in flight: leave it;
   - `in_progress`: children are running, leave it;
   - `in_review`: `outcomes` owns it;
   - no progress: `hold_card(no_progress)`.
3. **outcomes** — `APPROVE` closes or records the verdict at the evolution's acceptance mode;
   `REJECT` detaches and replans inside the safety cap, holds `evolution_cap` at the bound, or
   checkpoints first when the slice boundary is also due.
4. **auto-accept** — an `off` evolution uses the existing trust semantics: the rollup's
   criterion lines are declared `met` (with evidence pointers), the coverage gate runs, and the
   loop accepts. `auto`/`human` rollups carry `partial` + evidence pointers and the reviewer
   judges them.
5. **dispatch** — the review-dispatch predicate moves from `kind === 'epic'` to the container
   predicate.

**One decision row per round**, in priority order: safety → checkpoint → replan. The loop
enqueues exactly one, so two rows never write the same card. The **two actions** are
`dispatch_evolution_plan` (a `todo` evolution with no plan → enqueue a replan/checkpoint row)
and `replan_evolution` (a rejected round → detach, bump, enqueue, close the review last).
Both join `planWorkflowTick`'s summary and the contract tests.

One tick, one pass, no new LLM control turn and no new dispatch source. The evolution does not
participate in claim, assignment or question scanning: the candidate/claim path, the route
lane and the question lane all skip container kinds, or the route would assign a `todo`
evolution to a role and the question lane would scan an `in_progress` container that has no
worker.

### Decision rows and their probes

A `replan` or `checkpoint` row is a director turn like the intake and triage rows, but it
settles by its **own** probe:

- `readReplanOutcome`: the round's old children are detached, `meta.round_plan.round === round`,
  and at least one new child exists;
- `readCheckpointOutcome`: `meta.checkpoint.round === round` with a valid decision.

The generic question rule — "not in `in_progress` is settled" — must not be used: these rows
run while the card is `todo`, so a generic rule would settle the row the instant it started and
the director could idle without a plan. A row that fails twice fails, and the evolution holds
`no_plan`.

**The decision packet is the row's input snapshot.** When the loop enqueues the row it reads the
evolution card, the reviewed increment and the newest review, and stores one bounded
`decision_packet` on the queue row: round/max/slice/checkpoint, the round digest (counts, metric,
plan hash, must-fix), the increment's refs and statuses, the previous plan's refs, and the last
review's verdict and round. The prompt renders it above the decision lines and says it is a
snapshot: the card and the row's own read commands stay the truth and the fallback. The packet is
bounded (≤1600 rendered characters, five must-fix items of 160 characters, twelve refs), built by
one pure module (`src/foundation/decision-packet.mjs`) and never a board field. The increment is
read by `meta.evolution_of` + the digest's round, not by the parent edge — the reject path
detaches the increment before it dispatches. A read that fails logs one warning and omits the
packet; the row still enqueues. A same-round coalesce fills a missing packet and never overwrites
an existing one, and an in-flight row is not rewritten.

### Entry points

- **A person creates the card directly.** `issue create --kind evolution --goal … --criterion …`
  freezes the criteria at creation, writes `frozen_by`/`frozen_at`, and lands the card in
  `todo`; the evolution phase plans round 1.
- **Intake creates a draft.** When the director reads a description as an outcome (multiple
  rounds, criteria spanning several deliverables), it creates a `backlog` evolution carrying
  `meta.intake_request` and the verbatim criteria; derived criteria are only a
  `confirm_request` proposal. Before the confirm request, the director reads the goal against
  the stated criteria and proposes a criterion — with its evaluation method — for each property
  the list leaves unmeasured; only the person's confirmed text freezes. A person confirms; the
  director writes the freeze and moves the card to `todo`. An unconfirmed evolution stays in
  `backlog`, visible through the confirmation SLA row and the console, and never enters `todo`
  on its own.
- **The director appends a criterion.** During a replan or checkpoint, when the goal names a
  property the frozen list leaves unmeasured, the director appends 1..3 criteria in one
  `issue update --criterion`; each carries its evidence and its evaluation method in the
  `decision` comment, the appended criterion is evaluated by the synthesis review, and the list
  only grows. Changing a frozen criterion's wording stays a person's decision.
- **A single-deliverable description keeps today's intake behaviour**: task cards, no
  evolution.
- A replan/checkpoint row follows the intake row's admission: it is a project session turn,
  does not spend a worker concurrency slot, and is consumed serially by the project's director
  lane.

### Decision authority

| Decision | Who | When | Record |
|---|---|---|---|
| Continue/stop, next slice length, metric, each round's plan | **director** | every checkpoint / round | `decision` comment + `meta.checkpoint` + `meta.round_plan` |
| The bounded divergence at a replan / checkpoint (at most three one-shot lenses, five candidates) | **director** | every replan / checkpoint | `decision` comment with the lens, candidate and adopted counts |
| Append a criterion (1..3 per update, ≤128 total) | **director** | replan / checkpoint, when the goal names an unmeasured property | `evolution_json` + `acceptance_json` + the activity rows + the `decision` comment |
| Goal / evaluation commands / safety (`max_rounds`, default 12, cap 64) | **human** | creation, freeze, escalation | `evolution_json` + audit |
| Rewording a frozen criterion | **human** | escalation | the person's new append (E2) |
| `acceptance_mode` | the standard creation rules | creation | the card column; no evolution rule |
| Whether the goal is reached | the card's `acceptance_mode` (`auto`: loop applying `APPROVE`; `human`: a person; `off`: the deliverer) | card close | the standard acceptance rules |
| Each round's criteria verdicts | **reviewer** | every round | the review verdict |
| Cap reached / no new plan / no-progress with no new plan | **loop** | automatic | `hold_card` + a question for a person |
| The hard cap of 64 | architecture/product | a new decision | ADR + code |
| Loop defaults (slice/safety) | the operator | install/run | `.env` / flags |

The director's limits: it may not amend the goal, the evaluation commands or a frozen
criterion's wording, may not exceed the safety cap, and may not perform the card's final
acceptance. It **may append 1..3 criteria per update** within the 128 ceiling (ADR 0037),
audited by the activity rows and named in the `decision` comment. It decides iteration on
evidence — review verdicts, criterion coverage, plan diffs and, when present, a metric trend —
and escalates a goal change, a rewording, the cap or its own inability to plan.

**Project E2 carve-out.** The project's `docs/agents/decision-policy.md` leaves general E2 to
the director's default. An evolution's goal, evaluation commands and safety cap are the person's and are
human-only, and the initial criteria are frozen by the person's freeze; the director's one
criterion authority is the bounded append (ADR 0037). Any other agent may propose, never
amend.

## Evaluation gate

The criteria are frozen by a person; the evaluation is independent where the mode is not `off`.
There is one **synthesis review** per evolution round:

- The review card is created for `(evolution, delivery_round)` as usual. The reviewer reads the
  evolution brief, the rollup, the children's reports and each declared evaluation command's
  result. It does **not** re-review the children's diffs — each child has its own review at its
  own height.
- The report shape is unchanged: answer the acceptance items; a `met` needs an evidence
  anchor; at least one command anchor is required. Three evolution-specific refusals apply:
  1. a frozen criterion may not be `not_applicable` — cancelling a hard child is not
     achievement;
  2. a `command:` criterion must appear, normalised, among the report's command anchors, **and
     the note must record the exit code/output actually observed** — a failed `grep` appearing
     in an anchor is not evidence;
  3. `APPROVE` requires every criterion `met` (the existing coverage check already refuses
     `partial` and `not_met`).
- **No new error code.** These reuse `ACCEPTANCE_INCOMPLETE` with
  `details.reason = "evolution_criterion_na" | "evolution_evaluation_missing"`.
- **The evaluation must be observable.** The evolution has no lane, so the review's working
  directory is the project's, after the children have landed where the project's gate can see
  them. A command that needs an unmerged child worktree is unobservable: the reviewer records
  `n/a — gate unobservable`, may not `APPROVE`, and either `REJECT`s or escalates. The
  project's own `review_gate` still applies; a criterion's `command:` is an additional
  required run.
- **The evolution rollup answers two sections**: one line per **current** child (with `ref` —
  the existing rollup completeness check; detached historical children are not listed) and one
  line per frozen criterion **without `ref`** (a criterion line must not look like a child to
  `rollupGapOf` or an epic parent reports `unexpectedChildren`). Under `auto`/`human` a
  criterion line is `partial` plus a pointer to the children's evidence; under `off` it is the
  producer's declared `met`. The board never writes the verdict; the review report is the
  verdict.
- **`off` is a standard explicit trust opt-out, not an evolution default.** With no synthesis
  review, the deliverer's declaration is the only statement that the goal was reached, and a
  `command:` criterion is not independently executed. The rollup/acceptance coverage gate still
  runs. Creation surfaces this cost; `auto` (independent review) remains the default.
- **Nesting.** Under an epic, the epic's rollup cites the evolution's rollup as that child's
  evidence and the epic's reviewer reads the evolution's review. The two reviews judge their
  own height's criteria; they are not duplicate acceptance.

### The metric is optional evidence, not a gate

- If a round has a metric, the reviewer may write `meta.metric` (a number),
  `meta.metric_command` (the command text) and `meta.metric_round` on **that round's review
  card**. `replan_evolution` copies it into `meta.round_digest.metric`; `doctor`/`console`
  show the trend.
- It is **not** an `APPROVE` gate and **not** a renewal licence. A round without a metric can be
  approved, checkpointed and renewed; the director decides on the review verdict, criterion
  coverage and the plan diff.
- A metric command may only come from a human-frozen `command:` criterion. The director may
  **select** it; it may not add or rewrite a command, and gains no new command-execution
  authority.

### Command execution

A command string is card data, not something an agent writes at review time. The reviewer runs
it verbatim in the project directory, within the review turn, and records the exit code and
output. A container-only gate that cannot run there is unobservable and cannot be approved.

### must-fix items

A review's numbered must-fix items live for **this round only**: they are written to
`meta.round_digest.must_fix` (bounded, at most 8), to the review's `kind=change` comment and to
the replan ledger. They are **never appended to the evolution's permanent acceptance**, which
holds only the criteria (≤128) — otherwise a long run would exhaust the 192-item acceptance. The
next round's reviewer reads the previous review and ledger, not a permanent baseline.

## Replan

Trigger: an evolution in `in_review` receives `REJECT`, is inside the safety cap, and passes
the no-progress check. The executor (`replan_evolution`) runs in this order, crash-safe:

1. **Detach the round's children.** For every terminal child of the evolution, remove the
   parent edge (`relation remove <evolution> <relation-id>`), idempotently — a re-run after a
   crash finds the remaining edges and skips the rest. The children, reports and reviews stay.
   This must happen **before** the next increment is created, or the old and new children
   together exceed the parent fan-in of 32. Round 1 has no children; skip.
2. **Write the markers**: `meta.rework_round`, `meta.review_rejects` (the existing rework
   audit) and `meta.round_digest` (this round's counts, optional metric, plan hash, refs,
   must-fix). The round then moves with the two-hop bump; no counter is written.
3. **Post the review findings** as a `change` comment (the existing behaviour).
4. **Two-hop** `in_review → in_progress → todo`, which bumps `delivery_round`.
5. **Enqueue one director `replan` row**, idempotent on `(ref, round)`; no placeholder card is
   created.
6. **Close the review card last.**

**The director's replan programme** (a `replan` reference in the director skill) reads the
evolution card and brief, the frozen acceptance, the previous review report and verdict, the
children's states and reports, the previous round plan, and the current fan-in bound, then:

- produces a **ledger**: every `partial`/`not_met` criterion is covered by at least one new
  card, and every open item from the previous round's handoff or must-fix list has one
  disposition (owned, created, declined, escalated);
- creates 1..`RELATION_FANIN_MAX` (currently 32) child `task` cards (role, target, acceptance,
  `blocks` edges), each carrying `meta.evolution_of=<ref>` and `meta.plan_round=<round>`, with
  the idempotency key `evolution|<ref>|r<round>|<n>`;
- gives each child `status=todo`, the evolution's reporter, and `acceptance_mode` from the
  project's `docs/agents/create-card.md` (default `auto`, not `off`);
- attaches each child with `relation add <evolution> --type parent --target <child>` —
  `--parent` only contributes to the idempotency key and creates no edge;
- records the plan with `issue meta --if-version` (the CAS path; `issue update --if-version` is
  a no-op), writing `meta.round_plan {round, refs, hash}`, and leaves a `decision` comment with
  the rationale, the change from the previous plan, and how each unmet criterion is covered;
- settles by `readReplanOutcome`; two failures fail the row and the evolution holds `no_plan`;
- **may append 1..3 criteria per update** (ADR 0037) when the goal names a property the frozen
  list leaves unmeasured: each with its evidence and its evaluation method, named in the
  `decision` comment, evaluated by the next synthesis review. It **may not amend a criterion** —
  a frozen criterion whose wording must change is escalated to a person (E2);
- **may run the divergence as at most three one-shot lens children** (ADR 0036) — goal
  coverage, operational failure, falsification, one lens each — each returning at most two
  candidates with an evidence anchor, evaluation method and why now. The director verifies
  every anchor, disposes every candidate in the `decision` comment, performs every board write
  and records the lens/candidate/adopted counts; a kind without subagents runs each lens
  in-turn.

**The no-progress guard** is a pure function in the domain layer:

- round 1 has no previous round; the guard is skipped;
- before planning round N>1: when the review report's counts/digest/metric are identical to
  `meta.round_digest` and `meta.round_plan.hash` equals `round_digest.plan_hash` → do not
  replan; hold `no_progress`;
- after planning: a new `plan.hash` computed from **content** — role + normalised title +
  acceptance keys + relative `blocks` structure, **never a child `ref`** — equal to the
  digest's hash with an unchanged evaluation → refuse to execute and hold. Without that
  normalisation every round's new refs change the hash and the guard never fires.
- **No new information, no next round.**

`meta.round_digest` is a bounded cache, not a second truth: its semantics live in the review
report, and a lost digest can be recomputed. It exists so the guard does not depend on an
archived review card.

## Budget and stopping

- **Safety (`max_rounds`) is the only evolution budget.** Default **12**, `[1,64]`; **64 is a
  hard code constant** that needs an ADR to change. The default of 12 is one slice, i.e. "run
  one slice and then check"; a human who raises it (≤64) authorizes the director to renew
  within the cap. At the cap the card holds `evolution_cap` and a person decides. It is not a
  total the human must predict up front.
- **A slice is the checkpoint cadence.** `slice_rounds` default **12**, `[1,12]`. When the
  slice boundary is reached, the loop enqueues a director **checkpoint** row carrying the
  metric trend (when present), the rounds used, the plans tried, the unmet criteria and gaps,
  and the remaining cap. The **director** decides continue / stop / adjust the plan / adjust
  the metric or slice, writing `meta.checkpoint` + a `decision` comment. The checkpoint turn
  also reads the goal against the frozen criteria: at most five evidenced candidates, each with
  one disposition in the decision comment; a proposed criterion, goal change or raised cap
  escalates to the person (E2). A normal checkpoint does not block the card and does not
  interrupt a person; only a director escalation does.
- **The loop's defaults fill a missing value, never override a frozen one.** The two keys are
  `MEERKAT_TASKPANEL_EVOLUTION_SLICE_ROUNDS` (flag `--evolution-slice-rounds`; 1..12, default
  12) and `MEERKAT_TASKPANEL_EVOLUTION_MAX_ROUNDS` (flag `--evolution-max-rounds`; 1..64,
  default 12). A card's own `evolution_json` value always wins, so an operator cannot raise a
  person's safety cap from the environment; the loop default applies only to a legacy or
  hand-written card with no value. The loop resolves both once and carries them on its
  `issue reconcile --workflow` call, whose request body the board's planner reads — so the
  value an operator sets on the loop is the value the cap and the checkpoint are measured
  against, not a second default inside the board. An out-of-range value fails fast with
  `VALIDATION_FAILED` (field, received, min, max) at loop start — never a silent clamp.
- **There is no other evolution key.** The resolved loop configuration carries exactly these
  two evolution values; there is no card-count, batch or wall-clock default to add later.
- **52 rounds is five slices** (12/12/12/12/4): the director renews at each checkpoint and the
  safety cap is 64. No metric is required at any of them; when there is one it is shown as a
  trend.
- **There is no wall-clock budget.** A stalled or dead process is the supervisor's concern:
  worker heartbeat (≤10 min), loop card heartbeat (5 min), patrol
  stale (30 min), stale-claim takeover, attempts/recoveries bounds, and pool
  heartbeat/`isProcessAlive`/`recoverStaleCards`. A card turn has no bound either (ADR 0039);
  a turn past an hour is listed by the doctor, never stopped. An evolution-level clock would
  duplicate those checks and could stop a slow but legal run.
- **There is no card-count or batch budget.** The current increment's ≤32 is the parent fan-in
  (ADR 0026), a structural limit the planner pre-checks; `doctor`/`console` show increment
  counts for observation only. They never stop a card.
- **`max_rounds` and the slice are checked before every new round.** Safety wins if both are
  due: hold first, and if a person raises the cap the next tick runs the checkpoint.
- **No hold is released automatically** (ADR 0009). Only a person moves the card out.
- **The per-card rework breaker (cap 4) and the generic looping thresholds are switched off
  for evolution cards.** The evolution stops only on its own safety/slice checkpoint and
  no-progress guard; otherwise a 12-round budget would really be four.

| State | Action |
|---|---|
| every criterion `met` + `APPROVE` | `auto`: → `done`, writing `meta.accepted_by` / `accepted_round`; `human`: record the verdict, leave `in_review`; `off`: the loop auto-accepts through the coverage gate |
| `REJECT` + inside safety + progress | detach the increment → replan → the next increment |
| slice boundary reached | director checkpoint; continue/stop/adjust, without interrupting a person |
| `max_rounds` reached | hold `evolution_cap`; escalate to a person |
| plan and evaluation both unchanged | director checkpoint; no new plan → `no_progress` hold |
| replan produces no plan / fails twice | hold `no_plan` |
| a child `blocked(decision)` / `awaiting` | the evolution waits; visible to a person; never routed around |
| the goal names a property the criteria leave unmeasured | the director appends 1..3 criteria (ADR 0037) with evidence and method; the next review evaluates them |
| a frozen criterion's wording needs changing | a person decides; the list is append-only, so the repair is a new criterion — or a new evolution when the append was wrong |
| a non-director agent appends a criterion | refused (`VALIDATION_FAILED`, field `criterion`); only a person or the Director lane may |
| a person cancels | `canceled` (not acceptance) |
| the director continues | the next slice, no human needed |
| the director stops | no plan for the round; the card stays `todo` for a person (console `evolution-stopped`, doctor `STOPPED`); the person resumes through a release (`blocked → todo` round-trip or `reopen`), which starts a new epoch |
| the director escalates | hold `escalation` (`blocked/decision`, E2); a person decides |
| a person releases a hold / reopens | a new epoch; the criteria stay frozen |

## Invariants

- **G1 — a person freezes the goal.** The goal, the initial criteria and the safety cap are
  human decisions; the director's only criterion authority is the bounded append (1..3 per
  update, ≤128 total, ADR 0037), and any other agent may only propose. Without a human freeze
  an evolution never enters an automatic round.
- **G2 — evaluation is independent.** In `auto`/`human` the reviewer lane evaluates and the
  producer never evaluates its own evolution. `off` is the standard explicit trust opt-out and
  its cost is recorded at creation; it is not the default.
- **G3 — one plan, one evaluation, one decision per round.** No evaluation, no next round.
- **G4 — a bounded epoch.** Each epoch is a sequence of slices (default 12 rounds); the
  director renews inside the human's safety cap (≤64). **Safety is the only evolution budget**;
  slices are the decision cadence; the metric is optional evidence, never a renewal threshold.
  No card-count or time budget exists; process liveness is the supervisor's.
- **G5 — no progress, no spend.** The same plan (content hash) with the same evaluation holds.
- **G6 — the board decides, the loop writes.** The pure planner lives in `core/domain`, the
  executor in `orchestrator`, and the director only reads, comments, creates cards and releases
  through `taskctl`. `meta.checkpoint`, `meta.round_plan` and detaching are the loop's writes;
  the director's decision stays in the `decision` comment.
- **G7 — storage first.** An evolution may have an epic parent, never a `task`/`evolution`
  parent; a child is a `task` and may not be upgraded to `epic`; criteria are append-only after
  the freeze; the container is never claimable; `kind` never moves into or out of `evolution`
  through an update.
- **G8 — observable.** `doctor` and `console` answer: which round, which criteria are unmet,
  what the last evaluation was, and why it stopped.
- **G9 — one synthesis review per evolution round.** A child's review never substitutes for
  it, and the per-card rework breaker does not apply.
- **G10 — container boundaries.** No new children while the evolution is `in_review`/terminal;
  no `canceled` with a non-terminal child; a release goes to `todo|backlog`. `awaiting`
  follows the standard state machine.
- **G11 — the current increment is bounded.** The evolution holds only the current round's
  ≤32 children; a replan detaches terminal children first. History lives in
  `meta.evolution_of` + `meta.plan_round` + reports/reviews/digest, not in parent edges.
- **G12 — `off` is declarative.** An `off` evolution's rollup criterion lines are the
  producer's declared `met`, and `command:` criteria are not independently executed. That is
  the trust cost, surfaced at creation.
- **G13 — decision rows settle by their own probes.** `replan` and `checkpoint` rows never use
  the generic question rule; one decision row per round, safety → checkpoint → replan.

## Failure modes

| Dependency / situation | Behaviour |
|---|---|
| evaluation command missing or unobservable | the reviewer cannot `APPROVE`; `REJECT` or escalate; `ACCEPTANCE_INCOMPLETE` names it |
| a criterion is not measurable (ambiguous wording) | the card stays in `backlog` with a `confirm_request` until a person confirms the evaluation method |
| director lane not installed / two failures | the replan row fails, the evolution holds `no_plan`, `doctor` reports it |
| reviewer not configured | the existing `reviewer_not_configured` finding; the evolution waits in `in_review`, visible to the SLA patrol |
| a round's plan exceeds 32 children | the planner pre-check refuses; the board's relation edge is the backstop; a larger scope is a person's decision |
| the slice boundary is reached | a director checkpoint; continue/stop/adjust, without interrupting a person |
| the director has no new plan / escalates | a hold; a person decides |
| the safety cap (default 12, cap 64) is reached | `evolution_cap`, escalated to a person; they may raise it to ≤64 or start a new card/ADR |
| a high round count with no metric | allowed; the director decides on review/criteria/plan diff; a metric is optional |
| a long run with no progress | a checkpoint; no new plan → `no_progress`, escalated |
| the same plan repeats | `no_progress` hold |
| a child is cancelled to "bypass" a criterion | a frozen criterion may not be `not_applicable`; cancellation is not achievement |
| the old increment is not detached before the new cards | the old + new children exceed fan-in 32 and the relation write refuses; `replan_evolution` detaches first |
| a crash after detaching but before the new cards | idempotent: the relation list shows the remaining edges; children, reports and reviews are already preserved; the next tick recomputes |
| a crash between writing markers and creating cards | idempotency keys + settle-by-board-state (`readReplanOutcome`); the next tick recomputes |
| a replan/checkpoint row idles | its dedicated probe reports unsettled; the generic question rule would treat the `todo` card as settled |
| reconcile re-closes a hold | `assessClose` returns `held` for the evolution hold codes |
| a worker turn exits without delivering | P7 aligns the worker turn with the review turn's board re-read: still `in_progress` with no open question → requeue |
| a child process stalls or dies | the existing supervisor machinery (pool heartbeat, patrol stale, stale claim, dead-row scan, attempts/recoveries, pool liveness); a long turn is doctor-visible, never killed |
| the evolution waits for a person | the existing `blocked_clarification` / `question_stale` SLA rows and the console |
| concurrent replans for one evolution | one row per `(ref, round)` + idempotency keys; the workflow pass holds one single-flight lock |
| an old plan is reused after a person releases the hold | a new epoch may reuse a plan, but the no-progress guard still applies |
| every child is terminal but none is `done` | `hold_card(no_progress)`; no `in_review` |
| a person releases `blocked → in_progress` | stays on the existing whitelist; a planless `in_progress` does not start a round — progress goes through `todo` |
| cancelling an evolution with open children | refused; dispose of the children first (`doctor` reports an orphan) |
| triage creates a child while the evolution is `in_review` | `tr_rel_parent_guard` refuses (evolution only); the card belongs to the next round |
| the per-card rework cap would fire first | the evolution branch turns the generic breaker off; only its own checkpoint and guard stop it |
| the previous review or plan is archived | `meta.round_digest` carries the counts, refs and hashes, and they can be recomputed |
| the evolution is scanned as a question/route/candidate | container kinds are skipped; it is neither assigned nor claimed |
| an evaluation command only runs in a child worktree | the review's cwd is the project directory; unobservable → `REJECT`/escalate |
| an epic has an evolution child | allowed: `epic → evolution → task`; the epic rollup cites the evolution's rollup |
| an epic or evolution is placed under an evolution, or a task becomes a parent | refused: the matrix allows only `epic → task\|evolution` and `evolution → task` |
| the director creates an epic child under an evolution | the trigger/service refuses; use `task` plus `blocks` edges |
| `issue update --kind` moves into or out of `evolution` | refused; creation is the only entry; the kind-downgrade trigger is the DB backstop |
| an `off` evolution has no independent evaluation | its criterion lines are the deliverer's declared `met`; commands are not run; creation warned about the trust cost |
| a `command:` criterion cites a failing command | the gate requires the observed result in the note; a failing command is not evidence |
| a hold is entered from `in_review` | the two-hop edge bumps `delivery_round`; safety and slice count the bumped value; do not subtract again |
| a closed-enum surface misses the fourth kind | the TS-12 enum tests and the API/CLI snapshots fail |

## Observability

An evolution must answer four questions without opening its children: **which round, which
criteria are unmet, what the last evaluation said, and why it stopped.**

The same facts are derived once, in `src/foundation/evolution-facts.mjs`, so the three
surfaces cannot disagree.

- `taskctl doctor` has an `evolutions` section. Per evolution it reports the round and the
  `round / max_rounds` position, the slice cadence, the last checkpoint (`checkpoint r<N>
  <decision>`), the hold (`hold <code> r<N> [E-code]`, or `released <code> r<N> [E-code]` when
  a person's later move started a new epoch and the code is audit only), the digest (`met / partial / not_met`,
  the optional metric, and the must-fix count), the newest evaluation's unmet criteria (the
  non-`met` lines of the newest review report, bounded to three in the human page), the current
  vs historical increment counts, and the state flags `DRAFT` (a `backlog` evolution waiting
  for the freeze), `STOPPED` (the director's checkpoint said stop at the current round),
  `NO DONE` (every attached child is terminal but none achieved) and `ORPHAN` (a detached
  child that is still live — a card that escaped the container and needs a person). The
  section costs three bounded, read-only calls per evolution: its increment history
  (`--meta evolution_of`, archived included, limit 500), its review list (limit 20) and that
  review's report. A failed read is an `errors` entry, never a reason to stop the report.
  DRAFT, STOPPED, NO DONE and ORPHAN are attention reasons; the counts themselves never stop
  a card.
- `taskctl console` shows a `backlog` evolution as `evolution-confirm` (the freeze the person
  owes), a `todo` evolution whose director checkpoint said stop as `evolution-stopped`, and,
  under a held evolution's question, one facts line: round, the hold code (or `released
  <code>` once a later move made it audit), checkpoint decision, digest and must-fix count,
  plus the current vs historical increment counts (one bounded history read per rendered
  evolution).
- The SLA patrol's `blocked_clarification` evidence carries `evidence.evolution`
  (`round`, `slice_rounds`, `max_rounds`, `checkpoint_round`, `checkpoint_decision`,
  `hold_code`, `escalation`) so an alert says which epoch stopped and why. The alert's own
  fields and thresholds are unchanged; no new timer is added.
- The metric trend, when present, comes from `meta.round_digest.metric`; a round without one
  shows no trend, which is not an error.
- Historical increments are queried by `issue list --meta evolution_of=<ref>` including
  archived cards (`--include-archived`); detaching a parent edge does not delete or hide the
  card, and archiving does not either. **Archive is a person's act** (`issue archive`); the
  loop never archives a card, and `meta` stays queryable afterward. Doctor and console show
  the current increment count beside the historical one for observation only — there is no
  count budget.
- A held evolution is never reconciled back into `in_review`: `assessClose` returns `held`
  for every evolution hold code (`evolution_cap`, `no_progress`, `no_plan`, `escalation`),
  and the sweep records `none/held`.

## Non-goals

- A separate `evolutions` table, a separate controller process, or a second state source.
- An evolution-specific `awaiting` rule (the standard state machine applies; neither forced nor
  forbidden).
- Nested evolutions (an evolution as another evolution's child).
- An epic as an evolution child (measure nested rollup/review cost first; a new ADR would be
  needed).
- Time-boxed sprints or iteration planning.
- An agent proposing and grading its own criteria, or amending a criterion automatically.
- Multiple reviewers, quorum, or a separate per-round snapshot (possible later).
- A metric-required threshold for long runs (a metric is evidence, not a licence).
- A card-count or wall-clock evolution budget.
- The evolution views in the web UI (a separate design round; P1 ships only unknown-kind
  compatibility).
- `taskctl closeout` / top-level `sweep` (these commands do not exist).

## How it was staged

The design was staged so each card landed separately reviewable:

1. **P0** — this page, ADR 0027, the glossary terms, the cross-links and the E2 carve-out
   (documentation only).
2. **P1** — the shape: enum, `evolution_json`, the migration and its triggers, the parent
   matrix, wire (`role=evolution`), CLI, the contract snapshots, `kind` immutability, the
   human-only goal/criteria/cap and the CAS write path, minimal web compatibility. (The
   director's bounded criterion append was split out later, in ADR 0037.)
3. **P2** — container behaviour: rollup (two sections), review dispatch, auto-start up the
   parent chain, scan skips, `epic → evolution → task`, current increment ≤32, detach after a
   round, detach-history queries.
4. **P3** — the evaluation gate: the synthesis review, criterion/command rules, the reviewer
   protocol, the error-text details, the optional metric, must-fix per round.
5. **P4** — replan: the evolution phase, its two actions, the director's replan programme, the
   content-only plan hash, the digest, the dedicated probes and the breaker switch-off.
6. **P5** — budget, stopping and observability: the slice/checkpoint and safety cap, hold codes,
   cancel guard, `assessClose` hold, `doctor`/`console`/SLA rows, the two configuration keys and
   the CLI flags, detach retention/archive.
7. **P6/P7** — the web design round and implementation; reliability and self-check.

## See also

- [ADR 0027](adr/0027-evolution-is-a-card-kind.md) — the decision: the fourth kind, the
  evolution round, replan, the budget and the naming. [ADR 0026](adr/0026-relation-fan-in-32.md)
  is the fan-in bound on one increment.
- [lifecycle.md](lifecycle.md) — the card state machine, the delivery round and containers.
- [acceptance.md](acceptance.md) — who closes a card, and what `off` means for an evolution.
- [scheduling.md](scheduling.md) — the workflow pass, the director lane and the replan/
  checkpoint rows that plan an increment.
- [../GLOSSARY.md](../GLOSSARY.md) — Evolution, Goal (evolution), Evolution round, Increment,
  Slice, Evaluation, Evolution epoch.
