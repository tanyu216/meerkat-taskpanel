<script setup>
/**
 * B09 · Task detail drawer — slim shell & tab/dialog orchestrator over
 * `stores/detail.js`.
 *
 * Delegates header + tab strip to `DetailHeader.vue`, each of the 7 tab panels
 * to `Detail*Tab.vue`, and the teleported attachment preview dialog to
 * `DetailAttachmentPreview.vue`. Owns only drawer-level focus/scroll, clipboard
 * copy, attachment download/upload coordination, reopen/send-back `UiModal`
 * dialogs, and Vue watchers syncing store state with DOM lifecycle.
 */
import { computed, nextTick, onBeforeUnmount, ref, watch } from "vue";

import {
  board,
  closeDetail,
  consumeDetailIntent,
  uploadAttachment,
} from "../../stores/board.js";
import { createDetailStore } from "../../stores/detail.js";
import { ERROR_CODE } from "../../lib/board-enums.js";
import { resolveDetailTab } from "../../lib/activity-feed.js";
import { renderMarkdown } from "../../lib/markdown.js";
import { errorTextKey } from "../../i18n/messages.mjs";
import { api, ApiError } from "../../services/api.js";
import { llmRouting, loadLlmRouting } from "../../stores/llm-routing.js";
import { pushToast } from "../../stores/ui.js";
import { t } from "../../i18n/index.js";

import UiModal from "../ui/UiModal.vue";
import DetailAcceptanceTab from "./DetailAcceptanceTab.vue";
import DetailActivityTab from "./DetailActivityTab.vue";
import DetailAttachmentPreview from "./DetailAttachmentPreview.vue";
import DetailDetailsTab from "./DetailDetailsTab.vue";
import DetailHeader from "./DetailHeader.vue";
import DetailLeftoversTab from "./DetailLeftoversTab.vue";
import DetailRelationsTab from "./DetailRelationsTab.vue";
import DetailReportsTab from "./DetailReportsTab.vue";
import DetailSessionsTab from "./DetailSessionsTab.vue";

const ASSIGNEE_FIELD = "assignee";

const {
  commentDraft,
  commentBusy,
  steerDraft,
  steerBusy,
  steerError,
  assigneeDraft,
  labelDraft,
  dependsAddDraft,
  descriptionMode,
  descriptionDraft,
  statusMenuOpen,
  priorityMenuOpen,
  reopenOpen,
  reopenReason,
  reopenBusy,
  sendBackOpen,
  sendBackReason,
  sendBackBusy,
  sendBackCommentSent,
  activeTab,
  task,
  open,
  loadingDetail,
  identifier,
  title,
  statusValue,
  priority,
  assigneeName,
  reporterName,
  createdStamp,
  isAgent,
  assigneeKind,
  assigneeBadge,
  claimedBy,
  platform,
  projectLabel,
  stall,
  stallNeedsHuman,
  stallReasonText,
  stallDuration,
  stallCount,
  stallHoldCode,
  stallProjectDir,
  stallPaths,
  stallNextText,
  stallCommand,
  attachments,
  readonly,
  canEditAssignee,
  statusTargets,
  statusLocked,
  reopenReady,
  activityRows,
  commentRows,
  sessions,
  activeRun,
  supplementGroups,
  hasSessions,
  tabs,
  sessionTrail,
  reportRows,
  kindValue,
  isEvolution,
  isContainer,
  evolutionLedger,
  evolutionProgress,
  subtaskProgress,
  showSubtaskProgress,
  acceptanceDisplayRows,
  evolutionCriteriaText,
  evolutionGoal,
  deliverySummary,
  reviewRounds,
  acceptanceWaiting,
  acceptanceNotReady,
  sendBackReady,
  leftoverRows,
  peopleOptions,
  labelOptions,
  parentRow,
  reviewOfRow,
  childGroups,
  childCount,
  relatedRows,
  blocksRows,
  dependsRows,
  reviewedByRows,
  hasHierarchyRelations,
  relationsEmpty,
  dependsAddOptions,
  saveState,
  saveError,
  resetSave,
  commitField,
  commitLabels,
  runCommit,
  closePropMenus,
  toggleStatusMenu,
  togglePriorityMenu,
  chooseStatus,
  choosePriority,
  acceptCard,
  cancelSendBack,
  confirmSendBack,
  cancelReopen,
  confirmReopen,
  startDescriptionEdit,
  cancelDescriptionEdit,
  saveDescription,
  addDependsRow,
  removeDependsRow,
  removeAttachmentRow,
  submitComment,
  submitSteer,
  syncCardOpen,
  syncRemoteFields,
  syncSessionsPresence,
} = createDetailStore();

