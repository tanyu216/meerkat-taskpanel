#!/usr/bin/env bash
#
# Meerkat TaskPanel installer.
#
# Thin dispatcher: it parses the shared flags once and then runs
# scripts/install/<actor-kind>.sh for each requested target, forwarding the options
# through MEERKAT_TASKPANEL_* environment variables.
#
# Usage:
#   install.sh [--target claude|codex|pi|server|openclaw|workbuddy|doubao-gui|all] [--prefix <home>]
#              [--agent-name <name>] [--no-automation]
#              [--claim-unassigned=yes|no] [--assignee-only]
#              [--supervisor=enable|disable|status|none] [--supervisor-actor-kinds <list>]
#              [--supervisor-allow-non-login-home]
#              [--scheduler auto|launchd|systemd|cron]
#              [--link] [--force] [--dry-run] [--skip-node-check] [--skip-web-build]
#              [-i|--interactive] [--yes|--non-interactive] [-h|--help]
#
# `--target` also accepts a comma-separated list (e.g. `--target claude,codex`).
# Default target is "all": the four agents plus the server runtime tree at
# <home>/.meerkat-taskpanel. `--no-server` leaves the server out.
#
# Three targets are **personal-assistant skill hosts** — openclaw, workbuddy and doubao-gui.
# A skill host is not a loop agent kind: it gets only the two skills `meerkat-cli` and
# `meerkat-chat`, copied into its native skills directory, and nothing else (no team
# skills, no shim, no config, no scheduling unit). `all` never includes them. The Doubao
# GUI writes into the active profile's local-mode `.user_skills/`; `--profile <name>`
# overrides the profile `Local State` records.
#
# With no arguments on a terminal it opens an interactive wizard that asks every
# option (targets, prefix, policies, supervisor and scheduler); `-i` forces the
# wizard and `--yes` skips it. Piped input, `--dry-run` and `--yes` never prompt:
# they keep the defaults, so CI is unaffected. Any flag without `-i` keeps the
# legacy path below.
#
# When no flag supplied them, it also asks (on a TTY) whether the supervisor
# may claim **unassigned** cards, and persists the answer as
# `<program root>/.env.<actor-kind>` for the bundle agent kinds. Non-interactive runs
# default to yes; `--claim-unassigned=no` / `--assignee-only` opt out.
#
# The supervisor is **enabled by default**: the install runs the per-OS load of the units
# it wrote (`--supervisor=enable`, MEERKAT_TASKPANEL_SUPERVISOR, or the TTY question,
# default **Y**). `disable` turns it off, `status` reports without changing anything, and
# `none` writes the units and prints the load command without loading anything. See
# docs/scheduling.md §The supervisor: enabled by default.
#
# The login-home guard (TP-0541): the supervisor's service domain belongs to the *login*
# user (a launchd label is global inside gui/<uid>; systemd --user and crontab are the
# login session's), so enable/disable/restart are refused when the install root is not the
# login user's home as the account database records it for the uid — never as $HOME says.
# The units are still written and the load command still printed; the rest of the install
# completes. --supervisor-allow-non-login-home is the explicit, documented override.
#
# Before dispatching, it checks the runtime: Node >= 22 is required (the engine
# uses the built-in `node:sqlite` module), and a missing or older `node` is a hard
# error — so a machine that cannot run the board never gets a "successful" install.
# The check lives in scripts/install/_common.sh so a direct per-agent-kind run is guarded
# too; `--skip-node-check` bypasses it.
#
# Preflight discipline (BM-18): every check that can fail runs before any state is
# written — destination paths (occupied, unwritable) and the port the taskd guard's
# board would bind (held by a non-board) are refused up front with their remedies.
# After the writes, the install reconciles: the copied server tree is verified
# against the source and every skill's SKILL.md is read back through its destination.
# `scripts/install/test.sh` proves the whole installer in a sandbox; the upgrade red
# lines (what is preserved, what restarts) are docs/maintenance/install.md.
#
# The installer is deterministic and offline: it writes the skill into each agent's
# skill directory. For the two bundle agent kinds (claude, codex) it also deploys the rest of
# the bundle — the agent's own settings, slash commands (Claude) and the claim trigger
# (Codex) — merge-style and idempotently. It needs no agent CLI to do so, so it behaves
# the same on a bare machine and inside the verification container.
#
# The skills are distributed, and they do not go to the same agent kinds:
#
#   meerkat-cli        the board                    → every selected agent kind
#   director           the decision hub             → the primary kind only
#   meerkat-chat       the human console            → the primary kind only
#   skills/*/role.json the role skills              → the primary kind only
#                                                     (an upgrade refreshes a role
#                                                      on the kind(s) that already
#                                                      carry it, within --target)
#   meerkat-setup      install/repair + migration   → the primary kind only
#   coding-init        project initialization        → the primary kind only
#
# The primary kind is the explicit --supervisor=enable actor kind when one was named,
# else the first claude|codex|pi|antigravity in normalized --target order (`--target all` → claude).
# Move a role later with /meerkat-setup; the runtime finds director wherever its
# skill is installed.

set -eu

ROOT="$(cd "$(dirname "$0")" && pwd)"

TARGET=""
PREFIX_HOME=""
NO_ARGS=0
INTERACTIVE_FLAG=""
YES_FLAG=""
AGENT_NAME=""
NO_AUTOMATION=""
CLAIM_UNASSIGNED_FLAG=""
RECOVER_STALE_FLAG=""
WORKFLOW_FLAG=""
REVIEWER_FLAG=""
PING_INTERVAL_FLAG=""
CONTINUE_INTERVAL_FLAG=""
CONTINUE_FLAG=""
SUPERVISOR_FLAG=""
SUPERVISOR_ACTOR_KINDS_FLAG=""
SUPERVISOR_ALLOW_NON_LOGIN_HOME=""
SCHEDULER_FLAG=""
LINK=""
FORCE=""
DRY_RUN=""
SKIP_NODE_CHECK=""
SKIP_WEB_BUILD=""
NO_SERVER=""
DOUBAO_PROFILE_FLAG=""

# "No arguments" is what the auto-wizard keys on; record it before parsing.
if [ "$#" -eq 0 ]; then
  NO_ARGS=1
fi

usage() {
  cat <<'EOF'
Usage: install.sh [options]

Install the Meerkat TaskPanel skills into one or more agent kinds, and
the server runtime tree.

With no options on a terminal, an interactive wizard asks every setting.
Piped input, --dry-run and --yes never prompt and keep the defaults.

Options:
  --target <target>  claude | codex | pi | server | all
                    | openclaw | workbuddy | doubao-gui
                    (default: all — every agent above plus the server)
                    A comma-separated list is also accepted (claude,codex).
                    The team skills go to the primary kind: the
                    --supervisor=enable kind when one is named, else the first
                    claude|codex|pi in --target order (`all` → claude).
                    `server` materializes the runtime at <home>/.meerkat-taskpanel
                    and provides bin/taskd + bin/taskctl.
                    The last three are personal-assistant skill hosts: each gets
                    only the `meerkat-cli` and `meerkat-chat` skills, copied into its
                    native directory — no team skills, no shim, no supervisor and
                    no daemon unit. `all` never includes them. `doubao-gui` writes
                    into the active Doubao profile's local-mode .user_skills/.
  --no-server       Install the agent-kind skills only, leaving the server out
  --prefix <home>   Install relative to <home> instead of $HOME
  --profile <name>  Doubao GUI profile to install into (default: the profile
                    `Local State` records as last used, else the profile whose
                    .user_skills/ was modified most recently). Only applies to
                    --target doubao-gui; a profile that does not exist is refused.
  --agent-name <n>  Agent identity written into the agent bundle (default: Worker)
  --no-automation   Skip the Codex claim trigger and scheduling units
  --claim-unassigned=yes|no
                    May the supervisor claim unassigned cards? Persisted to the
                    per-kind config; also asked interactively on a TTY (default yes).
  --assignee-only   Alias for --claim-unassigned=no (claim only my own cards)
  --recover-stale=yes|no
                    Recover stale in_progress claims (the holder after 30 min;
                    past 6 hours the card's assignee, anyone else only with
                    --allow-steal --reason). Persisted to the per-kind config;
                    default yes.
  --workflow=yes|no Run the supervisor's workflow sub-pass (reconcile, review
                    dispatch, applying verdicts). Persisted to the per-kind config;
                    default yes.
  --reviewer <agent>
                    Deprecated and ignored; a review card's assignee selects the
                    reviewer role from the installed catalog.
  --ping-interval <sec>
                    The liveness clock (default 60). It only prunes dead worker
                    pids from the registry: no board read, no LLM.
  --continue-interval <sec>
                    The tick clock (default 600 = 10 minutes). The supervisor
                    runs patrol, workflow and poll in-process under one lock; no
                    model turn.
  --continue=yes|no
                    Enable the tick clock (default yes). Persisted to the
                    per-kind config; `no` keeps the ping clock but discovers no work
                    until a human runs the poll entry.
  --supervisor=enable|disable|status|none
                    Act on the supervisor daemon: load / unload / report the loop
                    units the install just wrote — the resident session pool (the
                    dispatcher), the ping and continue clocks, and the event
                    subscriber. It is ENABLED BY DEFAULT; on a TTY with no flag the
                    one-time question defaults to YES. `disable` turns it off,
                    `status` changes nothing, and `none` writes the units and prints
                    the load command without loading anything. Without the session
                    unit the loop runs patrol + workflow only and dispatches no
                    worker. Aliases: --enable-supervisor, --disable-supervisor,
                    --supervisor-status.
  --supervisor-actor-kinds <list>
                    Which loop actor kinds the action applies to: claude, codex or pi.
                    For enable, exactly ONE primary kind (default: the first loop kind
                    in --target order) — one supervisor already holds every kind, so a
                    list is refused. disable/status default to EVERY loop kind in
                    --target, so a stray is seen and stopped, and accept a narrowing
                    list.
                    The values are loop actor kinds — the same vocabulary
                    taskctl loop takes on --actor-kind.
  --supervisor-allow-non-login-home
                    Let the supervisor action run even when the install root
                    (--prefix / MEERKAT_TASKPANEL_TARGET_HOME) is NOT the login
                    user's home as the account database records it (resolved by
                    uid, never by $HOME). Without this switch enable, disable and
                    the post-install restart are refused from such a root with a
                    safety report — a temporary prefix or an overridden HOME must
                    never stop or replace the real machine's launchd / systemd
                    user units / crontab, whose names are global per user.
  --scheduler <m>   auto | launchd | systemd | cron   (default: auto — launchd on
                    macOS, systemd --user on Linux, cron elsewhere). Only one
                    mechanism may be loaded for one loop kind.
  --link            Symlink the skill instead of copying it (board skill only; a
                    personal-assistant skill host is always copied)
  --force           Overwrite an existing installation (never .env, .data, roles/, or an
                    existing config-root projects.json — this installer ships none of
                    those; an old skill-beside map is migrated into the config root)
  --dry-run         Print the destination paths and change nothing
  --skip-web-build  Never try to build web/dist; a server install is API-only if absent
  --skip-node-check Do not require Node (bypass the >= 22 runtime check)
  -i, --interactive  Ask every option in a wizard (works with piped answers too)
  --yes, --non-interactive
                    Accept every default; never prompt (the CI form)
  -h, --help        Show this help

