<script setup>
/**
 * B09 · Attachment preview dialog — teleported to `<body>` so it sits above
 * `.td-drawer`'s transform containing block. Owns blob fetching, object-URL
 * revocation, markdown rendering, close-button focus, and Escape dismissal.
 */
import { nextTick, onBeforeUnmount, onMounted, ref, watch } from "vue";

import { renderMarkdown } from "../../lib/markdown.js";
import { api } from "../../services/api.js";

const props = defineProps({
  row: { type: Object, default: null },
});

const emit = defineEmits(["close"]);

const previewState = ref("idle");
const previewUrl = ref("");
const previewHtml = ref("");
const previewDialog = ref(null);
let previewToken = 0;

function releasePreview() {
  if (previewUrl.value) URL.revokeObjectURL(previewUrl.value);
  previewUrl.value = "";
  previewHtml.value = "";
  previewState.value = "idle";
}

function onPreviewKeydown(event) {
  if (event.key !== "Escape" || !props.row) return;
  event.preventDefault();
  event.stopPropagation();
  emit("close");
}

watch(
  () => props.row?.id ?? "",
  async () => {
    previewToken += 1;
    const token = previewToken;
    releasePreview();
    const row = props.row;
    if (!row?.id || !row.previewKind) return;
    previewState.value = "loading";
    await nextTick();
    if (token !== previewToken) return;
    previewDialog.value?.querySelector("[data-attachment-preview-close]")?.focus();
    try {
      const response = await fetch(api.attachmentContentUrl(row.id));
      if (!response.ok) {
        if (token === previewToken) previewState.value = "error";
        return;
      }
      const blob = await response.blob();
      if (token !== previewToken) return;
      if (row.previewKind === "markdown") previewHtml.value = renderMarkdown(await blob.text());
      else previewUrl.value = URL.createObjectURL(blob);
      if (token === previewToken) previewState.value = "ready";
    } catch {
      if (token === previewToken) previewState.value = "error";
    }
  },
  { immediate: true },
);

onMounted(() => document.addEventListener("keydown", onPreviewKeydown, true));
onBeforeUnmount(() => {
  previewToken += 1;
  document.removeEventListener("keydown", onPreviewKeydown, true);
  releasePreview();
});
</script>

<template>
  <!-- B09 · the attachment preview dialog. **Teleported to `<body>`** on purpose:
       `.td-drawer` carries a `transform`, which makes it the containing block for
       a `position: fixed` descendant — inside the drawer the dialog would cover
       the drawer's own box, not the viewport. Escaping the drawer also keeps the
       dialog out of the drawer's scroll container and above it in paint order. -->
  <Teleport to="body">
    <div
      v-if="row"
      ref="previewDialog"
      :id="`td-attachment-preview-${row.id}`"
      class="td-preview"
      data-attachment-preview
      :data-attachment-preview-kind="row.previewKind"
      role="dialog"
      aria-modal="true"
      :aria-label="`${$t('attachment.preview')} — ${row.name}`"
    >
      <header class="td-preview-head">
        <span class="td-preview-name" data-attachment-preview-name>{{ row.name }}</span>
        <button
          type="button"
          class="btn btn-ghost btn-square td-iconbtn tooltip tooltip-left"
          data-attachment-preview-close
          :aria-label="$t('attachment.previewClose')"
          :data-tip="$t('attachment.previewClose')"
          @click="emit('close')"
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
          v-else-if="row.previewKind === 'image' && previewUrl"
          :src="previewUrl"
          :alt="row.name"
        />
        <video
          v-else-if="row.previewKind === 'video' && previewUrl"
          :src="previewUrl"
          controls
          preload="metadata"
        ></video>
        <iframe
          v-else-if="row.previewKind === 'pdf' && previewUrl"
          :src="previewUrl"
          :title="row.name"
        ></iframe>
        <div v-else-if="row.previewKind === 'markdown'" class="td-gfm td-preview-md" v-html="previewHtml"></div>
      </div>
    </div>
  </Teleport>
</template>
