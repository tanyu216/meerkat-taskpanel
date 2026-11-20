# `src/core`

The engine of Meerkat TaskPanel. It owns the domain model and everything that can be
expressed without knowing which surface called it — so the CLI and the HTTP API are both
thin adapters over this module.

M1 lands the whole of it: the domain model (`domain/`), the SQLite repository and
migrations (`storage/`, local database `.data/board.sqlite`, overridable with `TASKD_DB`),
the use-cases (`commands/`), the markdown card exporter (`storage/md/`) and `openBoard()`
in `bootstrap.mjs`.

Rules that are enforced, not just documented:

* `domain/` imports no Node builtin at all (`test/core/domain/purity.test.mjs`);
* nothing here imports `cli/` or `server/` — the dependency direction is
  `cli|server → core → foundation`;
* every failure is a `DomainError` with a code, never a bare `Error`;
* the migration SQL and the JS vocabulary agree in both directions — a table, an enum literal
  or a `RAISE` code that lives on only one side is named by `test/contract/sql-parity.test.mjs`.
  A **future** table rebuild must re-create every index and trigger the dropped table had, so
  an upgraded board and a fresh install end on the same schema. The `00xx` numbers cited here
  and in code comments are pre-release design labels: the 0.1.0 baseline squashed the
  `0001..0042` history into `0001_init.sql` (`docs/maintenance/migration.md`);
* the delivery gate is a database trigger *and* a domain check, and the two are
  tested against each other (`test/contract/`);
* a **review card** is `kind='review'` (ADR 0014) carrying the immutable
  `review_of_id` / `review_round` marker. Every layer reads that identity through one
  reader (`foundation/review-identity.mjs`): the columns are the authority, and
  `meta.review_of` is a readable/legacy mirror. The table CHECK ties the two facts
  together — `(kind='review') = (review_of_id IS NOT NULL)` — so a marker and the kind
  cannot disagree; `review_of` forces the kind at creation, and a markerless `review`
  is refused. A review card cannot be reopened, cannot be a parent or a child, and
  cannot itself be reviewed — the command layer refuses first, and the migration's
  triggers refuse a raw writer. The wire reports the readable `role`
  (`task|epic|review|evolution`), and `kind` is the stored type read literally:
  `kind=task` no longer returns review cards, and create/update cannot move a card
  between review and non-review;
* an **evolution** is the fourth kind (ADR 0027): a non-executable container whose
  frozen brief lives in `tasks.evolution_json` — `goal`, `criteria[]`,
  `evaluation{}` keyed by criterion text, `slice_rounds`, `max_rounds`,
  `frozen_by`, `frozen_at` (absent on an intake draft until a person confirms);
  every other kind carries `'{}'`. The criteria are also
  the acceptance baseline's key list and `commands/tasks.mjs` writes one string to
  both. The goal, the evaluation commands, the safety cap and the freeze are
  human-only; the director may **append** 1..3 criteria per update within the 128
  ceiling (ADR 0037) and `slice_rounds` is its checkpoint cadence — a director
  writes the freeze only holding the person's `confirm`; the cap is bounded at 64
  and criteria at 128, and
  0010 refuses to release an unfrozen draft from `backlog`. The
  kind is **create-only** — `UPDATABLE_KINDS` stays `task|epic` — and the parent
  matrix is `epic → task|epic|evolution`, `evolution → task` (a review card is
  neither end). P1 is the shape: the claim/route skip, rollup and replan phases
  are the container-behaviour cards;
* the **acceptance baseline** is a column, not writable meta: `tasks.acceptance_json` +
  `acceptance_revision` (0032) are seeded once from `meta.acceptance` / the imported
  checkboxes, can only be appended to (a human may prune an item with an audited reason),
  and are locked once the card is `in_review`. `done` requires the current round's report to
  cover it (`domain/acceptance.mjs#coverageOf`, `commands/acceptance.mjs`), a review
  `APPROVE` requires the review report to cover the original's, and the auto-accept planner
  reads the same report so it never plans an acceptance the write gate would refuse. The DB
  trigger (`tr_tasks_acceptance_revision`) refuses a revision-less rewrite at the source;
* an **epic's** acceptance evidence is its **rollup** (0033): a delivery report marked
  `is_rollup` whose items name each child by `ref`. A report written on an epic is always a
  rollup (`commands/reports.mjs`, `commands/rollup.mjs#advanceContainer`), the delivery gate
  refuses an unmarked current-round report (`ROLLUP_REQUIRED`), `done` refuses a rollup that
  no longer matches the live children (`ROLLUP_STALE`), and the DB trigger
  `tr_tasks_epic_rollup_done` enforces the current-round row at the write. The rollup's
  evidence is one representative anchor per `done` child (`domain/report.mjs#representativeAnchor`,
  `domain/acceptance.mjs#rollupEvidenceOf`), and each `done` item must cite it — or carry the
  explicit no-evidence marker (ADR 0024). The same pure rule
  (`domain/acceptance.mjs#rollupGapOf`) is read by the sweep and by the workflow planner;
