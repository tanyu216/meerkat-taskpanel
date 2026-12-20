# Rule ↔ enforcement map

Every key rule in `AGENTS.md` (included by `CLAUDE.md` via `@AGENTS.md`, § Constraints and
§ Key invariants) and in `docs/agents/`, paired with the mechanism that enforces it — a test
file, a `scripts/verify/` checker, a git hook, a CI job, or a board gate. A rule with no
mechanical guard says so: **none**, plus who catches it today. Every row above that carries
**none** (whether the whole rule or an unguarded half) collects 1-to-1 in § The backlog at the
end — the candidate list for future guard work. Each becomes its own card, and the rule's row
here is updated in the same change that adds or retires its guard.

This page is a map, not a gate: it records what enforces a rule; it does not enforce anything
itself. Everything cited is runnable or readable at the repository root. Added by BM-19
(TP-0587); inspired by the Multica convention of stating each rule's enforcement next to it.

## AGENTS.md § Constraints

| # | Rule | Enforcement | Kind |
|---|---|---|---|
| 1 | Everything that *runs* runs in the container (`npm run verify:docker`); the host does static checks only | `scripts/verify/docker.mjs` as the last gate of `.githooks/pre-push` (gate 10), and the `docker` job of CI `.github/workflows/check.yml`. The host-allowed list lives in `docs/maintenance/docker.md` § Host-allowed checks. The "not in the edit loop" half: **none** — discipline | hook + CI (discipline half: none) |
| 2 | Zero runtime dependency, no network; never `npm install` at the root | Structurally guarded in the container path: root `package.json` declares no runtime dependencies, `docker/Dockerfile` builds offline, and `test/docker.test.mjs` statically asserts the runtime stage installs nothing from a package manager. A standalone guard rejecting a local root `npm install` or a new root dependency entry: **none** — caught only when the offline container build fails at push | test + structural (root `npm install`: none) |
| 3 | `web/` is the build-time exception: committed lockfile + vendored offline npm cache | `docker/Dockerfile` runs `npm ci --offline` from `web/.vendor/npm-cache` (`npm run verify:docker` in `.githooks/pre-push` and the CI `docker` job of `.github/workflows/check.yml`), and `test/docker.test.mjs` statically asserts the offline install command and dual-architecture (`arm64` + `x64`) cache coverage. The "re-vendor after a dependency bump" step itself: **none** — the test and offline build failure are the alarms | hook + CI + test (re-vendor step: none) |
| 4 | Skills are authored source — `skills/` is the only skills tree, no generator, no committed copies | `test/scaffold.test.mjs`; `scripts/verify/skill.mjs` (in `npm run verify`, the CI `check` job on Node 22, and the CI `docker` job of `.github/workflows/check.yml`) | test + verify script |
| 5 | Migrations are append-only — never edit or delete a committed `src/core/storage/migrations/*.sql` | `scripts/verify/migrations.mjs` — run by `.githooks/pre-commit`, `npm run verify:migrations`, and the CI `docker` job of `.github/workflows/check.yml` (`docker/verify-in-container.sh` → `npm run verify`); `test/verify/migrations.test.mjs` | hook + verify script + CI + test |
| 6 | Contracts are explicit — a route, error-code or wire-field change updates the snapshot; a CLI change updates the CLI snapshot and `skills/meerkat-cli/references/cli.md` | `scripts/verify/contract.mjs` (`.githooks/pre-push` rule 1, `.githooks/pre-tag` rule 1, CI `contract` job of `.github/workflows/check.yml`, and CI `contract` job of `.github/workflows/version-gate.yml`; `--update` refreshes `test/fixtures/contract/api.snapshot.json`); `scripts/verify/cli-contract.mjs` (`.githooks/pre-push` rule 2, CI `contract` job of `.github/workflows/check.yml`; `--update` refreshes `test/fixtures/contract/cli.snapshot.json`; `test/verify/cli-contract.test.mjs` also enforces that `skills/meerkat-cli/references/cli.md` names every command and flag); `scripts/verify/route-request.mjs` (`.githooks/pre-push` rule 3, `.githooks/pre-tag` rule 2, CI `contract` job of `.github/workflows/check.yml` — declaration vs what the handler reads) | hook + verify script + CI + test |
| 7 | Commit with explicit paths (`git commit -- <path>`, never `-a`) | **none** — discipline; a sweep commit silently takes whole paths with it | none |
| 8 | Layering `cli\|server -> core -> foundation`; `src/core/domain/` imports no Node builtins | `test/core/domain/purity.test.mjs` (the four core iron rules, static source scan); `test/cli/imports.test.mjs` (`src/cli/**` never imports `src/core/storage/**`, `src/server/**` never imports `src/cli/**`, `src/foundation/**` never imports `src/core|cli|server`, and the core orchestrator DAG); `test/foundation/transport-imports.test.mjs` (the foundation transport seam depends downward only, and the surfaces reach the one seam) | test |
| 9 | Every failure is a domain error with a code, never a bare `Error` | **none** — no sweep rejects a bare `throw new Error`; the reviewer catches it | none |
| 10 | `design/` is a live oracle — prototype pages are read by tests; a container self-skip is not a pass | The oracle tests themselves: `test/design/**`, `test/web/blocks.dom.test.mjs`, `test/web/i18n.catalogue.test.mjs` (en↔zh catalogue parity). "A self-skip is not a pass": **none** mechanical — reviewer audit (`docs/agents/review-scenarios/meerkat-cli.md`) | test (audit half: none) |
| 11 | Cite `docs/architecture.md`, never the phantom `ARCHITECTURE.md`; add no new citation | **none** — reviewer scenario only ("a cited document absent from the tree at the delivered sha is a finding"); the historical citations in old test comments remain by convention | none |
| 12 | Configuration has one inventory — `.env.example` held to `src/foundation/constants.mjs`, and `taskd` + supervisor daemons share `src/foundation/config-watch.mjs` for TS-29 1-second atomic hot reload | `test/contract/config-keys.test.mjs`; `test/foundation/config-watch.test.mjs`; `test/server/config-watch.test.mjs`; `test/orchestrator/config-reload.test.mjs` | test |
| 13 | Security is four arms plus an inventory, strict in CI | `.github/workflows/security-scan.yml`: `dependency-scan` (osv-scanner + `npm audit`, `scripts/security/scan-gate.mjs` blocks CVSS ≥ 7.0), `secrets` (gitleaks + `scripts/security/scan-gate.mjs`), `sast` (CodeQL), `sbom` (syft). The manual security audit is reviewer process (`skills/reviewer/SKILL.md`, `docs/agents/review-scenarios/meerkat-cli.md`) | CI (+ reviewer process) |
| 14 | Frontend UI primitives stay on one canonical pattern (`web/src/`): zero native `<select>`, canonical form/toggle/icon/modal-close primitives, modular CSS in `@layer components`, zero `background:` shorthands, bidirectional `.td-*` class parity | `test/web/ui-primitives.test.mjs` + `web/scripts/dom-smoke.mjs` (`uiPrimitives` patrol, run via `test/web/blocks.dom.test.mjs`); itemized in § Frontend UI primitives below | test + browser smoke |

