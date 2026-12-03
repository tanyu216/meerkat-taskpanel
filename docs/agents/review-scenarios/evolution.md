# Scenario — Evolution synthesis review

**Applies to:** a `kind: evolution` card's synthesis review for one `delivery_round`.

This is this project's scenario under `docs/agents/review-scenarios/`. It adds to the
reviewer's built-in floors and its evolution synthesis refinement; it never weakens them. New
or changed scenario files are written through the installed `coding-init` skill's
project-rules step, never by a role or a card by hand.

## Checks

- **The live gate.** `docs/evolutions.md` § Evaluation gate is the authority; read it at the
  delivered sha. The reviewer reads this project's card trail, the current rollup, the
  children's reports and the round digest — it does not re-review the children's diffs.
- **Frozen criteria only.** The criterion list is the card's `evolution.criteria`, verbatim
  and append-only. A criterion the round did not address is a finding; a proposed rewording is
  a person's E2 decision, never a review edit. A criterion added since the previous round is
  legal only as the **director's append** (1..3 per update, ADR 0037): the `acceptance_changed`
  activity row names `Director`, and the round's decision comment names the criterion, the goal
  property it measures and its evaluation method.
- **Observable commands.** The evolution has no lane, so the review runs in the project
  directory (`taskctl project dir <id>`), after the increment landed where the project's gate
  sees it. Run every `command:<cmd>` criterion verbatim there, inside the turn timeout, and
  record `{kind:"command", cmd, exit_code}` plus its output. A command that needs an unmerged
  child worktree is `n/a — gate unobservable` and cannot be approved.
- **The rollup's two sections.** One line per **current** child with a `ref` (a canceled child
  is `not_applicable` with its reason); one line per frozen criterion **without** a `ref`.
  Detached historical children are not listed, and a criterion line that looks like a child is
  a finding.
- **The round ledger.** Every `partial`/`not_met` criterion in the round digest is covered by
  at least one must-fix item in this round; must-fix items stay in `round_digest`, never in the
  evolution's permanent acceptance.
- **The container, not a claimable card.** The card was started by the workflow pass, never
  claimed; a `backlog` draft or a held (`blocked` with an `evolution_*` code) card is not a
  reviewable delivery.
- **The project floor still applies.** `docs/agents/review-scenarios/meerkat-cli.md` (contracts,
  data, design, security, evidence, coverage) and the declared gate run as for any card.

## Blocks APPROVE

- A frozen criterion that is `partial`, `not_met`, missing, or `not_applicable`.
- A criterion that grew this round without an audited Director append (its `acceptance_changed`
  activity row and the decision-comment entry).
- A `command:` criterion with no matching command anchor, or whose note does not record the
  exit code/output actually observed.
- A review run from a child worktree, or an unobservable command treated as evidence.
- A criterion line carrying a `ref`, or a detached historical child listed as current.
- Must-fix items written into the evolution's permanent acceptance instead of the round digest.
