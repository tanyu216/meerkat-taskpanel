# Security checklist — the reviewer's manual audit

Read this beside `SKILL.md`. Every row gets a disposition and an anchor: `met` (how checked),
`not_met`, or `n/a — <reason>`; a blank row is an omission. Tier 1 covers every code-changing
card, Tiers 2–3 the surface it changes; a documentation-only card records one `n/a — <reason>`
per tier. The change supplies evidence; you classify rows.

The verdict carries the table: a blank row, an unwalked tier or a missing table is a
`REJECT`, whatever the code's quality.

The list is a floor, not a ceiling: a security check the surface calls for and no row names is
still yours — run it with any available read-only method. An extra security finding can block APPROVE.

## Tier 1 — core (always)

| # | Topic | What proves it |
|---|---|---|
| C1 | Authorization / ownership | caller role and owner checked on every read/write; request ids validated; a list returns only the caller's tenant rows |
| C2 | Validation and encoding | boundary validation; parameterised queries; escaped raw-HTML sinks; trusted template values |
| C3 | Secrets and configuration | secrets out of the change, fixtures, logs and errors; values from configuration; env files untracked |
| C4 | Injection and sinks | SQL, shell, `eval`, `Function`, template compilation; child processes take argument arrays |
| C5 | Path traversal and file access | user paths resolved under one root; upload size and type limits; static serving inside its directory |
| C6 | SSRF and outbound calls | host from an allowlist; redirect limit and timeout; metadata endpoint excluded |

## Tier 2 — OWASP Top 10 (2025)

See https://github.com/OWASP/Top10 and https://owasp.org/Top10/2025/. Record each row's
method: `review`, `test` or `manual`.

| ID | The question this change raises |
|---|---|
| A01 | Broken access control — action outside its role or tenant? SSRF sits here in 2025. |
| A02 | Misconfiguration — defaults, headers, verbose errors, open admin paths? |
| A03 | Supply chain — unwaived advisory, unpinned dependency or build input? |
| A04 | Cryptography — weak algorithms, missing transport or at-rest encryption? |
| A05 | Injection — SQL, command, template or HTML from untrusted input? |
| A06 | Insecure design — a business-flow guard missing, not mistyped? |
| A07 | Authentication — session, token, password or multi-factor handling? |
| A08 | Integrity failures — unsigned artefact, untrusted deserialisation? |
| A09 | Logging and alerting — a security event with no trace or alert? |
| A10 | Exceptional conditions — an error path that leaks, skips a check or fails open? |

## Tier 3 — OWASP ASVS, chapter level (ASVS 4.0.3; map 5.0 by chapter name)

Read the target level in `docs/tech-spec.md`; with none recorded answer at **L2**, recording the
default as the reason. The recorded level wins.

| Chapter | The question at the target level |
|---|---|
| V1 | Threat model and design — current? |
| V2 | Authentication — enrolment, credentials, recovery, multi-factor? |
| V3 | Session management — cookie flags, timeout, rotation, logout? |
| V4 | Access control — deny by default, least privilege, no insecure reference? |
| V5 | Validation, sanitisation and encoding — every input and output? |
| V6 | Stored cryptography — key management and algorithm choice? |
| V7 | Error handling and logging — no secret in errors, an audit trail? |
| V8 | Data protection — classification, retention, no personal data in logs? |
| V9 | Communication — transport encryption, certificate validation, no plaintext? |
| V10 | Malicious code — no backdoor, no unbounded deserialisation? |
| V11 | Business logic — anti-automation, sequencing, no abuse of a flow? |
| V12 | Files and resources — upload, download, path handling? |
| V13 | API and web service — authentication, method and content-type rules? |
| V14 | Configuration — dependency inventory, secrets, build and deploy hardening? |

## Recording a finding

`<source: row / standard / advisory or rule id> · <severity> · <disposition> · <anchor>`

An unwaived high or critical, an unresolved ASVS row at the target level, or a committed secret
is a REJECT unless the decision ladder accepts the risk under E4; an incomplete row table is the
same REJECT. A committed secret is rotated and purged rather than waivered. A `.vue` or Svelte
component has no static extractor: answer C2 and C4 by hand and record `n/a — no extractor`.
