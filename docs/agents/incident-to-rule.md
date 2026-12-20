# Incident → rule → companion test

A fixed defect leaves the repository smarter than the fix alone: one rule stating what must
always be true, and one companion test that fails when the rule is broken. A path that is known
broken but left unfixed is recorded as known debt instead — named, located, never silent. The
flow is the repo-level answer to knowledge that used to live only in agent memory: the fix
lands, and the rule and its test land in the same change.

Added by BM-20 (TP-0588), after the Multica convention: a deadlock incident became the rule that
a new path taking a lock in reverse must come with a test forcing the interleaving, and the
known-unfixed reverse paths were written down with their locations.

## The flow

1. **Name the incident.** What broke, where it was caught — a gate, a test, a reviewer, a human —
   and the anchor: the card, the commit, or the catching test. An incident with no anchor is not
   eligible; write the anchor first.
2. **Write one rule.** One canonical sentence, stated as an invariant, on one source line — a
   later guard may pin it contiguously, and a reflowed rule cannot be pinned. It lands in the
   `docs/agents/` page that owns the topic; when no page owns the topic, it lands in this page's
   registry (§ Rules born from incidents) and that row is its single home.
3. **Name one companion test.** The test that fails when the rule is broken — file, and what it
   asserts. Run it green in the same change. The pairing is the deliverable: a rule without a
   named test is a wish, and a test without a rule is an undocumented gate.
4. **Record the debt.** A related path known broken and left unfixed goes to § Known debts with
   its location and who catches it today. Honesty here is part of the flow, not an admission of
   failure — the table is the backlog the next guard card reads.

Rules born this way are indexed like every other rule: `rule-enforcement-map.md` (BM-19,
TP-0587) pairs each rule with the mechanism that enforces it, and a rule registered here gains
its row there in the same change that adds or retires its guard.

## Rules born from incidents