const descriptionHtml = computed(() => (task.value?.description ? renderMarkdown(task.value.description) : ""));

// Lazily hydrate routing rules when an open drawer displays a routed session
// before the user has visited B28 Routing rules, so `routed #N` resolves its rank.
watch(
  [open, sessions],
  ([isOpen, rows]) => {
    if (!isOpen || llmRouting.loaded || llmRouting.loading) return;
    if (rows.some((row) => typeof row?.routing_rule_id === "string" && row.routing_rule_id !== "")) {
      void loadLlmRouting({ silent: true });
    }
  },
  { immediate: true },
);

/* ----------------------------------------------------- DOM refs & preview */
const drawerEl = ref(null);
const reopenInput = ref(null);
const sendBackInput = ref(null);
const busyAttachment = ref("");
const openPreviewId = ref("");
let previewTrigger = null;

const previewRow = computed(() => attachments.value.find((row) => row.id === openPreviewId.value) ?? null);

/* --------------------------------------------------- tab focus & clipboard */
const pendingFocus = ref(null);
const focusedEntry = ref("");
const FOCUS_BEAT_MS = 200;
let focusTimer = null;
let openedAt = 0;

function copyText(value) {
  const text = String(value ?? "").trim();
  if (text === "" || text === "—") return;
  let copied = false;
  try {
    const helper = document.createElement("textarea");
    helper.value = text;
    helper.setAttribute("readonly", "readonly");
    document.body.appendChild(helper);
    helper.select();
    copied = document.execCommand("copy");
    document.body.removeChild(helper);
  } catch {
    copied = false;
  }
  pushToast(copied ? `${t("toast.copied")}: ${text}` : text, copied ? "success" : "info");
}

function selectTab(name) {
  if (!tabs.value.find((tab) => tab.name === name)?.visible) return;
  pendingFocus.value = null;
  activeTab.value = name;
}

function clearFocusTimer() {
  if (focusTimer !== null) {
    clearTimeout(focusTimer);
    focusTimer = null;
  }
}

function focusNode(focus) {
  const root = drawerEl.value;
  if (!root || !focus) return null;
  if (focus.kind === "comment") {
    return (
      [...root.querySelectorAll("[data-detail-comment-id]")].find(
        (el) => el.getAttribute("data-detail-comment-id") === focus.id,
      ) ?? null
    );
  }
  if (focus.kind === "report") {
    const byId = focus.id
      ? [...root.querySelectorAll("[data-dv-report-id]")].find(
          (el) => el.getAttribute("data-dv-report-id") === focus.id,
        )
      : null;
    if (byId) return byId;
    return focus.round == null
      ? null
      : ([...root.querySelectorAll("[data-dv-report-id][data-dv-round]")].find(
          (el) => Number(el.getAttribute("data-dv-round")) === Number(focus.round),
        ) ?? null);
  }
  return null;
}

function settleFocus() {
  if (board.drawerState !== "open") return;
  const focus = pendingFocus.value;
  pendingFocus.value = null;

  if (focus) {
    const node = focusNode(focus);
    if (node) {
      node.focus({ preventScroll: true });
      if (globalThis.document?.activeElement === node) {
        node.scrollIntoView({ block: "center", inline: "nearest" });
        return;
      }
    } else {
      pushToast(t("detail.focusMiss"), "info");
    }
  }

  focusedEntry.value = "";
  drawerEl.value?.focus();
}

function openSendBack() {
  if (!acceptanceWaiting.value) return;
  closePropMenus();
  sendBackReason.value = "";
  sendBackCommentSent.value = false;
  sendBackOpen.value = true;
  nextTick(() => sendBackInput.value?.focus());
}

function openReopen() {
  if (!readonly.value) return;
  closePropMenus();
  reopenReason.value = "";
  reopenOpen.value = true;
  nextTick(() => reopenInput.value?.focus());
}

function commitAssignee(value) {
  commitField(ASSIGNEE_FIELD, value);
}

async function uploadFiles(files) {
  for (const file of files) await runCommit(() => uploadAttachment(file));
}

async function downloadAttachment(row) {
  if (!row?.id) return;
  busyAttachment.value = row.id;
  try {
    const response = await fetch(api.attachmentContentUrl(row.id));
    if (!response.ok) throw new ApiError({ code: ERROR_CODE.NOT_FOUND, http: response.status });
    const blob = await response.blob();
    const url = URL.createObjectURL(blob);
    const anchor = document.createElement("a");
    anchor.href = url;
    anchor.download = row.name;
    anchor.click();
    URL.revokeObjectURL(url);
  } catch (err) {
    pushToast(t(errorTextKey(err), row.name), "danger");
  } finally {
    busyAttachment.value = "";
  }
}

