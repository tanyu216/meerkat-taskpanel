# The card wire object

> The JSON read, the two card shapes, the task object and the data-reading table. The exported
> markdown fields and record formats are `records.md`.

## Reading a card as JSON

A **collection** answers status and routing; an **item** answers the content and its direct
collections. The two shapes are deliberate: a board polls hundreds of cards and renders none of
their descriptions, while a drawer opens one and wants everything in one request.

`taskctl issue get <ref> --json` answers `{ok:true,data:{…}}` with the members below.
`token_source` rides on `data` for every board-backed command; it says where the token came from
and is not part of the card.

<!-- wire-payload-fields:begin -->
| Member | What it is |
|---|---|
| `task` | The full card object — the 49 fields in the next table. |
| `report_waivers[]` | Every waiver ever recorded, read from the audit trail: `round`, `reason`, `waived_at`, `actor_id`. |
| `attachments[]` | `id`, `task_id`, `comment_id`, `filename`, `content_type`, `size`, `kind`, `created_at`. The bytes are not in the payload. |
| `comments[]` | The comment trail, newest first; `--limit <n>` caps it (default 50, `0` = no cap; HTTP `comment_limit`). |
| `reports[]` | Every delivery report, every round. |
| `relations{}` | The edge graph: `relations`, `children`, `ancestors`, `descendants`, `blocked_by`, `blocks`, `parent_chain` — `relation list`'s payload minus `task_id`. |
| `sessions[]` | The card's conversations. |
<!-- wire-payload-fields:end -->

Each collection is **equal to what its standalone command returns** — there is no second
projection. `activities` deliberately stays its own route: the audit stream is unbounded and no
item payload carries it.

`issue list` answers `data.tasks[]` with the **summary** shape: the item's status and routing,
never its content. `issue candidates` answers a leaner tuple still: `id`, `identifier`, `title`,
`status`, `priority`, `project`, `created`, `sort`, `target`, `meta`, `reason`, `review_of`,
`review_round` (`capabilities.md` §3).

### The summary shape (`issue list`)

A summary is the full object minus `description`, `acceptance` and `evolution`, with the two
meta content seeds (`meta.acceptance`, `meta.acceptance_legacy`) removed and two derived facts
added. Its 48 fields are the full list below without those three; the additions are:

<!-- wire-card-summary-fields:begin -->
| Field | Type | Source |
|---|---|---|
| `acceptance_count` | number | derived — the length of the frozen acceptance baseline, so a queue can say "3 items" without the content |
| `evolution_cadence` | object | derived — `{max_rounds, slice_rounds}`, the evolution brief's cadence, defaults `12`/`12` off an evolution card |
<!-- wire-card-summary-fields:end -->

A summary stays under 4 KiB even for a 64 KiB description, because the description is not on the wire.

### The `task` object

