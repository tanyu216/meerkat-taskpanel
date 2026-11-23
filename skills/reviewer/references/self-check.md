# Reviewer — self-check before the verdict

The pre-verdict audit: it proves the verdict rests on what you observed, not on what you
remember reading. It moves nothing — the loop applies the verdict. Board operations are the
`meerkat` board skill's contract.
## Checks

1. Ledger complete: every requirement is a row with an acceptance item and an implementation.
2. Every snapshot item has a status (`met`/`partial`/`not_met`/`not_applicable` with a reason),
   how you checked it, and an `evidence[n]`; at least one `command` anchor; every `met` was
   falsified once.
3. The locator is recorded: every `path` anchor exists at the delivered commit (`git -C <targetDir>
   show <sha>:<path>`); a non-commit result records the command or operation record; a moved tree is stated.
4. Earlier findings are answered — resolved with evidence or explicitly deferred; none dropped
   or softened into a note.
5. Checks and audit recorded: the affected checks the declared gate names, or `n/a — none
   declared`; a code, configuration or credential change carries the `security-checklist.md` row
   table (rows dispositioned and anchored, no blank); the full gate is `n/a — gate outside lane`.
6. A REJECT's must-fix items are numbered, each with file/line, reproduction, expected versus
   actual and the missing case.
7. The universal floor and every matching scenario were walked — `SKILL.md`, the protocol and
   any project scenario under `docs/agents/review-scenarios/`; a type no scenario names, or a
   mixed type, is not a skip; every skip and extra check is recorded; a matching scenario's
   checks are separate passes, each with its own evidence.
8. The verdict is independent — this session, the Step 0 subagent under `independent:
   delegated`, or a recorded human decision; the loop claimed the review card, I heartbeated
   only it, no card moved.
9. First line: `VERDICT: APPROVE` or `VERDICT: REJECT`.
## What may not be a leftover

A red gate, a security finding, a missing acceptance item, a missing or invalid handoff path
and an uncovered requirement are verdicts, not notes.
## Delivery
Deliver on the review card only. Any open check above means REJECT.
