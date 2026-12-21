/**
 * The board data store (M6b · S3/S4).
 *
 * The single place that talks to `services/api.js` and holds the current
 * project's reading: projects (in the **server's** order — never re-sorted
 * here), the seven columns' loaded pages and their cursors, the non-terminal
 * queue set, the actor/label rosters, filters, the open task's detail, and the
 * live cursor.
 *
 * Two rules this store exists to enforce:
 *
 *   * **Optimistic moves roll back visibly.** A drag updates the card
 *     immediately but remembers `baseVersion`; the `move` request carries
 *     `if_version`. On `409 VERSION_CONFLICT` the local change is reverted and a
 *     sticky, dismissible conflict panel appears — it is *never* retried with a
 *     bumped version and *never* silently overwritten (F4).
 *   * **The order is consumed, not computed** (`/projects?order_debug=1` ships
 *     the score; the sidebar prints it and sorts nothing) (O4).
 */
import { computed, reactive } from "vue";

import { api, ApiError } from "../services/api.js";
// The reading of a kind (`human`? a platform? nothing?) lives in `lib/` so the
// pure row builders can use it without pulling Vue into their unit tests. It is
// re-exported here so a component has one import site.
import { actorMatches } from "../lib/assignee-filter.js";
import {
  authorLabel,
  cardBadgeOf,
  displayActorOf,
  isAgentKind,
  kindLabel,
  ownerTooltipText,
  platformForActor,
  platformOfKind,
} from "../lib/actor-kind.js";
import {
  ACTIVITY_EVENT,
  AWAITING,
  COLUMN_STATUSES,
  COMMENT_KIND,
  HUMAN_KIND,
  INTAKE_STATUS,
  NON_TERMINAL_STATUSES,
  PRIORITIES,
  PROJECT_STATUS,
  PROJECT_STATUSES,
  RELATION_TYPE,
  STATUS,
  STATUSES,
  TASK_KIND,
} from "../lib/board-enums.js";
import { mergeById } from "../lib/board-merge.js";
import { taskQuery } from "../lib/task-query.js";
import { cardKind, isEvolution } from "../lib/evolution.js";
import { currentReviewRoundOf } from "../lib/review.js";
import { isStalled, stallNeedsHuman } from "../lib/stall.js";

export {
  authorLabel,
  cardBadgeOf,
  displayActorOf,
  isAgentKind,
  kindLabel,
  ownerTooltipText,
  platformForActor,
  platformOfKind,
};
import { safeFileName } from "../lib/attachments.js";
import {
  acceptanceWaitingTasks,
  firstSentence,
  isBlockedDecision,
  payloadCommentOf,
  waitingCountsByProject,
} from "../lib/waiting-queue.js";
// The preview's sentence rule moved into the projection (a row's field); it is
// re-exported here so an existing import site keeps its one store entry point.
export { firstSentence };
import {
  detailRefetch,
  invalidatesWaitingPayload,
  isKnownEvent,
  taskEventNeedsRefresh,
  tasklessNeedsReload,
} from "../lib/events.js";
import { createEventClient } from "../services/events.js";
import { t } from "../i18n/index.js";
import { errorTextKey } from "../i18n/messages.mjs";
import { pushStickyToast, pushToast } from "./ui.js";

/**
 * The canonical statuses: the seven board stages, in board order, plus M1's
 * `awaiting` overlay appended after them.
 *
 * `awaiting` is **not** an eighth column. It is an attention state a card wears
 * while staying on its stage (`in_progress`), so it is deliberately *absent*
 * from `COLUMN_STATUSES` below — the board still renders exactly seven columns,
 * and the contract's `DOMAINS.STATUS` (which names the columns) is unchanged.
 * The vocabulary is here because the move menu, the i18n labels and the waiting
 * view all need to know the word.
 */
// The vocabulary itself lives in `lib/board-enums.js` — one browser-side copy,
// held to `src/core/domain/enums.mjs` by `test/web/enums.drift.test.mjs` — and is
// re-exported here so a component keeps one import site (`stores/board.js`).
export { AWAITING, COLUMN_STATUSES, PRIORITIES, PROJECT_STATUS, PROJECT_STATUSES, STATUSES };
/** The human owner the "Assignee: Me" filter resolves to (the prototype's `ME`). */
export const ME = "Terry";

/**
 * R11 ① — the status filter's value domain, in board order.
 *
 * The seven **stage** statuses, and deliberately not `awaiting`: the M1 overlay
 * is a state a card wears while staying on its stage, so it is not an eighth
 * column and not an eighth choice. This is the same derivation `COLUMN_STATUSES`
 * carries, so the menu's rows and the board's columns cannot disagree — the
 * contract's "no magic numbers" (R1) holds by construction, the way the
 * prototype's menu-as-domain does (`design/fidelity-r11.md` §2.1).
 */
export const STATUS_FILTER_KEYS = COLUMN_STATUSES;

/**
 * R13 — the assignee control's four **static** values (B04's own domain).
 * Anything else the control holds is a *given name*, written on demand: see
 * `writeAssigneeFilter()` and `namedAssignee()` below.
 */
export const ASSIGNEE_STATIC_VALUES = Object.freeze(["all", "me", HUMAN_KIND, "agent"]);

/**
 * The card's **stage** — the status that names its column and its `data-status`.
 *
 * An `awaiting` card stays where it was (`in_progress`): the badge is an
 * overlay, not a column transfer. Everything that reads "which column is this
 * in" goes through here, so the two never disagree.
 *
 * @param {{status?: string}|null|undefined} task
 */
export function stageOf(task) {
  return task?.status === AWAITING ? STATUS.IN_PROGRESS : (task?.status ?? null);
}

/** Is this card waiting on a human? @param {{status?: string}} [task] */
export function isAwaiting(task) {
  return task?.status === AWAITING;
}

/**
 * The transitions the **human-facing** surfaces may offer: the card kebab's
 * shared move menu, drag-and-drop, and the drawer's status combo. This is a
 * deliberately narrower table than
 * `src/core/domain/status.mjs#ALLOWED_TRANSITIONS`: the board is the person's
 * view, and the work-cycle edges (claim, dispatch, rework, block, resume)
 * belong to the claim/loop through the CLI. The domain stays the authority;
 * `test/web/board.store.test.mjs` holds every edge here to it, so the UI can
 * never offer a move the server refuses.
 *
 * The terminal rows stay **empty** even though the domain has the reopen edge:
 * that edge is audited (it requires a reason), so it must not ride the generic
 * move menu or a drag-and-drop, which cannot ask for one. The drawer's
 * dedicated Reopen control (`reopenTask` below) is its UI.
 *
 * TP-0125 adds the two claim-cycle exits a person drives: release from
 * `in_progress` to `canceled|todo|backlog`, and cancel a delivered card from
 * `in_review` in one move. `in_progress → in_review|done` deliberately stays
 * out: delivery is the agent's `taskctl` act, and the board has no deliver
 * write. A `canceled` target asks for confirmation first (see `stores/confirm.js`).
 *
 * TP-0127 gives a `blocked` card its exits: `todo` (back to the ready queue),
 * `backlog` (unqueue it again — the domain gained the edge for this) and
 * `canceled`. The two work-cycle exits the domain also allows (`in_progress`,
 * `in_review`) stay with the loop: they are the unblock and the review-time
 * repair, not a person's acts. Leaving `blocked` asks for no reason, so none of
 * the three needs a prompt beyond the shared cancel confirmation.
 */
export const UI_TRANSITIONS = Object.freeze({
  backlog: Object.freeze([STATUS.TODO, STATUS.CANCELED]),
  todo: Object.freeze([STATUS.BACKLOG, STATUS.CANCELED]),
  // TP-0125 — `in_review`/`done` are absent on purpose: only `taskctl` delivers.
  in_progress: Object.freeze([STATUS.CANCELED, STATUS.TODO, STATUS.BACKLOG]),
  awaiting: Object.freeze([]),
  in_review: Object.freeze([STATUS.DONE, STATUS.IN_PROGRESS, STATUS.CANCELED]),
  // TP-0127 — a blocked card gets the three person-facing exits: back to the
  // queue, release without blocking, abandon. `in_progress`/`in_review` stay
  // CLI/loop moves (the unblock and the review-time repair), exactly as the
  // work-cycle targets are withheld from a `todo` card.
  blocked: Object.freeze([STATUS.TODO, STATUS.BACKLOG, STATUS.CANCELED]),
  done: Object.freeze([]),
  canceled: Object.freeze([]),
});

/**
 * The statuses a human-facing control may offer from `status`, in menu order.
 * @param {string|undefined|null} status
 * @returns {readonly string[]}
 */
export function allowedTargets(status) {
  return UI_TRANSITIONS[status] ?? Object.freeze([]);
}

/** @type {Record<string, any>} */
export const board = reactive({
  projects: [],
  /** id → `order_debug` entry (score/rank) from `/projects?order_debug=1`. */
  orderDebug: {},
  currentProjectId: null,
  /**
   * The cards the board has read so far: the union of the seven columns' loaded
   * pages, in the order the pages landed. Each column has its own cursor
   * (`columnPages`), so this array grows one column at a time as the reader
   * scrolls. It is not the project: a card beyond a column's loaded pages is
   * simply not here yet.
   */
  tasks: [],
  /**
   * The **filtered** set's true size — the sum of the seven columns' server
   * totals. With a status filter some columns are empty and contribute 0, so
   * this is also the filtered total.
   */
  taskTotal: 0,
  /**
   * The non-terminal cards of the **current project**, read in full (up to
   * `ACTIVE_READ_LIMIT`) for the consumers that must stay project-scoped: the
   * sidebar's presence busy-set, the create-dialog rosters and the feed's task
   * anchor. (The inbox desk has its own board-wide reading, `inboxTasks`
   * below — TP-0661.) `activeLoaded` is whether this read has landed.
   */
  activeTasks: [],
  activeTotal: 0,
  activeLoaded: false,
  activeLoading: false,
  /** The active read hit its cap (or failed) — its consumers may miss cards. */
  activeIncomplete: false,
  /**
   * TP-0661 — the **board-wide** non-terminal reading the inbox desk (the
   * waiting view, its duty board and rail, the nav pill and the sidebar's
   * waiting badges) derives from: one read **without** `project_id`, so it is
   * nobody's project reading and no project switch withdraws it. The per-
   * project `activeTasks` above stays for its own consumers (presence, the
   * create-dialog rosters, the feed anchor), which must not gain other
   * projects' cards.
   */
  inboxTasks: [],
  inboxTotal: 0,
  inboxLoaded: false,
  inboxLoading: false,
  /** The inbox read hit its cap (or failed) — the desk may be missing cards. */
  inboxIncomplete: false,
  /**
   * The project+filter key the loaded column pages describe. A view re-entry
   * compares it with `boardFilterKey()` so only a stale reading is re-fetched.
   */
  readKey: "",
  // One actor list since 0019 (the `assignees`/`reporters` tables merged into
  // `actors`). Kept under the name the components already read; it now holds
  // every actor, not only assignees.
  assignees: [],
  labels: [],
  loading: false,
  /**
   * Has a task read for the **current** project landed? `loading` says a read is
   * in flight; this says one has finished, which is the only thing that lets the
   * board view claim its `empty` state (see `boardEmpty`). Cleared when the
   * project changes, so one project's reading never describes another.
   */
  loaded: false,
  error: null,
  revision: 0,
  connection: "closed",
  filters: { search: "", assignee: "all", priority: "all", status: "all", kind: "all", label: "all", stall: "all" },
  selectedRef: null,
  drawerState: "closed",
  detail: null,
  /**
   * A **one-shot** landing intent for the drawer (`{ ref, tab, focus }`).
   *
   * The drawer picks its tab from the card's status, which is all it can know on
   * its own. A caller that knows more — the waiting queue, whose row's
   * `reasonKind` says whether the reader is answering a question or judging a
   * delivery, or an Activity row, which names the comment or report it came from
   * — writes the tab (and, when it has one, the entry) here instead, and the
   * drawer consumes it once when it opens (`consumeDetailIntent`). Opening
   * without an intent clears it, so a stale landing can never outlive the open
   * that asked for it.
   *
   * `focus` is `{ kind: "comment", id }` or `{ kind: "report", id, round }`;
   * the named entry may not be in the history the drawer has loaded, and that
   * is the drawer's call to make against what it actually holds.
   */
  detailIntent: null,
  conflict: null,
  /**
   * M1 — the 「等你回复」payload, per task id: the human comment that triggered
   * the entry (design §2.2). The list endpoint does not carry comments, so the
   * waiting view reads them; a card whose payload has not loaded yet renders
   * its summary line as absent rather than as an invented one.
   */
  waitingPayload: {},
  /**
   * How many waiting-payload reads are in flight. The 「等你回复」view's own read:
   * `waitingTasks` comes off the task list, but each row's `since` comes from its
   * triggering comment, so a queue whose comments are still being read is not yet
   * a queue — the view shows its skeleton until this reaches zero. A counter, not
   * a flag, because the watcher can start a second read before the first lands.
   */
  waitingPending: 0,
});

