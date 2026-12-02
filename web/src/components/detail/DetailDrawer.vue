<script setup>
/**
 * B09 · Task detail drawer, with B16's agent-session provenance and the drawer
 * families of the assignee/reporter (B22) and label (B25) controls.
 *
 * One drawer component renders for any card (the prototype's per-card
 * `<template>` clones are a jQuery mechanism; the *hooks* are the contract, the
 * template multiplicity is not). The drawer is toggled by **`data-state`** — the
 * one state source, which is C06's own vocabulary and is unchanged — and never by
 * a stylesheet rule; since R14 §8 U4 the `aside` carries no `hidden` attribute at
 * all, its closed face being the prototype's `translateX(100%)` +
 * `visibility: hidden` pair (`.td-drawer`, `app.css`). Escape closes through
 * `App.vue`'s own `keydown` arm (it calls `closeDetail`); this drawer restores
 * no focus to the opener.
 *
 * The body is **always in the document** — the contract counts hooks like
 * `[data-detail-labels]` with no `when` precondition, so they must exist while
 * the drawer is closed; only their values are empty at rest.
 */
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from "vue";

import {
  allowedTargets,
  board,
  addComment,
  addDepends,
  cardBadgeOf,
  COLUMN_STATUSES,
  closeDetail,
  consumeDetailIntent,
  dependsCandidates,
  detailDepends,
  authorLabel,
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
  uploadAttachment,
} from "../../stores/board.js";
import { acceptanceRowsFor, deliverySummaryOf } from "../../lib/acceptance.js";
import { mergeById } from "../../lib/board-merge.js";
import { ACCEPTANCE_MODE, COMMENT_KIND, ERROR_CODE, PRIORITY, SESSION_STATUS, STATUS, TASK_KIND } from "../../lib/board-enums.js";
import { askConfirm } from "../../stores/confirm.js";
import { reviewRoundsFor, reviewTargetOf } from "../../lib/review.js";
import { isAcceptanceWaiting } from "../../lib/waiting-queue.js";
import { resolveDetailTab } from "../../lib/activity-feed.js";
import { renderMarkdown } from "../../lib/markdown.js";
import { activityLine, relativeTime } from "../../lib/activity.js";
import { absoluteStamp, newestFirst } from "../../lib/time.js";
import { attachmentRows } from "../../lib/attachments.js";
import { canResume, resumeCommand } from "../../lib/session-resume.js";
import { sessionWorkspace } from "../../lib/session-workspace.js";
import { sessionTelemetryView } from "../../lib/session-telemetry.js";
import { errorTextKey } from "../../i18n/messages.mjs";
import {
  blocksRowsOf,
  descendantRows,
  detailKind,
  parentRowOf,
  relatedRowsOf,
  relationsEmptyOf,
} from "../../lib/detail-relations.js";
import { assigneeEditable } from "../../lib/detail-edit.js";
import { subtaskProgressOf } from "../../lib/card-progress.js";
import {
  evolutionAcceptanceRowsOf,
  evolutionChildGroupsOf,
  evolutionOf,
  evolutionProgressOf,
  isReviewEvaluation,
} from "../../lib/evolution.js";
import { api, ApiError } from "../../services/api.js";
import { pushToast } from "../../stores/ui.js";
import { t, unit } from "../../i18n/index.js";

import ComboField from "../combo/ComboField.vue";
import MarkdownEditor from "../create/MarkdownEditor.vue";
import MarkdownBlock from "./MarkdownBlock.vue";

const commentDraft = ref("");
/** One comment at a time: the button is disabled while the POST is in flight. */
const commentBusy = ref(false);
const assigneeDraft = ref("");
const labelDraft = ref([]);
/**
 * The add box's draft (TP-0075). `depends_on` is no longer a multi-chip set:
 * each existing prerequisite is its own row with a delete button, and this is
 * the one value an add gesture produces. It is the **only** commit trigger —
 * `update:modelValue` — so a blur can never write the same edge twice.
 */
const dependsAddDraft = ref("");
/** Description is the one section with two faces; the attribute is the switch. */
const descriptionMode = ref("read");
const descriptionDraft = ref("");
/** The two in-place property menus (status / priority). */
const statusMenuOpen = ref(false);
const priorityMenuOpen = ref(false);
/** The reopen prompt — a terminal card's one writable surface. */
const reopenOpen = ref(false);
const reopenReason = ref("");
const reopenBusy = ref(false);
const reopenInput = ref(null);
/**
 * The Acceptance tab's two acts. `sendBackOpen` is the prompt for the note the
 * worker needs; `sendBackCommentSent` remembers that the note already landed if
 * the move that follows is refused — a retry must not post it twice. (The write
 * order is comment first, move second: see `confirmSendBack`.)
 */
const sendBackOpen = ref(false);
const sendBackReason = ref("");
const sendBackBusy = ref(false);
const sendBackCommentSent = ref(false);
const sendBackInput = ref(null);
const fileInput = ref(null);
/** The id of the attachment whose download is in flight (the row's busy beat). */
const busyAttachment = ref("");
/**
 * The attachment whose **full-screen preview dialog** is open — one at a time.
 * `previewToken` invalidates an older fetch when the reader moves to another row
 * before it lands; `previewUrl` is the blob URL for image/video/pdf and
 * `previewHtml` the rendered markdown (the two are never both set).
 */
const openPreviewId = ref("");
const previewState = ref("idle");
const previewUrl = ref("");
const previewHtml = ref("");
/** The dialog itself — the seat that takes focus when it opens. */
const previewDialog = ref(null);
/** The row button that opened the dialog, so focus can go back to it. */
let previewTrigger = null;
let previewToken = 0;

/** The drawer panel itself — the seat that takes focus when it opens (C2). */
const drawerEl = ref(null);

const detail = computed(() => board.detail);
const task = computed(() => detail.value?.task ?? null);
/**
 * The panel is open the moment the reader asks for it, **before** its card has
 * been read. `openDetail()` clears `detail` and flips `drawerState` in one act,
 * so `detail === null` while the state is not `closed` *is* the loading window:
 * the panel slides in with a skeleton and swaps in the real content when the
 * fan-out lands. (Previously `open` also required `task`, so a click on a card
 * did nothing visible until every read had returned.)
 */
const open = computed(() => board.drawerState !== "closed");
const loadingDetail = computed(() => open.value && task.value === null);

const identifier = computed(() => task.value?.identifier ?? "");
const title = computed(() => task.value?.title ?? "");
const status = computed(() => task.value?.status ?? STATUS.BACKLOG);
const priority = computed(() => priorityOf(task.value));
const assigneeName = computed(() => task.value?.assignee?.display_name ?? "");
const reporterName = computed(() => task.value?.reporter?.display_name ?? "");
/**
 * TP-0407 — the card's creation stamp as a read-only property row. The wire
 * carries ISO UTC; the row shows the reader's local wall clock through the same
 * `absoluteStamp` every other absolute time uses, and keeps the raw ISO in the
 * `<time datetime>`. A missing or unreadable stamp yields `null`, so the whole
 * row (label and value together) is not rendered — never `NaN`/`Invalid Date`,
 * and never a label stranded beside an empty cell.
 */
const createdStamp = computed(() => {
  const iso = task.value?.created_at ?? "";
  const text = absoluteStamp(iso);
  return text ? { iso, text } : null;
});
// A kind is a platform since 0023, so "is this an agent" is "is it not the human".
const isAgent = computed(() => isAgentKind(task.value?.assignee?.kind));
/**
 * The assignee's kind as the contract's own attribute value. The prototype
 * carries `data-assignee-kind="agent"` on the value row **and** on its avatar
 * (R14 §2.4 / A19); only an agent has a kind to state, so a human card leaves
 * the attribute off rather than writing an empty one.
 */
const assigneeKind = computed(() => kindLabel(task.value?.assignee?.kind));
/**
 * TP-0443 — the assignee row's platform badge reads the card's **assignment
 * snapshot** and nothing else, exactly as the board's card does (TP-0440, the
 * one read port `cardBadgeOf`): a platform kind states its platform, and any
 * other agent kind — the generic `agent`, the live board's 96% case — states
 * the generic marker, so an agent card's badge is never empty. It has no name
 * to infer from: an assignee moves between platforms, and the snapshot is what
 * this card recorded at assignment time.
 */
const assigneeBadge = computed(() => cardBadgeOf(task.value?.assignee?.kind));
// The **session rows'** execution platform, a different question: the card's
// own reference first, the registry aggregate as the fallback for a reference
// that recorded none. The assignee badge above deliberately does not read this.
const platform = computed(() => platformOfKind(task.value?.assignee?.kind) ?? platformOf(assigneeName.value));
const projectLabel = computed(() => board.projects.find((p) => p.id === task.value?.project_id)?.name ?? "");
const initial = (name) => (name ? name.charAt(0).toUpperCase() : "?");

const comments = computed(() => detail.value?.comments ?? []);
const activities = computed(() => detail.value?.activities ?? []);
const labelNames = computed(() => task.value?.labels ?? []);

/**
 * TP-0392 — the stall watchdog's active record. The wire projects the loop's
 * `meta.stall` marker to `task.stall`; `null` means the card is making
 * progress, so the badge and the notice disappear with the same data. The
 * reason is a closed vocabulary (`foundation/stall-watch.mjs`): a known reason
 * reads its translated label, and an unknown one falls back to its raw name
 * rather than showing an i18n key.
 */
const stall = computed(() => task.value?.stall ?? null);
const stallReasonText = computed(() => {
  const reason = stall.value?.reason ?? "";
  if (reason === "") return "";
  const key = `drawer.stall.reason.${reason}`;
  const text = t(key);
  return text === key ? reason : text;
});
const stallPaths = computed(() => (Array.isArray(stall.value?.paths) ? stall.value.paths : []));
const stallNextText = computed(() => stall.value?.next_action ?? "");

/**
 * The attachment rows come from the **`attachments` table** — the listing
 * `openDetail` reads (`GET /api/v1/tasks/:ref/attachments`), which is the G2
 * ruling (T-20261014-212017-2: the table is the one source; `meta.attachments`
 * has no writer and is not introduced). With no task open there is nothing to
 * list *and* nothing to say about it, so the section renders neither rows nor
 * the "no attachments" state.
 */
const attachments = computed(() => attachmentRows(detail.value?.attachments));
/** The row the dialog is showing (a re-read can remove it; the watcher closes then). */
const previewRow = computed(() => attachments.value.find((row) => row.id === openPreviewId.value) ?? null);

/**
 * The two property menus' value domains, in the prototype's own order: the
 * seven **stage** statuses (not the eight-value `STATUSES`, which carries M1's
 * `awaiting` overlay — a state a card wears while staying on its stage, never a
 * menu row) and the five priorities ascending.
 */
const STATUS_MENU = COLUMN_STATUSES;
const PRIORITY_MENU = ["none", PRIORITY.LOW, PRIORITY.MEDIUM, PRIORITY.HIGH, PRIORITY.URGENT];

/**
 * `done`/`canceled` are terminal (E-2): the drawer opens read-only, every
 * field control is disabled, and the badge says why. The one exception is the
 * audited **Reopen** control: it returns the card to `todo`, requires a reason,
 * and is deliberately not part of the generic move menu (which cannot ask for
 * one).
 */
const readonly = computed(() => status.value === STATUS.DONE || status.value === STATUS.CANCELED);

/**
 * TP-0075 round 2 — the assignee settles when work starts. The window itself
 * is `lib/detail-edit.js#assigneeEditable`; this alias exists so the template
 * and the commit guard read one value. `awaiting` is an overlay on an
 * in-flight card, so it is read-only like every other post-`todo` status.
 */
const canEditAssignee = computed(() => assigneeEditable(status.value));

/**
 * The status combo keeps all seven stage rows (the prototype's fixed menu, and
 * the contract's count), but a row is only selectable when it is a
 * human-facing target of the card's current status (`UI_TRANSITIONS`). The
 * server still owns the final word; this only stops offering a move the board
 * will refuse. A status with no human-facing target locks the trigger too, so
 * the reader is not invited into a menu where every row is inert.
 */
const statusTargets = computed(() => allowedTargets(status.value));
const statusLocked = computed(() => readonly.value || statusTargets.value.length === 0);

/** The service's own minimum; the confirm button follows it so the refusal is local. */
const reopenReady = computed(() => reopenReason.value.trim().length >= 8);

/**
 * The activity rows: actor + a localised sentence + a relative timestamp whose
 * `title` carries the absolute one. `event` is the core's vocabulary, so an
 * event without a catalogue sentence reads as its own name (see `lib/activity.js`).
 * `agent` picks the actor's face — an agent's handle is monospaced, exactly as
 * the prototype's `font-medium td-mono` states it (R14 D46).
 *
 * The list reads **newest first** (nearest in time at the top) and the drawer
 * owns that order: `newestFirst` sorts whatever the read answered, so a board
 * that ignored the `order=desc` parameter cannot invert the trail.
 */
const activityRows = computed(() =>
  newestFirst(activities.value).map((row) => ({
    id: row.id,
    actor: row.actor_id ?? "—",
    // An actor's kind is a platform (`claude`, `codex`, …) or the reserved
    // `human`; only the assignee category ever reads the literal `agent`. The
    // rule lives in `lib/actor-kind.js` — comparing to `"agent"` here made the
    // branch dead and dressed every agent's row as a person's.
    agent: isAgentKind(row.actor_kind),
    line: activityLine(row),
    stamp: relativeTime(row.created_at),
  })),
);

/**
 * The comment rows (B09's `[data-detail-comments]`): avatar, meta line and body.
 * The meta line names three things — the author, the kind, and when — and the
 * kind is the comment's own `decision` first, then the author's `agent`/`human`/
 * `system` (the catalogue's `comment.*` trio, R14 D40, plus the implementation's
 * `comment.system` in `i18n/extra.mjs` — the prototype has no board writer). A decision comment is *quoted*
 * (`[data-detail-comments] .td-comment-decision`) and its kind rides a chip, as
 * the prototype has it.
 *
 * Newest first, for the same reason as the activity trail: the composer sits
 * above the list, so the freshest answer and the box that writes the next one
 * stay together whichever order the read answered.
 */
const commentRows = computed(() =>
  newestFirst(comments.value).map((row) => {
    const name = row.author?.display_name ?? row.author_id ?? "—";
    const decision = row.kind === COMMENT_KIND.DECISION;
    return {
      id: row.id,
      name,
      initials: initial(name),
      // Same rule as the activity trail: `human` is the one reserved kind, and
      // an absent kind reads as a person's (nothing was recorded).
      agent: isAgentKind(row.author_kind),
      // The *word* is three-valued: the board's own writes (`system`) are
      // neither a person's nor an agent's, and saying "human" for them would be
      // the same lie the kind column stopped telling.
      label: authorLabel(row.author_kind),
      decision,
      stamp: relativeTime(row.created_at),
      body: row.body ?? "",
    };
  }),
);

/* ---------------------------------------------------------- v4 · tab shell */
/**
 * The drawer's seven tabs. **Relations is the implementation's own tab** (the
 * prototype keeps its groups inside Details): parent, children and
 * prerequisites are structural reads across the card tree, so they get a
 * landing of their own instead of a scroll to the bottom of Details. It sits
 * directly after Details; the rest keep the prototype's order (Sessions last:
 * it is the data-driven tab and wraps at narrow widths). The Sessions tab is
 * driven by `sessions.length > 0` — not assignee-kind: the server does not tie
 * a session to the card's assignee, so a human card can carry real session rows
 * and must show them.
 */
const TAB_ORDER = ["details", "relations", "activity", "reports", "acceptance", "leftovers", "sessions"];
const activeTab = ref("details");
/**
 * The landing intent's focus seat (B26 → B09). `pendingFocus` is the entry the
 * open asked for, taken once when the drawer's beat lands; `focusedEntry` is
 * which entry currently holds DOM focus, and that is what draws the ring — a
 * programmatic focus after a pointer press does not reliably match
 * `:focus-visible`, so the state has to be ours. `null` / `""` means the panel
 * itself is the seat (the old rule).
 */
const pendingFocus = ref(null);
const focusedEntry = ref("");
const isEntryFocused = (kind, id) => focusedEntry.value === `${kind}:${id}`;
/** One transition length (`--dur-2` = 180ms); see the open watcher's note. */
const FOCUS_BEAT_MS = 200;
let focusTimer = null;
let openedAt = 0;
const tabEls = new Map();
function setTabRef(name, el) {
  if (el) tabEls.set(name, el);
  else tabEls.delete(name);
}
const sessions = computed(() => detail.value?.sessions ?? []);
const hasSessions = computed(() => sessions.value.length > 0);

/**
 * The copy seat shared by the session id and the resume command (the prototype's
 * `data-agent-session-id` shape): the value copies itself through a throwaway
 * textarea + `execCommand`, because the Clipboard API is unavailable in a
 * non-secure context and a failed permission must still tell the reader what the
 * value was.
 */
