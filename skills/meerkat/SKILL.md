---
name: meerkat
description: Use this skill when an agent must operate a Meerkat TaskPanel card through the local `taskctl` kanban — claim, heartbeat, comment, answer an on-card question, read or re-export the brief (`card.md`), create or split cards (uploading a plan, spec or reference file as an attachment), link relations, move status, deliver with a report, review, accept or reopen, and export the board as markdown. Trigger on Meerkat, taskpanel, taskctl, the task board, a task card, `card.md`, card file, `export md`, re-export, brief, deliver, heartbeat, acceptance, review, or an awaiting question; on a supervisor handoff or role workflow that only says read the brief or deliver the card. A human asking in a live session about progress, waiting questions, acceptance or board health is the `meerkat-chat` console's, not this mechanics contract. Works the same on any agent runtime — Claude, Codex and pi are all covered.
---

# Meerkat TaskPanel

A local-first task board for AI Agent teams, driven through `taskctl`. This page is the
**universal contract**; scheduling is the supervisor's and `meerkat-director` decides the rest.
`src/…` and `docs/…` name the source repository. Three layers: this page, a scenario page per
operation (Start here), the deep authorities (Deep references).

## Start here

| Card | Read |
|---|---|
| create or split a card | [create.md](references/scenarios/create.md) |
| claim and deliver | [execute.md](references/scenarios/execute.md) |
| change requirements | [edit.md](references/scenarios/edit.md) |
| review a delivered card | [review.md](references/scenarios/review.md) |
| waiting or blocked | [wait.md](references/scenarios/wait.md) |
| project dir, worktree, brief | [setup.md](references/scenarios/setup.md) |
| read-only lookup | [execute.md#finding](references/scenarios/execute.md#finding-the-data-you-need) |

A **selector, not a reading list**: open the page before writing.

## Running the CLI

```bash
node scripts/run.mjs --help          # the launcher
taskctl --help                       # when the shim is on PATH
```

`--actor-kind` is required except on `--help`, `--version`, `board` and `project map`; a human
writes `--as-human`. Flags, config, exit codes:
[core.md](references/cli/core.md#configuration-env), [cli.md](references/cli.md#global-options).

## Reading a refusal

Every call returns `{ok:true,data}` or `{ok:false,error}`. Read a refusal in this order:
`error.code` (the stable branch point) → `error.hint.command` / `error.hint.fix` /
`error.hint.alternative` → `error.details` → the prose `error.message` last; never parse it.

Retry only `VERSION_CONFLICT` (re-read once, fresh `--if-version`) and `DB_BUSY`
(`Retry-After`); everything else means "change the request". An omission is not permission.
[refusals.md](references/lifecycle/refusals.md#10-what-is-enforced-and-what-is-practice).

## The card's life

Seven stages plus `awaiting`; `done`/`canceled` are terminal. Attempt the move and read the
refusal; never cancel a card (especially a container) to close it.
[transitions.md](references/lifecycle/transitions.md#2-the-whitelist).

## Creating a card

`issue create` lands in `todo` and fixes kind and acceptance mode before any item.
[create.md](references/scenarios/create.md).

## Stage markers

A producer card sets `meta.stage_handoff=required` and puts a `## Handoff` block in its
**current-round report**; a defect follow-up stands on its own. The reviewer's gate
is `meta.review_gate`, via `issue meta --if-version`:
[execute.md#stage](references/scenarios/execute.md#stage-markers).

## The language of a card

A card's own body sets its language. Its comment, question, report (`conclusion`, `leftovers`),
acceptance item and `note` follow the card's language, not the session's. The conversation is
not the authority; English is not the default.

1. **Writing on a card** — read its title and description; a mixed body takes the dominant one.
2. **Creating one** (no body yet) — the first writer: the human here, then recent project
   cards, then `README.md`/`CLAUDE.md`/`GLOSSARY.md`; English only with no signal.
3. **Replying to a human** mirrors their language; it is not card text.

**Never translated:** identifiers, command lines, flags, error codes, status literals
(`in_progress`, `E2`), field names, paths, code, logs, a quoted sentence. A review card's first
line stays exactly `VERDICT: APPROVE` or `VERDICT: REJECT`.

**Write it plainly.** A comment, question or report is read by a person: everyday words, naming
the thing, not board shorthand (claim, heartbeat, round, baseline, gate, rollup, waiver). A
question especially matters most: the human can only answer what they understand.

**A frozen acceptance item is a matching key, not prose.** Each report entry's `text` repeats it
character for character; `note`, `conclusion` and `leftovers` stay in the card's language, and
another author's or frozen text stays as it is. Prose fields are Markdown, the item's `text`
plain ([files.md](references/cli/files.md)).

## Claim one card, deliver it, stop

Claim exactly one (`issue candidates`, `issue move <ref> in_progress`), work it, deliver
(`issue deliver --report-file -`), then **stop**: acceptance is another's act; another's card
or a `backlog` one is not yours. [execute.md](references/scenarios/execute.md).

### The acceptance list is the contract

`issue get <ref> --json` carries `acceptance[]`, the **frozen** snapshot the gate reads;
`meta.acceptance` is only the seed.

- **Non-empty** — work to it; append (`issue update <ref> --acceptance "…"`) outside
  `in_review`/terminal, never replace or remove (human-only). Both it and
  `--drop-acceptance` refuse `ACCEPTANCE_LOCKED` in review: rework first. **Empty but seeded** —
  append; the next round freezes it.
- **All empty** — derive **1–6** concrete, externally checkable items (never pad) only when the
  handoff or the `meerkat-director` pre-authorized it, persist with
  `--meta acceptance_derived=yes` and a `note`; otherwise ask with an agent `question` and
  **hold** with `issue wait` (card `in_progress`). Never on an **epic** or a **review card**.
- **The report covers the snapshot**: every item by text; `met`/`not_applicable` (with a note)
  passes, `partial`/`not_met` and any unfinished item block.

## Review cards (flow B)

A review card carries `review_of_id` / `review_round`; the `review` label is a discovery aid,
never the predicate. A dispatched one is already claimed by the loop: heartbeat, do not
re-claim, deliver a report whose first line is exactly `VERDICT: APPROVE` or
`VERDICT: REJECT`, and move neither card.
[review.md](references/scenarios/review.md), [lifecycle/review.md](references/lifecycle/review.md).

## Coordinating with other agents

Never force a conflict (*Reading a refusal*). Stamp every write with `--actor-kind <kind>
--session-id <id>` ([identity](references/scenarios/setup.md#session-identity)). `issue meta
--if-version` for machine keys; `issue update --meta` sends no CAS.
[execute.md#coordination](references/scenarios/execute.md#coordinating-with-other-agents).

## Reading discipline

1. **Read takes a file.** No directory is readable; never guess a filename.
2. **A flag comes from the command.** `taskctl <cmd> --help`; `cli.md` is prose.
3. **Read once, never re-read.** Only a scenario's `read-next` sections.
4. **These do not exist.** No `references/scenarios/epic.md` (start at
   `references/scenarios/create.md`); no review protocol (the `reviewer` skill's); a project
   policy is `<project>/docs/agents/decision-policy.md`.

## Deep references

- `references/lifecycle/transitions.md` — status, whitelist
- `references/lifecycle/delivery.md` — gate, baseline
- `references/lifecycle/claims.md` — claims
- `references/lifecycle/containers.md` — rollup
- `references/lifecycle/acceptance.md` — modes
- `references/lifecycle/refusals.md` — codes
- `references/lifecycle/workflow.md` — plan
- `references/lifecycle/review.md` — verdict
- `references/cli.md` — command index
- `references/cli/core.md`, `references/cli/issue.md`, `references/cli/files.md`,
  `references/cli/ops.md` — cli pages
- `references/schema/wire.md` — wire object
- `references/schema/records.md` — records
- `references/schema/identifiers.md` — syntax
- `references/schema/blocked-reason.md` — reasons
- `references/projects-json.md` — project map
- `references/capabilities.md` — bindings
