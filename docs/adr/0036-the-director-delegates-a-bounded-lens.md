# 0036 — The director delegates a bounded lens

- **Status:** Proposed (2026-11-21)
- **Supersedes:** the "worker and director lanes stay subagent-free" sentence of
  [ADR 0019](0019-the-reviewer-may-spawn-one-review-subagent.md), for the director lane only.
  The reviewer's one fresh-context independence child, the untracked/one-shot position and the
  no-ledger rule all stand; ADR 0019's status line points here.
- **Relates to:** ADR 0023 (the director is read-only and keeps `Agent`), ADR 0027 (the
  evolution kind, its slices and its bounded checkpoint divergence), `docs/evolutions.md`
  § Decision rows and their probes, and `docs/scheduling.md` § The director lane.
- **Context:** The replan/checkpoint turn reads the goal against the frozen criteria and the
  round evidence. ADR 0027 bounds that divergence — at most five candidates, each with
  evidence, evaluation method and a disposition — but runs it entirely in the director's own
  context, which also carries the card, the increment, the history and the review. A single
  context asked to both remember the evidence and challenge it will echo its own reading: the
  goal-coverage question ("which property does the goal name that no criterion measures?"), the
  operational one ("which failure does this increment leave open?") and the falsifying one
  ("what evidence would disprove the plan?") are independent questions that improve when asked
  apart. The agent kind also already exposes a subagent mechanism, and ADR 0023 keeps it in
  the director's surface; the missing piece is the bound, not the tool.
- **Decision:** At a `replan` row — including the replan a `REJECT` synthesis review starts —
  and at a `checkpoint` row, the director may spawn **at most three one-shot lens subagents**,
  **one lens each**: goal coverage, operational failure, falsification.
  - Each lens receives the goal, the frozen criteria, the round digest and the evidence
    anchors, and returns **at most two candidates** as
    `{candidate, evidence anchor, evaluation method, why now}`. The lens output is input to the
    ledger, which keeps the skill's existing bound of at most five candidates.
  - The **parent verifies every anchor**, gives every candidate one disposition in the
    `decision` comment (created, declined, appended or escalated), performs **every board
    write** itself, and records the lens, candidate and adopted counts in that comment.
  - A kind whose runtime offers no subagent runs each lens **in-turn** under the same bounds,
    and the counts record that they ran in-turn.
  - Question, route, triage and intake rows start nothing: the shared header names one
    boundary — start nothing for this row, claim no card, move none to done, make every board
    write — and the delegation paragraph renders only on a replan/checkpoint row.
  - The lens child is one-shot, never resumed, not tracked in the supervisor's ledger, and
    takes no per-call cwd, so it neither inherits a worktree nor holds a concurrency slot. The
    director is one level: a lens delegates nothing further.
- **Why:** Three independent questions, asked in separate fresh contexts, surface a candidate
  the single evidence-loaded turn is least likely to produce — the property the goal names and
  the criteria miss. The bound is what makes it safe: at most three one-shot children, at most
  two candidates each, one parent that checks every anchor and owns every write. The parent's
  verification and disposition keep the audit on the board, where the decision comment already
  lives; the lens exists to widen the search, not to decide.
- **Consequences:**
  - One replan/checkpoint turn may spend up to three nested turns (token and wall-clock cost);
    no resume, no background work, no ledger row.
  - The prompt and the `meerkat-director` skill carry the same bounds; a runtime without
    subagents stays fully functional in-turn, with the same counts recorded.
  - No tool-surface or adapter change: the director lane already carries `Agent` (ADR 0023),
    and the read-only boundary is unchanged — a lens, like the parent, edits no file.
  - The parent is the only writer; a lens that returns a board mutation as "advice" has it
    dispositioned in the comment, never executed by the child.
  - The decision comment is the audit: lens, candidate and adopted counts, plus one
    disposition per candidate, in the same comment as the round's plan.
- **Alternatives:**
  - **Keep the divergence in-turn only.** Rejected: one evidence-loaded context cannot ask the
    goal-coverage question independently of its own plan, which is the gap this programme is
    for.
  - **Let the director spawn an unbounded fan-out.** Rejected: cost and recursion grow with the
    turn, and the board's record could not distinguish a considered lens from a brainstorm.
  - **Give the lens subagents board writes.** Rejected: the parent's decision comment is the
    audit; a child's write would be untraceable by the time the turn is reviewed.
  - **Restore the subagent ledger for these children.** Rejected as over-engineering: the lens
    is one-shot and its whole output is candidates the parent records; there is nothing to
    resume or reap.
