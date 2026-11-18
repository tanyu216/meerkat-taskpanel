# 0032 — Project rules, worktrees and the build entry belong to coding-init

## Status

Accepted — 2026-11-19.

## Context

ADR 0031 moved system initialization into `coding-init`, but the **project-level** rules still
lived in `setup-meerkat`: Step 3 wrote the director's `decision-policy.md`, and Step 4 wrote
`create-card.md`, the tracker files, `epic-graphs.md`, `review-scenarios/`, `worktrees.md` and
installed the worktree guard. That split the act of initializing a project across two skills and
made the installer also the author of project content. `setup-meerkat` ran on a machine;
`docs/agents/` is a property of a repository.

## Decision

- **`coding-init` owns the project rules**: `docs/agents/create-card.md` with the tracker files
  (`issue-tracker.md`, `triage-labels.md`, `domain.md`), `epic-graphs.md`,
  `review-scenarios/<type>.md` and `decision-policy.md`. It is the only writer of project
  review scenarios.
- **`coding-init` owns the worktree rules and guard**: it declares `base_ref`/`merge_ref`
  through `taskctl project map set`, writes `docs/agents/worktrees.md` last among primary-checkout
  writes, and offers the guard through `scripts/worktree-init.mjs`.
- **`coding-init` generates a `Makefile` build entry** for the scaffolded project: one local
  entry whose targets delegate to the stack's own commands. `make check` is the local gate.
- **`setup-meerkat` keeps the machine**: install and upgrade, configuration, role placement
  across agent platforms, and creating a role. It writes no `docs/agents/` file and ships no
  part of the scaffold or the build entry.
- **The instruction entry has no single owner by design.** Each skill calls the host's `init`
  step for the pointers it owns — `coding-init` for the rules it wrote, `setup-meerkat` for the
  board pointers it installed — and each carries every line the entry already has.

## Why

- **One reason to change per owner.** A repository's rules change when the project changes;
  a machine's installation changes when the tooling changes.
- **Install-time versus project-time.** `/setup-meerkat` runs once per machine;
  `/coding-init` runs once per project. The `docs/agents/` content is per project.
- **The guard is an initialization concern.** Its opt-in marker is `docs/agents/worktrees.md`,
  which only the project initializer writes.

## Consequences

- The project-rule references, the `epic-graphs` template, `matt-pocock.md` and
  `worktree-init.mjs` move from `skills/setup-meerkat/` to `skills/coding-init/`; an existing
  install keeps the stale copies until it is refreshed with `--force`.
- `setup-meerkat` shrinks from six steps to four. A project that needs its rules initialized is
  pointed at `/coding-init`.
- Both skills call `init`; a second call must leave the other's pointers intact. An entry that
  differs is still a separate confirmation.
- ADR 0031 stands. This decision extends it from system initialization to project content.
