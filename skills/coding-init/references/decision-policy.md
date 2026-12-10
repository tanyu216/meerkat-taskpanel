# The director's project rules

Step 4's second route. The `director` skill owns the decision policy. A project has
exactly one refinement hook: `docs/agents/decision-policy.md`, read before the default E1–E5
map is applied.

## The interview

Report the E1–E5 defaults and any entries the project already carries as facts. The default is
that the **director decides**, and the human takes an **unsure** business-strategy,
technical-architecture or technical-implementation-approach matter; destructive/irreversible
operations and release/deploy stay human actions. Ask one gate: "Does this project change any
of the director's five decision areas?" Recommended: no — keep the defaults and write nothing.
Only a yes opens the per-item questions, and only for the items the user names.

| Item | Default subject | Plain-language question |
|---|---|---|
| `E1` | business strategy / scope | What this project lets a card cover, and who changes that scope. |
| `E2` | the acceptance baseline | What counts as done and who may change it. |
| `E3` | design / aesthetic direction | The visual and interaction direction, and who changes it. |
| `E4` | security / data safety | The security posture and data handling, and who changes it. |
| `E5` | technical architecture and the implementation approach | The structural direction and the route to build a deliverable, and who changes them. |

For each named item offer four options with their consequences: **Keep the default
(recommended)** — the director decides, with the human backstop when it is unsure, and no entry
is written; **Change the subject** — the project's own wording; **Make it always human** —
`decider: human`, every such decision stops for a person; **Make it always director** —
`decider: director`, the director decides even when it is unsure. Then ask whether the project
has a reserved matter of its own that should join the human's list.

A project may change what an E-code means and may name `human` or `director` as the decider
for an item. It may not add a code, remove the ladder (`worker → director → human`), change
the round protocol or change the recording rules.

## What to write

Write **only the items the user changed** — never the full default table, and never a
wholesale copy. Each changed item is one line/entry:

```text
E1 — business strategy: <the project's subject>; decider: human
E3 — design / aesthetic direction: <the project's subject>; decider: director
<project matter> — <what it means>; decider: human|director
```

Items not written keep their default. A `decider: human` entry makes the item always human; a
`decider: director` entry makes it the director's even when unsure; `worker` is never a
decider.

If `docs/agents/decision-policy.md` already exists, merge rather than replace. Equivalent
content is `unchanged`; different content is shown to the user, backed up as
`<file>.bak-<timestamp>`, and merged only with consent. Never copy the installed
`director` skill's default policy into the project; this file is the project's refinement, not
a second copy of the policy.

## What not to do

- Do not add a new E-code, a new ladder or a new decision kind.
- Do not write the default table into the project to "be explicit".
- Do not record a human decision as the director's, here or anywhere.
- Do not create another project hook: the director reads only this file.
