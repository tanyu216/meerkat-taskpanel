# The acceptance model: who closes a card

This page is the **design** of the board's acceptance model, not a procedure. It answers one
question — once a card is delivered, who is allowed to move it to `done` — and records the
invariants that make that answer enforceable at every layer.

Two decisions are deliberately separate:

- **Review is independent of acceptance.** Every card except an explicit `off` is sent to an
  independent reviewer; a person's intention to close the card themselves never skips the
  review.
- **Acceptance is the closer.** The card's *acceptance mode* is a single word that names who may
  perform the `done` move: the loop after a current-round `APPROVE`, or a person.

The states, the delivery round and the review card this move closes are
[lifecycle.md](lifecycle.md)'s subject.

`done` is the board's acceptance act. `canceled` is abandonment, never an acceptance: it is
legal from most stages and has no child guard, so treating it as "closing" a card silently
orphans the work.

## Vocabulary: one card, one word

- `tasks.acceptance_mode` — `off | auto | human`, chosen by the card's creator and frozen at
  creation.
- There is **no project-level acceptance default, and no project-level reviewer**. A project
  supplies neither: a card that omits the field resolves to `auto`, and the reviewer is the
  role catalog's `default_reviewer` ([roles.md](roles.md)).
- A project may document how its creators choose between the three words in
  `docs/agents/create-card.md` under the project's working directory. The `meerkat` skill discovers
  that file when it creates a card. It is guidance for the creator, not board data: it is not
  stored, inherited or read by `taskd`. This repository's own guidance is
  [create-card.md](agents/create-card.md).

## Resolution at creation

A card's mode is decided once, in this order:

1. a **review card is always `off`** — a review is never reviewed again;
2. an explicit mode on the card wins;
3. an unresolved card — task or epic — falls back to **`auto`**.

**The fallback is `auto`**, for every kind: an unresolved card is reviewed, and the loop applies
the verdict. `off` and `human` are explicit opt-outs or hand-offs.

The snapshot is not re-derived later. An agent may only **tighten** it (`off → auto|human`); a
person may set any value. There is no parent/depth restriction: any card, at any depth, may be
`human`, `auto` or `off`.

## The three modes

<!-- acceptance-matrix:begin -->
| Card mode | Review card | Who may move it to `done` |
|---|---|---|
| `off` | none | the deliverer (any actor kind), or a human; `in_progress → done` is allowed |
| `auto` | yes — an agent reviewer | the loop after a current-round `APPROVE`; anyone but the reviewer; a human may always |
| `human` | yes — an agent reviewer | a human only, after the current-round review is finished |
| a review card | — | a human, or any actor but its reviewer — never the one who wrote the verdict |
<!-- acceptance-matrix:end -->

In agent terms:

- **`off`** — trust mode. No review; the deliverer may close, and a delivery may go straight to
  `done` without passing through `in_review`. An `off` card delivered to `in_review` is
  auto-accepted by the loop.
- **`auto`** — the reviewer's current-round `APPROVE` is the authority. The loop applies it
  (moves the card to `done`, then closes the review card), and any actor **except the one who
  wrote the verdict** may apply it too; a human may close instead, on the same evidence. The
  kind is not an allow-list: declaring `system` buys no right to accept.
- **`human`** — the review still runs. On `APPROVE` the loop records the verdict for that round,
  comments it, closes the review card, and leaves the original in `in_review`; the person then
  closes it. The person cannot close before that finished review: an open review is
  `REVIEW_PENDING`, and a missing APPROVE is `REVIEW_REQUIRED`. A person may still close an
  `auto` card as a fallback once its current-round APPROVE exists.

## Review is independent of the mode

- **Dispatch.** An ordinary card in `in_review` whose mode is not `off` gets one review card per
  delivery round. There is no kind filter: an epic is dispatched in the same pass that rolls it
  up, and its reviewer reads the children and the rollup. An evolution (proposed, [ADR
  0027](adr/0027-evolution-is-a-card-kind.md)) is dispatched the same way, one synthesis review
  per round; its `off` is the standard token, not a special case.
- **The reviewer moves nothing.** It reads the original, the report, the trail (and the
  children, for an epic) and delivers exactly one `VERDICT: APPROVE` or `VERDICT: REJECT` on the
  review card.
- **The loop applies the verdict** and closes the review card last, so an interrupted pass is
  recovered on the next one. `REJECT` puts the card back on the rework path and appends the
  reviewer's numbered must-fix items to the frozen acceptance. An item long enough to be
  shortened carries an explicit ` [truncated]` marker — it becomes a criterion every later
  report must reproduce verbatim, so the shortening is never silent and the coverage refusal
  names it (`details.truncated`).
