# 0030 — A dead worker's row is recovered on its own clock

- **Status:** Proposed (2026-11-19) — recorded by TP-0277.
  - **Status note (TP-0378, ADR 0039):** the `2 × turn` fallback named below no longer exists.
    With no turn bound, the fallback is the fixed `STALE_CLAIM_FALLBACK_MS` (2 h); read every
    "turn bound" phrase in this record as that constant. The decision itself — a dead row is
    recovered on its own 1 s clock — is unchanged.
- **Context:** Recovery had two paths only: `recoverWorkerSessions` at startup and
  `recoverStaleCards` at the planner, bounded by `2 × turn` (120 min by default). A
  `processing` handoff row whose worker process had died — or whose durable session record was
  missing — therefore sat untouched for up to two hours while the pool was alive and healthy.
  A crash is exactly when the queue must make the work available again.
- **Decision:** The resident pool runs a **dead-row scan** on its own 1 s clock.
  - `planDeadRowRecovery` (`src/orchestrator/queue.mjs`) is the pure judgement. It takes the
    row, its durable session record, and the two liveness facts the caller already read, and
    returns `{action, reason, code?, parkedBy?}`. Only a `processing`, non-question row is in
    play; a blocked record and another live pool's claim are skipped; a live worker pid is
    `reown`; a dead pid is `resume`; no record is `requeue` (or `reown` when a live owner and
    ledger row still prove the work is running); a counter at its cap is `park`.
  - `recoverDeadRows` is the executor. It reads the queue, `sessions.state.json` and the
    ledger once each, groups ids, and writes only through `reownCards` / `resumeCards` /
    `requeueCards`, which own their counters and caps. A second scan is a no-op.
  - `DEAD_ROW_SCAN_MS = 1_000` lives in `foundation/loop-state.mjs`. The pool's clock is
    armed by `runSession` **after** the startup reattach and its post-drain pass, so the two
    never race the same rows; it is skipped while a turn is in flight (`inFlightJobs`,
    `inFlightKeys`, a busy session) and cleared synchronously in `stop()`.
  - The scan never consults dispatch gating: it only returns rows to `pending`; it never
    starts a turn, so a CPU or budget gate has nothing to pause.
  - Resume spends the `recoveries` counter, requeue spends `attempts`; either cap parks the
    card through the pool's existing `parkCard` (`WORKER_SESSION_UNRESTORABLE` /
    `REVIEW_SESSION_UNRESTORABLE` / `STALE_CLAIM_EXHAUSTED`). No new lock: both recovery
    passes are synchronous under the queue lock and every mutator is status-guarded.
- **Why:** The two-hour fallback is a turn bound, not a process bound. A dead pid is a fact the
  pool can read directly, so recovery needs its own, much tighter clock. Splitting judgement
  from execution keeps the seven cases assertable without a filesystem or a process.
- **Consequences:**
  - A dead worker's row becomes `pending` within one scan (≤ 1 s plus the pass), instead of
    `2 × turn`.
  - A live process is never preempted: a live pid re-owns, another live pool's claim is
    skipped, and an in-flight turn is skipped twice over.
  - A crash loop still stops: the `recoveries` / `attempts` caps park the card for a human.
  - No queue, ledger or session-record schema change; no API, CLI or config change.
  - `recoverStaleCards` and `recoverWorkerSessions` stay as the fallback and the startup pass;
    the new scan only shortens the window in which a dead row waits.
