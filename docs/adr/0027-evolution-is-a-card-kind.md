# 0027 — An evolution is a fourth card kind

- **Status**: Proposed — the goal/criteria authority is superseded by
  [ADR 0037](0037-the-director-may-append-a-criterion.md); everything else stands.
- **Date**: 2026-11-16
- **Extends**: the kind vocabulary recorded by ADR 0014 (`task | epic | review`). ADR 0014 is
  marked *amended by this ADR*: the review's identity rules stand, the enumeration widens.
- **Relates to**: ADR 0026 (parent fan-in 32) — the structural bound on one increment; ADR 0009
  (a cycle stops at a human decision); ADR 0017 (a claim-cycle exit interrupts the turn);
  ADR 0023 (the director is read-only).
- **Replaces**: the three-value `kind` rule in `docs/lifecycle.md` §1 and the stale two-value
  `GLOSSARY.md` (`Kind`) entry, the epic-only container rule in `docs/lifecycle.md` §6 and
  `GLOSSARY.md` (`Rollup`), and the "an epic is the only container" statements in
  `docs/scheduling.md` and `docs/acceptance.md`. The replacement is a **design** until this
  ADR is accepted; the implementation lands in the P1–P7 cards and is described in
  [`docs/evolutions.md`](../evolutions.md).

## Context

A human states a goal and expects the system to keep planning, working, evaluating and
improving until the goal is met. The board already has every loop primitive one round needs:
atomic claim, worker turns, delivery reports, an independent review card, `delivery_round`,
container rollup and a bounded stop at a human decision (ADR 0009).

What it does not have is an object that carries the *whole* self-iterating run:

- a **frozen completion criterion** above any single card's acceptance;
- an **independent evaluation** of that criterion, not the producer's own word;
- a **replan** that turns a failed evaluation into the next set of cards, rather than a
  same-card rework;
- a **goal-level budget** with a checkpoint cadence at which the director decides whether to
  continue.

The missing piece is therefore not another loop — it is a container with identity, lifecycle,
frozen criteria, independent evaluation and a safety cap. Every one of those mechanisms is
task-scoped: comments, reports, acceptance, review cards, rollups and the status machine all
key on a card row. The container must be a card row to reuse them, not a second entity with a
second truth.

## Decision

`kind` becomes `task | epic | review | evolution`. An **evolution** is a fourth card kind: a
non-claimable container that carries a goal, a frozen criterion list, how each criterion is
evaluated, and a safety cap. It reuses the existing comment, report, acceptance, review,
rollup and status machinery unchanged.

- **It is a container, not a worker.** An evolution is never claimed, has no worker session
  and no lane. Planning happens in the director lane, execution in its child `task` cards,
  evaluation in the reviewer lane, writes in the loop. Its `in_progress` is written by the
  board when its first child starts, exactly like an epic's.
- **One round/hold state.** The evolution round **is** the evolution card's
  `delivery_round`; the stopping epoch is `meta.loop_hold_round`; the round's plan is
  `meta.round_plan`; the slice origin is `meta.checkpoint_round`; the hold reason is
  `meta.loop_hold_code`. No `evolution_round`, `evolution_hold_round`, `evolution_plan`,
  `evolution_last` or `evolution_result` is introduced.
- **The criteria are frozen by a human and evaluated independently.** `acceptance_json`
  remains the coverage authority; `evolution_json.criteria` is the frozen key list that
  distinguishes evolution criteria from review must-fix items. One **synthesis review** per
  round judges each criterion `met | partial | not_met` with evidence and the declared
  evaluation commands. Criteria are capped at 128 so the permanent acceptance (192 total)
  keeps room for the review checklist and later criteria; the report item cap (192) and byte
  cap (256 KiB) rise with it so an evaluation of every criterion always fits.
- **Failure replans; it does not rework.** On `REJECT` inside the budget and with progress,
  the evolution detaches its current increment's terminal children and plans the next
  increment as 1..N new child cards. A no-progress guard compares the round's plan hash and
  evaluation digest and holds instead of spending another round. The **plan hash is computed
  from content** — role, normalised title, acceptance keys and the relative `blocks` structure
  — **never from a child ref**; new refs every round would otherwise keep the guard from ever
  firing. A round's must-fix items are recorded in `meta.round_digest.must_fix` (bounded), the
  review's `change` comment and the next ledger, never appended to the permanent acceptance.
