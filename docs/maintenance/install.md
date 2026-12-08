# The installer's red lines (BM-18)

`install.sh` is deterministic engineering: **checks that can fail run before any state is
written, writes are reconciled after they land, the installer ships its own test, and the
upgrade contract is this page.** The operator-facing how-to (flags, destinations, per-agent
steps) is [`../ops/install.md`](../ops/install.md); this page is the maintainer's contract —
what an install must never break, what it restarts, what it removes, and which test pins
each line. When you change the installer, change the line here and its anchor in the same
commit; [`test/install/upgrade-redlines.test.mjs`](#test-anchors) fails on either side of
that drift.

## Preserved — an install never writes these, even with `--force`

| What | Where | Rule |
|---|---|---|
| Board `.env` | `<program root>/.env` (`MEERKAT_TASKPANEL_ENV_FILE`) | Seeded once on a fresh install (mode `0600`, from `scripts/install/templates/env.example`); an existing file is kept, tokens and deliberate edits included. The one exception is a **retired** key, removed (below). |
| Per-kind config | `<program root>/.env.<kind>` | Without `--force` an existing file is left alone; with `--force` the template re-renders, and every key the template does not carry (the team list `meerkat-setup` writes, an operator's own key) is re-appended by `keep_unlisted_env_keys`. |
| Board data | `<tree>/.data/` | Created once, mode `0700`; never created-over, never re-chmodded, never pruned (`--force` prunes only `src/`). |
| Operator data in a skill | `skills/<skill>/roles/`, `skills/<skill>/projects.json` | On a forced reinstall both are moved aside before `rm -rf` and restored after the copy — the installer replaces the skill, not the team's roles or the project map. |
| Project map | config-root `projects.json` | Never shipped, never overwritten; a legacy skill-beside map is *merged* into it (target wins, unknown keys kept) before the legacy directory goes. |
| Role record | config-root `roles.json` | Read-only projection: disk is the routing truth, the installer only restores a recorded carrier that vanished from disk. |
| Human identity | `TASKCTL_HUMAN` | A recorded human name (board `.env`, or the shim's default) is re-read on every run; `--force` never re-derives it from `$USER`, so a reinstall cannot re-sign a person's decisions under a second name. |

Related guard: `strip_env_key` rewrites a config through a temp file that keeps the original
mode — a `0600` token-bearing `.env` must not become group-readable (the loader refuses it as
`CONFIG_FILE_INSECURE`) just because a retired key left it.

## What restarts on a changed tree — and what never starts

The server target digests the copied `src/` into `<tree>/.install-state.json` and records it
only after the copy reconciles (below). When the digest changed against the previous install:

- **taskd guard** (`com.meerkat-taskpanel.taskd`, the unit `meerkat-taskpanel-taskd.service`):
  *restarted* (`--restart-if-changed`) — a restart re-runs the loaded job, it is not a load.
- **session + subscribe** (`com.meerkat-taskpanel.session.plist`,
  `com.meerkat-taskpanel.subscribe.plist`, `meerkat-taskpanel-session.service`,
  `meerkat-taskpanel-subscribe.service`): re-run only if already loaded, never
  loaded for the first time.
- **the ping / continue timers** (`com.meerkat-taskpanel.ping.plist`,
  `com.meerkat-taskpanel.continue.plist`, `meerkat-taskpanel-ping.service`,
  `meerkat-taskpanel-ping.timer`, `meerkat-taskpanel-continue.service`,
  `meerkat-taskpanel-continue.timer`, and `meerkat-taskpanel.cron`): **not**
  restarted — they read the new code on their next fire.
- **the local event hub** (no unit): stopped (`stop_local_hub`), so the next `events follow`
  starts one from the new tree.

The lines that bound all of it: **a stopped unit stays stopped**, and an upgrade never loads
anything that was not already running. The units live per agent kind at
`<home>/<agent-dir>/scheduling/` (the guard's under `<prefix>/.meerkat-taskpanel/scheduling/`).

## What an install removes

- The retired key `MEERKAT_TASKPANEL_PROJECTS_JSON`, stripped from the shared board `.env`
  and every per-kind config after the per-kind writers ran — the loader refuses the key, so
  leaving it would break every command (mode preserved, per the guard above).
- A legacy board-skill directory (`meerkat`, `meerkat-taskpanel`): its `roles/` and its
  `projects.json` move first (the map must merge, or the directory is kept), then the
  directory is removed so no old name shadows `meerkat-cli`.
- Retired team and role skill directories (`meerkat-director`, `jobs`, `linus`, `turing`),
  removed by `retire_legacy_team_skills` so `loadRoles` never discovers zombie roles;
  symlinks are left alone so a linked checkout is never touched.
- Nothing else. An install never deletes a copy it did not put in this run's target set.

## Preflight — fail before any state is written

In order, all before the `.env` seed and the first dispatch (a dry run checks nothing):

1. **Dependencies.** The Node floor (`require_node`, builtins only). No other external tool
   is required by design — the failure paths run on shell builtins alone, so an install can
   refuse a bad runtime on a bare PATH. There is deliberately **no** coreutils inventory
   check: the installer is written to degrade, and `test/install/node-check.test.mjs` pins
   the bare-PATH behavior.
2. **Destination paths.** For every selected target: the skills directory
   (`<home>/.claude/skills`, `.codex/skills`, `.agents/skills`, `.gemini/config/skills`,
   `.openclaw/skills`, `.workbuddy/skills`), the server tree (`<home>/.meerkat-taskpanel`),
   and the per-kind config root must have no regular file or dangling symlink blocking the
   destination or its ancestor chain — a non-directory sitting where `mkdir -p` must walk is
   an occupation, refused with the remedy in the message; the deepest existing ancestor must
   be writable.
3. **The port** (only when the taskd guard step will actually load — same skip conditions as
   the guard: `--no-automation`, `MEERKAT_TASKPANEL_SKIP_TASKD_SERVICE`, a skill-host-only
   run, or no node to probe with). `scripts/install/lib/port-preflight.mjs` reads
   `TASKD_PORT` from the env file the board itself will read (else the engine default),
   probes loopback, and refuses **only a port held by something that does not answer
   `/health` as a board** — a board-shaped listener proceeds, because the guard step's own
   "a board is already serving" report owns that case and an upgrade with the board running
   must keep working. The serving address is always read back from the runtime pointer /
   `/health`, never derived from config — that lesson predates this page and is why the
   preflight probes instead of trusting the setting.

Every refusal exits 2 with the remedy named, before anything is written.

## Reconciliation — read back what landed

- **Server tree**: `verifySrcCopy` (`scripts/install/lib/server-install.mjs`) walks the
  *source* after the copy and requires every file to have landed byte-identical in the
  installed tree. The check is directional: extra files in the tree are legitimate (a
  non-`--force` upgrade keeps stale files until `--force` prunes), divergence is not. It
  runs before `.install-state.json` is written, so a failed copy leaves the previous digest
  and the next run still sees the change. A digest mismatch fails the server target with
  the file named.
- **Skills**: `verify_skill_copy` (`scripts/install/_common.sh`) requires the installed
  skill's `SKILL.md` to be readable *through the destination* after `cp -R` / `ln -s` — the
  artifact a partial copy or a dangling link breaks. A mismatch fails that target; `--force`
  re-copies. There is deliberately no per-file hash of the whole skill tree: the source is
  guarded by the skill tests, and this is the failure mode a copy produces.

## The bundled self-test

```bash
bash scripts/install/test.sh                 # sandbox, removed on exit
bash scripts/install/test.sh --prefix <dir>  # your directory, left in place
```

A full `--target all` install into a sandbox prefix, artifact assertions (each board skill
readable, the team skills on the primary kind, the server tree with its `taskd` / `taskctl`
launchers and install state), then an idempotent re-run: exit 0, the recorded src digest
stable, the skill layer reporting "already installed". It never touches a service manager
(the guard and hub-stop bypasses, supervisor `none`), never builds `web/dist`, and never
writes outside the sandbox — safe on a laptop and in the container. The service-manager
legs stay in `test/install/**` against fake managers.

## Audit record (BM-18, the Multica five-piece set, trimmed to this surface)

| Lesson | Disposition here |
|---|---|
| Port read back from the running system, never derived from config | **Already satisfied** — the guard resolves the live board through the runtime pointer and claims `enabled` only after `/health` answers; the preflight probes, it never trusts the setting. No change. |
| Occupation preflight | **Closed by this work** — destination paths and the guard's port, before any write. |
| Reconcile by the actual commit after checkout | **Closed by this work** — the digest is this installer's commit-number analogue; the copy is verified after the write, before it is recorded. |
| The install script ships its own `.test.sh` | **Closed by this work** — `scripts/install/test.sh`, sandboxed, idempotency included. |
| Upgrade red lines written down | **Closed by this work** — this page, anchored to the code by test. |

Non-goals, recorded: no per-file hashing of skill trees (no observed failure mode); no new
preflight on the npm/npx face (`scripts/install/cli.mjs`) — it shares the server
reconciliation through `server-install.mjs` but owns its own error surface; no dry-run
preflight (a dry run writes nothing and must not fail).

## Test anchors

| Red line | Pinned by |
|---|---|
| Preserved paths and keys (`.env`, `.data`, `roles/`, `projects.json`, `TASKCTL_HUMAN`, unlisted keys, mode on strip) | `test/install/server-install.test.mjs`, `test/install/env-seed.test.mjs`, `test/install/kind-config-migration.test.mjs`, `test/install/install.test.mjs` + this page's name check |
| Restart-if-changed and its limits (stopped stays stopped, timers untouched, hub stopped) | `test/install/scheduling-units.test.mjs`, `test/install/taskd-guard.test.mjs`, `test/install/hub-stop.test.mjs` + this page's name check |
| Retired-key strip and legacy-directory migration | `test/install/skill-file-migration.test.mjs`, `test/install/state-dir-migration.test.mjs` + this page's name check |
| Preflight (paths, port, deps) | `test/install/preflight.test.mjs`, `test/install/node-check.test.mjs` |
| Reconciliation (server, skills) | `test/install/server-install.test.mjs`, `test/install/skill-reconcile.test.mjs` |
| Bundled self-test | `test/install/self-test.test.mjs` (green + red leg) |
| This page names every fact above | `test/install/upgrade-redlines.test.mjs` |