The wizard asks, in order: install root, install mode (full / skills only /
server only), agent kinds, your board name, link-or-copy, whether to build
web/dist, claim/recover/workflow/continue, and the supervisor action (default:
enable; `none` leaves it alone) (+ scheduler). Every question shows a default;
Enter accepts it and `q`
cancels before anything is written. Agent name and the two intervals are not
asked — edit them in the per-kind config. The reviewer is not configurable:
the installed role catalog's default reviewer owns it.

Requires Node >= 22 (the engine uses the built-in node:sqlite module).
The check runs before anything is installed; a missing or older `node` is an
error. Pass --skip-node-check to bypass it.

Destinations:
  claude     <home>/.claude/skills/meerkat-cli
  codex      <home>/.codex/skills/meerkat-cli
  pi         <home>/.agents/skills/meerkat-cli

  Personal-assistant skill hosts (exactly meerkat-cli + meerkat-chat, always copied):
  openclaw   <home>/.openclaw/skills/{meerkat-cli,meerkat-chat}
  workbuddy  <home>/.workbuddy/skills/{meerkat-cli,meerkat-chat}
  doubao-gui <home>/Library/Application Support/Doubao/<profile>/.doubao/
             agent_mode/workspace/.user_skills/{meerkat-cli,meerkat-chat}
             (profile = Local State's profile.last_used; --profile overrides)

A skill host's own agent runs `taskctl` from PATH, or with MEERKAT_TASKPANEL_ROOT /
MEERKAT_TASKPANEL_REPO pointing at an installed runtime; a token goes in a
`--env-file`, never into the skill. The Doubao GUI loads .user_skills/ at conversation
start: open a new conversation in **local computer mode** (cloud mode cannot see local
skills). If the client is absent, an importable zip can be generated with
`node scripts/install/lib/skill-bundle.mjs --out <file.zip>`.
See docs/ops/install.md § Personal-assistant skill hosts.

The **board** skill goes to every selected agent kind. The **team skills** — the
director, the human console, the setup command, the system-initialization command and every
role skill (`skills/*/role.json`) — go to the **primary kind only**: the first claude|codex|pi
in --target order (`--target all` → claude).

  primary    <home>/<agent-dir>/skills/{director,meerkat-chat,meerkat-setup,coding-init,<roles>}
  others     — the board skill only. An upgrade refreshes a role on every kind that
              already carries it and is in --target; a role whose only home is outside
              --target is reported and left alone.

`/meerkat-setup` migrates a role between agent kinds and reports retired leftovers — an old
`meerkat-loop` roles tree, or a `setup-meerkat` directory from before that skill's rename —
as deprecated; a forced reinstall carries an existing one across untouched.
`install.sh` never deletes a copy it did not put in this run's target set.

The team skills are always **copied**, never symlinked: --link names the board skill only,
or a symlinked director would put the checkout back into the load path the split removes.

The claim policy is written to <program root>/.env.<actor-kind> for the agent kinds that
build a supervisor (claude, codex, pi). An install that predates this location is migrated once from
<home>/<agent-dir>/meerkat-taskpanel.env, which is then left in place and no longer read.

The supervisor is enabled by default (--supervisor, above). `--supervisor=disable`
turns it off and `--supervisor=none` leaves whatever is loaded alone; both still
write the units, and `none` prints the load command.

A plain install does **restart** what it would otherwise leave stale. When --target
server copies a `src/` that differs from the last install (a content digest, not a
timestamp), an already-loaded taskd guard and an already-loaded session/subscribe pair
are re-run so they execute the new code. The lazily started local event hub — which has
no unit — is **stopped** at the same point; the next `events follow` / `export watch`
starts one from the new tree. Nothing is loaded, enabled or disabled by that path: a
stopped unit stays stopped. MEERKAT_TASKPANEL_RUNTIME_CHANGED=1 asks for the restart
explicitly (an agent-only install cannot detect the change itself).

Environment (set for each agent-kind installer):
  MEERKAT_TASKPANEL_TARGET_HOME  overrides $HOME
  MEERKAT_TASKPANEL_AGENT_NAME   agent identity (default: Worker)
  MEERKAT_TASKPANEL_IS_PRIMARY   "1" for the primary kind (internal: team placement)
  MEERKAT_TASKPANEL_ROLE_SKILLS  the roles assigned to this kind (internal; always set)
  MEERKAT_TASKPANEL_HUMAN_NAME   the human name --as-human signs with (default: the
                                 name an earlier install recorded, else $USER)
  MEERKAT_TASKPANEL_NO_AUTOMATION "1" to skip the Codex claim trigger + scheduling
  MEERKAT_TASKPANEL_CLAIM_UNASSIGNED  "yes"/"no" default for the claim policy
  MEERKAT_TASKPANEL_RECOVER_STALE     "yes"/"no" (default yes)
  MEERKAT_TASKPANEL_WORKFLOW          "yes"/"no" (default yes)
  MEERKAT_TASKPANEL_PING_INTERVAL      liveness clock, seconds (default 60)
  MEERKAT_TASKPANEL_CONTINUE_INTERVAL  judgment clock, seconds (default 600)
  MEERKAT_TASKPANEL_CONTINUE           "yes"/"no" (default yes)
  MEERKAT_TASKPANEL_SUPERVISOR   "enable"/"disable"/"status"/"none" — the non-interactive
                                 form of --supervisor (an explicit flag wins; default enable)
  MEERKAT_TASKPANEL_SCHEDULER    "auto"/"launchd"/"systemd"/"cron" (default auto)
  MEERKAT_TASKPANEL_SUPERVISOR_ALLOW_NON_LOGIN_HOME
                                 "1" to override the login-home guard (default: refused)
  MEERKAT_TASKPANEL_DOUBAO_PROFILE
                                 the Doubao GUI profile for --target doubao-gui (default:
                                 Local State's profile.last_used, else newest .user_skills)
  MEERKAT_TASKPANEL_LINK         symlink instead of copy
  MEERKAT_TASKPANEL_FORCE        overwrite an existing destination
  MEERKAT_TASKPANEL_SKIP_WEB_BUILD "1" to never build web/dist
  MEERKAT_TASKPANEL_DRY_RUN      print only, change nothing
  MEERKAT_TASKPANEL_MIN_NODE     required Node major (default 22)
  MEERKAT_TASKPANEL_SKIP_NODE_CHECK  "1" to skip the Node version check
  MEERKAT_TASKPANEL_SKIP_TASKD_SERVICE  "1" to skip the taskd keepalive guard
                                 (internal — for tests, not a user option)
  MEERKAT_TASKPANEL_SKIP_HUB_STOP  "1" to skip the post-install local-hub stop
                                 (internal — for tests, not a user option)

The taskd keepalive guard is written and loaded on every install (one unit per
machine, at <prefix>/.meerkat-taskpanel/scheduling/) — see docs/scheduling.md. It has no
user flag and no prompt; the bypasses are --no-automation, --dry-run, and the
test-only MEERKAT_TASKPANEL_SKIP_TASKD_SERVICE above.
EOF
}

die() {
  echo "install.sh: $*" >&2
  exit 2
}

# install_taskd_guard — write the `taskd` keepalive unit and load it (docs/scheduling.md).
#
# One unit per **machine**, not per agent kind: it is written once here, under the install
# root `<prefix>/.meerkat-taskpanel/scheduling/`, and never touched by an agent kind's own
# scheduling install. It is also the one unit this installer *loads* rather than
# only printing a command for — a deliberate, narrow exception to "write the unit,
# never start a daemon for you". The loop supervisor's units keep that rule (they may be
# *restarted* when the tree changed, never loaded; see install_scheduling).
#
# Reporting is the point: the guard's whole job is a server that comes back after
# it dies, so an install says what it did (`enabled`, or `installed … not loaded`
# with the command that would) and how to stop it. A machine with no user service
# manager — a container, say — reports the second form instead of failing the
# install: the agent-kind skills are installed either way, and the operator gets the one
# command that finishes the job. Never fatal, so it cannot mask an agent-kind failure.
install_taskd_guard() {
  # Automation off means this guard is off too. `NO_AUTOMATION` is already
  # normalised from the flag or `MEERKAT_TASKPANEL_NO_AUTOMATION` above. `=1` is
  # the same test `codex.sh` uses — a value that is not `1` is not a bypass.
  if [ "${NO_AUTOMATION:-}" = "1" ]; then
    echo "taskd guard: skipped (--no-automation)"
    return 0
  fi
  if [ -n "$DRY_RUN" ]; then
    echo "taskd guard: skipped (dry-run)"
    return 0
  fi
  if [ "${MEERKAT_TASKPANEL_SKIP_TASKD_SERVICE:-}" = "1" ]; then
    echo "taskd guard: skipped (MEERKAT_TASKPANEL_SKIP_TASKD_SERVICE=1 — tests only)"
    return 0
  fi

  force_flag=""
  [ -n "$FORCE" ] && force_flag="--force"
  # A restart, not a load: the guard is already running the previous code when
  # the tree changed under it. Skipped by the guard itself when nothing is loaded.
  restart_flag=""
  [ "$SERVER_TREE_CHANGED" = "1" ] && restart_flag="--restart-if-changed"
  if [ "$SERVER_INSTALLED" = "1" ]; then
    # The keepalive runs the installed tree, and pins its data dir so the
    # one-guard-per-machine comparison sees a distinct board.
    node "$ROOT/scripts/install/lib/taskd-guard.mjs" install --prefix "$TARGET_HOME" \
      --root "$SERVER_ROOT" --data-dir "$SERVER_ROOT/.data" $force_flag $restart_flag
  else
    node "$ROOT/scripts/install/lib/taskd-guard.mjs" install --prefix "$TARGET_HOME" $force_flag
  fi
}

# stop_local_hub — stop the lazily started per-board hub when the copied tree changed.
#
# The hub is not a unit: a consumer starts it on demand and it outlives that
# command, so a plain install would leave it running the previous code until it
# idles out. This is a restart-by-stop — the next `events follow` / `export watch`
# starts one from the new tree, and detached registrations are persisted and
# rehydrated. Never fatal: with the board down the hub keeps the previous code
# until it exits, and the install reports that instead of failing.
stop_local_hub() {
  if [ "$SERVER_INSTALLED" != "1" ] || [ "$SERVER_TREE_CHANGED" != "1" ]; then
    return 0
  fi
  if [ -n "$DRY_RUN" ]; then
    echo "hub: skipped (dry-run)"
    return 0
  fi
  # Automation off means the restart-by-stop is off too, like the taskd guard.
  if [ "${NO_AUTOMATION:-}" = "1" ]; then
    echo "hub: skipped (--no-automation)"
    return 0
  fi
  if [ "${MEERKAT_TASKPANEL_SKIP_HUB_STOP:-}" = "1" ]; then
    echo "hub: skipped (MEERKAT_TASKPANEL_SKIP_HUB_STOP=1 — tests only)"
    return 0
  fi
  if [ ! -f "$SERVER_ROOT/src/cli/index.mjs" ]; then
    echo "hub: skipped (the installed CLI is missing)"
    return 0
  fi
  # Autostart off: stopping a hub must never start a board. The stop resolves the
  # board exactly as every consumer does, and signals the pid its pointer names.
  if hub_out="$(TASKD_NO_AUTOSTART=1 node "$SERVER_ROOT/src/cli/index.mjs" \
        events hub --stop --as-human 2>&1)"; then
    if [ -n "$hub_out" ]; then
      echo "hub: $hub_out"
    fi
  else
    echo "hub: could not stop the local event hub — the next consumer keeps the old code until it exits"
    if [ -n "$hub_out" ]; then
      printf '%s\n' "$hub_out" >&2
    fi
  fi
  return 0
}

while [ "$#" -gt 0 ]; do
  case "$1" in
    --target)
      [ "$#" -ge 2 ] || die "--target requires a value"
      TARGET="${TARGET:+$TARGET,}$2"   # repeatable; values accumulate
      shift 2
      ;;
    --target=*)
      TARGET="${TARGET:+$TARGET,}${1#*=}"
      shift
      ;;
    --prefix)
      [ "$#" -ge 2 ] || die "--prefix requires a value"
      PREFIX_HOME="$2"
      shift 2
      ;;
    --prefix=*)
      PREFIX_HOME="${1#*=}"
      shift
      ;;
    --agent-name)
      [ "$#" -ge 2 ] || die "--agent-name requires a value"
      AGENT_NAME="$2"
      shift 2
      ;;
    --agent-name=*)
      AGENT_NAME="${1#*=}"
      shift
      ;;
    --no-automation)
      NO_AUTOMATION="1"
      shift
      ;;
    --claim-unassigned)
      [ "$#" -ge 2 ] || die "--claim-unassigned requires a value (yes|no)"
      CLAIM_UNASSIGNED_FLAG="$2"
      shift 2
      ;;
    --claim-unassigned=*)
      CLAIM_UNASSIGNED_FLAG="${1#*=}"
      shift
      ;;
    --assignee-only)
      CLAIM_UNASSIGNED_FLAG="no"
      shift
      ;;
    --recover-stale)
      [ "$#" -ge 2 ] || die "--recover-stale requires a value (yes|no)"
      RECOVER_STALE_FLAG="$2"
      shift 2
      ;;
    --recover-stale=*)
      RECOVER_STALE_FLAG="${1#*=}"
      shift
      ;;
    --workflow)
      [ "$#" -ge 2 ] || die "--workflow requires a value (yes|no)"
      WORKFLOW_FLAG="$2"
      shift 2
      ;;
    --workflow=*)
      WORKFLOW_FLAG="${1#*=}"
      shift
      ;;
    --reviewer)
      [ "$#" -ge 2 ] || die "--reviewer requires an agent name"
      REVIEWER_FLAG="$2"
      shift 2
      ;;
    --reviewer=*)
      REVIEWER_FLAG="${1#*=}"
      shift
      ;;
    --ping-interval)
      [ "$#" -ge 2 ] || die "--ping-interval requires a number of seconds"
      PING_INTERVAL_FLAG="$2"
      shift 2
      ;;
    --ping-interval=*)
      PING_INTERVAL_FLAG="${1#*=}"
      shift
      ;;
    --continue-interval)
      [ "$#" -ge 2 ] || die "--continue-interval requires a number of seconds"
      CONTINUE_INTERVAL_FLAG="$2"
      shift 2
      ;;
    --continue-interval=*)
      CONTINUE_INTERVAL_FLAG="${1#*=}"
      shift
      ;;
    --continue)
      [ "$#" -ge 2 ] || die "--continue requires a value (yes|no)"
      CONTINUE_FLAG="$2"
      shift 2
      ;;
    --continue=*)
      CONTINUE_FLAG="${1#*=}"
      shift
      ;;
    --supervisor)
      [ "$#" -ge 2 ] || die "--supervisor requires a value (enable|disable|status|none)"
      SUPERVISOR_FLAG="$2"
      shift 2
      ;;
    --supervisor=*)
      SUPERVISOR_FLAG="${1#*=}"
      shift
      ;;
    --enable-supervisor)
      SUPERVISOR_FLAG="enable"
      shift
      ;;
    --disable-supervisor)
      SUPERVISOR_FLAG="disable"
      shift
      ;;
    --supervisor-status)
      SUPERVISOR_FLAG="status"
      shift
      ;;
    --supervisor-actor-kinds)
      [ "$#" -ge 2 ] || die "--supervisor-actor-kinds requires a value (claude,codex,pi,antigravity)"
      SUPERVISOR_ACTOR_KINDS_FLAG="$2"
      shift 2
      ;;
    --supervisor-actor-kinds=*)
      SUPERVISOR_ACTOR_KINDS_FLAG="${1#*=}"
      shift
      ;;
    --supervisor-allow-non-login-home)
      SUPERVISOR_ALLOW_NON_LOGIN_HOME="1"
      shift
      ;;
    --scheduler)
      [ "$#" -ge 2 ] || die "--scheduler requires a value (auto|launchd|systemd|cron)"
      SCHEDULER_FLAG="$2"
      shift 2
      ;;
    --scheduler=*)
      SCHEDULER_FLAG="${1#*=}"
      shift
      ;;
    --link)
      LINK="1"
      shift
      ;;
    --force)
      FORCE="1"
      shift
      ;;
    --dry-run)
      DRY_RUN="1"
      shift
      ;;
    --skip-node-check)
      SKIP_NODE_CHECK="1"
      shift
      ;;
    --skip-web-build)
      SKIP_WEB_BUILD="1"
      shift
      ;;
    --no-server)
      NO_SERVER="1"
      shift
      ;;
    --profile)
      [ "$#" -ge 2 ] || die "--profile requires a Doubao profile name"
      DOUBAO_PROFILE_FLAG="$2"
      shift 2
      ;;
    --profile=*)
      DOUBAO_PROFILE_FLAG="${1#*=}"
      shift
      ;;
    -i | --interactive)
      INTERACTIVE_FLAG="1"
      shift
      ;;
    --yes | --non-interactive)
      YES_FLAG="1"
      shift
      ;;
    -h | --help)
      usage
      exit 0
      ;;
    *)
      echo "install.sh: unknown option: $1" >&2
      usage >&2
      exit 2
      ;;
  esac
