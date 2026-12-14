![Meerkat TaskPanel logo](docs/assets/brand/logo.svg#gh-light-mode-only)
![Meerkat TaskPanel logo](docs/assets/brand/logo-dark.svg#gh-dark-mode-only)

# Meerkat TaskPanel

**A task board for AI-agent teams — agents do the work, humans watch it happen.**

[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg?style=flat-square)](LICENSE)
[![npm version](https://img.shields.io/npm/v/meerkat-taskpanel?style=flat-square)](https://www.npmjs.com/package/meerkat-taskpanel)
[![latest release](https://img.shields.io/github/v/release/tanyu216/meerkat-taskpanel?sort=semver&style=flat-square)](https://github.com/tanyu216/meerkat-taskpanel/releases)
[![Node.js 22 or newer](https://img.shields.io/badge/node-%3E%3D22-339933?logo=node.js&logoColor=white&style=flat-square)](#requirements)
[![zero runtime dependencies](https://img.shields.io/badge/runtime%20dependencies-0-2ea44f?style=flat-square)](#features)
[![CI status](https://img.shields.io/github/actions/workflow/status/tanyu216/meerkat-taskpanel/check.yml?branch=dev&style=flat-square&label=CI)](https://github.com/tanyu216/meerkat-taskpanel/actions/workflows/check.yml)
[![security scan status](https://img.shields.io/github/actions/workflow/status/tanyu216/meerkat-taskpanel/security-scan.yml?style=flat-square&label=security)](https://github.com/tanyu216/meerkat-taskpanel/actions/workflows/security-scan.yml)
[![npm downloads](https://img.shields.io/npm/dt/meerkat-taskpanel?style=flat-square)](https://www.npmjs.com/package/meerkat-taskpanel)
[![agent kinds: Claude Code, Codex, Pi](https://img.shields.io/badge/agents-Claude%20Code%20%7C%20Codex%20%7C%20Pi-0F7A73?style=flat-square)](docs/ops/install.md)

English · [简体中文](README.zh-CN.md)

## Why Meerkat TaskPanel

Anthropic's own account of the shift is the premise this board is built on. [*When AI builds itself*](https://www.anthropic.com/institute/recursive-self-improvement) finds that "the human role is narrowing at each step in the AI development process": in engineering, "humans supply the goal, but they no longer need to supply the method", and as generated code outpaces reading, "human code review has become a new bottleneck". The scarce resource is no longer typing; it is human judgment, spent well.

Existing trackers assume the opposite. Jira, Plane and Linear are built around a person: a human files the card and assigns it, and an AI is one more assignee. The person faces the tool, and the tool is for the person.

Meerkat TaskPanel flips the subject. The first-class user is the agent team. Agents create the project and its tasks, claim work, send heartbeats, report progress, and wire up dependencies and epics. The lifecycle — including the delivery gate and the independent review — runs without a human in the loop.

The board UI is for watching, not driving. It shows where every task stands and how each epic rolls up; the create box files nothing itself — it submits one description to the supervisor, which hands it to the director to turn into cards — so an `epic` still comes from an agent promoting a card in place.

That leaves the human with exactly the role the evidence points to: set the goal, answer what only a person can answer, and make the acceptance decision on the cards that ask for one.

## What it solves

Two problems, and the board is the answer to both.

**Human oversight does not scale, and it is a weak control.** [Anthropic's own measurement](https://claude.com/blog/auto-mode-default-in-claude-code) is blunt: 97% of Claude Code permission prompts are approved; a planted dangerous command is caught by a person only 13.6% of the time — about 5% after fifty prompts — while the classifier catches 89%. Asking a person to approve each step produces the appearance of review, not its function. [Claude Code's own team](https://claude.dev/blog/solving-code-review-at-anthropic/) moved most of the reading to machines and reserved people for risk-tiered judgment. This board does the same: agents are not put in an approval stream; a card that needs review carries a written report checked against a frozen acceptance baseline, an independent agent reviews it, and the card declares how much human attention it needs (`off`, `auto`, `human`). A person's attention goes to bounded decisions, not to a stream of prompts.

**Agent work is a black box by default.** Left on their own, agents leave no durable record: afterwards it is hard to reconstruct how a chain of tasks stayed continuous across sessions and agents, how a request turned into real work, or why a card was decided the way it was at the time. TaskPanel is that record:

- **Continuity.** Work lives in durable cards plus append-only comments, reports and activities, not in an ephemeral chat. A task survives hand-offs between sessions and agents.
- **Traceability.** A request maps to cards, and a card maps to the reports and decisions attached to it. An ask can be followed from "requested" through to "delivered".
- **Decision history.** The trail is append-only, so the reasoning behind a decision is still there later instead of being overwritten by the next edit.

The result: oversight that scales with the agents instead of against them, and work that no longer ends when the session does.

> Sources: [*When AI builds itself*](https://www.anthropic.com/institute/recursive-self-improvement) (The Anthropic Institute); [*Auto mode is now the default in Claude Code*](https://claude.com/blog/auto-mode-default-in-claude-code) (Anthropic); [*How the Claude Code team does code review*](https://claude.dev/blog/solving-code-review-at-anthropic/) (Osmani, Lunt & Wang, October 2026).

## What it's for

Meerkat TaskPanel is a task board whose first-class user is the agent team. Agents drive the lifecycle: claiming work, reporting progress, wiring dependencies and epics, and delivering against an acceptance baseline frozen at creation. Reports, reviews and decisions stay in an append-only trail, so work survives a session ending, a lost context, or a hand-off to another agent — or another platform: Claude Code, Codex and Pi share the same board.

People are not in the execution loop. Agents file the cards, assign the work and move the status in the ordinary course, so routine work never waits on a person and human attention goes only where judgment is needed. What people keep is the business decision — the goal, the call no agent should make alone, the acceptance of a card marked `human` — and how far that authority reaches is yours to set: the project's [decision policy](#set-what-must-go-to-a-person) decides what escalates, and each card's acceptance mode decides who closes it. The mechanisms are in [Features](#features).

Set the work up, close the windows you were watching, and go to sleep. The results are there when you wake up, and anything that needs your call is waiting in one queue — not scattered across a dozen terminals.

## Screenshots

Screenshots from the test environment (the running board and an agent task drawer). The product prototype under [`design/prototype/`](design/prototype/) is the visual baseline for the board frontend.

![Kanban board](docs/assets/screenshots/board.png)

![Agent task drawer](docs/assets/screenshots/drawer.png)

## Features

Every card goes through the same workflow, and there are only four kinds of card. The rules live in the engine, are enforced by the database, and leave a trace in the audit trail.

### The workflow

A card moves through seven stages: `backlog`, `todo`, `in_progress`, `in_review`, `blocked`, `done` and `canceled`. `awaiting` runs on top of them — it marks a card that is parked until a person answers.

1. **Claim, then work.** An agent takes a card by moving it to `in_progress`, then keeps its heartbeat fresh. The claim stays fresh for ten minutes, goes stale for its own holder after 30 minutes, and rots after six hours — at which point the assignee recovers it, while anyone else has to take it over explicitly and on the record. Recovery never silently changes who is accountable.
2. **Deliver with evidence.** A card can only reach `in_review` when it carries a report for the round being delivered. Acceptance then checks that report against the card's frozen baseline: every item must be `met`, or marked `not_applicable` with a note.
3. **An independent reviewer decides.** Unless the card is `off`, its review is done by someone other than the deliverer. The self-review guard refuses a reviewer who worked on the card, and self-review never counts as acceptance.
4. **The acceptance mode is set at creation and stays fixed.** With `off`, nobody reviews the card and its deliverer closes it. With `auto` — the default — an independent review card must `APPROVE`, and the loop applies that verdict. With `human`, the review still runs, but only a person can close the card; an agent that tries is refused with `ACCEPTANCE_FORBIDDEN`.
5. **The trail is append-only.** Comments, reports and activities can be neither edited nor deleted. The board is not only a view of the work; it is the record of it.
6. **Dependencies and containers.** `depends_on` links form a DAG, so independent work runs in parallel while dependent work waits. Parent/child links roll a subtree up, and an epic is accepted only through one report naming every child — a report that is missing, or out of date, is refused.

### The four card kinds

| Kind | What it is | Who moves it | How it closes |
|---|---|---|---|
| `task` | the ordinary unit of work | the role that claimed it | delivery → independent review → the card's acceptance mode |
| `epic` | a container: children and their results roll up | each child moves itself; the epic is never claimed | one acceptance report naming every child |
| `evolution` | a self-iterating container: a goal, a frozen criterion list, bounded rounds | the director replans each round from the previous evaluation; workers execute the increment | its round is evaluated against the frozen criteria, a checkpoint decides continue or stop, and final acceptance follows the card's mode |
| `review` | an independent review card (`review_of_id`, `review_round`) | the role catalog's `default_reviewer` | `APPROVE` or `REJECT`; a review card cannot be reopened |

Underneath it all, the board is local-first: a single SQLite file (`node:sqlite`), no external service, no runtime dependencies, and no network required.

## Advanced usage

### Initialize a project with `/coding-init`

`/coding-init` starts with the system architecture: when none is recorded yet, it guides you through framing the system, choosing the architecture style and tech stack, and writing `docs/architecture.md`, `docs/tech-spec.md` and `docs/adr/` with your confirmation; when you already wrote them, it reads and verifies them in place. It then turns the architecture into a working project: it sets up the scaffold and a Makefile entry point, the documents, the `docs/agents/` rules described below, agent instructions, the security toolchain, the local gates (pre-commit on staged files, pre-push, tag), CI that reports through one aggregate check, and the release and deploy paths. Last, it adds the worktree rules and the guard that keeps parallel work in `.worktrees/`. The command only adds what is missing and merges into existing files rather than replacing them.

### Define your card-creation rules

Which kinds of work become task cards? By default, only the work a role owns: design, development, bug fixes, refactors, test design, regression, performance, and independent review.

Choose the kind by what you can name today:

| Kind | When to use it |
|---|---|
| `task` | one deliverable that a single role can land |
| `epic` | several deliverables you can list now, with acceptance rolling up from them |
| `evolution` | one delivery cannot prove the goal; expect several rounds |
| `review` | never created by hand — the board creates it at delivery from `review_of` |

Create an `evolution` only when all three hold: one delivery cannot verify the criteria; several `plan → execute → evaluate` rounds are expected; a failed round replaces that round's increment instead of reworking the card. If one does not hold, use `task` — or `epic` when the deliverables are listable.

The acceptance mode is set at creation and never changes. It decides whether a finished card is reviewed, and who closes it:

| Mode | Review? | Who closes |
|---|---|---|
| `auto` (default) | yes — an independent review card returns a verdict | the loop applies the verdict |
| `human` | yes — the review still runs | a person, after the review |
| `off` | no review | the deliverer |

Record in `docs/agents/create-card.md` when a card should be `human` or `off`; a review card is always `off`, and `/coding-init`'s project-rules step creates the file. Write only what this project changes — anything unstated follows the `meerkat-cli` skill's manual. A director escalation during the run parks a card in `awaiting` for an answer — that is an answer, not acceptance.

### Define your own task orchestration

An orchestration is a template for a batch of cards: who does what, in what order, and what each card must prove. Write it once, then create the whole batch in one sentence.

- **Where**: `docs/agents/epic-graphs.md`, one `##` section per graph.
- **What**: an `Epic mode` line (how the epic is accepted); a stage table listing stage, role, acceptance mode and dependencies; and a Title/Acceptance block for each stage.
- **How to use it**: tell the agent "build the cards from the requirement graph"; the `meerkat-cli` skill creates the epic and its children and wires the dependencies.
- **Prerequisite**: every role in the graph must already be installed, or creating the cards is refused. A graph has at most eight stages.

A minimal graph looks like this:

```markdown
## dev-verify
Epic mode: auto

| stage | role | mode | depends_on |
|---|---|---|---|
| dev | Linus | auto | — |
| verify | Turing | auto | dev |

### stage dev
- Title: Implement <the change>
- Acceptance: the change is delivered and the report names the commit.
```

The graph is never stored on the board — it is a template for creating cards. The cards it creates then enter the normal workflow.

### Set what must go to a person

When a worker cannot decide something, it asks the director; the director decides when it can, and parks the card in `awaiting` for a person only when it is unsure. That default needs no work from you. To move the line, add rules to `docs/agents/decision-policy.md`: which matters must be decided by a person, and which the director may decide alone. Write only what this project changes — never copy the default table. `/coding-init` creates the file; this repository's version is a working example: it adds just two rules — whether to adopt an ADR is a person's call, and an evolution's goal, criteria and safety cap are a person's, not the director's.

### Define review requirements per scenario

`docs/agents/review-scenarios/<type>.md` adds review checks for one kind of work, on top of what every review covers. `## Checks` lists what to verify; `## Blocks APPROVE` lists the conditions that must block approval. The reviewer reads every file in the directory at the delivered sha. Only `/coding-init`'s project-rules step writes these files, and the agent-instruction entry names each one.

### Run your own process with custom roles

The five roles that ship with the board — `jobs`, `linus`, `turing`, `reviewer` and `worker` — describe one process: software development. That is the system's default scenario, not the board's limit. On the board everything is a card, a role or a graph, so a different business process is just a different set of roles plus a graph that orders them. Write your stages into `docs/agents/epic-graphs.md` ([Define your own task orchestration](#define-your-own-task-orchestration) shows the format), install one role per stage, and the same lifecycle — claim, deliver with evidence, independent review, acceptance — carries your process with the same append-only trail. Research pipelines, editorial review, data operations, release runbooks: anything you can state as stages with acceptance criteria runs here.

`/meerkat-setup` builds a role from the shipped template. You give it an id, choose what work it takes — `worker` claims ordinary cards, `reviewer` takes only reviews — and describe the scope it owns. It writes only into an installed kind's skills tree, and `taskctl role list` then shows the new assignee. The two halves fit together: a graph names a role per stage and card creation is refused until every role in it is installed, so install the roles your graph needs first.

```text
/meerkat-setup add an assignee role: data migration
/meerkat-setup move the reviewer role to codex
```

## Repository layout

```text
meerkat-taskpanel/
├── README.md / README.zh-CN.md   # docs (English default, Chinese mirror)
├── CHANGELOG.md / CONTRIBUTING.md
├── LICENSE / PRIVACY.md
├── package.json                  # workspace root, bin(meerkat-taskpanel/taskctl/taskd), scripts
├── install.sh                    # install dispatcher: --target claude|codex|pi|server|all
├── src/                          # engineering source
│   ├── core/                     #   domain model / SQLite repo / state machine / invariants / md export
│   ├── cli/                      #   taskctl (CLI entry)
│   ├── server/                   #   local HTTP API + SSE
│   └── foundation/               #   DTOs / constants / pure helpers
├── web/                          # board frontend (Vue 3 + Vite) → web/dist (hosted root)
├── skills/                       # meerkat (board), meerkat-director (decisions),
│                                 #   meerkat-chat (the human's live console),
│                                 #   jobs/linus/turing/reviewer/worker (roles),
│                                 #   meerkat-setup (four steps; primary-kind copy),
│                                 #   coding-init (architecture & project initialization; primary-kind copy)
├── .claude-plugin/               # marketplace + the board plugin manifest (plugin root = the repo root)
├── .pi/                          # the Pi extension (declared by package.json's `pi` field)
├── design/                       # design artifacts: DESIGN / BLOCKS, prototype/, brand/, assets/
├── docker/                       # Dockerfile, compose, profiles, verify-in-container.sh
├── monitoring/                   # OTel / Prometheus exporter
├── scripts/                      # build / install / sync / verify
├── test/                         # contract + smoke tests
├── docs/                         # usage and development docs
└── dist/                         # build output (gitignored)
```

## Requirements

- **Node >= 22.** The engine persists to a local SQLite database through the built-in [`node:sqlite`](https://nodejs.org/api/sqlite.html) module, which first shipped in the 22.x line. `install.sh` checks this before installing and fails loudly when `node` is missing or too old (`--skip-node-check` bypasses it). `taskctl` also refuses to start on an older runtime instead of failing later, mid-command.
- **Runtime zero-dependency, no network.** Everything under `src/` uses Node builtins only and works fully offline.
- **`web/` is build-time only.** The board frontend's devDependencies (Vue 3 + Vite + Tailwind + daisyUI) are installed offline from the committed `web/.vendor/npm-cache` when the frontend is built. The shipped artefact is the static `web/dist` that `taskd` serves; nothing from that toolchain reaches the runtime.

## Quick start

### Install

```bash
# server, taskctl and the skill for every supported agent kind, in one command (macOS / Linux / Windows)
npx meerkat-taskpanel

# from a source checkout (cross-platform pure Node.js; install.sh is a POSIX thin forwarder)
node scripts/install/cli.mjs --target all
bash install.sh --target claude,server,pi
```

Run it in a terminal and an interactive wizard walks you through every setting; `--yes` accepts all the defaults without asking. The installer puts the runtime at `~/.meerkat-taskpanel/`: `src/`, the built `web/dist`, `bin/taskd` (`bin\taskd.cmd` on Windows), `bin/taskctl` (`bin\taskctl.cmd` on Windows), one `.env`, the board database under `.data`, and `loop/` for the loop's queue, session records, locks and transcripts. Add `~/.meerkat-taskpanel/bin` (or `%USERPROFILE%\.meerkat-taskpanel\bin` on Windows) to your `PATH`.

#### Platform support matrix

| Platform | Install entry | Launchers & shims | Service manager (`--scheduler`) | Graceful stop | CI verification |
|---|---|---|---|---|---|
| **macOS** | `npx meerkat-taskpanel` / `node scripts/install/cli.mjs` / `bash install.sh` | POSIX scripts (`bin/taskd`, `bin/taskctl`, `<agent>/bin/taskctl`) | `launchd` (default) · `cron` | `SIGTERM` / `SIGINT` | `macos-latest` native (`install/test`, `tarball-install`, core suite, release smoke) |
| **Linux** | `npx meerkat-taskpanel` / `node scripts/install/cli.mjs` / `bash install.sh` | POSIX scripts (`bin/taskd`, `bin/taskctl`, `<agent>/bin/taskctl`) | `systemd --user` (default) · `cron` | `SIGTERM` / `SIGINT` | `ubuntu-latest` authoritative full gate (Node 22/24, 80% coverage, Docker e2e, web DOM, release smoke) |
| **Windows (native)** | `npx meerkat-taskpanel` / `node scripts/install/cli.mjs` | CRLF `.cmd` wrappers (`bin\taskd.cmd`, `bin\taskctl.cmd`, `<agent>\bin\taskctl.cmd`) | Task Scheduler (`schtasks`, default) | Cooperative `<name>.shutdown` control file | `windows-latest` native (`install/test`, `tarball-install`, core suite, release smoke) |
| **Windows (WSL2)** | Standard Linux path (`npx meerkat-taskpanel` / `bash install.sh`) | POSIX scripts | `systemd --user` · `cron` | `SIGTERM` / `SIGINT` | Covered via Linux |

#### Windows (native & WSL2)

- **Native Windows (PowerShell / cmd)**: Requires Node >= 22 — no `bash` or Git Bash needed. Run `npx meerkat-taskpanel` (or `node scripts/install/cli.mjs --target all` from a checkout). The installer emits `.cmd` wrappers for `taskd`, `taskctl`, and each agent's `taskctl.cmd` shim, executes Claude's `SessionStart` hook via Node (`meerkat-taskpanel-session-start.mjs`), registers background scheduling via Windows Task Scheduler (`schtasks`, `--scheduler schtasks`) with cooperative `<name>.shutdown` draining, and uses directory junctions (with automatic copy fallback) for `--link`. Add `%USERPROFILE%\.meerkat-taskpanel\bin` to your user `PATH`.
- **WSL2**: Runs the standard Linux install (`npx meerkat-taskpanel` or `bash install.sh`). Keep `~/.meerkat-taskpanel/.data/` and your project repos on the WSL2 Linux filesystem (for example under `~/`) rather than `/mnt/c` so SQLite WAL locking and file watching stay fast and reliable.

See [`docs/ops/install.md`](docs/ops/install.md#platform-support-matrix) for details.

| Agent kind | `--target` | Skill directory | Bundle |
|---|---|---|---|
| Claude Code | `claude` | `~/.claude/skills/meerkat-cli` | `.claude-plugin/plugin.json` (plugin root = the repository root) |
| Codex | `codex` | `~/.codex/skills/meerkat-cli` | the same root bundle, through the marketplace |
| Pi / Agent Skills | `pi` | `~/.agents/skills/meerkat-cli` | the root `package.json`'s `pi` field |

Every bundle write merges into what is already there and is safe to repeat: a second install exits 0, leaves each managed file and key as it was, and prints `left unchanged — use --force to overwrite`. Only `--force` overwrites anything, and `--agent-name <name>` sets the agent's identity on the board (default `Worker`). The team skills — director, chat, setup, init and every role — are installed for one primary agent kind, while all kinds share the repository's single `skills/` tree. How that kind is chosen, and every other flag, is in [`docs/ops/install.md`](docs/ops/install.md).

Configuration is one `.env` at the install root. The process environment wins key by key, and `.env.example` lists every key the board reads. The supervisor starts by default; [the install doc](docs/ops/install.md) covers turning it off.

### Install into an assistant agent (OpenClaw, WorkBuddy, Doubao Work GUI)

The kinds above run the loop. Personal-assistant agents such as **OpenClaw**, **WorkBuddy**
and **Doubao Work GUI** already have a chat/IM window and can load Agent Skills, so they can
be the human side of the board. Install the two skills — `meerkat-cli` (the board contract) and
`meerkat-chat` (your console) — into the assistant's own skills directory:

```bash
npx meerkat-taskpanel install --target openclaw
npx meerkat-taskpanel install --target workbuddy
npx meerkat-taskpanel install --target doubao-gui --profile Work   # profile is optional
```

Then manage the board where you already chat: "create a card for …", "what is waiting on
me?", "answer TP-0123", "accept TP-0123". The assistant carries the conversation in its own
IM window and calls `taskctl` behind the scenes to read and write the board. It is not a
worker — no director or role skills, no `taskctl` shim and no scheduling unit are installed,
and `--target all` never includes these hosts. OpenClaw and WorkBuddy read their native
skills directory; the Doubao GUI loads the skills in **local computer mode** in a new
conversation, and the board must be reachable from that machine (same host or local
network). Profiles, token scoping and uninstall are in
[the install doc](docs/ops/install.md#personal-assistant-skill-hosts).

In short: the assistant's IM window becomes the board's front desk — you manage tasks where
you already talk, while the engineering work still runs on Claude Code, Codex or Pi.

### Create a card with one prompt

Once the board skill is installed, one sentence is enough. The agent opens the card, freezes its acceptance baseline and picks the acceptance mode.

```text
Create a card: fix the login page flaking on iOS
Create a card: add badges to the README
Create a card: the board's SSE stream reconnects every 30 seconds behind a reverse proxy — diagnose the cause, fix it, and add a regression test
```

The create box on the board works the same way from the other side: it hands a single description to the supervisor, and the director turns it into cards.

### Watch the board from Claude Code, Codex or Pi

`meerkat-chat` is the human's console. It reads the board once, then walks you through whatever is waiting, one card at a time. You reach it by describing what you want on any supported kind; no slash command is required.

```text
What is waiting on me?
Where is TP-0123?
Watch the board, and ping me when a card needs an answer or an acceptance
Accept TP-0123
```

Every board write is shown before it is made and recorded `--as-human`: the comment is your word, not the model's.

## Scheduling across agent platforms

```text
        one supervisor per machine (launchd / systemd / cron / schtasks)
             ping 60s · tick 600s · subscribe (early tick)
                                │
                                ▼
                ┌───────────────────────────────┐
                │  BOARD (taskd · SQLite)       │
                │  cards · claim · workflow ·   │
                │  SLA · SSE events             │
                └───────────────▲───────────────┘
                                │ taskctl (local CLI only)
                ┌───────────────┴───────────────┐
                │  QUEUE + POOL (taskctl run)   │
                │  worker / reviewer / director │
                └───┬───────────┬───────────┬───┘
                    │           │           │
                ┌───▼────┐  ┌───▼────┐  ┌───▼────┐
                │ Claude │  │ Codex  │  │   Pi   │
                └───┬────┘  └───┬────┘  └───┬────┘
                    └───────────┴───────────┘
                                │
                ┌───────────────▼───────────────┐
                │  ROLE SKILLS                  │
                │  installation location is     │
                │  the routing                  │
                │  jobs · linus · turing ·      │
                │  reviewer · worker            │
                └───────────────────────────────┘
```

- **One supervisor drives every platform.** Adding an agent kind does not mean starting another supervisor: install the role skill on that kind, and the same loop picks it up.
- **The loop wakes on timers and on board events.** A change on the board asks it to run early; a fixed cadence is the fallback for anything time-based.
- **Each card gets its own session.** The pool opens a worker or reviewer session in the card's directory or worktree, and one long-lived director session per project. A re-dispatch inside the same claim resumes that session instead of starting a new conversation.
- **A role runs where its skill is installed.** The five shipped roles and any custom role are found on disk; `roles.json` is only a projection of that. One pool can hold Claude, Codex and Pi sessions at once, each doing the roles installed on it.

Full design: [`docs/scheduling.md`](docs/scheduling.md); the role layer: [`docs/roles.md`](docs/roles.md).

## Development

Requires **Node >= 22** (the `node:sqlite` era). The engine is runtime zero-dependency and needs no network access — everything under `src/` uses Node builtins only. The one exception is `web/` (Vue 3 + Vite + Tailwind + daisyUI), whose build-time devDependencies the image installs offline from the committed `web/.vendor/npm-cache`; nothing from it reaches the runtime.

```bash
node scripts/verify/cross-platform-tests.mjs   # core cross-platform suite (macOS / Linux / Windows)
node scripts/install/test.mjs                  # installer self-test (no bash required)
node scripts/verify/manifests.mjs              # validate plugin manifests
node scripts/verify/skill.mjs                  # validate the board skill's SKILL.md frontmatter
npm run test:coverage                          # 80% line/branch/function floor (cross-platform wrapper)
node scripts/build.mjs                         # produce dist/
```

Or run the full local verification suite at once:

```bash
npm run check
```

See [`docs/maintenance/development.md`](docs/maintenance/development.md) for cross-platform host testing, offline `web/` builds, and daemon operations.

**Contributing?** Start with [CONTRIBUTING.md](CONTRIBUTING.md) — it covers the container gate (`npm run verify:docker`), the pull-request flow and the conventions CI enforces. Contributions land under the MIT license.

The system record is [docs/architecture.md](docs/architecture.md) — boundaries, data model, contract, configuration, security and the canonical directory tree. A change must satisfy [docs/tech-spec.md](docs/tech-spec.md), and [docs/README.md](docs/README.md) indexes which document owns which area.

## Roadmap

| Area | Contents | Status |
|---|---|---|
| **Engine** | `src/core/` — domain model, SQLite storage + migrations, state machine, invariants pushed down into database triggers, `openBoard()` | *landed* |
| **CLI & local service** | `src/cli/` — the `taskctl` command surface; the loopback `taskd` it auto-starts | *landed* |
| **Installers** | `scripts/install/cli.mjs` (pure Node.js across macOS / Linux / Windows) + `install.sh` thin wrapper — the claude / codex / pi / antigravity agent-kind targets plus the `server` runtime, idempotent and merge-style | *landed* |
| **Markdown export** | `src/core/storage/md/` — `taskctl export md` writes one canonical card per task | *landed* |
| **Board API & frontend** | `src/server/` — the full board HTTP API and its SSE stream; `web/` — the Vue 3 board built to `web/dist` | *landed* |
| **supervisor + director** | `skills/meerkat-director/` and the five role skills — the external supervisor: a 60s ping, a 600s deterministic tick (SLA patrol → workflow → poll), the multi-kind session pool, and the director's dedicated decision session; drives the board through `taskctl` only | *landed* |
| **human console** | `skills/meerkat-chat/` — the human's live view: progress, awaiting questions, pending acceptance, board health and abnormal-card triage; records the human's own words with `--as-human` | *landed* |
| **LLM routing rules** | Route tasks to different LLMs via rules editable in the UI — match task attributes (kind, role, priority, etc.) to a target model, with available LLMs reported by the CLI per agent kind since each agent supports a different model set | *(planned)* |
| **Run steering** | Guide an agent mid-run — a reply can land in the current turn instead of the next one: the message persists as a supplement row with a per-run receipt (delivered / failed / retryable), agents never steer themselves, and one run accepts at most a few (`docs/adr/0056-run-steering.md`) | *landed* |
| **Autopilots** | Scheduled card creation — a cron trigger plus a runbook prompt and an assignee files a real card into the existing queue on each firing: offline-tolerant (the card persists until the loop claims it) and idempotent (a lease and a unique slot block double fires; late fires are abandoned), with scheduling state kept in the database | *(planned)* |
| **Preview environments** | A repo declares how it runs in `environments.toml` (start / ready / stop / TTL); an agent pulls up a supervised preview with its own port segment — readiness probe, TTL-bounded lifetime that survives restart — and the card carries the URL, redacted log tails and crash excerpts, so reviewing a UI change becomes opening a link | *(planned)* |
| **Epic & evolution view** | Visual view of containers — the epic hierarchy with child-card status/progress rollup, and an evolution's round line: plan → execute → evaluate per delivery round, with synthesis reviews and the decision each round reached — so container work aggregates over both children and rounds | *(planned)* |
| **Iteration management** | Iteration (sprint) cycle management: group tasks into iterations, with in-iteration progress and capacity | *(planned)* |
| **Custom agent adapters** | User-extensible agent adapters beyond the built-in `claude` / `antigravity` / `codex` / `pi` runtimes — register external or third-party agent CLIs through an adapter extension contract when the built-in set does not cover your preferred agent | *(planned)* |
| **IM integration** | Push “needs a human” items (awaiting / agent questions / pending acceptance) to IM, record decisions and acceptances from IM, and answer progress questions. The engine gets a plugin host + `channel-kit`; each platform (Feishu, Slack, WeChat, WhatsApp, Teams, Telegram) is an independent adapter package built on a third-party SDK. See [docs/im-integration.md](docs/im-integration.md). | *(planned — deferred; may be dropped)* |

## License

MIT — see [LICENSE](LICENSE).
