<script setup>
/**
 * B09 · Leftovers tabpanel — per-round leftovers rendered via MarkdownBlock.
 */
import MarkdownBlock from "./MarkdownBlock.vue";

defineProps({
  active: { type: Boolean, default: false },
  leftoverRows: { type: Array, default: () => [] },
});
</script>

<template>
  <div
    class="td-dv-panel"
    role="tabpanel"
    id="td-dv-panel-leftovers"
    data-detail-panel="leftovers"
    aria-labelledby="td-dv-tab-leftovers"
    tabindex="0"
    :hidden="!active"
  >
    <section class="td-section" data-dv-tab-block="leftovers">
      <h3 class="td-section-title" data-i18n="drawer.tab.leftovers">{{ $t("drawer.tab.leftovers") }}</h3>
      <ul class="td-dv-list">
        <li v-for="row in leftoverRows" :key="row.id" class="td-dv-item" :data-dv-leftover-round="row.round" :data-dv-leftover-empty="row.text ? undefined : 'true'">
          <span class="td-dv-round-mono td-mono">{{ $t("drawer.leftovers.round", row.round) }}</span>
          <MarkdownBlock v-if="row.text" class="td-dv-text" :source="row.text" />
          <span v-else class="td-dv-empty" data-i18n="drawer.leftovers.empty">{{ $t("drawer.leftovers.empty") }}</span>
        </li>
      </ul>
      <p v-if="leftoverRows.length === 0" class="td-dv-empty" data-i18n="drawer.leftovers.empty">{{ $t("drawer.leftovers.empty") }}</p>
    </section>
  </div>
</template>
