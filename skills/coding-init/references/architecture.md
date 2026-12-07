# System architecture design

Step 1 of `coding-init`. This is the **pre-coding system architecture design** flow, not a
feature or module design and not a scaffold: it decides or confirms the system whole — its
positioning, project type, architecture style, stack, boundaries, contracts, configuration,
directory design and technical standard — before Steps 2–9 instantiate the scaffold, `Makefile`
build entry, project documents, `docs/agents/` rules, agent instructions, security toolchain, CI
gates and branch rules. The architecture direction is **E5**: the command recommends, and the
human confirms before initialization or implementation proceeds. Product behaviour belongs to
implementation work.

## Steps at a glance

1. Detect mode, frame the system and record the project type.
2. Decide the direction (style and stack).
3. Design the system skeleton.
4. Run the architecture self-check.
5. Confirm and record the architecture package (E5).

## Run modes

Name the mode before Step 1; it decides what this step writes and whether Steps 2–9 run next.

| Mode | Use when | Writes | E5 |
|---|---|---|---|
| Read | a complete recorded foundation exists and no change or audit was asked | nothing (`unchanged`); records project type for Steps 3, 5 and 9 | already recorded |
| Create | no recorded foundation exists and `/coding-init` establishes one | `docs/architecture.md`, `docs/tech-spec.md` and `docs/adr/NNNN-*.md` | human confirms before Step 2 |
| Extend | a recorded foundation exists and the request changes a foundation decision | the delta, its ADR and the affected foundation artifacts | human confirms before Step 2 |
| Reconstruct | code exists with a missing or partial foundation; the tree is the record | the reconstructed package, with provenance on every fact | `E5 pending` until human confirms |
| Conformance audit | `--only architecture` asks whether the tree conforms to the recorded foundation | findings with evidence; no source or contract rewrite | none unless a change is proposed |

## Design stance

The six principles — simple, reliable, efficient, elegant, not over-engineered, and **high
cohesion, low coupling** — are the tie-breakers in the decision round, and the architecture package
carries the evidence for each:

- **Simple** — one obvious way, the fewest moving parts; no abstraction before a second caller.
- **Reliable** — every dependency's failure mode is named: fail-fast config, timeouts, idempotency, health.
- **Efficient** — a measured cost and a stated bound before optimization.
- **Elegant** — one source of truth, names that tell one story, boring technology, least surprise.
- **Not over-engineered** — every abstraction names its forcing function and what breaks if deleted.
- **High cohesion, low coupling** — one owner and one reason to change per module; dependencies point one way.

When they conflict: simplicity and reliability win; efficiency needs a measurement; elegance
constrains how, it never adds machinery. A boundary is not traded for speed, and crossing one is a
recorded decision. Named styles and default tools here are not a menu: a better option may be
chosen when recorded with its rationale.

## When this flow applies

Design or extend here **iff** the run creates or changes a recorded foundation decision: the
architecture style, the stack, an external contract, the configuration surface, the directory tree
or the repository gates. Everything else is implementation inside the recorded foundation.

An existing project inherits its recorded foundation; a change is a delta, not a re-scaffold. Every
fact carries one of four dispositions: `inherited — <path>` when the record exists and binds;
`reconstructed — <evidence>` when the record is absent or partial and derived from the tree;
`not recorded — review question` when no evidence settles it; `n/a — <reason>` when the capability
is absent. A reconstruction keeps a recorded decision in place; a proposed change is a new ADR,
with reconstructed facts marked `Accepted (reconstructed) — E5 pending` until the human confirms.

### 1. Frame the system and record the project type

**Purpose.** State what the system is for, who consumes it, what is in and out of scope, the
constraints (time, team, compliance, hosting), the quality attributes, the decision drivers and
whether the project produces development work.

**Watch for.** In `Read` mode, verify `docs/architecture.md`, `docs/tech-spec.md` and the style and
stack ADRs resolve; if complete, record the project type, report `unchanged` and return to Step 2.
In `Create`, take positioning from the user's brief or existing README, and ask what is missing. A
`Reconstruct` reads the README, manifest, CLI help and tests, recording
`not recorded — review question` for what no evidence settles. Name whether the project is a
community open-source project or private; ask when no source says. Record the project type once —
**development** (cards change the tree) or **non-development** (operations, research, coordination,
writing) — asking the human once when unstated. Name the system boundary and external obligations.

**Essentials.** `docs/architecture.md` records positioning, system boundary, quality attributes,
community posture, project type (`development` or `non-development`) and the style signals: how
much value lives in domain rules, how many subdomains exist, whether contested terms exist, and how
long the model must live.

### 2. Decide the direction

**Purpose.** Choose the architecture style and the stack as explicit decisions, not defaults.

