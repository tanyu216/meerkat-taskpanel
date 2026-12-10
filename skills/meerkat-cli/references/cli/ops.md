# taskctl — the loop, the workflow plan and the JSON envelope

> The prose behind the command index in `../cli.md`: the runtime commands, the board's
> workflow plan, `--json` and what each command returns. The frozen flag table is
> `../cli.md`.

### Runtime commands (no group)

The external loop: the process that makes the board move on its own. It patrols SLA and
heartbeats, applies the board's workflow plan, claims ready cards and hands them to agent
CLIs, and keeps a resident session pool. The implementation lives in the toolkit
(`src/orchestrator/`), not in the agent skill — the skill carries decisions, `taskctl`
carries the machinery. The verbs are **top-level commands** now; `loop` is one of them, and
it reports the loop's own runtime verdict.

Every command is **local** (`local: true`): it resolves its own board context from `--url` /
`--env-file` / the runtime pointer, and its runtime state lives in the loop state directory.
`--as-human`, `--session-id` and `--if-version` are refused with `CLI_USAGE` (exit 5) — the
loop is never a human, never inherits a caller's session and never uses the CLI's
optimistic-concurrency guard. `--actor-kind` is required on every command that writes to the
board (`patrol`, `workflow`, `poll`, `tick`, `run`, `subscribe`, `pool`); the reads
(`console`, `doctor`, `loop`) work without it, and `loop` needs no board at all.

