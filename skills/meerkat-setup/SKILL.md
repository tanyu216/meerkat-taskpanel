---
name: meerkat-setup
description: Install, upgrade, configure and extend Meerkat TaskPanel on this machine, one capability at a time — taskctl/taskd install and upgrade, taskctl/taskd configuration and conflict repair, moving Jobs/Linus/Turing/custom roles between agent platforms, and creating a new role from the shipped template. Use whenever the user runs /meerkat-setup or asks to set up, upgrade, repair, configure, migrate or extend Meerkat TaskPanel, even if they do not name the skill. Project initialization — system architecture design, scaffold, build entry, documents, docs/agents rules, worktrees — is coding-init's.
disable-model-invocation: true
---

# meerkat-setup

Four capabilities, worked as **four steps in a fixed order**, one step at a time:

1. **Install and upgrade** — `taskctl`, the local `taskd`, and the agent skill bundle.
2. **Configuration** — taskctl/taskd env layers, conflict repair and parameter tuning.
3. **Roles across agent platforms** — which kind carries which role skill, and moves.
4. **Create a role** — a new role skill in an installed agent tree, from the shipped template.

Load only the reference a step needs; detection runs once, before Step 1. This skill is
**command-only** (`disable-model-invocation: true`) because it installs software and writes
files. Card operations are the `meerkat-cli` board skill's contract. **Project initialization is
`coding-init`'s**: system architecture design, the scaffold and its Makefile build entry, the
project documents, the `docs/agents/` project rules, the agent-instruction baseline, the branch &
worktree workflow and guard, and the security toolchain. This skill installs and configures, points
at `coding-init` for those, and ships no copy of a role's prose.

In the commands below, `<skill-dir>` is the directory containing this `SKILL.md` and
`<checkout>` is the detected source tree. Run the bundled scripts and `install.sh` by
absolute path; the current working directory is the user's project. Ask questions in the
user's language; the skill source stays English.

## Flags

| Flag | Meaning |
|---|---|
| `--dry-run` | detect and plan only; no writes, no daemon, no env merge |
| `--json` | machine-readable report from the bundled scripts |
| `--project <dir>` | the user's project (default: cwd) |
| `--actor-kind <kind>` | the host kind; `all` when detection must cover every kind |
| `--checkout <dir>` | use this source tree instead of discovering one |
| `--home <dir>` | the home to inspect/install (a sandbox form; default: `$HOME`) |
| `--human-name <name>` | the fixed human name, rendered into `TASKCTL_HUMAN` |
| `--yes` | accept the recommended non-destructive answers only |

`--yes` never authorizes a daemon, a different existing file, a role the user did not name, or a
remote board the user did not name.

## How a run is structured

Run detection once, with autostart disabled so a probe never starts a board:

```bash
TASKD_NO_AUTOSTART=1 node <skill-dir>/scripts/detect.mjs --json --project <dir> --actor-kind all
```

Do not re-detect per step; re-read only the field that step needs. Then work Steps 1 → 4 in
order. Each step has three beats:

1. **Say the facts.** One or two plain-language facts from detection that decide this step,
   and what is at stake.
2. **Ask only what is still a decision.** Detection is the fact source: an answer it already
   establishes is reported as a fact, never asked. Ask only when the answer changes what
   happens next — the source, the target set, an upgrade, a repair, a platform placement or a
   role definition. State the fact that makes it a question in one plain sentence, then ask
   one decision at a time; put the recommended option first and label it `(recommended)`, so
   a bare "yes" accepts it. Give every option one or two plain-language lines saying what
   will happen and what changes as a result — the file written, the process started, the
   platform that then claims the card — not just the flag name; say what stays the same too.
   Ask in the language the user is writing in, even though this skill is written in English.
   A follow-up is allowed only when an answer opens a new real choice.
3. **Act, then report.** No writes before the answer. Report every action as `written` /
   `unchanged` / `skip` / `conflict`, then continue to the next step unless the user said
   skip or stop. Skipping is always valid; record `skipped` and do not nag.

**Safety confirmations are always asked**, even when detection says the end state is already
correct: starting or enabling the daemon or supervisor, `--force` replacing different
content, removing a source role copy, installing runtime hooks, and any destructive or remote
action. `--yes` accepts recommended non-destructive answers only.

### Fast path

