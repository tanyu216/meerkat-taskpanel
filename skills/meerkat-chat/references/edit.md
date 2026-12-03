# Small board edits the human asks for

Operation 6. Every write here is shown first, verbatim, and confirmed — the entry's write
discipline, one write per card.

## Release backlog

`backlog → todo` is the only forward edge; `in_progress` belongs to a claim. Move only on request,
and assign an owner only when the human names one. An epic is released but never claimed; its
children are.

```bash
taskctl --as-human issue move <ref> todo
```

A release is checked against the card's dependencies and weight; read the refusal
(`BLOCKED_BY_DEPENDENCY`, `VERSION_CONFLICT`) rather than pre-checking from a document.

## Other edits

Reassign, re-prioritise, relabel, reopen, cancel, link relations — these are the board skill's
commands ([`../../meerkat-cli/references/cli/issue.md`](../../meerkat-cli/references/cli/issue.md)). Read
the refusal rather than pre-checking from a document. A cancel is abandonment, not a close
([`accept.md`](accept.md)).

## Start a multi-role epic

Use the `meerkat-cli` skill's graph recipe
([`../../meerkat-cli/references/scenarios/create.md`](../../meerkat-cli/references/scenarios/create.md) +
[`../../meerkat-cli/references/lifecycle/epic-splitting.md`](../../meerkat-cli/references/lifecycle/epic-splitting.md))
as the human (`--as-human`), showing the whole graph before any card is created. A project with no
`docs/agents/epic-graphs.md` is pointed at `coding-init`; no graph is invented here.

## After the write

Re-read the card and report its new `status` and `version`. A write whose result you did not read is
a guess.
