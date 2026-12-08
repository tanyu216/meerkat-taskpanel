# 0054 — Adapter capabilities are optional fail-closed callbacks with an opt-in undetectable list

- **Status:** Proposed (2026-12-08) — recorded by TP-0584 (BM-11).
- **Context:** Resident session adapters (`claude`, `codex`, `pi`, `antigravity`) differ in what
  protocol signals they can genuinely observe:
  1. `createPerSessionAdapter` silently attached a default `SIGINT`/`SIGTERM` interrupt and
     `createJsonRpcAdapter` silently turned an omitted `interrupt` into a no-op success, hiding
     undeclared capabilities instead of failing closed.
  2. `createSessionHarness` reduced resume verification to a single boolean (`resumeFailed`),
     marking every pre-settlement failure on a resumed handle as a resume failure and giving no
     way to separate "checked and accepted" from "unable to determine" without error-text regexes.
  3. Downstream work (`BM-09` resume poisoning, `BM-10` tool-aware watchdog with
     `TerminalObserved` exemption, `BM-12` mid-turn steering) requires one shared capability seam
     whose missing (`null`) entries carry explicit fail-closed semantics.
- **Decision:** Model resident adapter capabilities as optional nullable callbacks on
  `SessionHandle.capabilities` (`src/orchestrator/adapter-capabilities.mjs`, wired by
  `src/orchestrator/kind-session.mjs`) and expose four fail-closed invokers:
  - `supplement` — mid-turn steering input (`null` → `{ ok: false, supported: false, reason: "capability_unsupported" }`). Undeclared (`null`) on all four existing adapters until BM-12.
  - `terminalObserved` — protocol terminal frame observed during the current turn (`null` → `{ observed: false, supported: false }`, never exempting an uninstrumented adapter from hang detection). Declared on `claude` (`result`), `codex` (`turn/completed`), `antigravity` (`session/prompt` response), and `pi` (`agent_settled`).
  - `resumeRejected` — tri-state verdict `RESUME_VERDICT` (`rejected` | `not_rejected` | `unknown`). `null`, thrown errors, or malformed returns fail closed to `{ verdict: "unknown", checked: false, rejected: false }`.
  - `interrupt` — graceful in-flight turn cancel (`null` → `{ ok: false, supported: false }`). Adapters must explicitly declare `interrupt` (e.g. `claude` opts into `interruptWithSignal`); factories no longer synthesize silent defaults.
  - **Opt-in undetectable list (`RESUME_REJECTION_UNDETECTABLE_KINDS`):** Backends whose wire
    protocol cannot distinguish resuming an existing conversation from opening a new one with the
    same id explicitly opt into `RESUME_REJECTION_UNDETECTABLE_KINDS` (`pi`). Both
    `createSessionCapabilities` and `invokeResumeRejected` force opted-in backends to fail closed
    as `unknown` (`optInUndetectable: true`, `reason: "backend_undetectable_opt_in"`).
  - **Backends outside the opt-in list (`claude`, `codex`, `antigravity`):** Distinguish
    `not_rejected` (`checked: true`, protocol confirmed matching session/thread id), `rejected`
    (`checked: true`, server RPC rejection tagged with `fromServer` + `rpcMethod` or mismatched
    session/thread id), and `unknown` (`checked: false`, spawn/`initialize`/crash before protocol
    verification or fresh session) with zero stderr prose guessing.
- **Why:** Modeling absent capabilities as `null` with fail-closed invokers eliminates silent
  fail-open defaults and prevents unverified transport crashes or undetectable backends from being
  treated optimistically as `not_rejected` or heuristically guessed as `rejected`.
- **Consequences:**
  - `TurnOutcome` keeps `resumeFailed` backward-compatible while adding `terminalObserved` and
    `resumeVerdict`; `SessionHandle` exposes `actorKind` and frozen `capabilities`, and each pool
    exposes `declaredCapabilities`.
  - `session-drains.mjs` calls `invokeInterrupt` on capability-bearing handles and logs an
    explicit warning (`interrupt_capability_unsupported`) when `interrupt` is undeclared.
  - No board schema, HTTP route, CLI surface, migration, or `.env.example` key changes.
