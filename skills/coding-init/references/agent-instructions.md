# Agent instructions

Produce the baseline every session reads first. It is a requirement for every agent, not a
convenience.

## How

Call the host's `init` step to write `CLAUDE.md` or `AGENTS.md` per that host's read order, or
produce the same content directly and say so. Never hand-write the file yourself.

**Each skill writes the entry content it owns.** This step adds the baseline and **one pointer
to `docs/agents/`, naming no rule file beside it** — the directory is the inventory — plus the
`review-scenarios/` directory and **every file in it by name, each with the file's own
`Applies to:` line as its one-line summary**, so a reader routes to a scenario without opening
the directory. The scenario list is the only file list the entry carries. Run `scripts/agent-entry.mjs --print` for the bullets and hand them to the init
call; `scripts/agent-entry.mjs --check` proves the entry is in sync. When the project carries a
card board, it also points card work at the `meerkat-cli` board skill, and copies no card mechanics.
The install skill (`meerkat-setup`) adds the board pointers it owns in its own run.

Read the existing entry first and **carry every line it already has**: another skill's pointers
are not this step's to remove. An entry whose content differs is a separate yes; on a host with
no `init` skill report `skip` with the reason.

An init step guesses commands and layout. Resolve every line against the real tree; a fabricated
path or undefined command is the failure this step exists to catch. Resolve a build target at
both levels — `make -n <target>` for the delegation, and the stack's own manifest
(`package.json`, `Cargo.toml`, …) for the command it names: the script must exist there, and the
files it runs must exist in the tree. Report a command that does not resolve as a blocked row
for the scaffold step; never write it into the entry. On an existing project, bind
the standard its own documents or recorded path already name; improve the baseline in place and
regenerate only when the package asks. **The standard is `docs/tech-spec.md`: the `init` call must
carry a pointer to it and state, in the entry itself, that a session reads it before writing code
and uses it as the technical standard.** A pointer that does not say this is not the baseline.

This is the **agent-instruction baseline** every session reads first; its drift trigger is a
change to the command, a gate or the layout.

## What it carries

1. **Purpose and boundary** — one paragraph; `README.md` owns the rest.
2. **Commands and layout** — the build entry (`make install-hooks` once per clone, then `make
   check`, `make test`, `make test-full`, `make build`, `make run`) and only the non-obvious
   variant a fresh session cannot guess (single-file test, required glob); entry points and
   top-level directories, one line each; `docs/architecture.md` owns the tree.
3. **Conventions and gates** — `docs/tech-spec.md` owns the rules: read it before writing code
   and treat it as the technical standard; carry the logging contract, the local gate path, the
   coverage floor and the security arms (`n/a — <reason>` when absent).
4. **Design principles** — all six, one line each, with their conflict ordering; every agent is
   bound by them, and a violation is a recorded decision.
5. **Working agreement** — decompose before executing; test-first; verify where the project
   designates; confirm with the human before landing, closing or deleting.
6. **Change and integration policy** — isolation under `.worktrees/`, the protected release line
   that advances only by merging the integration branch after confirmation, the ref a change
   starts from and the ref acceptance lands into (the project map declares the same values), the
   release-record rule (`CHANGELOG.md` is written only on the release branch, never on the
   integration branch; a project with no release line records `n/a — no release line`), what
   must be confirmed, the commit rule and the cleanup order; `CONTRIBUTING.md` carries the steps
   a person executes, and the branch & worktree rule in `docs/agents/` owns the workflow rules
   themselves.
7. **Operational invariants** — one writer per surface, the identity and configuration roots, and
   generated artifacts stay generated; point at the standard.
8. **Pointers** — the standard first, then `docs/architecture.md`, `GLOSSARY.md`,
   `CONTRIBUTING.md`, `docs/adr/`, the contract artifact and the configuration surface; the
   `docs/agents/` directory (no file list), the `meerkat-cli` board pointer when the project carries
   a card board, and the review-scenario bullets from the paragraph above.

## Non-development projects

The project type is step 1's record; this step consumes it and never decides it again. A
non-development project's entry states in §6 that **cards run without branches** and marks the
isolation, refs, release line, changelog rule, confirmation gate and cleanup order `n/a —
<reason>`; the commit rule and the rest of the baseline stay.

## Working rules

- **Ownership test.** Another document owns the fact → a one-line pointer, delete the restatement.
- **Deletion test.** Without the line, would a fresh session make a mistake?
- **One source of truth.** The file the host reads is the baseline; the other is a pointer.
- **Update when a command, gate or layout changes.** A stale pointer is worse than none.
- **Carry what binds every session.** The change and integration policy is a section of the
  entry itself, not a pointer: a session that never loads a role skill still needs to know where
  parallel work lives and how it lands. The directory pointer serves rules a consuming skill
  pulls in on demand; the scenario list is the machine-checked exception.
- **A directory pointer names no files.** Enumerating `docs/agents/` beside the pointer
  recreates the inventory it exists to avoid, and the list drifts the first time a rule is
  added. Name the directory and stop; only the review-scenario bullets list files.
- **Leave out** architecture prose, design documents, ADR bodies, directory inventories and
  details that drift.

## Done when

The baseline resolves every path and command, carries the eight sections above, points at
`docs/tech-spec.md` and states that a session reads it before writing code and uses it as the
technical standard, points at `docs/agents/`, names every scenario file by name with its
`Applies to:` summary, passes `scripts/agent-entry.mjs --check`, and keeps every line the entry
already had.
