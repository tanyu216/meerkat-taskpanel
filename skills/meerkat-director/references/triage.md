# The triage decision

An accepted card that carries `meta.stage_handoff=required` owes follow-up work. The decision
is the **close-out**: give every open item the delivery records exactly one disposition, then
record the round marker. The marker is the completion; a linked child alone leaves the handoff
open. A proposed child that expands scope is business strategy (E1):
create it when the director is sure; when it is unsure, read `escalation.md` and escalate.

## The close-out ledger

Read, for the current round:

- the `## Handoff` block — its `Downstream cards`, `Delivery shape`, `Acceptance source` and
  `Open questions / leftovers` lines;
- the report's `leftovers` field;
- the review cards of the same round — their observations are follow-up work whose cards the
  reviewer leaves to this decision;
- the cards that already name this card in `meta.fixes` or carry its `handoff_of` key.

Each item ends in exactly one disposition:

- **owned** — an existing card or epic stage covers it; reuse that card as it is.
- **created** — no card covers it and the handoff authorizes the work; create one card per
  deliverable, seeded from the `Acceptance source`.
- **declined** — the item owes no card because it lies outside the board's scope or already
  sits with a named owner; the note names the item and that reason.
- **escalated** — a card for it would change business strategy, technical architecture or the
  implementation approach and the director is unsure; it follows `escalation.md`.

The ledger is the scope boundary at close: work the delivery leaves outside the card becomes an
owned card, a recorded decline or an escalation. An item it leaves unnamed is a scope change
(E1): create it when the director can name it; when unsure, follow `escalation.md` first.

The round is complete when every item has a disposition, every stage of the matched graph
exists, and the marker's value names what was created. An item with no disposition leaves the round open.

## When the producer is an evolution

An evolution card's follow-up is its **next increment**, not a stage graph: the round's ledger
goes to `replan.md`'s program, and the criteria it answers are the frozen ones. A handoff item
that would change the goal, rewrite a frozen criterion, or raise `max_rounds` is the person's
(E2): escalate it, and keep the rest of the ledger. Adding a criterion the goal implies is the
bounded append in `replan.md` (≤3 per update, ADR 0037), not an escalation. A downstream card
of your own belongs to the project graph only when the project's `docs/agents/epic-graphs.md`
says so.

## Read the project graph first

Resolve the project directory and read `<dir>/docs/agents/epic-graphs.md`. It is the project's
only source for multi-role epic shapes; the generic mechanics and the exact commands are the
`meerkat-cli` skill's `references/scenarios/create.md` and its `references/lifecycle/epic-splitting.md`.

1. Match the producer to one graph and stage by role and delivery shape — a delivered Jobs
   design card is `requirement`'s `design`.
2. Find an existing instance from the producer's parent or from its graph and instance metadata
   — the recipe's lookup. Reuse it; fill only what is missing.
3. With no instance, create the epic with the graph's settings; honor the graph's `Epic mode`
   as the epic's `acceptance_mode`. **Adopt the delivered producer as its matching stage**: link it
   with the recipe's parent edge and set `meta.epic_stage=<id>`, so a recipe re-run reuses it.
4. Create every missing stage with the recipe's idempotency convention: the same
   `--parent <epic> --target <stage-id>` pair and `meta.epic_graph` / `meta.epic_stage`;
   design and verification classification lives in the project's `docs/agents/epic-graphs.md`
   and the role skills, and a graph stage keeps the graph's own idempotency convention. An
   adopted producer's hints stay as they are.
5. When no graph matches, or the producer matches no stage, keep the per-deliverable behavior:
   one card per deliverable with its accountable role, seeded from the handoff's
   `Acceptance source`.
6. A delivered producer's acceptance mode stays as delivered. If the graph's stage is `human`
   and the producer was not, record the deviation on the epic and let the human confirm it when
   the epic closes.

## Recording

The marker carries the ledger. `handoff_consumed_round=<round>` records the round and the
created refs after it; `handoff_declined_round=<round>` records a declined round, with a note
that accounts for every declined item and its reason.
