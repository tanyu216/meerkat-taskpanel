# 0037 — The director may append a criterion

- **Status:** Proposed (2026-11-20)
- **Supersedes:** the goal/criteria authority clause of
  [ADR 0027](0027-evolution-is-a-card-kind.md) — a person still freezes the goal, the initial
  criteria, the evaluation commands and the safety cap, and the director gains one bounded
  authority, the criterion append. The kind, the shape, the evaluation gate, the replan and
  the budgets are unchanged; ADR 0027 stays *Proposed* and its status line points here.
- **Relates to:** ADR 0009 (a cycle stops at a human decision), ADR 0023 (the director is
  read-only), `docs/evolutions.md` § Decision authority, and the project's E2 carve-out in
  `docs/agents/decision-policy.md`.
- **Context:** Each round's synthesis review judges the frozen criterion list. When the goal
  names a property the list leaves unmeasured, the only repair was a person: the director may
  propose, never write. That turns every such gap into an escalation, and the cycle stops for
  a decision the agent reading the goal and the evidence is best placed to make. The list is
  append-only by trigger, so an append is additive: it can add coverage but can never rewrite
  an existing judgment.
- **Decision:** The **director** — the actor whose id is `DIRECTOR_ACTOR_ID` (`"Director"`),
  whichever platform kind its lane runs as — may append criteria to an evolution's brief:
  - **1..3 per update** (`EVOLUTION_CRITERIA_APPEND_MAX = 3`), refused above that with
    `VALIDATION_FAILED`, `details.field = "criterion"`;
  - the existing **128 total** ceiling still applies (`EVOLUTION_CRITERIA_MAX`), enforced by
    the domain builder and the shape trigger;
  - each append writes `evolution_json.criteria` **and** `acceptance_json` through the existing
    path — no new column, route, flag or wire field; the `acceptance_changed` and
    `task_updated` activity rows carry the actor, and the replan skill requires the append to
    be named in the round's `decision` comment;
  - an appended criterion evaluates as `review`; a `command:` stays a person's freeze, so no
    agent-authored shell gains execution authority;
  - the goal, the evaluation commands, the safety cap, the create/freeze path and every other
    agent stay human-only, and a non-director agent's append is refused;
  - `in_review` and terminal keep the baseline lock (`ACCEPTANCE_LOCKED`) for the director too.
- **Why:** A criterion is a measurement of the goal, and the replan turn is where the goal is
  read against the evidence. Bounding the append at three keeps one decision small enough to
  be reviewed in the next round, and append-only storage means a wrong append is repaired by
  a later criterion or a new evolution rather than by an edit to the frozen record.
- **Consequences:**
  - The criterion list can grow without a person in the loop, so the total ceiling (128) and
    the per-update bound (3) are what keep a round's review bounded; 128 is a maximum, not a
    target, and a goal that needs more is split across evolutions.
  - The acceptance and report ceilings were raised to 192 items / 256 KiB in the same
    programme (ADR 0027's vocabulary update) so 128 criteria, a review checklist and evidence
    all fit one round.
  - An append cannot be deleted. Its audit is the two activity rows (actor `Director`) plus
    the `decision` comment naming the criterion, its evidence and its evaluation method.
  - The director still cannot reword a frozen criterion; a wording that must change is the
    person's E2 decision.
- **Alternatives:**
  - **Keep criteria human-only.** Rejected: every unmeasured property of the goal stalls the
    loop on an escalation the director's evidence already answers.
  - **Let the director amend a criterion.** Rejected: the frozen list is the round's judging
    key; rewriting it would let the planner move the target it is judged against.
  - **Let the director append without a per-update bound.** Rejected: one turn could exhaust
    the 128 ceiling with unplanned text; the small bound keeps each append a reviewable step.
  - **Let the director set a `command:` on an appended criterion.** Rejected: a command is
    executed by the reviewer; only a person's freeze may introduce one.
