---
name: meerkat
description: Use this skill when an agent must operate a Meerkat TaskPanel card through the local `taskctl` kanban — claim, heartbeat, comment, answer an on-card question, read or re-export the brief (`card.md`), create or split cards (uploading a plan, spec or reference file as an attachment), link relations, move status, deliver with a report, review, accept or reopen, and export the board as markdown. Trigger on Meerkat, taskpanel, taskctl, the task board, a task card, `card.md`, card file, `export md`, re-export, brief, deliver, heartbeat, acceptance, review, or an awaiting question; on a supervisor handoff or role workflow that only says read the brief or deliver the card. A human asking in a live session about progress, waiting questions, acceptance or board health is the `meerkat-chat` console's, not this mechanics contract. Works the same on any agent runtime — Claude, Codex and pi are all covered.
---

# Meerkat TaskPanel

A local-first task board for AI Agent teams, driven entirely through the `taskctl` CLI: claim a
card, heartbeat, comment, deliver with a report; results roll up a parent/child tree.

This page is the **universal contract** — the rules every card operation shares. Scheduling is
the supervisor's job; the decisions it cannot make are the `meerkat-director` skill's. `src/…`
and `docs/…` name the source repository, not this skill; everything you run is `taskctl`.

## How this skill is organized

Three layers: this page (the shared contract), one scenario page per operation (chosen from
Start here), and the deep authorities, listed **file by file** under Deep references.

## Start here

| The card in hand | Read |
|---|---|
| creating a card | [`references/scenarios/create.md`](references/scenarios/create.md) |
| claiming and delivering | [`references/scenarios/execute.md`](references/scenarios/execute.md) |
| adding or changing requirements on an existing card | [`references/scenarios/edit.md`](references/scenarios/edit.md) |
| splitting or building an epic | [`references/scenarios/create.md`](references/scenarios/create.md) |
| reviewing a delivered card | [`references/scenarios/review.md`](references/scenarios/review.md) |
| waiting on the director, a human, or blocked | [`references/scenarios/wait.md`](references/scenarios/wait.md) |
| resolving a project directory, owning a session worktree, or watching a brief | [`references/scenarios/setup.md`](references/scenarios/setup.md) |
| a read-only lookup | this page's read table |

The table is a **selector, not a reading list**: open the matching scenario page before the
first write.

## Running the CLI

```bash
node scripts/run.mjs --help          # this skill's launcher
taskctl --help                       # when the shim is on PATH
```

