-- 0014 — isolate `agent_sessions` natural key by `owner_kind` (ADR 0048, TP-0671).
--
-- Multi-platform execution of the same role (`owner`) on one card and segment
-- (fallback or cross-platform rework such as `claude` → `codex`) must keep each
-- platform's session row and telemetry snapshot separate instead of overwriting
-- the earlier platform's row. Existing rows stay untouched because the wider
-- unique key `(task_id, seg, owner_kind, owner)` is strictly less restrictive
-- than `(task_id, seg, owner)`.

DROP INDEX IF EXISTS ux_sessions_natural;
CREATE UNIQUE INDEX IF NOT EXISTS ux_sessions_natural ON agent_sessions(task_id, seg, owner_kind, owner);
