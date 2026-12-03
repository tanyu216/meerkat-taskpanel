# Creating a card in this project

The full rules — scope, the acceptance modes, routing and attachments — are the installed
`meerkat-cli` skill's `references/scenarios/create.md`. This page records **only this project's
choices**. What it states wins over that manual; a topic it does not state falls back to the
manual. It is guidance, not board data: nothing stores it, `taskd` never reads it, and no card
inherits it. An explicit instruction from the human wins over this page.

## What becomes a card here

Adopt the default: **the work a role owns** — product design, development and architecture, bug
fixes and refactors, test design, regression, performance, independent review.

**Outside the roles is outside the board**: a question, a lookup, a one-off command, a scratch
experiment, the change being made in this conversation, or work the human is doing themselves.
This project adds neither a wider scope nor a narrower one.

## Choosing the acceptance mode here

There is **no project default.** State the mode explicitly when the card's context calls for
`off` or `human` — they are opt-outs from the default review-and-loop-close path. When the card's
context does not call for either, omit the mode and let the `auto` fallback apply.

A review card is always `off`. Do not add project-specific acceptance criteria anywhere else —
not to a project row, a configuration key, or a second local convention. If this project needs a
rule, write it here and keep it to the three words above.

## The description is Markdown

Write a card's `--description` as Markdown: at least one `##` heading plus a list, a table or a
code block; commands, paths and logs in fenced code; no HTML and no wall of plain text. The
minimal template lives in the skill's `references/scenarios/create.md` § "Write the description
as Markdown":

```md
## 目标
- 这张卡要达成什么
## 背景
- 为什么要做
## 范围
- 做什么，不做什么
## 约束
- 边界与依赖
## 验收
- 可观察、可核对的结果
```

This is an **author contract, not validation**: any string is still a legal description. The CLI
accepts it, `taskd` stores it, and the drawer renders it as Markdown — nothing rejects a card
whose description is plain text.

## Acceptance items and the gates here

Write each acceptance item as work the card can observe **in its own lane**: normally the
affected checks — the owning test files and the downstream suites the plan names, never the whole
suite (that is the remote push's, TS-34). Name the suites, never the command: an item that says
`npm run check` makes the lane run the whole suite and spend its turn on an environmental gap.
`npm run verify:docker` is the **push-time** gate (TS-34),
run by `.githooks/pre-push` and CI — an item that requires the worker to run it asks for
something the lane cannot observe, and a review that rejects for it spends a rework round on an
environmental gap. An item that must name the container gate says it is observed at push, not
delivered by the worker.