| Command | Purpose |
|---|---|
| `taskctl patrol` | One SLA / heartbeat pass. Notify-only unless `--patrol-llm` is set. |
| `taskctl workflow` | Apply the board's `issue reconcile --workflow` plan. |
| `taskctl poll` | Scan, admit, claim and enqueue ready cards; writes the queue. |
| `taskctl tick …` | Run `patrol,workflow,poll` (or `--passes` order) in one command — the cron/unit entry. |
| `taskctl console` | One read-only question / frontier cycle. `pending_acceptance[]` lists only a `human` card the board marks `acceptance_ready` — the same answer the Web drawer reads. |
| `taskctl doctor` | One read-only inspection: supervisor verdict, scan set, patrol marker, log tail, queue/ledger depth, stale heartbeats, stale claims nothing can re-dispatch (`undispatched_claims`; only a human release frees the card), `in_review` cards waiting on a human (age only; review aging is the workflow pass's), cards carrying a current-round acceptance marker while `in_review` (`blocked_acceptance` — the board refused the close), `in_review` cards whose acceptance landing a dirty project checkout holds (`landing_blocked` — only an operator can clean it), `done` cards whose lane branch is not in the project's branch (`unlanded`), and cards going round the same loop (`looping`: rework rounds, review reopens, dispatch retries, subagent failures, landing conflicts). Writes nothing; exits 0 whenever it produced a report — read `attention` from `--json`. |
| `taskctl loop …` | Report the loop's runtime verdict (`unresponsive`, `wedged`) from the pool's heartbeat, boot ledger (`lastCrash`, failed-start streak, recent starts), agent platform (`--actor-kind`), role platforms and the scan set; `--take-over` starts the pool in external-control mode, `--stop` stops the pool this session started. |
| `taskctl run …` | The two clocks as a daemon; either `--*-once` runs one pass and exits. |
| `taskctl subscribe` | The event subscriber daemon; it requests an early tick. |
| `taskctl pool` | The resident session pool daemon. |

`taskctl tick` stops at the first failing pass and returns its exit code. `taskctl run` refuses
`--ping-once` together with `--continue-once`. `taskctl loop`, `taskctl console` and `taskctl doctor` are the
commands a human runs while the daemons are up. Every runtime command writes its **own** output: `taskctl loop --json` is the
loop's JSON, not the `{ok:true,data}` envelope, and none of them adds `token_source`.
`taskctl loop --json` carries `platform` (`claude|codex|pi`) and `agents` (the resolved scan
set); the human output prints the same two facts as `platform:` and `scan set:` lines. It
also carries `health` — the `supervisor.health.json` projection `{startedAt, pid, version,
lastCrash, starts, bootFailures}`, `null` before any entry ran; the human output prints
`health:`. `pool.heartbeatAgeMs` is the pool's liveness evidence. Output fields, not new
flags.


The retired single-purpose flags are gone: `--once`, `--poll-interval`, `--ping-only`,
`--continue-only`, `--patrol-only`, `--subscribe`, `--session` are now the verbs (`taskctl poll`,
`taskctl run --ping-once`, `taskctl subscribe`, `taskctl pool`). `--state` is still accepted;
`--state-dir` is the documented spelling; its default is `<config root>/loop`
(`MEERKAT_TASKPANEL_STATE_DIR` names another).

## reconcile --workflow — the board's workflow plan

```bash
taskctl issue reconcile --workflow --assignee reviewer \
  --review-aging-ms 3600000 --rework-max-rounds 4 --max-actions 20 --json
```

`--json` returns `{dry_run, scanned, actions, workflow}`, where `workflow` is
`{alerts, actions, changes, summary}` in snake_case. The snapshot is complete
(live cards, live reviews, a live original's resolution cards, live-epic children) and
uncapped; board size cannot truncate the plan. `--rework-max-rounds` bounds the review
rejections since the last hold before a `hold_card` (parked as `blocked` with a question; the loop's
liveness bounds apply). The actions are decisions, not effects; what each means, and the
fail-safe rules, are in
[`lifecycle/workflow.md` §11](../lifecycle/workflow.md#11-the-boards-workflow-decisions).

### `role`

The **local role catalog and install record** — a host-local projection of the roles the
supervisor discovered (`<config root>/roles.json`), never board state. Every verb is local:
no board, token or `--actor-kind`.

| Command | What it does |
|---|---|
| `role list …` | Print `data.roles[]` (`agent`, `id`, `title`, `lanes`, `installed_on`, `recorded_on`, `drift`) — the valid `--assignee` range for `issue create`/`issue assign` — plus `data.record` (the record metadata, orphans and drift). JSON is the routing projection only; role prose stays in `skills/<id>/role.json`. An absent or malformed file reads as no roles (warned), never partial. |
| `role sync …` | **Supervisor-only.** Replace the discovered set with a discovery result (stdin `-`). Preserves the record (`recorded_on`, `record.orphans`) and moves a vanished recorded role to orphans. Identical content is a no-op; a legacy file is not rewritten while unchanged. |
| `role record …` | Patch the record from a `{schema:"meerkat-role-record/1", roles:[{id, recorded_on}], forget:[…]}` payload. Only listed roles change; `installed_on` is recomputed from the disk scan. An unknown role is `CLI_USAGE`; `--dry-run` writes nothing. |
| `role migrate …` | Move one role skill to another kind. With more than one carrier, `--from` is required. `--confirm-remove` deletes the source skill and its **generated** native definition after the copy; the target's native definition is the installer's job (`install.sh --target <kind>`). Updates the record; prints the follow-up. |

`installed_on` is the disk discovery and the routing truth; `recorded_on` is intent. Drift
(`missing`, `unrecorded`, `orphaned`) is reported, never obeyed.

A non-empty catalog checks a card's assignee (`ASSIGNEE_NOT_IN_CATALOG`, exit 1) — a **CLI
guard**, not a board invariant: an HTTP write bypasses it; the writer (`Board`) is never
exempt. A review card must name a **reviewer-lane** role (`ASSIGNEE_NOT_REVIEWER`); the
loop creates it with the catalog's `default_reviewer`, never `--force-create`.

### `worktree`

The **local session-worktree lifecycle** — the human half of the loop's isolation. It is local
by construction: no board, no token, no `--actor-kind`. A session tree is
`<project>/.worktrees/<slug>` on its own branch; `git worktree list` is the registry, so a
crashed session leaves no state file to reconcile. The branch namespace is the ownership rule:
`lane/` belongs to the loop and is never touched here.

| Command | What it does |
|---|---|
| `worktree create …` | Create `.worktrees/<slug>` on a new branch. The base is `--base`, else the `base_ref` of the project named by `--project`, else the primary checkout's current branch. `.worktrees/` must already be ignored; a lane branch, an invalid slug, an existing path or an existing branch is refused. |
| `worktree status …` | List session trees with `dirty`, `merged` (against `--into`, else the `merge_ref` of `--project`, else the current branch), `loop_owned` and `current`, plus the guard's scope (`armed`, `source`, `free`, `problem`); the human view adds one `guard:` line. |
| `worktree leave …` | `--keep` (the default) reports. `--remove` deletes the tree and its branch only when the tree is clean **and** the branch is already an ancestor of the integration ref (same precedence as `status`); a dirty tree (`WORKTREE_DIRTY`), an unmerged branch (`WORKTREE_UNMERGED`) and a `lane/` tree (`WORKTREE_LOOP_OWNED`) are refused. There is no `--force`. |
| `worktree sweep …` | Remove every session tree that is clean, merged into the integration ref (same precedence as `status`) and old enough; skip the current tree, dirty trees and unmerged branches, and report each survivor's reason. Loop lanes are never removed by a session; they appear under `lanes` as `would_remove` (clean and merged; the loop's patrol removes such a lane only once its card is terminal, or confirmed gone from the board past the orphan grace — `would-remove-if-terminal`) or `kept` with the git reason (dirty, unmerged, detached, prunable). `--dry-run` reports what would go and changes nothing. |
| `worktree guard …` | The **hook adapter**, not a human verb: read one tool payload on stdin and print that runtime's decision shape — `{"hookSpecificOutput":{"hookEventName":"PreToolUse","permissionDecision":"deny",…}}` for Claude/Codex, `{"block":true,"reason":…}` for pi. A project opts in by carrying `docs/agents/branch-worktree-workflow.md`; `docs/agents/worktree-scope.json`, when present, decides instead — `enforce:false` disarms the project and `free` names the repo-relative subtrees the guard lets through, with no globs. A linked worktree and exempt paths are allowed; a write to the protected primary checkout is denied with the recovery command. A Claude `EnterWorktree` with a `name` (native creation in `.claude/worktrees/`) is denied; entering an existing `path` is allowed. It fails **open** when git cannot answer or the scope file is unreadable or invalid. Shell matching is best-effort: a guardrail, not a sandbox. |

The root is the **primary** checkout even when the command runs from a linked worktree. A
worktree made by the loop (`lane/…`) is never a session tree; use the loop's acceptance or
patrol sweep for it. The `--project` flag reads `base_ref` / `merge_ref` from the map
explicitly — the map has no reverse lookup, so a directory alone does not name a project.

## `--json`

Wire names are `snake_case`. A task looks like:

```json
{
  "ok": true,
  "data": {
    "task": {
      "id": "…uuid…", "identifier": "PROJ-0007", "project_id": "proj", "title": "…",
      "status": "in_review", "awaiting_reason": null, "priority": "high", "labels": [],
      "version": 4, "delivery_round": 1, "report_latest_id": 3, "report_waiver": null,
      "status_changed_at": "2026-10-09T…Z",
      "assignee": { "id": "…", "display_name": "developer", "kind": "agent" },
      "reporter": { "id": "…", "display_name": "elon", "kind": "human" }
    },
    "report_waivers": [],
    "token_source": "file"
  }
}
```

An actor always carries `display_name` **and** `id`. `token_source` names the source used
(`flag`, `env`, `file`, `none`) and never carries a value. Errors are the domain error
verbatim:

```json
{ "ok": false, "error": { "code": "REPORT_REQUIRED", "message": "…", "http": 422,
                          "details": { "round": 1, "existingRounds": [] },
                          "hint": { "command": "taskctl issue deliver PROJ-0007 --report-file -" } } }
```

Bind scripts to `error.code` and `error.hint.command`, never to the prose.

`events tail`, `events follow` and `export watch` are the exceptions: they write newline-delimited records
(see [`events`](core.md#events) and [`export watch`](files.md#export-watch)), not this envelope. Every other
command, including `sla list` and `events hub --stop`, answers one document.

Everything is local (loopback only); data lives in `<dataDir>/board.sqlite` (default
`<repo>/.data`), overridable with `TASKD_DATA_DIR` / `TASKD_DB`.

## What each command returns

`data` is one object; these are its keys. **Every board-backed command also carries
`token_source`** (`flag` · `env` · `file` · `none`, never the value). The local commands —
`board`, `project map …`, `project dir --require-dir`, `role …`, `skill …`, and `worktree …` —
do not, and the streamed ones (`events …`, a foreground `export watch`, every runtime command)
write their own output rather than this envelope.

| Command | `data` keys |
|---|---|
| `board` | `runtime{pointer,data_dir,pid,url,running,note}`, `version`, `schema_version` |
| `project create` / `project update` | `project` |
| `project ensure` | `project`, `created` |
| `project list` | `projects[]` |
| `project dir` | `project`, `dir` (a `--require-dir` miss exits 3 and adds `code`, `message`, `file`) |
| `project map list` | `file`, `present`, `projects` |
| `project map show` / `set` | `file`, `project`, `entry`, `dir` (`set` also `created`) |
| `project map remove` | `file`, `project`, `removed` |
| `project readme` | `readme` |
| `issue create` / `update` / `meta` / `heartbeat` / `assign` / `archive` | `task`, `report_waivers[]` |
| `issue get` | `task`, `report_waivers[]`, `attachments[]`, `comments[]`, `reports[]`, `relations{…}`, `sessions[]` (one read) |
| `issue list` | `tasks[]` (the summary shape; `--order-debug` adds `order_debug[]`) |
| `issue candidates` | `candidates[]`; `--order-debug` adds `order_debug[]` |
| `issue move` / `reopen` / `hold` / `release` / `settle` | `task`, `report_waivers[]`, `status` |
| `issue claim` | `task`, `report_waivers[]`, `status`, `reused`, `stole` |
| `issue wait` | `outcome` (`answered\|escalated\|moved\|timeout\|error`), `status`, `claimed_by`, `question_id`, `answer`, `waited_ms` |
| `issue deliver` | `task`, `report_waivers[]`, `report`, `report_id`, `round`, `status`, `waived` |
| `issue reconcile` | `dry_run`, `scanned`, `actions[]`; `--workflow` adds `workflow{alerts,actions,changes,summary}` |
| `comment list` | `comments[]` |
| `comment add` | `comment` |
| `relation add` | `relation` |
| `relation list` | `task_id`, `relations[]`, `children[]`, `ancestors[]`, `blocked_by[]`, `blocks[]`, `parent_chain[]` |
| `relation remove` | `removed`, `relation` |
| `attachment add` | `attachment` |
| `attachment list` | `task_id`, `attachments[]` |
| `attachment download` | `attachment_id`, `out`, `size`, `content_type` |
| `attachment remove` | `removed`, `attachment` |
| `session set` / `session close` | `session` |
| `session id` | `session_id`, `task_id`, `task_identifier`, `derived_from`, `owner`, `seg` |
| `session list` | `sessions[]` |
| `actors list` | `actors[]`, `entries[]` (the same list under both names) |
| `labels list` | `labels[]` |
| `report list` | `ref`, `reports[]` |
| `report template` | `report`, `acceptance_source`, `evidence_source`, `ref` |
| `export md` | `cards`, `out`, `identifiers[]`; `--check` adds `missing[]`, `differing[]`, `up_to_date` |
| `export watch --detach` | `running`, `registration_id`, `reused`, `reason`, `cards`, `expires_at`, `dir`, `out` |
| `export watch --watch-status` | `running`, `registration_id`, `cards`, `expires_at`, `last_refresh`, `dir`, `out` (or `running:false`, `reason:"no-hub"`, `ref`, `dir`, `out`) |
| `intake create` / `get` / `complete` / `fail` | `request` (`intake list`: `requests[]`) |
| `role list` / `sync` / `record` / `migrate` | `roles[]`, `record` (`sync`/`record`: `changed`; `migrate`: `removed`, `follow_up`) |
| `skill list` / `record` / `verify` / `refresh` / `forget` | `skills[]` or `skill`, `file`, `present` |
| `worktree create` / `status` / `leave` / `sweep` | `path`, `branch`, `worktrees[]` / `lanes[]`, `guard` |
| `token rotate` | `token_file`, `rotated`, `token` (`null` without `--show`) |
| `sla list` / `sla get` | `generated_at`, `board_truncated`, `trails_truncated`, `config`, `alerts[]`, `warnings[]` |
| `events hub …` | `stopped`, `pid`, `reason` (`no-pointer` · `not-running` · `owner-mismatch` is an error · `stopped`) |
| `events tail` / `events follow` / `export watch` (foreground) | NDJSON lines, not this envelope |
| every runtime command | its own streamed output, not this envelope |

The card object itself — every key of `data.task`, its nested actor refs and the relation
between the wire and the markdown card — is [`schema/wire.md`](../schema/wire.md#reading-a-card-as-json).
