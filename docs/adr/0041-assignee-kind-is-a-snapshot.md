# 0041 — `assignee_kind` is an assignment snapshot

- **Status:** Proposed (2026-11-25)
- **Context:** `tasks.assignee_kind` was written as the category word `agent` for roughly 96% of
  the board's assigned cards (1127 of 1172 at the time of measurement). The card views read that
  column to render a platform badge, so most cards had no platform to show. Three writers caused
  it: the core's `actorKind ?? "agent"` default, the skill and document prose that told every
  caller to pass `--assignee-kind agent`, and the orchestrator's hard-coded flag on review-card
  creation. The platform a card actually runs on is chosen later, at dispatch
  (`resolveRolePlatform`), so a create-time writer cannot know the executor.

## Decision

`assignee_kind` (and `reporter_kind`) is the **assignment snapshot**: the most specific kind
known at the moment the reference was written. It is one of:

- a platform name (`claude`, `codex`, `pi`) when that much is known;
- `human` when the reference is a person;
- `agent` when no platform was recorded — a category word that means *unknown*, not an
  executor identity.

The writers follow one rule:

- `taskctl issue create` / `taskctl issue assign`: an explicit `--assignee-kind` wins; otherwise
  the local role catalog's `installed_on` decides — exactly one platform is sent as that
  platform, and several (or none, or no catalog) send nothing, so the server's `agent` default
  records the unknown. The server keeps that same `agent` default for a direct caller that
  states nothing.
- A direct caller may state `assignee_kind` / `reporter_kind` on `POST /tasks`,
  `POST /tasks/:id/assign` and `PATCH /tasks/:id`; the server has no role catalog, so it never
  derives one.
- The structural spelling is a reference like any other. `--assignee-id` / `assignee_id` (and
  the reporter's id spelling) records a stated kind beside the id, and with none stated records
  the lane's honest unknown — `agent` for an assignee, `human` for a reporter — never `null`
  beside a live id and never the previous holder's value. A blank kind is `VALIDATION_FAILED`.
- A reassignment overwrites the snapshot. The dictionary audit row in the append-only
  `task_activities` trail records the kind written, so the replaced value stays readable.
- The orchestrator states no kind: the CLI derives a review card's kind from the reviewer role
  like any other assignment.

Readers and displays use the snapshot literally and never project it from the assignee's
identity or the role registry. A card's actual execution platform is a separate, per-card fact
in its `task_claimed` / `task_delivered` activity rows and its reports.

History is not rewritten: `agent` cards keep the honest record "no platform was known then".

## Why

A snapshot is the only fact a create-time writer can state truthfully. The role catalog is a
local, machine-specific file (ADR 0013) and the platform choice belongs to dispatch; deriving a
platform at read time would assert something the card never recorded. Recording what was known
when the reference was written keeps the column, the audit trail and the display in agreement,
and it makes an explicit override meaningful rather than a default in disguise.

## Rejected alternatives

| Alternative | Why not |
|---|---|
| Project the badge from the assignee name / role registry | The assignee may switch platforms between cards; an identity projection would relabel history the card never recorded. |
| Publish the role catalog's platforms to the board | Violates ADR 0013 (the role catalog is local fact, never board state) and re-creates the projection by another route. |
| A persistent `executor_kind` set at dispatch | It is a different fact ("who ran it"), not this one; a later card may add it. |
| Backfill history with a SQL migration | The catalog is not in the database, so a backfill could only guess; and the append-only record should not be rewritten. |
| Overwrite the snapshot at claim | Confuses assignment with execution; `claimed_kind` already carries the holder's kind for the duration of the claim. |
| Aggregate the registry toward "most specific kind" | Serves side-bar identity display, not a card's own snapshot. |

## Consequences

- A role installed on several platforms records `agent` on assignment; the honest answer, and
  the display shows the generic agent mark rather than a guess.
- A card's current executor is not on the card's assignment snapshot; read the card's activity
  rows or reports for that.
- Every 0041-era writing surface carries the kind through the same derivation; the CLI help,
  the skill pages and the snapshots name it rather than teaching an explicit `agent`.
- The filter vocabulary is unchanged: `GET /tasks?assignee_kind=` stays `human|agent` even
  though the stored column may hold a platform name.

## Non-goals

Historical backfill, a migration, registry aggregation, claiming over an already-assigned
card's snapshot, web intake, and an "actual executor platform" display.
