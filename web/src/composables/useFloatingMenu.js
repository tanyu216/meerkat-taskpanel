/**
 * Shared floating-menu interaction composable (TP-0781).
 *
 * Unifies open state, outside-click dismissal, Escape dismissal (with optional
 * propagation stopping so enclosing drawers/modals stay open), and
 * `aria-expanded` projection across `RoutingRulesPanel.vue`, `ComboField.vue`,
 * and `DetailDrawer.vue`.
 *
 * Supports two shapes:
 *   1. Single-instance boolean menu (`containerRef` + internal or external
 *      `open` ref) — e.g. `ComboField.vue`, `DetailDrawer.vue` status/priority.
 *   2. Keyed multi-row menu (`insideSelector` or `activeKey` ref) — e.g.
 *      `RoutingRulesPanel.vue` per-rule model comboboxes.
 */
import { computed, getCurrentInstance, onBeforeUnmount, onMounted, ref } from "vue";

export function useFloatingMenu(options = {}) {
  const {
    open: externalOpen,
    activeKey: externalActiveKey,
    containerRef = null,
    insideSelector = "",
    keyed = false,
    stopEscapePropagation = true,
    onOpen = null,
    onClose = null,
    doc = typeof globalThis.document !== "undefined" ? globalThis.document : null,
  } = options;

  const isKeyed = Boolean(keyed || externalActiveKey !== undefined || insideSelector !== "");
  const activeKey = externalActiveKey ?? ref(null);
  const singleOpen = externalOpen ?? ref(false);

  const isOpen = computed(() => (isKeyed ? activeKey.value !== null : Boolean(singleOpen.value)));
  const ariaExpanded = computed(() => (isOpen.value ? "true" : "false"));

  function openMenu(key) {
    if (isKeyed) {
      activeKey.value = key ?? null;
    } else {
      singleOpen.value = true;
    }
    onOpen?.(key);
  }

  function closeMenu() {
    if (!isOpen.value) return;
    if (isKeyed) {
      activeKey.value = null;
    } else {
      singleOpen.value = false;
    }
    onClose?.();
  }

  function toggleMenu(key) {
    if (isKeyed) {
      if (activeKey.value === key) closeMenu();
      else openMenu(key);
      return;
    }
    if (singleOpen.value) closeMenu();
    else openMenu();
  }

  function isKeyOpen(key) {
    return isKeyed ? activeKey.value === key : Boolean(singleOpen.value);
  }

  function ariaExpandedFor(key, extraCondition = true) {
    return isKeyOpen(key) && Boolean(extraCondition) ? "true" : "false";
  }

  function isInside(target) {
    if (!target) return false;
    const container = containerRef?.value ?? null;
    if (container && typeof container.contains === "function" && container.contains(target)) {
      return true;
    }
    if (insideSelector && typeof target.closest === "function" && target.closest(insideSelector)) {
      return true;
    }
    return false;
  }

  function onDocumentClick(event) {
    if (!isOpen.value) return;
    if (!isInside(event?.target ?? null)) {
      closeMenu();
    }
  }

  function onDocumentKeydown(event) {
    if (event?.key !== "Escape" || event?.defaultPrevented || !isOpen.value) return;
    closeMenu();
    if (stopEscapePropagation) {
      event.preventDefault?.();
      event.stopPropagation?.();
    }
  }

  let attached = false;
  function attach() {
    if (attached || !doc) return;
    doc.addEventListener("click", onDocumentClick);
    doc.addEventListener("keydown", onDocumentKeydown, true);
    attached = true;
  }

  function dispose() {
    if (!attached || !doc) return;
    doc.removeEventListener("click", onDocumentClick);
    doc.removeEventListener("keydown", onDocumentKeydown, true);
    attached = false;
  }

  if (getCurrentInstance()) {
    onMounted(attach);
    onBeforeUnmount(dispose);
  } else {
    attach();
  }

  return {
    open: isKeyed ? isOpen : singleOpen,
    activeKey,
    isOpen,
    ariaExpanded,
    openMenu,
    closeMenu,
    toggleMenu,
    isKeyOpen,
    ariaExpandedFor,
    dispose,
  };
}
