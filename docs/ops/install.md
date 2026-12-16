# Installation

Meerkat TaskPanel ships as **a local server**, **the board, director, interactive team and four
role skills**, and **one plugin root** — the repository itself, which every harness reads in
place:

- **`meerkat-cli`** (`skills/meerkat-cli/`) — the board. Installed for every selected target
  (loop actor kinds and personal-assistant skill hosts).
- **`director`** (`skills/director/`) — the decision hub and the
  supervisor's operator skill: assignment, worker questions and reserved-matter escalation. Installed
  on the **primary kind only** (the explicit `--supervisor=enable` kind when one is named, else the
  sole already-loaded loop supervisor on default `--target all` upgrades, else the first
  `claude|codex|pi|antigravity` in `--target` order; `all` → `claude`). The supervisor finds
  the skill wherever it is installed at runtime; no config records its path. An older copy on a
  non-primary kind is reported and left untouched.
- **`meerkat-chat`** (`skills/meerkat-chat/`) — the human's live console: progress, awaiting
  questions, pending acceptance, `taskctl doctor` and abnormal-card triage; records the human's
  own words with `--as-human`. Installed on **every loop kind in `--target`** (`claude`, `codex`,
  `pi`, `antigravity`) and on personal-assistant skill hosts.
- **`developer`, `tester`, `reviewer`, `worker`** (`skills/<role>/`) — the four
  standalone role skills. Each is a complete role: `SKILL.md`, `role.json` and `references/`.
  Installed by default on **every loop kind in `--target`**, alongside generated native agent
  definitions on platforms that support them (`claude` `.md`, `codex` `.toml`, `pi` `.md`).
  **Installation location no longer decides routing**: installing every role across all loop
  platforms gives each platform full capability, while actual execution platform and model routing
  are decided by **LLM routing rules** (board UI `Agents → Routing rules`, B28) and per-card
  `assignee_kind` (ADR 0052).
- **`meerkat-setup`** (`skills/meerkat-setup/`) and **`coding-init`** (`skills/coding-init/`) —
  the user-invoked setup and project-initialization skills. Installed on **every loop kind in
  `--target`** so any platform window can inspect/configure the installation or initialize a
  repository.

> **"Actor kind" and "agent".** An **actor kind** is the application that runs the agent —
> Claude Code, Codex or Pi / Agent Skills. `--target` installs all three. An **agent** is the identity
> recorded on the board (`--agent jobs|linus|turing`, `install.sh --agent-name`). Kind
> answers *which application*, agent answers *who*. A **host** in this repository means the
> machine, never the application.

There are three layers, and it is worth keeping them straight:

1. **The skills** — `SKILL.md` + `references/` + a wrapper, copied (or, for the board
   skill, symlinked) into the agent's skill directory by `install.sh`. This is
   deterministic, offline, and needs no agent tooling. The board skill is what makes the
   agent able to drive `taskctl`; the role skills carry each role's workflow, and the
   supervisor itself runs as `taskctl run`.
