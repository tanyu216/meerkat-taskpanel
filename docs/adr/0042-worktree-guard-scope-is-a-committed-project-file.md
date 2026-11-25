# 0042 — The worktree guard's scope is a committed project file

- **Status:** Proposed (2026-11-25)
- **Context:** The guard's opt-in is a single repository-wide marker: carrying
  `docs/agents/branch-worktree-workflow.md` denies every write in the primary checkout. Real
  repositories can run two process zones at once — a card-driven part and a free part (research,
  experiments, a strategy track) that belongs on the integration branch in the primary checkout.
  The only way to spare the free part was to rename the marker, as QuantStrategy did with
  `docs/agents/branch-worktree-policy.md`; the rules page then doubled as the switch and the
  deviation became unverifiable. The user's judgement is that this is a class, not one case.

## Decision

`docs/agents/worktree-scope.json`, optional and committed, sits beside the rules page and
decides the guard's scope:

```json
{ "enforce": true, "free": ["strategies"] }
```

- `enforce` is a required boolean. `free` is an optional list of repo-relative directory
  prefixes; a prefix matches whole path segments, with no globs and no file-level entries.
- With no file, the page's presence arms the guard exactly as before (backward compatible,
  including the former `worktrees.md` name).
- With `enforce: false`, the guard is off for the whole project and the page no longer doubles
  as the switch.
- With `enforce: true`, the guard denies writes inside the primary checkout outside the free
  prefixes, whether or not the page exists.
- An unreadable or invalid file fails **open** and the reason is reported; the only positive
  match is a policy the guard can read.
- The file is **not** an exempt path: a guarded session cannot rewrite its own scope, and no
  `free` prefix covers it — a `free` entry that would reach it (for example `docs/agents`)
  still leaves the file itself refused. Change it from a session worktree or by hand, then land
  it.
- `taskctl worktree status` reports `{ armed, source, free, problem }` in its JSON and one
  `guard:` line in the human view.
- `coding-init` asks once whether part of the repository stays outside the card workflow; when
  it does, it writes the scope file **before** the rules page, because the page can arm an
  already-installed guard before the scope exists. C14 verifies the page names the same free
  paths.

## Why

The guard cannot tell card work from free work: it sees tool calls, not intent. Paths are the
one fact it can decide on, and a committed file is the one declaration a reviewer and a test can
check. Moving the switch out of the page's filename turns an unverifiable rename into a
reviewed change, keeps the existing projects untouched, and leaves the rule layer (the page)
separate from the enforcement layer (the scope).

## Rejected alternatives

| Alternative | Why not |
|---|---|
| Project profiles ("light" vs "standard") | Answers how heavy a project is, not which part of a repository is free; a mixed repository still has no answer. |
| Path scope in the project map | The map is machine-local, uncommitted and unverifiable; it would also couple `foundation` to application state. |
| Globs or file-level scope | Directory prefixes cover the real zones; finer granularity is a sign the zone is drawn wrong. |
| Exempting the scope file from its own guard | It would let a guarded session disarm itself. |
| Renaming the page (the current workaround) | The switch stays invisible to review and to `--check`; it also blocks a future re-run of `coding-init`. |

## Consequences

- Existing projects need no migration: without the file, nothing changes.
- An older installed `taskctl` ignores the scope file and arms on the page. A project moving
  from the rename workaround must refresh the installed CLI **before** renaming the page back,
  and write the scope file **before** the page lands, or its free zone is denied in the
  meantime.
- The scope file travels with the repository, so the declaration is reviewed like any other
  rule.
- `taskctl worktree status` gains one field group and one human line; the CLI's flag surface is
  unchanged.

## Non-goals

Per-track `base_ref` / `merge_ref`, per-track roles or review intensity, a guard policy
language, and the QuantStrategy repository's own migration (a separate card).
