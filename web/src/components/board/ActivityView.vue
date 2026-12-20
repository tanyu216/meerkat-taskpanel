<script setup>
/**
 * B26 · the Activity view (R12x).
 *
 * The sidebar's third destination and the view it opens: the project's ledger —
 * what happened, newest first, grouped by day, with the machine noise dropped.
 * Authority: `design/activity/DESIGN-activity.md` §10 (block list), `design/
 * BLOCKS.md` B26, `design/DESIGN.md` §29. The derivation lives in
 * `lib/activity-feed.js`; this file is its rendering plus the three controls.
 *
 * Five things it is careful about, each of them a design rule rather than a
 * rendering detail:
 *
 *   * **The row body is the pointer's, the button is the keyboard's.**
 *     `[data-activity-line]` opens the task's drawer and `[data-activity-open]`
 *     is its keyboard twin, carrying the accessible name (`Open TD-134`). They
 *     sit on the row's first level and never nest: a row that were itself a
 *     button would make the task link inside it a nested interactive element (§6).
 *     The identifier's own anchor, `[data-activity-task]`, is the third way in —
 *     and (F2) it opens the same drawer **in place**, leaving the view on the
 *     feed: the three all do the one thing, so nothing about a row navigates.
 *   * **The detail is a native `<details>`.** It costs one item on the 30px line,
 *     and its panel is positioned against the row, so opening a row never
 *     reflows the feed (§4 L3).
 *   * **One number, three readers** — the sidebar pill, the boundary and the
 *     boundary's count all read one derivation, so they cannot disagree, and a
 *     filter that hides the new rows takes all three off screen together (§6).
 *   * **The address bar shadows the address's two slots.** Event and Task write
 *     `/activity?event=…&task=…` through `replaceState` (R16 §4.4 moved the
 *     payload from the fragment to the query), so a narrowed feed is shareable
 *     and survives a reload — and never touches `#/task/<id>`, which is the
 *     drawer's own path back to the board (§6). Assignee is the board's shared
 *     value and, like every board filter, is not in the address (TP-0090).
 *   * **`j` / `k` walk the rows.** The keyboard's route through the feed, over
 *     the same `[data-activity-open]` buttons the row already has, standing down
 *     while the reader is typing in a field (§6).
 */
import { computed, nextTick, onMounted, onUnmounted, ref, watch } from "vue";

import { changeLines, landingFor } from "../../lib/activity-feed.js";
import {
  assigneeMenuRows,
  assigneeTriggerText,
  firstUnpinnedIndex,
  moveActive,
  taskMenuRows,
} from "../../lib/filter-menu.js";
import { dismissMemberFrom } from "../../lib/light-dismiss.js";
import { t } from "../../i18n/index.js";
import {
  activity,
  feed,
  loadActivities,
  loadOlder,
  loadTaskActivities,
  markAllRead,
  projectEmpty,
  replaceActivityQuery,
  resetActivityFilters,
  unreadCount,
  writeActivityFilter,
} from "../../stores/activity.js";
import {
  ASSIGNEE_STATIC_VALUES,
  assigneeFilterValue,
  board,
  namedAssignee,
  openDetail,
  projectLoading,
  writeAssigneeFilter,
} from "../../stores/board.js";
import { pushToast, view } from "../../stores/ui.js";
import UiSelect from "../ui/UiSelect.vue";

/**
 * The three controls, from the design's value tables (§3.4) and TP-0090.
 *
 * R15 ① (口径 B) — each control is the **same component** as the board bar's
 * four: a daisyUI `dropdown` panel (`<details class="dropdown"
 * data-dismiss-on-outside>` + `<summary class="btn btn-sm td-label-trigger">` +
 * a menu of rows), not a native `<select>`. The chosen value rides the control's
 * own `data-activity-filter-value`, because a `<details>` has no form value.
 *
 * TP-0090 replaces the old Actor control with **Assignee** (the board's shared
 * `board.filters.assignee`, so the same condition as the sidebar roster and the
 * board bar) and gives Assignee and Task a search row: the query narrows the
 * menu only, and Enter / a press writes the exact value. Only Event and Task are
 * the *address's* two slots — Assignee is shared board state and is not written
 * to the URL, exactly as it is not on board/list.
 */
const EVENT_OPTIONS = ["all", "status", "comment", "delivery"];

/** The three controls, in the bar's own order (Assignee · Event · Task, §6). */
const CONTROLS = Object.freeze(["assignee", "event", "task"]);

const days = computed(() => feed.value.days);
const taskOptions = computed(() => feed.value.taskOptions);

/* ---------------------------------------------------- the two search menus --
 * One state machine for both searchable panels, keyed by slot. The query only
 * narrows the rendered rows; the control's value changes on Enter / press.
 * Opening focuses the search box, closing clears the query and the highlight,
 * so a reopened panel is the resting list again.
 */