2. **The agent bundle** (Claude Code and Codex) — `install.sh --target claude|codex`
   deploys the rest of that agent's setup too, not just the skill: the agent's own settings
   (`~/.claude/settings.json` / `~/.codex/AGENTS.md`), slash commands (Claude)
   or the scheduling units (Codex), a `taskctl` shim that pins the agent identity, and the
   per-kind config at the **program root** (`<program root>/.env.<actor-kind>` — not under the
   agent directory). Writes
   are **merge-style and idempotent**: a repeat install **exits 0**, leaves every managed
   file and config key at its existing value, and prints a
   `left unchanged — use --force to overwrite` notice; `--force` is the *only* way to
   overwrite. See [Idempotence](#idempotence-re-running-and-force).
3. **The plugin/bundle** — the manifest that lets the agent's own plugin system discover
   and enable the skill. This step needs that agent's CLI, so `install.sh` does **not** run
   it; it prints the command and you run it once. The repository root *is* the board's
   plugin root (`.claude-plugin/plugin.json`), which is what lets every harness share the
   one `skills/` tree instead of receiving a copy. The marketplace has a single entry —
   `meerkat-taskpanel`, sourced at `./`. `director`, `meerkat-chat`, the role skills,
   `meerkat-setup` and `coding-init` are **not** separate marketplace plugins: the root bundle
   carries them from the same tree, and the installer copies the interactive skills (`meerkat-chat`,
   `meerkat-setup`, `coding-init`) and all role skills into **every loop kind in `--target`**,
   while `director` stays on the **primary** agent kind only.

> **Status: the engine has landed in full.** The skill is discoverable, the `taskctl`
> commands it describes are implemented, and the board backend (`src/server/`, HTTP + SSE)
> plus the `web/` frontend are in place. See `CLAUDE.md` for what is still planned (the
> Epic view and iteration management).

## Install methods

Two entry points drive **one** materializer, so an npm install and a source install produce
the same tree, the same launchers and the same config file.

### npm / npx (preferred)

```bash
npx meerkat-taskpanel                                    # server + taskctl + every agent-kind skill
npm install -g meerkat-taskpanel                         # or install the package globally …
meerkat-taskpanel install                                # … and run the installer whenever needed
npx meerkat-taskpanel install --target server            # server runtime + taskctl only
npx meerkat-taskpanel install --target claude,server,pi  # server + those two agents
npx meerkat-taskpanel install --target openclaw          # one personal-assistant skill host
npx meerkat-taskpanel install --no-server                # agent-kind skills only
```

With no subcommand, `install` is assumed. The wrapper ships inside the package, so `npx`
needs `meerkat-taskpanel` to be published (see [`publishing.md`](publishing.md)) — it fetches
nothing else. The published tarball carries the built `web/dist`, so the installed board
serves its UI with no build step.

### From a source checkout

```bash
node scripts/install/cli.mjs --target all              # cross-platform pure Node.js (macOS / Linux / Windows)
bash install.sh --target all                           # POSIX thin wrapper forwarding to scripts/install/cli.mjs
bash install.sh --target claude,server,pi              # server + those two agents
bash install.sh --target all --no-server               # the agent-kind skills, no server
bash install.sh --target server                        # server runtime + taskctl only
bash install.sh --target claude                        # one agent, no server
bash install.sh --target openclaw                      # personal-assistant skill host (two skills)
```

`all` is every agent **plus** the server; `--no-server` leaves the server out, and an
explicit comma list selects exactly the targets named. From a checkout, `web/dist` is
copied if present; if it is absent and `web/node_modules` exists the installer builds it;
otherwise it warns and installs an API-only server (it never runs `npm ci`).

### Platform support matrix

| Area | macOS | Linux | Windows (native) | Windows (WSL2) |
|---|---|---|---|---|
| **Install entry** | `npx meerkat-taskpanel`, `node scripts/install/cli.mjs`, `bash install.sh` | `npx meerkat-taskpanel`, `node scripts/install/cli.mjs`, `bash install.sh` | `npx meerkat-taskpanel`, `node scripts/install/cli.mjs` (no bash required) | Standard Linux path (`npx meerkat-taskpanel` / `bash install.sh`) |
| **Runtime root** | `~/.meerkat-taskpanel` | `~/.meerkat-taskpanel` | `%USERPROFILE%\.meerkat-taskpanel` | `~/.meerkat-taskpanel` (keep on Linux FS, not `/mnt/c`) |
| **Launchers & shims** | POSIX scripts (`0755`) | POSIX scripts (`0755`) | CRLF `.cmd` wrappers (`taskd.cmd`, `taskctl.cmd`, `<agent>\bin\taskctl.cmd`) | POSIX scripts (`0755`) |
| **`--link` mode** | Directory symlink | Directory symlink | Directory junction (`junction`), auto-fallback to copy | Directory symlink |
| **Service manager** | `launchd` (default) · `cron` | `systemd --user` (default) · `cron` | Windows Task Scheduler (`schtasks`, default) | `systemd --user` · `cron` |
| **Graceful stop** | `SIGTERM` / `SIGINT` | `SIGTERM` / `SIGINT` | Cooperative `<name>.shutdown` control file + `schtasks /End` | `SIGTERM` / `SIGINT` |
| **Doubao GUI config** | `~/Library/Application Support/Doubao` | `$XDG_CONFIG_HOME` / `~/.config/{Doubao,doubao}` | `%APPDATA%\Doubao`, `%LOCALAPPDATA%\Doubao` | Linux paths |

### Windows (native & WSL2)

The installer (`scripts/install/cli.mjs` and `scripts/install/lib/orchestrator.mjs`) runs
in pure Node.js ESM with zero external shell dependencies (`bash`, `cp -R`, `ln -s`,
`stat`, `mktemp` are not used).

**Native Windows (PowerShell / Command Prompt):**

```powershell
# via npm / npx (recommended)
npx meerkat-taskpanel

# or from a source checkout
node scripts/install/cli.mjs --target all
node scripts/install/cli.mjs --target claude,server --yes
```

- **Launchers & shims**: `--target server` generates CRLF `.cmd` wrappers at
  `%USERPROFILE%\.meerkat-taskpanel\bin\taskd.cmd` and `taskctl.cmd`. Each agent kind
  gets a Windows `taskctl.cmd` shim under `<home>\<agent-dir>\bin\taskctl.cmd` that
  injects `--agent` and `--actor-kind` before `%*`. Add
  `%USERPROFILE%\.meerkat-taskpanel\bin` to your user `PATH` (or install globally with
  `npm install -g meerkat-taskpanel`).
- **Claude `SessionStart` hook**: Rendered as a cross-platform Node ESM script at
  `<home>\.claude\hooks\meerkat-taskpanel-session-start.mjs` and registered in
  `settings.json` as `node "<hook-path>"`, so it works identically on macOS, Linux, and
  Windows without bash.
- **`--link` on Windows**: Creates a Windows directory junction (`symlinkSync(..., "junction")`),
  which requires neither Administrator privileges nor Developer Mode. If junction creation
  fails on an unsupported filesystem, the installer logs a notice and falls back to a
  recursive copy automatically.
- **Background scheduling (`schtasks`) & graceful shutdown**: `--supervisor=enable` (and
  `--scheduler auto` / `--scheduler schtasks`) registers Windows Task Scheduler tasks for
  `taskd` and the supervisor units (`ping`, `tick`, `subscribe`, `pool`) using native Node
  launchers so no console window flashes. Because Windows lacks POSIX `SIGTERM`, stopping or
  upgrading a running unit writes a cooperative `<name>.shutdown` control file (for example
  `<dataDir>\taskd.shutdown`) that drains in-flight work and exits cleanly before any hard
  termination.
- **Doubao GUI profile lookup (`--target doubao-gui`)**: Probes `%APPDATA%\Doubao` and
  `%LOCALAPPDATA%\Doubao` on Windows (`$XDG_CONFIG_HOME` / `~/.config/{Doubao,doubao}` on
  Linux; `~/Library/Application Support/Doubao` on macOS).

**WSL2:**

Inside WSL2, run the standard Linux install (`npx meerkat-taskpanel` or `bash install.sh`).
Keep `~/.meerkat-taskpanel/.data/` and your project repositories on the WSL2 Linux
filesystem (for example under `~/`) rather than `/mnt/c` — cross-filesystem SQLite WAL
locking and `fs.watch` events on `/mnt/c` are significantly slower and less reliable.

### The server tree

The server target materializes a self-contained runtime at `<home>/.meerkat-taskpanel`
(`<home>` is `$HOME`, or `--prefix`):

```text
~/.meerkat-taskpanel/
├── src/**                # the whole program, migrations included
├── web/dist/**           # the built board (API-only if it could not be produced)
├── package.json
├── bin/taskd             # 0755 launcher: exec node <tree>/src/server/main.mjs
├── bin/taskctl           # 0755 launcher: exec node <tree>/src/cli/index.mjs
├── .env                  # 0600, seeded from the template; never overwritten
├── .env.<actor-kind>     # umask default; one per installed kind, policy not secrets
├── .data/                # 0700, the SQLite board; never deleted
├── logs/                 # 0700, the loop's supervisor.log for every actor kind
└── loop/                 # 0700, the loop's queue, session records, locks and transcripts
```

The tree is self-locating: `src/` resolves `.env`, `.env.<actor-kind>`, `.data` and `web/dist` from its own
position, so `bin/taskd` and `bin/taskctl` work from any directory and with no environment
variables. Add `~/.meerkat-taskpanel/bin` to `PATH`, or use `npm install -g`.

### When a configuration change takes effect

`taskd` and long-lived supervisor processes (`pool`, `subscribe`, `run` daemon) share one
1-second stat-polling watcher (`src/foundation/config-watch.mjs`, `TS-29`) and apply changes
without a restart — live state lands on the values a restart would produce, keeping
`flag > env > file > default` precedence. Whichever writer made the change (a hand edit,
`install.sh`, `taskctl`, the Access panel), the effect is the same. An edit that fails
validation refuses the whole reload atomically: the last applied values stay in force,
`config_reload_failed` is logged at `warn`, and the process carries on — a typo never lands
silently and never takes a daemon down. A deleted config file is not an instruction either: it
also keeps the last applied values. A file absent at startup is still watched and applies
automatically once created.

Per key:

| Keys | When a change applies |
| --- | --- |
| `TASKD_ALLOW_LIST_ENABLED`, `TASKD_ALLOW_CIDRS` | on the running board, within one second — the same path an Access-panel save drives |
| the board token (`<data dir>/token`) | within one second, like a `token rotate` |
| `TASKD_LOG_LEVEL` | within one second on both `taskd` and running supervisor daemons |
| `TASKD_LOG_MAX_BYTES`, `TASKD_LOG_KEEP` | within one second on both `taskd` and running supervisor daemons; the new bound is judged from the next log write |
| `TASKD_URL` | within one second for the running supervisor daemon's ping `/health` probe (and on the next `taskctl` call) |
| `TASKD_LABEL_GC`, `TASKD_LABEL_TTL_DAYS` | within one second (the GC's next sweep uses the new TTL) |
| `TASKCTL_HUMAN` | within one second (requests with no actor header record the new name) |
| `TASKD_SLA_*` | the next pass or request — the SLA table is re-read per call |
| `TASKD_TOKEN`, `TASKD_TOKEN_FILE`, `TASKD_NO_AUTOSTART`, `TASKD_RUNTIME_POINTER`, `TASKCTL_AGENT` | the next `taskctl` call — these are client keys; the running board reads none of them |
| `.env.<actor-kind>` runtime policy (`MAX_CONCURRENCY`, `PROJECT_CONCURRENCY`, `CPU_PAUSE_PCT`, `SESSION_POLL_MS`, `SESSION_POOL_MAX`, `SESSION_MAX_AGE`, `PROJECT_IDLE_MS`, `TURN_IDLE_MS`, `TURN_TOOL_MS`, `SUPPLEMENT_MAX_ATTEMPTS`, `PING_INTERVAL`, `CONTINUE_INTERVAL`, `CONTINUE`, `EVENT_CONTINUE`, `AGENT_KIND_ORDER`, `ROLES_DIR`, `SLA_LEADER`, `SLA_PEER`, workflow/workspace/landing/GC keys) | within one second on running `pool`, `subscribe`, and `run` daemons (and on each deterministic pass). Lowering concurrency never interrupts in-flight turns (only caps new dispatches); `TURN_IDLE_MS`/`TURN_TOOL_MS` apply to newly started turns; `PROJECT_IDLE_MS`/`SESSION_MAX_AGE` apply on the next eviction check |
| `TASKD_HOST`, `TASKD_PORT`, `TASKD_DATA_DIR`, `TASKD_DB` | **restart required** (`taskd`) — a running process cannot re-point itself |
| `MEERKAT_TASKPANEL_STATE_DIR`, `MEERKAT_TASKPANEL_REPO` | **restart required** (supervisor) — logs a `config_restart_required` warning without blocking other reloadable keys in the same save |

The watcher's schedule is the `config_watch_scheduled` log line; every applied change is a
`config_reloaded` line naming the keys that moved.

When the server is installed alongside agent-kind skills (the default, and every npm/npx
install), the agent shim and per-kind config (`MEERKAT_TASKPANEL_REPO`,
`MEERKAT_TASKPANEL_ENV_FILE`) point at this tree, never at the npx cache or the checkout,
and the `taskd` guard's unit runs the tree's `src/server/main.mjs` with
`TASKD_DATA_DIR=<tree>/.data`. An agent-only install (`--no-server`) is unchanged: it keeps
pointing at the checkout.

The installer is **idempotent**: a re-run exits 0 and leaves `.env` and `.data` byte-for-byte
alone; `src/` and the launchers are refreshed. `--force` additionally prunes stale files
under `src/` (it still never touches `.env` or `.data`); `--dry-run` writes nothing.

### Upgrading and removing

Upgrade by running the installer again (`--force` to refresh managed files). To remove,
delete the agent-kind skill directories listed below and the tree itself; **keep `.data/` if you
want the board**: `rm -rf ~/.meerkat-taskpanel` deletes the database with it.

**The runtime commands are top-level now.** The `loop <verb>` spellings are
retired: `taskctl loop run` is `taskctl run`, `taskctl loop session` is
`taskctl pool`, and the loop's own read is bare `taskctl loop` (see
[ADR 0021](../adr/0021-the-loop-cli-is-flat.md)). Installed systemd/launchd/cron
units still carry the old argv, so an upgraded machine must re-run `install.sh`
(re-rendering the units) before its next reboot; until then a scheduled job exits
2 with a migration error that names the replacement. `taskctl status` is
`taskctl board` for the same reason.

**One loop log, at the config root.** The supervisor log used to sit under the agent
directory (`<agent-dir>/meerkat-taskpanel/supervisor.log`) and now lands at
`<program root>/logs/supervisor.log`, one file for every actor kind. The installer does not
move the old file: a re-run repoints the units, and the old
`<agent-dir>/meerkat-taskpanel/supervisor.log*` is dead weight you may delete by hand.

**One loop state, at the config root.** The loop's queue, session records, locks and worker
transcripts used to live at `<agent-dir>/meerkat-taskpanel/`; they now live at
`<config root>/loop/`. `install.sh --supervisor=enable` performs the one-time move: it stops
every loaded loop kind, waits for the pool, subscriber, tick and queue locks to quiesce, copies
the durable files, writes a stable `loop.id`, and keeps the old directory as
`meerkat-taskpanel.migrated-<timestamp>`. A relocation that cannot finish (a live holder, an
ambiguous source, a failed copy) fails the install rather than reporting a loop that never moved.
A plain install with legacy state prints the enable command instead of moving it under a
possibly-live pool. `MEERKAT_TASKPANEL_STATE_DIR` names a non-default location (the installer
writes it into the per-kind config when it was explicit).

**Where the per-kind config lives.** `<program root>/.env.<actor-kind>` (for example
`.env.claude`), beside the board `.env`, not under the agent directory. A combined install
(`--target all`, or npm/npx) keeps it in the tree — `~/.meerkat-taskpanel/.env.claude` — and
removing the tree removes it. An agent-only install keeps it at the checkout/package root —
`<checkout>/.env.claude` — so remove that file by hand when uninstalling; a map you created
there (`<checkout>/projects.json`) goes with it. The same rule
applies to the installer's config: `MEERKAT_TASKPANEL_CONFIG_DIR` relocates the directory
(tests, containers, a read-only package root) **and the project map beside it**
(`<config root>/projects.json`). An **agent-only npm/npx install** keeps both inside the
package tree, which an upgrade replaces; prefer a combined install when the per-kind policy
or the map must survive upgrades.

**Migrating from `<agent-dir>/meerkat-taskpanel.env`.** The next `install.sh` copies the
legacy file once to the new location, appends any installer-owned keys it lacks, and leaves
the legacy file untouched — it is no longer read. An existing new file always wins (no merge);
`--force` resets the new file to the template instead of migrating. Switching install shape
(for example agent-only, then `--target all`) does not migrate the old program root's file;
copy `<old root>/.env.<kind>` to the new tree by hand.

**Migrating from `<agent-dir>/skills/meerkat/` or `<agent-dir>/skills/meerkat-taskpanel/`.**
The board skill was named `meerkat-taskpanel` before its first rename and `meerkat` before
the second; it installs as `meerkat-cli` now. The next `install.sh` writes the new
directory, gives every retired directory the same treatment — moves the operator's `roles/`
into it where the new directory does not already
hold it (the newer copy wins), and removes the old directory. A `projects.json` there is
machine-local and moves to the config root instead — merged into an existing map (the
config-root entry wins, source-only entries are added) and then removed; a file that is not
the documented shape is left in place with a warning. A `--link` install is left alone with a
line naming the manual move: writing through the symlink would land in the checkout it points
at. `--dry-run` only reports the migration.

## Quick start (agent-kind skills)

```bash
bash install.sh --target all --agent-name Worker    # everything; full bundle for claude+codex
bash install.sh --target claude --link --agent-name alice  # or one agent, symlinked, named alice
```

Then register the plugin/bundle for the agents you use (one command each — see
[Per-agent-kind steps](#per-agent-kind-steps)). `--agent-name` names the agent on the board and must
match the assignee the board uses for it; it defaults to `Worker`.

## Where things land

| Agent | `--target` | Board + interactive team skills | Director | Role skills + native agent defs |
|---|---|---|---|---|
| Claude Code | `claude` | `~/.claude/skills/{meerkat-cli,meerkat-chat,meerkat-setup,coding-init}` | `~/.claude/skills/director` **when primary** | `~/.claude/skills/{developer,tester,reviewer,worker}` + `~/.claude/agents/<role>.md` |
| Codex | `codex` | `~/.codex/skills/{meerkat-cli,meerkat-chat,meerkat-setup,coding-init}` | `~/.codex/skills/director` **when primary** | `~/.codex/skills/{developer,tester,reviewer,worker}` + `~/.codex/agents/<role>.toml` |
| Pi / Agent Skills | `pi` | `~/.agents/skills/{meerkat-cli,meerkat-chat,meerkat-setup,coding-init}` | `~/.agents/skills/director` **when primary** | `~/.agents/skills/{developer,tester,reviewer,worker}` + `~/.pi/agent/agents/<role>.md` |
| Antigravity | `antigravity` | `~/.gemini/config/skills/{meerkat-cli,meerkat-chat,meerkat-setup,coding-init}` | `~/.gemini/config/skills/director` **when primary** | `~/.gemini/config/skills/{developer,tester,reviewer,worker}` (no native agent format) |

Personal-assistant skill hosts (`openclaw`, `workbuddy`, `doubao-gui`) are a separate class:
they get only `meerkat-cli` and `meerkat-chat`, with no team layer, shim or unit — see
[Personal-assistant skill hosts](#personal-assistant-skill-hosts).

**The primary kind** is the explicit `--supervisor=enable` actor kind when one is named,
else the sole already-loaded loop supervisor on default `--target all` upgrades, else the first
`claude|codex|pi|antigravity` in normalized `--target` order — `--target all` → `claude`;
`--target codex,pi` → `codex`. It is the same primary `--supervisor=enable` acts on, and the
only kind that receives `director`. Interactive team skills (`meerkat-chat`, `meerkat-setup`,
`coding-init`) and all four role skills (`developer`, `tester`, `reviewer`, `worker`) install on
**every loop kind in `--target`** so any platform window can work interactively and any role can
be dispatched or fail over across platforms. `--supervisor=disable`/`status` name no primary, so
the first loop kind leads.

**Installation location no longer decides routing.** Installing every role skill on every loop
platform equips all platforms with full role capability (`loadRoles()` reports `installedOn`
covering every installed loop platform). Actual platform and model routing is decided by **LLM
routing rules** (configured in the board UI under `Agents → Routing rules`, B28, with one-click
initialization) and per-card `assignee_kind` (ADR 0052). When no LLM routing rule matches and
`assignee_kind` is generic (`agent`), the supervisor falls back to `primaryKind` followed by
`MEERKAT_TASKPANEL_AGENT_KIND_ORDER`.

**Upgrading from a legacy cross-platform role split.** Before multi-platform installation, operators
pinned a role to a platform by installing its skill on only one kind (for example `developer` on
`claude` and `worker`/`reviewer` on `antigravity`). On an upgrade, the installer checks the
pre-install disk layout before writing: if it detects a prior cross-platform role split **and**
the board database has no LLM routing rules configured yet, it prints an explicit notice guiding
you to open `Agents → Routing rules` (B28) and run one-click routing initialization so your
preferred platform/model per role is preserved explicitly. Existing role copies on kinds outside
`--target` are reported and left untouched — the write scope is always bounded by `--target`.

**The install record.** `<config root>/roles.json` remains read-only for the installer (a
malformed file is reported and ignored); `taskctl role sync` updates the discovered catalog on
every supervisor tick.

`install.sh` ships no roles root and never creates, writes or deletes one; a forced reinstall
carries an existing `roles/` across untouched. A copy of `director` left on a non-primary kind
by an older install is kept and reported, not refreshed or deleted.

The repository-root Claude marketplace `.claude-plugin/marketplace.json` lists a single
plugin, `./` (the board); Codex reads the same marketplace manifest, which is why it has no
bundle of its own.

Every agent above has both routes: a `--target` that lands the skill on disk, and a
plugin/bundle that agent's own plugin system reads in place.

`--link` applies to the **board** skill only. The director, chat console and role skills are
always copied: they are small and standalone (docs plus decisions), and a symlink would put a
checkout into the load path of a skill meant to read the same in every install. The
supervisor's execution body is not in the skill at all — it is `taskctl run`, shipped
with the runtime tree.

**Every agent kind gets a `taskctl` shim**, at `<agent-dir>/bin/taskctl`
(`~/.claude/bin/taskctl`, `~/.codex/bin/taskctl`, `~/.agents/bin/taskctl`, …), and it injects
**both halves of the identity** on every call — `--agent <name>` and `--actor-kind <kind>` —
with `TASKCTL_AGENT` / `TASKCTL_ACTOR_KIND` as the fallbacks. It is not the supervisor and
not a scheduling unit: it is one wrapper around a command the agent already runs itself,
which is why every selected agent kind gets it.
Without it a write from that agent kind carries a name and no kind, and the board reads a write
with no kind as a **person's** — which is what would put it on the record as a decision.

**A `taskctl` already on `PATH` is adopted, with a backup.** The shell's `PATH` is not the
units' `PATH`: a `taskctl` left there by an earlier tool answers every bare call first and
writes that tool's identity. So an install resolves `command -v taskctl` and, when it names
a foreign shell script **inside the target home**, copies it to `<path>.bak-<timestamp>` and
writes this install's shim in its place. It leaves alone a symlink, a non-script, a file
outside the target home (a `--prefix` install must not touch the operator's real home), and
a shim already written by a meerkat install — the first agent kind in a run wins, so
`--target all` does not end with whichever kind installed last. `--dry-run` reports the
adoption and writes nothing.

The two bundle agent kinds write more than the skill. **Claude** additionally writes
`~/.claude/settings.json` (merged `env.TASKCTL_AGENT`, `env.TASKCTL_ACTOR_KIND`,
`env.TASKCTL_HUMAN` + a `SessionStart` hook),
`~/.claude/hooks/meerkat-taskpanel-session-start.mjs`, `~/.claude/commands/{board,claim,deliver}.md`
and `~/.claude/bin/taskctl` (`taskctl.cmd` on Windows). **Codex** writes `~/.codex/AGENTS.md` (a claim-first snippet),
the scheduling units under `~/.codex/scheduling/`, and `~/.codex/bin/taskctl` (`taskctl.cmd` on Windows).
(Their shims are the same file described above — every agent kind gets one.) The bundle writes
only Claude's `SessionStart` hook; coding-init's branch & worktree step may merge
`PreToolUse` guard entries (and a Codex `hooks.json` entry) afterward.

The kind is not decoration. It is what the board reads to tell a person from an agent:
a human's comment resumes an `awaiting` card (any kind), and a `decision` / `confirm` /
`change` is what goes on the record (I5) and what the patrol counts as the leader acting.
A shim that set only the name recorded every agent write as a human's.

`--as-human` is the other direction — the one write an agent makes in the user's voice,
signing with `TASKCTL_HUMAN` instead of itself. `--actor-kind human` is refused: it is the
value every one of those decisions turns on, so a caller may not declare it.

### The local `projects.json` (one per install, at the config root)

The board holds no project directories, so the map from a **board project** to the
directory its **workers** run in is `<config root>/projects.json` — the program root
(the checkout, `/app`, or `~/.meerkat-taskpanel`), or `MEERKAT_TASKPANEL_CONFIG_DIR`
when set. It sits beside the per-kind configs (`.env.<kind>`) and is **one file for every
agent kind**: two agents on one installation share it.

It is maintained **only through `taskctl project map`** — `list`, `show <id>`,
`set <id> --local-path <dir>` / `--run-dir <dir>` / `--no-dir`, and `remove <id>` — and
read through `taskctl project dir <id>`. The reference,
[`projects-json.md`](../../skills/meerkat-cli/references/projects-json.md), documents the schema
and the validation codes: an entry names the board `project`, may name a directory
(`local_path`, or the `run_dir` launch directory for a project that has none of its own),
and may carry other keys the CLI copies through unchanged. Those commands are
local: they send nothing to the board.

`install.sh` ships **no** `projects.json` and only ever writes one by migrating an older
copy (see below). It is never overwritten by a re-install — the same "merge, never
clobber" rule as the rest of the install — and it is git- and docker-ignored at the root
because it holds host paths.

**Upgrading from the skill-beside copy.** An older install kept the map inside each
installed board skill (`<agent-dir>/skills/meerkat-cli/projects.json`) and could point at
another file with `MEERKAT_TASKPANEL_PROJECTS_JSON` / `--projects-json`. Both are retired.
The next `install.sh` merges every such file into the config root (the config-root entry
wins on the same project, source-only entries are added), removes the old file, and strips
a leftover `MEERKAT_TASKPANEL_PROJECTS_JSON` line from `.env` / `.env.<kind>` — the loader
would otherwise refuse the unknown key. A file that is not the documented shape is left in
place with a warning; repair it with `taskctl project map set`.

### The local `roles.json` (one per install, at the config root)

The role **catalog** is the host-local projection of the roles the supervisor discovered:
`<config root>/roles.json`, beside `projects.json` and the per-kind configs. `taskctl role sync
--file <path|->` publishes the discovered set on every poll (a full replacement of the discovered
roles that preserves the install record); `taskctl role record --file -` patches the record and
`taskctl role migrate` moves a role and updates it. `taskctl role list` reads it (the valid
`assignee` range). Every role command is local: no board request, no token. Identical content is
a no-op; a malformed file is reported and treated as absent, and the next sync repairs it.

`install.sh` reads the record but never writes it: a recorded carrier missing from disk is
restored only when the role has zero carriers and the kind is in `--target`; drift is reported
and disk wins.

It is **not board state**: there is no table, route or event, and no cross-machine sync. It is
git- and docker-ignored at the root. `install.sh` ships none and never writes it; the first
supervisor tick or `role record` creates it. The loop's own writer identity is separate — `--agent` in the
scheduling units / `TASKCTL_AGENT` in the shim — and a name with no role skill is not
claimable.

### Scheduling units (claude, codex, pi)

| Artefact | Where | What |
|---|---|---|
| director skill | `<primary-agent-dir>/skills/director/` | the decision hub as a skill: its `SKILL.md` plus the decision policy and operator view. The execution body is `taskctl run` in the runtime tree, not a copy. Always **copied**, never symlinked; primary kind only |
| chat skill | `<agent-dir>/skills/meerkat-chat/` | the human's console as a skill: its `SKILL.md` router plus the status, answer, accept, health and edit pages and the console and watch deep references. Installed on every loop kind in `--target` and on skill hosts. Always **copied**, never symlinked |
| setup skill | `<agent-dir>/skills/meerkat-setup/` | `/meerkat-setup`: detect, repair, and configure the install. Installed on every loop kind in `--target`. Always **copied**, never symlinked |
| init skill | `<agent-dir>/skills/coding-init/` | `/coding-init`: scaffold, project documents and `docs/agents/` rules, agent instructions, branch & worktree workflow and guard, security toolchain and CI gates. Installed on every loop kind in `--target`. Always **copied**, never symlinked |
| role skills | `<agent-dir>/skills/<role>/` for every discovered role (`developer`, `tester`, `reviewer`, `worker`) | each role's workflow, `role.json` and references. The list is data (`scripts/install/lib/role-skills.mjs`), not a hard-coded set. Installed on **every loop kind in `--target`**, with native agent definitions generated on `claude`, `codex`, `pi`. Always **copied**; installation location no longer decides routing (LLM routing rules + `assignee_kind` do) |
| loop state | `<config root>/loop/` | the loop's runtime state — queue, ledger, locks, `sessions.state.json`, worker transcripts, `continue.state.json` (see [`scheduling.md §The loop's state directory`](../scheduling.md#the-loops-state-directory)) |
| launchd | `<agent-dir>/scheduling/launchd/com.meerkat-taskpanel.{session,ping,continue,subscribe}.plist` | `KeepAlive` for the resident pool and the event subscriber; `StartInterval` 60 / 600 for the two clocks |
| launchd login copy | `~/Library/LaunchAgents/<Label>.plist` (e.g. `com.meerkat-taskpanel.Worker.claude.session.plist`) | the same four units, named by Label, so launchd loads them at the next login. `launchctl bootstrap` is session-scoped; `--supervisor=disable` removes these copies |
| systemd | `<agent-dir>/scheduling/systemd/meerkat-taskpanel-{session,ping,continue,subscribe}.{service,timer}` | `Type=simple` + `Restart=always` for the pool and subscriber; 60s / 600s timers for the clocks |
| cron | `<agent-dir>/scheduling/cron/meerkat-taskpanel.cron` | `* * * * *` ping, `*/10 * * * *` continue — **no pool**: no worker dispatch |

Each unit names the **absolute `node`** that rendered it and carries a **`PATH`** holding
the agent **shim's** directory, the agent CLI's, and node's ahead of the scheduler's own
default. Neither is optional: a scheduler starts a unit with a minimal `PATH` that holds no
nvm and no Homebrew directory, so `/usr/bin/env node` is exit 127 — and the resident
session's `exec claude`, and the worker's own tool tree (including `taskctl`), resolve on
that same set. The shim heads the list so a globally installed `taskctl` cannot shadow it
and write the wrong actor identity. If the agent CLI is not on `PATH` at install time, the
installer says so and renders the shim directory and node's alone rather than guessing.
See [`scheduling.md` §What the loop's units run with](../scheduling.md#what-the-loops-units-run-with).
| per-kind config | `<program root>/.env.<actor-kind>` | the loop's policy: claiming, stale recovery, where `taskctl` lives (`MEERKAT_TASKPANEL_REPO`), the workflow channel, the clocks, the concurrency cap, the session pool and the role kind preference (`MEERKAT_TASKPANEL_AGENT_KIND_ORDER`). **Every key, its default and its allowed values are inventoried once in [`.env.example`](../../.env.example)** (`docs/tech-spec.md` TS-26). Every session runs with the full tool set; the reviewer's write tools are denied |
| log (runtime) | `<program root>/logs/supervisor.log` | the supervisor's tick log — **one file for every actor kind**, each line carrying `actor_kind=<kind>`; `~/.meerkat-taskpanel/logs/supervisor.log` for a combined install |
| state (runtime) | `<config root>/loop/supervisor.state.json` | the running registry (legacy one-shot path) |
| state (runtime) | `<config root>/loop/{sessions,subagents}.state.json` | the resident pool's session ids + heartbeat, and the subagent ledger |
| state (runtime) | `<config root>/loop/subscribe.state.json` | the event daemon's pid, last connection/event and pending reconnect — what `--supervisor=status` reports |
| state (runtime) | `<config root>/loop/supervisor.health.json` | the long-lived entries' boot ledger (`startedAt`, `pid`, `version`, `lastCrash`, `starts`, `bootFailures`) — the input to the 5/15/60/300 s restart ladder |

`<agent-dir>` is `~/.claude`, `~/.codex` or `~/.agents`.

**Load one of them to start the supervisor** — the installer does this by default; the
commands below are the manual path, which `--supervisor=none` restores:

```bash
# macOS — register for the next login, then load into this session
mkdir -p ~/Library/LaunchAgents
for u in session ping continue subscribe; do
  cp ~/.claude/scheduling/launchd/com.meerkat-taskpanel.$u.plist \
     ~/Library/LaunchAgents/com.meerkat-taskpanel.<agent>.claude.$u.plist
  launchctl bootstrap gui/$(id -u) ~/.claude/scheduling/launchd/com.meerkat-taskpanel.$u.plist
done
# Linux (user units)
mkdir -p ~/.config/systemd/user && cp ~/.claude/scheduling/systemd/* ~/.config/systemd/user/
systemctl --user enable --now meerkat-taskpanel-session.service meerkat-taskpanel-ping.timer meerkat-taskpanel-continue.timer meerkat-taskpanel-subscribe.service
# Anywhere — no long-lived process, so patrol + workflow only (no worker dispatch)
crontab ~/.claude/scheduling/cron/meerkat-taskpanel.cron
```

The installer runs the right one of these for you by default — see
[The supervisor: enabled by default](#the-supervisor-enabled-by-default) below.

### The supervisor: enabled by default

A plain install **writes** the units above and **loads them**. Enabling is one flag, and it
is the default; the other actions are `disable` (unload), `status` (report only) and `none`
(write the units, load nothing — the old plain install; a runtime-tree change still
restarts an already-loaded unit, as it always did):

```bash
bash install.sh --target all                            # default: enable the FIRST loop kind (claude)
bash install.sh --target all --supervisor=enable        # the FIRST loop kind in --target (claude)
bash install.sh --target pi,claude --supervisor=enable  # first in target order: pi
bash install.sh --target all --supervisor=enable --supervisor-actor-kinds claude,codex  # refused: one supervisor
bash install.sh --target all --supervisor=none          # write the units, load nothing
bash install.sh --target all --supervisor=status        # every loop kind in --target
bash install.sh --target all --supervisor=disable       # stop every loop kind in --target
```

**One supervisor per machine is the rule** (see
[`scheduling.md §One supervisor per machine`](../scheduling.md#one-supervisor-per-machine)).
`--supervisor=enable` acts on the **first loop kind in normalized `--target` order** (or the sole
already-loaded supervisor on default `--target all` upgrades) — the **primary kind**; `--target
all` therefore enables `claude` only on a fresh machine. The primary kind is also where `director`
lands; interactive skills (`meerkat-chat`, `meerkat-setup`, `coding-init`) and all four role skills
land on **every loop kind in `--target`** (see [Where things land](#where-things-land)). Other
platforms participate via LLM routing rules (B28) and `assignee_kind` — never by starting a second
supervisor — and `--supervisor-actor-kinds` naming several kinds is refused with that hint. `--supervisor-actor-kinds` selects the **action's** kind; it
does not move the team skills.
`--supervisor=disable` and `--supervisor=status` cover **every** loop kind in `--target`, so
a pre-rule multi-supervisor machine is visible in one status and stopped by one disable.

**The director is found, not configured.** At session open the supervisor scans
`<home>/{.claude,.codex,.agents}/skills/meerkat-director/` (primary kind first, then
`MEERKAT_TASKPANEL_AGENT_KIND_ORDER`) and opens the director lane on the kind that carries
the skill. No `.env` key, `projects.json` field or constants entry records its location.

**`--supervisor-actor-kinds` names one primary kind for `enable`.** Listing several kinds
for `enable` is refused (one supervisor process already holds every kind's sessions; a
second would double the cadences, pools, logs and SLA ledgers). For `disable` and `status`
an explicit list still narrows the action, and both default to every loop kind in
`--target`. A kind outside `--target` is named and dropped (its installer never runs). The
flag selects *which* kinds an action applies to, rather than naming the kind the installer
itself runs as, which is why it is not called `--actor-kind` here: that name is the
per-command identity flag (`taskctl run --actor-kind claude|codex|pi`). A kind outside
`{claude,codex,pi,antigravity}` is rejected (reason on stderr, exit 2).

**One entry point, four actions.** `--supervisor=enable|disable|status|none` (aliases
`--enable-supervisor`, `--disable-supervisor`, `--supervisor-status`), with
`--scheduler auto|launchd|systemd|cron|schtasks` choosing the mechanism — there is no second script
to remember. Non-interactive callers use
`MEERKAT_TASKPANEL_SUPERVISOR=enable|disable|status|none` instead of the flag (an explicit
flag wins), the same precedence style as `MEERKAT_TASKPANEL_CLAIM_UNASSIGNED`.

**The TTY question.** When stdin is a TTY and neither a flag nor the env var was given, the
installer asks once:

```text
Enable the supervisor now? It runs headless in the background (ping 60s / continue 600s). [Y/n]
```

The default is **Y**: a ready card with no live supervisor is never claimed, and that is
the failure the daemon exists to prevent. Answer `n` to leave whatever is loaded alone, or
pass `--supervisor=none` to say the same thing non-interactively. The
[interactive wizard](#interactive-wizard) asks the same question (default `enable`) as part
of its one flow; when it has run, this standalone prompt is skipped.

**Idempotence and safety.** A repeat enable never double-loads — an already-loaded unit with
an **unchanged** definition is reported as `already enabled` and exits 0 — and enabling a
second mechanism for the same agent kind requires disabling the first, so the installer
never leaves two loaded. An already-loaded unit whose definition **changed** is a different
thing: a service manager reads a unit only when it loads it, so the running job would keep
the old flags (a stale `--agent` outranks the per-kind config forever). `enable` compares
the loaded definition with the file just written, takes the changed unit down and loads it
again, and reports `reloaded`; a definition it cannot compare (older `launchctl print`
formats) is left alone and reported, never guessed at. `--dry-run` always wins: with it,
`--supervisor=enable` prints the exact commands it would run and changes nothing. On
success the installer reports what it enabled **and how to stop it**:

```text
supervisor: enabled (kind=claude, scheduler=launchd, units=com.meerkat-taskpanel.<agent>.claude.session,.ping,.continue,.subscribe)
to disable:  install.sh --supervisor=disable --supervisor-actor-kinds claude
```

A reload says so, and names what it cycled:

```text
supervisor: reloaded (kind=claude, scheduler=launchd, units=…)
supervisor:   reloaded com.meerkat-taskpanel.<agent>.claude.session — the definition on disk had changed and a loaded unit is only read at bootstrap
```

**A temporary or alternate install root never touches the machine's service domain.** The
supervisor acts on the **login user's** service domain, not on the prefix the install was
pointed at: a launchd label is global inside `gui/<uid>`, and the `systemd --user` units and
the user's crontab are the login session's. So `enable`, `disable` and the post-install
restart are refused unless the install root (`--prefix` / `MEERKAT_TASKPANEL_TARGET_HOME`)
**is** the login user's home as the operating system's account database records it for the
uid (`getent passwd <uid>` on Linux, `dscl … NFSHomeDirectory` on macOS) — never as `$HOME`
reports it, because that variable can be overridden. The units are still written and the
rest of the install completes; only the service-manager action is skipped:

```text
supervisor: not enabled (kind=claude) — the install root /tmp/tmp.abc is not the login user's home /Users/alice
supervisor:   the service domain is the login user's and machine-wide (a launchd label is global inside gui/<uid>,
supervisor:   systemd --user and the user's crontab are the login session's), so an install from a temporary,
supervisor:   alternate or overridden home would stop, replace or reload the real supervisor carrying the same label
supervisor:   nothing was started or stopped — install under the login home, or pass
supervisor:   --supervisor-allow-non-login-home only when this root really is that home
```

`--supervisor-allow-non-login-home` (env
`MEERKAT_TASKPANEL_SUPERVISOR_ALLOW_NON_LOGIN_HOME=1`) is the one explicit override — for a
machine whose login home deliberately lives elsewhere. The default is refusal, and an
unanswerable account lookup refuses too. `--supervisor=status` stays available because it
only reads, but the machine-wide view reports "not inspected" from such a root. This gate
exists because of a real outage (2026-12-01): a verification install run with `HOME` and
`--prefix` both a temporary directory booted out the real supervisor job holding the same
label, and every lane stopped until it was restored by hand.

**A plain install restarts what it would otherwise leave stale.** The installer still never
*loads*, *enables* or *disables* a unit on its own — starting a daemon stays the operator's
call. It does **restart** a unit that is already running when the runtime tree under it
changed: the server target copies `src/**` unconditionally, a running process keeps the code
it started with, and an install that refreshed the code and said nothing would leave a fix
silently inert. The decision is a content digest of `src/**` (`<tree>/.install-state.json`),
so an install that changed nothing bounces nothing:

- `taskd` — with the guard loaded, `launchctl kickstart -k` / `systemctl --user restart`
  re-runs it and the report carries the replacement's pid.
- the loop supervisor — `session` and `subscribe` are restarted when loaded; the two timers
  are left alone (one-shot, they read the new code on their next fire), and a stopped unit
  stays stopped.
- the local event hub — it has **no unit** and is started lazily, so it is stopped rather than
  restarted: the installed CLI runs `events hub --stop` (with board autostart disabled), and the
  next `events follow` / `export watch` starts one from the new tree. It runs **before** the
  taskd restart, because the stop resolves the board first and a board mid-restart would fail
  it. Detached registrations are persisted and rehydrated. The step is non-fatal, skipped by
  `--no-automation` and `--dry-run`, and by `MEERKAT_TASKPANEL_SKIP_HUB_STOP=1` (**for tests
  only**). A same-generation hub that is wedged is not replaced by an install;
  `taskctl events hub --stop` retires it.
- `cron` has no long-lived process, so there is nothing to restart.
- A restart can be requested explicitly with `MEERKAT_TASKPANEL_RUNTIME_CHANGED=1`, which an
  agent-only install cannot otherwise know.

Separately, a reinstall that *rewrote unit definitions* a manager already has loaded still
prints the stale report rather than "nothing is loaded for you" — that would be false. It
probes (read-only) and reports:

```text
supervisor: warning (kind=claude) — the scheduling units were just rewritten, but launchd still has the old definition loaded
supervisor:   the running supervisor keeps its old flags until it is reloaded (an old --agent outranks the per-kind config)
supervisor:   reload it with: install.sh --supervisor=enable --supervisor-actor-kinds claude
```

Enabling installs the resident pool, the two clocks **and the event daemon**: a long-lived
`taskctl pool` manager, a $0 ping, one bounded tick per continue cadence that runs
patrol → workflow → poll in-process, and the `taskctl subscribe` daemon on launchd/systemd.
The daemon is part of that set, not a separate flag: it is the low-latency path, the
continue cadence remains the fallback, and an event wakes a turn only while the pool is
live. It is not a closure component — with no pool it skips the turn and the timer still
runs patrol + workflow — and `--supervisor=status` reports whether it is `streaming`,
`reconnecting` or `not running` from `subscribe.state.json`. To run without it, disable that
one unit in the service manager; `--event-continue=no` is the runtime soft-off. Inside that turn the poll is still the
$0 local scan; it claims and enqueues, and the pool opens or resumes the card's worker
session — so a worker turn still starts only when a claim succeeded (see
[`scheduling.md §The cost gate`](../scheduling.md#the-cost-gate-a-worker-turn-starts-only-on-fire)).
A cron install has no pool; it runs the clocks only, and dispatch stays paused.

The exact per-OS commands, their failure modes, and the `loginctl enable-linger` caveat are
in [`scheduling.md §The supervisor: enabled by default`](../scheduling.md#the-supervisor-enabled-by-default).

An enable that the OS refuses — a `launchctl bootstrap` with no GUI session, a
`systemctl --user` with no D-Bus — is **reported, not disguised**: the install prints
`supervisor: not enabled (…)` with the reason and the exact command to run by hand, and
still exits 0, because the agent's skills are installed either way and an OS-level refusal
is not something `--force` fixes.


### The taskd guard (keepalive, always enabled)

The board server `taskd` (`src/server/main.mjs`) is kept alive by an **OS-level guard**,
and — alone among the units `install.sh` writes — it is **enabled at install time**.
`taskctl` lazy-starts `taskd` only when a CLI call needs it, so an idle board whose
server dies stays down until the next call (see
[`scheduling.md § The taskd guard (keepalive)`](../scheduling.md#the-taskd-guard-keepalive));
the guard closes that gap by restarting the server after any exit.

The `taskd` guard has **no switch and no prompt**: it is loaded on every install. The loop
supervisor is also enabled by default, but unlike the guard it is controllable —
`--supervisor=disable` unloads it and `--supervisor=none` leaves its units unloaded (the
[Scheduling units](#scheduling-units-claude-codex-pi) above).

**Where it lands** — under the install root, deliberately *not* the loop units'
`<agent-dir>/scheduling/`, so re-installing an agent kind's loop units never touches it:

```text
<prefix>/.meerkat-taskpanel/scheduling/launchd/com.meerkat-taskpanel.taskd.plist
<prefix>/.meerkat-taskpanel/scheduling/systemd/meerkat-taskpanel-taskd.service
~/Library/LaunchAgents/com.meerkat-taskpanel.taskd.plist   # macOS: the login registration
```

`<prefix>` is `--prefix` (default `$HOME`). There is **one guard per machine** — and
therefore **one guarded board** — not one per agent kind: the label and unit name carry
no agent or actor-kind segment, and which board it serves is chosen at install time. See
[`scheduling.md § One guard per machine`](../scheduling.md#one-guard-per-machine).

**What install does:** it writes the unit and loads it immediately — no question, no
separate flag:

```bash
# macOS — register for the next login, then load into this session
mkdir -p ~/Library/LaunchAgents
cp <prefix>/.meerkat-taskpanel/scheduling/launchd/com.meerkat-taskpanel.taskd.plist \
   ~/Library/LaunchAgents/com.meerkat-taskpanel.taskd.plist
launchctl bootstrap gui/$UID <prefix>/.meerkat-taskpanel/scheduling/launchd/com.meerkat-taskpanel.taskd.plist
# Linux (user unit)
mkdir -p ~/.config/systemd/user
cp <prefix>/.meerkat-taskpanel/scheduling/systemd/meerkat-taskpanel-taskd.service ~/.config/systemd/user/
systemctl --user enable --now meerkat-taskpanel-taskd.service
```

The install ends with a report line, followed by the commands that undo it:

```text
taskd guard: enabled (com.meerkat-taskpanel.taskd, pid …)
```

`enabled` is claimed only once the board itself answers `/health` — a loaded unit with a
pid is not a working board. When the unit is loaded but nothing answers, install says so
and names the log to read:

```text
taskd guard: loaded (com.meerkat-taskpanel.taskd, pid …); /health did not answer within 10000ms — read <dataDir>/logs/taskd.log
```

A board that is **already serving** — the runtime pointer's address answers `/health`
before the guard is loaded — is left alone. Loading a second `taskd` on that port is not a
keepalive; it is an `EADDRINUSE` restart loop. The units are still written, nothing is
loaded, and the install says:

```text
taskd guard: not loaded — a board is already serving http://127.0.0.1:9527 (pid …); stop it and re-run to install the guard
```

Neither line fails the install. The unit names the **absolute** node that ran the install,
so a node that lives only under nvm or Homebrew still starts the server — see
[`scheduling.md § The taskd guard (keepalive)`](../scheduling.md#the-taskd-guard-keepalive).

**Which program the unit runs.** With the server target selected (`--target server` /
`all`, which includes it, and always for an npm/npx install unless `--no-server`), the unit
runs the installed tree's
`src/server/main.mjs` with `TASKD_DATA_DIR=<home>/.meerkat-taskpanel/.data` pinned in its
environment — so the guarded board is the installed one, not whatever checkout you happened
to install from, and it keeps working after the checkout moves or the npx cache is pruned.
Without the server target the unit runs the checkout's `src/server/main.mjs` and leaves the
data directory to the normal config chain. A unit written for one layout does not match the
other, so re-pointing an agent-only install at a server install (or back) is a deliberate
`--force`.

**A second board does not inherit the guard.** The guard is one per machine
([`scheduling.md § One guard per machine`](../scheduling.md#one-guard-per-machine)), so a
re-install for a *different* board is refused rather than silently re-pointing the machine's
only guard (on Linux, systemd reads `~/.config/systemd/user/meerkat-taskpanel-taskd.service`
and that file is the guard). The refusal names both boards, leaves the unit alone, and is
the install's one non-zero guard outcome — **exit 3**, which `install.sh` reports and then
carries on from (the agent-kind skills are installed either way, and the install's own exit status
is unchanged). `--force` is how you re-point it deliberately:

```text
taskd guard: refused — com.meerkat-taskpanel.taskd is already loaded and serves another board (<its dataDir>);
  ~/.config/systemd/user/meerkat-taskpanel-taskd.service was left unchanged, and this board (<this dataDir>) is not guarded by it
taskd guard: this machine runs one guarded board — re-run with --force to point it at <this dataDir>
```

A re-install of the **same** board is not a refusal, and says which board the loaded guard
serves — so `already loaded (no change)` can no longer read as "your board is guarded" when
it is not:

```text
taskd guard: already loaded (no change) — the machine's guard serves this board (<dataDir>)
taskd guard: already loaded (no change) — which board it serves could not be read here
```

**Stopping / uninstalling it.** The guard restarts the server after *any* exit, so a
plain `kill` is not enough — use the supervisor's own stop:

```bash
# macOS
launchctl bootout gui/$UID/com.meerkat-taskpanel.taskd
rm <prefix>/.meerkat-taskpanel/scheduling/launchd/com.meerkat-taskpanel.taskd.plist
rm ~/Library/LaunchAgents/com.meerkat-taskpanel.taskd.plist
# Linux
systemctl --user disable --now meerkat-taskpanel-taskd.service
rm ~/.config/systemd/user/meerkat-taskpanel-taskd.service
```

**Internal bypasses** (not user options): `--no-automation` skips the guard along with
its other automation targets (see its row in the flag table below), and its environment
form `MEERKAT_TASKPANEL_NO_AUTOMATION=1` — the variable `install.sh` sets for each agent kind
installer — skips exactly the same things; `--dry-run`
writes and loads nothing and reports `taskd guard: skipped (dry-run)`;
`MEERKAT_TASKPANEL_SKIP_TASKD_SERVICE=1` skips the guard and is **for tests only**.

The unit files in full, the restart and back-off semantics, and how the guard coexists
with `taskctl`'s lazy start are in
[`scheduling.md § The taskd guard (keepalive)`](../scheduling.md#the-taskd-guard-keepalive).


### The claim-unassigned question

When stdin is a TTY and no flag was given, `install.sh` asks once:

```text
Allow claiming unassigned tasks? [Y/n]
```

The answer is persisted to `<program root>/.env.<actor-kind>` as
`MEERKAT_TASKPANEL_CLAIM_UNASSIGNED=yes|no`; the supervisor reads it as its default (an
explicit `--claim-unassigned` flag or `$MEERKAT_TASKPANEL_CLAIM_UNASSIGNED` overrides it).
The [interactive wizard](#interactive-wizard) asks this question inside its one flow;
when it has run, this standalone prompt is skipped.
Non-interactive installs default to **yes**; `--claim-unassigned=no` /
`--assignee-only` persist `no`. **Stale recovery is a separate opt-out**, resolved the same way:
`--recover-stale=no` (or `$MEERKAT_TASKPANEL_RECOVER_STALE=no`) persists
`MEERKAT_TASKPANEL_RECOVER_STALE=no`. The switch only controls whether the poll's
candidate read includes the stale-recovery pool (`issue candidates --stale`); the takeover
decision remains the board's, through `issue claim`:

| Threshold | Meaning | Enforced by |
|---|---|---|
| 10 minutes | The same holder may re-claim (refresh ownership/heartbeat). | `issue claim` |
| 30 minutes | The card enters the `issue candidates --stale` recovery pool. | candidate read |
| 6 hours | The claim has rotted: its **assignee** takes it back, and any other agent needs `--allow-steal --reason`. Every takeover writes a `change` comment. | `issue claim` |

With `--recover-stale=no` the supervisor never adds `--stale`, so it never claims an
`in_progress` card. The SLA patrol and its alerts still run — an alert is the only signal
for a stranded card. This switch does **not** affect the local handoff queue's
dead-process/timeout recovery (`recoverStaleCards` in `src/orchestrator/queue.mjs`), which
runs regardless; nor the resident pool's 1 s dead-row scan (`DEAD_ROW_SCAN_MS`), which
returns a `processing` row whose worker process is gone to `pending` without waiting for the
`2 × turn` fallback (ADR [0030](../adr/0030-dead-rows-recover-immediately.md)). The file is
merge-style: a re-run without
`--force` keeps the existing value, and it also records where the board engine
lives (`MEERKAT_TASKPANEL_REPO=<runtime tree>`) — a key the installer adds when it is
missing, so an install made before that key existed still learns it (see
[`scheduling.md §The loop's state directory`](../scheduling.md#the-loops-state-directory)).

The fleet's card-session cap follows the machine it was installed on:

```ini
MEERKAT_TASKPANEL_MAX_CONCURRENCY=8
```

`install.sh` reads the host's online vCPU count (`nproc`, `sysctl hw.ncpu`, else
`getconf _NPROCESSORS_ONLN`) and records one card session per vCPU, clamped to 2..16 —
two so a worker and a reviewer can coexist on a single-core box, sixteen because memory
and disk bind before CPU past that. The key is added only when missing, so an operator's
explicit value wins; an unreadable count writes nothing and the code default (8) applies.
It belongs in the per-kind config, never the board `.env`, whose loader refuses loop keys.

The same merge rule covers the workflow channel's key, written with its default when
the file is created and added only when missing on an upgrade:

```ini
MEERKAT_TASKPANEL_WORKFLOW=yes
```

The host CPU gate's threshold is written the same way and needs no prompt — it has a safe
default and no flag:

```ini
MEERKAT_TASKPANEL_CPU_PAUSE_PCT=90
```

At or above this whole-host CPU percentage (5 s average, legal 1–100, invalid values fall back
to 90) the pool starts no new card or director turn; the first pass below it resumes. Existing
installs without the key run at 90. See
[`scheduling.md § Host CPU gate`](../scheduling.md#host-cpu-gate).

Reviewer selection is **not** install or config state: the local role catalog's
`default_reviewer` owns it, and `MEERKAT_TASKPANEL_REVIEWER` is deprecated and ignored.

Acceptance is **not** install configuration: each card states its own mode
(`off | auto | human`) with `issue create --acceptance-mode …`. There is no project-level
default; a project may document its creators' guidance in `docs/agents/create-card.md`.
The file is merged, never rewritten.

`MEERKAT_TASKPANEL_ENV_FILE` points the installer and both binaries at a different board
file (a read-only package root, a container, or the test suite).
`MEERKAT_TASKPANEL_CONFIG_DIR` does the same for the machine-local config directory: each
kind is `<dir>/.env.<actor-kind>`, and the project map is `<dir>/projects.json`.

The SLA thresholds are seeded as a **commented** block in the same `.env` (every
`TASKD_SLA_*` key with its default). Uncomment a line to override it: `taskd` validates the
table and publishes it on `GET /api/v1/sla`, and the loop reads it on the next patrol pass —
no restart and no per-agent-kind copy. See [`sla.md §2.1`](../sla.md#21-install-level-overrides).

Review dispatch follows the local role catalog: the review card's assignee is its
`default_reviewer`. With no reviewer-lane role installed the supervisor still reconciles
containers and applies verdicts already in flight — it simply creates no new review cards, and
deliveries wait for a human.
[`scheduling.md §The workflow channel`](../scheduling.md#the-workflow-channel-review-acceptance-and-containers)
is the full contract.

### Interactive wizard

`npx meerkat-taskpanel`, the globally installed `meerkat-taskpanel`, and
`bash install.sh` all run the same installer, so they all offer the same wizard.
With **no options** on a terminal it starts automatically; `-i` / `--interactive`
forces it (including with piped answers), and `--yes` / `--non-interactive` skips
it. Piped input, `--dry-run` and `--yes` never prompt, so CI keeps the defaults.

The wizard asks, in order — every question shows a default and Enter accepts it:

1. install root (the server tree and agent skills live under it)
2. install mode — full (server + agent skills), skills only, or server only
3. agent kinds (only for full / skills only): claude / codex / pi
4. your name on the board (default: the name an earlier install recorded, else the OS user)
5. link or copy the board skill (only when an agent is selected)
6. build `web/dist` if missing (only when the server is selected)
7. claim unassigned / recover stale / workflow / continue switch
8. supervisor action (default `enable`; `none` leaves whatever is loaded alone) and, if the
   action asks the service manager, the scheduler

With `--no-server`, the mode question is skipped: it is skills-only by
definition, and the agent-kind question follows.

The board-name answer is exported as `MEERKAT_TASKPANEL_HUMAN_NAME` — the name
`--as-human` signs with. It is asked on every run: agent installs render it into
the shim/settings, and a server install records it as `TASKCTL_HUMAN` in the
tree's `.env`. `taskctl` reads that key, and `taskd` uses it as the default actor
for a request that carries no `X-Taskctl-Actor` header (the browser UI, `curl`);
with the key unset they stay `human:local`.

An answer is not the only source of the name. When nothing supplies one, an
install **keeps the one already recorded** — `TASKCTL_HUMAN` in the board's
`.env` first, else the shim's baked default — and only a machine with no record
falls back to the OS user. A `--force` reinstall therefore never re-signs the
operator's decisions under a second name; to change it, say so (wizard answer or
`MEERKAT_TASKPANEL_HUMAN_NAME`), which always wins.

**Agent name and the ping/continue intervals are not asked.** Their
defaults are fixed (`Worker` / `60` / `600`); edit
`<program root>/.env.<actor-kind>` (or `TASKCTL_AGENT` in the agent settings) to
change them. The reviewer is not configurable: the installed role catalog's
`default_reviewer` owns it.

Answers feed the same resolution path as the flags, so everything below still
applies. `q`, `quit`, `cancel` or EOF aborts with exit 2 **before** anything is
written; Ctrl-C is the shell's 130. In `--interactive` mode a supplied flag is
shown as the default and typing a different answer overrides it.

The wizard covers the installation shape and loop policy only. SLA/patrol settings
(patrol cadence, `--patrol-llm`, notification commands) are not asked; they remain
managed by the loop's own configuration and CLI.

## install.sh reference

```text
install.sh [--target claude|codex|pi|server|openclaw|workbuddy|doubao-gui|all]
           [--prefix <home>] [--profile <name>]
           [--agent-name <name>] [--no-automation]
           [--claim-unassigned=yes|no] [--assignee-only] [--recover-stale=yes|no]
           [--workflow=yes|no] [--reviewer <agent>]
           [--ping-interval <sec>] [--continue-interval <sec>] [--continue=yes|no]
           [--supervisor=enable|disable|status] [--supervisor-actor-kinds <list>]
           [--scheduler auto|launchd|systemd|cron|schtasks]
           [--link] [--force] [--dry-run] [--skip-node-check] [--skip-web-build]
           [-i|--interactive] [--yes|--non-interactive] [-h|--help]
```

| Flag | Effect |
|---|---|
| `--target <agent-kind>` | Which agent kind(s) to install for, or `server` for the runtime tree. Default `all` — every loop agent (`claude`, `codex`, `pi`, `antigravity`) plus the server. Repeatable, and a comma-separated list (`--target claude,server,pi`) works too. Every selected loop kind receives `meerkat-cli`, interactive team skills (`meerkat-chat`, `meerkat-setup`, `coding-init`), and all four role skills (`developer`, `tester`, `reviewer`, `worker`) plus native agent definitions where supported (`claude`, `codex`, `pi`); the **primary** loop kind also receives `director`. `--no-server` removes the server from whatever the selection resolves to. `openclaw`, `workbuddy` and `doubao-gui` are personal-assistant skill hosts — explicit-only, never part of `all`; see [Personal-assistant skill hosts](#personal-assistant-skill-hosts). |
| `--no-server` | Install the agent-kind skills only, leaving the runtime tree out (`--target all --no-server` is the old `all`). |
| `--prefix <home>` | Install relative to `<home>` instead of `$HOME`; the server tree lands at `<home>/.meerkat-taskpanel`. |
| `--profile <name>` | The Doubao GUI profile `--target doubao-gui` installs into. Default: the profile `Local State` records as last used (`profile.last_used`), else the profile whose `.user_skills/` was modified most recently. A profile that does not exist is refused, never created; using the flag without `doubao-gui` is a usage error. |
| `--skip-web-build` | Never try to build `web/dist`. A server install without a prebuilt `web/dist` is then API-only (with a warning) instead of building it. |
| `--agent-name <name>` | The agent's identity on the board, written into the claude/codex bundle and rendered into every scheduling unit as `--agent <name>` (default `Worker`). It is the loop's **writer** identity, not its claim set: what the loop claims for is every discovered worker-lane role plus every discovered reviewer-lane role. |
| `--supervisor-actor-kinds <kind>` | With `--supervisor=enable`, which loop kind is the **primary** (one per machine). The normalized `--target` order, primary first, becomes `MEERKAT_TASKPANEL_AGENT_KIND_ORDER`; a kind the order omits is appended at discovery time, never excluded. |
| `--supervisor=enable\|disable\|status` | Apply the supervisor action per loop kind. `status` prints the discovered scan set (worker roles + reviewer-lane roles) and the machine view. |
| `--no-automation` | Skip the Codex scheduling units **and** the `taskd` keepalive guard; the Claude/Pi skill bundles are otherwise unaffected. |
| `MEERKAT_TASKPANEL_NO_AUTOMATION=1` | The environment form of the `--no-automation` bypass — `scripts/install/lib/orchestrator.mjs` reads it directly, matching `--no-automation`. Internal bypass, not a user option. |
| `--claim-unassigned=yes\|no` | May the supervisor claim **unassigned** cards (the public pool)? Persisted to `<program root>/.env.<actor-kind>`; overrides the interactive answer. Default `yes`. |
| `--assignee-only` | Alias for `--claim-unassigned=no`. |
| `--recover-stale=yes\|no` | Add stale `in_progress` cards to the poll's candidate read (`issue candidates --stale`). The takeover itself is still `issue claim`, decided by the board: the holder after 10 minutes, the card's **assignee** after 6 hours, and anyone else only with `--allow-steal --reason`. Persisted to the per-kind config; default `yes`. |
| `--workflow=yes\|no` | Run the supervisor's workflow sub-pass — ask the board for the workflow plan (`issue reconcile --workflow`) and apply its review actions. Persisted to the per-kind config; default `yes`. `no` means the loop writes no card at all. |
| `--reviewer <agent>` | Deprecated and ignored; a review card's assignee selects the reviewer role from the installed catalog. Accepted so an older unit or script does not fail. |
| `--ping-interval <sec>` | The liveness clock, rendered into the units; default `60`. It prunes dead worker pids and probes the board's `/health` with a 1 s bound — no board API read, no LLM, and the probe never stops the board. |
| `--continue-interval <sec>` | The judgment clock, rendered into the units; default `600` (10 minutes). It wakes the agent kind with a bounded `Continue` prompt; that turn runs poll, patrol and workflow. |
| `--continue=yes\|no` | Enable the continue turn. Persisted to the per-kind config; default `yes`. `no` keeps the ping clock but discovers no work until a human runs the poll entry. |
| `--supervisor=enable\|disable\|status\|none` | Control of the supervisor **daemon** (the units above): `enable` loads/enables it and is the **default**; `disable` unloads/removes it; `status` prints each agent kind's load state, platform and discovered scan set (worker roles + reviewer-lane roles), plus a machine-level view of every loaded loop kind, and changes nothing; `none` writes the units and prints the load command without loading anything (the old plain install). Aliases: `--enable-supervisor`, `--disable-supervisor`, `--supervisor-status`. See [The supervisor: enabled by default](#the-supervisor-enabled-by-default). |
| `--supervisor-actor-kinds <list>` | Which loop agent kinds the `--supervisor` action applies to — a comma list ⊆ `{claude,codex,pi,antigravity}`. For `enable` it must name exactly one kind (the primary kind); listing several is refused because one supervisor already holds every kind. `disable`/`status` default to every loop kind in `--target` and accept a narrowing list. A kind outside `--target` is named and dropped. Not `--actor-kind`: that is the loop's per-command identity flag. Any other kind is **rejected** (reason on stderr, exit 2). |
| `--scheduler <auto\|launchd\|systemd\|cron\|schtasks>` | Which mechanism the `--supervisor` action acts on (default `auto`: launchd on macOS, systemd on Linux, schtasks on Windows, cron elsewhere). Only one mechanism may be loaded per agent kind — see [`scheduling.md §The supervisor: enabled by default`](../scheduling.md#the-supervisor-enabled-by-default). |
| `MEERKAT_TASKPANEL_SUPERVISOR=enable\|disable\|status\|none` | The non-interactive form of `--supervisor` (an explicit flag wins; default `enable`) — the same precedence style as `MEERKAT_TASKPANEL_CLAIM_UNASSIGNED`. |
| `--link` | Symlink the **board** skill instead of copying it — edits to the repo take effect immediately. Recommended for a checkout. The director, chat console and role skills are always copied (standalone docs + decisions), and a personal-assistant skill host is always copied. For `--target server` it only warns: the runtime tree is always copied, because it must survive the checkout and the npx cache. |
| `--force` | The **only** way to overwrite. Without it, an existing destination is left untouched (merge, never clobber) and the installer prints a `left unchanged — use --force to overwrite` notice, so a re-run is safe, idempotent, and exits 0. With it, managed files and managed config keys are re-rendered from the current flags — but operator data is kept: an installed `roles/` directory, an existing config-root `projects.json`, config keys the template does not carry, and the server `.env` / `.data`. An old skill-beside map is migrated into the config root rather than kept beside the skill. |
| `--dry-run` | Print every path that would be written/changed and change nothing. It never prompts, even with `--interactive`. |
| `--skip-node-check` | Skip the Node version check (see below). |
| `-i, --interactive` | Ask every option in the [wizard](#interactive-wizard). Also works when stdin is a pipe, which is how it is tested; EOF cancels. |
| `--yes, --non-interactive` | Accept every default and never prompt — the CI form. Wins over `--interactive`; the supervisor default therefore applies: it enables the daemon. Pass `--supervisor=none` or `--supervisor=disable` to keep it off in CI. |

**The `taskd` guard is always enabled and has no user flag.** Every install writes
the `taskd` keepalive unit and loads it — there is no switch to turn it on and no prompt
to answer (see [The taskd guard](#the-taskd-guard-keepalive-always-enabled)). The
bypasses are `--no-automation` (or its environment form
`MEERKAT_TASKPANEL_NO_AUTOMATION=1`), `--dry-run`, and — **for tests only** —
`MEERKAT_TASKPANEL_SKIP_TASKD_SERVICE=1`. The loop supervisor is also enabled by default,
but it has a switch (`--supervisor=disable`) and a prompt; the guard has neither.

Before dispatching, the installer requires **Node >= 22** — the engine stores to SQLite
through the built-in `node:sqlite` module, which the 22.x line is the first to ship. A
missing or older `node` is a hard error (`exit 2`), so a machine that cannot run the board
never gets a "successful" install; `--skip-node-check` bypasses the check.

`install.sh` is a backward-compatible thin POSIX wrapper that verifies `node` is on `PATH`
and forwards straight to `scripts/install/cli.mjs`. All flag parsing, interactive wizard
prompts, preflight checks, target installs, and summary reporting live in pure Node.js
(`scripts/install/lib/orchestrator.mjs`). It exits non-zero if any target failed, and each
failure names the destination and the fix.

### Idempotence: re-running and `--force`

Installing is **merge-style and idempotent**, so a re-run is never destructive and
never an error:

- **Re-running exits 0** even when nothing changed — an existing install is the desired
  end state, not a conflict.
- **Managed files and managed config keys keep their existing value by default.** The
  skill directory, the emitted scripts (hook / trigger / shim / slash commands), the
  `AGENTS.md` snippet, `env.TASKCTL_AGENT` / `env.TASKCTL_ACTOR_KIND` / `env.TASKCTL_HUMAN`,
  and the `SessionStart` hook are all left
  exactly as they are, and the installer reports each as unchanged — for an emitted file,
  `left unchanged — use --force to overwrite`. This means changing a flag such as
  `--agent-name` on its own does **not** take effect on an existing install — it still
  exits 0, with only the unchanged notices on stdout. The loop's **writer** identity is the
  `--agent` rendered into each scheduling unit (and `TASKCTL_AGENT` in the shim);
  `--agent-name` is what that value comes from. The claim set is discovered, not configured.
- **`--force` is the only way to overwrite.** With it, the managed files and managed
  config keys are re-rendered from the current flags (unrelated keys and hooks are still
  preserved). Deleting the destination first also gives a clean slate.

> One cosmetic exception: re-rendering the Codex `AGENTS.md` snippet with `--force` adds
> exactly one trailing blank line (the sha256 changes; the rendered block and any
> pre-existing content do not). A plain re-run without `--force` is byte-identical, and a
> second `--force` is stable.

### Examples

```bash
bash install.sh --target all --dry-run                 # preview
bash install.sh --target claude --link --force         # development install
bash install.sh --target all --prefix /tmp/tp-home     # isolated home (testing)
bash install.sh --target all --supervisor=none         # write the units, load nothing
bash install.sh --target all --supervisor=enable       # explicit form of the default: load one loop supervisor (claude)
bash install.sh --target all                           # full install: runtime tree + every agent
bash install.sh --target server --skip-web-build       # API-only server, no frontend build
```

## Per-agent-kind steps

### Claude Code

```bash
# 1. skill + agent bundle (settings.json, slash commands, shim)
bash install.sh --target claude --link --agent-name alice

# 2. plugin (registers the marketplace, then installs the plugin)
claude plugin marketplace add "$PWD"
claude plugin install meerkat-taskpanel@meerkat-taskpanel-marketplace -y

# verify
claude plugin list                  # → meerkat-taskpanel@meerkat-taskpanel-marketplace, enabled
claude plugin validate "$PWD"       # validates the plugin + marketplace manifests
```

Step 1 writes, merge-style and idempotently: the skill, `~/.claude/settings.json`
(`env.TASKCTL_AGENT=alice` + a `SessionStart` hook that starts the board and lists
claimable cards), `~/.claude/commands/{board,claim,deliver}.md`, the `taskctl` shim at
`~/.claude/bin/taskctl`, and the scheduling set (`~/.claude/scheduling/*`). The per-kind
config is separate: `<program root>/.env.claude` (see
[Where the per-kind config lives](#upgrading-and-removing)). Re-running is safe: existing
`settings.json` keys and hooks are preserved, and `--force` is the only way to overwrite.

Uninstall:

```bash
claude plugin uninstall meerkat-taskpanel@meerkat-taskpanel-marketplace   # if you installed it
claude plugin uninstall meerkat-taskpanel@meerkat-taskpanel-marketplace
claude plugin marketplace remove meerkat-taskpanel-marketplace
rm -rf ~/.claude/skills/meerkat-cli ~/.claude/skills/{meerkat-director,meerkat-chat} ~/.claude/skills/{jobs,linus,turing,reviewer,worker} \
       ~/.claude/skills/{meerkat-setup,coding-init} \
       ~/.claude/commands/{board,claim,deliver}.md \
       ~/.claude/hooks/meerkat-taskpanel-session-start.mjs ~/.claude/bin/taskctl \
       ~/.claude/scheduling
# The loop state moved to <config root>/loop (the pre-migration
# ~/.claude/meerkat-taskpanel is a backup after the one-time migration).
```

### Codex

```bash
# 1. skill + agent bundle (AGENTS.md snippet, scheduling units, shim)
bash install.sh --target codex --link --agent-name alice

# 2. plugin
codex plugin marketplace add "$PWD"
codex plugin add meerkat-taskpanel@meerkat-taskpanel-marketplace

# verify
codex plugin list
```

Step 1 writes, merge-style and idempotently: the skill, a claim-first snippet appended to
`~/.codex/AGENTS.md` (existing content is preserved), the `taskctl` shim at
`~/.codex/bin/taskctl`, and the scheduling set (`~/.codex/scheduling/*`). The per-kind
config is separate: `<program root>/.env.codex`. The bundle writes no Codex hooks (Codex 0.161+
supports them; coding-init's branch & worktree step may add a guard adapter), so scheduling
is the auto-claim mechanism — load one of the units (see
[Scheduling units](#scheduling-units-claude-codex-pi)). `--no-automation` (or its environment
form `MEERKAT_TASKPANEL_NO_AUTOMATION=1`) skips the scheduling set.

Uninstall:

```bash
codex plugin remove meerkat-taskpanel
codex plugin marketplace remove meerkat-taskpanel-marketplace
rm -rf ~/.codex/skills/meerkat-cli ~/.codex/skills/{meerkat-director,meerkat-chat,meerkat-setup,coding-init} ~/.codex/skills/{jobs,linus,turing,reviewer,worker} \
       ~/.codex/bin/taskctl \
       ~/.codex/scheduling ~/.codex/meerkat-taskpanel
```

### Pi / Agent Skills

```bash
# 1. skill + scheduling set (units; per-kind config at <program root>/.env.pi)
bash install.sh --target pi --link --force

# 2. package — the repository's own package.json declares the pi manifest
pi install "$PWD"

# verify
pi list
```

The root `package.json` carries Pi's manifest, so no copy of the skill tree is made:

```jsonc
"pi": { "skills": ["./skills"], "extensions": ["./.pi/extensions/meerkat-taskpanel.ts"] }
```

`pi.skills` is the skills directory, and `pi.extensions` is the module that re-registers
the same directory at runtime through Pi's `resources_discover` event. Those are two of the
four resource fields Pi reads from a package's `pi` object (`extensions`, `skills`,
`prompts`, `themes`), which is why the board needs no Pi bundle directory of its own. The
same extension forwards `tool_call` to `taskctl worktree guard --runtime pi`; a project opts
into the guard with `docs/agents/branch-worktree-workflow.md` (coding-init's branch & worktree
step), and the page's former name `docs/agents/worktrees.md` still opts in. A
`docs/agents/worktree-scope.json`, when present, decides instead: `enforce:false` disarms the
project and `free` names the repo-relative subtrees that stay writable (a mixed-process
repository).

Pi has no timer of its own, so step 1 also drops the units under
`~/.agents/scheduling/`; load one of them to run the supervisor (see
[Scheduling units](#scheduling-units-claude-codex-pi)).

The loop runs one card per session, and the director's replan/checkpoint lenses run in-turn on
a kind without subagents, so a Pi host needs no subagent extension: the CLI, a selected
provider and model, and the role skills are enough.

Pi also needs a **provider and model selected**. The loop does not pass `--provider` or
`--model`: Pi uses `defaultProvider` / `defaultModel` from `~/.pi/agent/settings.json` (the
TUI's model picker writes them). A provider that is only registered in
`~/.pi/agent/models.json` — for example by cc-switch — is available but not the default, so a
session started without an explicit selection fails at the provider (a 403 is typical). Set
the default once, then verify with:

```bash
pi --print --no-session "Reply with OK"
```

Uninstall:

```bash
pi remove "$PWD"
rm -rf ~/.agents/skills/meerkat-cli ~/.agents/skills/{meerkat-director,meerkat-chat,meerkat-setup,coding-init} ~/.agents/skills/{jobs,linus,turing,reviewer,worker} \
       ~/.agents/scheduling
```

## Personal-assistant skill hosts

A **skill host** is a personal-assistant agent that loads Agent Skills but is not a loop
agent kind. It gets exactly two skills — the board contract `meerkat-cli` and the human console
`meerkat-chat` — copied into its own native skills directory. Nothing else: no director or
role skills, no `taskctl` shim, no per-kind config, and **no scheduling unit of any kind**
(`launchctl` / `systemctl` / `crontab` are never called on this path). `--target all` never
includes a skill host; name it explicitly.

| Surface | `--target` | Skills directory | How it loads |
|---|---|---|---|
| OpenClaw | `openclaw` | `<home>/.openclaw/skills/{meerkat-cli,meerkat-chat}` | native Agent Skills scan (`openclaw skills install ./dir` would also work) |
| WorkBuddy | `workbuddy` | `<home>/.workbuddy/skills/{meerkat-cli,meerkat-chat}` | native scan; the desktop has a Bash/PowerShell channel |
| Doubao Work GUI | `doubao-gui` | `<home>/Library/Application Support/Doubao/<profile>/.doubao/agent_mode/workspace/.user_skills/{meerkat-cli,meerkat-chat}` | **local computer mode** loads `.user_skills/` when a conversation starts |

```bash
bash install.sh --target openclaw                  # one surface
bash install.sh --target openclaw,workbuddy        # several, comma-separated
bash install.sh --target doubao-gui --dry-run      # preview, write nothing
bash install.sh --target doubao-gui --profile Work # a named Doubao profile
bash install.sh --target openclaw --force          # overwrite the two installed skills
```

Idempotent like every other target: a re-run exits 0 and leaves the installed copies alone;
`--force` is the only way to refresh them (a locally edited file survives a plain re-run);
`--dry-run` prints the copy lines and writes nothing. The skills are always **copied**, never
linked (`--link` names the agent-kind board skill only), and the target directory ends up
holding exactly the two skill directories, byte-identical to `skills/`.

### Doubao Work GUI: profile detection and local mode

The GUI stores local-mode user skills as ordinary folders beside the system skills:

```text
~/Library/Application Support/Doubao/<profile>/.doubao/agent_mode/workspace/
├── .skills/        # system-installed skills — never written by this installer
└── .user_skills/   # user skills — meerkat/ and meerkat-chat/ land here
```

The **active profile** is resolved in this order, and the installer never creates or guesses
one:

1. `--profile <name>` (or `MEERKAT_TASKPANEL_DOUBAO_PROFILE`), which must already exist;
2. the `profile.last_used` value in `~/Library/Application Support/Doubao/Local State`;
3. the profile whose `.user_skills/` was modified most recently.

A missing client or profile is a clear failure that writes nothing and names the import
bundle below; an unknown `--profile` is refused rather than created, so a typo cannot put the
skills into another profile. Only `.user_skills/meerkat-cli` and `.user_skills/meerkat-chat` are
written — existing user skills and everything under `.skills/` are left untouched.

**The client registers the copied directories through its own user-skill sync, and loads the
registered list when a conversation starts.** Copying the directories is therefore not
instant availability: the client uploads and validates each new user skill on its own
schedule (observed to take up to about a minute, and to pick up the two directories one at a
time when they appear in the same run). If the assistant lists only one of the two skills,
run the installer again with `--force` (it rewrites the same bytes, which gives the sync
another pass) or restart the client, then open a **new conversation in local computer
mode**. Cloud-computer mode uses the cloud skill store and cannot see these local skills,
and it cannot reach a board on your machine; the board must be on the same machine or the
same local network. The local agent's sandbox still asks you to approve command execution,
local directories and network access — approve them for the `taskctl` calls the skills make.

### Board connection

The host's own agent runs `taskctl`; the installer does not put it on `PATH` and writes no
shim. Either:

- `taskctl` is on `PATH` — the npm global install, or an installed server tree's `bin/`; or
- point at an installed runtime with `MEERKAT_TASKPANEL_ROOT=/path/to/meerkat-taskpanel` (or
  `MEERKAT_TASKPANEL_REPO`, the key the installer records in a per-kind config).

A remote board is configured through `--env-file <path>` (default `<program root>/.env`),
with `TASKCTL_URL` / `TASKCTL_TOKEN` in that file; explicit `--url` / `--token` also work.
The token is never written into the skill or the import bundle. Without `taskctl`,
`meerkat-cli`'s `scripts/run.mjs` resolves the runtime from `MEERKAT_TASKPANEL_ROOT` /
`MEERKAT_TASKPANEL_REPO` first, so the env form is the fallback that always works. In the
Doubao GUI the agent's sandbox must be allowed to read that path and run `taskctl`.

### The fallback import bundle

When the client cannot be reached from this machine, or you prefer to import by hand, the
same two skills can be packaged from the single source (`skills/`) — generated on demand,
never committed:

```bash
node scripts/install/lib/skill-bundle.mjs --out ./meerkat-skills.zip
```

The zip holds exactly two top-level directories, `meerkat/` and `meerkat-chat/`, with every
file byte-identical to `skills/`; it carries no credential and no machine path. Import it
through the GUI's user-skills directory (`.user_skills/`) and start a new local-mode
conversation. The same limits apply: local computer mode only, new conversation to load, the
sandbox permissions above — and no token inside the archive.

### Uninstall

There is no unit, config or shim to remove — delete the two directories:

```bash
rm -rf ~/.openclaw/skills/{meerkat-cli,meerkat-chat}   # openclaw
rm -rf ~/.workbuddy/skills/{meerkat-cli,meerkat-chat}  # workbuddy
rm -rf "$HOME/Library/Application Support/Doubao/<profile>/.doubao/agent_mode/workspace/.user_skills"/{meerkat-cli,meerkat-chat}  # doubao-gui
```

### Security

- Prefer a scoped token. A **full** token handed to a personal-assistant host lets every
  skill that host loads act on the board as you.
- A skill host may load third-party skills that can run commands in its tool channel; review
  them before granting board access.
- The generated import bundle carries no credential; keep it that way when sharing it.

## Agent integration: skill only

> **The MCP integration has been removed — agent integration is skill-only.** The stdio
> MCP server and its `meerkat-taskpanel-mcp` bin are gone. An agent kind left with an MCP
> registration should drop it — `claude mcp remove meerkat-taskpanel`, `codex mcp remove
> meerkat-taskpanel`, or the matching entry in Pi's MCP configuration. No
> replacement is needed: the skill drives the `taskctl` CLI directly.

The installed skill is self-contained but carries **no engine**: `install.sh` copies
`SKILL.md`, `references/` and `scripts/` into the agent directory, never `src/`. So the wrapper
`scripts/run.mjs` resolves the CLI on a ladder — a checkout named by
`MEERKAT_TASKPANEL_ROOT` (or by `MEERKAT_TASKPANEL_REPO`, the key the installer records in
the per-kind config), then a checkout around the skill itself, then **the agent kind's own `taskctl`
shim** beside the skill, then `taskctl` on `PATH` — and when none of those holds a CLI it
stops with the ways to fix it, instead of the module-not-found stack an earlier version died
with (T-20261014-214002). In the normal case it is the shim that answers: `install.sh` writes
it into the agent kind's own `bin/` (`~/.claude/bin/taskctl`, `~/.codex/bin/taskctl`, …), and the
ladder finds it **without** `PATH` having to include that directory — one fewer thing to get
right, and the rung that carries the identity. Putting the directory on `PATH` also works,
as does `npm link` or a global install.

## Verifying the install

The installer carries its own sandboxed test (BM-18): a full `--target all` install into a
throwaway prefix, artifact assertions, then an idempotent re-run — no service manager, no
web build, nothing written outside the sandbox:

```bash
node scripts/install/test.mjs
```

What an upgrade preserves, restarts and removes — the red lines — are written down in
[`../maintenance/install.md`](../maintenance/install.md).

**Everything that runs is verified inside the container** (see
[`docker.md`](../maintenance/docker.md) and ARCHITECTURE §9.1): the three agent CLIs are not installed in
the image and there is no network, so the container asserts each agent kind's *detection
contract* offline instead.

```bash
npm run verify:docker                     # the full container suite, all three agent kinds
```

That run includes `scripts/verify/profiles.mjs`, which for each agent kind installs into a
throwaway home and asserts: the skill lands at the agent kind's destination, `SKILL.md`
frontmatter still names `meerkat-cli`, the wrapper resolves back to this checkout, the
manifest parses, and the bundle is recognized with a loadable skill. Run one agent kind
on its own with:

```bash
node scripts/verify/profiles.mjs --actor-kind pi
```

### Supplementary: the real agent CLIs

When the agent CLIs *are* present (a developer machine, never CI), the same steps are
driven for real, each in a throwaway `HOME`, touching no network:

```bash
node scripts/verify/kind-cli.mjs            # all agent kinds; absent CLIs are SKIPPED
node scripts/verify/kind-cli.mjs --actor-kind pi
```

This is a cross-check that the offline detection rules match what the real CLI does — it
is supplementary, not the acceptance evidence.

### The runtime claim path (offline mock harness)

`profiles.mjs` proves the bundle *installed*; it never runs what the install generated.
`scripts/verify/kind-runtime.mjs` does — offline, with no agent CLI and no board:

```bash
node scripts/verify/kind-runtime.mjs            # all agent kinds; exit 0 only if every assert passes
node scripts/verify/kind-runtime.mjs --actor-kind claude
```

It installs into a throwaway prefix (never `$HOME`), replaces the generated `taskctl`
shim with a canned one — it records every argv — then drives the generated SessionStart
hook, asserting the **actual invocation** (exit code + argv + output), not just "it ran".
This is the step that covers the claim path in CI, where the real CLIs are absent. The full
matrix and the per-agent-kind coverage boundary (the bundle writes no hook for Pi;
coding-init's branch & worktree step can install a `tool_call` extension) are in
[`scheduling.md`](../scheduling.md#verifying-the-generated-hook).

## Isolated installs and testing

Nothing is ever written outside the destination paths in the table above. To install
without touching a real user home — for a test, or a CI assert — use a throwaway home.
The bundle agent kinds write their config, commands and trigger into the same home, so the whole
bundle stays isolated:

```bash
node scripts/install/cli.mjs --target all --prefix /tmp/tp-home
MEERKAT_TASKPANEL_TARGET_HOME=/tmp/tp-home node scripts/install/cli.mjs --target claude   # env equivalent
```

The agent CLIs honour their own config-directory variables, so a fully isolated plugin
install is possible too:

```bash
HOME=/tmp/tp-home CLAUDE_CONFIG_DIR=/tmp/tp-home/.claude claude plugin marketplace add "$PWD"
HOME=/tmp/tp-home CODEX_HOME=/tmp/tp-home/.codex codex plugin marketplace add "$PWD"
```

## Uninstalling

Each agent kind's section above lists the plugin/bundle removal command. The skills themselves
are removed by deleting their destinations:

```bash
rm -rf ~/.claude/skills/{meerkat-cli,meerkat-director,meerkat-chat,meerkat-setup,coding-init,jobs,linus,turing,reviewer,worker}  # claude
rm -rf ~/.codex/skills/{meerkat-cli,meerkat-director,meerkat-chat,meerkat-setup,coding-init,jobs,linus,turing,reviewer,worker}   # codex
rm -rf ~/.agents/skills/{meerkat-cli,meerkat-director,meerkat-chat,meerkat-setup,coding-init,jobs,linus,turing,reviewer,worker} # pi
rm -rf ~/.openclaw/skills/{meerkat-cli,meerkat-chat}   # openclaw skill host
rm -rf ~/.workbuddy/skills/{meerkat-cli,meerkat-chat}  # workbuddy skill host
rm -rf "$HOME/Library/Application Support/Doubao/<profile>/.doubao/agent_mode/workspace/.user_skills"/{meerkat-cli,meerkat-chat}  # doubao-gui skill host
```

The loop's runtime state is separate: it lives at `<config root>/loop/`, so deleting the
install tree removes it for a combined install; an agent-only install keeps it in its
checkout/package config root. Back it up (or delete it) explicitly. Nothing is written outside
those directories, and nothing is sent over the network — see [`PRIVACY.md`](../../PRIVACY.md).

## Troubleshooting

- **`no 'node' on PATH` / `Node vNN.x is too old`** — Meerkat TaskPanel needs **Node >= 22**
  (the engine uses the built-in `node:sqlite` module). Install or upgrade Node and re-run;
  `--skip-node-check` bypasses the check if you know what you are doing.
- **`… left unchanged — use --force to overwrite` (or `already installed … unchanged`)** —
  that is the desired end state, not an error: a re-run leaves existing files and config
  keys untouched (merge, never clobber) and exits **0**. If you *meant* to change something
  (e.g. a new `--agent-name`), re-run with `--force` to overwrite the managed files/keys,
  or delete the destination first for a clean slate. See
  [Idempotence](#idempotence-re-running-and-force).
- **`skill source not found`** — run `install.sh` from this checkout (it resolves
  `skills/meerkat-cli/` relative to itself); a `dist/` bundle must be unpacked first.
- **An older install still has `skills/meerkat-loop/`** — that skill is retired; the
  `meerkat-director` skill, the `meerkat-chat` console and the five role skills replace it. Nothing deletes the old
  directory for you (it may contain a roles tree someone edited), and detection reports it as
  legacy. Re-run the install, verify the new skills, then remove the old directory yourself.
- **An older install still has `skills/setup-meerkat/`** — that skill installed as
  `meerkat-setup` before its rename (the same `meerkat-cli` story as the board skill above).
  Nothing deletes the old directory for you (it may hold local edits), and detection reports
  it as legacy. Re-run the install, verify `/meerkat-setup`, then remove the old directory.
