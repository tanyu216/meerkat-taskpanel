# The scheduling model: task-card dispatch, the supervisor and the director

This page is the **architecture** of the loop: the components, their one-way boundaries,
and the logic that moves a card from the board to a worker session and back. It is not an
operations manual and not a code reference — exact bounds, retry ladders, per-kind wire
details and OS-unit text live in the modules named below and are enforced by their tests.

The model in one line: **the board is the source of truth, the claim is the only dispatch
source, and every clock is a bounded, idempotent pass over state the board already holds.**

## Design at a glance

| Component | Responsibility | Invariant it upholds |
|---|---|---|
| **ping** clock | prunes dead pids, probes the board's `/health`, keeps the registry honest | no board **API** read and no model turn; the probe never stops the board |
| **tick** clock | runs the deterministic passes in-process | one tick per cadence, under one lock |
| **poll** | scans candidates, claims, enqueues the handoff | **the atomic claim is the single dispatch source** |
| **patrol** | the SLA pass: stale claims, review aging, recovery, and the runtime directories' GC (TP-0585) | no silent state; every alert is re-checked before emit; every GC round logs its counts |
| **workflow** | review dispatch, verdict application, containers | the delivery gate is enforced by the board, not the prompt |
| **session pool** | worker and reviewer sessions per card, a director lane per project | one writer per card; concurrency is capped |
| **director** | assigns unowned cards, answers worker questions, plans replans and checkpoints, escalates an unsure reserved matter | the only LLM decision lane; it moves nothing to `done`; at a replan/checkpoint it may run at most three one-shot lens children |
| **subscriber** | event-driven early ticks | a latency path only — the clocks remain the fallback |
| **taskd guard** | keepalive for the board service itself | one guard per machine; one writer per data directory |
| **supervisor** | the clocks, pool and subscriber for one machine | one supervisor per machine, holding sessions of several agent kinds |

## The architecture in one picture

The supervisor is a pipeline, not a dispatcher with a queue beside it. Read top to bottom:
the OS units start it, a pass writes a row, the pool opens the lane, and every lane writes
the board back through `taskctl`.

```text
        OS UNITS  (launchd / systemd / cron) — one supervisor per machine
        ping · continue · session · subscribe
                                  │ starts
┌─────────────────────────────────▼────────────────────────────────────────┐
│ BOARD  (taskd) — node:sqlite, the source of truth                        │
│ cards · atomic claim (CAS) · workflow plan · SLA rows · events (SSE)     │
│ taskd guard keeps this process alive — it does not tick the loop         │
└──────────────▲──────────────────────────────────┬────────────────────────┘
               │ taskctl (writes/reads)           │ taskctl events follow
               │                                  │
┌──────────────▼───────────┐                  ┌───▼────────────────────────┐
│ SCHEDULER                │                  │ SUBSCRIBER                 │
│ `taskctl run`            │◀─────────────────│ `taskctl subscribe`        │
│ ping 60 s                │ early tick       │ debounce                   │
│ continue 600 s           │                  │ (local hub)                │
│ patrol/workflow/         │                  └────────────────────────────┘
│ poll (one lock)          │
└──────────────┬───────────┘
               │ enqueue row (handoff | question; route is a question row)
┌──────────────▼───────────────────────────────────────────────────────────┐
│ CARD QUEUE + STATE (durable files beside --state)                        │
│ cards.queue.json · sessions.state.json · subagents.state.json            │
│ workspaces.json · deferrals.json · SLA/workflow ledgers · locks          │
└──────────────┬───────────────────────────────────────────────────────────┘
               │ drain — only the pool opens, resumes or closes a lane
┌──────────────▼───────────────────────────────────────────────────────────┐
│ POOL  `taskctl pool` — one process; sessions keyed by (lane, actor kind) │
│ worker:<card>:r<n> (worker or reviewer)       director:<dir>            │
│ cwd = card worktree  cwd = target dir          cwd = project dir         │
└─────────┬───────────────────────────┬───────────────────────────┬────────┘
          │ kind=claude               │ kind=codex                │ kind=pi
  ┌───────▼───────┐           ┌───────▼───────┐           ┌───────▼───────┐
  │ Claude        │           │ Codex         │           │ Pi            │
  │ adapter       │           │ adapter       │           │ adapter       │
  └───────┬───────┘           └───────┬───────┘           └───────┬───────┘
          │                           │                           │
┌─────────▼───────────────────────────▼───────────────────────────▼────────┐
│ ROLE SKILLS (installed per kind, discovered from role.json)              │
│ jobs · linus · turing · reviewer · worker                                │
│ Claude lanes open with `/skill` + Flags; director is supervisor-only     │
└──────────────────────────────────────────────────────────────────────────┘
```

What the shape makes visible:

- **The clocks are the only triggers.** One supervisor per machine; the `taskd` guard keeps
  the board process alive but never ticks the loop. A lane is woken by a queue row, and a
  queue row exists only because a pass wrote it.
- **The passes decide, the lanes run.** The scheduler and subscriber are plain code — no
  model turn is spent deciding what to dispatch. The only LLM turns are the worker, reviewer
  and director lanes.
- **The queue is the only handoff.** A row is `queue_kind: handoff | question`; an unowned
  card's route row is a question row (`route: true`), not a third kind. Only the pool opens,
  resumes or closes a lane.
- **No arrow skips a layer.** The board is the source of truth, `taskctl` is the only way to
  it, and the subscriber is a latency path: the 600-second continue is the fallback that
  keeps working when it is not installed.
- **The supervisor holds no card state.** Everything it knows durably is in the queue and
  state files; everything authoritative is on the board. That is why a restart resumes
  rather than re-decides.

The read-only verbs — `taskctl loop`, `taskctl doctor`, `taskctl console` — read the state
files and the board; they are not slots in the pipeline.

Two execution shapes serve the same model: **resident** (default on launchd/systemd) with
the long-lived pool, and **one-shot** (cron) where each cadence runs the passes in-process
but poll claims nothing, so worker/reviewer dispatch is paused.

## The two clocks

The supervisor is a **scheduler**. It owns two clocks and performs no board **API** I/O
outside the deterministic passes; the ping's one outbound call is the read-only `/health`
liveness probe. The passes are separate top-level commands (`taskctl patrol`, `taskctl poll`,
`taskctl workflow`), and the supervisor runs them **in process**.

| | **ping** | **tick** | **session** |
|---|---|---|---|
| Cadence | 60 seconds | 600 seconds (10 minutes); the installed unit is still named `continue` | long-lived |
| Job | process liveness: prune worker registry entries whose pid is gone | run `patrol → workflow → poll` under one single-flight lock | hold each card's worker or reviewer session and each project's director lane; route queued rows to them |
| Reads | `supervisor.state.json` only | the board, through the passes | the queues, the ledger, `sessions.state.json` |
| On a hit | — | the supervisor claims and enqueues; the pool opens or resumes the matching session | drains the queue; a worker/reviewer/director session runs the handed-off work |
| Cost | one small file read | no model turn | one agent conversation per active lane |
| Why it exists | a dead worker must not pin a concurrency slot | claim and dispatch are deterministic state work, not a judgment | a session is bound to its launch cwd, so a card needs a session opened in its worktree |

The split is deliberate: a 60-second clock that read the board would be a poll again; a
10-minute tick that runs the passes is bounded and needs no model.

The **subscriber** (`taskctl subscribe`) follows the local event hub through
`taskctl events follow` and asks for an **early tick** when a dispatch-relevant event
arrives, so a new card or a completed dependency is seen within seconds. It is a **latency
path only**: the tick clock remains the fallback and the only path for time-based work
(stale claims, review aging, SLA tiers). An event wakes a tick only while a resident pool is
live. On cron, which cannot host a long-lived process, discovery stays at most one tick
cadence.

The deterministic passes are **not scheduled individually**:

