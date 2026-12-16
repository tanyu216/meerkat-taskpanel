-- 0020 — Add optional `match_labels_json` pre-filter to `llm_routing_rules` (ADR 0055, TP-0816).
--
-- Extends `llm_routing_rules` so rules can match optional card labels alongside
-- `match_roles_json`, `match_kinds_json`, and natural-language `condition_prompt`.
-- Rebuilds the table using create-new / copy / drop-old / rename-new so the
-- table-level non-empty condition `CHECK` widens cleanly to four-way non-empty
-- while preserving all existing rows (`match_labels_json` defaults to `'[]'`)
-- and recreating `ix_llm_routing_rules_enabled_rank` and `tr_llm_routing_rules_limit`.
--
-- Triggers on `llm_routing_bootstraps` (0018) reference `llm_routing_rules` and
-- are dropped before the table swap and recreated verbatim afterwards so SQLite
-- schema validation succeeds during `ALTER TABLE ... RENAME TO`.

CREATE TABLE llm_routing_rules_new (
  id                TEXT PRIMARY KEY CHECK (length(trim(id)) > 0),
  rank              INTEGER NOT NULL UNIQUE CHECK (rank >= 0),
  enabled           INTEGER NOT NULL DEFAULT 1 CHECK (enabled IN (0, 1)),
  name              TEXT NOT NULL DEFAULT '' CHECK (length(name) <= 80),
  match_roles_json  TEXT NOT NULL DEFAULT '[]'
                    CHECK (json_valid(match_roles_json) AND json_type(match_roles_json) = 'array'),
  match_kinds_json  TEXT NOT NULL DEFAULT '[]'
                    CHECK (json_valid(match_kinds_json) AND json_type(match_kinds_json) = 'array'),
  match_labels_json TEXT NOT NULL DEFAULT '[]'
                    CHECK (json_valid(match_labels_json) AND json_type(match_labels_json) = 'array'),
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
    OR json_array_length(match_labels_json) > 0
  )
) STRICT;

INSERT INTO llm_routing_rules_new (
  id, rank, enabled, name, match_roles_json, match_kinds_json, match_labels_json,
  condition_prompt, target_actor_kind, target_model, created_at, updated_at
)
SELECT
  id, rank, enabled, name, match_roles_json, match_kinds_json, '[]',
  condition_prompt, target_actor_kind, target_model, created_at, updated_at
FROM llm_routing_rules;

-- Drop triggers on `llm_routing_bootstraps` (0018) that reference `llm_routing_rules`
-- before dropping and renaming the rebuilt table, then recreate them verbatim.

DROP TRIGGER IF EXISTS tr_llm_routing_bootstrap_insert_empty;
DROP TRIGGER IF EXISTS tr_llm_routing_bootstrap_cas_empty;

DROP TABLE llm_routing_rules;
ALTER TABLE llm_routing_rules_new RENAME TO llm_routing_rules;

CREATE INDEX IF NOT EXISTS ix_llm_routing_rules_enabled_rank
  ON llm_routing_rules(enabled, rank);

CREATE TRIGGER IF NOT EXISTS tr_llm_routing_rules_limit
BEFORE INSERT ON llm_routing_rules
WHEN (SELECT COUNT(*) FROM llm_routing_rules) >= 64
BEGIN
  SELECT RAISE(ABORT, 'VALIDATION_FAILED');
END;

CREATE TRIGGER IF NOT EXISTS tr_llm_routing_bootstrap_insert_empty
BEFORE INSERT ON llm_routing_bootstraps
WHEN NEW.status = 'pending'
  AND (SELECT COUNT(*) FROM llm_routing_rules) > 0
BEGIN
  SELECT RAISE(ABORT, 'ROUTING_RULES_NOT_EMPTY');
END;

CREATE TRIGGER IF NOT EXISTS tr_llm_routing_bootstrap_cas_empty
BEFORE UPDATE OF status ON llm_routing_bootstraps
WHEN OLD.status = 'pending' AND NEW.status = 'completed'
  AND (SELECT COUNT(*) FROM llm_routing_rules) > 0
BEGIN
  SELECT RAISE(ABORT, 'ROUTING_RULES_NOT_EMPTY');
END;
