<script setup>
/**
 * B27 · the global inbox desk (TP-0661, re-pinned from R12x).
 *
 * The sidebar's fourth destination (`/waiting`): board-wide, never scoped to
 * `currentProjectId`. Its subject is the human — every card across every active
 * project whose ball is on the reader's side, grouped by the three domain
 * reasons (`question` / `blocked` / `acceptance`), with oldest waits first
 * inside each group and a category tab strip for pure appearance filtering
 * (`design/specs/cross-project-waiting.md` §4, A direction + C's duty board and
 * inline reply seat).
 *
 * Five design rules hold together:
 *
 *   * **One board-wide reading.** Every row, the per-project pulse rail, the
 *     zero-state duty board, the nav pill and the sidebar project waiting
 *     badges derive from `board.inboxTasks` — one read (`GET /api/v1/tasks?active=1`
 *     without `project_id`), never narrowed by board filters or the sidebar
 *     assignee.
 *   * **Project badge on every row.** `[data-waiting-project]` carries the
 *     project's effective prefix and name resolved from `board.projects`.
 *   * **Single wait-age threshold rule.** `waitAgeOf` maps `row.since` onto
 *     `fresh | warn (>12h) | stale (>72h)` on `[data-waiting-item]`; the
 *     stylesheet colours `[data-waiting-since]` from `--color-warning` /
 *     `--color-error` with zero new tokens.
 *   * **Inline reply seat on `question` rows.** `[data-waiting-reply]` posts
 *     through `addComment(row.identifier, body)` (the existing answer chain)
 *     and re-reads the inbox immediately; every row's opener and body still
 *     land in B09 on `row.tab` (`activity` or `acceptance`).
 *   * **Duty board at zero.** When zero items wait, `[data-waiting-empty]`
 *     keeps B12's `-lg` hero box and `[data-waiting-duty]` prints every
 *     project's running / in-review / todo counts plus its next claimable card.
 */
import { computed, reactive, ref, watch } from "vue";

import {
  WAITING_REASON_KINDS,
  acceptanceRowsFrom,
  annotateProject,
  mergeWaitingRows,
  projectPulse,
  pulseTotalsOf,
  waitAgeOf,
  waitingRows,
  waitingSummaryOf,
  waitingWatchlistOf,
} from "../../lib/waiting-queue.js";
import {
  acceptanceTasks,
  addComment,
  board,
  loadInboxTasks,
  loadWaitingPayloads,
  openDetail,
  selectProject,
  visibleProjects,
  waitingByProject,
  waitingTasks,
} from "../../stores/board.js";
import { navigate } from "../../stores/route.js";
import { view } from "../../stores/ui.js";

/** Pure appearance filter for the inbox desk: `all` or one of the three reason kinds. */
const activeTab = ref("all");

/** Per-card inline reply draft and in-flight lock, keyed by `row.id`. */
const replyDrafts = reactive({});
const replyBusy = reactive({});

/**
 * The board-wide queue: awaiting questions, blocked decisions and human
 * acceptances, oldest first, each annotated with its project badge and wait
 * age band (`fresh | warn | stale`).
 */
const rows = computed(() =>
  annotateProject(
    mergeWaitingRows(
      waitingRows(waitingTasks.value, board.waitingPayload),
      acceptanceRowsFrom(acceptanceTasks.value),
    ),
    board.projects,
  ).map((row) => ({ ...row, age: waitAgeOf(row.since) })),
);

/**
 * The payloads load as soon as an awaiting or blocked-decision card exists,
 * regardless of which project or view is up, so `since` and the first-sentence
 * ask are ready before the reader switches to `/waiting`.
 */
const awaitingIds = computed(() => waitingTasks.value.map((task) => task.id).join(","));
watch(awaitingIds, () => loadWaitingPayloads(), { immediate: true });

const isEmpty = computed(() => rows.value.length === 0);

/**
 * The desk's own loading window. Unlike per-project views, a project switch
 * does NOT reset `board.inboxLoaded` — only the initial inbox read and any
 * missing payload comments hold the skeleton.
 */
const loadingNow = computed(
  () =>
    (board.inboxLoading && !board.inboxLoaded) ||
    (!board.inboxLoaded && board.loading) ||
    board.waitingPending > 0,
);

