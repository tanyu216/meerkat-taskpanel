/**
 * B09 · Task detail drawer deep state store (DOM-free).
 *
 * Owns the drawer's derived view-model projections (card metadata, permissions,
 * relations, evolution/subtask progress, reports/acceptance/leftovers, session
 * trail, dynamic tabs) and its form/auto-save mutation state machine (field &
 * label auto-save with version-conflict preservation, description edit,
 * send-back, reopen, comment submission, status/priority/depends/attachment
 * commits).
 *
 * Uses only `computed` and `ref` from `vue` (no `watch`, no DOM APIs), so it
 * can be tested directly under `node --test` via `test/web/support/vue-loader.mjs`
 * while `DetailDrawer.vue` stays a thin DOM/template shell.
 */

import { computed, ref } from "vue";

import {
  addComment,
  addDepends,
  allowedTargets,
  authorLabel,
  board,
  cardBadgeOf,
  COLUMN_STATUSES,
  createSupplement,
  dependsCandidates,
  detailDepends,
  displayActorOf,
  isAgentKind,
  kindLabel,
  labelRoster,
  platformOf,
  platformOfKind,
  priorityOf,
  removeAttachment,
  removeDepends,
  reopenTask,
  saveDetailField,
} from "./board.js";
import { askConfirm } from "./confirm.js";
import { pushToast } from "./ui.js";
import { acceptanceRowsFor, deliverySummaryOf } from "../lib/acceptance.js";
import { activityLine, relativeTime } from "../lib/activity.js";
import { attachmentRows } from "../lib/attachments.js";
import {
  stallCount as stallCountOf,
  stallDurationText as formatStallDuration,
  stallGuidanceText,
  stallHoldCode as stallHoldCodeOf,
  stallInspectCommand,
  stallNeedsHuman as stallNeedsHumanOf,
  stallPathsOf,
  stallProjectDir as stallProjectDirOf,
  stallShortReasonText,
} from "../lib/stall.js";
import {
  ACCEPTANCE_MODE,
  COMMENT_KIND,
  PRIORITY,
  SESSION_STATUS,
  STATUS,
  SUPPLEMENT_STATUS,
  TASK_KIND,
} from "../lib/board-enums.js";
import { mergeById } from "../lib/board-merge.js";
import { subtaskProgressOf } from "../lib/card-progress.js";
import { assigneeEditable } from "../lib/detail-edit.js";
import {
  blocksRowsOf,
  descendantRows,
  detailKind,
  parentRowOf,
  relatedRowsOf,
  relationsEmptyOf,
  sortRelationRows,
  sortReviewedByRows,
} from "../lib/detail-relations.js";
import {
  evolutionAcceptanceRowsOf,
  evolutionChildGroupsOf,
  evolutionOf,
  evolutionProgressOf,
} from "../lib/evolution.js";
import { reviewRoundsFor, reviewTargetOf } from "../lib/review.js";
import { canResume, resumeCommand } from "../lib/session-resume.js";
import { sessionTelemetryView } from "../lib/session-telemetry.js";
import { sessionWorkspace } from "../lib/session-workspace.js";
import { absoluteStamp, newestFirst } from "../lib/time.js";
import { isAcceptanceWaiting } from "../lib/waiting-queue.js";
import { t } from "../i18n/index.js";
import { errorTextKey } from "../i18n/messages.mjs";
import { routingRuleRankMap } from "./llm-routing.js";

export const STATUS_MENU = COLUMN_STATUSES;
export const PRIORITY_MENU = ["none", PRIORITY.LOW, PRIORITY.MEDIUM, PRIORITY.HIGH, PRIORITY.URGENT];
export const TAB_ORDER = ["details", "relations", "activity", "reports", "acceptance", "leftovers", "sessions"];
export const SAVE_BEAT_MS = 420;

export const EVOLUTION_STATUS_KEYS = Object.freeze({
  met: "evo.status.met",
  partial: "evo.status.partial",
  not_met: "evo.status.notMet",
  pending: "evo.status.pending",
});

