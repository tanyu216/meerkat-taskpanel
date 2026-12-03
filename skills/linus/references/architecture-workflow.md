# Linus — system architecture design

This is the **pre-coding architecture design** flow, not a feature or module design and not a
scaffold: it decides the system whole — its style, stack, boundaries, contracts, configuration,
directory design and technical standard — before any code is written. The scaffold and its build
entry, the `docs/agents/` project rules, CI, the security toolchain and the project documents are
instantiated by the command-only `coding-init` skill from the package this
flow produces. A feature, module or behaviour change inside the recorded architecture belongs to
`work.md`. The architecture direction is **E5**: it travels the ladder, and an
unsure choice reaches the human. Product behaviour belongs to the implementation branch.

Board operations are the `meerkat-cli` board skill's contract. The role recommends; an unauthorized
question holds the card, and the answer returns through the board.

## Steps at a glance

1. Frame the system.
2. Decide the direction (style and stack).
3. Design the system skeleton.
4. Run the self-check.
5. Present the architecture package (E5).
6. Deliver and hand off to `coding-init`.

## Run modes

Name the mode before Step 1; it decides what the run may write and what E5 covers.

| Mode | Use when | Writes | E5 |
|---|---|---|---|
| Create | no recorded foundation exists and the card establishes one | the architecture package | the human approves before implementation |
| Extend | a recorded foundation exists and the card changes a recorded decision | the delta, its ADR and the affected artifacts | the human approves before implementation |
| Reconstruct | the recorded foundation is missing or partial; the tree is the only record | the reconstructed package, with provenance on every fact | provisional: E5 is pending |
| Conformance audit | the record exists and the card asks whether the system conforms | findings with evidence; no source or contract rewrite | none unless the audit proposes a change |

A **no-card run** covers any of the four modes, with the human in the review seat instead of a
card: it writes artifacts only — no `.meerkat/<id>/plan.md`, no board state, no `in_review` — and
records an open decision as `not recorded — review question` or `E5 pending`. The board's delivery
gate applies only with a card; the commit does not, so commit once the human approves.

## Design stance

The six principles — simple, reliable, efficient, elegant, not over-engineered,
**high cohesion, low coupling** — are the tie-breakers in the decision round, and the
architecture package carries the evidence for each; their canonical definitions live in
`work.md` §Six principles. When they conflict: simplicity and reliability win; efficiency
needs a measurement; elegance constrains how, it never adds machinery. A boundary is not traded for speed, and
crossing one is a recorded decision. The lists, named styles and default tools in this flow are not
a menu: a better solution may be chosen, recorded with its rationale.

## When this flow applies

A card belongs here **iff** it creates or changes a recorded foundation decision: the
architecture style, the stack, an external contract, the configuration surface, the directory
tree or the repository gates. Everything else is implementation. A subsystem qualifies only
when it is independently deliverable and later cards build on it; a module inside the
application does not.

An existing project inherits its recorded foundation; a change is a delta, not a
re-scaffold. A fact is recorded with one of four dispositions: `inherited — <path>` when the
record exists and binds; `reconstructed — <evidence>` when the record is absent or partial and
the fact is derived from the tree; `not recorded — review question` when no evidence settles
it; `n/a — <reason>` when the capability is absent. A reconstruction keeps a recorded
decision in place; a proposed change is a new card or ADR, with status
`Accepted (reconstructed) — E5 pending`.

A card that mixes foundation and feature runs this flow first and proposes the implementation
cards in its `## Handoff`. If the classification is genuinely unclear, ask through the board
and hold for the ladder's answer (`issue wait`); an escalation to `awaiting` or a bounded
timeout parks the turn.

### 1. Frame the system

**Purpose.** State what the system is for, who consumes it, what is in and out of scope, the
constraints (time, team, compliance, hosting), the quality attributes that matter, and the
decision drivers.

**Watch for.** Take the positioning from the card, the `## Handoff` or the
existing README; if a card run has none, ask and hold. A reconstruction reads the README, the
manifest, the CLI help and the tests, and records `not recorded — review question` for what no
evidence settles. Name whether the project is a community open-source project or private; when
no source says, ask rather than assume either. Name the system boundary and its external
obligations.

**Essentials.** `docs/architecture.md` (or `.meerkat/<id>/architecture.md` for a card-local
change) records the positioning, the boundary, the quality attributes, the community posture
and the signals the style decision needs: how much of the value is domain rules, how many
subdomains exist, whether domain experts and contested terms exist, and how long the model must
live.