When the request names no specific change (for example "set up meerkat"), a run may stop
early. After the single detection run, take the fast path only when the facts show the
machine and project are already set up: `missing` is empty, `actions` is empty, the fixed
human name is configured, and the agent-instruction entry already points card work at
`/meerkat` and the board rules at `docs/agents/`. Report every step as `unchanged` in one
short block, then go straight to **Verify and finish**. The fast path never skips a
safety confirmation. If the user names one capability or one change, run that step only and
leave the rest `skipped`. **The `docs/agents/` files and the entry's rules pointers are
`coding-init`'s**: this run does not compare or write them; report that project initialization
is available through `/coding-init`.

A later step may depend on an earlier one: a remote board removes the server half of Steps 1
and 2; the approved role set decides Step 3's write locations. `--yes` accepts the
recommended **non-destructive** answers only. It never authorizes starting a daemon,
replacing different content, removing a role the user did not name, or a remote server the user
did not name.

There is **no state file**. Every run re-detects: finished steps report `unchanged`, a skipped
step can be done later, and an interrupted run resumes without appending twice.

## 1. Install and upgrade

Read `references/install-upgrade.md`.

Compare `taskctl.version`, a local `server.health.version`, and `checkout.version` (numeric
`major.minor.patch`, never string order). Report the versions and locations as facts: equal
versions are `unchanged`; a newer source is the only reason to ask about an upgrade; an older
source is reported and never downgraded silently. Ask about the source only when more than one
is usable or none is; ask about the target kinds only when the install would widen beyond the
kinds detection already shows; ask for the fixed human name only when detection reports a
fallback. A source, token or name the user did not give is never assumed.

When `server.class` is `remote`, **skip the server entirely**: install or upgrade only
`taskctl` and the agent skill bundle with
`install.sh --target <kind> --no-automation`, and never write a taskd guard. When local,
propose `--target <kind>,server`, show the installer's `--dry-run` plan first, and ask
separately before starting or restarting the daemon. Never run a bare `install.sh`: its
default target is `all` (every kind plus the server), and it can start a daemon.

An agent-only run started from the source checkout writes `.env.<kind>` and the project map
into that checkout and points the shim and units at it. When the machine already has an
installed tree, pin the install to it:

```bash
MEERKAT_TASKPANEL_REPO=<home>/.meerkat-taskpanel \
MEERKAT_TASKPANEL_CONFIG_DIR=<home>/.meerkat-taskpanel \
MEERKAT_TASKPANEL_ENV_FILE=<home>/.meerkat-taskpanel/.env \
bash <checkout>/install.sh --target <kind> --agent-name <name> --dry-run
```

After the run, verify `kindConfig.programRoot`, `kindConfig.path`, `.env.<kind>` and the
shim's `exec node` line all name the installed tree.

Then point the project's entry at the board just installed. Call the `init` skill for the
project's agent-instruction entry once, asking only for the pointers this skill owns: card work
goes through the `/meerkat` board skill, the project's board rules live in `docs/agents/`, and a
task or plan that is **not** a card is still role work — load the matching role skill (`jobs`,
`linus` or `turing`) before the first edit. Read the existing entry first and carry every line it already has;
the `docs/agents/` rule pointer, the card scope and the review-scenario names belong to
`coding-init`'s run and stay untouched. Never write an entry yourself; report `skip` with the
reason when the host has no `init` skill. The entry is project content shared by every platform:
call `init` once, never copy it per platform.

## 2. Configuration

Read `references/config.md`.

Run the read-only audit:

```bash
node <skill-dir>/scripts/audit-config.mjs --home <home> --actor-kind <kind> --json
```

It reports the layering across process env, the shared `.env`, `.env.<kind>` and the shim:
hard errors the board loader will refuse, silent last-wins duplicates, mislaid loop keys,
the token pair, and deprecated keys. Every secret is shown as `<set>`. **No conflicts is a
fact**: report `unchanged` and ask nothing. When there are conflicts, show each with its file,
line and consequence, ask which to repair, and repair only through `configure-env.mjs` — a
different value is a `conflict` (exit 3) until the user consents to `--force`, and a mislaid or
duplicated key is removed with `--remove`. Keep `MEERKAT_TASKPANEL_CLAIM_UNASSIGNED=yes` so an unassigned card
is claimed as `Worker`, never as whichever role scans first. When the board is remote, skip
`TASKD_HOST/PORT/DATA_DIR/ALLOW_*`; only the address, token and per-kind loop keys apply.