* **questions** (0034) are comments, not a column: an agent entering `awaiting` writes a
  `question` comment in the same transaction (`QUESTION_REQUIRED` if it has neither a
  `--question` nor an unanswered one), and **any human comment** re-queues the card to `todo`
  in the same transaction (`commands/comments.mjs`, `domain/awaiting.mjs#resumeDecision`).
  The board does not read the text: whether the answer is a complete decision is judged by the
  loop's worker, which asks again if it is not. `awaiting → todo` is a whitelist edge, not a
  reopen: the round does not move, the claim is released, and a fresh worker is dispatched;
* the **workflow decisions** are the board's: `domain/workflow.mjs` is pure (reconcile
  classification, review outcomes, review dispatch), and `commands/workflow.mjs` assembles
  a bounded board snapshot for it. `issue reconcile --workflow` exposes the plan; the loop
  executes its review actions. The board itself writes no review action;
* an `epic` is never claimable, **in every status**. Its container auto-start
  (`commands/rollup.mjs#startContainer`) enters `in_progress` with
  `claimed_by = NULL` by design, so the I2 `EXECUTION_STATE_CORRUPT` report is
  scoped to *work* cards: the heartbeat pre-check, `setHeartbeat`'s zero-row
  explainer and `decideClaim` all read one predicate
  (`domain/claim.mjs#isUnownedContainer`). What is deliberately **not** pushed
  into the schema is the reverse guard (`kind = 'epic' AND status = 'in_progress'
  ⇒ claimed_by IS NULL`): a raw trigger would refuse `issue update --kind epic`
  on a claimed card, which keeps its claim in place. Bare SQL can therefore
  still write a `claimed_by` onto an epic; after the service scoping that value
  is inert (the card can be neither claimed nor pulsed), and closing it needs
  the promotion semantics decided first (T-20261018-060214). The observability
  half of the same fact lives in `foundation/task-kind.mjs#isContainer` (the
  `"epic"` literal, since `foundation` may not import `core`): the stale-heartbeat
  row and the loop's legacy heartbeat scan both skip a container, so its designed
  `in_progress` is never reported as a stopped worker;
* a task command's **input** is declared once, in `commands/tasks-input.mjs`, in
  wire terms — field name, type, vocabulary, multiplicity, and which surface
  carries it. The route's request shape and the CLI's flags and body are
  *projected* from it (`server/requests.mjs#project`, `cli/commands/task-input.mjs`),
  so there is no second hand-kept field list to drift. Each side names its `op`,
  and `scripts/verify/route-request.mjs` proves the three still name the same one
  — as well as that each projection covers exactly the fields its `surface`
  marker says it should.

## Creation idempotency (the main gate is you, the creator)

Two agent turns can race to create the same card. The defence has two layers,
and the ordering matters: the mechanical key below is a **backstop**, not the
gate. The rule is stated in full below and implemented by `domain/idem.mjs`.

**1 — Main gate: read before you create (semantic, an LLM does it).** Before
creating a card, the creator reads the existing **non-terminal** cards —
`taskctl issue list` — and decides whether the *intent* is already covered.
If it is, do **not** create: reuse the existing card. No mechanical rule can see
intent, so this step cannot be delegated to the key.

**2 — Backstop: the idempotency key (mechanical).** `domain/idem.mjs` derives

```text
idem = <kind> | <assignee> | <source> | <target>
```

(fields `String(x).trim()`, one space around each `|`; `source` is `review_of`,
else `parent`, else `""`). When a create carries a key and a **non-terminal**
task already holds it, the create is **refused and the existing task is
returned** — its `id`/`identifier` *is* the answer — with no new row and no new
activity. Terminal cards (`done`/`canceled`) **release** the key, so the same
work can be created again later — and a **reopen** (`done`/`canceled → todo`)
releases it too, in the same UPDATE that returns the card to the queue.
`--allow-dup` writes `NULL` and bypasses the guard entirely.

The key deliberately **does not look at the title**: a match means "the same
card was submitted twice", not "these are conceptually the same task". A generic
card with no assignee/source/target derives no key at all, so two ordinary cards
never refuse each other.

**The machine guarantee.** The read above is a race; the arbiter is the partial
unique index `ux_tasks_idem_active` (`storage/migrations/0001_init.sql`),
which covers only non-terminal rows and lets `NULL` rows collide. A lost race
surfaces as `IDEM_EXISTS` and `commands/tasks.mjs#createTask` converges onto the
existing row (or re-throws if there is genuinely nothing to reuse).
