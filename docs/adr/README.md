# Architecture decision records

One file per durable decision, `NNNN-<slug>.md`, numbered in the order they were recorded and
never renumbered. The record is the decision; [`docs/architecture.md`](../architecture.md) is the
system that resulted from the recorded decisions, and [`docs/tech-spec.md`](../tech-spec.md) is
what a change must comply with.

## Status vocabulary

| Status | Means |
|---|---|
| `Proposed` | Written, not yet decided |
| `Accepted` | The human accepted it (E5); a change binds to it. A decision read back from the tree says so on its own line and keeps the reading's provenance |
| `Accepted (reconstructed)` | Read back from the tree after the fact and accepted on that basis; it binds, and the ADR names the tree state it was read from |
| `Accepted — E5 pending` | Read back from the tree but **not yet accepted**: it describes today's behaviour, and it cannot be cited as approval for a further change |
| `Superseded by ADR-NNNN` | Replaced; kept for history, never edited |

## Index

| ADR | Decision | Status |
|---|---|---|
| [0001](0001-architecture-style.md) | Layered modulith; DDD rejected | Accepted (reconstructed) |
| [0002](0002-stack-bundle.md) | Node 22 + `node:sqlite`, zero runtime dependencies; Vue built offline | Accepted (reconstructed) |
| [0003](0003-delivery-report-anchors-at-write.md) | A `met` claim needs its evidence anchor at delivery, not only at close | Accepted |
| [0004](0004-actor-kind-system.md) | The board writes as `system`; acceptance is decided by evidence, not by actor kind | Superseded by ADR 0018 (identity half only) |
| [0005](0005-the-loop-ships-with-the-board.md) | The loop ships in the board's package, so the board-interface gate is removed | Accepted |
| [0006](0006-first-class-worker-sessions.md) | A worker is its own pooled session, resumed by id in the same round; replay when the native session is gone | Accepted |
| [0007](0007-roles-are-skills-and-the-director-decides.md) | Roles are standalone skills; installation location routes the platform; `meerkat-director` decides and the control turn is gone | Superseded by ADR 0031 (security-toolchain clause only) |
| [0008](0008-a-worker-holds-for-the-ladder.md) | A worker holds with a bounded `issue wait`; the director settles by releasing the card; escalation parks and resumes by id | Accepted |
| [0009](0009-a-cycle-stops-at-a-human-decision.md) | A card that keeps coming back is parked as `blocked(decision)`, never auto-cancelled; the board decides, the loop executes | Accepted |
| [0010](0010-director-consumes-the-required-handoff.md) | An accepted card's required handoff is a director triage decision: create/seed/link the downstream cards or record that none is needed | Accepted — scope-expansion clause superseded by ADR 0038 |
| [0011](0011-card-acceptance-is-one-word.md) | A card carries one acceptance word (`off` · `auto` · `human`); projects carry no default; `human` may close after the review finishes | Proposed |
| [0012](0012-role-kind-order-comes-from-the-install.md) | The install-time `--target` order is the role kind preference; a kind the order omits is appended, never excluded | Accepted |
| [0013](0013-the-role-catalog-is-a-local-taskctl-file.md) | The discovered role set is published as a local `roles.json`; the scan set is the discovered worker roles; the scan-set key is removed | Accepted |
| [0014](0014-a-review-is-a-third-kind.md) | A review is a third card `kind`; the marker stays its identity and the database ties them together | Proposed — amended by ADR 0027 (kind vocabulary) |
| [0015](0015-stale-claim-recovery-keeps-the-assignee.md) | Stale-claim recovery keeps the assignee's role; a non-assignee takeover needs the audited override; Worker is a formal, commented fallback | Accepted |
| [0016](0016-turn-timeouts-are-transient.md) | A turn timeout has its own counter and backoff and returns the card to `todo`, never `blocked`; the loop pulses the claim and the deadline includes the opener | Superseded by ADR 0039 (a turn has no wall-clock bound) |
| [0017](0017-a-claim-cycle-exit-interrupts-the-turn.md) | Leaving the claim cycle interrupts the turn, records `interrupted`, and discards the session; the next claim is fresh | Proposed |
| [0018](0018-board-is-the-one-automation-identity.md) | The board has one automation identity, `Board` (kind `system`); `system` and `Orchestrator` stop being actor ids | Accepted |
| [0019](0019-the-reviewer-may-spawn-one-review-subagent.md) | The reviewer may spawn one fresh-context, read-only, one-shot review subagent; no ledger returns | Superseded by ADR 0020 (tool-surface claims; the one-shot child stands) |
| [0020](0020-full-tool-access-by-default.md) | Every dispatched session runs with the full tool set; the reviewer's write tools are denied; the `--allow-all-tools` opt-in is retired | Accepted (director-lane claim superseded by ADR 0023) |
| [0021](0021-the-loop-cli-is-flat.md) | The `loop` group is flattened into top-level runtime commands; `status` → `board`, `loop session` → `pool`, and old spellings exit 2 with a migration error | Accepted |
| [0022](0022-the-loop-state-lives-at-the-config-root.md) | The loop state lives at `<config root>/loop/`, one per board installation; not in the agent home and not in `.data`; a stable `loop.id` replaces the path identity | Proposed |
| [0023](0023-the-director-stays-read-only.md) | The director and reviewer lanes are read-only; the worker keeps the full tool set; a fix is a card, never a control-lane edit | Accepted |
| [0024](0024-a-rollup-cites-one-anchor-per-done-child.md) | A rollup carries one representative anchor per `done` child, cited by that child's item; the gap check rejects an uncited child | Proposed — amended by ADR 0026 (fan-in 32) |
| [0025](0025-acceptance-lands-in-an-integration-worktree.md) | Acceptance merges in the project's own `.worktrees/.integration` worktree and advances `merge_ref`; the human's checkout is only fast-forwarded or not written at all. `--landing=checkout` restores the old in-checkout merge | Proposed |
| [0026](0026-relation-fan-in-32.md) | Parent fan-in is 32 (chain depth stays 8); a rollup has at most 32 evidence anchors | Accepted |
| [0027](0027-evolution-is-a-card-kind.md) | An evolution is a fourth card kind: a non-claimable container carrying a frozen criterion list, a synthesis review per round, replanning that detaches the current increment, and a `max_rounds` safety cap with a slice checkpoint | Proposed — goal/criteria authority superseded by ADR 0037 |
| [0028](0028-the-role-install-record-is-a-reconciled-projection.md) | The role install record (`recorded_on`, `record.orphans`) lives in `roles.json` as a reconciled projection; disk stays the routing truth, drift is reported | Accepted |
| [0029](0029-planning-is-decoupled-from-turns.md) | A dispatch pass plans and starts its sends, and each turn settles on one chain as it finishes; a card is never dispatched twice while in flight | Proposed — the `tickStartedAt` marker is removed by ADR 0039 |
| [0030](0030-dead-rows-recover-immediately.md) | A resident pool scans for dead rows on a 1 s clock; a gone process's row returns to `pending` (resume or requeue, capped), a live process is never preempted | Proposed |
| [0031](0031-system-initialization-belongs-to-coding-init.md) | System initialization — scaffold, documents, agent instructions, CI gates, security toolchain — lives in the command-only `coding-init` skill; Linus designs the architecture; CI is the final remote-push gate | Accepted — Linus-architecture clause superseded by ADR 0047 |
| [0032](0032-project-rules-and-worktrees-belong-to-coding-init.md) | The `docs/agents/` project rules, the worktree rules and guard, and the Makefile build entry belong to `coding-init`; `setup-meerkat` keeps the machine — install, configuration and roles | Accepted |
| [0033](0033-gate-layers-ship-with-coding-init.md) | One gate list as `make` targets; `coding-init` ships the pre-commit/pre-push/pre-tag templates and a GitLab CI template; hooks are feedback, CI is the authority | Accepted |
| [0034](0034-host-cpu-pause-gate.md) | A whole-host CPU threshold (default 90%, 5 s window) pauses new card and director turns; in-flight turns, recovery and poll are never gated, and an unreadable reading opens the gate | Proposed |
| [0035](0035-board-side-session-reaper.md) | The board reaps its own dead session rows: one shared liveness predicate (pid + start token), a 15 s reaper with a 30 s grace closing `failed` through `closeSession` | Proposed |
| [0036](0036-the-director-delegates-a-bounded-lens.md) | A replan/checkpoint director turn may spawn at most three one-shot lens subagents (goal coverage, operational failure, falsification); the parent verifies, dispositions, writes and records the counts, and a kind without subagents runs each lens in-turn | Proposed |
| [0037](0037-the-director-may-append-a-criterion.md) | The director may append 1..3 evolution criteria per update within the 128 ceiling; the goal, the evaluation commands, the safety cap and every other agent stay human-only; the append is append-only and audited | Proposed |
| [0038](0038-the-director-decides-by-default.md) | The director decides every open matter; the human takes only an unsure business-strategy, technical-architecture or implementation-approach matter, plus destructive operations and release/deploy | Proposed |
| [0039](0039-a-turn-has-no-wall-clock-bound.md) | A card, review or director turn runs until its child exits; the pool's liveness is process level (pid, starting phase, heartbeat), the ping kills only a stuck start, and the doctor lists turns past an hour without stopping them | Proposed |
| [0040](0040-role-skills-keep-the-contract-and-delegate-craft.md) | A role skill keeps its board and evidence contract, and delegates code, test, refactor, diagnosis, performance and security craft to a matching installed skill or its own judgement | Proposed |
| [0041](0041-assignee-kind-is-a-snapshot.md) | `assignee_kind` / `reporter_kind` record the most specific kind known when the reference was written (platform, `human`, or `agent` = unknown); the CLI derives it from the local role catalog and nothing projects it from identity | Proposed |
| [0042](0042-worktree-guard-scope-is-a-committed-project-file.md) | `docs/agents/worktree-scope.json` decides the worktree guard's scope: `enforce` arms or disarms the project, `free` names the repo-relative subtrees that stay writable; absent, the rules page remains the marker | Proposed |
| [0043](0043-a-collection-answers-status-an-item-answers-content.md) | A collection (`issue list`) answers status and routing; an item (`issue get`) answers the full card plus its direct collections in one read; `--include` is removed | Proposed |
| [0044](0044-codeql-alert-threshold-matches-ts-42.md) | The CodeQL check-run threshold stays at High or higher, matching TS-42's High/Critical posture; alerts are dispositioned in GitHub with a recorded reason | Proposed |
| [0045](0045-pending-delivery-store-is-files-not-sqlite.md) | The pending-delivery store is a `loop/deliveries/` file directory — one record per queue row, written before the row's terminal mutation; no SQLite staging table | Proposed |
| [0046](0046-dispatch-reject-codes-are-decided-at-the-branch.md) | Dispatch rejections name one `DISPATCH_REJECT_REASON` member at the deciding branch; the ledger folds the domain pass-throughs and a parked card carries the code on `meta.loop_hold_code` | Proposed |
| [0047](0047-architecture-design-belongs-to-coding-init.md) | System architecture design (`Create`, `Extend`, `Reconstruct`, `Conformance audit`) moves from `linus` into `coding-init` Step 1; `linus` focuses on implementation and refactoring (`ROLE_CAPABILITY_TAGS.linus` = `["implementation"]`) | Accepted |
| [0048](0048-one-inflight-run-per-card.md) | One in-flight run per card, enforced by the partial unique index `ux_sessions_one_inflight` (0014); a second dispatch is refused `SESSION_IN_FLIGHT`, and liveness stays the reaper's judgment | Proposed |
| [0049](0049-the-decision-lanes-board-surface-is-an-allowlist.md) | The decision lane's board surface is a fail-closed allowlist: the loop pins `TASKCTL_LANE` at spawn and the CLI refuses off-surface verbs with `LANE_VERB_FORBIDDEN` before any board contact | Accepted |
| [0050](0050-failure-reasons-drive-the-retry-whitelist.md) | Every turn failure classifies into one stable `failure_reason`; only infrastructure reasons auto-retry, and an agent, config or unknown failure parks the card on the first failure with a hold that names the reason | Proposed |
| [0051](0051-taskctl-exit-codes-are-a-ladder.md) | `taskctl` exits are a ladder — 0 ok · 1 general · 2 network · 3 auth · 4 not-found · 5 validation · 6 notable outcome · 78 EX_CONFIG — mapped total from code then HTTP status; a failure prints one actionable line, `--debug` the full chain | Proposed |
| [0052](0052-three-layer-actor-platform-model-decoupling.md) | Three-layer decoupling: `Actor` keeps role/person identity (`UNIQUE(normalized_name)`), while `actor_kind` and `model` stay per-execution runtime attributes; platform-locked claim gate, target-kind supervisor claims, `(task_id, seg, owner_kind, owner)` session isolation, and per-kind role variants | Proposed |
| [0053](0053-session-cas-and-dispatch-generation.md) | Run and queue transitions execute as guarded CAS updates with a monotonic `dispatch_gen` + `dispatched_at` fence, backed by `agent_sessions` triggers (0016) and `SESSION_STALE_DISPATCH` (409) | Proposed |
| [0054](0054-adapter-capabilities-fail-closed-contract.md) | Resident adapter capabilities (`supplement`, `terminalObserved`, `resumeRejected`, `interrupt`) are optional nullable callbacks that fail closed on `null`/error, with an explicit opt-in undetectable list (`pi`) so outside backends distinguish `not_rejected` from `unknown` | Proposed |
| [0055](0055-llm-routing-rules.md) | LLM routing rules store CLI-reported per-kind models and ordered rules in SQLite, combine optional 0 ms `Role`/`Kind` pre-filters with zero-tool closed-set natural-language matching on the supervisor's primary agent, and jointly resolve `(actor_kind, model)` with fail-soft fallback | Proposed |
| [0056](0056-run-steering.md) | Run steering persists bounded mid-run supplements in SQLite with DB-enforced anti-self-steer, per-run quota cap, and CAS receipts, delivered via a `loop_id`-scoped pool mailbox over `codex`/`pi`/`claude` (`antigravity` fail-closed `null`) | Proposed |

## Writing one

Keep it short: Context (1–3 sentences), Decision, Why. Add Status, Considered Options and
Consequences when they help. A decision that changes a rule in the standard names the rule it
replaces and why. Do not edit an accepted ADR to reverse it — write a new one and mark the old
`Superseded`.