## 3. Roles across agent platforms

Read `references/roles-platforms.md`.

**Install location no longer decides routing.** The installer places all standard role skills
(`developer`, `tester`, `reviewer`, `worker`) and interactive team skills (`meerkat-chat`,
`meerkat-setup`, `coding-init`) onto **every loop platform in `--target`** (`claude`, `codex`,
`pi`, `antigravity`), while `director` stays on the primary kind only. Installing role skills
across platforms establishes platform capability (`installedOn`); **actual execution routing is
decided by LLM routing rules** (board UI `Agents → Routing rules`, B28, with one-click
initialization) **and per-card `assignee_kind`**, falling back to `primaryKind` +
`MEERKAT_TASKPANEL_AGENT_KIND_ORDER` when no rule matches. There is no roles root, and the
install record in `<config root>/roles.json` (`recorded_on`) is a read-only projection setup
maintains (disk discovery always wins; `roles.json` never routes a claim). Every discovered role
counts, including a custom one.

Show each kind's facts, the record and any drift (`missing`, `unrecorded`, `orphaned`).
Recommend **installing role skills across all active loop platforms + managing preferences via
B28 LLM routing rules (recommended)** — still with **one supervisor per machine**. If the user
wants to route a role to a specific platform or model, guide them to open the board UI
(`Agents → Routing rules`, B28) and run one-click routing initialization or edit rules directly,
rather than moving or deleting skill directories. If every role is already installed on the
user's active platforms and no file-level placement change is requested, report that placement as
`unchanged` and ask nothing.

Only when the user explicitly wants to change **which kinds carry which role skills** on disk
(for example removing a custom role from a platform or restricting disk carriers), offer the
plain-language options: **Keep all loop platforms equipped and route in B28 (recommended)** — one
supervisor; every platform can execute or serve as fallback while B28 LLM routing rules and
`assignee_kind` decide where each card runs. **Restrict or split skills across kinds** — leaves
only selected platforms carrying a role (note: `--supervisor-actor-kinds` still names one primary
supervisor; more than one supervisor risks racing for the same cards). The user may decline and keep one
platform. Never assign or remove a role on a platform the user did not approve, and say
the cost: a role installed on no available kind is **not claimed at all**. `director` follows the
primary kind and is not moved by this step; `meerkat-chat`, `meerkat-setup` and `coding-init`
install across every loop kind in `--target`.

Move one role with the CLI — preview first, then run it:

```bash
taskctl role migrate turing --from claude --to codex --dry-run --json
taskctl role migrate turing --from claude --to codex --confirm-remove
```

With more than one carrying kind, `--from` is required; never guess. The copy is verified
before `--confirm-remove` deletes the source skill and its generated native definition (an
unmarked operator file is kept and reported). A differing target needs a separate yes and
`--force`. After a move, refresh the native definitions and record the final placement:

```bash
install.sh --target <kind>
node <skill-dir>/scripts/detect.mjs --role-record-payload \
  | taskctl role record --file - --home <home> --updated-by meerkat-setup
```

Then read `taskctl loop`; the scan set must name Worker and every role whose cards are
created. Retired `meerkat-loop` trees are reported, never read or deleted.
`MEERKAT_TASKPANEL_ROLES_DIR` pointing at directories that carry `role.json` is still a valid
discovery override, not a retired key.

## 4. Create a role

Read `references/new-role.md`.

Run this step only when the user asks for a new role; otherwise report the installed roles
and `skip`. Before asking, read every installed `role.json`: the new id, agent and
`native_agent` must not collide, and its shapes must not overlap an existing role. A shape has
**exactly one accountable role**; a shape none describes goes to **Worker**. The reviewer must
be independent of the producer.

Ask only the fields that cannot be defaulted: id, board agent, title, summary and shapes.
Offer defaults for the rest — `native_agent` (the id), lane (`worker`), responsibilities,
boundaries, `system_prompt` (the static card-session board text), workflow branches and
self-check — and ask the user to confirm or edit. Say what the lane changes: **worker** claims
ordinary work; **reviewer** takes only review cards and never an ordinary card. Write the
answers as the spec JSON the
reference documents, then render and validate:

