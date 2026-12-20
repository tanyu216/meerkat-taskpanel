<script setup>
/**
 * B07 · Card.
 *
 * The card's scalars are its own attributes — the store, in the prototype's
 * sense — and the drawer, list, filters and board all derive from them. Every
 * card root carries the **identical** hook set (C01), so no filter, drag or
 * drawer path ever special-cases one: the conditional hooks (the agent badge and
 * role) live on descendants, never on the root.
 *
 * A human card keeps the agent badge element but hides it and gives it no
 * platform (matching the prototype); an agent card shows the badge with the
 * platform its own assignment snapshot names — or the generic `agent` marker
 * when it recorded none — and the role handle.
 */
import { computed } from "vue";

import { TASK_KIND } from "../../lib/board-enums.js";
import { subtaskProgressOf } from "../../lib/card-progress.js";
import { epicProgressOf } from "../../lib/epic.js";
import { cardKind, evolutionProgressOf } from "../../lib/evolution.js";
import { identifierText } from "../../lib/identifier.js";
import { reviewTargetOf } from "../../lib/review.js";
import { isStalled, stallNeedsHuman, stallShortReasonText, stallTooltipText } from "../../lib/stall.js";
import { t, unit } from "../../i18n/index.js";
import {
  allowedTargets,
  board,
  displayActorOf,
  isAwaiting,
  ownerTooltipText,
  priorityOf,
  projectNameOf,
  stageOf,
} from "../../stores/board.js";
import { openMoveMenu } from "../../stores/ui.js";

const props = defineProps({ task: { type: Object, required: true }, dragging: { type: Boolean, default: false } });
const emit = defineEmits(["open", "dragstart", "dragend"]);

/** The card the board has selected, so `aria-selected` reports the truth. */
const selected = computed(() => board.selectedRef === props.task.identifier);

/**
 * M1 — the card's `data-status` is its **stage**, not its state: an `awaiting`
 * card stays in its column and keeps the stage stripe (design §3.1/§8-08), so
 * the one-to-one "progress scan down a column" reading is unchanged. The
 * attention rides the badge below, which is an *overlay* — never a move.
 */
const stage = computed(() => stageOf(props.task));
const awaiting = computed(() => isAwaiting(props.task));
const stall = computed(() => (isStalled(props.task) ? props.task.stall : null));
const stallHuman = computed(() => stallNeedsHuman(stall.value));
const stallShortLabel = computed(() => stallShortReasonText(stall.value, t));
const stallTooltip = computed(() => stallTooltipText(stall.value, t));

/**
 * TP-0234/TP-0259 — what the card *is*. Every kind says its name in words, so
 * the marker is never colour-only; since TP-0259 that includes the default
 * `task`, whose chip used to be dropped. The evolution container adds the
 * round's own glyph — the design defines a glyph for that kind only. The evolution card is the one
 * container on the board: it is never draggable and its status follows the
 * current increment's children, so it offers no move menu. Its progress line
 * reads the same `lib/evolution.js` projection the drawer uses.
 */
const kind = computed(() => cardKind(props.task));
const isEvolutionCard = computed(() => kind.value === TASK_KIND.EVOLUTION);
const isEpicCard = computed(() => kind.value === TASK_KIND.EPIC);
/**
 * The card's **direct** children in the loaded reading — the fallback for a
 * hand-built row (a unit test, a server that predates the summary fields). The
 * board pages by status, so the loaded array cannot prove the total; the
 * summary's batched `subtask_*` counts do.
 */
const children = computed(() => board.tasks.filter((item) => item.parent_id === props.task.id));
/**
 * The server's batched direct-child counts, or `null` when the row does not
 * carry them. `subtask_done` and `subtask_canceled` are kept apart because the
 * epic line closes on both and the generic meter counts `done` only.
 */
const childCounts = computed(() => {
  const total = props.task.subtask_total;
  if (!Number.isInteger(total)) return null;
  return {
    total,
    done: Number.isInteger(props.task.subtask_done) ? props.task.subtask_done : 0,
    canceled: Number.isInteger(props.task.subtask_canceled) ? props.task.subtask_canceled : 0,
  };
});
const progress = computed(() =>
  evolutionProgressOf(props.task, {
    children: children.value,
    childCount: childCounts.value?.total ?? null,
  }),
);
/**
 * The subtask meter. An evolution card keeps its own round/criteria line (it is
 * a container, not a parent task), so the meter belongs to every *other* card
 * that has children; the ratio is `done / all children` (`lib/card-progress.js`).
 *
 * **The epic is the other exception (TP-0339 merged from its lane).** The epic
 * card states its own confirmed line — `N subtasks · M done` with `done` +
 * `canceled` as the closing vocabulary — in `[data-epic-summary]`. This generic
 * meter counts `done` only, so drawing both would put two bars with different
 * numbers on one card. The epic keeps its line; this meter skips it.
 */
