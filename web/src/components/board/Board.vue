<script setup>
/**
 * B05 · Board.
 *
 * The seven columns (one per status, in board order), the no-results empty state
 * (B12) when the active filters match nothing, and the **single shared** move
 * menu (auxiliary hooks `[data-move-menu]` / `[data-move-to]`) that every card's
 * kebab opens — the keyboard fallback for dragging. The board is the document's
 * only horizontal scroll container.
 *
 * R10 ① — the view holds exactly one of two states, named by
 * `[data-board-view][data-board-state]`: `data` (the board itself) or `empty`
 * (the board-level no-results block). Both members are the state root's **direct
 * children**, and the pair is made exclusive by a rule that reads the attribute
 * (`app.css`), not by swapping one element at a time — so the resting document
 * is already consistent. The condition is `shown === 0`, which covers both
 * ways a board can be bare: a filter that matches nothing, and a project with
 * no cards at all. The previous `total > 0 && shown === 0` covered only the
 * first, so a genuinely empty project drew seven bare columns with the
 * no-results block hidden behind them.
 *
 * The column-level empty (`data-empty-kind="column"`, one per bare column) is
 * **not** a member: it states that one column is bare, and counting it at the
 * view level would double it.
 */
import { computed, onBeforeUnmount, ref, watch } from "vue";

import {
  allowedTargets,
  board,
  boardEmpty,
  boardFilterKey,
  columns,
  currentProjectActive,
  loadMoreColumn,
  loadTasks,
  moveTask,
  openDetail,
  projectLoading,
  resetFilters,
} from "../../stores/board.js";
import { t } from "../../i18n/index.js";
import { STATUS } from "../../lib/board-enums.js";
import { askConfirm } from "../../stores/confirm.js";
import { closeMoveMenu, moveMenu, openCreateTask, pushToast, view } from "../../stores/ui.js";
import Column from "./Column.vue";

const dragging = ref(null);

/**
 * R10 ① — the view's two states. `empty ⇔ no card is visible`, read through the
 * store's `boardEmpty`, which also asks whether this project has been read: a
 * board that has not been read is not an empty board, and the count alone cannot
 * tell the two apart (T-20261013-160505 — see that derivation's note).
 */
const boardState = computed(() => (boardEmpty.value ? "empty" : "data"));

/**
 * The board's own loading window — the current project's task read, not a
 * view-entry beat. `data-view-loading` is the probe (and what `aria-busy`
 * follows); the cards themselves are replaced inside each `Column`, so the seven
 * columns and their headers stay put while the skeleton fills their bodies.
 * `data-board-state` deliberately keeps its two values: a loading board is still
 * in the `data` state — it has simply not read yet.
 */
const loadingNow = computed(() => projectLoading.value);

/**
 * The move menu offers exactly the human-facing subset (`UI_TRANSITIONS`) from
 * the card's *own* status — never the whole vocabulary with the impossible ones
 * included. A control that cannot succeed is not offered; the domain remains
 * the authority for anything wider. A zero-target card never opens this menu
 * (its kebab is disabled in `Card.vue`), so `moveRows` is only read non-empty.
 */
const moveRows = computed(() => {
  const task = moveMenu.value?.task;
  const rows = allowedTargets(task?.status).map((target) => ({
    status: target,
    current: false,
    disabled: false,
    reason: null,
  }));
  // TP-0852 — in a paused/archived project, show a disabled `in_progress` row
  // with an explicit claim-blocked explanation while keeping all other legal
  // transitions available.
  if (task?.status === STATUS.TODO && !currentProjectActive.value) {
    rows.unshift({
      status: STATUS.IN_PROGRESS,
      current: false,
      disabled: true,
      reason: t("error.projectNotActive"),
    });
  }
  return rows;
});

function onDragStart(task, event) {
  dragging.value = task.id;
  if (event?.dataTransfer) {
    event.dataTransfer.effectAllowed = "move";
    event.dataTransfer.setData("text/plain", task.identifier);
  }
}
function onDragEnd() {
  dragging.value = null;
}

/**
 * TP-0125 — a `canceled` target is the one destructive move a person drives
 * from the board, so it asks first. The write is the same `moveTask` either
 * way; its own failure path (a toast in the reader's language) is what reports
 * a refusal, so the confirmation never wraps it in a swallow.
 */