function closePreview() {
  const trigger = previewTrigger;
  previewTrigger = null;
  openPreviewId.value = "";
  if (trigger && trigger.isConnected) nextTick(() => trigger.focus());
}

function togglePreview(row, event) {
  if (readonly.value || !row?.id || !row.previewKind) return;
  if (openPreviewId.value === row.id) {
    closePreview();
    return;
  }
  previewTrigger = event?.currentTarget ?? null;
  openPreviewId.value = row.id;
}

/* --------------------------------------------------------------- watchers */
watch(() => task.value?.id, () => {
  const intent = consumeDetailIntent(task.value?.identifier);
  pendingFocus.value = intent?.focus ?? null;
  focusedEntry.value = "";
  activeTab.value = resolveDetailTab(intent?.tab, task.value?.status);
  cancelReopen();
  if (pendingFocus.value && board.drawerState === "open" && Date.now() - openedAt >= FOCUS_BEAT_MS) {
    nextTick(settleFocus);
  }
  cancelSendBack();
  busyAttachment.value = "";
  syncCardOpen();
}, { immediate: true });

watch(hasSessions, (present) => syncSessionsPresence(present));

watch(open, (isOpen) => {
  clearFocusTimer();
  if (!isOpen) {
    pendingFocus.value = null;
    focusedEntry.value = "";
    openedAt = 0;
    return;
  }
  openedAt = Date.now();
  focusTimer = window.setTimeout(() => {
    focusTimer = null;
    settleFocus();
  }, FOCUS_BEAT_MS);
});

watch(
  () => [open.value, task.value?.id ?? "", attachments.value.map((row) => row.id).join(",")],
  () => {
    if (!open.value) return closePreview();
    if (openPreviewId.value && !attachments.value.some((row) => row.id === openPreviewId.value)) closePreview();
  },
);

watch(readonly, (value) => {
  if (value) closePreview();
  else cancelReopen();
});

watch(
  () => [
    task.value?.assignee?.display_name ?? "",
    (task.value?.labels ?? []).join("\u0000"),
    task.value?.description ?? "",
  ],
  () => syncRemoteFields(),
);

watch(assigneeDraft, () => commitField(ASSIGNEE_FIELD, assigneeDraft.value));
watch(sendBackReason, () => { sendBackCommentSent.value = false; });
watch(labelDraft, () => commitLabels(), { deep: true });

onBeforeUnmount(() => {
  clearFocusTimer();
  resetSave();
  closePreview();
});
</script>