function copyText(value) {
  const text = String(value ?? "").trim();
  if (text === "" || text === "—") return;
  let copied = false;
  try {
    const helper = document.createElement("textarea");
    helper.value = text;
    helper.setAttribute("readonly", "readonly");
    document.body.appendChild(helper);
    helper.select();
    copied = document.execCommand("copy");
    document.body.removeChild(helper);
  } catch {
    copied = false;
  }
  pushToast(copied ? `${t("toast.copied")}: ${text}` : text, copied ? "success" : "info");
}

const tabs = computed(() =>
  TAB_ORDER.map((name) => ({
    name,
    key: `drawer.tab.${name}`,
    visible: name !== "sessions" || hasSessions.value,
  })),
);
function selectTab(name) {
  if (!tabs.value.find((tab) => tab.name === name)?.visible) return;
  // The reader's own click wins over a landing that is still inside its beat.
  pendingFocus.value = null;
  activeTab.value = name;
}
function onTabKeydown(event) {
  const visible = tabs.value.filter((tab) => tab.visible).map((tab) => tab.name);
  const index = visible.indexOf(activeTab.value);
  if (index === -1) return;
  let next = null;
  if (event.key === "ArrowRight") next = (index + 1) % visible.length;
  else if (event.key === "ArrowLeft") next = (index - 1 + visible.length) % visible.length;
  else if (event.key === "Home") next = 0;
  else if (event.key === "End") next = visible.length - 1;
  if (next === null) return;
  event.preventDefault();
  selectTab(visible[next]);
  nextTick(() => tabEls.get(visible[next])?.focus());
}
/* A different card starts on Details; a card without sessions can never leave
   a hidden Sessions tab selected. */
watch(() => task.value?.id, () => {
  // A caller that knows more than the status does names the landing once (the
  // waiting queue: a delivery opens Acceptance, a question Activity; an
  // Activity row: its tab and the comment/report it came from). The intent is
  // consumed here and cleared in the same act, so it can never colour a later
  // open. With no intent, the old rule stands: a card that stopped for a human
  // opens where the question and the comment box are; every other card keeps
  // the design's Details default.
  const intent = consumeDetailIntent(task.value?.identifier);
  pendingFocus.value = intent?.focus ?? null;
  focusedEntry.value = "";
  activeTab.value = resolveDetailTab(intent?.tab, task.value?.status);
  cancelReopen();

  // Switching cards while the drawer is already open: the panel is visible, so
  // the landing need not wait for the open beat. (A fresh open is settled by the
  // open watcher; if the detail lands late, this branch fires after the beat has
  // already passed and the pending focus is still there to take.)
  if (pendingFocus.value && board.drawerState === "open" && Date.now() - openedAt >= FOCUS_BEAT_MS) {
    nextTick(settleFocus);
  }
  // The Acceptance tab's prompt belongs to one card: a draft about another
  // card's delivery must never be one click from being sent back.
  cancelSendBack();
});
watch(hasSessions, (present) => {
  if (!present && activeTab.value === "sessions") activeTab.value = "details";
});

/**
 * The session trail: the running session first, then the closed/failed ones
 * newest-first. The API returns `ts ASC`, so the client owns this order; the
 * old single-session view picked `sessions[0]` — the OLDEST — when nothing was
 * running, which is the wrong handle to resume from.
 */
const sessionTrail = computed(() => {
  const rows = [...sessions.value];
  rows.sort((a, b) => {
    const ar = a.status === SESSION_STATUS.RUNNING ? 0 : 1;
    const br = b.status === SESSION_STATUS.RUNNING ? 0 : 1;
    if (ar !== br) return ar - br;
    return String(b.ts ?? "").localeCompare(String(a.ts ?? ""));
  });
  return rows.map((row) => {
    // The runtime's own conversation id (never the board's derived
    // `session_id`), rendered as the command a human pastes into a terminal.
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
      // A row for a known runtime with no recorded id still says why there is
      // no command; an unknown owner kind (a human row, `system`) says nothing.
      resumeMissing: canResume(row.owner_kind) && resume === "",
      // TP-0500 — the workspace the loop recorded for this conversation (its
      // directory and lane branch), or `null` when the row carries neither.
      workspace: sessionWorkspace(row),
      // TP-0416 · TP-0417 · TP-0418 — the strip's four rows (Model / Tokens /
      // Time / Skills), or `null` when the row carries no telemetry at all; the
      // drawer then draws no skeleton.
      telemetry: sessionTelemetryView(row),
    };
  });
});

/* ------------------------------------------------------- v4 · report family */
/**
 * The report family (`GET /api/v1/tasks/:ref/reports`, `reportToWire`): the
 * Reports tab lists every round in the API's own ASC order; Acceptance lists
 * the card's own frozen criteria (`task.acceptance`) joined to the latest
 * round's verdicts — the two are different things, and a card with no delivery
 * still has criteria; Leftovers lists each round's remaining note.
 * The read is best-effort in `openDetail` (a board that predates the route
 * answers `[]`, which is the empty state — never an error).
 */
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
/**
 * The ordinary card's Acceptance tab: the card's frozen baseline joined to the
 * latest delivery report. An evolution does **not** use this directly — its tab
 * is the ledger's list (`acceptanceDisplayRows`, TP-0368), where the criteria
 * carry their method and met-round.
 */
const acceptanceRows = computed(() =>
  acceptanceRowsFor(task.value?.acceptance ?? [], latestReport.value?.acceptance ?? []),
);
/* ------------------------------------------------- TP-0234 · evolution brief */
/**
 * The evolution container's brief and progress, projected by `lib/evolution.js`.
 *
 * The section is **card data**, so it renders only for the evolution kind — an
 * ordinary task has no goal or round budget, and an empty
 * section would be a lie. The ledger's verdicts come from `evolutionLedger`:
 * the current round's review report when the store found one (it rides the
 * review card, so the store reads it on open), else this card's latest delivery
 * report — the same acceptance `latestReport` the Acceptance tab pairs against.
 *
 * The section is resident in the document (`:hidden`, not `v-if`) so the
 * contract can count its hooks while the drawer is closed, like every other
 * block of this window; only the data-bearing rows are conditional.
 */
const isEvolution = computed(() => kindValue.value === TASK_KIND.EVOLUTION);
/**
 * A container is never claimable, so the Assignee row is not a property the
 * drawer can state: both its label and its value leave together (B09). `epic`
 * is the other container kind; `evolution` is this card's.
 */
const isContainer = computed(() => isEvolution.value || isEpic.value);
/**
 * The card's **direct** children in the loaded reading. This is the fallback
 * for progress: the item read now carries the same batched `subtask_*` counts
 * the board card uses, so the two surfaces state one number even when a child
 * sits in a column whose page is not loaded. A child that is a parent itself
 * rolls its own meter, so a grandchild is never counted twice.
 */
const cardChildren = computed(() => {
  const current = task.value;
  if (!current) return [];
  return board.tasks.filter((item) => item.parent_id === current.id);
});
/**
 * The server's batched direct-child counts from the item read, or `null` for a
 * row that predates them.
 */
const servedChildCounts = computed(() => {
  const total = task.value?.subtask_total;
  if (!Number.isInteger(total)) return null;
  return {
    total,
    done: Number.isInteger(task.value.subtask_done) ? task.value.subtask_done : 0,
    canceled: Number.isInteger(task.value.subtask_canceled) ? task.value.subtask_canceled : 0,
  };
});
/**
 * TP-0352 — the criterion ledger's verdict authority is the current round's
 * **review** report (ADR 0027 §6.1: an APPROVE answers every frozen criterion
 * `met`), which the store reads off the review card; the delivery report is the
 * fallback when no review report exists. The same two reports feed the rows,
 * the `met / total` line and the meter, so the three can never disagree.
 */
/**
 * TP-0368 — the evolution's one item list, rendered in the Acceptance tab. The
 * ledger is the verdict authority (review-first, delivery fallback, the split
 * retained); the rows add the evolution's non-criteria baseline entries as
 * ordinary acceptance rows. Details no longer draws a second criteria list.
 */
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
/**
 * The subtask Progress section. It renders on data, never on kind: any card
 * that is not the evolution container and has direct children states the same
 * `done / total` line in the Evolution section's own shape. The evolution
 * container keeps its round/criteria block, so the two can never double up.
 */
const subtaskProgress = computed(() =>
  servedChildCounts.value === null
    ? subtaskProgressOf(cardChildren.value)
    : { total: servedChildCounts.value.total, done: servedChildCounts.value.done },
);
const showSubtaskProgress = computed(() => !isEvolution.value && subtaskProgress.value.total > 0);
/**
 * TP-0368 — the Acceptance tab's list. An evolution renders the ledger's
 * criteria (mark + method + met-round) followed by its non-criteria baseline
 * entries; every other card keeps the ordinary baseline/verdict join.
 */
const acceptanceDisplayRows = computed(() => {
  if (isEvolution.value) return evolutionAcceptance.value.rows;
  return acceptanceRows.value.map((row) => ({
    ...row,
    criterion: false,
    evaluation: null,
    round: null,
  }));
});
/**
 * The `met / total` line: one number when the delivery and the review agree,
 * both when they do not (`Delivery 0 / 6 · Review 6 / 6`, TP-0352). The
 * attributes on the same element carry each half, so the numbers the reader
 * sees and the numbers a test reads are the one projection.
 */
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
/** The ledger's closed status vocabulary → the mark's accessible name. */
const EVOLUTION_STATUS_KEYS = Object.freeze({
  met: "evo.status.met",
  partial: "evo.status.partial",
  not_met: "evo.status.notMet",
  pending: "evo.status.pending",
});
const evolutionStatusKey = (status) => EVOLUTION_STATUS_KEYS[status] ?? "evo.status.pending";
/**
 * The delivery the tab leads with — the latest round's report, as round +
 * author + conclusion. `null` for a card that has not been delivered, so the
 * panel does not invent a round for bare criteria.
 */
const deliverySummary = computed(() => deliverySummaryOf(latestReport.value));
/**
 * ADR 0014 — the reviews that audited this card, oldest round first. The open's
 * own `review_of` read (`detail.reviews`) supplies reviews beyond the loaded
 * column pages; the board rows come **first** so a live event's newer status
 * wins over the snapshot. `null` (the read failed) falls back to the loaded
 * board reading alone.
 */
const reviewRounds = computed(() =>
  reviewRoundsFor(task.value, mergeById(board.tasks, detail.value?.reviews ?? [])),
);
/**
 * Does this card still owe a human the acceptance act?
 *
 * Read from the wire, not derived here: `acceptance_ready` is the board's own
 * answer to "would a person's `in_review → done` pass", computed by
 * `core/commands/acceptance.mjs#acceptanceReady` from the gates the move
 * enforces. The drawer only adds the mode condition (`human`). Offering an act
 * the board would refuse was the TP-0242 bug, so the control is gated on the
 * board's word and nothing else.
 */
const acceptanceWaiting = computed(() => (task.value ? isAcceptanceWaiting(task.value) : false));
/** A `human` card in review whose round is not finished yet — the drawer says why. */
const acceptanceNotReady = computed(
  () =>
    task.value?.acceptance_mode === ACCEPTANCE_MODE.HUMAN &&
    task.value?.status === STATUS.IN_REVIEW &&
    task.value?.acceptance_ready !== true,
);
/** The send-back note is required: the worker has to know what to fix. */
const sendBackReady = computed(() => sendBackReason.value.trim().length > 0);
const leftoverRows = computed(() =>
  reports.value.map((report) => ({
    id: report.id,
    round: report.round,
    text: report.leftovers ?? "",
  })),
);

const peopleOptions = computed(() => board.assignees.map((entry) => ({ name: entry.display_name, kind: kindLabel(entry.kind), platform: platformOf(entry.display_name) })));
const labelOptions = computed(() => labelRoster.value.map((name) => ({ name })));

const descriptionHtml = computed(() => (task.value?.description ? renderMarkdown(task.value.description) : ""));

/**
 * TP-0075 — the Relations area's projections. The area is seven explicit groups
 * now: Reviews (the audited card, TP-0339), Reviewed by (the cards auditing
 * this one, TP-0390), Parent, Children (the **whole** descendant tree from the
 * server), Depends on (rows plus an add-only box), Blocks (the cards this one
 * holds up, TP-0388) and Related. Each group renders on its own data, never on
 * the card's kind: an evolution's increment is a descendant list exactly like
 * an epic's children.
 * `lib/detail-relations.js` owns the pure half (grouping, roster fallbacks,
 * empty predicate); this component only feeds it the current card's reads.
 *
 * The roster is the same one the drawer has always resolved ids against; a card
 * off the loaded page still renders its identifier (the title half is empty),
 * which is the honest fallback rather than a second read.
 */
const rosterLookup = (id) => board.tasks.find((item) => item.id === id);

/** The head badge's word: the stored kind, an absent/unknown one reading as `task`. */
const kindValue = computed(() => detailKind(task.value?.kind));
const isEpic = computed(() => kindValue.value === TASK_KIND.EPIC);
const relationEdges = computed(() => detail.value?.relations?.relations ?? []);
const parentRow = computed(() => parentRowOf(relationEdges.value, task.value?.id, rosterLookup));
/**
 * TP-0339 — the card this review audits. The same projection the board card
 * uses (`lib/review.js#reviewTargetOf`): the roster row when it is loaded, the
 * mirror's reference when it is not, and nothing at all when neither resolves.
 */
const reviewOfRow = computed(() => reviewTargetOf(task.value, board.tasks));
// The roster is the status's live half: a child's own `task_moved` patches
// `board.tasks`, while the relations snapshot only refetches for relation
// events. An off-page descendant falls back to the row the server sent.
const childRows = computed(() => descendantRows(detail.value?.relations?.descendants, rosterLookup));
/**
 * The evolution reading: the loaded board pages plus the open's own
 * `meta.evolution_of` read, board rows first so a live status wins. The extra
 * read is what keeps earlier increments visible when they sit in columns whose
 * pages are not loaded.
 */
const evolutionReading = computed(() => mergeById(board.tasks, detail.value?.evolutionHistory ?? []));
/**
 * The Children group as the Relations area states it. An evolution's children
 * carry the round that planned them — the current increment through the parent
 * edge, every earlier increment through `meta.evolution_of` + `meta.plan_round`
 * (a replan detaches the edge, never the card) — so the list is grouped by
 * round, current first. Every other card is one plain group with no round
 * label. The rows are the same shape either way: identifier, title, stage.
 */
const childGroups = computed(() => {
  if (isEvolution.value) return evolutionChildGroupsOf(task.value, childRows.value, evolutionReading.value);
  return childRows.value.length > 0 ? [{ round: null, cards: childRows.value }] : [];
});
const relatedRows = computed(() => relatedRowsOf(relationEdges.value, task.value?.id, rosterLookup));
/**
 * TP-0388 — the cards this one holds up. The route's dedicated `blocks` half is
 * the source: its rows are this card as the edge's source, so the group reads
 * the downstream direction and never borrows the Depends group's edges. The
 * status is the roster's (an off-page card keeps its identifier and no chip).
 */
const blocksRows = computed(() => blocksRowsOf(detail.value?.relations?.blocks, task.value?.id, rosterLookup));
const dependsRows = computed(() => detailDepends.value);
const relationsEmpty = computed(() =>
  relationsEmptyOf({
    parent: parentRow.value,
    // The children a reader can see: an evolution's round groups, not only the
    // current increment's `descendants`.
    children: childGroups.value.flatMap((group) => group.cards),
    depends: dependsRows.value,
    blocks: blocksRows.value,
    related: relatedRows.value,
    reviewOf: reviewOfRow.value,
    // TP-0390 — the reviews pointed *at* this card. Same projection as the
    // group and the Acceptance tab, so the predicate cannot call the area empty
    // while a reviewing row is on screen.
    reviewedBy: reviewRounds.value,
  }),
);

/**
 * The add box's candidates: the same prerequisite roster the old chip control
 * offered (the card itself and its parent chain removed, `dependsCandidates`),
 * minus the prerequisites the card already has. An already-taken card in the
 * menu would be a no-op the reader cannot see.
 */
const dependsAddOptions = computed(() => {
  const taken = new Set(dependsRows.value.map((row) => row.identifier));
  return dependsCandidates.value.filter((entry) => !taken.has(entry.identifier));
});

/* ----------------------------------------- R14 §2.1 C2 · focus enters the drawer */