| Entry | Job | Writes |
|---|---|---|
| `taskctl poll` | scan → atomic claim → **enqueue the handoff**; also enqueues open agent questions and the 30-minute routing fallback (the director's queue) | claims, card queue |
| `taskctl patrol` | heartbeat alerts + SLA rows | card queue only with `--patrol-llm=yes` |
| `taskctl workflow` | apply the board's workflow plan (`issue reconcile --workflow`) | review actions, as `Board` (kind `system`) |

The tick runs them in the order **patrol → workflow → poll**: the workflow pass dispatches a
review card, and the poll that follows in the same tick can enqueue its reviewer immediately.
Polling first would delay that review by a whole cadence.

`taskctl doctor` is **not** one of these passes. It is the read-only inspection a human runs:
the supervisor verdict, the resolved scan set, the patrol's last-successful-run marker, the
log tail, the queue and ledger, worker sessions and resume state, and the judgement rows
(stuck, undispatched, looping, unlanded, landing-blocked, waiting). It claims, dispatches,
starts and writes nothing.

## The time contract

The clocks are not independent knobs: each one is a bound on another, and the inequalities
are asserted in `test/orchestrator/time-contract.test.mjs`. There is deliberately no default
wall-clock turn bound: a productive long turn is never cut for running long (ADR 0039).
Instead, the semantic turn watchdog (`turn-watchdog.mjs`, BM-10 / TP-0583) bounds *awake*
semantic silence with two configurable budgets — idle (`MEERKAT_TASKPANEL_TURN_IDLE_MS`)
and tool-in-flight (`MEERKAT_TASKPANEL_TURN_TOOL_MS`) — excludes host suspend gaps via an
awake-clock, and exempts any turn once `TerminalObserved` is latched. Every clock below is a
process-level or semantic-liveness fact.

| Clock | Default | Home |
|---|---:|---|
| skill opener timeout | 10 min (`OPENER_TIMEOUT_MS`) | `loop-state.mjs`, `session.mjs` |
| semantic watchdog idle budget | 2 h (`DEFAULT_TURN_IDLE_MS`, `MEERKAT_TASKPANEL_TURN_IDLE_MS`; `0` = off) | `loop-state.mjs`, `turn-watchdog.mjs` |
| semantic watchdog tool-in-flight budget | 4 h (`DEFAULT_TURN_TOOL_MS`, `MEERKAT_TASKPANEL_TURN_TOOL_MS`; `0` = off) | `loop-state.mjs`, `turn-watchdog.mjs` |
| semantic watchdog tick / host-suspend threshold | 5 s (`WATCHDOG_TICK_MS`) / 30 s (`WATCHDOG_SUSPEND_THRESHOLD_MS`) | `loop-state.mjs`, `turn-watchdog.mjs` |
| worker heartbeat | ≤ 10 min | worker handoff |
| loop card heartbeat during a turn | 5 min (`CARD_HEARTBEAT_MS`) | `session.mjs` |
| `HEARTBEAT_FRESH_MS` / `CLAIM_STALE_SAME_MS` / `CLAIM_STALE_ANY_MS` | 10 min / 30 min / 6 h | `foundation/constants.mjs` |
| continue (tick) cadence | 10 min | `options.mjs` |
| queue `recoverStaleCards` fallback | 2 h (`STALE_CLAIM_FALLBACK_MS`) | `loop-state.mjs`, `queue.mjs` |
| orphan-session idle reap threshold | 30 min (`DEFAULT_ORPHAN_IDLE_REAP_MS`, `MEERKAT_TASKPANEL_ORPHAN_IDLE_REAP_MS`; `0` = off) | `loop-state.mjs`, `orphan-recovery.mjs`, `session.mjs` |
| dead-row scan (`DEAD_ROW_SCAN_MS`) | 1 s | `loop-state.mjs`, `session.mjs` |
| pool `wedged` verdict (starting phase) | 5 min (`POOL_START_BUDGET_MS`) | `loop-state.mjs` |
| pool stale heartbeat → `unresponsive` | 90 s (`POOL_STALE_MS`) | `loop-state.mjs` |
| ping kill deadline (a wedged start only) | 5 min + 60 s (`POOL_KILL_GRACE_MS`) | `loop-state.mjs`, `supervisor.mjs` |
| pool start budget / reattach bound | 5 min / 120 s (`POOL_REATTACH_MAX_MS`) | `loop-state.mjs`, `session.mjs` |
| pool heartbeat / stale | 15 s / 90 s | `loop-state.mjs` |
| project idle / session max age | 30 min / 24 h | `options.mjs` |
| pool stop drain (planner + settlement chain) | 10 s (`STOP_DRAIN_MS`) | `loop-state.mjs`, `session.mjs` |
| host CPU sample window | 5 s (`CPU_SAMPLE_WINDOW_MS`) | `loop-state.mjs`, `foundation/host-cpu.mjs` |
| long-turn visibility (display only) | 60 min (`LONG_TURN_VISIBLE_MS`) | `loop-state.mjs`, `doctor.mjs` |
| ledger live-row reap | 2 h (`LEDGER_STALE_MS`) | `foundation/scheduling.mjs` |

The contract in words: a claim stays fresh longer than a worker is told to pulse; the loop's
own pulse keeps a long turn inside the fresh window, whatever its length; the continue cadence
fits inside a heartbeat window; the ping acts only one minute after a stuck start's budget; the CLI
child bound (60 s) is longer than the CLI's own HTTP bound, so a slow board is not a hung one.

`awaiting` is exempt from three scans by design: patrol scans `in_progress` only, the
stale-candidate read offers `in_progress` recoveries only, and the ledger's live-row reap is
age-based. The `question_stale` SLA row deliberately looks at an awaiting card to age the
human wait; it never moves the card.

## Liveness bounds: every cycle has a stop

Every cycle is bounded, and every bound has one exported constant. The recovery inventory
(`test/contract/recovery-inventory.test.mjs`) fails when a bound changes without its table
changing with it; it does not parse prose.

- A card turn has no default wall-clock bound (ADR 0039): continuous semantic progress runs
  without an upper wall-clock cap. A genuinely hung turn converges under the semantic watchdog
  (`src/orchestrator/turn-watchdog.mjs`, BM-10): awake silence past `DEFAULT_TURN_IDLE_MS`
  (2 h, `MEERKAT_TASKPANEL_TURN_IDLE_MS`) interrupts the turn and classifies as retryable
  `turn_timeout`; while any tool call is in flight, the idle budget does not apply and the
  independent `DEFAULT_TURN_TOOL_MS` (4 h, `MEERKAT_TASKPANEL_TURN_TOOL_MS`) governs instead;
  host sleep/suspend gaps above `WATCHDOG_SUSPEND_THRESHOLD_MS` (30 s) are excluded from awake
  silence; and once `TerminalObserved` is latched, the turn is exempt from hang
  reclassification. A clean exit after an interrupt is transient and spends the crash-recovery
  counter (`recoveries`), not an attempt; three in a row park the card. The skill opener keeps
  its own 10-minute wall-clock bound (`OPENER_TIMEOUT_MS`).
- A failed turn classifies into one stable `failure_reason` on the queue row
  (`src/orchestrator/turn-errors.mjs`). Only infrastructure reasons — a timeout, a broken
  stream, a dead session, a send refused while a turn is in flight — ride the attempt bound;
  an agent-class failure (the turn ran and produced a bad outcome), a spawn failure, or
  anything unclassifiable parks the card on the first failure with a hold that names the
  reason. A retry is a paid turn, so the whitelist is deny-by-default
  (ADR [0050](adr/0050-failure-reasons-drive-the-retry-whitelist.md)).
- A `processing` row whose process is gone is recovered by the resident pool's **dead-row
  scan** (`DEAD_ROW_SCAN_MS`, 1 s), armed after the startup reattach and its post-drain pass.
  It skips in-flight rows and busy session keys, never preempts a live pool's claim, and never
  consults dispatch gating: it only returns rows to `pending` (a resume spends `recoveries`,
  a requeue spends `attempts`; a counter at its cap parks the card). It is the fast path beside
  `recoverStaleCards`'s two-hour fallback, not a replacement for it
  (ADR [0030](adr/0030-dead-rows-recover-immediately.md)).
- A pool is `wedged` when its start phase outlives its budget, or `unresponsive` when its
  heartbeat stalls past 90 s. The ping acts on **one** of them: a wedged start, one grace
  minute after the budget. An `unresponsive` pool is shown, never killed — the ping's kill
  authority is the start phase alone. A long turn is never a kill: the heartbeat keeps beating
  through it.
- A pool's start phase has its own budget (5 min) and its own kill deadline; it is the only
  kill deadline.
- A turn past `LONG_TURN_VISIBLE_MS` (60 min) is listed by `taskctl doctor` — shown, never
  stopped. This is the one surface for "alive but not working" now that no timer ends a turn.
- A **person** ends a stuck turn: `taskctl issue move <ref> todo` or `backlog` (also `canceled`
  or `done`) leaves the claim cycle, so the subscriber writes an interrupt request and the pool
  stops the live turn and deletes its session (ADR
  [0017](adr/0017-a-claim-cycle-exit-interrupts-the-turn.md)). `blocked` is a claim-holding
  status, so moving a card to `blocked` keeps its claim and does **not** interrupt the turn —
  move it to a queue state to release it, or let the turn finish first.
- A one-shot pass is bounded by its CLI child bound; an unreadable board fails the pass, not
  the process.

### Guard counts: where each lives, and what the guard reads

Every bounded cycle's counter and its bound are pinned by the recovery inventory
(`test/contract/recovery-inventory.test.mjs`). This is where each count **lives** and what
its guard **reads** — the audit-as-state-machine rule (TP-0597) is: when record rows already
carry the count, the guard reads the rows, and a separate counter is at most a migration
mirror.

**Loop side** (JSON files under the loop state dir; a failed dispatch never reaches the
board, so there is no record surface to derive from — building one is a recorded decision,
not a drift):

| Count | Lives in | Guard |
|---|---|---|
| delivery attempts | queue row `attempts` (`cards.queue.json`) | cap 3 → row `failed` + hold; `rowDispatches` bounds the director lane (2) |
| crash recoveries | queue row `recoveries`, the session rows' own counters | cap 3 → park |
| admission-deferral streak | `deferrals.json` `count` (plus `claim_refusals`) | alert 3, hold 5, dispatch 3 (`shouldHoldDeferral`) |
| boot-failure streak | the boot ledger | `BOOT_FAILURE_THRESHOLD` 3 |

**Board side** (SQLite; every write leaves a `task_activities` row and `comments` refuses
UPDATE/DELETE, so the comment trail is an append-only record):

| Count | Lives in | Guard reads |
|---|---|---|
| applied rework rejections | the `VERDICT: REJECT (review …, round …).` record comments (`foundation/reject-record.mjs` owns the shape) | **the record rows**, through `comments.countAppliedRejections` → `reviewRejectEpoch`; `meta.review_rejects` stays written as the mirror and retires after the dual-source period |
| review re-dispatches | `meta.review_retry` on the review card | the mirror (the reopen note's body embeds prose, and the reopen moves are shared with human moves — a weaker record signature; the next candidate) |
| landing-resolution rejections | `meta.landing_resolution_rejects` on the resolution card | the mirror (the `escalate` tier reset writes `0`, so the epoch needs a decision first) |
| delivery/rework rounds | `delivery_round`, `meta.rework_round` | markers, not counters — already record-carried |
| handoff round settlement | `meta.handoff_consumed_round` / `handoff_declined_round` | markers through the one reader (`foundation/handoff-round.mjs`) |

The record read has one named failure mode: a crash between the rejection's `setMeta` and
its comment leaves the mirror one ahead of the record, and the record wins — costing at most
one extra rework round before the human hold, never a premature park (at-most-once is the
deliberate bias). An evolution's rejection posts the same record line but is a **replan**
(ADR [0027](adr/0027-evolution-is-a-card-kind.md)); the rework breaker never reads an
evolution card, so the line's meaning is partitioned by the card's own kind.

### Settled levels

`taskctl loop` (and `doctor`) report the pool's state from one shared verdict:
`running`, `starting`, `unresponsive`, `wedged`, `gone` — plus `busy` (a live one-shot
continue lock), `configured-idle`, `partial` and `absent` for the supervisor as a whole. A
live pid is never reported `absent` because its heartbeat is stale; a stale heartbeat only
distinguishes kinds of live. The verdict is process level: pid and start token, the starting
phase, the heartbeat. A turn in flight is not a liveness fact (ADR 0039), so there is no
`tickStartedAt` marker; planning is still decoupled from turns
(ADR [0029](adr/0029-planning-is-decoupled-from-turns.md)) through the in-process registry,
which decides card-in-flight and is never persisted.

## Breakers are constitution: the limits inventory

Every loop limit is one of two kinds, decided once and recorded here (TP-0595, from the
benchmark lesson: "Fixed on purpose: they are backstops against members passing work around
forever, **not tuning knobs**" — a breaker that can be loosened from configuration *is*
loosened at the incident):

- **Constitution** — a hard-coded constant. The workflow breaker bounds accept a stored
  value that *tightens* them and clamp anything above the constant, at both readers: the
  loop's resolver (`foundation/scheduling.mjs`) and the domain planners every transport
  flows through (`core/domain/workflow.mjs`'s `breakerBound` — loop argv, a hand-run
  `issue reconcile --workflow`, HTTP alike). Old deployments keep the keys; a value past
  the constant is absorbed, never applied. The schema bands stay: a malformed evolution
  value still refuses.
- **Knob** — a deployment fact: host capacity, a clock cadence, an alerting threshold.
  It stays configurable because loosening it thrashes the operator's own machine or delays
  an alert — it never lets work loop forever.

The values themselves are pinned by `test/contract/recovery-inventory.test.mjs` and the
workflow suites; this table records the classification and its reason.

| Limit | Value | Kind | Why |
|---|---|---|---|
| review-rejection breaker | `DEFAULT_REWORK_MAX_ROUNDS` = 4 | constitution (tighten-only) | the park decision; a human release starts a fresh epoch of the same size (`loop_hold_retry_base`), so configuration must not widen it |
| one pass's write cap | `DEFAULT_WORKFLOW_MAX_ACTIONS` = 20 | constitution (tighten-only) | the blast radius of one workflow pass on the shared board; a large board digests by iterating passes, not by raising the gate |
| evolution default cap | `EVOLUTION_MAX_ROUNDS_DEFAULT` = 12 (hard cap 64 needs an ADR) | constitution (tighten-only default fill) | the environment must not mint what only a person may freeze: 13..64 stays reachable only through a card's own `max_rounds`, which always wins |
| verdict re-dispatch retries | `DEFAULT_REVIEW_REOPEN_MAX` = 2 | constitution | no transport plumbs an override; the planner-internal `config.reviewReopenMax` clamps the same way |
| queue dispatch attempts / crash recoveries | `DEFAULT_CARD_MAX_ATTEMPTS` / `DEFAULT_RECOVERY_MAX` = 3 / 3 | constitution | `orchestrator/queue.mjs` constants; never configurable |
| orphan-session auto-recoveries per card | `DEFAULT_MAX_ORPHAN_RECOVERIES` = 2 (`MAX_ORPHAN_RECOVERIES_CAP` = 10, `MEERKAT_TASKPANEL_MAX_ORPHAN_RECOVERIES`) | bounded knob (0..10) | `foundation/loop-state.mjs`, `orchestrator/orphan-recovery.mjs`; exceeding the cap escalates to `blocked(decision)` (`ORPHAN_RECOVERY_EXHAUSTED`) |
| `agent_no_delivery` cross-session auto-recoveries per card/round | `DEFAULT_MAX_NO_DELIVERY_RECOVERIES` = 2, backoff `NO_DELIVERY_RECOVERY_BACKOFF_MS` = `[60s, 180s]` | constitution | `foundation/loop-state.mjs`, `orchestrator/no-delivery-recovery.mjs` (TP-0862); ADR 0050 whitelist stays narrow; only clean, exited cards auto-release to `todo`, then stay `blocked/worker_no_delivery` |
| director-lane attempts | `DIRECTOR_MAX_ATTEMPTS` = 2 | constitution | `orchestrator/session.mjs` |
| deferral ladder | alert 3 / hold 5 / dispatch-hold 3 | constitution | `orchestrator/deferrals.mjs` |
| boot failures + backoff ladder | 3 then 5s/15s/60s/300s | constitution | `orchestrator/boot-health.mjs` |
| `taskctl` child bound | `CLI_TIMEOUT_MS` 60 s, `CLI_MAX_OUTPUT_BYTES` 32 MiB | constitution | "no configuration key" is the recorded decision on each constant |
| CLI model probe / semantic router / route cache | `MODEL_PROBE_TIMEOUT_MS` 5 s (`ANTIGRAVITY_MODEL_PROBE_TIMEOUT_MS` 20 s via `modelProbeTimeoutMs`), `SEMANTIC_ROUTER_TIMEOUT_MS` 20 s, `ROUTE_CACHE_MAX_ENTRIES` 512 | constitution | `foundation/llm-routing.mjs`, `orchestrator/model-catalog.mjs`, `orchestrator/semantic-router.mjs` (ADR 0055) |
| transcript prompt bounds | 12 turns / 8 000 chars | constitution | `orchestrator/worker-session.mjs` |
| pool budgets (start, kill grace, stale, reattach, drain) | 5 min / 60 s / 90 s / 120 s / 10 s | constitution | `foundation/loop-state.mjs`; the time contract above owns the clock table |
| claim windows | fresh 10 min / same-holder 30 min / takeover 6 h | constitution | `foundation/constants.mjs` |
| fleet / project / pool session caps | `maxConcurrency` 8, `projectConcurrency`, `sessionPoolMax` 8 | knob | host capacity facts; loosening them thrashes the operator's own machine |
| clocks | ping 60 s, continue 600 s, patrol 300 s, poll 1 s, idle 30 min, session age 24 h, event cadence | knob | cadence, not safety; each is a bound on another (§ The time contract) |
| silent-review aging | `reviewAgingMinutes` 60 | knob | alerts only, never holds |
| evolution checkpoint cadence | `evolutionSliceRounds` 1..12 | knob | a cadence, not a budget (ADR 0027) |
| lane read caps | `--board-limit` 500, `--trail-limit` | knob | pagination; the workflow and SLA snapshots stay complete by design |
| host CPU brake | `cpuPausePct` | knob | hardware-dependent; it pauses dispatch, never loops it |
| host disk low-watermark alert | `diskWarnFreeGb` (default 5 GiB, `0` = off) | knob | alerts only, strictly read-only; never cleans host files or pauses dispatch (TP-0826) |
| policy switches | `claimUnassigned`, `recoverStale`, `recoverWedged`, `continue`, `eventContinue`, `workflow`, `patrolLlm`, `workspace`, `landing`, … | knob | on/off behaviour, not numeric limits; switching recovery off stalls visibly, never loops |

## The board's own health

The ping probes the board with a read-only `GET /health` (the runtime pointer is the
fallback URL), through the shared foundation transport. It is **observability only**: a
failing or slow probe is logged and counted, and it never stops the board. This is the one
HTTP call in `src/orchestrator/**`; every other board access goes through `taskctl`.

## Atomic claim = the single dispatch source

Poll scans the board's candidates, **claims one card atomically**, and writes the handoff to
the card queue. The claim is the only dispatch source: two agents racing for the same card
produce one claim and one refusal, so no path can double-start work. The candidate read is a
plain CLI process (`taskctl issue candidates`) with no model attached.

Guards:

- **De-dup by card.** The queue coalesces a `(card, role)` pair that is still pending or
  processing; a card offered twice in one tick is claimed once. The legacy one-shot path
  keeps the process registry (`supervisor.state.json`) for operators who still use it.
- **Cap by count.** Poll's claim budget is `max-concurrency − queued cards` (default 8;
  `install.sh` seeds one session per vCPU, clamped 2..16, into the per-kind config) —
  a pending or processing handoff row is the whole load, because a card session holds its
  slot through its own row; no live-ledger count is subtracted. Each project directory has
  its own cap (`--project-concurrency`). Workers and reviewers draw from the same budget —
  there is no per-role reservation; whichever cards are offered first take the slots. The
  candidate read is **weight-ordered**, so "first" means the highest-weight card (tier, then
  priority, time in status, age, SLA pressure and downstream fan-out), not the oldest one.
- **This host's projects only.** The scan drops a candidate whose `project` has no entry in the
  machine-local `projects.json` before admission is even attempted, so a shared board's other
  machines' cards are never claimed, never enter the deferral ledger, never get a `Board`
  comment and are never moved to `blocked` by this host. The event subscriber applies the same
  test to `task_created` (`events.md` §5.4). A missing candidate `project` or an unreadable map
  fails open: the card is processed exactly as before.
- **Admission before the claim.** A card whose project is mapped but whose target directory is
  missing or unusable, is deferred **before** the claim, so the board never shows a claim that
  has nowhere to run. Being registered is what makes a project local; a broken directory is a
  deferral and a doctor row, never a silent skip. Three consecutive admission failures back off
  (30 s → 1 h).
- **A full fleet defers**, rather than piling up handoffs.

### Idempotent wake + a concurrency cap

Poll is idempotent: the claim is a CAS, and the queue row carries the card's identity and
round, so a repeated tick (or an early tick from the subscriber) cannot start the same card
twice. The cap is fixed **before the first send** of a tick, and the pool's planner enforces
the project cap across a project's worktrees. A slow card does not serialize the others:
planning and claiming are sequential, the worker turns fan out, and (ADR 0029) the planner
returns at the point of dispatch — the 1 s pool poll starts the sends and settles each job on
a single chain as it finishes. A card whose turn is in flight is not planned again: its next
round's row stays `pending` until the turn settles.

## The cost gate: a worker turn starts only on fire

A worker turn is the only expensive thing the loop buys, so it starts only when the
deterministic scan produced work **and** the claim succeeded:

```text
poll entry
 ├─ resident?  sessions.state.json: pool pid + fresh heartbeat → no? claim nothing, alert once
 ├─ scan       taskctl issue candidates …        → no candidates? stop. 0 handoffs
 ├─ budget     max-concurrency − queued          → 0? defer, claim nothing
 ├─ admit      project → target_dir + per-project cap → no directory? defer before the claim
 ├─ brief      register the watch → .meerkat/<id>/card.md → failed? defer unclaimed
 ├─ claim      taskctl issue claim …             → refused? stop. no handoff
 └─ enqueue    cards.queue.json (handoff, worker_key, round, target_dir, role)
                     ↓
```

Everything above the enqueue is plain CLI and file work. The first model turn is the lane
that receives the row.

## The resident session pool

A session is bound to the **cwd it was launched with**, so the pool keeps **one top-level
worker session per card**, opened in the card's own worktree, and resumes that same session
when the card comes back **inside its claim**.

```text
session pool (`taskctl pool`, one process, sessions keyed by actor kind)
├── worker session         cwd = the card's workspace       (one per card, per kind)
│     (kind, worker:<card>:r<round>) — resumed by session id
├── reviewer session       cwd = the same target_dir         (one per review card, per kind)
│     (kind, worker:<card>:r<round>) — no Write
└── director session       cwd = the project directory       (one lane per project)
      (primary, director:<dir>) — meerkat-director, every decision row
```

- **No control session.** The supervisor process runs the passes itself; nothing in the pool
  executes `patrol|workflow|poll` and nothing wakes an LLM just to tick.
- **Residency is the pool's own timers** (tick, question, heartbeat). Agent children are
  created lazily, so a fully idle board has none; the manager stays resident and keeps its
  heartbeat fresh.
- **Worker sessions** — keyed `worker:<card>:r<round>` and opened from the machine-local
  `projects.json`. The card context (agent, project, card ref, absolute `card.md` and
  `plan.md` paths, process directory, `--agent … --actor-kind=…` flags) is a **system prompt
  injected when the native session opens**, so a timed-out opener or a lost handoff cannot
  leave the agent without it. The role skill loads once at open by the kind's mechanism.
- **Reviewer sessions** — keyed per review card, exactly like a worker, opened only when a
  review card is queued. The write-tool deny list is real for Claude and Pi; Codex and other
  adapters have no per-role tool surface, and the pool logs a one-time warning.
- **Director session** — keyed `(primary, director:<dir>)`, opened only when a decision row —
  question, intake, triage, route, replan, checkpoint or escalation — is queued. It signs every
  board write as `Director`. An **intake row** is queued only on the host whose `projects.json`
  resolves the request's project (the wake is filtered by `project_id`, like `task_created`); a
  request that no supervisor routes in `INTAKE_ROUTE_TIMEOUT_MS` is settled `failed` with the
  reason, because it has no card to defer.
- **Resume and replay** — a same-round re-dispatch that stays **inside the claim** opens the
  stored session id in the same actor kind and sends a resume prompt. A **claim-cycle exit**
  (release, cancel, answer to `awaiting`, terminal move) is not a resume: it interrupts the
  turn and deletes the record and transcript, so the next claim is fresh (ADR 0017). When
  the native session is gone, the pool replays a bounded, supervisor-owned transcript (the
  last 12 worker turns, ≤ 8 000 characters) and marks the record `resumed_by_replay`; if
  replay fails too, the row fails and the doctor raises it. The supervisor never silently
  starts a second worker for a card whose session it could not restore. Every transcript
  row carries a `seq` allocated under the transcript's own file lock (TP-0580): a retry's
  rows continue the previous attempt's numbering instead of restarting at 1, and the
  replay renders the merged rows in seq order — the ordering key, not the row's timestamp.
- **Rework continuity** — a rejection reuses the rejected round's worktree and branch and
  **rekeys the live worker process in place** (`r<n>` → `r<n+1>`) when `(actor_kind,
  requested_model)` is unchanged: no spawn, no re-brief. When routing resolves a different
  platform or requested model on the new round (ADR [0055](adr/0055-llm-routing-rules.md)),
  `planWorkerCarry` refuses in-place rekey (`ok: false, replayTranscript: true`), closes the old
  process, opens a fresh native session with the new `(actor_kind, requested_model)`, and
  replays the previous round's bounded transcript. Same-round resumes (`awaiting` answer or
  crash recovery) always lock the first resolved `(actor_kind, requested_model)` from
  `sessions.state.json` without re-running semantic routing.
  `meta.session_reset=yes` is the one-shot escape hatch that forces a fresh conversation.
