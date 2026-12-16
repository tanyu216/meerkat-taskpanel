<script setup>
/**
 * B09 · Detail drawer header — loading skeleton head, card identity / status /
 * kind / live / stall / readonly badges, reopen & close controls, title, and
 * keyboard-navigable tab strip.
 */
import { nextTick } from "vue";

const props = defineProps({
  loadingDetail: { type: Boolean, default: false },
  open: { type: Boolean, default: false },
  readonly: { type: Boolean, default: false },
  task: { type: Object, default: null },
  identifier: { type: String, default: "" },
  title: { type: String, default: "" },
  statusValue: { type: String, required: true },
  kindValue: { type: String, required: true },
  isEvolution: { type: Boolean, default: false },
  stall: { type: Object, default: null },
  stallNeedsHuman: { type: Boolean, default: true },
  stallReasonText: { type: String, default: "" },
  stallDuration: { type: String, default: "" },
  stallCount: { type: Number, default: null },
  stallHoldCode: { type: String, default: null },
  stallProjectDir: { type: String, default: null },
  stallPaths: { type: Array, default: () => [] },
  stallNextText: { type: String, default: "" },
  stallCommand: { type: String, default: "" },
  reopenOpen: { type: Boolean, default: false },
  tabs: { type: Array, required: true },
  activeTab: { type: String, required: true },
});

const emit = defineEmits(["close", "open-reopen", "select-tab", "copy-text"]);

const tabEls = new Map();
function setTabRef(name, el) {
  if (el) tabEls.set(name, el);
  else tabEls.delete(name);
}

function openReopen() {
  emit("open-reopen");
}

function selectTab(name) {
  emit("select-tab", name);
}

function onTabKeydown(event) {
  const visible = props.tabs.filter((tab) => tab.visible).map((tab) => tab.name);
  const index = visible.indexOf(props.activeTab);
  if (index === -1) return;
  let next = null;
  if (event.key === "ArrowRight") next = (index + 1) % visible.length;
  else if (event.key === "ArrowLeft") next = (index - 1 + visible.length) % visible.length;
  else if (event.key === "Home") next = 0;
  else if (event.key === "End") next = visible.length - 1;
  if (next === null) return;
  event.preventDefault();
  selectTab(visible[next]);
  nextTick(() => tabEls.get(visible[next])?.focus());
}
</script>

