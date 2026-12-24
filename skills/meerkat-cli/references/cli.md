# `taskctl` CLI reference

**Contract index**: every command and declared flag (frozen surface for the CLI contract test); prose lives below.

- [cli/core.md](cli/core.md) — configuration, board start, `board`, `project`, `session`, `token`, `sla`, `events`.
- [cli/issue.md](cli/issue.md) — cards, create, claim, deliver, the gate, awaiting/blocked, review.
- [cli/files.md](cli/files.md) — comments, relations, attachments, reports, export, editing.
- [cli/ops.md](cli/ops.md) — the loop, the workflow plan, `--json` and what each command returns.

## Global options

| Option | Meaning |
|---|---|
| `--json` | Print `{"ok":true,"data":…}` on stdout. Failures print `{"ok":false,"error":{code,message,http,details,hint}}` on **stdout** too. |
| `--debug` | Print the full error chain on stderr. Human mode only: `--json` already carries it. |
| `--env-file <path>` | Config file (default `<program root>/.env`; `$MEERKAT_TASKPANEL_ENV_FILE` overrides). |
| `--url <url>` | The board to talk to, as a **pin** — never probed, never autostarted. |
| `--token <token>` | Access token. Priority: `--token` > `$TASKD_TOKEN` > `$TASKD_TOKEN_FILE` > the pointer's token file > none (loopback). Never echoed. |
| `--if-version <n>` | Refuse the write with `VERSION_CONFLICT` if the task moved on. |
| `--actor-kind <name>` | The platform (`claude`, `codex`, `openclaw`, `pi`; automation uses `system`). **Required on every command that talks to the board** (`--help`/`--version`, the local read `board`, and `project map` need none); `human` is reserved — use `--as-human`. |
| `--as-human` | Write as the configured human (`$TASKCTL_HUMAN`) — for conversation with the human or their explicit instruction; never for the loop's or your own writes. Also satisfies the identity requirement. |
| `--as-director` | Write as the cross-role Director (`system:Director`, mutually exclusive with `--as-human`) — used by the Director lane for cross-role `steer`. |
| `--session-id <id>` | Agent session identifier. Requires `--actor-kind`. |
| `--agent <name>` | The role/person recorded on writes (`developer`, `reviewer`, …); defaults to `$TASKCTL_AGENT` / `$USER`. |
| `--version` | Print the version and exit. |
| `-h`, `--help` | Help for the CLI, a group, or one command. |

**Exit codes**: `0` ok · `1` general (board faults) · `2` network · `3` auth · `4` not-found ·
`5` validation · `6` notable outcome — a result, not a failure (read `outcome` from `--json`) ·
`78` startup fault (`EX_CONFIG`; never restarted). A failure prints **one actionable line**
(`CODE: message — try:/fix:`).

## Commands

### `board` (no group)

| `board [--url <url>] [--json]` | See [cli/core.md](cli/core.md). |

### `project`

| Command | Purpose |
|---|---|
| `project create [--id <id>] [--prefix <p>] --name <n> [--meta k=v]… [--label <l>]… [--readme <text>]` | See [cli/core.md](cli/core.md). |
| `project ensure <id> [--name <n>] [--prefix <p>] [--meta k=v]… [--label <l>]… [--readme <text>]` | See [cli/core.md](cli/core.md). |
| `project update <id> [--name] [--status <active\|paused\|archived>] [--meta k=v]… [--label]… [--readme]` | See [cli/core.md](cli/core.md). |
| `project list [--status <active\|paused\|archived>] [--include-archived]` | See [cli/core.md](cli/core.md). |
| `project dir <id> [--require-dir]` | See [cli/core.md](cli/core.md). |
| `project map list` / `show <id>` / `set <id> [--local-path <dir> \| --run-dir <dir> \| --no-dir] [--base-ref <ref> \| --no-base-ref] [--merge-ref <ref> \| --no-merge-ref]` / `remove <id>` | See [cli/core.md](cli/core.md). |
| `project readme <id>` / `project readme <id> --set <text>` / `--file <path\|->` | See [cli/core.md](cli/core.md). |
### `issue`