done

# Runtime floor, before anything is dispatched. The same check the per-agent-kind scripts
# run (from scripts/install/_common.sh); doing it here first means one message appears
# before any "install.sh: <target>" line, and --skip-node-check resolves in one place.
# Only builtins are used, so a PATH with no node still reaches a clear message.
SKIP_NODE_CHECK="${SKIP_NODE_CHECK:-${MEERKAT_TASKPANEL_SKIP_NODE_CHECK:-}}"
[ -f "$ROOT/scripts/install/_common.sh" ] || die "missing installer helper: $ROOT/scripts/install/_common.sh"
. "$ROOT/scripts/install/_common.sh"
if [ "$SKIP_NODE_CHECK" = "1" ]; then
  echo "install.sh: --skip-node-check — not checking the Node version"
elif ! require_node; then
  echo "install.sh: aborting (re-run with --skip-node-check to bypass this check)." >&2
  exit 2
fi

[ -f "$ROOT/scripts/install/_wizard.sh" ] || die "missing installer helper: $ROOT/scripts/install/_wizard.sh"
. "$ROOT/scripts/install/_wizard.sh"

# The effective bypass values must be known before the trigger decision, and are
# still the env fallback the resolution blocks below use. `--no-automation` needs
# this too: the forwarding would otherwise hand each installer an empty value and
# silently overwrite the documented environment form.
DRY_RUN="${DRY_RUN:-${MEERKAT_TASKPANEL_DRY_RUN:-}}"
NO_AUTOMATION="${NO_AUTOMATION:-${MEERKAT_TASKPANEL_NO_AUTOMATION:-}}"
SKIP_WEB_BUILD="${SKIP_WEB_BUILD:-${MEERKAT_TASKPANEL_SKIP_WEB_BUILD:-}}"

