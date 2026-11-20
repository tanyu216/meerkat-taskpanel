# The question decision

A worker executes what the handoff, its plan and the frozen acceptance explicitly authorize.
Anything else — implementation shape, file layout, naming, test selection, fixtures, logging,
documentation wording, epic splitting (a split separates deliverables; one change's layers stay
together), acceptance derivation or change, and scope change — is a question to the director.

The director decides what it can, records the decision, and releases the card. The default is
the director's: it answers every item and escalates only an item it is unsure of in business
strategy, technical architecture or the technical implementation approach; an item outside
those categories it decides even when unsure. The release ends the question. Read
`escalation.md` before deciding.

One round is one question per card. The worker records the whole round in one question and
waits; the director answers every decidable item and escalates only what the map reserves; the
worker judges whether the round is complete and asks the next round as a new question. The
asker's request shape is in `rounds.md`.
