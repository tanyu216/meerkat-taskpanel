<script setup>
/**
 * B09 · B16 Sessions tabpanel — agent session trail (running first, then
 * newest-first), workspace directory/branch, telemetry strip, goal, resume
 * command, and resting hidden contract placeholder.
 */
defineProps({
  active: { type: Boolean, default: false },
  hasSessions: { type: Boolean, default: false },
  sessionTrail: { type: Array, default: () => [] },
  isAgent: { type: Boolean, default: false },
  platform: { type: String, default: "" },
});

const emit = defineEmits(["copy-text"]);

function copyText(value) {
  emit("copy-text", value);
}
</script>

<template>
  <div
    class="td-dv-panel"
    role="tabpanel"
    id="td-dv-panel-sessions"
    data-detail-panel="sessions"
    aria-labelledby="td-dv-tab-sessions"
    tabindex="0"
    :hidden="!active"
  >
    <section class="td-section" data-detail-agent-session :hidden="!hasSessions">
      <h3 class="td-section-title" data-i18n="drawer.session">{{ $t("drawer.session") }}</h3>
      <div data-detail-agent-session-body>
        <div v-for="(row, index) in sessionTrail" :key="row.id" class="td-session" :class="{ 'mt-2': index > 0 }" data-agent-session>
          <div class="flex items-center gap-2">
            <span v-if="index === 0" class="badge badge-xs td-agent-badge" :data-agent-platform="isAgent ? platform : undefined">{{ isAgent ? platform : row.ownerKind }}</span>
            <span v-else class="badge badge-xs td-agent-badge">{{ row.ownerKind }}</span>
            <span class="td-mono text-xs text-(--brand-text-2)" :data-agent-platform-value="index === 0 ? platform || row.ownerKind : undefined">{{ index === 0 ? (platform || row.ownerKind) : row.ownerKind }}</span>
            <span class="badge badge-xs" :data-session-status="row.status">{{ $t(`drawer.session.status.${row.status}`) }}</span>
          </div>
          <div class="mt-2 flex items-center gap-2">
            <span class="text-xs text-(--brand-text-3)" data-i18n="session.id">{{ $t("session.id") }}</span>
            <span class="td-copy" data-agent-session-id @click="copyText(row.sessionId)">{{ row.sessionId }}</span>
          </div>
          <dl v-if="row.workspace" class="td-st td-st-workspace" data-session-workspace>
            <div v-if="row.workspace.cwd" class="td-st-row">
              <dt class="td-st-label" data-i18n="drawer.session.workspace.dir">{{ $t("drawer.session.workspace.dir") }}</dt>
              <dd class="td-st-value">
                <span class="td-copy td-st-mono" data-session-workspace-dir @click="copyText(row.workspace.cwd)">{{ row.workspace.cwd }}</span>
              </dd>
            </div>
            <div v-if="row.workspace.branch" class="td-st-row">
              <dt class="td-st-label" data-i18n="drawer.session.workspace.branch">{{ $t("drawer.session.workspace.branch") }}</dt>
              <dd class="td-st-value">
                <span class="td-copy td-st-mono" data-session-workspace-branch @click="copyText(row.workspace.branch)">{{ row.workspace.branch }}</span>
              </dd>
            </div>
          </dl>
          <dl v-if="row.telemetry" class="td-st" data-session-telemetry>
            <div class="td-st-row">
              <dt class="td-st-label" data-i18n="drawer.session.model">{{ $t("drawer.session.model") }}</dt>
              <dd class="td-st-value" data-session-model :title="row.telemetry.model?.title ?? undefined">
                <template v-if="row.telemetry.model">
                  <span class="td-st-chip td-st-mono">{{ row.telemetry.model.primary }}</span>
                  <span v-if="row.telemetry.model.more > 0" class="td-st-more">{{ $t("drawer.session.modelsMore", row.telemetry.model.more) }}</span>
                </template>
                <span v-else class="td-st-missing" data-session-missing :title="$t('drawer.session.notReported')">—</span>
                <span
                  v-if="row.telemetry.routing"
                  class="td-st-route td-st-mono"
                  data-session-routing
                  :data-routing-rule-id="row.telemetry.routing.ruleId"
                  data-i18n="drawer.session.routedVia"
                  :data-i18n-arg="row.telemetry.routing.labelArg"
                  :title="row.telemetry.routing.title"
                >{{ $t("drawer.session.routedVia", row.telemetry.routing.labelArg) }}</span>
              </dd>
            </div>
            <div class="td-st-row">
              <dt class="td-st-label" data-i18n="drawer.session.tokens">{{ $t("drawer.session.tokens") }}</dt>
              <dd class="td-st-value td-st-mono" data-session-tokens :title="row.telemetry.tokens?.title ?? undefined">
                <template v-if="row.telemetry.tokens">
                  <template v-for="(segment, segIndex) in row.telemetry.tokens.segments" :key="segment.key">
                    <span v-if="segIndex > 0" class="td-st-sep">·</span>
                    <span v-if="segment.value === null" class="td-st-missing" data-session-missing :title="$t('drawer.session.notReported')">—</span>
                    <span v-else>{{ segment.value }}</span>
                    <span class="td-st-source" :data-i18n="`drawer.session.${segment.key}`">{{ $t(`drawer.session.${segment.key}`) }}</span>
                  </template>
                </template>
                <span v-else class="td-st-missing" data-session-missing :title="$t('drawer.session.notReported')">—</span>
              </dd>
            </div>
            <div class="td-st-row">
              <dt class="td-st-label" data-i18n="drawer.session.duration">{{ $t("drawer.session.duration") }}</dt>
              <dd class="td-st-value" data-session-duration :title="row.telemetry.duration?.title ?? undefined">
                <template v-if="row.telemetry.duration">
                  <template v-for="(segment, segIndex) in row.telemetry.duration.segments" :key="segment.key">
                    <span v-if="segIndex > 0" class="td-st-sep">·</span>
                    <span class="td-st-source" :data-i18n="`drawer.session.${segment.key}`">{{ $t(`drawer.session.${segment.key}`) }}</span>
                    <span v-if="segment.value === null" class="td-st-missing" data-session-missing :title="$t('drawer.session.notReported')">—</span>
                    <span v-else-if="typeof segment.value === 'string'">{{ segment.value }}</span>
                    <span v-else>{{ $t(segment.value.time.key, segment.value.time.arg) }}</span>
                  </template>
                </template>
                <span v-else class="td-st-missing" data-session-missing :title="$t('drawer.session.notReported')">—</span>
              </dd>
            </div>
            <div class="td-st-row">
              <dt class="td-st-label" data-i18n="drawer.session.skills">{{ $t("drawer.session.skills") }}</dt>
              <dd class="td-st-value" data-session-skills :title="row.telemetry.skills ? $t(row.telemetry.skills.titleKey) : undefined">
                <template v-if="row.telemetry.skills">
                  <span
                    v-for="chip in row.telemetry.skills.chips"
                    :key="chip.name"
                    class="td-st-chip td-st-mono"
                    data-session-skill
                    :data-skill-sources="chip.sources"
                    :title="chip.title"
                  >
                    {{ chip.name }}
                    <span class="td-st-source" :data-i18n="`drawer.session.${chip.sourceKey}`">{{ $t(`drawer.session.${chip.sourceKey}`) }}</span>
                    <template v-if="chip.count">×{{ chip.count }}</template>
                  </span>
                  <span v-if="row.telemetry.skills.more > 0" class="td-st-more">+{{ row.telemetry.skills.more }}</span>
                </template>
                <span v-else class="td-st-missing" data-session-missing :title="$t('drawer.session.notReported')">—</span>
              </dd>
            </div>
          </dl>
          <div class="mt-2 flex flex-wrap items-center gap-2 text-xs text-(--brand-text-3)" :data-session-owner="row.owner" :data-session-seg="row.seg ?? undefined" :data-session-phase="row.phase ?? undefined">
            <span>{{ $t("drawer.session.owner") }} <span class="font-medium td-mono">{{ row.owner }}</span></span>
            <span v-if="row.seg !== null">{{ $t("drawer.session.seg") }} {{ row.seg }}</span>
            <span v-if="row.phase">{{ $t("drawer.session.phase") }} {{ row.phase }}</span>
            <span v-if="row.stamp" class="td-activity-ts" :title="row.stamp.absolute">{{ $t(row.stamp.key, row.stamp.arg) }}</span>
          </div>
          <p v-if="row.goal" class="mt-2 text-xs text-(--brand-text-2)" data-session-goal>{{ row.goal }}</p>
          <div v-if="row.resume || row.resumeMissing" class="mt-2" data-session-resume>
            <div class="text-xs text-(--brand-text-3)" data-i18n="drawer.session.resume">
              {{ $t("drawer.session.resume") }}
            </div>
            <code
              v-if="row.resume"
              class="td-copy td-copy-command mt-1"
              data-session-resume-command
              @click="copyText(row.resume)"
            >{{ row.resume }}</code>
            <p v-else class="text-xs text-(--brand-text-3)" data-session-resume-missing>
              {{ $t("drawer.session.resumeMissing") }}
            </p>
            <p v-if="row.resume && row.running" class="mt-1 text-xs text-(--color-warning)" data-session-resume-live>
              {{ $t("drawer.session.resumeRunning") }}
            </p>
          </div>
        </div>
        <!-- The contract's B16 hooks must exist at rest even when the card has no
             session rows; the section is hidden in that case. -->
        <div v-if="sessionTrail.length === 0" class="td-session" data-agent-session hidden>
          <div class="flex items-center gap-2">
            <span class="badge badge-xs td-agent-badge" :data-agent-platform="isAgent ? platform : undefined">{{ isAgent ? platform : "" }}</span>
            <span class="td-mono text-xs text-(--brand-text-2)" data-agent-platform-value>{{ platform }}</span>
          </div>
          <div class="mt-2 flex items-center gap-2">
            <span class="text-xs text-(--brand-text-3)" data-i18n="session.id">{{ $t("session.id") }}</span>
            <span class="td-copy" data-agent-session-id>—</span>
          </div>
        </div>
      </div>
    </section>
  </div>
</template>
