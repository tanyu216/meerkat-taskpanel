---
name: coding-init
description: Meerkat TaskPanel command — system architecture design and project initialization. Use to design (or read, extend, reconstruct or audit) a project's system architecture (docs/architecture.md, docs/tech-spec.md, style and stack ADRs), then scaffold the project and its Makefile build entry, initialize its documents, its docs/agents project rules (card scope and acceptance mode, tracker files, epic graphs, reviewer scenarios, the director's decision policy), its agent instructions, the branch & worktree workflow and guard for a development project, the security toolchain, and the CI gates, then record release/deploy and verify. Human-invoked, never a card role.
disable-model-invocation: true
---

# coding-init — system architecture and project initialization

Designs or reads a project's system architecture with human E5 confirmation, then instantiates it
into a working repository. Step 1 establishes or verifies the foundation (`docs/architecture.md`,
`docs/tech-spec.md`, style and stack ADRs, and the project type); Steps 2–9 write what Step 1
records and never re-decide it silently. Board installation, configuration and roles are
`meerkat-setup`'s; card mechanics are the `meerkat-cli` board skill's. Human-invoked
(`/coding-init`): a card never calls it.

## Steps at a glance

1. Design or read the system architecture and record the project type.
2. Scaffold the project and its build entry.
3. Initialize the project documents.
4. Initialize the project rules under `docs/agents/`.
5. Initialize the agent instructions.
6. Install the security toolchain.
7. Initialize the CI and local gates.
8. Record release and deploy.
9. Initialize the branch & worktree workflow and guard, then verify.

A later run may be scoped to the steps the change touches — `/coding-init --only architecture` to
create, extend, reconstruct or audit the architecture alone, or
`/coding-init --only project-rules,agent-instructions` for a new review scenario. Every step is
idempotent and reports `written` / `unchanged` / `skip` / `conflict`; a step outside the scope is
not run.

## 1. Design or read the system architecture

Follow `references/architecture.md`. When `docs/architecture.md`, `docs/tech-spec.md` (with its
stack table and `TS-NN` enforcement points) and the style/stack ADRs already exist and no
architecture change or audit was asked, read and verify every named path (`Read` mode,
`unchanged`). Otherwise run `Create`, `Extend`, `Reconstruct` or `Conformance audit`, run Step 1's
`A1..A20` (`R1..R6` when reconstructed or audited) self-check, and obtain the human's E5
confirmation before writing the foundation or proceeding to Step 2.

**Record the project type.** Read or establish in the architecture foundation whether the project's
cards produce development work — **development** (features, bugs, implementation or refactors that
change the tree) or **non-development** (operations, research, coordination, writing). It is never
inferred from the card scope, the checkout or a repository convention; when existing documents do
not say, ask the human once and record the answer in the foundation. Steps 3, 5 and 9 and the
self-check's C7, C8 and C14 consume this one record; no later step decides it again.

## 2. Scaffold the project and its build entry

Follow `references/scaffold.md`: tree and entry points, standard, contracts, configuration,
constants and enumerations, logging, build and manifests, **the `Makefile` build entry** from
`assets/build/Makefile`, quality tooling, tests, local run, container, ignore rules. Each target
delegates to the stack's own command; `make check` is the local gate. An existing project is
improved in place; a substitution is a recorded decision. Every row ends with its artifact or
`n/a — <reason>`, and `make check` resolves, or a stack without `make` records `n/a — <reason>`.

## 3. Initialize the project documents

Follow `references/project-documents.md`: `README.md`, `GLOSSARY.md`, `CONTRIBUTING.md`,
`CHANGELOG.md` and the community files the posture requires. Add a missing document as a change,
never a rewrite; each ends with its file or `n/a — <reason>`. The step-1 project type decides the
`CONTRIBUTING.md` variant: a non-development project records that cards run without branches and
marks the branch, refs, release-line and changelog content `n/a — <reason>`.

## 4. Initialize the project rules under `docs/agents/`

Follow `references/project-rules.md`: `create-card.md` and the tracker files through
`references/matt-pocock.md`, then `epic-graphs.md` from `assets/epic-graphs.md` and
`review-scenarios/<type>.md`, both only on request. Read the installed `meerkat-cli`/`reviewer`
manual first; when it is absent, say so and use the built-in default.

Only when the project changes one of the director's five decision areas, follow
`references/decision-policy.md` and write `docs/agents/decision-policy.md` with those items
alone — never the default table, and never copy the installed policy into the project.

Ask before writing and report `written` / `unchanged` / `skip` / `conflict`, backing a conflict
up before merging it with consent. This step is the only writer of project review scenarios.

## 5. Initialize the agent instructions

