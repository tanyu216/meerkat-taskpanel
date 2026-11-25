# 0043 — A collection answers status; an item answers content and its direct collections

- **Status:** Proposed (2026-11-25) — recorded by TP-0475.
- **Context:** `GET /api/v1/tasks` and `GET /api/v1/tasks/:ref` shared one `taskToWire`
  projection, so every card in the board's 500-card poll carried its full `description`,
  `acceptance[]` and `evolution` brief. A measured `issue list --limit 500 --json` was 1.33 MB
  for a page whose consumer renders none of that content. The detail read then needed
  `--include` (repeatable) to fetch the collections the board's drawer already wanted, turning
  one card into a fan-out of up to five requests plus the card.
- **Decision:** A card has two wire shapes, one projection.
  - The **collection** (`GET /api/v1/tasks`, `issue get`'s sibling `issue list`) is a
    **summary**: identity and `title`, status/priority/kind/labels, actors, claim and
    timestamps, awaiting/blocked/review/parent/delivery/version/stall, the acceptance routing
    fields (`acceptance_mode`, `acceptance_revision`, `acceptance_ready`), `report_waiver`,
    plus `acceptance_count` and `evolution_cadence` (`{max_rounds, slice_rounds}`). It omits
    `description`, `acceptance[]` and `evolution`, and its `meta` drops the two acceptance
    seeds (`acceptance`, `acceptance_legacy`). A 64 KiB description therefore cannot reach the
    list wire at all: a summary card stays under 4 KiB.
  - The **item** (`GET /api/v1/tasks/:ref`, `issue get`) carries the full card plus its direct
    collections in one answer: `report_waivers[]`, `attachments[]`, `comments[]` (newest
    first; `--limit` / HTTP `comment_limit`, default 50, `0` = no cap), `reports[]`,
    `relations{}` (`relation list`'s payload minus `task_id`) and `sessions[]`.
  - `activities` stays its own route: it is an unbounded audit stream, not part of an item.
  - `--include` is removed. An unknown flag is a usage error (exit 2). Every collection is
    projected by the same helper its standalone route uses, so the item read and the
    standalone read cannot disagree.
  - `issue candidates` keeps its leaner polling tuple; it was already a third, purpose-built
    read and is not a card shape.
- **Why:** REST's collection/item split is the shape the readers already have. The board polls
  a set to draw status and opens one card to read it; giving both the same superset made the
  common read pay for the rare one. The two derived facts keep the queues that used the
  content (`acceptance_count` for the acceptance queue, `evolution_cadence` for an evolution
  card's round line) working without shipping the content itself.
- **Considered options:**
  - A generic `fields=` selector: a query language on every read, and no shape a client can
    bind to. The card records it as out of scope.
  - Keeping `--include` as a way to opt back in: the item read already has the collections, so
    the flag would be a second name for the same request.
  - A summary `meta` whitelist: the loop routes on meta keys it does not own, so the summary
    keeps the bag and drops only the two known content seeds.
  - SQL column pruning as a first step: the wire was the measured cost; a narrow select adds a
    second statement per reader before the wire's effect is known. Phase 2 decides that on a
    measurement, not on this record.
- **Consequences:**
  - This is a **breaking change** for any client reading `description`, `acceptance` or
    `evolution` off `GET /api/v1/tasks`; the whole repo (server, CLI, web, skills, docs) moves
    atomically and the contract snapshot's `task_summary` shape freezes the new one.
  - A consumer that derived an evolution's cadence from a list card reads
    `evolution_cadence` (`foundation/evolution-facts.mjs`, web `evolutionProgressOf`).
  - The item read is heavier per request (the five collections) but replaces up to six
    requests; the comment trail is capped by default (the drawer asks for its 200 rows,
    `0` = no cap), and `activities` remains separate. The board's own event refresh reads
    the summary collection row while no drawer is open, so a live event on a board card does
    not pay for the collections.
  - No migration, no `schema_version` bump: the snapshot's schema is unchanged, only its
    contents move (`comment_limit` on the item route, the `task_summary` wire shape).
