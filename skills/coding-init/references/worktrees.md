# Worktree rules and the guard

Step 9. Two parts: the project's **worktree and branch rules** page under `docs/agents/`, and the
optional runtime guard that makes the rules hard to ignore. The page is the project's rule and
the guard's opt-in marker; the guard is a best practice, not a mandatory install.

**Install it last.** This step runs after every other primary-checkout write in this skill: the
scaffold, the project documents, the `docs/agents/` rules, the agent-instruction entry, the
security files and the CI files. Once `docs/agents/worktrees.md` exists and a guard is active,
writes to the primary checkout are denied — including the instruction-entry write. If a guard was
already active from an earlier run, writing the page arms it mid-run: finish the remaining writes
from a session worktree under `.worktrees/<slug>`.

## The page: `docs/agents/worktrees.md`

The page a human session and a card worker both read. It states the rules, never copies the ref
values:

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
4. Landing order: merge first, then `git worktree remove`, then `git branch -d`. A worktree
   with uncommitted changes is never removed.
5. `.worktrees/` and `.claude/worktrees/` belong in `.gitignore` and `.dockerignore`; a
   session worktree is never registered in the loop's `workspaces.json`.
6. **Off switch:** deleting this file removes the project from the guard's protected set;
   existing worktrees are never deleted by that act.

Do not repeat the branch names in prose. The map is the value; this page is the rule.

## The refs: `taskctl project map set`

The loop reads `base_ref` / `merge_ref` from the project map. They are **project rules**, not
directory facts, and `project map set` is their only writer:

```bash
taskctl project map show <id> --json          # read the entry and its refs
taskctl project map set <id> --local-path <dir> --base-ref <ref> --merge-ref <ref>
```

Recommend `base_ref = merge_ref =` the project's integration branch. Both are probed in the
registered directory; a value that does not resolve is `PROJECT_REF_UNRESOLVED`, and `--no-dir`
is refused while a rule is declared. A `merge_ref` the checkout is not on is written unchanged:
the default `integration` landing advances it by ref and needs no checkout there. If the
installed CLI predates these flags, say so and leave the refs undeclared; never hand-edit
`projects.json`.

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
`docs/agents/worktrees.md`; a linked worktree is allowed; a write to the protected primary
checkout is denied with the recovery command.

### The questions

Report the detected facts first: which kinds are installed, which have a CLI, and which hook
files already exist. Then ask only the choices that remain:

1. **Enable the guard for this project?** Recommended: yes, once the project has adopted
   `docs/agents/worktrees.md`. Say what each option changes: **yes** writes the hook entries,
   and a write to the primary checkout is then refused with a recovery command; **skip** leaves
   the rules as prose only.
2. **Which kinds?** Offer the detected kinds that have a CLI, recommended: all of them. A kind
   with no CLI is reported, not guessed. Say that this decides which agents the guard can stop.
3. **Claude settings scope?** Recommended: the user-level file (the same one the Meerkat session
   hook uses), which applies to every project. A project-level file is committable and
   team-shared, but still user-overridable.
4. **Codex hook location?** Recommended: the user-level `hooks.json`, which loads everywhere.
   The project `.codex/hooks.json` loads only in a trusted workspace.
5. **pi extension location?** Recommended: `~/.pi/agent/extensions/`, the default load path. If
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
second layer. The project's own opt-in is still `docs/agents/worktrees.md`.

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

Deleting `docs/agents/worktrees.md` removes the project from the guard's protected set. Existing
worktrees are never deleted by that act; remove them with `taskctl worktree leave` / `sweep`.
The hook entries may stay installed — they become no-ops for this project and still guard any
other project that carries the marker.