/* --------------------------------------------------------- column paging */

/**
 * One column's first page. The reader scrolls for the rest.
 *
 * **Measured bound** (live board copy, 2026-12-02, initial wire bytes including
 * the queue read): QuantTrader 853,781 → 211,817 B (976 tasks, 1 active),
 * TaskPanel 819,476 → 184,116 B (543 tasks, 2 active), QuantStrategy
 * 463,534 → 400,641 B (234 tasks, 27 active — the queue read is the residual).
 * The initial read is at most 700 column summaries plus the active set, where
 * the retired read was a 500-row page plus a possible active supplement.
 */
export const COLUMN_PAGE = 100;
/**
 * The active and inbox reads' cap. Both need every non-terminal card — the
 * per-project set for presence and rosters, the board-wide one for the inbox
 * desk — so this is a ceiling on those reads, never the board's display set; a
 * set this large is flagged (`activeIncomplete` / `inboxIncomplete`), never
 * silently cut.
 */
export const ACTIVE_READ_LIMIT = 5_000;

/**
 * Per-stage page state: where that column's cursor is, how many cards the
 * server says the filtered column holds, and whether a read is in flight.
 * The rows themselves live in `board.tasks`; this is the bookkeeping that lets
 * one column page without disturbing the others.
 *
 * @type {Record<string, {total: number, offset: number, loaded: boolean, loading: boolean, loadingMore: boolean, error: Error|null}>}
 */
export const columnPages = reactive(
  Object.fromEntries(
    COLUMN_STATUSES.map((status) => [
      status,
      { total: 0, offset: 0, loaded: false, loading: false, loadingMore: false, error: null },
    ]),
  ),
);

/* --------------------------------------------------------------- accessors */

/** Single reader for a project's lifecycle status (falls back to `archived_at` for older fixtures). */
export function projectStatusOf(project) {
  if (typeof project?.status === "string" && PROJECT_STATUSES.includes(project.status)) {
    return project.status;
  }
  return project?.archived_at ? PROJECT_STATUS.ARCHIVED : PROJECT_STATUS.ACTIVE;
}

/** Active + paused projects, in server order (`active` before `paused`). Shown in Sidebar, CreateTaskModal, WaitingView. */
export const visibleProjects = computed(() =>
  board.projects.filter((project) => projectStatusOf(project) !== PROJECT_STATUS.ARCHIVED),
);

/** Archived projects, in server order. Shown only in the TopBar project dropdown's bottom "Archived" group. */
export const archivedProjects = computed(() =>
  board.projects.filter((project) => projectStatusOf(project) === PROJECT_STATUS.ARCHIVED),
);

export const currentProject = computed(() => board.projects.find((p) => p.id === board.currentProjectId) ?? null);

/** Lifecycle status of the currently selected project, or `null` when none is selected. */
export const currentProjectStatus = computed(() =>
  currentProject.value ? projectStatusOf(currentProject.value) : null,
);

/** Whether tasks in the current project can be claimed (`active`, or no project loaded yet). */
export const currentProjectActive = computed(
  () => currentProjectStatus.value === null || currentProjectStatus.value === PROJECT_STATUS.ACTIVE,
);

/** id → project name, for a card's `data-project` scalar. */
const projectNames = computed(() => Object.fromEntries(board.projects.map((p) => [p.id, p.name])));

/**
 * The generic actor kinds name **no** platform — they say "an agent" / "a human",
 * not *which* agent. The dictionary's `platform` column is gone (0019): "which
 * agent" now belongs in `kind`, so an actor's platform is its kind — but only a
 * kind that actually names one. The generic kinds are skipped, which leaves the
 * platform badge absent exactly as it was while `platform` was never written; a
 * kind that carries a platform name fills it in.
 */

const platforms = computed(() =>
  Object.fromEntries(
    board.assignees
      // The kind is the platform when it names one; an agent written with only
      // the generic `agent` kind still gets a platform when its handle is one
      // (`platformForActor`). A human is never given one.
      .map((a) => [a.display_name, platformForActor(a.display_name, a.kind)])
      .filter(([, platform]) => platform !== null),
  ),
);

export function platformOf(name) {
  return platforms.value[name] ?? null;
}

export function projectNameOf(id) {
  return projectNames.value[id] ?? "";
}

export function priorityOf(task) {
  return PRIORITIES.includes(task?.priority) ? task.priority : "none";
}

/* ----------------------------------------------------------- filtered board */

/**
 * R11 ① — the chosen statuses, in board order.
 *
 * `all` (and the empty string) is the un-filtered resting value, so the clause is
 * skipped rather than special-cased. Any other value is the comma-joined
 * selection, **restated in menu order on the way out** — one set is always one
 * string however it was built, which is what the control's own attribute holds
 * (`design/fidelity-r11.md` §2.1, `design/fidelity-r13.md` §2.8).
 *
 * @returns {string[]}
 */
export function statusFilterValues() {
  const raw = board.filters.status || "all";
  if (raw === "all") return [];
  const chosen = String(raw).split(",");
  return STATUS_FILTER_KEYS.filter((key) => chosen.includes(key));
}

/**
 * R11 ① — the single writer of the status condition. `[]` writes `all` (the
 * un-filtered state, the same thing a press on the menu's `all` row means).
 *
 * @param {readonly string[]} values
 */
export function writeStatusFilter(values) {
  const chosen = STATUS_FILTER_KEYS.filter((key) => values.includes(key));
  board.filters.status = chosen.length ? chosen.join(",") : "all";
}

/** The assignee control's current value, with `""`/`null` read as `all`. */
export function assigneeFilterValue() {
  const value = board.filters.assignee;
  return value == null || value === "" ? "all" : String(value);
}

/**
 * R13 — write the assignee condition. Apart from the four static values this
 * accepts a **given name** (the roster's own names), which is what makes a
 * roster press a narrowing and nothing more (`design/fidelity-r13.md` §10.1
 * row 1 — the press writes the value the way the control's own row would).
 *
 * @param {string} value
 */
export function writeAssigneeFilter(value) {
  board.filters.assignee = value;
}

/** The priority control's current value, with `""`/`null` read as `all`. */
export function priorityFilterValue() {
  const value = board.filters.priority;
  return value == null || value === "" ? "all" : String(value);
}

/**
 * R15 ② — the priority control's single writer, the assignee one's twin: the
 * dropdown's row press and `resetFilters()` both go through here, so the value
 * attribute, the chosen row's `aria-current` and the trigger's copy are one
 * write (`design/fidelity-r15.md` §2.2).
 *
 * @param {string} value
 */
export function writePriorityFilter(value) {
  board.filters.priority = value;
}

/**
 * TP-0234 / TP-0261 — the Kind filter's closed value domain, in the control's
 * row order: All | Epic | Evolution | Task | Review.
 *
 * `all` and `task` are two different values: `task` is the default kind and a
 * real row. `review` is an ordinary fifth row since TP-0261 removed ADR 0014's
 * separate review switch — the resting `all` includes review cards.
 */
export const KIND_FILTER_VALUES = Object.freeze([
  "all",
  TASK_KIND.EPIC,
  TASK_KIND.EVOLUTION,
  TASK_KIND.TASK,
  TASK_KIND.REVIEW,
]);

/** The Kind control's current value, with anything unknown read as `all`. */
export function kindFilterValue() {
  const value = board.filters.kind;
  return KIND_FILTER_VALUES.includes(value) ? value : "all";
}

/**
 * The Kind control's single writer: the dropdown row press and Clear both go
 * through here, so the `-value` attribute, the row's `aria-pressed` and the
 * trigger's copy are one write.
 *
 * @param {string} value
 */
export function writeKindFilter(value) {
  board.filters.kind = KIND_FILTER_VALUES.includes(value) ? value : "all";
}

/**
 * TP-0823 — the stall quick-filter's closed domain: `all` (resting), `stalled`
 * (any card carrying `task.stall`), or `needs_human` (stalled cards requiring
 * human intervention).
 */
export const STALL_FILTER_VALUES = Object.freeze(["all", "stalled", "needs_human"]);

/** The stall filter's current value, with anything unknown read as `all`. */
export function stallFilterValue() {
  const value = board.filters.stall;
  return STALL_FILTER_VALUES.includes(value) ? value : "all";
}

/** Single writer for the stall quick-filter. @param {string} value */
export function writeStallFilter(value) {
  board.filters.stall = STALL_FILTER_VALUES.includes(value) ? value : "all";
}

/** Toggle the stalled quick-filter on/off from the FiltersBar pill. */
export function toggleStallFilter() {
  writeStallFilter(stallFilterValue() === "all" ? "stalled" : "all");
}

/**
 * The one reset behind **both** Clear buttons — the bar's (B04) and the
 * no-results block's (B12). Every field the bar can set goes back to its
 * resting value here, so a new filter cannot be cleared by one surface and left
 * standing by the other (TP-0235 round 2: the no-results Clear was the bar's
 * reset minus Kind, so a board filtered to a kind that matched nothing could
 * not be cleared). Surfaces add their own effects — the bar clears its two
 * search panels and raises the toast; this function states only the state.
 */
export function resetFilters() {
  board.filters.search = "";
  writeAssigneeFilter("all");
  writePriorityFilter("all");
  writeStatusFilter([]);
  writeKindFilter("all");
  board.filters.label = "all";
  writeStallFilter("all");
}

/** The bar's conditions, as `lib/task-query.js` names them. */
function filterFields() {
  return {
    search: board.filters.search,
    priority: priorityFilterValue(),
    label: board.filters.label,
    kind: kindFilterValue(),
    assignee: assigneeFilterValue(),
    me: ME,
  };
}

/**
 * The `/api/v1/tasks` filter the board sends, for the list view and the reload
 * key. `lib/task-query.js` is the one spelling of each condition.
 */
export function boardQuery() {
  return taskQuery({ statuses: statusFilterValues(), ...filterFields() });
}

/**
 * The board's reload key: the project and every filter `boardQuery()` turns
 * into a request — the search included, since the board's pages are cut
 * server-side. A filter change is therefore a new reading of the columns;
 * `Board.vue` debounces the reload so a keystroke is not a request.
 *
 * The list's key is the same value minus `q` (`stores/list.js#filterReloadKey`),
 * because the list's search already owns a debounce timer and a key that moved
 * per keystroke would reload beside it.
 *
 * @returns {string}
 */
export function boardFilterKey() {
  return JSON.stringify([
    board.currentProjectId ?? null,
    boardQuery(),
    board.filters.priority === "none",
  ]);
}

/**
 * One column's first-page filter, or `null` when the status filter excludes the
 * column (no request is issued and the column reads empty).
 *
 * `board=1` keeps each column's own order semantics: active cards by weight,
 * terminal cards by finish time. With one stage per request that is exactly the
 * order the old whole-board read gave each column.
 *
 * @param {string} status a stage from `COLUMN_STATUSES`
 * @returns {Record<string, string|number|string[]>|null}
 */
export function columnQuery(status) {
  const selected = statusFilterValues();
  if (selected.length > 0 && !selected.includes(status)) return null;
  // A display band for "no priority"; no stored card can carry it.
  if (board.filters.priority === "none") return null;
  return { ...taskQuery({ statuses: [status], ...filterFields() }), board: 1 };
}