## AGENTS.md § Key invariants

| # | Rule | Enforcement | Kind |
|---|---|---|---|
| 1 | Invariants live in the database first — a trigger, mirrored by a domain check | `test/contract/invariants.test.mjs`; `test/contract/sql-parity.test.mjs` | test |
| 2 | One reader for a review card's identity — `src/foundation/review-identity.mjs` | `test/contract/review-identity-readers.test.mjs` | test |
| 3 | One reader for a handoff round marker — `src/foundation/handoff-round.mjs` | `test/contract/handoff-round-readers.test.mjs` | test |
| 4 | The supervisor speaks only `taskctl` — `src/orchestrator/**` never mutates the board through the HTTP API (one exception: the ping's read-only `GET /health`) | Direct board-module imports are blocked by `test/cli/imports.test.mjs` (`src/orchestrator` never imports `src/core`, `src/cli` or `src/server`). Sweeping `src/orchestrator/**` for direct HTTP board mutations: **none** — reviewer catches it | test (HTTP-write sweep: none) |
| 5 | A claim-cycle exit is a new attempt — the queue row records `interrupted` without spending a counter (ADR 0017) | `test/orchestrator/queue.test.mjs` ("card queue interrupted rows"); `test/orchestrator/interrupts.test.mjs`; `test/orchestrator/session-pool.test.mjs` (`a claim-cycle exit stops the turn (TP-0125)`); `test/orchestrator/subscribe.test.mjs` (`claim-cycle exits write an interrupt request`) | test |

## docs/agents/ — branch-worktree-workflow.md

| Rule | Enforcement | Kind |
|---|---|---|
| The integration branch is the only development branch; `main` advances only by merging it, after the user confirms | `.githooks/pre-push` (rule 9 — refuses a direct `main` push locally) + GitHub branch protection (authoritative server-side enforcement on `main`). The "only after the user confirms" half: **none** — process | hook + branch protection (confirm half: none) |
| `CHANGELOG.md` is written only on `release/vX.Y.Z`; a tag's section must be filled | `scripts/verify/changelog.mjs` (`npm run verify:changelog`; `--strict` in `.githooks/pre-push` rule 8 and `.githooks/pre-tag` rule 5); `.github/workflows/version-gate.yml` (authoritative tag-push CI gate running `scripts/verify/tag-version.mjs --on-main`, `scripts/verify/version.mjs`, `scripts/verify/changelog.mjs --strict` and `scripts/verify/contract.mjs`); `test/verify/changelog.test.mjs`. Which branch authored a section: **none** — hooks and CI check tags, not authorship | hook + CI + verify script + test (authorship: none) |
| Rule 1 — Parallel work never happens in the primary checkout; it happens under `.worktrees/` | The worktree guard `src/foundation/worktree-guard.mjs` (`PreToolUse`/`tool_call` hook policy denying writes to the protected primary checkout; a project opts in by carrying `docs/agents/branch-worktree-workflow.md`); `test/foundation/worktree-guard.test.mjs` | hook guard + test |
| Rule 2 — Worktree ownership partition: `lane/<ref>…` belongs to the loop; a session never creates, reuses, commits to or deletes a lane worktree | `src/foundation/worktree.mjs` (`WORKTREE_CODES.LOOP_OWNED` — refuses `lane/` in `create`/`leave` and skips lanes in `sweep`), wired into `src/cli/commands/worktree.mjs`; `test/foundation/worktree.test.mjs` and `test/cli/worktree.test.mjs` | CLI guard + test |
| Rule 4 — Landing order and lane close-out: merge first, then `git worktree remove`, then the lane branch; a dirty worktree is never removed; orphan lanes wait out a grace | The loop's landing and patrol, `src/orchestrator/workspace.mjs`; `test/orchestrator/workspace.test.mjs` | loop behaviour + test |
| Rule 5 — `.worktrees/` and `.claude/worktrees/` belong in `.gitignore` and `.dockerignore`; a session worktree is never registered in `workspaces.json` | Three mechanical guards enforce `.worktrees/`: `test/scaffold.test.mjs` (asserts `.gitignore` contains `.worktrees/`), `test/docker.test.mjs` (asserts `.dockerignore` contains `.worktrees`), and `src/foundation/worktree.mjs` (`WORKTREE_CODES.NOT_IGNORED` refuses creation when `.worktrees/` is not gitignored; tested by `test/foundation/worktree.test.mjs` and `test/cli/worktree.test.mjs`). `.claude/worktrees/` ignore entries and non-registration of session worktrees in `workspaces.json`: **none** dedicated — static config / loop patrol | CLI guard + test (`.claude/worktrees/` & `workspaces.json`: none) |
| Rule 6 — Off switch: deleting this file removes the project from the guard's protected set | By construction: the guard's opt-in reads `docs/agents/branch-worktree-workflow.md`'s existence (`src/foundation/worktree-guard.mjs`); existing worktrees are never deleted by the act | guard, by construction |

## docs/agents/ — create-card.md

| Rule | Enforcement | Kind |
|---|---|---|
| A card is the work a role owns; outside the roles is outside the board | **none** — routing convention; the board accepts any create and routing decides | none |
| No project default acceptance mode; a review card is always `off` | The vocabulary is board-enforced: the closed `ACCEPTANCE_MODE` set (`src/foundation/board-vocabulary.mjs`, allowed values in `src/core/storage/repositories/tasks.mjs`) with the create resolver's `auto` fallback (`src/core/domain/task.mjs`). The "state the mode explicitly here" choice: **none** — convention | board schema (choice: none) |
| A card's `--description` is Markdown (`##` heading + list/table/code block) | **none** — the doc itself states it is an author contract, not validation | none |
| Acceptance items name the affected suites, never `npm run check` or the push-time container gate | **none** — reviewer judgement at delivery | none |

## docs/agents/ — decision-policy.md

| Rule | Enforcement | Kind |
|---|---|---|
| ADR acceptance / durable rule change — an accepted ADR or a TS rule change; decider: human | **none** — human decision process; no board or CI check blocks an ADR or TS rule change | none |
| Evolution E2 carve-out — goal, evaluation commands and `max_rounds` are human-only; frozen criteria are append-only; the director may append 1..3 criteria within the 128 total (ADR 0037), any other agent's append is refused | The board's append authority: enforced in `src/core/commands/tasks.mjs`, tested by `test/core/commands/evolution.test.mjs` (human append, refusal while the baseline is locked) and `test/core/commands/tasks.test.mjs`; container and shape contracts in `test/contract/evolution-container.test.mjs`, `test/contract/evolution-shape.test.mjs`. ADR 0027 and ADR 0037 record the decision | board gate + test |

## docs/agents/ — domain.md

| Rule | Enforcement | Kind |
|---|---|---|
| Read `GLOSSARY.md` and the touching ADRs before exploring; use the glossary's vocabulary; flag ADR conflicts explicitly | **none** — guidance; nothing scans an output for vocabulary drift | none |

## docs/agents/ — epic-graphs.md

| Rule | Enforcement | Kind |
|---|---|---|
| A graph carries its epic-level `Epic mode:` line, unique acyclic `depends_on`, at most 8 stages, and per-stage acceptance seeds | `test/skill/epic-graph-doc.test.mjs` parses this project's graph doc and asserts the format; the recipe in the installed `meerkat-cli` skill applies it at create time | test (+ recipe) |
| A graph is guidance, not board data — `taskd` never reads it | **none** — by design | none |

## docs/agents/ — incident-to-rule.md

| Rule | Enforcement | Kind |
|---|---|---|
| A fixed defect leaves one rule, one companion test, or a named known debt (the incident → rule → companion test flow) | **none** — process / reviewer discipline; no automated check requires a rule-and-test pair on a fix | none |
| Born rule — a phrase a test pins contiguously stays on one line (edit around it, never through it) | `test/skill/installability.test.mjs` (matches ``call the `meerkat-cli` board skill`` contiguously across `skills/`); `test/skill/roles.test.mjs` (matches contiguous workflow headings and phrases across each role's `SKILL.md` and `role.json`) | test |
| Born rule — closing or interrupting a resident agent child process escalates to `SIGKILL` on real OS exit checks and retains `pid`/`pidStart` with `leaked=true` whenever exit is unconfirmed (TP-0799) | `test/orchestrator/kind-session.test.mjs`; `test/orchestrator/interrupts.test.mjs`; `test/orchestrator/session-pool.test.mjs`; `test/orchestrator/doctor.test.mjs` | test |
| Born rule — one queue row per `<card>-<role>` and every turn settle / redelivery / terminal-card reap & reconcile closes `running` board sessions regardless of resident pool child pid (TP-0806) | `test/orchestrator/queue.test.mjs`; `test/orchestrator/session-pool.test.mjs`; `test/orchestrator/session-drains.test.mjs`; `test/orchestrator/board-session.test.mjs`; `test/core/commands/commands.test.mjs` | test |
| Born rule — resident agent children run in an independent POSIX process group (`-pid` cleanup with Windows & self-kill guards), `sessions` Sets delete closed/exited/failed handles, and JSON-RPC `servers` Maps evict/terminate dead or handshake-failed live servers and idle servers at `size === 0` while preserving unexited leaked PIDs in `pool.pids` (TP-0800) | `test/orchestrator/kind-session.test.mjs`; `test/orchestrator/codex-session.test.mjs`; `test/orchestrator/antigravity-session.test.mjs` | test |
| Born rule — internal core commands stamping partial task metadata (`holdTask`, `settleReview`, `evolutionEpochMeta`) merge current `meta` inside the transaction before calling `updateTask` or `moveCas` (TP-0839) | `test/core/commands/tasks.test.mjs`; `test/server/routes.test.mjs`; `test/cli/issue.test.mjs` | test |
| Born rule — session removal/replacement paths close active entries via `closeEntry` (retaining `leaked: true` tombstones), per-session `kindPool.pids` and dead PIDs never pollute `managedPids` while `scanOrphans` closes dangling handles, `reapVerifiedPids` signals POSIX process groups (`-pid`), and `doctor` reports detached/excess child PID details in `attention_reasons` (TP-0843) | `test/orchestrator/session-pool.test.mjs`; `test/orchestrator/session-drains.test.mjs`; `test/orchestrator/process-reaper.test.mjs`; `test/orchestrator/doctor.test.mjs` | test |
| Born rule — `sessions.set`/`sessions.delete` and async `spawn`/`fork` in `src/orchestrator/**` are restricted to whitelisted lifecycle functions, crash-restart `reapPreviousChildren` covers `managedPids`/`managedPidMeta` fail-closed, `tick` runs `evictIdle`/`scanOrphans` during `enospcCircuit.open` without disk write storms, `rekeyWorkerEntry`/`invalidateKind`/`runCliAsync`/`streamCli` close or persist tombstones cleanly, and `reapVerifiedPids`/`terminateChildProcess` reap detached POSIX grandchild subtrees (TP-0847) | `test/contract/session-lifecycle-guards.test.mjs` (Layer 1 static contract); `test/orchestrator/fake-process-table.mjs` (Layer 2 zero-leak fixture); `test/orchestrator/session-pool.test.mjs`; `test/orchestrator/session-drains.test.mjs`; `test/orchestrator/kind-session.test.mjs`; `test/orchestrator/orphan-recovery.test.mjs`; `test/orchestrator/stream-cli.test.mjs`; `test/orchestrator/process-reaper.test.mjs` | static contract + test |
| Known debt — ADR numbers are one hand-written sequence (`docs/adr/00NN-*` can collide across parallel lanes) | **none** — discipline before merging the integration branch (diff `docs/adr/`, renumber collisions) | none |

## docs/agents/ — issue-tracker.md

| Rule | Enforcement | Kind |
|---|---|---|
| Claim exactly one, keep the heartbeat fresh, deliver a report for the round, route questions through the ladder | Board gates: the delivery gate `src/core/domain/delivery-gate.mjs` (`in_review` without a current-round report is refused; `test/core/domain/delivery-gate.test.mjs`); single-holder claims (`src/core/domain/claim.mjs`, `test/core/domain/claim.test.mjs` — the same actor's fresh claim is reused, never duplicated); the stall watch `src/foundation/stall-watch.mjs` (`test/orchestrator/stall-watch.test.mjs` — an un-pulsed claim reads as abandoned) | board gate + test |
| Never write the board's SQLite file or HTTP API directly; never edit an exported brief | **none** — convention; the same discipline as the supervisor's `taskctl`-only rule (§ Key invariants 4) | none |

## docs/agents/ — string-literals.md

| Rule | Enforcement | Kind |
|---|---|---|
| A business value is declared in the module that owns its enumeration; duplicates count against a baseline that only goes down; every baseline pair has a register row | `scripts/verify/business-strings.mjs` (`npm run verify`, `.githooks/pre-push` rule 6, CI `check` job on Node 22 and CI `docker` job of `.github/workflows/check.yml`) against the baseline `test/fixtures/business-strings.baseline.json`; the register/baseline cross-checks in `test/verify/business-strings.test.mjs` | hook + verify script + CI + test |
| The loop vocabularies (`src/foundation/loop-state.mjs`) sit outside that gate and get their own sweep | `test/verify/loop-vocabulary-literals.test.mjs` | test |
| The browser mirror (`web/src/lib/board-enums.js`) stays in lockstep with the domain | `test/web/enums.drift.test.mjs` | test |

## docs/agents/ — triage-labels.md

| Rule | Enforcement | Kind |
|---|---|---|
| The five triage roles map to the tracker's label strings; a label is named on a card, never created up front | **none** — the registry grows when a card first names a label; `taskctl labels list` is read-only | none |

## docs/agents/ — review-scenarios/meerkat-cli.md

| Rule | Enforcement | Kind |
|---|---|---|
| The reviewer's repo scenario — contracts, data, design, security, evidence, coverage, release | Reviewer process (`skills/reviewer/SKILL.md`); the underlying mechanisms are the checkers this map already names (contract, route-request, cli-contract, migrations, paths, signposts, business-strings) plus `scripts/verify/coverage.mjs` and `.github/workflows/security-scan.yml`. New or changed scenario files are written through the installed `coding-init` skill, never by a card by hand | process + the named checkers |

## docs/agents/ — review-scenarios/evolution.md

| Rule | Enforcement | Kind |
|---|---|---|
| The evolution synthesis review — frozen criteria only, observable commands, the rollup's two sections, the round ledger | Reviewer process; the underlying data gates are `test/contract/evolution-gate.test.mjs`, `test/contract/evolution-shape.test.mjs`, `test/contract/evolution-container.test.mjs` and the append authority in `test/core/commands/evolution.test.mjs` | process + test |

## Frontend UI primitives (`web/src/`)

| Rule | Enforcement | Kind |
|---|---|---|
| Form, toggle, icon and modal close primitives follow one canonical pattern (`td-textarea` on `<textarea>` except `MarkdownEditor`; `input input-sm td-input` on every text/search `<input>` with zero whitelist — `ComboField.vue` adds `.td-input-flat` + 3px focus halo; `toggle toggle-sm td-toggle` on toggles; `td-iconbtn` + `<svg class="td-icon">` on `[data-modal-close]`; no `background:` shorthand on form override classes; `.td-icon` default 16×16px and defined `td-icon-*` modifiers; `:aria-invalid` on validated fields) | `test/web/ui-primitives.test.mjs` (browser-free static scan of `web/src/**/*.vue` and `web/src/styles/**/*.css`) + `web/scripts/dom-smoke.mjs` (`uiPrimitives` patrol verifying visible `svg.td-icon` bounds 10–28px and focused form fields carry no daisyUI `2px solid` outline, run via `test/web/blocks.dom.test.mjs`) | test + browser smoke |
| Single-select dropdowns use `web/src/components/ui/UiSelect.vue` (`<details class="dropdown" data-dismiss-on-outside>` + `.td-label-trigger` + `.td-details-menu` with `aria-selected="true"` highlighting and `:focus-visible` halo); native `<select>` in `web/src/**/*.vue` and `.td-select` / `.td-routing-kind-select` CSS rules are forbidden (TP-0780) | `test/web/ui-primitives.test.mjs` + `web/scripts/dom-smoke.mjs` (B10 composer + `uiPrimitives` patrol) + `web/scripts/llm-routing-dom.mjs` (B28 platform selector, run via `test/web/blocks.dom.test.mjs`) | test + browser smoke |
| All five modal surfaces (`ConfirmDialog`, `CreateProjectModal`, `CreateTaskModal`, `AccessPanel`, `DetailDrawer` reopen/send-back) use `web/src/components/ui/UiModal.vue` with dark-theme `.td-modal-panel` border and retired `.td-access-scrim` / `.td-scrim` rules; floating menu open/Escape/outside-click/`aria-expanded` interaction is shared via `web/src/composables/useFloatingMenu.js` across `RoutingRulesPanel`, `ComboField`, and `DetailDetailsTab` (TP-0781 / TP-0783) | `test/web/ui-primitives.test.mjs` + `test/web/use-floating-menu.test.mjs` + `web/scripts/dom-smoke.mjs` (`uiPrimitives` patrol + modal legs) + `web/scripts/combo-menu-geometry.mjs` (`C-COMBO-1` 23/23, run via `test/web/blocks.dom.test.mjs`) | test + browser smoke |
| Modular CSS & bidirectional `.td-*` class guard: `web/src/styles/app.css` is a pure `@import`/`@plugin` entry (`themes: false` on daisyUI), `web/src/styles/primitives.css` declares brand primitives inside `@layer components`, zero `background:` shorthands exist in `web/src/styles/**/*.css`, every `td-*` class referenced in Vue templates or JS HTML builders is defined in CSS (no ghost classes), and every `.td-*` defined in CSS is referenced (no dead classes) (TP-0782) | `test/web/ui-primitives.test.mjs` + `test/web/blocks.bundle.test.mjs` | test |
| `DetailDrawer.vue` remains a slim shell/orchestrator delegating to 9 focused subcomponents under `web/src/components/detail/` (`DetailHeader.vue`, `DetailDetailsTab.vue`, `DetailRelationsTab.vue`, `DetailActivityTab.vue`, `DetailReportsTab.vue`, `DetailAcceptanceTab.vue`, `DetailLeftoversTab.vue`, `DetailSessionsTab.vue`, `DetailAttachmentPreview.vue`), preserving all `data-detail-*` / `data-session-*` / `data-comment-*` / `data-attachment-*` contract hooks and unidirectional props/emits flow (TP-0783) | `test/web/ui-primitives.test.mjs` + `test/web/live-badge.test.mjs` + `test/web/kind-badge.test.mjs` + `test/web/stall-badge.test.mjs` + `test/web/session-workspace.test.mjs` + `test/web/blocks.bundle.test.mjs` + `web/scripts/dom-smoke.mjs` (run via `test/web/blocks.dom.test.mjs`) | test + browser smoke |
| Non-clipping toolbar & action icon controls use daisyUI `.tooltip` with explicit anti-overflow direction (`tooltip-bottom` / `tooltip-top` / `tooltip-left` + `tooltip-start` / `tooltip-end`), reactive `:data-tip` (`en`/`zh` sync), preserved `aria-label` / `data-i18n-title`, and zero duplicate native `title`; `overflow: hidden/auto/clip` truncation & scroll containers retain native `title` in `RETAINED_NATIVE_TITLE_BOUNDARIES` and forbid CSS `.tooltip` clipping (TP-0787) | `test/web/ui-primitives.test.mjs` + `web/scripts/dom-smoke.mjs` (`uiPrimitives` tooltip direction, `en`/`zh` `data-tip` sync & zero viewport horizontal overflow patrol, run via `test/web/blocks.dom.test.mjs`) | test + browser smoke |

## The backlog — rules with no mechanical guard

Every row above marked **none** (whole rule or unguarded half) collects here 1-to-1. These are
candidates for their own guard cards — not work this card does.

| Rule | Where stated | Who catches it today |
|---|---|---|
| The container gate is not run in the edit loop | AGENTS.md § Constraints 1 (half) | discipline |
| Never run `npm install` at the root / no standalone root-dependency check | AGENTS.md § Constraints 2 (half) | offline container build fails at push |
| Re-vendor `web/.vendor/npm-cache` after a dependency bump | AGENTS.md § Constraints 3 (half) | `test/docker.test.mjs` and offline image build fail after the bump |
| Commit with explicit paths | AGENTS.md § Constraints 7 | discipline; a reviewer notices swept paths |
| Every failure is a domain error with a code | AGENTS.md § Constraints 9 | reviewer |
| `design/` self-skip in the container is not a pass | AGENTS.md § Constraints 10 (half) | reviewer audit (`docs/agents/review-scenarios/meerkat-cli.md`) |
| Cite the live document, never `ARCHITECTURE.md` | AGENTS.md § Constraints 11 | reviewer scenario ("absent document is a finding") |
| The supervisor speaks only `taskctl` (no HTTP board writes from `src/orchestrator/**`) | AGENTS.md § Key invariants 4 (half) | reviewer; no HTTP-write sweep exists |
| Release-line advance only after the user confirms | branch-worktree-workflow.md (half) | process |
| `CHANGELOG.md` authorship on the release branch only | branch-worktree-workflow.md (half) | tag hook and CI check the section, not the branch |
| `.claude/worktrees/` ignore entries / no `workspaces.json` registration for session worktrees | branch-worktree-workflow.md rule 5 (half) | static config; loop patrol |
| Card = the work a role owns (routing) | create-card.md | routing convention |
| Acceptance mode stated explicitly when `off`/`human` | create-card.md (half) | convention |
| Description is Markdown (author contract) | create-card.md | drawer renders as Markdown; nothing rejects |
| Acceptance items observe the lane (suites, not the whole suite) | create-card.md | reviewer judgement |
| ADR acceptance / durable rule change (`decider: human`) | decision-policy.md | human decision process |
| Glossary/ADR reading discipline | domain.md | reviewer; vocabulary drift |
| Graphs are guidance, not board data | epic-graphs.md | by design |
| Incident → rule → companion test flow on every fix | incident-to-rule.md | process / reviewer discipline |
| ADR numbering collision across parallel lanes (`docs/adr/00NN-*`) | incident-to-rule.md (known debt) | discipline before merging the integration branch |
| Never write the board SQLite/HTTP directly; never edit an exported brief | issue-tracker.md | convention (same discipline as § Key invariants 4) |
| Triage label vocabulary | triage-labels.md | registry grows on use |
