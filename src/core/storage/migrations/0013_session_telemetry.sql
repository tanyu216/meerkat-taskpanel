-- 0013 — session telemetry on `agent_sessions` (TP-0416, P1 of the
-- session-telemetry plan).
--
-- The session row is the board's record of one lane, keyed `(task, seg, owner)`
-- and stable across delivery rounds. The telemetry it carries is the snapshot of
-- what the runtime reported for that lane's **current native conversation**, so
-- it is 1:1 with the row and shares its lifecycle: columns here, not a second
-- table (plan §5.1–§5.4, decision D4).
--
-- Everything is optional. A row written before this migration, a manual/human
-- row and a row whose runtime reported nothing carry no telemetry and the drawer
-- hides the strip; the two list columns default to an empty array so a reader
-- never has to tell "no models" from "not a list".
--
-- The counters are non-negative: `CHECK (x >= 0)` accepts NULL, so an unknown
-- value stays unknown instead of being confused with a real zero. `token_source`
-- is deliberately NOT a SQL CHECK — it is a closed set in
-- `src/core/domain/session-telemetry.mjs`, and an ALTER-added
-- `CHECK (... IN (...))` is invisible to `contract/sql-parity` while adding it to
-- `SQL_ENUM_SETS` would fail that test's SQL side. The command layer validates
-- it; `test/core/storage/migrations.test.mjs` pins the numeric CHECKs with raw
-- SQL (plan §5.3, risk R12).
--
-- `usage_session` is the native conversation id the values belong to. It starts
-- NULL: a fresh Claude session has no id until its first `init`. A changed id
-- resets the conversation-scoped values in the repository — the one path allowed
-- to write an empty value over a known one.

ALTER TABLE agent_sessions ADD COLUMN usage_session      TEXT;
ALTER TABLE agent_sessions ADD COLUMN model              TEXT;
ALTER TABLE agent_sessions ADD COLUMN models_json        TEXT NOT NULL DEFAULT '[]';
ALTER TABLE agent_sessions ADD COLUMN role_skill         TEXT;
ALTER TABLE agent_sessions ADD COLUMN role_skill_source  TEXT;
ALTER TABLE agent_sessions ADD COLUMN skills_json        TEXT NOT NULL DEFAULT '[]';
ALTER TABLE agent_sessions ADD COLUMN tokens_input       INTEGER CHECK (tokens_input       >= 0);
ALTER TABLE agent_sessions ADD COLUMN tokens_output      INTEGER CHECK (tokens_output      >= 0);
ALTER TABLE agent_sessions ADD COLUMN tokens_cache_read  INTEGER CHECK (tokens_cache_read  >= 0);
ALTER TABLE agent_sessions ADD COLUMN tokens_cache_write INTEGER CHECK (tokens_cache_write >= 0);
ALTER TABLE agent_sessions ADD COLUMN cost_usd           REAL    CHECK (cost_usd           >= 0);
ALTER TABLE agent_sessions ADD COLUMN started_at         TEXT;
ALTER TABLE agent_sessions ADD COLUMN active_ms          INTEGER CHECK (active_ms          >= 0);
ALTER TABLE agent_sessions ADD COLUMN last_turn_ms       INTEGER CHECK (last_turn_ms       >= 0);
ALTER TABLE agent_sessions ADD COLUMN turns              INTEGER CHECK (turns              >= 0);
ALTER TABLE agent_sessions ADD COLUMN token_source       TEXT;
ALTER TABLE agent_sessions ADD COLUMN runtime_version    TEXT;
