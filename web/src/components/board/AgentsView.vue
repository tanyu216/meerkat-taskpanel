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

import { buildRosterRows, buildRunRows, deriveAgentRoster } from "../../lib/agents-view.js";
import {
  agents,
  loadAgentsSummary,
  loadRoleRuns,
  replaceAgentsQuery,
  setSelectedRole,
} from "../../stores/agents.js";
import { board } from "../../stores/board.js";
import { view } from "../../stores/ui.js";

const shown = computed(() => view.value === "agents");
const selectedRole = computed(() => agents.selectedRole);

const rosterRows = computed(() =>
  buildRosterRows(deriveAgentRoster(board), agents.entries),
);

const selectedRuns = computed(() => {
  const role = selectedRole.value;
  if (role === null) return [];
  return buildRunRows(agents.runsByRole[role] ?? [], { since: agents.since });
});

const selectedRunsLoaded = computed(() => {
  const role = selectedRole.value;
  return role !== null && Boolean(agents.runsLoaded[role]);
});

const loadingNow = computed(
  () =>
    (agents.loading && !agents.loaded) ||
    (selectedRole.value !== null && agents.runsLoading && !selectedRunsLoaded.value),
);

const showUnselected = computed(() => shown.value && selectedRole.value === null);
const showTable = computed(() => shown.value && selectedRole.value !== null && selectedRuns.value.length > 0);
const showEmpty = computed(
  () =>
    shown.value &&
    selectedRole.value !== null &&
    !agents.runsLoading &&
    selectedRuns.value.length === 0,
);

/** Fetch the 7d summary (and selected role runs if already scoped) whenever the view opens. */
watch(
  shown,
  (isShown) => {
    if (!isShown) return;
    void loadAgentsSummary();
    if (selectedRole.value !== null) void loadRoleRuns(selectedRole.value);
  },
  { immediate: true },
);

/** Fetch recent runs whenever a role is selected while on the Agents view. */
watch(selectedRole, (role) => {
  if (!shown.value || role === null) return;
  void loadRoleRuns(role);
});

/** Select a role inside the view (idempotent on repeat press; updates `?role=`). */
function onSelectRole(name) {
  setSelectedRole(name);
  replaceAgentsQuery();
}
</script>

<template>
  <section
    class="td-agents-view"
    data-agents-view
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
    </header>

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

    <!-- B28.2 · recent runs scoped to the selected role. -->
    <section class="td-agents-runs" data-agents-runs>
      <header class="td-agents-runs-head" data-agents-runs-header>
        <h2 class="td-agents-runs-title" data-agents-runs-title>
          <span data-i18n="agents.runs.title">{{ $t("agents.runs.title") }}</span>
          <span class="td-agents-runs-role td-mono" data-agents-runs-role :hidden="!selectedRole">{{ selectedRole ?? "" }}</span>
        </h2>
      </header>

      <p
        class="td-agents-runs-hint"
        data-agents-runs-unselected
        data-i18n="agents.runs.unselected"
        :hidden="!showUnselected"
      >{{ $t("agents.runs.unselected") }}</p>

      <div class="td-agents-runs-empty td-empty" data-agents-runs-empty :hidden="!showEmpty">
        <span
          class="td-empty-title"
          data-i18n="agents.runs.empty"
          :data-i18n-arg="selectedRole ?? ''"
        >{{ selectedRole ? $t("agents.runs.empty", selectedRole) : "" }}</span>
      </div>

      <div class="td-agents-runs-table" data-agents-runs-body :hidden="!showTable">
        <div class="td-agents-run-head" data-agents-runs-columns>
          <span data-i18n="session.id">{{ $t("session.id") }}</span>
          <span data-i18n="agents.metric.outcome">{{ $t("agents.metric.outcome") }}</span>
          <span data-i18n="agents.metric.duration">{{ $t("agents.metric.duration") }}</span>
          <span data-i18n="agents.metric.cost">{{ $t("agents.metric.cost") }}</span>
          <span data-i18n="agents.runs.col.started">{{ $t("agents.runs.col.started") }}</span>
        </div>

        <div class="td-agents-run-group" :data-agents-run-group="selectedRole ?? ''" :hidden="!showTable">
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
              <span class="td-copy td-mono" data-agents-run-id :title="run.sessionId">{{ run.sessionId }}</span>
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
  </section>
</template>
