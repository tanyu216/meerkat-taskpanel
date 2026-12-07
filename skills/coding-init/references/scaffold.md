# Scaffold the project

Instantiate the stack, tree and rules the architecture package records. Do not choose a stack,
rename a boundary or widen the tree here.

## What exists

| Area | What exists |
|---|---|
| Layout and entry points | the planned tree instantiated exactly; source, tests, docs, migrations and entry files; a newcomer finds the entry from the README |
| Standard | every section of `docs/tech-spec.md` filled from the recorded decisions; no `TBD` |
| Contracts | when the system exposes HTTP: the envelope and error helper, the boundary validator, the pagination helper, the canonical contract and one smoke request; otherwise the recorded `n/a` |
| Configuration surface | `.env.example` naming every key the app reads, the typed loader and schema, the load order, the reload policy, no secret; a missing required key fails loudly |
| Constants and enumerations | one constants home and one definition per enum with its wire form, unknown-value policy and label map; a duplicated literal or a second copy fails the gate |
| Logging | the logger module and factory, the startup level and format keys, the correlation-id helper, the mandatory `info`/`error` sites; no application module calls `console` directly |
| Build and manifests | package/build manifest, lockfile, scripts for install, build, run, test, lint, typecheck and migrate |
| Build entry | a `Makefile` at the root as the one local entry: `make install`, `install-hooks`, `check`, `test`, `test-full`, `build`, `run`, `fmt`, `release-check`, `security` and one `security-<arm>` per arm. Each target delegates to the stack's own command; it is not a second implementation. `make check` is the local gate |
| Local gates | `.githooks/{pre-commit,pre-push,pre-tag}` copied from `assets/hooks/`, executable, installed with `make install-hooks`; each calls a `make` target rather than its own check (`references/ci-gates.md`) |
| Quality tooling | formatter, linter and type checker configuration; all three run locally and fail non-zero |
| Test harness | runner configuration, fixture conventions, one smoke test that boots the skeleton |
| Local run | one documented command plus ports and configuration, from zero to reachable |
| Container / build path | when the runtime form is a container: build file, non-root user, healthcheck, local multi-service definition; otherwise the recorded `n/a` |
| VCS | ignore rules for build output, data directories and environment files |

## The build entry

Start from `assets/build/Makefile` and adapt it to the recorded stack:

- **Delegate, never reimplement.** A target is one line calling the stack's own command
  (`npm ci`, `npm run lint`, `cargo test`, …). The Makefile is the single entry a session types;
  the stack stays the implementation.
- **Keep only real targets.** Delete a target the stack does not have rather than inventing a
  passing placeholder; `make security` exists only when the four arms have local commands.
- **`make check` is the local gate** — fast and static, no service, no full suite. The full
  suite and the security scans stay in CI (`references/ci-gates.md`).
- **`make install-hooks`** points git at `.githooks/`. The three templates there are the
  layer behavior: pre-commit is staged-only, pre-push runs `make check`, a tag push runs
  `make release-check`. A project with its own hook manager keeps it and wires the same
  targets.
- **Existing Makefile = extend in place.** Do not replace a project's own entry; add the missing
  targets under the same names.
- **No `make` on the target platform** → record `n/a — <reason>` and keep the stack's own
  commands as the entry. Never ship a Makefile that cannot run.

## Working rules

- **Existing project = observation.** A row is done when the artifact is found and its definition
  resolves, or the gap is `missing — <reason>` with its follow-up. Improve in place; keep one
  standard.
- **A substitution is a recorded decision.** Do not swap a tool, framework or layer because it is
  easier; settle any stack or boundary change in Step 1 (`references/architecture.md`) with the
  human's E5 confirmation.
- **One source of truth.** The standard owns the rules; the README owns purpose and run; the
  architecture document owns the tree. Everything else points.
- **A shared string value is named, never a bare string literal.** `docs/tech-spec.md` must
  state that a string used by more than one module, or a member of a closed vocabulary, is a
  named constant or an enum member; a value that differs per deployment is a configuration
  key. Name the enforcement point that catches a duplicate.
- **The standard is read before code.** When `docs/tech-spec.md` is written or updated, the
  agent-instruction entry must point at it and state that a session reads it before writing code
  and uses it as the technical standard; a standard nobody is told to read is not enforced
  (`references/agent-instructions.md`).
- **`n/a` is written.** An absent layer, contract or container path gets `n/a — <reason>` in the
  standard; an empty file is not a capability.
- **Secrets and generated files stay out.** No credential, host-absolute path or generated
  artifact is committed.

## Done when

Every row above resolves to an artifact or a recorded `n/a`; `make check` runs, or a stack
without `make` records the build entry and its hook layers `n/a — <reason>`; the smoke test boots
the skeleton, and the local run works from a clean checkout.