/**
 * Does this card pass the Kind condition?
 *
 * The card's own `kind` decides; a row with no kind (or an unknown one) reads as
 * `task`, so older cards never vanish. `review` is one of the five values, so
 * the control can show review cards on their own or alongside every other kind.
 *
 * @param {{kind?: string}} task
 */
export function passesKind(task) {
  const value = kindFilterValue();
  return value === "all" || cardKind(task) === value;
}

/**
 * R13 — the given name the control states, or `null` when it holds one of the
 * four static values. This is the **one** reading that drives the named
 * `<option>`, so the control's row set can never contradict its value
 * (`design/fidelity-r13.md` §2.8; with the `x` withdrawn in §10.1 row 4 the
 * on-demand option is the whole of what the name adds to the control).
 */
export const namedAssignee = computed(() =>
  ASSIGNEE_STATIC_VALUES.includes(board.filters.assignee) ? null : board.filters.assignee,
);

function matchesSearch(task, needle) {
  if (needle === "") return true;
  const hay = [task.identifier, task.title, ...(task.labels ?? [])].join(" ").toLowerCase();
  return hay.includes(needle);
}

/**
 * The assignee narrowing, as **one** predicate: does this card pass the
 * sidebar's current name condition?
 *
 * The board view and both halves of the waiting queue read this one function, so
 * a roster press cannot mean three things (`lib/assignee-filter.js`): before R13
 * the third arm did not exist, and a name matched nothing and let every row
 * through (`design/fidelity-r13.md` §2.6). It is also the **only** filter the
 * queue applies (TP-0021) — a board-view filter never reaches it.
 *
 * @param {{assignee?: {display_name?: string, kind?: string}|null}} task
 */
function passesAssignee(task) {
  return actorMatches(assigneeFilterValue(), task?.assignee?.display_name ?? "", task?.assignee?.kind, ME);
}

/** Does this card pass the stall quick-filter? @param {object} task */
export function passesStall(task) {
  const value = stallFilterValue();
  if (value === "all") return true;
  if (!isStalled(task)) return false;
  return value === "needs_human" ? stallNeedsHuman(task.stall) : true;
}

/**
 * All currently stalled cards in the current project. Prefers the full
 * non-terminal `activeTasks` snapshot once loaded so stalled cards past page 1
 * are still counted and reachable; falls back to `board.tasks` before it lands
 * or in store unit tests.
 */
export const projectStalledTasks = computed(() => {
  const source = board.activeLoaded ? board.activeTasks : board.tasks;
  return source.filter((task) => isStalled(task));
});

/** Total stalled cards in the current project. */
export const stalledCount = computed(() => projectStalledTasks.value.length);

/** Stalled cards in the current project that require human intervention. */
export const stalledHumanCount = computed(
  () => projectStalledTasks.value.filter((task) => stallNeedsHuman(task.stall)).length,
);

/**
 * Shared client-side board filter predicate used by both `visibleTasks` and the
 * list view when client-only filters (such as `stall`) are active.
 *
 * @param {object} task
 */
export function matchesBoardFilters(task) {
  const { search, priority, label } = board.filters;
  const needle = search.trim().toLowerCase();
  const byStatus = statusFilterValues();
  if (!matchesSearch(task, needle)) return false;
  // One predicate for the board, the activity feed and the waiting queue
  // (`lib/assignee-filter.js`): an **unassigned** card is in neither the human
  // row nor the agent row, and since 0023 a kind is a platform — so `agent`
  // means "not the human", never "the literal string `agent`".
  if (!passesAssignee(task)) return false;
  if (priority !== "all" && priorityOf(task) !== priority) return false;
  /* R11 ① — multiple choice is **OR** (a card passes when it is in *any* chosen
   * status), and it is ANDed with the clauses above. The comparison is against
   * the card's own **stage** — the value `[data-card][data-status]` carries —
   * so the list shows the same cards the board's
   * `in_progress` / `in_review` columns show, M1's `awaiting` overlay included. */
  if (byStatus.length && !byStatus.includes(stageOf(task))) return false;
  if (!passesKind(task)) return false;
  if (label !== "all" && !(task.labels ?? []).some((l) => l.toLowerCase() === label.toLowerCase())) return false;
  if (!passesStall(task)) return false;
  return true;
}

/**
 * The cards the board shows: the loaded pages narrowed by the bar's conditions.
 * There is no second, hidden dimension — the Kind control's `all` is every
 * loaded card, review cards included (TP-0261). The server applies the same
 * conditions when it cuts each page; this client pass is what makes a filter
 * press take effect before the re-read lands. When the stall filter is active,
 * reads from the full non-terminal `activeTasks` snapshot once loaded so
 * stalled cards past page 1 surface immediately.
 */
export const visibleTasks = computed(() => {
  const source = stallFilterValue() !== "all" && board.activeLoaded ? board.activeTasks : board.tasks;
  return source.filter(matchesBoardFilters);
});

export const columns = computed(() => {
  const stallFiltered = stallFilterValue() !== "all";
  return COLUMN_STATUSES.map((status) => {
    // Bucketed by **stage**, so an `awaiting` card is listed under
    // `in_progress` — it never left its column (design §3.1/§8-08).
    const tasks = visibleTasks.value.filter((task) => stageOf(task) === status);
    const page = columnPages[status];
    // When client-filtering by stall, the column total is the matched subset.
    // Otherwise a store test (or an older server) may hand the board rows
    // without totals: the loaded page is then the honest count, never a smaller 0.
    const total = stallFiltered ? tasks.length : Math.max(page.total, tasks.length);
    return {
      status,
      tasks,
      total,
      loaded: page.loaded,
      loadingMore: page.loadingMore,
      /** Is there another page for this column? */
      hasMore: !stallFiltered && page.loaded && page.offset < total,
      error: page.error,
    };
  });
});

/** The cards the board is holding (the loaded pages). */
export const totalVisible = computed(() => visibleTasks.value.length);

/**
 * The filtered set's true size across the seven columns — what the count stamp
 * and the progress bars read. `totalVisible` is how many of them are loaded.
 */
export const totalMatching = computed(() => columns.value.reduce((sum, column) => sum + column.total, 0));

/**
 * R10 ① / T-20261013-160505 — whether the board view is in its `empty` state,
 * and the one word a visible count cannot supply on its own: *has the board been
 * read yet?* `visibleTasks` projects whatever is in hand, so before the current
 * project's first read lands every board looks bare — and the view answered that
 * with the board-level no-results block ("No tasks match your filters" over a
 * Clear-filters button) on **every cold paint**, until the cards arrived.
 *
 * The design's own resting document settles which reading is the right one: it
 * ships `data-board-state="data"` with the no-results block `hidden`
 * (`design/prototype/index.html`, R10 ①) and only ever says `empty` from
 * `applyFilters()`, i.e. *after* it has read the cards. `empty` is a finding about
 * a board, never a statement made before there is one — so this reads the count
 * through `board.loaded`. A **failed** read is not a reading either (the B17
 * banner carries it and `loaded` stays false), and the list's own no-rows block
 * has gated on the same idea since M1 (`!board.loading`, `ListView.vue`).
 */
export const boardEmpty = computed(() => board.loaded && totalVisible.value === 0);

/**
 * Is the current project's task read still in flight? This is the single signal
 * every view skeleton reads (`Board` / `List` / `Activity` / `Waiting`), and its
 * whole meaning is the pair: a read is running **and** its reading has not landed.
 *
 * `board.loaded` is what makes that distinction: the list re-reads the same
 * project every time its view is entered, and the live stream re-reads it on a
 * project-level event — neither is a reason to replace the cards on screen with
 * placeholders. A project switch (`selectProject`) is: it withdraws `loaded` and
 * clears `tasks` before the request leaves, so the previous project's cards can
 * never paint under the new project's name.
 */
export const projectLoading = computed(() => board.loading && !board.loaded);

/**
 * The cards the 「等你处理」desk shows, and the number its nav pill prints.
 *
 * One predicate for both (design §8-05): the view and the count read the same
 * derivation, so they cannot disagree.
 *
 * Two rungs feed it: an `awaiting` card (the question overlay) and a `blocked`
 * card whose reason is `decision` (the loop's hold). A blocked decision keeps
 * the card in the queue until a human moves it — the comment alone does not
 * resume a blocked card.
 *
 * Derived from the **inbox reading** (`board.inboxTasks`) — the board-wide
 * non-terminal read (TP-0661), not the column pages and not the current
 * project's active read: the desk answers "what waits on me" across the whole
 * board, and a queue that can hide the overdue item because it sits in another
 * project is not a queue. Before the read lands the desk is simply empty; the
 * view's loading window covers the wait.
 *
 * **No narrowing at all.** The board's status / priority / label / search
 * filters never reached the queue (TP-0021), and since TP-0661 neither does the
 * sidebar's assignee condition: the desk's subject is the human, its rows are
 * what waits on *them*, and a project-local name silently hiding a
 * cross-project owed card would be §30.6's invisible-narrowing failure at board
 * scale. The desk's own tabs are the one appearance filter it carries, and
 * those are visible on the desk itself.
 */
export const waitingTasks = computed(() =>
  board.inboxTasks.filter((task) => isAwaiting(task) || isBlockedDecision(task)),
);

/**
 * The cards whose **delivery** waits on this human: an `in_review` card whose
 * own `acceptance_mode` is `human` **and** whose server-derived
 * `acceptance_ready` is true.
 *
 * Read from the **inbox reading** like the question half, and narrowed by
 * nothing (TP-0661). The readiness itself is the board's:
 * `core/commands/acceptance.mjs#acceptanceReady` derives it from the close
 * gates, so this list cannot offer an act the server would refuse. The live
 * stream keeps the original's field honest by re-reading the inbox when its
 * review card or a child changes (`handleActivity`).
 */
export const acceptanceTasks = computed(() => acceptanceWaitingTasks(board.inboxTasks));

/** The nav pill: the desk's whole count — questions plus acceptances, board-wide. */
export const waitingCount = computed(() => waitingTasks.value.length + acceptanceTasks.value.length);

/**
 * Per-project waiting count derived from the desk's own two halves, so the
 * sidebar's brand badge, the rail badge, the nav pill and the rows read one
 * derivation and cannot disagree (TP-0661).
 */
export const waitingByProject = computed(() =>
  waitingCountsByProject([...waitingTasks.value, ...acceptanceTasks.value]),
);

/**
 * Load the payload comment for every awaiting card of the current project.
 *
 * Read-only and idempotent: a card whose payload is already known is skipped,
 * so a re-entrant call (the view is re-entered, the board re-syncs) does not
 * re-fetch. A failure leaves that card's payload absent — never a fabricated
 * summary — and is swallowed per card, because one unreadable comment must not
 * blank the whole view.
 */
const waitingInflight = new Set();
const waitingGen = new Map();
let waitingDirty = false;

/**
 * Drop a card's cached payload after an event that can change its question.
 * A read that is already in flight is told to re-run rather than being allowed
 * to write the pre-event answer.
 */
function invalidateWaitingPayload(taskId) {
  waitingGen.set(taskId, (waitingGen.get(taskId) ?? 0) + 1);
  if (Object.hasOwn(board.waitingPayload, taskId)) {
    const next = { ...board.waitingPayload };
    delete next[taskId];
    board.waitingPayload = next;
  }
  if (waitingInflight.has(taskId)) waitingDirty = true;
  else void loadWaitingPayloads();
}

