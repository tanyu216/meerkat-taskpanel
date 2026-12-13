<script setup>
/**
 * B09 · Acceptance tabpanel — latest delivery summary, review rounds trail,
 * human accept / send-back actions, and paired acceptance / evolution criteria.
 */
import { evolutionStatusKey } from "../../stores/detail.js";
import { isReviewEvaluation } from "../../lib/evolution.js";

import MarkdownBlock from "./MarkdownBlock.vue";

defineProps({
  active: { type: Boolean, default: false },
  deliverySummary: { type: Object, default: null },
  reviewRounds: { type: Array, default: () => [] },
  acceptanceNotReady: { type: Boolean, default: false },
  acceptanceWaiting: { type: Boolean, default: false },
  acceptanceDisplayRows: { type: Array, default: () => [] },
});

const emit = defineEmits(["accept-card", "open-send-back"]);
</script>

<template>
  <div
    class="td-dv-panel"
    role="tabpanel"
    id="td-dv-panel-acceptance"
    data-detail-panel="acceptance"
    aria-labelledby="td-dv-tab-acceptance"
    tabindex="0"
    :hidden="!active"
  >
    <section class="td-section" data-dv-tab-block="acceptance">
      <h3 class="td-section-title" data-i18n="drawer.tab.acceptance">{{ $t("drawer.tab.acceptance") }}</h3>
      <div v-if="deliverySummary" class="td-dv-report mb-3" data-detail-acceptance-summary>
        <div class="td-dv-report-head">
          <span class="td-dv-kind" data-i18n="drawer.acceptance.summary">{{ $t("drawer.acceptance.summary") }}</span>
          <span v-if="deliverySummary.round !== null" class="badge badge-sm td-chip td-dv-round" data-detail-acceptance-round>{{ $t("drawer.report.round", deliverySummary.round) }}</span>
          <span class="td-dv-author td-mono" data-detail-acceptance-author>{{ $t("drawer.acceptance.author", deliverySummary.author) }}</span>
        </div>
        <MarkdownBlock v-if="deliverySummary.conclusion" class="td-dv-conclusion" data-detail-acceptance-conclusion :source="deliverySummary.conclusion" />
      </div>
      <div v-if="reviewRounds.length > 0" class="mb-3" data-detail-review-rounds>
        <div class="td-dv-report-head">
          <span class="td-dv-kind" data-i18n="drawer.acceptance.reviews">{{ $t("drawer.acceptance.reviews") }}</span>
        </div>
        <ul class="td-dv-list">
          <li
            v-for="row in reviewRounds"
            :key="row.id"
            class="td-dv-item"
            :data-review-round="row.round ?? undefined"
            :data-review-status="row.status"
          >
            <span class="td-dv-round-mono td-mono" data-review-round-label>{{
              row.round === null ? row.identifier : $t("drawer.report.round", row.round)
            }}</span>
            <span class="td-dv-text td-dv-card-row">
              <span class="td-mono" data-review-identifier>{{ row.identifier }}</span>
              <span class="td-dv-card-title" data-review-title :title="row.title">{{ row.title }}</span>
              <span
                v-if="row.status"
                class="badge badge-sm td-chip td-chip-status ms-auto shrink-0"
                data-review-status-chip
                :data-status="row.status"
              >
                <span class="td-status-dot" aria-hidden="true"></span>
                <span data-review-status-text>{{ $t(`status.${row.status}`) }}</span>
              </span>
            </span>
          </li>
        </ul>
      </div>
      <p v-if="acceptanceNotReady" class="td-dv-empty" data-detail-acceptance-blocked>
        {{ $t("drawer.acceptance.notReady") }}
      </p>
      <div v-if="acceptanceWaiting" class="flex gap-2 mb-3" data-detail-acceptance-actions>
        <button type="button" class="btn btn-primary btn-sm" data-detail-accept @click="emit('accept-card')">{{ $t("drawer.accept") }}</button>
        <button type="button" class="btn btn-sm" data-detail-send-back @click="emit('open-send-back')">{{ $t("drawer.sendBack") }}</button>
      </div>
      <ul class="td-dv-list" data-detail-acceptance-list>
        <li
          v-for="row in acceptanceDisplayRows"
          :key="row.id"
          class="td-dv-item"
          :class="{ 'td-evo-criterion': row.criterion }"
          :data-evo-criterion="row.criterion ? '' : undefined"
          :data-evo-status="row.criterion ? row.status : undefined"
          :data-acceptance-paired="row.paired ? 'true' : 'false'"
          :data-acceptance-extra="row.extra ? 'true' : undefined"
        >
          <span
            class="td-dv-mark"
            :data-acceptance-status="row.status"
            role="img"
            :aria-label="row.criterion ? $t(evolutionStatusKey(row.status)) : $t(`drawer.acceptance.${row.status}`)"
          >
            <svg v-if="row.status === 'met'" class="td-dv-tick" viewBox="0 0 24 24" aria-hidden="true" focusable="false"><path d="M5 13l4.5 4.5L19 7" /></svg>
            <svg v-else-if="row.status === 'not_met'" class="td-dv-tick" viewBox="0 0 24 24" aria-hidden="true" focusable="false"><path d="M6 6l12 12M18 6L6 18" /></svg>
            <svg v-else-if="row.criterion && row.status === 'pending'" class="td-dv-tick" viewBox="0 0 24 24" aria-hidden="true" focusable="false"><path d="M12 7v6M12 16.5v.5" /></svg>
            <svg v-else class="td-dv-tick" viewBox="0 0 24 24" aria-hidden="true" focusable="false"><path d="M6 12h12" /></svg>
          </span>
          <div class="td-dv-text">
            {{ row.text }}
            <MarkdownBlock v-if="row.note" class="td-dv-note" data-acceptance-note :source="row.note" />
          </div>
          <span
            v-if="row.criterion && isReviewEvaluation(row.evaluation)"
            class="badge badge-xs td-chip"
            data-i18n="evo.eval.review"
          >{{ $t("evo.eval.review") }}</span>
          <span
            v-if="row.criterion && row.round !== null"
            class="td-evo-round-note"
            :data-evo-round-note="row.round"
          >{{ $t("evo.roundN", row.round) }}</span>
        </li>
      </ul>
      <p v-if="acceptanceDisplayRows.length === 0" class="td-dv-empty" data-i18n="drawer.acceptance.empty">{{ $t("drawer.acceptance.empty") }}</p>
    </section>
  </div>
</template>
