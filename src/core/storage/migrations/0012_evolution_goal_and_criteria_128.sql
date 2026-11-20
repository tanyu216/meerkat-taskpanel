-- 0012 — the evolution brief's `aim` is renamed `goal`, and the criteria
-- ceiling moves from 20 to 128 (TP-0363, Phase 0 of the evolution decision-loop
-- programme).
--
-- ADR 0027 is still Proposed and only a handful of evolution rows exist, so the
-- rename is a stored-key rewrite rather than an alias: after this file the board
-- reads and writes `evolution_json.goal` only. The acceptance and report caps
-- that ride with the ceiling are code constants, not database constraints.
--
-- Order matters. The shape triggers created by 0009 read `$.aim` and cap the
-- list at 20, so they must be dropped BEFORE the row rewrite (an UPDATE with the
-- old trigger in place would reject the new key) and recreated afterwards.
--
--   * the rewrite is idempotent — it matches only a row that still carries
--     `$.aim`, copies the value to `$.goal` (keeping an existing `$.goal` if one
--     is already there), and removes `$.aim`;
--   * the two shape triggers are recreated with `$.goal` and `1..128`;
--   * the baseline trigger (`criteria ⊆ acceptance_json`) and the append-only
--     trigger do not name `aim`; both stay exactly as 0009 wrote them.

DROP TRIGGER IF EXISTS tr_tasks_evolution_shape_ins;
DROP TRIGGER IF EXISTS tr_tasks_evolution_shape_upd;

UPDATE tasks
   SET evolution_json = json_set(
         json_remove(evolution_json, '$.aim'),
         '$.goal',
         CASE
           WHEN json_type(evolution_json, '$.goal') IS NULL
             THEN json_extract(evolution_json, '$.aim')
           ELSE json_extract(evolution_json, '$.goal')
         END)
 WHERE kind = 'evolution'
   AND json_type(evolution_json, '$.aim') IS NOT NULL;

CREATE TRIGGER IF NOT EXISTS tr_tasks_evolution_shape_ins BEFORE INSERT ON tasks
BEGIN
  SELECT CASE
    WHEN NEW.kind <> 'evolution' AND NEW.evolution_json <> '{}'
      THEN RAISE(ABORT, 'only an evolution card carries an evolution brief')
    WHEN NEW.kind = 'evolution' AND (
         json_type(NEW.evolution_json, '$.goal') IS NOT 'text'
      OR length(trim(json_extract(NEW.evolution_json, '$.goal'))) = 0)
      THEN RAISE(ABORT, 'an evolution needs a non-empty goal')
    WHEN NEW.kind = 'evolution' AND (
         json_type(NEW.evolution_json, '$.criteria') IS NOT 'array'
      OR json_array_length(NEW.evolution_json, '$.criteria') < 1
      OR json_array_length(NEW.evolution_json, '$.criteria') > 128)
      THEN RAISE(ABORT, 'an evolution needs between 1 and 128 criteria')
    WHEN NEW.kind = 'evolution' AND EXISTS (
         SELECT 1 FROM json_each(NEW.evolution_json, '$.criteria') c
          WHERE c.type <> 'text' OR length(trim(c.value)) = 0)
      THEN RAISE(ABORT, 'every evolution criterion must be a non-empty string')
    WHEN NEW.kind = 'evolution' AND (
         json_type(NEW.evolution_json, '$.evaluation') IS NOT 'object'
      OR EXISTS (
         SELECT 1 FROM json_each(NEW.evolution_json, '$.criteria') c
          WHERE NOT EXISTS (
            SELECT 1 FROM json_each(NEW.evolution_json, '$.evaluation') e
             WHERE e.key = c.value)))
      THEN RAISE(ABORT, 'every evolution criterion needs an evaluation')
    WHEN NEW.kind = 'evolution' AND (
         json_type(NEW.evolution_json, '$.slice_rounds') IS NOT 'integer'
      OR json_extract(NEW.evolution_json, '$.slice_rounds') NOT BETWEEN 1 AND 12)
      THEN RAISE(ABORT, 'slice_rounds must be an integer between 1 and 12')
    WHEN NEW.kind = 'evolution' AND (
         json_type(NEW.evolution_json, '$.max_rounds') IS NOT 'integer'
      OR json_extract(NEW.evolution_json, '$.max_rounds') NOT BETWEEN 1 AND 64)
      THEN RAISE(ABORT, 'max_rounds must be an integer between 1 and 64')
    ELSE NULL
  END;
END;

CREATE TRIGGER IF NOT EXISTS tr_tasks_evolution_shape_upd
BEFORE UPDATE OF evolution_json, kind ON tasks
BEGIN
  SELECT CASE
    WHEN NEW.kind <> 'evolution' AND NEW.evolution_json <> '{}'
      THEN RAISE(ABORT, 'only an evolution card carries an evolution brief')
    WHEN NEW.kind = 'evolution' AND (
         json_type(NEW.evolution_json, '$.goal') IS NOT 'text'
      OR length(trim(json_extract(NEW.evolution_json, '$.goal'))) = 0)
      THEN RAISE(ABORT, 'an evolution needs a non-empty goal')
    WHEN NEW.kind = 'evolution' AND (
         json_type(NEW.evolution_json, '$.criteria') IS NOT 'array'
      OR json_array_length(NEW.evolution_json, '$.criteria') < 1
      OR json_array_length(NEW.evolution_json, '$.criteria') > 128)
      THEN RAISE(ABORT, 'an evolution needs between 1 and 128 criteria')
    WHEN NEW.kind = 'evolution' AND EXISTS (
         SELECT 1 FROM json_each(NEW.evolution_json, '$.criteria') c
          WHERE c.type <> 'text' OR length(trim(c.value)) = 0)
      THEN RAISE(ABORT, 'every evolution criterion must be a non-empty string')
    WHEN NEW.kind = 'evolution' AND (
         json_type(NEW.evolution_json, '$.evaluation') IS NOT 'object'
      OR EXISTS (
         SELECT 1 FROM json_each(NEW.evolution_json, '$.criteria') c
          WHERE NOT EXISTS (
            SELECT 1 FROM json_each(NEW.evolution_json, '$.evaluation') e
             WHERE e.key = c.value)))
      THEN RAISE(ABORT, 'every evolution criterion needs an evaluation')
    WHEN NEW.kind = 'evolution' AND (
         json_type(NEW.evolution_json, '$.slice_rounds') IS NOT 'integer'
      OR json_extract(NEW.evolution_json, '$.slice_rounds') NOT BETWEEN 1 AND 12)
      THEN RAISE(ABORT, 'slice_rounds must be an integer between 1 and 12')
    WHEN NEW.kind = 'evolution' AND (
         json_type(NEW.evolution_json, '$.max_rounds') IS NOT 'integer'
      OR json_extract(NEW.evolution_json, '$.max_rounds') NOT BETWEEN 1 AND 64)
      THEN RAISE(ABORT, 'max_rounds must be an integer between 1 and 64')
    ELSE NULL
  END;
END;