- **The budget is `max_rounds` and nothing else.** `max_rounds` defaults to **12**, is
  validated in `[1,64]`, and 64 is a hard code constant that needs an ADR to change. A
  **slice** of `slice_rounds` (default **12**, `[1,12]`) is the checkpoint cadence, not a
  budget: at the slice boundary the **director** decides continue / stop / adjust the plan /
  adjust the metric or slice, without interrupting the human. At `max_rounds` the card holds
  `evolution_cap` and the decision goes to a human. There is no `max_plan_cards`, no
  `max_total_cards` and no `max_wall_clock_ms`: card count and elapsed time are not budgets,
  and a stalled process is the supervisor's problem (turn timeout, heartbeats, patrol stale,
  stale-claim takeover, attempts/recoveries, pool liveness), not a second clock.
- **The current increment is structurally bounded, not budgeted.** An evolution holds only its
  current round's children, at most `RELATION_FANIN_MAX = 32` (ADR 0026). A replan **detaches**
  the terminal children's parent edges first; the cards, reports and reviews survive, and
  history is queried by `meta.evolution_of` + `meta.plan_round`. No placeholder child exists.
- **The decision authority is split.** A human freezes the goal, the criteria and the safety cap
  (`max_rounds`), and makes the final acceptance decision the card's `acceptance_mode` names. A
  person also decides a goal change or a cap raise. The director decides renewal, the slice,
  the metric choice and every round's plan, inside the human's cap. Agents may propose a
  criterion change; they may never amend one. This is the project's **E2 carve-out**: general
  E2 belongs to the director, evolution goal/criteria are human-only.
- **`kind` is immutable.** `issue create --kind evolution` is the only way in;
  `issue update --kind` refuses `evolution` as source or target. There is no promotion,
  demotion or second creation path, and no `task → evolution` gap in `evolution_json`.
- **`role` is derived, and the derivation must know the new kind.** `taskToWire` gains
  `evolution`; without it an evolution card would read as `task` on the wire, in `issue get`,
  in `card.md` and in every consumer.
- **The database is the first enforcement.** A `kind='evolution'` row must carry a shaped
  `evolution_json` (criteria non-empty, each criterion evaluated); every criterion must exist
  in `acceptance_json`; criteria are append-only once `frozen_at` is set; a container is never
  claimed; a child of an evolution is a `task` and may not be upgraded to an `epic`; an
  evolution may not be cancelled while a child is non-terminal; and a new parent edge is
  refused while an **evolution** is `in_review`/terminal. Each rule is mirrored by a domain
  check and pinned in `test/contract/**`; the actor—"only a human amends a criterion"—is not a
  column and stays a service rule.

### The round, the checkpoint and the hold

- A **round** is `plan → execute → evaluate → decide`. Planning is one director `replan` row
  per `(ref, round)`; evaluation is one review card per `(evolution, delivery_round)`;
  the decision is the review verdict plus the loop's outcomes.
- A **slice** is `slice_rounds` consecutive rounds inside one epoch. At its boundary the loop
  enqueues one director `checkpoint` row. The director writes
  `meta.checkpoint {round, decision, slice_rounds?, metric?, rationale?}` and a `decision`
  comment; `decision ∈ continue | stop | escalate`. A normal checkpoint does **not** block the
  card and does not wake a person. On `continue` the loop writes
  `meta.checkpoint_round = delivery_round - 1` and plans the next round.
- **One decision row per round.** Safety first, then checkpoint, then replan: the loop enqueues
  exactly one, so two rows never write the same card.
- **Dedicated outcome probes.** A `replan` or `checkpoint` row settles by its own probe
  (`readReplanOutcome`: old children detached, `meta.round_plan.round === round`, at least one
  new child; `readCheckpointOutcome`: `meta.checkpoint.round === round` with a valid decision).
  The generic question rule—"not in `in_progress` is settled"—would read these `todo` cards as
  settled the moment the director starts, so it must not be used for them.
- **A hold survives reconcile.** `reconcileContainers` re-rolls a blocked container whose
  children are all terminal into `in_review`. For a blocked evolution carrying
  `evolution_cap`, `no_progress` or `no_plan`, `assessClose` must return `held` and leave it
  alone; otherwise the card is pulled back into review in the same tick and the human never
  sees the stop.
