# 0052 — Three-layer decoupling: Actor as role identity, platform and model as runtime attributes

## Status

Proposed — 2026-12-07.

## Context

The roadmap plans **LLM routing rules** that match a card's traits (`kind`, `role`, `priority`, …) to
a target LLM, where the chosen model may be exclusive to one agent platform or available across
several (`claude`, `codex`, `pi`, `antigravity`). When several agent platforms carry the same role
(for example `Linus` or `Developer`), the board must let them coexist, fail over across platforms
(fallback), and rework a card on a different platform/model without splitting identity or
clobbering execution records.

Four gaps blocked this under the existing `actors` table:

1. `src/orchestrator/passes.mjs` (`poll` and `patrol`) invoked `issue claim` with the supervisor's
   primary `opts.actorKind` instead of the dispatch-resolved `target.actorKind`, distorting
   `tasks.claimed_kind` and activity provenance on cross-platform or fallback dispatches.
2. `src/core/domain/claim.mjs` checked only the assignee's role identity (`assignee_id`) and did
   not enforce platform locking when a card pinned a concrete `assignee_kind` (as opposed to the
   generic `'agent'` routing marker).
3. `agent_sessions` indexed its natural key as `UNIQUE(task_id, seg, owner)` without `owner_kind`,
   so running the same role on two platforms for one card (cross-round rework or fallback) overwrote
   the earlier platform's session row and telemetry snapshot.
4. `src/foundation/roles.mjs` kept `nativeAgent` and `systemPrompt` only at the top level from the
   first scanned platform, dropping platform-specific values from later hits for the same `role.id`.

## Decision

Adopt **Route A — three-layer decoupling** — keeping three orthogonal concerns separate:

1. **Accountable identity (`Actor = Role / Person`):** The `actors` table keeps
   `UNIQUE(normalized_name)` and is **never** split per platform. Assignment (`tasks.assignee_id`),
   authorship (`comments.author_id`, `task_reports.author_id`) and claims (`tasks.claimed_by`)
   continue to name the role or person.
2. **Execution platform (`actor_kind`):** A per-execution runtime attribute carried on claim
   records (`tasks.claimed_kind`), activity rows (`task_activities.actor_kind`), comments/reports
   (`author_kind`) and session rows (`agent_sessions.owner_kind`), and optionally pinned on a card's
   assignment snapshot (`tasks.assignee_kind`, ADR 0041):
   - When `tasks.assignee_kind` names a **concrete agent platform** (non-`null`, not `'agent'`, not
     `'human'`), the claim gate (`src/core/domain/claim.mjs`) requires the claimant's `actor.kind` to
     match `assignee_kind` (unless overridden via `--allow-steal --reason`).
   - When `tasks.assignee_kind` is `'agent'` (generic multi-platform routing) or unset, any concrete
     agent platform running the matching role may claim the card directly.
   - Supervisor `poll` and `patrol` claim paths pass the dispatch-resolved `target.actorKind` to
     `issue claim`, keeping `tasks.claimed_kind` consistent with the worker session that runs.
   - When a card is already `in_progress`, re-claiming within the fresh or stale-holder window
     (`<= 6h`) also requires `actor.kind` to match `tasks.claimed_kind`, so a second platform
     running the same role cannot reuse or silently take over an active execution (returns
     `EXECUTION_ACTIVE`).
   - `agent_sessions` isolates rows per platform via `ux_sessions_natural(task_id, seg, owner_kind,
     owner)` (migration `0015_sessions_natural_key_owner_kind.sql`), while `ux_sessions_one_inflight`
     (migration `0014`, ADR 0048) continues to enforce at most one `running` session per card across
     all platforms; sequential cross-platform executions (fallback or rework after closing/failing
     the earlier run) keep independent session rows and telemetry snapshots.
   - Role discovery (`src/foundation/roles.mjs`) stores each platform's `nativeAgent` and
     `systemPrompt` inside `variants[kind]` alongside its file paths, warning on duplicate `agent`
     or `id` within the same `kind` while preserving all cross-kind variants for the same `role.id`.
3. **Inference model (`model`):** A per-session runtime attribute recorded on `agent_sessions`
   telemetry (`model`, `models_json`) and future LLM routing rules — never folded into `actors` or
   `actor_kind`.

## Considered Options

| Option | Why chosen / rejected |
|---|---|
| **Route A — Three-layer decoupling (`Actor = Role`, runtime `actor_kind` + `model`)** | **Chosen.** Keeps one stable accountable identity per role across create-time generic routing (`assignee_kind='agent'`), fallback, and cross-platform rework, while isolating platform locks, claims, sessions, telemetry and role variants cleanly. |
| **Route B — Split `actors` primary key to `(actor_kind, normalized_name)`** | **Rejected.** Creates split-brain `agent/<Role>` rows for cards awaiting routing, breaks cross-platform fallback and cross-model rework continuity, and forces historical `comments`/`task_reports` reconciliation. |

## Why

- A card's assignee answers *which role is accountable*; the platform and model answer *what ran
  this turn*. Keeping those axes orthogonal lets a card move seamlessly from generic assignment
  (`assignee_kind = 'agent'`) to any capable platform, pin to a specific platform when needed, or
  fall back / rework on another platform without losing attribution or overwriting telemetry.
- Append-only migration `0015` widens `ux_sessions_natural` without rewriting existing rows or
  breaking legacy single-platform callers, and composes cleanly with `0014`'s per-card
  `ux_sessions_one_inflight` guard (ADR 0048).

## Consequences

- `actors` remains keyed on `UNIQUE(normalized_name)`; historical `comments` and `task_reports`
  rows are untouched.
- A card pinned to a concrete `assignee_kind` (e.g. `claude` or `codex`) rejects claims from other
  platforms with `not_assignee` unless `--allow-steal --reason` is supplied.
- `agent_sessions` may hold multiple rows for the same `(task_id, seg, owner)` across distinct
  `owner_kind` values; `session close` and `POST /api/v1/tasks/:ref/sessions/close` accept an
  optional `owner_kind` (`--owner-kind`) to target a specific platform row while staying
  backward-compatible when omitted.
- Future LLM routing rule editors and CLI model-list reporting build on this foundation without
  altering actor identity.