const assigneeQuery = ref("");
const taskQuery = ref("");
const assigneeActive = ref(-1);
const taskActive = ref(-1);

const queryOf = (slot) => (slot === "assignee" ? assigneeQuery : taskQuery);
const activeOf = (slot) => (slot === "assignee" ? assigneeActive : taskActive);
/** The row highlight a slot paints; Event has no search row and never highlights. */
const activeIndex = (slot) => (slot === "assignee" ? assigneeActive.value : slot === "task" ? taskActive.value : -1);

function onMenuToggle(slot, event) {
  if (slot !== "assignee" && slot !== "task") return;
  const panel = event.target;
  if (!panel?.open) {
    queryOf(slot).value = "";
    activeOf(slot).value = -1;
    return;
  }
  // The row is inside a `v-for`, so a template ref would collect an array; the
  // toggle event's own member is the panel that just opened.
  nextTick(() => panel.querySelector("[data-activity-filter-search]")?.focus());
}

function onMenuInput(slot, event) {
  queryOf(slot).value = event.target.value;
  activeOf(slot).value = firstUnpinnedIndex(filterRows.value[slot]);
}

function onMenuKeydown(slot, event) {
  const rows = filterRows.value[slot];
  const active = activeOf(slot);
  if (event.key === "ArrowDown" || event.key === "ArrowUp") {
    event.preventDefault();
    active.value = moveActive(active.value, event.key === "ArrowDown" ? 1 : -1, rows.length);
    return;
  }
  if (event.key === "Enter") {
    const row = rows[active.value];
    if (!row) return;
    event.preventDefault();
    chooseFilter(slot, row.value, event);
    return;
  }
  if (event.key === "Escape") {
    event.preventDefault();
    event.stopPropagation();
    event.currentTarget?.closest?.("[data-dismiss-on-outside]")?.removeAttribute("open");
  }
}

/** Clear both panels' typed state (Clear and the empty state's reset). */
function clearMenuState() {
  assigneeQuery.value = "";
  taskQuery.value = "";
  assigneeActive.value = -1;
  taskActive.value = -1;
}

/**
 * The feed's loading window. Two reads can be behind it, and the view shows its
 * skeleton while either is in the air:
 *
 *   * `projectLoading` — the current project's task list has not landed, so the
 *     fan-out has nothing complete to read (a project switch starts here);
 *   * `activity.loading` for **this** project — the per-card fan-out itself.
 *
 * The project guard matters: `activity.loading` can still be true for the ledger
 * of a project the reader has left, and that is not this view's read.
 */
const loadingNow = computed(
  () => projectLoading.value || (activity.loading && activity.projectId === board.currentProjectId),
);

/** The catalogue's copy for a filter row: `activity.filter.<slot>.<value>`. */
const optionText = (slot, value) => t(`activity.filter.${slot}.${value}`);

/**
 * Each control's rows. A row's text is the trigger's text: a domain value's own
 * sentence, or — for Assignee and Task — the exact value, because a name or an
 * identifier is data and not a catalogue key (`design/fidelity-r15.md` §2.3).
 * The two searchable menus are built by `lib/filter-menu.js`, the pure half the
 * board bar's controls already use.
 */
const filterRows = computed(() => ({
  assignee: assigneeMenuRows({
    staticValues: ASSIGNEE_STATIC_VALUES,
    actors: board.assignees,
    named: namedAssignee.value,
    query: assigneeQuery.value,
    t,
  }),
  event: EVENT_OPTIONS.map((value) => ({ value, text: optionText("event", value), pinned: true })),
  task: taskMenuRows({
    tasks: taskOptions.value,
    query: taskQuery.value,
    allText: optionText("task", "all"),
  }),
}));

const eventSelectOptions = computed(() =>
  filterRows.value.event.map((row) => ({
    value: row.value,
    label: row.text,
    attrs: {
      "data-activity-filter-option": "",
      "data-activity-value": row.value,
      "data-filter-active": "false",
    },
  })),
);

/**
 * The control's chosen value. Assignee is the board's shared value (it has no
 * activity slot of its own); Event and Task are the two the address carries.
 */
function filterValue(slot) {
  if (slot === "assignee") return assigneeFilterValue();
  return activity.filters[slot] ?? "all";
}

/**
 * The trigger states the chosen value's own copy, **derived from the value and
 * never from the query-narrowed menu**: typing must not change what the control
 * claims to be set to.
 */
function filterSummary(slot) {
  const value = filterValue(slot);
  if (slot === "assignee") return assigneeTriggerText(value, ASSIGNEE_STATIC_VALUES, t);
  if (slot === "task") return value === "all" ? optionText("task", "all") : value;
  return filterRows.value.event.find((row) => row.value === value)?.text ?? value;
}

