#!/usr/bin/env bash
# Backward-compatible thin wrapper for the pure Node.js installer (scripts/install/cli.mjs).
set -eu

ROOT="$(cd "$(dirname "$0")" && pwd)"

if ! command -v node >/dev/null 2>&1; then
  min="${MEERKAT_TASKPANEL_MIN_NODE:-22}"
  echo "node: no 'node' on PATH." >&2
  echo "Meerkat TaskPanel needs Node >= $min (the engine uses the built-in node:sqlite module)." >&2
  echo "Install Node $min or newer, then re-run: https://nodejs.org/  (or 'nvm install $min')." >&2
  echo "install.sh: aborting (re-run with --skip-node-check to bypass this check)." >&2
  exit 2
fi

MEERKAT_TASKPANEL_INVOKED_VIA="install.sh" exec node "$ROOT/scripts/install/cli.mjs" "$@"
