<script setup>
/**
 * B10 · Create surface — one description, one project (R18/R19 + R20).
 *
 * The human writes what should be true when the work is done, and the board
 * records an **intake request** for the director lane
 * (`POST /api/v1/intake`). Priority, assignee, labels, status and kind are the
 * director's decision, not a menu here: a description that names an outcome
 * reached over several deliveries becomes a `backlog` evolution draft, with the
 * criteria taken verbatim from the person's words and the rest proposed for
 * their confirmation (`skills/meerkat-director/references/intake.md`).
 *
 * R20 retires the Task/Evolution switch and its structured panel. An evolution's
 * goal and criteria are the human's frozen words, and the intake lane already
 * files that draft from the description; the web no longer needs a second form
 * that would let the person bypass the intake decision.
 *
 * Three examples run simple → complex and **fill** the box (editable). The
 * project is the one field the submitter keeps. The dialog is always in the
 * document and toggled by `hidden`, so the contract's single `[data-create-task]`
 * holds whether it is open or not.
 */
import { computed, reactive, ref, watch } from "vue";

import { board, createIntake } from "../../stores/board.js";
import { createTaskOpen, pushToast } from "../../stores/ui.js";
import { errorTextKey } from "../../i18n/messages.mjs";
import { t } from "../../i18n/index.js";
import UiSelect from "../ui/UiSelect.vue";

const form = reactive({
  text: "",
  project_id: null,
  // One key per opening: a double submit (a double click, a lost response)
  // resolves to the request that already landed.
  idem: null,
});

const submitting = ref(false);

const canSubmit = computed(
  () => !submitting.value && !!form.project_id && form.text.trim() !== "",
);

const examples = computed(() => [
  { key: "simple", text: t("createTask.example.simple") },
  { key: "medium", text: t("createTask.example.medium") },
  { key: "complex", text: t("createTask.example.complex") },
]);

const projectOptions = computed(() =>
  board.projects.map((project) => ({ value: project.id, label: project.name })),
);

/** A client idempotency key; `crypto.randomUUID` is the browser's own source. */
function newIdem() {
  return typeof crypto !== "undefined" && typeof crypto.randomUUID === "function"
    ? crypto.randomUUID()
    : `create-${Date.now()}-${Math.random().toString(36).slice(2)}`;
}

function reset() {
  form.text = "";
  form.project_id = board.currentProjectId ?? null;
  form.idem = newIdem();
  submitting.value = false;
}

watch(createTaskOpen, (open) => {
  if (open) reset();
});

/** A chip fills the box; the human can then edit it. */
function fillExample(example) {
  form.text = example.text;
}

async function submit() {
  if (!canSubmit.value) return;
  submitting.value = true;
  try {
    await createIntake({
      project_id: form.project_id,
      text: form.text.trim(),
      idem: form.idem,
    });
  } catch (err) {
    // A refusal leaves the composer up holding what was typed; `code` is the
    // half the board renders (the server's message is not a UI string).
    submitting.value = false;
    pushToast(t(errorTextKey(err)), "danger");
    return;
  }
  createTaskOpen.value = false;
  reset();
}
</script>

<template>
  <div
    class="fixed inset-0 z-[70] flex items-start justify-center overflow-y-auto p-4 bg-(--brand-scrim)"
    data-create-task
    :hidden="!createTaskOpen"
    role="dialog"
    aria-modal="true"
    :aria-label="$t('createTask.title')"
  >
    <div
      class="w-[min(640px,100%)] border border-(--brand-border) rounded-lg bg-(--brand-surface) [box-shadow:var(--shadow-pop)]"
      data-create-task-panel
    >
      <form data-create-task-form @submit.prevent="submit">
        <header class="flex items-center justify-between px-5 py-3 border-b border-b-(--brand-border)">
          <h2 data-create-task-title>{{ $t("createTask.title") }}</h2>
          <button type="button" class="td-iconbtn" data-modal-close :aria-label="$t('modal.close')" @click="createTaskOpen = false">
            <svg class="td-icon" viewBox="0 0 24 24" aria-hidden="true" focusable="false"><path d="M6 6l12 12M18 6 6 18" /></svg>
          </button>
        </header>

        <div class="flex flex-col gap-4 p-5">
          <label class="flex flex-col gap-1">
            <span data-i18n="createTask.field.description">{{ $t("createTask.field.description") }}</span>
            <textarea
              v-model="form.text"
              class="td-textarea w-full min-h-[8rem]"
              rows="5"
              data-create-task-text
              :placeholder="$t('createTask.textHint')"
              :aria-label="$t('createTask.field.description')"
            ></textarea>
            <span class="text-[11px] text-(--brand-text-3)" data-create-task-hint data-i18n="createTask.intakeHint">
              {{ $t("createTask.intakeHint") }}
            </span>
          </label>

          <div class="flex flex-col gap-2">
            <span data-i18n="createTask.examples">{{ $t("createTask.examples") }}</span>
            <div class="flex flex-col gap-2" data-create-task-examples>
              <button
                v-for="example in examples"
                :key="example.key"
                type="button"
                class="btn btn-xs btn-ghost h-auto w-full max-w-full justify-start whitespace-normal text-left"
                data-create-task-example
                :data-example-kind="example.key"
                @click="fillExample(example)"
              >{{ example.text }}</button>
            </div>
          </div>

          <div class="flex flex-col gap-1">
            <span data-i18n="createTask.field.project">{{ $t("createTask.field.project") }}</span>
            <UiSelect
              v-model="form.project_id"
              full-width
              data-create-task-project
              value-attr="data-create-task-project-value"
              :options="projectOptions"
              i18n-aria-label="createTask.field.project"
              :aria-label="$t('createTask.field.project')"
            />
          </div>
        </div>

        <footer class="flex justify-end gap-2 px-5 py-3 border-t border-t-(--brand-border)">
          <button type="button" class="btn btn-ghost btn-sm" @click="createTaskOpen = false">{{ $t("modal.cancel") }}</button>
          <button type="submit" class="btn btn-primary btn-sm" :disabled="!canSubmit" data-create-task-submit>{{ $t("createTask.submit") }}</button>
        </footer>
      </form>
    </div>
  </div>
</template>
