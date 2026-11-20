# 0039 — A turn has no wall-clock bound

- **Status:** Proposed (2026-11-21) — recorded by TP-0378.
- **Context:** Every card, review and director turn ran under `--session-turn-timeout`
  (default 3600 s, legal 1200–7199 s). On expiry the adapter killed the turn and the queue
  recorded a transient `timeouts` count with a 2/4/8-minute backoff; the third re-read the card
  and returned it to `todo` (ADR 0016). Six days of supervisor logs measured **74 turn
  timeouts, none of which reached 3/3**, while the cards that timed out most (TP-0294/0295/
  0363/0339/0364) all finished. The cap was mostly cutting productive long turns, and its
  three-strike ladder never ran. The pool's own liveness also leaned on a `tickStartedAt`
  marker anchored to the oldest in-flight turn, which only exists because a turn had a bound.
- **Decision:** A turn runs until its child process exits. Nothing in the loop ends a turn by
  wall clock.
  - The adapters arm a timer only when the caller passes `options.timeoutMs`; the skill opener
    still passes its own 10 minutes (`OPENER_TIMEOUT_MS`), and that is the only timed send.
  - The pool's liveness verdict is process level: pid + start token, the `starting` phase, and
    the heartbeat. `POOL_VERDICTS` loses `busy`; a live pid with a stale heartbeat is
    `unresponsive`. `tickStartedAt` and the old `sendDeadlineMs`/`killDeadlineMs` time chain are
    removed; the in-process dispatch registry still decides card-in-flight (ADR 0029).
  - The ping keeps **one** kill trigger, after `POOL_KILL_GRACE_MS`: a pool stuck in the
    `starting` phase past `POOL_START_BUDGET_MS`. A running pool is never stopped — a
    heartbeat past `POOL_STALE_MS` makes the verdict `unresponsive`, which is shown only. A
    long turn keeps beating, so it is never a kill, and a pool whose event loop truly stopped
    is a human decision (the same human release path as a stuck turn).
  - Dead paths removed: `timeouts`, `TIMEOUT_BACKOFF_MS`, `TIMEOUT_MAX_ATTEMPTS`,
    `timeoutCards`, `cycle-status`'s `turn_timeouts`, `options`' `turnSeconds` bound and the
    `MEERKAT_TASKPANEL_SESSION_TURN_TIMEOUT` key (and its template line). The clean exit an
    interrupted child leaves behind stays transient; it is settled by `resumeCards` (the
    crash-recovery counter, bound 3), not a new counter.
  - `recoverStaleCards`' `2 × turn` and the doctor's orphan bound become the fixed
    `STALE_CLAIM_FALLBACK_MS` (2 h); reattach uses `POOL_REATTACH_MAX_MS` (120 s) directly.
  - Compensating visibility: `taskctl doctor` lists processing rows claimed longer than
    `LONG_TURN_VISIBLE_MS` (60 min) under `long_turns`, on the human page and in
    `attention_reasons`. It shows and never kills; a human moves a stuck card.
- **Why:** The bound's own recorded evidence says it cut work, not defects. A turn's duration is
  an environment fact — a real model turn is as long as it is — and the pool's heartbeat already
  distinguishes "alive and working" from "alive and not", without a turn clock. Keeping the
  timeout meant keeping a marker, a ladder, a counter and a config key whose only job was to
  decide what the child's own exit already decides.
- **Considered options:**
  - Raise the default or the ceiling: still a wall clock, still cuts a legal run at some size.
  - Keep the timeout as a warning only: the same dead code and the same marker, with no
    enforcement — more machinery than removing it.
  - Keep `busy` from `tickStartedAt` as a display-only marker: the anchor is the oldest
    in-flight turn, i.e. exactly the unbounded quantity; the doctor's `long_turns` row gives the
    same fact from `claimedAt`.
- **Consequences:**
  - A turn stuck forever is not stopped by the loop. `long_turns` is the one surface; a human
    moves the card. The loop's only kill authority is a start that never finishes — never a
    turn and never a stale heartbeat.
  - The published pool verdict vocabulary changes (`busy` no longer comes from the pool).
    `status.mjs` still reports `busy` for a live one-shot continue lock — a different fact.
  - A card with a clean-exiting child retries through the crash-recovery counter and is parked
    after three, exactly like an unrestorable session; no attempt is spent.
  - ADR 0016 is superseded. The ADR 0029 `tickStartedAt` consequence is superseded by this
    record; planning stays decoupled through the in-process registry.
  - No schema or migration change; the config inventory loses one key, and a stale key in an
    installed `.env.<kind>` is ignored by the lenient loop-config reader.