export async function loadWaitingPayloads() {
  const pending = waitingTasks.value.filter(
    (task) => board.waitingPayload[task.id] === undefined && !waitingInflight.has(task.id),
  );
  if (pending.length === 0) return;
  // This read is the queue's own: a row's `since` (and therefore the oldest-first
  // order) is unknown until its comment arrives, so the view shows its skeleton
  // while this is above zero. A counter because the awaiting set can change again
  // before the first fan-out lands.
  board.waitingPending += 1;
  try {
    await Promise.all(
      pending.map(async (task) => {
        // The generation at read time: an event that invalidates the payload
        // while this request is in flight makes its answer history.
        const generation = waitingGen.get(task.id) ?? 0;
        waitingInflight.add(task.id);
        try {
          const data = await api.taskComments(task.identifier, { limit: 50 });
          const comments = data.comments ?? [];
          // 0034 — the payload is the newest **question**, falling back to the
          // newest human comment for a card that predates the kind (the M1 rule).
          // The selector is the domain's `payloadOf`, mirrored in lib/.
          const payload = payloadCommentOf(comments);
          if ((waitingGen.get(task.id) ?? 0) === generation) {
            board.waitingPayload = { ...board.waitingPayload, [task.id]: payload };
          } else {
            waitingDirty = true;
          }
        } catch {
          if ((waitingGen.get(task.id) ?? 0) === generation) {
            board.waitingPayload = { ...board.waitingPayload, [task.id]: null };
          } else {
            waitingDirty = true;
          }
        } finally {
          waitingInflight.delete(task.id);
        }
      }),
    );
  } finally {
    board.waitingPending = Math.max(0, board.waitingPending - 1);
    if (waitingDirty) {
      waitingDirty = false;
      void loadWaitingPayloads();
    }
  }
}

export const activeFilterCount = computed(() => {
  const { search, assignee, priority, status, kind, label } = board.filters;
  return [
    search.trim() !== "",
    assignee !== "all",
    priority !== "all",
    status !== "all",
    kind !== "all",
    label !== "all",
    stallFilterValue() !== "all",
  ].filter(Boolean).length;
});

/** The label roster, read off the dictionary plus what the cards already carry. */
export const labelRoster = computed(() => {
  const byNorm = new Map();
  for (const entry of board.labels) if (!byNorm.has(entry.norm)) byNorm.set(entry.norm, entry.display_name);
  for (const task of board.tasks) {
    for (const name of task.labels ?? []) {
      const norm = name.trim().toLowerCase();
      if (!byNorm.has(norm)) byNorm.set(norm, name.trim());
    }
  }
  return [...byNorm.values()];
});

export const assigneeRoster = computed(() => board.assignees.map((a) => a.display_name));
export const reporterRoster = computed(() => {
  // One actor list now serves both rosters (0019): a reporter is an actor like
  // any other. The task reporter names are still folded in, so a name a card
  // carries but the dictionary has not (yet) returned still appears.
  const names = new Set(board.assignees.map((r) => r.display_name));
  for (const task of board.tasks) if (task.reporter?.display_name) names.add(task.reporter.display_name);
  return [...names];
});

/**
 * The identifier+title roster for parent / depends-on (B24).
 *
 * `id` rides along beside the identifier it is the roster key: the drawer's
 * candidate filter below compares against the board's own task ids, and reading
 * them off the roster is what lets that filter be one expression rather than a
 * second lookup into `board.tasks`.
 *
 * The loaded pages come first (live status wins); the non-terminal queue read
 * supplies the rest, so an active card beyond a column's page can still be
 * chosen without scrolling that column. Terminal cards beyond the pages are
 * not offered until their page is read — the residual bound of a paged board.
 */
export const taskRoster = computed(() =>
  mergeById(board.tasks, board.activeTasks).map((task) => ({
    id: task.id,
    name: task.identifier,
    identifier: task.identifier,
    title: task.title,
    keys: [task.identifier, task.title],
  })),
);

/**
 * The drawer's prerequisite candidates: the card roster **minus the open card
 * itself and its own parent chain** (both directions) — the two halves of the
 * set the board refuses.
 *
 * The board refuses a prerequisite two ways, and the picker mirrors both:
 *
 *   * an edge joining an ancestor and a descendant — `0019_block_chain.sql` and
 *     `domain/relation.mjs#assertBlockEdgeAllowed` refuse it with
 *     `RELATION_CYCLE`, because such a card can never be offered to the poll
 *     again. That half arrives as `parent_chain` (T-20261015-104813).
 *   * the card itself — `domain/relation.mjs#normalizeRelation` refuses a
 *     self-edge, from the drawer's own write path, with `SELF_REFERENCE`. A card
 *     is *not* on its own parent chain (that set is the ancestor/descendant half
 *     only), so this half has to be subtracted here or not at all
 *     (T-20261015-132952).
 *
 * The board is the guarantee; the picker's job is not to *offer* what the board
 * will refuse, since a refusal here is a dead end the reader cannot resolve from
 * the drawer. The two different codes are why this is one exclusion expressed
 * over two sources rather than a wider `parent_chain`.
 *
 * The chain half is the board's, not the browser's: `parent_chain` comes off the
 * card's own relations read (`GET /tasks/:ref/relations`), computed by the walks
 * the guard uses. The self half is the identity the drawer is already open on,
 * not a rule the browser re-implements. With neither to subtract (no open card,
 * no chain read) the roster is offered whole, exactly as it was before.
 *
 * The cross-project half of the same rule needs nothing here: the roster is
 * already one project's cards.
 *
 * @returns {{id: string, name: string, identifier: string, title: string}[]}
 */
export const dependsCandidates = computed(() => {
  const self = board.detail?.task?.id;
  const chain = board.detail?.relations?.parent_chain ?? [];
  if (self === undefined && chain.length === 0) return taskRoster.value;
  const excluded = new Set(chain);
  if (self !== undefined) excluded.add(self);
  return taskRoster.value.filter((entry) => !excluded.has(entry.id));
});

/* -------------------------------------------------------------- mutations */

/** Move one column's badge/total by `delta`, never below zero. */
function adjustColumnTotal(status, delta) {
  const page = columnPages[status];
  // Before the first page lands the loaded rows are the count (`columns`
  // takes their max), and a column the current filter excludes holds nothing.
  if (page === undefined || !page.loaded || columnQuery(status) === null) return;
  page.total = Math.max(0, page.total + delta);
}

function replaceInboxTask(task) {
  if (!task?.id) return;
  const terminal =
    task.status === STATUS.DONE || task.status === STATUS.CANCELED || Boolean(task.archived_at);
  const index = board.inboxTasks.findIndex((item) => item.id === task.id);
  if (terminal) {
    if (index !== -1) board.inboxTasks = board.inboxTasks.filter((item) => item.id !== task.id);
  } else if (index !== -1) {
    board.inboxTasks = board.inboxTasks.map((item) => (item.id === task.id ? task : item));
  } else if (board.inboxLoaded) {
    board.inboxTasks = [task, ...board.inboxTasks];
  }
}

function replaceTask(task) {
  // TP-0661 — the inbox desk is board-wide and the drawer may have a card from
  // another project open (entered from `/waiting`), so both follow the card
  // before the project-local guard stops foreign cards from entering `board.tasks`.
  replaceInboxTask(task);
  if (board.detail?.task?.id === task.id) board.detail = { ...board.detail, task };
  // A card that names another project does not belong in this list. The live
  // stream can deliver a `task_updated` for the project the reader just left
  // (and a switch empties the list before its own read lands), so an unguarded
  // insert would prepend a foreign card into the new project's board.
  if (task?.project_id !== undefined && task.project_id !== board.currentProjectId) return;
  const index = board.tasks.findIndex((item) => item.id === task.id);
  if (index === -1) {
    board.tasks = [task, ...board.tasks];
    // A card the stream introduced is one the columns' totals did not count.
    adjustColumnTotal(stageOf(task), 1);
  } else {
    const previous = board.tasks[index];
    board.tasks = board.tasks.map((item) => (item.id === task.id ? task : item));
    if (stageOf(previous) !== stageOf(task)) {
      adjustColumnTotal(stageOf(previous), -1);
      adjustColumnTotal(stageOf(task), 1);
    }
  }
}

/** Drop a card that left the board (archived, or a project that vanished). */
function removeTaskLocal(id) {
  if (board.inboxTasks.some((item) => item.id === id)) {
    board.inboxTasks = board.inboxTasks.filter((item) => item.id !== id);
  }
  const existing = board.tasks.find((item) => item.id === id);
  if (existing === undefined) return;
  board.tasks = board.tasks.filter((item) => item.id !== id);
  adjustColumnTotal(stageOf(existing), -1);
}

function patchTaskLocal(id, patch) {
  if (board.inboxTasks.some((item) => item.id === id)) {
    board.inboxTasks = board.inboxTasks.map((item) => (item.id === id ? { ...item, ...patch } : item));
  }
  const existing = board.tasks.find((item) => item.id === id);
  if (existing !== undefined && patch.status !== undefined && patch.status !== existing.status) {
    adjustColumnTotal(stageOf(existing), -1);
    adjustColumnTotal(stageOf({ status: patch.status }), 1);
  }
  board.tasks = board.tasks.map((item) => (item.id === id ? { ...item, ...patch } : item));
  if (board.detail?.task?.id === id) board.detail = { ...board.detail, task: { ...board.detail.task, ...patch } };
}

/* ------------------------------------------------------------------ loads */

/** Monotonic token for project-list reads so stale responses cannot overwrite fresher writes. */
let projectsLoadSeq = 0;

export async function loadProjects() {
  // TP-0852 — load all three lifecycle tiers (`active`, `paused`, `archived`) in
  // the server's three-tier order so archived projects remain browsable from the
  // TopBar dropdown and card detail/project labels resolve cleanly. Consumers
  // read `visibleProjects` (Sidebar, CreateTaskModal, WaitingView) or
  // `archivedProjects` (TopBar dropdown bottom group).
  const seq = ++projectsLoadSeq;
  const data = await api.projects({ order_debug: 1, include_archived: 1 });
  if (seq !== projectsLoadSeq) return;
  board.projects = data.projects ?? [];
  board.orderDebug = Object.fromEntries((data.order_debug ?? []).map((entry) => [entry.id, entry]));
  if (!board.projects.some((p) => p.id === board.currentProjectId)) {
    const next =
      board.projects.find((p) => projectStatusOf(p) === PROJECT_STATUS.ACTIVE)?.id ??
      board.projects.find((p) => projectStatusOf(p) === PROJECT_STATUS.PAUSED)?.id ??
      board.projects[0]?.id ??
      null;
    if (next !== board.currentProjectId) {
      // A project that vanished (removed by another writer, delivered by the live
      // stream) is a switch like any other: withdraw the reading and the cards, so
      // the view holds its skeleton until the adopted project's own read lands
      // rather than painting the gone project's data under the new name.
      board.currentProjectId = next;
      board.loaded = false;
      board.tasks = [];
      resetColumns();
      resetActive();
    }
  }
}

/**
 * Update a project's lifecycle status (`active` | `paused` | `archived`) and
 * refresh the server-ordered project list so tier ordering updates immediately.
 *
 * @param {string} projectId
 * @param {string} nextStatus
 */
export async function updateProjectStatus(projectId, nextStatus) {
  if (!projectId || !PROJECT_STATUSES.includes(nextStatus)) return null;
  try {
    const data = await api.updateProject(projectId, { status: nextStatus });
    const updated = data?.project ?? null;
    if (updated) {
      // Invalidate any earlier in-flight `loadProjects()` so a pre-PATCH read
      // cannot land late and flicker the project back to its previous status.
      projectsLoadSeq += 1;
      board.projects = board.projects.map((p) => (p.id === updated.id ? { ...p, ...updated } : p));
    }
    await loadProjects().catch(() => {});
    const name = updated?.name ?? board.projects.find((p) => p.id === projectId)?.name ?? projectId;
    pushToast(
      t("toast.projectStatusUpdated", name, t(`project.status.${nextStatus}`)),
      "success",
    );
    return updated;
  } catch (err) {
    pushToast(t("toast.projectStatusFailed"), "danger");
    throw err;
  }
}

export async function loadRosters() {
  const [actors, labels] = await Promise.all([
    api.actors({ limit: 200 }),
    api.labels({ limit: 200 }),
  ]);
  board.assignees = actors.entries ?? [];
  board.labels = labels.labels ?? [];
}

/**
 * Which task read owns the board. Two can overlap (a view entry and a project
 * switch, two quick project presses, the live stream and either), and only the
 * newest may commit: an older response that lands last must not repaint the list
 * with a project the reader has already left, nor clear the `loading` flag of a
 * read still in flight.
 */