# The wizard runs after the Node check (fail fast) and before target
# normalization / env seeding / dispatch (cancel writes nothing). It answers the
# claim and supervisor policy too, so setting TTY="" below stops those helpers
# asking a second time.
STDIN_TTY=""
if [ -t 0 ]; then STDIN_TTY="1"; fi
TTY=""
if wizard_should_run "$INTERACTIVE_FLAG" "$YES_FLAG" "$DRY_RUN" "$NO_ARGS" "$STDIN_TTY"; then
  if ! run_wizard; then
    echo "install.sh: cancelled — nothing was installed." >&2
    exit 2
  fi
elif [ -n "$STDIN_TTY" ] && [ -z "$DRY_RUN" ] && [ -z "$YES_FLAG" ]; then
  TTY="1"
fi

# Normalize: split the target list on commas, drop blanks, keep first occurrences.
[ -n "$TARGET" ] || TARGET="all"
TARGETS=""
add_target() {
  # `--no-server` drops the server from whichever selection contributed it (`all`
  # includes it), leaving the agent-kind skills — the source form of the npm flag.
  if [ "$1" = "server" ] && [ -n "$NO_SERVER" ]; then return 0; fi
  case "$TARGETS" in
    *" $1 "*) return 0 ;;
  esac
  TARGETS="$TARGETS $1 "
}

OLD_IFS="$IFS"
IFS=','
for raw in $TARGET; do
  IFS="$OLD_IFS"
  entry="$(echo "$raw" | tr -d '[:space:]')"
  IFS=','
  case "$entry" in
    "") ;;
    all)
      add_target claude
      add_target codex
      add_target pi
      add_target antigravity
      add_target server
      ;;
    claude | codex | pi | antigravity | server)
      add_target "$entry"
      ;;
    *)
      # A personal-assistant skill host is a target but not a loop agent kind; the
      # platform table in _common.sh decides which names are valid.
      if skill_host_valid "$entry"; then
        add_target "$entry"
      else
        die "invalid --target: $entry (expected claude|codex|pi|antigravity|server|openclaw|workbuddy|doubao-gui|all)"
      fi
      ;;
  esac
done
IFS="$OLD_IFS"

if [ -z "$(echo "$TARGETS" | tr -d ' ')" ]; then
  if [ -n "$NO_SERVER" ]; then
    die "no targets selected — --no-server leaves no agent to install"
  fi
  die "no targets selected"
fi

# The Doubao profile flag is meaningful only for the Doubao GUI target; a typo in a
# combined or unrelated run must not silently do nothing.
DOUBAO_PROFILE="${DOUBAO_PROFILE_FLAG:-${MEERKAT_TASKPANEL_DOUBAO_PROFILE:-}}"
if [ -n "$DOUBAO_PROFILE" ]; then
  doubao_selected=0
  for target in $TARGETS; do
    if [ "$target" = "doubao-gui" ]; then doubao_selected=1; fi
  done
  if [ "$doubao_selected" != "1" ]; then
    die "--profile only applies to --target doubao-gui"
  fi
fi

# --prefix wins; otherwise honour an inherited MEERKAT_TASKPANEL_TARGET_HOME; else $HOME.
TARGET_HOME="${PREFIX_HOME:-${MEERKAT_TASKPANEL_TARGET_HOME:-$HOME}}"

# The server target is the runtime tree at <home>/.meerkat-taskpanel. When it is
# selected, the agent-kind skills must drive *that* tree, not the checkout/package they
# were copied from; agent-only installs leave both defaults alone.
SERVER_ROOT="$TARGET_HOME/.meerkat-taskpanel"
HAS_KIND_TARGET=0
HAS_SKILL_HOST=0
SERVER_SELECTED=0
SERVER_INSTALLED=""
# "Did the copied `src/` differ from what the running processes started with?"
# The server target answers it in a file (a child cannot return a variable), and
# two later steps act on it: the loop supervisor units and the taskd guard.
SERVER_TREE_CHANGED=0
# An explicit `MEERKAT_TASKPANEL_RUNTIME_CHANGED=1` is an operator (or a test)
# saying "the code did change — restart it", which an agent-only install cannot
# otherwise know. The server target can only ever *set* it, never clear it.
[ "${MEERKAT_TASKPANEL_RUNTIME_CHANGED:-0}" = "1" ] && SERVER_TREE_CHANGED=1
SERVER_REPORT=""
for target in $TARGETS; do
  case "$target" in
    server) SERVER_SELECTED=1 ;;
    claude | codex | pi | antigravity) HAS_KIND_TARGET=1 ;;
    *) HAS_SKILL_HOST=1 ;;
  esac
done

# A pure skill-host run is the narrow case: two skill directories in, nothing else. It has
# no loop kind, so the claim/recover/workflow/clock/supervisor questions do not apply and a
# TTY must not be asked them; the taskd guard is skipped later for the same reason. A
# combined run (`--target claude,openclaw`) keeps the ordinary agent-kind behaviour.
SKILL_HOST_ONLY=0
if [ "$HAS_SKILL_HOST" = "1" ] && [ "$HAS_KIND_TARGET" = "0" ] && [ "$SERVER_SELECTED" = "0" ]; then
  SKILL_HOST_ONLY=1
fi

if [ "$SERVER_SELECTED" = "1" ]; then
  # server first: the agent shims and per-kind config name the tree, so it must exist
  # before any agent installer writes them.
  OLD_TARGETS="$TARGETS"
  TARGETS=" server "
  for target in $OLD_TARGETS; do
    [ "$target" = "server" ] || TARGETS="$TARGETS$target "
  done
  export MEERKAT_TASKPANEL_REPO="$SERVER_ROOT"
  export MEERKAT_TASKPANEL_ENV_FILE="$SERVER_ROOT/.env"
  # No `mktemp`: the installer must run under the tests' restricted PATH, which
  # carries no coreutils. The pid makes the name unique, and the home prefix is
  # the one directory this run is allowed to write.
  SERVER_REPORT="$TARGET_HOME/.meerkat-taskpanel-server-report.$$"
  export MEERKAT_TASKPANEL_SERVER_REPORT="$SERVER_REPORT"
fi

# A pure skill-host run has nothing to ask and nothing to persist: no claim set, no clock
# and no supervisor. Clearing TTY keeps the resolvers on their defaults instead of asking a
# personal-assistant install about a loop it does not have.
if [ "$SKILL_HOST_ONLY" = "1" ]; then TTY=""; fi