- **Board session rows** — the pool is the writer of the drawer's Sessions trail. Through
  `taskctl session set|close|list` it keeps one stable row per card per segment, mirrored
  turn by turn: `running` while a turn is in flight, `closed` on success, `failed` on every
  failure branch. The row carries the runtime's own conversation id as
  `meta.native_session_id` (and its directory as `meta.cwd`), so the drawer can offer the
  exact `claude --resume` / `codex resume` / `pi --session-id` command; the board's
  `session_id` is a derived key over `(task, owner, seg)` and resumes nothing. A workspace
  row also carries the lane branch it was created on as `meta.branch` (from the loop's
  workspace registry), which the drawer's Sessions tab shows beside the directory — both
  written at registration, so the browser never runs git. A fresh
  Claude conversation only names its id on the first turn's `init`, so that one key is a
  second, one-shot write after the turn; a resumed handle already carries it at
  registration. A crash leaves a `running` row; the next start reconciles it away unless
  its loop id, live key or pid says it belongs to a live conversation. Best-effort by
  construction: a board failure never fails a turn. When the writer is gone entirely,
  **the board reaps the row itself**: `taskd` runs a 15 s reaper that closes a `running`
  row older than 30 s whose pid is dead — or alive but a different process, judged by the
  start token recorded at registration — as `failed` (ADR 0035).