- **`off` is the one mode with no review.** The loop auto-accepts it; a `human` card never
  reaches auto-accept.
- **The verdict line is not prose.** A review report's first line stays exactly `VERDICT:
  APPROVE` or `VERDICT: REJECT`; the surrounding conclusion renders as Markdown, but a bolded
  or headed verdict is not a verdict.

## Standing states

| State | Meaning |
|---|---|
| a current-round review is open | normal, in flight |
| the review is finished, an `auto` card is still `in_review` | the loop has not applied the verdict — a finding |
| the review is finished, a `human` card is still `in_review` | the designed wait for its person, recorded and not alerted |

The SLA patrol keeps the last state as an acceptance reminder: a finished review does not
silence the card's only watcher.

## The readiness field: `acceptance_ready`

A client that offers the human's Accept acts must ask the board, not re-derive the answer.
The wire's `task.acceptance_ready` (boolean) is that answer: **would a human's
`in_review → done` pass the board's close gates right now?**

It is derived by `core/commands/acceptance.mjs#acceptanceReady` from the same predicates the
move enforces — the current-round review evidence and, for `human`, a finished review
(`assertReviewReady`), plus terminal children (`assertChildrenTerminal`) — so the field and the
refusal cannot disagree. It is `false` for a card outside `in_review` and for a review card
itself: there is no acceptance act to be ready for.

Two clients read it and nothing else:

- the Web drawer offers Accept / Send-back only for `acceptance_mode === "human"` **and**
  `acceptance_ready === true`; otherwise it says the round's review is not finished;
- `taskctl console --json`'s `pending_acceptance[]` lists exactly that set, so `auto` and `off`
  deliveries — and a `human` card whose round is not finished — are not presented as human work.

Report coverage (`assertAcceptanceCoverage`) is not re-checked by the field: a reviewed card
owes an `APPROVE`, and an `APPROVE` over a delivery that can never be accepted is already
refused, so the review evidence implies it. The move still enforces coverage as its last word.

## Enforcement: three layers

The mode is enforced at three layers, so a raw writer cannot bypass it:

- **Domain.** The writer is checked against the mode and against the current-round verdict's
  author: a violation is `ACCEPTANCE_FORBIDDEN`.
- **Storage.** Storage-level invariants force a review card to `off` and constrain the close
  paths: an `auto` card needs a current-round review card that has been entered or finished, and
  a `human` card needs it **finished**. The application layer is never the only guard.
- **Gates.** A reviewed card owes a current-round `APPROVE` (`REVIEW_REQUIRED`). A human closing
  a `human` card while its review is still open is `REVIEW_PENDING`. An `APPROVE` must cover the
  frozen acceptance, point each `met` at an evidence anchor, and record a command the reviewer
  ran; `ACCEPTANCE_INCOMPLETE` names what is missing, and for an unmatched report key it also
  names the frozen criterion it most plausibly meant (`details.mismatches`) so a one-character
  typo is visible before a rework round. Because a person can only close after the
  review, the reviewer is also refused when it tries to APPROVE a delivery the close gate could
  never accept.
- **Evolution criteria (proposed, [ADR 0027](adr/0027-evolution-is-a-card-kind.md)).** The
  mode follows the standard creation rules; `off` stays a legal explicit trust opt-out, and
  under it the rollup's criterion lines are the deliverer's declaration, not an independent
  verdict. Under `auto`/`human` the synthesis review must mark every frozen criterion `met` — a
  frozen criterion refuses `not_applicable`, a `command:` criterion must appear among the
  report's command anchors **with the result it actually produced** (the command matches after
  NFKC and white-space folding, its case preserved, and only `exit_code: 0` is a met), and a
  `met` needs its evidence anchor. The rules reuse `ACCEPTANCE_INCOMPLETE` with
  `details.reason = evolution_criterion_na | evolution_evaluation_missing`, which the web
  mapper renders as its own sentence; no new error code is added. A review's must-fix items
  stay in that round's digest and ledger for an evolution; they are not appended to its
  permanent acceptance (which holds only the ≤20 criteria). A metric
  (`meta.metric`/`metric_command`/`metric_round`) is an optional observation on the review
  card, never a condition of the verdict. The full gate is [evolutions.md](evolutions.md)'s
  subject.

## Known limits

- The actor's kind is **declared**, not authenticated. A loopback caller is trusted and
  `--actor-kind human` is refused, but the board has no cryptographic identity; an agent that
  omits `--actor-kind` writes as `human` by default.
- The actor check is a service-layer invariant, not a trigger: the actor is not a `tasks`
  column, so no trigger can see it. The storage trigger checks the review's existence/state;
  the verdict's content and the acceptance coverage are checked in the service layer.
