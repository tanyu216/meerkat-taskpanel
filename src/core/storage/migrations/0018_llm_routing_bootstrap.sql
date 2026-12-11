-- 0018 — LLM routing one-click bootstrap async requests (ADR 0055 / TP-0751).
--
-- Mirrors `intake_requests` (0007): the web UI submits a bootstrap request
-- (`POST /api/v1/llm-routing/bootstrap`) only when `llm_routing_rules` is empty.
-- `taskd` stays free of child processes and network I/O; the same transaction
-- appends `llm_routing_bootstrap_requested` (waking the supervisor via
-- `subscribe.mjs`) and `llm_routing.updated` (updating connected web tabs via SSE).
--
-- The supervisor collects live host `agents + roles + models_by_kind`, invokes the
-- primary agent in a zero-tool read-only session, deterministically validates the
-- generated rules, and settles the row atomically via `taskctl llm bootstrap complete`
-- (or `fail`).
--
-- Database-first invariants enforced for every writer:
--   1. `ux_llm_routing_bootstrap_pending` guarantees at most one `pending` bootstrap
--      request at a time (single-flight; concurrent POSTs converge idempotently).
--   2. `tr_llm_routing_bootstrap_insert_empty` refuses inserting a `pending` request
--      when `llm_routing_rules` already contains rows (`ROUTING_RULES_NOT_EMPTY`).
--   3. `tr_llm_routing_bootstrap_cas_empty` enforces CAS non-overwrite: completing a
--      `pending` request is refused with `ROUTING_RULES_NOT_EMPTY` if any rule was
--      written concurrently before settlement.
--   4. String-valued closed checks use `CASE` rather than `IN (...)` so bootstrap
--      status and lang literals stay out of `SQL_ENUM_SETS`; `test/contract/llm-routing.test.mjs`
--      verifies both directions against `LLM_ROUTING_BOOTSTRAP_STATUSES` and
--      `LLM_ROUTING_BOOTSTRAP_LANGS`.
--
-- No per-table `tr_rev_*` trigger: every write goes through `commands/llm-routing.mjs`,
-- which appends `task_activities` rows in the same transaction so `global_revision`
-- advances atomically (same pattern as 0007 `intake_requests` and 0017).

CREATE TABLE llm_routing_bootstraps (
  id                   TEXT PRIMARY KEY CHECK (length(trim(id)) > 0),
  status               TEXT NOT NULL DEFAULT 'pending'
                       CHECK (CASE status
                         WHEN 'pending'   THEN 1
                         WHEN 'completed' THEN 1
                         WHEN 'failed'    THEN 1
                         WHEN 'canceled'  THEN 1
                         ELSE 0
                       END),
  lang                 TEXT NOT NULL DEFAULT 'en'
                       CHECK (CASE lang
                         WHEN 'en' THEN 1
                         WHEN 'zh' THEN 1
                         ELSE 0
                       END),
  created_by           TEXT NOT NULL,
  created_kind         TEXT NOT NULL,
  created_at           TEXT NOT NULL,
  settled_at           TEXT,
  settled_by           TEXT,
  settled_by_kind      TEXT,
  generated_rules_json TEXT NOT NULL DEFAULT '[]'
                       CHECK (json_valid(generated_rules_json) AND json_type(generated_rules_json) = 'array'),
  last_error           TEXT,
  CHECK (CASE
    WHEN status = 'pending'   THEN settled_at IS NULL AND settled_by IS NULL
                                   AND settled_by_kind IS NULL AND last_error IS NULL
    WHEN status = 'completed' THEN settled_at IS NOT NULL AND settled_by IS NOT NULL
                                   AND settled_by_kind IS NOT NULL AND last_error IS NULL
                                   AND json_array_length(generated_rules_json) >= 1
    WHEN status = 'failed'    THEN settled_at IS NOT NULL AND settled_by IS NOT NULL
                                   AND settled_by_kind IS NOT NULL
                                   AND length(trim(last_error)) > 0
    WHEN status = 'canceled'  THEN settled_at IS NOT NULL AND settled_by IS NOT NULL
                                   AND settled_by_kind IS NOT NULL AND last_error IS NULL
    ELSE 0
  END)
) STRICT;

-- Single-flight: at most one pending bootstrap request exists at a time.
CREATE UNIQUE INDEX IF NOT EXISTS ux_llm_routing_bootstrap_pending
  ON llm_routing_bootstraps((1))
  WHERE status = 'pending';

-- Queue read (`status = 'pending'` oldest-first) and latest-bootstrap lookup.
CREATE INDEX IF NOT EXISTS ix_llm_routing_bootstraps_status_created
  ON llm_routing_bootstraps(status, created_at);

CREATE INDEX IF NOT EXISTS ix_llm_routing_bootstraps_created
  ON llm_routing_bootstraps(created_at DESC);

-- Refuse creating a pending bootstrap when routing rules already exist.
CREATE TRIGGER IF NOT EXISTS tr_llm_routing_bootstrap_insert_empty
BEFORE INSERT ON llm_routing_bootstraps
WHEN NEW.status = 'pending'
  AND (SELECT COUNT(*) FROM llm_routing_rules) > 0
BEGIN
  SELECT RAISE(ABORT, 'ROUTING_RULES_NOT_EMPTY');
END;

-- CAS guard: refuse settling a pending bootstrap to `completed` if rules were
-- written concurrently before settlement.
CREATE TRIGGER IF NOT EXISTS tr_llm_routing_bootstrap_cas_empty
BEFORE UPDATE OF status ON llm_routing_bootstraps
WHEN OLD.status = 'pending' AND NEW.status = 'completed'
  AND (SELECT COUNT(*) FROM llm_routing_rules) > 0
BEGIN
  SELECT RAISE(ABORT, 'ROUTING_RULES_NOT_EMPTY');
END;