let loadToken = 0;
/** Per-task live-refresh sequence: only the newest response may write. */
const taskRefreshSeq = new Map();
const taskRefreshTimers = new Map();

/** One project's column bookkeeping never describes another (or a cleared board). */
function resetColumns() {
  for (const status of COLUMN_STATUSES) {
    Object.assign(columnPages[status], {
      total: 0,
      offset: 0,
      loaded: false,
      loading: false,
      loadingMore: false,
      error: null,
    });
  }
  board.taskTotal = 0;
}

/** The active reading is one project's too; a switch invalidates it. */
let activeToken = 0;
let activeProjectId = null;

function resetActive() {
  activeToken += 1;
  activeProjectId = null;
  board.activeTasks = [];
  board.activeTotal = 0;
  board.activeLoaded = false;
  board.activeLoading = false;
  board.activeIncomplete = false;
}

/**
 * Read the current project's non-terminal set in full (presence, the create-
 * dialog rosters, the feed's task anchor).
 *
 * The board's columns page, so a card beyond a column's first page still counts.
 * This read is deliberately separate from `loadTasks` (a filter change re-reads
 * the columns, never this one) and from the inbox desk's board-wide reading
 * (`loadInboxTasks`, TP-0661) — the desk is nobody's project reading, and these
 * consumers must not gain other projects' cards.
 *
 * A failed read keeps `activeLoaded` false and the next board load retries; a
 * cap overrun sets `activeIncomplete`, which the shell's banner states rather
 * than hiding.
 */
export async function loadActiveTasks() {
  const projectId = board.currentProjectId;
  if (!projectId) {
    resetActive();
    return;
  }
  // One read at a time: a burst of events or a board reload must not stack them.
  if (board.activeLoading) return;
  const token = ++activeToken;
  activeProjectId = projectId;
  board.activeLoading = true;
  try {
    const data = await api.tasks({
      project_id: projectId,
      include_archived: 0,
      status: NON_TERMINAL_STATUSES,
      limit: ACTIVE_READ_LIMIT,
    });
    if (token !== activeToken || board.currentProjectId !== projectId) return;
    const rows = data.tasks ?? [];
    board.activeTasks = rows;
    board.activeTotal = Number.isInteger(data.total)
      ? data.total
      : Number.isInteger(data.active_total)
        ? data.active_total
        : rows.length;
    board.activeIncomplete = Number.isInteger(data.total) ? data.total > rows.length : false;
    board.activeLoaded = true;
  } catch {
    // The column reading is still valid; the banner says the queue may be
    // incomplete, and the next load retries this one read.
    if (token === activeToken && board.currentProjectId === projectId) {
      board.activeIncomplete = true;
    }
  } finally {
    if (token === activeToken) board.activeLoading = false;
  }
}

let inboxToken = 0;

/**
 * Read the **whole board's** non-terminal set for the inbox desk (TP-0661).
 *
 * The waiting view's own reading: the same non-terminal scope the per-project
 * active read takes, asked **without** `project_id` (`active=1` — the route's
 * whole-board form, `routes/tasks.mjs`). One read serves the desk's rows, its
 * duty board and rail, the nav pill and the sidebar's per-project waiting
 * badges, so all of them read one answer.
 *
 * A project switch neither resets nor re-keys it — the desk is nobody's project
 * reading — so it fires once at boot (with the first board load) and again on
 * every event burst; a failed or capped read is stated (`inboxIncomplete`) and
 * the next burst retries it. One read at a time, like the active read.
 */
export async function loadInboxTasks() {
  if (board.inboxLoading) return;
  const token = ++inboxToken;
  board.inboxLoading = true;
  try {
    const data = await api.tasks({
      active: 1,
      include_archived: 0,
      limit: ACTIVE_READ_LIMIT,
    });
    if (token !== inboxToken) return;
    const rows = data.tasks ?? [];
    board.inboxTasks = rows;
    board.inboxTotal = Number.isInteger(data.total)
      ? data.total
      : Number.isInteger(data.active_total)
        ? data.active_total
        : rows.length;
    board.inboxIncomplete = Number.isInteger(data.total) ? data.total > rows.length : false;
    board.inboxLoaded = true;
  } catch {
    // The desk keeps its previous reading; the banner says it may be
    // incomplete, and the next burst retries this one read.
    if (token === inboxToken) board.inboxIncomplete = true;
  } finally {
    if (token === inboxToken) board.inboxLoading = false;
  }
}

/**
 * Read one column's first page.
 *
 * A status filter that excludes the column answers empty without a request; a
 * `priority=none` band does the same for every column (`columnQuery` returns
 * null). The page lands through `mergeById`, so a row the live stream inserted
 * first is replaced rather than duplicated.
 *
 * A filter re-read **merges** rather than replaces: the cards already read stay
 * in `board.tasks`, and the client-side filter (`visibleTasks`) is what decides
 * whether each one is shown under the new conditions. That is why a filter
 * press takes effect on the cards in hand instantly, while the server read
 * supplies the new totals and the rows beyond the loaded pages.
 *
 * @param {string} status @param {string} projectId @param {number} token
 */
async function loadColumnPage(status, projectId, token) {
  const page = columnPages[status];
  const query = columnQuery(status);
  Object.assign(page, { loading: true, loadingMore: false, error: null });
  if (query === null) {
    Object.assign(page, { total: 0, offset: 0, loaded: true, loading: false });
    return;
  }
  try {
    const data = await api.tasks({ project_id: projectId, limit: COLUMN_PAGE, offset: 0, ...query });
    if (token !== loadToken || board.currentProjectId !== projectId) return;
    const rows = data.tasks ?? [];
    board.tasks = mergeById(board.tasks, rows);
    page.total = Number.isInteger(data.total) ? data.total : rows.length;
    page.offset = rows.length;
    page.loaded = true;
  } catch (err) {
    if (token === loadToken && board.currentProjectId === projectId) page.error = err;
    throw err;
  } finally {
    if (token === loadToken && board.currentProjectId === projectId) page.loading = false;
  }
}

/**
 * Read the current project's board, one page per column (100 cards each).
 *
 * The seven first pages are requested in parallel and merged into
 * `board.tasks`; each column's cursor and true total live in `columnPages`.
 * `board.loaded` is set only after all seven settle, so the skeleton covers
 * every first page and a cold board never claims emptiness halfway through.
 *
 * The non-terminal active read (`loadActiveTasks`) starts once per project, not
 * once per filter: it is not a function of the board's filters. The inbox desk's
 * board-wide read (`loadInboxTasks`, TP-0661) fires here once at boot; the event
 * burst re-reads it.
 *
 * `keep` is a filter re-read: the cards stay on screen and each column's new
 * page merges into them, so the client-side filter applies the new conditions
 * at once and no skeleton flashes for a seven-request read. The pages supply
 * the new totals and the rows beyond what was already loaded. A project switch
 * (the default) withdraws the old reading first, because those cards belong to
 * another project.
 *
 * @param {{keep?: boolean}} [options]
 */
export async function loadTasks({ keep = false } = {}) {
  const projectId = board.currentProjectId;
  // The key the pages are actually fetched for. Reading it after the await
  // would let a filter change made while the read was in flight be recorded as
  // "already loaded" — and the next board entry would not re-read.
  const requestedKey = boardFilterKey();
  const token = ++loadToken;
  // A stale reading is not worth keeping: `keep` only applies to the *current*
  // project's cards, never another project's.
  const replace = keep && board.loaded;
  if (!replace) {
    resetColumns();
    board.tasks = [];
    board.loaded = false;
  }
  board.error = null;
  if (!projectId) {
    board.loading = false;
    board.readKey = requestedKey;
    resetActive();
    return;
  }

  board.loading = true;
  try {
    await Promise.all(COLUMN_STATUSES.map((status) => loadColumnPage(status, projectId, token)));
    if (token !== loadToken || board.currentProjectId !== projectId) return;
    // The read landed, so the board may now say what it read — including "nothing"
    // (see `boardEmpty`). A throw skips this on purpose: a failed read is not a
    // reading, and the shell's error surface carries it instead.
    board.loaded = true;
    board.readKey = requestedKey;
    board.error = null;
    if (!board.activeLoading && (activeProjectId !== projectId || !board.activeLoaded)) {
      void loadActiveTasks();
    }
    // TP-0661 — the inbox desk reads the whole board once; this trigger is the
    // boot path (the burst re-reads it on every event). Its own guard makes a
    // re-entry (a project switch, a filter re-read) a no-op while loaded.
    if (!board.inboxLoading && !board.inboxLoaded) {
      void loadInboxTasks();
    }
  } catch (err) {
    // The shell's B17 panel is the document's one load-failure surface; a failed
    // project switch must not leave an empty board with no explanation.
    if (token === loadToken && board.currentProjectId === projectId) board.error = err;
    throw err;
  } finally {
    // A partial re-read still knows each column's best count: the new page
    // where it landed, the previous one where it failed.
    if (token === loadToken && board.currentProjectId === projectId) {
      board.taskTotal = COLUMN_STATUSES.reduce((sum, status) => sum + columnPages[status].total, 0);
    }
    if (token === loadToken) board.loading = false;
  }
}

/**
 * Read the next page of **one** column and append it. The other six columns are
 * untouched, which is the whole point of the split: a scroll in `done` must not
 * re-read `todo`.
 *
 * The cursor advances by the rows the server **returned**, not by the deduped
 * display length (a weight order can drift between requests). An empty page at
 * a total that claims more is read as the end, so the sentinel cannot loop.
 *
 * @param {string} status a stage from `COLUMN_STATUSES`
 * @returns {Promise<void>}
 */
export async function loadMoreColumn(status) {
  const page = columnPages[status];
  if (page === undefined || !page.loaded || page.loading || page.loadingMore) return;
  const projectId = board.currentProjectId;
  const query = columnQuery(status);
  if (!projectId || query === null) return;
  // The cursor belongs to the reading that produced it. A filter change starts
  // a new reading; a scroll that arrives before its debounce would pair the new
  // query with the old offset — wait for the re-read to re-key the column.
  if (board.readKey !== boardFilterKey()) return;
  const total = Math.max(page.total, loadedCountOf(status));
  if (page.offset >= total) return;

  const token = loadToken;
  page.loadingMore = true;
  page.error = null;
  try {
    const data = await api.tasks({
      project_id: projectId,
      limit: COLUMN_PAGE,
      offset: page.offset,
      ...query,
    });
    if (token !== loadToken || board.currentProjectId !== projectId) return;
    const rows = data.tasks ?? [];
    board.tasks = mergeById(board.tasks, rows);
    if (Number.isInteger(data.total)) page.total = data.total;
    page.offset += rows.length;
    // A server that claims more but returned nothing has reached its end.
    if (rows.length === 0) page.total = page.offset;
  } catch (err) {
    if (token === loadToken) page.error = err;
    throw err;
  } finally {
    if (token === loadToken) page.loadingMore = false;
  }
}

/** How many cards of `status` the board already holds. */
function loadedCountOf(status) {
  return board.tasks.filter((task) => stageOf(task) === status).length;
}