function requestMove(task, status) {
  if (status !== STATUS.CANCELED) {
    moveTask(task, status).catch(() => {});
    return;
  }
  askConfirm({
    titleKey: "confirm.cancelCard.title",
    bodyKey: "confirm.cancelCard.body",
    actionKey: "confirm.cancelCard.action",
    run: () => moveTask(task, STATUS.CANCELED).catch(() => {}),
  });
}

function onDrop(status, event) {
  const identifier = dragging.value ?? event?.dataTransfer?.getData("text/plain");
  const task = board.tasks.find((item) => item.id === identifier || item.identifier === identifier);
  dragging.value = null;
  if (!task || task.status === status) return;
  // TP-0852 — dragging a `todo` card into `in_progress` in a paused/archived
  // project is refused with an explicit toast explaining why claims are blocked.
  if (task.status === STATUS.TODO && status === STATUS.IN_PROGRESS && !currentProjectActive.value) {
    pushToast(t("error.projectNotActive"), "danger");
    return;
  }
  // The drop is a move command; it may not express the audited reopen edge
  // (which needs a reason), so an illegal or terminal target is simply not a
  // drop. Keeping the guard here means a terminal card cannot send a move the
  // server would refuse for a missing reason.
  if (!allowedTargets(task.status).includes(status)) return;
  requestMove(task, status);
}

function openCard(task) {
  openDetail(task.identifier);
}

function chooseMove(row) {
  const task = moveMenu.value?.task;
  if (row.disabled) return;
  closeMoveMenu();
  if (!task || task.status === row.status) return;
  requestMove(task, row.status);
}

function clearFilters() {
  // R11 ① — the no-results block's own Clear is the bar's reset, without the
  // toast. Both call the store's one `resetFilters()` (TP-0235 round 2: this
  // block kept its own copy and missed the Kind field, so a kind-only filter
  // could not be cleared from the empty board).
  resetFilters();
}

// The move menu belongs to the board view; leaving it (or the board emptying)
// must not leave a floating menu behind.
watch(view, closeMoveMenu);

/* ---------------------------------------------------------- column paging */

/** One keystroke per pause, not one board read per letter. */
const RELOAD_DEBOUNCE_MS = 250;
let reloadTimer = null;
/**
 * A re-read was asked for while one was already in flight. It must not be lost:
 * the in-flight read is for the *old* filters, and dropping the request would
 * leave the board with pages and totals no one asked for.
 */
let reloadPending = false;

/**
 * Re-read the seven columns for the current filters. The board is server-filtered
 * since it pages by status: a filter change is a new reading, not a client-side
 * narrowing of the pages already loaded. The debounce is the search box's (every
 * other control is a single press, and 250 ms is invisible there).
 */
function scheduleBoardReload() {
  if (reloadTimer !== null) clearTimeout(reloadTimer);
  reloadTimer = setTimeout(() => {
    reloadTimer = null;
    if (view.value !== "board") return;
    if (board.loading) {
      reloadPending = true;
      return;
    }
    // A project switch or a view entry may have started the same read already.
    if (board.readKey === boardFilterKey()) {
      reloadPending = false;
      return;
    }
    reloadPending = false;
    loadTasks({ keep: true }).catch(() => {
      // `board.error` is the shell's B17 surface.
    });
  }, RELOAD_DEBOUNCE_MS);
}

watch(boardFilterKey, () => {
  if (view.value === "board") scheduleBoardReload();
});

/** A re-read held back by an in-flight one runs as soon as that read ends. */
watch(
  () => board.loading,
  (loading) => {
    if (loading || !reloadPending) return;
    reloadPending = false;
    if (view.value === "board" && board.readKey !== boardFilterKey()) scheduleBoardReload();
  },
);

/**
 * The list view's filters are server-side too and do not touch the board's
 * reading. Entering the board therefore re-reads only when its own reading was
 * taken under different filters.
 */
watch(view, (next) => {
  if (next !== "board") return;
  if (board.loading) {
    reloadPending = true;
    return;
  }
  if (board.readKey !== boardFilterKey()) scheduleBoardReload();
});

onBeforeUnmount(() => {
  if (reloadTimer !== null) clearTimeout(reloadTimer);
});

/** A column's sentinel asked for its next page. */
function onMore(status) {
  loadMoreColumn(status).catch(() => {
    // The column keeps `column.error` and offers the retry seat.
  });
}
</script>