```bash
node <skill-dir>/scripts/scaffold-role.mjs --spec <spec> --skills-dir <home>/<agent-dir>/skills --dry-run --json
# then without --dry-run, after showing the paths
```

The script writes the role skill **only into an installed kind's skills tree** — never the
repository's `skills/`. It validates the `meerkat-role` schema, the id grammar, the lanes,
the shapes, the self-check path and the same caps the supervisor reads. A re-run is
`unchanged`; different content is a `conflict` until `--force`. After writing, let the
supervisor sync the role catalog and read `taskctl role list --json` to confirm the new role
is assignable. An installed-tree-only role is not refreshed or deleted by a later
`install.sh` run, and gets no native agent definition; the supervisor still injects the skill.
A role installed before the `reviewer_prompt` → `reviewer_handoff` rename keeps the old key
(the installer never clobbers an existing skill); the loader does not read `reviewer_prompt`
and logs a rename warning, and `install.sh --force` refreshes the skill.

## Invariants every step keeps

- **One accountable role per work shape.** A shape none describes goes to **Worker**; the
  reviewer must be independent of the producer. Outside the roles is outside the board: a
  question, a lookup, a one-off command or a scratch experiment is not a card.
- **Card operations belong to the `meerkat-cli` board skill.** A card is created and claimed
  through it, kept alive with a heartbeat, and delivered to `in_review`; acceptance moves it
  to `done`. Never restate its verbs here or invent a side-channel queue.
- **The decision ladder is worker → director → human**, and its round protocol and recording
  rules are `director`'s. Point at them; never copy them, and never record a human
  decision as an agent's.
- **The roles are standalone skills; install location no longer decides routing.** Installing
  role skills across loop platforms equips each platform; routing is decided by LLM routing rules
  (B28) and `assignee_kind`. This skill ships **no copy of their content** — no role workflow,
  self-check or reviewer protocol.
- **Project initialization is `coding-init`'s.** The scaffold and its Makefile build entry, the
  project documents, the `docs/agents/` project rules (including `review-scenarios/`), the agent
  instructions, the branch & worktree workflow and guard, the CI gates and the security
  toolchain belong to
  `coding-init`; point at it and run none of it here.
- **Second run changes no managed content.** Role skills, env keys and the entry pointers this
  step owns report `unchanged` rather than being restated.

## Verify and finish

1. Re-run `detect.mjs --json`; report every discovered role with `installedOn`, `effective`
   and `fallback`, and the platform facts each step touched.
2. Check that the `meerkat-cli` skill is installed on every kind the user expects to use.
3. Read-only check only: show the installer's plan with
   `bash <checkout>/install.sh --target <primary-kind> --dry-run` if a plan is needed, and
   read `taskctl loop --actor-kind <kind>`: the scan set must name Worker and every
   role whose cards are created. A name the loop does not scan is a finding, never "ready".
   Do not use `--supervisor=status` as a read-only check: it still walks the install path and
   writes. A daemon starts or is enabled only in Step 1, after a separate explicit yes.
4. Re-read the project's agent-instruction entry: the `init` step ran, and it points card
   work at `/meerkat` and the rules at `docs/agents/`. If `init` was unavailable, report
   `skip` with the reason — never claim it ran. The `docs/agents/` files themselves and every
   pointer beyond these two belong to `coding-init`; report that project rules are initialized
   with `/coding-init` when they are absent.
5. Summarize: what was installed or changed, where, each role's effective platform and any
   fallback, the human name, what was skipped and why, and that project initialization is
   `coding-init`'s. Name open items: any taskd guard plist the installer left unrefreshed, and
   any role placement the user deferred.

## Files

```text
skills/meerkat-setup/
├── SKILL.md
├── references/{detection,install-upgrade,config,roles-platforms,new-role,evals}.md
├── assets/role-template/{SKILL.md,role.json,references/{workflow,self-check,reviewer-handoff}.md}
├── evals/evals.json
├── scripts/{detect,configure-env,audit-config,scaffold-role}.mjs
└── scripts/lib/{agent-kinds,atomic,env-merge,entry-guard,role-catalog-read}.mjs
```

The scripts are standalone: Node builtins and their own `lib/` only. They must never import
`src/core`, `src/cli` or `src/server` — the installed skill has no checkout.
