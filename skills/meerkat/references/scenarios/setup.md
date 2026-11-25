# Project directory, session identity and the brief

This page is complete for the local setup around a card; do not read other scenario
pages. Claiming, moving, commenting and delivering need no project directory.

## The project directory

**The board holds no directories.** The only answer is the machine-local map at the config
root (`<config root>/projects.json`), read with `taskctl project dir` and changed only with
`taskctl project map`. **Never read or edit `projects.json` by hand.** Schema and codes:
[`../projects-json.md#managed-by-taskctl`](../projects-json.md#managed-by-taskctl),
[`../projects-json.md#project--directory-what-is-checked`](../projects-json.md#project--directory-what-is-checked).

A project with **no directory** is a complete answer — do not invent one. A project **absent**
from the map has none; do not guess. When a step needs it, stop and ask for the directory
**and the branch**:

```text
No local directory is registered for project <project>.
Which directory does it work in — and which branch should cards start from and land back on?
The checkout is on <branch> (the default). I will register both with
`taskctl project map set <project> --local-path <dir> --base-ref <ref> --merge-ref <ref>`.
```

Omitting both refs follows the checkout — deliberate, never the default. A detached HEAD has no
default: list the local branches and ask. A `--no-dir` entry has no refs.

Lookup failures: [`../projects-json.md`](../projects-json.md).

## Project-level rules

Once the directory resolves, the relevant rule files are fixed paths under
`<project-dir>/docs/agents/`: `create-card.md`, `decision-policy.md`,
`branch-worktree-workflow.md`, `worktree-scope.json` when the project carries one,
plus the tracker, domain and label files. Do not scan the directory, and a missing file
means the skill's built-in default.

## Session identity

Stamp every write with `--actor-kind <kind> --session-id <id>`. Derive the id with
`taskctl session id <ref> --seg <seg> --owner <name>`; offline, `scripts/session-id.mjs`
computes it (see [`../cli/core.md`](../cli/core.md)). A self-claimed card's `--seg manual` row
and its close are in
[`execute.md`](execute.md#the-cards-session-row-manual-claim).

## Working outside a card

Parallel session work follows `<project-dir>/docs/agents/branch-worktree-workflow.md` when the
project has one. `taskctl worktree create <slug>` makes the session tree; `status` / `leave` /
`sweep` own its lifecycle, `lane/` trees belong to the loop, and landing never touches a session
tree — merge it yourself, then `leave --remove` (clean and merged only).

## Keeping the brief fresh

A card exported into a project directory is a **snapshot**. Register it once with the local
event hub — `export watch <ref> --dir <dir> --detach` — and check it with `--watch-status`;
`--stop` ends it, and the portable form is `--once`. Never use a plain `&`: the hub, not your
shell, owns the connection. It writes `.meerkat/<identifier>/card.md`, stops at `done` or
`canceled`, and is one-way — re-read the brief before a decision, and never hand-edit it.
**A supervisor-dispatched worker starts no watcher.**

<!-- read-next:begin -->
- [`../projects-json.md#managed-by-taskctl`](../projects-json.md#managed-by-taskctl)
<!-- read-next:end -->
