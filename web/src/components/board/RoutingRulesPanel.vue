<script setup>
/**
 * B28.3 · LLM routing rules editor panel (TP-0750 · ADR 0055).
 *
 * Contract: `design/fidelity-llm-routing.md`.
 *   * Four-platform model catalog strip (`[data-routing-platforms]`):
 *     `claude, codex, pi, antigravity` — unavailable/unreported renders em dash `—`
 *     with explanatory `title` and never fabricates `0`.
 *   * Ordered rule ledger (`[data-routing-rules]`): top-to-bottom priority with
 *     enable toggle, optional Role/Kind multi-select capsules, natural-language
 *     condition textarea (dynamic placeholder), platform select, platform-filtered
 *     model combobox (supporting validated custom gateway model IDs), reorder/delete
 *     controls, read-only fallback row (`[data-routing-default]`), and single atomic
 *     save bar (`[data-routing-bar]`).
 */
import { computed, nextTick, onBeforeUnmount, ref, watch } from "vue";

import { lang, t } from "../../i18n/index.js";
import {
  LLM_MODEL_ACTOR_KINDS,
  LLM_ROUTING_BOOTSTRAP_STATUS,
  LLM_ROUTING_TARGET_AUTO,
} from "../../lib/board-enums.js";
import {
  ROUTING_BOOTSTRAP_SLOW_MS,
  ROUTING_KIND_OPTIONS,
  buildModelComboboxOptions,
  buildPlatformCatalogCards,
  deriveBootstrapUiState,
  deriveRoutingLabelOptions,
  deriveRoutingRoleOptions,
  formatCapsuleSummary,
} from "../../lib/llm-routing.js";
import {
  addRoutingRule,
  cancelLlmRoutingBootstrap,
  deleteRoutingRule,
  discardRoutingDraft,
  isRoutingDirty,
  llmRouting,
  moveRoutingRule,
  saveLlmRouting,
  setRoutingRulePrompt,
  setRoutingRuleTargetKind,
  setRoutingRuleTargetModel,
  toggleRoutingRuleEnabled,
  toggleRoutingRuleKind,
  toggleRoutingRuleLabel,
  toggleRoutingRuleRole,
  triggerLlmRoutingBootstrap,
} from "../../stores/llm-routing.js";
import { pushToast } from "../../stores/ui.js";
import { useFloatingMenu } from "../../composables/useFloatingMenu.js";
import UiSelect from "../ui/UiSelect.vue";

const props = defineProps({
  roster: {
    type: Array,
    default: () => [],
  },
  boardLabels: {
    type: Array,
    default: () => [],
  },
  tasks: {
    type: Array,
    default: () => [],
  },
});

const rootEl = ref(null);
const modelMenuFiltering = ref(false);
const {
  activeKey: openMenuRuleId,
  openMenu: openRuleMenu,
  closeMenu: closeModelMenu,
  ariaExpandedFor: modelMenuAriaExpanded,
} = useFloatingMenu({
  insideSelector: "[data-routing-model-combo]",
  onClose: () => {
    modelMenuFiltering.value = false;
  },
});
const bootstrapSlow = ref(false);
let slowTimer = null;

const draftRules = computed(() => llmRouting.draftRules);
const maxRules = computed(() => llmRouting.limits.max_rules);
const dirty = computed(() => isRoutingDirty());
const platformCards = computed(() => buildPlatformCatalogCards(llmRouting.modelsByKind));
const roleOptions = computed(() => deriveRoutingRoleOptions(props.roster, llmRouting.draftRules));
const labelOptions = computed(() =>
  deriveRoutingLabelOptions(props.boardLabels, props.tasks, llmRouting.draftRules),
);
const targetPlatformOptions = computed(() => [
  { value: LLM_ROUTING_TARGET_AUTO, label: t("routing.rule.platformAuto"), i18nKey: "routing.rule.platformAuto" },
  ...LLM_MODEL_ACTOR_KINDS.map((platform) => ({ value: platform, label: platform })),
]);
const bootstrapState = computed(() =>
  deriveBootstrapUiState(llmRouting.bootstrap, llmRouting.bootstrapSubmitting),
);
const canBootstrap = computed(
  () =>
    llmRouting.savedRules.length === 0 &&
    !llmRouting.bootstrapSubmitting &&
    !llmRouting.saving,
);