export async function refreshTask(taskId) {
  const seq = (taskRefreshSeq.get(taskId) ?? 0) + 1;
  taskRefreshSeq.set(taskId, seq);
  try {
    const drawerOnCard = board.detail?.task?.id === taskId;
    const row = drawerOnCard ? undefined : board.tasks.find((item) => item.id === taskId);
    // TP-0475 — the board row is the summary shape, so a closed drawer's event
    // is closed with the collection's batched identifier read: one small row,
    // never the card's five collections. The item read is for the drawer (which
    // needs the full task) and for a card the board has not loaded (a new card,
    // whose identifier is not known yet, so it cannot be batched).
    if (!drawerOnCard && row?.identifier) {
      const data = await api.tasks({
        identifier: [row.identifier],
        project_id: board.currentProjectId,
        limit: 1,
      });
      if (taskRefreshSeq.get(taskId) !== seq) return;
      const task = Array.isArray(data?.tasks) ? data.tasks[0] : undefined;
      // An archived card is hidden from the collection; its event is the signal
      // that it left the board.
      if (task === undefined) removeTaskLocal(taskId);
      else replaceTask(task);
      return;
    }
    const data = await api.task(
      taskId,
      drawerOnCard ? { comment_limit: DETAIL_COMMENT_LIMIT } : undefined,
    );
    // Two events can overlap; a slower earlier response must not regress a card
    // a newer one already replaced.
    if (taskRefreshSeq.get(taskId) !== seq) return;
    const task = data?.task;
    if (!task) return;
    if (task.archived_at) {
      removeTaskLocal(taskId);
      if (board.detail?.task?.id === taskId) closeDetail();
      return;
    }
    replaceTask(task);
    // The drawer's head is the same row. One event = one task read, applied to
    // both surfaces; `refreshDetail` no longer reads `task` itself.
    if (board.detail?.task?.id === taskId) board.detail = { ...board.detail, task };
  } catch {
    /* a task that vanished mid-flight is not worth a toast */
  }
}

/** 100 ms per card: a burst of field edits costs one read, not one per frame. */
function scheduleTaskRefresh(taskId) {
  if (taskRefreshTimers.has(taskId)) clearTimeout(taskRefreshTimers.get(taskId));
  taskRefreshTimers.set(
    taskId,
    setTimeout(() => {
      taskRefreshTimers.delete(taskId);
      void refreshTask(taskId);
    }, 100),
  );
}

/** Full (re)load of the board for the current project. */
export async function loadBoard() {
  board.loading = true;
  board.error = null;
  try {
    await loadProjects();
    await Promise.all([loadRosters(), loadTasks()]);
    board.revision = Math.max(board.revision, 0);
  } catch (err) {
    board.error = err;
    throw err;
  } finally {
    board.loading = false;
  }
}

export async function selectProject(projectId) {
  // A press on the project already in force is not a switch: re-reading it would
  // withdraw the reading and flash the skeleton for a change nobody asked for.
  if (projectId === board.currentProjectId) return;
  board.currentProjectId = projectId;
  board.selectedRef = null;
  board.drawerState = "closed";
  board.detail = null;
  /** one project's reading never describes another — the view holds `data` until
   *  this project's own read lands (see `boardEmpty`). */
  board.loaded = false;
  // …and the cards go with the reading. Order matters only for the synchronous
  // window: `loaded` first, so no instant exists in which the emptied list reads
  // as "this project is empty" (`boardEmpty` needs both). The active queue is
  // the previous project's until this project's own read lands.
  board.tasks = [];
  resetColumns();
  resetActive();
  await loadTasks();
}

/* ------------------------------------------------------------ task moves */

/**
 * Move a card, optimistically. The local status flips first; the request carries
 * `if_version` so a concurrent writer is detected rather than overwritten.
 *
 * A refusal is always read as a **code**, never as the wire's `message`
 * (T-20261014-152924 ④): the server's message describes the failing write
 * (`CHECK constraint failed: …` is what a reader saw here when the claim was not
 * released), while `errorTextKey` maps the code to a sentence in the reader's
 * language, with `error.generic` for anything unmapped. The version conflict
 * keeps its own surface (a sticky panel) *and* its sentence.
 *
 * @param {object} task the wire task
 * @param {string} to target status
 */
export async function moveTask(task, to) {
  const from = task.status;
  if (to === from || board.loading) return;
  if (!STATUSES.includes(to)) return;

  const baseVersion = task.version;
  patchTaskLocal(task.id, { status: to }); // optimistic
  try {
    const data = await api.moveTask(task.identifier, { to, if_version: baseVersion });
    replaceTask(data.task);
    const dangerous = to === STATUS.BLOCKED || to === STATUS.CANCELED;
    pushToast(`${t("toast.moved")} · ${task.identifier} → ${t(`status.${to}`)}`, dangerous ? "danger" : "success");
  } catch (err) {
    patchTaskLocal(task.id, { status: from }); // roll back, visibly
    const conflict = err instanceof ApiError && err.isVersionConflict;
    if (conflict) {
      // The panel carries the two versions the reader needs and the reload that
      // repairs them; the wire's prose is deliberately not copied into it.
      board.conflict = {
        identifier: task.identifier,
        expectedVersion: err.details?.expectedVersion ?? baseVersion,
        currentVersion: err.details?.currentVersion ?? null,
      };
    }
    // One sentence per refusal, chosen by its `code`. A conflict is sticky —
    // it needs the reader to act before the board is trustworthy again — and
    // every other refusal is an ordinary toast that expires on its own.
    const text = t(errorTextKey(err), task.identifier);
    if (conflict) pushStickyToast(text, "danger");
    else pushToast(text, "danger");
    throw err;
  }
}

/**
 * Reopen a terminal card to `todo`.
 *
 * Deliberately **not** optimistic: unlike a status flip, the server also
 * advances the delivery round and releases the finished row's `idem` /
 * `archived_at`, so the returned record is the only truthful one. The reason
 * is required by the service and recorded as a `task_reopened` activity.
 *
 * @param {object} task the wire task
 * @param {string} reason why the finished work is active again
 */
export async function reopenTask(task, reason) {
  const baseVersion = task.version;
  try {
    const data = await api.reopenTask(task.identifier, { reason, if_version: baseVersion });
    replaceTask(data.task);
    pushToast(`${t("toast.reopened")} · ${task.identifier} → ${t("status.todo")}`, "success");
    return data.task;
  } catch (err) {
    const conflict = err instanceof ApiError && err.isVersionConflict;
    if (conflict) {
      board.conflict = {
        identifier: task.identifier,
        expectedVersion: err.details?.expectedVersion ?? baseVersion,
        currentVersion: err.details?.currentVersion ?? null,
      };
    }
    const text = t(errorTextKey(err), task.identifier);
    if (conflict) pushStickyToast(text, "danger");
    else pushToast(text, "danger");
    throw err;
  }
}

/** Re-read the task in the conflict panel (the only recovery the UI offers). */
export async function reloadConflict() {
  const identifier = board.conflict?.identifier;
  board.conflict = null;
  if (identifier) await refreshTask(identifier);
}

/* --------------------------------------------------------- create / comment */

/**
 * 0007 — submit a description instead of creating a card. The request is read
 * back by id when its terminal event lands, so the human hears the outcome
 * without the board having to expose a request list.
 */
let awaitedIntakeId = null;

export async function createIntake(payload) {
  const data = await api.createIntake(payload);
  const request = data?.request ?? null;
  awaitedIntakeId = request?.id ?? null;
  pushToast(t("toast.intakeAccepted"), "success");
  return request;
}

/**
 * The terminal event is a signal, not the payload: re-read the request and
 * report what actually happened. A page that never waited for one (a reload)
 * has no awaited id and stays quiet.
 */
async function announceIntake(id) {
  try {
    const { request } = await api.intake(id);
    if (request?.status === INTAKE_STATUS.CONSUMED) {
      pushToast(`${t("toast.intakeConsumed")} ${(request.created_refs ?? []).join(", ")}`.trim(), "success");
    } else if (request?.status === INTAKE_STATUS.FAILED) {
      pushToast(`${t("toast.intakeFailed")} ${request.last_error ?? ""}`.trim(), "danger");
    }
  } catch {
    // The outcome is readable through the board; a lost toast is not a failure.
  }
}

export async function createSupplement(ref, payload) {
  try {
    const data = await api.createSupplement(ref, payload);
    if (board.detail && board.detail.task?.identifier === ref) {
      const fresh = await api.taskSupplements(ref).catch(() => null);
      if (fresh && board.detail && board.detail.task?.identifier === ref) {
        board.detail = {
          ...board.detail,
          supplements: fresh.supplements ?? [],
          activeRun: fresh.active_run ?? null,
        };
      }
    }
    return data;
  } catch (err) {
    pushToast(t(errorTextKey(err), ref), "danger");
    throw err;
  }
}

export async function addComment(ref, body) {
  try {
    const data = await api.addComment(ref, { body, kind: COMMENT_KIND.DISCUSS });
    if (board.detail && board.detail.task?.identifier === ref) {
      // Newest first — the same order the drawer's read asks for (`order=desc`)
      // and the order the activity trail already uses. The author is the wire's
      // own ref (the browser is the local human), so the row does not flash a
      // different name and then change when the re-read lands.
      const author = data.comment?.author ?? { display_name: ME };
      board.detail = {
        ...board.detail,
        comments: [{ ...data.comment, author }, ...board.detail.comments],
      };
      patchTaskLocal(board.detail.task.id, {});
    }
    pushToast(t("toast.commented"), "success");
    return data.comment;
  } catch (err) {
    // One vocabulary for every refusal: the human sees why the comment did not
    // land, and the caller keeps the draft so it can be retried without retyping.
    pushToast(t(errorTextKey(err), ref), "danger");
    throw err;
  }
}

/* ------------------------------------------------------- detail auto-save */

/**
 * R10 ② — persist one editable field of the card the drawer has open:
 * `assignee`, `reporter` or `labels`.
 *
 * Optimistic in the same shape `moveTask` uses: the local record states the new
 * value first (the drawer reads it back immediately), the PATCH carries
 * `if_version` so a concurrent writer is detected rather than overwritten, and a
 * rejection rolls the record back **before** re-throwing, so the caller's state
 * machine lands on `error` with the board showing what is actually stored.
 *
 * The response is deliberately **not** read back as the record. `updateTask`
 * records a `task_updated` activity, and the live stream already re-reads the
 * task on every activity (`startEvents`), so the canonical form arrives by the
 * path that owns it — whereas assigning the envelope here would let a payload
 * that says nothing about this task overwrite the edit that was just made.
 *
 * @param {string} field one of `assignee` | `reporter` | `labels`
 * @param {string|string[]} value the wire value (`assignee`/`reporter` are names)
 * @param {{ifVersion?: number}} [options] the drawer may pin the version it opened
 *   with, so a dirty draft loses the race visibly instead of overwriting a remote edit
 */
export async function saveDetailField(field, value, options = {}) {
  const task = board.detail?.task;
  if (!task) return;
  const ifVersion = options.ifVersion ?? task.version;

  // T-20261014-212017-4 — the drawer's four new edit surfaces. Each one keeps
  // the M6b shape: state the new value locally, carry `if_version`, roll back on
  // a refusal **before** re-throwing so the drawer's state machine lands on
  // `error` with the board showing what is actually stored.
  //
  // `status` is deliberately not a PATCH: G6 (T-20261014-212017-2) records that
  // the server has no status patch on purpose, so a status edit is a **move** —
  // it inherits the state machine, the delivery gate and the claim lock, and
  // reaches `VERSION_CONFLICT`/`INVALID_TRANSITION`/`REPORT_REQUIRED` as codes
  // the drawer renders as sentences.
  if (field === "status") return saveDetailStatus(task, value);
  if (field === "priority") return patchDetailField(task, "priority", value, { priority: value }, ifVersion);
  if (field === "description") return patchDetailField(task, "description", value, { description: value }, ifVersion);

  const before = field === "labels" ? { labels: task.labels ?? [] } : { [field]: task[field] ?? null };
  const next =
    field === "labels"
      ? { labels: value }
      : { [field]: { ...(task[field] ?? {}), display_name: value, kind: personKind(field, value) } };

  patchTaskLocal(task.id, next);
  try {
    await adoptPatch(task, await api.patchTask(task.identifier, { [field]: value, if_version: ifVersion }));
  } catch (err) {
    patchTaskLocal(task.id, before);
    throw err;
  }
}

/**
 * Take only the **version** the write returned, and leave the rest of the record
 * as the local edit left it.
 *
 * Why this is needed at all: `if_version` is optimistic concurrency, and the
 * M6b path relied on the live stream's `task_updated` re-read to carry the new
 * version back. That is fine for one edit — the drawer is opened, read and
 * closed around it — but two edits in a row (choose a status, then a priority;
 * type a description and save) happen faster than a round trip, and the second
 * one would be refused as `VERSION_CONFLICT` on a version the board had already
 * moved past. The card's own acceptance asks for `--if-version` semantics *and*
 * a working surface, and those two only hold together if the writer keeps its
 * version current.
 *
 * The rest of the payload is deliberately **not** adopted: `updateTask` records
 * a `task_updated` activity and the live stream re-reads the task on every
 * activity, so the canonical form arrives by the path that owns it — whereas
 * copying the envelope here would let a payload that says nothing about this
 * card overwrite the edit that was just made.
 */
