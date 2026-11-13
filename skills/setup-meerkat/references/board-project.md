# The board skill's project rules

Step 4. The `meerkat` skill reads a project's own rules from `docs/agents/`. Write them
once there; they are project content, shared by every agent platform that works in this
project.

Work in this order: **create-card and trackers → epic graph (on request) → review scenarios
(on request) → project map → instruction entry → worktrees.md → worktree guard**. The order matters: once
`docs/agents/worktrees.md` exists
and a guard is active, writes to the primary checkout are denied, including the entry write.
If a guard is already active, finish the remaining writes from a session worktree under
`.worktrees/<slug>`.

## The documents

Create `docs/agents/` when it is missing. Every document is optional and skippable; ask
before writing, and never replace a user's rule wholesale.

### `docs/agents/create-card.md`

The project's two choices, in one page: **what work becomes a card** and **how its creators
choose an acceptance mode**. Read the installed `meerkat` skill's `references/scenarios/create.md`
first — it holds the create runbook and is what this page overrides. The installed copy is
`<home>/<agent-dir>/skills/meerkat/references/scenarios/create.md`; when several kinds are installed
and their copies differ, say so before choosing one. Then ask the user the questions and
write **only their answers**. Do not copy the manual, its commands or its epic patterns; a page
that restates them drifts from them.

- **Card scope.** Recommended: **the work a role owns** — product design, development and
  architecture, bug fixes and refactors, test design, regression, performance, independent
  review. **Outside the roles is outside the board**: a question, a lookup, a one-off command,
  a scratch experiment, the change being made in this conversation, or work the human is doing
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
Link only to installed material (the `meerkat` skill) or project pages the user has. Do not
link to a repository-only design page.

### `docs/agents/epic-graphs.md` (optional)

The project's multi-role epic shapes. The board and the `meerkat` skill carry no graph: a
project gets one only by choosing it. Show the installed `setup-meerkat` skill's
`assets/epic-graphs.md` — the default template with `dev-verify` and `requirement` — and ask
which graphs to keep or change. **Write only on an explicit yes**; the file is absent by
default. A re-run reports `written` / `unchanged` / `conflict`, and never creates the default
silently. The `meerkat` skill's `references/scenarios/epic.md` reads this file at creation
time; `setup-meerkat` only installs it.

### `docs/agents/review-scenarios/<type>.md` (optional)

The project's own reviewer refinements. The installed `reviewer` role skill discovers every
file in this directory at the delivered sha and applies the files whose `Applies to:` line
matches the card. Read the reviewer skill's `references/scenarios/README.md` first: it names
the built-in scenarios, the template and the precedence rules.

Ask one gate: **does this project have review checks that repeat on every card and are not
already written in the project's own standards?** Recommended: **no** — skip, and write
nothing; the built-in scenarios plus the project's standards already apply. **Yes** — ask
which scenario types carry project-specific checks (project-wide, product planning,
prototype, development, test-case authoring, test execution, epic/rollup, generic), then for
each selected type:

- Write `docs/agents/review-scenarios/<type>.md` with the user's answers only. Name it after
  the scenario type (`development.md`), or `<project>.md` for checks that apply to every card
  (`Applies to: every card reviewed in this repository`).
- Take the `Applies to:` line from that built-in scenario's applicability; do not invent a
  new taxonomy.
- Record a `## Checks` list, each item naming the evidence that proves it, and a
  `## Blocks APPROVE` list for the failures that are blocking rather than observations.
- State that the file augments the reviewer's built-in floors and never weakens them.
- Write a file only for a type the user selected and gave at least one check for. An empty or
  generic file is noise: the reviewer's generic floor already ships with the skill.

**setup-meerkat is the only writer of project scenarios.** A role, a card or a session that
needs one routes the change through this sub-step rather than writing the file directly; a
delivery that changes one is flagged by the reviewer and judged by the stricter of the base
and delivered text. A re-run reports `written` /
`unchanged` / `conflict`; a conflict is backed up as `<file>.bak-<timestamp>` and merged only
with consent.

### `docs/agents/issue-tracker.md`, `triage-labels.md`, `domain.md`

