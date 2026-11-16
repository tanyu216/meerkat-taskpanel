# 0027 — The role install record is a reconciled projection

## Context

ADR 0007 made installation location the routing: a role skill under a kind's `skills/` runs
on that kind, and `<config root>/roles.json` is a projection. Setup-meerkat could copy a role
between kinds, but nothing recorded the approved placement, so every installer run and every
setup interview re-derived it and could not tell a deliberate move from an accident.

## Decision

`<config root>/roles.json` carries an **install record** beside the discovered set:
`roles[].recorded_on` is the placement setup-meerkat approved, and `record.orphans` remembers a
recorded role that no longer has a disk carrier. The record is a **projection**:

- `installed_on` (the disk scan) remains the routing and assignee truth;
- `recorded_on` is intent; drift is reported (`missing`, `unrecorded`, `orphaned`), never obeyed;
- `taskctl role sync` preserves the record, `taskctl role record` patches it, and
  `taskctl role migrate` moves a role between kinds and updates it;
- `install.sh` reads it — restoring a recorded carrier only when the role has zero disk
  carriers and the kind is in `--target` — and never writes it.

## Why

The record answers a question the filesystem cannot: was this placement approved, and where
was the role meant to be? Keeping it a projection preserves ADR 0007's single source of truth
and the assignee-range invariant: an orphan is never assignable. Putting it in the existing
catalog avoids a second host-local file and a new configuration key.

## Consequences

- `taskctl role sync` is no longer a pure replacement: it preserves `recorded_on` and moves a
  vanished recorded role to `record.orphans`.
- A migration can be complete: skill, record, and the source kind's generated native
  definition. The target's native definition still comes from
  `install.sh --target <kind>`.
- An older CLI writer drops the record on its next sync. Shipping the CLI with the skill keeps
  the skew to one run; the next setup Step 5 rebuilds the record.
- The record write races the supervisor poll. No lock is taken: a lost write costs intent
  metadata, never routing, and setup re-records it.