### 2. Decide the direction

**Purpose.** Choose the architecture style and the stack as decisions, not defaults.

**Watch for.** Compare viable options with the reasons the rejected ones lost (2–3 is a useful
default); an option without rejected alternatives is not a decision. DDD pays when the domain
rules and invariants are the hard part, experts and contested terms exist, several subdomains
need different models, and the model is long-lived; a simpler style pays on thin or CRUD-shaped
domains, or when the team lacks the capacity for the layers. If DDD is chosen, name its
bounded contexts, aggregates and context map; if not, name the simpler style (layered,
hexagonal-lite, transaction-script, functional core / imperative shell) and record why DDD was
rejected and the cost accepted. The style is always named; record a revisit trigger.

**Essentials.** One decision round settles the style and the stack together, style first. Each
durable decision gets an ADR at `docs/adr/NNNN-<slug>.md` with context, decision and why. A
`## Tech stack` table in `docs/tech-spec.md` (or `.meerkat/<id>/tech-spec.md` for a card-local
delta) records one concrete choice per row: frontend, backend, persistence, container/build and
contracts. Versions are pinned; `n/a — <reason>` stands in for an absent layer; each row names
a concrete choice; one framework and one component library; check compatibility across the
rows.

**The stack rule.** An existing project inherits its recorded stack (`inherited — <path>`) and
does not re-choose or migrate without a card that asks. **Create** chooses and records the
table. **Extend** with a missing recorded table is a foundation gap: ask, or propose a
Reconstruct. **Reconstruct** rebuilds the table from the manifests, lockfiles, container files
and runtime, marking each row `reconstructed — <evidence>`. A **Conformance audit** records the
missing table as a finding and does not choose one.

Step 2 confirms the **direction**; Step 5 confirms the **package**.

### 3. Design the system skeleton

**Purpose.** Make the chosen style concrete: settle each design dimension once and record it in
one canonical artifact.

**Watch for.** One artifact is canonical per area. A literal a second module needs is a named
constant in one home; a deployment-dependent value is configuration; a runtime-changing value is
data. A release that changes stored data records backup, recovery, startup-apply and the
older-store upgrade path; a squashed baseline records its pre-baseline disposition. Every
exposure-widening default names its blast radius, and a credential in a URL or query string is a
finding.

**Essentials.** `docs/architecture.md` carries the boundaries, data model, error model, directory
tree and vertical slice; `docs/tech-spec.md` carries the normative rules, each with its
enforcement point.

#### Boundaries and data model

Name each module, what it owns and what it may import; dependencies point one way. Define the
data model and migrations, one error taxonomy mapped to the contract, and the smallest vertical
slice that proves the skeleton.

#### External contract

Skip only when the system exposes no HTTP, RPC or event interface; record `n/a — <reason>`.
Default to RESTful HTTP unless the card names another style, and inherit a recorded contract
rather than rewriting it. One envelope carries the result: `"code"`, `"message"`, `"data"` and
`"errors"`; `code` is stable and independent of the HTTP status. Validate at the boundary with
one schema validator, record the unknown-field policy, define pagination explicitly, version
the surface, and name the canonical artifact (schema-first or code-first; the generated side
is produced, and CI checks drift).

#### Configuration

One inventory (`.env.example`), one typed schema, one load order (process environment over env
file over defaults; flags over both), fail-fast validation naming every bad key, secrets outside
the repo and the log, and the configuration or constant boundary. `Hot reload` is a policy:
default to restart-required, list reloadable keys, validate before swapping, keep the old value
on a bad one.

#### Constants and enumerations

One home per literal; one definition per enumeration with its wire form, unknown-value policy
and label map. The enumeration is a `closed set`: adding a member is additive, removing or
renaming one is breaking, and an outside value is rejected or mapped to a documented fallback.

#### Logging

One logging module and one factory; no direct console calls; level and format from
configuration. Key flows log `info`; a caught exception logs once at the boundary that decides
its fate, with its code and correlation id, and exceptions log `error`. Secrets and personal
data stay out of the log.

#### Observability

Name the signals, thresholds and consumers before a platform. Instrument the vertical slice.
Name the `worst-case path that blocks` the runtime and whether liveness can still answer while
it is blocked.

#### Security boundaries

