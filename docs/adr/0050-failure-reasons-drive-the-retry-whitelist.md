# 0050 — Failure reasons drive the retry whitelist

- **Status:** Proposed (2026-12-04) — recorded by TP-0578.
- **Context:** Every failed card turn was retried up to the attempt bound (3), whatever the
  failure was. A retry is re-spending money on an agent turn, so an agent whose turn ended in
  error (`error_max_turns`), delivered nothing, or failed for an unknown reason was sent
  around again on the loop's own decision — the same input, the same prompt, the same
  plausible outcome. The one distinction the loop had was a single boolean (`isTransientTurnError`,
  the clean exit an interrupted child leaves behind); every other failure shared one lane and
  the queue row recorded only the raw error text. Failures the loop could not even name
  therefore auto-retried by default.
- **Decision:** Every turn failure is classified into one stable `failure_reason`
  (`src/orchestrator/turn-errors.mjs`, `FAILURE_REASON`); the retry decision reads the reason
  through a frozen whitelist (`RETRYABLE_FAILURE_REASONS`).
  - The whitelist admits exactly the infrastructure classes: `turn_timeout`, `stream_broken`,
    `session_died`, `turn_in_flight` (the attempt bound) and `clean_exit` (the crash-recovery
    counter, unchanged). Everything else is **not retried automatically**.
  - Agent-class failures — a turn that ran and produced a bad outcome
    (`agent_turn_error`, `agent_no_delivery`) — and config failures (`spawn_failed`) park the
    card on the first failure with a `HANDOFF_FAILED` hold that names the reason.
  - The classifier is a phrase table over the adapters' own emitted strings. Arbitrary text is
    never reverse-parsed: it classifies `unknown`, and `unknown` is denied by default. That
    default-deny is what keeps the whitelist narrow.
  - The queue row records `failure_reason` beside `lastError` (latest write wins, same
    semantics); `taskctl doctor`'s row projections expose it.
  - The park re-reads the card before holding (the guard the crash bound already uses): a card
    the human moved while the turn unwound is never clobbered.
- **Consequences:**
  - A turn that runs, spends money, and produces nothing deliverable no longer auto-retries.
    The human decides; the hold names the reason and the way back (move to `todo`).
  - Unknown adapter errors (raw protocol messages) park on the first failure instead of
    spending the bound. When an adapter grows a structured error, its phrase joins the table
    and the classification becomes exact.
  - `resumed thread id mismatch` classifies `unknown` for now; resume-rejection probing is
    BM-09/11's scope.
  - No board schema, wire or migration change: the enum lives on the loop's queue rows and in
    `taskctl doctor`'s report, neither of which is a contract surface.
  - The attempt bound keeps its meaning: it bounds *infrastructure* retries only. ADR 0039's
    "clean exit stays transient" consequence is unchanged.
