-- 0015 — CAS state machine and dispatch generation fence on `agent_sessions` (BM-08, TP-0581).
--
-- Two invariants, enforced in SQLite for every writer (including direct SQL):
--
--   1. `tr_sessions_transition` — terminal session states (`closed`, `failed`)
--      never flip into each other (`closed -> failed` would degrade a finished
--      run; `failed -> closed` would retroactively mark an interrupted/failed
--      run complete). Starting a new round/retry on the same natural key
--      re-enters `running` first, which is a new generation.
--
--   2. `tr_sessions_dispatch_gen` — every run carries a monotonic integer
--      generation (`dispatch_gen >= 1`) plus its dispatch timestamp
--      (`dispatched_at`). The generation:
--        * never regresses (`NEW.dispatch_gen < OLD.dispatch_gen`);
--        * strictly advances whenever a terminal row re-enters `running`
--          (a stale dispatch carrying an older generation cannot restart a row);
--        * stays fixed while closing (`running -> closed|failed`) or while
--          staying in the same terminal state.
--
-- `src/core/domain/session-state.mjs` mirrors these rules in JS; every write in
-- `src/core/storage/repositories/agent-sessions.mjs` executes as a single
-- guarded CAS UPDATE (`WHERE id = ? AND status ... [AND dispatch_gen = ?]
-- [AND dispatched_at = ?]`) so a losing racer or stale dispatch matches 0 rows.

ALTER TABLE agent_sessions ADD COLUMN dispatch_gen  INTEGER NOT NULL DEFAULT 1 CHECK (dispatch_gen >= 1);
ALTER TABLE agent_sessions ADD COLUMN dispatched_at TEXT;

UPDATE agent_sessions SET dispatched_at = ts WHERE dispatched_at IS NULL;

CREATE TRIGGER IF NOT EXISTS tr_sessions_transition
BEFORE UPDATE OF status ON agent_sessions
WHEN OLD.status <> NEW.status
  AND OLD.status IN ('closed', 'failed')
  AND NEW.status IN ('closed', 'failed')
BEGIN
  SELECT RAISE(ABORT, 'INVALID_TRANSITION');
END;

CREATE TRIGGER IF NOT EXISTS tr_sessions_dispatch_gen
BEFORE UPDATE ON agent_sessions
WHEN NOT (
    OLD.status <> NEW.status
    AND OLD.status IN ('closed', 'failed')
    AND NEW.status IN ('closed', 'failed')
  )
  AND (
    NEW.dispatch_gen < OLD.dispatch_gen
    OR (OLD.status IN ('closed', 'failed') AND NEW.status = 'running' AND NEW.dispatch_gen <= OLD.dispatch_gen)
    OR (OLD.status = 'running' AND NEW.status IN ('closed', 'failed') AND NEW.dispatch_gen <> OLD.dispatch_gen)
    OR (OLD.status IN ('closed', 'failed') AND NEW.status = OLD.status AND NEW.dispatch_gen <> OLD.dispatch_gen)
  )
BEGIN
  SELECT RAISE(ABORT, 'SESSION_STALE_DISPATCH');
END;