/**
 * Focus enters the drawer, but **not** on the ✕. The prototype's
 * `focusWhenOpen($("[data-detail-close]"), $panel)` seats the default focus on
 * the close button; the product override is to put it on the drawer panel
 * itself instead (`tabindex="-1"` on the root: programmatically focusable, not
 * in the tab order). Keyboard focus still enters the dialog, and the ✕ stays
 * reachable with Tab — only the default seat changed.
 *
 * The move waits **one transition length** and only then focuses — and only if
 * the panel still reads `data-state === "open"`, which is the prototype's own
 * guard, so a drawer closed within that beat is never focused. (`focusWhenOpen`
 * is itself a 200 ms `setTimeout` around exactly that attribute check; the
 * app's panel transition is `--dur-2` = 180 ms, `styles/tokens.css`.)
 *
 * The wait is load-bearing, not cosmetic. `.td-drawer` is `visibility: hidden` on
 * its closed face and `visibility: visible` on its open one (R14 §8 U4: the panel
 * carries no `hidden` at all), and `visibility` is a *discrete* transition — at
 * progress 0 it still resolves to `hidden`, so on the first frame of the open
 * beat the panel is not focusable and a `.focus()` there is silently a no-op. A
 * `nextTick` flushes the *attribute*, not the style, so it lands inside that
 * frame. (082552 wrote the `nextTick` beat against the pre-U4 panel, whose
 * `hidden`/`display: none` was withdrawn synchronously; U4 is what makes the wait
 * necessary.)
 *
 * This is the *only* focus this component moves, and only ever **into** the
 * panel: Escape and the ✕ still close the drawer through `App.vue`'s keydown arm
 * exactly as before. (The card's "关闭回 opener" half has no drawer-side
 * implementation to preserve — `web/src` focuses nothing on close, and neither
 * does the prototype's `closeDetail`, which only clears `aria-selected` on the
 * cards. The opener-return the contract states is the access panel's,
 * `test/web/blocks.contract.mjs` B19.)
 *
 * A landing intent may additionally name an **entry** (B26: the comment or the
 * report the row came from). The named entry takes the seat when the drawer has
 * it loaded; when it does not, the panel keeps the old seat and the miss is
 * stated once as an info toast. Both outcomes land on the same beat, and the
 * entry's ring is driven by `[data-detail-focus]`, which exists only while that
 * entry holds DOM focus.
 */
function clearFocusTimer() {
  if (focusTimer !== null) {
    clearTimeout(focusTimer);
    focusTimer = null;
  }
}

/** The entry the intent names, or null when it is not in the loaded history. */
function focusNode(focus) {
  const root = drawerEl.value;
  if (!root || !focus) return null;
  if (focus.kind === "comment") {
    return (
      [...root.querySelectorAll("[data-detail-comment-id]")].find(
        (el) => el.getAttribute("data-detail-comment-id") === focus.id,
      ) ?? null
    );
  }
  if (focus.kind === "report") {
    // The id first; the round second — a `report_waived` row carries only the
    // round, and a report whose id is not on the loaded list can still be found
    // by the round it belongs to.
    const byId = focus.id
      ? [...root.querySelectorAll("[data-dv-report-id]")].find(
          (el) => el.getAttribute("data-dv-report-id") === focus.id,
        )
      : null;
    if (byId) return byId;
    return focus.round == null
      ? null
      : ([...root.querySelectorAll("[data-dv-report-id][data-dv-round]")].find(
          (el) => Number(el.getAttribute("data-dv-round")) === Number(focus.round),
        ) ?? null);
  }
  return null;
}

/** The one seat: the named entry when it exists, else the panel (the old rule). */
function settleFocus() {
  if (board.drawerState !== "open") return;
  const focus = pendingFocus.value;
  pendingFocus.value = null; // one-shot, before any branch

  if (focus) {
    const node = focusNode(focus);
    if (node) {
      node.focus({ preventScroll: true });
      if (globalThis.document?.activeElement === node) {
        // 即时滚动，不用 `smooth`：本仓让 CSS 而不是脚本处理动效偏好
        // （`prefs.js`：源码里没有 matchMedia 调用）。
        node.scrollIntoView({ block: "center", inline: "nearest" });
        return;
      }
      // Focus refused (an ancestor was still hidden): fall through to the panel.
    } else {
      // Named but not in the loaded history.
      pushToast(t("detail.focusMiss"), "info");
    }
  }

  focusedEntry.value = "";
  drawerEl.value?.focus();
}

watch(open, (isOpen) => {
  clearFocusTimer();
  if (!isOpen) {
    // Rows removed without a `blur` must not leave a stale ring behind.
    pendingFocus.value = null;
    focusedEntry.value = "";
    openedAt = 0;
    return;
  }
  openedAt = Date.now();
  focusTimer = window.setTimeout(() => {
    focusTimer = null;
    settleFocus();
  }, FOCUS_BEAT_MS);
});

onBeforeUnmount(clearFocusTimer);

/** `data-status` on the status chip/prop falls back to a valid domain value at rest. */
const statusValue = computed(() => status.value);

/* ------------------------------------------------- R10 ② · detail auto-save */

/**
 * How long `saved` stays up before the state returns to `idle`. It is a reading
 * beat, not a contract: the contract fixes the four states and that a commit
 * leaves `idle`, never how long any of them lasts (`design/fidelity-r10.md`
 * §5 C′7). The prototype's own demo beat is the same number.
 */
const SAVE_BEAT_MS = 420;

const saveState = ref("idle");
const saveError = computed(() => saveState.value === "error");

/**
 * The token decides which commit owns the state: a newer commit (or a failure
 * decided locally) invalidates the one in flight, so a slow response can never
 * overwrite the verdict of the edit that followed it. `savedTimer` is cleared on
 * every commit for the same reason — `saved` is only left behind by the commit
 * that actually reached it.
 */
let saveToken = 0;
let savedTimer = null;

/**
 * What each field said when the drawer was opened. A commit is "the value
 * moved", not "the field was touched": the drawer is opened, read and closed
 * constantly and none of that is a write (contract ②-11).
 *
 * TP-0075 round 2 — the reporter left the save surface: it is decided at
 * creation and the drawer only shows it, so there is no baseline for it.
 */
let saveBaseline = { assignee: "", labels: [] };
/**
 * The version the drawer opened with. When a remote edit arrives while a draft
 * is dirty, this deliberately stays behind: the next save carries the older
 * `if_version` and the server answers `VERSION_CONFLICT`, which is the visible
 * "someone changed this too" instead of a silent overwrite.
 */
let saveBaselineVersion = null;

/**
 * `assignee` is committed on focus loss; `labels` on a chip arriving or
 * leaving. A single-valued field that is blank after trimming is the one
 * failure the drawer can decide on its own, with no server involved — and it is
 * the only deterministic failure path a pure-frontend check can drive (contract
 * §2.2). A blank that did **not** move the field is not a failure: an empty
 * value left empty is a no-op, not an error.
 *
 * TP-0075 round 2 — the reporter left this surface entirely (read-only at
 * creation), and the assignee's window closes with its `disabled` control; the
 * guard here keeps a programmatic draft change from writing past it.
 */
function commitField(field, raw) {
  if (field === "assignee" && !canEditAssignee.value) return;
  const value = String(raw ?? "").trim();
  if (value === saveBaseline[field]) return;
  if (value === "") return failSave();
  void save(field, value);
}