| Command | Purpose |
|---|---|
| `issue create` | See [cli/issue.md](cli/issue.md). |
| `issue list [--project] [--status <s>]… [--assignee <name>\|--assignee-id <id>] [--parent <ref>] [--kind <kind>] [--label <label>]… [--target <value>] [--meta <key>=<value>]… [--review-of <ref>] [--identifier <ref>]… [--active] [--counts] [--limit] [--include-archived] [--order-debug]` | See [cli/issue.md](cli/issue.md). |
| `issue candidates --assignee <name> [--stale] [--include-unassigned] [--order-debug]` | See [cli/issue.md](cli/issue.md). |
| `issue get <id\|identifier> [--limit <n>]` | See [cli/issue.md](cli/issue.md). |
| `issue update <ref> [--title] [--description-file <path\|->] [--priority] [--kind] [--label]… [--meta k=v]… [--goal <text>] [--criterion <text>]… [--criterion-command <text>=<cmd>]… [--evolution-slice-rounds <n>] [--evolution-max-rounds <n>] [--evolution-freeze] [--acceptance <text>]… [--drop-acceptance <text>]… [--acceptance-revision <n>] [--acceptance-mode off\|auto\|human [--reason "<why>"]]` | See [cli/issue.md](cli/issue.md). |
| `issue move <ref> <status> [--allow-steal --reason "<why>"] [--no-report --reason "<why>"] [--awaiting-reason E1..E5] [--question "<text>"] [--blocked-reason <word>]` | See [cli/issue.md](cli/issue.md). |
| `issue reopen <ref> --reason "<why>"` | See [cli/issue.md](cli/issue.md). |
| `issue hold <ref> --code <code> [--blocked-reason <class>] [--reason "<why>"] [--body "<text>" \| --file <path\|->] [--hold-at <iso>]` | See [cli/issue.md](cli/issue.md). |
| `issue release <ref> [--reason "<why>"] [--body "<text>" \| --file <path\|->]` | See [cli/issue.md](cli/issue.md). |
| `issue settle <ref> --outcome <kind> [--review-ref <ref>] [--meta k=v]… [--must-fix "<text>"]… [--review-note "<text>"] [--body "<text>" \| --file <path\|->]` | See [cli/issue.md](cli/issue.md). |
| `issue claim <ref> [--check-blockers] [--allow-steal --reason "<why>"]` | See [cli/issue.md](cli/issue.md). |
| `issue heartbeat <ref> [--waiting <yes\|no>] [--waiting-reason "<why>"]` | See [cli/issue.md](cli/issue.md). |
| `issue wait <ref> [--question <comment-id>] [--timeout <ms>] [--interval <ms>] [--heartbeat <sec>]` | See [cli/issue.md](cli/issue.md). |
| `issue assign <ref> [--assignee <text>] [--assignee-kind <platform\|human>] [--assignee-id <id>] [--reporter <text>] [--reporter-kind <platform\|human>] [--reporter-id <id>] [--force-create]` | See [cli/issue.md](cli/issue.md). |
| `issue archive <ref> [--days <n>]` | See [cli/issue.md](cli/issue.md). |
| `issue meta <ref> --meta <k>=<v>…` | Read-modify-write merge; the global `--if-version` is forwarded and refuses a stale merge with `VERSION_CONFLICT`. See [cli/issue.md](cli/issue.md). |
| `issue deliver <ref> --report-file <file\|-> [--to done] [--no-report --reason "<why>"] [--seg <seg>]` | See [cli/issue.md](cli/issue.md). |
| `issue reconcile [--dry-run] [--workflow] [--assignee <agent>] [--reviewer <agent>] [--review-aging-ms <n>] [--rework-max-rounds <n>] [--evolution-slice-rounds <n>] [--evolution-max-rounds <n>] [--max-actions <n>]` | See [cli/issue.md](cli/issue.md). `--reviewer` is a deprecated alias. |
#### `issue create`

