<script setup>
/**
 * B09 · B16 Sessions tabpanel — Run Steering (BM-12) composer & receipt trail
 * plus agent session trail (running first, then newest-first), workspace
 * directory/branch, telemetry strip, goal, resume command, and resting hidden
 * contract placeholder.
 */
import { computed } from "vue";

const props = defineProps({
  active: { type: Boolean, default: false },
  hasSessions: { type: Boolean, default: false },
  sessionTrail: { type: Array, default: () => [] },
  activeRun: { type: Object, default: null },
  supplementGroups: { type: Array, default: () => [] },
  steerDraft: { type: String, default: "" },
  steerBusy: { type: Boolean, default: false },
  steerError: { type: String, default: "" },
  isAgent: { type: Boolean, default: false },
  platform: { type: String, default: "" },
});

const emit = defineEmits(["copy-text", "update:steerDraft", "submit-steer"]);

const currentGroup = computed(() => props.supplementGroups.find((group) => group.isCurrent) ?? null);
const historyGroups = computed(() => props.supplementGroups.filter((group) => !group.isCurrent));
const historyCount = computed(() => historyGroups.value.reduce((sum, group) => sum + group.items.length, 0));
const steerUnsupported = computed(() => props.activeRun !== null && props.activeRun.can_supplement === false);
const steerCapReached = computed(
  () => props.activeRun !== null && !steerUnsupported.value && props.activeRun.used >= props.activeRun.limit,
);
const canSendSteer = computed(
  () => props.activeRun !== null && !steerUnsupported.value && !steerCapReached.value,
);
const steerReady = computed(() => canSendSteer.value && props.steerDraft.trim().length > 0 && !props.steerBusy);

function copyText(value) {
  emit("copy-text", value);
}

function onSteerInput(event) {
  emit("update:steerDraft", event.target.value);
}

function submitSteer() {
  if (!steerReady.value) return;
  emit("submit-steer");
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
    <section
      v-if="activeRun || supplementGroups.length > 0"
      class="td-section td-steer"
      data-run-steering
    >
      <div class="td-steer-head">
        <h3 class="td-section-title" data-i18n="drawer.steer.title">{{ $t("drawer.steer.title") }}</h3>
        <span v-if="activeRun" class="td-steer-quota td-mono" data-steer-quota>
          {{ $t("drawer.steer.quota", activeRun.used, activeRun.limit) }}
        </span>
      </div>

      <p v-if="steerUnsupported" class="td-steer-notice" data-steer-unsupported>
        {{ $t("drawer.steer.unsupported", activeRun.owner_kind) }}
      </p>
      <p v-else-if="steerCapReached" class="td-steer-notice" data-steer-cap-reached>
        {{ $t("drawer.steer.capReached", activeRun.used, activeRun.limit) }}
      </p>
      <form v-else-if="canSendSteer" class="td-steer-form" data-steer-form @submit.prevent="submitSteer">
        <textarea
          class="td-textarea td-steer-input w-full"
          rows="2"
          :value="steerDraft"
          :disabled="steerBusy"
          :placeholder="$t('drawer.steer.placeholder')"
          data-steer-input
          @input="onSteerInput"
        ></textarea>
        <div class="td-steer-actions">
          <p v-if="steerError" class="td-steer-error" data-steer-error>{{ steerError }}</p>
          <button
            type="submit"
            class="btn btn-primary btn-xs"
            data-steer-submit
            :disabled="!steerReady"
          >{{ steerBusy ? $t("drawer.steer.sending") : $t("drawer.steer.send") }}</button>
        </div>
      </form>

      <div v-if="currentGroup" class="td-steer-list" data-steer-list="current">
        <div
          v-for="item in currentGroup.items"
          :key="item.id"
          class="td-steer-item"
          data-steer-item
          :data-steer-id="item.id"
          :data-steer-status="item.status"
        >
          <div class="td-steer-item-head">
            <span class="td-mono text-xs text-(--brand-text-3)">#{{ item.seq }}</span>
            <span class="text-xs font-medium text-(--brand-text-2)">{{ item.authorName }}</span>
            <span
              class="td-steer-badge"
              data-steer-status-badge
              :data-steer-status="item.status"
              :title="item.receiptTitle || undefined"
            >{{ $t(`drawer.steer.status.${item.status}`) }}</span>
            <span v-if="item.deliveredStamp" class="td-activity-ts" :title="item.deliveredStamp.absolute">
              {{ $t(item.deliveredStamp.key, item.deliveredStamp.arg) }}
            </span>
            <span v-else-if="item.stamp" class="td-activity-ts" :title="item.stamp.absolute">
              {{ $t(item.stamp.key, item.stamp.arg) }}
            </span>
          </div>
          <p class="td-steer-body">{{ item.body }}</p>
        </div>
      </div>

      <details v-if="historyGroups.length > 0" class="td-steer-history" data-steer-history>
        <summary class="td-steer-history-summary">
          {{ $t("drawer.steer.historyTitle", historyCount) }}
        </summary>
        <div v-for="group in historyGroups" :key="group.key" class="td-steer-history-group" data-steer-list="history">
          <div class="td-steer-run-label td-mono">
            {{ $t("drawer.steer.runHeader", group.dispatchGen) }} · {{ group.sessionId }}
          </div>
          <div
            v-for="item in group.items"
            :key="item.id"
            class="td-steer-item"
            data-steer-item
            :data-steer-id="item.id"
            :data-steer-status="item.status"
          >
            <div class="td-steer-item-head">
              <span class="td-mono text-xs text-(--brand-text-3)">#{{ item.seq }}</span>
              <span class="text-xs font-medium text-(--brand-text-2)">{{ item.authorName }}</span>
              <span
                class="td-steer-badge"
                data-steer-status-badge
                :data-steer-status="item.status"
                :title="item.receiptTitle || undefined"
              >{{ $t(`drawer.steer.status.${item.status}`) }}</span>
              <span v-if="item.stamp" class="td-activity-ts" :title="item.stamp.absolute">
                {{ $t(item.stamp.key, item.stamp.arg) }}
              </span>
            </div>
            <p class="td-steer-body">{{ item.body }}</p>
          </div>
        </div>
      </details>
    </section>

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
