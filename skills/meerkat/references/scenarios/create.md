# Creating a card, or splitting it into an epic

This page is complete for creating a card or splitting it into an epic; do not read the other
scenario pages.

## When this applies

You are filing a new card with `issue create`, not claiming or delivering one (`execute.md`).
Splitting an epic is covered below; a project's multi-role epic shape is its
`docs/agents/epic-graphs.md`.

## Resolve the kind first

Four kinds exist; `review` is created only by `review_of` (ADR 0014), so a create picks one:

| Scenario | Kind | What to do |
|---|---|---|
| "Fix the login redirect" | `task` | one deliverable one role lands alone |
| "Ship CSV and PDF exports" | `epic` | deliverables you can list now; split below |
| "Make taskd never crash" | `evolution` | a universal reliability outcome; one delivery samples it |
| "Make XX bug-free" / 没有 bug | `evolution` | a quality bar over unknown runs; the person's criteria |
| "Continuously improve XX's feature details" / 持续优化 | `evolution` | ongoing rounds; each evaluation replaces the increment |
| "Turn XX into a production-releasable system" / 真正能发布生产 | `evolution` | a release-readiness outcome judged over rounds |
| already an `epic` | — | add children; never convert it |
| `task`, no parent, the whole job | `epic` | promote in place (below) |
| `task`, no parent, one deliverable among several | `epic` | create a new container; link it and the new children |
| `task`, with a parent, the whole job | `epic` | promote to a nested epic; the parent edge stays |
| `task`, with a parent, one deliverable among several | `epic` | keep it as a child; add siblings under the same parent |
| `task`, one increment of an outcome over rounds | `evolution` | create the container; the task keeps its kind |
| `in_review`, `done`, `canceled` or archived | — | create a new container; link the old card |
| a review card | — | split a separate container |

The evolution test: create one only when all three answers are yes: (1) the criteria cannot be
verified by one delivery; (2) several `plan → execute → evaluate` rounds are expected, each a
fresh increment; (3) a failed evaluation replaces the increment, rather than reworking this
card. One **no** makes it a `task`, or an `epic` when its deliverables are listable.

Resolve the kind **before you write acceptance items**: a list written first makes the test
confirm itself. A statement true for **every run or every input** — "never crashes", "no bugs",
"production-ready", 永远, 任何 — answers question (1): one delivery only samples it; ask
questions (2) and (3). Continuous improvement is the same shape over time. The person's noun is
not the kind: 任务 and "task" are generic, and omitting `--kind` stores `task`.

The goal and criteria are the person's words and are frozen; the kind is **create-only**.
An unresolved kind is one question, not the default — asking is not amending. The director's
intake files the unclaimable `backlog` draft (`meerkat-director` `intake.md`), or a person
creates `issue create --kind evolution --goal "…" --criterion "…"` directly, frozen into `todo`.

## Test the goal against the criteria

At the freeze — once, not once a round — name the criterion measuring each property the goal
promises; a property none measures is a gap. Propose each gap as a criterion in the person's
words with its evaluation method (`review`, or `command:<cmd>`); the person confirms it, and
only confirmed text freezes.

## The create