- **Ledger** (`subagents.state.json`) — the application-level audit record; a worker turn's
  live concurrency slot is its processing queue row, so it is never counted twice.
- **Capacity** — `--max-concurrency` bounds worker and reviewer card sessions together;
  poll's claim budget is `max-concurrency − queued cards`. The supervisor reserves no slots
  per role, so a review backlog may take the whole cap. The **director lane does not consume
  a worker slot**; it is bounded by `--project-concurrency`. When open worker sessions reach
  the cap, the pool closes the **least recently used idle** one and keeps its session id.
  `--session-pool-max` (8) bounds the pool's non-card lanes (the director lane; reviewer
  sessions are card sessions keyed `worker:<card>:r<round>` and count against
  `--max-concurrency`). An idle worker closes after `--project-idle-ms` (30 min) and keeps
  its session id; past `--session-max-age` (24 h) it is marked `needsReplay`.
- **One lock** — a second `taskctl pool` on the same state directory is refused
  (`session.lock`). The pool writes a heartbeat every 15 s so a pass in another process can
  tell a live pool from a gone one.

### Host CPU gate

The pool may hold up to `max-concurrency` card sessions (default 8; `install.sh` seeds one per
vCPU, clamped to 2..16), but it starts nothing new while the **whole machine**
is saturated. Every planning pass takes one `os.cpus()` reading and diffs it against the oldest
reading still inside a **5 s window** (`CPU_SAMPLE_WINDOW_MS`); when that average is **at or
above `cpuPausePct`** (default **90**, `MEERKAT_TASKPANEL_CPU_PAUSE_PCT`, legal 1–100) the pass
claims no row and opens no new card or director session. The first pass below the threshold
dispatches again. There is deliberately **no hysteresis band**: the window absorbs a momentary
spike, and a band (pause at 90, resume at 85) would keep the board idle while the machine sits
at 86–89%, which is exactly the "resume below 90" rule inverted (ADR [0034](adr/0034-host-cpu-pause-gate.md)).

- **Where it binds** — after stale-claim recovery/prune and the queue read, before the first
  `ensureSession` or `claimCards` in `planCards`, and at the top of the director lane's
  `routeQuestions`. A paused pass leaves every row `pending` with `attempts`/`recoveries`
  untouched: a pause is not a failed attempt.
- **What it never touches** — turns already in flight, their settlement, the interrupt drain,
  the ledger, heartbeats, stale-claim recovery and the poll pass. The gate only stops *starting*
  a turn; it adds no new bound to any existing one.
- **Unknown opens the gate** — an unreadable reading (`null`: zero increment, malformed data)
  dispatches, because a broken sensor must never stop the board.
- **Whole machine, not this process** — other work (a container build, an editor) is the load
  the gate exists to notice. Inside a container `os.cpus()` reports the host's cores, not a
  cgroup quota; that is the recorded limitation.
- **One-pass burst** — a pass that starts below the threshold may fill the budget before the
  next reading brakes it. That is the rule working as written, not a leak; no rate limit is
  added without a measurement.
- **Visibility** — `taskctl loop --json` carries `host.{cpu_pct,cpu_pause_pct,cpu_paused}`
  (unsampled is `null`) and the human report prints one `host:` line; the transition logs are
  `session: cpu gate paused (usage … >= …%) — no new sessions` and
  `session: cpu gate resumed (usage … < …%) — dispatching again (paused_ms …, N row(s) pending)`.

### Host disk low-watermark monitoring (read-only)

To warn operators before a full volume triggers `ENOSPC`, the loop samples the host data volume
with `fs.statfsSync` (`foundation/host-disk.mjs`, cross-platform on macOS/Linux/Windows) against
`MEERKAT_TASKPANEL_DISK_WARN_FREE_GB` (default **5** GiB; `0` disables). It is **strictly
read-only** — it never deletes caches, temp files, logs, or worktrees, and does not gate
dispatch.

- **Visibility** — `taskctl loop --json`, `taskctl doctor --json` and `taskctl console --json`
  expose `host.{disk_path,disk_free_bytes,disk_free_gb,disk_total_bytes,disk_total_gb,disk_warn_free_gb,disk_low,disk_status}`;
  low disk space raises `attention` in `taskctl doctor`.
- **Patrol alerting** — `runPatrolOnce` runs the check (`orchestrator/host-disk-patrol.mjs`)
  before the board read so an `ENOSPC`-impaired board cannot silence it. Entering low space
  emits one deduplicated alert (`host_disk_low` + optional `--notify`) with read-only inspection
  directions (temp dirs, system caches, logs, worktrees), suppresses repeats while low via
  `disk-alert.json`, and logs `host_disk_recovered` and clears the state once space recovers.

### Per-card workspace isolation

Each card in a git project runs in its own worktree, created from the project's base ref;
`--workspace=shared` is the explicit opt-out and logs one warning per directory. The
workspace registry (`workspaces.json`) is the durable record; a rework reuses the same
worktree and branch so uncommitted work, the plan and the evidence survive.

The patrol is the close-out. Once acceptance has landed the lane, a clean, merged lane is
removed within a tick — directory, `.git/worktrees/<slug>` entry and branch together — and
its registry record goes with it. A dirty or unmerged lane is kept and reported with its card
and owner. A lane whose card is gone from the board is an orphan: it is removed only after a
one-hour grace, and only while clean and merged. The same pass reconciles the half-cleaned
states git still carries — a `prunable` registration, a directory whose `.git` link is
dangling, a lane branch without its worktree — and drops a record that no longer names
anything. Reconciling one is not licence to delete it: the directory and its branch go only
for a terminal card whose branch is proven merged, or for a card confirmed gone past the
grace; a live card's or an unknown card's broken lane is kept and reported, exactly like a
usable one. `taskctl worktree sweep --dry-run` gives a session the lane report
(`would_remove` / `kept` with a reason); a session's own sweep never removes a lane.

### The runtime directories' GC (TP-0585)

The same patrol pass gives the runtime directories their lifecycle. The judgment order is
fixed — **lock → board → TTL** — and is the point: liveness is an OS advisory lock the
kernel releases when its holder dies ([ADR 0045](adr/0045-runtime-dir-liveness-is-an-os-advisory-lock.md)),
never an age guess about a directory something may be using. The loop holds the card dir's
lock (`<project>/.meerkat/<id>/.gc_lock`) from dispatch until settle; a held dir is kept
whatever else is true, a board-known in-flight card's dir is kept whatever its age, and
only a terminal or absent card's dir — or a metadata-less orphan past the 7-day TTL — is
reclaimed. Regeneratable artifacts go strictly by the writers' own temp basename patterns;
`.git` and user files are never candidates, and a directory whose lock cannot be judged is
never touched. The `loop/` half reclaims only what no owner cleans: unreferenced worker
transcripts and crashed atomic-write temps. Every round logs one count line
(`runtime_gc: dirs=… kept_locked=… kept_active=… reclaimed=… orphaned=… artifacts=…
unreadable=…`); `MEERKAT_TASKPANEL_RUNTIME_GC=off` stops the sweeper entirely.

### Session worktrees: the human half

A human working in a session worktree is not a card session. The supervisor never opens,
resumes or closes it, and its board writes carry the human's identity. The two only meet on
the board and in git.

### No resident pool: what still runs

Without a pool the continue clock still runs patrol and workflow, but poll claims nothing,
so no row ever reaches a lane. This is the one-shot (cron) shape: discovery and SLA still
work; card dispatch is paused.

### Pending delivery: the witness precedes the walk

A card turn's terminal state — `completed` or `failed`, with its delivery report — is
persisted to `loop/deliveries/<row id>.json` **inside the queue lock, before the queue row
walks terminal** (TP-0576; ADR [0045](adr/0045-pending-delivery-store-is-files-not-sqlite.md),
why files and not SQLite). The invariant: *a terminal row implies its record exists*. An
`interrupted` turn needs no record here — its durable pre-walk witness is the interrupt
request itself.

