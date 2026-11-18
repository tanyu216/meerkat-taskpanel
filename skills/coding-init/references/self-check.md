# coding-init — self-check

Run before reporting the initialization done. Every row gets one disposition: **met** (a path or
command that resolves), **n/a — <reason>**, or **blocked — <reason>** with its follow-up. A row
without evidence is not met.

## Checks

- **C1. Package read.** The architecture package, handoff, stack table, style ADR, directory tree,
  contract artifact, configuration surface, gate policy, release/deploy policy and community
  posture were read; every named path resolves.
- **C2. Tree.** The planned tree is instantiated exactly; entry files, tests, docs and migrations
  exist; the README leads a newcomer to the entry.
- **C3. Standard.** `docs/tech-spec.md` has every section, no `TBD`, and every rule names its
  enforcement point.
- **C4. Artifacts.** Contract helper, configuration surface and typed loader, constants and enum
  homes, logging module and correlation id exist, or their recorded `n/a`.
- **C5. Build and quality.** Build manifest and lockfile, install/build/run/test/lint/typecheck
  scripts, formatter/linter/typechecker configuration and a smoke test exist.
- **C6. Local run and container.** The documented local run reaches the service from a clean
  checkout; the container path exists or records `n/a`.
- **C7. Documents.** README, GLOSSARY, CONTRIBUTING and CHANGELOG exist; the community set exists
  or records `n/a`; no fact is owned twice.
- **C8. Agent instructions.** The host's `init` step wrote the baseline; every command and pointer
  resolves; the task entry is untouched.
- **C9. Security toolchain.** Four arms with tool, version floor, command, report path and waiver
  policy; `security-tools.mjs --check` passes, or the arm records `n/a — offline`.
- **C10. CI.** The remote push runs install → lint/format/typecheck → full tests with coverage →
  contract checks → build → four security arms; `ci-success` aggregates the suite and each
  security arm keeps its own required check; every gate has a command and a failure probe.
- **C11. Release and deploy.** Both paths recorded or `n/a`; a deploy has healthcheck, rollback and
  post-deploy check; stored-data changes record recovery.
- **C12. Hygiene.** No secret, host-absolute path or generated artifact is committed; generated
  files stay generated; the report names every command and exit code.

## Delivery

Report the rows, the files created, the commands run and the open questions. A blocked row is
reported as blocked; it is never silently dropped. The architecture owner and the human decide a
gap; this command does not.