<!-- wire-card-fields:begin -->
| Field | Type | Source |
|---|---|---|
| `id` | string | copied — the internal UUID, not the identifier |
| `identifier` | string | copied — `PROJ-0007`, unique per project |
| `project_id` | string | copied |
| `title` | string | copied |
| `description` | string | copied — opaque markdown; the export writes it under `## Background` |
| `status` | string | copied — the eight lifecycle words |
| `priority` | string | copied — `low` · `medium` · `high` · `urgent` |
| `kind` | string | copied — `task` · `epic` · `review` · `evolution`; a review row carries `review` with its marker, an evolution is a container with a brief (ADR 0027) |
| `sort_order` | number | copied — the repository's stored order key (always `0` in practice) |
| `assignee_id` | string \| null | copied |
| `assignee_kind` | string \| null | copied — the kind recorded with the reference |
| `reporter_id` | string \| null | copied |
| `reporter_kind` | string \| null | copied |
| `agent_session` | string \| null | copied — legacy session id |
| `thread_id` | string \| null | copied — legacy thread id |
| `thread_source` | string \| null | copied — legacy thread source |
| `claimed_by` | string \| null | copied — the claim holder's actor **id** |
| `claimed_kind` | string \| null | copied |
| `claimed_at` | string \| null | copied |
| `heartbeat_at` | string \| null | copied |
| `blocked_at` | string \| null | copied |
| `status_changed_at` | string | copied |
| `archived_at` | string \| null | copied |
| `source_path` | string \| null | copied — import provenance |
| `report_latest_id` | number \| null | copied |
| `delivery_round` | number | copied |
| `version` | number | copied — the CAS value a write sends back as `--if-version` |
| `created_at` | string | copied |
| `updated_at` | string | copied |
| `awaiting_reason` | string \| null | copied — `E1`–`E5` while `awaiting` |
| `blocked_reason` | string \| null | copied — one of the eight literals |
| `review_of_id` | string \| null | copied — the audited card's UUID; structural authority |
| `review_round` | number \| null | copied — the audited delivery round; `null` = legacy round-agnostic |
| `labels` | string[] | derived — always an array |
| `meta` | object | derived — always an object; carries `target`, the loop's hold marker `loop_hold_code` (`DISPATCH_REJECT_REASON`; `loop_hold_at` dates it; audit after a human release), and a team's own keys |
| `role` | string | derived — `task` · `epic` · `review` · `evolution`; equals the stored `kind` for a current row, and a legacy `meta.review_of`-only row whose mirror cannot be resolved still reads `review` while `kind` stays `task` |
| `evolution` | object | derived — always an object. On an `evolution` card the brief (`goal`, `criteria[]`, `evaluation{}` keyed by criterion text, `slice_rounds`, `max_rounds`), plus `frozen_by`/`frozen_at` once a person has frozen the criteria; an intake draft in `backlog` carries neither until then. `{}` on every other kind (ADR 0027) |
| `review_of` | string \| null | derived — the audited card's **identifier** |
| `review_target` | object \| null | derived — the audited card row `{id, identifier, title, status}` |
| `acceptance` | string[] | derived — the **frozen baseline**, the delivery contract |
| `acceptance_revision` | number | derived — the baseline's revision (the prune's CAS) |
| `acceptance_mode` | string | derived — `off` · `auto` · `human` |
| `acceptance_ready` | boolean | derived — would a human's `in_review → done` pass the board's close gates now (the move's own review and children predicates; `false` outside `in_review` and on a review card) |
| `assignee` | object \| null | derived — `{id, display_name, kind}` |
| `reporter` | object \| null | derived — `{id, display_name, kind}` |
| `claimed_by_actor` | object \| null | derived — `{id, display_name, kind}` beside `claimed_by` |
| `report_waiver` | object \| null | derived — the newest waiver as `{round, reason, waived_at}` |
| `parent_id` | string \| null | derived — the parent's **UUID**; the edge is a relation, not a column |
| `subtask_total` | number | derived — non-archived direct children |
| `subtask_done` | number | derived — of those, `done` |
| `subtask_canceled` | number | derived — of those, `canceled` |
| `live_session` | boolean | derived — the card's conversation is running **now**: an `agent_sessions` row with `status='running'`, a non-null recorded pid, and that pid still the process the row was registered for — the live pid's start token matches `meta.pid_start` (a missing token degrades to the pid-only answer; a reused pid is `false`). A claim or heartbeat alone is `false` |
| `stall` | object \| null | derived — the loop's active stall record: `{reason, since, next_action, paths}` (plus optional `blockers: [{ref, status}]` for `dependency_stall`) projected from `meta.stall` (a compact JSON string the patrol writes). `null` while the card is making progress; an absent, empty (the recovery clear) or malformed marker reads `null`. `reason` is the closed vocabulary in `foundation/stall-watch.mjs`: the landing/review/question holds, `dependency_stall`, one `blocked_<literal>` per board blocked class, and `unknown_stall` |
<!-- wire-card-fields:end -->

Six things this table is easy to get wrong about:

- **`id` is not the identifier.** `id` is a UUID; `identifier` is `PROJ-0007`. The export's
  `id` key is the identifier — the two shapes use the word differently.
- **`parent_id` is a UUID, and parenthood lives in relations.** The export writes `parent` as
  the parent's identifier. Read children, ancestors and blockers from `issue get`'s
  `data.relations`, or with `relation list`.
- **The actor fields come in pairs.** `assignee` / `reporter` / `claimed_by_actor` are refs
  (`{id, display_name, kind}`); `assignee_id` / `reporter_id` / `claimed_by` are ids.
- **`acceptance[]` is the contract; `meta.acceptance` is only its seed.** A card whose snapshot
  was never seeded may still show the seed, but the gate and the report read `acceptance[]`.
- **One waiver, two shapes.** `report_waiver` is the newest waiver on the row;
  `report_waivers[]` is the whole history from the audit trail.
- **`live_session` is not a status.** It is derived from the card's own
  `agent_sessions` rows through one predicate: `running` **and** a non-null pid
  **and** the live process's start token matching the one recorded at
  registration (`meta.pid_start`; a missing token degrades to pid-only). A claim
  with no session, a closed session, a dead pid or a reused pid reads `false`.
  It never replaces `status`, `claimed_by` or `heartbeat_at`.

### A session row's delivery receipt

Each session row's `telemetry` carries the **dispatch receipt** (TP-0589): one row per skill the
conversation brought, the content hash pinned at delivery time.

| Member | What it is |
|---|---|
| `telemetry.skills[].hash` | The skill dir's `skillFingerprint` sha256, taken **when the skill entered the context**; `null` when none could be taken (a path outside the catalog, a vanished dir). |
| `telemetry.delivery_receipt[]` | The tri-state list derived from `skills[]` plus the lane's role skill, sorted by name; each row is `{name, hash, delivery}`. |
| `…delivery` | `delivered` — observed and fingerprinted · `not_verified` — observed, no hash · `not_delivered` — the lane's role skill, expected every dispatch, never observed. |

Derived at the wire boundary — the stored row keeps facts only, so a row cannot claim a delivery
that did not happen. The hash is the same number the origin ledger (`taskctl skill`) records,
which is what makes "this run delivered the recorded skill" checkable.

### Reading a card's data

| You need | Read |
|---|---|
| the acceptance criteria | `data.task.acceptance[]` — never `meta.acceptance` |
| how many acceptance items a list row holds | `data.tasks[].acceptance_count` |
| the description | `data.task.description` |
| the blockers and children | `issue get` → `data.relations.blocked_by[]` / `.children[]`, or `relation list` |
| the delivery evidence | `issue get` → `data.reports[]`, or `report list <ref>` |
| the discussion and decisions | `issue get` → `data.comments[]` (newest first, capped by `--limit`), or `comment list <ref>` |
| who worked on it | `issue get` → `data.sessions[]`, or `session list <ref>` |
| the `--if-version` a write needs | `data.task.version` |

`REVIEW_AUTHOR_MISMATCH` (409): review-card agent report ≠ `assignee_id` (`human` exempt; `expected`/`received`).
