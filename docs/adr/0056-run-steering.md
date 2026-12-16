# 0056 — Run Steering (BM-12): persistent mid-run supplements with per-run receipts

- **Status:** Proposed (2026-12-14) — recorded by TP-0804 (BM-12).
- **Context:** Before BM-12, commenting on an actively running card only took effect on the next
  turn (or required leaving the claim cycle, aborting the turn and discarding the session per ADR
  0017). Humans and the cross-role Director had no durable, auditable way to send mid-run guidance
  into an in-flight turn without losing progress, while preserving strict boundaries:
  1. `taskd` is a single-writer local SQLite daemon that never spawns child processes or holds
     live runtime pipes; the orchestrator pool owns adapter handles and speaks to the board only
     through `taskctl`.
  2. Agents must never steer themselves (preventing unbounded self-prompting loops and budget
     evasion), and every run must enforce a bounded supplement quota.
  3. Resident adapters (`claude`, `codex`, `pi`, `antigravity`) differ in mid-turn injection
     support, and ADR 0054 requires fail-closed capabilities (`null` when unsupported).
- **Decision:** Implement Run Steering across all layers as durable `run_supplements` rows driven
  by DB-first invariants, a board-to-pool mailbox, fail-closed adapter capabilities, and a live
  Web UI receipt panel:
  1. **Schema & DB-first invariants (`0019_run_supplements.sql`):**
     - Add `run_supplements` bound to `(task_id, session_id, dispatch_gen)` with monotonic per-run
       `seq`, optional `(task_id, session_id, dispatch_gen, idem)` unique dedupe, immutable `body`,
       4-state receipt status (`pending`, `retryable`, `delivered`, `failed`), `attempts`,
       `failure_reason`, `error_detail`, and `delivered_at`.
     - Enforce six triggers directly in SQLite (mirrored by pure domain checks in
       `src/core/domain/supplement.mjs`): `tr_supplements_no_self_steer` (only `human` or
       `system:Director`, and never matching the running session owner),
       `tr_supplements_require_running` (target `(task_id, session_id, dispatch_gen)` must be
       `running`), `tr_supplements_run_cap` (`COUNT(*) WHERE status != 'failed' <= cap`, hard upper
       bound 10, default `MEERKAT_TASKPANEL_MAX_SUPPLEMENTS_PER_RUN=3`),
       `tr_supplements_receipt_transition` (one-way CAS transitions; terminal `delivered`/`failed`
       rows are frozen), `tr_supplements_immutable_fields` (body/identity/seq immutable), and
       `tr_supplements_no_delete`.
     - `closeSession` (and the dead-session reaper delegating to it) atomically settles any open
       (`pending` / `retryable`) supplements for the closing `(session_id, dispatch_gen)` as
       `failed(run_ended)` without incrementing `attempts`, emitting `supplement_receipt` in the
       same transaction.
     - `task.live_session` remains a pure `boolean`; live steering metadata (`session_id`,
       `dispatch_gen`, `owner`, `owner_kind`, `seg`, `can_supplement`, `used`, `limit`) is served
       on `GET /api/v1/tasks/:ref/supplements` as `active_run`. `run_supplements` is never exported
       to `card.md`.
  2. **Trust boundary & three-layer anti-self-steer:**
     - **Layer 1 (local fail-fast):** The supervisor injects `MEERKAT_TASKPANEL_AGENT_TURN=1` into
       Worker/Reviewer child environments (stripped from spawned `taskd`, omitted for Director).
       `taskctl steer` refuses immediately before `connectBoard` when this variable is `"1"` or
       when `--agent` is passed.
     - **Layer 2 (HTTP & domain):** `POST /api/v1/tasks/:ref/supplements` accepts only `human` or
       `system:Director` (`--as-human` / `--as-director`), refuses self-steer or matching
       `X-Taskctl-Session` with `SUPPLEMENT_SELF_STEER_FORBIDDEN` (403), and enforces preflight
       `can_supplement=false` (`SUPPLEMENT_UNSUPPORTED`, 422).
     - **Layer 3 (SQLite trigger):** `tr_supplements_no_self_steer` blocks direct DB writers.
     - *Explicit trust boundary:* Because `taskctl` runs on the local host where a compromised
       child process with shell access can unset environment variables and craft raw HTTP headers,
       Layer 1–2 are defense-in-depth against accidental or prompt-injected agent self-steering;
       the durable audit trail (`author_kind`, `author_id`, `task_activities`) and per-run quota
       cap remain enforced by SQLite regardless of caller.
  3. **Orchestrator mailbox, multi-host isolation & drain priority:**
     - `registerBoardSession` publishes flat `meta.can_supplement=true|false` (derived from
       `capabilities.supplement !== null`) and caches `boardSessionId` and `boardDispatchGen`.
     - `subscribe.mjs` listens for `supplement_requested` (never suppressed by `isOwnWrite`, since
       Director writes carry `system:Director`), filters strictly by `loop_id` so multi-host loops
       sharing one board never steal each other's steering mail, and writes a pointer into
       `stateDir/supplements/`.
     - `session-drains.mjs#drainSupplements` runs strictly **after** `drainInterrupts` on the 1 s
       clock, drains serially by `seq`, checks `(boardSessionId, boardDispatchGen)` alignment,
       hydrates & caches the supplement body via `taskctl supplement get`, enforces a 10 s invoke
       timeout and `1s / 2s / 4s` backoff up to `MEERKAT_TASKPANEL_SUPPLEMENT_MAX_ATTEMPTS`
       (default 3), refreshes the BM-10 watchdog (`activity("supplement")`), appends delivered
       guidance to the bounded replay transcript, and posts CAS receipts via
       `taskctl supplement receipt`. `reconcileSupplements` backstops missed SSE frames.
  4. **Four-adapter capability matrix:**
     - `codex`: `turn/steer` JSON-RPC request on the live `threadId`/`turnId` (returns
       `retryable: true, reason: "turn_not_ready"` before `turn/started` sets `turnId`).
     - `pi`: `steer` RPC command (`sendPiCommand(ctx, "steer", { message })`).
     - `claude`: `stream-json` `user` frame written to the live process stdin, coordinated with a
       grace-window `pendingSupplements` / `deferredResult` state machine so either a merged single
       `result` or paired `result` frames settle cleanly.
     - `antigravity`: remains `null` (fail-closed per ADR 0054); preflight refuses with
       `SUPPLEMENT_UNSUPPORTED` and the UI disables the form with a platform notice.
  5. **Web UI & skills:**
     - Task detail drawer's Sessions tab renders the Run Steering panel (quota counter, capability
       preflight notice, UUID `idem` submit, 4-state receipt badges, SSE partial refresh, `en`/`zh`
       i18n). `meerkat-chat`, `director`, and `meerkat-cli` skills document the surface and the
       agent prohibition.
- **Why:** Storing supplements in SQLite with DB triggers gives humans, CLI, Director, and the
  Web UI one durable source of truth and exact delivery accountability while keeping `taskd` free
  of process management and keeping unsupported runtimes honestly fail-closed.
- **Consequences:**
  - Adds migration `0019_run_supplements.sql`, two activity events (`supplement_requested`,
    `supplement_receipt`), five error codes (`NO_INFLIGHT_RUN`, `SUPPLEMENT_SELF_STEER_FORBIDDEN`,
    `SUPPLEMENT_CAP_REACHED`, `SUPPLEMENT_UNSUPPORTED`, `IMMUTABLE_RECORD`), two `.env.example`
    keys (`MEERKAT_TASKPANEL_MAX_SUPPLEMENTS_PER_RUN`, `MEERKAT_TASKPANEL_SUPPLEMENT_MAX_ATTEMPTS`),
    four HTTP routes, and `taskctl steer` / `taskctl supplement list|get|receipt`.
  - Mid-turn model or platform hot-switching remains explicitly out of scope.