<template>
  <!-- The loading branch: the panel keeps its shell (a `.td-drawer-head` and a
       `.td-drawer-body`), its close button and its `aria-labelledby` seat, and
       shows the design's `skeleton` bars where the card's fields will be. It
       carries no `[data-detail-*]` hook beyond `data-detail-skeleton`: those
       hooks name the real card's parts, and the contract counts them on the
       resting document (where this branch is not rendered). -->
  <header v-if="loadingDetail" class="td-drawer-head" data-detail-skeleton="head">
    <div class="flex items-center gap-2">
      <span class="skeleton" style="height: 12px; width: 64px" aria-hidden="true"></span>
      <span class="skeleton" style="height: 18px; width: 72px; border-radius: 999px" aria-hidden="true"></span>
      <button
        type="button"
        class="btn btn-ghost btn-square td-iconbtn ml-auto tooltip tooltip-left"
        data-detail-close
        :aria-label="$t('drawer.close')"
        :data-tip="$t('drawer.close')"
        @click="emit('close')"
      >
        <svg class="td-icon size-4" viewBox="0 0 24 24" aria-hidden="true" focusable="false">
          <path d="M6 6l12 12M18 6 6 18" />
        </svg>
      </button>
    </div>
    <h2 id="td-detail-title" class="text-[16px] leading-(--leading-title) font-semibold">
      <span class="td-sr">{{ $t("drawer.loading") }}</span>
      <span class="skeleton" style="height: 16px; width: 60%; display: block" aria-hidden="true"></span>
    </h2>
    <!-- TP-0075 — the tab strip now lives in the head (see the real branch);
         the skeleton mirrors it so the card's arrival does not move the tabs. -->
    <div class="flex flex-wrap items-center gap-2 mt-2">
      <span v-for="n in 7" :key="n" class="skeleton" style="height: 26px; width: 64px; border-radius: var(--radius-field)"></span>
    </div>
  </header>

  <header v-else class="td-drawer-head td-drawer-head-tabs">
    <!-- R7 ④ — identifier, chip and the close button share one flex row, with
         the close pushed to its inline end (`ml-auto`). -->
    <div class="flex items-center gap-2">
      <span class="td-mono text-xs text-(--brand-text-3) td-id td-id-full" data-detail-identifier :title="identifier">{{ identifier }}</span>
      <span
        v-if="task?.live_session"
        class="td-card-live"
        data-detail-live
        role="status"
        :aria-label="$t('card.live')"
      >
        <span class="td-card-live-dot" data-detail-live-dot aria-hidden="true"></span>
        <span data-detail-live-label>Live</span>
      </span>
      <span
        v-if="stall"
        class="badge badge-sm td-chip td-stall-chip"
        data-detail-stall-badge
        :data-stall-human="stallNeedsHuman ? 'true' : 'false'"
        role="status"
        :aria-label="$t('drawer.stall.badge')"
      >
        <span data-detail-stall-badge-label>{{ $t("drawer.stall.badge") }}</span>
      </span>
      <span class="badge badge-sm td-chip td-chip-status" data-detail-status-chip :data-status="statusValue">
        <span class="td-status-dot" aria-hidden="true"></span>
        <span data-detail-status-chip-label>{{ $t(`status.${statusValue}`) }}</span>
      </span>
      <span
        class="badge badge-sm td-chip td-kind"
        data-detail-kind
        :data-kind="kindValue"
      >
        <svg v-if="isEvolution" class="td-kind-glyph" viewBox="0 0 24 24" aria-hidden="true" focusable="false">
          <path d="M20 12a8 8 0 1 1-2.34-5.66" />
          <path d="M20 4v4h-4" />
        </svg>
        <span data-detail-kind-label>{{ $t(`kind.${kindValue}`) }}</span>
      </span>
      <span class="badge badge-sm td-chip" data-detail-readonly :hidden="!(readonly && open)">{{ $t("drawer.readonly") }}</span>
      <button
        type="button"
        class="btn btn-sm"
        data-detail-reopen
        :hidden="!(readonly && open)"
        :aria-expanded="reopenOpen ? 'true' : 'false'"
        @click="openReopen"
      >{{ $t("drawer.reopen") }}</button>
      <button
        type="button"
        class="btn btn-ghost btn-square td-iconbtn ml-auto tooltip tooltip-left"
        data-detail-close
        :aria-label="$t('drawer.close')"
        :data-tip="$t('drawer.close')"
        @click="emit('close')"
      >
        <svg class="td-icon size-4" viewBox="0 0 24 24" aria-hidden="true" focusable="false">
          <path d="M6 6l12 12M18 6 6 18" />
        </svg>
      </button>
    </div>
    <h2 id="td-detail-title" class="text-[16px] leading-(--leading-title) font-semibold" data-detail-title>{{ title }}</h2>

    <!-- TP-0392 / TP-0823 — persistent stall action banner in the shared drawer
         header (below title, above tabs) so it remains visible on every tab. -->
    <div
      v-if="stall"
      class="td-stall"
      data-detail-stall
      :data-stall-human="stallNeedsHuman ? 'true' : 'false'"
      :data-stall-code="stallHoldCode ?? ''"
      role="status"
    >
      <div class="td-stall-head">
        <span class="td-stall-reason" data-detail-stall-reason>{{ stallReasonText }}</span>
        <span class="badge badge-xs td-stall-kind" data-detail-stall-kind>
          {{ stallNeedsHuman ? $t("drawer.stall.kind.human") : $t("drawer.stall.kind.auto") }}
        </span>
        <span v-if="stallDuration" class="td-mono td-stall-meta-item" data-detail-stall-duration>
          {{ $t("drawer.stall.sinceDuration", stallDuration) }}
        </span>
        <span v-if="stallCount !== null" class="td-mono td-stall-meta-item" data-detail-stall-count>
          {{ $t("drawer.stall.retries", stallCount) }}
        </span>
        <code v-if="stallHoldCode" class="td-mono td-stall-code" data-detail-stall-code>{{ stallHoldCode }}</code>
      </div>

      <p v-if="stallNextText" class="td-stall-next" data-detail-stall-next>{{ stallNextText }}</p>

      <div v-if="stallProjectDir" class="td-stall-repo" data-detail-stall-project-dir>
        <span class="td-stall-label">{{ $t("drawer.stall.projectDir") }}:</span>
        <code class="td-mono td-stall-path">{{ stallProjectDir }}</code>
      </div>

      <details
        v-if="stallPaths.length > 0"
        class="td-stall-files"
        data-detail-stall-paths
        :open="stallPaths.length <= 5"
      >
        <summary class="td-stall-files-summary">
          {{ $t("drawer.stall.pathsSummary", stallPaths.length) }}
        </summary>
        <div class="td-stall-paths">
          <code v-for="(path, index) in stallPaths" :key="`${index}:${path}`">{{ path }}</code>
        </div>
      </details>

      <div v-if="stallCommand" class="td-stall-cmd-row" data-detail-stall-command-row>
        <code class="td-mono td-stall-cmd" data-detail-stall-command>{{ stallCommand }}</code>
        <button
          type="button"
          class="btn btn-ghost btn-xs td-stall-copy"
          data-detail-stall-copy
          :aria-label="$t('drawer.stall.copyCommand')"
          @click="emit('copy-text', stallCommand)"
        >
          {{ $t("drawer.stall.copyCommand") }}
        </button>
      </div>
    </div>

    <div class="tabs td-drawer-tabs" role="tablist" :aria-label="$t('drawer.tabs.label')" data-detail-tabs @keydown="onTabKeydown">
      <button
        v-for="tab in tabs"
        :key="tab.name"
        v-show="tab.visible"
        :ref="(el) => setTabRef(tab.name, el)"
        type="button"
        class="tab td-drawer-tab"
        role="tab"
        :id="`td-dv-tab-${tab.name}`"
        :data-detail-tab="tab.name"
        :aria-controls="`td-dv-panel-${tab.name}`"
        :aria-selected="activeTab === tab.name ? 'true' : 'false'"
        :tabindex="activeTab === tab.name ? 0 : -1"
        @click="selectTab(tab.name)"
      >{{ $t(tab.key) }}</button>
    </div>
  </header>
</template>
