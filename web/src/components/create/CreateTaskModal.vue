<script setup>
/**
 * B10 · Create surface — one switch, two panels (R18/R19 + TP-0234).
 *
 * The task face is unchanged: the human writes what should be true when the
 * work is done, and the board records an **intake request** for the director
 * lane (`POST /api/v1/intake`). Priority, assignee, labels and status are the
 * director's decision, not a menu here.
 *
 * The evolution face is the one creation path the human completes. Its goal and
 * criteria are the **frozen contract** every round is evaluated against and no
 * agent may edit them after the freeze, so a free-text description cannot stand
 * in: the panel collects Goal, one row per criterion, the safety cap and the
 * checkpoint cadence, and submits a real card (`POST /api/v1/tasks`) whose
 * freeze the server stamps on the person's authority. The receipt is the
 * evolution toast, not the intake one.
 *
 * P3 boundary: `command` evaluation is TP-0231's. Until the service can store a
 * command, the evaluation seat shows the only value P1 stores (`review`) and is
 * disabled; the command input is not rendered at all (design §2.4).
 *
 * Three examples run simple → complex and **fill** the box (editable). The
 * project is the one field the submitter keeps. The dialog is always in the
 * document and toggled by `hidden`, so the contract's single `[data-create-task]`
 * holds whether it is open or not.
 */
import { computed, reactive, ref, watch } from "vue";

import { board, createEvolution, createIntake } from "../../stores/board.js";
import { createTaskOpen, pushToast } from "../../stores/ui.js";
import { errorTextKey } from "../../i18n/messages.mjs";
import { t } from "../../i18n/index.js";
import {
  EVOLUTION_CRITERIA_MAX,
  EVOLUTION_MAX_ROUNDS_CAP,
  EVOLUTION_MAX_ROUNDS_DEFAULT,
  EVOLUTION_SLICE_ROUNDS_DEFAULT,
  EVOLUTION_SLICE_ROUNDS_MAX,
} from "../../lib/evolution.js";

/** The dialog opens with this many blank criterion rows (the prototype's own). */
const INITIAL_CRITERION_ROWS = 2;

const form = reactive({
  kind: "task",
  text: "",
  project_id: null,
  // One key per opening: a double submit (a double click, a lost response)
  // resolves to the request/card that already landed.
  idem: null,
  goal: "",
  criteria: Array.from({ length: INITIAL_CRITERION_ROWS }, () => ""),
  maxRounds: EVOLUTION_MAX_ROUNDS_DEFAULT,
  sliceRounds: EVOLUTION_SLICE_ROUNDS_DEFAULT,
});

const submitting = ref(false);

const isEvolution = computed(() => form.kind === "evolution");

/** The dialog's two words follow the kind, exactly like the prototype. */
const dialogTitle = computed(() =>
  isEvolution.value ? t("createTask.evolution.title") : t("createTask.title"),
);
const submitLabel = computed(() =>
  isEvolution.value ? t("createTask.evolution.submit") : t("createTask.submit"),
);

/** A criterion counts once it has text; the server trims, de-dupes and bounds. */
const filledCriteria = computed(() =>
  form.criteria.map((value) => value.trim()).filter((value) => value !== ""),
);

function intBetween(value, min, max) {
  const parsed = typeof value === "number" ? value : Number(value);
  return Number.isInteger(parsed) && parsed >= min && parsed <= max;
}

const maxRoundsValid = computed(() => intBetween(form.maxRounds, 1, EVOLUTION_MAX_ROUNDS_CAP));
const sliceRoundsValid = computed(() => intBetween(form.sliceRounds, 1, EVOLUTION_SLICE_ROUNDS_MAX));

const canSubmit = computed(() => {
  if (submitting.value || !form.project_id) return false;
  if (!isEvolution.value) return form.text.trim() !== "";
  return form.goal.trim() !== "" && filledCriteria.value.length > 0 && maxRoundsValid.value && sliceRoundsValid.value;
});

const examples = computed(() => [
  { key: "simple", text: t("createTask.example.simple") },
  { key: "medium", text: t("createTask.example.medium") },
  { key: "complex", text: t("createTask.example.complex") },
]);

