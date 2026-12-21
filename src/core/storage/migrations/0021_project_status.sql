-- 0021 — project lifecycle status (`active`, `paused`, `archived`) and claim guard.
--
-- Rebuilds `projects` to add `status` with a table-level CHECK keeping it in
-- lockstep with `archived_at` (`(status = 'archived') = (archived_at IS NOT NULL)`),
-- backfills existing rows (`archived_at IS NOT NULL -> 'archived'`, else `'active'`),
-- refreshes `tr_rev_projects_upd` so status changes advance `global_revision`, and
-- adds `tr_tasks_claim_project_active` so even direct SQL writes cannot claim or
-- stale-reclaim a task inside a `paused` or `archived` project.

-- @foreign-keys: off

CREATE TABLE projects_new (
  id                TEXT PRIMARY KEY,
  name              TEXT NOT NULL,
  next_task_number  INTEGER NOT NULL DEFAULT 1 CHECK (next_task_number >= 1),
  labels            TEXT NOT NULL DEFAULT '[]',
  meta_json         TEXT NOT NULL DEFAULT '{}',
  readme            TEXT,
  status            TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'paused', 'archived')),
  archived_at       TEXT,
  created_at        TEXT NOT NULL,
  updated_at        TEXT NOT NULL,
  CHECK ((status = 'archived') = (archived_at IS NOT NULL))
) STRICT;

INSERT INTO projects_new (
  id, name, next_task_number, labels, meta_json, readme, status, archived_at,
  created_at, updated_at
)
SELECT
  id,
  name,
  next_task_number,
  labels,
  meta_json,
  readme,
  CASE WHEN archived_at IS NOT NULL THEN 'archived' ELSE 'active' END,
  archived_at,
  created_at,
  updated_at
FROM projects;

DROP TABLE projects;
ALTER TABLE projects_new RENAME TO projects;

CREATE TRIGGER IF NOT EXISTS tr_rev_projects_ins AFTER INSERT ON projects
BEGIN UPDATE global_revision SET revision = revision + 1 WHERE singleton = 1; END;

CREATE TRIGGER IF NOT EXISTS tr_rev_projects_del AFTER DELETE ON projects
BEGIN UPDATE global_revision SET revision = revision + 1 WHERE singleton = 1; END;

CREATE TRIGGER IF NOT EXISTS tr_rev_projects_upd AFTER UPDATE OF
  name, labels, meta_json, readme, status, archived_at, updated_at ON projects
BEGIN UPDATE global_revision SET revision = revision + 1 WHERE singleton = 1; END;

-- Only `active` projects allow claiming tasks:
--   1. first claim (`todo -> in_progress`, excluding unowned container auto-start);
--   2. stale re-claim (`in_progress -> in_progress` changing `claimed_by` or `claimed_at`).
-- Heartbeats, rework (`in_review|blocked|awaiting -> in_progress`), deliveries,
-- reviews, comments, and edits remain unaffected.
CREATE TRIGGER IF NOT EXISTS tr_tasks_claim_project_active
BEFORE UPDATE ON tasks
WHEN (
  (OLD.status = 'todo' AND NEW.status = 'in_progress'
    AND NOT (NEW.kind IN ('epic', 'evolution') AND NEW.claimed_by IS NULL))
  OR
  (OLD.status = 'in_progress' AND NEW.status = 'in_progress'
    AND (NEW.claimed_by IS NOT OLD.claimed_by OR NEW.claimed_at IS NOT OLD.claimed_at))
)
AND EXISTS (SELECT 1 FROM projects WHERE id = NEW.project_id AND status <> 'active')
BEGIN
  SELECT RAISE(ABORT, 'PROJECT_NOT_ACTIVE');
END;
