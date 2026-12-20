<script setup>
/**
 * B09 · Details tabpanel — editable property grid (status & priority floating
 * menus via `useFloatingMenu`, assignee & labels ComboFields, reporter,
 * created stamp, project, acceptance mode), evolution brief, subtask progress,
 * markdown description editor, and attachment list / file picker.
 */
import { computed, ref } from "vue";

import { initial, PRIORITY_MENU, STATUS_MENU } from "../../stores/detail.js";
import { useFloatingMenu } from "../../composables/useFloatingMenu.js";

import ComboField from "../combo/ComboField.vue";
import MarkdownEditor from "../create/MarkdownEditor.vue";

const props = defineProps({
  active: { type: Boolean, default: false },
  task: { type: Object, default: null },
  readonly: { type: Boolean, default: false },
  saveState: { type: String, default: "" },
  statusValue: { type: String, required: true },
  statusLocked: { type: Boolean, default: false },
  statusTargets: { type: Array, default: () => [] },
  statusMenuOpen: { type: Boolean, default: false },
  priority: { type: String, required: true },
  priorityMenuOpen: { type: Boolean, default: false },
  isContainer: { type: Boolean, default: false },
  assigneeName: { type: String, default: "" },
  assigneeKind: { type: String, default: "" },
  assigneeBadge: { type: Object, default: null },
  claimedBy: { type: Object, default: null },
  assigneeDraft: { type: String, default: "" },
  canEditAssignee: { type: Boolean, default: false },
  peopleOptions: { type: Array, default: () => [] },
  reporterName: { type: String, default: "" },
  createdStamp: { type: Object, default: null },
  projectLabel: { type: String, default: "" },
  labelDraft: { type: Array, default: () => [] },
  labelOptions: { type: Array, default: () => [] },
  isEvolution: { type: Boolean, default: false },
  evolutionGoal: { type: String, default: "" },
  evolutionLedger: { type: Object, required: true },
  evolutionCriteriaText: { type: String, default: "" },
  evolutionProgress: { type: Object, required: true },
  showSubtaskProgress: { type: Boolean, default: false },
  subtaskProgress: { type: Object, default: () => ({ done: 0, total: 0 }) },
  descriptionMode: { type: String, default: "" },
  descriptionHtml: { type: String, default: "" },
  descriptionDraft: { type: String, default: "" },
  attachments: { type: Array, default: () => [] },
  busyAttachment: { type: String, default: "" },
});

const emit = defineEmits([
  "update:statusMenuOpen",
  "update:priorityMenuOpen",
  "update:assigneeDraft",
  "update:labelDraft",
  "update:descriptionDraft",
  "toggle-status-menu",
  "toggle-priority-menu",
  "close-prop-menus",
  "choose-status",
  "choose-priority",
  "commit-assignee",
  "start-description-edit",
  "save-description",
  "cancel-description-edit",
  "upload-files",
  "toggle-preview",
  "download-attachment",
  "remove-attachment",
]);

const statusComboEl = ref(null);
const priorityComboEl = ref(null);
const statusOpenProxy = computed({
  get: () => props.statusMenuOpen,
  set: (value) => emit("update:statusMenuOpen", value),
});
const priorityOpenProxy = computed({
  get: () => props.priorityMenuOpen,
  set: (value) => emit("update:priorityMenuOpen", value),
});
const { ariaExpanded: statusMenuExpanded } = useFloatingMenu({
  open: statusOpenProxy,
  containerRef: statusComboEl,
});
const { ariaExpanded: priorityMenuExpanded } = useFloatingMenu({
  open: priorityOpenProxy,
  containerRef: priorityComboEl,
});

const assigneeModel = computed({
  get: () => props.assigneeDraft,
  set: (value) => emit("update:assigneeDraft", value),
});
const labelModel = computed({
  get: () => props.labelDraft,
  set: (value) => emit("update:labelDraft", value),
});
const descriptionModel = computed({
  get: () => props.descriptionDraft,
  set: (value) => emit("update:descriptionDraft", value),
});

const fileInput = ref(null);

function chooseFiles() {
  if (props.readonly) return;
  fileInput.value?.click();
}