The redelivery drain (补交付) consumes the records: once on the startup path, between the
first interrupt drain and the reattach pass (so a finished handoff is never resumed as a new
turn), then on the poll cadence for a record whose application failed transiently. Applying a
record never advances a state twice: the queue walk skips terminal rows, the ledger upsert
runs only when no terminal row exists for the session, a hold applies only while the card is
still `in_progress`, and a record older than its row's round is dropped. Unlinking the record
is the commit. Three walks carry a record — the completed settlement (with the report), the
attempt-cap `failed` hold, and the unrestorable-session park; the directory is otherwise
empty and self-cleaning.

### Failure modes

| Symptom | Meaning | What the loop does |
|---|---|---|
| a `processing` row's worker process is gone | the turn died without settling | the 1 s dead-row scan returns it to `pending` within a scan (resume spends `recoveries`, requeue spends `attempts`; a cap parks the card); a live pid is never touched |
| a `processing` row outlives two hours | the worker vanished without settling | requeue or resume it, bounded by the attempt and recovery counters (`STALE_CLAIM_FALLBACK_MS`) |
| a `running` board session row with a dead pid | the turn died | the loop reconciles it at the next start, and the board's reaper closes it by 30 s + 15 s (ADR 0035); the live badge's client is a read-time derivation |
| a pool stuck starting past its budget | `wedged` | the ping kills it after the grace; the next start reattaches |
| a pool whose heartbeat stalled | `unresponsive` | shown only — the ping never stops a running pool; the next start reattaches, and a human decides if it does not come back. A long turn is not this: it keeps beating |
| a card turn past an hour | possibly productive, possibly stuck | `taskctl doctor` lists it under `long_turns` (display only); a human moves the card to `todo`/`backlog` if it is stuck, which interrupts the turn (ADR 0017) |
| a row is enqueued during a long turn | the planner is not blocked by the turn | the next 1 s pass dispatches it when a slot and the project cap allow, and a finished turn frees its slot as soon as it settles (ADR [0029](adr/0029-planning-is-decoupled-from-turns.md)) |
| the board is down | writes fail | the queue row keeps the work; the next pass retries; the card is never moved to hide it |
| whole-host CPU ≥ the pause threshold (default 90%) | the machine is saturated | no claim and no new turn; rows stay `pending` with their counters unchanged, in-flight turns finish, and the first pass below the threshold resumes (ADR [0034](adr/0034-host-cpu-pause-gate.md)) |
| the CPU reading is unreadable | measurement failed | the gate opens; a failed sample never stops the board |

## Module boundaries

| Responsibility | Module(s) |
|---|---|
| options, CLI flags, config precedence | `orchestrator/options.mjs`, `foundation/scheduling.mjs` |
| deterministic passes (patrol, workflow, poll) | `orchestrator/passes.mjs`, `orchestrator/supervisor.mjs` |
| queue + ledger + recovery | `orchestrator/queue.mjs`, `orchestrator/ledger.mjs`, `orchestrator/worker-session.mjs` |
| resident pool, planner, turns, settlement | `orchestrator/session.mjs`, `orchestrator/worker-session.mjs` |
| board I/O through the CLI | `orchestrator/runtime.mjs`, `orchestrator/board.mjs`, `orchestrator/board-session.mjs` |
| event subscriber | `orchestrator/subscribe.mjs` |
| director/question/intake lanes | `orchestrator/questions.mjs`, `orchestrator/deferrals.mjs` |
| state, locks, time bounds | `foundation/loop-state.mjs`, `foundation/daemon-state.mjs`, `foundation/scheduling.mjs` |
| runtime directories' GC (`MEERKAT_TASKPANEL_RUNTIME_GC=off` stops it) | `orchestrator/runtime-gc.mjs`, `foundation/dir-lock.mjs`, `foundation/card-write.mjs` |
| read-only reports | `orchestrator/status.mjs`, `orchestrator/doctor.mjs`, `orchestrator/console.mjs` |

Dependencies point one way: `orchestrator → foundation`; the orchestrator never imports the
board server, and it mutates the board only through `taskctl`. The decision/execute/observe
seams are tabulated in [`maintenance/seams.md`](maintenance/seams.md).

## The loop's state directory

Everything the supervisor knows durably lives beside its `--state` directory. The board
remains the authority for cards; these files are the loop's working record, and their exact
names are one frozen list in `foundation/loop-state.mjs#STATE_FILES`.

| File / directory | Owner | Meaning |
|---|---|---|
| `cards.queue.json` | pool passes | the dispatch work list: `pending`, `processing`, terminal rows |
| `sessions.state.json` | pool | per-card session records, the pool heartbeat and phase |
| `subagents.state.json` | pool | the audit ledger; a terminal row per worker turn |
| `workspaces.json` | pool | per-card worktree/branch registry |
| `deferrals.json` | poll | admission holds and the backoff streak |
| `landing-holds.json` | workflow | acceptance merges held by a dirty checkout |
| `interrupts/` | supervisor | the cross-process turn-interrupt channel |
| `deliveries/` | pool | the 待交付 (pending delivery) records a crash left behind (TP-0576) |
| `worker-transcripts/` | pool | the bounded replay source |
| `supervisor.state.json`, `continue.state.json`, `subscribe.state.json` | clocks | each entry's own cursor/state |
| `supervisor.health.json`, `board-health.json`, `pool-wedge.json` | long-lived entries | boot ledger, `/health` streak, last wedge action |
| `sla-ledger.json`, `workflow-ledger.json`, `loop-patrol-last-ok.json` | passes | de-duplication and last-success markers |
| `session.lock`, `run.lock`, `loop.id` | pool / run | the one-writer locks and the stable loop identity |

A restart resumes from these files; it never re-decides what the board already holds.

## Fresh heartbeat is a no-op; a broken one is never silent

`taskctl issue heartbeat` on a fresh claim rewrites the timestamp and nothing else; that is
by design. What matters is the absence: patrol treats a stale heartbeat on an `in_progress`
card as an alert and re-checks before emitting, and the loop's own pulse (5 min) keeps a
long turn inside the board's 10-minute fresh window even when the agent never pulses. The
full SLA table, tiers and de-duplication are in [`sla.md`](sla.md).

## The rest of the SLA table: the same pass, the other rows

Patrol computes the same 26-field object of the contract (`docs/sla.md` §4) for every row:
`alert_id`, `dedup_key`, `sla_row`, … The rows differ only in their detector. `blocked`,
`awaiting`, `question_stale`, review aging and the peer watchdog are all read from the
snapshot the pass already holds; the pass emits no duplicate and never moves a card unless
`--patrol-llm=yes`. The threshold table, the tier ladder and the working-hours basis live in
[`sla.md`](sla.md); the code is `orchestrator/passes.mjs` and `foundation/scheduling.mjs`.

## The stall watchdog: the symptom layer

A cause-specific fix removes a known cause; it cannot prove absence. The patrol therefore judges
every non-terminal card of work on the board and answers one question: *is this card actually
making progress?* One board state is outside that question: a **container** (`epic` or
`evolution`) aggregates other cards, is never claimed and never pulses, and enters `in_progress`
with no holder on purpose — so the watchdog skips it at the judgement entry
(`foundation/task-kind.mjs#isContainer`), the same reading the rest of the loop uses. The
decision is one pure module, `foundation/stall-watch.mjs`; the patrol pass is the only writer,
and the console, the doctor and the drawer read the same record.

**Reasons.** `landing_hold` (an active landing hold — the dirty checkout above), `review_unapplied`
(a review verdict delivered but not applied after **15 minutes**), `awaiting_question`,
`dependency_stall` (a `todo` card past **60 minutes** with an open `blocks` predecessor — `next_action`
lists each blocker's `ref (status)` and branches by status: remove the `blocks` edge or reopen for
`canceled`, wait/drive for `todo`/`in_progress`/`in_review`, clear the block for `blocked`), one
`blocked_<literal>` for each of the board's nine `blocked_reason` classes (`blocked_decision`,
`blocked_clarify`, `blocked_dependency`, `blocked_external`, …; an unstated or unknown class is
`blocked_unknown`, never "external"), and `unknown_stall` — a card in any judged status (`todo`,
`in_progress`, `in_review`, `blocked`, `awaiting`) with **no progress for 60 minutes** and no live
work. `backlog` is a parking lane and is never judged; a container is never judged either (below).

**What is not a stall.** A `live_session` card, a queue row in `pending` or `processing`, or any
progress event inside the bound (the newest of `status_changed_at`, `heartbeat_at`, `claimed_at`,
`created_at`). `updated_at` is deliberately excluded: the watchdog's own `meta.stall` write bumps
it, and counting it would let a notice reset its own clock. Two legitimate waits are exempt by
construction: a `human` delivery the board has cleared (`acceptance_mode=human` and
`acceptance_ready`) is the person's acceptance — the console already lists it — and an original
whose **review card** has a live session or a queued handoff is being worked on. One more board
state is exempt the same way: a **container** (`epic` or `evolution`) is never claimed and never
pulses, so its status is the board's designed container state, not a worker that stopped, and the
watchdog skips it at the judgement entry (`foundation/task-kind.mjs#isContainer`). A held evolution
does wait on a person, but that wait is not a stall — `taskctl doctor` carries it in its held line
(`looping.held`) and `taskctl console` lists it among the questions waiting on a human, with the
evolution's round, checkpoint and digest. A long-running turn is the normal shape of work here;
the wording is "no progress for X", never "broken". The bounds are conservative on purpose — a
late alarm beats a noisy one.

**A page is not the board.** The patrol reads `--active` up to `--board-limit` (500). When that
read is truncated, an absent record is silence, not recovery: the watchdog still writes notices
for the cards it sees, but it clears no marker and drops no ledger entry until a complete read
confirms the card moved.

**The write.** The first tick that sees a stall writes one `note` on the card (status, age,
evidence, next action) and mirrors the record to `meta.stall`, which the wire projects as
`task.stall`; the drawer renders its reason, paths and next step. A loop-state ledger
(`stall-notified.json`) records the last `(card, round, reason)`, so a retry stays silent and a new
round or a new reason speaks again. A recovered card has its marker cleared and its entry removed;
the clear is retried on the next tick if a board write fails. No notice moves a card — the watchdog
reports, the ordinary paths act.

**Discovery.** The comment is the audit; `task.stall` drives the drawer badge, `taskctl console`
lists the card in the human's queue, and `taskctl doctor` reports it under `attention` (and as a
`stalls` section). An unknown cause needs no named reason to surface: no progress and no live work
is enough.

## The workflow channel: review, acceptance and containers

The **board owns the decisions** (reconcile notices, review outcomes, review dispatch); the
**loop owns their execution**: it creates the review card, moves the original, comments,
writes the markers and closes the review card last. `taskctl workflow` reads the board's
complete decision snapshot and applies the plan; it performs no review writes of its own.

The delivery gate is enforced by the board, not the prompt. The review card is the evidence:
an APPROVE closes an `auto` card, a human closes a `human` card, and `off` is the
deliverer's. Containers (epics, evolutions) reconcile through the same pass. The lifecycle,
the verdict rules and the acceptance authority are in [`lifecycle.md`](lifecycle.md) and
[`acceptance.md`](acceptance.md); the decisions are `core/domain/workflow.mjs` and
`core/commands/workflow.mjs`.

