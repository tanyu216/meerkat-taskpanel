# Creating a card, or splitting it into an epic

This page covers creating or splitting a card; do not read the other scenario pages.

## When this applies

You are filing a new card with `issue create`, not claiming or delivering one (`execute.md`).
Splitting an epic is covered below; a project's multi-role epic shape is its
`docs/agents/epic-graphs.md`.

## When the target project is not local

Resolve the project's directory first: `taskctl project dir <id> --json`. `PROJECT_DIR_UNMAPPED`,
`dir: null` or a path that does not exist means this machine cannot create the card locally. Do
not call `issue create` — it would land a card no supervisor here can work. Submit an intake
request instead: `taskctl intake create --project <id> --file <path|-> --idem "<key>"` — the CLI
face of `POST /api/v1/intake` (`project_id`, `text`, `idem`). The board's `intake_requested`
event routes it to the supervisor whose `projects.json` carries the project; it files the cards
and answers `consumed` or `failed` with the reason — never a permanent `pending`. Read it with
`taskctl intake get <id>`. The rest of this page is the local create.

## Resolve the kind first

Four kinds exist; `review` comes only from `review_of` (ADR 0014), so a create picks one:

| Scenario | Kind | What to do |
|---|---|---|
| "Fix the login redirect" | `task` | one deliverable, one role |
| "Ship CSV and PDF exports" | `epic` | listable deliverables; split below |
| "Make taskd never crash" / "Make XX bug-free" / 没有 bug | `evolution` | a universal reliability outcome; the person's criteria |
| "Continuously improve XX's feature details" / 持续优化 | `evolution` | ongoing rounds; each evaluation replaces the increment |
| "Turn XX into a production-releasable system" / 真正能发布生产 | `evolution` | release readiness judged over rounds |
| already an `epic` | — | add children; never convert it |
| `task`, no parent, the whole job | `epic` | promote in place (below) |
| `task`, with a parent, the whole job | `epic` | nested epic; the parent edge stays |
| `task`, one deliverable of several | `epic` | parentless: new container; with a parent: keep the child, add siblings |
| `task`, one increment of an outcome over rounds | `evolution` | new container; the task keeps its kind |
| `in_review`, `done`, `canceled` or archived | — | new container; link the old card |
| a review card | — | separate container |

The evolution test: all three must be yes — the criteria cannot be verified by one delivery;
several `plan → execute → evaluate` rounds are expected, each a fresh increment; a failed
evaluation replaces the increment. One **no** makes it a `task`, or an `epic` when the
deliverables are listable.

Resolve the kind **before you write acceptance items**: a list written first makes the test
confirm itself. A statement true for **every run or every input** — "never crashes", "no bugs",
"production-ready", 永远, 任何 — answers the first question: one delivery only samples it; ask
the other two. Continuous improvement is the same shape over time. The person's noun is not the
kind: 任务 and "task" are generic, and omitting `--kind` stores `task`.

The goal and criteria are the person's words and are frozen; the kind is **create-only**. An
unresolved kind is one question, not the default — asking is not amending. The director's
intake files the unclaimable `backlog` draft (`meerkat-director` `intake.md`), or a person
creates `issue create --kind evolution --goal "…" --criterion "…"` directly, frozen into `todo`.

## Test the goal against the criteria

At the freeze — once, not once a round — name the criterion measuring each property the goal
promises; a gap is a property none measures. Propose each gap as a criterion in the person's
words with its evaluation method (`review` or `command:<cmd>`); the person confirms it; only
confirmed text freezes.

## The create

`issue create` is the whole handoff: the card lands in `todo`, the queue the loop's poll reads.
An unassigned card is the public pool. `--status backlog` is a deliberate hold, never a default:
pass it only when an instruction says to hold the card — the human's explicit word, the project's
`docs/agents/create-card.md`, or the container recipe that creates children before their edges
exist. Never infer it from the kind or a defect. The INSERT gate:
[`../lifecycle/transitions.md#8-creating-a-card-in-a-status`](../lifecycle/transitions.md#8-creating-a-card-in-a-status).

## Write the description as Markdown

`--description-file <path|->` carries it; any string is legal. Write Markdown with at least
one `##` heading, a list, table or code block — never one wall of plain text, never HTML.
Commands, paths and logs go in fenced code. Template:

```md
## 目标
- 这张卡要达成什么
## 背景
- 为什么要做
## 范围
- 做什么，不做什么
## 约束
- 边界与依赖
## 验收
- 可观察、可核对的结果
```

## Resolve the acceptance mode

**Two defaults.** A planning or design card — brief, PRD, glossary/ADR, prototype, visual or
interaction direction — is `off`: no review; the loop closes it at `in_review`.
Every other card is `auto`, the fallback when the mode is omitted: review, then closed on
`APPROVE`. Product acceptance is verification, not design: `auto`.

`human` is never your own inference: it parks the card on a person each delivery. Only a
declaration names one:

1. an explicit instruction from the human wins over the page;
2. the project's `<project-dir>/docs/agents/create-card.md`;
3. an epic graph's `Epic mode` or stage `mode` in `docs/agents/epic-graphs.md`.

Resolve the directory first (`taskctl project dir <id> --json`), then the document; otherwise
the defaults rule. Never invent a project default or store one on the project row.

No classification meta is required: a card in a project epic graph carries
`meta.epic_graph` and `meta.epic_stage` (recipe: `../lifecycle/epic-splitting.md`); one outside
a graph is classified by its description and frozen acceptance — a role that cannot classify it
asks and holds.

## Route the card at creation

The create *is* the routing: when a role skill fits the card's work shape (its `SKILL.md` lists
the shapes), name that one accountable role in the same call:

```bash
taskctl issue create --project <p> --title "…" --kind task --assignee <role> --acceptance "…"
```

Omit `--assignee-kind` for a role: the CLI writes the catalog's platform when the role is
installed on exactly one, else `agent` (ADR 0041). A person is `--assignee-kind human`.

An unassigned card is **unowned**, not handed off: the pool claim can take it as the Worker
role, or the `meerkat-director` routes it. A shape no role describes goes to the Worker role.
**With no role installed, do not invent a role name** — leave it unassigned or name your own
identity. Ambiguous between two shapes: split per **role** shape — a handoff boundary, not a
layer — or leave routing to the director.

## File it in the human's name

File a card in the human's name when you are in an interactive session with the human, or
when the instruction to create this card comes explicitly from them. Either one is enough:
`--as-human` records that human as writer and reporter. Not for a loop handoff, a card brief
with no explicit human instruction, when you file a card yourself outside a human conversation,
or for your own claim, heartbeat, delivery or review. Without `--as-human`, pass
`--reporter <name>`.

## Attach the document

A document the work must follow is attached, not retyped. When the human points at a file — a
plan, a spec, a vendor's PDF to read closely — that pointing *is* the instruction;
nobody says "upload it". Attach it straight after the create; a plan is stored as `plan.md`:

```bash
taskctl --as-human issue create --project <p> --title "…" --kind task [--assignee <role>] --acceptance "…"
taskctl attachment add <ref> --file <path> --name plan.md   # the plan's one name
```

Anything else keeps its own name. The worker reads the card, never this conversation: attach it
and point `--description-file` at it. A file named without a path gets one question for the path —
never go hunting for a document nobody named.

## When the work is an epic

An epic exists only where someone named one; splitting is the `meerkat-director`'s call. A
worker finding several deliverables writes an agent `question`, keeps the card `in_progress`,
then **holds** with `issue wait`.

- **The title is the sum of the work.** One deliverable is a `task`; the sum is the container.
- **The deliverables are listable now.** The split is known before work starts; an outcome
  over unknown rounds is an evolution.
- **The epic is a container.** It is never claimable; the children are.
- **Promote before delivery.** `issue update <ref> --kind epic` keeps the status; a delivered
  card starts a new container. `kind` moves only between `task` and `epic`.

## A child is a deliverable, not a layer

Ask four questions of every proposed child:

1. **Can it land on the base branch alone?** Its branch merges without a sibling's unmerged
   commit.
2. **Does landing it leave the tree coherent?** Every surface it touches — core, CLI, web, docs and fixtures — is updated in the same card, suite green.
3. **Is the outcome visible?** A reader of the epic sees a result, not "the CLI flag".
4. **Does it owe a cleanup card?** No fixture sweep or documentation catch-up pays its debt.

A later child may build on a child already on the base branch; a stack on an unmerged sibling
is not. The layers of one change are its **scope**: enforcing the 1-4 character project prefix
on every create path is one child, not five. The role routing table's "one card per shape"
sizes a **role handoff**, not a technical layer. Dependencies use `blocks` edges: the
predecessor lands first, the edge is created explicitly, the child is released only after its
edges exist.

Promote before the card delivers its current-round report; a delivered card starts a new
container — do **not** promote it. The epic patterns, promotion mechanics and rollup are in
[`../lifecycle/epic-splitting.md`](../lifecycle/epic-splitting.md).

## File a defect follow-up

An out-of-scope defect that leaves scope and acceptance unchanged is filed by its finder as its
own card — bug-labelled, `meta.fixes` = the source, acceptance seeded from the defect — and a
`kind=defect` comment links it:

```bash
taskctl issue create --project <p> --title "<defect>" --label bug \
  --meta fixes=<source> --acceptance "<repro>" --idem "defect|<source>|<slug>"
```

It lands in `todo` and queues; `--status backlog` is added only when the
human asked for the follow-up to be held back. Name the fitting role, or leave it unassigned
(the public pool).

## Say the outcome

Say the outcome in one line, then stop: the identifier, that it is queued, and any file you
attached — `已建卡 PROJ-0007，已排队处理（附 spec.pdf）`. Do not ask whether to start.

<!-- read-next:begin -->
- [`../lifecycle/containers.md#6-containers`](../lifecycle/containers.md#6-containers)
<!-- read-next:end -->