<template>
  <div class="fixed inset-0 z-40 bg-(--brand-scrim)" data-detail-overlay :data-state="board.drawerState" :hidden="!open" @click="closeDetail"></div>

  <aside
    ref="drawerEl"
    class="td-drawer"
    data-detail-drawer
    tabindex="-1"
    :data-identifier="identifier"
    :data-state="board.drawerState"
    role="dialog"
    aria-modal="true"
    aria-labelledby="td-detail-title"
    :aria-busy="loadingDetail ? 'true' : 'false'"
    :data-readonly="readonly && open ? 'true' : undefined"
  >
    <DetailHeader
      :loading-detail="loadingDetail"
      :open="open"
      :readonly="readonly"
      :task="task"
      :identifier="identifier"
      :title="title"
      :status-value="statusValue"
      :kind-value="kindValue"
      :is-evolution="isEvolution"
      :stall="stall"
      :stall-needs-human="stallNeedsHuman"
      :stall-reason-text="stallReasonText"
      :stall-duration="stallDuration"
      :stall-count="stallCount"
      :stall-hold-code="stallHoldCode"
      :stall-project-dir="stallProjectDir"
      :stall-paths="stallPaths"
      :stall-next-text="stallNextText"
      :stall-command="stallCommand"
      :reopen-open="reopenOpen"
      :tabs="tabs"
      :active-tab="activeTab"
      @close="closeDetail"
      @open-reopen="openReopen"
      @select-tab="selectTab"
      @copy-text="copyText"
    />

    <div v-if="loadingDetail" class="td-drawer-body" data-detail-skeleton="body" aria-hidden="true">
      <div class="flex flex-col gap-3 mt-5">
        <div v-for="n in 6" :key="n" class="td-skel-row">
          <span class="skeleton" style="height: 12px; width: 72px"></span>
          <span class="skeleton" style="height: 12px; width: 40%"></span>
        </div>
        <div class="flex flex-col gap-2 mt-2">
          <span class="skeleton" style="height: 12px; width: 90%"></span>
          <span class="skeleton" style="height: 12px; width: 78%"></span>
          <span class="skeleton" style="height: 12px; width: 56%"></span>
        </div>
        <div v-for="n in 2" :key="n" class="td-skel-row mt-2">
          <span class="skeleton" style="height: 18px; width: 18px; border-radius: 999px"></span>
          <span class="skeleton" style="height: 12px; width: 60%"></span>
        </div>
      </div>
    </div>

    <div v-else class="td-drawer-body">
      <span data-detail-save :data-save-state="saveState" hidden></span>
      <span class="td-save-error" data-detail-save-error :hidden="!saveError" role="alert" data-i18n="detail.saveError">{{ $t("detail.saveError") }}</span>

      <DetailDetailsTab
        :active="activeTab === 'details'"
        :task="task"
        :readonly="readonly"
        :save-state="saveState"
        :status-value="statusValue"
        :status-locked="statusLocked"
        :status-targets="statusTargets"
        v-model:status-menu-open="statusMenuOpen"
        :priority="priority"
        v-model:priority-menu-open="priorityMenuOpen"
        :is-container="isContainer"
        :assignee-name="assigneeName"
        :assignee-kind="assigneeKind"
        :assignee-badge="assigneeBadge"
        :claimed-by="claimedBy"
        v-model:assignee-draft="assigneeDraft"
        :can-edit-assignee="canEditAssignee"
        :people-options="peopleOptions"
        :reporter-name="reporterName"
        :created-stamp="createdStamp"
        :project-label="projectLabel"
        v-model:label-draft="labelDraft"
        :label-options="labelOptions"
        :is-evolution="isEvolution"
        :evolution-goal="evolutionGoal"
        :evolution-ledger="evolutionLedger"
        :evolution-criteria-text="evolutionCriteriaText"
        :evolution-progress="evolutionProgress"
        :show-subtask-progress="showSubtaskProgress"
        :subtask-progress="subtaskProgress"
        :description-mode="descriptionMode"
        :description-html="descriptionHtml"
        v-model:description-draft="descriptionDraft"
        :attachments="attachments"
        :busy-attachment="busyAttachment"
        @toggle-status-menu="toggleStatusMenu"
        @toggle-priority-menu="togglePriorityMenu"
        @close-prop-menus="closePropMenus"
        @choose-status="chooseStatus"
        @choose-priority="choosePriority"
        @commit-assignee="commitAssignee"
        @start-description-edit="startDescriptionEdit"
        @save-description="saveDescription"
        @cancel-description-edit="cancelDescriptionEdit"
        @upload-files="uploadFiles"
        @toggle-preview="togglePreview"
        @download-attachment="downloadAttachment"
        @remove-attachment="removeAttachmentRow"
      />

      <DetailRelationsTab
        :active="activeTab === 'relations'"
        :readonly="readonly"
        :relations-empty="relationsEmpty"
        :has-hierarchy-relations="hasHierarchyRelations"
        :review-of-row="reviewOfRow"
        :parent-row="parentRow"
        :child-groups="childGroups"
        :child-count="childCount"
        :depends-rows="dependsRows"
        v-model:depends-add-draft="dependsAddDraft"
        :depends-add-options="dependsAddOptions"
        :blocks-rows="blocksRows"
        :reviewed-by-rows="reviewedByRows"
        :related-rows="relatedRows"
        @add-depends="addDependsRow"
        @remove-depends="removeDependsRow"
      />

      <DetailActivityTab
        :active="activeTab === 'activity'"
        :status-value="statusValue"
        v-model:comment-draft="commentDraft"
        :comment-busy="commentBusy"
        :comment-rows="commentRows"
        :activity-rows="activityRows"
        v-model:focused-entry="focusedEntry"
        @submit-comment="submitComment"
      />

      <DetailReportsTab
        :active="activeTab === 'reports'"
        :report-rows="reportRows"
        v-model:focused-entry="focusedEntry"
      />

      <DetailAcceptanceTab
        :active="activeTab === 'acceptance'"
        :delivery-summary="deliverySummary"
        :review-rounds="reviewRounds"
        :acceptance-not-ready="acceptanceNotReady"
        :acceptance-waiting="acceptanceWaiting"
        :acceptance-display-rows="acceptanceDisplayRows"
        @accept-card="acceptCard"
        @open-send-back="openSendBack"
      />

      <DetailLeftoversTab
        :active="activeTab === 'leftovers'"
        :leftover-rows="leftoverRows"
      />

      <DetailSessionsTab
        :active="activeTab === 'sessions'"
        :has-sessions="hasSessions"
        :session-trail="sessionTrail"
        :active-run="activeRun"
        :supplement-groups="supplementGroups"
        v-model:steer-draft="steerDraft"
        :steer-busy="steerBusy"
        :steer-error="steerError"
        :is-agent="isAgent"
        :platform="platform"
        @copy-text="copyText"
        @submit-steer="submitSteer"
      />
    </div>

    <div data-detail-templates hidden>
      <div data-detail-for="*">
        <div data-slot="description"></div>
        <div data-slot="relations"></div>
        <div data-slot="agent-session"></div>
        <div data-slot="attachments"></div>
        <div data-slot="comments"></div>
        <div data-slot="activity"></div>
      </div>
    </div>
  </aside>

  <!-- Audited reopen sub-dialog (terminal cards only, rendered via `UiModal`
       outside `.td-drawer` so its fixed scrim sits above the drawer's transform). -->
  <UiModal
    v-if="reopenOpen && readonly"
    :open="true"
    :title="$t('drawer.reopen')"
    :aria-label="$t('drawer.reopen')"
    width="min(480px, 100%)"
    :z-index="70"
    :close-disabled="reopenBusy"
    :panel-attrs="{ 'data-detail-reopen-panel': '' }"
    @close="cancelReopen"
  >
    <div class="flex flex-col gap-2">
      <label class="td-prop-label" for="td-reopen-reason">{{ $t("drawer.reopenReason") }}</label>
      <textarea
        id="td-reopen-reason"
        ref="reopenInput"
        v-model="reopenReason"
        class="td-textarea w-full"
        data-detail-reopen-reason
        :aria-invalid="reopenReason.trim().length > 0 && !reopenReady ? 'true' : 'false'"
      ></textarea>
      <p v-if="reopenReason.trim().length > 0 && !reopenReady" class="m-0 text-xs text-(--brand-danger)">
        {{ $t("drawer.reopenTooShort") }}
      </p>
    </div>
    <template #footer>
      <button
        type="button"
        class="btn btn-sm btn-ghost"
        data-detail-reopen-cancel
        :disabled="reopenBusy"
        @click="cancelReopen"
      >{{ $t("drawer.reopenCancel") }}</button>
      <button
        type="button"
        class="btn btn-primary btn-sm"
        data-detail-reopen-confirm
        :disabled="!reopenReady || reopenBusy"
        @click="confirmReopen"
      >{{ $t("drawer.reopenConfirm") }}</button>
    </template>
  </UiModal>

  <!-- Send-back-for-rework sub-dialog (acceptance-waiting cards only, rendered
       via `UiModal` outside `.td-drawer`). The note is written before the move. -->
  <UiModal
    v-if="sendBackOpen && acceptanceWaiting"
    :open="true"
    :title="$t('drawer.sendBack')"
    :aria-label="$t('drawer.sendBack')"
    width="min(480px, 100%)"
    :z-index="70"
    :close-disabled="sendBackBusy"
    :panel-attrs="{ 'data-detail-send-back-panel': '' }"
    @close="cancelSendBack"
  >
    <div class="flex flex-col gap-2">
      <label class="td-prop-label" for="td-dv-send-back-note">{{ $t("drawer.sendBackReason") }}</label>
      <textarea
        id="td-dv-send-back-note"
        ref="sendBackInput"
        v-model="sendBackReason"
        class="td-textarea w-full"
        data-detail-send-back-note
        :aria-invalid="sendBackReason.length > 0 && !sendBackReady ? 'true' : 'false'"
      ></textarea>
    </div>
    <template #footer>
      <button
        type="button"
        class="btn btn-sm btn-ghost"
        data-detail-send-back-cancel
        :disabled="sendBackBusy"
        @click="cancelSendBack"
      >{{ $t("modal.cancel") }}</button>
      <button
        type="button"
        class="btn btn-primary btn-sm"
        data-detail-send-back-confirm
        :disabled="!sendBackReady || sendBackBusy"
        @click="confirmSendBack"
      >{{ $t("drawer.sendBackConfirm") }}</button>
    </template>
  </UiModal>

  <DetailAttachmentPreview :row="previewRow" @close="closePreview" />
</template>
