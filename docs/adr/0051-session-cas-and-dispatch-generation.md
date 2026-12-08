# 0051 — Guarded SQL CAS and dispatch generation fence on runs and queue rows

- **Status:** Proposed (2026-12-07) — recorded by TP-0581 (BM-08).
- **Context:** BM-02 (ADR 0048) guaranteed at most one `running` `agent_sessions` row per card,
  and BM-01 (ADR 0045) kept the loop's durable queue in `cards.queue.json` beside the board's
  SQLite database. Two classes of race remained open:
  1. On `agent_sessions`, `upsertByNaturalKey` and `close` executed unguarded writes — a racing
     `reapDeadSessions` or late failure could overwrite a `closed` run to `failed`, a late close
     could flip `failed` to `closed`, and a stale dispatch had no generation fence stopping it
     from mutating or closing a newer generation on the same natural key.
  2. On `cards.queue.json`, post-claim mutators (`completeCards`, `requeueCards`, `resumeCards`,
     `reownCards`) checked only "not terminal" without a dispatch generation fence, and there
     was no pre-turn start acknowledgement checking that the claimed generation was still live
     after async awaits (`revalidateBatch`, `ensureSession`, `ensureOpener`).
- **Decision:** Enforce CAS state transitions and a monotonic dispatch generation fence across
  both stores:
  - **Board SQLite (`agent_sessions`, migration 0015):**
    - Add `dispatch_gen INTEGER NOT NULL DEFAULT 1 CHECK (dispatch_gen >= 1)` and
      `dispatched_at TEXT` (backfilled from `ts`).
    - Enforce two DB-first triggers for every writer (even raw SQL):
      - `tr_sessions_transition` forbids `closed <-> failed` (`RAISE(ABORT, 'INVALID_TRANSITION')`).
      - `tr_sessions_dispatch_gen` forbids generation regression, forbids re-entering `running`
        from a terminal state without strictly advancing `dispatch_gen`, and forbids altering
        `dispatch_gen` on close or terminal no-op (`RAISE(ABORT, 'SESSION_STALE_DISPATCH')`).
    - Mirror both rules in pure domain logic (`src/core/domain/session-state.mjs`).
    - Replace unguarded writes in `src/core/storage/repositories/agent-sessions.mjs` with single
      guarded CAS `UPDATE ... WHERE id = ? AND status IN (...) [AND dispatch_gen = ?]
      [AND dispatched_at = ?]` statements; `reapDeadSessions` passes the snapshot's
      `(dispatchGen, dispatchedAt)` fence and skips cleanly on CAS miss.
  - **Loop queue (`cards.queue.json`):**
    - Declare `QUEUE_ALLOWED_TRANSITIONS` and `canTransitionQueueStatus` in
      `src/foundation/loop-state.mjs` (terminal states `done`/`failed`/`interrupted` have zero
      outgoing edges).
    - Stamp monotonic `dispatch_gen` (starts `0`, increments `+1` on every `claimCards`, never
      resets on requeue/resume/supersede) and `dispatchedAt` on every queue row.
    - Add `startCardDispatch(stateDir, id, { expectedGeneration, expectedDispatchedAt })` as an
      atomic triple-fence start gate before `handle.send` in `src/orchestrator/session.mjs`, and
      pass `dispatchFenceOf(row)` on all post-claim `completeCards`, `requeueCards`,
      `resumeCards`, and interrupt settlements.
- **Why:** Using a monotonic integer `dispatch_gen` alongside `dispatched_at` avoids same-ms
  timestamp collisions (including deterministic clocks in tests) while preserving Multica's
  `(id, generation, dispatched_at)` fence semantics. Keeping `agent_sessions` as the SQLite
  authority and `cards.queue.json` as the loop queue honors ADR 0045 and ADR 0048 without
  inventing a second queue database or breaking the CLI/wire contract.
- **Consequences:**
  - `SESSION_STALE_DISPATCH` (409) joins `ERROR_CODES` and `DB_RAISE_CODES` (API snapshot
    refreshed).
  - Completion never degrades to failure and cancellation never flips to completion on either
    `agent_sessions` or `cards.queue.json`.
  - A stale dispatch carrying an old generation is fenced out at `0` rows before starting or
    settling a newer generation claim.
  - Downstream BM-09/BM-10/BM-11 build directly on the fenced `(dispatch_gen, dispatchedAt)`
    contract.
