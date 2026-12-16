<script setup>
/**
 * B28 · Agents view — role observability page (TP-0614).
 *
 * Contract: `design/fidelity-agents-view.md` · `design/BLOCKS.md` B28 ·
 * `design/DESIGN.md` §38.
 *
 *   * **Single selection truth (R1/R2)**: `agents.selectedRole` binds directly
 *     to `[data-agents-view][data-agents-role]`, and every row's `aria-current`,
 *     the runs scope chip `[data-agents-runs-role]`, and the four mutually
 *     exclusive run-area faces derive from it reactively.
 *   * **Board-derived roster & presence (O-1)**: `deriveAgentRoster(board)`
 *     mirrors the sidebar roster 1:1.
 *   * **P2 7d summary verbatim (R3/R4)**: reads `GET /api/v1/tasks/sessions/summary?window=7d`
 *     with zero client-side aggregation; missing values render an em dash with
 *     an explanatory `title` and never fall back to `0`. Cost is claude-only.
 *   * **Recent runs (R5/R6)**: reads `GET /api/v1/sessions?owner=<role>` for
 *     the selected role, reusing the drawer session segment's materials and
 *     formatting helpers in a shared-grid read-only table.
 */
import { computed, watch } from "vue";

import { buildAgentsPulse, buildRosterRows, buildRunRows, deriveAgentRoster } from "../../lib/agents-view.js";
import {
  agents,
  loadAgentsSummary,
  loadAllRuns,
  loadRoleRuns,
  replaceAgentsQuery,
  setAgentsTab,
  setSelectedRole,
} from "../../stores/agents.js";
import { board, openDetail } from "../../stores/board.js";
import { llmRouting, loadLlmRouting } from "../../stores/llm-routing.js";
import { view } from "../../stores/ui.js";

import RoutingRulesPanel from "./RoutingRulesPanel.vue";

const shown = computed(() => view.value === "agents");
const selectedRole = computed(() => agents.selectedRole);
const activeTab = computed(() => agents.activeTab);

const roster = computed(() => deriveAgentRoster(board));

const rosterRows = computed(() =>
  buildRosterRows(roster.value, agents.entries),
);

const workloadSource = computed(() => {
  if (board.inboxLoaded) return board.inboxTasks;
  if (board.activeLoaded) return board.activeTasks;
  return board.tasks;
});

const routingTasks = computed(() => [
  ...(board.tasks ?? []),
  ...(board.activeTasks ?? []),
  ...(board.inboxTasks ?? []),
]);

const pulse = computed(() =>
  buildAgentsPulse(roster.value, agents.entries, workloadSource.value, {
    window: agents.window,
    since: agents.since,
    until: agents.until,
  }),
);

const tasksById = computed(() => {
  const map = new Map();
  for (const task of board.inboxTasks ?? []) {
    if (task?.id) map.set(task.id, task);
  }
  for (const task of board.tasks ?? []) {
    if (task?.id && !map.has(task.id)) map.set(task.id, task);
  }
  return map;
});

const selectedRuns = computed(() => {
  const role = selectedRole.value;
  const source = role !== null ? (agents.runsByRole[role] ?? []) : agents.allRuns;
  return buildRunRows(source, { since: agents.since, limit: 50, tasksById: tasksById.value });
});

const selectedRunsLoaded = computed(() => {
  const role = selectedRole.value;
  return role !== null ? Boolean(agents.runsLoaded[role]) : agents.allRunsLoaded;
});

const runsLoadingNow = computed(() =>
  selectedRole.value !== null ? agents.runsLoading : agents.allRunsLoading,
);

const loadingNow = computed(
  () =>
    activeTab.value === "routing"
      ? llmRouting.loading && !llmRouting.loaded
      : (agents.loading && !agents.loaded) ||
        (runsLoadingNow.value && !selectedRunsLoaded.value),
);