/**
 * §4 L3 / §5 — the lines a row's `<details>` unfolds, as `{member, lines}`: the
 * row's own lines, or (for a burst) one entry per folded member carrying its own
 * instant — which is what the machine check reads the five-minute window off.
 */
function detailLines(item) {
  if (item.burst) return item.burst.items.map((member) => ({ member, lines: changeLines(member) }));
  return [
    { member: null, lines: changeLines(item) },
    ...(item.extra ?? []).map((extra) => ({ member: null, lines: changeLines(extra) })),
  ];
}

/* ---------------------------------------------------------------- actions */

/**
 * Every way into the drawer from a feed row opens the same card on the same
 * landing: the row's `group` names the tab and, for a comment or a delivery,
 * the entry the drawer should focus (`landingFor`). Nothing is written to the
 * address — the `#/task/<id>` href stays the no-script fallback (fidelity C13).
 */
function openItem(item) {
  const { tab, focus } = landingFor(item);
  openDetail(item.identifier, { tab, focus });
}

/** A press on the row's body — but not on its own controls — opens the drawer. */
function onLine(event, item) {
  if (event.target.closest("a, button, details, summary")) return;
  openItem(item);
}

/**
 * §6 / F2 — the task anchor is a real link for a reader without the script; with
 * it, the press opens the same detail surface **in place** and the view stays the
 * activity view. The identifier and the title are the row's own second way into
 * the drawer the row body already opens (a pointer may point at either), not a
 * route back to the board.
 *
 * Nothing is written to the address, and that is the §4.4 reading: the anchor's
 * own `#/task/<id>` href is the drawer's slot for a deep link, but the feed's
 * `/activity?…` address — and the filters it carries — belongs to the view, and
 * this press does not change the view. `preventDefault` is what keeps the browser
 * from following that href; the row body's press writes nothing either, so the
 * two ways in are now the same way in.
 */
function onTask(event, item) {
  event.preventDefault();
  openItem(item);
}

/**
 * R15 ① — a press (or Enter) on a row writes the value and closes the panel
 * (choosing is what the panel was open for — the family's own rule).
 *
 * Assignee writes the **shared board value** and therefore writes no address;
 * Event and Task are the feed's own slots and mirror onto `?event=` / `?task=`.
 */
function chooseFilter(slot, value, event) {
  dismissMemberFrom(event);
  if (slot === "assignee") {
    writeAssigneeFilter(value);
    return;
  }
  writeActivityFilter(slot, value);
  replaceActivityQuery();
}

/**
 * The filter-empty state's own button: back to everything, no toast (it is a
 * way out of an empty feed, not a command the reader gave the bar).
 *
 * The sidebar's assignee narrowing hides rows here too, and the board's filter
 * bar is not on this view — so a reset that left it in force would point at a
 * filter the reader cannot see. The bar's own Clear keeps its documented
 * activity-only scope; this button is the empty state's escape, so it clears
 * the cross-view condition as well.
 */
function onReset() {
  resetActivityFilters();
  writeAssigneeFilter("all");
  clearMenuState();
  replaceActivityQuery();
}

/**
 * R15 ③ — the bar's clear control is B04's own: `[data-filter-clear]` wearing
 * `filters.clear`, in the bar's tail. The document-level rule tells the two
 * apart by **the bar the press came from** (`design/fidelity-r15.md` §2.4).
 *
 * TP-0090 — this bar now shows the shared Assignee condition, so Clear must
 * clear it too; leaving a visible control at a value would contradict the
 * action. It still touches no *other* board filter (priority, status, label).
 * The confirmation toast is the board bar's own behaviour, which the ruling
 * extends here (Elon 2026-10-13T10:45Z, ④).
 */
function onClear() {
  resetActivityFilters();
  writeAssigneeFilter("all");
  clearMenuState();
  replaceActivityQuery();
  pushToast(t("toast.filtersCleared"), "info");
}

/* -------------------------------------------------------------- keyboard */

/** §6 — `j` / `k` walk the *visible* rows' open buttons, with wrap-around. */
function focusableButtons() {
  const root = globalThis.document?.querySelector("[data-activity-view]");
  if (!root) return [];
  return [...root.querySelectorAll("[data-activity-open]")].filter((node) => node.closest("[hidden]") === null);
}

function moveFocus(delta, from) {
  const buttons = focusableButtons();
  if (buttons.length === 0) return false;
  const at = buttons.indexOf(from);
  const next = at === -1 ? (delta > 0 ? 0 : buttons.length - 1) : (at + delta + buttons.length) % buttons.length;
  buttons[next].focus();
  return true;
}

