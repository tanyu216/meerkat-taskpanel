<script setup>
/**
 * B09 · Relations tabpanel — hierarchy (review-of, parent, recursive children),
 * execution dependencies (depends-on with add/remove controls, downstream
 * blocks), review cards (reviewed-by), and loose related links.
 */
import { unit } from "../../i18n/index.js";

import ComboField from "../combo/ComboField.vue";

defineProps({
  active: { type: Boolean, default: false },
  readonly: { type: Boolean, default: false },
  relationsEmpty: { type: Boolean, default: true },
  hasHierarchyRelations: { type: Boolean, default: false },
  reviewOfRow: { type: Object, default: null },
  parentRow: { type: Object, default: null },
  childGroups: { type: Array, default: () => [] },
  childCount: { type: Number, default: 0 },
  dependsRows: { type: Array, default: () => [] },
  dependsAddDraft: { type: String, default: "" },
  dependsAddOptions: { type: Array, default: () => [] },
  blocksRows: { type: Array, default: () => [] },
  reviewedByRows: { type: Array, default: () => [] },
  relatedRows: { type: Array, default: () => [] },
});

const emit = defineEmits(["update:dependsAddDraft", "add-depends", "remove-depends"]);

function onDependsSelect(value) {
  emit("update:dependsAddDraft", value);
  emit("add-depends", value);
}
</script>

