# 0033 — The gate layers ship with coding-init

## Status

Accepted — 2026-11-19.

## Context

ADR 0031 moved CI into `coding-init`, but its `ci-gates.md` stated the local gate in prose only,
and a test pinned the boundary "gate mechanics belong to the project" (`ci-gates.md` may not
name `.githooks/` or `core.hooksPath`). Every initialized project therefore reinvented its
pre-commit and pre-push hooks, and the property that matters — the hook and CI run the same
commands — was left to chance.

## Decision

- `coding-init` ships three POSIX `sh` hook templates, `assets/hooks/{pre-commit,pre-push,pre-tag}`,
  and a `make install-hooks` target that sets `core.hooksPath .githooks`.
- **One gate list, defined once** as `make` targets (`check`, `test`, `test-full`, `build`,
  `release-check`, `security-<arm>`). Hooks and every CI host call those targets; a hook that
  reimplements a gate is a defect.
- The layers: pre-commit checks staged files only and never rewrites; pre-push runs
  `make check` (and `make release-check` when a tag ref is pushed); CI is the authority.
  A container suite at pre-push stays an explicit project decision with its cost recorded.
- A second CI template ships for GitLab (`assets/ci/gitlab-ci.yml`); the GitHub template serves
  Gitea and Forgejo; every other host is composed at that moment. No generator is added.
- A project that already ships a hook manager (husky, lefthook, the pre-commit framework) keeps
  it and wires the same targets; the templates are the zero-dependency default.

## Why

- **Hooks are feedback, CI is enforcement.** A fresh clone has no hooks and `--no-verify` skips
  them, so nothing that must not be bypassed lives only in a hook.
- **One source of truth for a gate.** A hook that duplicates a `make` target drifts from it; the
  same target everywhere cannot.
- **GitLab needs its own file, not a translation.** Its pipeline has no aggregate job and its
  `rules:` cannot be mapped from GitHub mechanically.

## Consequences

- The roles test no longer forbids `.githooks/` in `ci-gates.md`; it requires the templates and
  says a project may keep its own hook manager.
- `assets/ci/gitlab-ci.yml`, `assets/hooks/*` and the new `make` targets join the release
  manifest and the self-check.
- A host with no CI records `n/a — no CI host`; its gate is advisory and is never claimed as
  enforced.
