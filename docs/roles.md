# The role layer

A **role** is a standalone skill: `skills/<role>/` carries `SKILL.md` (the workflow) and `role.json`
(the machine-readable identity, with the `meerkat-role` marker). The standard roles fall into two
lanes — `worker` (`Developer`, `Tester`, `Worker`) and `reviewer` (`Reviewer`) — while `Director`
(`skills/director/SKILL.md`) serves as the read-only decision hub. Each lane carries a built-in
fallback prompt in `src/foundation/scheduling.mjs` when its skill is missing or fails to load. The board
does not know roles; `taskd` stores a card's assignee as an actor id, and every role decision is
made on the host that discovered the skills. This page describes discovery, routing, the local
catalog, the skills' wording discipline and the one place roles touch a write.

## The skills' wording: context, not authority

A role skill carries **context** — the duties, the process and the boundaries — and never a
capability promise. Injection is not authorization: what a session may actually do is decided by
the enforcement surfaces, and the prose stays subordinate to them —

- the **lane tool surface** (`src/foundation/role-tools.mjs`): worker lanes run with every tool;
  the director and reviewer lanes are read-only (the write tools are denied);
- the **board's own rules**: acceptance authority (`acceptance_mode` names the closer), review
  routing, the transition gates and the human-only acts (`--as-human`, the human-only evolution
  edits).

Write duties ("run the self-check", "stop at `in_review`"). When a sentence must state what the
role is able to do, name the authority that grants or bounds it — the lane, the board rule, or
the role that owns the act (the reviewer's Limits section and the chat skill's "What you are not"
are the models). A capability sentence with no named authority is a wording defect: fix the
sentence; the enforcement is widened only by a recorded decision, never to match the prose. The
rule binds every role skill under `skills/`, including ones added later — `test/skill/roles.test.mjs`
keeps promise vocabulary off the skill pages and the identity files.

## Discovery

Only the loop actor kinds `claude`, `codex`, `pi` and `antigravity` (`ROLE_KINDS`) are loop kinds;
the supervisor dispatches role skills only for those kinds. By default, the installer installs all
four standard role skills (`developer`, `tester`, `reviewer`, `worker`) on **every loop kind in
`--target`** (and generates native agent definitions on `claude`, `codex` and `pi`), so each
discovered role's `installedOn` covers every installed loop platform. The supervisor scans each
installed kind's skills tree, `<home>/<agent-dir>/skills/*/role.json`:

- an explicit `--roles-dir` / `MEERKAT_TASKPANEL_ROLES_DIR` directory of role directories
  replaces the scanned set (it is still read, and is not "legacy" when it carries `role.json`);
