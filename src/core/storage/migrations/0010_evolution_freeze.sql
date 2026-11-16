-- 0010_evolution_freeze.sql
--
-- ADR 0027 §5.1 — an evolution is a proposal until a person freezes its
-- criteria. An intake draft lands in `backlog` with no `frozen_at`; the service
-- stamps `frozen_by`/`frozen_at` only after a human `confirm` (or a person
-- freezes directly). This migration is the machine guarantee that no writer can
-- execute an unfrozen draft: only `backlog` (the draft state) and `canceled`
-- (abandonment) may carry a brief with no freeze stamp.
--
-- The freeze itself is an ordinary `tasks.evolution_json` update, so the
-- status-changing trigger and the brief-update trigger are separate events:
--
--   * `tr_tasks_evolution_frozen_ins`  — a card is born executable only if frozen;
--   * `tr_tasks_evolution_frozen_move` — a move out of `backlog` needs the stamp;
--   * `tr_tasks_evolution_frozen_upd`  — the stamp cannot be cleared afterwards.
--
-- The service refuses each of these first with a sentence that names the
-- missing step (`commands/tasks.mjs`); the triggers are the writers' backstop.

CREATE TRIGGER IF NOT EXISTS tr_tasks_evolution_frozen_ins BEFORE INSERT ON tasks
WHEN NEW.kind = 'evolution'
 AND NEW.status NOT IN ('backlog','canceled')
 AND (
       json_type(NEW.evolution_json, '$.frozen_at') IS NOT 'text'
    OR length(trim(json_extract(NEW.evolution_json, '$.frozen_at'))) = 0
     )
BEGIN
  SELECT RAISE(ABORT, 'an evolution cannot leave backlog before its criteria are frozen');
END;

CREATE TRIGGER IF NOT EXISTS tr_tasks_evolution_frozen_move BEFORE UPDATE OF status ON tasks
WHEN NEW.kind = 'evolution'
 AND NEW.status <> OLD.status
 AND NEW.status NOT IN ('backlog','canceled')
 AND (
       json_type(NEW.evolution_json, '$.frozen_at') IS NOT 'text'
    OR length(trim(json_extract(NEW.evolution_json, '$.frozen_at'))) = 0
     )
BEGIN
  SELECT RAISE(ABORT, 'an evolution cannot leave backlog before its criteria are frozen');
END;

CREATE TRIGGER IF NOT EXISTS tr_tasks_evolution_frozen_upd
BEFORE UPDATE OF evolution_json, kind ON tasks
WHEN NEW.kind = 'evolution'
 AND NEW.status NOT IN ('backlog','canceled')
 AND (
       json_type(NEW.evolution_json, '$.frozen_at') IS NOT 'text'
    OR length(trim(json_extract(NEW.evolution_json, '$.frozen_at'))) = 0
     )
BEGIN
  SELECT RAISE(ABORT, 'an evolution cannot leave backlog before its criteria are frozen');
END;