`issue create` is the whole handoff: the card lands in `todo` — the queue the loop's poll
reads. An unassigned card is the public pool. `--status backlog` is a deliberate hold, never a
default: pass it only when an instruction says to hold the card — the human's explicit word, the
project's `docs/agents/create-card.md`, or the container recipe that creates children before
their edges exist. Never infer it from the kind, the follow-up shape or a defect. The INSERT gate:
[`../lifecycle/transitions.md#8-creating-a-card-in-a-status`](../lifecycle/transitions.md#8-creating-a-card-in-a-status).

## Write the description as Markdown

`--description` takes any string, but write it as Markdown: at least one `##` heading plus a
list, a table or a code block — never one wall of plain text, never HTML. Keep commands, paths
and logs in fenced code. Minimal template:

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

**Two defaults.** A planning or design card — brief, PRD, product glossary/ADR, prototype,
visual or interaction direction — is `off`: no review, and the loop closes it at `in_review`.
Every other card is `auto`, the fallback when the mode is omitted: review, then closed on
`APPROVE`. Product acceptance is verification, not design: `auto`.

`human` is never your own inference: it parks the card on a person each delivery. Only a
declaration names one:

1. an explicit instruction from the human wins over the page;
2. the project's `<project-dir>/docs/agents/create-card.md`;
3. an epic graph's `Epic mode` or stage `mode` in `docs/agents/epic-graphs.md`.

Resolve the working directory first (`taskctl project dir <id> --json`), then the document;
otherwise the two defaults are the rule. Never invent a project default or store one on the
project row.

The board requires no classification meta at creation: a card inside a project epic graph
carries `meta.epic_graph` and `meta.epic_stage` (recipe: `../lifecycle/epic-splitting.md`), and
one outside a graph is
classified by its description and frozen acceptance — a role that cannot classify it asks and
holds.

## Route the card at creation

The create *is* the routing decision: when a role skill fits the card's work shape (each
role's `SKILL.md` lists its shapes), name that one accountable role in the same call:

```bash
taskctl issue create --project <p> --title "…" --kind task --assignee <role> --acceptance "…"
```

Omit `--assignee-kind` for a role: the CLI writes the catalog's platform when the role is
installed on exactly one, else `agent` (ADR 0041). A person is `--assignee-kind human`.

An unassigned card is **unowned**, not handed off: the supervisor's pool claim can take it as
the Worker role, or the `meerkat-director` routes it. A shape no role describes goes to the
Worker role. **With no role installed, do not invent a role name** — leave it unassigned or
name your own identity. Ambiguous between two shapes: split per **role** shape — a handoff
boundary, not a layer — or leave routing to the director.

## File it in the human's name

File a card in the human's name when you are in an interactive session with the human, or
when the instruction to create this card comes explicitly from them. Either one is enough:
`--as-human` records that human as both the writer and the reporter. Do not use it for a
loop handoff or a card brief with no explicit human instruction, when you file a card yourself
outside a human conversation, or for your own claim, heartbeat, delivery or review. If
`--as-human` is unavailable, pass `--reporter <name>` for the create.

## Attach the document

A document the work must follow is attached, not retyped. When the human points at a file —
a plan, a spec, a vendor's PDF to read closely — that pointing *is* the instruction; nobody says "upload it". Attach it straight after the create, and when the file is the plan itself,
store it as `plan.md`:

```bash
taskctl --as-human issue create --project <p> --title "…" --kind task [--assignee <role>] --acceptance "…"
taskctl attachment add <ref> --file <path> --name plan.md   # the plan's one name; create has no --file
```

Anything else keeps its own name. The worker reads the card, never this conversation: attach
the file and point `--description` at it. A file named without a path gets one question for
the path — never go hunting the tree for a document nobody named.

## When the work is an epic

An epic exists only where someone named one; splitting is the `meerkat-director`'s scope
decision. A worker that finds several deliverables writes an agent `question` describing the
pieces, keeps the card `in_progress`, and **holds** with `issue wait`.

- **The title is the sum of the work.** One deliverable is a `task`; the sum is the container.
- **The deliverables are listable now.** The split is known before work starts. An outcome
  judged over unknown rounds is an evolution.
- **The epic is a container.** It is never claimable; the children are.
- **Promote before delivery.** `issue update <ref> --kind epic` keeps the status; a delivered
  card starts a new container. `kind` moves only between `task` and `epic`.

## A child is a deliverable, not a layer

Ask four questions of every proposed child:

1. **Can it land on the base branch alone?** Its branch merges without carrying a sibling's
   unmerged commit.
2. **Does landing it leave the tree coherent?** Every surface it touches — core, CLI, web, docs and fixtures — is updated in the same card, and the suite is green.
3. **Is the outcome visible?** A reader of the epic sees a result, not "the CLI flag" or the
   docs.
4. **Does it owe a cleanup card?** No fixture sweep or documentation catch-up exists only to
   pay its debt.

A later child may build on an earlier child already on the base branch; a stack on an unmerged
sibling is not. The layers of one change are its **scope**: enforcing the
1-4 character project prefix on every create path is one child, not five. The role routing
table's "one card per shape" sizes a **role handoff**, not a technical layer. Dependencies use `blocks` edges: the
predecessor lands first, the edge is created explicitly, and the child is released only after
its edges exist.

Promote before the card delivers its current-round report; a delivered card starts a new
container — do **not** promote it. The epic patterns, the project epic-graph recipe, the
promotion mechanics and the rollup are in
[`../lifecycle/epic-splitting.md`](../lifecycle/epic-splitting.md).

## File a defect follow-up

An out-of-scope defect that leaves scope and acceptance unchanged is filed by its finder as its
own card — bug-labelled, `meta.fixes` = the source, acceptance seeded from the defect — and a
`kind=defect` comment links it; the card continues:

```bash
taskctl issue create --project <p> --title "<defect>" --label bug \
  --meta fixes=<source> --acceptance "<repro>" --idem "defect|<source>|<slug>"
```

It lands in `todo` and queues like any other card; `--status backlog` is added only when the
human asked for the follow-up to be held back. Name the role whose shapes fit, or leave it
unassigned (the public pool).

## Say the outcome

Say the outcome in one line, then stop: the identifier, that it is queued, and the file when
you attached one — `已建卡 PROJ-0007，已排队处理（附 spec.pdf）`. Do not ask whether to start.

<!-- read-next:begin -->
- [`../lifecycle/containers.md#6-containers`](../lifecycle/containers.md#6-containers)
<!-- read-next:end -->
