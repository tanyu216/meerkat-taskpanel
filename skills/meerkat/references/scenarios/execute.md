# Claiming and delivering a card

This page is complete for the claim → deliver cycle; do not read the other scenario pages.
Read the core's
[`The acceptance list is the contract`](../../SKILL.md#the-acceptance-list-is-the-contract)
rule first.

## The cycle

Take exactly one claimable card for *you*, then work it:

```bash
taskctl issue candidates --assignee <me>       # read-only: what may I claim?
taskctl issue move <ref> in_progress           # claim exactly one
taskctl issue get <ref> --json                 # description + the frozen acceptance snapshot
taskctl issue heartbeat <ref>                  # keep the claim fresh (at least every 10 minutes)
taskctl report template <ref>                  # fill the TODO lines
taskctl issue deliver <ref> --report-file -    # report + in_review, one transaction
```

Then **stop**: acceptance is somebody else's act. Someone else's card, or a `backlog` one, is
not yours.

## The one silent exclusion: dependencies

`issue candidates` withholds a card whose `depends_on` (reversed `blocks`) predecessor is not
`done`; a `canceled` predecessor withholds it too. A direct claim does not re-check blockers
unless `--check-blockers`, and can take a blocked card. A missing card:
`taskctl relation list <ref>`.

## Heartbeat

A heartbeat resets the claim and **nothing else** — not status, not claimer, not the delivery
round — and only the holder may send it; an un-pulsed claim reads as abandoned.

## Delivering

`issue deliver` writes the report and moves to `in_review` in one transaction; the gate reads
the **current** round's report — re-deliver rather than reuse one. A waiver
(`--no-report --reason "<why>"`, ≥ 8 characters) excuses the report for one round, not acceptance.

The mode is fixed at creation: `auto` by default, `off` for a product planning or design card,
`human` only under a declared rule; there is no project default. An `off` card may go straight
from `in_progress` to `done`; `auto` and `human` are reviewed — the loop accepts `auto` on
`APPROVE`, a person closes `human`. An epic is reviewed
against its children and rollup. An agent may only tighten a mode; a review card is always
`off`.

On an `agent` card each `met` item's `note` cites an anchor from the report's own `evidence[]`,
written `evidence[n]` (1-based; the template seeds `evidence[1]`). A missing reference
(`no_anchor`) or one past the end (`dangling_anchor`) is `ACCEPTANCE_INCOMPLETE`.

## The card's session row (manual claim)

A card **you claimed yourself** registers one row
(`taskctl session set <ref> --seg manual --owner <name> --owner-kind <kind>`) and closes it at
delivery (`session close <ref> --seg manual --owner <name>`) — one row per card per segment; a
**dispatched** card's `worker`/`reviewer` row is the loop's.

## Coordinating with other agents

- **Never force a conflict** — the retry rule is in the core's *Reading a refusal*.
- **Stamp every write with your identity:** `--actor-kind <kind> --session-id <id>`
  ([derivation and the offline script](setup.md#session-identity)).
- **A self-claimed card owns its row** (`--seg manual`); a dispatched card's is the loop's.
- **Metadata has two writers.** `issue meta` is a read-modify-write with `--if-version` that
  preserves value types; `issue update --meta` merges but stringifies and sends no CAS, so a
  concurrent write can be lost. Use `issue meta` for machine keys. Neither writes `acceptance[]`.
- **The board runs no timer.** The supervisor owns the scheduler — add no second poll.

## Stage markers

A producer card that hands work on sets `meta.stage_handoff=required` and puts a `## Handoff`
block in its **current-round report**. The marker covers downstream work; a defect follow-up
filed as its own card stands on its own. The foundation records the gate command that names the
reviewer's checks as the project's `meta.review_gate`. These keys are read by the role skills and
the reviewer; write them with `issue meta` (its `--if-version` CAS form), not with a second local
convention. A card's design and verification shape is not a board field: a project's
`docs/agents/epic-graphs.md` and the role skills classify a card, and a role that cannot
classify one asks and holds.

## Finding the data you need

One read often answers several questions; the full field list and meanings are
[`../schema/wire.md#reading-a-card-as-json`](../schema/wire.md#reading-a-card-as-json)
and [`../schema/records.md#field-reference`](../schema/records.md#field-reference).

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

<!-- read-next:begin -->
- [`../lifecycle/claims.md#5-claims-and-heartbeats`](../lifecycle/claims.md#5-claims-and-heartbeats)
- [`../lifecycle/delivery.md#4-the-delivery-gate-and-the-delivery-round`](../lifecycle/delivery.md#4-the-delivery-gate-and-the-delivery-round)
- [`../lifecycle/delivery.md#4a-the-acceptance-baseline`](../lifecycle/delivery.md#4a-the-acceptance-baseline)
<!-- read-next:end -->