# Resolve the "allow claiming unassigned tasks?" policy (per-agent-kind config default).
# An explicit flag wins; else the environment; else ask on a TTY (default yes) —
# and a dry run never blocks on a prompt. A bad value is a hard error, before any
# agent kind is dispatched, so a misspelt policy installs nothing.
CLAIM_FLAG="${CLAIM_UNASSIGNED_FLAG:-${MEERKAT_TASKPANEL_CLAIM_UNASSIGNED:-}}"
if ! CLAIM_UNASSIGNED="$(claim_unassigned_value "$CLAIM_FLAG" "$TTY")"; then
  exit 2
fi
if [ "$SKILL_HOST_ONLY" != "1" ]; then
  echo "install.sh: claim unassigned tasks: $CLAIM_UNASSIGNED"
fi

# The workflow channel's three answers. Like the claim policy, an explicit flag wins,
# then the environment, then the default. A bad yes/no value is a hard error before
# any agent kind is dispatched — a misspelt policy must install nothing.
RECOVER_STALE="${RECOVER_STALE_FLAG:-${MEERKAT_TASKPANEL_RECOVER_STALE:-yes}}"
WORKFLOW="${WORKFLOW_FLAG:-${MEERKAT_TASKPANEL_WORKFLOW:-yes}}"
if [ -n "${REVIEWER_FLAG:-}" ]; then
  echo "install.sh: warning: --reviewer is deprecated and ignored; a review card's assignee selects the reviewer role" >&2
fi
case "$RECOVER_STALE" in
  yes | no) ;;
  *) die "--recover-stale must be yes or no (got '$RECOVER_STALE')" ;;
esac
case "$WORKFLOW" in
  yes | no) ;;
  *) die "--workflow must be yes or no (got '$WORKFLOW')" ;;
esac
if [ "$SKILL_HOST_ONLY" != "1" ]; then
  echo "install.sh: recover stale claims: $RECOVER_STALE"
  echo "install.sh: workflow: $WORKFLOW; review assignee: the installed role catalog's default reviewer"
fi

# The scheduler's two clocks. The interval is rendered into the units, so it must
# be known here; the continue switch is persisted and read by the entry itself.
PING_INTERVAL="${PING_INTERVAL_FLAG:-${MEERKAT_TASKPANEL_PING_INTERVAL:-60}}"
CONTINUE_INTERVAL="${CONTINUE_INTERVAL_FLAG:-${MEERKAT_TASKPANEL_CONTINUE_INTERVAL:-600}}"
CONTINUE="${CONTINUE_FLAG:-${MEERKAT_TASKPANEL_CONTINUE:-yes}}"
case "$PING_INTERVAL" in "" | *[!0-9]*) die "--ping-interval must be a positive integer (got '$PING_INTERVAL')" ;; esac
case "$CONTINUE_INTERVAL" in "" | *[!0-9]*) die "--continue-interval must be a positive integer (got '$CONTINUE_INTERVAL')" ;; esac
[ "$PING_INTERVAL" -gt 0 ] || die "--ping-interval must be positive"
[ "$CONTINUE_INTERVAL" -gt 0 ] || die "--continue-interval must be positive"
case "$CONTINUE" in
  yes | no) ;;
  *) die "--continue must be yes or no (got '$CONTINUE')" ;;
esac
if [ "$SKILL_HOST_ONLY" != "1" ]; then
  echo "install.sh: ping every ${PING_INTERVAL}s; continue every ${CONTINUE_INTERVAL}s ($CONTINUE)"
fi

# Resolve the supervisor request (per-agent-kind). An explicit flag wins; else the
# environment; else ask on a TTY — where the default is **yes**: a ready card with no
# live supervisor is never claimed. `none` is the explicit way to leave whatever is
# loaded alone; an empty result is the old plain install (units written, load command
# printed) and is now reachable only through it.
SUPERVISOR_FLAG="${SUPERVISOR_FLAG:-${MEERKAT_TASKPANEL_SUPERVISOR:-}}"
if ! SUPERVISOR="$(supervisor_value "$SUPERVISOR_FLAG" "$TTY")"; then
  exit 2
fi
# The explicit override of the login-home guard (TP-0541): only "1" turns it on. The
# supervisor's service domain is the *login* user's, so an install rooted anywhere else
# (a temp --prefix, an overridden HOME) must not enable, disable or restart it.
SUPERVISOR_ALLOW_NON_LOGIN_HOME="${SUPERVISOR_ALLOW_NON_LOGIN_HOME:-${MEERKAT_TASKPANEL_SUPERVISOR_ALLOW_NON_LOGIN_HOME:-}}"
[ "$SUPERVISOR_ALLOW_NON_LOGIN_HOME" = "1" ] || SUPERVISOR_ALLOW_NON_LOGIN_HOME=""
SCHEDULER="${SCHEDULER_FLAG:-${MEERKAT_TASKPANEL_SCHEDULER:-auto}}"
case "$SCHEDULER" in
  auto | launchd | systemd | cron) ;;
  *) die "invalid --scheduler: $SCHEDULER (expected auto|launchd|systemd|cron)" ;;
esac

# Which loop actor kinds the action applies to (one loop supervisor per machine).
# `--supervisor-actor-kinds` names the primary kind for `enable` (one only); otherwise `enable` takes the FIRST
# loop kind in --target order and `disable`/`status` take EVERY loop kind, so an old
# three-supervisor install can be seen and stopped in one command. Only loop kinds are
# accepted; a non-loop identity has no unit to enable here (docs/scheduling.md).
if ! SUPERVISOR_ACTOR_KINDS="$(supervisor_actor_kinds_value "$SUPERVISOR" "$SUPERVISOR_ACTOR_KINDS_FLAG" "$TARGETS")"; then
  exit 2
fi

# Default `--target all` upgrade: when the caller did not name a primary kind via
# `--supervisor-actor-kinds` or an explicit target list, keep a single already-loaded
# loop supervisor instead of switching back to `claude`. Skipped on `--dry-run`, which
# must never query a service manager.
if [ "$SUPERVISOR" = "enable" ] && [ -z "$SUPERVISOR_ACTOR_KINDS_FLAG" ] && [ -z "$DRY_RUN" ] && [ "$TARGET" = "all" ]; then
  _inherit_allow=""
  [ "$SUPERVISOR_ALLOW_NON_LOGIN_HOME" = "1" ] && _inherit_allow="--allow-non-login-home"
  _loaded_kinds="$(node "$ROOT/scripts/install/lib/supervisor.mjs" machine-status \
    --home "$TARGET_HOME" \
    --agent "${AGENT_NAME:-Worker}" \
    --loaded-kinds $_inherit_allow 2>/dev/null || true)"
  _loaded_count=0
  _loaded_one=""
  for _lk in $_loaded_kinds; do
    _loaded_count=$((_loaded_count + 1))
    _loaded_one="$_lk"
  done
  if [ "$_loaded_count" = "1" ]; then
    case " $TARGETS " in
      *" $_loaded_one "*)
        if [ "$_loaded_one" != "$SUPERVISOR_ACTOR_KINDS" ]; then
          SUPERVISOR_ACTOR_KINDS="$_loaded_one"
          echo "install.sh: supervisor: keeping already-loaded $_loaded_one as primary kind"
        fi
        ;;
    esac
  fi
fi

supervisor_kinds_csv="$(printf '%s' "$SUPERVISOR_ACTOR_KINDS" | tr -s ' ' ',' | sed 's/^,//; s/,$//')"
supervisor_loop_kind_count=0
for target in $TARGETS; do
  case "$target" in
    claude | codex | pi | antigravity) supervisor_loop_kind_count=$((supervisor_loop_kind_count + 1)) ;;
  esac
done

# The install-time role-kind order: the loop kinds in normalized --target order,
# with the selected primary kind first. Persisted in every loop kind's per-kind
# config; the supervisor appends a kind the order omits, so it is a preference,
# not an exclusion. An enable's --supervisor-actor-kinds selects the primary; a
# plain install's first loop kind already leads the target order.
PRIMARY_KIND=""
if [ "$SUPERVISOR" = "enable" ]; then
  for kind in $SUPERVISOR_ACTOR_KINDS; do
    PRIMARY_KIND="$kind"
    break
  done
fi
KIND_ORDER=""
order_sep=""
for target in $TARGETS; do
  case "$target" in
    claude | codex | pi | antigravity) ;;
    *) continue ;;
  esac
  if [ -n "$PRIMARY_KIND" ] && [ "$target" = "$PRIMARY_KIND" ]; then
    continue
  fi
  KIND_ORDER="$KIND_ORDER$order_sep$target"
  order_sep=","
done
if [ -n "$PRIMARY_KIND" ]; then
  KIND_ORDER="$PRIMARY_KIND${KIND_ORDER:+,$KIND_ORDER}"
fi
[ -n "$KIND_ORDER" ] && echo "install.sh: agent kind order: $KIND_ORDER"

