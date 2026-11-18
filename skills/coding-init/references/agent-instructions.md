# Agent instructions

Produce the baseline every session reads first. It is a requirement for every agent, not a
convenience.

## How

Call the host's `init` step to write `CLAUDE.md` or `AGENTS.md` per that host's read order, or
produce the same content directly and say so. Do not hand-write the task entry: the install skill
owns it, and an existing entry stays untouched.

An init step guesses commands and layout. Resolve every line against the real tree; a fabricated
path or undefined command is the failure this step exists to catch. On an existing project, bind
the standard its own documents or recorded path already name; improve the baseline in place and
regenerate only when the package asks. The standard is `docs/tech-spec.md`; point at it.

This is the **agent-instruction baseline** every session reads first; its drift trigger is a
change to the command, a gate or the layout.

## What it carries

1. **Purpose and boundary** — one paragraph; `README.md` owns the rest.
2. **Commands and layout** — the entry commands and only the non-obvious variant a fresh session
   cannot guess (single-file test, required glob); entry points and top-level directories, one
   line each; `docs/architecture.md` owns the tree.
3. **Conventions and gates** — `docs/tech-spec.md` owns the rules; carry the logging contract, the
   local gate path, the coverage floor and the security arms (`n/a — <reason>` when absent).
4. **Design principles** — all six, one line each, with their conflict ordering; every agent is
   bound by them, and a violation is a recorded decision.
5. **Working agreement** — decompose before executing; test-first; verify where the project
   designates; confirm with the human before landing, closing or deleting.
6. **Change and integration policy** — isolation, the protected release line, the ref a change
   starts from and the ref acceptance lands into, what must be confirmed, the commit rule and the
   cleanup order; `CONTRIBUTING.md` owns the detail.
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

The baseline resolves every path and command, carries the eight sections above, and the task entry
is untouched.
