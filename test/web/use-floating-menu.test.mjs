/**
 * Unit tests for `web/src/composables/useFloatingMenu.js` (TP-0781).
 *
 * Uses the repo's `vue-loader.mjs` shim + a minimal fake DOM EventTarget so the
 * composable's open/close/toggle, outside-click dismissal, Escape dismissal
 * (with propagation stop), and `aria-expanded` projection run cleanly under
 * `node --test` without a browser.
 */

import assert from "node:assert/strict";
import { register } from "node:module";
import { describe, it } from "node:test";

register("./support/vue-loader.mjs", import.meta.url);

const { ref } = await import("vue");
const { useFloatingMenu } = await import("../../web/src/composables/useFloatingMenu.js");

function createFakeDocument() {
  const listeners = { click: [], keydown: [] };
  return {
    addEventListener(type, fn, opts) {
      listeners[type]?.push({ fn, capture: Boolean(opts === true || opts?.capture) });
    },
    removeEventListener(type, fn, opts) {
      const capture = Boolean(opts === true || opts?.capture);
      if (!listeners[type]) return;
      listeners[type] = listeners[type].filter((entry) => !(entry.fn === fn && entry.capture === capture));
    },
    dispatchClick(target) {
      const event = { target };
      for (const entry of [...listeners.click]) entry.fn(event);
      return event;
    },
    dispatchKeydown(key, { defaultPrevented = false } = {}) {
      let prevented = defaultPrevented;
      let stopped = false;
      const event = {
        key,
        get defaultPrevented() {
          return prevented;
        },
        get propagationStopped() {
          return stopped;
        },
        preventDefault() {
          prevented = true;
        },
        stopPropagation() {
          stopped = true;
        },
      };
      for (const entry of [...listeners.keydown]) entry.fn(event);
      return event;
    },
    listenerCount(type) {
      return listeners[type]?.length ?? 0;
    },
  };
}

describe("web/composables/useFloatingMenu — single-menu mode", () => {
  it("tracks open state, ariaExpanded, outside click dismissal, and Escape dismissal", () => {
    const doc = createFakeDocument();
    const insideNode = { id: "inside" };
    const outsideNode = { id: "outside" };
    const containerRef = ref({
      contains(node) {
        return node === insideNode;
      },
    });
    let closeCalls = 0;

    const menu = useFloatingMenu({
      containerRef,
      doc,
      onClose: () => {
        closeCalls += 1;
      },
    });

    assert.equal(menu.open.value, false);
    assert.equal(menu.ariaExpanded.value, "false");

    // Escape while closed does nothing and does not stop propagation.
    const idleEsc = doc.dispatchKeydown("Escape");
    assert.equal(idleEsc.defaultPrevented, false);
    assert.equal(idleEsc.propagationStopped, false);

    menu.openMenu();
    assert.equal(menu.open.value, true);
    assert.equal(menu.ariaExpanded.value, "true");

    // Click inside keeps the menu open.
    doc.dispatchClick(insideNode);
    assert.equal(menu.open.value, true);

    // Click outside closes the menu and invokes onClose.
    doc.dispatchClick(outsideNode);
    assert.equal(menu.open.value, false);
    assert.equal(menu.ariaExpanded.value, "false");
    assert.equal(closeCalls, 1);

    // Toggle opens, already-prevented Escape is skipped, normal Escape closes and stops propagation.
    menu.toggleMenu();
    assert.equal(menu.open.value, true);
    const preventedEsc = doc.dispatchKeydown("Escape", { defaultPrevented: true });
    assert.equal(menu.open.value, true);
    assert.equal(preventedEsc.propagationStopped, false);
    const activeEsc = doc.dispatchKeydown("Escape");
    assert.equal(menu.open.value, false);
    assert.equal(activeEsc.defaultPrevented, true);
    assert.equal(activeEsc.propagationStopped, true);
    assert.equal(closeCalls, 2);

    menu.dispose();
    assert.equal(doc.listenerCount("click"), 0);
    assert.equal(doc.listenerCount("keydown"), 0);
  });

  it("binds cleanly to an external open ref (DetailDrawer store integration)", () => {
    const doc = createFakeDocument();
    const externalOpen = ref(false);
    const containerRef = ref({ contains: () => false });

    const menu = useFloatingMenu({
      open: externalOpen,
      containerRef,
      doc,
    });

    externalOpen.value = true;
    assert.equal(menu.open.value, true);
    assert.equal(menu.ariaExpanded.value, "true");

    doc.dispatchClick({});
    assert.equal(externalOpen.value, false);
    assert.equal(menu.ariaExpanded.value, "false");

    menu.dispose();
  });
});

describe("web/composables/useFloatingMenu — keyed mode", () => {
  it("tracks activeKey, matches insideSelector, and projects ariaExpandedFor", () => {
    const doc = createFakeDocument();
    let closedCount = 0;
    const menu = useFloatingMenu({
      insideSelector: "[data-routing-model-combo]",
      doc,
      onClose: () => {
        closedCount += 1;
      },
    });

    assert.equal(menu.activeKey.value, null);
    assert.equal(menu.isOpen.value, false);
    assert.equal(menu.ariaExpandedFor("rule_1"), "false");

    menu.openMenu("rule_1");
    assert.equal(menu.activeKey.value, "rule_1");
    assert.equal(menu.isOpen.value, true);
    assert.equal(menu.isKeyOpen("rule_1"), true);
    assert.equal(menu.isKeyOpen("rule_2"), false);
    assert.equal(menu.ariaExpandedFor("rule_1"), "true");
    assert.equal(menu.ariaExpandedFor("rule_1", false), "false");
    assert.equal(menu.ariaExpandedFor("rule_2"), "false");

    // Click inside matching selector keeps activeKey open.
    doc.dispatchClick({
      closest(sel) {
        return sel === "[data-routing-model-combo]" ? {} : null;
      },
    });
    assert.equal(menu.activeKey.value, "rule_1");

    // Click outside closes activeKey.
    doc.dispatchClick({
      closest() {
        return null;
      },
    });
    assert.equal(menu.activeKey.value, null);
    assert.equal(closedCount, 1);

    // Toggle switches or closes activeKey, Escape dismisses it.
    menu.toggleMenu("rule_2");
    assert.equal(menu.activeKey.value, "rule_2");
    menu.toggleMenu("rule_2");
    assert.equal(menu.activeKey.value, null);

    menu.openMenu("rule_2");
    const esc = doc.dispatchKeydown("Escape");
    assert.equal(menu.activeKey.value, null);
    assert.equal(esc.defaultPrevented, true);

    menu.dispose();
  });
});