function onKeydown(event) {
  if (event.key !== "j" && event.key !== "k") return;
  if (view.value !== "activity") return;
  if (event.target?.matches?.("input, textarea, select")) return;
  const from = event.target?.closest?.("[data-activity-open]") ?? null;
  if (moveFocus(event.key === "j" ? 1 : -1, from)) event.preventDefault();
}

/* ---------------------------------------------------------------- wiring */

/** Entering the view is one read — the backfill the store memoises per project. */
watch(
  view,
  (next) => {
    if (next === "activity") loadActivities();
  },
  { immediate: true },
);

/**
 * A project switch invalidates the ledger — and so does the *arrival* of that
 * project's task list, which is what the fan-out reads. The two are watched
 * together: the id flips first (with the old project's tasks still in hand) and
 * the array is replaced when the read lands, so the second trigger is the one
 * that reads a complete project. `loadActivities` memoises per project, so the
 * pair costs one fan-out, not two.
 */
watch(
  () => [board.currentProjectId, board.tasks],
  () => {
    if (view.value === "activity") loadActivities();
  },
);

/**
 * TP-0090 — a selected task's own history is backfilled on demand. The board-wide
 * ledger is capped at the newest 1000 rows, so a card's older rows can fall
 * outside it; this read asks the server for that card and the store merges it
 * only while the filter names it. The view is part of the watch source so a
 * deep-linked `/activity?task=…` gets its backfill once the address lands, and
 * `board.tasks` is there because the read needs the card's internal id.
 *
 * `activity.loading` is deliberately untouched: a backfill must not raise the
 * page's skeleton. A failure is one toast — the already-loaded ledger stays
 * usable and no cache entry is written, so a later selection retries.
 */
watch(
  () => [view.value, activity.filters.task, board.tasks],
  async ([current, task]) => {
    if (current !== "activity" || task === "all") return;
    const result = await loadTaskActivities(task);
    if (result?.ok === false && result.error) pushToast(t("activity.taskReadFailed"), "danger");
  },
  { immediate: true },
);

onMounted(() => {
  // R16 §4.5 — this view no longer reads the address. "A `/activity` address is a
  // link into the feed" is a rule about *the shell's* boot, so the router owns it
  // (`stores/route.js` → `applyLocation()`, run by `App.vue`) — one owner for all
  // four views instead of a branch per view, and the same path a back press takes.
  globalThis.document?.addEventListener("keydown", onKeydown);
});
onUnmounted(() => {
  globalThis.document?.removeEventListener("keydown", onKeydown);
});
</script>

