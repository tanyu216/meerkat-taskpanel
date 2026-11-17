-- 0011 — the evolution container's shared guards (ADR 0027, P2).
--
-- 0009 made `evolution` a stored kind and stated the parent matrix; this file
-- makes the three container guards that still read "epic" cover both container
-- kinds. Nothing is rebuilt — `tasks.kind` already admits `evolution`, so these
-- are body replacements, and every other trigger is left exactly as 0009 wrote
-- it:
--
--   * `tr_reports_rollup_valid` — a rollup report may belong to an evolution.
--   * `tr_tasks_epic_rollup_done` — the done gate needs a current-round rollup
--     for an evolution too (its own `acceptance_json` is the frozen criteria,
--     but the evidence is the rollup).
--   * `tr_rel_parent_guard` — an evolution that is `in_review` or terminal
--     refuses a new child (review in flight with a new card would deadlock on
--     `CHILDREN_OPEN`; the next increment is its own round). **An epic keeps
--     today's behaviour**: an `in_review` epic may take a new child and be
--     reworked back to `in_progress` before it rolls up again.
--
-- Deliberately absent: no `tr_deliver_gate` change (0009 already lists the
-- container kinds on the `todo → in_review` edge) and no change to
-- `tr_tasks_children_terminal` (it never read `kind`).

DROP TRIGGER IF EXISTS tr_reports_rollup_valid;

CREATE TRIGGER IF NOT EXISTS tr_reports_rollup_valid
BEFORE INSERT ON task_reports
WHEN NEW.is_rollup = 1
 AND NOT EXISTS (
   SELECT 1 FROM tasks WHERE id = NEW.task_id AND kind IN ('epic','evolution')
 )
BEGIN
  SELECT RAISE(ABORT, 'ROLLUP_INVALID');
END;

DROP TRIGGER IF EXISTS tr_tasks_epic_rollup_done;

CREATE TRIGGER IF NOT EXISTS tr_tasks_epic_rollup_done
BEFORE UPDATE OF status ON tasks
WHEN NEW.status = 'done'
 AND NEW.kind IN ('epic','evolution')
 -- The legal done sources: the ordinary acceptance exit, or the `off` direct
 -- edge. Anything else is the transition trigger's refusal, not this one.
 AND (OLD.status = 'in_review'
      OR (OLD.status = 'in_progress' AND NEW.acceptance_mode = 'off'))
 AND NOT EXISTS (
   SELECT 1 FROM task_reports r
    WHERE r.task_id = NEW.id
      AND r.round = NEW.delivery_round
      AND r.is_rollup = 1
 )
BEGIN
  SELECT RAISE(ABORT, 'ROLLUP_REQUIRED');
END;

DROP TRIGGER IF EXISTS tr_rel_parent_guard;

CREATE TRIGGER IF NOT EXISTS tr_rel_parent_guard BEFORE INSERT ON task_relations
WHEN NEW.relation_type = 'parent'
 AND NEW.source_task_id <> NEW.target_task_id
 AND (SELECT project_id FROM tasks WHERE id = NEW.source_task_id)
     IS (SELECT project_id FROM tasks WHERE id = NEW.target_task_id)
BEGIN
  SELECT CASE
    -- ADR 0027 — only an evolution closes its increment. `epic` stays open so
    -- an in_review epic may gain a child and be reworked before its rollup.
    WHEN (SELECT kind FROM tasks WHERE id = NEW.source_task_id) = 'evolution'
     AND (SELECT status FROM tasks WHERE id = NEW.source_task_id)
         IN ('in_review','done','canceled')
    THEN RAISE(ABORT, 'INVALID_TRANSITION')
    WHEN EXISTS (
      WITH RECURSIVE anc(id, depth) AS (
        SELECT NEW.source_task_id, 0
        UNION ALL
        SELECT r.source_task_id, anc.depth + 1
          FROM task_relations r JOIN anc ON r.target_task_id = anc.id
         WHERE r.relation_type = 'parent' AND anc.depth < 64
      )
      SELECT 1 FROM anc WHERE anc.id = NEW.target_task_id
    ) THEN RAISE(ABORT, 'RELATION_CYCLE')
    -- depth of the new child = max(anc.depth) + 2 (the child, plus the parent);
    -- the chain may not exceed 8 nodes.
    WHEN EXISTS (
      WITH RECURSIVE anc(id, depth) AS (
        SELECT NEW.source_task_id, 0
        UNION ALL
        SELECT r.source_task_id, anc.depth + 1
          FROM task_relations r JOIN anc ON r.target_task_id = anc.id
         WHERE r.relation_type = 'parent' AND anc.depth < 64
      )
      SELECT 1 FROM anc WHERE anc.depth > 6
    ) THEN RAISE(ABORT, 'CHAIN_TOO_LONG')
    WHEN (SELECT COUNT(*) FROM task_relations
           WHERE relation_type = 'parent' AND source_task_id = NEW.source_task_id) >= 32
    THEN RAISE(ABORT, 'FANIN_TOO_HIGH')
    ELSE NULL
  END;
END;