- **The per-card rework breaker is off.** The generic `review_rejects` cap 4 and the looping
  thresholds in `planLoopBreakers`/`doctor` must not stop an evolution; only its slice,
  safety cap and no-progress guard do. Otherwise a 12-round budget behaves as a 4-round one.
- **`awaiting` and `acceptance_mode` follow the standard rules.** `awaiting` remains the
  attention overlay on an in-progress card; an evolution is a container and does not get a
  special rule, and it is neither forced nor forbidden. `acceptance_mode` resolves exactly as
  for any card (explicit value, project rule, epic graph; `auto` default). `off` is an explicit
  trust opt-out and is allowed; an `off` evolution has no synthesis review, so its rollup
  criterion lines are the producer's declared `met` and its `command:` criteria are not
  independently executed. That cost is surfaced when the card is created.

### The naming decision

The container is called **Evolution**; the one sentence saying what it is trying to reach is
its **Goal**; one `计划 → 执行 → 评估 → 决定` pass is an **Evolution round**; the 1..N cards it
creates are an **Increment**; the checkpoint cadence is a **Slice**; the independent judgement
is an **Evaluation**; and the bounded run is an **Evolution epoch**.

- `objective` / `goal` as the *container's* name — rejected: every card already has a goal.
  Naming the container "objective" would collide with the goal of the work inside it. The
  container stays **Evolution**; its brief's one-sentence field is `goal`.
- `loop` — rejected: `taskctl loop` is a real command, `loop/` is the loop's runtime state
  directory, and the documentation calls the supervisor "the loop" throughout. `kind=loop`
  would produce "the loop is working a loop card".
- `trajectory` / `pursuit` / `convergence` — rejected as weaker: they name a path, an effort
  or a convergence, not repeated self-improvement.
- `iteration` — deliberately **not** reused. In the glossary it names a time-boxed grouping
  that does not exist, and an evolution round is not a sprint.
- `evolution` — adopted: self-iteration and round-by-round improvement, countable, with no
  existing use in the tree.

### How the round runs

1. A human creates the card with `--goal` and its criteria (or confirms an intake draft); the
   criteria and their evaluation method are frozen, and the card is `todo`.
2. The workflow's **evolutions** phase enqueues a director `replan` row for a round with no
   plan yet. The director reads the goal, the criteria, the last evaluation and the children,
   and creates 1..32 child `task` cards as the increment.
3. Children are claimed and worked like any other card. When every child is terminal and at
   least one is `done`, the board rolls the evolution up and moves it to `in_review`.
4. One **synthesis review** per round judges each frozen criterion against the children's
   reports and the declared evaluation commands.
5. `APPROVE` closes the evolution at its acceptance mode. `REJECT` inside the safety cap and
   with progress detaches the increment and replans; at a slice boundary the director
   checkpoints first; otherwise the card holds for a decision.
6. The safety cap is checked before every new round. At the cap, or when the plan and the
   evaluation are both unchanged, the evolution holds and a person decides what happens next.

The full lifecycle, gate, budgets and failure modes are
[`docs/evolutions.md`](../evolutions.md)'s subject; this ADR records only the decision.

## Why

- **One truth.** Review cards, acceptance, reports, comments, relations and identifiers are
  task-scoped. Making the evolution a card row reuses that audit machinery instead of
  building a second one; a separate `evolutions` table would need a second evaluation and
  evidence model, or one epic per round as a shim.
- **Rules belong to the kind.** Non-claimability, container rollup, the evaluation gate, the
  budget and the stop are all `kind='evolution'` conditions, enforceable in the database and
  visible in the contract, rather than an epic that happens to carry a meta key.
- **The run model does not change.** The evolution is a pure planning phase inside the
  existing workflow pass: no new loop, no controller process, no second scheduler, no second
  dispatch source. Planning stays with the director, evaluation with the reviewer, writes
  with the loop.
- **A slice is a decision cadence, not a guessed total.** The user's own long run was 52
  rounds; a single number guessed up front is either too small (stops early) or a licence to
  burn. Twelve-round slices with a director checkpoint make 52 rounds five renewals, while the
  hard cap of 64 keeps the authority with a human.
