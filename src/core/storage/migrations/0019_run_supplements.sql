-- 0019 — Run steering mid-run supplements & per-run delivery receipts (BM-12 / ADR 0056).
--
-- Persists human and Director mid-run guidance targeting one live in-flight run
-- `(session_id, dispatch_gen)` without leaving the claim cycle or mutating the
-- append-only `comments` trail.
--
-- Database-first invariants enforced for every writer (including direct SQL):
--   1. `tr_supplements_no_self_steer` — forbids any agent author (`author_kind`
--      must be `'human'` or `'system'`), restricts `'system'` strictly to
--      `Director`, and forbids any author from steering a session they own.
--   2. `tr_supplements_require_running` — target `agent_sessions` row must exist,
--      belong to `task_id`, be `'running'` at `dispatch_gen`, and target task must
--      be in `'in_progress'` or `'in_review'`.
--   3. `tr_supplements_run_cap` — hard database ceiling of 10 rows per
--      `(session_id, dispatch_gen)` (business layer enforces configurable cap 1..10
--      on non-failed rows plus total submission bound `max(6, cap * 2)`).
--   4. `tr_supplements_immutable_fields` — body, identity, attribution and seq are
--      immutable after creation.
--   5. `tr_supplements_receipt_transition` — one-way CAS receipt state machine
--      (`pending|retryable -> delivered|retryable|failed`, terminal states frozen,
--      monotonic `attempts >= OLD.attempts`, structured `failure_reason` / `delivered_at`).
--   6. `tr_supplements_no_delete` — supplement records are never deleted.
--
-- String-valued closed checks use `CASE` rather than `IN (...)` so supplement
-- vocabulary literals stay out of `SQL_ENUM_SETS` / `business-strings`;
-- `test/contract/supplements.test.mjs` verifies both directions against
-- `SUPPLEMENT_AUTHOR_KINDS`, `SUPPLEMENT_STATUSES`, and `SUPPLEMENT_FAILURE_REASONS`.
--
-- No per-table `tr_rev_*` trigger: every write goes through `commands/supplements.mjs`
-- or `commands/agent-sessions.mjs#closeSession`, which appends `task_activities`
-- (`supplement_requested` / `supplement_receipt`) in the same transaction so
-- `global_revision` advances atomically (same pattern as 0007, 0017, 0018).

CREATE TABLE IF NOT EXISTS run_supplements (
  id              TEXT PRIMARY KEY CHECK (length(trim(id)) > 0),
  task_id         TEXT NOT NULL REFERENCES tasks(id),
  session_id      TEXT NOT NULL REFERENCES agent_sessions(id),
  dispatch_gen    INTEGER NOT NULL CHECK (dispatch_gen >= 1),
  seq             INTEGER NOT NULL CHECK (seq >= 1),
  idem            TEXT,
  body            TEXT NOT NULL
                  CHECK (
                    length(trim(body, ' ' || char(9) || char(10) || char(13))) > 0
                    AND length(body) <= 4000
                  ),
  author_kind     TEXT NOT NULL
                  CHECK (CASE author_kind
                    WHEN 'human'  THEN 1
                    WHEN 'system' THEN 1
                    ELSE 0
                  END),
  author_id       TEXT NOT NULL REFERENCES actors(id),
  status          TEXT NOT NULL DEFAULT 'pending'
                  CHECK (CASE status
                    WHEN 'pending'   THEN 1
                    WHEN 'delivered' THEN 1
                    WHEN 'retryable' THEN 1
                    WHEN 'failed'    THEN 1
                    ELSE 0
                  END),
  attempts        INTEGER NOT NULL DEFAULT 0 CHECK (attempts >= 0),
  failure_reason  TEXT
                  CHECK (
                    failure_reason IS NULL
                    OR CASE failure_reason
                      WHEN 'capability_unsupported' THEN 1
                      WHEN 'run_ended'              THEN 1
                      WHEN 'stale_dispatch'         THEN 1
                      WHEN 'turn_not_ready'         THEN 1
                      WHEN 'session_closed'         THEN 1
                      WHEN 'timeout'                THEN 1
                      WHEN 'transport_error'        THEN 1
                      WHEN 'rejected_by_runtime'    THEN 1
                      ELSE 0
                    END
                  ),
  error_detail    TEXT,
  created_at      TEXT NOT NULL,
  updated_at      TEXT NOT NULL,
  delivered_at    TEXT,
  UNIQUE (session_id, dispatch_gen, seq),
  CHECK (CASE status
    WHEN 'pending'   THEN delivered_at IS NULL AND failure_reason IS NULL
    WHEN 'delivered' THEN delivered_at IS NOT NULL AND failure_reason IS NULL
    WHEN 'retryable' THEN delivered_at IS NULL AND failure_reason IS NOT NULL
    WHEN 'failed'    THEN delivered_at IS NULL AND failure_reason IS NOT NULL
    ELSE 0
  END)
) STRICT;