Follow `references/agent-instructions.md` and call the host's `init` step once to write
`CLAUDE.md` or `AGENTS.md`. The entry points at `docs/tech-spec.md` and states that a session
reads it before writing code and uses it as the technical standard; it also points at the
`docs/agents/` rules written in Step 4, names every `review-scenarios/` file by name with the
file's `Applies to:` line as its summary (`scripts/agent-entry.mjs --print` emits the bullets;
`--check` proves the entry is in sync), points card work at the `meerkat-cli` board skill, carries
every line the existing entry already has, and resolves every command and path it states. The
step-1 project type decides §6: a non-development project records that cards run without
branches and marks the isolation, refs, release line, changelog rule, confirmation gate and
cleanup order `n/a — <reason>`.

## 6. Install the security toolchain

Follow `references/security-tools.md`: run `scripts/security-tools.mjs --check`, show the plan,
install only what is missing, then write the CI arms (`--ci-plan`, `--ci-write`). Ask before
changing the host; an offline host records `n/a — offline`. Done when each of the four arms
names its tool, command, report path and waiver policy.

## 7. Initialize the CI and local gates

Follow `references/ci-gates.md`: one gate list as `make` targets, three local layers from
`assets/hooks/` (pre-commit staged-only, pre-push = `make check`, a tag push = `make
release-check`), installed with `make install-hooks`, and the full CI behind required checks:
`ci-success` for the full-suite workflow plus every security arm's own check on GitHub (the arms
are separate workflows, one file per arm), the host's equivalent elsewhere — `assets/ci/github-test.yml`
for GitHub, Gitea and Forgejo, `assets/ci/gitlab-ci.yml` for GitLab, composed at that moment for
any other host. CI runs on a remote push; it is not a lane step. Done when every gate names its
command and failure probe.

## 8. Record release and deploy

Follow `references/release-deploy.md`: both paths, or their `n/a`, carrying the healthcheck,
rollback and post-deploy check a deploy requires.

## 9. Initialize the branch & worktree workflow and guard, then verify

The project type recorded in step 1 decides this step; it is not decided again here. Default:
only a development project initializes branch management.

**Development.** Follow `references/branch-worktree-workflow.md`, **after every other
primary-checkout write**: ask which branch cards should start from (default: the branch already
checked out) and state the protected release line, declare the refs with
`taskctl project map set <id> --base-ref <ref> --merge-ref <ref>`, write
`docs/agents/worktree-scope.json` first when part of the repository stays outside the card
workflow, move an earlier run's `docs/agents/worktrees.md` to the new name first (both names
present is a conflict to report), write `docs/agents/branch-worktree-workflow.md` last, then
offer the guard and run `scripts/worktree-init.mjs` only after its `--dry-run` is shown and
the kinds accepted. Writing the page arms an already-installed guard; if a write is then
denied, finish from `.worktrees/<slug>`. Codex hooks stay open until the user trusts them in
`/hooks`.

**Non-development.** Write no `docs/agents/branch-worktree-workflow.md`, no
`docs/agents/worktree-scope.json`, declare no `base_ref`/`merge_ref`, offer no guard and never
run `scripts/worktree-init.mjs`. The entry (step 5) and `CONTRIBUTING.md` (step 3) record that
cards run without branches; an earlier run's page, scope file or declared refs are reported and
asked about, never deleted silently.

**Either way, then run `references/self-check.md` in full.** Every row gets a disposition; a
non-development project reports C14 `n/a — non-development project` and still runs the rest.

## Boundaries

- Settle an architecture or standard decision in Step 1 (`references/architecture.md`) with the
  human's E5 confirmation rather than improvising in Steps 2–9; product behaviour belongs to the
  implementation owner.
- Show any host-changing plan before it runs; install only what is missing.
- Keep secrets out of files, logs and commands; a credential is a finding.
- Leave board installation and roles to `meerkat-setup` and card mechanics to the board skill.

## Files

```text
skills/coding-init/
├── SKILL.md
├── references/{architecture,scaffold,project-documents,project-rules,decision-policy,
│               matt-pocock,agent-instructions,security-tools,ci-gates,release-deploy,
│               branch-worktree-workflow,self-check,evals}.md
├── evals/evals.json
├── scripts/agent-entry.mjs
├── scripts/security-tools.mjs
├── scripts/worktree-init.mjs
├── scripts/lib/{atomic,entry-guard}.mjs
├── assets/epic-graphs.md
├── assets/build/Makefile
├── assets/hooks/{pre-commit,pre-push,pre-tag}
├── assets/security/{toolchain.json,github/{dependency-audit,secret-scan,sast,sbom}.yml}
└── assets/ci/{github-test,gitlab-ci}.yml
```