- **Precedent.** ADR 0014 made a review a third kind for the same reason — one stored
  discriminant instead of a derived projection read differently by every surface.

## Considered options

| Option | Evolution identity | Reuses review/acceptance | Where the rules live | Cost | Verdict |
|---|---|---|---|---|---|
| A. `epic` + `meta.evolution` | hidden subtype, no kind | fully | `kind==='epic' && meta has key` scattered across the tree | lowest | rejected: not a first-class object; the database cannot enforce by evolution; the UI cannot tell them apart |
| B. `epic` + `task_evolutions` side table | an independent row, still an epic | fully | side table plus a second `kind==='epic'` check | medium | rejected: still a hidden subtype, and a 1:1 side table has no precedent here |
| C. fourth kind `evolution` | first-class card kind | fully | the kind is the rule | medium-high (enum/CHECK/contract/UI) | **chosen** |
| D. independent `evolutions` table | independent entity | needs a second evaluation/evidence model, or one epic per round | new entity plus a new review mechanism | high | rejected: two truths; review/acceptance are task-scoped |
| E. independent controller process | external state | not applicable | a second state source | high | rejected: violates "the board is the single truth"; adds a failure boundary |

**The current increment.** With the kind chosen, a second choice is how repeated rounds avoid
the new parent fan-in bound (32, ADR 0026):

| Option | History | Rollup | Cost | Verdict |
|---|---|---|---|---|
| A. Keep every child attached forever | all parent edges | rollup grows every round past fan-in 32 | breaks at the second increment | rejected |
| B. One epic per round | an epic child per increment | every round adds a nested container, and nested rollup/review is unmeasured | high; not measured | rejected |
| C. Keep only the current increment; detach terminal children | cards keep `meta.evolution_of` + `meta.plan_round`; reports and reviews stay | rollup is one line per current child + one line per criterion | one idempotent detach before each replan | **chosen** |

**The budget.** `max_rounds` only (12 default, 64 hard cap) with a slice checkpoint; no
`max_plan_cards`/`max_total_cards`/`max_wall_clock_ms`. Rejected alternatives: a card-count
budget (the increment is already structurally bounded, and a count cap would stop a legitimate
large increment), a wall-clock budget (duplicates the supervisor's liveness machinery and stops
a slow-but-legal run), and a metric-required gate above 12 rounds (a metric is evidence, not a
licence).

## Consequences

- **Closed enumeration.** `TASK_KINDS`, `CREATABLE_KINDS`, the database `kind` CHECK, the
  wire, the CLI kind filter, the UI, the i18n catalogues, the design oracle and both contract
  snapshots move together (TS-12/TS-24). The creation and update vocabularies split: creation
  accepts `evolution`, update stays `task | epic`.
- **`isContainerKind(kind)`.** Every existing `kind === "epic"` container branch converges on
  one predicate (`epic | evolution`): the claim gate, auto-start, `CHILDREN_OPEN`, rollup,
  review dispatch and the scan skips. `tr_rel_parent_epic` generalises to
  `tr_rel_parent_container`; that is a widening of an existing rule, not a new relation.
- **Schema.** P1 adds one append-only migration, `0009_evolution.sql`: `tasks` is rebuilt with
  the widened kind CHECK and a new `evolution_json` column, and the kind-dependent triggers are
  recreated (shape, baseline, append-only, parent matrix, container-unclaimed, cancel guard,
  deliver gate, kind downgrade). It follows ADR 0014's create-new / copy / drop-old / rename-new
  procedure.
- **Configuration.** Two loop keys — `MEERKAT_TASKPANEL_EVOLUTION_MAX_ROUNDS` (default 12,
  `[1,64]`) and `..._EVOLUTION_SLICE_ROUNDS` (default 12, `[1,12]`) — with range validation and
  the product cap; they join `.env.example`, `src/foundation/constants.mjs`, the
  configuration-key contract and the loop flags. There is no card-count, batch or wall-clock
  key.