const GROUP_META = {
  question: { labelKey: "waiting.group.question", hintKey: "waiting.group.question.hint" },
  blocked: { labelKey: "waiting.group.blocked", hintKey: "waiting.group.blocked.hint" },
  acceptance: { labelKey: "waiting.group.acceptance", hintKey: "waiting.group.acceptance.hint" },
};

const rowsByKind = computed(() => {
  const buckets = { question: [], blocked: [], acceptance: [] };
  for (const row of rows.value) {
    if (buckets[row.reasonKind]) buckets[row.reasonKind].push(row);
    else buckets.question.push(row);
  }
  return buckets;
});

const tabs = computed(() => [
  { key: "all", labelKey: "waiting.tab.all", count: rows.value.length },
  ...WAITING_REASON_KINDS.map((kind) => ({
    key: kind,
    labelKey: GROUP_META[kind].labelKey,
    count: rowsByKind.value[kind].length,
  })),
]);

const visibleGroups = computed(() =>
  WAITING_REASON_KINDS.filter((kind) => activeTab.value === "all" || activeTab.value === kind)
    .map((kind) => ({
      kind,
      labelKey: GROUP_META[kind].labelKey,
      hintKey: GROUP_META[kind].hintKey,
      rows: rowsByKind.value[kind],
    }))
    .filter((group) => group.rows.length > 0),
);

/** Per-project pulse (rail + duty board), enriched with the shared waiting count. */
const pulse = computed(() =>
  projectPulse(board.inboxTasks, visibleProjects.value).map((entry) => ({
    ...entry,
    waiting: waitingByProject.value.get(entry.project.id) ?? 0,
  })),
);

/** Board-wide totals for the rail's foot. */
const totals = computed(() => pulseTotalsOf(board.inboxTasks));

/** Four-card global desk summary strip (waiting, running, review, holds & pool). */
const summary = computed(() => waitingSummaryOf(rows.value, board.inboxTasks));

/** Always-on lower desk watchlist: active work advancing or queued across projects. */
const watchlist = computed(() => waitingWatchlistOf(board.inboxTasks, visibleProjects.value));

const BLOCKED_LABEL_KEYS = Object.freeze({
  decision: "waiting.blocked.decision",
  dependency: "waiting.blocked.dependency",
  clarify: "waiting.blocked.clarify",
  defect: "waiting.blocked.defect",
  resource: "waiting.blocked.resource",
  external: "waiting.blocked.external",
  out_of_bounds: "waiting.blocked.out_of_bounds",
  worker_no_delivery: "waiting.blocked.worker_no_delivery",
});

function blockedLabelKey(reason) {
  return BLOCKED_LABEL_KEYS[reason] ?? null;
}

/**
 * The row body is the pointer's affordance and `[data-waiting-open]` its
 * keyboard twin. Presses inside buttons or the inline reply composer stay
 * with their own control.
 */
function onRow(event, row) {
  if (event.target.closest("button, form, input, textarea, a")) return;
  openDetail(row.identifier, { tab: row.tab });
}

/**
 * Inline reply on a `question` row: posts via the existing `addComment` answer
 * chain (`POST /api/v1/tasks/:ref/comments`), then re-reads the board-wide
 * inbox so the answered card leaves the desk immediately.
 */
async function submitReply(row) {
  const body = String(replyDrafts[row.id] ?? "").trim();
  if (!body || replyBusy[row.id]) return;
  replyBusy[row.id] = true;
  try {
    await addComment(row.identifier, body);
    replyDrafts[row.id] = "";
    void loadInboxTasks();
  } catch {
    // `addComment` already surfaced the refusal; keep the draft for retry.
  } finally {
    replyBusy[row.id] = false;
  }
}

/** Jump from a rail row or duty cell straight to that project's kanban board. */
function openProjectBoard(projectId) {
  if (projectId !== board.currentProjectId) selectProject(projectId).catch(() => {});
  navigate("board");
}
</script>