| Flag | Meaning |
|---|---|
| `--project <id>` | See [cli/issue.md](cli/issue.md). |
| `--title <t>` | See [cli/issue.md](cli/issue.md). |
| `--acceptance-mode off\|auto\|human` | See [cli/issue.md](cli/issue.md). |
| `--acceptance <text>` | See [cli/issue.md](cli/issue.md). |
| `--assignee <text>` / `--assignee-id <id>` / `--assignee-kind <platform\|human>` | See [cli/issue.md](cli/issue.md). |
| `--reporter <text>` / `--reporter-id <id>` / `--reporter-kind <platform\|human>` | See [cli/issue.md](cli/issue.md). |
| `--description-file <path\|->` | See [cli/issue.md](cli/issue.md). |
| `--priority <low\|medium\|high\|urgent>` | See [cli/issue.md](cli/issue.md). |
| `--kind task\|epic\|review\|evolution` | See [cli/issue.md](cli/issue.md). |
| `--goal <text>` | See [cli/issue.md](cli/issue.md). |
| `--criterion <text>` | See [cli/issue.md](cli/issue.md). |
| `--criterion-command <text>=<cmd>` | See [cli/issue.md](cli/issue.md). |
| `--max-rounds <n>` | See [cli/issue.md](cli/issue.md). |
| `--label <l>` / `--meta k=v` | See [cli/issue.md](cli/issue.md). |
| `--target <t>` | See [cli/issue.md](cli/issue.md). |
| `--parent <ref>` | See [cli/issue.md](cli/issue.md). |
| `--status <s>` | See [cli/issue.md](cli/issue.md). |
| `--idem <key>` | See [cli/issue.md](cli/issue.md). |
| `--allow-dup` / `--force-create` | See [cli/issue.md](cli/issue.md). |
| `--review-of <ref> [--review-round <n>]` | See [cli/issue.md](cli/issue.md). |
### `comment`

| Command | Purpose |
|---|---|
| `comment list <ref> [--kind <kind>] [--limit <n>]` | See [cli/files.md](cli/files.md). |
| `comment add <ref> --file <path\|-> [--kind discuss\|decision\|confirm\|confirm_request\|change\|note\|defect\|question] [--ref <kind:id>]…` | See [cli/files.md](cli/files.md). |
### `relation`

| Command | Purpose |
|---|---|
| `relation add <ref> --type parent\|blocks\|related --target <ref> [--force]` | See [cli/files.md](cli/files.md). |
| `relation remove <ref> <relation-id>` | See [cli/files.md](cli/files.md). |
| `relation list <ref>` | See [cli/files.md](cli/files.md). |
### `intake`

