#!/usr/bin/env bash
# Install the Meerkat skills into a personal-assistant skill host.
#
# The host loads two skills straight from its own native skills directory: the board
# contract (`meerkat`) and the human console (`meerkat-chat`). Nothing else is written —
# no director/role skills, no taskctl shim, no per-kind config, no scheduling unit — and
# the host's own agent runs `taskctl` from PATH, or with MEERKAT_TASKPANEL_ROOT /
# MEERKAT_TASKPANEL_REPO pointing at an installed runtime.
#
# Sourced environment (forwarded by install.sh):
#   MEERKAT_TASKPANEL_SKILL_HOST  surface name: openclaw | workbuddy | doubao-cli
#   MEERKAT_TASKPANEL_TARGET_HOME install root (default: $HOME)
#   MEERKAT_TASKPANEL_FORCE / MEERKAT_TASKPANEL_DRY_RUN
#
# The platform table lives in _common.sh (`skill_host_agent_dir`): one row per surface.
set -eu
. "$(cd "$(dirname "$0")" && pwd)/_common.sh"

surface="${MEERKAT_TASKPANEL_SKILL_HOST:-}"
agent_dir="$(skill_host_agent_dir "$surface")" || {
  echo "skill-host: unknown surface '${surface}' (expected openclaw|workbuddy|doubao-cli)" >&2
  exit 2
}

# `copy` refuses --link: a symlink would put this checkout into a third-party host and
# break the moment the checkout moves.
install_skill "$agent_dir" "$surface" "$(board_skill_name)" copy
install_skill "$agent_dir" "$surface" "$(chat_skill_name)" copy