# ---------------------------------------------------------------------------
# Team-skill placement. The primary kind is the explicit --supervisor=enable actor
# kind when one was named, else the first agent kind in normalized --target order
# (`all` → claude). On a fresh install the director, chat console, setup command
# and every role go there; on an upgrade a role stays on the kind(s) that already
# carry it — every one of them that is in --target is refreshed. A role whose only
# home is outside --target is reported and left alone (the write scope is exactly
# --target). Roles only: director, chat and setup always follow the primary kind;
# the runtime finds the director wherever its skill is installed, so no config
# records any of this.
#
# This runs after the supervisor/kind-order block: an explicit --supervisor=enable
# kind is the primary too, so install placement and the runtime's kind order agree.
# ---------------------------------------------------------------------------
[ -n "$PRIMARY_KIND" ] || PRIMARY_KIND="$(primary_agent_kind "$TARGETS")"
ROLE_ASSIGNMENTS="" # "role:kind" pairs, one per (role, carrying kind) in --target
ROLE_SUMMARY=""
RECORD_STATE=""
RECORD_TSV=""
if [ -n "$PRIMARY_KIND" ]; then
  echo "install.sh: primary agent kind: $PRIMARY_KIND"
  ROLE_NAMES="$(role_skill_names)"
  # The install record (`<config root>/roles.json`) is a projection, never the
  # routing truth: disk wins. The installer only reads it, to restore a recorded
  # carrier that vanished from disk and to report drift. `|| true` keeps a
  # missing/garbage helper — or the node-check suite's fake `node` — from
  # aborting the run; an unreadable record falls back to disk discovery.
  RECORD_FILE="$(config_root)/roles.json"
  ROLE_CSV=""
  for name in $ROLE_NAMES; do
    ROLE_CSV="${ROLE_CSV:+$ROLE_CSV,}$name"
  done
  RECORD_TSV="$(node "$ROOT/scripts/install/lib/role-record.mjs" --file "$RECORD_FILE" --roles "$ROLE_CSV" 2>/dev/null || true)"
  # Parse the tab-separated stream with builtins only: the node-check suite runs
  # install.sh with a PATH that has no awk/grep/sed/tr.
  RECORD_STATE=""
  while IFS=$(printf '\t') read -r tag value _rest; do
    if [ "$tag" = "record" ]; then
      RECORD_STATE="$value"
      break
    fi
  done <<EOF
$RECORD_TSV
EOF
  case "$RECORD_STATE" in
    present|absent|malformed) ;;
    *) RECORD_STATE="" ;;
  esac
  [ "$RECORD_STATE" = "malformed" ] && echo "install.sh: note: the role record at $RECORD_FILE is unreadable — falling back to disk discovery" >&2

  for role in $ROLE_NAMES; do
    recorded=""
    if [ "$RECORD_STATE" = "present" ]; then
      while IFS=$(printf '\t') read -r tag rid value _rest; do
        if [ "$tag" = "role" ] && [ "$rid" = "$role" ]; then
          recorded="$value"
          break
        fi
      done <<EOF
$RECORD_TSV
EOF
    fi
    recorded_kinds=()
    if [ -n "$recorded" ]; then
      IFS=',' read -r -a recorded_kinds <<< "$recorded"
    fi
    carriers=""
    for kind in claude codex pi antigravity; do
      case "$kind" in
        claude) role_dir=".claude" ;;
        codex) role_dir=".codex" ;;
        pi) role_dir=".agents" ;;
        antigravity) role_dir=".gemini/config" ;;
      esac
      [ -d "$TARGET_HOME/$role_dir/skills/$role" ] && carriers="$carriers $kind"
    done
    carriers="${carriers# }"
    if [ -z "$carriers" ]; then
      if [ -n "$recorded" ]; then
        # Zero disk carriers: only the record can say where the role was meant to
        # live. Restore the recorded kinds that are in --target; report the rest.
        assigned=""
        for kind in "${recorded_kinds[@]}"; do
          case " $TARGETS " in
            *" $kind "*) assigned="$assigned $kind" ;;
            *)
              echo "install.sh: note: role $role is recorded on $kind, which is not in --target — left alone" >&2
              ;;
          esac
        done
        assigned="${assigned# }"
        if [ -n "$assigned" ]; then
          carriers="$assigned"
          ROLE_SUMMARY="$ROLE_SUMMARY $role->$carriers(restored)"
        else
          ROLE_SUMMARY="$ROLE_SUMMARY $role->record-only"
        fi
      else
        # A newly added, unrecorded role defaults to the primary kind.
        carriers="$PRIMARY_KIND"
        assigned="$carriers"
        ROLE_SUMMARY="$ROLE_SUMMARY $role->$carriers(new)"
      fi
    else
      ROLE_SUMMARY="$ROLE_SUMMARY $role->$carriers"
      # Drift is reported, never obeyed: disk is the routing truth. A present
      # record with an empty recorded_on is still a record: every disk carrier
      # is "not recorded". The helper emits recorded_on comma-joined, so compare
      # whole kinds rather than space-delimited tokens.
      if [ "$RECORD_STATE" = "present" ]; then
        if [ -n "$recorded" ]; then
          for kind in "${recorded_kinds[@]}"; do
            case " $carriers " in
              *" $kind "*) ;;
              *)
                echo "install.sh: note: role $role is recorded on $kind but not on disk — disk wins (re-add it with /meerkat-setup)" >&2
                ;;
            esac
          done
        fi
        for kind in $carriers; do
          case ",$recorded," in
            *",$kind,"*) ;;
            *) echo "install.sh: note: role $role is installed on $kind but not recorded — disk wins" >&2 ;;
          esac
        done
      fi
      assigned=""
      for kind in $carriers; do
        case " $TARGETS " in
          *" $kind "*) assigned="$assigned $kind" ;;
          *)
            echo "install.sh: note: role $role lives on $kind, which is not in --target — left unrefreshed (add $kind to --target, or move it with /meerkat-setup)" >&2
            ;;
        esac
      done
      assigned="${assigned# }"
    fi
    for kind in $assigned; do ROLE_ASSIGNMENTS="$ROLE_ASSIGNMENTS $role:$kind"; done
  done
  [ -n "$ROLE_SUMMARY" ] && echo "install.sh: roles:$ROLE_SUMMARY"

  # director/chat/setup are not detected or migrated; name an older copy on a secondary
  # kind so "only the primary is refreshed" is never a silent surprise. Nothing is deleted.
  for kind in claude codex pi antigravity; do
    [ "$kind" = "$PRIMARY_KIND" ] && continue
    case " $TARGETS " in *" $kind "*) ;; *) continue ;; esac
    case "$kind" in
      claude) legacy_dir=".claude" ;;
      codex) legacy_dir=".codex" ;;
      pi) legacy_dir=".agents" ;;
      antigravity) legacy_dir=".gemini/config" ;;
    esac
    # Interactive team skills (`meerkat-chat`, `meerkat-setup`, `coding-init`) are
    # refreshed in place on non-primary kinds when already present; only `director`
    # stays primary-only and is surfaced when an older sibling copy remains.
    legacy=""
    for team_skill in "$(director_skill_name)"; do
      [ -d "$TARGET_HOME/$legacy_dir/skills/$team_skill" ] || continue
      legacy="${legacy:+$legacy, }$team_skill"
    done
    [ -n "$legacy" ] && echo "install.sh: note: $legacy also exists on $kind — only the primary kind is refreshed; the old copy is kept (nothing is deleted)" >&2
  done
fi

# roles_for_kind <kind> — the roles assigned to this agent kind, space-separated.
roles_for_kind() {
  roles_out=""
  for role_pair in $ROLE_ASSIGNMENTS; do
    [ "${role_pair#*:}" = "$1" ] && roles_out="$roles_out ${role_pair%%:*}"
  done
  printf '%s\n' "${roles_out# }"
}

if [ -n "$SUPERVISOR" ] && [ -n "$supervisor_kinds_csv" ]; then
  echo "install.sh: supervisor: $SUPERVISOR (kinds:$supervisor_kinds_csv, scheduler: $SCHEDULER)"
  if [ "$SUPERVISOR" = "enable" ] && [ "$supervisor_loop_kind_count" -gt 1 ] && [ -z "$SUPERVISOR_ACTOR_KINDS_FLAG" ]; then
    echo "install.sh: supervisor: one loop supervisor per machine — $supervisor_kinds_csv is the primary kind; it holds the other kinds' sessions too, so role placement is how another platform joins"
  elif [ "$SUPERVISOR" != "enable" ]; then
    echo "install.sh: supervisor: every loop kind in --target, so no stray is left"
  fi
elif [ -n "$SUPERVISOR" ] && [ "$SKILL_HOST_ONLY" != "1" ]; then
  echo "install.sh: supervisor: $SUPERVISOR — no loop actor kind to act on"
fi

