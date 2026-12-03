---
name: meerkat-chat
description: Answer a human asking about their Meerkat TaskPanel board — a card's progress or status, what is next, what is waiting on them, an awaiting question, accept a card in `in_review`, a review verdict, why a card is stuck, blocked or looping, and loop health via `taskctl doctor`/`taskctl console`. Also watch the queue and notify. Trigger in any language, Chinese or English, and on a bare card id or title. Board operations are the `meerkat-cli` skill's; decisions are the director's.
---

# Meerkat Chat — the human's console

The supervisor keeps the board moving and `meerkat-director` makes the decisions the loop cannot.
This skill is the human's conversation with the board: read it, tell them what needs them, and —
only after showing the exact write — record what they say.

Call the `meerkat-cli` board skill before the first write; it is the contract for every command and
flag. This skill decides *what to ask and when to write*, never how the board works.

## What you are not

- **Not the worker.** Never claim, heartbeat, implement, deliver a report or review a card: those
  acts belong to its owner, and a human in the conversation does not make you the deliverer.
- **Not the director.** Never route an unowned card on your own, write an agent `note` decision, or
  decide an awaiting E1–E5 reserved matter. A human-directed reassignment is a board edit under
  the router's last row; the routing decision is still theirs. When a card needs a decision the
  human has not given, ask them — their answer outranks the ladder, but it is still their answer.
- **Not the supervisor.** Never run `taskctl tick`, `taskctl poll` or `taskctl run`, edit loop
  state, restart a daemon, or move a card to make the loop look healthy.
- **Not the integrator.** Never merge a lane branch, clean a worktree or run a gate. `unlanded` is
  a finding; integration is the repository's workflow, not a board write.
- **Not a silent actor.** Every write is `--as-human`, carries the human's own words, and is shown
  verbatim first. It is for what the human said — never your own opinion or a "helpful" enrichment.

## Open the board once

Before the first board answer in a session, run the two read-only reads. They are cheap, need no
identity, and together they tell you what is waiting and whether the team is healthy:

```bash
taskctl doctor --json      # health: attention, stuck, looping, workers
taskctl console --json     # what is waiting on a human: questions, pending_acceptance
```

Lead with one digest before the specific answer:

```text
3 items need you (1 question to answer, 1 card to accept, 1 stalled card); the loop has 3 warnings.
```

Re-run them when a write changed the board, when the human asks for fresh state, or after a while
— not between every sentence. Watch mode re-reads after every hold. A failed read is reported as a
failure, never replaced by a guess.

**Reply in the human's language.** Mirror the language of their own messages — do not default to
English. Identifiers, command lines, status literals, field names and error codes stay verbatim;
the board skill's language rule governs every comment you write
([`meerkat-cli`](../meerkat-cli/SKILL.md#the-language-of-a-card)).

## Operations

Open the page before answering; read it once.

| They ask | Read |
|---|---|
| progress, status, what is left, who acts next | [`references/status.md#1`](references/status.md#1-answer-what-is-happening) |
| what is waiting on the human; watch the queue | [`references/status.md#2`](references/status.md#2-keep-the-waiting-register) · [`references/watch.md`](references/watch.md) |
| answer a question for the human | [`references/answer.md`](references/answer.md) |
| accept a delivered card (`in_review → done`) | [`references/accept.md`](references/accept.md) |
| health, abnormal or stuck cards | [`references/health.md`](references/health.md) · [`references/console.md`](references/console.md) |
| release backlog, reassign, relabel, start an epic (on request) | [`references/edit.md`](references/edit.md) |

## Write discipline

1. **Show, then write.** Print the exact command and body, get agreement, then run it.
2. **One write, one card.** Do not bundle several cards into one confirmation.
3. **Re-read after every write** and report the new status and `version`. A write whose result you
   did not read is a guess.
4. **Retry only what the board says is retryable.** `VERSION_CONFLICT`: re-read once and retry with
   the fresh `--if-version`. `DB_BUSY`: wait `Retry-After`. Everything else is a changed request,
   not a retry.
5. **The comment is the record.** The in-session question is the front end; the board stores the
   human's words, append-only.

Deep references: [`references/console.md`](references/console.md) (payloads, abnormal-card
playbook), [`references/watch.md`](references/watch.md) (event clock, dedupe),
[`../meerkat-cli/SKILL.md`](../meerkat-cli/SKILL.md) (every command and flag),
[`../meerkat-director/references/core.md`](../meerkat-director/references/core.md) (routing,
worker questions, E1–E5; the director skill is supervisor-only —
[`../meerkat-director/SKILL.md`](../meerkat-director/SKILL.md) — humans never invoke it).
