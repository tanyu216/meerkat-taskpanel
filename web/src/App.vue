<script setup>
/**
 * B01 · App shell.
 *
 * The two-area grid (`.td-shell`: topbar across, sidebar beside main), plus the
 * one instance of each overlay the board owns: the detail drawer (B09), the two
 * create dialogs (B10/B11), the access panel (B19) and the toast region (B14).
 * It wires the board store up on mount and owns the two document-level rules:
 * the Escape that closes whichever overlay is on top, and R9's **light dismiss**
 * for floating controls.
 */
import { computed, onMounted, onUnmounted } from "vue";

import { installAnchoredMenus } from "./lib/anchored-menu.js";
import { closeFloatingControls, installLightDismiss } from "./lib/light-dismiss.js";
import {
  PROJECT_STATUS,
  board,
  closeDetail,
  currentProject,
  currentProjectStatus,
  initBoard,
  reloadConflict,
  updateProjectStatus,
} from "./stores/board.js";
import { confirm, dismissConfirm } from "./stores/confirm.js";
import { applyLocation } from "./stores/route.js";
import { accessOpen, closeMoveMenu, createProjectOpen, createTaskOpen, moveMenu, view } from "./stores/ui.js";

import FiltersBar from "./components/board/FiltersBar.vue";
import Board from "./components/board/Board.vue";
import ListView from "./components/board/ListView.vue";
import ActivityView from "./components/board/ActivityView.vue";
import WaitingView from "./components/board/WaitingView.vue";
import AgentsView from "./components/board/AgentsView.vue";
import Sidebar from "./components/shell/Sidebar.vue";
import TopBar from "./components/shell/TopBar.vue";
import ToastRegion from "./components/shell/ToastRegion.vue";
import DetailDrawer from "./components/detail/DetailDrawer.vue";
import ConfirmDialog from "./components/common/ConfirmDialog.vue";
import CreateTaskModal from "./components/create/CreateTaskModal.vue";
import CreateProjectModal from "./components/create/CreateProjectModal.vue";
import AccessPanel from "./components/review/AccessPanel.vue";

/**
 * R9 ①/② — the light-dismiss rule lives in `lib/light-dismiss.js`; the shell only
 * wires it into the lifecycle it already owns. The Escape branch **appends** to
 * the one `keydown` binding rather than registering a second: the floating
 * controls are the lightest layer, so they go down alongside whichever overlay is
 * on top, exactly as the prototype's own Escape arm does
 * (`design/prototype/app.js`: clear every member, then close the
 * detail / states / access surfaces).
 */
function onKeydown(event) {
  if (event.key !== "Escape" || event.defaultPrevented) return;
  // TP-0125 — the confirmation is the topmost layer: Escape keeps the card
  // (the safe choice) before it dismisses anything underneath.
  if (confirm.open) return dismissConfirm();
  closeFloatingControls(document);
  if (moveMenu.value) return closeMoveMenu();
  if (createTaskOpen.value) return (createTaskOpen.value = false);
  if (createProjectOpen.value) return (createProjectOpen.value = false);
  if (accessOpen.value) return (accessOpen.value = false);
  if (board.drawerState === "open") return closeDetail();
}

let uninstallLightDismiss = () => {};
/**
 * The filter bar's `overflow-x: auto` clip its own dropdown panels. The menus
 * are anchored to the viewport instead (`lib/anchored-menu.js`), so a panel is
 * what a press paints rather than a 32px-clipped sliver.
 */
let uninstallAnchoredMenus = () => {};

/**
 * The columns page, so the board is no longer a bounded working set. The one
 * read that still has a ceiling is the non-terminal queue read the waiting and
 * acceptance views need; if it hit that ceiling (or failed), those queues may be
 * missing cards and the banner says so where the consequence is visible: the
 * board and the waiting view. The list and activity views have their own
 * surfaces.
 */
const showTruncationBanner = computed(() =>
  view.value === "waiting"
    ? board.inboxIncomplete
    : view.value === "board" && board.activeIncomplete,
);
const truncatedCount = computed(() =>
  view.value === "waiting" ? board.inboxTotal : board.activeTotal,
);

