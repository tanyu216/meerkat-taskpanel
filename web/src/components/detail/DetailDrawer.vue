<script setup>
/**
 * B09 · Task detail drawer — thin DOM/template shell over `stores/detail.js`.
 *
 * All DOM-free projections (card metadata, permissions, relations, evolution /
 * subtask progress, reports/acceptance/leftovers, session trail, dynamic tabs)
 * and the auto-save/form mutation state machine live in `stores/detail.js`.
 * This component owns only DOM focus/scroll, clipboard copy, file picker /
 * attachment preview blob URLs, and Vue watchers connecting them.
 */
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from "vue";

import {
  board,
  closeDetail,
  consumeDetailIntent,
  uploadAttachment,
} from "../../stores/board.js";
import {
  createDetailStore,
  evolutionStatusKey,
  initial,
  PRIORITY_MENU,
  STATUS_MENU,
} from "../../stores/detail.js";
import { ERROR_CODE } from "../../lib/board-enums.js";
import { resolveDetailTab } from "../../lib/activity-feed.js";
import { isReviewEvaluation } from "../../lib/evolution.js";
import { renderMarkdown } from "../../lib/markdown.js";
import { errorTextKey } from "../../i18n/messages.mjs";
import { api, ApiError } from "../../services/api.js";
import { llmRouting, loadLlmRouting } from "../../stores/llm-routing.js";
import { pushToast } from "../../stores/ui.js";
import { t, unit } from "../../i18n/index.js";
import { useFloatingMenu } from "../../composables/useFloatingMenu.js";

import ComboField from "../combo/ComboField.vue";
import MarkdownEditor from "../create/MarkdownEditor.vue";
import UiModal from "../ui/UiModal.vue";
import MarkdownBlock from "./MarkdownBlock.vue";

