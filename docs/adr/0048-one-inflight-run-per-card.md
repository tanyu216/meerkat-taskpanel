# 0048 — One in-flight run per card

## Context

The board's record of a run is an `agent_sessions` row (`status ∈ running/closed/failed`), keyed
by the natural key `(task, seg, owner)` and written through `taskctl session set`. Nothing stopped
a second in-flight row for one card: two lanes, or two owners, could both sit `running` on the same
task — a duplicate dispatch. The loop's own queue coalesces handoffs per `(card, role)`, but that is
one writer's discipline, not a fact about the board, and the loop's high-frequency path (a card
repeatedly leaving and re-entering the claim cycle) is exactly where a duplicated dispatch shows up.
Multica guards the same invariant in its database (migration 022:
`UNIQUE(issue_id) WHERE status IN ('queued','dispatched')`).

## Decision

- **The invariant lives in the schema**: `ux_sessions_one_inflight` (0014) —
  `UNIQUE(agent_sessions.task_id) WHERE status = 'running'`. One in-flight run per **card**, not per
  `(card, lane)`: reviewer rows name the review card, so one task never legitimately carries two
  lanes at once, and per-card is what "no second worker on a card" means.
- **A dedicated refusal code.** The index maps to `SESSION_IN_FLIGHT` (409), distinct from
  `SESSION_DUPLICATE` (a same-natural-key collision): the first says "another run is in flight —
  stand down", the second "this lane's row already exists". `registerSession` repeats the index's
  predicate in JS (the mirror in `src/core/commands/agent-sessions.mjs`) so the common refusal
  carries that sentence; the index stays the enforcement for every writer, including a registration
  that races the check.
- **The migration repairs before it constrains.** 0014 first closes every but the newest `running`
  row per card as `failed` — the newest registration is the live run, the same judgment the reaper
  makes — so an existing board with duplicates boots instead of failing the index build.
- **No liveness at the guard.** The refusal is unconditional on any other `running` row, dead pid or
  not. Liveness stays where ADR 0035 put it: the board reaper closes dead rows inside
  30 s grace + 15 s scan, and session registration is best-effort for the loop — a refused
  registration is a logged warning, never a failed turn. A dead twin therefore delays the new
  dispatch's provenance row by at most one reap window, and only on the rare cross-key path (same-key
  re-dispatch is the upsert path and never conflicts).

## Why

The guarantee must hold for every writer, not only the disciplined one — a CHECK/trigger/index is
the project's rule for exactly this (invariants in the database first). A partial unique index is
the mechanism that *is* the predicate; a trigger re-raising what a constraint enforces natively
would be a second mechanism to maintain. Reusing `SESSION_DUPLICATE` would collapse two facts a
caller must branch on into one code; auto-reaping dead twins in `registerSession` would move a
liveness judgment into the write path and give the reaper a second, implicit caller for the price of
saving one reap window on a rare path.

## Consequences

- A board pre-0014 with duplicate `running` rows upgrades: newest wins, the rest are `failed`.
- Cross-key re-dispatch while the old row is still `running` (a live twin) is refused — that is the
  duplicate dispatch this invariant exists to stop. The intended path (reassign after the claim is
  released) closes the old row first; a crashed turn's row is reaped within one window.
- The drawer's `live_session` derivation is unchanged; "at most one running row per card" is now a
  schema fact it may rely on rather than a discipline writers kept.
- Claim semantics are untouched (BM-08 owns them); this guard sits behind the claim, at the record.
