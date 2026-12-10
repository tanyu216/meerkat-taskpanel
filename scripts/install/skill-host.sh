#!/usr/bin/env bash
# Install the Meerkat skills into a personal-assistant skill host.
#
# The host loads two skills — the board contract (`meerkat-cli`) and the human console
# (`meerkat-chat`). Nothing else is written: no director/role skills, no taskctl shim, no
# per-kind config, no scheduling unit. The host's own agent runs `taskctl` from PATH, or with
# MEERKAT_TASKPANEL_ROOT / MEERKAT_TASKPANEL_REPO pointing at an installed runtime.
#
# Surfaces (one row each — see skill_host_valid / skill_host_agent_dir in _common.sh):
#   openclaw    <home>/.openclaw/skills/{meerkat-cli,meerkat-chat}
#   workbuddy   <home>/.workbuddy/skills/{meerkat-cli,meerkat-chat}
#   doubao-gui  the active Doubao profile's local-mode .user_skills/ directory
#
# Sourced environment (forwarded by install.sh):
#   MEERKAT_TASKPANEL_SKILL_HOST        surface name
#   MEERKAT_TASKPANEL_TARGET_HOME       install root (default: $HOME)
#   MEERKAT_TASKPANEL_DOUBAO_PROFILE    explicit Doubao profile (else Local State / mtime)
#   MEERKAT_TASKPANEL_FORCE / MEERKAT_TASKPANEL_DRY_RUN
set -eu
. "$(cd "$(dirname "$0")" && pwd)/_common.sh"

surface="${MEERKAT_TASKPANEL_SKILL_HOST:-}"
if ! skill_host_valid "$surface"; then
  echo "skill-host: unknown surface '${surface}' (expected openclaw|workbuddy|doubao-gui)" >&2
  exit 2
fi

if [ "$surface" = "doubao-gui" ]; then
  # The destination is the active profile's local-agent workspace, not a path under the
  # install root: resolve it, and refuse to guess when the client or profile is gone. The
  # resolver never creates a profile, so a misspelt --profile cannot write elsewhere.
  profile_flag="${MEERKAT_TASKPANEL_DOUBAO_PROFILE:-}"
  resolve_args=(--home "$(target_home)")
  if [ -n "$profile_flag" ]; then
    resolve_args+=(--profile "$profile_flag")
  fi
  if ! resolved="$(node "$(script_dir)/lib/doubao-profile.mjs" "${resolve_args[@]}")"; then
    echo "doubao-gui: nothing was written. For a manual import, generate the bundle:" >&2
    echo "  node $(repo_root)/scripts/install/lib/skill-bundle.mjs --out meerkat-skills.zip" >&2
    exit 2
  fi
  IFS="$(printf '\t')" read -r doubao_profile doubao_workspace <<EOF
$resolved
EOF
  user_skills="$doubao_workspace/.user_skills"
  echo "doubao-gui: profile $doubao_profile"
  install_skill "" "$surface" "$(board_skill_name)" copy "$user_skills/$(board_skill_name)"
  install_skill "" "$surface" "$(chat_skill_name)" copy "$user_skills/$(chat_skill_name)"
  exit 0
fi

# `copy` refuses --link: a symlink would put this checkout into a third-party host and break
# the moment the checkout moves.
agent_dir="$(skill_host_agent_dir "$surface")"
install_skill "$agent_dir" "$surface" "$(board_skill_name)" copy
install_skill "$agent_dir" "$surface" "$(chat_skill_name)" copy