<template>
  <section
    class="td-waiting-view"
    data-waiting-view
    :data-view-loading="loadingNow ? 'true' : 'false'"
    :aria-busy="loadingNow ? 'true' : 'false'"
    :hidden="view !== 'waiting'"
  >
    <!-- B27.2 · the head: destination name, subtitle, board-wide scope pill and
         queue tally. Both title and nav.waiting remain byte-identical, and the
         tally hides at zero so it never duplicates the duty-board hero. -->
    <header class="td-waiting-head" data-waiting-head>
      <div class="td-waiting-head-text">
        <h1 class="td-waiting-title" data-waiting-title data-i18n="waiting.title">{{ $t("waiting.title") }}</h1>
        <p class="td-waiting-sub" data-i18n="waiting.subtitle">{{ $t("waiting.subtitle") }}</p>
      </div>
      <div class="td-waiting-head-meta">
        <span
          class="td-waiting-scope"
          data-waiting-scope
          data-i18n="waiting.scope"
          :data-i18n-arg="visibleProjects.length"
        >{{ $t("waiting.scope", visibleProjects.length) }}</span>
        <span
          class="td-waiting-count"
          data-waiting-count
          data-i18n="waiting.count"
          :data-i18n-arg="rows.length"
          aria-live="polite"
          :hidden="isEmpty"
        >{{ $t("waiting.count", rows.length) }}</span>
      </div>
    </header>

    <!-- B27.0 · Four-card global desk summary strip (board-wide, always visible
         once loaded so the desk conveys full situational context even at 0–2 waits). -->
    <section
      class="td-waiting-summary"
      data-waiting-summary
      :aria-label="$t('waiting.summary.label')"
      data-i18n-aria-label="waiting.summary.label"
      :hidden="loadingNow"
    >
      <div class="td-waiting-stat" :data-waiting-stat-active="summary.waiting.total > 0 ? 'true' : 'false'">
        <div class="td-waiting-stat-top">
          <span class="td-waiting-stat-label" data-i18n="waiting.summary.waiting.label">{{ $t("waiting.summary.waiting.label") }}</span>
          <span class="td-waiting-stat-badges">
            <span v-if="summary.waiting.stale > 0" class="td-waiting-age-pill td-waiting-age-stale td-mono">
              {{ $t("waiting.summary.waiting.stale", summary.waiting.stale) }}
            </span>
            <span v-if="summary.waiting.warn > 0" class="td-waiting-age-pill td-waiting-age-warn td-mono">
              {{ $t("waiting.summary.waiting.warn", summary.waiting.warn) }}
            </span>
          </span>
        </div>
        <div class="td-waiting-stat-value td-mono">{{ summary.waiting.total }}</div>
        <div class="td-waiting-stat-sub td-mono">
          <template v-if="summary.waiting.total > 0">
            {{ $t("waiting.summary.waiting.sub", summary.waiting.question, summary.waiting.blocked, summary.waiting.acceptance) }}
          </template>
          <span v-else data-i18n="waiting.summary.waiting.clear">{{ $t("waiting.summary.waiting.clear") }}</span>
        </div>
      </div>

      <div class="td-waiting-stat">
        <div class="td-waiting-stat-top">
          <span class="td-waiting-stat-label" data-i18n="waiting.summary.running.label">{{ $t("waiting.summary.running.label") }}</span>
          <span v-if="summary.running.live > 0" class="td-waiting-live-pill td-mono">
            <span class="td-waiting-live-dot" aria-hidden="true"></span>
            {{ $t("waiting.summary.running.live", summary.running.live) }}
          </span>
        </div>
        <div class="td-waiting-stat-value td-mono">{{ summary.running.inProgress }}</div>
        <div class="td-waiting-stat-sub td-mono">
          {{ $t("waiting.summary.running.sub", summary.running.activeAgents) }}
        </div>
      </div>

      <div class="td-waiting-stat">
        <div class="td-waiting-stat-top">
          <span class="td-waiting-stat-label" data-i18n="waiting.summary.review.label">{{ $t("waiting.summary.review.label") }}</span>
        </div>
        <div class="td-waiting-stat-value td-mono">{{ summary.review.inReview }}</div>
        <div class="td-waiting-stat-sub td-mono">
          {{ $t("waiting.summary.review.sub", summary.review.auditing, summary.review.readyForHuman) }}
        </div>
      </div>

      <div class="td-waiting-stat">
        <div class="td-waiting-stat-top">
          <span class="td-waiting-stat-label" data-i18n="waiting.summary.pool.label">{{ $t("waiting.summary.pool.label") }}</span>
          <span v-if="summary.pool.stalled > 0" class="td-waiting-age-pill td-waiting-age-stale td-mono">
            {{ $t("waiting.summary.pool.stalled", summary.pool.stalled) }}
          </span>
        </div>
        <div class="td-waiting-stat-value td-mono">{{ summary.pool.otherBlocked + summary.pool.todo }}</div>
        <div class="td-waiting-stat-sub td-mono">
          {{ $t("waiting.summary.pool.sub", summary.pool.otherBlocked, summary.pool.todo) }}
        </div>
      </div>
    </section>

    <!-- Pure appearance filter over the three domain reason kinds (`all` /
         `question` / `blocked` / `acceptance`), hidden while loading or empty. -->
    <div
      class="tabs tabs-box td-tabs td-waiting-tabs"
      data-waiting-tabs
      role="group"
      :aria-label="$t('waiting.tabs.label')"
      data-i18n-aria-label="waiting.tabs.label"
      :hidden="loadingNow || isEmpty"
    >
      <button
        v-for="tab in tabs"
        :key="tab.key"
        type="button"
        class="tab td-tab"
        :data-waiting-tab="tab.key"
        :aria-pressed="activeTab === tab.key ? 'true' : 'false'"
        @click="activeTab = tab.key"
      >
        <span :data-i18n="`${tab.labelKey}`">{{ $t(tab.labelKey) }}</span>
        <span class="td-waiting-tab-count td-mono">{{ tab.count }}</span>
      </button>
    </div>

    <div class="td-waiting-body">
      <div class="td-waiting-main">
        <!-- The desk's loading window. Placeholders carry no `[data-waiting-item]`. -->
        <ul v-if="loadingNow" class="td-waiting-list td-waiting-skeleton" data-view-skeleton="waiting" aria-hidden="true">
          <li v-for="n in 4" :key="n" class="td-waiting-skeleton-row">
            <span class="skeleton" style="height: 10px; width: 64px"></span>
            <span class="skeleton" style="height: 18px; width: 56px; border-radius: 999px"></span>
            <span class="skeleton" style="height: 10px; width: 48px"></span>
            <span class="skeleton" style="height: 10px; width: 220px; max-width: 34%"></span>
            <span class="skeleton" style="height: 10px; width: 48px; margin-left: auto"></span>
          </li>
        </ul>

        <!-- B27.1 · the grouped board-wide queue. -->
        <div class="td-waiting-list" data-waiting-list :hidden="loadingNow || isEmpty">
          <div
            v-for="group in visibleGroups"
            :key="group.kind"
            class="td-waiting-group"
            :data-waiting-group="group.kind"
          >
            <h2 class="td-waiting-group-head">
              <span :data-i18n="`${group.labelKey}`">{{ $t(group.labelKey) }}</span>
              <span class="td-waiting-group-count td-mono">{{ group.rows.length }}</span>
              <span class="td-waiting-group-hint" :data-i18n="`${group.hintKey}`">{{ $t(group.hintKey) }}</span>
            </h2>
            <ul class="td-waiting-group-rows">
              <li
                v-for="row in group.rows"
                :key="row.id"
                class="td-waiting-item"
                data-waiting-item
                :data-task="row.identifier"
                :data-since="row.since"
                :data-waiting-age="row.age"
                @click="onRow($event, row)"
              >
                <span
                  class="td-waiting-project"
                  data-waiting-project
                  :data-waiting-project-id="row.project.id ?? ''"
                  :title="row.project.name || row.project.id || ''"
                >
                  <span v-if="row.project.prefix" class="td-waiting-project-code td-mono">{{ row.project.prefix }}</span>
                  <span class="td-waiting-project-name">{{ row.project.name || row.project.id }}</span>
                </span>
                <span class="td-waiting-actor td-mono" data-waiting-actor :data-assignee-kind="row.actorKind">{{ row.actor }}</span>
                <span class="td-waiting-reason" data-waiting-reason :data-waiting-reason-kind="row.reasonKind">
                  <span data-waiting-action>{{ $t(row.actionKey) }}</span>
                </span>
                <span class="td-waiting-task-cell">
                  <span class="td-waiting-task td-mono" data-waiting-task :title="row.identifier">{{ row.display }}</span>
                  <span class="td-waiting-task-title" data-waiting-task-title>{{ row.title }}</span>
                </span>
                <time
                  v-if="row.stamp !== null"
                  class="td-waiting-since td-mono"
                  data-waiting-since
                  :datetime="row.since"
                  :title="row.stamp.absolute"
                >{{ $t(row.stamp.key, row.stamp.arg) }}</time>
                <button
                  type="button"
                  class="btn btn-ghost btn-square td-iconbtn td-waiting-open"
                  data-waiting-open
                  :aria-label="$t(row.openKey, row.identifier)"
                  @click.stop="openDetail(row.identifier, { tab: row.tab })"
                >
                  <svg class="td-icon td-icon-sm" viewBox="0 0 24 24" aria-hidden="true" focusable="false"><path d="M4 4h16v16H4zM15 4v16" /></svg>
                  <span class="td-waiting-open-label">{{ $t(row.actionKey) }}</span>
                </button>
                <span class="td-waiting-preview" data-waiting-preview>{{ row.previewKey ? $t(row.previewKey, row.previewRound, row.previewCount) : row.preview }}</span>
                <div
                  v-if="
                    (row.priority && row.priority !== 'none') ||
                    (row.cardKind && row.cardKind !== 'task') ||
                    row.awaitingCategory ||
                    blockedLabelKey(row.blockedReason) ||
                    (row.deliveryRound && row.reasonKind !== 'acceptance') ||
                    row.subtaskTotal > 0 ||
                    (row.labels && row.labels.length > 0)
                  "
                  class="td-waiting-context"
                >
                  <span
                    v-if="row.priority && row.priority !== 'none'"
                    class="td-waiting-meta-chip"
                    :data-priority="row.priority"
                  >
                    <span class="td-waiting-pri-dot" aria-hidden="true"></span>
                    <span>{{ $t(`priority.${row.priority}`) }}</span>
                  </span>
                  <span v-if="row.cardKind && row.cardKind !== 'task'" class="td-waiting-meta-chip td-mono">
                    {{ $t(`kind.${row.cardKind}`) }}
                  </span>
                  <span v-if="row.awaitingCategory" class="td-waiting-meta-chip td-waiting-gate-chip">
                    <span class="td-mono">{{ row.awaitingCategory }}</span>
                    <span>· {{ $t(`waiting.reason.${row.awaitingCategory}`) }}</span>
                  </span>
                  <span
                    v-else-if="blockedLabelKey(row.blockedReason)"
                    class="td-waiting-meta-chip td-waiting-gate-chip"
                  >
                    {{ $t(blockedLabelKey(row.blockedReason)) }}
                  </span>
                  <span v-if="row.deliveryRound && row.reasonKind !== 'acceptance'" class="td-waiting-meta-chip td-mono">
                    {{ $t("waiting.item.round", row.deliveryRound) }}
                  </span>
                  <span v-if="row.subtaskTotal > 0" class="td-waiting-meta-chip td-mono">
                    {{ $t("waiting.item.subtasks", row.subtaskDone, row.subtaskTotal) }}
                  </span>
                  <span v-for="lbl in row.labels" :key="lbl" class="td-waiting-tag">{{ lbl }}</span>
                </div>
                <div v-if="row.hasExtraBody" class="td-waiting-fullbody">
                  <span class="td-waiting-fullbody-label" data-i18n="waiting.item.fullAsk">{{ $t("waiting.item.fullAsk") }}</span>
                  <p class="td-waiting-fullbody-text">{{ row.bodyRest }}</p>
                </div>
                <form
                  v-if="row.reasonKind === 'question'"
                  class="td-waiting-reply"
                  data-waiting-reply
                  @click.stop
                  @submit.prevent="submitReply(row)"
                >
                  <input
                    v-model="replyDrafts[row.id]"
                    type="text"
                    class="input input-sm td-input td-waiting-reply-input"
                    data-waiting-reply-input
                    autocomplete="off"
                    :disabled="Boolean(replyBusy[row.id])"
                    :placeholder="row.actor ? $t('waiting.reply.placeholder', row.actor) : $t('waiting.reply.placeholderAny')"
                    :aria-label="$t('waiting.reply.aria', row.identifier)"
                  />
                  <button
                    type="submit"
                    class="btn btn-primary btn-sm td-waiting-reply-send"
                    data-waiting-reply-send
                    :disabled="Boolean(replyBusy[row.id]) || !(replyDrafts[row.id] ?? '').trim()"
                  >{{ replyBusy[row.id] ? $t("waiting.reply.sending") : $t("waiting.reply.send") }}</button>
                </form>
              </li>
            </ul>
          </div>
        </div>

        <!-- B27.3 · zero state: B12's `-lg` hero box plus the board-wide duty
             grid beneath it. Both are resident and toggled via `hidden`. -->
        <div class="td-empty td-empty-lg td-waiting-empty" data-waiting-empty :hidden="loadingNow || !isEmpty">
          <svg class="td-logo td-logo-lg" viewBox="0 0 32 32" aria-hidden="true" focusable="false">
            <defs>
              <mask id="face-knockout-d-lg" maskUnits="userSpaceOnUse" x="0" y="0" width="32" height="32">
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
            <g mask="url(#face-knockout-d-lg)">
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
          <span class="td-empty-title" data-i18n="waiting.empty">{{ $t("waiting.empty") }}</span>
          <span class="td-empty-hint" data-i18n="waiting.empty.hint">{{ $t("waiting.empty.hint") }}</span>
        </div>

        <div
          class="td-waiting-duty"
          data-waiting-duty
          role="region"
          :aria-label="$t('waiting.duty.label')"
          data-i18n-aria-label="waiting.duty.label"
          :hidden="loadingNow || !isEmpty"
        >
          <button
            v-for="entry in pulse"
            :key="entry.project.id"
            type="button"
            class="td-waiting-duty-cell"
            :data-waiting-duty-project="entry.project.id"
            @click="openProjectBoard(entry.project.id)"
          >
            <span class="td-waiting-duty-head">
              <span v-if="entry.project.prefix" class="td-waiting-project-code td-mono">{{ entry.project.prefix }}</span>
              <span class="td-waiting-duty-name">{{ entry.project.name }}</span>
            </span>
            <span class="td-waiting-duty-nums td-mono" data-waiting-duty-nums>
              <template v-if="entry.running + entry.review + entry.todo > 0">
                {{ $t("waiting.duty.nums", entry.running, entry.review, entry.todo) }}
              </template>
              <template v-else>{{ $t("waiting.duty.idle") }}</template>
            </span>
            <span class="td-waiting-duty-next" data-waiting-duty-next>
              <template v-if="entry.next">
                → {{ entry.next.title }}<template v-if="entry.next.actor"> ({{ entry.next.actor }})</template>
              </template>
              <template v-else>—</template>
            </span>
          </button>
        </div>

        <!-- B27.4 · Always-on pipeline watch: active work advancing, under
             independent review, or held/queued across all projects, so the desk
             remains informative even when 0–2 items wait on the human. -->
        <section
          class="td-waiting-watch"
          data-waiting-watch
          :aria-label="$t('waiting.watch.label')"
          data-i18n-aria-label="waiting.watch.label"
          :hidden="loadingNow"
        >
          <header class="td-waiting-watch-head">
            <h2 class="td-waiting-watch-title" data-i18n="waiting.watch.title">{{ $t("waiting.watch.title") }}</h2>
            <p class="td-waiting-watch-sub" data-i18n="waiting.watch.subtitle">{{ $t("waiting.watch.subtitle") }}</p>
          </header>

          <div class="td-waiting-watch-grid">
            <div class="td-waiting-watch-panel">
              <div class="td-waiting-watch-panel-head">
                <span data-i18n="waiting.watch.inflight.title">{{ $t("waiting.watch.inflight.title") }}</span>
                <span class="td-waiting-watch-count td-mono">
                  <template v-if="watchlist.inFlightTotal > watchlist.inFlight.length">
                    {{ $t("waiting.watch.showing", watchlist.inFlight.length, watchlist.inFlightTotal) }}
                  </template>
                  <template v-else>{{ watchlist.inFlightTotal }}</template>
                </span>
              </div>
              <ul v-if="watchlist.inFlight.length > 0" class="td-waiting-watch-rows">
                <li v-for="item in watchlist.inFlight" :key="item.id" class="td-waiting-watch-li">
                  <button
                    type="button"
                    class="td-waiting-watch-row"
                    @click="openDetail(item.identifier)"
                  >
                    <span class="status td-status-dot" :data-status="item.status" aria-hidden="true"></span>
                    <span v-if="item.project.prefix || item.project.name" class="td-waiting-project-code td-mono">
                      {{ item.project.prefix || item.project.name }}
                    </span>
                    <span class="td-waiting-watch-id td-mono" :title="item.identifier">{{ item.display }}</span>
                    <span class="td-waiting-watch-row-title">{{ item.title }}</span>
                    <span v-if="item.live" class="td-waiting-live-pill td-mono">
                      <span class="td-waiting-live-dot" aria-hidden="true"></span>
                      Live
                    </span>
                    <span v-else-if="item.reviewOf" class="td-waiting-meta-chip td-mono">
                      {{ $t("waiting.watch.auditing", item.reviewOf) }}
                    </span>
                    <span v-else-if="item.deliveryRound" class="td-waiting-meta-chip td-mono">
                      {{ $t("waiting.item.round", item.deliveryRound) }}
                    </span>
                    <span v-if="item.actor" class="td-waiting-watch-actor td-mono">{{ item.actor }}</span>
                    <time
                      v-if="item.stamp !== null"
                      class="td-waiting-watch-time td-mono"
                      :datetime="item.instant"
                      :title="item.stamp.absolute"
                    >{{ $t(item.stamp.key, item.stamp.arg) }}</time>
                  </button>
                </li>
              </ul>
              <p v-else class="td-waiting-watch-empty" data-i18n="waiting.watch.inflight.empty">
                {{ $t("waiting.watch.inflight.empty") }}
              </p>
            </div>

            <div class="td-waiting-watch-panel">
              <div class="td-waiting-watch-panel-head">
                <span data-i18n="waiting.watch.holds.title">{{ $t("waiting.watch.holds.title") }}</span>
                <span class="td-waiting-watch-count td-mono">
                  <template v-if="watchlist.holdsAndNextTotal > watchlist.holdsAndNext.length">
                    {{ $t("waiting.watch.showing", watchlist.holdsAndNext.length, watchlist.holdsAndNextTotal) }}
                  </template>
                  <template v-else>{{ watchlist.holdsAndNextTotal }}</template>
                </span>
              </div>
              <ul v-if="watchlist.holdsAndNext.length > 0" class="td-waiting-watch-rows">
                <li v-for="item in watchlist.holdsAndNext" :key="item.id" class="td-waiting-watch-li">
                  <button
                    type="button"
                    class="td-waiting-watch-row"
                    @click="openDetail(item.identifier)"
                  >
                    <span class="status td-status-dot" :data-status="item.status" aria-hidden="true"></span>
                    <span v-if="item.project.prefix || item.project.name" class="td-waiting-project-code td-mono">
                      {{ item.project.prefix || item.project.name }}
                    </span>
                    <span class="td-waiting-watch-id td-mono" :title="item.identifier">{{ item.display }}</span>
                    <span class="td-waiting-watch-row-title">{{ item.title }}</span>
                    <span v-if="item.stallReason" class="td-waiting-age-pill td-waiting-age-warn">
                      {{ $t(`drawer.stall.reason.${item.stallReason}`) }}
                    </span>
                    <span v-else-if="blockedLabelKey(item.blockedReason)" class="td-waiting-meta-chip">
                      {{ $t(blockedLabelKey(item.blockedReason)) }}
                    </span>
                    <span
                      v-else-if="item.priority && item.priority !== 'none'"
                      class="td-waiting-meta-chip"
                      :data-priority="item.priority"
                    >
                      <span class="td-waiting-pri-dot" aria-hidden="true"></span>
                      <span>{{ $t(`priority.${item.priority}`) }}</span>
                    </span>
                    <span v-if="item.actor" class="td-waiting-watch-actor td-mono">{{ item.actor }}</span>
                    <time
                      v-if="item.stamp !== null"
                      class="td-waiting-watch-time td-mono"
                      :datetime="item.instant"
                      :title="item.stamp.absolute"
                    >{{ $t(item.stamp.key, item.stamp.arg) }}</time>
                  </button>
                </li>
              </ul>
              <p v-else class="td-waiting-watch-empty" data-i18n="waiting.watch.holds.empty">
                {{ $t("waiting.watch.holds.empty") }}
              </p>
            </div>
          </div>
        </section>
      </div>

      <!-- Board pulse rail: per-project active/in-review counts, waiting badge
           and board-wide totals with the single wait-age threshold note. -->
      <aside
        class="td-waiting-rail"
        data-waiting-rail
        :aria-label="$t('waiting.rail.title')"
        data-i18n-aria-label="waiting.rail.title"
        :hidden="loadingNow"
      >
        <h2 class="td-waiting-rail-title" data-i18n="waiting.rail.title">{{ $t("waiting.rail.title") }}</h2>
        <ul class="td-waiting-rail-list">
          <li
            v-for="entry in pulse"
            :key="entry.project.id"
            class="td-waiting-rail-row"
            :data-waiting-rail-project="entry.project.id"
          >
            <button type="button" class="td-waiting-rail-link" @click="openProjectBoard(entry.project.id)">
              <span class="td-waiting-rail-top">
                <span v-if="entry.project.prefix" class="td-waiting-project-code td-mono">{{ entry.project.prefix }}</span>
                <span class="td-waiting-rail-name">{{ entry.project.name }}</span>
                <span class="td-waiting-rail-stats td-mono" data-waiting-rail-stats>{{ $t("waiting.rail.counts", entry.running, entry.review) }}</span>
                <span
                  class="td-waiting-rail-badge td-mono"
                  :data-waiting-rail-count="entry.waiting"
                  :data-waiting-rail-zero="entry.waiting === 0 ? 'true' : 'false'"
                >{{ entry.waiting > 0 ? entry.waiting : "·" }}</span>
              </span>
              <span v-if="entry.activeTotal > 0" class="td-waiting-rail-bar" aria-hidden="true">
                <span class="td-waiting-rail-seg td-waiting-rail-seg-run" :style="{ width: `${entry.segments.runningPct}%` }"></span>
                <span class="td-waiting-rail-seg td-waiting-rail-seg-rev" :style="{ width: `${entry.segments.reviewPct}%` }"></span>
                <span class="td-waiting-rail-seg td-waiting-rail-seg-blk" :style="{ width: `${entry.segments.blockedPct}%` }"></span>
                <span class="td-waiting-rail-seg td-waiting-rail-seg-todo" :style="{ width: `${entry.segments.todoPct}%` }"></span>
              </span>
              <span v-if="entry.agents.length > 0 || entry.liveCount > 0" class="td-waiting-rail-agents">
                <span v-for="agentName in entry.agents.slice(0, 3)" :key="agentName" class="td-waiting-rail-agent td-mono">{{ agentName }}</span>
                <span v-if="entry.agents.length > 3" class="td-waiting-rail-agent td-mono">+{{ entry.agents.length - 3 }}</span>
                <span v-if="entry.liveCount > 0" class="td-waiting-rail-live td-mono">
                  <span class="td-waiting-live-dot" aria-hidden="true"></span>
                  {{ $t("waiting.rail.live", entry.liveCount) }}
                </span>
              </span>
            </button>
          </li>
        </ul>
        <div class="td-waiting-rail-foot" data-waiting-rail-foot>
          <span class="td-mono">{{ $t("waiting.rail.foot", totals.running, totals.review, totals.todo, totals.blocked) }}</span>
          <span class="td-waiting-rail-legend" aria-hidden="true">
            <span class="td-waiting-legend-item">
              <span class="td-waiting-legend-dot td-waiting-legend-fresh"></span>
              <span data-i18n="waiting.rail.legend.fresh">{{ $t("waiting.rail.legend.fresh") }}</span>
            </span>
            <span class="td-waiting-legend-item">
              <span class="td-waiting-legend-dot td-waiting-legend-warn"></span>
              <span data-i18n="waiting.rail.legend.warn">{{ $t("waiting.rail.legend.warn") }}</span>
            </span>
            <span class="td-waiting-legend-item">
              <span class="td-waiting-legend-dot td-waiting-legend-stale"></span>
              <span data-i18n="waiting.rail.legend.stale">{{ $t("waiting.rail.legend.stale") }}</span>
            </span>
          </span>
          <span data-i18n="waiting.rail.ageHint">{{ $t("waiting.rail.ageHint") }}</span>
        </div>
      </aside>
    </div>
  </section>
</template>