<template>
  <div
    class="td-dv-panel"
    role="tabpanel"
    id="td-dv-panel-relations"
    data-detail-panel="relations"
    aria-labelledby="td-dv-tab-relations"
    tabindex="0"
    :hidden="!active"
  >
    <section class="td-section" data-dv-tab-block="relations">
      <h3 class="td-section-title" data-i18n="drawer.relations">{{ $t("drawer.relations") }}</h3>
      <div class="td-rel" data-detail-relations>
        <span v-if="relationsEmpty" class="td-rel-empty" data-i18n="relations.none">{{ $t("relations.none") }}</span>

        <!-- Category 1 · Hierarchy & Ownership -->
        <div v-if="hasHierarchyRelations" class="td-rel-category" data-rel-category="hierarchy">
          <div v-if="reviewOfRow" class="td-rel-group" data-rel-group="review-of" data-detail-review-of>
            <div class="td-rel-group-head">
              <span class="td-rel-group-title" data-i18n="relations.reviews">{{ $t("relations.reviews") }}</span>
            </div>
            <ul class="td-dv-list">
              <li class="td-dv-item">
                <span class="td-dv-text td-dv-card-row">
                  <span class="td-mono" data-detail-review-of-value>{{ reviewOfRow.identifier }}</span>
                  <span class="td-dv-card-title" data-detail-review-of-title :title="reviewOfRow.title">{{ reviewOfRow.title }}</span>
                  <span
                    v-if="reviewOfRow.status"
                    class="badge badge-sm td-chip td-chip-status ms-auto shrink-0"
                    data-detail-review-of-status
                    :data-status="reviewOfRow.status"
                  >
                    <span class="td-status-dot" aria-hidden="true"></span>
                    <span data-detail-review-of-status-label>{{ $t(`status.${reviewOfRow.status}`) }}</span>
                  </span>
                </span>
              </li>
            </ul>
          </div>

          <div v-if="parentRow" class="td-rel-group" data-rel-group="parent">
            <div class="td-rel-group-head">
              <span class="td-rel-group-title" data-i18n="relations.parent">{{ $t("relations.parent") }}</span>
            </div>
            <ul class="td-dv-list">
              <li class="td-dv-item" data-detail-parent-row>
                <span class="td-dv-text td-dv-card-row">
                  <span class="td-mono" data-detail-parent-value>{{ parentRow.identifier }}</span>
                  <span class="td-dv-card-title" data-detail-parent-title :title="parentRow.title">{{ parentRow.title }}</span>
                  <span
                    v-if="parentRow.status"
                    class="badge badge-sm td-chip td-chip-status ms-auto shrink-0"
                    data-detail-parent-status
                    :data-status="parentRow.status"
                  >
                    <span class="td-status-dot" aria-hidden="true"></span>
                    <span data-detail-parent-status-label>{{ $t(`status.${parentRow.status}`) }}</span>
                  </span>
                </span>
              </li>
            </ul>
          </div>

          <div v-if="childGroups.length" class="td-rel-group" data-rel-group="children" data-detail-children>
            <div class="td-rel-group-head">
              <span class="td-rel-group-title" data-i18n="drawer.children">{{ $t("drawer.children") }}</span>
              <span class="td-rel-group-count" data-rel-group-count>{{ childCount }}</span>
            </div>
            <div
              v-for="group in childGroups"
              :key="group.round ?? 'children'"
              class="td-rel-round"
              v-bind="group.round === null ? {} : { 'data-detail-child-round': String(group.round), 'data-round': String(group.round) }"
            >
              <span v-if="group.round !== null" class="td-rel-round-label" data-detail-child-round-label>
                {{ $t("evo.roundN", group.round) }} · {{ unit(group.cards.length, "evo.cards.one", "evo.cards.many") }}
              </span>
              <ul class="td-dv-list">
                <li v-for="row in group.cards" :key="row.id" class="td-dv-item" data-detail-child>
                  <span class="td-dv-text td-dv-card-row">
                    <span class="td-mono" data-detail-child-value>{{ row.identifier }}</span>
                    <span class="td-dv-card-title" data-detail-child-title :title="row.title">{{ row.title }}</span>
                    <span
                      v-if="row.status"
                      class="badge badge-sm td-chip td-chip-status ms-auto shrink-0"
                      data-detail-child-status
                      :data-status="row.status"
                    >
                      <span class="td-status-dot" aria-hidden="true"></span>
                      <span data-detail-child-status-label>{{ $t(`status.${row.status}`) }}</span>
                    </span>
                  </span>
                </li>
              </ul>
            </div>
          </div>
        </div>

        <!-- Category 2 · Execution Dependencies -->
        <div class="td-rel-category" data-rel-category="dependencies">
          <div class="td-rel-group" data-rel-group="depends" data-detail-depends data-detail-save-field="depends">
            <div class="td-rel-group-head">
              <span class="td-rel-group-title" data-i18n="relations.depends">{{ $t("relations.depends") }}</span>
              <span v-if="dependsRows.length" class="td-rel-group-count" data-rel-group-count>{{ dependsRows.length }}</span>
            </div>
            <ul class="td-dv-list" data-detail-depends-list>
              <li v-for="row in dependsRows" :key="row.relationId" class="td-dv-item" data-detail-depends-row>
                <span class="td-dv-text td-dv-card-row">
                  <span class="td-mono" data-detail-depends-value>{{ row.identifier }}</span>
                  <span class="td-dv-card-title" data-detail-depends-title :title="row.title">{{ row.title }}</span>
                  <span
                    v-if="row.status"
                    class="badge badge-sm td-chip td-chip-status ms-auto shrink-0"
                    data-detail-depends-status
                    :data-status="row.status"
                  >
                    <span class="td-status-dot" aria-hidden="true"></span>
                    <span data-detail-depends-status-label>{{ $t(`status.${row.status}`) }}</span>
                  </span>
                </span>
                <button
                  type="button"
                  class="td-chip-remove td-rel-remove tooltip tooltip-left"
                  data-detail-depends-remove
                  :aria-label="$t('combo.clear')"
                  :data-tip="$t('combo.clear')"
                  :disabled="readonly"
                  :aria-disabled="readonly ? 'true' : undefined"
                  @click="emit('remove-depends', row)"
                >
                  <svg class="td-icon td-icon-sm" viewBox="0 0 24 24" aria-hidden="true" focusable="false">
                    <path d="M6 6l12 12M18 6 6 18" />
                  </svg>
                </button>
              </li>
            </ul>
            <ComboField
              :model-value="dependsAddDraft"
              :options="dependsAddOptions"
              task-mode
              :free-text="false"
              :disabled="readonly"
              hook-input="data-detail-depends-input"
              hook-menu="data-detail-depends-menu"
              hook-option="data-detail-depends-option"
              hook-value="data-detail-depends-value"
              placeholder-key="combo.dependsPlaceholder"
              empty-key="combo.noTasks"
              aria-key="relations.depends"
              @update:model-value="onDependsSelect"
            />
          </div>

          <div v-if="blocksRows.length" class="td-rel-group" data-rel-group="blocks" data-detail-blocks>
            <div class="td-rel-group-head">
              <span class="td-rel-group-title" data-i18n="relations.blocksGroup">{{ $t("relations.blocksGroup") }}</span>
              <span class="td-rel-group-count" data-rel-group-count>{{ blocksRows.length }}</span>
            </div>
            <p class="td-rel-group-hint" data-detail-blocks-hint data-i18n="relations.blocksHint">{{ $t("relations.blocksHint") }}</p>
            <ul class="td-dv-list">
              <li v-for="row in blocksRows" :key="row.key" class="td-dv-item" data-detail-blocks-row>
                <span class="td-dv-text td-dv-card-row">
                  <span class="td-mono" data-detail-blocks-value>{{ row.identifier }}</span>
                  <span class="td-dv-card-title" data-detail-blocks-title :title="row.title">{{ row.title }}</span>
                  <span
                    v-if="row.status"
                    class="badge badge-sm td-chip td-chip-status ms-auto shrink-0"
                    data-detail-blocks-status
                    :data-status="row.status"
                  >
                    <span class="td-status-dot" aria-hidden="true"></span>
                    <span data-detail-blocks-status-label>{{ $t(`status.${row.status}`) }}</span>
                  </span>
                </span>
              </li>
            </ul>
          </div>
        </div>

        <!-- Category 3 · Review -->
        <div v-if="reviewedByRows.length" class="td-rel-category" data-rel-category="review">
          <div class="td-rel-group" data-rel-group="reviewed-by" data-detail-reviewed-by>
            <div class="td-rel-group-head">
              <span class="td-rel-group-title" data-i18n="relations.reviewedBy">{{ $t("relations.reviewedBy") }}</span>
              <span class="td-rel-group-count" data-rel-group-count>{{ reviewedByRows.length }}</span>
            </div>
            <ul class="td-dv-list">
              <li
                v-for="row in reviewedByRows"
                :key="row.id || row.identifier"
                class="td-dv-item"
                data-detail-reviewed-by-row
              >
                <span class="td-dv-text td-dv-card-row">
                  <span class="td-mono" data-detail-reviewed-by-value>{{ row.identifier }}</span>
                  <span class="td-dv-card-title" data-detail-reviewed-by-title :title="row.title">{{ row.title }}</span>
                  <span
                    v-if="row.status"
                    class="badge badge-sm td-chip td-chip-status ms-auto shrink-0"
                    data-detail-reviewed-by-status
                    :data-status="row.status"
                  >
                    <span class="td-status-dot" aria-hidden="true"></span>
                    <span data-detail-reviewed-by-status-label>{{ $t(`status.${row.status}`) }}</span>
                  </span>
                </span>
              </li>
            </ul>
          </div>
        </div>

        <!-- Category 4 · Loose links -->
        <div v-if="relatedRows.length" class="td-rel-category" data-rel-category="related">
          <div class="td-rel-group" data-rel-group="related">
            <div class="td-rel-group-head">
              <span class="td-rel-group-title" data-i18n="relations.related">{{ $t("relations.related") }}</span>
              <span class="td-rel-group-count" data-rel-group-count>{{ relatedRows.length }}</span>
            </div>
            <div class="td-rel-links">
              <button v-for="row in relatedRows" :key="row.key" type="button" class="td-copy" data-relation-link>{{ row.identifier }}</button>
            </div>
          </div>
        </div>
      </div>
    </section>
  </div>
</template>
