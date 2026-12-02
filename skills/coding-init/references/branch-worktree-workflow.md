# Branch & worktree workflow

Step 9. Four parts: the **branches** every change starts from and lands on, the project's
**branch and worktree rules** page under `docs/agents/`, the optional **scope file** that marks
free zones, and the optional runtime guard that makes the rules hard to ignore. The page is the
project's rule, and without a scope file it is also the guard's opt-in marker; the guard is a
best practice, not a mandatory install.

## Development work only

Branch management belongs to a project whose cards change the tree — features, bugs,
implementation, refactors. Ask once whether that is what this project's cards produce, and
recommend the answer the card-scope step recorded: development work gets branches; operations,
research, coordination and writing do not.

**Default: a non-development project does not get branch management.** Do not write the rules
page or the scope file, do not declare `base_ref`/`merge_ref`, and do not offer the guard; record
that the project's cards run without branches and stop this step. The host's `--workspace=shared`
setting, not this project's rule, is what makes every card run in the checkout. If an earlier run
wrote a page or declared refs, report them and ask — never delete them silently.

Only a development project continues with the rest of this page.

**Install it last.** Every other primary-checkout write comes first — scaffold, documents, the
`docs/agents/` rules, the instruction entry, security and CI files. Once the page exists and a
guard is active, a primary-checkout write is denied; a guard already active from an earlier run
arms as the page lands, so finish anything remaining from `.worktrees/<slug>`. A scope file is
written **before the rules page**: a page that lands first can arm the guard before the scope
exists, and then the scope write itself is denied.

## An earlier run's page name

An earlier run wrote the page as `docs/agents/worktrees.md`. Before writing the page, check:

- **Only the former name:** move it to `docs/agents/branch-worktree-workflow.md` with `git mv`
  (the rename keeps its history), then rewrite every reference to the former path in the
  project's text — the instruction entry, `CONTRIBUTING.md`, the READMEs and `docs/`. Report
  each file changed.
- **Both names:** report a **conflict** and change neither page; ask which one the project
  keeps. Never merge the two or pick one silently.
- **Only the new name:** nothing to migrate.

The guard still reads both names, so an unrenamed project keeps its protection and the move is
never urgent. When a guard is already active, the move and the pointer edits are primary-checkout
writes: do them from `.worktrees/<slug>` and land them with the rest of step 9.

## The branches

The entry states these for orientation; the project map holds the values and this page owns the
rules and the landing steps. `CONTRIBUTING.md` carries only the steps a person executes and
points here for the workflow rules.

- The integration branch is the only development branch, and both the ref a change starts from
  and the ref it lands on.
- The release line is protected: it advances only by merging the integration branch, and only
  after a human confirms.