function clearSlowTimer() {
  if (slowTimer !== null) {
    clearTimeout(slowTimer);
    slowTimer = null;
  }
}

function syncSlowHint() {
  clearSlowTimer();
  if (bootstrapState.value !== LLM_ROUTING_BOOTSTRAP_STATUS.PENDING) {
    bootstrapSlow.value = false;
    return;
  }
  const createdMs = llmRouting.bootstrap?.createdAt ? Date.parse(llmRouting.bootstrap.createdAt) : NaN;
  const elapsed = Number.isFinite(createdMs) ? Math.max(0, Date.now() - createdMs) : 0;
  if (elapsed >= ROUTING_BOOTSTRAP_SLOW_MS) {
    bootstrapSlow.value = true;
    return;
  }
  bootstrapSlow.value = false;
  slowTimer = setTimeout(() => {
    slowTimer = null;
    if (bootstrapState.value === LLM_ROUTING_BOOTSTRAP_STATUS.PENDING) {
      bootstrapSlow.value = true;
    }
  }, ROUTING_BOOTSTRAP_SLOW_MS - elapsed);
}

watch(
  () => [bootstrapState.value, llmRouting.bootstrap?.id, llmRouting.bootstrap?.createdAt],
  () => syncSlowHint(),
  { immediate: true },
);

watch(
  () => llmRouting.bootstrapEvent.seq,
  (seq) => {
    if (seq > 0 && llmRouting.bootstrapEvent.kind === LLM_ROUTING_BOOTSTRAP_STATUS.COMPLETED) {
      pushToast(t("routing.bootstrap.completedToast", llmRouting.bootstrapEvent.count), "success");
    }
  },
);

async function onBootstrap() {
  closeModelMenu();
  await triggerLlmRoutingBootstrap(lang.value);
}

async function onCancelBootstrap() {
  const result = await cancelLlmRoutingBootstrap();
  if (result.ok) {
    pushToast(t("routing.bootstrap.canceledToast"), "info");
  }
}

function rowError(index) {
  return llmRouting.rowErrors[index] ?? { promptInvalid: false, modelInvalid: false };
}

function promptPlaceholderKey(rule) {
  const scoped =
    rule.matchRoles.length > 0 ||
    rule.matchKinds.length > 0 ||
    (Array.isArray(rule.matchLabels) && rule.matchLabels.length > 0);
  return scoped ? "routing.rule.promptOptional" : "routing.rule.promptRequired";
}

function hasRuleLabel(rule, label) {
  const needle = String(label ?? "").trim().toLowerCase();
  return (Array.isArray(rule.matchLabels) ? rule.matchLabels : []).some(
    (entry) => String(entry ?? "").trim().toLowerCase() === needle,
  );
}

function modelOptionsFor(rule) {
  const query = openMenuRuleId.value === rule.id && !modelMenuFiltering.value ? "" : rule.targetModel;
  return buildModelComboboxOptions(rule.targetActorKind, query, llmRouting.modelsByKind);
}

function isModelMenuOpen(rule) {
  return openMenuRuleId.value === rule.id && modelOptionsFor(rule).length > 0;
}

function openModelMenu(ruleId) {
  openRuleMenu(ruleId);
  modelMenuFiltering.value = false;
}

function toggleModelMenu(ruleId) {
  if (openMenuRuleId.value === ruleId) {
    closeModelMenu();
    return;
  }
  openModelMenu(ruleId);
  const host = rootEl.value;
  host?.querySelector(`[data-routing-rule="${CSS.escape(ruleId)}"] [data-routing-target-model]`)?.focus();
}

function onTargetKindChange(index, value) {
  setRoutingRuleTargetKind(index, value);
}

function onModelInput(index, ruleId, value) {
  setRoutingRuleTargetModel(index, value);
  openRuleMenu(ruleId);
  modelMenuFiltering.value = true;
}

function pickModel(index, modelId) {
  setRoutingRuleTargetModel(index, modelId);
  closeModelMenu();
}