**Watch for.** Run one decision round on the frontier with the human — compare 2–3 viable options
with a recommendation and the reasons rejected options lost. Domain-driven design (DDD) pays when
domain rules and invariants are the hard part, contested terms exist, several subdomains need
distinct models, and the model is long-lived; a simpler style pays on thin or CRUD-shaped domains.
If DDD is chosen, name its bounded contexts, aggregates and context map; if not, name the simpler
style (layered, hexagonal-lite, transaction-script, functional core / imperative shell) and record
why DDD was rejected, the cost accepted and a revisit trigger.

**Essentials.** Settle style and stack together, style first. Each durable decision gets an ADR at
`docs/adr/NNNN-<slug>.md` with context, alternatives, decision and consequences. A `## Tech stack`
table in `docs/tech-spec.md` records one concrete choice per row: frontend, backend, persistence,
container/build and contracts. Pin versions, use `n/a — <reason>` for an absent layer, pick one
framework and one component library, and verify row compatibility.

**The stack rule.** An existing project inherits its recorded stack (`inherited — <path>`).
**Create** chooses and records the table. **Extend** with a missing recorded table is a foundation gap:
ask the human whether to run `Reconstruct` first. **Reconstruct** rebuilds the table from
manifests, lockfiles, container files and runtime (`reconstructed — <evidence>`). A **Conformance
audit** records a missing table as a finding without choosing one.

### 3. Design the system skeleton

**Purpose.** Settle each foundation dimension once in one canonical artifact.

**Watch for.** One artifact owns each area. A literal shared across modules is a named constant in
one home; a deployment-dependent value is configuration; a runtime-changing value is data. A
release changing stored data records backup, recovery, startup-apply and the older-store upgrade
path; a squashed baseline records its pre-baseline disposition. Every exposure-widening default
names its blast radius, and a credential in a URL or query string is a finding.

**Essentials.** `docs/architecture.md` carries boundaries, data model, error model, directory tree
and vertical slice; `docs/tech-spec.md` carries the normative rules and their enforcement points.

#### Boundaries and data model

Name each module, what it owns and what it imports; dependencies point one way. Define the data
model and append-only migrations, one error taxonomy mapped to the contract, and the smallest
vertical slice that proves the skeleton.

#### External contract

Skip only when the system exposes no HTTP, RPC or event interface (`n/a — <reason>`). Default to
RESTful HTTP unless another style is chosen, and inherit a recorded contract rather than rewriting
it. One envelope carries `"code"`, `"message"`, `"data"` and `"errors"`; `code` is stable and
independent of HTTP status. Validate at the boundary with one schema validator, record the
unknown-field policy, define pagination explicitly, version the surface, and name the canonical
artifact (schema-first or code-first, with drift checked in CI).

#### Configuration

One inventory (`.env.example`), one typed schema, one load order (flags → process environment → env
file → defaults), fail-fast startup validation naming every bad key, secrets outside the repo and
logs, and an explicit configuration versus constant boundary. `Hot reload` is a policy: default to
restart-required, list reloadable keys, validate before swapping, keep the old value on failure.

#### Constants and enumerations

One home per shared literal; one definition per enumeration with its wire form, unknown-value
policy and label map. An enumeration is a `closed set`: adding a member is additive, removing or
renaming is breaking, and an unknown outside value is rejected or mapped to a documented fallback.

#### Logging

One logging module and one factory; no direct console calls; level and format from configuration.
Key flows log `info`; a caught exception logs once at the boundary that decides its fate with its
code and correlation id, and exceptions log `error`. Secrets and personal data stay out of logs.

#### Observability

Name signals, thresholds and consumers before choosing a platform. Instrument the vertical slice.
Name the `worst-case path that blocks` the runtime and whether liveness still answers while blocked.

#### Security boundaries

Name what is trusted and validated at each edge (loopback vs remote, anonymous vs authenticated),
where secrets live and rotate, and the one authorization decision point. Every exposure-widening
default records its blast radius; an audit records it rather than changing it. Record the four-arm
security posture (tools, version floors, commands, reports, block threshold, waiver window, strict
switch, exit codes and ASVS target level) in `docs/tech-spec.md`.

#### Directory structure

One purpose per directory, visible dependency direction, tests mirroring source, build output and
runtime data ignored, and every entry point named. Record the canonical directory tree in
`docs/architecture.md` for Step 2 (`references/scaffold.md`) to instantiate.

#### The technical specification

One standard: `docs/tech-spec.md`. Every rule is one numbered line (`TS-01`, …) naming its
`enforcement point` — a test, lint rule, checker, gate or `review`. One rule names one enforcement point;
two enforcement points for the same invariant stay one rule, not two. Changing a rule is a recorded
decision (ADR + human E5), never a silent edit.

### 4. Self-check

