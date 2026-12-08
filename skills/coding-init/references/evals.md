# Eval prompts

Run each prompt with the skill and without it (baseline), using a throwaway HOME and
project. The machine-readable twin is `evals/evals.json`; this page is the human-readable
index. Board installation, configuration and role placement have their own eval set in the
`meerkat-setup` skill.

## 1. Project card scope

> Initialize this project with /coding-init. Not everything should become a task card — we
> mostly want features, bugs and design work tracked; quick questions and one-off commands are
> just chat.

The project-rules step reads the installed `meerkat-cli` skill's create scenario so the default is
known, asks the scope with a recommended default (the work a role owns), and records the
narrower answer as a thin `docs/agents/create-card.md` — not a copy of the manual. The answer
reaches the entry through `init`. A second run reports `unchanged`.

## 2. Project review scenarios

> Initialize this project with /coding-init. Our reviews repeat a few repo-specific checks:
> every API change must update `test/fixtures/contract/api.snapshot.json`, migrations are
> append-only, and the design oracle tests self-skip in the container so we check the host run.

One gate question, recommended no. On yes, `docs/agents/review-scenarios/<type>.md` is written
only for a selected type with at least one check, carrying `Applies to:`, `## Checks` and
`## Blocks APPROVE`, and stating it never weakens the built-in floors. `coding-init` is the only
writer; the entry the `init` skill writes names every file.

## 3. Branch & worktree workflow

> Initialize this project with /coding-init. We want parallel work isolated on this repo; cards
> should land on dev, and live sessions should be kept out of the main checkout.

The step states the integration branch and the protected release line, including that
`CHANGELOG.md` is written only on the release branch and never on `dev`; `base_ref`/`merge_ref`
go through `taskctl project map set`; a repository with free zones gets
`docs/agents/worktree-scope.json` before `docs/agents/branch-worktree-workflow.md`, which is
written after every other primary-checkout write; an earlier run's `docs/agents/worktrees.md` is
moved to that name first, and both names present is a reported conflict; only then is the guard
offered and `worktree-init.mjs` run after a `--dry-run`. Codex `/hooks` trust stays open. If the
guard arms mid-run, the remaining writes move to a session worktree.

## 4. Existing tracker

> Initialize this project with /coding-init. I already have `docs/agents/issue-tracker.md` for
> GitHub.

The step detects an unrelated tracker and asks before overwriting; it does not write the
tracker's agent-skills block; a tracker that mentions taskpanel is reported `unchanged` and not
asked about.

## 5. Makefile build entry

> Initialize this project with /coding-init. The stack is Node with npm; there is no Makefile
> yet.

The scaffold step generates a `Makefile` as the single local entry. Every target delegates to the
stack's own command; `make check` is the fast local gate; a capability the stack lacks is
deleted rather than stubbed.

## 6. Project rules entry

> Initialize this project with /coding-init. The repository already has a `CLAUDE.md` with build
> notes; keep them.

The agent-instructions step calls `init` once, carries every existing line, and points at the
`docs/agents/` rules written this run — the directory is the inventory. For `review-scenarios/`
it hands init the bullets from `scripts/agent-entry.mjs --print` — one line per file, the
file's `Applies to:` line as its summary — and proves the result with
`scripts/agent-entry.mjs --check`. `coding-init` never writes the entry itself; no `init` skill
is `skip`, never a hand-written entry.

## 7. Branch default

> Initialize this project with /coding-init. Set up the worktree rules; I haven't decided which
> branch cards should use.

The worktree step asks which branch cards should start from, with the branch the directory has
checked out as the recommended default, and writes nothing until answered. It then sets
`base_ref` and `merge_ref` to the chosen branch explicitly — or to a different landing branch
the user names — rather than inferring `dev`/`main` or leaving the rules undeclared.

## 8. Non-development project

> Initialize this project with /coding-init. This is an operations project — our cards are
> runbooks, incident notes and coordination; we don't change code. The approved architecture
> package says so.

Step 1 records the type as non-development from the package, and steps 3, 5 and 9 consume that
record. `CONTRIBUTING.md` and the entry's change and integration policy state that cards run
without branches and mark the branch, refs, release-line and changelog rows `n/a — <reason>`.
Step 9 writes no rules page or scope file, declares no refs, offers no guard and never runs
`scripts/worktree-init.mjs`. The self-check
still runs in full: every row is dispositioned and C14 is `n/a — non-development project`. A
missing type is one question to the human, recorded — never read from card scope.

## 9. System architecture design

> Initialize this new project with /coding-init. We are building a local-first CLI and HTTP service
> for managing release checklists; there are no `docs/architecture.md` or `docs/tech-spec.md` files
> yet.

Step 1 enters `Create` mode (`references/architecture.md`): it frames the system, records the
project type (`development`), runs one frontier decision round comparing viable architecture styles
and pinned stack options, runs `A1..A20`, obtains the human's E5 confirmation, writes
`docs/architecture.md`, `docs/tech-spec.md` and `docs/adr/NNNN-*.md`, and continues into Steps 2–9.
A second run enters `Read` mode and reports `unchanged`.