- **Recorded behaviour.** A container rollup stops being "an epic's report" and becomes "a
  container's report". An evolution rollup answers two sections — one line per **current**
  child (with `ref`, as an epic's does) and one line per frozen criterion (**without** `ref`, so
  an epic parent's `rollupGapOf` does not mistake it for an unexpected child) — while the review
  report, not the rollup, carries the verdict. The `off` variant is the one exception: its
  criterion lines are the producer's declared `met`.
- **Plan/execution split.** The planner is a pure function in `src/core/domain`, the executor
  in `src/orchestrator`, the director only reads and creates cards through `taskctl`. The
  per-card rework breaker (cap 4) is switched off for evolution cards, which stop only on their
  own slice/safety checkpoint and no-progress guard.
- **Detach history.** Detaching a parent edge does not delete the card. The card keeps
  `meta.evolution_of` and `meta.plan_round`; `issue list --meta evolution_of=<ref>` (including
  archived cards) and the web drawer's history view are the readers. Who archives is the
  project's existing retention rule; the meta stays queryable after archive.
- **Documents and skills.** `docs/evolutions.md` becomes the design page; this ADR joins the
  index; `docs/lifecycle.md`, `docs/scheduling.md`, `docs/acceptance.md` and `GLOSSARY.md`
  cross-link the proposed design instead of restating it; the director skill gains `replan` and
  `checkpoint` programmes, the board skill's lifecycle pages name the fourth kind, and the
  reviewer protocol gains an evolution-evaluation step. The full P7 inventory is the plan's
  §16.2 list.
- **Web.** P1 ships only a minimal compatibility pass (an unknown kind renders as a task, so
  the gate stays green); the evolution views are a separate design round (P6) with their own
  oracle.
- **Server and CLI.** The HTTP create/update body accepts the `evolution` object (the
  declared request schema and the handler must agree, checked by
  `scripts/verify/route-request.mjs`); the CLI gains `issue create --kind evolution --goal …
  --criterion … [--criterion-command …] [--evolution-slice-rounds n] [--evolution-max-rounds
  n]` and the matching `issue update` fields; `issue list --kind evolution` works. Agent writes
  to the human-only fields are refused with the field named.
- **`issue update --if-version` is a no-op today.** Every `evolution_json` write must carry a
  real CAS (`issue meta --if-version`, or a new `issue evolution` command); a bare update is
  refused, because a director and a human concurrently changing slice and criteria would lose
  a write.

## Known limits

- **The actor is not a column.** "Only a human freezes or amends criteria; an agent may only
  propose" is a service-layer rule, not a trigger, the same limit the acceptance model records.
- **Evaluation must be observable.** The evolution review has no lane; its working directory
  is the project's. A criterion whose command can only run inside an unmerged child worktree is
  unobservable: the reviewer may `REJECT` or escalate, never `APPROVE` on it.
- **The reviewer lane is a dependency.** Without a reviewer a delivered evolution waits in
  `in_review`; without a director lane a replan row fails twice and the evolution holds
  `no_plan`.
- **Nested cost.** `epic → evolution` means the epic rollup cites the evolution's rollup and
  the epic reviewer reads the evolution's review. That path is real added verification work,
  and P2 must test it.
- **Children are only `task`.** Grouping an increment uses `meta.plan_round` plus `blocks`
  edges; allowing an epic child would need nested rollup/review measured first, and a new ADR.
- **`off` is a real trust cost.** An `off` evolution has no independent evaluation; its
  criterion lines are the producer's declaration and its `command:` criteria are not run by a
  reviewer. It remains a legal standard mode, not a hidden bypass.
- **No wall clock is a choice, not an omission.** A stalled worker turn, a dead pool process
  and a stale claim are already bounded by the supervisor's counters and heartbeats; a second
  evolution clock would duplicate and possibly mis-stop a slow but legal run.
- **The hold/reconcile rule is a domain + query rule.** If `assessClose` misses the evolution
  hold codes, the card is pulled back into review on the next tick; the P5 tests pin it.
- **The no-progress hash is normalisation-sensitive.** Criterion rewrites are by design a name
  change; a frozen criterion can only be appended to, so a changed criterion is a new
  criterion, not the same one reworded.

## Migration and rollback

This ADR changes documentation only: no migration, no schema, no contract in this card. P1
authors the append-only migration for the fourth kind and `evolution_json`; the review of that
card rehearses it on a database copy and runs `npm run verify:migrations`. A rollback would be
a **future forward migration** that narrows the CHECK and maps `kind='evolution'` rows back to
`epic`; it is authored only if a rollback is actually taken, never shipped in advance.
