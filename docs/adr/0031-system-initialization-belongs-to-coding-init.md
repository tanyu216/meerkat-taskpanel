# 0031 — System initialization belongs to coding-init; Linus designs the architecture

## Status

Accepted — 2026-11-19.

> **Note (2026-12-07):** **Superseded in part by [ADR 0047](0047-architecture-design-belongs-to-coding-init.md).**
> System architecture design moved from `linus` into `coding-init` Step 1; the system-initialization
> and remote-push CI gate clauses stand.

## Context

ADR 0007 moved the security toolchain to Linus and closed a reachability gap, but the
architecture flow also carried the project scaffold, the document set, the agent instructions,
the CI skeleton and the release/deploy paths. That mixed pre-coding architecture decisions with
instantiation: a role card could reason about boundaries and then hand-write a linter config, and
the same card was expected to run the full suite and a security scan. The result was duplicated
gates, a long role workflow and a scaffold nobody owned.

The split requested by the human: Linus decides the system architecture before code; a separate
command instantiates it; CI is the final gate on a remote push.

## Decision

- A new **command-only** skill, `coding-init` (`disable-model-invocation: true`), owns system
  initialization: the project scaffold, the project documents, the agent instructions, the build
  and quality tooling, the test harness, the local run, the container path, the CI full-suite and
  security configuration, the release/deploy files, and the security toolchain (selection, check,
  install and CI write).
- **Linus** owns the pre-coding architecture package: system framing, technical framework
  research and selection, DDD and modular design, boundaries, data model, external contract,
  configuration surface, technical standard, ADRs and the E5 review. Its handoff names the
  `/coding-init` run; the command is human-invoked, so a role does not call it.
- **`setup-meerkat`** installs and configures Meerkat itself. It points at `coding-init` for
  system initialization and ships no part of it.
- **CI is the final gate on a remote push**: the full test suite with the coverage floor and the
  four security arms, strict by default (`SCAN_STRICT=1`). Lane roles run the checks their change
  needs and do not read the CI result; the reviewer audits security against the manual checklist.
- ADR 0007's security-toolchain clause is superseded; the rest of ADR 0007 stands.

## Why

- **One reason to change per owner.** Architecture decisions and their instantiation fail for
  different reasons and change at different times.
- **Lane evidence is scoped.** A small change runs the tests that cover it; the whole suite runs
  once, at the remote push.
- **An explicit initializer.** A human runs `/coding-init` after the architecture is approved,
  the same way `/setup-meerkat` installs the board.

## Consequences

- `coding-init` is installed on the primary agent kind only, like `setup-meerkat`. A Linus running
  on another kind does not carry the toolchain; initialization is a setup-time act and CI is the
  final scanner, so the reachability gap ADR 0007 named is accepted as the cost of one owner.
- An existing install keeps a stale `skills/linus/scripts/` until it is refreshed with `--force`;
  the installer does not delete files it did not write this run.
- The security toolchain tests, the installer guard scan and the release manifest move their
  paths to `skills/coding-init/`.
