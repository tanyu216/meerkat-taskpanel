# CI and local gates

CI is the final gate and runs when a branch is pushed to the remote. It is not a lane step: a
delivery lane runs the checks its own change needs, and the remote push runs the full suite.

## The full CI

One pipeline, on every push and pull request:

1. install from the committed lockfile;
2. lint, format check and typecheck;
3. the full test suite with the recorded coverage floor;
4. contract and canonical-contract checks;
5. configuration-key and enumeration drift checks;
6. build;
7. the four security arms (dependency audit, secret scan, SAST, SBOM).

Start from `assets/ci/github-test.yml` and adapt each command to the recorded stack. Pin every
action to a commit. The security arms are written by `scripts/security-tools.mjs --ci-plan` /
`--ci-write`; each arm's scanner exit code is its gate.

Aggregate the full-suite jobs into one required check (`ci-success`). The security arms are
written as separate workflows; require every arm's own check, and add an aggregate where the
provider supports one. A job that is renamed, removed or silently skipped fails the aggregate.
A scan that produced no readable report is not a pass.

## The local gate

The local gate is fast and static: parse, lint, format check, typecheck and the contract or path
checks that need no service. It does not run the full suite and does not run the security
scanners. Its entry is `make check` (the scaffold's build entry, `references/scaffold.md`);
pre-commit, pre-push and pre-tag run the same target and print what they run; an escape hatch
must be explicit and announced.

## Gate honesty

- A gate names its real entry point and the change that makes it fail (a failure probe).
- A placeholder or liveness-only service is `not a gate — <reason>`.
- An unexecuted gate is `unverified — <reason>`, never a pass.
- The coverage floor names every runtime subsystem it excludes.
- A parity or drift check enumerates every enforcement site it covers.
- A red gate is a blocker; a waiver is a recorded human decision.

## Done when

The remote push runs the whole suite and the security arms, `ci-success` reports the suite and
every arm's check is required, the local gate is fast and idempotent, and every gate has a
command and a failure probe.