/** The label set, which may legitimately be empty — so it has no failure path. */
function commitLabels() {
  const next = [...labelDraft.value];
  if (sameSet(next, saveBaseline.labels)) return;
  void save("labels", next);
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

/**
 * The same state machine for a commit that is **not** one value moving: the
 * drawer's four new surfaces write through their own store actions (a status
 * edit is a `move`, a `depends_on` edit is an edge add/remove, an upload is a
 * row plus its bytes), and a rejection must land on `error` exactly as a
 * PATCH's does.
 *
 * A failure is reported **twice, in the two registers the board already uses**
 * (T-20261014-152924 ④): the section's own alert — the prototype's
 * `[data-detail-save-error]`, the visible half of the state — and a toast
 * carrying the failure's `code` turned into a sentence by `errorTextKey`. The
 * alert says *that* it failed, the toast says *why* (a refused transition and a
 * lost version race need different repairs), and neither ever prints the wire's
 * own prose.
 *
 * @param {() => Promise<unknown>} commit
 * @returns {Promise<boolean>} whether the commit landed (the Acceptance tab's
 *   send-back keeps its prompt open on a refusal, so it needs the verdict)
 */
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

/* -------------------------------------------- status / priority (B22 menu) */

/** Only one property menu is open at a time, the way `.td-combo` behaves. */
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
function closePropMenus() {
  statusMenuOpen.value = false;
  priorityMenuOpen.value = false;
}

/**
 * Choose a status. It is a **move**, so the board's state machine, delivery
 * gate and claim lock all apply; an illegal transition comes back as
 * `INVALID_TRANSITION` and is rendered as a sentence rather than as a rule
 * number. The menu closes first — the reader's choice is made either way.
 */
async function chooseStatus(to) {
  closePropMenus();
  if (to === status.value || !statusTargets.value.includes(to)) return;
  // TP-0125 — cancelling is destructive and carries the claim-cycle exit, so it
  // asks once. The write is still `runCommit`, which owns the error panel and
  // the toast; the dialog rethrows, it never swallows.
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

/* ------------------------------------- the Acceptance tab's two acts (M6) */

/**
 * Accept and close. It is the same write the generic status menu's
 * `in_review → done` is (`saveDetailField("status", …)` → a server move), only
 * promoted to where the person who owes the decision is looking. The board's
 * gate stays the authority: a refusal lands on `[data-detail-save-error]` and
 * the standard toast sentence, exactly as any other refused move.
 */
async function acceptCard() {
  if (!acceptanceWaiting.value) return;
  await runCommit(() => saveDetailField("status", STATUS.DONE));
}

function openSendBack() {
  if (!acceptanceWaiting.value) return;
  closePropMenus();
  sendBackReason.value = "";
  sendBackCommentSent.value = false;
  sendBackOpen.value = true;
  nextTick(() => sendBackInput.value?.focus());
}

function cancelSendBack() {
  sendBackOpen.value = false;
  sendBackReason.value = "";
  sendBackCommentSent.value = false;
}

/**
 * Send the card back for rework: `in_review → in_progress`, which the state
 * machine records as the start of a new delivery round.
 *
 * **The write order is the comment first, the move second.** A note that
 * explains the rework is the whole point of the act, so it is written while
 * the card is still `in_review` (the round it refers to) and only then does the
 * move open the next one. If the note fails, nothing moves and the draft stays
 * in the prompt; if the note lands and the move is refused, the note is still
 * the card's history and `sendBackCommentSent` stops a retry from duplicating
 * it.
 */
async function confirmSendBack() {
  const body = sendBackReason.value.trim();
  if (!body || !sendBackReady.value || sendBackBusy.value || !task.value) return;
  sendBackBusy.value = true;
  try {
    if (!sendBackCommentSent.value) {
      try {
        // `addComment` reports its own refusal (one voice), so this branch does
        // not go through `runCommit`.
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

/* ------------------------------------------------------------- reopen (I3) */

function openReopen() {
  if (!readonly.value) return;
  closePropMenus();
  reopenReason.value = "";
  reopenOpen.value = true;
  nextTick(() => reopenInput.value?.focus());
}

function cancelReopen() {
  reopenOpen.value = false;
  reopenReason.value = "";
}

/**
 * Reopen the card. `reopenTask` is not optimistic (the server also advances the
 * delivery round and clears the archived/idem bookkeeping), and it surfaces the
 * refusal through the board's toast; the panel stays open with the reason so a
 * retry does not lose what the reader typed.
 */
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

/* ------------------------------------------------- sentence (the md editor) */

function startDescriptionEdit() {
  if (readonly.value) return;
  descriptionDraft.value = task.value?.description ?? "";
  descriptionMode.value = "edit";
}

function cancelDescriptionEdit() {
  descriptionMode.value = "read";
  descriptionDraft.value = task.value?.description ?? "";
}

/**
 * Save the markdown. An empty description is the drawer's one deterministic
 * local failure — the same rule the single-valued people fields follow ("a
 * single-valued field that is blank is the one failure the drawer can decide on
 * its own", contract §2.2) — so it never reaches the board and the editor stays
 * open with the draft intact.
 */
async function saveDescription() {
  if (descriptionDraft.value.trim() === "") return failSave();
  await save("description", descriptionDraft.value);
  if (saveState.value !== "error") descriptionMode.value = "read";
}

/* ------------------------------------------------- depends_on (the DAG edge) */

/**
 * Add one prerequisite. `depends_on` is a `blocks` edge (source = the
 * prerequisite), so this is an **edge write**, and a refusal (a cycle, a
 * self-reference, a cross-project edge) lands on `error` with a sentence
 * through `runCommit`.
 *
 * The add box emits exactly once, through `update:modelValue`; there is no
 * `@blur` commit here, so a successful pick cannot be written twice. A landed
 * write clears the draft (the box is for the next add); a refusal keeps it, so
 * the reader can retry without retyping.
 *
 * @param {unknown} value the accepted roster identifier
 */
async function addDependsRow(value) {
  const identifier = String(value ?? "").trim();
  if (identifier === "" || readonly.value) return;
  const landed = await runCommit(() => addDepends(identifier));
  if (landed) dependsAddDraft.value = "";
}

/** Remove one prerequisite by its relation id — the row's own delete button. */
async function removeDependsRow(row) {
  if (readonly.value || !row) return;
  await runCommit(() => removeDepends(row.relationId));
}

/* ------------------------------------------------------- attachments (files) */

function chooseFiles() {
  if (readonly.value) return;
  fileInput.value?.click();
}

/** Every file the picker returned, uploaded one at a time, in the order picked. */
async function onFiles(event) {
  const files = [...(event.target?.files ?? [])];
  event.target.value = "";
  for (const file of files) await runCommit(() => uploadAttachment(file));
}

/** One attachment's stored bytes. Shared by the download and the preview. */
async function fetchAttachmentBlob(row) {
  const response = await fetch(api.attachmentContentUrl(row.id));
  if (!response.ok) throw new ApiError({ code: ERROR_CODE.NOT_FOUND, http: response.status });
  return response.blob();
}

/**
 * Download the stored bytes.
 *
 * The prototype's row shows a busy beat and transfers nothing — it has no
 * network at all (§⑨.2) — so the *behaviour* here is the implementation's: the
 * busy beat is kept (the reader gets the same acknowledgement) and the bytes are
 * fetched and handed to the browser as a file. A failure (a row whose bytes were
 * never stored answers an honest 404) is caught and reported as a sentence
 * rather than left to the browser's own console.
 */
async function downloadAttachment(row) {
  if (!row?.id) return;
  busyAttachment.value = row.id;
  try {
    const blob = await fetchAttachmentBlob(row);
    const url = URL.createObjectURL(blob);
    const anchor = document.createElement("a");
    anchor.href = url;
    anchor.download = row.name;
    anchor.click();
    URL.revokeObjectURL(url);
  } catch (err) {
    pushToast(t(errorTextKey(err), row.name), "danger");
  } finally {
    busyAttachment.value = "";
  }
}

/* ------------------------------------------------------------ attachment preview */

/** Drop the object URL (and any rendered markdown) of the open preview. */
function releasePreview() {
  if (previewUrl.value) URL.revokeObjectURL(previewUrl.value);
  previewUrl.value = "";
  previewHtml.value = "";
  previewState.value = "idle";
}

/**
 * Close the dialog and invalidate any fetch still in flight.
 *
 * Focus goes back to the row button that opened it — the dialog is an overlay,
 * so the keyboard has nowhere to land if the trigger does not take it back.
 */
function closePreview() {
  const trigger = previewTrigger;
  previewTrigger = null;
  openPreviewId.value = "";
  previewToken += 1;
  releasePreview();
  if (trigger && trigger.isConnected) nextTick(() => trigger.focus());
}

/**
 * Open one attachment's full-screen dialog, or close it when it is already open.
 *
 * The bytes come through the **download** endpoint and are handed to the browser
 * as a blob URL — the route keeps stating `content-disposition: attachment`, so
 * the board never becomes the origin that renders a stored file as a document.
 * A row whose bytes are missing (an honest 404) becomes the dialog's own error
 * sentence rather than a toast: the reader is already looking at that file.
 */
async function togglePreview(row, event) {
  if (readonly.value || !row?.id || !row.previewKind) return;
  if (openPreviewId.value === row.id) {
    closePreview();
    return;
  }
  previewTrigger = event?.currentTarget ?? null;
  openPreviewId.value = row.id;
  previewToken += 1;
  const token = previewToken;
  releasePreview();
  previewState.value = "loading";
  await nextTick();
  previewDialog.value?.querySelector("[data-attachment-preview-close]")?.focus();
  try {
    const blob = await fetchAttachmentBlob(row);
    if (token !== previewToken) return;
    if (row.previewKind === "markdown") previewHtml.value = renderMarkdown(await blob.text());
    else previewUrl.value = URL.createObjectURL(blob);
    if (token === previewToken) previewState.value = "ready";
  } catch {
    if (token === previewToken) previewState.value = "error";
  }
}

/**
 * A preview never outlives the surface that opened it: closing the drawer, opening
 * another card, or losing the row (a remove, a reload) closes it and frees the
 * blob. The watcher reads the row ids as a string so a re-render without an actual
 * list change does not churn.
 */
watch(
  () => [open.value, task.value?.id ?? "", attachments.value.map((row) => row.id).join(",")],
  () => {
    if (!open.value) return closePreview();
    if (openPreviewId.value && !attachments.value.some((row) => row.id === openPreviewId.value)) closePreview();
  },
);

// Closing is the one release path: it also invalidates a fetch still in flight,
// so a response landing after unmount cannot mint an object URL nobody revokes.
// A live status change (SSE) can make the open card terminal while its preview
// is up. The drawer's rule for a terminal card is "no file affordance", so the
// region closes with the buttons rather than staying readable behind them.
watch(readonly, (value) => {
  if (value) closePreview();
  else cancelReopen();
});

/**
 * Escape belongs to the dialog while it is open. The listener runs in the
 * **capture** phase, before `App.vue`'s bubble handler, and stops the event
 * there — otherwise one Escape would close the dialog *and* the drawer behind
 * it. With no dialog open the handler does nothing and lets the drawer win.
 */
function onPreviewKeydown(event) {
  if (event.key !== "Escape" || !openPreviewId.value) return;
  event.preventDefault();
  event.stopPropagation();
  closePreview();
}

onMounted(() => document.addEventListener("keydown", onPreviewKeydown, true));
onBeforeUnmount(() => {
  document.removeEventListener("keydown", onPreviewKeydown, true);
  closePreview();
});

async function removeAttachmentRow(row) {
  if (readonly.value) return;
  await runCommit(() => removeAttachment(row.id));
}

/** A local rejection is a verdict of its own: it takes the state and holds it. */
function failSave() {
  clearTimeout(savedTimer);
  saveToken += 1;
  saveState.value = "error";
}

/** Order-insensitive set equality — labels are a set, not a sequence. */
function sameSet(a, b) {
  const left = [...a].sort();
  const right = [...b].sort();
  return left.length === right.length && left.every((value, index) => value === right[index]);
}

/**
 * Opening a card resets the state and takes that card's assignee and labels as
 * the baseline, so the first edit is measured against what the card actually
 * said (`design/fidelity-r10.md` §2.2, "打开卡片即复位"). The drafts and the
 * baseline are written in the same act, which is what makes a re-fill — setting
 * the drafts from the newly opened task — not count as a commit: by the time the
 * draft watchers below flush, the baseline already agrees with them.
 */
function resetSave() {
  clearTimeout(savedTimer);
  saveToken += 1;
  saveState.value = "idle";
  saveBaseline = { assignee: assigneeName.value, labels: [...labelNames.value] };
  saveBaselineVersion = task.value?.version ?? null;
}

// Keep the drafts in step with whichever task is open.
watch(
  () => task.value?.id,
  () => {
    assigneeDraft.value = assigneeName.value;
    labelDraft.value = [...labelNames.value];
    commentDraft.value = "";
    // T-20261014-212017-4 — opening a card also resets the round's own four
    // surfaces: the description goes back to its rendered face with the card's
    // own markdown as the seed, the chips take the board's `blocked_by`, and both
    // property menus are closed. The read-only judgement is derived, so it needs
    // no resetting — it cannot outlive the card it belongs to (§4.5, "关抽屉即清除").
    descriptionMode.value = "read";
    descriptionDraft.value = task.value?.description ?? "";
    // The add box is per-card: a half-typed prerequisite about another card
    // must never be one Enter away from being written.
    dependsAddDraft.value = "";
    closePropMenus();
    busyAttachment.value = "";
    resetSave();
  },
  { immediate: true },
);

// A remote edit to the **same** open card must reach the fields too. A clean
// field adopts the new value, and its baseline moves in the same act so the
// draft watcher below sees no commit; a dirty field keeps its text and its old
// baseline, so saving surfaces the remote change as VERSION_CONFLICT rather
// than silently overwriting it.
watch(
  () => [
    task.value?.assignee?.display_name ?? "",
    (task.value?.labels ?? []).join("\u0000"),
    task.value?.description ?? "",
  ],
  () => {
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
    // Edit mode is a local draft on purpose; read mode follows the card.
    if (descriptionMode.value === "read") descriptionDraft.value = task.value?.description ?? "";

    // No dirty draft: the drawer is a pure view of the new card, so its next
    // save may use the new version. A dirty draft keeps the old version and
    // will be refused visibly by the server.
    if (!assigneeDirty && !labelsDirty && !descriptionDirty) {
      saveBaselineVersion = task.value?.version ?? saveBaselineVersion;
    }
  },
);

// Accepting a roster row rewrites the draft — that is the `change` half of the
// commit, and the blur half is the control's own `blur` event. Typing into a
// field moves neither, so typing alone commits nothing (contract C-14).
watch(assigneeDraft, () => commitField("assignee", assigneeDraft.value));
// If the note landed but the move was refused, a retry after an edit must post
// the edited note — only an *unchanged* draft is skipped as already written.
watch(sendBackReason, () => { sendBackCommentSent.value = false; });
watch(labelDraft, () => commitLabels(), { deep: true });

async function submitComment() {
  const body = commentDraft.value.trim();
  if (!body || !task.value || commentBusy.value) return;
  commentBusy.value = true;
  try {
    await addComment(task.value.identifier, body);
    commentDraft.value = "";
  } catch {
    // The store already reported the refusal in the one error vocabulary; the
    // draft stays so the human can retry without retyping.
  } finally {
    commentBusy.value = false;
  }
}

</script>

<template>
  <!-- R8 ① — the veil is the shared scrim token, not its own alpha: the create
       dialogs wear it too, so every veil in the app deepens together in the dark
       (`design/fidelity-r8.md` §2.1). Its **light** appearance is byte-identical
       to what `bg-neutral` + `opacity-32` composited to. -->
  <!-- R14 D06/A22 — the veil sits at **z 40**, one rung *under* the drawer's 50:
       the pair the prototype states (`.td-scrim` / `.td-drawer`). It is also the
       half of the state pair that keeps a `hidden` attribute. -->
  <div class="fixed inset-0 z-40 bg-(--brand-scrim)" data-detail-overlay :data-state="board.drawerState" :hidden="!open" @click="closeDetail"></div>

  <!-- R14 §2.1 / §8 U4 — the drawer carries **no `hidden`**: `data-state` is the
       one state source (closed | open | closing) and the closed face is the
       prototype's own `translateX(100%)` + `visibility: hidden` pair, stated in
       `.td-drawer` (app.css). `aria-hidden` is gone with it — the prototype
       never had it, and the section is what "off screen" already means there.
       The scrim keeps `hidden`: that half of the pair *is* the contract's. -->
  <aside
    ref="drawerEl"
    class="td-drawer"
    data-detail-drawer
    tabindex="-1"
    :data-identifier="identifier"
    :data-state="board.drawerState"
    role="dialog"
    aria-modal="true"
    aria-labelledby="td-detail-title"
    :aria-busy="loadingDetail ? 'true' : 'false'"
    :data-readonly="readonly && open ? 'true' : undefined"
  >
    <!-- The loading branch: the panel keeps its shell (a `.td-drawer-head` and a
         `.td-drawer-body`), its close button and its `aria-labelledby` seat, and
         shows the design's `skeleton` bars where the card's fields will be. It
         carries no `[data-detail-*]` hook beyond `data-detail-skeleton`: those
         hooks name the real card's parts, and the contract counts them on the
         resting document (where this branch is not rendered). -->
    <header v-if="loadingDetail" class="td-drawer-head" data-detail-skeleton="head">
      <div class="flex items-center gap-2">
        <span class="skeleton" style="height: 12px; width: 64px" aria-hidden="true"></span>
        <span class="skeleton" style="height: 18px; width: 72px; border-radius: 999px" aria-hidden="true"></span>
        <button
          type="button"
          class="td-iconbtn ml-auto"
          data-detail-close
          :aria-label="$t('drawer.close')"
          @click="closeDetail"
        >
          <svg class="td-icon size-4" viewBox="0 0 24 24" aria-hidden="true" focusable="false">
            <path d="M6 6l12 12M18 6 6 18" />
          </svg>
        </button>
      </div>
      <h2 id="td-detail-title" class="text-[16px] leading-(--leading-title) font-semibold">
        <span class="td-sr">{{ $t("drawer.loading") }}</span>
        <span class="skeleton" style="height: 16px; width: 60%; display: block" aria-hidden="true"></span>
      </h2>
      <!-- TP-0075 — the tab strip now lives in the head (see the real branch);
           the skeleton mirrors it so the card's arrival does not move the tabs. -->
      <div class="flex flex-wrap items-center gap-2 mt-2">
        <span v-for="n in 7" :key="n" class="skeleton" style="height: 26px; width: 64px; border-radius: var(--radius-field)"></span>
      </div>
    </header>

    <header v-else class="td-drawer-head td-drawer-head-tabs">
      <!-- R7 ④ — identifier, chip and the close button share one flex row, with
           the close pushed to its inline end (`ml-auto`). It used to be the
           header's third line, *below* the title: the prototype puts it in the
           top row, level with the identifier, and behind an `svg.td-icon` ✕
           rather than a text glyph. -->
      <div class="flex items-center gap-2">
        <!-- R8 ③ / R12 — the `title` and the drawer root's `data-identifier`
             carry the full value, and since R12 so does the text itself: the head
             shows the identifier **verbatim** (`design/fidelity-r12.md` §2.1),
             which is why it wears `.td-id-full` beside `.td-id` — the variant
             lifts the `9ch` width cap that would otherwise re-clip a long id
             (§2.2). The root's attribute is still the one thing that may be read
             back to resolve the task: the rendered text is a display value, and
             its being the whole id now is a coincidence of this round, not a
             licence to parse it (R8 §2.3, restated in R12 §2.1). -->
        <span class="td-mono text-xs text-(--brand-text-3) td-id td-id-full" data-detail-identifier :title="identifier">{{ identifier }}</span>
        <!-- TP-0260's live-session marker, in its second seat: the board card's
             foot states a running conversation, and the reader who opens that
             card reads the same fact in the head ahead of every other badge,
             so a card that is being worked on says so first. Same badge, same
             classes (`td-card-live` + the ripple on its dot), same
             accessibility shape. Gated on the **derived** `live_session` field
             — a claim or a heartbeat is not a running conversation — and the
             field is patched into the open drawer by the same
             `session_registered` / `session_closed` refresh that moves the
             board's badge, so the two can never disagree. -->
        <span
          v-if="task?.live_session"
          class="td-card-live"
          data-detail-live
          role="status"
          :aria-label="$t('card.live')"
        >
          <span class="td-card-live-dot" data-detail-live-dot aria-hidden="true"></span>
          <span data-detail-live-label>Live</span>
        </span>
        <!-- TP-0392 — the stall watchdog's short marker. It sits beside the
             live badge for the same reason that one sits first: the reader who
             opens the card should learn its state from the head. `task.stall`
             is the wire's projection of the loop's marker; a card that is
             making progress carries `null` and neither this badge nor the
             notice below renders. -->
        <span
          v-if="stall"
          class="badge badge-sm td-chip td-stall-chip"
          data-detail-stall-badge
          role="status"
          :aria-label="$t('drawer.stall.badge')"
        >
          <span data-detail-stall-badge-label>{{ $t("drawer.stall.badge") }}</span>
        </span>
        <!-- The status chip is a dot **and** a word (B09/§2.4: colour is never
             the only signal). daisyUI's `badge-sm` owns the box, `td-chip` the
             brand's metrics, `td-chip-status` the 6px dot. -->
        <span class="badge badge-sm td-chip td-chip-status" data-detail-status-chip :data-status="statusValue">
          <span class="td-status-dot" aria-hidden="true"></span>
          <span data-detail-status-chip-label>{{ $t(`status.${statusValue}`) }}</span>
        </span>
        <!-- TP-0075 ① / TP-0234 — what the card *is*, on the identifier/status
             row. The badge reads the stored kind: Task, Epic, Review (ADR 0014
             — a review card is `kind='review'`; the `review_of` marker stays
             its identity) or Evolution (ADR 0027's container). Every kind says
             its word, the board card's own rule (TP-0259): the drawer head is
             where a reader confirms what they opened, and omitting the default
             word makes an ordinary card read as if its kind were unknown. The
             word is the catalogue's, so the marker is never colour-only. -->
        <span
          class="badge badge-sm td-chip td-kind"
          data-detail-kind
          :data-kind="kindValue"
        >
          <svg v-if="isEvolution" class="td-kind-glyph" viewBox="0 0 24 24" aria-hidden="true" focusable="false">
            <path d="M20 12a8 8 0 1 1-2.34-5.66" />
            <path d="M20 4v4h-4" />
          </svg>
          <span data-detail-kind-label>{{ $t(`kind.${kindValue}`) }}</span>
        </span>
        <!-- E-2 (T-20261014-212017-3) — a terminal card's drawer is read-only:
             the root states it, this badge says so, and every field control
             below is disabled. Reopen is the one audited exception: a terminal
             card's only writable action, kept out of the generic move menu
             because it must carry a reason. It sits before the close button so
             the R7/R14 head geometry (the close's right edge and centre line)
             is untouched. TP-0259 — it wears daisyUI's compact `btn btn-sm`
             rather than the kind badge's class list: a word that acts is a
             button, and `btn-sm`'s 32px height is the close button's own, so
             the head row does not move. -->
        <span class="badge badge-sm td-chip" data-detail-readonly :hidden="!(readonly && open)">{{ $t("drawer.readonly") }}</span>
        <button
          type="button"
          class="btn btn-sm"
          data-detail-reopen
          :hidden="!(readonly && open)"
          :aria-expanded="reopenOpen ? 'true' : 'false'"
          @click="openReopen"
        >{{ $t("drawer.reopen") }}</button>
        <!-- I-1 (T-20261014-154730) — the button **is** the design's `.td-iconbtn`,
             the same class the column header's `+` (F4) and the topbar filters
             toggle (F10) already wear. The design's `32×32` (§3) is that box, so
             the only honest way to state it is to wear it: the four utilities this
             carried (`ml-auto shrink-0 border-0 bg-transparent
             text-(--brand-text-3) cursor-pointer`) described a 16×16 box with no
             edge and the wrong ink, which is what the visual leg measured
             (`T-20261014-150729`, impl `16×16` vs proto `32×32`).
             `.td-iconbtn` is unlayered in `app.css`, so it outranks the `ml-auto`
             utility it still needs for the row-end push. -->
        <button
          type="button"
          class="td-iconbtn ml-auto"
          data-detail-close
          :aria-label="$t('drawer.close')"
          @click="closeDetail"
        >
          <svg class="td-icon size-4" viewBox="0 0 24 24" aria-hidden="true" focusable="false">
            <path d="M6 6l12 12M18 6 6 18" />
          </svg>
        </button>
      </div>
      <!-- R14 D20 — `aria-labelledby` on the root needs a seat to point at: the
           id lands on this `<h2>`, exactly as `design/prototype/index.html`
           carries it. The 16px/600 face is the prototype's own measured one
           (R14 §3): Tailwind's `text-lg` is 18px here, so the value is stated.

           I-1 (T-20261014-154730) — the *leading* is stated for the same reason
           and had been left to inherit: the design's `--text-lg` is the pair
           `16px / 1.35` (`design/prototype/tw.css` §:root), and `text-lg`
           applies both, so the prototype's head reads 16px on a 21.6px line.
           Stating only the size left the title on the body's `1.5` — 24px — and
           that 2.41px is the whole of the head's remaining disagreement once the
           close button is the design's 32×32 box (measured: prototype head
           78.59 vs implementation 81). `--leading-title` is this layer's name
           for the design's 1.35, so the pair is whole again with no new value. -->
      <h2 id="td-detail-title" class="text-[16px] leading-(--leading-title) font-semibold" data-detail-title>{{ title }}</h2>
      <!-- TP-0075 ⑥ — the tabs move out of the scrolling body into the head,
           directly under the title, so they stay visible while the body scrolls.
           `td-drawer-head-tabs` withdraws the head's bottom padding; the head's
           own border is the strip's divider (the strip no longer draws one). -->
      <div class="tabs td-drawer-tabs" role="tablist" :aria-label="$t('drawer.tabs.label')" data-detail-tabs @keydown="onTabKeydown">
        <button
          v-for="tab in tabs"
          :key="tab.name"
          v-show="tab.visible"
          :ref="(el) => setTabRef(tab.name, el)"
          type="button"
          class="tab td-drawer-tab"
          role="tab"
          :id="`td-dv-tab-${tab.name}`"
          :data-detail-tab="tab.name"
          :aria-controls="`td-dv-panel-${tab.name}`"
          :aria-selected="activeTab === tab.name ? 'true' : 'false'"
          :tabindex="activeTab === tab.name ? 0 : -1"
          @click="selectTab(tab.name)"
        >{{ $t(tab.key) }}</button>
      </div>
    </header>

    <div v-if="loadingDetail" class="td-drawer-body" data-detail-skeleton="body" aria-hidden="true">
      <!-- Six property rows, a description and two comments — the page the real
           branch will draw, at the same metrics. (The six tab pills moved into
           the skeleton head with the strip itself, TP-0075.) -->
      <div class="flex flex-col gap-3 mt-5">
        <div v-for="n in 6" :key="n" class="td-skel-row">
          <span class="skeleton" style="height: 12px; width: 72px"></span>
          <span class="skeleton" style="height: 12px; width: 40%"></span>
        </div>
        <div class="flex flex-col gap-2 mt-2">
          <span class="skeleton" style="height: 12px; width: 90%"></span>
          <span class="skeleton" style="height: 12px; width: 78%"></span>
          <span class="skeleton" style="height: 12px; width: 56%"></span>
        </div>
        <div v-for="n in 2" :key="n" class="td-skel-row mt-2">
          <span class="skeleton" style="height: 18px; width: 18px; border-radius: 999px"></span>
          <span class="skeleton" style="height: 12px; width: 60%"></span>
        </div>
      </div>
    </div>

    <div v-else class="td-drawer-body">
      <!-- The reopen prompt. A terminal card's only writable surface: the
           service requires a reason of at least 8 characters, so the confirm
           stays disabled until the draft meets the same minimum. The textarea
           deliberately does **not** carry `data-detail-save-field` (the
           contract counts exactly 8 of those, all on field controls). -->
      <div v-if="reopenOpen && readonly" class="flex flex-col gap-2 mb-4" data-detail-reopen-panel>
        <label class="td-prop-label" for="td-reopen-reason">{{ $t("drawer.reopenReason") }}</label>
        <textarea
          id="td-reopen-reason"
          ref="reopenInput"
          v-model="reopenReason"
          class="textarea textarea-sm w-full"
          data-detail-reopen-reason
        ></textarea>
        <p v-if="reopenReason.trim().length > 0 && !reopenReady" class="text-xs text-(--brand-danger)">
          {{ $t("drawer.reopenTooShort") }}
        </p>
        <div class="flex gap-2">
          <button
            type="button"
            class="btn btn-sm"
            data-detail-reopen-confirm
            :disabled="!reopenReady || reopenBusy"
            @click="confirmReopen"
          >{{ $t("drawer.reopenConfirm") }}</button>
          <button
            type="button"
            class="btn btn-sm btn-ghost"
            data-detail-reopen-cancel
            @click="cancelReopen"
          >{{ $t("drawer.reopenCancel") }}</button>
        </div>
      </div>
      <!-- R10 ② — the drawer's save state, one region for all three editable
           fields. `data-save-state` is the source of truth (`idle` ships, as the
           resting state) and the alert below is its only visible half: hidden
           unless the state is `error`, written in the same act so the attribute
           and the block can never disagree (contract R5). The carrier is an
           attribute, not a message — see `design/fidelity-r10.md` §2.2. -->
      <span data-detail-save :data-save-state="saveState" hidden></span>
      <span class="td-save-error" data-detail-save-error :hidden="!saveError" role="alert" data-i18n="detail.saveError">{{ $t("detail.saveError") }}</span>

      <!-- v4 — the drawer's tab shell lives in the head (TP-0075 ⑥). The panels
           stay in the DOM (`hidden`, not `v-if`): the contract counts hooks while
           the drawer is closed. Sessions is hidden by data (`hasSessions`), not
           by assignee kind. -->
      <div class="td-dv-panel" role="tabpanel" id="td-dv-panel-details" data-detail-panel="details" aria-labelledby="td-dv-tab-details" tabindex="0" :hidden="activeTab !== 'details'">

      <!-- TP-0392 — the watchdog's full notice: why the card is not moving,
           which paths are in the way and what the next step is. Product
           language, never a git transcript: the loop writes the record, the
           wire carries it, and a card that recovers loses it on the next read.
           The next action is the loop's own sentence (it names the paths), so
           it is rendered verbatim; the reason label is the translated
           vocabulary word. -->
      <div v-if="stall" class="td-stall" data-detail-stall role="status">
        <p class="td-stall-reason" data-detail-stall-reason>{{ stallReasonText }}</p>
        <p v-if="stallPaths.length > 0" class="td-stall-paths" data-detail-stall-paths>
          {{ $t("drawer.stall.paths") }}:
          <code v-for="(path, index) in stallPaths" :key="`${index}:${path}`">{{ path }}</code>
        </p>
        <p v-if="stallNextText" class="td-stall-next" data-detail-stall-next>{{ stallNextText }}</p>
      </div>

      <section class="td-section">
        <h3 class="td-section-title" data-i18n="drawer.properties">{{ $t("drawer.properties") }}</h3>
        <!-- The property grid is the prototype's plain two-column `<div>` grid
             (`[data-detail-props]` is a `<div>` there), not a definition list: the
             rows pair a label with a *control* — buttons and comboboxes — which is
             not what `<dt>/<dd>` describe. The grid's own box (the 96px label
             track, the 4px row rhythm and the **absent** column gap) is
             `.td-props` in `app.css`, where the prototype states it (R14 D23). -->
        <div class="td-props" data-detail-props>
          <span class="td-prop-label" data-i18n="prop.status">{{ $t("prop.status") }}</span>
          <!-- R14 D26 — the three single-choice properties are **controls**, not
               text: the prototype's row is a `<button class="td-prop-value">`
               that opens a menu. The dot, the label and the disclosure caret are
               its three children (A16/A17).

               T-20261014-212017-3 — the button is now **in place editable**: the
               row is the prototype's `.td-combo.td-prop-combo` wrapper and the
               menu its `ul.menu`, so choosing a status is a move, not a
               navigation. `data-status` stays on the option buttons (it is what
               the existing `[data-status=…]` colour rules key on) and
               `data-status-value` carries the value the control writes back. -->
          <div class="td-combo td-prop-combo" data-detail-status-combo data-detail-save-field="status">
            <button
              type="button"
              class="td-prop-value"
              data-detail-status
              :data-status="statusValue"
              aria-haspopup="listbox"
              :aria-expanded="statusMenuOpen ? 'true' : 'false'"
              aria-controls="td-status-menu-detail"
              :disabled="statusLocked"
              :aria-disabled="statusLocked ? 'true' : undefined"
              @click="toggleStatusMenu"
              @keydown.esc="closePropMenus"
              @blur="closePropMenus"
            >
              <span class="td-status-dot" aria-hidden="true"></span>
              <span data-detail-status-label>{{ $t(`status.${statusValue}`) }}</span>
              <svg class="td-icon td-icon-sm" viewBox="0 0 24 24" aria-hidden="true" focusable="false">
                <path d="M6 9.5 12 15.5 18 9.5" />
              </svg>
            </button>
            <ul id="td-status-menu-detail" class="menu td-combo-menu" role="listbox" data-detail-status-menu :hidden="!statusMenuOpen">
              <li v-for="value in STATUS_MENU" :key="value" role="none">
                <button
                  type="button"
                  class="td-combo-option"
                  role="option"
                  :aria-selected="value === statusValue ? 'true' : 'false'"
                  :disabled="!statusTargets.includes(value)"
                  :aria-disabled="!statusTargets.includes(value) ? 'true' : undefined"
                  data-detail-status-option
                  :data-status="value"
                  :data-status-value="value"
                  @mousedown.prevent="chooseStatus(value)"
                >
                  <span class="status td-status-dot" aria-hidden="true"></span>
                  <span :data-i18n="`status.${value}`">{{ $t(`status.${value}`) }}</span>
                </button>
              </li>
            </ul>
          </div>

          <span class="td-prop-label" data-i18n="prop.priority">{{ $t("prop.priority") }}</span>
          <!-- Priority takes the same dropdown. Unlike status, the priority
               colour rides on the `.td-pri` wrapper inside each row rather than
               on the row itself, so the row's label text keeps the ink colour and
               only the glyph is tinted — the shape the trigger button already
               uses (T-20261014-212017-3 §4.1). -->
          <div class="td-combo td-prop-combo" data-detail-priority-combo data-detail-save-field="priority">
            <button
              type="button"
              class="td-prop-value"
              data-detail-priority
              :data-priority="priority"
              aria-haspopup="listbox"
              :aria-expanded="priorityMenuOpen ? 'true' : 'false'"
              aria-controls="td-priority-menu-detail"
              :disabled="readonly"
              :aria-disabled="readonly ? 'true' : undefined"
              @click="togglePriorityMenu"
              @keydown.esc="closePropMenus"
              @blur="closePropMenus"
            >
              <span class="td-pri" :aria-label="$t(`priority.${priority}`)" role="img">
                <svg class="td-pri-glyph" viewBox="0 0 12 12" aria-hidden="true" focusable="false">
                  <rect x="2.5" y="2.5" width="7" height="7" rx="1" />
                  <line x1="2" y1="6" x2="10" y2="6" />
                </svg>
              </span>
              <span data-detail-priority-label>{{ $t(`priority.${priority}`) }}</span>
              <svg class="td-icon td-icon-sm" viewBox="0 0 24 24" aria-hidden="true" focusable="false">
                <path d="M6 9.5 12 15.5 18 9.5" />
              </svg>
            </button>
            <ul id="td-priority-menu-detail" class="menu td-combo-menu" role="listbox" data-detail-priority-menu :hidden="!priorityMenuOpen">
              <li v-for="value in PRIORITY_MENU" :key="value" role="none">
                <button
                  type="button"
                  class="td-combo-option"
                  role="option"
                  :aria-selected="value === priority ? 'true' : 'false'"
                  data-detail-priority-option
                  :data-priority-value="value"
                  @mousedown.prevent="choosePriority(value)"
                >
                  <span class="td-pri" :data-priority="value" aria-hidden="true">
                    <svg class="td-pri-glyph" viewBox="0 0 12 12" aria-hidden="true" focusable="false">
                      <rect x="2.5" y="2.5" width="7" height="7" rx="1" />
                      <line x1="2" y1="6" x2="10" y2="6" />
                    </svg>
                  </span>
                  <span :data-i18n="`priority.${value}`">{{ $t(`priority.${value}`) }}</span>
                </button>
              </li>
            </ul>
          </div>

          <!-- TP-0234 — a container (`epic`, `evolution`) is never claimable, so
               the Assignee row is not a property it has. The label and the value
               carry the row hook and leave together: the property grid is a flat
               two-column grid, and a half-row would strand its label. -->
          <span class="td-prop-label" data-i18n="prop.assignee" data-detail-assignee-row :hidden="isContainer">{{ $t("prop.assignee") }}</span>
          <!-- R14 D26/B13 — the assignee is a combo: the value box carries
               `data-assignee-kind`, and its avatar carries it too (A19), so the
               dashed agent ring resolves on both. The platform badge is the row's
               own `[data-agent-platform]` seat.

               TP-0075 round 2 — the window closes when work starts: past
               `backlog`/`todo` the control is disabled (its box still shows the
               name, as the terminal drawer's controls do) and `commitField`
               refuses the same write. -->
          <div class="td-prop-value" data-detail-assignee data-detail-assignee-row data-detail-save-field="assignee" :data-assignee-kind="assigneeKind" :hidden="isContainer">
            <span class="avatar"><span class="td-avatar" data-detail-assignee-avatar :data-assignee-kind="assigneeKind">{{ initial(assigneeName) }}</span></span>
            <ComboField
              v-model="assigneeDraft"
              :options="peopleOptions"
              :disabled="!canEditAssignee"
              seed
              hook-input="data-assignee-input"
              hook-label="data-detail-assignee-label"
              hook-menu="data-assignee-menu"
              hook-option="data-assignee-option"
              hook-value="data-assignee-value"
              kind-attr="data-assignee-kind"
              platform-attr="data-agent-platform"
              placeholder-key="combo.assigneePlaceholder"
              aria-key="prop.assignee"
              @blur="(value) => commitField('assignee', value)"
            />
            <span v-if="assigneeBadge" class="badge badge-xs td-agent-badge" data-detail-assignee-platform :data-agent-platform="assigneeBadge.platform ?? undefined">{{ assigneeBadge.platform ?? $t("card.agentUnrecorded") }}</span>
          </div>

          <span class="td-prop-label" data-i18n="prop.reporter">{{ $t("prop.reporter") }}</span>
          <!-- TP-0075 round 2 — the reporter is decided at creation, so the
               drawer shows it and nothing else: name and avatar, no box and no
               menu. The create dialog keeps the editable control (B22). -->
          <div class="td-prop-value" data-detail-reporter>
            <span class="avatar"><span class="td-avatar" data-detail-reporter-avatar>{{ initial(reporterName) }}</span></span>
            <span data-detail-reporter-label>{{ reporterName }}</span>
          </div>

          <!-- TP-0407 — the card's created stamp, read-only and directly after
               the reporter. The wire value is ISO UTC; the visible text is the
               reader's local `YYYY-MM-DD HH:mm` (`lib/time.js#absoluteStamp`,
               the drawer's one absolute stamp), and `<time datetime>` keeps the
               wire's own ISO. The whole row — label and value — is conditional:
               a stamp that is missing or will not parse must not render an
               `Invalid Date` or strand half of a two-column row. -->
          <template v-if="createdStamp">
            <span class="td-prop-label" data-i18n="prop.created">{{ $t("prop.created") }}</span>
            <span class="td-prop-value td-mono" data-detail-created>
              <time :datetime="createdStamp.iso">{{ createdStamp.text }}</time>
            </span>
          </template>

          <span class="td-prop-label" data-i18n="prop.project">{{ $t("prop.project") }}</span>
          <button type="button" class="td-prop-value" data-detail-project>
            <span class="td-mono" data-detail-project-label>{{ projectLabel }}</span>
          </button>

          <!-- 0031/0038 — the card's acceptance mode. Read-only: the mode is
               resolved at creation and changed through the audited
               `--acceptance-mode` override, not by a drawer edit. -->
          <span class="td-prop-label" data-i18n="review.label">{{ $t("review.label") }}</span>
          <span class="td-prop-value" data-detail-acceptance-mode :data-acceptance-mode="task?.acceptance_mode ?? 'auto'">
            {{ $t(`review.mode.${task?.acceptance_mode ?? 'auto'}`) }}
          </span>

          <span class="td-prop-label" data-i18n="prop.labels">{{ $t("prop.labels") }}</span>
          <!-- R14 B16/D27 — the labels row's **root** is the value box itself
               (`.td-prop-value.td-prop-combo`): the row's 28px measure and its
               6px gutters belong to the row, not to a wrapper inside it. -->
          <div class="td-prop-value td-prop-combo" data-detail-labels data-detail-save-field="labels">
            <ComboField
              v-model="labelDraft"
              :options="labelOptions"
              multi
              hook-input="data-detail-label-input"
              hook-menu="data-detail-label-menu"
              hook-option="data-detail-label-option"
              hook-value="data-detail-label-value"
              hook-chips="data-detail-label-chips"
              hook-chip="data-detail-label-chip"
              hook-chip-value="data-detail-label-value"
              hook-chip-remove="data-detail-label-remove"
              placeholder-key="combo.labelsPlaceholder"
              empty-key="combo.noLabels"
              aria-key="prop.labels"
            />
          </div>

          <!-- TP-0075 ④ — the internal UUID and the row's version counter are
               gone from the reader's face. The human identifier in the head is
               the card's identity; `version` stays a wire field (the optimistic
               lock the drawer sends), not a property row. The catalogue keeps
               `prop.id` / `prop.version` / `toast.copied` (it is byte-locked to
               the prototype), they simply have no consumer here. -->
        </div>
      </section>

      <!-- TP-0234 — the evolution brief and its progress. It is the card's
           *definition* (Details), not another record, which is why it is a
           section here rather than a seventh tab. The whole section is card
           data: it hides for every card without an evolution slot, because an
           ordinary task has no goal or round budget. TP-0368 moved the frozen
           criteria (the item list) to the Acceptance tab. The ruling of
           2026-11-21 then removed the checkpoint/increment facts and the whole
           Budget block (safety cap and freeze attribution): the card face states
           them in one line, and the round line already carries `max_rounds` as
           its denominator, so repeating them here said one number three ways.
           This section keeps only what the face cannot state — the goal, the
           criteria ledger's met/total and the progress meter. The numbers are
           read from the card's own frozen fields and this round's verdict — the
           review report when it exists, else the latest delivery report
           (TP-0352) — so no counter is invented here. -->
      <section class="td-section" data-detail-evolution :hidden="!isEvolution">
        <h3 class="td-section-title" data-i18n="evo.title">{{ $t("evo.title") }}</h3>
        <div data-detail-evolution-body>
          <template v-if="isEvolution">
            <div class="td-evo-block">
              <span class="td-evo-label" data-i18n="evo.goal">{{ $t("evo.goal") }}</span>
              <p class="td-evo-goal">{{ evolutionGoal }}</p>
            </div>

            <div class="td-evo-block">
              <span class="td-evo-label" data-i18n="evo.progress">{{ $t("evo.progress") }}</span>
              <div class="td-evo-progress-head">
                <!-- TP-0352 — the verdict source and each half's count ride the
                     one hook: a review-backed ledger states its source, and a
                     disagreement states both numbers in the copy above. -->
                <span
                  class="td-evo-strong"
                  data-evo-criteria-met
                  :data-evo-criteria-source="evolutionLedger.source"
                  :data-evo-delivery-met="evolutionLedger.split ? evolutionLedger.delivery.met : undefined"
                  :data-evo-review-met="evolutionLedger.split ? evolutionLedger.review.met : undefined"
                >{{ evolutionCriteriaText }}</span>
                <span class="td-evo-muted" data-evo-round>
                  {{ $t("evo.round", evolutionProgress.round, evolutionProgress.maxRounds) }}
                </span>
              </div>
              <!-- The meter's fill is the criteria ratio; `max` is never 0 (the
                   single writer rule the prototype states for its bar). -->
              <progress
                class="td-evo-meter"
                data-evo-meter
                :value="evolutionProgress.met"
                :max="evolutionProgress.total || 1"
                aria-hidden="true"
              ></progress>
            </div>

            <!-- TP-0368 — the frozen criteria are not listed here. They are the
                 evolution's item list and live once, in the Acceptance tab,
                 with their evaluation method and met-round. This section answers
                 how far the round got; that tab answers which items got there. -->

            <!-- Earlier increments are not stated here. They are subtask cards
                 like the current one, so they live in the Relations tab's
                 Children group, grouped by round and drawn with the same
                 identifier/title/stage row (see `childGroups`). -->
          </template>
        </div>
      </section>

      <!-- B09 — a card with subtasks states how far they got, in the Evolution
           section's own shape: the `done / total` line above the shared thin
           meter (`card.subtasks`, the same sentence the board card uses). The
           section renders on data, never on kind, so an epic and a plain parent
           task state it the same way; an evolution container keeps its own
           round/criteria block above, and a childless card draws nothing. -->
      <section v-if="showSubtaskProgress" class="td-section" data-detail-progress>
        <h3 class="td-section-title" data-i18n="evo.progress">{{ $t("evo.progress") }}</h3>
        <div class="td-evo-block">
          <div class="td-evo-progress-head">
            <span class="td-evo-strong" data-progress-text>
              {{ $t("card.subtasks", subtaskProgress.done, subtaskProgress.total) }}
            </span>
          </div>
          <progress
            class="td-progress-meter"
            data-progress-meter
            :data-done="subtaskProgress.done"
            :data-total="subtaskProgress.total"
            :value="subtaskProgress.done"
            :max="subtaskProgress.total"
            aria-hidden="true"
          ></progress>
        </div>
      </section>

      <section class="td-section" data-detail-description-section :data-detail-description-mode="descriptionMode" data-detail-save-field="description">
        <div class="td-section-head">
          <h3 class="td-section-title" data-i18n="drawer.description">{{ $t("drawer.description") }}</h3>
          <!-- T-20261014-212017-3 §4.2 — the pencil turns the rendered markdown
               into the B23 editor in place. The section's `data-detail-description-mode`
               is the one switch and the stylesheet holds both readings, so the
               two faces can never both be showing. -->
          <button
            type="button"
            class="td-iconbtn"
            data-detail-description-edit
            :aria-label="$t('drawer.editDescription')"
            :title="$t('drawer.editDescription')"
            :disabled="readonly"
            :aria-disabled="readonly ? 'true' : undefined"
            @click="startDescriptionEdit"
          >
            <svg class="td-icon size-4" viewBox="0 0 24 24" aria-hidden="true" focusable="false">
              <path d="M4 20h4l10-10-4-4L4 16z" />
              <path d="M14 6l4 4" />
            </svg>
          </button>
        </div>
        <!-- A13 — the hook rides the **content container** (`div.td-gfm`), whose
             parent is the `section`; the empty state is a plain `span` inside it,
             which is the shape the prototype's `fill()` injects (A21/D49).

             The `v-html` half is one of the board's rendering sinks (the prose
             bodies — comments, report conclusions, acceptance notes and
             leftovers — go through `MarkdownBlock.vue`) and it is the
             prototype's own vendored renderer: `lib/markdown.js` escapes its
             input before it emits anything (`MarkdownLite.escape`) and falls back
             to escaped plain text when the renderer is absent, so a description
             can never inject markup the board did not write. The stored text is
             opaque to the server on purpose (T-20261014-212017-2 §①), which makes
             this the only boundary that matters for it. -->
        <div v-if="descriptionHtml" class="td-gfm" data-detail-description v-html="descriptionHtml"></div>
        <div v-else class="td-gfm" data-detail-description>
          <span class="text-xs text-(--brand-text-3)" data-i18n="description.none">{{ $t("description.none") }}</span>
        </div>

        <MarkdownEditor v-model="descriptionDraft" :source-hooks="[]" :hidden="descriptionMode !== 'edit'">
          <div class="td-desc-actions">
            <button
              type="button"
              class="btn btn-xs"
              data-detail-description-save
              :aria-busy="saveState === 'saving' ? 'true' : undefined"
              :disabled="saveState === 'saving'"
              @click="saveDescription"
            >
              {{ $t("drawer.save") }}
            </button>
            <button type="button" class="btn btn-outline btn-xs" data-detail-description-cancel @click="cancelDescriptionEdit">
              {{ $t("modal.cancel") }}
            </button>
          </div>
        </MarkdownEditor>
      </section>

      <section class="td-section" data-detail-attachments-section data-detail-save-field="attachments">
        <div class="td-section-head">
          <h3 class="td-section-title" data-i18n="drawer.attachments">{{ $t("drawer.attachments") }}</h3>
          <!-- T-20261014-212017-3 §4.3 — the section's own upload control. The
               file input is the browser's picker and is never shown: it is
               reached through the button, so it is `.sr-only` and out of the tab
               order, exactly as the prototype states it. -->
          <button
            type="button"
            class="btn btn-outline btn-xs"
            data-attachment-upload
            :disabled="readonly"
            :aria-disabled="readonly ? 'true' : undefined"
            @click="chooseFiles"
          >
            {{ $t("drawer.upload") }}
          </button>
          <input
            ref="fileInput"
            type="file"
            multiple
            class="sr-only"
            data-attachment-file
            aria-hidden="true"
            tabindex="-1"
            @change="onFiles"
          />
        </div>
        <!-- The prototype's rows: a file icon, the name, its size, and now the
             row's own two affordances. `[data-attachment-row]` and its two hooks
             are the implementation's own test hooks and stay exactly where they
             are (R14 §8 U1(a)); the download/remove pair is the prototype's
             (`[data-attachment-download]` / `[data-attachment-remove]`).
             `attachments.none` is the state of a task that has no attachments —
             never the state of a drawer with no task in it.

             A row whose stored type the drawer can render opens its preview in
             place (`[data-attachment-open]` → `[data-attachment-preview]`); the
             three hooks are implementation-only and registered in the contract's
             auxiliary table, because the prototype has no preview arithmetic. -->
        <div data-detail-attachments>
          <template v-for="file in attachments" :key="file.id || file.name">
            <div class="td-file" data-attachment-row>
              <svg class="td-icon size-4" viewBox="0 0 24 24" aria-hidden="true" focusable="false">
                <path d="M14 3v5h5M7 3h7l5 5v13H7z" />
              </svg>
              <span class="td-file-name" data-attachment-name>{{ file.name }}</span>
              <span class="td-file-size" data-attachment-size>{{ file.size }}</span>
              <span class="td-file-actions">
                <button
                  v-if="file.previewKind"
                  type="button"
                  class="td-iconbtn"
                  data-attachment-open
                  aria-haspopup="dialog"
                  :aria-controls="file.id ? `td-attachment-preview-${file.id}` : undefined"
                  :aria-label="$t('attachment.previewOpen')"
                  :title="$t('attachment.previewOpen')"
                  :disabled="readonly"
                  :aria-disabled="readonly ? 'true' : undefined"
                  @click="togglePreview(file, $event)"
                >
                  <svg class="td-icon size-4" viewBox="0 0 24 24" aria-hidden="true" focusable="false">
                    <path d="M2 12s3.6-6.5 10-6.5S22 12 22 12s-3.6 6.5-10 6.5S2 12 2 12Z" />
                    <circle cx="12" cy="12" r="3" />
                  </svg>
                </button>
                <button
                  type="button"
                  class="td-iconbtn"
                  data-attachment-download
                  :aria-label="$t('drawer.attachDownload')"
                  :title="$t('drawer.attachDownload')"
                  :aria-busy="busyAttachment === file.id ? 'true' : undefined"
                  :disabled="readonly"
                  :aria-disabled="readonly ? 'true' : undefined"
                  @click="downloadAttachment(file)"
                >
                  <svg class="td-icon size-4" viewBox="0 0 24 24" aria-hidden="true" focusable="false">
                    <path d="M12 4v11M7 11l5 5 5-5M5 20h14" />
                  </svg>
                </button>
                <button
                  type="button"
                  class="td-iconbtn"
                  data-attachment-remove
                  :aria-label="$t('drawer.attachRemove')"
                  :title="$t('drawer.attachRemove')"
                  :disabled="readonly"
                  :aria-disabled="readonly ? 'true' : undefined"
                  @click="removeAttachmentRow(file)"
                >
                  <svg class="td-icon size-4" viewBox="0 0 24 24" aria-hidden="true" focusable="false">
                    <path d="M6 6l12 12M18 6 6 18" />
                  </svg>
                </button>
              </span>
            </div>
          </template>
          <span v-if="task && attachments.length === 0" class="text-xs text-(--brand-text-3)" data-i18n="attachments.none">{{ $t("attachments.none") }}</span>
        </div>
      </section>

      </div><!-- /Details panel -->

      <!-- The Relations tab — the groups the Details panel used to end on.
           It is the implementation's own tab (`design/BLOCKS.md` §B09
           supplement): the groups are structural reads across the card tree,
           and a reader wants them without scrolling past the description. -->
      <div class="td-dv-panel" role="tabpanel" id="td-dv-panel-relations" data-detail-panel="relations" aria-labelledby="td-dv-tab-relations" tabindex="0" :hidden="activeTab !== 'relations'">

      <section class="td-section" data-dv-tab-block="relations">
        <h3 class="td-section-title" data-i18n="drawer.relations">{{ $t("drawer.relations") }}</h3>
        <!-- TP-0075 ②③ — explicit groups, one card row each (identifier +
             title). Parent and Related read the card's own edges; Children is
             the card's whole recursive descendant tree, served by the relations
             route (`relations.descendants`), so a grandchild is a row without
             paging the browser roster; Depends on is the card's `blocked_by`
             rows plus an add-only box, whose row ✕ is the delete; Blocks
             (TP-0388) is the `blocks` rows — the cards this one holds up — and
             is read-only, since the edge is added and removed from the
             prerequisite side. Reviewed by (TP-0390) is the Acceptance tab's
             review list: the review cards pointed *at* this card, read from the
             one projection and in its round order. **Every group is
             data-driven**: it renders when its read has rows, never because of
             the card's kind — an evolution's increment is a descendant list
             exactly like an epic's children. The group
             hooks are stable: `[data-rel-group]` names the containers, each row
             carries `-value` (the identifier) and `-title`. -->
        <div class="td-rel" data-detail-relations>
          <!-- The area's own empty state: no parent, no descendant, no
               dependency, no downstream card, no related edge, no audited
               card and no reviewing card. The Depends group still renders below
               because it owns the add box — this span describes what the card
               has, not what the section draws. -->
          <span v-if="relationsEmpty" class="td-rel-empty" data-i18n="relations.none">{{ $t("relations.none") }}</span>

          <!-- TP-0339 — what this review audits. A review card's own Relations
               tab used to be blank: the audited card was named only on *that*
               card's Acceptance tab. The row takes the Children group's card
               shape (identifier + title + stage chip pinned right), so a review
               reads the same way as an epic's subtasks. No group when the
               marker resolves to nothing a person can read — the internal
               `td_…` id never reaches this row. -->
          <div v-if="reviewOfRow" class="td-rel-group" data-rel-group="review-of" data-detail-review-of>
            <span class="td-rel-group-title" data-i18n="relations.reviews">{{ $t("relations.reviews") }}</span>
            <ul class="td-dv-list">
              <li class="td-dv-item">
                <span class="td-dv-text td-dv-card-row">
                  <span class="td-mono" data-detail-review-of-value>{{ reviewOfRow.identifier }}</span>
                  <span class="td-dv-card-title" data-detail-review-of-title :title="reviewOfRow.title">{{ reviewOfRow.title }}</span>
                  <span
                    v-if="reviewOfRow.status"
                    class="badge badge-sm td-chip td-chip-status ms-auto shrink-0"
                    data-detail-review-of-status
                    :data-status="reviewOfRow.status"
                  >
                    <span class="td-status-dot" aria-hidden="true"></span>
                    <span data-detail-review-of-status-label>{{ $t(`status.${reviewOfRow.status}`) }}</span>
                  </span>
                </span>
              </li>
            </ul>
          </div>

          <!-- TP-0390 — the reverse of the group above: the review cards
               pointed at this card. The rows *are* the Acceptance tab's list
               (`reviewRounds`, round ascending), so the two places cannot
               disagree about which cards review this one or how they order.
               Read-only by design: the loop creates a review card and owns its
               lifecycle, so the group has no ✕ and no add box. The row takes
               the same card shape (identifier, title, stage chip at the inline
               end); a card off the loaded page keeps its identifier and shows
               no invented status. -->
          <div v-if="reviewRounds.length" class="td-rel-group" data-rel-group="reviewed-by" data-detail-reviewed-by>
            <span class="td-rel-group-title" data-i18n="relations.reviewedBy">{{ $t("relations.reviewedBy") }}</span>
            <ul class="td-dv-list">
              <li
                v-for="row in reviewRounds"
                :key="row.id || row.identifier"
                class="td-dv-item"
                data-detail-reviewed-by-row
              >
                <span class="td-dv-text td-dv-card-row">
                  <span class="td-mono" data-detail-reviewed-by-value>{{ row.identifier }}</span>
                  <span class="td-dv-card-title" data-detail-reviewed-by-title :title="row.title">{{ row.title }}</span>
                  <span
                    v-if="row.status"
                    class="badge badge-sm td-chip td-chip-status ms-auto shrink-0"
                    data-detail-reviewed-by-status
                    :data-status="row.status"
                  >
                    <span class="td-status-dot" aria-hidden="true"></span>
                    <span data-detail-reviewed-by-status-label>{{ $t(`status.${row.status}`) }}</span>
                  </span>
                </span>
              </li>
            </ul>
          </div>

          <div v-if="parentRow" class="td-rel-group" data-rel-group="parent">
            <span class="td-rel-group-title" data-i18n="relations.parent">{{ $t("relations.parent") }}</span>
            <div class="td-rel-row" data-detail-parent-row>
              <span class="td-rel-id td-mono" data-detail-parent-value>{{ parentRow.identifier }}</span>
              <span class="td-rel-title" data-detail-parent-title :title="parentRow.title">{{ parentRow.title }}</span>
            </div>
          </div>

          <!-- The presence of the read decides the group, not the kind: an epic,
               an evolution and any future container render their descendants the
               same way. An empty read draws no group (no promise of a list).
               An evolution's rounds are the one extra dimension: the current
               increment leads, earlier increments follow newest-first, each
               headed by `Round N · X cards`. Every row keeps the one card shape
               (identifier, title, stage) whatever its round. -->
          <div v-if="childGroups.length" class="td-rel-group" data-rel-group="children" data-detail-children>
            <span class="td-rel-group-title" data-i18n="drawer.children">{{ $t("drawer.children") }}</span>
            <!-- The Acceptance tab's review-card list is the shape here: each
                 child is one `td-dv-item` and the `+` rule draws the hairline
                 between two, so a list of subtasks reads as cards rather than
                 one paragraph. The card row is shared with the review rows
                 (`td-dv-card-row`), so the two cannot drift. The status chip
                 takes the row's inline end (`ms-auto`) and `shrink-0` keeps it
                 whole; a row the server sent without a status renders none —
                 an empty pill would say less than no pill. -->
            <div
              v-for="group in childGroups"
              :key="group.round ?? 'children'"
              class="td-rel-round"
              v-bind="group.round === null ? {} : { 'data-detail-child-round': String(group.round), 'data-round': String(group.round) }"
            >
              <span v-if="group.round !== null" class="td-rel-round-label" data-detail-child-round-label>
                {{ $t("evo.roundN", group.round) }} · {{ unit(group.cards.length, "evo.cards.one", "evo.cards.many") }}
              </span>
              <ul class="td-dv-list">
                <li v-for="row in group.cards" :key="row.id" class="td-dv-item" data-detail-child>
                  <span class="td-dv-text td-dv-card-row">
                    <span class="td-mono" data-detail-child-value>{{ row.identifier }}</span>
                    <span class="td-dv-card-title" data-detail-child-title :title="row.title">{{ row.title }}</span>
                    <span
                      v-if="row.status"
                      class="badge badge-sm td-chip td-chip-status ms-auto shrink-0"
                      data-detail-child-status
                      :data-status="row.status"
                    >
                      <span class="td-status-dot" aria-hidden="true"></span>
                      <span data-detail-child-status-label>{{ $t(`status.${row.status}`) }}</span>
                    </span>
                  </span>
                </li>
              </ul>
            </div>
          </div>

          <div class="td-rel-group" data-rel-group="depends" data-detail-depends data-detail-save-field="depends">
            <span class="td-rel-group-title" data-i18n="relations.depends">{{ $t("relations.depends") }}</span>
            <!-- The list is unconditional: the contract's count rule runs while
                 the drawer is closed too, where it holds zero rows. Only the
                 rows are data-driven. It takes the same card-row shape as the
                 Children group (one `td-dv-item` per prerequisite, the shared
                 hairline between two, the stage chip pinned to the row's inline
                 end); the remove ✕ is the one trailing action, so it sits after
                 the chip. -->
            <ul class="td-dv-list" data-detail-depends-list>
              <li v-for="row in dependsRows" :key="row.relationId" class="td-dv-item" data-detail-depends-row>
                <span class="td-dv-text td-dv-card-row">
                  <span class="td-mono" data-detail-depends-value>{{ row.identifier }}</span>
                  <span class="td-dv-card-title" data-detail-depends-title :title="row.title">{{ row.title }}</span>
                  <span
                    v-if="row.status"
                    class="badge badge-sm td-chip td-chip-status ms-auto shrink-0"
                    data-detail-depends-status
                    :data-status="row.status"
                  >
                    <span class="td-status-dot" aria-hidden="true"></span>
                    <span data-detail-depends-status-label>{{ $t(`status.${row.status}`) }}</span>
                  </span>
                </span>
                <button
                  type="button"
                  class="td-chip-remove td-rel-remove"
                  data-detail-depends-remove
                  :aria-label="$t('combo.clear')"
                  :title="$t('combo.clear')"
                  :disabled="readonly"
                  :aria-disabled="readonly ? 'true' : undefined"
                  @click="removeDependsRow(row)"
                >
                  <svg class="td-icon td-icon-sm" viewBox="0 0 24 24" aria-hidden="true" focusable="false">
                    <path d="M6 6l12 12M18 6 6 18" />
                  </svg>
                </button>
              </li>
            </ul>
            <!-- T-20261014-212017-3 §4.4 — one `depends_on` is one `blocks` edge
                 (source = the prerequisite). The candidates are
                 `dependsCandidates` minus what the card already has: the board's
                 own parent chain and the card itself are already excluded, so an
                 edge the guards would refuse is never offered. The box emits
                 once (`update:modelValue`); there is no blur commit. -->
            <ComboField
              v-model="dependsAddDraft"
              :options="dependsAddOptions"
              task-mode
              :free-text="false"
              :disabled="readonly"
              hook-input="data-detail-depends-input"
              hook-menu="data-detail-depends-menu"
              hook-option="data-detail-depends-option"
              hook-value="data-detail-depends-value"
              placeholder-key="combo.dependsPlaceholder"
              empty-key="combo.noTasks"
              aria-key="relations.depends"
              @update:model-value="addDependsRow"
            />
          </div>

          <!-- TP-0388 — what this card holds up: the other end of the Depends
               edge, read off the route's `blocks` half (source = this card).
               Read-only by design: adding or removing an edge is the
               prerequisite side's act, so this group has no ✕ and no box. It
               renders only when the read has rows — like Parent and Children,
               not the Depends group, which owns the add box. The row takes the
               same card shape (identifier, title, stage chip at the inline
               end); a card off the loaded page keeps its identifier and shows
               no invented status. -->
          <div v-if="blocksRows.length" class="td-rel-group" data-rel-group="blocks" data-detail-blocks>
            <span class="td-rel-group-title" data-i18n="relations.blocksGroup">{{ $t("relations.blocksGroup") }}</span>
            <!-- The word 后置 does not say the edge's direction by itself, so the
                 group glosses it: every row below is a card that depends on this
                 one. A line of copy, not a control — read-only, like the rows. -->
            <p class="td-rel-group-hint" data-detail-blocks-hint data-i18n="relations.blocksHint">{{ $t("relations.blocksHint") }}</p>
            <ul class="td-dv-list">
              <li v-for="row in blocksRows" :key="row.key" class="td-dv-item" data-detail-blocks-row>
                <span class="td-dv-text td-dv-card-row">
                  <span class="td-mono" data-detail-blocks-value>{{ row.identifier }}</span>
                  <span class="td-dv-card-title" data-detail-blocks-title :title="row.title">{{ row.title }}</span>
                  <span
                    v-if="row.status"
                    class="badge badge-sm td-chip td-chip-status ms-auto shrink-0"
                    data-detail-blocks-status
                    :data-status="row.status"
                  >
                    <span class="td-status-dot" aria-hidden="true"></span>
                    <span data-detail-blocks-status-label>{{ $t(`status.${row.status}`) }}</span>
                  </span>
                </span>
              </li>
            </ul>
          </div>

          <div v-if="relatedRows.length" class="td-rel-group" data-rel-group="related">
            <span class="td-rel-group-title" data-i18n="relations.related">{{ $t("relations.related") }}</span>
            <button v-for="row in relatedRows" :key="row.key" type="button" class="td-copy" data-relation-link>{{ row.identifier }}</button>
          </div>
        </div>
      </section>

      </div><!-- /Relations panel -->

      <div class="td-dv-panel" role="tabpanel" id="td-dv-panel-activity" data-detail-panel="activity" aria-labelledby="td-dv-tab-activity" tabindex="0" :hidden="activeTab !== 'activity'">

      <section class="td-section">
        <h3 class="td-section-title" data-i18n="drawer.comments">{{ $t("drawer.comments") }}</h3>
        <div data-detail-comments>
          <!-- The composer sits above the list: the comments are newest-first, so
               the newest answer and the box that writes the next one stay together.
               R14 D47 — the form is four pieces: the visually-hidden label (the
               prototype's `.td-sr`, whose `for` names the field), the field, the
               hint, and the submit button on the hint's line. -->
          <form class="mt-2" data-comment-form @submit.prevent="submitComment">
            <label class="td-sr" for="td-comment-input" data-i18n="drawer.comment">{{ $t("drawer.comment") }}</label>
            <textarea id="td-comment-input" class="td-textarea" data-comment-input v-model="commentDraft" :placeholder="$t('drawer.commentPlaceholder')"></textarea>
            <div class="mt-2 flex items-center justify-between">
              <!-- On an awaiting card the same submit is the answer, so the
                   consequence is stated where the human is about to act. -->
              <span v-if="statusValue === 'awaiting'" class="text-[11px] text-(--brand-text-3)" data-i18n="drawer.commentHintAwaiting">{{ $t("drawer.commentHintAwaiting") }}</span>
              <span v-else class="text-[11px] text-(--brand-text-3)" data-i18n="drawer.commentHint">{{ $t("drawer.commentHint") }}</span>
              <button type="submit" class="btn btn-primary btn-sm" data-comment-submit :disabled="commentBusy">{{ $t("drawer.submit") }}</button>
            </div>
          </form>

          <!-- R14 D39/D40/D41 — avatar, meta line (author + kin + stamp) and the
               pre-lined body; a decision comment is quoted by `.td-comment-decision`
               and its kin is the chip the prototype gives it. -->
          <article
            v-for="row in commentRows"
            :key="row.id"
            class="td-comment"
            :class="{ 'td-comment-decision': row.decision }"
            :data-detail-comment-id="row.id"
            :data-detail-focus="isEntryFocused('comment', row.id) ? '' : undefined"
            tabindex="-1"
            @focus="focusedEntry = `comment:${row.id}`"
            @blur="focusedEntry = ''"
          >
            <span class="avatar"><span class="td-avatar" :data-assignee-kind="row.agent ? 'agent' : undefined">{{ row.initials }}</span></span>
            <div>
              <div class="td-comment-meta">
                <span class="font-medium text-(--brand-text)" :class="{ 'td-mono': row.agent }">{{ row.name }}</span>
                <span v-if="row.decision" class="badge badge-sm td-chip" data-i18n="comment.decision">{{ $t("comment.decision") }}</span>
                <span v-else :data-i18n="`comment.${row.label}`">{{ $t(`comment.${row.label}`) }}</span>
                <span v-if="row.stamp" class="td-mono" :title="row.stamp.absolute" :data-i18n="`${row.stamp.key}`">{{ $t(row.stamp.key, row.stamp.arg) }}</span>
              </div>
              <MarkdownBlock class="td-comment-body" :source="row.body" />
            </div>
          </article>
        </div>
      </section>

      <section class="td-section">
        <h3 class="td-section-title" data-i18n="drawer.activity">{{ $t("drawer.activity") }}</h3>
        <!-- Each row is actor · sentence · relative time. The sentence is a
             catalogue key where the prototype names the event, the prototype's
             mono `status: from → to` line for a move, and the event's own name
             otherwise. The timestamp's `title` carries the absolute stamp.
             R14 D46 — the row wears `.td-activity`, the drawer's own short family;
             B26's view rows keep `.td-activity-*`/`.td-activity-view` to
             themselves, which is why the actor here is the prototype's plain
             `font-medium` span (mono for an agent) and not `.td-activity-actor`. -->
        <div data-detail-activity>
          <div v-for="row in activityRows" :key="row.id" class="td-activity" data-activity-row>
            <span class="font-medium" :class="{ 'td-mono': row.agent }" data-activity-actor>{{ row.actor }}</span>
            <span v-if="row.line.sentence" :data-i18n="`activity.${row.line.sentence}`">{{ $t(`activity.${row.line.sentence}`) }}</span>
            <span v-else class="td-mono">{{ row.line.text }}</span>
            <span v-if="row.stamp" class="td-activity-ts" data-activity-ts :title="row.stamp.absolute">{{ $t(row.stamp.key, row.stamp.arg) }}</span>
          </div>
        </div>
      </section>

      </div><!-- /Activity panel -->

      <div class="td-dv-panel" role="tabpanel" id="td-dv-panel-reports" data-detail-panel="reports" aria-labelledby="td-dv-tab-reports" tabindex="0" :hidden="activeTab !== 'reports'">
        <section class="td-section" data-dv-tab-block="reports">
          <h3 class="td-section-title" data-i18n="drawer.tab.reports">{{ $t("drawer.tab.reports") }}</h3>
          <div class="td-dv-reports">
            <article
              v-for="row in reportRows"
              :key="row.id"
              class="td-dv-report"
              :data-dv-round="row.round"
              :data-dv-report-id="row.id"
              :data-detail-focus="isEntryFocused('report', row.id) ? '' : undefined"
              tabindex="-1"
              @focus="focusedEntry = `report:${row.id}`"
              @blur="focusedEntry = ''"
            >
              <div class="td-dv-report-head">
                <span class="badge badge-sm td-chip td-dv-round">{{ $t("drawer.report.round", row.round) }}</span>
                <span class="td-dv-author td-mono">{{ row.author }}</span>
                <span class="td-dv-kind">{{ $t(`comment.${row.label}`) }}</span>
                <span v-if="row.stamp" class="td-dv-ts td-mono" :title="row.stamp.absolute">{{ row.stamp.absolute }}</span>
              </div>
              <MarkdownBlock class="td-dv-conclusion" :source="row.conclusion" />
            </article>
            <p v-if="reportRows.length === 0" class="td-dv-empty" data-i18n="drawer.reports.empty">{{ $t("drawer.reports.empty") }}</p>
          </div>
        </section>
      </div>

      <div class="td-dv-panel" role="tabpanel" id="td-dv-panel-acceptance" data-detail-panel="acceptance" aria-labelledby="td-dv-tab-acceptance" tabindex="0" :hidden="activeTab !== 'acceptance'">
        <section class="td-section" data-dv-tab-block="acceptance">
          <h3 class="td-section-title" data-i18n="drawer.tab.acceptance">{{ $t("drawer.tab.acceptance") }}</h3>
          <!-- M6 — the delivery the reader is judging, **above** its criteria:
               the round, who reported it and what it concluded. It is the
               latest report's own header, so a person arriving to accept does
               not have to leave the tab to find out what they are accepting.
               A card with no report has no delivery and renders nothing. -->
          <div v-if="deliverySummary" class="td-dv-report mb-3" data-detail-acceptance-summary>
            <div class="td-dv-report-head">
              <span class="td-dv-kind" data-i18n="drawer.acceptance.summary">{{ $t("drawer.acceptance.summary") }}</span>
              <span v-if="deliverySummary.round !== null" class="badge badge-sm td-chip td-dv-round" data-detail-acceptance-round>{{ $t("drawer.report.round", deliverySummary.round) }}</span>
              <span class="td-dv-author td-mono" data-detail-acceptance-author>{{ $t("drawer.acceptance.author", deliverySummary.author) }}</span>
            </div>
            <MarkdownBlock v-if="deliverySummary.conclusion" class="td-dv-conclusion" data-detail-acceptance-conclusion :source="deliverySummary.conclusion" />
          </div>
          <!-- ADR 0014 — the reviews that audited this card, oldest round first.
               Read-only: the review card is the loop's record of the round, and
               the panel is here so a reader judging a delivery can see which
               rounds have already run. No review card survives a reopen, so a
               round with no row is a round that was never reviewed. -->
          <div v-if="reviewRounds.length > 0" class="mb-3" data-detail-review-rounds>
            <div class="td-dv-report-head">
              <span class="td-dv-kind" data-i18n="drawer.acceptance.reviews">{{ $t("drawer.acceptance.reviews") }}</span>
            </div>
            <ul class="td-dv-list">
              <li
                v-for="row in reviewRounds"
                :key="row.id"
                class="td-dv-item"
                :data-review-round="row.round ?? undefined"
                :data-review-status="row.status"
              >
                <span class="td-dv-round-mono td-mono" data-review-round-label>{{
                  row.round === null ? row.identifier : $t("drawer.report.round", row.round)
                }}</span>
                <!-- The review card named the way the board names a card —
                     identifier then title — and its status in the head's own
                     chip (`badge badge-sm td-chip td-chip-status`: the same
                     class set the drawer head and the list row carry, so a
                     review's status reads exactly like the task's). The title
                     takes the row's slack and truncates; the full value stays
                     on its `title`. -->
                <span class="td-dv-text td-dv-card-row">
                  <span class="td-mono" data-review-identifier>{{ row.identifier }}</span>
                  <span class="td-dv-card-title" data-review-title :title="row.title">{{ row.title }}</span>
                  <span
                    v-if="row.status"
                    class="badge badge-sm td-chip td-chip-status ms-auto shrink-0"
                    data-review-status-chip
                    :data-status="row.status"
                  >
                    <span class="td-status-dot" aria-hidden="true"></span>
                    <span data-review-status-text>{{ $t(`status.${row.status}`) }}</span>
                  </span>
                </span>
              </li>
            </ul>
          </div>
          <!-- The act the card's own `acceptance_mode` assigns to the human,
               promoted to where the criteria are. The generic status menu in
               Details stays; this is the same write, made visible. Gated on the
               board's own `acceptance_ready` (TP-0242), so no card is offered an
               act the server would refuse — and a card whose round is not
               finished says so instead of silently losing its controls. -->
          <p v-if="acceptanceNotReady" class="td-dv-empty" data-detail-acceptance-blocked>
            {{ $t("drawer.acceptance.notReady") }}
          </p>
          <div v-if="acceptanceWaiting" class="flex gap-2 mb-3" data-detail-acceptance-actions>
            <button type="button" class="btn btn-primary btn-sm" data-detail-accept @click="acceptCard">{{ $t("drawer.accept") }}</button>
            <button type="button" class="btn btn-sm" data-detail-send-back @click="openSendBack">{{ $t("drawer.sendBack") }}</button>
          </div>
          <!-- Send back needs a note: the next worker has to know what to fix.
               The note is written before the move — see `confirmSendBack`. -->
          <div v-if="sendBackOpen && acceptanceWaiting" class="flex flex-col gap-2 mb-3" data-detail-send-back-panel>
            <label class="td-prop-label" for="td-dv-send-back-note">{{ $t("drawer.sendBackReason") }}</label>
            <textarea
              id="td-dv-send-back-note"
              ref="sendBackInput"
              v-model="sendBackReason"
              class="textarea textarea-sm w-full"
              data-detail-send-back-note
            ></textarea>
            <div class="flex gap-2">
              <button type="button" class="btn btn-sm" data-detail-send-back-confirm :disabled="!sendBackReady || sendBackBusy" @click="confirmSendBack">{{ $t("drawer.sendBackConfirm") }}</button>
              <button type="button" class="btn btn-sm btn-ghost" data-detail-send-back-cancel @click="cancelSendBack">{{ $t("modal.cancel") }}</button>
            </div>
          </div>
          <!-- TP-0368 — the evolution's frozen criteria are its item list and
               live here, once: each row carries the ledger's mark, the evaluation
               method it can prove and the round that answered it. The baseline
               entries that are not criteria follow as ordinary acceptance rows.
               Every other card renders its baseline/verdict join unchanged. -->
          <ul class="td-dv-list" data-detail-acceptance-list>
            <li
              v-for="row in acceptanceDisplayRows"
              :key="row.id"
              class="td-dv-item"
              :class="{ 'td-evo-criterion': row.criterion }"
              :data-evo-criterion="row.criterion ? '' : undefined"
              :data-evo-status="row.criterion ? row.status : undefined"
              :data-acceptance-paired="row.paired ? 'true' : 'false'"
              :data-acceptance-extra="row.extra ? 'true' : undefined"
            >
              <span
                class="td-dv-mark"
                :data-acceptance-status="row.status"
                role="img"
                :aria-label="row.criterion ? $t(evolutionStatusKey(row.status)) : $t(`drawer.acceptance.${row.status}`)"
              >
                <svg v-if="row.status === 'met'" class="td-dv-tick" viewBox="0 0 24 24" aria-hidden="true" focusable="false"><path d="M5 13l4.5 4.5L19 7" /></svg>
                <svg v-else-if="row.status === 'not_met'" class="td-dv-tick" viewBox="0 0 24 24" aria-hidden="true" focusable="false"><path d="M6 6l12 12M18 6L6 18" /></svg>
                <svg v-else-if="row.criterion && row.status === 'pending'" class="td-dv-tick" viewBox="0 0 24 24" aria-hidden="true" focusable="false"><path d="M12 7v6M12 16.5v.5" /></svg>
                <svg v-else class="td-dv-tick" viewBox="0 0 24 24" aria-hidden="true" focusable="false"><path d="M6 12h12" /></svg>
              </span>
              <div class="td-dv-text">
                {{ row.text }}
                <MarkdownBlock v-if="row.note" class="td-dv-note" data-acceptance-note :source="row.note" />
              </div>
              <!-- P3 (TP-0231) owns `command`: until the Web can store one, the
                   ledger states only the evaluation form it can prove. -->
              <span
                v-if="row.criterion && isReviewEvaluation(row.evaluation)"
                class="badge badge-xs td-chip td-chip-muted"
                data-i18n="evo.eval.review"
              >{{ $t("evo.eval.review") }}</span>
              <span
                v-if="row.criterion && row.round !== null"
                class="td-evo-round-note"
                :data-evo-round-note="row.round"
              >{{ $t("evo.roundN", row.round) }}</span>
            </li>
          </ul>
          <p v-if="acceptanceDisplayRows.length === 0" class="td-dv-empty" data-i18n="drawer.acceptance.empty">{{ $t("drawer.acceptance.empty") }}</p>
        </section>
      </div>

      <div class="td-dv-panel" role="tabpanel" id="td-dv-panel-leftovers" data-detail-panel="leftovers" aria-labelledby="td-dv-tab-leftovers" tabindex="0" :hidden="activeTab !== 'leftovers'">
        <section class="td-section" data-dv-tab-block="leftovers">
          <h3 class="td-section-title" data-i18n="drawer.tab.leftovers">{{ $t("drawer.tab.leftovers") }}</h3>
          <ul class="td-dv-list">
            <li v-for="row in leftoverRows" :key="row.id" class="td-dv-item" :data-dv-leftover-round="row.round" :data-dv-leftover-empty="row.text ? undefined : 'true'">
              <span class="td-dv-round-mono td-mono">{{ $t("drawer.leftovers.round", row.round) }}</span>
              <MarkdownBlock v-if="row.text" class="td-dv-text" :source="row.text" />
              <span v-else class="td-dv-empty" data-i18n="drawer.leftovers.empty">{{ $t("drawer.leftovers.empty") }}</span>
            </li>
          </ul>
          <p v-if="leftoverRows.length === 0" class="td-dv-empty" data-i18n="drawer.leftovers.empty">{{ $t("drawer.leftovers.empty") }}</p>
        </section>
      </div>

      <div class="td-dv-panel" role="tabpanel" id="td-dv-panel-sessions" data-detail-panel="sessions" aria-labelledby="td-dv-tab-sessions" tabindex="0" :hidden="activeTab !== 'sessions'">
        <section class="td-section" data-detail-agent-session :hidden="!hasSessions">
          <h3 class="td-section-title" data-i18n="drawer.session">{{ $t("drawer.session") }}</h3>
          <div data-detail-agent-session-body>
            <!-- The trail: running first, then newest-first. The first row
                 carries B16's platform seat; historical rows name their own
                 owner kind in a plain badge. -->
            <div v-for="(row, index) in sessionTrail" :key="row.id" class="td-session" :class="{ 'mt-2': index > 0 }" data-agent-session>
              <div class="flex items-center gap-2">
                <span v-if="index === 0" class="badge badge-xs td-agent-badge" :data-agent-platform="isAgent ? platform : undefined">{{ isAgent ? platform : row.ownerKind }}</span>
                <span v-else class="badge badge-xs td-agent-badge">{{ row.ownerKind }}</span>
                <span class="td-mono text-xs text-(--brand-text-2)" :data-agent-platform-value="index === 0 ? platform || row.ownerKind : undefined">{{ index === 0 ? (platform || row.ownerKind) : row.ownerKind }}</span>
                <span class="badge badge-xs" :data-session-status="row.status">{{ $t(`drawer.session.status.${row.status}`) }}</span>
              </div>
              <div class="mt-2 flex items-center gap-2">
                <span class="text-xs text-(--brand-text-3)" data-i18n="session.id">{{ $t("session.id") }}</span>
                <span class="td-copy" data-agent-session-id @click="copyText(row.sessionId)">{{ row.sessionId }}</span>
              </div>
              <!-- TP-0500 — the workspace the loop recorded for this row: the
                   directory and the lane branch it is checked out on, both from
                   `meta` (the browser never runs git). Each line renders only
                   when its value was recorded, and the block disappears
                   entirely when neither was — no `—`, no empty placeholder. -->
              <dl v-if="row.workspace" class="td-st td-st-workspace" data-session-workspace>
                <div v-if="row.workspace.cwd" class="td-st-row">
                  <dt class="td-st-label" data-i18n="drawer.session.workspace.dir">{{ $t("drawer.session.workspace.dir") }}</dt>
                  <dd class="td-st-value">
                    <span class="td-copy td-st-mono" data-session-workspace-dir @click="copyText(row.workspace.cwd)">{{ row.workspace.cwd }}</span>
                  </dd>
                </div>
                <div v-if="row.workspace.branch" class="td-st-row">
                  <dt class="td-st-label" data-i18n="drawer.session.workspace.branch">{{ $t("drawer.session.workspace.branch") }}</dt>
                  <dd class="td-st-value">
                    <span class="td-copy td-st-mono" data-session-workspace-branch @click="copyText(row.workspace.branch)">{{ row.workspace.branch }}</span>
                  </dd>
                </div>
              </dl>
              <!-- TP-0416 · TP-0417 · TP-0418 · B16 — the telemetry strip. A
                   four-row definition list (Model / Tokens / Time / Skills)
                   after the session id; a row with no telemetry has no strip at
                   all (no empty skeleton). A missing reading is `—` with the
                   reason on `title`, never a `0`; the model is the runtime's LLM
                   (a set, primary + `+N`), never the harness; the token row is
                   each runtime's own counters, never a scalar total. -->
              <dl v-if="row.telemetry" class="td-st" data-session-telemetry>
                <div class="td-st-row">
                  <dt class="td-st-label" data-i18n="drawer.session.model">{{ $t("drawer.session.model") }}</dt>
                  <dd class="td-st-value" data-session-model :title="row.telemetry.model?.title ?? undefined">
                    <template v-if="row.telemetry.model">
                      <span class="td-st-chip td-st-mono">{{ row.telemetry.model.primary }}</span>
                      <span v-if="row.telemetry.model.more > 0" class="td-st-more">{{ $t("drawer.session.modelsMore", row.telemetry.model.more) }}</span>
                    </template>
                    <span v-else class="td-st-missing" data-session-missing :title="$t('drawer.session.notReported')">—</span>
                  </dd>
                </div>
                <!-- TP-0417 · P2 / TP-0418 · P3 — the Tokens row. The four
                     counters are never collapsed into a total: the row shows
                     input · output · cache read, and the exact four counters
                     (cache write included) plus `token_source` ride the
                     `title`. TP-0483 removed the cost estimate from display
                     while collection and the wire keep `cost_usd`. An unknown
                     renders `—`, a real `0` renders `0`. -->
                <div class="td-st-row">
                  <dt class="td-st-label" data-i18n="drawer.session.tokens">{{ $t("drawer.session.tokens") }}</dt>
                  <dd class="td-st-value td-st-mono" data-session-tokens :title="row.telemetry.tokens?.title ?? undefined">
                    <template v-if="row.telemetry.tokens">
                      <template v-for="(segment, index) in row.telemetry.tokens.segments" :key="segment.key">
                        <span v-if="index > 0" class="td-st-sep">·</span>
                        <span v-if="segment.value === null" class="td-st-missing" data-session-missing :title="$t('drawer.session.notReported')">—</span>
                        <span v-else>{{ segment.value }}</span>
                        <span class="td-st-source" :data-i18n="`drawer.session.${segment.key}`">{{ $t(`drawer.session.${segment.key}`) }}</span>
                      </template>
                    </template>
                    <span v-else class="td-st-missing" data-session-missing :title="$t('drawer.session.notReported')">—</span>
                  </dd>
                </div>
                <div class="td-st-row">
                  <dt class="td-st-label" data-i18n="drawer.session.duration">{{ $t("drawer.session.duration") }}</dt>
                  <dd class="td-st-value" data-session-duration :title="row.telemetry.duration?.title ?? undefined">
                    <template v-if="row.telemetry.duration">
                      <template v-for="(segment, index) in row.telemetry.duration.segments" :key="segment.key">
                        <span v-if="index > 0" class="td-st-sep">·</span>
                        <span class="td-st-source" :data-i18n="`drawer.session.${segment.key}`">{{ $t(`drawer.session.${segment.key}`) }}</span>
                        <span v-if="segment.value === null" class="td-st-missing" data-session-missing :title="$t('drawer.session.notReported')">—</span>
                        <span v-else-if="typeof segment.value === 'string'">{{ segment.value }}</span>
                        <span v-else>{{ $t(segment.value.time.key, segment.value.time.arg) }}</span>
                      </template>
                    </template>
                    <span v-else class="td-st-missing" data-session-missing :title="$t('drawer.session.notReported')">—</span>
                  </dd>
                </div>
                <div class="td-st-row">
                  <dt class="td-st-label" data-i18n="drawer.session.skills">{{ $t("drawer.session.skills") }}</dt>
                  <dd class="td-st-value" data-session-skills :title="row.telemetry.skills ? $t(row.telemetry.skills.titleKey) : undefined">
                    <template v-if="row.telemetry.skills">
                      <span
                        v-for="chip in row.telemetry.skills.chips"
                        :key="chip.name"
                        class="td-st-chip td-st-mono"
                        data-session-skill
                        :data-skill-sources="chip.sources"
                        :title="chip.title"
                      >
                        {{ chip.name }}
                        <span class="td-st-source" :data-i18n="`drawer.session.${chip.sourceKey}`">{{ $t(`drawer.session.${chip.sourceKey}`) }}</span>
                        <template v-if="chip.count">×{{ chip.count }}</template>
                      </span>
                      <span v-if="row.telemetry.skills.more > 0" class="td-st-more">+{{ row.telemetry.skills.more }}</span>
                    </template>
                    <span v-else class="td-st-missing" data-session-missing :title="$t('drawer.session.notReported')">—</span>
                  </dd>
                </div>
              </dl>
              <div class="mt-2 flex flex-wrap items-center gap-2 text-xs text-(--brand-text-3)" :data-session-owner="row.owner" :data-session-seg="row.seg ?? undefined" :data-session-phase="row.phase ?? undefined">
                <span>{{ $t("drawer.session.owner") }} <span class="font-medium td-mono">{{ row.owner }}</span></span>
                <span v-if="row.seg !== null">{{ $t("drawer.session.seg") }} {{ row.seg }}</span>
                <span v-if="row.phase">{{ $t("drawer.session.phase") }} {{ row.phase }}</span>
                <span v-if="row.stamp" class="td-activity-ts" :title="row.stamp.absolute">{{ $t(row.stamp.key, row.stamp.arg) }}</span>
              </div>
              <!-- The one sentence the session registered for. No i18n key: this
                   is the session's own data, not a label the board owns. -->
              <p v-if="row.goal" class="mt-2 text-xs text-(--brand-text-2)" data-session-goal>{{ row.goal }}</p>
              <!-- The resume command (Session tab): the runtime's own id, in the
                   runtime's own spelling, ready to paste into a terminal. The
                   board still cannot resume anything — the command does, on the
                   human's machine. -->
              <div v-if="row.resume || row.resumeMissing" class="mt-2" data-session-resume>
                <div class="text-xs text-(--brand-text-3)" data-i18n="drawer.session.resume">
                  {{ $t("drawer.session.resume") }}
                </div>
                <code
                  v-if="row.resume"
                  class="td-copy td-copy-command mt-1"
                  data-session-resume-command
                  @click="copyText(row.resume)"
                >{{ row.resume }}</code>
                <p v-else class="text-xs text-(--brand-text-3)" data-session-resume-missing>
                  {{ $t("drawer.session.resumeMissing") }}
                </p>
                <!-- A live session has one writer by contract. Resuming it in
                     place from a terminal is not fatal (no runtime kills the
                     other process), but the two would share the transcript and
                     the worktree, so the row says so where the command is. -->
                <p v-if="row.resume && row.running" class="mt-1 text-xs text-(--color-warning)" data-session-resume-live>
                  {{ $t("drawer.session.resumeRunning") }}
                </p>
              </div>
            </div>
            <!-- The contract's B16 hooks must exist at rest even when the card
                 has no session rows; the section is hidden in that case. -->
            <div v-if="sessionTrail.length === 0" class="td-session" data-agent-session hidden>
              <div class="flex items-center gap-2">
                <span class="badge badge-xs td-agent-badge" :data-agent-platform="isAgent ? platform : undefined">{{ isAgent ? platform : "" }}</span>
                <span class="td-mono text-xs text-(--brand-text-2)" data-agent-platform-value>{{ platform }}</span>
              </div>
              <div class="mt-2 flex items-center gap-2">
                <span class="text-xs text-(--brand-text-3)" data-i18n="session.id">{{ $t("session.id") }}</span>
                <span class="td-copy" data-agent-session-id>—</span>
              </div>
            </div>
          </div>
        </section>
      </div>
    </div>

    <!-- The contract's inert slot templates: the hooks survive the framework,
         the multiplicity does not. One template holds one slot per SLOT value.

         R14 §8 U1(b) — `[data-detail-slot-source]` was the one hook of the three
         self-invented families with no backing in either contract test, and the
         implementation has no consumer for it: the prototype's `app.js` builds
         that transient wrapper while copying a `<template>` into the drawer, and
         a component-based drawer renders its sections directly. It is **removed**
         here (with its `AUXILIARY_HOOKS` record), which is the ruling's first
         branch; the six `[data-slot]` containers below are what the contract
         actually counts (A5/A26). -->
    <div data-detail-templates hidden>
      <div data-detail-for="*">
        <div data-slot="description"></div>
        <div data-slot="relations"></div>
        <div data-slot="agent-session"></div>
        <div data-slot="attachments"></div>
        <div data-slot="comments"></div>
        <div data-slot="activity"></div>
      </div>
    </div>
  </aside>

  <!-- B09 · the attachment preview dialog. **Teleported to `<body>`** on purpose:
       `.td-drawer` carries a `transform`, which makes it the containing block for
       a `position: fixed` descendant — inside the drawer the dialog would cover
       the drawer's own box, not the viewport. Escaping the drawer also keeps the
       dialog out of the drawer's scroll container and above it in paint order. -->
  <Teleport to="body">
    <div
      v-if="previewRow"
      ref="previewDialog"
      :id="`td-attachment-preview-${previewRow.id}`"
      class="td-preview"
      data-attachment-preview
      :data-attachment-preview-kind="previewRow.previewKind"
      role="dialog"
      aria-modal="true"
      :aria-label="`${$t('attachment.preview')} — ${previewRow.name}`"
    >
      <header class="td-preview-head">
        <span class="td-preview-name" data-attachment-preview-name>{{ previewRow.name }}</span>
        <button
          type="button"
          class="td-iconbtn"
          data-attachment-preview-close
          :aria-label="$t('attachment.previewClose')"
          :title="$t('attachment.previewClose')"
          @click="closePreview"
        >
          <svg class="td-icon size-4" viewBox="0 0 24 24" aria-hidden="true" focusable="false">
            <path d="M6 6l12 12M18 6 6 18" />
          </svg>
        </button>
      </header>
      <div class="td-preview-body">
        <span
          v-if="previewState === 'loading'"
          class="td-preview-status"
          data-attachment-preview-loading
          >{{ $t("attachment.previewLoading") }}</span
        >
        <span
          v-else-if="previewState === 'error'"
          class="td-preview-status"
          data-attachment-preview-error
          >{{ $t("attachment.previewError") }}</span
        >
        <img
          v-else-if="previewRow.previewKind === 'image' && previewUrl"
          :src="previewUrl"
          :alt="previewRow.name"
        />
        <video
          v-else-if="previewRow.previewKind === 'video' && previewUrl"
          :src="previewUrl"
          controls
          preload="metadata"
        ></video>
        <iframe
          v-else-if="previewRow.previewKind === 'pdf' && previewUrl"
          :src="previewUrl"
          :title="previewRow.name"
        ></iframe>
        <div v-else-if="previewRow.previewKind === 'markdown'" class="td-gfm td-preview-md" v-html="previewHtml"></div>
      </div>
    </div>
  </Teleport>
</template>
