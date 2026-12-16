-- 0017 — LLM routing rules, per-platform model catalog, and session routing provenance (ADR 0055, TP-0748).
--
-- `board.sqlite` is the single durable source of truth for:
--   1. `agent_kind_models` — per-platform available model snapshots probed by the supervisor
--      and synced idempotently through `taskctl llm models sync`;
--   2. `llm_routing_rules` — ordered routing rules (`rank` 0..N-1, capped at 64 by trigger)
--      combining optional `Role`/`Kind` pre-filters and natural-language `condition_prompt`;
--   3. `agent_sessions` routing provenance columns (`requested_model`, `routing_rule_id`,
--      `routing_reason`), keeping `model` / `models_json` strictly runtime-reported telemetry.
--
-- Security and integrity invariants enforced in SQLite for every writer:
--   * model identifiers (`agent_kind_models.model_id`, `llm_routing_rules.target_model`,
--     `agent_sessions.requested_model`) are 1..128 chars and never start with `-`
--     (CLI argument injection defense at the storage boundary);
--   * every rule carries at least one non-empty condition (`condition_prompt`,
--     `match_roles_json`, or `match_kinds_json`);
--   * `tr_llm_routing_rules_limit` refuses inserts past 64 rows with `VALIDATION_FAILED`.
--
-- No per-table `tr_rev_*` trigger: writes go through `commands/llm-routing.mjs`, which
-- appends one `task_activities` row (`llm_routing.updated`) in the same transaction so
-- `global_revision` advances once per change (same pattern as `intake_requests` in 0007).
--
-- String-valued closed checks use `CASE` rather than `IN (...)` so platform names and
-- model-source words stay out of `SQL_ENUM_SETS` / `business-strings`; `test/contract/llm-routing.test.mjs`
-- verifies the SQL `CASE` literals against `LLM_MODEL_ACTOR_KINDS`, `LLM_MODEL_SOURCES`, and
-- `LLM_ROUTING_TARGET_KINDS` in both directions.

CREATE TABLE agent_kind_models (
  actor_kind   TEXT NOT NULL
               CHECK (CASE actor_kind
                 WHEN 'claude'      THEN 1
                 WHEN 'codex'       THEN 1
                 WHEN 'pi'          THEN 1
                 WHEN 'antigravity' THEN 1
                 ELSE 0
               END),
  model_id     TEXT NOT NULL
               CHECK (length(model_id) BETWEEN 1 AND 128 AND model_id NOT LIKE '-%'),
  display_name TEXT NOT NULL DEFAULT '' CHECK (length(display_name) <= 128),
  is_default   INTEGER NOT NULL DEFAULT 0 CHECK (is_default IN (0, 1)),
  source       TEXT NOT NULL
               CHECK (CASE source
                 WHEN 'cli_probe' THEN 1
                 WHEN 'config'    THEN 1
                 WHEN 'builtin'   THEN 1
                 WHEN 'observed'  THEN 1
                 ELSE 0
               END),
  available    INTEGER NOT NULL DEFAULT 1 CHECK (available IN (0, 1)),
  updated_at   TEXT NOT NULL,
  PRIMARY KEY (actor_kind, model_id)
) STRICT;

CREATE INDEX IF NOT EXISTS ix_agent_kind_models_kind
  ON agent_kind_models(actor_kind, available, is_default DESC, model_id);

CREATE TABLE llm_routing_rules (
  id                TEXT PRIMARY KEY CHECK (length(trim(id)) > 0),
  rank              INTEGER NOT NULL UNIQUE CHECK (rank >= 0),
  enabled           INTEGER NOT NULL DEFAULT 1 CHECK (enabled IN (0, 1)),
  name              TEXT NOT NULL DEFAULT '' CHECK (length(name) <= 80),
  match_roles_json  TEXT NOT NULL DEFAULT '[]'
                    CHECK (json_valid(match_roles_json) AND json_type(match_roles_json) = 'array'),
  match_kinds_json  TEXT NOT NULL DEFAULT '[]'
                    CHECK (json_valid(match_kinds_json) AND json_type(match_kinds_json) = 'array'),
  condition_prompt  TEXT NOT NULL DEFAULT '' CHECK (length(condition_prompt) <= 1000),
  target_actor_kind TEXT NOT NULL DEFAULT 'auto'
                    CHECK (CASE target_actor_kind
                      WHEN 'auto'        THEN 1
                      WHEN 'claude'      THEN 1
                      WHEN 'codex'       THEN 1
                      WHEN 'pi'          THEN 1
                      WHEN 'antigravity' THEN 1
                      ELSE 0
                    END),
  target_model      TEXT NOT NULL
                    CHECK (length(target_model) BETWEEN 1 AND 128 AND target_model NOT LIKE '-%'),
  created_at        TEXT NOT NULL,
  updated_at        TEXT NOT NULL,
  CHECK (
    length(trim(condition_prompt, ' ' || char(9) || char(10) || char(13))) > 0
    OR json_array_length(match_roles_json) > 0
    OR json_array_length(match_kinds_json) > 0
  )
) STRICT;

CREATE INDEX IF NOT EXISTS ix_llm_routing_rules_enabled_rank
  ON llm_routing_rules(enabled, rank);

CREATE TRIGGER IF NOT EXISTS tr_llm_routing_rules_limit
BEFORE INSERT ON llm_routing_rules
WHEN (SELECT COUNT(*) FROM llm_routing_rules) >= 64
BEGIN
  SELECT RAISE(ABORT, 'VALIDATION_FAILED');
END;

ALTER TABLE agent_sessions ADD COLUMN requested_model TEXT
  CHECK (requested_model IS NULL OR (length(requested_model) BETWEEN 1 AND 128 AND requested_model NOT LIKE '-%'));
ALTER TABLE agent_sessions ADD COLUMN routing_rule_id TEXT;
ALTER TABLE agent_sessions ADD COLUMN routing_reason  TEXT;