const overviewShown = computed(() => shown.value && activeTab.value === "overview");
const showTable = computed(() => overviewShown.value && selectedRuns.value.length > 0);
const showEmpty = computed(
  () =>
    overviewShown.value &&
    !runsLoadingNow.value &&
    selectedRunsLoaded.value &&
    selectedRuns.value.length === 0,
);

/** Fetch the 7d summary, runs, and routing snapshot whenever the view opens. */
watch(
  shown,
  (isShown) => {
    if (!isShown) return;
    void loadAgentsSummary();
    if (selectedRole.value !== null) void loadRoleRuns(selectedRole.value);
    else void loadAllRuns();
    if (activeTab.value === "routing" || !llmRouting.loaded || llmRouting.stale) {
      void loadLlmRouting({ silent: llmRouting.loaded });
    }
  },
  { immediate: true },
);

/** Refresh routing rules & model catalog whenever switching into the Routing rules tab. */
watch(activeTab, (tab) => {
  if (!shown.value || tab !== "routing") return;
  void loadLlmRouting({ silent: llmRouting.loaded });
});

/** Fetch recent runs whenever role selection changes while on the Agents view. */
watch(selectedRole, (role) => {
  if (!shown.value) return;
  if (role !== null) void loadRoleRuns(role);
  else void loadAllRuns();
});

/** Switch between Overview and Routing rules sub-tabs (`?tab=routing`). */
function onSelectTab(tab) {
  setAgentsTab(tab);
  replaceAgentsQuery();
}

/** Select a role inside the view (idempotent on repeat press; updates `?role=`). */
function onSelectRole(name) {
  setSelectedRole(name);
  replaceAgentsQuery();
}

/** Clear role scoping back to all-agents overview runs. */
function onClearRole() {
  setSelectedRole(null);
  replaceAgentsQuery();
}
</script>

