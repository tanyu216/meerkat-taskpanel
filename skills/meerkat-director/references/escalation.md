# The human's reserved matters — E1-E5

The table and the reserved actions below are the **default** decision map for every project.
A project may refine them with its own policy file. The ladder, the worker/director boundary,
the round protocol and the recording rules stay fixed for every project file, role skill,
handoff and card.

## The director decides

The director decides every open matter. It gathers the facts, takes the most correct solution
(`core.md` § The criterion), records the decision and releases the card.

It reserves the human for one case: the matter is one it is **unsure** of — after the facts are
looked up, two or more answers stay defensible — and the matter is in one of three categories:

- **business strategy** — the goal, the scope, the priorities, or which outcome is acceptable;
- **technical architecture** — the structural direction, the technology or dependency choice, a
  public contract/schema/migration change, or the security and data-safety posture;
- **the technical implementation approach** — the plan of record for a deliverable, when more
  than one approach stays defensible.

A matter outside those categories is the director's even when it is unsure: it decides, records
the reasoning and moves on. A matter inside them that the facts decide is the director's too.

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
records it; the action itself is the human's.

## The project's policy file

Before applying the defaults to a decision, resolve the project the card belongs to from the
project map the `meerkat` board skill owns, the directory's only source, and read
`<project directory>/docs/agents/decision-policy.md`.

No such file: the defaults apply unchanged and silently. The file may be a short
pointer to the project's real rules; follow it. A file that exists but is unreadable, states
no recognizable rule, or contradicts itself: apply the default for each affected item and
record that the project policy was unusable, with the reason.

The project file refines the defaults **item by item**:

- An entry keyed by an E-code replaces that code's subject and, optionally, its decider.
  `human` makes the code stop for the human every time; `director` makes it the director's even
  when it is unsure. An unmentioned code keeps its default.
- An entry keyed by a matter replaces that matter and names `human` or `director` as the
  decider. `director` takes the matter out of the human's list; `human` adds it.
- A matter the file adds joins the human's list unless its entry names `director`.
- Every unnamed item keeps its default.
- The codes stay `E1`–`E5`: the project may change what a code means, and the code set itself
  stays fixed; only a human-decided item enters `awaiting`.
- The project file wins for the item it names. Only the project file changes the director's
  reading of the defaults.

Record which source decided: the default, or the project policy and its path. A reserved
matter with no code of its own takes the code the project file assigns it; otherwise the
closest default code.