<template>
  <!-- R10 ① — the board view's state root. Its two members are its own direct
       children (`[data-board]` and the no-results block), and switching the view
       away takes the **whole** root out — hiding only the board would strand the
       board-level empty state above the list. -->
  <div
    data-board-view
    :data-board-state="boardState"
    :data-view-loading="loadingNow ? 'true' : 'false'"
    :aria-busy="loadingNow ? 'true' : 'false'"
    :hidden="view !== 'board'"
  >
    <div class="flex min-h-0 min-w-0 flex-1 items-stretch gap-4 overflow-x-auto overflow-y-hidden pb-1" data-board :hidden="boardState === 'empty'">
      <Column
        v-for="column in columns"
        :key="column.status"
        :column="column"
        :dragging="dragging"
        :loading="loadingNow"
        @open="openCard"
        @drop="onDrop"
        @dragstart="onDragStart"
        @dragend="onDragEnd"
        @add="openCreateTask"
        @more="onMore"
      />

      <ul
        v-if="moveMenu && moveRows.length"
        class="td-details-menu menu"
        data-move-menu
        :style="{ position: 'fixed', top: `${moveMenu.top}px`, left: `${moveMenu.left}px` }"
      >
        <li v-for="row in moveRows" :key="row.status" :class="{ 'menu-disabled': row.disabled }">
          <button
            type="button"
            data-move-to
            :data-status="row.status"
            :data-move-disabled="row.disabled ? 'project-not-active' : undefined"
            :disabled="row.disabled"
            :aria-current="row.current ? 'true' : 'false'"
            @click="chooseMove(row)"
          >
            <span class="flex flex-col text-left">
              <span>{{ $t(`status.${row.status}`) }}</span>
              <span v-if="row.reason" class="text-[11px] text-(--brand-text-3)" data-move-disabled-reason>{{ row.reason }}</span>
            </span>
          </button>
        </li>
      </ul>
    </div>

    <!-- B12 · the large no-results empty state — the `empty` member. It stays
         **in the document** while the board has cards (`hidden`, exactly as the
         prototype states it), so the hook and its Sentinel Watch mark exist at
         rest and only the attribute changes when the board empties. It is a
         sibling of `[data-board]`, not a child: the board is the document's only
         horizontal scroller, and a board-level state does not scroll with the
         columns.

         Its face is the design's own `.td-empty .td-empty-lg` — the pair the
         prototype ships (`design/prototype/index.html`, B12) and the pair the
         contract's B12 note names, rather than the six utilities this block
         carried (which drifted: `gap-1`'s 4px over the design's 12px, `p-10`'s
         40px all round over 40px 24px, `rounded-lg`'s 8px over `--r-md`'s 6px).
         See `.td-empty` in `app.css`. -->
    <div
      class="td-empty td-empty-lg"
      data-empty
      data-empty-kind="no-results"
      :hidden="boardState !== 'empty'"
    >
      <!-- The brand mark stands in for a generic no-results glyph. Its two lead
           meerkats drop to `--brand-text-3` (the design's `--color-td-ink-3`) so
           the on-duty sentinel and its watch signal stay the only lit elements
           on an empty board. Its own face-mask id keeps the document's mask ids
           unique — the top bar's mark is rendered at the same time.

           R17 — the mark reads its size from the design's own `td-logo-lg`
           (28px) rather than the `size-7 shrink-0` utility pair, so all four
           empty states open on the same class list the design states and the
           three added this round are not a second idiom. `size-7` was already
           28px and `shrink-0` already `flex: none`, so nothing here moved: the
           swap is `web/src/styles/app.css`'s ported rule for the same
           numbers. -->
      <svg class="td-logo td-logo-lg" viewBox="0 0 32 32" aria-hidden="true" focusable="false">
        <defs>
          <mask id="face-knockout-a-lg" maskUnits="userSpaceOnUse" x="0" y="0" width="32" height="32">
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
        <g mask="url(#face-knockout-a-lg)">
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
      <span class="td-empty-title" data-i18n="noResults.title">{{ $t("noResults.title") }}</span>
      <span class="td-empty-hint" data-i18n="noResults.hint">{{ $t("noResults.hint") }}</span>
      <!-- The Clear button carries the same static seat as the two lines above
           it (`data-i18n`, B12's `noResults.clear`), so the block's whole copy is
           addressable by key on the document rather than only through the render
           — T-20261013-184103-2 F2. Its press is `clearFilters` here: the design's
           own control wears `[data-filter-clear]` too, but that hook is B04's and
           the bar scopes it to `[data-filters]`, so this block is not its second
           carrier. -->
      <button type="button" class="btn btn-outline btn-sm" data-i18n="noResults.clear" @click="clearFilters">{{ $t("noResults.clear") }}</button>
    </div>
  </div>
</template>