const showProjectStatusBanner = computed(
  () =>
    Boolean(currentProject.value) &&
    (view.value === "board" || view.value === "list") &&
    currentProjectStatus.value !== PROJECT_STATUS.ACTIVE,
);

function restoreCurrentProject() {
  if (!currentProject.value) return;
  updateProjectStatus(currentProject.value.id, PROJECT_STATUS.ACTIVE).catch(() => {});
}

/**
 * R16 §4.2/§4.3 — the address's own two events. The reader is shared, so a deep
 * link and a back press take one code path and cannot drift apart; the wrapper
 * exists because `applyLocation()` takes a `location`, and a `popstate` listener
 * would otherwise be handed the event in its place.
 */
function onPopState() {
  applyLocation();
}

onMounted(() => {
  globalThis.addEventListener?.("keydown", onKeydown);
  uninstallLightDismiss = installLightDismiss(document);
  uninstallAnchoredMenus = installAnchoredMenus(document);
  // The boot itself is an "an address arrived" event (§4.3): resolve the address
  // this document was opened on — a deep link, a refresh, the bare `/` — before
  // the board's first read, so the view is the address's from the first paint.
  // The children's own mount hooks (the feed's view watcher) have already run by
  // the time this shell hook does, which is what lets a `/activity` deep link
  // come up with its ledger rather than an unread empty state (§4.3 step 6).
  applyLocation();
  globalThis.addEventListener?.("popstate", onPopState);
  initBoard();
});
onUnmounted(() => {
  globalThis.removeEventListener?.("keydown", onKeydown);
  globalThis.removeEventListener?.("popstate", onPopState);
  uninstallLightDismiss();
  uninstallAnchoredMenus();
});
</script>

