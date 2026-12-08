# 0051 — taskctl's exit codes are a ladder, and a failure prints one line

- **Status:** Proposed (2026-12-04) — recorded by TP-0579.
- **Context:** `taskctl` had three failure exits — `0` ok, `1` runtime, `2` usage, `3`
  `export md --check` differences, `78` `EX_CONFIG` — and an agent could not tell a network
  fault from a refusal without parsing prose. Yet the CLI's primary caller *is* an agent:
  it branches on what it can observe, and a retry (network) and a self-correction
  (validation) are different next actions. Domain errors already carry a stable `code`, but
  no code→exit mapping, and auth refusals have no code of their own — the server answers
  them as `VALIDATION_FAILED` at HTTP 401/403 with `details.reason`. The default human
  rendering was a multi-line block (`CODE: message`, detail lists, `try:`/`or:`/`fix:`
  lines), which hides the one actionable sentence a script's log wants to keep.
- **Decision:** The exit ladder is
  `0` ok · `1` general · `2` network · `3` auth · `4` not-found · `5` validation ·
  `6` notable outcome · `78` `EX_CONFIG`.
  - The mapping is **total and deterministic** (`foundation/transport/errors.mjs#exitCodeFor`):
    the CLI's own vocabulary by code (`CLI_IO` → 2, `CLI_USAGE` → 5), every other
    `DomainError` by its HTTP status (401/403 → 3, 404 → 4, 400/409/413/422 → 5), anything
    else → 1. The status is the honest classifier for wire errors precisely because auth has
    no code and codes are frozen; the code-first step keeps `CLI_IO`'s *default* http (400)
    from misreading a transport fault as bad input. Frozen by
    `test/contract/cli-exit-codes.test.mjs`.
  - `3` changes meaning: usage moves to `5` (typing an unknown flag *is* argv validation),
    and the old "differences" exit becomes `6` — a completed command's notable **outcome**,
    not a failure class (`export md --check` stale cards; `issue wait` timeout/escalated/moved,
    read `outcome` from `--json`). The loop already reads `outcome`, not the number.
  - A failure renders as **one actionable line** — `CODE: message — try: <hint.command>`
    (else `— fix: <hint.fix>`). `--debug` (a new global flag) appends the chain: the redacted
    payload as JSON, the secondary hint routes, the detail lists, and each `cause`, bounded.
    `--json` output is byte-identical with and without `--debug`: the envelope already
    carries the payload.
- **Why:** A layered code turns "read the message and guess" into a branch table for the
  caller that runs unattended; the one-line default is the copy a transcript or an SLA log
  can keep without noise. Status-classified auth keeps the frozen error vocabulary intact —
  the alternative (a new auth code) would touch every refusal site and the API contract for
  no new fact.
- **Considered options:**
  - A new auth `DomainError` code: a published-code change across the server's auth surface —
    the one thing this card may not do.
  - Keeping usage at 2: it would share a number with network, the class agents most need to
    retry on; the ladder's six slots are exactly the decisions a caller makes.
  - Freezing exit codes in the CLI contract snapshot: the snapshot freezes surface shape;
    the ladder's source of truth is `CLI_EXIT` and its guard is the contract test — a second
    copy in the checker would be one more table to drift.
- **Consequences:**
  - **Breaking** for anything that branched on the old numbers: usage 2 → 5, the delivery
    gate's refusals 1 → 5, not-found 1 → 4, network 1 → 2, `export md --check` /
    `issue wait` outcome exits 3 → 6. `cli.md` names the ladder (the CLI contract test reads
    it), the snapshot carries `--debug`, and docs/projects.md, docs/roles.md and
    capabilities.md name the new numbers.
  - `78` is unchanged on purpose: systemd pins `RestartPreventExitStatus=78`.
  - 0043's "an unknown flag is a usage error (exit 2)" prose records what that decision said
    at the time; the number this ladder gives an unknown flag is 5.
