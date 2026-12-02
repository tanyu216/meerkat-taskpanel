# 0044 — The CodeQL check-run threshold stays at High or higher, matching TS-42

- **Status:** Proposed (2026-12-02) — recorded by TP-0548.
- **Context:** v0.4.0 PR #7 reported 23 new CodeQL alerts (8 high, 15 medium) and its
  `CodeQL` check run failed while the `SAST (CodeQL)` job and `security-success` were green.
  The alerts accumulated on `main..dev` and were attributed to the release PR because the
  diff was large; 10 are test-only, 10 are false positives (the client's own token-to-board
  transport, local runtime-pointer probes, verifier pattern matches) and 3 are accepted
  local-state check-then-use patterns. TS-42 records strict CI for the scan gate's arms;
  CodeQL's pull-request check is outside that verdict (`docs/tech-spec.md`
  § Security toolchain). The operator token has no `security_events`, so the dismissals must
  be applied in the GitHub UI.
- **Decision:** The repository's code scanning check-run failure threshold is recorded at
  **High or higher** — GitHub's documented default. The PR #7 failure on 8 high alerts and no
  critical ones is consistent with it and bounds the then-current setting at or below High; a
  value stricter than High (Medium or higher, All) is set to High to match this record. High
  and Critical new alerts fail the `CodeQL` pull-request check; Medium and below warn. An
  alert is dispositioned in GitHub's code-scanning record with `false positive`, `won't fix`
  or `used in tests`, plus a comment naming the reason; the procedure is
  [`docs/maintenance/codeql-triage.md`](../maintenance/codeql-triage.md). The
  threshold matches TS-42's posture — High and Critical block — while the enforcement points
  differ: TS-42's `SCAN_STRICT` switch is the `security-success` verdict, and the CodeQL
  threshold is a repository setting with no API this repository grants its workflows. A
  change to it is an E4 recorded decision, never a workflow edit.
- **Why:** The 23 alerts were alert quality, not a threshold set too low. Triaging them to
  zero new open alerts makes the check green without weakening the posture. Loosening to
  *Only critical* would let a High production finding through while TS-42 still blocks High
  dependency advisories — a posture the repository would then have to explain. Setting it to
  *None* would make the SAST check advisory while the release checklist says every check is
  green.
- **Considered options:**
  - *Only critical*: inconsistent with TS-42 and with the SAST arm's purpose.
  - *None*: turns the check into a report and contradicts the release discipline.
  - Requiring the `CodeQL` check through a branch ruleset (`security_alerts_threshold` on a
    code-scanning rule): a stronger posture change, feasible, but out of this card's scope;
    recorded here as a possible future decision rather than made now.
- **Consequences:**
  - A new High or Critical alert in product code still fails the pull-request check and is a
    release blocker by the release checklist.
  - CodeQL alerts are not covered by `scripts/security/waivers.json`; that ledger waives
    dependency advisories only.
  - A dismissed alert is closed across branches, and a re-scan does not recreate it for the
    same code; it can be reopened.
  - The check is not a branch-protection required check today, and this decision does not
    add one.
