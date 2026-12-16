# 0055 — LLM routing rules: optional Role/Kind pre-filters, primary-agent semantic matching, and joint platform-model dispatch

## Status

Proposed — 2026-12-10.

## Context

ADR 0052 decoupled accountable identity (`Actor = Role / Person`), execution platform (`actor_kind`),
and inference model (`model`) so a role installed across multiple platforms (`claude`, `codex`, `pi`,
`antigravity`) can execute, fail over, and rework across distinct platforms and models without
splitting identity or clobbering `agent_sessions` telemetry.

Two structural gaps remain before the roadmap's **LLM routing rules** can ship:

1. **Dispatch chooses `actor_kind` without model awareness.** `resolveRoleTarget`
   (`src/orchestrator/runners.mjs`) selects the first available carrier from `effectiveKindOrder`
   before any target model is known, and none of the four resident adapters injects a target `model`
   at session open or resume. When a rule routes a card to a model hosted only on a secondary
   platform that also carries the role (for example `codex`), blind platform-first selection picks
   the wrong carrier.
2. **Hardcoded attribute DSLs miss task semantics, while unconstrained LLM routing risks cost,
   latency, and injection.** Real routing policies mix structural traits ("every `review` card runs
   on `codex`") with semantic complexity ("tasks touching SQLite triggers, concurrency locks, or
   system architecture run on `claude-opus-4-6`"). Meanwhile, `taskd` is a zero-dependency local
   HTTP/SQLite daemon that never spawns agent CLIs or touches external networks, whereas the browser
   board talks only to `taskd` and `src/orchestrator/` speaks only `taskctl`.

## Decision

Adopt a **two-stage hybrid routing architecture** backed by SQLite persistence and supervisor-side
primary-agent semantic matching:

1. **Board-persisted model catalog and ordered rule table (`0017_llm_routing.sql`):**
   - `board.sqlite` is the single durable record for both the per-platform available model snapshot
     (`agent_kind_models`) and the ordered routing rules (`llm_routing_rules`), exposed over
     `GET|PUT /api/v1/llm-routing`, `POST /api/v1/llm-routing/models`, SSE `llm_routing.updated`,
     and `taskctl llm models|rules|match`.
   - `taskd` remains free of CLI process spawning and network calls. The supervisor asynchronously
     probes each installed loop `actor_kind` (`codex` JSON-RPC `model/list`, `antigravity` ACP
     `availableModels`, `pi --list-models`, and `claude` local config + official aliases + observed
     telemetry models) with a strict per-kind timeout and content-hash idempotency, publishing
     changes via `taskctl llm models sync --file -` with explicit provenance
     (`source IN ('cli_probe', 'config', 'builtin', 'observed')`). The UI model picker is a
     combobox over reported models that also accepts validated custom model identifiers for gateway
     deployments.
   - Every model identifier and rule target is constrained in SQLite and domain validation to length
     `1..128`, pattern `^[A-Za-z0-9][A-Za-z0-9._:/@-]{0,127}$`, and `NOT LIKE '-%'`, blocking CLI
     flag injection at the storage boundary.
2. **Optional `Role` / `Kind` / `Label` pre-filters plus natural-language `condition_prompt` (`0017_llm_routing.sql`, `0020_llm_routing_match_labels.sql`):**
   - Each ordered rule (`rank` `0..N-1`, capped at 64 rules) carries optional `match_roles_json`
     (`[]` = any role), optional `match_kinds_json` (`[]` = any claimable/routable card kind),
     optional `match_labels_json` (`[]` = any label; case-insensitive + trimmed OR match across
     selected labels, AND across fields, never matching a card with no labels), an optional
     natural-language `condition_prompt` (`<= 1000` chars), `target_actor_kind` (`'auto'` or a
     concrete loop `actor_kind`), and `target_model`.
   - Database `CHECK` (`0020_llm_routing_match_labels.sql`) and domain validation enforce that at
     least one of the four conditions is non-empty
     (`length(trim(condition_prompt)) > 0 OR match_roles_json != '[]' OR match_kinds_json != '[]' OR match_labels_json != '[]'`).
3. **Five-gate dispatch resolution and closed-set primary-agent semantic matching:**
   - **Gate 1 (Zero-rule fast path):** When zero enabled rules exist, dispatch uses
     `effectiveKindOrder` and the CLI's default model with zero LLM overhead.
   - **Gate 2 (Post-admission only):** Routing runs only for local, unblocked cards that have passed
     project concurrency admission — never for blocked or queued `todo` backlog cards.
   - **Gate 3 (`Role` / `Kind` / `Label` + carrier 0 ms pre-filter & short-circuit):** Pure code intersects
     `role.installedOn` with `availableKinds` (and concrete `card.assignee_kind` when pinned, ADR
     0041/0052) to form feasible `Carriers`, drops rules whose `Role`, `Kind`, `Label`, or target platform
     cannot be satisfied, returns default immediately when zero rules remain, and **matches
     immediately with zero LLM calls** when the highest-ranked surviving rule has an empty
     `condition_prompt` (including pure-label rules).
   - **Gate 4 (Content-digest cache):** Surviving semantic evaluations memoize in
     `<config root>/loop/llm-routes.cache.json` (bounded LRU, 512 entries) keyed by
     `sha256(card_id, card_version, surviving_rules_digest)`.
   - **Gate 5 (Batched zero-tool closed-set classification on `primaryKind`):** Remaining ready
     cards in one poll tick batch into a single read-only, tool-disabled turn on the supervisor's
     primary agent (`opts.actorKind`) using its default CLI model. The prompt supplies a bounded
     card digest (`identifier`, `project`, `kind`, `role`, `priority`, `labels`, `delivery_round`,
     `title`, bounded `description` and `acceptance`) and the ordered surviving rules. The model
     outputs strictly JSON `{"decisions":[{"card":"...","rule_id":"<id>"|null,"reason":"..."}]}` —
     never a raw model string. The supervisor validates `rule_id` against the candidate set and
     maps it deterministically to `(actor_kind, target_model)`.
   - **Fail-soft degradation:** On router timeout (`20s`), transport error, or invalid JSON, the
     supervisor logs a warning, falls back to the role's preferred available platform and CLI
     default model, and records the fallback reason in `routing_reason`.
4. **Adapter injection, continuity, and telemetry provenance:**
   - The four resident adapters inject `requested_model` on session open/resume (`claude --model`,
     `codex` `thread/start` & `thread/resume` `model`, `pi --model`, `antigravity`
     `session/set_model`).
   - Same-round resumes keep the `(actor_kind, requested_model)` pinned on `sessions.state.json`;
     cross-round reworks re-evaluate routing and open a fresh generation with bounded transcript
     replay when the platform or requested model changes (`planWorkerCarry`).
   - `agent_sessions` adds `requested_model`, `routing_rule_id`, and `routing_reason`, keeping
     `model` / `models_json` strictly for runtime-reported telemetry.

## Considered Options

| Option | Why chosen / rejected |
|---|---|
| **Hybrid optional `Role`/`Kind` 0 ms pre-filter + primary-agent closed-set natural-language matching** | **Chosen.** Expresses both deterministic structural routing (`Kind = review -> codex`) at zero token cost and nuanced task-complexity routing in natural language, while closed-set `rule_id` selection prevents model hallucination and CLI argument injection. |
| **Hardcoded multi-field boolean predicate DSL only** | **Rejected.** Cannot express task complexity or architectural risk from card prose without forcing humans and `Director` to maintain brittle taxonomy labels on every card, and clutters the UI with multi-column filter builders. |
| **Unconstrained LLM free-text model output inside `taskd`** | **Rejected.** Violates `taskd`'s zero-CLI/zero-network boundary, exposes child `argv` to prompt-injected model strings from untrusted card descriptions, and burns tokens on every poll without pre-filter short-circuits. |

## Why

- **Simple and expressive:** Operators write plain natural-language routing intent in the B28
  `Agents` view (`Overview | Routing rules`), optionally narrowed by `Role` or `Kind` chips, with
  one atomic `PUT` draft-and-save flow matching `AccessPanel`.
- **Reliable and secure:** `taskd` stays deterministic and offline; the router session runs with
  zero tools, outputs closed-set `rule_id`s only, enforces a `20s` fail-soft timeout, and never
  dispatches onto an uninstalled role carrier.
- **Efficient:** Five-level short-circuiting ensures zero-rule boards, pure `Role`/`Kind` rules,
  unadmitted backlog cards, and cached retries spend zero LLM turns.

## Consequences

- Append-only migrations `0017_llm_routing.sql` and `0020_llm_routing_match_labels.sql` add
  `agent_kind_models`, `llm_routing_rules` (including optional `match_labels_json` and the four-way
  non-empty condition `CHECK`), and three provenance columns on `agent_sessions`
  (`requested_model`, `routing_rule_id`, `routing_reason`).
- API and CLI contract snapshots (`api.snapshot.json`, `cli.snapshot.json`, and
  `skills/meerkat-cli/references/cli.md`) expand with `/api/v1/llm-routing` and `taskctl llm`.
- `GET /api/v1/llm-routing` and `PUT /api/v1/llm-routing` use standard board bearer-token
  authorization (no secrets are exposed on the wire), while B28 `Agents` view hosts the editor
  under `Overview | Routing rules` without expanding B03 primary navigation count.
