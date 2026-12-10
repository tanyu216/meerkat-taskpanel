# Project documents

One document owns each fact. A second copy is a drift source, not a convenience.

## The set

- **`README.md`** — purpose, the shortest run and test commands, and links to the deeper
  documents. It does not restate the standard or the architecture.
- **`GLOSSARY.md`** — the codebase terms, plus a `## Product language` pointer to
  `design/glossary.md` (or a line saying product terms are not recorded). It does not copy
  product terms.
- **`CONTRIBUTING.md`** — the steps a person executes: getting a clone working, the local gate
  commands and how to propose a change. It points at the branch & worktree rule page for where
  parallel work is isolated, the refs, the confirmation gate, the commit rule and the cleanup
  order, and at the standard for the rules.
- **`CHANGELOG.md`** — one empty `## [Unreleased]` between releases and one
  `## [X.Y.Z] - YYYY-MM-DD` section per released version, written at the release merge. A feature
  branch leaves it unchanged unless the recorded release policy says otherwise.
- **Community files** — on a community open-source project: `LICENSE`, `SECURITY.md`,
  `CODE_OF_CONDUCT.md`, `.github/CODEOWNERS` and the issue/PR templates. Otherwise record
  `n/a — not a community open-source project` in the standard.

## Working rules

- **A missing document is a change, not a rewrite.** Read what exists, record the delta, and keep
  the project's own voice.
- **Ownership test.** If another document owns the fact, write a one-line pointer and delete the
  restatement.
- **Deletion test.** If removing a line would not make a fresh session make a mistake, remove it.
- **One source of truth.** The standard owns the rules, the README owns the entry, the
  architecture document owns the tree.
- **Secrets, dependencies and licences** are decisions; keep them out of the document set until a
  recorded decision names them.

## Non-development projects

The project type is step 1's record; this step consumes it and never decides it again. A project
whose cards do not change the tree — operations, research, coordination, writing — writes a
`CONTRIBUTING.md` that states **cards run without branches**. Its where-work-is-isolated,
protected-line, `base_ref`/`merge_ref`, confirmation-gate and cleanup content, and its
release-line and `CHANGELOG.md` rules, are each `n/a — <reason>`; the commit rule and the local
gate commands stay. `CHANGELOG.md` follows the recorded release policy, or records
`n/a — <reason>`.

## Done when

Every document exists or has a recorded `n/a`, every pointer resolves, and no fact is owned twice.