-- Idempotent submission within a single run `(session_id, dispatch_gen)`.
CREATE UNIQUE INDEX IF NOT EXISTS ux_run_supplements_idem
  ON run_supplements (session_id, dispatch_gen, idem)
  WHERE idem IS NOT NULL;

CREATE INDEX IF NOT EXISTS ix_run_supplements_task_created
  ON run_supplements (task_id, created_at);

CREATE INDEX IF NOT EXISTS ix_run_supplements_run_status
  ON run_supplements (session_id, dispatch_gen, status);

-- 1. Forbid agent steering, non-Director system steering, and any self-steering.
CREATE TRIGGER IF NOT EXISTS tr_supplements_no_self_steer
BEFORE INSERT ON run_supplements
WHEN (NEW.author_kind <> 'human' AND NEW.author_kind <> 'system')
  OR (
    NEW.author_kind = 'system'
    AND (SELECT normalized_name FROM actors WHERE id = NEW.author_id) IS NOT 'director'
  )
  OR (
    (SELECT id FROM actors WHERE id = NEW.author_id) IS NOT NULL
    AND (SELECT owner FROM agent_sessions WHERE id = NEW.session_id) IS NOT NULL
    AND (
      lower(trim((SELECT display_name FROM actors WHERE id = NEW.author_id)))
        = lower(trim((SELECT owner FROM agent_sessions WHERE id = NEW.session_id)))
      OR (SELECT normalized_name FROM actors WHERE id = NEW.author_id)
        = lower(replace(replace(replace(trim((SELECT owner FROM agent_sessions WHERE id = NEW.session_id)), ' ', ''), char(9), ''), char(10), ''))
    )
  )
BEGIN
  SELECT RAISE(ABORT, 'SUPPLEMENT_SELF_STEER_FORBIDDEN');
END;

-- 2. Require a live `running` session at the exact `dispatch_gen` on an active card.
CREATE TRIGGER IF NOT EXISTS tr_supplements_require_running
BEFORE INSERT ON run_supplements
WHEN NOT EXISTS (
  SELECT 1
  FROM agent_sessions s
  JOIN tasks t ON t.id = s.task_id
  WHERE s.id = NEW.session_id
    AND s.task_id = NEW.task_id
    AND s.status = 'running'
    AND s.dispatch_gen = NEW.dispatch_gen
    AND t.status IN ('in_progress', 'in_review')
)
BEGIN
  SELECT RAISE(ABORT, 'NO_INFLIGHT_RUN');
END;

-- 3. Hard ceiling: at most 10 supplement rows per `(session_id, dispatch_gen)`.
CREATE TRIGGER IF NOT EXISTS tr_supplements_run_cap
BEFORE INSERT ON run_supplements
WHEN (
  SELECT COUNT(*)
  FROM run_supplements
  WHERE session_id = NEW.session_id
    AND dispatch_gen = NEW.dispatch_gen
) >= 10
BEGIN
  SELECT RAISE(ABORT, 'SUPPLEMENT_CAP_REACHED');
END;

-- 4. One-way CAS receipt state machine (registered before immutable guard so
--    SQLite's LIFO BEFORE UPDATE trigger order evaluates immutable fields first).
CREATE TRIGGER IF NOT EXISTS tr_supplements_receipt_transition
BEFORE UPDATE OF status, attempts, failure_reason, error_detail, delivered_at ON run_supplements
WHEN OLD.status IN ('delivered', 'failed')
  OR NEW.status = 'pending'
  OR NEW.attempts < OLD.attempts
  OR (NEW.status = 'delivered' AND (NEW.delivered_at IS NULL OR NEW.failure_reason IS NOT NULL))
  OR (NEW.status IN ('retryable', 'failed') AND (NEW.failure_reason IS NULL OR NEW.delivered_at IS NOT NULL))
BEGIN
  SELECT RAISE(ABORT, 'INVALID_TRANSITION');
END;

-- 5. Body, attribution, idempotency key and run anchor are immutable once written.
CREATE TRIGGER IF NOT EXISTS tr_supplements_immutable_fields
BEFORE UPDATE ON run_supplements
WHEN NEW.id <> OLD.id
  OR NEW.task_id <> OLD.task_id
  OR NEW.session_id <> OLD.session_id
  OR NEW.dispatch_gen <> OLD.dispatch_gen
  OR NEW.seq <> OLD.seq
  OR NEW.idem IS NOT OLD.idem
  OR NEW.body <> OLD.body
  OR NEW.author_kind <> OLD.author_kind
  OR NEW.author_id <> OLD.author_id
  OR NEW.created_at <> OLD.created_at
BEGIN
  SELECT RAISE(ABORT, 'IMMUTABLE_RECORD');
END;

-- 6. Supplements are append-only audit records and may never be deleted.
CREATE TRIGGER IF NOT EXISTS tr_supplements_no_delete
BEFORE DELETE ON run_supplements
BEGIN
  SELECT RAISE(ABORT, 'IMMUTABLE_RECORD');
END;