The tracker integration's per-repository outputs. Follow `references/matt-pocock.md`: if the
Matt skill is available, it writes its own outputs; if not, write project-neutral versions
that point at the installed `meerkat`/`taskctl` surface. Never create board labels — the
label registry grows when a card first names a label.

### `docs/agents/worktrees.md`

The project's **worktree and branch rules**: the page a human session and a card worker both
read. It is also the guard's opt-in marker (see `references/worktree-guard.md`). It states the
rules, never copies the ref values:

1. Parallel work never happens in the primary checkout; it happens under `.worktrees/`.
2. Ownership partition: `lane/<ref>[-r<round>][-<slug>]` belongs to the loop. The slug is the
   card title as lower-case ASCII words (at most 40 characters); a title with no ASCII word
   leaves the identifier-only name. A session never creates, reuses, commits to or deletes a
   lane worktree. Human work uses `<type>/<slug>`; never name a session worktree after a card
   id.
3. Cards branch from the project's declared `base_ref` and land on `merge_ref`; read both with
   `taskctl project map show <id> --json`. Landing merges in the loop's own
   `.worktrees/.integration` worktree and advances `merge_ref`; the primary checkout is only
   fast-forwarded (and only while clean) when it holds that branch, so it need not be kept
   there. `--landing=checkout` restores a direct merge into the primary checkout, which then
   must be on `merge_ref`.
4. Landing order: merge first, then `git worktree remove`, then `git branch -d`. A worktree
   with uncommitted changes is never removed.
5. `.worktrees/` and `.claude/worktrees/` belong in `.gitignore` and `.dockerignore`; a
   session worktree is never registered in the loop's `workspaces.json`.
6. **Off switch:** deleting this file removes the project from the guard's protected set;
   existing worktrees are never deleted by that act.

Do not repeat the branch names in prose. The map is the value; this page is the rule.

## The loop-only rules in `projects.json`

The loop reads `base_ref` / `merge_ref` from the project map. They are **project rules**, not
directory facts, and `project map set` is their only writer:

```bash
taskctl project map show <id> --json          # read the entry and its refs
taskctl project map set <id> --local-path <dir> --base-ref <ref> --merge-ref <ref>
```

Recommend `base_ref = merge_ref =` the project's integration branch. Both are probed in the
registered directory; a value that does not resolve is `PROJECT_REF_UNRESOLVED`, and `--no-dir`
is refused while a rule is declared. A `merge_ref` the checkout is not on is written unchanged:
the default `integration` landing advances it by ref and needs no checkout there. If the
installed CLI predates these flags, go back to Step 1 and upgrade; never hand-edit
`projects.json`.

## The instruction entry

Call the `init` skill for the project's agent-instruction entry, and require it to point card
work at the `/meerkat` skill and board rules at `docs/agents/` (`create-card.md`,
`worktrees.md`, `issue-tracker.md`, `triage-labels.md`, `domain.md`, `epic-graphs.md` when
present, and `decision-policy.md` when present), to name **every** scenario file under
`docs/agents/review-scenarios/` when the directory exists — the directory and each file by
name, not the directory alone — and to state this step's card scope. The entry and the
rules are project content shared by every platform: call `init` once, write the rules once
under `docs/agents/`, never copy them per platform, and never write an entry yourself.
A later run that adds or removes a scenario file updates the entry through `init`, with the
same separate yes an entry change always needs.

- Show the brief before calling `init`.
- An existing entry that differs is a separate yes; `--yes` does not authorize replacing it.
- If the host has no `init` skill, report `skip` with the reason; never fall back to writing
  the entry by hand.
- A second run reports `unchanged` when the entry already states the same pointers and the
  same scope.

## Documents from an earlier run

A project set up by an earlier run has `docs/agents/acceptance-mode.md` and
`docs/agents/epic-cards.md`. When those exist and `docs/agents/create-card.md` does not, read
them, carry over **only what differs from the manual** as the user's starting answers, and
offer the single page. Back the old files up as `<file>.bak-<timestamp>`; remove them only with
consent. The `meerkat` skill reads `create-card.md` only, so leaving the old pair in place would
silently retire its rules.

## Missed items

If a document already exists with different content, show it, back it up as
`<file>.bak-<timestamp>`, and merge only with consent. Report each action as
`written` / `unchanged` / `skip` / `conflict`.