# ---------------------------------------------------------------------------
# Preflight (BM-18): every check that can fail fails here, before any state is
# written — a destination that cannot take the install and a port the taskd
# guard's board would bind but cannot are refused now, each with its remedy,
# instead of failing midway through a half-written install (paths) or as an
# EADDRINUSE restart loop reported only after the load (port). The Node floor
# already ran above (require_node); no other external tool is required by
# design — the failure paths run on shell builtins alone.
# ---------------------------------------------------------------------------
preflight_dir_ok() {
  # <path> <what> [remedy] — refuse a regular file, dangling symlink, or anything
  # that is not a directory sitting at the destination or along its ancestor chain
  # where mkdir -p must walk.
  preflight_check="$1"
  preflight_remedy="${3:-choose another --prefix}"
  while [ ! -d "$preflight_check" ]; do
    if [ -e "$preflight_check" ] || [ -L "$preflight_check" ]; then
      echo "install.sh: preflight: $2 exists and is not a directory: $preflight_check — remove or rename it, or $preflight_remedy" >&2
      return 1
    fi
    case "$preflight_check" in
      /*) preflight_parent="${preflight_check%/*}"; [ -z "$preflight_parent" ] && preflight_parent="/" ;;
      */*) preflight_parent="${preflight_check%/*}" ;;
      *) break ;;
    esac
    [ "$preflight_parent" = "$preflight_check" ] && break
    preflight_check="$preflight_parent"
  done
  return 0
}

preflight_writable() {
  # <path> <what> [remedy] — the deepest existing ancestor must be writable, or
  # the install's mkdir -p fails midway. A path that does not exist yet walks up
  # to the first directory that does.
  preflight_check="$1"
  preflight_remedy="${3:-choose another --prefix}"
  while [ ! -d "$preflight_check" ]; do
    case "$preflight_check" in
      /*) preflight_parent="${preflight_check%/*}"; [ -z "$preflight_parent" ] && preflight_parent="/" ;;
      */*) preflight_parent="${preflight_check%/*}" ;;
      *) preflight_parent="." ;;
    esac
    [ "$preflight_parent" = "$preflight_check" ] && break
    preflight_check="$preflight_parent"
  done
  if [ ! -w "$preflight_check" ]; then
    echo "install.sh: preflight: $2 is not writable (checked $preflight_check) — fix the permissions, or $preflight_remedy" >&2
    return 1
  fi
  return 0
}

if [ -z "$DRY_RUN" ]; then
  preflight_status=0
  for preflight_target in $TARGETS; do
    # The directory the skills actually land in — the agent dir may be a fine
    # directory while `skills/` inside it is a file, which is exactly the
    # occupation that would otherwise fail midway (mkdir -p on the destination).
    case "$preflight_target" in
      claude) preflight_dir="$TARGET_HOME/.claude/skills"; preflight_what="the claude skills directory" ;;
      codex) preflight_dir="$TARGET_HOME/.codex/skills"; preflight_what="the codex skills directory" ;;
      pi) preflight_dir="$TARGET_HOME/.agents/skills"; preflight_what="the pi skills directory" ;;
      antigravity) preflight_dir="$TARGET_HOME/.gemini/config/skills"; preflight_what="the antigravity skills directory" ;;
      openclaw) preflight_dir="$TARGET_HOME/.openclaw/skills"; preflight_what="the openclaw skills directory" ;;
      workbuddy) preflight_dir="$TARGET_HOME/.workbuddy/skills"; preflight_what="the workbuddy skills directory" ;;
      server) preflight_dir="$SERVER_ROOT"; preflight_what="the server runtime tree" ;;
      # doubao-gui resolves its destination from the active Doubao profile; that
      # surface installer owns the refusal and its message.
      *) continue ;;
    esac
    preflight_dir_ok "$preflight_dir" "$preflight_what" || preflight_status=1
    preflight_writable "$preflight_dir" "$preflight_what" || preflight_status=1
  done
  if [ "$HAS_KIND_TARGET" = "1" ]; then
    preflight_config_root="$(config_root)"
    if preflight_dir_ok "$preflight_config_root" "the per-kind config root ($preflight_config_root)" "set MEERKAT_TASKPANEL_CONFIG_DIR to a writable directory"; then
      preflight_writable "$preflight_config_root" "the per-kind config root ($preflight_config_root)" "set MEERKAT_TASKPANEL_CONFIG_DIR to a writable directory" || preflight_status=1
    else
      preflight_status=1
    fi
  fi

  # The port, only when the taskd guard step will actually load the unit — the
  # same skip conditions install_taskd_guard honours below. A board-shaped
  # listener is *not* an occupation: the guard step's own "a board is already
  # serving" report owns it, so an upgrade with the board running still works.
  if [ "$preflight_status" = "0" ] && [ "${NO_AUTOMATION:-}" != "1" ] \
      && [ "${MEERKAT_TASKPANEL_SKIP_TASKD_SERVICE:-}" != "1" ] \
      && [ "$SKILL_HOST_ONLY" != "1" ] \
      && command -v node >/dev/null 2>&1; then
    if ! node "$ROOT/scripts/install/lib/port-preflight.mjs" \
        --board-env "${MEERKAT_TASKPANEL_ENV_FILE:-$ROOT/.env}" \
        --prefix "$TARGET_HOME"; then
      echo "install.sh: preflight failed — nothing was installed" >&2
      exit 2
    fi
  fi

  if [ "$preflight_status" != "0" ]; then
    echo "install.sh: preflight failed — nothing was installed" >&2
    exit 2
  fi
fi

if [ -n "$DRY_RUN" ]; then
  echo "install.sh: dry run — no files will be changed"
fi

# The board-facing `.env`, seeded once, not per agent kind; never overwrites an existing
# file (it may hold a token). A server-only install lets server.sh seed the tree's own
# `.env`; a full install seeds that same path via the exported MEERKAT_TASKPANEL_ENV_FILE
# above. The per-kind configs are a separate file per kind, written by each installer.
if [ "$HAS_KIND_TARGET" = "1" ]; then
  seed_env_file
fi

# install_taskd_guard_step — write and load the taskd guard (one per machine).
#
# When a server target is installed it runs **between** the server and the agent
# kinds: an agent kind's `enable` loads the supervisor's session/subscribe units, and
# the first `taskctl` those units run calls `ensureBoard` — which used to lazily start
# a *second* taskd. With the guard installed afterwards, that lazy board took the write
# lock first and the guard's own daemon died `BOARD_ALREADY_RUNNING`, restarted every
# 10 s by KeepAlive (TP-0549). So a server install runs `server → taskd guard → agent
# kinds`. A run with no server target (an agent-only install, or a failed server
# target) keeps the guard at the end, exactly as before.
install_taskd_guard_step() {
  # Non-fatal by design: a failed agent kind is already reported, and letting the
  # guard step abort the run would leave its message as the only explanation.
  echo
  # A pure skill-host run reaches no daemon: there is no runtime tree for the guard to
  # keep alive, and the card's contract is zero service-manager calls on this path. A
  # combined run (`--target server,openclaw`) installs the guard with the runtime it
  # belongs to.
  if [ "$SKILL_HOST_ONLY" = "1" ]; then
    echo "taskd guard: skipped (a skill-host install creates no daemon)"
  elif ! install_taskd_guard; then
    echo "install.sh: the taskd guard step failed (see the message above)" >&2
  fi
}

status=0
summary=""
# Set once the guard step has run mid-loop (after the server target). The tail runs it
# only when no server target was installed — see the function above.
guard_installed=0

for target in $TARGETS; do
  # A personal-assistant skill host has no per-kind script: one surface installer reads the
  # platform table and installs the same two skills into that surface's native directory.
  skill_host_surface=""
  case "$target" in
    openclaw | workbuddy | doubao-gui)
      installer="$ROOT/scripts/install/skill-host.sh"
      skill_host_surface="$target"
      ;;
    *)
      installer="$ROOT/scripts/install/$target.sh"
      ;;
  esac
  if [ ! -f "$installer" ]; then
    echo "install.sh: missing installer for target '$target': $installer" >&2
    summary="$summary