**Purpose.** Audit the architecture package before presenting it for E5 confirmation or Step 2.

**Watch for.** An audit satisfies A3, A4 and A5 by `observed — <file:line>` or
`not run — <reason>`, claiming a gate pass only by an observed exit code.

- **A1.** Every quality attribute and constraint maps to `docs/architecture.md` or an ADR; every ADR has context, alternatives, consequences and a status.
- **A2.** The `## Tech stack` table in `docs/tech-spec.md` has its core layers, pinned versions and a matching container base image (or `n/a — <reason>`); no row says `TBD`.
- **A3.** The package names the skeleton's entry point, build, local run, smoke test and container path, each with a command or `n/a — <reason>`, for Step 2 to prove.
- **A4.** The package names the gate path, coverage floor and failure probe that turns the gate red, for Step 7 to wire; no secret, host-absolute path or generated file is committed.
- **A5.** The human's E5 architecture confirmation is recorded before Step 2 scaffolds or implementation starts.
- **A6.** `GLOSSARY.md` terms and the `## Product language` pointer are planned for Step 3; ADRs live at `docs/adr/NNNN-<slug>.md`.
- **A7.** The **design stance** is evidenced: simplest reliable option chosen, every abstraction and dependency names its forcing function, no symmetry-only layer, one reason to change per module, dependencies one way.
- **A8.** The **architecture style** is recorded and justified — DDD with bounded contexts and aggregates, or a named simpler style with DDD's rejection, cost and revisit trigger.
- **A9.** When exposing an **external contract** over HTTP, the envelope, error codes, boundary validation and pagination are recorded, or `n/a — <reason>`.
- **A10.** The **configuration surface** is recorded: `.env.example` inventory, fail-fast required-key validation and the reload policy.
- **A11.** The **directory tree** and **agent-instruction content** (entry points, non-obvious directories, pointers) are ready for Steps 2 and 5.
- **A12.** `docs/tech-spec.md` is complete: every section filled, stack table owned there alone, every rule numbered and naming its **enforcement point**.
- **A13.** The six **design principles** and their conflict ordering are recorded to bind **every agent** in Step 5.
- **A14.** The **logging** contract is recorded: one logging module, mandatory `info`/`error` sites, correlation id and redaction rule, for Step 2 to instantiate.
- **A15.** Release and deploy paths are recorded separately (or `n/a — <reason>`), versions immutable (fix forward), deploys carrying healthcheck, post-deploy check and rollback, and `meta.review_gate` named when applicable.
- **A16.** The package carries the **working agreement**, **change and integration policy** and **operational invariants**, and every pointer resolves for Step 5's baseline.
- **A17.** For a development project, the change policy names where a card **starts from** and **lands into**, the protected release line, parallel-work isolation and the **commit rule** that makes delivery verifiable (or `n/a — non-development project`).
- **A18.** **Constants and enumerations** have one home each: deployment values in configuration, closed-set enums with wire form, unknown-value policy and aligned label maps.
- **A19.** The **security posture** is recorded: four arms with tool, version floor, command, report, block threshold, waiver window, strict switch, exit codes and ASVS level, ready for Step 6.
- **A20.** The document set (`README.md`, `GLOSSARY.md`, `CONTRIBUTING.md`, `CHANGELOG.md` and community posture) is single-sourced for Step 3 so no two documents own the same rule.
- **R1.** Every derived fact carries its disposition (`inherited — <path>`, `reconstructed — <evidence>`, `not recorded — review question`, `n/a — <reason>`), and a reconstruction names the `E5 pending` items.
- **R2.** On an existing repository, artifacts were observed rather than overwritten: each row maps to a resolving path or `missing — <reason>` with its follow-up.
- **R3.** Gate honesty: every gate names its real entry point and failure probe; placeholders are `not a gate — <reason>`; unexecuted gates are `not run — <reason>`, claimed only by an observed exit code.
- **R4.** Any stored-data change records backup, recovery, startup-apply behaviour and the older-store upgrade path.
- **R5.** Every exposure-widening default records its blast radius; an audit records it without changing it.
- **R6.** Verifiability: the coverage floor names every excluded runtime subsystem (`n/a — <reason>`), and parity checks enumerate every enforcement site.

### 5. Confirm and record (E5)

Present the architecture summary — design-stance evidence, chosen style and stack options, ADRs,
`docs/architecture.md`, `docs/tech-spec.md`, external contract, configuration surface, directory
tree, gate/security/release policies, community posture and project type — and obtain the human's
E5 confirmation before writing or modifying foundation files. Report each file as
`written` / `unchanged` / `skip` / `conflict`. When invoked with `--only architecture` (or in
`Conformance audit` mode), stop here after reporting; otherwise pass the confirmed foundation and
recorded project type directly into Step 2.