async function onAddRule() {
  const created = addRoutingRule();
  if (!created) return;
  closeModelMenu();
  await nextTick();
  const host = rootEl.value;
  if (!host) return;
  const rows = host.querySelectorAll("[data-routing-rule]");
  const lastRow = rows[rows.length - 1];
  lastRow?.querySelector("[data-routing-prompt]")?.focus();
}

function onDeleteRule(index) {
  closeModelMenu();
  deleteRoutingRule(index);
}

function onMoveRule(index, delta) {
  closeModelMenu();
  moveRoutingRule(index, delta);
}

function onDiscard() {
  closeModelMenu();
  discardRoutingDraft();
}

async function onSave() {
  closeModelMenu();
  const result = await saveLlmRouting();
  if (result.ok) {
    pushToast(t("routing.savedToast"), "success");
  }
}

onBeforeUnmount(() => {
  clearSlowTimer();
});
</script>

<template>
  <div ref="rootEl" class="td-routing-panel-body">
    <section
      class="td-routing-platforms"
      data-routing-platforms
      data-i18n-aria-label="routing.platforms.label"
      :aria-label="$t('routing.platforms.label')"
    >
      <!-- Platform cards sit inside truncated/overflow-hidden slots
           (`.td-routing-platform-models` ellipsis & `.td-st-missing` `—`
           unavailable note) and intentionally retain native `title` (TP-0787). -->
      <div
        v-for="card in platformCards"
        :key="card.platform"
        class="td-routing-platform"
        :data-routing-platform="card.platform"
        :data-routing-available="String(card.available)"
        :title="card.sourcesTitle || undefined"
      >
        <div class="td-routing-platform-top">
          <span
            class="td-presence"
            :data-presence="card.available ? 'running' : 'idle'"
            role="img"
            :data-i18n-aria-label="`presence.${card.available ? 'running' : 'idle'}`"
            :aria-label="$t(card.available ? 'presence.running' : 'presence.idle')"
          ></span>
          <span class="badge badge-xs td-agent-badge" :data-agent-platform="card.platform">{{ card.platform }}</span>
          <span class="td-routing-platform-count td-mono" data-routing-platform-count>
            <template v-if="card.available">
              <span data-i18n="routing.platforms.modelsCount" :data-i18n-arg="card.count">{{ $t("routing.platforms.modelsCount", card.count) }}</span>
            </template>
            <span
              v-else
              class="td-st-missing"
              data-i18n-title="routing.platforms.unavailable"
              :title="$t('routing.platforms.unavailable')"
            >—</span>
          </span>
        </div>
        <div v-if="card.available" class="td-routing-platform-models td-mono" :title="card.allModelsTitle">
          {{ card.previewText }}
        </div>
        <div v-else class="td-routing-platform-models" data-i18n="routing.platforms.unreported">
          {{ $t("routing.platforms.unreported") }}
        </div>
      </div>
    </section>

    <section class="td-routing-ledger">
      <header class="td-routing-ledger-head">
        <div class="td-routing-ledger-head-text">
          <div class="td-routing-ledger-title-row">
            <h2 class="td-routing-ledger-title" data-i18n="routing.rules.title">{{ $t("routing.rules.title") }}</h2>
            <span class="td-routing-count td-mono" data-routing-count>{{ $t("routing.rules.limit", draftRules.length, maxRules) }}</span>
          </div>
          <p class="td-routing-ledger-sub" data-i18n="routing.rules.subtitle">{{ $t("routing.rules.subtitle") }}</p>
        </div>
        <button
          type="button"
          class="btn btn-outline btn-sm td-routing-add-btn"
          data-routing-add
          :disabled="draftRules.length >= maxRules || llmRouting.saving"
          @click="onAddRule"
        >
          <svg class="td-icon td-icon-sm" viewBox="0 0 24 24" aria-hidden="true" focusable="false"><path d="M12 5v14M5 12h14" /></svg>
          <span data-i18n="routing.rules.add">{{ $t("routing.rules.add") }}</span>
        </button>
      </header>

      <div class="td-routing-rules" data-routing-rules>
        <article
          v-for="(rule, idx) in draftRules"
          :key="rule.id"
          class="td-routing-rule"
          :data-routing-rule="rule.id"
          :data-routing-rule-enabled="String(rule.enabled)"
        >
          <div class="td-routing-rule-top">
            <span class="td-routing-rank td-mono" data-routing-rank>#{{ idx + 1 }}</span>
            <input
              type="checkbox"
              class="toggle toggle-sm td-toggle"
              data-routing-enabled
              :checked="rule.enabled"
              data-i18n-aria-label="routing.rule.enable"
              :aria-label="$t('routing.rule.enable')"
              @change="toggleRoutingRuleEnabled(idx, $event.target.checked)"
            />

            <details
              class="dropdown td-routing-capsule"
              data-routing-roles
              :data-routing-values="rule.matchRoles.join(',')"
              :data-routing-scoped="String(rule.matchRoles.length > 0)"
              data-dismiss-on-outside
            >
              <summary class="td-routing-capsule-btn">
                <span class="td-routing-capsule-k" data-i18n="routing.rule.rolesLabel">{{ $t("routing.rule.rolesLabel") }}</span>
                <span class="td-routing-capsule-v td-mono" data-routing-roles-summary>{{ formatCapsuleSummary(rule.matchRoles, $t("routing.rule.allRoles")) }}</span>
                <svg class="td-icon td-icon-xs" viewBox="0 0 16 16" aria-hidden="true" focusable="false"><path d="M4 6.5 8 10.5 12 6.5" /></svg>
              </summary>
              <ul
                class="dropdown-content menu td-details-menu td-routing-capsule-panel"
                role="group"
                data-i18n-aria-label="routing.rule.rolesLabel"
                :aria-label="$t('routing.rule.rolesLabel')"
              >
                <li>
                  <button
                    type="button"
                    class="td-routing-opt"
                    data-routing-role-opt="all"
                    :aria-pressed="String(rule.matchRoles.length === 0)"
                    data-i18n="routing.rule.allRoles"
                    @click="toggleRoutingRuleRole(idx, 'all')"
                  >{{ $t("routing.rule.allRoles") }}</button>
                </li>
                <li v-for="role in roleOptions" :key="role">
                  <button
                    type="button"
                    class="td-routing-opt td-mono"
                    :data-routing-role-opt="role"
                    :aria-pressed="String(rule.matchRoles.includes(role))"
                    @click="toggleRoutingRuleRole(idx, role)"
                  >{{ role }}</button>
                </li>
              </ul>
            </details>

            <details
              class="dropdown td-routing-capsule"
              data-routing-kinds
              :data-routing-values="rule.matchKinds.join(',')"
              :data-routing-scoped="String(rule.matchKinds.length > 0)"
              data-dismiss-on-outside
            >
              <summary class="td-routing-capsule-btn">
                <span class="td-routing-capsule-k" data-i18n="routing.rule.kindsLabel">{{ $t("routing.rule.kindsLabel") }}</span>
                <span class="td-routing-capsule-v td-mono" data-routing-kinds-summary>{{ formatCapsuleSummary(rule.matchKinds, $t("routing.rule.allKinds")) }}</span>
                <svg class="td-icon td-icon-xs" viewBox="0 0 16 16" aria-hidden="true" focusable="false"><path d="M4 6.5 8 10.5 12 6.5" /></svg>
              </summary>
              <ul
                class="dropdown-content menu td-details-menu td-routing-capsule-panel"
                role="group"
                data-i18n-aria-label="routing.rule.kindsLabel"
                :aria-label="$t('routing.rule.kindsLabel')"
              >
                <li>
                  <button
                    type="button"
                    class="td-routing-opt"
                    data-routing-kind-opt="all"
                    :aria-pressed="String(rule.matchKinds.length === 0)"
                    data-i18n="routing.rule.allKinds"
                    @click="toggleRoutingRuleKind(idx, 'all')"
                  >{{ $t("routing.rule.allKinds") }}</button>
                </li>
                <li v-for="kind in ROUTING_KIND_OPTIONS" :key="kind">
                  <button
                    type="button"
                    class="td-routing-opt td-mono"
                    :data-routing-kind-opt="kind"
                    :aria-pressed="String(rule.matchKinds.includes(kind))"
                    @click="toggleRoutingRuleKind(idx, kind)"
                  >{{ kind }}</button>
                </li>
              </ul>
            </details>

            <details
              class="dropdown td-routing-capsule"
              data-routing-labels
              :data-routing-values="(rule.matchLabels ?? []).join(',')"
              :data-routing-scoped="String((rule.matchLabels ?? []).length > 0)"
              data-dismiss-on-outside
            >
              <summary class="td-routing-capsule-btn">
                <span class="td-routing-capsule-k" data-i18n="routing.rule.labelsLabel">{{ $t("routing.rule.labelsLabel") }}</span>
                <span class="td-routing-capsule-v td-mono" data-routing-labels-summary>{{ formatCapsuleSummary(rule.matchLabels ?? [], $t("routing.rule.allLabels")) }}</span>
                <svg class="td-icon td-icon-xs" viewBox="0 0 16 16" aria-hidden="true" focusable="false"><path d="M4 6.5 8 10.5 12 6.5" /></svg>
              </summary>
              <ul
                class="dropdown-content menu td-details-menu td-routing-capsule-panel"
                role="group"
                data-i18n-aria-label="routing.rule.labelsLabel"
                :aria-label="$t('routing.rule.labelsLabel')"
              >
                <li>
                  <button
                    type="button"
                    class="td-routing-opt"
                    data-routing-label-opt="all"
                    :aria-pressed="String((rule.matchLabels ?? []).length === 0)"
                    data-i18n="routing.rule.allLabels"
                    @click="toggleRoutingRuleLabel(idx, 'all')"
                  >{{ $t("routing.rule.allLabels") }}</button>
                </li>
                <li v-for="label in labelOptions" :key="label">
                  <button
                    type="button"
                    class="td-routing-opt td-mono"
                    :data-routing-label-opt="label"
                    :aria-pressed="String(hasRuleLabel(rule, label))"
                    @click="toggleRoutingRuleLabel(idx, label)"
                  >{{ label }}</button>
                </li>
                <li
                  v-if="labelOptions.length === 0"
                  class="td-routing-capsule-empty"
                  data-routing-labels-empty
                  data-i18n="routing.rule.noLabels"
                >{{ $t("routing.rule.noLabels") }}</li>
              </ul>
            </details>

            <div class="td-routing-rule-actions">
              <button
                type="button"
                class="btn btn-ghost btn-square td-iconbtn td-routing-act tooltip tooltip-left"
                data-routing-move-up
                :disabled="idx === 0"
                data-i18n-aria-label="routing.rule.moveUp"
                data-i18n-title="routing.rule.moveUp"
                :aria-label="$t('routing.rule.moveUp')"
                :data-tip="$t('routing.rule.moveUp')"
                @click="onMoveRule(idx, -1)"
              >
                <svg class="td-icon td-icon-sm" viewBox="0 0 24 24" aria-hidden="true" focusable="false"><path d="M18 15l-6-6-6 6" /></svg>
              </button>
              <button
                type="button"
                class="btn btn-ghost btn-square td-iconbtn td-routing-act tooltip tooltip-left"
                data-routing-move-down
                :disabled="idx === draftRules.length - 1"
                data-i18n-aria-label="routing.rule.moveDown"
                data-i18n-title="routing.rule.moveDown"
                :aria-label="$t('routing.rule.moveDown')"
                :data-tip="$t('routing.rule.moveDown')"
                @click="onMoveRule(idx, 1)"
              >
                <svg class="td-icon td-icon-sm" viewBox="0 0 24 24" aria-hidden="true" focusable="false"><path d="M6 9l6 6 6-6" /></svg>
              </button>
              <button
                type="button"
                class="btn btn-ghost btn-square td-iconbtn td-routing-act tooltip tooltip-left"
                data-routing-delete
                data-i18n-aria-label="routing.rule.delete"
                data-i18n-title="routing.rule.delete"
                :aria-label="$t('routing.rule.delete')"
                :data-tip="$t('routing.rule.delete')"
                @click="onDeleteRule(idx)"
              >
                <svg class="td-icon td-icon-sm" viewBox="0 0 24 24" aria-hidden="true" focusable="false"><path d="M6 6l12 12M18 6 6 18" /></svg>
              </button>
            </div>
          </div>

          <div class="td-routing-rule-body">
            <div class="td-routing-prompt-wrap">
              <textarea
                rows="2"
                class="td-textarea td-routing-prompt"
                data-routing-prompt
                :value="rule.conditionPrompt"
                :aria-invalid="rowError(idx).promptInvalid ? 'true' : 'false'"
                data-i18n-aria-label="routing.rule.promptLabel"
                :aria-label="$t('routing.rule.promptLabel')"
                :data-i18n-placeholder="`${promptPlaceholderKey(rule)}`"
                :placeholder="$t(promptPlaceholderKey(rule))"
                @input="setRoutingRulePrompt(idx, $event.target.value)"
              ></textarea>
            </div>
            <div class="td-routing-target">
              <UiSelect
                full-width
                data-routing-target-kind
                value-attr="data-routing-target-kind-value"
                :model-value="rule.targetActorKind"
                :options="targetPlatformOptions"
                i18n-aria-label="routing.rule.platformLabel"
                :aria-label="$t('routing.rule.platformLabel')"
                @update:model-value="onTargetKindChange(idx, $event)"
              />
              <div class="td-combo td-routing-model-combo" data-routing-model-combo>
                <input
                  type="text"
                  class="input input-sm td-input td-mono td-routing-model-input"
                  data-routing-target-model
                  role="combobox"
                  aria-autocomplete="list"
                  :aria-expanded="modelMenuAriaExpanded(rule.id, modelOptionsFor(rule).length > 0)"
                  :value="rule.targetModel"
                  :aria-invalid="rowError(idx).modelInvalid ? 'true' : 'false'"
                  autocomplete="off"
                  data-i18n-aria-label="routing.rule.modelLabel"
                  :aria-label="$t('routing.rule.modelLabel')"
                  data-i18n-placeholder="routing.rule.modelPlaceholder"
                  :placeholder="$t('routing.rule.modelPlaceholder')"
                  @focus="openModelMenu(rule.id)"
                  @input="onModelInput(idx, rule.id, $event.target.value)"
                  @keydown.down.prevent="openModelMenu(rule.id)"
                />
                <button
                  type="button"
                  class="td-routing-model-toggle"
                  data-routing-model-toggle
                  tabindex="-1"
                  :aria-expanded="modelMenuAriaExpanded(rule.id, modelOptionsFor(rule).length > 0)"
                  data-i18n-aria-label="routing.rule.modelLabel"
                  :aria-label="$t('routing.rule.modelLabel')"
                  @mousedown.prevent
                  @click="toggleModelMenu(rule.id)"
                >
                  <svg class="td-icon td-icon-sm" viewBox="0 0 16 16" aria-hidden="true" focusable="false"><path d="M4 6.5 8 10.5 12 6.5" /></svg>
                </button>
                <ul
                  class="td-combo-menu td-routing-model-panel"
                  data-routing-model-menu
                  :hidden="!isModelMenuOpen(rule)"
                >
                  <li v-for="opt in modelOptionsFor(rule)" :key="opt.key">
                    <button
                      type="button"
                      class="td-routing-model-opt"
                      :data-routing-model-opt="opt.modelId"
                      :aria-selected="String(!opt.isCustom && opt.modelId === rule.targetModel)"
                      @mousedown.prevent
                      @click="pickModel(idx, opt.modelId)"
                    >
                      <span class="td-routing-model-id td-mono">{{ opt.modelId }}</span>
                      <span class="td-routing-model-meta" :class="{ 'td-mono': !opt.isCustom }">
                        {{ opt.isCustom ? $t("routing.rule.customModel") : opt.platform }}
                      </span>
                    </button>
                  </li>
                </ul>
              </div>
            </div>
          </div>
        </article>
      </div>

      <div
        class="td-empty td-routing-empty"
        data-routing-empty
        :data-routing-bootstrap-state="bootstrapState"
        :hidden="draftRules.length > 0"
      >
        <span class="td-empty-title" data-i18n="routing.rule.empty">{{ $t("routing.rule.empty") }}</span>
        <p class="td-routing-empty-hint" data-i18n="routing.bootstrap.hint">{{ $t("routing.bootstrap.hint") }}</p>

        <div
          class="td-routing-bootstrap-pending"
          data-routing-bootstrap-pending
          :hidden="bootstrapState !== LLM_ROUTING_BOOTSTRAP_STATUS.PENDING"
        >
          <div class="td-routing-bootstrap-pending-row">
            <span class="td-presence" data-presence="running" aria-hidden="true"></span>
            <span data-i18n="routing.bootstrap.pending">
              {{ $t("routing.bootstrap.pending") }}
            </span>
          </div>
          <p
            class="td-routing-bootstrap-slow"
            data-routing-bootstrap-slow
            :hidden="!bootstrapSlow"
            data-i18n="routing.bootstrap.pendingSlow"
          >
            {{ $t("routing.bootstrap.pendingSlow") }}
          </p>
          <button
            type="button"
            class="btn btn-ghost btn-sm"
            data-routing-bootstrap-cancel
            :disabled="llmRouting.bootstrapCanceling || !llmRouting.bootstrap?.id"
            data-i18n="routing.bootstrap.cancel"
            @click="onCancelBootstrap"
          >
            {{ $t("routing.bootstrap.cancel") }}
          </button>
        </div>

        <div
          class="alert alert-vertical td-routing-bootstrap-error"
          data-routing-bootstrap-error
          role="alert"
          :hidden="bootstrapState !== LLM_ROUTING_BOOTSTRAP_STATUS.FAILED"
        >
          <span class="td-routing-bootstrap-error-title" data-i18n="routing.bootstrap.failed">
            {{ $t("routing.bootstrap.failed") }}
          </span>
          <span class="td-routing-bootstrap-error-detail" data-routing-bootstrap-error-detail>
            {{ llmRouting.bootstrap?.lastError || "" }}
          </span>
        </div>

        <div
          class="td-routing-empty-actions"
          data-routing-empty-actions
          :hidden="bootstrapState === LLM_ROUTING_BOOTSTRAP_STATUS.PENDING"
        >
          <button
            type="button"
            class="btn btn-primary btn-sm"
            data-routing-bootstrap
            :disabled="!canBootstrap"
            @click="onBootstrap"
          >
            <span
              :data-i18n="`routing.bootstrap.${bootstrapState === LLM_ROUTING_BOOTSTRAP_STATUS.FAILED ? 'retry' : 'action'}`"
            >
              {{ $t(bootstrapState === LLM_ROUTING_BOOTSTRAP_STATUS.FAILED ? "routing.bootstrap.retry" : "routing.bootstrap.action") }}
            </span>
          </button>
          <button
            type="button"
            class="btn btn-outline btn-sm"
            data-routing-empty-add
            :disabled="draftRules.length >= maxRules || llmRouting.saving"
            @click="onAddRule"
          >
            <span data-i18n="routing.bootstrap.manual">{{ $t("routing.bootstrap.manual") }}</span>
          </button>
        </div>
      </div>

      <div class="td-routing-default" data-routing-default>
        <span class="td-routing-default-tag td-mono" data-i18n="routing.default.tag">{{ $t("routing.default.tag") }}</span>
        <span class="td-routing-default-desc" data-i18n="routing.default.desc">{{ $t("routing.default.desc") }}</span>
      </div>
    </section>

    <div class="td-routing-bar" data-routing-bar>
      <div class="td-routing-bar-status">
        <span
          class="td-routing-draft-state"
          data-routing-draft-state
          :data-routing-dirty="String(dirty)"
          :data-i18n="`routing.draft.${dirty ? 'dirty' : 'clean'}`"
        >{{ $t(dirty ? "routing.draft.dirty" : "routing.draft.clean") }}</span>
        <span class="td-routing-error" data-routing-error role="alert" :hidden="!llmRouting.errorKey">
          {{ llmRouting.errorKey ? $t(llmRouting.errorKey) : "" }}
        </span>
      </div>
      <div class="td-routing-bar-actions">
        <button
          type="button"
          class="btn btn-ghost btn-sm"
          data-routing-discard
          :hidden="!dirty"
          :disabled="llmRouting.saving"
          data-i18n="routing.draft.discard"
          @click="onDiscard"
        >{{ $t("routing.draft.discard") }}</button>
        <button
          type="button"
          class="btn btn-primary"
          data-routing-save
          :disabled="!dirty || llmRouting.saving"
          data-i18n="routing.save"
          @click="onSave"
        >{{ $t("routing.save") }}</button>
      </div>
    </div>
  </div>
</template>
