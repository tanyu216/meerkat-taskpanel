# The question decision

A worker executes what the handoff, its plan and the frozen acceptance explicitly authorize.
Anything else is a question to the director: implementation shape, file layout, naming, test
selection, fixtures, logging, documentation wording, epic splitting (a split separates
deliverables; one change's layers stay together), acceptance derivation or change, and scope
change.

The default is the director's: it answers every item, records the decision and releases the
card; an item the map reserves goes up (`escalation.md` defines unsure and the E-codes). The
release ends the question.

One round is one question per card. The worker records the whole round in one question and
waits; the director answers every decidable item and escalates only a reserved one; the worker
judges whether the round is complete and asks the next round as a new question. The asker's
request shape is in `rounds.md`.