/** A client idempotency key; `crypto.randomUUID` is the browser's own source. */
function newIdem() {
  return typeof crypto !== "undefined" && typeof crypto.randomUUID === "function"
    ? crypto.randomUUID()
    : `create-${Date.now()}-${Math.random().toString(36).slice(2)}`;
}

function reset() {
  form.kind = "task";
  form.text = "";
  form.project_id = board.currentProjectId ?? null;
  form.idem = newIdem();
  form.goal = "";
  form.criteria = Array.from({ length: INITIAL_CRITERION_ROWS }, () => "");
  form.maxRounds = EVOLUTION_MAX_ROUNDS_DEFAULT;
  form.sliceRounds = EVOLUTION_SLICE_ROUNDS_DEFAULT;
  submitting.value = false;
}

watch(createTaskOpen, (open) => {
  if (open) reset();
});

/** The kind switch is one write; both panels keep whatever they were holding. */
function setKind(kind) {
  form.kind = kind === "evolution" ? "evolution" : "task";
}

/** A chip fills the task box; the human can then edit it. */
function fillExample(example) {
  form.text = example.text;
}

function addCriterion() {
  if (form.criteria.length < EVOLUTION_CRITERIA_MAX) form.criteria.push("");
}

/**
 * Removing the last row would leave a criterion list the form cannot state, so
 * the last row is cleared instead — the prototype's own rule.
 */
function removeCriterion(index) {
  if (form.criteria.length > 1) form.criteria.splice(index, 1);
  else form.criteria[index] = "";
}

