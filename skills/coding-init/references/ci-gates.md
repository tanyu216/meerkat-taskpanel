# CI and the local gates

Three local layers and the remote CI run the **same gate list**, defined once as `make` targets.
A hook is feedback: a fresh clone has none and `--no-verify` skips them, so a gate that must not
be bypassed lives in CI, never only in a hook.

## The layers

| Layer | Question it answers | Budget | Runs |
|---|---|---|---|
| pre-commit | Is this commit obviously broken? | seconds, staged files only | format check, file-scoped lint, a staged secret scan, append-only migrations when the project has them |
| pre-push | Is this push worth the remote? | ≤ 60 s, fast static | `make check`: lint, format check, typecheck, contract and drift checks; `make release-check` when a tag ref is pushed |
| pre-tag (run by hand) | Is this tag releasable? | ≤ 60 s | `make release-check`: version carriers, tag↔version, a filled changelog section |
| CI | The authoritative gate | full | the full suite with the coverage floor, contract, build and the four security arms |

Never put in pre-commit: the typechecker, the test suite, a build, anything that needs the
network. Never put in pre-push: the coverage floor, the security scanners, a container suite —
they are CI's.

A container suite at pre-push is an **explicit project decision with a named cost** (a Docker
daemon and minutes per push). A project that makes it records it in the standard; the template
does not, because the default local gate stays fast and static.

## The hook templates

`assets/hooks/{pre-commit,pre-push,pre-tag}` are plain POSIX `sh`: no dependency, committed with
the project, and installed with `make install-hooks` (`git config core.hooksPath .githooks`).
A project that already ships a hook manager (husky, lefthook, the pre-commit framework) keeps it
and wires the same targets instead; the templates are the zero-dependency default.

- **pre-commit** selects `git diff --cached --name-only --diff-filter=ACMR` and checks only
  those files. It never rewrites a file, restages a rewrite, or runs the whole tree.
- **pre-push** reads the pushed refs from stdin: a branch ref runs `make check`, a tag ref runs
  `make release-check`. A deletion changes no tree and is skipped.
- **pre-tag** is not a git event: run it by hand before `git tag`.
- **Skip switch:** `--no-verify`, or the one announced environment switch the project records.
  A silent skip is a defect.
- An unadapted placeholder fails closed; a step the stack does not have is deleted, never left
  passing.

## The gate list is defined once

`make check`, `make test` (the tests this change needs), `make test-full` (the full suite with
the coverage floor), `make build`, `make release-check`, `make security-<arm>`. Every layer and
every host's pipeline call those targets; a hook that reimplements a gate is the defect this
section exists to prevent. The targets are in the scaffold's build entry
(`references/scaffold.md`).

## The host matrix

| Host | File | The required check |
|---|---|---|
| GitHub | `.github/workflows/check.yml` from `assets/ci/github-test.yml`; each security arm is its own file from `assets/security/github/` | `ci-success` plus every arm's check, required in branch protection |
| GitLab | `.gitlab-ci.yml` from `assets/ci/gitlab-ci.yml` | "Pipelines must succeed" on a protected branch plus MR approval — GitLab has no aggregate job |
| Gitea / Forgejo | `.gitea/workflows/` or `.forgejo/workflows/`, reusing the GitHub file | the same required checks |
| Bitbucket | `bitbucket-pipelines.yml`, composed | Branch permissions' required builds |
| Azure Pipelines | `azure-pipelines.yml`, composed | the branch policy's required checks |
| Jenkins | `Jenkinsfile`, declarative only, composed | multibranch plus required status |
| No CI host | only the hooks; the project adds `make test-full` to pre-push and records the edit | record `n/a — no CI host`: the gate is advisory and is never claimed as enforced |

GitLab ships a template because its pipeline has no aggregate job and its `rules:` cannot be
translated from GitHub mechanically. Every other host is composed at that moment from the same
gate list; nothing is generated for it.

## The full CI

One pipeline, on every push and pull request:

1. install from the committed lockfile;
2. lint, format check and typecheck;
3. the full test suite with the recorded coverage floor;
4. contract and canonical-contract checks;
5. configuration-key and enumeration drift checks;
6. build;
7. the four security arms (dependency audit, secret scan, SAST, SBOM).

Start from `assets/ci/github-test.yml` or `assets/ci/gitlab-ci.yml` and adapt each command to the
recorded stack. Pin every action or image to a commit or digest. The security arms are written
by `scripts/security-tools.mjs --ci-plan` / `--ci-write`; each arm's scanner exit code is its
gate.

Aggregate the full-suite jobs into one required check: `ci-success` on GitHub and Gitea/Forgejo,
"Pipelines must succeed" on GitLab, the branch policy elsewhere. On GitHub the security arms are
separate workflows — one file per arm, so adding an arm is a new file, never an edit to an
existing one. Require every arm's own check. A job that is renamed, removed or silently skipped
fails the aggregate. A scan that produced no readable report is not a pass.

## Gate honesty

- A gate names its real entry point and the change that makes it fail (a failure probe).
- A placeholder or liveness-only service is `not a gate — <reason>`.
- An unexecuted gate is `unverified — <reason>`, never a pass.
- The coverage floor names every runtime subsystem it excludes.
- A parity or drift check enumerates every enforcement site it covers.
- A red gate is a blocker; a waiver is a recorded human decision.

## Done when

The remote push runs the whole suite and the security arms; one aggregating check is required
(or the host's equivalent is configured); the three hook layers exist, call the same targets and
are installed; every gate has a command and a failure probe.
