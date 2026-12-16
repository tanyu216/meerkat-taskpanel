# Roles across agent platforms

Step 3. A role is a standalone skill; **install location no longer decides routing**. The
installer installs all standard role skills (`developer`, `tester`, `reviewer`, `worker`) across
every loop platform in `--target` (`claude`, `codex`, `pi`, `antigravity`) so each platform can
execute any role and serve as a fallback. Actual platform and model routing is decided by **LLM
routing rules** (board UI `Agents → Routing rules`, B28, with one-click initialization) and
per-card `assignee_kind`. There is no roles root and no platform-mapping config key in
`roles.json`. The install record in `<config root>/roles.json` (`recorded_on`) is a **projection**
setup maintains: it is reconciled with disk and drift is reported, but it never routes a claim.

## What detection reports

`detect.mjs --actor-kind all --json` reports, for every discovered role (the standard five
and any custom one), `installedOn`, `recordedOn`, `drift`, `effective` and `fallback`. Per
platform it reports the installed skill names, the roles the kind carries, the loop state and
whether the kind is `available` (it has the director skill). `record` carries the catalog
path, whether it is present/usable, its `updated_at`/`updated_by`, its orphans, and a `drift`
list (`missing`, `unrecorded`, `orphaned`). Installation location is the answer; nothing here
is a write.

## The choice

Show each kind's facts. Recommend **keeping role skills installed across all active loop
platforms and managing platform/model preferences through B28 LLM routing rules** (`Agents →
Routing rules`, one-click initialization) — still with **one supervisor per machine**. If the
user's goal is to route a role to a specific platform or model, direct them to B28 LLM routing
rules or per-card `assignee_kind` rather than moving skill directories around.

If every role already sits on the active platforms and the user asked for no file-level move,
report that placement as `unchanged` and ask nothing. Only when the user explicitly asks to
change disk placement, ask **which kinds carry which role skills** and explain the options:
**all active loop platforms + B28 routing rules (recommended)** vs **restricting/splitting disk
carriers** (`--supervisor-actor-kinds` still names one primary supervisor; more than one
supervisor risks racing for the same cards). Never assign or remove a role on a platform the user
did not approve, and say the cost plainly: a role installed on no available kind is **not claimed
at all**.

`director` follows the primary kind and is not moved by this step; `meerkat-chat`,
`meerkat-setup` and `coding-init` install across every loop kind in `--target`.
`taskctl role migrate` handles role skills only.

## Moving a role

```bash
taskctl role migrate turing --from claude --to codex --home <home> --dry-run --json
# then without --dry-run, after showing the copy
taskctl role migrate turing --from claude --to codex --home <home> --confirm-remove
```

- With more than one carrying kind, name the source with `--from <kind>`; never guess.
- Show the copy before writing. The source skill and its **generated** native definition are
  removed only with `--confirm-remove` and an explicit yes; a role the user did not name is
  never deleted, and an unmarked native file is kept and reported.
- A target that already holds a different copy is a `conflict`; `--force` needs a separate
  yes.
- A re-run of an identical copy is `unchanged`.
- Without `--confirm-remove` the move is a copy: stop and say the source is still there.
- The target's native definition is not written by the command; run
  `install.sh --target <kind>` afterwards.

## Recording the placement

The record is what the next run reports drift against, so record the approved placement even
when nothing moved:

```bash
node <skill-dir>/scripts/detect.mjs --role-record-payload \
  | taskctl role record --file - --home <home> --updated-by meerkat-setup
```

`--role-record-payload` is read-only and never probes the network. `role record` patches only
the roles it is given; a role with no disk carrier becomes `record.orphans` (never
assignable), and `forget` clears it. `install.sh` reads the record but never writes it.

An `available: false` kind (no director skill or no CLI) must not receive a role. A role
with no carrier will never be claimed; report it and ask whether to place it on an approved
kind.

## After the move

Read `taskctl loop --actor-kind <kind>`. The `scan set:` must name Worker and every
role whose cards are created, and its role lines must show the effective platform. A name the
loop does not scan can never claim its cards; that is a finding to report, never "ready".

## Retired structures

A `meerkat-loop` skill, a `meerkat-loop/roles/` tree, or a project `.meerkat/roles/` is
reported as deprecated and never read or deleted. `MEERKAT_TASKPANEL_ROLES_DIR` is different:
pointing at a directory of directories that each carry `role.json` is still a valid
discovery override; only a tree without those markers is retired.

## The team contract

The project's roles are the installed `skills/<role>/SKILL.md` files. The supervisor injects
the handoff; the installed copy is authoritative. The compact index — not a copy of the
workflows — is:

- each role and the shapes it owns, read from its `role.json`; the Reviewer is never routed
  an ordinary card;
- who lands and cleans up: the supervisor's acceptance pass merges the lane and removes the
  worktree; the card's `acceptance_mode` names who may close it; downstream cards come from the
  director's triage, and a defect follow-up outside the card is filed by its finder as a `todo`
  card;
- the handoff markers and their writers: `stage_handoff=required` (the producer role), the
  project's `review_gate` (`coding-init`), and `handoff_consumed_round` / `handoff_declined_round`
  (the director's triage). A card's design/verification shape comes from the project's
  `docs/agents/epic-graphs.md` and the role skills, never from a classification meta.

Point at the installed role skills for the detail; the decision policy stays with the director
lane, and the craft skills the session offers supply the method. This index is not a second copy
of their prose.