function onFiles(event) {
  const files = [...(event.target?.files ?? [])];
  event.target.value = "";
  if (files.length > 0) emit("upload-files", files);
}
</script>

<template>
  <div
    class="td-dv-panel"
    role="tabpanel"
    id="td-dv-panel-details"
    data-detail-panel="details"
    aria-labelledby="td-dv-tab-details"
    tabindex="0"
    :hidden="!active"
  >
    <section class="td-section">
      <h3 class="td-section-title" data-i18n="drawer.properties">{{ $t("drawer.properties") }}</h3>
      <div class="td-props" data-detail-props>
        <span class="td-prop-label" data-i18n="prop.status">{{ $t("prop.status") }}</span>
        <div ref="statusComboEl" class="td-combo" data-detail-status-combo data-detail-save-field="status">
          <button
            type="button"
            class="td-prop-value"
            data-detail-status
            :data-status="statusValue"
            aria-haspopup="listbox"
            :aria-expanded="statusMenuExpanded"
            aria-controls="td-status-menu-detail"
            :disabled="statusLocked"
            :aria-disabled="statusLocked ? 'true' : undefined"
            @click="emit('toggle-status-menu')"
            @blur="emit('close-prop-menus')"
          >
            <span class="td-status-dot" aria-hidden="true"></span>
            <span data-detail-status-label>{{ $t(`status.${statusValue}`) }}</span>
            <svg class="td-icon td-icon-sm" viewBox="0 0 24 24" aria-hidden="true" focusable="false">
              <path d="M6 9.5 12 15.5 18 9.5" />
            </svg>
          </button>
          <ul id="td-status-menu-detail" class="menu td-combo-menu" role="listbox" data-detail-status-menu :hidden="!statusMenuOpen">
            <li v-for="value in STATUS_MENU" :key="value" role="none">
              <button
                type="button"
                class="td-combo-option"
                role="option"
                :aria-selected="value === statusValue ? 'true' : 'false'"
                :disabled="!statusTargets.includes(value)"
                :aria-disabled="!statusTargets.includes(value) ? 'true' : undefined"
                data-detail-status-option
                :data-status="value"
                :data-status-value="value"
                @mousedown.prevent="emit('choose-status', value)"
              >
                <span class="status td-status-dot" aria-hidden="true"></span>
                <span :data-i18n="`status.${value}`">{{ $t(`status.${value}`) }}</span>
              </button>
            </li>
          </ul>
        </div>

        <span class="td-prop-label" data-i18n="prop.priority">{{ $t("prop.priority") }}</span>
        <div ref="priorityComboEl" class="td-combo" data-detail-priority-combo data-detail-save-field="priority">
          <button
            type="button"
            class="td-prop-value"
            data-detail-priority
            :data-priority="priority"
            aria-haspopup="listbox"
            :aria-expanded="priorityMenuExpanded"
            aria-controls="td-priority-menu-detail"
            :disabled="readonly"
            :aria-disabled="readonly ? 'true' : undefined"
            @click="emit('toggle-priority-menu')"
            @blur="emit('close-prop-menus')"
          >
            <span class="td-pri" :aria-label="$t(`priority.${priority}`)" role="img">
              <svg class="td-pri-glyph" viewBox="0 0 12 12" aria-hidden="true" focusable="false">
                <rect x="2.5" y="2.5" width="7" height="7" rx="1" />
                <line x1="2" y1="6" x2="10" y2="6" />
              </svg>
            </span>
            <span data-detail-priority-label>{{ $t(`priority.${priority}`) }}</span>
            <svg class="td-icon td-icon-sm" viewBox="0 0 24 24" aria-hidden="true" focusable="false">
              <path d="M6 9.5 12 15.5 18 9.5" />
            </svg>
          </button>
          <ul id="td-priority-menu-detail" class="menu td-combo-menu" role="listbox" data-detail-priority-menu :hidden="!priorityMenuOpen">
            <li v-for="value in PRIORITY_MENU" :key="value" role="none">
              <button
                type="button"
                class="td-combo-option"
                role="option"
                :aria-selected="value === priority ? 'true' : 'false'"
                data-detail-priority-option
                :data-priority-value="value"
                @mousedown.prevent="emit('choose-priority', value)"
              >
                <span class="td-pri" :data-priority="value" aria-hidden="true">
                  <svg class="td-pri-glyph" viewBox="0 0 12 12" aria-hidden="true" focusable="false">
                    <rect x="2.5" y="2.5" width="7" height="7" rx="1" />
                    <line x1="2" y1="6" x2="10" y2="6" />
                  </svg>
                </span>
                <span :data-i18n="`priority.${value}`">{{ $t(`priority.${value}`) }}</span>
              </button>
            </li>
          </ul>
        </div>

        <span class="td-prop-label" data-i18n="prop.assignee" data-detail-assignee-row :hidden="isContainer">{{ $t("prop.assignee") }}</span>
        <div class="td-prop-value" data-detail-assignee data-detail-assignee-row data-detail-save-field="assignee" :data-assignee-kind="assigneeKind" :hidden="isContainer">
          <span class="avatar"><span class="td-avatar" data-detail-assignee-avatar :data-assignee-kind="assigneeKind">{{ initial(assigneeName) }}</span></span>
          <ComboField
            v-model="assigneeModel"
            :options="peopleOptions"
            :disabled="!canEditAssignee"
            seed
            hook-input="data-assignee-input"
            hook-label="data-detail-assignee-label"
            hook-menu="data-assignee-menu"
            hook-option="data-assignee-option"
            hook-value="data-assignee-value"
            kind-attr="data-assignee-kind"
            platform-attr="data-agent-platform"
            placeholder-key="combo.assigneePlaceholder"
            aria-key="prop.assignee"
            @blur="(value) => emit('commit-assignee', value)"
          />
          <span v-if="assigneeBadge" class="badge badge-xs td-agent-badge" data-detail-assignee-platform :data-agent-platform="assigneeBadge.platform ?? undefined">{{ assigneeBadge.platform ?? $t("card.agentUnrecorded") }}</span>
        </div>

        <template v-if="claimedBy">
          <span class="td-prop-label" data-i18n="prop.claimedBy" data-detail-claimed-row>{{ $t("prop.claimedBy") }}</span>
          <div
            class="td-prop-value"
            data-detail-claimed
            data-detail-claimed-row
            :data-assignee-kind="claimedBy.kind"
          >
            <span class="avatar"><span class="td-avatar" data-detail-claimed-avatar :data-assignee-kind="claimedBy.kind">{{ initial(claimedBy.name) }}</span></span>
            <span class="td-mono" data-detail-claimed-label>{{ claimedBy.name }}</span>
            <span
              v-if="claimedBy.badge"
              class="badge badge-xs td-agent-badge"
              data-detail-claimed-platform
              :data-agent-platform="claimedBy.badge.platform ?? undefined"
            >{{ claimedBy.badge.platform ?? $t("card.agentUnrecorded") }}</span>
          </div>
        </template>

        <span class="td-prop-label" data-i18n="prop.reporter">{{ $t("prop.reporter") }}</span>
        <div class="td-prop-value" data-detail-reporter>
          <span class="avatar"><span class="td-avatar" data-detail-reporter-avatar>{{ initial(reporterName) }}</span></span>
          <span data-detail-reporter-label>{{ reporterName }}</span>
        </div>

        <template v-if="createdStamp">
          <span class="td-prop-label" data-i18n="prop.created">{{ $t("prop.created") }}</span>
          <span class="td-prop-value td-mono" data-detail-created>
            <time :datetime="createdStamp.iso">{{ createdStamp.text }}</time>
          </span>
        </template>

        <span class="td-prop-label" data-i18n="prop.project">{{ $t("prop.project") }}</span>
        <button type="button" class="td-prop-value" data-detail-project>
          <span class="td-mono" data-detail-project-label>{{ projectLabel }}</span>
        </button>

        <span class="td-prop-label" data-i18n="review.label">{{ $t("review.label") }}</span>
        <span class="td-prop-value" data-detail-acceptance-mode :data-acceptance-mode="task?.acceptance_mode ?? 'auto'">
          {{ $t(`review.mode.${task?.acceptance_mode ?? 'auto'}`) }}
        </span>

        <span class="td-prop-label" data-i18n="prop.labels">{{ $t("prop.labels") }}</span>
        <div class="td-prop-value" data-detail-labels data-detail-save-field="labels">
          <ComboField
            v-model="labelModel"
            :options="labelOptions"
            multi
            hook-input="data-detail-label-input"
            hook-menu="data-detail-label-menu"
            hook-option="data-detail-label-option"
            hook-value="data-detail-label-value"
            hook-chips="data-detail-label-chips"
            hook-chip="data-detail-label-chip"
            hook-chip-value="data-detail-label-value"
            hook-chip-remove="data-detail-label-remove"
            placeholder-key="combo.labelsPlaceholder"
            empty-key="combo.noLabels"
            aria-key="prop.labels"
          />
        </div>
      </div>
    </section>

    <section class="td-section" data-detail-evolution :hidden="!isEvolution">
      <h3 class="td-section-title" data-i18n="evo.title">{{ $t("evo.title") }}</h3>
      <div data-detail-evolution-body>
        <template v-if="isEvolution">
          <div class="td-evo-block">
            <span class="td-evo-label" data-i18n="evo.goal">{{ $t("evo.goal") }}</span>
            <p class="td-evo-goal">{{ evolutionGoal }}</p>
          </div>

          <div class="td-evo-block">
            <span class="td-evo-label" data-i18n="evo.progress">{{ $t("evo.progress") }}</span>
            <div class="td-evo-progress-head">
              <span
                class="td-evo-strong"
                data-evo-criteria-met
                :data-evo-criteria-source="evolutionLedger.source"
                :data-evo-delivery-met="evolutionLedger.split ? evolutionLedger.delivery.met : undefined"
                :data-evo-review-met="evolutionLedger.split ? evolutionLedger.review.met : undefined"
              >{{ evolutionCriteriaText }}</span>
              <span class="td-evo-muted" data-evo-round>
                {{ $t("evo.round", evolutionProgress.round, evolutionProgress.maxRounds) }}
              </span>
            </div>
            <progress
              class="td-evo-meter"
              data-evo-meter
              :value="evolutionProgress.met"
              :max="evolutionProgress.total || 1"
              aria-hidden="true"
            ></progress>
          </div>
        </template>
      </div>
    </section>

    <section v-if="showSubtaskProgress" class="td-section" data-detail-progress>
      <h3 class="td-section-title" data-i18n="evo.progress">{{ $t("evo.progress") }}</h3>
      <div class="td-evo-block">
        <div class="td-evo-progress-head">
          <span class="td-evo-strong" data-progress-text>
            {{ $t("card.subtasks", subtaskProgress.done, subtaskProgress.total) }}
          </span>
        </div>
        <progress
          class="td-progress-meter"
          data-progress-meter
          :data-done="subtaskProgress.done"
          :data-total="subtaskProgress.total"
          :value="subtaskProgress.done"
          :max="subtaskProgress.total"
          aria-hidden="true"
        ></progress>
      </div>
    </section>

    <section class="td-section" data-detail-description-section :data-detail-description-mode="descriptionMode" data-detail-save-field="description">
      <div class="td-section-head">
        <h3 class="td-section-title" data-i18n="drawer.description">{{ $t("drawer.description") }}</h3>
        <button
          type="button"
          class="btn btn-ghost btn-square td-iconbtn tooltip tooltip-left"
          data-detail-description-edit
          :aria-label="$t('drawer.editDescription')"
          :data-tip="$t('drawer.editDescription')"
          :disabled="readonly"
          :aria-disabled="readonly ? 'true' : undefined"
          @click="emit('start-description-edit')"
        >
          <svg class="td-icon size-4" viewBox="0 0 24 24" aria-hidden="true" focusable="false">
            <path d="M4 20h4l10-10-4-4L4 16z" />
            <path d="M14 6l4 4" />
          </svg>
        </button>
      </div>
      <div v-if="descriptionHtml" class="td-gfm" data-detail-description v-html="descriptionHtml"></div>
      <div v-else class="td-gfm" data-detail-description>
        <span class="text-xs text-(--brand-text-3)" data-i18n="description.none">{{ $t("description.none") }}</span>
      </div>

      <MarkdownEditor v-model="descriptionModel" :source-hooks="[]" :hidden="descriptionMode !== 'edit'">
        <div class="td-desc-actions">
          <button
            type="button"
            class="btn btn-xs"
            data-detail-description-save
            :aria-busy="saveState === 'saving' ? 'true' : undefined"
            :disabled="saveState === 'saving'"
            @click="emit('save-description')"
          >
            {{ $t("drawer.save") }}
          </button>
          <button type="button" class="btn btn-outline btn-xs" data-detail-description-cancel @click="emit('cancel-description-edit')">
            {{ $t("modal.cancel") }}
          </button>
        </div>
      </MarkdownEditor>
    </section>

    <section class="td-section" data-detail-attachments-section data-detail-save-field="attachments">
      <div class="td-section-head">
        <h3 class="td-section-title" data-i18n="drawer.attachments">{{ $t("drawer.attachments") }}</h3>
        <button
          type="button"
          class="btn btn-outline btn-xs"
          data-attachment-upload
          :disabled="readonly"
          :aria-disabled="readonly ? 'true' : undefined"
          @click="chooseFiles"
        >
          {{ $t("drawer.upload") }}
        </button>
        <input
          ref="fileInput"
          type="file"
          multiple
          class="sr-only"
          data-attachment-file
          aria-hidden="true"
          tabindex="-1"
          @change="onFiles"
        />
      </div>
      <div data-detail-attachments>
        <template v-for="file in attachments" :key="file.id || file.name">
          <div class="td-file" data-attachment-row>
            <svg class="td-icon size-4" viewBox="0 0 24 24" aria-hidden="true" focusable="false">
              <path d="M14 3v5h5M7 3h7l5 5v13H7z" />
            </svg>
            <span class="td-file-name" data-attachment-name>{{ file.name }}</span>
            <span class="td-file-size" data-attachment-size>{{ file.size }}</span>
            <span class="td-file-actions">
              <button
                v-if="file.previewKind"
                type="button"
                class="btn btn-ghost btn-square td-iconbtn tooltip tooltip-left"
                data-attachment-open
                aria-haspopup="dialog"
                :aria-controls="file.id ? `td-attachment-preview-${file.id}` : undefined"
                :aria-label="$t('attachment.previewOpen')"
                :data-tip="$t('attachment.previewOpen')"
                :disabled="readonly"
                :aria-disabled="readonly ? 'true' : undefined"
                @click="emit('toggle-preview', file, $event)"
              >
                <svg class="td-icon size-4" viewBox="0 0 24 24" aria-hidden="true" focusable="false">
                  <path d="M2 12s3.6-6.5 10-6.5S22 12 22 12s-3.6 6.5-10 6.5S2 12 2 12Z" />
                  <circle cx="12" cy="12" r="3" />
                </svg>
              </button>
              <button
                type="button"
                class="btn btn-ghost btn-square td-iconbtn tooltip tooltip-left"
                data-attachment-download
                :aria-label="$t('drawer.attachDownload')"
                :data-tip="$t('drawer.attachDownload')"
                :aria-busy="busyAttachment === file.id ? 'true' : undefined"
                :disabled="readonly"
                :aria-disabled="readonly ? 'true' : undefined"
                @click="emit('download-attachment', file)"
              >
                <svg class="td-icon size-4" viewBox="0 0 24 24" aria-hidden="true" focusable="false">
                  <path d="M12 4v11M7 11l5 5 5-5M5 20h14" />
                </svg>
              </button>
              <button
                type="button"
                class="btn btn-ghost btn-square td-iconbtn tooltip tooltip-left"
                data-attachment-remove
                :aria-label="$t('drawer.attachRemove')"
                :data-tip="$t('drawer.attachRemove')"
                :disabled="readonly"
                :aria-disabled="readonly ? 'true' : undefined"
                @click="emit('remove-attachment', file)"
              >
                <svg class="td-icon size-4" viewBox="0 0 24 24" aria-hidden="true" focusable="false">
                  <path d="M6 6l12 12M18 6 6 18" />
                </svg>
              </button>
            </span>
          </div>
        </template>
        <span v-if="task && attachments.length === 0" class="text-xs text-(--brand-text-3)" data-i18n="attachments.none">{{ $t("attachments.none") }}</span>
      </div>
    </section>
  </div>
</template>