const subtaskProgress = computed(() =>
  childCounts.value === null
    ? subtaskProgressOf(children.value)
    : { total: childCounts.value.total, done: childCounts.value.done },
);
const hasSubtaskProgress = computed(
  () => !isEvolutionCard.value && !isEpicCard.value && subtaskProgress.value.total > 0,
);
/**
 * The card's progress line: the three facts the list read can prove without a
 * per-card report request — the round in force, the checkpoint cadence and the
 * current increment. The criteria `met / total` is deliberately **not** here:
 * verdicts live in reports, and reading one per evolution card would be an
 * unbounded N+1 on the board's hot path. The drawer, which already reads them,
 * states `met / total`; see `plan.md` §4.5 for the recorded deviation.
 */
const metrics = computed(() => {
  const value = progress.value;
  return [
    t("evo.round", value.round, value.maxRounds),
    t("evo.everyRounds", unit(value.sliceRounds, "evo.rounds.one", "evo.rounds.many")),
    unit(value.increment, "evo.cards.one", "evo.cards.many"),
  ].join(" · ");
});

/**
 * TP-0339 — the epic's subtask progress. The summary's batched `subtask_*`
 * counts are the authority (the board pages by status, so a child in another
 * column may not be loaded); a row without them — an older server or a unit
 * test — falls back to the loaded reading via `lib/epic.js`.
 */
const epicProgress = computed(() => {
  if (!isEpicCard.value) return { total: 0, done: 0 };
  if (childCounts.value !== null) {
    return {
      total: childCounts.value.total,
      done: childCounts.value.done + childCounts.value.canceled,
    };
  }
  return epicProgressOf(props.task, board.tasks);
});
const epicMetrics = computed(() =>
  [
    unit(epicProgress.value.total, "epic.subtasks.one", "epic.subtasks.many"),
    t("epic.done", epicProgress.value.done),
  ].join(" · "),
);

/**
 * TP-0339 — what this review audits. Rendered whenever the marker resolves, not
 * only for `kind === "review"`: an unresolvable legacy mirror stays a `task`
 * row and still shows its reference. A card that reviews nothing (or whose
 * marker resolves to nothing a person can read) gets no line.
 */
const reviewTarget = computed(() => reviewTargetOf(props.task, board.tasks));
const reviewMetrics = computed(() => {
  const value = reviewTarget.value;
  if (value === null) return "";
  return [
    t("review.reviews", value.identifier),
    value.round === null ? null : t("review.round", value.round),
  ]
    .filter(Boolean)
    .join(" · ");
});

const displayActor = computed(() => displayActorOf(props.task));
const assigneeName = computed(() => displayActor.value.name);
// `data-assignee-kind` is a closed design domain (`agent | human`), so it is
// derived from the displayed actor's kind rather than carrying the platform.
const assigneeKind = computed(() => displayActor.value.kindLabel);
/**
 * TP-0440 / TP-0844 — the badge reads the displayed actor's own snapshot
 * (`claimed_by_actor` when claimed, else `assignee`). A platform kind states
 * its platform; a generic `agent` snapshot states the generic marker, so an
 * agent card's badge is never empty. It never infers a platform from a handle.
 */
const badge = computed(() => displayActor.value.badge);
const isAgent = computed(() => displayActor.value.isAgent);
const isClaimed = computed(() => displayActor.value.claimed);
const ownerTooltip = computed(() => ownerTooltipText(displayActor.value, t));
const badgeText = computed(() =>
  badge.value === null ? "" : badge.value.platform ?? t("card.agentUnrecorded"),
);
const labels = computed(() => props.task.labels ?? []);
const labelsCsv = computed(() => labels.value.join(","));
const monogram = computed(() => (assigneeName.value ? assigneeName.value.trim().charAt(0).toUpperCase() : "?"));
const commentCount = computed(() => Number(props.task.meta?.comment_count ?? 0));
const attachmentCount = computed(() => Number(props.task.meta?.attachment_count ?? 0));
const relationsParent = computed(() => Number(props.task.meta?.relations_parent ?? 0));
const relationsBlocks = computed(() => Number(props.task.meta?.relations_blocks ?? 0));
const relationsRelated = computed(() => Number(props.task.meta?.relations_related ?? 0));
const hasRelations = computed(() => relationsParent.value + relationsBlocks.value + relationsRelated.value > 0);

