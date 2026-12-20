<script setup>
/**
 * B09 · Activity tabpanel — comment composer, newest-first comment list, and
 * card activity log.
 */
import { computed } from "vue";

import MarkdownBlock from "./MarkdownBlock.vue";

const props = defineProps({
  active: { type: Boolean, default: false },
  statusValue: { type: String, required: true },
  commentDraft: { type: String, default: "" },
  commentBusy: { type: Boolean, default: false },
  commentRows: { type: Array, default: () => [] },
  activityRows: { type: Array, default: () => [] },
  focusedEntry: { type: String, default: "" },
});

const emit = defineEmits(["update:commentDraft", "submit-comment", "update:focusedEntry"]);

const draftModel = computed({
  get: () => props.commentDraft,
  set: (value) => emit("update:commentDraft", value),
});

function isCommentFocused(id) {
  return props.focusedEntry === `comment:${id}`;
}
</script>

<template>
  <div
    class="td-dv-panel"
    role="tabpanel"
    id="td-dv-panel-activity"
    data-detail-panel="activity"
    aria-labelledby="td-dv-tab-activity"
    tabindex="0"
    :hidden="!active"
  >
    <section class="td-section">
      <h3 class="td-section-title" data-i18n="drawer.comments">{{ $t("drawer.comments") }}</h3>
      <div data-detail-comments>
        <form class="mt-2" data-comment-form @submit.prevent="emit('submit-comment')">
          <label class="td-sr" for="td-comment-input" data-i18n="drawer.comment">{{ $t("drawer.comment") }}</label>
          <textarea
            id="td-comment-input"
            class="td-textarea"
            data-comment-input
            v-model="draftModel"
            :placeholder="$t('drawer.commentPlaceholder')"
          ></textarea>
          <div class="mt-2 flex items-center justify-between">
            <span v-if="statusValue === 'awaiting'" class="text-[11px] text-(--brand-text-3)" data-i18n="drawer.commentHintAwaiting">{{ $t("drawer.commentHintAwaiting") }}</span>
            <span v-else class="text-[11px] text-(--brand-text-3)" data-i18n="drawer.commentHint">{{ $t("drawer.commentHint") }}</span>
            <button type="submit" class="btn btn-primary btn-sm" data-comment-submit :disabled="commentBusy">{{ $t("drawer.submit") }}</button>
          </div>
        </form>

        <article
          v-for="row in commentRows"
          :key="row.id"
          class="td-comment"
          :class="{ 'td-comment-decision': row.decision }"
          :data-detail-comment-id="row.id"
          :data-detail-focus="isCommentFocused(row.id) ? '' : undefined"
          tabindex="-1"
          @focus="emit('update:focusedEntry', `comment:${row.id}`)"
          @blur="emit('update:focusedEntry', '')"
        >
          <span class="avatar"><span class="td-avatar" :data-assignee-kind="row.agent ? 'agent' : undefined">{{ row.initials }}</span></span>
          <div>
            <div class="td-comment-meta">
              <span class="font-medium text-(--brand-text)" :class="{ 'td-mono': row.agent }">{{ row.name }}</span>
              <span
                class="td-actor-badge"
                :data-assignee-kind="row.actorKind"
                :data-i18n="`comment.${row.label}`"
              >{{ $t(`comment.${row.label}`) }}</span>
              <span v-if="row.decision" class="badge badge-sm td-chip" data-i18n="comment.decision">{{ $t("comment.decision") }}</span>
              <span v-if="row.stamp" class="td-mono" :title="row.stamp.absolute" :data-i18n="`${row.stamp.key}`">{{ $t(row.stamp.key, row.stamp.arg) }}</span>
            </div>
            <MarkdownBlock class="td-comment-body" :source="row.body" />
          </div>
        </article>
      </div>
    </section>

    <section class="td-section">
      <h3 class="td-section-title" data-i18n="drawer.activity">{{ $t("drawer.activity") }}</h3>
      <div data-detail-activity>
        <div v-for="row in activityRows" :key="row.id" class="td-activity" data-activity-row>
          <span class="font-medium" :class="{ 'td-mono': row.agent }" data-activity-actor>{{ row.actor }}</span>
          <span
            class="td-actor-badge"
            :data-assignee-kind="row.actorKind"
            :data-i18n="`comment.${row.actorKind}`"
          >{{ $t(`comment.${row.actorKind}`) }}</span>
          <span v-if="row.line.sentence" :data-i18n="`activity.${row.line.sentence}`">{{ $t(`activity.${row.line.sentence}`) }}</span>
          <span v-else class="td-mono">{{ row.line.text }}</span>
          <span v-if="row.stamp" class="td-activity-ts" data-activity-ts :title="row.stamp.absolute">{{ $t(row.stamp.key, row.stamp.arg) }}</span>
        </div>
      </div>
    </section>
  </div>
</template>
