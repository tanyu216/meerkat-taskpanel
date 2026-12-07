# 0047 — System architecture design belongs to coding-init

## Status

Accepted — 2026-12-07.

## Context

ADR 0031 split project setup in two: the `linus` role owned pre-coding system architecture design
(`skills/linus/references/architecture-workflow.md`) and wrote a `## Handoff` block, and a human
then ran the command-only `/coding-init` skill to read that package and instantiate the scaffold,
documents, `docs/agents/` rules, agent instructions, security toolchain, CI gates and worktree
workflow. Because system architecture direction is an E5 decision confirmed interactively with the
human before code exists, keeping it inside an automated card role introduced an extra handoff
hop, split one setup conversation across two skills, and pinned `Linus` to the `architecture`
platform capability tag even for ordinary implementation and refactoring cards.

## Decision

- **`coding-init` owns system architecture design alongside project initialization.** It stays
  human-invoked and command-only (`disable-model-invocation: true`) with nine steps. Step 1
  (`skills/coding-init/references/architecture.md`) designs or confirms the system architecture
  (`Read` when complete and unchanged, `Create`, `Extend`, `Reconstruct`, or `Conformance audit`
  with `--only architecture`), runs the `A1..A20` and `R1..R6` architecture self-check, records
  the project type (`development` or `non-development`) once, obtains human E5 confirmation, and
  passes the recorded foundation directly into Steps 2–9 without an intermediate card handoff.
- **`linus` owns engineering inside a recorded foundation**: modular design and implementation,
  features, bug fixes (`references/work.md`) and behaviour-preserving refactoring
  (`references/refactor-workflow.md`), while still maintaining `GLOSSARY.md` and card-level ADRs
  under `docs/adr/`. When a card hits a missing foundation (`foundation gap`) or requires a new
  or changed foundation decision, `linus` holds the card through the board (`issue wait`) and
  asks for `/coding-init` (or an E5 decision) before building.
- **`ROLE_CAPABILITY_TAGS.linus` narrows to `["implementation"]`** in `meerkat-setup`, so platform
  recommendations no longer pin `Linus` away from implementation-capable kinds solely for system
  architecture design.
- ADR 0031's Linus-architecture ownership clause is superseded; its system-initialization and
  remote-push CI gate clauses stand.

## Why

- **One interactive owner for pre-coding foundation and initialization.** System architecture (E5)
  and project initialization happen together with the human in seat; folding Step 1 into
  `/coding-init` removes the card-to-command handoff seam while keeping later re-runs idempotent
  (`Read` or `--only architecture`).
- **Focused card role.** `linus` cards execute bounded engineering deliverables and refactors
  against an established `docs/architecture.md` and `docs/tech-spec.md`, and place cleanly on any
  implementation-capable platform.

## Consequences

- `skills/linus/references/architecture-workflow.md` is removed and replaced by
  `skills/coding-init/references/architecture.md` (added to `scripts/release/pack-manifest.mjs`).
- An existing installation keeps a stale `skills/linus/references/architecture-workflow.md` until
  refreshed with `install.sh --force`, matching ADR 0031 and ADR 0032.
