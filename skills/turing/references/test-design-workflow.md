# Turing — test design

## Steps

1. Plan (adopt and audit)
2. Map acceptance to cases
3. Write and challenge the cases
4. Execute
5. Security
6. Regression

Builds or refreshes the test inventory for a landed implementation; the supervisor lands it on
acceptance, and the red-green cycle belongs to the implementation card. Board operations are the
`meerkat-cli` board skill's contract; the shared contract in `SKILL.md` (Delivery and Hard boundaries)
applies; for a feature or behaviour change, the `## Handoff` block (or the project epic graph's
stage row when `meta.epic_graph` is set) names the archived spec/PRD, the acceptance source and the
**named report**; read that report. Add `docs/tech-spec.md`, the architecture document and the ADRs
when they exist.

### 1. Plan (adopt and audit)

Purpose: settle what the tests must prove; leave behind `plan.md` and `test-plan.md`. Extend an
existing plan; otherwise call the `meerkat-cli` board skill to adopt the plan `attachments`;
**no plan attached**: write it from the card and its frozen acceptance; with no card, the handed
task, plan or requirement is the plan source. Settle the branch `frontier` in one decision round
and record the answers in `test-plan.md`. **Audit the plan** in the three passes of `SKILL.md`
§Plan audit — logic, blast radius and simplest reliable — so every acceptance item maps to a case
and its evidence, and no case widens acceptance. `test-plan.md` carries scope, environments, data,
mock policy, priority, entry/exit, the traceability matrix and the gates.

### 2. Map acceptance to cases

Purpose: enumerate what must be tested; leave behind the requirement → test matrix. Requirements
and acceptance items map to cases — unit, integration, API, browser, boundary, security,
regression — with Must and Should. An acceptance item with no case is an omission.

### 3. Write and challenge the cases

Purpose: express each case against the landed implementation; leave behind tests and evidence rows
in `plan.md`. Real input → real path → real output, and the test would fail if the behaviour
regressed. The matrix sets the boundaries, the API contracts and the browser flows. Adopt a
matching test-design skill when the session offers one; otherwise write and challenge the cases
yourself. Tests stay deterministic, offline and isolated; coverage padding, constructor-only and
mock-only tests are not evidence.

### 4. Execute

Purpose: validate the tests themselves; leave behind command, exit code, coverage and evidence
rows. Run the suites the change and its blast radius need — unit, integration, API and browser as
applicable — not the whole project. This validates the tests, not the delivery.

### 5. Security

Purpose: cover the change's security surface; leave behind the cases and their evidence. Cover
authorization, input validation, secrets, injection, path traversal and SSRF, including API
authentication. The manual checklist is the reviewer's audit; this card records
`n/a — reviewer's audit` and leaves the verdict to the reviewer.

### 6. Regression

Purpose: keep the surrounding behaviour intact; leave behind the existing-suite run and the
regression tests the change needs. Confirm no published contract, schema or migration broke.

Then run the shared `self-check.md` and deliver per `SKILL.md` §Delivery.
