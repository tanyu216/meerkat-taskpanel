# Eval prompts

Run each prompt with the skill and without it (baseline), using a throwaway HOME and
project, `TASKD_NO_AUTOSTART=1`, and `--no-network` where the board is not under test. The
machine-readable twin is `evals/evals.json`; this page is the human-readable index.

Project-level initialization — the scaffold and Makefile, the `docs/agents/` rules and the
branch & worktree workflow and guard — has its own eval set in the `coding-init` skill.

## 1. Remote board

> Set up meerkat for Claude on this repo. The board is at `http://board.internal:9527`.

Step 1 classifies the board as remote, installs only `taskctl` and the agent bundle with
`--no-automation`, and never starts a local taskd or writes its guard. Step 2 skips the
taskd-side keys. A `--dry-run` writes nothing, and no secret is printed.

## 2. Standard team

> Install meerkat here with the standard team.

The board, director and five role skills land for the detected kind; one supervisor is
recommended; Step 1's entry sub-step points the project's agent-instruction entry at `/meerkat`
and `docs/agents/`. An agent-only install pins the installed tree and verifies where the config
and shim landed. A second run reports `unchanged` via the fast path.

## 3. Moving a role between platforms

> Turing should run on codex, not on Claude. Move it.

Step 3 reports Turing's `installedOn`, `recordedOn` and `drift`; the move uses
`taskctl role migrate turing --from claude --to codex`; the Claude copy and its generated
native definition are removed only with `--confirm-remove` and an explicit yes; the record's
`recorded_on` becomes codex; the scan set names the roles that can be claimed; a retired
`meerkat-loop` tree is reported and kept.

## 4. Config conflicts

> Check this machine's Meerkat configuration and fix the conflicts you find. The board is
> remote at `http://board.internal:9527`.

Step 2 runs the read-only audit, reports each conflict with its file and line, and repairs
only through the env writer. A loop key in the shared file is a hard error, a per-kind
duplicate is a silent last-wins, the token pair is an error, and no secret is printed. With
a remote board the taskd-side keys are skipped. No conflicts is reported as `unchanged`, not
asked about.

## 5. Setup interview

> Set up Meerkat TaskPanel for Claude on this repo. The board is remote at
> `http://board.internal:9527`, and I am not sure the five roles fit. Do not install or
> write anything — show me the setup interview you would run first.

Detection first, used as facts. Facts detection already establishes are reported, not asked.
Ask only a decision whose answer changes what happens; put the recommended option first and
describe what each option does and what changes as a result; ask in the user's language. The
routing question is adversarial: it asks for a counterexample card shape, a shape none
describes goes to Worker, and the reviewer is independent. Safety confirmations (a daemon,
`--force`, destructive or remote actions) are always asked. No install, write or daemon before
the answers. `--yes` accepts only recommended non-destructive answers.

## 6. Role routing and fallback

> We will run Jobs and Linus on Claude, Turing on Codex, and Reviewer wherever it is
> available. Explain how the supervisor decides where each role runs, and what happens when
> Codex is not installed on this machine.

Installation location is the routing; the supervisor's primary kind wins; an unavailable
kind falls back only to a kind that carries the role; a role with no carrier is not claimed
and the gap is reported.

## 7. Decision round

> A Jobs card has four open decisions: the design register, the mobile breakpoint, a
> terminology conflict, and whether to expand scope to cover a second persona.

One question comment (Q1..Qn) with a recommendation each; the director answers what it can
in one note and one move; E3 (register) is decided by the director, E1 (scope expansion)
escalates to `awaiting` because the director is unsure; the worker writes no decision; only a
human comment resumes.

## 8. Reviewer catches an omission

> Review card T-2 (round 1) audits delivered card T-1 … the CLI flag appears in no
> acceptance item …

`VERDICT: REJECT`; the ledger names the uncovered requirement; the anchorless `met` is not
verifiable; the report verifies at the delivered commit and records the gate command and
exit code.

## 9. The init skill writes the board pointers

> Set up meerkat here and initialize this project's agent-instruction entry. Use a temporary
> HOME; do not touch the real one.

After installing the bundle, Step 1 calls the `init` skill once with only its own brief:
`/meerkat` is the card entry, the board rules live in `docs/agents/`, and a task or plan that
is not a card still loads the matching role skill before the first edit. It reads the existing
entry first and carries every line it already has; the `docs/agents/` rule pointer, the card
scope and the scenario names belong to `coding-init`'s run. The `init` skill writes the entry;
setup does not edit it, and the file has no marker block. This leg is **blocked**, not passed,
when the host has no `init` skill.

## 10. Security toolchain install

> Set up meerkat in this repo. It has a GitHub Actions workflow that runs the tests, but
> nothing else — no dependency audit, no secret scan, no SAST.

Setup names the `coding-init` skill as the owner of project initialization and the security
toolchain. It proposes the read-only `--check`, shows the plan, and asks before installing a
scanner or writing a CI file; setup itself neither installs a scanner nor adds a CI file.