/**
 * The kebab opens the shared move menu, so a card with no human-facing target
 * has no control to open. The hook stays on every card (the part set is
 * invariant) and is disabled rather than removed, keeping the card's geometry.
 */
const hasMoves = computed(
  () => !isEvolutionCard.value && allowedTargets(props.task.status).length > 0,
);

function onMenu(event) {
  event.stopPropagation();
  if (!hasMoves.value) return;
  const rect = event.currentTarget.getBoundingClientRect();
  openMoveMenu(props.task, rect);
}
</script>

<template>
  <article
    class="td-card"
    data-card
    :draggable="isEvolutionCard ? 'false' : 'true'"
    :data-kind="kind"
    :data-identifier="task.identifier"
    :data-id="task.id"
    :data-status="stage"
    :data-priority="priorityOf(task)"
    :data-project="projectNameOf(task.project_id)"
    :data-assignee="assigneeName"
    :data-assignee-kind="assigneeKind"
    :data-reporter="task.reporter?.display_name ?? ''"
    :data-labels="labelsCsv"
    :data-version="task.version"
    :data-comments="commentCount"
    :data-attachments="attachmentCount"
    :data-relations-parent="relationsParent"
    :data-relations-blocks="relationsBlocks"
    :data-relations-related="relationsRelated"
    :data-done="task.status === 'done' ? 'true' : 'false'"
    :data-canceled="task.status === 'canceled' ? 'true' : 'false'"
    :data-dragging="dragging ? 'true' : 'false'"
    :aria-selected="selected ? 'true' : 'false'"
    @click="emit('open', task)"
    @dragstart="emit('dragstart', task, $event)"
    @dragend="emit('dragend')"
  >
    <span class="td-card-stripe" data-card-stripe aria-hidden="true"></span>

    <div class="td-card-top">
      <!-- R8 ③ — the same cap, the same function and the same pair of values as
           the list's row and the drawer's head: the text is the display value,
           `title` the full identifier, and the card root's `data-identifier`
           (above) the full value lookups use. Cards live inside scrollable
           `[data-column-body]` (`overflow-y: auto`), so all card metadata
           intentionally retains native `title` rather than CSS `.tooltip` (TP-0787). -->
      <span
        class="td-mono td-id text-[11px] text-(--brand-text-3)"
        data-card-identifier
        :title="task.identifier"
      >{{ identifierText(task.identifier) }}</span>
      <!-- TP-0234/TP-0259 — what the card is, on every card. The word is the
           identity axis the Kind filter narrows by, so an ordinary `task` card
           states it too rather than leaving the chip to mean "not a task". The
           evolution container adds the round's own 12px glyph, because colour
           must never be the only signal. -->
      <span class="badge badge-sm td-chip td-kind" :data-kind="kind">
        <svg v-if="isEvolutionCard" class="td-kind-glyph" viewBox="0 0 24 24" aria-hidden="true" focusable="false">
          <path d="M20 12a8 8 0 1 1-2.34-5.66" />
          <path d="M20 4v4h-4" />
        </svg>
        <span>{{ $t(`kind.${kind}`) }}</span>
      </span>
      <!-- M1 · the attention badge. An overlay on the card, not a column
           transfer: it rides the reason code as an *attribute* and the unified
           label as its only text node, so the copy swaps with the language and
           the badge never grows a vocabulary of its own (design §3.1). -->
      <span
        v-if="awaiting"
        class="td-card-waiting"
        data-card-waiting
        :data-waiting-reason="task.awaiting_reason ?? ''"
        role="status"
        :aria-label="$t('waiting.aria.badge')"
        :title="$t(`waiting.reason.${task.awaiting_reason}`)"
      >
        <span data-card-waiting-label>{{ $t("status.awaiting") }}</span>
      </span>
      <!-- 0031/0038/0002 — the card's acceptance mode. A descendant hook (the
           root's hook set is invariant across every card), and no new stage: a
           review is a gate on `done`, not a column. The chip is the `auto`
           mode's (an independent review card will be dispatched); a `human`
           card is surfaced by the waiting queue instead. -->
      <span
        v-if="task.acceptance_mode === 'auto'"
        class="inline-flex items-center px-1.5 py-px rounded-[4px] border border-(--brand-border) bg-(--brand-sunken) text-[10px] text-(--brand-text-3)"
        data-card-review-required
      >{{ $t("review.chip") }}</span>
      <button type="button" class="ms-auto border-0 bg-transparent text-(--brand-text-3) cursor-pointer disabled:opacity-40 disabled:cursor-not-allowed" data-card-menu aria-haspopup="menu" :aria-expanded="false" :aria-label="$t('card.move', task.identifier)" :disabled="!hasMoves" :aria-disabled="!hasMoves ? 'true' : undefined" @click="onMenu">
        ⋯
      </button>
    </div>

    <!-- Two lines, then an ellipsis (R6 ④). The clamp lives in `.td-card-title`
         with the rest of the title's metrics, so the button and the box it is
         clipped by are stated together. -->
    <button type="button" class="td-card-title" data-card-title>{{ task.title }}</button>

    <!-- TP-0823 — stall visibility directly on the kanban card. Sits inside
         scrollable `[data-column-body]`, so it retains reactive native `:title`
         rather than CSS `.tooltip` (TP-0787). -->
    <div v-if="stall" class="td-card-stall-row">
      <span
        class="badge badge-sm td-chip td-card-stall"
        data-card-stall
        :data-stall-human="stallHuman ? 'true' : 'false'"
        :data-stall-code="stall.hold_code ?? ''"
        role="status"
        :aria-label="stallTooltip"
        :title="stallTooltip"
      >
        <span class="td-stall-dot" aria-hidden="true"></span>
        <span data-card-stall-label>{{ stallShortLabel }}</span>
      </span>
    </div>

    <!-- TP-0234 — the evolution's place in its loop. The list read carries no
         report verdicts, so the card states the authoritative round rather than
         one report read per evolution card; the drawer states the criteria
         met/total. The scalars ride the summary's attributes (one carrier the
         tests can read), and Vue re-words the line on a language switch. -->
    <div
      v-if="isEvolutionCard"
      class="td-evo"
      data-evo-summary
      :data-evo-round="progress.round"
      :data-evo-max-rounds="progress.maxRounds"
      :data-evo-total="progress.total"
      :data-evo-slice="progress.sliceRounds"
      :data-evo-increment="progress.increment"
    >
      <div class="td-evo-line">
        <span class="td-evo-metrics" data-evo-metrics>{{ metrics }}</span>
      </div>
    </div>

    <!-- TP-0339 — an epic's subtask progress. Two facts the loaded reading can
         prove: how many direct children it has and how many are finished
         (`done` + `canceled`, the epic's closing vocabulary). The meter is the
         finished share; `max` never reaches 0, so an empty epic reads as an
         empty track rather than a full bar. The generic `[data-card-progress]`
         meter below skips epics, so this line is the card's only progress bar. -->
    <div
      v-if="isEpicCard"
      class="td-card-progress"
      data-epic-summary
      :data-epic-total="epicProgress.total"
      :data-epic-done="epicProgress.done"
    >
      <div class="td-card-progress-line">
        <progress
          class="td-card-meter"
          data-epic-meter
          aria-hidden="true"
          :value="epicProgress.done"
          :max="epicProgress.total || 1"
        ></progress>
        <span class="td-card-progress-metrics" data-epic-metrics>{{ epicMetrics }}</span>
      </div>
    </div>

    <!-- TP-0339 — what a review audits. The reference rides the summary's
         attributes and the words ride one line, so a language switch re-words
         the line without re-reading anything. No line when the marker resolves
         to nothing a person can read. -->
    <div
      v-if="reviewTarget"
      class="td-card-progress"
      data-review-summary
      :data-review-of="reviewTarget.identifier"
      :data-review-round="reviewTarget.round ?? ''"
      :title="reviewTarget.title || undefined"
    >
      <span class="td-card-progress-metrics" data-review-metrics>{{ reviewMetrics }}</span>
    </div>

    <!-- B07 — a card with subtasks states how far they got, in the evolution
         drawer's own shape: a `done / total` line above the same thin meter.
         Direct children only (a child with children draws its own meter); an
         evolution container keeps its round/criteria line instead, and an epic
         keeps its own confirmed TP-0339 line, so neither draws this one. -->
    <div
      v-if="hasSubtaskProgress"
      class="td-progress"
      data-card-progress
      :data-done="subtaskProgress.done"
      :data-total="subtaskProgress.total"
    >
      <span class="td-progress-text" data-card-progress-text>
        {{ $t("card.subtasks", subtaskProgress.done, subtaskProgress.total) }}
      </span>
      <progress
        class="td-progress-meter"
        data-card-progress-meter
        :value="subtaskProgress.done"
        :max="subtaskProgress.total"
        aria-hidden="true"
      ></progress>
    </div>

    <div class="td-card-labels" data-card-labels>
      <span v-for="label in labels" :key="label" class="inline-flex items-center gap-1 px-1.5 py-px rounded-[4px] border border-(--brand-border) bg-(--brand-sunken) text-[11px] text-(--brand-text-2)" data-label>{{ label }}</span>
    </div>

    <div class="td-card-foot">
      <span class="td-pri shrink-0" data-card-priority role="img" :aria-label="$t('prop.priorityValue', $t(`priority.${priorityOf(task)}`))" :title="$t(`priority.${priorityOf(task)}`)">
        <svg class="td-pri-glyph" viewBox="0 0 12 12" aria-hidden="true"><rect x="2.5" y="2.5" width="7" height="7" rx="1" /></svg>
      </span>

      <!-- Identity: prefers `claimed_by_actor` when claimed, else `assignee`.
           An agent hides the avatar but keeps the monogram in the DOM (the
           platform badge and role name say who it is); a human keeps it visible.
           `hidden` stays on the wrapper, never on `[data-card-assignee]`, so the
           hook is always present. Native `title` preserves claimer/assignee
           provenance inside scrollable `[data-column-body]` (TP-0787). -->
      <span
        class="td-card-owner"
        :class="{ 'td-card-owner-claimed': isClaimed }"
        :data-agent-brand="badge?.platform ?? undefined"
        :title="ownerTooltip || undefined"
      >
        <span class="avatar shrink-0" :hidden="isAgent">
          <span class="inline-flex items-center justify-center size-5 rounded-[999px] bg-(--brand-active) text-(--brand-text-2) text-[11px] font-medium" data-card-assignee :title="ownerTooltip || undefined">{{ monogram }}</span>
        </span>
        <span class="badge badge-xs normal-case shrink-0" data-card-agent-badge :data-agent-platform="badge?.platform ?? undefined" :hidden="badge === null">{{ badgeText }}</span>
        <span v-if="isAgent" class="td-mono td-card-agent-role text-[11px] text-(--brand-text-3)" data-card-agent-role>{{ assigneeName }}</span>
      </span>

      <div class="inline-flex items-center gap-2 ms-auto shrink-0">
        <span class="inline-flex items-center gap-1 text-[11px] text-(--brand-text-3)" data-card-relations :hidden="!hasRelations">
          <span data-relation-parent>{{ relationsParent }}</span>
          <span data-relation-blocks>{{ relationsBlocks }}</span>
          <span data-relation-related>{{ relationsRelated }}</span>
        </span>
        <span class="inline-flex items-center gap-1 text-[11px] text-(--brand-text-3)" data-card-comment-count :hidden="commentCount === 0">{{ commentCount }}</span>
        <span class="inline-flex items-center gap-1 text-[11px] text-(--brand-text-3)" data-card-attachment-count :hidden="attachmentCount === 0">{{ attachmentCount }}</span>
        <!-- TP-0260 — a conversation is running on this card right now. The
             field is derived (`live_session`): a `running` agent_sessions row
             whose pid is alive and whose start token still matches the recorded
             `meta.pid_start` (a reused pid is dead to that row), never a claim
             or a heartbeat. The badge is the last part of the foot's right
             cluster, so it sits in the literal bottom-right corner; the word
             `Live` is the product term and stays English in every language,
             while the accessible name is translated (`card.live`). Display
             only: no click, no filter, no ordering. -->
        <span
          v-if="task.live_session"
          class="td-card-live"
          data-card-live
          role="status"
          :aria-label="$t('card.live')"
        >
          <span class="td-card-live-dot" data-card-live-dot aria-hidden="true"></span>
          <span data-card-live-label>Live</span>
        </span>
      </div>
    </div>
  </article>
</template>
