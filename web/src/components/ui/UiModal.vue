<script>
/**
 * Module-level modal stack so Escape always dismisses only the topmost open
 * `UiModal` (highest `zIndex`, LIFO tie-break) without leaking down to
 * underlying dialogs or the detail drawer.
 */
const openModalStack = [];
let modalSeq = 0;

function onGlobalModalKeydown(event) {
  if (event.key !== "Escape" || event.defaultPrevented || openModalStack.length === 0) return;
  let top = openModalStack[0];
  for (let i = 1; i < openModalStack.length; i += 1) {
    const entry = openModalStack[i];
    if (entry.zIndex > top.zIndex || (entry.zIndex === top.zIndex && entry.seq > top.seq)) {
      top = entry;
    }
  }
  if (!top) return;
  event.preventDefault();
  event.stopPropagation();
  top.close();
}

function registerOpenModal(entry) {
  const existing = openModalStack.findIndex((item) => item.id === entry.id);
  if (existing !== -1) {
    openModalStack[existing].zIndex = entry.zIndex;
    return;
  }
  const wasEmpty = openModalStack.length === 0;
  openModalStack.push({ ...entry, seq: ++modalSeq });
  if (wasEmpty && typeof document !== "undefined") {
    document.addEventListener("keydown", onGlobalModalKeydown);
  }
}

function unregisterOpenModal(id) {
  const index = openModalStack.findIndex((item) => item.id === id);
  if (index === -1) return;
  openModalStack.splice(index, 1);
  if (openModalStack.length === 0 && typeof document !== "undefined") {
    document.removeEventListener("keydown", onGlobalModalKeydown);
  }
}
</script>

<script setup>
/**
 * Unified modal shell primitive (`UiModal`, TP-0781).
 *
 * Encapsulates the shared scrim veil (`--brand-scrim`), dark-mode border edge
 * (`.td-modal-panel`), header bar with canonical `.td-iconbtn` + `<svg class="td-icon">`
 * close button, Escape & backdrop-click dismissal, configurable `z-index` and
 * width, and transparent forwarding of business `data-*` contract hooks.
 *
 * Supports two presentation modes:
 *   * Standard scrim-wrapper (`centered: false`, default) — used by
 *     `ConfirmDialog`, `CreateProjectModal`, `CreateTaskModal`, and
 *     `DetailDrawer` reopen / send-back sub-dialogs.
 *   * Centered transition (`centered: true`) — renders the sibling scrim +
 *     fixed `translate(-50%, -50%)` panel with 180ms `data-state` transition,
 *     close-button auto-focus and opener focus restoration (B19 `AccessPanel`).
 */
import { computed, nextTick, onBeforeUnmount, ref, watch } from "vue";

const props = defineProps({
  open: { type: Boolean, default: false },
  title: { type: String, default: "" },
  titleId: { type: String, default: "" },
  titleClass: { type: [String, Array, Object], default: "" },
  titleAttrs: { type: Object, default: () => ({}) },
  ariaLabel: { type: String, default: "" },
  width: { type: String, default: "min(480px, 100%)" },
  zIndex: { type: Number, default: 70 },
  centered: { type: Boolean, default: false },
  closable: { type: Boolean, default: true },
  closeDisabled: { type: Boolean, default: false },
  closeLabel: { type: String, default: "" },
  closeAttrs: { type: Object, default: () => ({}) },
  closeButtonClass: { type: [String, Array, Object], default: "" },
  closeOnScrim: { type: Boolean, default: true },
  closeOnEsc: { type: Boolean, default: true },
  autoFocusClose: { type: Boolean, default: false },
  returnFocusSelector: { type: String, default: "" },
  asForm: { type: Boolean, default: false },
  formAttrs: { type: Object, default: () => ({}) },
  scrimClass: { type: [String, Array, Object], default: "" },
  scrimAttrs: { type: Object, default: () => ({}) },
  panelClass: { type: [String, Array, Object], default: "" },
  panelAttrs: { type: Object, default: () => ({}) },
  headerClass: { type: [String, Array, Object], default: "" },
  bodyClass: { type: [String, Array, Object], default: "" },
  footerClass: { type: [String, Array, Object], default: "" },
});