Name what is trusted and validated at each edge: loopback versus remote, anonymous versus
authenticated, the validation at every crossing, where secrets live and how they rotate, and the
one authorization decision point. Every exposure-widening default records its blast radius; an
audit records it rather than changing it.

#### Directory structure

One purpose per directory, a visible dependency direction, tests mirroring source, build output
and data ignored, and every entry point named. Record the tree in the architecture document and
hand it to `coding-init` to instantiate.

#### The technical specification

One standard: `docs/tech-spec.md` (a card-local delta is `.meerkat/<id>/tech-spec.md`). It is
normative: what a change must comply with, in the fewest checkable lines. Every rule is one
line and names its `enforcement point` — a test, lint rule, gate or `review`; number the rules
(`TS-01`, …). One rule names one enforcement point; two enforcement points are one rule, not
two. Changing a rule is a recorded decision (ADR + the E5 decision), never a silent edit.

The scaffold and its Makefile build entry, the project documents, the `docs/agents/` project
rules, the agent instructions, the security toolchain, the CI gates and the release/deploy
files are `coding-init`'s. This flow records the package that
command instantiates; a missing fact is a question, not a scaffold decision.

### 4. Self-check

**Purpose.** Audit the architecture package before presenting it.

**Watch for.** `work.md` §Shared checks and Step 3's gates run first; the architecture items
below are this branch's checklist, and an audit satisfies A3, A4 and A5 by
`observed — <file:line>` or `not run — <reason>`, only by an observed exit code.

- **A1.** Every quality attribute and constraint maps to the architecture document or an ADR; every ADR has alternatives, consequences and a status.
- **A2.** The `## Tech stack` table in `docs/tech-spec.md` has its four core layers, pinned versions and a container base image matching the backend runtime; no row says `TBD`; a choice outside the recommended baseline carries an E5 decision.
- **A3.** The handoff names the skeleton's entry point, build, local run, smoke test and container path, each with a command or a recorded `n/a`; `coding-init` proves them.
- **A4.** The handoff names the gate path, the coverage floor and the failure probe that makes the gate red; `coding-init` initializes it. No secret, host-absolute path or generated file is committed.
- **A5.** The E5 architecture decision is recorded before implementation starts.
- **A6.** The handoff names the `GLOSSARY.md` content and the `## Product language` pointer; ADRs live at `docs/adr/NNNN-<slug>.md`, written by `coding-init`.
- **A7.** The **design stance** is evidenced: the simplest reliable option was chosen, every abstraction and dependency names its forcing function, no layer exists only for symmetry, and each module has one reason to change with dependencies pointing one way.
- **A8.** The **architecture style** is recorded and justified — DDD with bounded contexts and aggregates, or a named simpler style with DDD's rejection and cost — and the tree instantiates it.
- **A9.** When the system exposes an **external contract** over HTTP, the envelope, error codes, validation and pagination are recorded, one helper implements the envelope, and the canonical contract matches the handlers; otherwise record `n/a — <reason>`.
- **A10.** The **configuration surface** is recorded: `.env.example` names every key the application reads, the loader fails loudly on a missing required key, and the reload policy lists reloadable and restart-required keys.
- **A11.** The **directory tree** and the **agent-instruction content** (entry points, non-obvious directories, pointers) are handed to `coding-init`, which writes the file.
- **A12.** `docs/tech-spec.md` is complete: every section filled, the stack table there alone, every rule naming its **enforcement point**.
- **A13.** The **design principles** bind **every agent** — simple, reliable, efficient, elegant, not over-engineered, high cohesion and low coupling, with the conflict ordering.
- **A14.** The **logging** contract is recorded: one logging module, the `info`/`error` sites, the correlation id and the no-secret rule; `coding-init` creates the module.
- **A15.** The release and deploy paths are recorded separately, each with its `n/a`; a published version is immutable (fix forward), and every deploy has a healthcheck, a post-deploy check and a recorded rollback. The gate command naming the reviewer's checks is `meta.review_gate`.
- **A16.** The handoff carries the **working agreement**, the **change and integration policy** and the **operational invariants**; `coding-init` writes them into the baseline.
- **A17.** The handoff names where a card **starts from** and **lands into**, the protected line, the isolation for parallel work and the **commit rule** that makes a delivery verifiable.
- **A18.** **Constants and enumerations** have one home each: a deployment-dependent value is a configuration key, not a literal; each enum has one definition with a wire form and an unknown-value policy, and the constraint, contract and label map agree.
- **A19.** The **security posture** is recorded: each arm's tool, version floor, command, report and waiver policy, the block threshold, the waiver window, the strict switch, the exit codes and the ASVS level.
- **A20.** The document set is planned and single-sourced in the handoff: `README.md`, `GLOSSARY.md`, `CONTRIBUTING.md`, `CHANGELOG.md` and the community group; `coding-init` writes the files, and no two documents own the same rule.
- **R1.** Every derived fact carries its disposition (`inherited — <path>`, `reconstructed — <evidence>`, `not recorded — review question`, `n/a — <reason>`), and a reconstruction names the E5 it awaits.
- **R2.** The scaffold was observed, not re-run: each recorded row maps to an artifact that resolves, or to `missing — <reason>` with its follow-up.
- **R3.** Gate honesty: every gate names its real entry point and a failure probe; a placeholder is `not a gate — <reason>`; an unexecuted gate is `not run — <reason>`, claimed only by an observed exit code.
- **R4.** A release that changes stored data records its backup, recovery, startup-apply behaviour and the older-store upgrade path.
- **R5.** Every exposure-widening default is recorded with its blast radius; an audit records it rather than changing it.
- **R6.** Verifiability: the coverage floor names every runtime subsystem or its `n/a`; every parity check enumerates its enforcement sites.

