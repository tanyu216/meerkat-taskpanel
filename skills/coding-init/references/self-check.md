# coding-init — self-check

Run before reporting the initialization done, for every project. Every row gets one disposition:
**met** (a path or command that resolves), **n/a — <reason>**, or **blocked — <reason>** with its
follow-up. A row without evidence is not met. A project that does not need a row writes the
reason; **no row is skipped**, including for a non-development project.

## Checks

- **C1. Architecture foundation.** Follow `references/architecture.md`: the architecture package
  (`docs/architecture.md`, `docs/tech-spec.md`, the stack table, the style and stack ADRs, the
  directory tree, the contract artifact, the configuration surface, the gate, security and
  release/deploy policies, the community posture and the project type) was either read intact
  (`unchanged`) or designed/reconstructed with `A1..A20` (`R1..R6` when reconstructed or audited)
  and human E5 confirmation; every named path resolves.
- **C2. Tree.** The planned tree is instantiated exactly; entry files, tests, docs and migrations
  exist; the README leads a newcomer to the entry.
- **C3. Standard.** `docs/tech-spec.md` has every section, no `TBD`, every rule names its
  enforcement point, and it states that a shared string value or closed vocabulary is a named
  constant or an enum member — never a bare literal.
- **C4. Artifacts.** Contract helper, configuration surface and typed loader, constants and enum
  homes, logging module and correlation id exist, or their recorded `n/a`.
- **C5. Build and quality.** Build manifest and lockfile, install/build/run/test/lint/typecheck
  scripts, formatter/linter/typechecker configuration and a smoke test exist; the `Makefile`
  build entry delegates every target, `make check` runs, or the entry records `n/a — <reason>`.
- **C6. Local run and container.** The documented local run reaches the service from a clean
  checkout; the container path exists or records `n/a`.
- **C7. Documents.** For a non-development project, `CONTRIBUTING.md` records that cards run
  without branches and its branch, refs, release-line and changelog content is `n/a — <reason>`.
  README, GLOSSARY, CONTRIBUTING and CHANGELOG exist; the community set exists or records `n/a`;
  no fact is owned twice.
- **C8. Agent instructions.** For a non-development project, §6 records that cards run
  without branches and its policy rows are `n/a — <reason>`. For every project, the host's
  `init` step wrote the baseline; every command and pointer
  resolves; the entry points at `docs/tech-spec.md` and states that a session reads it before
  writing code and uses it as the technical standard; it points at `docs/agents/` and names every
  `review-scenarios/` file by name with its `Applies to:` summary, and
  `scripts/agent-entry.mjs --check` passes; every line the entry already carried is still there.
- **C9. Security toolchain.** Four arms with tool, version floor, command, report path and waiver
  policy; `security-tools.mjs --check` passes, or the arm records `n/a — offline`.
- **C10. CI.** The remote push runs install → lint/format/typecheck → full tests with coverage →
  contract checks → build → four security arms; `ci-success` for the full-suite workflow plus
  every security arm's own check is required (or the host's equivalent is configured); every gate
  has a command and a failure probe.
- **C11. Release and deploy.** Both paths recorded or `n/a`; a deploy has healthcheck, rollback and
  post-deploy check; stored-data changes record recovery.
- **C12. Hygiene.** No secret, host-absolute path or generated artifact is committed; generated
  files stay generated; the report names every command and exit code.
- **C13. Project rules.** Each `docs/agents/` rule records the user's answers only, or `n/a —
  <reason>`; a review scenario exists only for a type the user selected with at least one check,
  carries `Applies to:`/`## Checks`/`## Blocks APPROVE`, and says it never weakens the built-in
  floors; no default policy table or manual is copied.
- **C14. Branch & worktree workflow (development projects only).** For a non-development project:
  `n/a — non-development project` — no rules page, scope file, refs or guard exists, and the
  entry records that cards run without branches. For a development project,
  `docs/agents/branch-worktree-workflow.md` points at the project map and does not copy the refs;
  `base_ref`/`merge_ref` were written only through `taskctl project map set`, and the refs
  the entry states equal the declared map values; the entry states that `CHANGELOG.md` is
  written only on the release branch, never on the integration branch, and records
  `n/a — no release line` when the project has none; an earlier run's
  `docs/agents/worktrees.md` was moved
  to the new name, or its coexistence with it was reported as a conflict; when
  `docs/agents/worktree-scope.json` exists, `enforce` is a boolean and every `free` path is a
  repo-relative directory the page names; the guard reports
  `written`/`unchanged`/`skipped`/`conflict` per kind after a `--dry-run`; Codex `/hooks` trust
  is named as still open.
- **C15. Local layers.** `.githooks/` carries pre-commit (staged files only, never a rewrite),
  pre-push (`make check`, and `make release-check` for a tag ref) and pre-tag; `make
  install-hooks` wires them; each calls the same `make` target CI does, and the skip switch is
  documented. A project with its own hook manager keeps it and wires the same targets; a project
  without `make` or git hooks records `n/a — <reason>` and keeps the stack's own commands as the
  entry.

## Delivery

Report the rows, the files created, the commands run and the open questions. A blocked row is
reported as blocked; it is never silently dropped. Settle a foundation gap with the human in
Step 1 (`references/architecture.md`) rather than guessing in a downstream step.
