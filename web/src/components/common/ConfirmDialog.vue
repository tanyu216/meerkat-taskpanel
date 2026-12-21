<script setup>
/**
 * The one confirmation dialog (TP-0125 · B12/B11 geometry).
 *
 * Always in the document and toggled by `hidden`, so its single
 * `[data-confirm-dialog]` holds whether open or closed — the same shape the
 * create dialogs use. It is opened by `askConfirm` and closed by
 * `dismissConfirm` / a completed `acceptConfirm`; the shell owns the Escape
 * branch, and the dialog itself owns focus (dismiss first, the safe choice).
 *
 * The overlay reuses the create dialogs' scrim token and panel edge, so the
 * destructive prompt reads as the same layer as the rest of the app.
 */
import { nextTick, ref, watch } from "vue";

import { acceptConfirm, confirm, dismissConfirm } from "../../stores/confirm.js";
import UiModal from "../ui/UiModal.vue";

const dismissButton = ref(null);

watch(
  () => confirm.open,
  (open) => {
    if (open) nextTick(() => dismissButton.value?.focus());
  },
);

/**
 * The dialog's own accept press. The gated write's failure is rethrown by
 * `acceptConfirm` for its caller's surface (`moveTask`'s toast, the drawer's
 * error panel); the dialog only has to prevent it becoming an unhandled
 * rejection after the dialog has closed.
 */
async function onAccept() {
  try {
    await acceptConfirm();
  } catch {
    // The write's owner rendered the refusal; the dialog's job is done.
  }
}
</script>

<template>
  <UiModal
    :open="confirm.open"
    :title="confirm.titleKey ? $t(confirm.titleKey) : ''"
    :title-attrs="{ 'data-confirm-title': '' }"
    :aria-label="confirm.titleKey ? $t(confirm.titleKey) : ''"
    width="min(440px, 100%)"
    :z-index="75"
    :closable="false"
    :close-disabled="confirm.busy"
    :scrim-attrs="{ 'data-confirm-dialog': '' }"
    :panel-attrs="{ 'data-confirm-panel': '' }"
    @close="dismissConfirm()"
  >
    <p class="m-0 text-[13px] text-(--brand-text-2)" data-confirm-body>
      {{ confirm.bodyKey ? $t(confirm.bodyKey) : "" }}
    </p>
    <template #footer>
      <button
        ref="dismissButton"
        type="button"
        class="btn btn-ghost btn-sm"
        data-confirm-dismiss
        :disabled="confirm.busy"
        @click="dismissConfirm()"
      >
        {{ $t(confirm.dismissKey || "confirm.keep") }}
      </button>
      <button
        type="button"
        class="btn btn-error btn-sm"
        data-confirm-accept
        :disabled="confirm.busy"
        @click="onAccept"
      >
        {{ confirm.actionKey ? $t(confirm.actionKey) : "" }}
      </button>
    </template>
  </UiModal>
</template>