<template>
  <section
    class="td-activity-view"
    data-activity-view
    :data-view-loading="loadingNow ? 'true' : 'false'"
    :aria-busy="loadingNow ? 'true' : 'false'"
    :hidden="view !== 'activity'"
  >
    <header class="td-activity-head">
      <div class="td-activity-head-text">
        <h1 class="td-activity-title" data-activity-title data-i18n="activity.title">{{ $t("activity.title") }}</h1>
        <p class="td-activity-sub" data-i18n="activity.subtitle">{{ $t("activity.subtitle") }}</p>
      </div>
      <div class="td-activity-head-actions">
        <button type="button" class="btn btn-ghost btn-sm" data-activity-mark-read data-i18n="activity.markRead" @click="markAllRead">
          {{ $t("activity.markRead") }}
        </button>
      </div>
    </header>

    <!-- B26.1 · header + filters. Three controls — Assignee, Event, Task (TP-0090
         replaced the old Actor control with the board's shared Assignee value);
         the count is the number of rows the reader can see, `aria-live` so a
         narrowing announces itself without stealing focus.

         R15 ①/③ — the bar is a named `section` whose control row is the board
         bar's component, hook for hook (`[data-activity-filter]` +
         `data-activity-filter-value` + a `[data-activity-filter-option]` row
         carrying `data-activity-value` + the `[data-activity-filter-text]`
         restatement), and whose tail is B04's own `[data-filter-clear]`. The
         bar's accessible name is the one word this surface does **not** share
         with the board's: two landmarks reading "Filters" would be the same
         region twice to a screen reader (Elon 2026-10-13T10:45Z, ⑤).

         TP-0090 — Assignee and Task lead their menus with a search row. The
         query narrows the menu only; Enter / a press writes the exact value.
         The two rows carry the same hook (`[data-activity-filter-search]`), and
         the bar still carries exactly one `[data-filter-clear]`. -->
    <section
      class="flex min-w-0 flex-wrap items-center gap-2"
      data-activity-filters
      data-i18n-aria-label="activity.filters.label"
      :aria-label="$t('activity.filters.label')"
    >
      <template v-for="slot in CONTROLS" :key="slot">
        <UiSelect
          v-if="slot === 'event'"
          class="shrink-0"
          data-activity-filter="event"
          value-attr="data-activity-filter-value"
          :model-value="filterValue('event')"
          :options="eventSelectOptions"
          selection-attr="aria-current"
          i18n-aria-label="activity.filter.event.label"
          :aria-label="$t('activity.filter.event.label')"
          :summary-attrs="{ 'data-activity-filter-summary': '' }"
          :text-attrs="{ 'data-activity-filter-text': '' }"
          @select="(val, ev) => chooseFilter('event', val, ev)"
        />
        <details
          v-else
          class="dropdown shrink-0"
          :data-activity-filter="slot"
          :data-activity-filter-value="filterValue(slot)"
          data-dismiss-on-outside
          @toggle="onMenuToggle(slot, $event)"
        >
          <summary
            class="btn btn-sm td-label-trigger cursor-pointer list-none [&::-webkit-details-marker]:hidden"
            role="button"
            aria-haspopup="menu"
            data-activity-filter-summary
            :data-i18n-aria-label="`activity.filter.${slot}.label`"
            :aria-label="$t(`activity.filter.${slot}.label`)"
          >
            <span data-activity-filter-text>{{ filterSummary(slot) }}</span>
            <svg class="td-icon td-icon-sm" viewBox="0 0 24 24" aria-hidden="true" focusable="false">
              <path d="M6 9.5 12 15.5 18 9.5" />
            </svg>
          </summary>
          <ul class="td-details-menu menu">
            <li v-if="slot === 'assignee'" class="td-menu-search">
              <input
                type="search"
                class="input input-sm td-input w-full"
                data-activity-filter-search
                autocomplete="off"
                :value="assigneeQuery"
                :placeholder="$t('filters.assigneeSearch')"
                :aria-label="$t('filters.assigneeSearch')"
                @input="onMenuInput('assignee', $event)"
                @keydown="onMenuKeydown('assignee', $event)"
              />
            </li>
            <li v-else-if="slot === 'task'" class="td-menu-search">
              <input
                type="search"
                class="input input-sm td-input w-full"
                data-activity-filter-search
                autocomplete="off"
                :value="taskQuery"
                :placeholder="$t('activity.filter.task.search')"
                :aria-label="$t('activity.filter.task.search')"
                @input="onMenuInput('task', $event)"
                @keydown="onMenuKeydown('task', $event)"
              />
            </li>
            <li v-for="(row, index) in filterRows[slot]" :key="row.value">
              <button
                type="button"
                data-activity-filter-option
                :data-activity-value="row.value"
                :data-filter-active="index === activeIndex(slot) ? 'true' : 'false'"
                :aria-current="row.value === filterValue(slot) ? 'true' : 'false'"
                @click="chooseFilter(slot, row.value, $event)"
              >{{ row.text }}</button>
            </li>
          </ul>
        </details>
      </template>

      <button type="button" class="btn btn-ghost btn-sm" data-filter-clear data-i18n="filters.clear" @click="onClear">
        {{ $t("filters.clear") }}
      </button>
      <span
        class="ms-auto shrink-0 text-[12px] text-(--brand-text-2)"
        data-activity-filter-count
        aria-live="polite"
        data-i18n="activity.filter.count"
        :data-i18n-arg="feed.shown"
      >{{ $t("activity.filter.count", feed.shown) }}</span>
    </section>

    <!-- B26.2 · the feed -->
    <div class="td-activity-feed" data-activity-feed>
      <!-- The ledger's loading window — a day caption and six 30px rows, the
           shape the feed will replace it with. It carries no `data-activity-*`
           name: that vocabulary is closed at 40 (B26), and a placeholder is not
           an event. The view's `aria-busy` is the announcement. -->
      <div v-if="loadingNow" data-view-skeleton="activity" aria-hidden="true">
        <div class="td-activity-skeleton-day">
          <span class="skeleton" style="height: 12px; width: 72px"></span>
        </div>
        <ol class="td-activity-rows">
          <li v-for="n in 6" :key="n" class="td-activity-skeleton-row">
            <div class="td-activity-skeleton-line">
              <span class="skeleton" style="height: 6px; width: 6px; border-radius: 999px"></span>
              <span class="skeleton" style="height: 10px; width: 56px"></span>
              <span class="skeleton" style="height: 10px; width: 84px"></span>
              <span class="skeleton" style="height: 10px; width: 48px"></span>
              <span class="skeleton" style="height: 10px; width: 200px; max-width: 30%"></span>
              <span class="skeleton" style="height: 10px; width: 40px; margin-left: auto"></span>
            </div>
          </li>
        </ol>
      </div>

      <section
        v-for="day in days"
        :key="day.day"
        class="td-activity-day"
        data-activity-day
        :data-day="day.day"
        :data-activity-day-kind="day.kind"
        :data-activity-page="day.page"
        :hidden="loadingNow"
      >
        <!-- The two relative headings are catalogue sentences, so they are the two
             static hooks; an absolute day is a *date* and has no sentence to
             translate — it is localised by `Intl` in `lib/activity-feed.js`, which
             is why it is the one heading with no `data-i18n` seat (§4 L1). -->
        <h2 class="td-activity-day-label" data-activity-day-label>
          <span v-if="day.kind === 'today'" data-i18n="activity.day.today">{{ $t("activity.day.today") }}</span>
          <span v-else-if="day.kind === 'yesterday'" data-i18n="activity.day.yesterday">{{ $t("activity.day.yesterday") }}</span>
          <span v-else>{{ day.text }}</span>
        </h2>
        <ol class="td-activity-rows">
          <template v-for="(item, index) in day.items" :key="item.id">
            <li
              class="td-activity-row"
              data-activity-row
              :data-actor="item.actor"
              :data-assignee-kind="item.actorKind"
              :data-event="item.event"
              :data-activity-group="item.group"
              :data-task="item.identifier"
              :data-at="item.at"
              :data-activity-unread="feed.unread.has(item.id) ? '' : undefined"
              :data-activity-burst="item.burst ? '' : undefined"
            >
              <div class="td-activity-line" data-activity-line @click="onLine($event, item)">
                <span class="td-activity-tick" aria-hidden="true"></span>
                <span class="td-activity-actor td-mono" data-activity-actor :data-assignee-kind="item.actorKind" :title="item.actor || undefined">{{ item.actor }}</span>
                <!-- Unified agent/human badge: deliberately carries no `data-activity-*`
                     attribute so B26's closed 40-hook vocabulary remains intact. -->
                <span class="td-actor-badge" :data-assignee-kind="item.actorKind" :data-i18n="`comment.${item.actorKind}`">{{ $t(`comment.${item.actorKind}`) }}</span>
                <span class="td-activity-sentence" data-activity-sentence :data-i18n="`activity.verb.${item.verb}`">{{ $t(`activity.verb.${item.verb}`) }}</span>
                <a class="td-activity-task" data-activity-task :href="`#/task/${item.identifier}`" @click="onTask($event, item)">
                  <span class="td-activity-task-id td-mono" data-activity-task-id>{{ item.identifier }}</span>
                  <span class="td-activity-task-title" data-activity-task-title>{{ item.title }}</span>
                </a>
                <span
                  v-if="item.burst"
                  class="badge td-activity-burst-count"
                  :data-activity-burst-count="item.burst.count"
                  :aria-label="$t('activity.burstCount', item.burst.count)"
                  :title="$t('activity.burstCount', item.burst.count)"
                >×{{ item.burst.count }}</span>
                <time
                  v-if="item.stamp !== null"
                  class="td-activity-at td-mono"
                  data-activity-at
                  :datetime="item.at"
                  :title="item.stamp.absolute"
                >{{ $t(item.stamp.key, item.stamp.arg) }}</time>
                <button
                  type="button"
                  class="btn btn-ghost btn-square td-iconbtn td-activity-open tooltip tooltip-left"
                  data-activity-open
                  :aria-label="$t('activity.open', item.identifier)"
                  :data-tip="$t('activity.open', item.identifier)"
                  @click.stop="openItem(item)"
                >
                  <svg class="td-icon td-icon-sm" viewBox="0 0 24 24" aria-hidden="true" focusable="false"><path d="M4 4h16v16H4zM15 4v16" /></svg>
                </button>
                <details class="collapse td-activity-detail" data-activity-detail>
                  <summary class="collapse-title">
                    <span
                      v-if="item.burst"
                      data-activity-burst-count-label
                      data-i18n="activity.burstCount"
                      :data-i18n-arg="item.burst.count"
                    >{{ $t("activity.burstCount", item.burst.count) }}</span>
                    <span v-else data-i18n="activity.detail.changes">{{ $t("activity.detail.changes") }}</span>
                  </summary>
                  <ul class="collapse-content td-activity-changes">
                    <li
                      v-for="(entry, position) in detailLines(item)"
                      :key="`${item.id}-${position}`"
                      class="td-activity-change"
                      :data-activity-change="entry.lines[0]?.kind ?? item.event"
                      :data-activity-burst-item="entry.member ? '' : undefined"
                      :data-at="entry.member ? entry.member.at : undefined"
                    >
                      <template v-for="(line, at) in entry.lines" :key="at">
                        <!-- The field label is copy, not a hook: the change line's
                             own `[data-activity-change]` already names the kind,
                             and B26's `data-activity-*` list is closed at 40. -->
                        <span class="td-activity-change-field">{{ $t(line.field) }}</span>
                        <span v-if="line.transition" class="td-activity-change-value td-mono td-activity-transition">
                          <span class="status td-status-dot" :data-status="line.transition.from" aria-hidden="true"></span>
                          <span :data-i18n="`status.${line.transition.from}`">{{ $t(`status.${line.transition.from}`) }}</span>
                          <span aria-hidden="true">→</span>
                          <span class="status td-status-dot" :data-status="line.transition.to" aria-hidden="true"></span>
                          <span :data-i18n="`status.${line.transition.to}`">{{ $t(`status.${line.transition.to}`) }}</span>
                        </span>
                        <span v-else-if="line.tokens" class="td-activity-change-value">
                          <span v-for="token in line.tokens" :key="token" class="badge td-chip">{{ token }}</span>
                        </span>
                        <span v-else class="td-activity-change-value">{{ line.value }}</span>
                      </template>
                    </li>
                  </ul>
                </details>
              </div>
            </li>

            <!-- B26.3 · the unread boundary, inside the day group that holds it and
                 directly after the last unread row: everything above the line is new,
                 and a filter that hides a row takes its own boundary with it. -->
            <li v-if="day.boundary === index" class="td-activity-unread-divider" data-activity-unread-divider>
              <span class="td-activity-unread-rule" aria-hidden="true"></span>
              <span class="td-activity-unread-text" data-i18n="activity.unread">{{ $t("activity.unread") }}</span>
              <span class="badge badge-sm td-activity-unread-count" data-activity-unread-count>{{ unreadCount }}</span>
              <span class="td-activity-unread-rule" aria-hidden="true"></span>
            </li>
          </template>
        </ol>
      </section>

      <!-- B26.5 · the two empty states. Both are **resident** and mutually
           exclusive by the `hidden` attribute (never by `v-if`): the project one
           means no admissible event exists, the filter one that none of them
           match, and the resting document carries both — which is what makes the
           pair machine-checkable and is the same two-state reading B05/B12 use.

           R17 — each opens on the same brand mark B12 draws on an empty board,
           at the empty states' own `td-logo-lg` size, and both now wear the
           `-lg` box (the design's R17 revision puts both on B12's footing: gap
           12px, padding 40px 24px, title 14px, hint 12px — the size split the
           two variants used to carry is gone). The two are still told apart by
           their **copy and their button**, not by their size: the project one
           carries title + hint and **no control** (there is no filter in effect
           to clear, so a "reset" there would point at a filter that does not
           exist), the filter one adds `[data-activity-empty-reset]`.

           Each wears the design's own class list, byte for byte: `td-empty
           td-empty-lg td-activity-empty` for both. The utilities they carried
           instead had drifted from `.td-empty` on four of its properties, and
           the `-lg` variant's 40px/24px block is not reachable from `p-4` at
           all. See `.td-empty` in `app.css`.

           The project variant reads the store's `projectEmpty` rather than the
           derivation's `emptyKind` alone, so "nothing admissible" only becomes
           the answer once the ledger has actually been read — see that
           derivation's note in `stores/activity.js`. -->
      <div
        class="td-empty td-empty-lg td-activity-empty"
        data-activity-empty
        data-activity-empty-kind="project"
        :hidden="loadingNow || !projectEmpty"
      >
        <!-- The brand mark stands in for a generic empty glyph. Its two lead
             meerkats drop to `--brand-text-3` (the design's `--color-td-ink-3`)
             so the on-duty sentinel and its watch signal stay the only lit
             elements on the surface. Its own face-mask id keeps the document's
             mask ids unique — the board's empty state and the top bar's mark are
             resident at the same time. -->
        <svg class="td-logo td-logo-lg" viewBox="0 0 32 32" aria-hidden="true" focusable="false">
          <defs>
            <mask id="face-knockout-b-lg" maskUnits="userSpaceOnUse" x="0" y="0" width="32" height="32">
              <rect x="0" y="0" width="32" height="32" fill="#FFFFFF" />
              <g fill="#000000">
                <circle cx="6.4" cy="20" r="0.42" />
                <circle cx="8" cy="20" r="0.42" />
                <rect x="6.84" y="21.05" width="0.72" height="0.2" rx="0.1" />
                <circle cx="15.2" cy="14.8" r="0.42" />
                <circle cx="16.8" cy="14.8" r="0.42" />
                <rect x="15.64" y="15.85" width="0.72" height="0.2" rx="0.1" />
                <circle cx="24" cy="12" r="0.42" />
                <circle cx="25.6" cy="12" r="0.42" />
                <rect x="24.44" y="13.05" width="0.72" height="0.2" rx="0.1" />
              </g>
            </mask>
          </defs>
          <g mask="url(#face-knockout-b-lg)">
            <g fill="var(--brand-text-3)">
              <rect x="4.6" y="17.6" width="5.2" height="9.4" rx="2.6" />
              <circle cx="7.2" cy="20.2" r="2.6" />
              <circle cx="4.8" cy="19.3" r="1.2" />
              <circle cx="9.6" cy="19.3" r="1.2" />
            </g>
            <g fill="var(--brand-text-3)">
              <rect x="13.4" y="12.4" width="5.2" height="14.6" rx="2.6" />
              <circle cx="16" cy="15" r="2.6" />
              <circle cx="13.6" cy="14.1" r="1.2" />
              <circle cx="18.4" cy="14.1" r="1.2" />
            </g>
            <g fill="var(--color-primary)">
              <rect x="22.2" y="9.6" width="5.2" height="17.4" rx="2.6" />
              <circle cx="24.8" cy="12.2" r="2.6" />
              <circle cx="22.4" cy="11.3" r="1.2" />
              <circle cx="27.2" cy="11.3" r="1.2" />
            </g>
          </g>
          <circle cx="24.8" cy="3.4" r="2.1" fill="var(--color-primary)" />
        </svg>
        <span class="td-empty-title" data-i18n="activity.empty.project.title">{{ $t("activity.empty.project.title") }}</span>
        <span class="td-empty-hint" data-i18n="activity.empty.project.hint">{{ $t("activity.empty.project.hint") }}</span>
      </div>

      <div
        class="td-empty td-empty-lg td-activity-empty"
        data-activity-empty
        data-activity-empty-kind="filter"
        :hidden="loadingNow || feed.emptyKind !== 'filter'"
      >
        <!-- Same mark, its own mask id (this block is resident beside the
             project one, so the two cannot share `face-knockout-b-lg`). -->
        <svg class="td-logo td-logo-lg" viewBox="0 0 32 32" aria-hidden="true" focusable="false">
          <defs>
            <mask id="face-knockout-c-lg" maskUnits="userSpaceOnUse" x="0" y="0" width="32" height="32">
              <rect x="0" y="0" width="32" height="32" fill="#FFFFFF" />
              <g fill="#000000">
                <circle cx="6.4" cy="20" r="0.42" />
                <circle cx="8" cy="20" r="0.42" />
                <rect x="6.84" y="21.05" width="0.72" height="0.2" rx="0.1" />
                <circle cx="15.2" cy="14.8" r="0.42" />
                <circle cx="16.8" cy="14.8" r="0.42" />
                <rect x="15.64" y="15.85" width="0.72" height="0.2" rx="0.1" />
                <circle cx="24" cy="12" r="0.42" />
                <circle cx="25.6" cy="12" r="0.42" />
                <rect x="24.44" y="13.05" width="0.72" height="0.2" rx="0.1" />
              </g>
            </mask>
          </defs>
          <g mask="url(#face-knockout-c-lg)">
            <g fill="var(--brand-text-3)">
              <rect x="4.6" y="17.6" width="5.2" height="9.4" rx="2.6" />
              <circle cx="7.2" cy="20.2" r="2.6" />
              <circle cx="4.8" cy="19.3" r="1.2" />
              <circle cx="9.6" cy="19.3" r="1.2" />
            </g>
            <g fill="var(--brand-text-3)">
              <rect x="13.4" y="12.4" width="5.2" height="14.6" rx="2.6" />
              <circle cx="16" cy="15" r="2.6" />
              <circle cx="13.6" cy="14.1" r="1.2" />
              <circle cx="18.4" cy="14.1" r="1.2" />
            </g>
            <g fill="var(--color-primary)">
              <rect x="22.2" y="9.6" width="5.2" height="17.4" rx="2.6" />
              <circle cx="24.8" cy="12.2" r="2.6" />
              <circle cx="22.4" cy="11.3" r="1.2" />
              <circle cx="27.2" cy="11.3" r="1.2" />
            </g>
          </g>
          <circle cx="24.8" cy="3.4" r="2.1" fill="var(--color-primary)" />
        </svg>
        <span class="td-empty-title" data-i18n="activity.empty.filter.title">{{ $t("activity.empty.filter.title") }}</span>
        <span class="td-empty-hint" data-i18n="activity.empty.filter.hint">{{ $t("activity.empty.filter.hint") }}</span>
        <button
          type="button"
          class="btn btn-outline btn-sm"
          data-activity-empty-reset
          data-i18n="activity.empty.filter.reset"
          @click="onReset"
        >{{ $t("activity.empty.filter.reset") }}</button>
      </div>
    </div>

    <!-- B26.6 · Load older. It unfolds the next page of day groups and retires when
         there is nothing older; on an empty project it never appears. -->
    <div class="td-activity-foot" :hidden="!feed.hasMore">
      <button type="button" class="btn btn-ghost btn-sm" data-activity-more data-i18n="activity.more" @click="loadOlder">
        {{ $t("activity.more") }}
      </button>
    </div>
  </section>
</template>