async function submit() {
  if (!canSubmit.value) return;
  submitting.value = true;
  try {
    if (isEvolution.value) {
      const goal = form.goal.trim();
      // The card's title is the goal: the design has no second name field, and
      // the create route requires one. See `.meerkat/TP-0235/plan.md` §4.2.
      await createEvolution({
        project_id: form.project_id,
        title: goal,
        goal,
        criterion: filledCriteria.value,
        max_rounds: form.maxRounds,
        slice_rounds: form.sliceRounds,
        idem: form.idem,
      });
    } else {
      await createIntake({
        project_id: form.project_id,
        text: form.text.trim(),
        idem: form.idem,
      });
    }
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
    :aria-label="dialogTitle"
  >
    <div
      class="w-[min(640px,100%)] border border-(--brand-border) rounded-lg bg-(--brand-surface) [box-shadow:var(--shadow-pop)]"
      data-create-task-panel
    >
      <form data-create-task-form :data-create-kind="form.kind" @submit.prevent="submit">
        <header class="flex items-center justify-between px-5 py-3 border-b border-b-(--brand-border)">
          <h2 data-create-task-title>{{ dialogTitle }}</h2>
          <button type="button" class="border-0 bg-transparent text-(--brand-text-3) cursor-pointer" data-modal-close :aria-label="$t('modal.close')" @click="createTaskOpen = false">✕</button>
        </header>

        <div class="flex flex-col gap-4 p-5">
          <!-- TP-0234 — what is being created. Task is the default; the two
               panels are mutually exclusive through `hidden`, and the dialog's
               title and submit word follow the kind. -->
          <div class="flex gap-1" role="group" :aria-label="$t('createTask.kind')">
            <button
              v-for="value in ['task', 'evolution']"
              :key="value"
              type="button"
              class="btn btn-sm"
              :class="form.kind === value ? 'btn-primary' : 'btn-ghost'"
              :data-create-kind-option="value"
              :aria-pressed="form.kind === value ? 'true' : 'false'"
              @click="setKind(value)"
            >{{ $t(`createTask.kind.${value}`) }}</button>
          </div>

          <div data-create-panel="task" :hidden="isEvolution">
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

            <div class="mt-4 flex flex-col gap-2">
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
          </div>

          <div data-create-panel="evolution" :hidden="!isEvolution">
            <p class="td-evo-lead" data-i18n="createTask.evolution.lead">{{ $t("createTask.evolution.lead") }}</p>

            <label class="flex flex-col gap-1">
              <span data-i18n="createTask.evolution.goal">{{ $t("createTask.evolution.goal") }}</span>
              <textarea
                v-model="form.goal"
                class="td-textarea w-full"
                rows="3"
                data-create-evo-goal
                :placeholder="$t('createTask.evolution.goalPlaceholder')"
                :aria-label="$t('createTask.evolution.goal')"
              ></textarea>
              <span class="text-[11px] text-(--brand-text-3)" data-i18n="createTask.evolution.goalHint">
                {{ $t("createTask.evolution.goalHint") }}
              </span>
            </label>

            <div class="mt-4 flex flex-col gap-2">
              <span data-i18n="createTask.evolution.criteria">{{ $t("createTask.evolution.criteria") }}</span>
              <div class="td-evo-criteria" data-create-evo-criteria>
                <div
                  v-for="(criterion, index) in form.criteria"
                  :key="index"
                  class="td-evo-form-row"
                  data-create-evo-criterion
                >
                  <input
                    v-model="form.criteria[index]"
                    type="text"
                    class="td-input"
                    data-create-evo-criterion-text
                    :placeholder="$t('createTask.evolution.criterionPlaceholder')"
                    :aria-label="$t('createTask.evolution.criterionPlaceholder')"
                  />
                  <!-- P3 (TP-0231) owns `command`; until the service stores one
                       this seat states the only form P1 knows and takes no input. -->
                  <select
                    class="select select-sm td-select"
                    data-create-evo-criterion-eval
                    disabled
                    :aria-label="$t('createTask.evolution.evaluation')"
                  >
                    <option value="review">{{ $t("createTask.evolution.eval.review") }}</option>
                  </select>
                  <button
                    type="button"
                    class="td-iconbtn"
                    data-create-evo-criterion-remove
                    :aria-label="$t('createTask.evolution.removeCriterion')"
                    @click="removeCriterion(index)"
                  >✕</button>
                </div>
              </div>
              <div class="flex items-center gap-2">
                <button
                  type="button"
                  class="btn btn-outline btn-xs"
                  data-create-evo-add
                  :disabled="form.criteria.length >= EVOLUTION_CRITERIA_MAX"
                  @click="addCriterion"
                >{{ $t("createTask.evolution.addCriterion") }}</button>
                <span class="text-[11px] text-(--brand-text-3)" data-i18n="createTask.evolution.criteriaHint">
                  {{ $t("createTask.evolution.criteriaHint") }}
                </span>
              </div>
            </div>

            <div class="td-evo-rounds mt-4">
              <label class="flex flex-col gap-1">
                <span data-i18n="createTask.evolution.slice">{{ $t("createTask.evolution.slice") }}</span>
                <input
                  v-model.number="form.sliceRounds"
                  type="number"
                  class="td-input"
                  min="1"
                  max="12"
                  data-create-evo-slice
                  :aria-invalid="sliceRoundsValid ? undefined : 'true'"
                />
                <span class="text-[11px] text-(--brand-text-3)" data-i18n="createTask.evolution.sliceHint">
                  {{ $t("createTask.evolution.sliceHint") }}
                </span>
              </label>
              <label class="flex flex-col gap-1">
                <span data-i18n="createTask.evolution.maxRounds">{{ $t("createTask.evolution.maxRounds") }}</span>
                <input
                  v-model.number="form.maxRounds"
                  type="number"
                  class="td-input"
                  min="1"
                  max="64"
                  data-create-evo-max
                  :aria-invalid="maxRoundsValid ? undefined : 'true'"
                />
                <span class="text-[11px] text-(--brand-text-3)" data-i18n="createTask.evolution.maxRoundsHint">
                  {{ $t("createTask.evolution.maxRoundsHint") }}
                </span>
              </label>
            </div>

            <p class="td-evo-freeze" data-i18n="createTask.evolution.freeze">{{ $t("createTask.evolution.freeze") }}</p>
          </div>

          <label class="flex flex-col gap-1">
            <span data-i18n="createTask.field.project">{{ $t("createTask.field.project") }}</span>
            <select v-model="form.project_id" class="select select-sm td-select w-full" data-create-task-project>
              <option v-for="project in board.projects" :key="project.id" :value="project.id">{{ project.name }}</option>
            </select>
          </label>
        </div>

        <footer class="flex justify-end gap-2 px-5 py-3 border-t border-t-(--brand-border)">
          <button type="button" class="btn btn-ghost btn-sm" @click="createTaskOpen = false">{{ $t("modal.cancel") }}</button>
          <button type="submit" class="btn btn-primary btn-sm" :disabled="!canSubmit" data-create-task-submit>{{ submitLabel }}</button>
        </footer>
      </form>
    </div>
  </div>
</template>
