# The project rules under `docs/agents/`

Step 4. A project that works as a card board reads its own rules from `docs/agents/`. Write them
once there; they are project content, shared by every agent platform that works in this project.

The **card rules** are on this page. The documents it owns — card scope, the trackers, the epic
graph and the review scenarios — are optional and skippable: ask before writing, and never
replace a user's rule wholesale. The director's decision policy is `decision-policy.md`; the
branch and worktree workflow with its guard is `branch-worktree-workflow.md`, and that page is
Step 9's, not this step's.

Work in this order: **create-card and trackers → epic graph (on request) → review scenarios (on
request)**. The instruction entry that points at `docs/agents/` is written by the next step,
after these files exist; for scenarios it takes each bullet from that file's `Applies to:` line
(`scripts/agent-entry.mjs --print`) and verifies the result (`--check`).

## The documents

Create `docs/agents/` when it is missing.

### `docs/agents/create-card.md`

The project's two choices, in one page: **what work becomes a card** and **how its creators
choose an acceptance mode**. Read the installed `meerkat-cli` skill's `references/scenarios/create.md`
first — it holds the create runbook and is what this page overrides. The installed copy is
`<home>/<agent-dir>/skills/meerkat-cli/references/scenarios/create.md`; when several kinds are installed
and their copies differ, say so before choosing one. When the board skill is not installed, the
built-in default applies: say that, and ask rather than inventing one. Then ask the user the
questions and write **only their answers**. Do not copy the manual, its commands or its epic
patterns; a page that restates them drifts from them.

- **Card scope.** Recommended: **the work a role owns** — product design, development and
  architecture, bug fixes and refactors, test design, regression, performance, independent
  review. **Outside the roles is outside the board**: a question, a lookup, a one-off command, a
  scratch experiment, the change being made in this conversation, or work the human is doing
  themselves has no owner and does not become a card. Say what each alternative changes:
  narrower ("only work that crosses sessions") means less board noise but more invisible
  work; wider ("every change") means maximum traceability but a noisy board. Record the answer
  once.
- **Acceptance mode.** There is **no project default**; the card's `acceptance_mode` is the
  authority; an explicit instruction from the human wins over this page. State the installed
  defaults first: **`off`** for a product planning or design card (closed without review),
  **`auto`** for every other card (closed after a passing review). **`human`** — a person
  closes at each delivery — is the word this page exists to declare: record which cards are
  `human` and why. Do not invent a default and do not claim the board reads this page.
Link only to installed material (the `meerkat-cli` skill) or project pages the user has. Do not
link to a repository-only design page.

### `docs/agents/epic-graphs.md` (optional)

The project's multi-role epic shapes. The board and the `meerkat-cli` skill carry no graph: a
project gets one only by choosing it. Show this skill's `assets/epic-graphs.md` — the default
template with `dev-verify` and `requirement` — and ask which graphs to keep or change. **Write
only on an explicit yes**; the file is absent by default. A re-run reports `written` /
`unchanged` / `conflict`, and never creates the default silently. The `meerkat-cli` skill's
`references/scenarios/create.md` and `references/lifecycle/epic-splitting.md` read this file at
creation time; `coding-init` only installs it.

### `docs/agents/review-scenarios/<type>.md` (optional)

The project's own reviewer refinements. The installed `reviewer` role skill discovers every
file in this directory at the delivered sha and applies the files whose `Applies to:` line
matches the card. Read the reviewer skill's `references/scenarios/README.md` first: it names
the built-in scenarios, the template and the precedence rules. When the reviewer skill is not
installed, the built-in floors apply; say that and do not invent a scenario taxonomy.

Ask one gate: **does this project have review checks that repeat on every card and are not
already written in the project's own standards?** **No (recommended)** — skip, and write
nothing; the built-in scenarios plus the project's standards already apply. **Yes** — ask
which scenario types carry project-specific checks (project-wide, product planning,
prototype, development, test-case authoring, test execution, epic/rollup, generic), then for
each selected type:

- Write `docs/agents/review-scenarios/<type>.md` with the user's answers only. Name it after
  the scenario type (`development.md`), or `<project>.md` for checks that apply to every card
  (`Applies to: every card reviewed in this repository`).
- Take the `Applies to:` line from that built-in scenario's applicability; do not invent a
  new taxonomy. Keep it one line: the reviewer selects on it, and the agent entry carries it
  verbatim as the file's summary — do not maintain a second description.
- Record a `## Checks` list, each item naming the evidence that proves it, and a
  `## Blocks APPROVE` list for the failures that are blocking rather than observations.
- State that the file augments the reviewer's built-in floors and never weakens them.
- Write a file only for a type the user selected and gave at least one check for. An empty or
  generic file is noise: the reviewer's generic floor already ships with the skill.

**coding-init is the only writer of project scenarios.** A role, a card or a session that
needs one routes the change through this step rather than writing the file directly; a
delivery that changes one is flagged by the reviewer and judged by the stricter of the base
and delivered text. A re-run reports `written` /
`unchanged` / `conflict`; a conflict is backed up as `<file>.bak-<timestamp>` and merged only
with consent.

### `docs/agents/issue-tracker.md`, `triage-labels.md`, `domain.md`

The tracker integration's per-repository outputs. Follow `references/matt-pocock.md`: if the
Matt skill is available, it writes its own outputs; if not, write project-neutral versions
that point at the installed `meerkat-cli`/`taskctl` surface. Never create board labels — the
label registry grows when a card first names a label.

## Documents from an earlier run

A project set up by an earlier run has `docs/agents/acceptance-mode.md` and
`docs/agents/epic-cards.md`. When those exist and `docs/agents/create-card.md` does not, read
them, carry over **only what differs from the manual** as the user's starting answers, and
offer the single page. Back the old files up as `<file>.bak-<timestamp>`; remove them only with
consent. The `meerkat-cli` skill reads `create-card.md` only, so leaving the old pair in place would
silently retire its rules.

## Missed items

If a document already exists with different content, show it, back it up as
`<file>.bak-<timestamp>`, and merge only with consent. Report each action as
`written` / `unchanged` / `skip` / `conflict`.
