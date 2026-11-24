---
name: meerkat-chat
description: Use this skill whenever a human asks about their Meerkat TaskPanel board in a live agent session — the progress or status of a task card, what is left or what happens next, who is on it, why it is stuck, blocked, looping or otherwise abnormal, what is waiting on them, an awaiting question that needs a reply, a card in `in_review` waiting for acceptance (`in_review → done`) or a review verdict, an evolution card's round, criteria, checkpoint or hold, and the loop's health (`taskctl doctor`, `taskctl console`). It can also watch the waiting queue — keep checking and notify the human when a card needs them — without writing anything. It also writes on the human's behalf — reply to an on-card question, accept a delivered card, release backlog work, and triage abnormal cards — showing the exact comment or move before it is written. It replies in the human's language, whichever language that is. Trigger in any language the human writes in, including Chinese, English or a mix, and on a bare card id or title when the human is asking about it. Board operations themselves are the `meerkat` skill's; the decision authority is the supervisor-only `meerkat-director` policy, which humans never invoke.
---

# Meerkat Chat — the human's console

The supervisor keeps the board moving and `meerkat-director` makes the decisions the loop cannot.
This skill is the human's conversation with the board: read it, tell them what needs them, and —
only after showing the exact write — record what they say.

Call the `meerkat` board skill before the first write; it is the contract for every command and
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
([`meerkat`](../meerkat/SKILL.md#the-language-of-a-card)).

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
[`../meerkat/SKILL.md`](../meerkat/SKILL.md) (every command and flag),
[`../meerkat-director/references/core.md`](../meerkat-director/references/core.md) (routing,
worker questions, E1–E5; the director skill is supervisor-only —
[`../meerkat-director/SKILL.md`](../meerkat-director/SKILL.md) — humans never invoke it).
