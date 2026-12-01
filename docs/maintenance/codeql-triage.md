# CodeQL alert triage

How a CodeQL alert is dispositioned, and the one repository setting behind the pull-request
check run. CodeQL is the SAST arm of the security toolchain (`docs/tech-spec.md`
§ Security toolchain); it uploads findings to GitHub code scanning and is **not** part of the
`security-success` verdict, whose arms are the dependency audit, the secret scan, the SAST
job and the SBOM.

## Where an alert is recorded

- The **Security → Code scanning** list is the alert ledger. A pull request's new alerts are
  the check run's annotations: the `CodeQL` check run's summary links
  `?query=pr%3A<number>` and carries one annotation per new alert (path, line, rule title,
  severity).
- A **dismissal is the record.** GitHub keeps the reason (`False positive`, `Won't fix`,
  `Used in tests`) and the optional comment on the alert, closes it across every branch, and
  a later scan does not recreate the same alert for the same code. The comment carries the
  concrete reason — name the constraint (test-only, owner-written local state, intentional
  transport), not just "not a bug".
- The alert list is not exported into `docs/`: one release's per-alert dispositions are a
  one-off record and belong in that card's report and in GitHub, not in live documentation
  (`docs/README.md` § On `docs/verify/`).

## The dismissal reasons

| Reason | Use it when | Examples from this repository |
|---|---|---|
| `False positive` | The query's model does not match the code: the sink is not a security boundary, or the "taint" is the owner's own credential or local state. | the client reading its 0600 token file and sending it to the configured board; a verifier regex that extracts `.vue` blocks rather than sanitising HTML; a `github.com` substring used only to pick tooling |
| `Won't fix` | The finding is a real pattern but the risk is accepted: a check-then-use on a single-writer local file, where a race changes no privilege and has a benign fallback. | the loop-id file under the 0700 state directory; the markdown export's growth guard; the role catalog's size cap |
| `Used in tests` | The code is test-only: a test file, a test harness, or a verification script that never ships. | a fixture reading its own temp state; a harness spawning `bash` with its own `ROOT` constant; probing a board the test just started |

A dismissal that is really a production defect is not a dismissal: file a bug card and fix it.

## The check-run failure threshold

- The `CodeQL` check run fails when the analysis introduces new alerts at or above the
  repository's threshold. The setting is **Settings → Code security → Code scanning →
  Protection rules → Check runs failure threshold**.
- This repository records **High or higher** (GitHub's default): High and Critical fail the
  check; Medium and below warn. That matches TS-42's High/Critical blocking posture. If the
  settings UI shows a stricter value (Medium or higher, All), set it to High or higher so the
  posture matches this record.
- The setting is a repository setting, not workflow code: no workflow file can read or set
  it, and this repository grants its workflows no `administration: write` to configure a
  code-scanning ruleset instead. A change is a security-posture decision (E4) and a recorded
  decision; see [ADR 0044](../adr/0044-codeql-alert-threshold-matches-ts-42.md).
- The check is **not** a branch-protection required check today: `main` requires
  `ci-success` and `security-success` (`docs/ops/publishing.md` §3.3). The release pull
  request's checklist still says every check is green, so a red `CodeQL` check is a release
  blocker by discipline, not by the protection rule.
- GitHub's documented default fails security alerts at High or higher and other alerts at
  Error. A threshold of *Only critical* would let a High production finding through while
  TS-42 keeps High dependency advisories blocking; that inconsistency is why the recorded
  value is not *Only critical*.

## Applying the dismissals

A fine-grained GitHub token needs **Code scanning alerts: Read and write** — the REST
permission behind `security_events` — to read and dismiss alerts:

```bash
gh api "repos/<owner>/<repo>/code-scanning/alerts?state=open&per_page=100"
gh api -X PATCH "repos/<owner>/<repo>/code-scanning/alerts/<number>" \
  -f state=dismissed -f dismissed_reason="used in tests" \
  -f dismissed_comment="test fixture reading its own temp state"
```

The three API values are `false positive`, `won't fix` and `used in tests`. Without the
permission — a token with no `security_events` answers HTTP 403 — the dismissals are done in
the web UI at `/security/code-scanning?query=pr%3A<number>`, and a lane with that token cannot
read the alert state back.

## Verifying

After the dismissals, re-run the analysis on the same diff (Actions → the failed
`security-scan` run → *Re-run all jobs*) and confirm the new `CodeQL` check-run conclusion.
A dismissed alert is closed across branches, so the pull request comparison sees no new open
alert; a result that reappears means the dismissal did not cover that alert.

On a pull request that has already merged, the annotated `CodeQL` check run is pre-merge and is
not recreated by a re-run (observed on PR #7, TP-0548). Verify instead from the re-run
workflow's `SAST (CodeQL)` job — `Successfully uploaded results` in its log — and its
`security-success` job, both green on the same head sha.