const emit = defineEmits(["close", "submit"]);

const modalId = Symbol("ui-modal");
const closeButtonEl = ref(null);

/* ---- centered transition state (B19 AccessPanel 180ms scale/opacity) ---- */
const rendered = ref(props.centered ? props.open : false);
const isShown = ref(props.centered && props.open);
let closeTimer = null;
let focusTimer = null;
let rafId = null;

function clearTimers() {
  clearTimeout(closeTimer);
  clearTimeout(focusTimer);
  if (rafId !== null && typeof cancelAnimationFrame === "function") {
    cancelAnimationFrame(rafId);
  }
  closeTimer = null;
  focusTimer = null;
  rafId = null;
}

function requestClose() {
  if (props.closeDisabled) return;
  emit("close");
}

function onScrimClick() {
  if (!props.closeOnScrim) return;
  requestClose();
}

function onSubmit(event) {
  emit("submit", event);
}

const standardPanelStyle = computed(() => (props.width ? { width: props.width } : {}));
const centeredPanelStyle = computed(() => ({
  zIndex: props.zIndex + 5,
  ...(props.width ? { width: props.width } : {}),
}));

watch(
  () => [props.open, props.closeOnEsc, props.zIndex],
  ([isOpen, escEnabled, z]) => {
    if (isOpen && escEnabled) {
      registerOpenModal({ id: modalId, zIndex: z, close: requestClose });
    } else {
      unregisterOpenModal(modalId);
    }
  },
  { immediate: true },
);

watch(
  () => props.open,
  async (isOpen) => {
    if (!props.centered) return;
    clearTimers();
    if (isOpen) {
      rendered.value = true;
      await nextTick();
      if (!props.open) return;
      rafId = requestAnimationFrame(() => {
        rafId = null;
        if (!props.open) return;
        isShown.value = true;
        if (props.autoFocusClose) {
          focusTimer = setTimeout(() => {
            if (isShown.value) closeButtonEl.value?.focus();
          }, 200);
        }
      });
    } else {
      isShown.value = false;
      if (props.returnFocusSelector && typeof document !== "undefined") {
        document.querySelector(props.returnFocusSelector)?.focus();
      }
      closeTimer = setTimeout(() => {
        rendered.value = false;
      }, 180);
    }
  },
);

onBeforeUnmount(() => {
  clearTimers();
  unregisterOpenModal(modalId);
});
</script>

