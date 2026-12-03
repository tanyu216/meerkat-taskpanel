# The human's reserved matters — E1-E5

The table and the reserved actions below are the default decision map. A project may refine
them with its own policy file; the ladder, the worker/director boundary, the round protocol and
the recording rules stay fixed.

## The director decides

The director decides every open matter: it gathers the facts, takes the most correct solution
(`core.md` § The criterion), records and releases the card.

It reserves the human for an **unsure** matter — after the facts are looked up,
two or more answers stay defensible — in one of three categories:

- **business strategy** — the goal, the scope, the priorities, or which outcome is acceptable;
- **technical architecture** — the structural direction, the technology or dependency choice, a
  public contract/schema/migration change, or the security and data-safety posture;
- **the technical implementation approach** — the plan of record for a deliverable, when more
  than one approach stays defensible.

A matter outside them is the director's even when unsure, and it records the reasoning; inside
them, one the facts decide is the director's.

## The default map

| Code | Question is about (default) |
|---|---|
| `E1` | business strategy — scope, priorities, the acceptable outcome |
| `E2` | the acceptance baseline — what counts as done |
| `E3` | design / aesthetic direction |
| `E4` | security / data safety |
| `E5` | technical architecture and the implementation approach |

The default decider is `director`. `E1`, `E2`, `E4` and `E5` add the human backstop above when
the director is unsure. `E3` stays with the director: it has no default human backstop, and a
project that wants one writes `E3 — …; decider: human`.

**Reserved actions.** Two actions are the human's to perform, whatever the decision: a
destructive or irreversible operation, and release/deploy. The director decides the content and
records it.

## The project's policy file

Resolve the project the card belongs to from the project map the `meerkat-cli` board skill owns,
the directory's only source, and read `<project directory>/docs/agents/decision-policy.md`.
There is no `decision-policy.md` in this skill's `references/`: the project's file is the only
copy, and this skill states the default it refines.

No such file: the defaults apply silently. A short pointer to the project's real rules: follow
it. A file that is unreadable, states no recognizable rule or contradicts itself: apply the default
per affected item and record that the project policy was unusable, with the reason.

The project file refines the defaults **item by item**:

- An entry keyed by an E-code replaces that code's subject and, optionally, its decider.
  `human` makes the code stop for the human every time; `director` makes it the director's even
  when unsure. An unmentioned entry keeps its default.
- An entry keyed by a matter replaces that matter and names `human` or `director` as the
  decider; a matter the file adds joins the human's list unless its entry names `director`.
- The codes stay `E1`–`E5`: the project may change what a code means, and the code set itself
  stays fixed; only a human-decided item enters `awaiting`.
- The project file wins for the item it names.

Record which source decided: the default, or the project policy and its path. A reserved matter
with no code of its own takes the code the project file assigns it; otherwise the closest
default code.
