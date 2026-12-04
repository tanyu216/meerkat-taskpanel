# Rule ↔ enforcement map

Every key rule in `CLAUDE.md` (§ Constraints, § Key invariants) and in `docs/agents/`, paired
with the mechanism that enforces it — a test file, a `scripts/verify/` checker, a git hook, a
CI job, or a board gate. A rule with no mechanical guard says so: **none**, plus who catches it
today. The **none** rows (§ The backlog at the end) are the candidate list for future guard
work — each becomes its own card, and the rule's row here is updated in the same change that
adds or retires its guard.

This page is a map, not a gate: it records what enforces a rule; it does not enforce anything
itself. Everything cited is runnable or readable at the repository root. Added by BM-19
(TP-0587); inspired by the Multica convention of stating each rule's enforcement next to it.

## CLAUDE.md § Constraints

| # | Rule | Enforcement | Kind |
|---|---|---|---|
| 1 | Everything that *runs* runs in the container (`npm run verify:docker`); the host does static checks only | `scripts/verify/docker.mjs` as the last gate of `.githooks/pre-push`, and the docker job of CI `.github/workflows/check.yml`. The host-allowed list lives in `docs/maintenance/docker.md` § Host-allowed checks. The "not in the edit loop" half: **none** — discipline | hook + CI (discipline half: none) |
| 2 | Zero runtime dependency, no network; never `npm install` at the root | **none** as a named guard — enforced structurally: the root `package.json` declares no dependencies and the container suite builds offline (`docker/Dockerfile`, "nothing is installed, nothing is fetched"), so a new runtime import fails `npm run verify:docker` at push | none (structural) |
| 3 | `web/` is the build-time exception: committed lockfile + vendored offline npm cache | The image build itself: `docker/Dockerfile` runs `npm ci --offline` from `web/.vendor/npm-cache`; a stale cache fails the build, i.e. `npm run verify:docker` (pre-push, CI docker job). The "re-vendor after a dependency bump" step: **none** — the offline build failure is the only alarm | hook + CI (re-vendor step: none) |
| 4 | Skills are authored source — `skills/` is the only skills tree, no generator, no committed copies | `test/scaffold.test.mjs`; `scripts/verify/skill.mjs` (in `npm run verify` and the CI check job) | test + verify script |
| 5 | Migrations are append-only — never edit or delete a committed `src/core/storage/migrations/*.sql` | `scripts/verify/migrations.mjs` — run by `.githooks/pre-commit`, `npm run verify:migrations` and the CI check job; `test/verify/migrations.test.mjs` | hook + verify script + test |
| 6 | Contracts are explicit — a route, error-code or wire-field change updates the snapshot; a CLI change updates the CLI snapshot and `cli.md` | `scripts/verify/contract.mjs` (pre-push, CI check job; `--update` refreshes `test/fixtures/contract/api.snapshot.json`); `scripts/verify/route-request.mjs` (pre-push, CI — declaration vs what the handler reads); `scripts/verify/cli-contract.mjs` (CI check job; `test/verify/cli-contract.test.mjs` also enforces that `skills/meerkat-cli/references/cli.md` names every command and flag) | verify script + test |
| 7 | Commit with explicit paths (`git commit -- <path>`, never `-a`) | **none** — discipline; a sweep commit silently takes whole paths with it | none |
| 8 | Layering `cli\|server -> core -> foundation`; `src/core/domain/` imports no Node builtins | `test/core/domain/purity.test.mjs` (the four core iron rules, static source scan); `test/foundation/transport-imports.test.mjs` (the foundation transport seam depends downward only, and the surfaces reach the one seam) | test |
| 9 | Every failure is a domain error with a code, never a bare `Error` | **none** — no sweep rejects a bare `throw new Error`; the reviewer catches it | none |
| 10 | `design/` is a live oracle — prototype pages are read by tests; a container self-skip is not a pass | The oracle tests themselves: `test/design/**`, `test/web/blocks.dom.test.mjs`, `test/web/i18n.catalogue.test.mjs` (en↔zh catalogue parity). "A self-skip is not a pass": **none** mechanical — reviewer audit (`docs/agents/review-scenarios/meerkat-cli.md`) | test (audit half: none) |
| 11 | Cite `docs/architecture.md`, never the phantom `ARCHITECTURE.md`; add no new citation | **none** — reviewer scenario only ("a cited document absent from the tree at the delivered sha is a finding"); the historical citations in old test comments remain by convention | none |
| 12 | Configuration has one inventory — `.env.example` held to `src/foundation/constants.mjs` | `test/contract/config-keys.test.mjs` | test |
| 13 | Security is four arms plus an inventory, strict in CI | `.github/workflows/security-scan.yml`: dependency scan (osv-scanner + `npm audit`, CVSS ≥ 7.0 blocks), secret gate, CodeQL SAST, SBOM (syft). The checklist audit is the reviewer's `skills/reviewer/references/security-checklist.md` | CI (+ reviewer process) |