export function evolutionStatusKey(status) {
  return EVOLUTION_STATUS_KEYS[status] ?? "evo.status.pending";
}

export function initial(name) {
  return name ? name.charAt(0).toUpperCase() : "?";
}

/** Order-insensitive set equality — labels are a set, not a sequence. */
function sameSet(a, b) {
  const left = [...a].sort();
  const right = [...b].sort();
  return left.length === right.length && left.every((value, index) => value === right[index]);
}

function newSteerIdem() {
  if (typeof globalThis.crypto?.randomUUID === "function") {
    return globalThis.crypto.randomUUID();
  }
  return `steer-${Date.now()}-${Math.random().toString(16).slice(2, 10)}`;
}

/**
 * Create a reactive detail-drawer store bound to `board.detail`.
 *
 * @returns {object}
 */
export function createDetailStore() {
  /* --------------------------------------------------------------- drafts */
  const commentDraft = ref("");
  const commentBusy = ref(false);
  const steerDraft = ref("");
  const steerIdem = ref(newSteerIdem());
  const steerBusy = ref(false);
  const steerError = ref("");
  const assigneeDraft = ref("");
  const labelDraft = ref([]);
  const dependsAddDraft = ref("");
  const descriptionMode = ref("read");
  const descriptionDraft = ref("");
  const statusMenuOpen = ref(false);
  const priorityMenuOpen = ref(false);
  const reopenOpen = ref(false);
  const reopenReason = ref("");
  const reopenBusy = ref(false);
  const sendBackOpen = ref(false);
  const sendBackReason = ref("");
  const sendBackBusy = ref(false);
  const sendBackCommentSent = ref(false);
  const activeTab = ref("details");

  /* --------------------------------------------------------- card & perms */
  const detail = computed(() => board.detail);
  const task = computed(() => detail.value?.task ?? null);
  const open = computed(() => board.drawerState === "open" || board.drawerState === "closing");
  const loadingDetail = computed(() => open.value && task.value === null);

  const identifier = computed(() => task.value?.identifier ?? "");
  const title = computed(() => task.value?.title ?? "");
  const status = computed(() => task.value?.status ?? STATUS.BACKLOG);
  const statusValue = computed(() => status.value);
  const priority = computed(() => priorityOf(task.value));
  const assigneeName = computed(() => task.value?.assignee?.display_name ?? "");
  const reporterName = computed(() => task.value?.reporter?.display_name ?? "");
  const createdStamp = computed(() => {
    const iso = task.value?.created_at ?? "";
    const text = absoluteStamp(iso);
    return text ? { iso, text } : null;
  });
  const isAgent = computed(() => isAgentKind(task.value?.assignee?.kind));
  const assigneeKind = computed(() => kindLabel(task.value?.assignee?.kind));
  const assigneeBadge = computed(() => cardBadgeOf(task.value?.assignee?.kind));
  const claimedBy = computed(() => {
    const display = displayActorOf(task.value);
    if (!display.claimed) return null;
    return {
      name: display.name,
      kind: display.kindLabel,
      badge: display.badge,
    };
  });
  const platform = computed(() => platformOfKind(task.value?.assignee?.kind) ?? platformOf(assigneeName.value));
  const projectLabel = computed(() => board.projects.find((p) => p.id === task.value?.project_id)?.name ?? "");

  const comments = computed(() => detail.value?.comments ?? []);
  const activities = computed(() => detail.value?.activities ?? []);
  const labelNames = computed(() => task.value?.labels ?? []);

  const stall = computed(() => task.value?.stall ?? null);
  const stallNeedsHuman = computed(() => stallNeedsHumanOf(stall.value));
  const stallReasonText = computed(() => stallShortReasonText(stall.value, t));
  const stallDuration = computed(() => formatStallDuration(stall.value?.since, t));
  const stallCount = computed(() => stallCountOf(stall.value));
  const stallHoldCode = computed(() => stallHoldCodeOf(stall.value));
  const stallProjectDir = computed(() => stallProjectDirOf(stall.value));
  const stallPaths = computed(() => stallPathsOf(stall.value));
  const stallNextText = computed(() => stallGuidanceText(stall.value, t));
  const stallCommand = computed(() => stallInspectCommand(stall.value));

  const attachments = computed(() => attachmentRows(detail.value?.attachments));
  const readonly = computed(() => status.value === STATUS.DONE || status.value === STATUS.CANCELED);
  const canEditAssignee = computed(() => assigneeEditable(status.value));
  const statusTargets = computed(() => allowedTargets(status.value));
  const statusLocked = computed(() => readonly.value || statusTargets.value.length === 0);
  const reopenReady = computed(() => reopenReason.value.trim().length >= 8);

  const activityRows = computed(() =>
    newestFirst(activities.value).map((row) => ({
      id: row.id,
      actor: row.actor_id ?? "—",
      agent: isAgentKind(row.actor_kind),
      actorKind: kindLabel(row.actor_kind),
      line: activityLine(row),
      stamp: relativeTime(row.created_at),
    })),
  );

  const commentRows = computed(() =>
    newestFirst(comments.value).map((row) => {
      const name = row.author?.display_name ?? row.author_id ?? "—";
      const decision = row.kind === COMMENT_KIND.DECISION;
      return {
        id: row.id,
        name,
        initials: initial(name),
        agent: isAgentKind(row.author_kind),
        actorKind: kindLabel(row.author_kind),
        label: authorLabel(row.author_kind),
        decision,
        stamp: relativeTime(row.created_at),
        body: row.body ?? "",
      };
    }),
  );

  /* ------------------------------------------------------ tabs & sessions */
  const sessions = computed(() => detail.value?.sessions ?? []);
  const supplements = computed(() => detail.value?.supplements ?? []);
  const activeRun = computed(() => detail.value?.activeRun ?? null);
  const hasSessions = computed(
    () => sessions.value.length > 0 || supplements.value.length > 0 || activeRun.value !== null,
  );
  const tabs = computed(() =>
    TAB_ORDER.map((name) => ({
      name,
      key: `drawer.tab.${name}`,
      visible: name !== "sessions" || hasSessions.value,
    })),
  );

  const supplementGroups = computed(() => {
    const active = activeRun.value;
    const activeKey = active ? `${active.session_id}#${active.dispatch_gen}` : null;
    /** @type {Map<string, {key: string, sessionId: string, dispatchGen: number, isCurrent: boolean, latestAt: string, items: object[]}>} */
    const grouped = new Map();
    for (const row of supplements.value) {
      const key = `${row.session_id}#${row.dispatch_gen}`;
      let group = grouped.get(key);
      if (!group) {
        group = {
          key,
          sessionId: row.session_id,
          dispatchGen: Number(row.dispatch_gen ?? 1),
          isCurrent: activeKey !== null && key === activeKey,
          latestAt: String(row.created_at ?? ""),
          items: [],
        };
        grouped.set(key, group);
      }
      if (String(row.created_at ?? "") > group.latestAt) {
        group.latestAt = String(row.created_at ?? "");
      }
      const authorName = row.author?.display_name ?? row.author_id ?? "—";
      const reasonKey = row.failure_reason ? `drawer.steer.reason.${row.failure_reason}` : "";
      const reasonText = reasonKey ? t(reasonKey) : "";
      const resolvedReason = reasonText && reasonText !== reasonKey ? reasonText : (row.failure_reason ?? "");
      const detailParts = [];
      if (resolvedReason) detailParts.push(resolvedReason);
      if (row.status === SUPPLEMENT_STATUS.RETRYABLE && Number(row.attempts ?? 0) > 0) {
        detailParts.push(t("drawer.steer.attempts", row.attempts));
      }
      if (row.error_detail) detailParts.push(row.error_detail);
      group.items.push({
        id: row.id,
        seq: Number(row.seq ?? 0),
        body: row.body ?? "",
        status: row.status,
        attempts: Number(row.attempts ?? 0),
        failureReason: row.failure_reason ?? null,
        errorDetail: row.error_detail ?? null,
        receiptTitle: detailParts.join(" · "),
        authorName,
        authorKind: row.author_kind ?? "",
        stamp: relativeTime(row.created_at),
        deliveredStamp: row.delivered_at ? relativeTime(row.delivered_at) : null,
      });
    }
    const groups = [...grouped.values()];
    for (const group of groups) {
      group.items.sort((a, b) => a.seq - b.seq);
    }
    groups.sort((a, b) => {
      if (a.isCurrent !== b.isCurrent) return a.isCurrent ? -1 : 1;
      return b.latestAt.localeCompare(a.latestAt);
    });
    return groups;
  });

  const sessionTrail = computed(() => {
    const rows = [...sessions.value];
    rows.sort((a, b) => {
      const ar = a.status === SESSION_STATUS.RUNNING ? 0 : 1;
      const br = b.status === SESSION_STATUS.RUNNING ? 0 : 1;
      if (ar !== br) return ar - br;
      return String(b.ts ?? "").localeCompare(String(a.ts ?? ""));
    });
    const ruleRankById = routingRuleRankMap();
    return rows.map((row) => {
      const resume = resumeCommand(row);
      return {
        id: row.id,
        status: row.status,
        ownerKind: row.owner_kind ?? "—",
        sessionId: row.session_id ?? "—",
        owner: row.owner ?? "—",
        seg: row.seg ?? null,
        phase: row.phase ?? null,
        goal: row.goal ?? "",
        running: row.status === SESSION_STATUS.RUNNING,
        stamp: relativeTime(row.ts),
        resume,
        resumeMissing: canResume(row.owner_kind) && resume === "",
        workspace: sessionWorkspace(row),
        telemetry: sessionTelemetryView(row, { ruleRankById }),
      };
    });
  });

  /* -------------------------------------------- reports / evolution / acc */
  const reports = computed(() => detail.value?.reports ?? []);
  const reportRows = computed(() =>
    reports.value.map((report) => {
      const name = report.author?.display_name ?? report.author_id ?? "—";
      return {
        id: report.id,
        round: report.round,
        conclusion: report.conclusion ?? "",
        author: name,
        agent: isAgentKind(report.author_kind),
        label: authorLabel(report.author_kind),
        stamp: relativeTime(report.created_at),
      };
    }),
  );
  const latestReport = computed(() => {
    const rows = [...reports.value].sort((a, b) => (b.round ?? 0) - (a.round ?? 0));
    return rows[0] ?? null;
  });
  const acceptanceRows = computed(() =>
    acceptanceRowsFor(task.value?.acceptance ?? [], latestReport.value?.acceptance ?? []),
  );

  const rosterLookup = (id) => board.tasks.find((item) => item.id === id);
  const kindValue = computed(() => detailKind(task.value?.kind));
  const isEpic = computed(() => kindValue.value === TASK_KIND.EPIC);
  const isEvolution = computed(() => kindValue.value === TASK_KIND.EVOLUTION);
  const isContainer = computed(() => isEvolution.value || isEpic.value);

  const cardChildren = computed(() => {
    const current = task.value;
    if (!current) return [];
    return board.tasks.filter((item) => item.parent_id === current.id);
  });
  const servedChildCounts = computed(() => {
    const total = task.value?.subtask_total;
    if (!Number.isInteger(total)) return null;
    return {
      total,
      done: Number.isInteger(task.value.subtask_done) ? task.value.subtask_done : 0,
      canceled: Number.isInteger(task.value.subtask_canceled) ? task.value.subtask_canceled : 0,
    };
  });

  const evolutionAcceptance = computed(() =>
    evolutionAcceptanceRowsOf(task.value, {
      deliveryReport: latestReport.value,
      reviewReport: detail.value?.reviewReport ?? null,
    }),
  );
  const evolutionLedger = computed(() => evolutionAcceptance.value.ledger);
  const evolutionProgress = computed(() =>
    evolutionProgressOf(task.value, {
      report: latestReport.value,
      reviewReport: detail.value?.reviewReport ?? null,
      children: cardChildren.value,
      childCount: servedChildCounts.value?.total ?? null,
    }),
  );
  const subtaskProgress = computed(() =>
    servedChildCounts.value === null
      ? subtaskProgressOf(cardChildren.value)
      : { total: servedChildCounts.value.total, done: servedChildCounts.value.done },
  );
  const showSubtaskProgress = computed(() => !isEvolution.value && subtaskProgress.value.total > 0);
  const acceptanceDisplayRows = computed(() => {
    if (isEvolution.value) return evolutionAcceptance.value.rows;
    return acceptanceRows.value.map((row) => ({
      ...row,
      criterion: false,
      evaluation: null,
      round: null,
    }));
  });
  const evolutionCriteriaText = computed(() => {
    const ledger = evolutionLedger.value;
    if (ledger.split) {
      return t(
        "evo.criteriaSplit",
        ledger.delivery.met,
        ledger.delivery.total,
        ledger.review.met,
        ledger.review.total,
      );
    }
    return t("evo.criteriaMet", ledger.met, ledger.total);
  });
  const evolutionGoal = computed(() => {
    const goal = evolutionOf(task.value).goal;
    return typeof goal === "string" ? goal : "";
  });

  const deliverySummary = computed(() => deliverySummaryOf(latestReport.value));
  const reviewRounds = computed(() =>
    reviewRoundsFor(task.value, mergeById(board.tasks, detail.value?.reviews ?? [])),
  );
  const acceptanceWaiting = computed(() => (task.value ? isAcceptanceWaiting(task.value) : false));
  const acceptanceNotReady = computed(
    () =>
      task.value?.acceptance_mode === ACCEPTANCE_MODE.HUMAN &&
      task.value?.status === STATUS.IN_REVIEW &&
      task.value?.acceptance_ready !== true,
  );
  const sendBackReady = computed(() => sendBackReason.value.trim().length > 0);
  const leftoverRows = computed(() =>
    reports.value.map((report) => ({
      id: report.id,
      round: report.round,
      text: report.leftovers ?? "",
    })),
  );

  const peopleOptions = computed(() =>
    board.assignees.map((entry) => ({
      name: entry.display_name,
      kind: kindLabel(entry.kind),
      platform: platformOf(entry.display_name),
    })),
  );
  const labelOptions = computed(() => labelRoster.value.map((name) => ({ name })));

  /* ------------------------------------------------------------ relations */
  const relationEdges = computed(() => detail.value?.relations?.relations ?? []);
  const parentRow = computed(() => parentRowOf(relationEdges.value, task.value?.id, rosterLookup));
  const reviewOfRow = computed(() => reviewTargetOf(task.value, board.tasks));
  const childRows = computed(() => descendantRows(detail.value?.relations?.descendants, rosterLookup));
  const evolutionReading = computed(() => mergeById(board.tasks, detail.value?.evolutionHistory ?? []));
  const childGroups = computed(() => {
    if (isEvolution.value) {
      return evolutionChildGroupsOf(task.value, childRows.value, evolutionReading.value).map((group) => ({
        ...group,
        cards: sortRelationRows(group.cards),
      }));
    }
    return childRows.value.length > 0 ? [{ round: null, cards: childRows.value }] : [];
  });
  const childCount = computed(() => childGroups.value.reduce((sum, group) => sum + group.cards.length, 0));
  const relatedRows = computed(() => relatedRowsOf(relationEdges.value, task.value?.id, rosterLookup));
  const blocksRows = computed(() => blocksRowsOf(detail.value?.relations?.blocks, task.value?.id, rosterLookup));
  const dependsRows = computed(() => sortRelationRows(detailDepends.value));
  const reviewedByRows = computed(() => sortReviewedByRows(reviewRounds.value));
  const hasHierarchyRelations = computed(() =>
    Boolean(reviewOfRow.value || parentRow.value || childGroups.value.length > 0),
  );
  const relationsEmpty = computed(() =>
    relationsEmptyOf({
      parent: parentRow.value,
      children: childGroups.value.flatMap((group) => group.cards),
      depends: dependsRows.value,
      blocks: blocksRows.value,
      related: relatedRows.value,
      reviewOf: reviewOfRow.value,
      reviewedBy: reviewedByRows.value,
    }),
  );
  const dependsAddOptions = computed(() => {
    const taken = new Set(dependsRows.value.map((row) => row.identifier));
    return dependsCandidates.value.filter((entry) => !taken.has(entry.identifier));
  });

  /* --------------------------------------------------- auto-save machine */
  const saveState = ref("idle");
  const saveError = computed(() => saveState.value === "error");
  let saveToken = 0;
  let savedTimer = null;
  let saveBaseline = { assignee: "", labels: [] };
  let saveBaselineVersion = null;

  function failSave() {
    clearTimeout(savedTimer);
    saveToken += 1;
    saveState.value = "error";
  }

  function resetSave() {
    clearTimeout(savedTimer);
    saveToken += 1;
    saveState.value = "idle";
    saveBaseline = { assignee: assigneeName.value, labels: [...labelNames.value] };
    saveBaselineVersion = task.value?.version ?? null;
  }

  async function save(field, value) {
    const token = (saveToken += 1);
    clearTimeout(savedTimer);
    saveState.value = "saving";
    try {
      await saveDetailField(field, value, { ifVersion: saveBaselineVersion ?? undefined });
      if (token !== saveToken) return;
      saveBaseline = { ...saveBaseline, [field]: field === "labels" ? [...value] : value };
      saveBaselineVersion = board.detail?.task?.version ?? saveBaselineVersion;
      saveState.value = "saved";
      savedTimer = setTimeout(() => {
        if (token === saveToken) saveState.value = "idle";
      }, SAVE_BEAT_MS);
    } catch {
      if (token !== saveToken) return;
      saveState.value = "error";
    }
  }

  const ASSIGNEE_ONLY_FIELDS = Object.freeze({ assignee: true });

  function commitField(field, raw) {
    if (Object.hasOwn(ASSIGNEE_ONLY_FIELDS, field) && !canEditAssignee.value) return;
    const value = String(raw ?? "").trim();
    if (value === saveBaseline[field]) return;
    if (value === "") return failSave();
    void save(field, value);
  }

  function commitLabels() {
    const next = [...labelDraft.value];
    if (sameSet(next, saveBaseline.labels)) return;
    void save("labels", next);
  }

  async function runCommit(commit) {
    const token = (saveToken += 1);
    clearTimeout(savedTimer);
    saveState.value = "saving";
    try {
      await commit();
      if (token !== saveToken) return true;
      saveState.value = "saved";
      savedTimer = setTimeout(() => {
        if (token === saveToken) saveState.value = "idle";
      }, SAVE_BEAT_MS);
      return true;
    } catch (err) {
      if (token !== saveToken) return false;
      saveState.value = "error";
      pushToast(t(errorTextKey(err), identifier.value), "danger");
      return false;
    }
  }

  /* ------------------------------------------------- menus & card actions */
  function closePropMenus() {
    statusMenuOpen.value = false;
    priorityMenuOpen.value = false;
  }
  function toggleStatusMenu() {
    const next = !statusMenuOpen.value;
    closePropMenus();
    statusMenuOpen.value = next;
  }
  function togglePriorityMenu() {
    const next = !priorityMenuOpen.value;
    closePropMenus();
    priorityMenuOpen.value = next;
  }

  async function chooseStatus(to) {
    closePropMenus();
    if (to === status.value || !statusTargets.value.includes(to)) return;
    if (to === STATUS.CANCELED) {
      askConfirm({
        titleKey: "confirm.cancelCard.title",
        bodyKey: "confirm.cancelCard.body",
        actionKey: "confirm.cancelCard.action",
        run: () => runCommit(() => saveDetailField("status", STATUS.CANCELED)),
      });
      return;
    }
    await runCommit(() => saveDetailField("status", to));
  }

  async function choosePriority(to) {
    closePropMenus();
    if (to === priority.value) return;
    await runCommit(() => saveDetailField("priority", to));
  }

  async function acceptCard() {
    if (!acceptanceWaiting.value) return;
    await runCommit(() => saveDetailField("status", STATUS.DONE));
  }

  function cancelSendBack() {
    sendBackOpen.value = false;
    sendBackReason.value = "";
    sendBackCommentSent.value = false;
  }

  async function confirmSendBack() {
    const body = sendBackReason.value.trim();
    if (!body || !sendBackReady.value || sendBackBusy.value || !task.value) return;
    sendBackBusy.value = true;
    try {
      if (!sendBackCommentSent.value) {
        try {
          await addComment(task.value.identifier, body);
          sendBackCommentSent.value = true;
        } catch {
          return;
        }
      }
      const landed = await runCommit(() => saveDetailField("status", STATUS.IN_PROGRESS));
      if (landed) cancelSendBack();
    } finally {
      sendBackBusy.value = false;
    }
  }

  function cancelReopen() {
    reopenOpen.value = false;
    reopenReason.value = "";
  }

  async function confirmReopen() {
    if (!reopenReady.value || reopenBusy.value || !task.value) return;
    reopenBusy.value = true;
    try {
      await reopenTask(task.value, reopenReason.value.trim());
      reopenOpen.value = false;
      reopenReason.value = "";
    } catch {
      // Already reported by `reopenTask`.
    } finally {
      reopenBusy.value = false;
    }
  }

  function startDescriptionEdit() {
    if (readonly.value) return;
    descriptionDraft.value = task.value?.description ?? "";
    descriptionMode.value = "edit";
  }

  function cancelDescriptionEdit() {
    descriptionMode.value = "read";
    descriptionDraft.value = task.value?.description ?? "";
  }

  async function saveDescription() {
    if (descriptionDraft.value.trim() === "") return failSave();
    await save("description", descriptionDraft.value);
    if (saveState.value !== "error") descriptionMode.value = "read";
  }

  async function addDependsRow(value) {
    const refId = String(value ?? "").trim();
    if (refId === "" || readonly.value) return;
    const landed = await runCommit(() => addDepends(refId));
    if (landed) dependsAddDraft.value = "";
  }

  async function removeDependsRow(row) {
    if (readonly.value || !row) return;
    await runCommit(() => removeDepends(row.relationId));
  }

  async function removeAttachmentRow(row) {
    if (readonly.value) return;
    await runCommit(() => removeAttachment(row.id));
  }

  async function submitComment() {
    const body = commentDraft.value.trim();
    if (!body || !task.value || commentBusy.value) return;
    commentBusy.value = true;
    try {
      await addComment(task.value.identifier, body);
      commentDraft.value = "";
    } catch {
      // Reported by `addComment`; keep draft for retry.
    } finally {
      commentBusy.value = false;
    }
  }

  async function submitSteer() {
    const body = steerDraft.value.trim();
    const currentRun = activeRun.value;
    if (!body || !task.value || !currentRun || steerBusy.value) return;
    steerBusy.value = true;
    steerError.value = "";
    try {
      await createSupplement(task.value.identifier, {
        body,
        idem: steerIdem.value,
        expected_session_id: currentRun.session_id,
        expected_dispatch_gen: currentRun.dispatch_gen,
      });
      steerDraft.value = "";
      steerIdem.value = newSteerIdem();
      pushToast(t("drawer.steer.sent"), "success");
    } catch (err) {
      steerError.value = t(errorTextKey(err), task.value.identifier);
    } finally {
      steerBusy.value = false;
    }
  }

  /* --------------------------------------------------- lifecycle syncs */
  function syncCardOpen() {
    assigneeDraft.value = assigneeName.value;
    labelDraft.value = [...labelNames.value];
    commentDraft.value = "";
    steerDraft.value = "";
    steerError.value = "";
    steerIdem.value = newSteerIdem();
    descriptionMode.value = "read";
    descriptionDraft.value = task.value?.description ?? "";
    dependsAddDraft.value = "";
    closePropMenus();
    resetSave();
  }

  function syncRemoteFields() {
    const nextAssignee = assigneeName.value;
    const assigneeDirty = assigneeDraft.value !== saveBaseline.assignee;
    if (!assigneeDirty) {
      saveBaseline = { ...saveBaseline, assignee: nextAssignee };
      assigneeDraft.value = nextAssignee;
    }
    const nextLabels = [...labelNames.value];
    const labelsDirty = !sameSet(labelDraft.value, saveBaseline.labels);
    if (!labelsDirty) {
      saveBaseline = { ...saveBaseline, labels: nextLabels };
      labelDraft.value = nextLabels;
    }
    const descriptionDirty =
      descriptionMode.value === "edit" && descriptionDraft.value !== (task.value?.description ?? "");
    if (descriptionMode.value === "read") descriptionDraft.value = task.value?.description ?? "";
    if (!assigneeDirty && !labelsDirty && !descriptionDirty) {
      saveBaselineVersion = task.value?.version ?? saveBaselineVersion;
    }
  }

  function syncSessionsPresence(present) {
    if (!present && activeTab.value === "sessions") activeTab.value = "details";
  }

  return {
    // drafts & UI state
    commentDraft,
    commentBusy,
    steerDraft,
    steerBusy,
    steerError,
    assigneeDraft,
    labelDraft,
    dependsAddDraft,
    descriptionMode,
    descriptionDraft,
    statusMenuOpen,
    priorityMenuOpen,
    reopenOpen,
    reopenReason,
    reopenBusy,
    sendBackOpen,
    sendBackReason,
    sendBackBusy,
    sendBackCommentSent,
    activeTab,
    // card & permissions
    detail,
    task,
    open,
    loadingDetail,
    identifier,
    title,
    status,
    statusValue,
    priority,
    assigneeName,
    reporterName,
    createdStamp,
    isAgent,
    assigneeKind,
    assigneeBadge,
    claimedBy,
    platform,
    projectLabel,
    comments,
    activities,
    labelNames,
    stall,
    stallNeedsHuman,
    stallReasonText,
    stallDuration,
    stallCount,
    stallHoldCode,
    stallProjectDir,
    stallPaths,
    stallNextText,
    stallCommand,
    attachments,
    readonly,
    canEditAssignee,
    statusTargets,
    statusLocked,
    reopenReady,
    activityRows,
    commentRows,
    // tabs & sessions
    sessions,
    supplements,
    activeRun,
    supplementGroups,
    hasSessions,
    tabs,
    sessionTrail,
    // reports / evolution / acceptance
    reports,
    reportRows,
    latestReport,
    acceptanceRows,
    kindValue,
    isEpic,
    isEvolution,
    isContainer,
    cardChildren,
    servedChildCounts,
    evolutionAcceptance,
    evolutionLedger,
    evolutionProgress,
    subtaskProgress,
    showSubtaskProgress,
    acceptanceDisplayRows,
    evolutionCriteriaText,
    evolutionGoal,
    deliverySummary,
    reviewRounds,
    acceptanceWaiting,
    acceptanceNotReady,
    sendBackReady,
    leftoverRows,
    peopleOptions,
    labelOptions,
    // relations
    relationEdges,
    parentRow,
    reviewOfRow,
    childRows,
    evolutionReading,
    childGroups,
    childCount,
    relatedRows,
    blocksRows,
    dependsRows,
    reviewedByRows,
    hasHierarchyRelations,
    relationsEmpty,
    dependsAddOptions,
    // auto-save & actions
    saveState,
    saveError,
    failSave,
    resetSave,
    save,
    commitField,
    commitLabels,
    runCommit,
    closePropMenus,
    toggleStatusMenu,
    togglePriorityMenu,
    chooseStatus,
    choosePriority,
    acceptCard,
    cancelSendBack,
    confirmSendBack,
    cancelReopen,
    confirmReopen,
    startDescriptionEdit,
    cancelDescriptionEdit,
    saveDescription,
    addDependsRow,
    removeDependsRow,
    removeAttachmentRow,
    submitComment,
    submitSteer,
    // lifecycle syncs
    syncCardOpen,
    syncRemoteFields,
    syncSessionsPresence,
  };
}