**Evolutions.** A fifth part sits between reconcile and outcomes: a `todo` evolution
with no plan for its round gets a director `replan` row, at a slice boundary a `checkpoint`
row, at the safety cap an `evolution_cap` hold, and an executing round is left alone — one
decision row per round, safety → checkpoint → replan. The two rows have dedicated outcome
probes and the generic question rule must not settle them; a decision outside the four values
fails the row. Each row carries the **decision packet**: a bounded snapshot the loop reads when
it enqueues the row (round/max/slice/checkpoint, the digest, the increment's refs and statuses,
the previous plan's refs, the newest review's verdict and round), which the director's prompt
renders above the decision lines while the card and the row's read commands stay the truth and
the fallback ([evolutions.md](evolutions.md#decision-rows-and-their-probes)). A read that fails
omits the packet, logs once and still enqueues the row. A settled checkpoint is applied by this pass: `continue`/`adjust` renew the
slice (`meta.checkpoint_round = round - 1`, idempotent on replay), `stop` plans nothing and
leaves the card `todo` for a person (console `evolution-stopped`, doctor `STOPPED`), and
`escalate` becomes the one crash-safe `hold_card(escalation)` path. A release or reopen writes
the same slice baseline in the move's own transaction; the safety cap is absolute and never
reset. The loop's `--evolution-slice-rounds` (1..12, default 12) and `--evolution-max-rounds`
(default 12) are the defaults a frozen card value overrides, carried to the planner through
`issue reconcile`; an out-of-range value is a `VALIDATION_FAILED` refusal at loop start.
The max-rounds default is a breaker bound: it may tighten 12, never relax it — 13..64 is
reachable only through a person's freeze on the card (§ Breakers are constitution).
Status, gate and budget are [evolutions.md](evolutions.md)'s subject.

## Role skills and platform routing

Roles are **installed skills**, discovered from the kind's skills tree, never a config value.
The role a card gets is selected from its lane and assignee at session open:

| Kind | Skill load |
|---|---|
| claude | appended system prompt at open (`--append-system-prompt`), no extra turn |
| codex | developer instructions at `thread/start`/`thread/resume` |
| pi | appended system-prompt file |

Every kind loads the skill inside the adapter when the session opens, so no lane spends a
model turn on a `/<role>` opener; the attribution the skill's writes need rides the envelope
(or the card system prompt), and the row's agent is pinned as `TASKCTL_AGENT` on the session
process at spawn — the environment fact a write falls back to when the model omits `--agent`
(TP-0567; codex serves each distinct agent with its own app-server, since `thread/start`
carries no per-thread env). The opener send path stays in the pool for a future kind with no
injection point.

A reviewer never falls back to another role; a worker may fall back to the Worker role. The
role catalog, the install-time kind order and the platform differences are in
[`roles.md`](roles.md).

## The director lane

The director is the **one LLM decision lane**: it assigns unowned cards, answers worker
questions with a `note` + `todo`, or escalates an unsure reserved matter (E1–E5) with `awaiting`. It never claims, never
implements and never moves a card to `done`. At a replan or checkpoint row it may spawn at most
three one-shot lens children — goal coverage, operational failure, falsification — which return
candidates it verifies, dispositions in its decision comment and counts there; a lens makes no
board write, and a kind without subagents runs each lens in-turn (ADR 0036). It runs on the
kind that carries the director skill, keyed per project directory, and signs every write as
`Director`. The ladder and the question/intake protocols are in the `meerkat-director` skill;
the queue rows are `orchestrator/questions.mjs`.

The lane's board surface is an allowlist (TP-0594, ADR 0049): the pool pins `TASKCTL_LANE=director`
on the session environment at spawn — the same environment fact as `TASKCTL_AGENT` (TP-0567) —
and the CLI front door refuses every command outside `LANE_BOARD_VERBS.director`
(`src/foundation/role-tools.mjs`) with `LANE_VERB_FORBIDDEN` before any board contact. The
whitelist is the decisions' reads and writes — issue get/list/create/update/meta/move/assign,
comment add/list, relation add/list, intake get/list/complete/fail, `project dir`,
`role list` — and none of the work verbs; a claim, a delivery or a heartbeat from the
decision lane is a refusal, and the row's settled/unsettled check treats a turn that could
not write as unsettled. A human terminal carries no lane pin and keeps the whole board.

## Continuity: the same worker, resumed by id

A card keeps its worker across rework and crash recovery **inside one claim**; it loses it
on a claim-cycle exit (ADR 0017). The record lives in `sessions.state.json`, the transcript
is bounded, and the replay bound is a supervisor decision, not the native CLI's history. A
changed actor kind or a changed installed skill opens a fresh generation.

## Where a worker runs

A card runs in its own worktree, resolved from the machine-local `projects.json`
(`local_path ?? run_dir`). **A project with no entry is not this host's work**: the poll's
candidate scan drops it first (above), so this host never claims, comments on or holds another
machine's card, and every other wake path that needs that project's directory simply skips. A
project that is registered but names no directory, or whose directory is missing or not a
checkout, is deferred **before** the claim by the paths that do claim, and reported by the
doctor. An unreadable or absent map fails open — the filter is off and the old admission refusal
is what a card meets. `--workspace=shared` is the explicit opt-out.

### Deferred admission

Admission failure is not a claim failure: the card is held unclaimed, recorded in
`deferrals.json`, and retried with a bounded backoff (30 s → 1 h from the third failure).
The doctor reports three consecutive failures even though no queue row exists.

### Dispatch rejection codes

Every refusal between "the scan saw the card" and "the worker is running" names one stable
`DISPATCH_REJECT_REASON` (`src/foundation/loop-state.mjs`), decided **at the branch that
refuses** — nothing downstream reverse-parses the prose to recover a reason (ADR 0046).
The deferral ledger's `code`, the claim-identity plan, the authorize verdict and the dispatch
refusals all carry a member; `ADMISSION_FAILED` is the deny-by-default fallback, and a card the
loop finally parks takes the code onto `meta.loop_hold_code`, which `taskctl doctor`'s
`looping.held` rows and the card wire read.

| Code | The branch that names it |
|---|---|
| `ADMISSION_NO_PROJECT` | the card names no project |
| `ADMISSION_CONCURRENCY_CAP` | the project is at its concurrency cap (backpressure, unaccounted) |
| `ADMISSION_BRIEF_WATCH_FAILED` | the card brief watch could not be registered |
| `ADMISSION_CARD_TERMINAL` | the card was written once and is already terminal |
| `ADMISSION_PROJECT_DIR` | the project map refuses the card's project (the prose keeps which `PROJECT_DIR_*` cause) |
| `ADMISSION_WORKSPACE` | the card's lane workspace is unusable (the prose keeps which `WORKSPACE_*` cause) |
| `ADMISSION_FAILED` | an unmapped admission refusal — deny by default, never a new string |
| `DISPATCH_FAILED` | the dispatch could not start a worker; the claim goes back (parked at the tighter bound, three) |
| `REASSIGN_FAILED` | the audited Worker-fallback reassignment was refused |
| `CLAIM_RELEASE_FAILED` | a claimed card could not be moved back to `todo` after a failed dispatch |
| `WORKER_SESSION_UNRESTORABLE` | the card's worker session could not be restored; the recovery bound parked it |
| `REVIEW_SESSION_UNRESTORABLE` | the card's reviewer session could not be restored |
| `STALE_CLAIM_EXHAUSTED` | a dead row whose attempt bound ran out before a live owner appeared |
| `ORPHAN_RECOVERY_EXHAUSTED` | an orphaned zombie session exceeded its per-card automatic recovery cap and escalated to `blocked` (`decision`) |
| `WORKER_NO_DELIVERY` | a worker/reviewer turn ended with text only (neither delivering nor asking, including after optional contextual resume) and parked as `blocked` (`worker_no_delivery`) |
| `CLAIM_IDENTITY_MISSING` | nobody can claim it: no scan/default identity, or an unreadable patrol age |
| `REVIEW_UNASSIGNED` | an unassigned review card has no reviewer to run it |
| `ASSIGNEE_HUMAN` | a person owns the card; the loop never claims or re-routes it |
| `ASSIGNEE_WRONG_LANE` | the assignee names the other lane's role — a misroute for the director |
| `HOLDER_ONLY_WINDOW` | inside the 10 min–6 h window only the live holder may re-claim (`stale_same`) |
| `REVIEWER_ROLE_MISSING` | the review card's assignee is no installed reviewer-lane role |
| `ROLE_NOT_INSTALLED` | the role that could run the card is not installed |
| `ROLE_NO_PLATFORM` | the role is installed on no available kind (`actorKind === null`) |
| `ASSIGNMENT_MISMATCH` | the dispatch would run as a role the card's assignee does not name (ADR 0015) |

## Where the supervisor runs

One supervisor per machine, on a **primary actor kind**. It holds sessions of several kinds
at once: a card's worker/reviewer runs on the kind that carries its role skill, while the
director and the supervisor's own board writes stay on the primary kind.

The supervisor cannot live inside the agent application (Claude Code and Codex have no
timers), so it runs from the OS units or from `taskctl run`. The units name the **absolute
node** that rendered them and a `PATH` whose head is the agent shim's directory, the agent
CLI's and node's — a scheduler does not start a unit in your login shell. Both are
version-pinned; after an upgrade, re-run `install.sh --force`.

### What the loop's units run with

| Layer | Why the minimal `PATH` breaks it |
|---|---|
| the unit's interpreter | `env node` exits 127 — no tick ever runs |
| the agent process | `claude`/`codex`/`pi` exit 127 on the inherited minimal `PATH` — the tick starts and the session still fails |
| the worker's own tree | `git`, `node`, `taskctl` are equally blind |

The value comes from one recipe (`scripts/install/lib/unit-path.mjs`), read by both the
installer and the JavaScript callers, so the two cannot drift.

## The taskd guard (keepalive)

The guard is a service-manager unit that keeps the **board server** alive. It is not a
scheduled tick: it does not tick the loop, and it owns the data directory's write lock. A
unit's definition is read once, when it is loaded; editing the file afterwards changes
nothing until the job is reloaded. This section owns the unit definitions; the contract they
serve — which faults recover in place, which exit, and the supervisor's real crash-to-ready
window — is [the two-layer crash contract](ops/crash-contract.md).

#### launchd unit (macOS)

`{{SERVER_ENTRY}}` is the **absolute** `<repo>/src/server/main.mjs`; `{{LOG}}` is the
absolute `<dataDir>/logs/taskd.log`; `{{NODE}}` is the **absolute** node that ran
`install.sh`; `{{PATH}}` is `{{NODE}}`'s directory followed by launchd's default
`PATH`; and `{{ENV_PLIST}}` expands to the operator's `TASKD_DATA_DIR` /
`TASKD_RUNTIME_POINTER` pairs, or to nothing.

```xml
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<!-- Meerkat TaskPanel taskd guard — generated by `install.sh`.
     Keeps the board server (`src/server/main.mjs`) alive: launchd restarts it after
     ANY exit — a crash, a SIGKILL, or a clean shutdown. `KeepAlive` is unconditional,
     so `kill` alone cannot stop it; stop it for good with
     `launchctl bootout gui/$UID/com.meerkat-taskpanel.taskd`.

     This is NOT a scheduled tick (no StartInterval): it is the single long-running
     owner of the data directory's write lock (R1). `install.sh` writes this plist and
     loads it immediately. taskd writes and rotates its own log file (`{{LOG}}`).

     ProgramArguments[0] is the ABSOLUTE node that rendered this file — never
     `/usr/bin/env node`. launchd runs a job with PATH=/usr/bin:/bin:/usr/sbin:/sbin,
     which holds no nvm and no Homebrew directory, so an `env node` job on a machine
     whose node lives only there exits 127 and restart-loops forever. PATH below
     prepends node's own directory to that same default, so a child that looks `node`
     up by name finds it too. The path is version-pinned: after a node upgrade, run
     `install.sh --force` to refresh this plist.

     EnvironmentVariables also carries the operator's TASKD_DATA_DIR /
     TASKD_RUNTIME_POINTER when they set either at install time, so the guard and the
     CLI resolve the same board. `install.sh` renders the entries below. -->
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>com.meerkat-taskpanel.taskd</string>
  <key>ProgramArguments</key>
  <array>
    <string>{{NODE}}</string>
    <string>{{SERVER_ENTRY}}</string>
  </array>
  <key>EnvironmentVariables</key>
  <dict>
    <key>PATH</key>
    <string>{{PATH}}</string>
{{ENV_PLIST}}
  </dict>
  <key>RunAtLoad</key>
  <true/>
  <key>KeepAlive</key>
  <true/>
  <key>ThrottleInterval</key>
  <integer>10</integer>
  <!-- No StandardOutPath/StandardErrorPath: taskd writes and rotates {{LOG}}
       itself. A redirect into the same file would duplicate every line;
       anything written before the logger starts goes to the unified log. -->
</dict>
</plist>
```

#### systemd unit (Linux)

`{{NODE}}`, `{{SERVER_ENTRY}}` and `{{LOG}}` are the same absolute paths as on macOS;
`{{ENV_SYSTEMD}}` expands to one `Environment=` line per variable the operator set, or to
nothing.

```ini
# Meerkat TaskPanel taskd guard — generated by `install.sh`.
#
# Keeps the board server (`src/server/main.mjs`) alive: systemd restarts it after
# ANY exit — a crash, a SIGKILL, or a clean shutdown. `Restart=always` is
# unconditional, so `kill` alone cannot stop it; `systemctl --user stop` stops it
# for good.
#
# This is NOT a scheduled tick (no .timer): it is the single long-running owner of
# the data directory's write lock (R1). `install.sh` copies this unit into
# ~/.config/systemd/user/ and enables it immediately.
#
#   mkdir -p ~/.config/systemd/user
#   cp <prefix>/.meerkat-taskpanel/scheduling/systemd/meerkat-taskpanel-taskd.service ~/.config/systemd/user/
#   systemctl --user enable --now meerkat-taskpanel-taskd.service
#
# ExecStart names the ABSOLUTE node that rendered this unit — never
# `/usr/bin/env node`, which systemd would resolve against the *service's* PATH
# and which fails outright on a machine whose node lives only under nvm or
# Homebrew. The path is version-pinned: after a node upgrade, run
# `install.sh --force` to refresh this unit.
#
# The Environment= line(s) at the end of [Service] carry the operator's
# TASKD_DATA_DIR / TASKD_RUNTIME_POINTER when they set either at install time, so
# the guard and the CLI resolve the same board. `install.sh` renders them.
[Unit]
Description=Meerkat TaskPanel taskd (board server) guard
# No start limit: a guard that gives up is a board that stays down. `0` disables
# the rate limit, so even a crash loop keeps being restarted.
StartLimitIntervalSec=0

[Service]
Type=simple
ExecStart={{NODE}} {{SERVER_ENTRY}}
Restart=always
RestartSec=2
# EX_CONFIG (78) is a permanent fault — an unsupported Node, a configuration
# that can never be read. Restarting it would only spin.
RestartPreventExitStatus=78
# No StandardOutput/StandardError redirect: taskd writes and rotates
# {{LOG}} itself. A redirect into the same file would duplicate every line;
# the journal keeps anything written before the logger starts (a config file
# that cannot be read).
{{ENV_SYSTEMD}}
[Install]
WantedBy=default.target
```

#### Coexisting with `taskctl`'s lazy start

`taskctl` can start a board when none is running; the guard is the long-lived owner. The two
coexist by the write lock: a lazily started board is the same process family, and stopping
the guard is a service-manager action, never a `kill`. The keepalive exists so a board crash
is a restart, not an outage the loop must notice.

**The write lock, not the runtime pointer, answers "is a board already there?"** A daemon
takes the lock *before* it opens the database and `listen`s, and writes the runtime pointer
only *after* it is listening — so for the short start window a starting board is visible only
through the lock. Both start sources read it (the guard before loading a unit, `ensureBoard`
before spawning a lazy one) and give the holder a bounded wait to publish an address; a
holder that never answers is reported, never loaded over or spawned beside. In
`install.sh` this is also why a server install runs **server → taskd guard → agent kinds**:
the supervisor units an agent kind enables call `taskctl`, and the guard must own the board
before the first of them can try to start one (TP-0549). A guard that was just loaded into a
board that is already serving is unloaded again (`launchctl bootout` /
`systemctl --user disable --now`), so KeepAlive cannot turn the collision into a restart loop.

### One guard per machine

One guard per machine and one writer per data directory. The guard and the CLI resolve the
same board through the runtime pointer; `TASKD_DATA_DIR` / `TASKD_RUNTIME_POINTER` are the
only knobs that move it.

## Headless permission boundary

A headless worker session gets the tool surface its role allows; the reviewer lane is
read-only where the adapter supports a per-role deny list, and the pool warns once where it
does not. Full tool access is the default for workers (ADR 0020); the request gate and the
token model are in [`access.md`](access.md).

## The three agent kinds: how each one is triggered

| Kind | Trigger / session shape |
|---|---|
| claude | resident session, `--append-system-prompt` for the role skill and the card context |
| codex | resident session, developer instructions on `thread/start`/`thread/resume` |
| pi | resident session, appended system-prompt file |

The per-kind install targets and skill loading are in
[`ops/install.md`](ops/install.md) and [`roles.md`](roles.md).

## The human's console

A live `/meerkat-chat` session is the **human's console**, not a second dispatcher. It asks
about `awaiting` cards one at a time, records the answer as a `--as-human` comment after
showing the exact body, and releases `backlog → todo` on request. The supervisor keeps its
clocks; the console writes only what the human said.

## The supervisor: enabled by default

`install.sh` writes the per-kind units and **loads them** — the default. The switch is
`--supervisor=enable|disable|status|none`, with `--supervisor-actor-kinds` and
`--scheduler auto|launchd|systemd|cron`. The install flag surface, the TTY question and the
env var are documented once in
[`ops/install.md §The supervisor: enabled by default`](ops/install.md#the-supervisor-enabled-by-default).

**`enable` acts on the first loop kind in normalized `--target` order** (`--target all` →
`claude`), while **`disable` and `status` act on every loop kind in `--target`**. On
**systemd** the unit names are machine-wide — the installer copies the same files under
`~/.config/systemd/user/`.

**A non-login install root never acts on this domain.** The labels, units and crontab above
belong to the login user, so `enable`, `disable` and the post-install restart are refused
when the install root is not that user's home as the account database records it for the
uid — never as `$HOME` says. The units are still written and the rest of the install
completes. `--supervisor-allow-non-login-home` is the explicit override; the rule, its
reason and the report text live in
[`ops/install.md §The supervisor: enabled by default`](ops/install.md#the-supervisor-enabled-by-default).

### One supervisor per machine

One supervisor per machine is the rule: the pool holds the state directory's lock, and an
enable for a second kind is refused. The first-kind default is what makes `--target all`
safe.

### macOS — launchd

The units live under `<agent-dir>/scheduling/launchd/`; enabling registers each one for the
next login and bootstraps it into the current session:

```bash
mkdir -p ~/Library/LaunchAgents
for u in session ping continue subscribe; do
  cp ~/.claude/scheduling/launchd/com.meerkat-taskpanel.$u.plist \
     ~/Library/LaunchAgents/com.meerkat-taskpanel.<agent>.claude.$u.plist
  launchctl bootstrap gui/$(id -u) ~/.claude/scheduling/launchd/com.meerkat-taskpanel.$u.plist
done
```

The copy is the reboot story: `launchctl bootstrap` loads a job into the current login
session only, and launchd re-reads `~/Library/LaunchAgents` at the next login.

Disable by label, every unit:

```bash
for u in session ping continue subscribe; do
  launchctl bootout gui/$(id -u)/com.meerkat-taskpanel.<agent>.claude.$u
  rm -f ~/Library/LaunchAgents/com.meerkat-taskpanel.<agent>.claude.$u.plist
done
```

### Linux — systemd `--user`

```bash
mkdir -p ~/.config/systemd/user
cp ~/.claude/scheduling/systemd/* ~/.config/systemd/user/
systemctl --user daemon-reload
systemctl --user enable --now meerkat-taskpanel-session.service meerkat-taskpanel-ping.timer meerkat-taskpanel-continue.timer meerkat-taskpanel-subscribe.service
# disable:
systemctl --user disable --now meerkat-taskpanel-session.service meerkat-taskpanel-ping.timer meerkat-taskpanel-continue.timer
# status:
systemctl --user is-enabled meerkat-taskpanel-session.service meerkat-taskpanel-ping.timer meerkat-taskpanel-continue.timer
```

A `systemd --user` manager is torn down when the last session ends; to run headless while
logged out, enable lingering:

```bash
loginctl enable-linger "$USER"
```

### Anywhere — cron

Cron is the cross-platform fallback, and the only option where launchd and systemd are
absent. The generated `~/.claude/scheduling/cron/meerkat-taskpanel.cron` is installed into
the crontab **wrapped in a managed marker block**, so enabling is idempotent and removable:

```cron
# >>> meerkat-taskpanel (~/.claude) >>>
PATH=/home/you/.claude/bin:/home/you/.nvm/versions/node/v24.20.0/bin:/usr/bin:/bin
* * * * * /home/you/.nvm/versions/node/v24.20.0/bin/node /path/to/runtime/src/cli/index.mjs run --ping-once --actor-kind claude --log ~/.meerkat-taskpanel/logs/supervisor.log --state-dir ~/.meerkat-taskpanel/loop >/dev/null 2>&1
*/10 * * * * /home/you/.nvm/versions/node/v24.20.0/bin/node /path/to/runtime/src/cli/index.mjs run --continue-once --actor-kind claude --log ~/.meerkat-taskpanel/logs/supervisor.log --state-dir ~/.meerkat-taskpanel/loop --notify ~/.meerkat-taskpanel/notify.mjs >/dev/null 2>&1
# <<< meerkat-taskpanel (~/.claude) <<<
```

The marker block *is* the idempotency key: enable replaces, disable strips, status prints.
cron cannot host the subscriber, so discovery stays on the continue cadence.

### Alerts

The session and continue units carry `--notify <config root>/notify.mjs` — the installer
renders the notifier beside the units, and every patrol/workflow alert the loop raises is
piped to it as JSON: appended to `<config root>/logs/alerts.log` (the durable record) and
raised as a best-effort desktop notification. The script always exits 0, so a machine with
no notification permission still gets the log, and a failed notification never fails the
loop pass. Deleting the flag from a unit is the whole opt-out; ping and subscribe carry no
`--notify` because they emit no alerts.

### What an enabled supervisor runs

The `.session` unit is the resident pool — the only unit that can dispatch a worker, a
reviewer or a director. The `.subscribe` unit is the event daemon; without a live pool it
logs and skips the turn. ping/continue remain the fallback and the only path for time-based
work.

### One mechanism per machine, and the cost gate

Only one scheduler mechanism may be loaded per agent kind; enabling a second is refused.
The cost gate applies regardless of mechanism: no candidate, no claim, no turn.

**Failure modes.** A `Bootstrap failed: 5` means no GUI session (retry from a GUI login, or
use the legacy `launchctl load -w`); an already-loaded job with the same definition is an
idempotent success; a changed definition is compared and reloaded, and a reload interrupts
the resident pool (in-flight turns recover through the pool's stale-card logic).

## Running the supervisor

```bash
taskctl loop --json            # verdict, pool pid, units, scan set
taskctl loop --take-over       # start a pool in external-control mode (never a second one)
taskctl loop --stop            # stop only the pool take-over started
taskctl run --ping-once        # one ping tick
taskctl run --continue-once    # one patrol → workflow → poll tick
taskctl pool                   # the resident pool foreground
```

`taskctl doctor` is the read-only inspection; `taskctl console` is the human queue.

## The claim-unassigned policy

An unassigned `todo` card is unowned, not handed off: `--claim-unassigned=yes` lets the scan
offer it, and the card is claimed by the first eligible role (the Worker role when nothing
else fits). A `--assignee-only` run narrows the scan to the named roles. The candidate read
is weight-ordered; a card with an unfinished blocker is never offered.

## LLM routing, CLI model discovery and adapter injection (ADR 0055)

When routing rules are configured on the board (`taskctl llm rules list`), dispatch jointly
resolves `(actor_kind, requested_model)` before the atomic claim so `tasks.claimed_kind` and the
opened worker session match even when a rule targets a secondary platform:

- **Asynchronous CLI model catalog sync (`src/orchestrator/model-catalog.mjs`)** — the resident
  pool probes installed loop CLIs asynchronously in the background using a unified four-layer
  discovery funnel (`cli_probe > config > observed > builtin`):
  - **L1 (`cli_probe`)**: `codex` JSON-RPC `model/list`, `antigravity` ACP `availableModels`, and
    `pi --list-models` are authoritative when live probing succeeds; L2 only fills missing metadata
    (`is_default` for `codex`/`pi`, plus `display_name` for `pi`) without injecting extra models or
    duplicate `is_default` flags. `claude` has no native list RPC and starts at L2.
  - **L2 (`config`)**: `claude` merges `process.env > ~/.claude/settings.local.json > ~/.claude/settings.json`
    (`ANTHROPIC_MODEL`, `settings.model`, `ANTHROPIC_DEFAULT_*_MODEL` + `*_MODEL_NAME`,
    `ANTHROPIC_SMALL_FAST_MODEL`, `CLAUDE_CODE_SUBAGENT_MODEL`), dereferences remapped alias
    defaults to the real underlying `model_id`, and deduplicates by `model_id`; `codex` reads
    `~/.codex/config.toml` (`model`, `model_provider`, `[profiles.<name>].model`,
    `[model_providers.<name>].base_url`) + `env.CODEX_MODEL` on L1 fallback; `pi` correlates
    `settings.json` `defaultProvider` / `defaultModel` with `models.json` provider definitions to
    inherit `name` as `display_name` on L1 fallback.
  - **L3 (`observed`)**: unified `readObservedKindModels(kind, ...)` over board sessions serves all
    four platforms (always merged for `claude`; fallback when L1+L2 or previous snapshot are empty
    for `codex`, `pi`, and `antigravity`), accepting any `isValidModelId`-valid ID (no `claude-`
    prefix restriction) while filtering out bare aliases already remapped in config.
  - **L4 (`builtin`)**: `claude` official aliases (`opus`, `sonnet`, `haiku`, `opusplan`) are
    fully suppressed whenever a custom gateway (`ANTHROPIC_BASE_URL` host ≠ `api.anthropic.com`)
    is configured; on official direct connections only aliases covered by `ANTHROPIC_DEFAULT_*_MODEL`
    are suppressed (`opusplan` is also suppressed when both `opus` and `sonnet` are covered).
  Each probe is bounded by `modelProbeTimeoutMs(kind)` — `20 s`
  (`ANTIGRAVITY_MODEL_PROBE_TIMEOUT_MS`) for `antigravity` (ACP server startup) and `5 s`
  (`MODEL_PROBE_TIMEOUT_MS`) for the other platforms — logs a `warn` on probe failures other than
  `not_installed`, tracks local config freshness across `~/.claude/settings.json`,
  `~/.claude/settings.local.json`, `~/.codex/config.toml`, `~/.pi/**/settings.json`, and
  `~/.pi/**/models.json` (`configMtimeFingerprint`), never writes secrets or gateway URLs into the
  catalog or cache, and publishes changes idempotently by SHA-256 content hash
  (`<stateDir>/model-catalog.cache.json`) via `taskctl llm models sync --file -`, never blocking
  `poll`.
- **Five-gate semantic router (`src/orchestrator/semantic-router.mjs`)** — runs lazily inside
  `poll` / `patrol` only for cards that have already passed local-project filtering, role
  authorization, and project/concurrency admission (**Gate 2**):
  1. **Gate 1 (0 rules):** zero enabled rules returns default `(carriers[0], null)` with 0 LLM
     calls and skips reading the model catalog.
  2. **Gate 3 (0 ms pre-filter & ceiling truncation):** `foundation/llm-routing.mjs`
     (`prefilterRoutingRules`) intersects `availableKinds ∩ role.installedOn (∩ assignee_kind)`,
     drops infeasible rules, short-circuits on 0 survivors or a top pure `Role`/`Kind` tag rule
     (0 LLM calls), and truncates unreachable rules after the first pure-tag ceiling rule.
  3. **Gate 4 (bounded LRU cache):** surviving semantic evaluations memoize in
     `<stateDir>/llm-routes.cache.json` (512 entries) keyed by card identity, version, carriers,
     and surviving-rules digest.
  4. **Gate 5 (batched zero-tool closed-set classifier):** remaining cache-missed ready cards in
     the tick batch into one read-only, tool-disabled turn on `opts.actorKind`'s default model
     running in an isolated empty temp directory (`20 s` hard timeout,
     `SEMANTIC_ROUTER_TIMEOUT_MS`). The model outputs closed-set `rule_id`s only — never raw
     model names. Any out-of-set `rule_id`, malformed JSON, transport error, or timeout fails
     soft to `(carriers[0], null)` with a recorded `routing_reason` and is never cached.
  5. Operators can inspect any card locally with `taskctl llm match <identifier>`.
- **Adapter model injection and provenance** — the resolved `requested_model`,
  `routing_rule_id`, and `routing_reason` flow from the queue row into `sessions.state.json` and
  `taskctl session set` (separate from runtime-reported `model`/`models_json`). All four
  resident adapters validate `requested_model` with `isValidModelId` before injecting it:
  `claude` (`--model`), `codex` (`thread/start` & `thread/resume` `model`), `pi` (`--model`),
  and `antigravity` (`session/set_model` after open when `currentModelId !== requestedModel`).

## The end-to-end path

```text
launchd / systemd / cron  ──ping 60s──▶  taskctl run --ping-once
                                            prune registry entries whose pid is gone
                                            no board, no claim, no LLM

launchd / systemd / cron  ──tick 600s──▶  taskctl run --continue-once
                                            (single-flight lock; no model turn)
                                                ├─ passes.mjs patrol    notify-only SLA
                                                ├─ passes.mjs workflow  apply board workflow plan (taskd)
                                                └─ passes.mjs poll
                                                      scan set = discovered worker-lane roles ∪ discovered reviewer-lane roles
                                                      issue candidates --assignee <role> --include-unassigned
                                                          (empty → stop; 0 sessions)
                                                      issue claim <ref>        ← atomic claim, the only dispatch
                                                          refused → stop
                                                      enqueue {kind, handoff}  ← the pool takes it from here
                                                          ↓
                                        pool opens/resumes worker:<card>:r<round>
                                          on the role's kind, cwd = the card's worktree
                                          … reads card.md + role skill, works, reports, delivers …
```

## Verifying the generated hook

The installer generates one claim entry point — the Claude SessionStart hook.
`scripts/verify/profiles.mjs` proves it landed; `scripts/verify/kind-runtime.mjs` runs it
offline in CI:

```bash
node scripts/verify/kind-runtime.mjs            # all agent kinds
node scripts/verify/kind-runtime.mjs --actor-kind claude
```

The harness installs into a throwaway prefix, swaps in a canned `taskctl` shim and asserts
the actual argv. It pins the generated shell entry point against a mock board; it does not
drive the real agent CLIs (`scripts/verify/kind-cli.mjs` SKIPs when a CLI is absent) or the
real board's claim semantics (`scripts/verify/install-e2e.sh`).

## See also

- [`lifecycle.md`](lifecycle.md) — the card lifecycle, the delivery gate and the workflow pass.
- [`acceptance.md`](acceptance.md) — who may close a card.
- [`sla.md`](sla.md) — the SLA rows, thresholds and tiers.
- [`events.md`](events.md) — the activity log, SSE and the subscriber's contract.
- [`roles.md`](roles.md) — role discovery, the kind order and the install record.
- [`evolutions.md`](evolutions.md) — the Evolution container.
- [`ops/install.md`](ops/install.md) — installing, enabling and the per-kind table.
- [`ops/observability.md`](ops/observability.md) — logs, metrics and the SLO.
- [`ops/crash-contract.md`](ops/crash-contract.md) — the two-layer crash contract and the real
  restart window.
- [`maintenance/seams.md`](maintenance/seams.md) — decision / execute / observe modules.
- `src/orchestrator/session.mjs`, `passes.mjs`, `queue.mjs` — the implementation.
- `test/orchestrator/time-contract.test.mjs`, `test/contract/recovery-inventory.test.mjs` —
  the bounds that cannot drift silently.