## CLAUDE.md § Key invariants

| # | Rule | Enforcement | Kind |
|---|---|---|---|
| 1 | Invariants live in the database first — a trigger, mirrored by a domain check | `test/contract/invariants.test.mjs`; `test/contract/sql-parity.test.mjs` | test |
| 2 | One reader for a review card's identity — `src/foundation/review-identity.mjs` | `test/contract/review-identity-readers.test.mjs` | test |
| 3 | One reader for a handoff round marker — `src/foundation/handoff-round.mjs` | `test/contract/handoff-round-readers.test.mjs` | test |
| 4 | The supervisor speaks only `taskctl` — `src/orchestrator/**` never mutates the board through the HTTP API (one exception: the ping's read-only `GET /health`) | **none** — no test sweeps `src/orchestrator/**` for HTTP board writes | none |
| 5 | A claim-cycle exit is a new attempt — the queue row records `interrupted` without spending a counter (ADR 0017) | `test/orchestrator/queue.test.mjs` ("card queue interrupted rows"); `test/orchestrator/board-session.test.mjs` | test |

## docs/agents/ — branch-worktree-workflow.md

| Rule | Enforcement | Kind |
|---|---|---|
| The integration branch is the only development branch; `main` advances only by merging it, after the user confirms | `.githooks/pre-push` refuses a direct `main` push (rule 9 in the hook header); CI `.github/workflows/version-gate.yml` is authoritative for the same rule. The "only after the user confirms" half: **none** — process | hook + CI (confirm half: none) |
| `CHANGELOG.md` is written only on `release/vX.Y.Z`; a tag's section must be filled | `scripts/verify/changelog.mjs` (`npm run verify:changelog`; `--strict` in `.githooks/pre-push` and `pre-tag`); `test/verify/changelog.test.mjs`. Which branch authored a section: **none** — the hook checks tags, not authorship | verify script + test (authorship: none) |
| Worktree ownership partition — `lane/<ref>…` belongs to the loop; a session never creates, reuses, commits to or deletes a lane worktree | The worktree guard `src/foundation/worktree-guard.mjs` — a project opts in by carrying this very file — wired into the `taskctl worktree` commands (`src/cli/commands/worktree.mjs`); `test/foundation/worktree-guard.test.mjs` | CLI guard + test |
| Landing order and lane close-out — merge first, then `git worktree remove`, then the lane branch; a dirty worktree is never removed; orphan lanes wait out a grace | The loop's landing and patrol, `src/orchestrator/workspace.mjs`; `test/orchestrator/workspace.test.mjs` | loop behaviour + test |
| `.worktrees/` is gitignored and a session worktree is never registered in `workspaces.json` | **none** dedicated — the ignore entries are static config; the registration rule has no test of its own | none |
| Off switch — deleting this file removes the project from the guard's protected set | By construction: the guard's opt-in reads this file's existence (header of `src/foundation/worktree-guard.mjs`); existing worktrees are never deleted by the act | guard, by construction |

## docs/agents/ — create-card.md

| Rule | Enforcement | Kind |
|---|---|---|
| A card is the work a role owns; outside the roles is outside the board | **none** — routing convention; the board accepts any create and `meerkat-director` routes | none |
| No project default acceptance mode; a review card is always `off` | The vocabulary is board-enforced: the closed `ACCEPTANCE_MODE` set (`src/foundation/board-vocabulary.mjs`, allowed values in `src/core/storage/repositories/tasks.mjs`) with the create resolver's `auto` fallback (`src/core/domain/task.mjs`). The "state the mode explicitly here" choice: **none** — convention | board schema (choice: none) |
| A card's `--description` is Markdown (`##` heading + list/table/code block) | **none** — the doc itself states it is an author contract, not validation | none |
| Acceptance items name the affected suites, never `npm run check` or the push-time container gate | **none** — reviewer judgement at delivery | none |

## docs/agents/ — decision-policy.md

| Rule | Enforcement | Kind |
|---|---|---|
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

## docs/agents/ — issue-tracker.md

| Rule | Enforcement | Kind |
|---|---|---|
| Claim exactly one, keep the heartbeat fresh, deliver a report for the round, route questions through the ladder | Board gates: the delivery gate `src/core/domain/delivery-gate.mjs` (`in_review` without a current-round report is refused; `test/core/domain/delivery-gate.test.mjs`); single-holder claims (`src/core/domain/claim.mjs` — the same actor's fresh claim is reused, never duplicated); the stall watch `src/foundation/stall-watch.mjs` (an un-pulsed claim reads as abandoned) | board gate + test |
| Never write the board's SQLite file or HTTP API directly; never edit an exported brief | **none** — convention; the same discipline as the supervisor's `taskctl`-only rule (§ Key invariants 4) | none |

## docs/agents/ — string-literals.md

| Rule | Enforcement | Kind |
|---|---|---|
| A business value is declared in the module that owns its enumeration; duplicates count against a baseline that only goes down; every baseline pair has a register row | `scripts/verify/business-strings.mjs` (`npm run verify`, `.githooks/pre-push`, CI check job) against the baseline `test/fixtures/business-strings.baseline.json`; the register/baseline cross-checks in `test/verify/business-strings.test.mjs` | verify script + test |
| The loop vocabularies (`src/foundation/loop-state.mjs`) sit outside that gate and get their own sweep | `test/verify/loop-vocabulary-literals.test.mjs` | test |
| The browser mirror (`web/src/lib/board-enums.js`) stays in lockstep with the domain | `test/web/enums.drift.test.mjs` | test |

## docs/agents/ — triage-labels.md

| Rule | Enforcement | Kind |
|---|---|---|
| The five triage roles map to the tracker's label strings; a label is named on a card, never created up front | **none** — the registry grows when a card first names a label; `taskctl labels list` is read-only | none |

## docs/agents/ — review-scenarios/meerkat-cli.md

| Rule | Enforcement | Kind |
|---|---|---|
| The reviewer's repo scenario — contracts, data, design, security, evidence, coverage, release | Reviewer process (`skills/reviewer`); the underlying mechanisms are the checkers this map already names (contract, route-request, cli-contract, migrations, paths, signposts, business-strings) plus `scripts/verify/coverage.mjs` and `.github/workflows/security-scan.yml`. New or changed scenario files are written through the installed `coding-init` skill, never by a card by hand | process + the named checkers |

## docs/agents/ — review-scenarios/evolution.md

| Rule | Enforcement | Kind |
|---|---|---|
| The evolution synthesis review — frozen criteria only, observable commands, the rollup's two sections, the round ledger | Reviewer process; the underlying data gates are `test/contract/evolution-gate.test.mjs`, `test/contract/evolution-shape.test.mjs`, `test/contract/evolution-container.test.mjs` and the append authority in `test/core/commands/evolution.test.mjs` | process + test |

## The backlog — rules with no mechanical guard

Each row above marked **none** collects here. These are candidates for their own guard cards —
not work this card does.

| Rule | Where stated | Who catches it today |
|---|---|---|
| Commit with explicit paths | CLAUDE.md § Constraints 7 | discipline; a reviewer notices swept paths |
| Every failure is a domain error with a code | CLAUDE.md § Constraints 9 | reviewer |
| Cite the live document, never `ARCHITECTURE.md` | CLAUDE.md § Constraints 11 | reviewer scenario ("absent document is a finding") |
| The container gate is not run in the edit loop | CLAUDE.md § Constraints 1 (half) | discipline |
| Re-vendor `web/.vendor/npm-cache` after a dependency bump | CLAUDE.md § Constraints 3 (half) | the offline image build fails at push |
| Release-line advance only after the user confirms | branch-worktree-workflow.md | process |
| `CHANGELOG.md` authorship on the release branch only | branch-worktree-workflow.md | the tag hook checks the section, not the branch |
| `.worktrees/` ignore entries / no `workspaces.json` registration | branch-worktree-workflow.md rule 5 | static config; loop patrol reports |
| Card = the work a role owns (routing) | create-card.md | `meerkat-director` routing |
| Acceptance mode stated explicitly when `off`/`human` | create-card.md | convention |
| Description is Markdown (author contract) | create-card.md | drawer renders as Markdown; nothing rejects |
| Acceptance items observe the lane (suites, not the whole suite) | create-card.md | reviewer judgement |
| Glossary/ADR reading discipline | domain.md | reviewer; vocabulary drift |
| Graphs are guidance, not board data | epic-graphs.md | by design |
| Never write the board SQLite/HTTP directly; never edit an exported brief | issue-tracker.md | convention (supervisor's `taskctl`-only rule) |
| Triage label vocabulary | triage-labels.md | registry grows on use |
| The supervisor speaks only `taskctl` | CLAUDE.md § Key invariants 4 | reviewer; no sweep exists |
