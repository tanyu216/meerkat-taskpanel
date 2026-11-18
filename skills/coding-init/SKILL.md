---
name: coding-init
description: Meerkat TaskPanel command — project initialization. Use after the architecture package is approved to scaffold a project and its Makefile build entry, initialize its documents, its docs/agents project rules (card scope and acceptance mode, tracker files, epic graphs, reviewer scenarios, the director's decision policy), its agent instructions, the worktree rules and guard, the security toolchain, and the CI gates, then record release/deploy and verify. Human-invoked, never a card role.
disable-model-invocation: true
---

# coding-init — project initialization

Turns an approved architecture package into a running project skeleton. The package is the
input: it names the stack, the directory tree, the contract, the configuration surface, the
technical standard, the gate policy, the release and deploy paths, the community posture and
the agent-instruction content. This command **instantiates** that package; it does not re-decide
it. A missing or contradictory fact is a question to the human or the architecture owner, not a
choice made here.

This command owns **project-level** initialization. Installing and configuring the board itself
is `setup-meerkat`'s: `taskctl`/`taskd`, the environment layers and role placement across agent
platforms. This command is human-invoked (`/coding-init`). A card does not call it, and this
command does not claim, heartbeat or deliver a card. Board operations, when a card is involved,
are the `meerkat` board skill's contract.

## Steps at a glance

1. Read the architecture package.
2. Scaffold the project and its build entry.
3. Initialize the project documents.
4. Initialize the project rules under `docs/agents/`.
5. Initialize the agent instructions.
6. Install the security toolchain.
7. Initialize the CI and local gates.
8. Record release and deploy.
9. Initialize the worktree rules and guard, then verify.

## 1. Read the architecture package

**Purpose.** Know every fact the scaffold must instantiate before writing a file.

**Do.** Read the architecture package and its `## Handoff`: `docs/architecture.md`,
`docs/tech-spec.md`, the stack table, the style ADR, the directory tree, the contract artifact,
the configuration surface, the gate and coverage policy, the release and deploy policy, the
community posture and the agent-instruction content. Resolve every path; a missing path is a
question.

**Essentials.** The fact list and its source path; the open questions.

## 2. Scaffold the project and its build entry

**Purpose.** Instantiate exactly the recorded stack and tree, behind one local entry.

**Do.** Follow `references/scaffold.md`: the tree and entry points, the project standard, the
contract artifacts, the configuration surface, constants and enumerations, logging, build and
manifests, **the `Makefile` build entry** (start from `assets/build/Makefile`), quality tooling,
the test harness, the local run, the container path and the version control ignore rules. Each
Makefile target delegates to the stack's own command; `make check` is the local gate. On an
existing project this step observes and improves in place; a substitution is a recorded decision.

**Essentials.** Every scaffold row has its artifact or a recorded `n/a — <reason>`; `make check`
resolves.

## 3. Initialize the project documents

**Purpose.** Give the project its one-source-of-truth document set.

**Do.** Follow `references/project-documents.md`: `README.md`, `GLOSSARY.md`, `CONTRIBUTING.md`,
`CHANGELOG.md`, and the community files the posture requires. Add a missing document as a change,
not a rewrite.

**Essentials.** The document set, or the recorded `n/a — <reason>` per absent document.

## 4. Initialize the project rules under `docs/agents/`

**Purpose.** Write the project's own board rules once, where every agent platform reads them.

**Do.** Follow `references/project-rules.md` in order: `create-card.md` (card scope and
acceptance mode) with the tracker files (`issue-tracker.md`, `triage-labels.md`, `domain.md`)
through `references/matt-pocock.md`; then `epic-graphs.md` on request from
`assets/epic-graphs.md`; then `review-scenarios/<type>.md` on request. Read the installed
`meerkat`/`reviewer` skill's manual first so you know the default; when that skill is absent,
say so and use the built-in default rather than inventing one.

Then, only when the project changes one of the director's five decision areas, follow
`references/decision-policy.md` and write `docs/agents/decision-policy.md`. Recommended: change
nothing; the E1–E5 defaults apply. Write **only the items the user changed**, never the default
table, and never copy the installed policy into the project.

Every document is optional and skippable; ask before writing, report each action as `written` /
`unchanged` / `skip` / `conflict`, and back a conflict up as `<file>.bak-<timestamp>` before
merging it with consent. `coding-init` is the **only** writer of project review scenarios: a
role, a card or a session routes the change through this step.

**Essentials.** Each document's path or a recorded `n/a — <reason>`; the scenario files by name.

## 5. Initialize the agent instructions

**Purpose.** Produce the baseline every session reads first, including the rules just written.

**Do.** Follow `references/agent-instructions.md`; call the host's `init` step to write
`CLAUDE.md` or `AGENTS.md`. Resolve every command and path against the real tree. The entry
names every `docs/agents/` rule this run wrote and every `review-scenarios/` file by name, and
points card work at the `meerkat` board skill when the project carries a board. Read the
existing entry first and carry every line it already has — another skill's pointers are not
removed here.

**Essentials.** The instruction file, its pointers and the commands it carries; the `init` call.

## 6. Install the security toolchain

**Purpose.** Make the recorded security posture runnable.

**Do.** Follow `references/security-tools.md`: run `<skill-dir>/scripts/security-tools.mjs
--check`, print the plan, install only what is missing (`--install <tool>`), then plan and write
the CI arms (`--ci-plan`, `--ci-write`). Ask before changing the host; an offline host records
`n/a — offline`.

**Essentials.** The arm table (tool, version floor, command, report path, waiver policy), and the
CI arm files or the recorded `n/a`.

## 7. Initialize the CI and local gates

**Purpose.** Make the remote push the final full-suite and security gate.

**Do.** Follow `references/ci-gates.md`: write the full CI (install from the lockfile → lint →
format check → typecheck → tests with the coverage floor → contract checks → build → security
arms), aggregate its jobs into one required check, and keep the local gate to fast static checks
behind `make check`. CI runs on push and pull request to the remote; it is the final gate, not a
lane step.

**Essentials.** The CI workflow, its aggregate check, each gate's command and failure probe, and
the local gate path.

## 8. Record release and deploy

**Purpose.** Leave the release and deploy paths recorded and honest.

**Do.** Follow `references/release-deploy.md`: record both paths, or their `n/a`, with the
healthcheck, rollback and post-deploy check a deploy requires.

**Essentials.** The release/deploy record and the paths the human can re-run.

## 9. Initialize the worktree rules and guard, then verify

**Purpose.** Make parallel work isolated, and leave the project verifiable.

**Do.** Follow `references/worktrees.md`, **after every other primary-checkout write**: declare
the refs with `taskctl project map set <id> --base-ref <ref> --merge-ref <ref>`, write
`docs/agents/worktrees.md`, then offer the guard and run `scripts/worktree-init.mjs` only after
its `--dry-run` report is shown and the kinds accepted. The page is the guard's opt-in marker, so
writing it arms an already-installed guard; if a write is then denied, finish from a session
worktree under `.worktrees/<slug>`. Codex hooks must be reviewed and trusted in `/hooks`; report
that step as still open until the user confirms it.

Then run `references/self-check.md` in full.

**Essentials.** The map refs, the page, each kind's guard outcome, the Codex trust item; the
self-check table with one disposition per row.

## Boundaries

- Instantiate the approved package; an architecture or standard change is a question, not an edit.
- Write project files; product behaviour belongs to the implementation owner.
- The project rules and the worktree rules are written here, never by `setup-meerkat`; each skill
  calls `init` for the entry content it owns and carries every line the entry already has.
- Show every host-changing plan before it runs; install only what is missing.
- Keep secrets out of files, logs and commands; a credential is a finding.
- Leave board installation, configuration and role placement to `setup-meerkat`, and card
  mechanics to the `meerkat` board skill.
- Record an absent capability as `n/a — <reason>`; an empty file is not a capability.

## Files

```text
skills/coding-init/
├── SKILL.md
├── references/{scaffold,project-documents,project-rules,decision-policy,matt-pocock,
│               agent-instructions,security-tools,ci-gates,release-deploy,worktrees,
│               self-check,evals}.md
├── evals/evals.json
├── scripts/security-tools.mjs
├── scripts/worktree-init.mjs
├── scripts/lib/{atomic,entry-guard}.mjs
├── assets/epic-graphs.md
├── assets/build/Makefile
├── assets/security/{toolchain.json,github/{dependency-audit,secret-scan,sast,sbom}.yml}
└── assets/ci/github-test.yml
```