<template>
  <div class="td-shell" data-app-shell>
    <TopBar />
    <Sidebar />

    <main class="[grid-area:main] flex min-h-0 min-w-0 flex-col gap-3 overflow-auto py-5 px-6 max-[980px]:p-4">
      <FiltersBar />

      <div
        v-if="showProjectStatusBanner"
        class="td-project-status-banner"
        data-project-status-banner
        :data-project-status="currentProjectStatus"
        role="status"
      >
        <svg class="td-icon size-4 shrink-0" viewBox="0 0 24 24" aria-hidden="true" focusable="false">
          <path v-if="currentProjectStatus === PROJECT_STATUS.PAUSED" d="M8 5h3v14H8zM13 5h3v14h-3z" />
          <path v-else d="M3 6h18v4H3zM5 10v10h14V10M10 14h4" />
        </svg>
        <span class="flex-1 text-[13px]" data-project-status-banner-text>
          {{ currentProjectStatus === PROJECT_STATUS.PAUSED ? $t("project.status.banner.paused") : $t("project.status.banner.archived") }}
        </span>
        <button
          type="button"
          class="btn btn-sm"
          :class="currentProjectStatus === PROJECT_STATUS.PAUSED ? 'btn-warning' : 'btn-outline'"
          data-project-status-restore
          @click="restoreCurrentProject"
        >
          {{ currentProjectStatus === PROJECT_STATUS.PAUSED ? $t("project.status.resume") : $t("project.status.unarchive") }}
        </button>
      </div>

      <!-- B17 · the document's single error state — a load failure. The contract
           allows exactly one `[data-error-state]` in the document; it used to be
           demonstrated inside B18 (the states gallery), which was a design
           demonstration and is gone, so the invariant now rides on the real
           surface. Rendered `hidden` at rest, exactly as the prototype states
           the state, so the one element is always the one element.

           Its face is the design's `.td-error`: the danger-coloured glyph over
           the centred title/hint/Retry stack, one hairline and `--r-md`. It had
           been a left-aligned, border-less `m-4` box whose title and hint were
           14px/12px — the *large* empty state's type — so the surface the design
           reserves for a failure read like a card of body copy. The surface
           colour stays this app's `bg-error/12` (R10's registered deviation from
           the design's flat danger-soft) and the separation from the filter bar
           stays `main`'s own 12px row gap, which is why the box carries no
           margin of its own. -->
      <div class="alert alert-vertical td-error bg-error/12" data-error-state role="alert" :hidden="!board.error">
        <!-- the glyph the design puts on this surface (`.td-error > .td-icon`),
             coloured from daisyUI's `--color-error` — the same `#c0392b` the
             prototype's danger icon reads, with no literal in either file. -->
        <svg class="td-icon size-5" viewBox="0 0 24 24" aria-hidden="true" focusable="false">
          <path d="M12 4 3 20h18L12 4ZM12 10v4M12 17h.01" />
        </svg>
        <span class="td-empty-title" data-i18n="error.title">{{ $t("error.title") }}</span>
        <span class="td-empty-hint" data-i18n="error.hint">{{ $t("error.hint") }}</span>
        <button type="button" class="btn btn-outline btn-sm" data-error-retry data-i18n="error.retry" @click="initBoard">{{ $t("error.retry") }}</button>
      </div>

      <!-- Visible conflict prompt (F4): the change was reverted, not applied.
           There is no prototype counterpart — the prototype has no concurrent
           writers — so it is a written deviation (surface-disposition.md #2),
           and `data-conflict` is the semantic hook that makes it machine-visible
           rather than a class name only. -->
      <div
        v-if="board.conflict"
        class="flex flex-col gap-2 px-4 py-3 m-3 border border-error rounded-lg bg-error/10"
        data-conflict
        role="alert"
        :data-conflict-identifier="board.conflict.identifier"
      >
        <strong>{{ $t("conflict.title") }}</strong>
        <span class="text-[12px]">{{ $t("conflict.hint") }}</span>
        <span class="td-mono text-(--brand-text-3)">{{ board.conflict.identifier }}</span>
        <div class="flex gap-2">
          <button type="button" class="btn btn-primary btn-sm" @click="reloadConflict">{{ $t("conflict.reload") }}</button>
          <button type="button" class="btn btn-ghost btn-sm" @click="board.conflict = null">{{ $t("conflict.dismiss") }}</button>
        </div>
      </div>

      <!-- The queue-read banner. The prototype has no network and no bounded
           read; this is an implementation-only state, recorded as a deviation
           rather than added to the design oracle. Since the board pages by
           status, the only read that can be incomplete is the non-terminal
           queue read, so the banner's kind has one value: `active`. It renders
           hidden at rest so the document always carries the same one hook. -->
      <div
        class="flex flex-col gap-1 px-4 py-2 border border-warning/50 rounded-lg bg-warning/10"
        data-board-truncated
        role="status"
        :hidden="!showTruncationBanner"
        data-truncated-kind="active"
        :data-truncated-total="board.taskTotal"
        :data-truncated-active="truncatedCount"
      >
        <strong class="text-[13px]" data-i18n="board.truncated.title">{{ $t("board.truncated.title") }}</strong>
        <span class="text-[12px]" data-i18n="board.truncated.hint" :data-i18n-arg="truncatedCount">
          {{ $t("board.truncated.hint", truncatedCount) }}
        </span>
        <span class="text-[12px] text-(--brand-text-2)" data-i18n="board.truncated.active">
          {{ $t("board.truncated.active") }}
        </span>
      </div>

      <Board v-show="view === 'board'" />
      <ListView v-show="view === 'list'" />
      <!-- R12x · B26 — the project's ledger. The sidebar's third destination,
           beside the board and the list, and a nav view rather than a third value
           of the top bar's frozen `board | list` toggle (DESIGN.md §29.2). -->
      <ActivityView v-show="view === 'activity'" />
      <!-- M1 · the 「等你回复」view. A nav destination, not a third value of the
           top bar's `board | list` toggle (that domain is frozen). -->
      <WaitingView v-show="view === 'waiting'" />
      <!-- TP-0613 / TP-0614 · B28 Agents view — the fifth nav destination,
           beside board, list, activity and waiting. -->
      <AgentsView v-show="view === 'agents'" />

      <!-- The manual `?after=` resync used to sit here as a lone button in a
           second `.td-filters` strip, then in the Access panel (B19); it has
           been removed from the UI entirely. The transport's automatic
           reconnect still replays from the cursor with `?after=`. -->
    </main>

    <DetailDrawer />
    <ConfirmDialog />
    <CreateTaskModal />
    <CreateProjectModal />
    <AccessPanel />
    <ToastRegion />
  </div>
</template>