- `CHANGELOG.md` is the release line's record: written only on the release branch
  (`release/vX.Y.Z`, or the project's recorded name), never on the integration branch and never
  on a feature branch. `[Unreleased]` stays empty between releases.

A project with no release line records that, and the changelog rule goes with it.

## The page: `docs/agents/branch-worktree-workflow.md`

The page a human session and a card worker both read. It states the branch rules above and the
worktree rules below, and never copies the ref values: the entry states the refs for
orientation, and the project map holds the values. A project with free zones also states their
paths on the page.

1. Parallel work never happens in the primary checkout; it happens under `.worktrees/`.
2. Ownership partition: `lane/<ref>[-r<round>][-<slug>]` belongs to the loop. The slug is the
   card title as lower-case ASCII words (at most 40 characters); a title with no ASCII word
   leaves the identifier-only name. A session never creates, reuses, commits to or deletes a
   lane worktree. Human work uses `<type>/<slug>`; never name a session worktree after a card
   id.
3. Cards branch from the project's declared `base_ref` and land on `merge_ref`; read both with
   `taskctl project map show <id> --json`. Landing merges in the loop's own
   `.worktrees/.integration` worktree and advances `merge_ref`; the primary checkout is only
   fast-forwarded (and only while clean) when it holds that branch, so it need not be kept
   there. `--landing=checkout` restores a direct merge into the primary checkout, which then
   must be on `merge_ref`.
4. Landing order: merge first, then `git worktree remove`, then the lane branch. A worktree
   with uncommitted changes is never removed. The loop's patrol then closes the lane out: a
   clean, merged lane is removed within a tick (directory, `.git/worktrees/<slug>` entry and
   `lane/…` branch together); a dirty or unmerged lane is kept and reported with its card and
   owner; a card gone from the board leaves an orphan lane, removed only after a one-hour grace
   once it is clean and merged. A `prunable` registration, a directory with a dangling `.git`
   link, or a lane branch without its tree is repaired on the next patrol under the same
   card-state rule: the directory and branch go only for a terminal card (branch proven merged)
   or a confirmed-gone card past the grace; a live or unknown card's broken lane is kept.
   `taskctl worktree sweep --dry-run` reports what the loop would remove and what it keeps; a
   session's own sweep never removes a lane.
5. `.worktrees/` and `.claude/worktrees/` belong in `.gitignore` and `.dockerignore`; a
   session worktree is never registered in the loop's `workspaces.json`.
6. **Off switch:** `docs/agents/worktree-scope.json` with `{"enforce": false}` is the explicit
   switch; without a scope file, deleting this page opts out. Existing worktrees are never
   deleted by either act.

Do not repeat the branch names in prose. The map is the value; this page is the rule.

## The scope file: `docs/agents/worktree-scope.json`

Optional and committed. It exists for a repository that runs **two process zones**: card work
in one part, free work (research, experiments, a strategy track) in another. The page states
the rules; this file states where the guard applies.

```json
{ "enforce": true, "free": ["strategies"] }
```

- `enforce` is a required boolean.
- `free` is an optional list of repo-relative directory prefixes. A write under one is allowed;
  a prefix matches whole path segments, so `strategies` does not cover `strategies-notes`. No
  globs and no file-level entries.
- **Absent** — the page's presence arms the guard, as before.
- **`enforce: false`** — the guard is off for the whole project; the page no longer doubles as
  the switch.
- **`enforce: true`** — the guard is on outside the free prefixes, whether or not the page
  exists.
- An unreadable or invalid file fails **open**, and `taskctl worktree status` reports the
  problem in its `guard` line.

When the user says part of the repository stays outside the card workflow, write this file
before the rules page and name the same free paths on the page. The file is not an exempt path:
a guarded session cannot rewrite its own scope, and no free prefix covers it — a `free` entry
that would reach it (for example `docs/agents`) still leaves the file itself refused. When the
page already exists and a guard is active, create or change the file from `.worktrees/<slug>`
and land it.

An existing project that renamed the page to keep the guard off moves back to this contract:
refresh the installed CLI first (an older guard ignores the scope file and arms on the page),
write `docs/agents/worktree-scope.json` and rename the page to `branch-worktree-workflow.md` in
one session worktree, then land both together.

## The refs: `taskctl project map set`

The loop reads `base_ref` / `merge_ref` from the project map. They are **project rules**, not
directory facts, and `project map set` is their only writer:

```bash
taskctl project map show <id> --json          # read the entry and its refs
taskctl project map set <id> --local-path <dir> --base-ref <ref> --merge-ref <ref>
```

**Ask which branch cards start from; do not adopt the checkout or a `main`/`dev` convention
without asking.** Default to the branch the project directory has checked out now
(`git -C <dir> branch --show-current`) and name that branch in the question, so a feature or
release checkout is not adopted silently. Ask once: *Cards will be checked out from and land back
on which branch? The checkout is on `<branch>`.* On a detached HEAD there is no default: list the
local branches and ask. Write the answer as `base_ref`, and set `merge_ref` to the same branch
unless the user names a different integration branch. Write the chosen branch explicitly: leaving
a rule undeclared means the loop follows whatever the checkout holds at dispatch (base) or
acceptance (merge), so it is a deliberate answer, never the default. `merge_ref` must be a local
branch; only `base_ref` may be a remote-tracking ref. Do not ask when the entry already declares
both rules (report them unchanged), when the user already named the branch, or for a project with
no directory.

Both are probed in the registered directory; a value that does not resolve is
`PROJECT_REF_UNRESOLVED`, and `--no-dir` is refused while a rule is declared. A `merge_ref` the
checkout is not on is written unchanged: the default `integration` landing advances it by ref and
needs no checkout there. If the installed CLI predates these flags, say so and leave the refs
undeclared; never hand-edit `projects.json`.

## The guard

A best practice, not a mandatory install:

- **Skip** is a valid answer; record `skipped` and do not nag.
- A user may configure the same hooks by hand from this page; say so.
- This is the only initialization point. Do not add this wiring to the installer or to a
  per-kind install script — `coding-init` owns it.
- Nothing here is a sandbox. Claude project hooks can be disabled, Codex hooks require trust,
  and pi has no sandbox at all. Say that plainly rather than promising enforcement.

### What it writes

The installed `taskctl worktree` command is the one mechanism every runtime calls. The hook
adapters are thin translators:

| Kind | File | Entry |
|---|---|---|
| Claude | the settings file the user chose (`~/.claude/settings.json` by default) | `PreToolUse` on `Edit\|Write\|MultiEdit\|NotebookEdit\|Bash\|EnterWorktree` → `taskctl worktree guard --runtime claude`; `SessionStart` → `taskctl worktree status` |
| Codex | `~/.codex/hooks.json` (or the project's `.codex/hooks.json` when trusted) | `PreToolUse` on `Bash\|apply_patch\|Edit\|Write` → `taskctl worktree guard --runtime codex`; `SessionStart` → `taskctl worktree status` |
| pi | `~/.pi/agent/extensions/meerkat-worktree-guard.ts` | `tool_call` → `taskctl worktree guard --runtime pi` |

The policy is in the installed CLI, not copied into the hooks: a project opts in by carrying
`docs/agents/branch-worktree-workflow.md`, and the page's former name
`docs/agents/worktrees.md` still opts in so an unrenamed project keeps its guard. When the
project carries `docs/agents/worktree-scope.json`, that file decides instead — `enforce:false`
disarms it and `free` names the subtrees the guard lets through. A linked worktree is allowed;
a write to the protected primary checkout is denied with the recovery command.

### The questions

Report the detected facts first: which kinds are installed, which have a CLI, and which hook
files already exist. Then ask only the choices that remain:

1. **Does any part of this repository stay outside the card workflow?** Recommended: no — the
   whole repository follows the workflow. If yes, take the paths and write
   `docs/agents/worktree-scope.json` (`enforce: true`, `free: [...]`) before the page, and name
   them on the page. Say that the guard then protects only the rest of the checkout; a
   whole-repository project writes no scope file.
2. **Enable the guard for this project?** Recommended: yes, once the project has adopted
   `docs/agents/branch-worktree-workflow.md`. Say what each option changes: **yes** writes the
   hook entries, and a write to the primary checkout is then refused with a recovery command;
   **skip** leaves the rules as prose only. A whole-project off later is
   `{"enforce": false}` in the scope file, not a rename.
3. **Which kinds?** Offer the detected kinds that have a CLI, recommended: all of them. A kind
   with no CLI is reported, not guessed. Say that this decides which agents the guard can stop.
4. **Claude settings scope?** Recommended: the user-level file (the same one the Meerkat session
   hook uses), which applies to every project. A project-level file is committable and
   team-shared, but still user-overridable.
5. **Codex hook location?** Recommended: the user-level `hooks.json`, which loads everywhere.
   The project `.codex/hooks.json` loads only in a trusted workspace.
6. **pi extension location?** Recommended: `~/.pi/agent/extensions/`, the default load path. If
   the project installs the package with `pi install`, its own manifest already loads the
   extension; do not write a second copy.

### Act

Run the bundled writer; show its `--dry-run` report before writing:

```bash
node <skill-dir>/scripts/worktree-init.mjs \
  --home <home> --project <dir> --cli <taskctl-shim> \
  --runtime claude,codex,pi --claude-settings <file> [--dry-run] [--json]
```

It merges every hook (never replacing an unrelated one), is idempotent, and reports `written` /
`unchanged` / `skipped` / `conflict` per kind. A second run reports `unchanged`.

If the settings still carry an older hand-installed guard
(`meerkat-taskpanel-worktree-guard.sh`), the writer reports it as a warning. Do not delete it
silently: the new guard supersedes its dirty-file heuristic, and keeping both is allowed as a
second layer. The project's own opt-in is still `docs/agents/branch-worktree-workflow.md`; a
scope file beside it decides the free subtrees.

After the write:

1. **Codex:** open `/hooks` in Codex, review the entry, and trust it. Until then the hook is
   inert. This is a manual step; `coding-init` must not run `--dangerously-bypass-hook-trust`.
2. **pi:** print the launcher shape for the project: `cd <project>/.worktrees/<slug> && pi`.
   pi has no `--cwd`; the launch directory is the only reliable pin, and the extension is a
   guardrail.
3. **Verify:** run `taskctl worktree status` from the project and paste one sample payload
   through the guard (the reference in the `meerkat` skill's `references/cli.md` has the exact
   shapes).
4. **Report** each kind as `written` / `unchanged` / `skipped` / `conflict`, and name the Codex
   trust step as still open until the user confirms it.

## The off switch

`{"enforce": false}` in the scope file is the explicit off switch. For a project without a
scope file, deleting the page is the legacy opt-out (rule 6); the former name counts as an
opt-in too, so remove both. Renaming the page is not a switch. Nothing is deleted on the page's
behalf. Remove a leftover worktree with `taskctl worktree leave` / `sweep`. The hook entries may
stay installed — they become no-ops for this project and still guard any other project that
carries the marker.