<template>
  <section
    class="td-agents-view"
    data-agents-view
    :data-agents-active-tab="activeTab"
    :data-agents-role="selectedRole || undefined"
    :data-view-loading="loadingNow ? 'true' : 'false'"
    :aria-busy="loadingNow ? 'true' : 'false'"
    :hidden="!shown"
  >
    <header class="td-agents-head" data-agents-head>
      <div class="td-agents-head-text">
        <h1 class="td-agents-title" data-agents-title data-i18n="agents.title">{{ $t("agents.title") }}</h1>
        <p class="td-agents-sub" data-i18n="agents.subtitle">{{ $t("agents.subtitle") }}</p>
      </div>
      <div
        class="tabs tabs-box td-tabs td-agents-tabs"
        data-agents-tabs
        role="group"
        data-i18n-aria-label="agents.tabs.label"
        :aria-label="$t('agents.tabs.label')"
      >
        <button
          type="button"
          class="tab td-tab"
          data-agents-tab="overview"
          :aria-pressed="String(activeTab === 'overview')"
          data-i18n="agents.tab.overview"
          @click="onSelectTab('overview')"
        >{{ $t("agents.tab.overview") }}</button>
        <button
          type="button"
          class="tab td-tab"
          data-agents-tab="routing"
          :aria-pressed="String(activeTab === 'routing')"
          data-i18n="agents.tab.routing"
          @click="onSelectTab('routing')"
        >{{ $t("agents.tab.routing") }}</button>
      </div>
    </header>

    <div class="td-agents-panel" data-agents-panel="overview" :hidden="activeTab !== 'overview'">

    <!-- B28.0 · 7-day Fleet Pulse strip: active roles, turns & completion bar,
         board-wide agent workload, and Claude-reported cost & window. -->
    <section
      class="td-agents-pulse"
      data-agents-pulse
      :aria-label="$t('agents.pulse.label')"
      data-i18n-aria-label="agents.pulse.label"
    >
      <div class="td-agents-pulse-card" data-agents-pulse-card="roles">
        <div class="td-agents-pulse-top">
          <span class="td-agents-pulse-label" data-i18n="agents.pulse.roles.label">{{ $t("agents.pulse.roles.label") }}</span>
          <span class="td-agents-pulse-sub td-mono">{{ $t("agents.pulse.roles.sub", pulse.roles.running, pulse.roles.idle) }}</span>
        </div>
        <div class="td-agents-pulse-value td-mono">
          <span>{{ pulse.roles.running }}</span>
          <span class="td-agents-pulse-denom">/ {{ pulse.roles.total }}</span>
        </div>
        <div v-if="pulse.roles.platforms.length > 0" class="td-agents-pulse-chips">
          <span
            v-for="item in pulse.roles.platforms"
            :key="item.platform"
            class="td-agents-pulse-platform"
          >
            <span class="badge badge-xs td-agent-badge" :data-agent-platform="item.platform">{{ item.platform }}</span>
            <span class="td-agents-pulse-pcount td-mono">{{ item.count }}</span>
          </span>
        </div>
      </div>

      <div class="td-agents-pulse-card" data-agents-pulse-card="turns">
        <div class="td-agents-pulse-top">
          <span class="td-agents-pulse-label" data-i18n="agents.pulse.turns.label">{{ $t("agents.pulse.turns.label") }}</span>
          <span v-if="pulse.turns.successRatePct !== null" class="td-agents-pulse-pill td-mono">
            {{ $t("agents.pulse.turns.rate", pulse.turns.successRatePct) }}
          </span>
        </div>
        <div class="td-agents-pulse-value td-mono">
          <template v-if="pulse.turns.total !== null">{{ pulse.turns.total }}</template>
          <span
            v-else
            class="td-st-missing"
            data-i18n-title="agents.pulse.turns.empty"
            :title="$t('agents.pulse.turns.empty')"
          >—</span>
        </div>
        <div v-if="pulse.turns.total !== null" class="td-agents-pulse-meter" aria-hidden="true">
          <span class="td-agents-pulse-seg td-agents-pulse-seg-ok" :style="{ width: `${pulse.turns.bar.completedPct}%` }"></span>
          <span class="td-agents-pulse-seg td-agents-pulse-seg-fail" :style="{ width: `${pulse.turns.bar.failedPct}%` }"></span>
          <span class="td-agents-pulse-seg td-agents-pulse-seg-int" :style="{ width: `${pulse.turns.bar.interruptedPct}%` }"></span>
        </div>
        <div class="td-agents-pulse-foot td-mono">
          <template v-if="pulse.turns.total !== null">
            {{ $t("agents.pulse.turns.sub", pulse.turns.completed, pulse.turns.failed, pulse.turns.interrupted) }}
          </template>
          <span v-else data-i18n="agents.pulse.turns.empty">{{ $t("agents.pulse.turns.empty") }}</span>
        </div>
      </div>

      <div class="td-agents-pulse-card" data-agents-pulse-card="workload">
        <div class="td-agents-pulse-top">
          <span class="td-agents-pulse-label" data-i18n="agents.pulse.workload.label">{{ $t("agents.pulse.workload.label") }}</span>
          <span v-if="pulse.workload.liveSessions > 0" class="td-agents-pulse-live td-mono">
            <span class="td-agents-pulse-livedot" aria-hidden="true"></span>
            {{ $t("agents.pulse.workload.live", pulse.workload.liveSessions) }}
          </span>
        </div>
        <div class="td-agents-pulse-value td-mono">{{ pulse.workload.total }}</div>
        <div class="td-agents-pulse-foot td-mono">
          {{ $t("agents.pulse.workload.sub", pulse.workload.inProgress, pulse.workload.inReview, pulse.workload.waiting, pulse.workload.queued) }}
        </div>
      </div>

      <div class="td-agents-pulse-card" data-agents-pulse-card="cost">
        <div class="td-agents-pulse-top">
          <span class="td-agents-pulse-label" data-i18n="agents.pulse.cost.label">{{ $t("agents.pulse.cost.label") }}</span>
          <span class="td-agents-pulse-window td-mono">{{ $t("agents.pulse.cost.window", pulse.cost.window) }}</span>
        </div>
        <div class="td-agents-pulse-value td-mono">
          <template v-if="pulse.cost.value !== null">{{ pulse.cost.value }}</template>
          <span
            v-else
            class="td-st-missing"
            data-i18n-title="drawer.session.notReported"
            :title="$t('drawer.session.notReported')"
          >—</span>
        </div>
        <div class="td-agents-pulse-foot td-mono">
          <template v-if="pulse.cost.value !== null && pulse.cost.rangeText">
            {{ $t("agents.pulse.cost.sub", pulse.cost.claudeRolesReporting, pulse.cost.rangeText) }}
          </template>
          <template v-else-if="pulse.cost.value !== null">
            {{ $t("agents.pulse.cost.subNoRange", pulse.cost.claudeRolesReporting) }}
          </template>
          <span v-else data-i18n="agents.pulse.cost.none">{{ $t("agents.pulse.cost.none") }}</span>
        </div>
      </div>
    </section>

    <!-- B28.1 · the roster: one row per role; identity half is a real button,
         5-metric strip is display-only. -->
    <div class="td-agents-roster" data-agents-roster>
      <div
        v-for="row in rosterRows"
        :key="row.name"
        class="td-agents-row"
        data-agents-row
        :data-agents-name="row.name"
        :data-agents-platform="row.platform"
      >
        <button
          type="button"
          class="td-agents-row-btn"
          data-agents-select
          :aria-current="selectedRole === row.name ? 'true' : 'false'"
          @click="onSelectRole(row.name)"
        >
          <span
            class="td-presence"
            :data-presence="row.presence"
            role="img"
            :data-i18n-aria-label="`presence.${row.presence}`"
            :aria-label="$t(`presence.${row.presence}`)"
          ></span>
          <span class="td-agents-name td-mono">{{ row.name }}</span>
          <span class="badge badge-xs td-agent-badge" :data-agent-platform="row.platform">{{ row.platform }}</span>
          <span v-if="row.nowIdentifier" class="td-agents-now td-mono" data-agents-now :title="row.nowTitle">{{ row.nowIdentifier }}</span>
        </button>

        <span class="td-agents-strip">
          <span class="td-agents-metric">
            <span class="td-agents-metric-label" data-i18n="agents.metric.turns">{{ $t("agents.metric.turns") }}</span>
            <span class="td-agents-metric-value td-mono" data-agents-metric="turns">
              <template v-if="row.metrics.turns.value !== null">{{ row.metrics.turns.value }}</template>
              <span
                v-else
                class="td-st-missing"
                :data-i18n-title="`${row.metrics.turns.missingKey}`"
                :data-i18n-arg="row.name"
                :title="$t(row.metrics.turns.missingKey, row.name)"
              >—</span>
            </span>
          </span>

          <span class="td-agents-metric">
            <span class="td-agents-metric-label" data-i18n="agents.metric.outcome">{{ $t("agents.metric.outcome") }}</span>
            <span
              class="td-agents-metric-value td-mono"
              data-agents-metric="outcome"
              :title="row.metrics.outcome.title || undefined"
            >
              <template v-if="row.metrics.outcome.value !== null">{{ row.metrics.outcome.value }}</template>
              <span
                v-else
                class="td-st-missing"
                :data-i18n-title="`${row.metrics.outcome.missingKey}`"
                :data-i18n-arg="row.name"
                :title="$t(row.metrics.outcome.missingKey, row.name)"
              >—</span>
            </span>
          </span>

          <span class="td-agents-metric">
            <span class="td-agents-metric-label" data-i18n="agents.metric.duration">{{ $t("agents.metric.duration") }}</span>
            <span
              class="td-agents-metric-value td-mono"
              data-agents-metric="duration"
              :title="row.metrics.duration.title || undefined"
            >
              <template v-if="row.metrics.duration.value !== null">{{ row.metrics.duration.value }}</template>
              <span
                v-else
                class="td-st-missing"
                :data-i18n-title="`${row.metrics.duration.missingKey}`"
                :data-i18n-arg="row.metrics.duration.missingKey === 'agents.runs.empty' ? row.name : undefined"
                :title="row.metrics.duration.missingKey === 'agents.runs.empty' ? $t(row.metrics.duration.missingKey, row.name) : $t(row.metrics.duration.missingKey)"
              >—</span>
            </span>
          </span>

          <span class="td-agents-metric">
            <span class="td-agents-metric-label" data-i18n="agents.metric.cost">{{ $t("agents.metric.cost") }}</span>
            <span class="td-agents-metric-value td-mono" data-agents-metric="cost">
              <template v-if="row.metrics.cost.value !== null">{{ row.metrics.cost.value }}</template>
              <span
                v-else
                class="td-st-missing"
                :data-i18n-title="`${row.metrics.cost.missingKey}`"
                :data-i18n-arg="row.metrics.cost.missingKey === 'agents.runs.empty' ? row.name : undefined"
                :title="row.metrics.cost.missingKey === 'agents.runs.empty' ? $t(row.metrics.cost.missingKey, row.name) : $t(row.metrics.cost.missingKey)"
              >—</span>
            </span>
          </span>

          <span class="td-agents-metric">
            <span class="td-agents-metric-label" data-i18n="agents.metric.lastActive">{{ $t("agents.metric.lastActive") }}</span>
            <span class="td-agents-metric-value td-mono" data-agents-metric="lastActive">
              <time
                v-if="row.metrics.lastActive.time !== null"
                :datetime="row.metrics.lastActive.iso"
                :title="row.metrics.lastActive.time.absolute"
                :data-i18n="`${row.metrics.lastActive.time.key}`"
                :data-i18n-arg="row.metrics.lastActive.time.arg"
              >{{ $t(row.metrics.lastActive.time.key, row.metrics.lastActive.time.arg) }}</time>
              <span
                v-else
                class="td-st-missing"
                :data-i18n-title="`${row.metrics.lastActive.missingKey}`"
                :data-i18n-arg="row.name"
                :title="$t(row.metrics.lastActive.missingKey, row.name)"
              >—</span>
            </span>
          </span>
        </span>
      </div>
    </div>

    <!-- B28.2 · recent runs: defaults to all agents on overview, or narrows to the selected role. -->
    <section class="td-agents-runs" data-agents-runs>
      <header class="td-agents-runs-head" data-agents-runs-header>
        <h2 class="td-agents-runs-title" data-agents-runs-title>
          <span data-i18n="agents.runs.title">{{ $t("agents.runs.title") }}</span>
          <span class="td-agents-runs-role td-mono" data-agents-runs-role :hidden="!selectedRole">{{ selectedRole ?? "" }}</span>
          <span v-if="!selectedRole" class="td-agents-runs-all" data-i18n="agents.runs.allRoles">{{ $t("agents.runs.allRoles") }}</span>
        </h2>
        <button
          v-if="selectedRole"
          type="button"
          class="td-agents-runs-reset"
          data-agents-runs-reset
          data-i18n="agents.runs.showAll"
          @click="onClearRole"
        >{{ $t("agents.runs.showAll") }}</button>
      </header>

      <p
        class="td-agents-runs-hint"
        data-agents-runs-unselected
        data-i18n="agents.runs.unselected"
        hidden
      >{{ $t("agents.runs.unselected") }}</p>

      <div class="td-agents-runs-empty td-empty" data-agents-runs-empty :hidden="!showEmpty">
        <span
          v-if="selectedRole"
          class="td-empty-title"
          data-i18n="agents.runs.empty"
          :data-i18n-arg="selectedRole"
        >{{ $t("agents.runs.empty", selectedRole) }}</span>
        <span
          v-else
          class="td-empty-title"
          data-i18n="agents.runs.emptyAll"
        >{{ $t("agents.runs.emptyAll") }}</span>
      </div>

      <div class="td-agents-runs-table" data-agents-runs-body :hidden="!showTable">
        <div class="td-agents-run-head" data-agents-runs-columns>
          <span data-i18n="agents.runs.col.task">{{ $t("agents.runs.col.task") }}</span>
          <span data-i18n="agents.metric.outcome">{{ $t("agents.metric.outcome") }}</span>
          <span data-i18n="agents.metric.duration">{{ $t("agents.metric.duration") }}</span>
          <span data-i18n="agents.metric.cost">{{ $t("agents.metric.cost") }}</span>
          <span data-i18n="agents.runs.col.started">{{ $t("agents.runs.col.started") }}</span>
        </div>

        <div class="td-agents-run-group" :data-agents-run-group="selectedRole ?? 'all'" :hidden="!showTable">
          <div
            v-for="run in selectedRuns"
            :key="run.id"
            class="td-agents-run"
            data-agents-run
            :data-run-outcome="run.outcome"
            :data-agents-run-platform="run.platform"
          >
            <span class="td-agents-run-id">
              <span class="badge badge-xs td-agent-badge" :data-agent-platform="run.platform">{{ run.platform }}</span>
              <span v-if="run.owner" class="td-agents-run-owner td-mono" data-agents-run-owner>{{ run.owner }}</span>
              <button
                v-if="run.taskIdentifier"
                type="button"
                class="td-agents-run-task"
                data-agents-run-task
                @click="openDetail(run.taskIdentifier)"
              >
                <span
                  class="td-agents-run-task-id td-mono"
                  data-agents-run-id
                  :title="`${run.taskIdentifier}${run.sessionId ? ` · session ${run.sessionId}` : ''}`"
                >{{ run.taskDisplay }}</span>
                <span v-if="run.taskTitle" class="td-agents-run-task-title" :title="run.taskTitle">{{ run.taskTitle }}</span>
              </button>
              <span v-else class="td-copy td-mono" data-agents-run-id :title="run.sessionId">{{ run.sessionId }}</span>
            </span>

            <span class="td-agents-run-outcome" :data-run-outcome="run.outcome">
              <span class="td-agents-run-dot" aria-hidden="true"></span>
              <span :data-i18n="`agents.run.outcome.${run.outcome}`">{{ $t(`agents.run.outcome.${run.outcome}`) }}</span>
            </span>

            <span
              class="td-agents-run-duration td-mono"
              data-agents-run-duration
              :title="run.durationTitle || undefined"
            >
              <template v-if="run.durationText !== null">{{ run.durationText }}</template>
              <span
                v-else
                class="td-st-missing"
                data-i18n-title="drawer.session.notReported"
                :title="$t('drawer.session.notReported')"
              >—</span>
            </span>

            <span class="td-agents-run-cost td-mono" data-agents-run-cost>
              <template v-if="run.costText !== null">{{ run.costText }}</template>
              <span
                v-else
                class="td-st-missing"
                data-i18n-title="drawer.session.notReported"
                :title="$t('drawer.session.notReported')"
              >—</span>
            </span>

            <time
              v-if="run.started !== null"
              class="td-agents-run-started td-mono"
              data-agents-run-started
              :datetime="run.startedIso"
              :title="run.started.absolute"
              :data-i18n="`${run.started.key}`"
              :data-i18n-arg="run.started.arg"
            >{{ $t(run.started.key, run.started.arg) }}</time>
            <span v-else class="td-agents-run-started td-mono" data-agents-run-started>
              <span
                class="td-st-missing"
                data-i18n-title="drawer.session.notReported"
                :title="$t('drawer.session.notReported')"
              >—</span>
            </span>
          </div>
        </div>
      </div>
    </section>
    </div>

    <div class="td-agents-panel td-routing-panel" data-agents-panel="routing" :hidden="activeTab !== 'routing'">
      <RoutingRulesPanel :roster="roster" :board-labels="board.labels" :tasks="routingTasks" />
    </div>
  </section>
</template>