<template>
  <template v-if="centered">
    <div
      class="td-modal-backdrop fixed inset-0"
      :class="scrimClass"
      :style="{ zIndex }"
      :data-state="isShown ? 'open' : 'closed'"
      :hidden="!rendered"
      v-bind="scrimAttrs"
      @click="onScrimClick"
    ></div>

    <section
      class="td-modal-panel td-modal-panel-centered"
      :class="panelClass"
      :style="centeredPanelStyle"
      :data-state="isShown ? 'open' : 'closed'"
      :aria-hidden="isShown ? 'false' : 'true'"
      :hidden="!rendered"
      role="dialog"
      aria-modal="true"
      :aria-label="titleId ? undefined : ariaLabel || title || undefined"
      :aria-labelledby="titleId || undefined"
      v-bind="panelAttrs"
    >
      <header :class="headerClass || 'flex items-center justify-between px-4 py-3 border-b border-b-(--brand-border)'">
        <slot name="title">
          <h2 :id="titleId || undefined" :class="titleClass" v-bind="titleAttrs">{{ title }}</h2>
        </slot>
        <button
          v-if="closable"
          ref="closeButtonEl"
          type="button"
          class="btn btn-ghost btn-square td-iconbtn tooltip tooltip-left"
          :class="closeButtonClass"
          :aria-label="closeLabel || $t('modal.close')"
          :data-tip="closeLabel || $t('modal.close')"
          :disabled="closeDisabled"
          v-bind="closeAttrs"
          @click="requestClose"
        >
          <svg class="td-icon" viewBox="0 0 24 24" aria-hidden="true" focusable="false">
            <path d="M6 6l12 12M18 6 6 18" />
          </svg>
        </button>
      </header>

      <div :class="bodyClass || 'p-4'">
        <slot />
      </div>

      <footer v-if="$slots.footer" :class="footerClass || 'flex justify-end gap-2 px-4 py-3 border-t border-t-(--brand-border)'">
        <slot name="footer" />
      </footer>
    </section>
  </template>

  <div
    v-else
    class="td-modal-scrim fixed inset-0 flex items-start justify-center overflow-y-auto bg-(--brand-scrim)"
    :class="scrimClass || 'p-6'"
    :style="{ zIndex }"
    :hidden="!open"
    role="dialog"
    aria-modal="true"
    :aria-label="titleId ? undefined : ariaLabel || title || undefined"
    :aria-labelledby="titleId || undefined"
    v-bind="scrimAttrs"
    @click.self="onScrimClick"
  >
    <div
      class="td-modal-panel border border-(--brand-border) rounded-lg bg-(--brand-surface) [box-shadow:var(--shadow-pop)]"
      :class="panelClass"
      :style="standardPanelStyle"
      v-bind="panelAttrs"
    >
      <form v-if="asForm" v-bind="formAttrs" @submit.prevent="onSubmit">
        <header :class="headerClass || 'flex items-center justify-between px-4 py-3 border-b border-b-(--brand-border)'">
          <slot name="title">
            <h2 :id="titleId || undefined" :class="titleClass" v-bind="titleAttrs">{{ title }}</h2>
          </slot>
          <button
            v-if="closable"
            ref="closeButtonEl"
            type="button"
            class="btn btn-ghost btn-square td-iconbtn tooltip tooltip-left"
            :class="closeButtonClass"
            data-modal-close
            :aria-label="closeLabel || $t('modal.close')"
            :data-tip="closeLabel || $t('modal.close')"
            :disabled="closeDisabled"
            v-bind="closeAttrs"
            @click="requestClose"
          >
            <svg class="td-icon" viewBox="0 0 24 24" aria-hidden="true" focusable="false">
              <path d="M6 6l12 12M18 6 6 18" />
            </svg>
          </button>
        </header>

        <div :class="bodyClass || 'p-4'">
          <slot />
        </div>

        <footer v-if="$slots.footer" :class="footerClass || 'flex justify-end gap-2 px-4 py-3 border-t border-t-(--brand-border)'">
          <slot name="footer" />
        </footer>
      </form>

      <template v-else>
        <header :class="headerClass || 'flex items-center justify-between px-4 py-3 border-b border-b-(--brand-border)'">
          <slot name="title">
            <h2 :id="titleId || undefined" :class="titleClass" v-bind="titleAttrs">{{ title }}</h2>
          </slot>
          <button
            v-if="closable"
            ref="closeButtonEl"
            type="button"
            class="btn btn-ghost btn-square td-iconbtn tooltip tooltip-left"
            :class="closeButtonClass"
            data-modal-close
            :aria-label="closeLabel || $t('modal.close')"
            :data-tip="closeLabel || $t('modal.close')"
            :disabled="closeDisabled"
            v-bind="closeAttrs"
            @click="requestClose"
          >
            <svg class="td-icon" viewBox="0 0 24 24" aria-hidden="true" focusable="false">
              <path d="M6 6l12 12M18 6 6 18" />
            </svg>
          </button>
        </header>

        <div :class="bodyClass || 'p-4'">
          <slot />
        </div>

        <footer v-if="$slots.footer" :class="footerClass || 'flex justify-end gap-2 px-4 py-3 border-t border-t-(--brand-border)'">
          <slot name="footer" />
        </footer>
      </template>
    </div>
  </div>
</template>