- otherwise each loop kind's skills tree, in the **effective order** `[primaryKind, …configured
  order]`. A kind the order omits is appended; omission is a preference, not an exclusion.
- hits are merged by role id. The first hit wins and decides the role-level defaults and agent name;
  later hits on other kinds add their kind to `installedOn` and record that kind's files,
  `native_agent` and `system_prompt` in `variants[kind]`, so each platform keeps its own carrier
  configuration (ADR 0052). Duplicate `role.id` or `agent` entries within the same kind warn and
  keep the first copy.

`role.json` is validated with bounded sizes, an id grammar, a lane vocabulary
(`worker|reviewer`), and count caps. A malformed file is reported and skipped; it never wedges
a poll. Its optional `system_prompt` is static board text (capped at 8 KiB); the supervisor
formats the card's runtime values — agent, project, card and plan paths, flags — itself and
appends the static text at session open. The local role catalog projection does not carry
`system_prompt`: the catalog is the board-facing view, not the session prompt.

## Platform routing and kind order

**Installation location no longer decides routing.** The installer places every role skill across
all loop platforms in `--target` so every platform carries the complete role set (enabling
cross-platform fallback, per-card `assignee_kind` locking, cross-platform rework, and LLM routing
rules out of the box). Actual execution platform and model selection are decided by:

1. **Per-card `assignee_kind`** (ADR 0052) — when a card pins a concrete platform (e.g. `claude`,
   `codex`, `pi`, `antigravity`), only that platform may claim and execute it.
2. **LLM routing rules** (board UI `Agents → Routing rules`, B28, with one-click initialization;
   ADR 0055) — ordered rules matching card role, kind, and semantic condition to a target platform
   and model.
3. **Default fallback chain (`MEERKAT_TASKPANEL_AGENT_KIND_ORDER`)** — when no LLM routing rule
   matches and `assignee_kind` is generic (`agent`), the supervisor resolves from `primaryKind`
   first, then `MEERKAT_TASKPANEL_AGENT_KIND_ORDER` (written by the installer in normalized
   `--target` order, primary first; precedence: process env > per-kind config > default
   `claude,codex,pi,antigravity`), filtered to platforms where the role is installed and the CLI
   is available.

Availability is the CLI probe, not the directory: an unavailable carrier falls back only to another
kind that also carries the role; if none is available, the card is not claimed and the gap is
reported (`taskctl loop`, `taskctl doctor`).

Changing `MEERKAT_TASKPANEL_AGENT_KIND_ORDER` changes the **fallback** preference when no routing
rule applies; use B28 LLM routing rules to control per-role platform and model routing. Changing
the **primary** kind is the unit's `--actor-kind` and needs `install.sh … --supervisor=enable`
re-run.

## How the roles sequence

The board stores an assignee and the `parent`/`blocks` edges; it does not schedule roles.
Order comes from two places: a project's `docs/agents/epic-graphs.md` names the epic's
acceptance mode and the stages, roles and dependencies of a multi-role epic, and the `blocks`
edges built from it withhold a card until its predecessors are `done`. The supervisor never
sequences roles. The director reads the graph during triage to fill a missing stage, but it
does not own the graph: the project does. Outside a graph, a role's classification of its
card is the role's own judgement (description plus frozen acceptance), not a generic contract.

## The worker question path

A worker does not route its own question. It records one agent `question` comment and holds the
card with `issue wait`; `taskctl poll` enqueues the open question into the director's queue, and
the director answers, releases or escalates it. The worker models the decider only through the
answer: with a card it waits for the board's answer, and without a card it asks the human
directly. The role skill carries the authorization boundary and the hold; the decision policy
stays with the director lane.

## The claim set and the writer identity

Two different questions:

- **What may the loop claim for?** Every discovered worker-lane role's board name, plus every
  discovered reviewer-lane role's board name. There is no scan-set configuration key. A
  reviewer-lane role is scanned for its review cards but never takes the public pool.
- **Who does the loop write as?** Its own writer identity: `--agent` (rendered into every
  scheduling unit), else `TASKCTL_AGENT` (the shim), else the OS user. A writer identity with no
  role skill can write, but its name is **not claimable**; the workaround is to install a role
  skill. The review card the workflow creates is the one automation write with a reviewer
  assignee, and that assignee is the catalog's `default_reviewer`.

This split is ADR 0013. It removed `MEERKAT_TASKPANEL_AGENTS`, whose unique content was a custom
identity with no role skill — exactly the case the model says is not a claim identity.

## The local role catalog

The supervisor publishes the discovered set through `taskctl role sync --file -` (payload on
stdin, full replacement) to `<config root>/roles.json` (`MEERKAT_TASKPANEL_CONFIG_DIR`
relocates it). `taskctl role list`, `role record` and `role migrate` read or patch it; every
role command is local — no board, no token, no `--actor-kind`.

- **Shape:** `{schema:"meerkat-role-catalog/1", source, primary_kind, updated_at, record,
  roles:[…]}`. A role carries `id`, `agent`, `native_agent`, `title`, `summary`, `lanes`,
  `shapes`, `installed_on`, `recorded_on`, `default_reviewer`. Host paths (`skillDir`, the
  per-kind files) are
  deliberately not projected, and neither is the role contract's prose (`responsibilities`,
  `boundaries`, `system_prompt`): that body lives only in `skills/<id>/role.json`, and a caller
  that needs it reads the role skill. A catalog written before this shape shrank keeps those
  keys on disk, but they are **ignored on read** and never written back.
- **Idempotent:** content comparison excludes `updated_at`; an unchanged sync leaves the stored
  timestamp alone **and writes nothing**, so a legacy file whose content has not changed is not
  rewritten (it is not healed in place; a fresh install or a real content change writes the
  slim shape). The poll calls it on every tick — including a poll with no resident pool — so a
  deleted or hand-broken file heals on the next tick (one small CLI spawn per default 600 s).
- **Bounded and atomic:** a hard 64 KiB read cap, validation before use, temp-file-then-rename
  write, mode preserved. A malformed, oversized or newer-schema file is reported and treated as
  **absent**, never half-applied.
- **Local, never board state.** No table, migration, route or event; `/roles.json` is in
  `.gitignore` and `.dockerignore`. A session on another machine has its own file or none.

The catalog is a **projection**, never the routing source: the running supervisor routes by the
set it discovered, and the file exists for humans and the skills.

## The install record

`roles.json` also carries the **install record**: `recorded_on` per role (the placement
meerkat-setup approved) and `record.orphans` (recorded roles with no disk carrier). It is a
projection, not a second routing source:

- `installed_on` is the disk discovery (which platforms carry the role skill, i.e., which
  platforms are capable of running it); routing is decided by LLM routing rules and
  `assignee_kind`, falling back to `primaryKind` + `MEERKAT_TASKPANEL_AGENT_KIND_ORDER`;
- `recorded_on` is intent. It may be empty (`unrecorded`) or disagree with disk (`drift`, with
  the `missing` and `unrecorded` kinds named); detection and `taskctl role list` report the
  difference, nothing obeys it;
- a recorded role with no disk carrier is an **orphan**: remembered, never assignable;
- `taskctl role record --file -` patches the record from a `meerkat-role-record/1` payload;
  `taskctl role migrate` moves a role between kinds and updates it; `taskctl role sync`
  preserves it across every supervisor poll.

The installer reads the record but never writes it. A malformed record is reported and treated
as absent; the next setup run rebuilds it.

## The assignee check

`issue create` and `issue assign` read the catalog before the HTTP call. When it is non-empty,
an `--assignee` that matches no role `agent` or `id` (case-insensitive) is refused with
`ASSIGNEE_NOT_IN_CATALOG` (exit 5), naming the candidates and pointing at `taskctl role list` /
`--force-create`.

It is skipped when:

- the catalog is absent, empty or unusable — the bootstrap state, before the first sync;
- `--assignee-id` is given (the structural spelling);
- the assignee is explicitly a human (`--assignee-kind human`);
- there is no assignee at all;
- `--force-create` is set — the documented escape, also meaning "allow an assignee outside the
  catalog".

**It looks at the assignee, never the writer.** `Board` / `Director` are
writer identities for closure work (verdict, move, acceptance, comment, reconcile) and are
never assignees; `Director` is the decision lane's signature even though it is not a role. Its
decisions are the ones the supervisor cannot make: answer a question, route an unowned card,
consume a handoff, and turn a human's free-text intake request into cards. The
two board-created cards are the review card (the catalog's `default_reviewer`, named by
`--assignee` at that one argv builder) and the rework child (`--assignee-id`). A board
writer that names a worker assignee is checked like anyone else.

**A CLI guard, not a board invariant.** A caller that speaks HTTP directly bypasses it by
design, because the board never learns roles. Every supported surface — the `meerkat-cli` skill, a
worker, the Director, a human — goes through `taskctl`.

## How this differs from the `actors` dictionary

The board's `actors` dictionary is the accountable identity record every write points at — keyed
once by `UNIQUE(normalized_name)` (`Actor = Role / Person`, never split per platform, ADR 0052). It
is **not** a role registry; it has no lanes, shapes or platform installation. A role name reaches
the board only when a card is assigned to it (or the actor first appears in a write), and the
dictionary never decides which roles are valid, claimable or installed. Execution platform
(`actor_kind`) and inference model (`model`) travel as runtime attributes on claims, activities and
sessions rather than multiplying actor rows. The role catalog is the host-local authority for role
discovery; the dictionary is the board's authority for who wrote what.

## Decisions and costs

- The 600 s sync cadence means a removed role can still be named until the next tick; the
  stranded-card reporting then surfaces it.
- A malformed catalog opens the assignee range rather than closing it. Failing open is the
  deliberate choice: refusing every create on a corrupt local file would be worse than
  accepting a name the next sync narrows.
- The assignee check compares exact `agent`/`id` names; it does not replicate the dictionary's
  fuzzy prefix matching. The hint tells the caller to use an exact role name.
- Reviewer roles are in the catalog but are not routed ordinary work; the `meerkat-cli` skill filters
  to worker-lane roles.

See ADR 0007 (roles are skills), ADR 0012 (the kind order comes
from the install), ADR 0013 (the local catalog and the discovered scan set), ADR 0052
(three-layer decoupling of actor identity, platform kind and model, and per-kind role variants),
and ADR 0055 (LLM routing rules and one-click bootstrap).
