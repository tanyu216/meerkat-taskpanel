<script setup>
/**
 * B09 · Reports tabpanel — delivery reports ordered by round with focus
 * highlight and markdown conclusions.
 */
import MarkdownBlock from "./MarkdownBlock.vue";

const props = defineProps({
  active: { type: Boolean, default: false },
  reportRows: { type: Array, default: () => [] },
  focusedEntry: { type: String, default: "" },
});

const emit = defineEmits(["update:focusedEntry"]);

function isReportFocused(id) {
  return props.focusedEntry === `report:${id}`;
}
</script>

<template>
  <div
    class="td-dv-panel"
    role="tabpanel"
    id="td-dv-panel-reports"
    data-detail-panel="reports"
    aria-labelledby="td-dv-tab-reports"
    tabindex="0"
    :hidden="!active"
  >
    <section class="td-section" data-dv-tab-block="reports">
      <h3 class="td-section-title" data-i18n="drawer.tab.reports">{{ $t("drawer.tab.reports") }}</h3>
      <div>
        <article
          v-for="row in reportRows"
          :key="row.id"
          class="td-dv-report"
          :data-dv-round="row.round"
          :data-dv-report-id="row.id"
          :data-detail-focus="isReportFocused(row.id) ? '' : undefined"
          tabindex="-1"
          @focus="emit('update:focusedEntry', `report:${row.id}`)"
          @blur="emit('update:focusedEntry', '')"
        >
          <div class="td-dv-report-head">
            <span class="badge badge-sm td-chip td-dv-round">{{ $t("drawer.report.round", row.round) }}</span>
            <span class="td-dv-author td-mono">{{ row.author }}</span>
            <span class="td-dv-kind">{{ $t(`comment.${row.label}`) }}</span>
            <span v-if="row.stamp" class="td-dv-ts td-mono" :title="row.stamp.absolute">{{ row.stamp.absolute }}</span>
          </div>
          <MarkdownBlock class="td-dv-conclusion" :source="row.conclusion" />
        </article>
        <p v-if="reportRows.length === 0" class="td-dv-empty" data-i18n="drawer.reports.empty">{{ $t("drawer.reports.empty") }}</p>
      </div>
    </section>
  </div>
</template>
