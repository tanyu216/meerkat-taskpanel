# Agent instructions

Produce the baseline every session reads first. It is a requirement for every agent, not a
convenience.

## How

Call the host's `init` step to write `CLAUDE.md` or `AGENTS.md` per that host's read order, or
produce the same content directly and say so. Never hand-write the file yourself.

**Each skill writes the entry content it owns.** This step adds the baseline and the pointers to
the `docs/agents/` rules this run wrote: `create-card.md`, the tracker files, `epic-graphs.md`
when present, `decision-policy.md` when present, and `review-scenarios/` — the directory and
**every file in it by name, each with the file's own `Applies to:` line as its one-line
summary**, so a reader routes to a scenario without opening the directory. Run
`scripts/agent-entry.mjs --print` for the bullets and hand them to the init call;
`scripts/agent-entry.mjs --check` proves the entry is in sync. When the project carries a card
board, it also points card work at the `meerkat` board skill, and copies no card mechanics. The
install skill (`setup-meerkat`) adds the board pointers it owns in its own run.

Read the existing entry first and **carry every line it already has**: another skill's pointers
are not this step's to remove. An entry whose content differs is a separate yes; on a host with
no `init` skill report `skip` with the reason.

An init step guesses commands and layout. Resolve every line against the real tree; a fabricated
path or undefined command is the failure this step exists to catch. On an existing project, bind
the standard its own documents or recorded path already name; improve the baseline in place and
regenerate only when the package asks. The standard is `docs/tech-spec.md`; point at it.

This is the **agent-instruction baseline** every session reads first; its drift trigger is a
change to the command, a gate or the layout.

## What it carries

1. **Purpose and boundary** — one paragraph; `README.md` owns the rest.
2. **Commands and layout** — the build entry (`make install-hooks` once per clone, then `make
   check`, `make test`, `make test-full`, `make build`, `make run`) and only the non-obvious
   variant a fresh session cannot guess (single-file test, required glob); entry points and
   top-level directories, one line each; `docs/architecture.md` owns the tree.
3. **Conventions and gates** — `docs/tech-spec.md` owns the rules; carry the logging contract, the
   local gate path, the coverage floor and the security arms (`n/a — <reason>` when absent).
4. **Design principles** — all six, one line each, with their conflict ordering; every agent is
   bound by them, and a violation is a recorded decision.
5. **Working agreement** — decompose before executing; test-first; verify where the project
   designates; confirm with the human before landing, closing or deleting.
6. **Change and integration policy** — isolation under `.worktrees/`, the protected release line,
   the ref a change starts from and the ref acceptance lands into, what must be confirmed, the
   commit rule and the cleanup order; `CONTRIBUTING.md` owns the detail and
   `docs/agents/worktrees.md` owns the project's worktree rules.
7. **Operational invariants** — one writer per surface, the identity and configuration roots, and
   generated artifacts stay generated; point at the standard.
8. **Pointers** — the standard first, then `docs/architecture.md`, `GLOSSARY.md`,
   `CONTRIBUTING.md`, `docs/adr/`, the contract artifact and the configuration surface.

## Working rules

- **Ownership test.** Another document owns the fact → a one-line pointer, delete the restatement.
- **Deletion test.** Without the line, would a fresh session make a mistake?
- **One source of truth.** The file the host reads is the baseline; the other is a pointer.
- **Update when a command, gate or layout changes.** A stale pointer is worse than none.
- **Leave out** architecture prose, design documents, ADR bodies, directory inventories and
  details that drift.

## Done when

The baseline resolves every path and command, carries the eight sections above, names every
`docs/agents/` rule this run wrote and every scenario file by name with its `Applies to:`
summary, passes `scripts/agent-entry.mjs --check`, and keeps every line the entry already had.