const {
  commentDraft,
  commentBusy,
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
  detail,
  task,
  open,
  loadingDetail,
  identifier,
  title,
  status,
  statusValue,
  priority,
  assigneeName,
  reporterName,
  createdStamp,
  isAgent,
  assigneeKind,
  assigneeBadge,
  platform,
  projectLabel,
  comments,
  stall,
  stallReasonText,
  stallPaths,
  stallNextText,
  attachments,
  readonly,
  canEditAssignee,
  statusTargets,
  statusLocked,
  reopenReady,
  activityRows,
  commentRows,
  sessions,
  hasSessions,
  tabs,
  sessionTrail,
  reports,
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
const statusComboEl = ref(null);
const priorityComboEl = ref(null);
const { ariaExpanded: statusMenuExpanded } = useFloatingMenu({
  open: statusMenuOpen,
  containerRef: statusComboEl,
});
const { ariaExpanded: priorityMenuExpanded } = useFloatingMenu({
  open: priorityMenuOpen,
  containerRef: priorityComboEl,
});
const reopenInput = ref(null);
const sendBackInput = ref(null);
const fileInput = ref(null);
const busyAttachment = ref("");
const openPreviewId = ref("");
const previewState = ref("idle");
const previewUrl = ref("");
const previewHtml = ref("");
const previewDialog = ref(null);
let previewTrigger = null;
let previewToken = 0;

const previewRow = computed(() => attachments.value.find((row) => row.id === openPreviewId.value) ?? null);
const drawerEl = ref(null);

/* --------------------------------------------------- tab focus & clipboard */
const pendingFocus = ref(null);
const focusedEntry = ref("");
const isEntryFocused = (kind, id) => focusedEntry.value === `${kind}:${id}`;
const FOCUS_BEAT_MS = 200;
let focusTimer = null;
let openedAt = 0;
const tabEls = new Map();
function setTabRef(name, el) {
  if (el) tabEls.set(name, el);
  else tabEls.delete(name);
}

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

function onTabKeydown(event) {
  const visible = tabs.value.filter((tab) => tab.visible).map((tab) => tab.name);
  const index = visible.indexOf(activeTab.value);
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

function chooseFiles() {
  if (readonly.value) return;
  fileInput.value?.click();
}

async function onFiles(event) {
  const files = [...(event.target?.files ?? [])];
  event.target.value = "";
  for (const file of files) await runCommit(() => uploadAttachment(file));
}

async function fetchAttachmentBlob(row) {
  const response = await fetch(api.attachmentContentUrl(row.id));
  if (!response.ok) throw new ApiError({ code: ERROR_CODE.NOT_FOUND, http: response.status });
  return response.blob();
}

async function downloadAttachment(row) {
  if (!row?.id) return;
  busyAttachment.value = row.id;
  try {
    const blob = await fetchAttachmentBlob(row);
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

function releasePreview() {
  if (previewUrl.value) URL.revokeObjectURL(previewUrl.value);
  previewUrl.value = "";
  previewHtml.value = "";
  previewState.value = "idle";
}

function closePreview() {
  const trigger = previewTrigger;
  previewTrigger = null;
  openPreviewId.value = "";
  previewToken += 1;
  releasePreview();
  if (trigger && trigger.isConnected) nextTick(() => trigger.focus());
}

async function togglePreview(row, event) {
  if (readonly.value || !row?.id || !row.previewKind) return;
  if (openPreviewId.value === row.id) {
    closePreview();
    return;
  }
  previewTrigger = event?.currentTarget ?? null;
  openPreviewId.value = row.id;
  previewToken += 1;
  const token = previewToken;
  releasePreview();
  previewState.value = "loading";
  await nextTick();
  previewDialog.value?.querySelector("[data-attachment-preview-close]")?.focus();
  try {
    const blob = await fetchAttachmentBlob(row);
    if (token !== previewToken) return;
    if (row.previewKind === "markdown") previewHtml.value = renderMarkdown(await blob.text());
    else previewUrl.value = URL.createObjectURL(blob);
    if (token === previewToken) previewState.value = "ready";
  } catch {
    if (token === previewToken) previewState.value = "error";
  }
}

function onPreviewKeydown(event) {
  if (event.key !== "Escape" || !openPreviewId.value) return;
  event.preventDefault();
  event.stopPropagation();
  closePreview();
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

watch(assigneeDraft, () => commitField("assignee", assigneeDraft.value));
watch(sendBackReason, () => { sendBackCommentSent.value = false; });
watch(labelDraft, () => commitLabels(), { deep: true });

onMounted(() => document.addEventListener("keydown", onPreviewKeydown, true));
onBeforeUnmount(() => {
  clearFocusTimer();
  resetSave();
  document.removeEventListener("keydown", onPreviewKeydown, true);
  closePreview();
});
</script>

<template>
  <!-- R8 ① — the veil is the shared scrim token, not its own alpha: the create
       dialogs wear it too, so every veil in the app deepens together in the dark
       (`design/fidelity-r8.md` §2.1). Its **light** appearance is byte-identical
       to what `bg-neutral` + `opacity-32` composited to. -->
  <!-- R14 D06/A22 — the veil sits at **z 40**, one rung *under* the drawer's 50:
       the pair the prototype states (`.td-scrim` / `.td-drawer`). It is also the
       half of the state pair that keeps a `hidden` attribute. -->
  <div class="fixed inset-0 z-40 bg-(--brand-scrim)" data-detail-overlay :data-state="board.drawerState" :hidden="!open" @click="closeDetail"></div>

  <!-- R14 §2.1 / §8 U4 — the drawer carries **no `hidden`**: `data-state` is the
       one state source (closed | open | closing) and the closed face is the
       prototype's own `translateX(100%)` + `visibility: hidden` pair, stated in
       `.td-drawer` (app.css). `aria-hidden` is gone with it — the prototype
       never had it, and the section is what "off screen" already means there.
       The scrim keeps `hidden`: that half of the pair *is* the contract's. -->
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
          class="td-iconbtn ml-auto"
          data-detail-close
          :aria-label="$t('drawer.close')"
          @click="closeDetail"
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
           the close pushed to its inline end (`ml-auto`). It used to be the
           header's third line, *below* the title: the prototype puts it in the
           top row, level with the identifier, and behind an `svg.td-icon` ✕
           rather than a text glyph. -->
      <div class="flex items-center gap-2">
        <!-- R8 ③ / R12 — the `title` and the drawer root's `data-identifier`
             carry the full value, and since R12 so does the text itself: the head
             shows the identifier **verbatim** (`design/fidelity-r12.md` §2.1),
             which is why it wears `.td-id-full` beside `.td-id` — the variant
             lifts the `9ch` width cap that would otherwise re-clip a long id
             (§2.2). The root's attribute is still the one thing that may be read
             back to resolve the task: the rendered text is a display value, and
             its being the whole id now is a coincidence of this round, not a
             licence to parse it (R8 §2.3, restated in R12 §2.1). -->
        <span class="td-mono text-xs text-(--brand-text-3) td-id td-id-full" data-detail-identifier :title="identifier">{{ identifier }}</span>
        <!-- TP-0260's live-session marker, in its second seat: the board card's
             foot states a running conversation, and the reader who opens that
             card reads the same fact in the head ahead of every other badge,
             so a card that is being worked on says so first. Same badge, same
             classes (`td-card-live` + the ripple on its dot), same
             accessibility shape. Gated on the **derived** `live_session` field
             — a claim or a heartbeat is not a running conversation — and the
             field is patched into the open drawer by the same
             `session_registered` / `session_closed` refresh that moves the
             board's badge, so the two can never disagree. -->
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
        <!-- TP-0392 — the stall watchdog's short marker. It sits beside the
             live badge for the same reason that one sits first: the reader who
             opens the card should learn its state from the head. `task.stall`
             is the wire's projection of the loop's marker; a card that is
             making progress carries `null` and neither this badge nor the
             notice below renders. -->
        <span
          v-if="stall"
          class="badge badge-sm td-chip td-stall-chip"
          data-detail-stall-badge
          role="status"
          :aria-label="$t('drawer.stall.badge')"
        >
          <span data-detail-stall-badge-label>{{ $t("drawer.stall.badge") }}</span>
        </span>
        <!-- The status chip is a dot **and** a word (B09/§2.4: colour is never
             the only signal). daisyUI's `badge-sm` owns the box, `td-chip` the
             brand's metrics, `td-chip-status` the 6px dot. -->
        <span class="badge badge-sm td-chip td-chip-status" data-detail-status-chip :data-status="statusValue">
          <span class="td-status-dot" aria-hidden="true"></span>
          <span data-detail-status-chip-label>{{ $t(`status.${statusValue}`) }}</span>
        </span>
        <!-- TP-0075 ① / TP-0234 — what the card *is*, on the identifier/status
             row. The badge reads the stored kind: Task, Epic, Review (ADR 0014
             — a review card is `kind='review'`; the `review_of` marker stays
             its identity) or Evolution (ADR 0027's container). Every kind says
             its word, the board card's own rule (TP-0259): the drawer head is
             where a reader confirms what they opened, and omitting the default
             word makes an ordinary card read as if its kind were unknown. The
             word is the catalogue's, so the marker is never colour-only. -->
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
        <!-- E-2 (T-20261014-212017-3) — a terminal card's drawer is read-only:
             the root states it, this badge says so, and every field control
             below is disabled. Reopen is the one audited exception: a terminal
             card's only writable action, kept out of the generic move menu
             because it must carry a reason. It sits before the close button so
             the R7/R14 head geometry (the close's right edge and centre line)
             is untouched. TP-0259 — it wears daisyUI's compact `btn btn-sm`
             rather than the kind badge's class list: a word that acts is a
             button, and `btn-sm`'s 32px height is the close button's own, so
             the head row does not move. -->
        <span class="badge badge-sm td-chip" data-detail-readonly :hidden="!(readonly && open)">{{ $t("drawer.readonly") }}</span>
        <button
          type="button"
          class="btn btn-sm"
          data-detail-reopen
          :hidden="!(readonly && open)"
          :aria-expanded="reopenOpen ? 'true' : 'false'"
          @click="openReopen"
        >{{ $t("drawer.reopen") }}</button>
        <!-- I-1 (T-20261014-154730) — the button **is** the design's `.td-iconbtn`,
             the same class the column header's `+` (F4) and the topbar filters
             toggle (F10) already wear. The design's `32×32` (§3) is that box, so
             the only honest way to state it is to wear it: the four utilities this
             carried (`ml-auto shrink-0 border-0 bg-transparent
             text-(--brand-text-3) cursor-pointer`) described a 16×16 box with no
             edge and the wrong ink, which is what the visual leg measured
             (`T-20261014-150729`, impl `16×16` vs proto `32×32`).
             `.td-iconbtn` is unlayered in `app.css`, so it outranks the `ml-auto`
             utility it still needs for the row-end push. -->
        <button
          type="button"
          class="td-iconbtn ml-auto"
          data-detail-close
          :aria-label="$t('drawer.close')"
          @click="closeDetail"
        >
          <svg class="td-icon size-4" viewBox="0 0 24 24" aria-hidden="true" focusable="false">
            <path d="M6 6l12 12M18 6 6 18" />
          </svg>
        </button>
      </div>
      <!-- R14 D20 — `aria-labelledby` on the root needs a seat to point at: the
           id lands on this `<h2>`, exactly as `design/prototype/index.html`
           carries it. The 16px/600 face is the prototype's own measured one
           (R14 §3): Tailwind's `text-lg` is 18px here, so the value is stated.

           I-1 (T-20261014-154730) — the *leading* is stated for the same reason
           and had been left to inherit: the design's `--text-lg` is the pair
           `16px / 1.35` (`design/prototype/tw.css` §:root), and `text-lg`
           applies both, so the prototype's head reads 16px on a 21.6px line.
           Stating only the size left the title on the body's `1.5` — 24px — and
           that 2.41px is the whole of the head's remaining disagreement once the
           close button is the design's 32×32 box (measured: prototype head
           78.59 vs implementation 81). `--leading-title` is this layer's name
           for the design's 1.35, so the pair is whole again with no new value. -->
      <h2 id="td-detail-title" class="text-[16px] leading-(--leading-title) font-semibold" data-detail-title>{{ title }}</h2>
      <!-- TP-0075 ⑥ — the tabs move out of the scrolling body into the head,
           directly under the title, so they stay visible while the body scrolls.
           `td-drawer-head-tabs` withdraws the head's bottom padding; the head's
           own border is the strip's divider (the strip no longer draws one). -->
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

    <div v-if="loadingDetail" class="td-drawer-body" data-detail-skeleton="body" aria-hidden="true">
      <!-- Six property rows, a description and two comments — the page the real
           branch will draw, at the same metrics. (The six tab pills moved into
           the skeleton head with the strip itself, TP-0075.) -->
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
      <!-- R10 ② — the drawer's save state, one region for all three editable
           fields. `data-save-state` is the source of truth (`idle` ships, as the
           resting state) and the alert below is its only visible half: hidden
           unless the state is `error`, written in the same act so the attribute
           and the block can never disagree (contract R5). The carrier is an
           attribute, not a message — see `design/fidelity-r10.md` §2.2. -->
      <span data-detail-save :data-save-state="saveState" hidden></span>
      <span class="td-save-error" data-detail-save-error :hidden="!saveError" role="alert" data-i18n="detail.saveError">{{ $t("detail.saveError") }}</span>

      <!-- v4 — the drawer's tab shell lives in the head (TP-0075 ⑥). The panels
           stay in the DOM (`hidden`, not `v-if`): the contract counts hooks while
           the drawer is closed. Sessions is hidden by data (`hasSessions`), not
           by assignee kind. -->
      <div class="td-dv-panel" role="tabpanel" id="td-dv-panel-details" data-detail-panel="details" aria-labelledby="td-dv-tab-details" tabindex="0" :hidden="activeTab !== 'details'">

      <!-- TP-0392 — the watchdog's full notice: why the card is not moving,
           which paths are in the way and what the next step is. Product
           language, never a git transcript: the loop writes the record, the
           wire carries it, and a card that recovers loses it on the next read.
           The next action is the loop's own sentence (it names the paths), so
           it is rendered verbatim; the reason label is the translated
           vocabulary word. -->
      <div v-if="stall" class="td-stall" data-detail-stall role="status">
        <p class="td-stall-reason" data-detail-stall-reason>{{ stallReasonText }}</p>
        <p v-if="stallPaths.length > 0" class="td-stall-paths" data-detail-stall-paths>
          {{ $t("drawer.stall.paths") }}:
          <code v-for="(path, index) in stallPaths" :key="`${index}:${path}`">{{ path }}</code>
        </p>
        <p v-if="stallNextText" class="td-stall-next" data-detail-stall-next>{{ stallNextText }}</p>
      </div>

      <section class="td-section">
        <h3 class="td-section-title" data-i18n="drawer.properties">{{ $t("drawer.properties") }}</h3>
        <!-- The property grid is the prototype's plain two-column `<div>` grid
             (`[data-detail-props]` is a `<div>` there), not a definition list: the
             rows pair a label with a *control* — buttons and comboboxes — which is
             not what `<dt>/<dd>` describe. The grid's own box (the 96px label
             track, the 4px row rhythm and the **absent** column gap) is
             `.td-props` in `app.css`, where the prototype states it (R14 D23). -->
        <div class="td-props" data-detail-props>
          <span class="td-prop-label" data-i18n="prop.status">{{ $t("prop.status") }}</span>
          <!-- R14 D26 — the three single-choice properties are **controls**, not
               text: the prototype's row is a `<button class="td-prop-value">`
               that opens a menu. The dot, the label and the disclosure caret are
               its three children (A16/A17).

               T-20261014-212017-3 — the button is now **in place editable**: the
               row is the prototype's `.td-combo.td-prop-combo` wrapper and the
               menu its `ul.menu`, so choosing a status is a move, not a
               navigation. `data-status` stays on the option buttons (it is what
               the existing `[data-status=…]` colour rules key on) and
               `data-status-value` carries the value the control writes back. -->
          <div ref="statusComboEl" class="td-combo td-prop-combo" data-detail-status-combo data-detail-save-field="status">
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
              @click="toggleStatusMenu"
              @blur="closePropMenus"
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
                  @mousedown.prevent="chooseStatus(value)"
                >
                  <span class="status td-status-dot" aria-hidden="true"></span>
                  <span :data-i18n="`status.${value}`">{{ $t(`status.${value}`) }}</span>
                </button>
              </li>
            </ul>
          </div>

          <span class="td-prop-label" data-i18n="prop.priority">{{ $t("prop.priority") }}</span>
          <!-- Priority takes the same dropdown. Unlike status, the priority
               colour rides on the `.td-pri` wrapper inside each row rather than
               on the row itself, so the row's label text keeps the ink colour and
               only the glyph is tinted — the shape the trigger button already
               uses (T-20261014-212017-3 §4.1). -->
          <div ref="priorityComboEl" class="td-combo td-prop-combo" data-detail-priority-combo data-detail-save-field="priority">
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
              @click="togglePriorityMenu"
              @blur="closePropMenus"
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
                  @mousedown.prevent="choosePriority(value)"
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

          <!-- TP-0234 — a container (`epic`, `evolution`) is never claimable, so
               the Assignee row is not a property it has. The label and the value
               carry the row hook and leave together: the property grid is a flat
               two-column grid, and a half-row would strand its label. -->
          <span class="td-prop-label" data-i18n="prop.assignee" data-detail-assignee-row :hidden="isContainer">{{ $t("prop.assignee") }}</span>
          <!-- R14 D26/B13 — the assignee is a combo: the value box carries
               `data-assignee-kind`, and its avatar carries it too (A19), so the
               dashed agent ring resolves on both. The platform badge is the row's
               own `[data-agent-platform]` seat.

               TP-0075 round 2 — the window closes when work starts: past
               `backlog`/`todo` the control is disabled (its box still shows the
               name, as the terminal drawer's controls do) and `commitField`
               refuses the same write. -->
          <div class="td-prop-value" data-detail-assignee data-detail-assignee-row data-detail-save-field="assignee" :data-assignee-kind="assigneeKind" :hidden="isContainer">
            <span class="avatar"><span class="td-avatar" data-detail-assignee-avatar :data-assignee-kind="assigneeKind">{{ initial(assigneeName) }}</span></span>
            <ComboField
              v-model="assigneeDraft"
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
              @blur="(value) => commitField('assignee', value)"
            />
            <span v-if="assigneeBadge" class="badge badge-xs td-agent-badge" data-detail-assignee-platform :data-agent-platform="assigneeBadge.platform ?? undefined">{{ assigneeBadge.platform ?? $t("card.agentUnrecorded") }}</span>
          </div>

          <span class="td-prop-label" data-i18n="prop.reporter">{{ $t("prop.reporter") }}</span>
          <!-- TP-0075 round 2 — the reporter is decided at creation, so the
               drawer shows it and nothing else: name and avatar, no box and no
               menu. The create dialog keeps the editable control (B22). -->
          <div class="td-prop-value" data-detail-reporter>
            <span class="avatar"><span class="td-avatar" data-detail-reporter-avatar>{{ initial(reporterName) }}</span></span>
            <span data-detail-reporter-label>{{ reporterName }}</span>
          </div>

          <!-- TP-0407 — the card's created stamp, read-only and directly after
               the reporter. The wire value is ISO UTC; the visible text is the
               reader's local `YYYY-MM-DD HH:mm` (`lib/time.js#absoluteStamp`,
               the drawer's one absolute stamp), and `<time datetime>` keeps the
               wire's own ISO. The whole row — label and value — is conditional:
               a stamp that is missing or will not parse must not render an
               `Invalid Date` or strand half of a two-column row. -->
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

          <!-- 0031/0038 — the card's acceptance mode. Read-only: the mode is
               resolved at creation and changed through the audited
               `--acceptance-mode` override, not by a drawer edit. -->
          <span class="td-prop-label" data-i18n="review.label">{{ $t("review.label") }}</span>
          <span class="td-prop-value" data-detail-acceptance-mode :data-acceptance-mode="task?.acceptance_mode ?? 'auto'">
            {{ $t(`review.mode.${task?.acceptance_mode ?? 'auto'}`) }}
          </span>

          <span class="td-prop-label" data-i18n="prop.labels">{{ $t("prop.labels") }}</span>
          <!-- R14 B16/D27 — the labels row's **root** is the value box itself
               (`.td-prop-value.td-prop-combo`): the row's 28px measure and its
               6px gutters belong to the row, not to a wrapper inside it. -->
          <div class="td-prop-value td-prop-combo" data-detail-labels data-detail-save-field="labels">
            <ComboField
              v-model="labelDraft"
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

          <!-- TP-0075 ④ — the internal UUID and the row's version counter are
               gone from the reader's face. The human identifier in the head is
               the card's identity; `version` stays a wire field (the optimistic
               lock the drawer sends), not a property row. The catalogue keeps
               `prop.id` / `prop.version` / `toast.copied` (it is byte-locked to
               the prototype), they simply have no consumer here. -->
        </div>
      </section>

      <!-- TP-0234 — the evolution brief and its progress. It is the card's
           *definition* (Details), not another record, which is why it is a
           section here rather than a seventh tab. The whole section is card
           data: it hides for every card without an evolution slot, because an
           ordinary task has no goal or round budget. TP-0368 moved the frozen
           criteria (the item list) to the Acceptance tab. The ruling of
           2026-11-21 then removed the checkpoint/increment facts and the whole
           Budget block (safety cap and freeze attribution): the card face states
           them in one line, and the round line already carries `max_rounds` as
           its denominator, so repeating them here said one number three ways.
           This section keeps only what the face cannot state — the goal, the
           criteria ledger's met/total and the progress meter. The numbers are
           read from the card's own frozen fields and this round's verdict — the
           review report when it exists, else the latest delivery report
           (TP-0352) — so no counter is invented here. -->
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
                <!-- TP-0352 — the verdict source and each half's count ride the
                     one hook: a review-backed ledger states its source, and a
                     disagreement states both numbers in the copy above. -->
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
              <!-- The meter's fill is the criteria ratio; `max` is never 0 (the
                   single writer rule the prototype states for its bar). -->
              <progress
                class="td-evo-meter"
                data-evo-meter
                :value="evolutionProgress.met"
                :max="evolutionProgress.total || 1"
                aria-hidden="true"
              ></progress>
            </div>

            <!-- TP-0368 — the frozen criteria are not listed here. They are the
                 evolution's item list and live once, in the Acceptance tab,
                 with their evaluation method and met-round. This section answers
                 how far the round got; that tab answers which items got there. -->

            <!-- Earlier increments are not stated here. They are subtask cards
                 like the current one, so they live in the Relations tab's
                 Children group, grouped by round and drawn with the same
                 identifier/title/stage row (see `childGroups`). -->
          </template>
        </div>
      </section>

      <!-- B09 — a card with subtasks states how far they got, in the Evolution
           section's own shape: the `done / total` line above the shared thin
           meter (`card.subtasks`, the same sentence the board card uses). The
           section renders on data, never on kind, so an epic and a plain parent
           task state it the same way; an evolution container keeps its own
           round/criteria block above, and a childless card draws nothing. -->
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
          <!-- T-20261014-212017-3 §4.2 — the pencil turns the rendered markdown
               into the B23 editor in place. The section's `data-detail-description-mode`
               is the one switch and the stylesheet holds both readings, so the
               two faces can never both be showing. -->
          <button
            type="button"
            class="td-iconbtn"
            data-detail-description-edit
            :aria-label="$t('drawer.editDescription')"
            :title="$t('drawer.editDescription')"
            :disabled="readonly"
            :aria-disabled="readonly ? 'true' : undefined"
            @click="startDescriptionEdit"
          >
            <svg class="td-icon size-4" viewBox="0 0 24 24" aria-hidden="true" focusable="false">
              <path d="M4 20h4l10-10-4-4L4 16z" />
              <path d="M14 6l4 4" />
            </svg>
          </button>
        </div>
        <!-- A13 — the hook rides the **content container** (`div.td-gfm`), whose
             parent is the `section`; the empty state is a plain `span` inside it,
             which is the shape the prototype's `fill()` injects (A21/D49).

             The `v-html` half is one of the board's rendering sinks (the prose
             bodies — comments, report conclusions, acceptance notes and
             leftovers — go through `MarkdownBlock.vue`) and it is the
             prototype's own vendored renderer: `lib/markdown.js` escapes its
             input before it emits anything (`MarkdownLite.escape`) and falls back
             to escaped plain text when the renderer is absent, so a description
             can never inject markup the board did not write. The stored text is
             opaque to the server on purpose (T-20261014-212017-2 §①), which makes
             this the only boundary that matters for it. -->
        <div v-if="descriptionHtml" class="td-gfm" data-detail-description v-html="descriptionHtml"></div>
        <div v-else class="td-gfm" data-detail-description>
          <span class="text-xs text-(--brand-text-3)" data-i18n="description.none">{{ $t("description.none") }}</span>
        </div>

        <MarkdownEditor v-model="descriptionDraft" :source-hooks="[]" :hidden="descriptionMode !== 'edit'">
          <div class="td-desc-actions">
            <button
              type="button"
              class="btn btn-xs"
              data-detail-description-save
              :aria-busy="saveState === 'saving' ? 'true' : undefined"
              :disabled="saveState === 'saving'"
              @click="saveDescription"
            >
              {{ $t("drawer.save") }}
            </button>
            <button type="button" class="btn btn-outline btn-xs" data-detail-description-cancel @click="cancelDescriptionEdit">
              {{ $t("modal.cancel") }}
            </button>
          </div>
        </MarkdownEditor>
      </section>

      <section class="td-section" data-detail-attachments-section data-detail-save-field="attachments">
        <div class="td-section-head">
          <h3 class="td-section-title" data-i18n="drawer.attachments">{{ $t("drawer.attachments") }}</h3>
          <!-- T-20261014-212017-3 §4.3 — the section's own upload control. The
               file input is the browser's picker and is never shown: it is
               reached through the button, so it is `.sr-only` and out of the tab
               order, exactly as the prototype states it. -->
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
        <!-- The prototype's rows: a file icon, the name, its size, and now the
             row's own two affordances. `[data-attachment-row]` and its two hooks
             are the implementation's own test hooks and stay exactly where they
             are (R14 §8 U1(a)); the download/remove pair is the prototype's
             (`[data-attachment-download]` / `[data-attachment-remove]`).
             `attachments.none` is the state of a task that has no attachments —
             never the state of a drawer with no task in it.

             A row whose stored type the drawer can render opens its preview in
             place (`[data-attachment-open]` → `[data-attachment-preview]`); the
             three hooks are implementation-only and registered in the contract's
             auxiliary table, because the prototype has no preview arithmetic. -->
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
                  class="td-iconbtn"
                  data-attachment-open
                  aria-haspopup="dialog"
                  :aria-controls="file.id ? `td-attachment-preview-${file.id}` : undefined"
                  :aria-label="$t('attachment.previewOpen')"
                  :title="$t('attachment.previewOpen')"
                  :disabled="readonly"
                  :aria-disabled="readonly ? 'true' : undefined"
                  @click="togglePreview(file, $event)"
                >
                  <svg class="td-icon size-4" viewBox="0 0 24 24" aria-hidden="true" focusable="false">
                    <path d="M2 12s3.6-6.5 10-6.5S22 12 22 12s-3.6 6.5-10 6.5S2 12 2 12Z" />
                    <circle cx="12" cy="12" r="3" />
                  </svg>
                </button>
                <button
                  type="button"
                  class="td-iconbtn"
                  data-attachment-download
                  :aria-label="$t('drawer.attachDownload')"
                  :title="$t('drawer.attachDownload')"
                  :aria-busy="busyAttachment === file.id ? 'true' : undefined"
                  :disabled="readonly"
                  :aria-disabled="readonly ? 'true' : undefined"
                  @click="downloadAttachment(file)"
                >
                  <svg class="td-icon size-4" viewBox="0 0 24 24" aria-hidden="true" focusable="false">
                    <path d="M12 4v11M7 11l5 5 5-5M5 20h14" />
                  </svg>
                </button>
                <button
                  type="button"
                  class="td-iconbtn"
                  data-attachment-remove
                  :aria-label="$t('drawer.attachRemove')"
                  :title="$t('drawer.attachRemove')"
                  :disabled="readonly"
                  :aria-disabled="readonly ? 'true' : undefined"
                  @click="removeAttachmentRow(file)"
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

      </div><!-- /Details panel -->

      <!-- The Relations tab — the groups the Details panel used to end on.
           It is the implementation's own tab (`design/BLOCKS.md` §B09
           supplement): the groups are structural reads across the card tree,
           and a reader wants them without scrolling past the description. -->
      <div class="td-dv-panel" role="tabpanel" id="td-dv-panel-relations" data-detail-panel="relations" aria-labelledby="td-dv-tab-relations" tabindex="0" :hidden="activeTab !== 'relations'">

      <section class="td-section" data-dv-tab-block="relations">
        <h3 class="td-section-title" data-i18n="drawer.relations">{{ $t("drawer.relations") }}</h3>
        <!-- TP-0075 ②③ — explicit groups, one card row each (identifier +
             title). Parent and Related read the card's own edges; Children is
             the card's whole recursive descendant tree, served by the relations
             route (`relations.descendants`), so a grandchild is a row without
             paging the browser roster; Depends on is the card's `blocked_by`
             rows plus an add-only box, whose row ✕ is the delete; Blocks
             (TP-0388) is the `blocks` rows — the cards this one holds up — and
             is read-only, since the edge is added and removed from the
             prerequisite side. Reviewed by (TP-0390) is the Acceptance tab's
             review list: the review cards pointed *at* this card, read from the
             one projection and in its round order. **Every group is
             data-driven**: it renders when its read has rows, never because of
             the card's kind — an evolution's increment is a descendant list
             exactly like an epic's children. The group
             hooks are stable: `[data-rel-group]` names the containers, each row
             carries `-value` (the identifier) and `-title`. -->
        <div class="td-rel" data-detail-relations>
          <!-- The area's own empty state: no parent, no descendant, no
               dependency, no downstream card, no related edge, no audited
               card and no reviewing card. The Depends group still renders below
               because it owns the add box — this span describes what the card
               has, not what the section draws. -->
          <span v-if="relationsEmpty" class="td-rel-empty" data-i18n="relations.none">{{ $t("relations.none") }}</span>

          <!-- Category 1 · Hierarchy & Ownership: what this card audits
               (review-of), its parent, and its descendants (children). -->
          <div v-if="hasHierarchyRelations" class="td-rel-category" data-rel-category="hierarchy">
            <!-- TP-0339 — what this review audits. -->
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

            <!-- The presence of the read decides the group, not the kind: an epic,
                 an evolution and any future container render their descendants the
                 same way. Rows inside each list are sorted by action priority
                 (active/blocked first, terminal last) then natural identifier. -->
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

          <!-- Category 2 · Execution Dependencies: prerequisites (Depends on,
               always present because it owns the add box) and downstream cards
               this one holds up (Blocks). -->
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
                    class="td-chip-remove td-rel-remove"
                    data-detail-depends-remove
                    :aria-label="$t('combo.clear')"
                    :title="$t('combo.clear')"
                    :disabled="readonly"
                    :aria-disabled="readonly ? 'true' : undefined"
                    @click="removeDependsRow(row)"
                  >
                    <svg class="td-icon td-icon-sm" viewBox="0 0 24 24" aria-hidden="true" focusable="false">
                      <path d="M6 6l12 12M18 6 6 18" />
                    </svg>
                  </button>
                </li>
              </ul>
              <ComboField
                v-model="dependsAddDraft"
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
                @update:model-value="addDependsRow"
              />
            </div>

            <!-- TP-0388 — what this card holds up: the other end of the Depends
                 edge, read off the route's `blocks` half (source = this card). -->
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

          <!-- Category 3 · Review: review cards auditing this card, newest round
               first (TP-0390). Placed after hierarchy and dependencies because
               the Acceptance tab already owns the primary review view. -->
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

          <!-- Category 4 · Loose links: related edges sorted by identifier. -->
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

      </div><!-- /Relations panel -->

      <div class="td-dv-panel" role="tabpanel" id="td-dv-panel-activity" data-detail-panel="activity" aria-labelledby="td-dv-tab-activity" tabindex="0" :hidden="activeTab !== 'activity'">

      <section class="td-section">
        <h3 class="td-section-title" data-i18n="drawer.comments">{{ $t("drawer.comments") }}</h3>
        <div data-detail-comments>
          <!-- The composer sits above the list: the comments are newest-first, so
               the newest answer and the box that writes the next one stay together.
               R14 D47 — the form is four pieces: the visually-hidden label (the
               prototype's `.td-sr`, whose `for` names the field), the field, the
               hint, and the submit button on the hint's line. -->
          <form class="mt-2" data-comment-form @submit.prevent="submitComment">
            <label class="td-sr" for="td-comment-input" data-i18n="drawer.comment">{{ $t("drawer.comment") }}</label>
            <textarea id="td-comment-input" class="td-textarea" data-comment-input v-model="commentDraft" :placeholder="$t('drawer.commentPlaceholder')"></textarea>
            <div class="mt-2 flex items-center justify-between">
              <!-- On an awaiting card the same submit is the answer, so the
                   consequence is stated where the human is about to act. -->
              <span v-if="statusValue === 'awaiting'" class="text-[11px] text-(--brand-text-3)" data-i18n="drawer.commentHintAwaiting">{{ $t("drawer.commentHintAwaiting") }}</span>
              <span v-else class="text-[11px] text-(--brand-text-3)" data-i18n="drawer.commentHint">{{ $t("drawer.commentHint") }}</span>
              <button type="submit" class="btn btn-primary btn-sm" data-comment-submit :disabled="commentBusy">{{ $t("drawer.submit") }}</button>
            </div>
          </form>

          <!-- R14 D39/D40/D41 — avatar, meta line (author + kin + stamp) and the
               pre-lined body; a decision comment is quoted by `.td-comment-decision`
               and its kin is the chip the prototype gives it. -->
          <article
            v-for="row in commentRows"
            :key="row.id"
            class="td-comment"
            :class="{ 'td-comment-decision': row.decision }"
            :data-detail-comment-id="row.id"
            :data-detail-focus="isEntryFocused('comment', row.id) ? '' : undefined"
            tabindex="-1"
            @focus="focusedEntry = `comment:${row.id}`"
            @blur="focusedEntry = ''"
          >
            <span class="avatar"><span class="td-avatar" :data-assignee-kind="row.agent ? 'agent' : undefined">{{ row.initials }}</span></span>
            <div>
              <div class="td-comment-meta">
                <span class="font-medium text-(--brand-text)" :class="{ 'td-mono': row.agent }">{{ row.name }}</span>
                <span v-if="row.decision" class="badge badge-sm td-chip" data-i18n="comment.decision">{{ $t("comment.decision") }}</span>
                <span v-else :data-i18n="`comment.${row.label}`">{{ $t(`comment.${row.label}`) }}</span>
                <span v-if="row.stamp" class="td-mono" :title="row.stamp.absolute" :data-i18n="`${row.stamp.key}`">{{ $t(row.stamp.key, row.stamp.arg) }}</span>
              </div>
              <MarkdownBlock class="td-comment-body" :source="row.body" />
            </div>
          </article>
        </div>
      </section>

      <section class="td-section">
        <h3 class="td-section-title" data-i18n="drawer.activity">{{ $t("drawer.activity") }}</h3>
        <!-- Each row is actor · sentence · relative time. The sentence is a
             catalogue key where the prototype names the event, the prototype's
             mono `status: from → to` line for a move, and the event's own name
             otherwise. The timestamp's `title` carries the absolute stamp.
             R14 D46 — the row wears `.td-activity`, the drawer's own short family;
             B26's view rows keep `.td-activity-*`/`.td-activity-view` to
             themselves, which is why the actor here is the prototype's plain
             `font-medium` span (mono for an agent) and not `.td-activity-actor`. -->
        <div data-detail-activity>
          <div v-for="row in activityRows" :key="row.id" class="td-activity" data-activity-row>
            <span class="font-medium" :class="{ 'td-mono': row.agent }" data-activity-actor>{{ row.actor }}</span>
            <span v-if="row.line.sentence" :data-i18n="`activity.${row.line.sentence}`">{{ $t(`activity.${row.line.sentence}`) }}</span>
            <span v-else class="td-mono">{{ row.line.text }}</span>
            <span v-if="row.stamp" class="td-activity-ts" data-activity-ts :title="row.stamp.absolute">{{ $t(row.stamp.key, row.stamp.arg) }}</span>
          </div>
        </div>
      </section>

      </div><!-- /Activity panel -->

      <div class="td-dv-panel" role="tabpanel" id="td-dv-panel-reports" data-detail-panel="reports" aria-labelledby="td-dv-tab-reports" tabindex="0" :hidden="activeTab !== 'reports'">
        <section class="td-section" data-dv-tab-block="reports">
          <h3 class="td-section-title" data-i18n="drawer.tab.reports">{{ $t("drawer.tab.reports") }}</h3>
          <div class="td-dv-reports">
            <article
              v-for="row in reportRows"
              :key="row.id"
              class="td-dv-report"
              :data-dv-round="row.round"
              :data-dv-report-id="row.id"
              :data-detail-focus="isEntryFocused('report', row.id) ? '' : undefined"
              tabindex="-1"
              @focus="focusedEntry = `report:${row.id}`"
              @blur="focusedEntry = ''"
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

      <div class="td-dv-panel" role="tabpanel" id="td-dv-panel-acceptance" data-detail-panel="acceptance" aria-labelledby="td-dv-tab-acceptance" tabindex="0" :hidden="activeTab !== 'acceptance'">
        <section class="td-section" data-dv-tab-block="acceptance">
          <h3 class="td-section-title" data-i18n="drawer.tab.acceptance">{{ $t("drawer.tab.acceptance") }}</h3>
          <!-- M6 — the delivery the reader is judging, **above** its criteria:
               the round, who reported it and what it concluded. It is the
               latest report's own header, so a person arriving to accept does
               not have to leave the tab to find out what they are accepting.
               A card with no report has no delivery and renders nothing. -->
          <div v-if="deliverySummary" class="td-dv-report mb-3" data-detail-acceptance-summary>
            <div class="td-dv-report-head">
              <span class="td-dv-kind" data-i18n="drawer.acceptance.summary">{{ $t("drawer.acceptance.summary") }}</span>
              <span v-if="deliverySummary.round !== null" class="badge badge-sm td-chip td-dv-round" data-detail-acceptance-round>{{ $t("drawer.report.round", deliverySummary.round) }}</span>
              <span class="td-dv-author td-mono" data-detail-acceptance-author>{{ $t("drawer.acceptance.author", deliverySummary.author) }}</span>
            </div>
            <MarkdownBlock v-if="deliverySummary.conclusion" class="td-dv-conclusion" data-detail-acceptance-conclusion :source="deliverySummary.conclusion" />
          </div>
          <!-- ADR 0014 — the reviews that audited this card, oldest round first.
               Read-only: the review card is the loop's record of the round, and
               the panel is here so a reader judging a delivery can see which
               rounds have already run. No review card survives a reopen, so a
               round with no row is a round that was never reviewed. -->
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
                <!-- The review card named the way the board names a card —
                     identifier then title — and its status in the head's own
                     chip (`badge badge-sm td-chip td-chip-status`: the same
                     class set the drawer head and the list row carry, so a
                     review's status reads exactly like the task's). The title
                     takes the row's slack and truncates; the full value stays
                     on its `title`. -->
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
          <!-- The act the card's own `acceptance_mode` assigns to the human,
               promoted to where the criteria are. The generic status menu in
               Details stays; this is the same write, made visible. Gated on the
               board's own `acceptance_ready` (TP-0242), so no card is offered an
               act the server would refuse — and a card whose round is not
               finished says so instead of silently losing its controls. -->
          <p v-if="acceptanceNotReady" class="td-dv-empty" data-detail-acceptance-blocked>
            {{ $t("drawer.acceptance.notReady") }}
          </p>
          <div v-if="acceptanceWaiting" class="flex gap-2 mb-3" data-detail-acceptance-actions>
            <button type="button" class="btn btn-primary btn-sm" data-detail-accept @click="acceptCard">{{ $t("drawer.accept") }}</button>
            <button type="button" class="btn btn-sm" data-detail-send-back @click="openSendBack">{{ $t("drawer.sendBack") }}</button>
          </div>
          <!-- TP-0368 — the evolution's frozen criteria are its item list and
               live here, once: each row carries the ledger's mark, the evaluation
               method it can prove and the round that answered it. The baseline
               entries that are not criteria follow as ordinary acceptance rows.
               Every other card renders its baseline/verdict join unchanged. -->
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
              <!-- P3 (TP-0231) owns `command`: until the Web can store one, the
                   ledger states only the evaluation form it can prove. -->
              <span
                v-if="row.criterion && isReviewEvaluation(row.evaluation)"
                class="badge badge-xs td-chip td-chip-muted"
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

      <div class="td-dv-panel" role="tabpanel" id="td-dv-panel-leftovers" data-detail-panel="leftovers" aria-labelledby="td-dv-tab-leftovers" tabindex="0" :hidden="activeTab !== 'leftovers'">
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

      <div class="td-dv-panel" role="tabpanel" id="td-dv-panel-sessions" data-detail-panel="sessions" aria-labelledby="td-dv-tab-sessions" tabindex="0" :hidden="activeTab !== 'sessions'">
        <section class="td-section" data-detail-agent-session :hidden="!hasSessions">
          <h3 class="td-section-title" data-i18n="drawer.session">{{ $t("drawer.session") }}</h3>
          <div data-detail-agent-session-body>
            <!-- The trail: running first, then newest-first. The first row
                 carries B16's platform seat; historical rows name their own
                 owner kind in a plain badge. -->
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
              <!-- TP-0500 — the workspace the loop recorded for this row: the
                   directory and the lane branch it is checked out on, both from
                   `meta` (the browser never runs git). Each line renders only
                   when its value was recorded, and the block disappears
                   entirely when neither was — no `—`, no empty placeholder. -->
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
              <!-- TP-0416 · TP-0417 · TP-0418 · B16 — the telemetry strip. A
                   four-row definition list (Model / Tokens / Time / Skills)
                   after the session id; a row with no telemetry has no strip at
                   all (no empty skeleton). A missing reading is `—` with the
                   reason on `title`, never a `0`; the model is the runtime's LLM
                   (a set, primary + `+N`), never the harness; the token row is
                   each runtime's own counters, never a scalar total. -->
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
                <!-- TP-0417 · P2 / TP-0418 · P3 — the Tokens row. The four
                     counters are never collapsed into a total: the row shows
                     input · output · cache read, and the exact four counters
                     (cache write included) plus `token_source` ride the
                     `title`. TP-0483 removed the cost estimate from display
                     while collection and the wire keep `cost_usd`. An unknown
                     renders `—`, a real `0` renders `0`. -->
                <div class="td-st-row">
                  <dt class="td-st-label" data-i18n="drawer.session.tokens">{{ $t("drawer.session.tokens") }}</dt>
                  <dd class="td-st-value td-st-mono" data-session-tokens :title="row.telemetry.tokens?.title ?? undefined">
                    <template v-if="row.telemetry.tokens">
                      <template v-for="(segment, index) in row.telemetry.tokens.segments" :key="segment.key">
                        <span v-if="index > 0" class="td-st-sep">·</span>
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
                      <template v-for="(segment, index) in row.telemetry.duration.segments" :key="segment.key">
                        <span v-if="index > 0" class="td-st-sep">·</span>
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
              <!-- The one sentence the session registered for. No i18n key: this
                   is the session's own data, not a label the board owns. -->
              <p v-if="row.goal" class="mt-2 text-xs text-(--brand-text-2)" data-session-goal>{{ row.goal }}</p>
              <!-- The resume command (Session tab): the runtime's own id, in the
                   runtime's own spelling, ready to paste into a terminal. The
                   board still cannot resume anything — the command does, on the
                   human's machine. -->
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
                <!-- A live session has one writer by contract. Resuming it in
                     place from a terminal is not fatal (no runtime kills the
                     other process), but the two would share the transcript and
                     the worktree, so the row says so where the command is. -->
                <p v-if="row.resume && row.running" class="mt-1 text-xs text-(--color-warning)" data-session-resume-live>
                  {{ $t("drawer.session.resumeRunning") }}
                </p>
              </div>
            </div>
            <!-- The contract's B16 hooks must exist at rest even when the card
                 has no session rows; the section is hidden in that case. -->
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
    </div>

    <!-- The contract's inert slot templates: the hooks survive the framework,
         the multiplicity does not. One template holds one slot per SLOT value.

         R14 §8 U1(b) — `[data-detail-slot-source]` was the one hook of the three
         self-invented families with no backing in either contract test, and the
         implementation has no consumer for it: the prototype's `app.js` builds
         that transient wrapper while copying a `<template>` into the drawer, and
         a component-based drawer renders its sections directly. It is **removed**
         here (with its `AUXILIARY_HOOKS` record), which is the ruling's first
         branch; the six `[data-slot]` containers below are what the contract
         actually counts (A5/A26). -->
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

  <!-- B09 · the attachment preview dialog. **Teleported to `<body>`** on purpose:
       `.td-drawer` carries a `transform`, which makes it the containing block for
       a `position: fixed` descendant — inside the drawer the dialog would cover
       the drawer's own box, not the viewport. Escaping the drawer also keeps the
       dialog out of the drawer's scroll container and above it in paint order. -->
  <Teleport to="body">
    <div
      v-if="previewRow"
      ref="previewDialog"
      :id="`td-attachment-preview-${previewRow.id}`"
      class="td-preview"
      data-attachment-preview
      :data-attachment-preview-kind="previewRow.previewKind"
      role="dialog"
      aria-modal="true"
      :aria-label="`${$t('attachment.preview')} — ${previewRow.name}`"
    >
      <header class="td-preview-head">
        <span class="td-preview-name" data-attachment-preview-name>{{ previewRow.name }}</span>
        <button
          type="button"
          class="td-iconbtn"
          data-attachment-preview-close
          :aria-label="$t('attachment.previewClose')"
          :title="$t('attachment.previewClose')"
          @click="closePreview"
        >
          <svg class="td-icon size-4" viewBox="0 0 24 24" aria-hidden="true" focusable="false">
            <path d="M6 6l12 12M18 6 6 18" />
          </svg>
        </button>
      </header>
      <div class="td-preview-body">
        <span
          v-if="previewState === 'loading'"
          class="td-preview-status"
          data-attachment-preview-loading
          >{{ $t("attachment.previewLoading") }}</span
        >
        <span
          v-else-if="previewState === 'error'"
          class="td-preview-status"
          data-attachment-preview-error
          >{{ $t("attachment.previewError") }}</span
        >
        <img
          v-else-if="previewRow.previewKind === 'image' && previewUrl"
          :src="previewUrl"
          :alt="previewRow.name"
        />
        <video
          v-else-if="previewRow.previewKind === 'video' && previewUrl"
          :src="previewUrl"
          controls
          preload="metadata"
        ></video>
        <iframe
          v-else-if="previewRow.previewKind === 'pdf' && previewUrl"
          :src="previewUrl"
          :title="previewRow.name"
        ></iframe>
        <div v-else-if="previewRow.previewKind === 'markdown'" class="td-gfm td-preview-md" v-html="previewHtml"></div>
      </div>
    </div>
  </Teleport>
</template>