function adoptPatch(task, data) {
  const version = data?.task?.version;
  if (typeof version === "number" && version !== task.version) patchTaskLocal(task.id, { version });
  return data;
}

/**
 * A status edit is a **move** (see `saveDetailField`). Optimistic and
 * version-guarded exactly as the drag path is, but the refusal is *re-thrown*
 * rather than toasted here: the drawer owns the reporting for this surface, and
 * two voices for one refusal is one too many.
 *
 * @param {object} task the wire task
 * @param {string} to
 */
async function saveDetailStatus(task, to) {
  const from = task.status;
  if (to === from) return;
  patchTaskLocal(task.id, { status: to });
  try {
    const data = await api.moveTask(task.identifier, { to, if_version: task.version });
    replaceTask(data.task);
  } catch (err) {
    patchTaskLocal(task.id, { status: from });
    throw err;
  }
}

/**
 * A single-valued field that the server patches. `local` is what the record
 * states while the request is in flight; `before` is what it said.
 *
 * @param {object} task
 * @param {string} field
 * @param {unknown} value the wire value
 * @param {object} local the optimistic patch
 */
async function patchDetailField(task, field, value, local, ifVersion) {
  const before = { [field]: task[field] ?? null };
  patchTaskLocal(task.id, local);
  try {
    await adoptPatch(task, await api.patchTask(task.identifier, { [field]: value, if_version: ifVersion ?? task.version }));
  } catch (err) {
    patchTaskLocal(task.id, before);
    throw err;
  }
}

/* -------------------------------------------------- dependencies (T-212017-4) */

/**
 * A card's `depends_on`, resolved into the drawer's chips.
 *
 * `depends_on` is not a column and not a relation type: it is the **reverse view
 * of the `blocks` edge** (`T-20261014-212017-2` §④) — the wire's `blocked_by`
 * array, whose rows carry `source` = the prerequisite and `target` = this card.
 * The chip needs both the relation id (to remove the edge) and the
 * prerequisite's identifier (to show it), which is why this reads the relation
 * list rather than either of the task's own fields.
 *
 * The prerequisite's **status** comes from the board roster, so the row can
 * wear the same card-row chip as the Children group; a prerequisite the loaded
 * page does not hold keeps the identifier alone (no invented status).
 *
 * @returns {{relationId: number, identifier: string, title: string, status: string}[]}
 */
export const detailDepends = computed(() => {
  const rows = board.detail?.relations?.blocked_by ?? [];
  const current = board.detail?.task?.id ?? null;
  return rows
    .filter((row) => row.target === current)
    .map((row) => {
      const other = board.tasks.find((item) => item.id === row.source);
      return {
        relationId: row.id,
        identifier: other?.identifier ?? row.source,
        title: other?.title ?? "",
        status: String(other?.status ?? ""),
      };
    });
});

/**
 * Add a `depends_on`: "this card waits on `identifier`" is stored as a `blocks`
 * edge with **source = the prerequisite** and target = this card.
 *
 * A cycle (including the one-node case, "this card depends on itself") is refused
 * by the board — `RELATION_CYCLE` / `SELF_REFERENCE` — and the drawer turns that
 * code into a sentence. The check is the server's: the board's relation guards
 * are the guarantee, and this client does not duplicate the graph walk it could
 * only get wrong.
 *
 * @param {string} identifier the prerequisite's identifier
 */
export async function addDepends(identifier) {
  const task = board.detail?.task;
  if (!task) return;
  const target = board.tasks.find((item) => item.identifier === identifier);
  const ref = target?.id ?? identifier;
  await api.addRelation(ref, { type: RELATION_TYPE.BLOCKS, target: task.id });
  await reloadDetailRelations();
}

/**
 * Remove a `depends_on` by its relation id. The board removes edges by id (there
 * is no `depends_on` sugar), and the id is what the chip carries.
 *
 * @param {number} relationId
 */
export async function removeDepends(relationId) {
  const task = board.detail?.task;
  if (!task) return;
  await api.removeRelation(task.identifier, relationId);
  await reloadDetailRelations();
}

/** Re-read the edges after a change, so the chips are the board's own answer. */
async function reloadDetailRelations() {
  const task = board.detail?.task;
  if (!task) return;
  board.detail = { ...board.detail, relations: await api.taskRelations(task.identifier) };
}

/* ------------------------------------------------ attachments (T-212017-4) */

/**
 * Upload a file onto the open card: the metadata row first, then the bytes.
 *
 * Two requests, deliberately. The board stores an attachment as a row **and** a
 * file, and the byte half is the endpoint that already owns the staging-plus-
 * rename write discipline (`src/server/routes/attachments.mjs`, T-20261013-014304).
 * The window between them is closed from this side: if the byte half fails, the
 * row is removed before the error propagates, so a failed upload does not leave
 * a zero-byte ghost in the list.
 *
 * All three of the board's refusals — over the 64 MiB limit, a type outside the
 * allow-list, a name that is not a name — arrive as codes and are rendered as
 * sentences by the caller.
 *
 * @param {File} file
 */
export async function uploadAttachment(file) {
  const task = board.detail?.task;
  if (!task) return null;
  const filename = safeFileName(file?.name);
  const created = await api.addAttachment(task.identifier, {
    filename,
    ...(file?.type ? { content_type: normaliseBrowserType(file.type) } : {}),
    size: Number.isFinite(file?.size) ? file.size : 0,
  });
  const id = created.attachment.id;
  try {
    await api.uploadAttachmentContent(id, file, created.attachment.content_type ?? "application/octet-stream");
  } catch (err) {
    await api.removeAttachment(id).catch(() => {});
    throw err;
  }
  await reloadDetailAttachments();
  return created.attachment;
}

/**
 * The browser's `File.type` carries parameters the board's allow-list does not
 * name (`text/plain;charset=utf-8` is not `text/plain`), and an empty type is
 * "no declaration" rather than an unknown one.
 *
 * @param {string} type
 * @returns {string|undefined}
 */
function normaliseBrowserType(type) {
  const base = String(type).split(";")[0].trim().toLowerCase();
  return base === "" ? undefined : base;
}

/** Remove an attachment for good (the board hard-deletes the row and its bytes). */
export async function removeAttachment(id) {
  await api.removeAttachment(id);
  await reloadDetailAttachments();
}

/** Re-read the file list after a change, so it is the board's own answer. */
async function reloadDetailAttachments() {
  const task = board.detail?.task;
  if (!task) return;
  const listing = await api.taskAttachments(task.identifier);
  board.detail = { ...board.detail, attachments: listing.attachments ?? [] };
}

/**
 * The kind a re-assignment writes into the optimistic record. A named roster
 * entry keeps its own kind; a name the board has never seen is `human`, the same
 * default the combobox gives an unknown handle (B22) — no platform is invented.
 */
function personKind(field, name) {
  if (field === "reporter") return HUMAN_KIND;
  // The roster's kind **verbatim**, which is what the server will record too: since
  // 0023 the registry read reports the kind the person's references last recorded
  // — a platform, or the generic `agent` for one that has not named a platform.
  // Copying it is the point; narrowing it to a platform here would make the
  // optimistic record disagree with the answer that replaces it.
  return board.assignees.find((entry) => entry.display_name === name)?.kind ?? HUMAN_KIND;
}

/* ------------------------------------------------------------------ detail */

/** Monotonic detail generation: an older fan-out may never land over a newer patch. */
let detailToken = 0;

/**
 * The current round's review report for an evolution card, or `null` (TP-0352).
 *
 * An evolution's criteria verdicts belong to the review that closed the round,
 * and that verdict lives on the **review card's** own report — a card the
 * detail fan-out does not carry (reports are per card). The open's reviews read
 * (`review_of`, one request for every card) supplies the review row; this then
 * reads that review card's reports, latest round last (`parseReviewVerdict`
 * reads the reviewer's last word that way).
 *
 * Any failure returns `null`: the drawer falls back to the delivery report,
 * which is the documented reading when no review report exists. The read is
 * taken at open, so a verdict that lands while the drawer is already open is
 * picked up on the next open.
 *
 * @param {object} task the open card, as the single-card route served it
 * @param {object[]} reviews the open's `review_of` rows
 * @returns {Promise<object|null>}
 */
async function readReviewReport(task, reviews) {
  if (!isEvolution(task) || typeof task.identifier !== "string") return null;
  const review = currentReviewRoundOf(task, Array.isArray(reviews) ? reviews : []);
  if (review === null) return null;
  const data = await api.taskReports(review.identifier).catch(() => null);
  const reports = [...(data?.reports ?? [])].sort((a, b) => (a.round ?? 0) - (b.round ?? 0));
  return reports.at(-1) ?? null;
}

/**
 * The drawer's comment trail cap.
 *
 * The item read's default is 50 (a list-shaped one-shot answer); the drawer
 * renders its whole trail with no load-more, so it asks for the 200 it always
 * fetched. The same cap is used by the event refresh, so the first render and a
 * later refresh cannot disagree about how much trail the card has.
 */
const DETAIL_COMMENT_LIMIT = 200;

/**
 * Open the drawer on a card.
 *
 * `options.tab` / `options.focus` are the **one-shot** landing intent (see
 * `board.detailIntent`). Only a caller that knows more than the card's status
 * does passes them — the waiting queue, whose row's `reasonKind` names the
 * panel, or an Activity row, which names the comment or report it came from.
 * Every other caller passes nothing, which clears any intent left behind and
 * keeps the status-only rule.
 *
 * @param {string} identifier the card's ref
 * @param {{tab?: string, focus?: {kind: string, id?: string|null, round?: number|null}|null}} [options]
 */
export async function openDetail(identifier, { tab, focus } = {}) {
  board.selectedRef = identifier;
  board.drawerState = "open";
  // One-shot: this open states the landing it wants (or none, which withdraws a
  // previous one). The drawer takes it in the same card watcher that reads the
  // card, and clears it there.
  board.detailIntent = tab || focus ? { ref: identifier, tab: tab ?? null, focus: focus ?? null } : null;
  board.detail = null;
  const token = ++detailToken;
  /**
   * The card this read is *for* is still the card the reader is on. A switch to
   * another card while this one's fan-out is in flight makes this response
   * history: adopting it would put the first card's head over the second card's
   * name. (The drawer's loading skeleton is the same window — `detail === null`
   * while `drawerState === "open"`.)
   */
  const current = () => board.selectedRef === identifier && detailToken === token;
  try {
    // TP-0475 — one item read carries the card, its report waivers and its five
    // direct collections (`comments`, `reports`, `relations`, `sessions`,
    // `attachments`). Only the audit trail stays a separate read: it is an
    // unbounded stream and no item payload carries it.
    const [taskData, activities, reviews, supplementData] = await Promise.all([
      // The drawer reads its 200-row trail; the item route's default is the
      // list-shaped 50.
      api.task(identifier, { comment_limit: DETAIL_COMMENT_LIMIT }),
      // Newest first: `limit` with ASC returned the OLDEST 50 rows.
      api.taskActivities(identifier, { limit: 50, order: "desc" }).catch(() => ({ activities: [] })),
      // ADR 0014 — the open card's reviews, beyond the board's loaded pages.
      // The Acceptance panel and an evolution's round verdict both need them;
      // the route's `review_of` filter is the one read. A failure is `null`, so
      // the panel falls back to the loaded board reading rather than claiming
      // the card has no reviews.
      api.tasks({ review_of: identifier, limit: 200 }).catch(() => null),
      // 0019 / BM-12 — mid-run supplements and live active_run steering metadata.
      api.taskSupplements(identifier).catch(() => ({ supplements: [], active_run: null })),
    ]);
    if (!current()) return;
    // TP-0352 — the evolution ledger's verdict authority is this round's review
    // report, which rides the review card, not this one. The earlier increments
    // are found by `meta.evolution_of` (a replan detaches the parent edge), so
    // the drawer asks for them too. Both reads are evolution-only and run in
    // parallel; a failure is `null`, never a claim that none exist.
    const [reviewReport, evolutionHistory] = await Promise.all([
      readReviewReport(taskData.task, reviews?.tasks ?? []),
      isEvolution(taskData.task) && typeof taskData.task.identifier === "string"
        ? api
            .tasks({
              project_id: taskData.task.project_id ?? board.currentProjectId,
              meta: `evolution_of=${taskData.task.identifier}`,
              limit: 500,
            })
            .then((data) => data.tasks ?? [])
            .catch(() => null)
        : Promise.resolve(null),
    ]);
    if (!current()) return;
    board.detail = {
      task: taskData.task,
      reportWaivers: taskData.report_waivers ?? [],
      relations: taskData.relations ?? {},
      activities: activities.activities ?? [],
      sessions: taskData.sessions ?? [],
      supplements: supplementData?.supplements ?? [],
      activeRun: supplementData?.active_run ?? null,
      reports: taskData.reports ?? [],
      reviewReport,
      reviews: reviews === null ? null : (reviews.tasks ?? []),
      evolutionHistory,
      comments: taskData.comments ?? [],
      // T-20261014-212017-4 / G2 — the attachment rows come from the
      // `attachments` **table**, not from `task.meta`. A card with none answers
      // `[]`, the drawer's empty state — never an error.
      attachments: taskData.attachments ?? [],
    };
  } catch (err) {
    if (!current()) return;
    board.drawerState = "closed";
    // A read that never landed must not leave its landing tab behind for the
    // next open to inherit.
    board.detailIntent = null;
    // The wire's message is never shown (④) — the code names the sentence, and
    // the card's own ref makes it answer "which one?".
    pushToast(t(errorTextKey(err), identifier), "danger");
  }
}

