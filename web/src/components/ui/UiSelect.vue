<script setup>
/**
 * Unified dropdown select primitive (`UiSelect`, TP-0780).
 *
 * Encapsulates the canonical TaskPanel dropdown shell:
 *   `<details class="dropdown" data-dismiss-on-outside>`
 *     + `<summary class="btn btn-sm td-label-trigger">` (14px `svg.td-icon.td-icon-sm` caret)
 *     + `<ul class="dropdown-content menu td-details-menu">`
 *
 * Because `<details>` has no DOM `.value`, callers expose the selected value on
 * the root element via `valueAttr` (e.g. `data-create-task-project-value`,
 * `data-routing-target-kind-value`, `data-filter-priority-value`), matching the
 * existing board filter and activity bar convention.
 */
import { computed, ref, watch } from "vue";

import { dismissMemberFrom } from "../../lib/light-dismiss.js";

const props = defineProps({
  modelValue: {
    type: [String, Number, null],
    default: "",
  },
  options: {
    type: Array,
    default: () => [],
  },
  fullWidth: {
    type: Boolean,
    default: false,
  },
  disabled: {
    type: Boolean,
    default: false,
  },
  ariaLabel: {
    type: String,
    default: "",
  },
  i18nAriaLabel: {
    type: String,
    default: "",
  },
  /** Custom `data-*-value` attribute written on the root `<details>`. */
  valueAttr: {
    type: String,
    default: "",
  },
  /** Optional explicit trigger copy (e.g. multi-select `Status: In Progress +1`). */
  displayText: {
    type: String,
    default: "",
  },
  placeholder: {
    type: String,
    default: "",
  },
  /** Close the panel after picking an option (`false` for multi-select controls). */
  closeOnSelect: {
    type: Boolean,
    default: true,
  },
  /** ARIA selection attribute written on option buttons (`aria-selected` by default). */
  selectionAttr: {
    type: String,
    default: "aria-selected",
  },
  /** Optional custom predicate `(option) => boolean` for multi-select rows. */
  isSelected: {
    type: Function,
    default: null,
  },
  menuClass: {
    type: [String, Array, Object],
    default: "",
  },
  summaryAttrs: {
    type: Object,
    default: () => ({}),
  },
  textAttrs: {
    type: Object,
    default: () => ({}),
  },
});

const emit = defineEmits(["update:modelValue", "change", "select"]);

const detailsEl = ref(null);
const summaryEl = ref(null);

const normalizedOptions = computed(() =>
  props.options.map((opt, index) => {
    if (opt !== null && typeof opt === "object") {
      const value = opt.value;
      const label = opt.label ?? opt.text ?? (value === null || value === undefined ? "" : String(value));
      const attrs = { ...(opt.attrs ?? {}) };
      if (opt.i18nKey) attrs["data-i18n"] = opt.i18nKey;
      return {
        ...opt,
        key: opt.key ?? `${String(value)}-${index}`,
        value,
        label,
        disabled: Boolean(opt.disabled),
        buttonAttrs: attrs,
      };
    }
    const label = opt === null || opt === undefined ? "" : String(opt);
    return {
      key: `${label}-${index}`,
      value: opt,
      label,
      disabled: false,
      buttonAttrs: {},
    };
  }),
);

const resolvedSummaryAttrs = computed(() => {
  const attrs = { ...props.summaryAttrs };
  if (props.i18nAriaLabel) attrs["data-i18n-aria-label"] = props.i18nAriaLabel;
  return attrs;
});

const selectedOption = computed(
  () => normalizedOptions.value.find((opt) => opt.value === props.modelValue) ?? null,
);

const resolvedLabel = computed(() => {
  if (props.displayText !== "") return props.displayText;
  if (selectedOption.value) return selectedOption.value.label;
  if (props.placeholder !== "") return props.placeholder;
  return props.modelValue === null || props.modelValue === undefined ? "" : String(props.modelValue);
});

const rootValueAttrs = computed(() => {
  if (!props.valueAttr) return {};
  return {
    [props.valueAttr]: props.modelValue === null || props.modelValue === undefined ? "" : String(props.modelValue),
  };
});

function optionSelected(option) {
  if (typeof props.isSelected === "function") return Boolean(props.isSelected(option));
  return option.value === props.modelValue;
}

function close() {
  detailsEl.value?.removeAttribute("open");
}

function onSummaryClick(event) {
  if (props.disabled) event.preventDefault();
}

function onSummaryKeydown(event) {
  if (props.disabled && (event.key === "Enter" || event.key === " ")) {
    event.preventDefault();
  }
}

function onToggle() {
  if (props.disabled && detailsEl.value?.hasAttribute("open")) {
    close();
  }
}

function onKeydown(event) {
  if (event.key !== "Escape") return;
  if (!detailsEl.value?.hasAttribute("open")) return;
  event.preventDefault();
  event.stopPropagation();
  close();
  summaryEl.value?.focus();
}

function choose(option, event) {
  if (props.disabled || option.disabled) return;
  if (props.closeOnSelect) {
    dismissMemberFrom(event);
    close();
  }
  emit("update:modelValue", option.value);
  emit("change", option.value);
  emit("select", option.value, event);
}

watch(
  () => props.disabled,
  (isDisabled) => {
    if (isDisabled) close();
  },
);
</script>

<template>
  <details
    ref="detailsEl"
    class="dropdown"
    :class="{ 'w-full min-w-0': fullWidth }"
    data-dismiss-on-outside
    v-bind="rootValueAttrs"
    @keydown="onKeydown"
    @toggle="onToggle"
  >
    <summary
      ref="summaryEl"
      class="btn btn-sm td-label-trigger cursor-pointer list-none [&::-webkit-details-marker]:hidden"
      :class="{ 'w-full min-w-0': fullWidth }"
      role="button"
      aria-haspopup="menu"
      :aria-label="ariaLabel || undefined"
      :aria-disabled="disabled ? 'true' : undefined"
      :tabindex="disabled ? -1 : undefined"
      v-bind="resolvedSummaryAttrs"
      @click="onSummaryClick"
      @keydown="onSummaryKeydown"
    >
      <span class="td-select-text" v-bind="textAttrs">
        <slot name="summary" :option="selectedOption" :label="resolvedLabel">{{ resolvedLabel }}</slot>
      </span>
      <svg class="td-icon td-icon-sm" viewBox="0 0 24 24" aria-hidden="true" focusable="false">
        <path d="M6 9.5 12 15.5 18 9.5" />
      </svg>
    </summary>
    <ul class="dropdown-content menu td-details-menu" :class="menuClass">
      <li v-for="option in normalizedOptions" :key="option.key">
        <button
          type="button"
          :data-ui-select-option="option.value"
          :disabled="disabled || option.disabled"
          :[selectionAttr]="optionSelected(option) ? 'true' : 'false'"
          v-bind="option.buttonAttrs"
          @click="choose(option, $event)"
        >
          <slot name="option" :option="option" :selected="optionSelected(option)">{{ option.label }}</slot>
        </button>
      </li>
    </ul>
  </details>
</template>
