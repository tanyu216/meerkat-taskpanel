-- 0014 — one in-flight run per card (BM-02, TP-0577).
--
-- A card holds at most one in-flight run. The board's record of a run is an
-- `agent_sessions` row and its only in-flight status is `running` (`closed` and
-- `failed` are terminal), so the invariant is one partial unique index:
--
--     UNIQUE(agent_sessions.task_id) WHERE status = 'running'
--
-- The predicate mirrors Multica's migration 022
-- (`agent_task_queue(issue_id) WHERE status IN ('queued','dispatched')`) with
-- this table's actual status set: our queue is single-state, not the two-phase
-- queued→dispatched pair. `ux_sessions_natural` keys a lane's own row
-- `(task, seg, owner)`, so the loop's own round bump — the same lane
-- re-registering after a card leaves and re-enters the claim cycle — is the
-- upsert path and never a second row; what the index refuses is the cross-key
-- duplicate (two lanes, two owners) that is two workers on one card.
--
-- `src/core/commands/agent-sessions.mjs` repeats this predicate in JS before the
-- write so the common refusal carries a sentence and the mapped
-- `SESSION_IN_FLIGHT` code; the index remains the enforcement for every writer,
-- including the registration this check can race.
--
-- Boards written before the index could carry duplicates (a crashed turn whose
-- row stayed `running`, then a second dispatch under a different key). The
-- repair below keeps the newest `running` row per card — the same judgment the
-- session reaper makes, that the latest registration is the live run — and
-- closes the rest as `failed` (a row killed without a goodbye, per ADR 0035).
-- Only duplicates are touched: a single `running` row is not proof of death, and
-- liveness is the reaper's judgment, not a fact SQL can compute.

UPDATE agent_sessions SET status = 'failed'
WHERE status = 'running'
  AND rowid <> (
    SELECT b.rowid FROM agent_sessions b
    WHERE b.status = 'running' AND b.task_id = agent_sessions.task_id
    ORDER BY b.ts DESC, b.rowid DESC
    LIMIT 1
  );

CREATE UNIQUE INDEX IF NOT EXISTS ux_sessions_one_inflight ON agent_sessions(task_id) WHERE status = 'running';