| Born rule | Incident | Companion test |
|---|---|---|
| A phrase a test pins contiguously stays on one line — edit around it, never through it. | Rewrapping edited skill prose split canonical sentences that guards match without whitespace tolerance, twice in one month (2026-11, caught in pre-commit runs on the jobs and worker skills); the same family red only at the full gate in TP-0376, where the fix restored the phrase in its single home instead of editing the test. | `test/skill/roles.test.mjs` pins `the supervisor's acceptance pass merges, rebases, pushes` contiguously in each role's `role.json`; `test/skill/installability.test.mjs` requires ≥ 19 contiguous sites of ``call the `meerkat-cli` board skill`` across `skills/`. |
| Closing or interrupting a resident agent child process must escalate to SIGKILL on real OS exit checks and retain pid/pidStart with leaked=true whenever exit is unconfirmed. | TP-0799 (2026-12-14): 41 orphaned `claude -p` children ignoring `SIGTERM` accumulated under a 3-day pool (driving 8-core host load to 49–60 and stalling dispatch via the CPU gate) because close/interrupt stopped at `SIGTERM` and `closeEntry()` wiped `pid` before confirming OS exit. | `test/orchestrator/kind-session.test.mjs`, `test/orchestrator/interrupts.test.mjs`, `test/orchestrator/session-pool.test.mjs`, and `test/orchestrator/doctor.test.mjs` exercise deterministic fake children ignoring `SIGTERM`, ledger `pid`/`pidStart`/`leaked` retention, runtime/startup orphan reaping, and `doctor` `orphaned_children` attention reporting. |
| A queue key keeps at most one row per `<card>-<role>` and every turn settlement, delivery redelivery, and terminal-card reaper/reconcile pass closes its `running` board session without letting a historical duplicate or resident pool child pid block close. | Re-enqueueing a card within the 24h queue retention window appended a second row sharing `<card>-<role>`, causing `completeCards` to emit a false-positive `staleIds` on the old terminal row and short-circuit `closeBoardSession`, while `drainDeliveries`, `reapDeadSessions`, and pool startup `reconcile` all skipped the orphaned `running` row because the resident pool child pid stayed alive (TP-0806). | `test/orchestrator/queue.test.mjs` (terminal-row replacement and per-row `updatedIds` without false `staleIds`), `test/orchestrator/session-pool.test.mjs` (legacy duplicate row still calls `closeBoardSession`), `test/orchestrator/session-drains.test.mjs` (`drainDeliveries` closes lingering `running` board sessions), `test/orchestrator/board-session.test.mjs` (`reconcile` closes terminal-card rows past grace with live pid), and `test/core/commands/commands.test.mjs` (`reapDeadSessions` closes terminal-card rows past grace with live pid). |
| Managed resident agent children run in an independent POSIX process group (`detached: true`, signalled via `-pid` with `pid <= 1`/`process.pid` and Windows guards), every per-session and JSON-RPC pool removes closed/exited/failed sessions from its `sessions` Set, and `createJsonRpcAdapter` evicts and terminates dead/handshake-failed live servers and idle servers at `server.size === 0` while keeping unexited eviction-failed servers visible in `pool.pids` until exit. | TP-0800 (2026-12-14): follow-up audit after TP-0799 found three leaks in `src/orchestrator/kind-session.mjs` — `createStdioProcess` only killed direct children so grandchildren escaped to PID 1, `sessions` Sets retained exited/closed session closures, and persistent JSON-RPC `servers` Maps kept crashed/handshake-failed instances cached or abandoned live processes on rebuild and never evicted idle servers at `size === 0`. | `test/orchestrator/kind-session.test.mjs` (`signalProcessTarget`/`isProcessGroupAlive` POSIX+Windows+self-kill guards, grandchild process-group reaping, `sessions` Set cleanup on `onExit`/`onSpawnError`/`close()`, JSON-RPC crash rebuild, handshake-failure eviction/replacement, leaked-PID visibility on `SESSION_CLOSE_FAILED`, and idle eviction), `test/orchestrator/codex-session.test.mjs`, and `test/orchestrator/antigravity-session.test.mjs`. |
| Internal core commands that stamp partial task metadata (`holdTask`, `settleReview`, `evolutionEpochMeta`) must merge the task's current `meta` inside the transaction before calling `updateTask` or `moveCas`, never passing a bare partial `meta` object that overwrites existing keys. | TP-0839 (2026-12-18): `holdTask()` passed `{ loop_hold_code, loop_hold_at }` directly to `updateTask()` (which replaces `meta` wholesale), wiping `review_scope`, `landing_resolution_ref`, `review_lane`, `target`, `flow`, and `acceptance` on held Delta review cards and deadlocking them as `acceptance_incomplete` / `review_unapplied`; audit of `src/core/` found the same unmerged `updateTask({ patch: { meta } })` bug in `settleReview()`. | `test/core/commands/tasks.test.mjs` (`holdTask` and `settleReview` meta-preservation suites), `test/server/routes.test.mjs` (`POST /hold` and `POST /settle` meta preservation), and `test/cli/issue.test.mjs` (`issue hold` and `issue settle` meta merge). |
| Every path that removes or replaces an active resident session (`forgetSession`, `session-drains`, `openSession`, `ensureSession`) must close it via `closeEntry` (retaining a `leaked: true` tombstone on failure/timeout), `activeTrackedPids`/`managedPids` must never merge per-session `kindPool.pids` or dead PIDs while `scanOrphans` actively closes dangling per-session handles, `reapVerifiedPids` must signal POSIX process groups (`-pid` with fail-closed guards and single-PID fallback), and `detectOrphanedChildren`/`doctor` must surface detached per-session children and `excess_children` PID details in `attention_reasons`. | TP-0843 (2026-12-20): under `v0.5.4` with `SESSION_POOL_MAX=8` and `PROJECT_IDLE_MS=30min`, 33 live `claude -p` sessions and 62 MCP subprocesses accumulated on an 8-core macOS host (load 62–70) because `forgetSession`/drain/replacement paths dropped sessions without `closeEntry`, detached handles in per-session `kindPool.pids` polluted `managedPids` and hid orphans from `scanOrphans`/`doctor`, `reapVerifiedPids` signaled single PIDs instead of POSIX process groups (`-pid`), and `doctor` omitted `excess_children` from `attentionReasons` and PID details. | `test/orchestrator/session-pool.test.mjs`, `test/orchestrator/session-drains.test.mjs`, `test/orchestrator/process-reaper.test.mjs`, and `test/orchestrator/doctor.test.mjs` verify `closeEntry`/tombstone enforcement across drain and replacement paths, dangling handle cleanup without `managedPids` pollution, POSIX `-pid` grandchild termination, and `doctor` `excess_children` attention + PID detail reporting. |

## Known debts

| Debt | Where it lives | Who catches it today |
|---|---|---|
| ADR numbers are one hand-written sequence, and parallel lanes picking the next free number collide silently: git conflicts on paths only, and two same-numbered files never share one (2026-11-07: two `0021-*` files merged side by side; the `docs/adr/README.md` index conflict was the only visible signal). | `docs/adr/` and its `README.md` index | Discipline only: before merging the integration branch, diff the lane's new numbers against its `docs/adr/`, renumber a collision to the next free number, re-grep the lane's own `ADR 00NN` citations, and confirm a unique sequence with `ls docs/adr` after the merge. |
