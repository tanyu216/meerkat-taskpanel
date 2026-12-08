#!/usr/bin/env bash
#
# The installer ships its own test (BM-18): a full sandboxed install plus an
# idempotent re-run, asserted end to end.
#
#   bash scripts/install/test.sh                 # sandbox, removed on exit
#   bash scripts/install/test.sh --prefix <dir>  # your directory, left in place
#
# What it proves, in order: the dispatcher installs every target (`--target all`)
# into a sandbox prefix — each agent kind's board skill readable through its
# destination, the team skills on the primary kind, the server tree with its
# launchers and install state — and a second identical run is a no-op (exit 0,
# the recorded src digest stable, the skill layer reporting "already installed").
#
# What it deliberately does not touch: no service manager (the taskd guard and
# the hub stop are bypassed with the installer's own test-only keys, and the
# supervisor is `none`), no web build (`--skip-web-build`), and nothing outside
# the sandbox prefix. The service-manager legs live in the repository's
# `test/install/**` suites against fake managers; the red lines this script
# gestures at are written down in docs/maintenance/install.md.
#
# Exit: 0 pass · 1 fail (the failing step and its log are printed).

set -u

ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
PREFIX_ARG=""

usage() {
  cat <<'EOF'
Usage: bash scripts/install/test.sh [--prefix <dir>]

Run a full install.sh into a sandbox prefix, assert the artifacts, re-run and
assert idempotence. --prefix uses the given directory (left in place) instead
of a temp sandbox (removed on exit).
EOF
}

while [ "$#" -gt 0 ]; do
  case "$1" in
    --prefix)
      [ "$#" -ge 2 ] || { echo "selftest: --prefix requires a directory" >&2; exit 2; }
      PREFIX_ARG="$2"
      shift 2
      ;;
    -h | --help)
      usage
      exit 0
      ;;
    *)
      echo "selftest: unknown option: $1" >&2
      usage >&2
      exit 2
      ;;
  esac
done

fail() {
  echo "selftest: FAIL — $*" >&2
  exit 1
}

command -v node >/dev/null 2>&1 || fail "node is not on PATH — the self-test installs with the real toolchain"
command -v bash >/dev/null 2>&1 || fail "bash is not on PATH"

LOG_DIR="$(mktemp -d "${TMPDIR:-/tmp}/meerkat-taskpanel-selftest-logs-XXXXXX")"
if [ -n "$PREFIX_ARG" ]; then
  SANDBOX="$(cd "$PREFIX_ARG" && pwd)" || fail "--prefix directory does not exist: $PREFIX_ARG"
  [ "$SANDBOX" != "/" ] || fail "--prefix must not be /"
  rm -rf "$SANDBOX/home" "$SANDBOX/env" "$SANDBOX/config" 2>/dev/null || true
  trap 'rm -rf "$LOG_DIR"' EXIT
else
  SANDBOX="$(mktemp -d "${TMPDIR:-/tmp}/meerkat-taskpanel-selftest-XXXXXX")"
  trap 'rm -rf "$SANDBOX" "$LOG_DIR"' EXIT
fi

HOME_DIR="$SANDBOX/home"
ENV_FILE="$SANDBOX/env/.env"
CONFIG_DIR="$SANDBOX/config"
TREE="$HOME_DIR/.meerkat-taskpanel"

run_install() {
  MEERKAT_TASKPANEL_SKIP_TASKD_SERVICE=1 \
  MEERKAT_TASKPANEL_SKIP_HUB_STOP=1 \
  MEERKAT_TASKPANEL_SUPERVISOR=none \
  MEERKAT_TASKPANEL_ENV_FILE="$ENV_FILE" \
  MEERKAT_TASKPANEL_CONFIG_DIR="$CONFIG_DIR" \
  bash "$ROOT/install.sh" --prefix "$HOME_DIR" --yes --skip-web-build --target all
}

# need <path> <what>
need() {
  [ -e "$1" ] || fail "$2 is missing: $1"
}

echo "selftest: install (--target all, sandbox $HOME_DIR)"
if ! run_install > "$LOG_DIR/install-1.log" 2>&1; then
  tail -n 40 "$LOG_DIR/install-1.log" >&2
  fail "the first install exited non-zero"
fi

for kind_dir in .claude .codex .agents; do
  need "$HOME_DIR/$kind_dir/skills/meerkat-cli/SKILL.md" "the $kind_dir board skill"
done
for team in director meerkat-chat meerkat-setup coding-init; do
  need "$HOME_DIR/.claude/skills/$team/SKILL.md" "the team skill $team (primary kind)"
done
need "$TREE/src/server/main.mjs" "the server tree"
need "$TREE/bin/taskd" "the taskd launcher"
need "$TREE/bin/taskctl" "the taskctl launcher"
need "$TREE/.install-state.json" "the install state record"
need "$TREE/.data" "the data directory"

install_state="$LOG_DIR/install-state-1.json"
cp "$TREE/.install-state.json" "$install_state"

echo "selftest: idempotent re-run"
if ! run_install > "$LOG_DIR/install-2.log" 2>&1; then
  tail -n 40 "$LOG_DIR/install-2.log" >&2
  fail "the re-run exited non-zero — the install is not idempotent"
fi

digest_of() {
  node -e 'const s = JSON.parse(require("fs").readFileSync(process.argv[1], "utf8")); if (!s.srcDigest) process.exit(3); process.stdout.write(s.srcDigest);' "$1"
}
digest_before="$(digest_of "$install_state")" || fail "the recorded install state carries no src digest"
digest_after="$(digest_of "$TREE/.install-state.json")" || fail "the re-run lost the install state record"
[ "$digest_before" = "$digest_after" ] || fail "the re-run changed the recorded src digest ($digest_before -> $digest_after)"

grep -q "already installed" "$LOG_DIR/install-2.log" || {
  tail -n 40 "$LOG_DIR/install-2.log" >&2
  fail "the re-run re-wrote the skills instead of leaving them (no 'already installed' line)"
}

echo "selftest: PASS — install + idempotent re-run (sandbox $SANDBOX)"
exit 0
