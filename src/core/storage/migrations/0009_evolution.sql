-- 0009 — the evolution container: a fourth card kind, its brief, and its shape.
--
-- ADR 0027 makes `evolution` a stored kind (`task | epic | review | evolution`)
-- and adds `tasks.evolution_json`, the card's frozen brief:
--
--   { aim, criteria[], evaluation{}, slice_rounds, max_rounds, frozen_by, frozen_at }
--
-- `acceptance_json` stays the coverage authority; `criteria` is the frozen key
-- list, and the service writes one string to both places. Non-evolution cards
-- carry `'{}'`.
--
-- SQLite cannot widen a `CHECK` in place, so `tasks` is rebuilt with the
-- documented create-new / copy / drop-old / rename-new procedure. Every index and
-- trigger attached to `tasks` is recreated below (0004's set, with 0005/0006's
-- transition edges and 0008's fan-in already folded in), plus the triggers on
-- neighbouring tables whose bodies read `tasks`.
--
-- The guards this file adds, and the acceptance item each serves:
--
--   * `tr_tasks_evolution_shape_*` — kind='evolution' carries a well-formed
--     brief; every other kind carries `'{}'`.
--   * `tr_tasks_evolution_baseline_*` — every criterion is in `acceptance_json`.
--   * `tr_tasks_evolution_criteria_append_only` — after `frozen_at`, the criteria
--     list only grows; editing a criterion is appending a new one.
--   * `tr_tasks_evolution_cancel_guard` — an evolution with a non-terminal child
--     cannot be `canceled` (cancel is abandonment, never achievement, and it does
--     not cascade).
--   * `tr_tasks_evolution_child_kind` — a task already under an evolution cannot
--     be upgraded to an epic.
--   * `tr_rel_parent_container` — the direction matrix: `epic → task|evolution`,
--     `evolution → task`; a `task` is never a parent.
--   * `tr_deliver_gate` — the container's `todo → in_review` delivery edge needs
--     a current-round report, exactly as the epic's does.
--   * `tr_tasks_kind_downgrade` — a container with children cannot be demoted.
--
-- Deliberately absent: no evolution-specific `acceptance_mode` or `awaiting`
-- rule (both follow the standard state machine), and no rollup trigger (the
-- container's rollup is the container-behaviour card's).

-- @foreign-keys: off

-- ------------------------------------- dependent triggers on neighbouring tables
-- Their bodies read `tasks`, so they would keep the drop from resolving. They
-- are recreated at the end of this file.

DROP TRIGGER IF EXISTS tr_dict_actors_delete;
DROP TRIGGER IF EXISTS tr_rel_block_chain;
DROP TRIGGER IF EXISTS tr_rel_block_cycle;
DROP TRIGGER IF EXISTS tr_rel_cross_project;
DROP TRIGGER IF EXISTS tr_rel_parent_block_pair;
DROP TRIGGER IF EXISTS tr_rel_parent_container;
DROP TRIGGER IF EXISTS tr_rel_parent_epic;
DROP TRIGGER IF EXISTS tr_rel_parent_guard;
DROP TRIGGER IF EXISTS tr_reports_rollup_valid;
DROP TRIGGER IF EXISTS tr_rel_review_no_parent;

-- ------------------------------------------------------------------- tasks
-- Same table, one new kind, one new column and the evolution shape rules. The
-- self-FK names the final table (`tasks`), because FK clauses are not rewritten
-- while the pragma is off.

CREATE TABLE tasks_new (
  id                      TEXT PRIMARY KEY,
  identifier              TEXT NOT NULL,
  project_id              TEXT NOT NULL REFERENCES projects(id),
  title                   TEXT NOT NULL,
  description             TEXT NOT NULL DEFAULT '',
  status                  TEXT NOT NULL CHECK (status IN ('backlog','todo','in_progress','in_review','blocked','done','canceled','awaiting')),
  priority                TEXT NOT NULL DEFAULT 'medium' CHECK (priority IN ('low','medium','high','urgent')),
  kind                    TEXT NOT NULL DEFAULT 'task' CHECK (kind IN ('task','epic','review','evolution')),
  labels                  TEXT NOT NULL DEFAULT '[]',
  sort_order              INTEGER NOT NULL DEFAULT 0,
  assignee_id             TEXT REFERENCES actors(id),
  reporter_id             TEXT REFERENCES actors(id),
  agent_session           TEXT,
  thread_id               TEXT,
  thread_source           TEXT,
  claimed_by              TEXT REFERENCES actors(id),
  claimed_at              TEXT,
  heartbeat_at            TEXT,
  blocked_at              TEXT,
  status_changed_at       TEXT NOT NULL DEFAULT '',
  archived_at             TEXT,
  source_path             TEXT,
  source_hash             TEXT,
  version                 INTEGER NOT NULL DEFAULT 1 CHECK (version >= 1),
  created_at              TEXT NOT NULL,
  updated_at              TEXT NOT NULL,
  report_latest_id        INTEGER,
  delivery_round          INTEGER NOT NULL DEFAULT 1,
  meta_json               TEXT NOT NULL DEFAULT '{}',
  report_waiver_round     INTEGER,
  report_waiver_reason    TEXT,
  report_waived_at        TEXT,
  idem                    TEXT,
  awaiting_reason         TEXT CHECK (awaiting_reason IN ('E1','E2','E3','E4','E5')),
  blocked_reason          TEXT CHECK (blocked_reason IN ('clarify','decision','dependency','out_of_bounds','defect','external','resource','unknown')),
  assignee_kind           TEXT,
  reporter_kind           TEXT,
  claimed_kind            TEXT,
  review_of_id            TEXT REFERENCES tasks(id),
  review_round            INTEGER CHECK (review_round IS NULL OR review_round > 0),
  acceptance_json         TEXT NOT NULL DEFAULT '[]'
    CHECK (json_valid(acceptance_json) AND json_type(acceptance_json) = 'array'),
  acceptance_revision     INTEGER NOT NULL DEFAULT 0
    CHECK (acceptance_revision >= 0),
  acceptance_mode         TEXT NOT NULL DEFAULT 'auto'
    CHECK (acceptance_mode IN ('off','auto','human')),
  -- ADR 0027 — the evolution brief. The column is an object on every row; the
  -- shape trigger makes `'{}'` the only legal value outside `kind='evolution'`.
  evolution_json          TEXT NOT NULL DEFAULT '{}'
    CHECK (json_valid(evolution_json) AND json_type(evolution_json) = 'object'),
  -- A backlog task is never claimed (0001's table CHECK, preserved verbatim).
  CHECK (claimed_by IS NULL OR status <> 'backlog'),
  -- The review kind and its identity are one fact, in both directions: a row
  -- with the marker is a review, and a review always has a marker.
  CHECK ((kind = 'review') = (review_of_id IS NOT NULL))
) STRICT;

INSERT INTO tasks_new (
  id, identifier, project_id, title, description, status, priority, kind, labels,
  sort_order, assignee_id, reporter_id, agent_session, thread_id, thread_source,
  claimed_by, claimed_at, heartbeat_at, blocked_at, status_changed_at, archived_at,
  source_path, source_hash, version, created_at, updated_at, report_latest_id,
  delivery_round, meta_json, report_waiver_round, report_waiver_reason,
  report_waived_at, idem, awaiting_reason, blocked_reason, assignee_kind,
  reporter_kind, claimed_kind, review_of_id, review_round, acceptance_json,
  acceptance_revision, acceptance_mode
)
SELECT
  t.id, t.identifier, t.project_id, t.title, t.description, t.status, t.priority,
  t.kind, t.labels, t.sort_order, t.assignee_id, t.reporter_id, t.agent_session,
  t.thread_id, t.thread_source, t.claimed_by, t.claimed_at, t.heartbeat_at,
  t.blocked_at, t.status_changed_at, t.archived_at, t.source_path, t.source_hash,
  t.version, t.created_at, t.updated_at, t.report_latest_id, t.delivery_round,
  t.meta_json, t.report_waiver_round, t.report_waiver_reason, t.report_waived_at,
  t.idem, t.awaiting_reason, t.blocked_reason, t.assignee_kind, t.reporter_kind,
  t.claimed_kind, t.review_of_id, t.review_round, t.acceptance_json,
  t.acceptance_revision, t.acceptance_mode
FROM tasks t;

DROP TABLE tasks;
ALTER TABLE tasks_new RENAME TO tasks;

-- --------------------------------------------------------------- task indexes
CREATE INDEX IF NOT EXISTS ix_tasks_assignee ON tasks(project_id, assignee_id);

CREATE INDEX IF NOT EXISTS ix_tasks_board ON tasks(project_id, status, sort_order);

CREATE INDEX IF NOT EXISTS ix_tasks_heartbeat ON tasks(status, heartbeat_at);

CREATE INDEX IF NOT EXISTS ix_tasks_review_of ON tasks(review_of_id) WHERE review_of_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS ix_tasks_source ON tasks(project_id, source_path) WHERE source_path IS NOT NULL;

CREATE UNIQUE INDEX IF NOT EXISTS ux_tasks_idem_active
  ON tasks(idem)
  WHERE idem IS NOT NULL AND status NOT IN ('done','canceled');

CREATE UNIQUE INDEX IF NOT EXISTS ux_tasks_identifier ON tasks(project_id, identifier);

CREATE UNIQUE INDEX IF NOT EXISTS ux_tasks_source ON tasks(project_id, source_path) WHERE source_path IS NOT NULL;

-- -------------------------------------------------------------- task triggers
CREATE TRIGGER IF NOT EXISTS tr_deliver_gate BEFORE UPDATE OF status ON tasks
WHEN NEW.status = 'in_review'
 AND (OLD.status IN ('in_progress','blocked')
      -- 0024 / ADR 0027 — the container overlay delivers from `todo`.
      OR (OLD.status = 'todo' AND NEW.kind IN ('epic','evolution')))
 AND (NEW.report_latest_id IS NULL
      OR (SELECT task_id FROM task_reports WHERE id = NEW.report_latest_id) IS NEW.id)
 AND NOT EXISTS (
   SELECT 1 FROM task_reports
   WHERE task_id = NEW.id AND round = NEW.delivery_round
 )
 AND NOT (
   NEW.report_waiver_round IS NEW.delivery_round
   AND NEW.report_waiver_reason IS NOT NULL
   AND length(trim(NEW.report_waiver_reason)) >= 8
 )
BEGIN
  SELECT RAISE(ABORT, 'REPORT_REQUIRED');
END;

CREATE TRIGGER IF NOT EXISTS tr_deliver_gate_done BEFORE UPDATE OF status ON tasks
WHEN NEW.status = 'done'
 AND OLD.status = 'in_progress'
 AND NEW.acceptance_mode = 'off'
 AND NEW.acceptance_json NOT IN ('[]','')
 AND NOT EXISTS (
   SELECT 1 FROM task_reports
    WHERE task_id = NEW.id AND round = NEW.delivery_round
 )
BEGIN
  SELECT RAISE(ABORT, 'REPORT_REQUIRED');
END;

CREATE TRIGGER IF NOT EXISTS tr_latest_report_belongs BEFORE UPDATE OF report_latest_id ON tasks
WHEN NEW.report_latest_id IS NOT NULL
 AND (SELECT task_id FROM task_reports WHERE id = NEW.report_latest_id) IS NOT NEW.id
BEGIN
  SELECT RAISE(ABORT, 'REPORT_TASK_MISMATCH');
END;

CREATE TRIGGER IF NOT EXISTS tr_rev_tasks_del AFTER DELETE ON tasks
BEGIN UPDATE global_revision SET revision = revision + 1 WHERE singleton = 1; END;

CREATE TRIGGER IF NOT EXISTS tr_rev_tasks_ins AFTER INSERT ON tasks
BEGIN UPDATE global_revision SET revision = revision + 1 WHERE singleton = 1; END;

-- `auto` and `human` both owe a current-round review. The loop's `auto` close
-- moves the original first and closes the review last, so an `in_review`
-- review must be admitted there; a `human` close happens after the loop has
-- recorded the verdict and closed the review, so it requires `done`.
CREATE TRIGGER IF NOT EXISTS tr_tasks_acceptance_review_done
BEFORE UPDATE OF status ON tasks
WHEN NEW.status = 'done'
 AND OLD.status = 'in_review'
 AND NEW.acceptance_mode IN ('auto','human')
 AND NEW.review_of_id IS NULL
 AND NOT EXISTS (
   SELECT 1 FROM tasks review
    WHERE review.review_of_id = NEW.id
      AND (review.review_round IS NULL OR review.review_round = NEW.delivery_round)
      AND (
        (NEW.acceptance_mode = 'auto' AND review.status IN ('in_review','done'))
        OR (NEW.acceptance_mode = 'human' AND review.status = 'done')
      )
 )
BEGIN
  SELECT RAISE(ABORT, 'REVIEW_REQUIRED');
END;

CREATE TRIGGER IF NOT EXISTS tr_tasks_acceptance_prune_audited
BEFORE UPDATE OF acceptance_json ON tasks
WHEN NEW.acceptance_json IS NOT OLD.acceptance_json
 AND EXISTS (
   SELECT 1
   FROM json_each(OLD.acceptance_json) o
   WHERE o.value NOT IN (SELECT value FROM json_each(NEW.acceptance_json))
 )
 AND NOT EXISTS (
   SELECT 1
   FROM task_activities a
   WHERE a.task_id = NEW.id
     AND a.event = 'acceptance_pruned'
     AND length(trim(json_extract(a.changes_json, '$.reason'))) >= 8
 )
BEGIN
  SELECT RAISE(ABORT, 'ACCEPTANCE_SNAPSHOT_IMMUTABLE');
END;

CREATE TRIGGER IF NOT EXISTS tr_tasks_acceptance_revision
BEFORE UPDATE OF acceptance_json ON tasks
WHEN NEW.acceptance_json IS NOT OLD.acceptance_json
 AND NEW.acceptance_revision IS NOT OLD.acceptance_revision + 1
BEGIN
  SELECT RAISE(ABORT, 'ACCEPTANCE_SNAPSHOT_IMMUTABLE');
END;

CREATE TRIGGER IF NOT EXISTS tr_tasks_archive_terminal BEFORE UPDATE OF archived_at ON tasks
WHEN NEW.archived_at IS NOT NULL AND NEW.status NOT IN ('done','canceled')
BEGIN
  SELECT RAISE(ABORT, 'ARCHIVE_NOT_TERMINAL');
END;

CREATE TRIGGER IF NOT EXISTS tr_tasks_children_terminal
BEFORE UPDATE OF status ON tasks
WHEN NEW.status IN ('in_review', 'done')
 AND NEW.status <> OLD.status
 AND EXISTS (
   SELECT 1
     FROM task_relations r
     JOIN tasks child ON child.id = r.target_task_id
    WHERE r.relation_type = 'parent'
      AND r.source_task_id = NEW.id
      AND child.status NOT IN ('done', 'canceled')
 )
BEGIN
  SELECT RAISE(ABORT, 'CHILDREN_OPEN');
END;

CREATE TRIGGER IF NOT EXISTS tr_tasks_epic_rollup_done
BEFORE UPDATE OF status ON tasks
WHEN NEW.status = 'done'
 AND NEW.kind = 'epic'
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

-- ADR 0027 — any container with children resists a demotion. `epic` is the
-- historical case; `evolution` joins it so a raw writer cannot orphan a
-- `evolution → task` edge either.
CREATE TRIGGER IF NOT EXISTS tr_tasks_kind_downgrade BEFORE UPDATE OF kind ON tasks
WHEN OLD.kind IN ('epic','evolution')
 AND NEW.kind <> OLD.kind
 AND EXISTS (
       SELECT 1 FROM task_relations
        WHERE relation_type = 'parent' AND source_task_id = OLD.id
     )
BEGIN
  SELECT RAISE(ABORT, 'a container with children cannot be downgraded');
END;

CREATE TRIGGER IF NOT EXISTS tr_tasks_reopen_state BEFORE UPDATE OF status ON tasks
WHEN OLD.status IN ('done','canceled')
 AND NEW.status = 'todo'
 AND (NEW.archived_at IS NOT NULL OR NEW.idem IS NOT NULL)
BEGIN
  UPDATE tasks SET archived_at = NULL, idem = NULL WHERE id = NEW.id;
END;

-- 0004 — the marker *and* the review bit are immutable. The CHECK already
-- forbids a kind/marker disagreement; this trigger reports the attempted flip
-- with the same code the old marker-only trigger used. A kind change between
-- two non-review kinds (task ↔ epic) is still governed by
-- `tr_tasks_kind_downgrade` alone.
CREATE TRIGGER IF NOT EXISTS tr_tasks_review_marker_immutable
BEFORE UPDATE OF kind, review_of_id, review_round ON tasks
WHEN OLD.review_of_id IS NOT NEW.review_of_id
  OR OLD.review_round IS NOT NEW.review_round
  OR (OLD.kind='review') <> (NEW.kind='review')
BEGIN
  SELECT RAISE(ABORT, 'REVIEW_OF_IMMUTABLE');
END;

CREATE TRIGGER IF NOT EXISTS tr_tasks_round_bump AFTER UPDATE OF status ON tasks
WHEN (OLD.status = 'in_review' AND NEW.status IN ('in_progress','blocked'))
  OR (OLD.status IN ('done','canceled') AND NEW.status = 'todo')
BEGIN
  UPDATE tasks SET delivery_round = delivery_round + 1 WHERE id = NEW.id;
END;

CREATE TRIGGER IF NOT EXISTS tr_tasks_terminal BEFORE UPDATE OF status ON tasks
WHEN OLD.status IN ('done','canceled')
 AND NEW.status <> OLD.status
 AND NEW.status <> 'todo'
BEGIN
  SELECT RAISE(ABORT, 'TERMINAL_STATE');
END;

CREATE TRIGGER IF NOT EXISTS tr_tasks_transition BEFORE UPDATE OF status ON tasks
WHEN OLD.status <> NEW.status AND OLD.status NOT IN ('done','canceled')
BEGIN
  SELECT CASE
    WHEN NOT (
         (OLD.status = 'backlog'     AND NEW.status IN ('todo','canceled'))
      OR (OLD.status = 'todo'        AND NEW.status IN ('backlog','in_progress','blocked','canceled'))
      -- 0024 / ADR 0027 · the container overlay.
      OR (OLD.status = 'todo'        AND NEW.status = 'in_review' AND NEW.kind IN ('epic','evolution'))
      -- TP-0125 · `backlog` joins the exits: a released card must not be
      -- re-claimed through `todo` on its way out of the work.
      OR (OLD.status = 'in_progress' AND NEW.status IN ('in_review','blocked','todo','backlog','canceled','awaiting'))
      -- 0038 · the off-mode direct path. `auto`/`human` are absent on purpose,
      -- and a review card is flow B: it must deliver its verdict through
      -- `in_review`, so it never gets the shortcut. The CHECK keeps every
      -- `kind='review'` row on the marker branch.
      OR (OLD.status = 'in_progress' AND NEW.status = 'done'
          AND NEW.acceptance_mode = 'off' AND NEW.review_of_id IS NULL)
      -- TP-0125 · `canceled` joins the exits: a terminal move from review is
      -- one edge and does not bump the round (see `tr_tasks_round_bump`).
      OR (OLD.status = 'in_review'   AND NEW.status IN ('done','in_progress','blocked','canceled'))
      -- TP-0127 · `backlog` joins the blocked exits: a parked card may go back
      -- to the queue without re-entering dispatch. The other three stay.
      OR (OLD.status = 'blocked'     AND NEW.status IN ('todo','backlog','in_progress','in_review','canceled'))
      OR (OLD.status = 'awaiting'    AND NEW.status IN ('todo','in_progress','canceled'))
    ) THEN RAISE(ABORT, 'INVALID_TRANSITION')
    ELSE NULL
  END;
END;

CREATE TRIGGER IF NOT EXISTS tr_tasks_acceptance_mode_ins BEFORE INSERT ON tasks
WHEN NEW.review_of_id IS NOT NULL AND NEW.acceptance_mode <> 'off'
BEGIN
  SELECT RAISE(ABORT, 'REVIEW_CARD_MARKER_INVALID');
END;

CREATE TRIGGER IF NOT EXISTS tr_tasks_acceptance_mode_upd
BEFORE UPDATE OF acceptance_mode, review_of_id ON tasks
WHEN NEW.review_of_id IS NOT NULL AND NEW.acceptance_mode <> 'off'
BEGIN
  SELECT RAISE(ABORT, 'REVIEW_CARD_MARKER_INVALID');
END;

CREATE TRIGGER IF NOT EXISTS tr_rev_tasks_upd AFTER UPDATE OF
  status, version, title, description, priority, kind, labels, sort_order,
  assignee_id, reporter_id,
  agent_session, thread_id, thread_source, claimed_by, claimed_at,
  heartbeat_at, blocked_at, status_changed_at, archived_at,
  source_path, source_hash, report_latest_id, updated_at,
  report_waiver_round, report_waiver_reason, report_waived_at,
  awaiting_reason, acceptance_mode, evolution_json ON tasks
BEGIN UPDATE global_revision SET revision = revision + 1 WHERE singleton = 1; END;

CREATE TRIGGER IF NOT EXISTS tr_tasks_review_no_reopen BEFORE UPDATE OF status ON tasks
WHEN OLD.status IN ('done','canceled')
 AND NEW.status = 'todo'
 AND NEW.review_of_id IS NOT NULL
BEGIN
  SELECT RAISE(ABORT, 'INVALID_TRANSITION');
END;

CREATE TRIGGER IF NOT EXISTS tr_tasks_review_not_review BEFORE INSERT ON tasks
WHEN NEW.review_of_id IS NOT NULL
 AND NEW.acceptance_mode = 'off'
 AND (SELECT review_of_id FROM tasks WHERE id = NEW.review_of_id) IS NOT NULL
BEGIN
  SELECT RAISE(ABORT, 'a review cannot itself be reviewed');
END;

-- -------------------------------------------------- evolution shape triggers
-- The INSERT and UPDATE halves of one rule; SQLite triggers are per event.
-- The messages are free text on purpose: they map to VALIDATION_FAILED, and the
-- sentence names the repair a raw writer would otherwise have to guess.

CREATE TRIGGER IF NOT EXISTS tr_tasks_evolution_shape_ins BEFORE INSERT ON tasks
BEGIN
  SELECT CASE
    WHEN NEW.kind <> 'evolution' AND NEW.evolution_json <> '{}'
      THEN RAISE(ABORT, 'only an evolution card carries an evolution brief')
    WHEN NEW.kind = 'evolution' AND (
         json_type(NEW.evolution_json, '$.aim') IS NOT 'text'
      OR length(trim(json_extract(NEW.evolution_json, '$.aim'))) = 0)
      THEN RAISE(ABORT, 'an evolution needs a non-empty aim')
    WHEN NEW.kind = 'evolution' AND (
         json_type(NEW.evolution_json, '$.criteria') IS NOT 'array'
      OR json_array_length(NEW.evolution_json, '$.criteria') < 1
      OR json_array_length(NEW.evolution_json, '$.criteria') > 20)
      THEN RAISE(ABORT, 'an evolution needs between 1 and 20 criteria')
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
         json_type(NEW.evolution_json, '$.aim') IS NOT 'text'
      OR length(trim(json_extract(NEW.evolution_json, '$.aim'))) = 0)
      THEN RAISE(ABORT, 'an evolution needs a non-empty aim')
    WHEN NEW.kind = 'evolution' AND (
         json_type(NEW.evolution_json, '$.criteria') IS NOT 'array'
      OR json_array_length(NEW.evolution_json, '$.criteria') < 1
      OR json_array_length(NEW.evolution_json, '$.criteria') > 20)
      THEN RAISE(ABORT, 'an evolution needs between 1 and 20 criteria')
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

-- The criteria are the frozen key list, so they are always a subset of the
-- acceptance baseline. The service writes both from one string.
CREATE TRIGGER IF NOT EXISTS tr_tasks_evolution_baseline_ins BEFORE INSERT ON tasks
WHEN NEW.kind = 'evolution'
 AND EXISTS (
   SELECT 1 FROM json_each(NEW.evolution_json, '$.criteria') c
    WHERE c.value NOT IN (SELECT value FROM json_each(NEW.acceptance_json))
 )
BEGIN
  SELECT RAISE(ABORT, 'every evolution criterion must be in the acceptance baseline');
END;

CREATE TRIGGER IF NOT EXISTS tr_tasks_evolution_baseline_upd
BEFORE UPDATE OF evolution_json, acceptance_json ON tasks
WHEN NEW.kind = 'evolution'
 AND EXISTS (
   SELECT 1 FROM json_each(NEW.evolution_json, '$.criteria') c
    WHERE c.value NOT IN (SELECT value FROM json_each(NEW.acceptance_json))
 )
BEGIN
  SELECT RAISE(ABORT, 'every evolution criterion must be in the acceptance baseline');
END;

-- ADR 0027 — after a person freezes the criteria, the list only grows. Editing
-- a criterion is appending a new one, never rewriting the old text; the check
-- is on the old list's membership, so a re-spelling is a new criterion.
CREATE TRIGGER IF NOT EXISTS tr_tasks_evolution_criteria_append_only
BEFORE UPDATE OF evolution_json ON tasks
WHEN OLD.kind = 'evolution'
 AND NEW.kind = 'evolution'
 AND json_extract(OLD.evolution_json, '$.frozen_at') IS NOT NULL
 AND EXISTS (
   SELECT 1 FROM json_each(OLD.evolution_json, '$.criteria') o
    WHERE o.value NOT IN (SELECT value FROM json_each(NEW.evolution_json, '$.criteria'))
 )
BEGIN
  SELECT RAISE(ABORT, 'ACCEPTANCE_SNAPSHOT_IMMUTABLE');
END;

-- Cancel is abandonment, never achievement, and it does not cascade: a person
-- disposes of the children first.
CREATE TRIGGER IF NOT EXISTS tr_tasks_evolution_cancel_guard
BEFORE UPDATE OF status ON tasks
WHEN NEW.status = 'canceled'
 AND NEW.status <> OLD.status
 AND NEW.kind = 'evolution'
 AND EXISTS (
   SELECT 1
     FROM task_relations r
     JOIN tasks child ON child.id = r.target_task_id
    WHERE r.relation_type = 'parent'
      AND r.source_task_id = NEW.id
      AND child.status NOT IN ('done','canceled')
 )
BEGIN
  SELECT RAISE(ABORT, 'CHILDREN_OPEN');
END;

-- A task already under an evolution cannot be upgraded to a container: the
-- matrix allows only `evolution → task`. Its repair is a new card, not a
-- re-kind of the child.
CREATE TRIGGER IF NOT EXISTS tr_tasks_evolution_child_kind
BEFORE UPDATE OF kind ON tasks
WHEN OLD.kind = 'task'
 AND NEW.kind = 'epic'
 AND EXISTS (
   SELECT 1 FROM task_relations r
     JOIN tasks parent ON parent.id = r.source_task_id
    WHERE r.relation_type = 'parent'
      AND r.target_task_id = NEW.id
      AND parent.kind = 'evolution'
 )
BEGIN
  SELECT RAISE(ABORT, 'a task under an evolution cannot become an epic');
END;

-- ------------------------------------- dependent triggers on neighbouring tables
-- Recreated after the `tasks` rebuild.

CREATE TRIGGER IF NOT EXISTS tr_dict_actors_delete BEFORE DELETE ON actors
WHEN EXISTS (SELECT 1 FROM tasks WHERE assignee_id = OLD.id OR reporter_id = OLD.id)
  OR EXISTS (SELECT 1 FROM tasks WHERE claimed_by = OLD.id)
  OR EXISTS (SELECT 1 FROM comments WHERE author_id = OLD.id)
  OR EXISTS (SELECT 1 FROM task_reports WHERE author_id = OLD.id)
BEGIN
  SELECT RAISE(ABORT, 'DICTIONARY_ENTRY_IN_USE');
END;

CREATE TRIGGER IF NOT EXISTS tr_rel_block_chain BEFORE INSERT ON task_relations
WHEN NEW.relation_type = 'blocks'
 AND NEW.source_task_id <> NEW.target_task_id
 AND (SELECT project_id FROM tasks WHERE id = NEW.source_task_id)
     IS (SELECT project_id FROM tasks WHERE id = NEW.target_task_id)
BEGIN
  SELECT CASE
    -- The blocker is on the blocked card's parent chain (it is its ancestor).
    WHEN EXISTS (
      WITH RECURSIVE anc(id, depth) AS (
        SELECT NEW.target_task_id, 0
        UNION ALL
        SELECT r.source_task_id, anc.depth + 1
          FROM task_relations r JOIN anc ON r.target_task_id = anc.id
         WHERE r.relation_type = 'parent' AND anc.depth < 64
      )
      SELECT 1 FROM anc WHERE anc.id = NEW.source_task_id
    -- …or the blocked card is on the blocker's (the edge is the other way up).
    ) OR EXISTS (
      WITH RECURSIVE anc(id, depth) AS (
        SELECT NEW.source_task_id, 0
        UNION ALL
        SELECT r.source_task_id, anc.depth + 1
          FROM task_relations r JOIN anc ON r.target_task_id = anc.id
         WHERE r.relation_type = 'parent' AND anc.depth < 64
      )
      SELECT 1 FROM anc WHERE anc.id = NEW.target_task_id
    ) THEN RAISE(ABORT, 'RELATION_CYCLE')
    ELSE NULL
  END;
END;

CREATE TRIGGER IF NOT EXISTS tr_rel_block_cycle BEFORE INSERT ON task_relations
WHEN NEW.relation_type = 'blocks'
 AND NEW.source_task_id <> NEW.target_task_id
 AND (SELECT project_id FROM tasks WHERE id = NEW.source_task_id)
     IS (SELECT project_id FROM tasks WHERE id = NEW.target_task_id)
BEGIN
  SELECT CASE
    WHEN EXISTS (
      WITH RECURSIVE downstream(id, depth) AS (
        SELECT NEW.target_task_id, 0
        UNION ALL
        SELECT r.target_task_id, downstream.depth + 1
          FROM task_relations r JOIN downstream ON r.source_task_id = downstream.id
         WHERE r.relation_type = 'blocks' AND downstream.depth < 64
      )
      SELECT 1 FROM downstream WHERE downstream.id = NEW.source_task_id
    ) THEN RAISE(ABORT, 'RELATION_CYCLE')
    ELSE NULL
  END;
END;

CREATE TRIGGER IF NOT EXISTS tr_rel_cross_project BEFORE INSERT ON task_relations
WHEN (SELECT project_id FROM tasks WHERE id = NEW.source_task_id) IS NOT NULL
 AND (SELECT project_id FROM tasks WHERE id = NEW.target_task_id) IS NOT NULL
 AND (SELECT project_id FROM tasks WHERE id = NEW.source_task_id)
     IS NOT (SELECT project_id FROM tasks WHERE id = NEW.target_task_id)
BEGIN
  SELECT RAISE(ABORT, 'CROSS_PROJECT_RELATION');
END;

CREATE TRIGGER IF NOT EXISTS tr_rel_parent_block_pair AFTER INSERT ON task_relations
WHEN NEW.relation_type = 'parent'
 AND NEW.source_task_id <> NEW.target_task_id
 AND (SELECT project_id FROM tasks WHERE id = NEW.source_task_id)
     IS (SELECT project_id FROM tasks WHERE id = NEW.target_task_id)
BEGIN
  SELECT CASE
    WHEN EXISTS (
      WITH RECURSIVE
        -- The new parent and everything above it, nearest first.
        above(id, depth) AS (
          SELECT NEW.source_task_id, 0
          UNION ALL
          SELECT r.source_task_id, above.depth + 1
            FROM task_relations r JOIN above ON r.target_task_id = above.id
           WHERE r.relation_type = 'parent' AND above.depth < 64
        ),
        -- The new child and everything below it, nearest first.
        below(id, depth) AS (
          SELECT NEW.target_task_id, 0
          UNION ALL
          SELECT r.target_task_id, below.depth + 1
            FROM task_relations r JOIN below ON r.source_task_id = below.id
           WHERE r.relation_type = 'parent' AND below.depth < 64
        )
      SELECT 1
        FROM task_relations b
       WHERE b.relation_type = 'blocks'
         AND ((b.source_task_id IN (SELECT id FROM above)
               AND b.target_task_id IN (SELECT id FROM below))
           OR (b.target_task_id IN (SELECT id FROM above)
               AND b.source_task_id IN (SELECT id FROM below)))
    ) THEN RAISE(ABORT, 'RELATION_CYCLE')
    ELSE NULL
  END;
END;

-- ADR 0027 — the parent matrix: the epic rule is **widened**, not narrowed.
-- A review card never reaches here (its own trigger refuses it first), so the
-- matrix covers the three live kinds:
--
--     epic      → task | epic | evolution   (epic's own children are unchanged)
--     evolution → task                      (only tasks; no nested containers)
--
-- A missing end skips this trigger and reaches the foreign key, so NOT_FOUND
-- keeps its own code.
CREATE TRIGGER IF NOT EXISTS tr_rel_parent_container BEFORE INSERT ON task_relations
WHEN NEW.relation_type = 'parent'
 AND NEW.source_task_id <> NEW.target_task_id
 AND (SELECT project_id FROM tasks WHERE id = NEW.source_task_id)
     IS (SELECT project_id FROM tasks WHERE id = NEW.target_task_id)
 AND (SELECT kind FROM tasks WHERE id = NEW.source_task_id) IS NOT NULL
 AND (SELECT kind FROM tasks WHERE id = NEW.target_task_id) IS NOT NULL
 AND NOT (
      ((SELECT kind FROM tasks WHERE id = NEW.source_task_id) = 'epic'
       AND (SELECT kind FROM tasks WHERE id = NEW.target_task_id) IN ('task','epic','evolution'))
   OR ((SELECT kind FROM tasks WHERE id = NEW.source_task_id) = 'evolution'
       AND (SELECT kind FROM tasks WHERE id = NEW.target_task_id) = 'task')
 )
BEGIN
  SELECT RAISE(ABORT, 'a parent must be a container: epic -> task|epic|evolution, or evolution -> task');
END;

CREATE TRIGGER IF NOT EXISTS tr_rel_parent_guard BEFORE INSERT ON task_relations
WHEN NEW.relation_type = 'parent'
 AND NEW.source_task_id <> NEW.target_task_id
 AND (SELECT project_id FROM tasks WHERE id = NEW.source_task_id)
     IS (SELECT project_id FROM tasks WHERE id = NEW.target_task_id)
BEGIN
  SELECT CASE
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

CREATE TRIGGER IF NOT EXISTS tr_reports_rollup_valid
BEFORE INSERT ON task_reports
WHEN NEW.is_rollup = 1
 AND NOT EXISTS (SELECT 1 FROM tasks WHERE id = NEW.task_id AND kind = 'epic')
BEGIN
  SELECT RAISE(ABORT, 'ROLLUP_INVALID');
END;

CREATE TRIGGER IF NOT EXISTS tr_rel_review_no_parent BEFORE INSERT ON task_relations
WHEN NEW.relation_type = 'parent'
 AND (
   (SELECT review_of_id FROM tasks WHERE id = NEW.source_task_id) IS NOT NULL
   OR (SELECT review_of_id FROM tasks WHERE id = NEW.target_task_id) IS NOT NULL
 )
BEGIN
  SELECT RAISE(ABORT, 'a review card cannot be a parent or a child');
END;