**Essentials.** Every requirement and quality attribute maps to the architecture document or an
ADR; the design stance is evidenced; the recorded standard is complete and every rule names its
enforcement point; the package in Step 5 is complete; no secret, no host-absolute path, no second
source of truth. The output is the requirement → artifact table in `plan.md`.

### 5. Architecture review

**Purpose.** Present the architecture direction for decision; Linus makes the case, and an unsure
choice reaches the human.

**Watch for.** A public API contract is E5; a configuration key that touches a secret is E4. A
subagent leaves E5 to the board: stop and ask through the board; an unsure E1–E5 matter reaches
the human. Start implementation after the decision is recorded. A no-card audit records the open
decision as `E5 pending`, not on a card.

**Essentials.** Present the architecture package: the design-stance evidence, the options, the
style and stack ADRs, the recorded standard, the boundaries, the external contract, the
configuration surface, the directory design, the gate and coverage policy, the security posture,
the release and deploy policy, the community posture and the agent-instruction content. The human
records the E5 decision; the board routes the escalation and the `meerkat-cli` board skill carries the
mechanics. Record the decision on the card before implementation starts.

### 6. Deliver

**Purpose.** Make the card reviewable and the next card possible.

**Watch for.** A report that cites a path must carry the `commit` anchor; the board's delivery
gate (`DELIVERY_NEEDS_COMMIT`) refuses one that does not. Deliver the committed tree; the
supervisor's acceptance pass merges, rebases, pushes and cleans up. The triage creates the
implementation card. The initialization is `coding-init`'s and is human-invoked;
name the run in the handoff rather than writing the scaffold here.

**Essentials.** Commit the delivered tree on the card's branch. Call the `meerkat-cli` board skill
to deliver at `in_review`. In the delivery report's `conclusion`, write the architecture
`## Handoff`: the standard path, the architecture document, the card-local delta, the style and
stack ADR paths, the contract artifact, the configuration surface, the directory design, the gate
and coverage policy, the security posture, the release and deploy policy, the community posture,
the agent-instruction content, the acceptance source, the delivery shape (one task, or an epic
with children) and the proposed implementation cards; name `/coding-init` as the initialization
run. Mark the handoff required
(`meta.stage_handoff=required`; the `meerkat-cli` board skill writes the metadata). A no-card
conformance audit writes artifacts only: no board state, no `in_review`, and E5 is pending.

## Boundaries

- This flow designs the system, not a feature or module inside it.
- An existing project inherits its style, contract, configuration surface and tree; changing
  one is a recorded decision, not a silent retrofit.
- The standard is one document: changing a rule is a recorded decision (an ADR and the human's
  E5), never a silent edit.
- Write only the architecture records here; the scaffold, project documents, agent instructions,
  CI gates, security toolchain and release/deploy files are `coding-init`'s, and product
  behaviour belongs to the implementation branch.
- Migrations are append-only; a published contract or schema change needs the human.
- No destructive operation and no secret.
- An audit or no-card evaluation writes no project source and no board state; its findings and
  their evidence are the deliverable.
