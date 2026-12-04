# taskctl — cards, delivery and review

> The prose behind the command index in `../cli.md`: the issue group, create, claiming,
> promotion, comments, relations, attachments, reports, export, editing, the delivery gate,
> awaiting/blocked and review-card fields. The frozen flag table is `../cli.md`; this page's
> table names each command and what it does, not its flags.

### `issue`

> The status model — every status, transition and guard — is in
> [`lifecycle/transitions.md`](../lifecycle/transitions.md). This section is the command surface.

| Command | Purpose |
|---|---|
| `issue create` | Create a card. Synopsis and flag semantics: [below](#issue-create). |
| `issue list …` | List cards. Archived cards are hidden unless `--include-archived` is set. The order is always the assignee weight order (below); there is no sort flag. `--review-of <ref>` returns the **review cards of** that card — not the card itself — across every round (`review_round` is on each returned card, so a caller selecting the current round filters on it). It combines with the other filters and is read-only. An unknown ref is `NOT_FOUND`; an identifier that exists in two projects is `VALIDATION_FAILED`. **The further filters are all pushed into SQL** (they hold under `--limit`): `--parent` = that card's children; `--kind` = `task\|epic\|review\|evolution`, the stored type read literally — `review` returns only review cards, `evolution` only the container kind (an unknown kind is `VALIDATION_FAILED`); `--label` repeats and every label must be present, matched against the card's **exact display name** (no normalisation, no `labels` registry); `--target` compares `meta.target` as text; `--meta k=v` repeats, every pair must hold, and the key must match `[A-Za-z0-9_.-]+`; `--assignee` resolves a free-text name through the dictionary (an unknown name matches **nothing**, not everything) and is refused together with `--assignee-id`. `--active` keeps only the non-terminal half; `--identifier <ref>` (repeatable) is one batched read of refs a caller already holds; `--counts` adds `data.counts` over the whole scoped set (`--limit 0` = aggregate only). `--json` always carries `total`/`active_total` beside `tasks`. Each row is the **summary** shape: identity, `title`, status/priority/kind/labels, actors and timestamps, `awaiting`/`blocked`/review/parent/delivery/version/stall, `acceptance_mode`/`acceptance_revision`/`acceptance_ready`, `report_waiver`, `acceptance_count` and `evolution_cadence` — never `description`, `acceptance[]` or `evolution`, and `meta` without its two acceptance seeds. Render a row's title from `title`; read a row's content with `issue get`. The human table prints identifier, **title**, status, priority, assignee and reporter. |
| `issue candidates …` | The claim read: `todo` cards that are auto-claimable (not an `epic`), every `depends_on` predecessor `done` (a `canceled` one also withholds). `--stale` adds the recovery pool (holder after 30 min; the assignee past 6 h; anyone else only with the audited override); `--include-unassigned` adds the public pool. Each row carries the card's route — `assignee` (dictionary display name, `null` when unassigned), `assignee_id`, `assignee_kind` — so a consumer claims as the assignee rather than as the scanner. Read-only; no `--limit`. |
| `issue get …` | One card and everything directly attached to it, in one read: `data.task` (the full object), `report_waivers[]`, `attachments[]` (`id`, `filename`, `content_type`, `size`, `kind`, `created_at`, `comment_id`), `comments[]` (newest first; `--limit <n>` caps it, default **50**, `0` = no cap (a negative or non-integer value is `VALIDATION_FAILED`); HTTP `comment_limit`), `reports[]` (every round), `relations{relations,children,ancestors,descendants,blocked_by,blocks,parent_chain}` (`relation list`'s payload minus `task_id`) and `sessions[]`. Each collection is exactly what its standalone command returns. `activities` is **not** in the payload — it keeps its own route. The human view prints identifier, title, status, priority, kind, labels, assignee, reporter, claimed_by, heartbeat_at, delivery_round, acceptance_mode, review_of (the reviewed card's identifier), review_round, parent, awaiting_reason, acceptance_revision, the numbered acceptance snapshot (`none (vacuous)` when empty), the evolution brief on an `evolution` card, meta as JSON, the description and version, then a waiver row, an attachment table and the collection counts. `--json` carries the same fields, plus `acceptance_ready` (a boolean: the board's own `in_review → done` judgement for a person, `true` only when that close would pass the current-round review and terminal-children gates): `acceptance[]` is the **frozen baseline**; `meta.acceptance` is only its seed; `evolution` is the brief (`{}` off an evolution card); `role` is the readable word and `kind` the stored type (`task\|epic\|review\|evolution`). The one divergence is a legacy `meta.review_of`-only row whose mirror cannot be resolved: it keeps `kind=task` (the documented read-only exception) while `role` still reads `review`. `--include` no longer exists: an unknown flag is a usage error (exit 5). |
| `issue update …` | Patch. `--status` is refused here on purpose. `--kind` moves only between `task` and `epic` (an evolution's kind is create-only). On an evolution, `--goal`/`--criterion-command`/`--evolution-max-rounds` are **human-only**; `--criterion` appends to both the brief and the baseline (≤ 128) and a non-human may use it only as the **Director**'s append (1..3 criteria per update; any other agent's is `VALIDATION_FAILED` with `details.field = criterion`), `--criterion-command "<criterion>=<command>"` freezes one criterion's evaluation command (the first `=` splits; the command is stored verbatim and the reviewer runs it in the project directory), and the evaluation is locked while the card is `in_review` or terminal, and `--evolution-max-rounds` (`1..64`, the hard bound) is the escalation path that raises the safety cap after the freeze; `--evolution-slice-rounds` (`1..12`) is an agent-writable cadence. `--evolution-freeze` stamps `frozen_by`/`frozen_at` on a backlog draft: a person may do it directly, and a director may do it only after a human `confirm` follows the `confirm_request`; the card still needs a separate `issue move … todo`. `--acceptance` **appends** to the frozen baseline (`tasks.acceptance_json`) and is idempotent by criterion text; it cannot remove it. `--drop-acceptance` is **human-only**, needs `--reason` (≥ 8 characters) and the current `--acceptance-revision`; both are audited. `--acceptance-mode` is the single acceptance decision (`off` = no review/direct done, `auto` = independent review then the loop closes on APPROVE, `human` = human-only close after the review finishes); an agent may only tighten `off → auto|human`, and leaving `auto` needs `--reason` and no open current-round review card. The complete edit sequence (append acceptance, replace description, human prune) is [`../scenarios/edit.md`](../scenarios/edit.md). `--if-version` is forwarded and guards the **whole** update: a stale version refuses the write with `VERSION_CONFLICT` before any change, including an acceptance append. |
| `issue move …` | Move, subject to the delivery gate. `todo → in_progress` is a **claim**; a move to `done` is an **acceptance** and requires a current-round report that covers every frozen acceptance criterion — for an **epic**, a current-round rollup (`ROLLUP_REQUIRED` / `ROLLUP_STALE`). `done`/`canceled → todo` is the audited **reopen** and needs `--reason` (prefer `issue reopen`). `--awaiting-reason` is required for `awaiting`; an agent entering `awaiting` must also supply `--question` (or already have an unanswered `question` comment). `--blocked-reason` is optional. |
| `issue reopen …` | **Reopen a `done`/`canceled` card to `todo`.** Audited: the reason is required (≥ 8 characters) and recorded as `task_reopened`. Starts a new delivery round, clears the archive and releases the idem key. A review card is refused — reopen the original; the loop issues the next round's review. |
| `issue claim …` | **Claim, re-claim or take over.** On `todo` it behaves like `move … in_progress`; on `in_progress` it is the only recovery path. The holder may re-claim after 10 min; past 6 h the card's **assignee** re-claims it, while any other actor needs `--allow-steal --reason` (the audited override, also a `change` comment). A fresh claim by another actor is `EXECUTION_ACTIVE`. `--check-blockers` is opt-in: the board re-reads the card's `blocks` predecessors and refuses with `BLOCKED_BY_PREDECESSOR` (details carry the open predecessors) when one is not `done`. Claim does **not** re-check by default — the poll (`issue candidates`) already withholds blocked cards, and `issue move … in_progress` remains the caller's own responsibility. |
| `issue heartbeat …` | Pulse a claim you hold. Refreshes `heartbeat_at` and nothing else; holder only; `in_progress` only; takes no flags of its own. |
| `issue wait …` | The worker's bounded in-turn hold after it writes an agent `question`. Reads the card and the trail after the question every `--interval` (default 2000 ms); it never claims, moves or comments. `answered` (exit 0) **only** when the card was **released** (`todo`, or a status change after the question, including a released-then-reclaimed card); a `note` — the Director's or the worker's own — does not end the hold, because the settle is the release, not the author. `answer` still carries the bounded newer trail. `escalated` (exit 6) when the card is `awaiting`: park; a human answer resumes the session by id. `moved` (exit 6) when the card left the work states or another actor owns the claim. `timeout` (exit 6) after `--timeout` (default 110000, max 540000): re-invoke once when the runtime allows it, then park; the loop resumes the session when the release lands. `error` (exit 1) after three unreadable reads. While waiting it pulses the caller's own heartbeat every `--heartbeat` seconds (default 240; `0` disables) so the claim stays fresh. A non-zero exit is a **result**, not a failure: read `outcome` from `--json`. |
| `issue assign …` | Assign or reassign. `--assignee-kind` writes the card's new **assignment snapshot** under the same derivation as `issue create` (the catalog role's single `installed_on` platform, else `agent`); a reassignment overwrites the old snapshot and the audit trail keeps the value it replaced. The structural spelling is a reassignment too: `--assignee-id` / `--reporter-id` write a stated `--assignee-kind` / `--reporter-kind` beside the id, and with none stated record `agent` (reporter: `human`) instead of leaving the previous value. `--if-version` is forwarded and refuses a stale write with `VERSION_CONFLICT`. |
| `issue archive …` | Archive finished work (done/canceled; 7-day window by default). |
| `issue meta …` | Merge metadata keys into a card, leaving other keys and their value types intact. The read-modify-write form: `--if-version` is forwarded and refuses a stale merge with `VERSION_CONFLICT`; without it, the version the command read guards the merge. |
| `issue deliver …` | **Write the report and move, in one transaction.** The default destination is `in_review`; `--to done` is the `off` card's **direct acceptance** (any other `--to`, and a waiver with `--to done`, are usage errors). The two report forms are mutually exclusive. On an **epic** the report is its rollup: it must name every live child by `ref` (`ROLLUP_STALE` otherwise) and is stored with `is_rollup = 1`; `--no-report` is refused for an epic (`ROLLUP_REQUIRED`). |
| `issue reconcile …` | Without `--workflow`: replay the epic rules over every non-terminal container. With it: return the board's workflow plan (see below). `--dry-run` writes nothing. `--assignee` is the review card's assignee (the role catalog's `default_reviewer`, normally `Reviewer`); `--reviewer` is a deprecated alias. `--rework-max-rounds` bounds the review rejections before a loop hold. `--evolution-slice-rounds` / `--evolution-max-rounds` carry the loop's evolution defaults to the planner for a card whose brief froze neither. Idempotent. |

#### `issue create`

```bash
taskctl issue create --project <id> --title <t> [flags]
```

| Flag | Meaning |
|---|---|
| `--project …` | **Required.** The project that issues the card; the card is numbered with that project's identifier prefix (declared or id-derived). |
| `--title …` | **Required.** The one-line summary. |
| `--acceptance-mode off\|auto\|human` | The card's acceptance decision. **Defaults:** a product planning or design card is `off`; every other card is `auto` when the mode is omitted. `off`: no review; the deliverer may close it directly (`in_progress → done`). `auto`: an independent review card must APPROVE before the loop closes it. `human`: a human closes it after the current-round review finishes; pass it only where a declared rule names it — the human's instruction, the project's `docs/agents/create-card.md`, or an epic graph's mode column. A review card is always `off`. |
| `--acceptance …` | One acceptance item; repeat for each. |
| `--assignee <text>` / `--assignee-id <id>` / `--assignee-kind <platform\|human>` | Route the card. `--assignee-id` bypasses the dictionary. When the local role catalog is non-empty, `--assignee` must name a role in it (see [`role`](#role)); `--force-create` is the documented escape. `--assignee-kind` is the **assignment snapshot** (ADR 0041): omit it and the CLI writes the catalog role's `installed_on` platform when it names exactly one; several platforms, no catalog, or an id instead of a name write `agent` (the honest "platform not recorded"). An explicit value always wins. |
| `--reporter <text>` / `--reporter-id <id>` / `--reporter-kind <platform\|human>` | Set the reporter. A reporter named by id with no `--reporter-kind` records `human`. |
| `--description-file <path\|->` | Markdown from a file (`-` is stdin); an empty file clears it. |
| `--priority …` | Urgency; a card with none reads as `medium`. |
| `--kind task\|epic\|review\|evolution` | The card's stored type; default `task`. `review` needs `--review-of` (a markerless `review` is `VALIDATION_FAILED`); `evolution` (ADR 0027) is a container with a frozen brief and needs `--goal` and at least one `--criterion`, and its kind never changes. |
| `--goal <text>` / `--criterion <text>` / `--criterion-command <text>=<cmd>` / `--max-rounds <n>` | An evolution's human-only create fields: the goal, the criteria (repeatable, ≤ 128, also written to the acceptance baseline), an optional evaluation command per criterion (`"criterion=command"`, repeatable; stored verbatim and run by the reviewer) and the safety cap (`1..64`, default `12`). An agent supplying any is `VALIDATION_FAILED` — except the **intake draft** shape: an agent may create `--kind evolution --status backlog --meta intake_request=<id>` with the person's own `--goal`/`--criterion` and no `--max-rounds`; the draft carries no `frozen_by`/`frozen_at` and cannot leave `backlog` until a person confirms. |
| `--label <l>` / `--meta k=v` | Repeatable labels and metadata. |
| `--target …` | An opaque per-card value; it is not a directory. |
| `--parent …` | Fills the idempotency key's source slot; it **links nothing** — use `relation add --type parent`. |
| `--status …` | Initial status; see [`lifecycle/transitions.md` §8](../lifecycle/transitions.md#8-creating-a-card-in-a-status). |
| `--idem …` | Creation idempotency key; a match returns the existing card, keeping its acceptance mode. |
| `--allow-dup` / `--force-create` | Skip the duplicate guard / the fuzzy dictionary step. On `issue create` and `issue assign`, `--force-create` also admits an assignee outside the local role catalog — use it only on an explicit human instruction. |
| `--review-of …` | Create a review card for that original and round. |

**Routing is the handoff.** In a team project `--assignee` is part of the create, not a later
step: the supervisor scans **the role skills it discovers** — installation location is the
routing — so a card assigned to a name nobody scans is never claimed. Read `taskctl role list
--json` first and pick a worker-lane role from `roles[].agent`, using `title`/`summary`/`shapes`
to choose. Pass that one accountable role (`--assignee <role>`) in the same call; do **not**
state `--assignee-kind` on a role — the CLI writes the platform the catalog records for a
role installed on exactly one, and `agent` when it cannot know (ADR 0041). An unassigned card
is claimed as `Worker`, or routed by `meerkat-director`; never
invent a role name. With no catalog yet (the supervisor has not run), the range is open and
the same rule applies: name a discovered role. A reviewer-lane role is never routed an
ordinary card; a person is named with `--assignee-kind human`.

### The weight order (every task list)

`issue list` and `issue candidates` are **always weight-ordered**: a hard **tier** (can I move
this card at all?), then a weighted score (priority, time in status, age, SLA pressure, how
many cards this unblocks), then a deterministic tie-break ending on the identifier. A tier is
never traded against a score. There is no sort flag — the order is not optional. Inside
`issue candidates` the claimability bucket stays the first key; the weight order only refines
within a bucket. `--order-debug` adds
`{id, identifier, order, tier, tier_name, score, factors}` to reconcile a rank by hand; the
projection is opt-in and does not change the order.

### Claiming: only the assignee may claim

`issue move <ref> in_progress` on a `todo` card takes the execution lock
(`claimed_by` / `claimed_at` / `heartbeat_at`). The **assignee** is who the card is routed to;
the **claimer** is who is doing it now.

- **Unassigned** cards are an open pool: any actor may claim them.
- An **`epic`** can never be claimed (`not_claimable`); `backlog` is not claimable either.
- A card routed to somebody else is refused on the first claim with `not_assignee`.
  `--allow-steal --reason "<why>"` (reason ≥ 8 characters) is the audited override, valid on
  that first claim only; it records a `task_claimed` activity and a `kind: change` comment.

The holder may re-claim after **10 minutes**. Past **6 hours** the claim has rotted but the
route has not: the card's **assignee** re-claims it as an audited takeover, while any other
actor needs `--allow-steal --reason`. The full threshold table, including the 30-minute stale
pool, is in [`lifecycle/claims.md` §5](../lifecycle/claims.md#5-claims-and-heartbeats).

A **rework** (`in_review`/`blocked → in_progress`) is not a claim: it keeps the existing
executor and their lock. The claim is held in `in_progress`, `awaiting`, `in_review` and
`blocked`, and released by the write that moves the card to `todo`, `backlog`, `done` or
`canceled`. The board runs **no background pulse**; keeping it fresh is the holder's job.

### Promoting an existing card to an epic

`kind` is patchable between `task` and `epic` (an evolution is create-only); the web UI's task
face files an intake request, and its evolution face creates an evolution card:

```bash
taskctl issue update PROJ-0007 --kind epic
taskctl relation add PROJ-0007 --type parent --target PROJ-0008
```

Only a **container** may be a parent: `epic → task|epic|evolution` and `evolution → task`
(`VALIDATION_FAILED`, `details.field: kind`; a task already under an evolution cannot become an
epic). Neither end may be a review card (`details.field: source|target`), even with `--force`.
`todo → in_review` is the container's own edge. The promotion is an ordinary patch — status,
claim, heartbeat and delivery round stay put — and leaves no comment, so write the split down
yourself. A container with children cannot be downgraded. The board starts and closes the container; see
[`lifecycle/containers.md`](../lifecycle/containers.md#6-containers).

## The delivery gate

A refusal looks like this:

```console
$ taskctl issue move PROJ-0007 in_review
REPORT_REQUIRED: cannot move PROJ-0007 to in_review: no report for delivery round 1 (rounds on file: none)
try: taskctl issue deliver PROJ-0007 --report-file -
  or: taskctl issue move PROJ-0007 in_review --no-report --reason "<why this is audited>"
```

`issue deliver` writes the report and performs the move atomically; `report template` prints a
report `deliver` accepts without editing. The second line is the **audited waiver** (reason
≥ 8 characters, stamped on the task row and recorded as a `report_waived` activity). The gate
rule and the round table:
[`lifecycle/delivery.md` §4](../lifecycle/delivery.md#4-the-delivery-gate-and-the-delivery-round).

On an **`agent`** card each `met` item's `note` must cite an anchor from the report's own
`evidence[]`, written `evidence[n]` (1-based). The template seeds the note with
`evidence[1]`, so filling it in is "say what you saw". A `met` with no reference
(`no_anchor`) or one past the end of the list (`dangling_anchor`) is
`ACCEPTANCE_INCOMPLETE` with `details.unsupported`; an empty evidence list makes every
reference dangle. An `off` or `human` card is not held to this rule. An APPROVE on a review
card additionally needs a `{kind: "command", cmd, exit_code}` anchor — the reviewer runs the
checks it records.

The same rule bites **at delivery**: `issue deliver` refuses an anchored-`met` violation the
way `done` would (`ACCEPTANCE_INCOMPLETE`, `details.source = "delivery"`), because a report is
bound to its round and cannot be amended afterwards. Fix the note — or report the item as
`not_met`/`partial` — and deliver again; nothing is written on a refusal.

## The `awaiting` state — asking a human a question

A card that needs an answer from a person is **`awaiting`**, not `blocked` and not a chat
message. It is an overlay on a running card: entering or leaving it does not start a delivery
round.

`in_progress → awaiting` is the **only** entry, and it must name the question class:

```bash
taskctl issue move PROJ-0007 awaiting --awaiting-reason E3
```

| Code | The question is about |
|---|---|
| `E1` | business strategy / scope |
| `E2` | the acceptance baseline |
| `E3` | design / aesthetic direction |
| `E4` | security / data safety |
| `E5` | technical architecture and the implementation approach |

Without the flag the CLI refuses as a usage error (exit 5); the service refuses an unusable
value with `VALIDATION_FAILED` (`details.field` = `awaiting_reason`). The reason is stamped on
the card while it is `awaiting` and cleared on exit. An agent must also ask the question
(`--question`, or an already-unanswered `question` comment) — `QUESTION_REQUIRED` otherwise.
Read the set with `issue list --status awaiting`; the web board's **waiting** view is the same
set. Entry, exits and the resume rule: [`lifecycle/transitions.md` §1](../lifecycle/transitions.md#1-the-vocabulary).

## The `blocked` state — what the card is waiting for

`blocked` is the other stop: the card cannot proceed, but nobody has been asked a question.
`--blocked-reason` says **what** it waits for so a reader need not open the comment trail.

```bash
taskctl issue move PROJ-0007 blocked --blocked-reason dependency
```

Unlike `--awaiting-reason` it is **optional**; an unset value reads as `clarify`. The value is
one of eight literals — `clarify`, `decision`, `dependency`, `out_of_bounds`, `defect`,
`external`, `resource`, `unknown` — trimmed, never free text (`VALIDATION_FAILED` otherwise).
`unknown` is not the spelling of "no reason": it is a writer saying there is a block they
cannot classify. The reason is stamped while `blocked` and cleared on exit; the card's
`task_moved` activity keeps it afterwards. The table and import rules are in
[`schema/blocked-reason.md`](../schema/blocked-reason.md#blocked_reason--what-a-blocked-card-is-waiting-for).

## Review cards — the declared fields

A review card names the original it audits through the **declared** create fields:

```bash
taskctl issue create --project PROJ --title "Review PROJ-0007" \
  --assignee <reviewer> --label review \
  --review-of PROJ-0007 --review-round 1 --meta flow=B
```

No `--assignee-kind`: the reviewer card's kind is derived from the reviewer role's catalog
record like any other assignment (ADR 0041).

`--review-of` takes an identifier or an id; `--review-round` is a positive integer and requires
`--review-of`. When given, `--review-round` must equal the original's **current**
`delivery_round`; omit it only for a legacy round-agnostic review. The board resolves both,
stores `review_of_id` / `review_round`, and mirrors `meta.review_of` / `meta.review_round`
itself. One review card per `(original, delivery round)`; the loop's idempotency key is
`loop-review|<ref>|r<round>`.

Four creation invariants (`VALIDATION_FAILED`): `review_of` must name a card that is
`in_review` (deliver the original first); `review_of` may not name another review card;
`review_round` may not be stale or future; and a review card is `kind=review` (the marker
forces it; an epic cannot be claimed, so an epic review card would never be woken). A review card in `in_review`
is canceled in one move: `in_review → canceled` (TP-0125). Detection and the two-round model:
[`review.md`](../lifecycle/review.md).