/**
 * Take the one-shot landing intent for `ref`, clearing it in the same act.
 *
 * The drawer calls this from its card watcher. A call for another ref (the
 * watcher's first firing with no card loaded, a stale read) leaves the intent
 * alone: only the open that asked for it may consume it, and only once.
 *
 * @param {string|undefined|null} ref the identifier the drawer just opened
 * @returns {{tab: string|null, focus: object|null}|null} the landing, or `null`
 *   for the status rule
 */
export function consumeDetailIntent(ref) {
  const intent = board.detailIntent;
  if (!intent || !ref || intent.ref !== ref) return null;
  board.detailIntent = null;
  return { tab: intent.tab ?? null, focus: intent.focus ?? null };
}

export function closeDetail() {
  detailToken += 1;
  board.drawerState = "closed";
  board.selectedRef = null;
  // Closing withdraws whatever landing tab was asked for; an open that never
  // resolves must not colour a later one.
  board.detailIntent = null;
}

/**
 * Re-read only the drawer sub-resources an activity invalidated. The drawer is
 * a snapshot loaded by `openDetail`; this is what keeps it live without turning
 * every frame into a full fan-out.
 */
let detailWanted = new Set();
let detailTargetId = null;
let detailTimer = null;

function scheduleDetailRefresh(activity, taskId) {
  if (board.detail?.task?.id !== taskId) return;
  detailTargetId = taskId;
  for (const resource of detailRefetch(activity)) detailWanted.add(resource);
  if (detailTimer !== null) clearTimeout(detailTimer);
  detailTimer = setTimeout(() => {
    detailTimer = null;
    const wanted = [...detailWanted];
    const target = detailTargetId;
    detailWanted = new Set();
    detailTargetId = null;
    void refreshDetail(wanted, target);
  }, 100);
}

async function refreshDetail(wanted, taskId) {
  const current = board.detail;
  if (current?.task?.id !== taskId) return;
  const identifier = current.task.identifier;
  const token = ++detailToken;
  const patch = {};
  const jobs = [];
  const want = new Set(wanted);

  const read = (resource, request, apply) => {
    if (!want.has(resource)) return;
    jobs.push(
      request()
        .then((data) => apply(data))
        .catch(() => {}),
    );
  };

  read("comments", () => api.taskComments(identifier, { limit: DETAIL_COMMENT_LIMIT, order: "desc" }), (data) => {
    patch.comments = data.comments ?? [];
  });
  read("relations", () => api.taskRelations(identifier), (data) => {
    patch.relations = data;
  });
  read("activities", () => api.taskActivities(identifier, { limit: 50, order: "desc" }), (data) => {
    patch.activities = data.activities ?? [];
  });
  read("sessions", () => api.taskSessions(identifier), (data) => {
    patch.sessions = data.sessions ?? [];
  });
  read("supplements", () => api.taskSupplements(identifier), (data) => {
    patch.supplements = data.supplements ?? [];
    patch.activeRun = data.active_run ?? null;
  });
  read("reports", () => api.taskReports(identifier), (data) => {
    patch.reports = data.reports ?? [];
  });
  read("attachments", () => api.taskAttachments(identifier), (data) => {
    patch.attachments = data.attachments ?? [];
  });

  await Promise.all(jobs);
  // The drawer may have closed, switched cards, or been overtaken by a newer
  // refresh while these reads were in flight.
  if (detailToken !== token || board.detail?.task?.id !== taskId) return;

  // The task row itself arrives through `refreshTask` (one read for the card and
  // the drawer); this path only patches the sub-resources it owns.
  board.detail = { ...board.detail, ...patch };
}

/* -------------------------------------------------------------- live stream */

let client = null;
/** Unknown event names are warned about once, not once per frame. */
const unknownEvents = new Set();
let tasklessTimer = null;
let sharedTimer = null;

/**
 * One frame, routed to the smallest refresh that keeps every surface honest.
 *
 * Task-scoped events patch the card and the open drawer; task-less events reload
 * the shared lists. The relation case is the one asymmetry worth naming: the
 * activity hangs off `target`, so it must refresh `source` too.
 */
function handleActivity(activity, revision) {
  board.revision = Math.max(board.revision, revision);
  for (const listener of streamListeners) listener(activity);

  const event = activity?.event;
  if (!isKnownEvent(event) && !unknownEvents.has(event)) {
    unknownEvents.add(event);
    console.warn(`[board] unknown activity event: ${event}`);
  }

  // 0007 — the request this page submitted just reached a terminal state. The
  // event names it; the request itself is re-read (signals, not payloads).
  if (
    (event === ACTIVITY_EVENT.INTAKE_CONSUMED || event === ACTIVITY_EVENT.INTAKE_FAILED) &&
    typeof activity?.changes?.intake_id === "string" &&
    activity.changes.intake_id === awaitedIntakeId
  ) {
    const intakeId = activity.changes.intake_id;
    awaitedIntakeId = null;
    void announceIntake(intakeId);
  }

  const target = activity?.task_id;
  if (typeof target === "string" && target !== "") {
    if (invalidatesWaitingPayload(event)) invalidateWaitingPayload(target);
    if (taskEventNeedsRefresh(event) || !isKnownEvent(event)) {
      scheduleTaskRefresh(target);
      // TP-0242 — `acceptance_ready` is derived from a card's own review cards
      // and children, so a change on either end moves the *other* card's field.
      // The old client derivation read the whole `board.tasks` and got this for
      // free; with the board as the one derivation, both ends are re-read
      // (signals, not payloads — the timer dedupes a burst).
      // The target may sit beyond a column's loaded page; the non-terminal
      // queue read holds it when the card is still active, which is when the
      // acceptance_ready counterpart matters.
      const self =
        board.tasks.find((item) => item.id === target) ??
        board.activeTasks.find((item) => item.id === target) ??
        board.inboxTasks.find((item) => item.id === target);
      for (const id of [self?.review_of_id, self?.parent_id]) {
        if (typeof id === "string" && id !== "") scheduleTaskRefresh(id);
      }
    }

    // A relation names both ends; refreshing only the target would leave the
    // source card's drawer stale.
    const endpoints = new Set([target]);
    if (event === ACTIVITY_EVENT.RELATION_ADDED || event === ACTIVITY_EVENT.RELATION_REMOVED) {
      for (const key of ["source", "target"]) {
        const id = activity?.changes?.[key];
        if (typeof id === "string" && id !== "") endpoints.add(id);
      }
    }
    for (const id of endpoints) {
      if (board.detail?.task?.id === id) scheduleDetailRefresh(activity, id);
    }

    // Project counts/order and the actor/label rosters move with task writes.
    // A trailing refresh keeps them honest without a read per frame.
    scheduleSharedRefresh();
  } else if (tasklessNeedsReload(event)) {
    scheduleTasklessReload();
  }
}

/** 250 ms trailing: one project/roster/task reload per burst. */
function scheduleTasklessReload() {
  if (tasklessTimer !== null) clearTimeout(tasklessTimer);
  tasklessTimer = setTimeout(async () => {
    tasklessTimer = null;
    try {
      await loadProjects();
    } catch {
      /* the shell's error surface owns a failed read */
    }
    try {
      await loadRosters();
    } catch {
      /* the roster is a suggestion; the board still renders */
    }
    try {
      // A project-level event is not a project switch: keep the cards on screen
      // and swap each column's page in place.
      await loadTasks({ keep: true });
    } catch {
      /* idem */
    }
  }, 250);
}

/** 2 s trailing: project counts/order and rosters are advisory, not card state. */
function scheduleSharedRefresh() {
  if (sharedTimer !== null) return;
  sharedTimer = setTimeout(async () => {
    sharedTimer = null;
    const before = board.currentProjectId;
    try {
      await loadProjects();
    } catch {
      /* a later event retries */
    }
    if (before !== board.currentProjectId) {
      try {
        await loadTasks();
      } catch {
        /* idem */
      }
    } else {
      // The per-project active snapshot (presence, rosters, the feed anchor) is
      // re-read here: a card that started or moved in this burst is only in the
      // new set. One read per 2-second burst, not one per event.
      try {
        await loadActiveTasks();
      } catch {
        /* the banner owns a failed read, the next burst retries */
      }
    }
    // TP-0661 — the inbox desk re-reads on every burst, in both branches: the
    // desk is board-wide, so an event on any project can change it, and a
    // project switch does not stand in its way.
    try {
      await loadInboxTasks();
    } catch {
      /* the banner owns a failed desk read, the next burst retries */
    }
    try {
      await loadRosters();
    } catch {
      /* idem */
    }
  }, 2000);
}

/**
 * R12x · B26 — the stream's other consumer.
 *
 * The activity view's ledger wants every event the board already receives, and
 * this is the seam that gives it them without a second connection and without a
 * cycle between the two stores: `board` owns the transport, and any store that
 * wants the tail subscribes here (see `stores/activity.js`).
 *
 * @type {Set<(activity: object) => void>}
 */
const streamListeners = new Set();

/** Subscribe to the live activity tail. Returns the unsubscribe. */
export function onActivityStream(listener) {
  streamListeners.add(listener);
  return () => streamListeners.delete(listener);
}

export function startEvents() {
  if (client) return client;
  client = createEventClient({
    onStatus: (status) => {
      board.connection = status;
    },
    onActivity: handleActivity,
  });
  // Seed only a real reading. `seed(0)` would be a cursor, and the server would
  // faithfully replay the entire audit trail into a brand-new page.
  if (board.revision > 0) client.seed(board.revision);
  client.connect();
  return client;
}

export function resync() {
  if (!client) return startEvents();
  client.resync();
  pushToast(t("toast.resynced"), "info");
  return client;
}

/** Wire the board up: initial load, then the live stream. Swallows the load error. */
export async function initBoard() {
  // `/meta` carries the current revision. Taking it before the stream opens is
  // what makes the first connection live rather than a replay of every activity
  // the board has ever recorded.
  try {
    const meta = await api.meta();
    board.revision = Number(meta?.revision) || board.revision;
  } catch {
    /* the board may be down; loadBoard reports it */
  }
  try {
    await loadBoard();
  } catch {
    /* board.error carries it; the shell renders B17 */
  }
  startEvents();
}