| Command | Purpose |
|---|---|
| `intake create --project <id> --file <path\|-> [--idem <key>]` | Submit a free-text work description; the board routes it to the carrying project's supervisor, whose decision lane files the cards. `--idem` makes a retried submit return the first request. |
| `intake list [--status pending\|consumed\|failed] [--project <id>] [--limit <n>]` | Read requests oldest first (the supervisor's pending scan). |
| `intake get <id>` | Read one request. |
| `intake complete <id> --created <ref> [--created <ref>]…` | Record the cards a request produced (comma lists accepted). |
| `intake fail <id> --reason <text>` | Record that the description could not become work, and why. |
### `attachment`

| Command | Purpose |
|---|---|
| `attachment add <ref> --file <path> [--name <filename>] [--content-type <type>]` | See [cli/files.md](cli/files.md). |
| `attachment list <ref>` | See [cli/files.md](cli/files.md). |
| `attachment download <attachment-id> --out <file>` | See [cli/files.md](cli/files.md). |
| `attachment remove <attachment-id>` | See [cli/files.md](cli/files.md). |
### `session`

| Command | Purpose |
|---|---|
| `session set <ref> --seg <seg> --owner-kind <name> [--owner] [--phase] [--pid] [--goal <text>] [--requested-model <id>] [--routing-rule-id <id>] [--routing-reason <text>] [--meta k=v]… [--session <id>] [telemetry: --model <name>… --role-skill <name> --role-skill-source <host-inject\|opener> --skills <json> --tokens-input <n> --tokens-output <n> --tokens-cache-read <n> --tokens-cache-write <n> --cost-usd <n> --started-at <iso> --active-ms <n> --last-turn-ms <n> --turns <n> --usage-session <native-id> --token-source <runtime-report\|host-measured\|mixed> --runtime-version <version>]` | See [cli/core.md](cli/core.md). |
| `session id <ref> --seg <seg> [--owner <name>] [--session <task-id>]` | See [cli/core.md](cli/core.md). |
| `session close <ref> [<session-id>] [--seg <seg>] [--owner <name>] [--owner-kind <kind>] [--failed] [--meta k=v]… [telemetry: --model <name>… --role-skill <name> --role-skill-source <host-inject\|opener> --skills <json> --tokens-input <n> --tokens-output <n> --tokens-cache-read <n> --tokens-cache-write <n> --cost-usd <n> --started-at <iso> --active-ms <n> --last-turn-ms <n> --turns <n> --usage-session <native-id> --token-source <runtime-report\|host-measured\|mixed> --runtime-version <version>]` | See [cli/core.md](cli/core.md). |
| `session list [<ref>] [--owner <name>] [--owner-kind <kind>] [--status running\|closed\|failed] [--limit <n>]` | See [cli/core.md](cli/core.md). |
### `actors list` / `labels list`

| Command | Purpose |
|---|---|
| `actors list [--query <text>] [--limit <n>]` | See [cli/core.md](cli/core.md). |
| `labels list [--query <text>] [--limit <n>]` | See [cli/core.md](cli/core.md). |
### `report`

| Command | Purpose |
|---|---|
| `report list <ref> [--round <n>]` | See [cli/files.md](cli/files.md). |
| `report template <ref> [--commit <sha>] [--path <p>]… [--command <cmd:exit>]… [--coverage <pct[@scope]>]…` | See [cli/files.md](cli/files.md). |
### `export`

| Command | Purpose |
|---|---|
| `export md [<ref>] [--out <dir\|file.md>] [--project <id>] [--check] [--md] [--watch]` | See [cli/files.md](cli/files.md). |
| `export watch [<ref>] [--ref <ref>]… [--dir <dir>\|--out <file>] [--after <rev>] [--idle <ms>] [--ttl <ms>] [--once] [--detach] [--watch-status] [--stop] [--standalone]` | See [cli/files.md](cli/files.md). |
### `token`

| Command | Purpose |
|---|---|
| `token rotate [--show]` | See [cli/core.md](cli/core.md). |
### `sla`

| Command | Purpose |
|---|---|
| `sla list [--period <sec>] [--leader <id>] [--trail-limit <n>]` | See [cli/core.md](cli/core.md). |
| `sla get <id\|identifier> [--period <sec>] [--leader <id>]` | See [cli/core.md](cli/core.md). |
### `events`

| Command | Purpose |
|---|---|
| `events hub` | See [cli/core.md](cli/core.md). |
| `events hub --stop` | See [cli/core.md](cli/core.md). |
| `events follow [--after <rev>] [--project <id>] [--idle <ms>] [--hold <ms>] [--event <name>[:<path>=<value>]]…` | See [cli/core.md](cli/core.md). |
| `events tail [--after <rev>] [--project <id>] [--idle <ms>]` | See [cli/core.md](cli/core.md). |
### Runtime commands (no group)

The loop's verbs are top-level commands: `loop` is one of them, not their parent.

| Command | Purpose |
|---|---|
| `patrol` | See [cli/ops.md](cli/ops.md). |
| `workflow` | See [cli/ops.md](cli/ops.md). |
| `poll` | See [cli/ops.md](cli/ops.md). |
| `tick [--passes <list>]` | See [cli/ops.md](cli/ops.md). |
| `console` | See [cli/ops.md](cli/ops.md). |
| `doctor` | See [cli/ops.md](cli/ops.md). |
| `loop [--take-over] [--stop]` | See [cli/ops.md](cli/ops.md). |
| `run [--ping-once] [--continue-once]` | See [cli/ops.md](cli/ops.md). |
| `subscribe` | See [cli/ops.md](cli/ops.md). |
| `pool` | See [cli/ops.md](cli/ops.md). |
<!-- shared-flags:runtime:begin -->
**Paths and state.** `--state-dir <dir>` places the loop's runtime state (default `<config root>/loop`) — `supervisor.state.json`,
the queue, the ledger, `session.lock`, `continue.state.json`; `--state <file>` is the older
explicit spelling of the registry file. `--roles-dir <dir>` names an explicit custom-team directory (a directory of role directories; it replaces discovery for this loop);
`--home <dir>` the home the agent skill/role directories derive from (it does not select the log or the loop state — that is `<config root>/loop`, or `MEERKAT_TASKPANEL_STATE_DIR`); `--repo <dir>` the board checkout the loop drives; `--cli <path>`
the `taskctl` entry its child calls use; `--config <file>` the per-kind config (`<program root>/.env.<actor-kind>`);
`--log <file>` the loop log; `--continue-state`, `--session-state`, `--sla-ledger`,
`--workflow-ledger`, `--sla-last-ok` and `--sla-peer` override the individual state files.

**Cadence and policy.** `--ping-interval <sec>` and `--continue-interval <sec>` set the two
clocks; `--continue <yes|no>` enables the tick clock. `--opened-by <human|supervisor>`
records who opened the loop; `--resident <auto|no>` says whether a resident pool is expected.
`--control <internal|external>` marks a pool started by a live session (`external`); it changes neither the pool's lifetime nor what it dispatches, and there is no LLM control turn. `--session-max-age`,
`--session-poll-ms`, `--session-pool-max`,
`--project-concurrency` and `--project-idle-ms` bound the pool; a card turn itself has no
wall-clock cap. `--max-concurrency` caps the
whole fleet; `--claim-unassigned <yes|no>` (or the shorthand `--assignee-only`) decides the
claim pool; `--recover-stale <yes|no>` recovers stale in-progress claims (the board's assignee owns the recovery; a non-assignee needs the audited steal override), and
`--recover-wedged <yes|no>` lets the ping clock stop a pool that is alive but not working —
stuck in the starting phase — one minute past its 5-minute budget. It SIGTERMs once per
wedge, SIGKILLs on a later ping if the pool survives, and the service manager restarts it. A
**running** pool is never stopped, however stale its heartbeat: that is only reported as
`unresponsive`. `--workflow <yes|no>` applies the
board's plan; the review card's assignee selects the reviewer role, and `--reviewer` is a
deprecated no-op;
`--review-aging-minutes` ages a silent review into an alert. The breaker bounds are
constitution (TP-0595): tightening applies, anything above the constant clamps back —
`--workflow-max-actions` (per pass, 20) and `--rework-max-rounds` (rejections before a
card parks, 4). For an evolution with no frozen budget, `--evolution-slice-rounds <n>`
(1..12, default 12) is the checkpoint cadence; `--evolution-max-rounds <n>` (1..64,
default 12) is the safety-cap default fill — malformed values refuse, and 13..64 stays
a person's freeze, which wins.
`--workspace <worktree|shared>` says where a card runs: its own
worktree and lane branch (the default) or the project checkout. `--landing <integration|checkout>`
says where acceptance lands: the project's own `.worktrees/.integration` worktree, advancing
`merge_ref` without merging into the human's checkout (the default), or the old in-checkout
merge. Every spawned session runs
with the full tool set; the reviewer lane's write tools are denied.

**SLA, events and notifications.** `--patrol-interval <sec>` sets the SLA measurement
period; `--patrol-llm` lets the patrol move a card (default: notify only); `--notify <cmd>`
is the notification command (alert JSON on stdin); `--sla-leader <id>` names the actor the
SLA leader writes under; `--sla-peer <file>` and `--sla-last-ok <file>` keep the peer
liveness markers. `--sse-idle-ms`, `--event-debounce-ms`, `--event-debounce-max-ms`,
`--event-continue <yes|no>` and `--event-continue-min-ms` tune the subscriber.
`--board-limit` caps the question and routing lane reads; the workflow and SLA snapshots are
complete, not capped. `--trail-limit` bounds the comment-trail reads.
`--dry-run` plans every write-only verb without writing anything.
<!-- shared-flags:runtime:end -->

### `role`

| Command | Purpose |
|---|---|
| `role list [--json]` | See [cli/ops.md](cli/ops.md). |
| `role sync --file <path\|->` | See [cli/ops.md](cli/ops.md). |
| `role record --file <path\|-> [--home <dir>] [--updated-by <name>] [--dry-run]` | See [cli/ops.md](cli/ops.md). |
| `role migrate <id> --to <kind> [--from <kind>] [--home <dir>] [--force] [--confirm-remove] [--dry-run]` | See [cli/ops.md](cli/ops.md). |

### `skill`

The foreign-skill origin ledger (`<config root>/skills.json`, host-local, never board state):
`origin{type,url}` + the content hash at record time, so upstream drift, forks and dead sources
are named states. All verbs local; `verify`/`refresh` resolve git origins (a shallow clone; a
local path answers offline).

| Command | Purpose |
|---|---|
| `skill list [--json]` | Recorded skills: origin, hash, stamps. |
| `skill record <dir> --origin <url> [--type git] [--path <sub>] [--ref <ref>] [--updated-by <name>]` | Record, or re-record (adopt the current content as the baseline). |
| `skill verify [<name>] [--json]` | Per skill: `current` / `upstream_update` / `local_fork` / `source_dead` / `missing`. |
| `skill refresh <name>` | Swap content from the origin, identity kept; refuses a fork **before any request**. |
| `skill forget <name>` | Drop the entry; the dir stays. |

### `worktree`

| Command | Purpose |
|---|---|
| `worktree create <slug> [--project <id>] [--base <ref>] [--branch <name>]` | See [cli/ops.md](cli/ops.md). |
| `worktree status [--project <id>] [--into <ref>]` | See [cli/ops.md](cli/ops.md). |
| `worktree leave <slug> [--keep\|--remove] [--project <id>] [--into <ref>]` | See [cli/ops.md](cli/ops.md). |
| `worktree sweep [--older-than <hours>] [--project <id>] [--into <ref>] [--dry-run]` | See [cli/ops.md](cli/ops.md). |
| `worktree guard --runtime claude\|codex\|pi` | See [cli/ops.md](cli/ops.md). |

### `llm`

| Command | Purpose |
|---|---|
| `llm models list [--kind <claude\|codex\|pi\|antigravity>]` / `llm models sync --file <path\|-> [--kind <claude\|codex\|pi\|antigravity>]` | List or idempotently sync per-platform available model catalogs (`POST /api/v1/llm-routing/models`, ADR 0055). |
| `llm rules list` / `llm rules set --file <path\|->` | List or atomically replace ordered LLM routing rules (`GET\|PUT /api/v1/llm-routing`, ADR 0055). |
| `llm match <id\|identifier> [--kind <claude\|codex\|pi\|antigravity>] [--home <dir>] [--roles-dir <dir>] [--state-dir <dir>] [--no-cache]` | Locally diagnose five-gate routing resolution, pre-filter candidates, semantic match rule, and final `(actor_kind, requested_model)` (ADR 0055). |
| `llm bootstrap list [--status <pending\|completed\|failed\|canceled>] [--limit <n>]` / `complete <id> --file <path\|->` / `fail <id> --reason <text>` / `cancel <id>` / `run [--lang <en\|zh>] [--dry-run] [--kind <claude\|codex\|pi\|antigravity>] [--home <dir>] [--roles-dir <dir>] [--state-dir <dir>]` | List, CAS-settle, fail, cancel, or locally execute one-click empty-table routing bootstrap (`POST /api/v1/llm-routing/bootstrap`, TP-0751). |

### `steer` (no group) & `supplement`

Mid-run guidance (`BM-12` / ADR 0056). **Agent roles (Worker / Reviewer) are strictly forbidden
from calling `steer`**: active agent turns carry `MEERKAT_TASKPANEL_AGENT_TURN=1` (refused locally
before any board contact), `--agent` is rejected, and both the server and SQLite trigger
`tr_supplements_no_self_steer` enforce `SUPPLEMENT_SELF_STEER_FORBIDDEN`.

| Command | Purpose |
|---|---|
| `steer <ref> <message> (--as-human \| --as-director) [--idem <key>]` | Send mid-run guidance (1..4000 chars) to a card's live running session (`POST /api/v1/tasks/:ref/supplements`). Requires `--as-human` or `--as-director`; never callable by Worker/Reviewer agents. |
| `supplement list <ref> [--session <id>] [--dispatch-gen <n>] [--status <pending\|delivered\|retryable\|failed>] [--limit <n>]` | List mid-run supplements and `active_run` steering metadata (`can_supplement`, `used`, `limit`) for a card (`GET /api/v1/tasks/:ref/supplements`). |
| `supplement get <supplement-id>` | Fetch one mid-run supplement row (`GET /api/v1/supplements/:id`). |
| `supplement receipt <supplement-id> --status <delivered\|retryable\|failed> --dispatch-gen <n> [--reason <code>] [--error <text>] [--no-attempt]` | Record a CAS delivery receipt (`POST /api/v1/supplements/:id/receipt`; `Board` system identity only). |

The full prose for each group is in `cli/core.md`, `cli/issue.md` and `cli/ops.md`.