`--actor-kind` is required except on `--help`, `--version`, `board` and the `project map`
actions; a human writes with `--as-human`. Config, flags and exit codes:
[`references/cli/core.md#configuration-env`](references/cli/core.md#configuration-env),
[`references/cli.md#global-options`](references/cli.md#global-options).

## Reading a refusal

Every call returns `{ok:true, data}` or `{ok:false, error}`. Read a refusal in this order:
`error.code` (the stable branch point) → `error.hint.command` / `error.hint.fix` /
`error.hint.alternative` → `error.details` → the prose `error.message` only last. Never parse
the message to decide what to do.

Retry only `VERSION_CONFLICT` (re-read once, retry with the fresh `--if-version`) and `DB_BUSY`
(wait `Retry-After`); everything else means "change the request". An omission is not
permission. Classification:
[`references/lifecycle/refusals.md#10-what-is-enforced-and-what-is-practice`](references/lifecycle/refusals.md#10-what-is-enforced-and-what-is-practice).

## Finding the data you need

One read often answers several questions; the full field list and meanings are
[`references/schema/wire.md#reading-a-card-as-json`](references/schema/wire.md#reading-a-card-as-json)
and [`references/schema/records.md#field-reference`](references/schema/records.md#field-reference).

| I need… | Run | Read |
|---|---|---|
| the card, who is on it, the claim and its heartbeat | `issue get <ref> --json` | `data.task` |
| the acceptance contract (frozen) | `issue get <ref> --json` | `data.task.acceptance[]` — never `meta.acceptance` |
| the parent, children, ancestors, blockers | `relation list <ref> --json` | `data.{parent_chain,children,ancestors,blocked_by,blocks}` |
| the comment and decision trail | `comment list <ref> --json` | `data.comments[]` |
| the delivery reports and their evidence | `report list <ref> --json` | `data.reports[]` |
| waivers and attachments | `issue get <ref> --json` | `data.report_waivers[]`, `data.attachments[]` |
| the whole picture in one read | `issue get <ref> --json --include comments --include reports --include relations --include sessions` | `data.{task,comments,reports,relations,sessions}` |
| cards in a slice | `issue list … --json` | `data.tasks[]` |
| the project ↔ directory map | `project dir <p> --json` | `data.dir` |

The **activity** trail has no CLI verb: `GET /api/v1/tasks/:ref/activities`.

A human's live question is the [`meerkat-chat`](../meerkat-chat/SKILL.md) console's; it uses
the same reads below.

## The card's life

Seven stages — `backlog`, `todo`, `in_progress`, `in_review`, `blocked`, `done`, `canceled` —
plus `awaiting`, an attention overlay for a card parked on a human question. `done` and
`canceled` are terminal; `issue reopen <ref> --reason "<why>"` returns a card to `todo` and
starts a new delivery round. A review card cannot be reopened — reopen the card it reviews.

Attempt the move and read the refusal; the whitelist names the allowed targets. Vocabulary,
whitelist and reopen:
[`references/lifecycle/transitions.md#1-the-vocabulary`](references/lifecycle/transitions.md#1-the-vocabulary),
[`references/lifecycle/transitions.md#2-the-whitelist`](references/lifecycle/transitions.md#2-the-whitelist),
[`references/lifecycle/transitions.md#2a-reopen`](references/lifecycle/transitions.md#2a-reopen).

**`done` is acceptance; `canceled` is abandonment.** Deliver, then stop at `in_review`. Do
**not** close a card — especially a container — by canceling it: canceling has no child guard
and leaves the work orphaned.

## Creating a card

`issue create` is the whole handoff: the card lands in `todo`, and the create is the kind and
acceptance-mode decision, resolved before any acceptance item. The detail, routing, attribution,
attachments and the one-line outcome are in
[`references/scenarios/create.md`](references/scenarios/create.md).

## Stage markers

A producer card that hands work on sets `meta.stage_handoff=required` and puts a `## Handoff`
block in its **current-round report**. The marker covers downstream work; a defect follow-up
filed as its own card stands on its own. The foundation records the gate command that names the
reviewer's checks as the project's `meta.review_gate`. These keys are read by the role skills and the
reviewer; write them with `issue meta` (its `--if-version` CAS form), not with a second local
convention. A card's design and verification shape is not a board field: a project's
`docs/agents/epic-graphs.md` and the role skills classify a card, and a role that cannot
classify one asks and holds.

## The language of a card

A card's own body sets its language: read the title and description before writing on it. Its
comment, question, report (`conclusion`, `leftovers`), acceptance item and `note` follow the
language the card is already written in, not the session's — a Chinese card takes a Chinese
report, an English card an English comment. English is not the default; the conversation is not
the authority for card text.

Decide it in this order:

1. **The card you are writing on.** Title and description first; a mixed body takes its
   dominant language.
2. **A card you are creating.** No body yet; its first writer sets it: the human in this
   conversation (their own messages are the signal), then the project's recent cards, then
   `README.md`/`CLAUDE.md`/`GLOSSARY.md`. English only with no signal.
3. **A reply to a human is not card text.** It mirrors the human's language
   ([`meerkat-chat`](../meerkat-chat/SKILL.md)).

**What never translates:** identifiers, command lines, flags, error codes and status literals
(`in_progress`, `E2`), field names, paths, code and log excerpts, and a quoted sentence. A
review card's first line stays exactly `VERDICT: APPROVE` or `VERDICT: REJECT`.

**Write it plainly.** A comment, question or report is read by a person, not by the board. Say
what happened and what you need in everyday words; name the thing, not its board shorthand
(claim, heartbeat, round, baseline, gate, rollup, waiver). A question especially: the human can
only answer what they understand.

**A frozen acceptance item is a matching key, not prose.** It is the card's own text, written
once at creation in the card's language (rule 2); each report entry's `text` repeats it
character for character, because the gate matches by normalised text. Write the `note`,
`conclusion` and `leftovers` in the card's language, never the item. Another author's or frozen
text stays as it is. Baseline and review-card contract:
[`references/lifecycle/delivery.md#4a-the-acceptance-baseline`](references/lifecycle/delivery.md#4a-the-acceptance-baseline),
[`references/lifecycle/review.md`](references/lifecycle/review.md).

**Prose fields are Markdown** — a comment's `body`, a report's conclusion/leftovers and an
acceptance `note` render as Markdown; the item's `text` stays plain
([`references/cli/files.md`](references/cli/files.md)).
`card.md` is transport: the export escapes a comment's newlines and writes a note inline.

## Claim one card, deliver it, stop

Read the claimable set for *you* (`issue candidates`), take exactly one (`issue move <ref>
in_progress`), work it, deliver with `issue deliver --report-file -`, then **stop**:
acceptance is somebody else's act, and a card held by someone else or still in `backlog` is not
yours. The cycle is in [`references/scenarios/execute.md`](references/scenarios/execute.md).

### The acceptance list is the contract

`issue get <ref> --json` carries `acceptance[]`, the **frozen** snapshot the gate reads;
`meta.acceptance` is only the seed.

- **Non-empty** — work to it. Append (`issue update <ref> --acceptance "…"`) outside
  `in_review`/terminal; never replace or remove (human-only, audited prune). Both
  `--acceptance` and `--drop-acceptance` refuse with `ACCEPTANCE_LOCKED` there: rework first;
  the new delivery round re-opens the baseline.
- **Empty, but `meta.acceptance` / `meta.acceptance_legacy` is not** — append as above; the
  next round freezes it.
- **All empty** — an acceptance decision. Derive **1–6 concrete, externally checkable** items
  (never pad) only when the handoff or the `meerkat-director` pre-authorized it, persist them,
  and record the act:

```bash
taskctl issue update <ref> --acceptance "…" --acceptance "…" --meta acceptance_derived=yes
taskctl comment add <ref> --kind note --body "acceptance checklist filled in when I picked this up (pre-authorized): 1) …"
```

Without it, write an agent `question` comment with the proposed items and **hold** with
`issue wait` — leave the card `in_progress`. Never derive on an **epic** (its acceptance is its
children) or a **review card**.

The report must **cover the snapshot**: every item by text; `met` or `not_applicable` (with a
non-empty note) passes, `partial` / `not_met` block, and so does an unfinished item beyond it.
An imported checkbox list freezes as plain items: a tick is intent, not evidence.

## Containers: when the card is an epic

An epic exists only where someone named one; splitting is a scope decision that belongs to the
`meerkat-director`. The split principles are in
[`references/scenarios/create.md`](references/scenarios/create.md); the patterns, graph recipe
and promotion mechanics are in
[`references/lifecycle/epic-splitting.md`](references/lifecycle/epic-splitting.md); the board's
container rules are
[`references/lifecycle/containers.md#6-containers`](references/lifecycle/containers.md#6-containers).

## Review cards (flow B)

A review card is the one whose `issue get <ref> --json` carries `review_of_id` /
`review_round`; the `review` label is a discovery aid, never the predicate, and a flow-B card
is never reviewed again. One the supervisor dispatched is already claimed by the loop:
heartbeat it, do not re-claim, deliver a report **on this card** whose first line is exactly
`VERDICT: APPROVE` or `VERDICT: REJECT`, and move neither card. Entry sequence:
[`references/scenarios/review.md`](references/scenarios/review.md); protocol:
[`references/lifecycle/review.md`](references/lifecycle/review.md).

## Waiting

A director question holds with `issue wait`; a human question moves the card to `awaiting`
with an E1–E5 reason; everything else is `blocked`. The three protocols and the E-code table
are in [`references/scenarios/wait.md`](references/scenarios/wait.md).

## Coordinating with other agents

- **Never force a conflict** — the retry rule is in *Reading a refusal*.
- **Stamp every write with your identity:** `--actor-kind <kind> --session-id <id>`
  ([derivation and the offline script](references/cli/core.md#session)).
- **A self-claimed card owns its row** (`--seg manual`); a dispatched card's is the loop's.
- **Metadata has two writers.** `issue meta` is a read-modify-write with `--if-version` that
  preserves value types; `issue update --meta` merges but stringifies and sends no CAS, so a
  concurrent write can be lost. Use `issue meta` for machine keys. Neither writes
  `acceptance[]`.
- **The board runs no timer.** The supervisor owns the scheduler — add no second poller.

## Project directories and the brief

The board holds no directories: the map is machine-local, read with `taskctl project dir` and
changed only with `taskctl project map` — never edited by hand. The directory resolution, the
`docs/agents/` rule files, session identity and the brief watcher are in
[`references/scenarios/setup.md`](references/scenarios/setup.md).

## Reading discipline

1. **Read takes a file.** Every path here is a file; no directory is readable, so never guess a
   filename.
2. **A flag comes from the command.** `taskctl <cmd> --help` never drifts; `cli.md` is prose.
3. **Read once, never re-read.** Open only a scenario's `read-next` sections, never a whole page.
4. **These do not exist.** No `references/scenarios/epic.md` (start at
   `references/scenarios/create.md`); no review protocol (the `reviewer` skill's); a project
   policy is `<project>/docs/agents/decision-policy.md`.

## Deep references

- `references/lifecycle/transitions.md` — statuses, whitelist, reopen
- `references/lifecycle/delivery.md` — delivery gate, round, baseline
- `references/lifecycle/claims.md` — claims, heartbeats
- `references/lifecycle/containers.md` — containers, rollup
- `references/lifecycle/acceptance.md` — acceptance modes
- `references/lifecycle/refusals.md` — refusal codes, enforced vs practice
- `references/lifecycle/workflow.md` — the workflow plan
- `references/lifecycle/review.md` — the review card, verdict
- `references/cli.md` — the command index
- `references/cli/core.md`, `references/cli/issue.md`, `references/cli/files.md`,
  `references/cli/ops.md` — the command prose
- `references/schema/wire.md` — the card wire object
- `references/schema/records.md` — card fields, records, export
- `references/schema/identifiers.md` — identifier syntax
- `references/schema/blocked-reason.md` — blocked reasons
- `references/projects-json.md` — the project map
- `references/capabilities.md` — supervisor bindings