FAIL $target — installer not found"
    status=1
    continue
  fi

  echo "install.sh: $target"

  # The supervisor action is per agent kind: one outside --supervisor-actor-kinds is handed an
  # empty request, so it installs exactly as it always did (write the units, print the
  # load command) and `_common.sh` never starts anything for it.
  kind_supervisor=""
  case " $SUPERVISOR_ACTOR_KINDS " in
    *" $target "*) kind_supervisor="$SUPERVISOR" ;;
  esac

  # Team-skill placement for this kind. ROLE_SKILLS is set even when empty: the
  # ${VAR+x} test in install_team_skills is what distinguishes the dispatcher path
  # from the documented direct scripts/install/<kind>.sh run.
  kind_is_primary=0
  kind_role_skills=""
  case "$target" in
    claude | codex | pi | antigravity)
      [ "$target" = "$PRIMARY_KIND" ] && kind_is_primary=1
      kind_role_skills="$(roles_for_kind "$target")"
      ;;
  esac

  if MEERKAT_TASKPANEL_TARGET_HOME="$TARGET_HOME" \
      MEERKAT_TASKPANEL_AGENT_NAME="$AGENT_NAME" \
      MEERKAT_TASKPANEL_AGENT_KIND_ORDER="$KIND_ORDER" \
      MEERKAT_TASKPANEL_IS_PRIMARY="$kind_is_primary" \
      MEERKAT_TASKPANEL_ROLE_SKILLS="$kind_role_skills" \
      MEERKAT_TASKPANEL_NO_AUTOMATION="$NO_AUTOMATION" \
      MEERKAT_TASKPANEL_CLAIM_UNASSIGNED="$CLAIM_UNASSIGNED" \
      MEERKAT_TASKPANEL_RECOVER_STALE="$RECOVER_STALE" \
      MEERKAT_TASKPANEL_WORKFLOW="$WORKFLOW" \
      MEERKAT_TASKPANEL_PING_INTERVAL="$PING_INTERVAL" \
      MEERKAT_TASKPANEL_CONTINUE_INTERVAL="$CONTINUE_INTERVAL" \
      MEERKAT_TASKPANEL_CONTINUE="$CONTINUE" \
      MEERKAT_TASKPANEL_SUPERVISOR="$kind_supervisor" \
      MEERKAT_TASKPANEL_SCHEDULER="$SCHEDULER" \
      MEERKAT_TASKPANEL_SUPERVISOR_ALLOW_NON_LOGIN_HOME="$SUPERVISOR_ALLOW_NON_LOGIN_HOME" \
      MEERKAT_TASKPANEL_LINK="$LINK" \
      MEERKAT_TASKPANEL_FORCE="$FORCE" \
      MEERKAT_TASKPANEL_DRY_RUN="$DRY_RUN" \
      MEERKAT_TASKPANEL_SKIP_NODE_CHECK="1" \
      MEERKAT_TASKPANEL_SKIP_WEB_BUILD="$SKIP_WEB_BUILD" \
      MEERKAT_TASKPANEL_SERVER_REPORT="$SERVER_REPORT" \
      MEERKAT_TASKPANEL_RUNTIME_CHANGED="$SERVER_TREE_CHANGED" \
      MEERKAT_TASKPANEL_SKILL_HOST="$skill_host_surface" \
      MEERKAT_TASKPANEL_DOUBAO_PROFILE="$DOUBAO_PROFILE" \
      bash "$installer"; then
    if [ "$target" = "server" ]; then
      SERVER_INSTALLED=1
      # `read` + `case` are builtins: no grep/cat under the tests' restricted PATH.
      if [ -s "$SERVER_REPORT" ]; then
        report_line=""
        IFS= read -r report_line < "$SERVER_REPORT" || true
        case "$report_line" in
          *'"changed":true'*) SERVER_TREE_CHANGED=1 ;;
        esac
      fi
      summary="$summary
OK   server — $SERVER_ROOT"
      # server → taskd guard → agent kinds (TP-0549): the supervisor units an agent
      # kind loads must find a board the guard already owns and serves.
      install_taskd_guard_step
      guard_installed=1
    elif [ -n "$skill_host_surface" ]; then
      host_dir="$(skill_host_agent_dir "$target")"
      if [ -n "$host_dir" ]; then
        summary="$summary
OK   $target — $TARGET_HOME/$host_dir/skills"
      else
        summary="$summary
OK   $target — the active Doubao profile's .user_skills/"
      fi
    else
      summary="$summary
OK   $target — $TARGET_HOME"
    fi
  else
    summary="$summary
FAIL $target — see the message above (re-run with --force to overwrite an existing install)"
    status=1
  fi
done

# Best-effort: `rm` is not guaranteed under the tests' restricted PATH, and a
# stray one-line report in the home prefix is harmless (the next run rewrites it).
if [ -n "$SERVER_REPORT" ] && command -v rm >/dev/null 2>&1; then
  rm -f "$SERVER_REPORT"
fi

# The machine-level view: one loop supervisor per machine. Status always reports it; an
# enable reports it only when this install covers more than one loop kind — the case where a
# defaulted single kind could leave an older sibling running. Read-only, best effort, never
# fatal — a report, not a gate. A dry run asks no service manager at all.
machine_view=0
if [ -n "$SUPERVISOR" ] && [ -z "$DRY_RUN" ] && [ -n "$supervisor_kinds_csv" ]; then
  if [ "$SUPERVISOR" = "status" ]; then
    machine_view=1
  elif [ "$SUPERVISOR" = "enable" ] && [ "$supervisor_loop_kind_count" -gt 1 ]; then
    machine_view=1
  fi
fi
if [ "$machine_view" = "1" ]; then
  machine_allow=""
  [ "$SUPERVISOR_ALLOW_NON_LOGIN_HOME" = "1" ] && machine_allow="--allow-non-login-home"
  node "$ROOT/scripts/install/lib/supervisor.mjs" machine-status \
    --home "$TARGET_HOME" \
    --agent "${AGENT_NAME:-Worker}" \
    --enabled "$supervisor_kinds_csv" \
    --action "$SUPERVISOR" $machine_allow || true
fi

# The wizard's human name is a server/UI value too, not just an agent-bundle one:
# record it as TASKCTL_HUMAN in the tree's single `.env`. Agent installs already
# carry it in their settings/shim; this covers server-only (and keeps one source
# of truth on a combined install).
if [ -n "$SERVER_INSTALLED" ] && [ -n "${MEERKAT_TASKPANEL_HUMAN_NAME:-}" ]; then
  ensure_file_key "$SERVER_ROOT/.env" "TASKCTL_HUMAN" "$MEERKAT_TASKPANEL_HUMAN_NAME"
fi

# The project map moved from beside each installed board skill to one file at the
# config root. Sweep every agent home — not only this run's targets — because a map
# is operator data and a kind installed earlier must still be found. A linked skill
# is followed only when the link points inside the config root; a link into another
# checkout is left alone (this installer never edits another tree), with a hint.
map_root="$(config_root)"
# Only when agent kinds are part of this install: a server-only run has no business
# moving an agent home's map into the server tree (whose config root is different).
if [ "$HAS_KIND_TARGET" = "1" ]; then
  for kind_dir in .claude .openclaw .codex .agents; do
    kind="${kind_dir#.}"
    [ "$kind" = "agents" ] && kind="pi"
    skill="$TARGET_HOME/$kind_dir/skills/meerkat-cli"

    if [ -L "$skill" ]; then
      link_target="$(cd "$skill" 2>/dev/null && pwd -P || true)"
      case "$link_target" in
        "$map_root"/*) migrate_project_map "$kind" "$skill/projects.json" || true ;;
        *)
          [ -e "$skill/projects.json" ] && \
            echo "$kind: linked skill outside the config root — left $skill/projects.json alone;" \
                 "register it with taskctl project map set and remove the old file"
          ;;
      esac
    else
      migrate_project_map "$kind" "$skill/projects.json" || true
    fi

    # A legacy directory that is itself a link is left alone; a real one is operator
    # data in the agent home and its map is migrated even for a linked board skill.
    # Every retired name, newest first — the same inventory `install_skill` migrates.
    for legacy_name in $(legacy_board_skill_names "$(board_skill_name)"); do
      legacy="$TARGET_HOME/$kind_dir/skills/$legacy_name"
      [ -L "$legacy" ] || migrate_project_map "$kind" "$legacy/projects.json" || true
    done
  done
fi

# Retired keys: the shared board `.env` and every per-kind config. This runs after
# the per-kind writers (which re-append unknown keys) so nothing resurrects the line;
# the loader refuses it in the shared file, so leaving it would break every command.
shared_env="${MEERKAT_TASKPANEL_ENV_FILE:-$ROOT/.env}"
strip_env_key "$shared_env" MEERKAT_TASKPANEL_PROJECTS_JSON
for kind in claude openclaw codex pi antigravity; do
  strip_env_key "$map_root/.env.$kind" MEERKAT_TASKPANEL_PROJECTS_JSON
done

# The hub is not a unit, so no service manager can restart it: stop the one the
# previous code started. It stays after the retired-key strip above (an old shared
# `.env` would make the resolving CLI refuse to load), and a server install has
# already loaded the guard by now, so the board it resolves is the new one. Non-fatal.
echo
if ! stop_local_hub; then
  echo "install.sh: the hub stop step failed (see the message above)" >&2
fi

# No server target installed (an agent-only run, or a server target that failed):
# the guard still runs here, at the end, as it always did. A server install already
# ran it between the server and the agent kinds — see install_taskd_guard_step.
if [ "$guard_installed" != "1" ]; then
  install_taskd_guard_step
fi

echo
echo "== install summary =="
echo "$summary" | sed '/^$/d'

if [ "$status" -ne 0 ]; then
  echo
  echo "install.sh: one or more agent kinds failed (exit $status)" >&2
else
  echo
  if [ -n "$DRY_RUN" ]; then
    echo "install.sh: dry run complete — nothing was changed"
  elif [ "$SKILL_HOST_ONLY" = "1" ]; then
    echo "install.sh: done. The skill host loads its two skills from the directory above; its agent"
    echo "             runs \`taskctl\` from PATH, or with MEERKAT_TASKPANEL_ROOT/REPO set."
    echo "             See docs/ops/install.md § Personal-assistant skill hosts."
  else
    echo "install.sh: done. Next step: register the agent's plugin/bundle (see docs/ops/install.md),"
    echo "             or point the agent at the installed skill directory."
  fi
fi

# The wrapper cannot print this itself: a wizard-chosen target/prefix is unknown
# until this script has run. Source installs get the same advice.
if [ -n "$SERVER_INSTALLED" ] && [ -z "$DRY_RUN" ]; then
  echo
  echo "Installed under $SERVER_ROOT"
  echo "  taskd:   $SERVER_ROOT/bin/taskd"
  echo "  taskctl: $SERVER_ROOT/bin/taskctl"
  echo "Add $SERVER_ROOT/bin to PATH, or use \`npm install -g meerkat-taskpanel\`."
fi

exit "$status"
