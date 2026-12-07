#!/usr/bin/env bash
# Install Meerkat TaskPanel for Antigravity (`agy acp`):
#   1. board skill  → ~/.gemini/config/skills/meerkat-cli
#   2. team skills  → director/chat/setup when antigravity is the primary kind, plus the
#                     role skills install.sh assigned to this kind (copies)
#   3. taskctl shim → ~/.gemini/config/bin/taskctl (injects --actor-kind antigravity)
#   4. scheduling   → ~/.gemini/config/scheduling/{launchd,systemd,cron}, the loop state
#                     directory (<config root>/loop/) and the per-kind config
#                     (<program root>/.env.antigravity)
set -eu
. "$(cd "$(dirname "$0")" && pwd)/_common.sh"

install_skill ".gemini/config" "antigravity"
install_team_skills ".gemini/config" "antigravity"

export_tp_env ".gemini/config" "antigravity"

emit_file "taskctl-shim.sh" "$TP_SHIM" --exec
reconcile_taskctl_on_path

if [ "${MEERKAT_TASKPANEL_NO_AUTOMATION:-}" = "1" ]; then
  echo "antigravity: --no-automation — skipping the scheduling units"
  apply_supervisor
else
  install_scheduling
  write_agent_config
fi
